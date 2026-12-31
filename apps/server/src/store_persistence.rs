use std::path::Path;
use std::sync::mpsc;
use std::time::Duration;

use rusqlite::{params, Connection, OpenFlags, Transaction};
use serde::{de::DeserializeOwned, Serialize};
use serde_json::Value;

use crate::store::{GenerationJobRecord, GenerationJobState, StoreSnapshot, TaskRecord};

type Error = Box<dyn std::error::Error + Send + Sync>;
type Result<T> = std::result::Result<T, Error>;
const VERSION: i64 = 2;
const TABLES: &[&str] = &[
    "accounts",
    "tasks",
    "settings",
    "api_keys",
    "proxies",
    "audit_logs",
    "task_events",
    "generation_jobs",
    "weixin_binding",
    "weixin_preferences",
    "weixin_messages",
    "weixin_task_links",
    "weixin_notification_cursors",
    "weixin_account_notification_states",
];

pub(crate) fn compact_video(task: &mut TaskRecord) {
    if task.task_kind != "video"
        || !matches!(task.status.as_str(), "failed" | "cancelled" | "completed")
    {
        return;
    }
    let Some(raw) = task.result_data.as_ref() else {
        return;
    };
    if !raw.contains("_recovery_ciphertext") {
        return;
    }
    if let Ok(Value::Object(mut data)) = serde_json::from_str(raw) {
        if data.remove("_recovery_ciphertext").is_some() {
            task.result_data = Some(Value::Object(data).to_string());
        }
    }
}

// 队列终态仍需发送回调。保留原模型、回调地址及其嵌套结构。
pub(crate) fn compact_job(job: &mut GenerationJobRecord) {
    if !matches!(
        job.state,
        GenerationJobState::Completed | GenerationJobState::Failed | GenerationJobState::Cancelled
    ) {
        return;
    }
    job.credential_ciphertext.clear();
    let Ok(Value::Object(mut raw)) = serde_json::from_str(&job.request_json) else {
        return;
    };
    match job.task_kind.as_str() {
        "text" => {
            let Some(Value::Object(body)) = raw.get_mut("body") else {
                return;
            };
            body.retain(|key, _| matches!(key.as_str(), "model" | "callback_url"));
            raw.retain(|key, _| key == "body");
        }
        "image" => {
            raw.retain(|key, _| matches!(key.as_str(), "model" | "callback_url" | "webhook_url"))
        }
        _ => return,
    }
    job.request_json = Value::Object(raw).to_string();
}

fn is_sqlite(path: &Path) -> bool {
    matches!(
        path.extension().and_then(|v| v.to_str()),
        Some("sqlite" | "sqlite3" | "db")
    )
}

pub(crate) fn read_connection(path: &Path) -> rusqlite::Result<Connection> {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.busy_timeout(Duration::from_secs(3))?;
    Ok(db)
}

fn rows<T: DeserializeOwned>(db: &Connection, table: &str) -> Result<Vec<T>> {
    let mut stmt = db.prepare(&format!("SELECT payload FROM mg_{table} ORDER BY rowid"))?;
    let mut cur = stmt.query([])?;
    let mut records = Vec::new();
    while let Some(row) = cur.next()? {
        records.push(serde_json::from_slice(row.get_ref(0)?.as_bytes()?)?);
    }
    Ok(records)
}

fn singleton<T: DeserializeOwned>(db: &Connection, table: &str) -> Result<T> {
    let mut data = rows(db, table)?;
    if data.len() != 1 {
        return Err(format!("{table} 单例记录数异常").into());
    }
    Ok(data.remove(0))
}

