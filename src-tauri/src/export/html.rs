//! html —— 白底 A4 打印 HTML 与 SVG 白名单净化。
//! 所有正文文本严格转义；SVG 经 quick-xml 二次解析后只按白名单重发，脚本与外链一律剥离。
use super::{
    CalloutKind, ExportBlock, ExportInline, ExportTableRow, MarkdownExportIr, Media, MediaResolver,
    figure_fallback_text, figure_png,
};
use std::collections::{BTreeMap, HashMap};
use std::fmt::Write as _;

/// 打印 HTML 及其图片载荷（索引、MIME、字节）
pub struct PrintHtml {
    pub html: String,
    pub images: Vec<(String, String, Vec<u8>)>,
}

enum ImageSink {
    DataUrls,
    Print {
        token: String,
        index: HashMap<String, usize>,
        images: Vec<(String, String, Vec<u8>)>,
    },
}

struct Emitter<'a> {
    ir: &'a MarkdownExportIr,
    media: &'a MediaResolver,
    out: String,
    sink: ImageSink,
    footnote_index: BTreeMap<String, usize>,
    footnote_seq: usize,
}

/// 生成独立可打开的打印 HTML（图片内联为 data: URL）。
pub fn build_html(
    ir: &MarkdownExportIr,
    media: &MediaResolver,
    title: &str,
) -> Result<String, String> {
    let mut emitter = Emitter::new(ir, media, ImageSink::DataUrls);
    let html = emitter.render(title)?;
    Ok(html)
}

/// 打印通道图片来源（与前端 zassetUrl 同一平台规则）：Windows 的 WebView2 只经合成的
/// `http://<scheme>.localhost` 源提供自定义协议，原始 `zprint://` 形式的子资源请求不会被接管；
/// macOS / Linux 直接注册原始协议。
pub fn print_origin() -> &'static str {
    if cfg!(windows) {
        "http://zprint.localhost"
    } else {
        "zprint://localhost"
    }
}

/// 生成供一次性打印通道使用的 HTML：图片走同 token 的 `/img/<idx>` 资源路径。
/// `token` 是本次打印的真实一次性令牌：图片地址直接带真实令牌生成，不对整篇 HTML 做占位符替换
/// （替换会改写正文里恰好含有占位符字样的文本）。
pub fn build_print_html(
    ir: &MarkdownExportIr,
    media: &MediaResolver,
    title: &str,
    token: &str,
) -> Result<PrintHtml, String> {
    let mut emitter = Emitter::new(
        ir,
        media,
        ImageSink::Print {
            token: token.to_string(),
            index: HashMap::new(),
            images: Vec::new(),
        },
    );
    let html = emitter.render(title)?;
    let images = match emitter.sink {
        ImageSink::Print { images, .. } => images,
        ImageSink::DataUrls => Vec::new(),
    };
    Ok(PrintHtml { html, images })
}

impl<'a> Emitter<'a> {
    fn new(ir: &'a MarkdownExportIr, media: &'a MediaResolver, sink: ImageSink) -> Self {
        let footnote_index = ir
            .footnotes
            .keys()
            .enumerate()
            .map(|(index, label)| (label.clone(), index + 1))
            .collect();
        Self {
            ir,
            media,
            out: String::new(),
            sink,
            footnote_index,
            footnote_seq: 0,
        }
    }

