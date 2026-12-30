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
            draft_seal_id: None,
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

#[test]
fn history_rejects_lossy_selection_instead_of_restoring_replacement_characters() {
    let root = std::env::temp_dir().join(format!("ziedit-history-lossy-{}", std::process::id()));
    std::fs::create_dir(&root).unwrap();
    let target = root.join("target.txt");
    let selected = root.join(format!("{}1.bak", super::backup_prefix(&target)));
    std::fs::write(&target, b"disk B").unwrap();
    std::fs::write(&selected, b"\xef\xbb\xbf\xff").unwrap();
    let result = super::read_snapshot_in(&root, &target, &selected);
    let bytes = std::fs::read(&target).unwrap();
    std::fs::remove_dir_all(root).unwrap();
    assert_eq!(bytes, b"disk B");
    assert!(matches!(result,Err(e) if e.to_string().starts_with("LOSSY_DECODE_SAVE")));
}

#[test]
fn history_freezes_owned_selection_and_protects_disk_and_edit_independently() {
    use super::history::{Decision, HistoryRegistry, HistoryRevision};
    use crate::file_engine::{change_record, protection::ProtectionStore, version::FileVersion};
    let root = std::env::temp_dir().join(format!("ziedit-history-{}", std::process::id()));
    let dir = root.join("backups");
    std::fs::create_dir_all(&dir).unwrap();
    let target = root.join("original.txt");
    let path = target.to_str().unwrap();
    let old = b"\xef\xbb\xbfA\r\n";
    std::fs::write(&target, old).unwrap();
    backup_roll_to(&dir, &target, 1).unwrap();
    let selected = dir.join(format!("{}1.bak", super::backup_prefix(&target)));
    let disk = b"\xff\xfeB\0\n\0";
    std::fs::write(&target, disk).unwrap();
    let base = FileVersion::capture(&target, "UTF-16LE").unwrap();
    let revision: HistoryRevision = serde_json::from_value(serde_json::json!({
        "sessionId":1, "revision":9, "saveEpoch":2, "pathEpoch":0, "path":path,
        "source":"source", "dirty":true, "readOnly":false, "payload":"C\n🌱",
        "format":{"encoding":"UTF-16LE"}
    }))
    .unwrap();
    let state = HistoryRegistry::default();
    let start = 10_000;
    let store = ProtectionStore::new(&root);
    assert!(
        state
            .select(&dir, &root.join("other.txt"), &selected, start)
            .is_err()
    );
    let snap = state.select(&dir, &target, &selected, start).unwrap();
    assert_eq!(snap.content, "A\r\n");
    let prepare = |now| state.prepare(&root, path, &base, &snap.history_ref, &revision, now);
    let settings = root.join("settings.json");
    std::fs::write(&settings, br#"{"backupEnabled":false}"#).unwrap();
    let refusal = prepare(start).unwrap();
    assert!(refusal.needs_consent);
    assert_eq!(refusal.retention_days, 7);
    assert!(
        state
            .apply(
                &root,
                &refusal.review_id,
                &revision,
                Decision::Cancel,
                || start
            )
            .unwrap()
            .is_none()
    );
    assert!(
        state
            .apply(
                &root,
                &refusal.review_id,
                &revision,
                Decision::AllowOnce,
                || start
            )
            .is_err()
    );
    let required = prepare(start).unwrap();
    assert!(
        state
            .apply(
                &root,
                &required.review_id,
                &revision,
                Decision::Confirm,
                || start
            )
            .is_err()
    );
    let stale = prepare(start).unwrap();
    std::fs::write(
        &settings,
        br#"{"backupKeep":0,"protectionRetentionDays":14}"#,
    )
    .unwrap();
    assert!(
        state
            .apply(
                &root,
                &stale.review_id,
                &revision,
                Decision::AllowOnce,
                || start
            )
            .is_err()
    );
    let expired_state = HistoryRegistry::default();
    let expired_snap = expired_state
        .select(&dir, &target, &selected, start)
        .unwrap();
    let expired = expired_state
        .prepare(
            &root,
            path,
            &base,
            &expired_snap.history_ref,
            &revision,
            start,
        )
        .unwrap();
    assert!(
        expired_state
            .apply(
                &root,
                &expired.review_id,
                &revision,
                Decision::AllowOnce,
                || start + 86_400_000
            )
            .is_err()
    );
    let changed = prepare(start).unwrap();
    let mut later = revision.clone();
    later.payload.push('!');
    assert!(
        state
            .apply(
                &root,
                &changed.review_id,
                &later,
                Decision::AllowOnce,
                || start
            )
            .is_err()
    );
    assert!(!store.root.exists());
    assert_eq!(std::fs::read(&target).unwrap(), disk);
    let confirmed = prepare(start).unwrap();
    assert!(confirmed.needs_consent);
    assert_eq!(confirmed.retention_days, 14);
    backup_roll_to(&dir, &target, 1).unwrap();
    assert_eq!(std::fs::read(&selected).unwrap(), disk);
    let result = state
        .apply(
            &root,
            &confirmed.review_id,
            &revision,
            Decision::AllowOnce,
            || start,
        )
        .unwrap()
        .unwrap();
    assert_eq!(std::fs::read(&target).unwrap(), old);
    assert_eq!(
        result.stat.version,
        FileVersion::capture(&target, "UTF-8").unwrap()
    );
    assert_eq!(result.copy_ids.len(), 2);
    let page = change_record::list(&store, None, None, 0, 20, start + 8 * 86_400_000).unwrap();
    assert_eq!(page.items.len(), 2);
    let mut contents = vec![];
    for item in &page.items {
        assert!(item.available);
        let (_, bytes) = change_record::read_copy(
            &store,
            &result.operation_id,
            &result.target_id,
            &item.copy.copy_id,
            start + 8 * 86_400_000,
        )
        .unwrap();
        contents.push(bytes);
        assert!(
            change_record::read_copy(
                &store,
                &result.operation_id,
                &result.operation_id,
                &item.copy.copy_id,
                start
            )
            .is_err()
        );
    }
    assert!(contents.contains(&disk.to_vec()));
    assert!(contents.contains(&"C\n🌱".as_bytes().to_vec()));
    assert!(
        change_record::list(&store, None, None, 0, 20, start + 14 * 86_400_000)
            .unwrap()
            .items
            .is_empty()
    );
    assert_eq!(std::fs::read(&selected).unwrap(), disk);
    std::fs::remove_dir_all(root).unwrap();
}
