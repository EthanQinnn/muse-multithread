// 八核十六线程自用版：简化版创作工作台画布后端（独立模块，不改上游核心逻辑）。
// 节点执行包上游留下的 send_studio_muse_request；自动选号排除冷却/未登录，
// 撞限在画布层自动换号重发（上限 3 次），不动上游自动切号开关。
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

use crate::protocol_client::DirectUploadAttachment;
use crate::protocol_muse::{
  detect_muse_video_quota_exhausted, send_studio_muse_request, MuseStudioOutcome,
  MuseStudioSendParams,
};
use crate::session_manager::SessionManager;
use crate::storage::{AccountKey, AuthState};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StudioMoRunRequest {
  pub node_kind: String,
  pub prompt: String,
  #[serde(default)]
  pub account_uuid: Option<String>,
  #[serde(default)]
  pub attachment_paths: Vec<String>,
  #[serde(default)]
  pub session_title: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StudioMoMedia {
  pub kind: String,
  pub path: String,
  pub name: String,
  pub mime_type: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StudioMoRunResult {
  pub account_uuid: String,
  pub account_alias: String,
  pub text: String,
  pub media: Vec<StudioMoMedia>,
  pub attempts: u32,
}

fn now_ms() -> u64 {
  std::time::SystemTime::now()
    .duration_since(std::time::UNIX_EPOCH)
    .map(|d| d.as_millis() as u64)
    .unwrap_or(0)
}

fn studio_dir(app: &AppHandle) -> Result<PathBuf, String> {
  let base = app
    .path()
    .app_data_dir()
    .map_err(|e| format!("无法定位应用数据目录: {e}"))?;
  Ok(base.join("studio-mo"))
}

fn mime_for_path(path: &str) -> String {
  let lower = path.to_ascii_lowercase();
  if lower.ends_with(".png") {
    "image/png"
  } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
    "image/jpeg"
  } else if lower.ends_with(".webp") {
    "image/webp"
  } else if lower.ends_with(".gif") {
    "image/gif"
  } else if lower.ends_with(".mp4") {
    "video/mp4"
  } else if lower.ends_with(".mov") {
    "video/quicktime"
  } else if lower.ends_with(".webm") {
    "video/webm"
  } else {
    "application/octet-stream"
  }
  .to_string()
}

fn ext_for_mime(mime: &str, kind: &str) -> &'static str {
  match mime {
    "image/png" => "png",
    "image/jpeg" => "jpg",
    "image/webp" => "webp",
    "image/gif" => "gif",
    "video/mp4" => "mp4",
    "video/quicktime" => "mov",
    "video/webm" => "webm",
    _ => {
      if kind == "video" {
        "mp4"
      } else {
        "png"
      }
    }
  }
}

/// 候选账号：Muse + 已登录 + 非视频冷却，按周额度剩余降序。
/// 指定账号时只用指定账号（仍校验登录态，冷却也允许手动指定跑一次）。
async fn pick_candidates(
  mgr: &SessionManager,
  specified: Option<&str>,
  excluded: &HashSet<String>,
  is_video: bool,
) -> Vec<(String, String)> {
  let snap = mgr.get_snapshot().await;
  let now = now_ms();
  let mut cands: Vec<_> = snap
    .accounts
    .iter()
    .filter(|acc| {
      if !acc.provider_id.is_muse() || acc.auth_state != AuthState::Authenticated {
        return false;
      }
      if excluded.contains(&acc.uuid) {
        return false;
      }
      match specified {
        Some(uuid) => acc.uuid.eq_ignore_ascii_case(uuid),
        None => {
          acc.quota_percent != Some(0)
            && (!is_video
              || !acc
                .video_quota_cooldown_until_ms
                .is_some_and(|until| until > now))
        }
      }
    })
    .collect();
  cands.sort_by(|a, b| {
    b.quota_percent
      .unwrap_or(50)
      .cmp(&a.quota_percent.unwrap_or(50))
      .then_with(|| a.created_at_ms.cmp(&b.created_at_ms))
  });
  cands
    .into_iter()
    .map(|acc| (acc.uuid.clone(), acc.alias.clone()))
    .collect()
}

