use actix_web::{test as at, web, App};
use mediagen_plugin_runtime::PluginLoader;
use serde_json::json;

use crate::plugin_runtime_acquire::{keepalive_active_runtimes, reconcile_acquiring_runtimes};
use crate::plugin_runtime_control::{
    is_within_daily_window, parse_hhmm, reconcile_scheduled_runtimes,
};
use crate::store::SettingsUpdate;
use crate::test_fixtures::{account_record, server_state};

fn setup_fake_compute_plugin(
    root: &std::path::Path,
    supports_daily_schedule: bool,
) -> PluginLoader {
    let dir = root.join("plugins/fake-compute/scripts");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        root.join("plugins/plugins.index.json"),
        r#"{"plugins":["fake-compute"]}"#,
    )
    .unwrap();
    let status_js = r#"function main(ctx) {
        const path = ctx.profile_dir + '/runtime_state.json';
        const state = host.tryCall('file.read_json', { path }).data || { running: false };
        return { running: !!state.running, state: state.running ? 'running' : 'stopped', accelerator: state.accelerator || 'GPU-96G' };
    }"#;
    let start_js = r#"function main(ctx) {
        const path = ctx.profile_dir + '/runtime_state.json';
        const next = { running: true, accelerator: ctx.platform_config?.gpu_accelerator || 'GPU-96G' };
        host.call('file.write_json', { path, value: next });
        return { running: true, state: 'running', accelerator: next.accelerator };
    }"#;
    let stop_js = r#"function main(ctx) {
        const path = ctx.profile_dir + '/runtime_state.json';
        const next = { running: false, accelerator: ctx.platform_config?.gpu_accelerator || 'GPU-96G' };
        host.call('file.write_json', { path, value: next });
        return { running: false, state: 'stopped', accelerator: next.accelerator };
    }"#;
    std::fs::write(dir.join("status.js"), status_js).unwrap();
    std::fs::write(dir.join("start.js"), start_js).unwrap();
    std::fs::write(dir.join("stop.js"), stop_js).unwrap();
    std::fs::write(
        root.join("plugins/fake-compute/manifest.json"),
        json!({
            "platform_id": "fake-compute",
            "display_name": "Fake Compute",
            "adapter_mode": "api",
            "runtime_control": {
                "supports_manual_toggle": true,
                "supports_daily_schedule": supports_daily_schedule
            },
            "capabilities": {
                "actions": ["file.read_json", "file.write_json"],
                "context_fields": ["profile_dir", "platform_config", "action"]
            },
            "models": [],
            "flows": {
                "runtime_status": { "steps": [{ "action": "plugin.run_js", "script_file": "status.js" }] },
                "runtime_start": { "steps": [{ "action": "plugin.run_js", "script_file": "start.js" }] },
                "runtime_stop": { "steps": [{ "action": "plugin.run_js", "script_file": "stop.js" }] }
            }
        })
        .to_string(),
    )
    .unwrap();
    PluginLoader::load_from(&root.join("plugins")).unwrap()
}

#[test]
fn parses_hhmm_and_evaluates_normal_and_overnight_windows() {
    assert_eq!(parse_hhmm("00:00"), Some(0));
    assert_eq!(parse_hhmm("02:30"), Some(150));
    assert_eq!(parse_hhmm("23:59"), Some(1439));
    assert_eq!(parse_hhmm("24:00"), None);
    assert_eq!(parse_hhmm("2:00"), None);
    assert_eq!(parse_hhmm("ab:cd"), None);

    assert!(!is_within_daily_window(120, 120, 120));
    assert!(is_within_daily_window(120, 120, 180));
    assert!(!is_within_daily_window(180, 120, 180));

    // Overnight: 23:30 (1410) -> 00:30 (30)
    assert!(is_within_daily_window(1410, 1410, 30));
    assert!(is_within_daily_window(15, 1410, 30));
    assert!(!is_within_daily_window(30, 1410, 30));
    assert!(!is_within_daily_window(1409, 1410, 30));
}