fn load_rows(db: &Connection) -> Result<StoreSnapshot> {
    Ok(StoreSnapshot {
        accounts: rows(db, "accounts")?,
        tasks: rows(db, "tasks")?,
        settings: singleton(db, "settings")?,
        api_keys: rows(db, "api_keys")?,
        proxies: rows(db, "proxies")?,
        audit_logs: rows(db, "audit_logs")?,
        task_events: rows(db, "task_events")?,
        generation_jobs: rows(db, "generation_jobs")?,
        weixin_binding: singleton(db, "weixin_binding")?,
        weixin_preferences: singleton(db, "weixin_preferences")?,
        weixin_messages: rows(db, "weixin_messages")?,
        weixin_task_links: rows(db, "weixin_task_links")?,
        weixin_notification_cursors: rows(db, "weixin_notification_cursors")?,
        weixin_account_notification_states: rows(db, "weixin_account_notification_states")?,
    })
}

fn read_legacy(db: &Connection) -> Result<StoreSnapshot> {
    let mut stmt = db.prepare("SELECT payload FROM state_snapshots WHERE id='current'")?;
    let mut cur = stmt.query([])?;
    let row = cur.next()?.ok_or("旧版快照不存在")?;
    Ok(serde_json::from_slice(row.get_ref(0)?.as_bytes()?)?)
}

fn version(db: &Connection) -> rusqlite::Result<i64> {
    db.query_row("PRAGMA user_version", [], |r| r.get(0))
}

