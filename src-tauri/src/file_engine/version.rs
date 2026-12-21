//! 绑定实际目录、文件身份与原始字节。内容摘要取自交给解码器的同一份字节。
use super::{CHUNK, ChunkCache, CodeUnit};
use crate::{encoding, error::ZiEditError, paths};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FileVersion {
    pub resolved_parent: String,
    pub parent_id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_id: Option<String>,
    pub absent: bool,
    pub len: u64,
    pub modified_ms: u64,
    pub content_digest: String,
    pub encoding: String,
    pub bom: String,
    pub line_endings: String,
}

pub(super) fn invalid_target() -> ZiEditError {
    ZiEditError::Msg("INVALID_WRITE_TARGET".into())
}

#[cfg(unix)]
pub(crate) fn file_id(file: &File) -> io::Result<String> {
    use std::os::unix::fs::MetadataExt;
    let meta = file.metadata()?;
    Ok(format!("{:x}:{:x}", meta.dev(), meta.ino()))
}

#[cfg(windows)]
pub(crate) fn file_id(file: &File) -> io::Result<String> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
    };
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: file 在调用期间持有句柄，info 为可写且完整的输出结构。
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(format!(
        "{:x}:{:08x}{:08x}",
        info.dwVolumeSerialNumber, info.nFileIndexHigh, info.nFileIndexLow
    ))
}

pub(crate) fn path_id(path: &Path) -> io::Result<String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let meta = fs::metadata(path)?;
        Ok(format!("{:x}:{:x}", meta.dev(), meta.ino()))
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_READ_ATTRIBUTES,
        };
        let file = fs::OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(path)?;
        file_id(&file)
    }
}

/// 不存在时只解析父目录。断链、目录、命名管道、备用数据流均不可充当待新建文件。
fn resolved_path(path: &Path) -> Result<PathBuf, ZiEditError> {
    paths::reject_device_path(path.to_str().ok_or_else(invalid_target)?)?;
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(invalid_target)?;
    #[cfg(windows)]
    if name.contains(':') || name.ends_with([' ', '.']) {
        return Err(invalid_target());
    }
    let resolved = match fs::symlink_metadata(path) {
        Ok(_) => {
            let real = fs::canonicalize(path)?;
            if !real.metadata()?.is_file() {
                return Err(invalid_target());
            }
            real
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            let parent = path
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or(Path::new("."));
            let real = fs::canonicalize(parent)?;
            if !real.is_dir() {
                return Err(invalid_target());
            }
            real.join(name)
        }
        Err(e) => return Err(e.into()),
    };
    resolved.to_str().ok_or_else(invalid_target)?;
    paths::reject_device_path(&paths::display_path(&resolved))?;
    Ok(resolved)
}

impl FileVersion {
    /// 文件版本预检。缺失是独立状态，零字节文件始终有身份和摘要。
    pub fn capture(path: &Path, encoding_name: &str) -> Result<Self, ZiEditError> {
        let mut version = Self::identity(path, encoding_name)?;
        if version.absent {
            return Ok(version);
        }
        let mut file = File::open(path)?;
        if Some(file_id(&file)?) != version.file_id {
            return Err(ZiEditError::ExternalChanged);
        }
        let mut profile = Profile::new(&version.encoding);
        let mut buf = vec![0; CHUNK];
        let mut remaining = version.len;
        while remaining > 0 {
            let step = remaining.min(CHUNK as u64) as usize;
            file.read_exact(&mut buf[..step])?;
            profile.observe(&buf[..step]);
            remaining -= step as u64;
        }
        if Self::identity(path, &version.encoding)? != version {
            return Err(ZiEditError::ExternalChanged);
        }
        profile.finish(&mut version);
        Ok(version)
    }

    /// 只为实际供编辑器读取的缓存建立基线。旧块若被外部等长改写，保存时摘要会失配。
    pub(crate) fn from_loaded(
        path: &Path,
        cache: &ChunkCache,
        bytes: &[u8],
        encoding_name: &str,
    ) -> Result<Self, ZiEditError> {
        Self::from_read(path, &cache.file, bytes, encoding_name)
    }