#[actix_web::test]
async fn runtime_routes_query_start_and_stop_account_runtime() {
    let root = tempfile::tempdir().unwrap();
    let loader = setup_fake_compute_plugin(root.path(), true);
    let state = server_state(root.path().to_path_buf(), loader);
    let account = account_record("acc-1", "fake-compute", "Compute", "");
    std::fs::create_dir_all(&account.profile_dir).unwrap();
    state.store.insert_account(account);
    let app = at::init_service(
        App::new()
            .app_data(web::Data::new(state))
            .configure(crate::configure_routes),
    )
    .await;

    let res = at::call_service(
        &app,
        at::TestRequest::get()
            .uri("/api/accounts/acc-1/runtime")
            .to_request(),
    )
    .await;
    assert_eq!(res.status(), 200);
    let body: serde_json::Value = at::read_body_json(res).await;
    assert_eq!(body["data"]["running"], false);
    assert_eq!(body["data"]["schedule"]["enabled"], false);

    let res = at::call_service(
        &app,
        at::TestRequest::post()
            .uri("/api/accounts/acc-1/runtime/start")
            .to_request(),
    )
    .await;
    assert_eq!(res.status(), 200);
    let body: serde_json::Value = at::read_body_json(res).await;
    assert_eq!(body["data"]["running"], true);

    let res = at::call_service(
        &app,
        at::TestRequest::post()
            .uri("/api/accounts/acc-1/runtime/stop")
            .to_request(),
    )
    .await;
    assert_eq!(res.status(), 200);
    let body: serde_json::Value = at::read_body_json(res).await;
    assert_eq!(body["data"]["running"], false);
}

#[actix_web::test]
async fn disabled_account_cannot_start_runtime_and_missing_account_returns_404() {
    let root = tempfile::tempdir().unwrap();
    let loader = setup_fake_compute_plugin(root.path(), true);
    let state = server_state(root.path().to_path_buf(), loader);
    let mut account = account_record("acc-disabled", "fake-compute", "Disabled", "");
    account.login_state = "disabled".to_string();
    std::fs::create_dir_all(&account.profile_dir).unwrap();
    state.store.insert_account(account);
    let app = at::init_service(
        App::new()
            .app_data(web::Data::new(state))
            .configure(crate::configure_routes),
    )
    .await;

    let res = at::call_service(
        &app,
        at::TestRequest::post()
            .uri("/api/accounts/acc-disabled/runtime/start")
            .to_request(),
    )
    .await;
    assert_eq!(res.status(), 409);

    let res = at::call_service(
        &app,
        at::TestRequest::get()
            .uri("/api/accounts/missing/runtime")
            .to_request(),
    )
    .await;
    assert_eq!(res.status(), 404);
}

#[actix_web::test]
async fn scheduler_starts_in_window_respects_manual_override_and_stops_on_exit() {
    let root = tempfile::tempdir().unwrap();
    let loader = setup_fake_compute_plugin(root.path(), true);
    let state = server_state(root.path().to_path_buf(), loader);
    let account = account_record("acc-sched", "fake-compute", "Sched", "");
    let state_file = std::path::Path::new(&account.profile_dir).join("runtime_state.json");
    std::fs::create_dir_all(&account.profile_dir).unwrap();
    state.store.insert_account(account);
    state.store.update_settings(SettingsUpdate {
        platform_generation_configs: Some(
            json!({
                "fake-compute": {
                    "runtime_schedule_enabled": "true",
                    "runtime_schedule_start": "02:00",
                    "runtime_schedule_stop": "03:00"
                }
            })
            .to_string(),
        ),
        ..Default::default()
    });

    // Outside window: stays stopped
    reconcile_scheduled_runtimes(&state, 60).await;
    assert!(!state_file.exists());

    // Enter window (02:10 = 130): starts automatically
    reconcile_scheduled_runtimes(&state, 130).await;
    let saved: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&state_file).unwrap()).unwrap();
    assert_eq!(saved["running"], true);

    // Manual stop inside same window: override prevents immediate restart
    let app = at::init_service(
        App::new()
            .app_data(web::Data::new(state.clone()))
            .configure(crate::configure_routes),
    )
    .await;
    let res = at::call_service(
        &app,
        at::TestRequest::post()
            .uri("/api/accounts/acc-sched/runtime/stop")
            .to_request(),
    )
    .await;
    assert_eq!(res.status(), 200);

    reconcile_scheduled_runtimes(&state, 140).await;
    let saved: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&state_file).unwrap()).unwrap();
    assert_eq!(saved["running"], false);

    // Exit window -> manual start -> re-enter window starts again, exiting stops
    reconcile_scheduled_runtimes(&state, 200).await;
    reconcile_scheduled_runtimes(&state, 135).await;
    let saved: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&state_file).unwrap()).unwrap();
    assert_eq!(saved["running"], true);

    reconcile_scheduled_runtimes(&state, 180).await;
    let saved: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&state_file).unwrap()).unwrap();
    assert_eq!(saved["running"], false);
}

