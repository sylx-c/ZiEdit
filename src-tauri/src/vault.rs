//! vault —— 图床凭据保险库（ADR 016 Rev.2）。
//! 凭据独立于 settings.json 与会话快照：Windows 用 DPAPI + 专属 OptionalEntropy 写入
//! `<config>/vault/s3.bin`（魔数 `ZEVLT1\0`，域隔离于恢复快照）；macOS 用 Keychain
//! (`ThisDeviceOnly`)；Linux 用 Secret Service（zbus）。无可用系统钥匙串时降级为
//! 仅进程内存（`memory-only`），绝不写明文磁盘。
//! 内存卫生：`SecretString` / `VaultRecord` / DPAPI 解密缓冲在释放前 `secure_zero`，
//! `Debug` 输出恒为 `[REDACTED]`；密文损坏只报告、不删除也不覆盖原文件。
use serde::{Deserialize, Serialize};
use std::fmt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{LazyLock, Mutex};

/// 内存即擦：`write_volatile` 阻止编译器把清零优化掉，`compiler_fence` 阻止重排。
pub fn secure_zero(buf: &mut [u8]) {
    for byte in buf.iter_mut() {
        // SAFETY: 指针来自有效可变切片，写入后立即被 fence 固化。
        unsafe { std::ptr::write_volatile(byte, 0) };
    }
    std::sync::atomic::compiler_fence(Ordering::SeqCst);
}

/// 不 Debug / Display 明文的字符串容器（Drop 时清零底层字节）。
#[derive(Clone, Default, PartialEq, Eq)]
pub struct SecretString {
    bytes: Vec<u8>,
}

impl SecretString {
    pub fn new(value: impl Into<String>) -> Self {
        Self {
            bytes: value.into().into_bytes(),
        }
    }

    pub(crate) fn from_bytes(bytes: Vec<u8>) -> Self {
        Self { bytes }
    }

    pub fn expose(&self) -> &str {
        std::str::from_utf8(&self.bytes).unwrap_or("")
    }

    pub fn is_empty(&self) -> bool {
        self.bytes.is_empty()
    }
}

impl Drop for SecretString {
    fn drop(&mut self) {
        secure_zero(&mut self.bytes);
    }
}

impl fmt::Debug for SecretString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}

impl Serialize for SecretString {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.expose())
    }
}

impl<'de> Deserialize<'de> for SecretString {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Ok(Self::new(String::deserialize(deserializer)?))
    }
}

/// 保险库明文体（JSON 序列化后再交给 OS 加密层）。
#[derive(Clone, Serialize, Deserialize)]
pub struct VaultRecord {
    /// 结构版本（当前为 1）
    pub version: u8,
    pub access_key_id: SecretString,
    pub secret_access_key: SecretString,
    /// 目标端点与桶归一化指纹：sha256("{scheme}://{host_port}|{bucket}|{region}|{style}")
    pub target_fingerprint: String,
    /// 保存时间戳（UNIX 秒）
    pub saved_at_unix: u64,
}

impl fmt::Debug for VaultRecord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VaultRecord")
            .field("version", &self.version)
            .field("access_key_id", &self.access_key_id)
            .field("secret_access_key", &self.secret_access_key)
            .field("target_fingerprint", &self.target_fingerprint)
            .field("saved_at_unix", &self.saved_at_unix)
            .finish()
    }
}

/// 底层保护方式（序列化为前端 `VaultStorageMode` 的 kebab-case 值）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum VaultStorageMode {
    OsDpapi,
    OsKeychain,
    OsSecretService,
    MemoryOnly,
    None,
}

/// 前端只读状态视图（零 Secret 字段）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct S3CredentialStatus {
    pub configured: bool,
    pub storage_mode: VaultStorageMode,
    pub masked_access_key: Option<String>,
    pub target_matched: bool,
    pub corrupted: bool,
    /// 系统钥匙串处于锁定状态（Linux Secret Service 或 macOS Keychain 锁定/认证未通过）：
    /// 凭据还在、只是读不到，界面须提示解锁钥匙串，而不是误报「未配置」或「已损坏」
    pub locked: bool,
}

#[derive(Debug)]
pub enum VaultError {
    /// 密文存在但无法解密 / 解析（换用户、拷机、字节损坏）——绝不自动删除
    Corrupted,
    /// 系统钥匙串不可用（可安全降级到内存）
    Unavailable(String),
    Io(String),
    Store(String),
    /// 钥匙串服务连得上、但这次操作没有做成（对象消失、权限、协议错误、删除后仍有残留）：
    /// 不降级到内存，也不当作成功
    Backend(String),
    /// 钥匙串锁定：解锁前读写都做不了。不降级为 memory-only，原样报告
    Locked,
}

impl fmt::Display for VaultError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Corrupted => f.write_str("vault-corrupted"),
            Self::Unavailable(reason) => write!(f, "vault-unavailable:{reason}"),
            Self::Io(reason) => write!(f, "vault-io:{reason}"),
            Self::Store(reason) => write!(f, "vault-store:{reason}"),
            Self::Backend(reason) => write!(f, "vault-backend:{reason}"),
            Self::Locked => f.write_str("vault-locked"),
        }
    }
}

impl std::error::Error for VaultError {}

