// Learn more about Tauri commands at https://tauri.app/develop/calling-rust/
pub mod app_log;
mod cli_preload;
mod commands;
pub mod compare;
pub mod dir_watch;
pub mod encoding;
pub mod error;
pub mod export;
pub mod file_engine;
pub mod kind_detect;
pub mod ooxml;
pub mod paths;
mod search_ignore;
#[cfg(target_os = "linux")]
mod session_bus;
pub mod store;
pub mod vault;
mod webview_idle;
mod zasset;

use commands::text::TextRegistry;
use error::ZiEditError;
use tauri::{Emitter, Manager};

/// 同一数据目录的主窗和离线打印窗必须使用完全一致的参数。
pub(crate) const WEBVIEW2_BASE_BROWSER_ARGS: &str = "--disable-background-networking --disable-component-update --disable-domain-reliability --no-pings";

/// 解析受控门禁回环端口（仅允许 1024–65535，拒绝特权端口或非数字输入）。
pub(crate) fn parse_gate_loopback_port(raw: Option<&str>) -> Option<u16> {
    let port = raw?.trim().parse::<u16>().ok()?;
    (1024..=65535).contains(&port).then_some(port)
}

/// 主窗和离线打印窗共用的有效 WebView2 参数：仅当受控门禁环境变量 `ZIEDIT_GATE_CDP_PORT`
/// 指定有效端口时附加 `--remote-debugging-port=<port>`，绝不关闭正式包节流或遮挡调度。
pub(crate) fn effective_webview2_browser_args() -> String {
    let raw = std::env::var("ZIEDIT_GATE_CDP_PORT").ok();
    effective_webview2_browser_args_with(raw.as_deref())
}

fn effective_webview2_browser_args_with(cdp_port: Option<&str>) -> String {
    match parse_gate_loopback_port(cdp_port) {
        Some(port) => format!("{WEBVIEW2_BASE_BROWSER_ARGS} --remote-debugging-port={port}"),
        None => WEBVIEW2_BASE_BROWSER_ARGS.to_string(),
    }
}

fn allowed_navigation(url: &tauri::Url) -> bool {
    let fast_dev_port = std::env::var("ZIEDIT_GATE_FAST_DEV_PORT").ok();
    allowed_navigation_with(url, fast_dev_port.as_deref())
}

fn allowed_navigation_with(url: &tauri::Url, fast_dev_port: Option<&str>) -> bool {
    if url.as_str() == "about:blank" {
        return true;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    matches!(
        (url.scheme(), url.host_str(), url.port()),
        ("tauri", Some("localhost"), None) | ("http" | "https", Some("tauri.localhost"), None)
    ) || (cfg!(debug_assertions)
        && matches!(
            (url.scheme(), url.host_str(), url.port()),
            ("http", Some("localhost" | "127.0.0.1"), Some(1420))
        ))
        || parse_gate_loopback_port(fast_dev_port).is_some_and(|port| {
            matches!(
                (url.scheme(), url.host_str(), url.port()),
                ("http", Some("127.0.0.1"), Some(p)) if p == port
            )
        })
}

/// CLI 打开目标解析结果：`open` = 可打开的绝对路径（含原 `:line[:col]` 尾缀，前端解析行号）；
/// `missing` = 显式传入但不存在 / 受拒设备路径的**原始参数**（前端据此友好提示，不静默吞没）。
/// 启动命令行与单实例转发的 argv 共用。
#[derive(Debug, Default, PartialEq, Eq)]
pub struct CliResolution {
    pub open: Vec<String>,
    pub missing: Vec<String>,
}

/// 冷启动 CLI 暂存（拉取式握手）：open / missing 分列，各自一次性取走即清空——两表类型分离，
/// 不可能像单个 `Vec<String>` 那样串扰。首次拉取即标记前端就绪：就绪前单实例转发的参数同样
/// 入队（Tauri 对无监听的事件直接丢弃，启动窗口期的转发若走事件会永久丢失），就绪后才走事件。
#[derive(Default)]
pub struct CliPending {
    open: Vec<String>,
    missing: Vec<String>,
    ready: bool,
}
impl CliPending {
    pub fn take_open(&mut self) -> Vec<String> {
        self.ready = true;
        std::mem::take(&mut self.open)
    }
    pub fn take_missing(&mut self) -> Vec<String> {
        self.ready = true;
        std::mem::take(&mut self.missing)
    }
    /// 单实例转发入队；返回 false 表示前端已就绪，调用方应改发事件。
    pub fn queue_until_ready(&mut self, cli: &CliResolution) -> bool {
        if self.ready {
            return false;
        }
        self.open.extend(cli.open.iter().cloned());
        self.missing.extend(cli.missing.iter().cloned());
        true
    }
}
impl From<CliResolution> for CliPending {
    fn from(res: CliResolution) -> Self {
        CliPending {
            open: res.open,
            missing: res.missing,
            ready: false,
        }
    }
}

/// `path[:line[:col]]` 拆分：尾缀为 1–2 个非空纯数字段；Windows 盘符冒号（`C:\foo.rs:42`）
/// 不在尾部，不受影响。返回 (路径部分, 原样尾缀含冒号)。
pub(crate) fn split_line_suffix(arg: &str) -> (&str, Option<&str>) {
    let mut path = arg;
    let mut suffix_len = 0usize;
    for _ in 0..2 {
        match path.rsplit_once(':') {
            Some((head, tail)) if !tail.is_empty() && tail.bytes().all(|b| b.is_ascii_digit()) => {
                path = head;
                suffix_len += tail.len() + 1;
            }
            _ => break,
        }
    }
    let suffix = (suffix_len > 0).then(|| &arg[arg.len() - suffix_len..]);
    (path, suffix)
}

/// 解析命令行参数为打开目标（纯函数，单测覆盖）。跳过 `-` 开关与无路径部分的参数；
/// 相对路径基于 `base_cwd` 拼接并词法规范化为绝对路径；规范化后存在（文件或目录）且通过
/// `reject_device_path` → `open`（绝对路径 + 原尾缀），否则 → `missing`（原始参数）。
/// 调用方负责 skip(1) 剔除可执行文件名。
pub fn resolve_cli_args<I: IntoIterator<Item = String>>(
    args: I,
    base_cwd: &std::path::Path,
) -> CliResolution {
    resolve_cli_args_with(args, base_cwd, &|path| path.exists())
}

/// 进程参数 → 可无损转成 String 的部分 + 其余参数（有损渲染）。`env::args()` 迭代到非 UTF-8
/// 参数会 panic（Unix 上遗留编码的文件名即可触发），故冷启动走 `args_os` + 显式转换；
/// 转不了的参数按「无法打开」归入 missing 交前端提示，启动流程不中止。
fn split_cli_args(
    args: impl IntoIterator<Item = std::ffi::OsString>,
) -> (Vec<String>, Vec<String>) {
    args.into_iter().fold(
        (Vec::new(), Vec::new()),
        |(mut ok, mut bad), arg| match arg.into_string() {
            Ok(text) => {
                ok.push(text);
                (ok, bad)
            }
            Err(raw) => {
                bad.push(raw.to_string_lossy().into_owned());
                (ok, bad)
            }
        },
    )
}

/// 同上，存在性判定可注入：类 Unix 上 `notes:12` 可以就是文件名，单测借此在 Windows 上也能演练那条回退。
/// 拆掉行号尾缀后的路径找不到、而整串本身存在时，按整串原样打开——不报缺失，也不拆行号。
fn resolve_cli_args_with<I: IntoIterator<Item = String>>(
    args: I,
    base_cwd: &std::path::Path,
    exists: &dyn Fn(&std::path::Path) -> bool,
) -> CliResolution {
    let mut out = CliResolution::default();
    for arg in args {
        if arg.starts_with('-') {
            continue;
        }
        let (path_part, suffix) = split_line_suffix(&arg);
        if path_part.is_empty() {
            continue;
        }
        let absolute = |part: &str| {
            crate::paths::lexical_normalize(&if std::path::Path::new(part).is_absolute() {
                std::path::PathBuf::from(part)
            } else {
                base_cwd.join(part)
            })
        };
        let openable = |abs: &std::path::Path| {
            exists(abs) && crate::paths::reject_device_path(&abs.to_string_lossy()).is_ok()
        };
        let abs = absolute(path_part);
        if openable(&abs) {
            let mut target = abs.to_string_lossy().into_owned();
            if let Some(suffix) = suffix {
                target.push_str(suffix);
            }
            out.open.push(target);
            continue;
        }
        if suffix.is_some() {
            let whole = absolute(&arg);
            if openable(&whole) {
                out.open.push(whole.to_string_lossy().into_owned());
                continue;
            }
        }
        out.missing.push(arg);
    }
    out
}

/// 相对路径的解析基准：冷启动传当前进程 cwd；单实例回调传第二个进程的 cwd，
/// 为空 / 相对（不可信）时退回当前进程 cwd。
fn cli_base_cwd(cwd: Option<&str>) -> std::path::PathBuf {
    match cwd.map(std::path::Path::new) {
        Some(p) if p.is_absolute() => p.to_path_buf(),
        _ => std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from(".")),
    }
}

