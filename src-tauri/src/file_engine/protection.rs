//! 操作保护材料。用户备份目录和恢复目录均不能替代此处的私有根。
//! 文件名只由后端标识派生。副本头与清单完全匹配后，才能读取、导出或删除。
use super::private_store as recovery;
use super::version::{FileVersion, file_id, path_id};
use crate::{encoding, error::ZiEditError, store::StagedFile};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub const DAY_MS: u64 = 86_400_000;
pub const DEFAULT_DAYS: u64 = 7;
const LAST_DATE_MS: u64 = 8_640_000_000_000_000;
pub const DISK_LIMIT: usize = 10 * 1024 * 1024;
// 旧编码的 10MiB 文件解码后的 UTF-8 正文可能更长。另存编辑内容不用原件编码。
pub const EDITED_LIMIT: usize = 3 * DISK_LIMIT;
const HEADER_LIMIT: usize = 256 * 1024;
const RECORD_LIMIT: usize = 16 * 1024 * 1024;
const SEAL_OVERHEAD: usize = 64 * 1024;

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn expiration(start: u64, days: u64) -> Option<u64> {
    if days == 0 {
        return None;
    }
    start
        .checked_add(days.checked_mul(DAY_MS)?)
        .filter(|v| *v <= LAST_DATE_MS)
}

pub fn error(code: &'static str) -> ZiEditError {
    ZiEditError::Msg(code.into())
}
pub fn failed() -> ZiEditError {
    error("PROTECTION_FAILED")
}
pub fn unavailable() -> ZiEditError {
    error("PROTECTION_UNAVAILABLE")
}
pub fn record_failed() -> ZiEditError {
    error("PROTECTION_RECORD_FAILED")
}