/// 端点指纹：归一化 `{scheme}://{host_port}|{bucket}|{region}|{style}` 后取 SHA-256。
/// 归一化规则：去首尾空白、scheme/host 小写、省略默认端口、去尾部斜杠与路径。
pub fn target_fingerprint(endpoint: &str, region: &str, bucket: &str, style: &str) -> String {
    use sha2::{Digest, Sha256};
    let normalized = format!(
        "{}|{}|{}|{}",
        normalize_endpoint(endpoint),
        bucket.trim(),
        region.trim(),
        style.trim()
    );
    let digest = Sha256::digest(normalized.as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

fn normalize_endpoint(endpoint: &str) -> String {
    let trimmed = endpoint.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let (scheme, rest) = match trimmed.split_once("://") {
        Some((scheme, rest)) => (scheme.to_ascii_lowercase(), rest),
        None => (String::new(), trimmed),
    };
    // 只保留 authority（path/query/fragment 与尾部斜杠都不参与指纹）
    let authority = rest
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("")
        .trim_end_matches('/');
    let authority = authority.to_ascii_lowercase();
    let authority = match (scheme.as_str(), authority.rsplit_once(':')) {
        ("https", Some((host, "443"))) | ("http", Some((host, "80"))) => host.to_string(),
        _ => authority,
    };
    if scheme.is_empty() {
        authority
    } else {
        format!("{scheme}://{authority}")
    }
}

/// DPAPI 专属用途域（与 recovery.rs 的快照域彻底分离）。
#[cfg(windows)]
const VAULT_MAGIC: &[u8] = b"ZEVLT1\0";
#[cfg(windows)]
const VAULT_ENTROPY: &[u8] = b"ZiEdit.S3Vault.v1\0";

/// 系统钥匙串不可用后的进程内存态（仅本次会话）。
static MEMORY: LazyLock<Mutex<Option<VaultRecord>>> = LazyLock::new(|| Mutex::new(None));
/// 是否已降级到 memory-only（供 status 报告真实存储方式）。
static MEMORY_ONLY: AtomicBool = AtomicBool::new(false);

fn memory() -> &'static Mutex<Option<VaultRecord>> {
    &MEMORY
}

fn memory_get() -> Option<VaultRecord> {
    memory().lock().ok().and_then(|guard| guard.clone())
}

fn memory_set(record: Option<VaultRecord>) {
    if let Ok(mut guard) = memory().lock() {
        *guard = record;
    }
}

/// 凭据保险库句柄（Windows 文件 / macOS Keychain 条目 / Linux Secret Service 条目）。
pub struct Vault {
    /// Windows DPAPI 落盘文件；macOS / Linux 后端走系统钥匙串，不读这个字段。
    #[cfg_attr(not(target_os = "windows"), allow(dead_code))]
    file: PathBuf,
    forced_memory: bool,
    /// 测试用强制内存后端（不触碰进程级降级态，避免并行用例互相干扰）。
    #[cfg(test)]
    test_memory: Mutex<Option<VaultRecord>>,
}

impl Vault {
    pub fn new(app: &tauri::AppHandle) -> Result<Self, VaultError> {
        let dir = crate::paths::config_dir(app).map_err(|e| VaultError::Io(e.to_string()))?;
        Ok(Self {
            file: dir.join("vault").join("s3.bin"),
            forced_memory: false,
            #[cfg(test)]
            test_memory: Mutex::new(None),
        })
    }

    /// 测试用：显式指定保险库文件位置（只有 Windows DPAPI 文件后端的用例用它）。
    #[cfg(all(test, target_os = "windows"))]
    fn at(file: PathBuf) -> Self {
        Self {
            file,
            forced_memory: false,
            #[cfg(test)]
            test_memory: Mutex::new(None),
        }
    }

    /// 测试用：强制内存后端（模拟无系统钥匙串）。
    #[cfg(test)]
    fn memory_only(file: PathBuf) -> Self {
        Self {
            file,
            forced_memory: true,
            test_memory: Mutex::new(None),
        }
    }

    fn active_mode(&self) -> VaultStorageMode {
        if self.forced_memory || MEMORY_ONLY.load(Ordering::Relaxed) {
            VaultStorageMode::MemoryOnly
        } else {
            platform_mode()
        }
    }

    pub fn load(&self) -> Result<Option<VaultRecord>, VaultError> {
        #[cfg(test)]
        if self.forced_memory {
            return Ok(self.test_memory.lock().ok().and_then(|guard| guard.clone()));
        }
        #[cfg(windows)]
        return self.load_windows();
        #[cfg(target_os = "macos")]
        return self.load_keychain();
        #[cfg(target_os = "linux")]
        return self.load_secret_service();
        #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
        Ok(None)
    }

    pub fn save(&self, record: &VaultRecord) -> Result<(), VaultError> {
        #[cfg(test)]
        if self.forced_memory {
            if let Ok(mut guard) = self.test_memory.lock() {
                *guard = Some(record.clone());
            }
            return Ok(());
        }
        #[cfg(windows)]
        return self.save_windows(record);
        #[cfg(target_os = "macos")]
        return self.save_keychain(record);
        #[cfg(target_os = "linux")]
        return self.save_secret_service(record);
        #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
        {
            memory_set(Some(record.clone()));
            MEMORY_ONLY.store(true, Ordering::Relaxed);
            Ok(())
        }
    }

    pub fn clear(&self) -> Result<(), VaultError> {
        #[cfg(test)]
        if self.forced_memory {
            if let Ok(mut guard) = self.test_memory.lock() {
                *guard = None;
            }
            return Ok(());
        }
        memory_set(None);
        // 记下调用前是否已降级到 memory-only，再清掉降级态：Linux 收尾时据此判断钥匙串连不上算不算已清干净
        let was_memory_only = MEMORY_ONLY.swap(false, Ordering::Relaxed);
        #[cfg(not(target_os = "linux"))]
        let _ = was_memory_only;
        #[cfg(windows)]
        {
            match std::fs::remove_file(&self.file) {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(VaultError::Io(e.to_string())),
            }
        }
        #[cfg(target_os = "macos")]
        return self.clear_keychain();
        #[cfg(target_os = "linux")]
        return self.clear_secret_service(was_memory_only);
        #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
        Ok(())
    }

    /// 只读状态：绝不返回明文 Secret。
    pub fn status(&self, current_fingerprint: &str) -> S3CredentialStatus {
        status_from_load(self.load(), self.active_mode(), current_fingerprint)
    }

    #[cfg(windows)]
    fn load_windows(&self) -> Result<Option<VaultRecord>, VaultError> {
        if MEMORY_ONLY.load(Ordering::Relaxed) {
            return Ok(memory_get());
        }
        let bytes = match std::fs::read(&self.file) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(memory_get()),
            Err(e) => return Err(VaultError::Io(e.to_string())),
        };
        if !bytes.starts_with(VAULT_MAGIC) || bytes.len() == VAULT_MAGIC.len() {
            return Err(VaultError::Corrupted);
        }
        let plaintext = dpapi_with_entropy(&bytes[VAULT_MAGIC.len()..], false, VAULT_ENTROPY)
            .map_err(|_| VaultError::Corrupted)?;
        let mut plaintext = plaintext;
        let parsed = serde_json::from_slice::<VaultRecord>(&plaintext);
        secure_zero(&mut plaintext);
        parsed.map(Some).map_err(|_| VaultError::Corrupted)
    }

    #[cfg(windows)]
    fn save_windows(&self, record: &VaultRecord) -> Result<(), VaultError> {
        let mut plaintext =
            serde_json::to_vec(record).map_err(|e| VaultError::Store(e.to_string()))?;
        let encrypted = dpapi_with_entropy(&plaintext, true, VAULT_ENTROPY);
        secure_zero(&mut plaintext);
        let ciphertext = match encrypted {
            Ok(ciphertext) => ciphertext,
            // DPAPI 不可用：降级为仅本会话内存，绝不明文落盘。
            Err(_) => {
                memory_set(Some(record.clone()));
                MEMORY_ONLY.store(true, Ordering::Relaxed);
                return Ok(());
            }
        };
        let mut encoded = Vec::with_capacity(VAULT_MAGIC.len() + ciphertext.len());
        encoded.extend_from_slice(VAULT_MAGIC);
        encoded.extend_from_slice(&ciphertext);
        if let Some(parent) = self.file.parent() {
            std::fs::create_dir_all(parent).map_err(|e| VaultError::Io(e.to_string()))?;
        }
        crate::store::atomic_write_private(&self.file, &encoded)
            .map_err(|e| VaultError::Io(e.to_string()))?;
        MEMORY_ONLY.store(false, Ordering::Relaxed);
        memory_set(None);
        Ok(())
    }

    #[cfg(target_os = "macos")]
    fn load_keychain(&self) -> Result<Option<VaultRecord>, VaultError> {
        // 写 OS 失败后的内存态优先生效：不读 OS、不因一次空读把刚保存的凭据抹掉。
        if MEMORY_ONLY.load(Ordering::Relaxed) {
            return Ok(memory_get());
        }
        match keychain_read() {
            Ok(Some(mut plaintext)) => {
                let parsed = serde_json::from_slice::<VaultRecord>(&plaintext);
                secure_zero(&mut plaintext);
                parsed.map(Some).map_err(|_| VaultError::Corrupted)
            }
            Ok(None) => Ok(None),
            // 钥匙串锁定 / 认证未通过：凭据仍在钥匙串中，原样上抛提示解锁，绝不静默降级为 memory-only
            Err(VaultError::Locked) => Err(VaultError::Locked),
            Err(VaultError::Unavailable(_)) => {
                MEMORY_ONLY.store(true, Ordering::Relaxed);
                Ok(memory_get())
            }
            Err(other) => Err(other),
        }
    }

    #[cfg(target_os = "macos")]
    fn save_keychain(&self, record: &VaultRecord) -> Result<(), VaultError> {
        let mut plaintext =
            serde_json::to_vec(record).map_err(|e| VaultError::Store(e.to_string()))?;
        let result = keychain_write(&plaintext);
        secure_zero(&mut plaintext);
        match result {
            Ok(()) => {
                MEMORY_ONLY.store(false, Ordering::Relaxed);
                memory_set(None);
                Ok(())
            }
            // 钥匙串锁定 / 认证未通过：原样报错让界面提示解锁，不悄悄落入内存态
            Err(VaultError::Locked) => Err(VaultError::Locked),
            Err(VaultError::Unavailable(_)) => {
                memory_set(Some(record.clone()));
                MEMORY_ONLY.store(true, Ordering::Relaxed);
                Ok(())
            }
            Err(other) => Err(other),
        }
    }

    #[cfg(target_os = "macos")]
    fn clear_keychain(&self) -> Result<(), VaultError> {
        match keychain_delete() {
            Ok(()) => Ok(()),
            Err(e) => Err(e),
        }
    }

    #[cfg(target_os = "linux")]
    fn load_secret_service(&self) -> Result<Option<VaultRecord>, VaultError> {
        // 写 OS 失败后的内存态优先生效：不读 OS、不因一次空读把刚保存的凭据抹掉。
        if MEMORY_ONLY.load(Ordering::Relaxed) {
            return Ok(memory_get());
        }
        match secret_service_read() {
            Ok(Some(mut plaintext)) => {
                let parsed = serde_json::from_slice::<VaultRecord>(&plaintext);
                secure_zero(&mut plaintext);
                parsed.map(Some).map_err(|_| VaultError::Corrupted)
            }
            Ok(None) => Ok(None),
            // 钥匙串锁定：凭据还在、只是读不了。原样上抛提示解锁，不降级为 memory-only——降级会把
            // 「锁定」显示成「未配置」，之后的保存还会落进内存、重启即丢
            Err(VaultError::Locked) => Err(VaultError::Locked),
            // 只有服务够不着才降级为 memory-only：别的读失败不等于没有钥匙串，
            // 不能把「读不出来」伪装成内存态的「未配置」
            Err(VaultError::Unavailable(_)) => {
                MEMORY_ONLY.store(true, Ordering::Relaxed);
                Ok(memory_get())
            }
            Err(other) => Err(other),
        }
    }

    #[cfg(target_os = "linux")]
    fn save_secret_service(&self, record: &VaultRecord) -> Result<(), VaultError> {
        let mut plaintext =
            serde_json::to_vec(record).map_err(|e| VaultError::Store(e.to_string()))?;
        let result = secret_service_write(&plaintext);
        secure_zero(&mut plaintext);
        match result {
            Ok(()) => {
                MEMORY_ONLY.store(false, Ordering::Relaxed);
                memory_set(None);
                Ok(())
            }
            // 钥匙串锁定：这次保存没有落到任何持久位置，原样报错让界面提示解锁；不悄悄存进内存
            Err(VaultError::Locked) => Err(VaultError::Locked),
            // 服务够不着（含没有默认钥匙环）：退到内存并标记降级，界面会提示重启后需重填
            Err(VaultError::Unavailable(_)) => {
                memory_set(Some(record.clone()));
                MEMORY_ONLY.store(true, Ordering::Relaxed);
                Ok(())
            }
            Err(other) => Err(other),
        }
    }

    #[cfg(target_os = "linux")]
    fn clear_secret_service(&self, was_memory_only: bool) -> Result<(), VaultError> {
        let deleted = secret_service_delete();
        // 调用前已因服务够不着而降级、这次仍然够不着：入口处清掉的降级态要恢复——钥匙串里没有本次
        // 会话写入的东西，内存凭据已清空，维持 memory-only 并按成功处理
        if was_memory_only && matches!(deleted, Err(VaultError::Unavailable(_))) {
            MEMORY_ONLY.store(true, Ordering::Relaxed);
        }
        clear_verdict(deleted, was_memory_only)
    }
}

/// 把一次读取的结果变成前端状态：有凭据 → 已配置；钥匙串锁定 → 报「锁定」（不是未配置，也不是损坏）；
/// 其它读失败 → 报「已损坏」，密文保留不覆盖。
fn status_from_load(
    loaded: Result<Option<VaultRecord>, VaultError>,
    storage_mode: VaultStorageMode,
    current_fingerprint: &str,
) -> S3CredentialStatus {
    match loaded {
        Ok(Some(record)) => S3CredentialStatus {
            configured: !record.access_key_id.is_empty() && !record.secret_access_key.is_empty(),
            storage_mode,
            masked_access_key: Some(mask_access_key(record.access_key_id.expose())),
            target_matched: record.target_fingerprint == current_fingerprint,
            corrupted: false,
            locked: false,
        },
        Ok(None) => S3CredentialStatus {
            configured: false,
            storage_mode,
            masked_access_key: None,
            target_matched: false,
            corrupted: false,
            locked: false,
        },
        Err(VaultError::Locked) => S3CredentialStatus {
            configured: false,
            storage_mode,
            masked_access_key: None,
            target_matched: false,
            corrupted: false,
            locked: true,
        },
        Err(_) => S3CredentialStatus {
            configured: false,
            storage_mode,
            masked_access_key: None,
            target_matched: false,
            corrupted: true,
            locked: false,
        },
    }
}

/// Secret Service 调用失败的三种去向。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
enum ErrorClass {
    /// 集合锁定：凭据还在、只是读不了——报「锁定」，提示解锁，不降级
    Locked,
    /// 服务够不着：未安装、未启动、自动激活失败、无应答或连接层面出错——唯一允许降级到内存的情形
    Unreachable,
    /// 其余失败：对象消失、权限、协议错误、调用被拒——原样报出，既不降级也不当作成功
    Other,
}

