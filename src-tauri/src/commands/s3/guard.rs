use super::*;

// ── SSRF / 云元数据 / DNS Rebinding 防线 ──

/// 云元数据域名黑名单（DNS 解析之前先拒）。
pub(super) fn check_metadata_hostname(host: &str) -> Result<(), String> {
    let lowered = host
        .trim()
        .trim_end_matches('.')
        .trim_matches(['[', ']'])
        .to_ascii_lowercase();
    if matches!(
        lowered.as_str(),
        "metadata.google.internal" | "metadata.goog" | "instance-data"
    ) {
        return Err(format!("E6009:{host}"));
    }
    Ok(())
}

fn forbidden_v4(ip: Ipv4Addr) -> bool {
    // 0.0.0.0/8、169.254.0.0/16、100.100.100.200（云厂商元数据保留地址）、多播、广播、文档段与 240.0.0.0/4 保留段
    ip.octets()[0] == 0
        || ip.octets()[0] >= 240
        || ip.is_link_local()
        || ip.is_multicast()
        || ip.is_broadcast()
        || ip.is_documentation()
        || ip == Ipv4Addr::new(100, 100, 100, 200)
}

/// 允许 RFC1918 与 loopback（局域网 MinIO），拒绝元数据/链路本地/IPv4-mapped/IPv4-compat/NAT64/多播等保留段。
pub(super) fn forbidden_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => forbidden_v4(v4),
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return forbidden_v4(mapped);
            }
            // IPv4-compatible IPv6（::a.b.c.d，排除合法 ::1 loopback）
            if !v6.is_loopback()
                && let Some(compat) = v6.to_ipv4()
            {
                return forbidden_v4(compat);
            }
            let segments = v6.segments();
            // NAT64 熟知前缀 64:ff9b::/96 内嵌 IPv4
            if segments[0] == 0x0064
                && segments[1] == 0xff9b
                && segments[2] == 0
                && segments[3] == 0
                && segments[4] == 0
                && segments[5] == 0
            {
                let embedded = Ipv4Addr::new(
                    (segments[6] >> 8) as u8,
                    (segments[6] & 0xff) as u8,
                    (segments[7] >> 8) as u8,
                    (segments[7] & 0xff) as u8,
                );
                if forbidden_v4(embedded) {
                    return true;
                }
            }
            (segments[0] & 0xffc0) == 0xfe80
                || (segments[0] & 0xffc0) == 0xfec0
                || v6 == Ipv6Addr::new(0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x254)
                || v6.is_unspecified()
                || v6.is_multicast()
        }
    }
}

pub(super) fn validate_resolved_ips(host: &str, addrs: &[SocketAddr]) -> Result<(), String> {
    check_metadata_hostname(host)?;
    for addr in addrs {
        if forbidden_ip(addr.ip()) {
            return Err(format!("E6009:{}", addr.ip()));
        }
    }
    Ok(())
}

/// 解析并校验目标 host，返回 (host, 已校验 IP 列表) 供客户端锁 IP。
/// 解析本身受 `deadline` 约束：DNS 无响应时按超时返回，不拖过命令的硬时限。
pub(super) async fn resolve_target(
    url: &str,
    deadline: Duration,
) -> Result<(String, Vec<SocketAddr>), String> {
    let parsed = reqwest::Url::parse(url).map_err(|_| "E6001:endpoint".to_string())?;
    let host = parsed
        .host_str()
        .ok_or("E6001:no-host")?
        .trim_matches(['[', ']'])
        .to_string();
    let port = parsed.port_or_known_default().ok_or("E6001:no-port")?;
    check_metadata_hostname(&host)?;
    // DNS 解析是阻塞调用：解析线程与等待方都移入阻塞线程池，异步运行时不被冻结。
    let lookup_host = host.clone();
    let addrs: Vec<SocketAddr> = tauri::async_runtime::spawn_blocking(move || {
        use std::net::ToSocketAddrs;
        use std::sync::mpsc::RecvTimeoutError;
        // 系统解析器不设时限，故用独立 std 线程解析、本线程只等到 deadline；
        // 超时后解析线程自然结束，不阻塞命令返回。
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx.send(
                (lookup_host.as_str(), port)
                    .to_socket_addrs()
                    .map(|addrs| addrs.collect::<Vec<_>>()),
            );
        });
        match rx.recv_timeout(deadline) {
            Ok(result) => result.map_err(|e| format!("E6004:dns:{e}")),
            Err(RecvTimeoutError::Timeout) => Err("E6004:timeout:dns".to_string()),
            Err(RecvTimeoutError::Disconnected) => Err("E6004:dns:resolver".to_string()),
        }
    })
    .await
    .map_err(|e| format!("E6004:dns:{e}"))??;
    if addrs.is_empty() {
        return Err("E6004:dns:empty".into());
    }
    validate_resolved_ips(&host, &addrs)?;
    Ok((host, addrs))
}

