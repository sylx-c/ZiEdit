//! s3 —— 图床网络例外通道（ADR 016 Rev.2：应用唯一三条受控 S3 出网命令）。
//! 出网面：`s3_put_object`（SigV4 PUT Object，≤20MB 单次）、`s3_get_image`（公网基址
//! 只读 GET + 磁盘缓存）、`s3_test_connection`（桶级 SigV4 HEAD 连通性探针，3s 硬超时）。
//! 凭据归属：明文 AK/SK 只存在于 Rust 内存与 OS 用户级加密保险库（`vault.rs`）；三个命令
//! 均自读持久化 settings.json 与保险库，前端不再透传 endpoint/bucket/凭据/基址。
//! 边界：端点与桶指纹强绑定（变更即 E6008 拒发）；默认强制 HTTPS（内网明文须显式豁免，
//! 且豁免后仍拦截云元数据地址）；DNS 解析后拒绝链路本地/元数据段并用 `resolve_to_addrs`
//! 锁定已校验 IP；客户端禁重定向、禁代理。错误只含阶段与状态码（移除 URL，不回传响应体），
//! 全程不记录明文凭据。
//! 上传前按真实魔数校验（拒绝伪装扩展名、AVIF 与未知格式），默认剥离 EXIF/GPS/XMP
//! （JPEG 摆正方向后重编码、PNG 重编码、WebP RIFF 块过滤、GIF 块级去注释、SVG 白名单净化）。
use super::s3_sigv4::{
    EMPTY_SHA256, SigV4, amz_timestamps_from_unix, build_head_parts, build_put_parts, hex_lower,
    parse_endpoint, sha256, sigv4_authorization,
};
use crate::vault::{
    S3CredentialStatus, SecretString, Vault, VaultError, VaultRecord, target_fingerprint,
};
use image::codecs::gif::GifDecoder;
use image::codecs::jpeg::{JpegDecoder, JpegEncoder};
use image::codecs::png::PngEncoder;
use image::codecs::webp::WebPDecoder;
use image::metadata::Orientation;
use image::{
    AnimationDecoder, DynamicImage, ImageDecoder, ImageEncoder, ImageFormat, ImageReader, Limits,
};
use quick_xml::events::attributes::Attribute;
use quick_xml::events::{BytesStart, Event};
use quick_xml::{Reader, Writer};
use serde::{Deserialize, Serialize};
use std::io::Cursor;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// 对象体上限（单次 PUT ≤20MB，超限拒绝不做 multipart）
pub const MAX_OBJECT_BYTES: usize = 20 * 1024 * 1024;
/// 取图响应体上限（与上传同口径：图床图即上传物，≤20MB）
const MAX_IMAGE_BYTES: u64 = 20 * 1024 * 1024;
/// 磁盘缓存总量上限（256MB，超限 LRU 淘汰）
pub const IMAGE_CACHE_CAP: u64 = 256 * 1024 * 1024;
/// 上传与取图超时
const REQ_TIMEOUT: Duration = Duration::from_secs(30);
/// 测试连接的硬超时预算：DNS 解析与建连 / 请求两段共用，合计 3 秒内返回
pub const TEST_CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
/// 上传解码尺寸上限（防解压炸弹）
const MAX_UPLOAD_DIMENSION: u32 = 16384;
/// 上传解码内存上限
const MAX_UPLOAD_ALLOC: u64 = 128 * 1024 * 1024;
fn now_unix() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

// ── 持久化配置（后端自读，杜绝前端透传目标地址） ──

/// settings.json 中与图床相关的只读视图（未知字段忽略）。
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct SettingsView {
    image_host_enabled: bool,
    s3_endpoint: String,
    s3_region: String,
    s3_bucket: String,
    s3_address_style: String,
    s3_allow_insecure: bool,
    public_base_url: String,
    s3_strip_metadata: Option<bool>,
    s3_prefix: String,
}

/// 归一化后的图床目标（网络请求只允许发往这里的 endpoint/bucket/公网基址）。
#[derive(Clone, Debug)]
struct ImageHostConfig {
    enabled: bool,
    endpoint: String,
    region: String,
    bucket: String,
    style: String,
    allow_insecure: bool,
    public_base_url: String,
    strip_metadata: bool,
    /// 对象键前缀（settings.s3Prefix，去尾部斜杠）：上传的对象键必须落在其下
    key_prefix: String,
}

impl ImageHostConfig {
    fn from_settings(settings: &SettingsView) -> Self {
        let region = if settings.s3_region.trim().is_empty() {
            "us-east-1".to_string()
        } else {
            settings.s3_region.trim().to_string()
        };
        let style = if settings.s3_address_style == "virtual-host" {
            "virtual-host"
        } else {
            "path"
        }
        .to_string();
        Self {
            enabled: settings.image_host_enabled,
            endpoint: settings.s3_endpoint.trim().to_string(),
            region,
            bucket: settings.s3_bucket.trim().to_string(),
            style,
            allow_insecure: settings.s3_allow_insecure,
            public_base_url: settings.public_base_url.trim().to_string(),
            strip_metadata: settings.s3_strip_metadata.unwrap_or(true),
            // 与前端 buildObjectKey 同口径：前缀统一剥离首尾 `/` 与 `\`，杜绝拼出 `//键`
            key_prefix: settings.s3_prefix.trim_matches(['/', '\\']).to_string(),
        }
    }

    fn load(path: &Path) -> Result<Self, String> {
        read_settings(path).map(|settings| Self::from_settings(&settings))
    }

    fn fingerprint(&self) -> String {
        target_fingerprint(&self.endpoint, &self.region, &self.bucket, &self.style)
    }

    fn require_s3_target(&self, require_enabled: bool) -> Result<(), String> {
        if require_enabled && !self.enabled {
            return Err("E6001:disabled".into());
        }
        if self.endpoint.is_empty() || self.bucket.is_empty() {
            return Err("E6001:config".into());
        }
        Ok(())
    }

    /// 公网基址是公开 URL 与受限取图的唯一根：空或非法 http(s) URL 都无法生成可访问的
    /// 图片链接，必须在出网之前拒绝（后端兜底；前端弹窗有更友好的本地提示）。
    fn require_public_base_url(&self) -> Result<(), String> {
        let parsed = reqwest::Url::parse(&self.public_base_url)
            .map_err(|_| "E6001:public-base-url".to_string())?;
        if parsed.scheme() != "https" && parsed.scheme() != "http" {
            return Err("E6001:public-base-url".into());
        }
        if parsed.host_str().is_none() {
            return Err("E6001:public-base-url".into());
        }
        Ok(())
    }
}

/// 阿里云 OSS 的 S3 兼容端点（`*.aliyuncs.com`）要求 SigV4 区域名不含 `oss-` 前缀
/// （scope 形如 /cn-hangzhou/s3/…，写 `oss-cn-hangzhou` 会被直接判 403）。这里在出网前
/// 拦下并给出去除前缀的明确指引；界面侧（图床弹窗）有同样的前置拦截与本地化文案。
fn reject_oss_region_prefix(endpoint: &str, region: &str) -> Result<(), String> {
    let host = parse_endpoint(endpoint)?.host_header;
    let host = host.split(':').next().unwrap_or("").to_ascii_lowercase();
    let region = region.trim();
    if host.ends_with("aliyuncs.com") && region.to_ascii_lowercase().starts_with("oss-") {
        return Err(format!(
            "E6001:region:阿里云 OSS 的区域名须去掉 oss- 前缀（{region} → {}）",
            region.trim_start_matches("oss-")
        ));
    }
    Ok(())
}

/// 预处理可能改写输出格式：旋转 WebP 摆正后转码输出 PNG 时，落盘对象键后缀同步修正为
/// `.png`，保证对象键扩展名与 Content-Type 严格一致（实际键经 S3PutResult.key 回传前端）。
fn effective_object_key(key: &str, mime: &str) -> String {
    let is_png = mime == "image/png";
    // 对象键可含中文等多字节字符（命名模板带 {name} 时）：切末 5 个字节前先确认落在字符边界上，
    // 否则 `截图.png` 这类键会在切片处 panic，整次上传失败
    let at = key.len().saturating_sub(5);
    if is_png && key.is_char_boundary(at) && key[at..].eq_ignore_ascii_case(".webp") {
        return format!("{}.png", &key[..at]);
    }
    key.to_string()
}

/// 上传内容的解码与错误映射：有界解码（20 MiB 上限）在分配解码缓冲之前拦截超限输入
/// ——超限 E6003（带精确字节数），非法 Base64 E6001:content:*（文案与历史口径逐字一致）。
fn decode_upload_content(encoded: &str) -> Result<Vec<u8>, String> {
    super::misc::base64_decode_bounded(encoded, MAX_OBJECT_BYTES).map_err(|e| match e {
        super::misc::Base64DecodeError::TooLarge(bytes) => format!("E6003:{bytes}"),
        other => format!("E6001:content:{other}"),
    })
}

/// 凭据入库前的唯一校验口：先 trim 再判空——手工粘贴的 AK/SK 常带尾随换行或空格，
/// 原样入库会让签名密钥含不可见字符（用户反复 403 却看不到原因）。
fn validate_credentials(access_key_id: &str, secret_access_key: &str) -> Result<(), String> {
    if access_key_id.trim().is_empty() || secret_access_key.trim().is_empty() {
        return Err("E6001:credentials".into());
    }
    Ok(())
}

fn settings_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    crate::paths::config_dir(app)
        .map(|dir| dir.join("settings.json"))
        .map_err(|e| format!("E6001:config:{e}"))
}

fn read_settings(path: &Path) -> Result<SettingsView, String> {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| "E6001:settings".to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(SettingsView::default()),
        Err(e) => Err(format!("E6001:settings:{e}")),
    }
}

fn verify_target(config: &ImageHostConfig, record: &VaultRecord) -> Result<(), String> {
    if record.target_fingerprint != config.fingerprint() {
        return Err("E6008:credential-target-mismatch".into());
    }
    Ok(())
}

fn load_vault_credentials(vault: &Vault, config: &ImageHostConfig) -> Result<VaultRecord, String> {
    match vault.load() {
        Ok(Some(record)) => {
            if record.access_key_id.is_empty() || record.secret_access_key.is_empty() {
                return Err("E6011:credentials-empty".into());
            }
            verify_target(config, &record)?;
            Ok(record)
        }
        Ok(None) => Err("E6011:credentials-missing".into()),
        Err(VaultError::Corrupted) => Err("E6011:vault-corrupted".into()),
        // 钥匙串锁定：凭据还在、只是读不了。报专用码让界面提示解锁，不落进「凭据缺失 / 密文损坏」
        Err(VaultError::Locked) => Err("E6011:vault-locked".into()),
        Err(e) => Err(format!("E6011:{e}")),
    }
}

// ── SSRF / 云元数据 / DNS Rebinding 防线 ──

