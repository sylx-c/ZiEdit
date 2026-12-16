use super::*;

impl Docx<'_> {
    pub(super) fn write_blocks(&mut self, blocks: &[ExportBlock], ctx: RenderCtx) {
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

    pub(super) fn open_paragraph(
        &mut self,
        style: Option<&str>,
        align: Option<Align>,
        ctx: RenderCtx,
    ) {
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
        items: &[crate::export::ExportListItem],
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
                self.write_text_runs(
                    &crate::export::image_placeholder_text(self.is_en, label),
                    None,
                );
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

    pub(super) fn write_picture_run(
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

    fn write_table(&mut self, rows: &[crate::export::ExportTableRow], ctx: RenderCtx) {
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
}
