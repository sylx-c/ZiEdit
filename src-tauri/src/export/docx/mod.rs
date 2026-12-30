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
use std::io::{Seek, Write};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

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

struct BuiltDocx {
    content_types: Vec<u8>,
    package_rels: Vec<u8>,
    core_properties: Vec<u8>,
    document: Vec<u8>,
    document_rels: Vec<u8>,
    styles: Vec<u8>,
    numbering: Vec<u8>,
    footnotes: Vec<u8>,
    settings: Vec<u8>,
    image_parts: Vec<(String, Arc<[u8]>)>,
}

impl BuiltDocx {
    fn build(ir: &MarkdownExportIr, media: &MediaResolver) -> Self {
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
        let document_rels = document_rels_xml(&doc.rels);
        let image_parts = doc.rels.image_parts();
        let document = doc.xml.finish();
        Self {
            content_types: content_types_xml(),
            package_rels: package_rels_xml(),
            core_properties: core_properties_xml(&ir.title),
            document,
            document_rels,
            styles,
            numbering,
            footnotes,
            settings,
            image_parts,
        }
    }

    fn write_parts(
        &self,
        mut add: impl FnMut(&str, &[u8]) -> Result<(), String>,
    ) -> Result<(), String> {
        add("[Content_Types].xml", &self.content_types)?;
        add("_rels/.rels", &self.package_rels)?;
        add("docProps/core.xml", &self.core_properties)?;
        add("word/document.xml", &self.document)?;
        add("word/_rels/document.xml.rels", &self.document_rels)?;
        add("word/styles.xml", &self.styles)?;
        add("word/numbering.xml", &self.numbering)?;
        add("word/footnotes.xml", &self.footnotes)?;
        add("word/settings.xml", &self.settings)?;
        for (name, bytes) in &self.image_parts {
            add(name, bytes)?;
        }
        Ok(())
    }
}

fn zip_add_to<W: Write + Seek>(
    zip: &mut zip::ZipWriter<W>,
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

/// 生成完整 `.docx` 字节；保留供既有测试及内存场景使用。
pub fn build_docx(ir: &MarkdownExportIr, media: &MediaResolver) -> Result<Vec<u8>, String> {
    let built = BuiltDocx::build(ir, media);
    let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    built.write_parts(|name, bytes| zip_add(&mut zip, name, bytes))?;
    let cursor = zip.finish().map_err(|e| format!("EXPORT_IO:zip:{e}"))?;
    Ok(cursor.into_inner())
}

/// 将 `.docx` ZIP 包流式写入任意 `Write + Seek` 目标（避免大媒体整包驻留内存 `Vec<u8>`）。
pub fn build_docx_to_writer<W: Write + Seek>(
    ir: &MarkdownExportIr,
    media: &MediaResolver,
    writer: W,
) -> Result<(), String> {
    let built = BuiltDocx::build(ir, media);
    let mut zip = zip::ZipWriter::new(writer);
    built.write_parts(|name, bytes| zip_add_to(&mut zip, name, bytes))?;
    let mut writer = zip.finish().map_err(|e| format!("EXPORT_IO:zip:{e}"))?;
    writer.flush().map_err(|e| format!("EXPORT_IO:flush:{e}"))?;
    Ok(())
}

static DOCX_TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

/// 流式直写同目录临时文件 + `sync_all()` + 原子替换，消除大图片导出时的多份内存驻留。
pub fn write_docx_atomic(
    ir: &MarkdownExportIr,
    media: &MediaResolver,
    output: &Path,
) -> Result<u64, String> {
    if let Ok(meta) = std::fs::metadata(output)
        && meta.permissions().readonly()
    {
        return Err("EXPORT_IO:target file is read-only".to_string());
    }
    let name = output
        .file_name()
        .ok_or_else(|| "EXPORT_IO:missing file name".to_string())?;
    let mut temp_name = name.to_os_string();
    temp_name.push(format!(
        ".{}.{}.docx.tmp",
        std::process::id(),
        DOCX_TEMP_SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    let tmp_path = output.with_file_name(temp_name);

    struct TempCleanup<'a> {
        path: &'a Path,
        active: bool,
    }
    impl Drop for TempCleanup<'_> {
        fn drop(&mut self) {
            if self.active {
                let _ = std::fs::remove_file(self.path);
            }
        }
    }

    let file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp_path)
        .map_err(|e| format!("EXPORT_IO:{e}"))?;
    let mut guard = TempCleanup {
        path: &tmp_path,
        active: true,
    };

    let mut writer = std::io::BufWriter::with_capacity(64 * 1024, file);
    build_docx_to_writer(ir, media, &mut writer)?;
    writer.flush().map_err(|e| format!("EXPORT_IO:flush:{e}"))?;
    let file = writer
        .into_inner()
        .map_err(|e| format!("EXPORT_IO:flush:{}", e.error()))?;
    file.sync_all().map_err(|e| format!("EXPORT_IO:sync:{e}"))?;
    let bytes_written = file.metadata().map_err(|e| format!("EXPORT_IO:{e}"))?.len();
    // Windows 下原子替换前须先关闭临时文件句柄
    drop(file);

    crate::store::atomic_replace_file(&tmp_path, output, true)
        .map_err(|e| format!("EXPORT_IO:{e}"))?;
    guard.active = false;
    Ok(bytes_written)
}