/// 云元数据域名黑名单（DNS 解析之前先拒）。
fn check_metadata_hostname(host: &str) -> Result<(), String> {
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
fn forbidden_ip(ip: IpAddr) -> bool {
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

fn validate_resolved_ips(host: &str, addrs: &[SocketAddr]) -> Result<(), String> {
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
async fn resolve_target(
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
fn test_budget(elapsed: Duration) -> Result<Duration, String> {
    let remaining = TEST_CONNECT_TIMEOUT.saturating_sub(elapsed);
    if remaining.is_zero() {
        return Err("E6004:timeout".to_string());
    }
    Ok(remaining)
}

/// rustls 加密 provider 全局幂等安装：reqwest 0.13 走 rustls-no-provider（不带默认
/// provider），必须在首次构造 TLS 客户端前装好。显式选 ring 后端（规避 aws-lc-sys 的
/// C 构建链），Once 保证进程内只装一次；重复安装会失败，失败即说明已装好，忽略之。
fn install_rustls_provider() {
    static RUSTLS_PROVIDER: std::sync::Once = std::sync::Once::new();
    RUSTLS_PROVIDER.call_once(|| {
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
}

/// 禁重定向、禁代理 + 锁定已校验 IP 的客户端。
fn guarded_client(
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

// ── 凭据管理命令（零前端明文回显） ──

#[tauri::command]
pub async fn s3_credentials_save(
    app: tauri::AppHandle,
    access_key_id: String,
    secret_access_key: String,
) -> Result<S3CredentialStatus, String> {
    // 入参先 trim 再判空（validate_credentials 校验与下面的入库使用同一份归一化结果），
    // 随后立刻收进离开作用域即擦除的容器：任何提前返回都不会把明文留在普通缓冲里原样释放
    validate_credentials(&access_key_id, &secret_access_key)?;
    let access_key_id = SecretString::from_bytes(access_key_id.trim().as_bytes().to_vec());
    let secret_access_key = SecretString::from_bytes(secret_access_key.trim().as_bytes().to_vec());
    let config = ImageHostConfig::load(&settings_path(&app)?)?;
    config.require_s3_target(false)?;
    let record = VaultRecord {
        version: 1,
        access_key_id,
        secret_access_key,
        target_fingerprint: config.fingerprint(),
        saved_at_unix: now_unix(),
    };
    // 记录本体由 SecretString::Drop 负责擦除
    let vault = Vault::new(&app).map_err(|e| format!("E6011:{e}"))?;
    vault.save(&record).map_err(|e| format!("E6011:{e}"))?;
    Ok(vault.status(&config.fingerprint()))
}

#[tauri::command]
pub async fn s3_credentials_status(app: tauri::AppHandle) -> Result<S3CredentialStatus, String> {
    // 保险库访问是阻塞调用（Linux 走 Secret Service D-Bus，macOS 可能弹钥匙串授权）：
    // 同步命令会在主线程上执行、卡住窗口事件循环，故移到阻塞线程池
    tauri::async_runtime::spawn_blocking(move || {
        let config = ImageHostConfig::load(&settings_path(&app)?)?;
        let vault = Vault::new(&app).map_err(|e| format!("E6011:{e}"))?;
        Ok(vault.status(&config.fingerprint()))
    })
    .await
    .map_err(|e| format!("E6011:{e}"))?
}

#[tauri::command]
pub async fn s3_credentials_clear(app: tauri::AppHandle) -> Result<(), String> {
    // 同上：不在主线程上访问保险库
    tauri::async_runtime::spawn_blocking(move || {
        let vault = Vault::new(&app).map_err(|e| format!("E6011:{e}"))?;
        vault.clear().map_err(|e| format!("E6011:{e}"))
    })
    .await
    .map_err(|e| format!("E6011:{e}"))?
}

// ── 测试连接（桶级 SigV4 HEAD，3s 硬超时） ──

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct S3TestResult {
    pub ok: bool,
    pub status: u16,
    pub latency_ms: u64,
    /// HTTP 失败时的前端错误哨兵（E6005 非 2xx / E6006 403；成功为 null）
    pub code: Option<String>,
}

#[tauri::command]
pub async fn s3_test_connection(app: tauri::AppHandle) -> Result<S3TestResult, String> {
    let config = ImageHostConfig::load(&settings_path(&app)?)?;
    config.require_s3_target(false)?;
    // OSS 兼容端点下的 oss- 前缀区域在出网前拦截（含去除前缀的指引）
    reject_oss_region_prefix(&config.endpoint, &config.region)?;
    validate_put(&config.endpoint, config.allow_insecure, 0)?;
    let (url, host_header, canonical_uri) =
        build_head_parts(&config.endpoint, &config.bucket, &config.style)?;
    // 先过端点安全防线（云元数据 / 链路本地 / 禁网段），再取凭据：被禁端点无论凭据状态一律 E6009，不因 E6008 掩盖
    let started = Instant::now();
    let (host, addrs) = resolve_target(&url, TEST_CONNECT_TIMEOUT).await?;
    // 解析耗时从同一预算里扣除：两段合计不超过硬超时（解析快用满预算时不再发起建连）
    let remaining = test_budget(started.elapsed())?;
    let vault = Vault::new(&app).map_err(|e| format!("E6011:{e}"))?;
    let record = load_vault_credentials(&vault, &config)?;
    let client = guarded_client(&host, &addrs, remaining, remaining)?;
    let (amz_date, date_stamp) = amz_timestamps_from_unix(now_unix());
    let auth = sigv4_authorization(&SigV4 {
        method: "HEAD",
        canonical_uri: &canonical_uri,
        query: "",
        headers: &[
            ("host".into(), host_header),
            ("x-amz-content-sha256".into(), EMPTY_SHA256.into()),
            ("x-amz-date".into(), amz_date.clone()),
        ],
        payload_hash: EMPTY_SHA256,
        amz_date: &amz_date,
        date_stamp: &date_stamp,
        region: &config.region,
        service: "s3",
        access_key: record.access_key_id.expose(),
        secret: record.secret_access_key.expose(),
    });
    let started = Instant::now();
    let response = client
        .head(&url)
        .header("Authorization", auth)
        .header("x-amz-date", &amz_date)
        .header("x-amz-content-sha256", EMPTY_SHA256)
        .send()
        .await
        .map_err(network_error)?;
    let latency_ms = started.elapsed().as_millis() as u64;
    let status = response.status().as_u16();
    let ok = (200..300).contains(&status);
    let code = if ok {
        None
    } else if status == 403 {
        Some("E6006".to_string())
    } else {
        Some("E6005".to_string())
    };
    Ok(S3TestResult {
        ok,
        status,
        latency_ms,
        code,
    })
}

// ── 写侧命令（仅显式上传动作时被调） ──

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S3PutRequest {
    /// 对象键（含前缀与模板展开结果）
    pub key: String,
    pub content_base64: String,
    /// 前端声明的 MIME 不参与校验（一律按真实魔数判定），保留字段仅兼容 IPC 结构。
    #[allow(dead_code)]
    pub content_type: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct S3PutResult {
    pub status: u16,
    pub etag: Option<String>,
    /// 1.0.2 可选：服务端实际落盘的对象键（旋转 WebP 摆正转 PNG 时后缀已同步修正）；
    /// 与请求键一致时不回传，前端缺省沿用请求键构造公开 URL。
    pub key: Option<String>,
}

/// 阶段标签（dns/connect/tls/write/read/timeout——reqwest 错误面按
/// kind 与源链 best-effort 归类；对外错误移除 URL）
fn stage_of(err: &reqwest::Error) -> &'static str {
    if err.is_timeout() {
        "timeout"
    } else if err.is_connect() {
        let s = err.to_string().to_ascii_lowercase();
        if s.contains("dns") {
            "dns"
        } else if s.contains("tls") {
            "tls"
        } else {
            "connect"
        }
    } else {
        "read"
    }
}

fn network_error(err: reqwest::Error) -> String {
    format!("E6004:{}:{}", stage_of(&err), err.without_url())
}

fn response_error(status: u16) -> String {
    let code = if status == 403 { "E6006" } else { "E6005" };
    format!("{code}:{status}")
}

/// 对象键形态校验并归一化：键在参与 URL / 规范 URI 拼接之前强制剥离首尾 `/`（前端对带首斜杠
/// 的前缀会拼出 `/前缀/键`，不归一就会产生 `//键`——客户端签名 URI 与服务端规范化 URI
/// 不一致会直接 403），再校验非空、无空段、无 `.` / `..` 段；配置了前缀时，键必须落在
/// 前缀之下——WebView 传来的键不得决定前缀之外的目标。返回归一化后的键供拼接复用。
fn validate_object_key(key: &str, prefix: &str) -> Result<String, String> {
    let body = key.trim_matches('/');
    if body.is_empty()
        || body
            .split('/')
            .any(|segment| segment.is_empty() || segment == "." || segment == "..")
    {
        return Err("E6001:key".into());
    }
    let prefix = prefix.trim_matches(['/', '\\']);
    if !prefix.is_empty() && !body.starts_with(&format!("{prefix}/")) {
        return Err("E6001:key-prefix".into());
    }
    Ok(body.to_string())
}

#[tauri::command]
pub async fn s3_put_object(
    app: tauri::AppHandle,
    req: S3PutRequest,
) -> Result<S3PutResult, String> {
    let config = ImageHostConfig::load(&settings_path(&app)?)?;
    config.require_s3_target(true)?;
    // 公网基址与 OSS 区域前缀在出网之前强校验：配置缺陷不产生任何网络动作
    config.require_public_base_url()?;
    reject_oss_region_prefix(&config.endpoint, &config.region)?;
    let key = validate_object_key(&req.key, &config.key_prefix)?;
    let bytes = decode_upload_content(&req.content_base64)?;
    validate_put(&config.endpoint, config.allow_insecure, bytes.len())?;
    let (url, host_header, canonical_uri) =
        build_put_parts(&config.endpoint, &config.bucket, &key, &config.style)?;
    // 先过端点安全防线（云元数据 / 链路本地 / 禁网段），再校验内容、取凭据：被禁端点无论凭据与内容如何一律 E6009
    let (host, addrs) = resolve_target(&url, REQ_TIMEOUT).await?;
    let vault = Vault::new(&app).map_err(|e| format!("E6011:{e}"))?;
    let record = load_vault_credentials(&vault, &config)?;
    let strip = config.strip_metadata;
    let prepared = tauri::async_runtime::spawn_blocking(move || prepare_upload(&bytes, strip))
        .await
        .map_err(|e| format!("E6007:join:{e}"))??;
    if prepared.bytes.len() > MAX_OBJECT_BYTES {
        return Err(format!("E6003:{}", prepared.bytes.len()));
    }
    // 预处理改写输出格式（旋转 WebP 摆正转 PNG）时，落盘键与请求三要素按实际键重算
    let effective_key = effective_object_key(&key, prepared.mime);
    let (url, host_header, canonical_uri) = if effective_key == key {
        (url, host_header, canonical_uri)
    } else {
        build_put_parts(
            &config.endpoint,
            &config.bucket,
            &effective_key,
            &config.style,
        )?
    };
    // PUT 用载荷真实十六进制小写 SHA-256（不再 UNSIGNED-PAYLOAD）：五家 S3 兼容服务商
    // 100% 支持，明文 HTTP 内网与严格网关下也不拒收，并附带端到端防篡改校验。
    let payload_hash = hex_lower(&sha256(&prepared.bytes));
    let client = guarded_client(&host, &addrs, REQ_TIMEOUT, REQ_TIMEOUT)?;
    let (amz_date, date_stamp) = amz_timestamps_from_unix(now_unix());
    let auth = sigv4_authorization(&SigV4 {
        method: "PUT",
        canonical_uri: &canonical_uri,
        query: "",
        headers: &[
            ("host".into(), host_header),
            ("x-amz-content-sha256".into(), payload_hash.clone()),
            ("x-amz-date".into(), amz_date.clone()),
        ],
        payload_hash: &payload_hash,
        amz_date: &amz_date,
        date_stamp: &date_stamp,
        region: &config.region,
        service: "s3",
        access_key: record.access_key_id.expose(),
        secret: record.secret_access_key.expose(),
    });
    let response = client
        .put(&url)
        .header("Authorization", auth)
        .header("x-amz-date", &amz_date)
        .header("x-amz-content-sha256", &payload_hash)
        .header(reqwest::header::CONTENT_TYPE, prepared.mime)
        .body(prepared.bytes)
        .send()
        .await
        .map_err(network_error)?;
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        return Err(response_error(status));
    }
    let etag = response
        .headers()
        .get(reqwest::header::ETAG)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim_matches('"').to_string());
    // 实际落盘键仅在与请求键不一致（后缀已被修正）时回传；前端优先用它构造公开 URL
    Ok(S3PutResult {
        status,
        etag,
        key: (effective_key != key).then_some(effective_key),
    })
}

// ── 读侧命令（普通 HTTPS GET + 磁盘缓存；非 S3 API，无签名） ──

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct S3GetImageResult {
    pub mime: String,
    pub data_base64: String,
    pub cached: bool,
}

/// URL 三元组（scheme / 小写 host / 有效端口）；读侧零请求边界按全等比较。
fn url_origin(url: &str) -> Result<(String, String, u16), String> {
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

fn origin_matches(url: &str, base: &str) -> Result<bool, String> {
    Ok(url_origin(url)? == url_origin(base)?)
}

/// 公网基址全等校验（保留旧纯函数名：目标与基址的 scheme+host+port 必须完全一致）
#[cfg(test)]
pub fn host_allowed(url: &str, allowed_base: &str) -> Result<bool, String> {
    origin_matches(url, allowed_base)
}

/// 魔数嗅探（缓存命中无 Content-Type 时的 MIME 判定；不识别返回 None → 调用方拒缓存）
pub fn sniff_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
        return Some("image/png");
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("image/jpeg");
    }
    if bytes.starts_with(b"GIF8") {
        return Some("image/gif");
    }
    if bytes.starts_with(b"RIFF") && bytes.len() > 12 && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if bytes.starts_with(b"BM") {
        return Some("image/bmp");
    }
    // AVIF 判决复用上传安全检查的同一口径（is_avif）：主 brand avif/avis，或主 brand
    // mif1 且兼容 brand 含 avif/avis——上传拒绝集与下载可缓存集一致。
    if is_avif(bytes) {
        return Some("image/avif");
    }
    // SVG 文本嗅探（容忍 BOM/空白/XML 声明前导；S3 错误页同为 XML 但根非 <svg>——
    // 只认文档根是 <svg> 的，错误页不误判）
    if looks_like_svg(bytes) {
        return Some("image/svg+xml");
    }
    None
}

fn looks_like_svg(bytes: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(bytes) else {
        return false;
    };
    let text = text.trim_start_matches('\u{feff}');
    // 只看第一个元素事件：XML 声明、DOCTYPE、注释与空白文本是合法前导，
    // 根元素不是 <svg> 的一律不算 SVG（错误页等仍是 XML，但不误判）。
    let mut reader = Reader::from_str(text);
    loop {
        match reader.read_event() {
            Ok(Event::Start(start)) | Ok(Event::Empty(start)) => {
                return element_name(&start) == "svg";
            }
            Ok(
                Event::Decl(_)
                | Event::DocType(_)
                | Event::Comment(_)
                | Event::PI(_)
                | Event::GeneralRef(_),
            ) => {}
            Ok(Event::Text(body)) if body.trim().is_empty() => {}
            Ok(Event::Eof) | Err(_) | Ok(_) => return false,
        }
    }
}

/// 缓存文件名：URL SHA-256 前 16 位十六进制
pub fn cache_key(url: &str) -> String {
    hex_lower(&sha256(url.as_bytes()))[..16].to_string()
}

/// 缓存目录（配置目录 cache/images/；调用方负责建目录）
pub fn image_cache_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(crate::paths::config_dir(app)?.join("cache").join("images"))
}

/// LRU 触摸：仅更新修改时间不写内容（append 打开不落盘新字节）
fn touch(path: &Path) {
    if let Ok(f) = std::fs::File::options().append(true).open(path) {
        let _ = f.set_modified(std::time::SystemTime::now());
    }
}

/// LRU 淘汰到上限内（按修改时间最旧先删；脏读容忍——并发写 tmp 文件不参与：
/// 只统计最终命名 `<sha16>` 形态的缓存文件）
pub fn trim_cache_lru(dir: &Path, cap_bytes: u64) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<(PathBuf, u64, std::time::SystemTime)> = rd
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            let name = p.file_name()?.to_string_lossy().to_string();
            // 只认缓存键形态（16 位十六进制；.tmp 写入中文件不碰）
            if name.len() != 16 || !name.bytes().all(|b| b.is_ascii_hexdigit()) {
                return None;
            }
            let meta = e.metadata().ok()?;
            if !meta.is_file() {
                return None;
            }
            Some((p, meta.len(), meta.modified().ok()?))
        })
        .collect();
    let total: u64 = entries.iter().map(|(_, l, _)| *l).sum();
    if total <= cap_bytes {
        return;
    }
    entries.sort_by_key(|(_, _, m)| *m);
    let mut over = total - cap_bytes;
    for (p, l, _) in entries {
        if over == 0 {
            break;
        }
        if std::fs::remove_file(&p).is_ok() {
            over = over.saturating_sub(l);
        }
    }
}