/// 用系统默认程序打开：任意用户路径走前端插件
/// open-path 必被 capability scope 拒（只放行 $RESOURCE 随包声明），三入口均不可用；
/// Rust 侧直调，权限面保持收紧（前端不经手 open-path 权限）。
#[tauri::command]
async fn open_with_default(path: String) -> Result<(), ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        let canon = paths::resolve_viewer_path(&path)?;
        tauri_plugin_opener::open_path(canon, None::<&str>)
            .map_err(|e| ZiEditError::Msg(format!("open with default: {e}")))
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 冷启动 CLI 文件拉取：前端监听就绪后取走 pending（一次性，取后清空）。
/// 旧调用者仍取绝对路径。新调用者可在首次交接时一并取走已经预读完成的小文档。
#[tauri::command]
async fn cli_take_pending(app: tauri::AppHandle, preview: Option<bool>) -> cli_preload::CliFiles {
    use cli_preload::CliFiles;
    let files = app
        .state::<std::sync::Mutex<CliPending>>()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take_open();
    if preview == Some(true)
        && let Some(document) = cli_preload::preview(&app, &files).await
    {
        return CliFiles::Markdown(Box::new(document));
    }
    CliFiles::Paths(files)
}

/// 冷启动 CLI 显式传入但无法打开的参数（一次性，取后清空）：原始参数原样，前端据此提示。
#[tauri::command]
fn cli_take_missing(pending: tauri::State<'_, std::sync::Mutex<CliPending>>) -> Vec<String> {
    pending
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take_missing()
}

fn reject_unc_for_reveal(path: &str) -> Result<(), ZiEditError> {
    paths::reject_device_path(path)?;
    let trimmed = path.trim();
    let is_unc = |s: &str| {
        s.get(..8)
            .is_some_and(|head| head.eq_ignore_ascii_case(r"\\?\UNC\"))
            || ((!s.starts_with(r"\\?\") && !s.starts_with(r"\\.\"))
                && (s.starts_with(r"\\") || s.starts_with("//")))
    };
    if is_unc(trimmed) {
        return Err(ZiEditError::coded(
            "SYSTEM_PATH_FORBIDDEN",
            "Network UNC paths cannot be revealed in system file manager",
        ));
    }
    if let Ok(canon) = std::fs::canonicalize(trimmed) {
        let lossy = canon.to_string_lossy();
        if is_unc(&lossy) {
            return Err(ZiEditError::coded(
                "SYSTEM_PATH_FORBIDDEN",
                "Network UNC symlink targets cannot be revealed in system file manager",
            ));
        }
    }
    Ok(())
}

/// 在系统文件管理器中显示（「定位」，reveal 与 open 同理由走 Rust 侧直调；拒绝外部 UNC 防凭据泄露）
#[tauri::command]
async fn reveal_in_dir(path: String) -> Result<(), ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        reject_unc_for_reveal(&path)?;
        tauri_plugin_opener::reveal_item_in_dir(&path)
            .map_err(|e| ZiEditError::Msg(format!("reveal in dir: {e}")))
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 托盘「显示主窗」：show + unminimize + set_focus（菜单项与左键单击共用）
/// Windows 前台锁定：既有实例处于后台时，直接 SetForegroundWindow 可能被系统拒绝
/// （外部「打开方式」经单实例转发时尤为明显）。附加到当前前台线程的输入队列后
/// 再恢复/置前台，是 Win32 标准做法；只复用既有 windows-sys，不新增 crate。
#[cfg(target_os = "windows")]
fn force_foreground(w: &tauri::WebviewWindow) {
    use windows_sys::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        BringWindowToTop, GetForegroundWindow, GetWindowThreadProcessId, SW_RESTORE,
        SetForegroundWindow, ShowWindow,
    };
    let Ok(hwnd) = w.hwnd() else { return };
    unsafe {
        // Tauri 在 Windows 返回 windows crate 的 HWND（透明包装），取指针转成 windows-sys 类型
        let hwnd = hwnd.0 as windows_sys::Win32::Foundation::HWND;
        let foreground = GetForegroundWindow();
        let current = GetCurrentThreadId();
        let target = GetWindowThreadProcessId(foreground, std::ptr::null_mut());
        let attached = target != 0 && target != current;
        if attached {
            AttachThreadInput(current, target, 1);
        }
        ShowWindow(hwnd, SW_RESTORE);
        BringWindowToTop(hwnd);
        SetForegroundWindow(hwnd);
        if attached {
            AttachThreadInput(current, target, 0);
        }
    }
}

fn show_main(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let restoring = matches!(w.is_visible(), Ok(false)) || matches!(w.is_minimized(), Ok(true));
        #[cfg(windows)]
        webview_idle::update(&w, webview_idle::Event::Show);
        show_window(&w);
        let _ = w.unminimize();
        // 还原宿主窗口未必改变页面自身的焦点或可见性，显式通知活动文档补检。
        if restoring && let Err(error) = w.emit("ziedit://window-restored", ()) {
            log::warn!("window restore notification failed: {error}");
        }
        #[cfg(target_os = "windows")]
        force_foreground(&w);
        #[cfg(not(target_os = "windows"))]
        let _ = w.set_focus();
    }
}

/// 系统托盘（ADR 015）：常驻「显示 ZiEdit / 退出」两项菜单，左键单击显示主窗；
/// 图标复用 `default_window_icon()`（自研源图产物，零新资产）；菜单文案按 settings.language。
/// **「退出」只 `emit("ziedit://tray-quit")` 交前端**——与点 × 走同一退出判决
/// （脏文件清单 / 快照清理 / destroy 全在前端收口，Rust 侧绝不直接 exit，防第二判决点）。
fn tray_menu(app: &tauri::AppHandle, zh: bool) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, MenuItem};
    let show_i = MenuItem::with_id(
        app,
        "show",
        if zh { "显示 ZiEdit" } else { "Show ZiEdit" },
        true,
        None::<&str>,
    )?;
    let quit_i = MenuItem::with_id(
        app,
        "quit",
        if zh { "退出" } else { "Quit" },
        true,
        None::<&str>,
    )?;
    Menu::with_items(app, &[&show_i, &quit_i])
}

