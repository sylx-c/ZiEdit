use super::Result;
use crate::commands::csv::CsvRecord;
use calamine::{Data, Range, Reader, Sheets};
use ooxml_numfmt::{DateSystem, FormatOptions};
use serde::Serialize;
use std::{
    collections::HashMap,
    io::Read as _,
    path::Path,
    sync::{Mutex, OnceLock},
    time::SystemTime,
};

/// Excel 家族有界提取（calamine 内核替换自研 XML 遍历）。
/// 覆盖 xlsx/xlsm/xltx/xltm/xlam/xls/xlsb/ods；显示值渲染走 ooxml-numfmt——
/// 对比与查看统一为 Excel 所见口径，日期列不再以序列数（如 45292）参与对比。
///
/// 上限语义：包 ≤100MiB、sheet ≤64、行 ≤20 万、列 ≤1024、格文本 ≤32KiB、
/// 提取文本合计 ≤10MiB——全部显式哨兵报错，绝不静默截断；calamine 错误统一映射
/// `XLSX_OPEN:<原因>`。
///
/// 有界红线（与自研内核同强度）：xlsx/xlsb 走内核流式 cells reader，行列/记账
/// 上限**逐格先检再物化**；xls/ods 内核无流式接口，走 worksheet_range 整表物化后检
/// （xls 受格式固有 65536×256 矩形上界约束；ods 在 open 时整包解析——残余暴露是整表
/// 物化之后才检上限的内存峰值，其规模受包 100MiB 预检约束、结果受提取文本 10MiB 哨兵约束）。
pub struct Sheet {
    pub name: String,
    /// 显示值矩阵（Excel 所见口径：格式化数字/日期/百分比/布尔/错误字面量）
    pub records: Vec<Vec<String>>,
    /// 稀疏公式通道（worksheet_formula）：(0 基行, 0 基列, 公式文本)
    pub formulas: Vec<(u32, u32, String)>,
    /// 合并单元格区间 (行起, 行止, 列起, 列止)（0 基含端点；xlsb/ods 内核不暴露，为空）
    pub merges: Vec<(u32, u32, u32, u32)>,
}
pub struct Workbook {
    pub sheets: Vec<Sheet>,
    /// 1904 日期系统（Mac 旧历法）标志：影响序列数→显示值换算
    pub is_1904: bool,
}
#[derive(Serialize)]
pub struct SheetInfo {
    pub name: String,
    pub rows: usize,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenResult {
    pub sheets: Vec<SheetInfo>,
    pub truncated: bool,
    /// 1904 日期系统标志（前端可如实提示）
    pub is_1904: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordsResult {
    pub records: Vec<CsvRecord>,
    pub total: usize,
}
impl Workbook {
    pub fn info(&self) -> OpenResult {
        OpenResult {
            sheets: self
                .sheets
                .iter()
                .map(|s| SheetInfo {
                    name: s.name.clone(),
                    rows: s.records.len(),
                })
                .collect(),
            truncated: false,
            is_1904: self.is_1904,
        }
    }
}

// ---- 上限常量（哨兵语义沿用自研内核）----
const PACKAGE_LIMIT: u64 = 100 * 1024 * 1024;
const SHEET_LIMIT: usize = 64;
const ROW_LIMIT: u64 = 200_000;
const COLUMN_LIMIT: u32 = 1024;
const CELL_LIMIT: usize = 32 * 1024;
/// `xl/sharedStrings.xml` 共享字符串表累计文本硬上限（32 MiB，防超大 SST 在 calamine 打开期 OOM）
const SST_TEXT_LIMIT: usize = 32 * 1024 * 1024;
/// 无格式码可查时的日期兜底显示（xlsb/ods 通道）：确定性 ISO 风格，Excel 实际
/// 逐格格式不可知——如实选稳定可读形式，不猜单元格格式。
const FALLBACK_DATETIME_CODE: &str = "yyyy-mm-dd hh:mm:ss";
const FALLBACK_DURATION_CODE: &str = "[h]:mm:ss";

fn text_options(is_1904: bool) -> FormatOptions {
    FormatOptions {
        date_system: if is_1904 {
            DateSystem::Date1904
        } else {
            DateSystem::Date1900
        },
        ..FormatOptions::default()
    }
}

/// 数值 → 显示值：格式码交给 ooxml-numfmt；不可解析的格式码退回原始数值文本
/// （确定性回退——Excel 对无法解析的格式同样显示原值量级）。
fn fmt_numeric(v: f64, code: &str, opts: &FormatOptions) -> String {
    match ooxml_numfmt::format(v, code, opts) {
        Ok(s) => s,
        Err(_) => {
            if v.fract() == 0.0 && v.abs() < 1e15 {
                format!("{}", v as i64)
            } else {
                format!("{v}")
            }
        }
    }
}

/// 单元格值 + 格式码 → 显示值（对比与查看的统一口径）。
/// 流式通道的 DataRef 先转 owned Data（字符串即刻克隆，不持有读缓冲）。
fn display_value(v: &Data, code: Option<&str>, opts: &FormatOptions) -> String {
    match v {
        Data::Empty => String::new(),
        Data::Bool(b) => {
            if *b {
                "TRUE".into()
            } else {
                "FALSE".into()
            }
        }
        Data::Error(e) => e.to_string(),
        Data::String(s) => s.clone(),
        // ISO 通道（ods 的 DateTimeIso / DurationIso）：字符串原样
        Data::DateTimeIso(s) | Data::DurationIso(s) => s.clone(),
        Data::DateTime(dt) => {
            // 日期/时长无格式码（xlsb/ods 通道）：确定性兜底显示
            let code = code.unwrap_or(if dt.is_duration() {
                FALLBACK_DURATION_CODE
            } else {
                FALLBACK_DATETIME_CODE
            });
            fmt_numeric(dt.as_f64(), code, opts)
        }
        Data::Int(i) => fmt_numeric(*i as f64, code.unwrap_or("General"), opts),
        Data::Float(f) => fmt_numeric(*f, code.unwrap_or("General"), opts),
    }
}

/// 有界放置器：逐格先检上限（行/列/格文本/记账）再物化进稠密行矩阵。
/// 记账口径：格文本 + String 头（24B/格）+ 行 Vec 头（24B/行，含空行占位）。
struct RecordsBuilder<'a> {
    records: Vec<Vec<String>>,
    bytes: &'a mut usize,
}
impl<'a> RecordsBuilder<'a> {
    fn new(bytes: &'a mut usize) -> Self {
        Self {
            records: Vec::new(),
            bytes,
        }
    }
    fn push(&mut self, r: u32, c: u32, text: String) -> Result<()> {
        if r as u64 + 1 > ROW_LIMIT {
            return Err("XLSX_ROW_LIMIT_OR_ORDER:200000".into());
        }
        if c + 1 > COLUMN_LIMIT {
            return Err("XLSX_COLUMN_LIMIT:1024".into());
        }
        if text.len() > CELL_LIMIT {
            return Err("XLSX_CELL_LIMIT:32KiB".into());
        }
        let ru = r as usize;
        if ru >= self.records.len() {
            *self.bytes += (ru + 1 - self.records.len()) * std::mem::size_of::<Vec<String>>();
            if *self.bytes > super::TEXT_LIMIT {
                return Err("OOXML_TEXT_LIMIT:10MiB".into());
            }
            self.records.resize_with(ru + 1, Vec::new);
        }
        let row = &mut self.records[ru];
        if c as usize >= row.len() {
            // 列稠密化记账：填充格的 String 头也是实打实的堆内存——
            // 不能只记单格，否则远列稀疏攻击（每行 1 字节格放第 1024 列）可在 text
            // 记账 ~10MB 通过哨兵的同时物化数十万行 × 1024 列稠密矩阵（GB 级）
            *self.bytes += (c as usize + 1 - row.len()) * std::mem::size_of::<String>();
            if *self.bytes > super::TEXT_LIMIT {
                return Err("OOXML_TEXT_LIMIT:10MiB".into());
            }
            row.resize(c as usize + 1, String::new());
        }
        *self.bytes += text.len() + std::mem::size_of::<String>();
        if *self.bytes > super::TEXT_LIMIT {
            return Err("OOXML_TEXT_LIMIT:10MiB".into());
        }
        row[c as usize] = text;
        Ok(())
    }

