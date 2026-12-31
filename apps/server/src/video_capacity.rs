// 按插件声明启用独立账号并发。队列容量仍由服务端统一控制。
use crate::{
    access_control::{account_key_allowed, hash_secret},
    store::{AccountRecord, TaskRecord},
    ServerState,
};
use chrono::{DateTime, Utc};
use mediagen_core::PluginManifest;
use serde_json::{json, Value};
use std::{collections::HashSet, path::Path, time::Duration};

pub(crate) fn limit(plugin: &PluginManifest) -> Option<u32> {
    let policy = plugin.extra.get("video_dispatch")?;
    if let Some(file) = policy["enabled_if_file"].as_str() {
        if !Path::new(file).is_file() {
            return None;
        }
    }
    u32::try_from(policy["per_account"].as_u64()?)
        .ok()
        .filter(|n| *n > 0)
}

fn binding(plugin: &PluginManifest, account: &AccountRecord) -> Option<String> {
    let Some(name) = plugin.extra.get("video_dispatch")?["binding_file"].as_str() else {
        return Some(account.id.clone());
    };
    if account.policy.user_id.is_empty() || !name.ends_with(".json") || name.contains(['/', '\\']) {
        return None;
    }
    let path = Path::new(&account.profile_dir).join(name);
    let meta = path.symlink_metadata().ok()?;
    if !meta.is_file() || meta.len() > 4096 {
        return None;
    }
    let data: Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    if data["enabled"] != true || data["account"] != hash_secret(&account.policy.user_id) {
        return None;
    }
    Some(
        match data.get("slot") {
            Some(slot) => slot.as_u64()?,
            None => 0,
        }
        .to_string(),
    )
}

fn members(
    state: &ServerState,
    plugin: &PluginManifest,
    per_account: u32,
) -> Vec<(AccountRecord, u32)> {
    let mut instances = HashSet::new();
    let mut identities = HashSet::new();
    state
        .store
        .list_accounts(Some(&plugin.platform_id))
        .into_iter()
        .filter_map(|a| {
            if !crate::store_helpers::account_ready_for_kind(&a, &[], "video")
                || state
                    .store
                    .account_with_required_runtime_proxy(a.clone())
                    .is_err()
            {
                return None;
            }
            let instance = binding(plugin, &a)?;
            if !instances.insert(instance)
                || (!a.policy.user_id.is_empty() && !identities.insert(a.policy.user_id.clone()))
            {
                return None;
            }
            let available = if a.concurrency_limit == 0 {
                per_account
            } else {
                per_account.min(a.concurrency_limit)
            };
            Some((a, available))
        })
        .collect()
}

pub(crate) fn summary(state: &ServerState) -> Vec<Value> {
    let cap = state.store.settings().video_task_queue_limit;
    let mut pools = Vec::new();
    for plugin in state.plugin_loader.sorted_plugins() {
        let Some(per_account) = limit(plugin) else {
            continue;
        };
        let accounts = members(state, plugin, per_account);
        let total = accounts
            .iter()
            .map(|(_, n)| *n)
            .fold(0u32, u32::saturating_add);
        let capacity = if cap == 0 { total } else { total.min(cap) };
        pools.push(json!({
            "name":plugin.display_name,
            "accounts":accounts.len(),
            "per_account":per_account,
            "capacity":capacity,
        }));
    }
    pools
}

// 只处理明确带有恢复时间的模型拒绝，不能把一次工作请求的限制扩展给整个平台。
// 已发出的任务仍可查原单。新近的同模型成功回执能提前解除限制。
fn model_limited(
    tasks: &[TaskRecord],
    platform: &str,
    model: &str,
    account: &str,
    now: DateTime<Utc>,
) -> bool {
    tasks
        .iter()
        .filter(|t| {
            t.task_kind == "video"
                && t.platform == platform
                && t.model_id == model
                && t.account_id.as_deref() == Some(account)
        })
        .filter_map(|t| {
            let at = DateTime::parse_from_rfc3339(t.completed_at.as_deref()?).ok()?;
            if t.status == "completed" {
                return Some((at, false));
            }
            if t.status != "failed" {
                return None;
            }
            let error = t.error_message.as_deref()?;
            if !error.starts_with("[insufficient_quota] insufficient_quota: model_quota_exhausted;")
            {
                return None;
            }
            let until = error
                .split(';')
                .find_map(|v| v.trim().strip_prefix("resets_at="))?;
            let reset = DateTime::parse_from_rfc3339(until).ok()?;
            Some((at, reset > now))
        })
        .max_by_key(|(at, _)| *at)
        .is_some_and(|(_, limited)| limited)
}

