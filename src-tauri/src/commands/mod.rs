//! commands —— Tauri command 薄层（架构编码约定：只做参数校验与转发）

pub mod compare;
pub mod csv;
pub mod export;
pub mod misc;
pub mod ooxml;
pub mod recovery;
pub mod s3;
pub mod s3_sigv4;
pub mod text;

use crate::error::ZiEditError;
use crate::kind_detect::{ViewRoute, detect, detect_cached, detect_fast};
use crate::store;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::AppHandle;

const RECENT_MAX: usize = 50;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    pub name: String,
    pub is_dir: bool,
    pub len: u64,
    pub route: ViewRoute,
    pub language: Option<&'static str>,
    /// 已知二进制扩展名（exe/dll/压缩包/音视频等，detect_fast 免嗅探标记）。
    /// 文件树默认隐藏此类条目（设置 fileTreeShowAll 可全量展示）；serde default 兼容旧会话 JSON。
    #[serde(default)]
    pub binary: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedInfo {
    pub path: String,
    pub len: u64,
    pub route: ViewRoute,
    pub language: Option<&'static str>,
    /// 修改时间（UNIX 毫秒；取不到为 0）
    pub modified_ms: u64,
    /// 文件系统只读位（可写灯 / 编辑进入守卫）
    pub readonly: bool,
    /// 二进制内容提示，不改变编辑权限。
    #[serde(default)]
    pub binary: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TabState {
    pub path: String,
    /// 未知或未来版本的路由名收编为文本视图，避免单条未知路由导致整份会话被当作损坏隔离。
    #[serde(default = "default_route", deserialize_with = "read_route")]
    pub route: ViewRoute,
    pub language: Option<String>,
    pub scroll: f64,
    #[serde(default, skip_serializing)]
    pub bookmarks: Vec<u64>,
    /// 指向 private_store 加密草稿槽位的标识（替代明文落盘）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub draft_seal_id: Option<String>,
    /// 旧会话草稿标签正文（兼容反序列化读取旧版本会话；非草稿标签或新会话写出为 None）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub draft_content: Option<String>,
    /// 用户经视图菜单显式锁定的路由：随会话持久化，重开/自动写入
    /// 不得覆盖。TS 侧早已加字段，Rust 侧缺字段会导致保存时被 serde 丢弃、
    /// 重启即丢锁——必须与本结构体同步（旧会话缺字段按 false 兼容）。
    #[serde(default)]
    pub route_locked: bool,
    /// Keep legacy mode strings readable. A malformed field must not invalidate the whole session.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "read_markdown_mode"
    )]
    pub md_mode: Option<String>,
    /// 源码编辑面的软换行（按标签记忆）：TS 侧随会话写入，本结构体缺字段会在
    /// session_save 重写时被 serde 丢弃——重启即丢（旧会话缺字段按关兼容）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wrap: Option<bool>,
}

fn default_route() -> ViewRoute {
    ViewRoute::Text
}

fn read_route<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<ViewRoute, D::Error> {
    Ok(match serde_json::Value::deserialize(deserializer)? {
        serde_json::Value::String(value) => match value.as_str() {
            "text" => ViewRoute::Text,
            "image" => ViewRoute::Image,
            "pdf" => ViewRoute::Pdf,
            "rich" => ViewRoute::Rich,
            "slides" => ViewRoute::Slides,
            "prose" => ViewRoute::Prose,
            _ => ViewRoute::Text,
        },
        _ => ViewRoute::Text,
    })
}

