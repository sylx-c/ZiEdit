use super::*;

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

/// 行片段读取结果（[`PieceReader`]）
pub(super) enum Piece {
    /// `raw` 是一整行：以 `\n` / `\r\n` / lone `\r` 收尾，或是文件尾不带行界的末行
    Line,
    /// 文件尾，`raw` 为空
    Eof,
    /// 单行超过上限：`raw` 已清空，调用方按超限处理
    TooLong,
}

/// 行界判决（不解码，只做模式匹配）：`buf` 在下标 `i` 处是不是一个行界的开头，是则给出它的字节长度。
/// 字节路径：`\n`（1 字节）、`\r\n`（2 字节）、lone `\r`（1 字节）；UTF-16：偶数偏移上的换行码元（2 字节）、
/// 回车 + 换行两个码元（4 字节）、lone 回车码元（2 字节）。回车之后看不到后续字节（批尾）时区分不了
/// CRLF 与 lone `\r`：返回 [`Hit::Pending`]，由调用方留到下一批再判。落单的半个码元不是行界。
pub(super) enum Hit {
    No,
    Len(usize),
    Pending,
}

/// UTF-16 码元的数值（按端序）
fn utf16_unit(bytes: [u8; 2], big_endian: bool) -> u16 {
    if big_endian {
        u16::from_be_bytes(bytes)
    } else {
        u16::from_le_bytes(bytes)
    }
}

/// `buf`（首字节全局偏移 `g`）在下标 `i` 处的行界判决，见 [`Hit`]
pub(super) fn terminator_at(codec: LineCodec, buf: &[u8], i: usize, g: u64) -> Hit {
    match codec {
        LineCodec::Byte => match buf[i] {
            b'\n' => Hit::Len(1),
            b'\r' => match buf.get(i + 1) {
                Some(b'\n') => Hit::Len(2),
                Some(_) => Hit::Len(1),
                None => Hit::Pending,
            },
            _ => Hit::No,
        },
        LineCodec::Utf16 { big_endian } => {
            if !(g + i as u64).is_multiple_of(2) || buf.len() - i < 2 {
                return Hit::No;
            }
            match utf16_unit([buf[i], buf[i + 1]], big_endian) {
                0x0A => Hit::Len(2),
                0x0D => match buf.get(i + 3) {
                    // 回车后能看到完整码元（下标 i+3 存在）即可判定；差一个字节才是批尾悬垂
                    Some(_) if utf16_unit([buf[i + 2], buf[i + 3]], big_endian) == 0x0A => {
                        Hit::Len(4)
                    }
                    Some(_) => Hit::Len(2),
                    None => Hit::Pending,
                },
                _ => Hit::No,
            }
        }
    }
}

/// 已经取出、但属于下一片的内容
enum Preread {
    /// 回车之后多看的一个码元
    Unit([u8; 2]),
    /// 上一批尾部悬垂的半个码元（文件以它收尾时归末行）
    Half(u8),
}

/// 行片段读取器（[`LineScanner`] 的字节来源）：读到行界或文件尾；单行超过 `cap` 时不再把剩余字节
/// 放进 `raw`。行界 = `\n`、`\r\n` 或 lone `\r`。回车落在批尾时看不到它后面是不是 `\n`：读下一批的
/// 首字节（码元）再定——是 `\n` 并进行尾成 CRLF，不是则回车自成行界、后面的字节属于下一行。
/// 字节路径逐字节判行界；UTF-16 按 2 字节码元顺序推进（含 0x0A / 0x0D 字节的汉字不会被劈开），
/// 批尾悬垂的半码元留给下一批拼齐。
pub(super) struct PieceReader<R> {
    reader: R,
    codec: LineCodec,
    preread: Option<Preread>,
}

impl<R: BufRead> PieceReader<R> {
    pub(super) fn new(reader: R, codec: LineCodec) -> Self {
        Self {
            reader,
            codec,
            preread: None,
        }
    }

    /// 跨批补入行界字节的统一预算入口：与批内取内容同一 `cap` 口径，超限即清空并报超限。
    /// 返回 Some(Piece::TooLong) 表示超限。
    fn push_capped(raw: &mut Vec<u8>, cap: usize, bytes: &[u8]) -> Option<Piece> {
        if raw.len().saturating_add(bytes.len()) > cap {
            raw.clear();
            Some(Piece::TooLong)
        } else {
            raw.extend_from_slice(bytes);
            None
        }
    }

    pub(super) fn read_piece(&mut self, raw: &mut Vec<u8>, cap: usize) -> std::io::Result<Piece> {
        raw.clear();
        match self.codec {
            LineCodec::Byte => self.read_byte_piece(raw, cap),
            LineCodec::Utf16 { big_endian } => self.read_utf16_piece(raw, cap, big_endian),
        }
    }