fn create_schema(tx: &Transaction) -> Result<()> {
    for table in TABLES {
        tx.execute_batch(&format!(
            "CREATE TABLE mg_{table}(id TEXT PRIMARY KEY NOT NULL, payload TEXT NOT NULL);"
        ))?;
    }
    tx.execute_batch("
    CREATE INDEX mg_tasks_created ON mg_tasks(json_extract(payload,'$.created_at') DESC);
    CREATE INDEX mg_tasks_platform ON mg_tasks(json_extract(payload,'$.platform'),json_extract(payload,'$.created_at') DESC);
    CREATE INDEX mg_logs_time ON mg_audit_logs(json_extract(payload,'$.timestamp') DESC);
    CREATE INDEX mg_logs_task ON mg_audit_logs(json_extract(payload,'$.task_id'),json_extract(payload,'$.timestamp') DESC);
    CREATE INDEX mg_events_task ON mg_task_events(json_extract(payload,'$.task_id'));
    ")?;
    tx.pragma_update(None, "user_version", VERSION)?;
    Ok(())
}

// 表名只来自本模块和 AppStore 内的静态常量。业务值全部通过参数绑定。
pub(crate) struct Changes {
    table: &'static str,
    records: Vec<(String, String)>,
    mode: Mode,
}

enum Mode {
    Merge,
    Sync,
    Remove(Vec<String>),
    Clear,
}

impl Changes {
    pub(crate) fn merge<'a, T: Serialize + 'a>(
        table: &'static str,
        items: impl IntoIterator<Item = &'a T>,
        key: impl Fn(&T) -> &str,
    ) -> serde_json::Result<Self> {
        let records = items
            .into_iter()
            .map(|v| Ok((key(v).to_owned(), serde_json::to_string(v)?)))
            .collect::<serde_json::Result<_>>()?;
        Ok(Self {
            table,
            records,
            mode: Mode::Merge,
        })
    }
    pub(crate) fn sync<T: Serialize>(
        table: &'static str,
        items: &[T],
        key: impl Fn(&T) -> &str,
    ) -> serde_json::Result<Self> {
        let mut set = Self::merge(table, items, key)?;
        set.mode = Mode::Sync;
        Ok(set)
    }
    pub(crate) fn single(table: &'static str, item: &impl Serialize) -> serde_json::Result<Self> {
        Self::merge(table, [item], |_| "current")
    }
    pub(crate) fn remove(table: &'static str, ids: Vec<String>) -> Self {
        Self {
            table,
            records: vec![],
            mode: Mode::Remove(ids),
        }
    }
    pub(crate) fn clear(table: &'static str) -> Self {
        Self {
            table,
            records: vec![],
            mode: Mode::Clear,
        }
    }
    fn apply(&self, tx: &Transaction) -> Result<()> {
        let table = self.table;
        match &self.mode {
            Mode::Sync => {
                let keys = self.records.iter().map(|v| &v.0).collect::<Vec<_>>();
                tx.execute(
                    &format!(
                        "DELETE FROM mg_{table} WHERE id NOT IN (SELECT value FROM json_each(?1))"
                    ),
                    [serde_json::to_string(&keys)?],
                )?;
            }
            Mode::Remove(ids) => {
                let mut delete =
                    tx.prepare_cached(&format!("DELETE FROM mg_{table} WHERE id=?1"))?;
                for id in ids {
                    delete.execute([id])?;
                }
            }
            Mode::Clear => {
                tx.execute(&format!("DELETE FROM mg_{table}"), [])?;
            }
            Mode::Merge => (),
        }
        if self.records.is_empty() {
            return Ok(());
        }
        let mut stmt = tx.prepare_cached(&format!(
            "INSERT INTO mg_{table}(id,payload) VALUES(?1,?2)
            ON CONFLICT(id) DO UPDATE SET payload=excluded.payload WHERE payload<>excluded.payload"
        ))?;
        for (id, payload) in &self.records {
            stmt.execute(params![id, payload])?;
        }
        Ok(())
    }
}

fn initial_rows(s: &StoreSnapshot) -> serde_json::Result<Vec<Changes>> {
    Ok(vec![
        Changes::merge("accounts", &s.accounts, |v| &v.id)?,
        Changes::merge("tasks", &s.tasks, |v| &v.id)?,
        Changes::single("settings", &s.settings)?,
        Changes::merge("api_keys", &s.api_keys, |v| &v.id)?,
        Changes::merge("proxies", &s.proxies, |v| &v.id)?,
        Changes::merge("audit_logs", &s.audit_logs, |v| &v.id)?,
        Changes::merge("task_events", &s.task_events, |v| &v.id)?,
        Changes::merge("generation_jobs", &s.generation_jobs, |v| &v.task_id)?,
        Changes::single("weixin_binding", &s.weixin_binding)?,
        Changes::single("weixin_preferences", &s.weixin_preferences)?,
        Changes::merge("weixin_messages", &s.weixin_messages, |v| &v.id)?,
        Changes::merge("weixin_task_links", &s.weixin_task_links, |v| &v.task_id)?,
        Changes::merge(
            "weixin_notification_cursors",
            &s.weixin_notification_cursors,
            |v| &v.key,
        )?,
        Changes::merge(
            "weixin_account_notification_states",
            &s.weixin_account_notification_states,
            |v| &v.account_id,
        )?,
    ])
}

fn create(path: &Path, data: &StoreSnapshot) -> Result<()> {
    let mut db = Connection::open(path)?;
    let tx = db.transaction()?;
    create_schema(&tx)?;
    for change in initial_rows(data)? {
        change.apply(&tx)?;
    }
    // 按原顺序逐条回读并校验，重复主键、反序列化偏差都会终止迁移。
    let loaded = load_rows(&tx)?;
    if serde_json::to_vec(data)? != serde_json::to_vec(&loaded)? {
        return Err("迁移回读校验失败".into());
    }
    tx.commit()?;
    let check: String = db.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
    if check != "ok" {
        return Err("迁移完整性校验失败".into());
    }
    Ok(())
}

fn compact(s: &mut StoreSnapshot) {
    crate::video_api_response::restore_verification_tasks(s);
    for task in &mut s.tasks {
        compact_video(task)
    }
    for job in &mut s.generation_jobs {
        compact_job(job)
    }
}

fn migrate(source: &Path, target: &Path) -> Result<()> {
    let mut old = read_connection(source)?;
    let tx = old.transaction()?;
    if version(&tx)? != 0 {
        return Err("仅支持旧版 SQLite 快照".into());
    }
    let mut s = read_legacy(&tx)?;
    compact(&mut s);
    let tmp = tempfile::NamedTempFile::new_in(target.parent().ok_or("缺少目标目录")?)?;
    create(tmp.path(), &s)?;
    tmp.as_file().sync_all()?;
    tmp.persist_noclobber(target)?;
    println!(
        "迁移校验通过，账号 {}，任务 {}，队列 {}，日志 {}，事件 {}，代理 {}",
        s.accounts.len(),
        s.tasks.len(),
        s.generation_jobs.len(),
        s.audit_logs.len(),
        s.task_events.len(),
        s.proxies.len()
    );
    Ok(())
}

pub(crate) fn migrate_offline(source: &Path, target: &Path) -> std::io::Result<()> {
    migrate(source, target).map_err(std::io::Error::other)
}

pub(crate) fn load(path: &Path) -> Result<StoreSnapshot> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    if !is_sqlite(path) {
        return if path.try_exists()? {
            Ok(serde_json::from_reader(std::fs::File::open(path)?)?)
        } else {
            Ok(StoreSnapshot::default())
        };
    }
    if !path.try_exists()? {
        let s = StoreSnapshot::default();
        let tmp = tempfile::NamedTempFile::new_in(path.parent().ok_or("缺少数据目录")?)?;
        create(tmp.path(), &s)?;
        tmp.persist_noclobber(path)?;
        return Ok(s);
    }
    let mut db = read_connection(path)?;
    match version(&db)? {
        VERSION => {
            let tx = db.transaction()?;
            load_rows(&tx)
        }
        0 => {
            drop(db);
            // 本机启动升级也必须先生成一致备份，校验新文件后才原子替换。
            let backup = path.with_extension("pre-v2.sqlite");
            let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
            if backup.try_exists()? {
                return Err("旧版备份已存在，请检查上一次升级".into());
            }
            let mode: String = db.query_row("PRAGMA journal_mode=DELETE", [], |r| r.get(0))?;
            if mode != "delete" {
                return Err("旧库仍在使用".into());
            }
            drop(db);
            let tmp = tempfile::tempdir_in(path.parent().ok_or("缺少数据目录")?)?;
            let target = tmp.path().join("new.sqlite");
            migrate(path, &target)?;
            std::fs::hard_link(path, &backup)?;
            std::fs::rename(target, path)?;
            load(path)
        }
        _ => Err("不支持的数据库版本".into()),
    }
}

