use super::*;
use serde::Serialize;

/// 前缀无关属性读取：OOXML 常见 `w:val` 与无前缀 `val` 等价取值
///（命名空间绑定按文档而变，前缀不是语义；两形态都接受）。
fn attr_local(e: &quick_xml::events::BytesStart<'_>, name: &str) -> Result<Option<String>> {
    if let Some(v) = attr(e, name)? {
        return Ok(Some(v));
    }
    attr(e, &format!("w:{name}"))
}

/// 修订记录：w:ins/w:del 的作者/时间/文本，按出现序。
/// 主提取口径不变；修订记录是并行的审阅通道（docx_revision_report）。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevisionRecord {
    /// "ins" | "del"
    pub kind: String,
    pub author: String,
    pub date: String,
    /// 修订内文本（ins 取 w:t、del 取 w:delText）
    pub text: String,
}

/// 修订记录总量哨兵（交互载荷上限，超限显式报错）
pub const REVISION_LIMIT: usize = 10_000;

/// 修订报告（docx_revision_report 命令载荷；审阅通道）
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevisionReport {
    pub records: Vec<RevisionRecord>,
    pub total: usize,
    pub truncated: bool,
}

pub struct Document {
    pub lines: Vec<String>,
    pub total_chars: usize,
    /// 正文存在修订标记（w:ins/w:del）：查看提示与对比投影口径说明用。
    /// 提取语义不变（插入文本计入正文、w:delText 丢弃）＝「接受全部修订后的终态」。
    pub revisions: bool,
    /// 修订明细：作者/时间/文本，按出现序
    pub revision_records: Vec<RevisionRecord>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenResult {
    pub para_count: usize,
    pub total_chars: usize,
    pub truncated: bool,
    #[serde(default)]
    pub revisions: bool,
}
impl Document {
    pub fn info(&self) -> OpenResult {
        OpenResult {
            para_count: self.lines.len(),
            total_chars: self.total_chars,
            truncated: false,
            revisions: self.revisions,
        }
    }
}

/// 旧版大纲上限。超出截断并置 `truncated`，不把整篇标题表灌进 IPC。
pub const LEGACY_OUTLINE_LIMIT: usize = 5_000;
/// 旧版 `.doc` 嵌套表格最大递归深度，防止恶意深度嵌套引发栈溢出 abort。
pub const MAX_TABLE_NESTING: usize = 32;
/// 非 `.doc` / `.odt` / `.wps` 调用大纲提取时的哨兵。命令层原样映射为 `ZiEditError`。
pub const LEGACY_OUTLINE_UNSUPPORTED: &str = "LEGACY_OUTLINE_UNSUPPORTED";

/// 与 `docxLines` 同源的 1 基投影行号。`level` 钳在 1–6。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyHeading {
    pub line: usize,
    pub level: u8,
    pub text: String,
}

/// `legacy_outline` 的载荷。`source` 为 `style` / `heuristic` / `none`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyOutline {
    pub headings: Vec<LegacyHeading>,
    pub source: String,
    pub truncated: bool,
}

/// 旧版大纲提取。不改既有投影行。非旧版扩展名不读文件，直接返回哨兵。
/// 命令签名（由主代理登记，本函数不碰 `commands/ooxml.rs`）：
/// `pub async fn legacy_outline(app: AppHandle, path: String) -> Result<LegacyOutline, ZiEditError>`
pub fn legacy_outline_extract(path: &str) -> Result<LegacyOutline> {
    match path_ext(path).as_str() {
        "odt" => outline_odt(path),
        "doc" => outline_doc(path),
        "wps" => outline_wps(path),
        _ => Err(LEGACY_OUTLINE_UNSUPPORTED.into()),
    }
}

fn path_ext(path: &str) -> String {
    std::path::Path::new(path)
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default()
}

fn outline_odt(path: &str) -> Result<LegacyOutline> {
    let mut zip = package(path)?;
    let body = parse_odf(&mut zip)?;
    if body.headings.is_empty() {
        return Ok(from_heuristic(&body.lines));
    }
    Ok(cap_outline(body.headings, "style"))
}

fn outline_wps(path: &str) -> Result<LegacyOutline> {
    super::reject_legacy_container(path)?;
    let mut zip = package(path)?;
    let (doc, headings) = parse_body_indexed(&mut zip, false)?;
    if headings.is_empty() {
        return Ok(from_heuristic(&doc.lines));
    }
    Ok(cap_outline(headings, "style"))
}

fn outline_doc(path: &str) -> Result<LegacyOutline> {
    // 单次读盘 + 单次解析：投影行与样式标题出自同一 rwml::Document（模型按需惰性构建一次）
    let (projected, doc) = open_legacy_doc_once(path)?;
    let paras = model_paragraphs(&doc.model())?;
    if paras.iter().any(|(_, level)| level.is_some()) {
        return Ok(cap_outline(
            align_heading_lines(&projected.lines, &paras),
            "style",
        ));
    }
    Ok(from_heuristic(&projected.lines))
}

fn from_heuristic(lines: &[String]) -> LegacyOutline {
    let headings = heuristic_outline(lines);
    if headings.is_empty() {
        LegacyOutline {
            headings,
            source: "none".into(),
            truncated: false,
        }
    } else {
        cap_outline(headings, "heuristic")
    }
}

fn cap_outline(mut headings: Vec<LegacyHeading>, source: &str) -> LegacyOutline {
    let truncated = headings.len() > LEGACY_OUTLINE_LIMIT;
    headings.truncate(LEGACY_OUTLINE_LIMIT);
    LegacyOutline {
        headings,
        source: source.into(),
        truncated,
    }
}

/// `.doc` 标题按「顺序 + 文本相等」对齐到既有投影行。对不上的样式标题丢弃，不改投影。
fn align_heading_lines(lines: &[String], paras: &[(String, Option<u8>)]) -> Vec<LegacyHeading> {
    let mut out = Vec::new();
    let mut cursor = 0usize;
    for (index, line) in lines.iter().enumerate() {
        let Some(found) = (cursor..paras.len()).find(|&i| paras[i].0 == *line) else {
            continue;
        };
        if let Some(level) = paras[found].1 {
            out.push(LegacyHeading {
                line: index + 1,
                level: level.clamp(1, 6),
                text: line.clone(),
            });
        }
        cursor = found + 1;
    }
    out
}

fn model_paragraphs(model: &rwml::DocModel) -> Result<Vec<(String, Option<u8>)>> {
    let mut out = Vec::new();
    walk_blocks(&model.blocks, 0, &mut out)?;
    Ok(out)
}

fn walk_blocks(
    blocks: &[rwml::Block],
    depth: usize,
    out: &mut Vec<(String, Option<u8>)>,
) -> Result<()> {
    if depth > MAX_TABLE_NESTING {
        return Err("DOC_NESTING_LIMIT:32".into());
    }
    for block in blocks {
        match block {
            rwml::Block::Paragraph(paragraph) => {
                let text = paragraph.text();
                let mut parts = text.split('\n');
                if let Some(first) = parts.next() {
                    out.push((
                        first.to_string(),
                        paragraph.props.heading_level.filter(|level| *level >= 1),
                    ));
                }
                for rest in parts {
                    out.push((rest.to_string(), None));
                }
            }
            rwml::Block::Table(table) => {
                for row in &table.rows {
                    for cell in &row.cells {
                        walk_blocks(&cell.blocks, depth + 1, out)?;
                    }
                }
            }
            _ => {}
        }
    }
    Ok(())
}

