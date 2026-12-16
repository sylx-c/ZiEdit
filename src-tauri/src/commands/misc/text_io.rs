use super::*;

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
fn read_prefix(mut reader: impl std::io::Read, buf: &mut [u8]) -> usize {
    let mut filled = 0;
    while filled < buf.len() {
        match reader.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    filled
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

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), ZiEditError> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    crate::store::atomic_write(path, bytes)?;
    Ok(())
}

/// 读取全文件为文本（编辑缓冲用；超出上限报错）。async + spawn_blocking：
/// 走 TextRegistry（ensure_open + 块缓存组装 + 解码），与 text_open/text_lines 共享
/// 探测缓存与块缓存，避免打开路径双读；返回形状/上限/错误串与旧实现一致。
/// 读取前核对缓存条目与磁盘当前 (len,mtime) 一致，失配即失效重开——
/// 不读回保存/外部改写前的旧块。
#[tauri::command]
pub async fn text_read_all(
    app: tauri::AppHandle,
    registry: tauri::State<'_, crate::commands::text::TextRegistry>,
    path: String,
    encoding_name: Option<String>,
) -> Result<String, ZiEditError> {
    use crate::commands::text::{ensure_open, snapshot, validate_registry_entry};

    crate::paths::reject_device_path(&path)?;

    ensure_open(&registry, &app, &path, encoding_name.as_deref())?;
    // 版本校验：条目 (len,mtime) ≠ 磁盘当前版本（text_save 落盘 / 外部改写）→ 失效重开
    if !validate_registry_entry(&registry, &path)? {
        ensure_open(&registry, &app, &path, encoding_name.as_deref())?;
    }
    // 锁内只取 Arc 快照（块缓存 + 打开瞬间长度 + 编码名），组装与解码在阻塞线程
    let snap = snapshot(&registry, &path)?;
    let path_for_lossy = path.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let len = snap.len;
        if len > READ_ALL_LIMIT {
            return Err(ZiEditError::Msg(format!(
                "File exceeds the edit buffer limit ({} MB)",
                READ_ALL_LIMIT / 1048576
            )));
        }
        let mut out = Vec::with_capacity(len as usize);
        {
            let mut cache = snap
                .cache
                .lock()
                .map_err(|e| ZiEditError::Msg(e.to_string()))?;
            let chunks = len.div_ceil(crate::file_engine::CHUNK as u64);
            for idx in 0..chunks {
                let block = cache.read_chunk(idx)?;
                out.extend_from_slice(&block);
            }
        }
        if out.len() as u64 > READ_ALL_LIMIT {
            return Err(ZiEditError::Msg(
                "File grew beyond the 10MB edit buffer limit".into(),
            ));
        }
        let (text, had_errors) = encoding::decode(&out, &snap.encoding_name);
        if had_errors {
            // 有损解码的打开要与文件版本绑定登记：写盘入口据此拒绝覆盖原始字节
            encoding::register_lossy_open(Path::new(&path_for_lossy));
        }
        Ok(text)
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
    app: tauri::AppHandle,
) -> Result<SaveStat, ZiEditError> {
    let path_for_invalidate = path.clone();
    let backup_dir = backups_dir(&app);
    let stat = tauri::async_runtime::spawn_blocking(move || {
        text_save_impl(
            &path,
            content,
            &encoding_name,
            backup_keep,
            expected_len.zip(expected_modified_ms),
            Some(&backup_dir),
        )
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))??;
    // 失效（探测缓存键含 len/mtime，自动跟随）：下次 ensure_open 按新基线重开
    crate::commands::text::invalidate(&registry, &path_for_invalidate)?;
    Ok(stat)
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
    let p = PathBuf::from(path);
    // 保存是基于打开时内容的写回。调用方带来打开基线时，先和当前磁盘对账；
    // 编码或备份期间若外部程序再改写，后续签名检查把这段可控竞态收口为可恢复错误。
    // 注：三次 file_signature 各守一个竞态窗口（编码前基线/编码后/备份后），
    // 合并任两次都会改变竞态检查语义，故保留（stat 本身微秒级，热点在重编码/拷贝/fsync）。
    let before = file_signature(&p)?;
    if let Some((expected_len, expected_modified_ms)) = expected {
        let changed = match &before {
            Some(signature) => {
                signature.len != expected_len
                    || signature.modified.map(system_time_millis).unwrap_or(0)
                        != expected_modified_ms
            }
            None => true,
        };
        if changed {
            return Err(ZiEditError::ExternalChanged);
        }
    }
    // 有损打开裁决：这一版文件是带着替换字符/消失的残尾解码出来的，
    // 只改另一行再保存也会把整个原始字节序列覆盖掉——拒绝，引导换编码或先转换。
    if encoding::opened_lossy(&p) {
        return Err(ZiEditError::Msg(LOSSY_DECODE_SAVE_MESSAGE.to_string()));
    }
    // 先编码校验（不可映射字符报错时不得先动备份，ADR 012）。文件头读 4 字节：UTF-32 的 BOM 也是 4 字节，
    // 只读 3 字节会让它被当成没有 BOM 而在保存时悄悄剥掉。单次 read 允许短读：循环读至填满或 EOF。
    let mut original = [0u8; 4];
    let original_len = match std::fs::File::open(&p) {
        Ok(file) => read_prefix(file, &mut original),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => 0,
        Err(e) => return Err(ZiEditError::Io(e)),
    };
    let bytes = encoding::encode_preserving_bom(&content, encoding_name, &original[..original_len])
        .map_err(|e| match e {
            // 未知编码名不是「字符不可映射」：按写回错误原样透出，前端换成人话
            crate::error::EncodeError::Unmappable => ZiEditError::Unmappable(e.to_string()),
            other => ZiEditError::Encode(other),
        })?;
    if bytes.len() as u64 > SAVE_MAX_BYTES {
        return Err(ZiEditError::TooLarge);
    }
    if file_signature(&p)? != before {
        return Err(ZiEditError::ExternalChanged);
    }
    let keep = backup_keep.unwrap_or(0);
    if keep > 0
        && let Some(dir) = backup_dir
        && let Err(e) = backup_roll_to(dir, &p, keep)
    {
        // ADR 012：备份是保护不是前置——失败不阻断保存，但必须可观测（不能 let _ = 静默失效）
        log::warn!("[ZiEdit] 滚动备份失败：{e}——本次保存继续，备份链缺一节");
    }
    if file_signature(&p)? != before {
        return Err(ZiEditError::ExternalChanged);
    }
    // 最终签名检查与 atomic_write 的 rename 之间，外部进程仍可能改写，
    // 该更新会被覆盖；已启用且成功的滚动备份保留备份时的版本，但不保证捕获窗口内更新。
    // 接受此边界：跨进程无协作锁，签名检查并非 CAS；保留原子落盘与可选备份的现有语义。
    atomic_write(&p, &bytes)?;
    // 新版本由本次保存完整写出，不再是有损来源
    encoding::clear_lossy_open(&p);
    // 返回落盘基线（len/modifiedMs）——前端 onSaved 同步立基线，
    // 消除「轮询器 stat 发出于写盘前、返回于写盘后」窗口内被误判外部修改的 TOCTOU。
    let meta =
        std::fs::metadata(&p).map_err(|e| ZiEditError::Msg(format!("stat after save: {e}")))?;
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Ok(SaveStat {
        len: meta.len(),
        modified_ms: modified,
    })
}

/// 保存落盘基线：text_save 成功即返回，前端据此同步刷新大小/修改时间基线
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveStat {
    pub len: u64,
    pub modified_ms: u64,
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
            ),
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
            ),
            3
        );
        assert_eq!(&buf[..3], b"abc");
    }

    /// 滚动备份失败（备份目录不可创建，如路径被同名文件占用）不得阻断保存：
    /// 备份是保护不是前置（ADR 012）——文件按新内容落盘，失败只留 warn 可观测。
    /// 与「原子替换失败」（store::replace_failure… 保留原文件）和「保存冲突」
    /// （expected 失配 → ExternalChanged）相区分：备份失败时保存仍成功。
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
        crate::commands::file_create(path.clone()).unwrap();
        std::fs::write(&path, b"original").unwrap();
        assert!(matches!(
            crate::commands::file_create(path),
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
