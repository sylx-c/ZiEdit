//! compare —— 深度对比核心（ADR 010）
//! 行哈希流式 diff：每行两个 64 位哈希（原始字节 / 解码文本），similar 跑在哈希序列上；
//! 内存 = 行数 × 16 字节；超阈值（500 万行）降级为 4KB 锚点窗口哈希的块级对比。
//! 纯 Rust 核心，不依赖 tauri 运行时（可独立单测）；性能红线：顺序流式，不整文件驻留。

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

/// 一行的双哈希：字节含换行符，文本去换行（CRLF/LF 差异 → 字节异/文本同）
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct LineHash {
    pub byte: u64,
    pub text: u64,
}

pub fn hash_of<T: Hash + ?Sized>(v: &T) -> u64 {
    let mut h = DefaultHasher::new();
    v.hash(&mut h);
    h.finish()
}

enum CappedLine {
    Line,
    Eof,
    TooLong,
}

/// 读到换行或文件尾。单行超过 `cap` 时不再把剩余字节放进 `raw`。
fn read_line_capped(
    r: &mut impl BufRead,
    raw: &mut Vec<u8>,
    cap: usize,
) -> std::io::Result<CappedLine> {
    raw.clear();
    loop {
        let buf = r.fill_buf()?;
        if buf.is_empty() {
            return Ok(if raw.is_empty() {
                CappedLine::Eof
            } else {
                CappedLine::Line
            });
        }
        if let Some(i) = buf.iter().position(|&b| b == b'\n') {
            let take = i + 1;
            if raw.len().saturating_add(take) > cap {
                r.consume(take);
                raw.clear();
                return Ok(CappedLine::TooLong);
            }
            raw.extend_from_slice(&buf[..take]);
            r.consume(take);
            return Ok(CappedLine::Line);
        }
        if raw.len().saturating_add(buf.len()) > cap {
            let n = buf.len();
            r.consume(n);
            raw.clear();
            return Ok(CappedLine::TooLong);
        }
        let n = buf.len();
        raw.extend_from_slice(buf);
        r.consume(n);
    }
}

/// 去除行尾换行（\r\n / \n / \r）
fn trim_newline(mut s: &str) -> &str {
    s = s.strip_suffix('\n').unwrap_or(s);
    s = s.strip_suffix('\r').unwrap_or(s);
    s
}

// ---- 编码感知行界（compare 口径的唯一行界判决）----

/// 行界判定方式。字节路径：`0x0A` 字节即换行——UTF-8 与全部面向字节的编码（GBK / GB18030 /
/// Shift_JIS / Big5 / EUC-KR / Latin-1 …）的续字节不可能是 0x0A/0x0D，换行只以单字节出现，
/// 原始字节扫描与逐行解码都不必改动。UTF-16：换行是码元 U+000A（LE `0A 00` / BE `00 0A`）；
/// 「上」U+4E0A、「不」U+4E0D 等常用字的码元含 0x0A/0x0D 字节，按字节切会把字符劈开、行数
/// 虚增、逐行解码错位，必须由跨片段持久的解码器在解码文本流上切行。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum LineCodec {
    Byte,
    Utf16 { big_endian: bool },
}

/// 编码名 → 行界路径（按 encoding_rs 规范身份判定；未知名按 UTF-8 字节路径）
pub fn line_codec_of(enc_name: &str) -> LineCodec {
    match encoding_rs::Encoding::for_label(enc_name.as_bytes()) {
        Some(enc) if enc == encoding_rs::UTF_16LE => LineCodec::Utf16 { big_endian: false },
        Some(enc) if enc == encoding_rs::UTF_16BE => LineCodec::Utf16 { big_endian: true },
        _ => LineCodec::Byte,
    }
}

impl LineCodec {
    /// 码元宽度（字节）：字节路径 1，UTF-16 为 2
    pub fn unit(self) -> usize {
        match self {
            LineCodec::Byte => 1,
            LineCodec::Utf16 { .. } => 2,
        }
    }
}

/// 剥离行尾换行（含前置回车）：字节路径剥 `\n` / `\r` 字节；UTF-16 剥换行与回车**码元**
/// （LE `0A 00` / `0D 00`，BE `00 0A` / `00 0D`）。不以行尾结尾则原样。
pub fn strip_line_terminator<'a>(raw: &'a [u8], enc_name: &str) -> &'a [u8] {
    match line_codec_of(enc_name) {
        LineCodec::Byte => {
            let t = raw.strip_suffix(b"\n").unwrap_or(raw);
            t.strip_suffix(b"\r").unwrap_or(t)
        }
        LineCodec::Utf16 { big_endian } => {
            let (nl, cr): (&[u8], &[u8]) = if big_endian {
                (b"\x00\x0A", b"\x00\x0D")
            } else {
                (b"\x0A\x00", b"\x0D\x00")
            };
            let t = raw.strip_suffix(nl).unwrap_or(raw);
            t.strip_suffix(cr).unwrap_or(t)
        }
    }
}

/// 完成行的借用视图：`no` 1 基；`text` 已去换行与一个前置回车；`raw` 含行尾字节（首行含 BOM）
pub struct LineRef<'a> {
    pub no: u64,
    pub text: &'a str,
    pub raw: &'a [u8],
}

/// 行扫描器（hash_lines / 锚点索引 / read_lines_raw 的 UTF-16 路径 / DecodedLines 共用）。
/// 按 `0x0A` 字节读取片段（[`read_line_capped`]，单片段受 [`MAX_COMPARE_LINE_BYTES`] 约束），
/// 解码器跨片段持久，在解码文本流上按 `\n` 切行：
/// - 字节路径：每个片段恰是一行，直接借用片段的解码输出与原始字节（零拷贝，与逐行解码同成本）；
/// - UTF-16 BE：换行码元 `00 0A` 在片段末尾，解码输出以 `\n` 结尾即完成，原始行 = 累计片段；
///   UTF-16 LE：换行码元 `0A 00` 被片段界劈开（`00` 落在下一片段首字节），解码输出以 `\n`
///   开头即完成，该首字节归完成行；码元含 0x0A 的字符由解码器拼回，不产生行界。
pub struct LineScanner<R> {
    reader: R,
    codec: LineCodec,
    decoder: encoding_rs::Decoder,
    raw: Vec<u8>,
    decoded: String,
    line_text: String,
    line_raw: Vec<u8>,
    done_text: String,
    done_raw: Vec<u8>,
    no: u64,
    finished: bool,
    /// 解码器已按 `last=true` 冲刷（文件尾），不得再调用
    decoder_done: bool,
}

impl<R: BufRead> LineScanner<R> {
    /// 从文件头起扫（去首 BOM，行号从 1 起）
    pub fn new(reader: R, enc_name: &str) -> Self {
        let enc =
            encoding_rs::Encoding::for_label(enc_name.as_bytes()).unwrap_or(encoding_rs::UTF_8);
        let decoder = enc.new_decoder_with_bom_removal();
        Self {
            reader,
            codec: line_codec_of(enc_name),
            decoder,
            raw: Vec::with_capacity(512),
            decoded: String::with_capacity(1024),
            line_text: String::new(),
            line_raw: Vec::new(),
            done_text: String::new(),
            done_raw: Vec::new(),
            no: 0,
            finished: false,
            decoder_done: false,
        }
    }

    /// 解码 `raw` 片段到 `decoded`。`encoding_rs` 以 String 容量为输出上限：先按最坏情况预留，
    /// `OutputFull` 时继续扩容重试。重试只喂未消费的尾部——`decode_to_string` 追加写入，
    /// 返回的 `read` 是本次已消费且已解码进 `decoded` 的字节数，整段重喂会把已解码的前缀再写一遍。
    fn decode_piece(&mut self, last: bool) {
        self.decoded.clear();
        let mut raw = self.raw.as_slice();
        loop {
            let need = self
                .decoder
                .max_utf8_buffer_length(raw.len())
                .unwrap_or_else(|| raw.len().saturating_mul(4).saturating_add(16));
            self.decoded.reserve(need);
            let (result, read, _) = self.decoder.decode_to_string(raw, &mut self.decoded, last);
            if matches!(result, encoding_rs::CoderResult::OutputFull) {
                raw = &raw[read..];
                continue;
            }
            break;
        }
    }

    /// 完成行从累计缓冲移入 done 缓冲（缓冲互换保留容量），返回去一个前置回车的文本长度
    fn flush_done(&mut self) -> usize {
        std::mem::swap(&mut self.done_text, &mut self.line_text);
        std::mem::swap(&mut self.done_raw, &mut self.line_raw);
        self.line_text.clear();
        self.line_raw.clear();
        self.done_text
            .strip_suffix('\r')
            .map_or(self.done_text.len(), str::len)
    }

    /// 推进到下一个完整行（含文件尾无换行的末行）；`None` = 结束。
    pub fn next_line(&mut self) -> Result<Option<LineRef<'_>>, SearchError> {
        if self.finished {
            return Ok(None);
        }
        loop {
            match read_line_capped(&mut self.reader, &mut self.raw, MAX_COMPARE_LINE_BYTES)? {
                CappedLine::TooLong => {
                    self.finished = true;
                    return Err(SearchError::LineLimit);
                }
                CappedLine::Eof => {
                    self.finished = true;
                    self.raw.clear();
                    self.decoded.clear();
                    if !self.decoder_done {
                        self.decoder_done = true;
                        self.decode_piece(true);
                    }
                    self.line_text.push_str(&self.decoded);
                    if self.line_text.is_empty() && self.line_raw.is_empty() {
                        return Ok(None);
                    }
                    self.no += 1;
                    let n = self.flush_done();
                    return Ok(Some(LineRef {
                        no: self.no,
                        text: &self.done_text[..n],
                        raw: &self.done_raw,
                    }));
                }
                CappedLine::Line => {}
            }
            match self.codec {
                LineCodec::Byte => {
                    // 片段即行：无尾 0x0A 的是文件尾末行，按 last 解码冲刷残缺序列
                    let last = self.raw.last() != Some(&b'\n');
                    self.decoder_done = last;
                    self.decode_piece(last);
                    self.no += 1;
                    return Ok(Some(LineRef {
                        no: self.no,
                        text: trim_newline(&self.decoded),
                        raw: &self.raw,
                    }));
                }
                LineCodec::Utf16 { big_endian } => {
                    self.decode_piece(false);
                    let completes = if big_endian {
                        self.decoded.ends_with('\n')
                    } else {
                        self.decoded.starts_with('\n')
                    };
                    if completes {
                        if big_endian {
                            self.line_text
                                .push_str(self.decoded.strip_suffix('\n').unwrap_or(&self.decoded));
                            self.line_raw.extend_from_slice(&self.raw);
                        } else {
                            self.line_raw.extend_from_slice(&self.raw[..1]);
                        }
                        self.no += 1;
                        let n = self.flush_done();
                        if !big_endian {
                            self.line_text.push_str(&self.decoded[1..]);
                            self.line_raw.extend_from_slice(&self.raw[1..]);
                        }
                        return Ok(Some(LineRef {
                            no: self.no,
                            text: &self.done_text[..n],
                            raw: &self.done_raw,
                        }));
                    }
                    self.line_text.push_str(&self.decoded);
                    self.line_raw.extend_from_slice(&self.raw);
                    if self.line_raw.len() > MAX_COMPARE_LINE_BYTES {
                        self.finished = true;
                        return Err(SearchError::LineLimit);
                    }
                }
            }
        }
    }
}

