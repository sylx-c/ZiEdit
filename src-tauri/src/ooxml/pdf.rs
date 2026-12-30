//! Minimal offline PDF text-object reader; deliberately not a layout/font engine.
use super::{PackageReader, Result, TEXT_LIMIT, WINDOW_BYTES, docx::Document};
use flate2::read::ZlibDecoder;
use std::io::{BufRead, BufReader, Cursor, Read};

/// 单个流的原始压缩字节上限：超过即在读入之前拒绝
const MAX_COMPRESSED_STREAM: usize = 20 * 1024 * 1024;

fn byte(r: &mut impl Read) -> Result<Option<u8>> {
    let mut b = [0];
    r.read(&mut b)
        .map(|n| (n != 0).then_some(b[0]))
        .map_err(|e| e.to_string())
}
fn peek(r: &mut impl BufRead) -> Result<Option<u8>> {
    Ok(r.fill_buf().map_err(|e| e.to_string())?.first().copied())
}
fn delimiter(b: u8) -> bool {
    b.is_ascii_whitespace() || b"()<>[]{}/%".contains(&b)
}
enum Token {
    Word(Vec<u8>),
    Text(Vec<u8>),
}
fn token(r: &mut impl BufRead) -> Result<Option<Token>> {
    let first = loop {
        let Some(b) = byte(r)? else { return Ok(None) };
        if b == b'%' {
            while let Some(c) = byte(r)? {
                if c == b'\n' || c == b'\r' {
                    break;
                }
            }
        } else if !b.is_ascii_whitespace() {
            break b;
        }
    };
    let mut out = Vec::new();
    if first == b'(' {
        let mut depth = 1;
        while depth > 0 {
            let b = byte(r)?.ok_or("PDF_UNTERMINATED_STRING")?;
            match b {
                b'\\' => {
                    let c = byte(r)?.ok_or("PDF_UNTERMINATED_ESCAPE")?;
                    match c {
                        b'n' => out.push(b'\n'),
                        b'r' => out.push(b'\r'),
                        b't' => out.push(b'\t'),
                        b'b' => out.push(8),
                        b'f' => out.push(12),
                        b'\n' => {}
                        b'\r' => {
                            if peek(r)? == Some(b'\n') {
                                byte(r)?;
                            }
                        }
                        b'0'..=b'7' => {
                            let mut n = u16::from(c - b'0');
                            for _ in 0..2 {
                                if let Some(d @ b'0'..=b'7') = peek(r)? {
                                    byte(r)?;
                                    n = n * 8 + u16::from(d - b'0');
                                } else {
                                    break;
                                }
                            }
                            out.push(n as u8);
                        }
                        _ => out.push(c),
                    }
                }
                b'(' => {
                    depth += 1;
                    out.push(b);
                }
                b')' => {
                    depth -= 1;
                    if depth > 0 {
                        out.push(b);
                    }
                }
                _ => out.push(b),
            }
            if out.len() > WINDOW_BYTES || depth > 128 {
                return Err("PDF_TOKEN_LIMIT".into());
            }
        }
        return Ok(Some(Token::Text(out)));
    }
    if first == b'<' && peek(r)? != Some(b'<') {
        let mut high = None;
        loop {
            let b = byte(r)?.ok_or("PDF_UNTERMINATED_HEX")?;
            if b == b'>' {
                break;
            }
            if b.is_ascii_whitespace() {
                continue;
            }
            let n = (b as char).to_digit(16).ok_or("PDF_INVALID_HEX")? as u8;
            if let Some(h) = high.take() {
                out.push(h * 16 + n);
            } else {
                high = Some(n);
            }
            if out.len() > WINDOW_BYTES {
                return Err("PDF_TOKEN_LIMIT".into());
            }
        }
        if let Some(h) = high {
            out.push(h * 16);
        }
        return Ok(Some(Token::Text(out)));
    }
    out.push(first);
    // Names must retain '/', so /BT and literal strings cannot act as operators.
    if !delimiter(first) || first == b'/' {
        while let Some(b) = peek(r)? {
            if delimiter(b) {
                break;
            }
            out.push(byte(r)?.ok_or("PDF_TRUNCATED")?);
            if out.len() > WINDOW_BYTES {
                return Err("PDF_TOKEN_LIMIT".into());
            }
        }
    } else if matches!(first, b'<' | b'>') && peek(r)? == Some(first) {
        out.push(byte(r)?.ok_or("PDF_TRUNCATED")?);
    }
    Ok(Some(Token::Word(out)))
}
fn decode(bytes: &[u8]) -> Result<String> {
    if bytes.starts_with(&[0xfe, 0xff]) {
        if !bytes.len().is_multiple_of(2) {
            return Err("PDF_INVALID_UTF16".into());
        }
        String::from_utf16(
            &bytes[2..]
                .as_chunks::<2>()
                .0
                .iter()
                .map(|b| u16::from_be_bytes([b[0], b[1]]))
                .collect::<Vec<_>>(),
        )
        .map_err(|e| e.to_string())
    } else {
        // Basic one-byte text only; no guessed custom font encodings.
        Ok(bytes.iter().map(|&b| char::from(b)).collect())
    }
}

