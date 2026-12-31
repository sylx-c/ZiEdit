//! pdf —— 一次性隔离打印通道。
//! 隐藏窗口只加载本次导出令牌的 `zprint://localhost/<token>`，强制 CSP 禁脚本、禁字体、禁平面外资源；
//! 图片走同令牌的 `/img/<idx>` 内存响应，全程零网络。打印成功或失败都立刻销毁窗口并清空令牌。
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::Manager;
use tauri::http::{Request, Response};

/// 打印通道强 CSP：任何脚本、字体或外部资源都被拒绝。
pub const PRINT_CSP: &str = "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'none'; font-src 'none'; object-src 'none'; frame-src 'none'";
const PRINT_TIMEOUT: Duration = Duration::from_secs(30);
/// 导出窗口是否无痕。Linux 必须并入应用默认上下文：那里的自定义协议挂在 WebContext 上，无痕窗口各用一个
/// 临时上下文，而运行时按上下文给协议去重后不再向它注册——页面连令牌地址都打不开，被打印成 PDF 的只剩
/// 「The URL can’t be shown」错误页。页面本身禁脚本、令牌一次性、来源与应用不同源，并入后存储互不可见。
const PRINT_WINDOW_INCOGNITO: bool = cfg!(not(target_os = "linux"));
static TOKEN_COUNTER: AtomicU64 = AtomicU64::new(1);

pub type PrintImage = (String, String, Vec<u8>);

struct StoredPrintImage {
    mime: Arc<str>,
    bytes: Arc<[u8]>,
}

struct Channel {
    token: String,
    html: Arc<str>,
    images: Vec<StoredPrintImage>,
}

#[derive(Default)]
struct PrintInner {
    busy: bool,
    channel: Option<Channel>,
}

/// 受管打印状态：全局互斥 + 当前一次性通道。
#[derive(Default)]
pub struct PrintState {
    inner: Mutex<PrintInner>,
}

impl PrintState {
    fn lock(&self) -> std::sync::MutexGuard<'_, PrintInner> {
        self.inner.lock().unwrap_or_else(|error| error.into_inner())
    }

    fn begin(&self, token: String, html: String, images: Vec<PrintImage>) -> Result<(), String> {
        let html: Arc<str> = Arc::from(html);
        let images: Vec<StoredPrintImage> = images
            .into_iter()
            .map(|(_, mime, bytes)| StoredPrintImage {
                mime: Arc::from(mime),
                bytes: Arc::from(bytes),
            })
            .collect();
        let mut inner = self.lock();
        if inner.busy {
            return Err("EXPORT_BUSY".into());
        }
        inner.busy = true;
        inner.channel = Some(Channel {
            token,
            html,
            images,
        });
        Ok(())
    }

    fn clear(&self) {
        let mut inner = self.lock();
        inner.busy = false;
        inner.channel = None;
    }

    #[cfg(test)]
    pub fn clear_token(&self) {
        self.clear();
    }
}

fn hex_lower(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// 本次打印的一次性令牌：优先取系统 CSPRNG（ring SystemRandom，256 位随机熵），极少数失败时退回 SHA-256 混合源。
pub fn new_token() -> String {
    let mut random = [0u8; 32];
    if rustls::crypto::ring::default_provider()
        .secure_random
        .fill(&mut random)
        .is_ok()
    {
        return hex_lower(&random);
    }
    let mut hasher = Sha256::new();
    hasher.update(std::process::id().to_le_bytes());
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    hasher.update(nanos.to_le_bytes());
    hasher.update(TOKEN_COUNTER.fetch_add(1, Ordering::SeqCst).to_le_bytes());
    let marker = 0u8;
    hasher.update((&marker as *const u8 as usize).to_le_bytes());
    hex_lower(&hasher.finalize())
}

fn plain(status: u16, body: &'static str) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header("Content-Type", "text/plain; charset=utf-8")
        .header("X-Content-Type-Options", "nosniff")
        .body(body.as_bytes().to_vec())
        .expect("static response headers")
}

fn html_response(html: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(200)
        .header("Content-Type", "text/html; charset=utf-8")
        .header("Content-Security-Policy", PRINT_CSP)
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "no-store")
        .body(html.as_bytes().to_vec())
        .expect("static response headers")
}

fn image_response(mime: &str, bytes: &[u8]) -> Response<Vec<u8>> {
    Response::builder()
        .status(200)
        .header("Content-Type", mime)
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", "no-store")
        .body(bytes.to_vec())
        .expect("static response headers")
}

