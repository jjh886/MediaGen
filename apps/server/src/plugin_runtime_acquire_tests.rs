use actix_web::{test as at, web, App};
use mediagen_plugin_runtime::PluginLoader;
use serde_json::json;

use super::{discover_running_runtimes, keepalive_active_runtimes};
use crate::test_fixtures::{account_record, server_state};

fn setup_fake_adopt_plugin(root: &std::path::Path) -> PluginLoader {
    let dir = root.join("plugins/fake-adopt/scripts");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        root.join("plugins/plugins.index.json"),
        r#"{"plugins":["fake-adopt"]}"#,
    )
    .unwrap();
    let status_js = r#"function main(ctx) {
        const path = ctx.profile_dir + '/runtime_state.json';
        const state = host.tryCall('file.read_json', { path }).data || { running: false, heartbeats: 0 };
        const next = { ...state, heartbeats: Number(state.heartbeats || 0) + 1 };
        host.call('file.write_json', { path, value: next });
        return { running: !!next.running, state: next.running ? 'running' : 'stopped', accelerator: next.accelerator || 'GPU-96G', injected: !!next.injected, heartbeats: next.heartbeats };
    }"#;
    let start_js = r#"function main(ctx) {
        const path = ctx.profile_dir + '/runtime_state.json';
        const prev = host.tryCall('file.read_json', { path }).data || {};
        const next = { ...prev, running: true, injected: true, accelerator: prev.accelerator || 'GPU-96G' };
        host.call('file.write_json', { path, value: next });
        return { running: true, state: 'running', accelerator: next.accelerator, injected: true };
    }"#;
    let stop_js = r#"function main(ctx) {
        const path = ctx.profile_dir + '/runtime_state.json';
        const next = { running: false, injected: false, accelerator: 'GPU-96G' };
        host.call('file.write_json', { path, value: next });
        return { running: false, state: 'stopped', accelerator: next.accelerator };
    }"#;
    std::fs::write(dir.join("status.js"), status_js).unwrap();
    std::fs::write(dir.join("start.js"), start_js).unwrap();
    std::fs::write(dir.join("stop.js"), stop_js).unwrap();
    std::fs::write(
        root.join("plugins/fake-adopt/manifest.json"),
        json!({
            "platform_id": "fake-adopt",
            "display_name": "Fake Adopt",
            "adapter_mode": "api",
            "runtime_control": {
                "supports_manual_toggle": true,
                "supports_daily_schedule": false,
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
async fn discover_running_runtimes_registers_preexisting_running_instance_for_keepalive() {
    let root = tempfile::tempdir().unwrap();
    let loader = setup_fake_adopt_plugin(root.path());
    let state = server_state(root.path().to_path_buf(), loader);
    let account = account_record("acc-preexisting", "fake-adopt", "Adopt", "");
    std::fs::create_dir_all(&account.profile_dir).unwrap();
    let state_file = std::path::Path::new(&account.profile_dir).join("runtime_state.json");
    std::fs::write(
        &state_file,
        r#"{"running":true,"accelerator":"GPU-80G","heartbeats":0}"#,
    )
    .unwrap();
    state.store.insert_account(account);

    discover_running_runtimes(&state).await;
    assert_eq!(
        state.plugin_runtime.active_runtimes.list(),
        vec!["acc-preexisting"]
    );

    keepalive_active_runtimes(&state).await;
    let saved: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&state_file).unwrap()).unwrap();
    assert_eq!(saved["running"], true);
    assert!(saved["heartbeats"].as_u64().unwrap_or(0) >= 2);
}

#[actix_web::test]
async fn acquiring_start_on_preexisting_running_instance_invokes_runtime_start_for_injection() {
    let root = tempfile::tempdir().unwrap();
    let loader = setup_fake_adopt_plugin(root.path());
    let state = server_state(root.path().to_path_buf(), loader);
    let account = account_record("acc-inject", "fake-adopt", "Adopt", "");
    std::fs::create_dir_all(&account.profile_dir).unwrap();
    let state_file = std::path::Path::new(&account.profile_dir).join("runtime_state.json");
    std::fs::write(
        &state_file,
        r#"{"running":true,"injected":false,"accelerator":"GPU-24G"}"#,
    )
    .unwrap();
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
            .uri("/api/accounts/acc-inject/runtime/start")
            .to_request(),
    )
    .await;
    assert_eq!(res.status(), 200);
    let body: serde_json::Value = at::read_body_json(res).await;
    assert_eq!(body["data"]["running"], true);
    assert_eq!(body["data"]["acquiring"], false);
    assert_eq!(body["data"]["injected"], true);

    let saved: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&state_file).unwrap()).unwrap();
    assert_eq!(saved["injected"], true);
    assert_eq!(
        state.plugin_runtime.active_runtimes.list(),
        vec!["acc-inject"]
    );
}