/// 按 D-Bus 错误名归类一次 Secret Service 调用的失败；没有错误名的是连接层面的失败。
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn classify_dbus_error(name: Option<&str>) -> ErrorClass {
    const BUS: &str = "org.freedesktop.DBus.Error.";
    match name {
        Some("org.freedesktop.Secret.Error.IsLocked") => ErrorClass::Locked,
        None => ErrorClass::Unreachable,
        Some(name) => match name.strip_prefix(BUS) {
            Some("ServiceUnknown" | "NameHasNoOwner" | "NoReply" | "Timeout" | "Disconnected") => {
                ErrorClass::Unreachable
            }
            Some(rest) if rest.starts_with("Spawn") => ErrorClass::Unreachable,
            _ => ErrorClass::Other,
        },
    }
}

/// 清除凭据的收尾裁决：删除系统钥匙串里的条目失败时，只有「调用前已降级到 memory-only 且原因是
/// 服务连不上」才算已经清干净——本次会话没往钥匙串写过，内存也已清空；钥匙串锁定或其它失败
/// 原样报出，绝不把仍可能读回的凭据报成已清除。
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn clear_verdict(deleted: Result<(), VaultError>, was_memory_only: bool) -> Result<(), VaultError> {
    match deleted {
        Err(VaultError::Unavailable(_)) if was_memory_only => Ok(()),
        other => other,
    }
}
fn platform_mode() -> VaultStorageMode {
    #[cfg(windows)]
    {
        VaultStorageMode::OsDpapi
    }
    #[cfg(target_os = "macos")]
    {
        VaultStorageMode::OsKeychain
    }
    #[cfg(target_os = "linux")]
    {
        VaultStorageMode::OsSecretService
    }
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    {
        VaultStorageMode::None
    }
}

fn mask_access_key(access_key: &str) -> String {
    let chars: Vec<char> = access_key.chars().collect();
    if chars.len() <= 8 {
        return "****".to_string();
    }
    let head: String = chars[..4].iter().collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{head}…{tail}")
}

#[cfg(windows)]
fn dpapi_with_entropy(bytes: &[u8], protect: bool, entropy: &[u8]) -> std::io::Result<Vec<u8>> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
    };
    let input = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(bytes.len()).map_err(std::io::Error::other)?,
        pbData: bytes.as_ptr() as *mut u8,
    };
    let entropy_blob = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(entropy.len()).map_err(std::io::Error::other)?,
        pbData: entropy.as_ptr() as *mut u8,
    };
    let entropy_ptr = if entropy.is_empty() {
        std::ptr::null()
    } else {
        &entropy_blob
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    // SAFETY: 输入与 entropy 在同步调用期间保持有效；输出由 DPAPI 以 LocalAlloc 分配。
    // 不设 LOCAL_MACHINE：密文只绑定当前登录用户。
    let ok = unsafe {
        if protect {
            CryptProtectData(
                &input,
                std::ptr::null(),
                entropy_ptr,
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                std::ptr::null_mut(),
                entropy_ptr,
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        }
    };
    if ok == 0 {
        return Err(std::io::Error::other("dpapi"));
    }
    // SAFETY: 成功调用返回 cbData 个可读字节，由 LocalAlloc 分配。
    let result = if output.cbData == 0 || output.pbData.is_null() {
        Vec::new()
    } else {
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() }
    };
    // LocalFree 前擦除解密缓冲（明文凭据不留在堆上）。
    if output.cbData > 0 && !output.pbData.is_null() {
        // SAFETY: 同上，DPAPI 分配的可写缓冲。
        let buffer =
            unsafe { std::slice::from_raw_parts_mut(output.pbData, output.cbData as usize) };
        secure_zero(buffer);
    }
    // SAFETY: output.pbData 由 DPAPI 分配，只能且只需释放一次。
    unsafe { LocalFree(output.pbData.cast()) };
    Ok(result)
}

/// macOS Security.framework 钥匙串状态码（跨平台纯函数便于在所有目标平台单测覆盖）。
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const ERR_SEC_SUCCESS: i32 = 0;
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;
/// `errSecInteractionNotAllowed`：钥匙串已锁定或当前上下文不允许交互解锁。
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
const ERR_SEC_INTERACTION_NOT_ALLOWED: i32 = -25308;
/// `errSecAuthFailed`：钥匙串认证 / 解锁失败（口令错误或用户取消解锁）。
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
const ERR_SEC_AUTH_FAILED: i32 = -25293;

/// 将 macOS Security.framework 的非成功 `OSStatus` 映射为 `VaultError`：
/// `-25308`（`errSecInteractionNotAllowed`）与 `-25293`（`errSecAuthFailed`）精确识别为
/// `VaultError::Locked`，绝不当作钥匙串不可用静默降级 `MEMORY_ONLY`。
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn map_macos_keychain_error(op: &str, status: i32) -> VaultError {
    match status {
        ERR_SEC_INTERACTION_NOT_ALLOWED | ERR_SEC_AUTH_FAILED => VaultError::Locked,
        _ => VaultError::Unavailable(format!("{op}:{status}")),
    }
}

// ── macOS：Security.framework Keychain（ThisDeviceOnly） ──

#[cfg(target_os = "macos")]
mod macos_keychain {
    use super::{
        ERR_SEC_ITEM_NOT_FOUND, ERR_SEC_SUCCESS, VaultError, map_macos_keychain_error, secure_zero,
    };
    use core_foundation::base::{CFIndex, CFType, TCFType, kCFAllocatorDefault};
    use core_foundation::boolean::CFBoolean;
    use core_foundation::data::{
        CFData, CFDataAppendBytes, CFDataCreateMutable, CFDataGetBytePtr, CFDataRef,
    };
    use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
    use core_foundation::string::{CFString, CFStringRef};
    use std::ptr;

    type OSStatus = i32;

    #[link(name = "Security", kind = "framework")]
    unsafe extern "C" {
        static kSecClass: CFStringRef;
        static kSecClassGenericPassword: CFStringRef;
        static kSecAttrService: CFStringRef;
        static kSecAttrAccount: CFStringRef;
        static kSecAttrAccessible: CFStringRef;
        static kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly: CFStringRef;
        static kSecValueData: CFStringRef;
        static kSecReturnData: CFStringRef;
        static kSecMatchLimit: CFStringRef;
        static kSecMatchLimitOne: CFStringRef;
        fn SecItemAdd(
            attributes: CFDictionaryRef,
            result: *mut *const std::ffi::c_void,
        ) -> OSStatus;
        fn SecItemCopyMatching(
            query: CFDictionaryRef,
            result: *mut *const std::ffi::c_void,
        ) -> OSStatus;
        fn SecItemUpdate(query: CFDictionaryRef, attributes_to_update: CFDictionaryRef)
        -> OSStatus;
        fn SecItemDelete(query: CFDictionaryRef) -> OSStatus;
    }

    // SAFETY: 常量由 Security.framework 导出且生命周期为进程全程。
    fn constant(raw: CFStringRef) -> CFType {
        unsafe { CFString::wrap_under_get_rule(raw).into_CFType() }
    }

    fn text(value: &str) -> CFType {
        CFString::new(value).into_CFType()
    }

    fn data(value: &[u8]) -> CFData {
        // 可变数据：写入完成、CFRelease 之前由 wipe 就地擦除明文。
        // SAFETY: 默认分配器返回的对象按 Create Rule 由返回的 CFData 释放。
        unsafe {
            let raw = CFDataCreateMutable(kCFAllocatorDefault, value.len() as CFIndex);
            if !raw.is_null() {
                CFDataAppendBytes(raw, value.as_ptr(), value.len() as CFIndex);
            }
            CFData::wrap_under_create_rule(raw.cast_const())
        }
    }

    /// 在 CFData 释放（CFRelease）之前擦除其中的明文。
    /// 凭据缓冲均由 CoreFoundation 在堆上分配，擦除不改变长度。
    fn wipe(data: &CFData) {
        let len = data.len();
        if data.is_empty() {
            return;
        }
        // SAFETY: 缓冲在 CFData 存活期间有效；本函数只在其释放前调用。
        let ptr = unsafe { CFDataGetBytePtr(data.as_concrete_TypeRef()) }.cast_mut();
        if ptr.is_null() {
            return;
        }
        secure_zero(unsafe { std::slice::from_raw_parts_mut(ptr, len as usize) });
    }

    fn dictionary(pairs: Vec<(CFType, CFType)>) -> CFDictionary<CFType, CFType> {
        CFDictionary::from_CFType_pairs(&pairs)
    }

    fn service_name() -> String {
        const BASE: &str = "dev.ziedit.app.imagehost";
        if cfg!(debug_assertions) {
            format!("{BASE}-dev")
        } else {
            BASE.to_string()
        }
    }

    fn base_query(service: &str) -> CFDictionary<CFType, CFType> {
        dictionary(vec![
            (
                constant(unsafe { kSecClass }),
                constant(unsafe { kSecClassGenericPassword }),
            ),
            (constant(unsafe { kSecAttrService }), text(service)),
            (constant(unsafe { kSecAttrAccount }), text("s3-default")),
        ])
    }

    pub(super) fn read() -> Result<Option<Vec<u8>>, VaultError> {
        let query = dictionary(vec![
            (
                constant(unsafe { kSecClass }),
                constant(unsafe { kSecClassGenericPassword }),
            ),
            (constant(unsafe { kSecAttrService }), text(&service_name())),
            (constant(unsafe { kSecAttrAccount }), text("s3-default")),
            (
                constant(unsafe { kSecReturnData }),
                CFBoolean::true_value().into_CFType(),
            ),
            (
                constant(unsafe { kSecMatchLimit }),
                constant(unsafe { kSecMatchLimitOne }),
            ),
        ]);
        let mut result: *const std::ffi::c_void = ptr::null();
        // SAFETY: query 在调用期间有效；result 由 Security.framework 按 Create Rule 返回。
        let status = unsafe { SecItemCopyMatching(query.as_concrete_TypeRef(), &mut result) };
        if status == ERR_SEC_ITEM_NOT_FOUND {
            return Ok(None);
        }
        if status != ERR_SEC_SUCCESS {
            return Err(map_macos_keychain_error("keychain-read", status));
        }
        if result.is_null() {
            return Err(VaultError::Unavailable("keychain-read:null".into()));
        }
        // SAFETY: 成功时 result 是 CFData，按 Create Rule 包装后由 Drop 释放。
        let payload = unsafe { CFData::wrap_under_create_rule(result as CFDataRef) };
        let plaintext = payload.bytes().to_vec();
        wipe(&payload);
        Ok(Some(plaintext))
    }

