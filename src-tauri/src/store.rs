//! store —— JSON 持久化（分文件、原子写、损坏自愈）
//! 会话 session.json / 最近 recent.json / 收藏 favorites.json / 设置 settings.json

use serde::Serialize;
use serde::de::DeserializeOwned;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

/// 读取 JSON：缺失 → 默认值；解析失败（含非 UTF-8 内容）把原文件改名为 .corrupt-<ts> 保留一份，
/// 返回默认值；其余读取失败（权限 / 共享冲突等）原样返回错误——读—改—写的调用方据此中止，
/// 不得把默认值当成现状写回去覆盖原文件。
pub fn load<T: Default + DeserializeOwned>(path: &Path) -> std::io::Result<T> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(T::default()),
        Err(e) => return Err(e),
    };
    match serde_json::from_slice::<T>(&bytes) {
        Ok(v) => Ok(v),
        Err(_) => {
            quarantine(path);
            Ok(T::default())
        }
    }
}

/// [`load`] 的只读形式：读取失败也按默认值呈现。只用于不需要写回的展示路径；
/// 读—改—写必须用 [`load`] 并传播错误。
pub fn load_or_default<T: Default + DeserializeOwned>(path: &Path) -> T {
    load(path).unwrap_or_default()
}

static WRITE_ID: AtomicU64 = AtomicU64::new(1);

/// 跨平台真原子文件替换：
/// - `overwrite == false`：使用 `hard_link` 原子判定目标不存在后再移除临时目录项（已存在返回 `AlreadyExists`）。
/// - `overwrite == true`：调用同目录 `std::fs::rename`（Windows 上由 Rust 标准库走
///   `SetFileInformationByHandle(FileRenameInfoEx, FILE_RENAME_FLAG_REPLACE_IF_EXISTS | FILE_RENAME_FLAG_POSIX_SEMANTICS)`，
///   既不前置删除原件、拒绝独占锁，又兼容本进程或系统索引器以 `FILE_SHARE_DELETE` 打开的读句柄；
///   Unix 走原子 `rename` 并尽量刷盘父目录）。
///
/// 严禁前置 `remove_file(target)`，确保替换失败时原文件 100% 完好保留。
pub fn atomic_replace_file(temp: &Path, target: &Path, overwrite: bool) -> std::io::Result<()> {
    if !overwrite {
        std::fs::hard_link(temp, target)?;
        let _ = std::fs::remove_file(temp);
        return Ok(());
    }
    std::fs::rename(temp, target)?;
    #[cfg(not(windows))]
    if let Some(parent) = target.parent()
        && let Ok(dir) = std::fs::File::open(parent)
    {
        let _ = dir.sync_all();
    }
    Ok(())
}

/// 同目录独占临时文件，完整写入并同步后替换；失败时保留原文件。
pub fn atomic_write(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    atomic_write_with_privacy(path, bytes, false)
}

/// 恢复内容专用：Unix 临时文件在写入任何正文前即为 0600，替换后不继承宽松权限。
pub fn atomic_write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    atomic_write_with_privacy(path, bytes, true)
}

fn atomic_write_with_privacy(path: &Path, bytes: &[u8], private: bool) -> std::io::Result<()> {
    // 目标是符号链接时写它指向的真实文件：rename 换掉的是目录项，直接换会把链接变成普通文件，
    // 真实文件停在旧内容而界面已显示「已保存」
    let resolved;
    let path = match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => {
            resolved = std::fs::canonicalize(path)?;
            resolved.as_path()
        }
        _ => path,
    };
    let mut staged = StagedFile::write(path, bytes, private, std::fs::File::sync_all)?;
    staged.replace(path)
}

/// 同目录下以独占方式创建的临时文件。只清理本次创建且仍指向同一实体的目录项。
pub(crate) struct StagedFile {
    path: PathBuf,
    pub(crate) id: String,
    owned: bool,
}

