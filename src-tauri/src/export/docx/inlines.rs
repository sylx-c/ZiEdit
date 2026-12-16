use super::*;

impl Docx<'_> {
    pub(super) fn write_inlines(&mut self, inlines: &[ExportInline]) {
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
                            let text = crate::export::image_placeholder_text(self.is_en, label);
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

    pub(super) fn write_text_runs(&mut self, text: &str, marks: Option<&ExportMarks>) {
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
    pub(super) fn bookmark_for(&mut self, value: &str) -> String {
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

    pub(super) fn footnote_xml(&self) -> Vec<u8> {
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
                let text = crate::export::image_placeholder_text(is_en, label);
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
                let text = crate::export::image_placeholder_text(is_en, label);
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
