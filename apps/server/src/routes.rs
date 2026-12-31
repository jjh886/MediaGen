use actix_web::{web, HttpRequest, HttpResponse, Responder};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::access_control::mask_account_keys;
use crate::net_client::proxy_url_without_auth;
use crate::pagination::{paginate, PageQuery};
use crate::{
    store::{AccountRecord, AccountUpdate, SettingsUpdate, TaskRecord},
    ServerState,
};

pub async fn health(state: Option<web::Data<ServerState>>) -> impl Responder {
    if state.is_some_and(|s| {
        s.store
            .write_failed
            .load(std::sync::atomic::Ordering::Acquire)
    }) {
        return HttpResponse::ServiceUnavailable()
            .json(json!({"ok":false,"error":"storage_write_failed"}));
    }
    let install_root = std::env::current_dir()
        .ok()
        .map(|path| path.to_string_lossy().to_string())
        .unwrap_or_default();
    HttpResponse::Ok().json(serde_json::json!({
        "ok": true,
        "service": "mediagen-server",
        "version": env!("CARGO_PKG_VERSION"),
        "install_root": install_root,
        "pid": std::process::id()
    }))
}

pub async fn setup() -> impl Responder {
    HttpResponse::Ok().json(serde_json::json!({
        "ok": true,
        "configured": true
    }))
}

pub async fn plugins(state: web::Data<ServerState>) -> impl Responder {
    let data: Vec<_> = state
        .plugin_loader
        .sorted_plugins()
        .into_iter()
        .map(|manifest| {
            let models: Vec<_> = manifest.models.iter().filter(|m| m.catalog_visible()).collect();
            serde_json::json!({
                "platform_id": manifest.platform_id,
                "display_name": manifest.display_name,
                "sort_order": manifest.sort_order,
                "adapter_mode": manifest.adapter_mode,
                "login_url": manifest.login_url,
                "workspace_url": manifest.workspace_url,
                "models": models,
                "tiers": manifest.tiers,
                // 配置结构由插件声明；服务端只按公共协议原样透传，不解释字段含义。
                "generation_settings": manifest.extra.get("generation_settings").cloned().unwrap_or(Value::Null),
                "runtime_control": manifest.extra.get("runtime_control").cloned().unwrap_or(Value::Null),
                "model_count": models.len(),
                "supports_registration": manifest.extra
                    .get("registration")
                    .and_then(|value| value.get("enabled"))
                    .and_then(|value| value.as_bool())
                    .unwrap_or(false),
            })
        })
        .collect();
    HttpResponse::Ok().json(serde_json::json!({ "data": data }))
}

#[derive(Deserialize)]
pub struct AccountQuery {
    platform: Option<String>,
    limit: Option<usize>,
    offset: Option<usize>,
}

pub async fn accounts(
    state: web::Data<ServerState>,
    query: web::Query<AccountQuery>,
) -> impl Responder {
    let mut accounts = state.store.list_accounts(query.platform.as_deref());
    accounts.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    let page = PageQuery::new(query.limit, query.offset);
    let data = paginate(accounts, &page)
        .into_iter()
        .map(public_account)
        .collect::<Vec<_>>();
    HttpResponse::Ok().json(json!({ "data": data }))
}

pub async fn account(state: web::Data<ServerState>, path: web::Path<String>) -> impl Responder {
    match state.store.account_by_id(&path.into_inner()) {
        Some(account) => HttpResponse::Ok().json(json!({ "data": public_account(account) })),
        None => HttpResponse::NotFound().json(json!({ "error": "account not found" })),
    }
}

pub async fn account_summary(state: web::Data<ServerState>) -> impl Responder {
    let accounts = state.store.list_accounts(None);
    let available = accounts
        .iter()
        .filter(|account| account.login_state == "available")
        .count();
    HttpResponse::Ok().json(json!({
        "data": { "available": available, "total": accounts.len() }
    }))
}

pub async fn update_account(
    state: web::Data<ServerState>,
    path: web::Path<String>,
    payload: web::Json<AccountUpdate>,
) -> impl Responder {
    match state
        .store
        .update_account(&path.into_inner(), payload.into_inner())
    {
        Some(account) => HttpResponse::Ok().json(json!({ "data": public_account(account) })),
        None => HttpResponse::NotFound().json(json!({ "error": "account not found" })),
    }
}