/// 打印通道应答：只服务当前令牌的正文与 `/img/<idx>`，其余一律 404。
pub fn serve(state: &PrintState, request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    if request.method().as_str() != "GET" {
        return plain(404, "not found");
    }
    let path = request
        .uri()
        .path()
        .trim_start_matches('/')
        .trim_end_matches('/');
    let mut segments = path.split('/');
    let token = segments.next().unwrap_or("");
    if token.is_empty() {
        return plain(404, "not found");
    }
    let rest = segments.next();
    let extra = segments.next();
    if segments.next().is_some() {
        return plain(404, "not found");
    }
    enum ServedPayload {
        Html(Arc<str>),
        Image(Arc<str>, Arc<[u8]>),
    }
    // 短锁克隆 Arc 句柄后立刻释放全局 PrintState 锁，避免持锁深拷贝 20 MiB 级图片载荷
    let payload = {
        let inner = state.lock();
        let Some(channel) = inner
            .channel
            .as_ref()
            .filter(|channel| channel.token == token)
        else {
            return plain(404, "not found");
        };
        match (rest, extra) {
            (None, None) => ServedPayload::Html(Arc::clone(&channel.html)),
            (Some("img"), Some(index)) => {
                let Ok(index) = index.parse::<usize>() else {
                    return plain(404, "not found");
                };
                match channel.images.get(index) {
                    Some(img) => {
                        ServedPayload::Image(Arc::clone(&img.mime), Arc::clone(&img.bytes))
                    }
                    None => return plain(404, "not found"),
                }
            }
            _ => return plain(404, "not found"),
        }
    };
    match payload {
        ServedPayload::Html(html) => html_response(&html),
        ServedPayload::Image(mime, bytes) => image_response(&mime, &bytes),
    }
}

/// 处理器注册入口：Tauri 自定义协议回调。
pub fn respond(app: &tauri::AppHandle, request: Request<Vec<u8>>) -> Response<Vec<u8>> {
    let state = app.state::<PrintState>();
    serve(&state, &request)
}

/// 输出路径裁决：设备路径、系统目录、盘符根与相对路径一律拒绝。返回裁决后的完整输出路径——父目录已按
/// 文件系统的实际语义解析（符号链接、`..` 都已落地）。调用方必须用它建临时文件和最终文件，不能再拿
/// 调用方给的原始字符串：否则「校验的目录」和「实际写入的目录」可能是两个地方。
pub fn allowed_output_path(path: &str) -> Result<PathBuf, &'static str> {
    const INVALID: &str = "EXPORT_PATH_INVALID";
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err(INVALID);
    }
    crate::paths::reject_device_path(trimmed).map_err(|_| INVALID)?;
    let candidate = Path::new(trimmed);
    if !candidate.is_absolute() {
        return Err(INVALID);
    }
    let Some(parent) = candidate.parent() else {
        return Err(INVALID);
    };
    if parent.as_os_str().is_empty() || !parent.is_dir() {
        return Err(INVALID);
    }
    let Some(name) = candidate.file_name() else {
        return Err(INVALID);
    };
    if name.to_string_lossy().trim().is_empty() {
        return Err(INVALID);
    }
    let dir = crate::paths::validate_document_dir(parent.to_string_lossy().as_ref())
        .map_err(|_| INVALID)?;
    let out = dir.join(name);
    // 拒绝符号链接 / 目录目标：防止已存在的软链把 atomic_write 穿透到受禁系统目录。
    if let Ok(meta) = std::fs::symlink_metadata(&out) {
        if meta.file_type().is_symlink() || meta.is_dir() {
            return Err(INVALID);
        }
        let real = std::fs::canonicalize(&out).map_err(|_| INVALID)?;
        let Some(real_parent) = real.parent() else {
            return Err(INVALID);
        };
        let validated_parent =
            crate::paths::validate_document_dir(real_parent.to_string_lossy().as_ref())
                .map_err(|_| INVALID)?;
        if validated_parent != dir {
            return Err(INVALID);
        }
    }
    Ok(out)
}

struct PrintGuard<'a> {
    app: &'a tauri::AppHandle,
    state: &'a PrintState,
    label: String,
    tmp: PathBuf,
}

