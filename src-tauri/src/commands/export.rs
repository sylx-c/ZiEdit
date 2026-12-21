//! export —— Markdown 离线导出薄命令层：校验目标路径、组装媒体、转交纯引擎。
use crate::export::{
    ExportResult, ImageHostSettings, MarkdownExportIr, MediaMode, MediaResolver, docx, html, pdf,
    validate_ir,
};
use crate::store;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::State;

fn prepare_media(
    app: &tauri::AppHandle,
    ir: &MarkdownExportIr,
    mode: MediaMode,
) -> Result<MediaResolver, String> {
    let config_dir = crate::paths::config_dir(app).map_err(|error| format!("EXPORT_IO:{error}"))?;
    let settings = crate::commands::misc::settings_snapshot(app.clone());
    let image_host = ImageHostSettings::from_json(&settings);
    Ok(MediaResolver::new(mode, config_dir, ir, image_host))
}

/// 界面语言兜底：IR 未带 `language`（或为空白）时按已保存的界面语言补齐，仍缺失则中文。
/// 前端通常显式传入，此路径覆盖旧调用方与第三方 IPC。
fn resolve_language(ir: &mut MarkdownExportIr, app: &tauri::AppHandle) {
    let provided = ir
        .language
        .as_deref()
        .is_some_and(|lang| !lang.trim().is_empty());
    if !provided {
        let settings = crate::commands::misc::settings_snapshot(app.clone());
        let saved = settings
            .get("language")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|lang| !lang.is_empty())
            .map(str::to_string);
        ir.language = Some(saved.unwrap_or_else(|| "zh".to_string()));
    }
}

#[tauri::command]
pub async fn export_markdown_docx(
    app: tauri::AppHandle,
    ir: MarkdownExportIr,
    output_path: String,
) -> Result<ExportResult, String> {
    let mut ir = ir;
    resolve_language(&mut ir, &app);
    validate_ir(&ir)?;
    // 裁决后的输出路径：父目录已按文件系统的实际语义解析，落盘一律用它；回报给界面的仍是用户给的路径
    let output = pdf::allowed_output_path(&output_path)?;
    // 媒体解析（读图 + 编码）、组包与原子落盘（fsync）都是阻塞 IO/CPU：移出异步运行时
    let build_app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let media = prepare_media(&build_app, &ir, MediaMode::Docx)?;
        let bytes = docx::build_docx(&ir, &media)?;
        let warnings = media.warnings();
        store::atomic_write(&output, &bytes).map_err(|error| format!("EXPORT_IO:{error}"))?;
        Ok(ExportResult {
            output_path,
            bytes_written: bytes.len() as u64,
            warnings,
        })
    })
    .await
    .map_err(|error| format!("EXPORT_IO:{error}"))?
}

#[tauri::command]
pub async fn export_markdown_pdf(
    app: tauri::AppHandle,
    state: State<'_, pdf::PrintState>,
    ir: MarkdownExportIr,
    output_path: String,
) -> Result<ExportResult, String> {
    let mut ir = ir;
    resolve_language(&mut ir, &app);
    validate_ir(&ir)?;
    pdf::allowed_output_path(&output_path)?;
    let _ = &state;
    let build_app = app.clone();
    let token = pdf::new_token();
    let build_token = token.clone();
    let (built, warnings) = tauri::async_runtime::spawn_blocking(move || {
        let media = prepare_media(&build_app, &ir, MediaMode::Html)?;
        let built = html::build_print_html(&ir, &media, &ir.title, &build_token)?;
        Ok::<_, String>((built, media.warnings()))
    })
    .await
    .map_err(|error| format!("EXPORT_IO:{error}"))??;
    // 打印全程阻塞等待页面就绪与打印完成，放到阻塞线程池；窗口创建在 print_to_pdf 内部回到主线程
    let print_app = app.clone();
    let print_output = output_path.clone();
    let print_token = token;
    let bytes_written = tauri::async_runtime::spawn_blocking(move || {
        pdf::print_to_pdf(
            &print_app,
            print_token,
            built.html,
            built.images,
            Path::new(&print_output),
        )
    })
    .await
    .map_err(|error| format!("EXPORT_PRINT_UNAVAILABLE:{error}"))??;
    Ok(ExportResult {
        output_path,
        bytes_written,
        warnings,
    })
}

/// 生成独立可离线打开的 HTML 成品（内联授权媒体、零脚本、零打印令牌、零外链自动加载）。
#[tauri::command]
pub async fn export_markdown_html(
    app: tauri::AppHandle,
    ir: MarkdownExportIr,
    output_path: String,
) -> Result<ExportResult, String> {
    let mut ir = ir;
    resolve_language(&mut ir, &app);
    validate_ir(&ir)?;
    let output = pdf::allowed_output_path(&output_path)?;
    let build_app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let media = prepare_media(&build_app, &ir, MediaMode::Html)?;
        let rendered = html::build_html(&ir, &media, &ir.title)?;
        let bytes = rendered.as_bytes();
        let warnings = media.warnings();
        store::atomic_write(&output, bytes).map_err(|error| format!("EXPORT_IO:{error}"))?;
        Ok(ExportResult {
            output_path,
            bytes_written: bytes.len() as u64,
            warnings,
        })
    })
    .await
    .map_err(|error| format!("EXPORT_IO:{error}"))?
}

/// 受检导出会话注册表：冻结本次 review 对应 IR、格式与取消标志。
#[derive(Default)]
pub struct ExportReviewRegistry {
    sessions: Mutex<HashMap<String, StoredExportReview>>,
}

