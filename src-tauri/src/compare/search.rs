use super::*;

// ---- 对比全文搜索（引擎：匹配判决 / 有界累计 / 流式解码行源）----

/// 命中累计上限哨兵：两侧合计达此数即停止扫描并置 `truncated`（显式告知，不静默截断）
pub const SEARCH_HIT_CAP: usize = 2_000;
/// 关键词长度上限（字符数）：超长返回哨兵 `CMP_SEARCH_NEEDLE`（正则编译开销有界）
pub const SEARCH_NEEDLE_MAX_CHARS: usize = 256;

/// 行文本匹配选项（对比全文搜索 IPC 契约：`caseSensitive` / `wholeWord` / `regex`）
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchOpts {
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub whole_word: bool,
    #[serde(default)]
    pub regex: bool,
}

/// 命中行号（1 基）+ 上限哨兵
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LineMatches {
    pub lines: Vec<u64>,
    pub truncated: bool,
}

/// 关键词门禁（命令层在读取任何文件之前调用）：空关键词 → `Some(空结果)`；
/// 超长 → `Err("CMP_SEARCH_NEEDLE")`；否则 `None`（继续搜索）。
pub fn search_needle_gate(needle: &str) -> Result<Option<LineMatches>, String> {
    if needle.is_empty() {
        return Ok(Some(LineMatches::default()));
    }
    if needle.chars().count() > SEARCH_NEEDLE_MAX_CHARS {
        return Err("CMP_SEARCH_NEEDLE".into());
    }
    Ok(None)
}

/// 编译一次、逐行判定的行匹配器。大小写 / 全词 / 正则三口径与文本查看态查找同一判决点
/// （[`crate::file_engine::text_match::find_all_in`]）：全词边界按 Unicode 字母数字 + `_`，
/// CJK 表意文字属词字符（"猫" 全词不命中 "小猫咪"，与前端快照对比查找同一口径）；
/// 正则 + 全词同样按该词边界过滤每个正则命中。
/// 非法正则显式报错 `Regex error: <原因>`（与 text_find 同一哨兵），不退化为静默无命中。
pub struct LineMatcher {
    re: Option<regex::Regex>,
    needle: String,
    case_sensitive: bool,
    whole_word: bool,
}

impl LineMatcher {
    pub fn new(needle: &str, opts: &SearchOpts) -> Result<Self, String> {
        let re = if opts.regex {
            Some(
                regex::RegexBuilder::new(needle)
                    .case_insensitive(!opts.case_sensitive)
                    .build()
                    .map_err(|e| format!("Regex error: {e}"))?,
            )
        } else {
            None
        };
        Ok(Self {
            re,
            needle: needle.to_string(),
            case_sensitive: opts.case_sensitive,
            whole_word: opts.whole_word,
        })
    }

    pub fn is_match(&self, line: &str) -> bool {
        !crate::file_engine::text_match::find_all_in(
            line,
            self.re.as_ref(),
            &self.needle,
            self.case_sensitive,
            self.whole_word,
        )
        .is_empty()
    }
}

/// 纯函数：在 (1 基行号, 解码文本) 序列上匹配，返回命中行号；命中累计达 `cap` 后再遇命中
/// 即停止消费行源并置 `truncated`（显式哨兵，不静默截断）。行源以 Fallible 迭代器供给：
/// 文本侧流式解码（不整文件驻留），Office 侧为投影切片借用；行源错误原样透传。
pub fn search_lines<'a, I, E>(lines: I, matcher: &LineMatcher, cap: usize) -> Result<LineMatches, E>
where
    I: IntoIterator<Item = Result<(u64, std::borrow::Cow<'a, str>), E>>,
{
    let mut out = LineMatches::default();
    for item in lines {
        let (no, text) = item?;
        if matcher.is_match(&text) {
            if out.lines.len() >= cap {
                out.truncated = true;
                return Ok(out);
            }
            out.lines.push(no);
        }
    }
    Ok(out)
}

/// 行源错误：I/O 原样透传（命令层按既有口径包装 `Read failed: …`）；
/// 单行超过 [`MAX_COMPARE_LINE_BYTES`] 为显式哨兵（不静默截断、不无界缓冲）。
#[derive(Debug)]
pub enum SearchError {
    Io(std::io::Error),
    LineLimit,
}

impl From<std::io::Error> for SearchError {
    fn from(e: std::io::Error) -> Self {
        SearchError::Io(e)
    }
}

impl std::fmt::Display for SearchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SearchError::Io(e) => write!(f, "{e}"),
            SearchError::LineLimit => write!(f, "CMP_SEARCH_LINE_LIMIT:1MiB"),
        }
    }
}

/// 流式解码文本行源（compare 行号口径，与 [`hash_lines`] / [`read_lines_raw`] 经同一
/// [`LineScanner`] 判行界；顺序读、单行受 [`MAX_COMPARE_LINE_BYTES`] 约束，超限显式哨兵）。
/// 开头 BOM 不进首行。
pub struct DecodedLines {
    scanner: LineScanner<BufReader<File>>,
}

impl DecodedLines {
    pub fn new(path: &Path, enc_name: &str) -> std::io::Result<Self> {
        let f = File::open(path)?;
        Ok(Self {
            scanner: LineScanner::new(BufReader::with_capacity(1024 * 1024, f), enc_name),
        })
    }
}

impl Iterator for DecodedLines {
    type Item = Result<(u64, String), SearchError>;

    fn next(&mut self) -> Option<Self::Item> {
        match self.scanner.next_line() {
            Ok(None) => None,
            Ok(Some(line)) => Some(Ok((line.no, line.text.to_string()))),
            Err(e) => Some(Err(e)),
        }
    }
}
