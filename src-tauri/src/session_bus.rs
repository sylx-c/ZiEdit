//! Linux 会话总线的启动期单线程探测（零后台线程、零 `set_var` 多线程 UB）。
//!
//! GTK 初始化期间有两处同步访问会话总线：无障碍桥向总线注册（libdbus，不设超时）与应用注册
//! （`g_bus_get_sync`）。总线套接字存在却不应答时，`gtk_init` 会一直等下去——进程活着、窗口不出现，
//! 连运行日志都到不了初始化。完全没有总线时两处都是立即失败、照常启动，所以卡死只出现在
//! 「有套接字、没人应答」的环境（无头验收机上不提供总线地址时偶发，推断是每个用户的默认总线不应答）。
//!
//! 启动入口在 `main` 严格单线程阶段直接通过非阻塞 `UnixStream` + 截止时间微轮询完成一次最小
//! D-Bus SASL 握手探测（全程不创建任何后台线程）：总线在 2 秒内给出 SASL 应答则什么都不做；
//! 否则进程仍处于 100% 单线程状态，此时安全写入 `DBUS_SESSION_BUS_ADDRESS` 与 `NO_AT_BRIDGE=1`，
//! 彻底规避 POSIX/glibc 多线程 `setenv` 的未定义行为与探测线程泄漏。

use std::io::{ErrorKind, Read, Write};
use std::os::linux::net::SocketAddrExt;
use std::os::unix::net::{SocketAddr, UnixStream};
use std::path::PathBuf;
use std::time::{Duration, Instant};

/// 探测等待上限。健康的本机总线毫秒级应答，机器满载时也远低于此；到点未应答即降级。
const PROBE_TIMEOUT: Duration = Duration::from_secs(2);

/// 非阻塞 I/O 等待步长：单线程下低 CPU 占用且响应迅速。
const POLL_INTERVAL: Duration = Duration::from_millis(5);

/// D-Bus 最小 SASL 探测帧：前导 NUL 字节 + `AUTH EXTERNAL\r\n`，存活的会话总线守护进程必然立刻回传
/// `DATA\r\n`、`OK ...\r\n` 或 `REJECTED ...\r\n`。
const DBUS_SASL_PROBE: &[u8] = b"\0AUTH EXTERNAL\r\n";

/// 降级期间写入 `DBUS_SESSION_BUS_ADDRESS` 的地址：`/dev/null` 不是目录，其下的路径必然打不开，
/// 访问会话总线的库都立即失败（与完全没有总线同一表现），不再有人停在握手上。
const UNAVAILABLE_ADDRESS: &str = "unix:path=/dev/null/ziedit-session-bus-unavailable";

#[derive(Debug, Clone, PartialEq, Eq)]
enum BusEndpoint {
    Path(PathBuf),
    Abstract(Vec<u8>),
}

/// 启动入口最先调用：必须早于 GTK 初始化，且此时进程只有当前主线程（全程不派生线程，安全修改环境变量）。
/// 返回会话总线是否可用。
pub fn guard_startup() -> bool {
    let available = session_bus_answers(PROBE_TIMEOUT);
    if !available {
        // SAFETY：本函数早于一切后台线程创建，且 `session_bus_answers` 严格单线程执行，
        // 调用 `set_var` 时进程保证只有当前主线程，不存在环境变量读写竞争。
        unsafe {
            std::env::set_var("DBUS_SESSION_BUS_ADDRESS", UNAVAILABLE_ADDRESS);
            std::env::set_var("NO_AT_BRIDGE", "1");
        }
    }
    available
}

fn session_bus_answers(timeout: Duration) -> bool {
    let Some(address) = resolve_session_bus_address() else {
        return false;
    };
    probe_bus_address(&address, timeout)
}

