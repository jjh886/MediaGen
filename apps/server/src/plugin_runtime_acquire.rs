use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::Duration;

use chrono::{DateTime, Duration as ChronoDuration, Utc};
use mediagen_core::PluginManifest;
use mediagen_plugin_runtime::run_js_step;
use serde_json::{json, Value};

use crate::flow_runtime::{
    flow_result_is_error, flow_result_message, prepare_flow_step, record_flow_result,
};
use crate::plugin_runtime_control::{attach_schedule, error_response};
use crate::server_plugin_host::ServerPluginHost;
use crate::store::AccountRecord;
use crate::ServerState;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct AcquireConfig {
    pub enabled: bool,
    pub interval_seconds: u64,
}

#[derive(Debug, Clone)]
pub(crate) struct AcquireTrackState {
    pub attempts: u32,
    pub interval_seconds: u64,
    pub target_label: String,
    pub last_attempt_at: Option<DateTime<Utc>>,
    pub next_attempt_at: DateTime<Utc>,
    pub last_error: String,
}

#[derive(Default)]
pub(crate) struct AcquiringStates(Mutex<HashMap<String, AcquireTrackState>>);

impl AcquiringStates {
    pub(crate) fn begin(
        &self,
        account_id: &str,
        interval_seconds: u64,
        target_label: String,
    ) -> AcquireTrackState {
        let now = Utc::now();
        let next = AcquireTrackState {
            attempts: 0,
            interval_seconds,
            target_label,
            last_attempt_at: None,
            next_attempt_at: now,
            last_error: String::new(),
        };
        let mut guard = self.0.lock().unwrap_or_else(|error| error.into_inner());
        guard.insert(account_id.to_string(), next.clone());
        next
    }

    pub(crate) fn get(&self, account_id: &str) -> Option<AcquireTrackState> {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get(account_id)
            .cloned()
    }

    pub(crate) fn is_active(&self, account_id: &str) -> bool {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .contains_key(account_id)
    }

    pub(crate) fn cancel(&self, account_id: &str) -> Option<AcquireTrackState> {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(account_id)
    }

    pub(crate) fn record_failure(
        &self,
        account_id: &str,
        error_msg: &str,
        next_target_label: Option<&str>,
    ) {
        let now = Utc::now();
        let mut guard = self.0.lock().unwrap_or_else(|error| error.into_inner());
        if let Some(entry) = guard.get_mut(account_id) {
            entry.attempts = entry.attempts.saturating_add(1);
            entry.last_attempt_at = Some(now);
            entry.next_attempt_at = now + ChronoDuration::seconds(entry.interval_seconds as i64);
            entry.last_error = error_msg.to_string();
            if let Some(label) = next_target_label.filter(|value| !value.trim().is_empty()) {
                entry.target_label = label.trim().to_string();
            }
        }
    }

    pub(crate) fn due_account_ids(&self, now: DateTime<Utc>) -> Vec<String> {
        self.0
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .iter()
            .filter_map(|(id, track)| (track.next_attempt_at <= now).then(|| id.clone()))
            .collect()
    }

    #[cfg(test)]
    pub(crate) fn force_due(&self, account_id: &str) {
        let mut guard = self.0.lock().unwrap_or_else(|error| error.into_inner());
        if let Some(entry) = guard.get_mut(account_id) {
            entry.next_attempt_at = Utc::now() - ChronoDuration::seconds(1);
        }
    }
}

#[derive(Default)]
pub(crate) struct ActiveRuntimeTracker(Mutex<HashSet<String>>);

impl ActiveRuntimeTracker {
    pub(crate) fn mark_running(&self, account_id: &str) {
        if let Ok(mut g) = self.0.lock() {
            g.insert(account_id.to_string());
        }
    }
    pub(crate) fn clear(&self, account_id: &str) {
        if let Ok(mut g) = self.0.lock() {
            g.remove(account_id);
        }
    }
    pub(crate) fn list(&self) -> Vec<String> {
        self.0
            .lock()
            .map(|g| g.iter().cloned().collect())
            .unwrap_or_default()
    }
}