    fn render(&mut self, title: &str) -> Result<String, String> {
        // 界面语言决定 <html lang> 与正文标题 / 占位文案
        let lang = if self.ir.is_english() { "en" } else { "zh-CN" };
        self.out.push_str("<!DOCTYPE html><html lang=\"");
        self.out.push_str(lang);
        self.out.push_str("\"><head><meta charset=\"utf-8\">");
        self.out
            .push_str("<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">");
        self.out.push_str("<title>");
        escape_into(&mut self.out, title);
        self.out.push_str("</title><style>");
        self.out.push_str(STYLE);
        self.out.push_str("</style></head><body>");
        self.write_blocks(&self.ir.blocks);
        self.write_footnotes();
        self.out.push_str("</body></html>");
        Ok(std::mem::take(&mut self.out))
    }

    fn write_blocks(&mut self, blocks: &[ExportBlock]) {
        for block in blocks {
            self.write_block(block);
        }
    }

    fn write_block(&mut self, block: &ExportBlock) {
        match block {
            ExportBlock::Heading {
                level,
                inlines,
                anchor,
            } => {
                let level = (*level).clamp(1, 6);
                let _ = write!(self.out, "<h{level}");
                if let Some(anchor) = anchor.as_deref().filter(|anchor| !anchor.is_empty()) {
                    let _ = write!(self.out, " id=\"");
                    escape_into(&mut self.out, anchor);
                    self.out.push('"');
                }
                self.out.push('>');
                self.write_inlines(inlines);
                let _ = write!(self.out, "</h{level}>");
            }
            ExportBlock::Paragraph { align, inlines } => {
                match align {
                    Some(align) => {
                        let _ = write!(self.out, "<p style=\"text-align:{}\">", align.css());
                    }
                    None => self.out.push_str("<p>"),
                }
                self.write_inlines(inlines);
                self.out.push_str("</p>");
            }
            ExportBlock::CodeBlock { lang, code } => {
                self.out.push_str("<pre class=\"code\"><code");
                let lang = sanitize_class(lang);
                if !lang.is_empty() {
                    self.out.push_str(" class=\"language-");
                    escape_into(&mut self.out, &lang);
                    self.out.push('"');
                }
                self.out.push('>');
                escape_into(&mut self.out, code);
                self.out.push_str("</code></pre>");
            }
            ExportBlock::Blockquote { blocks } => {
                self.out.push_str("<blockquote>");
                self.write_blocks(blocks);
                self.out.push_str("</blockquote>");
            }
            ExportBlock::Callout {
                kind,
                title,
                blocks,
            } => {
                self.write_callout(*kind, title.as_deref(), blocks);
            }
            ExportBlock::List {
                ordered,
                start,
                items,
            } => {
                if *ordered {
                    let _ = write!(self.out, "<ol start=\"{}\">", (*start).max(1));
                } else {
                    self.out.push_str("<ul>");
                }
                for item in items {
                    self.out.push_str("<li");
                    if item.checked.is_some() {
                        self.out.push_str(" class=\"task\"");
                    }
                    self.out.push('>');
                    if let Some(checked) = item.checked {
                        let _ = write!(
                            self.out,
                            "<span class=\"task-box\">{}</span>",
                            if checked { "☑" } else { "☐" }
                        );
                    }
                    self.write_blocks(&item.blocks);
                    self.out.push_str("</li>");
                }
                self.out.push_str(if *ordered { "</ol>" } else { "</ul>" });
            }
            ExportBlock::Table { rows } => self.write_table(rows),
            ExportBlock::HorizontalRule => self.out.push_str("<hr>"),
            ExportBlock::MathBlock {
                latex,
                svg,
                png_base64,
                width_px,
                height_px,
            } => self.write_figure_block(
                "math",
                latex,
                svg.as_deref(),
                png_base64.as_deref(),
                *width_px,
                *height_px,
            ),
            ExportBlock::MermaidBlock {
                code,
                svg,
                png_base64,
                width_px,
                height_px,
            } => self.write_figure_block(
                "mermaid",
                code,
                svg.as_deref(),
                png_base64.as_deref(),
                *width_px,
                *height_px,
            ),
            ExportBlock::ImageBlock {
                src,
                alt,
                width_px,
                height_px,
            } => {
                self.out.push_str("<figure>");
                self.write_image(src, alt, *width_px, *height_px);
                if !alt.trim().is_empty() {
                    self.out.push_str("<figcaption>");
                    escape_into(&mut self.out, alt);
                    self.out.push_str("</figcaption>");
                }
                self.out.push_str("</figure>");
            }
            ExportBlock::Details { summary, blocks } => {
                self.out
                    .push_str("<div class=\"details\"><div class=\"details-summary\">");
                escape_into(&mut self.out, summary);
                self.out.push_str("</div>");
                self.write_blocks(blocks);
                self.out.push_str("</div>");
            }
        }
    }

    fn write_callout(&mut self, kind: CalloutKind, title: Option<&str>, blocks: &[ExportBlock]) {
        let class = match kind {
            CalloutKind::Note => "note",
            CalloutKind::Tip => "tip",
            CalloutKind::Important => "important",
            CalloutKind::Warning => "warning",
            CalloutKind::Caution => "caution",
        };
        let label = title
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| kind.label(self.ir.is_english()));
        let _ = write!(
            self.out,
            "<div class=\"callout {class}\"><div class=\"callout-label\">"
        );
        escape_into(&mut self.out, label);
        self.out.push_str("</div>");
        self.write_blocks(blocks);
        self.out.push_str("</div>");
    }

    fn write_table(&mut self, rows: &[ExportTableRow]) {
        let columns = rows.iter().map(|row| row.cells.len()).max().unwrap_or(0);
        if columns == 0 {
            return;
        }
        self.out.push_str("<table>");
        let header_rows = rows.iter().take_while(|row| row.header).count();
        if header_rows > 0 {
            self.out.push_str("<thead>");
            for row in &rows[..header_rows] {
                self.write_table_row(row, columns);
            }
            self.out.push_str("</thead>");
        }
        self.out.push_str("<tbody>");
        for row in &rows[header_rows..] {
            self.write_table_row(row, columns);
        }
        self.out.push_str("</tbody></table>");
    }

    fn write_table_row(&mut self, row: &ExportTableRow, columns: usize) {
        self.out.push_str("<tr>");
        for index in 0..columns {
            if let Some(cell) = row.cells.get(index) {
                let _ = write!(self.out, "<td style=\"text-align:{}\">", cell.align.css());
                self.write_inlines(&cell.inlines);
                self.out.push_str("</td>");
            } else {
                self.out.push_str("<td></td>");
            }
        }
        self.out.push_str("</tr>");
    }

    fn write_figure_block(
        &mut self,
        kind: &str,
        source: &str,
        svg: Option<&str>,
        png_base64: Option<&str>,
        width_px: Option<u32>,
        height_px: Option<u32>,
    ) {
        if let Some(svg) = svg
            && let Ok(safe) = sanitize_svg(svg)
        {
            self.out.push_str("<div class=\"figure\">");
            self.out.push_str(&safe);
            self.out.push_str("</div>");
            return;
        }
        if let Some(encoded) = png_base64
            && let Ok(Media::Png(bytes, width, height)) = figure_png(encoded, width_px, height_px)
            && self.media.charge_figure(&bytes).is_ok()
        {
            self.out
                .push_str("<div class=\"figure\"><img src=\"data:image/png;base64,");
            self.out
                .push_str(&crate::commands::misc::base64_encode(&bytes));
            self.out.push_str("\" alt=\"");
            escape_into(&mut self.out, kind);
            let _ = write!(self.out, "\" width=\"{width}\" height=\"{height}\">");
            self.out.push_str("</div>");
            return;
        }
        self.out.push_str("<pre class=\"figure-source\"><code>");
        escape_into(&mut self.out, &figure_fallback_text(kind, source));
        self.out.push_str("</code></pre>");
    }