/// 解析待探测的 D-Bus 会话总线地址：优先 `DBUS_SESSION_BUS_ADDRESS`，缺失时按 XDG 规范探测 `$XDG_RUNTIME_DIR/bus`。
fn resolve_session_bus_address() -> Option<String> {
    if let Ok(addr) = std::env::var("DBUS_SESSION_BUS_ADDRESS") {
        let trimmed = addr.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    if let Ok(runtime_dir) = std::env::var("XDG_RUNTIME_DIR") {
        let trimmed = runtime_dir.trim();
        if !trimmed.is_empty() {
            return Some(format!("unix:path={trimmed}/bus"));
        }
    }
    None
}

/// D-Bus 地址百分号解码（如 `%20` → 空格）。
fn unescape_dbus_value(raw: &str) -> Vec<u8> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3])
            && let Ok(val) = u8::from_str_radix(hex, 16)
        {
            out.push(val);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    out
}

/// 从 `DBUS_SESSION_BUS_ADDRESS`（支持 `;` 分隔多条目）解析所有 `unix:path=` / `unix:abstract=` 端点。
fn parse_unix_endpoints(address: &str) -> Vec<BusEndpoint> {
    let mut endpoints = Vec::new();
    for entry in address.split(';') {
        let entry = entry.trim();
        let Some(params) = entry.strip_prefix("unix:") else {
            continue;
        };
        for pair in params.split(',') {
            if let Some(path_raw) = pair.strip_prefix("path=") {
                let decoded = unescape_dbus_value(path_raw);
                if !decoded.is_empty() {
                    use std::os::unix::ffi::OsStringExt;
                    endpoints.push(BusEndpoint::Path(PathBuf::from(
                        std::ffi::OsString::from_vec(decoded),
                    )));
                    break;
                }
            } else if let Some(abs_raw) = pair.strip_prefix("abstract=") {
                let decoded = unescape_dbus_value(abs_raw);
                if !decoded.is_empty() {
                    endpoints.push(BusEndpoint::Abstract(decoded));
                    break;
                }
            }
        }
    }
    endpoints
}

/// 在单个截止时间预算内顺序探测解析出的全部 Unix 端点；只要任一端点完成 SASL 应答即返回 `true`。
fn probe_bus_address(address: &str, timeout: Duration) -> bool {
    let endpoints = parse_unix_endpoints(address);
    if endpoints.is_empty() {
        // 认不出的地址形态（tcp:、nonce-tcp:、unix:runtime=yes、unix:dir= 等）不等于"无总线"：
        // 解析得出就按可用处理，单实例与托盘照常工作；只有 unix 端点存在却不应答才判不可用
        return zbus::Address::session().is_ok();
    }
    let deadline = Instant::now() + timeout;
    for endpoint in endpoints {
        if Instant::now() >= deadline {
            return false;
        }
        if probe_endpoint(&endpoint, deadline) {
            return true;
        }
    }
    false
}

fn endpoint_socket_addr(endpoint: &BusEndpoint) -> Option<SocketAddr> {
    match endpoint {
        BusEndpoint::Path(path) => SocketAddr::from_pathname(path).ok(),
        BusEndpoint::Abstract(name) => SocketAddr::from_abstract_name(name).ok(),
    }
}

fn is_valid_sasl_reply(buf: &[u8]) -> bool {
    let Some(nl) = buf.iter().position(|&b| b == b'\n') else {
        return false;
    };
    let line = &buf[..nl];
    line.starts_with(b"OK ")
        || line.starts_with(b"DATA")
        || line.starts_with(b"REJECTED")
        || line.starts_with(b"ERROR")
}