struct StoredExportReview {
    format: String,
    revision: u64,
    ir: MarkdownExportIr,
    chosen_refs: Vec<String>,
    accepted_issue_ids: Vec<String>,
    cancelled: Arc<AtomicBool>,
    committing: Arc<AtomicBool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportReviewResponse {
    pub review_id: String,
    pub format: String,
    pub revision: u64,
    pub issue_count: usize,
    pub warnings: Vec<String>,
    pub pagination_applicable: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportPreviewResponse {
    pub review_id: String,
    pub format: String,
    pub chosen_count: usize,
    pub accepted_issue_count: usize,
    pub warnings: Vec<String>,
    pub pagination_applicable: bool,
}

#[tauri::command]
pub async fn export_review(
    app: tauri::AppHandle,
    registry: State<'_, ExportReviewRegistry>,
    ir: MarkdownExportIr,
    format: String,
    revision: u64,
) -> Result<ExportReviewResponse, String> {
    let mut ir = ir;
    resolve_language(&mut ir, &app);
    validate_ir(&ir)?;
    if !matches!(format.as_str(), "docx" | "pdf" | "html") {
        return Err(format!("EXPORT_FORMAT_INVALID:{format}"));
    }
    let review_id =
        crate::file_engine::protection::new_id().map_err(|e| format!("EXPORT_IO:{e}"))?;
    let media_mode = if format == "docx" {
        MediaMode::Docx
    } else {
        MediaMode::Html
    };
    let build_app = app.clone();
    let ir_check = ir.clone();
    let warnings = tauri::async_runtime::spawn_blocking(move || {
        let media = prepare_media(&build_app, &ir_check, media_mode)?;
        Ok::<_, String>(media.warnings())
    })
    .await
    .map_err(|error| format!("EXPORT_IO:{error}"))??;
    let issue_count = warnings.len();
    let pagination_applicable = format != "html";
    let stored = StoredExportReview {
        format: format.clone(),
        revision,
        ir,
        chosen_refs: Vec::new(),
        accepted_issue_ids: Vec::new(),
        cancelled: Arc::new(AtomicBool::new(false)),
        committing: Arc::new(AtomicBool::new(false)),
    };
    registry
        .sessions
        .lock()
        .map_err(|_| "EXPORT_BUSY:lock".to_string())?
        .insert(review_id.clone(), stored);
    Ok(ExportReviewResponse {
        review_id,
        format,
        revision,
        issue_count,
        warnings,
        pagination_applicable,
    })
}

#[tauri::command]
pub fn export_preview(
    registry: State<'_, ExportReviewRegistry>,
    review_id: String,
    chosen_refs: Vec<String>,
    accepted_issue_ids: Vec<String>,
) -> Result<ExportPreviewResponse, String> {
    let mut guard = registry
        .sessions
        .lock()
        .map_err(|_| "EXPORT_BUSY:lock".to_string())?;
    let entry = guard
        .get_mut(&review_id)
        .ok_or_else(|| "EXPORT_REVIEW_EXPIRED".to_string())?;
    if entry.cancelled.load(Ordering::Acquire) {
        return Err("EXPORT_CANCELLED".to_string());
    }
    entry.chosen_refs = chosen_refs;
    entry.accepted_issue_ids = accepted_issue_ids;
    Ok(ExportPreviewResponse {
        review_id,
        format: entry.format.clone(),
        chosen_count: entry.chosen_refs.len(),
        accepted_issue_count: entry.accepted_issue_ids.len(),
        warnings: Vec::new(),
        pagination_applicable: entry.format != "html",
    })
}

#[tauri::command]
pub async fn export_commit(
    app: tauri::AppHandle,
    state: State<'_, pdf::PrintState>,
    registry: State<'_, ExportReviewRegistry>,
    review_id: String,
    expected_revision: u64,
    output_path: String,
) -> Result<ExportResult, String> {
    let (format, ir, cancelled, committing) = {
        let guard = registry
            .sessions
            .lock()
            .map_err(|_| "EXPORT_BUSY:lock".to_string())?;
        let entry = guard
            .get(&review_id)
            .ok_or_else(|| "EXPORT_REVIEW_EXPIRED".to_string())?;
        if entry.cancelled.load(Ordering::Acquire) {
            return Err("EXPORT_CANCELLED".to_string());
        }
        if entry.revision != expected_revision {
            return Err("EXPORT_REVIEW_STALE".to_string());
        }
        entry.committing.store(true, Ordering::Release);
        (
            entry.format.clone(),
            entry.ir.clone(),
            Arc::clone(&entry.cancelled),
            Arc::clone(&entry.committing),
        )
    };
    let result = match format.as_str() {
        "docx" => export_markdown_docx(app, ir, output_path).await,
        "pdf" => export_markdown_pdf(app, state, ir, output_path).await,
        "html" => export_markdown_html(app, ir, output_path).await,
        other => Err(format!("EXPORT_FORMAT_INVALID:{other}")),
    };
    committing.store(false, Ordering::Release);
    if !cancelled.load(Ordering::Acquire)
        && let Ok(mut guard) = registry.sessions.lock()
    {
        guard.remove(&review_id);
    }
    result
}

#[tauri::command]
pub fn export_cancel(
    registry: State<'_, ExportReviewRegistry>,
    review_id: String,
) -> Result<bool, String> {
    let mut guard = registry
        .sessions
        .lock()
        .map_err(|_| "EXPORT_BUSY:lock".to_string())?;
    let Some(entry) = guard.get(&review_id) else {
        return Ok(false);
    };
    entry.cancelled.store(true, Ordering::Release);
    if entry.committing.load(Ordering::Acquire) {
        // 已进入不可中断提交阶段，诚实告知未完成取消
        return Ok(false);
    }
    guard.remove(&review_id);
    Ok(true)
}