    fn write_image(&mut self, src: &str, alt: &str, width_px: Option<u32>, height_px: Option<u32>) {
        let media = self.media.resolve(src);
        match media {
            Media::Png(bytes, intrinsic_w, intrinsic_h) => {
                let width = width_px.unwrap_or(intrinsic_w);
                let height = height_px.unwrap_or(intrinsic_h);
                match &mut self.sink {
                    ImageSink::DataUrls => {
                        self.out.push_str("<img src=\"data:image/png;base64,");
                        self.out
                            .push_str(&crate::commands::misc::base64_encode(&bytes));
                        self.out.push('"');
                    }
                    ImageSink::Print {
                        token,
                        index,
                        images,
                    } => {
                        let key = format!("png:{src}");
                        let slot = if let Some(slot) = index.get(&key) {
                            *slot
                        } else {
                            let slot = images.len();
                            index.insert(key, slot);
                            images.push((slot.to_string(), "image/png".to_string(), bytes.clone()));
                            slot
                        };
                        let origin = print_origin();
                        let _ = write!(self.out, "<img src=\"{origin}/{token}/img/{slot}\"");
                    }
                }
                let _ = write!(self.out, " alt=\"");
                escape_into(&mut self.out, alt);
                let _ = write!(self.out, "\" width=\"{width}\" height=\"{height}\">");
            }
            Media::Raster {
                mime,
                bytes,
                width,
                height,
            } => {
                let width = width_px.unwrap_or(width);
                let height = height_px.unwrap_or(height);
                match &mut self.sink {
                    ImageSink::DataUrls => {
                        let _ = write!(self.out, "<img src=\"data:{mime};base64,");
                        self.out
                            .push_str(&crate::commands::misc::base64_encode(&bytes));
                        self.out.push('"');
                    }
                    ImageSink::Print {
                        token,
                        index,
                        images,
                    } => {
                        let key = format!("{mime}:{src}");
                        let slot = if let Some(slot) = index.get(&key) {
                            *slot
                        } else {
                            let slot = images.len();
                            index.insert(key, slot);
                            images.push((slot.to_string(), mime.to_string(), bytes.clone()));
                            slot
                        };
                        let origin = print_origin();
                        let _ = write!(self.out, "<img src=\"{origin}/{token}/img/{slot}\"");
                    }
                }
                let _ = write!(self.out, " alt=\"");
                escape_into(&mut self.out, alt);
                let _ = write!(self.out, "\" width=\"{width}\" height=\"{height}\">");
            }
            Media::PlaceHolder(_, _) => {
                let label = if alt.trim().is_empty() { src } else { alt };
                self.out.push_str("<span class=\"placeholder\">");
                escape_into(
                    &mut self.out,
                    &super::image_placeholder_text(self.ir.is_english(), label),
                );
                self.out.push_str("</span>");
            }
            // Media::Jpeg 只在 Word 通道产生；HTML 通道按占位兜底，保持穷尽
            Media::Jpeg(..) => {
                self.out.push_str("<span class=\"placeholder\">");
                escape_into(
                    &mut self.out,
                    &super::image_placeholder_text(self.ir.is_english(), src),
                );
                self.out.push_str("</span>");
            }
        }
    }

    fn write_inlines(&mut self, inlines: &[ExportInline]) {
        for inline in inlines {
            match inline {
                ExportInline::Text { text, marks } => self.write_text(text, marks.as_ref()),
                ExportInline::HardBreak => self.out.push_str("<br>"),
                ExportInline::Image {
                    src,
                    alt,
                    width_px,
                    height_px,
                } => self.write_image(src, alt, *width_px, *height_px),
                ExportInline::MathInline {
                    latex,
                    svg,
                    png_base64,
                    width_px,
                    height_px,
                } => {
                    if let Some(svg) = svg
                        && let Ok(safe) = sanitize_svg(svg)
                    {
                        self.out.push_str("<span class=\"figure-inline\">");
                        self.out.push_str(&safe);
                        self.out.push_str("</span>");
                        continue;
                    }
                    if let Some(encoded) = png_base64
                        && let Ok(Media::Png(bytes, width, height)) =
                            figure_png(encoded, *width_px, *height_px)
                        && self.media.charge_figure(&bytes).is_ok()
                    {
                        self.out.push_str("<img src=\"data:image/png;base64,");
                        self.out
                            .push_str(&crate::commands::misc::base64_encode(&bytes));
                        let _ = write!(
                            self.out,
                            "\" alt=\"math\" width=\"{width}\" height=\"{height}\">"
                        );
                        continue;
                    }
                    self.out.push_str("<code>");
                    escape_into(&mut self.out, latex);
                    self.out.push_str("</code>");
                }
                ExportInline::FootnoteRef { label } => {
                    if let Some(index) = self.footnote_index.get(label) {
                        self.footnote_seq += 1;
                        let ref_id = self.footnote_seq;
                        let _ = write!(
                            self.out,
                            "<sup><a href=\"#fn-{index}\" id=\"fnref-{ref_id}\">{index}</a></sup>"
                        );
                    } else {
                        self.out.push_str("<sup>[");
                        escape_into(&mut self.out, label);
                        self.out.push_str("]</sup>");
                    }
                }
            }
        }
    }

    fn write_text(&mut self, text: &str, marks: Option<&super::ExportMarks>) {
        let Some(marks) = marks.filter(|marks| !marks.is_empty()) else {
            escape_into(&mut self.out, text);
            return;
        };
        let href = marks.valid_href();
        if let Some(href) = href.filter(|href| href.starts_with('#')) {
            let _ = write!(self.out, "<a href=\"");
            escape_into(&mut self.out, href);
            self.out.push_str("\">");
        } else if let Some(href) = href {
            let _ = write!(self.out, "<a href=\"");
            escape_into(&mut self.out, href);
            self.out.push_str("\" rel=\"noopener noreferrer\">");
        }
        let mut closing: Vec<&str> = Vec::new();
        if marks.bold == Some(true) {
            self.out.push_str("<strong>");
            closing.push("</strong>");
        }
        if marks.italic == Some(true) {
            self.out.push_str("<em>");
            closing.push("</em>");
        }
        if marks.underline == Some(true) {
            self.out.push_str("<u>");
            closing.push("</u>");
        }
        if marks.strike == Some(true) {
            self.out.push_str("<s>");
            closing.push("</s>");
        }
        if marks.highlight == Some(true) {
            self.out.push_str("<mark>");
            closing.push("</mark>");
        }
        if marks.code == Some(true) {
            self.out.push_str("<code>");
            closing.push("</code>");
        }
        if marks.keyboard == Some(true) {
            self.out.push_str("<kbd>");
            closing.push("</kbd>");
        }
        if marks.sup == Some(true) {
            self.out.push_str("<sup>");
            closing.push("</sup>");
        } else if marks.sub == Some(true) {
            self.out.push_str("<sub>");
            closing.push("</sub>");
        }
        if let Some(color) = marks.valid_color() {
            let _ = write!(self.out, "<span style=\"color:{color}\">");
            closing.push("</span>");
        }
        escape_into(&mut self.out, text);
        for tag in closing.iter().rev() {
            self.out.push_str(tag);
        }
        if href.is_some() {
            self.out.push_str("</a>");
        }
    }

