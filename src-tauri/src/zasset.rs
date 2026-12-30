//! Revocable session scope, independent of Tauri's append-only asset scope.
use crate::error::ZiEditError;
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
};

/// 授权根（规范路径）与授权时判定的「是否目录」。目录标记随表项缓存：读盘请求判定权限时不再访问文件系统
static SCOPE: LazyLock<Mutex<HashSet<(PathBuf, bool)>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));

fn same_path(a: &Path, b: &Path) -> bool {
    crate::paths::path_is_within(a, b) && crate::paths::path_is_within(b, a)
}

/// 应用自身的配置目录（会话、设置、草稿贴图等都落在这里）。它可能位于系统级敏感目录之内
/// （Windows 的 `%APPDATA%`、Linux 的 `~/.config`），但这些是产品功能自己的数据：草稿贴图目录若被
/// 连带封禁，草稿里的粘贴图片全部无法授权显示。由 `paths::config_dir` 首次解析出配置目录时登记。
static OWN_CONFIG_DIR: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();

pub(crate) fn set_own_config_dir(dir: PathBuf) {
    let _ = OWN_CONFIG_DIR.set(Some(std::fs::canonicalize(&dir).unwrap_or(dir)));
}

fn canonical_env_dir(name: &str) -> Option<PathBuf> {
    let raw = std::env::var_os(name)?;
    if raw.is_empty() {
        return None;
    }
    let path = PathBuf::from(raw);
    Some(std::fs::canonicalize(&path).unwrap_or(path))
}

/// 纯函数：校验路径是否命中用户主目录根（仅禁自身）或敏感凭据/配置目录（连带子目录一并禁止）；
/// 应用自身配置目录的子树先行放行。
fn is_forbidden_user_sensitive_dir(
    resolved: &Path,
    own_config: Option<&Path>,
    home: Option<&Path>,
    appdata: Option<&Path>,
    local_appdata: Option<&Path>,
    xdg_config_home: Option<&Path>,
    is_macos: bool,
) -> bool {
    if let Some(own) = own_config
        && crate::paths::path_is_within(resolved, own)
    {
        return false;
    }
    if let Some(home_dir) = home {
        if same_path(resolved, home_dir) {
            return true;
        }
        for rel in [".ssh", ".aws", ".gnupg", ".kube", ".docker", ".config"] {
            if crate::paths::path_is_within(resolved, &home_dir.join(rel)) {
                return true;
            }
        }
        if crate::paths::path_is_within(
            resolved,
            &home_dir.join(".local").join("share").join("keyrings"),
        ) {
            return true;
        }
        if is_macos
            && crate::paths::path_is_within(resolved, &home_dir.join("Library").join("Keychains"))
        {
            return true;
        }
    }
    if let Some(dir) = appdata
        && crate::paths::path_is_within(resolved, dir)
    {
        return true;
    }
    if let Some(dir) = local_appdata {
        let ms = dir.join("Microsoft");
        for rel in ["Credentials", "Vault", "Protect"] {
            if crate::paths::path_is_within(resolved, &ms.join(rel)) {
                return true;
            }
        }
    }
    if let Some(dir) = xdg_config_home
        && crate::paths::path_is_within(resolved, dir)
    {
        return true;
    }
    false
}

fn is_sensitive_user_path(resolved: &Path) -> bool {
    let home = if cfg!(windows) {
        canonical_env_dir("USERPROFILE").or_else(|| canonical_env_dir("HOME"))
    } else {
        canonical_env_dir("HOME")
    };
    let appdata = if cfg!(windows) {
        canonical_env_dir("APPDATA")
    } else {
        None
    };
    let local_appdata = if cfg!(windows) {
        canonical_env_dir("LOCALAPPDATA")
    } else {
        None
    };
    let xdg_config_home = if cfg!(not(windows)) {
        canonical_env_dir("XDG_CONFIG_HOME")
    } else {
        None
    };
    is_forbidden_user_sensitive_dir(
        resolved,
        OWN_CONFIG_DIR.get().and_then(|dir| dir.as_deref()),
        home.as_deref(),
        appdata.as_deref(),
        local_appdata.as_deref(),
        xdg_config_home.as_deref(),
        cfg!(target_os = "macos"),
    )
}

