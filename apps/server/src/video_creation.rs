use actix_web::{web, HttpRequest, HttpResponse, Responder};
use mediagen_core::TaskKind;
use serde_json::Value;
use uuid::Uuid;

use crate::access_control::hash_secret;
use crate::image_api_response::openai_error;
use crate::image_task_queue::ImageTaskReservation;
use crate::media_execution::{resolve_media_flow_context, ApiError};
use crate::routes::{api_key_allowed, api_key_from_request};
use crate::video_api::run_video_task;
use crate::video_api_response::{new_video_task, openai_video};
use crate::video_multipart::parse_video_request;
use crate::video_request::{validate_video_capabilities, OpenAiVideoRequest};
use crate::ServerState;

#[path = "video_capacity.rs"]
pub(crate) mod capacity;

struct AuthorizedVideoRequest {
    task_id: String,
    upload_use: crate::upload_cleanup::UploadUse,
    body: OpenAiVideoRequest,
    caller_key: String,
    owner_hash: String,
}

struct VideoSubmission {
    upload_use: crate::upload_cleanup::UploadUse,
    body: OpenAiVideoRequest,
    caller_key: String,
    task_id: String,
    first_account_id: String,
    reservation: ImageTaskReservation,
    concurrency: u32,
    response: Value,
}

pub async fn create_video(
    state: web::Data<ServerState>,
    request: HttpRequest,
    payload: web::Payload,
) -> impl Responder {
    let authorized = match authorize_video_request(&state, request, payload).await {
        Ok(authorized) => authorized,
        Err(response) => return response,
    };
    crate::model_api::refresh_before_dispatch(
        &state,
        &authorized.body.model,
        &authorized.caller_key,
    )
    .await;
    let submission = match prepare_video_submission(&state, authorized) {
        Ok(submission) => submission,
        Err(response) => return response,
    };
    HttpResponse::Ok().json(spawn_video_submission(state, submission))
}

async fn authorize_video_request(
    state: &web::Data<ServerState>,
    request: HttpRequest,
    payload: web::Payload,
) -> Result<AuthorizedVideoRequest, HttpResponse> {
    if !api_key_allowed(state, &request) {
        return Err(openai_error(401, "authentication_error", "invalid api key"));
    }
    let caller_key = api_key_from_request(&request)
        .ok_or_else(|| openai_error(401, "authentication_error", "invalid api key"))?;
    let mut body = parse_video_request(request, payload)
        .await
        .map_err(api_error_response)?;
    body.validate().map_err(api_error_response)?;
    // 先校验数量，再把 file_id 展开为可能很大的媒体内容。
    let (manifest, model) = state
        .plugin_loader
        .resolve_model(&body.model)
        .ok_or_else(|| {
            openai_error(
                404,
                "model_not_found",
                &format!("模型 {} 不存在", body.model),
            )
        })?;
    if model.task_kind != TaskKind::Video {
        return Err(openai_error(
            400,
            "model_task_kind_mismatch",
            "该模型不支持视频生成",
        ));
    }
    body.apply_manifest_defaults(manifest);
    validate_video_capabilities(manifest, &body).map_err(api_error_response)?;
    let task_id = format!("video_{}", Uuid::new_v4().simple());
    let upload_use = crate::upload_cleanup::register(
        state,
        &task_id,
        &caller_key,
        &serde_json::to_value(&body).expect("video request serialization"),
    )
    .await
    .map_err(|_| openai_error(400, "invalid_file_id", "文件不存在、已清理或无权访问"))?;
    let owner_hash = hash_secret(&caller_key);
    crate::video_file_refs::resolve_openai_video_file_refs(
        &state.file_root,
        &mut body,
        &owner_hash,
    )
    .await
    .map_err(api_error_response)?;
    Ok(AuthorizedVideoRequest {
        task_id,
        upload_use,
        body,
        caller_key,
        owner_hash,
    })
}