    /// 公式通道与显示值同口径限量（行 / 列 / 单格 / 累计文本）：仅含公式的格在值通道记为空格，
    /// 其公式文本不经 [`Self::push`]，故在此独立设限——有界红线不留旁路。
    fn push_formula(
        &mut self,
        formulas: &mut Vec<(u32, u32, String)>,
        r: u32,
        c: u32,
        text: String,
    ) -> Result<()> {
        if r as u64 + 1 > ROW_LIMIT {
            return Err("XLSX_ROW_LIMIT_OR_ORDER:200000".into());
        }
        if c + 1 > COLUMN_LIMIT {
            return Err("XLSX_COLUMN_LIMIT:1024".into());
        }
        if text.len() > CELL_LIMIT {
            return Err("XLSX_CELL_LIMIT:32KiB".into());
        }
        // 元组本身也是实打实的堆内存（两个 u32 + String 头），与文本一并记账
        *self.bytes += text.len() + std::mem::size_of::<String>() + 2 * std::mem::size_of::<u32>();
        if *self.bytes > super::TEXT_LIMIT {
            return Err("OOXML_TEXT_LIMIT:10MiB".into());
        }
        formulas.push((r, c, text));
        Ok(())
    }
}

/// calamine 错误 → XLSX_* 哨兵（统一前缀，前端照既有 contains 契约处理）
fn map_open_err(e: impl std::fmt::Display) -> String {
    format!("XLSX_OPEN:{e}")
}

/// 读单个 sheet（按内核能力分流），产出显示值矩阵 + 公式 + 合并区间
fn sheet_of(
    book: &mut Sheets<std::io::BufReader<std::fs::File>>,
    name: &str,
    opts: &FormatOptions,
    bytes: &mut usize,
) -> Result<Sheet> {
    let mut builder = RecordsBuilder::new(bytes);
    let mut formulas: Vec<(u32, u32, String)> = Vec::new();
    let mut merges: Vec<(u32, u32, u32, u32)> = Vec::new();
    match book {
        // xlsx 家族：流式值+样式一遍、公式一遍（有界红线保持：逐格先检再物化）
        Sheets::Xlsx(b) => {
            {
                let mut reader = b.worksheet_cells_reader(name).map_err(map_open_err)?;
                while let Some((cell, sid)) =
                    reader.next_cell_with_style_id().map_err(map_open_err)?
                {
                    let code = reader
                        .styles()
                        .get(sid)
                        .and_then(|s| s.number_format.as_ref())
                        .map(|nf| nf.format_code.as_str());
                    let (r, c) = cell.get_position();
                    let v = Data::from(cell.get_value().clone());
                    builder.push(r, c, display_value(&v, code, opts))?;
                }
            }
            {
                let mut reader = b.worksheet_cells_reader(name).map_err(map_open_err)?;
                while let Some(cell) = reader.next_formula().map_err(map_open_err)? {
                    if !cell.get_value().is_empty() {
                        let (r, c) = cell.get_position();
                        builder.push_formula(&mut formulas, r, c, cell.get_value().clone())?;
                    }
                }
            }
            merges = b
                .merge_cells_by_sheet_name(name)
                .map_err(map_open_err)?
                .into_iter()
                .map(|d| (d.start.0, d.end.0, d.start.1, d.end.1))
                .collect();
        }
        // xlsb：流式值/公式（内核无样式通道——日期走兜底显示）
        Sheets::Xlsb(b) => {
            {
                let mut reader = b.worksheet_cells_reader(name).map_err(map_open_err)?;
                while let Some(cell) = reader.next_cell().map_err(map_open_err)? {
                    let (r, c) = cell.get_position();
                    let v = Data::from(cell.get_value().clone());
                    builder.push(r, c, display_value(&v, None, opts))?;
                }
            }
            let mut reader = b.worksheet_cells_reader(name).map_err(map_open_err)?;
            while let Some(cell) = reader.next_formula().map_err(map_open_err)? {
                if !cell.get_value().is_empty() {
                    let (r, c) = cell.get_position();
                    builder.push_formula(&mut formulas, r, c, cell.get_value().clone())?;
                }
            }
        }
        // xls / ods：内核无流式接口——整表物化后检（残余暴露见模块注释）
        Sheets::Xls(_) | Sheets::Ods(_) => {
            let range: Range<Data> = book.worksheet_range(name).map_err(map_open_err)?;
            if let Some((last_row, last_col)) = range.end() {
                if last_row as u64 + 1 > ROW_LIMIT {
                    return Err("XLSX_ROW_LIMIT_OR_ORDER:200000".into());
                }
                if last_col + 1 > COLUMN_LIMIT {
                    return Err("XLSX_COLUMN_LIMIT:1024".into());
                }
            }
            for (r, c, v) in range.used_cells() {
                builder.push(r as u32, c as u32, display_value(v, None, opts))?;
            }
            let frange = book.worksheet_formula(name).map_err(map_open_err)?;
            for (r, c, f) in frange.used_cells() {
                if !f.is_empty() {
                    builder.push_formula(&mut formulas, r as u32, c as u32, f.clone())?;
                }
            }
            if let Sheets::Xls(xb) = book {
                merges = xb
                    .merge_cells_by_sheet_name(name)
                    .map_err(map_open_err)?
                    .into_iter()
                    .map(|d| (d.start.0, d.end.0, d.start.1, d.end.1))
                    .collect();
            }
        }
    }
    formulas.sort_unstable_by_key(|(r, c, _)| (*r, *c));
    Ok(Sheet {
        name: name.into(),
        records: builder.records,
        formulas,
        merges,
    })
}

/// 嗅探结果缓存：(path, len, mtime) → 是否 ODF。同一文件在 open/lines/detail
/// 通道会多次进入本函数，缓存避免每轮重复解析 ZIP 中央目录。
type ProbeCache = Mutex<HashMap<String, (u64, Option<SystemTime>, bool)>>;
fn probe_cache() -> &'static ProbeCache {
    static CACHE: OnceLock<ProbeCache> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}
