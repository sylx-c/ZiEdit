use super::*;

/// 行锚点（compare 语义：按 [`LineCodec`] 切行，`\n` / `\r\n` / lone `\r` 都是行界；与通用文本查看
/// 的行界一致，但 UTF-16 按码元对齐、锚点需落在码元边界，故独立维护）。
#[derive(Debug, Clone, Copy)]
pub(super) struct NlAnchor {
    /// 该行起始的字节偏移（UTF-16 下恒在码元边界）
    pub(super) offset: u64,
    /// 该行的 0 基行号（= 此前出现的换行数）
    pub(super) line: u64,
}

pub(super) struct NlIndex {
    pub(super) anchors: Vec<NlAnchor>,
}

const ANCHOR_STRIDE: u64 = 4 * 1024;

/// 原始字节 `buf`（首字节全局偏移 `g`）是否以换行开头：字节路径 `0x0A`（1 字节）；
/// UTF-16 偶数偏移处的换行码元（2 字节）。不解码，任何编码都只是模式匹配。
pub(super) fn newline_at(codec: LineCodec, buf: &[u8], g: u64) -> Option<usize> {
    match codec {
        LineCodec::Byte => (buf.first() == Some(&b'\n')).then_some(1),
        LineCodec::Utf16 { big_endian } => {
            if !g.is_multiple_of(2) || buf.len() < 2 {
                return None;
            }
            let unit: &[u8] = if big_endian { b"\x00\x0A" } else { b"\x0A\x00" };
            (buf[..2] == *unit).then_some(2)
        }
    }
}

/// 顺序扫描构建行锚点（每 4KB 至多一个，首次 detail 调用 O(file) 一次）。原始字节模式扫描，
/// 不解码；UTF-16 按 2 字节码元对齐匹配行界，锚点落在码元边界（无悬垂字节，可从锚点
/// 用全新解码器续扫）。
fn build_nl_index(path: &Path, codec: LineCodec) -> std::io::Result<NlIndex> {
    let f = File::open(path)?;
    let mut r = BufReader::with_capacity(1024 * 1024, f);
    let mut anchors = Vec::new();
    let mut lines: u64 = 0;
    let mut pos: u64 = 0;
    let mut next_anchor: u64 = 0;
    // 上一批批尾的回车：是 CRLF 还是 lone `\r`，看下一批的首字节（码元）
    let mut pending_cr = false;
    loop {
        let buf = r.fill_buf()?;
        if buf.is_empty() {
            break;
        }
        let mut i = 0usize;
        if pending_cr {
            pending_cr = false;
            lines += 1;
            // 回车之后紧跟换行：行界多占这一处；否则那一行到回车为止
            i = newline_at(codec, buf, pos).unwrap_or(0);
            let line_start = pos + i as u64;
            if line_start >= next_anchor {
                anchors.push(NlAnchor {
                    offset: line_start,
                    line: lines,
                });
                next_anchor = line_start + ANCHOR_STRIDE;
            }
        }
        while i < buf.len() {
            match terminator_at(codec, buf, i, pos) {
                Hit::Len(n) => {
                    lines += 1;
                    let line_start = pos + i as u64 + n as u64;
                    if line_start >= next_anchor {
                        anchors.push(NlAnchor {
                            offset: line_start,
                            line: lines,
                        });
                        next_anchor = line_start + ANCHOR_STRIDE;
                    }
                    i += n;
                }
                // 批尾的回车：连它一起留给下一批判定
                Hit::Pending => {
                    i += codec.unit();
                    pending_cr = true;
                }
                Hit::No => i += 1,
            }
        }
        let consumed = if codec.unit() == 2 && buf.len() % 2 == 1 && buf.len() > 1 {
            buf.len() - 1
        } else {
            buf.len()
        };
        pos += consumed as u64;
        r.consume(consumed);
    }
    Ok(NlIndex { anchors })
}

/// 行锚点缓存：`(path, len, mtime, codec)` LRU（容量 8）——滚动详情不再每屏从文件头
/// 线性重扫（首次 O(file) 建锚点，之后 O(窗口+4KB)；外部修改自动失效）
type NlIndexCache = crate::encoding::ProbeLru<(crate::encoding::ProbeKey, LineCodec), Arc<NlIndex>>;
fn nl_index_cache() -> &'static Mutex<NlIndexCache> {
    static CACHE: OnceLock<Mutex<NlIndexCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(crate::encoding::ProbeLru::new(8)))
}

pub(super) fn nl_index_cached(path: &Path, codec: LineCodec) -> std::io::Result<Arc<NlIndex>> {
    let key = (crate::encoding::probe_key(path)?, codec);
    if let Ok(mut cache) = nl_index_cache().lock()
        && let Some(hit) = cache.get(&key)
    {
        return Ok(hit.clone());
    }
    let idx = Arc::new(build_nl_index(path, codec)?);
    if let Ok(mut cache) = nl_index_cache().lock() {
        cache.put(key, idx.clone());
    }
    Ok(idx)
}

/// 窗口取行错误：I/O 原样透传（命令层按既有口径包装 `Read failed: …`）；
/// 单行超过 [`MAX_COMPARE_LINE_BYTES`] 为显式哨兵（不静默截断、不无界缓冲）。
#[derive(Debug)]
pub enum ReadLinesError {
    Io(std::io::Error),
    LineLimit,
}

impl From<std::io::Error> for ReadLinesError {
    fn from(e: std::io::Error) -> Self {
        ReadLinesError::Io(e)
    }
}

impl std::fmt::Display for ReadLinesError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ReadLinesError::Io(e) => write!(f, "{e}"),
            ReadLinesError::LineLimit => write!(f, "CMP_DETAIL_LINE_LIMIT:1MiB"),
        }
    }
}

