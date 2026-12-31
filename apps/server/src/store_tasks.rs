use crate::store_writes::Save;
use chrono::Utc;
use uuid::Uuid;

use crate::store::{AppStore, TaskEventRecord, TaskRecord};
use crate::store_helpers::first_result_url;

impl AppStore {
    /// 只在锁内借用任务，列表和筛选查询不复制历史任务的生成结果。
    pub(crate) fn read_tasks<T>(&self, read: impl FnOnce(&[TaskRecord]) -> T) -> T {
        let tasks = self.tasks.lock().unwrap_or_else(|err| err.into_inner());
        read(&tasks)
    }

    pub fn list_tasks(&self, platform: Option<&str>) -> Vec<TaskRecord> {
        let mut tasks: Vec<_> = self
            .tasks
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .iter()
            .filter(|task| platform.is_none_or(|value| value.is_empty() || task.platform == value))
            .cloned()
            .collect();
        tasks.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        tasks
    }

    pub fn task_by_id(&self, id: &str) -> Option<TaskRecord> {
        self.tasks
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .iter()
            .find(|task| task.id == id)
            .cloned()
    }

    pub fn insert_task(&self, mut task: TaskRecord) {
        crate::store_persistence::compact_video(&mut task);
        let id = task.id.clone();
        if task.status == "processing" {
            if let Some(id) = &task.account_id {
                self.mark_account_dispatched(id);
            }
        }
        self.tasks
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .push(task);
        self.save(Save::Tasks(vec![id]));
    }

    /// 同步协议排队后在原任务上开始执行，不能插入重复占用记录。
    pub(crate) fn dispatch_protocol_task(&self, task: TaskRecord) -> bool {
        let id = task.id.clone();
        {
            let mut tasks = self.tasks.lock().unwrap_or_else(|err| err.into_inner());
            if let Some(existing) = tasks.iter_mut().find(|existing| existing.id == task.id) {
                if !matches!(
                    existing.status.as_str(),
                    "pending" | "queued" | "failed" | "completed"
                ) {
                    return false;
                }
                *existing = task;
            } else {
                tasks.push(task);
            }
        }
        self.save(Save::Tasks(vec![id]));
        true
    }

    pub fn add_task_event(&self, task_id: &str, level: &str, message: String) {
        self.task_events
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .push(TaskEventRecord {
                id: format!("event-{}", Uuid::new_v4()),
                task_id: task_id.to_string(),
                level: level.to_string(),
                message,
                created_at: Utc::now().to_rfc3339(),
            });
        self.save(Save::Events);
    }

    pub fn complete_task(&self, id: &str, result: serde_json::Value) -> Option<TaskRecord> {
        self.update_task(id, |task| {
            if task.status == "cancelled" {
                return;
            }
            task.status = "completed".to_string();
            task.error_message = None;
            task.result_data = Some(result.to_string());
            task.completed_at = Some(Utc::now().to_rfc3339());
            if let Some(url) = first_result_url(&result) {
                task.result_url = Some(url);
            }
        })
    }

    pub(crate) fn clear_task_progress(&self, id: &str) {
        self.update_task(id, |task| task.result_data = None);
    }

    pub(crate) fn save_task_progress(
        &self,
        id: &str,
        progress: serde_json::Value,
    ) -> Option<TaskRecord> {
        self.update_task(id, |task| {
            if task.status == "processing" {
                task.result_data = Some(progress.to_string());
            }
        })
    }

    pub(crate) fn set_task_prompt(&self, id: &str, prompt: String) {
        self.update_task(id, |task| task.prompt = prompt);
    }

    pub fn set_task_account(&self, id: &str, account_id: &str) -> Option<TaskRecord> {
        self.update_task(id, |task| {
            task.account_id = Some(account_id.to_string());
        })
    }

    pub(crate) fn dispatch_video(&self, id: &str, account_id: &str) -> bool {
        let mut tasks = self.tasks.lock().unwrap_or_else(|err| err.into_inner());
        let Some(task) = tasks
            .iter_mut()
            .find(|t| t.id == id && t.task_kind == "video" && t.status == "queued")
        else {
            return false;
        };
        task.account_id = Some(account_id.to_owned());
        task.status = "processing".into();
        task.error_message = None;
        task.completed_at = None;
        drop(tasks);
        self.save(Save::Tasks(vec![id.into()]));
        true
    }