    pub(crate) fn from_read(
        path: &Path,
        file: &File,
        bytes: &[u8],
        encoding_name: &str,
    ) -> Result<Self, ZiEditError> {
        let mut version = Self::identity(path, encoding_name)?;
        if Some(file_id(file)?) != version.file_id || version.len != bytes.len() as u64 {
            return Err(ZiEditError::ExternalChanged);
        }
        let mut profile = Profile::new(&version.encoding);
        for chunk in bytes.chunks(CHUNK) {
            profile.observe(chunk);
        }
        profile.finish(&mut version);
        Ok(version)
    }

    fn identity(path: &Path, encoding_name: &str) -> Result<Self, ZiEditError> {
        let resolved = resolved_path(path)?;
        let parent = resolved.parent().ok_or_else(invalid_target)?;
        let name = resolved
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(invalid_target)?;
        let (file_id, len, modified_ms) = match fs::metadata(&resolved) {
            Ok(meta) if meta.is_file() => {
                let modified_ms = meta
                    .modified()?
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0);
                (Some(path_id(&resolved)?), meta.len(), modified_ms)
            }
            Ok(_) => return Err(invalid_target()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => (None, 0, 0),
            Err(e) => return Err(e.into()),
        };
        Ok(Self {
            resolved_parent: paths::display_path(parent),
            parent_id: path_id(parent)?,
            name: name.to_owned(),
            absent: file_id.is_none(),
            file_id,
            len,
            modified_ms,
            content_digest: String::new(),
            encoding: encoding::canonical_name(encoding_name)?.to_owned(),
            bom: String::new(),
            line_endings: "none".into(),
        })
    }

    /// 锁键与文件身份分开，原子替换改变身份后仍锁住同一个目录项。
    pub(super) fn entry_key(&self) -> String {
        format!("{}/{}", self.parent_id, self.name.to_lowercase())
    }

    pub fn reject_alias(&self, source: &Path) -> Result<(), ZiEditError> {
        let other = match Self::identity(source, &self.encoding) {
            Ok(v) => v,
            // 旧目录也被移除时，缓冲仍允许另存。目标父目录已经通过预检。
            Err(ZiEditError::Io(e)) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e),
        };
        let same_file = self.file_id.is_some() && self.file_id == other.file_id;
        let same_entry = self.parent_id == other.parent_id
            && (self.name == other.name
                || (cfg!(windows) && self.entry_key() == other.entry_key()));
        if same_file || same_entry {
            return Err(ZiEditError::Msg("SAME_FILE".into()));
        }
        Ok(())
    }

    /// 路径始终由本机重新解析；传入的版本仅供比较，绝不作为实际写入路径。
    pub(super) fn verify(
        &self,
        path: &Path,
        source: Option<&Path>,
    ) -> Result<PathBuf, ZiEditError> {
        let current = Self::capture(path, &self.encoding)?;
        if self.absent && !current.absent {
            return Err(ZiEditError::Exists);
        }
        if *self != current {
            return Err(ZiEditError::ExternalChanged);
        }
        if let Some(source) = source {
            current.reject_alias(source)?;
        }
        let path = Path::new(&current.resolved_parent).join(current.name);
        if !current.absent && fs::metadata(&path)?.permissions().readonly() {
            return Err(
                io::Error::new(io::ErrorKind::PermissionDenied, "File is read-only").into(),
            );
        }
        Ok(path)
    }
}

/// 输入每次都是完整 CHUNK 或末块，CHUNK 为 4 的倍数，UTF-16/32 码元不会跨块拆分。
struct Profile {
    digest: Sha256,
    bom: Option<&'static str>,
    unit: CodeUnit,
    previous_cr: bool,
    endings: u8,
}

impl Profile {
    fn new(encoding: &str) -> Self {
        Self {
            digest: Sha256::new(),
            bom: None,
            unit: CodeUnit::from_encoding_name(encoding),
            previous_cr: false,
            endings: 0,
        }
    }

    fn observe(&mut self, bytes: &[u8]) {
        self.digest.update(bytes);
        self.bom
            .get_or_insert_with(|| encoding::from_bom(bytes).unwrap_or(""));
        if self.endings.count_ones() > 1 {
            return;
        }
        for raw in bytes.chunks_exact(self.unit.width() as usize) {
            let value = self.unit.read(raw, 0);
            if value == 10 {
                self.endings |= if self.previous_cr { 2 } else { 1 };
            } else if self.previous_cr {
                self.endings |= 4;
            }
            self.previous_cr = value == 13;
        }
    }

