//! compare —— 深度对比核心（ADR 010）
//! 行哈希流式 diff：每行两个 64 位哈希（原始字节 / 解码文本），similar 跑在哈希序列上；
//! 内存 = 行数 × 16 字节；超阈值（500 万行）降级为 4KB 锚点窗口哈希的块级对比。
//! 纯 Rust 核心，不依赖 tauri 运行时（可独立单测）；性能红线：顺序流式，不整文件驻留。

mod diff;
mod line_scan;
mod normalize;
mod search;
#[cfg(test)]
mod tests_core;
#[cfg(test)]
mod tests_line_scan;
#[cfg(test)]
mod tests_search;
mod width;
mod window_read;

pub use diff::*;
pub use line_scan::*;
pub use normalize::*;
pub use search::*;
pub use width::*;
pub use window_read::*;

pub mod detect;
mod input;
pub mod office;
pub mod snapshot;
pub mod xdiff;
pub use input::{InputState, input_binary, input_state, inputs_binary};

use std::collections::hash_map::DefaultHasher;
use std::fs::File;
use std::hash::{Hash, Hasher};
use std::io::{BufRead, BufReader, Read};
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use similar::{Algorithm, capture_diff_slices_deadline};

use crate::encoding;

/// 行哈希降级阈值（可在设置调整的候选项）
pub const LINE_LIMIT: u64 = 5_000_000;
/// 单行超过该字节数时停止行级哈希，调用方改走窗口降级。先于上限判断读完整行会把无换行文件整段载入。
pub const MAX_COMPARE_LINE_BYTES: usize = 1024 * 1024;
/// compare_detail 单次行窗口上限
pub const DETAIL_WINDOW: u64 = 2_000;
/// compare_detail 文本侧单次窗口的原始行字节预算：窗口只按行数钳制时，长行块（JSONL / SQL 转储，
/// 单行可至 [`MAX_COMPARE_LINE_BYTES`]）的一次详情可达数百 MB 乃至 GB 级；超出预算的行不下发。
pub const DETAIL_BYTE_BUDGET: usize = 16 * 1024 * 1024;
/// diff 兜底 deadline（≈3s）：超时 similar 返回非最小但**合法**的 diff
/// （剩余区间按 delete+insert 切分，行号区间仍正确）。
/// 采样预检 [`should_degrade`] 已把会触发该情形的「整体改写型」输入几乎排除，
/// 此值只防御采样漏网的病态形态（如行序重排：采样命中率高、Myers 代价仍高）；
/// 500 万行阈值与既有降级语义不受影响。
pub const DIFF_DEADLINE: Duration = Duration::from_secs(3);
