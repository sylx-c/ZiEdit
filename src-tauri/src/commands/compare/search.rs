use super::*;

/// 搜索选项即引擎 [`compare::SearchOpts`]（IPC 契约 `caseSensitive` / `wholeWord` / `regex` 不变）
pub type CmpSearchOpts = compare::SearchOpts;

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CmpSearchMatch {
    pub side: String,
    pub line: u64,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CmpSearchResult {
    pub matches: Vec<CmpSearchMatch>,
    pub truncated: bool,
}

/// 全量投影行（搜索用，与 compare_open 同一分流）：docx 族零拷贝借用注册表缓存行；
/// xlsx 族现投影（注册表命中时仅 join，投影缓存命中时 O(1)）。Arc 与借用都必须活到
/// 切片用完，故以枚举持有。
enum Projection {
    Docx(std::sync::Arc<docx::Document>),
    Xlsx(Arc<Vec<String>>),
}
impl Projection {
    fn lines(&self) -> &[String] {
        match self {
            Projection::Docx(doc) => &doc.lines,
            Projection::Xlsx(lines) => lines,
        }
    }
}

fn office_projection(
    registry: &OoxmlRegistry,
    path: &str,
    kind: OfficeKind,
    formula: bool,
    extended: bool,
) -> Result<Projection, ZiEditError> {
    match kind {
        OfficeKind::Docx => Ok(Projection::Docx(ooxml::load_docx(
            registry,
            path,
            if extended {
                KIND_DOCX_EXTENDED
            } else {
                KIND_DOCX_BASE
            },
        )?)),
        OfficeKind::Xlsx => {
            let loaded = ooxml::load_xlsx_keyed(registry, path)?;
            let key = compare::office::ProjectionKey::new(
                std::path::Path::new(path),
                loaded.len,
                loaded.modified,
                formula,
            );
            Ok(Projection::Xlsx(compare::office::project_xlsx_cached(
                &loaded.book,
                Some(key),
            )))
        }
    }
}

fn search_error(e: compare::SearchError) -> ZiEditError {
    match e {
        compare::SearchError::Io(e) => ZiEditError::ctx("Read failed", e),
        compare::SearchError::LineLimit => ZiEditError::Msg(e.to_string()),
    }
}

/// 在对比两侧按行查找（薄层：路径边界校验 + 组装行源，匹配与上限在引擎
/// [`compare::search_lines`]）。行源与 compare_open 严格同源：Office / 旧版文档投影
/// （遵守 `formula` / `extended` 口径）或按探测编码流式解码的文本行。空关键词返回空结果；
/// 超长关键词返回哨兵 `CMP_SEARCH_NEEDLE`；两侧合计命中达 [`compare::SEARCH_HIT_CAP`] 置
/// `truncated`；单行超过 [`compare::MAX_COMPARE_LINE_BYTES`] 返回 `CMP_SEARCH_LINE_LIMIT:1MiB`。
pub(crate) fn compare_search_impl(
    registry: &OoxmlRegistry,
    a: &str,
    b: &str,
    needle: &str,
    opts: &CmpSearchOpts,
    formula: bool,
    extended: bool,
) -> Result<CmpSearchResult, ZiEditError> {
    if let Some(early) = compare::search_needle_gate(needle).map_err(ZiEditError::Msg)? {
        return Ok(CmpSearchResult {
            matches: Vec::new(),
            truncated: early.truncated,
        });
    }
    crate::paths::reject_device_path(a)?;
    crate::paths::reject_device_path(b)?;
    let matcher = compare::LineMatcher::new(needle, opts).map_err(ZiEditError::Msg)?;
    let mut matches = Vec::new();
    let mut truncated = false;
    'sides: for (side, path) in [("a", a), ("b", b)] {
        let cap = compare::SEARCH_HIT_CAP - matches.len();
        let found = match compare::office::office_kind(std::path::Path::new(path)) {
            Some(kind) => {
                let projection = office_projection(registry, path, kind, formula, extended)?;
                let lines = projection
                    .lines()
                    .iter()
                    .enumerate()
                    .map(|(i, s)| Ok((i as u64 + 1, std::borrow::Cow::Borrowed(s.as_str()))));
                compare::search_lines(lines, &matcher, cap).map_err(search_error)?
            }
            None => {
                let enc = enc_name_of(path)?;
                reject_unsupported_encoding(&enc)?;
                let lines = compare::DecodedLines::new(std::path::Path::new(path), &enc)
                    .map_err(|e| search_error(compare::SearchError::Io(e)))?
                    .map(|r| r.map(|(no, s)| (no, std::borrow::Cow::Owned(s))));
                compare::search_lines(lines, &matcher, cap).map_err(search_error)?
            }
        };
        matches.extend(found.lines.into_iter().map(|line| CmpSearchMatch {
            side: side.into(),
            line,
        }));
        if found.truncated {
            truncated = true;
            break 'sides;
        }
    }
    Ok(CmpSearchResult { matches, truncated })
}

/// 在对比两侧按行查找。空关键词返回空结果；超长关键词返回哨兵。
#[tauri::command]
pub async fn compare_search(
    app: tauri::AppHandle,
    a: String,
    b: String,
    needle: String,
    opts: CmpSearchOpts,
    formula: Option<bool>,
    extended: Option<bool>,
) -> Result<CmpSearchResult, ZiEditError> {
    if let Some(early) = compare::search_needle_gate(&needle).map_err(ZiEditError::Msg)? {
        return Ok(CmpSearchResult {
            matches: Vec::new(),
            truncated: early.truncated,
        });
    }
    let formula = formula.unwrap_or(false);
    let extended = extended.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        let registry = app.state::<OoxmlRegistry>();
        compare_search_impl(&registry, &a, &b, &needle, &opts, formula, extended)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}
