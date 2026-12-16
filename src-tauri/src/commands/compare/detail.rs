use super::*;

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
