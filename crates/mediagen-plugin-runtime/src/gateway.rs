//! 网关独有的传输、登录和任务类型由插件声明，基础清单可直接供桌面宿主使用。
use mediagen_core::PluginManifest;
use serde::Deserialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Gateway {
    models: Vec<mediagen_core::ModelDef>,
    capabilities: HashMap<String, Vec<String>>,
    flows: HashMap<String, mediagen_core::FlowDef>,
    login_detection: Option<Value>,
    model_capabilities: HashMap<String, serde_json::Map<String, Value>>,
}

pub(super) fn apply(manifest: &mut PluginManifest) -> Result<(), String> {
    let Some(value) = manifest.extra.remove("gateway") else {
        return Ok(());
    };
    let gateway: Gateway =
        serde_json::from_value(value).map_err(|err| format!("插件网关扩展格式无效: {err}"))?;
    for (field, values) in gateway.capabilities {
        if !matches!(
            field.as_str(),
            "context_fields" | "actions" | "network_hosts"
        ) {
            return Err(format!("插件网关能力字段无效: {field}"));
        }
        let base = manifest
            .extra
            .get_mut("capabilities")
            .and_then(|caps| caps.get_mut(&field))
            .and_then(Value::as_array_mut)
            .ok_or_else(|| format!("插件缺少基础能力声明: {field}"))?;
        base.extend(values.into_iter().map(Value::String));
    }
    let mut ids = HashSet::new();
    for model in manifest.models.iter().chain(&gateway.models) {
        if model.model_id.is_empty() || !ids.insert(&model.model_id) {
            return Err(format!("插件模型标识为空或重复: {}", model.model_id));
        }
    }
    for (name, flow) in gateway.flows {
        if manifest.flows.insert(name.clone(), flow).is_some() {
            return Err(format!("插件网关流程重复: {name}"));
        }
    }
    manifest.models.extend(gateway.models);
    for (id, capabilities) in gateway.model_capabilities {
        let target = manifest
            .models
            .iter_mut()
            .find(|model| model.model_id == id)
            .and_then(|m| m.extra.get_mut("capabilities"))
            .and_then(Value::as_object_mut)
            .ok_or_else(|| format!("插件网关扩展未找到模型能力: {id}"))?;
        target.extend(capabilities);
    }
    if let Some(detection) = gateway.login_detection {
        manifest.extra.insert("login_detection".into(), detection);
    }
    Ok(())
}