fn prepare_video_submission(
    state: &web::Data<ServerState>,
    authorized: AuthorizedVideoRequest,
) -> Result<VideoSubmission, HttpResponse> {
    let AuthorizedVideoRequest {
        task_id,
        upload_use,
        body,
        caller_key,
        owner_hash,
    } = authorized;
    let settings = state.store.settings();
    let reservation = state
        .video_task_queue
        .reserve_with_limit(settings.video_task_queue_limit, "视频")
        .map_err(|message| openai_error(429, "queue_full", &message))?;

    let encrypted = state
        .credential_cipher
        .encrypt(&serde_json::json!({"request":body,"caller_key":caller_key}).to_string())
        .map_err(|_| openai_error(500, "storage_error", "保存视频恢复请求失败"))?;
    // 选定账号和登记排队占用必须原子完成，避免并发提交时都选中同一空闲账号。
    let (first_account_id, response) = state.store.with_account_dispatch(|| {
        let context = resolve_media_flow_context(
            state,
            &body.model,
            TaskKind::Video,
            Some(&caller_key),
            task_id.clone(),
        )
        .map_err(api_error_response)?;
        let mut task = new_video_task(
            &task_id,
            context.manifest,
            &context.model.model_id,
            &body,
            &context.account.id,
            &owner_hash,
        );
        let mut metadata: Value =
            serde_json::from_str(task.result_data.as_deref().unwrap_or("{}")).unwrap_or_default();
        metadata["_recovery_ciphertext"] = Value::String(encrypted);
        task.result_data = Some(metadata.to_string());
        let first_account_id = context.account.id.clone();
        let response = openai_video(&task);
        state.store.insert_task(task);
        Ok::<_, HttpResponse>((first_account_id, response))
    })?;
    state
        .store
        .add_task_event(&task_id, "info", "视频任务进入队列".to_string());
    Ok(VideoSubmission {
        upload_use,
        body,
        caller_key,
        task_id,
        first_account_id,
        reservation,
        concurrency: settings.video_task_concurrency,
        response,
    })
}

fn spawn_video_submission(state: web::Data<ServerState>, submission: VideoSubmission) -> Value {
    let VideoSubmission {
        upload_use,
        body,
        caller_key,
        task_id,
        first_account_id,
        reservation,
        concurrency,
        response,
    } = submission;
    actix_web::rt::spawn(async move {
        let _upload_use = upload_use;
        let Some(task) = state.store.read_tasks(|ts| {
            ts.iter()
                .find(|t| t.id == task_id)
                .map(crate::store::TaskRecord::dispatch_snapshot)
        }) else {
            return;
        };
        if state
            .plugin_loader
            .get_plugin(&task.platform)
            .and_then(capacity::limit)
            .is_some()
        {
            // 保留总队列名额；执行并发由账号独立控制。
            let _reservation = reservation;
            if let Some(account) = capacity::admit(&state, &task, &caller_key).await {
                run_recoverable_video(&state, body, caller_key, task_id, account).await;
            }
            return;
        }
        let _permit = reservation.activate_with_concurrency(concurrency).await;
        state.store.start_task(&task_id);
        run_recoverable_video(&state, body, caller_key, task_id, first_account_id).await;
    });
    response
}

fn api_error_response((status, code, message): ApiError) -> HttpResponse {
    openai_error(status, code, &message)
}