/// 流式哈希整文件（按行）；返回每行哈希与元信息。行界经 [`LineScanner`]（字节路径
/// 成本不变：片段读取 + 解码 + 两个哈希；UTF-16 按解码文本流切行）。
/// 单行超过 MAX_COMPARE_LINE_BYTES 时返回 `(已收集, cap + 1)` 由调用方降级（既有语义）。
pub fn hash_lines(path: &Path, enc_name: &str, cap: u64) -> std::io::Result<(Vec<LineHash>, u64)> {
    let f = File::open(path)?;
    let mut sc = LineScanner::new(BufReader::with_capacity(1024 * 1024, f), enc_name);
    let mut out = Vec::new();
    let mut total: u64 = 0;
    loop {
        let line = match sc.next_line() {
            Ok(None) => break,
            Err(SearchError::LineLimit) => return Ok((out, cap.saturating_add(1))),
            Err(SearchError::Io(e)) => return Err(e),
            Ok(Some(line)) => line,
        };
        total += 1;
        if total > cap {
            // 上限保护：超 cap 停止收集（调用方改走降级）
            return Ok((out, total));
        }
        out.push(LineHash {
            byte: hash_of(line.raw),
            text: hash_of(line.text),
        });
        if total.is_multiple_of(262_144) {
            out.reserve(262_144);
        }
    }
    Ok((out, total))
}

/// 降级窗口对比结果：每窗口哈希 + 每窗口行号区间 `(首行, 末行)`（1 基）
pub type WindowHashLines = (Vec<LineHash>, Vec<(u64, u64)>);

/// 降级路径：按 4KB 窗口哈希（字节/文本），块级对比。
/// 同时返回每窗口的**行号区间** `(首行, 末行)`（1 基，与该窗口字节区间相交的行）——
/// 降级块的 a/b 坐标是窗口号，而前端契约（textLines/compareDetail 按行号拉取）需要行号，
/// 调用方用 [`window_blocks_to_lines`] 做块→行映射（不能把块号当行号应答；
/// 采样降级路径行数极大，映射必须精确）。
/// 窗口按精确 4KB 边界填满读（read_full），保证窗口号 ↔ 字节偏移对齐；行界按 [`LineCodec`]
/// 判定（UTF-16 换行码元必落在偶数偏移、不跨 4KB 边界），与行级路径同号。
pub fn hash_windows(path: &Path, enc_name: &str) -> std::io::Result<WindowHashLines> {
    let f = File::open(path)?;
    let mut r = BufReader::with_capacity(64 * 1024, f);
    let codec = line_codec_of(enc_name);
    let wide = codec.unit() == 2;
    let mut out = Vec::new();
    let mut lines = Vec::new();
    let mut buf = vec![0u8; 4096];
    let mut nl_before: u64 = 0;
    let mut pos: u64 = 0;
    loop {
        let n = read_full(&mut r, &mut buf)?;
        if n == 0 {
            break;
        }
        let chunk = &buf[..n];
        // 字节路径保持逐字节单比较（成本不变）；仅 UTF-16 走码元模式匹配
        let nl_starts: Vec<usize> = if wide {
            (0..n)
                .filter(|&i| newline_at(codec, &chunk[i..], pos + i as u64).is_some())
                .collect()
        } else {
            chunk
                .iter()
                .enumerate()
                .filter(|(_, b)| **b == b'\n')
                .map(|(i, _)| i)
                .collect()
        };
        let nl_inside = nl_starts.len() as u64;
        let first = nl_before + 1;
        // 窗口内最后一个换行之后仍有字节（或整窗无换行）：这些字节属于一条延伸到
        // 下一窗口的行，该行也与此窗口相交 → 末行 +1；窗口恰以换行结尾则不加。
        let trailing = match nl_starts.last() {
            Some(&p) => p + codec.unit() < n,
            None => true,
        };
        let last = nl_before + nl_inside + u64::from(trailing);
        let (text, _) = encoding::decode(chunk, enc_name);
        out.push(LineHash {
            byte: hash_of(chunk),
            text: hash_of(text.trim_end_matches(['\n', '\r'])),
        });
        lines.push((first, last));
        nl_before += nl_inside;
        pos += n as u64;
        if n < buf.len() {
            break; // EOF 尾窗
        }
    }
    Ok((out, lines))
}

/// 循环填满读：窗口必须精确对齐 4KB 边界（BufReader::read 可能短读，直接当窗口会错位）
fn read_full(r: &mut impl Read, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut filled = 0;
    while filled < buf.len() {
        let n = r.read(&mut buf[filled..])?;
        if n == 0 {
            break;
        }
        filled += n;
    }
    Ok(filled)
}

/// 降级块坐标（4KB 窗口号，1 基）→ 行号区间。块级近似：窗口边界切进某行时该行
/// 与相邻两块都相交（±1 行跨界重叠），对降级（块级）展示语义可接受。
pub fn window_blocks_to_lines(
    mut blocks: Vec<Block>,
    la: &[(u64, u64)],
    lb: &[(u64, u64)],
) -> Vec<Block> {
    let map = |start: u64, end: u64, lines: &[(u64, u64)]| -> Option<(u64, u64)> {
        let (s, e) = (start as usize, end as usize);
        (s >= 1 && e >= s && e <= lines.len()).then(|| (lines[s - 1].0, lines[e - 1].1))
    };
    for blk in &mut blocks {
        if let Some((s, e)) = map(blk.a_start, blk.a_end, la) {
            blk.a_start = s;
            blk.a_end = e;
        }
        if let Some((s, e)) = map(blk.b_start, blk.b_end, lb) {
            blk.b_start = s;
            blk.b_end = e;
        }
    }
    blocks
}

/// 一行文本的前进宽度，单位 1/100 em。窄 60、宽 100、零宽 0，制表符对齐到 8 的倍数列。
pub fn advance_units(text: &str) -> u32 {
    let mut units = 0u32;
    let mut col = 0u32;
    for ch in text.chars() {
        if ch == '\t' {
            let next = col.div_ceil(8) * 8;
            let next = if next == col { next + 8 } else { next };
            units += (next - col) * 60;
            col = next;
            continue;
        }
        let wide = is_wide(ch);
        let zero = matches!(ch, '\u{200b}' | '\u{200c}' | '\u{200d}' | '\u{feff}');
        units += if wide {
            100
        } else if zero {
            0
        } else {
            60
        };
        if !zero {
            col += if wide { 2 } else { 1 };
        }
    }
    units
}

fn is_wide(ch: char) -> bool {
    let c = ch as u32;
    (0x1100..=0x115f).contains(&c)
        || (0x2e80..=0xa4cf).contains(&c)
        || (0xac00..=0xd7a3).contains(&c)
        || (0xf900..=0xfaff).contains(&c)
        || (0xfe10..=0xfe19).contains(&c)
        || (0xfe30..=0xfe6f).contains(&c)
        || (0xff00..=0xff60).contains(&c)
        || (0xffe0..=0xffe6).contains(&c)
        || (0x1f300..=0x1f64f).contains(&c)
        || (0x20000..=0x3fffd).contains(&c)
}

pub const WIDTH_LINE_BUDGET: usize = 400_000;

/// 给非相等块附上每行前进宽度。预算用尽后剩余块不带宽度。
/// 行文本经 `line_at(is_b, 行号)` 按需取（1 基；None 按空行计宽）：调用方只需物化非相等块
/// 覆盖的行段——整文件的解码行不必为此重读并驻留内存。
pub fn attach_widths(blocks: &mut [Block], mut line_at: impl FnMut(bool, u64) -> Option<String>) {
    let mut used = 0usize;
    for blk in blocks.iter_mut() {
        if blk.kind == "equal" {
            continue;
        }
        let a_count = if blk.a_start == 0 {
            0
        } else {
            (blk.a_end - blk.a_start + 1) as usize
        };
        let b_count = if blk.b_start == 0 {
            0
        } else {
            (blk.b_end - blk.b_start + 1) as usize
        };
        if used + a_count + b_count > WIDTH_LINE_BUDGET {
            blk.aw = None;
            blk.bw = None;
            continue;
        }
        blk.aw = Some(if blk.a_start == 0 {
            Vec::new()
        } else {
            (blk.a_start..=blk.a_end)
                .map(|n| advance_units(&line_at(false, n).unwrap_or_default()))
                .collect()
        });
        blk.bw = Some(if blk.b_start == 0 {
            Vec::new()
        } else {
            (blk.b_start..=blk.b_end)
                .map(|n| advance_units(&line_at(true, n).unwrap_or_default()))
                .collect()
        });
        used += a_count + b_count;
    }
}

/// [`attach_widths`] 的切片形式：行文本已在内存（快照文本、单测）。
pub fn attach_widths_from_lines(blocks: &mut [Block], a_lines: &[String], b_lines: &[String]) {
    attach_widths(blocks, |is_b, n| {
        let lines = if is_b { b_lines } else { a_lines };
        n.checked_sub(1)
            .and_then(|i| lines.get(i as usize))
            .cloned()
    });
}

/// 对齐块（1 基，含端点）
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Block {
    pub kind: String, // equal | replace | delete | insert
    pub a_start: u64,
    pub a_end: u64,
    pub b_start: u64,
    pub b_end: u64,
    /// A/B 侧每行前进宽度（1/100 em）。只挂在非相等块上；预算用尽则缺省。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub aw: Option<Vec<u32>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bw: Option<Vec<u32>>,
}