fn tray_language_is_zh(app: &tauri::AppHandle) -> bool {
    commands::misc::settings_snapshot(app.clone())
        .get("language")
        .and_then(|v| v.as_str())
        .is_some_and(|s| s.starts_with("zh"))
}

/// 托盘可用性：只有启动时托盘真的建成了才置位。Linux 遇到没有托盘宿主的会话（无 StatusNotifierWatcher、
/// 无头环境）时创建失败，应用照常无托盘运行；前端据此把「最小化到托盘」从关闭行为里收掉。
#[derive(Default)]
struct TrayState(std::sync::atomic::AtomicBool);

#[tauri::command]
fn tray_available(app: tauri::AppHandle, state: tauri::State<'_, TrayState>) -> bool {
    state.0.load(std::sync::atomic::Ordering::Relaxed) && app.tray_by_id("main").is_some()
}

/// 托盘图标建成不等于桌面上真的有地方显示它。Linux 的托盘图标库在没有宿主的会话里照样创建成功，
/// 窗口一旦藏起来就再没有入口找回，成了退不掉的后台进程。所以 Linux 上还要求会话总线里存在
/// StatusNotifierWatcher（常见实现用 KDE 的命名，少数用 freedesktop 的备用名）；其它平台的托盘由系统直接承载。
#[cfg(target_os = "linux")]
fn tray_host_available() -> bool {
    use zbus::blocking::fdo::DBusProxy;
    const WATCHERS: [&str; 2] = [
        "org.kde.StatusNotifierWatcher",
        "org.freedesktop.StatusNotifierWatcher",
    ];
    let Ok(conn) = zbus::blocking::Connection::session() else {
        return false;
    };
    let Ok(bus) = DBusProxy::new(&conn) else {
        return false;
    };
    for name in WATCHERS {
        let Ok(name) = zbus::names::BusName::try_from(name) else {
            continue;
        };
        if bus.name_has_owner(name).unwrap_or(false) {
            return true;
        }
    }
    false
}

#[cfg(not(target_os = "linux"))]
fn tray_host_available() -> bool {
    true
}

/// 只救援从未成功显示过的主窗，避免把用户主动收进托盘的窗口再次弹出。
const STARTUP_REVEAL_FALLBACK_MS: u64 = 5_000;

#[derive(Default)]
struct StartupShown(std::sync::atomic::AtomicBool);

fn show_window(w: &tauri::WebviewWindow) {
    match w.show() {
        Ok(()) => w
            .state::<StartupShown>()
            .0
            .store(true, std::sync::atomic::Ordering::Relaxed),
        Err(error) => log::warn!("main window show failed: {error}"),
    }
}

/// 主窗隐藏期间的 WebView 底色：取已保存皮肤的外壳色（`styles.css` 各皮肤块的 `--chrome`），
/// 首帧与随后画出的窗口边框同一观感、不闪色差。六套皮肤的外壳色各不相同，逐套精确匹配；
/// 读不到设置文件或未知皮肤名按简洁白。
fn startup_background(app: &tauri::AppHandle) -> tauri::webview::Color {
    let settings = commands::misc::settings_snapshot(app.clone());
    let theme = settings
        .get("theme")
        .and_then(|v| v.as_str())
        .unwrap_or("paper");
    match theme {
        // 各三元组由对应皮肤块的 --chrome 按 OKLCH → sRGB 换算后取整得到
        "warm" => tauri::webview::Color(231, 240, 246, 255),
        "classic" => tauri::webview::Color(241, 235, 223, 255),
        "graphite" => tauri::webview::Color(25, 27, 30, 255),
        "black" => tauri::webview::Color(25, 25, 27, 255),
        "pine" => tauri::webview::Color(38, 34, 32, 255),
        _ => tauri::webview::Color(250, 250, 249, 255),
    }
}

/// 工作台首屏可画后由前端调用：显示主窗并给焦点。主窗以隐藏状态创建（见 setup 里的构建处），
/// 这是正常启动里唯一的显示入口。
#[tauri::command]
fn window_ready(app: tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        show_window(&w);
        let _ = w.set_focus();
    }
}

#[tauri::command]
fn tray_set_language(app: tauri::AppHandle, language: String) -> Result<(), ZiEditError> {
    let menu = tray_menu(&app, language.starts_with("zh"))
        .map_err(|e| ZiEditError::Msg(format!("tray menu: {e}")))?;
    if let Some(tray) = app.tray_by_id("main") {
        tray.set_menu(Some(menu))
            .map_err(|e| ZiEditError::Msg(format!("tray menu update: {e}")))?;
    }
    Ok(())
}

