use super::*;

/// 流式哈希整文件（按行）；返回每行哈希与元信息。行界经 [`LineScanner`]（字节路径
/// 成本不变：片段读取 + 解码 + 两个哈希；UTF-16 按解码文本流切行）。
/// 单行超过 MAX_COMPARE_LINE_BYTES 时返回 `(已收集, cap + 1)` 由调用方降级（既有语义）。
pub fn hash_lines(path: &Path, enc_name: &str, cap: u64) -> std::io::Result<(Vec<LineHash>, u64)> {
    let f = File::open(path)?;
    let mut sc = LineScanner::new(BufReader::with_capacity(1024 * 1024, f), enc_name);
    let mut out = Vec::new();
    let mut total: u64 = 0;
    loop {
        let line = match sc.next_line() {
            Ok(None) => break,
            Err(SearchError::LineLimit) => return Ok((out, cap.saturating_add(1))),
            Err(SearchError::Io(e)) => return Err(e),
            Ok(Some(line)) => line,
        };
        total += 1;
        if total > cap {
            // 上限保护：超 cap 停止收集（调用方改走降级）
            return Ok((out, total));
        }
        out.push(LineHash {
            byte: hash_of(line.raw),
            text: hash_of(line.text),
        });
        if total.is_multiple_of(262_144) {
            out.reserve(262_144);
        }
    }
    Ok((out, total))
}

/// 降级窗口对比结果：每窗口哈希 + 每窗口行号区间 `(首行, 末行)`（1 基）
pub type WindowHashLines = (Vec<LineHash>, Vec<(u64, u64)>);

/// 降级路径：按 4KB 窗口哈希（字节/文本），块级对比。
/// 同时返回每个窗口的**行号区间** `(首行, 末行)`（1 基，与该窗口字节区间相交的行）——
/// 降级块的 a/b 坐标是窗口号，而前端契约（textLines/compareDetail 按行号拉取）需要行号，
/// 调用方用 [`window_blocks_to_lines`] 做块→行映射（不能把块号当行号应答；
/// 采样降级路径行数极大，映射必须精确）。
/// 窗口按精确 4KB 边界填满读（read_full），保证窗口号 ↔ 字节偏移对齐；行界按 [`LineCodec`]
/// 判定（UTF-16 换行码元必落在偶数偏移、不跨 4KB 边界），与行级路径同号。
pub fn hash_windows(path: &Path, enc_name: &str) -> std::io::Result<WindowHashLines> {
    let f = File::open(path)?;
    let mut r = BufReader::with_capacity(64 * 1024, f);
    let codec = line_codec_of(enc_name);
    let mut out = Vec::new();
    let mut lines = Vec::new();
    let mut buf = vec![0u8; 4096];
    let mut nl_before: u64 = 0;
    let mut pos: u64 = 0;
    // 上一窗窗尾的回车：本窗以换行起头则它与回车是同一个行界（CRLF），不另计
    let mut pending_cr = false;
    loop {
        let n = read_full(&mut r, &mut buf)?;
        if n == 0 {
            break;
        }
        let chunk = &buf[..n];
        // 本窗行界的（起点, 长度）：`\n`、`\r\n`、lone `\r`；窗尾回车的长度未定，按一个码元计
        let mut spans: Vec<(usize, usize)> = Vec::new();
        let mut cr_tail = false;
        let mut i = 0usize;
        if pending_cr {
            pending_cr = false;
            if let Some(unit) = newline_at(codec, chunk, pos) {
                i = unit;
                cr_tail = true;
            }
        }
        while i < chunk.len() {
            match terminator_at(codec, chunk, i, pos) {
                Hit::Len(k) => {
                    spans.push((i, k));
                    i += k;
                }
                Hit::Pending => {
                    spans.push((i, codec.unit()));
                    pending_cr = true;
                    break;
                }
                Hit::No => i += 1,
            }
        }
        let nl_inside = spans.len() as u64;
        // 窗口以 CRLF 的换行半边起头：那个行界收掉的上一行也落在本窗里
        let first = nl_before + u64::from(!cr_tail);
        // 窗口内最后一个行界之后仍有字节（或整窗无行界）：这些字节属于一条延伸到
        // 下一窗口的行，该行也与此窗口相交 → 末行 +1；窗口恰以行界结尾则不加。
        let trailing = match spans.last() {
            Some(&(p, k)) => p + k < n,
            None => true,
        };
        let last = nl_before + nl_inside + u64::from(trailing);
        let (text, _) = encoding::decode(chunk, enc_name);
        out.push(LineHash {
            byte: hash_of(chunk),
            text: hash_of(text.trim_end_matches(['\n', '\r'])),
        });
        lines.push((first, last));
        nl_before += nl_inside;
        pos += n as u64;
        if n < buf.len() {
            break; // EOF 尾窗
        }
    }
    Ok((out, lines))
}