/// 无样式信息时的保守编号规则。正例与反例都在单测里。
fn heuristic_outline(lines: &[String]) -> Vec<LegacyHeading> {
    let mut out = Vec::new();
    for (index, line) in lines.iter().enumerate() {
        let text = line.trim();
        if text.is_empty() {
            continue;
        }
        let before = index == 0 || lines[index - 1].trim().is_empty();
        let after = index + 1 == lines.len() || lines[index + 1].trim().is_empty();
        if !before && !after {
            continue;
        }
        let Some(level) = classify_heading(text) else {
            continue;
        };
        out.push(LegacyHeading {
            line: index + 1,
            level,
            text: text.to_string(),
        });
    }
    out
}

fn classify_heading(text: &str) -> Option<u8> {
    if ends_sentence(text) {
        return None;
    }
    let (level, rest) = match_heading(text)?;
    let rest = rest
        .trim()
        .trim_start_matches([' ', '\t', '、', '．', '.', ':', '：', ')', '）']);
    let rest = rest.trim();
    if rest.is_empty() || rest.chars().count() > 60 || ends_sentence(rest) {
        return None;
    }
    Some(level)
}

fn ends_sentence(text: &str) -> bool {
    matches!(
        text.chars().last(),
        Some('。' | '！' | '？' | '；' | '.' | '!' | '?')
    )
}

fn match_heading(text: &str) -> Option<(u8, &str)> {
    if let Some(found) = match_di(text) {
        return Some(found);
    }
    if let Some(found) = match_en(text, "chapter", 1) {
        return Some(found);
    }
    if let Some(found) = match_en(text, "section", 2) {
        return Some(found);
    }
    if let Some(rest) = match_paren(text) {
        return Some((3, rest));
    }
    if let Some(rest) = match_enum(text) {
        return Some((2, rest));
    }
    match_dotted(text)
}

fn is_cn_num(c: char) -> bool {
    matches!(c, '一'..='十' | '百' | '千' | '零' | '〇')
}

fn match_di(text: &str) -> Option<(u8, &str)> {
    let rest = text.strip_prefix('第')?;
    let mut idx = 0;
    let mut saw = false;
    for c in rest.chars() {
        if c.is_ascii_digit() || is_cn_num(c) {
            saw = true;
            idx += c.len_utf8();
        } else {
            break;
        }
    }
    if !saw {
        return None;
    }
    let after = &rest[idx..];
    let (level, consumed) = if after.starts_with("部分") {
        (1u8, "部分".len())
    } else if after.starts_with('章') || after.starts_with('篇') {
        (1, after.chars().next()?.len_utf8())
    } else if after.starts_with('节') {
        (2, after.chars().next()?.len_utf8())
    } else {
        return None;
    };
    Some((level, &after[consumed..]))
}

fn match_en<'a>(text: &'a str, word: &str, level: u8) -> Option<(u8, &'a str)> {
    let mut chars = text.chars();
    for expected in word.chars() {
        let actual = chars.next()?;
        if !actual.eq_ignore_ascii_case(&expected) {
            return None;
        }
    }
    let after_word = chars.as_str();
    if !after_word.starts_with(|c: char| c.is_whitespace()) {
        return None;
    }
    let rest = after_word.trim_start();
    let digits = rest.chars().take_while(|c| c.is_ascii_digit()).count();
    if digits == 0 {
        return None;
    }
    Some((level, &rest[digits..]))
}

fn match_paren(text: &str) -> Option<&str> {
    let rest = text.strip_prefix('（').or_else(|| text.strip_prefix('('))?;
    let mut idx = 0;
    let mut saw = false;
    for c in rest.chars() {
        if is_cn_num(c) {
            saw = true;
            idx += c.len_utf8();
        } else {
            break;
        }
    }
    if !saw {
        return None;
    }
    rest[idx..]
        .strip_prefix('）')
        .or_else(|| rest[idx..].strip_prefix(')'))
}

fn match_enum(text: &str) -> Option<&str> {
    let mut idx = 0;
    let mut saw = false;
    for c in text.chars() {
        if is_cn_num(c) {
            saw = true;
            idx += c.len_utf8();
        } else {
            break;
        }
    }
    if !saw {
        return None;
    }
    text[idx..].strip_prefix('、')
}

fn match_dotted(text: &str) -> Option<(u8, &str)> {
    let bytes = text.as_bytes();
    if bytes.first().is_none_or(|b| !b.is_ascii_digit()) {
        return None;
    }
    let mut i = 0;
    let mut groups = 0;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        groups += 1;
        if groups > 3 {
            return None;
        }
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i < bytes.len()
            && (bytes[i] == b'.' || text[i..].starts_with('．'))
            && i + 1 < text.len()
        {
            let mark_len = if bytes[i] == b'.' {
                1
            } else {
                '．'.len_utf8()
            };
            let after = &text[i + mark_len..];
            if after.starts_with(|c: char| c.is_ascii_digit()) {
                i += mark_len;
                continue;
            }
        }
        break;
    }
    if groups == 0 {
        return None;
    }
    let mut rest = &text[i..];
    if let Some(stripped) = rest.strip_prefix('.').or_else(|| rest.strip_prefix('．')) {
        rest = stripped;
    } else if !rest.starts_with(|c: char| c.is_whitespace() || matches!(c, '、' | '：' | ':')) {
        return None;
    }
    let level = match groups {
        1 => 1,
        2 => 2,
        _ => 3,
    };
    Some((level, rest))
}

fn heading_style_level(val: &str) -> Option<u8> {
    let bytes = val.as_bytes();
    if bytes.len() == 8 && val.starts_with("Heading") && bytes[7].is_ascii_digit() {
        let level = bytes[7] - b'0';
        if (1..=9).contains(&level) {
            return Some(level);
        }
    }
    None
}

fn outline_level_attr(e: &quick_xml::events::BytesStart<'_>) -> Result<Option<String>> {
    if let Some(value) = attr(e, "text:outline-level")? {
        return Ok(Some(value));
    }
    attr(e, "outline-level")
}

fn clamp_outline_level(raw: Option<String>) -> u8 {
    raw.and_then(|value| value.trim().parse::<u8>().ok())
        .unwrap_or(1)
        .clamp(1, 6)
}

pub fn open(path: &str) -> Result<Document> {
    open_with_scope(path, false)
}

/// 旧式 .doc（Word 97-2003）：rwml extract_text（段落/
/// 单元格以 \n 连接）。守护沿用全局红线：包 100MiB 预检 + 提取文本 10MiB 哨兵；
/// rwml 错误映射 DOC_OPEN:<原因>（类型化、不 panic——spike 敌意样本实测）。
/// 无修订通道（如实：revisions 恒 false，修订报告对 .doc 不适用）。
fn open_legacy_doc(path: &str) -> Result<Document> {
    open_legacy_doc_once(path).map(|(document, _)| document)
}

/// `.doc` 单次读盘 + 单次 rwml::Document 解析：文本投影（与 docxLines 同源）与文档模型
/// （大纲样式标题）由同一文档对象派生，不再读盘 / 解析两遍。文本口径与 rwml::extract_text
/// 逐步等价：`Document::open` → `text()` → 可索引文本判据（无可索引文本 → `DOC_OPEN:no indexable text`）。
fn open_legacy_doc_once(path: &str) -> Result<(Document, rwml::Document)> {
    let p = std::path::Path::new(path);
    let len = std::fs::metadata(p)
        .map_err(|e| format!("DOC_OPEN:{e}"))?
        .len();
    if len > 100 * 1024 * 1024 {
        return Err("OOXML_PACKAGE_LIMIT:100MiB".into());
    }
    let bytes = std::fs::read(p).map_err(|e| format!("DOC_OPEN:{e}"))?;
    let doc = rwml::Document::open(&bytes).map_err(|e| format!("DOC_OPEN:{e}"))?;
    let text = doc.text();
    if !has_indexable_text(&text) {
        return Err(format!("DOC_OPEN:{}", rwml::Error::NoText));
    }
    Ok((legacy_lines(&text)?, doc))
}

