//! private_store —— 当前用户私密目录权限收紧与 DPAPI 密封/解封。
//! 供恢复快照、会话持久化与操作保护副本共用，确保引擎层不反向依赖命令层。

pub(crate) const ENCRYPTED_MAGIC: &[u8] = b"ZEDP1\0";
pub(crate) const DECRYPT_ERROR: &str =
    "无法解密恢复快照（数据损坏或不属于当前 Windows 用户/计算机）";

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
    let result = if output.cbData == 0 {
        Vec::new()
    } else {
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize) }.to_vec()
    };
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