#[tauri::command]
pub async fn s3_get_image(app: tauri::AppHandle, url: String) -> Result<S3GetImageResult, String> {
    let config = ImageHostConfig::load(&settings_path(&app)?)?;
    config.require_s3_target(true)?;
    if config.public_base_url.is_empty() {
        return Err("E6001:public-base-url".into());
    }
    let (scheme, host, _) = url_origin(&url)?;
    if !origin_matches(&url, &config.public_base_url)? {
        // 非公网基址 scheme/host/port：拒绝且不发起任何连接（零请求边界）
        return Err("E6010:host not allowed".into());
    }
    if scheme == "http" && !config.allow_insecure {
        return Err("E6002".into());
    }
    check_metadata_hostname(&host)?;
    let dir = image_cache_dir(&app)?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("E6011:cache:{e}"))?;
    let key = cache_key(&url);
    let path = dir.join(&key);
    // 命中：touch（LRU 序）+ 嗅探 MIME 返回（离线命中零新请求；SVG 命中前同样经白名单净化兜底）
    if let Ok(bytes) = std::fs::read(&path) {
        if let Some(mime) = sniff_image_mime(&bytes) {
            let safe_bytes = if mime == "image/svg+xml" {
                match sanitize_svg(&bytes) {
                    Ok(cleaned) => cleaned,
                    Err(_) => {
                        let _ = std::fs::remove_file(&path);
                        Vec::new()
                    }
                }
            } else {
                bytes
            };
            if !safe_bytes.is_empty() {
                touch(&path);
                return Ok(S3GetImageResult {
                    mime: mime.to_string(),
                    data_base64: super::misc::base64_encode(&safe_bytes),
                    cached: true,
                });
            }
        } else {
            // 内容不再是可识别图片（损坏/半写残留）→ 删除走网络
            let _ = std::fs::remove_file(&path);
        }
    }
    let (pin_host, addrs) = resolve_target(&url, REQ_TIMEOUT).await?;
    let client = guarded_client(&pin_host, &addrs, REQ_TIMEOUT, REQ_TIMEOUT)?;
    let mut resp = client.get(&url).send().await.map_err(network_error)?;
    let status = resp.status().as_u16();
    if !(200..300).contains(&status) {
        // 读侧失败静默降级交前端占位——错误串仅作日志线索
        return Err(format!("E6005:{}", status));
    }
    if let Some(cl) = resp
        .headers()
        .get(reqwest::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok())
        && cl > MAX_IMAGE_BYTES
    {
        return Err(format!("E6003:{}", cl));
    }
    // 分块累加上限钳制（无 Content-Length 头的流式响应同口径防超大体）
    let mut bytes: Vec<u8> = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("E6004:read:{}", e.without_url()))?
    {
        bytes.extend_from_slice(&chunk);
        if bytes.len() as u64 > MAX_IMAGE_BYTES {
            return Err(format!("E6003:{}", bytes.len()));
        }
    }
    // 仅以魔数/内容嗅探为准，绝不信任远端 Content-Type 回退；下载的 SVG 须经白名单净化后再落盘与返回
    let mime = sniff_image_mime(&bytes).ok_or_else(|| "E6007:not an image".to_string())?;
    let bytes = if mime == "image/svg+xml" {
        sanitize_svg(&bytes)?
    } else {
        bytes
    };
    // 原子落盘：tmp + rename（并发同 URL 双写不致半写可见）
    crate::store::atomic_write(&path, &bytes).map_err(|e| format!("E6011:cache:{e}"))?;
    trim_cache_lru(&dir, IMAGE_CACHE_CAP);
    Ok(S3GetImageResult {
        mime: mime.to_string(),
        data_base64: super::misc::base64_encode(&bytes),
        cached: false,
    })
}

// ── 上传内容安全：真实魔数、解压炸弹上限、隐私元数据剥离 ──

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ImageKind {
    Jpeg,
    Png,
    WebP,
    Gif,
    Svg,
}

struct PreparedUpload {
    bytes: Vec<u8>,
    mime: &'static str,
}

const PNG_MAGIC: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// AVIF ftyp 判决（上传安全检查与下载嗅探共用，两侧口径一致）：主 brand `avif`
///（静态）或 `avis`（序列/动画）直接成立；主 brand `mif1`（HEIF 静态图封装，部分
/// 编码器写 AVIF 仍用它）须 ftyp 兼容 brand 列表含 `avif`/`avis` 才算。
fn is_avif(bytes: &[u8]) -> bool {
    if bytes.len() < 12 || &bytes[4..8] != b"ftyp" {
        return false;
    }
    let major = &bytes[8..12];
    if major == b"avif" || major == b"avis" {
        return true;
    }
    if major != b"mif1" {
        return false;
    }
    // 兼容 brand 从 box 体内 minor_version（4 字节）之后起，即文件偏移 16；只认 box 声明的范围之内。
    // ISO BMFF 规定 size 0 延伸到文件尾；声明的 size 小于一个完整头（16）时没有兼容 brand。
    let size = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
    let end = if size == 0 {
        bytes.len()
    } else {
        size.min(bytes.len())
    };
    if end < 16 {
        return false;
    }
    let (brands, _) = bytes[16..end].as_chunks::<4>();
    brands
        .iter()
        .any(|brand| brand == b"avif" || brand == b"avis")
}

fn detect_image_kind(bytes: &[u8]) -> Option<ImageKind> {
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some(ImageKind::Jpeg)
    } else if bytes.starts_with(&PNG_MAGIC) {
        Some(ImageKind::Png)
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some(ImageKind::WebP)
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some(ImageKind::Gif)
    } else if looks_like_svg(bytes) {
        Some(ImageKind::Svg)
    } else {
        None
    }
}

fn upload_limits() -> Limits {
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_UPLOAD_DIMENSION);
    limits.max_image_height = Some(MAX_UPLOAD_DIMENSION);
    limits.max_alloc = Some(MAX_UPLOAD_ALLOC);
    limits
}

fn image_error(stage: &str, err: image::ImageError) -> String {
    format!("E6007:{stage}:{err}")
}

/// 解码前预算检查（尺寸上限 + 单次分配上限），兜住不走 ImageReader::reserve 的解码器。
fn ensure_decoder_budget(decoder: &dyn ImageDecoder) -> Result<(), String> {
    let (width, height) = decoder.dimensions();
    upload_limits()
        .check_dimensions(width, height)
        .map_err(|e| image_error("limits", e))?;
    let total = decoder.total_bytes();
    if total > MAX_UPLOAD_ALLOC {
        return Err(format!("E6007:alloc:{total}"));
    }
    Ok(())
}

/// 在 spawn_blocking 中执行：真实魔数校验 + 默认隐私元数据剥离。
fn prepare_upload(bytes: &[u8], strip: bool) -> Result<PreparedUpload, String> {
    if is_avif(bytes) {
        return Err("E6007:avif-unsupported".into());
    }
    match detect_image_kind(bytes) {
        Some(ImageKind::Jpeg) => process_jpeg(bytes, strip),
        Some(ImageKind::Png) => process_png(bytes, strip),
        Some(ImageKind::WebP) => process_webp(bytes, strip),
        Some(ImageKind::Gif) => process_gif(bytes, strip),
        Some(ImageKind::Svg) => process_svg(bytes),
        None => Err("E6007:unsupported-image".into()),
    }
}

fn process_jpeg(bytes: &[u8], strip: bool) -> Result<PreparedUpload, String> {
    let mut decoder = JpegDecoder::new(Cursor::new(bytes)).map_err(|e| image_error("jpeg", e))?;
    let orientation = decoder
        .orientation()
        .map_err(|e| image_error("jpeg-orientation", e))?;
    decoder
        .set_limits(upload_limits())
        .map_err(|e| image_error("jpeg-limits", e))?;
    ensure_decoder_budget(&decoder)?;
    let mut image = DynamicImage::from_decoder(decoder).map_err(|e| image_error("jpeg", e))?;
    if !strip {
        return Ok(PreparedUpload {
            bytes: bytes.to_vec(),
            mime: "image/jpeg",
        });
    }
    // 先按 EXIF Orientation 摆正，再重编码：APP1/EXIF/GPS/XMP 全部丢弃。
    image.apply_orientation(orientation);
    let mut output = Vec::new();
    JpegEncoder::new_with_quality(&mut output, 92)
        .write_image(
            image.as_bytes(),
            image.width(),
            image.height(),
            image.color().into(),
        )
        .map_err(|e| image_error("jpeg-encode", e))?;
    Ok(PreparedUpload {
        bytes: output,
        mime: "image/jpeg",
    })
}

fn process_png(bytes: &[u8], strip: bool) -> Result<PreparedUpload, String> {
    let mut reader = ImageReader::with_format(Cursor::new(bytes), ImageFormat::Png);
    reader.limits(upload_limits());
    let image = reader.decode().map_err(|e| image_error("png", e))?;
    if !strip {
        return Ok(PreparedUpload {
            bytes: bytes.to_vec(),
            mime: "image/png",
        });
    }
    let mut output = Vec::new();
    PngEncoder::new(&mut output)
        .write_image(
            image.as_bytes(),
            image.width(),
            image.height(),
            image.color().into(),
        )
        .map_err(|e| image_error("png-encode", e))?;
    Ok(PreparedUpload {
        bytes: output,
        mime: "image/png",
    })
}

