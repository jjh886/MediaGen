use mediagen_core::PluginManifest;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::image_request::OpenAiImageRef;
use crate::media_execution::ApiError;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct OpenAiVideoRequest {
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub prompt: String,
    #[serde(default)]
    pub input_reference: Option<OpenAiImageRef>,
    /// MediaGen 扩展：部分平台支持首尾帧或多图参考，标准单图字段仍优先兼容。
    #[serde(default)]
    pub input_references: Vec<OpenAiImageRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio_reference: Option<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub audio_references: Vec<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub video_reference: Option<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub video_references: Vec<Value>,
    #[serde(default)]
    pub seconds: Option<Value>,
    #[serde(default)]
    pub size: Option<String>,
    #[serde(default)]
    pub quality: Option<String>,
    #[serde(default)]
    pub user: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Clone, Debug)]
pub struct VideoFlowRequest {
    pub ref_video_locals: Vec<String>,
    pub ref_audio_locals: Vec<String>,
    pub task_id: String,
    pub model_id: String,
    pub model_display_name: String,
    pub prompt: String,
    pub seconds: String,
    pub size: String,
    pub quality: String,
    pub aspect_ratio: String,
    pub ref_image_urls: Vec<String>,
    pub ref_image_dataurls: Vec<String>,
    pub ref_image_locals: Vec<String>,
    pub extra: Value,
}

impl OpenAiVideoRequest {
    pub fn empty() -> Self {
        Self {
            model: String::new(),
            prompt: String::new(),
            input_reference: None,
            input_references: Vec::new(),
            audio_reference: None,
            audio_references: Vec::new(),
            video_reference: None,
            video_references: Vec::new(),
            seconds: None,
            size: None,
            quality: None,
            user: None,
            extra: Map::new(),
        }
    }

    fn validate_references(&self) -> Result<(), ApiError> {
        for (field, single, many) in [
            (
                "audio_reference",
                &self.audio_reference,
                &self.audio_references,
            ),
            (
                "video_reference",
                &self.video_reference,
                &self.video_references,
            ),
        ] {
            if self.extra.contains_key(field)
                || self.extra.contains_key(&format!("{field}s"))
                || self.extra.contains_key(&format!("{field}s[]"))
            {
                return request_error("参考音视频仅接受 JSON 对象或对象数组");
            }
            if single.is_some() && !many.is_empty() {
                return request_error(&format!("{field} 和 {field}s 不能同时使用"));
            }
            for (i, part) in single.iter().chain(many).enumerate() {
                let source = match (part.get("file_id"), part.get("file_data")) {
                    (Some(value), None) | (None, Some(value)) => value.as_str(),
                    _ => None,
                };
                if part.get("file_url").is_some() || source.is_none_or(|s| s.trim().is_empty()) {
                    return request_error(&format!(
                        "{field} 第 {} 项须提供 file_id 或 file_data，二选一",
                        i + 1
                    ));
                }
            }
        }
        Ok(())
    }

    pub fn validate(&self) -> Result<(), ApiError> {
        self.validate_references()?;
        if self
            .extra
            .get("auto_retry")
            .is_some_and(|v| !v.is_boolean())
        {
            return request_error("auto_retry 必须为布尔值");
        }
        if self.extra.contains_key("ref_video_locals")
            || self.extra.contains_key("ref_audio_locals")
        {
            return request_error("不能提交服务器本地路径，请使用 file_id 或 data URL");
        }
        if self.model.trim().is_empty() {
            return request_error("model 不能为空");
        }
        if self.prompt.trim().is_empty() {
            return request_error("prompt 不能为空");
        }
        if self.prompt.chars().count() > 32_000 {
            return request_error("prompt 不能超过 32000 个字符");
        }
        let seconds = self.seconds_text()?;
        if seconds.parse::<u32>().is_err() {
            return request_error("seconds 必须是正整数或数字字符串");
        }
        if self.size_dimensions().is_none() {
            return request_error("size 必须使用 宽x高 格式，例如 1280x720");
        }
        Ok(())
    }