fn read_markdown_mode<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    Ok(match serde_json::Value::deserialize(deserializer)? {
        serde_json::Value::String(value) => Some(value),
        _ => None,
    })
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionState {
    pub tabs: Vec<TabState>,
    pub active_index: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentState {
    pub items: Vec<String>,
}

/// 最近/收藏条目视图（读取时用 metadata 现算 is_dir，不改存储格式）
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentEntry {
    pub path: String,
    pub is_dir: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FavGroup {
    pub name: String,
    #[serde(default)]
    pub items: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FavoritesState {
    #[serde(default)]
    pub items: Vec<String>,
    /// 收藏组（旧 favorites.json 无此字段，serde default 兼容）
    #[serde(default)]
    pub groups: Vec<FavGroup>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FavGroupView {
    pub name: String,
    pub items: Vec<RecentEntry>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FavoritesView {
    pub items: Vec<RecentEntry>,
    pub groups: Vec<FavGroupView>,
}

fn entry_of(path: &str) -> RecentEntry {
    RecentEntry {
        path: path.to_string(),
        is_dir: std::fs::metadata(path).map(|m| m.is_dir()).unwrap_or(false),
    }
}

fn config_dir(app: &AppHandle) -> Result<PathBuf, ZiEditError> {
    // ADR 014 开发态隔离：debug 构建落到 `-dev` 后缀目录，dev 调试不污染真实配置
    crate::paths::config_dir(app)
}

/// 草稿贴图默认目录（config_dir/pasted-images）：前端 saveLocalImage 草稿分支使用
#[tauri::command]
pub async fn default_image_dir(app: AppHandle) -> Result<String, ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = config_dir(&app)?.join("pasted-images");
        std::fs::create_dir_all(&dir)
            .map_err(|e| ZiEditError::ctx("Cannot create image directory", e))?;
        Ok(dir.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 读剪贴板位图→RGBA base64——绕过 Tauri Image JS 类（WebView2 下 width/height 不可达）。
/// 解码与像素搬运放在阻塞线程池，大图不占主线程；剪贴板里没有图片内容时返回 None。
#[tauri::command]
pub async fn clipboard_read_image(
    app: tauri::AppHandle,
) -> Result<Option<ClipboardImageData>, ZiEditError> {
    #[cfg(not(target_os = "linux"))]
    let _ = &app;
    #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
    {
        #[cfg(target_os = "linux")]
        let app_for_fallback = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            #[cfg(target_os = "linux")]
            {
                match read_clipboard_image() {
                    Ok(v) => Ok(v),
                    Err(arboard_err) => {
                        read_clipboard_image_gtk(&app_for_fallback).or(Err(arboard_err))
                    }
                }
            }
            #[cfg(not(target_os = "linux"))]
            {
                read_clipboard_image()
            }
        })
        .await
        .map_err(|_| ZiEditError::Msg("CLIPBOARD_READ_FAILED".into()))?
    }
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    {
        Ok(None)
    }
}

/// 取得剪贴板并在同一段阻塞任务里用完。Windows / macOS 的句柄每次新建、不传出线程；
/// Linux 复用进程级常驻句柄（原因见 `with_linux_clipboard`）。没有可用的图形剪贴板后端时如实报不可用。
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
fn with_clipboard<T>(use_it: impl FnOnce(&mut arboard::Clipboard) -> T) -> Result<T, ZiEditError> {
    #[cfg(any(windows, target_os = "macos"))]
    {
        let mut clipboard = arboard::Clipboard::new()
            .map_err(|e| ZiEditError::Msg(format!("CLIPBOARD_UNAVAILABLE: {e}")))?;
        Ok(use_it(&mut clipboard))
    }
    #[cfg(target_os = "linux")]
    {
        with_linux_clipboard(use_it)
    }
}

/// Linux 的进程级常驻剪贴板句柄。X11 剪贴板是惰性托管的：内容归「当前拥有者」，句柄随单次写入一起
/// drop 等于复制完立刻放弃所有权，别的程序一粘贴就是空的。句柄因此活到进程结束，读写经同一把锁串行复用。
/// 第一次使用时才创建；没有图形会话（无 DISPLAY / WAYLAND_DISPLAY）时创建失败，如实报不可用。
/// 句柄只在闭包内借用，锁随闭包结束释放，不跨线程、不跨 await。
#[cfg(target_os = "linux")]
fn with_linux_clipboard<T>(
    use_it: impl FnOnce(&mut arboard::Clipboard) -> T,
) -> Result<T, ZiEditError> {
    // 句柄槽没有需要恢复的不变量：持锁线程 panic 过也不影响继续使用
    let mut slot = linux_clipboard_slot()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let clipboard = match slot.as_mut() {
        Some(clipboard) => clipboard,
        None => {
            let clipboard = arboard::Clipboard::new()
                .map_err(|e| ZiEditError::Msg(format!("CLIPBOARD_UNAVAILABLE: {e}")))?;
            slot.insert(clipboard)
        }
    };
    Ok(use_it(clipboard))
}

/// Linux 的常驻剪贴板句柄槽：进程级唯一，读写都从这里取。
#[cfg(target_os = "linux")]
fn linux_clipboard_slot() -> &'static std::sync::Mutex<Option<arboard::Clipboard>> {
    static CLIPBOARD: std::sync::Mutex<Option<arboard::Clipboard>> = std::sync::Mutex::new(None);
    &CLIPBOARD
}

/// 丢掉 Linux 的常驻句柄：显示服务断开或读取失败后旧句柄可能已经失效，下一次使用时重建。
#[cfg(target_os = "linux")]
fn forget_linux_clipboard() {
    if let Ok(mut slot) = linux_clipboard_slot().lock() {
        slot.take();
    }
}

#[cfg(any(windows, target_os = "macos"))]
fn forget_linux_clipboard() {}

/// 将 RGBA 字节切片编码为 base64（供跨平台位图剪贴板读取共用）。
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
fn encode_rgba_b64(w: u32, h: u32, rgba: &[u8]) -> Option<ClipboardImageData> {
    let expected = (w as usize)
        .checked_mul(h as usize)
        .and_then(|pixels| pixels.checked_mul(4))?;
    if w == 0 || h == 0 || rgba.len() != expected || expected > 32 * 1024 * 1024 {
        return None;
    }
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(rgba.len().div_ceil(3) * 4);
    for chunk in rgba.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            T[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            T[n as usize & 63] as char
        } else {
            '='
        });
    }
    Some(ClipboardImageData {
        width: w,
        height: h,
        rgba_b64: out,
    })
}

/// Linux Wayland 回退：部分合成器（如 GNOME Mutter）不暴露 `wlr-data-control`，
/// 当 `arboard` 失败时在 GTK 主线程通过 `gtk::Clipboard` 读取位图。
#[cfg(target_os = "linux")]
fn read_clipboard_image_gtk(
    app: &tauri::AppHandle,
) -> Result<Option<ClipboardImageData>, ZiEditError> {
    let (tx, rx) = std::sync::mpsc::channel::<Result<Option<ClipboardImageData>, ZiEditError>>();
    app.run_on_main_thread(move || {
        let result = (|| -> Result<Option<ClipboardImageData>, ZiEditError> {
            let clipboard = gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD);
            let Some(pixbuf) = clipboard.wait_for_image() else {
                return Ok(None);
            };
            let width = u32::try_from(pixbuf.width()).unwrap_or(0);
            let height = u32::try_from(pixbuf.height()).unwrap_or(0);
            let channels = pixbuf.n_channels() as usize;
            let rowstride = pixbuf.rowstride() as usize;
            if width == 0 || height == 0 || (channels != 3 && channels != 4) {
                return Ok(None);
            }
            let Some(expected) = (width as usize)
                .checked_mul(height as usize)
                .and_then(|p| p.checked_mul(4))
            else {
                return Ok(None);
            };
            if expected > 32 * 1024 * 1024 {
                return Ok(None);
            }
            let src = pixbuf.read_pixel_bytes();
            let src = src.as_ref();
            let mut rgba = Vec::with_capacity(expected);
            for y in 0..(height as usize) {
                let row_start = y * rowstride;
                for x in 0..(width as usize) {
                    let px = row_start + x * channels;
                    if px + channels > src.len() {
                        return Ok(None);
                    }
                    rgba.push(src[px]);
                    rgba.push(src[px + 1]);
                    rgba.push(src[px + 2]);
                    rgba.push(if channels == 4 { src[px + 3] } else { 255 });
                }
            }
            Ok(encode_rgba_b64(width, height, &rgba))
        })();
        let _ = tx.send(result);
    })
    .map_err(|e| ZiEditError::Msg(format!("CLIPBOARD_UNAVAILABLE: {e}")))?;
    rx.recv_timeout(std::time::Duration::from_secs(3))
        .map_err(|_| ZiEditError::Msg("CLIPBOARD_READ_FAILED: gtk-timeout".into()))?
}

/// Linux Wayland 回退：在 GTK 主线程通过 `gtk::Clipboard::set_image` 写入位图。
#[cfg(target_os = "linux")]
fn write_clipboard_image_gtk(
    app: &tauri::AppHandle,
    width: u32,
    height: u32,
    rgba: Vec<u8>,
) -> Result<(), ZiEditError> {
    let (tx, rx) = std::sync::mpsc::channel::<Result<(), ZiEditError>>();
    app.run_on_main_thread(move || {
        let w = i32::try_from(width).unwrap_or(0);
        let h = i32::try_from(height).unwrap_or(0);
        let stride = w.saturating_mul(4);
        if w <= 0 || h <= 0 || stride <= 0 {
            let _ = tx.send(Err(ZiEditError::Msg("CLIPBOARD_WRITE_FAILED".into())));
            return;
        }
        let bytes = gtk::glib::Bytes::from_owned(rgba);
        let pixbuf = gtk::gdk_pixbuf::Pixbuf::from_bytes(
            &bytes,
            gtk::gdk_pixbuf::Colorspace::Rgb,
            true,
            8,
            w,
            h,
            stride,
        );
        let clipboard = gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD);
        clipboard.set_image(&pixbuf);
        clipboard.store();
        let _ = tx.send(Ok(()));
    })
    .map_err(|e| ZiEditError::Msg(format!("CLIPBOARD_UNAVAILABLE: {e}")))?;
    rx.recv_timeout(std::time::Duration::from_secs(3))
        .map_err(|_| ZiEditError::Msg("CLIPBOARD_WRITE_FAILED: gtk-timeout".into()))?
}

#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
fn read_clipboard_image() -> Result<Option<ClipboardImageData>, ZiEditError> {
    use arboard::ImageData;
    // 读取同样会被别的进程短暂占着（远程桌面同步剪贴板、剪贴板工具每次内容变化都会打开它）：
    // 稍等重试，仍被占着才如实报错；「没有图片」不是占用，不重试
    let image = with_clipboard(|clipboard| {
        retry_clipboard(20, std::time::Duration::from_millis(40), || {
            clipboard
                .get_image()
                .map(Some)
                .or_else(|error| match error {
                    arboard::Error::ContentNotAvailable => Ok(None),
                    other => Err(other),
                })
        })
    });
    let img: ImageData<'_> = match image {
        Ok(Ok(Some(data))) => data,
        // 剪贴板里没有图片内容：按无图处理，调用方回退文本粘贴
        Ok(Ok(None)) | Ok(Err(arboard::Error::ContentNotAvailable)) => return Ok(None),
        // 后端自身出了故障（显示服务断开、读取或转换失败）：如实报错，不伪装成「没有图片」
        Ok(Err(error)) => {
            forget_linux_clipboard();
            return Err(ZiEditError::Msg(format!("CLIPBOARD_READ_FAILED: {error}")));
        }
        Err(error) => return Err(error),
    };
    Ok(encode_rgba_b64(
        img.width as u32,
        img.height as u32,
        &img.bytes,
    ))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardImageWriteResult {
    pub width: u32,
    pub height: u32,
    pub format: String,
    pub flattened: bool,
}

