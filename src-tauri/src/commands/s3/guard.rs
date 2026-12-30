use super::*;
use std::collections::VecDeque;
use std::sync::{Condvar, LazyLock, Mutex};

// ── SSRF / 云元数据 / DNS Rebinding 防线 ──

/// IP 拦截级别：区分永久禁止（云元数据与保留段）与私网/回环（受 `allow_local_network` 开关控制）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum IpRejection {
    MetadataOrReserved,
    PrivateOrLoopback,
}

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

fn classify_v4(ip: Ipv4Addr) -> Option<IpRejection> {
    let octets = ip.octets();
    // 永久禁止：0.0.0.0/8、169.254.0.0/16、100.100.100.200（云元数据，须优先于 CGNAT 判定）、
    // 多播、广播、文档段与 240.0.0.0/4 保留段。
    if octets[0] == 0
        || octets[0] >= 240
        || ip.is_link_local()
        || ip.is_multicast()
        || ip.is_broadcast()
        || ip.is_documentation()
        || ip == Ipv4Addr::new(100, 100, 100, 200)
    {
        return Some(IpRejection::MetadataOrReserved);
    }
    // 私网与回环：127.0.0.0/8、RFC1918 (10/8, 172.16/12, 192.168/16)、CGNAT (100.64.0.0/10)。
    let is_cgnat = octets[0] == 100 && (octets[1] & 0xc0) == 0x40;
    if ip.is_loopback() || ip.is_private() || is_cgnat {
        return Some(IpRejection::PrivateOrLoopback);
    }
    None
}

/// 从常见 IPv6 转换前缀中递归提取内嵌 IPv4 地址。
fn extract_embedded_v4(v6: Ipv6Addr) -> Option<Ipv4Addr> {
    if let Some(mapped) = v6.to_ipv4_mapped() {
        return Some(mapped);
    }
    // IPv4-compatible IPv6（::a.b.c.d，排除 ::1 与 ::）
    if !v6.is_loopback()
        && !v6.is_unspecified()
        && let Some(compat) = v6.to_ipv4()
    {
        return Some(compat);
    }
    let segments = v6.segments();
    // NAT64 熟知前缀 64:ff9b::/96 内嵌 IPv4（segments[6..=7]）
    if segments[0] == 0x0064
        && segments[1] == 0xff9b
        && segments[2] == 0
        && segments[3] == 0
        && segments[4] == 0
        && segments[5] == 0
    {
        return Some(Ipv4Addr::new(
            (segments[6] >> 8) as u8,
            (segments[6] & 0xff) as u8,
            (segments[7] >> 8) as u8,
            (segments[7] & 0xff) as u8,
        ));
    }
    // 本地 NAT64 前缀 64:ff9b:1::/48 内嵌 IPv4（segments[6..=7]）
    if segments[0] == 0x0064 && segments[1] == 0xff9b && segments[2] == 0x0001 {
        return Some(Ipv4Addr::new(
            (segments[6] >> 8) as u8,
            (segments[6] & 0xff) as u8,
            (segments[7] >> 8) as u8,
            (segments[7] & 0xff) as u8,
        ));
    }
    // 6to4 前缀 2002::/16 内嵌 IPv4（segments[1..=2]）
    if segments[0] == 0x2002 {
        return Some(Ipv4Addr::new(
            (segments[1] >> 8) as u8,
            (segments[1] & 0xff) as u8,
            (segments[2] >> 8) as u8,
            (segments[2] & 0xff) as u8,
        ));
    }
    // Teredo 前缀 2001:0000::/32 内嵌客户端 IPv4（segments[6..=7] 按位取反）
    if segments[0] == 0x2001 && segments[1] == 0x0000 {
        let hi = segments[6] ^ 0xffff;
        let lo = segments[7] ^ 0xffff;
        return Some(Ipv4Addr::new(
            (hi >> 8) as u8,
            (hi & 0xff) as u8,
            (lo >> 8) as u8,
            (lo & 0xff) as u8,
        ));
    }
    None
}