#[cfg(test)]
pub(crate) fn read_store_snapshot(path: &Path) -> StoreSnapshot {
    load(path).unwrap()
}

struct Write {
    changes: Vec<Changes>,
    done: mpsc::SyncSender<Result<()>>,
}

pub(crate) struct Writer(mpsc::SyncSender<Write>);

impl Writer {
    pub(crate) fn open(path: &Path) -> Result<Option<Self>> {
        if !is_sqlite(path) {
            return Ok(None);
        }
        let mut db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        db.busy_timeout(Duration::from_secs(5))?;
        db.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=1000;",
        )?;
        let (send, recv) = mpsc::sync_channel::<Write>(16);
        std::thread::Builder::new()
            .name("mediagen-sqlite".into())
            .spawn(move || {
                while let Ok(write) = recv.recv() {
                    let result = (|| {
                        let tx = db.transaction()?;
                        for change in write.changes {
                            change.apply(&tx)?;
                        }
                        tx.commit()?;
                        Ok(())
                    })();
                    let _ = write.done.send(result);
                }
            })?;
        Ok(Some(Self(send)))
    }

    pub(crate) fn commit(&self, changes: Vec<Changes>) -> Result<()> {
        let (done, recv) = mpsc::sync_channel(1);
        self.0
            .send(Write { changes, done })
            .map_err(|_| "SQLite 写入线程已退出")?;
        recv.recv()?
    }
}

#[cfg(test)]
#[path = "store_persistence_tests.rs"]
mod tests;
