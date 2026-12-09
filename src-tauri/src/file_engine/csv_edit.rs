//! CSV 全记录查找与记录级补丁保存。
//!
//! 查找复用记录索引，不把可见窗口当作全集；保存只序列化补丁记录，其他字节经
//! 同目录原子临时文件流式复制。本模块不依赖 Tauri 运行时，可独立单测。

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(test)]
use sha2::{Digest, Sha256};
#[cfg(test)]
use std::path::PathBuf;

pub const CSV_EDIT_LIMIT: u64 = 10 * 1024 * 1024;
const RECORD_READ_LIMIT: u64 = 4 * 1024 * 1024;
const SCAN_BUF: usize = 64 * 1024;
const INDEX_RECORD_LIMIT: usize = 2_000_000;
const DEFAULT_MATCH_LIMIT: usize = 2_000;
const MAX_MATCH_LIMIT: usize = 10_000;
const MAX_PATCH_RECORDS: usize = 10_000;
const MAX_PATCH_CELLS: usize = 100_000;
const MAX_CELLS_PER_RECORD: usize = 10_000;
const MAX_CELL_BYTES: usize = 1024 * 1024;
const EXTERNAL_CHANGED: &str = "EXTERNAL_CHANGED: file changed while preparing save";

/// 表头前缀（最多 64KiB）猜分隔符：记录界与单元格解析都依赖分隔符——引号只有出现在字段起始处
/// 才开启引号字段（RFC 4180），字段起始的判定需要知道分隔符字符。
fn head_delimiter(f: &mut File, len: u64, encoding: &str) -> std::io::Result<char> {
    let want = len.min(SCAN_BUF as u64) as usize;
    let mut raw = vec![0u8; want];
    f.seek(SeekFrom::Start(0))?;
    f.read_exact(&mut raw)?;
    if encoding.starts_with("UTF-16") {
        raw.truncate(raw.len() & !1);
    }
    let (text, _) = crate::encoding::decode(&raw, encoding);
    Ok(sniff_delimiter(&text))
}

/// 解析本次操作使用的分隔符：显式给定时照用；否则从表头前缀猜测（记录界与单元格解析同源）。
pub fn resolve_delimiter(
    f: &mut File,
    len: u64,
    encoding: &str,
    explicit: &str,
) -> Result<char, String> {
    match delimiter_char(explicit)? {
        Some(delim) => Ok(delim),
        None if len == 0 => Ok(','),
        None => head_delimiter(f, len, encoding).map_err(|e| e.to_string()),
    }
}

/// 流式扫描记录边界：返回每条记录的起始字节偏移。
/// 引号内（`"` 开启/关闭，`""` 转义）的 CR/LF 与分隔符都是字段内容；引号外 LF、lone CR、CRLF 是
/// 记录界。引号只在字段起始处开启——未加引号字段里的引号（如 `5"`）是字面字符，不得吞掉后续
/// 记录界。文件开头的 BOM 不改变字段起始判定。
pub fn scan_offsets(
    f: &mut File,
    len: u64,
    encoding: &str,
    delim: char,
) -> std::io::Result<Vec<u64>> {
    let utf16 = match encoding {
        "UTF-16LE" => Some(true),
        "UTF-16BE" => Some(false),
        _ => None,
    };
    let width = if utf16.is_some() { 2 } else { 1 };
    if !len.is_multiple_of(width as u64) {
        return Err(std::io::Error::other("CSV_INVALID_UTF16:odd byte length"));
    }
    let delim_unit = u16::try_from(u32::from(delim)).unwrap_or(u16::MAX);
    let mut offsets = vec![0u64];
    let mut buf = vec![0u8; SCAN_BUF];
    let mut in_quotes = false;
    // 刚读到引号字段的收尾引号：紧跟的第二个引号是 `""` 转义
    let mut quote_closed = false;
    // 当前单元处于字段起始（记录开始 / 分隔符之后）：只有这里的引号开启引号字段
    let mut at_field_start = true;
    let mut pos: u64 = 0;
    let mut prev: u16 = 0;
    f.seek(SeekFrom::Start(0))?;
    while pos < len {
        let n = (len - pos).min(SCAN_BUF as u64) as usize;
        f.read_exact(&mut buf[..n])?;
        for (i, unit) in buf[..n].chunks_exact(width).enumerate() {
            let b = match utf16 {
                Some(true) => u16::from_le_bytes([unit[0], unit[1]]),
                Some(false) => u16::from_be_bytes([unit[0], unit[1]]),
                None => unit[0] as u16,
            };
            let next = pos + ((i + 1) * width) as u64;
            // 文件开头的 BOM（UTF-16 的 U+FEFF / UTF-8 的 EF BB BF）不算字段内容
            let at = (i as u64) * (width as u64);
            let is_bom = b == 0xFEFF
                || (pos == 0 && at == 0 && b == 0xEF)
                || (pos == 0 && at == 1 && b == 0xBB)
                || (pos == 0 && at == 2 && b == 0xBF);
            if in_quotes {
                if b == b'"' as u16 {
                    in_quotes = false;
                    quote_closed = true;
                }
            } else if quote_closed && b == b'"' as u16 {
                // `""` 转义：回到引号字段内
                quote_closed = false;
                in_quotes = true;
            } else if b == 13 {
                // lone \r 与 \r\n 的 \r 都在此切记录
                quote_closed = false;
                at_field_start = true;
                let start = next;
                if start < len {
                    offsets.push(start);
                }
            } else if b == 10 {
                quote_closed = false;
                at_field_start = true;
                // \r\n：\r 已切过，\n 不再切
                if prev == b'\r' as u16 {
                    if let Some(last) = offsets.last_mut() {
                        *last = next;
                    }
                } else {
                    let start = next;
                    if start < len {
                        offsets.push(start);
                    }
                }
            } else if is_bom {
                // BOM：保持字段起始判定
            } else {
                quote_closed = false;
                if b == b'"' as u16 {
                    in_quotes |= at_field_start;
                    at_field_start = false;
                } else {
                    at_field_start = b == delim_unit;
                }
            }
            prev = b;
            if offsets.len() > INDEX_RECORD_LIMIT {
                return Err(std::io::Error::other(
                    "CSV_INDEX_TOO_LARGE:2000000 records; use source view",
                ));
            }
        }
        pos += n as u64;
    }
    if len == 0 {
        offsets.clear();
    } else if *offsets.last().unwrap() >= len {
        offsets.pop();
    }
    Ok(offsets)
}

/// 单条记录的字节长度；越界或超限返回既有哨兵（阅读路径 4MiB / 编辑路径 10MiB）。
/// 阅读与编辑两条路径共用，顺序读取器与逐条读取报出的错误串因此不会漂移。
fn record_len(start: u64, end: u64, limit: u64) -> std::io::Result<usize> {
    if end < start || end - start > limit {
        return Err(std::io::Error::other(format!(
            "CSV_RECORD_TOO_LARGE:{}MiB; use source view",
            limit / 1048576
        )));
    }
    Ok((end - start) as usize)
}

/// 读取 [start, end)；单记录上限 limit。编辑路径按记录号跳跃访问，仍用逐条 seek。
fn read_at_limited(f: &mut File, start: u64, end: u64, limit: u64) -> std::io::Result<Vec<u8>> {
    let mut out = vec![0u8; record_len(start, end, limit)?];
    f.seek(SeekFrom::Start(start))?;
    f.read_exact(&mut out)?;
    Ok(out)
}

/// 全记录查找的顺序读取器。记录按偏移升序到达，逐条 seek+read 在数十万行的文件上是
/// 每条记录两次系统调用；这里改为 64KiB 顺序读，overlay 覆盖的记录（不读盘）用一次 seek
/// 越过。交付的字节区间与逐条 `read_at_limited` 完全一致，单记录上限哨兵也共用 record_len。
struct SequentialReader {
    reader: BufReader<File>,
    /// 读取器的逻辑游标（已交付的字节数）：seek_relative 不回报位置，由调用方自行跟踪。
    cursor: u64,
}

impl SequentialReader {
    fn open(path: &Path) -> std::io::Result<Self> {
        Ok(Self {
            reader: BufReader::with_capacity(SCAN_BUF, File::open(path)?),
            cursor: 0,
        })
    }