/// 授权根的路径边界：设备路径、磁盘根、操作系统核心系统目录、用户主目录根与敏感凭据/配置目录
/// 一律拒绝（跨平台同一张表：Windows 取自环境变量，类 Unix 为固定路径）。输入先 `canonicalize`
/// （解析符号链接、重解析点并还原磁盘上的大小写），系统/敏感目录表同样取规范路径，之后按路径组件
/// 逐段比对，不做字符串前缀比对。
fn validate(path: &str) -> Result<PathBuf, ZiEditError> {
    crate::paths::reject_device_path(path)?;
    let resolved = std::fs::canonicalize(path)?;
    if crate::paths::is_storage_root(&resolved) {
        return Err(ZiEditError::Msg(
            "Asset root directories are forbidden".into(),
        ));
    }
    if crate::paths::is_forbidden_system_dir(&resolved) {
        return Err(ZiEditError::Msg("System asset paths are forbidden".into()));
    }
    if is_sensitive_user_path(&resolved) {
        return Err(ZiEditError::coded(
            "SYSTEM_PATH_FORBIDDEN",
            "Sensitive user directories are forbidden",
        ));
    }
    Ok(resolved)
}

#[tauri::command]
pub fn zasset_allow(path: String) -> Result<(), ZiEditError> {
    let resolved = validate(&path)?;
    let entry = (resolved.clone(), resolved.is_dir());
    SCOPE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(entry);
    Ok(())
}

#[tauri::command]
pub fn zasset_reset(paths: Vec<String>) -> Result<(), ZiEditError> {
    // Invalid/deleted tabs must not prevent revocation of the previous session.
    let mut next = HashSet::new();
    for path in paths {
        if let Ok(resolved) = validate(&path) {
            let entry = (resolved.clone(), resolved.is_dir());
            next.insert(entry);
        }
    }
    *SCOPE.lock().unwrap_or_else(|e| e.into_inner()) = next;
    Ok(())
}

/// `path` 就是某个授权根，或落在某个目录型授权根之下
fn permitted(scope: &HashSet<(PathBuf, bool)>, path: &Path) -> bool {
    scope
        .iter()
        .any(|(root, is_dir)| path == root || (*is_dir && path.starts_with(root)))
}

fn decode(path: &str) -> Option<String> {
    let bytes = path.as_bytes();
    let mut result = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = std::str::from_utf8(bytes.get(i + 1..i + 3)?).ok()?;
            result.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            result.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(result).ok()
}

pub const ZASSET_MAX_BYTES: u64 = 256 * 1024 * 1024;

fn content_type(path: &Path) -> Option<&'static str> {
    Some(
        match path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str()
        {
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "webp" => "image/webp",
            "bmp" => "image/bmp",
            "gif" => "image/gif",
            "svg" => "image/svg+xml",
            "pdf" => "application/pdf",
            "woff2" => "font/woff2",
            "woff" => "font/woff",
            "ttf" => "font/ttf",
            "ico" => "image/x-icon",
            "avif" => "image/avif",
            "tif" | "tiff" => "image/tiff",
            "otf" => "font/otf",
            // Word OOXML（富预览字节通道）：仅 Rich 路由四扩展——渲染层按需
            // 取文档字节；授权/大小上限（256MiB）与其余类型同口径，不放宽其它格式。
            "docx" | "dotx" => {
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            }
            "docm" => "application/vnd.ms-word.document.macroEnabled.12",
            "dotm" => "application/vnd.ms-word.template.macroEnabled.12",
            _ => return None,
        },
    )
}

/// 应用自身的来源白名单（精确匹配，不含通配）：Release 三形态；Debug 构建额外放行 Vite 开发服务器；
/// 显式声明有效受控门禁端口 `ZIEDIT_GATE_FAST_DEV_PORT` 时放行对应 `http://127.0.0.1:<port>`。
fn origin_allowed(origin: &str) -> bool {
    let fast_dev_port = std::env::var("ZIEDIT_GATE_FAST_DEV_PORT").ok();
    origin_allowed_with(origin, fast_dev_port.as_deref())
}

fn origin_allowed_with(origin: &str, fast_dev_port: Option<&str>) -> bool {
    const RELEASE: &[&str] = &[
        "http://tauri.localhost",
        "https://tauri.localhost",
        "tauri://localhost",
    ];
    const DEBUG: &[&str] = &["http://localhost:1420", "http://127.0.0.1:1420"];
    if RELEASE.contains(&origin) || (cfg!(debug_assertions) && DEBUG.contains(&origin)) {
        return true;
    }
    crate::parse_gate_loopback_port(fast_dev_port)
        .is_some_and(|port| origin == format!("http://127.0.0.1:{port}"))
}

