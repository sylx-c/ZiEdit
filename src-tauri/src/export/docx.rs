//! docx —— 纯 Rust 生成合规 OOXML 包（零新依赖）。
//! 所有 XML 均经 quick-xml 写出器转义；用户文本绝不参与字符串拼接。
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

struct Xml {
    writer: Writer<Vec<u8>>,
}

impl Xml {
    fn new() -> Self {
        let mut writer = Writer::new(Vec::new());
        writer
            .write_event(Event::Decl(BytesDecl::new(
                "1.0",
                Some("UTF-8"),
                Some("yes"),
            )))
            .expect("xml declaration");
        Self { writer }
    }

    fn start(&mut self, name: &str, attrs: &[(&str, &str)]) {
        let mut element = BytesStart::new(name);
        for (key, value) in attrs {
            let clean = xml_clean(value);
            element.push_attribute((*key, clean.as_str()));
        }
        self.writer
            .write_event(Event::Start(element))
            .expect("xml start");
    }

    fn empty(&mut self, name: &str, attrs: &[(&str, &str)]) {
        let mut element = BytesStart::new(name);
        for (key, value) in attrs {
            let clean = xml_clean(value);
            element.push_attribute((*key, clean.as_str()));
        }
        self.writer
            .write_event(Event::Empty(element))
            .expect("xml empty");
    }

    fn end(&mut self, name: &str) {
        self.writer
            .write_event(Event::End(BytesEnd::new(name)))
            .expect("xml end");
    }

    fn text(&mut self, text: &str) {
        let clean = xml_clean(text);
        self.writer
            .write_event(Event::Text(BytesText::new(&clean)))
            .expect("xml text");
    }

    fn preserve_text(&mut self, text: &str) {
        self.start("w:t", &[("xml:space", "preserve")]);
        self.text(text);
        self.end("w:t");
    }

    fn finish(self) -> Vec<u8> {
        self.writer.into_inner()
    }
}

/// XML 1.0 允许的字符集合：剔除控制字符，避免生成 Word 无法打开的包。
fn is_xml_char(character: char) -> bool {
    matches!(character, '\t' | '\n' | '\r')
        || (' '..='\u{D7FF}').contains(&character)
        || ('\u{E000}'..='\u{FFFD}').contains(&character)
        || character >= '\u{10000}'
}

fn xml_clean(value: &str) -> String {
    value
        .chars()
        .filter(|character| is_xml_char(*character))
        .collect()
}

#[derive(Default)]
struct RelSet {
    entries: Vec<(String, String, bool)>,
    hyperlinks: HashMap<String, String>,
    images: HashMap<String, (String, String, Vec<u8>)>,
    next_id: u32,
}

impl RelSet {
    fn new() -> Self {
        Self {
            entries: Vec::new(),
            hyperlinks: HashMap::new(),
            images: HashMap::new(),
            next_id: 5,
        }
    }

    fn fresh_id(&mut self) -> String {
        let id = format!("rId{}", self.next_id);
        self.next_id += 1;
        id
    }

    fn hyperlink(&mut self, url: &str) -> String {
        if let Some(id) = self.hyperlinks.get(url) {
            return id.clone();
        }
        let id = self.fresh_id();
        self.entries.push((id.clone(), url.to_string(), true));
        self.hyperlinks.insert(url.to_string(), id.clone());
        id
    }

    fn image(&mut self, key: &str, bytes: &[u8], ext: &str) -> String {
        if let Some((id, _, _)) = self.images.get(key) {
            return id.clone();
        }
        let id = self.fresh_id();
        let name = format!("media/image{}.{ext}", self.images.len() + 1);
        self.entries.push((id.clone(), name.clone(), false));
        self.images
            .insert(key.to_string(), (id.clone(), name, bytes.to_vec()));
        id
    }

