use super::*;

/// 缓存文件名：URL SHA-256 前 16 位十六进制
pub fn cache_key(url: &str) -> String {
    hex_lower(&sha256(url.as_bytes()))[..16].to_string()
}

/// 缓存目录（配置目录 cache/images/；调用方负责建目录）
pub fn image_cache_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(crate::paths::config_dir(app)?.join("cache").join("images"))
}

/// LRU 触摸：仅更新修改时间不写内容（append 打开不落盘新字节）
pub(super) fn touch(path: &Path) {
    if let Ok(f) = std::fs::File::options().append(true).open(path) {
        let _ = f.set_modified(std::time::SystemTime::now());
    }
}

/// LRU 淘汰到上限内（按修改时间最旧先删；脏读容忍——并发写 tmp 文件不参与：
/// 只统计最终命名 `<sha16>` 形态的缓存文件）
pub fn trim_cache_lru(dir: &Path, cap_bytes: u64) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<(PathBuf, u64, std::time::SystemTime)> = rd
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            let name = p.file_name()?.to_string_lossy().to_string();
            // 只认缓存键形态（16 位十六进制；.tmp 写入中文件不碰）
            if name.len() != 16 || !name.bytes().all(|b| b.is_ascii_hexdigit()) {
                return None;
            }
            let meta = e.metadata().ok()?;
            if !meta.is_file() {
                return None;
            }
            Some((p, meta.len(), meta.modified().ok()?))
        })
        .collect();
    let total: u64 = entries.iter().map(|(_, l, _)| *l).sum();
    if total <= cap_bytes {
        return;
    }
    entries.sort_by_key(|(_, _, m)| *m);
    let mut over = total - cap_bytes;
    for (p, l, _) in entries {
        if over == 0 {
            break;
        }
        if std::fs::remove_file(&p).is_ok() {
            over = over.saturating_sub(l);
        }
    }
}
