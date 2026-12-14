//! commands/compare —— 深度对比命令薄层（架构编码约定：只做参数校验与转发）

use serde::Serialize;

use crate::commands::ooxml::{self, KIND_DOCX_BASE, KIND_DOCX_EXTENDED, OoxmlRegistry};
use crate::compare::{self, detect, office::OfficeKind};
use crate::encoding;
use crate::error::ZiEditError;
use crate::ooxml::docx;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::Manager;

/// 文件对比元信息
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileMeta {
    pub path: String,
    pub encoding: String,
    pub bom: &'static str,
    /// 行尾类型：LF/CRLF/CR/MIX/-
    pub eol: &'static str,
    pub lines: u64,
    pub len: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompareResult {
    pub binary: bool,
    pub input_state: compare::InputState,
    pub blocks: Vec<compare::Block>,
    pub meta_a: FileMeta,
    pub meta_b: FileMeta,
    /// 行哈希 diff 的行级"文本同/字节异"标记（块内 1 基行号 → encoding/eol）
    pub enc_marks_a: Vec<(u64, u8)>,
    pub enc_marks_b: Vec<(u64, u8)>,
    /// 降级为锚点块级对比
    pub degraded: bool,
    /// Office 投影侧标记（"docx"|"xlsx"；null=原始文本路径）。
    /// 投影侧的 encoding/bom/eol 无意义，前端隐藏徽标改示投影说明。
    pub office_a: Option<&'static str>,
    pub office_b: Option<&'static str>,
    /// 任一 docx 侧含修订标记（对比口径=接受修订后终态，头部如实告知）
    pub revisions: bool,
    /// PDF 侧：PDF 对比暂不支持——文本层常为空，空对空
    /// 会误报 0 差异；诚实提示改用导出的文本/PDF 查看源文件，不出噪声 diff。
    pub pdf_unsupported: bool,
}

fn meta_of(path: &str, enc: &str, lines: u64) -> std::io::Result<FileMeta> {
    let p = PathBuf::from(path);
    let len = std::fs::metadata(&p)?.len();
    Ok(FileMeta {
        path: path.into(),
        encoding: enc.into(),
        bom: compare::bom_of(&p),
        eol: compare::eol_of(&p),
        lines,
        len,
    })
}
fn enc_name_of(path: &str) -> Result<String, ZiEditError> {
    let p = PathBuf::from(path);
    // 探测走 (path,len,mtime) 进程内缓存：compare_open/compare_detail
    // 每次调用各探测两侧文件，不再每次调用重读头尾采样 ×2
    let info = encoding::detect_cached(&p)
        .map_err(|e| ZiEditError::ctx("Encoding detection failed", e))?;
    Ok(info.name)
}

/// 对比文本路径不支持 UTF-32：行界按 encoding_rs 身份判定（[`compare::line_codec_of`]），
/// UTF-32 没有 encoding_rs 身份会落进字节路径按 `0x0A` 字节切行——第二行起错位乱码、
/// 搜索不命中。显式拒绝（哨兵复用前端既有映射，展示为「不支持的编码」），不产出噪声对比。
fn reject_unsupported_encoding(enc: &str) -> Result<(), ZiEditError> {
    if enc.eq_ignore_ascii_case(encoding::UTF32LE) || enc.eq_ignore_ascii_case(encoding::UTF32BE) {
        return Err(ZiEditError::Msg(format!("Unsupported encoding: {enc}")));
    }
    Ok(())
}

/// 打开对比：流式行哈希 diff（超限降级为锚点块级）。
/// Office 投影分流：任一侧 docx/xlsx → 提取投影行序列再 diff，
/// 不再对原始 ZIP 字节做行哈希（deflate 噪声，同内容重存也全文标红）。
#[tauri::command]
pub async fn compare_open(
    app: tauri::AppHandle,
    a: String,
    b: String,
    // xlsx 投影公式模式：Some(true) 投影公式原文；缺省=显示值。
    // 可选参数向后兼容——既有调用不传即维持值投影。
    formula: Option<bool>,
    // docx 扩围模式：Some(true) 投影附加页眉脚/脚注/批注段与标题前缀。
    extended: Option<bool>,
) -> Result<CompareResult, ZiEditError> {
    crate::paths::reject_device_path(&a)?;
    crate::paths::reject_device_path(&b)?;
    let formula = formula.unwrap_or(false);
    let extended = extended.unwrap_or(false);
    // 行哈希 diff / 编码探测 / 元信息读取均为阻塞 IO+CPU，移阻塞线程不冻结异步运行时（照 misc.rs 范例）。
    tauri::async_runtime::spawn_blocking(move || {
        let pa = PathBuf::from(&a);
        let pb = PathBuf::from(&b);
        let input_state = compare::input_state(&pa, &pb)?;
        let kind_a = compare::office::office_kind(&pa);
        let kind_b = compare::office::office_kind(&pb);
        if kind_a.is_some() || kind_b.is_some() {
            let registry = app.state::<OoxmlRegistry>();
            return compare_open_office(
                &registry,
                &a,
                &b,
                kind_a,
                kind_b,
                input_state,
                formula,
                extended,
            );
        }
        compare_open_text(&a, &b, input_state)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 行宽度取行游标：只物化被请求的行段（非相等块覆盖的行，预算内），整文件的解码行不驻留内存。
/// [`compare::read_lines_raw`] 单次至多 [`compare::DETAIL_WINDOW`] 行；请求的行不在已取窗口内时
/// 从该行起重取一窗。累计取行字节达 [`compare::DETAIL_BYTE_BUDGET`] 即停止：后续行返回 None
/// （宽度按空行计），该侧峰值有界。取行失败（I/O / 单行超限）后置失败位：余下行按缺失处理
/// （宽度按空行计），记一次告警——行宽度只是显示辅助，不为此让已成功的对比失败。
struct WidthLines<'a> {
    path: &'a std::path::Path,
    enc: &'a str,
    window: Vec<String>,
    /// `window[0]` 的行号（1 基）
    start: u64,
    /// 已物化行的累计原始字节（两侧各自独立，峰值有界）
    bytes: usize,
    failed: bool,
}

impl<'a> WidthLines<'a> {
    fn new(path: &'a std::path::Path, enc: &'a str) -> Self {
        Self {
            path,
            enc,
            window: Vec::new(),
            start: 1,
            bytes: 0,
            failed: false,
        }
    }

    fn line(&mut self, n: u64) -> Option<String> {
        if self.failed || n < 1 {
            return None;
        }
        if n < self.start || n - self.start >= self.window.len() as u64 {
            if self.bytes >= compare::DETAIL_BYTE_BUDGET {
                self.failed = true;
                self.window.clear();
                log::warn!("[ZiEdit] 对比行宽度取行超出字节预算，余下变更块不带宽度");
                return None;
            }
            // 行宽度的文本按探测编码解码（不能对原始字节 from_utf8_lossy：非 UTF-8 文本的宽度会按
            // 乱码计量）；原始行由同一行界判决产出，窗口号与块坐标一致
            match compare::read_lines_raw(self.path, n, n + compare::DETAIL_WINDOW - 1, self.enc) {
                Ok(raw) => {
                    // 预算内截取窗口：read_lines_raw 自身有窗口预算，这里再按本侧累计
                    // 字节钳制，A/B 两侧的取行与解码峰值都有界
                    let mut take = raw.len();
                    let mut acc = self.bytes;
                    for (i, b) in raw.iter().enumerate() {
                        acc += b.len();
                        if acc > compare::DETAIL_BYTE_BUDGET {
                            take = i;
                            break;
                        }
                    }
                    self.bytes += raw[..take].iter().map(|b| b.len()).sum::<usize>();
                    self.window = raw[..take]
                        .iter()
                        .map(|b| encoding::decode(b, self.enc).0)
                        .collect();
                    self.start = n;
                }
                Err(e) => {
                    self.failed = true;
                    self.window.clear();
                    log::warn!("[ZiEdit] 对比行宽度取行失败，余下变更块不带宽度：{e}");
                    return None;
                }
            }
        }
        self.window.get((n - self.start) as usize).cloned()
    }
}

/// 纯文本对打开（薄层实现，命令在 Office 分流之后转发）：行界经 compare 引擎的编码感知
/// 判定，`meta.lines`、块坐标与 compare_detail / compare_search 同源同号。
pub(crate) fn compare_open_text(
    a: &str,
    b: &str,
    input_state: compare::InputState,
) -> Result<CompareResult, ZiEditError> {
    let (a, b) = (a.to_string(), b.to_string());
    let pa = PathBuf::from(&a);
    let pb = PathBuf::from(&b);
    // PDF：对比暂不支持——文本层常为空，空对空会误报 0
    // 差异；诚实提示，不按原始字节出噪声 diff。
    let pdf_side = |p: &std::path::Path| crate::kind_detect::detect_fast(p).language == Some("Pdf");
    if pdf_side(&pa) || pdf_side(&pb) {
        return Ok(CompareResult {
            binary: false,
            input_state,
            blocks: Vec::new(),
            meta_a: meta_of(&a, "-", 0)?,
            meta_b: meta_of(&b, "-", 0)?,
            enc_marks_a: Vec::new(),
            enc_marks_b: Vec::new(),
            degraded: false,
            office_a: None,
            office_b: None,
            revisions: false,
            pdf_unsupported: true,
        });
    }
    let binary = compare::inputs_binary(&pa, &pb)?;
    if binary {
        return Ok(CompareResult {
            binary,
            input_state,
            blocks: Vec::new(),
            meta_a: meta_of(&a, "-", 0)?,
            meta_b: meta_of(&b, "-", 0)?,
            enc_marks_a: Vec::new(),
            enc_marks_b: Vec::new(),
            degraded: false,
            office_a: None,
            office_b: None,
            revisions: false,
            pdf_unsupported: false,
        });
    }
    let enc_a = enc_name_of(&a)?;
    let enc_b = enc_name_of(&b)?;
    reject_unsupported_encoding(&enc_a)?;
    reject_unsupported_encoding(&enc_b)?;

    let (ha, ta) = compare::hash_lines(&pa, &enc_a, compare::LINE_LIMIT)
        .map_err(|e| ZiEditError::ctx("Read failed", e))?;
    let (hb, tb) = compare::hash_lines(&pb, &enc_b, compare::LINE_LIMIT)
        .map_err(|e| ZiEditError::ctx("Read failed", e))?;

    let degraded = ta > compare::LINE_LIMIT
        || tb > compare::LINE_LIMIT
        // 采样预检：大输入且采样命中率 <15%（整体改写型）直接走既有
        // hash_windows 有界降级，避免 Myers O(N·M) 级代价；判据见 should_degrade
        || compare::should_degrade(&ha, &hb);
    let (blocks, marks_a, marks_b) = if degraded {
        // 降级：按 4KB 窗口哈希重跑（块级）
        let (wa, la) =
            compare::hash_windows(&pa, &enc_a).map_err(|e| ZiEditError::ctx("Read failed", e))?;
        let (wb, lb) =
            compare::hash_windows(&pb, &enc_b).map_err(|e| ZiEditError::ctx("Read failed", e))?;
        // 块号→行号映射：降级块的 a/b 坐标是 4KB 窗口号，而前端契约
        //（textLines/compareDetail）按行号拉取——不能把块号当行号下发，否则降级详情答错行
        //（5M 降级路径与采样降级路径同样适用）
        (
            compare::window_blocks_to_lines(compare::diff_hashes(&wa, &wb), &la, &lb),
            Vec::new(),
            Vec::new(),
        )
    } else {
        // 行级 diff + "文本同/字节异"标记（编码差异候选；detail 再细分 eol/encoding）
        let blocks = compare::diff_hashes(&ha, &hb);
        let mut marks_a = Vec::new();
        let mut marks_b = Vec::new();
        for blk in &blocks {
            if blk.kind != "replace" {
                continue;
            }
            let n = (blk.a_end - blk.a_start + 1).min(blk.b_end - blk.b_start + 1);
            for k in 0..n {
                let ia = (blk.a_start + k - 1) as usize;
                let ib = (blk.b_start + k - 1) as usize;
                if let (Some(va), Some(vb)) = (ha.get(ia), hb.get(ib))
                    && va.text == vb.text
                    && va.byte != vb.byte
                {
                    marks_a.push((blk.a_start + k, 1));
                    marks_b.push((blk.b_start + k, 1));
                }
            }
        }
        (blocks, marks_a, marks_b)
    };
    let mut blocks = blocks;
    if !degraded {
        // 行宽度只取非相等块覆盖的行（预算见 attach_widths）：不为此整文件重读并驻留两侧的全部解码行
        let mut a_src = WidthLines::new(&pa, &enc_a);
        let mut b_src = WidthLines::new(&pb, &enc_b);
        compare::attach_widths(&mut blocks, |is_b, n| {
            if is_b { b_src.line(n) } else { a_src.line(n) }
        });
    }

    Ok(CompareResult {
        binary,
        input_state,
        blocks,
        meta_a: meta_of(&a, &enc_a, if degraded { ta } else { ha.len() as u64 })?,
        meta_b: meta_of(&b, &enc_b, if degraded { tb } else { hb.len() as u64 })?,
        enc_marks_a: marks_a,
        enc_marks_b: marks_b,
        degraded,
        office_a: None,
        office_b: None,
        revisions: false,
        pdf_unsupported: false,
    })
}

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
fn compare_open_office(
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

/// 详情行（1 基行号 + 文本 + 类别标记 + 变更 run）
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetailLine {
    pub no: u64,
    pub text: String,
    /// encoding / eol（行级类别，其余行为 None）
    pub line_cat: Option<String>,
    pub spans: Vec<detect::SpanText>,
}

/// 文本侧的原始行字节（含行尾字节 / 码元）与该侧探测编码，供行级 encoding/eol 徽标判决
type RawSide = Option<(Vec<Vec<u8>>, String)>;

/// Office 投影行窗口（1 基含端点）：ooxml::window 校验 + ≤5000 行钳制。
/// docx 零拷贝借用注册表缓存行；xlsx 现投影（注册表命中时仅 join 成本）。
/// 返回 (窗口行文本, 投影总行数)。
fn office_window(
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

/// 冻结内存版 vs 磁盘版：薄层只做路径边界校验与注册表转发。
#[tauri::command]
pub async fn compare_snapshot_open(
    app: tauri::AppHandle,
    memory_text: String,
    disk_path: String,
    opts: Option<crate::compare::snapshot::SnapshotOpenOpts>,
) -> Result<crate::compare::snapshot::SnapshotOpenResult, ZiEditError> {
    crate::paths::reject_device_path(&disk_path)?;
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<crate::compare::snapshot::SnapshotRegistry>()
            .open(
                memory_text,
                std::path::Path::new(&disk_path),
                opts.unwrap_or_default(),
            )
            .map_err(ZiEditError::Msg)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

#[tauri::command]
pub async fn compare_snapshot_detail(
    app: tauri::AppHandle,
    session_id: String,
    a_from: u64,
    a_to: u64,
    b_from: u64,
    b_to: u64,
) -> Result<Vec<Vec<crate::compare::snapshot::SnapshotDetailLine>>, ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<crate::compare::snapshot::SnapshotRegistry>()
            .detail(&session_id, a_from, a_to, b_from, b_to)
            .map_err(ZiEditError::Msg)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

#[tauri::command]
pub async fn compare_snapshot_lines(
    app: tauri::AppHandle,
    session_id: String,
    side: String,
    from: u64,
    to: u64,
) -> Result<crate::compare::snapshot::SnapshotLinesResult, ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<crate::compare::snapshot::SnapshotRegistry>()
            .lines(&session_id, &side, from, to)
            .map_err(ZiEditError::Msg)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

#[tauri::command]
pub async fn compare_snapshot_close(
    app: tauri::AppHandle,
    session_id: String,
) -> Result<(), ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<crate::compare::snapshot::SnapshotRegistry>()
            .close(&session_id)
            .map_err(ZiEditError::Msg)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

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

/// 变更块内详情（薄层实现，命令转发）：按行取文本做码点级六类分类。
/// Office 投影侧：行文本取自投影切片，行级类别（编码/EOL）不判定——
/// 投影无字节层；六类码点级分类对投影行照常成立。
/// 路径边界：投影侧由 ooxml::load 校验；纯文本分支在此补 `reject_device_path`（虚拟内存侧走
/// compare_snapshot_detail，不经此处）。
// 窗口坐标 + 口径开关即 IPC 参数，无合理聚组对象；7 参数上限豁免
#[allow(clippy::too_many_arguments)]
pub(crate) fn compare_detail_impl(
    registry: &OoxmlRegistry,
    a: &str,
    b: &str,
    a_from: u64,
    a_to: u64,
    b_from: u64,
    b_to: u64,
    formula: bool,
    extended: bool,
) -> Result<Vec<Vec<DetailLine>>, ZiEditError> {
    let kind_a = compare::office::office_kind(&PathBuf::from(a));
    let kind_b = compare::office::office_kind(&PathBuf::from(b));
    let a_to = a_to.min(a_from + compare::DETAIL_WINDOW - 1);
    let b_to = b_to.min(b_from + compare::DETAIL_WINDOW - 1);
    // 侧数据源：投影行（office）或原始行字节（文本，含编码用于解码与行级类别）
    enum Src {
        Office(Vec<String>),
        Text(Vec<Vec<u8>>, String),
    }
    let src =
        |registry: &OoxmlRegistry,
         path: &str,
         kind: Option<OfficeKind>,
         from: u64,
         to: u64|
         -> Result<Src, ZiEditError> {
            match kind {
                Some(k) => Ok(Src::Office(
                    office_window(registry, path, k, from, to, formula, extended)?.0,
                )),
                None => {
                    crate::paths::reject_device_path(path)?;
                    let enc = enc_name_of(path)?;
                    reject_unsupported_encoding(&enc)?;
                    // 原始行经编码感知行界（UTF-16 码元对齐，与 compare_open / compare_search 同号）；
                    // 单行超上限为显式哨兵，I/O 错误按既有口径包装；窗口字节预算在
                    // read_lines_raw 内钳制（长行块缺失行留空，与超出 DETAIL_WINDOW 同口径）
                    let raw = compare::read_lines_raw(&PathBuf::from(path), from, to, &enc)
                        .map_err(|e| match e {
                            compare::ReadLinesError::Io(e) => ZiEditError::ctx("Read failed", e),
                            compare::ReadLinesError::LineLimit => ZiEditError::Msg(e.to_string()),
                        })?;
                    Ok(Src::Text(raw, enc))
                }
            }
        };
    let sa = src(registry, a, kind_a, a_from, a_to)?;
    let sb = src(registry, b, kind_b, b_from, b_to)?;

    let side = |s: Src, from: u64| -> (Vec<DetailLine>, RawSide) {
        match s {
            Src::Office(lines) => (
                lines
                    .into_iter()
                    .enumerate()
                    .map(|(i, text)| DetailLine {
                        no: from + i as u64,
                        text,
                        line_cat: None,
                        spans: Vec::new(),
                    })
                    .collect(),
                None,
            ),
            Src::Text(raws, enc) => (
                raws.iter()
                    .enumerate()
                    .map(|(i, raw)| {
                        let (text, _) = encoding::decode(raw, &enc);
                        DetailLine {
                            no: from + i as u64,
                            text: text.trim_end_matches(['\n', '\r']).to_string(),
                            line_cat: None,
                            spans: Vec::new(),
                        }
                    })
                    .collect(),
                Some((raws, enc)),
            ),
        }
    };
    let (mut la, raw_a) = side(sa, a_from);
    let (mut lb, raw_b) = side(sb, b_from);

    // 配对行：码点级分类 + 行级类别（encoding/eol；仅两侧都是原始文本时判定，
    // 投影行无字节层，混合对不产出编码/EOL 徽标；行尾按各自编码剥离）
    let pairs = la.len().min(lb.len());
    for i in 0..pairs {
        if let (Some((raw_a, enc_a)), Some((raw_b, enc_b))) = (&raw_a, &raw_b)
            && let Some(cat) = compare::detail_line_cat(
                &la[i].text,
                &lb[i].text,
                &raw_a[i],
                &raw_b[i],
                enc_a,
                enc_b,
            )
        {
            la[i].line_cat = Some(match cat {
                compare::LineCat::Eol => "eol".to_string(),
                compare::LineCat::Encoding => "encoding".to_string(),
            });
            lb[i].line_cat = la[i].line_cat.clone();
        }
        let spans = detect::classify_line_pair(&la[i].text, &lb[i].text);
        la[i].spans = spans.clone();
        lb[i].spans = spans;
    }
    Ok(vec![la, lb])
}

#[tauri::command]
// IPC 参数即函数签名（窗口坐标 + 口径开关，无合理聚组对象）；7 参数上限豁免
#[allow(clippy::too_many_arguments)]
pub async fn compare_detail(
    app: tauri::AppHandle,
    a: String,
    b: String,
    a_from: u64,
    a_to: u64,
    b_from: u64,
    b_to: u64,
    // xlsx 公式模式（与 compare_open 同口径；缺省=显示值）
    formula: Option<bool>,
    // docx 扩围（与 compare_open 同口径；缺省=基础投影）——缺失会导致扩围
    // 块的详情恒读基础投影、行内容与块坐标错位
    extended: Option<bool>,
) -> Result<Vec<Vec<DetailLine>>, ZiEditError> {
    let formula = formula.unwrap_or(false);
    let extended = extended.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        let registry = app.state::<OoxmlRegistry>();
        compare_detail_impl(
            &registry, &a, &b, a_from, a_to, b_from, b_to, formula, extended,
        )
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

/// 规范化预览行（另存前的修复 diff 预览）
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewLine {
    pub line: u64,
    pub before: String,
    pub after: String,
}

/// 规范化预览结果（有界载荷：计数 + ≤20 行样本，正文不整篇回传——分块红线）
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NormalizePreview {
    pub same: bool,
    pub changed: u64,
    pub added: u64,
    pub removed: u64,
    pub sample: Vec<PreviewLine>,
}

/// 规范化预览：按当前选项计算修复 diff 概要，不落盘。
/// 读取与限额口径同 normalize_save（≤100MB 有界读）。
#[tauri::command]
pub async fn normalize_preview(
    src: String,
    opts: compare::NormalizeOpts,
    encoding_name: Option<String>,
) -> Result<NormalizePreview, ZiEditError> {
    // 读盘 + 解码 + 整文规范化 + diff 概要是阻塞 IO/CPU：移出异步运行时（与 compare_open 同口径）
    tauri::async_runtime::spawn_blocking(move || {
        normalize_preview_impl(&src, &opts, encoding_name.as_deref())
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

fn normalize_preview_impl(
    src: &str,
    opts: &compare::NormalizeOpts,
    encoding_name: Option<&str>,
) -> Result<NormalizePreview, ZiEditError> {
    crate::paths::reject_device_path(src)?;
    const LIMIT: u64 = 100 * 1024 * 1024;
    let p = PathBuf::from(&src);
    let enc = match &encoding_name {
        Some(e) => e.to_string(),
        None => enc_name_of(src)?,
    };
    let len = std::fs::metadata(&p)?.len();
    if len > LIMIT {
        return Err(ZiEditError::Msg(
            "File exceeds the 100MB normalization limit".into(),
        ));
    }
    use std::io::Read;
    let mut raw = Vec::new();
    std::fs::File::open(&p).and_then(|f| f.take(LIMIT + 1).read_to_end(&mut raw))?;
    if raw.len() as u64 > LIMIT {
        return Err(ZiEditError::Msg(
            "File grew beyond the 100MB normalization limit".into(),
        ));
    }
    let (text, _) = encoding::decode(&raw, &enc);
    // 文件签名只在解码层消费一次：正文自身的 U+FEFF 是内容（与另存实现同口径）
    let after = compare::normalize_text(&text, opts);
    Ok(preview_summary(&text, &after))
}

/// 纯函数：行级修复概要（单测覆盖）。display 截断 120 字符、样本 ≤20 行。
/// 计数确定性保证：**计数不随机器速度变化**——
/// - 行数相等（normalize 的绝大多数情形）：逐位配对计数。normalize 是逐字符变换 +
///   行尾映射，不移动/增删行，等行数时逐位配对即最小编辑脚本的计数（单行替换 run 的
///   合计相同），O(N) 且不经过 Myers/diff_deadline。
/// - 行数不等（lone-CR 源的行尾归一会拆行）：小输入走 Myers 精确解；大而异输入
///   （成员采样 <15% 且 ≥10 万行，[`compare::should_degrade`] 同一确定性路由）按
///   「整体替换」计数，不依赖 deadline 的时间行为。
fn preview_summary(before: &str, after: &str) -> NormalizePreview {
    fn strip_cr(s: &str) -> &str {
        if let Some(t) = s.strip_suffix('\r') {
            t
        } else {
            s
        }
    }
    let take120 = |s: &str| -> String { s.chars().take(120).collect() };
    let a: Vec<&str> = before.split('\n').map(strip_cr).collect();
    let b: Vec<&str> = after.split('\n').map(strip_cr).collect();
    if a.len() == b.len() {
        // 逐位配对（确定性，见函数注释）
        let mut changed = 0u64;
        let mut sample = Vec::new();
        for (i, (x, y)) in a.iter().zip(b.iter()).enumerate() {
            if x != y {
                changed += 1;
                if sample.len() < 20 {
                    sample.push(PreviewLine {
                        line: i as u64 + 1,
                        before: take120(x),
                        after: take120(y),
                    });
                }
            }
        }
        return NormalizePreview {
            same: changed == 0,
            changed,
            added: 0,
            removed: 0,
            sample,
        };
    }
    let lh = |v: &[&str]| -> Vec<compare::LineHash> {
        v.iter()
            .map(|l| compare::LineHash {
                byte: compare::hash_of(l),
                text: compare::hash_of(l),
            })
            .collect()
    };
    if compare::should_degrade(&lh(&a), &lh(&b)) {
        // 确定性路由：大而异输入按整体替换计数（changed = 较大侧行数），与机器速度无关
        let n = a.len().max(b.len()) as u64;
        let mut sample = Vec::new();
        for i in 0..a.len().min(b.len()) {
            if sample.len() >= 20 {
                break;
            }
            sample.push(PreviewLine {
                line: i as u64 + 1,
                before: take120(a[i]),
                after: take120(b[i]),
            });
        }
        return NormalizePreview {
            same: false,
            changed: n,
            added: 0,
            removed: 0,
            sample,
        };
    }
    let blocks = compare::diff_hashes(&lh(&a), &lh(&b));
    let mut changed = 0u64;
    let mut added = 0u64;
    let mut removed = 0u64;
    let mut sample = Vec::new();
    for blk in &blocks {
        match blk.kind.as_str() {
            "replace" => {
                changed += (blk.a_end - blk.a_start + 1).max(blk.b_end - blk.b_start + 1);
                for i in 0..(blk.a_end - blk.a_start + 1).max(blk.b_end - blk.b_start + 1) {
                    if sample.len() >= 20 {
                        break;
                    }
                    let ai = (blk.a_start - 1) + i; // 1 基 → 0 基
                    let bi = (blk.b_start - 1) + i;
                    sample.push(PreviewLine {
                        line: (ai + 1).min(a.len() as u64),
                        before: a
                            .get(ai as usize)
                            .map(|s| s.chars().take(120).collect())
                            .unwrap_or_default(),
                        after: b
                            .get(bi as usize)
                            .map(|s| s.chars().take(120).collect())
                            .unwrap_or_default(),
                    });
                }
            }
            "insert" => {
                added += blk.b_end - blk.b_start + 1;
                for i in blk.b_start..=blk.b_end {
                    if sample.len() >= 20 {
                        break;
                    }
                    sample.push(PreviewLine {
                        line: blk.a_start.min(a.len() as u64),
                        before: String::new(),
                        after: b
                            .get((i - 1) as usize)
                            .map(|s| s.chars().take(120).collect())
                            .unwrap_or_default(),
                    });
                }
            }
            "delete" => {
                removed += blk.a_end - blk.a_start + 1;
                for i in blk.a_start..=blk.a_end {
                    if sample.len() >= 20 {
                        break;
                    }
                    sample.push(PreviewLine {
                        line: i,
                        before: a
                            .get((i - 1) as usize)
                            .map(|s| s.chars().take(120).collect())
                            .unwrap_or_default(),
                        after: String::new(),
                    });
                }
            }
            _ => {}
        }
    }
    let same = changed == 0 && added == 0 && removed == 0;
    NormalizePreview {
        same,
        changed,
        added,
        removed,
        sample,
    }
}

/// 规范化另存（NFC/去 BOM/行尾/全半角 → 新文件）
#[tauri::command]
pub async fn normalize_save(
    src: String,
    dst: String,
    opts: compare::NormalizeOpts,
    encoding_name: Option<String>,
) -> Result<u64, ZiEditError> {
    // 读盘 + 解码 + 整文规范化 + 编码 + 原子落盘（fsync）都是阻塞 IO/CPU：移出异步运行时
    tauri::async_runtime::spawn_blocking(move || {
        normalize_save_impl(&src, &dst, &opts, encoding_name.as_deref())
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

fn normalize_save_impl(
    src: &str,
    dst: &str,
    opts: &compare::NormalizeOpts,
    encoding_name: Option<&str>,
) -> Result<u64, ZiEditError> {
    crate::paths::reject_device_path(src)?;
    crate::paths::reject_device_path(dst)?;
    const LIMIT: u64 = 100 * 1024 * 1024;
    let p = PathBuf::from(&src);
    let enc = match &encoding_name {
        Some(e) => e.to_string(),
        None => enc_name_of(src)?,
    };
    let len = std::fs::metadata(&p)?.len();
    if len > LIMIT {
        return Err(ZiEditError::Msg(
            "File exceeds the 100MB normalization limit".into(),
        ));
    }
    use std::io::Read;
    let mut raw = Vec::new();
    std::fs::File::open(&p).and_then(|f| f.take(LIMIT + 1).read_to_end(&mut raw))?;
    if raw.len() as u64 > LIMIT {
        return Err(ZiEditError::Msg(
            "File grew beyond the 100MB normalization limit".into(),
        ));
    }
    let (text, had_errors) = encoding::decode(&raw, &enc);
    if had_errors {
        // 有损解码的来源写进新文件就是丢数据：明确拒绝（与编码转换同口径）
        return Err(ZiEditError::Msg(
            crate::commands::misc::LOSSY_DECODE_SAVE_MESSAGE.into(),
        ));
    }
    // 文件签名只在解码层消费一次：decode 已剥掉文件 BOM，正文自身的 U+FEFF 是内容不删
    let before = text.len();
    let text = compare::normalize_text(&text, opts);
    let changed = (before != text.len()
        || opts.nfc
        || opts.full_to_half
        || opts.newline.is_some()
        || opts.strip_bom) as u64;
    let bytes =
        encoding::encode_preserving_bom(&text, &enc, if opts.strip_bom { &[] } else { &raw })
            .map_err(|e| ZiEditError::Msg(format!("Encoding write-back failed: {e}")))?;
    crate::store::atomic_write(std::path::Path::new(&dst), &bytes)?;
    Ok(changed)
}

/// 编码转换另存核心：原编码读（自动探测）→ 目标编码写新文件；
/// 目标不可映射时失败不落盘。≤100MB 有界读（与 normalize_save 同口径）。
pub fn encode_convert_impl(
    src: &std::path::Path,
    dst: &std::path::Path,
    to_enc: &str,
) -> Result<u64, ZiEditError> {
    crate::paths::reject_device_path(&src.to_string_lossy())?;
    crate::paths::reject_device_path(&dst.to_string_lossy())?;
    const LIMIT: u64 = 100 * 1024 * 1024;
    let len = std::fs::metadata(src)?.len();
    if len > LIMIT {
        return Err(ZiEditError::Msg(
            "File exceeds the 100MB encoding conversion limit".into(),
        ));
    }
    use std::io::Read;
    let mut raw = Vec::new();
    std::fs::File::open(src).and_then(|f| f.take(LIMIT + 1).read_to_end(&mut raw))?;
    if raw.len() as u64 > LIMIT {
        return Err(ZiEditError::Msg(
            "File grew beyond the 100MB encoding conversion limit".into(),
        ));
    }
    let info =
        encoding::detect(src).map_err(|e| ZiEditError::ctx("Encoding detection failed", e))?;
    let (text, had_errors) = encoding::decode(&raw, &info.name);
    // 解码出错时文本里已经是替换字符：静默写进新文件就是丢数据，明确拒绝
    if had_errors {
        return Err(ZiEditError::Msg(
            "Encoding conversion stopped: the source contains bytes that cannot be decoded".into(),
        ));
    }
    // 文件签名只在解码层消费一次：decode 已剥掉文件 BOM，正文自身的 U+FEFF 是内容不删
    let mut bytes = encoding::encode(&text, to_enc)
        .map_err(|e| ZiEditError::Msg(format!("Encoding conversion failed: {e:?}")))?;
    // 新文件没有原文件的 BOM 可沿用（decode 已消费源文件签名，正文自身的 U+FEFF
    // 是内容不是签名，不能当作「已有 BOM」跳过）：目标编码一律补上签名，
    // 否则 UTF-16 不带 BOM 重新打开只能靠猜，纯非 ASCII 内容常被认成别的编码
    if let Some(enc) = encoding_rs::Encoding::for_label(to_enc.as_bytes())
        && (enc == encoding_rs::UTF_16LE || enc == encoding_rs::UTF_16BE)
    {
        let bom: &[u8] = if enc == encoding_rs::UTF_16LE {
            &[0xFF, 0xFE]
        } else {
            &[0xFE, 0xFF]
        };
        bytes.splice(0..0, bom.iter().copied());
    }
    // UTF-32 同理，且不带 BOM 时探测根本判不出端序：转存一律补上 4 字节 BOM
    if let Some(little_endian) = encoding::utf32_byte_order(to_enc) {
        let bom: &[u8] = if little_endian {
            &[0xFF, 0xFE, 0x00, 0x00]
        } else {
            &[0x00, 0x00, 0xFE, 0xFF]
        };
        bytes.splice(0..0, bom.iter().copied());
    }
    crate::store::atomic_write(dst, &bytes)?;
    Ok(bytes.len() as u64)
}

/// 编码转换另存命令（薄包装）
#[tauri::command]
pub async fn encode_convert_save(
    src: String,
    dst: String,
    to_enc: String,
) -> Result<u64, ZiEditError> {
    // 读盘 + 解码 + 编码 + 原子落盘（fsync）都是阻塞 IO/CPU：移出异步运行时
    tauri::async_runtime::spawn_blocking(move || {
        encode_convert_impl(
            std::path::Path::new(&src),
            std::path::Path::new(&dst),
            &to_enc,
        )
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    const BOM32LE: [u8; 4] = [0xFF, 0xFE, 0x00, 0x00];

    // ---- Office 投影对比（docx/xlsx 分流）----

    fn docx_fixture(name: &str, mid: &str) -> String {
        let xml = format!(
            "<w:document xmlns:w='w'><w:p><w:r><w:t>alpha</w:t></w:r></w:p><w:p><w:r><w:t>{mid}</w:t></w:r></w:p><w:p><w:r><w:t>gamma</w:t></w:r></w:p></w:document>"
        );
        crate::ooxml::fixture(&[("word/document.xml", &xml)], name)
    }
    fn xlsx_fixture(name: &str, b2: &str) -> String {
        crate::ooxml::fixture(
            &[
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
                    "<workbook xmlns:r='http://schemas.openxmlformats.org/officeDocument/2006/relationships'><sheets><sheet name='Data' r:id='r1'/></sheets></workbook>",
                ),
                (
                    "xl/_rels/workbook.xml.rels",
                    "<Relationships><Relationship Id='r1' Type='http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet' Target='worksheets/sheet1.xml'/></Relationships>",
                ),
                (
                    "xl/sharedStrings.xml",
                    &format!("<sst><si><t>h1</t></si><si><t>{b2}</t></si></sst>"),
                ),
                (
                    "xl/worksheets/sheet1.xml",
                    "<worksheet><sheetData><row r='1'><c r='A1' t='s'><v>0</v></c></row><row r='2'><c r='B2' t='s'><v>1</v></c></row></sheetData></worksheet>",
                ),
            ],
            name,
        )
    }
    fn temp_txt(name: &str, text: &str) -> String {
        let dir = std::env::temp_dir().join(format!("ZiEdit-cmp-office-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join(name);
        std::fs::write(&p, text).unwrap();
        p.to_string_lossy().into_owned()
    }
    fn temp_bin(name: &str, bytes: &[u8]) -> String {
        let dir = std::env::temp_dir().join(format!("ZiEdit-cmp-office-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join(name);
        std::fs::write(&p, bytes).unwrap();
        p.to_string_lossy().into_owned()
    }

    /// docx：同内容 → 0 差异（按原始 ZIP 字节对比会噪声全红）；
    /// 单段修改 → 恰好一个 replace 块（第 2 段）
    #[test]
    fn office_compare_docx_projection() {
        let a = docx_fixture("cmp-a.docx", "beta");
        let b = docx_fixture("cmp-b.docx", "beta");
        let c = docx_fixture("cmp-c.docx", "BETA");
        let registry = OoxmlRegistry::default();
        let state =
            compare::input_state(std::path::Path::new(&a), std::path::Path::new(&b)).unwrap();
        let same = compare_open_office(
            &registry,
            &a,
            &b,
            Some(OfficeKind::Docx),
            Some(OfficeKind::Docx),
            state,
            false,
            false,
        )
        .unwrap();
        assert!(!same.binary);
        assert_eq!(same.office_a, Some("docx"));
        assert_eq!(same.office_b, Some("docx"));
        assert!(!same.revisions);
        assert!(
            same.blocks.iter().all(|b| b.kind == "equal"),
            "同内容重存 → 0 差异，got {:?}",
            same.blocks
        );
        assert_eq!(same.meta_a.lines, 3);
        assert_eq!(same.meta_a.encoding, "-");
        assert_eq!(same.meta_a.bom, "");
        assert!(!same.degraded);
        assert!(same.enc_marks_a.is_empty());

        let state2 =
            compare::input_state(std::path::Path::new(&a), std::path::Path::new(&c)).unwrap();
        let diff = compare_open_office(
            &registry,
            &a,
            &c,
            Some(OfficeKind::Docx),
            Some(OfficeKind::Docx),
            state2,
            false,
            false,
        )
        .unwrap();
        let replaces: Vec<_> = diff.blocks.iter().filter(|b| b.kind == "replace").collect();
        assert_eq!(replaces.len(), 1, "单段修改 = 单 replace 块");
        assert_eq!((replaces[0].a_start, replaces[0].a_end), (2, 2));
        assert_eq!((replaces[0].b_start, replaces[0].b_end), (2, 2));
    }

    /// docx 修订标志传播：ins/del 出现 → revisions=true（对比头部如实告知终态口径）
    #[test]
    fn office_compare_docx_revisions_flag() {
        let plain = docx_fixture("rev-plain.docx", "beta");
        let xml = "<w:document xmlns:w='w'><w:p><w:ins><w:r><w:t>x</w:t></w:r></w:ins></w:p></w:document>";
        let marked = crate::ooxml::fixture(&[("word/document.xml", xml)], "rev-marked.docx");
        let registry = OoxmlRegistry::default();
        let state =
            compare::input_state(std::path::Path::new(&plain), std::path::Path::new(&marked))
                .unwrap();
        let res = compare_open_office(
            &registry,
            &plain,
            &marked,
            Some(OfficeKind::Docx),
            Some(OfficeKind::Docx),
            state,
            false,
            false,
        )
        .unwrap();
        assert!(res.revisions, "B 侧含修订 → 标志置位");
    }

    /// xlsx：sheet 头 + 行投影；改一格 = 单 replace（第 3 投影行 = 第 2 数据行）；
    /// 元信息 encoding "-"（投影无编码语义）
    #[test]
    fn office_compare_xlsx_projection() {
        let a = xlsx_fixture("xl-a.xlsx", "old");
        let b = xlsx_fixture("xl-b.xlsx", "new");
        let registry = OoxmlRegistry::default();
        let state =
            compare::input_state(std::path::Path::new(&a), std::path::Path::new(&b)).unwrap();
        let res = compare_open_office(
            &registry,
            &a,
            &b,
            Some(OfficeKind::Xlsx),
            Some(OfficeKind::Xlsx),
            state,
            false,
            false,
        )
        .unwrap();
        assert_eq!(res.office_a, Some("xlsx"));
        // 投影：[sheet 头, "h1", "\told/new"] → 头两行等值 + 单行替换
        let replaces: Vec<_> = res.blocks.iter().filter(|b| b.kind == "replace").collect();
        assert_eq!(replaces.len(), 1, "got {:?}", res.blocks);
        assert_eq!((replaces[0].a_start, replaces[0].a_end), (3, 3));
        assert_eq!(res.meta_a.lines, 3);
        assert_eq!(res.meta_a.encoding, "-");
        // 相同内容 → 0 差异
        let c = xlsx_fixture("xl-c.xlsx", "old");
        let state2 =
            compare::input_state(std::path::Path::new(&a), std::path::Path::new(&c)).unwrap();
        let same = compare_open_office(
            &registry,
            &a,
            &c,
            Some(OfficeKind::Xlsx),
            Some(OfficeKind::Xlsx),
            state2,
            false,
            false,
        )
        .unwrap();
        assert!(same.blocks.iter().all(|b| b.kind == "equal"));
    }

    /// 变更块详情对「空侧」不得报错。
    /// insert/delete 块的一侧坐标为 (0,0)——office 投影窗口若走 ooxml::window 校验会
    /// 直接返回 OOXML_WINDOW，前端变更块显示「详情加载失败」（xlsx/docx 对实测复现）。
    /// 现口径：0 基或倒序窗口 = 合法空窗口，投影总行数照常回报（与文本侧 read_lines_raw 同口径）。
    #[test]
    fn office_window_empty_side_is_valid() {
        let docx = docx_fixture("emp-a.docx", "beta");
        let xlsx = xlsx_fixture("emp-x.xlsx", "old");
        let registry = OoxmlRegistry::default();

        let (lines, total) =
            office_window(&registry, &docx, OfficeKind::Docx, 0, 0, false, false).unwrap();
        assert!(lines.is_empty(), "空侧不得产出投影行");
        assert_eq!(total, 3, "空侧仍回报投影总行数（alpha/beta/gamma）");

        // 倒序窗口（to < from）同样按空侧处理，不得再抛 OOXML_WINDOW
        let (lines2, total2) =
            office_window(&registry, &xlsx, OfficeKind::Xlsx, 5, 4, false, false).unwrap();
        assert!(lines2.is_empty());
        assert_eq!(total2, 3, "xlsx 投影 = sheet 头 + 2 行");

        // 回归护栏：正常窗口仍然取到行（修空侧不得把正常窗口也变空）
        let (lines3, _) =
            office_window(&registry, &docx, OfficeKind::Docx, 1, 2, false, false).unwrap();
        assert_eq!(lines3, vec!["alpha".to_string(), "beta".to_string()]);
    }

    /// 混合对：docx 投影 vs 原始文本行（提取文本对源文本的对比成立）；
    /// 二进制文本侧仍按既有语义拒绝（binary=true，但 office 标记保留）
    #[test]
    fn office_compare_mixed_and_binary_refusal() {
        let a = docx_fixture("mix-a.docx", "beta");
        let txt = temp_txt("mix.txt", "alpha\nbeta\ngamma\n");
        let registry = OoxmlRegistry::default();
        let state =
            compare::input_state(std::path::Path::new(&a), std::path::Path::new(&txt)).unwrap();
        let res = compare_open_office(
            &registry,
            &a,
            &txt,
            Some(OfficeKind::Docx),
            None,
            state,
            false,
            false,
        )
        .unwrap();
        assert_eq!(res.office_a, Some("docx"));
        assert_eq!(res.office_b, None);
        assert!(!res.meta_b.encoding.is_empty(), "文本侧编码语义保留");
        assert!(
            res.blocks.iter().all(|b| b.kind == "equal"),
            "投影与等价文本 → 0 差异，got {:?}",
            res.blocks
        );
        // 二进制文本侧：.ppt 扩展名（无宽松许可候选，维持拒绝）；.doc 已支持
        let doc_bin = temp_bin("legacy.ppt", &[0u8; 100]);
        let state2 =
            compare::input_state(std::path::Path::new(&a), std::path::Path::new(&doc_bin)).unwrap();
        let refused = compare_open_office(
            &registry,
            &a,
            &doc_bin,
            Some(OfficeKind::Docx),
            None,
            state2,
            false,
            false,
        )
        .unwrap();
        assert!(refused.binary);
        assert!(refused.blocks.is_empty());
        assert_eq!(refused.office_a, Some("docx"));
    }

    /// PDF 对：诚实提示位，不出噪声 diff / 不误报 0 差异
    #[test]
    fn pdf_compare_reports_unsupported_without_noise() {
        let dir = std::env::temp_dir().join(format!("ZiEdit-cmp-pdf-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let a = dir.join("a.pdf");
        let b = dir.join("b.pdf");
        std::fs::write(&a, b"%PDF-1.4 fake").unwrap();
        std::fs::write(&b, b"%PDF-1.4 other").unwrap();
        let kind_a = compare::office::office_kind(&a);
        let kind_b = compare::office::office_kind(&b);
        assert_eq!((kind_a, kind_b), (None, None), "PDF 不走投影通道");
        // 命令层分支（compare_open 的 pdf_side 判定）：经 detect_fast 路由
        assert_eq!(crate::kind_detect::detect_fast(&a).language, Some("Pdf"));
        // 命令层：走 compare_open_text 的 pdf_side 分支——诚实提示位、不出块、不按原始字节出 diff
        let state = compare::input_state(&a, &b).unwrap();
        let opened = compare_open_text(&a.to_string_lossy(), &b.to_string_lossy(), state).unwrap();
        assert!(opened.pdf_unsupported, "PDF 对带诚实提示位");
        assert!(opened.blocks.is_empty(), "不出噪声 diff");
        assert!(!opened.binary, "不按原始字节出 diff");
        // 对照：普通文本对不带提示位，照常出块
        let c = dir.join("c.txt");
        let d = dir.join("d.txt");
        std::fs::write(&c, b"alpha\nbeta\n").unwrap();
        std::fs::write(&d, b"alpha\ngamma\n").unwrap();
        let state = compare::input_state(&c, &d).unwrap();
        let opened = compare_open_text(&c.to_string_lossy(), &d.to_string_lossy(), state).unwrap();
        assert!(!opened.pdf_unsupported);
        assert!(!opened.blocks.is_empty(), "文本对照对：有变更块");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 扩围模式（docx 对）——页眉附加段 + 标题前缀参与 diff
    #[test]
    fn office_compare_extended_scope_changes_projection() {
        let doc_xml = "<w:document xmlns:w='w'><w:p><w:pPr><w:pStyle w:val='Heading1'/></w:pPr><w:r><w:t>标题</w:t></w:r></w:p></w:document>";
        let a = crate::ooxml::fixture(
            &[
                ("word/document.xml", doc_xml),
                (
                    "word/header1.xml",
                    "<w:hdr xmlns:w='w'><w:p><w:r><w:t>页眉A</w:t></w:r></w:p></w:hdr>",
                ),
            ],
            "ext-a.docx",
        );
        let b = crate::ooxml::fixture(
            &[
                ("word/document.xml", doc_xml),
                (
                    "word/header1.xml",
                    "<w:hdr xmlns:w='w'><w:p><w:r><w:t>页眉B</w:t></w:r></w:p></w:hdr>",
                ),
            ],
            "ext-b.docx",
        );
        let registry = OoxmlRegistry::default();
        let state =
            compare::input_state(std::path::Path::new(&a), std::path::Path::new(&b)).unwrap();
        // 默认（扩围关）：正文相同 → 0 差异
        let plain = compare_open_office(
            &registry,
            &a,
            &b,
            Some(OfficeKind::Docx),
            Some(OfficeKind::Docx),
            state,
            false,
            false,
        )
        .unwrap();
        assert!(plain.blocks.iter().all(|x| x.kind == "equal"));
        // 扩围开：正文带 H1 前缀 + 页眉附加段，页眉 A≠B → 差异恰好落在页眉行（第 3 行）
        let state2 =
            compare::input_state(std::path::Path::new(&a), std::path::Path::new(&b)).unwrap();
        let ext = compare_open_office(
            &registry,
            &a,
            &b,
            Some(OfficeKind::Docx),
            Some(OfficeKind::Docx),
            state2,
            false,
            true,
        )
        .unwrap();
        let replaces: Vec<_> = ext.blocks.iter().filter(|x| x.kind == "replace").collect();
        assert_eq!(replaces.len(), 1, "got {:?}", ext.blocks);
        assert_eq!(replaces[0].a_start, 3);
    }

    /// 判据：值同公式不同可检出——值投影 0 差异，公式投影恰好报一处
    #[test]
    fn office_compare_formula_mode_detects_formula_change() {
        let sheet = |f: &str| {
            format!(
                "<worksheet><sheetData><row r='1'><c r='A1'><f>{f}</f><v>2</v></c></row></sheetData></worksheet>"
            )
        };
        let mk = |f: &str, name: &str| {
            crate::ooxml::fixture(
                &[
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
                    ("xl/worksheets/sheet1.xml", &sheet(f)),
                ],
                name,
            )
        };
        let a = mk("A1*2", "fml-a.xlsx");
        let b = mk("A1+A1", "fml-b.xlsx"); // 缓存值同为 2
        let registry = OoxmlRegistry::default();
        let state =
            compare::input_state(std::path::Path::new(&a), std::path::Path::new(&b)).unwrap();
        let values = compare_open_office(
            &registry,
            &a,
            &b,
            Some(OfficeKind::Xlsx),
            Some(OfficeKind::Xlsx),
            state,
            false,
            false,
        )
        .unwrap();
        assert!(
            values.blocks.iter().all(|x| x.kind == "equal"),
            "值投影：缓存值相同 → 0 差异，got {:?}",
            values.blocks
        );
        let state2 =
            compare::input_state(std::path::Path::new(&a), std::path::Path::new(&b)).unwrap();
        let formulas = compare_open_office(
            &registry,
            &a,
            &b,
            Some(OfficeKind::Xlsx),
            Some(OfficeKind::Xlsx),
            state2,
            true,
            false,
        )
        .unwrap();
        let replaces: Vec<_> = formulas
            .blocks
            .iter()
            .filter(|x| x.kind == "replace")
            .collect();
        assert_eq!(
            replaces.len(),
            1,
            "公式投影：公式不同 → 恰好一处，got {:?}",
            formulas.blocks
        );
        assert_eq!((replaces[0].a_start, replaces[0].a_end), (2, 2));
        // 窗口取行同口径：公式模式行文本
        let (lines, total) =
            office_window(&registry, &a, OfficeKind::Xlsx, 2, 2, true, false).unwrap();
        assert_eq!(total, 2);
        assert_eq!(lines, ["A1*2"]);
    }

    /// office_window：1 基窗口切片、越界空、xlsx 投影行取窗（含 sheet 头行）
    #[test]
    fn office_window_slicing() {
        let a = xlsx_fixture("win-a.xlsx", "v");
        let registry = OoxmlRegistry::default();
        let (lines, total) =
            office_window(&registry, &a, OfficeKind::Xlsx, 2, 3, false, false).unwrap();
        assert_eq!(total, 3);
        assert_eq!(lines, ["h1", "\tv"]);
        // 越界：from 超投影总行数 → 空（total 仍如实）
        let (none, t2) =
            office_window(&registry, &a, OfficeKind::Xlsx, 9, 12, false, false).unwrap();
        assert!(none.is_empty());
        assert_eq!(t2, 3);
        // docx：段落行窗口
        let d = docx_fixture("win-d.docx", "beta");
        let (dl, dt) = office_window(&registry, &d, OfficeKind::Docx, 2, 2, false, false).unwrap();
        assert_eq!(dt, 3);
        assert_eq!(dl, ["beta"]);
    }

    /// 性能实测：贴 10MiB 红线的 xlsx 与大 docx 的 Office 投影对比打开耗时，
    /// 与同规模文本对比（hash_lines + diff_hashes）同量级。默认 #[ignore]（语料生成 +
    /// 全量解析为秒级，日常门禁不跑）：
    /// `cargo test --release --manifest-path src-tauri/Cargo.toml office_compare_perf -- --ignored --nocapture`
    /// （release 才是发行口径；实测数据以 Office 对比第一批的本地性能收口记录为准）。
    #[test]
    #[ignore]
    fn office_compare_perf_200k_scale_matches_text() {
        use std::time::Instant;
        let dir = std::env::temp_dir().join("ZiEdit-cmp-perf");
        std::fs::create_dir_all(&dir).unwrap();
        let registry = OoxmlRegistry::default();
        let run = |a: &str, b: &str, kind_a, kind_b| {
            let state =
                compare::input_state(std::path::Path::new(a), std::path::Path::new(b)).unwrap();
            let t = Instant::now();
            let res =
                compare_open_office(&registry, a, b, kind_a, kind_b, state, false, false).unwrap();
            (t.elapsed().as_millis(), res)
        };

        // —— 贴 10MiB 红线的 xlsx（1 列单位数取值）——
        // 记账口径见 xlsx::RecordsBuilder::push：行 Vec 头 + 首格稠密化 + 格 String 头 + 文本。
        // 64 位下 1 字节取值的单列行 = 24 + 24 + 24 + 1 = 73B，200,000 行仅结构开销就 ≈13.7MiB：
        // 不是贴红线的可行规模，而是必超限。按口径反推，夹具落在红线内 90% 以上。
        let row_head = std::mem::size_of::<Vec<String>>();
        let cell_head = std::mem::size_of::<String>();
        let bytes_per_row = row_head + 2 * cell_head + 1;
        let limit = crate::ooxml::TEXT_LIMIT;
        let budget = |rows: usize| rows * bytes_per_row;
        let rows: u32 = 135_000;
        // 夹具预算（上侧断言）：预计记账字节贴近红线且在红线内
        assert!(
            budget(rows as usize) >= limit * 9 / 10,
            "夹具应贴近红线：{}",
            budget(rows as usize)
        );
        assert!(
            budget(rows as usize) < limit,
            "夹具不得越线：{}",
            budget(rows as usize)
        );
        let xlsx_sheet = |row_count: u32, mutate: bool| {
            let mut s = String::with_capacity(16 << 20);
            s.push_str("<worksheet><sheetData>");
            for r in 1..=row_count {
                let v = if mutate && r == 100_000 { 9u32 } else { r % 10 };
                s.push_str(&format!(
                    "<row r='{r}'><c r='A{r}' t='n'><v>{v}</v></c></row>"
                ));
            }
            s.push_str("</sheetData></worksheet>");
            s
        };
        // 完整 OPC 包（calamine 需 _rels/.rels 与 rel Type）
        let xlsx_meta: &[(&str, &str)] = &[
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
                "<workbook xmlns:r='http://schemas.openxmlformats.org/officeDocument/2006/relationships'><sheets><sheet name='Data' r:id='r1'/></sheets></workbook>",
            ),
            (
                "xl/_rels/workbook.xml.rels",
                "<Relationships><Relationship Id='r1' Type='http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet' Target='worksheets/sheet1.xml'/></Relationships>",
            ),
        ];
        let plain = xlsx_sheet(rows, false);
        let big = crate::ooxml::fixture(
            &[
                xlsx_meta[0],
                xlsx_meta[1],
                xlsx_meta[2],
                xlsx_meta[3],
                ("xl/worksheets/sheet1.xml", &plain),
            ],
            "perf-200k.xlsx",
        );
        // 同内容重存场景：字节拷贝成独立文件——投影按提取内容对比，与真实「不同 deflate
        // 流的同内容重存」等价；两侧独立解析（路径不同，注册表不命中）。
        let twin = dir.join("perf-200k-twin.xlsx");
        std::fs::copy(&big, &twin).unwrap();
        let twin = twin.to_string_lossy().into_owned();
        let (ms, same) = run(&big, &twin, Some(OfficeKind::Xlsx), Some(OfficeKind::Xlsx));
        println!("perf: xlsx {rows} rows same-content compare_open = {ms}ms");
        assert!(same.blocks.iter().all(|b| b.kind == "equal"));
        assert_eq!(same.meta_a.lines, u64::from(rows) + 1); // sheet 头 + 数据行
        let mutated = xlsx_sheet(rows, true);
        let big2 = crate::ooxml::fixture(
            &[
                xlsx_meta[0],
                xlsx_meta[1],
                xlsx_meta[2],
                xlsx_meta[3],
                ("xl/worksheets/sheet1.xml", &mutated),
            ],
            "perf-200k-mut.xlsx",
        );
        let (ms2, diff) = run(&big, &big2, Some(OfficeKind::Xlsx), Some(OfficeKind::Xlsx));
        println!("perf: xlsx {rows} rows one-cell-change compare_open = {ms2}ms");
        let replaces: Vec<_> = diff.blocks.iter().filter(|b| b.kind == "replace").collect();
        assert_eq!(replaces.len(), 1, "改一格恰好一处，got {:?}", diff.blocks);
        assert_eq!((replaces[0].a_start, replaces[0].a_end), (100_001, 100_001));

        // 夹具预算（下侧断言）：按口径再多一行即越线，同一夹具必须命中显式哨兵（绝不静默截断）
        let over_rows = (limit / bytes_per_row) as u32 + 1;
        assert!(
            budget(over_rows as usize) > limit,
            "越线夹具必须真的越线：{}",
            budget(over_rows as usize)
        );
        let over = crate::ooxml::fixture(
            &[
                xlsx_meta[0],
                xlsx_meta[1],
                xlsx_meta[2],
                xlsx_meta[3],
                ("xl/worksheets/sheet1.xml", &xlsx_sheet(over_rows, false)),
            ],
            "perf-over-limit.xlsx",
        );
        let over_state =
            compare::input_state(std::path::Path::new(&big), std::path::Path::new(&over)).unwrap();
        let err = compare_open_office(
            &registry,
            &big,
            &over,
            Some(OfficeKind::Xlsx),
            Some(OfficeKind::Xlsx),
            over_state,
            false,
            false,
        )
        .err()
        .expect("越线夹具必须被显式拒绝");
        assert!(
            err.to_string().contains("OOXML_TEXT_LIMIT"),
            "越线哨兵，got {err}"
        );

        // —— 大 docx（12 万段 × ~40 字符 ≈7.7MiB 提取文本）——
        let docx_xml = |mutate: bool| {
            let mut s = String::with_capacity(8 << 20);
            s.push_str("<w:document xmlns:w='w'>");
            for i in 0..120_000u32 {
                let tag = if mutate && i == 60_000 {
                    "CHANGED-para"
                } else {
                    "para"
                };
                s.push_str(&format!(
                    "<w:p><w:r><w:t>{tag} {i:06} ——— padding text to body size</w:t></w:r></w:p>"
                ));
            }
            s.push_str("</w:document>");
            s
        };
        let dxml = docx_xml(false);
        let dmut = docx_xml(true);
        let d1 = crate::ooxml::fixture(&[("word/document.xml", &dxml)], "perf-docx.docx");
        let d2 = crate::ooxml::fixture(&[("word/document.xml", &dmut)], "perf-docx-mut.docx");
        let dtwin = dir.join("perf-docx-twin.docx");
        std::fs::copy(&d1, &dtwin).unwrap();
        let dtwin = dtwin.to_string_lossy().into_owned();
        let (dms, dsame) = run(&d1, &dtwin, Some(OfficeKind::Docx), Some(OfficeKind::Docx));
        println!("perf: docx 120k paragraphs same-content compare_open = {dms}ms");
        assert!(dsame.blocks.iter().all(|b| b.kind == "equal"));
        let (dms2, ddiff) = run(&d1, &d2, Some(OfficeKind::Docx), Some(OfficeKind::Docx));
        println!("perf: docx 120k paragraphs one-para-change compare_open = {dms2}ms");
        assert_eq!(
            ddiff.blocks.iter().filter(|b| b.kind == "replace").count(),
            1
        );

        // —— 同规模文本基线（对比量级参照）——
        let txt = dir.join("perf-200k.txt");
        let mut body = String::with_capacity(4 << 20);
        for r in 1..=200_000u32 {
            body.push_str(&format!("{r}\n"));
        }
        std::fs::write(&txt, body.as_bytes()).unwrap();
        let t = Instant::now();
        let (ha, _) = compare::hash_lines(&txt, "UTF-8", compare::LINE_LIMIT).unwrap();
        let (hb, _) = compare::hash_lines(&txt, "UTF-8", compare::LINE_LIMIT).unwrap();
        let blocks = compare::diff_hashes(&ha, &hb);
        println!(
            "perf: text 200k lines hash_lines x2 + diff = {}ms ({} blocks)",
            t.elapsed().as_millis(),
            blocks.len()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 预览概要纯函数——改/增/删计数与样本（≤20 行、120 字符截断）
    #[test]
    fn preview_summary_counts() {
        let same = preview_summary("a\nb\nc", "a\nb\nc");
        assert!(same.same);
        let rep = preview_summary("a\nX\nc", "a\nY\nc");
        assert_eq!((rep.changed, rep.added, rep.removed), (1, 0, 0));
        assert_eq!(rep.sample.len(), 1);
        assert_eq!(rep.sample[0].before, "X");
        assert_eq!(rep.sample[0].after, "Y");
        assert_eq!(rep.sample[0].line, 2);
        let del = preview_summary("a\nb\nc", "a\nc");
        assert_eq!((del.changed, del.added, del.removed), (0, 0, 1));
        let ins = preview_summary("a\nc", "a\nb\nc");
        assert_eq!((ins.changed, ins.added, ins.removed), (0, 1, 0));
        // 行尾归一（CRLF→LF）在展示层剥 \r：不构成文本差异
        let eol = preview_summary("a\r\nb\r\n", "a\nb\n");
        assert!(eol.same, "CRLF→LF 应仅字节异，预览按文本行视为相同");
    }

    /// 收口缺陷 2：preview 计数确定性——大而异输入不再经 Myers/deadline，
    /// 计数与机器速度无关（等行数逐位配对 / 大而异整体替换两条确定性路径）
    #[test]
    fn preview_counts_deterministic_no_deadline() {
        // ① 等行数 + 全量改写（全半角归一的最坏形态）：逐位配对，changed = N 精确值
        const N: usize = 150_000;
        let before: Vec<String> = (0..N).map(|i| format!("Ｆ{i}")).collect();
        let after: Vec<String> = (0..N).map(|i| format!("F{i}")).collect();
        let r = preview_summary(&before.join("\n"), &after.join("\n"));
        assert_eq!(r.changed, N as u64, "全量改写逐位计数必须精确");
        assert_eq!((r.added, r.removed), (0, 0));
        assert!(!r.same);
        assert_eq!(r.sample.len(), 20);
        assert_eq!(r.sample[0].line, 1);
        // ② 行数不等的大而异输入（lone-CR 源归一）：确定性整体替换，不跑 Myers
        const M: usize = 120_000;
        let cr_before = "x\r".repeat(M); // 无 \n → 1 行
        let cr_after = format!("{}x", "x\n".repeat(M - 1)); // M 行（无尾随空行）
        let r2 = preview_summary(&cr_before, &cr_after);
        assert_eq!(r2.changed, M as u64, "大而异按较大侧行数整体替换计数");
        assert_eq!((r2.added, r2.removed), (0, 0));
        // ③ 行数不等的小输入仍走 Myers 精确解（既有语义零变化）
        let r3 = preview_summary("a\nb\nc", "a\nc");
        assert_eq!((r3.changed, r3.added, r3.removed), (0, 0, 1));
    }

    fn plain_opts() -> CmpSearchOpts {
        CmpSearchOpts {
            case_sensitive: false,
            whole_word: false,
            regex: false,
        }
    }
    fn hit(side: &str, line: u64) -> CmpSearchMatch {
        CmpSearchMatch {
            side: side.into(),
            line,
        }
    }

    /// 关键词门禁在读文件之前：空关键词空结果、不触碰磁盘；超长关键词哨兵
    #[test]
    fn search_gate_rejects_empty_and_overlong_needles_before_reading() {
        let registry = OoxmlRegistry::default();
        let empty = compare_search_impl(
            &registry,
            "ghost-a.txt",
            "ghost-b.txt",
            "",
            &plain_opts(),
            false,
            false,
        )
        .unwrap();
        assert!(
            empty.matches.is_empty() && !empty.truncated,
            "空关键词不读文件"
        );
        let err = compare_search_impl(
            &registry,
            "a",
            "b",
            &"x".repeat(257),
            &plain_opts(),
            false,
            false,
        )
        .unwrap_err();
        assert!(err.to_string().contains("CMP_SEARCH_NEEDLE"));
        assert_eq!(compare::SEARCH_HIT_CAP, 2000);
    }

    /// 非法正则显式报错（`Regex error:`，与 text_find 同哨兵），不再静默无命中
    #[test]
    fn search_invalid_regex_is_explicit_error() {
        let registry = OoxmlRegistry::default();
        let txt = temp_txt("srch-re.txt", "x\n");
        let err = compare_search_impl(
            &registry,
            &txt,
            &txt,
            "(",
            &CmpSearchOpts {
                regex: true,
                ..plain_opts()
            },
            false,
            false,
        )
        .unwrap_err();
        assert!(err.to_string().starts_with("Regex error:"), "{err}");
    }

    /// 行源与 compare_open 严格同源：Office 投影（遵守 formula / extended 口径）与探测编码
    /// 解码文本各自返回准确的 1 基行号；混合对可用；命中上限哨兵与设备路径守卫。
    /// 不能对原始字节 from_utf8_lossy——docx/xlsx 的 deflate 流与 UTF-16 / GB18030 文本都查不到。
    #[test]
    fn compare_search_uses_projection_and_detected_encoding() {
        let registry = OoxmlRegistry::default();
        // docx：投影 alpha / beta / gamma
        let docx = docx_fixture("srch.docx", "beta");
        let res = compare_search_impl(&registry, &docx, &docx, "BETA", &plain_opts(), false, false)
            .unwrap();
        assert_eq!(res.matches, vec![hit("a", 2), hit("b", 2)]);
        assert!(!res.truncated);
        // xlsx：值投影无公式原文；公式模式切换为公式原文口径（与 compare_open 同一开关）
        let mk = |f: &str, name: &str| {
            crate::ooxml::fixture(
                &[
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
                    (
                        "xl/worksheets/sheet1.xml",
                        &format!(
                            "<worksheet><sheetData><row r='1'><c r='A1'><f>{f}</f><v>2</v></c></row></sheetData></worksheet>"
                        ),
                    ),
                ],
                name,
            )
        };
        let a = mk("A1*2", "srch-fml-a.xlsx");
        let values =
            compare_search_impl(&registry, &a, &a, "A1*2", &plain_opts(), false, false).unwrap();
        assert!(
            values.matches.is_empty(),
            "值投影不含公式原文：{:?}",
            values.matches
        );
        let formulas =
            compare_search_impl(&registry, &a, &a, "A1*2", &plain_opts(), true, false).unwrap();
        assert_eq!(formulas.matches, vec![hit("a", 2), hit("b", 2)]);
        // docx 扩围：页眉附加段只在 extended 口径下参与（第 3 投影行）
        let doc_xml = "<w:document xmlns:w='w'><w:p><w:pPr><w:pStyle w:val='Heading1'/></w:pPr><w:r><w:t>标题</w:t></w:r></w:p></w:document>";
        let ext = |hdr: &str, name: &str| {
            crate::ooxml::fixture(
                &[
                    ("word/document.xml", doc_xml),
                    (
                        "word/header1.xml",
                        &format!(
                            "<w:hdr xmlns:w='w'><w:p><w:r><w:t>{hdr}</w:t></w:r></w:p></w:hdr>"
                        ),
                    ),
                ],
                name,
            )
        };
        let (ext_a, ext_b) = (
            ext("页眉A", "srch-ext-a.docx"),
            ext("页眉B", "srch-ext-b.docx"),
        );
        let base = compare_search_impl(
            &registry,
            &ext_a,
            &ext_b,
            "页眉",
            &plain_opts(),
            false,
            false,
        )
        .unwrap();
        assert!(
            base.matches.is_empty(),
            "基础投影不含页眉：{:?}",
            base.matches
        );
        let ext_res = compare_search_impl(
            &registry,
            &ext_a,
            &ext_b,
            "页眉B",
            &plain_opts(),
            false,
            true,
        )
        .unwrap();
        assert_eq!(ext_res.matches, vec![hit("b", 3)]);
        // 文本：GB18030（无 BOM，探测器判定）与 UTF-16LE/BE（BOM）解码后命中，行号 1 基
        let cn = "小猫在窗台上晒太阳，屋里屋外都很安静。\
                  这是一段足够长的中文文本，用来让编码探测器给出稳定的高置信度判断，\
                  避免启发式结果随样本长度波动。猫咪还在打盹。\n\
                  第二行没有目标词，只是普通叙述。\n";
        let gb = temp_bin(
            "srch-gb.txt",
            &crate::encoding::encode(cn, "GB18030").unwrap(),
        );
        let res =
            compare_search_impl(&registry, &gb, &gb, "猫咪", &plain_opts(), false, false).unwrap();
        assert_eq!(res.matches, vec![hit("a", 1), hit("b", 1)]);
        for (name, be) in [("srch-le.txt", false), ("srch-be.txt", true)] {
            let mut bytes = if be {
                vec![0xFE, 0xFF]
            } else {
                vec![0xFF, 0xFE]
            };
            bytes.extend(
                "cat\r\nconcatenate\r\nCAT\n"
                    .encode_utf16()
                    .flat_map(|u| if be { u.to_be_bytes() } else { u.to_le_bytes() }),
            );
            let p = temp_bin(name, &bytes);
            let res = compare_search_impl(
                &registry,
                &p,
                &p,
                "concatenate",
                &plain_opts(),
                false,
                false,
            )
            .unwrap();
            assert_eq!(res.matches, vec![hit("a", 2), hit("b", 2)], "{name}");
        }
        // 混合对：docx 投影 vs 文本
        let txt = temp_txt("srch-mix.txt", "alpha\nbeta\ngamma\n");
        let res = compare_search_impl(&registry, &docx, &txt, "GAMMA", &plain_opts(), false, false)
            .unwrap();
        assert_eq!(res.matches, vec![hit("a", 3), hit("b", 3)]);
        // 命中上限哨兵：两侧合计达 SEARCH_HIT_CAP 停止并置 truncated
        let many = temp_txt(
            "srch-many.txt",
            &"hit\n".repeat(compare::SEARCH_HIT_CAP + 100),
        );
        let res = compare_search_impl(&registry, &many, &many, "hit", &plain_opts(), false, false)
            .unwrap();
        assert_eq!(res.matches.len(), compare::SEARCH_HIT_CAP);
        assert!(res.truncated);
        // 设备路径两侧拒绝（compare_search 需有守卫）。裸设备名只在 Windows 上是设备
        //（类 Unix 上 NUL 是普通文件名）：只在 Windows 上断言
        #[cfg(windows)]
        {
            let err = compare_search_impl(&registry, "NUL", &txt, "x", &plain_opts(), false, false)
                .unwrap_err();
            assert_eq!(err.to_string(), "Device paths are not allowed");
        }
        let err = compare_search_impl(
            &registry,
            &txt,
            r"\\.\PIPE\x",
            "x",
            &plain_opts(),
            false,
            false,
        )
        .unwrap_err();
        assert!(err.to_string().contains("Device paths"));
        // 单行超上限：显式哨兵（不静默、不无界缓冲）
        let big = temp_bin(
            "srch-big.txt",
            &vec![b'a'; compare::MAX_COMPARE_LINE_BYTES + 1],
        );
        let err = compare_search_impl(&registry, &big, &txt, "a", &plain_opts(), false, false)
            .unwrap_err();
        assert_eq!(err.to_string(), "CMP_SEARCH_LINE_LIMIT:1MiB");
    }

    /// 长行块的详情按字节预算截断：窗口只按行数钳制时 2000 行 × 1MiB 可达 GB 级载荷
    #[test]
    fn compare_detail_text_side_is_bounded_by_bytes() {
        let registry = OoxmlRegistry::default();
        let dir =
            std::env::temp_dir().join(format!("ZiEdit-cmp-detail-bytes-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // 每行恰 1MiB（不超单行上限）：16 行用满预算，第 17 行超出
        let mut line = "a".repeat(compare::MAX_COMPARE_LINE_BYTES - 1);
        line.push('\n');
        let text = line.repeat(17);
        let a = dir.join("a.log");
        let b = dir.join("b.log");
        std::fs::write(&a, &text).unwrap();
        std::fs::write(&b, &text).unwrap();
        let sides = compare_detail_impl(
            &registry,
            &a.to_string_lossy(),
            &b.to_string_lossy(),
            1,
            17,
            1,
            17,
            false,
            false,
        )
        .unwrap();
        assert_eq!(sides.len(), 2);
        assert_eq!(sides[0].len(), 16, "超出字节预算的行不下发");
        assert_eq!(sides[1].len(), 16, "两侧同一口径");
        assert_eq!(sides[0][15].no, 16);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// compare_detail 纯文本分支补齐设备路径守卫；投影 / 文本取行口径不变
    #[test]
    fn compare_detail_rejects_device_paths_on_text_side() {
        let registry = OoxmlRegistry::default();
        let txt = temp_txt("det.txt", "alpha\nbeta\n");
        // 设备命名空间前缀各平台一律拒绝；裸设备名只在 Windows 上是设备
        let err =
            compare_detail_impl(&registry, r"\\.\NUL", &txt, 1, 1, 1, 1, false, false).unwrap_err();
        assert_eq!(err.to_string(), "Device paths are not allowed");
        #[cfg(windows)]
        {
            let err =
                compare_detail_impl(&registry, "NUL", &txt, 1, 1, 1, 1, false, false).unwrap_err();
            assert_eq!(err.to_string(), "Device paths are not allowed");
        }
        let docx = docx_fixture("det.docx", "beta");
        let ok = compare_detail_impl(&registry, &docx, &txt, 1, 2, 1, 2, false, false).unwrap();
        assert_eq!(ok[0][1].text, "beta");
        assert_eq!(ok[1][1].text, "beta");
    }

    fn utf16_bytes(text: &str, be: bool, bom: bool) -> Vec<u8> {
        let mut v = Vec::new();
        if bom {
            v.extend(if be { [0xFE, 0xFF] } else { [0xFF, 0xFE] });
        }
        v.extend(
            text.encode_utf16()
                .flat_map(|u| if be { u.to_be_bytes() } else { u.to_le_bytes() }),
        );
        v
    }

    /// 文本对比三条路径同源同号（UTF-16LE 带/不带 BOM、UTF-16BE；含「上」U+4E0A /「不」U+4E0D
    /// 这类码元含 0x0A/0x0D 字节的常用字）：(a) compare_open 的块按正确解码行与正确行号对齐，
    /// (b) compare_detail 相等块 / 变更块文本正确，(c) compare_search 命中行号指向视图显示的同一行，
    /// (d) 含此类字符的一行改动恰好报一个变更行。GB18030 / UTF-8 为对照（行为不变）。
    #[test]
    fn compare_text_paths_agree_on_utf16_lines() {
        let registry = OoxmlRegistry::default();
        let a_text = "甲\r\n上不\n\n不上";
        let b_text = "甲\r\n不上\n\n不上";
        let cases: [(&str, bool, bool); 4] = [
            ("UTF-16LE", false, true),
            ("UTF-16LE", false, false),
            ("UTF-16BE", true, true),
            ("UTF-8", false, false),
        ];
        for (enc, be, bom) in cases {
            let tag = format!("{enc}-{}", bom);
            let bytes = |t: &str| {
                if enc == "UTF-8" {
                    t.as_bytes().to_vec()
                } else {
                    utf16_bytes(t, be, bom)
                }
            };
            let a = temp_bin(&format!("agree-{tag}-a.txt"), &bytes(a_text));
            let b = temp_bin(&format!("agree-{tag}-b.txt"), &bytes(b_text));
            let state =
                compare::input_state(std::path::Path::new(&a), std::path::Path::new(&b)).unwrap();
            // (a) 块坐标：1 等值行、1 个 replace（第 2 行）、2 等值行；(d) 恰好一个变更行
            let opened = compare_open_text(&a, &b, state).unwrap();
            assert_eq!(opened.meta_a.lines, 4, "{tag}: 行数 = 逻辑行数");
            assert_eq!(opened.meta_a.encoding.as_str(), enc, "{tag}: 探测编码");
            let kinds: Vec<(&str, u64, u64)> = opened
                .blocks
                .iter()
                .map(|x| (x.kind.as_str(), x.a_start, x.a_end))
                .collect();
            assert_eq!(
                kinds,
                vec![("equal", 1, 1), ("replace", 2, 2), ("equal", 3, 4)],
                "{tag}"
            );
            // (b) 详情：变更块第 2 行两侧文本、相等块第 3-4 行文本（去换行）
            let det = compare_detail_impl(&registry, &a, &b, 2, 2, 2, 2, false, false).unwrap();
            assert_eq!(
                (det[0][0].no, det[0][0].text.as_str()),
                (2, "上不"),
                "{tag}"
            );
            assert_eq!(
                (det[1][0].no, det[1][0].text.as_str()),
                (2, "不上"),
                "{tag}"
            );
            let eq = compare_detail_impl(&registry, &a, &b, 3, 4, 3, 4, false, false).unwrap();
            let texts: Vec<(u64, &str)> = eq[0].iter().map(|l| (l.no, l.text.as_str())).collect();
            assert_eq!(texts, vec![(3, ""), (4, "不上")], "{tag}");
            // (c) 搜索命中行号 = 视图显示的同一行（命中行的详情文本含关键词）
            let hits = compare_search_impl(&registry, &a, &a, "不上", &plain_opts(), false, false)
                .unwrap();
            assert_eq!(hits.matches, vec![hit("a", 4), hit("b", 4)], "{tag}");
            let hits =
                compare_search_impl(&registry, &a, &a, "上", &plain_opts(), false, false).unwrap();
            assert_eq!(
                hits.matches,
                vec![hit("a", 2), hit("a", 4), hit("b", 2), hit("b", 4)],
                "{tag}"
            );
            for h in &hits.matches {
                let d = compare_detail_impl(
                    &registry, &a, &a, h.line, h.line, h.line, h.line, false, false,
                )
                .unwrap();
                assert!(
                    d[0][0].text.contains("上"),
                    "{tag}: 第 {} 行详情应含关键词",
                    h.line
                );
            }
            // 行级徽标：LE CRLF vs LF → eol；LE vs BE 同文 → encoding（UTF-16 徽标须按字符而非错位字节）
            if enc == "UTF-16LE" && bom {
                let lf = temp_bin(
                    "agree-le-lf.txt",
                    &utf16_bytes("甲\n上不\n\n不上", false, true),
                );
                let eol =
                    compare_detail_impl(&registry, &a, &lf, 1, 1, 1, 1, false, false).unwrap();
                assert_eq!(eol[0][0].line_cat.as_deref(), Some("eol"), "CRLF vs LF");
                assert_eq!(eol[0][0].text, "甲");
                let be = temp_bin("agree-be.txt", &utf16_bytes(a_text, true, true));
                let encb =
                    compare_detail_impl(&registry, &a, &be, 2, 2, 2, 2, false, false).unwrap();
                assert_eq!(
                    encb[0][0].line_cat.as_deref(),
                    Some("encoding"),
                    "LE vs BE 同文异码"
                );
                assert_eq!(encb[1][0].text, "上不");
            }
        }
        // 对照：GB18030（字节路径，行为不变）
        let a = temp_bin(
            "agree-gb-a.txt",
            &crate::encoding::encode(a_text, "GB18030").unwrap(),
        );
        let b = temp_bin(
            "agree-gb-b.txt",
            &crate::encoding::encode(b_text, "GB18030").unwrap(),
        );
        let state =
            compare::input_state(std::path::Path::new(&a), std::path::Path::new(&b)).unwrap();
        let opened = compare_open_text(&a, &b, state).unwrap();
        assert_eq!(
            opened
                .blocks
                .iter()
                .map(|x| (x.kind.as_str(), x.a_start))
                .collect::<Vec<_>>(),
            vec![("equal", 1), ("replace", 2), ("equal", 3)]
        );
        let hits =
            compare_search_impl(&registry, &a, &a, "不上", &plain_opts(), false, false).unwrap();
        assert_eq!(hits.matches, vec![hit("a", 4), hit("b", 4)]);
        // (c) 超限行：compare_detail 显式哨兵
        let big = temp_bin(
            "agree-big.txt",
            &vec![b'a'; compare::MAX_COMPARE_LINE_BYTES + 1],
        );
        let err = compare_detail_impl(&registry, &big, &big, 1, 1, 1, 1, false, false).unwrap_err();
        assert_eq!(err.to_string(), "CMP_DETAIL_LINE_LIMIT:1MiB");
    }

    /// 编码转换另存核心（同步 impl，命令薄包装）
    #[test]
    fn encode_convert_impl_gbk() {
        // 独占目录：并行用例可能共用 temp_dir 下其他名字，本用例收尾只删自己的文件
        let dir =
            std::env::temp_dir().join(format!("ZiEdit-cmp-test-enc-gbk-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("enc-utf8.txt");
        std::fs::write(&src, "中文abc".as_bytes()).unwrap();
        let dst = dir.join("enc-gbk-out.txt");
        let n = super::encode_convert_impl(&src, &dst, "GBK").unwrap();
        assert_eq!(n, 7); // GBK：中文=4 字节 + abc
        assert_eq!(
            std::fs::read(&dst).unwrap(),
            [0xD6, 0xD0, 0xCE, 0xC4, b'a', b'b', b'c']
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 转存到 UTF-32：按目标端序写 4 字节码元并补上 BOM——不带 BOM 的 UTF-32 重新打开时探测判不出端序。
    #[test]
    fn encode_convert_impl_utf32_writes_bom() {
        // 独占目录：本用例收尾时整目录删除，不能与并行用例共用 ZiEdit-cmp-test（会删掉别人的源文件）
        let dir = std::env::temp_dir().join("ZiEdit-cmp-test-enc-utf32");
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("enc-src-utf8.txt");
        std::fs::write(&src, "中文a".as_bytes()).unwrap();
        for (name, bom) in [
            ("UTF-32LE", [0xFFu8, 0xFE, 0x00, 0x00]),
            ("UTF-32BE", [0x00u8, 0x00, 0xFE, 0xFF]),
        ] {
            let dst = dir.join(format!("enc-{}.txt", name.to_ascii_lowercase()));
            let n = super::encode_convert_impl(&src, &dst, name).unwrap();
            assert_eq!(n, 4 + 3 * 4, "{name}: BOM + 3 个码元");
            let saved = std::fs::read(&dst).unwrap();
            assert!(saved.starts_with(&bom), "{name}: 必须带 BOM");
            assert_eq!(
                crate::encoding::decode(&saved, name),
                ("中文a".to_string(), false),
                "{name}"
            );
            let _ = std::fs::remove_file(&dst);
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// 有损打开裁决：源字节解不出来（孤立代理码位 + 尾部残字节）的文件打开登记后，
    /// 只改一行再普通保存必须被拒绝、原始字节一字不变；干净的 UTF-32 对照文件照常保存。
    #[test]
    fn lossy_open_blocks_in_place_save() {
        let dir =
            std::env::temp_dir().join(format!("ZiEdit-cmp-lossy-save-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let unit = |u: u32| u.to_le_bytes();
        // 损坏源：BOM + 0xD800（孤立代理 → U+FFFD）+ 'a' + 2 字节残尾
        let mut lossy = BOM32LE.to_vec();
        lossy.extend_from_slice(&unit(0xD800));
        lossy.extend_from_slice(&unit(b'a' as u32));
        lossy.extend_from_slice(&[0x41, 0x00]);
        let lossy_path = dir.join("lossy.txt");
        std::fs::write(&lossy_path, &lossy).unwrap();
        let (text, had_errors) = crate::encoding::decode(&lossy, "UTF-32LE");
        assert!(had_errors, "损坏源必须报有损");
        assert!(text.contains('\u{FFFD}'));
        crate::encoding::register_lossy_open(&lossy_path);
        let err = crate::commands::misc::text_save_impl(
            lossy_path.to_str().unwrap(),
            "只改了这一行".to_string(),
            "UTF-32LE",
            None,
            None,
            None,
        )
        .unwrap_err();
        assert!(
            err.to_string()
                .starts_with(crate::commands::misc::LOSSY_DECODE_SAVE_MESSAGE)
        );
        assert_eq!(
            std::fs::read(&lossy_path).unwrap(),
            lossy,
            "被拒的保存不得动原始字节"
        );
        // 清登记（模拟另存后重开干净文件）后可以保存：对照证明拒绝来自登记裁决而非编码本身
        crate::encoding::clear_lossy_open(&lossy_path);
        let stat = crate::commands::misc::text_save_impl(
            lossy_path.to_str().unwrap(),
            "只改了这一行".to_string(),
            "UTF-32LE",
            None,
            None,
            None,
        )
        .unwrap();
        assert_eq!(stat.len, 4 + 6 * 4, "BOM + 6 个码元");

        // 对照：干净 UTF-32 文件不受裁决影响
        let clean_path = dir.join("clean.txt");
        let mut clean = BOM32LE.to_vec();
        clean.extend_from_slice(&unit(b'a' as u32));
        clean.extend_from_slice(&unit(0x0A));
        std::fs::write(&clean_path, &clean).unwrap();
        crate::commands::misc::text_save_impl(
            clean_path.to_str().unwrap(),
            "b\n".to_string(),
            "UTF-32LE",
            None,
            None,
            None,
        )
        .unwrap();
        assert_eq!(
            std::fs::read(&clean_path).unwrap(),
            clean[..4]
                .iter()
                .copied()
                .chain(unit(b'b' as u32))
                .chain(unit(0x0A))
                .collect::<Vec<u8>>(),
            "干净文件正常写回（保留 BOM）"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// 规范化另存拒绝有损解码的来源：目标文件不得被创建。
    #[test]
    fn normalize_save_rejects_lossy_source() {
        let dir =
            std::env::temp_dir().join(format!("ZiEdit-cmp-lossy-norm-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut src = BOM32LE.to_vec();
        src.extend_from_slice(&0xD800_u32.to_le_bytes());
        let src_path = dir.join("src.txt");
        std::fs::write(&src_path, &src).unwrap();
        let dst = dir.join("dst.txt");
        let err = super::normalize_save_impl(
            src_path.to_str().unwrap(),
            dst.to_str().unwrap(),
            &compare::NormalizeOpts {
                strip_bom: false,
                nfc: false,
                newline: None,
                full_to_half: false,
            },
            None,
        )
        .unwrap_err();
        assert!(
            err.to_string()
                .starts_with(crate::commands::misc::LOSSY_DECODE_SAVE_MESSAGE)
        );
        assert!(!dst.exists(), "拒绝后不得落盘");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// 编码转换只消费一次文件签名：正文自身的 U+FEFF 是内容，转换后仍在
    /// （此前 trim_start_matches 会把连续前导 U+FEFF 全部删掉）。
    #[test]
    fn encode_convert_keeps_body_feff() {
        let dir = std::env::temp_dir().join(format!("ZiEdit-cmp-feff-conv-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("src.txt");
        // 原文件 = UTF-8 BOM + 正文 U+FEFF + 'A'
        let original: Vec<u8> = b"\xEF\xBB\xBF"
            .iter()
            .copied()
            .chain("\u{FEFF}A".as_bytes().iter().copied())
            .collect();
        std::fs::write(&src, &original).unwrap();
        let dst = dir.join("dst.txt");
        super::encode_convert_impl(&src, &dst, "UTF-16LE").unwrap();
        // UTF-16LE：文件 BOM + 正文 U+FEFF + 'A'
        assert_eq!(
            std::fs::read(&dst).unwrap(),
            [0xFF, 0xFE, 0xFF, 0xFE, 0x41, 0x00]
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