/// 系统剪贴板可能被别的进程短暂占着（远程桌面下 rdpclip 刚接管时尤其常见）：单次写入会竞争失败。
/// 短暂等待后重试，全部失败才如实报错；每次尝试之间等待 wait，最后一次失败后不再等。
#[cfg(any(windows, target_os = "linux"))]
fn retry_clipboard<T, E>(
    attempts: usize,
    wait: std::time::Duration,
    mut attempt: impl FnMut() -> Result<T, E>,
) -> Result<T, E> {
    let mut last: Option<E> = None;
    for index in 0..attempts {
        match attempt() {
            Ok(value) => return Ok(value),
            Err(error) => {
                last = Some(error);
                if index + 1 < attempts {
                    std::thread::sleep(wait);
                }
            }
        }
    }
    Err(last.expect("at least one attempt"))
}

/// 将原始文件的首帧位图写入系统剪贴板；不把视图缩放/旋转/平移带入复制结果。
/// 整幅图片的解码与像素搬运放到阻塞线程池：同步命令会让大图的解码占住主线程（界面卡住）。
/// 剪贴板句柄在同一段阻塞任务里取得并使用：Windows 的句柄不能跨线程，Linux 的常驻句柄经锁串行，
/// 都不把句柄传出这段任务。
#[tauri::command]
pub async fn clipboard_write_image(
    app: tauri::AppHandle,
    path: String,
) -> Result<ClipboardImageWriteResult, ZiEditError> {
    #[cfg(not(target_os = "linux"))]
    let _ = &app;
    crate::paths::reject_device_path(&path)?;
    #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
    {
        #[cfg(target_os = "linux")]
        let app_for_fallback = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            use arboard::ImageData;
            use std::borrow::Cow;
            let decoded =
                crate::file_engine::image_clipboard::decode_image(std::path::Path::new(&path))
                    .map_err(ZiEditError::Msg)?;
            // 剪贴板被别的进程短暂占着时写入会竞争失败：重试 3 次、间隔 50 ms，仍失败才报错
            let arboard_res = with_clipboard(|clipboard| {
                retry_clipboard(3, std::time::Duration::from_millis(50), || {
                    clipboard.set_image(ImageData {
                        width: decoded.width as usize,
                        height: decoded.height as usize,
                        bytes: Cow::Borrowed(&decoded.rgba),
                    })
                })
            });
            match arboard_res {
                Ok(Ok(())) => {}
                other => {
                    #[cfg(target_os = "linux")]
                    {
                        forget_linux_clipboard();
                        if write_clipboard_image_gtk(
                            &app_for_fallback,
                            decoded.width,
                            decoded.height,
                            decoded.rgba,
                        )
                        .is_err()
                        {
                            return Err(match other {
                                Err(e) => e,
                                Ok(Err(_)) | Ok(Ok(())) => {
                                    ZiEditError::Msg("CLIPBOARD_WRITE_FAILED".into())
                                }
                            });
                        }
                    }
                    #[cfg(not(target_os = "linux"))]
                    {
                        return Err(match other {
                            Err(e) => e,
                            Ok(Err(_)) | Ok(Ok(())) => {
                                ZiEditError::Msg("CLIPBOARD_WRITE_FAILED".into())
                            }
                        });
                    }
                }
            }
            Ok(ClipboardImageWriteResult {
                width: decoded.width,
                height: decoded.height,
                format: decoded.format,
                flattened: decoded.flattened,
            })
        })
        .await
        .map_err(|_| ZiEditError::Msg("CLIPBOARD_WRITE_FAILED".into()))?
    }
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    {
        let _ = path;
        Err(ZiEditError::Msg(
            "CLIPBOARD_UNAVAILABLE: native bitmap clipboard is unavailable on this platform".into(),
        ))
    }
}

#[cfg(all(test, any(windows, target_os = "linux")))]
mod clipboard_retry_tests {
    use super::retry_clipboard;
    use std::time::Duration;

    #[test]
    fn retries_until_the_clipboard_is_released() {
        let mut attempts = 0;
        let outcome = retry_clipboard(3, Duration::from_millis(0), || {
            attempts += 1;
            if attempts < 3 { Err("busy") } else { Ok(7u8) }
        });
        assert_eq!(outcome, Ok(7));
        assert_eq!(attempts, 3);
    }

    #[test]
    fn reports_failure_after_all_attempts() {
        let mut attempts = 0;
        let outcome = retry_clipboard(3, Duration::from_millis(0), || {
            attempts += 1;
            Err::<u8, _>("busy")
        });
        assert_eq!(outcome, Err("busy"));
        assert_eq!(attempts, 3);
    }
}

#[derive(serde::Serialize)]
pub struct ClipboardImageData {
    pub width: u32,
    pub height: u32,
    pub rgba_b64: String,
}

/// 持久化事务串行锁：recent/favorites/session 的「读旧值→改→
/// 原子写回」整体事务进程内串行。store::save 的 temp+rename 只保证单次写完整，
/// 不保证事务顺序——并发读改写会同读一份旧 JSON、各自写回丢更新；session_save
/// 并发落盘则可能旧请求晚于新请求 rename，重启恢复到旧会话。
/// 粒度选择：单一全局锁。这些命令都是用户操作级低频读写（点击星标/打开文件），
/// 临界区是微秒级 JSON 读改写，按 store 文件分锁只增加复杂度无收益。
/// 锁在 spawn_blocking 闭包内获取、随临界区结束释放，绝不跨 await。
fn persistence_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    match LOCK.lock() {
        Ok(g) => g,
        // 中毒只可能来自持锁临界区 panic：store::save 原子写不会留下半份文件，
        // 拒绝后续所有持久化比冒险继续更糟，故 poisoned 也放行
        Err(poisoned) => poisoned.into_inner(),
    }
}

/// 目录读取内部诊断结果：对外 IPC 仍返回 `Vec<DirEntry>`，跳过计数只进日志。
#[derive(Debug)]
pub struct ReadDirSummary {
    pub entries: Vec<DirEntry>,
    /// 因元信息读取失败或文件名无法转 UTF-8 被安全跳过的条目数
    pub skipped_count: usize,
}

