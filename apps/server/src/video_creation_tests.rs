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
