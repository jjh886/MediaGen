use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use actix_web::{web, HttpResponse};
use chrono::Timelike;
use mediagen_core::PluginManifest;
use serde_json::{json, Value};
use tokio::sync::{Mutex as AsyncMutex, Notify};

use crate::plugin_runtime_acquire::{
    acquiring_placeholder, discover_running_runtimes, handle_acquiring_start_request,
    keepalive_active_runtimes, overlay_acquiring_status, read_acquire_config,
    reconcile_acquiring_runtimes, run_runtime_flow, with_acquiring_flag, AcquireConfig,
    AcquiringStates, ActiveRuntimeTracker,
};
use crate::store::AccountRecord;
use crate::ServerState;

#[derive(Default)]
pub(crate) struct PluginRuntimeControl {
    schedule_changed: Notify,
    account_locks: Mutex<HashMap<String, Arc<AsyncMutex<()>>>>,
    window_states: Mutex<HashMap<String, WindowTrackState>>,
    pub(crate) acquiring_states: AcquiringStates,
    pub(crate) active_runtimes: ActiveRuntimeTracker,
}

#[derive(Debug, Clone, Default)]
struct WindowTrackState {
    last_in_window: Option<bool>,
    manual_override: Option<bool>,
}

#[derive(Debug, Clone)]
pub(crate) struct DailySchedule {
    pub enabled: bool,
    pub start: String,
    pub stop: String,
    pub start_minutes: Option<u16>,
    pub stop_minutes: Option<u16>,
}

impl PluginRuntimeControl {
    pub(crate) fn notify_schedule_changed(&self) {
        self.schedule_changed.notify_one();
    }

    pub(crate) fn account_lock(&self, account_id: &str) -> Arc<AsyncMutex<()>> {
        let mut locks = self
            .account_locks
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        locks
            .entry(account_id.to_string())
            .or_insert_with(|| Arc::new(AsyncMutex::new(())))
            .clone()
    }

    pub(crate) fn set_manual_override(
        &self,
        account_id: &str,
        platform_config: &Value,
        running: bool,
    ) {
        let schedule = read_daily_schedule(platform_config);
        let in_window = schedule_in_window(&schedule, current_local_minutes());
        let mut states = self
            .window_states
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let entry = states.entry(account_id.to_string()).or_default();
        if schedule.enabled && entry.last_in_window.is_none() {
            entry.last_in_window = Some(in_window);
        }
        entry.manual_override = Some(running);
    }

    fn desired_running(&self, account_id: &str, in_window: bool) -> bool {
        let mut states = self
            .window_states
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let entry = states.entry(account_id.to_string()).or_default();
        if entry.last_in_window != Some(in_window) {
            entry.last_in_window = Some(in_window);
            entry.manual_override = None;
        }
        entry.manual_override.unwrap_or(in_window)
    }
}

pub(crate) fn parse_hhmm(raw: &str) -> Option<u16> {
    let text = raw.trim();
    if text.len() != 5 || text.as_bytes().get(2) != Some(&b':') {
        return None;
    }
    let hours: u16 = text[..2].parse().ok()?;
    let minutes: u16 = text[3..].parse().ok()?;
    if hours >= 24 || minutes >= 60 {
        return None;
    }
    Some(hours * 60 + minutes)
}

pub(crate) fn is_within_daily_window(
    now_minutes: u16,
    start_minutes: u16,
    stop_minutes: u16,
) -> bool {
    if start_minutes == stop_minutes {
        return false;
    }
    if start_minutes < stop_minutes {
        now_minutes >= start_minutes && now_minutes < stop_minutes
    } else {
        now_minutes >= start_minutes || now_minutes < stop_minutes
    }
}

pub(crate) fn read_daily_schedule(platform_config: &Value) -> DailySchedule {
    let enabled = platform_config["runtime_schedule_enabled"]
        .as_str()
        .is_some_and(|value| value == "true");
    let start = platform_config["runtime_schedule_start"]
        .as_str()
        .unwrap_or("")
        .trim()
        .to_string();
    let stop = platform_config["runtime_schedule_stop"]
        .as_str()
        .unwrap_or("")
        .trim()
        .to_string();
    DailySchedule {
        enabled,
        start_minutes: parse_hhmm(&start),
        stop_minutes: parse_hhmm(&stop),
        start,
        stop,
    }
}

pub(crate) fn schedule_summary(schedule: &DailySchedule, now_minutes: u16) -> Value {
    let valid = matches!(
        (schedule.start_minutes, schedule.stop_minutes),
        (Some(start), Some(stop)) if start != stop
    );
    json!({
        "enabled": schedule.enabled,
        "start": schedule.start,
        "stop": schedule.stop,
        "valid": valid,
        "in_window": schedule_in_window(schedule, now_minutes),
    })
}

fn schedule_in_window(schedule: &DailySchedule, now_minutes: u16) -> bool {
    match (schedule.start_minutes, schedule.stop_minutes) {
        (Some(start), Some(stop)) => is_within_daily_window(now_minutes, start, stop),
        _ => false,
    }
}

