//! Linux 会话总线的启动期探测。
//!
//! GTK 初始化期间有两处同步访问会话总线：无障碍桥向总线注册（libdbus，不设超时）与应用注册
//!（`g_bus_get_sync`）。总线套接字存在却不应答时，`gtk_init` 会一直等下去——进程活着、窗口不出现，
//! 连运行日志都到不了初始化。完全没有总线时两处都是立即失败、照常启动，所以卡死只出现在
//!「有套接字、没人应答」的环境（无头验收机上不提供总线地址时偶发，推断是每个用户的默认总线不应答）。
//!
//! 启动入口先限时探测一次：总线应答（连接与 Hello 都完成）则什么都不做；不应答就把会话总线地址
//! 改写成必然连接失败的地址，并关闭无障碍桥——此后所有库都立即失败而不是等待，单实例与托盘
//! 按「没有总线」降级，启动不再依赖会话总线。

use std::sync::mpsc;
use std::time::Duration;

/// 探测等待上限。健康的本机总线毫秒级应答，机器满载时也远低于此；到点未应答即降级。
const PROBE_TIMEOUT: Duration = Duration::from_secs(2);

/// 降级期间写入 `DBUS_SESSION_BUS_ADDRESS` 的地址：`/dev/null` 不是目录，其下的路径必然打不开，
/// 访问会话总线的库都立即失败（与完全没有总线同一表现），不再有人停在握手上。
const UNAVAILABLE_ADDRESS: &str = "unix:path=/dev/null/ziedit-session-bus-unavailable";

/// 启动入口最先调用：必须早于 GTK 初始化，且此时进程只有当前线程（要改环境变量）。
/// 返回会话总线是否可用。
pub fn guard_startup() -> bool {
    let available = session_bus_answers(PROBE_TIMEOUT);
    if !available {
        // SAFETY：调用约定要求此时还没有其它线程，环境变量的读写没有竞争
        unsafe {
            std::env::set_var("DBUS_SESSION_BUS_ADDRESS", UNAVAILABLE_ADDRESS);
            std::env::set_var("NO_AT_BRIDGE", "1");
        }
    }
    available
}

fn session_bus_answers(timeout: Duration) -> bool {
    let Ok(address) = zbus::Address::session() else {
        return false;
    };
    answers_within(timeout, move || connect(address))
}

/// 完整走一次连接与 Hello；握手没走完就不算应答。
fn connect(address: zbus::Address) -> bool {
    zbus::blocking::connection::Builder::address(address)
        .and_then(|builder| builder.build())
        .is_ok()
}

/// 在独立线程里执行一次连接，到点没有拿到结果就按不应答处理。
/// 总线不应答时探测线程会一直停在握手上（进程里多一个闲置线程，不影响启动）。
fn answers_within<F>(timeout: Duration, connect: F) -> bool
where
    F: FnOnce() -> bool + Send + 'static,
{
    let (tx, rx) = mpsc::channel();
    let spawned = std::thread::Builder::new()
        .name("session-bus-probe".into())
        .spawn(move || {
            let _ = tx.send(connect());
        });
    if spawned.is_err() {
        return false;
    }
    rx.recv_timeout(timeout) == Ok(true)
}

#[cfg(test)]
mod tests {
    use super::{answers_within, connect};
    use std::os::unix::net::UnixListener;
    use std::time::{Duration, Instant};

    #[test]
    fn a_bus_that_answers_in_time_is_available() {
        assert!(answers_within(Duration::from_secs(5), || true));
    }

    #[test]
    fn a_bus_that_refuses_the_connection_is_unavailable_without_waiting() {
        let started = Instant::now();
        assert!(!answers_within(Duration::from_secs(30), || false));
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn a_bus_that_never_answers_gives_up_at_the_deadline() {
        let started = Instant::now();
        assert!(!answers_within(Duration::from_millis(200), || {
            std::thread::sleep(Duration::from_secs(30));
            true
        }));
        let elapsed = started.elapsed();
        assert!(elapsed >= Duration::from_millis(200));
        assert!(elapsed < Duration::from_secs(5));
    }

    #[test]
    fn a_socket_that_never_replies_to_hello_is_unavailable() {
        let dir = std::env::temp_dir().join(format!("ziedit-bus-probe-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("bus");
        // 只监听、永不 accept：连接排进内核 backlog 即成功返回，随后的 Hello 永远没有应答
        let _listener = UnixListener::bind(&path).unwrap();
        let address: zbus::Address = format!("unix:path={}", path.display()).parse().unwrap();
        let started = Instant::now();
        assert!(!answers_within(
            Duration::from_millis(300),
            move || connect(address)
        ));
        assert!(started.elapsed() < Duration::from_secs(5));
        drop(_listener);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
