use std::time::Duration;

use mediagen_plugin_runtime::run_js_step;
use serde_json::{json, Value};

use crate::flow_runtime::{
    flow_result_is_error, flow_result_message, prepare_flow_step, record_flow_result,
};
use crate::server_plugin_host::ServerPluginHost;
use crate::store::AccountRecord;
use crate::ServerState;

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