/// 一个内容流的抽取状态：文本对象开关、待显示的字符串与累计正文。
/// 未压缩的流直接从文件读记号，解压后的流从内存读记号，共用同一套算子处理
#[derive(Default)]
struct Content {
    text: bool,
    pending: String,
    output: String,
}
impl Content {
    /// 显示用字符串（`(...)` 或 `<...>`）：只在文本对象里累积，直到显示算子把它写进正文
    fn push_text(&mut self, bytes: &[u8]) -> Result<()> {
        if self.text {
            self.pending.push_str(&decode(bytes)?);
        }
        Ok(())
    }
    /// 内容流里的一个词元
    fn operator(&mut self, w: &[u8]) {
        match w {
            b"BT" => {
                self.text = true;
                self.pending.clear();
            }
            b"ET" if self.text => {
                self.text = false;
                self.pending.clear();
                if !self.output.ends_with('\n') {
                    self.output.push('\n');
                }
            }
            b"Tj" | b"TJ" if self.text => {
                self.output.push_str(&self.pending);
                self.pending.clear();
            }
            // 引用形式的文本显示算子：' = 换行后显示，" = 设字/词间距后显示（间距值不参与文本）
            b"'" if self.text => {
                if !self.output.is_empty() && !self.output.ends_with('\n') {
                    self.output.push('\n');
                }
                self.output.push_str(&self.pending);
                self.pending.clear();
            }
            b"\"" if self.text => {
                self.output.push_str(&self.pending);
                self.pending.clear();
            }
            b"Td" | b"TD" | b"T*" if self.text => {
                self.pending.clear();
                if !self.output.ends_with('\n') {
                    self.output.push('\n');
                }
            }
            b"[" | b"]" => {}
            // 文本对象里的其它非数值词元（字体名、图形状态算子）不是待显示的文本
            _ if self.text
                && std::str::from_utf8(w)
                    .ok()
                    .and_then(|s| s.parse::<f64>().ok())
                    .is_none() =>
            {
                self.pending.clear();
            }
            _ => {}
        }
    }
    /// 正文与待显示文本的合计不超过文本上限
    fn check_limit(&self) -> Result<()> {
        if self.output.len() + self.pending.len() > TEXT_LIMIT {
            return Err("PDF_TEXT_LIMIT:10MiB".into());
        }
        Ok(())
    }
    /// 解压后的内容流从头到尾的记号；文本对象必须在流内闭合
    fn read_deflated(&mut self, plain: &[u8]) -> Result<()> {
        let mut r = Cursor::new(plain);
        while let Some(t) = token(&mut r)? {
            match t {
                Token::Text(b) => self.push_text(&b)?,
                Token::Word(w) => self.operator(&w),
            }
            self.check_limit()?;
        }
        if self.text {
            return Err("PDF_UNTERMINATED_TEXT".into());
        }
        Ok(())
    }
}

/// 流的类型裁决
#[derive(PartialEq)]
enum StreamKind {
    /// 不含正文的流（图片、交叉引用表、对象流、字体程序、色彩描述文件等）：跳过字节，不解析
    Opaque,
    /// 没有过滤器（或只有恒等过滤器）：字节本身就是内容流
    Plain,
    /// 标准压缩（zlib）的内容流
    Deflated,
    /// 其它过滤器或过滤器链：解不开，如实拒绝
    Unsupported,
}

/// 字典某一层级里的条目值：键与紧随其后的值记号
fn entry<'a>(dictionary: &'a [(usize, Vec<u8>)], depth: usize, key: &[u8]) -> Option<&'a [u8]> {
    dictionary.windows(2).find_map(|p| {
        (p[0].0 == depth && p[1].0 == depth && p[0].1 == key).then_some(p[1].1.as_slice())
    })
}
fn stream_kind(dictionary: &[(usize, Vec<u8>)]) -> StreamKind {
    let opaque_types: [&[u8]; 5] = [
        b"/XRef",
        b"/ObjStm",
        b"/Metadata",
        b"/FontDescriptor",
        b"/EmbeddedFile",
    ];
    // 表单对象（/Subtype /Form）里是内容流，其余带子类型的流都不是正文
    let body_less_subtype = entry(dictionary, 1, b"/Subtype").is_some_and(|s| s != b"/Form");
    let font_program = [b"/Length1" as &[u8], b"/Length2", b"/Length3", b"/N"]
        .iter()
        .any(|key| entry(dictionary, 1, key).is_some());
    if body_less_subtype
        || font_program
        || opaque_types.contains(&entry(dictionary, 1, b"/Type").unwrap_or(b""))
    {
        return StreamKind::Opaque;
    }
    let Some(mut i) = dictionary
        .iter()
        .position(|(depth, w)| *depth == 1 && w == b"/Filter")
    else {
        return StreamKind::Plain;
    };
    i += 1;
    let at = |k: usize| {
        dictionary
            .get(k)
            .filter(|(d, _)| *d == 1)
            .map(|(_, w)| w.as_slice())
    };
    // 过滤器可以写成单个名字，也可以写成单元素数组
    if at(i) == Some(b"[") {
        if at(i + 2) == Some(b"]") {
            i += 1;
        } else {
            return StreamKind::Unsupported;
        }
    }
    match at(i) {
        Some(b"/FlateDecode") | Some(b"/Fl") => StreamKind::Deflated,
        Some(b"/Identity") | Some(b"null") | None => StreamKind::Plain,
        _ => StreamKind::Unsupported,
    }
}
/// `/DecodeParms` 的裁决结果：无参数按预测器 1 处理；直接给出的参数解析出预测器；
/// 间接引用（`12 0 R`）等无法就地解析的值必须显式拒绝——装作没有参数会把预测流解出错误正文
#[derive(Debug, PartialEq, Eq)]
enum DecodeParms {
    Default,
    Predictor(usize),
    Unresolved,
}