impl StagedFile {
    pub(crate) fn write(
        path: &Path,
        bytes: &[u8],
        private: bool,
        sync: impl FnOnce(&std::fs::File) -> std::io::Result<()>,
    ) -> std::io::Result<Self> {
        let permissions = match std::fs::metadata(path) {
            Ok(meta) if meta.permissions().readonly() => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "File is read-only",
                ));
            }
            Ok(meta) => Some(meta.permissions()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(e),
        };
        Self::create(
            path,
            private,
            permissions,
            |file| file.write_all(bytes),
            sync,
        )
    }

    /// 滚动备份复用相同的独占暂存和同步，目录里碰巧同名的旧临时文件不会被覆盖。
    pub(crate) fn copy(path: &Path, source: &Path) -> std::io::Result<Self> {
        let input = std::fs::File::open(source)?;
        let meta = input.metadata()?;
        Self::create(
            path,
            false,
            Some(meta.permissions()),
            |file| {
                let mut bounded = std::io::Read::take(input, meta.len());
                if std::io::copy(&mut bounded, file)? != meta.len() {
                    return Err(std::io::Error::other(
                        "EXTERNAL_CHANGED: backup source changed",
                    ));
                }
                Ok(())
            },
            std::fs::File::sync_all,
        )
    }

    fn create(
        path: &Path,
        private: bool,
        permissions: Option<std::fs::Permissions>,
        write: impl FnOnce(&mut std::fs::File) -> std::io::Result<()>,
        sync: impl FnOnce(&std::fs::File) -> std::io::Result<()>,
    ) -> std::io::Result<Self> {
        let name = path
            .file_name()
            .ok_or_else(|| std::io::Error::other("Missing file name"))?;
        let mut temp_name = name.to_os_string();
        temp_name.push(format!(
            ".{}.{}.tmp",
            std::process::id(),
            WRITE_ID.fetch_add(1, Ordering::Relaxed)
        ));
        let tmp = path.with_file_name(temp_name);
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        if private {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&tmp)?;
        // 不能取得临时文件身份时，尚未写入正文，也不能贸然按文件名删除。
        let mut staged = Self {
            id: crate::file_engine::version::file_id(&file)
                .map_err(|e| std::io::Error::new(e.kind(), format!("{e}\nTEMP_CLEANUP_FAILED")))?,
            path: tmp,
            owned: true,
        };
        let result = (|| {
            #[cfg(unix)]
            if private {
                use std::os::unix::fs::PermissionsExt;
                file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
            }
            write(&mut file)?;
            if let Some(permissions) = permissions.filter(|_| !private) {
                file.set_permissions(permissions)?;
            }
            sync(&file)
        })();
        drop(file);
        if let Err(e) = result {
            if staged.cleanup().is_err() {
                return Err(std::io::Error::new(
                    e.kind(),
                    format!("{e}\nTEMP_CLEANUP_FAILED"),
                ));
            }
            return Err(e);
        }
        Ok(staged)
    }

    fn check_owner(&self) -> std::io::Result<()> {
        let meta = std::fs::symlink_metadata(&self.path)?;
        if !meta.file_type().is_file()
            || crate::file_engine::version::path_id(&self.path)? != self.id
        {
            return Err(std::io::Error::other(
                "EXTERNAL_CHANGED: staging file replaced",
            ));
        }
        Ok(())
    }

    pub(crate) fn replace(&mut self, path: &Path) -> std::io::Result<()> {
        self.check_owner()?;
        atomic_replace_file(&self.path, path, true)?;
        self.owned = false;
        Ok(())
    }

    /// 由文件系统原子判定目标不存在。禁止用 exists + rename 模拟仅新建。
    pub(crate) fn publish_new(&self, path: &Path) -> std::io::Result<()> {
        self.check_owner()?;
        std::fs::hard_link(&self.path, path)
    }

    pub(crate) fn cleanup(&mut self) -> std::io::Result<()> {
        if self.owned {
            self.check_owner()?;
            std::fs::remove_file(&self.path)?;
            self.owned = false;
        }
        Ok(())
    }
}

impl Drop for StagedFile {
    fn drop(&mut self) {
        if let Err(e) = self.cleanup() {
            log::warn!("TEMP_CLEANUP_FAILED: {}", e.kind());
        }
    }
}

/// 原子写入 JSON。
pub fn save<T: Serialize>(path: &Path, value: &T) -> Result<(), crate::error::ZiEditError> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let json = serde_json::to_string_pretty(value)?;
    atomic_write(path, json.as_bytes())?;
    Ok(())
}