pub async fn delete_account(
    state: web::Data<ServerState>,
    path: web::Path<String>,
) -> impl Responder {
    if state.store.delete_account(&path.into_inner()) {
        HttpResponse::Ok().json(serde_json::json!({ "ok": true }))
    } else {
        HttpResponse::NotFound().json(serde_json::json!({ "error": "account not found" }))
    }
}

#[derive(Deserialize)]
pub struct ToggleAccountPayload {
    disabled: bool,
}

pub async fn toggle_account(
    state: web::Data<ServerState>,
    path: web::Path<String>,
    payload: web::Json<ToggleAccountPayload>,
) -> impl Responder {
    match state
        .store
        .toggle_account(&path.into_inner(), payload.disabled)
    {
        Some(account) => HttpResponse::Ok().json(json!({ "data": public_account(account) })),
        None => HttpResponse::NotFound().json(json!({ "error": "account not found" })),
    }
}

pub(crate) fn public_account(account: AccountRecord) -> Value {
    let api_key = mask_account_keys(&account.api_key);
    json!({
        "id": account.id,
        "platform": account.platform,
        "name": account.name,
        "email": account.email,
        "avatar_url": account.avatar_url,
        "user_id": account.policy.user_id,
        "priority": account.policy.priority,
        "text_concurrency_limit": account.policy.text_concurrency_limit,
        "text_concurrency_default": account.policy.text_concurrency_default,
        "text_daily_limit": account.policy.text_daily_limit,
        "text_total_limit": account.policy.text_total_limit,
        "text_used_today": account.policy.text_used_today,
        "text_used_total": account.policy.text_used_total,
        "quota_task_kind": account.policy.quota_task_kind,
        "quota_windows": account.policy.quota_windows,
        "quota_holds": account.policy.quota_holds,
        "login_state_reason": account.policy.login_state_reason,
        "last_check_at": account.policy.last_check_at,
        "last_success_at": account.policy.last_success_at,
        "tier": account.tier,
        "login_state": account.login_state,
        "cooldown_until": account.cooldown_until,
        "used_today": account.used_today,
        "daily_limit": account.daily_limit,
        "used_total": account.used_total,
        "total_limit": account.total_limit,
        "concurrency_limit": account.concurrency_limit,
        "task_interval_seconds": account.task_interval_seconds,
        "proxy_url": proxy_url_without_auth(&account.proxy_url),
        "proxy_id": account.proxy_id,
        "browser_os": account.browser_os,
        "browser_version": account.browser_version,
        "api_key": "",
        "api_key_masked": api_key,
        "api_key_configured": !account.api_key.trim().is_empty(),
        "browser_profile_dir": account.effective_browser_profile_dir(),
        "profile_dir": account.profile_dir,
        "created_at": account.created_at,
    })
}

pub async fn check_accounts_login(state: web::Data<ServerState>) -> impl Responder {
    let summary = crate::account_status_refresh::refresh_accounts(&state).await;
    HttpResponse::Ok().json(summary)
}

#[derive(Deserialize)]
pub struct TaskQuery {
    platform: Option<String>,
    task_kind: Option<String>,
    account_id: Option<String>,
    status: Option<String>,
    model_id: Option<String>,
    limit: Option<usize>,
    offset: Option<usize>,
}

pub async fn task_filter_options(
    state: web::Data<ServerState>,
    query: web::Query<AccountQuery>,
) -> impl Responder {
    let data = state.store.read_tasks(|tasks| {
        let mut model_ids = std::collections::BTreeSet::new();
        let mut account_ids = std::collections::BTreeSet::new();
        for task in tasks
            .iter()
            .filter(|t| matches_filter(&query.platform, &t.platform))
        {
            model_ids.insert(&task.model_id);
            if let Some(account) = &task.account_id {
                account_ids.insert(account);
            }
        }
        json!({ "model_ids": model_ids, "account_ids": account_ids })
    });
    HttpResponse::Ok().json(json!({ "data": data }))
}

fn matches_filter(filter: &Option<String>, value: &str) -> bool {
    filter.as_deref().is_none_or(|s| s.is_empty() || s == value)
}

