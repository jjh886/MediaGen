use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::Mutex,
    time::Duration,
};

use actix_web::web;
use serde_json::Value;

use crate::{file_api, store::GenerationJobState, ServerState};

// 登记与删除串行，执行中的请求另外持有引用，避免完成状态重放时误删文件。
static FILES: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static ACTIVE: Mutex<Option<HashMap<(PathBuf, String), usize>>> = Mutex::new(None);

pub(crate) struct UploadUse(PathBuf, String);

impl Drop for UploadUse {
    fn drop(&mut self) {
        let mut active = ACTIVE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(count) = active
            .as_mut()
            .and_then(|v| v.get_mut(&(self.0.clone(), self.1.clone())))
        {
            *count -= 1;
            if *count == 0 {
                active
                    .as_mut()
                    .unwrap()
                    .remove(&(self.0.clone(), self.1.clone()));
            }
        }
    }
}

fn active(scope: &std::path::Path, task: &str) -> UploadUse {
    let guard = UploadUse(scope.to_owned(), task.into());
    *ACTIVE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_or_insert_with(HashMap::new)
        .entry((guard.0.clone(), guard.1.clone()))
        .or_default() += 1;
    guard
}

fn busy(scope: &std::path::Path, task: &str) -> bool {
    ACTIVE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .is_some_and(|values| values.contains_key(&(scope.to_owned(), task.into())))
}

pub(crate) async fn workspace_use(profile: &str, task: &str) -> UploadUse {
    let _lock = FILES.lock().await;
    active(std::path::Path::new(profile), task)
}

pub(crate) async fn register(
    state: &ServerState,
    task: &str,
    key: &str,
    request: &Value,
) -> Result<UploadUse, String> {
    let _lock = FILES.lock().await;
    let guard = active(&state.file_root, task);
    // 已完成请求由检查点重放，不再读取已释放的上传原件。
    if state
        .store
        .task_by_id(task)
        .is_some_and(|v| v.status == "completed")
    {
        return Ok(guard);
    }
    let owner = crate::access_control::hash_secret(key);
    let mut ids = Vec::new();
    file_ids(request, &mut ids);
    ids.sort();
    ids.dedup();
    for id in ids {
        let mut record = file_api::read_record_for_owner(&state.file_root, &id, &owner).await?;
        if !record.used_by.iter().any(|value| value == task) {
            record.used_by.push(task.into());
            file_api::write_record(&state.file_root, &record).await?;
        }
    }
    Ok(guard)
}

fn file_ids(value: &Value, ids: &mut Vec<String>) {
    match value {
        Value::Object(fields) => {
            if let Some(id) = fields.get("file_id").and_then(Value::as_str) {
                ids.push(id.into());
            }
            for name in [
                "input",
                "messages",
                "content",
                "file",
                "images",
                "mask",
                "input_reference",
                "input_references",
                "video_reference",
                "video_references",
                "audio_reference",
                "audio_references",
            ] {
                if let Some(child) = fields.get(name) {
                    file_ids(child, ids);
                }
            }
        }
        Value::Array(values) => {
            for child in values {
                file_ids(child, ids);
            }
        }
        _ => {}
    }
}

fn terminal(state: &ServerState, id: &str) -> bool {
    if let Some(job) = state
        .store
        .generation_jobs
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .find(|job| job.task_id == id)
    {
        return matches!(
            job.state,
            GenerationJobState::Completed
                | GenerationJobState::Failed
                | GenerationJobState::Cancelled
        );
    }
    state
        .store
        .tasks
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .find(|task| task.id == id)
        .is_some_and(|task| {
            matches!(task.status.as_str(), "completed" | "cancelled")
                || (task.status == "failed"
                    && task.error_message.as_deref().is_some_and(|error| {
                        matches!(
                            error.split(':').next().unwrap_or(""),
                            "insufficient_quota"
                                | "no_available_account_for_model"
                                | "conversation_unavailable"
                                | "recovery_exhausted"
                                | "generation_failed"
                                | "upstream_generation_failed"
                                | "attachment_limit_exceeded"
                                | "proxy_unavailable"
                        )
                    }))
        })
}

fn needs_history(state: &ServerState, id: &str) -> bool {
    let Some(value) = state
        .store
        .task_by_id(id)
        .and_then(|v| v.result_data)
        .and_then(|v| serde_json::from_str::<Value>(&v).ok())
    else {
        return false;
    };
    if value["response"].is_object() {
        return true;
    }
    value["conversation_session_id"]
        .as_str()
        .is_some_and(|session| {
            crate::conversation_affinity::read_session(state, session)
                .map_or(true, |saved| saved.is_some())
        })
}

const DAY: i64 = 24 * 60 * 60;

struct Retention {
    cutoff: i64,
    history: bool,
    recovering: HashSet<String>,
}

impl Retention {
    fn expired(&self, state: &ServerState, id: &str) -> bool {
        if self.recovering.contains(id) {
            return false;
        }
        if state
            .store
            .generation_jobs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .any(|j| {
                j.task_id == id
                    && !matches!(
                        j.state,
                        GenerationJobState::Completed
                            | GenerationJobState::Failed
                            | GenerationJobState::Cancelled
                    )
            })
        {
            return false;
        }
        state.store.read_tasks(|tasks| {
            let Some(t) = tasks.iter().find(|t| t.id == id) else {
                return true;
            };
            matches!(t.status.as_str(), "completed" | "failed" | "cancelled")
                && t.completed_at
                    .as_deref()
                    .and_then(|v| chrono::DateTime::parse_from_rfc3339(v).ok())
                    .is_some_and(|t| t.timestamp() <= self.cutoff)
        })
    }

