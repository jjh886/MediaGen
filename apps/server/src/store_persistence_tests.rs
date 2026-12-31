use super::*;
use crate::store::AppStore;
use serde_json::json;
use std::sync::Arc;

fn pair(id: &str) -> (TaskRecord, GenerationJobRecord) {
    crate::generation_queue::queued_image_records(
        id.into(),
        "demo".into(),
        &serde_json::from_value(
            json!({"model":"test","callback_url":"https://example.org/notify","prompt":"draw"}),
        )
        .unwrap(),
        "test-owner",
        "encrypted".into(),
        chrono::Utc::now().to_rfc3339(),
    )
    .unwrap()
}
fn legacy(path: &Path, data: &str) {
    let db = Connection::open(path).unwrap();
    db.execute_batch("CREATE TABLE state_snapshots(id TEXT PRIMARY KEY,payload TEXT NOT NULL);")
        .unwrap();
    db.execute("INSERT INTO state_snapshots VALUES('current',?1)", [data])
        .unwrap();
}
#[test]
fn migration_retains_results_callbacks_and_pending_recovery_and_backs_up_original() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("mediagen.sqlite");
    let (mut video, mut job) = pair("one");
    video.task_kind = "video".into();
    video.status = "failed".into();
    video.result_data = Some(
        json!({"_recovery_ciphertext":"x".repeat(300000),"_owner_hash":"owner","seconds":"4"})
            .to_string(),
    );
    job.state = GenerationJobState::Failed;
    let mut waiting = video.clone();
    waiting.id = "two".to_owned();
    waiting.status = "verification_required".into();
    let (mut task, active) = pair("three");
    task.result_data = Some("untouched".into());
    task.task_kind = "text".into();
    let raw = serde_json::to_string(&StoreSnapshot {
        tasks: vec![video, waiting.clone(), task],
        generation_jobs: vec![job, active.clone()],
        ..Default::default()
    })
    .unwrap();
    legacy(&path, &raw);
    let loaded = load(&path).unwrap();
    assert_eq!(loaded.tasks.len(), 3);
    let meta: Value =
        serde_json::from_str(loaded.tasks[0].result_data.as_deref().unwrap()).unwrap();
    assert_eq!(meta, json!({"_owner_hash":"owner","seconds":"4"}));
    assert_eq!(loaded.tasks[1].result_data, waiting.result_data);
    assert_eq!(loaded.tasks[2].result_data.as_deref(), Some("untouched"));
    assert_eq!(loaded.generation_jobs[1].request_json, active.request_json);
    let reduced: crate::image_request::OpenAiImageRequest =
        serde_json::from_str(&loaded.generation_jobs[0].request_json).unwrap();
    assert_eq!(
        reduced.callback_url().as_deref(),
        Some("https://example.org/notify")
    );
    let original = read_connection(&path.with_extension("pre-v2.sqlite")).unwrap();
    assert_eq!(
        original
            .query_row("SELECT payload FROM state_snapshots", [], |row| row
                .get::<_, String>(0))
            .unwrap(),
        raw
    );
    assert_eq!(load(&path).unwrap().tasks.len(), 3);
}

#[test]
fn invalid_or_duplicate_legacy_rows_do_not_replace_source_or_target() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("broken.sqlite");
    legacy(&path, "broken");
    assert!(AppStore::try_load(path.clone()).is_err());
    let (task, _) = pair("duplicate");
    let raw = serde_json::to_string(&StoreSnapshot {
        tasks: vec![task.clone(), task],
        ..Default::default()
    })
    .unwrap();
    let db = Connection::open(&path).unwrap();
    db.execute("UPDATE state_snapshots SET payload=?1", [&raw])
        .unwrap();
    drop(db);
    let dest = dir.path().join("target.sqlite");
    assert!(migrate(&path, &dest).is_err());
    assert!(!dest.exists());
    assert_eq!(
        read_legacy(&read_connection(&path).unwrap())
            .unwrap()
            .tasks
            .len(),
        2
    );
}

#[test]
fn failed_transaction_is_observable_and_retried_without_partial_rows() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("test.sqlite");
    let store = AppStore::load(path.clone());
    let db = Connection::open(&path).unwrap();
    db.execute_batch("CREATE TRIGGER reject BEFORE INSERT ON mg_generation_jobs BEGIN SELECT RAISE(ABORT,'reject'); END;").unwrap();
    let (task, job) = pair("one");
    assert!(store.create_generation_job(task, job).is_err());
    assert!(store
        .write_failed
        .load(std::sync::atomic::Ordering::Acquire));
    assert!(load(&path).unwrap().tasks.is_empty());
    db.execute_batch("DROP TRIGGER reject").unwrap();
    store.add_task_event("one", "info", "saved".into());
    let data = load(&path).unwrap();
    assert_eq!(
        (
            data.tasks.len(),
            data.generation_jobs.len(),
            data.task_events.len()
        ),
        (1, 1, 1)
    );
    assert!(!store
        .write_failed
        .load(std::sync::atomic::Ordering::Acquire));
}

#[test]
fn concurrent_appends_and_terminal_edits_do_not_rewrite_other_tasks() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("test.sqlite");
    let store = Arc::new(AppStore::load(path.clone()));
    store.insert_task(pair("unrelated").0);
    let db = Connection::open(&path).unwrap();
    db.execute_batch("CREATE TRIGGER no_update BEFORE UPDATE ON mg_tasks WHEN OLD.id='unrelated' BEGIN SELECT RAISE(ABORT,'rewritten'); END;").unwrap();
    std::thread::scope(|s| {
        for index in 0..8 {
            let store = store.clone();
            s.spawn(move||{
                let id=format!("job-{index}");
                let (task,mut job)=pair(&id);
                job.task_kind="text".into();
                job.request_json=json!({"body":{"model":"test","input":"x".repeat(10000),"callback_url":"https://example.org"}}).to_string();
                store.create_generation_job(task,job).unwrap();
                store.add_audit_log("app","info",id.clone(),String::new(),None);
                store.add_task_event(&id,"info","queued".into());
                store.cancel_task_or_generation_job(&id).unwrap();
            });
        }
    });
    let loaded = load(&path).unwrap();
    assert_eq!(
        (
            loaded.tasks.len(),
            loaded.audit_logs.len(),
            loaded.task_events.len()
        ),
        (9, 8, 8)
    );
    for job in loaded.generation_jobs {
        assert_eq!(job.state, GenerationJobState::Cancelled);
        assert_eq!(
            serde_json::from_str::<Value>(&job.request_json).unwrap(),
            json!({"body":{"model":"test","callback_url":"https://example.org"}})
        );
    }
    store.clear_audit_logs();
    store.add_audit_log("app", "info", "last".into(), String::new(), None);
    store.delete_task("unrelated");
    let loaded = load(&path).unwrap();
    assert_eq!((loaded.tasks.len(), loaded.audit_logs.len()), (8, 1));
    assert_eq!(loaded.audit_logs[0].summary, "last");
}

#[test]
fn json_store_round_trips_without_sqlite() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("legacy.json");
    let store = AppStore::load(path.clone());
    store.insert_task(pair("item").0);
    assert_eq!(load(&path).unwrap().tasks[0].id, "item");
}
