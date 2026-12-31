use actix_web::test as actix_test;
use mediagen_browser_gateway::{BrowserSessionCreateRequest, BrowserSessionPurpose};
use serde_json::Value;

use crate::store::{ProxyRecord, TaskRecord};
use crate::test_fixtures::{account_record, server_state};

#[actix_web::test]
async fn task_and_account_routes_return_latest_forty_then_next_page() {
    let app = crate::init_admin_test_app!(seeded_main_list_state());

    let task_response = actix_test::call_service(
        &app,
        actix_test::TestRequest::get()
            .uri("/api/tasks?platform=fake")
            .to_request(),
    )
    .await;
    assert!(
        task_response.status().is_success(),
        "{}",
        task_response.status()
    );
    let tasks: Value = serde_json::from_slice(&actix_test::read_body(task_response).await).unwrap();
    assert_eq!(tasks["data"].as_array().unwrap().len(), 40);
    assert_eq!(tasks["data"][0]["id"], "task-44");

    let account_response = actix_test::call_service(
        &app,
        actix_test::TestRequest::get()
            .uri("/api/accounts?platform=fake&limit=40&offset=40")
            .to_request(),
    )
    .await;
    assert!(
        account_response.status().is_success(),
        "{}",
        account_response.status()
    );
    let accounts: Value =
        serde_json::from_slice(&actix_test::read_body(account_response).await).unwrap();
    assert_eq!(accounts["data"].as_array().unwrap().len(), 5);
    assert_eq!(accounts["data"][0]["id"], "acc-04");

    let summary: Value = actix_test::call_and_read_body_json(
        &app,
        actix_test::TestRequest::get()
            .uri("/api/accounts/summary")
            .to_request(),
    )
    .await;
    assert_eq!(summary["data"]["available"], 45);
    assert_eq!(summary["data"]["total"], 45);

    let account: Value = actix_test::call_and_read_body_json(
        &app,
        actix_test::TestRequest::get()
            .uri("/api/accounts/acc-00")
            .to_request(),
    )
    .await;
    assert_eq!(account["data"]["id"], "acc-00");
}

#[actix_web::test]
async fn task_filters_apply_before_pagination_and_options_include_history() {
    let state = server_state(
        test_root("task-filters"),
        mediagen_plugin_runtime::PluginLoader::empty(),
    );
    for index in 0..45 {
        state.store.insert_task(task(index, timestamp(index)));
    }
    for index in 0..3 {
        let mut record = task(index, timestamp(index));
        record.id = format!("filtered-{index}");
        record.task_kind = "video".into();
        record.status = "failed".into();
        record.account_id = Some("deleted-account".into());
        record.model_id = "historic-model".into();
        state.store.insert_task(record);
    }
    let mut other_platform = task(50, timestamp(50));
    other_platform.platform = "other".into();
    other_platform.model_id = "other-model".into();
    state.store.insert_task(other_platform);
    let app = crate::init_admin_test_app!(state);

    for filter in [
        "task_kind=video",
        "status=failed",
        "account_id=deleted-account",
        "model_id=historic-model",
        "task_kind=video&status=failed&account_id=deleted-account&model_id=historic-model",
    ] {
        let body: Value = actix_test::call_and_read_body_json(
            &app,
            actix_test::TestRequest::get()
                .uri(&format!(
                    "/api/tasks?platform=fake&limit=1&offset=1&{filter}"
                ))
                .to_request(),
        )
        .await;
        assert_eq!(body["data"].as_array().unwrap().len(), 1, "{filter}");
        assert_eq!(body["data"][0]["id"], "filtered-1", "{filter}");
    }
    for query in [
        "status=completed&task_kind=video",
        "model_id=missing",
        "task_kind=unknown",
    ] {
        let body: Value = actix_test::call_and_read_body_json(
            &app,
            actix_test::TestRequest::get()
                .uri(&format!("/api/tasks?platform=fake&{query}"))
                .to_request(),
        )
        .await;
        assert!(body["data"].as_array().unwrap().is_empty());
    }
    let options: Value = actix_test::call_and_read_body_json(
        &app,
        actix_test::TestRequest::get()
            .uri("/api/tasks/filter-options?platform=fake")
            .to_request(),
    )
    .await;
    assert_eq!(
        options["data"]["model_ids"],
        serde_json::json!(["fake-model", "historic-model"])
    );
    assert_eq!(
        options["data"]["account_ids"],
        serde_json::json!(["deleted-account"])
    );
}