fn process_webp(bytes: &[u8], strip: bool) -> Result<PreparedUpload, String> {
    let mut decoder = WebPDecoder::new(Cursor::new(bytes)).map_err(|e| image_error("webp", e))?;
    let orientation = decoder
        .orientation()
        .map_err(|e| image_error("webp-orientation", e))?;
    decoder
        .set_limits(upload_limits())
        .map_err(|e| image_error("webp-limits", e))?;
    ensure_decoder_budget(&decoder)?;
    let mut image = DynamicImage::from_decoder(decoder).map_err(|e| image_error("webp", e))?;
    if !strip {
        return Ok(PreparedUpload {
            bytes: bytes.to_vec(),
            mime: "image/webp",
        });
    }
    if orientation == Orientation::NoTransforms {
        // 无旋转时走 RIFF 块过滤：避免 VP8L 重编码导致体积暴涨。
        return Ok(PreparedUpload {
            bytes: strip_webp_metadata(bytes)?,
            mime: "image/webp",
        });
    }
    // 需要摆正：解码后转 PNG（保留 Alpha，且不产生有损二次压缩）。
    image.apply_orientation(orientation);
    let mut output = Vec::new();
    PngEncoder::new(&mut output)
        .write_image(
            image.as_bytes(),
            image.width(),
            image.height(),
            image.color().into(),
        )
        .map_err(|e| image_error("webp-orientation", e))?;
    Ok(PreparedUpload {
        bytes: output,
        mime: "image/png",
    })
}

fn process_gif(bytes: &[u8], strip: bool) -> Result<PreparedUpload, String> {
    let mut decoder = GifDecoder::new(Cursor::new(bytes)).map_err(|e| image_error("gif", e))?;
    decoder
        .set_limits(upload_limits())
        .map_err(|e| image_error("gif-limits", e))?;
    ensure_decoder_budget(&decoder)?;
    // 逐帧取用即丢：只按逻辑屏幕累计解码体积，避免整段动画留在内存里。
    let (width, height) = decoder.dimensions();
    let frame_bytes = u64::from(width) * u64::from(height) * 4;
    let mut frames = 0usize;
    let mut decoded = 0u64;
    for frame in decoder.into_frames() {
        frame.map_err(|e| image_error("gif", e))?;
        frames += 1;
        decoded = decoded.saturating_add(frame_bytes);
        if decoded > MAX_UPLOAD_ALLOC {
            return Err(format!("E6007:alloc:{decoded}"));
        }
    }
    if frames == 0 {
        return Err("E6007:gif-empty".into());
    }
    if !strip {
        return Ok(PreparedUpload {
            bytes: bytes.to_vec(),
            mime: "image/gif",
        });
    }
    Ok(PreparedUpload {
        bytes: strip_gif_comment_blocks(bytes)?,
        mime: "image/gif",
    })
}

/// SVG 一律经白名单净化后上传：剥离脚本 / 外链是活动内容安全控制，不随「剥离照片位置 /
/// 设备隐私元数据」开关（那只管 JPEG/PNG/WebP/GIF 的元数据）。
fn process_svg(bytes: &[u8]) -> Result<PreparedUpload, String> {
    Ok(PreparedUpload {
        bytes: sanitize_svg(bytes)?,
        mime: "image/svg+xml",
    })
}

/// WebP：剔除 RIFF 容器中的 `EXIF` / `XMP ` 块并清 VP8X 对应标志位，其余块原样保留。
fn strip_webp_metadata(bytes: &[u8]) -> Result<Vec<u8>, String> {
    if bytes.len() < 20 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
        return Err("E6007:webp-header".into());
    }
    let declared =
        u32::from_le_bytes(bytes[4..8].try_into().map_err(|_| "E6007:webp-size")?) as usize;
    let end = declared
        .checked_add(8)
        .filter(|end| *end <= bytes.len())
        .ok_or("E6007:webp-truncated")?;
    let mut kept: Vec<Vec<u8>> = Vec::new();
    let mut offset = 12;
    while offset + 8 <= end {
        let fourcc = &bytes[offset..offset + 4];
        let size = u32::from_le_bytes(
            bytes[offset + 4..offset + 8]
                .try_into()
                .map_err(|_| "E6007:webp-chunk")?,
        ) as usize;
        let data_end = offset
            .checked_add(8)
            .and_then(|v| v.checked_add(size))
            .filter(|v| *v <= end)
            .ok_or("E6007:webp-chunk")?;
        let padded_end = if size % 2 == 1 && data_end < end {
            data_end + 1
        } else {
            data_end
        };
        if fourcc != b"EXIF" && fourcc != b"XMP " {
            let mut chunk = bytes[offset..padded_end].to_vec();
            if fourcc == b"VP8X" && size >= 10 {
                // 清 EXIF(0x08) / XMP(0x04) 标志位
                chunk[8] &= !0x0C;
            }
            kept.push(chunk);
        }
        offset = padded_end;
    }
    if offset != end {
        return Err("E6007:webp-trailing".into());
    }
    let body_len: usize = kept.iter().map(Vec::len).sum();
    let mut output = Vec::with_capacity(body_len + 12);
    output.extend_from_slice(b"RIFF");
    output.extend_from_slice(
        &u32::try_from(body_len + 4)
            .map_err(|_| "E6007:webp-size")?
            .to_le_bytes(),
    );
    output.extend_from_slice(b"WEBP");
    for chunk in kept {
        output.extend_from_slice(&chunk);
    }
    Ok(output)
}

/// GIF：块级剔除 Comment（0x21 0xFE）与 XMP 应用扩展，保留全部图像帧与循环块。
fn strip_gif_comment_blocks(bytes: &[u8]) -> Result<Vec<u8>, String> {
    if bytes.len() < 13 || (!bytes.starts_with(b"GIF87a") && !bytes.starts_with(b"GIF89a")) {
        return Err("E6007:gif-header".into());
    }
    let mut output = Vec::with_capacity(bytes.len());
    output.extend_from_slice(&bytes[..13]);
    let mut offset = 13;
    let flags = bytes[10];
    if flags & 0x80 != 0 {
        let table_len = 3usize * (1usize << ((flags & 0x07) + 1));
        let table_end = offset + table_len;
        if table_end > bytes.len() {
            return Err("E6007:gif-color-table".into());
        }
        output.extend_from_slice(&bytes[offset..table_end]);
        offset = table_end;
    }
    loop {
        let Some(&block) = bytes.get(offset) else {
            return Err("E6007:gif-truncated".into());
        };
        match block {
            0x3B => {
                output.push(0x3B);
                break;
            }
            0x21 => {
                let start = offset;
                let label = *bytes.get(offset + 1).ok_or("E6007:gif-extension")?;
                offset += 2;
                loop {
                    let size = *bytes.get(offset).ok_or("E6007:gif-extension")? as usize;
                    offset += 1;
                    if size == 0 {
                        break;
                    }
                    offset = offset
                        .checked_add(size)
                        .filter(|v| *v <= bytes.len())
                        .ok_or("E6007:gif-extension")?;
                }
                let block_bytes = &bytes[start..offset];
                let xmp = label == 0xFF
                    && block_bytes.len() >= 14
                    && &block_bytes[3..14] == b"XMP DataXMP";
                if label != 0xFE && !xmp {
                    output.extend_from_slice(block_bytes);
                }
            }
            0x2C => {
                let start = offset;
                let descriptor_end = offset.checked_add(10).ok_or("E6007:gif-image")?;
                if descriptor_end > bytes.len() {
                    return Err("E6007:gif-image".into());
                }
                let local_flags = bytes[offset + 9];
                offset = descriptor_end;
                if local_flags & 0x80 != 0 {
                    let table_len = 3usize * (1usize << ((local_flags & 0x07) + 1));
                    offset = offset
                        .checked_add(table_len)
                        .filter(|v| *v <= bytes.len())
                        .ok_or("E6007:gif-image")?;
                }
                // LZW 最小码长 + 数据子块
                offset = offset.checked_add(1).ok_or("E6007:gif-image")?;
                loop {
                    let size = *bytes.get(offset).ok_or("E6007:gif-image")? as usize;
                    offset += 1;
                    if size == 0 {
                        break;
                    }
                    offset = offset
                        .checked_add(size)
                        .filter(|v| *v <= bytes.len())
                        .ok_or("E6007:gif-image")?;
                }
                output.extend_from_slice(&bytes[start..offset]);
            }
            _ => return Err("E6007:gif-block".into()),
        }
    }
    Ok(output)
}

// ── SVG 白名单净化（quick-xml 事件流） ──

const ALLOWED_SVG_ELEMENTS: &[&str] = &[
    "svg",
    "g",
    "defs",
    "symbol",
    "use",
    "image",
    "switch",
    "title",
    "desc",
    "a",
    "rect",
    "circle",
    "ellipse",
    "line",
    "polyline",
    "polygon",
    "path",
    "text",
    "tspan",
    "textpath",
    "marker",
    "pattern",
    "clippath",
    "mask",
    "lineargradient",
    "radialgradient",
    "stop",
    "filter",
    "feblend",
    "fecolormatrix",
    "fecomponenttransfer",
    "fecomposite",
    "feconvolvematrix",
    "fediffuselighting",
    "fedisplacementmap",
    "fedistantlight",
    "fedropshadow",
    "feflood",
    "fefunca",
    "fefuncb",
    "fefuncg",
    "fefuncr",
    "fegaussianblur",
    "feimage",
    "femerge",
    "femergenode",
    "femorphology",
    "feoffset",
    "fepointlight",
    "fespecularlighting",
    "fespotlight",
    "fetile",
    "feturbulence",
    "animate",
    "animatemotion",
    "animatetransform",
];

/// SMIL 动画元素把 href / *:href / style / 事件属性改指外部或脚本目标（运行时生效，静态 href 过滤拦不住）：
/// attributeName 含冒号（任意自定义命名空间前缀如 x:href）或指向危险属性、或动画值含外链/脚本时整元素丢弃。
fn retargets_href(event: &BytesStart<'_>) -> bool {
    if !element_name(event).starts_with("animate") {
        return false;
    }
    event.attributes().flatten().any(|attribute| {
        let key = attribute.key.local_name().as_ref().to_ascii_lowercase();
        let decoded = quick_xml::escape::unescape(attribute.value.as_ref())
            .map(|value| value.into_owned())
            .unwrap_or_else(|_| attribute.value.as_ref().to_string());
        if key == "attributename" {
            let target = decoded.trim().to_ascii_lowercase();
            return target.contains(':')
                || target.starts_with("on")
                || matches!(
                    target.as_str(),
                    "href" | "src" | "srcset" | "action" | "formaction" | "style"
                );
        }
        if matches!(key.as_str(), "to" | "from" | "values" | "by") {
            let lower = decoded.to_ascii_lowercase();
            return contains_external_url(&decoded)
                || lower.contains("javascript:")
                || lower.contains("vbscript:")
                || lower.contains("data:image/svg")
                || lower.contains("http:")
                || lower.contains("https:");
        }
        false
    })
}

fn allowed_svg_element(name: &str) -> bool {
    ALLOWED_SVG_ELEMENTS.contains(&name)
}

fn element_name(event: &BytesStart<'_>) -> String {
    event.name().into_inner().to_ascii_lowercase()
}

