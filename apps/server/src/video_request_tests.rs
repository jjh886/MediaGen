use serde_json::json;

use super::*;

#[test]
fn audio_and_video_limits_are_independent_and_singular_fields_still_work() {
    let mut manifest: PluginManifest = serde_json::from_value(json!({
        "platform_id":"test","display_name":"Test",
        "models":[{"model_id":"v","display_name":"V","task_kind":"video",
            "capabilities":{"input_modalities":["text","video","audio"],
            "attachment_limits":{"max_reference_audios":3,"max_reference_videos":2,"max_files":4}}}],
        "video_capabilities":{"supports_audio_reference":true,"supports_video_reference":true}
    })).unwrap();
    let mut req: OpenAiVideoRequest = serde_json::from_value(json!({
        "model":"v","prompt":"move","audio_reference":{"file_id":"file-a"},
        "video_reference":{"file_id":"file-x"}
    }))
    .unwrap();
    assert!(req.validate().is_ok());
    assert!(validate_video_capabilities(&manifest, &req).is_ok());
    req.audio_references = vec![json!({"file_id":"file-a"}); 3];
    assert!(req.validate().is_err());
    req.audio_reference = None;
    assert!(validate_video_capabilities(&manifest, &req).is_ok());
    req.video_reference = None;
    req.video_references = vec![json!({"file_id":"file-x"}); 2];
    assert!(validate_video_capabilities(&manifest, &req)
        .unwrap_err()
        .2
        .contains("总数"));
    req.audio_references.clear();
    req.video_references.push(json!({"file_id":"file-z"}));
    assert!(validate_video_capabilities(&manifest, &req)
        .unwrap_err()
        .2
        .contains("视频"));
    req.video_references.pop();
    manifest.models[0].extra.get_mut("capabilities").unwrap()["input_modalities"] =
        json!(["text", "audio"]);
    assert!(validate_video_capabilities(&manifest, &req).is_err());
    for bad in [
        json!(null),
        json!({}),
        json!({"file_id":"","file_data":"abc"}),
        json!({"file_url":"file:///tmp/a"}),
    ] {
        req.audio_references = vec![bad];
        assert!(req.validate().is_err());
    }
}

#[test]
fn public_video_requests_cannot_read_server_local_paths() {
    for field in ["ref_video_locals", "ref_audio_locals"] {
        let mut request = OpenAiVideoRequest::empty();
        request.model = "video".into();
        request.prompt = "测试".into();
        request
            .extra
            .insert(field.into(), json!(["/private/credentials"]));
        assert!(request.validate().is_err());
    }
}

#[test]
fn accepts_openai_string_seconds_and_maps_size_to_ratio() {
    let request: OpenAiVideoRequest = serde_json::from_value(json!({
        "model": "video-model",
        "prompt": "a cat",
        "seconds": "8",
        "size": "1280x720"
    }))
    .unwrap();

    assert!(request.validate().is_ok());
    assert_eq!(request.seconds_text().unwrap(), "8");
    assert_eq!(request.aspect_ratio(), "16:9");
}

#[test]
fn preserves_non_widescreen_ratios_and_rejects_invalid_dimensions() {
    let mut request = OpenAiVideoRequest::empty();
    request.model = "video-model".into();
    request.prompt = "move".into();
    for (size, ratio) in [
        ("960x1280", "3:4"),
        ("1280x960", "4:3"),
        ("1680x720", "21:9"),
        ("1024x1024", "1:1"),
        ("720x1280", "9:16"),
    ] {
        request.size = Some(size.into());
        assert!(request.validate().is_ok());
        assert_eq!(request.aspect_ratio(), ratio);
    }
    for size in ["0x720", "1280x0", "ax720", "1280x720x1", "-1x720"] {
        request.size = Some(size.into());
        assert!(request.validate().is_err(), "{size}");
    }
}

#[test]
fn rejects_empty_prompt_and_invalid_duration() {
    let mut request = OpenAiVideoRequest::empty();
    request.model = "video-model".to_string();
    assert!(request.validate().is_err());

    request.prompt = "move".to_string();
    request.seconds = Some(json!(0));
    assert!(request.validate().is_err());
}