    pub fn start_task(&self, id: &str) -> Option<TaskRecord> {
        self.update_task(id, |task| {
            if task.status == "cancelled" {
                return;
            }
            task.status = "processing".to_string();
            task.error_message = None;
            task.completed_at = None;
        })
    }

    pub fn fail_task(&self, id: &str, message: String) -> Option<TaskRecord> {
        self.update_task(id, |task| {
            // 视频插件可能已写入带恢复时间的明确拒绝。外层轮询的通用错误不能覆盖它，
            // 也不能把迟到的失败写回已经完成或取消的任务。
            if task.status == "cancelled"
                || (task.task_kind == "video"
                    && (task.status == "completed"
                        || (task.status == "failed"
                            && task.error_message.as_deref().is_some_and(|m| {
                                m.contains("insufficient_quota")
                                    || m.contains("account_permission_denied")
                            }))))
            {
                return;
            }
            task.status = "failed".to_string();
            task.error_message = Some(message);
            task.completed_at = Some(Utc::now().to_rfc3339());
        })
    }

    pub fn require_task_verification(&self, id: &str, message: String) -> Option<TaskRecord> {
        self.update_task(id, |task| {
            if task.status == "cancelled" {
                return;
            }
            task.status = "verification_required".to_string();
            task.error_message = Some(message);
        })
    }

    pub(crate) fn has_waiting_video(&self, account_id: &str) -> bool {
        self.read_tasks(|tasks| {
            tasks.iter().any(|task| {
                task.task_kind == "video"
                    && task.status == "verification_required"
                    && task.account_id.as_deref() == Some(account_id)
            })
        })
    }

    /// 持锁领取，避免接管确认和账号刷新同时恢复同一任务。其他类型仍需逐条确认。
    pub(crate) fn resume_tasks_after_verification(
        &self,
        account_id: &str,
        confirmed_task: Option<&str>,
    ) -> Vec<TaskRecord> {
        let accounts = self.accounts.lock().unwrap_or_else(|err| err.into_inner());
        let Some(account) = accounts
            .iter()
            .find(|a| a.id == account_id && a.login_state == "available")
        else {
            return Vec::new();
        };
        let mut tasks = self.tasks.lock().unwrap_or_else(|err| err.into_inner());
        let mut resumed = Vec::new();
        for task in tasks.iter_mut().filter(|task| {
            task.status == "verification_required"
                && task.platform == account.platform
                && task.account_id.as_deref() == Some(account_id)
                && (task.task_kind == "video" || confirmed_task == Some(task.id.as_str()))
        }) {
            task.status = "queued".into();
            task.error_message = None;
            task.completed_at = None;
            resumed.push(task.clone());
        }
        drop(tasks);
        drop(accounts);
        if !resumed.is_empty() {
            self.save(Save::Tasks(resumed.iter().map(|t| t.id.clone()).collect()));
            self.dispatch_notify.notify_waiters();
        }
        resumed
    }

    pub fn cancel_task(&self, id: &str) -> Option<TaskRecord> {
        self.update_task(id, |task| {
            task.status = "cancelled".to_string();
            task.error_message = Some("用户取消".to_string());
            task.completed_at = Some(Utc::now().to_rfc3339());
        })
    }

    fn update_task(&self, id: &str, update: impl FnOnce(&mut TaskRecord)) -> Option<TaskRecord> {
        let mut tasks = self.tasks.lock().unwrap_or_else(|err| err.into_inner());
        let task = tasks.iter_mut().find(|task| task.id == id)?;
        update(task);
        crate::store_persistence::compact_video(task);
        let task = task.clone();
        drop(tasks);
        self.save(Save::Tasks(vec![id.to_string()]));
        self.dispatch_notify.notify_waiters();
        Some(task)
    }

    pub fn delete_task(&self, id: &str) -> bool {
        let mut tasks = self.tasks.lock().unwrap_or_else(|err| err.into_inner());
        let before = tasks.len();
        tasks.retain(|task| task.id != id);
        let changed = tasks.len() != before;
        drop(tasks);
        if changed {
            self.save(Save::Tasks(vec![id.to_string()]));
        }
        changed
    }
}
