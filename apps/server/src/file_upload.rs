use std::path::{Path, PathBuf};

use actix_multipart::Multipart;
use actix_web::{web, HttpRequest, HttpResponse, Responder};
use chrono::Utc;
use futures_util::StreamExt;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::{
    check_disk, content_path, file_error, mime_from_filename, owner_hash_from_request,
    public_record, sanitize_filename, write_record, FileRecord,
};
use crate::image_multipart::{field_filename, field_name};
use crate::routes::api_key_allowed;
use crate::ServerState;

pub async fn upload_file(
    state: web::Data<ServerState>,
    request: HttpRequest,
    payload: web::Payload,
) -> impl Responder {
    if !api_key_allowed(&state, &request) {
        return file_error(401, "authentication_error", "invalid api key");
    }
    let owner_hash = owner_hash_from_request(&request);
    match parse_upload(payload, request, &state.file_root).await {
        Ok(upload) => save_upload(&state.file_root, upload, owner_hash).await,
        Err((status, message)) => file_error(status, "invalid_request_error", &message),
    }
}

struct UploadInput {
    filename: String,
    purpose: String,
    mime_type: String,
    size: u64,
    path: tempfile::TempPath,
    digest: [u8; 32],
}

async fn parse_upload(
    payload: web::Payload,
    request: HttpRequest,
    root: &Path,
) -> Result<UploadInput, (u16, String)> {
    use tokio::io::AsyncWriteExt;
    tokio::fs::create_dir_all(root)
        .await
        .map_err(|_| (500, "无法创建文件目录".into()))?;
    let mut multipart = Multipart::new(request.headers(), payload);
    let mut purpose = "assistants".to_string();
    let mut upload = None;
    while let Some(item) = multipart.next().await {
        let mut field = item.map_err(|_| (400, "上传表单无效".into()))?;
        match field_name(&field).as_str() {
            "purpose" => {
                let mut bytes = Vec::new();
                while let Some(chunk) = field.next().await {
                    let chunk = chunk.map_err(|_| (400, "上传表单中断".into()))?;
                    bytes.extend_from_slice(&chunk);
                }
                purpose = String::from_utf8(bytes)
                    .map_err(|_| (400, "purpose 编码无效".into()))?
                    .trim()
                    .to_string();
            }
            "file" => {
                if upload.is_some() {
                    return Err((400, "每次只能上传一个 file".into()));
                }
                let filename =
                    sanitize_filename(field_filename(&field).as_deref().unwrap_or("file.bin"));
                let inferred = mime_from_filename(&filename);
                let mime_type = if inferred != "application/octet-stream" {
                    inferred.to_string()
                } else {
                    field
                        .content_type()
                        .map(|mime| mime.essence_str().to_string())
                        .unwrap_or_else(|| inferred.into())
                };
                let (file, path) = tempfile::NamedTempFile::new_in(root)
                    .map_err(|_| (500, "无法创建上传文件".into()))?
                    .into_parts();
                let mut file = tokio::fs::File::from_std(file);
                let mut size = 0u64;
                let mut next_check = 0;
                let mut digest = Sha256::new();
                while let Some(chunk) = field.next().await {
                    let chunk = chunk.map_err(|_| (400, "文件上传中断".into()))?;
                    size = size
                        .checked_add(chunk.len() as u64)
                        .ok_or((413, "文件过大".into()))?;
                    if size >= next_check {
                        check_disk(root, chunk.len() as u64).map_err(|e| (507, e.to_string()))?;
                        next_check = size.saturating_add(4 * 1024 * 1024);
                    }
                    digest.update(&chunk);
                    file.write_all(&chunk)
                        .await
                        .map_err(|_| (500, "文件写入失败".into()))?;
                }
                file.flush()
                    .await
                    .map_err(|_| (500, "文件写入失败".into()))?;
                drop(file);
                upload = Some(UploadInput {
                    filename,
                    purpose: String::new(),
                    mime_type,
                    size,
                    path,
                    digest: digest.finalize().into(),
                });
            }
            _ => return Err((400, "不支持的上传表单字段".into())),
        }
    }
    let mut upload = upload.ok_or_else(|| (400, "缺少 file 字段".to_string()))?;
    upload.purpose = purpose;
    Ok(upload)
}

// 上传原件在发布后只读，插件拿到的是隔离副本。相同所有者重复上传时
// 复用内容，但元数据、访问权限和删除操作仍按各自的 file_id 独立处理。
type UploadIndex = std::collections::HashMap<(PathBuf, String, [u8; 32]), PathBuf>;
static RECENT_UPLOADS: std::sync::LazyLock<tokio::sync::Mutex<UploadIndex>> =
    std::sync::LazyLock::new(|| tokio::sync::Mutex::new(UploadIndex::new()));

async fn publish_content(
    root: &Path,
    record: &FileRecord,
    temporary: &Path,
    digest: [u8; 32],
) -> std::io::Result<()> {
    let target = content_path(root, &record.id);
    let key = (root.to_path_buf(), record.owner_hash.clone(), digest);
    let mut recent = RECENT_UPLOADS.lock().await;
    if let Some(source) = recent.get(&key) {
        // 上一个 ID 可能已经过期，文件系统也可能不支持硬链接。
        if tokio::fs::symlink_metadata(source)
            .await
            .is_ok_and(|m| m.is_file() && m.len() == record.bytes)
            && tokio::fs::hard_link(source, &target).await.is_ok()
        {
            recent.insert(key, target);
            return Ok(());
        }
    }
    tokio::fs::rename(temporary, &target).await?;
    if recent.len() >= 4096 {
        recent.clear();
    }
    recent.insert(key, target);
    Ok(())
}

async fn save_upload(root: &Path, upload: UploadInput, owner_hash: String) -> HttpResponse {
    let id = format!("file-{}", Uuid::new_v4());
    let record = FileRecord {
        id: id.clone(),
        object: "file".into(),
        bytes: upload.size,
        created_at: Utc::now().timestamp(),
        filename: upload.filename,
        purpose: upload.purpose,
        mime_type: upload.mime_type,
        owner_hash,
        used_by: Vec::new(),
    };
    let target = content_path(root, &id);
    if publish_content(root, &record, &upload.path, upload.digest)
        .await
        .is_err()
    {
        return file_error(500, "server_error", "文件保存失败");
    }
    if let Err(err) = write_record(root, &record).await {
        let _ = tokio::fs::remove_file(target).await;
        return file_error(500, "server_error", &err);
    }
    HttpResponse::Ok().json(public_record(record))
}