#[actix_web::test]
async fn task_pages_exclude_large_payloads_and_details_only_return_display_fields() {
    let state = server_state(
        test_root("task-summaries"),
        mediagen_plugin_runtime::PluginLoader::empty(),
    );
    let mut video = task(2, timestamp(2));
    video.task_kind = "video".into();
    video.status = "failed".into();
    video.prompt = "你好🌟".repeat(2000);
    video.error_message = Some("生成失败".into());
    video.result_data =
        Some(serde_json::json!({"_recovery_ciphertext": "x".repeat(2_000_000)}).to_string());
    let mut image = task(1, timestamp(1));
    image.result_url = Some("https://example.test/asset".into());
    image.result_data = Some(
        serde_json::json!({"source":"remote","image_count":2,"_owner_hash":"private"}).to_string(),
    );
    let mut text = task(0, timestamp(0));
    text.task_kind = "text".into();
    text.result_data = Some(r#"{"input":"private","response":"private"}"#.into());
    state
        .store
        .tasks
        .lock()
        .unwrap()
        .extend([image, video, text]);
    let app = crate::init_admin_test_app!(state);
    let page = actix_test::call_and_read_body(
        &app,
        actix_test::TestRequest::get()
            .uri("/api/tasks?platform=fake")
            .to_request(),
    )
    .await;
    assert!(page.len() < 2000);
    let body: Value = serde_json::from_slice(&page).unwrap();
    let rows = body["data"].as_array().unwrap();
    assert_eq!(rows[0]["prompt"].as_str().unwrap().chars().count(), 256);
    assert_eq!(rows[0]["has_detail"], true);
    assert_eq!(rows[1]["has_detail"], true);
    assert_eq!(rows[2]["has_detail"], false);
    for row in rows {
        assert!(row.get("result_data").is_none());
        assert!(row.get("error_message").is_none());
        assert!(row.get("result_url").is_none());
    }
    for id in ["task-02", "task-01", "task-00"] {
        let body: Value = actix_test::call_and_read_body_json(
            &app,
            actix_test::TestRequest::get()
                .uri(&format!("/api/tasks/{id}"))
                .to_request(),
        )
        .await;
        let detail = &body["data"];
        assert!(!detail.to_string().contains("private"));
        if id == "task-02" {
            assert_eq!(detail["prompt"], "你好🌟".repeat(2000));
            assert_eq!(detail["error_message"], "生成失败");
            assert!(detail["result_data"].is_null());
        } else if id == "task-01" {
            let result: Value =
                serde_json::from_str(detail["result_data"].as_str().unwrap()).unwrap();
            assert_eq!(result["source"], "remote");
            assert_eq!(result["imageCount"], 2);
            assert_eq!(detail["result_url"], "https://example.test/asset");
        } else {
            assert!(detail["result_data"].is_null());
        }
    }
    let missing = actix_test::call_service(
        &app,
        actix_test::TestRequest::get()
            .uri("/api/tasks/missing")
            .to_request(),
    )
    .await;
    assert_eq!(missing.status(), 404);
}

fn seeded_main_list_state() -> crate::ServerState {
    let state = server_state(
        test_root("main-lists"),
        mediagen_plugin_runtime::PluginLoader::empty(),
    );
    for index in 0..45 {
        let created_at = timestamp(index);
        let mut account = account_record(&format!("acc-{index:02}"), "fake", "账号", "");
        account.created_at = created_at.clone();
        state.store.insert_account(account);
        state.store.insert_task(task(index, created_at));
    }
    state
}

#[actix_web::test]
async fn admin_lists_share_the_same_page_boundary() {
    let state = server_state(
        test_root("admin-lists"),
        mediagen_plugin_runtime::PluginLoader::empty(),
    );
    for index in 0..45 {
        state
            .store
            .create_api_key(format!("key-{index}"), format!("secret-{index}"));
        state.store.create_proxy(ProxyRecord {
            id: format!("proxy-{index:02}"),
            name: format!("代理 {index}"),
            server: "socks5://127.0.0.1:1080".to_string(),
            username: String::new(),
            password: String::new(),
            enabled: true,
            created_at: timestamp(index),
        });
        state.store.add_audit_log(
            "engine",
            "info",
            format!("日志 {index}"),
            String::new(),
            None,
        );
    }
    let app = crate::init_admin_test_app!(state);

    for uri in ["/api/api-keys", "/api/proxies", "/api/logs"] {
        let body: Value = actix_test::call_and_read_body_json(
            &app,
            actix_test::TestRequest::get().uri(uri).to_request(),
        )
        .await;
        assert_eq!(body["data"].as_array().unwrap().len(), 40, "{uri}");
    }
}

#[actix_web::test]
async fn browser_session_list_filters_before_pagination() {
    let state = server_state(
        test_root("browser-sessions"),
        mediagen_plugin_runtime::PluginLoader::empty(),
    );
    for index in 0..3 {
        state
            .browser_gateway
            .create_session(BrowserSessionCreateRequest {
                purpose: BrowserSessionPurpose::HumanVerification,
                task_id: Some(format!("task-{index}")),
                start_url: "https://example.test".to_string(),
                ..BrowserSessionCreateRequest::default()
            })
            .await
            .unwrap();
    }
    state
        .browser_gateway
        .create_session(BrowserSessionCreateRequest {
            purpose: BrowserSessionPurpose::DebugPreview,
            start_url: "https://example.test".to_string(),
            ..BrowserSessionCreateRequest::default()
        })
        .await
        .unwrap();
    let app = crate::init_admin_test_app!(state);

    let body: Value = actix_test::call_and_read_body_json(
        &app,
        actix_test::TestRequest::get()
            .uri("/api/browser-sessions?takeover_only=true&limit=2&offset=1")
            .to_request(),
    )
    .await;

    assert_eq!(body["data"].as_array().unwrap().len(), 2);
    assert!(body["data"]
        .as_array()
        .unwrap()
        .iter()
        .all(|session| session["purpose"] == "human_verification"));
}

fn task(index: usize, created_at: String) -> TaskRecord {
    TaskRecord {
        id: format!("task-{index:02}"),
        platform: "fake".to_string(),
        task_kind: "image".to_string(),
        model_id: "fake-model".to_string(),
        prompt: "test".to_string(),
        account_id: None,
        status: "completed".to_string(),
        result_url: None,
        storage_key: None,
        error_message: None,
        result_data: None,
        created_at,
        completed_at: None,
    }
}

fn timestamp(index: usize) -> String {
    format!("2026-08-18T00:{index:02}:00Z")
}

fn test_root(name: &str) -> std::path::PathBuf {
    let root = std::env::temp_dir().join(format!("mediagen-pagination-route-{name}"));
    let _ = std::fs::remove_dir_all(&root);
    root
}

#[actix_web::test]
async fn sqlite_paginates_filtered_tasks_and_unicode_logs() {
    let dir = tempfile::tempdir().unwrap();
    let mut state = server_state(
        dir.path().to_owned(),
        mediagen_plugin_runtime::PluginLoader::empty(),
    );
    state.store = std::sync::Arc::new(crate::store::AppStore::load(dir.path().join("test.sqlite")));
    for i in 0..7 {
        let mut t = task(i, timestamp(i));
        if i % 2 == 0 {
            t.status = "failed".to_string();
        }
        state.store.insert_task(t);
        state
            .store
            .add_audit_log("engine", "info", format!("条目 {i} Ä"), String::new(), None);
    }
    let app = crate::init_admin_test_app!(state);
    for (uri, key, value) in [
        (
            "/api/tasks?platform=fake&status=failed&offset=1&limit=1",
            "id",
            "task-04",
        ),
        (
            "/api/logs?module=engine&keyword=%C3%A4&offset=1&limit=1",
            "summary",
            "条目 5 Ä",
        ),
        ("/api/logs?level=info&limit=1", "summary", "条目 6 Ä"),
    ] {
        let body: Value = actix_test::call_and_read_body_json(
            &app,
            actix_test::TestRequest::get().uri(uri).to_request(),
        )
        .await;
        assert_eq!(body["data"].as_array().unwrap().len(), 1);
        assert_eq!(body["data"][0][key], value);
    }
}
