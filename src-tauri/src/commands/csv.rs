//! csv —— 记录级 CSV 解析（数据正确性修复）
//! 此前前端按物理行解析，引号字段内嵌换行会把一条记录拆碎；
//! 本模块在 Rust 侧按 RFC 4180 语义流式扫描记录边界（引号内换行属记录内容），
//! 建立记录起始字节偏移索引。编辑范围内同时冻结原始版本，大文件只按窗口读取。

use crate::error::ZiEditError;
use crate::file_engine::csv_edit as engine;
use crate::file_engine::csv_edit::{
    CsvBase, CsvFindOptions, CsvFindResult, CsvMaterialized, CsvRecordPatch, CsvSavePatchOptions,
    CsvSaveStat,
};
use crate::file_engine::version::FileVersion;
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tauri::Manager;

/// 记录起始偏移索引（Rust 侧常驻；~8B/记录）。
/// len/modified_ms 为失效判决基线——外部修改后按新 stat 重建索引；
/// 索引不能只建一次永不失效，否则 CSV 外部修改后 F5/重载仍按旧偏移读取（行错位、总数停旧）。
pub struct CsvIndex {
    base: Option<Arc<CsvBase>>,
    offsets: Arc<Vec<u64>>,
    len: u64,
    modified_ms: u64,
    encoding: String,
    /// 扫描记录界时使用的分隔符（引号只在字段起始处开启：同一文件不同分隔符的索引不可互换）
    delim: char,
}

#[derive(Default)]
pub struct CsvRegistry(pub Mutex<HashMap<String, CsvIndex>>);

/// 失效指定路径的 CSV 索引缓存（跨文件批量替换或回退改写磁盘后同步调用）。
pub(crate) fn invalidate(registry: &CsvRegistry, path: &str) -> Result<(), ZiEditError> {
    registry
        .0
        .lock()
        .map_err(|e| ZiEditError::Msg(e.to_string()))?
        .remove(path);
    Ok(())
}

/// 注册表容量（与 HexRegistry 同口径的 LRU 式淘汰——近似移除一个非当前路径的旧项）
const REGISTRY_CAP: usize = 8;

