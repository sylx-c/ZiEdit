//! OOXML IPC: bounded extraction caches, metadata invalidation and window-only replies.
use crate::{
    error::ZiEditError,
    ooxml::{self, docx, pdf, pptx, xlsx},
};
use serde::Serialize;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
use tauri::Manager;

/// 缓存内容变体：载荷一律持 `Arc<T>`——命中与强类型加载器（[`load_docx`] 等）
/// 直接克隆 Arc，命令层零拷贝、零变体再匹配。
enum Content {
    Docx(Arc<docx::Document>),
    Xlsx(Arc<xlsx::Workbook>),
    Pdf(Arc<docx::Document>),
    Pptx(Arc<pptx::Deck>),
}

/// 缓存变体与加载器所求变体失配时的哨兵错误：命令层不再做 `unreachable!()`
/// 兜底，失配一律显式报错（正常调度下不可达，出现即缓存实现有 bug）。
const OOXML_CACHE_MISMATCH: &str = "OOXML_CACHE_MISMATCH";

// 注册表内容变体（kind）：缓存分槽键与解析分流共用一份定义——
// 调用侧（commands/compare.rs 扩围取行走扩围变体）不得再写裸数字；
// 非 docx 变体只经强类型加载器取用，kind 值不再外泄。
pub(crate) const KIND_DOCX_BASE: u8 = 0;
const KIND_XLSX: u8 = 1;
const KIND_PDF: u8 = 2;
pub(crate) const KIND_DOCX_EXTENDED: u8 = 3;
const KIND_PPTX: u8 = 4;
struct Entry {
    len: u64,
    modified: Option<std::time::SystemTime>,
    /// 内容变体（见 [`KIND_DOCX_BASE`]/[`KIND_XLSX`]/[`KIND_PDF`]/[`KIND_DOCX_EXTENDED`]）：同路径
    /// 不同变体不得互相命中，否则扩围投影会读到基础缓存的正文。
    kind: u8,
    content: Arc<Content>,
}
#[derive(Default)]
/// 键为 (路径, 内容变体)：同一路径的基础 docx 与扩围 docx 投影各占一槽、互不驱逐——
/// 原先只按路径分槽，文档页签与扩围对比交替访问同一文件会互相覆盖、每次都整包重解析。
pub struct OoxmlRegistry(Mutex<HashMap<(String, u8), Entry>>);
/// 二次加锁的发布决策（纯逻辑可单测）：
/// 已有条目 meta（len/mtime）与本次**不同** → 注册表里是更新请求写回的新版本，
/// 晚到的旧解析结果不覆盖不淘汰，直接返回本次 Arc（下次访问因 meta 失配触发重解析）；
/// 仅无条目或 meta 相同才插入（同 meta 不同 kind 变体的解析竞争照旧覆盖，无害）。
fn publish_entry(
    entries: &mut HashMap<(String, u8), Entry>,
    path: &str,
    len: u64,
    modified: Option<std::time::SystemTime>,
    kind: u8,
    content: Arc<Content>,
) -> Arc<Content> {
    let key = (path.to_string(), kind);
    if let Some(entry) = entries.get(&key)
        && (entry.len != len || entry.modified != modified)
    {
        return content; // 晚到旧请求：不覆盖更新版本
    }
    if !entries.contains_key(&key)
        && entries.len() >= 4
        && let Some(victim) = entries.keys().next().cloned()
    {
        entries.remove(&victim);
    }
    entries.insert(
        key,
        Entry {
            len,
            modified,
            kind,
            content: content.clone(),
        },
    );
    content
}

/// [`load_xlsx_keyed`] 之前的通用带键形式：content 之外同时返回**加载入口那次 stat** 的 len/mtime。
/// 投影等二级缓存必须以此构造失效键——投影之后再 stat 一次，若文件恰被改写，
/// 键会指向新版本而 content 仍是旧解析结果，缓存命中即错版本。
struct Loaded {
    content: Arc<Content>,
    len: u64,
    modified: Option<std::time::SystemTime>,
}