async fn run_recoverable_video(
    state: &web::Data<ServerState>,
    body: OpenAiVideoRequest,
    key: String,
    id: String,
    mut account: String,
) {
    loop {
        match run_video_task(
            state,
            body.clone(),
            key.clone(),
            id.clone(),
            account.clone(),
        )
        .await
        {
            Ok(_) => break,
            // 接管流程已写入待验证状态。不能覆盖它，也不能把内部会话编号写入视频错误。
            Err((_, "task_cancelled" | "verification_required", _)) => break,
            Err((_, "temporary_unavailable", _)) => {
                // 只有仍在执行的原任务可以恢复。插件已结束的失败不能被外层重新提交。
                if !is_processing(state, &id) {
                    break;
                }
                state
                    .store
                    .add_task_event(&id, "info", "等待恢复原视频任务".into());
                tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                let Some(bound) = state.store.read_tasks(|ts| {
                    ts.iter()
                        .find(|t| t.id == id && t.status == "processing")
                        .and_then(|t| t.account_id.clone())
                }) else {
                    break;
                };
                account = bound;
            }
            Err((_, code, message)) => {
                state
                    .store
                    .fail_task(&id, format!("generation_failed: {code}: {message}"));
                break;
            }
        }
    }
}

fn is_processing(state: &ServerState, id: &str) -> bool {
    state
        .store
        .task_by_id(id)
        .is_some_and(|task| task.status == "processing")
}

fn saved_video(
    state: &ServerState,
    task: &crate::store::TaskRecord,
) -> Result<(OpenAiVideoRequest, String, String), String> {
    let metadata: Value = serde_json::from_str(task.result_data.as_deref().unwrap_or("{}"))
        .map_err(|_| "视频恢复记录无效")?;
    let ciphertext = metadata["_recovery_ciphertext"]
        .as_str()
        .ok_or("视频未保存恢复请求")?;
    let mut value: Value = serde_json::from_str(&state.credential_cipher.decrypt(ciphertext)?)
        .map_err(|_| "视频恢复请求无效")?;
    let key = value["caller_key"]
        .as_str()
        .ok_or("视频恢复缺少调用方")?
        .to_owned();
    if key.is_empty() || metadata["_owner_hash"] != hash_secret(&key) {
        return Err("视频恢复记录归属不符".into());
    }
    let account = state
        .store
        .account_by_id(task.account_id.as_deref().ok_or("视频原账号缺失")?)
        .filter(|account| account.platform == task.platform)
        .ok_or("视频原账号不存在")?;
    let body: OpenAiVideoRequest =
        serde_json::from_value(value["request"].take()).map_err(|_| "视频恢复参数无效")?;
    body.validate().map_err(|(_, _, message)| message)?;
    Ok((body, key, account.id))
}

pub(crate) fn recover_pending(state: web::Data<ServerState>) {
    for pool in capacity::summary(&state) {
        println!("[mediagen-server] video capacity {pool}");
    }
    let mut tasks = state.store.read_tasks(|ts| {
        ts.iter()
            .filter(|t| {
                t.task_kind == "video" && matches!(t.status.as_str(), "processing" | "queued")
            })
            .map(crate::store::TaskRecord::dispatch_snapshot)
            .collect::<Vec<_>>()
    });
    tasks.sort_by_key(|t| (t.status != "processing", t.created_at.clone()));
    for task in tasks {
        spawn_saved_video(state.clone(), task);
    }
    // 旧版本可能只恢复了账号，仍有同账号的视频停在待验证状态。
    for account in state.store.list_accounts(None) {
        resume_verified_tasks(&state, &account.id, None);
    }
}

pub(crate) fn resume_verified_tasks(
    state: &ServerState,
    account_id: &str,
    confirmed_task: Option<&str>,
) {
    for task in state
        .store
        .resume_tasks_after_verification(account_id, confirmed_task)
    {
        state
            .store
            .add_task_event(&task.id, "info", "账号验证已完成，任务已重新排队".into());
        if task.task_kind == "video" {
            spawn_saved_video(web::Data::new(state.clone()), task);
        }
    }
}