/// 来源裁决：无 Origin 头（同源 / 非 CORS 的图片字体加载）→ None，不发跨域头；命中应用精确白名单 →
/// 回显该 Origin；其余来源（含 `null`）→ 403。响应头永不出现通配符 `*`。
fn resolve_cors_origin(request: &tauri::http::Request<Vec<u8>>) -> Result<Option<String>, ()> {
    match request.headers().get("origin") {
        None => Ok(None),
        Some(value) => match value.to_str() {
            Ok(origin) if origin_allowed(origin) => Ok(Some(origin.to_string())),
            _ => Err(()),
        },
    }
}

pub fn respond(request: tauri::http::Request<Vec<u8>>) -> tauri::http::Response<Vec<u8>> {
    let plain = |status, mime, body: Vec<u8>| {
        tauri::http::Response::builder()
            .status(status)
            .header("Content-Type", mime)
            .header("X-Content-Type-Options", "nosniff")
            .body(body)
            .expect("static response headers")
    };
    // 未知来源一律 403：在读取路径与作用域之前判决，不给外部页面任何探测面
    let cors_origin = match resolve_cors_origin(&request) {
        Ok(origin) => origin,
        Err(()) => return plain(403, "text/plain", Vec::new()),
    };
    let response = |status, mime, body| {
        let mut builder = tauri::http::Response::builder()
            .status(status)
            .header("Content-Type", mime)
            .header("X-Content-Type-Options", "nosniff");
        if let Some(origin) = &cors_origin {
            builder = builder
                .header("Access-Control-Allow-Origin", origin)
                .header("Vary", "Origin");
        }
        builder.body(body).expect("static response headers")
    };
    let Some(path) = decode(
        request
            .uri()
            .path()
            .strip_prefix('/')
            .unwrap_or(request.uri().path()),
    ) else {
        return response(403, "text/plain", Vec::new());
    };
    let Ok(path) = std::fs::canonicalize(path) else {
        return response(404, "text/plain", Vec::new());
    };
    let Some(mime) = content_type(&path) else {
        return response(403, "text/plain", Vec::new());
    };
    // 授权判定只短持锁；其后的元数据与读盘都在锁外进行：一个大文件的读取不阻塞其它请求与目录授权
    let allowed = permitted(&SCOPE.lock().unwrap_or_else(|e| e.into_inner()), &path);
    if !allowed {
        return response(403, "text/plain", Vec::new());
    }
    let Ok(meta) = std::fs::metadata(&path) else {
        return response(404, "text/plain", Vec::new());
    };
    if meta.len() > ZASSET_MAX_BYTES {
        return response(413, "text/plain", Vec::new());
    }
    match read_bytes(&path) {
        Ok(bytes) => response(200, mime, bytes),
        Err(_) => response(404, "text/plain", Vec::new()),
    }
}

/// 读盘（`respond` 的唯一读盘点）。非测试构建就是 `std::fs::read` 原样转调，零行为变化；
/// 测试构建经全局注入点把「已授权的大文件读取」停在读取中途，用于并发不阻塞的确定性证明。
fn read_bytes(path: &Path) -> std::io::Result<Vec<u8>> {
    #[cfg(test)]
    {
        let injected = TEST_READ.lock().unwrap_or_else(|e| e.into_inner()).clone();
        if let Some(read) = injected {
            return read(path);
        }
    }
    std::fs::read(path)
}

#[cfg(test)]
type TestReader = std::sync::Arc<dyn Fn(&Path) -> std::io::Result<Vec<u8>> + Send + Sync>;

#[cfg(test)]
static TEST_READ: Mutex<Option<TestReader>> = Mutex::new(None);

/// 后台读盘线程数上限。
/// 取 4：单个 WebView 对同一协议源并发发起的子资源请求（图片、字体等）通常只有个位数，
/// 4 个工作线程足以让典型页面的并行资源请求全部不排队；同时给阻塞式读盘设了硬上限，
/// 资源极端爆发时（如一次性挂载上百张图）多余请求短暂排队，而不是每个请求各占一条线程。
/// 每条线程空闲时阻塞在队列上，常驻成本只有 4 条线程栈。
const IO_WORKERS: usize = 4;

