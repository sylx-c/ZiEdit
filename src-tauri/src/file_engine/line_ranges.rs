//! line_ranges —— 基于 ChunkCache 的原始字节行区间扫描与有界解码。
//! 全程按 64KB 分块流式扫描，跨块保留未完码元与 CR/LF 行尾状态，不把整个文件读入内存。

use super::{CHUNK, ChunkCache, CodeUnit, MAX_LINE_WINDOW_BYTES};
use std::io::{self, Write};

/// 一条完整逻辑行的原始字节区间（1 起行号，半开区间 [start, end) 含原始行尾字节）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LineRange {
    pub no: u64,
    pub start: u64,
    pub content_end: u64,
    pub end: u64,
    /// 行尾字节长度（0 = 无尾换行；LF=1/2/4；CRLF=2/4/8）。
    pub eol_bytes: u8,
}

impl LineRange {
    pub fn total_bytes(self) -> u64 {
        self.end - self.start
    }

    pub fn content_bytes(self) -> u64 {
        self.content_end - self.start
    }
}

#[derive(Debug)]
pub enum LineDecodeError {
    Io(io::Error),
    TooLong { line: u64, bytes: u64 },
    UnknownEncoding(String),
}

impl std::fmt::Display for LineDecodeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Io(e) => write!(f, "{e}"),
            Self::TooLong { line, bytes } => write!(f, "LINE_DECODE_LIMIT:{line}:{bytes}"),
            Self::UnknownEncoding(name) => write!(f, "UNKNOWN_ENCODING:{name}"),
        }
    }
}

impl From<io::Error> for LineDecodeError {
    fn from(e: io::Error) -> Self {
        Self::Io(e)
    }
}

/// 探测文件头 BOM 原始字节（按编码口径校验，不误吞正文）。
pub fn detect_bom(cache: &mut ChunkCache, encoding: &str) -> io::Result<Vec<u8>> {
    if cache.is_empty() {
        return Ok(Vec::new());
    }
    let head = cache.read_chunk(0)?;
    let upper = encoding.to_ascii_uppercase();
    let matched: &[u8] = match upper.as_str() {
        "UTF-8" => {
            if head.starts_with(&[0xEF, 0xBB, 0xBF]) {
                &[0xEF, 0xBB, 0xBF]
            } else {
                &[]
            }
        }
        "UTF-16LE" => {
            if head.starts_with(&[0xFF, 0xFE]) {
                &[0xFF, 0xFE]
            } else {
                &[]
            }
        }
        "UTF-16BE" => {
            if head.starts_with(&[0xFE, 0xFF]) {
                &[0xFE, 0xFF]
            } else {
                &[]
            }
        }
        "UTF-32LE" => {
            if head.starts_with(&[0xFF, 0xFE, 0x00, 0x00]) {
                &[0xFF, 0xFE, 0x00, 0x00]
            } else {
                &[]
            }
        }
        "UTF-32BE" => {
            if head.starts_with(&[0x00, 0x00, 0xFE, 0xFF]) {
                &[0x00, 0x00, 0xFE, 0xFF]
            } else {
                &[]
            }
        }
        _ => {
            if head.starts_with(&[0xEF, 0xBB, 0xBF]) {
                &[0xEF, 0xBB, 0xBF]
            } else if head.starts_with(&[0xFF, 0xFE, 0x00, 0x00]) {
                &[0xFF, 0xFE, 0x00, 0x00]
            } else if head.starts_with(&[0x00, 0x00, 0xFE, 0xFF]) {
                &[0x00, 0x00, 0xFE, 0xFF]
            } else if head.starts_with(&[0xFF, 0xFE]) {
                &[0xFF, 0xFE]
            } else if head.starts_with(&[0xFE, 0xFF]) {
                &[0xFE, 0xFF]
            } else {
                &[]
            }
        }
    };
    Ok(matched.to_vec())
}