#[tauri::command]
pub async fn studio_mo_run_node(
  app: AppHandle,
  mgr: State<'_, Arc<SessionManager>>,
  request: StudioMoRunRequest,
) -> Result<StudioMoRunResult, String> {
  if !matches!(request.node_kind.as_str(), "ai_write" | "ai_image" | "ai_video") {
    return Err("不支持的节点类型".to_string());
  }
  if request.prompt.trim().is_empty() && request.attachment_paths.is_empty() {
    return Err("提示词为空".to_string());
  }
  let specified = request
    .account_uuid
    .as_deref()
    .map(str::trim)
    .filter(|s| !s.is_empty());
  let max_quota_attempts: u32 = if specified.is_some() { 1 } else { 3 };
  let mut quota_attempts: u32 = 0;
  let mut excluded: HashSet<String> = HashSet::new();
  let mut last_error = String::new();

  let attachments: Vec<DirectUploadAttachment> = request
    .attachment_paths
    .iter()
    .filter(|p| !p.trim().is_empty())
    .map(|p| DirectUploadAttachment {
      name: PathBuf::from(p)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "reference".to_string()),
      mime_type: mime_for_path(p),
      data_base64: String::new(),
      size: 0,
      local_path: Some(p.clone()),
      extracted_text: None,
    })
    .collect();

  let expected_media_kind = match request.node_kind.as_str() {
    "ai_image" => Some("image".to_string()),
    "ai_video" => Some("video".to_string()),
    _ => None,
  };
  let hard_timeout_secs = if request.node_kind == "ai_video" {
    900
  } else {
    600
  };

  for attempt in 1..=12u32 {
    if quota_attempts >= max_quota_attempts {
      break;
    }
    let candidates = pick_candidates(&mgr, specified, &excluded, request.node_kind == "ai_video").await;
    let Some((uuid, alias)) = candidates.into_iter().next() else {
      return Err(if last_error.is_empty() {
        "没有可用的 Muse 账号（全部未登录或视频冷却中）".to_string()
      } else {
        last_error
      });
    };
    excluded.insert(uuid.clone());

    let key = AccountKey {
      provider_id: crate::providers::ProviderId::muse(),
      uuid: uuid.clone(),
    };
    let cookie_header = match mgr.read_protocol_cookie_header_for_key(&app, &key).await {
      Ok(h) if !h.trim().is_empty() => h,
      _ => {
        last_error = format!("账号 {alias} 登录态不可用，已换下一个");
        continue;
      }
    };
    let proxy_url = match mgr.studio_mo_account_proxy(&uuid).await {
      Ok(u) => u,
      Err(err) => {
        last_error = format!("账号 {alias} 代理不可用（{err}），已换下一个");
        continue;
      }
    };

    let params = MuseStudioSendParams {
      account_uuid: uuid.clone(),
      proxy_url,
      cookie_header,
      session_id: None,
      session_title: request
        .session_title
        .clone()
        .unwrap_or_else(|| "创作工作台".to_string()),
      request_node_id: format!("studio-mo-{}-{}", now_ms(), attempt),
      prompt: request.prompt.clone(),
      attachments: attachments.clone(),
      hard_timeout_secs,
      allow_thumbnail_fallback: false,
      max_media_bytes: 512 * 1024 * 1024,
      auto_approve: true,
      expected_media_kind: expected_media_kind.clone(),
    };

    quota_attempts += 1;
    let outcome = send_studio_muse_request(params, None, |_sid, _node| async { Ok(()) }).await;
    match outcome {
      MuseStudioOutcome::Completed { text, media, .. } => {
        let has_usable_media = media.iter().any(|m| {
          m.bytes.as_ref().is_some_and(|b| !b.is_empty())
            && expected_media_kind
              .as_deref()
              .is_none_or(|kind| m.kind == kind)
        });
        if expected_media_kind.is_some() && !has_usable_media {
          if media.iter().any(|m| m.download_error.is_some()) {
            return Err(format!(
              "账号 {alias} 媒体已生成但下载失败，未换号重发避免重复扣额度"
            ));
          }
          if request.node_kind == "ai_video" && detect_muse_video_quota_exhausted(&text) {
            mgr.mark_muse_video_quota_cooldown(&app, &uuid).await;
            last_error = format!("账号 {alias} 视频额度撞限，已标记冷却并换号");
            continue;
          }
          last_error = format!("账号 {alias} 未返回可用媒体，已换下一个");
          continue;
        }
        // 产物落盘
        let out_dir = studio_dir(&app)?.join("outputs");
        std::fs::create_dir_all(&out_dir).map_err(|e| format!("创建产物目录失败: {e}"))?;
        let mut saved = Vec::new();
        for (idx, item) in media.into_iter().enumerate() {
          let Some(bytes) = item.bytes else { continue };
          if bytes.is_empty() {
            continue;
          }
          let mime = item
            .mime_type
            .clone()
            .unwrap_or_else(|| mime_for_path(item.name.as_deref().unwrap_or("")));
          let ext = ext_for_mime(&mime, &item.kind);
          let safe_kind = match request.node_kind.as_str() {
            "ai_image" => "ai_image",
            "ai_video" => "ai_video",
            _ => "ai_write",
          };
          let file_name = format!("{}-{}-{}-{}.{}", safe_kind, now_ms(), uuid, idx, ext);
          let path = out_dir.join(&file_name);
          std::fs::write(&path, &bytes).map_err(|e| format!("产物落盘失败: {e}"))?;
          saved.push(StudioMoMedia {
            kind: item.kind,
            path: path.to_string_lossy().to_string(),
            name: file_name,
            mime_type: mime,
          });
        }
        return Ok(StudioMoRunResult {
          account_uuid: uuid,
          account_alias: alias,
          text,
          media: saved,
          attempts: quota_attempts,
        });
      }
      MuseStudioOutcome::NeedsAuth(msg) => {
        last_error = format!("账号 {alias} 需要重新登录（{msg}），已换下一个");
      }
      MuseStudioOutcome::FailedBeforeSubmit(msg) => {
        last_error = format!("账号 {alias} 提交失败（{msg}），已换下一个");
      }
      MuseStudioOutcome::NeedsVerify { reason, .. } => {
        // 可能已提交并扣额度，不自动重发，避免重复生成。
        return Err(format!(
          "账号 {alias} 请求状态需核实，未自动重发避免重复扣额度：{reason}"
        ));
      }
      MuseStudioOutcome::NeedsApproval { .. } => {
        return Err(format!("账号 {alias} 需要人工审批，画布暂不支持"));
      }
    }
  }
  Err(if last_error.is_empty() {
    "节点执行失败".to_string()
  } else {
    last_error
  })
}

