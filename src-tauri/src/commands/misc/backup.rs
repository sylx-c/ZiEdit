use super::*;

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