    pub fn apply_manifest_defaults(&mut self, manifest: &PluginManifest) {
        let Some(capabilities) = manifest.extra.get("video_capabilities") else {
            return;
        };
        if self.seconds.is_none() {
            if let Some(seconds) = capabilities
                .get("default_duration_seconds")
                .and_then(Value::as_u64)
            {
                self.seconds = Some(Value::String(seconds.to_string()));
            }
        }
        if self
            .size
            .as_deref()
            .is_none_or(|value| value.trim().is_empty())
        {
            let size = self
                .extra
                .get("resolution")
                .and_then(Value::as_str)
                .and_then(|r| capabilities["default_sizes_by_resolution"].get(r))
                .or_else(|| capabilities.get("default_size"));
            if let Some(size) = size.and_then(Value::as_str) {
                self.size = Some(size.to_string());
            }
        }
    }

    pub fn seconds_text(&self) -> Result<String, ApiError> {
        let value = match self.seconds.as_ref() {
            None => "4".to_string(),
            Some(Value::String(value)) => value.trim().to_string(),
            Some(Value::Number(value)) => value.to_string(),
            Some(_) => return request_error("seconds 必须是数字字符串"),
        };
        let parsed = value
            .parse::<u32>()
            .map_err(|_| invalid_request("seconds 必须是正整数或数字字符串"))?;
        if parsed == 0 || parsed > 60 {
            return request_error("seconds 必须在 1 到 60 之间");
        }
        Ok(parsed.to_string())
    }

    pub fn size_text(&self) -> String {
        self.size
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or("720x1280")
            .to_string()
    }

    pub fn quality_text(&self) -> String {
        self.quality
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or("standard")
            .to_string()
    }

    pub fn reference_urls(&self) -> Vec<String> {
        self.input_reference
            .iter()
            .chain(self.input_references.iter())
            .filter_map(|item| item.image_url.as_deref())
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(ToOwned::to_owned)
            .collect()
    }

    fn size_dimensions(&self) -> Option<(u32, u32)> {
        let size = self.size_text();
        let (width, height) = size.split_once('x')?;
        let width = width.parse::<u32>().ok().filter(|value| *value > 0)?;
        let height = height.parse::<u32>().ok().filter(|value| *value > 0)?;
        Some((width, height))
    }

    pub fn aspect_ratio(&self) -> String {
        let Some((width, height)) = self.size_dimensions() else {
            return "9:16".to_string();
        };
        let (mut divisor, mut remainder) = (width, height);
        while remainder != 0 {
            (divisor, remainder) = (remainder, divisor % remainder);
        }
        let ratio = (width / divisor, height / divisor);
        if ratio == (7, 3) {
            "21:9".to_string()
        } else {
            format!("{}:{}", ratio.0, ratio.1)
        }
    }

    pub fn to_flow_request(
        &self,
        task_id: String,
        model: &mediagen_core::ModelDef,
        ref_image_dataurls: Vec<String>,
        ref_image_locals: Vec<String>,
    ) -> Result<VideoFlowRequest, ApiError> {
        Ok(VideoFlowRequest {
            ref_video_locals: Vec::new(),
            ref_audio_locals: Vec::new(),
            task_id,
            model_id: model.model_id.clone(),
            model_display_name: model.display_name.clone(),
            prompt: self.prompt.clone(),
            seconds: self.seconds_text()?,
            size: self.size_text(),
            quality: self.quality_text(),
            aspect_ratio: self.aspect_ratio(),
            ref_image_urls: self.reference_urls(),
            ref_image_dataurls,
            ref_image_locals,
            extra: Value::Object(self.extra.clone()),
        })
    }
}