fn current_local_minutes() -> u16 {
    let now = chrono::Local::now();
    (now.hour() * 60 + now.minute()) as u16
}

pub(crate) fn attach_schedule(mut value: Value, platform_config: &Value) -> Value {
    let schedule = read_daily_schedule(platform_config);
    let summary = schedule_summary(&schedule, current_local_minutes());
    if let Some(object) = value.as_object_mut() {
        object.insert("schedule".to_string(), summary);
        value
    } else {
        json!({ "value": value, "schedule": summary })
    }
}

pub(crate) fn error_response(status: u16, message: String) -> HttpResponse {
    let payload = json!({ "error": message });
    match status {
        400 => HttpResponse::BadRequest().json(payload),
        404 => HttpResponse::NotFound().json(payload),
        409 => HttpResponse::Conflict().json(payload),
        _ => HttpResponse::BadGateway().json(payload),
    }
}

pub(crate) async fn get_account_runtime(
    state: web::Data<ServerState>,
    path: web::Path<String>,
) -> HttpResponse {
    let id = path.into_inner();
    let Some(account) = state.store.account_by_id(&id) else {
        return error_response(404, "账号不存在".to_string());
    };
    let platform_config = state
        .store
        .settings()
        .platform_generation_config(&account.platform);
    let lock = state.plugin_runtime.account_lock(&id);
    if let Some(track) = state.plugin_runtime.acquiring_states.get(&id) {
        if lock.try_lock().is_err() {
            return HttpResponse::Ok().json(json!({
                "data": attach_schedule(acquiring_placeholder(&track), &platform_config),
            }));
        }
    }
    match run_runtime_flow(&state, &account, "runtime_status").await {
        Ok(result) => {
            let value = if result["running"].as_bool() == Some(true) {
                state.plugin_runtime.acquiring_states.cancel(&id);
                state.plugin_runtime.active_runtimes.mark_running(&id);
                with_acquiring_flag(result, false)
            } else if let Some(track) = state.plugin_runtime.acquiring_states.get(&id) {
                state.plugin_runtime.active_runtimes.clear(&id);
                overlay_acquiring_status(result, &track)
            } else {
                state.plugin_runtime.active_runtimes.clear(&id);
                with_acquiring_flag(result, false)
            };
            HttpResponse::Ok().json(json!({
                "data": attach_schedule(value, &platform_config),
            }))
        }
        Err((status, message)) => error_response(status, message),
    }
}

pub(crate) async fn start_account_runtime(
    state: web::Data<ServerState>,
    path: web::Path<String>,
) -> HttpResponse {
    let id = path.into_inner();
    let Some(account) = state.store.account_by_id(&id) else {
        return error_response(404, "账号不存在".to_string());
    };
    if account.login_state == "disabled" {
        return error_response(409, "账号已停用，请先启用账号".to_string());
    }
    let platform_config = state
        .store
        .settings()
        .platform_generation_config(&account.platform);
    let acquire_cfg = state
        .plugin_loader
        .get_plugin(&account.platform)
        .map(|manifest| read_acquire_config(manifest, &platform_config))
        .unwrap_or(AcquireConfig {
            enabled: false,
            interval_seconds: 60,
        });
    let lock = state.plugin_runtime.account_lock(&id);
    let _guard = lock.lock().await;
    if acquire_cfg.enabled {
        return handle_acquiring_start_request(
            &state,
            &account,
            &platform_config,
            acquire_cfg.interval_seconds,
        )
        .await;
    }
    match run_runtime_flow(&state, &account, "runtime_start").await {
        Ok(result) => {
            state.plugin_runtime.active_runtimes.mark_running(&id);
            state
                .plugin_runtime
                .set_manual_override(&id, &platform_config, true);
            state.store.add_audit_log(
                "runtime",
                "info",
                "手动启动运行环境".to_string(),
                format!("account_id={id}, platform={}", account.platform),
                None,
            );
            HttpResponse::Ok().json(json!({
                "data": attach_schedule(with_acquiring_flag(result, false), &platform_config),
            }))
        }
        Err((status, message)) => error_response(status, message),
    }
}

pub(crate) async fn stop_account_runtime(
    state: web::Data<ServerState>,
    path: web::Path<String>,
) -> HttpResponse {
    let id = path.into_inner();
    let Some(account) = state.store.account_by_id(&id) else {
        return error_response(404, "账号不存在".to_string());
    };
    state.plugin_runtime.acquiring_states.cancel(&id);
    let lock = state.plugin_runtime.account_lock(&id);
    let _guard = lock.lock().await;
    state.plugin_runtime.acquiring_states.cancel(&id);
    let platform_config = state
        .store
        .settings()
        .platform_generation_config(&account.platform);
    match run_runtime_flow(&state, &account, "runtime_stop").await {
        Ok(result) => {
            state.plugin_runtime.active_runtimes.clear(&id);
            state
                .plugin_runtime
                .set_manual_override(&id, &platform_config, false);
            state.store.add_audit_log(
                "runtime",
                "info",
                "手动关闭运行环境".to_string(),
                format!("account_id={id}, platform={}", account.platform),
                None,
            );
            HttpResponse::Ok().json(json!({
                "data": attach_schedule(with_acquiring_flag(result, false), &platform_config),
            }))
        }
        Err((status, message)) => error_response(status, message),
    }
}

