//! file_engine —— 分块读取、行锚点索引（参数经真机实测）
//! 64KB 分块 positioned read + LRU 256 块缓存 + 4KB 行锚点。
//! 性能红线：任何路径不得把整个文件读入内存（工程红线）。
//! 红线内的有界例外（各有显式上限哨兵，不是红线失效）：
//! - image_clipboard：整幅图片解码为内存位图——边 ≤16384、总像素 ≤66MP、RGBA ≤32MiB，
//!   且体积在解码前按文件头预检；
//! - csv_edit：按单条记录整体处理（阅读路径单记录 ≤4MiB，编辑路径原文件与结果 ≤10MiB），
//!   文件其余部分始终流式复制/顺序读。
//! - protection：只冻结编辑范围内的磁盘原件与经确认的编辑缓冲，副本及清单分别有界。
//!
//! 以上之外的路径仍遵守红线。

pub mod batch_replace;
pub mod change_record;
pub mod csv_edit;
pub mod csv_projection;
pub mod image_clipboard;
pub mod line_ranges;
pub mod private_store;
pub mod protection;
pub mod search_pages;
pub mod text_jobs;
pub mod text_match;
pub mod text_transform;
pub mod version;
pub mod write_target;

use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::Arc;

pub const CHUNK: usize = 64 * 1024;
pub const ANCHOR_STRIDE: u64 = 4 * 1024;
pub const CACHE_BLOCKS: usize = 256;
/// 行窗口原始字节预算；超长单行必须显式失败，不能无界累计整个文件。
pub const MAX_LINE_WINDOW_BYTES: usize = 4 * 1024 * 1024;

/// 分块解码并逐行消费；回调返回 false 可取消，单行和原始文件大小均有界。
/// 解码缓冲跨块复用（clear 保留容量，不再每块新分配 ~256KB）。
/// UTF-32 没有 encoding_rs 身份：按 4 字节码元流式解码，开头先剥 BOM；其余编码走 encoding_rs
/// 增量解码器。两条路径共用同一套切行（见 [`LineSplitter`]），行界语义一致。
pub fn visit_lines(
    path: &Path,
    encoding: &str,
    max_bytes: u64,
    mut on_line: impl FnMut(u64, &str) -> bool,
) -> Result<(), String> {
    let mut cache = ChunkCache::open(path).map_err(|e| e.to_string())?;
    if cache.len() > max_bytes {
        return Err("size-limit".into());
    }
    let mut lines = LineSplitter::new();
    let mut decoded = String::with_capacity(CHUNK * 4 + 16);
    let chunks = cache.len().div_ceil(CHUNK as u64);
    match CodeUnit::from_encoding_name(encoding) {
        CodeUnit::Utf32(little_endian) => {
            let unit = CodeUnit::Utf32(little_endian);
            // 批尾不足 4 字节的部分留到下一批拼齐（块长是 4 的倍数时只有末块会有残尾）
            let mut carry = [0u8; 4];
            let mut carry_len = 0usize;
            let mut first = true;
            for idx in 0..chunks {
                let bytes = cache.read_chunk(idx).map_err(|e| e.to_string())?;
                let mut rest: &[u8] = &bytes;
                if first {
                    first = false;
                    if rest.len() >= 4 && unit.read(rest, 0) == 0xFEFF {
                        rest = &rest[4..];
                    }
                }
                decoded.clear();
                if carry_len > 0 {
                    let take = (4 - carry_len).min(rest.len());
                    carry[carry_len..carry_len + take].copy_from_slice(&rest[..take]);
                    carry_len += take;
                    rest = &rest[take..];
                    if carry_len < 4 {
                        continue;
                    }
                    decoded.push(char::from_u32(unit.read(&carry, 0)).unwrap_or('\u{FFFD}'));
                }
                let (units, tail) = rest.as_chunks::<4>();
                for raw in units {
                    decoded.push(char::from_u32(unit.read(raw, 0)).unwrap_or('\u{FFFD}'));
                }
                carry_len = tail.len();
                carry[..carry_len].copy_from_slice(tail);
                if !lines.push(&decoded, &mut on_line)? {
                    return Ok(());
                }
            }
        }
        _ => {
            let enc =
                encoding_rs::Encoding::for_label(encoding.as_bytes()).ok_or("Unknown encoding")?;
            let mut decoder = enc.new_decoder();
            for idx in 0..chunks {
                let bytes = cache.read_chunk(idx).map_err(|e| e.to_string())?;
                decoded.clear(); // 容量保留：跨块复用解码缓冲
                let (_, used, _) =
                    decoder.decode_to_string(&bytes, &mut decoded, idx + 1 == chunks);
                if used != bytes.len() {
                    return Err("Decode buffer exceeded".into());
                }
                if !lines.push(&decoded, &mut on_line)? {
                    return Ok(());
                }
            }
        }
    }
    lines.finish(&mut on_line);
    Ok(())
}

/// 已解码文本的切行状态（`visit_lines` 的两条解码路径共用）：`\n` / lone `\r` 为行界，
/// `\r\n` 只算一个；块尾的半行留到下一块续上。
struct LineSplitter {
    line: String,
    no: u64,
    after_cr: bool,
}

impl LineSplitter {
    fn new() -> Self {
        Self {
            line: String::new(),
            no: 1,
            after_cr: false,
        }
    }

    /// 喂一块已解码文本。返回 false 表示回调取消了扫描。
    fn push(
        &mut self,
        decoded: &str,
        on_line: &mut impl FnMut(u64, &str) -> bool,
    ) -> Result<bool, String> {
        for part in decoded.split_inclusive(['\r', '\n']) {
            if self.after_cr && part == "\n" {
                self.after_cr = false;
                continue;
            }
            let ending = part.ends_with(['\r', '\n']);
            let text = if ending {
                &part[..part.len() - 1]
            } else {
                part
            };
            if self.line.len() + text.len() > MAX_LINE_WINDOW_BYTES {
                return Err("line-limit".into());
            }
            self.line.push_str(text);
            self.after_cr = part.ends_with('\r');
            if ending {
                let no = self.no;
                if !on_line(no, &self.line) {
                    return Ok(false);
                }
                self.no += 1;
                self.line.clear();
            }
        }
        Ok(true)
    }

