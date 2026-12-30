use super::*;
use crate::file_engine::protection::{DEFAULT_DAYS, error, expiration, now_ms};

pub(crate) fn retention_days(settings: &serde_json::Value, now: u64) -> u64 {
    settings
        .get("protectionRetentionDays")
        .and_then(serde_json::Value::as_u64)
        .filter(|days| expiration(now, *days).is_some())
        .unwrap_or(DEFAULT_DAYS)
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
    if let Some(days) = settings.get("protectionRetentionDays")
        && days
            .as_u64()
            .and_then(|days| expiration(now_ms(), days))
            .is_none()
    {
        return Err(error("PROTECTION_RETENTION_INVALID"));
    }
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
pub async fn settings_load(app: tauri::AppHandle) -> Result<serde_json::Value, ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = crate::paths::config_dir(&app)?;
        // 读取失败（权限 / 共享冲突等）原样报错，交前端决定回落与后续写回——不在此吞成空对象，
        // 否则「读不到」与「尚无设置文件」对前端无从区分。
        let mut settings = settings_value_or_object(crate::store::load(
            &crate::store::config_file(&dir, "settings.json"),
        )?);
        settings["protectionRetentionDays"] = retention_days(&settings, now_ms()).into();
        Ok(settings)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

#[tauri::command]
pub async fn settings_save(
    app: tauri::AppHandle,
    mut settings: serde_json::Value,
) -> Result<(), ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = crate::paths::config_dir(&app)?;
        let _tx = crate::commands::persistence_lock();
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
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_retention_rejects_invalid_days_before_persisting_settings() {
        for days in [
            serde_json::json!(0),
            serde_json::json!(0.5),
            serde_json::json!(-1),
            serde_json::json!(100_000_000),
            serde_json::json!("7"),
        ] {
            let result =
                require_settings_object(&serde_json::json!({"protectionRetentionDays": days}));
            assert!(
                matches!(result, Err(e) if e.to_string()=="PROTECTION_RETENTION_INVALID"),
                "{days}"
            );
        }
        assert!(
            require_settings_object(&serde_json::json!({"protectionRetentionDays":14})).is_ok()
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
}