/// 哈希序列 → 对齐块序列。
/// 直接以 `&[LineHash]` 喂 similar（LineHash: Eq+Hash+Ord），不再物化 16 字节串数组
/// 与引用切片两层中间 Vec（否则每侧 2 份、共 4 份临时分配）。
/// 带 DIFF_DEADLINE 兜底：超时得到非最小但合法的 diff（见 DIFF_DEADLINE 注释）。
pub fn diff_hashes(a: &[LineHash], b: &[LineHash]) -> Vec<Block> {
    let ops =
        capture_diff_slices_deadline(Algorithm::Myers, a, b, Some(Instant::now() + DIFF_DEADLINE));
    let mut out = Vec::new();
    for op in &ops {
        let blk = match op.tag() {
            similar::DiffTag::Equal => Block {
                kind: "equal".into(),
                a_start: op.old_range().start as u64 + 1,
                a_end: op.old_range().end as u64,
                b_start: op.new_range().start as u64 + 1,
                b_end: op.new_range().end as u64,
                aw: None,
                bw: None,
            },
            similar::DiffTag::Replace => Block {
                kind: "replace".into(),
                a_start: op.old_range().start as u64 + 1,
                a_end: op.old_range().end as u64,
                b_start: op.new_range().start as u64 + 1,
                b_end: op.new_range().end as u64,
                aw: None,
                bw: None,
            },
            similar::DiffTag::Delete => Block {
                kind: "delete".into(),
                a_start: op.old_range().start as u64 + 1,
                a_end: op.old_range().end as u64,
                b_start: 0,
                b_end: 0,
                aw: None,
                bw: None,
            },
            similar::DiffTag::Insert => Block {
                kind: "insert".into(),
                a_start: 0,
                a_end: 0,
                b_start: op.new_range().start as u64 + 1,
                b_end: op.new_range().end as u64,
                aw: None,
                bw: None,
            },
        };
        out.push(blk);
    }
    out
}

// ---- 采样预检 ----

/// 采样预检参数：每侧等距采 ≤1 万个行哈希，命中率 <15% 判「整体改写型」。
pub const SAMPLE_MAX: usize = 10_000;
pub const SAMPLE_MATCH_FLOOR: f64 = 0.15;
/// 预检只对大输入启用：小文件 Myers 本就毫秒级，保持既有行级结果（含 enc_marks）零变化。
pub const SAMPLE_PRECHECK_MIN_LINES: usize = 100_000;

/// 估算 a 侧采样行哈希在 b 侧的**成员**命中率（位置无关）：
/// 对 b 侧**全量**行哈希建排序成员表，a 侧按步长采样后二分查成员。
/// 不能两侧同下标步进——B 开头插入一行即全错位，99% 相似的文件会被误判为 0。
/// 翻译改写/完全不同文件 → ≈0；插入/删除/局部修改 → 接近未改部分占比（位置无关）。
/// 两侧任一为空返回 1.0（空侧 diff 是平凡全增/全删，不触发降级）。
/// 同内容同判定：纯函数、无时间依赖（确定性降级路由依赖此性质）。
pub fn sample_match_rate(a: &[LineHash], b: &[LineHash]) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 1.0;
    }
    let sa = (a.len() / SAMPLE_MAX).max(1);
    // b 全量排序副本（排序+二分，比 HashSet 省每条目开销；b 本就存在，内存翻倍可控）
    let mut sorted: Vec<LineHash> = b.to_vec();
    sorted.sort_unstable();
    sorted.dedup();
    let sampled = a.len().div_ceil(sa);
    let hits = a
        .iter()
        .step_by(sa)
        .filter(|h| sorted.binary_search(h).is_ok())
        .count();
    hits as f64 / sampled as f64
}

/// 全量行 diff 前的降级判决：大输入（任一侧 ≥10 万行）且采样命中率 <15% 时
/// 直接走既有 hash_windows 有界降级路径。判据（经验值）与理由：
/// Myers 复杂度 O((N+M)·D)，D ≈ 不匹配行数；命中率 <15% 意味着两侧几乎没有
/// 公共行（整体改写型输入），全量行 diff 是 O(N·M) 级灾难，而块级降级结果仍完整可用。
/// 500 万行阈值与降级语义不变；此为额外的采样预检。
pub fn should_degrade(a: &[LineHash], b: &[LineHash]) -> bool {
    if a.len() < SAMPLE_PRECHECK_MIN_LINES && b.len() < SAMPLE_PRECHECK_MIN_LINES {
        return false;
    }
    sample_match_rate(a, b) < SAMPLE_MATCH_FLOOR
}

/// 行级类别：解码文本相同但字节不同时，区分"编码差异"与"行尾差异"
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LineCat {
    /// 行尾差异：去掉换行符后字节完全一致（LF/CRLF/CR）
    Eol,
    /// 编码差异：去掉换行符后字节仍不同（如 UTF-8 vs GBK）
    Encoding,
}

/// 原始行字节 → 行类别（detail 路径逐行调用）
pub fn line_category(raw_a: &[u8], raw_b: &[u8]) -> LineCat {
    let ta = raw_a.strip_suffix(b"\n").unwrap_or(raw_a);
    let ta = ta.strip_suffix(b"\r").unwrap_or(ta);
    let tb = raw_b.strip_suffix(b"\n").unwrap_or(raw_b);
    let tb = tb.strip_suffix(b"\r").unwrap_or(tb);
    if ta == tb {
        LineCat::Eol
    } else {
        LineCat::Encoding
    }
}

/// 行级徽标判决（单一判决点）：**解码文本相同而原始字节不同**（行尾/编码差异）
/// 才给出行类别；文本本身不同 = 内容差异（行内 span 已按六类分类），不打「编码/EOL」行级徽标。
/// 不能对窗口内全部配对行无条件调 line_category：凡文本有变的行都会被误标 Encoding。
/// 行尾按各自编码剥离（[`strip_line_terminator`]）：字节路径与 [`line_category`] 逐字节同口径；
/// UTF-16 剥码元后比较内容字节——LE 的 CRLF vs LF 判 Eol、LE vs BE 同文判 Encoding（不能按错位
/// 字节比较，否则 UTF-16 徽标无意义）。
pub fn detail_line_cat(
    text_a: &str,
    text_b: &str,
    raw_a: &[u8],
    raw_b: &[u8],
    enc_a: &str,
    enc_b: &str,
) -> Option<LineCat> {
    if text_a != text_b || raw_a == raw_b {
        return None;
    }
    Some(
        if strip_line_terminator(raw_a, enc_a) == strip_line_terminator(raw_b, enc_b) {
            LineCat::Eol
        } else {
            LineCat::Encoding
        },
    )
}

/// 行锚点（compare 语义：按 [`LineCodec`] 切行，lone `\r` 不是行界——与 file_engine 的
/// build_index（`\r` 也是行界）不同，故独立维护）。
#[derive(Debug, Clone, Copy)]
struct NlAnchor {
    /// 该行起始的字节偏移（UTF-16 下恒在码元边界）
    offset: u64,
    /// 该行的 0 基行号（= 此前出现的换行数）
    line: u64,
}

struct NlIndex {
    anchors: Vec<NlAnchor>,
}

const ANCHOR_STRIDE: u64 = 4 * 1024;

/// 原始字节 `buf`（首字节全局偏移 `g`）是否以换行开头：字节路径 `0x0A`（1 字节）；
/// UTF-16 偶数偏移处的换行码元（2 字节）。不解码，任何编码都只是模式匹配。
fn newline_at(codec: LineCodec, buf: &[u8], g: u64) -> Option<usize> {
    match codec {
        LineCodec::Byte => (buf.first() == Some(&b'\n')).then_some(1),
        LineCodec::Utf16 { big_endian } => {
            if !g.is_multiple_of(2) || buf.len() < 2 {
                return None;
            }
            let unit: &[u8] = if big_endian { b"\x00\x0A" } else { b"\x0A\x00" };
            (buf[..2] == *unit).then_some(2)
        }
    }
}

/// 顺序扫描构建行锚点（每 4KB 至多一个，首次 detail 调用 O(file) 一次）。原始字节模式扫描，
/// 不解码；UTF-16 按 2 字节码元对齐匹配换行码元，锚点落在码元边界（无悬垂字节，可从锚点
/// 用全新解码器续扫）。
fn build_nl_index(path: &Path, codec: LineCodec) -> std::io::Result<NlIndex> {
    let f = File::open(path)?;
    let mut r = BufReader::with_capacity(1024 * 1024, f);
    let mut anchors = Vec::new();
    let mut lines: u64 = 0;
    let mut pos: u64 = 0;
    let mut next_anchor: u64 = 0;
    let wide = codec.unit() == 2;
    loop {
        let buf = r.fill_buf()?;
        if buf.is_empty() {
            break;
        }
        // UTF-16 码元可能跨缓冲边界：末尾悬垂的半码元留给下一轮（缓冲按 1MiB 填满时长度恒为偶数）
        let mut i = 0usize;
        while i < buf.len() {
            // 字节路径保持逐字节单比较（成本不变）；仅 UTF-16 走码元模式匹配
            let hit = if wide {
                newline_at(codec, &buf[i..], pos + i as u64)
            } else {
                (buf[i] == b'\n').then_some(1)
            };
            if let Some(n) = hit {
                lines += 1;
                let line_start = pos + i as u64 + n as u64;
                if line_start >= next_anchor {
                    anchors.push(NlAnchor {
                        offset: line_start,
                        line: lines,
                    });
                    next_anchor = line_start + ANCHOR_STRIDE;
                }
                i += n;
            } else {
                i += 1;
            }
        }
        let consumed = if codec.unit() == 2 && buf.len() % 2 == 1 && buf.len() > 1 {
            buf.len() - 1
        } else {
            buf.len()
        };
        pos += consumed as u64;
        r.consume(consumed);
    }
    Ok(NlIndex { anchors })
}

/// 行锚点缓存：`(path, len, mtime, codec)` LRU（容量 8）——滚动详情不再每屏从文件头
/// 线性重扫（首次 O(file) 建锚点，之后 O(窗口+4KB)；外部修改自动失效）
type NlIndexCache = crate::encoding::ProbeLru<(crate::encoding::ProbeKey, LineCodec), Arc<NlIndex>>;
fn nl_index_cache() -> &'static Mutex<NlIndexCache> {
    static CACHE: OnceLock<Mutex<NlIndexCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(crate::encoding::ProbeLru::new(8)))
}

fn nl_index_cached(path: &Path, codec: LineCodec) -> std::io::Result<Arc<NlIndex>> {
    let key = (crate::encoding::probe_key(path)?, codec);
    if let Ok(mut cache) = nl_index_cache().lock()
        && let Some(hit) = cache.get(&key)
    {
        return Ok(hit.clone());
    }
    let idx = Arc::new(build_nl_index(path, codec)?);
    if let Ok(mut cache) = nl_index_cache().lock() {
        cache.put(key, idx.clone());
    }
    Ok(idx)
}

/// 窗口取行错误：I/O 原样透传（命令层按既有口径包装 `Read failed: …`）；
/// 单行超过 [`MAX_COMPARE_LINE_BYTES`] 为显式哨兵（不静默截断、不无界缓冲）。
#[derive(Debug)]
pub enum ReadLinesError {
    Io(std::io::Error),
    LineLimit,
}

