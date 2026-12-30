//! export —— Markdown 离线导出的公共输入校验、图片裁决与结果类型。
//! 三个写出器（Word / 打印 HTML / 打印通道）共用这里的 IR 镜像与媒体解析：
//! 本地图片严格限制在文档所在目录内，自有图床图片只读本地磁盘缓存，全程零出网。
use serde::{Deserialize, Serialize};
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

pub mod docx;
pub mod html;
pub mod pdf;

/// 整份 IR 序列化上限（64 MiB）
pub const MAX_IR_BYTES: usize = 64 * 1024 * 1024;
/// 单张公式 / 图表 PNG 上限（8 MiB）
pub const MAX_PNG_BYTES: usize = 8 * 1024 * 1024;
/// 单张本地图片上限（20 MiB）
pub const MAX_IMAGE_BYTES: u64 = 20 * 1024 * 1024;
/// 整篇文档可嵌入图片的字节总量上限（单图各有上限，这里兜住总量）
const MAX_EMBEDDED_BYTES: u64 = 256 * 1024 * 1024;
/// 图片解码尺寸上限（与上传通道同口径）
pub const MAX_IMAGE_DIMENSION: u32 = 16384;
/// 图片解码内存上限（128 MiB）
pub const MAX_IMAGE_ALLOC: u64 = 128 * 1024 * 1024;
const PNG_MAGIC: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
const CONTENT_WIDTH_TWIPS: i64 = 9638;

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum Align {
    #[default]
    Left,
    Center,
    Right,
}

impl Align {
    pub fn css(self) -> &'static str {
        match self {
            Self::Left => "left",
            Self::Center => "center",
            Self::Right => "right",
        }
    }
    pub fn word(self) -> &'static str {
        match self {
            Self::Left => "left",
            Self::Center => "center",
            Self::Right => "right",
        }
    }
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum CalloutKind {
    Note,
    Tip,
    Important,
    Warning,
    Caution,
}

