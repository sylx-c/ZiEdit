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
mod cache;
mod config;
mod guard;
mod svg;
#[cfg(test)]
mod tests_media;
#[cfg(test)]
mod tests_net;
mod upload;

pub use cache::*;
use config::*;
pub use guard::*;
use svg::*;
pub use upload::*;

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
    // 保险库写入是阻塞调用（Windows DPAPI / macOS Keychain / Linux Secret Service），
    // 移入阻塞线程池避免卡住 Tokio 工作线程。
    tauri::async_runtime::spawn_blocking(move || {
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
    })
    .await
    .map_err(|e| format!("E6011:{e}"))?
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
    // 先过端点安全防线（云元数据 / 链路本地 / 禁网段），再取凭据：被禁端点无论凭据状态一律 E6009 / S3_FORBIDDEN_PRIVATE_IP，不因 E6008 掩盖
    let started = Instant::now();
    let (host, addrs) =
        resolve_target_with_policy(&url, TEST_CONNECT_TIMEOUT, config.allow_local_network).await?;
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
    // 先过端点安全防线（云元数据 / 链路本地 / 禁网段），再校验内容、取凭据：被禁端点无论凭据与内容如何一律拦截
    let (host, addrs) =
        resolve_target_with_policy(&url, REQ_TIMEOUT, config.allow_local_network).await?;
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
    let (pin_host, addrs) =
        resolve_target_with_policy(&url, REQ_TIMEOUT, config.allow_local_network).await?;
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