    fn write_footnotes(&mut self) {
        if self.ir.footnotes.is_empty() {
            return;
        }
        let heading = if self.ir.is_english() {
            "Footnotes"
        } else {
            "脚注"
        };
        self.out.push_str("<section class=\"footnotes\"><h2>");
        escape_into(&mut self.out, heading);
        self.out.push_str("</h2><ol>");
        let footnotes = self.ir.footnotes.clone();
        for (index, (_label, blocks)) in footnotes.iter().enumerate() {
            let _ = write!(self.out, "<li id=\"fn-{}\">", index + 1);
            self.write_blocks(blocks);
            self.out.push_str("</li>");
        }
        self.out.push_str("</ol></section>");
    }
}

fn sanitize_class(value: &str) -> String {
    value
        .chars()
        .filter(|character| character.is_ascii_alphanumeric() || matches!(character, '_' | '-'))
        .take(32)
        .collect()
}

fn escape_into(out: &mut String, value: &str) {
    for character in value.chars() {
        match character {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(character),
        }
    }
}

/// 统一 SVG 白名单净化策略（HTML 内联导出与 S3 图床资产共用同一引擎与安全规则）。
#[derive(Debug, Clone, Copy)]
pub(crate) struct SvgSanitizePolicy {
    /// 是否保留 `<?xml ...?>` 声明（S3 独立 SVG 保留；HTML 内联不输出）
    pub preserve_xml_decl: bool,
    /// 是否允许 `href`/`src` 使用安全位图 `data:image/{png,jpeg,jpg,gif,webp,bmp,avif}`
    pub allow_bitmap_data_href: bool,
    /// 是否允许 `<a>` / `<image>` / `<filter>` / `<fe*>` / `<animate*>` 等扩展 SVG 元素
    pub allow_extended_svg_elements: bool,
    /// 遇到自定义实体引用时直接拒绝
    pub reject_custom_entities: bool,
}

impl SvgSanitizePolicy {
    /// 独立 HTML 内联 SVG 策略：严格绘图白名单、剥离 `<style>`、仅允许 `#fragment` 引用。
    pub(crate) const HTML_INLINE: Self = Self {
        preserve_xml_decl: false,
        allow_bitmap_data_href: false,
        allow_extended_svg_elements: false,
        reject_custom_entities: true,
    };

    /// S3 独立 SVG 资产策略：保留 XML 声明、允许受限安全位图 data URI 与滤镜/非链接动画，仍彻底剥离 `<style>`/`<script>`。
    pub(crate) const S3_ASSET: Self = Self {
        preserve_xml_decl: true,
        allow_bitmap_data_href: true,
        allow_extended_svg_elements: true,
        reject_custom_entities: true,
    };
}

#[derive(Debug)]
pub(crate) enum SvgSanitizeError {
    Parse(String),
    NoSvgRoot,
    CustomEntity,
    Write,
}

/// 基础安全 SVG 绘图元素（全小写比较；有意排除 `<style>`、`<script>`、`<foreignObject>`、`<iframe>`）。
const BASE_SVG_ELEMENTS: &[&str] = &[
    "svg",
    "g",
    "path",
    "rect",
    "circle",
    "ellipse",
    "line",
    "polyline",
    "polygon",
    "defs",
    "use",
    "title",
    "desc",
    "text",
    "tspan",
    "lineargradient",
    "radialgradient",
    "stop",
    "clippath",
    "mask",
    "pattern",
    "marker",
    "symbol",
];

/// S3 独立 SVG 资产额外放行的滤镜与安全动画元素（SMIL 仍经 `retargets_href` 拦截）。
const EXTENDED_SVG_ELEMENTS: &[&str] = &[
    "image",
    "switch",
    "a",
    "textpath",
    "filter",
    "feblend",
    "fecolormatrix",
    "fecomponenttransfer",
    "fecomposite",
    "feconvolvematrix",
    "fediffuselighting",
    "fedisplacementmap",
    "fedistantlight",
    "fedropshadow",
    "feflood",
    "fefunca",
    "fefuncb",
    "fefuncg",
    "fefuncr",
    "fegaussianblur",
    "feimage",
    "femerge",
    "femergenode",
    "femorphology",
    "feoffset",
    "fepointlight",
    "fespecularlighting",
    "fespotlight",
    "fetile",
    "feturbulence",
    "animate",
    "animatemotion",
    "animatetransform",
];

fn allowed_svg_element(lower_name: &str, policy: SvgSanitizePolicy) -> bool {
    BASE_SVG_ELEMENTS.contains(&lower_name)
        || (policy.allow_extended_svg_elements && EXTENDED_SVG_ELEMENTS.contains(&lower_name))
}

fn is_predefined_ref(name: &str) -> bool {
    matches!(name, "amp" | "lt" | "gt" | "quot" | "apos") || name.starts_with('#')
}

fn has_custom_entity_ref(raw: &str) -> bool {
    let mut rest = raw;
    while let Some(position) = rest.find('&') {
        rest = &rest[position + 1..];
        let Some(end) = rest.find(';') else {
            return false;
        };
        if !is_predefined_ref(&rest[..end]) {
            return true;
        }
        rest = &rest[end + 1..];
    }
    false
}