    /// 文件末尾不带行界符的最后一行
    fn finish(&mut self, mut on_line: impl FnMut(u64, &str) -> bool) {
        if !self.line.is_empty() {
            on_line(self.no, &self.line);
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Anchor {
    pub offset: u64,
    pub line: u64,
}

/// 行界扫描与窗口读取共用的码元口径：单字节、UTF-16（端序）、UTF-32（端序）。
/// UTF-32 无 encoding_rs 身份，解码由 encoding 模块手工完成；索引与跳转按 4 字节码元推进。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodeUnit {
    Byte,
    Utf16(bool), // true = LE，false = BE
    Utf32(bool), // true = LE，false = BE
}

impl CodeUnit {
    /// 码元字节宽度
    pub fn width(self) -> u64 {
        match self {
            CodeUnit::Byte => 1,
            CodeUnit::Utf16(_) => 2,
            CodeUnit::Utf32(_) => 4,
        }
    }

    /// 从 buf 的 at 处取一个码元（调用方保证 at + width <= buf.len()）。
    pub fn read(self, buf: &[u8], at: usize) -> u32 {
        match self {
            CodeUnit::Byte => u32::from(buf[at]),
            CodeUnit::Utf16(true) => u32::from(u16::from_le_bytes([buf[at], buf[at + 1]])),
            CodeUnit::Utf16(false) => u32::from(u16::from_be_bytes([buf[at], buf[at + 1]])),
            CodeUnit::Utf32(true) => {
                u32::from_le_bytes([buf[at], buf[at + 1], buf[at + 2], buf[at + 3]])
            }
            CodeUnit::Utf32(false) => {
                u32::from_be_bytes([buf[at], buf[at + 1], buf[at + 2], buf[at + 3]])
            }
        }
    }

    /// 编码规范名 → 码元口径（未知名按单字节扫描，与既有行为一致）
    pub fn from_encoding_name(name: &str) -> Self {
        match name.to_ascii_uppercase().as_str() {
            "UTF-16LE" => CodeUnit::Utf16(true),
            "UTF-16BE" => CodeUnit::Utf16(false),
            "UTF-32LE" => CodeUnit::Utf32(true),
            "UTF-32BE" => CodeUnit::Utf32(false),
            _ => CodeUnit::Byte,
        }
    }
}

#[derive(Debug)]
pub struct LineIndex {
    pub anchors: Vec<Anchor>,
    pub total_lines: u64,
    pub file_len: u64,
    /// 建索引时的码元口径：跳转/窗口读取按同一宽度推进，字节偏移才对得上行首
    pub unit: CodeUnit,
}

/// 分块读取器：LRU 块缓存，块大小 64KB，缓存上限 256 块（≈16MB）。
/// 块以 `Arc<[u8]>` 存储：命中/插入路径只克隆引用计数，不再整块字节拷贝。
pub struct ChunkCache {
    file: File,
    len: u64,
    blocks: HashMap<u64, (u64, Arc<[u8]>)>,
    tick: u64,
    hits: u64,
    misses: u64,
}

impl ChunkCache {
    pub fn open(path: &Path) -> std::io::Result<Self> {
        let file = File::open(path)?;
        let len = file.metadata()?.len();
        Ok(Self {
            file,
            len,
            blocks: HashMap::new(),
            tick: 0,
            hits: 0,
            misses: 0,
        })
    }

    pub fn len(&self) -> u64 {
        self.len
    }

    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    pub fn stats(&self) -> (u64, u64) {
        (self.hits, self.misses)
    }

    /// 读取第 idx 块（命中缓存或按需 positioned read）。
    /// 返回 Arc 克隆：命中路径零字节拷贝（避免命中与插入各 clone 一次整块）。
    pub fn read_chunk(&mut self, idx: u64) -> std::io::Result<Arc<[u8]>> {
        let off = idx * CHUNK as u64;
        if off >= self.len {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "chunk beyond eof",
            ));
        }
        if let Some((t, buf)) = self.blocks.get_mut(&idx) {
            self.tick += 1;
            *t = self.tick;
            self.hits += 1;
            return Ok(buf.clone());
        }
        let end = (off + CHUNK as u64).min(self.len);
        let mut buf = vec![0u8; (end - off) as usize];
        {
            let f = &mut self.file;
            f.seek(SeekFrom::Start(off))?;
            f.read_exact(&mut buf)?;
        }
        self.misses += 1;
        self.tick += 1;
        let t = self.tick;
        let block: Arc<[u8]> = buf.into();
        if self.blocks.len() >= CACHE_BLOCKS
            && let Some((&evict, _)) = self.blocks.iter().min_by_key(|(_, v)| v.0)
        {
            self.blocks.remove(&evict);
        }
        self.blocks.insert(idx, (t, block.clone()));
        Ok(block)
    }

    /// 预热块：仅在未缓存时写入（字节须与该块应有长度一致，否则忽略）。
    /// 打开路径复用编码探测的头部采样喂块 0，随后的换行统计命中缓存零额外 I/O。
    pub fn warm_block(&mut self, idx: u64, bytes: Vec<u8>) {
        let off = idx * CHUNK as u64;
        let expect = (CHUNK as u64).min(self.len.saturating_sub(off)) as usize;
        if off >= self.len || bytes.len() != expect || self.blocks.contains_key(&idx) {
            return;
        }
        self.tick += 1;
        let t = self.tick;
        if self.blocks.len() >= CACHE_BLOCKS
            && let Some((&evict, _)) = self.blocks.iter().min_by_key(|(_, v)| v.0)
        {
            self.blocks.remove(&evict);
        }
        self.blocks.insert(idx, (t, bytes.into()));
    }

    /// 从字节偏移 off 起累计读取，直到凑满 `lines` 个逻辑行（首屏/跳转窗口用）。
    /// EOF 时返回已累计部分（修复：末行无换行的文件不再整窗报错）。
    pub fn read_lines_from(&mut self, off: u64, lines: u64) -> std::io::Result<Vec<u8>> {
        self.read_lines_encoded(off, lines, CodeUnit::Byte)
    }

    pub fn read_lines_encoded(
        &mut self,
        off: u64,
        lines: u64,
        unit: CodeUnit,
    ) -> std::io::Result<Vec<u8>> {
        let mut out = Vec::new();
        let mut idx = off / CHUNK as u64;
        let mut skip = (off % CHUNK as u64) as usize;
        let mut nl = 0;
        let mut cr = false;
        while idx * (CHUNK as u64) < self.len && nl < lines {
            let chunk = self.read_chunk(idx)?;
            let bytes = &chunk[skip.min(chunk.len())..];
            let unit_bytes = unit.width() as usize;
            for (i, pair) in bytes.chunks_exact(unit_bytes).enumerate() {
                let unit_value = unit.read(pair, 0);
                // CR 的边界在下一单元判定，跨块 CRLF 只记一次。
                if cr {
                    nl += 1;
                    if nl >= lines && unit_value != 10 {
                        out.extend_from_slice(&bytes[..i * unit_bytes]);
                        return Ok(out);
                    }
                }
                if unit_value == 10 && !cr {
                    nl += 1;
                }
                cr = unit_value == 13;
                if out.len() + (i + 1) * unit_bytes > MAX_LINE_WINDOW_BYTES {
                    return Err(std::io::Error::other("LINE_WINDOW_TOO_LARGE:4MiB"));
                }
                if nl >= lines {
                    out.extend_from_slice(&bytes[..(i + 1) * unit_bytes]);
                    return Ok(out);
                }
            }
            out.extend_from_slice(bytes);
            skip = 0;
            idx += 1;
        }
        Ok(out)
    }
}

/// 逻辑行尾计数：`\n` 计 1；其后不是 `\n` 的 `\r` 也计 1（`\r\n` 只计 1）。
/// 缓冲末尾的孤立 `\r` 无法判定，跳过（累计读取语境下由后续数据修正）。
pub fn count_eols(buf: &[u8]) -> u64 {
    let mut n = 0u64;
    let mut i = 0usize;
    while i < buf.len() {
        match buf[i] {
            b'\n' => {
                n += 1;
                i += 1;
            }
            b'\r' if i + 1 < buf.len() => {
                n += 1;
                i += if buf[i + 1] == b'\n' { 2 } else { 1 };
            }
            _ => i += 1,
        }
    }
    n
}

/// 字节扫描建索引的状态机：feed 任意切分的字节切片（BufReader 缓冲或 64KB 块均可），
/// 行语义与 count_eols/split_lines 一致：`\n` / lone `\r` 均为行界，`\r\n` 只算一个。
struct ByteScan {
    anchors: Vec<Anchor>,
    next_anchor: u64,
    lines: u64,
    line_start: u64,
    pos: u64,       // 绝对扫描位置（= 下一块首字节的文件偏移）
    carry_cr: bool, // 上一块末字节是 \r，需与下一块首字节联合判定
}

impl ByteScan {
    fn new() -> Self {
        Self {
            anchors: Vec::new(),
            next_anchor: 0,
            lines: 0,
            line_start: 0,
            pos: 0,
            carry_cr: false,
        }
    }

    fn note_line(&mut self) {
        if self.line_start >= self.next_anchor {
            self.anchors.push(Anchor {
                offset: self.line_start,
                line: self.lines,
            });
            self.next_anchor += ANCHOR_STRIDE;
        }
    }

