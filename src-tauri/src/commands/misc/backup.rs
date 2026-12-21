use super::history::{
    Decision, HistoryRef, HistoryResult, HistoryReview, HistoryRevision, Snapshot,
};
use super::*;
use crate::file_engine::{
    change_record::{self, Maintenance, ProtectionPage},
    protection::{self as private, Format, ProtectionStore, now_ms},
    version::FileVersion,
    write_target::WriteTarget,
};
use tauri::Manager;

#[derive(Serialize)]
#[serde(untagged)]
pub enum BackupReadResult {
    Text(String),
    Versioned(Box<Snapshot>),
}

/// 备份目录裁决：持久化 `settings.backupDir` 经 `paths::validate_storage_dir` 校验，
/// 空或非法（盘符根 / 系统目录 / 普通文件 / 设备路径）回退 `<配置目录>/backups` 并记 warn。
/// 返回（生效目录, 是否自定义），所有调用点（文本保存 / CSV 保存 / 打开备份目录 / 统计清理）共用。
pub(super) fn resolve_backup_dir(base: &Path, setting: Option<&str>) -> (PathBuf, bool) {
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
pub(super) fn owned_backup_name(name: &str) -> bool {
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
pub(super) fn backup_prefix(path: &Path) -> String {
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
/// 新一份完整复制并同步后才会轮换。仅用已就绪的下一代替换最旧一份，避免先删再失败。
/// 右移失败立即停止，较新的备份不会覆盖尚未移走的旧版，调用方按普通保存警告处理。
pub(crate) fn backup_roll_to(dir: &Path, path: &Path, keep: u32) -> Result<(), ZiEditError> {
    if keep == 0 || !path.try_exists()? {
        return Ok(());
    }
    std::fs::create_dir_all(dir).map_err(|e| ZiEditError::ctx("backup dir", e))?;
    let prefix = backup_prefix(path);
    let bak = |k: u32| dir.join(format!("{prefix}{k}.bak"));
    let mut staged = crate::store::StagedFile::copy(&bak(1), path)
        .map_err(|e| ZiEditError::ctx("backup copy", e))?;
    // 在改动任一代之前排除目录、链接及不可访问项。
    for k in 1..=keep {
        match std::fs::symlink_metadata(bak(k)) {
            Ok(meta) if !meta.file_type().is_file() => {
                return Err(ZiEditError::Msg(
                    "backup rotate: invalid backup entry".into(),
                ));
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(ZiEditError::ctx("backup inspect", e)),
        }
    }
    for k in (1..keep).rev() {
        let from = bak(k);
        if from.try_exists()? {
            std::fs::rename(from, bak(k + 1)).map_err(|e| ZiEditError::ctx("backup rotate", e))?;
        }
    }
    staged
        .replace(&bak(1))
        .map_err(|e| ZiEditError::ctx("backup rename", e))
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
pub(super) fn list_snapshots_in(
    dir: &Path,
    path: &Path,
) -> Result<Vec<BackupSnapshotInfo>, ZiEditError> {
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
pub(super) fn read_snapshot_in(
    dir: &Path,
    target: &Path,
    backup_path: &Path,
) -> Result<String, ZiEditError> {
    Ok(load_snapshot_in(dir, target, backup_path)?.0)
}

/// 只打开一次，预览、摘要与恢复共享同一份有界原文。不能用轮换路径替代版本。
pub(super) fn load_snapshot_in(
    dir: &Path,
    target: &Path,
    backup_path: &Path,
) -> Result<(String, Vec<u8>, crate::file_engine::version::FileVersion), ZiEditError> {
    let dir = std::fs::canonicalize(dir).map_err(|e| ZiEditError::ctx("backup dir", e))?;
    let not_owned =
        || ZiEditError::Msg("BACKUP_NOT_OWNED: snapshot does not belong to this file".into());
    if !std::fs::symlink_metadata(backup_path)?
        .file_type()
        .is_file()
    {
        return Err(not_owned());
    }
    let file =
        std::fs::canonicalize(backup_path).map_err(|e| ZiEditError::ctx("backup snapshot", e))?;
    let name = file
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(not_owned)?;
    let prefix = backup_prefix(target);
    let index = name
        .strip_prefix(&prefix)
        .and_then(|s| s.strip_suffix(".bak"));
    if file.parent() != Some(dir.as_path())
        || !owned_backup_name(name)
        || !index.is_some_and(|s| s.parse::<u32>().is_ok_and(|i| i > 0))
    {
        return Err(not_owned());
    }
    let mut handle = std::fs::File::open(&file)?;
    let meta = handle.metadata()?;
    if !meta.is_file() {
        return Err(not_owned());
    }
    if meta.len() > SNAPSHOT_READ_LIMIT {
        return Err(ZiEditError::TooLarge);
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    (&mut handle)
        .take(SNAPSHOT_READ_LIMIT + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > SNAPSHOT_READ_LIMIT {
        return Err(ZiEditError::TooLarge);
    }
    let encoding = encoding::detect_bytes(&bytes).name;
    let version = crate::file_engine::version::FileVersion::from_read(
        backup_path,
        &handle,
        &bytes,
        &encoding,
    )?;
    if !std::fs::symlink_metadata(backup_path)?
        .file_type()
        .is_file()
        || std::fs::canonicalize(backup_path)? != file
    {
        return Err(not_owned());
    }
    let (text, lossy) = encoding::decode(&bytes, &encoding);
    if lossy {
        return Err(ZiEditError::Msg(LOSSY_DECODE_SAVE_MESSAGE.into()));
    }
    Ok((text, bytes, version))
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
    with_version: Option<bool>,
) -> Result<BackupReadResult, ZiEditError> {
    crate::paths::reject_device_path(&target_path)?;
    crate::paths::reject_device_path(&backup_path)?;
    let dir = backups_dir(&app);
    tauri::async_runtime::spawn_blocking(move || {
        if with_version.unwrap_or(false) {
            let selected = app.state::<HistoryRegistry>().select(
                &dir,
                Path::new(&target_path),
                Path::new(&backup_path),
                now_ms(),
            )?;
            return Ok(BackupReadResult::Versioned(Box::new(selected)));
        }
        read_snapshot_in(&dir, Path::new(&target_path), Path::new(&backup_path))
            .map(BackupReadResult::Text)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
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

/// 保护目录只取当前应用配置根，不能回退到工作目录或用户的自定义备份目录。
async fn with_protection<T: Send + 'static>(
    app: tauri::AppHandle,
    work: impl FnOnce(&tauri::AppHandle, &Path, &ProtectionStore) -> Result<T, ZiEditError>
    + Send
    + 'static,
) -> Result<T, ZiEditError> {
    let config = crate::paths::config_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        work(&app, &config, &ProtectionStore::new(&config))
    })
    .await
    .map_err(|_| private::failed())?
}

#[tauri::command]
pub async fn history_prepare(
    app: tauri::AppHandle,
    target: String,
    expected_version: FileVersion,
    history_ref: HistoryRef,
    revision: HistoryRevision,
) -> Result<HistoryReview, ZiEditError> {
    with_protection(app, move |app, config, _| {
        app.state::<HistoryRegistry>().prepare(
            config,
            &target,
            &expected_version,
            &history_ref,
            &revision,
            now_ms(),
        )
    })
    .await
}

fn invalidate_document(app: &tauri::AppHandle, path: &str) -> Result<(), ZiEditError> {
    use crate::commands::{csv, text};
    encoding::invalidate_probes(Path::new(path));
    text::invalidate(&app.state::<text::TextRegistry>(), path)?;
    csv::csv_close_impl(&app.state::<csv::CsvRegistry>(), path)
}

#[tauri::command]
pub async fn history_apply(
    app: tauri::AppHandle,
    review_id: String,
    revision: HistoryRevision,
    decision: Decision,
) -> Result<Option<HistoryResult>, ZiEditError> {
    with_protection(app,move |app,config,_|{
        let outcome=app.state::<HistoryRegistry>().apply(config,&review_id,&revision,decision,now_ms);
        if matches!(outcome,Ok(Some(_))) || matches!(&outcome,Err(err) if err.to_string().starts_with("PROTECTION_REVIEW_REQUIRED") || err.to_string().starts_with("EXTERNAL_CHANGED")){
            invalidate_document(app,&revision.path).map_err(|_|private::error("WRITE_UNVERIFIED"))?;
        }
        outcome
    }).await
}

#[tauri::command]
pub async fn protection_list(
    app: tauri::AppHandle,
    target: Option<String>,
    operation_id: Option<String>,
    cursor: Option<usize>,
    limit: Option<usize>,
) -> Result<ProtectionPage, ZiEditError> {
    if let Some(path) = &target {
        crate::paths::reject_device_path(path)?;
    }
    with_protection(app, move |_, _, store| {
        change_record::list(
            store,
            target.as_deref(),
            operation_id.as_deref(),
            cursor.unwrap_or(0),
            limit.unwrap_or(20),
            now_ms(),
        )
    })
    .await
}

#[derive(Serialize)]
pub struct ProtectedContent {
    content: String,
    format: Format,
}

#[tauri::command]
pub async fn protection_read(
    app: tauri::AppHandle,
    operation_id: String,
    target_id: String,
    copy_id: String,
) -> Result<ProtectedContent, ZiEditError> {
    with_protection(app, move |_, _, store| {
        let (copy, bytes) =
            change_record::read_copy(store, &operation_id, &target_id, &copy_id, now_ms())?;
        Ok(ProtectedContent {
            content: copy.decode(&bytes)?,
            format: copy.format,
        })
    })
    .await
}

#[tauri::command]
pub async fn protection_export(
    app: tauri::AppHandle,
    operation_id: String,
    target_id: String,
    copy_id: String,
    destination: String,
    expected_version: FileVersion,
) -> Result<SaveStat, ZiEditError> {
    crate::paths::reject_device_path(&destination)?;
    with_protection(app, move |app, _, store| {
        let (copy, bytes) =
            change_record::read_copy(store, &operation_id, &target_id, &copy_id, now_ms())?;
        if expected_version.parent_id == crate::file_engine::version::path_id(&store.root)? {
            return Err(private::error("INVALID_WRITE_TARGET"));
        }
        let receipt = WriteTarget::new(
            Path::new(&destination),
            expected_version,
            Some(Path::new(&copy.target)),
        )
        .with_output_encoding(&copy.format.encoding)
        .commit(&bytes, || Ok(()), || false)?;
        invalidate_document(app, &destination).map_err(|_| private::error("WRITE_UNVERIFIED"))?;
        let version = receipt.version;
        Ok(SaveStat {
            len: version.len,
            modified_ms: version.modified_ms,
            version,
            warnings: if receipt.cleanup_failed {
                vec!["TEMP_CLEANUP_FAILED"]
            } else {
                vec![]
            },
        })
    })
    .await
}

#[tauri::command]
pub async fn protection_cleanup(app: tauri::AppHandle) -> Result<Maintenance, ZiEditError> {
    with_protection(app, |_, _, store| change_record::cleanup(store, now_ms())).await
}

#[tauri::command]
pub async fn change_resolve(
    app: tauri::AppHandle,
    operation_id: String,
    target_id: String,
    expected_version: FileVersion,
    confirmed: bool,
) -> Result<Maintenance, ZiEditError> {
    with_protection(app, move |_, _, store| {
        change_record::resolve(
            store,
            &operation_id,
            &target_id,
            &expected_version,
            confirmed,
            now_ms(),
        )
    })
    .await
}

/// 启动立即核对；挂起后恢复及常驻期间定时重查。访问入口另行按实际时钟判断到期。
pub(crate) fn start_protection_maintenance(app: &tauri::AppHandle) {
    let Ok(config) = crate::paths::config_dir(app) else {
        log::warn!("PROTECTION_RECORD_FAILED");
        return;
    };
    let store = ProtectionStore::new(&config);
    if let Err(err)=std::thread::Builder::new().name("protection-cleanup".into()).spawn(move ||loop{
        if !matches!(change_record::cleanup(&store,now_ms()),Ok(status) if status.errors.is_empty()){
            log::warn!("PROTECTION_CLEANUP_FAILED");
        }
        std::thread::sleep(std::time::Duration::from_secs(60));
    }){log::warn!("PROTECTION_CLEANUP_FAILED: {err}");}
}
