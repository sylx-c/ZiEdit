//! search_pages —— 可续取的跨文件/已开标签/当前文档分页搜索引擎。
//! 复用 search_ignore::IgnoreStack、kind_detect、encoding、visit_lines 与 text_match::find_all_ranges_in。
//! 游标精确到 (file_idx, line_no, hit_idx_in_line)，支持同一行多处命中分批续取而不重报。

use super::text_match::find_all_ranges_in;
use crate::search_ignore::IgnoreStack;
use crate::{encoding, file_engine, kind_detect};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use std::time::{SystemTime, UNIX_EPOCH};

pub const SCAN_LIMIT: usize = 2000;
pub const MAX_MATCHING_FILES: usize = 100;
pub const HITS_PER_FILE: usize = 50;
pub const SKIPPED_DETAIL: usize = 200;
pub const SIZE_LIMIT: u64 = 100 * 1024 * 1024;
const MAX_ACTIVE_QUERIES: usize = 8;

pub const EXCLUDED_DIRS: [&str; 7] = [
    "node_modules",
    ".git",
    "target",
    "dist",
    "EBWebView",
    "__pycache__",
    ".venv",
];

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SearchScope {
    Current,
    OpenTabs,
    Directory,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SearchOrigin {
    Memory,
    Disk,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SearchFlags {
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub whole_word: bool,
    #[serde(default)]
    pub regex: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchSourceRef {
    pub path: String,
    pub origin: SearchOrigin,
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub expected_len: Option<u64>,
    #[serde(default)]
    pub expected_modified_ms: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchPageRequest {
    pub query_id: String,
    pub generation: u64,
    pub scope: SearchScope,
    #[serde(default)]
    pub root: Option<String>,
    #[serde(default)]
    pub sources: Vec<SearchSourceRef>,
    pub pattern: String,
    #[serde(default)]
    pub flags: SearchFlags,
    #[serde(default)]
    pub include: String,
    #[serde(default)]
    pub exclude: String,
    #[serde(default = "default_true")]
    pub respect_gitignore: bool,
    /// 本页最多返回命中数（默认 50，受上限约束）。
    #[serde(default)]
    pub page_size: Option<usize>,
    /// 测试可覆盖的扫描上限（命令层通常为 None，沿用 SCAN_LIMIT）。
    #[serde(default)]
    pub scan_limit: Option<usize>,
    /// 测试可覆盖的命中文件上限（通常为 None，沿用 MAX_MATCHING_FILES）。
    #[serde(default)]
    pub max_files: Option<usize>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SearchHitItem {
    pub path: String,
    pub origin: SearchOrigin,
    pub line: u64,
    pub col: u64,
    pub from_byte: u64,
    pub to_byte: u64,
    pub match_text: String,
    pub context: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SearchSkippedItem {
    pub path: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SearchCursor {
    pub token: u64,
    pub file_index: usize,
    pub line_no: u64,
    pub hit_in_line: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchPage {
    pub query_id: String,
    pub generation: u64,
    pub hits: Vec<SearchHitItem>,
    pub skipped: Vec<SearchSkippedItem>,
    pub skipped_count: usize,
    pub files_scanned: usize,
    pub files_matched: usize,
    pub lines_matched: usize,
    pub hits_matched: usize,
    pub limits: Vec<String>,
    pub complete: bool,
    pub cancelled: bool,
    pub expired: bool,
    pub cursor: Option<SearchCursor>,
}

pub fn path_order(a: &Path, b: &Path) -> std::cmp::Ordering {
    a.as_os_str()
        .as_encoded_bytes()
        .cmp(b.as_os_str().as_encoded_bytes())
}

pub fn is_reparse_point(path: &Path) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        std::fs::symlink_metadata(path)
            .map(|meta| meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0)
            .unwrap_or(false)
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        false
    }
}

pub fn glob_regex(glob: &str) -> Result<regex::Regex, String> {
    let patterns: Vec<_> = glob
        .split(';')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|p| {
            let mut out = String::from("(?:");
            for ch in p.replace('\\', "/").chars() {
                match ch {
                    '*' => out.push_str(".*"),
                    '?' => out.push('.'),
                    _ => out.push_str(&regex::escape(&ch.to_string())),
                }
            }
            out.push(')');
            out
        })
        .collect();
    let pattern = if patterns.is_empty() {
        ".*".into()
    } else {
        patterns.join("|")
    };
    regex::RegexBuilder::new(&format!("^(?:{pattern})$"))
        .case_insensitive(cfg!(windows))
        .size_limit(1024 * 1024)
        .build()
        .map_err(|e| e.to_string())
}

fn compile_regex(pattern: &str, flags: &SearchFlags) -> Result<Option<regex::Regex>, String> {
    if !flags.regex {
        return Ok(None);
    }
    regex::RegexBuilder::new(pattern)
        .case_insensitive(!flags.case_sensitive)
        .size_limit(1 << 20)
        .dfa_size_limit(1 << 20)
        .build()
        .map(Some)
        .map_err(|e| format!("Regex error: {e}"))
}

fn file_mtime_ms(meta: &std::fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Clone)]
struct FrozenSource {
    path: String,
    origin: SearchOrigin,
    content: Option<String>,
    expected_len: Option<u64>,
    expected_mtime: Option<u64>,
}

struct QueryState {
    query_id: String,
    generation: u64,
    pattern: String,
    re: Option<regex::Regex>,
    flags: SearchFlags,
    sources: Vec<FrozenSource>,
    page_size: usize,
    max_files: usize,
    scan_limit: usize,
    unexplored: bool,
    cancel: Arc<AtomicBool>,
    // 游标与去重计数
    token: u64,
    file_index: usize,
    line_no: u64,
    hit_in_line: usize,
    scanned_files: HashSet<String>,
    matched_files: HashSet<String>,
    matched_lines: HashSet<(String, u64)>,
    hits_matched: usize,
    skipped_kept: Vec<SearchSkippedItem>,
    skipped_count: usize,
    limits: Vec<String>,
    complete: bool,
}

impl QueryState {
    fn push_limit(&mut self, reason: &str) {
        if !self.limits.iter().any(|x| x == reason) {
            self.limits.push(reason.to_owned());
        }
    }

    fn push_skip(&mut self, path: String, reason: String) {
        self.skipped_count += 1;
        if self.skipped_kept.len() < SKIPPED_DETAIL {
            self.skipped_kept.push(SearchSkippedItem { path, reason });
        }
    }

    fn next_page(&mut self) -> SearchPage {
        let mut page_hits: Vec<SearchHitItem> = Vec::with_capacity(self.page_size);
        let skip_before = self.skipped_kept.len();
        let mut stop_for_page = false;

        if self.unexplored {
            self.push_limit(&format!("scanned-files:{}", self.scan_limit));
        }

        while self.file_index < self.sources.len() && !stop_for_page {
            if self.cancel.load(Ordering::Acquire) {
                break;
            }
            let src = self.sources[self.file_index].clone();
            let already_matched = self.matched_files.contains(&src.path);
            if !already_matched && self.matched_files.len() >= self.max_files {
                self.push_limit(&format!("matching-files:{}", self.max_files));
                self.complete = false;
                // 不继续扫描新文件
                self.file_index = self.sources.len();
                break;
            }
            self.scanned_files.insert(src.path.clone());
            let start_line = self.line_no;
            let start_hit = self.hit_in_line;
            let mut file_exhausted = true;
            let mut resume_line = start_line;
            let mut resume_hit = start_hit;

            let mut process_line = |no: u64, line: &str| -> bool {
                if self.cancel.load(Ordering::Acquire) {
                    file_exhausted = false;
                    resume_line = no;
                    resume_hit = 0;
                    return false;
                }
                if no < start_line {
                    return true;
                }
                let ranges = find_all_ranges_in(
                    line,
                    self.re.as_ref(),
                    &self.pattern,
                    self.flags.case_sensitive,
                    self.flags.whole_word,
                );
                let first_k = if no == start_line { start_hit } else { 0 };
                if first_k >= ranges.len() {
                    return true;
                }
                for (offset_k, &(from_b, to_b)) in ranges[first_k..].iter().enumerate() {
                    let actual_k = first_k + offset_k;
                    if page_hits.len() >= self.page_size {
                        stop_for_page = true;
                        file_exhausted = false;
                        resume_line = no;
                        resume_hit = actual_k;
                        return false;
                    }
                    let col = line[..from_b].chars().count() as u64 + 1;
                    let match_text = line[from_b..to_b].to_owned();
                    let context: String = line.chars().take(200).collect();
                    self.matched_files.insert(src.path.clone());
                    self.matched_lines.insert((src.path.clone(), no));
                    self.hits_matched += 1;
                    page_hits.push(SearchHitItem {
                        path: src.path.clone(),
                        origin: src.origin,
                        line: no,
                        col,
                        from_byte: from_b as u64,
                        to_byte: to_b as u64,
                        match_text,
                        context,
                    });
                }
                true
            };

            match src.origin {
                SearchOrigin::Memory => {
                    if let Some(text) = &src.content {
                        for (idx, line) in text.split('\n').enumerate() {
                            let clean = line.strip_suffix('\r').unwrap_or(line);
                            if !process_line(idx as u64 + 1, clean) {
                                break;
                            }
                        }
                    } else {
                        self.push_skip(src.path.clone(), "missing-memory-content".into());
                    }
                }
                SearchOrigin::Disk => {
                    let path = Path::new(&src.path);
                    match std::fs::metadata(path) {
                        Err(e) => self.push_skip(src.path.clone(), e.to_string()),
                        Ok(meta) => {
                            let len = meta.len();
                            let mtime = file_mtime_ms(&meta);
                            if let (Some(exp_len), Some(exp_mtime)) =
                                (src.expected_len, src.expected_mtime)
                                && (len != exp_len || mtime != exp_mtime)
                            {
                                self.push_skip(src.path.clone(), "source-changed".into());
                                self.file_index += 1;
                                self.line_no = 1;
                                self.hit_in_line = 0;
                                continue;
                            }
                            if len > SIZE_LIMIT {
                                self.push_skip(src.path.clone(), "size-limit:100MiB".into());
                            } else {
                                match kind_detect::detect_cached(path) {
                                    Err(e) => self.push_skip(src.path.clone(), e.to_string()),
                                    Ok(kind)
                                        if kind.binary
                                            || kind.route != kind_detect::ViewRoute::Text =>
                                    {
                                        self.push_skip(src.path.clone(), "binary".into());
                                    }
                                    Ok(_) => match encoding::detect_cached(path) {
                                        Err(e) => self.push_skip(src.path.clone(), e.to_string()),
                                        Ok(enc) => {
                                            if let Err(e) = file_engine::visit_lines(
                                                path,
                                                &enc.name,
                                                SIZE_LIMIT,
                                                |no, line| process_line(no, line),
                                            ) {
                                                self.push_skip(src.path.clone(), e);
                                            }
                                        }
                                    },
                                }
                            }
                        }
                    }
                }
            }

            if file_exhausted && !self.cancel.load(Ordering::Acquire) {
                self.file_index += 1;
                self.line_no = 1;
                self.hit_in_line = 0;
            } else {
                self.line_no = resume_line;
                self.hit_in_line = resume_hit;
                if self.cancel.load(Ordering::Acquire) {
                    break;
                }
            }
        }

        let cancelled = self.cancel.load(Ordering::Acquire);
        let more_work = !cancelled && self.file_index < self.sources.len();
        self.complete = !cancelled && !more_work && self.limits.is_empty();
        self.token = self.token.saturating_add(1);
        let cursor = more_work.then_some(SearchCursor {
            token: self.token,
            file_index: self.file_index,
            line_no: self.line_no,
            hit_in_line: self.hit_in_line,
        });
        let new_skipped = self.skipped_kept[skip_before..].to_vec();
        SearchPage {
            query_id: self.query_id.clone(),
            generation: self.generation,
            hits: page_hits,
            skipped: new_skipped,
            skipped_count: self.skipped_count,
            files_scanned: self.scanned_files.len(),
            files_matched: self.matched_files.len(),
            lines_matched: self.matched_lines.len(),
            hits_matched: self.hits_matched,
            limits: self.limits.clone(),
            complete: self.complete,
            cancelled,
            expired: false,
            cursor,
        }
    }
}

/// 收集目录候选文件（按路径字典序排序，复用 IgnoreStack 与重解析目录限制）。
fn collect_directory_sources(
    root: &Path,
    include: &regex::Regex,
    exclude: Option<&regex::Regex>,
    respect_gitignore: bool,
    scan_limit: usize,
    skipped: &mut Vec<SearchSkippedItem>,
    skipped_count: &mut usize,
) -> Result<(Vec<FrozenSource>, bool), String> {
    crate::paths::reject_device_path(&root.to_string_lossy()).map_err(|e| e.to_string())?;
    if !root.is_dir() {
        return Err("Search root is not a directory".into());
    }
    let mut record_skip = |path: &Path, reason: String| {
        *skipped_count += 1;
        if skipped.len() < SKIPPED_DETAIL {
            skipped.push(SearchSkippedItem {
                path: path.to_string_lossy().into_owned(),
                reason,
            });
        }
    };
    let root_chain = if respect_gitignore {
        match IgnoreStack::chain_under(&[], root) {
            Ok(chain) => chain,
            Err(e) => {
                record_skip(root, format!("gitignore-unreadable:{e}"));
                Vec::new()
            }
        }
    } else {
        Vec::new()
    };

    let mut frontier = vec![(root.to_path_buf(), root_chain)];
    let mut files: Vec<PathBuf> = Vec::new();
    let mut unexplored = false;
    while !frontier.is_empty() {
        frontier.sort_by(|a, b| path_order(&a.0, &b.0));
        let mut next = Vec::new();
        for (dir, chain) in frontier {
            let entries = match std::fs::read_dir(&dir) {
                Ok(rd) => rd,
                Err(e) => {
                    record_skip(&dir, e.to_string());
                    continue;
                }
            };
            let mut dir_entries = Vec::new();
            for entry in entries.flatten() {
                dir_entries.push(entry);
            }
            dir_entries.sort_by(|a, b| path_order(&a.path(), &b.path()));
            for entry in dir_entries {
                let path = entry.path();
                let ty = match entry.file_type() {
                    Ok(t) => t,
                    Err(e) => {
                        record_skip(&path, e.to_string());
                        continue;
                    }
                };
                if ty.is_symlink() {
                    record_skip(&path, "symlink".into());
                    continue;
                }
                let name = entry.file_name().to_string_lossy().into_owned();
                if ty.is_dir() {
                    if is_reparse_point(&path) {
                        record_skip(&path, "reparse".into());
                        continue;
                    }
                    if EXCLUDED_DIRS.contains(&name.as_str()) {
                        record_skip(&path, "excluded-directory".into());
                        continue;
                    }
                    if respect_gitignore && IgnoreStack::is_ignored(&chain, &path, true) {
                        record_skip(&path, "gitignore".into());
                        continue;
                    }
                    let inner = if respect_gitignore {
                        match IgnoreStack::chain_under(&chain, &path) {
                            Ok(c) => c,
                            Err(e) => {
                                record_skip(&path, format!("gitignore-unreadable:{e}"));
                                chain.clone()
                            }
                        }
                    } else {
                        Vec::new()
                    };
                    next.push((path, inner));
                    continue;
                }
                if !ty.is_file() {
                    continue;
                }
                let rel = path
                    .strip_prefix(root)
                    .unwrap_or(&path)
                    .to_string_lossy()
                    .replace('\\', "/");
                if !(include.is_match(&name) || include.is_match(&rel)) {
                    continue;
                }
                if let Some(ex) = exclude
                    && (ex.is_match(&name) || ex.is_match(&rel))
                {
                    record_skip(&path, "excluded-pattern".into());
                    continue;
                }
                if respect_gitignore && IgnoreStack::is_ignored(&chain, &path, false) {
                    record_skip(&path, "gitignore".into());
                    continue;
                }
                if files.len() >= scan_limit {
                    unexplored = true;
                    break;
                }
                files.push(path);
            }
            if unexplored {
                break;
            }
        }
        if unexplored {
            break;
        }
        frontier = next;
    }

    let mut frozen = Vec::with_capacity(files.len());
    for p in files {
        let meta = std::fs::metadata(&p).ok();
        frozen.push(FrozenSource {
            path: p.to_string_lossy().into_owned(),
            origin: SearchOrigin::Disk,
            content: None,
            expected_len: meta.as_ref().map(|m| m.len()),
            expected_mtime: meta.as_ref().map(file_mtime_ms),
        });
    }
    Ok((frozen, unexplored))
}

struct ActiveQueryHandle {
    generation: u64,
    cancel: Arc<AtomicBool>,
    state: Arc<Mutex<QueryState>>,
}

#[derive(Default)]
pub struct SearchPageRegistry {
    queries: Mutex<HashMap<String, ActiveQueryHandle>>,
}

impl SearchPageRegistry {
    pub fn open(&self, req: SearchPageRequest) -> Result<SearchPage, String> {
        if req.pattern.is_empty() {
            return Ok(SearchPage {
                query_id: req.query_id,
                generation: req.generation,
                hits: Vec::new(),
                skipped: Vec::new(),
                skipped_count: 0,
                files_scanned: 0,
                files_matched: 0,
                lines_matched: 0,
                hits_matched: 0,
                limits: Vec::new(),
                complete: true,
                cancelled: false,
                expired: false,
                cursor: None,
            });
        }
        let re = compile_regex(&req.pattern, &req.flags)?;
        let include = glob_regex(&req.include)?;
        let exclude = if req.exclude.trim().is_empty() {
            None
        } else {
            Some(glob_regex(&req.exclude)?)
        };
        let scan_limit = req.scan_limit.unwrap_or(SCAN_LIMIT).max(1);
        let max_files = req.max_files.unwrap_or(MAX_MATCHING_FILES).max(1);
        let page_size = req.page_size.unwrap_or(HITS_PER_FILE).clamp(1, 500);
        let mut skipped_kept = Vec::new();
        let mut skipped_count = 0usize;
        let (sources, unexplored) = match req.scope {
            SearchScope::Directory => {
                let root = req
                    .root
                    .as_deref()
                    .ok_or_else(|| "Missing search root".to_owned())?;
                collect_directory_sources(
                    Path::new(root),
                    &include,
                    exclude.as_ref(),
                    req.respect_gitignore,
                    scan_limit,
                    &mut skipped_kept,
                    &mut skipped_count,
                )?
            }
            SearchScope::Current | SearchScope::OpenTabs => {
                let mut list = Vec::with_capacity(req.sources.len());
                for s in req.sources {
                    let p = Path::new(&s.path);
                    let name = p.file_name().and_then(|n| n.to_str()).unwrap_or(&s.path);
                    if !req.include.trim().is_empty()
                        && !(include.is_match(name) || include.is_match(&s.path))
                    {
                        continue;
                    }
                    if let Some(ex) = exclude.as_ref()
                        && (ex.is_match(name) || ex.is_match(&s.path))
                    {
                        continue;
                    }
                    let (expected_len, expected_mtime) = if s.origin == SearchOrigin::Disk
                        && (s.expected_len.is_none() || s.expected_modified_ms.is_none())
                    {
                        let meta = std::fs::metadata(p).ok();
                        (
                            s.expected_len.or_else(|| meta.as_ref().map(|m| m.len())),
                            s.expected_modified_ms
                                .or_else(|| meta.as_ref().map(file_mtime_ms)),
                        )
                    } else {
                        (s.expected_len, s.expected_modified_ms)
                    };
                    list.push(FrozenSource {
                        path: s.path,
                        origin: s.origin,
                        content: s.content,
                        expected_len,
                        expected_mtime,
                    });
                }
                (list, false)
            }
        };

        let cancel = Arc::new(AtomicBool::new(false));
        let mut state = QueryState {
            query_id: req.query_id.clone(),
            generation: req.generation,
            pattern: req.pattern,
            re,
            flags: req.flags,
            sources,
            page_size,
            max_files,
            scan_limit,
            unexplored,
            cancel: Arc::clone(&cancel),
            token: 0,
            file_index: 0,
            line_no: 1,
            hit_in_line: 0,
            scanned_files: HashSet::new(),
            matched_files: HashSet::new(),
            matched_lines: HashSet::new(),
            hits_matched: 0,
            skipped_kept,
            skipped_count,
            limits: Vec::new(),
            complete: false,
        };
        let initial_skipped = state.skipped_kept.clone();
        let mut page = state.next_page();
        // 第一页合并目录收集阶段的跳过明细。
        if !initial_skipped.is_empty() {
            let mut combined = initial_skipped;
            combined.extend(page.skipped);
            combined.truncate(SKIPPED_DETAIL);
            page.skipped = combined;
        }
        let mut map = self.queries.lock().map_err(|e| e.to_string())?;
        if map.len() >= MAX_ACTIVE_QUERIES
            && let Some(oldest) = map.keys().next().cloned()
        {
            map.remove(&oldest);
        }
        if page.cursor.is_some() {
            map.insert(
                req.query_id,
                ActiveQueryHandle {
                    generation: req.generation,
                    cancel,
                    state: Arc::new(Mutex::new(state)),
                },
            );
        } else {
            map.remove(&req.query_id);
        }
        let _ = SystemTime::now();
        Ok(page)
    }

    pub fn next(
        &self,
        query_id: &str,
        generation: u64,
        cursor: SearchCursor,
    ) -> Result<SearchPage, String> {
        // 短锁克隆单查询 Arc 句柄后立刻释放全局注册表锁，绝不持全局锁做磁盘扫描
        let state_arc = {
            let map = self.queries.lock().map_err(|e| e.to_string())?;
            map.get(query_id).map(|h| Arc::clone(&h.state))
        };
        let Some(state_arc) = state_arc else {
            return Ok(SearchPage {
                query_id: query_id.to_owned(),
                generation,
                hits: Vec::new(),
                skipped: Vec::new(),
                skipped_count: 0,
                files_scanned: 0,
                files_matched: 0,
                lines_matched: 0,
                hits_matched: 0,
                limits: Vec::new(),
                complete: false,
                cancelled: false,
                expired: true,
                cursor: None,
            });
        };
        let page = {
            let mut state = state_arc.lock().map_err(|e| e.to_string())?;
            if state.generation != generation || state.token != cursor.token {
                return Ok(SearchPage {
                    query_id: query_id.to_owned(),
                    generation,
                    hits: Vec::new(),
                    skipped: Vec::new(),
                    skipped_count: 0,
                    files_scanned: state.scanned_files.len(),
                    files_matched: state.matched_files.len(),
                    lines_matched: state.matched_lines.len(),
                    hits_matched: state.hits_matched,
                    limits: state.limits.clone(),
                    complete: false,
                    cancelled: state.cancel.load(Ordering::Acquire),
                    expired: true,
                    cursor: None,
                });
            }
            state.next_page()
        };
        if page.cursor.is_none()
            && let Ok(mut map) = self.queries.lock()
            && map
                .get(query_id)
                .is_some_and(|h| h.generation == generation)
        {
            map.remove(query_id);
        }
        Ok(page)
    }

    pub fn cancel(&self, query_id: &str, generation: Option<u64>) -> Result<bool, String> {
        let mut map = self.queries.lock().map_err(|e| e.to_string())?;
        let Some(handle) = map.get(query_id) else {
            return Ok(false);
        };
        if generation.is_some_and(|g| g != handle.generation) {
            return Ok(false);
        }
        handle.cancel.store(true, Ordering::Release);
        map.remove(query_id);
        Ok(true)
    }
}