/// 严格单线程非阻塞探测单个 Unix 域套接字：连接后置非阻塞，在 `deadline` 前写出 D-Bus SASL
/// 探针并等待首个完整应答行。
fn probe_endpoint(endpoint: &BusEndpoint, deadline: Instant) -> bool {
    let Some(addr) = endpoint_socket_addr(endpoint) else {
        return false;
    };
    let Ok(mut stream) = UnixStream::connect_addr(&addr) else {
        return false;
    };
    if stream.set_nonblocking(true).is_err() {
        return false;
    }

    // 1. 写出最小 SASL 探测帧（单线程非阻塞，受同一 deadline 约束）
    let mut written = 0usize;
    while written < DBUS_SASL_PROBE.len() {
        match stream.write(&DBUS_SASL_PROBE[written..]) {
            Ok(0) => return false,
            Ok(n) => written += n,
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted) => {
                if Instant::now() >= deadline {
                    return false;
                }
                std::thread::sleep(
                    POLL_INTERVAL.min(deadline.saturating_duration_since(Instant::now())),
                );
            }
            Err(_) => return false,
        }
    }

    // 2. 等待总线守护进程返回首个 SASL 应答行（最多读 256 字节即可判定）
    let mut reply = Vec::with_capacity(64);
    let mut chunk = [0u8; 64];
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => return false,
            Ok(n) => {
                reply.extend_from_slice(&chunk[..n]);
                if is_valid_sasl_reply(&reply) {
                    return true;
                }
                if reply.len() >= 256 || reply.contains(&b'\n') {
                    return false;
                }
            }
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted) => {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return false;
                }
                std::thread::sleep(POLL_INTERVAL.min(remaining));
            }
            Err(_) => return false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{BusEndpoint, parse_unix_endpoints, probe_bus_address};
    use std::io::{Read, Write};
    use std::os::unix::net::UnixListener;
    use std::path::PathBuf;
    use std::time::{Duration, Instant};

    #[test]
    fn parses_unix_path_and_abstract_bus_addresses() {
        let parsed = parse_unix_endpoints(
            "unix:path=/run/user/1000/bus,guid=abcd;unix:abstract=/tmp/dbus-a%20b,guid=ef01",
        );
        assert_eq!(
            parsed,
            vec![
                BusEndpoint::Path(PathBuf::from("/run/user/1000/bus")),
                BusEndpoint::Abstract(b"/tmp/dbus-a b".to_vec()),
            ]
        );
        assert!(parse_unix_endpoints("tcp:host=127.0.0.1,port=1234").is_empty());
    }

    #[test]
    fn a_missing_socket_returns_unavailable_immediately() {
        let started = Instant::now();
        assert!(!probe_bus_address(
            "unix:path=/dev/null/ziedit-nonexistent-bus",
            Duration::from_secs(5),
        ));
        assert!(started.elapsed() < Duration::from_millis(500));
    }

    #[test]
    fn a_socket_that_replies_to_sasl_probe_is_available() {
        let dir = std::env::temp_dir().join(format!(
            "ziedit-bus-ok-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("bus");
        let listener = UnixListener::bind(&path).unwrap();
        // 仅在测试侧模拟 D-Bus 守护进程；被测 `probe_bus_address` 自身零线程创建。
        let server = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 64];
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(b"OK 0123456789abcdef\r\n");
            }
        });
        let address = format!("unix:path={}", path.display());
        assert!(probe_bus_address(&address, Duration::from_secs(2)));
        let _ = server.join();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_socket_that_never_replies_times_out_in_single_thread_without_spawning() {
        let dir = std::env::temp_dir().join(format!(
            "ziedit-bus-hang-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("bus");
        // 只监听、永不 accept：连接排进内核 backlog 即成功返回，随后的 SASL 探针永远无应答
        let _listener = UnixListener::bind(&path).unwrap();
        let address = format!("unix:path={}", path.display());
        let started = Instant::now();
        assert!(!probe_bus_address(&address, Duration::from_millis(250)));
        let elapsed = started.elapsed();
        assert!(
            elapsed >= Duration::from_millis(200),
            "expected timeout near 250ms, got {elapsed:?}"
        );
        assert!(
            elapsed < Duration::from_secs(2),
            "hung probe exceeded expected timeout budget: {elapsed:?}"
        );
        drop(_listener);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