fn setup_acquire_retry_plugin(root: &std::path::Path) -> PluginLoader {
    let dir = root.join("plugins/fake-acquire/scripts");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        root.join("plugins/plugins.index.json"),
        r#"{"plugins":["fake-acquire"]}"#,
    )
    .unwrap();
    let status_js = r#"function main(ctx) {
        const path = ctx.profile_dir + '/runtime_state.json';
        const state = host.tryCall('file.read_json', { path }).data || { running: false };
        return { running: !!state.running, state: state.running ? 'running' : 'stopped', accelerator: 'TIER-A' };
    }"#;
    let start_js = r#"function main(ctx) {
        const modePath = ctx.profile_dir + '/acquire_mode.json';
        const mode = (host.tryCall('file.read_json', { path: modePath }).data || {}).mode || 'capacity';
        if (mode === 'capacity') throw new Error('temporary_unavailable: pool busy');
        if (mode === 'fatal') throw new Error('quota_exhausted: insufficient balance');
        const path = ctx.profile_dir + '/runtime_state.json';
        host.call('file.write_json', { path, value: { running: true, accelerator: 'TIER-A' } });
        return { running: true, state: 'running', accelerator: 'TIER-A' };
    }"#;
    let stop_js = r#"function main(ctx) {
        const path = ctx.profile_dir + '/runtime_state.json';
        host.call('file.write_json', { path, value: { running: false, accelerator: 'TIER-A' } });
        return { running: false, state: 'stopped', accelerator: 'TIER-A' };
    }"#;
    std::fs::write(dir.join("status.js"), status_js).unwrap();
    std::fs::write(dir.join("start.js"), start_js).unwrap();
    std::fs::write(dir.join("stop.js"), stop_js).unwrap();
    std::fs::write(
        root.join("plugins/fake-acquire/manifest.json"),
        json!({
            "platform_id": "fake-acquire",
            "display_name": "Fake Acquire",
            "adapter_mode": "api",
            "runtime_control": {
                "supports_manual_toggle": true,
                "supports_daily_schedule": true,
                "supports_acquire_retry": true
            },
            "capabilities": {
                "actions": ["file.read_json", "file.write_json"],
                "context_fields": ["profile_dir", "platform_config", "action"]
            },
            "models": [],
            "flows": {
                "runtime_status": { "steps": [{ "action": "plugin.run_js", "script_file": "status.js" }] },
                "runtime_start": { "steps": [{ "action": "plugin.run_js", "script_file": "start.js" }] },
                "runtime_stop": { "steps": [{ "action": "plugin.run_js", "script_file": "stop.js" }] }
            }
        })
        .to_string(),
    )
    .unwrap();
    PluginLoader::load_from(&root.join("plugins")).unwrap()
}