pub(crate) fn quarantine(path: &Path) {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("unknown");
    let backup = path.with_file_name(format!("{}.corrupt-{}", stem, ts));
    let _ = std::fs::rename(path, backup);
}

/// 落盘前检查序列化后的 UTF-8 字节数。
pub fn save_limited<T: Serialize>(
    path: &Path,
    value: &T,
    limit: usize,
) -> Result<(), crate::error::ZiEditError> {
    write_limited(path, value, limit, false)
}

/// 私有权限的 JSON 落盘。会话文件改走 `write_sealed_json`，这里留给仍是明文的配置。
pub fn save_limited_private<T: Serialize>(
    path: &Path,
    value: &T,
    limit: usize,
) -> Result<(), crate::error::ZiEditError> {
    write_limited(path, value, limit, true)
}

fn write_limited<T: Serialize>(
    path: &Path,
    value: &T,
    limit: usize,
    private: bool,
) -> Result<(), crate::error::ZiEditError> {
    let json = serde_json::to_string_pretty(value)?;
    check_size(json.len(), limit)?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    if private {
        atomic_write_private(path, json.as_bytes())?;
    } else {
        atomic_write(path, json.as_bytes())?;
    }
    Ok(())
}

pub(crate) fn check_size(bytes: usize, limit: usize) -> Result<(), crate::error::ZiEditError> {
    if bytes > limit {
        return Err(crate::error::ZiEditError::Msg(format!(
            "Serialized data exceeds {limit} bytes"
        )));
    }
    Ok(())
}