    /// 文档正文内实际使用的图片部件：part 路径 + 字节
    fn image_parts(&self) -> Vec<(String, Vec<u8>)> {
        let mut parts: Vec<(String, Vec<u8>)> = self
            .images
            .values()
            .map(|(_, target, bytes)| (format!("word/{target}"), bytes.clone()))
            .collect();
        parts.sort_by(|a, b| a.0.cmp(&b.0));
        parts
    }
}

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

    fn write_blocks(&mut self, blocks: &[ExportBlock], ctx: RenderCtx) {
        for block in blocks {
            self.write_block(block, ctx);
        }
    }

    fn write_block(&mut self, block: &ExportBlock, ctx: RenderCtx) {
        match block {
            ExportBlock::Heading {
                level,
                inlines,
                anchor,
            } => {
                let style = format!("Heading{}", (*level).clamp(1, 6));
                self.open_paragraph(Some(&style), None, ctx);
                let bookmark = anchor.as_deref().map(|source| self.bookmark_for(source));
                let bookmark_id = if bookmark.is_some() {
                    let id = self.bookmark_id;
                    self.bookmark_id += 1;
                    Some(id)
                } else {
                    None
                };
                if let (Some(name), Some(id)) = (&bookmark, bookmark_id) {
                    let id_text = id.to_string();
                    self.xml
                        .empty("w:bookmarkStart", &[("w:id", &id_text), ("w:name", name)]);
                }
                self.write_inlines(inlines);
                if let Some(id) = bookmark_id {
                    let id_text = id.to_string();
                    self.xml.empty("w:bookmarkEnd", &[("w:id", &id_text)]);
                }
                self.xml.end("w:p");
            }
            ExportBlock::Paragraph { align, inlines } => {
                self.open_paragraph(None, *align, ctx);
                self.write_inlines(inlines);
                self.xml.end("w:p");
            }
            ExportBlock::CodeBlock { code, .. } => self.write_code_block(code, ctx),
            ExportBlock::Blockquote { blocks } => {
                let nested = RenderCtx {
                    indent: ctx.indent + 360,
                    quote: true,
                };
                self.write_blocks(blocks, nested);
            }
            ExportBlock::Callout {
                kind,
                title,
                blocks,
            } => self.write_callout(*kind, title.as_deref(), blocks, ctx),
            ExportBlock::List {
                ordered,
                start,
                items,
            } => self.write_list(*ordered, *start, items, ctx),
            ExportBlock::Table { rows } => self.write_table(rows, ctx),
            ExportBlock::HorizontalRule => {
                self.xml.start("w:p", &[]);
                self.xml.start("w:pPr", &[]);
                self.xml.start("w:pBdr", &[]);
                self.xml.empty(
                    "w:bottom",
                    &[
                        ("w:val", "single"),
                        ("w:sz", "6"),
                        ("w:space", "1"),
                        ("w:color", "BDBDBD"),
                    ],
                );
                self.xml.end("w:pBdr");
                self.xml.end("w:pPr");
                self.xml.end("w:p");
            }
            ExportBlock::MathBlock {
                latex,
                png_base64,
                width_px,
                height_px,
                ..
            } => self.write_figure(
                "math",
                latex,
                png_base64.as_deref(),
                *width_px,
                *height_px,
                ctx,
            ),
            ExportBlock::MermaidBlock {
                code,
                png_base64,
                width_px,
                height_px,
                ..
            } => self.write_figure(
                "mermaid",
                code,
                png_base64.as_deref(),
                *width_px,
                *height_px,
                ctx,
            ),
            ExportBlock::ImageBlock {
                src,
                alt,
                width_px,
                height_px,
            } => self.write_image_block(src, alt, *width_px, *height_px, ctx),
            ExportBlock::Details { summary, blocks } => {
                self.open_paragraph(None, None, ctx);
                let marks = ExportMarks {
                    bold: Some(true),
                    ..Default::default()
                };
                self.write_text_runs(summary, Some(&marks));
                self.xml.end("w:p");
                let nested = RenderCtx {
                    indent: ctx.indent + 360,
                    ..ctx
                };
                self.write_blocks(blocks, nested);
            }
        }
    }

    fn open_paragraph(&mut self, style: Option<&str>, align: Option<Align>, ctx: RenderCtx) {
        self.xml.start("w:p", &[]);
        self.xml.start("w:pPr", &[]);
        if let Some(style) = style {
            self.xml.empty("w:pStyle", &[("w:val", style)]);
        }
        if ctx.quote {
            self.xml.start("w:pBdr", &[]);
            self.xml.empty(
                "w:left",
                &[
                    ("w:val", "single"),
                    ("w:sz", "18"),
                    ("w:space", "8"),
                    ("w:color", "CCCCCC"),
                ],
            );
            self.xml.end("w:pBdr");
        }
        self.last_is_table = false;
        let indent = ctx.indent;
        if indent > 0 || ctx.quote {
            let left = indent.max(360).to_string();
            self.xml
                .empty("w:ind", &[("w:left", &left), ("w:hanging", "0")]);
        }
        if let Some(align) = align {
            self.xml.empty("w:jc", &[("w:val", align.word())]);
        }
        self.xml.end("w:pPr");
    }

    fn write_code_block(&mut self, code: &str, ctx: RenderCtx) {
        self.open_paragraph(Some("Code"), None, ctx);
        self.xml.start("w:r", &[]);
        self.xml.start("w:rPr", &[]);
        self.xml.empty(
            "w:rFonts",
            &[
                ("w:ascii", "Consolas"),
                ("w:hAnsi", "Consolas"),
                ("w:eastAsia", "Microsoft YaHei"),
                ("w:cs", "Consolas"),
            ],
        );
        self.xml.empty("w:sz", &[("w:val", "20")]);
        self.xml.end("w:rPr");
        let mut lines = code.split('\n').peekable();
        while let Some(line) = lines.next() {
            if !line.is_empty() {
                self.xml.preserve_text(line);
            }
            if lines.peek().is_some() {
                self.xml.empty("w:br", &[]);
            }
        }
        self.xml.end("w:r");
        self.xml.end("w:p");
    }

    fn write_callout(
        &mut self,
        kind: CalloutKind,
        title: Option<&str>,
        blocks: &[ExportBlock],
        ctx: RenderCtx,
    ) {
        self.xml.start("w:tbl", &[]);
        self.xml.start("w:tblPr", &[]);
        self.xml
            .empty("w:tblW", &[("w:w", "5000"), ("w:type", "pct")]);
        self.xml.start("w:tblBorders", &[]);
        for edge in ["top", "left", "bottom", "right", "insideH", "insideV"] {
            self.xml.empty(
                &format!("w:{edge}"),
                &[
                    ("w:val", "single"),
                    ("w:sz", "4"),
                    ("w:space", "0"),
                    ("w:color", "D9D9D9"),
                ],
            );
        }
        self.xml.end("w:tblBorders");
        self.xml.end("w:tblPr");
        self.xml.start("w:tblGrid", &[]);
        let width = content_width_twips().to_string();
        self.xml.empty("w:gridCol", &[("w:w", &width)]);
        self.xml.end("w:tblGrid");
        self.xml.start("w:tr", &[]);
        self.xml.start("w:tc", &[]);
        self.xml.start("w:tcPr", &[]);
        self.xml
            .empty("w:tcW", &[("w:w", &width), ("w:type", "dxa")]);
        self.xml.empty(
            "w:shd",
            &[
                ("w:val", "clear"),
                ("w:color", "auto"),
                ("w:fill", kind.fill()),
            ],
        );
        self.xml.end("w:tcPr");
        self.open_paragraph(None, None, ctx);
        let marks = ExportMarks {
            bold: Some(true),
            ..Default::default()
        };
        let label = title
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| kind.label(self.is_en));
        self.write_text_runs(label, Some(&marks));
        self.xml.end("w:p");
        self.write_blocks(blocks, ctx);
        if self.last_is_table {
            // 单元格须以段落收尾：提示块里最后一个块是表格时补一个空段落
            self.xml.start("w:p", &[]);
            self.xml.end("w:p");
            self.last_is_table = false;
        }
        self.xml.end("w:tc");
        self.xml.end("w:tr");
        self.xml.end("w:tbl");
        self.last_is_table = true;
    }

    fn write_list(
        &mut self,
        ordered: bool,
        start: u32,
        items: &[super::ExportListItem],
        ctx: RenderCtx,
    ) {
        let num_id = self.next_num_id;
        self.next_num_id += 1;
        self.numbering
            .push((num_id, u8::from(ordered) + 1, start.max(1)));
        let num_id_text = num_id.to_string();

        for item in items {
            let mut first_inlines: Vec<ExportInline> = Vec::new();
            let mut first_align = None;
            let mut rest_start = 0;
            if let Some(ExportBlock::Paragraph { align, inlines }) = item.blocks.first() {
                first_inlines = inlines.clone();
                first_align = *align;
                rest_start = 1;
            }

            self.xml.start("w:p", &[]);
            self.xml.start("w:pPr", &[]);
            self.xml.empty("w:pStyle", &[("w:val", "ListParagraph")]);
            self.xml.start("w:numPr", &[]);
            // 每个列表（含子列表）都是独立编号：层级只由缩进表达，编号本身始终单层。
            self.xml.empty("w:ilvl", &[("w:val", "0")]);
            self.xml.empty("w:numId", &[("w:val", &num_id_text)]);
            self.xml.end("w:numPr");
            // 嵌套层级由缩进表达（每层 360 twips）：不写 w:ind 时各层都停在 level 0 的左缩进
            if ctx.indent > 0 {
                let left = (720 + ctx.indent).to_string();
                self.xml
                    .empty("w:ind", &[("w:left", &left), ("w:hanging", "360")]);
            }
            if let Some(align) = first_align {
                self.xml.empty("w:jc", &[("w:val", align.word())]);
            }
            self.xml.end("w:pPr");
            if let Some(checked) = item.checked {
                let marks = ExportMarks {
                    bold: Some(true),
                    ..Default::default()
                };
                self.write_text_runs(if checked { "☑ " } else { "☐ " }, Some(&marks));
            }
            self.write_inlines(&first_inlines);
            self.xml.end("w:p");

            let nested = RenderCtx {
                indent: ctx.indent + 360,
                ..ctx
            };
            for block in &item.blocks[rest_start..] {
                self.write_block(block, nested);
            }
        }
    }

    fn write_figure(
        &mut self,
        kind: &str,
        source: &str,
        png_base64: Option<&str>,
        width_px: Option<u32>,
        height_px: Option<u32>,
        ctx: RenderCtx,
    ) {
        if let Some(encoded) = png_base64
            && let Ok(Media::Png(bytes, width, height)) = figure_png(encoded, width_px, height_px)
            && self.media.charge_figure(&bytes).is_ok()
        {
            let key = format!(
                "{kind}-{}-{width}-{height}-{}",
                bytes.len(),
                self.drawing_id
            );
            self.write_picture_paragraph(
                &Media::Png(bytes, width, height),
                &key,
                width_px,
                height_px,
                ctx,
            );
            return;
        }
        let text = figure_fallback_text(kind, source);
        self.write_code_block(&text, ctx);
    }

    fn write_image_block(
        &mut self,
        src: &str,
        alt: &str,
        width_px: Option<u32>,
        height_px: Option<u32>,
        ctx: RenderCtx,
    ) {
        let media = self.media.resolve(src);
        match &media {
            Media::Png(..) | Media::Jpeg(..) => {
                self.write_picture_paragraph(&media, src, width_px, height_px, ctx);
            }
            _ => {
                let label = if alt.trim().is_empty() { src } else { alt };
                self.open_paragraph(None, None, ctx);
                self.write_text_runs(&super::image_placeholder_text(self.is_en, label), None);
                self.xml.end("w:p");
            }
        }
    }

    /// 整段图片：media 携带字节与原始尺寸，部件扩展名按媒体类型落 `.png` / `.jpg`。
    fn write_picture_paragraph(
        &mut self,
        media: &Media,
        key: &str,
        width_px: Option<u32>,
        height_px: Option<u32>,
        ctx: RenderCtx,
    ) {
        self.open_paragraph(None, None, ctx);
        self.write_picture_run(media, key, width_px, height_px);
        self.xml.end("w:p");
    }

    fn write_picture_run(
        &mut self,
        media: &Media,
        key: &str,
        width_px: Option<u32>,
        height_px: Option<u32>,
    ) {
        let (bytes, intrinsic_w, intrinsic_h, ext) = match media {
            Media::Png(bytes, width, height) => (bytes, *width, *height, "png"),
            Media::Jpeg(bytes, width, height) => (bytes, *width, *height, "jpg"),
            // 占位媒体不产生图片段
            _ => return,
        };
        let rid = self.rels.image(key, bytes, ext);
        let intrinsic_w = u64::from(intrinsic_w.max(1));
        let intrinsic_h = u64::from(intrinsic_h.max(1));
        let target_w = width_px.map_or(intrinsic_w, |width| u64::from(width.max(1)));
        let target_h = match height_px {
            Some(height) => u64::from(height.max(1)),
            None if width_px.is_some_and(|width| u64::from(width) != intrinsic_w) => {
                (intrinsic_h * target_w / intrinsic_w).max(1)
            }
            None => intrinsic_h,
        };
        // 先按版心宽度收窄，再换算 EMU；宽度覆盖不改变这一上限。
        let page_width_emu = content_width_twips().max(0) as u64 * EMU_PER_TWIP;
        let mut cx = target_w * EMU_PER_PIXEL;
        let mut cy = target_h * EMU_PER_PIXEL;
        if cx > page_width_emu {
            cy = ((u128::from(cy) * u128::from(page_width_emu) / u128::from(cx)) as u64).max(1);
            cx = page_width_emu;
        }
        let cx = cx.clamp(1, OOXML_COORDINATE_MAX_EMU);
        let cy = cy.clamp(1, OOXML_COORDINATE_MAX_EMU);
        let drawing_id = self.drawing_id;
        self.drawing_id += 1;
        let cx_text = cx.to_string();
        let cy_text = cy.to_string();
        let drawing_text = drawing_id.to_string();

        self.xml.start("w:r", &[]);
        self.xml.start("w:drawing", &[]);
        self.xml.start(
            "wp:inline",
            &[
                ("distT", "0"),
                ("distB", "0"),
                ("distL", "0"),
                ("distR", "0"),
            ],
        );
        self.xml
            .empty("wp:extent", &[("cx", &cx_text), ("cy", &cy_text)]);
        self.xml.empty(
            "wp:docPr",
            &[
                ("id", &drawing_text),
                ("name", &format!("Picture {drawing_id}")),
            ],
        );
        self.xml.start("a:graphic", &[]);
        self.xml.start(
            "a:graphicData",
            &[(
                "uri",
                "http://schemas.openxmlformats.org/drawingml/2006/picture",
            )],
        );
        self.xml.start("pic:pic", &[]);
        self.xml.start("pic:nvPicPr", &[]);
        self.xml.empty(
            "pic:cNvPr",
            &[
                ("id", &drawing_text),
                ("name", &format!("Picture {drawing_id}")),
            ],
        );
        self.xml.empty("pic:cNvPicPr", &[]);
        self.xml.end("pic:nvPicPr");
        self.xml.start("pic:blipFill", &[]);
        self.xml.empty("a:blip", &[("r:embed", &rid)]);
        self.xml.start("a:stretch", &[]);
        self.xml.empty("a:fillRect", &[]);
        self.xml.end("a:stretch");
        self.xml.end("pic:blipFill");
        self.xml.start("pic:spPr", &[]);
        self.xml.start("a:xfrm", &[]);
        self.xml.empty("a:off", &[("x", "0"), ("y", "0")]);
        self.xml
            .empty("a:ext", &[("cx", &cx_text), ("cy", &cy_text)]);
        self.xml.end("a:xfrm");
        self.xml.start("a:prstGeom", &[("prst", "rect")]);
        self.xml.empty("a:avLst", &[]);
        self.xml.end("a:prstGeom");
        self.xml.end("pic:spPr");
        self.xml.end("pic:pic");
        self.xml.end("a:graphicData");
        self.xml.end("a:graphic");
        self.xml.end("wp:inline");
        self.xml.end("w:drawing");
        self.xml.end("w:r");
    }

    fn write_table(&mut self, rows: &[super::ExportTableRow], ctx: RenderCtx) {
        let columns = rows.iter().map(|row| row.cells.len()).max().unwrap_or(0);
        if columns == 0 {
            return;
        }
        let col_width = content_width_twips() / columns as i64;
        self.xml.start("w:tbl", &[]);
        self.xml.start("w:tblPr", &[]);
        self.xml
            .empty("w:tblW", &[("w:w", "5000"), ("w:type", "pct")]);
        self.xml.start("w:tblBorders", &[]);
        for edge in ["top", "left", "bottom", "right", "insideH", "insideV"] {
            self.xml.empty(
                &format!("w:{edge}"),
                &[
                    ("w:val", "single"),
                    ("w:sz", "4"),
                    ("w:space", "0"),
                    ("w:color", "B0B0B0"),
                ],
            );
        }
        self.xml.end("w:tblBorders");
        self.xml.end("w:tblPr");
        self.xml.start("w:tblGrid", &[]);
        for _ in 0..columns {
            let width = col_width.to_string();
            self.xml.empty("w:gridCol", &[("w:w", &width)]);
        }
        self.xml.end("w:tblGrid");

        for row in rows {
            self.xml.start("w:tr", &[]);
            if row.header {
                self.xml.start("w:trPr", &[]);
                self.xml.empty("w:tblHeader", &[]);
                self.xml.end("w:trPr");
            }
            for index in 0..columns {
                self.xml.start("w:tc", &[]);
                self.xml.start("w:tcPr", &[]);
                let width = col_width.to_string();
                self.xml
                    .empty("w:tcW", &[("w:w", &width), ("w:type", "dxa")]);
                self.xml.start("w:tcBorders", &[]);
                for edge in ["top", "left", "bottom", "right"] {
                    self.xml.empty(
                        &format!("w:{edge}"),
                        &[
                            ("w:val", "single"),
                            ("w:sz", "4"),
                            ("w:space", "0"),
                            ("w:color", "B0B0B0"),
                        ],
                    );
                }
                self.xml.end("w:tcBorders");
                self.xml.end("w:tcPr");
                self.force_bold = row.header;
                let align = row.cells.get(index).map(|cell| cell.align);
                self.open_paragraph(None, align, ctx);
                if let Some(cell) = row.cells.get(index) {
                    self.write_inlines(&cell.inlines);
                }
                self.xml.end("w:p");
                self.force_bold = false;
                self.xml.end("w:tc");
            }
            self.xml.end("w:tr");
        }
        self.xml.end("w:tbl");
        self.last_is_table = true;
    }

    fn write_inlines(&mut self, inlines: &[ExportInline]) {
        for inline in inlines {
            match inline {
                ExportInline::Text { text, marks } => {
                    self.write_text_runs(text, marks.as_ref());
                }
                ExportInline::HardBreak => {
                    self.xml.start("w:r", &[]);
                    self.xml.empty("w:br", &[]);
                    self.xml.end("w:r");
                }
                ExportInline::Image {
                    src,
                    alt,
                    width_px,
                    height_px,
                } => {
                    let media = self.media.resolve(src);
                    match &media {
                        Media::Png(..) | Media::Jpeg(..) => {
                            let key = src.clone();
                            self.write_picture_run(&media, &key, *width_px, *height_px);
                        }
                        _ => {
                            let label = if alt.trim().is_empty() { src } else { alt };
                            let text = super::image_placeholder_text(self.is_en, label);
                            self.write_text_runs(&text, None);
                        }
                    }
                }
                ExportInline::MathInline {
                    latex,
                    png_base64,
                    width_px,
                    height_px,
                    ..
                } => {
                    if let Some(encoded) = png_base64
                        && let Ok(Media::Png(bytes, width, height)) =
                            figure_png(encoded, *width_px, *height_px)
                        && self.media.charge_figure(&bytes).is_ok()
                    {
                        let key = format!(
                            "inline-{}-{width}-{height}-{}",
                            bytes.len(),
                            byte_digest(&bytes)
                        );
                        self.write_picture_run(
                            &Media::Png(bytes, width, height),
                            &key,
                            *width_px,
                            *height_px,
                        );
                        continue;
                    }
                    let marks = ExportMarks {
                        code: Some(true),
                        ..Default::default()
                    };
                    self.write_text_runs(latex, Some(&marks));
                }
                ExportInline::FootnoteRef { label } => {
                    if let Some(id) = self.footnote_ids.get(label) {
                        let text = id.to_string();
                        self.xml.start("w:r", &[]);
                        self.xml.start("w:rPr", &[]);
                        self.xml
                            .empty("w:rStyle", &[("w:val", "FootnoteReference")]);
                        self.xml.end("w:rPr");
                        self.xml.empty("w:footnoteReference", &[("w:id", &text)]);
                        self.xml.end("w:r");
                    } else {
                        let marks = ExportMarks {
                            sup: Some(true),
                            ..Default::default()
                        };
                        self.write_text_runs(&format!("[{label}]"), Some(&marks));
                    }
                }
            }
        }
    }

    fn write_text_runs(&mut self, text: &str, marks: Option<&ExportMarks>) {
        if text.is_empty() {
            return;
        }
        if let Some(href) = marks.and_then(ExportMarks::valid_href) {
            if let Some(anchor) = href.strip_prefix('#') {
                let anchor = self.bookmark_for(anchor);
                self.xml
                    .start("w:hyperlink", &[("w:anchor", &anchor), ("w:history", "1")]);
                self.write_run_text(text, marks);
                self.xml.end("w:hyperlink");
            } else {
                let rid = self.rels.hyperlink(href);
                self.xml
                    .start("w:hyperlink", &[("r:id", &rid), ("w:history", "1")]);
                self.write_run_text(text, marks);
                self.xml.end("w:hyperlink");
            }
            return;
        }
        self.write_run_text(text, marks);
    }

    fn write_run_text(&mut self, text: &str, marks: Option<&ExportMarks>) {
        self.xml.start("w:r", &[]);
        self.write_run_properties(marks);
        let mut lines = text.split('\n').peekable();
        while let Some(line) = lines.next() {
            if !line.is_empty() {
                self.xml.preserve_text(line);
            }
            if lines.peek().is_some() {
                self.xml.empty("w:br", &[]);
            }
        }
        self.xml.end("w:r");
    }

    fn write_run_properties(&mut self, marks: Option<&ExportMarks>) {
        let active = marks.filter(|marks| !marks.is_empty());
        let force_bold = self.force_bold;
        if active.is_none() && !force_bold {
            return;
        }
        self.xml.start("w:rPr", &[]);
        let code = active.and_then(|m| m.code).unwrap_or(false)
            || active.and_then(|m| m.keyboard).unwrap_or(false);
        if code {
            self.xml.empty(
                "w:rFonts",
                &[
                    ("w:ascii", "Consolas"),
                    ("w:hAnsi", "Consolas"),
                    ("w:eastAsia", "Microsoft YaHei"),
                    ("w:cs", "Consolas"),
                ],
            );
        }
        if force_bold || active.and_then(|m| m.bold) == Some(true) {
            self.xml.empty("w:b", &[]);
        }
        if active.and_then(|m| m.italic) == Some(true) {
            self.xml.empty("w:i", &[]);
        }
        if active.and_then(|m| m.strike) == Some(true) {
            self.xml.empty("w:strike", &[]);
        }
        if let Some(color) = active.and_then(ExportMarks::valid_color) {
            self.xml.empty("w:color", &[("w:val", &color[1..])]);
        }
        if active.and_then(|m| m.highlight) == Some(true) {
            self.xml.empty("w:highlight", &[("w:val", "yellow")]);
        }
        if active.and_then(|m| m.underline) == Some(true) {
            self.xml.empty("w:u", &[("w:val", "single")]);
        }
        if code {
            self.xml.empty(
                "w:shd",
                &[
                    ("w:val", "clear"),
                    ("w:color", "auto"),
                    ("w:fill", "F2F2F2"),
                ],
            );
        }
        if active.and_then(|m| m.sup) == Some(true) {
            self.xml.empty("w:vertAlign", &[("w:val", "superscript")]);
        } else if active.and_then(|m| m.sub) == Some(true) {
            self.xml.empty("w:vertAlign", &[("w:val", "subscript")]);
        }
        self.xml.end("w:rPr");
    }

    /// 书签与内部锚点共用同一份去重表：同名冲突追加 `_2`、`_3`，后缀计入长度上限。
    fn bookmark_for(&mut self, value: &str) -> String {
        if let Some(name) = self.bookmark_names.get(value) {
            return name.clone();
        }
        let base = bookmark_base(value);
        let mut candidate = base.clone();
        let mut index = 2u32;
        while self.used_bookmarks.contains(&candidate) {
            let suffix = format!("_{index}");
            let keep = BOOKMARK_MAX_CHARS.saturating_sub(suffix.chars().count());
            candidate = format!("{}{suffix}", base.chars().take(keep).collect::<String>());
            index += 1;
        }
        self.used_bookmarks.insert(candidate.clone());
        self.bookmark_names
            .insert(value.to_string(), candidate.clone());
        candidate
    }

    fn footnote_xml(&self) -> Vec<u8> {
        let mut xml = Xml::new();
        xml.start("w:footnotes", &[("xmlns:w", W_NS)]);
        xml.start("w:footnote", &[("w:type", "separator"), ("w:id", "-1")]);
        xml.start("w:p", &[]);
        xml.start("w:r", &[]);
        xml.empty("w:separator", &[]);
        xml.end("w:r");
        xml.end("w:p");
        xml.end("w:footnote");
        xml.start(
            "w:footnote",
            &[("w:type", "continuationSeparator"), ("w:id", "0")],
        );
        xml.start("w:p", &[]);
        xml.start("w:r", &[]);
        xml.empty("w:continuationSeparator", &[]);
        xml.end("w:r");
        xml.end("w:p");
        xml.end("w:footnote");
        for (id, _label, blocks) in &self.footnotes {
            let id_text = id.to_string();
            xml.start("w:footnote", &[("w:id", &id_text)]);
            if !write_footnote_blocks(&mut xml, self.is_en, blocks) {
                // 脚注至少要有一个块级元素，否则 Word 视该部件为损坏。
                xml.start("w:p", &[]);
                xml.end("w:p");
            }
            xml.end("w:footnote");
        }
        xml.end("w:footnotes");
        xml.finish()
    }
}