pub(crate) fn supports_acquire_retry(manifest: &PluginManifest) -> bool {
    manifest
        .extra
        .get("runtime_control")
        .and_then(|value| value.get("supports_acquire_retry"))
        .and_then(Value::as_bool)
        == Some(true)
        && manifest.flows.contains_key("runtime_status")
        && manifest.flows.contains_key("runtime_start")
        && manifest.flows.contains_key("runtime_stop")
}

pub(crate) fn read_acquire_config(
    manifest: &PluginManifest,
    platform_config: &Value,
) -> AcquireConfig {
    if !supports_acquire_retry(manifest) {
        return AcquireConfig {
            enabled: false,
            interval_seconds: 60,
        };
    }
    let enabled = platform_config["runtime_acquire_retry_enabled"].as_str() != Some("false");
    let interval_seconds = platform_config["runtime_acquire_interval_seconds"]
        .as_str()
        .and_then(|value| value.trim().parse::<u64>().ok())
        .or_else(|| platform_config["runtime_acquire_interval_seconds"].as_u64())
        .unwrap_or(60)
        .clamp(15, 600);
    AcquireConfig {
        enabled,
        interval_seconds,
    }
}

pub(crate) fn is_fatal_acquire_error(message: &str) -> bool {
    [
        "LOGIN_EXPIRED",
        "AUTH_EXPIRED",
        "quota_exhausted",
        "verification_required",
        "invalid_input",
    ]
    .iter()
    .any(|keyword| message.contains(keyword))
}

pub(crate) fn acquire_detail(track: &AcquireTrackState) -> String {
    let target = if track.target_label.is_empty() {
        "目标付费算力"
    } else {
        track.target_label.as_str()
    };
    if track.attempts == 0 {
        format!(
            "正在抢占 {target} 资源，即将发起第 1 次尝试（每 {} 秒轮询）",
            track.interval_seconds
        )
    } else {
        format!(
            "正在抢占 {target} 资源（第 {} 次暂未分配，每 {} 秒自动重试）",
            track.attempts, track.interval_seconds
        )
    }
}

pub(crate) fn overlay_acquiring_status(mut base: Value, track: &AcquireTrackState) -> Value {
    let detail = acquire_detail(track);
    let existing_accel = base["accelerator"]
        .as_str()
        .unwrap_or("")
        .trim()
        .to_string();
    let accelerator = if !existing_accel.is_empty() {
        existing_accel
    } else {
        track.target_label.clone()
    };
    if !base.is_object() {
        base = json!({});
    }
    let object = base.as_object_mut().expect("base initialized as object");
    for (key, value) in [
        ("running", json!(false)),
        ("acquiring", json!(true)),
        ("state", json!("acquiring")),
        ("accelerator", json!(accelerator)),
        ("attempt_count", json!(track.attempts)),
        ("retry_interval_seconds", json!(track.interval_seconds)),
        ("next_attempt_at", json!(track.next_attempt_at.to_rfc3339())),
        ("last_error", json!(track.last_error)),
        ("detail", json!(detail)),
        ("updated_at", json!(Utc::now().to_rfc3339())),
    ] {
        object.insert(key.to_string(), value);
    }
    base
}

pub(crate) fn acquiring_placeholder(track: &AcquireTrackState) -> Value {
    overlay_acquiring_status(json!({ "endpoint": "" }), track)
}

pub(crate) fn with_acquiring_flag(mut value: Value, acquiring: bool) -> Value {
    if let Some(object) = value.as_object_mut() {
        object
            .entry("acquiring")
            .or_insert_with(|| json!(acquiring));
    }
    value
}