    pub(super) fn write(plaintext: &[u8]) -> Result<(), VaultError> {
        let query = base_query(&service_name());
        let update_value = data(plaintext);
        let update = dictionary(vec![(
            constant(unsafe { kSecValueData }),
            update_value.as_CFType(),
        )]);
        // SAFETY: 两个字典在调用期间有效。
        let status =
            unsafe { SecItemUpdate(query.as_concrete_TypeRef(), update.as_concrete_TypeRef()) };
        wipe(&update_value);
        if status == ERR_SEC_SUCCESS {
            return Ok(());
        }
        if status != ERR_SEC_ITEM_NOT_FOUND {
            return Err(map_macos_keychain_error("keychain-update", status));
        }
        let add_value = data(plaintext);
        let add = dictionary(vec![
            (
                constant(unsafe { kSecClass }),
                constant(unsafe { kSecClassGenericPassword }),
            ),
            (constant(unsafe { kSecAttrService }), text(&service_name())),
            (constant(unsafe { kSecAttrAccount }), text("s3-default")),
            (
                constant(unsafe { kSecAttrAccessible }),
                constant(unsafe { kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly }),
            ),
            (constant(unsafe { kSecValueData }), add_value.as_CFType()),
        ]);
        // SAFETY: add 在调用期间有效；不需要返回句柄。
        let status = unsafe { SecItemAdd(add.as_concrete_TypeRef(), ptr::null_mut()) };
        wipe(&add_value);
        if status != ERR_SEC_SUCCESS {
            return Err(map_macos_keychain_error("keychain-add", status));
        }
        Ok(())
    }

    pub(super) fn delete() -> Result<(), VaultError> {
        let query = base_query(&service_name());
        // SAFETY: query 在调用期间有效。
        let status = unsafe { SecItemDelete(query.as_concrete_TypeRef()) };
        if status == ERR_SEC_SUCCESS || status == ERR_SEC_ITEM_NOT_FOUND {
            return Ok(());
        }
        Err(map_macos_keychain_error("keychain-delete", status))
    }
}

#[cfg(target_os = "macos")]
fn keychain_read() -> Result<Option<Vec<u8>>, VaultError> {
    macos_keychain::read()
}

#[cfg(target_os = "macos")]
fn keychain_write(plaintext: &[u8]) -> Result<(), VaultError> {
    macos_keychain::write(plaintext)
}

#[cfg(target_os = "macos")]
fn keychain_delete() -> Result<(), VaultError> {
    macos_keychain::delete()
}

// ── Linux Secret Service 加密原语（dh-ietf1024-sha256-aes128-cbc-pkcs7，零新依赖，全平台可单测） ──

#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
mod ss_crypto {
    use super::secure_zero;
    use sha2::{Digest, Sha256};
    use std::cmp::Ordering;

    pub(super) const DH_ALGORITHM: &str = "dh-ietf1024-sha256-aes128-cbc-pkcs7";

    /// RFC 2409 §6.2 Second Oakley Group (1024-bit MODP) 素数 p（大端 128 字节）。
    const DH_P_BE: [u8; 128] = [
        0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xC9, 0x0F, 0xDA, 0xA2, 0x21, 0x68, 0xC2,
        0x34, 0xC4, 0xC6, 0x62, 0x8B, 0x80, 0xDC, 0x1C, 0xD1, 0x29, 0x02, 0x4E, 0x08, 0x8A, 0x67,
        0xCC, 0x74, 0x02, 0x0B, 0xBE, 0xA6, 0x3B, 0x13, 0x9B, 0x22, 0x51, 0x4A, 0x08, 0x79, 0x8E,
        0x34, 0x04, 0xDD, 0xEF, 0x95, 0x19, 0xB3, 0xCD, 0x3A, 0x43, 0x1B, 0x30, 0x2B, 0x0A, 0x6D,
        0xF2, 0x5F, 0x14, 0x37, 0x4F, 0xE1, 0x35, 0x6D, 0x6D, 0x51, 0xC2, 0x45, 0xE4, 0x85, 0xB5,
        0x76, 0x62, 0x5E, 0x7E, 0xC6, 0xF4, 0x4C, 0x42, 0xE9, 0xA6, 0x37, 0xED, 0x6B, 0x0B, 0xFF,
        0x5C, 0xB6, 0xF4, 0x06, 0xB7, 0xED, 0xEE, 0x38, 0x6B, 0xFB, 0x5A, 0x89, 0x9F, 0xA5, 0xAE,
        0x9F, 0x24, 0x11, 0x7C, 0x4B, 0x1F, 0xE6, 0x49, 0x28, 0x66, 0x51, 0xEC, 0xE6, 0x53, 0x81,
        0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF,
    ];

    /// 1024-bit 无符号大整数（小端 16×u64 limbs）。
    #[derive(Clone, PartialEq, Eq)]
    pub(super) struct U1024([u64; 16]);

    impl U1024 {
        fn zero() -> Self {
            Self([0u64; 16])
        }

        fn one() -> Self {
            let mut limbs = [0u64; 16];
            limbs[0] = 1;
            Self(limbs)
        }

        fn from_u64(v: u64) -> Self {
            let mut limbs = [0u64; 16];
            limbs[0] = v;
            Self(limbs)
        }

        pub(super) fn from_be_bytes(bytes: &[u8]) -> Option<Self> {
            let mut start = 0usize;
            while start < bytes.len() && bytes[start] == 0 {
                start += 1;
            }
            let trimmed = &bytes[start..];
            if trimmed.len() > 128 {
                return None;
            }
            let mut padded = [0u8; 128];
            padded[128 - trimmed.len()..].copy_from_slice(trimmed);
            let mut limbs = [0u64; 16];
            for i in 0..16 {
                let offset = i * 8;
                limbs[15 - i] = u64::from_be_bytes([
                    padded[offset],
                    padded[offset + 1],
                    padded[offset + 2],
                    padded[offset + 3],
                    padded[offset + 4],
                    padded[offset + 5],
                    padded[offset + 6],
                    padded[offset + 7],
                ]);
            }
            secure_zero(&mut padded);
            Some(Self(limbs))
        }

        pub(super) fn to_be_bytes_128(&self) -> [u8; 128] {
            let mut out = [0u8; 128];
            for i in 0..16 {
                out[i * 8..(i + 1) * 8].copy_from_slice(&self.0[15 - i].to_be_bytes());
            }
            out
        }

        fn cmp_val(&self, other: &Self) -> Ordering {
            for i in (0..16).rev() {
                match self.0[i].cmp(&other.0[i]) {
                    Ordering::Equal => continue,
                    non_eq => return non_eq,
                }
            }
            Ordering::Equal
        }

        fn sub_assign_wrapping(&mut self, rhs: &Self) {
            let mut borrow = false;
            for i in 0..16 {
                let (d1, b1) = self.0[i].overflowing_sub(rhs.0[i]);
                let (d2, b2) = d1.overflowing_sub(u64::from(borrow));
                self.0[i] = d2;
                borrow = b1 || b2;
            }
        }

        fn shl1_with_bit(&mut self, bit: u64) -> u64 {
            let mut carry = bit & 1;
            for limb in &mut self.0 {
                let next_carry = *limb >> 63;
                *limb = (*limb << 1) | carry;
                carry = next_carry;
            }
            carry
        }

        fn bit_len(&self) -> usize {
            for i in (0..16).rev() {
                if self.0[i] != 0 {
                    return i * 64 + (64 - self.0[i].leading_zeros() as usize);
                }
            }
            0
        }

        fn bit(&self, idx: usize) -> bool {
            ((self.0[idx / 64] >> (idx % 64)) & 1) != 0
        }

        pub(super) fn wipe(&mut self) {
            for limb in &mut self.0 {
                // SAFETY: 指向本结构体有效元素，防止编译器优化清零。
                unsafe { std::ptr::write_volatile(limb, 0) };
            }
            std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
        }
    }

    fn dh_prime() -> U1024 {
        U1024::from_be_bytes(&DH_P_BE).expect("static 1024-bit prime")
    }

    fn dh_prime_minus_one() -> U1024 {
        let mut p = dh_prime();
        p.sub_assign_wrapping(&U1024::one());
        p
    }

    fn mul_mod(a: &U1024, b: &U1024, modulus: &U1024) -> U1024 {
        let mut prod = [0u64; 32];
        for i in 0..16 {
            let mut carry = 0u128;
            for j in 0..16 {
                let sum = (prod[i + j] as u128) + (a.0[i] as u128) * (b.0[j] as u128) + carry;
                prod[i + j] = sum as u64;
                carry = sum >> 64;
            }
            prod[i + 16] = carry as u64;
        }
        let mut rem = U1024::zero();
        for bit_idx in (0..2048).rev() {
            let bit = (prod[bit_idx / 64] >> (bit_idx % 64)) & 1;
            let overflow = rem.shl1_with_bit(bit);
            if overflow != 0 || rem.cmp_val(modulus) != Ordering::Less {
                rem.sub_assign_wrapping(modulus);
            }
        }
        for word in &mut prod {
            // SAFETY: 指向局部数组有效元素，擦除中间乘积。
            unsafe { std::ptr::write_volatile(word, 0) };
        }
        std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
        rem
    }

    pub(super) fn mod_pow(base: &U1024, exp: &U1024, modulus: &U1024) -> U1024 {
        let mut result = U1024::one();
        let mut cur = mul_mod(base, &U1024::one(), modulus);
        let bits = exp.bit_len();
        for idx in 0..bits {
            if exp.bit(idx) {
                result = mul_mod(&result, &cur, modulus);
            }
            cur = mul_mod(&cur, &cur, modulus);
        }
        cur.wipe();
        result
    }

    /// 由随机私钥字节生成合法 DH 私钥（钳制到 `[2, p-2]`）及对应公钥 `g^priv mod p`。
    pub(super) fn dh_keypair_from_seed(seed: &[u8; 128]) -> (U1024, Vec<u8>) {
        let p = dh_prime();
        let mut priv_bytes = *seed;
        // 清最高位确保私钥严格小于 p（p 的最高 64 位全 1），并置最低位非零、避开 0/1。
        priv_bytes[0] &= 0x7f;
        priv_bytes[127] |= 0x02;
        let priv_key = U1024::from_be_bytes(&priv_bytes).expect("128-byte private key");
        secure_zero(&mut priv_bytes);
        let pub_key = mod_pow(&U1024::from_u64(2), &priv_key, &p);
        // 公钥按 128 字节左补零发送：g^priv mod p 的最高字节为 0 时约 1/256 的会话公钥只有 127 字节，
        // gnome-keyring 会回 InvalidArgs（"Client public key size is invalid"），被误当成"不支持算法"降级为明文会话
        (priv_key, pub_key.to_be_bytes_128().to_vec())
    }

