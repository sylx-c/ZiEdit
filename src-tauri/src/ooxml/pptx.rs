//! 演示文稿结构化提取。既有 `docx::open_pptx` 纯文本通道不在这里，也不改它。
//! 本模块只服务幻灯片卡片：演示顺序、标题、要点、表格、图片引用、备注与隐藏页。
use super::{
    BoundedReader, Package, Result, STREAM_ENTRY_LIMIT, TEXT_LIMIT, attr, package, resolve_ref, xml,
};
use quick_xml::events::Event;
use serde::Serialize;

const SLIDE_LIMIT: usize = 512;
const SLIDE_XML_LIMIT: u64 = 16 * 1024 * 1024;
const BULLET_LIMIT: usize = 2000;
const TABLE_ROW_LIMIT: usize = 2000;
const TABLE_COL_LIMIT: usize = 100;
const IMAGE_LIMIT: usize = 128;
const NOTES_LIMIT: usize = 64 * 1024;
const PARA_LIMIT: usize = 32 * 1024;
const MEDIA_LIMIT: u64 = 16 * 1024 * 1024;
const EMU_16_9_W: u64 = 12_192_000;
const EMU_16_9_H: u64 = 6_858_000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Deck {
    pub slide_w: u64,
    pub slide_h: u64,
    pub slides: Vec<Slide>,
    pub ordered_by: &'static str,
    pub limits: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Slide {
    pub no: u32,
    pub title: String,
    pub subtitle: String,
    pub hidden: bool,
    pub bullets: Vec<Bullet>,
    pub table: Option<Vec<Vec<String>>>,
    pub images: Vec<ImageRef>,
    pub notes: String,
    pub limits: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Bullet {
    pub level: u8,
    pub text: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ImageRef {
    pub entry: String,
    pub mime: String,
    pub w: u32,
    pub h: u32,
    pub bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct Media {
    pub mime: String,
    pub bytes: Vec<u8>,
    pub w: u32,
    pub h: u32,
}

/// 打开演示文稿并提取结构化卡片。超限返回哨兵，不返回部分结果。
pub fn open(path: &str) -> Result<Deck> {
    super::reject_legacy_container(path)?;
    let mut zip = package(path)?;
    slides_from_package(&mut zip)
}

pub fn slides_from_package(zip: &mut Package) -> Result<Deck> {
    let mut limits = Vec::new();
    let (slide_w, slide_h) = page_size(zip);
    let (order, ordered_by) = slide_order(zip, &mut limits)?;
    if order.len() > SLIDE_LIMIT {
        return Err("PPTX_SLIDE_LIMIT:512".into());
    }
    let mut slides = Vec::with_capacity(order.len());
    let mut text_bytes = 0usize;
    for (index, name) in order.iter().enumerate() {
        let slide = extract_slide(zip, name, (index + 1) as u32, &mut text_bytes, &mut limits)?;
        slides.push(slide);
    }
    Ok(Deck {
        slide_w,
        slide_h,
        slides,
        ordered_by,
        limits,
    })
}

/// 读取单张包内图片。条目名独立校验，不信任调用方。
pub fn media(path: &str, entry: &str) -> Result<Media> {
    if !valid_media_entry(entry) {
        return Err("PPTX_MEDIA_INVALID".into());
    }
    let mut zip = package(path)?;
    let mut file = zip.by_name(entry).map_err(|e| e.to_string())?;
    if file.size() > MEDIA_LIMIT {
        return Err("PPTX_MEDIA_LIMIT:16MiB".into());
    }
    let mut bytes = Vec::new();
    std::io::Read::read_to_end(
        &mut std::io::Read::take(&mut file, MEDIA_LIMIT + 1),
        &mut bytes,
    )
    .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MEDIA_LIMIT {
        return Err("PPTX_MEDIA_LIMIT:16MiB".into());
    }
    let mime = sniff_mime(&bytes).ok_or_else(|| "PPTX_MEDIA_UNSUPPORTED".to_string())?;
    let (w, h) = image_size(&bytes);
    Ok(Media {
        mime: mime.into(),
        bytes,
        w,
        h,
    })
}

fn page_size(zip: &mut Package) -> (u64, u64) {
    let mut w = 0u64;
    let mut h = 0u64;
    let _ = xml(zip, "ppt/presentation.xml", SLIDE_XML_LIMIT, |event| {
        if let Event::Start(e) | Event::Empty(e) = event
            && e.local_name().as_ref() == "sldSz"
        {
            w = attr(&e, "cx")?.and_then(|s| s.parse().ok()).unwrap_or(0);
            h = attr(&e, "cy")?.and_then(|s| s.parse().ok()).unwrap_or(0);
        }
        Ok(())
    });
    if w == 0 {
        w = EMU_16_9_W;
    }
    if h == 0 {
        h = EMU_16_9_H;
    }
    (w, h)
}

fn slide_order(zip: &mut Package, limits: &mut Vec<String>) -> Result<(Vec<String>, &'static str)> {
    let rels = read_rels(zip, "ppt/_rels/presentation.xml.rels");
    let mut declared = Vec::new();
    let mut saw_list = false;
    let result = xml(zip, "ppt/presentation.xml", SLIDE_XML_LIMIT, |event| {
        if let Event::Start(e) | Event::Empty(e) = event
            && e.local_name().as_ref() == "sldId"
        {
            saw_list = true;
            if let Some(id) = attr(&e, "r:id").or(attr(&e, "id"))? {
                match rels.get(&id) {
                    Some(target) if valid_part(target) => declared.push(target.clone()),
                    _ => note(limits, "PPTX_REL_IGNORED"),
                }
            }
        }
        Ok(())
    });
    if saw_list && result.is_ok() && !declared.is_empty() {
        return Ok((declared, "presentation"));
    }
    let mut indexed = Vec::new();
    for name in zip.file_names() {
        let name = name.map_err(|e| e.to_string())?.to_string();
        if let Some(n) = name
            .strip_prefix("ppt/slides/slide")
            .and_then(|s| s.strip_suffix(".xml"))
            && n.parse::<u32>().is_ok()
        {
            indexed.push(name);
        }
    }
    indexed.sort_by_key(|name| {
        name.trim_start_matches("ppt/slides/slide")
            .trim_end_matches(".xml")
            .parse::<u32>()
            .unwrap_or(0)
    });
    if saw_list {
        note(limits, "PPTX_ORDER_FALLBACK");
    }
    Ok((indexed, "index"))
}

fn extract_slide(
    zip: &mut Package,
    name: &str,
    no: u32,
    text_bytes: &mut usize,
    deck_limits: &mut Vec<String>,
) -> Result<Slide> {
    if !valid_part(name) {
        note(deck_limits, "PPTX_REL_IGNORED");
        return Ok(empty_slide(no));
    }
    let rels = read_rels(zip, &rels_name(name));
    let mut slide = empty_slide(no);
    let mut title = String::new();
    let mut subtitle = String::new();
    let mut bullets = Vec::new();
    let mut table: Vec<Vec<String>> = Vec::new();
    let mut row: Vec<String> = Vec::new();
    let mut cell = String::new();
    let mut images = Vec::new();
    let mut image_ids = Vec::new();
    let mut current = String::new();
    let mut in_run = false;
    let mut in_para = false;
    let mut in_table = false;
    let mut level = 0u8;
    let mut ph = String::new();
    slide.hidden = slide_hidden(zip, name)?;
    xml(zip, name, SLIDE_XML_LIMIT, |event| {
        match event {
            Event::Start(e) | Event::Empty(e) => match e.local_name().as_ref() {
                "sp" => ph.clear(),
                "p" => {
                    in_para = true;
                    level = 0;
                    current.clear();
                }
                "t" if in_para => in_run = true,
                "br" | "cr" if in_para => current.push('\n'),
                "buFont" | "buChar" | "buAutoNum" => {}
                "ph" => ph = attr(&e, "type")?.unwrap_or_default(),
                "tr" => {
                    in_table = true;
                    row.clear();
                }
                "tc" if in_table => cell.clear(),
                "blip" => {
                    if let Some(id) = attr(&e, "r:embed")? {
                        image_ids.push(id);
                    }
                }
                "graphicFrame" if !in_table && attr(&e, "uri")?.as_deref() != Some("table") => {
                    note(&mut slide.limits, "PPTX_OBJECT_PLACEHOLDER");
                }
                "oleObj" | "chart" => note(&mut slide.limits, "PPTX_OBJECT_PLACEHOLDER"),
                _ => {
                    if let Some(lvl) = attr(&e, "lvl")? {
                        level = lvl.parse::<u8>().unwrap_or(0).min(8);
                    }
                }
            },
            Event::Text(e) if in_run => {
                let text =
                    quick_xml::escape::unescape(e.as_ref()).map_err(|err| err.to_string())?;
                push_bounded(&mut current, &text, PARA_LIMIT);
            }
            Event::GeneralRef(e) if in_run => {
                push_bounded(&mut current, &resolve_ref(e.as_ref())?, PARA_LIMIT);
            }
            Event::CData(e) if in_run => {
                push_bounded(&mut current, e.as_ref(), PARA_LIMIT);
            }
            Event::End(e) => match e.local_name().as_ref() {
                "t" => in_run = false,
                "p" if in_para => {
                    in_para = false;
                    let text = std::mem::take(&mut current);
                    *text_bytes += text.len();
                    if *text_bytes > TEXT_LIMIT {
                        return Err("OOXML_TEXT_LIMIT:10MiB".into());
                    }
                    if in_table {
                        if !cell.is_empty() && !text.is_empty() {
                            cell.push('\n');
                        }
                        push_bounded(&mut cell, &text, PARA_LIMIT);
                        return Ok(());
                    }
                    match ph.as_str() {
                        "title" | "ctrTitle" if title.is_empty() => title = text,
                        "subTitle" if subtitle.is_empty() => subtitle = text,
                        _ if !text.is_empty() => {
                            if bullets.len() < BULLET_LIMIT {
                                bullets.push(Bullet { level, text });
                            } else {
                                note(&mut slide.limits, "PPTX_BULLETS_LIMIT");
                            }
                        }
                        _ => {}
                    }
                }
                "tc" if in_table => {
                    if row.len() < TABLE_COL_LIMIT {
                        row.push(std::mem::take(&mut cell));
                    } else {
                        note(&mut slide.limits, "PPTX_TABLE_LIMIT");
                    }
                }
                "tr" if in_table => {
                    in_table = false;
                    if table.len() < TABLE_ROW_LIMIT {
                        table.push(std::mem::take(&mut row));
                    } else {
                        note(&mut slide.limits, "PPTX_TABLE_LIMIT");
                    }
                }
                _ => {}
            },
            _ => {}
        }
        Ok(())
    })?;
    if !table.is_empty() {
        let width = table.iter().map(Vec::len).max().unwrap_or(0);
        for line in &mut table {
            line.resize(width, String::new());
        }
        slide.table = Some(table);
    }
    for id in image_ids {
        push_image(&mut images, &mut slide.limits, rels.get(&id), zip);
    }
    slide.title = title;
    slide.subtitle = subtitle;
    slide.bullets = bullets;
    slide.images = images;
    slide.notes = read_notes(zip, &rels, text_bytes, &mut slide.limits)?;
    let _ = deck_limits;
    Ok(slide)
}

fn empty_slide(no: u32) -> Slide {
    Slide {
        no,
        title: String::new(),
        subtitle: String::new(),
        hidden: false,
        bullets: Vec::new(),
        table: None,
        images: Vec::new(),
        notes: String::new(),
        limits: Vec::new(),
    }
}

/// 仅解析到首个根 `<p:sld>` 起始标签即刻提前返回，停止解压整页 XML（消除双倍解压）。
fn slide_hidden(zip: &mut Package, name: &str) -> Result<bool> {
    let effective_limit = SLIDE_XML_LIMIT.min(STREAM_ENTRY_LIMIT);
    let entry = zip
        .by_name(name)
        .map_err(|e| format!("OOXML_ENTRY:{name}: {e}"))?;
    if entry.size() > effective_limit {
        return Err(format!("OOXML_XML_LIMIT:{name}"));
    }
    let bounded = BoundedReader::new(
        entry.take(effective_limit.saturating_add(1)),
        effective_limit,
    );
    let mut reader =
        quick_xml::Reader::from_reader(std::io::BufReader::with_capacity(4096, bounded));
    reader.config_mut().expand_empty_elements = true;
    let mut buf = Vec::new();
    let mut hidden = false;
    loop {
        let event = match reader.read_event_into(&mut buf) {
            Ok(ev) => ev,
            Err(e) => {
                if reader.get_ref().get_ref().exceeded() {
                    return Err(format!("OOXML_XML_LIMIT:{name}"));
                }
                return Err(format!("OOXML_XML:{e}"));
            }
        };
        match event {
            Event::Eof => break,
            Event::DocType(_) => return Err("OOXML_DTD_UNSUPPORTED".into()),
            Event::Start(e) | Event::Empty(e) => {
                if e.local_name().as_ref() == "sld" && attr(&e, "show")?.as_deref() == Some("0") {
                    hidden = true;
                }
                // 首个根元素起始标签解析完毕即刻中止，不再继续读取或解压整页 XML
                break;
            }
            _ => {}
        }
        buf.clear();
    }
    Ok(hidden)
}

fn push_image(
    images: &mut Vec<ImageRef>,
    limits: &mut Vec<String>,
    target: Option<&String>,
    zip: &mut Package,
) {
    let Some(target) = target else {
        note(limits, "PPTX_REL_IGNORED");
        return;
    };
    if !valid_media_entry(target) {
        note(limits, "PPTX_REL_IGNORED");
        return;
    }
    if images.len() >= IMAGE_LIMIT {
        note(limits, "PPTX_IMAGES_LIMIT");
        return;
    }
    let (bytes, mime, w, h) = match zip.by_name(target) {
        Ok(mut file) => {
            let size = file.size();
            let mut head = [0u8; 64];
            let n = file.read(&mut head).unwrap_or(0);
            let mime = sniff_mime(&head[..n]).unwrap_or("").to_string();
            let (width, height) = imagesize::blob_size(&head[..n])
                .map(|size| (size.width as u32, size.height as u32))
                .unwrap_or((0, 0));
            (size, mime, width, height)
        }
        Err(_) => (0, String::new(), 0, 0),
    };
    images.push(ImageRef {
        entry: target.clone(),
        mime,
        w,
        h,
        bytes,
    });
}

fn read_notes(
    zip: &mut Package,
    rels: &std::collections::HashMap<String, String>,
    text_bytes: &mut usize,
    limits: &mut Vec<String>,
) -> Result<String> {
    let Some(target) = rels
        .values()
        .find(|t| t.contains("/notesSlides/") || t.contains("notesSlide"))
    else {
        return Ok(String::new());
    };
    if !valid_part(target) {
        note(limits, "PPTX_REL_IGNORED");
        return Ok(String::new());
    }
    let mut notes = String::new();
    let mut in_run = false;
    xml(zip, target, SLIDE_XML_LIMIT, |event| {
        match event {
            Event::Start(e) | Event::Empty(e) if e.local_name().as_ref() == "t" => in_run = true,
            Event::Text(e) if in_run => {
                let text =
                    quick_xml::escape::unescape(e.as_ref()).map_err(|err| err.to_string())?;
                let before = notes.len();
                if notes.len() < NOTES_LIMIT && push_bounded(&mut notes, &text, NOTES_LIMIT) {
                    note(limits, "PPTX_NOTES_LIMIT");
                }
                *text_bytes = text_bytes.saturating_add(notes.len() - before);
                if *text_bytes > TEXT_LIMIT {
                    return Err("OOXML_TEXT_LIMIT:10MiB".into());
                }
            }
            Event::GeneralRef(e) if in_run => {
                let text = resolve_ref(e.as_ref())?;
                let before = notes.len();
                if notes.len() < NOTES_LIMIT && push_bounded(&mut notes, &text, NOTES_LIMIT) {
                    note(limits, "PPTX_NOTES_LIMIT");
                }
                *text_bytes = text_bytes.saturating_add(notes.len() - before);
                if *text_bytes > TEXT_LIMIT {
                    return Err("OOXML_TEXT_LIMIT:10MiB".into());
                }
            }
            Event::CData(e) if in_run => {
                let before = notes.len();
                if notes.len() < NOTES_LIMIT && push_bounded(&mut notes, e.as_ref(), NOTES_LIMIT) {
                    note(limits, "PPTX_NOTES_LIMIT");
                }
                *text_bytes = text_bytes.saturating_add(notes.len() - before);
                if *text_bytes > TEXT_LIMIT {
                    return Err("OOXML_TEXT_LIMIT:10MiB".into());
                }
            }
            Event::End(e) if e.local_name().as_ref() == "t" => {
                in_run = false;
                if !notes.is_empty() && !notes.ends_with('\n') {
                    notes.push('\n');
                    *text_bytes = text_bytes.saturating_add(1);
                    if *text_bytes > TEXT_LIMIT {
                        return Err("OOXML_TEXT_LIMIT:10MiB".into());
                    }
                }
            }
            _ => {}
        }
        Ok(())
    })?;
    Ok(notes.trim_end_matches('\n').to_string())
}

fn read_rels(zip: &mut Package, name: &str) -> std::collections::HashMap<String, String> {
    let mut map = std::collections::HashMap::new();
    let base = name.rsplit_once('/').map(|(dir, _)| dir).unwrap_or("");
    let _ = xml(zip, name, SLIDE_XML_LIMIT, |event| {
        if let Event::Start(e) | Event::Empty(e) = event
            && e.local_name().as_ref() == "Relationship"
            && let (Some(id), Some(target)) = (attr(&e, "Id")?, attr(&e, "Target")?)
        {
            let resolved = resolve_target(base, &target);
            if valid_part(&resolved) {
                map.insert(id, resolved);
            }
        }
        Ok(())
    });
    map
}

fn rels_name(part: &str) -> String {
    match part.rsplit_once('/') {
        Some((dir, file)) => format!("{dir}/_rels/{file}.rels"),
        None => format!("_rels/{part}.rels"),
    }
}

fn resolve_target(base: &str, target: &str) -> String {
    if target.starts_with('/') {
        return target.trim_start_matches('/').to_string();
    }
    let mut parts: Vec<&str> = base.split('/').filter(|s| !s.is_empty()).collect();
    if !parts.is_empty() {
        parts.pop();
    }
    for seg in target.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    parts.join("/")
}

pub(crate) fn valid_part(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('/')
        && !name.contains('\\')
        && !name.split('/').any(|s| s == "..")
        && (name.starts_with("ppt/") || name.starts_with("ppt\\"))
        && name.starts_with("ppt/")
}

pub(crate) fn valid_media_entry(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("ppt/media/") else {
        return false;
    };
    let bytes = rest.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 120
        && bytes[0].is_ascii_alphanumeric()
        && bytes.iter().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b' ' | b'.' | b'_' | b'(' | b')' | b'-')
        })
}

fn sniff_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
        return Some("image/png");
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("image/jpeg");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.starts_with(b"BM") {
        return Some("image/bmp");
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    None
}

fn image_size(bytes: &[u8]) -> (u32, u32) {
    imagesize::blob_size(bytes)
        .map(|s| (s.width as u32, s.height as u32))
        .unwrap_or((0, 0))
}

/// 按字节上限追加 text，截断点退到字符边界：文档控制的文本在多字节字符中间切片会 panic
///（release 下 panic=abort，整个应用退出）。返回是否发生了截断。
fn push_bounded(buf: &mut String, text: &str, limit: usize) -> bool {
    if buf.len() >= limit {
        return false;
    }
    let room = limit - buf.len();
    let mut end = text.len().min(room);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    buf.push_str(&text[..end]);
    end < text.len()
}

fn note(limits: &mut Vec<String>, name: &str) {
    if !limits.iter().any(|s| s == name) {
        limits.push(name.into());
    }
}

use std::io::Read;

#[cfg(test)]
mod tests {
    use super::*;

    fn deck(entries: &[(&str, &str)]) -> String {
        crate::ooxml::fixture(
            entries,
            &format!(
                "cards-{}-{}.pptx",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ),
        )
    }

    #[test]
    fn extracts_declared_order_titles_and_hidden() {
        let path = deck(&[
            (
                "ppt/presentation.xml",
                r#"<p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst><p:sldId r:id="rId2"/><p:sldId r:id="rId1"/></p:sldIdLst><p:sldSz cx="9144000" cy="5143500"/></p:presentation>"#,
            ),
            (
                "ppt/_rels/presentation.xml.rels",
                r#"<Relationships xmlns="r"><Relationship Id="rId1" Target="slides/slide1.xml"/><Relationship Id="rId2" Target="slides/slide2.xml"/></Relationships>"#,
            ),
            (
                "ppt/slides/slide1.xml",
                r#"<p:sld xmlns:a="a" xmlns:p="p"><p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>第一页</a:t></a:r></a:p></p:txBody></p:sp></p:sld>"#,
            ),
            (
                "ppt/slides/slide2.xml",
                r#"<p:sld xmlns:a="a" xmlns:p="p" show="0"><p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>隐藏页</a:t></a:r></a:p></p:txBody></p:sp></p:sld>"#,
            ),
        ]);
        let got = open(&path).unwrap();
        assert_eq!(got.ordered_by, "presentation");
        assert_eq!(got.slide_w, 9_144_000);
        assert_eq!(got.slides.len(), 2);
        assert_eq!(got.slides[0].title, "隐藏页");
        assert!(got.slides[0].hidden);
        assert_eq!(got.slides[1].title, "第一页");
        assert!(!got.slides[1].hidden);
    }

    #[test]
    fn falls_back_to_index_without_declaration() {
        let path = deck(&[
            (
                "ppt/slides/slide2.xml",
                r#"<p:sld xmlns:a="a" xmlns:p="p"><p:txBody><a:p><a:r><a:t>二</a:t></a:r></a:p></p:txBody></p:sld>"#,
            ),
            (
                "ppt/slides/slide10.xml",
                r#"<p:sld xmlns:a="a" xmlns:p="p"><p:txBody><a:p><a:r><a:t>十</a:t></a:r></a:p></p:txBody></p:sld>"#,
            ),
        ]);
        let got = open(&path).unwrap();
        assert_eq!(got.ordered_by, "index");
        assert_eq!(got.slide_w, EMU_16_9_W);
        assert_eq!(got.slides[0].no, 1);
        assert_eq!(got.slides[0].bullets[0].text, "二");
        assert_eq!(got.slides[1].bullets[0].text, "十");
    }

    #[test]
    fn ignores_hostile_relationship_targets() {
        let path = deck(&[
            (
                "ppt/presentation.xml",
                r#"<p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst><p:sldId r:id="bad"/><p:sldId r:id="ok"/></p:sldIdLst></p:presentation>"#,
            ),
            (
                "ppt/_rels/presentation.xml.rels",
                r#"<Relationships xmlns="r"><Relationship Id="bad" Target="../outside.xml"/><Relationship Id="ok" Target="slides/slide1.xml"/></Relationships>"#,
            ),
            (
                "ppt/slides/slide1.xml",
                r#"<p:sld xmlns:a="a" xmlns:p="p"><p:txBody><a:p><a:r><a:t>安全</a:t></a:r></a:p></p:txBody></p:sld>"#,
            ),
        ]);
        let got = open(&path).unwrap();
        assert_eq!(got.slides.len(), 1);
        assert!(got.limits.iter().any(|s| s == "PPTX_REL_IGNORED"));
        assert_eq!(got.slides[0].bullets[0].text, "安全");
    }

    #[test]
    fn extracts_table_notes_and_grouped_shape() {
        let path = deck(&[
            (
                "ppt/slides/slide1.xml",
                r#"<p:sld xmlns:a="a" xmlns:p="p" xmlns:r="r"><p:sp><p:nvSpPr><p:nvPr><p:ph type="subTitle"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>副题&amp;甲</a:t></a:r></a:p></p:txBody></p:sp><p:grpSp><p:sp><p:txBody><a:p><a:pPr lvl="2"/><a:r><a:t>分组要点</a:t></a:r></a:p></p:txBody></p:sp></p:grpSp><p:graphicFrame><a:tbl><a:tr><a:tc><a:txBody><a:p><a:r><a:t>格</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></p:graphicFrame></p:sld>"#,
            ),
            (
                "ppt/slides/_rels/slide1.xml.rels",
                r#"<Relationships xmlns="r"><Relationship Id="rId1" Target="../notesSlides/notesSlide1.xml"/></Relationships>"#,
            ),
            (
                "ppt/notesSlides/notesSlide1.xml",
                r#"<p:notes xmlns:a="a"><p:txBody><a:p><a:r><a:t>备注甲&amp;乙<![CDATA[<丙>]]></a:t></a:r></a:p></p:txBody></p:notes>"#,
            ),
        ]);
        let got = open(&path).unwrap();
        assert_eq!(got.slides[0].subtitle, "副题&甲");
        assert_eq!(got.slides[0].bullets[0].level, 2);
        assert_eq!(got.slides[0].bullets[0].text, "分组要点");
        assert_eq!(got.slides[0].table.as_ref().unwrap()[0][0], "格");
        assert_eq!(got.slides[0].notes, "备注甲&乙<丙>");
    }

    #[test]
    fn page_count_over_limit_is_an_error() {
        let entries: Vec<(String, String)> = (1..=513)
            .map(|i| {
                (
                    format!("ppt/slides/slide{i}.xml"),
                    "<p:sld xmlns:a='a'/>".into(),
                )
            })
            .collect();
        let refs: Vec<(&str, &str)> = entries
            .iter()
            .map(|(a, b)| (a.as_str(), b.as_str()))
            .collect();
        let err = open(&crate::ooxml::fixture(
            &refs,
            &format!("over-{}.pptx", std::process::id()),
        ))
        .err()
        .unwrap();
        assert_eq!(err, "PPTX_SLIDE_LIMIT:512");
    }

    #[test]
    fn bullet_over_limit_keeps_partial_and_names_the_limit() {
        let paras = (0..2001)
            .map(|i| format!("<a:p><a:r><a:t>b{i}</a:t></a:r></a:p>"))
            .collect::<String>();
        let xml = format!("<p:sld xmlns:a='a'><p:txBody>{paras}</p:txBody></p:sld>");
        let got = open(&deck(&[("ppt/slides/slide1.xml", &xml)])).unwrap();
        assert_eq!(got.slides[0].bullets.len(), 2000);
        assert!(
            got.slides[0]
                .limits
                .iter()
                .any(|s| s == "PPTX_BULLETS_LIMIT")
        );
    }

    #[test]
    fn media_sniffs_png_size_and_rejects_other_bytes() {
        use std::io::Write;
        let dir = std::env::temp_dir().join(format!("ZiEdit-ooxml-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(format!(
            "media-{}.pptx",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let mut zip = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
        let png: &[u8] = &[
            0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48,
            0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00,
            0x00, 0x90, 0x77, 0x53, 0xDE, 0x00, 0x00, 0x00, 0x0C, 0x49, 0x44, 0x41, 0x54, 0x08,
            0xD7, 0x63, 0xF8, 0xCF, 0xC0, 0x00, 0x00, 0x00, 0x03, 0x00, 0x01, 0x00, 0x05, 0xFE,
            0x02, 0xFE, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
        ];
        zip.start_file("ppt/media/a.png", zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(png).unwrap();
        zip.start_file(
            "ppt/media/note.txt",
            zip::write::SimpleFileOptions::default(),
        )
        .unwrap();
        zip.write_all(b"not-an-image").unwrap();
        zip.finish().unwrap();
        let path = path.to_string_lossy().into_owned();
        let got = media(&path, "ppt/media/a.png").unwrap();
        assert_eq!(got.mime, "image/png");
        assert_eq!((got.w, got.h), (1, 1));
        assert_eq!(got.bytes.len(), png.len());
        assert_eq!(
            media(&path, "ppt/media/note.txt").err().unwrap(),
            "PPTX_MEDIA_UNSUPPORTED"
        );
    }

    #[test]
    fn media_rejects_illegal_names_and_unsupported_types() {
        assert_eq!(
            media("unused", "../ppt/media/a.png").err().unwrap(),
            "PPTX_MEDIA_INVALID"
        );
        assert_eq!(
            media("unused", "ppt/media/../a.png").err().unwrap(),
            "PPTX_MEDIA_INVALID"
        );
        assert!(valid_media_entry("ppt/media/image1.png"));
        assert!(!valid_media_entry("ppt/media/a\\b.png"));
    }

    #[test]
    fn push_bounded_cuts_on_char_boundary() {
        // 32768 字节上限落在「中」（3 字节）中间：必须退到边界，不能 panic
        let cjk = "中".repeat(20_000);
        let mut buf = String::new();
        assert!(push_bounded(&mut buf, &cjk, 32 * 1024));
        assert_eq!(buf.len(), 32_766);
        assert!(buf.chars().all(|c| c == '中'));
        // 2 字节字符正好放不下：保留此前的 ASCII
        let mut tail = "a".repeat(32_767);
        assert!(push_bounded(&mut tail, "é中", 32 * 1024));
        assert_eq!(tail.len(), 32_767);
        // 恰好装满不算截断；已满则不动
        let mut exact = String::new();
        assert!(!push_bounded(&mut exact, "ab", 2));
        assert_eq!(exact, "ab");
        let mut full = "x".repeat(10);
        assert!(!push_bounded(&mut full, "y", 10));
        assert_eq!(full.len(), 10);
    }

    /// 幻灯片备注文本纳入全演示文稿 `TEXT_LIMIT`（10 MiB）总预算
    #[test]
    fn pptx_notes_count_toward_global_text_limit() {
        let note_body = format!(
            r#"<p:notes xmlns:a="a"><p:txBody><a:p><a:r><a:t>{}</a:t></a:r></a:p></p:txBody></p:notes>"#,
            "n".repeat(NOTES_LIMIT)
        );
        // 170 页 × 64 KiB 备注 ≈ 10.6 MiB > 10 MiB（每页单页均未超 64 KiB）
        let mut entries: Vec<(String, String)> = Vec::new();
        for i in 1..=170 {
            entries.push((
                format!("ppt/slides/slide{i}.xml"),
                r#"<p:sld xmlns:a="a" xmlns:p="p"><p:txBody><a:p><a:r><a:t>s</a:t></a:r></a:p></p:txBody></p:sld>"#.into(),
            ));
            entries.push((
                format!("ppt/slides/_rels/slide{i}.xml.rels"),
                format!(
                    r#"<Relationships xmlns="r"><Relationship Id="rId1" Target="../notesSlides/notesSlide{i}.xml"/></Relationships>"#
                ),
            ));
            entries.push((
                format!("ppt/notesSlides/notesSlide{i}.xml"),
                note_body.clone(),
            ));
        }
        let refs: Vec<(&str, &str)> = entries
            .iter()
            .map(|(a, b)| (a.as_str(), b.as_str()))
            .collect();
        let path = deck(&refs);
        assert_eq!(open(&path).err().unwrap(), "OOXML_TEXT_LIMIT:10MiB");
    }

    /// `slide_hidden` 解析完根 `<p:sld>` 起始标签后立即提前返回，不再继续读整页 XML
    #[test]
    fn slide_hidden_stops_after_root_sld_tag() {
        let path = deck(&[(
            "ppt/slides/slide1.xml",
            r#"<p:sld xmlns:p="p" show="0"><broken><unclosed_tail_never_parsed"#,
        )]);
        let mut pkg = package(&path).unwrap();
        assert!(slide_hidden(&mut pkg, "ppt/slides/slide1.xml").unwrap());
    }
}