    /// 字节路径：批内一次扫描定位 `\n` / `\r`
    fn read_byte_piece(&mut self, raw: &mut Vec<u8>, cap: usize) -> std::io::Result<Piece> {
        loop {
            let buf = self.reader.fill_buf()?;
            if buf.is_empty() {
                return Ok(if raw.is_empty() {
                    Piece::Eof
                } else {
                    Piece::Line
                });
            }
            let Some(i) = buf.iter().position(|&b| b == b'\n' || b == b'\r') else {
                let n = buf.len();
                if raw.len().saturating_add(n) > cap {
                    raw.clear();
                    return Ok(Piece::TooLong);
                }
                raw.extend_from_slice(buf);
                self.reader.consume(n);
                continue;
            };
            let crlf = buf[i] == b'\r' && buf.get(i + 1) == Some(&b'\n');
            let n = i + 1 + usize::from(crlf);
            if raw.len().saturating_add(n) > cap {
                raw.clear();
                return Ok(Piece::TooLong);
            }
            // 批尾的回车看不到后一个字节：下一批首字节是 `\n` 才并进行尾
            let cr_at_end = buf[i] == b'\r' && i + 1 == buf.len();
            raw.extend_from_slice(&buf[..n]);
            self.reader.consume(n);
            if cr_at_end && self.reader.fill_buf()?.first() == Some(&b'\n') {
                if let Some(too_long) = Self::push_capped(raw, cap, b"\n") {
                    return Ok(too_long);
                }
                self.reader.consume(1);
            }
            return Ok(Piece::Line);
        }
    }

    /// UTF-16：取出下一个码元。批尾落单的字节记为半个码元，等下一批拼齐；文件尾仍只有它则交出残字节；
    /// 什么都没有返回 `None`。
    fn pull_unit(&mut self) -> std::io::Result<Option<Preread>> {
        loop {
            let buf = self.reader.fill_buf()?;
            match self.preread.take() {
                None if buf.is_empty() => return Ok(None),
                None if buf.len() >= 2 => {
                    let unit = [buf[0], buf[1]];
                    self.reader.consume(2);
                    return Ok(Some(Preread::Unit(unit)));
                }
                None => {
                    self.preread = Some(Preread::Half(buf[0]));
                    self.reader.consume(1);
                }
                Some(Preread::Half(half)) if buf.is_empty() => {
                    return Ok(Some(Preread::Half(half)));
                }
                Some(Preread::Half(half)) => {
                    let next = buf[0];
                    self.reader.consume(1);
                    return Ok(Some(Preread::Unit([half, next])));
                }
                Some(unit @ Preread::Unit(_)) => return Ok(Some(unit)),
            }
        }
    }

    /// 回车码元已收进 `raw`、它的后续不在当前批内：跨批再看一个码元——是换行就并进 `raw` 成 CRLF；
    /// 否则回车自成行界，多看的内容留给下一行
    fn settle_cr(
        &mut self,
        raw: &mut Vec<u8>,
        cap: usize,
        big_endian: bool,
    ) -> std::io::Result<Piece> {
        match self.pull_unit()? {
            Some(Preread::Unit(next)) if utf16_unit(next, big_endian) == 0x0A => {
                if let Some(too_long) = Self::push_capped(raw, cap, &next) {
                    return Ok(too_long);
                }
            }
            other => self.preread = other,
        }
        Ok(Piece::Line)
    }

    /// UTF-16 路径：批内按码元扫切片；回车之后批内看不到下一个码元、批尾悬垂半个码元时跨批拼齐
    fn read_utf16_piece(
        &mut self,
        raw: &mut Vec<u8>,
        cap: usize,
        big_endian: bool,
    ) -> std::io::Result<Piece> {
        macro_rules! take {
            ($bytes:expr) => {{
                let bytes: &[u8] = $bytes;
                if raw.len().saturating_add(bytes.len()) > cap {
                    raw.clear();
                    return Ok(Piece::TooLong);
                }
                raw.extend_from_slice(bytes);
            }};
        }
        loop {
            // 上一片留下的内容先行：回车之后多看的码元，或悬垂半个码元与本批首字节拼成的码元
            if let Some(lead) = self.preread.take() {
                let unit = match lead {
                    Preread::Half(half) => {
                        let buf = self.reader.fill_buf()?;
                        if buf.is_empty() {
                            // 文件以半个码元收尾：残字节归末行
                            take!(&[half]);
                            return Ok(Piece::Line);
                        }
                        let next = buf[0];
                        self.reader.consume(1);
                        [half, next]
                    }
                    Preread::Unit(unit) => unit,
                };
                match utf16_unit(unit, big_endian) {
                    0x0A => {
                        take!(&unit);
                        return Ok(Piece::Line);
                    }
                    0x0D => {
                        take!(&unit);
                        return self.settle_cr(raw, cap, big_endian);
                    }
                    _ => take!(&unit),
                }
            }
            let buf = self.reader.fill_buf()?;
            if buf.is_empty() {
                return Ok(if raw.is_empty() {
                    Piece::Eof
                } else {
                    Piece::Line
                });
            }
            let mut i = 0usize;
            while i + 2 <= buf.len() {
                match utf16_unit([buf[i], buf[i + 1]], big_endian) {
                    0x0A => {
                        take!(&buf[..i + 2]);
                        self.reader.consume(i + 2);
                        return Ok(Piece::Line);
                    }
                    0x0D => {
                        // 回车之后：批内看得见下一个码元就当场定 CRLF / lone CR，看不见的跨批再看
                        if i + 4 <= buf.len() {
                            let crlf = utf16_unit([buf[i + 2], buf[i + 3]], big_endian) == 0x0A;
                            let end = if crlf { i + 4 } else { i + 2 };
                            take!(&buf[..end]);
                            self.reader.consume(end);
                            return Ok(Piece::Line);
                        }
                        take!(&buf[..i + 2]);
                        self.reader.consume(i + 2);
                        return self.settle_cr(raw, cap, big_endian);
                    }
                    _ => i += 2,
                }
            }
            // 这一批没有行界：整批归当前行，批尾落单的字节留给下一批
            take!(&buf[..i]);
            let dangling = (i < buf.len()).then(|| buf[i]);
            self.reader.consume(i + usize::from(dangling.is_some()));
            if let Some(half) = dangling {
                self.preread = Some(Preread::Half(half));
            }
        }
    }