impl CalloutKind {
    /// 提示块标题：随界面语言输出中英文标签。
    pub fn label(self, is_en: bool) -> &'static str {
        match (self, is_en) {
            (Self::Note, false) => "提示",
            (Self::Tip, false) => "技巧",
            (Self::Important, false) => "重要",
            (Self::Warning, false) => "警告",
            (Self::Caution, false) => "注意",
            (Self::Note, true) => "Note",
            (Self::Tip, true) => "Tip",
            (Self::Important, true) => "Important",
            (Self::Warning, true) => "Warning",
            (Self::Caution, true) => "Caution",
        }
    }
    pub fn fill(self) -> &'static str {
        match self {
            Self::Note => "E8F1FB",
            Self::Tip => "E8F5E9",
            Self::Important => "FFF3E0",
            Self::Warning => "FDECEA",
            Self::Caution => "FFF8E1",
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExportMarks {
    pub bold: Option<bool>,
    pub italic: Option<bool>,
    pub underline: Option<bool>,
    pub strike: Option<bool>,
    pub highlight: Option<bool>,
    pub code: Option<bool>,
    pub keyboard: Option<bool>,
    pub sup: Option<bool>,
    pub sub: Option<bool>,
    /// 仅接受 `#RRGGBB`；非法值在写出时丢弃颜色，文字保留。
    pub color: Option<String>,
    /// 仅接受 `http:` / `https:` / `mailto:` / `#` 开头；非法值丢弃链接，文字保留。
    pub href: Option<String>,
}

impl ExportMarks {
    pub fn is_empty(&self) -> bool {
        self.bold != Some(true)
            && self.italic != Some(true)
            && self.underline != Some(true)
            && self.strike != Some(true)
            && self.highlight != Some(true)
            && self.code != Some(true)
            && self.keyboard != Some(true)
            && self.sup != Some(true)
            && self.sub != Some(true)
            && self.valid_color().is_none()
            && self.valid_href().is_none()
    }

    pub fn valid_color(&self) -> Option<&str> {
        self.color.as_deref().filter(|color| is_hex_color(color))
    }

    pub fn valid_href(&self) -> Option<&str> {
        self.href.as_deref().filter(|href| is_safe_href(href))
    }
}

pub fn is_hex_color(value: &str) -> bool {
    value.len() == 7 && value.starts_with('#') && value[1..].bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn is_safe_href(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("mailto:")
        || value.starts_with('#')
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ExportBlock {
    Heading {
        level: u8,
        inlines: Vec<ExportInline>,
        #[serde(default)]
        anchor: Option<String>,
    },
    Paragraph {
        #[serde(default)]
        align: Option<Align>,
        inlines: Vec<ExportInline>,
    },
    CodeBlock {
        #[serde(default)]
        lang: String,
        code: String,
    },
    Blockquote {
        blocks: Vec<ExportBlock>,
    },
    Callout {
        kind: CalloutKind,
        #[serde(default)]
        title: Option<String>,
        blocks: Vec<ExportBlock>,
    },
    List {
        ordered: bool,
        #[serde(default)]
        start: u32,
        items: Vec<ExportListItem>,
    },
    Table {
        rows: Vec<ExportTableRow>,
    },
    HorizontalRule,
    MathBlock {
        latex: String,
        #[serde(default)]
        svg: Option<String>,
        #[serde(default)]
        png_base64: Option<String>,
        #[serde(default)]
        width_px: Option<u32>,
        #[serde(default)]
        height_px: Option<u32>,
    },
    MermaidBlock {
        code: String,
        #[serde(default)]
        svg: Option<String>,
        #[serde(default)]
        png_base64: Option<String>,
        #[serde(default)]
        width_px: Option<u32>,
        #[serde(default)]
        height_px: Option<u32>,
    },
    ImageBlock {
        src: String,
        #[serde(default)]
        alt: String,
        #[serde(default)]
        width_px: Option<u32>,
        #[serde(default)]
        height_px: Option<u32>,
    },
    Details {
        summary: String,
        blocks: Vec<ExportBlock>,
    },
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportListItem {
    /// null = 普通列表项；boolean = 任务列表勾选态
    pub checked: Option<bool>,
    pub blocks: Vec<ExportBlock>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportTableRow {
    pub header: bool,
    pub cells: Vec<ExportTableCell>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportTableCell {
    pub align: Align,
    pub inlines: Vec<ExportInline>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ExportInline {
    Text {
        text: String,
        #[serde(default)]
        marks: Option<ExportMarks>,
    },
    HardBreak,
    Image {
        src: String,
        #[serde(default)]
        alt: String,
        #[serde(default)]
        width_px: Option<u32>,
        #[serde(default)]
        height_px: Option<u32>,
    },
    MathInline {
        latex: String,
        #[serde(default)]
        svg: Option<String>,
        #[serde(default)]
        png_base64: Option<String>,
        #[serde(default)]
        width_px: Option<u32>,
        #[serde(default)]
        height_px: Option<u32>,
    },
    FootnoteRef {
        label: String,
    },
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarkdownExportIr {
    pub title: String,
    pub doc_path: Option<String>,
    pub blocks: Vec<ExportBlock>,
    #[serde(default)]
    pub footnotes: BTreeMap<String, Vec<ExportBlock>>,
    /// 界面语言（如 `"zh"` / `"en"`）：提示块标题与占位文案随它输出；
    /// 以 `en` 开头（不区分大小写）视为英文，缺省时由命令层按已保存设置兜底。
    #[serde(default)]
    pub language: Option<String>,
}

impl MarkdownExportIr {
    pub fn is_english(&self) -> bool {
        self.language
            .as_deref()
            .map(str::trim)
            .is_some_and(|lang| lang.to_ascii_lowercase().starts_with("en"))
    }
}

/// 图片占位文案（Word / HTML 写出器共用）：随界面语言输出。
pub fn image_placeholder_text(is_en: bool, label: &str) -> String {
    if is_en {
        format!("[Image: {label}]")
    } else {
        format!("[图片：{label}]")
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    pub output_path: String,
    pub bytes_written: u64,
    pub warnings: Vec<String>,
}

/// 输入硬约束校验：序列化体积、公式 / 图表 PNG 魔数。颜色与链接在写出时安全降级，不在此报错。
pub fn validate_ir(ir: &MarkdownExportIr) -> Result<(), String> {
    let serialized = serde_json::to_vec(ir).map_err(|e| format!("EXPORT_IR_INVALID:encode:{e}"))?;
    if serialized.len() > MAX_IR_BYTES {
        return Err(format!(
            "EXPORT_IR_INVALID:serialized size {} exceeds {}",
            serialized.len(),
            MAX_IR_BYTES
        ));
    }
    validate_blocks(&ir.blocks)?;
    for blocks in ir.footnotes.values() {
        validate_blocks(blocks)?;
    }
    Ok(())
}

fn validate_blocks(blocks: &[ExportBlock]) -> Result<(), String> {
    for block in blocks {
        match block {
            ExportBlock::Heading { level, inlines, .. } => {
                if !(1..=6).contains(level) {
                    return Err(format!("EXPORT_IR_INVALID:heading level {level}"));
                }
                validate_inlines(inlines)?;
            }
            ExportBlock::Paragraph { inlines, .. } => validate_inlines(inlines)?,
            ExportBlock::CodeBlock { .. } | ExportBlock::HorizontalRule => {}
            ExportBlock::Blockquote { blocks }
            | ExportBlock::Callout { blocks, .. }
            | ExportBlock::Details { blocks, .. } => validate_blocks(blocks)?,
            ExportBlock::List { items, .. } => {
                for item in items {
                    validate_blocks(&item.blocks)?;
                }
            }
            ExportBlock::Table { rows } => {
                for row in rows {
                    for cell in &row.cells {
                        validate_inlines(&cell.inlines)?;
                    }
                }
            }
            ExportBlock::MathBlock {
                png_base64,
                width_px,
                height_px,
                ..
            }
            | ExportBlock::MermaidBlock {
                png_base64,
                width_px,
                height_px,
                ..
            } => validate_figure(png_base64.as_deref(), *width_px, *height_px)?,
            ExportBlock::ImageBlock { .. } => {}
        }
    }
    Ok(())
}

fn validate_inlines(inlines: &[ExportInline]) -> Result<(), String> {
    for inline in inlines {
        if let ExportInline::MathInline {
            png_base64,
            width_px,
            height_px,
            ..
        } = inline
        {
            validate_figure(png_base64.as_deref(), *width_px, *height_px)?;
        }
    }
    Ok(())
}

fn validate_figure(
    png_base64: Option<&str>,
    width_px: Option<u32>,
    height_px: Option<u32>,
) -> Result<(), String> {
    if let Some(encoded) = png_base64 {
        if encoded.len() > MAX_PNG_BYTES {
            return Err("EXPORT_IR_INVALID:png too large".into());
        }
        let bytes = crate::commands::misc::base64_decode(encoded)
            .map_err(|e| format!("EXPORT_IR_INVALID:png base64:{e}"))?;
        if bytes.len() > MAX_PNG_BYTES {
            return Err("EXPORT_IR_INVALID:png decoded size too large".into());
        }
        if !bytes.starts_with(PNG_MAGIC) {
            return Err("EXPORT_IR_INVALID:png magic".into());
        }
    }
    for (name, value) in [("width", width_px), ("height", height_px)] {
        if value.is_some_and(|v| v == 0 || v > 100_000) {
            return Err(format!("EXPORT_IR_INVALID:figure {name}"));
        }
    }
    Ok(())
}

// ── 媒体裁决 ────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Media {
    /// Word 路径：统一解码后重编码的 PNG + 像素尺寸
    Png(Vec<u8>, u32, u32),
    /// Word 路径：有效且无 EXIF 旋转的 JPEG 原字节直通 + 像素尺寸（不重编码，保住原压缩效率）
    Jpeg(Vec<u8>, u32, u32),
    /// HTML 路径：原字节 + MIME（仅 PNG / JPEG / GIF / WebP）
    Raster {
        mime: &'static str,
        bytes: Vec<u8>,
        width: u32,
        height: u32,
    },
    /// 安全降级：告警代码 + 明细（写出器输出文字占位）
    PlaceHolder(String, String),
}

impl Media {
    pub fn placeholder_message(&self) -> Option<String> {
        match self {
            Self::PlaceHolder(code, detail) => Some(format!("{code}:{detail}")),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaMode {
    Docx,
    Html,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Origin {
    scheme: String,
    host: String,
    port: u16,
}

impl Origin {
    fn parse(value: &str) -> Option<Self> {
        let value = value.trim();
        let (scheme, rest) = value.split_once("://")?;
        let scheme = scheme.to_ascii_lowercase();
        if scheme != "http" && scheme != "https" {
            return None;
        }
        let authority = rest.split(['/', '?', '#']).next()?.trim();
        if authority.is_empty() || authority.contains('@') {
            return None;
        }
        let default_port = if scheme == "https" { 443 } else { 80 };
        let (host, port) = if let Some(bracketed) = authority.strip_prefix('[') {
            let (host, tail) = bracketed.split_once(']')?;
            let port = match tail.strip_prefix(':') {
                Some(port) if !port.is_empty() => port.parse().ok()?,
                Some(_) => default_port,
                None => default_port,
            };
            (host.to_string(), port)
        } else if let Some((host, port)) = authority.rsplit_once(':') {
            if host.contains(':') {
                return None;
            }
            let port = if port.is_empty() {
                default_port
            } else {
                port.parse().ok()?
            };
            (host.to_string(), port)
        } else {
            (authority.to_string(), default_port)
        };
        if host.is_empty() {
            return None;
        }
        Some(Self {
            scheme,
            host: host.to_ascii_lowercase(),
            port,
        })
    }

    fn matches_str(&self, value: &str) -> bool {
        Self::parse(value).is_some_and(|other| {
            self.scheme == other.scheme && self.host == other.host && self.port == other.port
        })
    }
}

/// 图床设置的只读视图（未知字段忽略）。
#[derive(Debug, Clone, Default)]
pub struct ImageHostSettings {
    pub enabled: bool,
    pub public_base_url: String,
}

impl ImageHostSettings {
    pub fn from_json(value: &serde_json::Value) -> Self {
        let enabled = value
            .get("imageHostEnabled")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false);
        let public_base_url = value
            .get("publicBaseUrl")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string();
        Self {
            enabled,
            public_base_url,
        }
    }
}

/// 按字面归并路径（去掉 `.`、逐段消解 `..`，不读文件系统）；`..` 越过根目录时返回 None。
fn lexical_components(path: &Path) -> Option<Vec<std::path::Component<'_>>> {
    let mut out = Vec::new();
    for component in path.components() {
        match component {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                if out.is_empty()
                    || matches!(
                        out.last(),
                        Some(std::path::Component::RootDir | std::path::Component::Prefix(_))
                    )
                {
                    return None;
                }
                out.pop();
            }
            other => out.push(other),
        }
    }
    Some(out)
}

/// candidate 归并后是否仍落在 base 之下（纯字面比对，不探测文件系统）。任一路径归并失败按「不在」处理。
fn lexical_within(base: &Path, candidate: &Path) -> bool {
    match (lexical_components(base), lexical_components(candidate)) {
        (Some(base), Some(candidate)) => candidate.starts_with(&base),
        _ => false,
    }
}

/// 图片裁决器：按源字符串缓存结果，告警一条源只报一次。
pub struct MediaResolver {
    mode: MediaMode,
    config_dir: PathBuf,
    doc_dir: Option<PathBuf>,
    image_host: ImageHostSettings,
    /// 可选审查白名单：设置后仅允许嵌入白名单内远程图片，未勾选远程资源一律降级占位。
    chosen_refs: Option<HashSet<String>>,
    cache: RefCell<HashMap<String, Media>>,
    warnings: RefCell<Vec<String>>,
    /// 已登记的告警（去重用集合：线性判定，不随告警数增长）
    warned: RefCell<HashSet<String>>,
    /// 已嵌入图片的字节累计（同一图片源只计一次）
    embedded: Cell<u64>,
    /// 已计入预算的公式 / 图表 PNG 内容摘要（同一张图复用只计一次）
    figure_seen: RefCell<HashSet<[u8; 32]>>,
}

impl MediaResolver {
    pub fn new(
        mode: MediaMode,
        config_dir: PathBuf,
        ir: &MarkdownExportIr,
        image_host: ImageHostSettings,
    ) -> Self {
        let doc_dir = ir
            .doc_path
            .as_deref()
            .and_then(|path| Path::new(path).parent())
            .and_then(normalized_doc_dir);
        Self {
            mode,
            config_dir,
            doc_dir,
            image_host,
            chosen_refs: None,
            cache: RefCell::new(HashMap::new()),
            warnings: RefCell::new(Vec::new()),
            warned: RefCell::new(HashSet::new()),
            embedded: Cell::new(0),
            figure_seen: RefCell::new(HashSet::new()),
        }
    }

    /// 绑定受检导出的远程资源白名单；直接调用 `export_markdown_*` 不经过 review 时保持 `None`。
    pub fn with_chosen_refs(mut self, refs: HashSet<String>) -> Self {
        self.chosen_refs = Some(refs);
        self
    }

    pub fn warnings(&self) -> Vec<String> {
        self.warnings.borrow().clone()
    }

    pub fn take_warnings(&self) -> Vec<String> {
        std::mem::take(&mut *self.warnings.borrow_mut())
    }

    pub fn config_dir(&self) -> &Path {
        &self.config_dir
    }

    /// 解析一个图片源：本地路径 / 自有图床缓存 / 其他外链。
    pub fn resolve(&self, src: &str) -> Media {
        if let Some(hit) = self.cache.borrow().get(src) {
            return hit.clone();
        }
        let media = self.resolve_uncached(src);
        if let Some(message) = media.placeholder_message()
            && self.warned.borrow_mut().insert(message.clone())
        {
            self.warnings.borrow_mut().push(message);
        }
        self.cache
            .borrow_mut()
            .insert(src.to_string(), media.clone());
        media
    }

    fn resolve_uncached(&self, src: &str) -> Media {
        let trimmed = src.trim();
        if trimmed.is_empty() {
            return Media::PlaceHolder("IMG_MISSING".into(), String::new());
        }
        let media = if let Some(media) = self.resolve_data_url(trimmed) {
            media
        } else if is_remote(trimmed) {
            if let Some(ref allowed) = self.chosen_refs
                && !allowed.contains(trimmed)
                && !allowed.contains(src)
            {
                Media::PlaceHolder("IMG_NOT_SELECTED".into(), trimmed.to_string())
            } else {
                self.resolve_remote(trimmed)
            }
        } else {
            self.resolve_local(trimmed)
        };
        // 统一在出口记账：本地文件、data: 内联、图床缓存全部来源都计入整篇媒体总量预算
        match self.charge_embedded(&media) {
            Ok(()) => media,
            Err(code) => Media::PlaceHolder(code, trimmed.to_string()),
        }
    }

    /// `data:` 内联图片：只接受常见位图的 base64 形式，复用文件图片的体积与尺寸上限。
    fn resolve_data_url(&self, src: &str) -> Option<Media> {
        if !src
            .get(..5)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("data:"))
        {
            return None;
        }
        let missing = || Some(Media::PlaceHolder("IMG_MISSING".into(), String::new()));
        let Some((header, payload)) = src.split_once(',') else {
            return missing();
        };
        let meta = header[5..].to_ascii_lowercase();
        let mut parts = meta.split(';');
        let mime = parts.next().unwrap_or("");
        if !matches!(
            mime,
            "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "image/bmp"
        ) || !parts.any(|part| part == "base64")
        {
            return Some(Media::PlaceHolder("IMG_UNSUPPORTED".into(), String::new()));
        }
        // 与图床上传同口径：先按图片上限做有界解码，超限载荷在分配解码缓冲之前就拦下
        let bytes = match crate::commands::misc::base64_decode_bounded(
            payload.trim(),
            MAX_IMAGE_BYTES as usize,
        ) {
            Ok(bytes) => bytes,
            Err(crate::commands::misc::Base64DecodeError::TooLarge(_)) => {
                return Some(Media::PlaceHolder("IMG_TOO_LARGE".into(), String::new()));
            }
            Err(_) => return Some(Media::PlaceHolder("IMG_DECODE".into(), String::new())),
        };
        Some(match self.media_from_bytes(bytes) {
            Ok(media) => media,
            Err(code) => Media::PlaceHolder(code, String::new()),
        })
    }

    fn resolve_remote(&self, url: &str) -> Media {
        if self.image_host.enabled
            && !self.image_host.public_base_url.is_empty()
            && Origin::parse(&self.image_host.public_base_url)
                .is_some_and(|origin| origin.matches_str(url))
        {
            let path = self
                .config_dir
                .join("cache")
                .join("images")
                .join(cache_key(url));
            match std::fs::read(&path) {
                Ok(bytes) if (bytes.len() as u64) <= MAX_IMAGE_BYTES => {
                    return match self.media_from_bytes(bytes) {
                        Ok(media) => media,
                        Err(code) => Media::PlaceHolder(code, url.to_string()),
                    };
                }
                Ok(_) => return Media::PlaceHolder("IMG_TOO_LARGE".into(), url.to_string()),
                Err(_) => {}
            }
        }
        Media::PlaceHolder("IMG_CACHE_MISS".into(), url.to_string())
    }

    fn resolve_local(&self, src: &str) -> Media {
        let Some(doc_dir) = &self.doc_dir else {
            return Media::PlaceHolder("IMG_FORBIDDEN".into(), src.to_string());
        };
        if crate::paths::reject_device_path(src).is_err() {
            return Media::PlaceHolder("IMG_FORBIDDEN".into(), src.to_string());
        }
        let given = Path::new(src);
        let candidate = if given.is_absolute() {
            given.to_path_buf()
        } else {
            doc_dir.join(given)
        };
        // 先按字面判定是否越出文档目录（逐段归并 `..`），不探测文件系统：目录外的路径无论存不存在一律拒绝，
        // 不让「禁止 / 缺失」的差别变成目录外文件是否存在的探测口；符号链接逃逸仍由下面的规范路径比对兜住
        if !lexical_within(doc_dir, &candidate) {
            return Media::PlaceHolder("IMG_FORBIDDEN".into(), src.to_string());
        }
        let metadata = match std::fs::metadata(&candidate) {
            Ok(metadata) if metadata.is_file() => metadata,
            _ => return Media::PlaceHolder("IMG_MISSING".into(), src.to_string()),
        };
        if metadata.len() > MAX_IMAGE_BYTES {
            return Media::PlaceHolder("IMG_TOO_LARGE".into(), src.to_string());
        }
        let Ok(canonical) = std::fs::canonicalize(&candidate) else {
            return Media::PlaceHolder("IMG_MISSING".into(), src.to_string());
        };
        if !canonical.starts_with(doc_dir) {
            return Media::PlaceHolder("IMG_FORBIDDEN".into(), src.to_string());
        }
        let Ok(bytes) = std::fs::read(&canonical) else {
            return Media::PlaceHolder("IMG_MISSING".into(), src.to_string());
        };
        match self.media_from_bytes(bytes) {
            Ok(media) => media,
            Err(code) => Media::PlaceHolder(code, src.to_string()),
        }
    }

    /// 嵌入媒体总量预算：单图都有上限，但整篇没有——图片多的笔记导出时各份 PNG（及其副本）
    /// 累加可到数 GB。超限的图片退为占位（告警可见），导出本身照常完成。
    fn charge_embedded(&self, media: &Media) -> Result<(), String> {
        let bytes = match media {
            Media::Png(bytes, ..) | Media::Jpeg(bytes, ..) => bytes.len() as u64,
            Media::Raster { bytes, .. } => bytes.len() as u64,
            _ => return Ok(()),
        };
        self.charge_bytes(bytes)
    }

    fn charge_bytes(&self, bytes: u64) -> Result<(), String> {
        let total = self.embedded.get().saturating_add(bytes);
        if total > MAX_EMBEDDED_BYTES {
            return Err("IMG_TOTAL_TOO_LARGE".to_string());
        }
        self.embedded.set(total);
        Ok(())
    }

    /// 公式 / 图表 PNG 与普通图片共用整篇媒体预算：普通图片已把预算吃满时，
    /// 再嵌公式 / 图表要退回源码兜底文本，而不是绕过预算继续膨胀文档。
    /// 按内容去重——同一张图在文中复用只计一次。超限返回错误码并记录告警
    pub fn charge_figure(&self, bytes: &[u8]) -> Result<(), String> {
        let digest = content_digest(bytes);
        if self.figure_seen.borrow().contains(&digest) {
            return Ok(());
        }
        match self.charge_bytes(bytes.len() as u64) {
            Ok(()) => {
                self.figure_seen.borrow_mut().insert(digest);
                Ok(())
            }
            Err(code) => {
                let message = format!("{code}:figure png");
                if self.warned.borrow_mut().insert(message.clone()) {
                    self.warnings.borrow_mut().push(message);
                }
                Err(code)
            }
        }
    }

    /// 逼近整篇媒体预算（仅测试用）：预置已计入的字节数
    #[cfg(test)]
    pub fn fill_embedded_budget(&self, bytes: u64) {
        self.embedded.set(bytes);
    }

    fn media_from_bytes(&self, bytes: Vec<u8>) -> Result<Media, String> {
        match self.mode {
            // Word 通道：无 EXIF 旋转的有效 JPEG 直通原字节；损坏或带旋转的走既有转码 / 降级路径
            MediaMode::Docx => {
                if matches!(image::guess_format(&bytes), Ok(image::ImageFormat::Jpeg))
                    && let Some(jpeg) = jpeg_passthrough(&bytes)
                {
                    return Ok(jpeg);
                }
                decode_to_png(bytes)
            }
            MediaMode::Html => {
                let Some(mime) = sniff_raster_mime(&bytes) else {
                    return Err(if bytes.starts_with(b"BM") {
                        "IMG_UNSUPPORTED".to_string()
                    } else {
                        "IMG_DECODE".to_string()
                    });
                };
                let size = imagesize::blob_size(&bytes).map_err(|_| "IMG_DECODE".to_string())?;
                let width = u32::try_from(size.width).unwrap_or(0);
                let height = u32::try_from(size.height).unwrap_or(0);
                if width == 0
                    || height == 0
                    || width > MAX_IMAGE_DIMENSION
                    || height > MAX_IMAGE_DIMENSION
                {
                    return Err("IMG_DECODE".into());
                }
                if u64::from(width) * u64::from(height) * 4 > MAX_IMAGE_ALLOC {
                    return Err("IMG_TOO_LARGE".into());
                }
                Ok(Media::Raster {
                    mime,
                    bytes,
                    width,
                    height,
                })
            }
        }
    }
}

/// 文档目录（导出目标的父目录、读取本地图片的文档根）裁决：设备路径、相对路径、盘符根与核心系统目录
/// 拒绝，临时目录放行——这类目录不会被一键清空，文档放在临时目录下是常规用法。
/// 返回裁决时解析出的真实目录（符号链接与 `..` 已按文件系统的实际语义落地），读图一律以它为根：
/// 拿原始字符串再解析一次，可能落到与裁决不同的目录。
fn normalized_doc_dir(dir: &Path) -> Option<PathBuf> {
    crate::paths::validate_document_dir(dir.to_string_lossy().as_ref())
        .ok()
        .filter(|path| path.is_dir())
}

fn is_remote(src: &str) -> bool {
    let lower = src.to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("//")
}

/// 内容摘要（SHA-256）：公式 / 图表 PNG 按内容去重计入媒体预算时使用
fn content_digest(bytes: &[u8]) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    hash.update(bytes);
    hash.finalize().into()
}

fn cache_key(url: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    hash.update(url.as_bytes());
    hash.finalize()
        .iter()
        .take(8)
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// 与图床磁盘缓存命名同一口径：URL 的 SHA-256 前 16 位十六进制。
pub fn image_cache_key(url: &str) -> String {
    cache_key(url)
}

fn sniff_raster_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(PNG_MAGIC) {
        return Some("image/png");
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("image/jpeg");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    None
}

/// JPEG 段结构完整性：逐段推进到 SOS，扫描熵编码数据，要求结尾确有 EOI 标记。
/// 宽容解码器能从被截断的熵编码数据里拼出大半张图，解码成功不足以证明原字节
/// 适合直通——缺 EOI 的文件在这里被拦下
fn jpeg_structure_complete(bytes: &[u8]) -> bool {
    if !bytes.starts_with(&[0xFF, 0xD8]) {
        return false;
    }
    let mut i = 2;
    let mut saw_sos = false;
    while i + 1 < bytes.len() {
        if bytes[i] != 0xFF {
            return false;
        }
        let marker = bytes[i + 1];
        if marker == 0xFF {
            // 填充字节
            i += 1;
            continue;
        }
        i += 2;
        match marker {
            // EOI：完整文件以它收尾（其后至多剩少量填充字节）
            0xD9 => {
                return saw_sos && bytes.len() - i <= 3;
            }
            // RSTn 与无载荷标记
            0x01 | 0xD0..=0xD7 => {}
            _ => {
                let Some(len) = bytes
                    .get(i..i + 2)
                    .map(|b| u16::from_be_bytes([b[0], b[1]]) as usize)
                else {
                    return false;
                };
                if len < 2 || i + len > bytes.len() {
                    return false;
                }
                if marker == 0xDA {
                    // SOS：之后是熵编码数据，扫到下一个非填充标记为止
                    saw_sos = true;
                    i += len;
                    while i + 1 < bytes.len() {
                        if bytes[i] == 0xFF
                            && bytes[i + 1] != 0x00
                            && !(0xD0..=0xD7).contains(&bytes[i + 1])
                        {
                            break;
                        }
                        i += 1;
                    }
                } else {
                    i += len;
                }
            }
        }
    }
    false
}

/// Word 通道的 JPEG 直通裁决：只有「尺寸 / 解码分配上限、段结构完整（含 EOI）、
/// 完整解码、EXIF 方向」全部达标的正向 JPEG 才原字节返回 `Media::Jpeg`；任一条件
/// 不满足返回 None，交回既有转码路径处理（带旋转的照片仍按原路径重编码保证 Word
/// 中方向正确，损坏数据按既有告警降级）。
fn jpeg_passthrough(bytes: &[u8]) -> Option<Media> {
    use image::ImageDecoder;
    if !jpeg_structure_complete(bytes) {
        return None;
    }
    let mut decoder = image::codecs::jpeg::JpegDecoder::new(std::io::Cursor::new(bytes)).ok()?;
    let (width, height) = decoder.dimensions();
    if width == 0 || height == 0 || width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION {
        return None;
    }
    if u64::from(width) * u64::from(height) * 4 > MAX_IMAGE_ALLOC {
        return None;
    }
    if decoder.total_bytes() > MAX_IMAGE_ALLOC {
        return None;
    }
    if decoder.orientation().ok()? != image::metadata::Orientation::NoTransforms {
        return None;
    }
    // 完整解码一次校验数据完整性：拦截截断 / 损坏的 JPEG，不让半张图进入 Word
    let decoded = image::DynamicImage::from_decoder(decoder).ok()?;
    if decoded.width() != width || decoded.height() != height {
        return None;
    }
    Some(Media::Jpeg(bytes.to_vec(), width, height))
}

fn decode_to_png(bytes: Vec<u8>) -> Result<Media, String> {
    let format = image::guess_format(&bytes).map_err(|_| "IMG_DECODE".to_string())?;
    if !matches!(
        format,
        image::ImageFormat::Png
            | image::ImageFormat::Jpeg
            | image::ImageFormat::Gif
            | image::ImageFormat::WebP
            | image::ImageFormat::Bmp
    ) {
        return Err("IMG_UNSUPPORTED".into());
    }
    let mut reader = image::ImageReader::new(std::io::Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|_| "IMG_DECODE".to_string())?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_IMAGE_DIMENSION);
    limits.max_image_height = Some(MAX_IMAGE_DIMENSION);
    limits.max_alloc = Some(MAX_IMAGE_ALLOC);
    reader.limits(limits);
    // EXIF 方向要在这里应用：转码重编码是补上方向的最后机会，
    // 否则非正向照片进入 Word / HTML 后方向丢失
    use image::ImageDecoder;
    let mut decoder = reader
        .into_decoder()
        .map_err(|_| "IMG_DECODE".to_string())?;
    let orientation = decoder
        .orientation()
        .unwrap_or(image::metadata::Orientation::NoTransforms);
    let mut decoded =
        image::DynamicImage::from_decoder(decoder).map_err(|_| "IMG_DECODE".to_string())?;
    decoded.apply_orientation(orientation);
    let (width, height) = (decoded.width(), decoded.height());
    if width == 0 || height == 0 {
        return Err("IMG_DECODE".into());
    }
    let mut png = Vec::new();
    decoded
        .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
        .map_err(|_| "IMG_DECODE".to_string())?;
    Ok(Media::Png(png, width, height))
}

/// 公式 / 图表的内联 PNG：已在前置校验中确认魔数，这里只取尺寸。
pub fn figure_png(
    encoded: &str,
    width_px: Option<u32>,
    height_px: Option<u32>,
) -> Result<Media, String> {
    let bytes = crate::commands::misc::base64_decode(encoded)
        .map_err(|e| format!("EXPORT_IR_INVALID:png base64:{e}"))?;
    let (width, height) = if let (Some(width), Some(height)) = (width_px, height_px) {
        (width, height)
    } else {
        let size = imagesize::blob_size(&bytes).map_err(|_| "IMG_DECODE".to_string())?;
        (
            width_px.unwrap_or(u32::try_from(size.width).unwrap_or(0)),
            height_px.unwrap_or(u32::try_from(size.height).unwrap_or(0)),
        )
    };
    Ok(Media::Png(bytes, width.max(1), height.max(1)))
}

/// 公式 / 图表的源码兜底文本。
pub fn figure_fallback_text(kind: &str, source: &str) -> String {
    format!("[{kind}]\n{source}")
}

/// 供 Word 写出器使用的版心宽度（twips）。
pub fn content_width_twips() -> i64 {
    CONTENT_WIDTH_TWIPS
}

/// 当前时间（Unix 秒），仅用于令牌派生与诊断。
pub fn now_unix() -> u64 {
    std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn temp_dir(tag: &str) -> PathBuf {
        crate::paths::storage_test_dir(&format!("export-{tag}"))
    }

    fn png_bytes(width: u32, height: u32) -> Vec<u8> {
        let image = image::RgbaImage::from_pixel(width, height, image::Rgba([10, 20, 30, 255]));
        let mut out = Vec::new();
        image::DynamicImage::ImageRgba8(image)
            .write_to(&mut Cursor::new(&mut out), image::ImageFormat::Png)
            .unwrap();
        out
    }

    fn resolver(mode: MediaMode, dir: &Path, doc: &Path) -> MediaResolver {
        let ir = MarkdownExportIr {
            title: "t".into(),
            doc_path: Some(doc.to_string_lossy().to_string()),
            blocks: Vec::new(),
            footnotes: BTreeMap::new(),
            language: None,
        };
        MediaResolver::new(mode, dir.join("config"), &ir, ImageHostSettings::default())
    }

    #[test]
    fn deserializes_camel_case_ir() {
        let json = r##"{
            "title": "t",
            "docPath": null,
            "blocks": [
                {"type":"heading","level":2,"inlines":[{"type":"text","text":"x","marks":{"bold":true,"color":"#AABBCC","href":"https://e.test"}}],"anchor":"a"},
                {"type":"paragraph","align":"center","inlines":[{"type":"hardBreak"},{"type":"mathInline","latex":"x","pngBase64":null,"widthPx":10,"heightPx":12},{"type":"footnoteRef","label":"n"},{"type":"image","src":"a.png","alt":"a","widthPx":3}]},
                {"type":"codeBlock","lang":"rs","code":"x"},
                {"type":"blockquote","blocks":[]},
                {"type":"callout","kind":"warning","blocks":[]},
                {"type":"list","ordered":true,"start":2,"items":[{"checked":true,"blocks":[{"type":"paragraph","inlines":[]}]}]},
                {"type":"table","rows":[{"header":true,"cells":[{"align":"right","inlines":[]}]}]},
                {"type":"horizontalRule"},
                {"type":"mathBlock","latex":"x","svg":"<svg/>","pngBase64":null,"widthPx":1,"heightPx":1},
                {"type":"mermaidBlock","code":"g","svg":null},
                {"type":"imageBlock","src":"b.png","alt":"b"},
                {"type":"details","summary":"s","blocks":[]}
            ],
            "footnotes": {"n":[{"type":"paragraph","inlines":[{"type":"text","text":"f"}]}]}
        }"##;
        let ir: MarkdownExportIr = serde_json::from_str(json).unwrap();
        assert_eq!(ir.title, "t");
        assert_eq!(ir.blocks.len(), 12);
        match &ir.blocks[0] {
            ExportBlock::Heading {
                level,
                anchor,
                inlines,
            } => {
                assert_eq!(*level, 2);
                assert_eq!(anchor.as_deref(), Some("a"));
                match &inlines[0] {
                    ExportInline::Text {
                        marks: Some(marks), ..
                    } => {
                        assert_eq!(marks.bold, Some(true));
                        assert_eq!(marks.valid_color(), Some("#AABBCC"));
                        assert_eq!(marks.valid_href(), Some("https://e.test"));
                    }
                    other => panic!("unexpected {other:?}"),
                }
            }
            other => panic!("unexpected {other:?}"),
        }
        match &ir.blocks[1] {
            ExportBlock::Paragraph { align, inlines } => {
                assert_eq!(*align, Some(Align::Center));
                assert!(matches!(inlines[0], ExportInline::HardBreak));
                assert!(matches!(inlines[1], ExportInline::MathInline { .. }));
                assert!(matches!(inlines[2], ExportInline::FootnoteRef { .. }));
                assert!(matches!(inlines[3], ExportInline::Image { .. }));
            }
            other => panic!("unexpected {other:?}"),
        }
        assert!(matches!(&ir.blocks[7], ExportBlock::HorizontalRule));
        assert_eq!(ir.footnotes.len(), 1);
    }

    #[test]
    fn rejects_oversized_ir() {
        let ir = MarkdownExportIr {
            title: "x".repeat(MAX_IR_BYTES + 1),
            doc_path: None,
            blocks: Vec::new(),
            footnotes: BTreeMap::new(),
            language: None,
        };
        let error = validate_ir(&ir).unwrap_err();
        assert!(error.starts_with("EXPORT_IR_INVALID:"));
    }

    #[test]
    fn rejects_bad_figure_png() {
        let mut ir = MarkdownExportIr {
            title: "t".into(),
            doc_path: None,
            blocks: Vec::new(),
            footnotes: BTreeMap::new(),
            language: None,
        };
        ir.blocks.push(ExportBlock::MathBlock {
            latex: "x".into(),
            svg: None,
            png_base64: Some("aGVsbG8=".into()),
            width_px: Some(10),
            height_px: Some(10),
        });
        assert!(validate_ir(&ir).unwrap_err().contains("png magic"));
    }

    #[test]
    fn local_image_inside_document_dir_is_accepted() {
        let dir = temp_dir("inside");
        let doc = dir.join("doc.md");
        std::fs::write(&doc, b"x").unwrap();
        std::fs::write(dir.join("pic.png"), png_bytes(4, 3)).unwrap();
        let resolver = resolver(MediaMode::Docx, &dir, &doc);
        match resolver.resolve("pic.png") {
            Media::Png(bytes, width, height) => {
                assert!(bytes.starts_with(PNG_MAGIC));
                assert_eq!((width, height), (4, 3));
            }
            other => panic!("unexpected {other:?}"),
        }
        assert!(resolver.warnings().is_empty());
    }

    #[test]
    fn parent_escape_is_forbidden() {
        let dir = temp_dir("escape");
        let doc_dir = dir.join("documents").join("nested");
        std::fs::create_dir_all(&doc_dir).unwrap();
        let doc = doc_dir.join("doc.md");
        std::fs::write(&doc, b"x").unwrap();
        std::fs::write(dir.join("secret.png"), png_bytes(2, 2)).unwrap();
        let resolver = resolver(MediaMode::Docx, &dir, &doc);
        let media = resolver.resolve("../../secret.png");
        assert_eq!(
            media,
            Media::PlaceHolder("IMG_FORBIDDEN".into(), "../../secret.png".into())
        );
        assert!(resolver.warnings()[0].starts_with("IMG_FORBIDDEN:"));
    }

    #[test]
    fn parent_escape_to_missing_file_is_forbidden_without_probing() {
        let dir = temp_dir("escape-missing");
        let doc_dir = dir.join("documents").join("nested");
        std::fs::create_dir_all(&doc_dir).unwrap();
        let doc = doc_dir.join("doc.md");
        std::fs::write(&doc, b"x").unwrap();
        let resolver = resolver(MediaMode::Docx, &dir, &doc);
        // 目录外的目标并不存在：仍按越权拒绝（不报缺失，不探测目录外文件是否存在）
        let media = resolver.resolve("../../secret.png");
        assert_eq!(
            media,
            Media::PlaceHolder("IMG_FORBIDDEN".into(), "../../secret.png".into())
        );
        assert!(resolver.warnings()[0].starts_with("IMG_FORBIDDEN:"));
        // 目录内的缺失文件照旧报缺失
        let media = resolver.resolve("absent.png");
        assert!(matches!(&media, Media::PlaceHolder(code, _) if code == "IMG_MISSING"));
    }

    #[test]
    fn absolute_system_path_is_forbidden() {
        let dir = temp_dir("system");
        let doc = dir.join("doc.md");
        std::fs::write(&doc, b"x").unwrap();
        let resolver = resolver(MediaMode::Docx, &dir, &doc);
        #[cfg(windows)]
        let system = std::env::var("SystemRoot")
            .map(|root| format!("{root}\\win.ini"))
            .unwrap_or_else(|_| r"C:\Windows\win.ini".into());
        #[cfg(not(windows))]
        let system = "/etc/hostname".to_string();
        let media = resolver.resolve(&system);
        assert!(matches!(media, Media::PlaceHolder(ref code, _) if code == "IMG_FORBIDDEN"));
    }

    #[test]
    fn oversized_image_is_rejected() {
        let dir = temp_dir("large");
        let doc = dir.join("doc.md");
        std::fs::write(&doc, b"x").unwrap();
        let path = dir.join("huge.png");
        let file = std::fs::File::create(&path).unwrap();
        file.set_len(MAX_IMAGE_BYTES + 1).unwrap();
        let resolver = resolver(MediaMode::Docx, &dir, &doc);
        let media = resolver.resolve("huge.png");
        assert!(matches!(media, Media::PlaceHolder(ref code, _) if code == "IMG_TOO_LARGE"));
    }

    #[test]
    fn fake_png_is_decode_error() {
        let dir = temp_dir("fake");
        let doc = dir.join("doc.md");
        std::fs::write(&doc, b"x").unwrap();
        std::fs::write(dir.join("fake.png"), b"<html>not an image</html>").unwrap();
        let resolver = resolver(MediaMode::Docx, &dir, &doc);
        let media = resolver.resolve("fake.png");
        assert!(matches!(media, Media::PlaceHolder(ref code, _) if code == "IMG_DECODE"));
    }

    #[test]
    fn bmp_is_unsupported_for_html_but_converted_for_docx() {
        let dir = temp_dir("bmp");
        let doc = dir.join("doc.md");
        std::fs::write(&doc, b"x").unwrap();
        let image = image::RgbaImage::from_pixel(3, 2, image::Rgba([9, 8, 7, 255]));
        let mut bmp = Vec::new();
        image::DynamicImage::ImageRgba8(image)
            .write_to(&mut std::io::Cursor::new(&mut bmp), image::ImageFormat::Bmp)
            .unwrap();
        std::fs::write(dir.join("pic.bmp"), &bmp).unwrap();

        let html = resolver(MediaMode::Html, &dir, &doc);
        assert_eq!(
            html.resolve("pic.bmp"),
            Media::PlaceHolder("IMG_UNSUPPORTED".into(), "pic.bmp".into())
        );

        let docx = resolver(MediaMode::Docx, &dir, &doc);
        match docx.resolve("pic.bmp") {
            Media::Png(bytes, width, height) => {
                assert!(bytes.starts_with(PNG_MAGIC));
                assert_eq!((width, height), (3, 2));
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn inline_data_url_images_resolve_without_paths() {
        let dir = temp_dir("data-url");
        let doc = dir.join("doc.md");
        std::fs::write(&doc, b"x").unwrap();
        let resolver = resolver(MediaMode::Docx, &dir, &doc);
        let encoded = crate::commands::misc::base64_encode(&png_bytes(4, 3));
        let src = format!("data:image/png;base64,{encoded}");
        match resolver.resolve(&src) {
            Media::Png(bytes, width, height) => {
                assert!(bytes.starts_with(PNG_MAGIC));
                assert_eq!((width, height), (4, 3));
            }
            other => panic!("unexpected {other:?}"),
        }
        assert!(resolver.warnings().is_empty());

        let svg = format!(
            "data:image/svg+xml;base64,{}",
            crate::commands::misc::base64_encode(b"<svg/>")
        );
        let media = resolver.resolve(&svg);
        assert!(matches!(&media, Media::PlaceHolder(code, _) if code == "IMG_UNSUPPORTED"));
    }

    #[test]
    fn cache_hit_and_miss_for_own_host() {
        let dir = temp_dir("cache");
        let doc = dir.join("doc.md");
        std::fs::write(&doc, b"x").unwrap();
        let config = dir.join("config");
        let cache = config.join("cache").join("images");
        std::fs::create_dir_all(&cache).unwrap();
        let url = "https://cdn.example.test/photo.png";
        std::fs::write(cache.join(image_cache_key(url)), png_bytes(5, 6)).unwrap();

        let ir = MarkdownExportIr {
            title: "t".into(),
            doc_path: Some(doc.to_string_lossy().to_string()),
            blocks: Vec::new(),
            footnotes: BTreeMap::new(),
            language: None,
        };
        let settings = ImageHostSettings {
            enabled: true,
            public_base_url: "https://cdn.example.test".into(),
        };
        let resolver = MediaResolver::new(MediaMode::Docx, config, &ir, settings);
        match resolver.resolve(url) {
            Media::Png(_, width, height) => assert_eq!((width, height), (5, 6)),
            other => panic!("unexpected {other:?}"),
        }
        assert!(resolver.warnings().is_empty());

        let missing = "https://cdn.example.test/missing.png";
        assert_eq!(
            resolver.resolve(missing),
            Media::PlaceHolder("IMG_CACHE_MISS".into(), missing.into())
        );
        assert_eq!(
            resolver.warnings(),
            vec![format!("IMG_CACHE_MISS:{missing}")]
        );
    }

    #[test]
    fn external_urls_never_touch_network() {
        let dir = temp_dir("external");
        let doc = dir.join("doc.md");
        std::fs::write(&doc, b"x").unwrap();
        let resolver = resolver(MediaMode::Html, &dir, &doc);
        let media = resolver.resolve("https://tracker.example/pixel.gif");
        assert!(matches!(media, Media::PlaceHolder(ref code, _) if code == "IMG_CACHE_MISS"));
    }

    #[test]
    fn invalid_color_and_href_are_dropped() {
        let marks = ExportMarks {
            color: Some("red".into()),
            href: Some("javascript:alert(1)".into()),
            ..Default::default()
        };
        assert!(marks.valid_color().is_none());
        assert!(marks.valid_href().is_none());
        let marks = ExportMarks {
            color: Some("#A1b2C3".into()),
            href: Some("mailto:a@b.c".into()),
            ..Default::default()
        };
        assert_eq!(marks.valid_color(), Some("#A1b2C3"));
        assert_eq!(marks.valid_href(), Some("mailto:a@b.c"));
    }

    /// 生成噪声图：纯色图在两种格式下都极小，无法体现 JPEG 对照片的压缩优势。
    fn jpeg_bytes(width: u32, height: u32) -> Vec<u8> {
        let mut image = image::RgbaImage::new(width, height);
        let mut seed = 0x1234u32;
        for pixel in image.pixels_mut() {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            *pixel = image::Rgba([
                (seed >> 24) as u8,
                (seed >> 16) as u8,
                (seed >> 8) as u8,
                255,
            ]);
        }
        let mut out = Vec::new();
        image::DynamicImage::ImageRgba8(image)
            .write_to(&mut Cursor::new(&mut out), image::ImageFormat::Jpeg)
            .unwrap();
        out
    }

    #[test]
    fn valid_jpeg_passes_through_original_bytes() {
        let dir = temp_dir("jpeg-passthrough");
        let doc = dir.join("doc.md");
        std::fs::write(&doc, b"x").unwrap();
        let jpeg = jpeg_bytes(64, 48);
        std::fs::write(dir.join("photo.jpg"), &jpeg).unwrap();
        let resolver = resolver(MediaMode::Docx, &dir, &doc);
        match resolver.resolve("photo.jpg") {
            Media::Jpeg(bytes, width, height) => {
                // 原字节直通：嵌入内容与磁盘文件完全一致，且比转码 PNG 显著更小（体积优势）
                assert_eq!(bytes, jpeg);
                assert_eq!((width, height), (64, 48));
                match decode_to_png(jpeg.clone()) {
                    Ok(Media::Png(png, _, _)) => {
                        assert!(
                            jpeg.len() < png.len(),
                            "JPEG 原字节（{} B）应小于无损重编码 PNG（{} B）",
                            jpeg.len(),
                            png.len()
                        );
                    }
                    other => panic!("unexpected {other:?}"),
                }
            }
            other => panic!("unexpected {other:?}"),
        }
        assert!(resolver.warnings().is_empty());
    }

    #[test]
    fn corrupt_jpeg_falls_back_to_decode_error() {
        let dir = temp_dir("jpeg-corrupt");
        let doc = dir.join("doc.md");
        std::fs::write(&doc, b"x").unwrap();
        // 伪造成 JPEG 头的 HTML 片段：直通校验必须拦下，按既有路径降级
        let mut truncated = jpeg_bytes(16, 16);
        truncated.truncate(truncated.len() / 2);
        std::fs::write(dir.join("broken.jpg"), &truncated).unwrap();
        let resolver = resolver(MediaMode::Docx, &dir, &doc);
        let media = resolver.resolve("broken.jpg");
        assert!(matches!(&media, Media::PlaceHolder(code, _) if code == "IMG_DECODE"));
        std::fs::write(dir.join("fake.jpg"), b"<html>not an image</html>").unwrap();
        let media = resolver.resolve("fake.jpg");
        assert!(matches!(&media, Media::PlaceHolder(code, _) if code == "IMG_DECODE"));
    }

    #[test]
    fn total_budget_covers_data_url_and_remote_cache_sources() {
        let dir = temp_dir("budget");
        let doc = dir.join("doc.md");
        std::fs::write(&doc, b"x").unwrap();
        let png = png_bytes(4, 3);
        let data_src = format!(
            "data:image/png;base64,{}",
            crate::commands::misc::base64_encode(&png)
        );
        // 预算已逼近上限：同一出口对本地、data:、图床缓存三种来源都拦截
        let resolver = resolver(MediaMode::Docx, &dir, &doc);
        resolver
            .embedded
            .set(MAX_EMBEDDED_BYTES - u64::from(png.len() as u32) + 1);
        std::fs::write(dir.join("local.png"), &png).unwrap();
        for src in ["local.png", data_src.as_str()] {
            let media = resolver.resolve(src);
            assert!(
                matches!(&media, Media::PlaceHolder(code, _) if code == "IMG_TOTAL_TOO_LARGE"),
                "source {src} should be budget-blocked"
            );
        }

        let config = dir.join("config");
        let cache = config.join("cache").join("images");
        std::fs::create_dir_all(&cache).unwrap();
        let url = "https://cdn.example.test/photo.png";
        std::fs::write(cache.join(image_cache_key(url)), &png).unwrap();
        let ir = MarkdownExportIr {
            title: "t".into(),
            doc_path: Some(doc.to_string_lossy().to_string()),
            blocks: Vec::new(),
            footnotes: BTreeMap::new(),
            language: None,
        };
        let settings = ImageHostSettings {
            enabled: true,
            public_base_url: "https://cdn.example.test".into(),
        };
        let resolver = MediaResolver::new(MediaMode::Docx, config, &ir, settings);
        resolver.embedded.set(MAX_EMBEDDED_BYTES);
        let media = resolver.resolve(url);
        assert!(matches!(&media, Media::PlaceHolder(code, _) if code == "IMG_TOTAL_TOO_LARGE"));

        // 预算未超限时同一路径正常返回，确认拦截只来自预算而非解析失败
        let resolver = MediaResolver::new(
            MediaMode::Docx,
            dir.join("config"),
            &ir,
            ImageHostSettings {
                enabled: true,
                public_base_url: "https://cdn.example.test".into(),
            },
        );
        assert!(matches!(resolver.resolve(url), Media::Png(..)));
    }

    /// 注入 EXIF Orientation 标记的四象限 JPEG：左上红、右上绿、左下蓝、右下白
    fn oriented_jpeg(orientation: u16) -> Vec<u8> {
        let mut image = image::RgbaImage::new(32, 24);
        let quads = [
            ([200u8, 0, 0], 0u32, 0u32),
            ([0, 200, 0], 16, 0),
            ([0, 0, 200], 0, 12),
            ([200, 200, 200], 16, 12),
        ];
        for (color, ox, oy) in quads {
            for y in 0..12 {
                for x in 0..16 {
                    image.put_pixel(
                        ox + x,
                        oy + y,
                        image::Rgba([color[0], color[1], color[2], 255]),
                    );
                }
            }
        }
        let mut jpeg = Vec::new();
        image::DynamicImage::ImageRgba8(image)
            .write_to(&mut Cursor::new(&mut jpeg), image::ImageFormat::Jpeg)
            .unwrap();
        // TIFF 头 + 单条目 IFD0（仅 Orientation，SHORT 类型），塞进 APP1
        let mut tiff = Vec::new();
        tiff.extend_from_slice(b"II");
        tiff.extend_from_slice(&42u16.to_le_bytes());
        tiff.extend_from_slice(&8u32.to_le_bytes());
        tiff.extend_from_slice(&1u16.to_le_bytes());
        tiff.extend_from_slice(&0x0112u16.to_le_bytes());
        tiff.extend_from_slice(&3u16.to_le_bytes());
        tiff.extend_from_slice(&1u32.to_le_bytes());
        tiff.extend_from_slice(&orientation.to_le_bytes());
        tiff.extend_from_slice(&0u16.to_le_bytes());
        tiff.extend_from_slice(&0u32.to_le_bytes());
        let mut payload = b"Exif\0\0".to_vec();
        payload.extend_from_slice(&tiff);
        let mut out = jpeg[..2].to_vec();
        out.extend_from_slice(&[0xFF, 0xE1]);
        out.extend_from_slice(&((payload.len() as u16 + 2).to_be_bytes()));
        out.extend_from_slice(&payload);
        out.extend_from_slice(&jpeg[2..]);
        out
    }

    #[test]
    fn png_fallback_applies_exif_orientation() {
        // 方向 6：存储图要顺时针转 90° 才是显示图——显示左上取自存储左下，
        // 右上取自存储左上，左下取自存储右下，右下取自存储右上
        let jpeg = oriented_jpeg(6);
        let Media::Png(png, width, height) = decode_to_png(jpeg).unwrap() else {
            panic!("expected png");
        };
        assert_eq!((width, height), (24, 32));
        let decoded = image::load_from_memory(&png).unwrap().to_rgba8();
        let dist =
            |a: [i32; 3], b: [i32; 3]| a.iter().zip(b).map(|(p, q)| (p - q) * (p - q)).sum::<i32>();
        let cases: [(u32, u32, [u8; 3]); 4] = [
            (6, 8, [0, 0, 200]),
            (18, 8, [200, 0, 0]),
            (6, 24, [200, 200, 200]),
            (18, 24, [0, 200, 0]),
        ];
        let palette: [[u8; 3]; 4] = [[200, 0, 0], [0, 200, 0], [0, 0, 200], [200, 200, 200]];
        for (x, y, expected) in cases {
            let p = decoded.get_pixel(x, y);
            let got = [i32::from(p[0]), i32::from(p[1]), i32::from(p[2])];
            let to_expected = dist(got, expected.map(i32::from));
            for &other in &palette {
                if other != expected {
                    let to_other = dist(got, other.map(i32::from));
                    assert!(
                        to_expected < to_other,
                        "displayed ({x},{y}) {got:?} 应对应 {expected:?}，而不是 {other:?}"
                    );
                }
            }
        }
    }

    #[test]
    fn truncated_jpeg_is_never_passed_through() {
        let jpeg = jpeg_bytes(64, 48);
        assert!(jpeg_passthrough(&jpeg).is_some());
        // 只截掉结尾的 EOI 标记：宽容解码器仍能解出整张图，
        // 但段结构已不完整——不得原字节直通
        let cut = &jpeg[..jpeg.len() - 2];
        assert_eq!(jpeg_passthrough(cut), None);
    }

    #[test]
    fn figure_png_counts_toward_the_media_budget() {
        let dir = temp_dir("figure-budget");
        let doc = dir.join("doc.md");
        std::fs::write(&doc, b"x").unwrap();
        let png = png_bytes(4, 3);
        let blocked = resolver(MediaMode::Docx, &dir, &doc);
        // 普通图片已把预算吃到只剩不足一张图：公式 / 图表必须退回兜底文本
        blocked.fill_embedded_budget(MAX_EMBEDDED_BYTES - png.len() as u64 + 1);
        assert_eq!(
            blocked.charge_figure(&png),
            Err("IMG_TOTAL_TOO_LARGE".into())
        );
        assert!(
            blocked
                .warnings()
                .iter()
                .any(|warning| warning.starts_with("IMG_TOTAL_TOO_LARGE"))
        );
        // 预算未满时正常计入
        let allowed = resolver(MediaMode::Docx, &dir, &doc);
        assert_eq!(allowed.charge_figure(&png), Ok(()));
    }

    #[test]
    fn figure_reuse_is_charged_once() {
        let dir = temp_dir("figure-reuse");
        let doc = dir.join("doc.md");
        std::fs::write(&doc, b"x").unwrap();
        let png = png_bytes(4, 3);
        let other = png_bytes(5, 4);
        let media = resolver(MediaMode::Docx, &dir, &doc);
        // 预算只够一张图：同图复用不再计费，另一张图则超限
        media.fill_embedded_budget(MAX_EMBEDDED_BYTES - png.len() as u64);
        assert_eq!(media.charge_figure(&png), Ok(()));
        assert_eq!(media.charge_figure(&png), Ok(()));
        assert_eq!(
            media.charge_figure(&other),
            Err("IMG_TOTAL_TOO_LARGE".into())
        );
    }

    #[test]
    fn callout_labels_switch_with_language() {
        let kinds = [
            CalloutKind::Note,
            CalloutKind::Tip,
            CalloutKind::Important,
            CalloutKind::Warning,
            CalloutKind::Caution,
        ];
        let zh = ["提示", "技巧", "重要", "警告", "注意"];
        let en = ["Note", "Tip", "Important", "Warning", "Caution"];
        for ((kind, zh_label), en_label) in kinds.into_iter().zip(zh).zip(en) {
            assert_eq!(kind.label(false), zh_label);
            assert_eq!(kind.label(true), en_label);
        }
        let ir_en = MarkdownExportIr {
            title: "t".into(),
            doc_path: None,
            blocks: Vec::new(),
            footnotes: BTreeMap::new(),
            language: Some("en-US".into()),
        };
        assert!(ir_en.is_english());
        let ir_zh = MarkdownExportIr {
            title: "t".into(),
            doc_path: None,
            blocks: Vec::new(),
            footnotes: BTreeMap::new(),
            language: Some("zh-CN".into()),
        };
        assert!(!ir_zh.is_english());
    }

    #[test]
    fn chosen_refs_whitelist_blocks_unselected_remote_images() {
        let dir = temp_dir("chosen-refs");
        let doc = dir.join("doc.md");
        std::fs::write(&doc, b"x").unwrap();
        let png = png_bytes(4, 3);
        std::fs::write(dir.join("local.png"), &png).unwrap();

        let config = dir.join("config");
        let cache = config.join("cache").join("images");
        std::fs::create_dir_all(&cache).unwrap();
        let url_selected = "https://cdn.example.test/selected.png";
        let url_unselected = "https://cdn.example.test/unselected.png";
        std::fs::write(cache.join(image_cache_key(url_selected)), &png).unwrap();
        std::fs::write(cache.join(image_cache_key(url_unselected)), &png).unwrap();

        let ir = MarkdownExportIr {
            title: "t".into(),
            doc_path: Some(doc.to_string_lossy().to_string()),
            blocks: Vec::new(),
            footnotes: BTreeMap::new(),
            language: None,
        };
        let settings = ImageHostSettings {
            enabled: true,
            public_base_url: "https://cdn.example.test".into(),
        };

        // 传入白名单：仅已勾选远程图与同目录本地图可嵌入，未勾选远程图严格降级为 IMG_NOT_SELECTED。
        let mut allowed = HashSet::new();
        allowed.insert(url_selected.to_string());
        let resolver = MediaResolver::new(MediaMode::Docx, config.clone(), &ir, settings.clone())
            .with_chosen_refs(allowed);

        assert!(matches!(resolver.resolve("local.png"), Media::Png(_, 4, 3)));
        assert!(matches!(
            resolver.resolve(url_selected),
            Media::Png(_, 4, 3)
        ));
        assert_eq!(
            resolver.resolve(url_unselected),
            Media::PlaceHolder("IMG_NOT_SELECTED".into(), url_unselected.into())
        );
        assert_eq!(
            resolver.warnings(),
            vec![format!("IMG_NOT_SELECTED:{url_unselected}")]
        );

        // 空选白名单拒绝全部远程图。
        let empty_resolver = MediaResolver::new(MediaMode::Docx, config, &ir, settings)
            .with_chosen_refs(HashSet::new());
        assert_eq!(
            empty_resolver.resolve(url_selected),
            Media::PlaceHolder("IMG_NOT_SELECTED".into(), url_selected.into())
        );

        std::fs::remove_dir_all(&dir).unwrap();
    }
}
