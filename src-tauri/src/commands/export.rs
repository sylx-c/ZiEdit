//! export —— Markdown 离线导出薄命令层：校验目标路径、组装媒体、转交纯引擎。
use crate::export::{
    ExportResult, ImageHostSettings, MarkdownExportIr, MediaMode, MediaResolver, docx, html, pdf,
    validate_ir,
};
use crate::store;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use tauri::State;

const MAX_REVIEW_SESSIONS: usize = 8;

fn prepare_media(
    app: &tauri::AppHandle,
    ir: &MarkdownExportIr,
    mode: MediaMode,
    chosen_refs: Option<HashSet<String>>,
) -> Result<MediaResolver, String> {
    let config_dir = crate::paths::config_dir(app).map_err(|error| format!("EXPORT_IO:{error}"))?;
    let settings = crate::commands::misc::settings_snapshot(app.clone());
    let image_host = ImageHostSettings::from_json(&settings);
    let resolver = MediaResolver::new(mode, config_dir, ir, image_host);
    Ok(match chosen_refs {
        Some(refs) => resolver.with_chosen_refs(refs),
        None => resolver,
    })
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

async fn export_markdown_docx_inner(
    app: tauri::AppHandle,
    mut ir: MarkdownExportIr,
    output_path: String,
    chosen_refs: Option<HashSet<String>>,
) -> Result<ExportResult, String> {
    resolve_language(&mut ir, &app);
    validate_ir(&ir)?;
    // 裁决后的输出路径：父目录已按文件系统的实际语义解析，落盘一律用它；回报给界面的仍是用户给的路径
    let output = pdf::allowed_output_path(&output_path)?;
    // 媒体解析（读图 + 编码）、组包与原子落盘（fsync）都是阻塞 IO/CPU：移出异步运行时
    let build_app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let media = prepare_media(&build_app, &ir, MediaMode::Docx, chosen_refs)?;
        let bytes_written = docx::write_docx_atomic(&ir, &media, &output)?;
        let warnings = media.warnings();
        Ok(ExportResult {
            output_path,
            bytes_written,
            warnings,
        })
    })
    .await
    .map_err(|error| format!("EXPORT_IO:{error}"))?
}

#[tauri::command]
pub async fn export_markdown_docx(
    app: tauri::AppHandle,
    ir: MarkdownExportIr,
    output_path: String,
) -> Result<ExportResult, String> {
    export_markdown_docx_inner(app, ir, output_path, None).await
}