impl From<std::io::Error> for ReadLinesError {
    fn from(e: std::io::Error) -> Self {
        ReadLinesError::Io(e)
    }
}

impl std::fmt::Display for ReadLinesError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ReadLinesError::Io(e) => write!(f, "{e}"),
            ReadLinesError::LineLimit => write!(f, "CMP_DETAIL_LINE_LIMIT:1MiB"),
        }
    }
}

/// 取指定行区间 [from,to]（1 基含端点）的原始行（含行尾字节 / 码元，与旧 read_until(b'\n')
/// 口径一致；UTF-16 为码元对齐的精确行字节，首行含 BOM）。走锚点缓存 + file_engine 64KiB 块缓存：
/// 滚动详情不再每屏 O(file) 头部重扫；原始字节模式扫描，不解码。单行超过
/// [`MAX_COMPARE_LINE_BYTES`] 返回 [`ReadLinesError::LineLimit`]；窗口之前的超限行只跳过不缓冲。
/// 窗口内累计行字节达 [`DETAIL_BYTE_BUDGET`] 即停止，返回短窗口（调用方对缺失行按缺失语义处理）。
pub fn read_lines_raw(
    path: &Path,
    from: u64,
    to: u64,
    enc_name: &str,
) -> Result<Vec<Vec<u8>>, ReadLinesError> {
    use crate::file_engine::{CHUNK, ChunkCache};
    let codec = line_codec_of(enc_name);
    let wide = codec.unit() == 2;
    let index = nl_index_cached(path, codec)?;
    let mut cache = ChunkCache::open(path)?;
    // 空侧 / 反向窗口（insert / delete 块缺省侧的 0/0 坐标）就是空窗口：钳到第 1 行再读会多出一行，
    // 被当成缺省侧的内容参与配对与显示
    if from == 0 || to < from {
        return Ok(Vec::new());
    }
    let want = (to - from + 1).min(DETAIL_WINDOW);
    // 二分定位 ≤ from-1 的最后锚点，从锚点顺序扫换行
    let (mut line, mut pos) = (0u64, 0u64);
    {
        let anchors = &index.anchors;
        let target = from - 1;
        let mut lo = 0usize;
        let mut hi = anchors.len();
        while lo < hi {
            let mid = (lo + hi) / 2;
            if anchors[mid].line <= target {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        if lo > 0 {
            line = anchors[lo - 1].line;
            pos = anchors[lo - 1].offset;
        }
    }
    let len = cache.len();
    let mut out: Vec<Vec<u8>> = Vec::new();
    let mut cur: Vec<u8> = Vec::new();
    // 窗口内已收行字节（字节预算：长行块一次详情的峰值有界）
    let mut budget = 0usize;
    // 窗口之前的行不缓冲（超限行也只跳过）；窗口内的行超过上限显式报错
    let mut discarding = false;
    'scan: while pos < len && out.len() < want as usize {
        let idx = pos / CHUNK as u64;
        let chunk = cache.read_chunk(idx)?;
        let base = idx * CHUNK as u64;
        let mut i = (pos - base) as usize;
        while i < chunk.len() {
            let g = base + i as u64;
            // 字节路径逐字节单比较（成本不变）；仅 UTF-16 走码元模式匹配
            let hit = if wide {
                newline_at(codec, &chunk[i..], g)
            } else {
                (chunk[i] == b'\n').then_some(1)
            };
            let n = hit.unwrap_or(1);
            if !discarding {
                cur.extend_from_slice(&chunk[i..i + n]);
            }
            i += n;
            if hit.is_some() {
                // 命中换行：窗口内 → 收行；窗口前 → 清空继续
                if line + 1 >= from {
                    if cur.len() > MAX_COMPARE_LINE_BYTES {
                        return Err(ReadLinesError::LineLimit);
                    }
                    // 窗口内单行超限仍按 LineLimit 报错；预算耗尽则收下当前行后停止（短窗口）
                    if budget + cur.len() > DETAIL_BYTE_BUDGET {
                        break 'scan;
                    }
                    budget += cur.len();
                    out.push(std::mem::take(&mut cur));
                    if out.len() as u64 >= want {
                        break 'scan;
                    }
                } else {
                    cur.clear();
                    discarding = false;
                }
                line += 1;
            } else if !discarding && cur.len() > MAX_COMPARE_LINE_BYTES {
                if line + 1 >= from {
                    return Err(ReadLinesError::LineLimit);
                }
                // 窗口之前的超限行：丢弃已缓冲部分，只数换行不再累积
                discarding = true;
                cur = Vec::new();
            }
        }
        pos = base + i as u64;
    }
    // 末行无换行且落在区间内
    if out.len() < want as usize && !cur.is_empty() && line + 1 >= from {
        if cur.len() > MAX_COMPARE_LINE_BYTES {
            return Err(ReadLinesError::LineLimit);
        }
        if budget + cur.len() > DETAIL_BYTE_BUDGET {
            return Ok(out);
        }
        out.push(cur);
    }
    Ok(out)
}

// ---- 对比全文搜索（引擎：匹配判决 / 有界累计 / 流式解码行源）----

/// 命中累计上限哨兵：两侧合计达此数即停止扫描并置 `truncated`（显式告知，不静默截断）
pub const SEARCH_HIT_CAP: usize = 2_000;
/// 关键词长度上限（字符数）：超长返回哨兵 `CMP_SEARCH_NEEDLE`（正则编译开销有界）
pub const SEARCH_NEEDLE_MAX_CHARS: usize = 256;

/// 行文本匹配选项（对比全文搜索 IPC 契约：`caseSensitive` / `wholeWord` / `regex`）
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchOpts {
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub whole_word: bool,
    #[serde(default)]
    pub regex: bool,
}

/// 命中行号（1 基）+ 上限哨兵
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LineMatches {
    pub lines: Vec<u64>,
    pub truncated: bool,
}

/// 关键词门禁（命令层在读取任何文件之前调用）：空关键词 → `Some(空结果)`；
/// 超长 → `Err("CMP_SEARCH_NEEDLE")`；否则 `None`（继续搜索）。
pub fn search_needle_gate(needle: &str) -> Result<Option<LineMatches>, String> {
    if needle.is_empty() {
        return Ok(Some(LineMatches::default()));
    }
    if needle.chars().count() > SEARCH_NEEDLE_MAX_CHARS {
        return Err("CMP_SEARCH_NEEDLE".into());
    }
    Ok(None)
}

/// 编译一次、逐行判定的行匹配器。大小写 / 全词 / 正则三口径与文本查看态查找同一判决点
/// （[`crate::file_engine::text_match::find_all_in`]）：全词边界按 Unicode 字母数字 + `_`，
/// CJK 表意文字属词字符（"猫" 全词不命中 "小猫咪"，与前端快照对比查找同一口径）；
/// 正则 + 全词同样按该词边界过滤每个正则命中。
/// 非法正则显式报错 `Regex error: <原因>`（与 text_find 同一哨兵），不退化为静默无命中。
pub struct LineMatcher {
    re: Option<regex::Regex>,
    needle: String,
    case_sensitive: bool,
    whole_word: bool,
}

impl LineMatcher {
    pub fn new(needle: &str, opts: &SearchOpts) -> Result<Self, String> {
        let re = if opts.regex {
            Some(
                regex::RegexBuilder::new(needle)
                    .case_insensitive(!opts.case_sensitive)
                    .build()
                    .map_err(|e| format!("Regex error: {e}"))?,
            )
        } else {
            None
        };
        Ok(Self {
            re,
            needle: needle.to_string(),
            case_sensitive: opts.case_sensitive,
            whole_word: opts.whole_word,
        })
    }

    pub fn is_match(&self, line: &str) -> bool {
        !crate::file_engine::text_match::find_all_in(
            line,
            self.re.as_ref(),
            &self.needle,
            self.case_sensitive,
            self.whole_word,
        )
        .is_empty()
    }
}

/// 纯函数：在 (1 基行号, 解码文本) 序列上匹配，返回命中行号；命中累计达 `cap` 后再遇命中
/// 即停止消费行源并置 `truncated`（显式哨兵，不静默截断）。行源以 Fallible 迭代器供给：
/// 文本侧流式解码（不整文件驻留），Office 侧为投影切片借用；行源错误原样透传。
pub fn search_lines<'a, I, E>(lines: I, matcher: &LineMatcher, cap: usize) -> Result<LineMatches, E>
where
    I: IntoIterator<Item = Result<(u64, std::borrow::Cow<'a, str>), E>>,
{
    let mut out = LineMatches::default();
    for item in lines {
        let (no, text) = item?;
        if matcher.is_match(&text) {
            if out.lines.len() >= cap {
                out.truncated = true;
                return Ok(out);
            }
            out.lines.push(no);
        }
    }
    Ok(out)
}

/// 行源错误：I/O 原样透传（命令层按既有口径包装 `Read failed: …`）；
/// 单行超过 [`MAX_COMPARE_LINE_BYTES`] 为显式哨兵（不静默截断、不无界缓冲）。
#[derive(Debug)]
pub enum SearchError {
    Io(std::io::Error),
    LineLimit,
}

impl From<std::io::Error> for SearchError {
    fn from(e: std::io::Error) -> Self {
        SearchError::Io(e)
    }
}

impl std::fmt::Display for SearchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SearchError::Io(e) => write!(f, "{e}"),
            SearchError::LineLimit => write!(f, "CMP_SEARCH_LINE_LIMIT:1MiB"),
        }
    }
}

/// 流式解码文本行源（compare 行号口径，与 [`hash_lines`] / [`read_lines_raw`] 经同一
/// [`LineScanner`] 判行界；顺序读、单行受 [`MAX_COMPARE_LINE_BYTES`] 约束，超限显式哨兵）。
/// 开头 BOM 不进首行。
pub struct DecodedLines {
    scanner: LineScanner<BufReader<File>>,
}

impl DecodedLines {
    pub fn new(path: &Path, enc_name: &str) -> std::io::Result<Self> {
        let f = File::open(path)?;
        Ok(Self {
            scanner: LineScanner::new(BufReader::with_capacity(1024 * 1024, f), enc_name),
        })
    }
}

impl Iterator for DecodedLines {
    type Item = Result<(u64, String), SearchError>;

    fn next(&mut self) -> Option<Self::Item> {
        match self.scanner.next_line() {
            Ok(None) => None,
            Ok(Some(line)) => Some(Ok((line.no, line.text.to_string()))),
            Err(e) => Some(Err(e)),
        }
    }
}