/// 解析并缓存（sync 命令线程内经 spawn_blocking 调用，绝不占主线程）。
/// 锁只护 map 读写：缓存命中查询在锁内；未命中先解锁做完整 ZIP+XML 解析
/// （docx/xlsx/pdf::open 可达数百 ms，持锁会把并发 lines 查询挡在锁外），
/// 再二次加锁经 [`publish_entry`] 做失效校验 + 淘汰 + 插入；
/// len/mtime 失效语义与 4 份淘汰上限不变。
/// 仅本模块与强类型加载器取用：命令层一律走 `load_docx`/`load_pdf`/
/// `load_xlsx_keyed`/`load_pptx`，不再触碰变体枚举。
fn load(registry: &OoxmlRegistry, path: &str, kind: u8) -> Result<Arc<Content>, ZiEditError> {
    Ok(load_keyed(registry, path, kind)?.content)
}

/// 强类型加载器 [`load_docx`] 的加载口径：基础 docx 或扩围 docx（与 [`KIND_DOCX_BASE`]/
/// [`KIND_DOCX_EXTENDED`] 对应），两变体解析产物同为 `docx::Document`。
pub(crate) fn load_docx(
    registry: &OoxmlRegistry,
    path: &str,
    kind: u8,
) -> Result<Arc<docx::Document>, ZiEditError> {
    match &*load(registry, path, kind)? {
        Content::Docx(doc) => Ok(doc.clone()),
        _ => Err(ZiEditError::Msg(OOXML_CACHE_MISMATCH.into())),
    }
}

/// 强类型加载器：PDF 变体（解析产物与 docx 同为 `docx::Document`，但缓存槽互斥）。
pub(crate) fn load_pdf(
    registry: &OoxmlRegistry,
    path: &str,
) -> Result<Arc<docx::Document>, ZiEditError> {
    match &*load(registry, path, KIND_PDF)? {
        Content::Pdf(doc) => Ok(doc.clone()),
        _ => Err(ZiEditError::Msg(OOXML_CACHE_MISMATCH.into())),
    }
}

/// [`load_xlsx_keyed`] 的返回：强类型 workbook 之外保留**加载入口那次 stat** 的
/// len/mtime——投影等二级缓存必须以此构造失效键（与旧 `Loaded` 同语义）。
pub(crate) struct LoadedXlsx {
    pub book: Arc<xlsx::Workbook>,
    pub len: u64,
    pub modified: Option<std::time::SystemTime>,
}

/// 强类型加载器（带键形式）：xlsx workbook 之外同时返回加载时的 len/mtime。
pub(crate) fn load_xlsx_keyed(
    registry: &OoxmlRegistry,
    path: &str,
) -> Result<LoadedXlsx, ZiEditError> {
    let loaded = load_keyed(registry, path, KIND_XLSX)?;
    match &*loaded.content {
        Content::Xlsx(book) => Ok(LoadedXlsx {
            book: book.clone(),
            len: loaded.len,
            modified: loaded.modified,
        }),
        _ => Err(ZiEditError::Msg(OOXML_CACHE_MISMATCH.into())),
    }
}

/// 强类型加载器：PPTX 变体。直接返回载荷 Arc（与旧 `pptx_slides` 的
/// `Arc::new(deck.clone())` 整份深拷贝相比，命中路径零拷贝）。
pub(crate) fn load_pptx(
    registry: &OoxmlRegistry,
    path: &str,
) -> Result<Arc<pptx::Deck>, ZiEditError> {
    match &*load(registry, path, KIND_PPTX)? {
        Content::Pptx(deck) => Ok(deck.clone()),
        _ => Err(ZiEditError::Msg(OOXML_CACHE_MISMATCH.into())),
    }
}