pub async fn tasks(state: web::Data<ServerState>, query: web::Query<TaskQuery>) -> impl Responder {
    let page = PageQuery::new(query.limit, query.offset);
    if state.store.writer.is_some() {
        let path = state.store.path.clone();
        let query = query.into_inner();
        return match web::block(move || sqlite_task_page(&path, &query, &page)).await {
            Ok(Ok(data)) => HttpResponse::Ok().json(json!({"data":data})),
            _ => HttpResponse::ServiceUnavailable().json(json!({"error":"任务列表读取失败"})),
        };
    }
    let data = state.store.read_tasks(|tasks| {
        let mut matches = tasks
            .iter()
            .filter(|task| {
                matches_filter(&query.platform, &task.platform)
                    && matches_filter(&query.task_kind, &task.task_kind)
                    && matches_filter(
                        &query.account_id,
                        task.account_id.as_deref().unwrap_or_default(),
                    )
                    && matches_filter(&query.status, &task.status)
                    && matches_filter(&query.model_id, &task.model_id)
            })
            .collect::<Vec<_>>();
        matches.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        matches
            .into_iter()
            .skip(page.offset())
            .take(page.limit())
            .map(task_summary)
            .collect::<Vec<_>>()
    });
    HttpResponse::Ok().json(json!({ "data": data }))
}

fn sqlite_task_page(
    path: &std::path::Path,
    query: &TaskQuery,
    page: &PageQuery,
) -> rusqlite::Result<Vec<Value>> {
    let db = crate::store_persistence::read_connection(path)?;
    let mut sql = "SELECT payload FROM mg_tasks WHERE 1".to_owned();
    let mut args = Vec::new();
    for (name, value) in [
        ("platform", &query.platform),
        ("task_kind", &query.task_kind),
        ("account_id", &query.account_id),
        ("status", &query.status),
        ("model_id", &query.model_id),
    ] {
        if let Some(value) = value.as_ref().filter(|v| !v.is_empty()) {
            sql.push_str(&format!(" AND json_extract(payload,'$.{name}')=?"));
            args.push(value.clone());
        }
    }
    sql.push_str(" ORDER BY json_extract(payload,'$.created_at') DESC,rowid ASC LIMIT ? OFFSET ?");
    args.push(page.limit().to_string());
    args.push(page.offset().min(i64::MAX as usize).to_string());
    let mut stmt = db.prepare(&sql)?;
    let mut cur = stmt.query(rusqlite::params_from_iter(args))?;
    let mut data = Vec::new();
    while let Some(row) = cur.next()? {
        let task =
            serde_json::from_slice::<TaskRecord>(row.get_ref(0)?.as_bytes()?).map_err(|e| {
                rusqlite::Error::FromSqlConversionFailure(
                    0,
                    rusqlite::types::Type::Text,
                    Box::new(e),
                )
            })?;
        data.push(task_summary(&task));
    }
    Ok(data)
}

fn task_summary(task: &TaskRecord) -> Value {
    let preview = task
        .prompt
        .char_indices()
        .nth(256)
        .map(|(end, _)| &task.prompt[..end]);
    json!({
        "id": task.id,
        "platform": task.platform,
        "task_kind": task.task_kind,
        "model_id": task.model_id,
        "prompt": preview.unwrap_or(&task.prompt),
        "account_id": task.account_id,
        "status": task.status,
        "created_at": task.created_at,
        "completed_at": task.completed_at,
        "has_detail": preview.is_some() || task.error_message.is_some() || task.result_url.is_some()
            || media_result(task).is_some(),
    })
}

// 文本有独立的结果接口。未完成的视频记录里可能包含数十 MB 的加密恢复请求。
fn media_result(task: &TaskRecord) -> Option<&str> {
    if task.task_kind == "text" || (task.task_kind == "video" && task.status != "completed") {
        return None;
    }
    task.result_data.as_deref()
}

#[derive(Deserialize, serde::Serialize)]
struct MediaResult {
    url: Option<String>,
    storage_key: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    source: Option<String>,
    #[serde(rename = "imageCount", alias = "image_count")]
    image_count: Option<u32>,
}

pub async fn task_detail(state: web::Data<ServerState>, path: web::Path<String>) -> HttpResponse {
    let detail = state.store.read_tasks(|tasks| {
        let task = tasks.iter().find(|t| t.id == path.as_str())?;
        // 只返回管理台展示字段，内部恢复信息和原始请求不离开服务端。
        let result = media_result(task)
            .and_then(|raw| serde_json::from_str::<MediaResult>(raw).ok())
            .and_then(|data| serde_json::to_string(&data).ok());
        Some(json!({
            "prompt": task.prompt,
            "error_message": task.error_message,
            "result_url": task.result_url,
            "result_data": result,
        }))
    });
    match detail {
        Some(data) => HttpResponse::Ok()
            .insert_header(("cache-control", "no-store"))
            .json(json!({"data": data})),
        None => HttpResponse::NotFound().json(json!({"error":"任务不存在"})),
    }
}