    fn feed(&mut self, buf: &[u8]) {
        let mut i = 0usize;
        if self.carry_cr {
            // 上一块末尾 \r：无论本块首字节是否 \n 都结束一行
            self.note_line();
            self.lines += 1;
            let skip = if buf.first() == Some(&b'\n') { 1u64 } else { 0 };
            self.line_start = self.pos + skip;
            self.pos += skip;
            i = skip as usize;
            self.carry_cr = false;
        }
        while i < buf.len() {
            match buf[i] {
                b'\n' => {
                    self.note_line();
                    self.lines += 1;
                    self.line_start = self.pos + 1;
                }
                b'\r' => {
                    if i + 1 < buf.len() {
                        self.note_line();
                        self.lines += 1;
                        let eol = if buf[i + 1] == b'\n' { 2u64 } else { 1 };
                        self.line_start = self.pos + eol;
                        i += eol as usize - 1;
                        self.pos += eol - 1;
                    } else {
                        self.carry_cr = true;
                    }
                }
                _ => {}
            }
            i += 1;
            self.pos += 1;
        }
    }

    fn finish(mut self, file_len: u64) -> LineIndex {
        if file_len > 0 && self.line_start < file_len {
            // 末行无行尾符
            self.note_line();
            self.lines += 1;
        }
        LineIndex {
            anchors: self.anchors,
            total_lines: self.lines,
            file_len,
            unit: CodeUnit::Byte,
        }
    }
}

/// 定宽码元（UTF-16 / UTF-32）扫描建索引的状态机：按码元宽度推进，到文件末尾仍凑不满一个码元的
/// 残字节忽略（与逐单元 read_exact 在 EOF 断行的旧实现语义一致）。行界与字节扫描同语义：
/// `\n` / lone `\r` 均为行界，`\r\n` 只算一个。
/// 短读会把一个码元切在两批之间：批尾不足一个码元的字节进 carry，下一批先拼齐再推进。
struct WideScan {
    unit: CodeUnit, // 仅 Utf16(_) / Utf32(_)
    width: usize,
    anchors: Vec<Anchor>,
    next_anchor: u64,
    lines: u64,
    line_start: u64,
    pos: u64,
    pending_cr: bool,
    carry: [u8; 4],
    carry_len: usize,
}

impl WideScan {
    fn new(unit: CodeUnit) -> Self {
        Self {
            unit,
            width: unit.width() as usize,
            anchors: vec![Anchor { offset: 0, line: 0 }],
            next_anchor: ANCHOR_STRIDE,
            lines: 0,
            line_start: 0,
            pos: 0,
            pending_cr: false,
            carry: [0; 4],
            carry_len: 0,
        }
    }

    fn feed(&mut self, buf: &[u8]) {
        let width = self.width;
        let mut rest = buf;
        if self.carry_len > 0 {
            let take = (width - self.carry_len).min(rest.len());
            self.carry[self.carry_len..self.carry_len + take].copy_from_slice(&rest[..take]);
            self.carry_len += take;
            rest = &rest[take..];
            if self.carry_len < width {
                return;
            }
            let unit = self.unit.read(&self.carry, 0);
            self.step(unit);
        }
        while rest.len() >= width {
            let unit = self.unit.read(rest, 0);
            self.step(unit);
            rest = &rest[width..];
        }
        self.carry_len = rest.len();
        self.carry[..self.carry_len].copy_from_slice(rest);
    }

    /// 推进一个码元
    fn step(&mut self, unit: u32) {
        let width = self.width as u64;
        if self.pending_cr {
            self.lines += 1;
            self.line_start = if unit == 10 {
                self.pos + width
            } else {
                self.pos
            };
            self.pending_cr = false;
            self.add_anchor();
            if unit == 10 {
                self.pos += width;
                return;
            }
        }
        if unit == 10 {
            self.lines += 1;
            self.line_start = self.pos + width;
            self.add_anchor();
        } else if unit == 13 {
            self.pending_cr = true;
        }
        self.pos += width;
    }

    /// 行首跨过下一个锚点步长时记一个锚点
    fn add_anchor(&mut self) {
        if self.line_start >= self.next_anchor {
            self.anchors.push(Anchor {
                offset: self.line_start,
                line: self.lines,
            });
            self.next_anchor = self.line_start + ANCHOR_STRIDE;
        }
    }

    fn finish(mut self, file_len: u64) -> LineIndex {
        // 残尾按最后一个完整码元结算：文件末尾不足一个码元的字节既不属于任何行，
        // 也不构成新行——否则与逐块解码切行的行数口径（残尾忽略）不一致，索引多报一行
        let end = self.pos;
        if self.pending_cr {
            self.lines += 1;
            self.line_start = end;
        }
        if self.line_start < end {
            self.lines += 1;
        }
        if file_len == 0 {
            self.anchors.clear();
        }
        LineIndex {
            anchors: self.anchors,
            total_lines: self.lines,
            file_len,
            unit: self.unit,
        }
    }
}

enum IndexScan {
    Byte(ByteScan),
    Wide(WideScan),
}

impl IndexScan {
    fn feed(&mut self, buf: &[u8]) {
        match self {
            IndexScan::Byte(s) => s.feed(buf),
            IndexScan::Wide(s) => s.feed(buf),
        }
    }

    fn finish(self, file_len: u64) -> LineIndex {
        match self {
            IndexScan::Byte(s) => s.finish(file_len),
            IndexScan::Wide(s) => s.finish(file_len),
        }
    }
}

/// 顺序扫描构建行锚点索引（后台线程执行，不阻塞首屏）。
/// 行语义与 count_eols/split_lines 一致：`\n` / lone `\r` 均为行界，`\r\n` 只算一个。
pub fn build_index(path: &Path) -> std::io::Result<LineIndex> {
    let f = File::open(path)?;
    let file_len = f.metadata()?.len();
    let mut r = BufReader::with_capacity(1024 * 1024, f);
    let mut scan = IndexScan::Byte(ByteScan::new());
    loop {
        let buf = r.fill_buf()?;
        if buf.is_empty() {
            break;
        }
        scan.feed(buf);
        let consumed = buf.len();
        r.consume(consumed);
    }
    Ok(scan.finish(file_len))
}

pub fn build_index_encoded(path: &Path, encoding: &str) -> std::io::Result<LineIndex> {
    let unit = CodeUnit::from_encoding_name(encoding);
    let f = File::open(path)?;
    let file_len = f.metadata()?.len();
    let mut scan = match unit {
        CodeUnit::Byte => IndexScan::Byte(ByteScan::new()),
        other => IndexScan::Wide(WideScan::new(other)),
    };
    let mut r = BufReader::with_capacity(1024 * 1024, f);
    loop {
        let buf = r.fill_buf()?;
        if buf.is_empty() {
            break;
        }
        scan.feed(buf);
        let consumed = buf.len();
        r.consume(consumed);
    }
    Ok(scan.finish(file_len))
}

/// 经块缓存顺序扫描建行索引（打开路径复用同一遍磁盘读）：扫描期间块进入 LRU 缓存，
/// 随后的 text_read_all/滚动窗口全部内存命中——同一次打开不再对文件主体二读磁盘。
/// 适用于块缓存容量内（≤16MB）的同步索引；更大文件或后台扫描请走独立句柄的
/// [`build_index_encoded`]（避免扫描与 UI 读取争锁、超出容量自淘汰抖动）。
pub fn build_index_cached(cache: &mut ChunkCache, encoding: &str) -> std::io::Result<LineIndex> {
    let file_len = cache.len();
    let mut scan = match CodeUnit::from_encoding_name(encoding) {
        CodeUnit::Byte => IndexScan::Byte(ByteScan::new()),
        other => IndexScan::Wide(WideScan::new(other)),
    };
    for idx in 0..file_len.div_ceil(CHUNK as u64) {
        let block = cache.read_chunk(idx)?;
        scan.feed(&block);
    }
    Ok(scan.finish(file_len))
}

