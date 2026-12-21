//! 单目标提交。进程内同时锁住目录项与文件身份，外部变化在准备前、发布前及回读时复核。
//! 最后一次检查与覆盖之间仍没有跨进程比较交换能力；仅新建由文件系统保证不覆盖。
use super::version::FileVersion;
use crate::{error::ZiEditError, store::StagedFile};
use sha2::{Digest, Sha256};
use std::fs::File;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io;
use std::path::Path;
use std::sync::Mutex;

pub struct WriteTarget<'a> {
    path: &'a Path,
    expected: FileVersion,
    source: Option<&'a Path>,
    output_encoding: Option<&'a str>,
}

#[derive(Debug)]
pub struct CommitReceipt {
    pub version: FileVersion,
    pub cleanup_failed: bool,
}

// 固定容量，避免按用户提供的任意路径永久积累锁。冲突只会多串行化一次。
static LOCKS: [Mutex<()>; 128] = [const { Mutex::new(()) }; 128];

fn lock_slot(key: &str) -> usize {
    let mut hash = DefaultHasher::new();
    key.hash(&mut hash);
    hash.finish() as usize % LOCKS.len()
}

impl<'a> WriteTarget<'a> {
    pub fn new(path: &'a Path, expected: FileVersion, source: Option<&'a Path>) -> Self {
        Self {
            path,
            expected,
            source,
            output_encoding: None,
        }
    }

    /// 历史恢复的写前版和写后版编码可能不同。前者始终按已确认的原件校验。
    pub(crate) fn with_output_encoding(mut self, encoding: &'a str) -> Self {
        self.output_encoding = Some(encoding);
        self
    }

    pub fn commit(
        &self,
        bytes: &[u8],
        prepare: impl FnOnce() -> Result<(), ZiEditError>,
        cancelled: impl Fn() -> bool,
    ) -> Result<CommitReceipt, ZiEditError> {
        self.commit_with(bytes, prepare, cancelled, File::sync_all, || {})
    }

    pub(crate) fn commit_with(
        &self,
        bytes: &[u8],
        prepare: impl FnOnce() -> Result<(), ZiEditError>,
        cancelled: impl Fn() -> bool,
        sync: impl FnOnce(&File) -> io::Result<()>,
        after_publish: impl FnOnce(),
    ) -> Result<CommitReceipt, ZiEditError> {
        let entry = lock_slot(&self.expected.entry_key());
        let entity = self
            .expected
            .file_id
            .as_deref()
            .map(lock_slot)
            .unwrap_or(entry);
        let mut slots = [entry, entity];
        slots.sort_unstable();
        let lock = |slot: usize| {
            LOCKS[slot]
                .lock()
                .map_err(|_| ZiEditError::Msg("INVALID_WRITE_TARGET".into()))
        };
        let _first = lock(slots[0])?;
        let _second = (slots[1] != slots[0]).then(|| lock(slots[1])).transpose()?;
        let check_cancelled = || {
            if cancelled() {
                return Err(ZiEditError::Msg("CANCELLED".into()));
            }
            Ok(())
        };
        check_cancelled()?;
        let path = self.expected.verify(self.path, self.source)?;
        check_cancelled()?;
        prepare()?;
        check_cancelled()?;
        let digest = format!("{:x}", Sha256::digest(bytes));
        let mut staged = StagedFile::write(&path, bytes, false, sync)?;
        let publish = (|| -> Result<(), ZiEditError> {
            self.expected.verify(self.path, self.source)?;
            check_cancelled()?;
            if self.expected.absent {
                staged.publish_new(&path).map_err(|e| match e.kind() {
                    io::ErrorKind::AlreadyExists => ZiEditError::Exists,
                    io::ErrorKind::Unsupported => ZiEditError::Msg("UNSAFE_CREATE".into()),
                    _ => ZiEditError::Io(e),
                })?;
            } else {
                staged.replace(&path)?;
            }
            Ok(())
        })();
        let cleanup_failed = staged.cleanup().is_err();
        if let Err(e) = publish {
            return if cleanup_failed {
                Err(ZiEditError::Msg(format!("{e}\nTEMP_CLEANUP_FAILED")))
            } else {
                Err(e)
            };
        }

        // 发布后取消不能撤销已落盘的文件。若第三方已替换目标，既不误报成功也不回滚覆盖。
        after_publish();
        let unverified = || {
            ZiEditError::Msg(
                if cleanup_failed {
                    "WRITE_UNVERIFIED\nTEMP_CLEANUP_FAILED"
                } else {
                    "WRITE_UNVERIFIED"
                }
                .into(),
            )
        };
        let version = FileVersion::capture(
            self.path,
            self.output_encoding.unwrap_or(&self.expected.encoding),
        )
        .map_err(|_| unverified())?;
        if version.parent_id != self.expected.parent_id
            || version.entry_key() != self.expected.entry_key()
            || version.file_id.as_ref() != Some(&staged.id)
            || version.len != bytes.len() as u64
            || version.content_digest != digest
        {
            return Err(unverified());
        }
        Ok(CommitReceipt {
            version,
            cleanup_failed,
        })
    }
}