fn safe_bitmap_data_href(value: &str) -> bool {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.starts_with('#') {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    matches!(
        lower.split(';').next().unwrap_or(""),
        "data:image/png"
            | "data:image/jpeg"
            | "data:image/jpg"
            | "data:image/gif"
            | "data:image/webp"
            | "data:image/bmp"
            | "data:image/avif"
    )
}

fn contains_unsafe_svg_url(value: &str) -> bool {
    let lowered = value.to_ascii_lowercase();
    if lowered.contains('\\')
        || lowered.contains("/*")
        || lowered.contains("@import")
        || lowered.contains("expression(")
        || lowered.contains("image-set(")
        || lowered.contains("javascript:")
        || lowered.contains("vbscript:")
    {
        return true;
    }
    let mut rest = lowered.as_str();
    while let Some(position) = rest.find("url(") {
        let after = &rest[position + 4..];
        let target = after
            .split(')')
            .next()
            .unwrap_or("")
            .trim()
            .trim_matches(['"', '\''])
            .trim();
        if !target.starts_with('#') {
            return true;
        }
        rest = after;
    }
    false
}

fn retargets_href(event: &quick_xml::events::BytesStart<'_>) -> bool {
    let name = event.name().into_inner().to_ascii_lowercase();
    if !name.starts_with("animate") {
        return false;
    }
    event.attributes().flatten().any(|attribute| {
        let key = attribute.key.local_name().as_ref().to_ascii_lowercase();
        let decoded = quick_xml::escape::unescape(attribute.value.as_ref())
            .map(|value| value.into_owned())
            .unwrap_or_else(|_| attribute.value.as_ref().to_string());
        if key == "attributename" {
            let target = decoded.trim().to_ascii_lowercase();
            return target.contains(':')
                || target.starts_with("on")
                || matches!(
                    target.as_str(),
                    "href" | "src" | "srcset" | "action" | "formaction" | "style"
                );
        }
        if matches!(key.as_str(), "to" | "from" | "values" | "by") {
            let lower = decoded.to_ascii_lowercase();
            return contains_unsafe_svg_url(&decoded)
                || lower.contains("javascript:")
                || lower.contains("vbscript:")
                || lower.contains("data:image/svg")
                || lower.contains("http:")
                || lower.contains("https:");
        }
        false
    })
}

fn sanitize_svg_start<F>(
    event: &quick_xml::events::BytesStart<'_>,
    policy: SvgSanitizePolicy,
    make_attr: &F,
) -> Result<quick_xml::events::BytesStart<'static>, SvgSanitizeError>
where
    F: for<'a> Fn(
        quick_xml::name::QName<'a>,
        std::borrow::Cow<'a, str>,
    ) -> quick_xml::events::attributes::Attribute<'a>,
{
    use quick_xml::events::BytesStart;

    let mut start = BytesStart::new(event.local_name().into_inner().to_string());
    for attribute in event.attributes().flatten() {
        let key = attribute.key.local_name().as_ref().to_ascii_lowercase();
        if key.starts_with("on") || key == "srcset" || key == "formaction" {
            continue;
        }
        let raw_value = attribute.value.as_ref();
        if policy.reject_custom_entities && has_custom_entity_ref(raw_value) {
            return Err(SvgSanitizeError::CustomEntity);
        }
        let decoded = quick_xml::escape::unescape(raw_value)
            .map(|value| value.into_owned())
            .unwrap_or_else(|_| raw_value.to_string());
        if key == "href" || key == "src" {
            let ok = if policy.allow_bitmap_data_href {
                safe_bitmap_data_href(&decoded)
            } else {
                key == "href" && decoded.trim().starts_with('#')
            };
            if !ok {
                continue;
            }
        }
        if key == "style" {
            let lower = decoded.to_ascii_lowercase();
            if lower.contains("http:") || lower.contains("https:") {
                continue;
            }
        }
        if contains_unsafe_svg_url(&decoded) {
            continue;
        }
        start.push_attribute(make_attr(
            attribute.key,
            quick_xml::escape::escape(&decoded),
        ));
    }
    Ok(start)
}

