//! Revocable session scope, independent of Tauri's append-only asset scope.
use crate::error::ZiEditError;
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
};

static SCOPE: LazyLock<Mutex<HashSet<PathBuf>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

/// 受保护系统目录判定。输入须已 canonicalize；各系统根同样先 canonicalize（解析 8.3 短名、
/// 符号链接并还原磁盘上的大小写），再按路径组件逐段比对前缀，不做字符串前缀比对。
fn is_system_root(path: &Path) -> bool {
    [
        "SystemRoot",
        "WINDIR",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "ProgramW6432",
    ]
    .into_iter()
    .filter_map(std::env::var_os)
    .filter_map(|root| std::fs::canonicalize(root).ok())
    .any(|root| path == root || path.starts_with(&root))
}

fn validate(path: &str) -> Result<PathBuf, ZiEditError> {
    crate::paths::reject_device_path(path)?;
    let p = std::fs::canonicalize(path)?;
    if p.parent().is_none() {
        return Err(ZiEditError::Msg(
            "Asset root directories are forbidden".into(),
        ));
    }
    if is_system_root(&p) {
        return Err(ZiEditError::Msg("System asset paths are forbidden".into()));
    }
    Ok(p)
}

#[tauri::command]
pub fn zasset_allow(path: String) -> Result<(), ZiEditError> {
    let path = validate(&path)?;
    SCOPE.lock().unwrap_or_else(|e| e.into_inner()).insert(path);
    Ok(())
}

#[tauri::command]
pub fn zasset_reset(paths: Vec<String>) -> Result<(), ZiEditError> {
    // Invalid/deleted tabs must not prevent revocation of the previous session.
    let mut next = HashSet::new();
    for path in paths {
        if let Ok(path) = validate(&path) {
            next.insert(path);
        }
    }
    *SCOPE.lock().unwrap_or_else(|e| e.into_inner()) = next;
    Ok(())
}

fn permitted(scope: &HashSet<PathBuf>, path: &Path) -> bool {
    scope
        .iter()
        .any(|root| path == root || (root.is_dir() && path.starts_with(root)))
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

/// 应用自身的来源白名单（精确匹配，不含通配）：Release 三形态；Debug 构建额外放行 Vite 开发服务器。
fn origin_allowed(origin: &str) -> bool {
    const RELEASE: &[&str] = &[
        "http://tauri.localhost",
        "https://tauri.localhost",
        "tauri://localhost",
    ];
    const DEBUG: &[&str] = &["http://localhost:1420", "http://127.0.0.1:1420"];
    let mut all: Vec<&str> = RELEASE.to_vec();
    if cfg!(debug_assertions) {
        all.extend_from_slice(DEBUG);
    }
    all.contains(&origin)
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
    // Keep the lock through the read: reset cannot race an authorized read.
    let scope = SCOPE.lock().unwrap_or_else(|e| e.into_inner());
    if !permitted(&scope, &path) {
        return response(403, "text/plain", Vec::new());
    }
    let Some(mime) = content_type(&path) else {
        return response(403, "text/plain", Vec::new());
    };
    let Ok(meta) = std::fs::metadata(&path) else {
        return response(404, "text/plain", Vec::new());
    };
    if meta.len() > ZASSET_MAX_BYTES {
        return response(413, "text/plain", Vec::new());
    }
    match std::fs::read(&path) {
        Ok(bytes) => response(200, mime, bytes),
        Err(_) => response(404, "text/plain", Vec::new()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn system_root_check_is_component_wise_after_canonicalize() {
        // 大小写变体：canonicalize 还原磁盘上的大小写后按组件命中
        let windir = std::env::var_os("WINDIR").expect("WINDIR");
        let canonical = std::fs::canonicalize(&windir).unwrap();
        let system32 = std::fs::canonicalize(canonical.join("System32")).unwrap();
        assert!(is_system_root(&system32));
        let upper = PathBuf::from(system32.to_string_lossy().to_uppercase());
        assert!(is_system_root(&std::fs::canonicalize(upper).unwrap()));
        // 只共享字符串前缀、不是同一路径组件的兄弟目录不算系统根
        let sibling = PathBuf::from(format!("{}-sibling", canonical.to_string_lossy()));
        assert!(!is_system_root(&sibling));
        // 仓库自身不在任何系统根之下
        let repo = std::fs::canonicalize(std::env::var_os("CARGO_MANIFEST_DIR").unwrap()).unwrap();
        assert!(!is_system_root(&repo));
    }
    #[test]
    fn scope_rebuild_and_response() {
        let dir = std::env::temp_dir().join(format!("zasset-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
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
}