#[tauri::command]
pub async fn studio_mo_load_projects(app: AppHandle) -> Result<String, String> {
  let path = studio_dir(&app)?.join("studio-projects.json");
  match std::fs::read_to_string(&path) {
    Ok(content) => Ok(content),
    Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
    Err(err) => Err(format!("读取画布项目失败: {err}")),
  }
}

#[tauri::command]
pub async fn studio_mo_save_projects(app: AppHandle, content: String) -> Result<(), String> {
  let dir = studio_dir(&app)?;
  std::fs::create_dir_all(&dir).map_err(|e| format!("创建画布目录失败: {e}"))?;
  let path = dir.join("studio-projects.json");
  let tmp = dir.join(format!("studio-projects.json.{}.tmp", now_ms()));
  std::fs::write(&tmp, content).map_err(|e| format!("保存画布项目失败: {e}"))?;
  std::fs::rename(&tmp, &path).map_err(|e| format!("保存画布项目失败: {e}"))
}

#[tauri::command]
pub async fn studio_mo_export_media(app: AppHandle, paths: Vec<String>) -> Result<String, String> {
  let outputs = studio_dir(&app)?.join("outputs");
  let outputs_canon = outputs
    .canonicalize()
    .map_err(|e| format!("产物目录不可用: {e}"))?;
  let downloads = app
    .path()
    .download_dir()
    .map_err(|e| format!("无法定位下载目录: {e}"))?;
  let dest = downloads.join("MUSE多线程-创作导出");
  std::fs::create_dir_all(&dest).map_err(|e| format!("创建导出目录失败: {e}"))?;
  let mut copied = 0usize;
  let mut failed = 0usize;
  for p in &paths {
    let Ok(src) = PathBuf::from(p).canonicalize() else {
      failed += 1;
      continue;
    };
    if !src.starts_with(&outputs_canon) {
      failed += 1;
      continue;
    }
    let Some(name) = src.file_name().map(|n| n.to_string_lossy().to_string()) else {
      failed += 1;
      continue;
    };
    let mut target = dest.join(&name);
    let mut seq = 1;
    while target.exists() {
      let stem = PathBuf::from(&name)
        .file_stem()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "media".to_string());
      let ext = PathBuf::from(&name)
        .extension()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
      target = dest.join(format!("{stem}-{seq}.{ext}"));
      seq += 1;
    }
    match std::fs::copy(&src, &target) {
      Ok(_) => copied += 1,
      Err(_) => failed += 1,
    }
  }
  if copied == 0 {
    return Err("没有可导出的产物文件（仅限画布产物目录内）".to_string());
  }
  if failed > 0 {
    return Ok(format!(
      "{}（成功 {copied} 个，失败 {failed} 个）",
      dest.to_string_lossy()
    ));
  }
  Ok(dest.to_string_lossy().to_string())
}
