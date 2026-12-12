//! dir_watch —— 目录变更监听引擎（侧边栏文件树实时同步）。
//!
//! 设计约束：零新增依赖、零递归监听。Windows 用已锁定的 `windows-sys` 绑定
//! （`FindFirstChangeNotificationW` + `WaitForMultipleObjects`）做事件驱动；
//! macOS / Linux 用同一状态机做非递归浅层签名轮询兜底。
//!
//! 安全边界：每个请求目录逐项过设备路径裁决，监听前 `symlink_metadata` 拒绝
//! 符号链接 / 重解析点，`bWatchSubtree = FALSE` 永不递归；目录硬上限 16
//! （外加 1 个停止事件句柄），切根 / 侧栏收起 / 窗口销毁 / 进程退出都释放全部句柄。
//!
//! 事件语义：变更目录先累积到集合（天然去重），静默 [`WATCH_DEBOUNCE_MS`] 后
//! 合并为一次 `ziedit://dir-changed` 推送；每次新变更重置防抖计时。
use crate::paths::reject_device_path;
use serde::Serialize;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

/// 同时监听的目录硬上限（句柄预算：至多 16 个目录通知 + 1 个停止事件）
pub const MAX_WATCHED_DIRS: usize = 16;
/// 尾部防抖窗口：静默该时长后才推送合并后的变更目录
pub const WATCH_DEBOUNCE_MS: u64 = 300;
/// 非 Windows 轮询周期（事件驱动不可用时以浅层签名差分兜底）。取 500ms：加上 300ms 防抖窗口，
/// 终端里的增、删、改名 1 秒内就能同步到文件树；每轮只读各目录的一层目录项，开销可以忽略。
#[cfg(not(windows))]
const POLL_INTERVAL_MS: u64 = 500;

/// 已通过设备路径 / 符号链接 / 目录校验的规范路径集合（长度 <= [`MAX_WATCHED_DIRS`]）
pub struct WatchedDirSet {
    pub dirs: Vec<PathBuf>,
}

/// 推送载荷：发生变更的目录规范路径列表
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirChangedEvent {
    pub dirs: Vec<String>,
}

/// 事件推送回调（引擎不直接依赖 Tauri，测试可注入收集器）
type EmitFn = Arc<dyn Fn(DirChangedEvent) + Send + Sync>;

/// Tauri 托管的监听会话状态。
pub struct DirWatchState {
    inner: Arc<Inner>,
}

impl Default for DirWatchState {
    fn default() -> Self {
        let state = Self {
            inner: Arc::new(Inner::default()),
        };
        state.register();
        state
    }
}

impl DirWatchState {
    /// 当前已挂监听的目录数（测试与诊断用）
    pub fn watched_dir_count(&self) -> usize {
        self.inner.watched_dir_count()
    }

    /// 释放本会话的全部句柄与后台线程（幂等）
    pub fn stop_all(&self) {
        self.inner.stop_all();
    }
}

struct Inner {
    session: Mutex<Option<Session>>,
}

/// 全局登记最近一次构造的状态：`RunEvent::Exit` 等无 `AppHandle` 可达的退出路径
/// 经 [`stop_all`] 统一释放。持有的是弱引用，状态随应用销毁自然失效。
static ACTIVE: Mutex<Option<Weak<Inner>>> = Mutex::new(None);

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    // 中毒只可能来自持锁临界区 panic；监听会话是纯句柄/线程簿记，取回内部值继续清理更安全
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Default for Inner {
    fn default() -> Self {
        Self {
            session: Mutex::new(None),
        }
    }
}

impl DirWatchState {
    fn register(&self) {
        *lock(&ACTIVE) = Some(Arc::downgrade(&self.inner));
    }
}

impl Inner {
    fn watched_dir_count(&self) -> usize {
        lock(&self.session)
            .as_ref()
            .map(|session| session.dirs.len())
            .unwrap_or(0)
    }

