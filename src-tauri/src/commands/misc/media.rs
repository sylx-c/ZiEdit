use super::*;

/// 本地字体导入：读字体文件返回 base64，前端经 FontFace API 会话注册。
/// 只读字节不解析字体；文件大小上限 32MB（中文字体 ttf/otf 可达数十 MB）。
/// async + spawn_blocking：数十 MB 读取 + base64 编码不冻结主线程
#[tauri::command]
pub async fn font_read(path: String) -> Result<String, ZiEditError> {
    crate::paths::reject_device_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || {
        const MAX_FONT_BYTES: u64 = 32 * 1024 * 1024;
        let p = PathBuf::from(&path);
        let meta = std::fs::metadata(&p)?;
        if meta.len() > MAX_FONT_BYTES {
            return Err(ZiEditError::Msg(format!("FONT_TOO_LARGE:{}", meta.len())));
        }
        let mut bytes = Vec::with_capacity(meta.len() as usize);
        std::fs::File::open(&p).and_then(|f| f.take(MAX_FONT_BYTES + 1).read_to_end(&mut bytes))?;
        if bytes.len() as u64 > MAX_FONT_BYTES {
            return Err(ZiEditError::Msg(format!("FONT_TOO_LARGE:{}", bytes.len())));
        }
        Ok(base64_encode(&bytes))
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 新建文件并整体写入；写盘中途失败时删掉本次新建的文件——不在目标名下留下截断内容
/// （重试时同名会撞 Exists 而改存后缀，坏文件就此留在用户目录里）。
fn write_new_all<W: std::io::Write>(
    path: &Path,
    mut writer: W,
    bytes: &[u8],
) -> std::io::Result<()> {
    if let Err(e) = writer.write_all(bytes) {
        drop(writer);
        let _ = std::fs::remove_file(path);
        return Err(e);
    }
    Ok(())
}

/// 本地图片落盘上限（解码后字节；编码串在解码分配前先按此上限预检）
pub const MAX_LOCAL_IMAGE_BYTES: usize = 32 * 1024 * 1024;

/// 写图片文件（「保存为本地文件」分支：拖入/粘贴图片落盘到
/// Markdown 同目录 assets/ 下，前端负责目标路径与撞名后缀）。不覆盖已存在文件。
/// async + spawn_blocking：base64 解码与写盘不冻结主线程
#[tauri::command]
pub async fn image_write(path: String, data_base64: String) -> Result<(), ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::paths::reject_device_path(&path)?;
        let p = PathBuf::from(&path);
        // 超限的编码串在分配解码缓冲之前即被拒；哨兵与旧实现一致（TOO_LARGE / 可读原因）
        let bytes =
            base64_decode_bounded(&data_base64, MAX_LOCAL_IMAGE_BYTES).map_err(|e| match e {
                Base64DecodeError::TooLarge(_) => ZiEditError::TooLarge,
                other => ZiEditError::Msg(other.to_string()),
            })?;
        if let Some(parent) = p.parent() {
            std::fs::create_dir_all(parent)?;
        }
        write_new_all(&p, crate::commands::create_new_file(&p)?, &bytes)?;
        Ok(())
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 文件头尺寸探测结果，不解码像素。
#[derive(Serialize)]
pub struct ImageProbeInfo {
    pub width: u32,
    pub height: u32,
    pub format: String,
}

/// 图片查看守护：探测失败时放行，由前端照常加载。
#[tauri::command]
pub async fn image_probe(path: String) -> Result<Option<ImageProbeInfo>, ZiEditError> {
    crate::paths::reject_device_path(&path)?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        let probe = || -> Result<ImageProbeInfo, Box<dyn std::error::Error>> {
            let size = imagesize::size(&path)?;
            // 格式识别只读取有界文件头，不随图片文件大小分配内存。
            let mut header = Vec::with_capacity(4096);
            std::fs::File::open(&path)?
                .take(4096)
                .read_to_end(&mut header)?;
            let format = imagesize::image_type(&header)?;
            Ok(ImageProbeInfo {
                width: u32::try_from(size.width)?,
                height: u32::try_from(size.height)?,
                format: format!("{format:?}"),
            })
        };
        match probe() {
            Ok(info) => Some(info),
            Err(e) => {
                log::warn!("[ZiEdit] image_probe 探测失败：{e}");
                None
            }
        }
    })
    .await;
    Ok(match result {
        Ok(info) => info,
        Err(e) => {
            log::warn!("[ZiEdit] image_probe 阻塞任务失败：{e}");
            None
        }
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectedAsset {
    pub path: String,
    pub state: String,
    pub bytes: u64,
    pub resolved_identity: Option<String>,
    pub inside_base: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectAssetsResult {
    pub items: Vec<InspectedAsset>,
    pub unique_count: usize,
    pub total_bytes: u64,
}

/// 批量检查文档引用资源的受控位置、真实身份与去重占用（拒绝设备路径与越界链接）。
#[tauri::command]
pub async fn inspect_assets(
    base_dir: String,
    paths: Vec<String>,
) -> Result<InspectAssetsResult, ZiEditError> {
    crate::paths::reject_device_path(&base_dir)?;
    tauri::async_runtime::spawn_blocking(move || inspect_assets_impl(&base_dir, &paths))
        .await
        .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

fn inspect_assets_impl(
    base_dir: &str,
    paths: &[String],
) -> Result<InspectAssetsResult, ZiEditError> {
    let base_real = std::fs::canonicalize(base_dir)?;
    let mut seen_ids = std::collections::HashSet::new();
    let mut total_bytes = 0u64;
    let mut items = Vec::with_capacity(paths.len());

    for raw in paths {
        if crate::paths::reject_device_path(raw).is_err() {
            items.push(InspectedAsset {
                path: raw.clone(),
                state: "invalid".into(),
                bytes: 0,
                resolved_identity: None,
                inside_base: false,
            });
            continue;
        }
        let candidate = Path::new(raw);
        let Ok(meta) = std::fs::symlink_metadata(candidate) else {
            items.push(InspectedAsset {
                path: raw.clone(),
                state: "missing".into(),
                bytes: 0,
                resolved_identity: None,
                inside_base: false,
            });
            continue;
        };
        let Ok(real) = std::fs::canonicalize(candidate) else {
            items.push(InspectedAsset {
                path: raw.clone(),
                state: "missing".into(),
                bytes: 0,
                resolved_identity: None,
                inside_base: false,
            });
            continue;
        };
        let inside_base = real.starts_with(&base_real);
        if !inside_base {
            // 越界路径不泄露文件大小与存在细节
            items.push(InspectedAsset {
                path: raw.clone(),
                state: "outside_base".into(),
                bytes: 0,
                resolved_identity: None,
                inside_base: false,
            });
            continue;
        }
        if meta.file_type().is_symlink() || !real.is_file() {
            items.push(InspectedAsset {
                path: raw.clone(),
                state: "invalid".into(),
                bytes: 0,
                resolved_identity: None,
                inside_base: true,
            });
            continue;
        }
        let Ok(file_meta) = std::fs::metadata(&real) else {
            items.push(InspectedAsset {
                path: raw.clone(),
                state: "missing".into(),
                bytes: 0,
                resolved_identity: None,
                inside_base: true,
            });
            continue;
        };
        let identity = crate::file_engine::version::path_id(&real).ok();
        let dedup_key = identity
            .clone()
            .unwrap_or_else(|| real.to_string_lossy().into_owned());
        let bytes = file_meta.len();
        if seen_ids.insert(dedup_key) {
            total_bytes = total_bytes.saturating_add(bytes);
        }
        items.push(InspectedAsset {
            path: raw.clone(),
            state: "local".into(),
            bytes,
            resolved_identity: identity,
            inside_base: true,
        });
    }

    Ok(InspectAssetsResult {
        unique_count: seen_ids.len(),
        total_bytes,
        items,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inspect_assets_dedups_and_blocks_outside_base() {
        let root = std::env::temp_dir().join(format!(
            "ziedit_inspect_assets_{}_{}",
            std::process::id(),
            crate::file_engine::protection::now_ms()
        ));
        let base = root.join("doc");
        let outside = root.join("secret.png");
        std::fs::create_dir_all(&base).unwrap();
        let img = base.join("a.png");
        let alias = base.join("a-link.png");
        std::fs::write(&img, b"123456").unwrap();
        std::fs::write(&outside, b"999999999").unwrap();
        let linked = std::fs::hard_link(&img, &alias).is_ok();
        let mut req = vec![
            img.to_string_lossy().into_owned(),
            img.to_string_lossy().into_owned(),
            outside.to_string_lossy().into_owned(),
        ];
        if linked {
            req.push(alias.to_string_lossy().into_owned());
        }
        let res = inspect_assets_impl(&base.to_string_lossy(), &req).unwrap();
        assert_eq!(res.unique_count, 1);
        assert_eq!(res.total_bytes, 6);
        assert_eq!(res.items[2].state, "outside_base");
        assert_eq!(res.items[2].bytes, 0);
        assert!(!res.items[2].inside_base);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 写盘中途失败：本次新建的文件被清掉，不在目标名下留截断内容
    #[test]
    fn partial_write_removes_the_new_file() {
        struct FailAfter(u8);
        impl std::io::Write for FailAfter {
            fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
                let n = buf.len().min(self.0 as usize);
                if n == 0 {
                    return Err(std::io::Error::other("disk full"));
                }
                self.0 -= n as u8;
                Ok(n)
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let dir = std::env::temp_dir().join(format!("ziedit-partial-write-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("shot.png");
        // 与 image_write 同口径：目标文件由 create_new_file 新建
        drop(crate::commands::create_new_file(&p).unwrap());
        let err = write_new_all(&p, FailAfter(3), &[0u8; 100]).unwrap_err();
        assert_eq!(err.to_string(), "disk full");
        assert!(!p.exists(), "截断文件不得留在目标名下");
        // 同名重试不撞 Exists
        crate::commands::create_new_file(&p).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn image_write_rejects_oversized_payload_without_creating_file() {
        // "AAAA" 解码 3 字节：上限 / 3 组再补一组即越线，编码长度恰在上限内（预检放行，
        // 由精确解码长度拦截）——目标文件不落地，哨兵不变
        let dir =
            std::env::temp_dir().join(format!("ziedit-image-write-limit-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("big.png").to_string_lossy().into_owned();
        let groups = super::MAX_LOCAL_IMAGE_BYTES / 3;
        let oversized = "AAAA".repeat(groups + 1);
        let err = tauri::async_runtime::block_on(image_write(path.clone(), oversized)).unwrap_err();
        assert!(matches!(err, ZiEditError::TooLarge), "{err:?}");
        assert!(!std::fs::exists(&path).unwrap());
        // 恰好等于上限：放行（"AAA=" 补足余数 2 字节）
        assert_eq!(super::MAX_LOCAL_IMAGE_BYTES % 3, 2);
        let exact = format!("{}AAA=", "AAAA".repeat(groups));
        tauri::async_runtime::block_on(image_write(path.clone(), exact)).unwrap();
        assert_eq!(
            std::fs::metadata(&path).unwrap().len(),
            super::MAX_LOCAL_IMAGE_BYTES as u64
        );
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[cfg(test)]
mod image_probe_tests {
    use super::*;

    fn fixture_path() -> PathBuf {
        std::env::temp_dir().join(format!(
            "ziedit-image-probe-{}-{}.tmp",
            std::process::id(),
            SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
    }

    fn probe_fixture(bytes: &[u8]) -> Result<Option<ImageProbeInfo>, ZiEditError> {
        let path = fixture_path();
        std::fs::write(&path, bytes).unwrap();
        let result =
            tauri::async_runtime::block_on(image_probe(path.to_string_lossy().into_owned()));
        std::fs::remove_file(path).unwrap();
        result
    }

    #[test]
    fn image_probe_png_returns_dims() {
        let png: [u8; 67] = [
            137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1,
            8, 0, 0, 0, 0, 58, 126, 155, 85, 0, 0, 0, 10, 73, 68, 65, 84, 120, 156, 99, 96, 0, 0,
            0, 2, 0, 1, 72, 175, 164, 113, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
        ];
        let info = probe_fixture(&png).unwrap().unwrap();
        assert_eq!((info.width, info.height), (1, 1));
        assert_eq!(info.format, "Png");
    }

    #[test]
    fn image_probe_bmp_returns_dims() {
        let mut bmp = [0u8; 54];
        bmp[..2].copy_from_slice(b"BM");
        bmp[2..6].copy_from_slice(&54u32.to_le_bytes());
        bmp[10..14].copy_from_slice(&54u32.to_le_bytes());
        bmp[14..18].copy_from_slice(&40u32.to_le_bytes());
        bmp[18..22].copy_from_slice(&800i32.to_le_bytes());
        bmp[22..26].copy_from_slice(&600i32.to_le_bytes());
        bmp[26..28].copy_from_slice(&1u16.to_le_bytes());
        bmp[28..30].copy_from_slice(&24u16.to_le_bytes());
        let info = probe_fixture(&bmp).unwrap().unwrap();
        assert_eq!((info.width, info.height), (800, 600));
        assert_eq!(info.format, "Bmp");
    }

    #[test]
    fn image_probe_text_file_none() {
        assert!(probe_fixture(b"hello world").unwrap().is_none());
    }

    #[test]
    fn image_probe_missing_file_none() {
        let path = fixture_path();
        assert!(!path.exists());
        assert!(
            tauri::async_runtime::block_on(image_probe(path.to_string_lossy().into_owned()))
                .unwrap()
                .is_none()
        );
    }
}