    /// 按 freedesktop Secret Service 规范从 `(client_priv, server_pub_be)` 派生 16 字节 AES-128 密钥：
    /// `shared = server_pub ^ client_priv mod p`（大端固定左补零至 128 字节），再经 `HKDF-SHA256(salt=NULL, info="")` 取前 16 字节。
    pub(super) fn dh_derive_aes_key(
        client_priv: &U1024,
        server_pub_be: &[u8],
    ) -> Result<[u8; 16], &'static str> {
        let p = dh_prime();
        let p_minus_one = dh_prime_minus_one();
        let server_pub = U1024::from_be_bytes(server_pub_be).ok_or("invalid-server-pubkey")?;
        // 拒绝平凡小群值：必须满足 1 < server_pub < p - 1
        if server_pub.cmp_val(&U1024::one()) != Ordering::Greater
            || server_pub.cmp_val(&p_minus_one) != Ordering::Less
        {
            return Err("degenerate-server-pubkey");
        }
        let mut shared = mod_pow(&server_pub, client_priv, &p);
        let mut shared_be = shared.to_be_bytes_128();
        shared.wipe();
        let key = hkdf_sha256_16(&shared_be);
        secure_zero(&mut shared_be);
        Ok(key)
    }

    pub(super) fn hmac_sha256(key: &[u8], msg: &[u8]) -> [u8; 32] {
        let mut key_block = [0u8; 64];
        if key.len() > 64 {
            let hashed = Sha256::digest(key);
            key_block[..32].copy_from_slice(&hashed);
        } else {
            key_block[..key.len()].copy_from_slice(key);
        }
        let mut ipad = [0x36u8; 64];
        let mut opad = [0x5cu8; 64];
        for ((ip, op), &k) in ipad.iter_mut().zip(opad.iter_mut()).zip(key_block.iter()) {
            *ip ^= k;
            *op ^= k;
        }
        let mut inner = Sha256::new();
        inner.update(ipad);
        inner.update(msg);
        let mut inner_hash: [u8; 32] = inner.finalize().into();

        let mut outer = Sha256::new();
        outer.update(opad);
        outer.update(inner_hash);
        let out: [u8; 32] = outer.finalize().into();

        secure_zero(&mut key_block);
        secure_zero(&mut ipad);
        secure_zero(&mut opad);
        secure_zero(&mut inner_hash);
        out
    }

    /// RFC 5869 HKDF-SHA256（Secret Service 规范：无 salt 视为 32 字节全 0，info 为空，输出 16 字节）。
    pub(super) fn hkdf_sha256_16(ikm: &[u8]) -> [u8; 16] {
        let mut prk = hmac_sha256(&[0u8; 32], ikm);
        let mut t1 = hmac_sha256(&prk, &[0x01]);
        let mut out = [0u8; 16];
        out.copy_from_slice(&t1[..16]);
        secure_zero(&mut prk);
        secure_zero(&mut t1);
        out
    }

    // ── AES-128-CBC + PKCS#7（FIPS 197 标准实现） ──

    const SBOX: [u8; 256] = [
        0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab,
        0x76, 0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4,
        0x72, 0xc0, 0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71,
        0xd8, 0x31, 0x15, 0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2,
        0xeb, 0x27, 0xb2, 0x75, 0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6,
        0xb3, 0x29, 0xe3, 0x2f, 0x84, 0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb,
        0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf, 0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45,
        0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8, 0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5,
        0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2, 0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44,
        0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73, 0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a,
        0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb, 0xe0, 0x32, 0x3a, 0x0a, 0x49,
        0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79, 0xe7, 0xc8, 0x37, 0x6d,
        0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08, 0xba, 0x78, 0x25,
        0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a, 0x70, 0x3e,
        0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e, 0xe1,
        0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
        0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb,
        0x16,
    ];

    const fn build_inv_sbox() -> [u8; 256] {
        let mut inv = [0u8; 256];
        let mut i = 0usize;
        while i < 256 {
            inv[SBOX[i] as usize] = i as u8;
            i += 1;
        }
        inv
    }

    const INV_SBOX: [u8; 256] = build_inv_sbox();
    const RCON: [u8; 10] = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36];

    fn gf_mul(mut a: u8, mut b: u8) -> u8 {
        let mut res = 0u8;
        for _ in 0..8 {
            if (b & 1) != 0 {
                res ^= a;
            }
            let hi = a & 0x80;
            a <<= 1;
            if hi != 0 {
                a ^= 0x1b;
            }
            b >>= 1;
        }
        res
    }

    fn key_expansion(key: &[u8; 16]) -> [u8; 176] {
        let mut rk = [0u8; 176];
        rk[..16].copy_from_slice(key);
        for (round, &rcon) in RCON.iter().enumerate() {
            let base = (round + 1) * 16;
            let t = [
                SBOX[rk[base - 3] as usize] ^ rcon,
                SBOX[rk[base - 2] as usize],
                SBOX[rk[base - 1] as usize],
                SBOX[rk[base - 4] as usize],
            ];
            for j in 0..4 {
                rk[base + j] = rk[base - 16 + j] ^ t[j];
            }
            for w in 1..4 {
                for j in 0..4 {
                    let idx = base + w * 4 + j;
                    rk[idx] = rk[idx - 16] ^ rk[idx - 4];
                }
            }
        }
        rk
    }

    fn add_round_key(state: &mut [u8; 16], rk: &[u8]) {
        for (s, &k) in state.iter_mut().zip(rk.iter()) {
            *s ^= k;
        }
    }

    fn shift_rows(s: &mut [u8; 16]) {
        let t1 = s[1];
        s[1] = s[5];
        s[5] = s[9];
        s[9] = s[13];
        s[13] = t1;
        s.swap(2, 10);
        s.swap(6, 14);
        let t3 = s[15];
        s[15] = s[11];
        s[11] = s[7];
        s[7] = s[3];
        s[3] = t3;
    }

    fn inv_shift_rows(s: &mut [u8; 16]) {
        let t1 = s[13];
        s[13] = s[9];
        s[9] = s[5];
        s[5] = s[1];
        s[1] = t1;
        s.swap(2, 10);
        s.swap(6, 14);
        let t3 = s[3];
        s[3] = s[7];
        s[7] = s[11];
        s[11] = s[15];
        s[15] = t3;
    }

    fn mix_columns(s: &mut [u8; 16]) {
        for c in 0..4 {
            let i = c * 4;
            let (a0, a1, a2, a3) = (s[i], s[i + 1], s[i + 2], s[i + 3]);
            s[i] = gf_mul(a0, 2) ^ gf_mul(a1, 3) ^ a2 ^ a3;
            s[i + 1] = a0 ^ gf_mul(a1, 2) ^ gf_mul(a2, 3) ^ a3;
            s[i + 2] = a0 ^ a1 ^ gf_mul(a2, 2) ^ gf_mul(a3, 3);
            s[i + 3] = gf_mul(a0, 3) ^ a1 ^ a2 ^ gf_mul(a3, 2);
        }
    }

    fn inv_mix_columns(s: &mut [u8; 16]) {
        for c in 0..4 {
            let i = c * 4;
            let (a0, a1, a2, a3) = (s[i], s[i + 1], s[i + 2], s[i + 3]);
            s[i] = gf_mul(a0, 0x0e) ^ gf_mul(a1, 0x0b) ^ gf_mul(a2, 0x0d) ^ gf_mul(a3, 0x09);
            s[i + 1] = gf_mul(a0, 0x09) ^ gf_mul(a1, 0x0e) ^ gf_mul(a2, 0x0b) ^ gf_mul(a3, 0x0d);
            s[i + 2] = gf_mul(a0, 0x0d) ^ gf_mul(a1, 0x09) ^ gf_mul(a2, 0x0e) ^ gf_mul(a3, 0x0b);
            s[i + 3] = gf_mul(a0, 0x0b) ^ gf_mul(a1, 0x0d) ^ gf_mul(a2, 0x09) ^ gf_mul(a3, 0x0e);
        }
    }

    pub(super) fn aes128_encrypt_block(rk: &[u8; 176], block: &mut [u8; 16]) {
        add_round_key(block, &rk[0..16]);
        for round in 1..10 {
            for b in block.iter_mut() {
                *b = SBOX[*b as usize];
            }
            shift_rows(block);
            mix_columns(block);
            add_round_key(block, &rk[round * 16..(round + 1) * 16]);
        }
        for b in block.iter_mut() {
            *b = SBOX[*b as usize];
        }
        shift_rows(block);
        add_round_key(block, &rk[160..176]);
    }

    pub(super) fn aes128_decrypt_block(rk: &[u8; 176], block: &mut [u8; 16]) {
        add_round_key(block, &rk[160..176]);
        for round in (1..10).rev() {
            inv_shift_rows(block);
            for b in block.iter_mut() {
                *b = INV_SBOX[*b as usize];
            }
            add_round_key(block, &rk[round * 16..(round + 1) * 16]);
            inv_mix_columns(block);
        }
        inv_shift_rows(block);
        for b in block.iter_mut() {
            *b = INV_SBOX[*b as usize];
        }
        add_round_key(block, &rk[0..16]);
    }

    pub(super) fn aes128_cbc_encrypt_pkcs7(
        key: &[u8; 16],
        iv: &[u8; 16],
        plaintext: &[u8],
    ) -> Vec<u8> {
        let mut rk = key_expansion(key);
        let pad_len = 16 - (plaintext.len() % 16);
        let mut out = Vec::with_capacity(plaintext.len() + pad_len);
        let mut prev = *iv;
        let full_blocks = plaintext.len() / 16;
        for chunk in plaintext.as_chunks::<16>().0 {
            let mut block = [0u8; 16];
            for ((dst, &p), &pr) in block.iter_mut().zip(chunk.iter()).zip(prev.iter()) {
                *dst = p ^ pr;
            }
            aes128_encrypt_block(&rk, &mut block);
            out.extend_from_slice(&block);
            prev = block;
        }
        let mut tail = [pad_len as u8; 16];
        let rem = &plaintext[full_blocks * 16..];
        tail[..rem.len()].copy_from_slice(rem);
        for (t, &pr) in tail.iter_mut().zip(prev.iter()) {
            *t ^= pr;
        }
        aes128_encrypt_block(&rk, &mut tail);
        out.extend_from_slice(&tail);
        secure_zero(&mut rk);
        secure_zero(&mut prev);
        secure_zero(&mut tail);
        out
    }

    pub(super) fn aes128_cbc_decrypt_pkcs7(
        key: &[u8; 16],
        iv: &[u8; 16],
        ciphertext: &[u8],
    ) -> Result<Vec<u8>, &'static str> {
        if ciphertext.is_empty() || !ciphertext.len().is_multiple_of(16) {
            return Err("invalid-ciphertext-len");
        }
        let mut rk = key_expansion(key);
        let mut out = Vec::with_capacity(ciphertext.len());
        let mut prev = *iv;
        for chunk in ciphertext.as_chunks::<16>().0 {
            let mut block = [0u8; 16];
            block.copy_from_slice(chunk);
            let next_prev = block;
            aes128_decrypt_block(&rk, &mut block);
            for (b, &pr) in block.iter_mut().zip(prev.iter()) {
                *b ^= pr;
            }
            out.extend_from_slice(&block);
            prev = next_prev;
        }
        secure_zero(&mut rk);
        let pad = *out.last().unwrap_or(&0) as usize;
        if pad == 0 || pad > 16 || pad > out.len() {
            secure_zero(&mut out);
            return Err("invalid-pkcs7-padding");
        }
        let mut diff = 0u8;
        for &byte in &out[out.len() - pad..] {
            diff |= byte ^ (pad as u8);
        }
        if diff != 0 {
            secure_zero(&mut out);
            return Err("invalid-pkcs7-padding");
        }
        out.truncate(out.len() - pad);
        Ok(out)
    }

    #[cfg(target_os = "linux")]
    pub(super) fn fill_os_random(buf: &mut [u8]) -> std::io::Result<()> {
        use std::io::Read;
        let mut file = std::fs::File::open("/dev/urandom")?;
        file.read_exact(buf)
    }
}