    fn stop_all(&self) {
        let session = lock(&self.session).take();
        if let Some(session) = session {
            session.stop_and_join();
        }
    }

    fn set(&self, dirs: Vec<PathBuf>, emit: EmitFn) -> Result<Vec<String>, String> {
        let mut slot = lock(&self.session);
        // 换监听集合先停旧 worker 并 join：旧 worker 退出前冲刷防抖窗口内的待发变更，
        // 旧句柄不泄漏，旧事件不可能晚于新集合到达
        if let Some(previous) = slot.take() {
            previous.stop_and_join();
        }
        if dirs.is_empty() {
            return Ok(Vec::new());
        }
        let stop = Arc::new(
            StopSignal::new().ok_or_else(|| "Failed to create dir watch stop event".to_string())?,
        );
        let worker_stop = Arc::clone(&stop);
        let worker_dirs = dirs.clone();
        // 启动屏障：worker 装好系统通知句柄后才让命令返回，调用方随后的第一次变更不会漏掉
        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        let join = std::thread::Builder::new()
            .name("ziedit-dir-watch".into())
            .spawn(move || worker(worker_dirs, worker_stop, emit, ready_tx))
            .map_err(|err| format!("Failed to start dir watch worker: {err}"))?;
        // 以实际挂上监听的目录为准：注册失败、全部失败或应答超时都不算已监听
        let registered = match ready_rx.recv_timeout(Duration::from_secs(2)) {
            Ok(registered) => registered,
            Err(_) => {
                stop.stop();
                let _ = join.join();
                return Err("Directory watch worker did not report readiness".to_string());
            }
        };
        if registered.is_empty() {
            stop.stop();
            let _ = join.join();
            return Err("Failed to register any directory watch".to_string());
        }
        let watched: Vec<String> = registered
            .iter()
            .map(|dir| crate::paths::display_path(dir))
            .collect();
        slot.replace(Session {
            dirs: registered,
            stop,
            join: Some(join),
        });
        Ok(watched)
    }
}

struct Session {
    dirs: Vec<PathBuf>,
    stop: Arc<StopSignal>,
    join: Option<std::thread::JoinHandle<()>>,
}

impl Session {
    fn stop_and_join(mut self) {
        self.stop.stop();
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
    }
}

/// 声明式同步监听目录集合（当前根 + 已展开子目录）。
///
/// 返回实际挂上监听的规范路径；`dirs` 为空即释放全部句柄。单条不可访问 /
/// 符号链接 / 非目录条目被跳过，设备路径整批拒绝。
pub fn watch(
    state: &DirWatchState,
    app: &tauri::AppHandle,
    dirs: Vec<String>,
) -> Result<Vec<String>, String> {
    use tauri::Emitter;

    let app = app.clone();
    let emit: EmitFn = Arc::new(move |event| {
        if let Err(err) = app.emit("ziedit://dir-changed", event) {
            log::warn!("[ZiEdit] 目录变更事件推送失败: {err}");
        }
    });
    watch_with_emitter(state, dirs, emit)
}

/// 释放全局登记的监听会话（幂等，任意线程可调用）。
pub fn stop_all() {
    let inner = lock(&ACTIVE).as_ref().and_then(Weak::upgrade);
    if let Some(inner) = inner {
        inner.stop_all();
    }
}

fn watch_with_emitter(
    state: &DirWatchState,
    dirs: Vec<String>,
    emit: EmitFn,
) -> Result<Vec<String>, String> {
    let watched = WatchedDirSet::build(dirs)?;
    state.inner.set(watched.dirs, emit)
}