fn write_footnote_blocks(xml: &mut Xml, is_en: bool, blocks: &[ExportBlock]) -> bool {
    let mut wrote = false;
    for block in blocks {
        match block {
            ExportBlock::Paragraph { inlines, .. } | ExportBlock::Heading { inlines, .. } => {
                xml.start("w:p", &[]);
                write_plain_inlines(xml, is_en, inlines);
                xml.end("w:p");
                wrote = true;
            }
            ExportBlock::CodeBlock { code, .. } => {
                xml.start("w:p", &[]);
                let marks = ExportMarks {
                    code: Some(true),
                    ..Default::default()
                };
                write_plain_text(xml, code, Some(&marks));
                xml.end("w:p");
                wrote = true;
            }
            ExportBlock::Blockquote { blocks } => {
                wrote |= write_footnote_blocks(xml, is_en, blocks);
            }
            ExportBlock::Callout {
                kind,
                title,
                blocks,
            } => {
                // 标题推导与正文 write_callout 一致：trim 后非空的自定义/扩展标题优先，
                // 否则退回类型标签。HTML/PDF 的脚注走完整提示块渲染保留标题，DOCX
                // 脚注平铺内部块前也须先输出标题段。
                let label = title
                    .as_deref()
                    .map(str::trim)
                    .filter(|t| !t.is_empty())
                    .unwrap_or_else(|| kind.label(is_en));
                xml.start("w:p", &[]);
                let marks = ExportMarks {
                    bold: Some(true),
                    ..Default::default()
                };
                write_plain_text(xml, label, Some(&marks));
                xml.end("w:p");
                wrote = true;
                wrote |= write_footnote_blocks(xml, is_en, blocks);
            }
            ExportBlock::Details { summary, blocks } => {
                xml.start("w:p", &[]);
                let marks = ExportMarks {
                    bold: Some(true),
                    ..Default::default()
                };
                write_plain_text(xml, summary, Some(&marks));
                xml.end("w:p");
                wrote = true;
                wrote |= write_footnote_blocks(xml, is_en, blocks);
            }
            ExportBlock::List { items, .. } => {
                for item in items {
                    let prefix = match item.checked {
                        Some(true) => "☑ ",
                        Some(false) => "☐ ",
                        None => "• ",
                    };
                    xml.start("w:p", &[]);
                    xml.start("w:r", &[]);
                    xml.preserve_text(prefix);
                    xml.end("w:r");
                    let mut rendered_first = false;
                    if let Some((first, rest)) = item.blocks.split_first()
                        && let ExportBlock::Paragraph { inlines, .. } = first
                    {
                        write_plain_inlines(xml, is_en, inlines);
                        rendered_first = true;
                        xml.end("w:p");
                        write_footnote_blocks(xml, is_en, rest);
                    }
                    if !rendered_first {
                        xml.end("w:p");
                        write_footnote_blocks(xml, is_en, &item.blocks);
                    }
                    wrote = true;
                }
            }
            ExportBlock::Table { rows } => {
                for row in rows {
                    xml.start("w:p", &[]);
                    let mut first = true;
                    for cell in &row.cells {
                        if !first {
                            xml.start("w:r", &[]);
                            xml.preserve_text(" | ");
                            xml.end("w:r");
                        }
                        first = false;
                        write_plain_inlines(xml, is_en, &cell.inlines);
                    }
                    xml.end("w:p");
                    wrote = true;
                }
            }
            ExportBlock::HorizontalRule => {
                xml.start("w:p", &[]);
                xml.start("w:r", &[]);
                xml.preserve_text("———");
                xml.end("w:r");
                xml.end("w:p");
                wrote = true;
            }
            ExportBlock::MathBlock { latex, .. } => {
                xml.start("w:p", &[]);
                let marks = ExportMarks {
                    code: Some(true),
                    ..Default::default()
                };
                write_plain_text(xml, latex, Some(&marks));
                xml.end("w:p");
                wrote = true;
            }
            ExportBlock::MermaidBlock { code, .. } => {
                xml.start("w:p", &[]);
                let marks = ExportMarks {
                    code: Some(true),
                    ..Default::default()
                };
                write_plain_text(xml, code, Some(&marks));
                xml.end("w:p");
                wrote = true;
            }
            ExportBlock::ImageBlock { src, alt, .. } => {
                xml.start("w:p", &[]);
                let label = if alt.trim().is_empty() { src } else { alt };
                let text = super::image_placeholder_text(is_en, label);
                write_plain_text(xml, &text, None);
                xml.end("w:p");
                wrote = true;
            }
        }
    }
    wrote
}