/// 可索引文本判据（与 rwml 内部 extract_text 同口径：字母数字或谚文音节）
fn has_indexable_text(text: &str) -> bool {
    text.chars()
        .any(|c| c.is_alphanumeric() || ('\u{AC00}'..='\u{D7A3}').contains(&c))
}

/// 提取文本 → 投影行（`\n` 切分；提取文本合计 ≤ TEXT_LIMIT 哨兵）
fn legacy_lines(text: &str) -> Result<Document> {
    let mut acc = 0usize;
    let mut lines = Vec::new();
    for line in text.split('\n') {
        acc += line.len() + std::mem::size_of::<String>();
        if acc > TEXT_LIMIT {
            return Err("OOXML_TEXT_LIMIT:10MiB".into());
        }
        lines.push(line.to_string());
    }
    let total_chars = lines.iter().map(|s| s.chars().count()).sum();
    Ok(Document {
        lines,
        total_chars,
        revisions: false,
        revision_records: Vec::new(),
    })
}
/// odt（ODF 文本文档）：读 content.xml 的 text:p/text:h 段落（quick-xml
/// 管线复用）；无修订语义（ODF 变更跟踪不解析），revisions 恒 false。
pub fn open_odf(path: &str) -> Result<Document> {
    let body = parse_odf(&mut package(path)?)?;
    let total_chars = body.lines.iter().map(|s| s.chars().count()).sum();
    Ok(Document {
        lines: body.lines,
        total_chars,
        revisions: false,
        revision_records: Vec::new(),
    })
}

struct OdfBody {
    lines: Vec<String>,
    headings: Vec<LegacyHeading>,
}

/// 出行次序与 `open_odf` 相同。`text:h` 记大纲级别，不改投影文本。
fn parse_odf(zip: &mut Package) -> Result<OdfBody> {
    let mut lines = Vec::new();
    let mut headings = Vec::new();
    let mut current = String::new();
    let mut in_paragraph = false;
    let mut pending_level: Option<u8> = None;
    let mut bytes = 0usize;
    let check_add = |acc: usize, pending_len: usize, add: usize| -> Result<()> {
        if acc.saturating_add(pending_len).saturating_add(add) > TEXT_LIMIT {
            return Err("OOXML_TEXT_LIMIT:10MiB".into());
        }
        Ok(())
    };
    xml(zip, "content.xml", 32 * 1024 * 1024, |event| {
        match event {
            Event::Start(e) | Event::Empty(e) => match e.local_name().as_ref() {
                "h" => {
                    in_paragraph = true;
                    current.clear();
                    pending_level = Some(clamp_outline_level(outline_level_attr(&e)?));
                }
                "p" => {
                    in_paragraph = true;
                    current.clear();
                    pending_level = None;
                }
                "tab" if in_paragraph => {
                    check_add(bytes, current.len(), 1)?;
                    current.push('\t');
                }
                "line-break" if in_paragraph => {
                    check_add(bytes, current.len(), 1)?;
                    current.push('\n');
                }
                "s" if in_paragraph => {
                    let n: usize = attr(&e, "text:c")?
                        .and_then(|v| v.parse().ok())
                        .unwrap_or(1)
                        .min(1000);
                    check_add(bytes, current.len(), n)?;
                    current.reserve(n);
                    for _ in 0..n {
                        current.push(' ');
                    }
                }
                _ => {}
            },
            Event::Text(t) if in_paragraph => {
                let text = quick_xml::escape::unescape(t.as_ref()).map_err(|e| e.to_string())?;
                check_add(bytes, current.len(), text.len())?;
                current.push_str(&text);
            }
            Event::GeneralRef(t) if in_paragraph => {
                let text = crate::ooxml::resolve_ref(t.as_ref())?;
                check_add(bytes, current.len(), text.len())?;
                current.push_str(&text);
            }
            Event::CData(t) if in_paragraph => {
                let text = t.as_ref();
                check_add(bytes, current.len(), text.len())?;
                current.push_str(text);
            }
            Event::End(e) => {
                let name = e.local_name().as_ref().to_owned();
                if name == "p" || name == "h" {
                    in_paragraph = false;
                    let text = std::mem::take(&mut current);
                    if name == "h" {
                        headings.push(LegacyHeading {
                            line: lines.len() + 1,
                            level: pending_level.take().unwrap_or(1),
                            text: text.clone(),
                        });
                    } else {
                        pending_level = None;
                    }
                    bytes += text.len() + std::mem::size_of::<String>();
                    if bytes > TEXT_LIMIT {
                        return Err("OOXML_TEXT_LIMIT:10MiB".into());
                    }
                    lines.push(text);
                }
            }
            _ => {}
        }
        Ok(())
    })?;
    Ok(OdfBody { lines, headings })
}

/// 扩围开关（默认关）：正文之外追加页眉/页脚（word/headerN.xml、
/// word/footerN.xml）、脚注（word/footnotes.xml）、批注（word/comments.xml）
/// 段落作为投影附加段（◇ 分节头行区分）；w:pStyle Heading1-9 作行前缀（H1…H9）。
/// 关闭时与基础投影逐字节一致（缓存失效语义依赖）。
pub fn open_with_scope(path: &str, extended: bool) -> Result<Document> {
    super::reject_legacy_container(path)?;
    let ext = std::path::Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    if ext == "odt" {
        return open_odf(path);
    }
    if ext == "pptx" {
        // pptx：演示文稿文本投影——每张幻灯片一行头 + 段落行
        return open_pptx(path);
    }
    // 旧式 Word 97-2003：rwml（MIT）legacy 通道——
    // 敌意样本实测全部类型化报错 0ms（截断/垃圾/头残缺），自带 1600+ 测试含
    // LibreOffice/POI 交叉语料。无修订通道（如实：revisions 恒 false）。
    if ext == "doc" {
        return open_legacy_doc(path);
    }
    let mut zip = package(path)?;
    // 标题前缀随扩围开关（默认关=基础投影逐字节不变；开=H1…H9 前缀参与 diff）
    let mut doc = parse_body(&mut zip, extended)?;
    if extended {
        append_scoped(&mut zip, &mut doc)?;
    }
    Ok(doc)
}

/// pptx 文本投影：ppt/slides/slideN.xml 的 a:p 段落（a:t 文本连接），
/// 每张幻灯片「◇ 幻灯片 N」头行 + 段落行；确定性（N 按数字序而非字典序）。
fn open_pptx(path: &str) -> Result<Document> {
    let mut zip = package(path)?;
    let mut slides: Vec<(u32, String)> = Vec::new();
    for name in zip.file_names() {
        let name = name.map_err(|e| e.to_string())?.to_string();
        if let Some(n) = name
            .strip_prefix("ppt/slides/slide")
            .and_then(|s| s.strip_suffix(".xml"))
            && let Ok(no) = n.parse::<u32>()
        {
            // 上限哨兵在物化前检查：允许恰好 512 页、第 513 页报错；
            // 不能「收集 <512 + 循环后 >=512 报错」，否则 512 页 deck 也被拒（差一）
            if slides.len() >= 512 {
                return Err("PPTX_SLIDE_LIMIT:512".into());
            }
            slides.push((no, name));
        }
    }
    slides.sort_unstable_by_key(|(n, _)| *n);
    let mut lines = Vec::new();
    let mut bytes = 0usize;
    for (no, name) in &slides {
        push_line(
            &mut lines,
            &mut bytes,
            format!("\u{25C7} \u{5E7B}\u{706F}\u{7247} {no}"),
        )?;
        let mut current = String::new();
        let mut in_run = false; // a:t 内
        let mut in_para = false; // a:p 内
        let mut started = false;
        xml(&mut zip, name, 16 * 1024 * 1024, |event| {
            match event {
                Event::Start(e) | Event::Empty(e) => match e.local_name().as_ref() {
                    "p" => {
                        if started {
                            let line = std::mem::take(&mut current);
                            push_line(&mut lines, &mut bytes, line)?;
                        }
                        in_para = true;
                        started = true;
                    }
                    "t" if in_para => in_run = true,
                    "br" | "cr" if in_para => current.push('\n'),
                    _ => {}
                },
                Event::Text(e) if in_run => current
                    .push_str(&quick_xml::escape::unescape(e.as_ref()).map_err(|e| e.to_string())?),
                Event::GeneralRef(e) if in_run => {
                    current.push_str(&crate::ooxml::resolve_ref(e.as_ref())?)
                }
                Event::CData(e) if in_run => current.push_str(e.as_ref()),
                Event::End(e) => match e.local_name().as_ref() {
                    "t" => in_run = false,
                    "p" if in_para => {
                        in_para = false;
                        let line = std::mem::take(&mut current);
                        push_line(&mut lines, &mut bytes, line)?;
                        started = false;
                    }
                    _ => {}
                },
                _ => {}
            }
            if bytes > TEXT_LIMIT {
                return Err("OOXML_TEXT_LIMIT:10MiB".into());
            }
            Ok(())
        })?;
    }
    let total_chars = lines.iter().map(|s| s.chars().count()).sum();
    Ok(Document {
        lines,
        total_chars,
        revisions: false,
        revision_records: Vec::new(),
    })
}