/// 唯一 SVG 白名单净化内核（供导出 HTML 与 S3 图床模块共同调用）：
/// 剥离 `<style>` / `<script>` / `<foreignObject>` / `<iframe>`、事件处理器、外部 URL、
/// SMIL 链接劫持、DOCTYPE、注释与处理指令，确保外部 HTML 文档样式与脚本零污染。
pub(crate) fn sanitize_svg_into_writer<F>(
    svg: &str,
    policy: SvgSanitizePolicy,
    mut writer: quick_xml::Writer<Vec<u8>>,
    make_attr: F,
) -> Result<Vec<u8>, SvgSanitizeError>
where
    F: for<'a> Fn(
        quick_xml::name::QName<'a>,
        std::borrow::Cow<'a, str>,
    ) -> quick_xml::events::attributes::Attribute<'a>,
{
    use quick_xml::events::{BytesEnd, BytesText, Event as XmlEvent};

    let mut reader = quick_xml::Reader::from_str(svg);
    let mut skip_depth = 0usize;
    let mut open_depth = 0usize;
    let mut root_seen = false;
    let mut root_closed = false;

    loop {
        let event = reader
            .read_event()
            .map_err(|e| SvgSanitizeError::Parse(e.to_string()))?;
        match event {
            XmlEvent::Eof => break,
            XmlEvent::Start(start) => {
                if root_closed {
                    continue;
                }
                if skip_depth > 0 {
                    skip_depth += 1;
                    continue;
                }
                let lower_name = start.name().into_inner().to_ascii_lowercase();
                if !root_seen {
                    if lower_name != "svg" {
                        return Err(SvgSanitizeError::NoSvgRoot);
                    }
                    root_seen = true;
                }
                if !allowed_svg_element(&lower_name, policy) || retargets_href(&start) {
                    skip_depth = 1;
                    continue;
                }
                open_depth += 1;
                writer
                    .write_event(XmlEvent::Start(sanitize_svg_start(
                        &start, policy, &make_attr,
                    )?))
                    .map_err(|_| SvgSanitizeError::Write)?;
            }
            XmlEvent::Empty(start) => {
                if root_closed || skip_depth > 0 {
                    continue;
                }
                let lower_name = start.name().into_inner().to_ascii_lowercase();
                if !root_seen {
                    if lower_name != "svg" {
                        return Err(SvgSanitizeError::NoSvgRoot);
                    }
                    root_seen = true;
                }
                if !allowed_svg_element(&lower_name, policy) || retargets_href(&start) {
                    continue;
                }
                writer
                    .write_event(XmlEvent::Empty(sanitize_svg_start(
                        &start, policy, &make_attr,
                    )?))
                    .map_err(|_| SvgSanitizeError::Write)?;
                if open_depth == 0 {
                    root_closed = true;
                }
            }
            XmlEvent::End(end) => {
                if root_closed {
                    continue;
                }
                if skip_depth > 0 {
                    skip_depth -= 1;
                    continue;
                }
                if !root_seen || open_depth == 0 {
                    continue;
                }
                open_depth -= 1;
                let end_name = end.local_name().into_inner().to_string();
                writer
                    .write_event(XmlEvent::End(BytesEnd::new(end_name)))
                    .map_err(|_| SvgSanitizeError::Write)?;
                if open_depth == 0 {
                    root_closed = true;
                }
            }
            XmlEvent::Text(text) => {
                if root_seen && !root_closed && skip_depth == 0 {
                    writer
                        .write_event(XmlEvent::Text(text))
                        .map_err(|_| SvgSanitizeError::Write)?;
                }
            }
            XmlEvent::CData(data) => {
                if root_seen && !root_closed && skip_depth == 0 {
                    if policy.preserve_xml_decl {
                        writer
                            .write_event(XmlEvent::CData(data))
                            .map_err(|_| SvgSanitizeError::Write)?;
                    } else {
                        writer
                            .write_event(XmlEvent::Text(BytesText::new(data.as_ref())))
                            .map_err(|_| SvgSanitizeError::Write)?;
                    }
                }
            }
            XmlEvent::Decl(decl) => {
                if policy.preserve_xml_decl && !root_closed && skip_depth == 0 {
                    writer
                        .write_event(XmlEvent::Decl(decl))
                        .map_err(|_| SvgSanitizeError::Write)?;
                }
            }
            XmlEvent::GeneralRef(reference) => {
                if !is_predefined_ref(reference.as_ref()) {
                    if policy.reject_custom_entities {
                        return Err(SvgSanitizeError::CustomEntity);
                    }
                    continue;
                }
                if root_seen && !root_closed && skip_depth == 0 {
                    writer
                        .write_event(XmlEvent::GeneralRef(reference))
                        .map_err(|_| SvgSanitizeError::Write)?;
                }
            }
            // 注释、DOCTYPE 与处理指令一律丢弃
            XmlEvent::Comment(_) | XmlEvent::DocType(_) | XmlEvent::PI(_) => {}
        }
    }
    if !root_seen {
        return Err(SvgSanitizeError::NoSvgRoot);
    }
    Ok(writer.into_inner())
}

/// 白名单净化 SVG（HTML 内联导出入口）：剥离 `<style>`、脚本、外部引用与事件处理器。
pub fn sanitize_svg(svg: &str) -> Result<String, String> {
    let bytes = sanitize_svg_into_writer(
        svg,
        SvgSanitizePolicy::HTML_INLINE,
        quick_xml::Writer::new(Vec::with_capacity(svg.len())),
        |key, value| quick_xml::events::attributes::Attribute { key, value },
    )
    .map_err(|err| match err {
        SvgSanitizeError::Parse(msg) => format!("SVG_INVALID:{msg}"),
        SvgSanitizeError::NoSvgRoot => "SVG_INVALID:no svg element".into(),
        SvgSanitizeError::CustomEntity => "SVG_INVALID:custom entity".into(),
        SvgSanitizeError::Write => "SVG_INVALID:write".into(),
    })?;
    String::from_utf8(bytes).map_err(|_| "SVG_INVALID:write".into())
}

const STYLE: &str = "\
@page{size:A4;margin:18mm 16mm}\
html,body{margin:0;padding:0;background:#fff;color:#1f2328}\
body{font-family:-apple-system,\"Segoe UI\",\"PingFang SC\",\"Microsoft YaHei\",\"Noto Sans CJK SC\",sans-serif;font-size:11pt;line-height:1.65}\
h1,h2,h3,h4,h5,h6{line-height:1.3;margin:1.1em 0 .5em;font-weight:600;break-after:avoid}\
h1{font-size:22pt}h2{font-size:18pt}h3{font-size:15pt}h4{font-size:13pt}h5{font-size:12pt}h6{font-size:11pt}\
p{margin:.45em 0}\
a{color:#0b6bcb;text-decoration:none}\
code,kbd{font-family:Consolas,\"JetBrains Mono\",monospace;font-size:.92em}\
code{background:#f3f4f6;border-radius:3px;padding:0 .18em}\
pre.code,pre.figure-source{background:#f6f8fa;border:1px solid #e5e7eb;border-radius:6px;padding:10px 12px;white-space:pre-wrap;word-break:break-word;break-inside:avoid}\
pre.code code,pre.figure-source code{background:none;padding:0}\
blockquote{margin:.7em 0;padding:.1em 0 .1em 12px;border-left:3px solid #d0d7de;color:#57606a}\
.callout{margin:.8em 0;padding:8px 12px;border-radius:6px;border:1px solid #d0d7de;break-inside:avoid}\
.callout-label{font-weight:600;margin-bottom:.2em}\
.callout.note{background:#eef6ff}.callout.tip{background:#eefaf0}.callout.important{background:#fff6e6}.callout.warning{background:#fff0ee}.callout.caution{background:#fffbe6}\
ul,ol{margin:.45em 0;padding-left:1.6em}\
li.task{list-style:none;margin-left:-1.2em}\
.task-box{display:inline-block;width:1.2em}\
table{border-collapse:collapse;width:100%;margin:.8em 0;break-inside:auto}\
thead{display:table-header-group}\
tr{break-inside:avoid}\
th,td{border:1px solid #d0d7de;padding:6px 8px;vertical-align:top}\
thead td{font-weight:600;background:#f6f8fa}\
hr{border:none;border-top:1px solid #d0d7de;margin:1.1em 0}\
figure{margin:.9em 0;text-align:center;break-inside:avoid}\
figure img{max-width:100%;height:auto}\
figcaption{font-size:.86em;color:#57606a;margin-top:.25em}\
.figure{margin:.9em 0;text-align:center;break-inside:avoid}\
.figure svg,.figure-inline svg{max-width:100%;height:auto}\
.figure-inline{display:inline-block;vertical-align:middle}\
.placeholder{color:#8b949e;font-style:italic}\
.details{margin:.7em 0;padding-left:12px;border-left:2px solid #e5e7eb}\
.details-summary{font-weight:600}\
.footnotes{margin-top:1.6em;border-top:1px solid #d0d7de;font-size:.9em;color:#57606a}\
.footnotes h2{font-size:12pt;margin:.6em 0}\
.footnotes ol{padding-left:1.4em}\
@page{background:#fff}\
";