/// 行尾类型：前 64KiB 采样统计行尾；混合→"MIX"；无换行→"-"。
/// 与 bom_of 同为有界前缀读，不整读文件（分块红线）。字节统计与冻结对比共用同一份判定
/// （`snapshot::eol_of_bytes`）：带 BOM 的 UTF-16 / UTF-32 按码元还原后统计，不会把 CRLF 拆成 CR + LF。
pub fn eol_of(path: &Path) -> &'static str {
    use std::io::Read as _;
    let mut f = match File::open(path) {
        Ok(f) => f,
        Err(_) => return "-",
    };
    let mut buf = [0u8; 65536];
    let n = f.read(&mut buf).unwrap_or(0);
    snapshot::eol_of_bytes(&buf[..n])
}

/// 文件头部 BOM 探测（BOM 差异判定）
pub fn bom_of(path: &Path) -> &'static str {
    use std::io::Read as _;
    let mut f = File::open(path).ok();
    let mut head = [0u8; 4];
    // 只含 BOM 的文件（2 / 3 字节）读不满 4 字节：按实际读到的长度判定
    let n = f.as_mut().and_then(|f| f.read(&mut head).ok()).unwrap_or(0);
    match &head[..n] {
        [0xEF, 0xBB, 0xBF, ..] => "UTF-8",
        [0xFF, 0xFE, 0x00, 0x00] | [0x00, 0x00, 0xFE, 0xFF] => "UTF-32",
        [0xFF, 0xFE, ..] => "UTF-16LE",
        [0xFE, 0xFF, ..] => "UTF-16BE",
        _ => "",
    }
}

// ---- 规范化另存 ----

/// 规范化选项
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NormalizeOpts {
    #[serde(default)]
    pub strip_bom: bool,
    #[serde(default)]
    pub nfc: bool,
    #[serde(default)]
    pub newline: Option<String>, // Some("LF"|"CRLF"|"CR")
    #[serde(default)]
    pub full_to_half: bool,
}