/// 取指定行区间 [from,to]（1 基含端点）的原始行（含行尾字节 / 码元：`\n`、`\r\n` 或 lone `\r`；
/// UTF-16 为码元对齐的精确行字节，首行含 BOM）。走锚点缓存 + file_engine 64KiB 块缓存：
/// 滚动详情不再每屏 O(file) 头部重扫；原始字节模式扫描，不解码。单行超过
/// [`MAX_COMPARE_LINE_BYTES`] 返回 [`ReadLinesError::LineLimit`]；窗口之前的超限行只跳过不缓冲。
/// 窗口内累计行字节达 [`DETAIL_BYTE_BUDGET`] 即停止，返回短窗口（调用方对缺失行按缺失语义处理）。
pub fn read_lines_raw(
    path: &Path,
    from: u64,
    to: u64,
    enc_name: &str,
) -> Result<Vec<Vec<u8>>, ReadLinesError> {
    use crate::file_engine::{CHUNK, ChunkCache};
    let codec = line_codec_of(enc_name);
    let index = nl_index_cached(path, codec)?;
    let mut cache = ChunkCache::open(path)?;
    // 空侧 / 反向窗口（insert / delete 块缺省侧的 0/0 坐标）就是空窗口：钳到第 1 行再读会多出一行，
    // 被当成缺省侧的内容参与配对与显示
    if from == 0 || to < from {
        return Ok(Vec::new());
    }
    let want = (to - from + 1).min(DETAIL_WINDOW);
    // 二分定位 ≤ from-1 的最后锚点，从锚点顺序扫换行
    let (mut line, mut pos) = (0u64, 0u64);
    {
        let anchors = &index.anchors;
        let target = from - 1;
        let mut lo = 0usize;
        let mut hi = anchors.len();
        while lo < hi {
            let mid = (lo + hi) / 2;
            if anchors[mid].line <= target {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        if lo > 0 {
            line = anchors[lo - 1].line;
            pos = anchors[lo - 1].offset;
        }
    }
    let len = cache.len();
    let mut out: Vec<Vec<u8>> = Vec::new();
    let mut cur: Vec<u8> = Vec::new();
    // 窗口内已收行字节（字节预算：长行块一次详情的峰值有界）
    let mut budget = 0usize;
    // 窗口之前的行不缓冲（超限行也只跳过）；窗口内的行超过上限显式报错
    let mut discarding = false;
    // 上一块块尾的回车：是 CRLF 还是 lone `\r`，看下一块的首字节（码元）
    let mut pending_cr = false;
    // 一行到齐：窗口内收行，窗口前丢弃后接着数。返回 false 表示扫描到此为止（行数够了，或预算耗尽）
    let close_line = |out: &mut Vec<Vec<u8>>,
                      cur: &mut Vec<u8>,
                      budget: &mut usize,
                      line: &mut u64,
                      discarding: &mut bool|
     -> Result<bool, ReadLinesError> {
        if *line + 1 >= from {
            if cur.len() > MAX_COMPARE_LINE_BYTES {
                return Err(ReadLinesError::LineLimit);
            }
            // 窗口内单行超限仍按 LineLimit 报错；预算耗尽则收下当前行后停止（短窗口）
            if *budget + cur.len() > DETAIL_BYTE_BUDGET {
                return Ok(false);
            }
            *budget += cur.len();
            out.push(std::mem::take(cur));
            if out.len() as u64 >= want {
                return Ok(false);
            }
        } else {
            cur.clear();
            *discarding = false;
        }
        *line += 1;
        Ok(true)
    };
    'scan: while pos < len && out.len() < want as usize {
        let idx = pos / CHUNK as u64;
        let chunk = cache.read_chunk(idx)?;
        let base = idx * CHUNK as u64;
        let mut i = (pos - base) as usize;
        // 上一块块尾的回车：紧跟换行则并进这一行的行尾，否则那一行到回车为止
        if pending_cr {
            pending_cr = false;
            let tail = newline_at(codec, &chunk[i..], base + i as u64).unwrap_or(0);
            if !discarding {
                cur.extend_from_slice(&chunk[i..i + tail]);
            }
            i += tail;
            if !close_line(&mut out, &mut cur, &mut budget, &mut line, &mut discarding)? {
                break 'scan;
            }
        }
        while i < chunk.len() {
            let hit = match terminator_at(codec, &chunk, i, base) {
                Hit::Len(n) => Some(n),
                // 块尾的回车：先收下，换行半边留到下一块定，这一行暂不收
                Hit::Pending => {
                    pending_cr = true;
                    Some(codec.unit())
                }
                Hit::No => None,
            };
            let n = hit.unwrap_or(1);
            if !discarding {
                cur.extend_from_slice(&chunk[i..i + n]);
            }
            i += n;
            if hit.is_some() && !pending_cr {
                if !close_line(&mut out, &mut cur, &mut budget, &mut line, &mut discarding)? {
                    break 'scan;
                }
            } else if hit.is_none() && !discarding && cur.len() > MAX_COMPARE_LINE_BYTES {
                if line + 1 >= from {
                    return Err(ReadLinesError::LineLimit);
                }
                // 窗口之前的超限行：丢弃已缓冲部分，只数换行不再累积
                discarding = true;
                cur = Vec::new();
            }
        }
        pos = base + i as u64;
    }
    // 末行无行界（或以块尾的 lone `\r` 收尾）且落在区间内
    if out.len() < want as usize && !cur.is_empty() && line + 1 >= from {
        if cur.len() > MAX_COMPARE_LINE_BYTES {
            return Err(ReadLinesError::LineLimit);
        }
        if budget + cur.len() > DETAIL_BYTE_BUDGET {
            return Ok(out);
        }
        out.push(cur);
    }
    Ok(out)
}