    /// `raw` 是否以行界收尾（不以行界收尾的只可能是文件尾的末行，或落单的半个码元）
    fn terminated(&self, raw: &[u8]) -> bool {
        match self.codec {
            LineCodec::Byte => matches!(raw.last(), Some(b'\n' | b'\r')),
            LineCodec::Utf16 { big_endian } => {
                raw.len() >= 2
                    && matches!(
                        utf16_unit([raw[raw.len() - 2], raw[raw.len() - 1]], big_endian),
                        0x0A | 0x0D
                    )
            }
        }
    }
}

/// 去除行尾换行（\r\n / \n / \r）
fn trim_newline(mut s: &str) -> &str {
    s = s.strip_suffix('\n').unwrap_or(s);
    s = s.strip_suffix('\r').unwrap_or(s);
    s
}

// ---- 编码感知行界（compare 口径的唯一行界判决）----

/// 行界判定方式。行界 = `\n`、`\r\n`（只算一个）或 lone `\r`（旧式单回车行尾，与通用文本查看同口径）。
/// 字节路径：UTF-8 与全部面向字节的编码（GBK / GB18030 / Shift_JIS / Big5 / EUC-KR / Latin-1 …）
/// 的续字节不可能是 0x0A/0x0D，换行与回车只以单字节出现，原始字节扫描与逐行解码都不必改动。
/// UTF-16：换行是码元 U+000A（LE `0A 00` / BE `00 0A`），回车是码元 U+000D；「上」U+4E0A、
/// 「不」U+4E0D 等常用字的码元含 0x0A/0x0D 字节，按字节切会把字符劈开、行数虚增、逐行解码错位，
/// 必须按码元（偶数偏移）判行界。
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

/// 行扫描器（hash_lines / DecodedLines 共用）：逐行交出解码文本与原始行字节。
/// 字节来源是 [`PieceReader`]——每一片恰是一整行（含行尾 `\n` / `\r\n` / lone `\r`，或文件尾不带
/// 行界的末行），UTF-16 行按码元切，原始行是码元对齐的精确行字节（首行含 BOM）。解码器跨行持久，
/// 只有文件尾不带行界的末行按 `last=true` 冲刷残缺序列。
pub struct LineScanner<R> {
    reader: PieceReader<R>,
    decoder: encoding_rs::Decoder,
    raw: Vec<u8>,
    decoded: String,
    no: u64,
    finished: bool,
}

impl<R: BufRead> LineScanner<R> {
    /// 从文件头起扫（去首 BOM，行号从 1 起）
    pub fn new(reader: R, enc_name: &str) -> Self {
        let enc =
            encoding_rs::Encoding::for_label(enc_name.as_bytes()).unwrap_or(encoding_rs::UTF_8);
        Self {
            reader: PieceReader::new(reader, line_codec_of(enc_name)),
            decoder: enc.new_decoder_with_bom_removal(),
            raw: Vec::with_capacity(512),
            decoded: String::with_capacity(1024),
            no: 0,
            finished: false,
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

    /// 推进到下一个完整行（含文件尾无换行的末行）；`None` = 结束。
    pub fn next_line(&mut self) -> Result<Option<LineRef<'_>>, SearchError> {
        if self.finished {
            return Ok(None);
        }
        match self
            .reader
            .read_piece(&mut self.raw, MAX_COMPARE_LINE_BYTES)?
        {
            Piece::TooLong => {
                self.finished = true;
                Err(SearchError::LineLimit)
            }
            Piece::Eof => {
                self.finished = true;
                Ok(None)
            }
            Piece::Line => {
                // 不以行界收尾的是文件尾末行：按 last 解码冲刷残缺序列
                self.decode_piece(!self.reader.terminated(&self.raw));
                self.no += 1;
                Ok(Some(LineRef {
                    no: self.no,
                    text: trim_newline(&self.decoded),
                    raw: &self.raw,
                }))
            }
        }
    }
}
