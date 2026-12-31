use super::*;
use std::sync::Arc;

#[test]
fn saved_video_rechecks_authorization_and_account_capacity_before_start() {
    let state =
        crate::video_api_tests::video_state("admission", "https://example.test/video.mp4", 0);
    let task: crate::store::TaskRecord = serde_json::from_value(serde_json::json!({
            "id":"waiting", "platform":"fake-video", "task_kind":"video", "model_id":"fake-video",
            "prompt":"test", "account_id":"video-account", "status":"queued", "created_at":"2026-01-01T00:00:00Z"
        })).unwrap();
    state.store.insert_task(task.clone());
    state.store.insert_task(crate::store::TaskRecord {
        id: "busy".into(),
        status: "processing".into(),
        ..task.clone()
    });
    let start = |key| try_start_saved_video(&state, &task, "video-account", key);
    assert!(start("other-key").is_err());
    assert!(matches!(start("video-key"), Ok(VideoAdmission::Wait)));
    state.store.cancel_task("busy");
    assert!(matches!(start("video-key"), Ok(VideoAdmission::Start)));
    assert!(matches!(start("video-key"), Ok(VideoAdmission::Stop)));
}

#[actix_web::test]
async fn video_request_and_upstream_checkpoint_survive_restart_but_cancelled_tasks_stay_cancelled()
{
    for status in ["processing", "verification_required", "cancelled"] {
        let mut state = crate::video_api_tests::video_state_with_script(
                "restart",
                "function main(){const saved=host.checkpoint();if(saved.conversation_id!=='original')throw new Error('must not submit');return {videos:[{video_url:'https://example.test/original.mp4'}]}}",
            );
        let root = state.store.path.parent().unwrap().to_owned();
        state.credential_cipher =
            Arc::new(crate::generation_queue::CredentialCipher::new(&root).unwrap());
        let manifest = state
            .plugin_loader
            .get_plugin("fake-video")
            .unwrap()
            .clone();
        let mut state = web::Data::new(state);
        let body: OpenAiVideoRequest =
            serde_json::from_value(serde_json::json!({"model":"fake-video","prompt":"原请求"}))
                .unwrap();
        let task_id = format!("video_{}", Uuid::new_v4().simple());
        let upload_use =
            crate::upload_cleanup::register(&state, &task_id, "video-key", &serde_json::json!({}))
                .await
                .unwrap();
        let submission = prepare_video_submission(
            &state,
            AuthorizedVideoRequest {
                task_id,
                upload_use,
                body,
                caller_key: "video-key".into(),
                owner_hash: hash_secret("video-key"),
            },
        )
        .unwrap();
        let id = submission.task_id.clone();
        let account = state
            .store
            .account_by_id(&submission.first_account_id)
            .unwrap();
        let host = crate::server_plugin_host::ServerPluginHost::new_for_account(&account)
            .with_storage(
                state.credential_cipher.clone(),
                &account.profile_dir,
                &manifest,
            )
            .with_events(None, id.clone());
        host.checkpoint(
            &serde_json::json!({"value":{"phase":"accepted","conversation_id":"original"}}),
        )
        .await
        .unwrap();
        state.store.start_task(&id);
        if status == "verification_required" {
            state
                .store
                .require_task_verification(&id, "等待验证".into());
        } else if status == "cancelled" {
            state.store.cancel_task(&id);
        }
        drop(submission);
        let mut restarted = state.get_ref().clone();
        restarted.store = Arc::new(crate::store::AppStore::load(root.join("server-state.json")));
        restarted.credential_cipher =
            Arc::new(crate::generation_queue::CredentialCipher::new(&root).unwrap());
        state = web::Data::new(restarted);
        recover_pending(state.clone());
        if status == "cancelled" {
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
            assert_eq!(state.store.task_by_id(&id).unwrap().status, "cancelled");
            assert_eq!(
                state.store.account_by_id(&account.id).unwrap().used_total,
                0
            );
        } else {
            tokio::time::timeout(std::time::Duration::from_secs(3), async {
                while state.store.task_by_id(&id).unwrap().status != "completed" {
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap();
            let task = state.store.task_by_id(&id).unwrap();
            assert!(task.result_data.unwrap().contains("original.mp4"));
            assert_eq!(
                state.store.account_by_id(&account.id).unwrap().used_total,
                1
            );
        }
        std::fs::remove_dir_all(root).unwrap();
        let _ = std::fs::remove_dir_all(account.profile_dir);
    }
}

#[actix_web::test]
async fn account_capacity_expands_live_and_does_not_move_submitted_tasks() {
    use crate::test_fixtures::account_record;
    use serde_json::json;
    use std::{fs, time::Duration};
    // 等所有并发断言完成再放行，避免测试机负载影响正在运行的任务数。
    let mut state = crate::video_api_tests::video_state_with_script(
        "auto-capacity",
        r#"function main(ctx){
          for(let i=0;i<600;i++) {
            if(host.tryCall("file.read_json",{path:ctx.profile_dir+"/release.json"}).data?.ready)
              return {videos:[{video_url:"https://example.test/movie.mp4",width:720,height:1280}]}
            host.sleep(50)
          }
          throw Error("test timed out")
        }"#,
    );
    let root = state.store.path.parent().unwrap().to_owned();
    let manifest_path = root.join("plugins/fake-video/manifest.json");
    let mut manifest: Value = serde_json::from_slice(&fs::read(&manifest_path).unwrap()).unwrap();
    manifest["video_dispatch"] = json!({"per_account":3,"binding_file":"binding.json"});
    fs::write(manifest_path, manifest.to_string()).unwrap();
    state.plugin_loader =
        Arc::new(mediagen_plugin_runtime::PluginLoader::load_from(&root.join("plugins")).unwrap());
    state
        .store
        .update_settings(crate::settings::SettingsUpdate {
            video_task_concurrency: Some(1),
            ..Default::default()
        });
    for (id, slot) in [
        ("one", 0),
        ("two", 1),
        ("three", 2),
        ("four", 3),
        ("duplicate", 3),
    ] {
        let mut a = account_record(id, "fake-video", id, "");
        a.policy.user_id = id.into();
        a.concurrency_limit = 0;
        let profile = root.join(id);
        fs::create_dir_all(&profile).unwrap();
        a.profile_dir = profile.to_string_lossy().into_owned();
        fs::write(
            profile.join("binding.json"),
            json!({"enabled":true,"account":hash_secret(id),"slot":slot}).to_string(),
        )
        .unwrap();
        state.store.insert_account(a);
    }
    let total = || capacity::summary(&state)[0]["capacity"].as_u64().unwrap();
    assert_eq!(total(), 12);
    state.store.mark_account_state("duplicate", "disabled");
    state.store.mark_account_state("four", "disabled");
    state.store.mark_account_state("three", "disabled");
    assert_eq!(total(), 6);
    state.store.mark_account_state("three", "available");
    assert_eq!(total(), 9);
    let state = web::Data::new(state);
    let app = actix_web::test::init_service(
        actix_web::App::new()
            .app_data(state.clone())
            .configure(crate::configure_routes),
    )
    .await;
    let jobs = (0..10).map(|_| {
        let req = actix_web::test::TestRequest::post()
            .uri("/v1/videos")
            .insert_header(("Authorization", "Bearer video-key"))
            .set_json(json!({"model":"fake-video","prompt":"test","size":"720x1280"}))
            .to_request();
        actix_web::test::call_service(&app, req)
    });
    for res in futures_util::future::join_all(jobs).await {
        assert!(res.status().is_success());
    }
    let loads = || {
        state.store.read_tasks(|ts| {
            ["one", "two", "three", "four"].map(|id| {
                ts.iter()
                    .filter(|t| t.account_id.as_deref() == Some(id) && t.status == "processing")
                    .count()
            })
        })
    };
    tokio::time::timeout(Duration::from_secs(10), async {
        while loads() != [3, 3, 3, 0] {
            tokio::time::sleep(Duration::from_millis(10)).await
        }
    })
    .await
    .unwrap();
    assert_eq!(
        state
            .store
            .read_tasks(|ts| ts.iter().filter(|t| t.status == "queued").count()),
        1
    );
    state.store.mark_account_state("four", "available");
    state.store.dispatch_notify.notify_waiters();
    tokio::time::timeout(Duration::from_secs(10), async {
        while loads() != [3, 3, 3, 1] {
            tokio::time::sleep(Duration::from_millis(10)).await
        }
    })
    .await
    .unwrap();
    let task = state
        .store
        .list_tasks(None)
        .into_iter()
        .find(|t| t.account_id.as_deref() == Some("two"))
        .unwrap();
    assert_eq!(
        capacity::admit(&state, &task, "video-key").await.as_deref(),
        Some("two")
    );
    for id in ["one", "two", "three", "four"] {
        fs::write(root.join(id).join("release.json"), r#"{"ready":true}"#).unwrap();
    }
    tokio::time::timeout(Duration::from_secs(10), async {
        while loads() != [0; 4] {
            tokio::time::sleep(Duration::from_millis(40)).await
        }
    })
    .await
    .unwrap();
    assert!(state
        .store
        .read_tasks(|ts| ts.iter().all(|t| t.status == "completed")));
    fs::remove_dir_all(root).unwrap();
}
