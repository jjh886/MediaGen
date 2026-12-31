use crate::store::AppStore;
use crate::store_persistence::Changes;
use std::sync::{atomic::Ordering, Mutex, MutexGuard};

pub(crate) enum Save {
    Accounts,
    Settings,
    Proxies,
    Weixin,
    Audit,
    Events,
    Tasks(Vec<String>),
    Queue(Vec<String>),
    Startup,
}

#[derive(Default)]
pub(crate) struct Cursor {
    pub logs: usize,
    pub last_log: Option<String>,
    pub events: usize,
    retry: Vec<Save>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

impl AppStore {
    pub(crate) fn save(&self, scope: Save) {
        let _ = self.try_save(scope);
    }

    pub(crate) fn try_save(&self, scope: Save) -> Result<(), String> {
        // 先串行化变更收集，再读最新值，防止较早的写请求覆盖新状态。
        let mut cursor = lock(&self.snapshot_writer);
        let result = if let Some(writer) = &self.writer {
            cursor.retry.push(scope);
            let mut pending = std::mem::take(&mut cursor.retry);
            let mut next = Cursor {
                logs: cursor.logs,
                last_log: cursor.last_log.clone(),
                events: cursor.events,
                ..Default::default()
            };
            let mut sets = Vec::new();
            let result = pending
                .iter()
                .try_for_each(|s| self.collect_changes(s, &mut next, &mut sets))
                .map_err(|e| e.to_string())
                .and_then(|_| writer.commit(sets).map_err(|e| e.to_string()));
            if result.is_ok() {
                *cursor = next;
            } else {
                cursor.retry = std::mem::take(&mut pending);
            }
            result
        } else {
            self.save_json().map_err(|e| e.to_string())
        };
        self.write_failed.store(result.is_err(), Ordering::Release);
        result.map_err(|reason| {
            tracing::error!(error=%reason,"应用数据写入失败");
            eprintln!("[mediagen-server] 应用数据写入失败：{reason}");
            "数据保存失败，请检查服务端存储".to_string()
        })
    }

    fn save_json(&self) -> std::io::Result<()> {
        let mut tmp = tempfile::NamedTempFile::new_in(
            self.path.parent().unwrap_or(std::path::Path::new(".")),
        )?;
        serde_json::to_writer_pretty(&mut tmp, &self.snapshot())?;
        tmp.persist(&self.path)?;
        Ok(())
    }

    fn collect_changes(
        &self,
        scope: &Save,
        cursor: &mut Cursor,
        out: &mut Vec<Changes>,
    ) -> serde_json::Result<()> {
        if matches!(scope, Save::Startup | Save::Accounts) {
            out.push(Changes::sync("accounts", &lock(&self.accounts), |v| &v.id)?);
        }
        if matches!(scope, Save::Startup | Save::Settings) {
            out.push(Changes::single("settings", &*lock(&self.settings))?);
            out.push(Changes::sync("api_keys", &lock(&self.api_keys), |v| &v.id)?);
        }
        match scope {
            Save::Accounts | Save::Settings => (),
            Save::Startup => {}
            Save::Proxies => out.push(Changes::sync("proxies", &lock(&self.proxies), |v| &v.id)?),
            Save::Tasks(ids) | Save::Queue(ids) => {
                let keys: std::collections::HashSet<_> = ids.iter().map(String::as_str).collect();
                let tasks = lock(&self.tasks);
                let selected: Vec<_> = tasks
                    .iter()
                    .filter(|t| keys.contains(t.id.as_str()))
                    .collect();
                if selected.len() != keys.len() {
                    let existing: std::collections::HashSet<_> =
                        selected.iter().map(|t| t.id.as_str()).collect();
                    out.push(Changes::remove(
                        "tasks",
                        keys.difference(&existing).map(|v| v.to_string()).collect(),
                    ));
                }
                out.push(Changes::merge("tasks", selected, |t| &t.id)?);
                if matches!(scope, Save::Queue(_)) {
                    let jobs = lock(&self.generation_jobs);
                    out.push(Changes::merge(
                        "generation_jobs",
                        jobs.iter().filter(|j| keys.contains(j.task_id.as_str())),
                        |j| &j.task_id,
                    )?);
                }
            }
            Save::Audit => {
                let logs = lock(&self.audit_logs);
                if cursor.logs > 0
                    && logs.get(cursor.logs - 1).map(|l| &l.id) != cursor.last_log.as_ref()
                {
                    out.push(Changes::clear("audit_logs"));
                    cursor.logs = 0;
                }
                out.push(Changes::merge("audit_logs", &logs[cursor.logs..], |v| {
                    &v.id
                })?);
                cursor.logs = logs.len();
                cursor.last_log = logs.last().map(|l| l.id.clone());
            }
            Save::Events => {
                let events = lock(&self.task_events);
                out.push(Changes::merge(
                    "task_events",
                    &events[cursor.events..],
                    |v| &v.id,
                )?);
                cursor.events = events.len();
            }
            Save::Weixin => {
                out.push(Changes::single(
                    "weixin_binding",
                    &*lock(&self.weixin_binding),
                )?);
                out.push(Changes::single(
                    "weixin_preferences",
                    &*lock(&self.weixin_preferences),
                )?);
                out.push(Changes::sync(
                    "weixin_messages",
                    &lock(&self.weixin_messages),
                    |v| &v.id,
                )?);
                out.push(Changes::sync(
                    "weixin_task_links",
                    &lock(&self.weixin_task_links),
                    |v| &v.task_id,
                )?);
                out.push(Changes::sync(
                    "weixin_notification_cursors",
                    &lock(&self.weixin_notification_cursors),
                    |v| &v.key,
                )?);
                out.push(Changes::sync(
                    "weixin_account_notification_states",
                    &lock(&self.weixin_account_notification_states),
                    |v| &v.account_id,
                )?);
            }
        }
        Ok(())
    }
}
impl Cursor {
    pub(crate) fn new(s: &crate::store::StoreSnapshot) -> Self {
        Self {
            logs: s.audit_logs.len(),
            last_log: s.audit_logs.last().map(|v| v.id.clone()),
            events: s.task_events.len(),
            ..Default::default()
        }
    }
}
