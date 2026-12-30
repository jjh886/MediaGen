use std::path::Path;

use crate::file_api::read_file_as_data_url;
use crate::image_request::OpenAiImageRef;
use crate::media_execution::ApiError;
use crate::video_request::OpenAiVideoRequest;

pub(crate) async fn resolve_openai_video_file_refs(
    file_root: &Path,
    request: &mut OpenAiVideoRequest,
    owner_hash: &str,
) -> Result<(), ApiError> {
    if let Some(reference) = &mut request.input_reference {
        resolve_ref(file_root, reference, owner_hash).await?;
    }
    for reference in &mut request.input_references {
        resolve_ref(file_root, reference, owner_hash).await?;
    }
    for reference in request
        .video_reference
        .iter_mut()
        .chain(&mut request.video_references)
        .chain(&mut request.audio_reference)
        .chain(&mut request.audio_references)
    {
        if let Some(id) = reference["file_id"].as_str() {
            let record = crate::file_api::read_record_for_owner(file_root, id, owner_hash)
                .await
                .map_err(|message| (400, "invalid_file_id", message))?;
            let data = read_file_as_data_url(file_root, id, owner_hash)
                .await
                .map_err(|message| (400, "invalid_file_id", message))?;
            *reference = serde_json::json!({"type":"input_file","filename":record.filename,"file_data":data});
        }
    }
    Ok(())
}

async fn resolve_ref(
    file_root: &Path,
    reference: &mut OpenAiImageRef,
    owner_hash: &str,
) -> Result<(), ApiError> {
    if reference
        .image_url
        .as_deref()
        .is_some_and(|value| !value.trim().is_empty())
    {
        return Ok(());
    }
    let Some(file_id) = reference
        .file_id
        .as_deref()
        .filter(|value| !value.trim().is_empty())
    else {
        return Ok(());
    };
    reference.image_url = Some(
        read_file_as_data_url(file_root, file_id, owner_hash)
            .await
            .map_err(|message| (400, "invalid_file_id", message))?,
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use actix_web::{http::StatusCode, test, web, App};
    use mediagen_plugin_runtime::PluginLoader;
    use serde_json::{json, Value};

    #[actix_web::test]
    async fn video_uploads_keep_per_type_order_and_ownership() {
        let script = r#"function main(ctx){
          const contents = paths => paths.map(path=>host.call('file.read_base64',{path}).base64).join(',')
          if (contents(ctx.ref_audio_locals)!=='YQ==,Yg==,Yw==' ||
              contents(ctx.ref_video_locals)!=='eA==,eQ==' ||
              ctx.prompt!=='@参考音频2 @参考视频1 @参考音频1 @参考视频2 @参考音频3' ||
              ctx.generation_options.audio_references || ctx.generation_options.video_references)
            throw Error('reference mapping mismatch')
          return {videos:[{video_url:'https://example.test/order.mp4'}]}
        }"#;
        let mut state = crate::video_api_tests::video_state_with_script("ordered-refs", script);
        let root = state.file_root.parent().unwrap().join("plugins");
        let path = root.join("fake-video/manifest.json");
        let mut spec: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        spec["models"][0]["capabilities"] = json!({
            "input_modalities":["text","audio","video"],
            "attachment_limits":{"max_reference_audios":3,"max_reference_videos":2}
        });
        spec["video_capabilities"]["supports_audio_reference"] = json!(true);
        spec["video_capabilities"]["supports_video_reference"] = json!(true);
        std::fs::write(&path, spec.to_string()).unwrap();
        state.plugin_loader = PluginLoader::load_from(&root).unwrap().into();
        state
            .store
            .update_settings(crate::settings::SettingsUpdate {
                api_keys: Some("video-key\nother-key".into()),
                ..Default::default()
            });
        let state = web::Data::new(state);
        let app = test::init_service(
            App::new()
                .app_data(state.clone())
                .configure(crate::configure_routes),
        )
        .await;
        let mut refs = Vec::new();
        for (ext, mime, data) in [
            ("mp3", "audio/mpeg", "a"),
            ("mp4", "video/mp4", "x"),
            ("wav", "audio/wav", "b"),
            ("mov", "video/quicktime", "y"),
            ("mp3", "audio/mpeg", "c"),
        ] {
            let data = format!(
                "--ref\r\nContent-Disposition: form-data; name=\"file\"; filename=\"same.{ext}\"\r\n\
                 Content-Type: {mime}\r\n\r\n{data}\r\n--ref\r\n\
                 Content-Disposition: form-data; name=\"purpose\"\r\n\r\nuser_data\r\n--ref--\r\n"
            );
            let res = test::call_service(
                &app,
                test::TestRequest::post()
                    .uri("/v1/files")
                    .insert_header(("authorization", "Bearer video-key"))
                    .insert_header(("content-type", "multipart/form-data; boundary=ref"))
                    .set_payload(data)
                    .to_request(),
            )
            .await;
            assert!(res.status().is_success());
            let record: Value = test::read_body_json(res).await;
            refs.push(json!({"file_id":record["id"]}));
        }
        let body = json!({"model":"fake-video","prompt":"@参考音频2 @参考视频1 @参考音频1 @参考视频2 @参考音频3",
            "audio_references":[refs[0],refs[2],refs[4]],"video_references":[refs[1],refs[3]]});
        let request = |key: &str, body: &Value| {
            test::TestRequest::post()
                .uri("/v1/videos")
                .insert_header(("authorization", format!("Bearer {key}")))
                .set_json(body)
                .to_request()
        };
        let mut over = body.clone();
        over["audio_references"]
            .as_array_mut()
            .unwrap()
            .push(refs[0].clone());
        assert_eq!(
            test::call_service(&app, request("video-key", &over))
                .await
                .status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            test::call_service(&app, request("other-key", &body))
                .await
                .status(),
            StatusCode::BAD_REQUEST
        );
        assert!(state.store.list_tasks(None).is_empty());
        let res = test::call_service(&app, request("video-key", &body)).await;
        assert_eq!(res.status(), StatusCode::OK);
        let created: Value = test::read_body_json(res).await;
        let id = created["id"].as_str().unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                let task = state.store.task_by_id(id).unwrap();
                assert_ne!(task.status, "failed", "{:?}", task.error_message);
                if task.status == "completed" {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
    }
}