fn parse_body(zip: &mut Package, with_headings: bool) -> Result<Document> {
    Ok(parse_body_indexed(zip, with_headings)?.0)
}

/// 正文投影与标题旁表。`with_headings` 只决定是否加 `H1` 前缀；旁表始终记原始行文本。
fn parse_body_indexed(
    zip: &mut Package,
    with_headings: bool,
) -> Result<(Document, Vec<LegacyHeading>)> {
    let mut lines = Vec::new();
    let mut style_headings = Vec::new();
    let mut current = String::new();
    let mut in_text = false;
    let mut in_row = false;
    let mut first_cell = true;
    let mut cell_paragraphs = 0;
    let mut bytes: usize = 0;
    let mut revisions = false;
    let mut revision_records: Vec<RevisionRecord> = Vec::new();
    // 修订采集：当前修订元素（ins/del）深度与文本累计。归类口径：每个 ins/del
    // 元素各产出一条记录；文本累计到最内层（最后 push 的记录，last_mut 归属）
    let mut rev_depth: usize = 0;
    let mut in_del_text = false;
    let mut rev_del_bytes: usize = 0;
    let mut heading = String::new();
    let mut in_p = false;
    xml(zip, "word/document.xml", 32 * 1024 * 1024, |event| {
        match event {
            Event::Start(e) | Event::Empty(e) => match e.local_name().as_ref() {
                "tr" => {
                    in_row = true;
                    first_cell = true;
                }
                "tc" => {
                    if !first_cell {
                        current.push('\t');
                    }
                    first_cell = false;
                    cell_paragraphs = 0;
                }
                "p" => {
                    in_p = true;
                    heading.clear();
                    if in_row {
                        if cell_paragraphs > 0 {
                            current.push('\n');
                        }
                        cell_paragraphs += 1;
                    }
                }
                "pStyle" => {
                    if in_p
                        && let Some(v) = attr_local(&e, "val")?
                        && let Some(level) = heading_style_level(&v)
                    {
                        heading = level.to_string();
                    }
                }
                "t" => in_text = true,
                "delText" => in_del_text = true,
                // 修订标记（对比投影）：出现即置位；同时并行采集明细。
                // expand_empty_elements 下自闭合 ins/del 也产出 Start+End 对，
                // 深度计数自然平衡。
                "ins" | "del" => {
                    revisions = true;
                    revision_records.push(RevisionRecord {
                        kind: e.local_name().as_ref().to_string(),
                        author: attr_local(&e, "author")?.unwrap_or_default(),
                        date: attr_local(&e, "date")?.unwrap_or_default(),
                        text: String::new(),
                    });
                    rev_depth += 1;
                }
                "tab" => current.push('\t'),
                "br" | "cr" => current.push('\n'),
                _ => {}
            },
            Event::Text(e) if in_text => {
                let text = quick_xml::escape::unescape(e.as_ref()).map_err(|e| e.to_string())?;
                if bytes
                    .saturating_add(current.len())
                    .saturating_add(rev_del_bytes)
                    .saturating_add(text.len())
                    > TEXT_LIMIT
                {
                    return Err("OOXML_TEXT_LIMIT:10MiB".into());
                }
                current.push_str(&text);
                if rev_depth > 0
                    && let Some(last) = revision_records.last_mut()
                {
                    last.text.push_str(&text);
                }
            }
            // del 修订文本：正文不计（终态口径），修订明细计入（审阅通道），同时纳入 TEXT_LIMIT 预算
            Event::Text(e) if in_del_text => {
                let text = quick_xml::escape::unescape(e.as_ref()).map_err(|e| e.to_string())?;
                if bytes
                    .saturating_add(current.len())
                    .saturating_add(rev_del_bytes)
                    .saturating_add(text.len())
                    > TEXT_LIMIT
                {
                    return Err("OOXML_TEXT_LIMIT:10MiB".into());
                }
                rev_del_bytes = rev_del_bytes.saturating_add(text.len());
                if rev_depth > 0
                    && let Some(last) = revision_records.last_mut()
                {
                    last.text.push_str(&text);
                }
            }
            Event::GeneralRef(e) if in_del_text => {
                let text = crate::ooxml::resolve_ref(e.as_ref())?;
                if bytes
                    .saturating_add(current.len())
                    .saturating_add(rev_del_bytes)
                    .saturating_add(text.len())
                    > TEXT_LIMIT
                {
                    return Err("OOXML_TEXT_LIMIT:10MiB".into());
                }
                rev_del_bytes = rev_del_bytes.saturating_add(text.len());
                if rev_depth > 0
                    && let Some(last) = revision_records.last_mut()
                {
                    last.text.push_str(&text);
                }
            }
            Event::CData(e) if in_del_text => {
                let text = e.as_ref();
                if bytes
                    .saturating_add(current.len())
                    .saturating_add(rev_del_bytes)
                    .saturating_add(text.len())
                    > TEXT_LIMIT
                {
                    return Err("OOXML_TEXT_LIMIT:10MiB".into());
                }
                rev_del_bytes = rev_del_bytes.saturating_add(text.len());
                if rev_depth > 0
                    && let Some(last) = revision_records.last_mut()
                {
                    last.text.push_str(text);
                }
            }
            Event::GeneralRef(e) if in_text => {
                let text = crate::ooxml::resolve_ref(e.as_ref())?;
                if bytes
                    .saturating_add(current.len())
                    .saturating_add(rev_del_bytes)
                    .saturating_add(text.len())
                    > TEXT_LIMIT
                {
                    return Err("OOXML_TEXT_LIMIT:10MiB".into());
                }
                current.push_str(&text);
                if rev_depth > 0
                    && let Some(last) = revision_records.last_mut()
                {
                    last.text.push_str(&text);
                }
            }
            Event::CData(e) if in_text => {
                let text = e.as_ref();
                if bytes
                    .saturating_add(current.len())
                    .saturating_add(rev_del_bytes)
                    .saturating_add(text.len())
                    > TEXT_LIMIT
                {
                    return Err("OOXML_TEXT_LIMIT:10MiB".into());
                }
                current.push_str(text);
                if rev_depth > 0
                    && let Some(last) = revision_records.last_mut()
                {
                    last.text.push_str(text);
                }
            }
            Event::End(e) => match e.local_name().as_ref() {
                "t" => in_text = false,
                "delText" => in_del_text = false,
                "p" if !in_row => {
                    in_p = false;
                    let raw = std::mem::take(&mut current);
                    if let Ok(level) = heading.parse::<u8>()
                        && (1..=9).contains(&level)
                    {
                        style_headings.push(LegacyHeading {
                            line: lines.len() + 1,
                            level: level.min(6),
                            text: raw.clone(),
                        });
                    }
                    let line = if with_headings && !heading.is_empty() {
                        format!("H{heading} {raw}")
                    } else {
                        raw
                    };
                    push_line(&mut lines, &mut bytes, line)?;
                }
                "p" => {
                    in_p = false;
                    // 表格单元格段落不独立成行（口径：单元格内段落以
                    // 换行连接，整行文本在 End(tr) 落地）
                }
                "ins" | "del" => rev_depth = rev_depth.saturating_sub(1),
                "tr" => {
                    in_row = false;
                    let line = std::mem::take(&mut current);
                    push_line(&mut lines, &mut bytes, line)?;
                }
                _ => {}
            },
            _ => {}
        }
        if revision_records.len() > REVISION_LIMIT {
            return Err("DOCX_REVISION_LIMIT:10000".into());
        }
        // 记账口径：push_line 已把每行 24B String 头计入 bytes——此处补当前段缓冲与删除修订文本，
        // 不得再加 lines.len()*24（双重记账会使有效上限随行数收紧）。
        if bytes
            .saturating_add(current.len())
            .saturating_add(rev_del_bytes)
            > TEXT_LIMIT
        {
            return Err("OOXML_TEXT_LIMIT:10MiB".into());
        }
        Ok(())
    })?;
    let total_chars = lines.iter().map(|s| s.chars().count()).sum();
    Ok((
        Document {
            lines,
            total_chars,
            revisions,
            revision_records,
        },
        style_headings,
    ))
}