    /// 读取 [start, end) 到 raw（复用其容量）。超限时不移动游标，直接返回哨兵。
    fn read_into(
        &mut self,
        start: u64,
        end: u64,
        limit: u64,
        raw: &mut Vec<u8>,
    ) -> std::io::Result<()> {
        let len = record_len(start, end, limit)?;
        match start.cmp(&self.cursor) {
            std::cmp::Ordering::Equal => {}
            // 落在缓冲区内则直接前移；越过缓冲才是底层的一次相对 seek
            std::cmp::Ordering::Greater => {
                self.reader.seek_relative((start - self.cursor) as i64)?;
            }
            // 回退只发生在嗅探分隔符之后重读首记录：绝对 seek
            std::cmp::Ordering::Less => {
                self.reader.seek(SeekFrom::Start(start))?;
            }
        }
        self.cursor = start;
        raw.clear();
        raw.resize(len, 0);
        self.reader.read_exact(raw)?;
        self.cursor = end;
        Ok(())
    }
}

/// 记录文本 → 单元格（阅读器兼容的宽松 RFC 4180 投影；引号只在字段起始处开启。
pub fn split_cells(text: &str, delim: char) -> Vec<String> {
    let cs: Vec<char> = text.chars().collect();
    let mut out: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut in_q = false;
    let mut quote_closed = false;
    let mut at_field_start = true;
    let mut i = 0;
    while i < cs.len() {
        let c = cs[i];
        if in_q {
            if c == '"' {
                if i + 1 < cs.len() && cs[i + 1] == '"' {
                    cur.push('"'); // "" 转义为字面引号
                    i += 2;
                    continue;
                }
                in_q = false;
                quote_closed = true;
            } else {
                cur.push(c);
            }
        } else if quote_closed && c == '"' {
            cur.push('"'); // 收尾引号后的引号：转义的字面引号
            quote_closed = false;
            in_q = true;
        } else {
            quote_closed = false;
            if c == '"' && at_field_start {
                in_q = true;
                at_field_start = false;
            } else if c == delim {
                out.push(std::mem::take(&mut cur));
                at_field_start = true;
            } else {
                cur.push(c);
                at_field_start = false;
            }
        }
        i += 1;
    }
    out.push(cur);
    out
}

pub fn sniff_delimiter(text: &str) -> char {
    let mut best = (',', 0);
    for candidate in [',', ';', '\t'] {
        let count = split_cells(text, candidate).len() - 1;
        if count > best.1 {
            best = (candidate, count);
        }
    }
    best.0
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CsvFindOptions {
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub whole_word: bool,
    #[serde(default)]
    pub regex: bool,
    /// 空串表示按完整首记录嗅探；否则必须恰好一个字符。
    #[serde(default)]
    pub delim: String,
    #[serde(default)]
    pub encoding_name: Option<String>,
    #[serde(default)]
    pub max_matches: Option<usize>,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CsvRecordPatch {
    pub record_no: u64,
    pub cells: Vec<String>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CsvMatch {
    pub record_no: u64,
    /// 零基列号，与 cells[] 下标一致。
    pub col: u64,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CsvFindResult {
    pub matches: Vec<CsvMatch>,
    pub truncated: bool,
    /// 已访问记录数；达到命中上限时包含最后访问的记录。
    pub scanned: u64,
}

fn delimiter_char(delim: &str) -> Result<Option<char>, String> {
    let mut chars = delim.chars();
    let first = chars.next();
    if chars.next().is_some() {
        return Err("CSV_RECORD_UNSAFE:delimiter must be one character".into());
    }
    // 换行与引号是记录语法的保留字符：当作分隔符写出会把一条记录拆成多条（列结构损坏）
    if matches!(first, Some('\n' | '\r' | '"')) {
        return Err("CSV_RECORD_UNSAFE:invalid delimiter".into());
    }
    Ok(first)
}

fn validate_patches(patches: &[CsvRecordPatch]) -> Result<BTreeMap<u64, &[String]>, String> {
    if patches.len() > MAX_PATCH_RECORDS {
        return Err("CSV_EDIT_TOO_LARGE:too many patched records".into());
    }
    let mut map = BTreeMap::new();
    let mut total_cells = 0usize;
    let mut total_bytes = 0usize;
    for patch in patches {
        if patch.record_no == 0 || patch.cells.is_empty() {
            return Err("CSV_RECORD_UNSAFE:invalid record number or empty cells".into());
        }
        if patch.cells.len() > MAX_CELLS_PER_RECORD {
            return Err("CSV_EDIT_TOO_LARGE:too many cells in record".into());
        }
        total_cells = total_cells
            .checked_add(patch.cells.len())
            .ok_or("CSV_EDIT_TOO_LARGE:patch cell count")?;
        if total_cells > MAX_PATCH_CELLS {
            return Err("CSV_EDIT_TOO_LARGE:too many patched cells".into());
        }
        for cell in &patch.cells {
            if cell.len() > MAX_CELL_BYTES {
                return Err("CSV_EDIT_TOO_LARGE:cell exceeds 1MiB".into());
            }
            total_bytes = total_bytes
                .checked_add(cell.len())
                .ok_or("CSV_EDIT_TOO_LARGE:patch byte count")?;
            if total_bytes > CSV_EDIT_LIMIT as usize {
                return Err("CSV_EDIT_TOO_LARGE:patch cells exceed 10MiB".into());
            }
        }
        if map
            .insert(patch.record_no, patch.cells.as_slice())
            .is_some()
        {
            return Err("CSV_RECORD_UNSAFE:duplicate record patch".into());
        }
    }
    Ok(map)
}

/// 全记录查找。offsets 必须来自同一磁盘版本的 scan_offsets；overlay 覆盖完整记录。
pub fn find_records(
    path: &Path,
    offsets: &[u64],
    file_len: u64,
    needle: &str,
    opts: &CsvFindOptions,
    overlay: &[CsvRecordPatch],
) -> Result<CsvFindResult, String> {
    if needle.is_empty() {
        return Ok(CsvFindResult {
            matches: vec![],
            truncated: false,
            scanned: 0,
        });
    }
    if needle.len() > MAX_CELL_BYTES {
        return Err("CSV_EDIT_TOO_LARGE:needle exceeds 1MiB".into());
    }
    let overlay = validate_patches(overlay)?;
    if overlay.keys().any(|no| *no > offsets.len() as u64) {
        return Err("CSV_RECORD_UNSAFE:overlay record out of range".into());
    }
    let encoding = opts.encoding_name.as_deref().unwrap_or("UTF-8");
    let re = if opts.regex {
        Some(
            regex::RegexBuilder::new(needle)
                .case_insensitive(!opts.case_sensitive)
                .size_limit(1024 * 1024)
                .build()
                .map_err(|e| format!("Regex error: {e}"))?,
        )
    } else {
        None
    };
    let mut reader = SequentialReader::open(path).map_err(|e| e.to_string())?;
    let mut raw = Vec::new();
    // 分隔符先于记录界确定（引号只在字段起始处开启，记录界与单元格同源）：表头前缀猜测，
    // 与调用方扫描 offsets 时的口径一致
    let delim = {
        let mut head = File::open(path).map_err(|e| e.to_string())?;
        resolve_delimiter(&mut head, file_len, encoding, &opts.delim)?
    };
    let limit = opts
        .max_matches
        .unwrap_or(DEFAULT_MATCH_LIMIT)
        .clamp(1, MAX_MATCH_LIMIT);
    let mut matches = Vec::with_capacity(limit.min(256));
    let mut scanned = 0u64;
    let mut truncated = false;
    'records: for (idx, start) in offsets.iter().copied().enumerate() {
        let record_no = idx as u64 + 1;
        scanned += 1;
        let owned;
        let cells = if let Some(cells) = overlay.get(&record_no) {
            *cells
        } else {
            let end = offsets.get(idx + 1).copied().unwrap_or(file_len);
            if let Err(e) = reader.read_into(start, end, RECORD_READ_LIMIT, &mut raw) {
                if matches.len() < limit {
                    return Err(e.to_string());
                }
                // 达到命中上限后的续扫只为判断「其后是否还有命中」；剩余记录读不动时同样
                // 无法断言没有，按截断返回已得结果（未达上限时的报错行为不变）。
                truncated = true;
                break 'records;
            }
            let (text, _) = crate::encoding::decode(&raw, encoding);
            let text = text.strip_suffix('\n').unwrap_or(&text);
            let text = text.strip_suffix('\r').unwrap_or(text);
            owned = split_cells(text, delim);
            &owned
        };
        for (col, cell) in cells.iter().enumerate() {
            let hits = super::text_match::find_all_in(
                cell,
                re.as_ref(),
                needle,
                opts.case_sensitive,
                opts.whole_word,
            );
            if hits.is_empty() {
                continue;
            }
            if matches.len() == limit {
                truncated = true;
                break 'records;
            }
            matches.push(CsvMatch {
                record_no,
                col: col as u64,
            });
        }
    }
    Ok(CsvFindResult {
        matches,
        truncated,
        scanned,
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CsvSavePatchOptions {
    pub encoding_name: String,
    pub expected_len: u64,
    pub expected_modified_ms: u64,
    /// 空串表示按完整首记录嗅探；通常由编辑会话传入当前分隔符。
    #[serde(default)]
    pub delim: String,
    #[serde(default)]
    pub backup_keep: Option<u32>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CsvSaveStat {
    pub len: u64,
    pub modified_ms: u64,
}

#[derive(Debug, PartialEq, Eq)]
struct FileSignature {
    len: u64,
    modified: Option<SystemTime>,
}

fn millis(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH)
        .ok()
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn signature(path: &Path) -> Result<FileSignature, String> {
    let meta = std::fs::metadata(path).map_err(|e| e.to_string())?;
    Ok(FileSignature {
        len: meta.len(),
        modified: meta.modified().ok(),
    })
}

fn modified_ms(signature: &FileSignature) -> u64 {
    signature.modified.map(millis).unwrap_or(0)
}

fn encoding_width(encoding: &str) -> usize {
    if matches!(encoding, "UTF-16LE" | "UTF-16BE") {
        2
    } else {
        1
    }
}

fn code_unit(raw: &[u8], at: usize, encoding: &str) -> u16 {
    match encoding {
        "UTF-16LE" => u16::from_le_bytes([raw[at], raw[at + 1]]),
        "UTF-16BE" => u16::from_be_bytes([raw[at], raw[at + 1]]),
        _ => raw[at] as u16,
    }
}

/// 返回记录主体末尾（不含一个记录行尾）；raw 是单条完整记录。
fn content_end(raw: &[u8], encoding: &str) -> usize {
    let width = encoding_width(encoding);
    if raw.len() < width {
        return raw.len();
    }
    let last = raw.len() - width;
    match code_unit(raw, last, encoding) {
        10 => {
            if last >= width && code_unit(raw, last - width, encoding) == 13 {
                last - width
            } else {
                last
            }
        }
        13 => last,
        _ => raw.len(),
    }
}

fn bom_len(raw: &[u8], encoding: &str) -> usize {
    let bom: &[u8] = match encoding {
        "UTF-8" => &[0xef, 0xbb, 0xbf],
        "UTF-16LE" => &[0xff, 0xfe],
        "UTF-16BE" => &[0xfe, 0xff],
        _ => &[],
    };
    if !bom.is_empty() && raw.starts_with(bom) {
        bom.len()
    } else {
        0
    }
}

#[derive(Default)]
struct NewlineCounts {
    crlf: u64,
    lf: u64,
    cr: u64,
}

impl NewlineCounts {
    fn observe(&mut self, raw: &[u8], encoding: &str) {
        let width = encoding_width(encoding);
        if raw.len() < width {
            return;
        }
        let last = raw.len() - width;
        match code_unit(raw, last, encoding) {
            10 if last >= width && code_unit(raw, last - width, encoding) == 13 => self.crlf += 1,
            10 => self.lf += 1,
            13 => self.cr += 1,
            _ => {}
        }
    }

    fn dominant(&self) -> &'static str {
        if self.crlf > 0 && self.crlf >= self.lf && self.crlf >= self.cr {
            "\r\n"
        } else if self.lf > 0 && self.lf >= self.cr {
            "\n"
        } else if self.cr > 0 {
            "\r"
        } else {
            "\n"
        }
    }
}

/// 严格 RFC 4180 单记录解析：未闭合引号、未引字段中的引号、闭引号后的杂字符均拒写。
fn parse_record_strict(text: &str, delim: char) -> Result<Vec<String>, String> {
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum State {
        FieldStart,
        Unquoted,
        Quoted,
        AfterQuote,
    }
    let mut cells = Vec::new();
    let mut cell = String::new();
    let mut state = State::FieldStart;
    for ch in text.chars() {
        match state {
            State::FieldStart => match ch {
                '"' => state = State::Quoted,
                c if c == delim => {
                    cells.push(std::mem::take(&mut cell));
                }
                '\r' | '\n' => return Err("CSV_RECORD_UNSAFE:newline in unquoted field".into()),
                _ => {
                    cell.push(ch);
                    state = State::Unquoted;
                }
            },
            State::Unquoted => match ch {
                '"' => return Err("CSV_RECORD_UNSAFE:quote in unquoted field".into()),
                c if c == delim => {
                    cells.push(std::mem::take(&mut cell));
                    state = State::FieldStart;
                }
                '\r' | '\n' => return Err("CSV_RECORD_UNSAFE:newline in unquoted field".into()),
                _ => cell.push(ch),
            },
            State::Quoted => match ch {
                '"' => state = State::AfterQuote,
                _ => cell.push(ch),
            },
            State::AfterQuote => match ch {
                '"' => {
                    cell.push('"');
                    state = State::Quoted;
                }
                c if c == delim => {
                    cells.push(std::mem::take(&mut cell));
                    state = State::FieldStart;
                }
                _ => return Err("CSV_RECORD_UNSAFE:characters after closing quote".into()),
            },
        }
    }
    if state == State::Quoted {
        return Err("CSV_RECORD_UNSAFE:unterminated quoted field".into());
    }
    cells.push(cell);
    Ok(cells)
}

fn normalize_newlines(cell: &str, newline: &str) -> String {
    let mut out = String::with_capacity(cell.len());
    let mut chars = cell.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                out.push_str(newline);
            }
            '\n' => out.push_str(newline),
            _ => out.push(ch),
        }
    }
    out
}

fn serialize_record(cells: &[String], delim: char) -> String {
    let mut out = String::new();
    for (index, cell) in cells.iter().enumerate() {
        if index > 0 {
            out.push(delim);
        }
        let quoted = cell.contains([delim, '"', '\r', '\n']);
        if quoted {
            out.push('"');
            for ch in cell.chars() {
                if ch == '"' {
                    out.push('"');
                }
                out.push(ch);
            }
            out.push('"');
        } else {
            out.push_str(cell);
        }
    }
    out
}

#[derive(Debug)]
struct Replacement {
    body_start: u64,
    content_end: u64,
    bytes: Vec<u8>,
}

fn copy_exact(src: &mut File, dst: &mut File, len: u64, buffer: &mut [u8]) -> Result<(), String> {
    let mut remaining = len;
    while remaining > 0 {
        let want = remaining.min(buffer.len() as u64) as usize;
        let count = src.read(&mut buffer[..want]).map_err(|e| e.to_string())?;
        if count == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "CSV source changed while copying",
            )
            .to_string());
        }
        dst.write_all(&buffer[..count]).map_err(|e| e.to_string())?;
        remaining -= count as u64;
    }
    Ok(())
}