pub(crate) fn validate_video_capabilities(
    manifest: &PluginManifest,
    request: &OpenAiVideoRequest,
) -> Result<(), ApiError> {
    let Some(capabilities) = manifest.extra.get("video_capabilities") else {
        return request_error("插件没有声明视频生成能力");
    };
    if capabilities
        .get("supports_generation")
        .and_then(Value::as_bool)
        == Some(false)
    {
        return request_error("当前插件不支持视频生成");
    }
    let model = manifest
        .models
        .iter()
        .find(|m| m.model_id == request.model || m.aliases.contains(&request.model));
    let caps = model
        .and_then(|m| m.extra.get("capabilities"))
        .unwrap_or(&Value::Null);
    let modalities = caps["input_modalities"]
        .as_array()
        .or_else(|| caps["input_types"].as_array());
    if capabilities["resolution_from_short_edge"] == true {
        let (w, h) = request
            .size_dimensions()
            .ok_or_else(|| invalid_request("视频尺寸无效"))?;
        let resolution = format!("{}p", w.min(h));
        if request
            .extra
            .get("resolution")
            .is_some_and(|v| v.as_str() != Some(&resolution))
        {
            return request_error("size 与 resolution 不一致");
        }
        validate_declared_choice(
            caps["parameter_values"].get("resolution"),
            &resolution,
            "视频分辨率",
        )?;
    }
    let limit = |key: &str| {
        caps["attachment_limits"][key]
            .as_u64()
            .or_else(|| caps["limits"][key].as_u64())
            .or_else(|| capabilities[key].as_u64())
    };
    let mut total = 0;
    for (kind, label, count) in [
        (
            "image",
            "图",
            request.input_reference.iter().count() + request.input_references.len(),
        ),
        (
            "audio",
            "音频",
            request.audio_reference.iter().count() + request.audio_references.len(),
        ),
        (
            "video",
            "视频",
            request.video_reference.iter().count() + request.video_references.len(),
        ),
    ] {
        if count == 0 {
            continue;
        }
        total += count as u64;
        let supported = capabilities[format!("supports_{kind}_reference")].as_bool();
        if supported == Some(false)
            || (kind == "audio" && (supported != Some(true) || modalities.is_none()))
            || modalities.is_some_and(|m| !m.iter().any(|v| v == kind))
        {
            return request_error(&format!("当前视频模型不支持参考{label}"));
        }
        if let Some(max) = limit(&format!("max_reference_{kind}s"))
            .or_else(|| caps["reference_limits"][kind].as_u64())
        {
            if count as u64 > max {
                return request_error(&format!("参考{label}数量不能超过 {max}"));
            }
        }
    }
    if let Some(max) = limit("max_files") {
        if total > max {
            return request_error(&format!("参考素材总数不能超过 {max}"));
        }
    }
    let seconds = request
        .seconds_text()?
        .parse::<u64>()
        .map_err(|_| invalid_request("seconds 无效"))?;
    let min_seconds = capabilities
        .get("min_duration_seconds")
        .and_then(Value::as_u64)
        .unwrap_or(1);
    let max_seconds = capabilities
        .get("max_duration_seconds")
        .and_then(Value::as_u64)
        .unwrap_or(60);
    if seconds < min_seconds || seconds > max_seconds {
        return request_error(&format!(
            "当前模型只支持 {min_seconds}-{max_seconds} 秒视频"
        ));
    }
    validate_declared_choice(
        capabilities.get("supported_seconds"),
        &seconds.to_string(),
        "视频时长",
    )?;
    validate_declared_choice(
        capabilities.get("supported_sizes"),
        &request.size_text(),
        "size",
    )?;
    validate_declared_choice(
        capabilities.get("supported_aspect_ratios"),
        &request.aspect_ratio(),
        "视频比例",
    )?;
    Ok(())
}

fn validate_declared_choice(
    choices: Option<&Value>,
    selected: &str,
    label: &str,
) -> Result<(), ApiError> {
    let Some(choices) = choices
        .and_then(Value::as_array)
        .filter(|items| !items.is_empty())
    else {
        return Ok(());
    };
    if choices.iter().any(|value| {
        value.as_str() == Some(selected)
            || value
                .as_u64()
                .is_some_and(|number| number.to_string() == selected)
    }) {
        Ok(())
    } else {
        request_error(&format!("当前模型不支持{label} {selected}"))
    }
}

fn request_error<T>(message: &str) -> Result<T, ApiError> {
    Err(invalid_request(message))
}

fn invalid_request(message: &str) -> ApiError {
    (400, "invalid_request_error", message.to_string())
}

#[cfg(test)]
#[path = "video_request_tests.rs"]
mod tests;