fn classify_ip(ip: IpAddr) -> Option<IpRejection> {
    match ip {
        IpAddr::V4(v4) => classify_v4(v4),
        IpAddr::V6(v6) => {
            let segments = v6.segments();
            // 云元数据 fd00:ec2::254 必须先于 ULA (fc00::/7) 判定为永久禁止。
            if (segments[0] & 0xffc0) == 0xfe80
                || (segments[0] & 0xffc0) == 0xfec0
                || v6 == Ipv6Addr::new(0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x254)
                || v6.is_unspecified()
                || v6.is_multicast()
            {
                return Some(IpRejection::MetadataOrReserved);
            }
            if let Some(embedded) = extract_embedded_v4(v6)
                && let Some(rejection) = classify_v4(embedded)
            {
                return Some(rejection);
            }
            // 回环 ::1 与 IPv6 ULA (fc00::/7)
            if v6.is_loopback() || (segments[0] & 0xfe00) == 0xfc00 {
                return Some(IpRejection::PrivateOrLoopback);
            }
            None
        }
    }
}

/// 按策略判定 IP 是否禁止访问：
/// - `allow_local_network == false`（出厂默认）：拒绝云元数据/保留段，同时拦截回环、RFC1918、CGNAT、ULA 与转换前缀内嵌私网；
/// - `allow_local_network == true`：放行局域网/回环（如自建 MinIO），但云元数据与保留段仍永久拦截。
pub(super) fn forbidden_ip_with_policy(ip: IpAddr, allow_local_network: bool) -> bool {
    match classify_ip(ip) {
        Some(IpRejection::MetadataOrReserved) => true,
        Some(IpRejection::PrivateOrLoopback) => !allow_local_network,
        None => false,
    }
}

/// 默认严格策略（`allow_local_network = false`）：拦截元数据/保留段与所有私网/回环地址。
#[cfg_attr(not(test), allow(dead_code))]
pub(super) fn forbidden_ip(ip: IpAddr) -> bool {
    forbidden_ip_with_policy(ip, false)
}

pub(super) fn validate_resolved_ips_with_policy(
    host: &str,
    addrs: &[SocketAddr],
    allow_local_network: bool,
) -> Result<(), String> {
    check_metadata_hostname(host)?;
    for addr in addrs {
        match classify_ip(addr.ip()) {
            Some(IpRejection::MetadataOrReserved) => {
                return Err(format!("E6009:{}", addr.ip()));
            }
            Some(IpRejection::PrivateOrLoopback) if !allow_local_network => {
                return Err(format!("S3_FORBIDDEN_PRIVATE_IP:{}", addr.ip()));
            }
            _ => {}
        }
    }
    Ok(())
}

#[cfg_attr(not(test), allow(dead_code))]
pub(super) fn validate_resolved_ips(host: &str, addrs: &[SocketAddr]) -> Result<(), String> {
    validate_resolved_ips_with_policy(host, addrs, false)
}

/// 进程级 DNS 并发限流：最多允许 4 个在途 DNS 解析线程，防止慢 DNS 无界堆积 OS 线程。
const DNS_MAX_CONCURRENT: usize = 4;

struct DnsLimiter {
    in_flight: Mutex<usize>,
    cvar: Condvar,
}

struct DnsPermit(&'static DnsLimiter);

impl Drop for DnsPermit {
    fn drop(&mut self) {
        let mut count = self.0.in_flight.lock().unwrap_or_else(|e| e.into_inner());
        *count = count.saturating_sub(1);
        self.0.cvar.notify_one();
    }
}

impl DnsLimiter {
    fn acquire(&'static self, deadline_at: Instant) -> Option<DnsPermit> {
        let mut count = self.in_flight.lock().unwrap_or_else(|e| e.into_inner());
        while *count >= DNS_MAX_CONCURRENT {
            let remaining = deadline_at.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return None;
            }
            let (guard, wait_res) = self
                .cvar
                .wait_timeout(count, remaining)
                .unwrap_or_else(|e| e.into_inner());
            count = guard;
            if wait_res.timed_out() && *count >= DNS_MAX_CONCURRENT {
                return None;
            }
        }
        *count += 1;
        Some(DnsPermit(self))
    }
}

static DNS_LIMITER: LazyLock<DnsLimiter> = LazyLock::new(|| DnsLimiter {
    in_flight: Mutex::new(0),
    cvar: Condvar::new(),
});