impl WatchedDirSet {
    fn build(dirs: Vec<String>) -> Result<Self, String> {
        let mut out: Vec<PathBuf> = Vec::with_capacity(dirs.len().min(MAX_WATCHED_DIRS));
        for raw in dirs {
            reject_device_path(&raw).map_err(|err| err.to_string())?;
            let path = Path::new(&raw);
            let meta = match std::fs::symlink_metadata(path) {
                Ok(meta) => meta,
                Err(err) => {
                    log::warn!("[ZiEdit] 跳过不可访问的监听目录 {raw}: {err}");
                    continue;
                }
            };
            if !meta.is_dir() || is_link_like(&meta) {
                log::warn!("[ZiEdit] 跳过符号链接或非目录的监听请求: {raw}");
                continue;
            }
            let canonical = match std::fs::canonicalize(path) {
                Ok(canonical) => canonical,
                Err(err) => {
                    log::warn!("[ZiEdit] 监听目录规范化失败 {raw}: {err}");
                    continue;
                }
            };
            if out.len() < MAX_WATCHED_DIRS && !out.contains(&canonical) {
                out.push(canonical);
            }
        }
        Ok(Self { dirs: out })
    }
}

/// 符号链接 / Windows 重解析点（Junction 等）判决。
#[cfg(windows)]
fn is_link_like(meta: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;

    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
fn is_link_like(meta: &std::fs::Metadata) -> bool {
    meta.file_type().is_symlink()
}

/// 浅层签名条目：`(名称, 是否目录)`。修改时间与长度不进签名：保存已有文件只改内容，
/// 目录里没有增、删、改名，不该让轮询把它当成外部变更去刷新整棵文件树。
#[cfg(any(not(windows), test))]
type ShallowEntry = (std::ffi::OsString, bool);

/// 非递归浅层签名：仅直接子项，跳过符号链接子项；按名称排序保证可比。
#[cfg(any(not(windows), test))]
fn shallow_signature(dir: &Path) -> Vec<ShallowEntry> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return out;
    };
    for entry in entries.flatten() {
        let Ok(meta) = std::fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if is_link_like(&meta) {
            continue;
        }
        out.push((entry.file_name(), meta.is_dir()));
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

/// 平台无关的防抖收集：累积变更目录，静默窗口结束后一次性推送。
fn emit_pending(pending: &mut BTreeSet<PathBuf>, emit: &EmitFn) {
    if pending.is_empty() {
        return;
    }
    let dirs = pending
        .iter()
        .map(|dir| crate::paths::display_path(dir))
        .collect();
    pending.clear();
    emit(DirChangedEvent { dirs });
}

#[cfg(windows)]
fn worker(
    dirs: Vec<PathBuf>,
    stop: Arc<StopSignal>,
    emit: EmitFn,
    ready: std::sync::mpsc::Sender<Vec<PathBuf>>,
) {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{
        HANDLE, INVALID_HANDLE_VALUE, WAIT_FAILED, WAIT_OBJECT_0, WAIT_TIMEOUT,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_NOTIFY_CHANGE_DIR_NAME, FILE_NOTIFY_CHANGE_FILE_NAME, FindCloseChangeNotification,
        FindFirstChangeNotificationW, FindNextChangeNotification,
    };
    use windows_sys::Win32::System::Threading::{INFINITE, WaitForMultipleObjects};

    let mut watchers: Vec<(PathBuf, HANDLE)> = Vec::new();
    for dir in &dirs {
        let wide: Vec<u16> = dir
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        // bWatchSubtree = FALSE：严格单层，符号链接循环结构不可能被递归拖入
        let handle = unsafe {
            FindFirstChangeNotificationW(
                wide.as_ptr(),
                0,
                FILE_NOTIFY_CHANGE_FILE_NAME | FILE_NOTIFY_CHANGE_DIR_NAME,
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            log::warn!("[ZiEdit] 目录监听句柄创建失败，已跳过: {}", dir.display());
        } else {
            watchers.push((dir.clone(), handle));
        }
    }
    // 就绪应答携带实际注册成功的目录；全部失败时为空集，调用方据此返回错误
    let registered: Vec<PathBuf> = watchers.iter().map(|(dir, _)| dir.clone()).collect();
    let _ = ready.send(registered);
    if watchers.is_empty() {
        return;
    }

    let mut handles: Vec<HANDLE> = Vec::with_capacity(watchers.len() + 1);
    handles.push(stop.handle());
    handles.extend(watchers.iter().map(|(_, handle)| *handle));

    let mut pending: BTreeSet<PathBuf> = BTreeSet::new();
    let mut deadline: Option<Instant> = None;
    loop {
        let timeout = match deadline {
            Some(at) => at
                .saturating_duration_since(Instant::now())
                .as_millis()
                .min(u32::MAX as u128) as u32,
            None => INFINITE,
        };
        let signaled =
            unsafe { WaitForMultipleObjects(handles.len() as u32, handles.as_ptr(), 0, timeout) };
        if signaled == WAIT_OBJECT_0 {
            // 停止事件（人工重置）：先冲刷防抖窗口内的待发目录，再释放句柄退出
            emit_pending(&mut pending, &emit);
            break;
        }
        if signaled == WAIT_TIMEOUT {
            if deadline.take().is_some() {
                emit_pending(&mut pending, &emit);
            }
            continue;
        }
        if signaled == WAIT_FAILED {
            log::warn!("[ZiEdit] 目录监听等待失败，后台线程退出");
            break;
        }
        if signaled > WAIT_OBJECT_0 && signaled <= WAIT_OBJECT_0 + watchers.len() as u32 {
            let index = (signaled - WAIT_OBJECT_0 - 1) as usize;
            pending.insert(watchers[index].0.clone());
            // 目录被删除等情况下重新装填会失败：关掉该句柄并从等待集移除，
            // 否则它会保持已触发状态，形成每 300ms 空转推送的死循环
            let rearmed = unsafe { FindNextChangeNotification(watchers[index].1) };
            if rearmed == 0 {
                log::warn!(
                    "[ZiEdit] 目录监听失效，停止监听: {}",
                    watchers[index].0.display()
                );
                unsafe {
                    FindCloseChangeNotification(watchers[index].1);
                }
                watchers.remove(index);
                handles.remove(index + 1);
            }
            deadline = Some(Instant::now() + Duration::from_millis(WATCH_DEBOUNCE_MS));
        }
    }
    for (_, handle) in watchers {
        unsafe {
            FindCloseChangeNotification(handle);
        }
    }
}

#[cfg(not(windows))]
fn worker(
    dirs: Vec<PathBuf>,
    stop: Arc<StopSignal>,
    emit: EmitFn,
    ready: std::sync::mpsc::Sender<Vec<PathBuf>>,
) {
    use std::collections::HashMap;

    let mut previous: HashMap<PathBuf, Vec<ShallowEntry>> = HashMap::new();
    for dir in &dirs {
        previous.insert(dir.clone(), shallow_signature(dir));
    }
    // 轮询没有逐目录注册句柄，全部请求目录都算已监听
    let _ = ready.send(dirs.clone());

    let mut pending: BTreeSet<PathBuf> = BTreeSet::new();
    let mut deadline: Option<Instant> = None;
    loop {
        // 有未推送变更时缩短轮询步长，让防抖窗口内的新变更能重置计时
        let wait = if pending.is_empty() {
            Duration::from_millis(POLL_INTERVAL_MS)
        } else {
            Duration::from_millis(100)
        };
        if stop.wait(wait) {
            emit_pending(&mut pending, &emit);
            break;
        }
        let mut changed = false;
        for dir in &dirs {
            let signature = shallow_signature(dir);
            let differs = previous
                .get(dir)
                .map(|old| *old != signature)
                .unwrap_or(true);
            if differs {
                previous.insert(dir.clone(), signature);
                pending.insert(dir.clone());
                changed = true;
            }
        }
        if changed {
            deadline = Some(Instant::now() + Duration::from_millis(WATCH_DEBOUNCE_MS));
            continue;
        }
        if !pending.is_empty() && deadline.is_some_and(|at| Instant::now() >= at) {
            emit_pending(&mut pending, &emit);
            deadline = None;
        }
    }
}

#[cfg(windows)]
struct StopSignal {
    handle: windows_sys::Win32::Foundation::HANDLE,
}

#[cfg(windows)]
// 内核事件句柄跨线程使用是 Win32 的既定语义
unsafe impl Send for StopSignal {}

#[cfg(windows)]
unsafe impl Sync for StopSignal {}

#[cfg(windows)]
impl StopSignal {
    fn new() -> Option<Self> {
        use windows_sys::Win32::System::Threading::CreateEventW;

        // 人工重置（bManualReset = TRUE）、初始未触发（bInitialState = FALSE）
        let handle = unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) };
        if handle.is_null() {
            log::warn!("[ZiEdit] 目录监听停止事件创建失败");
            None
        } else {
            Some(Self { handle })
        }
    }

    fn handle(&self) -> windows_sys::Win32::Foundation::HANDLE {
        self.handle
    }

    fn stop(&self) {
        unsafe {
            windows_sys::Win32::System::Threading::SetEvent(self.handle);
        }
    }
}