/// 从 `/DecodeParms` 之后的词元里解析预测器。词元表里 `<<` / `>>` 不入表，
/// 因此嵌套字典的成员层级更深：只在紧跟其后的更深层级词元里找 `/Predictor`，
/// 碰回本层级即参数字典结束（数组形式 `[ << … >> ]` 同理）
fn parse_predictor(tokens: &[(usize, Vec<u8>)]) -> DecodeParms {
    let mut i = 0;
    while i < tokens.len() {
        if tokens[i].1 == b"/Predictor" {
            return match tokens.get(i + 1) {
                Some((depth, value)) if *depth == tokens[i].0 => std::str::from_utf8(value)
                    .ok()
                    .and_then(|s| s.parse().ok())
                    .map(DecodeParms::Predictor)
                    .unwrap_or(DecodeParms::Unresolved),
                _ => DecodeParms::Unresolved,
            };
        }
        i += 1;
    }
    // 参数字典里没有 /Predictor：预测器默认 1，其余键（/Columns 等）不影响按行解析
    DecodeParms::Predictor(1)
}

fn decode_parms(dictionary: &[(usize, Vec<u8>)]) -> DecodeParms {
    let Some(i) = dictionary
        .iter()
        .position(|(depth, w)| *depth == 1 && w == b"/DecodeParms")
    else {
        return DecodeParms::Default;
    };
    let rest = &dictionary[i + 1..];
    let Some((depth, first)) = rest.first() else {
        return DecodeParms::Default;
    };
    // 本层级词元：`null` 表示无参数；间接引用 `12 0 R` 或其它无法就地解读的值显式拒绝
    if *depth == 1 {
        return match first.as_slice() {
            b"null" => DecodeParms::Default,
            b"[" => {
                // 数组形式：取其内部更深层级的字典词元；引用数组无法就地解析
                let inner = &rest[1..];
                let nested_end = inner
                    .iter()
                    .position(|(d, _)| *d == 1)
                    .unwrap_or(inner.len());
                if nested_end == 0 {
                    DecodeParms::Unresolved
                } else {
                    parse_predictor(&inner[..nested_end])
                }
            }
            _ => DecodeParms::Unresolved,
        };
    }
    // 直接字典：只在更深层级的词元里解析，回到本层级即参数字典结束
    let nested_end = rest.iter().position(|(d, _)| *d == 1).unwrap_or(rest.len());
    parse_predictor(&rest[..nested_end])
}
/// `/Length` 直接给出的长度；间接引用（`12 0 R`）与无法解析的值返回 `None`
fn direct_length(dictionary: &[(usize, Vec<u8>)]) -> Option<usize> {
    let i = dictionary
        .iter()
        .position(|(depth, w)| *depth == 1 && w == b"/Length")?;
    let at = |k: usize| {
        dictionary
            .get(i + k)
            .filter(|(d, _)| *d == 1)
            .map(|(_, w)| w.as_slice())
    };
    if at(3) == Some(b"R") {
        return None;
    }
    std::str::from_utf8(at(1)?).ok()?.parse().ok()
}

/// `stream` 关键字之后、流数据之前的行结束符（CRLF 或 LF）不属于流数据
fn skip_stream_eol(r: &mut impl BufRead) -> Result<()> {
    if peek(r)? == Some(b'\r') {
        byte(r)?;
    }
    if peek(r)? == Some(b'\n') {
        byte(r)?;
    }
    Ok(())
}
/// 扫描到 `endstream` 标记为止并丢弃字节（图片等不解析的流在 `/Length` 缺失或间接引用时的回退路径）
fn skip_stream(r: &mut impl BufRead) -> Result<()> {
    let marker = b"endstream";
    let mut window = [0u8; 9];
    loop {
        let b = byte(r)?.ok_or("PDF_UNTERMINATED_STREAM")?;
        window.rotate_left(1);
        window[8] = b;
        if &window == marker {
            return Ok(());
        }
    }
}