/// 目录列表（懒加载树用）：仅扩展名快速识别，不做内容 I/O。
/// 单条不可读（失效快捷方式 / 受限重解析点 / 瞬时消失）只跳过该条并告警，
/// 绝不因个别异常条目炸毁整目录；async + spawn_blocking 避免大目录冻结主线程。
#[tauri::command]
pub async fn read_dir(path: String) -> Result<Vec<DirEntry>, ZiEditError> {
    crate::paths::reject_device_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || {
        let summary = read_dir_summary(&path)?;
        if summary.skipped_count > 0 {
            log::warn!(
                "[ZiEdit] 目录读取跳过 {} 个异常条目: {path}",
                summary.skipped_count
            );
        }
        Ok(summary.entries)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

fn read_dir_summary(path: &str) -> Result<ReadDirSummary, ZiEditError> {
    let mut entries = Vec::new();
    let mut skipped_count = 0usize;
    let rd =
        std::fs::read_dir(path).map_err(|e| ZiEditError::ctx("Failed to read directory", e))?;
    for entry in rd {
        // 逐条读取失败（共享目录中途断开 / 子项权限）同样跳过并计数告警，不静默吞掉
        let entry = match entry {
            Ok(entry) => entry,
            Err(err) => {
                skipped_count += 1;
                log::warn!("[ZiEdit] 目录条目读取失败，已跳过: {err}");
                continue;
            }
        };
        let file_name = entry.file_name();
        let name = match file_name.into_string() {
            Ok(name) => name,
            Err(raw) => {
                skipped_count += 1;
                log::warn!(
                    "[ZiEdit] 跳过文件名无法转 UTF-8 的目录条目: {}",
                    raw.to_string_lossy()
                );
                continue;
            }
        };
        // metadata() 跟随符号链接，失效链接会失败；退回链接自身元信息继续展示
        let meta = match entry
            .metadata()
            .or_else(|_| std::fs::symlink_metadata(entry.path()))
        {
            Ok(meta) => meta,
            Err(err) => {
                skipped_count += 1;
                log::warn!("[ZiEdit] 跳过无法读取元信息的目录条目 {name}: {err}");
                continue;
            }
        };
        let is_dir = meta.is_dir();
        let len = meta.len();
        let kind = if is_dir {
            crate::kind_detect::FileKind {
                route: ViewRoute::Text,
                language: None,
                binary: false,
            }
        } else {
            detect_fast(&entry.path())
        };
        entries.push(DirEntry {
            name,
            is_dir,
            len,
            route: kind.route,
            language: kind.language,
            binary: kind.binary,
        });
    }
    // 目录优先，同类按名称（自然顺序，不区分大小写）；
    // sort_by_cached_key：小写 key 每条目只算一次，消除比较期重复分配
    entries.sort_by_cached_key(|e| (!e.is_dir, e.name.to_lowercase()));
    Ok(ReadDirSummary {
        entries,
        skipped_count,
    })
}

/// 打开核心（无 app 依赖，供单测直接调用）：目录沿用原错误；FIFO / 设备 / 套接字不是普通文件，
/// 在内容嗅探前拒绝（打开 FIFO 会阻塞到有写入方为止；符号链接按跟随后的目标判定）。
fn open_file_core(path: &str) -> Result<OpenedInfo, ZiEditError> {
    let p = PathBuf::from(path);
    let meta = std::fs::metadata(&p).map_err(|e| ZiEditError::ctx("Cannot access file", e))?;
    if meta.is_dir() {
        return Err(ZiEditError::Msg("This is a directory".into()));
    }
    if !meta.is_file() {
        return Err(ZiEditError::ctx(
            "Cannot access file",
            std::io::Error::other("not a regular file"),
        ));
    }
    let kind = detect(&p).map_err(|e| ZiEditError::ctx("Detection failed", e))?;
    Ok(OpenedInfo {
        path: path.to_string(),
        len: meta.len(),
        route: kind.route,
        language: kind.language,
        modified_ms: meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0),
        readonly: meta.permissions().readonly(),
        binary: kind.binary,
    })
}

/// 打开文件：完整识别（含 NUL 嗅探）。
/// 最近文件登记由前端显式 recent_add 完成（避免两侧各写一次 recent.json，双写去重）。
/// async + spawn_blocking：识别嗅探含内容读取，不冻结主线程
#[tauri::command]
pub async fn open_file(path: String) -> Result<OpenedInfo, ZiEditError> {
    crate::paths::reject_device_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || open_file_core(&path))
        .await
        .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 未知扩展名条目的按批内容嗅探（文件树展开时用）：完整识别（首 4KB——
/// ZIP 头/连续 NUL/控制字符占比），返回与入参等长的二进制标记。detect_cached 进程内
/// 已知扩展名不调用本命令——目录列表仍以 detect_fast 免嗅探
/// 标记过滤（不增加目录扫描开销的性能约定不变）；本命令只补「未知扩展名默认当文本显示、
/// 打开却是乱码」的缝（内容二进制但不在已知二进制扩展名表，如 .lkn）。
/// 单条读取失败（权限 / 已删除 / 设备路径）只把该条判为 false，不拖垮整批。
#[tauri::command]
pub async fn content_binary(paths: Vec<String>) -> Result<Vec<bool>, ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || content_binary_flags(&paths))
        .await
        .map_err(|e| ZiEditError::Msg(e.to_string()))
}

fn content_binary_flags(paths: &[String]) -> Vec<bool> {
    paths
        .iter()
        .map(|path| {
            if crate::paths::reject_device_path(path).is_err() {
                return false;
            }
            detect_cached(std::path::Path::new(path))
                .map(|kind| kind.binary)
                .unwrap_or(false)
        })
        .collect()
}

/// 声明式同步监听目录集合（当前根 + 已展开子目录）；传空立即释放全部句柄。
#[tauri::command]
pub async fn watch_dirs(app: AppHandle, dirs: Vec<String>) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let state = app.state::<crate::dir_watch::DirWatchState>();
        crate::dir_watch::watch(&state, &app, dirs)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 轻量文件状态（外部修改检测轮询用；无识别嗅探，纯 metadata）
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileStatResult {
    pub len: u64,
    pub modified_ms: u64,
    pub is_dir: bool,
}

