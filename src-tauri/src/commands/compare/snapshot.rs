use super::*;

/// 冻结内存版 vs 磁盘版：薄层只做路径边界校验与注册表转发。
#[tauri::command]
pub async fn compare_snapshot_open(
    app: tauri::AppHandle,
    memory_text: String,
    disk_path: String,
    opts: Option<crate::compare::snapshot::SnapshotOpenOpts>,
) -> Result<crate::compare::snapshot::SnapshotOpenResult, ZiEditError> {
    crate::paths::reject_device_path(&disk_path)?;
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<crate::compare::snapshot::SnapshotRegistry>()
            .open(
                memory_text,
                std::path::Path::new(&disk_path),
                opts.unwrap_or_default(),
            )
            .map_err(ZiEditError::Msg)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

#[tauri::command]
pub async fn compare_snapshot_detail(
    app: tauri::AppHandle,
    session_id: String,
    a_from: u64,
    a_to: u64,
    b_from: u64,
    b_to: u64,
) -> Result<Vec<Vec<crate::compare::snapshot::SnapshotDetailLine>>, ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<crate::compare::snapshot::SnapshotRegistry>()
            .detail(&session_id, a_from, a_to, b_from, b_to)
            .map_err(ZiEditError::Msg)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

#[tauri::command]
pub async fn compare_snapshot_lines(
    app: tauri::AppHandle,
    session_id: String,
    side: String,
    from: u64,
    to: u64,
) -> Result<crate::compare::snapshot::SnapshotLinesResult, ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<crate::compare::snapshot::SnapshotRegistry>()
            .lines(&session_id, &side, from, to)
            .map_err(ZiEditError::Msg)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

#[tauri::command]
pub async fn compare_snapshot_close(
    app: tauri::AppHandle,
    session_id: String,
) -> Result<(), ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<crate::compare::snapshot::SnapshotRegistry>()
            .close(&session_id)
            .map_err(ZiEditError::Msg)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}