/// 包内容嗅探：根级 `mimetype`/`content.xml` 是 ODF 包判据（OOXML 在 xl/、doc/、
/// ppt/ 子目录，不会误命中）。打不开（非 zip）返回 false——照旧走 calamine 出
/// 类型化 XLSX_OPEN 错误，不吞错。结果按 (路径, 大小, 修改时间) 记忆化；容量
/// 上限 8 条，超出整体清空（对比/查看同时只涉及少数文件，避免无界增长）。
fn odf_content(path: &str) -> bool {
    let meta = std::fs::metadata(path).ok();
    let len = meta.as_ref().map(std::fs::Metadata::len).unwrap_or(0);
    let mtime = meta.as_ref().and_then(|m| m.modified().ok());
    if let Ok(cache) = probe_cache().lock()
        && let Some((cached_len, cached_mtime, value)) = cache.get(path)
        && *cached_len == len
        && *cached_mtime == mtime
    {
        return *value;
    }
    let value = match super::package(path) {
        Ok(zip) => zip.file_names().any(|n| {
            n.map(|s| s == "mimetype" || s == "content.xml")
                .unwrap_or(false)
        }),
        Err(_) => false,
    };
    if let Ok(mut cache) = probe_cache().lock() {
        if cache.len() >= 8 {
            cache.clear();
        }
        cache.insert(path.to_owned(), (len, mtime, value));
    }
    value
}

/// 对 ZIP 工作簿（`.xlsx`/`.xlsm` 等）做真实解压流预检，不采信 ZIP 中央目录自报长度：
/// - 任意条目真实解压超过 `entry_limit`（默认 128 MiB）→ `OOXML_ZIP_BOMB_LIMIT:entry:128MiB`；
/// - 全部条目累计真实解压超过 `ZIP_BOMB_LIMITS.total`（512 MiB）→ `OOXML_ZIP_BOMB_LIMIT:total:512MiB`；
/// - `xl/sharedStrings.xml` 累计文本字节超过 `sst_limit`（默认 32 MiB）→ `OOXML_TEXT_LIMIT:32MiB`。
///
/// 非 ZIP / 截断 / 损坏归档直接放行，交由后续 calamine 返回类型化 `XLSX_OPEN:*`。
fn precheck_zip_workbook_streams(path: &str) -> Result<()> {
    precheck_zip_workbook_streams_with_limits(path, super::STREAM_ENTRY_LIMIT, SST_TEXT_LIMIT)
}

fn precheck_zip_workbook_streams_with_limits(
    path: &str,
    entry_limit: u64,
    sst_limit: usize,
) -> Result<()> {
    let Ok(file) = std::fs::File::open(path) else {
        return Ok(());
    };
    let Ok(mut archive) = zip::ZipArchive::new(std::io::BufReader::new(file)) else {
        return Ok(());
    };
    let mut total_uncompressed = 0u64;
    let mut scratch = vec![0u8; 64 * 1024];
    for idx in 0..archive.len() {
        let Ok(entry) = archive.by_index(idx) else {
            continue;
        };
        let is_sst = entry
            .name()
            .ok()
            .is_some_and(|n| n.eq_ignore_ascii_case("xl/sharedStrings.xml"));
        if is_sst {
            let bounded =
                super::BoundedReader::new(entry.take(entry_limit.saturating_add(1)), entry_limit);
            let mut reader = quick_xml::Reader::from_reader(std::io::BufReader::with_capacity(
                crate::file_engine::CHUNK,
                bounded,
            ));
            reader.config_mut().expand_empty_elements = true;
            let mut buf = Vec::new();
            let mut in_t = false;
            let mut sst_bytes = 0usize;
            loop {
                let ev = match reader.read_event_into(&mut buf) {
                    Ok(ev) => ev,
                    Err(err) => {
                        if reader.get_ref().get_ref().exceeded()
                            || err
                                .to_string()
                                .contains("larger than its declared uncompressed size")
                        {
                            return Err("OOXML_ZIP_BOMB_LIMIT:entry:128MiB".into());
                        }
                        break;
                    }
                };
                match ev {
                    quick_xml::events::Event::Eof => break,
                    quick_xml::events::Event::DocType(_) => {
                        return Err("OOXML_DTD_UNSUPPORTED".into());
                    }
                    quick_xml::events::Event::Start(e) | quick_xml::events::Event::Empty(e) => {
                        match e.local_name().as_ref() {
                            "si" => {
                                sst_bytes = sst_bytes.saturating_add(std::mem::size_of::<String>());
                            }
                            "t" => in_t = true,
                            _ => {}
                        }
                    }
                    quick_xml::events::Event::End(e) if e.local_name().as_ref() == "t" => {
                        in_t = false;
                    }
                    quick_xml::events::Event::Text(t) if in_t => {
                        let add = quick_xml::escape::unescape(t.as_ref())
                            .map(|s| s.len())
                            .unwrap_or(t.as_ref().len());
                        sst_bytes = sst_bytes.saturating_add(add);
                    }
                    quick_xml::events::Event::GeneralRef(t) if in_t => {
                        let add = super::resolve_ref(t.as_ref()).map(|s| s.len()).unwrap_or(1);
                        sst_bytes = sst_bytes.saturating_add(add);
                    }
                    quick_xml::events::Event::CData(t) if in_t => {
                        sst_bytes = sst_bytes.saturating_add(t.as_ref().len());
                    }
                    _ => {}
                }
                if sst_bytes > sst_limit {
                    return Err("OOXML_TEXT_LIMIT:32MiB".into());
                }
                buf.clear();
            }
            if reader.get_ref().get_ref().exceeded() {
                return Err("OOXML_ZIP_BOMB_LIMIT:entry:128MiB".into());
            }
            total_uncompressed =
                total_uncompressed.saturating_add(reader.get_ref().get_ref().bytes_read());
        } else {
            // 只对 XML 部件做真实流预检：解析器只会解压这些条目，媒体等二进制条目从不读取，
            // 全量预解压只会让上百 MB 的工作簿每次打开多付一遍完整解压；它们仍受声明体积与总量上限约束
            let is_xml_part = entry.name().is_ok_and(|n| {
                let lower = n.to_ascii_lowercase();
                lower.ends_with(".xml") || lower.ends_with(".rels")
            });
            if !is_xml_part {
                total_uncompressed = total_uncompressed.saturating_add(entry.size());
                if total_uncompressed > super::ZIP_BOMB_LIMITS.total {
                    return Err("OOXML_ZIP_BOMB_LIMIT:total:512MiB".into());
                }
                continue;
            }
            let mut bounded =
                super::BoundedReader::new(entry.take(entry_limit.saturating_add(1)), entry_limit);
            loop {
                match bounded.read(&mut scratch) {
                    Ok(0) => break,
                    Ok(_) => {}
                    Err(err) => {
                        if bounded.exceeded()
                            || err
                                .to_string()
                                .contains("larger than its declared uncompressed size")
                        {
                            return Err("OOXML_ZIP_BOMB_LIMIT:entry:128MiB".into());
                        }
                        break;
                    }
                }
            }
            if bounded.exceeded() {
                return Err("OOXML_ZIP_BOMB_LIMIT:entry:128MiB".into());
            }
            total_uncompressed = total_uncompressed.saturating_add(bounded.bytes_read());
        }
        if total_uncompressed > super::ZIP_BOMB_LIMITS.total {
            return Err("OOXML_ZIP_BOMB_LIMIT:total:512MiB".into());
        }
    }
    Ok(())
}

