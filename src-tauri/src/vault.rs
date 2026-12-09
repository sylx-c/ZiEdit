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
}

#[derive(Debug)]
pub enum VaultError {
    /// 密文存在但无法解密 / 解析（换用户、拷机、字节损坏）——绝不自动删除
    Corrupted,
    /// 系统钥匙串不可用（可安全降级到内存）
    Unavailable(String),
    Io(String),
    Store(String),
}

impl fmt::Display for VaultError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Corrupted => f.write_str("vault-corrupted"),
            Self::Unavailable(reason) => write!(f, "vault-unavailable:{reason}"),
            Self::Io(reason) => write!(f, "vault-io:{reason}"),
            Self::Store(reason) => write!(f, "vault-store:{reason}"),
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
        MEMORY_ONLY.store(false, Ordering::Relaxed);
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
        return self.clear_secret_service();
        #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
        Ok(())
    }

    /// 只读状态：绝不返回明文 Secret。
    pub fn status(&self, current_fingerprint: &str) -> S3CredentialStatus {
        match self.load() {
            Ok(Some(record)) => S3CredentialStatus {
                configured: !record.access_key_id.is_empty()
                    && !record.secret_access_key.is_empty(),
                storage_mode: self.active_mode(),
                masked_access_key: Some(mask_access_key(record.access_key_id.expose())),
                target_matched: record.target_fingerprint == current_fingerprint,
                corrupted: false,
            },
            Ok(None) => S3CredentialStatus {
                configured: false,
                storage_mode: self.active_mode(),
                masked_access_key: None,
                target_matched: false,
                corrupted: false,
            },
            Err(_) => S3CredentialStatus {
                configured: false,
                storage_mode: self.active_mode(),
                masked_access_key: None,
                target_matched: false,
                corrupted: true,
            },
        }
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
            Err(_) => {
                MEMORY_ONLY.store(true, Ordering::Relaxed);
                Ok(memory_get())
            }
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
            Err(_) => {
                memory_set(Some(record.clone()));
                MEMORY_ONLY.store(true, Ordering::Relaxed);
                Ok(())
            }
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
            Err(_) => {
                MEMORY_ONLY.store(true, Ordering::Relaxed);
                Ok(memory_get())
            }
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
            Err(_) => {
                memory_set(Some(record.clone()));
                MEMORY_ONLY.store(true, Ordering::Relaxed);
                Ok(())
            }
        }
    }

    #[cfg(target_os = "linux")]
    fn clear_secret_service(&self) -> Result<(), VaultError> {
        match secret_service_delete() {
            Ok(()) => Ok(()),
            Err(e) => Err(e),
        }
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

// ── macOS：Security.framework Keychain（ThisDeviceOnly） ──

#[cfg(target_os = "macos")]
mod macos_keychain {
    use super::{VaultError, secure_zero};
    use core_foundation::base::{CFIndex, CFType, TCFType, kCFAllocatorDefault};
    use core_foundation::boolean::CFBoolean;
    use core_foundation::data::{
        CFData, CFDataAppendBytes, CFDataCreateMutable, CFDataGetBytePtr, CFDataRef,
    };
    use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
    use core_foundation::string::{CFString, CFStringRef};
    use std::ptr;

    type OSStatus = i32;
    const ERR_SEC_SUCCESS: OSStatus = 0;
    const ERR_SEC_ITEM_NOT_FOUND: OSStatus = -25300;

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
        if status != ERR_SEC_SUCCESS || result.is_null() {
            return Err(VaultError::Unavailable(format!("keychain-read:{status}")));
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
            return Err(VaultError::Unavailable(format!("keychain-update:{status}")));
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
            return Err(VaultError::Unavailable(format!("keychain-add:{status}")));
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
        Err(VaultError::Unavailable(format!("keychain-delete:{status}")))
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

// ── Linux：Secret Service（org.freedesktop.secrets） ──

#[cfg(target_os = "linux")]
mod linux_secrets {
    use super::{VaultError, secure_zero};
    use std::collections::HashMap;
    use zbus::blocking::Connection;
    use zbus::zvariant::{OwnedObjectPath, OwnedValue, Type, Value};

    pub(super) const APP: &str = "dev.ziedit.app";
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

    fn attributes() -> HashMap<String, String> {
        HashMap::from([
            ("app".to_string(), APP.to_string()),
            ("slot".to_string(), SLOT.to_string()),
        ])
    }

    fn is_prompt(path: &OwnedObjectPath) -> bool {
        path.as_str() != "/"
    }

    fn connect() -> Result<Connection, VaultError> {
        Connection::session().map_err(|e| VaultError::Unavailable(e.to_string()))
    }

    fn open_session(service: &ServiceProxyBlocking<'_>) -> Result<OwnedObjectPath, VaultError> {
        let input = Value::from("");
        let (_, session) = service
            .open_session("plain", &input)
            .map_err(|e| VaultError::Unavailable(e.to_string()))?;
        Ok(session)
    }

    /// 返回可读条目的候选路径（解锁不需要交互时优先 unlocked）。
    fn item_paths(service: &ServiceProxyBlocking<'_>) -> Result<Vec<OwnedObjectPath>, VaultError> {
        let (unlocked, locked) = service
            .search_items(attributes())
            .map_err(|e| VaultError::Unavailable(e.to_string()))?;
        if !unlocked.is_empty() {
            return Ok(unlocked);
        }
        if locked.is_empty() {
            return Ok(Vec::new());
        }
        let (mut opened, prompt) = service
            .unlock(locked)
            .map_err(|e| VaultError::Unavailable(e.to_string()))?;
        if is_prompt(&prompt) {
            return Ok(Vec::new());
        }
        opened.retain(|path| !path.as_str().is_empty());
        Ok(opened)
    }

    pub(super) fn read() -> Result<Option<Vec<u8>>, VaultError> {
        let conn = connect()?;
        let service =
            ServiceProxyBlocking::new(&conn).map_err(|e| VaultError::Unavailable(e.to_string()))?;
        let session = open_session(&service)?;
        let paths = item_paths(&service)?;
        let Some(path) = paths.into_iter().next() else {
            return Ok(None);
        };
        let item = ItemProxyBlocking::builder(&conn)
            .path(path)
            .map_err(|e| VaultError::Unavailable(e.to_string()))?
            .build()
            .map_err(|e| VaultError::Unavailable(e.to_string()))?;
        let mut secret = item
            .get_secret(&session)
            .map_err(|e| VaultError::Unavailable(e.to_string()))?;
        let value = std::mem::take(&mut secret.value);
        let mut parameters = std::mem::take(&mut secret.parameters);
        secure_zero(&mut parameters);
        let mut copied = value.clone();
        secure_zero(&mut copied);
        Ok(Some(value))
    }

    pub(super) fn write(plaintext: &[u8]) -> Result<(), VaultError> {
        let conn = connect()?;
        let service =
            ServiceProxyBlocking::new(&conn).map_err(|e| VaultError::Unavailable(e.to_string()))?;
        let session = open_session(&service)?;
        let collection_path = service
            .read_alias("default")
            .map_err(|e| VaultError::Unavailable(e.to_string()))?;
        if collection_path.as_str() == "/" {
            return Err(VaultError::Unavailable("no-default-collection".into()));
        }
        let collection = CollectionProxyBlocking::builder(&conn)
            .path(collection_path)
            .map_err(|e| VaultError::Unavailable(e.to_string()))?
            .build()
            .map_err(|e| VaultError::Unavailable(e.to_string()))?;
        let mut properties: HashMap<String, OwnedValue> = HashMap::new();
        properties.insert(
            "org.freedesktop.Secret.Item.Label".to_string(),
            OwnedValue::try_from(Value::from(LABEL))
                .map_err(|e| VaultError::Unavailable(e.to_string()))?,
        );
        properties.insert(
            "org.freedesktop.Secret.Item.Attributes".to_string(),
            OwnedValue::try_from(Value::from(attributes()))
                .map_err(|e| VaultError::Unavailable(e.to_string()))?,
        );
        let secret = Secret {
            session: session.clone(),
            parameters: Vec::new(),
            value: plaintext.to_vec(),
            content_type: "application/json".to_string(),
        };
        let (_, prompt) = collection
            .create_item(properties, secret, true)
            .map_err(|e| VaultError::Unavailable(e.to_string()))?;
        if is_prompt(&prompt) {
            return Err(VaultError::Unavailable("collection-locked".into()));
        }
        Ok(())
    }

    pub(super) fn delete() -> Result<(), VaultError> {
        let conn = connect()?;
        let service =
            ServiceProxyBlocking::new(&conn).map_err(|e| VaultError::Unavailable(e.to_string()))?;
        let search = |service: &ServiceProxyBlocking<'_>| {
            service
                .search_items(attributes())
                .map_err(|e| VaultError::Unavailable(e.to_string()))
        };
        let (unlocked, locked) = search(&service)?;
        let mut failure: Option<VaultError> = None;
        for path in unlocked.into_iter().chain(locked) {
            let item = ItemProxyBlocking::builder(&conn)
                .path(path)
                .map_err(|e| VaultError::Unavailable(e.to_string()))?
                .build()
                .map_err(|e| VaultError::Unavailable(e.to_string()))?;
            // 删除返回提示对象路径："/" = 已即时删除；非 "/" = 需要交互（集合锁定），条目仍在钥匙环。
            match item.delete() {
                Ok(prompt) if is_prompt(&prompt) => {
                    failure = Some(VaultError::Unavailable("collection-locked".into()));
                }
                Err(e) => failure = Some(VaultError::Unavailable(format!("delete item: {e}"))),
                Ok(_) => {}
            }
        }
        // 复核：全部尝试之后仍有匹配条目留在钥匙环即报错——否则 clear 会在凭据仍可被读回时
        // 报告成功。单条删除报错但条目确已不在（并发清理）视为已清理，clear 保持幂等。
        let (unlocked, locked) = search(&service)?;
        if !unlocked.is_empty() || !locked.is_empty() {
            return Err(failure.unwrap_or_else(|| VaultError::Unavailable("items-remain".into())));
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
