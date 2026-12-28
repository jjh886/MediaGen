use actix_web::web;
use mediagen_core::PluginManifest;
use serde_json::Value;

use crate::account_browser_profile::browser_metadata_from_account;
use crate::image_api_response::image_result_metadata;
use crate::image_assets::collect_b64_images;
use crate::store::AccountRecord;
use crate::ServerState;

pub(crate) async fn create_verification_session(
    state: &web::Data<ServerState>,
    manifest: &PluginManifest,
    account: &AccountRecord,
    task_id: &str,
    message: String,
) -> Result<Value, (u16, &'static str, String)> {
    let safe_message = safe_verification_message(&message);
    state
        .store
        .require_task_verification(task_id, safe_message.clone());
    let session = open_verification_window(state, manifest, account, task_id)
        .await
        .map_err(|_| {
            (
                409,
                "verification_required",
                "验证窗口未能打开，请稍后重试".into(),
            )
        })?;
    present_verification(state, manifest, &session).await;
    state.store.add_audit_log(
        "account",
        "warn",
        "任务需要人工验证".to_string(),
        safe_message,
        Some(task_id.to_string()),
    );
    Err((
        409,
        "verification_required",
        "平台要求人工验证，请在 MediaGen 控制台打开人机接管".into(),
    ))
}

pub(crate) async fn open_verification_window(
    state: &ServerState,
    manifest: &PluginManifest,
    account: &AccountRecord,
    task_id: &str,
) -> Result<mediagen_browser_gateway::BrowserSession, mediagen_browser_gateway::BrowserGatewayError>
{
    let request = mediagen_browser_gateway::BrowserSessionCreateRequest {
        purpose: mediagen_browser_gateway::BrowserSessionPurpose::HumanVerification,
        platform: manifest.platform_id.clone(),
        account_id: Some(account.id.clone()),
        task_id: Some(task_id.to_string()),
        start_url: manifest.workspace_url.clone(),
        profile_dir: Some(account.profile_dir.clone()),
        browser_profile_dir: Some(account.effective_browser_profile_dir().to_string()),
        headless: Some(true),
        metadata: browser_metadata_from_account(account),
        ..mediagen_browser_gateway::BrowserSessionCreateRequest::default()
    };
    let profile_lock = state
        .browser_gateway
        .profile_open_lock(account.effective_browser_profile_dir())?;
    let _guard = profile_lock.lock().await;
    if let Some(session) = state
        .browser_gateway
        .list_sessions()?
        .into_iter()
        .find(|session| {
            session.status == mediagen_browser_gateway::BrowserSessionStatus::Active
                && session.purpose == request.purpose
                && session.platform == request.platform
                && session.account_id == request.account_id
                && session.task_id == request.task_id
                && session.profile_dir == account.profile_dir
        })
    {
        return Ok(session);
    }
    let response = match state
        .browser_gateway
        .create_profile_tab_session(request.clone())
        .await
    {
        Ok(Some(response)) => Ok(response),
        Ok(None) => state.browser_gateway.create_session(request).await,
        Err(error) => Err(error),
    }?;
    Ok(response.session)
}

// 仅呈现验证。必须由用户完成平台验证并显式确认，才能结束接管、更新账号。
pub(crate) async fn present_verification(
    state: &ServerState,
    manifest: &PluginManifest,
    session: &mediagen_browser_gateway::BrowserSession,
) -> &'static str {
    use crate::account_login::{
        configured_script_files, login_detection_config, run_login_script_value,
        LoginDetectionConfig,
    };
    if !manifest
        .extra
        .get("login_detection")
        .is_some_and(|v| v["context_file"].is_string())
    {
        return "请在窗口内完成验证";
    }
    let Ok(LoginDetectionConfig::JsScript {
        script_file,
        script_files,
        await_promise,
    }) = login_detection_config(manifest)
    else {
        return "插件未配置验证窗口";
    };
    let Ok(files) = configured_script_files(script_file, script_files) else {
        return "插件验证脚本不可用";
    };
    for _ in 0..6 {
        if let Ok(result) = run_login_script_value(state, session, &files, await_promise).await {
            match result["verification_state"].as_str() {
                Some("unavailable") => return "缺少有效验证信息，请在账号页重新登录",
                Some("presented") => return "请完成窗口内的验证。若弹窗已关闭，请点击显示验证",
                Some("error") => return "验证组件加载失败，请刷新窗口后点击显示验证",
                _ if result["loggedIn"] == true || result["logged_in"] == true => {
                    return "已检测到验证完成，请点击验证已处理"
                }
                _ => {}
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(800)).await;
    }
    "验证页面尚未就绪，请刷新窗口后点击显示验证"
}

/// 风控原文可能包含平台内部令牌，任务与审计记录只保存稳定、可识别的信息。
fn safe_verification_message(message: &str) -> String {
    if message.contains("710022004") {
        "平台要求人工验证（710022004）".to_string()
    } else {
        "平台要求人工验证".to_string()
    }
}

pub(crate) async fn complete_image_task(
    state: &web::Data<ServerState>,
    task_id: &str,
    proxy_url: &str,
    body: &crate::image_request::OpenAiImageRequest,
    mut result: Value,
) -> Result<Value, (u16, &'static str, String)> {
    let images = collect_b64_images(&result, proxy_url)
        .await
        .map_err(|message| {
            state.store.fail_task(task_id, message.clone());
            (502, "image_result_error", message)
        })?;
    let format = body.output_format.clone().unwrap_or_else(|| "png".into());
    for (field, requested) in [("quality", &body.quality), ("background", &body.background)] {
        if result[field].is_null() {
            result[field] = serde_json::json!(requested.as_deref().unwrap_or("auto"));
        }
    }
    let compression = body.output_compression;
    let dimensions = body
        .output_dimensions()
        .map_err(|message| (400, "invalid_request_error", message))?;
    let metadata = image_result_metadata(&result);
    let mut response = tokio::task::spawn_blocking(move || {
        crate::image_output::encode(images, result, &format, compression, dimensions)
    })
    .await
    .map_err(|_| (502, "image_result_error", "图片编码任务失败".into()))?
    .map_err(|message| {
        state.store.fail_task(task_id, message.clone());
        (502, "image_result_error", message)
    })?;
    crate::image_output::apply_webp_compression(&mut response, compression)
        .await
        .map_err(|message| {
            state.store.fail_task(task_id, message.clone());
            (502, "image_result_error", message)
        })?;
    {
        crate::generation_queue::result::save(state, task_id, &response)
            .await
            .map_err(|_| {
                (
                    500,
                    "RESULT_STORAGE_ERROR",
                    "图片已生成但本地保存失败，请勿重复生成".to_string(),
                )
            })?;
    }
    state.store.complete_task(task_id, metadata);
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verification_message_drops_platform_private_details() {
        let raw = "710022004 decision.detail=private-platform-token";

        let message = safe_verification_message(raw);

        assert_eq!(message, "平台要求人工验证（710022004）");
        assert!(!message.contains("private-platform-token"));
    }
}