pub fn open(path: &str) -> Result<Workbook> {
    super::reject_legacy_container(path)?;
    let p = Path::new(path);
    // 包大小预检（100MiB 红线，先于内核读取拒绝）
    let len = std::fs::metadata(p)
        .map_err(|e| format!("XLSX_OPEN:{e}"))?
        .len();
    if len > PACKAGE_LIMIT {
        return Err("OOXML_PACKAGE_LIMIT:100MiB".into());
    }
    // ODF 内容走自有有界管线（calamine Ods 对截断 content.xml 无限循环——见 ods.rs
    // 注释）。.ods 按扩展名直达；其余扩展名（.et 及恶意改名的 ODF zip）按包内容
    // 嗅探分流，杜绝落入 calamine 的 Ods 通道（.et 挂起绕过）
    let is_ods_ext = p
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("ods"));
    if is_ods_ext || odf_content(path) {
        return super::ods::to_workbook(super::ods::open(path)?);
    }
    // ZIP 炸弹预检：先按中央目录拦截声明超限，再通过真实解压流拦截谎报体积与超大 SST
    super::zip_bomb_precheck(path)?;
    precheck_zip_workbook_streams(path)?;
    let mut book: Sheets<std::io::BufReader<std::fs::File>> =
        calamine::open_workbook_auto(p).map_err(map_open_err)?;
    if book.sheet_names().len() > SHEET_LIMIT {
        return Err("XLSX_SHEET_LIMIT:64".into());
    }
    let is_1904 = match &book {
        Sheets::Xls(b) => b.has_1904_epoch(),
        Sheets::Xlsx(b) => b.has_1904_epoch(),
        Sheets::Xlsb(b) => b.has_1904_epoch(),
        Sheets::Ods(_) => false,
    };
    let opts = text_options(is_1904);
    let names = book.sheet_names();
    let mut sheets = Vec::with_capacity(names.len());
    let mut bytes = 0usize;
    for name in names {
        sheets.push(sheet_of(&mut book, &name, &opts, &mut bytes)?);
    }
    Ok(Workbook { sheets, is_1904 })
}

/// 窗口行取数（xlsx_records 用）：formula 开关为真时，有公式的格显示公式文本
/// （"="+公式，Excel 编辑栏口径），否则显示值。公式模式且该记录含公式时附 `f`
/// （0 基列下标，升序去重）；显示值模式不带该字段。
pub fn window_records(sheet: &Sheet, from: u64, to: u64, formula: bool) -> Result<Vec<CsvRecord>> {
    let range = super::window(from, to)?;
    let rows = &sheet.records;
    let mut out = Vec::new();
    for i in range.take_while(|i| *i < rows.len()) {
        let (cells, formula_cols) = if formula {
            let r = i as u32;
            let mut cols = Vec::new();
            let cells = rows[i]
                .iter()
                .enumerate()
                .map(|(c, v)| {
                    match sheet
                        .formulas
                        .binary_search_by_key(&(r, c as u32), |(fr, fc, _)| (*fr, *fc))
                    {
                        Ok(idx) => {
                            cols.push(c as u32);
                            format!("={}", sheet.formulas[idx].2)
                        }
                        Err(_) => v.clone(),
                    }
                })
                .collect();
            (cells, (!cols.is_empty()).then_some(cols))
        } else {
            (rows[i].clone(), None)
        };
        out.push(CsvRecord {
            no: (i + 1) as u64,
            cells,
            f: formula_cols,
        });
    }
    Ok(out)
}