#[cfg(test)]
mod stream_tests {
    use super::*;
    use std::io::Read;

    #[test]
    fn write_docx_atomic_produces_valid_package_and_cleans_temp() {
        let dir = crate::paths::storage_test_dir("docx-atomic-stream");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let doc_path = dir.join("note.md");
        std::fs::write(&doc_path, b"hello").unwrap();

        let image = image::RgbaImage::from_pixel(4, 4, image::Rgba([20, 40, 60, 255]));
        let mut png = Vec::new();
        image::DynamicImage::ImageRgba8(image)
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        std::fs::write(dir.join("img.png"), &png).unwrap();

        let ir = MarkdownExportIr {
            title: "流式导出测试".into(),
            doc_path: Some(doc_path.to_string_lossy().to_string()),
            blocks: vec![
                ExportBlock::Paragraph {
                    align: None,
                    inlines: vec![ExportInline::Text {
                        text: "streamed body".into(),
                        marks: None,
                    }],
                },
                ExportBlock::ImageBlock {
                    src: "img.png".into(),
                    alt: "img".into(),
                    width_px: None,
                    height_px: None,
                },
            ],
            footnotes: std::collections::BTreeMap::new(),
            language: None,
        };
        let media = MediaResolver::new(
            crate::export::MediaMode::Docx,
            dir.join("config"),
            &ir,
            Default::default(),
        );
        let out_path = dir.join("result.docx");
        let written = write_docx_atomic(&ir, &media, &out_path).unwrap();
        assert_eq!(written, std::fs::metadata(&out_path).unwrap().len());
        assert!(written > 0);

        let file = std::fs::File::open(&out_path).unwrap();
        let mut archive = zip::ZipArchive::new(file).unwrap();
        for required in [
            "[Content_Types].xml",
            "_rels/.rels",
            "docProps/core.xml",
            "word/document.xml",
            "word/_rels/document.xml.rels",
            "word/media/image1.png",
        ] {
            assert!(archive.by_name(required).is_ok(), "missing {required}");
        }
        let mut doc_xml = String::new();
        archive
            .by_name("word/document.xml")
            .unwrap()
            .read_to_string(&mut doc_xml)
            .unwrap();
        assert!(doc_xml.contains("streamed body"), "{doc_xml}");
        drop(archive);

        // 覆盖已有文件同样成功且不残留 .docx.tmp
        let overwritten = write_docx_atomic(&ir, &media, &out_path).unwrap();
        assert_eq!(overwritten, std::fs::metadata(&out_path).unwrap().len());
        let leftovers: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".docx.tmp"))
            .collect();
        assert!(leftovers.is_empty(), "leftover tmp files: {leftovers:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