async fn export_markdown_pdf_inner(
    app: tauri::AppHandle,
    state: State<'_, pdf::PrintState>,
    mut ir: MarkdownExportIr,
    output_path: String,
    chosen_refs: Option<HashSet<String>>,
) -> Result<ExportResult, String> {
    resolve_language(&mut ir, &app);
    validate_ir(&ir)?;
    pdf::allowed_output_path(&output_path)?;
    let _ = &state;
    let build_app = app.clone();
    let token = pdf::new_token();
    let build_token = token.clone();
    let (built, warnings) = tauri::async_runtime::spawn_blocking(move || {
        let media = prepare_media(&build_app, &ir, MediaMode::Html, chosen_refs)?;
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

#[tauri::command]
pub async fn export_markdown_pdf(
    app: tauri::AppHandle,
    state: State<'_, pdf::PrintState>,
    ir: MarkdownExportIr,
    output_path: String,
) -> Result<ExportResult, String> {
    export_markdown_pdf_inner(app, state, ir, output_path, None).await
}

async fn export_markdown_html_inner(
    app: tauri::AppHandle,
    mut ir: MarkdownExportIr,
    output_path: String,
    chosen_refs: Option<HashSet<String>>,
) -> Result<ExportResult, String> {
    resolve_language(&mut ir, &app);
    validate_ir(&ir)?;
    let output = pdf::allowed_output_path(&output_path)?;
    let build_app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let media = prepare_media(&build_app, &ir, MediaMode::Html, chosen_refs)?;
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

/// 生成独立可离线打开的 HTML 成品（内联授权媒体、零脚本、零打印令牌、零外链自动加载）。
#[tauri::command]
pub async fn export_markdown_html(
    app: tauri::AppHandle,
    ir: MarkdownExportIr,
    output_path: String,
) -> Result<ExportResult, String> {
    export_markdown_html_inner(app, ir, output_path, None).await
}

/// 受检导出会话注册表：冻结本次 review 对应 IR、格式与取消标志。
#[derive(Default)]
pub struct ExportReviewRegistry {
    sessions: Mutex<HashMap<String, StoredExportReview>>,
    next_seq: AtomicU64,
}

struct StoredExportReview {
    seq: u64,
    format: String,
    revision: u64,
    ir: MarkdownExportIr,
    chosen_refs: Vec<String>,
    accepted_issue_ids: Vec<String>,
    previewed: bool,
    cancelled: Arc<AtomicBool>,
    committing: Arc<AtomicBool>,
}

/// 提交阶段作用域守卫：无论 `export_commit` 正常返回、报错还是期间收到 `export_cancel`，
/// 退出时都无条件复位 `committing` 并从注册表移除 `review_id`，杜绝 IR 内存泄漏。
struct CommitSessionGuard<'a> {
    registry: &'a ExportReviewRegistry,
    review_id: String,
    committing: Arc<AtomicBool>,
}

impl Drop for CommitSessionGuard<'_> {
    fn drop(&mut self) {
        self.committing.store(false, Ordering::Release);
        if let Ok(mut guard) = self.registry.sessions.lock() {
            guard.remove(&self.review_id);
        }
    }
}

struct PreparedCommit<'a> {
    format: String,
    ir: MarkdownExportIr,
    chosen_refs: Option<HashSet<String>>,
    _guard: CommitSessionGuard<'a>,
}

impl ExportReviewRegistry {
    fn insert_session(
        &self,
        review_id: String,
        format: String,
        revision: u64,
        ir: MarkdownExportIr,
    ) -> Result<(), String> {
        let seq = self.next_seq.fetch_add(1, Ordering::Relaxed);
        let stored = StoredExportReview {
            seq,
            format,
            revision,
            ir,
            chosen_refs: Vec::new(),
            accepted_issue_ids: Vec::new(),
            previewed: false,
            cancelled: Arc::new(AtomicBool::new(false)),
            committing: Arc::new(AtomicBool::new(false)),
        };
        let mut guard = self
            .sessions
            .lock()
            .map_err(|_| "EXPORT_BUSY:lock".to_string())?;
        // 限制最多驻留 8 个非提交中会话，超限时淘汰最旧的非 committing 会话。
        loop {
            let mut idle: Vec<(u64, String)> = guard
                .iter()
                .filter(|(_, entry)| !entry.committing.load(Ordering::Acquire))
                .map(|(id, entry)| (entry.seq, id.clone()))
                .collect();
            if idle.len() < MAX_REVIEW_SESSIONS {
                break;
            }
            idle.sort_unstable_by_key(|(s, _)| *s);
            if let Some((_, oldest_id)) = idle.first() {
                guard.remove(oldest_id);
            } else {
                break;
            }
        }
        guard.insert(review_id, stored);
        Ok(())
    }

    fn update_preview(
        &self,
        review_id: &str,
        chosen_refs: Vec<String>,
        accepted_issue_ids: Vec<String>,
    ) -> Result<ExportPreviewResponse, String> {
        let mut guard = self
            .sessions
            .lock()
            .map_err(|_| "EXPORT_BUSY:lock".to_string())?;
        let entry = guard
            .get_mut(review_id)
            .ok_or_else(|| "EXPORT_REVIEW_EXPIRED".to_string())?;
        if entry.cancelled.load(Ordering::Acquire) {
            return Err("EXPORT_CANCELLED".to_string());
        }
        entry.chosen_refs = chosen_refs;
        entry.accepted_issue_ids = accepted_issue_ids;
        entry.previewed = true;
        Ok(ExportPreviewResponse {
            review_id: review_id.to_owned(),
            format: entry.format.clone(),
            chosen_count: entry.chosen_refs.len(),
            accepted_issue_count: entry.accepted_issue_ids.len(),
            warnings: Vec::new(),
            pagination_applicable: entry.format != "html",
        })
    }

    fn begin_commit(
        &self,
        review_id: &str,
        expected_revision: u64,
    ) -> Result<PreparedCommit<'_>, String> {
        let guard = self
            .sessions
            .lock()
            .map_err(|_| "EXPORT_BUSY:lock".to_string())?;
        let entry = guard
            .get(review_id)
            .ok_or_else(|| "EXPORT_REVIEW_EXPIRED".to_string())?;
        if entry.cancelled.load(Ordering::Acquire) {
            return Err("EXPORT_CANCELLED".to_string());
        }
        if entry.revision != expected_revision {
            return Err("EXPORT_REVIEW_STALE".to_string());
        }
        if entry
            .committing
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return Err("EXPORT_BUSY".to_string());
        }
        let chosen_set: HashSet<String> = entry.chosen_refs.iter().cloned().collect();
        let _previewed = entry.previewed;
        let committing = Arc::clone(&entry.committing);
        Ok(PreparedCommit {
            format: entry.format.clone(),
            ir: entry.ir.clone(),
            chosen_refs: Some(chosen_set),
            _guard: CommitSessionGuard {
                registry: self,
                review_id: review_id.to_owned(),
                committing,
            },
        })
    }

    fn cancel_session(&self, review_id: &str) -> Result<bool, String> {
        let mut guard = self
            .sessions
            .lock()
            .map_err(|_| "EXPORT_BUSY:lock".to_string())?;
        let Some(entry) = guard.get(review_id) else {
            return Ok(false);
        };
        entry.cancelled.store(true, Ordering::Release);
        if entry.committing.load(Ordering::Acquire) {
            // 已进入不可中断提交阶段，诚实告知未完成取消；实际清理交由 CommitSessionGuard 在提交退出时执行。
            return Ok(false);
        }
        guard.remove(review_id);
        Ok(true)
    }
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
        let media = prepare_media(&build_app, &ir_check, media_mode, None)?;
        Ok::<_, String>(media.warnings())
    })
    .await
    .map_err(|error| format!("EXPORT_IO:{error}"))??;
    let issue_count = warnings.len();
    let pagination_applicable = format != "html";
    registry.insert_session(review_id.clone(), format.clone(), revision, ir)?;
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
    registry.update_preview(&review_id, chosen_refs, accepted_issue_ids)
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
    let prepared = registry.begin_commit(&review_id, expected_revision)?;
    let _guard = prepared._guard;
    match prepared.format.as_str() {
        "docx" => {
            export_markdown_docx_inner(app, prepared.ir, output_path, prepared.chosen_refs).await
        }
        "pdf" => {
            export_markdown_pdf_inner(app, state, prepared.ir, output_path, prepared.chosen_refs)
                .await
        }
        "html" => {
            export_markdown_html_inner(app, prepared.ir, output_path, prepared.chosen_refs).await
        }
        other => Err(format!("EXPORT_FORMAT_INVALID:{other}")),
    }
}