    fn can_remove_upload(&self, state: &ServerState, record: &file_api::FileRecord) -> bool {
        let old = record.created_at > 0 && record.created_at <= self.cutoff;
        if record.used_by.is_empty() {
            return old;
        }
        record.used_by.iter().all(|id| {
            if busy(&state.file_root, id) || self.recovering.contains(id) {
                return false;
            }
            if state.store.read_tasks(|tasks| {
                tasks
                    .iter()
                    .any(|t| t.id == *id && t.status == "verification_required")
            }) {
                return false;
            }
            let expired = old && self.expired(state, id);
            if expired && self.history {
                return true;
            }
            (expired || terminal(state, id)) && !needs_history(state, id)
        })
    }
}

pub(crate) async fn sweep(state: &ServerState) -> std::io::Result<()> {
    if let Err(message) = crate::request_receipts::expire(state).await {
        tracing::warn!(%message,"请求回执清理失败");
    }
    let policy = Retention {
        cutoff: chrono::Utc::now().timestamp() - DAY,
        history: false,
        recovering: crate::request_receipts::recovering_tasks(state).await?,
    };
    sweep_with(state, &policy).await
}

async fn sweep_with(state: &ServerState, policy: &Retention) -> std::io::Result<()> {
    if state
        .store
        .write_failed
        .load(std::sync::atomic::Ordering::Acquire)
    {
        return Err(std::io::Error::other("存储异常，暂停附件清理"));
    }
    let mut entries = tokio::fs::read_dir(&state.file_root).await?;
    let mut count = 0;
    let mut bytes = 0u64;
    while let Some(entry) = entries.next_entry().await? {
        let path = entry.path();
        if path.extension().and_then(|v| v.to_str()) != Some("json")
            || !entry.file_type().await?.is_file()
        {
            continue;
        }
        let _lock = FILES.lock().await;
        let record = match file_api::read_record_path(&path).await {
            Ok(record)
                if file_api::validate_file_id(&record.id).is_ok()
                    && file_api::metadata_path(&state.file_root, &record.id) == path =>
            {
                record
            }
            _ => continue,
        };
        if !policy.can_remove_upload(state, &record) {
            continue;
        }
        remove_file(&file_api::content_path(&state.file_root, &record.id)).await?;
        remove_file(&path).await?;
        bytes = bytes.saturating_add(record.bytes);
        count += 1;
    }
    if count > 0 {
        eprintln!("[mediagen-server] 已清理 {count} 个上传文件，共 {bytes} 字节");
    }
    sweep_workspaces(state, policy).await
}

async fn directory(path: &std::path::Path) -> std::io::Result<Option<tokio::fs::ReadDir>> {
    match tokio::fs::symlink_metadata(path).await {
        Ok(metadata) if metadata.is_dir() => tokio::fs::read_dir(path).await.map(Some),
        Ok(_) => Ok(None),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

async fn sweep_workspaces(state: &ServerState, policy: &Retention) -> std::io::Result<()> {
    let mut profiles: HashSet<PathBuf> = state
        .store
        .list_accounts(None)
        .into_iter()
        .filter(|a| !a.profile_dir.is_empty())
        .map(|a| PathBuf::from(a.profile_dir))
        .collect();
    // 已移除账号的任务副本也在浏览器根目录下，绝不删除资料目录本身。
    if let Some(mut dirs) = directory(state.browser_gateway.profile_root()).await? {
        while let Some(d) = dirs.next_entry().await? {
            if d.file_type().await?.is_dir() {
                profiles.insert(d.path());
            }
        }
    }
    let mut tasks = None;
    for root in profiles {
        if tokio::fs::symlink_metadata(&root)
            .await
            .is_ok_and(|m| m.is_symlink())
        {
            continue;
        }
        let Some(mut entries) = directory(&root.join("workspaces")).await? else {
            continue;
        };
        while let Some(entry) = entries.next_entry().await? {
            if !entry.file_type().await?.is_dir() {
                continue;
            }
            let name = entry.file_name();
            let Some(hash) = name
                .to_str()
                .filter(|s| s.len() == 64 && s.bytes().all(|v| v.is_ascii_hexdigit()))
            else {
                continue;
            };
            let map = tasks.get_or_insert_with(|| {
                state.store.read_tasks(|list| {
                    list.iter()
                        .map(|t| (crate::access_control::hash_secret(&t.id), t.id.clone()))
                        .collect::<HashMap<_, _>>()
                })
            });
            let Some(task) = map.get(hash) else { continue };
            let _lock = FILES.lock().await;
            if busy(&state.file_root, task)
                || busy(&root, task)
                || policy.recovering.contains(task)
                || (!terminal(state, task) && !policy.expired(state, task))
            {
                continue;
            }
            match tokio::fs::remove_dir_all(entry.path()).await {
                Ok(()) => (),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
                Err(e) => return Err(e),
            }
        }
    }
    Ok(())
}

async fn remove_file(path: &std::path::Path) -> std::io::Result<()> {
    match tokio::fs::remove_file(path).await {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

pub(crate) fn start_worker(state: web::Data<ServerState>) {
    actix_web::rt::spawn(async move {
        loop {
            if let Err(error) = sweep(&state).await {
                eprintln!(
                    "{}",
                    serde_json::json!({"event":"upload_cleanup_failed","error":error.to_string(),"retry_seconds":10})
                );
            }
            tokio::time::sleep(Duration::from_secs(10)).await;
        }
    });
}

#[cfg(test)]
#[path = "upload_cleanup_tests.rs"]
mod tests;
