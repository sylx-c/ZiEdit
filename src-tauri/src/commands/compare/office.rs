use super::*;

// ---- Office 投影对比（docx/xlsx）----

fn office_tag(kind: Option<OfficeKind>) -> Option<&'static str> {
    match kind {
        Some(OfficeKind::Docx) => Some("docx"),
        Some(OfficeKind::Xlsx) => Some("xlsx"),
        None => None,
    }
}

/// Office 投影侧快照：行哈希 + 元信息（encoding/bom/eol 对投影无意义 → 占位值）
struct OfficeSide {
    hashes: Vec<compare::LineHash>,
    lines: u64,
    revisions: bool,
}

fn office_side(
    registry: &OoxmlRegistry,
    path: &str,
    kind: OfficeKind,
    formula: bool,
    extended: bool,
) -> Result<OfficeSide, ZiEditError> {
    match kind {
        OfficeKind::Docx => {
            // 扩围变体走注册表扩围槽（常量口径与 office_window 一致——裸数字已收口 KIND_*）
            let doc = ooxml::load_docx(
                registry,
                path,
                if extended {
                    KIND_DOCX_EXTENDED
                } else {
                    KIND_DOCX_BASE
                },
            )?;
            Ok(OfficeSide {
                hashes: compare::office::hash_doc_lines(&doc.lines),
                lines: doc.lines.len() as u64,
                revisions: doc.revisions,
            })
        }
        OfficeKind::Xlsx => {
            let loaded = ooxml::load_xlsx_keyed(registry, path)?;
            // 投影缓存键用加载时的 len/mtime：键与 workbook 同版本，不会错位
            let key = compare::office::ProjectionKey::new(
                std::path::Path::new(path),
                loaded.len,
                loaded.modified,
                formula,
            );
            let projection = compare::office::project_xlsx_cached(&loaded.book, Some(key));
            let lines = projection.len() as u64;
            Ok(OfficeSide {
                hashes: compare::office::hash_doc_lines(&projection),
                lines,
                revisions: false,
            })
        }
    }
}

/// Office 投影路径主流程（任一侧 docx/xlsx 时进入；混合 office↔text 亦支持——
/// 提取文本对原始文本的对比同样成立）。
// 内部聚合函数：两侧路径+类别+口径开关，7 参数上限豁免（IPC 命令形态，无合理聚组对象）
#[allow(clippy::too_many_arguments)]
pub(super) fn compare_open_office(
    registry: &OoxmlRegistry,
    a: &str,
    b: &str,
    kind_a: Option<OfficeKind>,
    kind_b: Option<OfficeKind>,
    input_state: compare::InputState,
    formula: bool,
    extended: bool,
) -> Result<CompareResult, ZiEditError> {
    // 非投影侧仍按既有二进制判决拒绝；投影侧跳过（容器是 ZIP，binary 判据不适用）
    if (kind_a.is_none() && compare::input_binary(std::path::Path::new(a))?)
        || (kind_b.is_none() && compare::input_binary(std::path::Path::new(b))?)
    {
        return Ok(CompareResult {
            binary: true,
            input_state,
            blocks: Vec::new(),
            meta_a: meta_of(a, "-", 0)?,
            meta_b: meta_of(b, "-", 0)?,
            enc_marks_a: Vec::new(),
            enc_marks_b: Vec::new(),
            degraded: false,
            office_a: office_tag(kind_a),
            office_b: office_tag(kind_b),
            revisions: false,
            pdf_unsupported: false,
        });
    }
    // 统一侧快照：Office 走投影（enc "-"，docx 带修订标志），文本走既有探测+行哈希。
    // 公式模式：xlsx 侧投影公式原文而非显示值（对比口径切换，行结构不变）。
    let side_of = |registry: &OoxmlRegistry,
                   path: &str,
                   kind: Option<OfficeKind>|
     -> Result<(Vec<compare::LineHash>, u64, String, bool), ZiEditError> {
        match kind {
            Some(k) => {
                let side = office_side(registry, path, k, formula, extended)?;
                Ok((side.hashes, side.lines, "-".into(), side.revisions))
            }
            None => {
                let enc = enc_name_of(path)?;
                reject_unsupported_encoding(&enc)?;
                let (hashes, total) =
                    compare::hash_lines(&PathBuf::from(path), &enc, compare::LINE_LIMIT)
                        .map_err(|e| ZiEditError::ctx("Read failed", e))?;
                Ok((hashes, total, enc, false))
            }
        }
    };
    let (ha, ta, enc_a, rev_a) = side_of(registry, a, kind_a)?;
    let (hb, tb, enc_b, rev_b) = side_of(registry, b, kind_b)?;
    // 对齐到投影口径：byte := text。diff_hashes 按 (byte, text) 双字段判等——
    // 双哈希设计服务「同文异码」检测（文本对里 byte 含原始字节含换行）；投影无
    // 字节层，混合对的文本侧若保留原 byte，等内容行也会被判全替换。office 路径
    // 统一按解码文本相等对齐；编码/EOL 徽标本就不产出（enc_marks 恒空，语义一致）。
    let mut ha = ha;
    let mut hb = hb;
    for side in [&mut ha, &mut hb] {
        for h in side.iter_mut() {
            h.byte = h.text;
        }
    }
    // 行数上限：显式哨兵（投影侧由提取上限有界；混合对的文本侧超 500 万行同样
    // 如实报错——降级路径读原始容器字节对投影无意义，截断半截 diff 更不可取）
    if ha.len() as u64 > compare::LINE_LIMIT
        || ta > compare::LINE_LIMIT
        || hb.len() as u64 > compare::LINE_LIMIT
        || tb > compare::LINE_LIMIT
    {
        return Err(ZiEditError::Msg(format!(
            "OFFICE_PROJECTION_LIMIT:{}",
            compare::LINE_LIMIT
        )));
    }
    // 行级 diff：DIFF_DEADLINE（3s）兜底超时合法非最小解；采样降级不适用——
    // 其降级路径 hash_windows 读原始容器字节，对投影是噪声（见 compare::office 注释）。
    let blocks = compare::diff_hashes(&ha, &hb);
    let meta_side = |path: &str,
                     kind: Option<OfficeKind>,
                     enc: &str,
                     lines: u64|
     -> Result<FileMeta, ZiEditError> {
        match kind {
            Some(_) => {
                let len = std::fs::metadata(path).map(|m| m.len())?;
                Ok(FileMeta {
                    path: path.into(),
                    encoding: "-".into(),
                    bom: "",
                    eol: "-",
                    lines,
                    len,
                })
            }
            None => Ok(meta_of(path, enc, lines)?),
        }
    };
    Ok(CompareResult {
        binary: false,
        input_state,
        blocks,
        meta_a: meta_side(a, kind_a, &enc_a, ha.len() as u64)?,
        meta_b: meta_side(b, kind_b, &enc_b, hb.len() as u64)?,
        // 投影行 byte==text，无「文本同/字节异」可言；混合对的 office 侧同样不参与
        enc_marks_a: Vec::new(),
        enc_marks_b: Vec::new(),
        degraded: false,
        office_a: office_tag(kind_a),
        office_b: office_tag(kind_b),
        revisions: rev_a || rev_b,
        pdf_unsupported: false,
    })
}