#[actix_web::test]
async fn acquire_retry_hunts_until_available_and_can_be_cancelled_or_stopped_on_fatal_error() {
    let root = tempfile::tempdir().unwrap();
    let loader = setup_acquire_retry_plugin(root.path());
    let state = server_state(root.path().to_path_buf(), loader);
    let account = account_record("acc-hunt", "fake-acquire", "Hunt", "");
    let mode_file = std::path::Path::new(&account.profile_dir).join("acquire_mode.json");
    std::fs::create_dir_all(&account.profile_dir).unwrap();
    state.store.insert_account(account);
    let app = at::init_service(
        App::new()
            .app_data(web::Data::new(state.clone()))
            .configure(crate::configure_routes),
    )
    .await;

    // 1. Start returns immediately in acquiring state
    std::fs::write(&mode_file, r#"{"mode":"capacity"}"#).unwrap();
    let res = at::call_service(
        &app,
        at::TestRequest::post()
            .uri("/api/accounts/acc-hunt/runtime/start")
            .to_request(),
    )
    .await;
    assert_eq!(res.status(), 200);
    let body: serde_json::Value = at::read_body_json(res).await;
    assert_eq!(body["data"]["running"], false);
    assert_eq!(body["data"]["acquiring"], true);
    assert_eq!(body["data"]["state"], "acquiring");

    // 2. First attempt hits temporary_unavailable -> attempt_count becomes 1
    reconcile_acquiring_runtimes(&state).await;
    let res = at::call_service(
        &app,
        at::TestRequest::get()
            .uri("/api/accounts/acc-hunt/runtime")
            .to_request(),
    )
    .await;
    let body: serde_json::Value = at::read_body_json(res).await;
    assert_eq!(body["data"]["acquiring"], true);
    assert_eq!(body["data"]["attempt_count"], 1);

    // 3. Capacity clears -> next due reconcile acquires and marks running=true, acquiring=false
    std::fs::write(&mode_file, r#"{"mode":"ready"}"#).unwrap();
    state.plugin_runtime.acquiring_states.force_due("acc-hunt");
    reconcile_acquiring_runtimes(&state).await;
    let res = at::call_service(
        &app,
        at::TestRequest::get()
            .uri("/api/accounts/acc-hunt/runtime")
            .to_request(),
    )
    .await;
    let body: serde_json::Value = at::read_body_json(res).await;
    assert_eq!(body["data"]["running"], true);
    assert_eq!(body["data"]["acquiring"], false);

    // 4. Stop -> restart -> cancel acquiring via stop route
    at::call_service(
        &app,
        at::TestRequest::post()
            .uri("/api/accounts/acc-hunt/runtime/stop")
            .to_request(),
    )
    .await;
    std::fs::write(&mode_file, r#"{"mode":"fatal"}"#).unwrap();
    at::call_service(
        &app,
        at::TestRequest::post()
            .uri("/api/accounts/acc-hunt/runtime/start")
            .to_request(),
    )
    .await;
    let stop_res = at::call_service(
        &app,
        at::TestRequest::post()
            .uri("/api/accounts/acc-hunt/runtime/stop")
            .to_request(),
    )
    .await;
    assert_eq!(stop_res.status(), 200);
    let body: serde_json::Value = at::read_body_json(stop_res).await;
    assert_eq!(body["data"]["acquiring"], false);

    // 5. Fatal error stops hunting cleanly
    at::call_service(
        &app,
        at::TestRequest::post()
            .uri("/api/accounts/acc-hunt/runtime/start")
            .to_request(),
    )
    .await;
    reconcile_acquiring_runtimes(&state).await;
    assert!(!state.plugin_runtime.acquiring_states.is_active("acc-hunt"));

    // 6. Exiting daily schedule window cancels acquiring state
    state.store.update_settings(SettingsUpdate {
        platform_generation_configs: Some(
            json!({
                "fake-acquire": {
                    "runtime_schedule_enabled": "true",
                    "runtime_schedule_start": "02:00",
                    "runtime_schedule_stop": "03:00"
                }
            })
            .to_string(),
        ),
        ..Default::default()
    });
    reconcile_scheduled_runtimes(&state, 130).await;
    assert!(state.plugin_runtime.acquiring_states.is_active("acc-hunt"));
    reconcile_scheduled_runtimes(&state, 180).await;
    assert!(!state.plugin_runtime.acquiring_states.is_active("acc-hunt"));
}

#[actix_web::test]
async fn keepalive_active_runtimes_checks_status_without_auto_stopping() {
    let root = tempfile::tempdir().unwrap();
    let loader = setup_fake_compute_plugin(root.path(), true);
    let state = server_state(root.path().to_path_buf(), loader);
    let account = account_record("acc-keepalive", "fake-compute", "KeepAlive", "");
    let state_file = std::path::Path::new(&account.profile_dir).join("runtime_state.json");
    std::fs::create_dir_all(&account.profile_dir).unwrap();
    state.store.insert_account(account);
    let app = at::init_service(
        App::new()
            .app_data(web::Data::new(state.clone()))
            .configure(crate::configure_routes),
    )
    .await;

    let res = at::call_service(
        &app,
        at::TestRequest::post()
            .uri("/api/accounts/acc-keepalive/runtime/start")
            .to_request(),
    )
    .await;
    assert_eq!(res.status(), 200);
    assert_eq!(
        state.plugin_runtime.active_runtimes.list(),
        vec!["acc-keepalive"]
    );

    // Keep-alive tick when queue is empty keeps runtime alive without calling stop.
    keepalive_active_runtimes(&state).await;
    let saved: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&state_file).unwrap()).unwrap();
    assert_eq!(saved["running"], true);
    assert_eq!(
        state.plugin_runtime.active_runtimes.list(),
        vec!["acc-keepalive"]
    );

    // Manual stop removes account from active keep-alive list.
    let res = at::call_service(
        &app,
        at::TestRequest::post()
            .uri("/api/accounts/acc-keepalive/runtime/stop")
            .to_request(),
    )
    .await;
    assert_eq!(res.status(), 200);
    assert!(state.plugin_runtime.active_runtimes.list().is_empty());
}
