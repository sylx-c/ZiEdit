use super::*;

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
    s3_allow_local_network: bool,
    pub(super) public_base_url: String,
    s3_strip_metadata: Option<bool>,
    s3_prefix: String,
}

/// 归一化后的图床目标（网络请求只允许发往这里的 endpoint/bucket/公网基址）。
#[derive(Clone, Debug)]
pub(super) struct ImageHostConfig {
    pub(super) enabled: bool,
    pub(super) endpoint: String,
    pub(super) region: String,
    pub(super) bucket: String,
    pub(super) style: String,
    pub(super) allow_insecure: bool,
    pub(super) allow_local_network: bool,
    pub(super) public_base_url: String,
    pub(super) strip_metadata: bool,
    /// 对象键前缀（settings.s3Prefix，去尾部斜杠）：上传的对象键必须落在其下
    pub(super) key_prefix: String,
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
            allow_local_network: settings.s3_allow_local_network,
            public_base_url: settings.public_base_url.trim().to_string(),
            strip_metadata: settings.s3_strip_metadata.unwrap_or(true),
            // 与前端 buildObjectKey 同口径：前缀统一剥离首尾 `/` 与 `\`，杜绝拼出 `//键`
            key_prefix: settings.s3_prefix.trim_matches(['/', '\\']).to_string(),
        }
    }

    pub(super) fn load(path: &Path) -> Result<Self, String> {
        read_settings(path).map(|settings| Self::from_settings(&settings))
    }

    pub(super) fn fingerprint(&self) -> String {
        target_fingerprint(&self.endpoint, &self.region, &self.bucket, &self.style)
    }

    pub(super) fn require_s3_target(&self, require_enabled: bool) -> Result<(), String> {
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
    pub(super) fn require_public_base_url(&self) -> Result<(), String> {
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
pub(super) fn reject_oss_region_prefix(endpoint: &str, region: &str) -> Result<(), String> {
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
pub(super) fn effective_object_key(key: &str, mime: &str) -> String {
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
pub(super) fn decode_upload_content(encoded: &str) -> Result<Vec<u8>, String> {
    crate::commands::misc::base64_decode_bounded(encoded, MAX_OBJECT_BYTES).map_err(|e| match e {
        crate::commands::misc::Base64DecodeError::TooLarge(bytes) => format!("E6003:{bytes}"),
        other => format!("E6001:content:{other}"),
    })
}

/// 凭据入库前的唯一校验口：先 trim 再判空——手工粘贴的 AK/SK 常带尾随换行或空格，
/// 原样入库会让签名密钥含不可见字符（用户反复 403 却看不到原因）。
pub(super) fn validate_credentials(
    access_key_id: &str,
    secret_access_key: &str,
) -> Result<(), String> {
    if access_key_id.trim().is_empty() || secret_access_key.trim().is_empty() {
        return Err("E6001:credentials".into());
    }
    Ok(())
}

pub(super) fn settings_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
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

pub(super) fn verify_target(config: &ImageHostConfig, record: &VaultRecord) -> Result<(), String> {
    if record.target_fingerprint != config.fingerprint() {
        return Err("E6008:credential-target-mismatch".into());
    }
    Ok(())
}

pub(super) fn load_vault_credentials(
    vault: &Vault,
    config: &ImageHostConfig,
) -> Result<VaultRecord, String> {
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