#[tauri::command]
pub fn export_cancel(
    registry: State<'_, ExportReviewRegistry>,
    review_id: String,
) -> Result<bool, String> {
    registry.cancel_session(&review_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn sample_ir() -> MarkdownExportIr {
        MarkdownExportIr {
            title: "demo".into(),
            doc_path: None,
            blocks: Vec::new(),
            footnotes: BTreeMap::new(),
            language: Some("zh".into()),
        }
    }

    #[test]
    fn review_registry_evicts_oldest_idle_sessions_over_cap_and_keeps_committing() {
        let reg = ExportReviewRegistry::default();
        for i in 0..10usize {
            reg.insert_session(format!("r-{i}"), "html".into(), 1, sample_ir())
                .unwrap();
        }
        {
            let map = reg.sessions.lock().unwrap();
            assert_eq!(map.len(), MAX_REVIEW_SESSIONS);
            assert!(!map.contains_key("r-0"));
            assert!(!map.contains_key("r-1"));
            assert!(map.contains_key("r-9"));
        }

        // 让最旧的存活会话 r-2 进入 committing 态，随后继续插入新会话，r-2 不得被淘汰。
        let prepared = reg.begin_commit("r-2", 1).unwrap();
        for i in 10..20usize {
            reg.insert_session(format!("r-{i}"), "html".into(), 1, sample_ir())
                .unwrap();
        }
        assert!(reg.sessions.lock().unwrap().contains_key("r-2"));
        drop(prepared);
        assert!(!reg.sessions.lock().unwrap().contains_key("r-2"));
    }

    #[test]
    fn commit_blocks_concurrent_and_releases_session_even_when_cancelled_mid_commit() {
        let reg = ExportReviewRegistry::default();
        reg.insert_session("rev-1".into(), "docx".into(), 3, sample_ir())
            .unwrap();
        reg.update_preview(
            "rev-1",
            vec!["https://cdn.example.test/a.png".into()],
            vec![],
        )
        .unwrap();

        let prepared = reg.begin_commit("rev-1", 3).unwrap();
        assert_eq!(
            prepared.chosen_refs.as_ref().map(HashSet::len),
            Some(1),
            "chosen_refs 白名单必须传递到提交阶段"
        );
        let committing_flag = Arc::clone(&prepared._guard.committing);
        assert!(committing_flag.load(Ordering::Acquire));

        // 并发重复提交必须被 compare_exchange 拦下并报 EXPORT_BUSY。
        assert_eq!(
            reg.begin_commit("rev-1", 3).err().as_deref(),
            Some("EXPORT_BUSY")
        );

        // 提交期间调用 export_cancel 返回 false，但会话不得永久泄漏。
        assert!(!reg.cancel_session("rev-1").unwrap());
        assert!(reg.sessions.lock().unwrap().contains_key("rev-1"));

        // 提交结束（正常/错误/取消后退出）触发 Drop Guard，无条件复位 committing 并释放会话。
        drop(prepared);
        assert!(!committing_flag.load(Ordering::Acquire));
        assert!(!reg.sessions.lock().unwrap().contains_key("rev-1"));
    }
}