static TEMP_ID: AtomicU64 = AtomicU64::new(1);

fn atomic_write_replacements(
    path: &Path,
    source_len: u64,
    replacements: &BTreeMap<u64, Replacement>,
) -> Result<(), String> {
    let permissions = std::fs::metadata(path)
        .map_err(|e| e.to_string())?
        .permissions();
    if permissions.readonly() {
        return Err(
            std::io::Error::new(std::io::ErrorKind::PermissionDenied, "File is read-only")
                .to_string(),
        );
    }
    let name = path
        .file_name()
        .ok_or_else(|| "Missing file name".to_string())?;
    let mut temp_name = name.to_os_string();
    temp_name.push(format!(
        ".{}.{}.csv-tmp",
        std::process::id(),
        TEMP_ID.fetch_add(1, Ordering::Relaxed)
    ));
    let temp_path = path.with_file_name(temp_name);
    let mut created = false;
    let result = (|| {
        let mut src = File::open(path).map_err(|e| e.to_string())?;
        let mut dst = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp_path)
            .map_err(|e| e.to_string())?;
        created = true;
        let mut cursor = 0u64;
        let mut buffer = vec![0u8; SCAN_BUF];
        for replacement in replacements.values() {
            copy_exact(
                &mut src,
                &mut dst,
                replacement.body_start - cursor,
                &mut buffer,
            )?;
            dst.write_all(&replacement.bytes)
                .map_err(|e| e.to_string())?;
            cursor = replacement.content_end;
            // The patched body was never read from the source; resynchronize the read
            // cursor so the next copy starts at the end of the replaced record.
            src.seek(SeekFrom::Start(cursor))
                .map_err(|e| e.to_string())?;
        }
        copy_exact(&mut src, &mut dst, source_len - cursor, &mut buffer)?;
        dst.set_permissions(permissions)
            .map_err(|e| e.to_string())?;
        dst.sync_all().map_err(|e| e.to_string())?;
        // Windows 上替换原文件之前必须关闭源/目标句柄。
        drop(dst);
        drop(src);
        std::fs::rename(&temp_path, path).map_err(|e| e.to_string())
    })();
    if result.is_err() && created {
        let _ = std::fs::remove_file(&temp_path);
    }
    result
}