pub fn new_id() -> Result<String, ZiEditError> {
    let mut id = [0u8; 16];
    rustls::crypto::ring::default_provider()
        .secure_random
        .fill(&mut id)
        .map_err(|_| failed())?;
    Ok(format!("{:032x}", u128::from_le_bytes(id)))
}
pub fn valid_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Format {
    pub encoding: String,
    pub bom: String,
    pub line_endings: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delimiter: Option<String>,
}
impl Format {
    pub fn disk(version: &FileVersion) -> Self {
        Self {
            encoding: version.encoding.clone(),
            bom: version.bom.clone(),
            line_endings: version.line_endings.clone(),
            delimiter: None,
        }
    }
    pub fn edited(text: &str, delimiter: Option<String>) -> Self {
        let mut endings = 0;
        let mut iter = text.bytes().peekable();
        while let Some(ch) = iter.next() {
            match ch {
                b'\n' => endings |= 1,
                b'\r' if iter.next_if_eq(&b'\n').is_some() => endings |= 2,
                b'\r' => endings |= 4,
                _ => {}
            }
        }
        Self {
            encoding: "UTF-8".into(),
            bom: String::new(),
            line_endings: match endings {
                0 => "none",
                1 => "LF",
                2 => "CRLF",
                4 => "CR",
                _ => "mixed",
            }
            .into(),
            delimiter,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Role {
    Disk,
    Edited,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProtectionCopy {
    pub operation_id: String,
    pub target_id: String,
    pub copy_id: String,
    pub target: String,
    pub role: Role,
    pub format: Format,
    pub created_at: u64,
    pub expires_at: u64,
    pub size: usize,
    pub digest: String,
}

impl ProtectionCopy {
    pub fn decode(&self, bytes: &[u8]) -> Result<String, ZiEditError> {
        if self.role == Role::Edited {
            return String::from_utf8(bytes.to_vec()).map_err(|_| unavailable());
        }
        let (text, lossy) = encoding::decode(bytes, &self.format.encoding);
        if lossy {
            return Err(unavailable());
        }
        Ok(text)
    }
    fn valid_bytes(&self, bytes: &[u8]) -> bool {
        let limit = if self.role == Role::Edited {
            EDITED_LIMIT
        } else {
            DISK_LIMIT
        };
        self.size <= limit
            && bytes.len() == self.size
            && digest(bytes) == self.digest
            && match self.role {
                Role::Edited => {
                    self.format.encoding == "UTF-8"
                        && self.format.bom.is_empty()
                        && std::str::from_utf8(bytes).is_ok()
                }
                Role::Disk => {
                    encoding::from_bom(bytes).unwrap_or("") == self.format.bom
                        && encoding::canonical_name(&self.format.encoding)
                            .is_ok_and(|v| v == self.format.encoding)
                }
            }
    }
}

#[derive(Debug, Clone)]
pub struct ProtectionStore {
    pub root: PathBuf,
}

fn link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

impl ProtectionStore {
    pub fn new(config: &Path) -> Self {
        Self {
            root: config.join("protection"),
        }
    }

    fn check_owned(&self, meta: &fs::Metadata, directory: bool) -> Result<(), ZiEditError> {
        if link(meta) || (directory && !meta.is_dir()) || (!directory && !meta.is_file()) {
            return Err(failed());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let config = self
                .root
                .parent()
                .ok_or_else(failed)?
                .metadata()
                .map_err(|_| failed())?;
            if meta.uid() != config.uid()
                || meta.mode() & 0o077 != 0
                || (!directory && meta.nlink() != 1)
            {
                return Err(failed());
            }
        }
        Ok(())
    }

    /// 只在获准创建操作后才创建目录。已有的不安全目录绝不改权限或沿链接写出。
    fn root_ready(&self, create: bool) -> Result<bool, ZiEditError> {
        match fs::symlink_metadata(&self.root) {
            Ok(meta) => self.check_owned(&meta, true)?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                if !create {
                    return Ok(false);
                }
                recovery::prepare_snapshot_dir(&self.root, false).map_err(|_| failed())?;
                self.check_owned(
                    &fs::symlink_metadata(&self.root).map_err(|_| failed())?,
                    true,
                )?;
            }
            Err(_) => return Err(failed()),
        }
        Ok(true)
    }

    fn path(&self, id: &str, suffix: &str) -> Result<PathBuf, ZiEditError> {
        if !valid_id(id) {
            return Err(unavailable());
        }
        Ok(self.root.join(format!("{id}.{suffix}")))
    }

    fn read(&self, path: &Path, max_plain: usize) -> Result<(Vec<u8>, String), ZiEditError> {
        if !self.root_ready(false)? {
            return Err(unavailable());
        }
        let meta = fs::symlink_metadata(path).map_err(|_| unavailable())?;
        self.check_owned(&meta, false)?;
        let limit = max_plain + SEAL_OVERHEAD;
        if meta.len() > limit as u64 {
            return Err(unavailable());
        }
        let input = File::open(path).map_err(|_| unavailable())?;
        let identity = file_id(&input).map_err(|_| unavailable())?;
        self.check_owned(&input.metadata().map_err(|_| unavailable())?, false)?;
        let mut raw = Vec::with_capacity(meta.len() as usize);
        input
            .take(limit as u64 + 1)
            .read_to_end(&mut raw)
            .map_err(|_| unavailable())?;
        self.same_entry(path, &identity)?;
        if raw.len() != meta.len() as usize {
            return Err(unavailable());
        }
        Ok((
            recovery::open_private(&raw, max_plain).map_err(|_| unavailable())?,
            identity,
        ))
    }

    fn same_entry(&self, path: &Path, identity: &str) -> Result<(), ZiEditError> {
        if !self.root_ready(false)? {
            return Err(unavailable());
        }
        self.check_owned(
            &fs::symlink_metadata(path).map_err(|_| unavailable())?,
            false,
        )?;
        if path_id(path).map_err(|_| unavailable())? != identity {
            return Err(unavailable());
        }
        Ok(())
    }

    fn write(&self, path: &Path, bytes: &[u8], create: bool) -> Result<(), ZiEditError> {
        self.root_ready(true)?;
        let directory = path_id(&self.root).map_err(|_| failed())?;
        let old = match fs::symlink_metadata(path) {
            Ok(meta) if !create => {
                self.check_owned(&meta, false)?;
                Some(path_id(path).map_err(|_| failed())?)
            }
            Err(e) if create && e.kind() == io::ErrorKind::NotFound => None,
            _ => return Err(failed()),
        };
        let sealed = recovery::seal_persisted(bytes).map_err(|_| failed())?;
        let mut staged =
            StagedFile::write(path, &sealed, true, File::sync_all).map_err(|_| failed())?;
        if !self.root_ready(false)? || path_id(&self.root).map_err(|_| failed())? != directory {
            return Err(failed());
        }
        if let Some(id) = old {
            self.same_entry(path, &id)?;
            staged.replace(path).map_err(|_| failed())?;
        } else {
            staged.publish_new(path).map_err(|_| failed())?;
            staged
                .cleanup()
                .map_err(|_| error("PROTECTION_CLEANUP_FAILED"))?;
        }
        self.same_entry(path, &staged.id)
    }

    pub fn ids(&self) -> Result<Vec<String>, ZiEditError> {
        if !self.root_ready(false)? {
            return Ok(Vec::new());
        }
        let mut ids = Vec::new();
        for entry in fs::read_dir(&self.root).map_err(|_| record_failed())? {
            let name = entry.map_err(|_| record_failed())?.file_name();
            if let Some(id) = name
                .to_str()
                .and_then(|n| n.strip_suffix(".change"))
                .filter(|id| valid_id(id))
            {
                ids.push(id.to_owned());
            }
        }
        Ok(ids)
    }
    pub fn read_record(&self, id: &str) -> Result<Vec<u8>, ZiEditError> {
        self.read(&self.path(id, "change")?, RECORD_LIMIT)
            .map(|(bytes, _)| bytes)
            .map_err(|_| record_failed())
    }
    pub fn write_record(&self, id: &str, bytes: &[u8], create: bool) -> Result<(), ZiEditError> {
        if bytes.len() > RECORD_LIMIT {
            return Err(record_failed());
        }
        self.root_ready(true)?;
        self.write(&self.path(id, "change")?, bytes, create)
            .map_err(|_| record_failed())?;
        if self.read_record(id)? != bytes {
            return Err(record_failed());
        }
        Ok(())
    }
    pub fn remove_record(&self, id: &str, expected: &[u8]) -> Result<(), ZiEditError> {
        let path = self.path(id, "change")?;
        let (bytes, identity) = self.read(&path, RECORD_LIMIT)?;
        if bytes != expected {
            return Err(record_failed());
        }
        self.same_entry(&path, &identity)?;
        fs::remove_file(path).map_err(|_| error("PROTECTION_CLEANUP_FAILED"))
    }

    /// 头部与原字节一起密封。把另一项的合法副本复制到当前路径也不能通过归属校验。
    pub fn put(&self, copy: &ProtectionCopy, bytes: &[u8]) -> Result<(), ZiEditError> {
        if !copy.valid_bytes(bytes) {
            return Err(failed());
        }
        let mut plain = serde_json::to_vec(copy).map_err(|_| failed())?;
        if plain.len() > HEADER_LIMIT {
            return Err(failed());
        }
        plain.push(b'\n');
        plain.extend_from_slice(bytes);
        self.write(&self.path(&copy.copy_id, "copy")?, &plain, true)?;
        if self.get(copy).map_err(|_| failed())? != bytes {
            return Err(failed());
        }
        Ok(())
    }
    fn verified(&self, copy: &ProtectionCopy) -> Result<(Vec<u8>, String), ZiEditError> {
        let path = self.path(&copy.copy_id, "copy")?;
        let (mut plain, id) = self.read(&path, EDITED_LIMIT + HEADER_LIMIT + 1)?;
        let boundary = plain
            .iter()
            .take(HEADER_LIMIT + 1)
            .position(|b| *b == b'\n')
            .ok_or_else(unavailable)?;
        let header: ProtectionCopy =
            serde_json::from_slice(&plain[..boundary]).map_err(|_| unavailable())?;
        if &header != copy || !copy.valid_bytes(&plain[boundary + 1..]) {
            return Err(unavailable());
        }
        plain.drain(..=boundary);
        Ok((plain, id))
    }
    pub fn get(&self, copy: &ProtectionCopy) -> Result<Vec<u8>, ZiEditError> {
        self.verified(copy).map(|(bytes, _)| bytes)
    }
    pub fn remove_copy(&self, copy: &ProtectionCopy) -> Result<(), ZiEditError> {
        let path = self.path(&copy.copy_id, "copy")?;
        if let Err(e) = fs::symlink_metadata(&path)
            && e.kind() == io::ErrorKind::NotFound
        {
            return Ok(());
        }
        let (_, identity) = self.verified(copy)?;
        self.same_entry(&path, &identity)?;
        fs::remove_file(path).map_err(|_| error("PROTECTION_CLEANUP_FAILED"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::file_engine::{
        change_record::{self, ChangeInput},
        version::FileVersion,
    };
    use std::cell::Cell;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ziedit-protect-{tag}-{}-{}",
            std::process::id(),
            new_id().unwrap()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn retention_clock_separates_default_seven_and_new_fourteen_day_copies() {
        let root = temp_dir("retention");
        let target = root.join("doc.txt");
        let store = ProtectionStore::new(&root);
        let start = 1_700_000_000_000_u64;
        let now = Cell::new(start);

        fs::write(&target, b"disk-v1").unwrap();
        let before1 = FileVersion::capture(&target, "UTF-8").unwrap();
        let format1 = Format::disk(&before1);
        let res7 = change_record::commit(
            &store,
            ChangeInput {
                target: target.to_str().unwrap(),
                before: &before1,
                after: b"restored-v1",
                format: &format1,
                edited: Some(("edit-v1", None)),
                days: DEFAULT_DAYS,
            },
            || now.get(),
            || false,
        )
        .unwrap();
        assert_eq!(res7.copy_ids.len(), 2);

        // 改设为 14 天后创建第二批副本：只影响新副本，旧副本仍按 7 天到期。
        let before2 = FileVersion::capture(&target, "UTF-8").unwrap();
        let format2 = Format::disk(&before2);
        let res14 = change_record::commit(
            &store,
            ChangeInput {
                target: target.to_str().unwrap(),
                before: &before2,
                after: b"restored-v2",
                format: &format2,
                edited: Some(("edit-v2", None)),
                days: 14,
            },
            || now.get(),
            || false,
        )
        .unwrap();
        assert_eq!(res14.copy_ids.len(), 2);

        // 第 7 天前一毫秒：两批共 4 份都可用。
        now.set(start + 7 * DAY_MS - 1);
        let day7_minus = change_record::list(&store, None, None, 0, 20, now.get()).unwrap();
        assert_eq!(day7_minus.items.len(), 4);
        assert!(day7_minus.items.iter().all(|i| i.available));

        // 第 8 天：7 天旧副本已清理，14 天新副本仍可读。
        now.set(start + 8 * DAY_MS);
        let day8 = change_record::list(&store, None, None, 0, 20, now.get()).unwrap();
        assert_eq!(day8.items.len(), 2);
        assert!(
            day8.items
                .iter()
                .all(|i| i.available && i.copy.operation_id == res14.operation_id)
        );
        for item in &day8.items {
            let (_, bytes) = change_record::read_copy(
                &store,
                &item.copy.operation_id,
                &item.copy.target_id,
                &item.copy.copy_id,
                now.get(),
            )
            .unwrap();
            assert!(!bytes.is_empty());
        }
        assert!(
            change_record::read_copy(
                &store,
                &res7.operation_id,
                &res7.target_id,
                &res7.copy_ids[0],
                now.get(),
            )
            .is_err()
        );

        // 第 14 天：新副本与记录全部清理完毕。
        now.set(start + 14 * DAY_MS);
        let day14 = change_record::list(&store, None, None, 0, 20, now.get()).unwrap();
        assert!(day14.items.is_empty());
        assert!(day14.errors.is_empty());
        assert!(store.ids().unwrap().is_empty());

        fs::remove_dir_all(root).unwrap();
    }
}