fn mtime_ms(meta: &std::fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CsvRecord {
    pub no: u64,
    pub cells: Vec<String>,
    /// 公式所在列的下标（0 基，升序去重）。仅 `xlsx_records` 且 `formulas = true`、
    /// 该记录含公式时出现；CSV 记录与显示值模式省略该字段。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub f: Option<Vec<u32>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CsvRecordsResult {
    pub records: Vec<CsvRecord>,
    pub total: u64,
    pub delimiter: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<FileVersion>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_text: Option<String>,
}

/// 索引构建的文件大小上限：超过则报错引导回源码视图（CSV 表格模式面向常规数据文件）
const CSV_INDEX_LIMIT: u64 = 256 * 1024 * 1024;
/// 单次窗口记录数上限（与 text_lines 的 5000 行钳制同口径）
const WINDOW_LIMIT: u64 = 5000;
const WINDOW_BYTES: u64 = 4 * 1024 * 1024;

/// 流式扫描记录边界：与查找 / 保存共用引擎实现（引号只在字段起始处开启，分隔符须先于记录界确定）。
fn scan_offsets(
    f: &mut std::fs::File,
    len: u64,
    encoding: &str,
    delim: char,
) -> std::io::Result<Vec<u64>> {
    engine::scan_offsets(f, len, encoding, delim)
}

/// 读取 [start, end) 字节
fn read_at(f: &mut (impl Read + Seek), start: u64, end: u64) -> std::io::Result<Vec<u8>> {
    if end < start || end - start > 4 * 1024 * 1024 {
        return Err(std::io::Error::other(
            "CSV_RECORD_TOO_LARGE:4MiB; use source view",
        ));
    }
    let mut out = vec![0u8; (end - start) as usize];
    f.seek(SeekFrom::Start(start))?;
    f.read_exact(&mut out)?;
    Ok(out)
}

/// 去掉记录尾部的行尾字节（\r\n / \n / \r）
#[cfg(test)]
fn trim_eol(bytes: &mut Vec<u8>) {
    if bytes.last() == Some(&b'\n') {
        bytes.pop();
    }
    if bytes.last() == Some(&b'\r') {
        bytes.pop();
    }
}

/// 单元格切分与分隔符嗅探：与查找 / 保存共用引擎实现（引号只在字段起始处开启，口径一致）。
fn split_cells(text: &str, delim: char) -> Vec<String> {
    engine::split_cells(text, delim)
}

#[cfg(test)]
fn sniff_delimiter(text: &str) -> char {
    engine::sniff_delimiter(text)
}

/// 跨缓冲扫描夹具用
#[cfg(test)]
const SCAN_BUF: usize = 64 * 1024;

/// 版本匹配判决：(len, modified_ms, encoding) 即索引版本
fn csv_index_matches(
    ix: &CsvIndex,
    len: u64,
    modified_ms: u64,
    enc_name: &str,
    delim: char,
) -> bool {
    ix.base.is_none()
        && ix.len == len
        && ix.modified_ms == modified_ms
        && ix.encoding == enc_name
        && ix.delim == delim
}

/// 取版本匹配的索引：锁内只查缓存；整文件扫描在锁外；
/// 发布前二次校验——注册表已有**不同版本**条目（更新的请求已写回）时，
/// 晚到的旧扫描结果不覆盖不淘汰，直接返回注册表现有条目及其版本。
/// 返回 (offsets, 索引版本 len, 索引版本 mtime)；调用方负责读取前的磁盘版本校验。
fn ensure_csv_index(
    registry: &CsvRegistry,
    p: &Path,
    path: &str,
    len: u64,
    modified_ms: u64,
    enc_name: &str,
    delim: char,
) -> Result<(Arc<Vec<u64>>, u64, u64), ZiEditError> {
    {
        let reg = registry
            .0
            .lock()
            .map_err(|e| ZiEditError::Msg(e.to_string()))?;
        if let Some(ix) = reg
            .get(path)
            .filter(|ix| csv_index_matches(ix, len, modified_ms, enc_name, delim))
        {
            return Ok((ix.offsets.clone(), ix.len, ix.modified_ms));
        }
    }
    // 锁外扫描：整文件扫描不持全局注册表锁（锁收窄）
    let mut f = std::fs::File::open(p)?;
    let scanned = Arc::new(scan_offsets(&mut f, len, enc_name, delim)?);
    let mut reg = registry
        .0
        .lock()
        .map_err(|e| ZiEditError::Msg(e.to_string()))?;
    // 发布前二次校验（收口缺陷 3）：以磁盘当前版本为准区分两种「版本不同」——
    // - 注册表条目 ≠ 本次版本，且磁盘 == 注册表版本 → 更新的请求已写回：
    //   晚到的旧扫描结果不覆盖不淘汰，返回注册表现有条目；
    // - 注册表条目 ≠ 本次版本，且磁盘 ≠ 注册表版本 → 注册表也已旧（外部改写）：
    //   本次扫描结果发布，由调用方的读取前校验兜底。
    if let Some(ix) = reg.get(path)
        && !csv_index_matches(ix, len, modified_ms, enc_name, delim)
    {
        let disk = std::fs::metadata(p)?;
        let disk_mtime = mtime_ms(&disk);
        if ix.base.is_none() && ix.len == disk.len() && ix.modified_ms == disk_mtime {
            return Ok((ix.offsets.clone(), ix.len, ix.modified_ms));
        }
    }
    insert_index(
        &mut reg,
        path,
        CsvIndex {
            base: None,
            offsets: scanned.clone(),
            len,
            modified_ms,
            encoding: enc_name.to_string(),
            delim,
        },
    );
    Ok((scanned, len, modified_ms))
}

fn insert_index(reg: &mut HashMap<String, CsvIndex>, path: &str, index: CsvIndex) {
    if !reg.contains_key(path)
        && reg.len() >= REGISTRY_CAP
        && let Some(victim) = reg.keys().find(|k| k.as_str() != path).cloned()
    {
        reg.remove(&victim);
    }
    reg.insert(path.to_string(), index);
}

/// 取「与磁盘当前版本一致」的索引：获取后重新 stat，磁盘版本与
/// 索引版本失配（获取期间被外部改写）则按新版本重走——索引建立总会重新扫描——
/// 杜绝「旧偏移读新文件」。持续变化（>3 轮）显式报错。
fn stable_csv_offsets(
    registry: &CsvRegistry,
    p: &Path,
    path: &str,
    enc_name: &str,
    delim: char,
) -> Result<(Arc<Vec<u64>>, u64), ZiEditError> {
    let mut meta = std::fs::metadata(p)?;
    let mut retries = 0u8;
    loop {
        let len = meta.len();
        if len > CSV_INDEX_LIMIT {
            return Err(ZiEditError::TooLarge);
        }
        let (offsets, ix_len, ix_mtime) =
            ensure_csv_index(registry, p, path, len, mtime_ms(&meta), enc_name, delim)?;
        let cur = std::fs::metadata(p)?;
        if cur.len() == ix_len && mtime_ms(&cur) == ix_mtime {
            return Ok((offsets, ix_len));
        }
        retries += 1;
        if retries > 3 {
            return Err(ZiEditError::Msg(
                "CSV file changed repeatedly; retry later".into(),
            ));
        }
        meta = cur;
    }
}

/// csv_records 入口门禁（纯校验，单测覆盖）：设备路径在读盘前拒绝，窗口坐标 1 基且 to >= from
fn csv_records_gate(path: &str, from: u64, to: u64) -> Result<(), ZiEditError> {
    crate::paths::reject_device_path(path)?;
    if from == 0 || to < from {
        return Err(ZiEditError::Msg(
            "Record numbers start at 1 and to >= from".into(),
        ));
    }
    Ok(())
}

/// 只有要求同一版本的请求才能沿用冻结字节。重新打开（无版本）始终以磁盘为准。
fn frozen_base(
    registry: &CsvRegistry,
    path: &str,
    encoding: &str,
    base_text: Option<&str>,
    expected: Option<&FileVersion>,
) -> Result<Arc<CsvBase>, ZiEditError> {
    if let Some(expected) = expected {
        let cached = registry
            .0
            .lock()
            .map_err(|e| ZiEditError::Msg(e.to_string()))?
            .get(path)
            .and_then(|ix| ix.base.clone());
        if let Some(base) = cached
            && base.version.as_ref() == Some(expected)
            && base.encoding == crate::encoding::canonical_name(encoding)?
            && (base_text.is_none()
                || base.text().map_err(ZiEditError::Msg)?.as_str() == base_text.unwrap_or_default())
        {
            return Ok(base);
        }
    }
    CsvBase::load(Path::new(path), encoding, base_text, expected)
        .map(Arc::new)
        .map_err(ZiEditError::Msg)
}

struct FrozenIndex {
    base: Arc<CsvBase>,
    offsets: Arc<Vec<u64>>,
    delim: char,
}

fn frozen_index(
    registry: &CsvRegistry,
    path: &str,
    encoding: &str,
    delim: &str,
    base_text: Option<&str>,
    expected: Option<&FileVersion>,
) -> Result<FrozenIndex, ZiEditError> {
    let base = frozen_base(registry, path, encoding, base_text, expected)?;
    let len = base.bytes.len() as u64;
    let delim = engine::resolve_delimiter(&mut base.cursor(), len, base.encoding, delim)
        .map_err(ZiEditError::Msg)?;
    {
        let reg = registry
            .0
            .lock()
            .map_err(|e| ZiEditError::Msg(e.to_string()))?;
        if let Some(ix) = reg.get(path)
            && ix.delim == delim
            && ix
                .base
                .as_ref()
                .is_some_and(|cached| Arc::ptr_eq(cached, &base))
        {
            return Ok(FrozenIndex {
                base,
                offsets: ix.offsets.clone(),
                delim,
            });
        }
    }
    let offsets = Arc::new(engine::scan_offsets(
        &mut base.cursor(),
        len,
        base.encoding,
        delim,
    )?);
    // 未保存的源码不能替换原件的缓存。原件与索引共用容量和关闭回收路径。
    if base_text.is_none()
        && let Some(version) = base.version.as_ref()
    {
        let mut reg = registry
            .0
            .lock()
            .map_err(|e| ZiEditError::Msg(e.to_string()))?;
        insert_index(
            &mut reg,
            path,
            CsvIndex {
                base: Some(base.clone()),
                offsets: offsets.clone(),
                len,
                modified_ms: version.modified_ms,
                encoding: base.encoding.into(),
                delim,
            },
        );
    }
    Ok(FrozenIndex {
        base,
        offsets,
        delim,
    })
}

fn record_window(
    mut input: impl Read + Seek,
    len: u64,
    offsets: &[u64],
    encoding: &str,
    delim: char,
    from: u64,
    to: u64,
) -> Result<CsvRecordsResult, ZiEditError> {
    let total = offsets.len() as u64;
    let to = to.min(total).min(from.saturating_add(WINDOW_LIMIT - 1));
    let mut records = Vec::new();
    let mut window_bytes = 0;
    for r in from..=to {
        let start = offsets[(r - 1) as usize];
        let end = offsets.get(r as usize).copied().unwrap_or(len);
        if !records.is_empty() && window_bytes + end - start > WINDOW_BYTES {
            break;
        }
        let raw = read_at(&mut input, start, end)?;
        window_bytes += raw.len() as u64;
        let (text, _) = engine::decode_record(&raw, encoding, r == 1);
        let text = text.strip_suffix('\n').unwrap_or(&text);
        let text = text.strip_suffix('\r').unwrap_or(text);
        records.push(CsvRecord {
            no: r,
            cells: split_cells(text, delim),
            f: None,
        });
    }
    Ok(CsvRecordsResult {
        records,
        total,
        delimiter: delim.to_string(),
        version: None,
        base_text: None,
    })
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn csv_records(
    app: tauri::AppHandle,
    path: String,
    from: u64,
    to: u64,
    delim: String,
    encoding_name: Option<String>,
    base_text: Option<String>,
    expected_version: Option<FileVersion>,
) -> Result<CsvRecordsResult, ZiEditError> {
    csv_records_gate(&path, from, to)?;
    let enc_name = encoding_name.unwrap_or_else(|| "UTF-8".into());
    let p = PathBuf::from(&path);
    tauri::async_runtime::spawn_blocking(move || {
        let registry = app.state::<CsvRegistry>();
        if base_text.is_some()
            || expected_version.is_some()
            || (from == 1 && std::fs::metadata(&p)?.len() <= engine::CSV_EDIT_LIMIT)
        {
            let frozen = frozen_index(
                &registry,
                &path,
                &enc_name,
                &delim,
                base_text.as_deref(),
                expected_version.as_ref(),
            )?;
            let base = frozen.base;
            let mut result = record_window(
                base.cursor(),
                base.bytes.len() as u64,
                &frozen.offsets,
                base.encoding,
                frozen.delim,
                from,
                to,
            )?;
            if from == 1 {
                result.version = base.version.clone();
                if base_text.is_none() && expected_version.is_none() {
                    result.base_text = Some(base.text().map_err(ZiEditError::Msg)?);
                }
            }
            return Ok(result);
        }
        let mut f = std::fs::File::open(&p)?;
        let len = f.metadata()?.len();
        let delim =
            engine::resolve_delimiter(&mut f, len, &enc_name, &delim).map_err(ZiEditError::Msg)?;
        let (offsets, len) = stable_csv_offsets(&registry, &p, &path, &enc_name, delim)?;
        record_window(f, len, &offsets, &enc_name, delim, from, to)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 工作簿当前工作表查找。薄层：校验路径并复用 OOXML 缓存，匹配在 `xlsx::find_in_sheet`。
/// 显示值检索，不看公式文本；空关键词由查找核心直接返回空结果。
#[tauri::command]
pub async fn xlsx_find(
    app: tauri::AppHandle,
    path: String,
    sheet: usize,
    needle: String,
    opts: CsvFindOptions,
) -> Result<crate::ooxml::xlsx::XlsxFindResult, ZiEditError> {
    crate::paths::reject_device_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || {
        let registry = app.state::<crate::commands::ooxml::OoxmlRegistry>();
        let book = crate::commands::ooxml::load_xlsx_keyed(&registry, &path)?.book;
        let target = book
            .sheets
            .get(sheet)
            .ok_or_else(|| ZiEditError::Msg("XLSX_SHEET_NOT_FOUND:zero-based".into()))?;
        crate::ooxml::xlsx::find_in_sheet(target, &needle, &opts).map_err(ZiEditError::Msg)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CsvFindRequest {
    #[serde(flatten)]
    options: CsvFindOptions,
    base_text: Option<String>,
    expected_version: Option<FileVersion>,
}

/// CSV 全记录查找（含未保存 overlay）。工作簿不接受 CSV 原文或补丁来源。
#[tauri::command]
pub async fn csv_find(
    app: tauri::AppHandle,
    path: String,
    needle: String,
    opts: CsvFindRequest,
    overlay: Option<Vec<CsvRecordPatch>>,
) -> Result<CsvFindResult, ZiEditError> {
    crate::paths::reject_device_path(&path)?;
    let patches = overlay.unwrap_or_default();
    if patches.len() > 10_000 {
        return Err(ZiEditError::Msg(
            "CSV_RECORD_UNSAFE:too many overlay patches".into(),
        ));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let CsvFindRequest {
            options: opts,
            base_text,
            expected_version,
        } = opts;
        let encoding = opts.encoding_name.clone().unwrap_or_else(|| "UTF-8".into());
        if base_text.is_some() || expected_version.is_some() {
            let frozen = frozen_index(
                &app.state::<CsvRegistry>(),
                &path,
                &encoding,
                &opts.delim,
                base_text.as_deref(),
                expected_version.as_ref(),
            )?;
            return engine::find_reader(
                frozen.base.cursor(),
                &frozen.offsets,
                frozen.base.bytes.len() as u64,
                &needle,
                &opts,
                &patches,
            )
            .map_err(ZiEditError::Msg);
        }
        let p = PathBuf::from(&path);
        let meta = std::fs::metadata(&p)?;
        if meta.len() > CSV_INDEX_LIMIT {
            return Err(ZiEditError::TooLarge);
        }
        let mut f = std::fs::File::open(&p)?;
        let delim = engine::resolve_delimiter(&mut f, meta.len(), &encoding, &opts.delim)
            .map_err(ZiEditError::Msg)?;
        let offsets = engine::scan_offsets(&mut f, meta.len(), &encoding, delim)?;
        engine::find_records(&p, &offsets, meta.len(), &needle, &opts, &patches)
            .map_err(ZiEditError::Msg)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 取确认修订的完整内容。副本、比较及恢复不打开写句柄。
#[tauri::command]
pub async fn csv_materialize(
    app: tauri::AppHandle,
    path: String,
    patches: Vec<CsvRecordPatch>,
    opts: CsvSavePatchOptions,
) -> Result<CsvMaterialized, ZiEditError> {
    crate::paths::reject_device_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || {
        let base = frozen_base(
            &app.state::<CsvRegistry>(),
            &path,
            &opts.encoding_name,
            opts.base_text.as_deref(),
            opts.expected_version.as_ref(),
        )?;
        engine::materialize(&base, &patches, &opts)
            .map(|(document, _)| document)
            .map_err(ZiEditError::Msg)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// CSV 记录级补丁保存。薄层：校验路径，复用 text_save 的滚动备份，写入在引擎。
#[tauri::command]
pub async fn csv_save_patch(
    app: tauri::AppHandle,
    path: String,
    patches: Vec<CsvRecordPatch>,
    opts: CsvSavePatchOptions,
) -> Result<CsvSaveStat, ZiEditError> {
    crate::paths::reject_device_path(&path)?;
    if patches.is_empty() && opts.base_text.is_none() {
        return Err(ZiEditError::Msg("CSV_RECORD_UNSAFE:no patches".into()));
    }
    if patches.len() > 10_000 {
        return Err(ZiEditError::Msg(
            "CSV_RECORD_UNSAFE:too many patches".into(),
        ));
    }
    let keep = opts.backup_keep.unwrap_or(0);
    tauri::async_runtime::spawn_blocking(move || {
        let p = PathBuf::from(&path);
        let backup_dir = super::misc::backups_dir(&app);
        let result = engine::save_patch(&p, &patches, &opts, || {
            // 备份是保护不是前置（ADR 012）：失败可观测但不阻断保存。
            super::misc::backup_roll_to(&backup_dir, &p, keep).map_err(|e| e.to_string())
        })
        .map_err(ZiEditError::Msg);
        if result.is_ok() || matches!(&result, Err(ZiEditError::Msg(code)) if code.starts_with("WRITE_UNVERIFIED") || code.starts_with("EXTERNAL_CHANGED")) {
            crate::encoding::invalidate_probes(&p);
            super::text::invalidate(&app.state::<super::text::TextRegistry>(), &path)
                .map_err(|_|ZiEditError::Msg("WRITE_UNVERIFIED".into()))?;
            if result.is_ok() {
                csv_close_impl(&app.state::<CsvRegistry>(), &path).map_err(|_|ZiEditError::Msg("WRITE_UNVERIFIED".into()))?;
            }
        }
        result
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 关闭 CSV 标签时释放后端记录偏移表（与 ooxml_close / text_close 同口径）：
/// 未知路径幂等 Ok，不影响其他条目；再次打开按新版本重扫。
#[tauri::command]
pub fn csv_close(registry: tauri::State<'_, CsvRegistry>, path: String) -> Result<(), ZiEditError> {
    csv_close_impl(&registry, &path)
}

pub(crate) fn csv_close_impl(registry: &CsvRegistry, path: &str) -> Result<(), ZiEditError> {
    registry
        .0
        .lock()
        .map_err(|e| ZiEditError::Msg(e.to_string()))?
        .remove(path);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_and_search_follow_the_frozen_version_until_close_and_can_resume_from_text() {
        let root = std::env::temp_dir().join(format!("ziedit-csv-frozen-{}", std::process::id()));
        std::fs::create_dir(&root).unwrap();
        let p = root.join("frozen.csv");
        let path = p.to_str().unwrap();
        let text = "id,note\n1,\"a\nb\"\n2,last";
        std::fs::write(&p, text).unwrap();
        let registry = CsvRegistry::default();
        let first = frozen_index(&registry, path, "UTF-8", "", None, None).unwrap();
        let version = first.base.version.clone().unwrap();
        let weak = Arc::downgrade(&first.base);
        std::fs::write(&p, "id,note\n1,changed").unwrap();
        let more = frozen_index(&registry, path, "UTF-8", ",", None, Some(&version)).unwrap();
        assert!(Arc::ptr_eq(&first.base, &more.base));
        assert!(Arc::ptr_eq(&first.offsets, &more.offsets));
        let window = record_window(
            more.base.cursor(),
            more.base.bytes.len() as u64,
            &more.offsets,
            "UTF-8",
            more.delim,
            2,
            4,
        )
        .unwrap();
        assert_eq!(window.total, 3);
        assert_eq!(window.records[0].cells, ["1", "a\nb"]);
        let request: CsvFindRequest = serde_json::from_value(serde_json::json!({
            "encodingName":"UTF-8", "delim":",", "baseText":text, "expectedVersion":version
        }))
        .unwrap();
        assert_eq!(request.expected_version.as_ref(), Some(&version));
        assert_eq!(request.base_text.as_deref(), Some(text));
        let matches = engine::find_reader(
            more.base.cursor(),
            &more.offsets,
            more.base.bytes.len() as u64,
            "last",
            &request.options,
            &[],
        )
        .unwrap();
        assert_eq!(matches.matches[0].record_no, 3);
        drop(more);
        drop(first);
        csv_close_impl(&registry, path).unwrap();
        assert!(weak.upgrade().is_none());
        let error = frozen_index(&registry, path, "UTF-8", ",", None, Some(&version))
            .err()
            .unwrap();
        assert!(error.to_string().starts_with("EXTERNAL_CHANGED"));
        let resumed =
            frozen_index(&registry, path, "UTF-8", ",", Some(text), Some(&version)).unwrap();
        assert_eq!(resumed.offsets.len(), 3);
        assert_eq!(resumed.base.text().unwrap(), text);
        let fresh = frozen_index(&registry, path, "UTF-8", ",", None, None).unwrap();
        assert_eq!(fresh.offsets.len(), 2);
        assert_ne!(fresh.base.version.as_ref(), Some(&version));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn sniff_complete_multiline_header_ignores_quoted_delimiters() {
        assert_eq!(sniff_delimiter("\"a,b,c\nb\";c\r\n"), ';');
        assert_eq!(sniff_delimiter("\"a;\nb\"\tc\r\n"), '\t');
        assert_eq!(sniff_delimiter("a,b;c\n"), ',');
        assert_eq!(sniff_delimiter("\"a,b\nc\"\n"), ',');
    }

    #[test]
    fn utf16_record_boundaries_include_quoted_newlines_and_cross_chunk_crlf() {
        let dir = std::env::temp_dir().join("ZiEdit-csv-utf16-tests");
        std::fs::create_dir_all(&dir).unwrap();
        for enc in ["UTF-16LE", "UTF-16BE"] {
            let text = format!(
                "{}\r\n\"中文\n😀\",z\r\nlast\r\n",
                "a".repeat(SCAN_BUF / 2 - 1)
            );
            let bytes = crate::encoding::encode(&text, enc).unwrap();
            let p = dir.join(enc);
            std::fs::write(&p, &bytes).unwrap();
            let mut f = std::fs::File::open(&p).unwrap();
            let off = scan_offsets(&mut f, bytes.len() as u64, enc, ',').unwrap();
            assert_eq!(off.len(), 3);
            assert!(off.iter().all(|n| n % 2 == 0));
            let raw = read_at(&mut f, off[1], off[2]).unwrap();
            assert_eq!(crate::encoding::decode(&raw, enc).0, "\"中文\n😀\",z\r\n");
        }
    }

    #[test]
    fn scan_quoted_newline_stays_one_record() {
        // 引号内嵌换行：一条记录，不再拆碎
        let dir = std::env::temp_dir().join("ZiEdit-csv-tests");
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("quoted.csv");
        std::fs::write(&p, "a,b\n\"x\ny\",z\n").unwrap();
        let mut f = std::fs::File::open(&p).unwrap();
        let len = std::fs::metadata(&p).unwrap().len();
        let off = scan_offsets(&mut f, len, "UTF-8", ',').unwrap();
        assert_eq!(off, vec![0, 4]); // 两条记录（引号内 \n 未切）
    }

    #[test]
    fn scan_crlf_and_lone_cr() {
        let dir = std::env::temp_dir().join("ZiEdit-csv-tests");
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("eol.csv");
        std::fs::write(&p, "a\r\nb\rc\nd").unwrap();
        let mut f = std::fs::File::open(&p).unwrap();
        let len = std::fs::metadata(&p).unwrap().len();
        let off = scan_offsets(&mut f, len, "UTF-8", ',').unwrap();
        // 4 条记录：a / b / c / d（无尾随空记录）
        assert_eq!(off.len(), 4);
    }

    #[test]
    fn scan_trailing_newline_no_empty_record() {
        let dir = std::env::temp_dir().join("ZiEdit-csv-tests");
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("trail.csv");
        std::fs::write(&p, "a,b\n").unwrap();
        let mut f = std::fs::File::open(&p).unwrap();
        let len = std::fs::metadata(&p).unwrap().len();
        let off = scan_offsets(&mut f, len, "UTF-8", ',').unwrap();
        assert_eq!(off, vec![0]);
        std::fs::write(&p, b"h1,h2\r\n1,x\r\n2,y\r\n").unwrap();
        let mut f = std::fs::File::open(&p).unwrap();
        let len = f.metadata().unwrap().len();
        let off = scan_offsets(&mut f, len, "UTF-8", ',').unwrap();
        assert_eq!(off, vec![0, 7, 12]);
        let mut row = read_at(&mut f, off[1], off[2]).unwrap();
        trim_eol(&mut row);
        assert_eq!(row, b"1,x");
    }

    #[test]
    fn scan_large_crosses_buffer() {
        // 跨 64KB 扫描缓冲的引号状态保持
        let dir = std::env::temp_dir().join("ZiEdit-csv-tests");
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("big.csv");
        let mut content = String::from("\"");
        content.push_str(&"x".repeat(SCAN_BUF + 100)); // 引号字段跨缓冲
        content.push_str("\",b\nsecond\n");
        std::fs::write(&p, content.as_bytes()).unwrap();
        let mut f = std::fs::File::open(&p).unwrap();
        let len = std::fs::metadata(&p).unwrap().len();
        let off = scan_offsets(&mut f, len, "UTF-8", ',').unwrap();
        assert_eq!(off.len(), 2);
    }

    #[test]
    fn cells_basic_and_trim() {
        let mut b: Vec<u8> = b"aa,\"b,b\"\r\n".to_vec();
        trim_eol(&mut b);
        assert_eq!(b, b"aa,\"b,b\"");
        let mut b2: Vec<u8> = b"x\n".to_vec();
        trim_eol(&mut b2);
        assert_eq!(b2, b"x");
        assert_eq!(split_cells("aa,\"b,b\"", ','), vec!["aa", "b,b"]);
        assert_eq!(split_cells("a;;b", ';'), vec!["a", "", "b"]);
    }

    #[test]
    fn index_staleness_rebuild_md004() {
        // 外部修改后（len/mtime 基线不符）必须重扫索引——索引不能只建一次，
        // 后续读取全按旧偏移（行错位、总数停旧）。这里验证重扫路径产出新基线。
        let dir = std::env::temp_dir().join("ZiEdit-csv-stale-test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("a.csv");
        std::fs::write(
            &p,
            "h1,h2
1,x
2,y
",
        )
        .unwrap();
        let meta = std::fs::metadata(&p).unwrap();
        let (len1, mt1) = (meta.len(), mtime_ms(&meta));
        let mut f = std::fs::File::open(&p).unwrap();
        let off1 = scan_offsets(&mut f, len1, "UTF-8", ',').unwrap();
        assert_eq!(off1.len(), 3);
        // 外部追加一条记录（len/mtime 均变）
        std::thread::sleep(std::time::Duration::from_millis(10));
        std::fs::write(
            &p,
            "h1,h2
1,x
2,y
3,z
",
        )
        .unwrap();
        let meta2 = std::fs::metadata(&p).unwrap();
        let (len2, mt2) = (meta2.len(), mtime_ms(&meta2));
        let stale = len1 != len2 || mt1 != mt2;
        assert!(stale, "基线必须能感知修改");
        let mut f2 = std::fs::File::open(&p).unwrap();
        let off2 = scan_offsets(&mut f2, len2, "UTF-8", ',').unwrap();
        assert_eq!(off2.len(), 4);
    }

    /// 收口缺陷 3：晚到的旧版本扫描结果不得覆盖注册表内更新版本（不淘汰、不回退）
    #[test]
    fn late_old_scan_does_not_overwrite_newer_index() {
        let dir = std::env::temp_dir().join("ZiEdit-csv-race-test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("race.csv");
        std::fs::write(&p, "a,b\n").unwrap();
        let registry = CsvRegistry::default();
        let key = p.to_string_lossy().into_owned();

        // 模拟：v1 请求先 stat；期间文件改为 v2 并被他人扫描写回；v1 的扫描结果晚到
        let meta1 = std::fs::metadata(&p).unwrap();
        let (len1, mt1) = (meta1.len(), mtime_ms(&meta1));
        std::thread::sleep(std::time::Duration::from_millis(10));
        std::fs::write(&p, "a,b\nc,d\n").unwrap();
        let meta2 = std::fs::metadata(&p).unwrap();
        let (len2, mt2) = (meta2.len(), mtime_ms(&meta2));
        // 「新请求」先完成：注册表持有 v2 索引
        let (v2_off, _, _) =
            ensure_csv_index(&registry, &p, &key, len2, mt2, "UTF-8", ',').unwrap();
        assert_eq!(v2_off.len(), 2);
        // 「旧请求」晚到发布：注册表已有不同版本 → 不覆盖，返回注册表内 v2 条目
        let (late_off, late_len, late_mtime) =
            ensure_csv_index(&registry, &p, &key, len1, mt1, "UTF-8", ',').unwrap();
        assert_eq!(late_len, len2, "晚到旧请求必须拿到注册表内新版本");
        assert_eq!(late_mtime, mt2);
        assert_eq!(late_off.len(), 2, "不得回退到旧偏移");
        {
            let reg = registry.0.lock().unwrap();
            let ix = reg.get(&key).unwrap();
            assert!(
                ix.len == len2 && ix.modified_ms == mt2,
                "注册表条目不被旧结果覆盖"
            );
        }
    }

    /// 收口缺陷 3：版本失配（外部改写）触发重扫；读取前校验稳定后返回新版本偏移
    #[test]
    fn stable_offsets_rescan_on_version_change() {
        let dir = std::env::temp_dir().join("ZiEdit-csv-stable-test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("stable.csv");
        std::fs::write(&p, "h1,h2\n1,x\n").unwrap();
        let registry = CsvRegistry::default();
        let key = p.to_string_lossy().into_owned();

        let (off1, len1) = stable_csv_offsets(&registry, &p, &key, "UTF-8", ',').unwrap();
        assert_eq!((off1.len() as u64, len1), (2, p.metadata().unwrap().len()));

        // 外部改写（增行）：再次获取必须重扫并返回新版本——不把旧偏移用于新文件
        std::thread::sleep(std::time::Duration::from_millis(10));
        std::fs::write(&p, "h1,h2\n1,x\n2,y\n3,z\n").unwrap();
        let (off2, len2) = stable_csv_offsets(&registry, &p, &key, "UTF-8", ',').unwrap();
        assert_eq!(off2.len(), 4, "版本失配必须重扫出新偏移");
        assert_eq!(len2, p.metadata().unwrap().len());
        // 偏移正确性：按新偏移读回第 2 条记录
        let mut f = std::fs::File::open(&p).unwrap();
        let raw = read_at(&mut f, off2[1], off2[2]).unwrap();
        assert_eq!(crate::encoding::decode(&raw, "UTF-8").0, "1,x\n");
    }

    /// csv_records 入口门禁：设备路径在读盘前拒绝（与 ooxml_close 同一守卫口径）；窗口校验哨兵不变
    #[test]
    fn csv_records_gate_rejects_device_paths() {
        // 设备命名空间前缀各平台一律拒绝
        assert_eq!(
            csv_records_gate(r"\\.\NUL", 1, 1).unwrap_err().to_string(),
            "Device paths are not allowed"
        );
        // 裸设备名只在 Windows 上是设备（类 Unix 上 nul.csv 是普通文件名，照常放行）：只在 Windows 上断言
        #[cfg(windows)]
        for path in ["NUL", "nul.csv"] {
            assert_eq!(
                csv_records_gate(path, 1, 1).unwrap_err().to_string(),
                "Device paths are not allowed",
                "{path}"
            );
        }
        assert_eq!(
            csv_records_gate("a.csv", 0, 1).unwrap_err().to_string(),
            "Record numbers start at 1 and to >= from"
        );
        assert_eq!(
            csv_records_gate("a.csv", 2, 1).unwrap_err().to_string(),
            "Record numbers start at 1 and to >= from"
        );
        assert!(csv_records_gate("a.csv", 1, 1).is_ok());
    }

    /// csv_close：释放偏移表（与 ooxml_close 同口径）——未知路径幂等 Ok、不影响其他条目、
    /// 释放后再取即重扫得到同值索引。
    #[test]
    fn csv_close_releases_offsets_idempotently() {
        let dir = std::env::temp_dir().join("ZiEdit-csv-close-test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let pa = dir.join("a.csv");
        let pb = dir.join("b.csv");
        std::fs::write(&pa, "h1,h2\n1,x\n").unwrap();
        std::fs::write(&pb, "h1\n").unwrap();
        let (key_a, key_b) = (
            pa.to_string_lossy().into_owned(),
            pb.to_string_lossy().into_owned(),
        );
        let registry = CsvRegistry::default();
        let (off_a, _) = stable_csv_offsets(&registry, &pa, &key_a, "UTF-8", ',').unwrap();
        let _ = stable_csv_offsets(&registry, &pb, &key_b, "UTF-8", ',').unwrap();
        assert_eq!(registry.0.lock().unwrap().len(), 2);
        csv_close_impl(&registry, &key_a).unwrap();
        {
            let reg = registry.0.lock().unwrap();
            assert!(!reg.contains_key(&key_a), "偏移表已释放");
            assert!(reg.contains_key(&key_b), "其他条目不受影响");
        }
        // 幂等：再次关闭已释放 / 未知路径均 Ok
        csv_close_impl(&registry, &key_a).unwrap();
        csv_close_impl(&registry, "ghost.csv").unwrap();
        assert_eq!(registry.0.lock().unwrap().len(), 1);
        // 释放后再取：重扫得到同值索引
        let (again, _) = stable_csv_offsets(&registry, &pa, &key_a, "UTF-8", ',').unwrap();
        assert_eq!(&*again, &*off_a);
        assert_eq!(registry.0.lock().unwrap().len(), 2);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

pub use crate::file_engine::csv_projection::{
    CsvProjectionPage, CsvProjectionRegistry, CsvProjectionSummary, FilterCondition,
    ProjectedRecord, ProjectionBuildInput, SortSpec,
};

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CsvProjectRequest {
    pub path: String,
    pub encoding_name: String,
    #[serde(default)]
    pub delim: String,
    #[serde(default = "default_true")]
    pub has_header: bool,
    #[serde(default)]
    pub sort: Option<SortSpec>,
    #[serde(default)]
    pub filters: Vec<FilterCondition>,
    #[serde(default)]
    pub patch_revision: u64,
    #[serde(default)]
    pub base_text: Option<String>,
    #[serde(default)]
    pub expected_version: Option<FileVersion>,
    #[serde(default)]
    pub overlay: Vec<CsvRecordPatch>,
}

fn default_true() -> bool {
    true
}

/// 建立绑定基线与补丁修订号的 CSV/TSV 投影索引（原件保存仍保持原序）。
#[tauri::command]
pub async fn csv_project(
    app: tauri::AppHandle,
    req: CsvProjectRequest,
) -> Result<CsvProjectionSummary, ZiEditError> {
    crate::paths::reject_device_path(&req.path)?;
    if req.overlay.len() > 10_000 {
        return Err(ZiEditError::Msg(
            "CSV_RECORD_UNSAFE:too many overlay patches".into(),
        ));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let projections = app.state::<CsvProjectionRegistry>();
        let enc_name = crate::encoding::canonical_name(&req.encoding_name)
            .unwrap_or(&req.encoding_name)
            .to_owned();
        let base = frozen_base(
            &app.state::<CsvRegistry>(),
            &req.path,
            &enc_name,
            req.base_text.as_deref(),
            req.expected_version.as_ref(),
        )?;
        let mut cursor = base.cursor();
        let delim =
            engine::resolve_delimiter(&mut cursor, base.bytes.len() as u64, &enc_name, &req.delim)
                .map_err(ZiEditError::Msg)?;
        let mut cursor = base.cursor();
        let offsets = engine::scan_offsets(&mut cursor, base.bytes.len() as u64, &enc_name, delim)?;
        let bom = crate::encoding::from_bom(&base.bytes)
            .map(|name| match name {
                "UTF-8" => vec![0xEF, 0xBB, 0xBF],
                "UTF-16LE" => vec![0xFF, 0xFE],
                "UTF-16BE" => vec![0xFE, 0xFF],
                _ => Vec::new(),
            })
            .unwrap_or_default();
        let mut patch_map: std::collections::HashMap<u64, &[String]> =
            std::collections::HashMap::new();
        for p in &req.overlay {
            patch_map.insert(p.record_no, &p.cells);
        }
        let total_records = offsets.len().saturating_sub(1);
        let mut records = Vec::with_capacity(total_records);
        let mut default_eol = String::new();
        for idx in 0..total_records {
            let start = offsets[idx] as usize;
            let end = offsets[idx + 1] as usize;
            let raw = &base.bytes[start..end];
            let no = idx as u64 + 1;
            let (decoded, _) = engine::decode_record(raw, &enc_name, idx == 0);
            if default_eol.is_empty() {
                if decoded.ends_with("\r\n") {
                    default_eol = "\r\n".into();
                } else if decoded.ends_with('\n') {
                    default_eol = "\n".into();
                } else if decoded.ends_with('\r') {
                    default_eol = "\r".into();
                }
            }
            let clean = decoded.strip_suffix('\n').unwrap_or(&decoded);
            let clean = clean.strip_suffix('\r').unwrap_or(clean);
            if let Some(patched) = patch_map.get(&no) {
                records.push(ProjectedRecord {
                    no,
                    cells: (*patched).to_vec(),
                    raw_line: String::new(),
                });
            } else {
                records.push(ProjectedRecord {
                    no,
                    cells: engine::split_cells(clean, delim),
                    raw_line: clean.to_owned(),
                });
            }
        }
        let base_key = format!("{}:{}", req.path, base.bytes.len());
        projections.create(ProjectionBuildInput {
            base_key,
            delimiter: delim,
            encoding: enc_name,
            bom,
            default_eol,
            patch_revision: req.patch_revision,
            has_header: req.has_header,
            sort: req.sort,
            filters: req.filters,
            records,
            complete: true,
        })
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 分页读取 CSV/TSV 投影记录（补丁修订号不匹配时拒绝并返回 CSV_PROJECTION_STALE）。
#[tauri::command]
pub fn csv_project_page(
    projections: tauri::State<'_, CsvProjectionRegistry>,
    view_id: String,
    expected_patch_revision: u64,
    offset: usize,
    limit: usize,
) -> Result<CsvProjectionPage, ZiEditError> {
    projections.page(&view_id, expected_patch_revision, offset, limit)
}

/// 按完整投影顺序导出新 CSV/TSV 副本（拒绝覆盖原件别名或导出不完整投影；阻塞写盘移出 UI 线程）。
#[tauri::command]
pub async fn csv_export_view(
    app: tauri::AppHandle,
    view_id: String,
    expected_patch_revision: u64,
    output_path: String,
    source_path: Option<String>,
    include_header: bool,
    overwrite: Option<bool>,
) -> Result<u64, ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        let projections = app.state::<CsvProjectionRegistry>();
        projections.export(
            &view_id,
            expected_patch_revision,
            Path::new(&output_path),
            source_path.as_deref().map(Path::new),
            include_header,
            overwrite.unwrap_or(false),
        )
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}