    fn finish(mut self, version: &mut FileVersion) {
        if self.previous_cr {
            self.endings |= 4;
        }
        version.content_digest = format!("{:x}", self.digest.finalize());
        version.bom = self.bom.unwrap_or("").to_owned();
        version.line_endings = match self.endings {
            0 => "none",
            1 => "LF",
            2 => "CRLF",
            4 => "CR",
            _ => "mixed",
        }
        .into();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("ziedit-version-{}-{name}", std::process::id()))
    }

    #[test]
    fn version_binds_loaded_bytes_encoding_and_cross_chunk_line_endings() {
        let path = fixture("profile");
        for (name, bom) in [
            ("UTF-8", &[0xef, 0xbb, 0xbf][..]),
            ("UTF-16BE", &[0xfe, 0xff][..]),
            ("UTF-16LE", &[0xff, 0xfe][..]),
            ("UTF-32LE", &[0xff, 0xfe, 0, 0][..]),
            ("UTF-32BE", &[0, 0, 0xfe, 0xff][..]),
        ] {
            let width = CodeUnit::from_encoding_name(name).width() as usize;
            let mut text = "a".repeat((CHUNK - bom.len()) / width - 1);
            text.push_str("\r\n甲");
            let bytes = encoding::encode_preserving_bom(&text, name, bom).unwrap();
            fs::write(&path, &bytes).unwrap();
            let mut cache = ChunkCache::open(&path).unwrap();
            let mut loaded = cache.read_chunk(0).unwrap().to_vec();
            loaded.extend_from_slice(&cache.read_chunk(1).unwrap());
            let version = FileVersion::from_loaded(&path, &cache, &loaded, name).unwrap();
            assert_eq!(version, FileVersion::capture(&path, name).unwrap());
            assert_eq!(
                version.content_digest,
                format!("{:x}", Sha256::digest(&bytes))
            );
            assert_eq!(version.line_endings, "CRLF");
            assert_eq!(version.bom, name);
            assert_eq!(version.encoding, name);
        }
        fs::write(&path, b"lf\ncr\r").unwrap();
        assert_eq!(
            FileVersion::capture(&path, "utf8").unwrap().line_endings,
            "mixed"
        );
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn identity_detects_replaced_parent_and_reused_name() {
        let path = fixture("identity");
        let moved = fixture("identity-old");
        fs::create_dir(&path).unwrap();
        let file = path.join("notes.txt");
        let absent = FileVersion::capture(&file, "UTF-8").unwrap();
        fs::rename(&path, &moved).unwrap();
        fs::create_dir(&path).unwrap();
        assert!(matches!(
            absent.verify(&file, None),
            Err(ZiEditError::ExternalChanged)
        ));
        fs::write(&file, b"old").unwrap();
        let version = FileVersion::capture(&file, "UTF-8").unwrap();
        let mtime = file.metadata().unwrap().modified().unwrap();
        fs::rename(&file, moved.join("old.txt")).unwrap();
        fs::write(&file, b"old").unwrap();
        File::options()
            .write(true)
            .open(&file)
            .unwrap()
            .set_modified(mtime)
            .unwrap();
        let replaced = FileVersion::capture(&file, "UTF-8").unwrap();
        assert_eq!(version.content_digest, replaced.content_digest);
        assert_eq!(version.modified_ms, replaced.modified_ms);
        assert_ne!(version.file_id, replaced.file_id);
        assert!(matches!(
            version.verify(&file, None),
            Err(ZiEditError::ExternalChanged)
        ));
        fs::remove_dir_all(path).unwrap();
        fs::remove_dir_all(moved).unwrap();
    }

    #[test]
    fn missing_source_still_allows_copy_but_not_same_entry_or_devices() {
        let path = fixture("missing");
        let absent = FileVersion::capture(&path, "UTF-8").unwrap();
        assert_eq!(
            absent.reject_alias(&path).unwrap_err().to_string(),
            "SAME_FILE"
        );
        absent
            .reject_alias(&fixture("missing-dir").join("file.txt"))
            .unwrap();
        assert!(FileVersion::capture(Path::new(r"\\.\NUL"), "UTF-8").is_err());
        assert!(FileVersion::capture(&path, "imaginary-encoding").is_err());
    }
}