pub(crate) fn start_worker(state: web::Data<ServerState>) {
    actix_web::rt::spawn(async move {
        discover_running_runtimes(&state).await;
        let mut last_schedule = tokio::time::Instant::now() - Duration::from_secs(30);
        let mut last_keepalive = tokio::time::Instant::now();
        loop {
            if last_schedule.elapsed() >= Duration::from_secs(30) {
                reconcile_scheduled_runtimes(&state, current_local_minutes()).await;
                last_schedule = tokio::time::Instant::now();
            }
            reconcile_acquiring_runtimes(&state).await;
            if last_keepalive.elapsed() >= Duration::from_secs(120) {
                keepalive_active_runtimes(&state).await;
                last_keepalive = tokio::time::Instant::now();
            }
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(5)) => {}
                _ = state.plugin_runtime.schedule_changed.notified() => {
                    last_schedule = tokio::time::Instant::now() - Duration::from_secs(30);
                }
            }
        }
    });
}

pub(crate) async fn reconcile_scheduled_runtimes(state: &ServerState, now_minutes: u16) {
    let settings = state.store.settings();
    for manifest in state.plugin_loader.sorted_plugins() {
        if !supports_daily_schedule(manifest) {
            continue;
        }
        let platform_config = settings.platform_generation_config(&manifest.platform_id);
        let schedule = read_daily_schedule(&platform_config);
        if !schedule.enabled {
            continue;
        }
        let (Some(start), Some(stop)) = (schedule.start_minutes, schedule.stop_minutes) else {
            continue;
        };
        if start == stop {
            continue;
        }
        let in_window = is_within_daily_window(now_minutes, start, stop);
        for account in state.store.list_accounts(Some(&manifest.platform_id)) {
            reconcile_account_runtime(state, &account, in_window).await;
        }
    }
}

fn supports_daily_schedule(manifest: &PluginManifest) -> bool {
    manifest
        .extra
        .get("runtime_control")
        .and_then(|value| value.get("supports_daily_schedule"))
        .and_then(Value::as_bool)
        == Some(true)
        && manifest.flows.contains_key("runtime_status")
        && manifest.flows.contains_key("runtime_start")
        && manifest.flows.contains_key("runtime_stop")
}

async fn reconcile_account_runtime(state: &ServerState, account: &AccountRecord, in_window: bool) {
    let desired = state.plugin_runtime.desired_running(&account.id, in_window);
    if desired && state.plugin_runtime.acquiring_states.is_active(&account.id) {
        return;
    }
    if !desired {
        state.plugin_runtime.acquiring_states.cancel(&account.id);
    }
    let lock = state.plugin_runtime.account_lock(&account.id);
    let _guard = lock.lock().await;
    let Ok(status) = run_runtime_flow(state, account, "runtime_status").await else {
        return;
    };
    let running = status["running"].as_bool() == Some(true);
    if desired && !running && account.login_state == "available" {
        let platform_config = state
            .store
            .settings()
            .platform_generation_config(&account.platform);
        let acquire_enabled = state
            .plugin_loader
            .get_plugin(&account.platform)
            .is_some_and(|manifest| read_acquire_config(manifest, &platform_config).enabled);
        if acquire_enabled {
            let interval = state
                .plugin_loader
                .get_plugin(&account.platform)
                .map(|manifest| read_acquire_config(manifest, &platform_config).interval_seconds)
                .unwrap_or(60);
            let target = status["accelerator"]
                .as_str()
                .unwrap_or("")
                .trim()
                .to_string();
            state
                .plugin_runtime
                .acquiring_states
                .begin(&account.id, interval, target);
            state.plugin_runtime.notify_schedule_changed();
            return;
        }
        if run_runtime_flow(state, account, "runtime_start")
            .await
            .is_ok()
        {
            state
                .plugin_runtime
                .active_runtimes
                .mark_running(&account.id);
            state.store.add_audit_log(
                "runtime",
                "info",
                "定时启动运行环境".to_string(),
                format!("account_id={}, platform={}", account.id, account.platform),
                None,
            );
        }
    } else if !desired
        && running
        && run_runtime_flow(state, account, "runtime_stop")
            .await
            .is_ok()
    {
        state.plugin_runtime.active_runtimes.clear(&account.id);
        state.store.add_audit_log(
            "runtime",
            "info",
            "定时关闭运行环境".to_string(),
            format!("account_id={}, platform={}", account.id, account.platform),
            None,
        );
    }
}