/// 跳过 `StreamKind::Opaque` 二进制流（图片/字体/交叉引用等）：
/// 优先使用紧邻词典直写的正整数 `/Length N` 精确跳过 `N` 字节并核验紧随其后的 `endstream`
///（避免二进制载荷内碰巧出现 `endstream` 字样导致提前误截断）；仅当 `/Length` 为间接引用或缺失时回退扫描。
fn skip_opaque_stream(r: &mut impl BufRead, dictionary: &[(usize, Vec<u8>)]) -> Result<()> {
    if let Some(length) = direct_length(dictionary) {
        let skipped = std::io::copy(
            &mut std::io::Read::take(r.by_ref(), length as u64),
            &mut std::io::sink(),
        )
        .map_err(|e| e.to_string())?;
        if skipped != length as u64 {
            return Err("PDF_UNTERMINATED_STREAM".into());
        }
        return expect_endstream(r);
    }
    skip_stream(r)
}
/// 读满一个流后要求紧随 `endstream` 标记：`/Length` 给出的长度若与实际边界不符，
/// 说明该流被截断或字典撒了谎，按未终结流拒绝
fn expect_endstream(r: &mut impl BufRead) -> Result<()> {
    skip_stream_eol(r)?;
    let mut marker = [0u8; 9];
    r.read_exact(&mut marker)
        .map_err(|_| "PDF_UNTERMINATED_STREAM")?;
    if &marker != b"endstream" {
        return Err("PDF_UNTERMINATED_STREAM".into());
    }
    Ok(())
}

/// 恰好剥掉流数据与 `endstream` 之间的一个行结束符（CRLF 或单个 CR / LF）。
/// 最多只剥两字节：解压数据的校验尾恰好是 0x0A / 0x0D 时，贪心剥光会把载荷剥坏
fn strip_stream_eol(raw: &mut Vec<u8>) {
    if raw.ends_with(b"\r\n") {
        raw.truncate(raw.len() - 2);
    } else if matches!(raw.last(), Some(b'\n' | b'\r')) {
        raw.pop();
    }
}

/// 压缩内容流的原始字节。`/Length` 直接给出长度时按它精确读取并校验 `endstream`；
/// 间接引用或缺失时扫描到 `endstream`，行结束符与标记不计入流长——20 MiB 单流上限
/// 只约束载荷本身，临界长度的合法流不因分隔符被拒。两种走法超限即拒绝
fn read_deflated_stream(r: &mut impl BufRead, dictionary: &[(usize, Vec<u8>)]) -> Result<Vec<u8>> {
    const MARKER: &[u8] = b"endstream";
    if let Some(length) = direct_length(dictionary) {
        if length > MAX_COMPRESSED_STREAM {
            return Err("PDF_STREAM_LIMIT:20MiB".into());
        }
        let mut raw = Vec::with_capacity(length.min(1 << 20));
        r.take(length as u64)
            .read_to_end(&mut raw)
            .map_err(|e| e.to_string())?;
        if raw.len() != length {
            return Err("PDF_TRUNCATED".into());
        }
        expect_endstream(r)?;
        return Ok(raw);
    }
    let mut window = [0u8; 9];
    let mut raw = Vec::new();
    loop {
        let b = byte(r)?.ok_or("PDF_UNTERMINATED_STREAM")?;
        window.rotate_left(1);
        window[8] = b;
        if window == *MARKER {
            // 窗口已匹配到标记：此前推入的 8 字节是标记的前缀，一并退掉
            raw.truncate(raw.len() - (MARKER.len() - 1));
            break;
        }
        raw.push(b);
        // 载荷本身以单流上限为界；先留出行结束符与标记的余量，剥除后复查
        if raw.len() > MAX_COMPRESSED_STREAM + MARKER.len() + 2 {
            return Err("PDF_STREAM_LIMIT:20MiB".into());
        }
    }
    strip_stream_eol(&mut raw);
    if raw.len() > MAX_COMPRESSED_STREAM {
        return Err("PDF_STREAM_LIMIT:20MiB".into());
    }
    Ok(raw)
}

/// 有界解压：只解到剩余预算为止，多出一个字节即判定超限——特制的高压缩比流不会耗尽内存
fn inflate(raw: &[u8], remaining: usize) -> Result<Vec<u8>> {
    let mut plain = Vec::new();
    ZlibDecoder::new(raw)
        .take(remaining as u64 + 1)
        .read_to_end(&mut plain)
        .map_err(|_| {
            "PDF_UNSUPPORTED:corrupted compressed stream; use system viewer".to_string()
        })?;
    if plain.len() > remaining {
        return Err("PDF_TEXT_LIMIT:10MiB".into());
    }
    Ok(plain)
}

/// 流尾部行结束符与载荷无法从字节本身区分（zlib 校验尾恰为 CR / LF 字节时尤甚）：
/// 依次尝试剥除行结束符与不剥两个候选，以 zlib 校验和裁决——剥错会解压失败，
/// 而校验和让误判概率可忽略。超过剩余预算的解压结果立即判超限，不做候选回退
fn inflate_stream(raw: &[u8], remaining: usize) -> Result<Vec<u8>> {
    let mut stripped = raw.to_vec();
    strip_stream_eol(&mut stripped);
    let candidates: [&[u8]; 2] = if stripped.len() == raw.len() {
        [raw, raw]
    } else {
        [&stripped, raw]
    };
    let mut last = None;
    for candidate in candidates {
        match inflate(candidate, remaining) {
            Ok(plain) => return Ok(plain),
            Err(e) if e.contains("PDF_TEXT_LIMIT") => return Err(e),
            Err(e) => last = Some(e),
        }
    }
    Err(last
        .unwrap_or_else(|| "PDF_UNSUPPORTED:corrupted compressed stream; use system viewer".into()))
}