#[test]
fn combines_standard_and_extended_reference_images() {
    let request: OpenAiVideoRequest = serde_json::from_value(json!({
        "model": "video-model",
        "prompt": "move",
        "input_reference": { "image_url": "https://example.test/first.png" },
        "input_references": [{ "image_url": "https://example.test/last.png" }]
    }))
    .unwrap();

    assert_eq!(request.reference_urls().len(), 2);
}

#[test]
fn manifest_capabilities_limit_duration_and_references() {
    let manifest: PluginManifest = serde_json::from_value(json!({
        "platform_id": "test",
        "display_name": "Test",
        "video_capabilities": {
            "supports_generation": true,
            "supports_image_reference": true,
            "max_reference_images": 1,
            "min_duration_seconds": 5,
            "max_duration_seconds": 30,
            "supported_aspect_ratios": ["16:9"]
        }
    }))
    .unwrap();
    let mut request = OpenAiVideoRequest::empty();
    request.model = "video".to_string();
    request.prompt = "move".to_string();
    request.seconds = Some(json!(4));
    request.size = Some("1280x720".to_string());

    assert!(validate_video_capabilities(&manifest, &request).is_err());

    request.seconds = Some(json!(5));
    assert!(validate_video_capabilities(&manifest, &request).is_ok());
}

#[test]
fn manifest_can_override_openai_defaults_for_platform() {
    let manifest: PluginManifest = serde_json::from_value(json!({
        "platform_id": "test",
        "display_name": "Test",
        "video_capabilities": {
            "default_duration_seconds": 5,
            "default_size": "1280x720"
        }
    }))
    .unwrap();
    let mut request = OpenAiVideoRequest::empty();

    request.apply_manifest_defaults(&manifest);

    assert_eq!(request.seconds_text().unwrap(), "5");
    assert_eq!(request.size_text(), "1280x720");
}

#[test]
fn short_edge_resolution_is_per_model_and_retry_flag_is_preserved() {
    let manifest:PluginManifest=serde_json::from_value(json!({
      "platform_id":"test","display_name":"test","video_capabilities":{"resolution_from_short_edge":true},
      "models":[{"model_id":"full","display_name":"full","task_kind":"video","capabilities":{"parameter_values":{"resolution":["720p","1080p"]}}},
      {"model_id":"fast","display_name":"fast","task_kind":"video","capabilities":{"parameter_values":{"resolution":["720p"]}}}]
    })).unwrap();
    let mut req: OpenAiVideoRequest = serde_json::from_value(
        json!({"model":"full","prompt":"test","size":"1080x1920","auto_retry":false}),
    )
    .unwrap();
    assert!(validate_video_capabilities(&manifest, &req).is_ok());
    let input = req
        .to_flow_request("test".into(), &manifest.models[0], vec![], vec![])
        .unwrap();
    assert_eq!(input.aspect_ratio, "9:16");
    assert_eq!(input.extra["auto_retry"], false);
    req.model = "fast".into();
    assert!(validate_video_capabilities(&manifest, &req).is_err());
    req.model = "full".into();
    req.extra.insert("resolution".into(), json!("720p"));
    assert!(validate_video_capabilities(&manifest, &req).is_err());
    req.extra.insert("auto_retry".into(), json!("false"));
    assert!(req.validate().is_err());
}

#[test]
fn video_receipt_reports_an_upstream_size_mismatch_without_losing_the_clip() {
    use crate::video_api_response::{
        completed_video_metadata, new_video_task, openai_video, video_asset_url,
    };
    let manifest: PluginManifest =
        serde_json::from_value(json!({"platform_id":"test","display_name":"test"})).unwrap();
    let req: OpenAiVideoRequest =
        serde_json::from_value(json!({"model":"full","prompt":"test","size":"1080x1920"})).unwrap();
    let mut task = new_video_task("id", &manifest, "full", &req, "a", "owner");
    let result = json!({"videos":[{"width":720,"height":1280,"video_url":"https://example.test/movie.mp4"}]});
    task.result_data = Some(completed_video_metadata(&task, &req, &result).to_string());
    task.status = "completed".into();
    let info = openai_video(&task);
    assert_eq!(info["size"], "720x1280");
    assert_eq!(info["size_matches_request"], false);
    assert_eq!(info["requested_size"], "1080x1920");
    assert!(video_asset_url(&task, "video").is_some());
}
