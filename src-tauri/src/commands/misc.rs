//! misc —— 杂项命令：保存（含滚动备份）/全量读取/JSON 格式化/校验和/回收站删除/跨文件搜索/Hex 查找

use crate::commands::recovery::storage_stats::{self, ClearDirResult, StorageDirStats};
use crate::encoding;
use crate::error::ZiEditError;
use serde::Serialize;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::io::Read;
#[cfg(test)]
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// 编辑缓冲上限（10MB）
pub const READ_ALL_LIMIT: u64 = 10 * 1024 * 1024;
/// 保存正文的编码后上限。编辑打开仍是 10MB；这里拦住 IPC 传入的无界字符串。
/// 上限与会话落盘（`write_sealed_json` 256MiB）对齐：会话能持有的超限草稿
/// （唯一副本）必须能经「另存」导出，否则 >32MB 的恢复草稿不可导出（数据
/// 只能留在会话里）。这不是编辑缓冲上限——10MB 之上仍不可编辑（只读）。
pub const SAVE_MAX_BYTES: u64 = 256 * 1024 * 1024;

#[derive(Debug, PartialEq, Eq)]
struct FileSignature {
    len: u64,
    modified: Option<SystemTime>,
}

fn system_time_millis(time: SystemTime) -> u64 {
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

fn file_signature(path: &Path) -> Result<Option<FileSignature>, ZiEditError> {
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

/// 备份目录裁决：持久化 `settings.backupDir` 经 `paths::validate_storage_dir` 校验，
/// 空或非法（盘符根 / 系统目录 / 普通文件 / 设备路径）回退 `<配置目录>/backups` 并记 warn。
/// 返回（生效目录, 是否自定义），所有调用点（文本保存 / CSV 保存 / 打开备份目录 / 统计清理）共用。
fn resolve_backup_dir(base: &Path, setting: Option<&str>) -> (PathBuf, bool) {
    let fallback = base.join("backups");
    let Some(configured) = setting.map(str::trim).filter(|s| !s.is_empty()) else {
        return (fallback, false);
    };
    match crate::paths::validate_storage_dir(configured) {
        Ok(dir) => (dir, true),
        Err(e) => {
            log::warn!("[ZiEdit] 自定义备份目录无效（{e}），已回退默认目录");
            (fallback, false)
        }
    }
}

fn backups_dir_with_custom(app: &tauri::AppHandle) -> (PathBuf, bool) {
    let base = crate::paths::config_dir(app).unwrap_or_else(|_| PathBuf::from("."));
    let settings = settings_snapshot(app.clone());
    resolve_backup_dir(
        &base,
        settings.get("backupDir").and_then(|value| value.as_str()),
    )
}

/// 备份目录：自定义 `settings.backupDir`（已校验）或默认 `<配置目录>/backups/`
/// （ADR 014 开发态隔离：debug → `-dev` 后缀目录）。
pub(crate) fn backups_dir(app: &tauri::AppHandle) -> PathBuf {
    backups_dir_with_custom(app).0
}

/// 严格历史备份命名 `{16位小写hex}.{非空原文件名}.{k>=1}.bak`。
/// 自定义备份目录可能是用户任意文件夹：清空只认本应用生成的文件，
/// 绝不按 `*.bak` 后缀泛删（`notes.bak` / `my.bak` / 缺 name 段或 k=0 一律不认）。
fn owned_backup_name(name: &str) -> bool {
    let Some(rest) = name.strip_suffix(".bak") else {
        return false;
    };
    let Some((head, k)) = rest.rsplit_once('.') else {
        return false;
    };
    if k.is_empty() || !k.bytes().all(|b| b.is_ascii_digit()) || k.parse::<u64>().unwrap_or(0) == 0
    {
        return false;
    }
    let Some((tag, original)) = head.split_once('.') else {
        return false;
    };
    tag.len() == 16
        && tag
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        && !original.is_empty()
}

/// 备份文件名的归属前缀 `{16位hex}.{原文件名}.`：滚动备份与快照列举共用同一算法——
/// 谁生成的备份谁能列出。原文件路径按字符串哈希（DefaultHasher 固定键，跨运行稳定）。
fn backup_prefix(path: &Path) -> String {
    let mut h = DefaultHasher::new();
    path.to_string_lossy().hash(&mut h);
    let name = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    format!("{:016x}.{name}.", h.finish())
}

/// 滚动备份核心（纯函数便于单测）：把 path 当前内容复制为 <dir>/<hash>.<name>.1.bak，
/// 旧 .k 依次右移，超出 keep 的淘汰；path 不存在或 keep=0 不动。
/// 失败安全：新一份先落到同目录临时文件（复制失败时既有备份链原封不动——keep=1 时不会只剩
/// 零份），再淘汰 / 右移，最后临时文件改名为 .1；右移被占用挡住而 .1 仍在时返回 Err，新份
/// 不覆盖它。建目录 / 复制 / 改名失败返回 Err（调用方记日志，保存继续但备份链缺一节可观测）；
/// 淘汰最旧与右移的 rename 失败记 warn 后继续。
pub(crate) fn backup_roll_to(dir: &Path, path: &Path, keep: u32) -> Result<(), ZiEditError> {
    if keep == 0 || !path.exists() {
        return Ok(());
    }
    std::fs::create_dir_all(dir).map_err(|e| ZiEditError::Msg(format!("backup dir: {e}")))?;
    let prefix = backup_prefix(path);
    let bak = |k: u32| dir.join(format!("{prefix}{k}.bak"));
    // 临时名（k=0 + .tmp）不匹配 owned_backup_name：清空备份不会误删，也不会被当成一份备份；
    // 固定名让中断遗留的临时文件在下一次滚动时被覆盖带走
    let tmp = bak(0).with_extension("bak.tmp");
    if let Err(e) = std::fs::copy(path, &tmp) {
        let _ = std::fs::remove_file(&tmp);
        return Err(ZiEditError::Msg(format!("backup copy: {e}")));
    }
    let rotated = (|| -> Result<(), ZiEditError> {
        // 淘汰最旧。删不掉（被杀软 / 同步盘占用）时保留它，滚动只推到它前面那一代：
        // 照常滚动会用新一代覆盖仍占着的最旧一份，备份链静默少一代
        let oldest_freed = match std::fs::remove_file(bak(keep)) {
            Ok(()) => true,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => true,
            Err(e) => {
                log::warn!("[ZiEdit] 备份淘汰失败，保留最旧一份：{e}");
                false
            }
        };
        let mut k = keep.saturating_sub(if oldest_freed { 1 } else { 2 });
        while k >= 1 {
            let from = bak(k);
            if from.exists()
                && let Err(e) = std::fs::rename(&from, bak(k + 1))
            {
                log::warn!("[ZiEdit] 备份滚动 rename 失败：{e}");
            }
            if k == 1 {
                break;
            }
            k -= 1;
        }
        if bak(1).exists() {
            return Err(ZiEditError::Msg(
                "backup rotate: newest backup is in use".into(),
            ));
        }
        std::fs::rename(&tmp, bak(1)).map_err(|e| ZiEditError::Msg(format!("backup rename: {e}")))
    })();
    if rotated.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    rotated
}

/// 本地历史快照：滚动备份文件 `{16hex}.{原名}.{k}.bak` 映射出的一条只读记录
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupSnapshotInfo {
    /// 滚动代次（1 = 最近一次写前版本）
    pub index: u32,
    /// 快照文件路径（生效备份目录内）
    pub backup_path: String,
    pub size_bytes: u64,
    /// 快照文件修改时间（Unix 毫秒；取不到为 0）
    pub modified_ms: u64,
}

/// 快照读取上限：与编辑缓冲同口径（超限快照只留在磁盘，不读入内存）
pub const SNAPSHOT_READ_LIMIT: u64 = READ_ALL_LIMIT;

/// 列举 `dir` 里归属 `path` 的备份快照：只看一层目录，不跟随符号链接，只认本应用命名的普通文件——
/// 自定义备份目录里用户自己的 .bak 一律不返回。按修改时间倒序、同时间按代次升序；目录不存在视为没有快照。
fn list_snapshots_in(dir: &Path, path: &Path) -> Result<Vec<BackupSnapshotInfo>, ZiEditError> {
    let prefix = backup_prefix(path);
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(ZiEditError::ctx("backup dir", e)),
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(k) = name
            .strip_prefix(&prefix)
            .and_then(|rest| rest.strip_suffix(".bak"))
        else {
            continue;
        };
        if !owned_backup_name(&name) {
            continue;
        }
        // file_type / metadata 都不跟随符号链接：指向目录外文件的链接不被当成快照
        let (Ok(file_type), Ok(meta)) = (entry.file_type(), entry.metadata()) else {
            continue;
        };
        let Ok(index) = k.parse::<u32>() else {
            continue;
        };
        if !file_type.is_file() || index == 0 {
            continue;
        }
        out.push(BackupSnapshotInfo {
            index,
            backup_path: dir.join(&name).to_string_lossy().into_owned(),
            size_bytes: meta.len(),
            modified_ms: meta.modified().map(system_time_millis).unwrap_or(0),
        });
    }
    out.sort_by(|a, b| {
        b.modified_ms
            .cmp(&a.modified_ms)
            .then(a.index.cmp(&b.index))
    });
    Ok(out)
}

/// 读取一份归属 `target` 的快照文本（只读预览 / 恢复确认用）。三重校验：
/// 1. `backup_path` 规范化后的父目录必须正好是规范化后的 `dir`（拦截 `..` 与符号链接越界读任意文件）；
/// 2. 文件名是本应用命名且归属 `target`；
/// 3. 体积不超过编辑缓冲上限（超限不读入内存）。
fn read_snapshot_in(dir: &Path, target: &Path, backup_path: &Path) -> Result<String, ZiEditError> {
    let dir = std::fs::canonicalize(dir).map_err(|e| ZiEditError::ctx("backup dir", e))?;
    let file =
        std::fs::canonicalize(backup_path).map_err(|e| ZiEditError::ctx("backup snapshot", e))?;
    let name = file
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    if file.parent() != Some(dir.as_path())
        || !owned_backup_name(&name)
        || !name.starts_with(&backup_prefix(target))
    {
        return Err(ZiEditError::Msg(
            "BACKUP_NOT_OWNED: snapshot does not belong to this file".into(),
        ));
    }
    let meta = std::fs::metadata(&file)?;
    if meta.len() > SNAPSHOT_READ_LIMIT {
        return Err(ZiEditError::TooLarge);
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    std::fs::File::open(&file)?
        .take(SNAPSHOT_READ_LIMIT + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > SNAPSHOT_READ_LIMIT {
        return Err(ZiEditError::TooLarge);
    }
    let encoding_name = encoding::detect(&file)
        .map_err(|e| ZiEditError::Msg(e.to_string()))?
        .name;
    let (text, _) = encoding::decode(&bytes, &encoding_name);
    Ok(text)
}

/// 列出某个文件的本地历史快照（滚动备份映射；只读）。目录不存在或没有备份返回空数组。
#[tauri::command]
pub async fn backup_list_for_file(
    app: tauri::AppHandle,
    path: String,
) -> Result<Vec<BackupSnapshotInfo>, ZiEditError> {
    crate::paths::reject_device_path(&path)?;
    let dir = backups_dir(&app);
    tauri::async_runtime::spawn_blocking(move || list_snapshots_in(&dir, Path::new(&path)))
        .await
        .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 只读读取一份快照的文本内容（预览 / 恢复确认用）；只接受本应用为 `target_path` 生成的备份。
#[tauri::command]
pub async fn backup_read_snapshot(
    app: tauri::AppHandle,
    target_path: String,
    backup_path: String,
) -> Result<String, ZiEditError> {
    crate::paths::reject_device_path(&target_path)?;
    crate::paths::reject_device_path(&backup_path)?;
    let dir = backups_dir(&app);
    tauri::async_runtime::spawn_blocking(move || {
        read_snapshot_in(&dir, Path::new(&target_path), Path::new(&backup_path))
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

/// 备份目录路径（设置面板「打开备份目录」用；自定义目录已校验）
#[tauri::command]
pub fn backup_dir(app: tauri::AppHandle) -> Result<String, ZiEditError> {
    Ok(storage_stats::display_path(&backups_dir(&app)))
}

/// 备份目录统计：真实生效路径、存在性、是否自定义、严格白名单备份文件数与占用。
#[tauri::command]
pub async fn backup_stats(app: tauri::AppHandle) -> Result<StorageDirStats, ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        let (dir, is_custom) = backups_dir_with_custom(&app);
        Ok(storage_stats::dir_stats(&dir, is_custom, owned_backup_name))
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 一键清空历史备份：目录经 `resolve_backup_dir` 重新裁决（非法自定义目录已回退默认），
/// 单层非递归、跳过符号链接与目录，仅删严格 `owned_backup_name`，绝不泛删普通 `*.bak`。
#[tauri::command]
pub async fn backup_clear_all(app: tauri::AppHandle) -> Result<ClearDirResult, ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        let (dir, _) = backups_dir_with_custom(&app);
        Ok(storage_stats::clear_owned_files(
            &dir,
            owned_backup_name,
            |_| false,
        ))
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 安全创建当前生效的备份目录并返回可展示的规范路径
/// （「备份目录不存在」引导对话框的「立即创建并打开」）。
#[tauri::command]
pub fn backup_ensure_dir(app: tauri::AppHandle) -> Result<String, ZiEditError> {
    let dir = backups_dir(&app);
    std::fs::create_dir_all(&dir)?;
    Ok(std::fs::canonicalize(&dir)
        .map(|canonical| storage_stats::display_path(&canonical))
        .unwrap_or_else(|_| storage_stats::display_path(&dir)))
}

/// 设置面板即时校验自定义快照 / 备份目录：薄封装 `paths::validate_storage_dir`，
/// 拒绝盘符根 / 系统目录 / 设备路径 / 普通文件，返回规范化可展示路径。
#[tauri::command]
pub fn validate_user_dir(path: String) -> Result<String, ZiEditError> {
    crate::paths::validate_storage_dir(&path).map(|resolved| storage_stats::display_path(&resolved))
}

// ---- 轻量运行日志治理（去噪 / 防熵增 / 安全清空）----

/// 日志文件名主干：与 tauri-plugin-log 2.10.1 的命名严格一致——
/// `TargetKind::LogDir { file_name: None }` 取 `app.package_info().name`
/// （即 tauri.conf.json 的 `productName`，缺省才回退 Cargo 包名），写入 `<name>.log`；
/// 轮转文件为 `<name>_<日期>.log`，撞名备份为 `.log.bak`。
fn log_file_stem(app: &tauri::AppHandle) -> String {
    app.package_info().name.clone()
}

/// 日志目录裁决：持久化 `settings.logDir` 经 `paths::validate_storage_dir` 校验，
/// 合法则返回自定义路径，空/非法/不存在回落 OS 默认 `app_log_dir()`。
fn resolve_log_dir(default_dir: &Path, setting: Option<&str>) -> (PathBuf, bool) {
    match setting.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => match crate::paths::validate_storage_dir(raw) {
            Ok(dir) => (dir, true),
            Err(err) => {
                log::warn!("[ZiEdit] 自定义日志目录无效（{raw}），回落默认目录：{err}");
                (default_dir.to_path_buf(), false)
            }
        },
        None => (default_dir.to_path_buf(), false),
    }
}

pub(crate) fn effective_log_dir(app: &tauri::AppHandle) -> Result<(PathBuf, bool), ZiEditError> {
    use tauri::Manager;
    let default_dir = app
        .path()
        .app_log_dir()
        .map_err(|e| ZiEditError::Msg(format!("app_log_dir: {e}")))?;
    let settings = settings_snapshot(app.clone());
    Ok(resolve_log_dir(
        &default_dir,
        settings.get("logDir").and_then(|v| v.as_str()),
    ))
}

/// 白名单：活跃 `<stem>.log` 与轮转 `<stem>_*.log` / `<stem>_*.log.bak`（非递归）。
fn owned_log_name(name: &str, stem: &str) -> bool {
    let rotated_prefix = format!("{stem}_");
    name == format!("{stem}.log")
        || name
            .strip_prefix(&rotated_prefix)
            .is_some_and(|rest| rest.ends_with(".log") || rest.ends_with(".log.bak"))
}

fn log_stats_in(dir: &Path, stem: &str, is_custom: bool) -> StorageDirStats {
    storage_stats::dir_stats(dir, is_custom, |name| owned_log_name(name, stem))
}

/// 原地截断活跃日志：插件以 `append(true)` 持有句柄，`remove_file` 在 Windows 会留下
/// DELETE_PENDING 墓碑；`write(true)` + `set_len(0)` 既清空内容又不产生 `\0` 空洞。
/// 只接受普通文件（符号链接 / 目录拒绝，绝不跟随链接）。
fn truncate_active_log(path: &Path) -> std::io::Result<u64> {
    let meta = std::fs::symlink_metadata(path)?;
    if !meta.file_type().is_file() {
        return Err(std::io::Error::other("not a regular file"));
    }
    let len = meta.len();
    let file = std::fs::OpenOptions::new().write(true).open(path)?;
    file.set_len(0)?;
    file.sync_all()?;
    Ok(len)
}

/// 清空日志目录：历史轮转文件直接删除，活跃文件原地截断。
/// 任何 IO 失败都只记 warn 并返回已完成的清理结果，绝不阻断主流程。
fn log_clear_in(dir: &Path, stem: &str) -> ClearDirResult {
    let mut out = ClearDirResult::default();
    let active = format!("{stem}.log");
    let Ok(rd) = std::fs::read_dir(dir) else {
        return out;
    };
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(meta) = std::fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if !meta.file_type().is_file() {
            continue;
        }
        if name == active {
            match truncate_active_log(&entry.path()) {
                Ok(freed) => {
                    out.cleared_files += 1;
                    out.freed_bytes += freed;
                }
                Err(err) => log::warn!("[ZiEdit] 截断活跃日志失败：{err}"),
            }
        } else if owned_log_name(&name, stem) {
            let len = meta.len();
            match std::fs::remove_file(entry.path()) {
                Ok(()) => {
                    out.cleared_files += 1;
                    out.freed_bytes += len;
                }
                Err(err) => log::warn!("[ZiEdit] 删除历史日志失败：{err}"),
            }
        } else {
            out.skipped_other_files += 1;
        }
    }
    out
}

/// 日志目录统计（仅白名单文件；失败返回 Err 由前端提示，不影响其它流程）。
#[tauri::command]
pub fn log_stats(app: tauri::AppHandle) -> Result<StorageDirStats, String> {
    let (dir, is_custom) = effective_log_dir(&app).map_err(|e| e.to_string())?;
    Ok(log_stats_in(&dir, &log_file_stem(&app), is_custom))
}

/// 一键清空日志：先释放活跃文件句柄再原地截断、删除历史轮转；IO 异常降级为部分成功，绝不阻断。
#[tauri::command]
pub fn log_clear(app: tauri::AppHandle) -> Result<ClearDirResult, String> {
    let (dir, _) = match effective_log_dir(&app) {
        Ok(pair) => pair,
        Err(e) => {
            log::warn!("[ZiEdit] 解析日志目录失败，跳过清理：{e}");
            return Ok(ClearDirResult::default());
        }
    };
    crate::app_log::release_handle_if_in(&dir);
    Ok(log_clear_in(&dir, &log_file_stem(&app)))
}

/// 返回日志目录真实路径并在缺失时安全创建（供设置 / 关于页「打开日志目录」）。
#[tauri::command]
pub fn log_open_dir(app: tauri::AppHandle) -> Result<String, String> {
    let (dir, _) = effective_log_dir(&app).map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(storage_stats::display_path(&dir))
}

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

/// base64 标准编码（无外部依赖自实现，字体导入专用）
/// base64（自研实现，零新依赖；hex_bytes 窗口返回与 font_read 共用；s3 上传/取图与
/// image_write 经 base64_decode 往返）
pub fn base64_encode(data: &[u8]) -> String {
    const TBL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        out.push(TBL[(n >> 18) as usize & 63] as char);
        out.push(TBL[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            TBL[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TBL[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

/// 有界 base64 解码的拒绝原因。`TooLarge` 的两个变体载荷都在分配解码缓冲之前得出。
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Base64DecodeError {
    /// 编码长度不是 4 的倍数
    InvalidLength(usize),
    /// 解码后字节数超过上限（估计值或精确值）
    TooLarge(usize),
    /// 字符集或填充非法（文案与历史错误串逐字一致）
    Invalid(String),
}

impl std::fmt::Display for Base64DecodeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidLength(len) => write!(f, "length {len} not multiple of 4"),
            Self::TooLarge(bytes) => write!(f, "decoded size {bytes} exceeds the limit"),
            Self::Invalid(reason) => f.write_str(reason),
        }
    }
}

/// base64 标准解码（自研实现，与 base64_encode 互逆；图床上传路径专用——
/// 前端 FileReader 读图为 base64 过 IPC，Rust 侧解码后走 s3_put_object）。
/// 严格校验：非法字符 / 长度非 4 倍数 / 填充位后仍有数据均报错（防静默截断）。
/// 不设上限；IPC 入口一律改走 [`base64_decode_bounded`]。
pub fn base64_decode(s: &str) -> Result<Vec<u8>, String> {
    base64_decode_bounded(s, usize::MAX).map_err(|e| e.to_string())
}

/// 有界 base64 标准解码：IPC 传入的编码串先过上限预检，再分配解码缓冲——
/// 超限输入不产生任何解码分配。旧路径先全量解码再查上限，渲染层异常传入超大载荷时
/// 峰值占用翻倍。判定顺序：
/// 1. 空串 → 空；
/// 2. 长度非 4 的倍数 → `InvalidLength`；
/// 3. 编码长度超过 `max_decoded_bytes.div_ceil(3) * 4` → `TooLarge`（估计解码字节数）；
/// 4. 按尾块填充算出精确解码长度，超上限 → `TooLarge`（精确值）；
/// 5. 校验填充位置与字符集，按精确长度一次预分配后解码。
pub(crate) fn base64_decode_bounded(
    input: &str,
    max_decoded_bytes: usize,
) -> Result<Vec<u8>, Base64DecodeError> {
    fn val(c: u8) -> Result<u32, Base64DecodeError> {
        match c {
            b'A'..=b'Z' => Ok((c - b'A') as u32),
            b'a'..=b'z' => Ok((c - b'a') as u32 + 26),
            b'0'..=b'9' => Ok((c - b'0') as u32 + 52),
            b'+' => Ok(62),
            b'/' => Ok(63),
            _ => Err(Base64DecodeError::Invalid(format!(
                "invalid base64 character: {}",
                c as char
            ))),
        }
    }
    let bytes = input.as_bytes();
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    if !bytes.len().is_multiple_of(4) {
        return Err(Base64DecodeError::InvalidLength(bytes.len()));
    }
    if bytes.len() > max_decoded_bytes.div_ceil(3).saturating_mul(4) {
        return Err(Base64DecodeError::TooLarge(bytes.len() / 4 * 3));
    }
    // 填充只可能出现在尾块：末 4 字节足以定出精确解码长度
    let tail = &bytes[bytes.len() - 4..];
    let tail_pad = tail.iter().rev().take_while(|&&c| c == b'=').count();
    if tail_pad > 2 || tail[..4 - tail_pad].contains(&b'=') {
        return Err(Base64DecodeError::Invalid("misplaced padding".into()));
    }
    let decoded_len = bytes.len() / 4 * 3 - tail_pad;
    if decoded_len > max_decoded_bytes {
        return Err(Base64DecodeError::TooLarge(decoded_len));
    }
    let mut out = Vec::with_capacity(decoded_len);
    let chunks = bytes.len() / 4;
    for (ci, chunk) in bytes.as_chunks::<4>().0.iter().enumerate() {
        let pad = chunk.iter().filter(|&&c| c == b'=').count();
        if pad > 2 || chunk[..4 - pad].contains(&b'=') {
            return Err(Base64DecodeError::Invalid("misplaced padding".into()));
        }
        // 尾块外的 '=' 都是非法（填充只出现在末块）
        if ci + 1 < chunks && pad > 0 {
            return Err(Base64DecodeError::Invalid(
                "padding in non-final chunk".into(),
            ));
        }
        let n = (val(chunk[0])? << 18)
            | (val(chunk[1])? << 12)
            | if pad < 2 { val(chunk[2])? << 6 } else { 0 }
            | if pad < 1 { val(chunk[3])? } else { 0 };
        out.push((n >> 16) as u8);
        if pad < 2 {
            out.push((n >> 8) as u8);
        }
        if pad < 1 {
            out.push(n as u8);
        }
    }
    Ok(out)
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
        write_new_all(&p, super::create_new_file(&p)?, &bytes)?;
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

const FORMAT_MAX_BYTES: usize = 20 * 1024 * 1024;

/// JSON 只读格式化（async + spawn_blocking：整文解析重排不冻结主线程）
#[tauri::command]
pub async fn format_json(text: String) -> Result<String, ZiEditError> {
    if text.len() > FORMAT_MAX_BYTES {
        return Err(ZiEditError::Msg("TOO_LARGE".into()));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let v: serde_json::Value = serde_json::from_str(&text)
            .map_err(|e| ZiEditError::Msg(format!("JSON parse error: {e}")))?;
        serde_json::to_string_pretty(&v).map_err(ZiEditError::Json)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// XML 只读格式化（quick-xml 流式事件重排缩进；
/// async + spawn_blocking：整文解析重排不冻结主线程
#[tauri::command]
pub async fn format_xml(text: String) -> Result<String, ZiEditError> {
    if text.len() > FORMAT_MAX_BYTES {
        return Err(ZiEditError::Msg("TOO_LARGE".into()));
    }
    tauri::async_runtime::spawn_blocking(move || format_xml_impl(&text))
        .await
        .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

fn format_xml_impl(text: &str) -> Result<String, ZiEditError> {
    use quick_xml::Reader;
    use quick_xml::Writer;
    use quick_xml::events::Event;
    let mut reader = Reader::from_str(text);
    reader.config_mut().trim_text(false);
    let mut out: Vec<u8> = Vec::new();
    let mut writer = Writer::new_with_indent(&mut out, b' ', 2);
    let mut depth: usize = 0;
    let mut pending_text = String::new();
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                flush_text(&mut writer, &mut pending_text)?;
                writer
                    .write_event(Event::Start(e.borrow()))
                    .map_err(|e| ZiEditError::Msg(e.to_string()))?;
                depth += 1;
            }
            Ok(Event::End(e)) => {
                flush_text(&mut writer, &mut pending_text)?;
                depth = depth.saturating_sub(1);
                writer
                    .write_event(Event::End(e.borrow()))
                    .map_err(|e| ZiEditError::Msg(e.to_string()))?;
            }
            Ok(Event::Empty(e)) => {
                flush_text(&mut writer, &mut pending_text)?;
                writer
                    .write_event(Event::Empty(e.borrow()))
                    .map_err(|e| ZiEditError::Msg(e.to_string()))?;
            }
            Ok(Event::Text(t)) => {
                let txt = quick_xml::escape::unescape(t.as_ref())
                    .map_err(|e| ZiEditError::Msg(e.to_string()))?;
                if !txt.trim().is_empty() {
                    pending_text.push_str(trim_indent(&txt));
                }
            }
            Ok(Event::CData(t)) => {
                flush_text(&mut writer, &mut pending_text)?;
                writer
                    .write_event(Event::CData(t))
                    .map_err(|e| ZiEditError::Msg(e.to_string()))?;
            }
            Ok(Event::Comment(t)) => {
                flush_text(&mut writer, &mut pending_text)?;
                writer
                    .write_event(Event::Comment(t))
                    .map_err(|e| ZiEditError::Msg(e.to_string()))?;
            }
            Ok(Event::Decl(t)) => {
                flush_text(&mut writer, &mut pending_text)?;
                writer
                    .write_event(Event::Decl(t))
                    .map_err(|e| ZiEditError::Msg(e.to_string()))?;
            }
            Ok(Event::PI(t)) => {
                flush_text(&mut writer, &mut pending_text)?;
                writer
                    .write_event(Event::PI(t))
                    .map_err(|e| ZiEditError::Msg(e.to_string()))?;
            }
            Ok(Event::GeneralRef(t)) => {
                flush_text(&mut writer, &mut pending_text)?;
                writer
                    .write_event(Event::GeneralRef(t))
                    .map_err(|e| ZiEditError::Msg(e.to_string()))?;
            }
            Ok(Event::DocType(t)) => {
                writer
                    .write_event(Event::DocType(t))
                    .map_err(|e| ZiEditError::Msg(e.to_string()))?;
            }
            Err(e) => return Err(ZiEditError::Msg(format!("XML parse error: {e}"))),
            Ok(Event::Eof) => break,
        }
    }
    flush_text(&mut writer, &mut pending_text)?;
    String::from_utf8(out).map_err(|e| ZiEditError::Msg(e.to_string()))
}

/// 只剥掉含换行的首尾空白（元素之间的缩进）；同一行内与子元素相邻的边界空格属于文本本身
/// （混合内容 `<p>Hello <b>world</b> again</p>`、`<t>Result: </t>`），格式化结果原样保留——
/// 否则词与词、文字与标记会粘连，复制格式化结果就改变了文档内容。
fn trim_indent(txt: &str) -> &str {
    let lead = txt.len() - txt.trim_start().len();
    let body = if txt[..lead].contains(['\n', '\r']) {
        &txt[lead..]
    } else {
        txt
    };
    let tail = body.trim_end().len();
    if body[tail..].contains(['\n', '\r']) {
        &body[..tail]
    } else {
        body
    }
}

fn flush_text<W: std::io::Write>(
    writer: &mut quick_xml::Writer<W>,
    pending: &mut String,
) -> Result<(), ZiEditError> {
    use quick_xml::events::{BytesText, Event};
    if !pending.is_empty() {
        writer
            .write_event(Event::Text(BytesText::new(pending)))
            .map_err(ZiEditError::Io)?;
        pending.clear();
    }
    Ok(())
}

/// 校验和（流式，1MB 缓冲）。async：GB 级文件计算不冻结主线程
#[tauri::command]
pub async fn checksum(path: String, algo: String) -> Result<String, ZiEditError> {
    crate::paths::reject_device_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || checksum_impl(&path, &algo))
        .await
        .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 校验和算法的强类型哈希器：算法在构造时一次性确定，消除下游按字符串
/// 再匹配并以 `unreachable!()` 兜底的不可达分支。
enum ChecksumHasher {
    Crc32(crc32fast::Hasher),
    Md5(md5::Md5),
    Sha1(sha1::Sha1),
    Sha256(sha2::Sha256),
}

impl ChecksumHasher {
    /// 按算法名构造；未支持的算法返回 None（调用侧直接报错，不再兜底）。
    fn new(algo: &str) -> Option<Self> {
        use sha1::Digest as _;
        Some(match algo {
            "crc32" => Self::Crc32(crc32fast::Hasher::new()),
            "md5" => Self::Md5(md5::Md5::new()),
            "sha1" => Self::Sha1(sha1::Sha1::new()),
            "sha256" => Self::Sha256(sha2::Sha256::new()),
            _ => return None,
        })
    }

    fn update(&mut self, buf: &[u8]) {
        use sha1::Digest as _;
        match self {
            Self::Crc32(h) => h.update(buf),
            Self::Md5(h) => h.update(buf),
            Self::Sha1(h) => h.update(buf),
            Self::Sha256(h) => h.update(buf),
        }
    }

    /// 完成计算并输出十六进制摘要（crc32 为 8 位小写补零，其余 40/32/64 位）。
    fn finalize_hex(self) -> String {
        use sha1::Digest as _;
        match self {
            Self::Crc32(h) => format!("{:08x}", h.finalize()),
            Self::Md5(h) => format!("{:x}", h.finalize()),
            Self::Sha1(h) => format!("{:x}", h.finalize()),
            Self::Sha256(h) => format!("{:x}", h.finalize()),
        }
    }
}

fn checksum_impl(path: &str, algo: &str) -> Result<String, ZiEditError> {
    let algo_l = algo.to_lowercase();
    let mut hasher = ChecksumHasher::new(&algo_l).ok_or_else(|| {
        ZiEditError::Msg("Unsupported algorithm; use crc32/md5/sha1/sha256".into())
    })?;
    let mut f = std::fs::File::open(path)?;
    let mut buf = vec![0u8; 1024 * 1024];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher.finalize_hex())
}

/// 删除到系统回收站（二次确认由 UI 负责）
#[tauri::command]
pub fn delete_to_trash(path: String) -> Result<(), ZiEditError> {
    crate::paths::reject_device_path(&path)?;
    trash::delete(&path).map_err(|e| ZiEditError::Msg(e.to_string()))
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

    /// 强类型哈希器：四种算法与既有字符串分派口径结果一致；未知算法显式 None
    /// 而不是不可达兜底分支。
    #[test]
    fn checksum_hasher_matches_previous_outputs_and_rejects_unknown_algo() {
        use sha1::Digest as _;
        let data = b"hello ziedit";
        let run = |algo: &str| {
            let mut h = ChecksumHasher::new(algo).unwrap();
            h.update(data);
            h.finalize_hex()
        };
        let mut crc = crc32fast::Hasher::new();
        crc.update(data);
        assert_eq!(run("crc32"), format!("{:08x}", crc.finalize()));
        assert!(ChecksumHasher::new("CRC32").is_none());
        assert!(ChecksumHasher::new("xyz").is_none());
        assert_eq!(run("md5"), {
            let mut h = md5::Md5::new();
            h.update(data);
            format!("{:x}", h.finalize())
        });
        assert_eq!(run("sha1"), {
            let mut h = sha1::Sha1::new();
            h.update(data);
            format!("{:x}", h.finalize())
        });
        assert_eq!(run("sha256"), {
            let mut h = sha2::Sha256::new();
            h.update(data);
            format!("{:x}", h.finalize())
        });
        // 分块喂入与一次喂入等价（流式口径）
        let mut h = ChecksumHasher::new("sha256").unwrap();
        h.update(b"hello ");
        h.update(b"ziedit");
        assert_eq!(h.finalize_hex(), run("sha256"));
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
        drop(super::super::create_new_file(&p).unwrap());
        let err = write_new_all(&p, FailAfter(3), &[0u8; 100]).unwrap_err();
        assert_eq!(err.to_string(), "disk full");
        assert!(!p.exists(), "截断文件不得留在目标名下");
        // 同名重试不撞 Exists
        super::super::create_new_file(&p).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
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
        super::super::file_create(path.clone()).unwrap();
        std::fs::write(&path, b"original").unwrap();
        assert!(matches!(
            super::super::file_create(path),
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
    fn base64_decode_bounded_rejects_before_decoding() {
        use super::{Base64DecodeError as E, base64_decode_bounded as decode};
        let ok = |bytes: &[u8]| Ok(bytes.to_vec());
        // 空串恒放行；恰好等于上限放行（无填充 / 1 个 / 2 个填充各一档）
        assert_eq!(decode("", 0), ok(b""));
        assert_eq!(decode("QUJD", 3), ok(b"ABC"));
        assert_eq!(decode("QUI=", 2), ok(b"AB"));
        assert_eq!(decode("QQ==", 1), ok(b"A"));
        // 编码长度预检：超过 max_encoded 即拒，载荷为估计值（按满编估算，不扣除填充）
        assert_eq!(decode("QUJDRA==", 3), Err(E::TooLarge(6)));
        assert_eq!(decode("QQ==", 0), Err(E::TooLarge(3)));
        // 编码长度仍在 max_encoded 内，精确解码长度越线：载荷为精确值
        assert_eq!(decode("QUJDREVG", 4), Err(E::TooLarge(6)));
        assert_eq!(decode("QUI=", 1), Err(E::TooLarge(2)));
        // 对齐检查先于上限：超长的非 4 倍数输入报长度而非超限
        assert_eq!(decode("QUJDRA==QUJDRA", 1), Err(E::InvalidLength(14)));
        // 非法字符与填充位置
        assert_eq!(
            decode("QU!D", 1024),
            Err(E::Invalid("invalid base64 character: !".into()))
        );
        assert_eq!(
            decode("QQ==QUJD", 1024),
            Err(E::Invalid("padding in non-final chunk".into()))
        );
        assert_eq!(
            decode("QUJD====", 1024),
            Err(E::Invalid("misplaced padding".into()))
        );
        assert_eq!(
            decode("Q=JD", 1024),
            Err(E::Invalid("misplaced padding".into()))
        );
    }

    #[test]
    fn base64_decode_bounded_keeps_legacy_error_messages() {
        // 既有 IPC 错误口径不变：无上限解码的文案与有界实现逐字一致
        for bad in [
            "QUJ", "QU!D", "QU=DQUJD", "QQ==QUJD", "QUJD====", "Q=JD", "QQ=A",
        ] {
            assert_eq!(
                super::base64_decode(bad).unwrap_err(),
                super::base64_decode_bounded(bad, usize::MAX)
                    .unwrap_err()
                    .to_string(),
                "{bad}"
            );
        }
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

    #[test]
    fn persistence_transactions_are_mutually_exclusive() {
        let tx = super::super::persistence_lock();
        let (send, recv) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            let _tx = super::super::persistence_lock();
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

    #[test]
    fn checksum_blocking_worker_preserves_digest() {
        let path = std::env::temp_dir().join(format!("ziedit-checksum-abc-{}", std::process::id()));
        std::fs::write(&path, b"abc").unwrap();
        let digest = tauri::async_runtime::block_on(checksum(
            path.to_string_lossy().into_owned(),
            "sha256".into(),
        ))
        .unwrap();
        assert_eq!(
            digest,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        std::fs::remove_file(path).unwrap();
        assert!(
            tauri::async_runtime::block_on(checksum(r"\\.\PhysicalDrive0".into(), "sha256".into()))
                .is_err()
        );
    }

    #[test]
    fn settings_load_normalizes_non_object_to_empty_object() {
        // 缺失 settings.json 时 load_or_default::<Value> 给 Null
        assert_eq!(
            settings_value_or_object(serde_json::Value::Null),
            serde_json::json!({})
        );
        // 正常对象原样保留
        assert_eq!(
            settings_value_or_object(serde_json::json!({ "fontSize": 14 })),
            serde_json::json!({ "fontSize": 14 })
        );
        // 坏文件：非对象值（标量 / 字符串 / 数组）一律归一为空对象，启动按出厂默认起步并自愈
        for bad in [
            serde_json::json!(3),
            serde_json::json!("{\"fontSize\":14}"),
            serde_json::json!([1, 2]),
            serde_json::json!(true),
        ] {
            assert_eq!(settings_value_or_object(bad), serde_json::json!({}));
        }
    }

    /// 保存只接受 JSON 对象：非对象值在落盘之前拒绝，不留下让下次启动读不回对象的坏文件
    #[test]
    fn settings_save_rejects_non_object() {
        assert!(require_settings_object(&serde_json::json!({ "fontSize": 14 })).is_ok());
        for bad in [
            serde_json::json!("{\"a\":1}"),
            serde_json::json!(7),
            serde_json::json!([1]),
            serde_json::Value::Null,
        ] {
            assert_eq!(
                require_settings_object(&bad).unwrap_err().to_string(),
                "SETTINGS_INVALID: settings must be a JSON object"
            );
        }
    }

    #[test]
    fn checksum_empty_file_rejects_invalid_algorithm() {
        let path = std::env::temp_dir().join(format!(
            "ziedit-checksum-empty-{}-{}.tmp",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::File::create_new(&path).unwrap();
        let result = tauri::async_runtime::block_on(checksum(
            path.to_string_lossy().into_owned(),
            "invalid".into(),
        ));
        std::fs::remove_file(path).unwrap();
        assert!(result.is_err());
        assert!(
            result
                .unwrap_err()
                .to_string()
                .contains("Unsupported algorithm")
        );
    }

    #[test]
    fn format_json_pretty() {
        let out =
            tauri::async_runtime::block_on(format_json(r#"{"a":1,"b":[1,2]}"#.into())).unwrap();
        assert!(out.contains("\n  \"a\": 1"));
    }

    #[test]
    fn format_xml_pretty() {
        let out =
            tauri::async_runtime::block_on(format_xml("<root><a>1</a><b><c/></b></root>".into()))
                .unwrap();
        assert!(out.contains("<root>\n  <a>1</a>"), "got: {}", out);
        assert!(out.contains("<c/>"), "self-closing preserved: {}", out);
    }

    #[test]
    fn format_xml_rejects_broken() {
        assert!(tauri::async_runtime::block_on(format_xml("<a><b></a>".into())).is_err());
    }

    #[test]
    fn format_xml_keeps_boundary_spaces_of_mixed_content() {
        let out = tauri::async_runtime::block_on(format_xml(
            "<p>Hello <b>world</b> again</p><t>Result: </t><a>\n  x\n</a>".into(),
        ))
        .unwrap();
        assert!(
            out.contains("<p>Hello <b>world</b> again</p>"),
            "混合内容的边界空格属于文本：{out}"
        );
        assert!(
            out.contains("<t>Result: </t>"),
            "行内尾部空格属于文本：{out}"
        );
        assert!(
            out.contains("<a>x</a>"),
            "跨行的首尾空白仍按缩进剥掉：{out}"
        );
    }
}

// ---- 设置 ----

/// 读取侧：设置只认 JSON 对象。settings.json 缺失时 `load_or_default::<Value>` 给 `Value::Null`
/// （`serde_json::Value` 的 `Default` 是 Null）；文件损坏成非对象（标量 / 数组 / 整份被写成字符串）
/// 同样归一为空对象——前端按出厂默认起步，下一次保存即自愈。原样透传非对象值会让启动序列在读取
/// 字段时抛 TypeError，窗口停在空白且每次启动都复现。
fn settings_value_or_object(v: serde_json::Value) -> serde_json::Value {
    match v {
        object @ serde_json::Value::Object(_) => object,
        _ => serde_json::json!({}),
    }
}

/// 写入侧的形状校验：调用方误传字符串 / 标量时在落盘之前拒绝，不留下让下次启动读不回对象的坏文件。
fn require_settings_object(settings: &serde_json::Value) -> Result<(), ZiEditError> {
    if settings.is_object() {
        Ok(())
    } else {
        Err(ZiEditError::Msg(
            "SETTINGS_INVALID: settings must be a JSON object".into(),
        ))
    }
}

/// 内部只读快照（备份目录 / 导出图床 / 恢复目录 / 托盘语言等后台读取）：读取失败按空对象处理，
/// 调用方各自有默认值。对外的 `settings_load` 命令则把读取失败原样报错（见其注释）。
pub(crate) fn settings_snapshot(app: tauri::AppHandle) -> serde_json::Value {
    let dir = match crate::paths::config_dir(&app) {
        Ok(d) => d,
        Err(_) => return serde_json::json!({}),
    };
    settings_value_or_object(crate::store::load_or_default(&crate::store::config_file(
        &dir,
        "settings.json",
    )))
}

#[tauri::command]
pub fn settings_load(app: tauri::AppHandle) -> Result<serde_json::Value, ZiEditError> {
    let dir = crate::paths::config_dir(&app)?;
    // 读取失败（权限 / 共享冲突等）原样报错，交前端决定回落与后续写回——不在此吞成空对象，
    // 否则「读不到」与「尚无设置文件」对前端无从区分。
    Ok(settings_value_or_object(crate::store::load(
        &crate::store::config_file(&dir, "settings.json"),
    )?))
}

#[tauri::command]
pub fn settings_save(
    app: tauri::AppHandle,
    mut settings: serde_json::Value,
) -> Result<(), ZiEditError> {
    let dir = crate::paths::config_dir(&app)?;
    let _tx = super::persistence_lock();
    require_settings_object(&settings)?;
    // 纵深防御：无论前端哪条路径写入 settings.json，后端一律剥离遗留明文凭据字段 s3Credentials
    if let Some(map) = settings.as_object_mut() {
        map.remove("s3Credentials");
    }
    crate::store::save_limited(
        &crate::store::config_file(&dir, "settings.json"),
        &settings,
        8 * 1024 * 1024,
    )?;
    // 日志目录变更后即时热切换写入流，无需重启应用
    if let Ok((next_log_dir, _)) = effective_log_dir(&app) {
        crate::app_log::set_dir(next_log_dir);
    }
    Ok(())
}

#[cfg(test)]
mod backup_tests {
    use super::{
        ZiEditError, backup_roll_to, file_signature, owned_backup_name, resolve_backup_dir,
        system_time_millis, text_save_impl,
    };
    use std::path::PathBuf;
    use std::time::SystemTime;

    fn write(p: &PathBuf, s: &str) {
        std::fs::write(p, s).unwrap();
    }

    #[test]
    fn roll_keeps_n_and_rotates() {
        let dir = std::env::temp_dir().join("ZiEdit-backup-test-roll");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("a.txt");
        write(&f, "v1");
        backup_roll_to(&dir, &f, 2).unwrap();
        write(&f, "v2");
        backup_roll_to(&dir, &f, 2).unwrap();
        write(&f, "v3");
        backup_roll_to(&dir, &f, 2).unwrap();
        // .1 = 最近一次写盘前的内容（v2），.2 = v1，v0 不存在
        let files: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok().map(|x| x.file_name().to_string_lossy().to_string()))
            .filter(|n| n.ends_with(".bak"))
            .collect();
        assert_eq!(
            files.len(),
            2,
            "keep=2 should keep exactly 2 backups: {files:?}"
        );
        // 滚动语义：.1 = 最近一次写盘前内容（v3 已落盘待下次），.2 = 再前一次（v2）
        assert_eq!(std::fs::read_to_string(get(&dir, 1)).unwrap(), "v3");
        assert_eq!(std::fs::read_to_string(get(&dir, 2)).unwrap(), "v2");
    }

    #[test]
    fn roll_failure_is_err_not_silent_rust05() {
        // 目录被同名文件占据时 create_dir_all 失败必须返回 Err——
        // 不能 let _ = 吞掉，否则保存照常、备份静默缺失（ADR 012 保护失效不可观测）。
        let dir = std::env::temp_dir().join("ZiEdit-backup-test-err");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let blocked = dir.join("blocked"); // 同名文件挡住目录创建
        write(&blocked, "x");
        let f = dir.join("b.txt");
        write(&f, "v1");
        let err = backup_roll_to(&blocked, &f, 2).unwrap_err().to_string();
        assert!(
            !err.contains(&blocked.to_string_lossy().to_string()),
            "backup 错误信息不得带用户路径：{err}"
        );
    }

    /// 复制失败时既有的备份链原封不动：keep=1 时唯一的 .1 不会被先删后补成零份
    #[test]
    #[cfg(windows)]
    fn failed_copy_keeps_existing_generations() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = std::env::temp_dir().join("ZiEdit-backup-test-copyfail");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("c.txt");
        write(&f, "v1");
        backup_roll_to(&dir, &f, 1).unwrap();
        assert_eq!(std::fs::read_to_string(get(&dir, 1)).unwrap(), "v1");
        write(&f, "v2");
        // 独占打开源文件：复制失败
        let guard = std::fs::OpenOptions::new()
            .write(true)
            .share_mode(0)
            .open(&f)
            .unwrap();
        assert!(backup_roll_to(&dir, &f, 1).is_err());
        drop(guard);
        assert_eq!(
            std::fs::read_to_string(get(&dir, 1)).unwrap(),
            "v1",
            "既有备份保留"
        );
        let leftovers: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "不留临时文件：{leftovers:?}");
        // 占用解除后下一次滚动照常前进
        backup_roll_to(&dir, &f, 1).unwrap();
        assert_eq!(std::fs::read_to_string(get(&dir, 1)).unwrap(), "v2");
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn get(dir: &PathBuf, k: u32) -> PathBuf {
        let mut found = None;
        for e in std::fs::read_dir(dir).unwrap() {
            let n = e.unwrap().file_name().to_string_lossy().to_string();
            if n.ends_with(&format!(".{}.bak", k)) {
                found = Some(dir.join(n));
            }
        }
        found.unwrap()
    }

    #[test]
    fn roll_zero_or_missing_noop() {
        let dir = std::env::temp_dir().join("ZiEdit-backup-test-noop");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("b.txt");
        write(&f, "x");
        backup_roll_to(&dir, &f, 0).unwrap();
        assert!(backup_roll_to(&dir, &dir.join("missing.txt"), 3).is_ok());
        let baks: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok().map(|x| x.file_name().to_string_lossy().to_string()))
            .filter(|n| n.ends_with(".bak"))
            .collect();
        assert!(
            baks.is_empty(),
            "keep=0 and missing source should produce no backups: {baks:?}"
        );
    }

    /// 超过 32 MiB（旧 SAVE_MAX_BYTES）的正文可另存导出：会话能持有的超限草稿（唯一副本）
    /// 必须能经 text_save 落盘取回；落盘字节与编码后长度一致。
    #[test]
    fn oversized_draft_content_exports_via_text_save() {
        let dir = std::env::temp_dir().join(format!(
            "ZiEdit-save-oversize-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("big-draft.txt");
        // 33MiB：超过旧 32MiB 上限、远低于现行 256MiB 会话上限
        let content = "x".repeat(33 * 1024 * 1024);
        let stat = text_save_impl(
            path.to_str().unwrap(),
            content.clone(),
            "UTF-8",
            None,
            None,
            None,
        )
        .expect("oversized draft must export");
        assert_eq!(stat.len, content.len() as u64);
        assert_eq!(std::fs::read(&path).unwrap().len(), content.len());
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// 超过保存上限（= 会话上限 256MiB）显式拒绝且原文件不动：上限仍拦截无界 IPC 字符串。
    #[test]
    fn text_save_over_cap_is_rejected_and_keeps_original() {
        let dir = std::env::temp_dir().join(format!(
            "ZiEdit-save-overcap-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("overcap.txt");
        std::fs::write(&path, b"keep").unwrap();
        let content = "x".repeat((crate::commands::misc::SAVE_MAX_BYTES + 1) as usize);
        let err =
            text_save_impl(path.to_str().unwrap(), content, "UTF-8", None, None, None).unwrap_err();
        assert!(matches!(err, ZiEditError::TooLarge));
        assert_eq!(std::fs::read(&path).unwrap(), b"keep");
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// 会话能持有的超限草稿跨重启保留：sealed session 写/读往返，>32MiB draftContent 不丢、
    /// 不被会话上限（256MiB）拒绝——这是「只读保留、可另存导出」合同里“保留”一环的真实落盘验证。
    #[test]
    fn oversized_draft_survives_sealed_session_roundtrip() {
        use crate::commands::recovery::{SealedJson, read_sealed_json, write_sealed_json};
        use crate::commands::{SessionState, TabState};
        use crate::kind_detect::ViewRoute;
        let dir = std::env::temp_dir().join(format!(
            "ZiEdit-session-oversize-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let file = crate::store::config_file(&dir, "session.json");
        let draft = "m".repeat(33 * 1024 * 1024);
        let session = SessionState {
            tabs: vec![TabState {
                path: "draft://1".into(),
                route: ViewRoute::Text,
                language: Some("Markdown".into()),
                scroll: 0.0,
                bookmarks: vec![],
                draft_content: Some(draft.clone()),
                route_locked: false,
                md_mode: Some("wysiwyg".into()),
                wrap: None,
            }],
            active_index: 0,
        };
        write_sealed_json(&file, &session, 256 * 1024 * 1024)
            .expect("session with oversized draft must persist");
        let back: SessionState = match read_sealed_json(&file, 256 * 1024 * 1024) {
            SealedJson::Value(s) => s,
            other => panic!("sealed session must reload, got {other:?}"),
        };
        assert_eq!(back.tabs[0].draft_content.as_deref(), Some(draft.as_str()));
        assert_eq!(back.tabs[0].md_mode.as_deref(), Some("wysiwyg"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn expected_baseline_rejects_external_rewrite() {
        let dir = std::env::temp_dir().join(format!(
            "ZiEdit-save-baseline-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("baseline.txt");
        std::fs::write(&path, b"opened").unwrap();
        let signature = file_signature(&path).unwrap().unwrap();
        std::fs::write(&path, b"external").unwrap();
        let error = text_save_impl(
            path.to_str().unwrap(),
            "local".into(),
            "UTF-8",
            Some(0),
            Some((
                signature.len,
                system_time_millis(signature.modified.unwrap()),
            )),
            None,
        );
        assert!(matches!(error, Err(ZiEditError::ExternalChanged)));
        assert_eq!(std::fs::read(&path).unwrap(), b"external");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn signature_changes_when_file_grows() {
        let dir = std::env::temp_dir().join("ZiEdit-save-signature-test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("grow.txt");
        std::fs::write(&p, b"one").unwrap();
        let before = file_signature(&p).unwrap();
        std::fs::write(&p, b"one-two").unwrap();
        let after = file_signature(&p).unwrap();
        assert_ne!(before, after);
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// 严格历史备份命名矩阵：只认 `{16位小写hex}.{非空原名}.{k>=1}.bak`
    #[test]
    fn owned_backup_name_matrix() {
        for name in [
            "0123456789abcdef.doc.txt.1.bak",
            "0123456789abcdef.a.2.bak",
            "fedcba9876543210.中文 文件名.10.bak",
            "0000000000000000.x.y.z.3.bak",
        ] {
            assert!(owned_backup_name(name), "{name}");
        }
        for name in [
            "notes.bak",
            "my.bak",
            "0123456789abcdef.bak",         // 缺原文件名段
            "x.1.bak",                      // tag 非 16 位
            "0123456789ABCDEF.a.1.bak",     // 大写 hex 不认
            "0123456789abcdeg.a.1.bak",     // 非 hex
            "0123456789abcdef.a.0.bak",     // k=0
            "0123456789abcdef.a.-1.bak",    // 非正整数
            "0123456789abcdef.a.1.BAK",     // 后缀大小写不认
            "0123456789abcdef..1.bak",      // 原文件名为空
            "0123456789abcdef.a.1.bak.tmp", // 非 .bak 结尾
            "0123456789abcdef.a.1",         // 无后缀
            "short.a.1.bak",
        ] {
            assert!(!owned_backup_name(name), "{name}");
        }
    }

    /// 自定义备份目录经 validate_storage_dir：合法普通目录生效，空/非法回退默认
    #[test]
    fn resolve_backup_dir_validates_custom_or_falls_back() {
        let root = crate::paths::storage_test_dir("backup-dir");
        let base = root.join("config");
        let custom = root.join("user backups");
        std::fs::create_dir_all(&custom).unwrap();
        let (dir, is_custom) = resolve_backup_dir(&base, custom.to_str());
        assert!(is_custom);
        assert_eq!(dir, std::fs::canonicalize(&custom).unwrap());
        for setting in [
            Some(if cfg!(windows) { r"C:\" } else { "/" }),
            Some("  "),
            None,
        ] {
            let (dir, is_custom) = resolve_backup_dir(&base, setting);
            assert!(!is_custom, "{setting:?}");
            assert_eq!(dir, base.join("backups"), "{setting:?}");
        }
        #[cfg(windows)]
        if let Ok(system) = std::env::var("SystemRoot") {
            let (dir, is_custom) = resolve_backup_dir(&base, Some(system.as_str()));
            assert!(!is_custom);
            assert_eq!(dir, base.join("backups"));
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    /// 文本保存走生效备份目录：backup_keep=0 不写任何备份；keep=1 备份落到自定义目录
    #[test]
    fn text_save_honours_backup_dir_and_zero_keep_writes_none() {
        let root = std::env::temp_dir().join(format!(
            "ZiEdit-backup-save-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let custom = root.join("custom-backups");
        let file = root.join("doc.txt");
        std::fs::write(&file, b"v1").unwrap();
        let save = |content: &str, keep: u32| {
            text_save_impl(
                file.to_str().unwrap(),
                content.into(),
                "UTF-8",
                Some(keep),
                None,
                Some(&custom),
            )
            .unwrap();
        };
        save("v2", 0);
        assert!(!custom.exists(), "backup_keep=0 不得创建或写入备份目录");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "v2");
        save("v3", 1);
        let backups: Vec<String> = std::fs::read_dir(&custom)
            .unwrap()
            .filter_map(|e| e.ok().map(|x| x.file_name().to_string_lossy().into_owned()))
            .filter(|n| n.ends_with(".bak"))
            .collect();
        assert_eq!(backups.len(), 1, "{backups:?}");
        assert!(owned_backup_name(&backups[0]), "{backups:?}");
        assert_eq!(
            std::fs::read_to_string(custom.join(&backups[0])).unwrap(),
            "v2",
            "备份内容应为写前版本"
        );
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "v3");
        std::fs::remove_dir_all(root).unwrap();
    }

    /// 混放用户文件 / 普通 .bak / 目录 / 符号链接时清空备份零误删
    #[test]
    fn backup_clear_only_owned_names() {
        let root = std::env::temp_dir().join(format!(
            "ZiEdit-backup-clear-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let dir = root.join("mixed");
        std::fs::create_dir_all(&dir).unwrap();
        for name in [
            "0123456789abcdef.doc.txt.1.bak",
            "fedcba9876543210.notes.md.2.bak",
        ] {
            std::fs::write(dir.join(name), b"backup").unwrap();
        }
        for name in [
            "notes.txt",
            "my.bak",
            "notes.bak",
            "0123456789abcdef.bak",
            "x.1.bak",
        ] {
            std::fs::write(dir.join(name), b"user").unwrap();
        }
        std::fs::create_dir(dir.join("sub")).unwrap();
        let outside = root.join("outside.txt");
        std::fs::write(&outside, b"secret").unwrap();
        let link = dir.join("1111111111111111.doc.txt.1.bak");
        #[cfg(windows)]
        let linked = std::os::windows::fs::symlink_file(&outside, &link).is_ok();
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(&outside, &link).is_ok();
        #[cfg(not(any(windows, unix)))]
        let linked = false;

        let result = super::storage_stats::clear_owned_files(&dir, owned_backup_name, |_| false);
        assert_eq!(result.cleared_files, 2);
        assert_eq!(result.freed_bytes, 12);
        assert_eq!(result.skipped_other_files, 5);
        assert!(!dir.join("0123456789abcdef.doc.txt.1.bak").exists());
        assert!(!dir.join("fedcba9876543210.notes.md.2.bak").exists());
        for name in [
            "notes.txt",
            "my.bak",
            "notes.bak",
            "0123456789abcdef.bak",
            "x.1.bak",
        ] {
            assert!(dir.join(name).exists(), "{name} 必须保留");
        }
        assert!(dir.join("sub").exists());
        if linked {
            assert!(link.exists(), "符号链接本身不删");
            assert_eq!(std::fs::read(&outside).unwrap(), b"secret");
        } else {
            eprintln!("skip: cannot create symlink in this environment");
        }
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(test)]
mod log_tests {
    use super::*;

    fn fixture(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "ziedit-log-{name}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
    }

    /// 活跃日志被插件以 append(true) 持有：原地截断后继续写入必须从偏移 0 开始，且无 `\0` 空洞。
    #[test]
    fn append_opened_log_truncate_leaves_no_nul_hole() {
        let dir = fixture("truncate");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("ZiEdit.log");
        let mut append = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .unwrap();
        append.write_all(b"old line\n").unwrap();
        append.flush().unwrap();
        assert_eq!(truncate_active_log(&path).unwrap(), 9);
        assert_eq!(std::fs::metadata(&path).unwrap().len(), 0);
        append.write_all(b"new\n").unwrap();
        append.flush().unwrap();
        drop(append);
        assert_eq!(std::fs::read(&path).unwrap(), b"new\n");
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// 仅白名单日志文件纳入统计与清理；无关文件与目录零触碰，活跃日志原地截断。
    #[test]
    fn log_stats_and_clear_only_whitelisted_files() {
        let dir = fixture("whitelist");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("ZiEdit.log"), b"active").unwrap();
        std::fs::write(dir.join("ZiEdit_2026-12-02.log"), b"rotated").unwrap();
        std::fs::write(dir.join("ZiEdit_2026-12-01.log.bak"), b"collision").unwrap();
        for name in ["notes.txt", "other.log", "ZiEdit_notes.txt"] {
            std::fs::write(dir.join(name), b"user").unwrap();
        }
        std::fs::create_dir(dir.join("sub")).unwrap();

        let stats = log_stats_in(&dir, "ZiEdit", false);
        assert!(stats.exists);
        assert!(!stats.is_custom);
        assert_eq!(stats.file_count, 3);
        assert_eq!(stats.total_bytes, 6 + 7 + 9);

        let result = log_clear_in(&dir, "ZiEdit");
        assert_eq!(result.cleared_files, 3);
        assert_eq!(result.freed_bytes, 6 + 7 + 9);
        assert_eq!(result.skipped_other_files, 3);
        assert!(dir.join("ZiEdit.log").exists());
        assert_eq!(std::fs::metadata(dir.join("ZiEdit.log")).unwrap().len(), 0);
        assert!(!dir.join("ZiEdit_2026-12-02.log").exists());
        assert!(!dir.join("ZiEdit_2026-12-01.log.bak").exists());
        for name in ["notes.txt", "other.log", "ZiEdit_notes.txt"] {
            assert!(dir.join(name).exists(), "{name} 必须保留");
        }
        assert!(dir.join("sub").exists());

        // 再次清空：活跃文件已空，仍计一次截断；轮转文件已不存在
        let again = log_clear_in(&dir, "ZiEdit");
        assert_eq!(again.cleared_files, 1);
        assert_eq!(again.freed_bytes, 0);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn log_whitelist_naming_boundaries() {
        for name in ["ZiEdit.log", "ZiEdit_2026-12-02.log", "ZiEdit_x.log.bak"] {
            assert!(owned_log_name(name, "ZiEdit"), "{name}");
        }
        for name in [
            "ZiEdit",
            "ZiEdit.log.tmp",
            "ZiEdit_notes.txt",
            "other.log",
            "notes.txt",
            "ZiEdit_2026-12-02.log.old",
        ] {
            assert!(!owned_log_name(name, "ZiEdit"), "{name}");
        }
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

/// 本地历史快照（滚动备份映射）的边界：只认自己生成的备份、路径锁死在备份目录内、体积上限、恢复走标准保存。
#[cfg(test)]
mod snapshot_tests {
    use super::{
        BackupSnapshotInfo, SNAPSHOT_READ_LIMIT, backup_prefix, list_snapshots_in,
        read_snapshot_in, text_save_impl,
    };
    use crate::error::ZiEditError;
    use std::path::{Path, PathBuf};
    use std::time::{Duration, SystemTime};

    fn scratch(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("ziedit-snapshots-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 连续保存四轮（v1 → v4，保留 3 份）：.1 = v3、.2 = v2、.3 = v1
    fn saved_four_times(root: &Path) -> (PathBuf, PathBuf) {
        let docs = root.join("docs");
        std::fs::create_dir_all(&docs).unwrap();
        let backups = root.join("backups");
        let path = docs.join("notes.md");
        for text in ["v1", "v2", "v3", "v4"] {
            text_save_impl(
                path.to_str().unwrap(),
                text.into(),
                "UTF-8",
                Some(3),
                None,
                Some(&backups),
            )
            .unwrap();
        }
        (path, backups)
    }

    fn indices(snaps: &[BackupSnapshotInfo]) -> Vec<u32> {
        snaps.iter().map(|s| s.index).collect()
    }

    fn error_text(result: Result<String, ZiEditError>) -> String {
        result.err().map(|e| e.to_string()).unwrap_or_default()
    }

    #[test]
    fn backup_prefix_is_stable_and_path_sensitive() {
        // 用正斜杠根路径：三个桌面平台上 Path::file_name 的判定一致（反斜杠在 Unix 上是普通文件名字符）
        let path = Path::new("/docs/a.md");
        let prefix = backup_prefix(path);
        assert_eq!(prefix, backup_prefix(Path::new("/docs/a.md")));
        assert_eq!(prefix, format!("{}.a.md.", &prefix[..16]));
        assert_ne!(prefix, backup_prefix(Path::new("/other/a.md")));
        assert_ne!(prefix, backup_prefix(Path::new("/docs/b.md")));
    }

    #[test]
    fn lists_own_snapshots_and_reads_them() {
        let root = scratch("list");
        let (path, backups) = saved_four_times(&root);
        let snaps = list_snapshots_in(&backups, &path).unwrap();
        assert_eq!(
            indices(&snaps),
            [1, 2, 3],
            "同修改时间按代次升序，最近一次写前版本在前"
        );
        for snap in &snaps {
            assert_eq!(
                Path::new(&snap.backup_path).parent(),
                Some(backups.as_path())
            );
            assert_eq!(snap.size_bytes, 2);
        }
        let text = |k: u32| {
            read_snapshot_in(
                &backups,
                &path,
                Path::new(&snaps[k as usize - 1].backup_path),
            )
            .unwrap()
        };
        assert_eq!(
            (text(1), text(2), text(3)),
            ("v3".into(), "v2".into(), "v1".into())
        );
        // 修改时间更新的快照排到最前
        std::fs::OpenOptions::new()
            .write(true)
            .open(&snaps[2].backup_path)
            .unwrap()
            .set_modified(SystemTime::now() + Duration::from_secs(3_600))
            .unwrap();
        assert_eq!(
            indices(&list_snapshots_in(&backups, &path).unwrap()),
            [3, 1, 2]
        );
    }

    #[test]
    fn ignores_files_the_app_did_not_create() {
        let root = scratch("foreign");
        let (path, backups) = saved_four_times(&root);
        let prefix = backup_prefix(&path);
        for name in [
            "notes.bak",
            "my.bak",
            "notes.md",
            "0123456789abcdef.other.1.bak",
            "0123456789abcdef.1.bak",
            "0123456789abcdef..1.bak",
            "0123456789ABCDEF.notes.1.bak",
        ] {
            std::fs::write(backups.join(name), b"x").unwrap();
        }
        std::fs::write(backups.join(format!("{prefix}0.bak")), b"x").unwrap();
        std::fs::write(backups.join(format!("{prefix}x.bak")), b"x").unwrap();
        std::fs::write(backups.join(format!("{prefix}1.bak.tmp")), b"x").unwrap();
        std::fs::create_dir_all(backups.join(format!("{prefix}9.bak"))).unwrap();
        std::fs::create_dir_all(backups.join("nested")).unwrap();
        std::fs::write(backups.join("nested").join(format!("{prefix}5.bak")), b"x").unwrap();
        assert_eq!(
            indices(&list_snapshots_in(&backups, &path).unwrap()),
            [1, 2, 3],
            "非本应用命名 / 代次非法 / 临时文件 / 目录 / 子目录一律不认"
        );
        assert!(
            list_snapshots_in(&backups, &path.with_file_name("notes.md.bak"))
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn refuses_snapshots_outside_the_backup_dir_or_of_another_file() {
        let root = scratch("traversal");
        let (path, backups) = saved_four_times(&root);
        let newest = list_snapshots_in(&backups, &path).unwrap().remove(0);
        let newest = PathBuf::from(newest.backup_path);
        let name = newest.file_name().unwrap();
        // 目录外的同名文件（内容就是那份快照）：拒
        let elsewhere = root.join("elsewhere");
        std::fs::create_dir_all(&elsewhere).unwrap();
        let smuggled = elsewhere.join(name);
        std::fs::copy(&newest, &smuggled).unwrap();
        assert!(
            error_text(read_snapshot_in(&backups, &path, &smuggled)).contains("BACKUP_NOT_OWNED")
        );
        // 经 .. 折回备份目录的路径仍指向那份快照：放行
        std::fs::create_dir_all(backups.join("nested")).unwrap();
        let dotted = backups.join("nested").join("..").join(name);
        assert_eq!(read_snapshot_in(&backups, &path, &dotted).unwrap(), "v3");
        // 属于别的文件的快照：拒
        let other = path.with_file_name("other.md");
        assert!(
            error_text(read_snapshot_in(&backups, &other, &newest)).contains("BACKUP_NOT_OWNED")
        );
        assert!(read_snapshot_in(&backups, &path, &backups.join("missing.bak")).is_err());
        // 指向目录外文件的符号链接：规范化后父目录不在备份目录内——拒，也不被列举（建不了链接的平台跳过）
        let link = backups.join(format!("{}7.bak", backup_prefix(&path)));
        #[cfg(windows)]
        let linked = std::os::windows::fs::symlink_file(&smuggled, &link);
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(&smuggled, &link);
        if linked.is_ok() {
            assert!(
                error_text(read_snapshot_in(&backups, &path, &link)).contains("BACKUP_NOT_OWNED")
            );
            assert!(!indices(&list_snapshots_in(&backups, &path).unwrap()).contains(&7));
        }
    }

    #[test]
    fn refuses_to_read_snapshots_over_the_edit_limit() {
        let root = scratch("limit");
        let (path, backups) = saved_four_times(&root);
        let prefix = backup_prefix(&path);
        let oversized = backups.join(format!("{prefix}4.bak"));
        std::fs::write(&oversized, vec![b'a'; SNAPSHOT_READ_LIMIT as usize + 1]).unwrap();
        assert_eq!(
            list_snapshots_in(&backups, &path).unwrap()[0].index,
            4,
            "超限快照仍可列出（只留在磁盘，不读入内存）"
        );
        assert!(matches!(
            read_snapshot_in(&backups, &path, &oversized),
            Err(ZiEditError::TooLarge)
        ));
        let exact = backups.join(format!("{prefix}5.bak"));
        std::fs::write(&exact, vec![b'a'; SNAPSHOT_READ_LIMIT as usize]).unwrap();
        assert_eq!(
            read_snapshot_in(&backups, &path, &exact).unwrap().len() as u64,
            SNAPSHOT_READ_LIMIT,
            "恰好等于上限：放行"
        );
    }

    #[test]
    fn restore_goes_through_save_and_keeps_a_backup_of_the_replaced_text() {
        let root = scratch("restore");
        let (path, backups) = saved_four_times(&root);
        let oldest = list_snapshots_in(&backups, &path)
            .unwrap()
            .into_iter()
            .find(|s| s.index == 3)
            .unwrap();
        let restored = read_snapshot_in(&backups, &path, Path::new(&oldest.backup_path)).unwrap();
        assert_eq!(restored, "v1");
        // 恢复 = 走标准保存：写前把被替换的当前版本再滚一份备份
        text_save_impl(
            path.to_str().unwrap(),
            restored,
            "UTF-8",
            Some(3),
            None,
            Some(&backups),
        )
        .unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "v1");
        let snaps = list_snapshots_in(&backups, &path).unwrap();
        assert_eq!(indices(&snaps), [1, 2, 3]);
        let replaced = read_snapshot_in(&backups, &path, Path::new(&snaps[0].backup_path)).unwrap();
        assert_eq!(replaced, "v4", "恢复前的版本可回看");
    }

    #[test]
    fn missing_backup_dir_means_no_snapshots() {
        let root = scratch("missing");
        let snaps = list_snapshots_in(&root.join("absent"), &root.join("a.md")).unwrap();
        assert!(snaps.is_empty());
    }
}
