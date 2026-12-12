//! export —— Markdown 离线导出薄命令层：校验目标路径、组装媒体、转交纯引擎。
use crate::export::{
    ExportResult, ImageHostSettings, MarkdownExportIr, MediaMode, MediaResolver, docx, html, pdf,
    validate_ir,
};
use crate::store;
use std::path::Path;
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
