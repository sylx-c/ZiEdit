//! Frozen memory-vs-disk text comparison sessions.
//!
//! The registry owns only frozen UTF-8/LF strings. Hashing and diff scratch data
//! are scoped to `open`; detail and equal-block reads never touch the filesystem.

use std::collections::{HashMap, VecDeque};
use std::io::Read;
use std::path::Path;
use std::sync::{Arc, Mutex};

use crate::compare::detect::{self, SpanText};
use crate::compare::{self, Block, LineHash};
use crate::encoding;

pub const SNAPSHOT_TEXT_LIMIT: usize = 10 * 1024 * 1024;
pub const SNAPSHOT_SESSION_CAP: usize = 4;
pub const SNAPSHOT_LINE_WINDOW: u64 = compare::DETAIL_WINDOW;

#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotOpenOpts {
    pub a_label: Option<String>,
    pub b_label: Option<String>,
    pub encoding_name: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotMeta {
    /// Empty for the in-memory side: it has no navigable path.
    pub path: String,
    pub label: String,
    pub encoding: String,
    pub bom: &'static str,
    pub eol: &'static str,
    pub lines: u64,
    pub len: u64,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotOpenResult {
    pub session_id: String,
    pub binary: bool,
    /// Frozen sessions deliberately have no live-input polling baseline.
    pub input_state: Option<compare::InputState>,
    pub blocks: Vec<Block>,
    pub meta_a: SnapshotMeta,
    pub meta_b: SnapshotMeta,
    pub enc_marks_a: Vec<(u64, u8)>,
    pub enc_marks_b: Vec<(u64, u8)>,
    pub degraded: bool,
    pub office_a: Option<&'static str>,
    pub office_b: Option<&'static str>,
    pub revisions: bool,
    pub pdf_unsupported: bool,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotDetailLine {
    pub no: u64,
    pub text: String,
    /// Frozen LF text has no original byte-level encoding/EOL category.
    pub line_cat: Option<String>,
    pub spans: Vec<SpanText>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotLine {
    pub no: u64,
    pub text: String,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotLinesResult {
    pub lines: Vec<SnapshotLine>,
    pub total: u64,
    /// True only when the requested window exceeded the per-call cap.
    pub truncated: bool,
}

#[derive(Debug)]
struct FrozenSide {
    text: Arc<str>,
    /// 每一行的起始字节偏移（与行数等长）。取窗口时直接切这一段，不必每次都从文本开头扫到目标行——
    /// 大文档滚到后段时，逐行 `split().skip(n)` 是每次请求 O(前缀行数)。
    line_starts: Vec<usize>,
}

impl FrozenSide {
    fn new(text: String) -> Self {
        let mut line_starts = Vec::new();
        let mut at = 0;
        for line in text.split_inclusive('\n') {
            line_starts.push(at);
            at += line.len();
        }
        Self {
            text: Arc::from(text),
            line_starts,
        }
    }

    fn lines(&self) -> u64 {
        self.line_starts.len() as u64
    }

    /// `[from, to]`（1 基、闭区间）的行；`from` 为 0、区间为空或起点越界时为空。
    fn slice(&self, from: u64, to: u64) -> impl Iterator<Item = (u64, &str)> {
        let first = usize::try_from(from.saturating_sub(1)).unwrap_or(usize::MAX);
        let count =
            usize::try_from(to.saturating_sub(from).saturating_add(1)).unwrap_or(usize::MAX);
        let empty = from == 0 || to < from || first >= self.line_starts.len();
        let start = if empty {
            self.text.len()
        } else {
            self.line_starts[first]
        };
        let end = match first
            .checked_add(count)
            .and_then(|index| self.line_starts.get(index))
        {
            Some(&offset) if !empty => offset,
            _ => self.text.len(),
        };
        self.text[start..end]
            .split_terminator('\n')
            .enumerate()
            .map(move |(i, text)| (from + i as u64, text))
    }

    fn window(&self, from: u64, to: u64) -> (Vec<(u64, String)>, bool) {
        if from == 0 || to < from {
            return (Vec::new(), false);
        }
        let capped_to = to.min(from.saturating_add(SNAPSHOT_LINE_WINDOW - 1));
        let truncated = capped_to < to;
        (
            self.slice(from, capped_to)
                .map(|(no, text)| (no, text.to_string()))
                .collect(),
            truncated,
        )
    }
}

#[derive(Debug)]
struct SnapshotSession {
    a: FrozenSide,
    b: FrozenSide,
}

impl SnapshotSession {
    fn detail(
        &self,
        a_from: u64,
        a_to: u64,
        b_from: u64,
        b_to: u64,
    ) -> Vec<Vec<SnapshotDetailLine>> {
        let make = |side: &FrozenSide, from, to| {
            side.window(from, to)
                .0
                .into_iter()
                .map(|(no, text)| SnapshotDetailLine {
                    no,
                    text,
                    line_cat: None,
                    spans: Vec::new(),
                })
                .collect::<Vec<_>>()
        };
        let mut la = make(&self.a, a_from, a_to);
        let mut lb = make(&self.b, b_from, b_to);
        // The exact same codepoint-level classifier used by path comparisons.
        for i in 0..la.len().min(lb.len()) {
            let spans = detect::classify_line_pair(&la[i].text, &lb[i].text);
            la[i].spans = spans.clone();
            lb[i].spans = spans;
        }
        vec![la, lb]
    }

    fn lines(&self, side: &str, from: u64, to: u64) -> Result<SnapshotLinesResult, String> {
        let side = match side {
            "a" | "A" => &self.a,
            "b" | "B" => &self.b,
            _ => return Err(format!("COMPARE_SNAPSHOT_SIDE:{side}")),
        };
        let total = side.lines();
        let (lines, truncated) = side.window(from, to);
        Ok(SnapshotLinesResult {
            lines: lines
                .into_iter()
                .map(|(no, text)| SnapshotLine { no, text })
                .collect(),
            total,
            truncated,
        })
    }
}

#[derive(Default)]
struct RegistryInner {
    sessions: HashMap<String, Arc<SnapshotSession>>,
    /// Oldest at the front, most recently touched at the back.
    lru: VecDeque<String>,
    next_id: u64,
}

impl RegistryInner {
    fn touch(&mut self, id: &str) {
        if let Some(i) = self.lru.iter().position(|candidate| candidate == id) {
            self.lru.remove(i);
        }
        self.lru.push_back(id.to_string());
    }

    fn get(&mut self, id: &str) -> Result<Arc<SnapshotSession>, String> {
        let session = self
            .sessions
            .get(id)
            .cloned()
            .ok_or_else(|| format!("COMPARE_SNAPSHOT_NOT_FOUND:{id}"))?;
        self.touch(id);
        Ok(session)
    }

    fn insert(&mut self, capacity: usize, a: FrozenSide, b: FrozenSide) -> String {
        self.next_id = self.next_id.wrapping_add(1).max(1);
        let id = format!("compare-snapshot-{}-{}", std::process::id(), self.next_id);
        self.sessions
            .insert(id.clone(), Arc::new(SnapshotSession { a, b }));
        self.touch(&id);
        while self.sessions.len() > capacity {
            let Some(victim) = self.lru.pop_front() else {
                break;
            };
            self.sessions.remove(&victim);
        }
        id
    }
}

/// Process-local bounded LRU. A cloned Arc lets an in-flight read finish after
/// close/eviction without making the session reachable by later IPC calls.
pub struct SnapshotRegistry {
    inner: Mutex<RegistryInner>,
    capacity: usize,
}

impl Default for SnapshotRegistry {
    fn default() -> Self {
        Self::with_capacity(SNAPSHOT_SESSION_CAP)
    }
}

impl SnapshotRegistry {
    pub fn with_capacity(capacity: usize) -> Self {
        Self {
            inner: Mutex::new(RegistryInner::default()),
            capacity,
        }
    }

    pub fn open(
        &self,
        memory_text: String,
        disk_path: &Path,
        opts: SnapshotOpenOpts,
    ) -> Result<SnapshotOpenResult, String> {
        check_size(memory_text.len(), "memory")?;
        let memory_text = normalize_lf(&memory_text);
        check_size(memory_text.len(), "memory")?;

        let encoding_name = match opts.encoding_name {
            Some(name) => {
                if encoding_rs::Encoding::for_label(name.as_bytes()).is_none() {
                    return Err(format!("COMPARE_SNAPSHOT_ENCODING:{name}"));
                }
                name
            }
            None => {
                encoding::detect(disk_path)
                    .map_err(|e| format!("COMPARE_SNAPSHOT_READ:{e}"))?
                    .name
            }
        };
        let raw = read_disk_bounded(disk_path)?;
        let (decoded, _) = encoding::decode(&raw, &encoding_name);
        check_size(decoded.len(), "disk")?;
        let disk_text = normalize_lf(&decoded);
        check_size(disk_text.len(), "disk")?;

        let a = FrozenSide::new(memory_text);
        let b = FrozenSide::new(disk_text);
        let (mut blocks, degraded) = diff_frozen(&a.text, &b.text);
        if !degraded {
            // 行宽度按 line_starts 按需切片（只物化非相等块覆盖的行）：两侧全文不必
            // 为算宽度再 split 成两份 Vec<String> 驻留
            compare::attach_widths(&mut blocks, |is_b, n| {
                let side = if is_b { &b } else { &a };
                side.slice(n, n).next().map(|(_, text)| text.to_string())
            });
        }
        let meta_a = SnapshotMeta {
            path: String::new(),
            label: nonempty_label(opts.a_label, "当前编辑"),
            encoding: "-".into(),
            bom: "",
            eol: "-",
            lines: a.lines(),
            len: a.text.len() as u64,
        };
        let meta_b = SnapshotMeta {
            path: disk_path.to_string_lossy().into_owned(),
            label: nonempty_label(opts.b_label, "磁盘快照"),
            encoding: encoding_name,
            bom: bom_of_bytes(&raw),
            eol: eol_of_bytes(&raw),
            lines: b.lines(),
            len: raw.len() as u64,
        };

        let mut inner = self
            .inner
            .lock()
            .map_err(|_| "COMPARE_SNAPSHOT_REGISTRY".to_string())?;
        let session_id = inner.insert(self.capacity, a, b);
        Ok(SnapshotOpenResult {
            session_id,
            binary: false,
            input_state: None,
            blocks,
            meta_a,
            meta_b,
            enc_marks_a: Vec::new(),
            enc_marks_b: Vec::new(),
            degraded,
            office_a: None,
            office_b: None,
            revisions: false,
            pdf_unsupported: false,
        })
    }

    pub fn detail(
        &self,
        session_id: &str,
        a_from: u64,
        a_to: u64,
        b_from: u64,
        b_to: u64,
    ) -> Result<Vec<Vec<SnapshotDetailLine>>, String> {
        let session = self
            .inner
            .lock()
            .map_err(|_| "COMPARE_SNAPSHOT_REGISTRY".to_string())?
            .get(session_id)?;
        Ok(session.detail(a_from, a_to, b_from, b_to))
    }

    pub fn lines(
        &self,
        session_id: &str,
        side: &str,
        from: u64,
        to: u64,
    ) -> Result<SnapshotLinesResult, String> {
        let session = self
            .inner
            .lock()
            .map_err(|_| "COMPARE_SNAPSHOT_REGISTRY".to_string())?
            .get(session_id)?;
        session.lines(side, from, to)
    }

    /// Idempotent: closing an already evicted/closed session is still success.
    pub fn close(&self, session_id: &str) -> Result<(), String> {
        let mut inner = self
            .inner
            .lock()
            .map_err(|_| "COMPARE_SNAPSHOT_REGISTRY".to_string())?;
        inner.sessions.remove(session_id);
        inner.lru.retain(|candidate| candidate != session_id);
        Ok(())
    }
}

fn nonempty_label(value: Option<String>, fallback: &str) -> String {
    value
        .filter(|label| !label.trim().is_empty())
        .unwrap_or_else(|| fallback.into())
}

fn check_size(len: usize, side: &str) -> Result<(), String> {
    if len > SNAPSHOT_TEXT_LIMIT {
        Err(format!("COMPARE_SNAPSHOT_TOO_LARGE:{side}:10MiB"))
    } else {
        Ok(())
    }
}

fn read_disk_bounded(path: &Path) -> Result<Vec<u8>, String> {
    if std::fs::metadata(path)
        .map_err(|e| format!("COMPARE_SNAPSHOT_READ:{e}"))?
        .len()
        > SNAPSHOT_TEXT_LIMIT as u64
    {
        return Err("COMPARE_SNAPSHOT_TOO_LARGE:disk:10MiB".into());
    }
    let mut raw = Vec::new();
    std::fs::File::open(path)
        .and_then(|file| {
            file.take(SNAPSHOT_TEXT_LIMIT as u64 + 1)
                .read_to_end(&mut raw)
        })
        .map_err(|e| format!("COMPARE_SNAPSHOT_READ:{e}"))?;
    check_size(raw.len(), "disk")?;
    Ok(raw)
}

/// Normalize CRLF and lone CR to the editor's in-memory LF representation.
fn normalize_lf(text: &str) -> String {
    if !text.contains('\r') {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            out.push('\n');
        } else {
            out.push(ch);
        }
    }
    out
}

fn hash_text_lines(text: &str, cap: u64) -> (Vec<LineHash>, u64) {
    let mut out = Vec::new();
    let mut total = 0u64;
    for raw in text.split_inclusive('\n') {
        total += 1;
        if total > cap || raw.len() > compare::MAX_COMPARE_LINE_BYTES {
            return (out, cap.saturating_add(1));
        }
        let line = raw.strip_suffix('\n').unwrap_or(raw);
        // Both sources are frozen UTF-8/LF text. Like Office projections, byte-level
        // encoding/EOL identity is not applicable; align on the decoded line text.
        let hash = compare::hash_of(line);
        out.push(LineHash {
            byte: hash,
            text: hash,
        });
    }
    (out, total)
}

fn hash_text_windows(text: &str) -> compare::WindowHashLines {
    let mut hashes = Vec::new();
    let mut lines = Vec::new();
    let mut nl_before = 0u64;
    for chunk in text.as_bytes().chunks(4096) {
        let nl_inside = chunk.iter().filter(|&&byte| byte == b'\n').count() as u64;
        let first = nl_before + 1;
        let trailing = match chunk.iter().rposition(|&byte| byte == b'\n') {
            Some(position) => position + 1 < chunk.len(),
            None => true,
        };
        let last = nl_before + nl_inside + u64::from(trailing);
        let hash = compare::hash_of(&chunk);
        hashes.push(LineHash {
            byte: hash,
            text: hash,
        });
        lines.push((first, last));
        nl_before += nl_inside;
    }
    (hashes, lines)
}

fn diff_frozen(a: &str, b: &str) -> (Vec<Block>, bool) {
    let (ha, ta) = hash_text_lines(a, compare::LINE_LIMIT);
    let (hb, tb) = hash_text_lines(b, compare::LINE_LIMIT);
    let degraded =
        ta > compare::LINE_LIMIT || tb > compare::LINE_LIMIT || compare::should_degrade(&ha, &hb);
    if degraded {
        let (wa, la) = hash_text_windows(a);
        let (wb, lb) = hash_text_windows(b);
        (
            compare::window_blocks_to_lines(compare::diff_hashes(&wa, &wb), &la, &lb),
            true,
        )
    } else {
        (compare::diff_hashes(&ha, &hb), false)
    }
}

fn bom_of_bytes(raw: &[u8]) -> &'static str {
    match raw {
        [0xEF, 0xBB, 0xBF, ..] => "UTF-8",
        [0xFF, 0xFE, 0x00, 0x00] | [0x00, 0x00, 0xFE, 0xFF] => "UTF-32",
        [0xFF, 0xFE, ..] => "UTF-16LE",
        [0xFE, 0xFF, ..] => "UTF-16BE",
        _ => "",
    }
}

/// 文件原始字节的行尾类型。
///
/// 多字节编码里 CR/LF 的字节形态各不相同（UTF-16LE 的 CRLF 是 `0D 00 0A 00`）：直接按字节扫会把它拆成
/// 一次 CR 加一次 LF，纯 CRLF 文件被误报成 MIX。所以带 BOM 的 UTF-16 / UTF-32 先还原成文本再统计；
/// 无 BOM 或 UTF-8 的文本里 CR/LF 都是单字节，直接按字节扫。
pub(super) fn eol_of_bytes(raw: &[u8]) -> &'static str {
    // CR / LF 在这些编码里都是单个码元（0x0D / 0x0A），不必解码成字符：按码宽拼成码元直接统计
    let utf16 = |big_endian: bool| {
        raw[2..].as_chunks::<2>().0.iter().map(move |pair| {
            if big_endian {
                u16::from_be_bytes(*pair)
            } else {
                u16::from_le_bytes(*pair)
            }
        })
    };
    let utf32 = |big_endian: bool| {
        raw[4..].as_chunks::<4>().0.iter().map(move |quad| {
            if big_endian {
                u32::from_be_bytes(*quad)
            } else {
                u32::from_le_bytes(*quad)
            }
        })
    };
    // 先判 UTF-32（它的 LE 字节序标记以 UTF-16LE 的标记开头），再判 UTF-16
    match raw {
        [0xFF, 0xFE, 0x00, 0x00, ..] => return eol_count(utf32(false)),
        [0x00, 0x00, 0xFE, 0xFF, ..] => return eol_count(utf32(true)),
        [0xFF, 0xFE, ..] => return eol_count(utf16(false).map(u32::from)),
        [0xFE, 0xFF, ..] => return eol_count(utf16(true).map(u32::from)),
        _ => {}
    }
    eol_count(raw.iter().copied().map(u32::from))
}

/// 逐个码元统计三种行尾的出现次数；CRLF 作为一个整体只计一次。
fn eol_count(units: impl Iterator<Item = u32>) -> &'static str {
    let (mut crlf, mut lf, mut cr) = (0u32, 0u32, 0u32);
    let mut units = units.peekable();
    while let Some(unit) = units.next() {
        match unit {
            0x0D if units.peek() == Some(&0x0A) => {
                crlf += 1;
                units.next();
            }
            0x0D => cr += 1,
            0x0A => lf += 1,
            _ => {}
        }
    }
    match (crlf, lf, cr) {
        (0, 0, 0) => "-",
        (_, 0, 0) => "CRLF",
        (0, _, 0) => "LF",
        (0, 0, _) => "CR",
        _ => "MIX",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_TEST: AtomicU64 = AtomicU64::new(1);

    fn disk_fixture(text: &str) -> (std::path::PathBuf, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "ziedit-snapshot-{}-{}",
            std::process::id(),
            NEXT_TEST.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("disk.txt");
        std::fs::write(&path, text).unwrap();
        (dir, path)
    }

    #[test]
    fn frozen_detail_and_lines_survive_disk_changes() {
        let (dir, path) = disk_fixture("same\r\nold disk\r\ntail\r\n");
        let registry = SnapshotRegistry::default();
        let opened = registry
            .open(
                "same\nnew memory\ntail\n".into(),
                &path,
                SnapshotOpenOpts::default(),
            )
            .unwrap();
        assert_eq!(opened.meta_a.label, "当前编辑");
        assert_eq!(opened.meta_b.label, "磁盘快照");
        assert_eq!(opened.meta_a.eol, "-");
        assert_eq!(opened.meta_b.eol, "CRLF");
        assert_eq!(opened.meta_a.lines, 3);
        assert!(opened.blocks.iter().any(|block| block.kind == "replace"));

        // A later disk edit must not affect any frozen read path.
        std::fs::write(&path, "same\nCHANGED ON DISK\nextra\n").unwrap();
        let detail = registry.detail(&opened.session_id, 1, 3, 1, 3).unwrap();
        assert_eq!(detail[0][1].text, "new memory");
        assert_eq!(detail[1][1].text, "old disk");
        assert!(detail[0][1].line_cat.is_none());
        assert!(detail[1][1].line_cat.is_none());
        assert!(!detail[0][1].spans.is_empty());
        let a = registry.lines(&opened.session_id, "a", 2, 3).unwrap();
        let b = registry.lines(&opened.session_id, "b", 2, 3).unwrap();
        assert_eq!(
            a.lines
                .iter()
                .map(|line| line.text.as_str())
                .collect::<Vec<_>>(),
            ["new memory", "tail"]
        );
        assert_eq!(
            b.lines
                .iter()
                .map(|line| line.text.as_str())
                .collect::<Vec<_>>(),
            ["old disk", "tail"]
        );

        registry.close(&opened.session_id).unwrap();
        registry.close(&opened.session_id).unwrap(); // idempotent
        let error = registry.detail(&opened.session_id, 1, 1, 1, 1).unwrap_err();
        assert!(error.contains("COMPARE_SNAPSHOT_NOT_FOUND"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn lru_touch_on_read_controls_eviction() {
        let (dir, path) = disk_fixture("disk\n");
        let registry = SnapshotRegistry::with_capacity(2);
        let first = registry
            .open("first\n".into(), &path, SnapshotOpenOpts::default())
            .unwrap();
        let second = registry
            .open("second\n".into(), &path, SnapshotOpenOpts::default())
            .unwrap();
        registry.lines(&first.session_id, "a", 1, 1).unwrap(); // first becomes MRU
        let third = registry
            .open("third\n".into(), &path, SnapshotOpenOpts::default())
            .unwrap();

        assert!(registry.lines(&first.session_id, "a", 1, 1).is_ok());
        let evicted = registry.lines(&second.session_id, "a", 1, 1).unwrap_err();
        assert!(evicted.contains("COMPARE_SNAPSHOT_NOT_FOUND"));
        assert!(registry.lines(&third.session_id, "a", 1, 1).is_ok());
        registry.close(&first.session_id).unwrap();
        registry.close(&third.session_id).unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn limits_empty_sides_and_window_sentinel() {
        check_size(SNAPSHOT_TEXT_LIMIT, "memory").unwrap();
        assert_eq!(
            check_size(SNAPSHOT_TEXT_LIMIT + 1, "memory").unwrap_err(),
            "COMPARE_SNAPSHOT_TOO_LARGE:memory:10MiB"
        );
        assert_eq!(
            check_size(SNAPSHOT_TEXT_LIMIT + 1, "disk").unwrap_err(),
            "COMPARE_SNAPSHOT_TOO_LARGE:disk:10MiB"
        );

        let disk = (0..SNAPSHOT_LINE_WINDOW + 2)
            .map(|i| format!("d{i}\n"))
            .collect::<String>();
        let (dir, path) = disk_fixture(&disk);
        let registry = SnapshotRegistry::default();
        let opened = registry
            .open(String::new(), &path, SnapshotOpenOpts::default())
            .unwrap();
        let detail = registry.detail(&opened.session_id, 0, 0, 1, 1).unwrap();
        assert!(detail[0].is_empty());
        assert_eq!(detail[1][0].text, "d0");
        let lines = registry
            .lines(&opened.session_id, "b", 1, SNAPSHOT_LINE_WINDOW + 1)
            .unwrap();
        assert_eq!(lines.lines.len(), SNAPSHOT_LINE_WINDOW as usize);
        assert!(lines.truncated);
        assert_eq!(lines.total, SNAPSHOT_LINE_WINDOW + 2);
        let invalid = registry
            .lines(&opened.session_id, "memory", 1, 1)
            .unwrap_err();
        assert!(invalid.contains("COMPARE_SNAPSHOT_SIDE"));
        registry.close(&opened.session_id).unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn disk_read_failure_and_encoding_are_explicit() {
        let registry = SnapshotRegistry::default();
        let missing = std::env::temp_dir().join("ziedit-snapshot-definitely-missing.txt");
        let error = registry
            .open("x".into(), &missing, SnapshotOpenOpts::default())
            .unwrap_err();
        assert!(
            error.contains("COMPARE_SNAPSHOT_READ") || error.contains("COMPARE_SNAPSHOT_TOO_LARGE")
        );

        let (dir, path) = disk_fixture("plain");
        let error = registry
            .open(
                "x".into(),
                &path,
                SnapshotOpenOpts {
                    encoding_name: Some("not-an-encoding".into()),
                    ..SnapshotOpenOpts::default()
                },
            )
            .unwrap_err();
        assert_eq!(error, "COMPARE_SNAPSHOT_ENCODING:not-an-encoding");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn lf_line_boundaries_match_compare_semantics() {
        for (text, count) in [("", 0), ("a", 1), ("a\n", 1), ("a\n\n", 2), ("\n", 1)] {
            let side = FrozenSide::new(text.into());
            assert_eq!(side.lines(), count);
            assert_eq!(side.window(1, u64::MAX).0.len() as u64, count);
        }
        assert_eq!(normalize_lf("a\r\nb\rc\n"), "a\nb\nc\n");
        assert_eq!(bom_of_bytes(&[0xEF, 0xBB, 0xBF, b'x']), "UTF-8");
        assert_eq!(eol_of_bytes(b"a\r\nb\nc\rd"), "MIX");
        // 多字节编码：按字节扫会把 UTF-16 的 CRLF（0D 00 0A 00）拆成 CR + LF 而误报 MIX
        assert_eq!(
            eol_of_bytes(b"\xFF\xFEa\x00\r\x00\n\x00b\x00\r\x00\n\x00"),
            "CRLF"
        );
        assert_eq!(eol_of_bytes(b"\xFE\xFF\x00a\x00\r\x00\n"), "CRLF");
        assert_eq!(
            eol_of_bytes(b"\xFF\xFE\x00\x00a\x00\x00\x00\r\x00\x00\x00\n\x00\x00\x00"),
            "CRLF"
        );
        assert_eq!(
            eol_of_bytes(b"\x00\x00\xFE\xFF\x00\x00\x00a\x00\x00\x00\r\x00\x00\x00\n"),
            "CRLF"
        );
        assert_eq!(eol_of_bytes(b"\xFE\xFF\x00\n\x00\r"), "MIX");
    }
}