/// 文本规范化（纯函数，单测覆盖）。
/// 单趟扫描：流式规范化（NFKC/NFC 迭代器逐字符产出）→ 行尾状态机
/// （`\r\n` 与 lone `\r` 归一为一个行界再按目标行尾输出），避免最坏 5 份全文本
/// 拷贝的链式 replace/collect。输出与旧版逐字节一致（`normalize_single_pass_matches_legacy`
/// 单测锁定）；`\r`/`\n` 不参与 NFC/NFKC 的组合分解，规范化与行尾转换先后可交换。
pub fn normalize_text(text: &str, opts: &NormalizeOpts) -> String {
    use unicode_normalization::UnicodeNormalization;
    let nl = opts.newline.as_deref();
    let push_break = |out: &mut String| match nl {
        Some("CRLF") => out.push_str("\r\n"),
        Some("CR") => out.push('\r'),
        _ => out.push('\n'),
    };
    let norm: Box<dyn Iterator<Item = char> + '_> = match (opts.full_to_half, opts.nfc) {
        (true, false) => Box::new(text.chars().nfkc()),
        (false, true) => Box::new(text.chars().nfc()),
        (true, true) => Box::new(text.chars().nfkc().nfc()),
        (false, false) => Box::new(text.chars()),
    };
    if nl.is_none() {
        return norm.collect();
    }
    let mut out = String::with_capacity(text.len());
    // 上一字符是 \r：与下一字符联合判定（\r\n 只切一次；lone \r 也是一个行界）
    let mut pending_cr = false;
    for ch in norm {
        match ch {
            '\r' => {
                if pending_cr {
                    // 连续 lone \r：前一个是独立行界
                    push_break(&mut out);
                }
                pending_cr = true;
            }
            '\n' => {
                pending_cr = false;
                push_break(&mut out);
            }
            c => {
                if pending_cr {
                    pending_cr = false;
                    push_break(&mut out);
                }
                out.push(c);
            }
        }
    }
    if pending_cr {
        push_break(&mut out);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diff_blocks_basic() {
        let h = |b: &str, t: &str| LineHash {
            byte: hash_of(&b),
            text: hash_of(&t),
        };
        let a = vec![h("1", "1"), h("2", "2"), h("3", "3")];
        let b = vec![h("1", "1"), h("x", "x"), h("3", "3")];
        let blocks = diff_hashes(&a, &b);
        assert_eq!(blocks.len(), 3);
        assert_eq!(blocks[1].kind, "replace");
        assert_eq!((blocks[1].a_start, blocks[1].a_end), (2, 2));
    }

    #[test]
    fn line_category_eol_and_encoding() {
        assert_eq!(line_category(b"a\r\n", b"a\n"), LineCat::Eol);
        assert_eq!(
            line_category("中\n".as_bytes(), "中\r\n".as_bytes()),
            LineCat::Eol
        );
        assert_eq!(
            line_category("中\n".as_bytes(), b"\xd6\xd0\n"),
            LineCat::Encoding
        );
    }

    #[test]
    fn detail_line_cat_only_when_text_equal() {
        assert_eq!(
            detail_line_cat("same", "same", b"same\n", b"same\n", "UTF-8", "UTF-8"),
            None
        );
        // 文本不同 = 内容差异 → 无行级徽标（不能误标「编码」）
        assert_eq!(
            detail_line_cat("alpha", "beta", b"alpha\n", b"beta\n", "UTF-8", "UTF-8"),
            None
        );
        // 文本同、行尾异 → eol（CRLF vs LF）
        assert_eq!(
            detail_line_cat("row", "row", b"row\r\n", b"row\n", "UTF-8", "UTF-8"),
            Some(LineCat::Eol)
        );
        // 文本同、字节异 → encoding（同字形不同编码，如 GBK vs UTF-8）
        assert_eq!(
            detail_line_cat(
                "中文",
                "中文",
                b"\xd6\xd0\xce\xc4\n",
                "中文\n".as_bytes(),
                "GBK",
                "UTF-8",
            ),
            Some(LineCat::Encoding)
        );
    }

    #[test]
    fn normalization() {
        let opts = NormalizeOpts {
            strip_bom: false,
            nfc: true,
            newline: Some("LF".into()),
            full_to_half: false,
        };
        assert_eq!(normalize_text("a\r\nb\r\n", &opts), "a\nb\n");
        assert_eq!(normalize_text("cafe\u{0301}", &opts), "caf\u{00E9}");
        let fw = NormalizeOpts {
            full_to_half: true,
            ..opts
        };
        assert_eq!(normalize_text("，；()", &fw), ",;()");
    }

    #[test]
    fn bom_detect() {
        let dir = std::env::temp_dir().join("ZiEdit-cmp-test");
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("bom.txt");
        std::fs::write(&p, [0xEF, 0xBB, 0xBF, b'h', b'i']).unwrap();
        assert_eq!(bom_of(&p), "UTF-8");
        let p2 = dir.join("nobom.txt");
        std::fs::write(&p2, b"hi").unwrap();
        assert_eq!(bom_of(&p2), "");
    }

    #[test]
    fn eol_detect() {
        // 行尾类型采样（LF/CRLF/CR/MIX/-）
        let dir = std::env::temp_dir().join("ZiEdit-cmp-test");
        std::fs::create_dir_all(&dir).unwrap();
        let lf = dir.join("eol-lf.txt");
        std::fs::write(&lf, b"a\nb\nc\n").unwrap();
        assert_eq!(eol_of(&lf), "LF");
        let crlf = dir.join("eol-crlf.txt");
        std::fs::write(&crlf, b"a\r\nb\r\n").unwrap();
        assert_eq!(eol_of(&crlf), "CRLF");
        let mix = dir.join("eol-mix.txt");
        std::fs::write(&mix, b"a\r\nb\nc").unwrap();
        assert_eq!(eol_of(&mix), "MIX");
        let cr = dir.join("eol-cr.txt");
        std::fs::write(&cr, b"a\rb\r").unwrap();
        assert_eq!(eol_of(&cr), "CR");
        let none = dir.join("eol-none.txt");
        std::fs::write(&none, b"abc").unwrap();
        assert_eq!(eol_of(&none), "-");
        // 带 BOM 的 UTF-16 / UTF-32：CRLF 的字节形态是 0D 00 0A 00，按码元还原后仍判为 CRLF（不能误报 MIX）
        let utf16 = dir.join("eol-utf16le.txt");
        std::fs::write(&utf16, b"\xFF\xFEa\x00\r\x00\n\x00b\x00\r\x00\n\x00").unwrap();
        assert_eq!(eol_of(&utf16), "CRLF");
        let utf32 = dir.join("eol-utf32be.txt");
        std::fs::write(
            &utf32,
            b"\x00\x00\xFE\xFF\x00\x00\x00a\x00\x00\x00\r\x00\x00\x00\n",
        )
        .unwrap();
        assert_eq!(eol_of(&utf32), "CRLF");
    }

    // ---- 降级护栏单测 ----

    /// 采样预检：匹配率估算与降级判决
    #[test]
    fn sample_precheck_rates_and_gate() {
        let h = |n: u64| LineHash { byte: n, text: n };
        // 相同大输入：命中率 1.0，不降级
        let same: Vec<LineHash> = (0..SAMPLE_PRECHECK_MIN_LINES as u64 + 10).map(h).collect();
        assert_eq!(sample_match_rate(&same, &same), 1.0);
        assert!(!should_degrade(&same, &same));
        // 整体改写型（大输入、零公共行）：命中率 0 → 降级
        let other: Vec<LineHash> = (0..SAMPLE_PRECHECK_MIN_LINES as u64 + 10)
            .map(|n| h(u64::MAX / 2 + n))
            .collect();
        assert!(should_degrade(&same, &other));
        // 小输入不触发预检（保持既有行级结果零变化）
        let small_a: Vec<LineHash> = (0..100).map(h).collect();
        let small_b: Vec<LineHash> = (0..100).map(|n| h(9_000_000 + n)).collect();
        assert!(!should_degrade(&small_a, &small_b));
        // 大输入但九成行相同：命中率 ≈0.9，不降级
        // （替换行取 i%10==3，避免与采样步长 10 对齐——采样点恰好全落在替换行上是合法的低估）
        let mut mostly = same.clone();
        for (i, v) in mostly.iter_mut().enumerate() {
            if i % 10 == 3 {
                *v = h(7_000_000 + i as u64);
            }
        }
        assert!(sample_match_rate(&mostly, &same) > 0.85);
        assert!(!should_degrade(&mostly, &same));
        // 空侧是平凡全增/全删：不触发降级
        assert_eq!(sample_match_rate(&[], &same), 1.0);
        assert!(!should_degrade(&[], &same));
        assert!(!should_degrade(&same, &[]));
    }

    /// 成员判定位置无关——B 开头插入/删除行不得把高相似对误判为 0
    #[test]
    fn sample_membership_survives_offset_shift() {
        let h = |n: u64| LineHash { byte: n, text: n };
        let a: Vec<LineHash> = (0..SAMPLE_PRECHECK_MIN_LINES as u64 + 5).map(h).collect();
        // B 开头插入一行（其余与 A 完全一致，整体仅差 1 行）：同下标步进会全错位 → 0
        let mut b_shifted = vec![h(u64::MAX)];
        b_shifted.extend(a.iter().copied());
        let rate = sample_match_rate(&a, &b_shifted);
        assert!(rate > 0.99, "插入一行不得误降级：{rate}");
        assert!(!should_degrade(&a, &b_shifted));
        // 对称：B 开头删除一行（B ⊂ A）同样高命中
        assert!(!should_degrade(&a, &a[1..]));
    }

    /// 成员采样阈值边界——恰好 15% 不降级（严格小于），差一行即降级
    #[test]
    fn sample_membership_threshold_boundary() {
        let h = |n: u64| LineHash { byte: n, text: n };
        const N: usize = 200_000; // stride = 20 → 采样 10000 个
        let a: Vec<LineHash> = (0..N as u64)
            .map(|i| {
                // 采样点（i%20==0）中前 1500 个为成员：恰好 1500/10000 = 15%
                if i % 20 == 0 && i < 30_000 {
                    h(i)
                } else {
                    h(1_000_000 + i)
                }
            })
            .collect();
        let members: Vec<LineHash> = (0..30_000u64).step_by(20).map(h).collect();
        let rate = sample_match_rate(&a, &members);
        assert!((rate - 0.15).abs() < 1e-9, "rate={rate}");
        assert!(!should_degrade(&a, &members), "恰在阈值上不降级");
        // 抽掉一个成员 → 1499/10000 < 15% → 降级
        let mut fewer = members.clone();
        fewer[0] = h(2_000_000);
        assert!(should_degrade(&a, &fewer), "低于阈值必须降级");
    }

    /// 降级块（4KB 窗口号）→ 行号映射的坐标契约
    #[test]
    fn hash_windows_line_ranges_and_block_mapping() {
        let dir = std::env::temp_dir().join("ZiEdit-cmp-win-tests");
        std::fs::create_dir_all(&dir).unwrap();
        // 100 行 × 100 字节 = 10000 字节 → 3 个窗口（4096/4096/1808）
        let line = |i: usize| -> Vec<u8> {
            let mut v = format!("L{i:03}").into_bytes();
            v.resize(99, b'x');
            v.push(b'\n');
            v
        };
        let content: Vec<u8> = (0..100).flat_map(|i| line(i).into_iter()).collect();
        let p = dir.join("win.txt");
        std::fs::write(&p, &content).unwrap();
        let (hashes, lines) = hash_windows(&p, "UTF-8").unwrap();
        assert_eq!(hashes.len(), 3);
        // w0: bytes 0..4096 含 40 个 \n，尾随 96 字节属第 41 行 → (1, 41)
        // w1: 41..81 行的 \n + 第 82 行开头 92 字节 → (41, 82)；w2: (82, 100)
        assert_eq!(lines, vec![(1, 41), (41, 82), (82, 100)]);
        // 块映射：equal 窗口块 [1..2] → 行 (1..41)；replace 块 [3..3] → 行 (82..100)
        let blocks = vec![
            Block {
                kind: "equal".into(),
                a_start: 1,
                a_end: 2,
                b_start: 1,
                b_end: 2,
                aw: None,
                bw: None,
            },
            Block {
                kind: "replace".into(),
                a_start: 3,
                a_end: 3,
                b_start: 3,
                b_end: 3,
                aw: None,
                bw: None,
            },
            Block {
                kind: "delete".into(),
                a_start: 1,
                a_end: 3,
                b_start: 0,
                b_end: 0,
                aw: None,
                bw: None,
            },
        ];
        let mapped = window_blocks_to_lines(blocks, &lines, &lines);
        // equal 窗口块 [1..2] → 首窗首行 .. 末窗末行 = (1, 82)
        assert_eq!((mapped[0].a_start, mapped[0].a_end), (1, 82));
        assert_eq!((mapped[0].b_start, mapped[0].b_end), (1, 82));
        assert_eq!((mapped[1].a_start, mapped[1].a_end), (82, 100));
        assert_eq!((mapped[1].b_start, mapped[1].b_end), (82, 100));
        // delete 块的 b 坐标为 0（无 B 侧）：不做映射，保持 0
        assert_eq!((mapped[2].a_start, mapped[2].a_end), (1, 100));
        assert_eq!((mapped[2].b_start, mapped[2].b_end), (0, 0));
        // 越界窗口号（防御）：不映射不 panic
        let oob = vec![Block {
            kind: "equal".into(),
            a_start: 1,
            a_end: 99,
            b_start: 1,
            b_end: 1,
            aw: None,
            bw: None,
        }];
        let mapped = window_blocks_to_lines(oob, &lines, &lines);
        assert_eq!((mapped[0].a_start, mapped[0].a_end), (1, 99));
    }

    #[test]
    fn advance_units_counts_narrow_wide_tab_and_zero_width() {
        assert_eq!(advance_units("ab"), 120);
        assert_eq!(advance_units("中"), 100);
        assert_eq!(advance_units("\t"), 480);
        assert_eq!(advance_units("a\t"), 480);
        assert_eq!(advance_units("\u{200b}"), 0);
    }

    #[test]
    fn attach_widths_fills_changed_blocks_and_empty_missing_side() {
        let mut blocks = vec![Block {
            kind: "delete".into(),
            a_start: 1,
            a_end: 1,
            b_start: 0,
            b_end: 0,
            aw: None,
            bw: None,
        }];
        attach_widths_from_lines(&mut blocks, &["ab".into()], &[]);
        assert_eq!(blocks[0].aw.as_deref(), Some(&[120][..]));
        assert_eq!(blocks[0].bw.as_deref(), Some(&[][..]));
    }

    #[test]
    fn attach_widths_stops_when_the_line_budget_is_spent() {
        let mut blocks = vec![
            Block {
                kind: "delete".into(),
                a_start: 1,
                a_end: WIDTH_LINE_BUDGET as u64 + 1,
                b_start: 0,
                b_end: 0,
                aw: None,
                bw: None,
            },
            Block {
                kind: "insert".into(),
                a_start: 0,
                a_end: 0,
                b_start: 1,
                b_end: 1,
                aw: None,
                bw: None,
            },
        ];
        attach_widths_from_lines(&mut blocks, &[], &["x".into()]);
        assert!(blocks[0].aw.is_none(), "超限块不带宽度");
        assert!(blocks[1].aw.is_some(), "预算仍够的后续块继续计量");
    }

    /// 按需取行：相等块不取，非相等块只取它覆盖的行号
    #[test]
    fn attach_widths_asks_only_for_lines_of_changed_blocks() {
        let mut blocks = vec![
            Block {
                kind: "equal".into(),
                a_start: 1,
                a_end: 3,
                b_start: 1,
                b_end: 3,
                aw: None,
                bw: None,
            },
            Block {
                kind: "replace".into(),
                a_start: 4,
                a_end: 4,
                b_start: 4,
                b_end: 5,
                aw: None,
                bw: None,
            },
        ];
        let mut asked = Vec::new();
        attach_widths(&mut blocks, |is_b, n| {
            asked.push((is_b, n));
            Some("ab".into())
        });
        assert_eq!(asked, vec![(false, 4), (true, 4), (true, 5)]);
        assert_eq!(blocks[0].aw, None, "相等块不带宽度");
        assert_eq!(blocks[1].aw.as_deref(), Some(&[120][..]));
        assert_eq!(blocks[1].bw.as_deref(), Some(&[120, 120][..]));
    }

    /// 单趟 normalize_text 与旧链式实现逐字节一致（锁定）
    #[test]
    fn normalize_single_pass_matches_legacy() {
        fn legacy(text: &str, opts: &NormalizeOpts) -> String {
            use unicode_normalization::UnicodeNormalization;
            let mut s: String = text.to_string();
            if opts.full_to_half {
                s = s.nfkc().collect();
            }
            if opts.nfc {
                s = s.nfc().collect();
            }
            if let Some(nl) = &opts.newline {
                let joined = s.replace("\r\n", "\n").replace('\r', "\n");
                s = match nl.as_str() {
                    "CRLF" => joined.replace('\n', "\r\n"),
                    "CR" => joined.replace('\n', "\r"),
                    _ => joined,
                };
            }
            s
        }
        let inputs = [
            "",
            "a\nb\r\nc\rd",
            "\r\n\r\n\n\r\r",
            "cafe\u{0301}",
            "，；()\r\n全角",
            "a\r\rb\r\n\n",
            "\u{FEFF}bom\r\n",
            "mixed ＡＢ\u{0301}c\r\nd\re",
            "no newline at all",
        ];
        let combos: [(bool, bool, Option<&str>); 9] = [
            (false, false, None),
            (true, false, None),
            (false, true, None),
            (false, false, Some("LF")),
            (false, false, Some("CRLF")),
            (false, false, Some("CR")),
            (true, true, Some("CRLF")),
            (true, false, Some("LF")),
            (false, true, Some("CR")),
        ];
        for text in inputs {
            for (fwh, nfc, nl) in combos {
                let opts = NormalizeOpts {
                    strip_bom: false,
                    nfc,
                    newline: nl.map(Into::into),
                    full_to_half: fwh,
                };
                assert_eq!(
                    normalize_text(text, &opts),
                    legacy(text, &opts),
                    "text={text:?} opts={opts:?}"
                );
            }
        }
    }

    /// read_lines_raw：与旧 read_until(b'\n') 口径一致 + 锚点定位（跨 4KB 步长）
    #[test]
    fn read_lines_raw_window_and_anchors() {
        let dir = std::env::temp_dir().join("ZiEdit-cmp-raw-tests");
        std::fs::create_dir_all(&dir).unwrap();
        // 行长 > 4KB：锚点必然跨步长，验证二分定位正确
        let mut content = String::new();
        for i in 0..50 {
            content.push_str(&format!("line-{:03}-", i));
            content.push_str(&"x".repeat(200));
            content.push('\n');
        }
        content.push_str("tail-no-newline");
        let p = dir.join("anchors.txt");
        std::fs::write(&p, content.as_bytes()).unwrap();
        let raw = read_lines_raw(&p, 2, 4, "UTF-8").unwrap();
        assert_eq!(raw.len(), 3);
        assert_eq!(raw[0], format!("line-001-{}\n", "x".repeat(200)).as_bytes());
        assert_eq!(raw[2], format!("line-003-{}\n", "x".repeat(200)).as_bytes());
        // 末行无换行
        let tail = read_lines_raw(&p, 51, 60, "UTF-8").unwrap();
        assert_eq!(tail, vec![b"tail-no-newline".to_vec()]);
        // from 超界 → 空
        assert!(read_lines_raw(&p, 99, 100, "UTF-8").unwrap().is_empty());
        // lone \r 不是 compare 行界（\n 才是）——口径锁定
        let p2 = dir.join("cr.txt");
        std::fs::write(&p2, b"aa\rbb\ncc").unwrap();
        assert_eq!(
            read_lines_raw(&p2, 1, 10, "UTF-8").unwrap(),
            vec![b"aa\rbb\n".to_vec(), b"cc".to_vec()]
        );
        // 窗口上限：DETAIL_WINDOW 钳制（生成足够多行）
        let mut big = Vec::new();
        for _ in 0..DETAIL_WINDOW + 500 {
            big.extend_from_slice(b"row\n");
        }
        let p3 = dir.join("many.txt");
        std::fs::write(&p3, &big).unwrap();
        assert_eq!(
            read_lines_raw(&p3, 1, u64::MAX, "UTF-8").unwrap().len(),
            DETAIL_WINDOW as usize
        );
    }

    #[test]
    fn hash_lines_stops_before_a_giant_line_is_buffered() {
        let dir = std::env::temp_dir().join(format!("ziedit-linecap-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("nonewline.bin");
        std::fs::write(&file, vec![b'a'; super::MAX_COMPARE_LINE_BYTES + 8]).unwrap();
        let (lines, total) = super::hash_lines(&file, "UTF-8", super::LINE_LIMIT).unwrap();
        assert!(lines.is_empty(), "oversize line must not be hashed");
        assert!(
            total > super::LINE_LIMIT,
            "caller degrades when total exceeds the line cap"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    // ---- 对比全文搜索（引擎：匹配判决 / 有界累计 / 流式解码行源）----

    fn borrowed<'a>(v: &[&'a str]) -> Vec<Result<(u64, std::borrow::Cow<'a, str>), String>> {
        v.iter()
            .enumerate()
            .map(|(i, s)| Ok((i as u64 + 1, std::borrow::Cow::Borrowed(*s))))
            .collect()
    }

    /// 大小写 / 全词（含 CJK 邻接）/ 正则三口径。全词边界与文本查看态查找同一判决
    /// （Unicode 字母数字 + `_`）：CJK 表意文字是词字符——"猫" 全词不命中 "小猫咪"，
    /// 命中 "猫。" 与 "猫 cat"；正则 + 全词按同一词边界过滤每个正则命中。
    #[test]
    fn search_lines_case_word_regex_and_cjk() {
        let plain = SearchOpts::default();
        let m = LineMatcher::new("alpha", &plain).unwrap();
        assert_eq!(
            search_lines(borrowed(&["Alpha", "beta", "ALPHA x"]), &m, 100)
                .unwrap()
                .lines,
            vec![1, 3]
        );
        let sensitive = SearchOpts {
            case_sensitive: true,
            ..Default::default()
        };
        let m = LineMatcher::new("alpha", &sensitive).unwrap();
        assert_eq!(
            search_lines(borrowed(&["Alpha", "alpha", "ALPHA"]), &m, 100)
                .unwrap()
                .lines,
            vec![2]
        );
        let word = SearchOpts {
            whole_word: true,
            ..Default::default()
        };
        let m = LineMatcher::new("alpha", &word).unwrap();
        assert_eq!(
            search_lines(
                borrowed(&["alphabet", "alpha.", "x_alpha_", "alpha cat"]),
                &m,
                100
            )
            .unwrap()
            .lines,
            vec![2, 4]
        );
        let m = LineMatcher::new("猫", &word).unwrap();
        assert_eq!(
            search_lines(borrowed(&["小猫咪", "猫。", "猫 cat", "黑猫"]), &m, 100)
                .unwrap()
                .lines,
            vec![2, 3]
        );
        let re = SearchOpts {
            regex: true,
            ..Default::default()
        };
        let m = LineMatcher::new(r"item-\d+", &re).unwrap();
        assert_eq!(
            search_lines(borrowed(&["item-12", "item-ab", "ITEM-7"]), &m, 100)
                .unwrap()
                .lines,
            vec![1, 3]
        );
        let re_word = SearchOpts {
            regex: true,
            whole_word: true,
            ..Default::default()
        };
        let m = LineMatcher::new("cat", &re_word).unwrap();
        assert_eq!(
            search_lines(borrowed(&["猫cat狗", "cat.", "cat_1"]), &m, 100)
                .unwrap()
                .lines,
            vec![2]
        );
    }

    /// 非法正则显式报错（`Regex error:` 哨兵，与 text_find 同口径），不再静默无命中；
    /// 行源错误原样透传。
    #[test]
    fn search_lines_invalid_regex_is_explicit_error() {
        let opts = SearchOpts {
            regex: true,
            ..Default::default()
        };
        let err = LineMatcher::new("(", &opts)
            .err()
            .expect("非法正则必须显式报错");
        assert!(err.starts_with("Regex error:"), "{err}");
        let m = LineMatcher::new("x", &SearchOpts::default()).unwrap();
        let bad: Vec<Result<(u64, std::borrow::Cow<'_, str>), String>> = vec![
            Ok((1, "x".into())),
            Err("CMP_SEARCH_LINE_LIMIT:1MiB".into()),
        ];
        assert_eq!(
            search_lines(bad, &m, 100).unwrap_err(),
            "CMP_SEARCH_LINE_LIMIT:1MiB"
        );
    }

    /// 命中上限哨兵：恰达上限不截断；再多一个命中置 truncated 并在該命中处停止消费行源。
    #[test]
    fn search_lines_caps_with_truncated_sentinel() {
        let m = LineMatcher::new("hit", &SearchOpts::default()).unwrap();
        let src: Vec<String> = (0..8)
            .map(|i| {
                if i % 2 == 0 {
                    "hit".to_string()
                } else {
                    "miss".to_string()
                }
            })
            .collect();
        let mk = || {
            src.iter().enumerate().map(|(i, s)| {
                Ok::<_, String>((i as u64 + 1, std::borrow::Cow::Borrowed(s.as_str())))
            })
        };
        let exact = search_lines(mk(), &m, 4).unwrap();
        assert_eq!(
            (exact.lines.clone(), exact.truncated),
            (vec![1, 3, 5, 7], false)
        );
        let mut consumed = 0usize;
        let counting = src
            .iter()
            .enumerate()
            .inspect(|_| consumed += 1)
            .map(|(i, s)| Ok::<_, String>((i as u64 + 1, std::borrow::Cow::Borrowed(s.as_str()))));
        let cut = search_lines(counting, &m, 3).unwrap();
        assert_eq!(
            (cut.lines, cut.truncated),
            (vec![1, 3, 5], true),
            "第 4 个命中触发截断哨兵"
        );
        assert_eq!(
            consumed, 7,
            "在第 4 个命中（第 7 行）处停止，第 8 行不再消费"
        );
    }

    #[test]
    fn search_needle_gate_empty_and_overlong() {
        assert_eq!(search_needle_gate(""), Ok(Some(LineMatches::default())));
        assert_eq!(
            search_needle_gate(&"x".repeat(SEARCH_NEEDLE_MAX_CHARS + 1)).unwrap_err(),
            "CMP_SEARCH_NEEDLE"
        );
        assert_eq!(search_needle_gate("ok"), Ok(None));
        assert_eq!(SEARCH_HIT_CAP, 2_000);
    }

    /// 流式解码行源：行号与 compare 口径一致（原始 `\n`），文本按编码解码、BOM 不进首行；
    /// UTF-16 的 `\n` 码元跨原始行界（LE：`0A` | `00`）由持久解码器拼回——逐行独立解码会
    /// 产出替换字符与错位码元。单行超上限显式哨兵，不静默截断。
    #[test]
    fn decoded_lines_follow_compare_numbering_across_encodings() {
        let dir = std::env::temp_dir().join(format!("ZiEdit-cmp-search-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let text = "alpha\r\nbeta 中文\ngamma\n";
        let utf16 = |be: bool| -> Vec<u8> {
            let mut v = vec![0xFF, 0xFE];
            if be {
                v = vec![0xFE, 0xFF];
            }
            v.extend(
                text.encode_utf16()
                    .flat_map(|u| if be { u.to_be_bytes() } else { u.to_le_bytes() }),
            );
            v
        };
        let bom_utf8 = {
            let mut v = vec![0xEF, 0xBB, 0xBF];
            v.extend_from_slice(text.as_bytes());
            v
        };
        let gb = crate::encoding::encode(text, "GB18030").unwrap();
        for (name, enc, bytes) in [
            ("utf8.txt", "UTF-8", bom_utf8),
            ("gb.txt", "GB18030", gb),
            ("le.txt", "UTF-16LE", utf16(false)),
            ("be.txt", "UTF-16BE", utf16(true)),
        ] {
            let p = dir.join(name);
            std::fs::write(&p, &bytes).unwrap();
            let lines: Vec<(u64, String)> = DecodedLines::new(&p, enc)
                .unwrap()
                .map(Result::unwrap)
                .collect();
            assert_eq!(
                lines,
                vec![
                    (1, "alpha".into()),
                    (2, "beta 中文".into()),
                    (3, "gamma".into())
                ],
                "{enc}"
            );
        }
        // lone \r 不是行界（compare 口径）；空行保留行号；末行无换行仍计一行
        let p = dir.join("cr.txt");
        std::fs::write(&p, b"first\rsecond\n\nlast").unwrap();
        let lines: Vec<(u64, String)> = DecodedLines::new(&p, "UTF-8")
            .unwrap()
            .map(Result::unwrap)
            .collect();
        assert_eq!(
            lines,
            vec![
                (1, "first\rsecond".into()),
                (2, "".into()),
                (3, "last".into())
            ]
        );
        // 行数与 hash_lines 的 compare 行号口径一致
        let p = dir.join("n.txt");
        std::fs::write(&p, b"a\nb\nc\nd").unwrap();
        let (_, total) = hash_lines(&p, "UTF-8", LINE_LIMIT).unwrap();
        assert_eq!(
            DecodedLines::new(&p, "UTF-8").unwrap().count() as u64,
            total
        );
        // 单行超 MAX_COMPARE_LINE_BYTES → 显式哨兵并终止（不能无界缓冲整行）
        let big = dir.join("big.txt");
        std::fs::write(&big, vec![b'a'; MAX_COMPARE_LINE_BYTES + 1]).unwrap();
        let mut it = DecodedLines::new(&big, "UTF-8").unwrap();
        assert_eq!(
            it.next().unwrap().unwrap_err().to_string(),
            "CMP_SEARCH_LINE_LIMIT:1MiB"
        );
        assert!(it.next().is_none(), "错误后行源终止");
        // 不存在的文件 → Io 错误（命令层按既有口径包装）
        assert!(DecodedLines::new(&dir.join("ghost.txt"), "UTF-8").is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    // ---- 编码感知行界（UTF-16 按码元 U+000A 切行；其余编码保持字节扫描）----

    /// 路径钉死：只有 UTF-16LE/BE 走码元感知路径；UTF-8 与全部面向字节的编码（GBK/GB18030/
    /// Shift_JIS/Big5/EUC-KR/Latin-1…）的尾字节不可能是 0x0A/0x0D，必须保持字节扫描路径，
    /// 不得为它们增加探测或逐行解码。未知名按 UTF-8 字节路径。
    #[test]
    fn line_codec_paths_are_pinned() {
        assert_eq!(
            line_codec_of("UTF-16LE"),
            LineCodec::Utf16 { big_endian: false }
        );
        assert_eq!(
            line_codec_of("UTF-16BE"),
            LineCodec::Utf16 { big_endian: true }
        );
        for name in [
            "UTF-8",
            "utf-8",
            "GBK",
            "GB18030",
            "Shift_JIS",
            "Big5",
            "EUC-KR",
            "windows-1252",
            "ISO-8859-1",
            "UTF-32LE",
            "",
            "no-such-encoding",
        ] {
            assert_eq!(line_codec_of(name), LineCodec::Byte, "{name}");
        }
        assert_eq!(LineCodec::Byte.unit(), 1);
        assert_eq!(LineCodec::Utf16 { big_endian: false }.unit(), 2);
    }

    /// 行尾剥离按编码：字节路径剥 `\n`/`\r` 字节；UTF-16 剥换行/回车码元（LE `0A 00`、BE `00 0A`）。
    #[test]
    fn strip_line_terminator_per_codec() {
        assert_eq!(strip_line_terminator(b"a\r\n", "UTF-8"), b"a");
        assert_eq!(strip_line_terminator(b"a\n", "GBK"), b"a");
        assert_eq!(strip_line_terminator(b"a", "UTF-8"), b"a");
        assert_eq!(
            strip_line_terminator(&[0x61, 0x00, 0x0D, 0x00, 0x0A, 0x00], "UTF-16LE"),
            &[0x61, 0x00][..]
        );
        assert_eq!(
            strip_line_terminator(&[0x00, 0x61, 0x00, 0x0A], "UTF-16BE"),
            &[0x00, 0x61][..]
        );
        // 不以换行码元结尾：原样
        assert_eq!(
            strip_line_terminator(&[0x0A, 0x4E], "UTF-16LE"),
            &[0x0A, 0x4E][..],
            "「上」(U+4E0A) 的 LE 码元不是行尾"
        );
    }

    /// UTF-16 行界按码元判定：「上」U+4E0A / 「不」U+4E0D 的码元含 0x0A/0x0D 字节，按原始字节
    /// 切行会把它们劈开、行数虚增、逐行解码错位（不能按字节切 UTF-16 文本）。
    /// 断言：行数 = 逻辑行数；原始行 = 该行的精确编码字节（首行含 BOM）；解码文本 = 逻辑行；
    /// 窗口取行（锚点路径）与顺序扫描一致；无 BOM 同样成立。
    #[test]
    fn utf16_line_boundaries_are_code_units_not_bytes() {
        let dir = std::env::temp_dir().join(format!("ZiEdit-cmp-utf16-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // 4 个逻辑行：CRLF 行、「上不」行、空行、无尾换行的「不上」行
        let text = "甲\r\n上不\n\n不上";
        let expected = ["甲", "上不", "", "不上"];
        let terminators = ["\r\n", "\n", "\n", ""];
        for (enc, be) in [("UTF-16LE", false), ("UTF-16BE", true)] {
            for with_bom in [true, false] {
                let unit = |s: &str| -> Vec<u8> {
                    s.encode_utf16()
                        .flat_map(|u| if be { u.to_be_bytes() } else { u.to_le_bytes() })
                        .collect()
                };
                let mut bytes = Vec::new();
                if with_bom {
                    bytes.extend(if be { [0xFE, 0xFF] } else { [0xFF, 0xFE] });
                }
                bytes.extend(unit(text));
                // 证明按字节切必然出错：原始字节里的 0x0A 多于真实换行数（3）
                assert!(
                    bytes.iter().filter(|&&b| b == 0x0A).count() > 3,
                    "{enc} bom={with_bom}"
                );
                let tag = format!("{enc}-{}", with_bom);
                let p = dir.join(format!("{tag}.txt"));
                std::fs::write(&p, &bytes).unwrap();
                // (a) compare_open 的行哈希来源：行数与每行解码文本哈希
                let (hashes, total) = hash_lines(&p, enc, LINE_LIMIT).unwrap();
                assert_eq!(
                    (hashes.len(), total as usize),
                    (4, 4),
                    "{tag}: 行数 = 逻辑行数"
                );
                for (i, h) in hashes.iter().enumerate() {
                    assert_eq!(
                        h.text,
                        hash_of(&expected[i].to_string()),
                        "{tag}: 第 {} 行解码文本",
                        i + 1
                    );
                }
                // 原始行 = 精确编码字节（含换行码元；首行含 BOM）
                let raw = read_lines_raw(&p, 1, u64::MAX, enc).unwrap();
                assert_eq!(raw.len(), 4, "{tag}");
                for i in 0..4 {
                    let mut want = if i == 0 && with_bom {
                        bytes[..2].to_vec()
                    } else {
                        Vec::new()
                    };
                    want.extend(unit(&format!("{}{}", expected[i], terminators[i])));
                    assert_eq!(raw[i], want, "{tag}: 第 {} 行原始字节", i + 1);
                }
                // 搜索行源：行号与文本
                let lines: Vec<(u64, String)> = DecodedLines::new(&p, enc)
                    .unwrap()
                    .map(Result::unwrap)
                    .collect();
                assert_eq!(
                    lines,
                    expected
                        .iter()
                        .enumerate()
                        .map(|(i, s)| (i as u64 + 1, s.to_string()))
                        .collect::<Vec<_>>(),
                    "{tag}"
                );
            }
        }
        // 锚点路径：>4KB 前缀后再放特殊行，窗口取行必须与顺序扫描一致
        let mut bytes = vec![0xFF, 0xFE];
        let prefix: String = (0..2000u32).map(|i| format!("row{i}\n")).collect();
        bytes.extend(prefix.encode_utf16().flat_map(u16::to_le_bytes));
        bytes.extend(text.encode_utf16().flat_map(u16::to_le_bytes));
        let p = dir.join("anchored.txt");
        std::fs::write(&p, &bytes).unwrap();
        let (_, total) = hash_lines(&p, "UTF-16LE", LINE_LIMIT).unwrap();
        assert_eq!(total, 2004);
        let win = read_lines_raw(&p, 2001, 2004, "UTF-16LE").unwrap();
        assert_eq!(win.len(), 4);
        assert_eq!(crate::encoding::decode(&win[1], "UTF-16LE").0, "上不\n");
        assert_eq!(crate::encoding::decode(&win[3], "UTF-16LE").0, "不上");
        let hits: Vec<(u64, String)> = DecodedLines::new(&p, "UTF-16LE")
            .unwrap()
            .map(Result::unwrap)
            .filter(|(_, t)| t.contains('上'))
            .collect();
        assert_eq!(
            hits,
            vec![(2002, "上不".to_string()), (2004, "不上".to_string())]
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// 降级路径 hash_windows 的行号区间按同一行界判决：UTF-16 「上」的 0x0A 字节不是换行，
    /// 窗口行区间末行 = 逻辑行数（不能按字节数虚增）。
    #[test]
    fn hash_windows_counts_utf16_newline_units() {
        let dir = std::env::temp_dir().join(format!("ZiEdit-cmp-win16-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // 3000 行「上\n」：LE 每行 4 字节 = 12000 字节 → 3 个窗口；原始 0x0A 字节 6000 个
        let mut bytes = vec![0xFF, 0xFE];
        bytes.extend(
            std::iter::repeat_n("上\n", 3000)
                .flat_map(str::encode_utf16)
                .flat_map(u16::to_le_bytes),
        );
        let p = dir.join("win16.txt");
        std::fs::write(&p, &bytes).unwrap();
        let (hashes, lines) = hash_windows(&p, "UTF-16LE").unwrap();
        assert_eq!(hashes.len(), 3);
        assert_eq!(lines.last().unwrap().1, 3000, "末窗口末行 = 逻辑行数");
        let (_, total) = hash_lines(&p, "UTF-16LE", LINE_LIMIT).unwrap();
        assert_eq!(total, 3000, "与行级路径行数一致");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// 单行超过 MAX_COMPARE_LINE_BYTES：read_lines_raw 显式哨兵 `CMP_DETAIL_LINE_LIMIT:1MiB`
    /// （不能无界缓冲整行）；hash_lines 的降级信号不变；UTF-16 同样有界。
    #[test]
    fn read_lines_raw_oversize_line_is_explicit() {
        let dir = std::env::temp_dir().join(format!("ZiEdit-cmp-linecap-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("big.txt");
        let mut bytes = vec![b'a'; MAX_COMPARE_LINE_BYTES + 1];
        bytes.push(b'\n');
        std::fs::write(&p, &bytes).unwrap();
        let err = read_lines_raw(&p, 1, 1, "UTF-8").unwrap_err();
        assert_eq!(err.to_string(), "CMP_DETAIL_LINE_LIMIT:1MiB");
        let (_, total) = hash_lines(&p, "UTF-8", LINE_LIMIT).unwrap();
        assert!(total > LINE_LIMIT, "hash_lines 仍以超 cap 信号触发降级");
        // 恰到上限：放行
        std::fs::write(&p, vec![b'a'; MAX_COMPARE_LINE_BYTES]).unwrap();
        assert_eq!(read_lines_raw(&p, 1, 1, "UTF-8").unwrap().len(), 1);
        // UTF-16：按码元切行的行同样受字节上限约束
        let mut u16bytes = vec![0xFF, 0xFE];
        u16bytes.extend(
            std::iter::repeat_n(0x0061u16, MAX_COMPARE_LINE_BYTES / 2 + 1)
                .flat_map(u16::to_le_bytes),
        );
        u16bytes.extend([0x0A, 0x00]);
        let p16 = dir.join("big-le.txt");
        std::fs::write(&p16, &u16bytes).unwrap();
        assert_eq!(
            read_lines_raw(&p16, 1, 1, "UTF-16LE")
                .err()
                .unwrap()
                .to_string(),
            "CMP_DETAIL_LINE_LIMIT:1MiB"
        );
        assert!(matches!(
            DecodedLines::new(&p16, "UTF-16LE").unwrap().next(),
            Some(Err(SearchError::LineLimit))
        ));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