/// 管理台按需读取文本结果，不把完整生成内容塞入分页列表。
pub async fn task_result(state: web::Data<ServerState>, path: web::Path<String>) -> HttpResponse {
    let Some(task) = state.store.task_by_id(&path) else {
        return HttpResponse::NotFound().json(json!({"error":"任务不存在"}));
    };
    if task.task_kind != "text" || task.status != "completed" {
        return HttpResponse::Conflict().json(json!({"error":"当前任务没有已完成的文本结果"}));
    }
    let result = match crate::generation_queue::result::read(&state, &task.id).await {
        Ok(Some(value)) => Some(value),
        Ok(None) => task
            .result_data
            .as_deref()
            .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())
            .and_then(|value| value.get("response").cloned()),
        Err(_) => {
            return HttpResponse::ServiceUnavailable()
                .json(json!({"error":"结果暂时无法读取，请重试"}))
        }
    };
    match result {
        Some(value) => HttpResponse::Ok()
            .insert_header(("cache-control", "no-store"))
            .json(json!({"data":value})),
        None => HttpResponse::NotFound().json(json!({"error":"此任务未保存文本结果"})),
    }
}

pub async fn cancel_task(state: web::Data<ServerState>, path: web::Path<String>) -> impl Responder {
    let task_id = path.into_inner();
    match state.store.cancel_task_or_generation_job(&task_id) {
        Ok(task) => {
            state.generation_queue_notify.notify_waiters();
            cancel_task_browser_sessions(&state, &task_id).await;
            HttpResponse::Ok().json(json!({ "data": task_summary(&task) }))
        }
        Err(error) if error == "task not found" => {
            HttpResponse::NotFound().json(serde_json::json!({ "error": error }))
        }
        Err(error) => HttpResponse::Conflict().json(serde_json::json!({ "error": error })),
    }
}

pub(crate) async fn cancel_task_browser_sessions(state: &ServerState, task_id: &str) {
    let session_ids = state
        .browser_gateway
        .list_sessions()
        .unwrap_or_default()
        .into_iter()
        .filter(|session| {
            session.task_id.as_deref() == Some(task_id)
                && session.status == mediagen_browser_gateway::BrowserSessionStatus::Active
        })
        .map(|session| session.id)
        .collect::<Vec<_>>();
    for session_id in session_ids {
        // 浏览器可能恰好已经自行结束；这时无需把取消接口变成失败。
        let _ = state.browser_gateway.cancel_session(&session_id).await;
    }
    crate::external_cdp::close_task_targets(task_id).await;
}

pub async fn settings(state: web::Data<ServerState>) -> impl Responder {
    let mut saved = state.store.settings();
    // 监听配置由启动环境决定，不能展示数据库中遗留的地址或端口。
    saved.api_address.clone_from(&state.api_bind.0);
    saved.api_port = state.api_bind.1;
    let mut data = json!(saved);
    data["video_account_pools"] = json!(crate::video_creation::capacity::summary(&state));
    HttpResponse::Ok().json(json!({"data":data}))
}

pub async fn update_settings(
    state: web::Data<ServerState>,
    payload: web::Json<SettingsUpdate>,
) -> impl Responder {
    let previous = state.store.settings();
    let data = state.store.update_settings(SettingsUpdate {
        api_address: Some(state.api_bind.0.clone()),
        api_port: Some(state.api_bind.1),
        ..payload.into_inner()
    });
    if data.check_interval_minutes != previous.check_interval_minutes {
        state.account_refresh.notify_schedule_changed();
    }
    if data.platform_generation_configs != previous.platform_generation_configs {
        state.plugin_runtime.notify_schedule_changed();
    }
    HttpResponse::Ok().json(serde_json::json!({ "data": data }))
}

pub(crate) fn api_key_allowed(state: &ServerState, request: &HttpRequest) -> bool {
    api_key_from_request(request).is_some_and(|bearer| state.store.api_key_allowed(&bearer))
}

pub(crate) fn api_key_from_request(request: &HttpRequest) -> Option<String> {
    request
        .headers()
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}