/// Office 投影行窗口（1 基含端点）：ooxml::window 校验 + ≤5000 行钳制。
/// docx 零拷贝借用注册表缓存行；xlsx 现投影（注册表命中时仅 join 成本）。
/// 返回 (窗口行文本, 投影总行数)。
pub(super) fn office_window(
    registry: &OoxmlRegistry,
    path: &str,
    kind: OfficeKind,
    from: u64,
    to: u64,
    formula: bool,
    extended: bool,
) -> Result<(Vec<String>, u64), ZiEditError> {
    // 空侧合法：对齐块的 insert/delete 一侧坐标为 0（该侧无行），必须当空窗口而不是
    // 非法窗口——若直接 OOXML_WINDOW 报错，Office 对的变更块详情会显示「详情加载失败」。
    // 与文本侧 read_lines_raw（from 钳到 1、want=0 → 空）同口径；总行数照常回报。
    let range = if from == 0 || to < from {
        0..0
    } else {
        crate::ooxml::window(from, to).map_err(ZiEditError::Msg)?
    };
    // Arc 与 owned 都要活到切片用完（borrow checker：不能在 match 臂内释放）
    let doc: std::sync::Arc<docx::Document>;
    let owned: Arc<Vec<String>>;
    let slice: &[String] = match kind {
        // 扩围变体走注册表扩围槽（与 compare_open 同口径）：不能恒走基础
        // 投影，否则扩围块坐标与取行内容错位
        OfficeKind::Docx => {
            doc = ooxml::load_docx(
                registry,
                path,
                if extended {
                    KIND_DOCX_EXTENDED
                } else {
                    KIND_DOCX_BASE
                },
            )?;
            &doc.lines
        }
        OfficeKind::Xlsx => {
            let loaded = ooxml::load_xlsx_keyed(registry, path)?;
            // 缓存投影：窗口取行不再每次全量 join；键来自加载 workbook 的同一次
            // stat（len/mtime+模式），键与 workbook 同版本（file 变化 → 两侧同时 miss 重解析）。
            let key = compare::office::ProjectionKey::new(
                std::path::Path::new(path),
                loaded.len,
                loaded.modified,
                formula,
            );
            owned = compare::office::project_xlsx_cached(&loaded.book, Some(key));
            &owned
        }
    };
    let total = slice.len() as u64;
    let out = range
        .take_while(|i| *i < slice.len())
        .map(|i| slice[i].clone())
        .collect();
    Ok((out, total))
}