impl Drop for PrintGuard<'_> {
    fn drop(&mut self) {
        if let Some(window) = self.app.get_webview_window(&self.label) {
            let _ = window.close();
        }
        // 窗口关闭是异步的：浏览器进程释放句柄前删除会共享冲突——不重试就会把文档的半成品 PDF
        // 留在用户的导出目录（超时 / 中止路径）。短暂重试，仍删不掉时如实告警。
        let mut leftover = true;
        for _ in 0..40 {
            match std::fs::remove_file(&self.tmp) {
                Ok(()) => {
                    leftover = false;
                    break;
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    leftover = false;
                    break;
                }
                Err(_) => std::thread::sleep(std::time::Duration::from_millis(25)),
            }
        }
        if leftover {
            log::warn!("[ZiEdit] 打印临时文件未能删除（可能仍被占用）");
        }
        self.state.clear();
    }
}

/// 主线程建窗闭包的取消信号：等待方放弃后置位，未建窗时不再建，已建则就地关闭。
struct BuildCancel(Arc<AtomicBool>);

impl BuildCancel {
    fn new() -> Self {
        Self(Arc::new(AtomicBool::new(false)))
    }

    fn flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.0)
    }
}

impl Drop for BuildCancel {
    fn drop(&mut self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

/// 离线渲染并打印为 PDF；返回写出的字节数。调用方负责确认输出路径。
pub fn print_to_pdf(
    app: &tauri::AppHandle,
    token: String,
    html: String,
    images: Vec<PrintImage>,
    output: &Path,
) -> Result<u64, String> {
    // 裁决后的输出路径：父目录已按文件系统的实际语义解析，临时文件与最终文件都建在它上面——
    // 校验的目录与实际写入的目录必须是同一个。
    let output = allowed_output_path(output.to_string_lossy().as_ref())
        .map_err(|_| "EXPORT_PATH_INVALID".to_string())?;
    let mut tmp_name = output
        .file_name()
        .ok_or_else(|| "EXPORT_PATH_INVALID".to_string())?
        .to_os_string();
    let state = app.state::<PrintState>();
    // 先占住忙锁，再创建本次导出专属的临时文件；失败由守卫或这里统一清锁。
    state.begin(token.clone(), html, images)?;

    tmp_name.push(".");
    tmp_name.push(&token);
    tmp_name.push(".tmp");
    let tmp = output.with_file_name(tmp_name);
    let label = format!("zprint-{token}");
    // 唯一临时文件由本次 create_new 创建；失败时不碰磁盘上同名旧文件。
    if let Err(error) = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
    {
        state.clear();
        return Err(format!("EXPORT_IO:{error}"));
    }
    let _guard = PrintGuard {
        app,
        state: &state,
        label: label.clone(),
        tmp: tmp.clone(),
    };

    let token_url = tauri::Url::parse(&format!("zprint://localhost/{token}"))
        .map_err(|error| format!("EXPORT_PRINT_UNAVAILABLE:{error}"))?;
    let token_url_text = token_url.to_string();
    let token_path = format!("/{token}");
    let started = Instant::now();

    let (loaded_tx, loaded_rx) = mpsc::channel::<()>();
    let navigation_url = token_url_text.clone();
    let navigation_path = token_path.clone();
    let page_url = token_url_text.clone();
    let page_path = token_path.clone();
    // WebView 必须在主线程创建：异步命令跑在运行时线程上，直接 build 会拿到 WebView2 的 0x8007139F（状态不对）
    let (window_tx, window_rx) = mpsc::channel::<Result<tauri::WebviewWindow, String>>();
    let build_app = app.clone();
    let build_label = label.clone();
    let build_url = token_url;
    let build_navigation_url = navigation_url;
    let build_navigation_path = navigation_path;
    let build_page_url = page_url;
    let build_page_path = page_path;
    let build_cancel = BuildCancel::new();
    let build_cancelled = build_cancel.flag();
    app.run_on_main_thread(move || {
        if build_cancelled.load(Ordering::SeqCst) {
            return;
        }
        let browser_args = crate::effective_webview2_browser_args();
        let result = tauri::WebviewWindowBuilder::new(
            &build_app,
            &build_label,
            tauri::WebviewUrl::CustomProtocol(build_url),
        )
        .title("ZiEdit Export")
        .additional_browser_args(&browser_args)
        .visible(false)
        .focused(false)
        .skip_taskbar(true)
        .decorations(false)
        .incognito(PRINT_WINDOW_INCOGNITO)
        // 三平台统一的禁脚本开关（wry 在 macOS 走未弃用的 WKWebpagePreferences.allowsContentJavaScript）
        .disable_javascript()
        .inner_size(794.0, 1123.0)
        .on_navigation(move |url| {
            let text = url.as_str();
            text == build_navigation_url
                || text == "about:blank"
                || (matches!(url.scheme(), "http" | "https")
                    && url.host_str() == Some("zprint.localhost")
                    && url.port().is_none()
                    && url.path() == build_navigation_path)
        })
        .on_new_window(|_url, _features| tauri::webview::NewWindowResponse::Deny)
        .on_page_load(move |_window, payload| {
            if payload.event() != tauri::webview::PageLoadEvent::Finished {
                return;
            }
            let text = payload.url().as_str();
            if text == build_page_url
                || (payload.url().scheme() == "http"
                    && payload.url().host_str() == Some("zprint.localhost")
                    && payload.url().path() == build_page_path)
            {
                let _ = loaded_tx.send(());
            }
        })
        .on_document_title_changed(|window, _title| {
            let _ = window.set_title("ZiEdit Export");
        })
        .build()
        .map_err(|error| format!("EXPORT_PRINT_UNAVAILABLE:{error}"));
        if build_cancelled.load(Ordering::SeqCst) {
            if let Ok(window) = result {
                let _ = window.close();
            }
            return;
        }
        if window_tx.send(result).is_err()
            && let Some(window) = build_app.get_webview_window(&build_label)
        {
            let _ = window.close();
        }
    })
    .map_err(|error| format!("EXPORT_PRINT_UNAVAILABLE:{error}"))?;
    let remaining = PRINT_TIMEOUT.saturating_sub(started.elapsed());
    let window = window_rx
        .recv_timeout(remaining)
        .map_err(|_| "EXPORT_TIMEOUT".to_string())??;

    let remaining = PRINT_TIMEOUT.saturating_sub(started.elapsed());
    if remaining.is_zero() || loaded_rx.recv_timeout(remaining).is_err() {
        return Err("EXPORT_TIMEOUT".into());
    }

    #[cfg(target_os = "windows")]
    {
        let (print_tx, print_rx) = mpsc::channel::<Result<(), String>>();
        let tmp_for_print = tmp.clone();
        window
            .with_webview(move |webview| {
                windows_print(&webview, &tmp_for_print, print_tx);
            })
            .map_err(|error| format!("EXPORT_PRINT_UNAVAILABLE:{error}"))?;
        let remaining = PRINT_TIMEOUT.saturating_sub(started.elapsed());
        if remaining.is_zero() {
            return Err("EXPORT_TIMEOUT".into());
        }
        match print_rx.recv_timeout(remaining) {
            Ok(Ok(())) => {}
            Ok(Err(error)) => return Err(error),
            Err(_) => return Err("EXPORT_TIMEOUT".into()),
        }
    }

    #[cfg(target_os = "macos")]
    {
        macos_print(&window, &tmp, started)?;
    }

    #[cfg(target_os = "linux")]
    {
        linux_print(&window, &tmp, started)?;
    }

    let bytes = std::fs::metadata(&tmp)
        .map_err(|error| format!("EXPORT_IO:{error}"))?
        .len();
    if bytes == 0 {
        return Err("EXPORT_IO:empty-pdf".into());
    }
    std::fs::rename(&tmp, &output).map_err(|error| format!("EXPORT_IO:{error}"))?;
    Ok(bytes)
}

#[cfg(target_os = "windows")]
fn windows_print(
    webview: &tauri::webview::PlatformWebview,
    tmp: &Path,
    sender: mpsc::Sender<Result<(), String>>,
) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_2, ICoreWebView2_7, ICoreWebView2Environment6,
        ICoreWebView2PrintToPdfCompletedHandler,
    };
    use webview2_com::PrintToPdfCompletedHandler;
    use windows_core::{Interface, PCWSTR};