fn write_plain_inlines(xml: &mut Xml, is_en: bool, inlines: &[ExportInline]) {
    for inline in inlines {
        match inline {
            ExportInline::Text { text, marks } => write_plain_text(xml, text, marks.as_ref()),
            ExportInline::HardBreak => {
                xml.start("w:r", &[]);
                xml.empty("w:br", &[]);
                xml.end("w:r");
            }
            ExportInline::MathInline { latex, .. } => write_plain_text(xml, latex, None),
            ExportInline::Image { src, alt, .. } => {
                let label = if alt.trim().is_empty() { src } else { alt };
                let text = super::image_placeholder_text(is_en, label);
                write_plain_text(xml, &text, None);
            }
            ExportInline::FootnoteRef { label } => {
                write_plain_text(xml, &format!("[{label}]"), None);
            }
        }
    }
}

fn write_plain_text(xml: &mut Xml, text: &str, marks: Option<&ExportMarks>) {
    xml.start("w:r", &[]);
    if let Some(marks) = marks.filter(|marks| !marks.is_empty()) {
        xml.start("w:rPr", &[]);
        if marks.code == Some(true) || marks.keyboard == Some(true) {
            xml.empty(
                "w:rFonts",
                &[
                    ("w:ascii", "Consolas"),
                    ("w:hAnsi", "Consolas"),
                    ("w:eastAsia", "Microsoft YaHei"),
                ],
            );
        }
        if marks.bold == Some(true) {
            xml.empty("w:b", &[]);
        }
        if marks.italic == Some(true) {
            xml.empty("w:i", &[]);
        }
        if marks.strike == Some(true) {
            xml.empty("w:strike", &[]);
        }
        if let Some(color) = marks.valid_color() {
            xml.empty("w:color", &[("w:val", &color[1..])]);
        }
        if marks.sup == Some(true) {
            xml.empty("w:vertAlign", &[("w:val", "superscript")]);
        } else if marks.sub == Some(true) {
            xml.empty("w:vertAlign", &[("w:val", "subscript")]);
        }
        xml.end("w:rPr");
    }
    xml.preserve_text(text);
    xml.end("w:r");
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

fn styles_xml() -> Vec<u8> {
    let mut xml = Xml::new();
    xml.start("w:styles", &[("xmlns:w", W_NS)]);
    xml.start("w:docDefaults", &[]);
    xml.start("w:rPrDefault", &[]);
    xml.start("w:rPr", &[]);
    xml.empty(
        "w:rFonts",
        &[
            ("w:ascii", "Microsoft YaHei"),
            ("w:hAnsi", "Microsoft YaHei"),
            ("w:eastAsia", "Microsoft YaHei"),
            ("w:cs", "Microsoft YaHei"),
        ],
    );
    xml.empty("w:sz", &[("w:val", "22")]);
    xml.empty("w:szCs", &[("w:val", "22")]);
    xml.end("w:rPr");
    xml.end("w:rPrDefault");
    xml.start("w:pPrDefault", &[]);
    xml.start("w:pPr", &[]);
    xml.empty(
        "w:spacing",
        &[
            ("w:after", "120"),
            ("w:line", "276"),
            ("w:lineRule", "auto"),
        ],
    );
    xml.end("w:pPr");
    xml.end("w:pPrDefault");
    xml.end("w:docDefaults");

    xml.start(
        "w:style",
        &[
            ("w:type", "paragraph"),
            ("w:default", "1"),
            ("w:styleId", "Normal"),
        ],
    );
    xml.empty("w:name", &[("w:val", "Normal")]);
    xml.empty("w:qFormat", &[]);
    xml.end("w:style");

    let headings = [
        (1, 36, 0),
        (2, 32, 1),
        (3, 28, 2),
        (4, 26, 3),
        (5, 24, 4),
        (6, 22, 5),
    ];
    for (level, size, outline) in headings {
        let style = format!("Heading{level}");
        let name = format!("heading {level}");
        let outline = outline.to_string();
        let size = size.to_string();
        xml.start("w:style", &[("w:type", "paragraph"), ("w:styleId", &style)]);
        xml.empty("w:name", &[("w:val", &name)]);
        xml.empty("w:basedOn", &[("w:val", "Normal")]);
        xml.empty("w:next", &[("w:val", "Normal")]);
        xml.empty("w:qFormat", &[]);
        xml.start("w:pPr", &[]);
        xml.empty("w:keepNext", &[]);
        xml.empty("w:spacing", &[("w:before", "240"), ("w:after", "120")]);
        xml.empty("w:outlineLvl", &[("w:val", &outline)]);
        xml.end("w:pPr");
        xml.start("w:rPr", &[]);
        xml.empty("w:b", &[]);
        xml.empty("w:sz", &[("w:val", &size)]);
        xml.empty("w:szCs", &[("w:val", &size)]);
        xml.end("w:rPr");
        xml.end("w:style");
    }

    xml.start(
        "w:style",
        &[("w:type", "paragraph"), ("w:styleId", "Title")],
    );
    xml.empty("w:name", &[("w:val", "Title")]);
    xml.empty("w:basedOn", &[("w:val", "Normal")]);
    xml.empty("w:qFormat", &[]);
    xml.start("w:pPr", &[]);
    xml.empty("w:spacing", &[("w:after", "240")]);
    xml.empty("w:jc", &[("w:val", "center")]);
    xml.end("w:pPr");
    xml.start("w:rPr", &[]);
    xml.empty("w:b", &[]);
    xml.empty("w:sz", &[("w:val", "40")]);
    xml.empty("w:szCs", &[("w:val", "40")]);
    xml.end("w:rPr");
    xml.end("w:style");

    xml.start("w:style", &[("w:type", "paragraph"), ("w:styleId", "Code")]);
    xml.empty("w:name", &[("w:val", "Code")]);
    xml.empty("w:basedOn", &[("w:val", "Normal")]);
    xml.empty("w:qFormat", &[]);
    xml.start("w:pPr", &[]);
    xml.empty(
        "w:shd",
        &[
            ("w:val", "clear"),
            ("w:color", "auto"),
            ("w:fill", "F6F8FA"),
        ],
    );
    xml.empty(
        "w:spacing",
        &[("w:before", "80"), ("w:after", "80"), ("w:line", "240")],
    );
    xml.empty("w:ind", &[("w:left", "120"), ("w:right", "120")]);
    xml.end("w:pPr");
    xml.start("w:rPr", &[]);
    xml.empty(
        "w:rFonts",
        &[
            ("w:ascii", "Consolas"),
            ("w:hAnsi", "Consolas"),
            ("w:eastAsia", "Microsoft YaHei"),
            ("w:cs", "Consolas"),
        ],
    );
    xml.empty("w:sz", &[("w:val", "20")]);
    xml.end("w:rPr");
    xml.end("w:style");

    xml.start(
        "w:style",
        &[("w:type", "paragraph"), ("w:styleId", "Quote")],
    );
    xml.empty("w:name", &[("w:val", "Quote")]);
    xml.empty("w:basedOn", &[("w:val", "Normal")]);
    xml.start("w:pPr", &[]);
    xml.start("w:pBdr", &[]);
    xml.empty(
        "w:left",
        &[
            ("w:val", "single"),
            ("w:sz", "18"),
            ("w:space", "8"),
            ("w:color", "CCCCCC"),
        ],
    );
    xml.end("w:pBdr");
    xml.empty("w:ind", &[("w:left", "360")]);
    xml.end("w:pPr");
    xml.start("w:rPr", &[]);
    xml.empty("w:i", &[]);
    xml.empty("w:color", &[("w:val", "555555")]);
    xml.end("w:rPr");
    xml.end("w:style");

    xml.start(
        "w:style",
        &[("w:type", "paragraph"), ("w:styleId", "ListParagraph")],
    );
    xml.empty("w:name", &[("w:val", "List Paragraph")]);
    xml.empty("w:basedOn", &[("w:val", "Normal")]);
    xml.empty("w:qFormat", &[]);
    xml.end("w:style");

    xml.start(
        "w:style",
        &[("w:type", "paragraph"), ("w:styleId", "Caption")],
    );
    xml.empty("w:name", &[("w:val", "Caption")]);
    xml.empty("w:basedOn", &[("w:val", "Normal")]);
    xml.empty("w:qFormat", &[]);
    xml.start("w:rPr", &[]);
    xml.empty("w:i", &[]);
    xml.empty("w:sz", &[("w:val", "18")]);
    xml.end("w:rPr");
    xml.end("w:style");

    xml.start(
        "w:style",
        &[("w:type", "character"), ("w:styleId", "FootnoteReference")],
    );
    xml.empty("w:name", &[("w:val", "footnote reference")]);
    xml.start("w:rPr", &[]);
    xml.empty("w:vertAlign", &[("w:val", "superscript")]);
    xml.end("w:rPr");
    xml.end("w:style");

    xml.end("w:styles");
    xml.finish()
}

fn numbering_xml(numbering: &[(u32, u8, u32)]) -> Vec<u8> {
    let mut xml = Xml::new();
    xml.start("w:numbering", &[("xmlns:w", W_NS)]);

    xml.start("w:abstractNum", &[("w:abstractNumId", "1")]);
    xml.empty("w:multiLevelType", &[("w:val", "hybridMultilevel")]);
    for level in 0..9 {
        let level_text = level.to_string();
        let left = (720 + level * 360).to_string();
        let bullet = match level % 3 {
            0 => "•",
            1 => "○",
            _ => "▪",
        };
        xml.start("w:lvl", &[("w:ilvl", &level_text)]);
        xml.empty("w:start", &[("w:val", "1")]);
        xml.empty("w:numFmt", &[("w:val", "bullet")]);
        xml.empty("w:lvlText", &[("w:val", bullet)]);
        xml.empty("w:lvlJc", &[("w:val", "left")]);
        xml.start("w:pPr", &[]);
        xml.empty("w:ind", &[("w:left", &left), ("w:hanging", "360")]);
        xml.end("w:pPr");
        xml.start("w:rPr", &[]);
        xml.empty(
            "w:rFonts",
            &[
                ("w:ascii", "Segoe UI Symbol"),
                ("w:hAnsi", "Segoe UI Symbol"),
                ("w:hint", "default"),
            ],
        );
        xml.end("w:rPr");
        xml.end("w:lvl");
    }
    xml.end("w:abstractNum");

    xml.start("w:abstractNum", &[("w:abstractNumId", "2")]);
    xml.empty("w:multiLevelType", &[("w:val", "hybridMultilevel")]);
    for level in 0..9 {
        let level_text = level.to_string();
        let left = (720 + level * 360).to_string();
        let mut pattern = String::new();
        for depth in 0..=level {
            pattern.push_str(&format!("%{}", depth + 1));
            pattern.push('.');
        }
        xml.start("w:lvl", &[("w:ilvl", &level_text)]);
        xml.empty("w:start", &[("w:val", "1")]);
        xml.empty("w:numFmt", &[("w:val", "decimal")]);
        xml.empty("w:lvlText", &[("w:val", &pattern)]);
        xml.empty("w:lvlJc", &[("w:val", "left")]);
        xml.start("w:pPr", &[]);
        xml.empty("w:ind", &[("w:left", &left), ("w:hanging", "360")]);
        xml.end("w:pPr");
        xml.end("w:lvl");
    }
    xml.end("w:abstractNum");

    for (num_id, abstract_id, start) in numbering {
        let num_id_text = num_id.to_string();
        let abstract_text = abstract_id.to_string();
        let start_text = start.to_string();
        xml.start("w:num", &[("w:numId", &num_id_text)]);
        xml.empty("w:abstractNumId", &[("w:val", &abstract_text)]);
        xml.start("w:lvlOverride", &[("w:ilvl", "0")]);
        xml.empty("w:startOverride", &[("w:val", &start_text)]);
        xml.end("w:lvlOverride");
        xml.end("w:num");
    }
    xml.end("w:numbering");
    xml.finish()
}

fn settings_xml() -> Vec<u8> {
    let mut xml = Xml::new();
    xml.start("w:settings", &[("xmlns:w", W_NS)]);
    xml.start("w:footnotePr", &[]);
    xml.empty("w:footnote", &[("w:id", "-1")]);
    xml.empty("w:footnote", &[("w:id", "0")]);
    xml.end("w:footnotePr");
    xml.start("w:compat", &[]);
    xml.empty(
        "w:compatSetting",
        &[
            ("w:name", "compatibilityMode"),
            ("w:uri", "http://schemas.microsoft.com/office/word"),
            ("w:val", "15"),
        ],
    );
    xml.end("w:compat");
    xml.end("w:settings");
    xml.finish()
}

fn content_types_xml() -> Vec<u8> {
    let mut xml = Xml::new();
    xml.start(
        "Types",
        &[(
            "xmlns",
            "http://schemas.openxmlformats.org/package/2006/content-types",
        )],
    );
    xml.empty(
        "Default",
        &[
            ("Extension", "rels"),
            (
                "ContentType",
                "application/vnd.openxmlformats-package.relationships+xml",
            ),
        ],
    );
    xml.empty(
        "Default",
        &[("Extension", "xml"), ("ContentType", "application/xml")],
    );
    xml.empty(
        "Default",
        &[("Extension", "png"), ("ContentType", "image/png")],
    );
    xml.empty(
        "Default",
        &[("Extension", "jpg"), ("ContentType", "image/jpeg")],
    );
    for (part, content_type) in [
        (
            "/docProps/core.xml",
            "application/vnd.openxmlformats-package.core-properties+xml",
        ),
        (
            "/word/document.xml",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml",
        ),
        (
            "/word/styles.xml",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml",
        ),
        (
            "/word/numbering.xml",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml",
        ),
        (
            "/word/footnotes.xml",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml",
        ),
        (
            "/word/settings.xml",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml",
        ),
    ] {
        xml.empty(
            "Override",
            &[("PartName", part), ("ContentType", content_type)],
        );
    }
    xml.end("Types");
    xml.finish()
}

fn package_rels_xml() -> Vec<u8> {
    let mut xml = Xml::new();
    xml.start("Relationships", &[("xmlns", PKG_REL_NS)]);
    xml.empty(
        "Relationship",
        &[
            ("Id", "rId1"),
            (
                "Type",
                "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument",
            ),
            ("Target", "word/document.xml"),
        ],
    );
    xml.empty(
        "Relationship",
        &[
            ("Id", "rId2"),
            (
                "Type",
                "http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties",
            ),
            ("Target", "docProps/core.xml"),
        ],
    );
    xml.end("Relationships");
    xml.finish()
}

fn core_properties_xml(title: &str) -> Vec<u8> {
    let mut xml = Xml::new();
    xml.start(
        "cp:coreProperties",
        &[
            (
                "xmlns:cp",
                "http://schemas.openxmlformats.org/package/2006/metadata/core-properties",
            ),
            ("xmlns:dc", "http://purl.org/dc/elements/1.1/"),
            ("xmlns:dcterms", "http://purl.org/dc/terms/"),
            ("xmlns:dcmitype", "http://purl.org/dc/dcmitype/"),
            ("xmlns:xsi", "http://www.w3.org/2001/XMLSchema-instance"),
        ],
    );
    xml.start("dc:title", &[]);
    xml.text(title);
    xml.end("dc:title");
    xml.end("cp:coreProperties");
    xml.finish()
}

fn document_rels_xml(rels: &RelSet) -> Vec<u8> {
    let mut xml = Xml::new();
    xml.start("Relationships", &[("xmlns", PKG_REL_NS)]);
    for (id, kind, target) in [
        (
            "rId1",
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles",
            "styles.xml",
        ),
        (
            "rId2",
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering",
            "numbering.xml",
        ),
        (
            "rId3",
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes",
            "footnotes.xml",
        ),
        (
            "rId4",
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings",
            "settings.xml",
        ),
    ] {
        xml.empty(
            "Relationship",
            &[
                ("Id", id),
                ("Type", kind),
                ("Target", target),
                ("TargetMode", "Internal"),
            ],
        );
    }
    for (id, target, external) in &rels.entries {
        let relationship_type = if *external {
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink"
        } else {
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image"
        };
        let target_mode = if *external { "External" } else { "Internal" };
        xml.empty(
            "Relationship",
            &[
                ("Id", id),
                ("Type", relationship_type),
                ("Target", target),
                ("TargetMode", target_mode),
            ],
        );
    }
    xml.end("Relationships");
    xml.finish()
}

fn zip_add(
    zip: &mut zip::ZipWriter<std::io::Cursor<Vec<u8>>>,
    name: &str,
    bytes: &[u8],
) -> Result<(), String> {
    let options = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated)
        .unix_permissions(0o644);
    zip.start_file(name, options)
        .map_err(|e| format!("EXPORT_IO:zip:{e}"))?;
    zip.write_all(bytes)
        .map_err(|e| format!("EXPORT_IO:zip:{e}"))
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::export::MediaResolver;
    use quick_xml::Reader;
    use quick_xml::events::Event as XmlEvent;
    use std::collections::HashSet;
    use std::io::Read;
    use std::path::{Path, PathBuf};

    fn temp_dir(tag: &str) -> PathBuf {
        crate::paths::storage_test_dir(&format!("docx-{tag}"))
    }

    fn png_bytes(width: u32, height: u32) -> Vec<u8> {
        let image = image::RgbaImage::from_pixel(width, height, image::Rgba([1, 2, 3, 255]));
        let mut out = Vec::new();
        image::DynamicImage::ImageRgba8(image)
            .write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
            .unwrap();
        out
    }

    fn sample_ir(dir: &std::path::Path) -> MarkdownExportIr {
        std::fs::write(dir.join("pic.png"), png_bytes(8, 6)).unwrap();
        let marks = ExportMarks {
            bold: Some(true),
            italic: Some(true),
            underline: Some(true),
            strike: Some(true),
            highlight: Some(true),
            code: Some(true),
            keyboard: Some(true),
            sup: Some(true),
            sub: Some(true),
            color: Some("#112233".into()),
            href: Some("https://example.test/x?a=1&b=2".into()),
        };
        let text = ExportInline::Text {
            text: "<tag> & \"quoted\"".into(),
            marks: Some(marks),
        };
        let mut footnotes = std::collections::BTreeMap::new();
        footnotes.insert(
            "note".to_string(),
            vec![ExportBlock::Paragraph {
                align: None,
                inlines: vec![ExportInline::Text {
                    text: "footnote body".into(),
                    marks: None,
                }],
            }],
        );
        MarkdownExportIr {
            title: "示例文档".into(),
            doc_path: Some(dir.join("doc.md").to_string_lossy().to_string()),
            blocks: vec![
                ExportBlock::Heading {
                    level: 1,
                    inlines: vec![ExportInline::Text {
                        text: "标题".into(),
                        marks: None,
                    }],
                    anchor: Some("heading-one".into()),
                },
                ExportBlock::Paragraph {
                    align: Some(Align::Center),
                    inlines: vec![
                        text.clone(),
                        ExportInline::HardBreak,
                        ExportInline::Text {
                            text: "plain".into(),
                            marks: None,
                        },
                        ExportInline::FootnoteRef {
                            label: "note".into(),
                        },
                    ],
                },
                ExportBlock::CodeBlock {
                    lang: "rust".into(),
                    code: "fn main() {\n    // <unsafe>\n}".into(),
                },
                ExportBlock::Blockquote {
                    blocks: vec![ExportBlock::Paragraph {
                        align: None,
                        inlines: vec![ExportInline::Text {
                            text: "quote".into(),
                            marks: None,
                        }],
                    }],
                },
                ExportBlock::Callout {
                    kind: CalloutKind::Warning,
                    title: None,
                    blocks: vec![ExportBlock::Paragraph {
                        align: None,
                        inlines: vec![ExportInline::Text {
                            text: "careful".into(),
                            marks: None,
                        }],
                    }],
                },
                ExportBlock::List {
                    ordered: true,
                    start: 3,
                    items: vec![
                        super::super::ExportListItem {
                            checked: Some(true),
                            blocks: vec![ExportBlock::Paragraph {
                                align: None,
                                inlines: vec![ExportInline::Text {
                                    text: "task".into(),
                                    marks: None,
                                }],
                            }],
                        },
                        super::super::ExportListItem {
                            checked: None,
                            blocks: vec![ExportBlock::Paragraph {
                                align: None,
                                inlines: vec![ExportInline::Text {
                                    text: "plain item".into(),
                                    marks: None,
                                }],
                            }],
                        },
                    ],
                },
                ExportBlock::Table {
                    rows: vec![
                        super::super::ExportTableRow {
                            header: true,
                            cells: vec![super::super::ExportTableCell {
                                align: Align::Center,
                                inlines: vec![ExportInline::Text {
                                    text: "H".into(),
                                    marks: None,
                                }],
                            }],
                        },
                        super::super::ExportTableRow {
                            header: false,
                            cells: vec![super::super::ExportTableCell {
                                align: Align::Left,
                                inlines: vec![ExportInline::Text {
                                    text: "C".into(),
                                    marks: None,
                                }],
                            }],
                        },
                    ],
                },
                ExportBlock::HorizontalRule,
                ExportBlock::MathBlock {
                    latex: "x^2".into(),
                    svg: Some("<svg/>".into()),
                    png_base64: Some(crate::commands::misc::base64_encode(&png_bytes(4, 4))),
                    width_px: Some(40),
                    height_px: Some(40),
                },
                ExportBlock::MermaidBlock {
                    code: "graph TD; A-->B".into(),
                    svg: None,
                    png_base64: None,
                    width_px: None,
                    height_px: None,
                },
                ExportBlock::ImageBlock {
                    src: "pic.png".into(),
                    alt: "picture".into(),
                    width_px: Some(100),
                    height_px: None,
                },
                ExportBlock::Details {
                    summary: "details".into(),
                    blocks: vec![ExportBlock::Paragraph {
                        align: None,
                        inlines: vec![ExportInline::Text {
                            text: "inner".into(),
                            marks: None,
                        }],
                    }],
                },
            ],
            footnotes,
            language: None,
        }
    }

    fn parse_all(xml: &[u8]) {
        let mut reader = Reader::from_reader(xml);
        loop {
            match reader.read_event() {
                Ok(XmlEvent::Eof) => break,
                Ok(_) => {}
                Err(error) => panic!("invalid xml: {error}"),
            }
        }
    }

    #[test]
    fn builds_complete_package_with_consistent_rels() {
        let dir = temp_dir("package");
        let ir = sample_ir(&dir);
        let media = MediaResolver::new(
            crate::export::MediaMode::Docx,
            dir.join("config"),
            &ir,
            Default::default(),
        );
        let bytes = build_docx(&ir, &media).unwrap();
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        let names: HashSet<String> = archive
            .file_names()
            .filter_map(Result::ok)
            .map(|name| name.to_string())
            .collect();
        for required in [
            "[Content_Types].xml",
            "_rels/.rels",
            "word/document.xml",
            "word/_rels/document.xml.rels",
            "word/styles.xml",
            "word/numbering.xml",
            "word/footnotes.xml",
            "word/settings.xml",
            "docProps/core.xml",
        ] {
            assert!(names.contains(required), "missing {required}");
        }
        for name in &names {
            if name.ends_with(".xml") || name.ends_with(".rels") {
                let mut content = Vec::new();
                archive
                    .by_name(name)
                    .unwrap()
                    .read_to_end(&mut content)
                    .unwrap();
                parse_all(&content);
            }
        }

        let mut document = String::new();
        archive
            .by_name("word/document.xml")
            .unwrap()
            .read_to_string(&mut document)
            .unwrap();
        assert!(document.contains("&lt;tag&gt; &amp;"));
        assert!(!document.contains("<tag>"));
        let mut rels = String::new();
        archive
            .by_name("word/_rels/document.xml.rels")
            .unwrap()
            .read_to_string(&mut rels)
            .unwrap();
        for id in relationship_ids(&document) {
            assert!(rels.contains(&format!("Id=\"{id}\"")), "missing rel {id}");
        }
        for target in internal_targets(&rels) {
            let part = format!("word/{target}");
            assert!(names.contains(&part), "missing part {part}");
        }
        let mut image = Vec::new();
        archive
            .by_name("word/media/image1.png")
            .unwrap()
            .read_to_end(&mut image)
            .unwrap();
        assert!(image.starts_with(b"\x89PNG\r\n\x1a\n"));
    }

    #[test]
    fn user_text_round_trips_after_unescape() {
        let dir = temp_dir("escape");
        let ir = sample_ir(&dir);
        let media = MediaResolver::new(
            crate::export::MediaMode::Docx,
            dir.join("config"),
            &ir,
            Default::default(),
        );
        let bytes = build_docx(&ir, &media).unwrap();
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        let mut document = String::new();
        archive
            .by_name("word/document.xml")
            .unwrap()
            .read_to_string(&mut document)
            .unwrap();
        let mut reader = Reader::from_str(&document);
        let mut text = String::new();
        loop {
            match reader.read_event() {
                Ok(XmlEvent::Text(value)) => {
                    text.push_str(value.xml10_content().as_ref());
                }
                Ok(XmlEvent::GeneralRef(value)) => {
                    if let Some(character) = value.resolve_char_ref().ok().flatten() {
                        text.push(character);
                    } else if let Some(resolved) =
                        quick_xml::escape::resolve_predefined_entity(value.as_ref())
                    {
                        text.push_str(resolved);
                    } else {
                        text.push('&');
                        text.push_str(value.as_ref());
                        text.push(';');
                    }
                }
                Ok(XmlEvent::Eof) => break,
                Ok(_) => {}
                Err(error) => panic!("invalid xml: {error}"),
            }
        }
        assert!(text.contains("<tag> & \"quoted\""), "{text}");
    }

    #[test]
    fn invalid_xml_control_characters_are_stripped() {
        let dir = temp_dir("control");
        let mut ir = sample_ir(&dir);
        ir.blocks.push(ExportBlock::Paragraph {
            align: None,
            inlines: vec![ExportInline::Text {
                text: "a\u{0}b\u{1}c".into(),
                marks: None,
            }],
        });
        let media = MediaResolver::new(
            crate::export::MediaMode::Docx,
            dir.join("config"),
            &ir,
            Default::default(),
        );
        let bytes = build_docx(&ir, &media).unwrap();
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        let mut document = String::new();
        archive
            .by_name("word/document.xml")
            .unwrap()
            .read_to_string(&mut document)
            .unwrap();
        assert!(!document.contains('\u{0}'));
        assert!(!document.contains('\u{1}'));
        assert!(document.contains("abc"));
    }

    fn package_part(ir: &MarkdownExportIr, part: &str) -> String {
        let media = MediaResolver::new(
            crate::export::MediaMode::Docx,
            std::env::temp_dir().join("ziedit-docx-part"),
            ir,
            Default::default(),
        );
        let bytes = build_docx(ir, &media).unwrap();
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        let mut text = String::new();
        archive
            .by_name(part)
            .unwrap()
            .read_to_string(&mut text)
            .unwrap();
        text
    }

    fn element_values(xml: &str, element: &str) -> Vec<String> {
        let marker = format!("<{element} w:val=\"");
        let mut out = Vec::new();
        let mut rest = xml;
        while let Some(start) = rest.find(&marker) {
            let after = &rest[start + marker.len()..];
            let Some(end) = after.find('"') else {
                break;
            };
            out.push(after[..end].to_string());
            rest = &after[end..];
        }
        out
    }

    fn bookmark_names(xml: &str) -> Vec<String> {
        let marker = "<w:bookmarkStart ";
        let mut out = Vec::new();
        let mut rest = xml;
        while let Some(start) = rest.find(marker) {
            let after = &rest[start..];
            let segment = after.split("/>").next().unwrap_or("");
            if let Some(position) = segment.find("w:name=\"") {
                let tail = &segment[position + 8..];
                if let Some(end) = tail.find('"') {
                    out.push(tail[..end].to_string());
                }
            }
            rest = &after[marker.len()..];
        }
        out
    }

    #[test]
    fn nested_lists_use_flat_levels_and_own_numbering() {
        let dir = temp_dir("nested-list");
        let mut ir = sample_ir(&dir);
        let paragraph = |text: &str| ExportBlock::Paragraph {
            align: None,
            inlines: vec![ExportInline::Text {
                text: text.into(),
                marks: None,
            }],
        };
        ir.blocks = vec![ExportBlock::List {
            ordered: true,
            start: 1,
            items: vec![super::super::ExportListItem {
                checked: None,
                blocks: vec![
                    paragraph("outer"),
                    ExportBlock::List {
                        ordered: false,
                        start: 1,
                        items: vec![super::super::ExportListItem {
                            checked: None,
                            blocks: vec![paragraph("inner")],
                        }],
                    },
                ],
            }],
        }];
        let document = package_part(&ir, "word/document.xml");
        let levels = element_values(&document, "w:ilvl");
        assert_eq!(levels.len(), 2, "{document}");
        assert!(levels.iter().all(|level| level == "0"), "{document}");
        let numbers = element_values(&document, "w:numId");
        assert_eq!(numbers.len(), 2, "{document}");
        assert_ne!(numbers[0], numbers[1], "{document}");
        // 嵌套层以缩进表达：内层列表段落左缩进 720 + 360
        assert!(document.contains("w:left=\"1080\""), "{document}");
    }

    #[test]
    fn colliding_bookmarks_get_unique_names() {
        let dir = temp_dir("bookmarks");
        let mut ir = sample_ir(&dir);
        let heading = |anchor: &str| ExportBlock::Heading {
            level: 2,
            anchor: Some(anchor.into()),
            inlines: vec![ExportInline::Text {
                text: anchor.into(),
                marks: None,
            }],
        };
        let long = "x".repeat(45);
        ir.blocks = vec![
            heading("a-b"),
            heading("a_b"),
            heading(&format!("{long}a")),
            heading(&format!("{long}b")),
        ];
        let document = package_part(&ir, "word/document.xml");
        let names = bookmark_names(&document);
        assert!(names.contains(&"b_a_b".to_string()), "{names:?}");
        assert!(names.contains(&"b_a_b_2".to_string()), "{names:?}");
        let unique: HashSet<&String> = names.iter().collect();
        assert_eq!(unique.len(), names.len(), "{names:?}");
        assert!(names.iter().all(|name| name.chars().count() <= 40));
    }

    #[test]
    fn footnote_without_blocks_gets_a_paragraph_and_details_keeps_summary() {
        let dir = temp_dir("footnotes");
        let mut ir = sample_ir(&dir);
        ir.footnotes.clear();
        ir.footnotes.insert("empty".to_string(), Vec::new());
        let footnotes = package_part(&ir, "word/footnotes.xml");
        assert!(
            footnotes.contains("<w:footnote w:id=\"1\"><w:p></w:p></w:footnote>"),
            "{footnotes}"
        );

        ir.footnotes.clear();
        ir.footnotes.insert(
            "details".to_string(),
            vec![ExportBlock::Details {
                summary: "summary text".into(),
                blocks: vec![ExportBlock::Paragraph {
                    align: None,
                    inlines: vec![ExportInline::Text {
                        text: "detail body".into(),
                        marks: None,
                    }],
                }],
            }],
        );
        let footnotes = package_part(&ir, "word/footnotes.xml");
        let summary = footnotes.find("summary text").expect("summary");
        let body = footnotes.find("detail body").expect("body");
        assert!(summary < body, "{footnotes}");
    }

    #[test]
    fn footnote_callout_keeps_custom_title_before_body() {
        let dir = temp_dir("footnote-callout");
        let mut ir = sample_ir(&dir);
        ir.footnotes.clear();
        ir.footnotes.insert(
            "callout".to_string(),
            vec![ExportBlock::Callout {
                kind: CalloutKind::Warning,
                title: Some("  自定义标题  ".into()),
                blocks: vec![ExportBlock::Paragraph {
                    align: None,
                    inlines: vec![ExportInline::Text {
                        text: "callout body".into(),
                        marks: None,
                    }],
                }],
            }],
        );
        let footnotes = package_part(&ir, "word/footnotes.xml");
        // trim 后的自定义标题出现在平铺的正文段之前（HTML/PDF 同样保留标题）
        let title = footnotes
            .find("自定义标题")
            .expect("trimmed custom title kept");
        let body = footnotes.find("callout body").expect("body");
        assert!(title < body, "{footnotes}");
    }

    #[test]
    fn missing_image_degrades_to_text() {
        let dir = temp_dir("missing");
        let mut ir = sample_ir(&dir);
        ir.blocks.push(ExportBlock::ImageBlock {
            src: "gone.png".into(),
            alt: "gone".into(),
            width_px: None,
            height_px: None,
        });
        let media = MediaResolver::new(
            crate::export::MediaMode::Docx,
            dir.join("config"),
            &ir,
            Default::default(),
        );
        let _ = build_docx(&ir, &media).unwrap();
        assert!(
            media
                .warnings()
                .iter()
                .any(|warning| warning.starts_with("IMG_MISSING:"))
        );
    }

    fn relationship_ids(document: &str) -> HashSet<String> {
        let mut ids = HashSet::new();
        let mut reader = Reader::from_str(document);
        loop {
            match reader.read_event() {
                Ok(XmlEvent::Start(event)) | Ok(XmlEvent::Empty(event)) => {
                    for attr in event.attributes().flatten() {
                        if matches!(attr.key.as_ref(), "r:id" | "r:embed") {
                            ids.insert(attr.value.to_string());
                        }
                    }
                }
                Ok(XmlEvent::Eof) => break,
                _ => {}
            }
        }
        ids
    }

    fn internal_targets(rels: &str) -> Vec<String> {
        let mut targets = Vec::new();
        let mut reader = Reader::from_str(rels);
        loop {
            match reader.read_event() {
                Ok(XmlEvent::Empty(event)) => {
                    let mut target = None;
                    let mut internal = false;
                    for attr in event.attributes().flatten() {
                        match attr.key.as_ref() {
                            "Target" => {
                                target = Some(attr.value.to_string());
                            }
                            "TargetMode" => {
                                internal = attr.value.as_ref() == "Internal";
                            }
                            _ => {}
                        }
                    }
                    if internal && let Some(target) = target {
                        targets.push(target);
                    }
                }
                Ok(XmlEvent::Eof) => break,
                _ => {}
            }
        }
        targets
    }

    /// 构包并取出 document.xml 文本（图片经 MediaResolver 解析）。
    fn document_text(dir: &Path, ir: &MarkdownExportIr) -> String {
        let media = MediaResolver::new(
            crate::export::MediaMode::Docx,
            dir.join("config"),
            ir,
            Default::default(),
        );
        let bytes = build_docx(ir, &media).unwrap();
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        let mut document = String::new();
        archive
            .by_name("word/document.xml")
            .unwrap()
            .read_to_string(&mut document)
            .unwrap();
        document
    }

    #[test]
    fn jpeg_photo_embeds_original_part() {
        let dir = temp_dir("jpeg-docx");
        std::fs::write(dir.join("doc.md"), b"x").unwrap();
        let jpeg = {
            let mut image = image::RgbaImage::new(32, 24);
            let mut seed = 7u32;
            for pixel in image.pixels_mut() {
                seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                *pixel = image::Rgba([(seed >> 24) as u8, (seed >> 16) as u8, 255, 255]);
            }
            let mut out = Vec::new();
            image::DynamicImage::ImageRgba8(image)
                .write_to(
                    &mut std::io::Cursor::new(&mut out),
                    image::ImageFormat::Jpeg,
                )
                .unwrap();
            out
        };
        std::fs::write(dir.join("photo.jpg"), &jpeg).unwrap();
        let ir = MarkdownExportIr {
            title: "t".into(),
            doc_path: Some(dir.join("doc.md").to_string_lossy().to_string()),
            blocks: vec![ExportBlock::ImageBlock {
                src: "photo.jpg".into(),
                alt: "photo".into(),
                width_px: None,
                height_px: None,
            }],
            footnotes: std::collections::BTreeMap::new(),
            language: None,
        };
        let media = MediaResolver::new(
            crate::export::MediaMode::Docx,
            dir.join("config"),
            &ir,
            Default::default(),
        );
        let bytes = build_docx(&ir, &media).unwrap();
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        // 直通：媒体部件保持 .jpg 扩展名且字节与原文件一致
        let mut part = Vec::new();
        archive
            .by_name("word/media/image1.jpg")
            .unwrap()
            .read_to_end(&mut part)
            .unwrap();
        assert_eq!(part, jpeg);
        let mut content_types = String::new();
        archive
            .by_name("[Content_Types].xml")
            .unwrap()
            .read_to_string(&mut content_types)
            .unwrap();
        assert!(
            content_types.contains(r#"<Default Extension="jpg" ContentType="image/jpeg"/>"#),
            "{content_types}"
        );
    }

    #[test]
    fn figure_png_falls_back_to_source_when_budget_exhausted() {
        use crate::export::MAX_EMBEDDED_BYTES;
        let dir = temp_dir("figure-budget-docx");
        std::fs::write(dir.join("doc.md"), b"x").unwrap();
        let png = {
            let image = image::RgbaImage::from_pixel(4, 3, image::Rgba([10, 20, 30, 255]));
            let mut out = Vec::new();
            image::DynamicImage::ImageRgba8(image)
                .write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
                .unwrap();
            out
        };
        let ir = MarkdownExportIr {
            title: "t".into(),
            doc_path: Some(dir.join("doc.md").to_string_lossy().to_string()),
            blocks: vec![ExportBlock::MathBlock {
                latex: "E=mc^2".into(),
                svg: None,
                png_base64: Some(crate::commands::misc::base64_encode(&png)),
                width_px: Some(4),
                height_px: Some(3),
            }],
            footnotes: std::collections::BTreeMap::new(),
            language: None,
        };
        // 预算已被普通图片吃满：公式退回源码兜底文本，不再产出媒体部件
        let media = MediaResolver::new(
            crate::export::MediaMode::Docx,
            dir.join("config"),
            &ir,
            Default::default(),
        );
        media.fill_embedded_budget(MAX_EMBEDDED_BYTES);
        let bytes = build_docx(&ir, &media).unwrap();
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        let mut document = String::new();
        archive
            .by_name("word/document.xml")
            .unwrap()
            .read_to_string(&mut document)
            .unwrap();
        assert!(document.contains("E=mc^2"), "{document}");
        let mut has_media_parts = false;
        for i in 0..archive.len() {
            if let Ok(file) = archive.by_index(i)
                && file.name().unwrap().starts_with("word/media/")
            {
                has_media_parts = true;
            }
        }
        assert!(!has_media_parts);
        // 预算未满：同一段公式正常产出图片部件
        let media = MediaResolver::new(
            crate::export::MediaMode::Docx,
            dir.join("config"),
            &ir,
            Default::default(),
        );
        let bytes = build_docx(&ir, &media).unwrap();
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
        let mut media_parts = Vec::new();
        for i in 0..archive.len() {
            if let Ok(file) = archive.by_index(i)
                && file.name().unwrap().starts_with("word/media/")
            {
                media_parts.push(file.name().unwrap().to_string());
            }
        }
        assert!(!media_parts.is_empty(), "{media_parts:?}");
    }

    #[test]
    fn callout_titles_follow_ir_language() {
        let dir = temp_dir("callout-lang");
        std::fs::write(dir.join("doc.md"), b"x").unwrap();
        let kinds = [
            super::super::CalloutKind::Note,
            super::super::CalloutKind::Tip,
            super::super::CalloutKind::Important,
            super::super::CalloutKind::Warning,
            super::super::CalloutKind::Caution,
        ];
        let make_ir = |language: Option<&str>| MarkdownExportIr {
            title: "t".into(),
            doc_path: Some(dir.join("doc.md").to_string_lossy().to_string()),
            blocks: kinds
                .iter()
                .map(|kind| ExportBlock::Callout {
                    kind: *kind,
                    title: None,
                    blocks: Vec::new(),
                })
                .collect(),
            footnotes: std::collections::BTreeMap::new(),
            language: language.map(str::to_string),
        };
        let en = document_text(&dir, &make_ir(Some("en")));
        for label in ["Note", "Tip", "Important", "Warning", "Caution"] {
            assert!(en.contains(&format!(">{label}<")), "{label} missing: {en}");
        }
        assert!(!en.contains("提示"));

        let zh = document_text(&dir, &make_ir(None));
        for label in ["提示", "技巧", "重要", "警告", "注意"] {
            assert!(zh.contains(&format!(">{label}<")), "{label} missing: {zh}");
        }
    }

    #[test]
    fn image_placeholder_text_follows_ir_language() {
        let dir = temp_dir("placeholder-lang");
        std::fs::write(dir.join("doc.md"), b"x").unwrap();
        let make_ir = |language: Option<&str>| MarkdownExportIr {
            title: "t".into(),
            doc_path: Some(dir.join("doc.md").to_string_lossy().to_string()),
            blocks: vec![ExportBlock::ImageBlock {
                src: "gone.png".into(),
                alt: "gone".into(),
                width_px: None,
                height_px: None,
            }],
            footnotes: std::collections::BTreeMap::new(),
            language: language.map(str::to_string),
        };
        let en = document_text(&dir, &make_ir(Some("en")));
        assert!(en.contains("[Image: gone]"), "{en}");
        let zh = document_text(&dir, &make_ir(None));
        assert!(zh.contains("[图片：gone]"), "{zh}");
    }
}