#[tauri::command]
pub async fn file_stat(path: String) -> Result<FileStatResult, ZiEditError> {
    crate::paths::reject_device_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || {
        let meta = std::fs::metadata(&path)?;
        let modified_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        Ok(FileStatResult {
            len: meta.len(),
            modified_ms,
            is_dir: meta.is_dir(),
        })
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 新建空文件（树右键轻量管理；已存在报 EXISTS）
#[tauri::command]
pub async fn file_create(path: String) -> Result<(), ZiEditError> {
    crate::paths::reject_device_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || {
        let p = PathBuf::from(&path);
        create_new_file(&p)?;
        Ok(())
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

fn create_new_file(path: &std::path::Path) -> Result<std::fs::File, ZiEditError> {
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::AlreadyExists {
                ZiEditError::Exists
            } else {
                ZiEditError::Io(e)
            }
        })
}

/// 新建目录（已存在报 EXISTS）
#[tauri::command]
pub async fn dir_create(path: String) -> Result<(), ZiEditError> {
    crate::paths::reject_device_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || {
        let p = PathBuf::from(&path);
        if p.exists() {
            return Err(ZiEditError::Exists);
        }
        std::fs::create_dir(&p)?;
        Ok(())
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 重命名/移动（目标已存在报 EXISTS，不覆盖）
#[tauri::command]
pub async fn file_rename(from: String, to: String) -> Result<(), ZiEditError> {
    crate::paths::reject_device_path(&from)?;
    crate::paths::reject_device_path(&to)?;
    tauri::async_runtime::spawn_blocking(move || {
        let src = PathBuf::from(&from);
        let dst = PathBuf::from(&to);
        if !src.exists() {
            return Err(ZiEditError::NotFound);
        }
        if dst.exists() {
            // 仅大小写不同的改名（readme.md → README.md）：大小写不敏感的文件系统上目标「已存在」就是源自己
            let same_file = match (std::fs::canonicalize(&src), std::fs::canonicalize(&dst)) {
                (Ok(a), Ok(b)) => a == b,
                _ => false,
            };
            if !same_file {
                return Err(ZiEditError::Exists);
            }
        }
        std::fs::rename(&src, &dst)?;
        Ok(())
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 将会话中所有 `draft://` 未命名草稿正文迁入 `private_store/drafts/` 用户级密封存储，
/// 返回可直接持久化至 `session.json`（零明文草稿正文）的副本，并清理不再被引用的孤儿密封草稿。
fn seal_session_drafts(
    dir: &std::path::Path,
    session: &SessionState,
) -> Result<SessionState, ZiEditError> {
    use std::collections::HashSet;
    let mut persisted = session.clone();
    let mut kept_ids = HashSet::new();
    let mut total_draft_bytes = 0usize;
    const TOTAL_DRAFT_BUDGET: usize = crate::file_engine::private_store::SEALED_DRAFT_MAX_BYTES;

    for tab in &mut persisted.tabs {
        if let Some(content) = tab.draft_content.take() {
            total_draft_bytes = total_draft_bytes.saturating_add(content.len());
            if total_draft_bytes > TOTAL_DRAFT_BUDGET {
                return Err(ZiEditError::TooLarge);
            }
            let seal_id = match tab.draft_seal_id.as_deref() {
                Some(existing) if !existing.is_empty() => existing.to_owned(),
                _ => crate::file_engine::protection::new_id()?,
            };
            crate::file_engine::private_store::write_sealed_draft(dir, &seal_id, &content)?;
            kept_ids.insert(seal_id.clone());
            tab.draft_seal_id = Some(seal_id);
        } else if let Some(ref existing) = tab.draft_seal_id {
            kept_ids.insert(existing.clone());
        }
    }

    // 清理已被关闭草稿遗留的旧密封文件，仅处理 .seal 后缀
    let drafts_dir = dir.join("private_store").join("drafts");
    if let Ok(entries) = std::fs::read_dir(&drafts_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if let Some(stem) = name.strip_suffix(".seal")
                && !kept_ids.contains(stem)
            {
                let _ = crate::file_engine::private_store::remove_sealed_draft(dir, stem);
            }
        }
    }
    Ok(persisted)
}

/// 读取会话后解封 `draft_seal_id` 对应的草稿正文还原至 `tab.draft_content`；
/// 兼容旧版明文 `draft_content`（不丢数据，待下次 `session_save` 自动迁入密封存储并擦除明文）。
fn unseal_session_drafts(dir: &std::path::Path, mut session: SessionState) -> SessionState {
    for tab in &mut session.tabs {
        if tab.draft_content.is_none()
            && let Some(ref seal_id) = tab.draft_seal_id
        {
            match crate::file_engine::private_store::read_sealed_draft(dir, seal_id) {
                Ok(Some(content)) => tab.draft_content = Some(content),
                Ok(None) => {}
                Err(err) => {
                    // 原件改名隔离：标签以空草稿继续，之后的自动保存会写新的密封文件并把这份读不出来的
                    // 原件当孤儿删掉；隔离后它不再以 .seal 结尾，清理不会碰它
                    let kept =
                        crate::file_engine::private_store::quarantine_sealed_draft(dir, seal_id);
                    log::warn!(
                        "[ZiEdit] 读取密封草稿 {seal_id} 失败，原件已隔离保留: {err} -> {kept:?}"
                    );
                }
            }
        }
    }
    session
}

/// 会话读写：草稿正文经 `private_store/drafts/` 密封存储（Windows DPAPI + 释放前清零，Unix 0600），
/// `session.json` 不再落明文草稿；读取时兼容旧明文草稿并在下次保存时自动迁移擦除。
#[tauri::command]
pub async fn session_load(app: AppHandle) -> Result<SessionState, ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = match config_dir(&app) {
            Ok(d) => d,
            Err(_) => return Ok(SessionState::default()),
        };
        match recovery::read_sealed_json(
            &store::config_file(&dir, "session.json"),
            256 * 1024 * 1024,
        ) {
            recovery::SealedJson::Missing => Ok(SessionState::default()),
            recovery::SealedJson::Value(session) => Ok(unseal_session_drafts(&dir, session)),
            recovery::SealedJson::Unreadable => Err(ZiEditError::Msg("SESSION_UNREADABLE".into())),
        }
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 保存与 recent/favorites 共用持久化事务锁：临界区覆盖整次原子写，
/// 落盘顺序=到达锁顺序（≈命令到达顺序）——并发保存时新会话必然晚到、
/// 晚落盘，不会出现旧请求晚于新请求落盘、重启恢复到旧会话。
#[tauri::command]
pub async fn session_save(app: AppHandle, session: SessionState) -> Result<(), ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = config_dir(&app)?;
        let _tx = persistence_lock();
        let persisted = seal_session_drafts(&dir, &session)?;
        recovery::write_sealed_json(
            &store::config_file(&dir, "session.json"),
            &persisted,
            256 * 1024 * 1024,
        )
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 内部助手（非 IPC 命令）：recent_list 读取最近列表用。
/// 此前挂着 `#[tauri::command]` 却未登记到 generate_handler!，既误导前端以为可直接 invoke，
/// 又让「命令清单」与「已注册命令」两处口径不一；它不是对外接口，故去掉属性。
fn recent_load(app: AppHandle) -> RecentState {
    let dir = match config_dir(&app) {
        Ok(d) => d,
        Err(_) => return RecentState::default(),
    };
    store::load_or_default(&store::config_file(&dir, "recent.json"))
}

/// 最近列表（带 is_dir，读取时现算；失效路径保留，由前端展示置灰/清理）。
/// async + spawn_blocking：逐路径 metadata 不冻结主线程
#[tauri::command]
pub async fn recent_list(app: AppHandle) -> Vec<RecentEntry> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = recent_load(app);
        state.items.iter().map(|p| entry_of(p)).collect()
    })
    .await
    .unwrap_or_else(|e| {
        log::warn!("recent_list blocking task failed: {e}");
        Vec::new()
    })
}

#[tauri::command]
pub async fn recent_add(app: AppHandle, path: String) -> Result<(), ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = config_dir(&app)?;
        recent_add_tx(&dir, &path)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// recent_add 事务核心（锁内读—改—写；纯目录参数便于并发单测）
fn recent_add_tx(dir: &std::path::Path, path: &str) -> Result<(), ZiEditError> {
    let _tx = persistence_lock();
    let file = store::config_file(dir, "recent.json");
    let mut recent: RecentState = store::load(&file)?;
    let path = normalize_recent_path(path);
    recent.items.retain(|p| normalize_recent_path(p) != path);
    recent.items.insert(0, path);
    recent.items.truncate(RECENT_MAX);
    store::save(&file, &recent)
}

/// Windows 两种分隔符指向同一路径；其他平台的反斜杠可为合法文件名，保持原样。
fn normalize_recent_path(path: &str) -> String {
    if cfg!(windows) {
        path.replace('/', std::path::MAIN_SEPARATOR_STR)
    } else {
        path.to_string()
    }
}

/// 改名后原位替换最近与收藏中的完全相等路径。新路径已存在则只删除旧路径。
/// 不按目录前缀改写，配置写失败由调用方决定是否警告。
/// `case_only` 只在 Windows 使用：分隔符相同、仅大小写不同时仍要写回新拼写。
fn replace_record(items: &mut Vec<String>, from: &str, to: &str, case_only: bool) -> bool {
    let mut changed = false;
    let same = |left: &str, right: &str| {
        if case_only {
            left.eq_ignore_ascii_case(right)
        } else {
            left == right
        }
    };
    let mut seen_to = items.iter().any(|p| {
        let normalized = normalize_recent_path(p);
        same(&normalized, to) && !same(&normalized, from)
    });
    items.retain(|p| {
        if !same(&normalize_recent_path(p), from) {
            return true;
        }
        changed = true;
        if seen_to {
            return false;
        }
        seen_to = true;
        true
    });
    for item in items.iter_mut() {
        if same(&normalize_recent_path(item), from) {
            *item = to.to_string();
        }
    }
    changed
}

fn paths_rename_records_tx(dir: &std::path::Path, from: &str, to: &str) -> Result<(), ZiEditError> {
    let _tx = persistence_lock();
    let from = normalize_recent_path(from);
    let to = normalize_recent_path(to);
    if from == to {
        return Ok(());
    }
    let case_only = cfg!(windows) && from.eq_ignore_ascii_case(&to);
    let recent_file = store::config_file(dir, "recent.json");
    let mut recent: RecentState = store::load(&recent_file)?;
    if replace_record(&mut recent.items, &from, &to, case_only) {
        store::save(&recent_file, &recent)?;
    }
    let fav_file = store::config_file(dir, "favorites.json");
    let mut fav: FavoritesState = store::load(&fav_file)?;
    let mut changed = replace_record(&mut fav.items, &from, &to, case_only);
    for group in &mut fav.groups {
        changed |= replace_record(&mut group.items, &from, &to, case_only);
    }
    if changed {
        store::save(&fav_file, &fav)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn paths_rename_records(
    app: AppHandle,
    from: String,
    to: String,
) -> Result<(), ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = config_dir(&app)?;
        paths_rename_records_tx(&dir, &from, &to)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 最近：移除指定条目（单条/批量共用）
#[tauri::command]
pub async fn recent_remove(app: AppHandle, paths: Vec<String>) -> Result<(), ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = config_dir(&app)?;
        let _tx = persistence_lock();
        let file = store::config_file(&dir, "recent.json");
        let mut recent: RecentState = store::load(&file)?;
        // 与 recent_add 同口径：先归一分隔符再比较（同一文件的 "/" 与 "\\" 两种拼写视为同一条）
        let wanted: Vec<String> = paths.iter().map(|p| normalize_recent_path(p)).collect();
        recent.items.retain(|p| !wanted.contains(p));
        store::save(&file, &recent)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 最近：清空（不影响收藏）。纯写也入队：与 add/remove 的读改写并发时，
/// 若不持锁，clear 的落盘可能被持有旧列表的并发事务写回覆盖。
#[tauri::command]
pub async fn recent_clear(app: AppHandle) -> Result<(), ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = config_dir(&app)?;
        let _tx = persistence_lock();
        store::save(
            &store::config_file(&dir, "recent.json"),
            &RecentState::default(),
        )
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

fn favorites_view(state: &FavoritesState) -> FavoritesView {
    FavoritesView {
        items: state.items.iter().map(|p| entry_of(p)).collect(),
        groups: state
            .groups
            .iter()
            .map(|g| FavGroupView {
                name: g.name.clone(),
                items: g.items.iter().map(|p| entry_of(p)).collect(),
            })
            .collect(),
    }
}

fn favorites_load_state(app: &AppHandle) -> Result<(PathBuf, FavoritesState), ZiEditError> {
    let dir = config_dir(app)?;
    let file = store::config_file(&dir, "favorites.json");
    let state: FavoritesState = store::load(&file)?;
    Ok((file, state))
}

/// 收藏列表（未分组 + 分组，均带 is_dir）。
/// async + spawn_blocking：逐路径 metadata 不冻结主线程
#[tauri::command]
pub async fn favorites_list(app: AppHandle) -> FavoritesView {
    tauri::async_runtime::spawn_blocking(move || match favorites_load_state(&app) {
        Ok((_, state)) => favorites_view(&state),
        Err(_) => favorites_view(&FavoritesState::default()),
    })
    .await
    .unwrap_or_else(|e| {
        log::warn!("favorites_list blocking task failed: {e}");
        favorites_view(&FavoritesState::default())
    })
}

/// 星标切换：未分组↔移除；在组内则从组内移除
#[tauri::command]
pub async fn favorites_toggle(app: AppHandle, path: String) -> Result<FavoritesView, ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = config_dir(&app)?;
        favorites_toggle_tx(&dir, &path)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// favorites_toggle 事务核心（锁内读—改—写；纯目录参数便于并发单测）
fn favorites_toggle_tx(dir: &std::path::Path, path: &str) -> Result<FavoritesView, ZiEditError> {
    let _tx = persistence_lock();
    let file = store::config_file(dir, "favorites.json");
    let mut fav: FavoritesState = store::load(&file)?;
    let wanted = normalize_recent_path(path);
    if let Some(pos) = fav
        .items
        .iter()
        .enumerate()
        .find(|(_, p)| **p == wanted)
        .map(|(pos, _)| pos)
    {
        fav.items.remove(pos);
    } else if let Some(g) = fav.groups.iter_mut().find(|g| g.items.contains(&wanted)) {
        g.items.retain(|p| *p != wanted);
    } else {
        fav.items.push(wanted);
    }
    store::save(&file, &fav)?;
    Ok(favorites_view(&fav))
}

/// 新建收藏组（重名直接复用）
#[tauri::command]
pub async fn favorites_group_add(
    app: AppHandle,
    name: String,
) -> Result<FavoritesView, ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        let _tx = persistence_lock();
        let (file, mut fav) = favorites_load_state(&app)?;
        if !name.is_empty() && !fav.groups.iter().any(|g| g.name == name) {
            fav.groups.push(FavGroup {
                name,
                items: Vec::new(),
            });
            store::save(&file, &fav)?;
        }
        Ok(favorites_view(&fav))
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 解散收藏组：成员回到未分组（去重）
#[tauri::command]
pub async fn favorites_group_remove(
    app: AppHandle,
    name: String,
) -> Result<FavoritesView, ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        let _tx = persistence_lock();
        let (file, mut fav) = favorites_load_state(&app)?;
        if let Some(pos) = fav.groups.iter().position(|g| g.name == name) {
            let g = fav.groups.remove(pos);
            for p in g.items {
                if !fav.items.contains(&p) {
                    fav.items.push(p);
                }
            }
            store::save(&file, &fav)?;
        }
        Ok(favorites_view(&fav))
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 移动收藏条目到组（group=None 表示移回未分组）
#[tauri::command]
pub async fn favorites_move(
    app: AppHandle,
    path: String,
    group: Option<String>,
) -> Result<FavoritesView, ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        let _tx = persistence_lock();
        let (file, mut fav) = favorites_load_state(&app)?;
        let path = normalize_recent_path(&path);
        fav.items.retain(|p| *p != path);
        for g in &mut fav.groups {
            g.items.retain(|p| *p != path);
        }
        match group {
            Some(name) => {
                let g = fav
                    .groups
                    .iter_mut()
                    .find(|g| g.name == name)
                    .ok_or_else(|| {
                        ZiEditError::Msg(format!("Favorite group not found: {}", name))
                    })?;
                g.items.push(path.clone());
            }
            None => fav.items.push(path),
        }
        store::save(&file, &fav)?;
        Ok(favorites_view(&fav))
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}
pub mod search;

#[cfg(test)]
mod tests {
    use super::*;

    /// FIFO / 设备不是普通文件：嗅探内容前立即拒绝；目录仍返回原错误；符号链接到普通文件照常打开。
    /// 测试先以读写方式占住 FIFO（不阻塞）——若拒绝逻辑回归，嗅探读到 EOF 而不是把测试挂死。
    #[cfg(unix)]
    #[test]
    fn open_file_rejects_fifo_before_sniffing() {
        let dir = temp_dir("open-fifo");
        let fifo = dir.join("pipe");
        let status = std::process::Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .unwrap();
        assert!(status.success());
        let _holder = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&fifo)
            .unwrap();
        let err = match open_file_core(fifo.to_str().unwrap()) {
            Err(err) => err,
            Ok(_) => panic!("FIFO 必须被拒绝"),
        };
        assert!(err.to_string().contains("not a regular file"), "{err}");
        assert_eq!(
            open_file_core(dir.to_str().unwrap())
                .unwrap_err()
                .to_string(),
            "This is a directory"
        );
        std::fs::write(dir.join("real.txt"), b"hello").unwrap();
        std::os::unix::fs::symlink(dir.join("real.txt"), dir.join("link.txt")).unwrap();
        let linked = open_file_core(dir.join("link.txt").to_str().unwrap()).unwrap();
        assert_eq!(linked.len, 5);
        drop(_holder);
        std::fs::remove_dir_all(dir).unwrap();
    }

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ZiEdit-mod-{}-{}-{}",
            tag,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Windows 不同入口的路径分隔符不同，入列后仍只能保留一条。
    #[cfg(windows)]
    #[test]
    fn recent_add_normalizes_path_separators() {
        let dir = temp_dir("recent-separators");
        recent_add_tx(&dir, "E:/x/y.md").unwrap();
        recent_add_tx(&dir, r"E:\x\y.md").unwrap();
        let state: RecentState = store::load_or_default(&store::config_file(&dir, "recent.json"));
        assert_eq!(state.items, vec![r"E:\x\y.md"]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// recent.json 读取失败（独占共享模式制造）时读改写中止：命令报错、原文件逐字节不变，
    /// 不把默认值（仅含新路径）写回去覆盖用户的最近列表。
    #[cfg(windows)]
    #[test]
    fn recent_add_aborts_when_existing_list_cannot_be_read() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = temp_dir("recent-locked");
        recent_add_tx(&dir, "E:/keep/a.md").unwrap();
        let file = store::config_file(&dir, "recent.json");
        let before = std::fs::read(&file).unwrap();
        let _guard = std::fs::OpenOptions::new()
            .write(true)
            .share_mode(0)
            .open(&file)
            .unwrap();
        assert!(recent_add_tx(&dir, "E:/new/b.md").is_err());
        drop(_guard);
        assert_eq!(std::fs::read(&file).unwrap(), before);
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// 并发 recent_add 不丢更新——读改写整体事务串行锁回归
    /// （否则两个并发请求同读旧 JSON 各自写回，丢对方条目）
    #[test]
    fn concurrent_recent_add_keeps_all() {
        let dir = temp_dir("recent-concurrent");
        let n = 32; // < RECENT_MAX(50)，排除截断干扰
        std::thread::scope(|s| {
            for i in 0..n {
                let dir = &dir;
                s.spawn(move || recent_add_tx(dir, &format!("f{i}.txt")).unwrap());
            }
        });
        let state: RecentState = store::load_or_default(&store::config_file(&dir, "recent.json"));
        assert_eq!(state.items.len(), n, "并发 recent_add 不得丢更新");
        for i in 0..n {
            assert!(state.items.contains(&format!("f{i}.txt")));
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// 并发 favorites_toggle 不丢更新（每条目恰好切换一次，全部入列）
    #[test]
    fn concurrent_favorites_toggle_keeps_all() {
        let dir = temp_dir("favorites-concurrent");
        let n = 16;
        std::thread::scope(|s| {
            for i in 0..n {
                let dir = &dir;
                s.spawn(move || favorites_toggle_tx(dir, &format!("g{i}.txt")).unwrap());
            }
        });
        let fav: FavoritesState =
            store::load_or_default(&store::config_file(&dir, "favorites.json"));
        assert_eq!(fav.items.len(), n, "并发 favorites_toggle 不得丢更新");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn rename_records_replaces_exact_path_without_duplicates() {
        let dir = temp_dir("rename-records");
        recent_add_tx(&dir, "E:/keep/other.txt").unwrap();
        recent_add_tx(&dir, "E:/notes/child.txt").unwrap();
        recent_add_tx(&dir, "E:/notes").unwrap();
        favorites_toggle_tx(&dir, "E:/notes").unwrap();
        favorites_toggle_tx(&dir, "E:/notes-old").unwrap();
        {
            let _tx = persistence_lock();
            let file = store::config_file(&dir, "favorites.json");
            let mut fav: FavoritesState = store::load(&file).unwrap();
            fav.groups.push(FavGroup {
                name: "work".into(),
                items: vec![
                    "E:/notes".into(),
                    "E:/notes-old".into(),
                    "E:/notes/child.txt".into(),
                ],
            });
            store::save(&file, &fav).unwrap();
        }
        paths_rename_records_tx(&dir, "E:/notes", "E:/notes-old").unwrap();
        let recent: RecentState = store::load_or_default(&store::config_file(&dir, "recent.json"));
        let norm = |p: &String| normalize_recent_path(p);
        assert!(
            !recent
                .items
                .iter()
                .any(|p| norm(p) == norm(&"E:/notes".to_string()))
        );
        assert!(
            recent
                .items
                .iter()
                .any(|p| norm(p) == norm(&"E:/notes-old".to_string()))
        );
        assert!(
            recent
                .items
                .iter()
                .any(|p| norm(p) == norm(&"E:/notes/child.txt".to_string()))
        );
        let fav: FavoritesState =
            store::load_or_default(&store::config_file(&dir, "favorites.json"));
        let norm = |p: &String| normalize_recent_path(p);
        assert_eq!(
            fav.items
                .iter()
                .filter(|p| norm(p) == norm(&"E:/notes-old".to_string()))
                .count(),
            1
        );
        assert!(
            !fav.items
                .iter()
                .any(|p| norm(p) == norm(&"E:/notes".to_string()))
        );
        assert_eq!(
            fav.groups[0]
                .items
                .iter()
                .filter(|p| norm(p) == norm(&"E:/notes-old".to_string()))
                .count(),
            1
        );
        assert!(
            fav.groups[0]
                .items
                .iter()
                .any(|p| norm(p) == norm(&"E:/notes/child.txt".to_string()))
        );
        paths_rename_records_tx(&dir, "E:/notes-old", "E:/Notes-Old").unwrap();
        let recent: RecentState = store::load_or_default(&store::config_file(&dir, "recent.json"));
        // Unix 分隔符不归一（normalize_recent_path 仅 Windows 替换为反斜杠）——查找针线与期望值
        // 须按平台取 to 的规范化拼写；两平台替换后的条目都恰为该值。
        let renamed = if cfg!(windows) {
            "E:\\Notes-Old"
        } else {
            "E:/Notes-Old"
        };
        let stored = recent
            .items
            .iter()
            .find(|p| norm(p).eq_ignore_ascii_case(renamed))
            .cloned();
        assert_eq!(stored.as_deref(), Some(renamed));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// 用户显式锁定的路由（routeLocked）必须随会话落盘。
    /// TS 侧新增该字段而 Rust TabState 无对应字段时：session_save 反序列化后
    /// 写回结构体，未知字段被 serde 丢弃——重启即丢锁，视图菜单所选路由失效。
    #[test]
    fn session_route_locked_roundtrips_through_json() {
        use crate::kind_detect::ViewRoute;
        let session = SessionState {
            tabs: vec![TabState {
                path: r"E:\x\a.docx".into(),
                route: ViewRoute::Text,
                language: None,
                scroll: 88.0,
                bookmarks: vec![],
                draft_seal_id: None,
                draft_content: None,
                route_locked: true,
                md_mode: Some("wysiwyg".into()),
                wrap: Some(true),
            }],
            active_index: 0,
        };
        let json = serde_json::to_string(&session).unwrap();
        assert!(
            json.contains("\"routeLocked\":true"),
            "会话序列化必须带 routeLocked:真（Rust 字段与 TS 对齐）: {json}"
        );
        let back: SessionState = serde_json::from_str(&json).unwrap();
        assert!(back.tabs[0].route_locked, "反序列化必须保留锁定");
        assert_eq!(back.tabs[0].md_mode.as_deref(), Some("wysiwyg"));
        assert_eq!(back.tabs[0].wrap, Some(true), "软换行标记必须随会话保留");
        for (input, expected) in [("false", None), ("\"split\"", Some("split"))] {
            let legacy = json.replace("\"wysiwyg\"", input);
            let decoded: SessionState = serde_json::from_str(&legacy).unwrap();
            assert_eq!(decoded.tabs[0].md_mode.as_deref(), expected);
        }
        // 旧会话缺字段：默认 false，不得凭空上锁
        let legacy: SessionState = serde_json::from_str(
            r#"{"tabs":[{"path":"E:\\x\\a.docx","route":"rich","language":null,"scroll":0,"bookmarks":[]}],"activeIndex":0}"#,
        )
        .unwrap();
        assert!(!legacy.tabs[0].route_locked);
        assert_eq!(legacy.tabs[0].wrap, None, "旧会话缺 wrap 字段按关兼容");
    }

    /// 失效符号链接等不可跟随条目不得拖垮整个目录列表：正常条目照常返回。
    #[test]
    fn read_dir_summary_tolerates_broken_symlink() {
        let dir = temp_dir("read-dir-broken-link");
        std::fs::write(dir.join("ok.txt"), b"ok").unwrap();
        let target = dir.join("missing-target.txt");
        let link = dir.join("broken-link.txt");
        #[cfg(windows)]
        let created = std::os::windows::fs::symlink_file(&target, &link).is_ok();
        #[cfg(unix)]
        let created = std::os::unix::fs::symlink(&target, &link).is_ok();
        let summary = read_dir_summary(dir.to_str().unwrap()).unwrap();
        assert!(
            summary.entries.iter().any(|entry| entry.name == "ok.txt"),
            "正常条目必须照常列出"
        );
        if created {
            assert!(
                summary
                    .entries
                    .iter()
                    .any(|entry| entry.name == "broken-link.txt"),
                "失效链接应回退 symlink_metadata 继续展示"
            );
        } else {
            eprintln!("跳过符号链接断言：当前环境无权创建符号链接");
        }

        // 文件名无法转 UTF-8 的异常项在 Unix 上可构造，必须跳过而非整目录报错
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStrExt;
            let bad = std::ffi::OsStr::from_bytes(b"bad-\xff.txt");
            match std::fs::write(dir.join(bad), b"x") {
                Ok(()) => {
                    let summary = read_dir_summary(dir.to_str().unwrap()).unwrap();
                    assert_eq!(summary.skipped_count, 1, "非法 UTF-8 文件名必须计入跳过数");
                    assert!(summary.entries.iter().any(|entry| entry.name == "ok.txt"));
                }
                // macOS 文件 API 以 EILSEQ 拒绝非 UTF-8 文件名，无法构造此夹具；其他错误仍是测试失败。
                Err(error) if cfg!(target_os = "macos") && error.raw_os_error() == Some(92) => {
                    eprintln!("跳过非 UTF-8 文件名断言：macOS 无法创建该夹具");
                }
                Err(error) => panic!("无法构造非 UTF-8 文件名夹具: {error}"),
            }
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// 单条缺失文件只判 false，整批二进制嗅探不失败。
    #[test]
    fn content_binary_failure_is_false_for_that_index_only() {
        let dir = temp_dir("content-binary-missing");
        let ok = dir.join("ok.txt");
        std::fs::write(&ok, b"plain text, no nul bytes").unwrap();
        let flags = content_binary_flags(&[
            ok.to_string_lossy().into_owned(),
            dir.join("missing.bin").to_string_lossy().into_owned(),
            r"\\.\PhysicalDrive0".to_string(),
        ]);
        assert_eq!(flags, vec![false, false, false]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// 未来或未知的会话路由名必须降级为 Text，不得触发整份 session.json 被隔离丢失。
    #[test]
    fn session_unknown_route_falls_back_to_text() {
        let json = r#"{
            "tabs": [
                {"path": "a.txt", "route": "future-route", "language": null, "scroll": 0, "bookmarks": []},
                {"path": "b.png", "route": "image", "language": null, "scroll": 0, "bookmarks": []},
                {"path": "c.txt", "route": 123, "language": null, "scroll": 0, "bookmarks": []}
            ],
            "activeIndex": 0
        }"#;
        let session: SessionState =
            serde_json::from_str(json).expect("unknown route must not fail session load");
        assert_eq!(session.tabs.len(), 3);
        assert_eq!(session.tabs[0].route, ViewRoute::Text);
        assert_eq!(session.tabs[1].route, ViewRoute::Image);
        assert_eq!(session.tabs[2].route, ViewRoute::Text);
    }

    #[test]
    fn session_drafts_are_sealed_out_of_session_json_and_legacy_plaintext_migrates() {
        let dir = temp_dir("session-draft-seal");
        let legacy = SessionState {
            tabs: vec![TabState {
                path: "draft://1".into(),
                route: ViewRoute::Text,
                language: Some("Markdown".into()),
                scroll: 0.0,
                bookmarks: vec![1, 2],
                draft_seal_id: None,
                draft_content: Some("TOP-SECRET-DRAFT-BODY".into()),
                route_locked: false,
                md_mode: Some("wysiwyg".into()),
                wrap: None,
            }],
            active_index: 0,
        };
        let sealed = seal_session_drafts(&dir, &legacy).unwrap();
        assert!(sealed.tabs[0].draft_content.is_none());
        let seal_id = sealed.tabs[0]
            .draft_seal_id
            .clone()
            .expect("must assign draftSealId");
        let serialized = serde_json::to_string(&sealed).unwrap();
        assert!(
            !serialized.contains("TOP-SECRET-DRAFT-BODY"),
            "session.json 不得残留未命名草稿明文"
        );
        assert!(
            !serialized.contains("\"bookmarks\""),
            "已退役 bookmarks 字段不得再写出"
        );
        let restored = unseal_session_drafts(&dir, sealed);
        assert_eq!(
            restored.tabs[0].draft_content.as_deref(),
            Some("TOP-SECRET-DRAFT-BODY")
        );

        // 删除草稿后再保存：旧密封文件应自动回收
        let empty = SessionState::default();
        seal_session_drafts(&dir, &empty).unwrap();
        assert!(
            crate::file_engine::private_store::read_sealed_draft(&dir, &seal_id)
                .unwrap()
                .is_none()
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn unreadable_sealed_draft_is_quarantined_instead_of_deleted_by_the_next_save() {
        let dir = temp_dir("session-draft-quarantine");
        let seal_id = "broken-seal";
        crate::file_engine::private_store::write_sealed_draft(&dir, seal_id, "UNSAVED-BODY")
            .unwrap();
        let seal_path = dir
            .join("private_store")
            .join("drafts")
            .join(format!("{seal_id}.seal"));
        // 密文被改坏（或换了 Windows 用户）：解封必然失败。写入的是无魔数且不是合法 UTF-8 的字节——
        // Windows 下 DPAPI 解不开；Unix 没有 DPAPI、密封只是 0600 + 明文，但草稿读回时仍要求 UTF-8，非法字节同样判为读不出来
        std::fs::write(&seal_path, b"\xff\xfe-corrupted").unwrap();
        let restored = unseal_session_drafts(
            &dir,
            SessionState {
                tabs: vec![TabState {
                    path: "draft://1".into(),
                    route: ViewRoute::Text,
                    language: Some("Markdown".into()),
                    scroll: 0.0,
                    bookmarks: vec![],
                    draft_seal_id: Some(seal_id.into()),
                    draft_content: None,
                    route_locked: false,
                    md_mode: Some("wysiwyg".into()),
                    wrap: None,
                }],
                active_index: 0,
            },
        );
        assert!(restored.tabs[0].draft_content.is_none());
        let quarantined = dir
            .join("private_store")
            .join("drafts")
            .join(format!("{seal_id}.seal.unreadable"));
        assert!(quarantined.is_file(), "解封失败的原件必须改名隔离保留");
        // 前端还原出的空草稿触发自动保存：旧密封已不在 kept_ids 里，但隔离件不得被孤儿清理删除
        let mut next = restored;
        next.tabs[0].draft_content = Some(String::new());
        let saved = seal_session_drafts(&dir, &next).unwrap();
        assert!(
            crate::file_engine::private_store::read_sealed_draft(
                &dir,
                saved.tabs[0].draft_seal_id.as_deref().unwrap()
            )
            .unwrap()
            .is_some(),
            "自动保存写出了新的密封文件"
        );
        assert!(quarantined.is_file(), "下一次自动保存后隔离件仍在");
        std::fs::remove_dir_all(dir).unwrap();
    }
}
