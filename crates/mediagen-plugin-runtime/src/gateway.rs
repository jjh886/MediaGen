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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn bundled_packages_keep_gateway_models_and_login() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../plugins");
        let loader = crate::PluginLoader::load_from(&root).unwrap();
        let mut extensions = 0;
        for manifest in loader.sorted_plugins() {
            let source = root.join(&manifest.platform_id).join("manifest.json");
            let raw: Value = serde_json::from_slice(&std::fs::read(source).unwrap()).unwrap();
            let Some(extra) = raw.get("gateway") else {
                continue;
            };
            extensions += 1;
            for model in extra["models"].as_array().into_iter().flatten() {
                let id = model["model_id"].as_str().unwrap();
                assert_eq!(
                    loader.resolve_model(id).unwrap().0.platform_id,
                    manifest.platform_id
                );
            }
            if let Some(detection) = extra.get("login_detection") {
                assert_eq!(manifest.extra.get("login_detection"), Some(detection));
            }
            for (name, _) in extra["flows"].as_object().into_iter().flatten() {
                assert!(manifest.flows.contains_key(name));
            }
            for (key, values) in extra["capabilities"].as_object().into_iter().flatten() {
                let merged = manifest.extra["capabilities"][key].as_array().unwrap();
                assert!(values
                    .as_array()
                    .unwrap()
                    .iter()
                    .all(|item| merged.contains(item)));
            }
        }
        assert!(extensions > 0);
    }

    #[test]
    fn adds_gateway_features_and_rejects_collisions() {
        let definition = json!({"platform_id":"test","display_name":"Test",
            "models":[{"model_id":"text","display_name":"Text","capabilities":{"streaming":true}}],
            "gateway":{"models":[{"model_id":"voice","display_name":"Voice","task_kind":"realtime"}],
            "flows":{"connect_realtime":{"steps":[]}},
            "login_detection":{"method":"plugin_script"},
            "model_capabilities":{"text":{"transports":["http"]}}}});
        let mut manifest = serde_json::from_value(definition.clone()).unwrap();
        apply(&mut manifest).unwrap();
        assert!(manifest.flows.contains_key("connect_realtime"));
        assert_eq!(manifest.models.len(), 2);
        assert_eq!(
            manifest.models[0].extra["capabilities"],
            json!({"streaming":true,"transports":["http"]})
        );
        assert_eq!(manifest.extra["login_detection"]["method"], "plugin_script");
        for invalid in [
            json!({"models":[{"model_id":"text","display_name":"Text"}]}),
            json!({"model_capabilities":{"missing":{}}}),
            json!({"unknown":1}),
        ] {
            let mut data = definition.clone();
            data["gateway"] = invalid;
            assert!(apply(&mut serde_json::from_value(data).unwrap()).is_err());
        }
    }
}