#[cfg(windows)]
impl Drop for StopSignal {
    fn drop(&mut self) {
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.handle);
        }
    }
}

#[cfg(not(windows))]
struct StopSignal {
    stopped: Mutex<bool>,
    signal: std::sync::Condvar,
}

#[cfg(not(windows))]
impl StopSignal {
    fn new() -> Option<Self> {
        Some(Self {
            stopped: Mutex::new(false),
            signal: std::sync::Condvar::new(),
        })
    }

    fn stop(&self) {
        *lock(&self.stopped) = true;
        self.signal.notify_all();
    }

    /// 等待至多 `timeout`；返回是否已请求停止。
    fn wait(&self, timeout: Duration) -> bool {
        let guard = lock(&self.stopped);
        if *guard {
            return true;
        }
        let (guard, _) = self
            .signal
            .wait_timeout(guard, timeout)
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ZiEdit-dir-watch-{}-{}-{}",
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

    fn collector() -> (EmitFn, mpsc::Receiver<DirChangedEvent>) {
        let (tx, rx) = mpsc::channel();
        let emit: EmitFn = Arc::new(move |event| {
            let _ = tx.send(event);
        });
        (emit, rx)
    }

    fn canonical_strings(dirs: &[String]) -> Vec<String> {
        dirs.iter()
            .map(|dir| crate::paths::display_path(&std::fs::canonicalize(dir).unwrap()))
            .collect()
    }

    /// 30 个合法目录请求按传入顺序截断到硬上限 16，返回的就是前 16 个规范路径。
    #[test]
    fn caps_watched_dirs_at_sixteen_in_order() {
        let root = temp_dir("cap");
        let mut requested = Vec::new();
        for index in 0..30 {
            let dir = root.join(format!("d{index:02}"));
            std::fs::create_dir_all(&dir).unwrap();
            requested.push(dir.to_string_lossy().into_owned());
        }
        let state = DirWatchState::default();
        let (emit, _rx) = collector();
        let watched = watch_with_emitter(&state, requested.clone(), emit).unwrap();
        assert_eq!(watched.len(), MAX_WATCHED_DIRS);
        assert_eq!(watched, canonical_strings(&requested[..MAX_WATCHED_DIRS]));
        state.stop_all();
        assert_eq!(state.watched_dir_count(), 0);
        std::fs::remove_dir_all(root).unwrap();
    }

    /// 符号链接 / Junction 形式的目录请求被跳过，绝不进入监听集合。
    #[test]
    fn skips_symlinked_dirs() {
        let root = temp_dir("symlink");
        let real = root.join("real");
        std::fs::create_dir_all(&real).unwrap();
        let link = root.join("loop");
        #[cfg(windows)]
        let created = std::os::windows::fs::symlink_dir(&root, &link).is_ok();
        #[cfg(unix)]
        let created = std::os::unix::fs::symlink(&root, &link).is_ok();
        if !created {
            eprintln!("跳过符号链接断言：当前环境无权创建符号链接");
            std::fs::remove_dir_all(root).unwrap();
            return;
        }
        let state = DirWatchState::default();
        let (emit, _rx) = collector();
        let watched =
            watch_with_emitter(&state, vec![link.to_string_lossy().into_owned()], emit).unwrap();
        assert!(watched.is_empty(), "符号链接目录不得挂上监听");
        state.stop_all();
        assert_eq!(state.watched_dir_count(), 0);
        std::fs::remove_dir_all(root).unwrap();
    }

    /// 设备路径整批拒绝。
    #[test]
    fn rejects_device_path() {
        let state = DirWatchState::default();
        let (emit, _rx) = collector();
        let error =
            watch_with_emitter(&state, vec![r"\\.\PhysicalDrive0".to_string()], emit).unwrap_err();
        assert!(!error.is_empty());
        assert_eq!(state.watched_dir_count(), 0);
    }

    /// 空集合立即释放；重新监听在 stop_all 之后仍然可用。
    #[test]
    fn empty_request_stops_and_rewatch_works() {
        let root = temp_dir("rewatch");
        let state = DirWatchState::default();
        let (emit, _rx) = collector();
        assert!(
            watch_with_emitter(&state, Vec::new(), emit)
                .unwrap()
                .is_empty()
        );
        assert_eq!(state.watched_dir_count(), 0);

        let (emit, _rx) = collector();
        let watched =
            watch_with_emitter(&state, vec![root.to_string_lossy().into_owned()], emit).unwrap();
        assert_eq!(watched.len(), 1);
        assert_eq!(state.watched_dir_count(), 1);
        state.stop_all();
        assert_eq!(state.watched_dir_count(), 0, "stop_all 后句柄计数归零");

        let (emit, _rx) = collector();
        let watched =
            watch_with_emitter(&state, vec![root.to_string_lossy().into_owned()], emit).unwrap();
        assert_eq!(watched.len(), 1, "stop 之后可重新建立监听");
        state.stop_all();
        std::fs::remove_dir_all(root).unwrap();
    }

    /// Windows 事件驱动：真实新建文件在防抖窗口内合并为一次变更事件。
    #[cfg(windows)]
    #[test]
    fn emits_debounced_change_event() {
        let root = temp_dir("change");
        let state = DirWatchState::default();
        let (emit, rx) = collector();
        let watched =
            watch_with_emitter(&state, vec![root.to_string_lossy().into_owned()], emit).unwrap();
        assert_eq!(watched.len(), 1);
        let watched_dir = watched[0].clone();

        std::fs::write(root.join("first.txt"), b"a").unwrap();
        let first = rx
            .recv_timeout(Duration::from_secs(3))
            .expect("新建文件后 3s 内应收到目录变更事件");
        assert!(first.dirs.contains(&watched_dir));

        // 两次快速新建落在同一防抖窗口：只允许一次合并推送
        std::fs::write(root.join("second.txt"), b"b").unwrap();
        std::thread::sleep(Duration::from_millis(20));
        std::fs::write(root.join("third.txt"), b"c").unwrap();
        let merged = rx
            .recv_timeout(Duration::from_secs(3))
            .expect("第二次新建后 3s 内应收到目录变更事件");
        assert!(merged.dirs.contains(&watched_dir));
        assert!(
            rx.recv_timeout(Duration::from_millis(1200)).is_err(),
            "同一防抖窗口内的两次变更应合并为一次事件"
        );

        state.stop_all();
        assert_eq!(state.watched_dir_count(), 0);
        std::fs::remove_dir_all(root).unwrap();
    }

    /// 非 Windows 轮询使用的浅层签名对新增 / 重命名 / 删除敏感。
    #[test]
    fn shallow_signature_detects_create_rename_delete() {
        let root = temp_dir("signature");
        let baseline = shallow_signature(&root);

        std::fs::write(root.join("a.txt"), b"x").unwrap();
        let after_create = shallow_signature(&root);
        assert_ne!(baseline, after_create, "新建文件必须改变签名");

        std::fs::rename(root.join("a.txt"), root.join("b.txt")).unwrap();
        let after_rename = shallow_signature(&root);
        assert_ne!(after_create, after_rename, "重命名必须改变签名");
        assert_ne!(baseline, after_rename);

        std::fs::remove_file(root.join("b.txt")).unwrap();
        assert_eq!(shallow_signature(&root), baseline, "删除后回到基线签名");
        // 保存正文：只改内容（长度与修改时间都会变），签名不变
        std::fs::write(root.join("c.txt"), b"first").unwrap();
        let saved = shallow_signature(&root);
        std::fs::write(root.join("c.txt"), b"a much longer second version").unwrap();
        assert_eq!(shallow_signature(&root), saved, "保存已有文件不改变签名");
        // 同名条目由文件变成目录：类型变了，签名必须变
        std::fs::remove_file(root.join("c.txt")).unwrap();
        std::fs::create_dir(root.join("c.txt")).unwrap();
        assert_ne!(shallow_signature(&root), saved, "文件变目录必须改变签名");
        std::fs::remove_dir_all(root).unwrap();
    }

    /// 防抖窗口内更换监听集合：旧目录尚未推送的变更必须在旧 worker 退出前冲刷。
    #[cfg(windows)]
    #[test]
    fn switching_watch_set_flushes_pending_debounce() {
        let root = temp_dir("flush");
        let first = root.join("first");
        let second = root.join("second");
        std::fs::create_dir_all(&first).unwrap();
        std::fs::create_dir_all(&second).unwrap();
        let state = DirWatchState::default();
        let (emit, rx) = collector();
        let watched =
            watch_with_emitter(&state, vec![first.to_string_lossy().into_owned()], emit).unwrap();
        let first_watched = watched[0].clone();

        std::fs::write(first.join("created.txt"), b"x").unwrap();
        // 给后台线程时间观察到变更（仍未到防抖截止），随后在窗口内更换集合
        std::thread::sleep(Duration::from_millis(250));
        let (emit, _rx) = collector();
        watch_with_emitter(&state, vec![second.to_string_lossy().into_owned()], emit).unwrap();

        let flushed = rx
            .recv_timeout(Duration::from_secs(2))
            .expect("切换监听集合时旧目录的待发变更必须冲刷");
        assert!(flushed.dirs.contains(&first_watched));
        state.stop_all();
        assert_eq!(state.watched_dir_count(), 0);
        std::fs::remove_dir_all(root).unwrap();
    }

    /// 句柄注册失败的目录不算已监听：部分失败只报成功项，全部失败返回错误。
    #[cfg(windows)]
    #[test]
    fn failed_handle_registration_is_not_reported_as_watched() {
        let root = temp_dir("register");
        let real = root.join("real");
        std::fs::create_dir_all(&real).unwrap();
        let missing = root.join("missing");
        let state = DirWatchState::default();

        let (emit, _rx) = collector();
        let watched = state
            .inner
            .set(vec![real.clone(), missing.clone()], emit)
            .unwrap();
        assert_eq!(watched, vec![crate::paths::display_path(&real)]);
        assert_eq!(state.watched_dir_count(), 1);
        state.stop_all();

        let (emit, _rx) = collector();
        let error = state.inner.set(vec![missing], emit).unwrap_err();
        assert!(!error.is_empty());
        assert_eq!(state.watched_dir_count(), 0);
        std::fs::remove_dir_all(root).unwrap();
    }
}
