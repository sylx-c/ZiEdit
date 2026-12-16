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
