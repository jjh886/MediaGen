use crate::image_request::OpenAiImageRequest;
use crate::store::{GenerationJobRecord, GenerationJobState, TaskRecord};

use super::owner_key;

/// 生产入队与测试共用同一构造器，避免任务记录和调度记录的字段规则漂移。
pub(crate) fn queued_image_records(
    task_id: String,
    platform: String,
    body: &OpenAiImageRequest,
    caller_key: &str,
    credential_ciphertext: String,
    now: String,
) -> Result<(TaskRecord, GenerationJobRecord), serde_json::Error> {
    let task = TaskRecord {
        id: task_id.clone(),
        platform,
        task_kind: "image".to_string(),
        model_id: body.model.clone(),
        prompt: body.prompt_text(),
        account_id: None,
        status: "pending".to_string(),
        result_url: None,
        storage_key: None,
        error_message: None,
        result_data: None,
        created_at: now.clone(),
        completed_at: None,
    };
    Ok(queued_records(
        task,
        serde_json::to_string(body)?,
        caller_key,
        credential_ciphertext,
    ))
}

pub(super) fn queued_records(
    task: TaskRecord,
    request_json: String,
    caller_key: &str,
    credential_ciphertext: String,
) -> (TaskRecord, GenerationJobRecord) {
    let now = task.created_at.clone();
    let job = GenerationJobRecord {
        task_id: task.id.clone(),
        owner_key: owner_key(caller_key),
        task_kind: task.task_kind.clone(),
        request_json,
        credential_ciphertext,
        state: GenerationJobState::Queued,
        priority: 100,
        queue_seq: 0,
        next_attempt_at: now.clone(),
        retry_count: 0,
        last_failure_category: None,
        last_error_summary: None,
        lease_until: None,
        created_at: now.clone(),
        updated_at: now,
        started_at: None,
        completed_at: None,
    };
    (task, job)
}

/// 持久队列只领取当前确有可用账号的任务；限额、冷却和并发统一复用协议准入。
pub(super) fn runnable(state: &crate::ServerState, job: &GenerationJobRecord) -> bool {
    let Some(task) = state.store.task_by_id(&job.task_id) else {
        return true;
    };
    if task.status == "verification_required" {
        return false;
    }
    if state.store.read_tasks(|tasks| {
        tasks.iter().any(|waiting| {
            waiting.platform == task.platform
                && waiting.id != task.id
                && waiting.status == "queued"
                && waiting.task_kind == task.task_kind
                && state.store.generation_job(&waiting.id, None).is_none()
        })
    }) {
        return false;
    }
    let Some(manifest) = state.plugin_loader.get_plugin(&task.platform) else {
        return true;
    };
    let Ok(key) = state.credential_cipher.decrypt(&job.credential_ciphertext) else {
        return true;
    };
    crate::protocol_task::select_affinity_account(
        state,
        manifest,
        &task.model_id,
        &task.task_kind,
        &key,
        &task.id,
        None,
        None,
    )
    .is_ok()
}

/// 已排队任务的权限或额度消失后仍须被领取，才能向客户端返回终止错误。
pub(super) fn unavailable_text_account(
    state: &crate::ServerState,
    job: &GenerationJobRecord,
) -> bool {
    if job.task_kind != "text" {
        return false;
    }
    let Some(task) = state.store.task_by_id(&job.task_id) else {
        return false;
    };
    let Some(manifest) = state.plugin_loader.get_plugin(&task.platform) else {
        return false;
    };
    let Ok(key) = state.credential_cipher.decrypt(&job.credential_ciphertext) else {
        return false;
    };
    crate::protocol_queue::check_model_accounts(
        state,
        manifest,
        &task.model_id,
        "text",
        &key,
        task.account_id.as_deref(),
    )
    .is_err()
}