type Job = Box<dyn FnOnce() + Send + 'static>;

/// 有界后台执行池：`respond`（含阻塞读盘）只在这里运行，桌面协议回调线程立即返回。
/// 池在首次 `schedule` 时惰性创建；线程随进程存活，队列关闭（仅进程退出）后收到的任务静默丢弃，
/// 不会 panic（对应窗口销毁、responder 失效的收尾阶段）。
fn io_pool() -> &'static std::sync::mpsc::Sender<Job> {
    static POOL: LazyLock<std::sync::mpsc::Sender<Job>> = LazyLock::new(|| {
        let (tx, rx) = std::sync::mpsc::channel::<Job>();
        let rx = std::sync::Arc::new(Mutex::new(rx));
        for _ in 0..IO_WORKERS {
            let rx = std::sync::Arc::clone(&rx);
            let spawned = std::thread::Builder::new()
                .name("zasset-io".into())
                .spawn(move || {
                    loop {
                        let job = rx.lock().unwrap_or_else(|e| e.into_inner()).recv();
                        if let Ok(job) = job {
                            job();
                        }
                    }
                });
            // 池线程无法创建属于实现缺陷：宁可让首个 schedule panic，也不默默退化为回调线程内同步执行
            spawned.expect("spawn zasset io worker");
        }
        tx
    });
    &POOL
}