fn load_keyed(registry: &OoxmlRegistry, path: &str, kind: u8) -> Result<Loaded, ZiEditError> {
    crate::paths::reject_device_path(path)?;
    let meta = std::fs::metadata(path)?;
    let modified = meta.modified().ok();
    {
        let entries = registry
            .0
            .lock()
            .map_err(|e| ZiEditError::Msg(e.to_string()))?;
        if let Some(entry) = entries.get(&(path.to_string(), kind))
            && entry.len == meta.len()
            && entry.modified == modified
            && entry.kind == kind
        {
            return Ok(Loaded {
                content: entry.content.clone(),
                len: meta.len(),
                modified,
            });
        }
    }
    let content = Arc::new(match kind {
        KIND_PDF => Content::Pdf(Arc::new(pdf::open(path).map_err(ZiEditError::Msg)?)),
        KIND_XLSX => Content::Xlsx(Arc::new(xlsx::open(path).map_err(ZiEditError::Msg)?)),
        // 扩围变体（页眉脚/脚注/批注/标题前缀）：与基础 docx 分槽缓存
        KIND_DOCX_EXTENDED => Content::Docx(Arc::new(
            docx::open_with_scope(path, true).map_err(ZiEditError::Msg)?,
        )),
        KIND_DOCX_BASE => Content::Docx(Arc::new(docx::open(path).map_err(ZiEditError::Msg)?)),
        KIND_PPTX => Content::Pptx(Arc::new(pptx::open(path).map_err(ZiEditError::Msg)?)),
        // 未定义变体按基础 docx（与既有 else 语义一致；新增变体须在此显式登记）
        _ => Content::Docx(Arc::new(docx::open(path).map_err(ZiEditError::Msg)?)),
    });
    let mut entries = registry
        .0
        .lock()
        .map_err(|e| ZiEditError::Msg(e.to_string()))?;
    // 失效校验：并发同路径同变体解析已插入等价条目时直接复用，避免无谓淘汰
    if let Some(entry) = entries.get(&(path.to_string(), kind))
        && entry.len == meta.len()
        && entry.modified == modified
        && entry.kind == kind
    {
        return Ok(Loaded {
            content: entry.content.clone(),
            len: meta.len(),
            modified,
        });
    }
    Ok(Loaded {
        content: publish_entry(&mut entries, path, meta.len(), modified, kind, content),
        len: meta.len(),
        modified,
    })
}
#[tauri::command]
pub async fn docx_open(
    app: tauri::AppHandle,
    path: String,
) -> Result<docx::OpenResult, ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        let registry = app.state::<OoxmlRegistry>();
        let doc = load_docx(&registry, &path, KIND_DOCX_BASE)?;
        Ok(doc.info())
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}
#[derive(Serialize)]
pub struct Line {
    no: usize,
    text: String,
}
#[derive(Serialize)]
pub struct LinesResult {
    lines: Vec<Line>,
    total: usize,
}
#[tauri::command]
pub async fn legacy_outline(
    _app: tauri::AppHandle,
    path: String,
) -> Result<docx::LegacyOutline, ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || legacy_outline_impl(&path))
        .await
        .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 薄层实现：设备路径在读盘前拒绝，转发旧版大纲提取
fn legacy_outline_impl(path: &str) -> Result<docx::LegacyOutline, ZiEditError> {
    crate::paths::reject_device_path(path)?;
    docx::legacy_outline_extract(path).map_err(ZiEditError::Msg)
}

#[tauri::command]
pub async fn docx_lines(
    app: tauri::AppHandle,
    path: String,
    from: u64,
    to: u64,
) -> Result<LinesResult, ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        let registry = app.state::<OoxmlRegistry>();
        document_lines(&registry, &path, from, to, 0)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}
#[tauri::command]
pub async fn pdf_open(
    app: tauri::AppHandle,
    path: String,
) -> Result<docx::OpenResult, ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        let registry = app.state::<OoxmlRegistry>();
        let doc = load_pdf(&registry, &path)?;
        Ok(doc.info())
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

#[tauri::command]
pub async fn pdf_lines(
    app: tauri::AppHandle,
    path: String,
    from: u64,
    to: u64,
) -> Result<LinesResult, ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        let registry = app.state::<OoxmlRegistry>();
        document_lines(&registry, &path, from, to, 2)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}
fn document_lines(
    registry: &OoxmlRegistry,
    path: &str,
    from: u64,
    to: u64,
    kind: u8,
) -> Result<LinesResult, ZiEditError> {
    let range = ooxml::window(from, to).map_err(ZiEditError::Msg)?;
    // kind 传 PDF 走 PDF 槽，其余（基础/扩围 docx）走 docx 槽——两变体解析产物同型
    let doc: Arc<docx::Document> = if kind == KIND_PDF {
        load_pdf(registry, path)?
    } else {
        load_docx(registry, path, kind)?
    };
    let mut lines = Vec::new();
    let mut bytes = 0;
    for i in range.take_while(|i| *i < doc.lines.len()) {
        let text = &doc.lines[i];
        if text.len() > ooxml::WINDOW_BYTES {
            return Err(ZiEditError::Msg("OOXML_LINE_LIMIT:4MiB".into()));
        }
        if bytes + text.len() > ooxml::WINDOW_BYTES {
            break;
        }
        bytes += text.len();
        lines.push(Line {
            no: i + 1,
            text: text.clone(),
        });
    }
    Ok(LinesResult {
        lines,
        total: doc.lines.len(),
    })
}
#[tauri::command]
pub async fn xlsx_open(
    app: tauri::AppHandle,
    path: String,
) -> Result<xlsx::OpenResult, ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        let registry = app.state::<OoxmlRegistry>();
        let book = load_xlsx_keyed(&registry, &path)?.book;
        Ok(book.info())
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

