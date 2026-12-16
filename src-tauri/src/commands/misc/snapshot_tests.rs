/// 本地历史快照（滚动备份映射）的边界：只认自己生成的备份、路径锁死在备份目录内、体积上限、恢复走标准保存。
use super::{
    BackupSnapshotInfo, SNAPSHOT_READ_LIMIT, backup_prefix, list_snapshots_in, read_snapshot_in,
    text_save_impl,
};
use crate::error::ZiEditError;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

fn scratch(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("ziedit-snapshots-{tag}-{}", std::process::id()));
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
    assert!(error_text(read_snapshot_in(&backups, &path, &smuggled)).contains("BACKUP_NOT_OWNED"));
    // 经 .. 折回备份目录的路径仍指向那份快照：放行
    std::fs::create_dir_all(backups.join("nested")).unwrap();
    let dotted = backups.join("nested").join("..").join(name);
    assert_eq!(read_snapshot_in(&backups, &path, &dotted).unwrap(), "v3");
    // 属于别的文件的快照：拒
    let other = path.with_file_name("other.md");
    assert!(error_text(read_snapshot_in(&backups, &other, &newest)).contains("BACKUP_NOT_OWNED"));
    assert!(read_snapshot_in(&backups, &path, &backups.join("missing.bak")).is_err());
    // 指向目录外文件的符号链接：规范化后父目录不在备份目录内——拒，也不被列举（建不了链接的平台跳过）
    let link = backups.join(format!("{}7.bak", backup_prefix(&path)));
    #[cfg(windows)]
    let linked = std::os::windows::fs::symlink_file(&smuggled, &link);
    #[cfg(unix)]
    let linked = std::os::unix::fs::symlink(&smuggled, &link);
    if linked.is_ok() {
        assert!(error_text(read_snapshot_in(&backups, &path, &link)).contains("BACKUP_NOT_OWNED"));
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