/// 跳转到目标行，返回该行起始的字节偏移（依赖锚点索引）。
/// 行界与 build_index 同语义（\n / lone \r）。
pub fn jump_to_line(cache: &mut ChunkCache, index: &LineIndex, target: u64) -> Option<u64> {
    if index.anchors.is_empty() {
        return Some(0);
    }
    let mut lo = 0usize;
    let mut hi = index.anchors.len();
    while lo < hi {
        let mid = (lo + hi) / 2;
        if index.anchors[mid].line <= target {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    let a = if lo == 0 {
        Anchor { offset: 0, line: 0 }
    } else {
        index.anchors[lo - 1]
    };
    let mut remaining = target - a.line;
    let mut off = a.offset;
    {
        let width = index.unit.width();
        let mut cr = false;
        while off < cache.len() {
            let idx = off / CHUNK as u64;
            let chunk = cache.read_chunk(idx).ok()?;
            let base = idx * CHUNK as u64;
            for pos in ((off - base) as usize..chunk.len().saturating_sub(width as usize - 1))
                .step_by(width as usize)
            {
                let unit = index.unit.read(&chunk, pos);
                if cr {
                    remaining = remaining.saturating_sub(1);
                    cr = false;
                    if unit == 10 {
                        if remaining == 0 {
                            return Some(base + pos as u64 + width);
                        }
                        continue;
                    }
                }
                if remaining == 0 {
                    return Some(base + pos as u64);
                }
                if unit == 13 {
                    cr = true;
                } else if unit == 10 {
                    remaining -= 1;
                }
            }
            off = base + CHUNK as u64;
        }
        Some(cache.len())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn gen_test_file(path: &Path, lines: usize) {
        let f = File::create(path).unwrap();
        let mut w = std::io::BufWriter::new(f);
        for i in 0..lines {
            writeln!(w, "line-{:06} padded-content-for-spike-migration-xxxx", i).unwrap();
        }
        w.flush().unwrap();
    }

    /// 分层锁：引擎层不得反向引用命令薄层（命令层依赖引擎，不能双向依赖）。
    /// 匹配口径下沉到本模块的
    /// text_match，文本/全项目/CSV 三条查找路径共用同一判决。扫不到源文件时同样失败（防永真）。
    #[test]
    fn engine_layer_never_references_commands_layer() {
        // 针由两段拼出：本文件自己的源码也在扫描范围内，写成完整字面量会扫到自己。
        let needle = concat!("crate::", "commands");
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("src")
            .join("file_engine");
        let mut checked = 0;
        for entry in std::fs::read_dir(&root).unwrap() {
            let path = entry.unwrap().path();
            if !path.extension().is_some_and(|ext| ext == "rs") {
                continue;
            }
            checked += 1;
            let source = std::fs::read_to_string(&path).unwrap();
            assert!(
                !source.contains(needle),
                "{} 反向引用命令层（引擎层只应被命令层调用）",
                path.display()
            );
        }
        assert!(
            checked >= 4,
            "未扫到 file_engine 源文件：{}",
            root.display()
        );
    }

    #[test]
    fn first_screen_and_tail() {
        let dir = std::env::temp_dir().join("ZiEdit-fe-test1");
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("a.log");
        gen_test_file(&p, 10_000);
        let mut cache = ChunkCache::open(&p).unwrap();
        let buf = cache.read_lines_from(0, 50).unwrap();
        // 整块读取粒度：至少 50 行（渲染层再按行切分）
        assert!(count_eols(&buf) >= 50);
        let last = (cache.len() - 1) / CHUNK as u64;
        let tail = cache.read_chunk(last).unwrap();
        assert!(tail.contains(&b'\n'));
        assert_eq!(tail.last(), Some(&b'\n'));
    }

    #[test]
    fn index_and_jump() {
        let dir = std::env::temp_dir().join("ZiEdit-fe-test2");
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("b.log");
        gen_test_file(&p, 10_000);
        let mut cache = ChunkCache::open(&p).unwrap();
        let index = build_index(&p).unwrap();
        assert_eq!(index.total_lines, 10_000);
        let off = jump_to_line(&mut cache, &index, 5000).expect("jump failed");
        let win = cache.read_lines_from(off, 1).unwrap();
        let s = String::from_utf8_lossy(&win);
        assert!(
            s.starts_with("line-005000"),
            "got: {}",
            &s[..s.len().min(40)]
        );
        // 越界目标返回文件尾
        let end = jump_to_line(&mut cache, &index, u64::MAX / 2).unwrap();
        assert_eq!(end, cache.len());
    }

    #[test]
    fn cache_lru_eviction() {
        let dir = std::env::temp_dir().join("ZiEdit-fe-test3");
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("c.log");
        gen_test_file(&p, 5_000);
        let mut cache = ChunkCache::open(&p).unwrap();
        let chunks = cache.len().div_ceil(CHUNK as u64);
        for i in 0..chunks {
            cache.read_chunk(i).unwrap();
        }
        let (hits, misses) = cache.stats();
        assert!(misses >= chunks, "misses={} chunks={}", misses, chunks);
        // 再次读第 0 块：已被 LRU 淘汰则必 miss；无论如何不报错
        cache.read_chunk(0).unwrap();
        let _ = hits;
    }

    #[test]
    fn warm_block_hit_and_guard() {
        // warm_block 预热块 0 后 read_chunk 计为命中；长度不符/越界字节忽略（打开路径减少读盘）
        let dir = std::env::temp_dir().join("ZiEdit-fe-warm");
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("warm.log");
        gen_test_file(&p, 500);
        let mut cache = ChunkCache::open(&p).unwrap();
        let (_, m0) = cache.stats();
        assert_eq!(m0, 0);
        let head: Vec<u8> = {
            use std::io::Read as _;
            let mut f = File::open(&p).unwrap();
            let mut buf = vec![0u8; CHUNK.min(cache.len() as usize)];
            f.read_exact(&mut buf).unwrap();
            buf
        };
        cache.warm_block(0, head.clone());
        let block = cache.read_chunk(0).unwrap();
        assert_eq!(&block[..], &head[..]);
        let (h1, m1) = cache.stats();
        assert_eq!((h1, m1), (1, 0), "预热后命中零读盘");
        // 长度不符：忽略（不破坏缓存）
        cache.warm_block(1, vec![0u8; 3]);
        let mut probe = ChunkCache::open(&p).unwrap();
        probe.warm_block(0, vec![0u8; 3]);
        let (_, m2) = probe.stats();
        assert_eq!(m2, 0);
    }

    // ---- EOF 边界与 CR 行尾回归 ----

    #[test]
    fn no_trailing_newline_reads_partial() {
        // 末行无换行的文件：读取窗口含末行不再报错，返回部分内容
        let dir = std::env::temp_dir().join("ZiEdit-fe-test4");
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("no-nl.txt");
        std::fs::write(&p, b"aaa\nbbb\nccc-no-newline").unwrap();
        let mut cache = ChunkCache::open(&p).unwrap();
        let win = cache.read_lines_from(0, 10).expect("partial read");
        assert_eq!(win, b"aaa\nbbb\nccc-no-newline");
        let idx = build_index(&p).unwrap();
        assert_eq!(idx.total_lines, 3, "末行无换行也计一行");
    }

    #[test]
    fn empty_file_read_and_index() {
        let dir = std::env::temp_dir().join("ZiEdit-fe-test5");
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("empty.txt");
        std::fs::write(&p, b"").unwrap();
        let mut cache = ChunkCache::open(&p).unwrap();
        let win = cache.read_lines_from(0, 50).expect("空文件不报错");
        assert!(win.is_empty());
        let idx = build_index(&p).unwrap();
        assert_eq!(idx.total_lines, 0);
        assert_eq!(jump_to_line(&mut cache, &idx, 0), Some(0));
    }

    #[test]
    fn cr_only_file_lines() {
        // 旧 Mac 格式（lone CR）：行索引按 \r 切行，跳转/窗口读取一致
        let dir = std::env::temp_dir().join("ZiEdit-fe-test6");
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("cr.txt");
        let mut content = Vec::new();
        for i in 0..100 {
            content.extend_from_slice(format!("crline-{:03}", i).as_bytes());
            content.push(b'\r');
        }
        std::fs::write(&p, &content).unwrap();
        let idx = build_index(&p).unwrap();
        assert_eq!(idx.total_lines, 100, "lone CR 也是行界");
        let mut cache = ChunkCache::open(&p).unwrap();
        let off = jump_to_line(&mut cache, &idx, 42).expect("jump");
        let win = cache.read_lines_from(off, 1).unwrap();
        let s = String::from_utf8_lossy(&win);
        assert!(s.starts_with("crline-042"), "got {}", &s[..s.len().min(16)]);
    }

    #[test]
    fn crlf_crlf_and_mixed_eol_count() {
        assert_eq!(count_eols(b"a\r\nb\r\nc"), 2);
        assert_eq!(count_eols(b"a\rb\nc"), 2);
        assert_eq!(count_eols(b"a\nb\r\n"), 2);
        // 末尾孤立 \r 不计入（由后续数据判定）
        assert_eq!(count_eols(b"a\nb\r"), 1);
        // 混合：\r\n 与 lone \r 与 \n 并存
        assert_eq!(count_eols(b"a\r\nb\rc\nd"), 3);
    }

    #[test]
    fn jump_across_eol_kinds() {
        let dir = std::env::temp_dir().join("ZiEdit-fe-test7");
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("mix.txt");
        std::fs::write(&p, b"one\r\ntwo\rthree\nfour").unwrap();
        let idx = build_index(&p).unwrap();
        assert_eq!(idx.total_lines, 4);
        let mut cache = ChunkCache::open(&p).unwrap();
        let off3 = jump_to_line(&mut cache, &idx, 3).expect("jump to 4th line");
        assert_eq!(off3, b"one\r\ntwo\rthree\n".len() as u64);
        let win = cache.read_lines_from(off3, 5).unwrap();
        assert_eq!(win, b"four");
    }

    /// build_index_cached 与独立句柄扫描逐锚点一致（打开路径减读的无行为变化锁）：
    /// 覆盖多块、块边界 lone \r（跨块联合判定）、UTF-16 两字节序与奇数尾字节。
    #[test]
    fn build_index_cached_matches_standalone_scan() {
        let dir = std::env::temp_dir().join("ZiEdit-fe-test8");
        std::fs::create_dir_all(&dir).unwrap();
        // 多块内容：块 0 的最后一个字节恰为 lone \r（跨 64KB 块边界联合判定），
        // 中段 CRLF/LF 混合，文件尾无行尾符
        let mut content = Vec::with_capacity(CHUNK * 2 + 64);
        content.extend(std::iter::repeat_n(b'x', CHUNK - 1));
        content.push(b'\r');
        while content.len() < CHUNK * 2 + 11 {
            content.extend_from_slice(b"Z\r\nY\n");
        }
        content.extend_from_slice(b"tail-no-eol");
        let p = dir.join("cached-idx.txt");
        std::fs::write(&p, &content).unwrap();
        let standalone = build_index(&p).unwrap();
        let mut cache = ChunkCache::open(&p).unwrap();
        let via_cache = build_index_cached(&mut cache, "UTF-8").unwrap();
        assert_eq!(via_cache.total_lines, standalone.total_lines);
        assert_eq!(via_cache.anchors, standalone.anchors);
        assert_eq!(via_cache.unit, standalone.unit);
        // 扫描后块已进缓存：全文件读取零未命中（打开路径不再二读磁盘的契约）
        let (hits, misses) = cache.stats();
        assert!(misses > 0, "扫描期间应发生按需读块");
        let chunks = content.len().div_ceil(CHUNK);
        let mut full = Vec::new();
        for idx in 0..chunks as u64 {
            full.extend_from_slice(&cache.read_chunk(idx).unwrap());
        }
        assert_eq!(full, content);
        assert_eq!(cache.stats().1, misses, "复读全部命中，无新增未命中");
        assert!(cache.stats().0 > hits);

        // UTF-16 / UTF-32：码元级边界（UTF-32 无 encoding_rs 身份，索引按 4 字节码元推进）
        for name in ["UTF-16LE", "UTF-16BE", "UTF-32LE", "UTF-32BE"] {
            let text = format!("{}\r\n中文😀\rthird\nlast", "x".repeat(CHUNK / 2 - 2));
            let raw = encode_unit_text(&text, name);
            let p16 = dir.join(format!("cached-idx-{}.txt", name));
            std::fs::write(&p16, &raw).unwrap();
            let a = build_index_encoded(&p16, name).unwrap();
            let mut c16 = ChunkCache::open(&p16).unwrap();
            let b = build_index_cached(&mut c16, name).unwrap();
            assert_eq!(b.total_lines, a.total_lines, "{}", name);
            assert_eq!(b.anchors, a.anchors, "{}", name);
            assert_eq!(b.unit, a.unit, "{}", name);
        }

        // 奇数尾字节：独立扫描 read_exact 于 EOF 断行、缓存扫描 chunks_exact 丢余量——均忽略
        let mut odd_raw: Vec<u8> = Vec::new();
        for u in "a\nb".encode_utf16() {
            odd_raw.extend_from_slice(&u.to_le_bytes());
        }
        odd_raw.push(0x00);
        let p16odd = dir.join("cached-idx-utf16-odd.txt");
        std::fs::write(&p16odd, &odd_raw).unwrap();
        let oa = build_index_encoded(&p16odd, "UTF-16LE").unwrap();
        let mut codd16 = ChunkCache::open(&p16odd).unwrap();
        let ob = build_index_cached(&mut codd16, "UTF-16LE").unwrap();
        assert_eq!(ob.total_lines, oa.total_lines);
        assert_eq!(ob.anchors, oa.anchors);

        // 奇数长度 UTF-8 内容 + 空文件边界
        let podd = dir.join("cached-idx-odd.txt");
        std::fs::write(&podd, b"a\nb\rc").unwrap();
        let sa = build_index(&podd).unwrap();
        let mut codd = ChunkCache::open(&podd).unwrap();
        let sb = build_index_cached(&mut codd, "UTF-8").unwrap();
        assert_eq!(sb.total_lines, sa.total_lines);
        assert_eq!(sb.anchors, sa.anchors);
        let pempty = dir.join("cached-idx-empty.txt");
        std::fs::write(&pempty, b"").unwrap();
        let mut cempty = ChunkCache::open(&pempty).unwrap();
        assert_eq!(
            build_index_cached(&mut cempty, "UTF-8")
                .unwrap()
                .total_lines,
            0
        );
    }
    #[test]
    fn utf16_line_windows_and_cross_chunk_crlf() {
        for name in ["UTF-16LE", "UTF-16BE"] {
            let text = format!("{}\r\n中文😀\rthird\nlast", "x".repeat(CHUNK / 2 - 2));
            let raw = crate::encoding::encode_preserving_bom(
                &text,
                name,
                if name == "UTF-16LE" {
                    &[0xff, 0xfe]
                } else {
                    &[0xfe, 0xff]
                },
            )
            .unwrap();
            let p =
                std::env::temp_dir().join(format!("ZiEdit-lines-{}-{}", name, std::process::id()));
            std::fs::write(&p, &raw).unwrap();
            let index = build_index_encoded(&p, name).unwrap();
            assert_eq!(index.total_lines, 4);
            let mut cache = ChunkCache::open(&p).unwrap();
            for (line, expected) in [(1, "中文😀"), (2, "third"), (3, "last")] {
                let off = jump_to_line(&mut cache, &index, line).unwrap();
                let bytes = cache.read_lines_encoded(off, 1, index.unit).unwrap();
                let (decoded, replaced) = crate::encoding::decode(&bytes, name);
                assert!(!replaced);
                assert_eq!(decoded.split(['\r', '\n']).next().unwrap(), expected);
            }
            std::fs::remove_file(p).unwrap();
        }
    }

    /// 供索引一致性用例手工编码定宽码元文本（不带 BOM，偏移从文件开头起算）
    fn encode_unit_text(text: &str, name: &str) -> Vec<u8> {
        let (le, width) = match CodeUnit::from_encoding_name(name) {
            CodeUnit::Utf16(le) => (le, 2usize),
            CodeUnit::Utf32(le) => (le, 4usize),
            CodeUnit::Byte => unreachable!("定宽码元用例只喂 UTF-16/UTF-32"),
        };
        let mut out = Vec::new();
        for ch in text.chars() {
            let raw = ch as u32;
            for i in 0..width {
                let shift = if le { i * 8 } else { (width - 1 - i) * 8 };
                out.push(((raw >> shift) & 0xff) as u8);
            }
        }
        out
    }

    /// UTF-32 回归锁（引擎层）：UTF-32 行索引按 4 字节码元推进，跳转与窗口读取落在真实行首，
    /// 跨块 CRLF 与奇数尾字节语义同 UTF-16。
    #[test]
    fn utf32_index_jump_and_windows() {
        let dir = std::env::temp_dir().join("ZiEdit-fe-utf32");
        std::fs::create_dir_all(&dir).unwrap();
        for name in ["UTF-32LE", "UTF-32BE"] {
            let text = format!("{}\r\n中文😀\rthird\nlast", "x".repeat(CHUNK / 4 - 2));
            let p = dir.join(format!("idx-{}.txt", name));
            std::fs::write(&p, encode_unit_text(&text, name)).unwrap();
            let index = build_index_encoded(&p, name).unwrap();
            assert_eq!(index.total_lines, 4, "{}", name);
            let mut cache = ChunkCache::open(&p).unwrap();
            for (line, expected) in [
                (0, &text[..CHUNK / 4 - 2]),
                (1, "中文😀"),
                (2, "third"),
                (3, "last"),
            ] {
                let off = jump_to_line(&mut cache, &index, line).unwrap();
                let bytes = cache.read_lines_encoded(off, 1, index.unit).unwrap();
                let (decoded, replaced) = crate::encoding::decode(&bytes, name);
                assert!(!replaced, "{}", name);
                assert_eq!(
                    decoded.split(['\r', '\n']).next().unwrap(),
                    expected,
                    "{}",
                    name
                );
            }
            // 奇数尾字节：残字节忽略（与 UTF-16 同语义）
            let mut raw = encode_unit_text("a\nb", name);
            raw.push(0x00);
            let podd = dir.join(format!("idx-odd-{}.txt", name));
            std::fs::write(&podd, &raw).unwrap();
            assert_eq!(build_index_encoded(&podd, name).unwrap().total_lines, 2);
            // 空 / 无行尾边界
            let pempty = dir.join(format!("idx-empty-{}.txt", name));
            std::fs::write(&pempty, b"").unwrap();
            let empty = build_index_encoded(&pempty, name).unwrap();
            assert_eq!(empty.total_lines, 0);
            let pnoeol = dir.join(format!("idx-noeol-{}.txt", name));
            std::fs::write(&pnoeol, encode_unit_text("tail-no-eol", name)).unwrap();
            assert_eq!(build_index_encoded(&pnoeol, name).unwrap().total_lines, 1);
        }
    }

    #[test]
    fn bounded_window_and_crlf_at_chunk_edge() {
        let p = std::env::temp_dir().join(format!("ZiEdit-window-budget-{}", std::process::id()));
        let mut bytes = vec![b'x'; CHUNK - 1];
        bytes.extend_from_slice(b"\r\nnext\n");
        std::fs::write(&p, &bytes).unwrap();
        let mut cache = ChunkCache::open(&p).unwrap();
        let index = build_index(&p).unwrap();
        let off = jump_to_line(&mut cache, &index, 1).unwrap();
        assert_eq!(off, CHUNK as u64 + 1);
        assert_eq!(cache.read_lines_from(off, 1).unwrap(), b"next\n");
        std::fs::write(&p, vec![b'x'; MAX_LINE_WINDOW_BYTES + CHUNK]).unwrap();
        let mut cache = ChunkCache::open(&p).unwrap();
        assert!(
            cache
                .read_lines_from(0, 1)
                .unwrap_err()
                .to_string()
                .contains("LINE_WINDOW_TOO_LARGE")
        );
        std::fs::remove_file(p).unwrap();
    }

    /// 跨文件搜索的流式切行：UTF-32 按 4 字节码元解码并先剥 BOM；一行可以跨 64KB 块，
    /// CRLF 也可以被块边界分开，结果与原文逐行一致；回调返回 false 即停，超限照旧报哨兵。
    #[test]
    fn visit_lines_decodes_utf32_across_chunks() {
        let dir = std::env::temp_dir().join("ZiEdit-fe-visit-utf32");
        std::fs::create_dir_all(&dir).unwrap();
        // 一块 = 16384 个码元：块 0 = BOM + 16382 个 a + \r，块 1 以 \n 开头——CRLF 被块边界分开；
        // 之后的长行跨过块 1 / 块 2 的边界
        let head = "a".repeat(CHUNK / 4 - 2);
        let long = "b".repeat(CHUNK / 4 + 16);
        let text = format!("{head}\r\nsecond\rthird\n{long}\n中文 ok");
        for (name, bom) in [
            ("UTF-32LE", [0xFFu8, 0xFE, 0x00, 0x00]),
            ("UTF-32BE", [0x00u8, 0x00, 0xFE, 0xFF]),
        ] {
            let mut raw = bom.to_vec();
            raw.extend(encode_unit_text(&text, name));
            let p = dir.join(format!("visit-{}.txt", name));
            std::fs::write(&p, &raw).unwrap();
            let mut got = Vec::new();
            visit_lines(&p, name, 100 * 1024 * 1024, |no, line| {
                got.push((no, line.to_string()));
                true
            })
            .unwrap();
            let expected = [head.as_str(), "second", "third", long.as_str(), "中文 ok"]
                .into_iter()
                .enumerate()
                .map(|(i, text)| (i as u64 + 1, text.to_string()))
                .collect::<Vec<_>>();
            assert_eq!(got, expected, "{name}");
            let mut seen = 0;
            visit_lines(&p, name, 100 * 1024 * 1024, |_, _| {
                seen += 1;
                seen < 2
            })
            .unwrap();
            assert_eq!(seen, 2, "{name}: 回调返回 false 即停");
            assert_eq!(
                visit_lines(&p, name, 8, |_, _| true).unwrap_err(),
                "size-limit"
            );
            std::fs::remove_file(&p).unwrap();
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// 短读把码元切在两批之间（UTF-16 的 1 字节、UTF-32 的 1–3 字节残尾）：任意位置分批、
    /// 甚至一次只喂 1 字节，行数与锚点都和一次喂完完全一致。
    #[test]
    fn wide_scan_survives_short_reads() {
        let text = "alpha\r\nbeta中\r\ngamma\n中文δ\nlast";
        for name in ["UTF-16LE", "UTF-16BE", "UTF-32LE", "UTF-32BE"] {
            let unit = CodeUnit::from_encoding_name(name);
            let bytes = encode_unit_text(text, name);
            let whole = {
                let mut scan = WideScan::new(unit);
                scan.feed(&bytes);
                scan.finish(bytes.len() as u64)
            };
            let expected = (whole.total_lines, whole.anchors);
            assert_eq!(expected.0, 5, "{name}");
            for split in 1..bytes.len() {
                let mut scan = WideScan::new(unit);
                scan.feed(&bytes[..split]);
                scan.feed(&bytes[split..]);
                let got = scan.finish(bytes.len() as u64);
                assert_eq!(
                    (got.total_lines, got.anchors),
                    expected,
                    "{name} 在第 {split} 字节处分批"
                );
            }
            let mut bytewise = WideScan::new(unit);
            for byte in &bytes {
                bytewise.feed(std::slice::from_ref(byte));
            }
            let got = bytewise.finish(bytes.len() as u64);
            assert_eq!(
                (got.total_lines, got.anchors),
                expected,
                "{name} 逐字节喂入"
            );
        }
    }

    /// UTF-32 残尾的行数口径一致：完整 LF 之后只剩 1–3 字节残尾时，
    /// 索引（含逐字节分批喂入）与逐块解码切行都不再把它多报成一行；
    /// 样本跨过 4KiB 锚点步长，第二个锚点也被真实覆盖。
    #[test]
    fn utf32_residual_tail_agrees_between_index_and_visit_lines() {
        let dir = std::env::temp_dir().join("ZiEdit-fe-utf32-residual");
        std::fs::create_dir_all(&dir).unwrap();
        // 2000+2000 码元 + 两个 LF：样本 > 4KiB，锚点步长被跨过
        let text = format!("{}\n{}\n", "x".repeat(2000), "y".repeat(2000));
        for name in ["UTF-32LE", "UTF-32BE"] {
            let units = encode_unit_text(&text, name);
            for residual in 1u8..=3 {
                let mut raw = units.clone();
                raw.extend(std::iter::repeat_n(residual, residual as usize));
                let p = dir.join(format!("res-{}-{}.txt", name, residual));
                std::fs::write(&p, &raw).unwrap();

                // 文件级索引：残尾不构成新行
                let index = build_index_encoded(&p, name).unwrap();
                assert_eq!(
                    index.total_lines, 2,
                    "{name} 残尾 {residual} 字节：索引行数"
                );

                // 逐块解码切行：同一口径
                let mut counted = 0u64;
                visit_lines(&p, name, 100 * 1024 * 1024, |no, _| {
                    counted = no;
                    true
                })
                .unwrap();
                assert_eq!(
                    counted, 2,
                    "{name} 残尾 {residual} 字节：切行行数与索引一致"
                );

                // 逐字节分批喂入的索引扫描：与一次喂完一致
                let unit = CodeUnit::from_encoding_name(name);
                let (whole_lines, whole_anchors) = {
                    let mut scan = WideScan::new(unit);
                    scan.feed(&raw);
                    let whole = scan.finish(raw.len() as u64);
                    (whole.total_lines, whole.anchors)
                };
                assert_eq!(whole_lines, 2, "{name} 一次喂完");
                let mut bytewise = WideScan::new(unit);
                for byte in &raw {
                    bytewise.feed(std::slice::from_ref(byte));
                }
                let got = bytewise.finish(raw.len() as u64);
                assert_eq!(got.total_lines, whole_lines, "{name} 逐字节喂入行数一致");
                assert_eq!(
                    got.anchors, whole_anchors,
                    "{name} 残尾 {residual} 字节逐字节喂入"
                );
                // 覆盖第二个锚点：> 4KiB 样本在步长处有真实行首锚点，且落在码元边界
                assert!(
                    whole_anchors.iter().any(|a| a.offset >= ANCHOR_STRIDE),
                    "{name}: 样本须跨过锚点步长"
                );
                assert!(
                    whole_anchors.iter().all(|a| a.offset % unit.width() == 0),
                    "{name}: 锚点须落在码元边界"
                );
                std::fs::remove_file(&p).unwrap();
            }
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn text_jobs_extract_split_merge_preserve_bytes_and_boundaries() {
        use std::sync::{Mutex, atomic::AtomicBool};
        use text_jobs::{
            ExtractMode, ExtractSpec, JobState, MergePart, MergeSpec, SplitMode, SplitSpec,
            TextJobRegistry, TextJobSpec, execute_job,
        };

        let dir = std::env::temp_dir().join(format!(
            "ziedit-text-jobs-{}-{}",
            std::process::id(),
            protection::new_id().unwrap()
        ));
        std::fs::create_dir_all(&dir).unwrap();

        // 1) 提取：第 10、12 行含 MATCH，前后各 2 行仅输出 8–14，且保留 CRLF / 无尾换行 / BOM。
        let log_path = dir.join("sample.log");
        let mut raw_log = Vec::new();
        raw_log.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
        for i in 1..=20 {
            let tag = if i == 10 || i == 12 { "MATCH" } else { "info" };
            let eol = if i == 20 { "" } else { "\r\n" };
            raw_log.extend_from_slice(format!("{i:02} 中文 {tag}{eol}").as_bytes());
        }
        std::fs::write(&log_path, &raw_log).unwrap();

        let extract_out = dir.join("extracted.log");
        let reg = TextJobRegistry::default();
        let (cancel, snap) = reg.register("job1".into(), "extract", 0).unwrap();
        execute_job(
            TextJobSpec::Extract(ExtractSpec {
                source_path: log_path.to_str().unwrap().into(),
                output_path: extract_out.to_str().unwrap().into(),
                encoding: Some("UTF-8".into()),
                start_line: Some(1),
                end_line: Some(20),
                mode: ExtractMode::Include,
                pattern: "MATCH".into(),
                regex: false,
                case_sensitive: true,
                whole_word: false,
                before: 2,
                after: 2,
                overwrite: false,
            }),
            &cancel,
            &snap,
        );
        let done = reg.snapshot("job1", true).unwrap();
        assert_eq!(done.state, JobState::Completed, "err={:?}", done.error);
        let extracted = std::fs::read(&extract_out).unwrap();
        let expected_extract: Vec<u8> = std::iter::once([0xEF, 0xBB, 0xBF].as_slice())
            .chain((8..=14).map(|i| {
                let tag = if i == 10 || i == 12 { "MATCH" } else { "info" };
                Box::leak(format!("{i:02} 中文 {tag}\r\n").into_boxed_str()).as_bytes()
            }))
            .flatten()
            .copied()
            .collect();
        assert_eq!(extracted, expected_extract);

        // 2) 排除 + 正则 + 跨块 CRLF（第 0 块末尾为 \r，第 1 块开头为 \n）。
        let boundary_path = dir.join("boundary.log");
        let mut boundary = vec![b'a'; CHUNK - 1];
        boundary.push(b'\r');
        boundary.extend_from_slice(b"\nsecond\r\nthird");
        std::fs::write(&boundary_path, &boundary).unwrap();
        let mut cache = ChunkCache::open(&boundary_path).unwrap();
        let mut ranges = Vec::new();
        line_ranges::scan_line_ranges(&mut cache, "UTF-8", |_, r| {
            ranges.push(r);
            Ok(true)
        })
        .unwrap();
        assert_eq!(ranges.len(), 3);
        assert_eq!(ranges[0].eol_bytes, 2);
        assert_eq!(ranges[2].eol_bytes, 0);

        let exclude_out = dir.join("excluded.log");
        let (c2, s2) = reg.register("job2".into(), "extract", 0).unwrap();
        execute_job(
            TextJobSpec::Extract(ExtractSpec {
                source_path: log_path.to_str().unwrap().into(),
                output_path: exclude_out.to_str().unwrap().into(),
                encoding: Some("UTF-8".into()),
                start_line: Some(9),
                end_line: Some(13),
                mode: ExtractMode::Exclude,
                pattern: "MATCH".into(),
                regex: true,
                case_sensitive: true,
                whole_word: false,
                before: 0,
                after: 0,
                overwrite: false,
            }),
            &c2,
            &s2,
        );
        let excluded = String::from_utf8(std::fs::read(&exclude_out).unwrap()).unwrap();
        assert!(excluded.contains("09 ") && excluded.contains("11 ") && excluded.contains("13 "));
        assert!(!excluded.contains("MATCH"));

        // 3) 按行数与按字节拆分 → 原序合并均与原件逐字节相同。
        for (tag, mode, limit) in [
            ("lines", SplitMode::Lines, 6u64),
            ("bytes", SplitMode::Bytes, 60u64),
        ] {
            let split_dir = dir.join(format!("split-{tag}"));
            let (cs, ss) = reg.register(format!("split-{tag}"), "split", 0).unwrap();
            execute_job(
                TextJobSpec::Split(SplitSpec {
                    source_path: log_path.to_str().unwrap().into(),
                    output_dir: split_dir.to_str().unwrap().into(),
                    prefix: Some("log".into()),
                    encoding: Some("UTF-8".into()),
                    mode,
                    limit,
                    allow_oversized_single_line: false,
                    overwrite: false,
                }),
                &cs,
                &ss,
            );
            let sdone = reg.snapshot(&format!("split-{tag}"), true).unwrap();
            assert_eq!(sdone.state, JobState::Completed, "{tag}: {:?}", sdone.error);
            assert!(sdone.outputs.len() >= 2);
            let merged_path = dir.join(format!("merged-{tag}.log"));
            let (cm, sm) = reg.register(format!("merge-{tag}"), "merge", 0).unwrap();
            execute_job(
                TextJobSpec::Merge(MergeSpec {
                    parts: sdone
                        .outputs
                        .iter()
                        .map(|o| MergePart {
                            path: o.path.clone(),
                            expected_sha256: Some(o.sha256.clone()),
                            expected_encoding: Some("UTF-8".into()),
                            bom_hex: None,
                        })
                        .collect(),
                    output_path: merged_path.to_str().unwrap().into(),
                    expected_group_id: None,
                    expected_encoding: Some("UTF-8".into()),
                    overwrite: false,
                }),
                &cm,
                &sm,
            );
            let mdone = reg.snapshot(&format!("merge-{tag}"), true).unwrap();
            assert_eq!(mdone.state, JobState::Completed, "{tag}: {:?}", mdone.error);
            assert_eq!(std::fs::read(&merged_path).unwrap(), raw_log);
        }

        // 4) 超长单行字节拆分拒绝、重复分片与覆盖原件拒绝、取消回执。
        let over_dir = dir.join("split-over");
        let (co, so) = reg.register("over".into(), "split", 0).unwrap();
        execute_job(
            TextJobSpec::Split(SplitSpec {
                source_path: log_path.to_str().unwrap().into(),
                output_dir: over_dir.to_str().unwrap().into(),
                prefix: None,
                encoding: Some("UTF-8".into()),
                mode: SplitMode::Bytes,
                limit: 5,
                allow_oversized_single_line: false,
                overwrite: false,
            }),
            &co,
            &so,
        );
        let odone = reg.snapshot("over", true).unwrap();
        assert_eq!(odone.state, JobState::Failed);
        assert!(
            odone
                .error
                .as_deref()
                .unwrap_or("")
                .contains("LINE_EXCEEDS_SPLIT_LIMIT:1:")
        );

        let dup_out = dir.join("dup.log");
        let (cd, sd) = reg.register("dup".into(), "merge", 0).unwrap();
        execute_job(
            TextJobSpec::Merge(MergeSpec {
                parts: vec![
                    MergePart {
                        path: log_path.to_str().unwrap().into(),
                        expected_sha256: None,
                        expected_encoding: None,
                        bom_hex: None,
                    },
                    MergePart {
                        path: log_path.to_str().unwrap().into(),
                        expected_sha256: None,
                        expected_encoding: None,
                        bom_hex: None,
                    },
                ],
                output_path: dup_out.to_str().unwrap().into(),
                expected_group_id: None,
                expected_encoding: None,
                overwrite: false,
            }),
            &cd,
            &sd,
        );
        assert!(
            reg.snapshot("dup", true)
                .unwrap()
                .error
                .unwrap_or_default()
                .contains("MERGE_DUPLICATE_PART")
        );

        let (cc, sc) = reg.register("cancel".into(), "extract", 0).unwrap();
        cc.store(true, std::sync::atomic::Ordering::Release);
        execute_job(
            TextJobSpec::Extract(ExtractSpec {
                source_path: log_path.to_str().unwrap().into(),
                output_path: dir.join("cancelled.log").to_str().unwrap().into(),
                encoding: None,
                start_line: None,
                end_line: None,
                mode: ExtractMode::Include,
                pattern: String::new(),
                regex: false,
                case_sensitive: false,
                whole_word: false,
                before: 0,
                after: 0,
                overwrite: false,
            }),
            &cc,
            &sc,
        );
        assert_eq!(
            reg.snapshot("cancel", true).unwrap().state,
            JobState::Cancelled
        );

        // 5) 拒绝覆盖原件。
        let (same_c, same_s) = reg.register("same".into(), "extract", 0).unwrap();
        execute_job(
            TextJobSpec::Extract(ExtractSpec {
                source_path: log_path.to_str().unwrap().into(),
                output_path: log_path.to_str().unwrap().into(),
                encoding: None,
                start_line: None,
                end_line: None,
                mode: ExtractMode::Include,
                pattern: String::new(),
                regex: false,
                case_sensitive: false,
                whole_word: false,
                before: 0,
                after: 0,
                overwrite: true,
            }),
            &same_c,
            &same_s,
        );
        assert_eq!(reg.snapshot("same", true).unwrap().state, JobState::Failed);

        // 6) UTF-16LE 带 BOM 宽编码切行与合并去重 BOM。
        let utf16_path = dir.join("wide.log");
        let mut wide = vec![0xFFu8, 0xFE];
        for ch in "甲1\r\n乙2\n丙3".encode_utf16() {
            wide.extend_from_slice(&ch.to_le_bytes());
        }
        std::fs::write(&utf16_path, &wide).unwrap();
        let wide_split = dir.join("wide-split");
        let (wc, ws) = (
            AtomicBool::new(false),
            Mutex::new(
                reg.register("w".into(), "split", 0)
                    .unwrap()
                    .1
                    .lock()
                    .unwrap()
                    .clone(),
            ),
        );
        execute_job(
            TextJobSpec::Split(SplitSpec {
                source_path: utf16_path.to_str().unwrap().into(),
                output_dir: wide_split.to_str().unwrap().into(),
                prefix: Some("wide".into()),
                encoding: Some("UTF-16LE".into()),
                mode: SplitMode::Lines,
                limit: 1,
                allow_oversized_single_line: false,
                overwrite: false,
            }),
            &wc,
            &ws,
        );
        let ws_snap = ws.lock().unwrap().clone();
        assert_eq!(ws_snap.state, JobState::Completed, "{:?}", ws_snap.error);
        assert_eq!(ws_snap.outputs.len(), 3);
        let wide_merged = dir.join("wide-merged.log");
        let (mc, ms) = reg.register("wm".into(), "merge", 0).unwrap();
        execute_job(
            TextJobSpec::Merge(MergeSpec {
                parts: ws_snap
                    .outputs
                    .iter()
                    .map(|o| MergePart {
                        path: o.path.clone(),
                        expected_sha256: Some(o.sha256.clone()),
                        expected_encoding: Some("UTF-16LE".into()),
                        bom_hex: None,
                    })
                    .collect(),
                output_path: wide_merged.to_str().unwrap().into(),
                expected_group_id: None,
                expected_encoding: Some("UTF-16LE".into()),
                overwrite: false,
            }),
            &mc,
            &ms,
        );
        assert_eq!(std::fs::read(&wide_merged).unwrap(), wide);

        std::fs::remove_dir_all(&dir).unwrap();
    }
}
