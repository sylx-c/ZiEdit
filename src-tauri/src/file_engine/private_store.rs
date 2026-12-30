//! private_store —— 当前用户私密目录权限收紧与 DPAPI 密封/解封。
//! 供恢复快照、会话持久化与操作保护副本共用，确保引擎层不反向依赖命令层。

pub(crate) const ENCRYPTED_MAGIC: &[u8] = b"ZEDP1\0";
pub(crate) const DECRYPT_ERROR: &str =
    "无法解密恢复快照（数据损坏或不属于当前 Windows 用户/计算机）";

/// 单条密封草稿的明文字节上限，同时是会话草稿的总预算：读取与写入共用同一个数，写进去的一定读得回来
/// （之前写入只卡总预算 64 MiB、读取却卡 32 MiB，33–64 MiB 的草稿写得进去、重启后解封必失败）。
pub(crate) const SEALED_DRAFT_MAX_BYTES: usize = 64 * 1024 * 1024;

/// 内存即擦：`write_volatile` 阻止编译器优化掉清零，`compiler_fence` 阻止重排。
#[allow(dead_code)]
pub(crate) fn secure_zero(buf: &mut [u8]) {
    for byte in buf.iter_mut() {
        // SAFETY: 指针来自有效可变切片，写入后立即被 fence 固化。
        unsafe { std::ptr::write_volatile(byte, 0) };
    }
    std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
}

/// 仅收紧应用自管目录；已有用户目录可能承载其它文件，不能修改其权限。
pub(crate) fn prepare_snapshot_dir(dir: &std::path::Path, managed: bool) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        let existed = dir.try_exists()?;
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)?;
        if managed || !existed {
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
        }
    }
    #[cfg(not(unix))]
    {
        let _ = managed;
        std::fs::create_dir_all(dir)?;
    }
    Ok(())
}

#[cfg(windows)]
pub(crate) fn dpapi(bytes: &[u8], protect: bool) -> std::io::Result<Vec<u8>> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
    };
    let input = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(bytes.len()).map_err(std::io::Error::other)?,
        pbData: bytes.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    // SAFETY: input lives through the synchronous call; optional arguments are null.
    // No LOCAL_MACHINE flag: DPAPI binds the ciphertext to the current user.
    let ok = unsafe {
        if protect {
            CryptProtectData(
                &input,
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                std::ptr::null_mut(),
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        }
    };
    if ok == 0 {
        return Err(std::io::Error::other(if protect {
            format!("无法加密恢复快照：{}", std::io::Error::last_os_error())
        } else {
            DECRYPT_ERROR.to_string()
        }));
    }
    // SAFETY: successful DPAPI returns cbData readable bytes allocated by LocalAlloc.
    // Copy before freeing, including the zero-length case (no null slice construction).
    let result = if output.cbData == 0 || output.pbData.is_null() {
        Vec::new()
    } else {
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) }.to_vec()
    };
    // 解密得到的明文堆缓冲在 LocalFree 之前强制清零，避免恢复快照/草稿明文残留堆内存。
    if !protect && output.cbData > 0 && !output.pbData.is_null() {
        // SAFETY: DPAPI 分配的可写缓冲在 LocalFree 前有效。
        let buffer =
            unsafe { std::slice::from_raw_parts_mut(output.pbData, output.cbData as usize) };
        secure_zero(buffer);
    }
    unsafe {
        LocalFree(output.pbData.cast());
    }
    Ok(result)
}

pub(crate) fn encode_snapshot(bytes: &[u8]) -> std::io::Result<Vec<u8>> {
    #[cfg(windows)]
    {
        let ciphertext = dpapi(bytes, true)?;
        let mut encoded = ENCRYPTED_MAGIC.to_vec();
        encoded.extend_from_slice(
            &u32::try_from(bytes.len())
                .map_err(std::io::Error::other)?
                .to_le_bytes(),
        );
        encoded.extend_from_slice(&ciphertext);
        Ok(encoded)
    }
    #[cfg(not(windows))]
    {
        // Unix 文件与目录权限在写入入口强制；不伪称明文受到加密保护。
        Ok(bytes.to_vec())
    }
}

/// 会话与命名会话共用快照的 DPAPI 封装。Unix 保持明文，不写魔数。
pub(crate) fn seal_persisted(bytes: &[u8]) -> std::io::Result<Vec<u8>> {
    encode_snapshot(bytes)
}

/// 新建的操作副本没有明文旧格式，Windows 上不可沿用会话文件的兼容回退。
pub(crate) fn open_private(bytes: &[u8], max_plain: usize) -> std::io::Result<Vec<u8>> {
    #[cfg(windows)]
    if !bytes.starts_with(ENCRYPTED_MAGIC) {
        return Err(std::io::Error::other(DECRYPT_ERROR));
    }
    #[cfg(not(windows))]
    {
        if bytes.len() > max_plain {
            return Err(std::io::Error::other(
                "persisted payload exceeds size limit",
            ));
        }
        Ok(bytes.to_vec())
    }
    #[cfg(windows)]
    open_persisted(bytes, max_plain)
}