fn push_line(lines: &mut Vec<String>, bytes: &mut usize, line: String) -> Result<()> {
    *bytes += line.len() + std::mem::size_of::<String>();
    if *bytes > TEXT_LIMIT {
        return Err("OOXML_TEXT_LIMIT:10MiB".into());
    }
    lines.push(line);
    Ok(())
}

/// 扩围附加段：页眉/页脚/脚注/批注（各以 ◇ 分节头行起始，段落口径同正文）
fn append_scoped(zip: &mut Package, doc: &mut Document) -> Result<()> {
    let mut names: Vec<(String, &'static str)> = Vec::new();
    for name in zip.file_names() {
        let name = name.map_err(|e| e.to_string())?;
        let label = if name.starts_with("word/header") && name.ends_with(".xml") {
            "页眉"
        } else if name.starts_with("word/footer") && name.ends_with(".xml") {
            "页脚"
        } else if name == "word/footnotes.xml" {
            "脚注"
        } else if name == "word/comments.xml" {
            "批注"
        } else {
            continue;
        };
        if names.len() >= 32 {
            return Err("DOCX_SCOPE_LIMIT:32".into());
        }
        names.push((name.to_string(), label));
    }
    // 分节顺序：页眉 → 页脚 → 脚注 → 批注（文档语义序，同组内按名稳定排序）
    let rank = |l: &str| match l {
        "页眉" => 0,
        "页脚" => 1,
        "脚注" => 2,
        _ => 3,
    };
    names.sort_by(|a, b| (rank(a.1), &a.0).cmp(&(rank(b.1), &b.0)));
    // 初始记账与 push_line 同口径（行内容 + String 头）：不能只记内容长度，
    // 否则扩围预算会比正文路径松 lines.len()×24B
    let mut bytes: usize = doc
        .lines
        .iter()
        .map(|l| l.len() + std::mem::size_of::<String>())
        .sum();
    for (name, label) in names {
        let head = format!("\u{25C7} {label}: {name}");
        push_line(&mut doc.lines, &mut bytes, head)?;
        let mut current = String::new();
        let mut in_text = false;
        let mut started = false;
        xml(zip, &name, 16 * 1024 * 1024, |event| {
            match event {
                Event::Start(e) | Event::Empty(e) => match e.local_name().as_ref() {
                    "p" => {
                        if started {
                            let line = std::mem::take(&mut current);
                            push_line(&mut doc.lines, &mut bytes, line)?;
                        }
                        started = true;
                    }
                    "t" => in_text = true,
                    "tab" => current.push('\t'),
                    "br" | "cr" => current.push('\n'),
                    _ => {}
                },
                Event::Text(e) if in_text => current
                    .push_str(&quick_xml::escape::unescape(e.as_ref()).map_err(|e| e.to_string())?),
                Event::GeneralRef(e) if in_text => {
                    current.push_str(&crate::ooxml::resolve_ref(e.as_ref())?)
                }
                Event::CData(e) if in_text => current.push_str(e.as_ref()),
                Event::End(e) if e.local_name().as_ref() == "t" => in_text = false,
                _ => {}
            }
            if bytes + current.len() > TEXT_LIMIT {
                return Err("OOXML_TEXT_LIMIT:10MiB".into());
            }
            Ok(())
        })?;
        if started && !current.is_empty() {
            push_line(&mut doc.lines, &mut bytes, std::mem::take(&mut current))?;
        }
    }
    doc.total_chars = doc.lines.iter().map(|s| s.chars().count()).sum();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn paragraphs_tables_breaks() {
        let p = fixture(
            &[(
                "word/document.xml",
                "<w:document xmlns:w='w'><w:p><w:r><w:t>A&amp;</w:t><w:t>B</w:t><w:tab/><w:t>C</w:t><w:br/><w:t>D</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:t>X</w:t></w:p></w:tc><w:tc><w:p><w:t>Y</w:t></w:p></w:tc></w:tr></w:tbl></w:document>",
            )],
            "paragraphs.docx",
        );
        assert_eq!(open(&p).unwrap().lines, ["A&B\tC\nD", "X\tY"]);
    }
    #[test]
    fn revision_records_carry_author_date_and_text() {
        // ins/del 明细（作者/时间/文本按出现序）；主提取口径不变
        let p = fixture(
            &[(
                "word/document.xml",
                "<w:document xmlns:w='w'><w:p><w:ins w:author='张三' w:date='2026-11-01T10:00:00Z'><w:r><w:t>新增</w:t></w:r></w:ins><w:del w:author='李四' w:date='2026-11-02T11:00:00Z'><w:r><w:delText>旧文</w:delText></w:r></w:del></w:p></w:document>",
            )],
            "rev-detail.docx",
        );
        let doc = open(&p).unwrap();
        assert_eq!(doc.lines, ["新增"]);
        assert!(doc.revisions);
        assert_eq!(
            doc.revision_records,
            vec![
                RevisionRecord {
                    kind: "ins".into(),
                    author: "张三".into(),
                    date: "2026-11-01T10:00:00Z".into(),
                    text: "新增".into()
                },
                RevisionRecord {
                    kind: "del".into(),
                    author: "李四".into(),
                    date: "2026-11-02T11:00:00Z".into(),
                    text: "旧文".into()
                },
            ]
        );
        // delText 不进正文，但也不进修订文本（修订文本只取修订元素内 w:t；del 通道
        // 的 delText 主提取丢弃——既定口径；del 明细文本经 delText 计入由下方专测）
    }
    #[test]
    fn del_revision_text_via_deltext() {
        // del 明细文本应取 w:delText（修订删除的内容才是审阅要看的）；正文不含
        let p = fixture(
            &[(
                "word/document.xml",
                "<w:document xmlns:w='w'><w:p><w:del w:author='a' w:date='d'><w:r><w:delText>删除&amp;内容<![CDATA[<x>]]></w:delText></w:r></w:del></w:p></w:document>",
            )],
            "rev-del.docx",
        );
        let doc = open(&p).unwrap();
        assert_eq!(doc.lines, [""]);
        assert_eq!(doc.revision_records[0].text, "删除&内容<x>");
    }
    #[test]
    fn heading_prefix_and_extended_scope() {
        // 扩围（默认关）：关=与基础投影逐字节一致；开=H 前缀 + ◇ 附加段
        let doc_xml = "<w:document xmlns:w='w'><w:p><w:pPr><w:pStyle w:val='Heading1'/></w:pPr><w:r><w:t>标题一</w:t></w:r></w:p><w:p><w:r><w:t>正文</w:t></w:r></w:p></w:document>";
        let p = fixture(
            &[
                ("word/document.xml", doc_xml),
                (
                    "word/header1.xml",
                    "<w:hdr xmlns:w='w'><w:p><w:r><w:t>页眉文字</w:t></w:r></w:p></w:hdr>",
                ),
                (
                    "word/comments.xml",
                    "<w:comments xmlns:w='w'><w:comment><w:p><w:r><w:t>批注一句</w:t></w:r></w:p></w:comment></w:comments>",
                ),
            ],
            "scope.docx",
        );
        let plain = open(&p).unwrap();
        assert_eq!(plain.lines, ["标题一", "正文"], "默认关：批 1 口径不变");
        let ext = open_with_scope(&p, true).unwrap();
        assert_eq!(
            ext.lines,
            [
                "H1 标题一",
                "正文",
                "\u{25C7} 页眉: word/header1.xml",
                "页眉文字",
                "\u{25C7} 批注: word/comments.xml",
                "批注一句",
            ]
        );
    }
    #[test]
    fn odt_text_projection() {
        // odt → content.xml 段落行投影（tab/换行/空格串展开；revisions 恒 false）
        let p = fixture(
            &[
                ("mimetype", "application/vnd.oasis.opendocument.text"),
                (
                    "META-INF/manifest.xml",
                    "<manifest:manifest xmlns:manifest='urn:oasis:names:tc:opendocument:xmlns:manifest:1.0' manifest:version='1.2'><manifest:file-entry manifest:full-path='/' manifest:media-type='application/vnd.oasis.opendocument.text'/><manifest:file-entry manifest:full-path='content.xml' manifest:media-type='text/xml'/></manifest:manifest>",
                ),
                (
                    "content.xml",
                    "<office:document-content xmlns:office='urn:oasis:names:tc:opendocument:xmlns:office:1.0' xmlns:text='urn:oasis:names:tc:opendocument:xmlns:text:1.0'><office:body><office:text><text:h>标题</text:h><text:p>第一段<text:tab/>后</text:p><text:p>换行<text:line-break/>第二行</text:p><text:p>空<text:s text:c='3'/>格</text:p></office:text></office:body></office:document-content>",
                ),
            ],
            "doc.odt",
        );
        let doc = open(&p).unwrap();
        assert_eq!(doc.lines, ["标题", "第一段\t后", "换行\n第二行", "空   格"]);
        assert!(!doc.revisions);
        assert!(doc.revision_records.is_empty());
    }
    #[test]
    fn pptx_slide_text_projection() {
        // pptx → slides 的 a:p 段落（a:t 连接）；幻灯片头行按数字序
        let mk = |tag: &str| {
            crate::ooxml::fixture(
                &[
                    (
                        "[Content_Types].xml",
                        "<Types xmlns='http://schemas.openxmlformats.org/package/2006/content-types'><Default Extension='xml' ContentType='application/xml'/></Types>",
                    ),
                    (
                        "ppt/slides/slide2.xml",
                        &format!(
                            "<p:sld xmlns:a='a' xmlns:p='p'><p:txBody><a:p><a:r><a:t>第二页 {tag}</a:t></a:r></a:p><a:p><a:r><a:t>附句</a:t></a:r></a:p></p:txBody></p:sld>"
                        ),
                    ),
                    (
                        "ppt/slides/slide10.xml",
                        "<p:sld xmlns:a='a' xmlns:p='p'><p:txBody><a:p><a:r><a:t>第十页</a:t></a:r></a:p></p:txBody></p:sld>",
                    ),
                    (
                        "ppt/slides/slide1.xml",
                        "<p:sld xmlns:a='a' xmlns:p='p'><p:txBody><a:p><a:r><a:t>第一页</a:t></a:r></a:p></p:txBody></p:sld>",
                    ),
                ],
                "deck.pptx",
            )
        };
        let doc = open(&mk("v1")).unwrap();
        assert_eq!(
            doc.lines,
            [
                "\u{25C7} \u{5E7B}\u{706F}\u{7247} 1",
                "第一页",
                "\u{25C7} \u{5E7B}\u{706F}\u{7247} 2",
                "第二页 v1",
                "附句",
                "\u{25C7} \u{5E7B}\u{706F}\u{7247} 10",
                "第十页",
            ],
            "slide10 排在 slide2 之后（数字序非字典序）"
        );
        // 确定性：同内容重开逐字节一致
        assert_eq!(open(&mk("v1")).unwrap().lines, doc.lines);
        // 改一处：恰好一处差异（对比投影判据）
        let mut other = open(&mk("v2")).unwrap();
        assert_ne!(other.lines[3], doc.lines[3]);
        other.lines[3] = doc.lines[3].clone();
        assert_eq!(other.lines, doc.lines);
    }

    #[test]
    fn pptx_slide_limit_boundary() {
        // 差一边界：恰好 512 页可开，第 513 页 PPTX_SLIDE_LIMIT 哨兵；
        // 不能「收集 <512 + 循环后 >=512 报错」，否则 512 页 deck 也被拒
        let deck = |n: u32| {
            let entries: Vec<(String, String)> = (1..=n)
                .map(|i| {
                    (
                        format!("ppt/slides/slide{i}.xml"),
                        format!(
                            "<p:sld xmlns:a='a' xmlns:p='p'><p:txBody><a:p><a:r><a:t>s{i}</a:t></a:r></a:p></p:txBody></p:sld>"
                        ),
                    )
                })
                .collect();
            let refs: Vec<(&str, &str)> = entries
                .iter()
                .map(|(a, b)| (a.as_str(), b.as_str()))
                .collect();
            crate::ooxml::fixture(&refs, "limit.pptx")
        };
        let ok = open(&deck(512)).unwrap();
        assert_eq!(ok.lines.len(), 1024, "512 页 = 512 头行 + 512 段落行");
        assert!(
            ok.lines
                .contains(&"\u{25C7} \u{5E7B}\u{706F}\u{7247} 512".to_string())
        );
        assert_eq!(open(&deck(513)).err().unwrap(), "PPTX_SLIDE_LIMIT:512");
    }

    #[test]
    fn legacy_doc_extraction_via_rwml() {
        // rwml 0.1.5 语料夹具（MIT，fixtures/README.md 记录来源）：嵌套表格 →
        // 段落/单元格行投影；同文件二次提取逐字节一致（确定性）
        let bytes = include_bytes!("fixtures/nested_tables.doc");
        let dir = std::env::temp_dir().join("ZiEdit-legacy-doc");
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("nested.doc");
        std::fs::write(&p, bytes).unwrap();
        let path = p.to_string_lossy().into_owned();
        let doc = open(&path).unwrap();
        assert!(
            doc.lines.contains(&"Outer cell text".to_string()),
            "got {:?}",
            doc.lines
        );
        assert!(doc.lines.contains(&"Inner cell text".to_string()));
        assert!(!doc.revisions);
        assert!(doc.revision_records.is_empty());
        let again = open(&path).unwrap();
        assert_eq!(doc.lines, again.lines, "确定性");
        // 敌意：非 OLE 内容 → 类型化 DOC_OPEN 错误（真机实测）
        let bad = dir.join("bad.doc");
        std::fs::write(&bad, b"garbage not ole").unwrap();
        let err = open(bad.to_str().unwrap()).err().unwrap();
        assert!(err.starts_with("DOC_OPEN:"), "{err}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn revision_marks_set_flag_but_extraction_stays_final_state() {
        // w:ins 内文本计入正文（终态），w:delText 不计（local_name 非 t）；
        // 出现 ins/del 即置 revisions 标志。
        let p = fixture(
            &[(
                "word/document.xml",
                "<w:document xmlns:w='w'><w:p><w:ins><w:r><w:t>kept</w:t></w:r></w:ins><w:del><w:r><w:delText>gone</w:delText></w:r></w:del></w:p></w:document>",
            )],
            "revisions.docx",
        );
        let doc = open(&p).unwrap();
        assert_eq!(doc.lines, ["kept"]);
        assert!(doc.revisions);
        assert!(doc.info().revisions);
        // 无修订文档：标志为 false
        let clean = fixture(
            &[(
                "word/document.xml",
                "<w:document xmlns:w='w'><w:p><w:r><w:t>plain</w:t></w:r></w:p></w:document>",
            )],
            "clean.docx",
        );
        assert!(!open(&clean).unwrap().revisions);
    }
    #[test]
    fn near_limit_corpus_not_double_counted() {
        // 12 万段 × 50B（实际记账 ≈8.9MiB，含每行 24B String 头）
        // 必须通过——循环级守卫若重复加 lines.len()*24，有效上限随行数收紧而误判超限。
        let mut xml = String::with_capacity(8 << 20);
        xml.push_str("<w:document xmlns:w='w'>");
        for i in 0..120_000u32 {
            xml.push_str(&format!(
                "<w:p><w:r><w:t>para {i:06} \u{2014}\u{2014}\u{2014} padding text to body size</w:t></w:r></w:p>"
            ));
        }
        xml.push_str("</w:document>");
        let p = fixture(&[("word/document.xml", &xml)], "near-limit.docx");
        let doc = open(&p).unwrap();
        assert_eq!(doc.lines.len(), 120_000);
    }

    #[test]
    fn legacy_outline_extension_and_sources() {
        assert_eq!(
            legacy_outline_extract("notes.docx").unwrap_err(),
            LEGACY_OUTLINE_UNSUPPORTED
        );
        assert_eq!(
            legacy_outline_extract("deck.pptx").unwrap_err(),
            LEGACY_OUTLINE_UNSUPPORTED
        );
        assert_eq!(
            legacy_outline_extract("plain.txt").unwrap_err(),
            LEGACY_OUTLINE_UNSUPPORTED
        );

        let odt = fixture(
            &[
                ("mimetype", "application/vnd.oasis.opendocument.text"),
                (
                    "content.xml",
                    "<office:document-content xmlns:text='urn:oasis:names:tc:opendocument:xmlns:text:1.0'><office:body><office:text><text:h text:outline-level='2'>第二节</text:h><text:p>正文</text:p><text:h text:outline-level='9'>过深</text:h><text:h>缺省一级</text:h></office:text></office:body></office:document-content>",
                ),
            ],
            "outline.odt",
        );
        let styled = legacy_outline_extract(&odt).unwrap();
        assert_eq!(styled.source, "style");
        assert!(!styled.truncated);
        assert_eq!(
            styled.headings,
            vec![
                LegacyHeading {
                    line: 1,
                    level: 2,
                    text: "第二节".into()
                },
                LegacyHeading {
                    line: 3,
                    level: 6,
                    text: "过深".into()
                },
                LegacyHeading {
                    line: 4,
                    level: 1,
                    text: "缺省一级".into()
                },
            ]
        );
        assert_eq!(
            open(&odt).unwrap().lines,
            ["第二节", "正文", "过深", "缺省一级"],
            "大纲提取不得改 odt 投影行"
        );

        let wps = fixture(
            &[(
                "word/document.xml",
                "<w:document xmlns:w='w'><w:p><w:pPr><w:pStyle w:val='Heading1'/></w:pPr><w:r><w:t>标题</w:t></w:r></w:p><w:p><w:r><w:t>第一章 不应进样式大纲</w:t></w:r></w:p><w:p><w:pPr><w:pStyle w:val='Heading2'/></w:pPr><w:r><w:t>第二节</w:t></w:r></w:p></w:document>",
            )],
            "outline.wps",
        );
        let wps_outline = legacy_outline_extract(&wps).unwrap();
        assert_eq!(wps_outline.source, "style");
        assert_eq!(
            wps_outline.headings,
            vec![
                LegacyHeading {
                    line: 1,
                    level: 1,
                    text: "标题".into()
                },
                LegacyHeading {
                    line: 3,
                    level: 2,
                    text: "第二节".into()
                },
            ]
        );
        assert_eq!(
            open(&wps).unwrap().lines,
            ["标题", "第一章 不应进样式大纲", "第二节"],
            "wps 旁表不得给投影加 H 前缀"
        );
    }

    #[test]
    fn legacy_outline_heuristic_positive_and_negative() {
        let mut xml =
            String::from("<office:document-content xmlns:text='t'><office:body><office:text>");
        let paras = [
            "",
            "第一章 总则",
            "这是正文。",
            "",
            "1.2 范围",
            "承接句",
            "1.2 夹在非空段之间",
            "还有下文",
            "",
            "第二章 结尾句。",
            "Chapter 2 Scope",
            "",
            "（一）定义",
            "一、范围",
            "",
            "1.2.3 细项",
            "1.2.3.4 层级过多",
            "",
            &format!("第1章 {}", "长".repeat(61)),
        ];
        for text in paras {
            xml.push_str("<text:p>");
            xml.push_str(&text.replace('&', "&amp;").replace('<', "&lt;"));
            xml.push_str("</text:p>");
        }
        xml.push_str("</office:text></office:body></office:document-content>");
        let path = fixture(&[("content.xml", &xml)], "heuristic.odt");
        let outline = legacy_outline_extract(&path).unwrap();
        let projected = open(&path).unwrap();
        assert_eq!(projected.lines, paras, "heuristic fixture projection");
        assert_eq!(outline.source, "heuristic");
        let titles: Vec<_> = outline
            .headings
            .iter()
            .map(|h| (h.line, h.level, h.text.as_str()))
            .collect();
        assert_eq!(
            titles,
            vec![
                (2, 1, "第一章 总则"),
                (5, 2, "1.2 范围"),
                (11, 1, "Chapter 2 Scope"),
                (13, 3, "（一）定义"),
                (14, 2, "一、范围"),
                (16, 3, "1.2.3 细项"),
            ]
        );
        for heading in &outline.headings {
            assert_eq!(projected.lines[heading.line - 1], heading.text);
        }
    }

    #[test]
    fn legacy_outline_caps_at_5000() {
        let mut xml = String::from("<w:document xmlns:w='w'>");
        for i in 1..=5_001 {
            xml.push_str(&format!(
                "<w:p><w:pPr><w:pStyle w:val='Heading1'/></w:pPr><w:r><w:t>H{i}</w:t></w:r></w:p>"
            ));
        }
        xml.push_str("</w:document>");
        let path = fixture(&[("word/document.xml", &xml)], "many.wps");
        let outline = legacy_outline_extract(&path).unwrap();
        assert!(outline.truncated);
        assert_eq!(outline.headings.len(), LEGACY_OUTLINE_LIMIT);
        assert_eq!(outline.headings[0].text, "H1");
        assert_eq!(outline.headings[4999].text, "H5000");
        assert_eq!(
            open(&path).unwrap().lines.len(),
            5_001,
            "截断只作用于大纲，不截投影"
        );
    }

    #[test]
    fn legacy_doc_headings_align_to_projection_lines() {
        let lines = ["前言", "第一章 总则", "正文", "1.2 范围"];
        let paras = vec![
            ("页眉".into(), Some(1)),
            ("前言".into(), None),
            ("第一章 总则".into(), Some(1)),
            ("正文".into(), None),
            ("1.2 范围".into(), Some(9)),
            ("对不上".into(), Some(2)),
        ];
        let aligned = align_heading_lines(
            &lines.iter().map(|s| (*s).to_string()).collect::<Vec<_>>(),
            &paras,
        );
        assert_eq!(
            aligned,
            vec![
                LegacyHeading {
                    line: 2,
                    level: 1,
                    text: "第一章 总则".into()
                },
                LegacyHeading {
                    line: 4,
                    level: 6,
                    text: "1.2 范围".into()
                },
            ]
        );

        let bytes = include_bytes!("fixtures/nested_tables.doc");
        let dir = std::env::temp_dir().join("ZiEdit-legacy-outline");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("nested.doc");
        std::fs::write(&path, bytes).unwrap();
        let path = path.to_string_lossy().into_owned();
        let outline = legacy_outline_extract(&path).unwrap();
        let projected = open(&path).unwrap();
        assert!(outline.headings.len() <= LEGACY_OUTLINE_LIMIT);
        for heading in &outline.headings {
            assert_eq!(projected.lines[heading.line - 1], heading.text);
            assert!((1..=6).contains(&heading.level));
        }
        let bad = dir.join("bad.doc");
        std::fs::write(&bad, b"garbage not ole").unwrap();
        assert!(
            legacy_outline_extract(bad.to_str().unwrap())
                .unwrap_err()
                .starts_with("DOC_OPEN:")
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `.doc` 单次读盘 + 单次 rwml::Document 解析：投影行与 docxLines（open）同源逐字节一致，
    /// 大纲与两步解析（extract_text + Document::open）逐项一致；敌意样本类型化报错不 panic。
    #[test]
    fn legacy_doc_opens_once_with_model() {
        let bytes = include_bytes!("fixtures/nested_tables.doc");
        let dir = std::env::temp_dir().join("ZiEdit-legacy-once");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("once.doc");
        std::fs::write(&path, bytes).unwrap();
        let path = path.to_string_lossy().into_owned();
        let (doc, rw) = open_legacy_doc_once(&path).unwrap();
        assert_eq!(
            doc.lines,
            open(&path).unwrap().lines,
            "投影行与 docxLines 同源"
        );
        assert!(doc.total_chars > 0);
        // 同一文档对象的模型可构建，且每个非空段落文本都出现在投影行中（同源证据）
        let paras = model_paragraphs(&rw.model()).unwrap();
        assert!(!paras.is_empty());
        for (text, _) in &paras {
            assert!(
                text.is_empty() || doc.lines.iter().any(|l| l.contains(text.as_str())),
                "模型段落 {text:?} 必在投影行中"
            );
        }
        // 两步解析参考（对照用的两遍解析形态）
        let reference = {
            let projected = legacy_lines(&rwml::extract_text(bytes).unwrap()).unwrap();
            let paras = model_paragraphs(&rwml::Document::open(bytes).unwrap().model()).unwrap();
            if paras.iter().any(|(_, level)| level.is_some()) {
                cap_outline(align_heading_lines(&projected.lines, &paras), "style")
            } else {
                from_heuristic(&projected.lines)
            }
        };
        let outline = outline_doc(&path).unwrap();
        assert_eq!(outline, reference, "单次解析的大纲与两步解析逐项一致");
        assert!(matches!(
            outline.source.as_str(),
            "style" | "heuristic" | "none"
        ));
        for heading in &outline.headings {
            assert_eq!(
                doc.lines[heading.line - 1],
                heading.text,
                "标题行与投影对齐"
            );
        }
        // 敌意样本：单次入口类型化报错，不 panic
        let bad = dir.join("bad.doc");
        std::fs::write(&bad, b"garbage not ole").unwrap();
        assert!(
            open_legacy_doc_once(bad.to_str().unwrap())
                .err()
                .expect("敌意样本必须报错")
                .starts_with("DOC_OPEN:")
        );
        // 可索引文本判据（与 rwml::extract_text 同口径）
        assert!(!has_indexable_text(""), "空文本不可索引");
        assert!(!has_indexable_text("!!! ..."), "纯标点不可索引");
        assert!(has_indexable_text("123"));
        assert!(has_indexable_text("中文"));
        assert!(has_indexable_text("\u{AC00}"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn extraction_limit_is_explicit() {
        let text = format!(
            "<document><p><t>{}</t></p></document>",
            "a".repeat(TEXT_LIMIT + 1)
        );
        let p = fixture(&[("word/document.xml", &text)], "limit.docx");
        assert!(open(&p).err().unwrap().contains("TEXT_LIMIT"));
    }

    /// ODT 单个未闭合段落内含数万 `<text:s text:c="1000"/>` 空格展开，必须在展开前即时触顶
    #[test]
    fn odf_unclosed_paragraph_space_expansion_hits_text_limit() {
        let mut xml = String::from(
            "<office:document-content xmlns:office='urn:oasis:names:tc:opendocument:xmlns:office:1.0' xmlns:text='urn:oasis:names:tc:opendocument:xmlns:text:1.0'><office:body><office:text><text:p>",
        );
        // 10_500 * 1000 = 10_500_000 空格 > TEXT_LIMIT (10 MiB)，且段落故意不闭合
        for _ in 0..10_500 {
            xml.push_str("<text:s text:c='1000'/>");
        }
        let p = fixture(
            &[
                ("mimetype", "application/vnd.oasis.opendocument.text"),
                ("content.xml", &xml),
            ],
            "unclosed-spaces.odt",
        );
        assert_eq!(open(&p).err().unwrap(), "OOXML_TEXT_LIMIT:10MiB");
    }

    /// DOCX `<w:delText>` 删除修订文本同样计入 `TEXT_LIMIT` 总预算
    #[test]
    fn docx_del_text_counts_toward_text_limit() {
        let mut xml = String::from(
            "<w:document xmlns:w='w'><w:p><w:del w:author='a' w:date='d'><w:r><w:delText>",
        );
        xml.push_str(&"x".repeat(TEXT_LIMIT + 16));
        xml.push_str("</w:delText></w:r></w:del></w:p></w:document>");
        let p = fixture(&[("word/document.xml", &xml)], "deltext-limit.docx");
        assert_eq!(open(&p).err().unwrap(), "OOXML_TEXT_LIMIT:10MiB");
    }

    /// 旧版 `.doc` 嵌套表格递归深度上限 `MAX_TABLE_NESTING = 32`，超限返回可读错误而非栈溢出
    #[test]
    fn legacy_doc_deep_table_nesting_is_rejected_without_stack_overflow() {
        fn nested_model(levels: usize) -> rwml::DocModel {
            let mut inner = vec![rwml::Block::Paragraph(rwml::Paragraph::default())];
            for _ in 0..levels {
                let cell = rwml::Cell {
                    blocks: inner,
                    ..rwml::Cell::default()
                };
                let row = rwml::Row { cells: vec![cell] };
                let table = rwml::Table {
                    rows: vec![row],
                    ..rwml::Table::default()
                };
                inner = vec![rwml::Block::Table(table)];
            }
            rwml::DocModel {
                blocks: inner,
                ..rwml::DocModel::default()
            }
        }

        // 恰好 32 层嵌套表格放行，第 33 层触发显式哨兵
        assert!(model_paragraphs(&nested_model(MAX_TABLE_NESTING)).is_ok());
        assert_eq!(
            model_paragraphs(&nested_model(MAX_TABLE_NESTING + 1)).unwrap_err(),
            "DOC_NESTING_LIMIT:32"
        );
    }
}