/// 工作簿查找命中上限（contracts/spreadsheet-and-docs.md §1.2a）。超出置 `truncated`。
pub const XLSX_FIND_LIMIT: usize = 2_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct XlsxFindHit {
    /// 1 基记录号。
    pub row: u64,
    /// 0 基列号。
    pub col: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct XlsxFindResult {
    pub matches: Vec<XlsxFindHit>,
    pub truncated: bool,
    /// 已访问记录数；达到命中上限时包含触发截断的那条记录。
    pub scanned: u64,
}

/// 在工作表显示值上检索。空关键词直接空结果、不扫描。
/// 匹配判定复用 CSV 查找的同一文本匹配器与 `CsvFindOptions`（大小写 / 全词 / 正则）；
/// 分隔符与编码字段在显示值矩阵上无意义，忽略。每个含命中的单元格至多一条。
pub fn find_in_sheet(
    sheet: &Sheet,
    needle: &str,
    opts: &crate::file_engine::csv_edit::CsvFindOptions,
) -> Result<XlsxFindResult> {
    if needle.is_empty() {
        return Ok(XlsxFindResult {
            matches: Vec::new(),
            truncated: false,
            scanned: 0,
        });
    }
    let re = if opts.regex {
        Some(
            regex::RegexBuilder::new(needle)
                .case_insensitive(!opts.case_sensitive)
                .size_limit(1024 * 1024)
                .build()
                .map_err(|e| format!("Regex error: {e}"))?,
        )
    } else {
        None
    };
    let limit = opts
        .max_matches
        .unwrap_or(XLSX_FIND_LIMIT)
        .clamp(1, XLSX_FIND_LIMIT);
    let mut matches = Vec::with_capacity(limit.min(256));
    let mut truncated = false;
    let mut scanned = 0u64;
    'rows: for (i, row) in sheet.records.iter().enumerate() {
        scanned += 1;
        for (c, cell) in row.iter().enumerate() {
            let hits = crate::file_engine::text_match::find_all_in(
                cell,
                re.as_ref(),
                needle,
                opts.case_sensitive,
                opts.whole_word,
            );
            if hits.is_empty() {
                continue;
            }
            if matches.len() == limit {
                truncated = true;
                break 'rows;
            }
            matches.push(XlsxFindHit {
                row: (i as u64) + 1,
                col: c as u32,
            });
        }
    }
    Ok(XlsxFindResult {
        matches,
        truncated,
        scanned,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 最小但结构真实的 xlsx OPC 包（calamine 经 _rels/.rels 定位 workbook）
    fn wb_fixture(sheet: &str, styles: Option<&str>, name: &str) -> String {
        let mut entries = vec![
            (
                "[Content_Types].xml",
                "<Types xmlns='http://schemas.openxmlformats.org/package/2006/content-types'><Default Extension='rels' ContentType='application/vnd.openxmlformats-package.relationships+xml'/><Default Extension='xml' ContentType='application/xml'/><Override PartName='/xl/workbook.xml' ContentType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml'/><Override PartName='/xl/worksheets/sheet1.xml' ContentType='application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml'/></Types>",
            ),
            (
                "_rels/.rels",
                "<Relationships xmlns='http://schemas.openxmlformats.org/package/2006/relationships'><Relationship Id='rId1' Type='http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument' Target='xl/workbook.xml'/></Relationships>",
            ),
            (
                "xl/workbook.xml",
                "<workbook xmlns:r='http://schemas.openxmlformats.org/officeDocument/2006/relationships'><sheets><sheet name='S' r:id='r1'/></sheets></workbook>",
            ),
            (
                "xl/_rels/workbook.xml.rels",
                "<Relationships><Relationship Id='r1' Type='http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet' Target='worksheets/sheet1.xml'/></Relationships>",
            ),
        ];
        if let Some(s) = styles {
            entries.push(("xl/styles.xml", s));
        }
        entries.push(("xl/worksheets/sheet1.xml", sheet));
        crate::ooxml::fixture(&entries, name)
    }

    #[test]
    fn formatted_values_date_percent_bool_error() {
        // 自定义 yyyy-mm-dd（id 164）+ 内置 10（0.00%）+ 布尔/错误通道 + General
        let styles = "<styleSheet xmlns='http://schemas.openxmlformats.org/spreadsheetml/2006/main'><numFmts count='1'><numFmt numFmtId='164' formatCode='yyyy-mm-dd'/></numFmts><cellXfs count='3'><xf numFmtId='164' applyNumberFormat='1'/><xf numFmtId='10' applyNumberFormat='1'/><xf numFmtId='0'/></cellXfs></styleSheet>";
        let p = wb_fixture(
            "<worksheet><sheetData><row r='1'><c r='A1' s='0'><v>45292</v></c><c r='B1' s='1'><v>0.4512</v></c><c r='C1' t='b'><v>1</v></c><c r='D1' t='e'><v>#DIV/0!</v></c><c r='E1' s='2'><v>42</v></c></row></sheetData></worksheet>",
            Some(styles),
            "fmt.xlsx",
        );
        let book = open(&p).unwrap();
        assert!(!book.is_1904);
        assert_eq!(
            book.sheets[0].records[0],
            ["2024-01-01", "45.12%", "TRUE", "#DIV/0!", "42"]
        );
        assert!(!book.info().truncated);
        // 确定性：同文件二次提取逐字节一致（投影缓存语义依赖）
        let again = open(&p).unwrap();
        assert_eq!(book.sheets[0].records, again.sheets[0].records);
    }

    #[test]
    fn formulas_and_formula_window() {
        let p = wb_fixture(
            "<worksheet><sheetData><row r='1'><c r='A1'><v>1</v></c><c r='B1'><f>A1*2</f><v>2</v></c></row></sheetData></worksheet>",
            None,
            "formula.xlsx",
        );
        let book = open(&p).unwrap();
        assert_eq!(book.sheets[0].formulas, vec![(0, 1, "A1*2".to_string())]);
        let sheet = &book.sheets[0];
        let values = window_records(sheet, 1, 10, false).unwrap();
        assert_eq!(values[0].cells, ["1", "2"]);
        assert!(values[0].f.is_none(), "显示值模式不得附公式列");
        let shown = window_records(sheet, 1, 10, true).unwrap();
        assert_eq!(shown[0].cells, ["1", "=A1*2"]);
        assert_eq!(shown[0].f.as_deref(), Some(&[1][..]));
    }

    fn find_opts(max_matches: Option<usize>) -> crate::file_engine::csv_edit::CsvFindOptions {
        crate::file_engine::csv_edit::CsvFindOptions {
            case_sensitive: false,
            whole_word: false,
            regex: false,
            delim: String::new(),
            encoding_name: None,
            max_matches,
        }
    }

    #[test]
    fn find_empty_needle_is_empty_without_scanning() {
        let sheet = Sheet {
            name: "S".into(),
            records: vec![vec!["alpha".into()]],
            formulas: vec![],
            merges: vec![],
        };
        let found = find_in_sheet(&sheet, "", &find_opts(None)).unwrap();
        assert!(found.matches.is_empty());
        assert!(!found.truncated);
        assert_eq!(found.scanned, 0);
    }

    #[test]
    fn find_reports_row_col_and_truncates_at_limit() {
        let mut records = Vec::new();
        for i in 0..3 {
            records.push(vec![format!("keep-{i}"), "other".into(), "keep".into()]);
        }
        let sheet = Sheet {
            name: "S".into(),
            records,
            formulas: vec![],
            merges: vec![],
        };
        let found = find_in_sheet(&sheet, "keep", &find_opts(None)).unwrap();
        assert_eq!(
            found.matches,
            vec![
                XlsxFindHit { row: 1, col: 0 },
                XlsxFindHit { row: 1, col: 2 },
                XlsxFindHit { row: 2, col: 0 },
                XlsxFindHit { row: 2, col: 2 },
                XlsxFindHit { row: 3, col: 0 },
                XlsxFindHit { row: 3, col: 2 },
            ]
        );
        assert!(!found.truncated);
        assert_eq!(found.scanned, 3);
        // 同一单元格多次出现只记一条；上限之后的命中置 truncated，并计入触发截断的记录。
        let capped = find_in_sheet(&sheet, "keep", &find_opts(Some(2))).unwrap();
        assert_eq!(capped.matches.len(), 2);
        assert!(capped.truncated);
        // 第 2 条命中仍在第 1 条记录；下一条命中在第 2 条记录，截断时把它计入 scanned。
        assert_eq!(capped.scanned, 2);
        let at_two_thousand = find_in_sheet(
            &Sheet {
                name: "wide".into(),
                records: vec![(0..XLSX_FIND_LIMIT + 1).map(|c| format!("n{c}")).collect()],
                formulas: vec![],
                merges: vec![],
            },
            "n",
            &find_opts(None),
        )
        .unwrap();
        assert_eq!(at_two_thousand.matches.len(), XLSX_FIND_LIMIT);
        assert!(at_two_thousand.truncated);
        assert_eq!(at_two_thousand.matches[0].col, 0);
        assert_eq!(
            at_two_thousand.matches.last().unwrap().col,
            (XLSX_FIND_LIMIT - 1) as u32
        );
    }

    #[test]
    fn date_system_1904_and_builtin_time() {
        // date1904='1'：同一序列数按 1904 历法换算；内置 20（h:mm）走时间通道
        let entries = vec![
            (
                "[Content_Types].xml",
                "<Types xmlns='http://schemas.openxmlformats.org/package/2006/content-types'><Default Extension='rels' ContentType='application/vnd.openxmlformats-package.relationships+xml'/><Default Extension='xml' ContentType='application/xml'/><Override PartName='/xl/workbook.xml' ContentType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml'/><Override PartName='/xl/worksheets/sheet1.xml' ContentType='application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml'/></Types>",
            ),
            (
                "_rels/.rels",
                "<Relationships xmlns='http://schemas.openxmlformats.org/package/2006/relationships'><Relationship Id='rId1' Type='http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument' Target='xl/workbook.xml'/></Relationships>",
            ),
            (
                "xl/workbook.xml",
                "<workbook xmlns:r='http://schemas.openxmlformats.org/officeDocument/2006/relationships'><workbookPr date1904='1'/><sheets><sheet name='S' r:id='r1'/></sheets></workbook>",
            ),
            (
                "xl/_rels/workbook.xml.rels",
                "<Relationships><Relationship Id='r1' Type='http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet' Target='worksheets/sheet1.xml'/></Relationships>",
            ),
            (
                "xl/styles.xml",
                "<styleSheet xmlns='http://schemas.openxmlformats.org/spreadsheetml/2006/main'><cellXfs count='2'><xf numFmtId='14'/><xf numFmtId='20'/></cellXfs></styleSheet>",
            ),
            (
                "xl/worksheets/sheet1.xml",
                "<worksheet><sheetData><row r='1'><c r='A1' s='0'><v>1</v></c><c r='B1' s='1'><v>0.5</v></c></row></sheetData></worksheet>",
            ),
        ];
        let p = crate::ooxml::fixture(&entries, "d1904.xlsx");
        let book = open(&p).unwrap();
        assert!(book.is_1904);
        assert!(book.info().is_1904);
        // 1904 系：serial 0 = 1904-01-01，serial 1 = 1904-01-02；内置 14（mm-dd-yy
        // en-US 显示）→ "01-02-04"；同一序列在 1900 系会是 "01-01-00"——历法生效证据
        assert_eq!(book.sheets[0].records[0][0], "01-02-04");
        assert_eq!(book.sheets[0].records[0][1], "12:00");
    }

    #[test]
    fn text_format_keeps_leading_zeros() {
        // 内置 49（@）文本格式：字符串照原样（含前导零）
        let styles = "<styleSheet xmlns='http://schemas.openxmlformats.org/spreadsheetml/2006/main'><cellXfs count='1'><xf numFmtId='49'/></cellXfs></styleSheet>";
        let p = wb_fixture(
            "<worksheet><sheetData><row r='1'><c r='A1' t='str' s='0'><v>007</v></c></row></sheetData></worksheet>",
            Some(styles),
            "text.xlsx",
        );
        let book = open(&p).unwrap();
        assert_eq!(book.sheets[0].records[0], ["007"]);
    }

    #[test]
    fn merges_reported_for_xlsx() {
        let p = wb_fixture(
            "<worksheet><sheetData><row r='1'><c r='A1'><v>1</v></c></row></sheetData><mergeCells count='1'><mergeCell ref='A1:B2'/></mergeCells></worksheet>",
            None,
            "merge.xlsx",
        );
        let book = open(&p).unwrap();
        assert_eq!(book.sheets[0].merges, vec![(0, 1, 0, 1)]);
    }

    /// 公式通道与显示值同口径限量：仅含公式的格不得绕过单格 / 累计文本上限
    #[test]
    fn formula_channel_respects_limits() {
        // 单格上限：约 40KiB 公式体、无显示值（值通道记为空格，只有公式通道能拦）
        let big = format!("1+{}", "1+".repeat(20_000));
        let p = wb_fixture(
            &format!(
                "<worksheet><sheetData><row r='1'><c r='B1'><f>{big}1</f></c></row></sheetData></worksheet>"
            ),
            None,
            "formula-cell-over.xlsx",
        );
        assert_eq!(
            open(&p).err().unwrap(),
            "XLSX_CELL_LIMIT:32KiB",
            "单格上限哨兵（公式通道）"
        );
        // 累计上限：400 行 × 31,000 字节公式 ≈ 12.4MB（单格均未超限）
        let body = "1+".repeat(15_500);
        let mut sheet = String::from("<worksheet><sheetData>");
        for r in 1..=400 {
            sheet.push_str(&format!(
                "<row r='{r}'><c r='A{r}'><f>{body}1</f><v>2</v></c></row>"
            ));
        }
        sheet.push_str("</sheetData></worksheet>");
        let p2 = wb_fixture(&sheet, None, "formula-total-over.xlsx");
        assert_eq!(
            open(&p2).err().unwrap(),
            "OOXML_TEXT_LIMIT:10MiB",
            "累计文本上限哨兵（公式通道）"
        );
    }
    #[test]
    fn limits_are_explicit_sentinels() {
        // 非 ZIP 内容伪装 xlsx：open_workbook_auto 报错 → XLSX_OPEN 哨兵
        let dir = std::env::temp_dir().join("ZiEdit-xlsx-calamine");
        std::fs::create_dir_all(&dir).unwrap();
        let corrupt = dir.join("corrupt.xlsx");
        std::fs::write(&corrupt, b"not a zip at all").unwrap();
        assert!(
            open(corrupt.to_str().unwrap())
                .err()
                .unwrap()
                .starts_with("XLSX_OPEN:")
        );
        let _ = std::fs::remove_file(&corrupt);
        // 行上限哨兵（r=200001，流式逐格先检）
        let p = wb_fixture(
            "<worksheet><sheetData><row r='200001'><c r='A200001'><v>1</v></c></row></sheetData></worksheet>",
            None,
            "row-over.xlsx",
        );
        assert_eq!(
            open(&p).err().unwrap(),
            "XLSX_ROW_LIMIT_OR_ORDER:200000",
            "行上限哨兵"
        );
        // 列上限哨兵（AMK=1025 列）
        let p2 = wb_fixture(
            "<worksheet><sheetData><row r='1'><c r='A1'><v>1</v></c><c r='AMK1'><v>2</v></c></row></sheetData></worksheet>",
            None,
            "col-over.xlsx",
        );
        assert_eq!(
            open(&p2).err().unwrap(),
            "XLSX_COLUMN_LIMIT:1024",
            "列上限哨兵（AMK=1025 列）"
        );
        // sheet 数上限（65 个 sheet）
        let mut names = String::from("<workbook xmlns:r='r'><sheets>");
        let mut rels = String::from("<Relationships>");
        let mut entries: Vec<(String, String)> = Vec::new();
        for i in 0..65 {
            names.push_str(&format!("<sheet name='S{i}' r:id='r{i}'/>"));
            rels.push_str(&format!(
                "<Relationship Id='r{i}' Type='http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet' Target='worksheets/sheet{i}.xml'/>"
            ));
            entries.push((
                format!("xl/worksheets/sheet{i}.xml"),
                "<worksheet><sheetData/></worksheet>".into(),
            ));
        }
        names.push_str("</sheets></workbook>");
        rels.push_str("</Relationships>");
        entries.insert(0, ("xl/workbook.xml".into(), names));
        entries.push(("xl/_rels/workbook.xml.rels".into(), rels));
        entries.push((
            "_rels/.rels".into(),
            "<Relationships xmlns='http://schemas.openxmlformats.org/package/2006/relationships'><Relationship Id='rId1' Type='http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument' Target='xl/workbook.xml'/></Relationships>".into(),
        ));
        let refs: Vec<(&str, &str)> = entries
            .iter()
            .map(|(a, b)| (a.as_str(), b.as_str()))
            .collect();
        let p3 = crate::ooxml::fixture(&refs, "sheet-over.xlsx");
        assert_eq!(open(&p3).err().unwrap(), "XLSX_SHEET_LIMIT:64");
    }
    #[test]
    fn ods_routes_to_bounded_pipeline() {
        // .ods 扩展名路由到自有有界管线（calamine Ods 挂起缺陷，见 ods.rs 注释）；
        // 经 xlsx::open 统一入口验证路由与值口径。
        let p = crate::ooxml::fixture(
            &[
                ("mimetype", "application/vnd.oasis.opendocument.spreadsheet"),
                (
                    "META-INF/manifest.xml",
                    "<manifest:manifest xmlns:manifest='urn:oasis:names:tc:opendocument:xmlns:manifest:1.0' manifest:version='1.2'><manifest:file-entry manifest:full-path='/' manifest:media-type='application/vnd.oasis.opendocument.spreadsheet'/><manifest:file-entry manifest:full-path='content.xml' manifest:media-type='text/xml'/></manifest:manifest>",
                ),
                (
                    "content.xml",
                    "<office:document-content xmlns:office='urn:oasis:names:tc:opendocument:xmlns:office:1.0' xmlns:table='urn:oasis:names:tc:opendocument:xmlns:table:1.0' xmlns:text='urn:oasis:names:tc:opendocument:xmlns:text:1.0'><office:body><office:spreadsheet><table:table table:name='Data'><table:table-row><table:table-cell office:value-type='float' office:value='42'/><table:table-cell office:value-type='string'><text:p>hello</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>",
                ),
            ],
            "data.ods",
        );
        let book = open(&p).unwrap();
        assert!(!book.is_1904);
        assert_eq!(book.sheets[0].name, "Data");
        assert_eq!(book.sheets[0].records[0], ["42", "hello"]);
    }

    #[test]
    fn sparse_rows_keep_positions() {
        let p = wb_fixture(
            "<worksheet><sheetData><row r='2'/><row r='4'><c r='B4'><v>7</v></c></row></sheetData></worksheet>",
            None,
            "sparse.xlsx",
        );
        let rows = open(&p).unwrap().sheets[0].records.clone();
        assert_eq!(rows.len(), 4);
        assert!(rows[0].is_empty());
        assert_eq!(rows[3], ["", "7"]);
        // 窗口取数：1 基行号、稀疏占位
        let sheet = &open(&p).unwrap().sheets[0];
        let got = window_records(sheet, 4, 4, false).unwrap();
        assert_eq!(got[0].no, 4);
        assert_eq!(got[0].cells, ["", "7"]);
    }

    #[test]
    fn far_column_sparse_attack_hits_text_limit() {
        // 列稠密化记账：每行 1 字节格放第 1024 列（AMJ）——若只记单格，
        // text 记账 ~10MB 可通过哨兵的同时物化稠密矩阵（放大 ~500×）
        let mut sheet_data = String::from("<worksheet><sheetData>");
        for r in 1..=500u32 {
            sheet_data.push_str(&format!("<row r='{r}'><c r='AMJ{r}'><v>1</v></c></row>"));
        }
        sheet_data.push_str("</sheetData></worksheet>");
        let p = wb_fixture(&sheet_data, None, "far-col.xlsx");
        assert_eq!(open(&p).err().unwrap(), "OOXML_TEXT_LIMIT:10MiB");
    }

    #[test]
    fn et_with_odf_content_routes_to_bounded_pipeline() {
        // .et 绕过：ODF zip 内容挂 .et 扩展名——包内容嗅探分流到
        // 自有管线（否则落入 calamine auto 的 Ods 通道，截断 content.xml 即挂起）
        let p = crate::ooxml::fixture(
            &[
                ("mimetype", "application/vnd.oasis.opendocument.spreadsheet"),
                (
                    "META-INF/manifest.xml",
                    "<manifest:manifest xmlns:manifest='urn:oasis:names:tc:opendocument:xmlns:manifest:1.0' manifest:version='1.2'><manifest:file-entry manifest:full-path='/' manifest:media-type='application/vnd.oasis.opendocument.spreadsheet'/><manifest:file-entry manifest:full-path='content.xml' manifest:media-type='text/xml'/></manifest:manifest>",
                ),
                (
                    "content.xml",
                    "<office:document-content xmlns:office='urn:oasis:names:tc:opendocument:xmlns:office:1.0' xmlns:table='urn:oasis:names:tc:opendocument:xmlns:table:1.0'><office:body><office:spreadsheet><table:table table:name='ET表'><table:table-row><table:table-cell office:value-type='float' office:value='7'/></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>",
                ),
            ],
            "data.et",
        );
        let book = open(&p).unwrap();
        assert_eq!(book.sheets[0].name, "ET表");
        assert_eq!(book.sheets[0].records[0], ["7"]);
        // 截断 content.xml 的 .et：秒级哨兵报错（与 .ods 同一守护，不挂起）
        let p2 = crate::ooxml::fixture(
            &[
                ("mimetype", "application/vnd.oasis.opendocument.spreadsheet"),
                (
                    "META-INF/manifest.xml",
                    "<manifest:manifest xmlns:manifest='urn:oasis:names:tc:opendocument:xmlns:manifest:1.0' manifest:version='1.2'><manifest:file-entry manifest:full-path='/' manifest:media-type='application/vnd.oasis.opendocument.spreadsheet'/><manifest:file-entry manifest:full-path='content.xml' manifest:media-type='text/xml'/></manifest:manifest>",
                ),
                (
                    "content.xml",
                    "<office:document-content xmlns:office='urn:oasis:names:tc:opendocument:xmlns:office:1.0' xmlns:table='urn:oasis:names:tc:opendocument:xmlns:table:1.0'><office:body><office:spreadsheet><table:table table:name='T'><table:table-row><table:table-cell office:value-type='float' office:value='1'/></table:table-row>",
                ),
            ],
            "truncated.et",
        );
        let err = open(&p2).err().expect("截断 content.xml 必须报错");
        assert!(
            err.starts_with("OOXML_XML:") || err == "ODS_TRUNCATED_CONTENT",
            "got {err}"
        );
    }

    /// 改写归档中指定条目在本地头与中央目录里的未压缩大小字段（32 位；测试夹具专用）。
    fn patch_declared_sizes(path: &str, patches: &[(&str, u32)]) {
        let mut bytes = std::fs::read(path).unwrap();
        const LF_SIG: u32 = 0x0403_4b50;
        const CD_SIG: u32 = 0x0201_4b50;
        let mut i = 0usize;
        while i + 4 <= bytes.len() {
            let sig = u32::from_le_bytes([bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3]]);
            // (未压缩大小偏移, 名长偏移, 名起点)
            let (size_off, name_len_off, name_off) = match sig {
                s if s == CD_SIG => (24, 28, 46),
                s if s == LF_SIG => (22, 26, 30),
                _ => {
                    i += 1;
                    continue;
                }
            };
            let Some(nl_at) = i.checked_add(name_len_off) else {
                break;
            };
            if nl_at + 2 > bytes.len() {
                break;
            }
            let name_len = u16::from_le_bytes([bytes[nl_at], bytes[nl_at + 1]]) as usize;
            let Some(name_start) = i.checked_add(name_off) else {
                break;
            };
            let Some(name_end) = name_start.checked_add(name_len) else {
                break;
            };
            if name_end > bytes.len() {
                break;
            }
            let name = String::from_utf8_lossy(&bytes[name_start..name_end]).into_owned();
            if let Some((_, size)) = patches.iter().find(|(n, _)| *n == name) {
                bytes[i + size_off..i + size_off + 4].copy_from_slice(&size.to_le_bytes());
            }
            i = name_end;
        }
        std::fs::write(path, bytes).unwrap();
    }

    /// ZIP 炸弹预检在 calamine 之前生效：常规包照常打开；条目数超限 / 单条目声明体积超限 /
    /// 累计超限 / ZIP64 声明体积各自返回显式哨兵（数据区从不被读取）；截断归档不 panic，
    /// 预检放行后由 calamine 出 XLSX_OPEN 类型化错误。
    #[test]
    fn zip_bomb_precheck_runs_before_calamine() {
        // under-limit：常规 OPC 包
        let ok = wb_fixture("<worksheet><sheetData/></worksheet>", None, "bomb-ok.xlsx");
        assert!(open(&ok).is_ok());
        // entries-over：10,001 个条目（条目数与体积无关，先判）
        let entries: Vec<(String, String)> = (0..=10_000)
            .map(|i| (format!("e{i}.xml"), "<a/>".to_string()))
            .collect();
        let refs: Vec<(&str, &str)> = entries
            .iter()
            .map(|(a, b)| (a.as_str(), b.as_str()))
            .collect();
        let many = crate::ooxml::fixture(&refs, "bomb-entries.xlsx");
        assert_eq!(
            open(&many).err().unwrap(),
            "OOXML_ZIP_BOMB_LIMIT:entries:10000"
        );
        // entry-over：中央目录声明 300MiB（数据区实际几十字节）
        let one = crate::ooxml::fixture(
            &[
                ("[Content_Types].xml", "<Types/>"),
                ("xl/workbook.xml", "<workbook/>"),
            ],
            "bomb-entry.xlsx",
        );
        patch_declared_sizes(&one, &[("[Content_Types].xml", 300 << 20)]);
        assert_eq!(
            open(&one).err().unwrap(),
            "OOXML_ZIP_BOMB_LIMIT:entry:256MiB"
        );
        // total-over：三条各 200MiB（单条目不超）→ 累计 600MiB
        let three = crate::ooxml::fixture(
            &[("a.xml", "<a/>"), ("b.xml", "<b/>"), ("c.xml", "<c/>")],
            "bomb-total.xlsx",
        );
        patch_declared_sizes(
            &three,
            &[
                ("a.xml", 200 << 20),
                ("b.xml", 200 << 20),
                ("c.xml", 200 << 20),
            ],
        );
        assert_eq!(
            open(&three).err().unwrap(),
            "OOXML_ZIP_BOMB_LIMIT:total:512MiB"
        );
        // ZIP64：扩展字段声明 300MiB（32 位字段为 0xFFFFFFFF）→ 内核按 u64 解析 → entry 哨兵
        let dir = std::env::temp_dir().join(format!("ZiEdit-xlsx-zipbomb-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let z64 = dir.join("bomb-z64.xlsx");
        std::fs::write(
            &z64,
            crate::ooxml::zip64_single_entry("xl/workbook.xml", 300 << 20),
        )
        .unwrap();
        assert_eq!(
            open(z64.to_str().unwrap()).err().unwrap(),
            "OOXML_ZIP_BOMB_LIMIT:entry:256MiB"
        );
        let z64_ok = dir.join("z64-ok.xlsx");
        std::fs::write(
            &z64_ok,
            crate::ooxml::zip64_single_entry("xl/workbook.xml", 10),
        )
        .unwrap();
        assert!(
            open(z64_ok.to_str().unwrap())
                .err()
                .unwrap()
                .starts_with("XLSX_OPEN:"),
            "声明体积合规 → 交 calamine 出类型化错误"
        );
        // truncated：不 panic；EOCD 缺失 → 预检放行 → calamine 类型化错误
        let bytes = std::fs::read(&ok).unwrap();
        let cut = dir.join("bomb-cut.xlsx");
        std::fs::write(&cut, &bytes[..bytes.len() / 2]).unwrap();
        assert!(
            open(cut.to_str().unwrap())
                .err()
                .unwrap()
                .starts_with("XLSX_OPEN:")
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// 真实解压流预检拦截谎报体积的压缩炸弹（单条目 > 128 MiB）与超大共享字符串表（> 32 MiB）
    #[test]
    fn xlsx_precheck_blocks_lying_zip_bomb_and_oversized_sst() {
        use std::io::Write as _;

        let dir = std::env::temp_dir().join(format!("ZiEdit-xlsx-precheck-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        // 1. 谎报压缩包体积：实际 deflate 解出 129 MiB，但头声明仅 100 字节
        let bomb_path = dir.join("lying-bomb.xlsx");
        {
            let mut zip = zip::ZipWriter::new(std::fs::File::create(&bomb_path).unwrap());
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            zip.start_file("xl/workbook.xml", opts).unwrap();
            zip.write_all(b"<workbook/>").unwrap();
            zip.start_file("xl/worksheets/sheet1.xml", opts).unwrap();
            let block = vec![b' '; 64 * 1024];
            // 2064 * 64 KiB = 129 MiB > 128 MiB
            for _ in 0..2064 {
                zip.write_all(&block).unwrap();
            }
            zip.finish().unwrap();
        }
        patch_declared_sizes(
            bomb_path.to_str().unwrap(),
            &[("xl/worksheets/sheet1.xml", 100)],
        );
        let err = open(bomb_path.to_str().unwrap())
            .err()
            .expect("expected zip bomb error");
        assert!(
            err.starts_with("OOXML_ZIP_BOMB_LIMIT:entry"),
            "谎报体积压缩炸弹必须被真实流计数拦截：{err}"
        );

        // 2. 超大 xl/sharedStrings.xml：总文本超过 32 MiB，在交给 calamine 前拦截
        let sst_path = dir.join("huge-sst.xlsx");
        {
            let mut zip = zip::ZipWriter::new(std::fs::File::create(&sst_path).unwrap());
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            zip.start_file("xl/workbook.xml", opts).unwrap();
            zip.write_all(b"<workbook/>").unwrap();
            zip.start_file("xl/sharedStrings.xml", opts).unwrap();
            zip.write_all(
                b"<sst xmlns='http://schemas.openxmlformats.org/spreadsheetml/2006/main'>",
            )
            .unwrap();
            let chunk = format!("<si><t>{}</t></si>", "A".repeat(32 * 1024));
            // 1056 * 32 KiB = 33 MiB > 32 MiB
            for _ in 0..1056 {
                zip.write_all(chunk.as_bytes()).unwrap();
            }
            zip.write_all(b"</sst>").unwrap();
            zip.finish().unwrap();
        }
        let err = open(sst_path.to_str().unwrap())
            .err()
            .expect("expected sst limit error");
        assert_eq!(err, "OOXML_TEXT_LIMIT:32MiB");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