/// 记录补丁保存。backup 回调在准备完成、最终原子替换之前执行；IPC 层据此复用
/// text_save 的滚动备份。回调失败只告警不阻断（契约：备份与 text_save 同义，ADR 012）；
/// 写盘前的任何校验失败时原文件不变。
pub fn save_patch(
    path: &Path,
    patches: &[CsvRecordPatch],
    opts: &CsvSavePatchOptions,
    backup: impl FnOnce() -> Result<(), String>,
) -> Result<CsvSaveStat, String> {
    let patch_map = validate_patches(patches)?;
    let before = signature(path)?;
    if before.len != opts.expected_len || modified_ms(&before) != opts.expected_modified_ms {
        return Err(EXTERNAL_CHANGED.into());
    }
    if before.len > CSV_EDIT_LIMIT {
        return Err("CSV_EDIT_TOO_LARGE:original file exceeds 10MiB".into());
    }
    crate::encoding::encode("", &opts.encoding_name).map_err(crate::encoding::csv_encode_error)?;
    if patches.is_empty() {
        return Ok(CsvSaveStat {
            len: before.len,
            modified_ms: modified_ms(&before),
        });
    }
    let encoding = opts.encoding_name.as_str();
    let mut f = File::open(path).map_err(|e| e.to_string())?;
    // 分隔符先于记录界确定（引号只在字段起始处开启）：扫描与补丁解析同源
    let delim = resolve_delimiter(&mut f, before.len, encoding, &opts.delim)?;
    let offsets = scan_offsets(&mut f, before.len, encoding, delim).map_err(|e| e.to_string())?;
    if patch_map.keys().any(|no| *no > offsets.len() as u64) {
        return Err("CSV_RECORD_UNSAFE:patched record out of range".into());
    }
    let mut newlines = NewlineCounts::default();
    let mut ranges = BTreeMap::new();
    for (idx, start) in offsets.iter().copied().enumerate() {
        let record_no = idx as u64 + 1;
        let end = offsets.get(idx + 1).copied().unwrap_or(before.len);
        let raw = read_at_limited(&mut f, start, end, CSV_EDIT_LIMIT).map_err(|e| e.to_string())?;
        newlines.observe(&raw, encoding);
        let bom = if idx == 0 { bom_len(&raw, encoding) } else { 0 };
        let body_end = content_end(&raw, encoding);
        if patch_map.contains_key(&record_no) {
            let (text, replaced) = crate::encoding::decode(&raw[bom..body_end], encoding);
            if replaced {
                return Err("CSV_RECORD_UNSAFE:decode replacement in edited record".into());
            }
            parse_record_strict(&text, delim)?;
            ranges.insert(record_no, (start + bom as u64, start + body_end as u64));
        }
    }
    let newline = newlines.dominant();
    let mut result_len = before.len as i128;
    let mut replacements = BTreeMap::new();
    for (record_no, cells) in patch_map {
        let normalized: Vec<String> = cells
            .iter()
            .map(|cell| normalize_newlines(cell, newline))
            .collect();
        let text = serialize_record(&normalized, delim);
        let bytes =
            crate::encoding::encode(&text, encoding).map_err(crate::encoding::csv_encode_error)?;
        let (roundtrip, replaced) = crate::encoding::decode(&bytes, encoding);
        if replaced {
            return Err("CSV_RECORD_UNSAFE:decode replacement after encoding".into());
        }
        if parse_record_strict(&roundtrip, delim)? != normalized {
            return Err("CSV_RECORD_UNSAFE:patched record does not round-trip".into());
        }
        let (body_start, body_end) = ranges[&record_no];
        result_len += bytes.len() as i128 - (body_end - body_start) as i128;
        if result_len > CSV_EDIT_LIMIT as i128 {
            return Err("CSV_EDIT_TOO_LARGE:result exceeds 10MiB".into());
        }
        replacements.insert(
            record_no,
            Replacement {
                body_start,
                content_end: body_end,
                bytes,
            },
        );
    }
    if signature(path)? != before {
        return Err(EXTERNAL_CHANGED.into());
    }
    // 与 text_save 同义（ADR 012）：备份是保护不是前置——失败可观测（日志）但不阻断保存。
    if let Err(e) = backup() {
        log::warn!("[ZiEdit] CSV 滚动备份失败：{e}——本次保存继续，备份链缺一节");
    }
    if signature(path)? != before {
        return Err(EXTERNAL_CHANGED.into());
    }
    // 与 text_save 相同：最终签名检查到 rename 之间不是跨进程 CAS。
    atomic_write_replacements(path, before.len, &replacements)?;
    let after = signature(path)?;
    Ok(CsvSaveStat {
        len: after.len,
        modified_ms: modified_ms(&after),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::SystemTime;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ZiEdit-csv-edit-{}-{}-{}",
            tag,
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn baseline(path: &Path) -> (u64, u64) {
        let sig = signature(path).unwrap();
        (sig.len, modified_ms(&sig))
    }

    fn save_options(path: &Path, encoding: &str, delim: &str) -> CsvSavePatchOptions {
        let (expected_len, expected_modified_ms) = baseline(path);
        CsvSavePatchOptions {
            encoding_name: encoding.into(),
            expected_len,
            expected_modified_ms,
            delim: delim.into(),
            backup_keep: Some(1),
        }
    }

    fn patch(record_no: u64, cells: &[&str]) -> CsvRecordPatch {
        CsvRecordPatch {
            record_no,
            cells: cells.iter().map(|cell| (*cell).to_string()).collect(),
        }
    }

    fn find_options(encoding: &str) -> CsvFindOptions {
        CsvFindOptions {
            case_sensitive: false,
            whole_word: false,
            regex: false,
            delim: ",".into(),
            encoding_name: Some(encoding.into()),
            max_matches: None,
        }
    }

    #[test]
    fn find_scans_quoted_newlines_overlay_and_bounds() {
        let dir = temp_dir("find");
        let path = dir.join("find.csv");
        std::fs::write(&path, "h1,h2\n\"need\nle\",x\rthird,NEED\r\nlast,none").unwrap();
        let len = path.metadata().unwrap().len();
        let mut f = File::open(&path).unwrap();
        let offsets = scan_offsets(&mut f, len, "UTF-8", ',').unwrap();
        let found =
            find_records(&path, &offsets, len, "need", &find_options("UTF-8"), &[]).unwrap();
        assert_eq!(found.scanned, 4);
        assert!(!found.truncated);
        assert_eq!(
            found.matches,
            vec![
                CsvMatch {
                    record_no: 2,
                    col: 0
                },
                CsvMatch {
                    record_no: 3,
                    col: 1
                },
            ]
        );
        let overlay = [patch(2, &["none", "unsaved needle"])];
        let found = find_records(
            &path,
            &offsets,
            len,
            "needle",
            &find_options("UTF-8"),
            &overlay,
        )
        .unwrap();
        assert_eq!(
            found.matches,
            vec![CsvMatch {
                record_no: 2,
                col: 1
            }]
        );
        let mut limited = find_options("UTF-8");
        limited.max_matches = Some(1);
        let found = find_records(&path, &offsets, len, "need", &limited, &[]).unwrap();
        assert_eq!(found.matches.len(), 1);
        assert!(found.truncated);
        // 续扫到第 3 条记录才发现确有超出上限的命中（不能停在达上限的记录上，否则 scanned=2）
        assert_eq!(found.scanned, 3);
        let empty = find_records(&path, &offsets, len, "", &limited, &[]).unwrap();
        assert_eq!(
            empty,
            CsvFindResult {
                matches: vec![],
                truncated: false,
                scanned: 0
            }
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn find_decodes_gbk_and_utf16() {
        let dir = temp_dir("find-enc");
        for encoding in ["GBK", "UTF-16LE", "UTF-16BE"] {
            let text = "h1,h2\r\n中文,\"换\n行\"\rthird,尾";
            let raw = crate::encoding::encode_preserving_bom(
                text,
                encoding,
                match encoding {
                    "UTF-16LE" => &[0xff, 0xfe],
                    "UTF-16BE" => &[0xfe, 0xff],
                    _ => &[],
                },
            )
            .unwrap();
            let path = dir.join(format!("{encoding}.csv"));
            std::fs::write(&path, raw).unwrap();
            let len = path.metadata().unwrap().len();
            let mut f = File::open(&path).unwrap();
            let offsets = scan_offsets(&mut f, len, encoding, ',').unwrap();
            let found =
                find_records(&path, &offsets, len, "换\n行", &find_options(encoding), &[]).unwrap();
            assert_eq!(
                found.matches,
                vec![CsvMatch {
                    record_no: 2,
                    col: 1
                }],
                "{encoding}"
            );
            assert_eq!(found.scanned, 3);
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// 未加引号字段里的引号（英寸号）是字面字符：不得把后续记录吞进引号字段；
    /// 引号字段的多行内容照旧不切记录
    #[test]
    fn unquoted_field_quote_keeps_record_boundary() {
        assert_eq!(split_cells("Widget,5\"", ','), vec!["Widget", "5\""]);
        assert_eq!(split_cells("\"a,\nb\",c", ','), vec!["a,\nb", "c"]);
        assert_eq!(split_cells("\"a\"\"b\"", ','), vec!["a\"b"]);
        assert_eq!(split_cells("\"a\"bc", ','), vec!["abc"]);
        assert_eq!(split_cells("a,\"b;c\"", ';'), vec!["a,\"b", "c\""]);
        let dir = temp_dir("inch-quote");
        let path = dir.join("inch.csv");
        std::fs::write(&path, "Widget,5\"\nGadget,3\"\n").unwrap();
        let len = path.metadata().unwrap().len();
        let mut f = File::open(&path).unwrap();
        let offsets = scan_offsets(&mut f, len, "UTF-8", ',').unwrap();
        assert_eq!(offsets.len(), 2, "两条记录：{offsets:?}");
        // 分号分隔 + 引号字段跨行：一条记录（引号在字段起始处开启）
        let semi = dir.join("semi.csv");
        std::fs::write(&semi, "\"a,\nb\";c\r\n").unwrap();
        let len = semi.metadata().unwrap().len();
        let mut f = File::open(&semi).unwrap();
        let offsets = scan_offsets(&mut f, len, "UTF-8", ';').unwrap();
        assert_eq!(offsets.len(), 1, "引号内的换行不切记录：{offsets:?}");
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// 写入查找夹具并建立记录索引。
    fn find_fixture(
        dir: &Path,
        name: &str,
        bytes: impl AsRef<[u8]>,
        encoding: &str,
    ) -> (PathBuf, Vec<u64>, u64) {
        let path = dir.join(name);
        std::fs::write(&path, bytes).unwrap();
        let len = path.metadata().unwrap().len();
        let mut f = File::open(&path).unwrap();
        let offsets = scan_offsets(&mut f, len, encoding, ',').unwrap();
        (path, offsets, len)
    }

    /// 顺序分块读与逐条 seek+read 在同一访问序列下交付完全相同的字节与错误串——命中集是
    /// 这些字节的纯函数，两种读取方式因此得到相同命中集。访问序列覆盖：缓冲区内的小间隙、
    /// 越过整个 64KiB 缓冲的大间隙、嗅探分隔符后的回退重读、跨块长记录、超限哨兵。
    #[test]
    fn sequential_reader_matches_per_record_seek_reads() {
        let dir = temp_dir("seq-reader");
        let mut text = String::from("h1,h2\r\n");
        for i in 2..=400 {
            if i % 97 == 0 {
                // 跨块长记录：多字节字符 + 引号内换行，记录主体超过一个缓冲
                text.push_str(&format!("\"{}\",尾\n", "长".repeat(SCAN_BUF / 3 + i)));
            } else {
                text.push_str(&format!("r{i},\"a\nb\",值\r\n"));
            }
        }
        text.push_str("last,no-eol");
        let (path, offsets, len) = find_fixture(&dir, "seq.csv", &text, "UTF-8");
        let mut seek_file = File::open(&path).unwrap();
        let mut reader = SequentialReader::open(&path).unwrap();
        let mut raw = Vec::new();

        // 嗅探分隔符先读首记录，随后循环从首记录重来（回退路径）
        reader
            .read_into(0, offsets[1], RECORD_READ_LIMIT, &mut raw)
            .unwrap();
        let mut visited = 0;
        for (idx, &start) in offsets.iter().enumerate() {
            // 确定性的跳过模式模拟 overlay 覆盖的记录：孤立点与连续段都有
            if idx % 7 == 3 || (30..=33).contains(&(idx % 61)) {
                continue;
            }
            let end = offsets.get(idx + 1).copied().unwrap_or(len);
            let expected = read_at_limited(&mut seek_file, start, end, RECORD_READ_LIMIT);
            let actual = reader
                .read_into(start, end, RECORD_READ_LIMIT, &mut raw)
                .map(|()| raw.clone());
            match (expected, actual) {
                (Ok(expected), Ok(actual)) => assert_eq!(actual, expected, "record {}", idx + 1),
                (Err(expected), Err(actual)) => {
                    assert_eq!(actual.to_string(), expected.to_string())
                }
                (expected, actual) => panic!(
                    "record {}: seek={expected:?} sequential={actual:?}",
                    idx + 1
                ),
            }
            visited += 1;
        }
        assert!(visited > 100);

        // 超限哨兵一致；被拒绝的读取不移动游标，之后仍能顺序续读末记录
        let over = RECORD_READ_LIMIT + 1;
        assert_eq!(
            reader
                .read_into(0, over, RECORD_READ_LIMIT, &mut raw)
                .unwrap_err()
                .to_string(),
            read_at_limited(&mut seek_file, 0, over, RECORD_READ_LIMIT)
                .unwrap_err()
                .to_string()
        );
        let (last_start, last_end) = (*offsets.last().unwrap(), len);
        reader
            .read_into(last_start, last_end, RECORD_READ_LIMIT, &mut raw)
            .unwrap();
        assert_eq!(
            raw,
            read_at_limited(&mut seek_file, last_start, last_end, RECORD_READ_LIMIT).unwrap()
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// 端到端：跨 64KiB 块的长记录、overlay 覆盖段（盘上内容被替换、不读盘）与未覆盖记录混排，
    /// 命中集逐项正确——包括长记录越过块边界之后的命中，以及 overlay 单元格里的命中。
    /// 夹具六条记录：1 表头 / 2 needle / 3 长记录 / 4 needle / 5 第二格 needle / 6 needle。
    #[test]
    fn find_reads_cross_chunk_records_and_skips_overlay_gaps() {
        let dir = temp_dir("find-seq");
        // 长记录跨越三个块边界，needle 在块边界之后
        let long_field = format!("{}needle-tail", "x".repeat(SCAN_BUF * 2 + 17));
        let text = format!("h1,h2\nneedle,1\n{long_field},2\nneedle,3\na,needle\nneedle,4\n");
        let (path, offsets, len) = find_fixture(&dir, "seq.csv", &text, "UTF-8");
        let hit = |record_no: u64, col: u64| CsvMatch { record_no, col };
        for delim in [",", ""] {
            // delim 留空走首记录嗅探：先读首记录再回退重读
            let mut opts = find_options("UTF-8");
            opts.delim = delim.into();
            let found = find_records(&path, &offsets, len, "NEEDLE", &opts, &[]).unwrap();
            assert_eq!(
                found.matches,
                vec![hit(2, 0), hit(3, 0), hit(4, 0), hit(5, 1), hit(6, 0)],
                "delim={delim:?}"
            );
            assert_eq!((found.truncated, found.scanned), (false, 6));

            // 记录 2 被覆盖（盘上的命中消失）；记录 5 的 overlay 带来新命中
            let overlay = [
                patch(2, &["none", "none"]),
                patch(5, &["needle-fresh", "z"]),
            ];
            let found = find_records(&path, &offsets, len, "NEEDLE", &opts, &overlay).unwrap();
            assert_eq!(
                found.matches,
                vec![hit(3, 0), hit(4, 0), hit(5, 0), hit(6, 0)],
                "delim={delim:?}"
            );

            // 长记录本身被覆盖：读取器要一次越过整个缓冲区大小的间隙
            let overlay = [
                patch(2, &["none", "none"]),
                patch(3, &["long-fresh", "needle"]),
                patch(5, &["needle-fresh", "z"]),
            ];
            let found = find_records(&path, &offsets, len, "NEEDLE", &opts, &overlay).unwrap();
            assert_eq!(
                found.matches,
                vec![hit(3, 1), hit(4, 0), hit(5, 0), hit(6, 0)],
                "delim={delim:?}"
            );
            assert_eq!((found.truncated, found.scanned), (false, 6));
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// 命中数恰好等于上限、其后再无命中：不是截断。若只要还有未访问记录就置 truncated，
    /// 界面会提示「结果已截断」而其实已没有更多结果。
    #[test]
    fn find_exactly_at_limit_is_not_truncated_unless_more_hits_exist() {
        let dir = temp_dir("find-limit-exact");
        let mut hits = String::new();
        for i in 0..DEFAULT_MATCH_LIMIT {
            hits.push_str(&format!("hit,{i}\n"));
        }
        let mut misses = String::new();
        for i in 0..3000 {
            misses.push_str(&format!("miss,{i}\n"));
        }
        let (path, offsets, len) =
            find_fixture(&dir, "exact.csv", format!("{hits}{misses}"), "UTF-8");
        let found = find_records(&path, &offsets, len, "hit", &find_options("UTF-8"), &[]).unwrap();
        assert_eq!(found.matches.len(), DEFAULT_MATCH_LIMIT);
        assert!(!found.truncated);
        // 扫到底才敢断言「没有更多」
        assert_eq!(found.scanned, offsets.len() as u64);

        // 对照：末尾再多一条命中才是真截断，scanned 停在出现超出命中的那条记录
        let (path, offsets, len) = find_fixture(
            &dir,
            "plus.csv",
            format!("{hits}{misses}hit,extra\n"),
            "UTF-8",
        );
        let found = find_records(&path, &offsets, len, "hit", &find_options("UTF-8"), &[]).unwrap();
        assert_eq!(found.matches.len(), DEFAULT_MATCH_LIMIT);
        assert!(found.truncated);
        assert_eq!(found.scanned, offsets.len() as u64);

        // 对照：上限恰好在最后一条记录达到（其后没有未访问记录）——不报截断
        let (path, offsets, len) = find_fixture(&dir, "tail.csv", &hits, "UTF-8");
        let found = find_records(&path, &offsets, len, "hit", &find_options("UTF-8"), &[]).unwrap();
        assert_eq!(found.matches.len(), DEFAULT_MATCH_LIMIT);
        assert!(!found.truncated);
        assert_eq!(found.scanned, offsets.len() as u64);
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// 达到命中上限后的续扫遇到读不动的记录（单记录 >4MiB）：无法断言其后没有命中，按截断
    /// 返回已得结果；未达上限时同一记录仍是显式哨兵（行为不变）。
    #[test]
    fn find_at_limit_tolerates_unreadable_later_records() {
        let dir = temp_dir("find-unreadable");
        let mut bytes = b"hit,a\n".to_vec();
        bytes.extend(std::iter::repeat_n(b'x', RECORD_READ_LIMIT as usize + 1));
        bytes.push(b'\n');
        let (path, offsets, len) = find_fixture(&dir, "big.csv", &bytes, "UTF-8");
        let mut opts = find_options("UTF-8");
        opts.max_matches = Some(1);
        let found = find_records(&path, &offsets, len, "hit", &opts, &[]).unwrap();
        assert_eq!(
            found,
            CsvFindResult {
                matches: vec![CsvMatch {
                    record_no: 1,
                    col: 0
                }],
                truncated: true,
                scanned: 2,
            }
        );
        let error = find_records(&path, &offsets, len, "absent", &opts, &[]).unwrap_err();
        assert!(error.starts_with("CSV_RECORD_TOO_LARGE:4MiB"), "{error}");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn patch_preserves_unedited_hashes_mixed_eol_and_quotes() {
        let dir = temp_dir("mixed");
        let path = dir.join("mixed.csv");
        let original = b"h1,h2\r\n\"old\r\nline\",\"q\"\"q\"\rkeep,me\nlast,no-eol";
        std::fs::write(&path, original).unwrap();
        let original_backup = dir.join("original.bak");
        let opts = save_options(&path, "UTF-8", ",");
        let stat = save_patch(&path, &[patch(2, &["new\nline", "q\"q"])], &opts, || {
            std::fs::copy(&path, &original_backup).map_err(|e| e.to_string())?;
            Ok(())
        })
        .unwrap();
        assert_eq!(stat.len, path.metadata().unwrap().len());
        assert_eq!(std::fs::read(&original_backup).unwrap(), original);
        let actual = std::fs::read(&path).unwrap();
        let expected = b"h1,h2\r\n\"new\r\nline\",\"q\"\"q\"\rkeep,me\nlast,no-eol";
        assert_eq!(actual, expected);
        let unedited: Vec<u8> = [&actual[..7][..], &actual[31..][..]].concat();
        let original_unedited: Vec<u8> = [&original[..7][..], &original[31..][..]].concat();
        assert_eq!(
            Sha256::digest(&unedited),
            Sha256::digest(&original_unedited)
        );
        assert!(!dir.read_dir().unwrap().any(|entry| {
            entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .contains("csv-tmp")
        }));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn patch_roundtrips_gbk_and_utf16_bom() {
        let dir = temp_dir("encodings");
        for encoding in ["GBK", "UTF-16LE", "UTF-16BE"] {
            let bom: &[u8] = match encoding {
                "UTF-16LE" => &[0xff, 0xfe],
                "UTF-16BE" => &[0xfe, 0xff],
                _ => &[],
            };
            let path = dir.join(format!("{encoding}.csv"));
            let original =
                crate::encoding::encode_preserving_bom("h1,h2\r\n中文,x\nlast,z", encoding, bom)
                    .unwrap();
            std::fs::write(&path, &original).unwrap();
            let opts = save_options(&path, encoding, ",");
            save_patch(&path, &[patch(2, &["新\"值", "y"])], &opts, || Ok(())).unwrap();
            let expected = crate::encoding::encode_preserving_bom(
                "h1,h2\r\n\"新\"\"值\",y\nlast,z",
                encoding,
                bom,
            )
            .unwrap();
            assert_eq!(std::fs::read(&path).unwrap(), expected, "{encoding}");
            if encoding == "GBK" {
                let before = std::fs::read(&path).unwrap();
                let opts = save_options(&path, encoding, ",");
                let error = save_patch(&path, &[patch(2, &["emoji 😀", "y"])], &opts, || {
                    panic!("unmappable patch must not create a backup")
                })
                .unwrap_err();
                assert!(error.starts_with("CSV_UNMAPPABLE"), "{error}");
                assert_eq!(std::fs::read(&path).unwrap(), before);
            }
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// 备份失败不得阻断保存（契约：备份与 text_save 同义——失败可观测但保存继续）。
    /// `backup()?` 会把备份目录建不出来/拷贝失败直接上抛，编辑一直停在 dirty。
    #[test]
    fn backup_failure_warns_but_still_saves() {
        let dir = temp_dir("backup-fail");
        let path = dir.join("backup-fail.csv");
        std::fs::write(&path, b"h1,h2\r\nold,x\r\nlast,z").unwrap();
        let opts = save_options(&path, "UTF-8", ",");
        let stat = save_patch(&path, &[patch(2, &["new", "y"])], &opts, || {
            Err("backup dir: access denied".into())
        })
        .unwrap();
        assert_eq!(stat.len, path.metadata().unwrap().len());
        assert_eq!(std::fs::read(&path).unwrap(), b"h1,h2\r\nnew,y\r\nlast,z");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn rejects_replacement_decode_malformed_records_and_baseline_conflict() {
        let dir = temp_dir("reject");
        let path = dir.join("reject.csv");
        std::fs::write(&path, b"a,b\n\xff,x\nlast,z").unwrap();
        let original = std::fs::read(&path).unwrap();
        let opts = save_options(&path, "UTF-8", ",");
        let error = save_patch(&path, &[patch(2, &["safe", "y"])], &opts, || {
            panic!("rejected input must not back up")
        })
        .unwrap_err();
        assert!(error.starts_with("CSV_RECORD_UNSAFE"), "{error}");
        assert_eq!(std::fs::read(&path).unwrap(), original);

        std::fs::write(&path, b"a,b\n\"unterminated,x\nlast,z").unwrap();
        let original = std::fs::read(&path).unwrap();
        let opts = save_options(&path, "UTF-8", ",");
        let error = save_patch(&path, &[patch(2, &["safe", "y"])], &opts, || Ok(())).unwrap_err();
        assert!(error.starts_with("CSV_RECORD_UNSAFE"), "{error}");
        assert_eq!(std::fs::read(&path).unwrap(), original);

        std::fs::write(&path, b"a,b\nsafe,x\nlast,z").unwrap();
        let mut opts = save_options(&path, "UTF-8", ",");
        opts.expected_len += 1;
        let original = std::fs::read(&path).unwrap();
        let error = save_patch(&path, &[patch(2, &["safe", "y"])], &opts, || {
            panic!("baseline conflict must not back up")
        })
        .unwrap_err();
        assert!(error.starts_with("EXTERNAL_CHANGED"), "{error}");
        assert_eq!(std::fs::read(&path).unwrap(), original);
        std::fs::remove_dir_all(dir).unwrap();
    }

    fn nearly_full_csv(target: usize) -> Vec<u8> {
        let mut raw = b"h1,h2\nx,y\n".to_vec();
        let row = format!("a,{}\n", "x".repeat(125));
        while raw.len() + row.len() <= target {
            raw.extend_from_slice(row.as_bytes());
        }
        raw.extend(std::iter::repeat_n(b'a', target - raw.len()));
        raw
    }

    // TEMP-PROBE（修复批次 C 临时探针，验证后删除）
    #[test]
    #[ignore]
    fn tmp_perf_probe() {
        let dir = temp_dir("perf-probe");
        let path = dir.join("perf.csv");
        let mut text = String::with_capacity(8_000_000);
        for i in 0..200_000 {
            text.push_str(&format!("row-{i},alpha,beta,gamma,delta\n"));
        }
        text.push_str("last,zzneedle,b\n");
        std::fs::write(&path, &text).unwrap();
        let len = path.metadata().unwrap().len();
        let t0 = std::time::Instant::now();
        let mut f = File::open(&path).unwrap();
        let offsets = scan_offsets(&mut f, len, "UTF-8", ',').unwrap();
        let t1 = std::time::Instant::now();
        let found = find_records(
            &path,
            &offsets,
            len,
            "zzneedle",
            &find_options("UTF-8"),
            &[],
        )
        .unwrap();
        let t2 = std::time::Instant::now();
        // 策略对照：只读不解码——逐记录 seek+read
        let mut f = File::open(&path).unwrap();
        let t3 = std::time::Instant::now();
        let mut total = 0usize;
        for (idx, start) in offsets.iter().copied().enumerate() {
            let end = offsets.get(idx + 1).copied().unwrap_or(len);
            total += read_at_limited(&mut f, start, end, RECORD_READ_LIMIT)
                .unwrap()
                .len();
        }
        let t4 = std::time::Instant::now();
        // 策略对照：只读不解码——BufReader 顺序读
        let mut reader = std::io::BufReader::with_capacity(SCAN_BUF, File::open(&path).unwrap());
        let t5 = std::time::Instant::now();
        let mut total2 = 0usize;
        for (idx, start) in offsets.iter().copied().enumerate() {
            let _ = start;
            let end = offsets.get(idx + 1).copied().unwrap_or(len);
            let mut out = vec![0u8; (end - start) as usize];
            reader.read_exact(&mut out).unwrap();
            total2 += out.len();
        }
        let t6 = std::time::Instant::now();
        eprintln!(
            "PERF rows={} bytes={} scan={:?} find_e2e={:?} seek_read={:?} seq_read={:?} matches={} ({} vs {})",
            offsets.len(),
            len,
            t1 - t0,
            t2 - t1,
            t4 - t3,
            t6 - t5,
            found.matches.len(),
            total,
            total2
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    // TEMP-PROBE 2（确认 P01-3 的副作用，验证后删除）
    #[test]
    fn tmp_probe_oversized_after_limit() {
        let dir = temp_dir("probe-oversized");
        let path = dir.join("big.csv");
        let mut raw = b"hit,a\n".to_vec();
        raw.extend(std::iter::repeat_n(b'x', RECORD_READ_LIMIT as usize + 1));
        raw.push(b'\n');
        std::fs::write(&path, &raw).unwrap();
        let len = path.metadata().unwrap().len();
        let mut f = File::open(&path).unwrap();
        let offsets = scan_offsets(&mut f, len, "UTF-8", ',').unwrap();
        let mut opts = find_options("UTF-8");
        opts.max_matches = Some(1);
        let at_limit = find_records(&path, &offsets, len, "hit", &opts, &[]);
        eprintln!("PROBE at-limit={at_limit:?}");
        let mut opts = find_options("UTF-8");
        opts.max_matches = Some(1);
        let below_limit = find_records(&path, &offsets, len, "absent", &opts, &[]);
        eprintln!("PROBE below-limit={below_limit:?}");
        std::fs::remove_dir_all(dir).unwrap();
    }

    // TEMP-DIFF（P01-2/P01-3 新旧实现差分验证，验证后删除）
    struct Lcg(u64);
    impl Lcg {
        fn next_u32(&mut self) -> u32 {
            self.0 = self
                .0
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            (self.0 >> 33) as u32
        }
        fn below(&mut self, n: u32) -> u32 {
            self.next_u32() % n
        }
        fn pick<'a>(&mut self, items: &[&'a str]) -> &'a str {
            items[self.below(items.len() as u32) as usize]
        }
    }

    /// 参照实现：**逐记录 seek+read 的朴素读取方式**。两个开关——
    /// speculative=「命中数达上限即置截断并退出」；tolerate=达上限后读不动按截断返回。
    // 参照实现保留原参数表，逐项对照新实现；不为 lint 改签名
    #[allow(clippy::too_many_arguments)]
    fn reference_find(
        path: &Path,
        offsets: &[u64],
        file_len: u64,
        needle: &str,
        opts: &CsvFindOptions,
        overlay: &[CsvRecordPatch],
        speculative: bool,
        tolerate: bool,
    ) -> Result<CsvFindResult, String> {
        if needle.is_empty() {
            return Ok(CsvFindResult {
                matches: vec![],
                truncated: false,
                scanned: 0,
            });
        }
        if needle.len() > MAX_CELL_BYTES {
            return Err("CSV_EDIT_TOO_LARGE:needle exceeds 1MiB".into());
        }
        let overlay = validate_patches(overlay)?;
        if overlay.keys().any(|no| *no > offsets.len() as u64) {
            return Err("CSV_RECORD_UNSAFE:overlay record out of range".into());
        }
        let encoding = opts.encoding_name.as_deref().unwrap_or("UTF-8");
        let re = if opts.regex {
            Some(
                regex::RegexBuilder::new(needle)
                    .case_insensitive(!opts.case_sensitive)
                    .size_limit(1024 * 1024)
                    .build()
                    .map_err(|e| format!("Regex error: {e}"))?,
            )
        } else {
            None
        };
        let mut f = File::open(path).map_err(|e| e.to_string())?;
        let read = |f: &mut File, start: u64, end: u64| {
            read_at_limited(f, start, end, RECORD_READ_LIMIT).map_err(|e| e.to_string())
        };
        // 分隔符先于记录界确定（记录界与单元格同源）；表头前缀猜测，scan_offsets 会自行 seek 回文件头
        let delim = resolve_delimiter(&mut f, file_len, encoding, &opts.delim)?;
        let limit = opts
            .max_matches
            .unwrap_or(DEFAULT_MATCH_LIMIT)
            .clamp(1, MAX_MATCH_LIMIT);
        let mut matches = Vec::with_capacity(limit.min(256));
        let mut scanned = 0u64;
        let mut truncated = false;
        'records: for (idx, start) in offsets.iter().copied().enumerate() {
            let record_no = idx as u64 + 1;
            scanned += 1;
            let owned;
            let cells = if let Some(cells) = overlay.get(&record_no) {
                *cells
            } else {
                let end = offsets.get(idx + 1).copied().unwrap_or(file_len);
                let raw = match read(&mut f, start, end) {
                    Ok(raw) => raw,
                    Err(_) if tolerate && matches.len() >= limit => {
                        truncated = true;
                        break 'records;
                    }
                    Err(e) => return Err(e),
                };
                let (text, _) = crate::encoding::decode(&raw, encoding);
                let text = text.strip_suffix('\n').unwrap_or(&text);
                let text = text.strip_suffix('\r').unwrap_or(text);
                owned = split_cells(text, delim);
                &owned
            };
            for (col, cell) in cells.iter().enumerate() {
                let hits = crate::file_engine::text_match::find_all_in(
                    cell,
                    re.as_ref(),
                    needle,
                    opts.case_sensitive,
                    opts.whole_word,
                );
                if hits.is_empty() {
                    continue;
                }
                if matches.len() == limit {
                    truncated = true;
                    break 'records;
                }
                matches.push(CsvMatch {
                    record_no,
                    col: col as u64,
                });
            }
            if speculative && matches.len() == limit && idx + 1 < offsets.len() {
                truncated = true;
                break;
            }
        }
        Ok(CsvFindResult {
            matches,
            truncated,
            scanned,
        })
    }

    const TOKENS: &[&str] = &[
        "alpha",
        "Beta",
        "NEEDLE",
        "needle",
        "Need",
        "中文",
        "x,y",
        "q\"q",
        "line\nbreak",
        "a;b",
        "tab\there",
        "",
        "gamma",
        "😀",
        "ne",
    ];
    const GBK_TOKENS: &[&str] = &[
        "alpha",
        "Beta",
        "NEEDLE",
        "needle",
        "Need",
        "中文",
        "x,y",
        "q\"q",
        "line\nbreak",
        "a;b",
        "",
        "gamma",
        "ne",
    ];

    fn gen_field(rng: &mut Lcg, delim: char, tokens: &[&str]) -> String {
        let mut s = String::new();
        for _ in 0..rng.below(4) {
            s.push_str(rng.pick(tokens));
        }
        if s.contains([delim, '"', '\r', '\n']) || rng.below(4) == 0 {
            let mut quoted = String::from("\"");
            for ch in s.chars() {
                if ch == '"' {
                    quoted.push('"');
                }
                quoted.push(ch);
            }
            quoted.push('"');
            quoted
        } else {
            s
        }
    }

    #[test]
    fn tmp_differential_old_vs_new() {
        let dir = temp_dir("diff");
        let path = dir.join("diff.csv");
        let mut rng = Lcg(0x9E37_79B9_7F4A_7C15);
        let (mut cases, mut fixed, mut overflow, mut errors, mut giants, mut overlays) =
            (0u32, 0u32, 0u32, 0u32, 0u32, 0u32);
        for _ in 0..4000 {
            let encoding = match rng.below(10) {
                7 => "GBK",
                8 => "UTF-16LE",
                9 => "UTF-16BE",
                _ => "UTF-8",
            };
            let tokens = if encoding == "GBK" {
                GBK_TOKENS
            } else {
                TOKENS
            };
            let delim = [';', '\t', ','][(rng.below(3)) as usize];
            let mut text = String::new();
            let records = rng.below(40);
            for i in 0..records {
                let mut fields = Vec::new();
                for _ in 0..rng.below(6) {
                    fields.push(gen_field(&mut rng, delim, tokens));
                }
                if rng.below(12) == 0 {
                    giants += 1;
                    fields.push(format!(
                        "{}needle",
                        "g".repeat(SCAN_BUF + rng.below(4096) as usize)
                    ));
                }
                text.push_str(&fields.join(&delim.to_string()));
                if i + 1 < records || rng.below(4) != 0 {
                    text.push_str(match rng.below(10) {
                        6..=8 => "\r\n",
                        9 => "\r",
                        _ => "\n",
                    });
                }
            }
            let bom: &[u8] = match encoding {
                "UTF-16LE" => &[0xff, 0xfe],
                "UTF-16BE" => &[0xfe, 0xff],
                _ => &[],
            };
            let raw = crate::encoding::encode_preserving_bom(&text, encoding, bom).unwrap();
            std::fs::write(&path, &raw).unwrap();
            let len = raw.len() as u64;
            let mut f = File::open(&path).unwrap();
            let offsets = scan_offsets(&mut f, len, encoding, ',').unwrap();
            let n = offsets.len() as u64;
            let opts = CsvFindOptions {
                case_sensitive: rng.below(2) == 1,
                whole_word: rng.below(3) == 0,
                regex: rng.below(4) == 0,
                delim: rng.pick(&[",", ";", "\t", ""]).to_string(),
                encoding_name: Some(encoding.to_string()),
                max_matches: match rng.below(6) {
                    0 => None,
                    1 => Some(1),
                    2 => Some(2),
                    3 => Some(3),
                    4 => Some(5),
                    _ => Some(50),
                },
            };
            let needle = if opts.regex {
                rng.pick(&["needle", "a", "[a-z]", "NEED", "e+d", ".", "ne.*e"])
            } else {
                rng.pick(&[
                    "needle",
                    "NEEDLE",
                    "Need",
                    "alpha",
                    "a",
                    "中文",
                    "x,y",
                    "q",
                    "absent",
                    "line\nbreak",
                    "be",
                    "😀",
                    "e",
                ])
            }
            .to_string();
            let mut overlay = Vec::new();
            for no in 1..=n {
                if rng.below(5) == 0 {
                    overlays += 1;
                    let cells: Vec<String> = (0..1 + rng.below(4))
                        .map(|_| gen_field(&mut rng, ',', tokens))
                        .collect();
                    overlay.push(patch(
                        no,
                        &cells.iter().map(String::as_str).collect::<Vec<_>>(),
                    ));
                }
            }
            let limit = opts
                .max_matches
                .unwrap_or(DEFAULT_MATCH_LIMIT)
                .clamp(1, MAX_MATCH_LIMIT);
            let new = find_records(&path, &offsets, len, &needle, &opts, &overlay);
            let tag = format!(
                "case {cases}: enc={encoding} delim={:?} opts={opts:?} needle={needle:?} text={text:?} overlay={overlay:?}",
                opts.delim
            );
            // A：读取器等价（旧读取器 + 新循环）
            let reference =
                reference_find(&path, &offsets, len, &needle, &opts, &overlay, false, true);
            assert_eq!(new, reference, "A 读取器不等价 {tag}");
            // B：独立预言机（无上限全量扫描 → 预期语义）
            let mut unlimited = opts.clone();
            unlimited.max_matches = Some(MAX_MATCH_LIMIT);
            let full = find_records(&path, &offsets, len, &needle, &unlimited, &overlay).unwrap();
            assert!(
                !full.truncated && full.matches.len() < MAX_MATCH_LIMIT,
                "{tag}"
            );
            let expected = CsvFindResult {
                matches: full
                    .matches
                    .iter()
                    .take(limit)
                    .map(|m| CsvMatch {
                        record_no: m.record_no,
                        col: m.col,
                    })
                    .collect(),
                truncated: full.matches.len() > limit,
                scanned: if full.matches.len() > limit {
                    full.matches[limit].record_no
                } else {
                    n
                },
            };
            assert_eq!(new.as_ref().unwrap(), &expected, "B 预言机不符 {tag}");
            if full.matches.len() > limit {
                overflow += 1;
            }
            // C：与原始实现的兼容性
            let original =
                reference_find(&path, &offsets, len, &needle, &opts, &overlay, true, false);
            match (&original, &new) {
                (Err(o), Err(nw)) => {
                    errors += 1;
                    assert_eq!(o, nw, "C 错误串不一致 {tag}");
                }
                (Ok(o), Ok(nw)) => {
                    assert_eq!(o.matches, nw.matches, "C 命中集不一致 {tag}");
                    assert!(nw.scanned >= o.scanned, "C {tag}");
                    assert!(!nw.truncated || o.truncated, "C {tag}");
                    if o.truncated && !nw.truncated {
                        fixed += 1;
                    }
                }
                _ => panic!("C Ok/Err 形态不一致 {tag}: {original:?} vs {new:?}"),
            }
            cases += 1;
        }
        eprintln!(
            "DIFF cases={cases} giants={giants} overlay_patches={overlays} real_overflow={overflow} at_limit_fixed={fixed} errors={errors}"
        );
        assert!(giants > 0 && overlays > 0 && overflow > 0 && fixed > 0 && errors == 0);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn edit_limit_accepts_exact_and_rejects_plus_one_without_writing() {
        let dir = temp_dir("limit");
        let path = dir.join("limit.csv");
        let raw = nearly_full_csv(CSV_EDIT_LIMIT as usize);
        std::fs::write(&path, &raw).unwrap();
        let opts = save_options(&path, "UTF-8", ",");
        let stat = save_patch(&path, &[patch(2, &["x", "y"])], &opts, || Ok(())).unwrap();
        assert_eq!(stat.len, CSV_EDIT_LIMIT);
        assert_eq!(std::fs::read(&path).unwrap(), raw);

        let opts = save_options(&path, "UTF-8", ",");
        let error = save_patch(&path, &[patch(2, &["xx", "y"])], &opts, || {
            panic!("oversize result must not back up")
        })
        .unwrap_err();
        assert!(error.starts_with("CSV_EDIT_TOO_LARGE"), "{error}");
        assert_eq!(std::fs::read(&path).unwrap(), raw);

        let oversized = nearly_full_csv(CSV_EDIT_LIMIT as usize + 1);
        std::fs::write(&path, &oversized).unwrap();
        let opts = save_options(&path, "UTF-8", ",");
        let error = save_patch(&path, &[patch(2, &["x", "y"])], &opts, || {
            panic!("oversize original must not back up")
        })
        .unwrap_err();
        assert!(error.starts_with("CSV_EDIT_TOO_LARGE"), "{error}");
        assert_eq!(std::fs::read(&path).unwrap(), oversized);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