fn build_tray(app: &tauri::AppHandle) -> tauri::Result<()> {
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
    let menu = tray_menu(app, tray_language_is_zh(app))?;
    let mut builder = TrayIconBuilder::with_id("main")
        .tooltip("ZiEdit")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => show_main(app),
            "quit" => {
                // 单一判决：交前端走与点 × 完全相同的退出流
                if let Err(e) = app.emit("ziedit://tray-quit", ()) {
                    log::warn!("[ZiEdit] tray-quit emit 失败: {e}");
                }
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

/// WebView2 宿主收紧：在 WebView2 自己的设置接口上关闭浏览器行为，与前端的全局事件守卫互为兜底。
/// 分版本接口（Settings3–6）按运行时能否转型逐项生效：机器上的 WebView2 运行时缺少高版本接口时安全跳过，
/// 不影响启动。开发者工具只在调试构建里保留；隔离门禁构建经远程调试端口驱动，不依赖这一项。
#[cfg(target_os = "windows")]
fn harden_webview2_settings(webview: &tauri::webview::PlatformWebview) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Settings3, ICoreWebView2Settings4, ICoreWebView2Settings5,
        ICoreWebView2Settings6,
    };
    use windows_core::Interface;

    // 立即调用的闭包给 `?` 一个返回 Result 的作用域；任一步失败即停，已生效的设置保留，其余记一条告警。
    let applied = (|| -> windows_core::Result<()> {
        // SAFETY: 这里的 COM 调用都作用于本次调用取到的有效接口指针（WebView2 已随主窗口创建完成），
        // 不跨线程传递引用；分版本接口转型失败只说明运行时没有该版本接口，跳过即可。
        unsafe {
            let core = webview.controller().CoreWebView2()?.Settings()?;
            core.SetAreDefaultContextMenusEnabled(false)?;
            core.SetIsStatusBarEnabled(false)?;
            core.SetIsZoomControlEnabled(false)?;
            core.SetIsBuiltInErrorPageEnabled(false)?;
            core.SetAreHostObjectsAllowed(false)?;
            core.SetAreDevToolsEnabled(cfg!(debug_assertions))?;
            if let Ok(settings) = core.cast::<ICoreWebView2Settings3>() {
                settings.SetAreBrowserAcceleratorKeysEnabled(false)?;
            }
            if let Ok(settings) = core.cast::<ICoreWebView2Settings4>() {
                settings.SetIsPasswordAutosaveEnabled(false)?;
                settings.SetIsGeneralAutofillEnabled(false)?;
            }
            if let Ok(settings) = core.cast::<ICoreWebView2Settings5>() {
                settings.SetIsPinchZoomEnabled(false)?;
            }
            if let Ok(settings) = core.cast::<ICoreWebView2Settings6>() {
                settings.SetIsSwipeNavigationEnabled(false)?;
            }
            Ok(())
        }
    })();
    if let Err(error) = applied {
        log::warn!("[ZiEdit] WebView2 宿主设置未能全部应用: {error}");
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 门禁并发运行主机保护：仅当显式声明 ZIEDIT_GATE_BELOW_NORMAL=1 时将本进程降至低于正常优先级。
    #[cfg(windows)]
    if std::env::var("ZIEDIT_GATE_BELOW_NORMAL").ok().as_deref() == Some("1") {
        unsafe {
            use windows_sys::Win32::System::Threading::{
                BELOW_NORMAL_PRIORITY_CLASS, GetCurrentProcess, SetPriorityClass,
            };
            let _ = SetPriorityClass(GetCurrentProcess(), BELOW_NORMAL_PRIORITY_CLASS);
        }
    }
    // Linux 的 GTK 初始化会同步访问会话总线，总线不应答时整个启动停住：先限时探测，不行就降级为无总线。
    #[cfg(target_os = "linux")]
    session_bus::guard_startup();
    tauri::Builder::default()
        // 异步协议：回调只把请求转交 zasset 的后台有界读盘池（同步注册会在界面线程上串行执行
        // 每个请求的阻塞读盘，第一个大文件读取会占住后续全部资源请求）。窗口销毁后 responder
        // 发送失败由 tauri 内部吞掉，不会 panic。
        .register_asynchronous_uri_scheme_protocol("zasset", |_context, request, responder| {
            zasset::schedule(request, move |response| responder.respond(response))
        })
        .register_uri_scheme_protocol("zprint", |context, request| {
            export::pdf::respond(context.app_handle(), request)
        })
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(TextRegistry::default())
        .manage(commands::text::TextJobRegistry::default())
        .manage(commands::search::SearchPageRegistry::default())
        .manage(commands::search::BatchReplaceRegistry::default())
        .manage(commands::export::ExportReviewRegistry::default())
        .manage(cli_preload::CliPreloadCache::default())
        .manage(commands::csv::CsvRegistry::default())
        .manage(commands::csv::CsvProjectionRegistry::default())
        .manage(commands::misc::HistoryRegistry::default())
        .manage(commands::ooxml::OoxmlRegistry::default())
        .manage(compare::snapshot::SnapshotRegistry::default())
        .manage(dir_watch::DirWatchState::default())
        .manage(export::pdf::PrintState::default())
        .manage(TrayState::default())
        .manage(StartupShown::default())
        .invoke_handler(tauri::generate_handler![
            commands::read_dir,
            commands::watch_dirs,
            commands::open_file,
            commands::content_binary,
            commands::file_stat,
            commands::default_image_dir,
            commands::clipboard_read_image,
            commands::clipboard_write_image,
            commands::file_create,
            commands::dir_create,
            commands::file_rename,
            commands::paths_rename_records,
            commands::session_load,
            commands::session_save,
            commands::recent_list,
            commands::recent_add,
            commands::recent_remove,
            commands::recent_clear,
            commands::favorites_list,
            commands::favorites_toggle,
            commands::favorites_group_add,
            commands::favorites_group_remove,
            commands::favorites_move,
            zasset::zasset_allow,
            zasset::zasset_reset,
            open_with_default,
            reveal_in_dir,
            cli_take_pending,
            cli_take_missing,
            commands::text::text_open,
            commands::text::text_lines,
            commands::text::text_line_segment,
            commands::text::text_find,
            commands::text::text_job_start,
            commands::text::text_job_cancel,
            commands::text::text_job_result,
            commands::text::text_refresh,
            commands::text::text_close,
            commands::misc::text_read_all,
            commands::misc::text_target_version,
            commands::misc::text_save,
            commands::misc::format_json,
            commands::misc::format_xml,
            commands::misc::json_minify,
            commands::misc::json_extract_path,
            commands::misc::xml_validate,
            commands::misc::text_extract_patterns,
            commands::misc::checksum,
            commands::misc::delete_to_trash,
            commands::search::find_in_files,
            commands::search::find_cancel,
            commands::search::search_open,
            commands::search::search_next,
            commands::search::search_cancel,
            commands::search::replace_preview,
            commands::search::replace_apply,
            commands::search::change_list,
            commands::search::change_report,
            commands::search::change_revert,
            commands::misc::backup_dir,
            commands::misc::backup_stats,
            commands::misc::backup_clear_all,
            commands::misc::backup_ensure_dir,
            commands::misc::backup_list_for_file,
            commands::misc::backup_read_snapshot,
            commands::misc::history_prepare,
            commands::misc::history_apply,
            commands::misc::protection_list,
            commands::misc::protection_read,
            commands::misc::protection_export,
            commands::misc::protection_cleanup,
            commands::misc::change_resolve,
            commands::misc::validate_user_dir,
            commands::misc::log_stats,
            commands::misc::log_clear,
            commands::misc::log_open_dir,
            commands::misc::log_startup_failure,
            commands::misc::font_read,
            commands::csv::csv_records,
            commands::csv::csv_find,
            commands::csv::csv_materialize,
            commands::csv::csv_project,
            commands::csv::csv_project_page,
            commands::csv::csv_export_view,
            commands::csv::csv_save_patch,
            commands::csv::csv_close,
            commands::ooxml::docx_open,
            commands::ooxml::docx_lines,
            commands::ooxml::legacy_outline,
            commands::ooxml::pdf_open,
            commands::ooxml::pdf_lines,
            commands::ooxml::xlsx_open,
            commands::ooxml::xlsx_records,
            commands::csv::xlsx_find,
            commands::ooxml::pptx_slides,
            commands::ooxml::pptx_media,
            commands::ooxml::ooxml_close,
            commands::misc::settings_load,
            commands::misc::settings_save,
            tray_set_language,
            window_ready,
            webview_idle::webview_set_idle_busy,
            tray_available,
            commands::compare::compare_open,
            commands::compare::compare_detail,
            commands::compare::compare_search,
            commands::compare::compare_snapshot_open,
            commands::compare::compare_snapshot_detail,
            commands::compare::compare_snapshot_lines,
            commands::compare::compare_snapshot_close,
            commands::compare::office_lines,
            commands::compare::normalize_save,
            commands::compare::normalize_preview,
            commands::compare::encode_convert_save,
            commands::compare::xlsx_diff,
            commands::compare::docx_revision_report,
            commands::recovery::recovery_snapshot,
            commands::recovery::recovery_list,
            commands::recovery::recovery_read,
            commands::recovery::recovery_discard,
            commands::recovery::recovery_clear,
            commands::recovery::recovery_stats,
            commands::recovery::recovery_clear_all,
            // 图床网络例外（ADR 016 Rev.2）：仅此三条出网命令 + 后端凭据管理
            commands::s3::s3_credentials_save,
            commands::s3::s3_credentials_status,
            commands::s3::s3_credentials_clear,
            commands::s3::s3_test_connection,
            commands::s3::s3_put_object,
            commands::s3::s3_get_image,
            commands::misc::image_write,
            commands::misc::image_probe,
            commands::misc::inspect_assets,
            commands::export::export_markdown_docx,
            commands::export::export_markdown_pdf,
            commands::export::export_markdown_html,
            commands::export::export_review,
            commands::export::export_preview,
            commands::export::export_commit,
            commands::export::export_cancel,
        ])
        .manage(std::sync::Mutex::new(CliPending::default()))
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            // 外部「打开方式」/文件关联/再次启动：先恢复并聚焦已有主窗（含最小化/托盘隐藏态），
            // 与托盘「显示主窗」共用同一 show + unminimize + set_focus 路径。
            show_main(app);
            // 单实例转发：第二个实例把参数转发给既有实例后退出。
            // argv 含 argv[0]=自身 exe 路径且必然存在 → 过筛被当
            // 文件转发，运行实例会把 ziedit.exe 自身当文件打开（真机实测）。与冷启动路径对齐 skip(1)。
            // 相对路径以**发起端**进程的 cwd 为基准绝对化（本进程 cwd 与发起端无关，不能忽略 cwd）。
            let cli = resolve_cli_args(argv.into_iter().skip(1), &cli_base_cwd(Some(&cwd)));
            // 前端监听尚未就绪（启动窗口期）：入队等前端拉取，避免对未注册监听 emit 被直接丢弃
            let queued = app
                .state::<std::sync::Mutex<CliPending>>()
                .lock()
                .map(|mut pending| pending.queue_until_ready(&cli))
                .unwrap_or(false);
            if queued {
                return;
            }
            if !cli.open.is_empty() {
                let _ = app.emit("cli-open", cli.open);
            }
            if !cli.missing.is_empty() {
                let _ = app.emit("cli-open-missing", cli.missing);
            }
        }))
        .setup(|app| {
            if let Ok((dir, _)) = commands::misc::effective_log_dir(app.handle()) {
                app_log::init(dir, app.package_info().name.clone());
            }
            log::info!("ZiEdit {} starting", env!("CARGO_PKG_VERSION"));
            // 主窗口编程创建：零网络红线最后防线——on_navigation 钩子只能
            // 在 webview 构建期挂上（Builder 无此 API），故自 tauri.conf.json 迁出窗口配置。
            // 只允许应用自身地址（tauri:// 与本地 dev 服务器），任何离开的导航一律拒绝
            //（外链经 opener 交系统浏览器；渲染区点击另有拦截，此处兜住 window.open 等残余路径）
            let window_title = std::env::var("ZIEDIT_GATE_WINDOW_TITLE")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "ZiEdit".to_string());
            let browser_args = effective_webview2_browser_args();
            let wb = tauri::WebviewWindowBuilder::new(
                app,
                "main",
                tauri::WebviewUrl::App("index.html".into()),
            )
            .title(&window_title)
            .inner_size(1280.0, 832.0)
            .min_inner_size(960.0, 600.0)
            .decorations(false)
            .center()
            // 窗口以隐藏状态创建，等工作台首屏可画后由前端经 window_ready 交回显示（兜底见下方 build 之后）。
            // WebView 从创建到页面出第一帧之间只能画自己的底色，这段空白对使用者就是「启动先白屏一下」；
            // 隐藏期间原生底色按已保存皮肤的明暗取值，显示那一帧不会先闪白。
            .visible(false)
            .background_color(startup_background(app.handle()))
            // 桌面软件的宿主收紧（各平台都生效的那一部分）：不弹自动填充、不接管缩放热键与捏合缩放
            //（字号走应用内的缩放）、不加载浏览器扩展。
            .additional_browser_args(&browser_args)
            .general_autofill_enabled(false)
            .zoom_hotkeys_enabled(false)
            .browser_extensions_enabled(false)
            .on_navigation(|url| {
                let allowed = allowed_navigation(url);
                if !allowed {
                    // URL 的路径、参数和片段可能携带凭据，不写入日志。
                    log::warn!("[ZiEdit] blocked external navigation");
                }
                allowed
            })
            // on_navigation 只管本 webview 的导航：window.open 与修饰键点击（Ctrl / Shift / 中键）走的是
            // 「新窗口请求」，没有处理器时 WebView2 会按默认行为弹出新的 WebView 窗口直接加载外站，
            // 绕过外链交系统浏览器与上面的宿主收紧。应用没有需要弹新窗口的路径，一律拒绝。
            .on_new_window(|_url, _features| tauri::webview::NewWindowResponse::Deny);
            // ADR 014 开发态隔离：debug 构建的 WebView 数据目录（localStorage/Cookie/缓存）
            // 指到 exe 旁的 webview-dev\，dev 调试的界面状态（如欢迎页一次性标记）不落进安装版
            #[cfg(debug_assertions)]
            let wb = wb.data_directory(
                std::env::current_exe()
                    .ok()
                    .and_then(|p| p.parent().map(|d| d.join("webview-dev")))
                    .unwrap_or_else(|| std::env::temp_dir().join("ZiEdit-webview-dev")),
            );
            // 显示兜底：前端在首屏可画后调用 window_ready；若启动脚本在到达那一步之前异常退出，窗口会
            // 一直隐藏、进程却留在后台。到点仍未显示就直接显示，保证任何启动失败都看得到界面。
            {
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(
                        STARTUP_REVEAL_FALLBACK_MS,
                    ));
                    let app = handle.clone();
                    let _ = handle.run_on_main_thread(move || {
                        if !app
                            .state::<StartupShown>()
                            .0
                            .load(std::sync::atomic::Ordering::Relaxed)
                            && let Some(w) = app.get_webview_window("main")
                            && matches!(w.is_visible(), Ok(false))
                        {
                            show_window(&w);
                        }
                    });
                });
            }
            // 命令行打开：ZiEdit <file...>，支持 `path:line[:col]` 尾缀（前端解析行号）。
            // 相对路径以当前进程 cwd 为基准绝对化；不存在 / 受拒设备路径的参数进 missing（前端提示）。
            // 不能在 setup 内即 emit——webview 页面 JS 未执行、前端监听
            // 未注册，Tauri 事件对未注册监听直接丢弃，冷启动文件静默丢失（真机实测；
            // 单实例二次转发路径因前端已就绪而正常）。故采用**拉取式握手**：暂存 pending，前端
            // onCliOpen 注册完成后 invoke cli_take_pending 拉取（首次拉取即标记就绪）；单实例转发在就绪前同样入队。
            let (args, unparsable) = split_cli_args(std::env::args_os().skip(1));
            let mut cli = resolve_cli_args(args, &cli_base_cwd(None));
            cli.missing.extend(unparsable);
            log::debug!(
                "[ZiEdit] cli cold-start open={} missing={}",
                cli.open.len(),
                cli.missing.len()
            );
            app.state::<cli_preload::CliPreloadCache>()
                .start(cli.open.clone());
            if !cli.open.is_empty() || !cli.missing.is_empty() {
                *app.state::<std::sync::Mutex<CliPending>>()
                    .lock()
                    .map_err(|e| e.to_string())? = CliPending::from(cli);
            }
            wb.build()?;
            // 防御性修复（本机 100% 缩放下原生 HWND 与 DOM 布局均随最大化
            // 正确跟随、无法复现；用户症状「内容停在旧宽度、右侧大片留白」指向特定 DPI/缩放配置
            // 下 WebView2 子窗口不随 WM_SIZE 同步的已知类问题）——每次窗口 Resized 主动把 webview
            // 边界钉回窗口内尺寸：幂等，正常路径无副作用，失步路径下一次 Resized 即纠正。
            if let Some(ww) = app.get_webview_window("main") {
                // WebviewWindow: AsRef<Webview> —— 取内层 webview 句柄（Manager::get_webview 需 unstable）。
                // 只有下面 Windows 专用的尺寸纠正分支用得到它。
                #[cfg(target_os = "windows")]
                let (w2, wv2) = (ww.clone(), ww.as_ref().clone());
                ww.on_window_event(move |e| {
                    // 主窗销毁即释放目录监听（退出流程未必会再走到 RunEvent::Exit）
                    if let tauri::WindowEvent::Destroyed = e {
                        dir_watch::stop_all();
                    }
                    #[cfg(windows)]
                    if matches!(
                        e,
                        tauri::WindowEvent::Resized(_) | tauri::WindowEvent::Focused(_)
                    ) {
                        // 隐藏控制器时也可能收到焦点变化，只有显式显示请求才可提前唤醒。
                        webview_idle::update(&w2, webview_idle::Event::WindowChanged);
                    }
                    // 上面的尺寸纠正只针对 WebView2：Linux / macOS 的 webview 由各自的容器自然布局，
                    // 手动钉边界会与容器的布局时序互相覆盖。
                    #[cfg(target_os = "windows")]
                    if let tauri::WindowEvent::Resized(_) = e
                        && let Ok(sz) = w2.inner_size()
                    {
                        // 启动序列/最小化会产生瞬态 Resized(实测 90x15、最小化 0x0),
                        // 无条件 set_bounds 会把 webview 钉死在瞬态尺寸且再无 Resized 纠正——
                        // 表现为窗口正常而页面视口残缺(白屏/内容不可滚)。窗口最小约束 960x600,
                        // 低于 400x300 一律视为瞬态跳过,等下一个有效 Resized 再钉。
                        if sz.width >= 400 && sz.height >= 300 {
                            let _ = wv2.set_bounds(tauri::Rect {
                                position: tauri::Position::Physical(tauri::PhysicalPosition::new(
                                    0, 0,
                                )),
                                size: tauri::Size::Physical(sz),
                            });
                        } else {
                            log::debug!(
                                "[ZiEdit] 跳过瞬态 webview 尺寸 {}x{}",
                                sz.width,
                                sz.height
                            );
                        }
                    }
                });
            }
            // WebView2 宿主收紧：在 WebView2 自己的设置接口上关闭浏览器行为，是前端全局事件守卫之外的第二道闸——
            // 任何边界位置（空白段落、内嵌输入框、弹窗控件）都不可能漏出 Edge 自带的右键菜单。
            #[cfg(target_os = "windows")]
            if let Some(ww) = app.get_webview_window("main") {
                let _ = ww.with_webview(|webview| harden_webview2_settings(&webview));
            }
            // 崩溃恢复存活标记（ADR 012 v2）：启动即写，正常退出删除；
            // 启动时仍在 = 上次异常退出，前端据 recovery_list 提示恢复
            commands::recovery::write_marker(app.handle());
            // 清扫上次崩溃留下的原子写临时文件（*.json.tmp）
            commands::recovery::sweep_tmp(app.handle());
            commands::misc::start_protection_maintenance(app.handle());
            // 系统托盘（ADR 015）：创建失败或桌面没有托盘宿主都只告警降级（不影响主流程）
            let tray_ready = match build_tray(app.handle()) {
                Ok(()) if tray_host_available() => true,
                Ok(()) => {
                    log::warn!("[ZiEdit] 桌面没有可用的托盘宿主（降级为无托盘运行）");
                    false
                }
                Err(e) => {
                    log::warn!("[ZiEdit] 托盘创建失败（降级为无托盘运行）: {e}");
                    false
                }
            };
            if tray_ready && let Some(state) = app.try_state::<TrayState>() {
                state.0.store(true, std::sync::atomic::Ordering::Relaxed);
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| match event {
            // 正常退出：清空恢复快照并删存活标记（异常退出两样都留在盘上）
            tauri::RunEvent::ExitRequested { .. } => commands::recovery::shutdown_cleanup(app),
            // 进程退出兜底：释放全部目录监听句柄与后台线程（幂等，可重复调用）
            tauri::RunEvent::Exit => dir_watch::stop_all(),
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    #[test]
    fn navigation_requires_exact_origin() {
        for url in [
            "http://tauri.localhost/index.html",
            "tauri://localhost/index.html",
            "about:blank",
        ] {
            assert!(super::allowed_navigation(&tauri::Url::parse(url).unwrap()));
        }
        for url in [
            "http://tauri.localhost.example/",
            "http://tauri.localhost@evil.invalid/",
            "http://tauri.localhost:9999/",
            "http://localhost:14200/",
            "https://example.com/",
            "tauri://evil/index.html",
        ] {
            assert!(
                !super::allowed_navigation(&tauri::Url::parse(url).unwrap()),
                "{url}"
            );
        }
    }

    /// argv[0]=自身 exe 且必然存在——存在性过滤**挡不住它**，
    /// 只能靠调用点 skip(1) 剔除；本断言证明 skip(1) 是必要的（去掉它 exe 会被当文件转发）。
    /// 两调用点（冷启动 std::env::args / 单实例 argv）的 skip(1) 对齐由前端契约锁兜底
    /// （tests/ac-001-cli-open.test.ts）。
    #[test]
    fn resolve_cli_args_keeps_existing_exe_so_skip1_is_load_bearing() {
        let exe = std::env::current_exe()
            .unwrap()
            .to_string_lossy()
            .to_string();
        let cwd = std::env::current_dir().unwrap();
        let kept = super::resolve_cli_args([exe.clone()], &cwd);
        assert_eq!(
            kept.open,
            vec![exe.clone()],
            "绝对路径原样（规范化后逐字节相同）"
        );
        assert!(kept.missing.is_empty());
        // 调用点语义：skip(1) 后 exe 消失
        assert_eq!(
            super::resolve_cli_args([exe].into_iter().skip(1), &cwd),
            super::CliResolution::default()
        );
    }

    fn cli_tmp(tag: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("ZiEdit-cli-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// 语义：开关项跳过；相对路径基于 base_cwd 绝对化并词法规范化（`.`/`..`、分隔符归一）；
    /// `path[:line[:col]]` 尾缀按剥尾后存在性判定并原样回接；不存在 / 设备路径进 missing
    /// （原始参数，不再静默丢弃）；无路径部分的参数不是文件参数。
    #[test]
    fn resolve_cli_args_relative_suffix_flags_and_missing() {
        use std::path::{MAIN_SEPARATOR as SEP, Path};
        let base = cli_tmp("resolve");
        std::fs::create_dir_all(base.join("sub")).unwrap();
        std::fs::write(base.join("a.txt"), b"x").unwrap();
        std::fs::write(base.join("sub").join("b.md"), b"x").unwrap();
        let s = |p: &Path| p.to_string_lossy().into_owned();
        let a = s(&base.join("a.txt"));
        let b = s(&base.join("sub").join("b.md"));
        let base_name = base.file_name().unwrap().to_str().unwrap().to_string();
        let up_and_down = format!("..{SEP}{base_name}{SEP}a.txt");
        let dot_a = format!(".{SEP}a.txt");
        let sub_b = format!("sub{SEP}b.md");
        let up_a = format!("sub{SEP}..{SEP}a.txt");
        let other_cwd = cli_tmp("other-cwd");
        let res = super::resolve_cli_args(
            [
                "--flag".to_string(),
                "-x".to_string(),
                "a.txt".to_string(),
                "a.txt:12".to_string(),
                "a.txt:12:5".to_string(),
                dot_a,
                sub_b,
                up_a,
                up_and_down,
                a.clone(),
                format!("{a}:42"),
                "ghost.txt".to_string(),
                "ghost.txt:3".to_string(),
                "NUL".to_string(),
                "nul.txt".to_string(),
                r"\\.\NUL".to_string(),
                String::new(),
                ":12".to_string(),
                "E:\\ghost\\no.txt:3".to_string(),
            ],
            &base,
        );
        assert_eq!(
            res.open,
            vec![
                a.clone(),
                format!("{a}:12"),
                format!("{a}:12:5"),
                a.clone(),
                b.clone(),
                a.clone(),
                a.clone(),
                a.clone(),
                format!("{a}:42"),
            ]
        );
        assert_eq!(
            res.missing,
            vec![
                "ghost.txt".to_string(),
                "ghost.txt:3".to_string(),
                "NUL".to_string(),
                "nul.txt".to_string(),
                r"\\.\NUL".to_string(),
                "E:\\ghost\\no.txt:3".to_string(),
            ],
            "缺失 / 受拒设备路径以原始参数进 missing，供前端提示"
        );
        // 绝对路径不依赖 base_cwd：换一个 cwd 仍解析到同一绝对路径
        let abs = super::resolve_cli_args([a.clone(), format!("{b}:7")], &other_cwd);
        assert_eq!(abs.open, vec![a.clone(), format!("{b}:7")]);
        assert!(abs.missing.is_empty());
        // 目录参数（文件树根）按同一文件/目录规则放行
        let dir = super::resolve_cli_args(["sub".to_string()], &base);
        assert_eq!(dir.open, vec![s(&base.join("sub"))]);
        // 空参数表 → 两表皆空
        assert_eq!(
            super::resolve_cli_args(Vec::<String>::new(), &base),
            super::CliResolution::default()
        );
        let _ = std::fs::remove_dir_all(&base);
        let _ = std::fs::remove_dir_all(&other_cwd);
    }

    /// 类 Unix 上 `notes:12` 可以就是文件名：拆掉尾缀后的 `notes` 找不到、整串却存在时按整串原样打开——
    /// 不报缺失，也不拆行号；两边都不存在才报缺失。拆出 `notes` 存在时仍按「文件 + 行号」处理。
    /// 存在性判定注入，Windows 上同样能演练（NTFS 不允许这种文件名）。
    #[test]
    fn literal_colon_digit_file_name_falls_back_to_the_whole_argument() {
        use std::path::Path;
        let base = Path::new(std::path::MAIN_SEPARATOR_STR).join("base");
        let literal = base.join("notes:12");
        let with_line = base.join("a.md");
        let exists = |p: &Path| p == literal || p == with_line;
        let res = super::resolve_cli_args_with(
            [
                "notes:12".to_string(),
                "a.md:30".to_string(),
                "a.md:30:2".to_string(),
                "gone.md:3".to_string(),
            ],
            &base,
            &exists,
        );
        assert_eq!(
            res.open,
            vec![
                literal.to_string_lossy().into_owned(),
                format!("{}:30", with_line.to_string_lossy()),
                format!("{}:30:2", with_line.to_string_lossy()),
            ],
            "整串是文件名时原样打开；拆出的路径存在时带行号打开"
        );
        assert_eq!(res.missing, vec!["gone.md:3".to_string()]);
    }

    /// `path[:line[:col]]` 拆分：尾缀为 1–2 个非空纯数字段；Windows 盘符冒号不在尾部不受影响
    #[test]
    fn split_line_suffix_drive_letter_and_colon_forms() {
        use super::split_line_suffix;
        assert_eq!(
            split_line_suffix(r"C:\foo.rs:42"),
            (r"C:\foo.rs", Some(":42"))
        );
        assert_eq!(split_line_suffix(r"C:\foo.rs"), (r"C:\foo.rs", None));
        assert_eq!(
            split_line_suffix(r"notes\a.md:12"),
            (r"notes\a.md", Some(":12"))
        );
        assert_eq!(split_line_suffix("./x.md"), ("./x.md", None));
        assert_eq!(split_line_suffix("a.md:12:5"), ("a.md", Some(":12:5")));
        assert_eq!(
            split_line_suffix("a.md:"),
            ("a.md:", None),
            "空尾段不是行号"
        );
        assert_eq!(split_line_suffix("a.md:x"), ("a.md:x", None));
        assert_eq!(
            split_line_suffix("a.md:1:2:3"),
            ("a.md:1", Some(":2:3")),
            "至多行 + 列两段"
        );
        assert_eq!(split_line_suffix("C:"), ("C:", None));
    }

    /// 单实例回调给出的 cwd 为空 / 相对时退回当前进程 cwd；绝对 cwd 原样采用
    #[test]
    fn cli_base_cwd_falls_back_when_invalid() {
        let here = std::env::current_dir().unwrap();
        assert_eq!(super::cli_base_cwd(None), here);
        assert_eq!(super::cli_base_cwd(Some("")), here);
        assert_eq!(super::cli_base_cwd(Some("relative/dir")), here);
        let abs = here.join("sub");
        assert_eq!(super::cli_base_cwd(Some(&abs.to_string_lossy())), abs);
    }

    /// 冷启动暂存：open / missing 分列独立，各自一次取走即清空（两表不可能串扰）
    #[test]
    fn cli_pending_drains_open_and_missing_independently() {
        let mut p = super::CliPending {
            open: vec!["a".into()],
            missing: vec!["m".into()],
            ..Default::default()
        };
        assert_eq!(p.take_open(), vec!["a".to_string()]);
        assert!(p.take_open().is_empty(), "一次性：取后清空");
        assert_eq!(
            p.take_missing(),
            vec!["m".to_string()],
            "missing 不因取 open 而丢失"
        );
        assert!(p.take_missing().is_empty());
        assert!(super::CliPending::default().take_missing().is_empty());
    }

    /// 单实例转发在首次拉取前入队（前端监听未就绪，emit 会被丢弃）；首次拉取即就绪，其后走事件。
    #[test]
    fn forwarded_cli_is_queued_until_frontend_takes() {
        let mut p = super::CliPending::default();
        let forwarded = super::CliResolution {
            open: vec!["f.md".into()],
            missing: vec!["ghost.md".into()],
        };
        assert!(p.queue_until_ready(&forwarded), "未就绪：入队");
        assert_eq!(
            p.take_open(),
            vec!["f.md".to_string()],
            "启动拉取带走转发参数"
        );
        assert!(!p.queue_until_ready(&forwarded), "已就绪：调用方改发事件");
        assert!(p.take_open().is_empty());
        assert_eq!(p.take_missing(), vec!["ghost.md".to_string()]);
    }

    /// 非 UTF-8 的进程参数不 panic：无损转不成 String 的按有损渲染归入 missing，其余照常解析。
    #[test]
    fn non_utf8_cli_argument_is_reported_not_panicking() {
        #[cfg(windows)]
        let raw = {
            use std::os::windows::ffi::OsStringExt;
            std::ffi::OsString::from_wide(&[0xD800])
        };
        #[cfg(unix)]
        let raw = {
            use std::os::unix::ffi::OsStringExt;
            std::ffi::OsString::from_vec(vec![0xFF, 0xFE])
        };
        let cwd = std::env::current_dir().unwrap();
        let (args, unparsable) = super::split_cli_args([raw, "zz-no-such-cli-arg.md".into()]);
        assert_eq!(args, ["zz-no-such-cli-arg.md"]);
        assert_eq!(unparsable.len(), 1);
        let cli = super::resolve_cli_args(args, &cwd);
        assert!(
            cli.open.is_empty() && cli.missing == ["zz-no-such-cli-arg.md"],
            "不存在的参数按原样归入 missing"
        );
    }

    #[test]
    fn reveal_in_dir_rejects_unc_and_device_paths() {
        for bad in [
            r"\\attacker.example\share\doc.txt",
            "//attacker.example/share/doc.txt",
            r"\\?\UNC\attacker.example\share\doc.txt",
            r"\\.\NUL",
        ] {
            assert!(
                super::reject_unc_for_reveal(bad).is_err(),
                "{bad} must be rejected"
            );
        }
        let here = std::env::current_dir().unwrap();
        assert!(super::reject_unc_for_reveal(&here.to_string_lossy()).is_ok());
    }

    #[test]
    fn effective_webview2_browser_args_only_appends_valid_loopback_cdp_port() {
        assert_eq!(
            super::effective_webview2_browser_args_with(None),
            super::WEBVIEW2_BASE_BROWSER_ARGS
        );
        for invalid in ["", "0", "80", "1023", "70000", "abc", "18430 --disable-gpu"] {
            assert_eq!(
                super::effective_webview2_browser_args_with(Some(invalid)),
                super::WEBVIEW2_BASE_BROWSER_ARGS,
                "invalid port {invalid:?} must not alter browser args"
            );
        }
        let with_port = super::effective_webview2_browser_args_with(Some("18430"));
        assert_eq!(
            with_port,
            format!(
                "{} --remote-debugging-port=18430",
                super::WEBVIEW2_BASE_BROWSER_ARGS
            )
        );
        assert!(!with_port.contains("disable-background-timer-throttling"));
        assert!(!with_port.contains("disable-renderer-backgrounding"));
        assert!(!with_port.contains("CalculateNativeWinOcclusion"));
    }

    #[test]
    fn navigation_allows_controlled_fast_dev_loopback_port_only() {
        let fast = tauri::Url::parse("http://127.0.0.1:18431/index.html").unwrap();
        assert!(!super::allowed_navigation_with(&fast, None));
        assert!(!super::allowed_navigation_with(&fast, Some("18432")));
        assert!(!super::allowed_navigation_with(&fast, Some("80")));
        assert!(super::allowed_navigation_with(&fast, Some("18431")));
        let wrong_host = tauri::Url::parse("http://localhost:18431/index.html").unwrap();
        assert!(!super::allowed_navigation_with(&wrong_host, Some("18431")));
        let external = tauri::Url::parse("https://example.com:18431/").unwrap();
        assert!(!super::allowed_navigation_with(&external, Some("18431")));
    }
}
