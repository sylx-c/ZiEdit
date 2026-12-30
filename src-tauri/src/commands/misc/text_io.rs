use super::*;
use crate::file_engine::{version::FileVersion, write_target::WriteTarget};

/// 编辑缓冲上限（10MB）
pub const READ_ALL_LIMIT: u64 = 10 * 1024 * 1024;
/// 保存正文的编码后上限。编辑打开仍是 10MB；这里拦住 IPC 传入的无界字符串。
/// 上限与会话落盘（`write_sealed_json` 256MiB）对齐：会话能持有的超限草稿
/// （唯一副本）必须能经「另存」导出，否则 >32MB 的恢复草稿不可导出（数据
/// 只能留在会话里）。这不是编辑缓冲上限——10MB 之上仍不可编辑（只读）。
pub const SAVE_MAX_BYTES: u64 = 256 * 1024 * 1024;

#[derive(Debug, PartialEq, Eq)]
pub(super) struct FileSignature {
    pub(super) len: u64,
    pub(super) modified: Option<SystemTime>,
}

pub(super) fn system_time_millis(time: SystemTime) -> u64 {
    time.duration_since(std::time::UNIX_EPOCH)
        .ok()
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

/// 有损保存拒绝哨兵：前端按此前缀映射成人话（见 src/common/i18n/errors.ts）。
pub(crate) const LOSSY_DECODE_SAVE_MESSAGE: &str =
    "LOSSY_DECODE_SAVE: source bytes could not be fully decoded when the file was opened";

/// 从 reader 读满 `buf` 或到 EOF（单次 `read` 允许短读），返回实际读到的字节数。
fn read_prefix(mut reader: impl std::io::Read, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut filled = 0;
    while filled < buf.len() {
        match reader.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(filled)
}

pub(super) fn file_signature(path: &Path) -> Result<Option<FileSignature>, ZiEditError> {
    match std::fs::metadata(path) {
        Ok(meta) => Ok(Some(FileSignature {
            len: meta.len(),
            modified: meta.modified().ok(),
        })),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(ZiEditError::Io(e)),
    }
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum TextReadResult {
    Text(String),
    Versioned {
        content: String,
        version: Box<FileVersion>,
    },
}

/// 另存预检。调用方只可确认这里返回的实际目标版本，不能自行声明覆盖许可。
#[tauri::command]
pub async fn text_target_version(
    path: String,
    encoding_name: String,
    source_path: Option<String>,
) -> Result<FileVersion, ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        let version = FileVersion::capture(Path::new(&path), &encoding_name)?;
        if let Some(source) = source_path {
            version.reject_alias(Path::new(&source))?;
        }
        Ok(version)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 读取全文件为文本（编辑缓冲用；超出上限报错）。async + spawn_blocking：
/// 走 TextRegistry（ensure_open + 块缓存组装 + 解码），与 text_open/text_lines 共享
/// 探测缓存与块缓存，避免打开路径双读；返回形状/上限/错误串与旧实现一致。
/// 读取前核对缓存条目与磁盘当前 (len,mtime) 一致，失配即失效重开——
/// 不读回保存/外部改写前的旧块。
#[tauri::command]
pub async fn text_read_all(
    app: tauri::AppHandle,
    path: String,
    encoding_name: Option<String>,
    with_version: Option<bool>,
) -> Result<TextReadResult, ZiEditError> {
    use crate::commands::text::{
        TextRegistry, ensure_open, invalidate, snapshot, validate_registry_entry,
    };
    use tauri::Manager;

    crate::paths::reject_device_path(&path)?;

    tauri::async_runtime::spawn_blocking(move || {
        let registry = app.state::<TextRegistry>();
        ensure_open(&registry, &app, &path, encoding_name.as_deref())?;
        // 版本校验：条目 (len,mtime) ≠ 磁盘当前版本（text_save 落盘 / 外部改写）→ 失效重开
        if !validate_registry_entry(&registry, &path)? {
            ensure_open(&registry, &app, &path, encoding_name.as_deref())?;
        }
        // 锁内只取 Arc 快照（块缓存 + 打开瞬间长度 + 编码名），组装与解码在锁外阻塞线程执行
        let snap = snapshot(&registry, &path)?;
        let len = snap.len;
        if len > READ_ALL_LIMIT {
            return Err(ZiEditError::Msg(format!(
                "File exceeds the edit buffer limit ({} MB)",
                READ_ALL_LIMIT / 1048576
            )));
        }
        let mut out = Vec::with_capacity(len as usize);
        let version = {
            let mut cache = snap
                .cache
                .lock()
                .map_err(|e| ZiEditError::Msg(e.to_string()))?;
            let chunks = len.div_ceil(crate::file_engine::CHUNK as u64);
            for idx in 0..chunks {
                let block = cache.read_chunk(idx)?;
                out.extend_from_slice(&block);
            }
            if with_version == Some(true) {
                Some(FileVersion::from_loaded(
                    Path::new(&path),
                    &cache,
                    &out,
                    &snap.encoding_name,
                )?)
            } else {
                None
            }
        };
        if out.len() as u64 > READ_ALL_LIMIT {
            return Err(ZiEditError::Msg(
                "File grew beyond the 10MB edit buffer limit".into(),
            ));
        }
        let (text, had_errors) = encoding::decode(&out, &snap.encoding_name);
        if had_errors {
            // 有损解码的打开要与文件版本绑定登记：写盘入口据此拒绝覆盖原始字节
            encoding::register_lossy_open(Path::new(&path));
        }
        Ok(match version {
            Some(version) => TextReadResult::Versioned {
                content: text,
                version: Box::new(version),
            },
            None => TextReadResult::Text(text),
        })
        .map_err(|err: ZiEditError| {
            if matches!(err, ZiEditError::ExternalChanged) {
                encoding::invalidate_probes(Path::new(&path));
                let _ = invalidate(&registry, &path);
            }
            err
        })
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 保存：按编码写回（不可映射字符报错，由 UI 引导另存 UTF-8）；原子写；写前按 backup_keep 滚动备份（ADR 012）。
/// async + spawn_blocking：全量重编码（≤10MB）、整文件备份拷贝与 fsync 不冻结主线程。
/// 成功落盘后失效 TextRegistry 条目：前端只清了自己的 memo，后端块缓存/行索引
/// 若不失效，保存后切走再切回可能装载旧块、后续保存可能覆盖新内容。
#[tauri::command]
#[allow(clippy::too_many_arguments)] // IPC 边界：打开基线 (len, mtime) 成对扩展，与 text.rs/compare.rs 同款豁免
pub async fn text_save(
    registry: tauri::State<'_, crate::commands::text::TextRegistry>,
    path: String,
    content: String,
    encoding_name: String,
    backup_keep: Option<u32>,
    expected_len: Option<u64>,
    expected_modified_ms: Option<u64>,
    expected_version: Option<FileVersion>,
    source_path: Option<String>,
    source_bom: Option<String>,
    app: tauri::AppHandle,
) -> Result<SaveStat, ZiEditError> {
    let path_for_invalidate = path.clone();
    let backup_dir = backups_dir(&app);
    if expected_len.is_some() != expected_modified_ms.is_some() {
        return Err(ZiEditError::Msg("INVALID_WRITE_TARGET".into()));
    }
    let expected = expected_len.zip(expected_modified_ms);
    let stat = tauri::async_runtime::spawn_blocking(move || {
        if expected_version.is_none()
            && expected.is_some()
            && source_path.is_none()
            && source_bom.is_none()
        {
            // 已打开原件的旧调用方仍带长度及修改时间，提交期间同样按摘要复核。
            return text_save_impl(
                &path,
                content,
                &encoding_name,
                backup_keep,
                expected,
                Some(&backup_dir),
            );
        }
        let path = Path::new(&path);
        let version = checked_target(path, &encoding_name, expected_version, expected)?;
        save_versioned(
            path,
            content,
            version,
            backup_keep,
            Some(&backup_dir),
            source_path.as_deref().map(Path::new),
            source_bom.as_deref(),
        )
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?;
    if stat.is_ok()
        || matches!(stat, Err(ZiEditError::ExternalChanged))
        || matches!(&stat, Err(ZiEditError::Msg(code)) if code.starts_with("WRITE_UNVERIFIED"))
    {
        encoding::invalidate_probes(Path::new(&path_for_invalidate));
        crate::commands::text::invalidate(&registry, &path_for_invalidate).map_err(|error| {
            if stat.is_ok() {
                ZiEditError::Msg("WRITE_UNVERIFIED".into())
            } else {
                error
            }
        })?;
    }
    stat
}

fn checked_target(
    path: &Path,
    encoding_name: &str,
    version: Option<FileVersion>,
    expected: Option<(u64, u64)>,
) -> Result<FileVersion, ZiEditError> {
    crate::paths::reject_device_path(
        path.to_str()
            .ok_or_else(|| ZiEditError::Msg("INVALID_WRITE_TARGET".into()))?,
    )?;
    let Some(version) = version else {
        // 无覆盖基线的另存只允许新建。即使预检时不存在，发布时仍须原子保证。
        let found = FileVersion::capture(path, encoding_name)?;
        return if found.absent {
            Ok(found)
        } else {
            Err(ZiEditError::Exists)
        };
    };
    if version.encoding != encoding::canonical_name(encoding_name)?
        || expected.is_some_and(|pair| pair != (version.len, version.modified_ms))
    {
        return Err(ZiEditError::Msg("INVALID_WRITE_TARGET".into()));
    }
    Ok(version)
}

pub(crate) fn text_save_impl(
    path: &str,
    content: String,
    encoding_name: &str,
    backup_keep: Option<u32>,
    expected: Option<(u64, u64)>,
    backup_dir: Option<&Path>,
) -> Result<SaveStat, ZiEditError> {
    crate::paths::reject_device_path(path)?;
    let path = Path::new(path);
    if let Some(pair) = expected {
        let before = file_signature(path)?.ok_or(ZiEditError::ExternalChanged)?;
        if (
            before.len,
            before.modified.map(system_time_millis).unwrap_or(0),
        ) != pair
        {
            return Err(ZiEditError::ExternalChanged);
        }
    }
    let version = FileVersion::capture(path, encoding_name)?;
    if expected.is_some_and(|pair| version.absent || pair != (version.len, version.modified_ms)) {
        return Err(ZiEditError::ExternalChanged);
    }
    save_versioned(path, content, version, backup_keep, backup_dir, None, None)
}

fn save_versioned(
    path: &Path,
    content: String,
    version: FileVersion,
    backup_keep: Option<u32>,
    backup_dir: Option<&Path>,
    source: Option<&Path>,
    source_bom: Option<&str>,
) -> Result<SaveStat, ZiEditError> {
    if encoding::opened_lossy(path) {
        return Err(ZiEditError::Msg(LOSSY_DECODE_SAVE_MESSAGE.to_string()));
    }
    let mut original = [0u8; 4];
    let original_len = if version.absent {
        0
    } else {
        let changed_if_missing = |e: std::io::Error| {
            if e.kind() == std::io::ErrorKind::NotFound {
                ZiEditError::ExternalChanged
            } else {
                ZiEditError::Io(e)
            }
        };
        if !std::fs::metadata(path)
            .map_err(changed_if_missing)?
            .is_file()
        {
            return Err(ZiEditError::ExternalChanged);
        }
        let file = std::fs::File::open(path).map_err(changed_if_missing)?;
        read_prefix(file, &mut original)?
    };
    // 头部取样也要来自被选版本。即使随后目标又被换回，也不能套用另一份文件的 BOM。
    if encoding::from_bom(&original[..original_len]).unwrap_or("") != version.bom {
        return Err(ZiEditError::ExternalChanged);
    }
    let bom = match source_bom {
        Some(name) => encoding::bom_bytes(name, &version.encoding)?,
        None => &original[..original_len],
    };
    let bytes =
        encoding::encode_preserving_bom(&content, &version.encoding, bom).map_err(|e| match e {
            crate::error::EncodeError::Unmappable => ZiEditError::Unmappable(e.to_string()),
            other => ZiEditError::Encode(other),
        })?;
    if bytes.len() as u64 > SAVE_MAX_BYTES {
        return Err(ZiEditError::TooLarge);
    }
    let mut warnings = Vec::new();
    let keep = backup_keep.unwrap_or(0);
    let target = WriteTarget::new(path, version, source);
    let receipt = target.commit(
        &bytes,
        || {
            if keep > 0
                && let Some(dir) = backup_dir
                && let Err(e) = backup_roll_to(dir, path, keep)
            {
                // 普通保存的滚动备份失败不阻断写入。恢复及批量操作必须另行验证保护。
                log::warn!("[ZiEdit] 滚动备份失败：{e}——本次保存继续，备份链缺一节");
                warnings.push("BACKUP_FAILED");
            }
            Ok(())
        },
        || false,
    )?;
    if receipt.cleanup_failed {
        warnings.push("TEMP_CLEANUP_FAILED");
    }
    encoding::clear_lossy_open(path);
    Ok(SaveStat {
        len: receipt.version.len,
        modified_ms: receipt.version.modified_ms,
        version: receipt.version,
        warnings,
    })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveStat {
    pub len: u64,
    pub modified_ms: u64,
    pub version: FileVersion,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<&'static str>,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 头部前缀读取循环读至填满或 EOF：单次 read 只给 1 字节的 reader 也能读满 4 字节，
    /// EOF 前不足则返回实际字节——UTF-32 的 4 字节 BOM 不得因短读被当成无 BOM。
    #[test]
    fn read_prefix_loops_until_full_or_eof() {
        struct ByteAtATime<'a> {
            data: &'a [u8],
            pos: usize,
        }
        impl std::io::Read for ByteAtATime<'_> {
            fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
                if self.pos >= self.data.len() || out.is_empty() {
                    return Ok(0);
                }
                out[0] = self.data[self.pos];
                self.pos += 1;
                Ok(1)
            }
        }
        let mut buf = [0u8; 4];
        assert_eq!(
            read_prefix(
                ByteAtATime {
                    data: b"\xFF\xFE\x00\x00",
                    pos: 0
                },
                &mut buf
            )
            .unwrap(),
            4
        );
        assert_eq!(buf, [0xFF, 0xFE, 0x00, 0x00]);
        let mut buf = [0u8; 4];
        assert_eq!(
            read_prefix(
                ByteAtATime {
                    data: b"abc",
                    pos: 0
                },
                &mut buf
            )
            .unwrap(),
            3
        );
        assert_eq!(&buf[..3], b"abc");
    }

    #[test]
    fn write_requires_the_selected_version_and_rejects_unrepresentable_text() {
        let root =
            std::env::temp_dir().join(format!("ziedit-checked-target-{}", std::process::id()));
        std::fs::create_dir(&root).unwrap();
        let path = root.join("source.txt");
        std::fs::write(&path, b"original").unwrap();
        let selected = FileVersion::capture(&path, "GBK").unwrap();
        assert!(matches!(
            checked_target(&path, "GBK", None, None),
            Err(ZiEditError::Exists)
        ));
        assert!(checked_target(&path, "UTF-8", Some(selected.clone()), None).is_err());
        assert!(checked_target(&path, "GBK", Some(selected.clone()), Some((1, 1))).is_err());
        let fail = save_versioned(
            &path,
            "🌱".into(),
            selected.clone(),
            Some(3),
            Some(&root),
            None,
            None,
        );
        assert!(matches!(fail, Err(ZiEditError::Unmappable(_))));
        assert_eq!(std::fs::read(&path).unwrap(), b"original");
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 1);
        let wire = serde_json::to_value(TextReadResult::Versioned {
            content: "original".into(),
            version: Box::new(selected.clone()),
        })
        .unwrap();
        assert_eq!(wire["content"], "original");
        assert_eq!(wire["version"]["contentDigest"], selected.content_digest);
        assert_eq!(
            serde_json::from_value::<FileVersion>(wire["version"].clone()).unwrap(),
            selected
        );
        assert_eq!(
            serde_json::to_value(TextReadResult::Text("raw".into())).unwrap(),
            "raw"
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn copy_uses_the_source_bom_even_when_the_target_has_a_different_signature() {
        let root = std::env::temp_dir().join(format!("ziedit-copy-bom-{}", std::process::id()));
        std::fs::create_dir(&root).unwrap();
        let source = root.join("source.tsv");
        let target = root.join("copy.tsv");
        std::fs::write(&source, b"\xef\xbb\xbfa\t1").unwrap();
        let absent = FileVersion::capture(&target, "UTF-8").unwrap();
        let stat = save_versioned(
            &target,
            "a\t2".into(),
            absent,
            None,
            None,
            Some(&source),
            Some("UTF-8"),
        )
        .unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"\xef\xbb\xbfa\t2");
        assert_eq!(stat.version.bom, "UTF-8");
        std::fs::write(&source, b"b\t1").unwrap();
        let stat = save_versioned(
            &target,
            "b\t2".into(),
            stat.version,
            None,
            None,
            Some(&source),
            Some(""),
        )
        .unwrap();
        assert_eq!(stat.version.bom, "");
        assert!(
            save_versioned(
                &target,
                "c\t3".into(),
                stat.version,
                None,
                None,
                Some(&source),
                Some("UTF-16LE")
            )
            .is_err()
        );
        assert_eq!(std::fs::read(&target).unwrap(), b"b\t2");
        assert_eq!(std::fs::read(&source).unwrap(), b"b\t1");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn incomplete_rotation_warns_and_preserves_older_copies() {
        let dir =
            std::env::temp_dir().join(format!("ziedit-backup-rotation-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("source.txt");
        std::fs::write(&path, b"second").unwrap();
        let prefix = backup_prefix(&path);
        let blocked = dir.join(format!("{prefix}3.bak"));
        std::fs::create_dir(&blocked).unwrap();
        std::fs::write(blocked.join("unrelated"), b"retain").unwrap();
        std::fs::write(dir.join(format!("{prefix}1.bak")), b"first").unwrap();
        let stat = text_save_impl(
            path.to_str().unwrap(),
            "third".into(),
            "UTF-8",
            Some(3),
            None,
            Some(&dir),
        )
        .unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"third");
        assert_eq!(std::fs::read(blocked.join("unrelated")).unwrap(), b"retain");
        assert!(
            list_snapshots_in(&dir, &path)
                .unwrap()
                .iter()
                .any(|copy| std::fs::read(&copy.backup_path).unwrap() == b"first")
        );
        std::fs::remove_dir_all(dir).unwrap();
        assert_eq!(stat.warnings, ["BACKUP_FAILED"]);
    }

    /// 滚动备份失败时，文件按新内容落盘，同时将警告和新版本交给界面。
    #[test]
    fn backup_failure_does_not_block_save() {
        let dir = std::env::temp_dir().join(format!("ziedit-backup-fail-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("doc.txt");
        std::fs::write(&p, b"old").unwrap();
        // 备份「目录」实为一个普通文件：create_dir_all 必然失败
        let blocked = dir.join("not-a-dir");
        std::fs::write(&blocked, b"x").unwrap();
        let stat = text_save_impl(
            p.to_str().unwrap(),
            "new".into(),
            "UTF-8",
            Some(3),
            None,
            Some(&blocked),
        )
        .expect("备份失败不得让保存失败");
        assert_eq!(std::fs::read(&p).unwrap(), b"new");
        assert!(stat.len > 0);
        assert_eq!(stat.warnings, ["BACKUP_FAILED"]);
        assert_eq!(stat.version, FileVersion::capture(&p, "UTF-8").unwrap());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// UTF-32 的 BOM 是 4 字节：保存时读原文件头必须读够 4 字节，否则会把 BOM 当成不存在而悄悄剥掉。
    #[test]
    fn saving_utf32_keeps_the_four_byte_bom() {
        let dir = std::env::temp_dir().join(format!("ziedit-utf32-save-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        for (name, bom) in [
            ("UTF-32LE", [0xFFu8, 0xFE, 0x00, 0x00]),
            ("UTF-32BE", [0x00u8, 0x00, 0xFE, 0xFF]),
        ] {
            let p = dir.join(format!("{}.txt", name.to_ascii_lowercase()));
            std::fs::write(
                &p,
                encoding::encode_preserving_bom("old", name, &bom).unwrap(),
            )
            .unwrap();
            text_save_impl(p.to_str().unwrap(), "new".into(), name, None, None, None).unwrap();
            let saved = std::fs::read(&p).unwrap();
            assert!(saved.starts_with(&bom), "{name}: BOM 必须保留");
            assert_eq!(
                encoding::decode(&saved, name),
                ("new".into(), false),
                "{name}"
            );
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn new_files_never_overwrite_existing_content() {
        let dir = std::env::temp_dir().join(format!(
            "ziedit-create-new-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("new.txt").to_string_lossy().into_owned();
        tauri::async_runtime::block_on(crate::commands::file_create(path.clone())).unwrap();
        std::fs::write(&path, b"original").unwrap();
        assert!(matches!(
            tauri::async_runtime::block_on(crate::commands::file_create(path)),
            Err(ZiEditError::Exists)
        ));
        let image = dir.join("assets/image.png").to_string_lossy().into_owned();
        tauri::async_runtime::block_on(image_write(image.clone(), base64_encode(b"original")))
            .unwrap();
        assert!(matches!(
            tauri::async_runtime::block_on(image_write(
                image.clone(),
                base64_encode(b"replacement")
            )),
            Err(ZiEditError::Exists)
        ));
        assert_eq!(std::fs::read(image).unwrap(), b"original");
        assert_eq!(std::fs::read(dir.join("new.txt")).unwrap(), b"original");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn persistence_transactions_are_mutually_exclusive() {
        let tx = crate::commands::persistence_lock();
        let (send, recv) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            let _tx = crate::commands::persistence_lock();
            send.send(()).unwrap();
        });
        assert!(matches!(
            recv.try_recv(),
            Err(std::sync::mpsc::TryRecvError::Empty)
        ));
        drop(tx);
        recv.recv().unwrap();
        worker.join().unwrap();
    }
}