    let path_wide: Vec<u16> = {
        use std::os::windows::ffi::OsStrExt;
        tmp.as_os_str().encode_wide().chain(Some(0)).collect()
    };

    // SAFETY: 调用方保证运行在 WebView2 主线程；所有接口指针由本次调用取得，不跨线程保存。
    let result = unsafe {
        (|| -> Result<(), String> {
            let controller = webview.controller();
            let core = controller
                .CoreWebView2()
                .map_err(|error| format!("EXPORT_IO:{error}"))?;
            // 再确认一次脚本关闭（窗口设置可能被运行时重置）。
            if let Ok(settings) = core.Settings() {
                let _ = settings.SetIsScriptEnabled(false);
            }
            let environment = core
                .cast::<ICoreWebView2_2>()
                .map_err(|error| format!("EXPORT_IO:{error}"))?
                .Environment()
                .map_err(|error| format!("EXPORT_IO:{error}"))?;
            let environment = environment
                .cast::<ICoreWebView2Environment6>()
                .map_err(|error| format!("EXPORT_PRINT_UNAVAILABLE:{error}"))?;
            let print_settings = environment
                .CreatePrintSettings()
                .map_err(|error| format!("EXPORT_PRINT_UNAVAILABLE:{error}"))?;
            print_settings
                .SetPageWidth(8.27)
                .and_then(|_| print_settings.SetPageHeight(11.69))
                .and_then(|_| print_settings.SetShouldPrintBackgrounds(true))
                .and_then(|_| print_settings.SetShouldPrintHeaderAndFooter(false))
                .and_then(|_| print_settings.SetShouldPrintSelectionOnly(false))
                .map_err(|error| format!("EXPORT_PRINT_UNAVAILABLE:{error}"))?;
            let core = core
                .cast::<ICoreWebView2_7>()
                .map_err(|error| format!("EXPORT_PRINT_UNAVAILABLE:{error}"))?;
            let sender_for_callback = sender.clone();
            let handler: ICoreWebView2PrintToPdfCompletedHandler =
                PrintToPdfCompletedHandler::create(Box::new(move |_status, success| {
                    let _ = sender_for_callback.send(if success {
                        Ok(())
                    } else {
                        Err("EXPORT_IO:print-failed".to_string())
                    });
                    Ok(())
                }));
            core.PrintToPdf(PCWSTR(path_wide.as_ptr()), &print_settings, &handler)
                .map_err(|error| format!("EXPORT_IO:{error}"))
        })()
    };
    if let Err(error) = result {
        let _ = sender.send(Err(error));
    }
}

