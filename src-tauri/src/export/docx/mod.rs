//! docx —— 纯 Rust 生成合规 OOXML 包（零新依赖）。
//! 所有 XML 均经 quick-xml 写出器转义；用户文本绝不参与字符串拼接。
mod blocks;
mod inlines;
mod parts;
#[cfg(test)]
mod tests;
mod xml;

use parts::*;
use xml::*;

use super::{
    Align, CalloutKind, ExportBlock, ExportInline, ExportMarks, MarkdownExportIr, Media,
    MediaResolver, content_width_twips, figure_fallback_text, figure_png,
};
use quick_xml::Writer;
use quick_xml::events::{BytesDecl, BytesEnd, BytesStart, BytesText, Event};
use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, HashSet};
use std::hash::Hasher;
use std::io::Write;

const W_NS: &str = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const R_NS: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const WP_NS: &str = "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing";
const A_NS: &str = "http://schemas.openxmlformats.org/drawingml/2006/main";
const PIC_NS: &str = "http://schemas.openxmlformats.org/drawingml/2006/picture";
const PKG_REL_NS: &str = "http://schemas.openxmlformats.org/package/2006/relationships";
/// OOXML DrawingML 坐标上限（EMU）。
const OOXML_COORDINATE_MAX_EMU: u64 = 27_273_042_316_900;
/// 96 DPI 下每像素的 EMU。
const EMU_PER_PIXEL: u64 = 9_525;
/// 每 twip 的 EMU（1/20 pt × 12700）。
const EMU_PER_TWIP: u64 = 635;

#[derive(Default, Clone, Copy)]
struct RenderCtx {
    indent: i64,
    quote: bool,
}

struct Docx<'a> {
    xml: Xml,
    rels: RelSet,
    media: &'a MediaResolver,
    numbering: Vec<(u32, u8, u32)>,
    next_num_id: u32,
    bookmark_id: u32,
    drawing_id: u32,
    force_bold: bool,
    /// 界面语言为英文：提示块标题与图片占位文案随之输出
    is_en: bool,
    /// 最近写出的块是表格（表格与提示块都以 w:tbl 收尾）：单元格 / 正文不得以表格收尾
    last_is_table: bool,
    footnotes: Vec<(u32, String, Vec<ExportBlock>)>,
    footnote_ids: HashMap<String, u32>,
    bookmark_names: HashMap<String, String>,
    used_bookmarks: HashSet<String>,
}

impl<'a> Docx<'a> {
    fn new(ir: &MarkdownExportIr, media: &'a MediaResolver) -> Self {
        let mut footnote_ids = HashMap::new();
        let mut footnotes = Vec::new();
        for (index, (label, blocks)) in ir.footnotes.iter().enumerate() {
            let id = index as u32 + 1;
            footnote_ids.insert(label.clone(), id);
            footnotes.push((id, label.clone(), blocks.clone()));
        }
        Self {
            xml: Xml::new(),
            rels: RelSet::new(),
            media,
            numbering: Vec::new(),
            next_num_id: 1,
            bookmark_id: 1,
            drawing_id: 1,
            force_bold: false,
            is_en: ir.is_english(),
            last_is_table: false,
            footnotes,
            footnote_ids,
            bookmark_names: HashMap::new(),
            used_bookmarks: HashSet::new(),
        }
    }

    fn write_section(&mut self) {
        self.xml.start("w:sectPr", &[]);
        self.xml
            .empty("w:pgSz", &[("w:w", "11906"), ("w:h", "16838")]);
        self.xml.empty(
            "w:pgMar",
            &[
                ("w:top", "1134"),
                ("w:right", "1134"),
                ("w:bottom", "1134"),
                ("w:left", "1134"),
                ("w:header", "0"),
                ("w:footer", "0"),
                ("w:gutter", "0"),
            ],
        );
        self.xml.end("w:sectPr");
    }
}

/// 同一导出内区分内容不同但长度相同的图片字节。
fn byte_digest(bytes: &[u8]) -> String {
    let mut hasher = DefaultHasher::new();
    hasher.write(bytes);
    format!("{:016x}", hasher.finish())
}

const BOOKMARK_MAX_CHARS: usize = 40;

fn bookmark_base(value: &str) -> String {
    let mut name = String::from("b_");
    for character in value.chars() {
        if character.is_alphanumeric() || character == '_' {
            name.push(character);
        } else {
            name.push('_');
        }
    }
    if name.len() == 2 {
        name.push_str("section");
    }
    name.chars().take(BOOKMARK_MAX_CHARS).collect()
}

/// 生成完整 `.docx` 字节；调用方负责原子落盘。
pub fn build_docx(ir: &MarkdownExportIr, media: &MediaResolver) -> Result<Vec<u8>, String> {
    let mut doc = Docx::new(ir, media);
    doc.xml.start(
        "w:document",
        &[
            ("xmlns:w", W_NS),
            ("xmlns:r", R_NS),
            ("xmlns:wp", WP_NS),
            ("xmlns:a", A_NS),
            ("xmlns:pic", PIC_NS),
        ],
    );
    doc.xml.start("w:body", &[]);
    if !ir.title.trim().is_empty() {
        doc.open_paragraph(Some("Title"), None, RenderCtx::default());
        doc.write_text_runs(&ir.title, None);
        doc.xml.end("w:p");
    }
    doc.write_blocks(&ir.blocks, RenderCtx::default());
    if doc.last_is_table {
        // 正文末块是表格 / 提示块时补一个空段落（节属性不得紧跟 w:tbl）
        doc.open_paragraph(None, None, RenderCtx::default());
        doc.xml.end("w:p");
    }
    doc.write_section();
    doc.xml.end("w:body");
    doc.xml.end("w:document");
    let footnotes = doc.footnote_xml();
    let styles = styles_xml();
    let numbering = numbering_xml(&doc.numbering);
    let settings = settings_xml();
    let document = doc.xml.finish();

    let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    zip_add(&mut zip, "[Content_Types].xml", &content_types_xml())?;
    zip_add(&mut zip, "_rels/.rels", &package_rels_xml())?;
    zip_add(
        &mut zip,
        "docProps/core.xml",
        &core_properties_xml(&ir.title),
    )?;
    zip_add(&mut zip, "word/document.xml", &document)?;
    zip_add(
        &mut zip,
        "word/_rels/document.xml.rels",
        &document_rels_xml(&doc.rels),
    )?;
    zip_add(&mut zip, "word/styles.xml", &styles)?;
    zip_add(&mut zip, "word/numbering.xml", &numbering)?;
    zip_add(&mut zip, "word/footnotes.xml", &footnotes)?;
    zip_add(&mut zip, "word/settings.xml", &settings)?;
    for (name, bytes) in doc.rels.image_parts() {
        zip_add(&mut zip, &name, &bytes)?;
    }
    let cursor = zip.finish().map_err(|e| format!("EXPORT_IO:zip:{e}"))?;
    Ok(cursor.into_inner())
}