// ── Linux：Secret Service（org.freedesktop.secrets） ──

#[cfg(target_os = "linux")]
mod linux_secrets {
    use super::ss_crypto;
    use super::{ErrorClass, VaultError, classify_dbus_error, secure_zero};
    use std::collections::HashMap;
    use zbus::blocking::Connection;
    use zbus::zvariant::{OwnedObjectPath, OwnedValue, Type, Value};

    pub(super) const APP: &str = "dev.ziedit.app";
    const APP_DEV: &str = "dev.ziedit.app-dev";
    pub(super) const SLOT: &str = "s3-default";
    const LABEL: &str = "ZiEdit S3 Image Host";

    /// D-Bus Secret 结构：(session object path, parameters, value, content type)
    #[derive(serde::Serialize, serde::Deserialize, Type)]
    #[zvariant(signature = "(oayays)")]
    pub(super) struct Secret {
        pub session: OwnedObjectPath,
        pub parameters: Vec<u8>,
        pub value: Vec<u8>,
        pub content_type: String,
    }

    impl Drop for Secret {
        fn drop(&mut self) {
            secure_zero(&mut self.parameters);
            secure_zero(&mut self.value);
        }
    }

    #[zbus::proxy(
        interface = "org.freedesktop.Secret.Service",
        default_service = "org.freedesktop.secrets",
        default_path = "/org/freedesktop/secrets"
    )]
    trait Service {
        fn open_session(
            &self,
            algorithm: &str,
            input: &Value<'_>,
        ) -> zbus::Result<(OwnedValue, OwnedObjectPath)>;
        fn search_items(
            &self,
            attributes: HashMap<String, String>,
        ) -> zbus::Result<(Vec<OwnedObjectPath>, Vec<OwnedObjectPath>)>;
        fn unlock(
            &self,
            objects: Vec<OwnedObjectPath>,
        ) -> zbus::Result<(Vec<OwnedObjectPath>, OwnedObjectPath)>;
        fn read_alias(&self, name: &str) -> zbus::Result<OwnedObjectPath>;
    }

    #[zbus::proxy(
        interface = "org.freedesktop.Secret.Collection",
        default_service = "org.freedesktop.secrets"
    )]
    trait Collection {
        fn create_item(
            &self,
            properties: HashMap<String, OwnedValue>,
            secret: Secret,
            replace: bool,
        ) -> zbus::Result<(OwnedObjectPath, OwnedObjectPath)>;
    }

    #[zbus::proxy(
        interface = "org.freedesktop.Secret.Item",
        default_service = "org.freedesktop.secrets"
    )]
    trait Item {
        fn get_secret(&self, session: &OwnedObjectPath) -> zbus::Result<Secret>;
        fn delete(&self) -> zbus::Result<OwnedObjectPath>;
    }

    /// 属性 `app`：调试构建带 `-dev` 后缀，与正式版的凭据条目隔开——两种构建装在同一台机器上时互不读写。
    fn app_attr() -> &'static str {
        if cfg!(debug_assertions) { APP_DEV } else { APP }
    }

    fn attributes() -> HashMap<String, String> {
        HashMap::from([
            ("app".to_string(), app_attr().to_string()),
            ("slot".to_string(), SLOT.to_string()),
        ])
    }

    fn is_prompt(path: &OwnedObjectPath) -> bool {
        path.as_str() != "/"
    }

    fn connect() -> Result<Connection, VaultError> {
        Connection::session().map_err(|e| VaultError::Unavailable(e.to_string()))
    }

    #[zbus::proxy(
        interface = "org.freedesktop.Secret.Session",
        default_service = "org.freedesktop.secrets"
    )]
    trait Session {
        fn close(&self) -> zbus::Result<()>;
    }

    enum SessionCipher {
        DhAes128Cbc([u8; 16]),
        Plain,
    }

    /// 已打开的会话：优先协商 `dh-ietf1024-sha256-aes128-cbc-pkcs7` 端到端加密通道，
    /// 仅当极简守护进程明确不支持该算法时才降级为 `plain` 并记诊断日志；离开作用域即擦除会话密钥并 `Close()`。
    struct SessionGuard<'a> {
        proxy: SessionProxyBlocking<'a>,
        path: OwnedObjectPath,
        cipher: SessionCipher,
    }

    fn is_unsupported_algorithm_error(error: &zbus::Error) -> bool {
        match error {
            // 只有守护进程明确说"不支持"才算不支持；InvalidArgs 说明是我们发出去的参数有问题，必须如实报错
            zbus::Error::MethodError(name, _, _) => {
                matches!(name.as_str(), "org.freedesktop.DBus.Error.NotSupported")
            }
            zbus::Error::FDO(fdo) => matches!(&**fdo, zbus::fdo::Error::NotSupported(_)),
            _ => false,
        }
    }

    impl<'a> SessionGuard<'a> {
        fn open(
            conn: &'a Connection,
            service: &ServiceProxyBlocking<'_>,
        ) -> Result<Self, VaultError> {
            let mut seed = [0u8; 128];
            let dh_attempt = if ss_crypto::fill_os_random(&mut seed).is_ok() {
                let (mut client_priv, client_pub) = ss_crypto::dh_keypair_from_seed(&seed);
                secure_zero(&mut seed);
                let input = Value::from(client_pub);
                let res = service.open_session(ss_crypto::DH_ALGORITHM, &input);
                match res {
                    Ok((output, path)) => {
                        let server_pub = Vec::<u8>::try_from(output).map_err(|e| {
                            VaultError::Backend(format!("secret-service-dh-output:{e}"))
                        });
                        let derived = server_pub.and_then(|pub_bytes| {
                            ss_crypto::dh_derive_aes_key(&client_priv, &pub_bytes)
                                .map_err(|e| VaultError::Backend(format!("secret-service-dh:{e}")))
                        });
                        client_priv.wipe();
                        match derived {
                            Ok(aes_key) => Some(Ok((path, SessionCipher::DhAes128Cbc(aes_key)))),
                            Err(err) => {
                                // 关闭半开启的 DH 会话对象
                                if let Ok(proxy) = SessionProxyBlocking::builder(conn)
                                    .path(path)
                                    .and_then(|b| b.build())
                                {
                                    let _ = proxy.close();
                                }
                                Some(Err(err))
                            }
                        }
                    }
                    Err(err) if is_unsupported_algorithm_error(&err) => {
                        client_priv.wipe();
                        log::warn!(
                            "[ZiEdit] Linux Secret Service 不支持 {}，降级为 plain 会话：{err}",
                            ss_crypto::DH_ALGORITHM
                        );
                        None
                    }
                    Err(err) => {
                        client_priv.wipe();
                        Some(Err(call_error(err)))
                    }
                }
            } else {
                secure_zero(&mut seed);
                log::warn!("[ZiEdit] 读取 /dev/urandom 失败，Secret Service 降级为 plain 会话");
                None
            };

            let (path, cipher) = match dh_attempt {
                Some(result) => result?,
                None => {
                    let input = Value::from("");
                    let (_, path) = service.open_session("plain", &input).map_err(call_error)?;
                    (path, SessionCipher::Plain)
                }
            };

            let proxy = SessionProxyBlocking::builder(conn)
                .path(path.clone())
                .map_err(call_error)?
                .build()
                .map_err(call_error)?;
            Ok(Self {
                proxy,
                path,
                cipher,
            })
        }

        fn path(&self) -> &OwnedObjectPath {
            &self.path
        }

        fn seal_secret(&self, plaintext: &[u8]) -> Result<Secret, VaultError> {
            match &self.cipher {
                SessionCipher::DhAes128Cbc(key) => {
                    let mut iv = [0u8; 16];
                    ss_crypto::fill_os_random(&mut iv)
                        .map_err(|e| VaultError::Io(format!("secret-service-iv:{e}")))?;
                    let ciphertext = ss_crypto::aes128_cbc_encrypt_pkcs7(key, &iv, plaintext);
                    Ok(Secret {
                        session: self.path.clone(),
                        parameters: iv.to_vec(),
                        value: ciphertext,
                        content_type: "application/json".to_string(),
                    })
                }
                SessionCipher::Plain => Ok(Secret {
                    session: self.path.clone(),
                    parameters: Vec::new(),
                    value: plaintext.to_vec(),
                    content_type: "application/json".to_string(),
                }),
            }
        }

        fn unseal_secret(&self, mut secret: Secret) -> Result<Vec<u8>, VaultError> {
            match &self.cipher {
                SessionCipher::DhAes128Cbc(key) => {
                    let iv: [u8; 16] = secret
                        .parameters
                        .as_slice()
                        .try_into()
                        .map_err(|_| VaultError::Backend("secret-service-invalid-iv".into()))?;
                    ss_crypto::aes128_cbc_decrypt_pkcs7(key, &iv, &secret.value)
                        .map_err(|e| VaultError::Backend(format!("secret-service-decrypt:{e}")))
                }
                SessionCipher::Plain => Ok(std::mem::take(&mut secret.value)),
            }
        }
    }

    impl Drop for SessionGuard<'_> {
        fn drop(&mut self) {
            if let SessionCipher::DhAes128Cbc(key) = &mut self.cipher {
                secure_zero(key);
            }
            let _ = self.proxy.close();
        }
    }

    /// 一次调用失败的归类：锁定 / 服务够不着 / 其它，错误名的判决见模块级的 `classify_dbus_error`。
    fn call_error(error: zbus::Error) -> VaultError {
        use zbus::Error;
        let class = match &error {
            Error::MethodError(name, _, _) => classify_dbus_error(Some(name)),
            // 连接层面的失败：会话总线连不上、套接字读写出错、握手或地址解析失败
            Error::InputOutput(_)
            | Error::Address(_)
            | Error::Handshake(_)
            | Error::InvalidReply => ErrorClass::Unreachable,
            Error::FDO(fdo) => match &**fdo {
                zbus::fdo::Error::ServiceUnknown(_)
                | zbus::fdo::Error::NameHasNoOwner(_)
                | zbus::fdo::Error::NoReply(_)
                | zbus::fdo::Error::Timeout(_)
                | zbus::fdo::Error::Disconnected(_)
                | zbus::fdo::Error::IOError(_) => ErrorClass::Unreachable,
                _ => ErrorClass::Other,
            },
            _ => ErrorClass::Other,
        };
        match class {
            ErrorClass::Locked => VaultError::Locked,
            ErrorClass::Unreachable => VaultError::Unavailable(error.to_string()),
            ErrorClass::Other => VaultError::Backend(error.to_string()),
        }
    }

    /// 按属性搜到的条目：能直接读的、根本没有条目、或者在锁定的集合里。
    enum Found {
        Readable(Vec<OwnedObjectPath>),
        Missing,
        Locked,
    }

    /// 返回可读条目的候选路径（不需要交互就能解锁的优先 unlocked）。
    fn item_paths(service: &ServiceProxyBlocking<'_>) -> Result<Found, VaultError> {
        let (unlocked, locked) = service.search_items(attributes()).map_err(call_error)?;
        if !unlocked.is_empty() {
            return Ok(Found::Readable(unlocked));
        }
        if locked.is_empty() {
            return Ok(Found::Missing);
        }
        let (mut opened, _prompt) = service.unlock(locked).map_err(call_error)?;
        opened.retain(|path| !path.as_str().is_empty());
        // 服务端可能一次只解锁一部分：能读的条目先用来读，还要交互的那部分不阻塞
        if !opened.is_empty() {
            return Ok(Found::Readable(opened));
        }
        // 解锁要用户在钥匙串界面输入口令：报「锁定」，不是「没有凭据」
        Ok(Found::Locked)
    }

    pub(super) fn read() -> Result<Option<Vec<u8>>, VaultError> {
        let conn = connect()?;
        let service = ServiceProxyBlocking::new(&conn).map_err(call_error)?;
        let session = SessionGuard::open(&conn, &service)?;
        let Some(path) = (match item_paths(&service)? {
            Found::Readable(paths) => paths.into_iter().next(),
            Found::Missing => None,
            Found::Locked => return Err(VaultError::Locked),
        }) else {
            return Ok(None);
        };
        let item = ItemProxyBlocking::builder(&conn)
            .path(path)
            .map_err(call_error)?
            .build()
            .map_err(call_error)?;
        let secret = item.get_secret(session.path()).map_err(call_error)?;
        let plaintext = session.unseal_secret(secret)?;
        Ok(Some(plaintext))
    }

    pub(super) fn write(plaintext: &[u8]) -> Result<(), VaultError> {
        let conn = connect()?;
        let service = ServiceProxyBlocking::new(&conn).map_err(call_error)?;
        let session = SessionGuard::open(&conn, &service)?;
        let collection_path = service.read_alias("default").map_err(call_error)?;
        if collection_path.as_str() == "/" {
            // 默认钥匙环不存在（从没登录过桌面会话，或被用户删了）：服务在，却没有可写的钥匙环。
            // 这与「没有可用钥匙串」同义，按不可用处理，由调用方降级到内存。
            return Err(VaultError::Unavailable("no-default-collection".into()));
        }
        let collection = CollectionProxyBlocking::builder(&conn)
            .path(collection_path)
            .map_err(call_error)?
            .build()
            .map_err(call_error)?;
        let mut properties: HashMap<String, OwnedValue> = HashMap::new();
        properties.insert(
            "org.freedesktop.Secret.Item.Label".to_string(),
            OwnedValue::try_from(Value::from(LABEL))
                .map_err(|e| VaultError::Store(e.to_string()))?,
        );
        properties.insert(
            "org.freedesktop.Secret.Item.Attributes".to_string(),
            OwnedValue::try_from(Value::from(attributes()))
                .map_err(|e| VaultError::Store(e.to_string()))?,
        );
        let secret = session.seal_secret(plaintext)?;
        // 锁定的集合不收新条目：服务端要么回一个提示对象，要么直接报 IsLocked
        let (_, prompt) = collection
            .create_item(properties, secret, true)
            .map_err(call_error)?;
        if is_prompt(&prompt) {
            return Err(VaultError::Locked);
        }
        Ok(())
    }

    pub(super) fn delete() -> Result<(), VaultError> {
        let conn = connect()?;
        let service = ServiceProxyBlocking::new(&conn).map_err(call_error)?;
        let search = |service: &ServiceProxyBlocking<'_>| {
            service.search_items(attributes()).map_err(call_error)
        };
        let (unlocked, locked) = search(&service)?;
        let mut failure: Option<VaultError> = None;
        for path in unlocked.into_iter().chain(locked) {
            let item = ItemProxyBlocking::builder(&conn)
                .path(path)
                .map_err(call_error)?
                .build()
                .map_err(call_error)?;
            // 删除返回提示对象路径："/" = 已即时删除；非 "/" = 需要交互（集合锁定），条目仍在钥匙环。
            match item.delete() {
                Ok(prompt) if is_prompt(&prompt) => {
                    failure = Some(VaultError::Locked);
                }
                Err(e) => failure = Some(call_error(e)),
                Ok(_) => {}
            }
        }
        // 复核：全部尝试之后仍有匹配条目留在钥匙环即报错——否则 clear 会在凭据仍可被读回时
        // 报告成功。单条删除报错但条目确已不在（并发清理）视为已清理，clear 保持幂等。
        let (unlocked, locked) = search(&service)?;
        if !unlocked.is_empty() || !locked.is_empty() {
            return Err(failure.unwrap_or_else(|| VaultError::Backend("items-remain".into())));
        }
        Ok(())
    }
}