/// 对比视图相等块取行：按 compare_open 同一分流取投影行窗口。
/// 有界：ooxml::window（1 基、≤5000 行）+ WINDOW_BYTES 行/窗护栏（与 document_lines 同口径）。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficeLine {
    pub no: u64,
    pub text: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficeLinesResult {
    pub lines: Vec<OfficeLine>,
    pub total: u64,
}
#[tauri::command]
pub async fn office_lines(
    app: tauri::AppHandle,
    path: String,
    from: u64,
    to: u64,
    // xlsx 公式模式（与 compare_open 同口径；缺省=显示值）
    formula: Option<bool>,
    // docx 扩围（与 compare_open 同口径；缺省=基础投影）
    extended: Option<bool>,
) -> Result<OfficeLinesResult, ZiEditError> {
    crate::paths::reject_device_path(&path)?;
    let formula = formula.unwrap_or(false);
    let extended = extended.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        let registry = app.state::<OoxmlRegistry>();
        let kind = compare::office::office_kind(&PathBuf::from(&path))
            .ok_or_else(|| ZiEditError::Msg("OFFICE_LINES:unsupported-kind".into()))?;
        let (texts, total) = office_window(&registry, &path, kind, from, to, formula, extended)?;
        let mut lines = Vec::with_capacity(texts.len());
        let mut bytes = 0usize;
        for (i, text) in texts.into_iter().enumerate() {
            if text.len() > crate::ooxml::WINDOW_BYTES {
                return Err(ZiEditError::Msg("OOXML_LINE_LIMIT:4MiB".into()));
            }
            if bytes + text.len() > crate::ooxml::WINDOW_BYTES {
                break;
            }
            bytes += text.len();
            lines.push(OfficeLine {
                no: from + i as u64,
                text,
            });
        }
        Ok(OfficeLinesResult { lines, total })
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

// ---- 结构化差异清单（xlsx_diff）与修订报告（docx_revision_report）----

/// 结构化差异结果：差异清单（Sheet2!C5: 100→200 形态）+ 按 sheet 分组计数
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct XlsxDiffResult {
    pub diffs: Vec<compare::xdiff::CellDiff>,
    /// (sheet 名, 条数)，按首次出现序
    pub groups: Vec<(String, usize)>,
}

/// xlsx 结构化差异：同名 sheet 配对（增删单独报告）→ 行对齐（默认行号；键列
/// 模式 Myers）→ 逐坐标比单元格。总量上限哨兵（XLSX_DIFF_LIMIT:20000）。
#[tauri::command]
pub async fn xlsx_diff(
    app: tauri::AppHandle,
    a: String,
    b: String,
    opts: compare::xdiff::XlsxDiffOpts,
) -> Result<XlsxDiffResult, ZiEditError> {
    crate::paths::reject_device_path(&a)?;
    crate::paths::reject_device_path(&b)?;
    tauri::async_runtime::spawn_blocking(move || {
        let registry = app.state::<OoxmlRegistry>();
        let ba = ooxml::load_xlsx_keyed(&registry, &a)?.book;
        let bb = ooxml::load_xlsx_keyed(&registry, &b)?.book;
        let diffs = compare::xdiff::xlsx_diff(&ba, &bb, &opts).map_err(ZiEditError::Msg)?;
        let mut groups: Vec<(String, usize)> = Vec::new();
        for d in &diffs {
            match groups.last_mut() {
                Some((name, n)) if name == &d.sheet => *n += 1,
                _ => groups.push((d.sheet.clone(), 1)),
            }
        }
        Ok(XlsxDiffResult { diffs, groups })
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// docx 修订报告：w:ins/w:del 明细（作者/时间/文本）直接读成
/// 差异清单——「按修订对比」模式的数据源。
#[tauri::command]
pub async fn docx_revision_report(
    app: tauri::AppHandle,
    path: String,
) -> Result<docx::RevisionReport, ZiEditError> {
    crate::paths::reject_device_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || {
        let registry = app.state::<OoxmlRegistry>();
        let doc = ooxml::load_docx(&registry, &path, KIND_DOCX_BASE)?;
        Ok(docx::RevisionReport {
            total: doc.revision_records.len(),
            truncated: false,
            records: doc.revision_records.clone(),
        })
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}