/// 循环填满读：窗口必须精确对齐 4KB 边界（BufReader::read 可能短读，直接当窗口会错位）
fn read_full(r: &mut impl Read, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut filled = 0;
    while filled < buf.len() {
        let n = r.read(&mut buf[filled..])?;
        if n == 0 {
            break;
        }
        filled += n;
    }
    Ok(filled)
}

/// 降级块坐标（4KB 窗口号，1 基）→ 行号区间。块级近似：窗口边界切进某行时该行
/// 与相邻两块都相交（±1 行跨界重叠），对降级（块级）展示语义可接受。
pub fn window_blocks_to_lines(
    mut blocks: Vec<Block>,
    la: &[(u64, u64)],
    lb: &[(u64, u64)],
) -> Vec<Block> {
    let map = |start: u64, end: u64, lines: &[(u64, u64)]| -> Option<(u64, u64)> {
        let (s, e) = (start as usize, end as usize);
        (s >= 1 && e >= s && e <= lines.len()).then(|| (lines[s - 1].0, lines[e - 1].1))
    };
    for blk in &mut blocks {
        if let Some((s, e)) = map(blk.a_start, blk.a_end, la) {
            blk.a_start = s;
            blk.a_end = e;
        }
        if let Some((s, e)) = map(blk.b_start, blk.b_end, lb) {
            blk.b_start = s;
            blk.b_end = e;
        }
    }
    blocks
}

/// 对齐块（1 基，含端点）
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Block {
    pub kind: String, // equal | replace | delete | insert
    pub a_start: u64,
    pub a_end: u64,
    pub b_start: u64,
    pub b_end: u64,
    /// A/B 侧每行前进宽度（1/100 em）。只挂在非相等块上；预算用尽则缺省。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub aw: Option<Vec<u32>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bw: Option<Vec<u32>>,
}

/// 哈希序列 → 对齐块序列。
/// 直接以 `&[LineHash]` 喂 similar（LineHash: Eq+Hash+Ord），不再物化 16 字节串数组
/// 与引用切片两层中间 Vec（否则每侧 2 份、共 4 份临时分配）。
/// 带 DIFF_DEADLINE 兜底：超时得到非最小但合法的 diff（见 DIFF_DEADLINE 注释）。
pub fn diff_hashes(a: &[LineHash], b: &[LineHash]) -> Vec<Block> {
    let ops =
        capture_diff_slices_deadline(Algorithm::Myers, a, b, Some(Instant::now() + DIFF_DEADLINE));
    let mut out = Vec::new();
    for op in &ops {
        let blk = match op.tag() {
            similar::DiffTag::Equal => Block {
                kind: "equal".into(),
                a_start: op.old_range().start as u64 + 1,
                a_end: op.old_range().end as u64,
                b_start: op.new_range().start as u64 + 1,
                b_end: op.new_range().end as u64,
                aw: None,
                bw: None,
            },
            similar::DiffTag::Replace => Block {
                kind: "replace".into(),
                a_start: op.old_range().start as u64 + 1,
                a_end: op.old_range().end as u64,
                b_start: op.new_range().start as u64 + 1,
                b_end: op.new_range().end as u64,
                aw: None,
                bw: None,
            },
            similar::DiffTag::Delete => Block {
                kind: "delete".into(),
                a_start: op.old_range().start as u64 + 1,
                a_end: op.old_range().end as u64,
                b_start: 0,
                b_end: 0,
                aw: None,
                bw: None,
            },
            similar::DiffTag::Insert => Block {
                kind: "insert".into(),
                a_start: 0,
                a_end: 0,
                b_start: op.new_range().start as u64 + 1,
                b_end: op.new_range().end as u64,
                aw: None,
                bw: None,
            },
        };
        out.push(blk);
    }
    out
}

// ---- 采样预检 ----

/// 采样预检参数：每侧等距采 ≤1 万个行哈希，命中率 <15% 判「整体改写型」。
pub const SAMPLE_MAX: usize = 10_000;
pub const SAMPLE_MATCH_FLOOR: f64 = 0.15;
/// 预检只对大输入启用：小文件 Myers 本就毫秒级，保持既有行级结果（含 enc_marks）零变化。
pub const SAMPLE_PRECHECK_MIN_LINES: usize = 100_000;