/// 分块流式扫描全部完整逻辑行的原始字节区间；回调可复用同一个 ChunkCache 做受限解码或原字节复制。
pub fn scan_line_ranges(
    cache: &mut ChunkCache,
    encoding: &str,
    mut on_line: impl FnMut(&mut ChunkCache, LineRange) -> io::Result<bool>,
) -> io::Result<u64> {
    let unit = CodeUnit::from_encoding_name(encoding);
    let width = unit.width();
    let total = cache.len();
    if total == 0 {
        return Ok(0);
    }
    let chunks = total.div_ceil(CHUNK as u64);
    let mut line_no: u64 = 0;
    let mut line_start: u64 = 0;
    // 上一码元是 CR，等待下一码元确认是否为 CRLF。
    let mut pending_cr: Option<u64> = None;
    let mut carry = [0u8; 4];
    let mut carry_len = 0usize;
    let mut carry_off: u64 = 0;

    let mut emit = |cache: &mut ChunkCache,
                    line_no: &mut u64,
                    line_start: &mut u64,
                    content_end: u64,
                    end: u64|
     -> io::Result<bool> {
        *line_no += 1;
        let range = LineRange {
            no: *line_no,
            start: *line_start,
            content_end,
            end,
            eol_bytes: (end - content_end).min(u8::MAX as u64) as u8,
        };
        *line_start = end;
        on_line(cache, range)
    };

    let w_usize = width as usize;
    for idx in 0..chunks {
        let block = cache.read_chunk(idx)?;
        let base_off = idx * CHUNK as u64;
        let mut cursor = 0usize;

        // 先补齐跨块残尾码元（针对 UTF-16/UTF-32 非对齐块）。
        if carry_len > 0 {
            let need = w_usize - carry_len;
            let take = need.min(block.len());
            carry[carry_len..carry_len + take].copy_from_slice(&block[..take]);
            carry_len += take;
            cursor += take;
            if carry_len == w_usize {
                let code = unit.read(&carry, 0);
                let pos = carry_off;
                carry_len = 0;
                if let Some(cr_pos) = pending_cr.take() {
                    if code == 0x0A {
                        if !emit(cache, &mut line_no, &mut line_start, cr_pos, pos + width)? {
                            return Ok(line_no);
                        }
                    } else {
                        if !emit(cache, &mut line_no, &mut line_start, cr_pos, cr_pos + width)? {
                            return Ok(line_no);
                        }
                        if code == 0x0A {
                            if !emit(cache, &mut line_no, &mut line_start, pos, pos + width)? {
                                return Ok(line_no);
                            }
                        } else if code == 0x0D {
                            pending_cr = Some(pos);
                        }
                    }
                } else if code == 0x0A {
                    if !emit(cache, &mut line_no, &mut line_start, pos, pos + width)? {
                        return Ok(line_no);
                    }
                } else if code == 0x0D {
                    pending_cr = Some(pos);
                }
            }
        }

        while cursor + w_usize <= block.len() {
            let pos = base_off + cursor as u64;
            if let Some(cr_pos) = pending_cr.take() {
                let code = unit.read(&block, cursor);
                if code == 0x0A {
                    cursor += w_usize;
                    if !emit(cache, &mut line_no, &mut line_start, cr_pos, pos + width)? {
                        return Ok(line_no);
                    }
                    continue;
                }
                if !emit(cache, &mut line_no, &mut line_start, cr_pos, cr_pos + width)? {
                    return Ok(line_no);
                }
            }
            if unit == CodeUnit::Byte {
                let rest = &block[cursor..];
                if let Some(rel) = rest.iter().position(|&b| b == b'\n' || b == b'\r') {
                    let at = cursor + rel;
                    let byte_pos = base_off + at as u64;
                    let b = block[at];
                    cursor = at + 1;
                    if b == b'\n' {
                        if !emit(cache, &mut line_no, &mut line_start, byte_pos, byte_pos + 1)? {
                            return Ok(line_no);
                        }
                    } else {
                        pending_cr = Some(byte_pos);
                    }
                } else {
                    break;
                }
            } else {
                let code = unit.read(&block, cursor);
                cursor += w_usize;
                if code == 0x0A {
                    if !emit(cache, &mut line_no, &mut line_start, pos, pos + width)? {
                        return Ok(line_no);
                    }
                } else if code == 0x0D {
                    pending_cr = Some(pos);
                }
            }
        }

        let tail = &block[cursor..];
        if !tail.is_empty() && unit != CodeUnit::Byte {
            carry_off = base_off + cursor as u64;
            carry[..tail.len()].copy_from_slice(tail);
            carry_len = tail.len();
        }
    }

    if let Some(cr_pos) = pending_cr.take()
        && !emit(cache, &mut line_no, &mut line_start, cr_pos, cr_pos + width)?
    {
        return Ok(line_no);
    }
    // 文件末尾没有行尾时保留最后一行（eol_bytes = 0）。
    if line_start < total {
        let _ = emit(cache, &mut line_no, &mut line_start, total, total)?;
    }
    Ok(line_no)
}

/// 按原字节区间 [start, end) 分块复制到 writer（零重编码，不破坏行尾与未完字符）。
pub fn copy_raw_range(
    cache: &mut ChunkCache,
    start: u64,
    end: u64,
    writer: &mut impl Write,
) -> io::Result<u64> {
    if start >= end {
        return Ok(0);
    }
    let clamped_end = end.min(cache.len());
    let mut off = start;
    while off < clamped_end {
        let idx = off / CHUNK as u64;
        let in_block = (off % CHUNK as u64) as usize;
        let block = cache.read_chunk(idx)?;
        let take = (clamped_end - off).min((block.len() - in_block) as u64) as usize;
        writer.write_all(&block[in_block..in_block + take])?;
        off += take as u64;
    }
    Ok(clamped_end - start)
}

/// 读取并有界解码单行内容（不含行尾；首行剥离 BOM）。超过 `max_bytes` 显式报错。
pub fn decode_line_bounded(
    cache: &mut ChunkCache,
    range: LineRange,
    encoding: &str,
    max_bytes: usize,
    bom_len: usize,
) -> Result<String, LineDecodeError> {
    let start = if range.no == 1 && (bom_len as u64) <= range.content_bytes() {
        range.start + bom_len as u64
    } else {
        range.start
    };
    let len = range.content_end.saturating_sub(start);
    let cap = max_bytes.clamp(1, MAX_LINE_WINDOW_BYTES);
    if len > cap as u64 {
        return Err(LineDecodeError::TooLong {
            line: range.no,
            bytes: len,
        });
    }
    let mut raw = Vec::with_capacity(len as usize);
    copy_raw_range(cache, start, range.content_end, &mut raw)?;
    match CodeUnit::from_encoding_name(encoding) {
        CodeUnit::Utf32(le) => {
            let unit = CodeUnit::Utf32(le);
            let mut out = String::with_capacity(raw.len() / 2);
            let (units, tail) = raw.as_chunks::<4>();
            for bytes in units {
                out.push(char::from_u32(unit.read(bytes, 0)).unwrap_or('\u{FFFD}'));
            }
            if !tail.is_empty() {
                out.push('\u{FFFD}');
            }
            Ok(out)
        }
        _ => {
            let enc = encoding_rs::Encoding::for_label(encoding.as_bytes())
                .ok_or_else(|| LineDecodeError::UnknownEncoding(encoding.to_owned()))?;
            let (text, _) = enc.decode_without_bom_handling(&raw);
            Ok(text.into_owned())
        }
    }
}
