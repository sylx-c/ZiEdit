//! 一次性预读。只移交文本引擎自己的块缓存，解码和有损写保护仍走正常整读入口。
use crate::commands::{misc::READ_ALL_LIMIT, text::open_text_file};
use crate::encoding::EncodingInfo;
use crate::file_engine::{CHUNK, ChunkCache};
use crate::kind_detect::{ViewRoute, detect_cached};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

type Opened = (ChunkCache, EncodingInfo, u64);

#[derive(Clone, PartialEq, Eq)]
struct Version {
    canonical: PathBuf,
    len: u64,
    modified: SystemTime,
}

impl Version {
    fn read(path: &Path) -> Option<Self> {
        let canonical = crate::paths::resolve_viewer_path(path.to_str()?).ok()?;
        let meta = canonical.metadata().ok()?;
        (meta.len() <= READ_ALL_LIMIT).then_some(Self {
            canonical,
            len: meta.len(),
            modified: meta.modified().ok()?,
        })
    }
}

struct PreloadedFile {
    version: Version,
    opened: Opened,
    ready: Instant,
}

impl PreloadedFile {
    fn read(arg: &str) -> Option<Self> {
        let (name, _) = crate::split_line_suffix(arg);
        let path = Path::new(name);
        let version = Version::read(path)?;
        let kind = detect_cached(path).ok()?;
        if kind.binary || kind.route != ViewRoute::Text {
            return None;
        }
        let mut opened = open_text_file(path, None).ok()?;
        if opened.0.len() != version.len {
            return None;
        }
        for idx in 0..version.len.div_ceil(CHUNK as u64) {
            opened.0.read_chunk(idx).ok()?;
        }
        (Version::read(path)? == version).then(|| Self {
            version,
            opened,
            ready: Instant::now(),
        })
    }
}

#[derive(Clone, Default)]
pub(crate) struct CliPreloadCache(Arc<Mutex<Option<PreloadedFile>>>);

const LIFETIME: Duration = Duration::from_secs(15);

impl CliPreloadCache {
    pub(crate) fn start(&self, args: Vec<String>) {
        if args.is_empty() {
            return;
        }
        let slot = self.clone();
        if let Err(error) = std::thread::Builder::new()
            .name("cli-preload".into())
            .spawn(move || {
                let Some(file) = args.iter().find_map(|arg| PreloadedFile::read(arg)) else {
                    return;
                };
                if let Ok(mut entry) = slot.0.lock() {
                    *entry = Some(file);
                }
                // 首次打开已抢先完成、或用户取消时也释放句柄和缓存。
                std::thread::sleep(LIFETIME);
                if let Ok(mut entry) = slot.0.lock() {
                    entry.take();
                }
            })
        {
            log::warn!("CLI preload unavailable: {error}");
        }
    }

    pub(crate) fn take(&self, path: &Path, preferred: Option<&str>) -> Option<Opened> {
        let file = self.0.lock().ok()?.take()?;
        if file.ready.elapsed() >= LIFETIME
            || preferred.is_some_and(|name| name != file.opened.1.name)
            || Version::read(path)? != file.version
        {
            return None;
        }
        log::debug!("CLI preload hit");
        Some(file.opened)
    }
}

/// 单文件冷启可顺带交付一块以内的 Markdown。未命中仍返回原有路径列表，
/// 不改变目录、行号、多文件及普通会话恢复的打开次序。
#[derive(serde::Serialize)]
#[serde(untagged)]
pub(crate) enum CliFiles {
    Paths(Vec<String>),
    Markdown(Box<MarkdownPreview>),
}

#[derive(serde::Serialize)]
pub(crate) struct MarkdownPreview {
    info: crate::commands::OpenedInfo,
    meta: crate::commands::text::TextOpenResult,
    text: String,
    version: Box<crate::file_engine::version::FileVersion>,
}

impl CliPreloadCache {
    fn preview_version(&self, files: &[String]) -> Option<Version> {
        let [name] = files else { return None };
        let path = Path::new(name);
        if !path.extension()?.eq_ignore_ascii_case("md") {
            return None;
        }
        let version = {
            let entry = self.0.lock().ok()?;
            let file = entry.as_ref()?;
            if file.ready.elapsed() >= LIFETIME || file.version.len > CHUNK as u64 {
                return None;
            }
            file.version.clone()
        };
        (Version::read(path)? == version).then_some(version)
    }
}