fn spawn_saved_video(state: web::Data<ServerState>, task: crate::store::TaskRecord) {
    actix_web::rt::spawn(async move {
        // 同一账号可能打开了多个接管窗口，恢复前关闭原任务遗留的窗口。
        crate::routes::cancel_task_browser_sessions(&state, &task.id).await;
        // 历史素材可能很大，分批解密，避免拖住正在回读结果的任务和 CLI 心跳。
        static DECODE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
        let Ok(permit) = DECODE.acquire().await else {
            return;
        };
        let source = state.clone();
        let id = task.id.clone();
        let decoded = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let saved = source.store.task_by_id(&id).ok_or("视频恢复任务不存在")?;
            saved_video(&source, &saved)
        })
        .await;
        let (body, key, account) = match decoded {
            Ok(Ok(value)) => value,
            Ok(Err(message)) => {
                state.store.fail_task(&task.id, message);
                return;
            }
            Err(_) => {
                state
                    .store
                    .fail_task(&task.id, "视频恢复请求读取失败".into());
                return;
            }
        };
        while state.store.read_tasks(|tasks| {
            tasks
                .iter()
                .any(|t| t.id == task.id && t.status == task.status)
        }) {
            let released = state.store.dispatch_notify.notified();
            let settings = state.store.settings();
            if let Ok(reservation) = state
                .video_task_queue
                .reserve_with_limit(settings.video_task_queue_limit, "视频")
            {
                if state
                    .plugin_loader
                    .get_plugin(&task.platform)
                    .and_then(capacity::limit)
                    .is_some()
                {
                    let _reservation = reservation;
                    if let Some(bound) = capacity::admit(&state, &task, &key).await {
                        run_recoverable_video(&state, body, key, task.id, bound).await;
                    }
                    return;
                }
                let _permit = reservation
                    .activate_with_concurrency(settings.video_task_concurrency)
                    .await;
                match try_start_saved_video(&state, &task, &account, &key) {
                    Ok(VideoAdmission::Start) => {
                        run_recoverable_video(&state, body, key, task.id, account).await;
                        return;
                    }
                    Ok(VideoAdmission::Stop) => return,
                    Ok(VideoAdmission::Wait) => {}
                    Err(message) => {
                        state.store.fail_task(&task.id, message.into());
                        return;
                    }
                }
            }
            tokio::select! {
                _ = released => {},
                _ = tokio::time::sleep(std::time::Duration::from_secs(2)) => {},
            }
        }
    });
}

enum VideoAdmission {
    Start,
    Wait,
    Stop,
}

// 同账号的待恢复视频不能互相占满并发。拿到全局执行槽后，再按原账号的限额和间隔准入。
fn try_start_saved_video(
    state: &ServerState,
    task: &crate::store::TaskRecord,
    account_id: &str,
    key: &str,
) -> Result<VideoAdmission, &'static str> {
    state.store.with_account_dispatch(|| {
        if !state.store.read_tasks(|tasks| {
            tasks.iter().any(|t| {
                t.id == task.id && t.status == task.status && t.account_id == task.account_id
            })
        }) {
            return Ok(VideoAdmission::Stop);
        }
        let account = state
            .store
            .account_by_id(account_id)
            .ok_or("视频原账号不存在")?;
        if !state.store.global_api_key_allowed(key)
            && !crate::access_control::account_key_allowed(&account.api_key, key)
        {
            return Err("视频调用方授权已失效");
        }
        if account.login_state == "verification_required" {
            state
                .store
                .require_task_verification(&task.id, "平台要求人工验证".into());
            return Ok(VideoAdmission::Stop);
        }
        // 重启前已在执行的任务本身就在并发计数内，不能再申请一次。
        if task.status == "queued" {
            if !crate::store_quota::account_can_wait_for_kind(&account, "video") {
                return Err("原视频账号不可用，请检查账号状态和额度");
            }
            let mut tasks = state.store.dispatch_tasks(Some(&task.id));
            tasks.retain(|t| t.task_kind != "video" || t.status != "queued");
            if !crate::store_helpers::account_ready_for_kind(&account, &tasks, "video") {
                return Ok(VideoAdmission::Wait);
            }
            state.store.start_task(&task.id);
        }
        Ok(VideoAdmission::Start)
    })
}

#[cfg(test)]
#[path = "video_creation_tests.rs"]
mod tests;