#[cfg(target_os = "linux")]
fn secret_service_read() -> Result<Option<Vec<u8>>, VaultError> {
    linux_secrets::read()
}

#[cfg(target_os = "linux")]
fn secret_service_write(plaintext: &[u8]) -> Result<(), VaultError> {
    linux_secrets::write(plaintext)
}

#[cfg(target_os = "linux")]
fn secret_service_delete() -> Result<(), VaultError> {
    linux_secrets::delete()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_record(fingerprint: &str) -> VaultRecord {
        VaultRecord {
            version: 1,
            access_key_id: SecretString::new("AKIDEXAMPLE0001"),
            secret_access_key: SecretString::new("wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY"),
            target_fingerprint: fingerprint.to_string(),
            saved_at_unix: 1_800_000_000,
        }
    }

    #[test]
    fn secure_zero_clears_every_byte() {
        let mut buf = b"super-secret-value".to_vec();
        secure_zero(&mut buf);
        assert!(buf.iter().all(|b| *b == 0));
    }

    #[test]
    fn debug_output_never_contains_plaintext() {
        let record = sample_record("fp");
        let rendered = format!("{record:?}");
        assert!(rendered.contains("[REDACTED]"));
        assert!(!rendered.contains("AKIDEXAMPLE0001"));
        assert!(!rendered.contains("wJalrXUtnFEMI"));
        let secret = SecretString::new("plain-secret");
        assert_eq!(format!("{secret:?}"), "[REDACTED]");
    }

    #[test]
    fn fingerprint_normalizes_scheme_host_and_default_port() {
        assert_eq!(
            target_fingerprint("https://Host:443/", "us-east-1", "bucket", "path"),
            target_fingerprint("https://host", "us-east-1", "bucket", "path")
        );
        assert_eq!(
            target_fingerprint("https://host", "us-east-1", "bucket", "path"),
            target_fingerprint("  HTTPS://HOST:443  ", " us-east-1 ", "bucket", "path")
        );
        assert_ne!(
            target_fingerprint("https://host", "us-east-1", "bucket", "path"),
            target_fingerprint("https://host", "us-east-1", "other", "path")
        );
        assert_ne!(
            target_fingerprint("https://host", "us-east-1", "bucket", "path"),
            target_fingerprint("https://host", "eu-west-1", "bucket", "path")
        );
        assert_ne!(
            target_fingerprint("https://host", "us-east-1", "bucket", "path"),
            target_fingerprint("https://host", "us-east-1", "bucket", "virtual-host")
        );
        assert_ne!(
            target_fingerprint("https://host", "us-east-1", "bucket", "path"),
            target_fingerprint("https://host:8443", "us-east-1", "bucket", "path")
        );
    }

    #[test]
    fn forced_memory_backend_reports_memory_only_and_writes_nothing() {
        let dir = std::env::temp_dir().join(format!(
            "ziedit-vault-memory-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let path = dir.join("vault").join("s3.bin");
        let vault = Vault::memory_only(path.clone());
        let record = sample_record("target-fingerprint");
        vault.save(&record).unwrap();
        let status = vault.status("target-fingerprint");
        assert!(status.configured);
        assert_eq!(status.storage_mode, VaultStorageMode::MemoryOnly);
        assert!(status.target_matched);
        assert_eq!(status.masked_access_key.as_deref(), Some("AKID…0001"));
        assert!(!path.exists(), "memory backend must not touch disk");
        vault.clear().unwrap();
        assert!(vault.load().unwrap().is_none());
    }

    #[test]
    fn status_serializes_camel_case_with_kebab_storage_mode() {
        let status = S3CredentialStatus {
            configured: true,
            storage_mode: VaultStorageMode::MemoryOnly,
            masked_access_key: Some("AKID…0001".to_string()),
            target_matched: false,
            corrupted: true,
            locked: false,
        };
        let json = serde_json::to_value(&status).unwrap();
        assert_eq!(json["configured"], true);
        assert_eq!(json["storageMode"], "memory-only");
        assert_eq!(json["maskedAccessKey"], "AKID…0001");
        assert_eq!(json["targetMatched"], false);
        assert_eq!(json["corrupted"], true);
        for mode in [
            (VaultStorageMode::OsDpapi, "os-dpapi"),
            (VaultStorageMode::OsKeychain, "os-keychain"),
            (VaultStorageMode::OsSecretService, "os-secret-service"),
            (VaultStorageMode::None, "none"),
        ] {
            assert_eq!(serde_json::to_value(mode.0).unwrap(), mode.1);
        }
    }

    /// 钥匙串锁定时状态报「锁定」：既不是未配置，也不是损坏。
    #[test]
    fn locked_keyring_is_reported_as_locked_not_corrupted() {
        let status = status_from_load(
            Err(VaultError::Locked),
            VaultStorageMode::OsSecretService,
            "fp",
        );
        assert!(status.locked);
        assert!(!status.corrupted);
        assert!(!status.configured);
        assert_eq!(status.storage_mode, VaultStorageMode::OsSecretService);
        assert_eq!(serde_json::to_value(&status).unwrap()["locked"], true);
        // 没有凭据、读失败、有凭据三种情况都不带「锁定」
        for loaded in [
            Ok(None),
            Err(VaultError::Corrupted),
            Ok(Some(sample_record("fp"))),
        ] {
            assert!(!status_from_load(loaded, VaultStorageMode::OsSecretService, "fp").locked);
        }
    }

    /// 清除凭据的收尾：只有「调用前已降级到 memory-only 且服务连不上」时，删除失败才算已经清干净。
    #[test]
    fn clear_tolerates_an_unreachable_service_only_after_memory_only_downgrade() {
        assert!(matches!(clear_verdict(Ok(()), false), Ok(())));
        assert!(matches!(
            clear_verdict(Err(VaultError::Unavailable("no bus".into())), true),
            Ok(())
        ));
        // 没降级过就说连不上：钥匙串里可能还留着条目，不能报成功
        assert!(matches!(
            clear_verdict(Err(VaultError::Unavailable("no bus".into())), false),
            Err(VaultError::Unavailable(_))
        ));
        // 锁定的钥匙串删不掉，条目仍在：任何情况都不算清干净
        for was_memory_only in [true, false] {
            assert!(matches!(
                clear_verdict(Err(VaultError::Locked), was_memory_only),
                Err(VaultError::Locked)
            ));
        }
    }

    /// D-Bus 错误名归类：只有「服务够不着」才允许降级；锁定与其它失败都不能被当成可降级。
    #[test]
    fn dbus_failures_split_into_locked_unreachable_and_other() {
        assert_eq!(
            classify_dbus_error(Some("org.freedesktop.Secret.Error.IsLocked")),
            ErrorClass::Locked
        );
        for name in [
            "org.freedesktop.DBus.Error.ServiceUnknown",
            "org.freedesktop.DBus.Error.NameHasNoOwner",
            "org.freedesktop.DBus.Error.NoReply",
            "org.freedesktop.DBus.Error.Timeout",
            "org.freedesktop.DBus.Error.Spawn.Failed",
        ] {
            assert_eq!(
                classify_dbus_error(Some(name)),
                ErrorClass::Unreachable,
                "{name}"
            );
        }
        assert_eq!(classify_dbus_error(None), ErrorClass::Unreachable);
        for name in [
            "org.freedesktop.Secret.Error.NoSuchObject",
            "org.freedesktop.DBus.Error.AccessDenied",
            "org.freedesktop.DBus.Error.UnknownObject",
        ] {
            assert_eq!(classify_dbus_error(Some(name)), ErrorClass::Other, "{name}");
        }
    }

    /// 服务够得着时清除失败一律不报成功：残留条目不因「调用前是 memory-only」而被放行。
    #[test]
    fn clear_never_reports_success_for_reachable_service_failures() {
        for was_memory_only in [true, false] {
            assert!(matches!(
                clear_verdict(
                    Err(VaultError::Backend("items-remain".into())),
                    was_memory_only
                ),
                Err(VaultError::Backend(_))
            ));
        }
    }

    #[test]
    fn macos_keychain_locked_status_codes_map_to_locked_error() {
        assert!(matches!(
            map_macos_keychain_error("keychain-read", ERR_SEC_INTERACTION_NOT_ALLOWED),
            VaultError::Locked
        ));
        assert!(matches!(
            map_macos_keychain_error("keychain-write", ERR_SEC_AUTH_FAILED),
            VaultError::Locked
        ));
        assert!(matches!(
            map_macos_keychain_error("keychain-read", -50),
            VaultError::Unavailable(ref msg) if msg == "keychain-read:-50"
        ));
        let status = status_from_load(
            Err(map_macos_keychain_error(
                "keychain-read",
                ERR_SEC_INTERACTION_NOT_ALLOWED,
            )),
            VaultStorageMode::OsKeychain,
            "fp",
        );
        assert!(status.locked);
        assert!(!status.corrupted);
        assert!(!status.configured);
        assert_eq!(status.storage_mode, VaultStorageMode::OsKeychain);
    }

    #[test]
    fn linux_secret_service_dh_hkdf_and_aes128_cbc_match_standards() {
        assert_eq!(
            ss_crypto::DH_ALGORITHM,
            "dh-ietf1024-sha256-aes128-cbc-pkcs7"
        );
        // 1. NIST FIPS 197 AES-128 单块加密与解密黄金向量
        let key: [u8; 16] = [
            0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d,
            0x0e, 0x0f,
        ];
        let iv = [0u8; 16];
        let pt: [u8; 16] = [
            0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd,
            0xee, 0xff,
        ];
        let ct = ss_crypto::aes128_cbc_encrypt_pkcs7(&key, &iv, &pt);
        // 首块（IV=0）必等于 FIPS 197 Appendix B 黄金密文 69c4e0d86a7b0430d8cdb78070b4c55a
        assert_eq!(
            &ct[..16],
            &[
                0x69, 0xc4, 0xe0, 0xd8, 0x6a, 0x7b, 0x04, 0x30, 0xd8, 0xcd, 0xb7, 0x80, 0x70, 0xb4,
                0xc5, 0x5a,
            ]
        );
        let recovered = ss_crypto::aes128_cbc_decrypt_pkcs7(&key, &iv, &ct).unwrap();
        assert_eq!(recovered, pt);

        // 2. 篡改填充必然报错
        let mut tampered = ct.clone();
        *tampered.last_mut().unwrap() ^= 0x01;
        assert!(ss_crypto::aes128_cbc_decrypt_pkcs7(&key, &iv, &tampered).is_err());

        // 3. RFC 2409 1024-bit DH 双方密钥协商对称性 + 端到端加解密回环
        let mut seed_a = [0u8; 128];
        let mut seed_b = [0u8; 128];
        for (i, (a, b)) in seed_a.iter_mut().zip(seed_b.iter_mut()).enumerate() {
            *a = (i as u8).wrapping_mul(37).wrapping_add(11);
            *b = (i as u8).wrapping_mul(53).wrapping_add(29);
        }
        let (priv_a, pub_a) = ss_crypto::dh_keypair_from_seed(&seed_a);
        let (priv_b, pub_b) = ss_crypto::dh_keypair_from_seed(&seed_b);
        // 发出去的公钥恒为 128 字节（最高字节为 0 时也左补零），否则 1/256 的会话被守护进程拒绝
        assert_eq!(pub_a.len(), 128);
        assert_eq!(pub_b.len(), 128);
        for shift in 0..32u8 {
            let mut seed = [0u8; 128];
            seed[0] = shift;
            seed[127] = 3;
            assert_eq!(ss_crypto::dh_keypair_from_seed(&seed).1.len(), 128);
        }
        let key_a = ss_crypto::dh_derive_aes_key(&priv_a, &pub_b).unwrap();
        let key_b = ss_crypto::dh_derive_aes_key(&priv_b, &pub_a).unwrap();
        assert_eq!(key_a, key_b);
        // 拒绝退化公钥（0 / 1）
        assert!(ss_crypto::dh_derive_aes_key(&priv_a, &[0]).is_err());
        assert!(ss_crypto::dh_derive_aes_key(&priv_a, &[1]).is_err());

        let msg = br#"{"accessKeyId":"AKID","secretAccessKey":"SECRET"}"#;
        let iv_live: [u8; 16] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];
        let sealed = ss_crypto::aes128_cbc_encrypt_pkcs7(&key_a, &iv_live, msg);
        assert_ne!(sealed, msg);
        let opened = ss_crypto::aes128_cbc_decrypt_pkcs7(&key_b, &iv_live, &sealed).unwrap();
        assert_eq!(opened, msg);
    }

    #[cfg(windows)]
    #[test]
    fn windows_roundtrip_uses_dedicated_entropy() {
        let dir = std::env::temp_dir().join(format!(
            "ziedit-vault-dpapi-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let path = dir.join("vault").join("s3.bin");
        let vault = Vault::at(path.clone());
        vault.clear().unwrap();
        vault.save(&sample_record("fp-1")).unwrap();
        let stored = std::fs::read(&path).unwrap();
        assert!(stored.starts_with(VAULT_MAGIC));
        let loaded = vault.load().unwrap().expect("record");
        assert_eq!(loaded.access_key_id.expose(), "AKIDEXAMPLE0001");
        // 用恢复快照的无 entropy 域解密必须失败（域分离）。
        assert!(
            dpapi_with_entropy(&stored[VAULT_MAGIC.len()..], false, b"").is_err(),
            "recovery entropy must not decrypt vault ciphertext"
        );
        // 专属 entropy 可以解密。
        assert!(dpapi_with_entropy(&stored[VAULT_MAGIC.len()..], false, VAULT_ENTROPY).is_ok());
        vault.clear().unwrap();
        assert!(!path.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn corrupted_ciphertext_is_reported_and_preserved() {
        let dir = std::env::temp_dir().join(format!(
            "ziedit-vault-corrupt-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let path = dir.join("vault").join("s3.bin");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let corrupted = [VAULT_MAGIC, b"corrupted-ciphertext"].concat();
        std::fs::write(&path, &corrupted).unwrap();
        let vault = Vault::at(path.clone());
        assert!(matches!(vault.load(), Err(VaultError::Corrupted)));
        let status = vault.status("fp");
        assert!(status.corrupted);
        assert!(!status.configured);
        assert_eq!(
            std::fs::read(&path).unwrap(),
            corrupted,
            "corrupted ciphertext must never be deleted or overwritten"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