#[tauri::command]
pub async fn xlsx_records(
    app: tauri::AppHandle,
    path: String,
    sheet: usize,
    from: u64,
    to: u64,
    // 公式显示开关：true = 有公式的格显示 "=公式"（Excel 编辑栏口径）。
    // 可选参数向后兼容——既有调用不传即显示值。
    formulas: Option<bool>,
) -> Result<xlsx::RecordsResult, ZiEditError> {
    let formulas = formulas.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        let registry = app.state::<OoxmlRegistry>();
        xlsx_records_impl(&registry, &path, sheet, from, to, formulas)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

fn xlsx_records_impl(
    registry: &OoxmlRegistry,
    path: &str,
    sheet: usize,
    from: u64,
    to: u64,
    formulas: bool,
) -> Result<xlsx::RecordsResult, ZiEditError> {
    let book = load_xlsx_keyed(registry, path)?.book;
    let target = book
        .sheets
        .get(sheet)
        .ok_or_else(|| ZiEditError::Msg("XLSX_SHEET_NOT_FOUND:zero-based".into()))?;
    let rows = &target.records;
    let mut records = xlsx::window_records(target, from, to, formulas).map_err(ZiEditError::Msg)?;
    // 窗口字节护栏（与 document_lines 同口径：4MiB/窗，超限截断窗口如实告知条数）
    let mut bytes = 0;
    let mut cut = records.len();
    for (i, r) in records.iter().enumerate() {
        let size: usize = r.cells.iter().map(String::len).sum();
        if size > ooxml::WINDOW_BYTES {
            return Err(ZiEditError::Msg("XLSX_RECORD_LIMIT:4MiB".into()));
        }
        if bytes + size > ooxml::WINDOW_BYTES {
            cut = i;
            break;
        }
        bytes += size;
    }
    records.truncate(cut);
    Ok(xlsx::RecordsResult {
        total: rows.len(),
        records,
    })
}
#[tauri::command]
pub async fn pptx_slides(
    app: tauri::AppHandle,
    path: String,
) -> Result<std::sync::Arc<pptx::Deck>, ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::paths::reject_device_path(&path)?;
        let registry = app.state::<OoxmlRegistry>();
        load_pptx(&registry, &path)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

#[tauri::command]
pub async fn pptx_media(
    _app: tauri::AppHandle,
    path: String,
    entry: String,
) -> Result<String, ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::paths::reject_device_path(&path)?;
        let media = pptx::media(&path, &entry).map_err(ZiEditError::Msg)?;
        Ok(crate::commands::misc::base64_encode(&media.bytes))
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

#[tauri::command]
pub fn ooxml_close(
    registry: tauri::State<'_, OoxmlRegistry>,
    path: String,
) -> Result<(), ZiEditError> {
    registry
        .0
        .lock()
        .map_err(|e| ZiEditError::Msg(e.to_string()))?
        // 该路径的全部内容变体（基础 / 扩围 docx 等）一并释放
        .retain(|(entry_path, _), _| entry_path != &path);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 变体失配：加载器不做不可达兜底，显式报 OOXML_CACHE_MISMATCH 哨兵
    /// （正常调度不可达，出现即缓存实现有 bug——强类型化后由错误面暴露而非 panic）。
    #[test]
    fn loader_reports_cache_mismatch_on_variant_conflict() {
        // 真实临时文件让 load_keyed 走缓存命中路径，否则入口 stat 就先报 IO 错
        let dir =
            std::env::temp_dir().join(format!("ziedit-cache-mismatch-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("t.docx");
        std::fs::write(&file, b"stub").unwrap();
        let path = file.to_string_lossy().to_string();
        let meta = std::fs::metadata(&file).unwrap();
        let registry = OoxmlRegistry::default();
        // 模拟跨槽错写：基础 docx 槽里放的是 xlsx 变体载荷（meta 与 stat 完全一致才命中）
        registry.0.lock().unwrap().insert(
            (path.clone(), KIND_DOCX_BASE),
            Entry {
                len: meta.len(),
                modified: meta.modified().ok(),
                kind: KIND_DOCX_BASE,
                content: Arc::new(Content::Xlsx(Arc::new(xlsx::Workbook {
                    sheets: Vec::new(),
                    is_1904: false,
                }))),
            },
        );
        let err = match load_docx(&registry, &path, KIND_DOCX_BASE) {
            Err(e) => e,
            Ok(_) => panic!("变体失配应报错而不是拿到载荷"),
        };
        assert!(matches!(err, ZiEditError::Msg(m) if m.contains("OOXML_CACHE_MISMATCH")));
        std::fs::remove_dir_all(dir).unwrap();
    }

    fn doc_content(tag: &str) -> Arc<Content> {
        Arc::new(Content::Docx(Arc::new(docx::Document {
            lines: vec![tag.into()],
            total_chars: tag.len(),
            revisions: false,
            revision_records: Vec::new(),
        })))
    }

    /// 晚到的旧版本解析结果不得覆盖注册表内更新版本，也不触发淘汰
    #[test]
    fn late_old_request_does_not_overwrite_newer_entry() {
        let mut entries = HashMap::new();
        // 旧请求先启动（v1 meta），新请求已完成并写回 v2 条目
        let (v1_len, v1_mtime) = (100u64, Some(std::time::SystemTime::UNIX_EPOCH));
        let (v2_len, v2_mtime) = (
            200u64,
            Some(std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(9_000)),
        );
        let v2 = doc_content("newer");
        entries.insert(
            ("a.docx".into(), 0),
            Entry {
                len: v2_len,
                modified: v2_mtime,
                kind: 0,
                content: v2.clone(),
            },
        );
        // 晚到的 v1 结果发布：不覆盖（注册表仍是 v2）、返回本次 Arc
        let v1 = doc_content("older");
        let returned = publish_entry(&mut entries, "a.docx", v1_len, v1_mtime, 0, v1.clone());
        assert!(std::sync::Arc::ptr_eq(&returned, &v1), "返回本次解析结果");
        let entry = entries.get(&("a.docx".to_string(), 0)).unwrap();
        assert_eq!(entry.len, v2_len, "注册表内更新版本不被覆盖");
        assert!(std::sync::Arc::ptr_eq(&entry.content, &v2));

        // meta 相同（重解析竞争）：照旧插入覆盖
        let again = doc_content("same-meta");
        publish_entry(&mut entries, "a.docx", v2_len, v2_mtime, 0, again.clone());
        assert!(std::sync::Arc::ptr_eq(
            &entries.get(&("a.docx".to_string(), 0)).unwrap().content,
            &again
        ));

        // 无条目：正常插入；容量 4 淘汰照旧
        let cap_fill = |entries: &mut HashMap<(String, u8), Entry>, n: usize| {
            for i in 0..n {
                entries.insert(
                    (format!("f{i}.docx"), 0),
                    Entry {
                        len: i as u64,
                        modified: None,
                        kind: 0,
                        content: doc_content(&format!("f{i}")),
                    },
                );
            }
        };
        let mut fresh = HashMap::new();
        cap_fill(&mut fresh, 4);
        let inserted = doc_content("newpath");
        let ret = publish_entry(&mut fresh, "new.docx", 1, None, 0, inserted.clone());
        assert!(std::sync::Arc::ptr_eq(&ret, &inserted));
        assert!(fresh.contains_key(&("new.docx".to_string(), 0)));
        assert_eq!(fresh.len(), 4, "满容量插入淘汰一个旧条目");
    }

    /// legacy_outline 门禁：设备路径在读盘前拒绝；非旧版扩展名哨兵不变
    #[test]
    fn legacy_outline_gate_rejects_device_paths() {
        // 设备命名空间前缀各平台一律拒绝
        assert_eq!(
            legacy_outline_impl(r"\\.\NUL").unwrap_err().to_string(),
            "Device paths are not allowed"
        );
        // 裸设备名只在 Windows 上是设备（类 Unix 上 nul.doc 是普通文件名）：只在 Windows 上断言
        #[cfg(windows)]
        for path in ["NUL", "nul.doc"] {
            assert_eq!(
                legacy_outline_impl(path).unwrap_err().to_string(),
                "Device paths are not allowed",
                "{path}"
            );
        }
        assert_eq!(
            legacy_outline_impl("notes.docx").unwrap_err().to_string(),
            docx::LEGACY_OUTLINE_UNSUPPORTED
        );
        assert_eq!(
            legacy_outline_impl("plain.txt").unwrap_err().to_string(),
            docx::LEGACY_OUTLINE_UNSUPPORTED
        );
    }
}