/// 桌面协议的调度入口：把请求交给后台有界池执行，完成后回调 `respond_with`；
/// 调用方（生产注册处与测试）立即返回，不执行任何 I/O。窗口销毁导致回调失效时，
/// 回调内部按各自实现吞掉发送失败，调度本身不 panic。
pub fn schedule<F>(request: tauri::http::Request<Vec<u8>>, respond_with: F)
where
    F: FnOnce(tauri::http::Response<Vec<u8>>) + Send + 'static,
{
    let job: Job = Box::new(move || respond_with(respond(request)));
    // 池的接收端随进程存活，send 只在进程退出竞态时失败；此时丢弃任务即可，不得 panic
    if io_pool().send(job).is_err() {
        log::warn!("[ZiEdit] zasset 读盘池已关闭，丢弃一个资产请求");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// SCOPE 是进程级全局表，两表测试并发跑会互相重置授权：用测试模块内互斥串行化
    static SCOPE_TEST_LOCK: Mutex<()> = Mutex::new(());

    #[cfg(windows)]
    #[test]
    fn system_dir_check_is_component_wise_after_canonicalize() {
        use crate::paths::is_forbidden_system_dir;
        // 大小写变体：canonicalize 还原磁盘上的大小写后按组件命中
        let windir = PathBuf::from(std::env::var_os("WINDIR").expect("WINDIR"));
        let err = |path: &Path| validate(&path.to_string_lossy()).unwrap_err().to_string();
        assert_eq!(
            err(&windir.join("System32")),
            "System asset paths are forbidden"
        );
        let upper = PathBuf::from(windir.to_string_lossy().to_uppercase());
        assert_eq!(err(&upper), "System asset paths are forbidden");
        // 只共享字符串前缀、不是同一路径组件的兄弟目录不算系统目录
        let sibling = PathBuf::from(format!("{}-sibling", windir.to_string_lossy()));
        assert!(!is_forbidden_system_dir(&sibling));
        // 仓库自身不在任何系统目录之下
        let repo = std::env::var("CARGO_MANIFEST_DIR").unwrap();
        assert!(validate(&repo).is_ok());
    }
    #[cfg(target_os = "linux")]
    #[test]
    fn linux_core_system_directories_are_rejected_but_tmp_is_allowed() {
        let err = |path: &str| validate(path).unwrap_err().to_string();
        assert_eq!(err("/"), "Asset root directories are forbidden");
        for path in ["/etc", "/proc", "/sys", "/usr", "/var/lib"] {
            assert_eq!(err(path), "System asset paths are forbidden", "{path}");
        }
        // 临时目录里的测试文档可以授权（与存储目录的黑名单口径不同）
        let doc = std::env::temp_dir().join(format!("zasset-tmp-{}", std::process::id()));
        std::fs::create_dir_all(&doc).unwrap();
        assert!(validate(&doc.to_string_lossy()).is_ok());
        std::fs::remove_dir_all(doc).unwrap();
    }
    #[test]
    fn scope_rebuild_and_response() {
        let _scope_guard = SCOPE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        // 夹具放在构建目录下而不是系统临时目录：macOS 的临时目录位于核心系统目录之内，运行期资产授权按设计拒绝它。
        let dir = crate::paths::storage_test_dir("zasset-test");
        let file = dir.join("test.png");
        std::fs::write(&file, b"png").unwrap();
        let request = || {
            tauri::http::Request::builder()
                .uri(format!(
                    "http://zasset.localhost/{}",
                    file.to_string_lossy().replace('\\', "/")
                ))
                .body(Vec::new())
                .unwrap()
        };
        zasset_reset(vec![]).unwrap();
        assert_eq!(respond(request()).status(), 403);
        zasset_allow(dir.to_string_lossy().into()).unwrap();
        // 无 Origin 头（图片 / 字体的非 CORS 加载）：正常返回且不带跨域头
        let result = respond(request());
        assert_eq!(result.status(), 200);
        assert_eq!(result.headers()["Content-Type"], "image/png");
        assert!(
            result
                .headers()
                .get("Access-Control-Allow-Origin")
                .is_none()
        );
        assert!(result.headers().get("Vary").is_none());
        // 应用自身来源：回显精确 Origin 并附 Vary
        let with_origin = |origin: &str| {
            tauri::http::Request::builder()
                .uri(format!(
                    "http://zasset.localhost/{}",
                    file.to_string_lossy().replace('\\', "/")
                ))
                .header("Origin", origin)
                .body(Vec::new())
                .unwrap()
        };
        for origin in [
            "http://tauri.localhost",
            "https://tauri.localhost",
            "tauri://localhost",
        ] {
            let result = respond(with_origin(origin));
            assert_eq!(result.status(), 200, "{origin}");
            assert_eq!(result.headers()["Access-Control-Allow-Origin"], origin);
            assert_eq!(result.headers()["Vary"], "Origin");
        }
        // Debug 构建额外放行开发服务器；Release 不放行（由 cfg 保证，同次运行只断言当前形态）
        let dev_server = respond(with_origin("http://localhost:1420"));
        if cfg!(debug_assertions) {
            assert_eq!(dev_server.status(), 200);
        } else {
            assert_eq!(dev_server.status(), 403);
        }
        // 外部来源（含 null、端口变体、子域伪装）：一律 403，且响应头绝不出现通配符
        for origin in [
            "https://evil.example",
            "null",
            "http://tauri.localhost:8080",
            "http://tauri.localhost.evil.example",
            "http://localhost:1421",
        ] {
            let result = respond(with_origin(origin));
            assert_eq!(result.status(), 403, "{origin}");
            assert!(
                result
                    .headers()
                    .get("Access-Control-Allow-Origin")
                    .is_none()
            );
        }
        zasset_reset(vec![file.to_string_lossy().into()]).unwrap();
        assert_eq!(respond(request()).status(), 200);
        zasset_reset(vec![]).unwrap();
        assert_eq!(respond(request()).status(), 403);
        assert!(validate(if cfg!(windows) { "C:\\" } else { "/" }).is_err());
        if let Ok(system) = std::env::var("SystemRoot") {
            assert!(validate(&system).is_err());
        }
        assert_eq!(decode("%E4%B8%AD%20%23%25"), Some("中 #%".into()));
        assert_eq!(content_type(Path::new("a.PDF")), Some("application/pdf"));
        // Word OOXML 富预览字节通道（其余 Office 格式不放宽——仅 Rich 路由四扩展）
        assert_eq!(
            content_type(Path::new("a.docx")),
            Some("application/vnd.openxmlformats-officedocument.wordprocessingml.document")
        );
        assert_eq!(
            content_type(Path::new("a.dotm")),
            Some("application/vnd.ms-word.template.macroEnabled.12")
        );
        assert_eq!(
            content_type(Path::new("a.pptx")),
            None,
            "非富预览家族不放宽"
        );
        assert_eq!(content_type(Path::new("a.xlsx")), None);
        assert_eq!(content_type(Path::new("secret.txt")), None);
        let secret = dir.join("secret.txt");
        std::fs::write(&secret, b"secret").unwrap();
        zasset_allow(secret.to_string_lossy().into()).unwrap();
        let denied = tauri::http::Request::builder()
            .uri(format!(
                "http://zasset.localhost/{}",
                secret.to_string_lossy().replace('\\', "/")
            ))
            .body(Vec::new())
            .unwrap();
        assert_eq!(respond(denied).status(), 403);
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// 锁外读盘并发证明（确定性）：屏障把「已授权的大文件读取」停在 read_bytes 读取中途（进入即发信号、
    /// 等待放行），此时另一线程的 zasset_allow、另一文件的完整 respond（200）与 zasset_reset 都已先行
    /// 完成；随后放行，大文件读取才结束。旧实现（读盘持锁）下，屏障期间授权表被读盘线程独占，
    /// 并发操作永远无法在放行前完成，测试稳定超时判负。
    ///
    /// 断言纪律：每个 recv_timeout 的结果先保存；无论中间结果如何，都先放行屏障、回收读线程，
    /// 再逐项断言——回归触发时不会把读线程留在屏障上占着授权表，挂住同进程后续测试。
    #[test]
    fn read_does_not_block_allow_reset_and_other_reads() {
        let _scope_guard = SCOPE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = crate::paths::storage_test_dir("zasset-conc");
        let other = crate::paths::storage_test_dir("zasset-conc-other");
        let big = dir.join("big.png");
        std::fs::write(&big, b"big-png-bytes").unwrap();
        let other_file = other.join("other.png");
        std::fs::write(&other_file, b"other").unwrap();
        let uri = |file: &Path| {
            tauri::http::Request::builder()
                .uri(format!(
                    "http://zasset.localhost/{}",
                    file.to_string_lossy().replace('\\', "/")
                ))
                .body(Vec::new())
                .unwrap()
        };
        zasset_reset(vec![]).unwrap();
        zasset_allow(dir.to_string_lossy().into()).unwrap();

        // 大文件读取线程：注入读取器——进入 big.png 的读取即发信号并停在屏障，直到放行；
        // 其它文件的读取（含并发线程的小文件）照常走真实读盘，不受屏障影响。
        let (tx, rx) = std::sync::mpsc::channel();
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let gate = std::sync::Arc::new(std::sync::Mutex::new(false));
        let gate_cvar = std::sync::Arc::new(std::sync::Condvar::new());
        let gate_for_reader = std::sync::Arc::clone(&gate);
        let cvar_for_reader = std::sync::Arc::clone(&gate_cvar);
        *TEST_READ.lock().unwrap_or_else(|e| e.into_inner()) =
            Some(std::sync::Arc::new(move |path: &Path| {
                if path.file_name() == Some(std::ffi::OsStr::new("big.png")) {
                    let _ = entered_tx.send(());
                    let mut released = gate_for_reader.lock().unwrap();
                    while !*released {
                        released = cvar_for_reader.wait(released).unwrap();
                    }
                }
                std::fs::read(path)
            }));
        let big_path = big.clone();
        let reader = std::thread::spawn(move || {
            let response = respond(uri(&big_path));
            let _ = tx.send((response.status(), response.into_body().len()));
        });
        // 先确认大文件读取已获授权并停在读取中途：进入 read_bytes 意味着 permitted 判定已通过。
        // 结果先保存，不在此处断言——保证下面的清理路径必然执行。
        let entered = entered_rx.recv_timeout(std::time::Duration::from_secs(30));
        // 并发操作线程：另一目录的授权 → 另一文件的完整读取 → 重置 → 回传结果。
        // 大文件读取停在屏障期间，这些操作必须全部完成：旧实现（读盘持锁）下这里会卡到超时判负。
        let dir_for_ops = dir.clone();
        let other_for_ops = other.clone();
        let other_file_for_ops = other_file.clone();
        let (ops_tx, ops_rx) = std::sync::mpsc::channel();
        let ops = std::thread::spawn(move || {
            zasset_allow(other_for_ops.to_string_lossy().into()).unwrap();
            let response = respond(uri(&other_file_for_ops));
            let status = response.status();
            zasset_reset(vec![dir_for_ops.to_string_lossy().into()]).unwrap();
            // 回传在重置之后：保证收到消息时 allow、小文件读取与 reset 三步都已完成
            let _ = ops_tx.send(status);
        });
        let ops_status = ops_rx.recv_timeout(std::time::Duration::from_secs(30));

        // 保证执行的清理：放行屏障、回收两条线程（读线程此刻必然能走出屏障）、清空注入点
        *gate.lock().unwrap() = true;
        gate_cvar.notify_all();
        let big_result = rx.recv_timeout(std::time::Duration::from_secs(30));
        let reader_join = reader.join();
        let ops_join = ops.join();
        *TEST_READ.lock().unwrap_or_else(|e| e.into_inner()) = None;
        zasset_reset(vec![]).unwrap();
        std::fs::remove_dir_all(dir).unwrap();
        std::fs::remove_dir_all(other).unwrap();

        // 清理完成后才逐项断言
        assert!(entered.is_ok(), "大文件读取未到达读取中途: {entered:?}");
        let ops_status = ops_status.expect("并发授权表操作未在大文件读取中途完成");
        assert_eq!(ops_status, 200);
        let (status, len) = big_result.expect("放行后大文件读取未完成");
        assert_eq!(status, 200);
        assert_eq!(len, b"big-png-bytes".len());
        reader_join.expect("读线程 panic");
        ops_join.expect("并发操作线程 panic");
    }

    /// 经生产调度入口（schedule → 有界后台池）的端到端并发证明：一个请求的大文件读取停在屏障
    /// 占住一条工作线程时，另一文件的同入口请求仍能在放行前完成 200 响应。旧的同步注册语义
    /// （回调线程内直接执行读盘）下，屏障上的读取会占住回调线程，第二个请求永远得不到执行，
    /// 稳定超时判负。
    #[test]
    fn scheduled_reads_run_on_bounded_pool_without_blocking_each_other() {
        let _scope_guard = SCOPE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = crate::paths::storage_test_dir("zasset-sched");
        let big = dir.join("big.png");
        std::fs::write(&big, b"big-png-bytes").unwrap();
        let other_file = dir.join("other.png");
        std::fs::write(&other_file, b"other").unwrap();
        let uri = |file: &Path| {
            tauri::http::Request::builder()
                .uri(format!(
                    "http://zasset.localhost/{}",
                    file.to_string_lossy().replace('\\', "/")
                ))
                .body(Vec::new())
                .unwrap()
        };
        zasset_reset(vec![]).unwrap();
        zasset_allow(dir.to_string_lossy().into()).unwrap();

        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let gate = std::sync::Arc::new(std::sync::Mutex::new(false));
        let gate_cvar = std::sync::Arc::new(std::sync::Condvar::new());
        let gate_for_reader = std::sync::Arc::clone(&gate);
        let cvar_for_reader = std::sync::Arc::clone(&gate_cvar);
        *TEST_READ.lock().unwrap_or_else(|e| e.into_inner()) =
            Some(std::sync::Arc::new(move |path: &Path| {
                if path.file_name() == Some(std::ffi::OsStr::new("big.png")) {
                    let _ = entered_tx.send(());
                    let mut released = gate_for_reader.lock().unwrap();
                    while !*released {
                        released = cvar_for_reader.wait(released).unwrap();
                    }
                }
                std::fs::read(path)
            }));
        let (big_tx, big_rx) = std::sync::mpsc::channel();
        schedule(uri(&big), move |response| {
            let _ = big_tx.send(response.status());
        });
        // 结果先保存：下面的放行与回收无论中间结果如何都要执行
        let entered = entered_rx.recv_timeout(std::time::Duration::from_secs(30));
        let (other_tx, other_rx) = std::sync::mpsc::channel();
        schedule(uri(&other_file), move |response| {
            let _ = other_tx.send(response.status());
        });
        let other_status = other_rx.recv_timeout(std::time::Duration::from_secs(30));

        // 保证执行的清理：放行屏障、回收大文件结果、清空注入点
        *gate.lock().unwrap() = true;
        gate_cvar.notify_all();
        let big_status = big_rx.recv_timeout(std::time::Duration::from_secs(30));
        *TEST_READ.lock().unwrap_or_else(|e| e.into_inner()) = None;
        zasset_reset(vec![]).unwrap();
        std::fs::remove_dir_all(dir).unwrap();

        match (entered, other_status, big_status) {
            (Ok(()), Ok(other_status), Ok(big_status)) => {
                assert_eq!(other_status, 200, "屏障期间另一文件的请求必须完成");
                assert_eq!(big_status, 200);
            }
            (entered, other_status, big_status) => panic!(
                "调度池并发回归：entered={entered:?} other={other_status:?} big={big_status:?}"
            ),
        }
    }

    #[test]
    fn user_home_root_and_sensitive_credential_dirs_are_rejected() {
        // 跨平台纯函数验证：家目录根与敏感凭据/配置目录一律拒绝，普通子目录放行
        let home = PathBuf::from(if cfg!(windows) {
            r"C:\Users\Example"
        } else {
            "/Users/Example"
        });
        let appdata = PathBuf::from(r"C:\Users\Example\AppData\Roaming");
        let local_appdata = PathBuf::from(r"C:\Users\Example\AppData\Local");
        let xdg_config = PathBuf::from("/Users/Example/.custom-config");

        let blocked = [
            home.clone(),
            home.join(".ssh"),
            home.join(".ssh").join("id_ed25519"),
            home.join(".aws").join("credentials"),
            home.join(".gnupg"),
            home.join(".config").join("gh"),
            home.join("Library").join("Keychains"),
            home.join("Library")
                .join("Keychains")
                .join("login.keychain-db"),
            appdata.clone(),
            appdata.join("SomeApp").join("tokens.json"),
            local_appdata.join("Microsoft").join("Credentials"),
            local_appdata
                .join("Microsoft")
                .join("Credentials")
                .join("item"),
            xdg_config.join("secret"),
        ];
        for path in &blocked {
            assert!(
                is_forbidden_user_sensitive_dir(
                    path,
                    None,
                    Some(&home),
                    Some(&appdata),
                    Some(&local_appdata),
                    Some(&xdg_config),
                    true,
                ),
                "must reject sensitive path: {}",
                path.display()
            );
        }

        // 家目录的普通文档目录与 LocalAppData\Temp 必须照常放行
        for allowed in [
            home.join("Documents"),
            home.join("Documents").join("report.png"),
            local_appdata.join("Temp").join("preview.png"),
        ] {
            assert!(
                !is_forbidden_user_sensitive_dir(
                    &allowed,
                    None,
                    Some(&home),
                    Some(&appdata),
                    Some(&local_appdata),
                    Some(&xdg_config),
                    true,
                ),
                "ordinary user dir must be allowed: {}",
                allowed.display()
            );
        }

        // 实机环境变量校验：当前用户主目录根不得直接授权
        let env_home = if cfg!(windows) {
            std::env::var_os("USERPROFILE")
        } else {
            std::env::var_os("HOME")
        };
        if let Some(real_home) = env_home
            && Path::new(&real_home).is_dir()
        {
            let err = validate(&real_home.to_string_lossy()).unwrap_err();
            assert_eq!(err.code(), Some("SYSTEM_PATH_FORBIDDEN"));
        }
        #[cfg(windows)]
        if let Some(real_appdata) = std::env::var_os("APPDATA")
            && Path::new(&real_appdata).is_dir()
        {
            let err = validate(&real_appdata.to_string_lossy()).unwrap_err();
            assert_eq!(err.code(), Some("SYSTEM_PATH_FORBIDDEN"));
        }
    }

    #[test]
    fn own_config_dir_under_appdata_is_allowed_while_neighbours_stay_forbidden() {
        let base = std::env::temp_dir().join(format!("ziedit-own-config-{}", std::process::id()));
        let appdata = base.join("Roaming");
        let home = base.join("home");
        let own = appdata.join("dev.ziedit.app");
        std::fs::create_dir_all(own.join("pasted-images")).unwrap();
        let forbidden = |p: &Path| {
            is_forbidden_user_sensitive_dir(
                p,
                Some(&own),
                Some(&home),
                Some(&appdata),
                None,
                None,
                false,
            )
        };
        assert!(
            !forbidden(&own.join("pasted-images").join("a.png")),
            "应用自身的草稿贴图目录必须可授权（否则草稿里的粘贴图片全部裂图）"
        );
        assert!(
            forbidden(&appdata.join("OtherApp").join("secret.json")),
            "同在 %APPDATA% 下的其它应用目录照旧禁止"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn origin_allowed_supports_controlled_fast_dev_port_only() {
        assert!(origin_allowed_with("http://tauri.localhost", None));
        assert!(!origin_allowed_with("http://127.0.0.1:18431", None));
        assert!(origin_allowed_with("http://127.0.0.1:18431", Some("18431")));
        assert!(!origin_allowed_with(
            "http://127.0.0.1:18432",
            Some("18431")
        ));
        assert!(!origin_allowed_with(
            "http://localhost:18431",
            Some("18431")
        ));
    }
}
