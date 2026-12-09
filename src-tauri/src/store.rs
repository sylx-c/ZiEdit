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
    let mut created = false;
    let result = (|| {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        if private {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&tmp)?;
        created = true;
        #[cfg(unix)]
        if private {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        }
        file.write_all(bytes)?;
        if let Some(permissions) = permissions.filter(|_| !private) {
            file.set_permissions(permissions)?;
        }
        file.sync_all()?;
        drop(file);
        std::fs::rename(&tmp, path)
    })();
    // 只清理由本次操作创建的文件，不触及碰巧同名的外部文件。
    if result.is_err() && created {
        let _ = std::fs::remove_file(&tmp);
    }
    result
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
}