pub(crate) async fn reconcile_acquiring_runtimes(state: &ServerState) {
    let due_ids = state
        .plugin_runtime
        .acquiring_states
        .due_account_ids(Utc::now());
    for account_id in due_ids {
        let lock = state.plugin_runtime.account_lock(&account_id);
        let _guard = lock.lock().await;
        if !state.plugin_runtime.acquiring_states.is_active(&account_id) {
            continue;
        }
        let Some(account) = state
            .store
            .account_by_id(&account_id)
            .filter(|acc| acc.login_state == "available")
        else {
            state.plugin_runtime.acquiring_states.cancel(&account_id);
            continue;
        };
        let mut target_label = None;
        if let Ok(status) = run_runtime_flow(state, &account, "runtime_status").await {
            if status["running"].as_bool() == Some(true) {
                state.plugin_runtime.acquiring_states.cancel(&account_id);
                continue;
            }
            target_label = status["accelerator"]
                .as_str()
                .map(|value| value.trim().to_string());
        }
        match run_runtime_flow(state, &account, "runtime_start").await {
            Ok(started) if started["running"].as_bool() == Some(true) => {
                if !state.plugin_runtime.acquiring_states.is_active(&account_id) {
                    let _ = run_runtime_flow(state, &account, "runtime_stop").await;
                    continue;
                }
                state.plugin_runtime.acquiring_states.cancel(&account_id);
                state
                    .plugin_runtime
                    .active_runtimes
                    .mark_running(&account_id);
                state.store.add_audit_log(
                    "runtime",
                    "info",
                    "自动抢占运行环境成功".to_string(),
                    format!("account_id={account_id}, platform={}", account.platform),
                    None,
                );
            }
            Ok(_) => {
                state.plugin_runtime.acquiring_states.record_failure(
                    &account_id,
                    "暂未分配可用运行环境",
                    target_label.as_deref(),
                );
            }
            Err((_, message)) => {
                if !state.plugin_runtime.acquiring_states.is_active(&account_id) {
                    continue;
                }
                if is_fatal_acquire_error(&message) {
                    state.plugin_runtime.acquiring_states.cancel(&account_id);
                    state.store.add_audit_log(
                        "runtime",
                        "warning",
                        "自动抢占运行环境已中止".to_string(),
                        format!(
                            "account_id={account_id}, platform={}, error={message}",
                            account.platform
                        ),
                        None,
                    );
                } else {
                    state.plugin_runtime.acquiring_states.record_failure(
                        &account_id,
                        &message,
                        target_label.as_deref(),
                    );
                }
            }
        }
    }
}

pub(crate) async fn handle_acquiring_start_request(
    state: &ServerState,
    account: &AccountRecord,
    platform_config: &Value,
    interval_seconds: u64,
) -> actix_web::HttpResponse {
    let mut target_label = String::new();
    match run_runtime_flow(state, account, "runtime_status").await {
        Ok(status) => {
            if status["running"].as_bool() == Some(true) {
                state.plugin_runtime.acquiring_states.cancel(&account.id);
                state
                    .plugin_runtime
                    .active_runtimes
                    .mark_running(&account.id);
                state
                    .plugin_runtime
                    .set_manual_override(&account.id, platform_config, true);
                return actix_web::HttpResponse::Ok().json(json!({
                    "data": attach_schedule(with_acquiring_flag(status, false), platform_config),
                }));
            }
            target_label = status["accelerator"]
                .as_str()
                .unwrap_or("")
                .trim()
                .to_string();
        }
        Err((status, message)) if is_fatal_acquire_error(&message) => {
            return error_response(status, message);
        }
        Err(_) => {}
    }
    let track =
        state
            .plugin_runtime
            .acquiring_states
            .begin(&account.id, interval_seconds, target_label);
    state
        .plugin_runtime
        .set_manual_override(&account.id, platform_config, true);
    state.plugin_runtime.notify_schedule_changed();
    state.store.add_audit_log(
        "runtime",
        "info",
        "开启自动抢占运行环境".to_string(),
        format!("account_id={}, platform={}", account.id, account.platform),
        None,
    );
    actix_web::HttpResponse::Ok().json(json!({
        "data": attach_schedule(acquiring_placeholder(&track), platform_config),
    }))
}