// 收单时允许排队。执行和故障切换时按实际执行数准入，调用方持有派单锁。
pub(crate) fn select(
    state: &ServerState,
    plugin: &PluginManifest,
    model: &str,
    key: &str,
    excluded: &[String],
    enqueue: bool,
    pinned: Option<&str>,
) -> Option<AccountRecord> {
    let accounts = members(state, plugin, limit(plugin)?);
    let total: usize = accounts.iter().map(|(_, n)| *n as usize).sum();
    let global = state.store.global_api_key_allowed(key);
    let mut tasks = if accounts.iter().any(|(a, _)| a.task_interval_seconds > 0) {
        state.store.dispatch_tasks(None)
    } else {
        state.store.read_tasks(|rows| {
            rows.iter()
                .filter(|t| {
                    t.platform == plugin.platform_id
                        && matches!(t.status.as_str(), "queued" | "processing")
                })
                .map(TaskRecord::dispatch_snapshot)
                .collect()
        })
    };
    let mut queued = std::collections::HashMap::new();
    tasks.retain(|t| {
        if t.task_kind == "video" && t.status == "queued" {
            if let Some(id) = &t.account_id {
                *queued.entry(id.clone()).or_insert(0usize) += 1;
            }
            false
        } else {
            true
        }
    });
    // 旧任务或刚停用的账号可能还有在途请求。让它们自然结束，在空位出现前不再加单。
    if !enqueue
        && tasks
            .iter()
            .filter(|t| {
                t.platform == plugin.platform_id
                    && t.task_kind == "video"
                    && t.status == "processing"
            })
            .count()
            >= total
    {
        return None;
    }
    accounts
        .into_iter()
        .filter_map(|(a, cap)| {
            if pinned.is_some_and(|id| id != a.id)
                || excluded.contains(&a.id)
                || (!enqueue
                    && pinned.is_none()
                    && state.store.read_tasks(|rows| {
                        model_limited(rows, &plugin.platform_id, model, &a.id, Utc::now())
                    }))
                || !(global || account_key_allowed(&a.api_key, key))
                || crate::model_api::account_model(state, plugin, model, &a.id).is_none()
            {
                return None;
            }
            let running = tasks
                .iter()
                .filter(|t| {
                    t.task_kind == "video"
                        && t.status == "processing"
                        && t.account_id.as_deref() == Some(&a.id)
                })
                .count();
            if !enqueue
                && (running >= cap as usize
                    || !crate::store_helpers::account_ready_for_kind(&a, &tasks, "video"))
            {
                return None;
            }
            let load = running
                + if enqueue {
                    queued.get(&a.id).copied().unwrap_or(0)
                } else {
                    0
                };
            Some(((a.policy.priority, load, a.policy.last_used_at.clone()), a))
        })
        .min_by_key(|(rank, _)| rank.clone())
        .map(|(_, a)| a)
}

enum Admission {
    Wait,
    Stop,
    Start(String),
}

pub(super) async fn admit(state: &ServerState, task: &TaskRecord, key: &str) -> Option<String> {
    let plugin = state.plugin_loader.get_plugin(&task.platform)?;
    let original = task.account_id.as_deref()?;
    // 已开始或已存在提交检查点的任务只允许回到原账号。无法读取时也不换号。
    let Some(account) = state.store.account_by_id(original) else {
        state.store.fail_task(&task.id, "视频原账号不存在".into());
        return None;
    };
    let checkpoint = Path::new(&account.profile_dir)
        .join("checkpoints")
        .join(format!("{}.json", hash_secret(&task.id)));
    let pinned = task.status == "processing" || checkpoint.try_exists().unwrap_or(true);
    loop {
        let wake = state.store.dispatch_notify.notified();
        let outcome = state.store.with_account_dispatch(|| {
            if !state.store.read_tasks(|ts| {
                ts.iter().any(|t| {
                    t.id == task.id && t.status == task.status && t.account_id == task.account_id
                })
            }) {
                return Ok(Admission::Stop);
            }
            let account = state
                .store
                .account_by_id(original)
                .ok_or("视频原账号不存在")?;
            if !state.store.global_api_key_allowed(key)
                && !account_key_allowed(&account.api_key, key)
            {
                return Err("视频调用方授权已失效");
            }
            if pinned && account.login_state == "verification_required" {
                state
                    .store
                    .require_task_verification(&task.id, "平台要求人工验证".into());
                return Ok(Admission::Stop);
            }
            if task.status == "processing" {
                return Ok(Admission::Start(original.to_owned()));
            }
            if let Some(next) = select(
                state,
                plugin,
                &task.model_id,
                key,
                &[],
                false,
                pinned.then_some(original),
            ) {
                if !state.store.dispatch_video(&task.id, &next.id) {
                    return Ok(Admission::Stop);
                }
                return Ok(Admission::Start(next.id));
            }
            Ok(Admission::Wait)
        });
        match outcome {
            Ok(Admission::Stop) => return None,
            Ok(Admission::Start(id)) => return Some(id),
            Err(message) => {
                state.store.fail_task(&task.id, message.into());
                return None;
            }
            Ok(Admission::Wait) => {}
        }
        tokio::select! {
            _ = wake => {},
            _ = tokio::time::sleep(Duration::from_secs(2)) => {},
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn explicit_reset_applies_only_to_rejected_video_model() {
        let now = DateTime::parse_from_rfc3339("2026-12-31T00:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let mut task:TaskRecord=serde_json::from_value(json!({
      "id":"one","task_kind":"video","platform":"test","model_id":"hd","account_id":"a",
      "status":"failed","prompt":"test","created_at":"2026-12-30T23:30:00Z","completed_at":"2026-12-30T23:31:00Z",
      "error_message":"[insufficient_quota] insufficient_quota: model_quota_exhausted; resets_at=2027-01-01T00:00:00Z"
    })).unwrap();
        let rows = std::slice::from_ref(&task);
        assert!(model_limited(rows, "test", "hd", "a", now));
        assert!(!model_limited(rows, "test", "standard", "a", now));
        assert!(!model_limited(rows, "test", "hd", "b", now));
        assert!(!model_limited(
            rows,
            "test",
            "hd",
            "a",
            now + chrono::Duration::days(1)
        ));
        let mut ok = task.clone();
        ok.completed_at = Some("2026-12-30T23:32:00Z".into());
        ok.status = "completed".into();
        assert!(!model_limited(&[ok, task.clone()], "test", "hd", "a", now));
        task.error_message = Some("上游视频失败".into());
        assert!(!model_limited(&[task], "test", "hd", "a", now));
    }
}