/// macOS：用 AppKit 的 NSPrintOperation 把 WKWebView 排成 A4 PDF 直接写到临时路径（无面板、无脚本）。
/// 在 with_webview 的主线程回调里同步执行；写完由调用方原子改名到目标路径。
#[cfg(target_os = "macos")]
fn macos_print(window: &tauri::WebviewWindow, tmp: &Path, started: Instant) -> Result<(), String> {
    use objc2::runtime::AnyObject;
    use objc2_app_kit::{
        NSPrintInfo, NSPrintJobSavingURL, NSPrintSaveJob, NSPrintingPaginationMode,
    };
    use objc2_foundation::{NSCopying, NSSize, NSString, NSURL};
    use objc2_web_kit::WKWebView;

    // 闭包会跨线程送到主线程：只捕获纯文本路径，NSString（非 Send）在主线程回调里再建
    let path_text = tmp.to_string_lossy().into_owned();
    let (print_tx, print_rx) = mpsc::channel::<Result<(), String>>();
    window
        .with_webview(move |webview| {
            // SAFETY: 回调在 AppKit 主线程执行；inner() 给出本窗口的 WKWebView 指针，
            // 指针在回调期间始终有效。复制独立 NSPrintInfo 副本，避免污染全局 sharedPrintInfo，
            // 并调用 WKWebView 原生多页分页接口 printOperationWithPrintInfo: 输出完整多页 PDF。
            let path = NSString::from_str(&path_text);
            let printed = unsafe {
                let wk = &*(webview.inner() as *const WKWebView);
                let info = NSPrintInfo::sharedPrintInfo().copy();
                // A4（595.28 × 841.89 pt）；分页交给 WebKit 按纸张自动切分，不居中以免引入额外页边
                info.setPaperSize(NSSize::new(595.28, 841.89));
                info.setHorizontalPagination(NSPrintingPaginationMode::Automatic);
                info.setVerticalPagination(NSPrintingPaginationMode::Automatic);
                info.setHorizontallyCentered(false);
                info.setVerticallyCentered(false);
                info.setJobDisposition(NSPrintSaveJob);
                let url = NSURL::fileURLWithPath(&path);
                let url_obj = &*(url.as_ref() as *const NSURL as *const AnyObject);
                info.dictionary().insert(NSPrintJobSavingURL, url_obj);
                let operation = wk.printOperationWithPrintInfo(&info);
                operation.setShowsPrintPanel(false);
                operation.setShowsProgressPanel(false);
                operation.runOperation()
            };
            let _ = print_tx.send(if printed {
                Ok(())
            } else {
                Err("EXPORT_PRINT_UNAVAILABLE:macos-print-operation".to_string())
            });
        })
        .map_err(|error| format!("EXPORT_PRINT_UNAVAILABLE:{error}"))?;

    let remaining = PRINT_TIMEOUT.saturating_sub(started.elapsed());
    if remaining.is_zero() {
        return Err("EXPORT_TIMEOUT".into());
    }
    match print_rx.recv_timeout(remaining) {
        Ok(Ok(())) => Ok(()),
        Ok(Err(error)) => Err(error),
        Err(_) => Err("EXPORT_TIMEOUT".into()),
    }
}

