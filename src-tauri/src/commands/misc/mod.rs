//! misc —— 杂项命令：保存（含滚动备份）/全量读取/JSON 格式化/校验和/回收站删除/跨文件搜索/Hex 查找

mod backup;
#[cfg(test)]
mod backup_tests;
mod base64;
mod history;
mod logs;
mod media;
mod settings;
#[cfg(test)]
mod snapshot_tests;
mod text_io;
mod tools;

pub use backup::*;
pub use base64::*;
pub(crate) use history::HistoryRegistry;
pub use logs::*;
pub use media::*;
pub(crate) use settings::retention_days;
pub use settings::*;
pub use text_io::*;
pub use tools::*;

use crate::commands::recovery::storage_stats::{self, ClearDirResult, StorageDirStats};
use crate::encoding;
use crate::error::ZiEditError;
use serde::Serialize;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::io::Read;
#[cfg(test)]
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::SystemTime;