pub(crate) async fn keepalive_active_runtimes(state: &ServerState) {
    for account_id in state.plugin_runtime.active_runtimes.list() {
        let lock = state.plugin_runtime.account_lock(&account_id);
        let Ok(_guard) = lock.try_lock() else {
            continue;
        };
        let Some(account) = state
            .store
            .account_by_id(&account_id)
            .filter(|acc| acc.login_state != "disabled")
        else {
            state.plugin_runtime.active_runtimes.clear(&account_id);
            continue;
        };
        if let Ok(status) = run_runtime_flow(state, &account, "runtime_status").await {
            if status["running"].as_bool() != Some(true) {
                state.plugin_runtime.active_runtimes.clear(&account_id);
            }
        }
    }
}

pub(crate) async fn run_runtime_flow(
    state: &ServerState,
    account: &AccountRecord,
    flow_name: &str,
) -> Result<Value, (u16, String)> {
    let manifest = state
        .plugin_loader
        .get_plugin(&account.platform)
        .ok_or_else(|| (404, format!("平台插件 '{}' 未找到", account.platform)))?;
    let flow = manifest.flows.get(flow_name).ok_or_else(|| {
        (
            400,
            format!("{} 不支持运行环境操作 {flow_name}", account.platform),
        )
    })?;
    let scripts_dir = state
        .plugin_loader
        .get_plugin_dir(&manifest.platform_id)
        .map(|dir| dir.join("scripts"))
        .ok_or_else(|| (404, format!("没有找到 {} 插件目录", manifest.platform_id)))?;
    let runtime_account = state
        .store
        .account_with_required_runtime_proxy(account.clone())
        .map_err(|error| (409, error))?;
    let platform_config = state
        .store
        .settings()
        .platform_generation_config(&manifest.platform_id);
    let host = ServerPluginHost::new_for_account(&runtime_account)
        .with_storage(
            state.credential_cipher.clone(),
            &runtime_account.profile_dir,
            manifest,
        )
        .with_http_profile(manifest);
    let mut context = json!({
        "platform": runtime_account.platform,
        "account_id": runtime_account.id,
        "profile_dir": runtime_account.profile_dir,
        "workspace_dir": runtime_account.profile_dir,
        "scripts_dir": scripts_dir.to_string_lossy(),
        "platform_config": platform_config,
        "action": flow_name,
    });
    let mut results = Vec::with_capacity(flow.steps.len());
    for step in &flow.steps {
        let result = run_runtime_step(step, &mut context, &mut results, &host).await?;
        record_flow_result(&mut context, &mut results, step, result);
    }
    Ok(results.pop().unwrap_or_else(|| json!({})))
}

async fn run_runtime_step(
    step: &Value,
    context: &mut Value,
    results: &mut Vec<Value>,
    host: &ServerPluginHost,
) -> Result<Value, (u16, String)> {
    let Some(prepared) = prepare_flow_step(step, context, results).map_err(|error| (502, error))?
    else {
        return Ok(json!({ "skipped": true }));
    };
    if prepared.action != "plugin.run_js" {
        return Err((
            400,
            format!("运行环境管理暂不支持 flow action: {}", prepared.action),
        ));
    }
    let script = prepared.params["script"]
        .as_str()
        .ok_or_else(|| (502, "缺少脚本内容".to_string()))?
        .to_string();
    let timeout_ms = prepared.params["timeout_ms"].as_u64().unwrap_or(120_000);
    let result = tokio::time::timeout(
        Duration::from_millis(timeout_ms),
        run_js_step(script, context.clone(), host.clone()),
    )
    .await
    .map_err(|_| (504, format!("运行环境操作超时（{timeout_ms}ms）")))?
    .map_err(|error| (502, error))?;
    if flow_result_is_error(&result) {
        return Err((502, flow_result_message(&result)));
    }
    Ok(result)
}