/// 复用正常打开、索引、解码和有损写保护。任何失败或交付期间版本不一致都交回普通链路处理，
/// 不把短暂的预读错误当作打开失败，也不在锁内等待磁盘。
pub(crate) async fn preview(app: &tauri::AppHandle, files: &[String]) -> Option<MarkdownPreview> {
    use crate::commands::{
        misc::text_read_all,
        open_file,
        text::{TextRegistry, text_open},
    };
    use tauri::Manager;

    let version = app.state::<CliPreloadCache>().preview_version(files)?;
    let name = files.first()?;
    let info = open_file(name.clone()).await.ok()?;
    if info.route != ViewRoute::Text
        || info.binary
        || info.language != Some("Markdown")
        || info.len != version.len
    {
        return None;
    }
    let meta = text_open(app.clone(), app.state::<TextRegistry>(), name.clone(), None)
        .await
        .ok()?;
    if meta.len != version.len {
        return None;
    }
    let crate::commands::misc::TextReadResult::Versioned {
        content: text,
        version: baseline,
    } = text_read_all(
        app.clone(),
        app.state::<TextRegistry>(),
        name.clone(),
        Some(meta.encoding.name.clone()),
        Some(true),
    )
    .await
    .ok()?
    else {
        return None;
    };
    if Version::read(Path::new(name))? != version {
        return None;
    }
    Some(MarkdownPreview {
        info,
        meta,
        text,
        version: baseline,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_only_hands_off_one_current_small_markdown_file() -> std::io::Result<()> {
        let dir = std::env::temp_dir().join(format!("ziedit-handoff-{}", std::process::id()));
        std::fs::create_dir_all(&dir)?;
        let path = dir.join("note.MD");
        let name = path.to_string_lossy().into_owned();
        let files = std::slice::from_ref(&name);
        let slot = CliPreloadCache::default();
        let load = || {
            let file = PreloadedFile::read(&name).expect("preload");
            slot.0.lock().expect("slot").replace(file);
        };
        std::fs::write(&path, vec![b'a'; CHUNK])?;
        assert!(slot.preview_version(files).is_none());
        load();
        assert!(slot.preview_version(files).is_some());
        assert!(slot.preview_version(&[]).is_none());
        assert!(
            slot.preview_version(&[name.clone(), name.clone()])
                .is_none()
        );
        assert!(slot.preview_version(&[format!("{name}:42")]).is_none());
        assert!(
            slot.preview_version(&[dir.join("other.md").to_string_lossy().into_owned()])
                .is_none()
        );
        std::fs::write(&path, vec![b'a'; CHUNK + 1])?;
        assert!(slot.preview_version(files).is_none());
        load();
        assert!(slot.preview_version(files).is_none());
        assert!(slot.take(&path, None).is_some());
        std::fs::remove_file(path)?;
        std::fs::remove_dir(dir)
    }

    #[test]
    fn cli_preload_is_versioned_and_consumed_once() -> std::io::Result<()> {
        let dir = std::env::temp_dir().join(format!("ziedit-preload-{}", std::process::id()));
        std::fs::create_dir_all(&dir)?;
        let path = dir.join("note.md");
        let other = dir.join("other.md");
        let bytes = vec![b'x'; CHUNK + 17];
        std::fs::write(&path, &bytes)?;
        std::fs::write(&other, &bytes)?;
        let arg = format!("{}:12:2", path.display());
        let slot = CliPreloadCache::default();
        let load = || {
            let entry = PreloadedFile::read(&arg).expect("local Markdown");
            slot.0.lock().expect("slot").replace(entry);
        };
        load();
        let (mut cache, _, _) = slot.take(&path, None).expect("hit");
        assert_eq!(&*cache.read_chunk(1)?, &bytes[CHUNK..]);
        drop(cache);
        assert!(slot.take(&path, None).is_none());
        load();
        assert!(slot.take(&other, None).is_none());
        assert!(slot.take(&path, None).is_none());
        load();
        assert!(slot.take(&path, Some("UTF-16LE")).is_none());
        load();
        std::fs::File::options()
            .write(true)
            .open(&path)?
            .set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(1_600_000_000))?;
        assert!(slot.take(&path, None).is_none());
        load();
        std::fs::write(&path, "changed")?;
        assert!(slot.take(&path, None).is_none());
        std::fs::File::create(&path)?.set_len(READ_ALL_LIMIT + 1)?;
        assert!(PreloadedFile::read(&arg).is_none());
        std::fs::remove_file(path)?;
        std::fs::remove_file(other)?;
        std::fs::remove_dir(dir)
    }
}
