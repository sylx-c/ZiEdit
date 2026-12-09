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

#[tauri::command]
pub async fn export_markdown_docx(
    app: tauri::AppHandle,
    ir: MarkdownExportIr,
    output_path: String,
) -> Result<ExportResult, String> {
    validate_ir(&ir)?;
    if !pdf::is_allowed_output_path(&output_path) {
        return Err("EXPORT_PATH_INVALID".into());
    }
    // 媒体解析（读图 + 编码）、组包与原子落盘（fsync）都是阻塞 IO/CPU：移出异步运行时
    let build_app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let media = prepare_media(&build_app, &ir, MediaMode::Docx)?;
        let bytes = docx::build_docx(&ir, &media)?;
        let warnings = media.warnings();
        store::atomic_write(Path::new(&output_path), &bytes)
            .map_err(|error| format!("EXPORT_IO:{error}"))?;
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
    validate_ir(&ir)?;
    if !pdf::is_allowed_output_path(&output_path) {
        return Err("EXPORT_PATH_INVALID".into());
    }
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