/// 测试连接的共享预算：DNS 解析与建连 / 请求顺序执行，各自从同一份 [`TEST_CONNECT_TIMEOUT`] 里扣。
/// 返回解析之后留给建连 / 请求的时长；预算已用尽则不再发起请求。
pub(super) fn test_budget(elapsed: Duration) -> Result<Duration, String> {
    let remaining = TEST_CONNECT_TIMEOUT.saturating_sub(elapsed);
    if remaining.is_zero() {
        return Err("E6004:timeout".to_string());
    }
    Ok(remaining)
}

/// rustls 加密 provider 全局幂等安装：reqwest 0.13 走 rustls-no-provider（不带默认
/// provider），必须在首次构造 TLS 客户端前装好。显式选 ring 后端（规避 aws-lc-sys 的
/// C 构建链），Once 保证进程内只装一次；重复安装会失败，失败即说明已装好，忽略之。
pub(super) fn install_rustls_provider() {
    static RUSTLS_PROVIDER: std::sync::Once = std::sync::Once::new();
    RUSTLS_PROVIDER.call_once(|| {
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
}

/// 禁重定向、禁代理 + 锁定已校验 IP 的客户端。
pub(super) fn guarded_client(
    host: &str,
    addrs: &[SocketAddr],
    connect_timeout: Duration,
    request_timeout: Duration,
) -> Result<reqwest::Client, String> {
    install_rustls_provider();
    let mut builder = reqwest::Client::builder()
        .connect_timeout(connect_timeout)
        .timeout(request_timeout)
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy();
    if host.parse::<IpAddr>().is_err() {
        builder = builder.resolve_to_addrs(host, addrs);
    }
    builder.build().map_err(|e| format!("E6004:client:{e}"))
}

/// 上传前静态校验（发起任何连接之前拒绝；E6001/E6002/E6003）
pub fn validate_put(endpoint: &str, allow_insecure: bool, size: usize) -> Result<(), String> {
    let ep = parse_endpoint(endpoint)?;
    if !ep.is_https && !allow_insecure {
        // 明文 http 端点须显式豁免（局域网 MinIO）；拒绝发生在建连前——零网络口径
        return Err("E6002".into());
    }
    if size > MAX_OBJECT_BYTES {
        return Err(format!("E6003:{}", size));
    }
    Ok(())
}

/// URL 三元组（scheme / 小写 host / 有效端口）；读侧零请求边界按全等比较。
pub(super) fn url_origin(url: &str) -> Result<(String, String, u16), String> {
    let parsed = reqwest::Url::parse(url).map_err(|e| format!("E6010:url:{e}"))?;
    let scheme = parsed.scheme().to_ascii_lowercase();
    if scheme != "https" && scheme != "http" {
        return Err(format!("E6010:scheme {scheme}"));
    }
    let host = parsed
        .host_str()
        .ok_or("E6010:no host")?
        .trim_matches(['[', ']'])
        .to_ascii_lowercase();
    let port = parsed.port_or_known_default().ok_or("E6010:no port")?;
    Ok((scheme, host, port))
}

pub(super) fn origin_matches(url: &str, base: &str) -> Result<bool, String> {
    Ok(url_origin(url)? == url_origin(base)?)
}

/// 公网基址全等校验（保留旧纯函数名：目标与基址的 scheme+host+port 必须完全一致）
#[cfg(test)]
pub fn host_allowed(url: &str, allowed_base: &str) -> Result<bool, String> {
    origin_matches(url, allowed_base)
}