/// 估算 a 侧采样行哈希在 b 侧的**成员**命中率（位置无关）：
/// 对 b 侧**全量**行哈希建排序成员表，a 侧按步长采样后二分查成员。
/// 不能两侧同下标步进——B 开头插入一行即全错位，99% 相似的文件会被误判为 0。
/// 翻译改写/完全不同文件 → ≈0；插入/删除/局部修改 → 接近未改部分占比（位置无关）。
/// 两侧任一为空返回 1.0（空侧 diff 是平凡全增/全删，不触发降级）。
/// 同内容同判定：纯函数、无时间依赖（确定性降级路由依赖此性质）。
pub fn sample_match_rate(a: &[LineHash], b: &[LineHash]) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 1.0;
    }
    let sa = (a.len() / SAMPLE_MAX).max(1);
    // b 全量排序副本（排序+二分，比 HashSet 省每条目开销；b 本就存在，内存翻倍可控）
    let mut sorted: Vec<LineHash> = b.to_vec();
    sorted.sort_unstable();
    sorted.dedup();
    let sampled = a.len().div_ceil(sa);
    let hits = a
        .iter()
        .step_by(sa)
        .filter(|h| sorted.binary_search(h).is_ok())
        .count();
    hits as f64 / sampled as f64
}

/// 全量行 diff 前的降级判决：大输入（任一侧 ≥10 万行）且采样命中率 <15% 时
/// 直接走既有 hash_windows 有界降级路径。判据（经验值）与理由：
/// Myers 复杂度 O((N+M)·D)，D ≈ 不匹配行数；命中率 <15% 意味着两侧几乎没有
/// 公共行（整体改写型输入），全量行 diff 是 O(N·M) 级灾难，而块级降级结果仍完整可用。
/// 500 万行阈值与降级语义不变；此为额外的采样预检。
pub fn should_degrade(a: &[LineHash], b: &[LineHash]) -> bool {
    if a.len() < SAMPLE_PRECHECK_MIN_LINES && b.len() < SAMPLE_PRECHECK_MIN_LINES {
        return false;
    }
    sample_match_rate(a, b) < SAMPLE_MATCH_FLOOR
}

/// 行级类别：解码文本相同但字节不同时，区分"编码差异"与"行尾差异"
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LineCat {
    /// 行尾差异：去掉换行符后字节完全一致（LF/CRLF/CR）
    Eol,
    /// 编码差异：去掉换行符后字节仍不同（如 UTF-8 vs GBK）
    Encoding,
}

/// 原始行字节 → 行类别（detail 路径逐行调用）
pub fn line_category(raw_a: &[u8], raw_b: &[u8]) -> LineCat {
    let ta = raw_a.strip_suffix(b"\n").unwrap_or(raw_a);
    let ta = ta.strip_suffix(b"\r").unwrap_or(ta);
    let tb = raw_b.strip_suffix(b"\n").unwrap_or(raw_b);
    let tb = tb.strip_suffix(b"\r").unwrap_or(tb);
    if ta == tb {
        LineCat::Eol
    } else {
        LineCat::Encoding
    }
}

/// 行级徽标判决（单一判决点）：**解码文本相同而原始字节不同**（行尾/编码差异）
/// 才给出行类别；文本本身不同 = 内容差异（行内 span 已按六类分类），不打「编码/EOL」行级徽标。
/// 不能对窗口内全部配对行无条件调 line_category：凡文本有变的行都会被误标 Encoding。
/// 行尾按各自编码剥离（[`strip_line_terminator`]）：字节路径与 [`line_category`] 逐字节同口径；
/// UTF-16 剥码元后比较内容字节——LE 的 CRLF vs LF 判 Eol、LE vs BE 同文判 Encoding（不能按错位
/// 字节比较，否则 UTF-16 徽标无意义）。
pub fn detail_line_cat(
    text_a: &str,
    text_b: &str,
    raw_a: &[u8],
    raw_b: &[u8],
    enc_a: &str,
    enc_b: &str,
) -> Option<LineCat> {
    if text_a != text_b || raw_a == raw_b {
        return None;
    }
    Some(
        if strip_line_terminator(raw_a, enc_a) == strip_line_terminator(raw_b, enc_b) {
            LineCat::Eol
        } else {
            LineCat::Encoding
        },
    )
}