/// 没有魔数的旧 JSON 原样返回。魔数存在但解密失败时返回错误，调用方不得写回。
pub(crate) fn open_persisted(bytes: &[u8], max_plain: usize) -> std::io::Result<Vec<u8>> {
    if !bytes.starts_with(ENCRYPTED_MAGIC) {
        if bytes.len() > max_plain {
            return Err(std::io::Error::other(
                "persisted payload exceeds size limit",
            ));
        }
        return Ok(bytes.to_vec());
    }
    let fail = || std::io::Error::other(DECRYPT_ERROR);
    let header = ENCRYPTED_MAGIC.len();
    let length_bytes = bytes.get(header..header + 4).ok_or_else(fail)?;
    let length = u32::from_le_bytes(length_bytes.try_into().map_err(|_| fail())?) as usize;
    if length > max_plain {
        return Err(fail());
    }
    #[cfg(windows)]
    {
        let plaintext = dpapi(&bytes[header + 4..], false)?;
        if plaintext.len() != length {
            return Err(fail());
        }
        Ok(plaintext)
    }
    #[cfg(not(windows))]
    {
        Err(fail())
    }
}

/// 校验草稿密封 ID 并构造 `<config_dir>/private_store/drafts/<seal_id>.seal` 路径。
fn sealed_draft_path(
    config_dir: &std::path::Path,
    seal_id: &str,
) -> std::io::Result<std::path::PathBuf> {
    if seal_id.is_empty()
        || seal_id.len() > 128
        || !seal_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "invalid draft seal id",
        ));
    }
    Ok(config_dir
        .join("private_store")
        .join("drafts")
        .join(format!("{seal_id}.seal")))
}

/// 将未命名草稿正文经 `seal_persisted` + `atomic_write_private` 密封写入当前用户私密目录
/// （Windows 走用户级 DPAPI，Unix 强制 `0700` 目录与 `0600` 文件权限）。
#[allow(dead_code)]
pub(crate) fn write_sealed_draft(
    config_dir: &std::path::Path,
    seal_id: &str,
    content: &str,
) -> std::io::Result<()> {
    let path = sealed_draft_path(config_dir, seal_id)?;
    if let Some(parent) = path.parent() {
        prepare_snapshot_dir(parent, true)?;
    }
    let sealed = seal_persisted(content.as_bytes())?;
    crate::store::atomic_write_private(&path, &sealed)
}

/// 从私密目录解封读取未命名草稿正文；文件不存在返回 `Ok(None)`，密文损坏或无法解密返回错误。
#[allow(dead_code)]
pub(crate) fn read_sealed_draft(
    config_dir: &std::path::Path,
    seal_id: &str,
) -> std::io::Result<Option<String>> {
    let path = sealed_draft_path(config_dir, seal_id)?;
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    let plain = open_private(&bytes, SEALED_DRAFT_MAX_BYTES)?;
    match String::from_utf8(plain) {
        Ok(text) => Ok(Some(text)),
        Err(err) => {
            let mut raw = err.into_bytes();
            secure_zero(&mut raw);
            Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "invalid utf8 draft payload",
            ))
        }
    }
}

/// 解封失败的草稿原件改名隔离为 `<seal_id>.seal.unreadable`。会话里该标签以空草稿继续，下一次自动保存
/// 写的是新的密封文件，孤儿清理只回收 `.seal`，这份读不出来的原件得以保留供人工找回——否则它会被当成
/// 孤儿删掉，未保存草稿的唯一副本就此消失。原件本就不存在时返回 `None`。
pub(crate) fn quarantine_sealed_draft(
    config_dir: &std::path::Path,
    seal_id: &str,
) -> std::io::Result<Option<std::path::PathBuf>> {
    let path = sealed_draft_path(config_dir, seal_id)?;
    let quarantined = path.with_extension("seal.unreadable");
    match std::fs::rename(&path, &quarantined) {
        Ok(()) => Ok(Some(quarantined)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

/// 幂等删除指定 `seal_id` 对应的私密草稿文件（文件已不存在视为成功）。
#[allow(dead_code)]
pub(crate) fn remove_sealed_draft(
    config_dir: &std::path::Path,
    seal_id: &str,
) -> std::io::Result<()> {
    let path = sealed_draft_path(config_dir, seal_id)?;
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secure_zero_wipes_buffer() {
        let mut buf = b"draft-secret-content".to_vec();
        secure_zero(&mut buf);
        assert!(buf.iter().all(|b| *b == 0));
    }

    #[test]
    fn sealed_draft_roundtrip_and_invalid_id_rejection() {
        let dir = crate::paths::storage_test_dir("private-draft");
        assert!(write_sealed_draft(&dir, "../escape", "bad").is_err());
        assert!(write_sealed_draft(&dir, "", "bad").is_err());
        assert!(read_sealed_draft(&dir, "missing_id").unwrap().is_none());

        write_sealed_draft(&dir, "draft-01_a", "私密未命名草稿内容").unwrap();
        let file = dir
            .join("private_store")
            .join("drafts")
            .join("draft-01_a.seal");
        assert!(file.is_file());
        #[cfg(windows)]
        {
            let raw = std::fs::read(&file).unwrap();
            assert!(raw.starts_with(ENCRYPTED_MAGIC));
            assert!(!String::from_utf8_lossy(&raw).contains("私密未命名草稿内容"));
        }
        assert_eq!(
            read_sealed_draft(&dir, "draft-01_a").unwrap().as_deref(),
            Some("私密未命名草稿内容")
        );
        remove_sealed_draft(&dir, "draft-01_a").unwrap();
        assert!(read_sealed_draft(&dir, "draft-01_a").unwrap().is_none());
        // 幂等删除
        remove_sealed_draft(&dir, "draft-01_a").unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