/// 文件路径转打印 URI：交给标准库的同款 URL 类型，失败按打印不可用处理。
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn print_file_uri(path: &Path) -> Result<String, String> {
    tauri::Url::from_file_path(path)
        .map(|url| url.to_string())
        .map_err(|_| "EXPORT_PRINT_UNAVAILABLE".to_string())
}

/// 「打印到文件」虚拟打印机的名字随 locale 变化（由 GTK 自己翻译）。导出 PDF 必须选中这台打印机：
/// 名字取 GTK 翻译目录里当前 locale 下的同一串，不写死英文。
/// 配置 GTK PrintSettings 输出为 PDF 文件 URI（标准键 `output-uri`/`output-file-format`
/// 与 `gtk-output-uri`/`gtk-output-file-format`），完全摆脱对 `gtk30.mo` 语言包译文的依赖。
#[cfg(target_os = "linux")]
fn configure_linux_pdf_print_settings(settings: &gtk::PrintSettings, uri: &str) {
    settings.set("output-file-format", Some("pdf"));
    settings.set("output-uri", Some(uri));
    settings.set("gtk-output-file-format", Some("pdf"));
    settings.set("gtk-output-uri", Some(uri));
}

/// A4 纵向、四边页边距归零：版心只由打印页样式里的 `@page` 规则决定，各平台同一份。
#[cfg(target_os = "linux")]
fn a4_page_setup() -> gtk::PageSetup {
    let setup = gtk::PageSetup::new();
    setup.set_paper_size(&gtk::PaperSize::new(Some("iso_a4")));
    setup.set_orientation(gtk::PageOrientation::Portrait);
    setup.set_top_margin(0.0, gtk::Unit::Mm);
    setup.set_bottom_margin(0.0, gtk::Unit::Mm);
    setup.set_left_margin(0.0, gtk::Unit::Mm);
    setup.set_right_margin(0.0, gtk::Unit::Mm);
    setup
}

