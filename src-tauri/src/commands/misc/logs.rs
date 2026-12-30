use super::*;

// ---- 轻量运行日志治理（去噪 / 防熵增 / 安全清空）----

/// 日志文件名继续使用产品名，兼容此前写入的文件。
/// `app.package_info().name` 默认取 `productName`，写入 `<name>.log`；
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

/// 原地截断活跃日志：日志器以 `append(true)` 持有句柄，`remove_file` 在 Windows 会留下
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
pub async fn log_stats(app: tauri::AppHandle) -> Result<StorageDirStats, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (dir, is_custom) = effective_log_dir(&app).map_err(|e| e.to_string())?;
        Ok(log_stats_in(&dir, &log_file_stem(&app), is_custom))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 一键清空日志：先释放活跃文件句柄再原地截断、删除历史轮转；IO 异常降级为部分成功，绝不阻断。
#[tauri::command]
pub async fn log_clear(app: tauri::AppHandle) -> Result<ClearDirResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (dir, _) = match effective_log_dir(&app) {
            Ok(pair) => pair,
            Err(e) => {
                log::warn!("[ZiEdit] 解析日志目录失败，跳过清理：{e}");
                return Ok(ClearDirResult::default());
            }
        };
        crate::app_log::release_handle_if_in(&dir);
        Ok(log_clear_in(&dir, &log_file_stem(&app)))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 返回日志目录真实路径并在缺失时安全创建（供设置 / 关于页「打开日志目录」）。
#[tauri::command]
pub async fn log_open_dir(app: tauri::AppHandle) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (dir, _) = effective_log_dir(&app).map_err(|e| e.to_string())?;
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        Ok(storage_stats::display_path(&dir))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 把 WebView 侧的启动失败诊断写进本地运行日志。
///
/// 启动脚本出错时用户只看到停在静态骨架的空窗口，诊断必须落盘才能事后排查。
/// 级别固定为 Error（日志器只收警告及以上），来源统一记为 `webview`，与 Rust 侧日志区分。
#[tauri::command]
pub fn log_startup_failure(message: String) {
    log::error!(target: "webview", "{message}");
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

    /// 活跃日志被日志器以 append(true) 持有：原地截断后继续写入必须从偏移 0 开始，且无 `\0` 空洞。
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