fn extract(mut r: impl BufRead) -> Result<Document> {
    let mut header = [0; 5];
    r.read_exact(&mut header).map_err(|e| e.to_string())?;
    if &header != b"%PDF-" {
        return Err("PDF_INVALID_HEADER".into());
    }
    let (mut content, mut stream) = (Content::default(), false);
    let mut depth = 0usize;
    // 当前对象里 `<< … >>` 之内的词元，按出现顺序记下（所在层级, 词元）
    let mut dictionary: Vec<(usize, Vec<u8>)> = Vec::new();
    // 全部流累计解压后的字节：与正文共用同一个文本上限
    let mut decoded = 0usize;
    while let Some(t) = token(&mut r)? {
        match t {
            Token::Text(b) if stream => content.push_text(&b)?,
            Token::Word(w) => {
                if w == b"<<" {
                    if depth == 0 {
                        dictionary.clear();
                    }
                    depth += 1;
                } else if w == b">>" {
                    depth = depth.saturating_sub(1);
                } else if depth >= 1 {
                    if dictionary.len() >= 4096 {
                        return Err("PDF_DICTIONARY_LIMIT".into());
                    }
                    dictionary.push((depth, w.clone()));
                }
                match w.as_slice() {
                    b"/Encrypt" => {
                        return Err(
                            "PDF_UNSUPPORTED:compressed or encrypted PDF; use system viewer".into(),
                        );
                    }
                    b"stream" => {
                        skip_stream_eol(&mut r)?;
                        match stream_kind(&dictionary) {
                            StreamKind::Opaque => skip_opaque_stream(&mut r, &dictionary)?,
                            StreamKind::Unsupported => {
                                return Err(
                                    "PDF_UNSUPPORTED:compressed text stream; use system viewer"
                                        .into(),
                                );
                            }
                            StreamKind::Plain => stream = true,
                            StreamKind::Deflated => {
                                match decode_parms(&dictionary) {
                                    DecodeParms::Default | DecodeParms::Predictor(1) => {}
                                    _ => {
                                        return Err(
                                            "PDF_UNSUPPORTED:predicted text stream; use system viewer"
                                                .into(),
                                        );
                                    }
                                }
                                let raw = read_deflated_stream(&mut r, &dictionary)?;
                                let plain = inflate_stream(&raw, TEXT_LIMIT - decoded)?;
                                decoded += plain.len();
                                content.read_deflated(&plain)?;
                            }
                        }
                        dictionary.clear();
                    }
                    b"obj" | b"endobj" => dictionary.clear(),
                    b"endstream" => {
                        if content.text {
                            return Err("PDF_UNTERMINATED_TEXT".into());
                        }
                        stream = false;
                    }
                    _ if stream => content.operator(&w),
                    _ => {}
                }
            }
            _ => {}
        }
        content.check_limit()?;
    }
    if stream || content.text {
        return Err("PDF_UNTERMINATED_STREAM".into());
    }
    let output = content.output;
    if output.trim().is_empty() {
        return Err("PDF_NO_TEXT:scanned or unsupported PDF".into());
    }
    if output.len() + output.lines().count() * std::mem::size_of::<String>() > TEXT_LIMIT {
        return Err("PDF_TEXT_LIMIT:10MiB".into());
    }
    let lines: Vec<String> = output.lines().map(str::to_owned).collect();
    if lines.iter().any(|s| s.len() > WINDOW_BYTES) {
        return Err("PDF_LINE_LIMIT:4MiB".into());
    }
    let total_chars = lines.iter().map(|s| s.chars().count()).sum();
    // PDF 无 Word 修订语义：revisions 恒 false（docx::Document 复用结构）
    Ok(Document {
        lines,
        total_chars,
        revisions: false,
        revision_records: Vec::new(),
    })
}
pub fn open(path: &str) -> Result<Document> {
    extract(BufReader::with_capacity(
        crate::file_engine::CHUNK,
        PackageReader::open(path)?,
    ))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn literal_array_hex_and_escapes() {
        let bytes = b"%PDF-1.4\n1 0 obj << /Length 100 >> stream\nBT (Hello\\040PDF) Tj T* [(A) -20 (B\\(C\\))] TJ T* <FEFF4E2D6587> Tj ET\nendstream endobj %%EOF";
        assert_eq!(
            extract(&bytes[..]).unwrap().lines,
            ["Hello PDF", "AB(C)", "中文"]
        );
    }
    #[test]
    fn quote_show_operators() {
        // ' = 换行后显示；" = 设字/词间距后在当前行显示（间距值不参与文本）
        let bytes = b"%PDF-1.4\n1 0 obj << /Length 60 >> stream\nBT (Hello) Tj (second) ' (third) ' ET\nendstream endobj %%EOF";
        assert_eq!(
            extract(&bytes[..]).unwrap().lines,
            ["Hello", "second", "third"]
        );
        let quoted = b"%PDF-1.4\n1 0 obj << /Length 40 >> stream\nBT 10 3 (quoted) \" ET\nendstream endobj %%EOF";
        assert_eq!(extract(&quoted[..]).unwrap().lines, ["quoted"]);
    }
    #[test]
    fn unsupported_and_malformed_are_explicit() {
        for bytes in [
            b"%PDF-1.4 /Filter /FlateDecode".as_slice(),
            b"%PDF-1.4 /Encrypt 1 0 R",
            b"%PDF-1.4 stream BT (broken",
            b"%PDF-1.4 %%EOF",
        ] {
            assert!(extract(bytes).is_err());
        }
    }
    #[test]
    fn image_filter_does_not_reject_plain_text() {
        let bytes = b"%PDF-1.4\n1 0 obj << /Type /Page /Filter /FlateDecode >> endobj\n2 0 obj << /Subtype /Image /Filter /DCTDecode >> stream\n\xff\xd8(binary < not a token)\xff\xd9\nendstream endobj\n3 0 obj << /Length 30 >> stream\nBT (Readable text) Tj ET\nendstream endobj";
        assert_eq!(extract(&bytes[..]).unwrap().lines, ["Readable text"]);
        let compressed = b"%PDF-1.4\n1 0 obj << /Filter /FlateDecode >> stream\nbinary\nendstream";
        assert!(
            extract(&compressed[..])
                .err()
                .unwrap()
                .contains("PDF_UNSUPPORTED")
        );
    }
    #[test]
    fn text_limit_is_bounded() {
        let mut bytes = b"%PDF-1.4 stream BT ".to_vec();
        for _ in 0..12 {
            bytes.extend_from_slice(format!("({}) Tj ", "x".repeat(1024 * 1024)).as_bytes());
        }
        assert!(
            extract(bytes.as_slice())
                .err()
                .unwrap()
                .contains("TEXT_LIMIT")
        );
    }
    #[test]
    fn chunk_reader_and_package_limit() {
        use std::io::Write;
        let path =
            std::env::temp_dir().join(format!("ZiEdit-pdf-chunks-{}.pdf", std::process::id()));
        let mut file = std::fs::File::create(&path).unwrap();
        let text = "x".repeat(crate::file_engine::CHUNK + 10);
        write!(file, "%PDF-1.4\nstream\nBT ({text}) Tj ET\nendstream").unwrap();
        drop(file);
        assert_eq!(open(path.to_str().unwrap()).unwrap().lines, [text]);
        let file = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
        file.set_len(100 * 1024 * 1024 + 1).unwrap();
        drop(file);
        assert!(
            open(path.to_str().unwrap())
                .err()
                .unwrap()
                .contains("PACKAGE_LIMIT")
        );
        std::fs::remove_file(path).unwrap();
    }

    /// zlib 压缩（标准压缩流的封装格式）
    fn zlib(data: &[u8]) -> Vec<u8> {
        use flate2::write::ZlibEncoder;
        use std::io::Write;
        let mut encoder = ZlibEncoder::new(Vec::new(), flate2::Compression::default());
        encoder.write_all(data).unwrap();
        encoder.finish().unwrap()
    }
    /// 一个流对象：`1 0 obj << … >> stream` + 原始字节 + `endstream`；字典里的 `{length}` 换成实际长度
    fn stream_with_raw(dictionary: &str, raw: &[u8]) -> Vec<u8> {
        let mut bytes = format!("%PDF-1.4\n1 0 obj {dictionary} stream\n")
            .replace("{length}", &raw.len().to_string())
            .into_bytes();
        bytes.extend_from_slice(raw);
        bytes.extend_from_slice(b"\nendstream\nendobj\n");
        bytes
    }
    fn deflated(dictionary: &str, plain: &[u8]) -> Vec<u8> {
        stream_with_raw(dictionary, &zlib(plain))
    }

    #[test]
    fn deflated_text_streams_are_extracted() {
        let text = b"BT (Hello compressed) Tj T* <FEFF4E2D6587> Tj ET\n";
        let expected = ["Hello compressed", "中文"];
        // /Length 直接给出长度
        let bytes = deflated("<< /Length {length} /Filter /FlateDecode >>", text);
        assert_eq!(extract(bytes.as_slice()).unwrap().lines, expected);
        // 过滤器写成单元素数组
        let bytes = deflated("<< /Filter [/FlateDecode] /Length {length} >>", text);
        assert_eq!(extract(bytes.as_slice()).unwrap().lines, expected);
        // 没有 /Length，或 /Length 是间接引用（`12 0 R`）：有界扫描到 endstream
        for dictionary in [
            "<< /Filter /FlateDecode >>",
            "<< /Length 12 0 R /Filter /FlateDecode >>",
        ] {
            let bytes = deflated(dictionary, text);
            assert_eq!(extract(bytes.as_slice()).unwrap().lines, expected);
        }
        // 解压后的流与未压缩的流混排：正文按对象顺序衔接
        let mut bytes = deflated("<< /Length {length} /Filter /FlateDecode >>", text);
        bytes.extend_from_slice(
            b"2 0 obj << /Length 28 >> stream\nBT (Plain tail) Tj ET\nendstream\nendobj\n",
        );
        assert_eq!(
            extract(bytes.as_slice()).unwrap().lines,
            ["Hello compressed", "中文", "Plain tail"]
        );
    }
    #[test]
    fn streams_without_body_text_are_skipped_not_decoded() {
        // 对象流、交叉引用流、字体程序、色彩描述文件：不是正文，跳过且不占解压额度；
        // 其中的字节不会被当成内容流算子，过滤器认不出也不影响后面的正文
        for dictionary in [
            "<< /Type /ObjStm /Length {length} /Filter /FlateDecode >>",
            "<< /Type /XRef /Length {length} /Filter /FlateDecode >>",
            "<< /Length1 99 /Length {length} /Filter /FlateDecode >>",
            "<< /Subtype /CIDFontType0C /Length {length} /Filter /FlateDecode >>",
            "<< /N 4 /Length {length} /Filter /FlateDecode >>",
            "<< /Type /ObjStm /Filter /LZWDecode >>",
        ] {
            let mut bytes = deflated(dictionary, b"BT (must not appear) Tj ET");
            bytes.extend_from_slice(
                b"2 0 obj << /Length 28 >> stream\nBT (Visible) Tj ET\nendstream\nendobj\n",
            );
            assert_eq!(
                extract(bytes.as_slice()).unwrap().lines,
                ["Visible"],
                "{dictionary}"
            );
        }
    }
    #[test]
    fn unresolved_decode_parms_are_rejected_not_defaulted() {
        // 间接引用的 /DecodeParms 无法就地解析：必须显式拒绝，
        // 不得按预测器 1 继续把预测流解成错误正文
        let text = b"BT (misread body) Tj ET\n";
        let reason = "PDF_UNSUPPORTED:predicted text stream; use system viewer";
        for dictionary in [
            "<< /Length {length} /Filter /FlateDecode /DecodeParms 2 0 R >>",
            "<< /Length {length} /Filter /FlateDecode /DecodeParms [2 0 R] >>",
            "<< /Filter /FlateDecode /DecodeParms 9 0 R >>",
        ] {
            let bytes = deflated(dictionary, text);
            assert_eq!(
                extract(bytes.as_slice()).err().unwrap(),
                reason,
                "{dictionary}"
            );
        }
        // 直接给出的参数不受影响：预测器 1（或省略）照常解压
        let text = b"BT (direct params) Tj ET\n";
        for dictionary in [
            "<< /Length {length} /Filter /FlateDecode >>",
            "<< /Length {length} /Filter /FlateDecode /DecodeParms << /Predictor 1 >> >>",
            "<< /Length {length} /Filter /FlateDecode /DecodeParms null >>",
            "<< /Length {length} /Filter /FlateDecode /DecodeParms [<< /Columns 8 >>] >>",
        ] {
            let bytes = deflated(dictionary, text);
            assert_eq!(
                extract(bytes.as_slice()).unwrap().lines,
                ["direct params"],
                "{dictionary}"
            );
        }
    }

    #[test]
    fn direct_length_streams_must_end_with_endstream() {
        // /Length 与实际边界一致：正常解出
        let text = b"BT (exact length) Tj ET\n";
        let bytes = deflated("<< /Length {length} /Filter /FlateDecode >>", text);
        assert_eq!(extract(bytes.as_slice()).unwrap().lines, ["exact length"]);
        // /Length 声称的长度越过真实流边界（把 endstream 也读进去）：
        // 读满后应发现紧随的不是流数据，按未终结流拒绝
        let raw = zlib(text);
        let bogus = raw.len() + 12;
        let mut bytes =
            format!("%PDF-1.4\n1 0 obj << /Length {bogus} /Filter /FlateDecode >> stream\n")
                .into_bytes();
        bytes.extend_from_slice(&raw);
        bytes.extend_from_slice(b"\nendstream\nendobj\n");
        assert_eq!(
            extract(bytes.as_slice()).err().unwrap(),
            "PDF_UNTERMINATED_STREAM"
        );
    }

    #[test]
    fn separator_eol_is_not_charged_against_the_stream_limit() {
        // 无 /Length 的临界流：压缩载荷恰好占满单流上限，紧随的行结束符不得计入限额
        // （计入的话会以 STREAM_LIMIT 拒绝；正确实现会读出完整载荷，因内容不是合法
        // zlib 而以解压失败拒绝——错误码本身区分了两种走法）
        let mut bytes = b"%PDF-1.4\n1 0 obj << /Filter /FlateDecode >> stream\n".to_vec();
        bytes.extend(std::iter::repeat_n(0x78, MAX_COMPRESSED_STREAM));
        bytes.extend_from_slice(b"\r\nendstream\nendobj\n");
        assert_eq!(
            extract(bytes.as_slice()).err().unwrap(),
            "PDF_UNSUPPORTED:corrupted compressed stream; use system viewer"
        );
        // 载荷真正超限一字节仍要拒绝
        let mut bytes = b"%PDF-1.4\n1 0 obj << /Filter /FlateDecode >> stream\n".to_vec();
        bytes.extend(std::iter::repeat_n(0xff, MAX_COMPRESSED_STREAM + 1));
        bytes.extend_from_slice(b"\nendstream");
        assert_eq!(
            extract(bytes.as_slice()).err().unwrap(),
            "PDF_STREAM_LIMIT:20MiB"
        );
    }

    #[test]
    fn checksum_tail_ending_in_eol_bytes_survives_eol_stripping() {
        // zlib 校验尾恰好是 0x0A、流尾另有一个行结束符：只剥行结束符，
        // 不得把载荷末尾的校验尾字节当行结束符剥掉（贪心剥光会解压失败）
        let mut payload = b"BT (checksum tail) Tj ET\n".to_vec();
        let mut compressed = zlib(&payload);
        while compressed.last() != Some(&0x0A) {
            payload.push(b' ');
            compressed = zlib(&payload);
        }
        let mut bytes = b"%PDF-1.4\n1 0 obj << /Filter /FlateDecode >> stream\n".to_vec();
        bytes.extend_from_slice(&compressed);
        bytes.extend_from_slice(b"\nendstream\nendobj\n");
        let document = extract(bytes.as_slice()).unwrap();
        assert!(
            document.lines.join("\n").contains("checksum tail"),
            "payload must decode intact: {:?}",
            document.lines
        );
    }

    #[test]
    fn predicted_and_unsupported_filters_are_explicit() {
        let text = b"BT (Hello) Tj ET\n";
        for (dictionary, reason) in [
            (
                "<< /Length {length} /Filter /FlateDecode /DecodeParms << /Predictor 12 /Colors 1 /Columns 8 >> >>",
                "PDF_UNSUPPORTED:predicted text stream; use system viewer",
            ),
            (
                "<< /Length {length} /Filter [/ASCII85Decode /FlateDecode] >>",
                "PDF_UNSUPPORTED:compressed text stream; use system viewer",
            ),
            (
                "<< /Length {length} /Filter /LZWDecode >>",
                "PDF_UNSUPPORTED:compressed text stream; use system viewer",
            ),
        ] {
            let bytes = deflated(dictionary, text);
            assert_eq!(
                extract(bytes.as_slice()).err().unwrap(),
                reason,
                "{dictionary}"
            );
        }
    }
    #[test]
    fn compressed_bombs_are_cut_off_at_the_budget() {
        let dictionary = "<< /Length {length} /Filter /FlateDecode >>";
        // 单流：解压后超过文本上限，只解到上限加一字节就停
        let bomb = zlib(&vec![b' '; TEXT_LIMIT + 1]);
        let bytes = stream_with_raw(dictionary, &bomb);
        assert_eq!(
            extract(bytes.as_slice()).err().unwrap(),
            "PDF_TEXT_LIMIT:10MiB"
        );
        // 整篇累计：两个各自合法的流加起来超过上限，第二个流按剩余额度被截停
        let half = zlib(&vec![b' '; TEXT_LIMIT / 2 + 1]);
        let mut bytes = stream_with_raw(dictionary, &half);
        bytes.extend_from_slice(&stream_with_raw(dictionary, &half));
        assert_eq!(
            extract(bytes.as_slice()).err().unwrap(),
            "PDF_TEXT_LIMIT:10MiB"
        );
        // 压缩字节本身超过单流上限：读入之前即拒绝，不看它实际能不能解压
        let bytes = stream_with_raw("<< /Filter /FlateDecode /Length 21000000 >>", &[]);
        assert_eq!(
            extract(bytes.as_slice()).err().unwrap(),
            "PDF_STREAM_LIMIT:20MiB"
        );
        // 没有 /Length 时扫描同样有界
        let mut bytes = b"%PDF-1.4\n1 0 obj << /Filter /FlateDecode >> stream\n".to_vec();
        bytes.extend(std::iter::repeat_n(0xff, MAX_COMPRESSED_STREAM + 1));
        bytes.extend_from_slice(b"\nendstream");
        assert_eq!(
            extract(bytes.as_slice()).err().unwrap(),
            "PDF_STREAM_LIMIT:20MiB"
        );
    }

    /// 二进制 `Opaque` 流有直写 `/Length N` 时按精确长度跳过并核验 `endstream`，
    /// 二进制载荷内部恰好出现 `endstream` 字样不得提前误截断。
    #[test]
    fn opaque_stream_with_direct_length_ignores_embedded_endstream() {
        let image_payload = b"\xff\xd8endstream\nBT (FAKE_IN_IMAGE) Tj ET\n\xff\xd9";
        let mut bytes = format!(
            "%PDF-1.4\n1 0 obj << /Subtype /Image /Filter /DCTDecode /Length {} >> stream\n",
            image_payload.len()
        )
        .into_bytes();
        bytes.extend_from_slice(image_payload);
        bytes.extend_from_slice(
            b"\nendstream\nendobj\n2 0 obj << /Length 28 >> stream\nBT (REAL_BODY) Tj ET\nendstream\nendobj\n",
        );
        assert_eq!(extract(bytes.as_slice()).unwrap().lines, ["REAL_BODY"]);

        // 直写 /Length 撒谎（跳过 N 字节后未紧随 endstream）→ 显式报未终结流
        let mut bogus = format!(
            "%PDF-1.4\n1 0 obj << /Subtype /Image /Length {} >> stream\n",
            image_payload.len() + 20
        )
        .into_bytes();
        bogus.extend_from_slice(image_payload);
        bogus.extend_from_slice(b"\nendstream\nendobj\n");
        assert_eq!(
            extract(bogus.as_slice()).err().unwrap(),
            "PDF_UNTERMINATED_STREAM"
        );
    }
}