#[cfg(target_os = "linux")]
fn linux_print(window: &tauri::WebviewWindow, tmp: &Path, started: Instant) -> Result<(), String> {
    use webkit2gtk::PrintOperationExt;

    let uri = print_file_uri(tmp)?;
    let (print_tx, print_rx) = mpsc::channel::<Result<(), String>>();
    window
        .with_webview(move |webview| {
            use webkit2gtk::{SettingsExt, WebViewExt};
            let view = webview.inner();
            if let Some(settings) = view.settings() {
                settings.set_enable_javascript(false);
            }
            let operation = webkit2gtk::PrintOperation::new(&view);
            let settings = gtk::PrintSettings::new();
            configure_linux_pdf_print_settings(&settings, uri.as_str());
            operation.set_print_settings(&settings);
            operation.set_page_setup(&a4_page_setup());
            let finished_tx = print_tx.clone();
            operation.connect_finished(move |_| {
                let _ = finished_tx.send(Ok(()));
            });
            let failed_tx = print_tx.clone();
            operation.connect_failed(move |_, error| {
                let _ =
                    failed_tx.send(Err(format!("EXPORT_PRINT_UNAVAILABLE:{}", error.message())));
            });
            operation.print();
        })
        .map_err(|error| format!("EXPORT_PRINT_UNAVAILABLE:{error}"))?;

    let remaining = PRINT_TIMEOUT.saturating_sub(started.elapsed());
    if remaining.is_zero() {
        return Err("EXPORT_TIMEOUT".into());
    }
    match print_rx.recv_timeout(remaining) {
        Ok(Ok(())) => Ok(()),
        Ok(Err(error)) => Err(error),
        Err(_) => Err("EXPORT_TIMEOUT".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state_with(token: &str, html: &str, images: Vec<PrintImage>) -> PrintState {
        let state = PrintState::default();
        state
            .begin(token.to_string(), html.to_string(), images)
            .unwrap();
        state
    }

    fn request(uri: &str) -> Request<Vec<u8>> {
        Request::builder()
            .method("GET")
            .uri(uri)
            .body(Vec::new())
            .unwrap()
    }

    #[test]
    fn print_window_joins_app_context_only_on_linux() {
        assert_eq!(PRINT_WINDOW_INCOGNITO, !cfg!(target_os = "linux"));
    }

    #[test]
    fn serves_token_html_with_strict_csp() {
        let state = state_with("abc", "<html>x</html>", Vec::new());
        let response = serve(&state, &request("zprint://localhost/abc"));
        assert_eq!(response.status(), 200);
        assert_eq!(
            response.headers().get("Content-Type").unwrap(),
            "text/html; charset=utf-8"
        );
        let csp = response
            .headers()
            .get("Content-Security-Policy")
            .unwrap()
            .to_str()
            .unwrap();
        assert!(csp.contains("script-src 'none'"));
        assert!(csp.contains("default-src 'none'"));
        assert_eq!(response.body(), b"<html>x</html>");
    }

    #[test]
    fn serves_image_bytes_with_mime() {
        let images = vec![("0".to_string(), "image/png".to_string(), vec![1, 2, 3])];
        let state = state_with("abc", "<html/>", images);
        let response = serve(&state, &request("zprint://localhost/abc/img/0"));
        assert_eq!(response.status(), 200);
        assert_eq!(response.headers().get("Content-Type").unwrap(), "image/png");
        assert_eq!(response.headers().get("Cache-Control").unwrap(), "no-store");
        assert_eq!(response.body(), &vec![1, 2, 3]);
        let missing = serve(&state, &request("zprint://localhost/abc/img/9"));
        assert_eq!(missing.status(), 404);
    }

    #[test]
    fn unknown_paths_and_stale_tokens_are_404() {
        let state = state_with("abc", "<html/>", Vec::new());
        assert_eq!(
            serve(&state, &request("zprint://localhost/def")).status(),
            404
        );
        assert_eq!(
            serve(&state, &request("zprint://localhost/abc/other")).status(),
            404
        );
        assert_eq!(
            serve(&state, &request("zprint://localhost/abc/img/0/extra")).status(),
            404
        );
    }

    #[test]
    fn second_print_is_busy_until_cleared() {
        let state = PrintState::default();
        state
            .begin("a".into(), "<html/>".into(), Vec::new())
            .unwrap();
        assert_eq!(
            state
                .begin("b".into(), "<html/>".into(), Vec::new())
                .unwrap_err(),
            "EXPORT_BUSY"
        );
        state.clear_token();
        assert!(
            state
                .begin("b".into(), "<html/>".into(), Vec::new())
                .is_ok()
        );
    }

    #[test]
    fn token_is_not_served_after_clear() {
        let state = state_with("abc", "<html/>", Vec::new());
        assert_eq!(
            serve(&state, &request("zprint://localhost/abc")).status(),
            200
        );
        state.clear_token();
        assert_eq!(
            serve(&state, &request("zprint://localhost/abc")).status(),
            404
        );
        assert!(
            state
                .begin("new".into(), "<html/>".into(), Vec::new())
                .is_ok()
        );
    }

    #[test]
    fn rejects_invalid_output_paths() {
        assert!(allowed_output_path("relative.pdf").is_err());
        assert!(allowed_output_path("").is_err());
        #[cfg(windows)]
        {
            assert!(allowed_output_path(r"C:\").is_err());
            assert!(allowed_output_path(r"C:\Windows\System32\out.pdf").is_err());
            assert!(allowed_output_path(r"\\.\NUL").is_err());
            let temp = std::env::temp_dir().join("ziedit-output-check.pdf");
            // 返回的是裁决后的路径：父目录已解析成真实目录，文件名保持不变
            let resolved = allowed_output_path(temp.to_string_lossy().as_ref()).unwrap();
            assert_eq!(resolved.file_name(), temp.file_name());
            assert!(resolved.parent().is_some_and(|dir| dir.is_dir()));
        }
        #[cfg(target_os = "linux")]
        {
            assert!(allowed_output_path("/").is_err());
            assert!(allowed_output_path("/etc/out.pdf").is_err());
            // 临时目录放行：导出到 /tmp 下的文档是常规用法
            let temp = std::env::temp_dir().join("ziedit-output-check.pdf");
            assert!(allowed_output_path(temp.to_string_lossy().as_ref()).is_ok());
        }
        #[cfg(not(any(windows, target_os = "linux")))]
        {
            assert!(allowed_output_path("/").is_err());
            assert!(allowed_output_path("/etc/out.pdf").is_err());
            // 用户临时目录（/var/folders/…）按 paths 的目录策略放行（见 paths 的 macOS 用例），与 Linux 的 /tmp 同口径；
            // 系统前缀 /private/var 本身仍被拒绝
            let temp = std::env::temp_dir().join("ziedit-output-check.pdf");
            assert!(allowed_output_path(temp.to_string_lossy().as_ref()).is_ok());
            assert!(allowed_output_path("/private/var/out.pdf").is_err());
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "GTK 对象要求在主线程且已初始化 GTK：在图形会话里用 --ignored --test-threads=1 显式运行"]
    fn linux_pdf_export_targets_the_file_printer_on_borderless_a4() {
        gtk::init().expect("GTK init on the main thread of a graphical session");
        let settings = gtk::PrintSettings::new();
        configure_linux_pdf_print_settings(&settings, "file:///tmp/out.pdf");
        assert_eq!(settings.get("output-file-format").as_deref(), Some("pdf"));
        assert_eq!(
            settings.get("output-uri").as_deref(),
            Some("file:///tmp/out.pdf")
        );
        assert_eq!(
            settings.get("gtk-output-file-format").as_deref(),
            Some("pdf")
        );
        assert_eq!(
            settings.get("gtk-output-uri").as_deref(),
            Some("file:///tmp/out.pdf")
        );
        let setup = a4_page_setup();
        let paper = setup.paper_size();
        assert!(
            (paper.width(gtk::Unit::Mm) - 210.0).abs() < 0.01,
            "A4 宽 210mm"
        );
        assert!(
            (paper.height(gtk::Unit::Mm) - 297.0).abs() < 0.01,
            "A4 高 297mm"
        );
        assert_eq!(setup.orientation(), gtk::PageOrientation::Portrait);
        for margin in [
            setup.top_margin(gtk::Unit::Mm),
            setup.bottom_margin(gtk::Unit::Mm),
            setup.left_margin(gtk::Unit::Mm),
            setup.right_margin(gtk::Unit::Mm),
        ] {
            assert_eq!(margin, 0.0, "页边距归零，版心交给 @page");
        }
    }

    #[test]
    fn print_file_uri_uses_url_encoding() {
        let path = std::env::temp_dir().join("ziedit print ü.pdf");
        let uri = print_file_uri(&path).unwrap();
        let parsed = tauri::Url::parse(&uri).unwrap();
        assert_eq!(parsed.scheme(), "file");
        assert!(!uri.contains(' '));
        assert!(uri.ends_with("ziedit%20print%20%C3%BC.pdf"), "{uri}");
    }

    #[test]
    fn token_is_unique_and_hex() {
        let first = new_token();
        let second = new_token();
        assert_ne!(first, second);
        assert_eq!(first.len(), 64);
        assert!(first.bytes().all(|byte| byte.is_ascii_hexdigit()));
        assert!(super::super::is_hex_color("#A1B2C3"));
    }

    #[test]
    fn allowed_output_path_rejects_existing_directory_and_symlink() {
        let base = std::env::temp_dir().join(format!("ziedit-export-out-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let sub = base.join("dir_target");
        std::fs::create_dir_all(&sub).unwrap();
        // 指向已存在目录时必须拒绝
        assert!(allowed_output_path(sub.to_string_lossy().as_ref()).is_err());

        // 若当前进程有符号链接权限，验证指向常规文件的符号链接同样被拒绝
        let real = base.join("real.docx");
        std::fs::write(&real, b"ok").unwrap();
        let link = base.join("link.docx");
        let created = {
            #[cfg(windows)]
            {
                std::os::windows::fs::symlink_file(&real, &link).is_ok()
            }
            #[cfg(not(windows))]
            {
                std::os::unix::fs::symlink(&real, &link).is_ok()
            }
        };
        if created {
            assert!(allowed_output_path(link.to_string_lossy().as_ref()).is_err());
        }
        let _ = std::fs::remove_dir_all(&base);
    }
}