/// 解析并校验目标 host，返回 (host, 已校验 IP 列表) 供客户端锁 IP。
/// 等待 4 路并发信号量与真实 DNS 解析共享同一份 `deadline` 预算，防止慢 DNS 无界堆积 OS 线程。
pub(super) async fn resolve_target_with_policy(
    url: &str,
    deadline: Duration,
    allow_local_network: bool,
) -> Result<(String, Vec<SocketAddr>), String> {
    let parsed = reqwest::Url::parse(url).map_err(|_| "E6001:endpoint".to_string())?;
    let host = parsed
        .host_str()
        .ok_or("E6001:no-host")?
        .trim_matches(['[', ']'])
        .to_string();
    let port = parsed.port_or_known_default().ok_or("E6001:no-port")?;
    check_metadata_hostname(&host)?;
    let deadline_at = Instant::now() + deadline;
    // DNS 解析是阻塞调用：等待信号量与解析等待方都移入阻塞线程池，异步运行时不被冻结。
    let lookup_host = host.clone();
    let addrs: Vec<SocketAddr> = tauri::async_runtime::spawn_blocking(move || {
        use std::net::ToSocketAddrs;
        use std::sync::mpsc::RecvTimeoutError;
        let Some(permit) = DNS_LIMITER.acquire(deadline_at) else {
            return Err("E6004:timeout:dns".to_string());
        };
        let remaining = deadline_at.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            drop(permit);
            return Err("E6004:timeout:dns".to_string());
        }
        // permit 移入解析线程，直至系统解析器真正返回才释放槽位，确保在途 OS 线程数严格 <= 4。
        let (tx, rx) = std::sync::mpsc::channel();
        let spawned = std::thread::Builder::new()
            .name("s3-dns-resolve".into())
            .spawn(move || {
                let _permit = permit;
                let _ = tx.send(
                    (lookup_host.as_str(), port)
                        .to_socket_addrs()
                        .map(|addrs| addrs.collect::<Vec<_>>()),
                );
            });
        if let Err(err) = spawned {
            return Err(format!("E6004:dns:spawn:{err}"));
        }
        match rx.recv_timeout(remaining) {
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
    validate_resolved_ips_with_policy(&host, &addrs, allow_local_network)?;
    Ok((host, addrs))
}

#[allow(dead_code)]
pub(super) async fn resolve_target(
    url: &str,
    deadline: Duration,
) -> Result<(String, Vec<SocketAddr>), String> {
    resolve_target_with_policy(url, deadline, false).await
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

/// 进程级客户端 LRU(8) 复用池：按 `(host, sorted_addrs, connect_timeout, request_timeout)`
/// 复用底层 TLS 会话与连接池，避免每次上传/取图重复初始化 rustls 配置。
const CLIENT_CACHE_CAP: usize = 8;

#[derive(Clone, Debug, PartialEq, Eq)]
struct ClientCacheKey {
    host: String,
    addrs: Vec<SocketAddr>,
    connect_timeout: Duration,
    request_timeout: Duration,
}

static CLIENT_CACHE: LazyLock<Mutex<VecDeque<(ClientCacheKey, reqwest::Client)>>> =
    LazyLock::new(|| Mutex::new(VecDeque::with_capacity(CLIENT_CACHE_CAP)));

/// 禁重定向、禁代理 + 锁定已校验 IP 的客户端（带 LRU(8) 缓存复用）。
pub(super) fn guarded_client(
    host: &str,
    addrs: &[SocketAddr],
    connect_timeout: Duration,
    request_timeout: Duration,
) -> Result<reqwest::Client, String> {
    install_rustls_provider();
    let normalized_host = host.to_ascii_lowercase();
    let mut sorted_addrs = addrs.to_vec();
    sorted_addrs.sort_unstable();
    sorted_addrs.dedup();
    let key = ClientCacheKey {
        host: normalized_host.clone(),
        addrs: sorted_addrs.clone(),
        connect_timeout,
        request_timeout,
    };
    {
        let mut cache = CLIENT_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(pos) = cache.iter().position(|(cached_key, _)| *cached_key == key) {
            let entry = cache.remove(pos).expect("valid cache index");
            let client = entry.1.clone();
            cache.push_back(entry);
            return Ok(client);
        }
    }
    let mut builder = reqwest::Client::builder()
        .connect_timeout(connect_timeout)
        .timeout(request_timeout)
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy();
    if normalized_host.parse::<IpAddr>().is_err() {
        builder = builder.resolve_to_addrs(&normalized_host, &sorted_addrs);
    }
    let client = builder.build().map_err(|e| format!("E6004:client:{e}"))?;
    {
        let mut cache = CLIENT_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(pos) = cache.iter().position(|(cached_key, _)| *cached_key == key) {
            let entry = cache.remove(pos).expect("valid cache index");
            let existing = entry.1.clone();
            cache.push_back(entry);
            return Ok(existing);
        }
        if cache.len() >= CLIENT_CACHE_CAP {
            cache.pop_front();
        }
        cache.push_back((key, client.clone()));
    }
    Ok(client)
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