#[cfg(test)]
mod tests {
    use super::*;
    use crate::export::{MediaMode, MediaResolver};

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        crate::paths::storage_test_dir(&format!("html-{tag}"))
    }

    fn ir_with_script() -> MarkdownExportIr {
        MarkdownExportIr {
            title: "t".into(),
            doc_path: None,
            blocks: vec![ExportBlock::CodeBlock {
                lang: "html".into(),
                code: "<script>alert(1)</script>".into(),
            }],
            footnotes: BTreeMap::new(),
            language: None,
        }
    }

    #[test]
    fn malicious_svg_is_sanitized() {
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" onload="evil()">
            <script>alert(1)</script>
            <foreignObject><div>x</div></foreignObject>
            <a href="https://evil.test"><text>bad</text></a>
            <path d="M0 0 L1 1" style="fill:url(https://evil/x.svg#a)" onclick="x()"/>
            <use href="https://evil.test/x.svg#a"/>
            <use xlink:href="#x"/>
            <defs><linearGradient id="x"><stop offset="0"/></linearGradient></defs>
            <style>@import url(https://evil)</style>
            <style>@font-face{src:image-set("https://evil/x")}</style>
        </svg>"##;
        let safe = sanitize_svg(svg).unwrap();
        assert!(!safe.contains("script"));
        assert!(!safe.contains("foreignObject"));
        assert!(!safe.contains("onload"));
        assert!(!safe.contains("onclick"));
        assert!(!safe.contains("https://evil"));
        assert!(!safe.contains("@import"));
        assert!(safe.contains("href=\"#x\""));
        assert!(safe.contains("<path"));
        assert!(safe.contains("<linearGradient"));
    }

    #[test]
    fn style_cannot_precede_svg_root() {
        assert!(sanitize_svg("<style>body{display:none}</style><svg/>").is_err());
        let safe = sanitize_svg(
            "<svg><style>body{display:none}</style><rect width=\"4\" height=\"4\"/></svg>",
        )
        .unwrap();
        assert!(!safe.contains("<style"), "{safe}");
        assert!(!safe.contains("display:none"), "{safe}");
        assert!(safe.contains("<rect"), "{safe}");
        assert!(sanitize_svg("<?xml version=\"1.0\"?><!--c--><svg/>").is_ok());
    }

    /// 独立 HTML 导出内联 SVG 时彻底剥离 `<style>`，防止污染整页外部文档样式
    #[test]
    fn html_export_inlined_svg_strips_style_pollution() {
        let dir = temp_dir("svg-style-strip");
        let ir = MarkdownExportIr {
            title: "t".into(),
            doc_path: None,
            blocks: vec![ExportBlock::MathBlock {
                latex: "x".into(),
                svg: Some(
                    r#"<svg xmlns="http://www.w3.org/2000/svg"><style>body{display:none}</style><path d="M0 0 L2 2"/></svg>"#
                        .into(),
                ),
                png_base64: None,
                width_px: None,
                height_px: None,
            }],
            footnotes: BTreeMap::new(),
            language: None,
        };
        let media =
            MediaResolver::new(MediaMode::Html, dir.join("config"), &ir, Default::default());
        let html = build_html(&ir, &media, "t").unwrap();
        assert!(!html.contains("body{display:none}"), "{html}");
        assert!(html.contains(r#"<path d="M0 0 L2 2"/>"#), "{html}");
    }

    #[test]
    fn mathjax_like_svg_survives() {
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><defs><path id="x" d="M0 0"/></defs><g><use href="#x"/><path d="M1 1"/></g></svg>"##;
        let safe = sanitize_svg(svg).unwrap();
        assert!(safe.contains("<svg"));
        assert!(safe.contains("<defs>"));
        assert!(safe.contains("<use href=\"#x\"/>"));
        assert!(safe.contains("d=\"M0 0\""));
    }

    #[test]
    fn text_is_escaped() {
        let svg = r#"<svg xmlns="http://www.w3.org/2000/svg"><text>a &lt; b &amp; c</text></svg>"#;
        let safe = sanitize_svg(svg).unwrap();
        assert!(safe.contains("a &lt; b &amp; c"), "{safe}");
    }

    #[test]
    fn script_in_code_block_stays_text() {
        let dir = temp_dir("script");
        let ir = ir_with_script();
        let media =
            MediaResolver::new(MediaMode::Html, dir.join("config"), &ir, Default::default());
        let html = build_html(&ir, &media, "x").unwrap();
        assert!(!html.contains("<script>alert(1)</script>"));
        assert!(html.contains("&lt;script&gt;alert(1)&lt;/script&gt;"));
    }

    #[test]
    fn images_become_data_urls_or_placeholders() {
        let dir = temp_dir("image");
        let doc = dir.join("doc.md");
        std::fs::write(&doc, b"x").unwrap();
        let image = image::RgbaImage::from_pixel(2, 2, image::Rgba([1, 2, 3, 255]));
        let mut png = Vec::new();
        image::DynamicImage::ImageRgba8(image)
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        std::fs::write(dir.join("pic.png"), &png).unwrap();
        let ir = MarkdownExportIr {
            title: "t".into(),
            doc_path: Some(doc.to_string_lossy().to_string()),
            blocks: vec![
                ExportBlock::ImageBlock {
                    src: "pic.png".into(),
                    alt: "pic".into(),
                    width_px: None,
                    height_px: None,
                },
                ExportBlock::ImageBlock {
                    src: "gone.png".into(),
                    alt: "gone".into(),
                    width_px: None,
                    height_px: None,
                },
            ],
            footnotes: BTreeMap::new(),
            language: None,
        };
        let media =
            MediaResolver::new(MediaMode::Html, dir.join("config"), &ir, Default::default());
        let html = build_html(&ir, &media, "t").unwrap();
        assert!(html.contains("data:image/png;base64,"));
        assert!(html.contains("[图片：gone]"));
        assert!(
            media
                .warnings()
                .iter()
                .any(|warning| warning.starts_with("IMG_MISSING:"))
        );
    }

    #[test]
    fn print_html_routes_images_through_token() {
        let dir = temp_dir("print");
        let doc = dir.join("doc.md");
        std::fs::write(&doc, b"x").unwrap();
        let image = image::RgbaImage::from_pixel(2, 2, image::Rgba([1, 2, 3, 255]));
        let mut png = Vec::new();
        image::DynamicImage::ImageRgba8(image)
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        std::fs::write(dir.join("pic.png"), &png).unwrap();
        let ir = MarkdownExportIr {
            title: "t".into(),
            doc_path: Some(doc.to_string_lossy().to_string()),
            blocks: vec![ExportBlock::ImageBlock {
                src: "pic.png".into(),
                alt: "pic".into(),
                width_px: Some(20),
                height_px: Some(10),
            }],
            footnotes: BTreeMap::new(),
            language: None,
        };
        let media =
            MediaResolver::new(MediaMode::Html, dir.join("config"), &ir, Default::default());
        let built = build_print_html(&ir, &media, "t", "tok").unwrap();
        assert!(
            built
                .html
                .contains(&format!("src=\"{}/tok/img/0\"", print_origin()))
        );
        assert_eq!(built.images.len(), 1);
        assert_eq!(built.images[0].0, "0");
        assert_eq!(built.images[0].1, "image/png");
        assert!(built.images[0].2.starts_with(b"\x89PNG"));
    }

    #[test]
    fn unsafe_links_and_colors_are_dropped_but_text_survives() {
        let marks = crate::export::ExportMarks {
            href: Some("javascript:alert(1)".into()),
            color: Some("rgb(1,2,3)".into()),
            ..Default::default()
        };
        let ir = MarkdownExportIr {
            title: "t".into(),
            doc_path: None,
            blocks: vec![ExportBlock::Paragraph {
                align: None,
                inlines: vec![ExportInline::Text {
                    text: "safe".into(),
                    marks: Some(marks),
                }],
            }],
            footnotes: BTreeMap::new(),
            language: None,
        };
        let dir = std::env::temp_dir().join(format!(
            "ziedit-html-link-{}-{}",
            std::process::id(),
            crate::export::now_unix()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let media = MediaResolver::new(MediaMode::Html, dir, &ir, Default::default());
        let html = build_html(&ir, &media, "t").unwrap();
        assert!(html.contains("safe"));
        assert!(!html.contains("javascript:"));
        assert!(!html.contains("rgb("));
    }

    #[test]
    fn english_ir_switches_lang_titles_and_placeholders() {
        let ir = MarkdownExportIr {
            title: "t".into(),
            doc_path: None,
            blocks: vec![
                ExportBlock::Callout {
                    kind: CalloutKind::Warning,
                    title: None,
                    blocks: Vec::new(),
                },
                ExportBlock::ImageBlock {
                    src: "gone.png".into(),
                    alt: String::new(),
                    width_px: None,
                    height_px: None,
                },
            ],
            footnotes: BTreeMap::from([(
                "n".to_string(),
                vec![ExportBlock::Paragraph {
                    align: None,
                    inlines: Vec::new(),
                }],
            )]),
            language: Some("en".into()),
        };
        let media = MediaResolver::new(
            MediaMode::Html,
            std::env::temp_dir().join(format!("ziedit-html-en-{}", std::process::id())),
            &ir,
            Default::default(),
        );
        let html = build_html(&ir, &media, "t").unwrap();
        assert!(html.contains(r#"<html lang="en">"#));
        assert!(html.contains(">Warning<"));
        assert!(html.contains("<h2>Footnotes</h2>"));
        assert!(html.contains("[Image: gone.png]"));
    }

    #[test]
    fn sanitize_svg_blocks_multi_url_custom_href_and_image_set() {
        let evil = r##"<svg xmlns="http://www.w3.org/2000/svg" xmlns:x="http://www.w3.org/1999/xlink">
            <use x:href="https://evil.test/s.svg#a"/>
            <path fill="url(#ok) url(https://evil.test/b.svg#x)"/>
            <rect style="background-image:image-set(url(#ok) 1x)"/>
            <style>.a{background-image:image-set(url(#ok) 1x)}</style>
            <circle cx="5" cy="5" r="4" fill="url(#safe)"/>
        </svg>"##;
        let clean = sanitize_svg(evil).unwrap();
        assert!(!clean.contains("evil.test"), "{clean}");
        assert!(!clean.contains("image-set"), "{clean}");
        assert!(clean.contains("url(#safe)"), "{clean}");
    }
}