fn safe_href(value: &str) -> bool {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.starts_with('#') {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    // 仅允许安全位图 data URI，明确排除可携带脚本的 data:image/svg+xml
    matches!(
        lower.split(';').next().unwrap_or(""),
        "data:image/png"
            | "data:image/jpeg"
            | "data:image/jpg"
            | "data:image/gif"
            | "data:image/webp"
            | "data:image/bmp"
            | "data:image/avif"
    )
}

fn contains_external_url(value: &str) -> bool {
    let lowered = value.to_ascii_lowercase();
    if lowered.contains('\\')
        || lowered.contains("/*")
        || lowered.contains("@import")
        || lowered.contains("expression(")
        || lowered.contains("image-set(")
        || lowered.contains("javascript:")
        || lowered.contains("vbscript:")
    {
        return true;
    }
    let mut rest = lowered.as_str();
    while let Some(position) = rest.find("url(") {
        let after = &rest[position + 4..];
        let target = after
            .split(')')
            .next()
            .unwrap_or("")
            .trim()
            .trim_matches(['"', '\''])
            .trim();
        if !target.starts_with('#') {
            return true;
        }
        rest = after;
    }
    false
}

/// 过滤事件上的 `<script>`/`on*`/外链等；返回可写出的开始标签。
/// 元素名保留事件里的原始拼写（结束标签原样写出，两边才能配对；白名单比较仍用小写）。
/// 属性值按解码后的内容重新转义写出，不回写原文：写出时值一律包在双引号里，单引号原文里的 `"`
/// 会提前结束属性，把后面的文本变成未经检查的新属性（on* / href 过滤即被绕过）。
fn sanitize_start(event: &BytesStart<'_>) -> Result<BytesStart<'static>, String> {
    let mut start = BytesStart::new(event.local_name().into_inner().to_string());
    for attribute in event.attributes().flatten() {
        let key = attribute.key.local_name().as_ref().to_ascii_lowercase();
        if key.starts_with("on") || key == "srcset" || key == "formaction" {
            continue;
        }
        let raw_value = attribute.value.as_ref();
        if has_custom_entity_ref(raw_value) {
            return Err("E6007:svg-entity".into());
        }
        let decoded = quick_xml::escape::unescape(raw_value)
            .map(|value| value.into_owned())
            .unwrap_or_else(|_| raw_value.to_string());
        if (key == "href" || key == "src") && !safe_href(&decoded) {
            continue;
        }
        if contains_external_url(&decoded) {
            continue;
        }
        start.push_attribute(Attribute {
            key: attribute.key,
            value: quick_xml::escape::escape(&decoded),
        });
    }
    Ok(start)
}

/// 预定义实体（amp / lt / gt / quot / apos）与数字字符引用之外的名字
fn is_predefined_ref(name: &str) -> bool {
    matches!(name, "amp" | "lt" | "gt" | "quot" | "apos") || name.starts_with('#')
}

/// 属性原文是否引用了自定义实体。实体定义只能写在 DOCTYPE 里，而 DOCTYPE 已被丢弃：
/// 保留这类引用会让上传后的 SVG 在任何解析器里都不再合法（引用未定义），故按不支持的输入拒绝。
/// 未闭合的 `&` 不算引用——解码失败的值会被重新转义成普通文本。
fn has_custom_entity_ref(raw: &str) -> bool {
    let mut rest = raw;
    while let Some(position) = rest.find('&') {
        rest = &rest[position + 1..];
        let Some(end) = rest.find(';') else {
            return false;
        };
        if !is_predefined_ref(&rest[..end]) {
            return true;
        }
        rest = &rest[end + 1..];
    }
    false
}

fn svg_write_error(_: std::io::Error) -> String {
    "E6007:svg-write".to_string()
}

/// SVG 白名单净化：丢弃 `<script>`/`<foreignObject>`/`<iframe>`/`<style>` 等非白名单元素、
/// 注释与 DOCTYPE；剥离 `on*` 事件属性、外部 `href`/`xlink:href` 与 `url(...)` 引用。
fn sanitize_svg(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let text = std::str::from_utf8(bytes).map_err(|_| "E6007:svg-encoding".to_string())?;
    let mut reader = Reader::from_str(text);
    let mut writer = Writer::new(Vec::with_capacity(bytes.len()));
    let mut skip_depth = 0usize;
    let mut root_seen = false;
    loop {
        let event = reader
            .read_event()
            .map_err(|e| format!("E6007:svg-parse:{e}"))?;
        match event {
            Event::Eof => break,
            Event::Start(start) => {
                let name = element_name(&start);
                if skip_depth > 0 {
                    skip_depth += 1;
                    continue;
                }
                if !root_seen {
                    if name != "svg" {
                        return Err("E6007:svg-root".into());
                    }
                    root_seen = true;
                }
                if !allowed_svg_element(&name) || retargets_href(&start) {
                    skip_depth = 1;
                    continue;
                }
                writer
                    .write_event(Event::Start(sanitize_start(&start)?))
                    .map_err(svg_write_error)?;
            }
            Event::Empty(start) => {
                let name = element_name(&start);
                if skip_depth > 0 {
                    continue;
                }
                if !root_seen {
                    if name != "svg" {
                        return Err("E6007:svg-root".into());
                    }
                    root_seen = true;
                }
                if !allowed_svg_element(&name) || retargets_href(&start) {
                    continue;
                }
                writer
                    .write_event(Event::Empty(sanitize_start(&start)?))
                    .map_err(svg_write_error)?;
            }
            Event::End(end) => {
                if skip_depth > 0 {
                    skip_depth -= 1;
                    continue;
                }
                writer
                    .write_event(Event::End(end))
                    .map_err(svg_write_error)?;
            }
            Event::Text(text) => {
                if skip_depth == 0 {
                    writer
                        .write_event(Event::Text(text))
                        .map_err(svg_write_error)?;
                }
            }
            Event::CData(data) => {
                if skip_depth == 0 {
                    writer
                        .write_event(Event::CData(data))
                        .map_err(svg_write_error)?;
                }
            }
            Event::Decl(decl) => {
                if skip_depth == 0 {
                    writer
                        .write_event(Event::Decl(decl))
                        .map_err(svg_write_error)?;
                }
            }
            Event::GeneralRef(reference) => {
                // 只放行预定义实体与数字字符引用：其余名字定义在被丢弃的 DOCTYPE 里（见 sanitize_start）
                if !is_predefined_ref(reference.as_ref()) {
                    return Err("E6007:svg-entity".into());
                }
                if skip_depth == 0 {
                    writer
                        .write_event(Event::GeneralRef(reference))
                        .map_err(svg_write_error)?;
                }
            }
            // 注释、DOCTYPE 与处理指令一律丢弃：DOCTYPE 可夹带实体定义，
            // `<?xml-stylesheet …?>` 能把外站样式表 / XSL 引到发布后的文档上。
            Event::Comment(_) | Event::DocType(_) | Event::PI(_) => {}
        }
    }
    if !root_seen {
        return Err("E6007:svg-root".into());
    }
    Ok(writer.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::GenericImageView;

    /// rustls ring provider 经 Once 幂等安装：连续构造两个 TLS 客户端都成功
    /// （第二次安装尝试被 Once 短路，不会 panic，也不会因 provider 未装而失败）。
    #[test]
    fn guarded_client_builds_repeatedly_with_installed_provider() {
        let addrs = vec!["127.0.0.1:443".parse().unwrap()];
        let first = guarded_client("127.0.0.1", &addrs, REQ_TIMEOUT, REQ_TIMEOUT);
        let second = guarded_client("127.0.0.1", &addrs, REQ_TIMEOUT, REQ_TIMEOUT);
        assert!(first.is_ok(), "{:?}", first.err());
        assert!(second.is_ok(), "{:?}", second.err());
        // 安装幂等：Once 已执行过，provider 已在默认槽位（重复安装被忽略）
        install_rustls_provider();
    }

    #[test]
    fn cache_atomic_write_failure_does_not_fall_back_to_overwrite() {
        let dir = std::env::temp_dir().join(format!("ziedit-cache-atomic-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("0123456789abcdef");
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join("keep"), b"original").unwrap();
        assert!(crate::store::atomic_write(&target, b"replacement").is_err());
        assert_eq!(std::fs::read(target.join("keep")).unwrap(), b"original");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn network_errors_do_not_expose_request_urls() {
        let sensitive_url = reqwest::Url::parse(
            "https://sample-user:sample-password@example.test/private?token=sample-token#sample-fragment",
        )
        .unwrap();
        let err = reqwest::Client::new()
            .get("http://[")
            .build()
            .unwrap_err()
            .with_url(sensitive_url);
        let message = network_error(err);
        assert!(message.starts_with("E6004:"));
        for sensitive in [
            "sample-user",
            "sample-password",
            "sample-token",
            "sample-fragment",
            "example.test",
            "/private",
        ] {
            assert!(!message.contains(sensitive));
        }
    }

    #[test]
    fn response_errors_keep_status_without_echoing_server_content() {
        assert_eq!(response_error(403), "E6006:403");
        assert_eq!(response_error(404), "E6005:404");
        assert_eq!(response_error(500), "E6005:500");
    }

    #[test]
    fn validate_put_guards_before_connection() {
        // E6002：明文 http 未豁免（校验发生在任何网络动作之前——纯函数即证明）
        assert_eq!(
            validate_put("http://minio.local", false, 10),
            Err("E6002".to_string())
        );
        assert!(validate_put("http://minio.local", true, 10).is_ok());
        assert!(validate_put("https://s3.example.local", false, 10).is_ok());
        // E6003：超 20MB 上传前拒绝
        assert!(validate_put("https://s3.example.local", false, MAX_OBJECT_BYTES).is_ok());
        assert!(
            validate_put("https://s3.example.local", false, MAX_OBJECT_BYTES + 1)
                .unwrap_err()
                .starts_with("E6003:")
        );
        // 非法端点（无 scheme）
        assert!(validate_put("minio.local", false, 10).is_err());
    }

    #[test]
    fn host_allowed_strict_equality() {
        assert!(
            host_allowed(
                "https://cdn.example.org/a/b.png",
                "https://cdn.example.org/"
            )
            .unwrap()
        );
        // 大小写归一
        assert!(host_allowed("https://CDN.Example.org/a.png", "https://cdn.example.org").unwrap());
        // 端口参与全等
        assert!(
            !host_allowed(
                "https://cdn.example.org:8443/a.png",
                "https://cdn.example.org"
            )
            .unwrap()
        );
        // 子域/他域一律拒绝（零请求边界）
        assert!(
            !host_allowed(
                "https://evil.com/cdn.example.org/a.png",
                "https://cdn.example.org"
            )
            .unwrap()
        );
        assert!(
            !host_allowed("https://x.cdn.example.org/a.png", "https://cdn.example.org").unwrap()
        );
        // 公网基址是 https 时，同主机的明文 http 不能取图
        assert!(!host_allowed("http://cdn.example.org/a.png", "https://cdn.example.org").unwrap());
    }

    #[test]
    fn sniff_and_cache_key() {
        assert_eq!(
            sniff_image_mime(&[0x89, b'P', b'N', b'G', 0, 0]),
            Some("image/png")
        );
        assert_eq!(
            sniff_image_mime(&[0xFF, 0xD8, 0xFF, 0xE0]),
            Some("image/jpeg")
        );
        assert_eq!(sniff_image_mime(b"GIF89a"), Some("image/gif"));
        assert_eq!(
            sniff_image_mime(b"RIFF\x00\x00\x00\x00WEBPVP8 "),
            Some("image/webp")
        );
        assert_eq!(
            sniff_image_mime(b"<svg xmlns=\"x\"></svg>"),
            Some("image/svg+xml")
        );
        assert_eq!(
            sniff_image_mime(b"<?xml version=\"1.0\"?><svg/>"),
            Some("image/svg+xml")
        );
        // AVIF：偏移 4..8 = "ftyp"、8..12 = 主 brand "avif"
        assert_eq!(
            sniff_image_mime(&[
                0x00, 0x00, 0x00, 0x20, b'f', b't', b'y', b'p', b'a', b'v', b'i', b'f', 0x00
            ]),
            Some("image/avif")
        );
        // S3 错误页 XML（根非 <svg>）不识别——不入缓存
        assert_eq!(
            sniff_image_mime(b"<?xml version=\"1.0\"?><Error><Code>AccessDenied</Code></Error>"),
            None
        );
        assert_eq!(sniff_image_mime(b"hello"), None);
        // 缓存键 = URL SHA-256 前 16 位；空串为 SHA-256 公知向量
        assert_eq!(cache_key(""), "e3b0c44298fc1c14");
        assert_eq!(cache_key("https://x/a.png").len(), 16);
        assert_ne!(cache_key("https://x/a.png"), cache_key("https://x/b.png"));
    }

    /// 最小 ftyp box：size + "ftyp" + 主 brand + minor version + 兼容 brand 列表
    fn ftyp_box(major: &[u8; 4], compatible: &[&[u8; 4]]) -> Vec<u8> {
        let mut b = ((16 + 4 * compatible.len()) as u32).to_be_bytes().to_vec();
        b.extend_from_slice(b"ftyp");
        b.extend_from_slice(major);
        b.extend_from_slice(&0u32.to_be_bytes());
        for brand in compatible {
            b.extend_from_slice(*brand);
        }
        b
    }

    #[test]
    fn avif_ftyp_major_and_compatible_brands_agree_between_sniff_and_upload() {
        // 主 brand `avis`（AVIF 序列/动画）：下载可缓存、上传按 AVIF 拒绝
        let avis = ftyp_box(b"avis", &[b"avif", b"avis"]);
        assert_eq!(sniff_image_mime(&avis), Some("image/avif"));
        // 静态图主 brand `mif1`：兼容 brand 含 avif 才算 AVIF
        let mif1 = ftyp_box(b"mif1", &[b"mif1", b"avif"]);
        assert_eq!(sniff_image_mime(&mif1), Some("image/avif"));
        // mif1 但兼容 brand 不含 avif/avis（HEIC 容器）不算——不入缓存
        let heic = ftyp_box(b"mif1", &[b"mif1", b"heic"]);
        assert_eq!(sniff_image_mime(&heic), None);
        // 兼容 brand 从 minor_version 之后（偏移 16）起：minor_version 的字节恰好是 avif 不算；
        // 声明 16 字节的 mif1 box 没有兼容 brand，也不是 AVIF
        let mut minor_only = 16u32.to_be_bytes().to_vec();
        minor_only.extend_from_slice(b"ftypmif1avif");
        assert_eq!(sniff_image_mime(&minor_only), None);
        let mut short = 12u32.to_be_bytes().to_vec();
        short.extend_from_slice(b"ftypmif1");
        short.extend_from_slice(b"avif");
        assert_eq!(sniff_image_mime(&short), None);
        // 上传与下载同一口径：avis / mif1+avif 都按 AVIF 拒绝，heic 按未知格式拒绝
        for avif in [&avis, &mif1] {
            assert_eq!(
                prepare_upload(avif, true).err().as_deref(),
                Some("E6007:avif-unsupported")
            );
        }
        assert_eq!(
            prepare_upload(&heic, true).err().as_deref(),
            Some("E6007:unsupported-image")
        );
    }

    #[test]
    fn cache_lru_trim_oldest_first() {
        let dir = std::env::temp_dir().join("ZiEdit-s3-lru-test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // 三个合法键文件（各 10B）+ 一个 tmp 写入中文件（不应参与统计/删除）
        for (i, name) in ["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb", "cccccccccccccccc"]
            .iter()
            .enumerate()
        {
            let p = dir.join(name);
            std::fs::write(&p, vec![0u8; 10]).unwrap();
            // i 越大越新（aaaa 最旧）
            let t = std::time::SystemTime::now() + std::time::Duration::from_secs(i as u64 * 100);
            let f = std::fs::File::options().append(true).open(&p).unwrap();
            f.set_modified(t).unwrap();
        }
        std::fs::write(dir.join("dddddddddddddddd.tmp"), vec![0u8; 10]).unwrap();
        // 上限 25B < 30B：最旧的 aaaa 被逐出；tmp 不动
        trim_cache_lru(&dir, 25);
        assert!(!dir.join("aaaaaaaaaaaaaaaa").exists(), "oldest evicted");
        assert!(dir.join("bbbbbbbbbbbbbbbb").exists());
        assert!(dir.join("dddddddddddddddd.tmp").exists(), "tmp untouched");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn base64_roundtrip_with_misc() {
        // 上传路径 base64 解码与 misc 侧编码互逆（含空/填充边界）
        for case in [
            "" as &str,
            "f",
            "fo",
            "foo",
            "foob",
            "fooba",
            "foobar",
            "\u{4e2d}\u{6587}",
        ] {
            let enc = super::super::misc::base64_encode(case.as_bytes());
            let dec = super::super::misc::base64_decode(&enc).unwrap();
            assert_eq!(dec, case.as_bytes());
        }
        assert!(super::super::misc::base64_decode("!!!").is_err());
    }

    // ── 纵深安全用例 ──

    fn addr(ip: &str, port: u16) -> SocketAddr {
        SocketAddr::new(ip.parse::<IpAddr>().unwrap(), port)
    }

    #[test]
    fn cloud_metadata_ips_are_rejected() {
        for ip in [
            "169.254.169.254",
            "::ffff:169.254.169.254",
            "100.100.100.200",
            "::ffff:100.100.100.200",
            "0.0.0.0",
            "::",
            "fe80::1",
            "fd00:ec2::254",
        ] {
            let error = validate_resolved_ips("metadata-host", &[addr(ip, 443)])
                .expect_err("metadata ip must be rejected");
            assert!(error.starts_with("E6009:"), "{ip}: {error}");
        }
        let error = validate_resolved_ips("metadata.google.internal", &[addr("203.0.113.10", 443)])
            .unwrap_err();
        assert!(error.starts_with("E6009:"));
    }

    #[test]
    fn private_and_loopback_ips_are_allowed() {
        for ip in [
            "10.0.0.5",
            "172.16.4.2",
            "192.168.1.10",
            "127.0.0.1",
            "::1",
            "::ffff:192.168.1.10",
        ] {
            validate_resolved_ips("minio.local", &[addr(ip, 9000)])
                .unwrap_or_else(|error| panic!("{ip} should be allowed: {error}"));
        }
    }

    fn test_config(endpoint: &str) -> ImageHostConfig {
        ImageHostConfig {
            enabled: true,
            endpoint: endpoint.to_string(),
            region: "us-east-1".to_string(),
            bucket: "ZiEdit-bucket".to_string(),
            style: "path".to_string(),
            allow_insecure: false,
            public_base_url: "https://cdn.example.local".to_string(),
            strip_metadata: true,
            key_prefix: "img".to_string(),
        }
    }

    #[test]
    fn endpoint_change_unbinds_saved_credentials() {
        let original = test_config("https://s3.example.local");
        let record = VaultRecord {
            version: 1,
            access_key_id: SecretString::new("AKIDEXAMPLE0001"),
            secret_access_key: SecretString::new("secret"),
            target_fingerprint: original.fingerprint(),
            saved_at_unix: 0,
        };
        verify_target(&original, &record).unwrap();
        let changed = test_config("https://evil.example.local");
        assert_eq!(
            verify_target(&changed, &record).unwrap_err(),
            "E6008:credential-target-mismatch"
        );
    }

    #[test]
    fn settings_defaults_enable_metadata_stripping() {
        let dir = std::env::temp_dir().join(format!(
            "ziedit-s3-settings-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");
        std::fs::write(
            &path,
            br#"{"imageHostEnabled":true,"s3Endpoint":"http://127.0.0.1:9000","s3Bucket":"pics"}"#,
        )
        .unwrap();
        let config = ImageHostConfig::load(&path).unwrap();
        assert!(config.enabled);
        assert!(
            config.strip_metadata,
            "absent s3StripMetadata defaults to true"
        );
        assert_eq!(config.region, "us-east-1");
        assert_eq!(config.style, "path");
        assert!(!config.allow_insecure);
        std::fs::write(
            &path,
            br#"{"imageHostEnabled":true,"s3Endpoint":"https://s3.example.local","s3Bucket":"b","s3StripMetadata":false}"#,
        )
        .unwrap();
        assert!(!ImageHostConfig::load(&path).unwrap().strip_metadata);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// S3PutResult 的 key 字段序列化为 camelCase（与前端 S3PutResult.key 同名）
    #[test]
    fn s3_put_result_serializes_optional_key() {
        let json = serde_json::to_value(S3PutResult {
            status: 200,
            etag: Some("abc".into()),
            key: Some("img/a.png".into()),
        })
        .unwrap();
        assert_eq!(json["key"], "img/a.png");
        let json = serde_json::to_value(S3PutResult {
            status: 200,
            etag: None,
            key: None,
        })
        .unwrap();
        assert!(json.get("key").is_some_and(|v| v.is_null()));
    }

    #[test]
    fn ipc_structs_use_camel_case_fields() {
        let request: S3PutRequest = serde_json::from_value(serde_json::json!({
            "key": "img/2026-12-02/a.png",
            "contentBase64": "Zm9v",
            "contentType": "image/png"
        }))
        .unwrap();
        assert_eq!(request.key, "img/2026-12-02/a.png");
        assert_eq!(request.content_base64, "Zm9v");
        let result = S3TestResult {
            ok: false,
            status: 403,
            latency_ms: 12,
            code: Some("E6006".to_string()),
        };
        let json = serde_json::to_value(result).unwrap();
        assert_eq!(json["latencyMs"], 12);
        assert_eq!(json["code"], "E6006");
        assert_eq!(json["ok"], false);
        assert_eq!(json["status"], 403);
    }

    #[test]
    fn disguised_html_is_rejected_by_magic_bytes() {
        let error = prepare_upload(b"<html><body>not an image</body></html>", true)
            .err()
            .expect("html is not an image");
        assert!(error.starts_with("E6007:"), "{error}");
        let avif = [
            0x00, 0x00, 0x00, 0x20, b'f', b't', b'y', b'p', b'a', b'v', b'i', b'f', 0x00,
        ];
        assert_eq!(
            prepare_upload(&avif, true).err().expect("avif rejected"),
            "E6007:avif-unsupported"
        );
    }

    /// 测试连接的 3 秒硬超时是两段共用的一份预算：解析耗时从建连 / 请求的超时里扣除
    #[test]
    fn test_connection_budget_is_shared_by_dns_and_request() {
        assert_eq!(
            TEST_CONNECT_TIMEOUT,
            Duration::from_secs(3),
            "产品约定：测试连接 3 秒内返回"
        );
        assert_eq!(test_budget(Duration::ZERO).unwrap(), Duration::from_secs(3));
        assert_eq!(
            test_budget(Duration::from_millis(2500)).unwrap(),
            Duration::from_millis(500)
        );
        assert_eq!(
            test_budget(TEST_CONNECT_TIMEOUT).unwrap_err(),
            "E6004:timeout"
        );
        assert_eq!(
            test_budget(Duration::from_secs(9)).unwrap_err(),
            "E6004:timeout"
        );
    }

    /// 单引号属性值里的双引号不能提前结束属性：后面的文本不得变成未经检查的新属性
    #[test]
    fn svg_single_quoted_attribute_cannot_inject_attributes() {
        let svg = br##"<svg xmlns="http://www.w3.org/2000/svg"><rect width='1" onload="evil()'/><image href='x" href="https://evil.example/a.png"'/></svg>"##;
        let out = String::from_utf8(sanitize_svg(svg).unwrap()).unwrap();
        // 值里出现的 onload= 文本属于 width 的值本身（无害）；关键是不产生真正的事件属性与外链
        assert!(!out.contains("evil.example"), "外链不得经属性值注入：{out}");
        // 再解析一次：仍是单个属性，值与原文一致（内容不被改写）
        let mut reader = quick_xml::Reader::from_str(&out);
        assert!(matches!(
            reader.read_event().unwrap(),
            quick_xml::events::Event::Start(_)
        ));
        let rect = match reader.read_event().unwrap() {
            quick_xml::events::Event::Empty(rect) => rect,
            other => panic!("expected empty rect, got {other:?}"),
        };
        let attrs: Vec<(String, String)> = rect
            .attributes()
            .map(|a| a.unwrap())
            .map(|a| {
                (
                    a.key.as_ref().to_string(),
                    quick_xml::escape::unescape(&a.value).unwrap().into_owned(),
                )
            })
            .collect();
        assert_eq!(
            attrs,
            [("width".to_string(), "1\" onload=\"evil()".to_string())]
        );
        // image：不安全的 href 整条丢弃，没有冒名的第二个属性
        let image = match reader.read_event().unwrap() {
            quick_xml::events::Event::Empty(image) => image,
            other => panic!("expected empty image, got {other:?}"),
        };
        assert_eq!(image.attributes().count(), 0, "href 属性整条丢弃");
    }

    /// 自定义实体引用（定义在被丢弃的 DOCTYPE 里）按不支持的输入拒绝，不上传一个解析不了的 SVG
    #[test]
    fn svg_custom_entity_references_are_rejected() {
        let svg =
            br#"<svg xmlns="http://www.w3.org/2000/svg"><desc>a &amp; b &#35; c</desc></svg>"#;
        assert!(sanitize_svg(svg).is_ok(), "预定义实体与数字引用照常通过");
        let svg = br#"<svg xmlns="http://www.w3.org/2000/svg"><desc>&ns_ai;</desc></svg>"#;
        assert_eq!(
            sanitize_svg(svg).unwrap_err(),
            "E6007:svg-entity",
            "正文里的自定义实体"
        );
        let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" xmlns:ai="&ns_ai;"/>"#;
        assert_eq!(
            sanitize_svg(svg).unwrap_err(),
            "E6007:svg-entity",
            "属性里的自定义实体"
        );
    }

    // ── 上传清洗夹具（全部以代码生成，不引入二进制测试资源） ──

    fn jpeg_fixture(width: u32, height: u32) -> Vec<u8> {
        let image = image::RgbImage::from_fn(width, height, |x, y| {
            image::Rgb([(x * 40) as u8, (y * 80) as u8, 128])
        });
        let mut output = Vec::new();
        JpegEncoder::new_with_quality(&mut output, 92)
            .write_image(
                image.as_raw(),
                width,
                height,
                image::ExtendedColorType::Rgb8,
            )
            .unwrap();
        output
    }

    /// 在 SOI 后插入含 EXIF Orientation 的 APP1（可选附带 GPS 明文标记）。
    fn jpeg_with_exif(jpeg: &[u8], orientation: u16, with_gps: bool) -> Vec<u8> {
        let mut tiff = Vec::new();
        tiff.extend_from_slice(b"II");
        tiff.extend_from_slice(&42u16.to_le_bytes());
        tiff.extend_from_slice(&8u32.to_le_bytes());
        tiff.extend_from_slice(&1u16.to_le_bytes());
        tiff.extend_from_slice(&0x0112u16.to_le_bytes());
        tiff.extend_from_slice(&3u16.to_le_bytes());
        tiff.extend_from_slice(&1u32.to_le_bytes());
        tiff.extend_from_slice(&orientation.to_le_bytes());
        tiff.extend_from_slice(&0u16.to_le_bytes());
        tiff.extend_from_slice(&0u32.to_le_bytes());
        if with_gps {
            tiff.extend_from_slice(b"GPSLatitude=31.2N\x00");
        }
        let mut payload = b"Exif\0\0".to_vec();
        payload.extend_from_slice(&tiff);
        let mut segment = Vec::new();
        segment.extend_from_slice(&[0xFF, 0xE1]);
        segment.extend_from_slice(&((payload.len() + 2) as u16).to_be_bytes());
        segment.extend_from_slice(&payload);
        let mut output = Vec::new();
        output.extend_from_slice(&jpeg[..2]);
        output.extend_from_slice(&segment);
        output.extend_from_slice(&jpeg[2..]);
        output
    }

    #[test]
    fn jpeg_gps_and_exif_are_stripped_and_orientation_applied() {
        let original = jpeg_fixture(4, 2);
        let tagged = jpeg_with_exif(&original, 6, true);
        // 夹具自检：输入确实带 Exif/GPS 与 90° 旋转标记。
        assert!(tagged.windows(4).any(|w| w == b"Exif"));
        assert!(tagged.windows(4).any(|w| w == b"GPSL"));
        let prepared = prepare_upload(&tagged, true).unwrap();
        let text = String::from_utf8_lossy(&prepared.bytes);
        assert!(!text.contains("Exif"), "APP1/EXIF must be dropped");
        assert!(!text.contains("GPS"), "GPS metadata must be dropped");
        assert_eq!(prepared.mime, "image/jpeg");
        let decoded = image::load_from_memory(&prepared.bytes).unwrap();
        assert_eq!(
            decoded.dimensions(),
            (2, 4),
            "orientation 6 must be applied before re-encoding"
        );
    }

    fn webp_fixture(width: u32, height: u32) -> Vec<u8> {
        let image = image::RgbImage::from_fn(width, height, |x, y| {
            image::Rgb([(x * 60) as u8, (y * 20) as u8, 200])
        });
        let mut output = Vec::new();
        image::codecs::webp::WebPEncoder::new_lossless(&mut output)
            .write_image(
                image.as_raw(),
                width,
                height,
                image::ExtendedColorType::Rgb8,
            )
            .unwrap();
        output
    }

    /// 把普通 VP8L WebP 包成 VP8X + EXIF 的扩展容器（EXIF 块带 GPS 文本）。
    fn webp_with_exif(plain: &[u8], exif: &[u8]) -> Vec<u8> {
        assert_eq!(&plain[0..4], b"RIFF");
        assert_eq!(&plain[8..12], b"WEBP");
        let mut body = Vec::new();
        body.extend_from_slice(b"VP8X");
        body.extend_from_slice(&10u32.to_le_bytes());
        body.push(0x08); // EXIF flag
        body.extend_from_slice(&[0, 0, 0]);
        body.extend_from_slice(&[3, 0, 0]); // canvas width - 1
        body.extend_from_slice(&[1, 0, 0]); // canvas height - 1
        body.extend_from_slice(&plain[12..]);
        body.extend_from_slice(b"EXIF");
        body.extend_from_slice(&(exif.len() as u32).to_le_bytes());
        body.extend_from_slice(exif);
        if exif.len() % 2 == 1 {
            body.push(0);
        }
        let mut output = Vec::new();
        output.extend_from_slice(b"RIFF");
        output.extend_from_slice(&((body.len() + 4) as u32).to_le_bytes());
        output.extend_from_slice(b"WEBP");
        output.extend_from_slice(&body);
        output
    }

    fn webp_chunk_sizes(bytes: &[u8]) -> Vec<(String, usize)> {
        let mut chunks = Vec::new();
        let mut offset = 12;
        while offset + 8 <= bytes.len() {
            let name = String::from_utf8_lossy(&bytes[offset..offset + 4]).to_string();
            let size =
                u32::from_le_bytes(bytes[offset + 4..offset + 8].try_into().unwrap()) as usize;
            chunks.push((name, size));
            offset += 8 + size + (size % 2);
        }
        chunks
    }

    #[test]
    fn webp_exif_chunk_is_removed_without_growth() {
        let plain = webp_fixture(4, 2);
        let tagged = webp_with_exif(&plain, b"Exif\0\0GPSLatitude=31.2N");
        assert!(
            webp_chunk_sizes(&tagged)
                .iter()
                .any(|(name, _)| name == "EXIF")
        );
        let prepared = prepare_upload(&tagged, true).unwrap();
        assert_eq!(prepared.mime, "image/webp");
        let chunks = webp_chunk_sizes(&prepared.bytes);
        assert!(
            chunks
                .iter()
                .all(|(name, _)| name != "EXIF" && name != "XMP "),
            "EXIF/XMP chunks removed: {chunks:?}"
        );
        assert!(
            prepared.bytes.len() < tagged.len(),
            "RIFF filtering must not grow the payload"
        );
        // VP8X 的 EXIF/XMP 标志位已清零
        let vp8x = chunks.iter().position(|(name, _)| name == "VP8X").unwrap();
        let flag_offset = 12
            + chunks[..vp8x]
                .iter()
                .map(|(_, size)| 8 + size + (size % 2))
                .sum::<usize>()
            + 8;
        assert_eq!(prepared.bytes[flag_offset] & 0x0C, 0);
        image::load_from_memory(&prepared.bytes).unwrap();
    }

    fn gif_with_comment() -> Vec<u8> {
        let mut buffer = Vec::new();
        {
            let mut encoder = image::codecs::gif::GifEncoder::new(&mut buffer);
            encoder
                .set_repeat(image::codecs::gif::Repeat::Infinite)
                .unwrap();
            for color in [[255u8, 0, 0, 255], [0, 255, 0, 255]] {
                let frame = image::RgbaImage::from_pixel(2, 2, image::Rgba(color));
                encoder
                    .encode_frame(image::Frame::from_parts(
                        frame,
                        0,
                        0,
                        image::Delay::from_numer_denom_ms(100, 1),
                    ))
                    .unwrap();
            }
        }
        // 在 trailer 前插入 Comment 扩展块。
        let trailer = buffer.len() - 1;
        let mut comment = vec![0x21, 0xFE, 7];
        comment.extend_from_slice(b"COMMENT");
        comment.push(0);
        let mut output = buffer[..trailer].to_vec();
        output.extend_from_slice(&comment);
        output.push(0x3B);
        output
    }

    fn gif_frame_count(bytes: &[u8]) -> usize {
        GifDecoder::new(Cursor::new(bytes))
            .unwrap()
            .into_frames()
            .collect_frames()
            .unwrap()
            .len()
    }

    /// 带 EXIF Orientation 的 WebP 夹具：普通 VP8L 包成 VP8X + EXIF（TIFF IFD 携带 Orientation）。
    fn webp_with_orientation(plain: &[u8], orientation: u16) -> Vec<u8> {
        let mut tiff = Vec::new();
        tiff.extend_from_slice(b"II");
        tiff.extend_from_slice(&42u16.to_le_bytes());
        tiff.extend_from_slice(&8u32.to_le_bytes());
        tiff.extend_from_slice(&1u16.to_le_bytes());
        tiff.extend_from_slice(&0x0112u16.to_le_bytes());
        tiff.extend_from_slice(&3u16.to_le_bytes());
        tiff.extend_from_slice(&1u32.to_le_bytes());
        tiff.extend_from_slice(&orientation.to_le_bytes());
        tiff.extend_from_slice(&0u16.to_le_bytes());
        tiff.extend_from_slice(&0u32.to_le_bytes());
        // WebP RIFF 的 EXIF 块数据是裸 TIFF（无 JPEG APP1 的 "Exif\0\0" 前缀）——
        // image 0.25 的 Orientation::from_exif_chunk 直接按 TIFF 魔数解析
        webp_with_exif(plain, &tiff)
    }

    /// 旋转 WebP 摆正后转码输出 PNG（image 0.25 仅支持无损 WebP 编码，转码是唯一
    /// 摆正路径），落盘键后缀同步修正为 .png；未启用剥离时保持 .webp 不转码。
    #[test]
    fn rotated_webp_transcodes_to_png_and_key_suffix_syncs() {
        let plain = webp_fixture(4, 2);
        let tagged = webp_with_orientation(&plain, 6);
        let prepared = prepare_upload(&tagged, true).unwrap();
        assert_eq!(prepared.mime, "image/png", "orientation 6 必须转码 PNG");
        let decoded = image::load_from_memory(&prepared.bytes).unwrap();
        assert_eq!(decoded.dimensions(), (2, 4), "摆正后宽高互换");
        assert_eq!(
            effective_object_key("img/2026-12-13/shot.webp", prepared.mime),
            "img/2026-12-13/shot.png"
        );
        let kept = prepare_upload(&tagged, false).unwrap();
        assert_eq!(kept.mime, "image/webp", "关闭剥离：不转码、键不变");
        assert_eq!(
            effective_object_key("img/shot.webp", kept.mime),
            "img/shot.webp"
        );
    }

    #[test]
    fn gif_comment_removal_preserves_all_frames() {
        let tagged = gif_with_comment();
        assert_eq!(gif_frame_count(&tagged), 2);
        let prepared = prepare_upload(&tagged, true).unwrap();
        assert_eq!(prepared.mime, "image/gif");
        assert!(
            !prepared.bytes.windows(7).any(|window| window == b"COMMENT"),
            "comment block removed"
        );
        assert_eq!(gif_frame_count(&prepared.bytes), 2, "all frames preserved");
    }

    /// 解码体积按逻辑屏幕逐帧累计：压缩后很小的多帧大图同样触顶拒绝（解压炸弹防线），
    /// 恰好不超限的帧数照常通过
    #[test]
    fn gif_decoded_volume_is_capped_across_frames() {
        fn tiny_frames_gif(frames: u8) -> Vec<u8> {
            // 逻辑屏幕 2048×2048（每帧解码预算 16MiB），帧内容只有 1×1 像素：文件几百字节，
            // 解码体积按逻辑屏幕累计——9 帧 144MiB 超过 128MiB 上限，8 帧恰好等于上限
            let mut gif = b"GIF89a".to_vec();
            gif.extend_from_slice(&2048u16.to_le_bytes());
            gif.extend_from_slice(&2048u16.to_le_bytes());
            gif.extend_from_slice(&[0x00, 0x00, 0x00]); // 无全局色表
            for _ in 0..frames {
                gif.push(0x2C); // image descriptor
                gif.extend_from_slice(&[0, 0, 0, 0]); // left, top
                gif.extend_from_slice(&1u16.to_le_bytes()); // width
                gif.extend_from_slice(&1u16.to_le_bytes()); // height
                gif.push(0x80); // 本地色表，2 项
                gif.extend_from_slice(&[0, 0, 0, 255, 255, 255]);
                gif.extend_from_slice(&[0x02, 0x02, 0x44, 0x01, 0x00]); // LZW：clear, 0, end
            }
            gif.push(0x3B);
            gif
        }
        let err = prepare_upload(&tiny_frames_gif(9), true)
            .err()
            .expect("累计超限被拒");
        assert!(err.starts_with("E6007:alloc:"), "{err}");
        assert_eq!(
            prepare_upload(&tiny_frames_gif(8), true).unwrap().mime,
            "image/gif"
        );
    }

    #[test]
    fn svg_scripts_events_and_external_refs_are_removed() {
        let svg = br#"<?xml version="1.0" encoding="UTF-8"?>
<?xml-stylesheet type="text/xsl" href="https://evil.example/x.xsl"?>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" onload="evil()">
  <script>alert(1)</script>
  <foreignObject><iframe src="https://evil.example/x"></iframe></foreignObject>
  <rect width="10" height="10" onmouseover="evil()" style="fill:url(http://evil.example/x)"/>
  <image href="http://evil.example/a.png"/>
  <use xlink:href="https://evil.example/a"/>
  <animate attributeName="xlink:href" to="https://evil.example/"/>
  <animate attributeName="x" to="5"/>
  <text x="1">ok</text>
</svg>"#;
        let prepared = prepare_upload(svg, true).unwrap();
        assert_eq!(prepared.mime, "image/svg+xml");
        let output = String::from_utf8(prepared.bytes).unwrap();
        for forbidden in [
            "script",
            "onload",
            "onmouseover",
            "evil",
            "foreignObject",
            "iframe",
            "url(",
        ] {
            assert!(!output.contains(forbidden), "{forbidden} leaked: {output}");
        }
        assert!(output.contains("<svg"));
        assert!(output.contains("<rect"));
        assert!(output.contains("width=\"10\""));
        assert!(output.contains(">ok<"));
        // 处理指令（可把外站样式表 / XSL 引到发布后的文档上）与改指链接属性的 SMIL 动画整条丢弃；
        // 不碰链接的动画保留
        assert!(!output.contains("xml-stylesheet"));
        assert!(!output.contains("attributeName=\"xlink:href\""));
        assert!(output.contains("<animate attributeName=\"x\""));
        // 关闭元数据剥离也不放行活动内容：脚本剥离是安全控制，不属于隐私开关
        let unstripped = prepare_upload(svg, false).unwrap();
        assert!(
            !String::from_utf8(unstripped.bytes)
                .unwrap()
                .contains("script")
        );
    }

    #[test]
    fn object_key_is_normalized_and_stays_inside_configured_prefix() {
        assert_eq!(
            validate_object_key("img/2026/ab.png", "img/"),
            Ok("img/2026/ab.png".into())
        );
        assert_eq!(
            validate_object_key("/img/2026/ab.png", "/img/"),
            Ok("img/2026/ab.png".into()),
            "键与前缀的首尾斜杠统一剥离后再比对"
        );
        assert_eq!(
            validate_object_key("notes/ab.png", "img"),
            Err("E6001:key-prefix".into())
        );
        assert_eq!(
            validate_object_key("img/../secret.png", "img"),
            Err("E6001:key".into())
        );
        assert_eq!(
            validate_object_key("img//ab.png", "img"),
            Err("E6001:key".into())
        );
        assert_eq!(
            validate_object_key("///", "img"),
            Err("E6001:key".into()),
            "剥离首尾斜杠后为空仍拒绝"
        );
        assert_eq!(
            validate_object_key("index.html", ""),
            Ok("index.html".into()),
            "未配置前缀：只约束形态"
        );
    }

    /// 阿里云 OSS 兼容端点下 `oss-` 前缀区域在出网前拦截，提示去除前缀；其余端点不受限
    #[test]
    fn oss_endpoints_reject_oss_prefixed_region() {
        let err =
            reject_oss_region_prefix("https://s3.oss-cn-hangzhou.aliyuncs.com", "oss-cn-hangzhou")
                .unwrap_err();
        assert!(err.starts_with("E6001:region:"), "{err}");
        assert!(
            err.contains("cn-hangzhou"),
            "提示须包含去除前缀的指引：{err}"
        );
        assert!(err.contains("oss-"), "{err}");
        // region 形态合法（无前缀）即放行
        reject_oss_region_prefix("https://s3.oss-cn-hangzhou.aliyuncs.com", "cn-hangzhou").unwrap();
        // 非 aliyuncs 端点（自建 MinIO 等）不做该约束
        reject_oss_region_prefix("http://192.168.1.10:9000", "oss-cn-hangzhou").unwrap();
        // 端点非法按端点错误报（不掩盖成 region 错误）
        assert!(
            reject_oss_region_prefix("https://bad/bucket", "oss-x")
                .unwrap_err()
                .starts_with("E6001:endpoint:")
        );
    }

    /// 公网基址空 / 非法 http(s) 一律 E6001:public-base-url（上传出网前拦截）
    #[test]
    fn public_base_url_must_be_valid_http_url() {
        let mut config = test_config("https://s3.example.local");
        config.public_base_url = "".into();
        assert_eq!(
            config.require_public_base_url(),
            Err("E6001:public-base-url".into())
        );
        config.public_base_url = "cdn.example.local".into();
        assert_eq!(
            config.require_public_base_url(),
            Err("E6001:public-base-url".into())
        );
        config.public_base_url = "ftp://cdn.example.local".into();
        assert_eq!(
            config.require_public_base_url(),
            Err("E6001:public-base-url".into())
        );
        config.public_base_url = "https://cdn.example.local/base/".into();
        config.require_public_base_url().unwrap();
    }

    /// 旋转 WebP 摆正后转码输出 PNG：落盘键后缀同步修正为 `.png`，其余 MIME/键组合原样保留
    #[test]
    fn rotated_webp_key_suffix_syncs_to_png() {
        assert_eq!(
            effective_object_key("img/2026-12-13/shot.webp", "image/png"),
            "img/2026-12-13/shot.png"
        );
        assert_eq!(
            effective_object_key("img/2026-12-13/SHOT.WEBP", "image/png"),
            "img/2026-12-13/SHOT.png",
            "扩展名比对不区分大小写，替换保留原干"
        );
        // 非 PNG 输出（正常 WebP 过滤）或非 webp 键：原样保留
        assert_eq!(
            effective_object_key("img/a.webp", "image/webp"),
            "img/a.webp"
        );
        assert_eq!(effective_object_key("img/a.png", "image/png"), "img/a.png");
    }

    /// 对象键含多字节字符：末 5 字节落在字符中间时不得 panic，键原样保留；`.webp` 后缀前是中文时照常改名
    #[test]
    fn object_key_with_multibyte_chars_never_panics() {
        for key in [
            "img/截图.png",
            "截图.png",
            "图.png",
            "报告集.jpeg",
            "截图",
            "图",
        ] {
            assert_eq!(effective_object_key(key, "image/png"), key, "{key}");
        }
        assert_eq!(
            effective_object_key("img/截图.webp", "image/png"),
            "img/截图.png"
        );
        assert_eq!(effective_object_key("截图.WEBP", "image/png"), "截图.png");
    }

    /// 有界解码错误映射：超限 E6003（带精确解码字节数、零解码分配——判定顺序由
    /// misc 侧单测锁定），非法 Base64 E6001:content:* 文案与历史口径逐字一致
    #[test]
    fn upload_content_decode_maps_bounded_errors() {
        // 超过 20 MiB 编码上限：估计解码字节数进 E6003（零分配路径）
        let max_encoded = MAX_OBJECT_BYTES.div_ceil(3) * 4;
        let oversized = "A".repeat(max_encoded + 4);
        let err = decode_upload_content(&oversized).unwrap_err();
        assert!(err.starts_with("E6003:"), "{err}");
        assert_eq!(
            err,
            format!("E6003:{}", (max_encoded + 4) / 4 * 3),
            "估计解码字节数 = 编码长度/4*3"
        );
        // 恰好 20 MiB 的合法编码（尾块 1 个填充位）放行
        let fit = format!("{}=", "A".repeat(max_encoded - 1));
        assert_eq!(fit.len(), max_encoded);
        let decoded = decode_upload_content(&fit).unwrap();
        assert_eq!(decoded.len(), MAX_OBJECT_BYTES);
        // 非法 Base64：字符集 / 长度 / 填充三类文案与 misc::base64_decode 一致
        assert_eq!(
            decode_upload_content("abc").unwrap_err(),
            "E6001:content:length 3 not multiple of 4"
        );
        assert!(
            decode_upload_content("a!*c")
                .unwrap_err()
                .starts_with("E6001:content:invalid base64 character")
        );
        assert_eq!(
            decode_upload_content("=abc").unwrap_err(),
            "E6001:content:misplaced padding"
        );
        // 空载荷合法（HEAD 探针之外，PUT 空内容同样可解码）
        assert_eq!(decode_upload_content("").unwrap(), Vec::<u8>::new());
    }

    /// 凭据入库前 trim：尾随换行 / 空白清理后才判空；纯空白等同未填写
    #[test]
    fn credentials_are_trimmed_before_validation() {
        assert!(validate_credentials("AKID", "sk\n").is_ok());
        assert_eq!(
            validate_credentials("AKID", "  \r\n "),
            Err("E6001:credentials".into())
        );
        assert_eq!(
            validate_credentials("", "sk"),
            Err("E6001:credentials".into())
        );
    }

    #[test]
    fn svg_keeps_original_element_case_in_matched_tags() {
        let svg = br#"<svg xmlns="http://www.w3.org/2000/svg"><linearGradient id="g"><stop offset="0"/></linearGradient></svg>"#;
        let prepared = prepare_upload(svg, true).unwrap();
        let output = String::from_utf8(prepared.bytes).unwrap();
        assert!(output.contains("<linearGradient"));
        assert!(output.contains("</linearGradient>"));
        assert!(!output.contains("lineargradient"));

        // 开始 / 结束标签必须能配对：解析到 EOF 不报错即说明是合法 XML
        let mut reader = Reader::from_str(&output);
        reader.config_mut().check_end_names = true;
        while reader.read_event().unwrap() != Event::Eof {}
    }

    #[test]
    fn svg_sniffing_accepts_declaration_doctype_and_comments() {
        let svg = br#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">
<!-- exported by an editor -->
<svg xmlns="http://www.w3.org/2000/svg"><rect width="2" height="2"/></svg>"#;
        assert_eq!(sniff_image_mime(svg), Some("image/svg+xml"));
        let prepared = prepare_upload(svg, true).unwrap();
        let output = String::from_utf8(prepared.bytes).unwrap();
        assert!(!output.contains("DOCTYPE"));
        assert!(output.contains("<svg"));
        // 第一个元素不是 <svg> 仍然拒绝
        assert!(!looks_like_svg(
            br#"<?xml version="1.0"?><!-- note --><html/>"#
        ));
    }

    #[test]
    fn svg_sanitizer_blocks_custom_prefix_animate_data_svg_and_css_evasion() {
        let svg = br##"<svg xmlns="http://www.w3.org/2000/svg" xmlns:x="http://www.w3.org/1999/xlink">
            <a x:href="data:image/svg+xml;base64,PHN2Zy8+"><rect width="4" height="4"/></a>
            <animate attributeName="x:href" to="javascript:alert(1)"/>
            <animate attributeName="fill" values="url(https://evil.test/x)"/>
            <rect style="background:\75rl(https://evil.test/a);background-image:image-set(url(https://evil.test/b) 1x)"/>
            <rect fill="url(#ok) url(https://evil.test/c)"/>
            <image href="data:image/png;base64,AAAA"/>
        </svg>"##;
        let out = String::from_utf8(sanitize_svg(svg).unwrap()).unwrap();
        assert!(!out.contains("data:image/svg+xml"), "{out}");
        assert!(!out.contains("javascript:"), "{out}");
        assert!(!out.contains("evil.test"), "{out}");
        assert!(!out.contains("image-set"), "{out}");
        assert!(out.contains("data:image/png;base64,AAAA"), "{out}");
    }

    #[test]
    fn forbidden_ip_blocks_nat64_compat_v6_and_multicast() {
        assert!(forbidden_ip("64:ff9b::169.254.169.254".parse().unwrap()));
        assert!(forbidden_ip("::169.254.169.254".parse().unwrap()));
        assert!(forbidden_ip("224.0.0.1".parse().unwrap()));
        assert!(forbidden_ip("240.0.0.1".parse().unwrap()));
        assert!(forbidden_ip("ff02::1".parse().unwrap()));
        assert!(!forbidden_ip("::1".parse().unwrap()));
        assert!(!forbidden_ip("127.0.0.1".parse().unwrap()));
        assert!(!forbidden_ip("192.168.1.10".parse().unwrap()));
    }
}