/// 拼配置目录下的文件路径
pub fn config_file(dir: &Path, name: &str) -> PathBuf {
    dir.join(name)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::ZiEditError;
    use crate::file_engine::{version::FileVersion, write_target::WriteTarget};
    use serde::{Deserialize, Serialize};

    #[test]
    fn serialized_size_limits_are_inclusive() {
        for limit in [256 * 1024 * 1024, 64 * 1024 * 1024, 8 * 1024 * 1024] {
            assert!(check_size(limit, limit).is_ok());
            assert!(check_size(limit + 1, limit).is_err());
        }
        let p = tmp_path("limited");
        save_limited(&p, &"é", 4).unwrap();
        assert!(save_limited(&p, &"é", 3).is_err());
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "\"é\"");
        std::fs::remove_file(p).unwrap();
    }

    #[derive(Default, Serialize, Deserialize, PartialEq, Debug)]
    struct Demo {
        items: Vec<String>,
    }

    fn tmp_path(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join("ZiEdit-store-test");
        std::fs::create_dir_all(&dir).unwrap();
        // 每个测试独立文件名，避免并发互踩
        dir.join(format!("{}-{}.json", name, std::process::id()))
    }

    #[test]
    fn target_version_distinguishes_same_size_same_time_rewrites() {
        let path = tmp_path("same-version");
        let save = |text: &str| {
            crate::commands::misc::text_save_impl(
                path.to_str().unwrap(),
                text.into(),
                "UTF-8",
                None,
                None,
                None,
            )
            .unwrap()
        };
        let before = save("one");
        let original = std::fs::metadata(&path).unwrap().modified().unwrap();
        std::fs::write(&path, b"two").unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(original)
            .unwrap();
        let after = std::fs::metadata(&path).unwrap();
        assert_eq!(before.len, after.len());
        assert_eq!(original, after.modified().unwrap());
        let receipt = serde_json::to_value(&before).unwrap();
        assert!(
            receipt["version"]["contentDigest"]
                .as_str()
                .is_some_and(|s| s.len() == 64),
            "length and mtime cannot distinguish the two versions"
        );
        let target = WriteTarget::new(&path, before.version, None);
        let saved = target.commit(b"new", || Ok(()), || false);
        assert!(matches!(saved, Err(ZiEditError::ExternalChanged)));
        assert_eq!(std::fs::read(&path).unwrap(), b"two");
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn target_aliases_and_newly_appearing_files_are_never_replaced() {
        let root = tmp_path("aliases");
        std::fs::create_dir(&root).unwrap();
        let doc = root.join("original");
        let alias = root.join("link");
        std::fs::write(&doc, b"old").unwrap();
        std::fs::hard_link(&doc, &alias).unwrap();
        for path in [&root.join("./original"), &alias] {
            let version = FileVersion::capture(path, "UTF-8").unwrap();
            let target = WriteTarget::new(path, version, Some(&doc));
            let err = target.commit(b"new", || Ok(()), || false).unwrap_err();
            assert_eq!(err.to_string(), "SAME_FILE");
            assert_eq!(std::fs::read(path).unwrap(), b"old");
        }
        let output = root.join("new");
        let absent = FileVersion::capture(&output, "UTF-8").unwrap();
        assert!(absent.absent);
        let target = WriteTarget::new(&output, absent, Some(&doc));
        let result = target.commit(
            b"mine",
            || {
                std::fs::write(&output, b"external")?;
                Ok(())
            },
            || false,
        );
        assert!(matches!(result, Err(ZiEditError::Exists)));
        assert_eq!(std::fs::read(&output).unwrap(), b"external");
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 3);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn target_cleanup_refuses_a_substituted_temporary_file() {
        let root = tmp_path("swapped-temp");
        std::fs::create_dir(&root).unwrap();
        let output = root.join("output");
        let mut staged =
            StagedFile::write(&output, b"ours", false, std::fs::File::sync_all).unwrap();
        let stage_path = staged.path.clone();
        std::fs::rename(&stage_path, root.join("moved")).unwrap();
        std::fs::write(&stage_path, b"foreign").unwrap();
        assert!(staged.replace(&output).is_err());
        assert!(staged.cleanup().is_err());
        drop(staged);
        assert!(!output.exists());
        assert_eq!(std::fs::read(stage_path).unwrap(), b"foreign");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn target_create_only_is_atomic_even_after_last_check() {
        let root = tmp_path("publish-new");
        std::fs::create_dir(&root).unwrap();
        let output = root.join("output");
        let staged = StagedFile::write(&output, b"ours", false, std::fs::File::sync_all).unwrap();
        std::fs::write(&output, b"other").unwrap();
        assert_eq!(
            staged.publish_new(&output).unwrap_err().kind(),
            std::io::ErrorKind::AlreadyExists
        );
        drop(staged);
        assert_eq!(std::fs::read(&output).unwrap(), b"other");
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 1);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn target_unknown_readback_cannot_report_success_or_undo_external_content() {
        let doc = tmp_path("unverified");
        std::fs::write(&doc, b"old").unwrap();
        let target = WriteTarget::new(&doc, FileVersion::capture(&doc, "UTF-8").unwrap(), None);
        let result = target.commit_with(
            b"our",
            || Ok(()),
            || false,
            std::fs::File::sync_all,
            || std::fs::write(&doc, b"new").unwrap(),
        );
        assert_eq!(result.unwrap_err().to_string(), "WRITE_UNVERIFIED");
        assert_eq!(std::fs::read(&doc).unwrap(), b"new");
        std::fs::remove_file(doc).unwrap();
    }

    #[test]
    fn target_conflicting_writers_only_commit_one_selected_version() {
        let doc = tmp_path("writers");
        std::fs::write(&doc, b"old").unwrap();
        let target = WriteTarget::new(&doc, FileVersion::capture(&doc, "UTF-8").unwrap(), None);
        let barrier = std::sync::Barrier::new(2);
        let results = std::thread::scope(|scope| {
            let (barrier, target) = (&barrier, &target);
            [b"one", b"two"]
                .map(|bytes| {
                    scope.spawn(move || {
                        barrier.wait();
                        target.commit(bytes, || Ok(()), || false)
                    })
                })
                .map(|h| h.join().unwrap())
        });
        assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
        assert_eq!(
            results
                .iter()
                .filter(|r| matches!(r, Err(ZiEditError::ExternalChanged)))
                .count(),
            1
        );
        let latest = FileVersion::capture(&doc, "UTF-8").unwrap();
        assert!(
            results
                .into_iter()
                .flatten()
                .any(|receipt| receipt.version == latest)
        );
        std::fs::remove_file(doc).unwrap();
    }

    #[test]
    fn target_sync_failure_and_cancellation_preserve_the_actual_commit_state() {
        let root = tmp_path("cancel");
        std::fs::create_dir(&root).unwrap();
        let doc = root.join("original");
        std::fs::write(&doc, b"old").unwrap();
        let foreign = root.join("foreign.tmp");
        std::fs::write(&foreign, b"keep").unwrap();
        let unchanged = || {
            assert_eq!(std::fs::read(&doc).unwrap(), b"old");
            assert_eq!(std::fs::read(&foreign).unwrap(), b"keep");
            assert_eq!(std::fs::read_dir(&root).unwrap().count(), 2);
        };
        let target = WriteTarget::new(&doc, FileVersion::capture(&doc, "UTF-8").unwrap(), None);
        let result = target.commit_with(
            b"new",
            || Ok(()),
            || false,
            |_| Err(std::io::Error::other("sync failed")),
            || {},
        );
        assert_eq!(result.unwrap_err().to_string(), "sync failed");
        unchanged();
        let cancelled = std::cell::Cell::new(false);
        let result = target.commit_with(
            b"new",
            || Ok(()),
            || cancelled.get(),
            |file| {
                file.sync_all()?;
                cancelled.set(true);
                Ok(())
            },
            || {},
        );
        assert_eq!(result.unwrap_err().to_string(), "CANCELLED");
        unchanged();
        cancelled.set(false);
        let receipt = target
            .commit_with(
                b"new",
                || Ok(()),
                || cancelled.get(),
                std::fs::File::sync_all,
                || cancelled.set(true),
            )
            .unwrap();
        assert!(cancelled.get());
        assert_eq!(
            receipt.version,
            FileVersion::capture(&doc, "UTF-8").unwrap()
        );
        assert_eq!(std::fs::read(&doc).unwrap(), b"new");
        assert_eq!(std::fs::read(&foreign).unwrap(), b"keep");
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 2);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn save_load_roundtrip() {
        let p = tmp_path("rt");
        let d = Demo {
            items: vec!["a".into(), "b".into()],
        };
        save(&p, &d).unwrap();
        let back: Demo = load_or_default(&p);
        assert_eq!(back, d);
        std::fs::remove_file(&p).ok();
    }

    #[test]
    fn corrupt_self_heals() {
        let p = tmp_path("corrupt");
        std::fs::write(&p, "{ not valid json !!").unwrap();
        let d: Demo = load_or_default(&p);
        assert_eq!(d, Demo::default());
        // 原文件被改名隔离，主路径不再存在
        assert!(!p.exists());
        // 清理隔离产物
        if let Ok(rd) = std::fs::read_dir(p.parent().unwrap()) {
            for e in rd {
                let e = e.unwrap().path();
                if e.file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("")
                    .contains("corrupt-")
                {
                    std::fs::remove_file(e).ok();
                }
            }
        }
    }

    #[test]
    fn missing_file_returns_default() {
        let p = tmp_path("missing");
        std::fs::remove_file(&p).ok();
        let d: Demo = load_or_default(&p);
        assert_eq!(d, Demo::default());
    }

    /// 非 NotFound 的读取失败（独占共享模式制造）必须原样返回错误且原文件保持不变：
    /// 读—改—写调用方据此中止，不会把默认值写回去覆盖原文件，也不会触发隔离。
    #[cfg(windows)]
    #[test]
    fn read_failure_is_an_error_not_a_default() {
        use std::os::windows::fs::OpenOptionsExt;
        let p = tmp_path("locked");
        let d = Demo {
            items: vec!["keep".into()],
        };
        save(&p, &d).unwrap();
        let before = std::fs::read(&p).unwrap();
        let _guard = std::fs::OpenOptions::new()
            .write(true)
            .share_mode(0)
            .open(&p)
            .unwrap();
        let err = load::<Demo>(&p).unwrap_err();
        assert_ne!(err.kind(), std::io::ErrorKind::NotFound);
        drop(_guard);
        assert_eq!(
            std::fs::read(&p).unwrap(),
            before,
            "读取失败不得改写或隔离原文件"
        );
        assert_eq!(load::<Demo>(&p).unwrap(), d);
        std::fs::remove_file(&p).unwrap();
    }
    #[test]
    fn parallel_same_stem_writes_do_not_collide_and_failure_keeps_original() {
        let root = tmp_path("parallel").with_extension("dir");
        std::fs::create_dir_all(&root).unwrap();
        std::thread::scope(|scope| {
            for (name, byte) in [("a.txt", b'x'), ("a.md", b'y')] {
                let path = root.join(name);
                scope.spawn(move || {
                    for _ in 0..20 {
                        atomic_write(&path, &vec![byte; 65536]).unwrap();
                    }
                });
            }
        });
        assert_eq!(
            std::fs::read(root.join("a.txt")).unwrap(),
            vec![b'x'; 65536]
        );
        assert_eq!(std::fs::read(root.join("a.md")).unwrap(), vec![b'y'; 65536]);
        let path = root.join("a.txt");
        let original = std::fs::metadata(&path).unwrap().permissions();
        let mut readonly = original.clone();
        readonly.set_readonly(true);
        std::fs::set_permissions(&path, readonly).unwrap();
        assert!(atomic_write(&path, b"overwrite").is_err());
        assert_eq!(std::fs::read(&path).unwrap(), vec![b'x'; 65536]);
        std::fs::set_permissions(&path, original).unwrap();
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 2);
        std::fs::remove_dir_all(root).unwrap();
    }

    /// 原子替换失败（目标被其它进程独占，rename 被拒）：原文件字节不变，本次创建的
    /// .tmp 被清理，不在目录里留下残留临时文件（失败时保留原文件的替换段）。
    #[cfg(windows)]
    #[test]
    fn replace_failure_keeps_original_and_cleans_tmp() {
        use std::os::windows::fs::OpenOptionsExt;
        // 独立子目录：tmp_path 共享一个目录，并发测试的在途 .tmp 会污染「无残留」断言
        let dir = std::env::temp_dir().join(format!(
            "ziedit-occupied-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("occupied-target.json");
        atomic_write(&p, b"v1").unwrap();
        let before = std::fs::read(&p).unwrap();
        let _guard = std::fs::OpenOptions::new()
            .write(true)
            .share_mode(0)
            .open(&p)
            .unwrap();
        assert!(atomic_write(&p, b"v2").is_err());
        drop(_guard);
        assert_eq!(std::fs::read(&p).unwrap(), before, "替换失败不得覆盖原文件");
        let leftovers: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "失败后不得残留 .tmp：{:?}",
            leftovers
                .iter()
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .collect::<Vec<_>>()
        );
        assert_eq!(atomic_write(&p, b"v2").map_err(|e| e.to_string()), Ok(()));
        assert_eq!(std::fs::read(&p).unwrap(), b"v2", "故障排除后重试应成功");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn atomic_replace_file_preserves_existing_on_no_overwrite_and_locked_target() {
        let dir = std::env::temp_dir().join(format!(
            "ziedit-atomic-replace-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let target = dir.join("target.txt");
        let temp1 = dir.join("stage1.tmp");
        std::fs::write(&target, b"original-bytes").unwrap();
        std::fs::write(&temp1, b"new-bytes").unwrap();

        let err = atomic_replace_file(&temp1, &target, false).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::AlreadyExists);
        assert_eq!(std::fs::read(&target).unwrap(), b"original-bytes");

        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let _lock = std::fs::OpenOptions::new()
                .write(true)
                .share_mode(0)
                .open(&target)
                .unwrap();
            assert!(atomic_replace_file(&temp1, &target, true).is_err());
            drop(_lock);
            assert_eq!(
                std::fs::read(&target).unwrap(),
                b"original-bytes",
                "目标句柄被占用时原文件必须 100% 保留"
            );
        }

        atomic_replace_file(&temp1, &target, true).unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"new-bytes");
        assert!(!temp1.exists());

        // 回归验证：模拟 TextRegistry / CsvRegistry 正以默认共享模式（含 FILE_SHARE_DELETE）打开目标文件，
        // 原子覆盖必须成功而不是报 os error 5（拒绝访问）。
        let reader_handle = std::fs::File::open(&target).unwrap();
        let temp2 = dir.join("stage2.tmp");
        std::fs::write(&temp2, b"updated-while-open").unwrap();
        atomic_replace_file(&temp2, &target, true).unwrap();
        drop(reader_handle);
        assert_eq!(std::fs::read(&target).unwrap(), b"updated-while-open");
        assert!(!temp2.exists());

        std::fs::remove_dir_all(&dir).unwrap();
    }
}
