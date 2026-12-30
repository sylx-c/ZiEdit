//! text_jobs —— 大文件行区间提取、拆分和原序合并引擎。
//! 全程复用 ChunkCache 与 line_ranges 流式处理，不把大文件读入内存；
//! 跨进程字节偏移一律以十进制字符串输出，避免前端 number 精度丢失。

use super::line_ranges::{
    LineRange, copy_raw_range, decode_line_bounded, detect_bom, scan_line_ranges,
};
use super::text_match::find_all_in;
use super::version::FileVersion;
use super::{ChunkCache, MAX_LINE_WINDOW_BYTES};
use crate::encoding;
use crate::error::ZiEditError;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

const MAX_CONTEXT_LINES: u64 = 10_000;
const COPY_BUF_BYTES: usize = 64 * 1024;
const MAX_FINISHED_JOBS: usize = 32;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ExtractMode {
    Include,
    Exclude,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SplitMode {
    Lines,
    Bytes,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractSpec {
    pub source_path: String,
    pub output_path: String,
    #[serde(default)]
    pub encoding: Option<String>,
    #[serde(default)]
    pub start_line: Option<u64>,
    #[serde(default)]
    pub end_line: Option<u64>,
    #[serde(default = "default_extract_mode")]
    pub mode: ExtractMode,
    #[serde(default)]
    pub pattern: String,
    #[serde(default)]
    pub regex: bool,
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub whole_word: bool,
    #[serde(default)]
    pub before: u64,
    #[serde(default)]
    pub after: u64,
    #[serde(default)]
    pub overwrite: bool,
}

fn default_extract_mode() -> ExtractMode {
    ExtractMode::Include
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SplitSpec {
    pub source_path: String,
    pub output_dir: String,
    #[serde(default)]
    pub prefix: Option<String>,
    #[serde(default)]
    pub encoding: Option<String>,
    pub mode: SplitMode,
    pub limit: u64,
    #[serde(default)]
    pub allow_oversized_single_line: bool,
    #[serde(default)]
    pub overwrite: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergePart {
    pub path: String,
    #[serde(default)]
    pub expected_sha256: Option<String>,
    #[serde(default)]
    pub expected_encoding: Option<String>,
    #[serde(default)]
    pub bom_hex: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeSpec {
    pub parts: Vec<MergePart>,
    pub output_path: String,
    #[serde(default)]
    pub expected_group_id: Option<String>,
    #[serde(default)]
    pub expected_encoding: Option<String>,
    #[serde(default)]
    pub overwrite: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum TextJobSpec {
    Extract(ExtractSpec),
    Split(SplitSpec),
    Merge(MergeSpec),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct JobOutput {
    pub index: u64,
    pub path: String,
    pub file_name: String,
    pub start_byte: String,
    pub end_byte: String,
    pub lines: u64,
    pub bytes: String,
    pub sha256: String,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SplitManifest {
    pub group_id: String,
    pub source_name: String,
    pub encoding: String,
    pub bom_hex: String,
    pub total_bytes: String,
    pub total_lines: u64,
    pub parts: Vec<JobOutput>,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum JobState {
    Running,
    Completed,
    Partial,
    Cancelled,
    Failed,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextJobSnapshot {
    pub job_id: String,
    pub kind: String,
    pub state: JobState,
    pub phase: String,
    pub bytes_read: String,
    pub total_bytes: String,
    pub lines_processed: u64,
    pub items_done: u64,
    pub items_total: Option<u64>,
    pub outputs: Vec<JobOutput>,
    pub manifest_path: Option<String>,
    pub error: Option<String>,
    pub skipped: Vec<String>,
}

impl TextJobSnapshot {
    fn new(job_id: String, kind: &'static str, total_bytes: u64) -> Self {
        Self {
            job_id,
            kind: kind.to_owned(),
            state: JobState::Running,
            phase: "scanning".to_owned(),
            bytes_read: "0".to_owned(),
            total_bytes: total_bytes.to_string(),
            lines_processed: 0,
            items_done: 0,
            items_total: None,
            outputs: Vec::new(),
            manifest_path: None,
            error: None,
            skipped: Vec::new(),
        }
    }
}

struct JobEntry {
    seq: u64,
    cancel: Arc<AtomicBool>,
    snapshot: Arc<Mutex<TextJobSnapshot>>,
}

#[derive(Default)]
pub struct TextJobRegistry {
    jobs: Mutex<HashMap<String, JobEntry>>,
    next_seq: AtomicU64,
}

impl TextJobRegistry {
    pub fn register(
        &self,
        job_id: String,
        kind: &'static str,
        total_bytes: u64,
    ) -> Result<(Arc<AtomicBool>, Arc<Mutex<TextJobSnapshot>>), ZiEditError> {
        let cancel = Arc::new(AtomicBool::new(false));
        let snapshot = Arc::new(Mutex::new(TextJobSnapshot::new(
            job_id.clone(),
            kind,
            total_bytes,
        )));
        let seq = self.next_seq.fetch_add(1, Ordering::Relaxed);
        let mut map = self
            .jobs
            .lock()
            .map_err(|_| ZiEditError::Msg("JOB_LOCK_FAILED".into()))?;
        // 淘汰最旧的已完成/失败/取消任务，保留全部 Running 任务，防止长期驻留无限增长。
        let mut finished: Vec<(u64, String)> = map
            .iter()
            .filter_map(|(id, entry)| {
                let state = entry.snapshot.lock().ok()?.state;
                (state != JobState::Running).then(|| (entry.seq, id.clone()))
            })
            .collect();
        let keep_finished = MAX_FINISHED_JOBS.saturating_sub(1);
        if finished.len() > keep_finished {
            finished.sort_unstable_by_key(|(s, _)| *s);
            let drop_count = finished.len() - keep_finished;
            for (_, old_id) in finished.into_iter().take(drop_count) {
                map.remove(&old_id);
            }
        }
        map.insert(
            job_id,
            JobEntry {
                seq,
                cancel: cancel.clone(),
                snapshot: snapshot.clone(),
            },
        );
        Ok((cancel, snapshot))
    }

    pub fn cancel(&self, job_id: &str) -> Result<bool, ZiEditError> {
        let map = self
            .jobs
            .lock()
            .map_err(|_| ZiEditError::Msg("JOB_LOCK_FAILED".into()))?;
        let Some(entry) = map.get(job_id) else {
            return Ok(false);
        };
        entry.cancel.store(true, Ordering::Release);
        Ok(true)
    }

    pub fn snapshot(&self, job_id: &str, release: bool) -> Result<TextJobSnapshot, ZiEditError> {
        let mut map = self
            .jobs
            .lock()
            .map_err(|_| ZiEditError::Msg("JOB_LOCK_FAILED".into()))?;
        let entry = map
            .get(job_id)
            .ok_or_else(|| ZiEditError::Msg("JOB_NOT_FOUND".into()))?;
        let snap = entry
            .snapshot
            .lock()
            .map_err(|_| ZiEditError::Msg("JOB_LOCK_FAILED".into()))?
            .clone();
        if release && snap.state != JobState::Running {
            map.remove(job_id);
        }
        Ok(snap)
    }
}

/// 包装 Write，同步计算 SHA-256 与写出字节数，避免二次读盘校验。
struct HashingWriter<W: Write> {
    inner: BufWriter<W>,
    hasher: Sha256,
    written: u64,
}

impl<W: Write> HashingWriter<W> {
    fn new(file: W) -> Self {
        Self {
            inner: BufWriter::with_capacity(COPY_BUF_BYTES, file),
            hasher: Sha256::new(),
            written: 0,
        }
    }

    fn finish(mut self) -> io::Result<(W, u64, String)> {
        self.inner.flush()?;
        let file = self.inner.into_inner().map_err(|e| e.into_error())?;
        let sha = format!("{:x}", self.hasher.finalize());
        Ok((file, self.written, sha))
    }
}

impl<W: Write> Write for HashingWriter<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let n = self.inner.write(buf)?;
        self.hasher.update(&buf[..n]);
        self.written += n as u64;
        Ok(n)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn hex_decode(text: &str) -> Result<Vec<u8>, ZiEditError> {
    if !text.len().is_multiple_of(2) {
        return Err(ZiEditError::Msg("INVALID_BOM_HEX".into()));
    }
    let mut out = Vec::with_capacity(text.len() / 2);
    for i in (0..text.len()).step_by(2) {
        let byte = u8::from_str_radix(&text[i..i + 2], 16)
            .map_err(|_| ZiEditError::Msg("INVALID_BOM_HEX".into()))?;
        out.push(byte);
    }
    Ok(out)
}

fn new_temp_path(target: &Path) -> Result<PathBuf, ZiEditError> {
    let parent = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let name = target.file_name().and_then(|n| n.to_str()).unwrap_or("job");
    let nonce = super::protection::new_id()?;
    Ok(parent.join(format!(".{name}.{nonce}.ziedit-job.tmp")))
}

struct TempOutput {
    path: PathBuf,
    committed: bool,
}

impl TempOutput {
    fn create(target: &Path) -> Result<(Self, File), ZiEditError> {
        let temp = new_temp_path(target)?;
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)?;
        Ok((
            Self {
                path: temp,
                committed: false,
            },
            file,
        ))
    }

    fn publish(mut self, target: &Path, overwrite: bool) -> Result<(), ZiEditError> {
        crate::store::atomic_replace_file(&self.path, target, overwrite).map_err(|e| {
            if !overwrite && e.kind() == io::ErrorKind::AlreadyExists {
                ZiEditError::Msg("TARGET_EXISTS".into())
            } else {
                ZiEditError::Io(e)
            }
        })?;
        self.committed = true;
        Ok(())
    }
}

impl Drop for TempOutput {
    fn drop(&mut self) {
        if !self.committed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn resolve_encoding(path: &Path, specified: Option<&str>) -> Result<String, ZiEditError> {
    if let Some(name) = specified.filter(|s| !s.trim().is_empty()) {
        return encoding::canonical_name(name)
            .map(str::to_owned)
            .map_err(|_| ZiEditError::Msg("UNKNOWN_ENCODING".into()));
    }
    Ok(encoding::detect(path)?.name)
}

fn reject_source_alias(
    output: &Path,
    source: &Path,
    encoding_name: &str,
) -> Result<(), ZiEditError> {
    let target_ver = FileVersion::capture(output, encoding_name)?;
    target_ver.reject_alias(source)
}

fn file_signature(path: &Path) -> Result<(u64, u64, Option<String>), ZiEditError> {
    let meta = fs::metadata(path)?;
    if !meta.is_file() {
        return Err(ZiEditError::Msg("NOT_REGULAR_FILE".into()));
    }
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let file = File::open(path)?;
    let id = super::version::file_id(&file).ok();
    Ok((meta.len(), mtime, id))
}

fn check_source_unchanged(
    path: &Path,
    initial: &(u64, u64, Option<String>),
) -> Result<(), ZiEditError> {
    let current = file_signature(path)?;
    if &current != initial {
        return Err(ZiEditError::ExternalChanged);
    }
    Ok(())
}

fn update_snapshot(snapshot: &Mutex<TextJobSnapshot>, f: impl FnOnce(&mut TextJobSnapshot)) {
    if let Ok(mut guard) = snapshot.lock() {
        f(&mut guard);
    }
}

fn finish_error(snapshot: &Mutex<TextJobSnapshot>, state: JobState, msg: String) {
    update_snapshot(snapshot, |snap| {
        snap.state = if !snap.outputs.is_empty() && state == JobState::Failed {
            JobState::Partial
        } else {
            state
        };
        snap.phase = "done".to_owned();
        snap.error = Some(msg);
    });
}

fn compile_pattern(
    pattern: &str,
    regex: bool,
    case_sensitive: bool,
) -> Result<Option<regex::Regex>, ZiEditError> {
    if pattern.is_empty() || !regex {
        return Ok(None);
    }
    let re = regex::RegexBuilder::new(pattern)
        .case_insensitive(!case_sensitive)
        .build()
        .map_err(|e| ZiEditError::Msg(format!("Regex error: {e}")))?;
    Ok(Some(re))
}

/// 合并重叠或相邻的闭区间 [start, end]（1-based 行号）。
fn merge_line_intervals(intervals: &mut Vec<(u64, u64)>) {
    if intervals.is_empty() {
        return;
    }
    intervals.sort_unstable();
    let mut merged: Vec<(u64, u64)> = Vec::with_capacity(intervals.len());
    let mut cur = intervals[0];
    for &(s, e) in &intervals[1..] {
        if s <= cur.1.saturating_add(1) {
            cur.1 = cur.1.max(e);
        } else {
            merged.push(cur);
            cur = (s, e);
        }
    }
    merged.push(cur);
    *intervals = merged;
}

/// 执行行区间提取（先限定行号 → 匹配或取反 → 按范围裁剪前后文 → 合并重叠/相邻区间 → 原字节复制）。
pub fn run_extract(
    spec: &ExtractSpec,
    cancel: &AtomicBool,
    snapshot: &Mutex<TextJobSnapshot>,
) -> Result<(), ZiEditError> {
    let source = Path::new(&spec.source_path);
    crate::paths::reject_device_path(&spec.source_path)?;
    let output = crate::paths::validate_user_output_target(Path::new(&spec.output_path), false)?;
    if spec.before > MAX_CONTEXT_LINES || spec.after > MAX_CONTEXT_LINES {
        return Err(ZiEditError::Msg("INVALID_CONTEXT_RANGE".into()));
    }
    let range_start = spec.start_line.unwrap_or(1);
    if range_start == 0 {
        return Err(ZiEditError::Msg("INVALID_LINE_RANGE".into()));
    }
    if let Some(end) = spec.end_line
        && end < range_start
    {
        return Err(ZiEditError::Msg("INVALID_LINE_RANGE".into()));
    }
    let encoding_name = resolve_encoding(source, spec.encoding.as_deref())?;
    reject_source_alias(&output, source, &encoding_name)?;
    if !spec.overwrite && output.exists() {
        return Err(ZiEditError::Msg("TARGET_EXISTS".into()));
    }
    let re = compile_pattern(&spec.pattern, spec.regex, spec.case_sensitive)?;
    let initial_sig = file_signature(source)?;
    let mut cache = ChunkCache::open(source)?;
    let bom = detect_bom(&mut cache, &encoding_name)?;
    let total_bytes = cache.len();
    update_snapshot(snapshot, |s| {
        s.total_bytes = total_bytes.to_string();
        s.phase = "matching".to_owned();
    });

    // 第 1 趟：流式扫描与匹配，仅记录合并后的命中行号闭区间（内存与命中区间数成正比，绝不缓存正文）。
    let mut intervals: Vec<(u64, u64)> = Vec::new();
    let mut window_end = spec.end_line;
    let total_lines = scan_line_ranges(&mut cache, &encoding_name, |cache, range| {
        if cancel.load(Ordering::Acquire) {
            return Err(io::Error::new(io::ErrorKind::Interrupted, "CANCELLED"));
        }
        if range.no < range_start {
            return Ok(true);
        }
        if let Some(end) = window_end
            && range.no > end
        {
            return Ok(false);
        }
        let matched = if spec.pattern.is_empty() {
            true
        } else {
            let line_text = decode_line_bounded(
                cache,
                range,
                &encoding_name,
                MAX_LINE_WINDOW_BYTES,
                bom.len(),
            )
            .map_err(|e| io::Error::other(e.to_string()))?;
            !find_all_in(
                &line_text,
                re.as_ref(),
                &spec.pattern,
                spec.case_sensitive,
                spec.whole_word,
            )
            .is_empty()
        };
        let keep = match spec.mode {
            ExtractMode::Include => matched,
            ExtractMode::Exclude => !matched,
        };
        if keep {
            let ctx_start = range.no.saturating_sub(spec.before).max(range_start);
            let ctx_end = range.no.saturating_add(spec.after);
            let ctx_end = match window_end {
                Some(end) => ctx_end.min(end),
                None => ctx_end,
            };
            if let Some(last) = intervals.last_mut()
                && ctx_start <= last.1.saturating_add(1)
            {
                last.1 = last.1.max(ctx_end);
            } else {
                intervals.push((ctx_start, ctx_end));
            }
        }
        if range.no.is_multiple_of(2048) {
            update_snapshot(snapshot, |s| {
                s.bytes_read = range.end.to_string();
                s.lines_processed = range.no;
            });
        }
        Ok(true)
    })
    .map_err(|e| {
        if e.kind() == io::ErrorKind::Interrupted {
            ZiEditError::Msg("CANCELLED".into())
        } else {
            ZiEditError::Msg(e.to_string())
        }
    })?;

    if window_end.is_none() {
        window_end = Some(total_lines);
    }
    let max_line = window_end.unwrap_or(total_lines);
    for interval in &mut intervals {
        interval.1 = interval.1.min(max_line);
    }
    merge_line_intervals(&mut intervals);
    check_source_unchanged(source, &initial_sig)?;

    // 第 2 趟：按合并区间流式原字节写出。
    update_snapshot(snapshot, |s| {
        s.phase = "writing".to_owned();
        s.items_total = Some(1);
    });
    let (temp, file) = TempOutput::create(&output)?;
    let mut writer = HashingWriter::new(file);
    let mut wrote_bom = false;
    let mut out_lines: u64 = 0;
    let mut cursor = 0usize;
    let mut bytes_written_for_first = 0u64;
    let mut first_byte_written: Option<u64> = None;
    let mut last_byte_written: u64 = 0;

    if !intervals.is_empty() {
        scan_line_ranges(&mut cache, &encoding_name, |cache, range| {
            if cancel.load(Ordering::Acquire) {
                return Err(io::Error::new(io::ErrorKind::Interrupted, "CANCELLED"));
            }
            while cursor < intervals.len() && intervals[cursor].1 < range.no {
                cursor += 1;
            }
            if cursor >= intervals.len() {
                return Ok(false);
            }
            let (s, e) = intervals[cursor];
            if range.no >= s && range.no <= e {
                if !wrote_bom && !bom.is_empty() && range.start > 0 {
                    writer.write_all(&bom)?;
                    wrote_bom = true;
                } else if !wrote_bom {
                    wrote_bom = true;
                }
                if first_byte_written.is_none() {
                    first_byte_written = Some(range.start);
                }
                bytes_written_for_first +=
                    copy_raw_range(cache, range.start, range.end, &mut writer)?;
                last_byte_written = range.end;
                out_lines += 1;
            }
            Ok(true)
        })
        .map_err(|e| {
            if e.kind() == io::ErrorKind::Interrupted {
                ZiEditError::Msg("CANCELLED".into())
            } else {
                ZiEditError::Msg(e.to_string())
            }
        })?;
    }

    let (file, written, sha256) = writer.finish()?;
    let _ = bytes_written_for_first;
    file.sync_all()?;
    drop(file);
    check_source_unchanged(source, &initial_sig)?;
    reject_source_alias(&output, source, &encoding_name)?;
    temp.publish(&output, spec.overwrite)?;

    let file_name = output
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_owned();
    update_snapshot(snapshot, |s| {
        s.state = JobState::Completed;
        s.phase = "done".to_owned();
        s.bytes_read = total_bytes.to_string();
        s.lines_processed = total_lines;
        s.items_done = 1;
        s.outputs.push(JobOutput {
            index: 1,
            path: output.to_string_lossy().into_owned(),
            file_name,
            start_byte: first_byte_written.unwrap_or(0).to_string(),
            end_byte: last_byte_written.to_string(),
            lines: out_lines,
            bytes: written.to_string(),
            sha256,
            status: "completed".to_owned(),
        });
    });
    Ok(())
}

fn part_file_name(prefix: &str, ext: &str, index: u64) -> String {
    if ext.is_empty() {
        format!("{prefix}.part{index:04}")
    } else {
        format!("{prefix}.part{index:04}.{ext}")
    }
}

/// 按整行数或字节数拆分大文件（全程零解码，生成清单记录组别、原始起止字节、BOM 与摘要）。
pub fn run_split(
    spec: &SplitSpec,
    cancel: &AtomicBool,
    snapshot: &Mutex<TextJobSnapshot>,
) -> Result<(), ZiEditError> {
    if spec.limit == 0 {
        return Err(ZiEditError::Msg("INVALID_SPLIT_LIMIT".into()));
    }
    let source = Path::new(&spec.source_path);
    crate::paths::reject_device_path(&spec.source_path)?;
    let stem = match spec.prefix.as_deref() {
        Some(raw) if !raw.is_empty() => crate::paths::validate_pure_filename_stem(raw)?,
        _ => {
            let fallback = source
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("split");
            crate::paths::validate_pure_filename_stem(fallback).unwrap_or_else(|_| "split".into())
        }
    };
    let out_dir = crate::paths::validate_document_dir(&spec.output_dir)?;
    let out_dir = PathBuf::from(crate::paths::strip_windows_verbatim_drive(
        &out_dir.to_string_lossy(),
    ));
    let encoding_name = resolve_encoding(source, spec.encoding.as_deref())?;
    let initial_sig = file_signature(source)?;
    fs::create_dir_all(&out_dir)?;

    let ext = source.extension().and_then(|s| s.to_str()).unwrap_or("");
    let group_id = super::protection::new_id()?;

    let mut cache = ChunkCache::open(source)?;
    let bom = detect_bom(&mut cache, &encoding_name)?;
    let total_bytes = cache.len();
    update_snapshot(snapshot, |s| {
        s.total_bytes = total_bytes.to_string();
        s.phase = "splitting".to_owned();
    });

    struct OpenPart {
        index: u64,
        target: PathBuf,
        file_name: String,
        temp: TempOutput,
        writer: HashingWriter<File>,
        start_byte: u64,
        end_byte: u64,
        lines: u64,
        bytes: u64,
    }

    let mut current: Option<OpenPart> = None;
    let mut next_index: u64 = 1;
    let mut completed_parts: Vec<JobOutput> = Vec::new();
    let mut total_lines: u64 = 0;

    let close_part = |part: OpenPart,
                      completed: &mut Vec<JobOutput>,
                      overwrite: bool,
                      source: &Path,
                      encoding_name: &str,
                      initial_sig: &(u64, u64, Option<String>),
                      snapshot: &Mutex<TextJobSnapshot>|
     -> Result<(), ZiEditError> {
        let (file, written, sha256) = part.writer.finish()?;
        file.sync_all()?;
        drop(file);
        check_source_unchanged(source, initial_sig)?;
        reject_source_alias(&part.target, source, encoding_name)?;
        part.temp.publish(&part.target, overwrite)?;
        let out = JobOutput {
            index: part.index,
            path: part.target.to_string_lossy().into_owned(),
            file_name: part.file_name,
            start_byte: part.start_byte.to_string(),
            end_byte: part.end_byte.to_string(),
            lines: part.lines,
            bytes: written.to_string(),
            sha256,
            status: "completed".to_owned(),
        };
        completed.push(out.clone());
        update_snapshot(snapshot, |s| {
            s.outputs.push(out);
            s.items_done = completed.len() as u64;
        });
        Ok(())
    };

    let open_new = |index: u64, start_byte: u64| -> Result<OpenPart, ZiEditError> {
        let file_name = part_file_name(&stem, ext, index);
        let target = crate::paths::validate_user_output_target(&out_dir.join(&file_name), false)?;
        reject_source_alias(&target, source, &encoding_name)?;
        if !spec.overwrite && target.exists() {
            return Err(ZiEditError::Msg("TARGET_EXISTS".into()));
        }
        let (temp, file) = TempOutput::create(&target)?;
        Ok(OpenPart {
            index,
            target,
            file_name,
            temp,
            writer: HashingWriter::new(file),
            start_byte,
            end_byte: start_byte,
            lines: 0,
            bytes: 0,
        })
    };

    let scan_res: Result<(), ZiEditError> =
        scan_line_ranges(&mut cache, &encoding_name, |cache, range: LineRange| {
            if cancel.load(Ordering::Acquire) {
                return Err(io::Error::new(io::ErrorKind::Interrupted, "CANCELLED"));
            }
            let line_bytes = range.total_bytes();
            if spec.mode == SplitMode::Bytes
                && line_bytes > spec.limit
                && !spec.allow_oversized_single_line
            {
                return Err(io::Error::other(format!(
                    "LINE_EXCEEDS_SPLIT_LIMIT:{}:{line_bytes}",
                    range.no
                )));
            }

            let need_rotate = match &current {
                None => true,
                Some(part) => match spec.mode {
                    SplitMode::Lines => part.lines >= spec.limit,
                    SplitMode::Bytes => {
                        part.lines > 0 && part.bytes.saturating_add(line_bytes) > spec.limit
                    }
                },
            };
            if need_rotate {
                if let Some(prev) = current.take() {
                    close_part(
                        prev,
                        &mut completed_parts,
                        spec.overwrite,
                        source,
                        &encoding_name,
                        &initial_sig,
                        snapshot,
                    )
                    .map_err(|e| io::Error::other(e.to_string()))?;
                }
                let part = open_new(next_index, range.start)
                    .map_err(|e| io::Error::other(e.to_string()))?;
                next_index += 1;
                current = Some(part);
            }

            if let Some(part) = current.as_mut() {
                let copied = copy_raw_range(cache, range.start, range.end, &mut part.writer)?;
                part.end_byte = range.end;
                part.lines += 1;
                part.bytes += copied;
            }
            total_lines += 1;
            if total_lines.is_multiple_of(2048) {
                update_snapshot(snapshot, |s| {
                    s.bytes_read = range.end.to_string();
                    s.lines_processed = total_lines;
                });
            }
            Ok(true)
        })
        .map(|_| ())
        .map_err(|e| {
            if e.kind() == io::ErrorKind::Interrupted {
                ZiEditError::Msg("CANCELLED".into())
            } else {
                ZiEditError::Msg(e.to_string())
            }
        });

    if let Err(err) = scan_res {
        drop(current);
        return Err(err);
    }

    if let Some(last) = current.take() {
        close_part(
            last,
            &mut completed_parts,
            spec.overwrite,
            source,
            &encoding_name,
            &initial_sig,
            snapshot,
        )?;
    }

    // 写分片清单（记录组别、原始起止字节、顺序、BOM 与摘要）。
    let manifest_path = crate::paths::validate_user_output_target(
        &out_dir.join(format!("{stem}.manifest.json")),
        false,
    )?;
    reject_source_alias(&manifest_path, source, "UTF-8")?;
    let manifest = SplitManifest {
        group_id,
        source_name: source
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_owned(),
        encoding: encoding_name,
        bom_hex: hex_encode(&bom),
        total_bytes: total_bytes.to_string(),
        total_lines,
        parts: completed_parts,
    };
    let json = serde_json::to_vec_pretty(&manifest)
        .map_err(|e| ZiEditError::Msg(format!("MANIFEST_ENCODE_FAILED:{e}")))?;
    let (temp, mut file) = TempOutput::create(&manifest_path)?;
    file.write_all(&json)?;
    file.sync_all()?;
    drop(file);
    temp.publish(&manifest_path, spec.overwrite)?;

    update_snapshot(snapshot, |s| {
        s.state = JobState::Completed;
        s.phase = "done".to_owned();
        s.bytes_read = total_bytes.to_string();
        s.lines_processed = total_lines;
        s.items_total = Some(s.outputs.len() as u64);
        s.manifest_path = Some(manifest_path.to_string_lossy().into_owned());
    });
    Ok(())
}

/// 原序合并分片：核对重复路径、编码冲突、可选摘要与组别；只写一次原 BOM，不新增末尾换行。
pub fn run_merge(
    spec: &MergeSpec,
    cancel: &AtomicBool,
    snapshot: &Mutex<TextJobSnapshot>,
) -> Result<(), ZiEditError> {
    if spec.parts.is_empty() {
        return Err(ZiEditError::Msg("MERGE_EMPTY_PARTS".into()));
    }
    let output = crate::paths::validate_user_output_target(Path::new(&spec.output_path), false)?;
    if !spec.overwrite && output.exists() {
        return Err(ZiEditError::Msg("TARGET_EXISTS".into()));
    }

    let mut seen_ids: HashSet<String> = HashSet::new();
    let mut part_sigs: Vec<(u64, u64, Option<String>)> = Vec::with_capacity(spec.parts.len());
    let mut total_bytes: u64 = 0;
    let mut resolved_enc = spec
        .expected_encoding
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(|s| encoding::canonical_name(s).map(str::to_owned))
        .transpose()
        .map_err(|_| ZiEditError::Msg("UNKNOWN_ENCODING".into()))?;
    let mut first_bom: Option<Vec<u8>> = None;

    for (i, part) in spec.parts.iter().enumerate() {
        crate::paths::reject_device_path(&part.path)?;
        let p = Path::new(&part.path);
        let meta = fs::metadata(p)
            .map_err(|_| ZiEditError::Msg(format!("MERGE_MISSING_PART:{}", part.path)))?;
        if !meta.is_file() {
            return Err(ZiEditError::Msg(format!(
                "MERGE_MISSING_PART:{}",
                part.path
            )));
        }
        let sig = file_signature(p)?;
        let identity = sig.2.clone().unwrap_or_else(|| part.path.to_lowercase());
        if !seen_ids.insert(identity) {
            return Err(ZiEditError::Msg(format!(
                "MERGE_DUPLICATE_PART:{}",
                part.path
            )));
        }
        let enc = match part.expected_encoding.as_deref() {
            Some(name) if !name.trim().is_empty() => encoding::canonical_name(name)
                .map(str::to_owned)
                .map_err(|_| ZiEditError::Msg("UNKNOWN_ENCODING".into()))?,
            _ => encoding::detect(p)?.name,
        };
        reject_source_alias(&output, p, &enc)?;
        if let Some(ref expected) = resolved_enc {
            if !expected.eq_ignore_ascii_case(&enc) {
                return Err(ZiEditError::Msg(format!(
                    "MERGE_ENCODING_CONFLICT:{expected}:{enc}"
                )));
            }
        } else {
            resolved_enc = Some(enc.clone());
        }
        if i == 0 {
            first_bom = match part.bom_hex.as_deref() {
                Some(h) if !h.is_empty() => Some(hex_decode(h)?),
                Some(_) => Some(Vec::new()),
                None => {
                    let mut c = ChunkCache::open(p)?;
                    Some(detect_bom(&mut c, &enc)?)
                }
            };
        }
        total_bytes = total_bytes.saturating_add(meta.len());
        part_sigs.push(sig);
    }

    let bom = first_bom.unwrap_or_default();
    update_snapshot(snapshot, |s| {
        s.total_bytes = total_bytes.to_string();
        s.items_total = Some(spec.parts.len() as u64);
        s.phase = "merging".to_owned();
    });

    let (temp, file) = TempOutput::create(&output)?;
    let mut writer = HashingWriter::new(file);
    let mut buf = vec![0u8; COPY_BUF_BYTES];
    let mut bytes_read: u64 = 0;

    for (idx, part) in spec.parts.iter().enumerate() {
        if cancel.load(Ordering::Acquire) {
            return Err(ZiEditError::Msg("CANCELLED".into()));
        }
        let p = Path::new(&part.path);
        check_source_unchanged(p, &part_sigs[idx])?;
        let mut reader = File::open(p)?;
        let mut part_hasher = Sha256::new();
        let mut first_read = true;
        loop {
            if cancel.load(Ordering::Acquire) {
                return Err(ZiEditError::Msg("CANCELLED".into()));
            }
            let n = reader.read(&mut buf)?;
            if n == 0 {
                break;
            }
            part_hasher.update(&buf[..n]);
            let mut slice = &buf[..n];
            // 仅跳过后续分片开头的重复 BOM，避免在合并正文里留下多余 BOM。
            if first_read && idx > 0 && !bom.is_empty() && slice.starts_with(&bom) {
                slice = &slice[bom.len()..];
            }
            first_read = false;
            writer.write_all(slice)?;
            bytes_read = bytes_read.saturating_add(n as u64);
        }
        let actual_sha = format!("{:x}", part_hasher.finalize());
        if let Some(expected_sha) = part.expected_sha256.as_deref()
            && !expected_sha.trim().is_empty()
            && !actual_sha.eq_ignore_ascii_case(expected_sha.trim())
        {
            return Err(ZiEditError::Msg(format!(
                "MERGE_DIGEST_MISMATCH:{}",
                part.path
            )));
        }
        check_source_unchanged(p, &part_sigs[idx])?;
        update_snapshot(snapshot, |s| {
            s.bytes_read = bytes_read.to_string();
            s.items_done = (idx + 1) as u64;
        });
    }

    let (file, written, sha256) = writer.finish()?;
    file.sync_all()?;
    drop(file);
    for (idx, part) in spec.parts.iter().enumerate() {
        check_source_unchanged(Path::new(&part.path), &part_sigs[idx])?;
    }
    let enc_name = resolved_enc.unwrap_or_else(|| "UTF-8".into());
    for part in &spec.parts {
        reject_source_alias(&output, Path::new(&part.path), &enc_name)?;
    }
    temp.publish(&output, spec.overwrite)?;

    let file_name = output
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_owned();
    update_snapshot(snapshot, |s| {
        s.state = JobState::Completed;
        s.phase = "done".to_owned();
        s.bytes_read = total_bytes.to_string();
        s.outputs.push(JobOutput {
            index: 1,
            path: output.to_string_lossy().into_owned(),
            file_name,
            start_byte: "0".to_owned(),
            end_byte: written.to_string(),
            lines: 0,
            bytes: written.to_string(),
            sha256,
            status: "completed".to_owned(),
        });
    });
    Ok(())
}

/// 统一执行入口：供后台线程与单元测试直接复用。
pub fn execute_job(spec: TextJobSpec, cancel: &AtomicBool, snapshot: &Mutex<TextJobSnapshot>) {
    let result = match &spec {
        TextJobSpec::Extract(s) => run_extract(s, cancel, snapshot),
        TextJobSpec::Split(s) => run_split(s, cancel, snapshot),
        TextJobSpec::Merge(s) => run_merge(s, cancel, snapshot),
    };
    if let Err(err) = result {
        let msg = err.to_string();
        let state = if msg == "CANCELLED" {
            JobState::Cancelled
        } else {
            JobState::Failed
        };
        finish_error(snapshot, state, msg);
    }
}

/// 便于单元测试从 `VecDeque` 确认未发生无界读取（保留兼容辅助）。
#[allow(dead_code)]
fn _keep_types(_: VecDeque<LineRange>) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "生成并校验 1 GiB+ 临时日志（仅 T055 专项核验执行）"]
    fn text_jobs_1gib_log_verification() {
        let dir = std::env::temp_dir().join(format!(
            "ziedit-1gib-log-{}-{}",
            std::process::id(),
            super::super::protection::new_id().unwrap()
        ));
        fs::create_dir_all(&dir).unwrap();
        let src = dir.join("big.log");
        let target_bytes: u64 = 1024 * 1024 * 1024 + 1024;
        let mut src_hasher = Sha256::new();
        let mut total_lines: u64 = 0;
        let mut written: u64 = 0;
        {
            let f = File::create(&src).unwrap();
            let mut w = BufWriter::with_capacity(1024 * 1024, f);
            while written < target_bytes {
                total_lines += 1;
                let tag = if total_lines == 10 || total_lines == 12 {
                    "MATCH"
                } else {
                    "INFO "
                };
                let line = format!(
                    "{total_lines:010} 中文日志 {tag} payload=0123456789abcdef0123456789abcdef0123456789abcdef\r\n"
                );
                let mut bytes = line.as_bytes();
                if written + bytes.len() as u64 >= target_bytes {
                    // 末行故意无尾换行
                    bytes = &bytes[..bytes.len() - 2];
                }
                w.write_all(bytes).unwrap();
                src_hasher.update(bytes);
                written += bytes.len() as u64;
            }
            w.flush().unwrap();
        }
        let src_sha = format!("{:x}", src_hasher.finalize());
        assert!(written >= 1024 * 1024 * 1024);

        let reg = TextJobRegistry::default();
        // 1) 提取第 10、12 行带前后各 2 行 → 仅输出 8–14（7 行）
        let ext_out = dir.join("ext.log");
        let (c1, s1) = reg.register("ext".into(), "extract", written).unwrap();
        execute_job(
            TextJobSpec::Extract(ExtractSpec {
                source_path: src.to_str().unwrap().into(),
                output_path: ext_out.to_str().unwrap().into(),
                encoding: Some("UTF-8".into()),
                start_line: Some(1),
                end_line: Some(100),
                mode: ExtractMode::Include,
                pattern: "MATCH".into(),
                regex: false,
                case_sensitive: true,
                whole_word: false,
                before: 2,
                after: 2,
                overwrite: false,
            }),
            &c1,
            &s1,
        );
        let ext_done = reg.snapshot("ext", true).unwrap();
        assert_eq!(ext_done.state, JobState::Completed, "{:?}", ext_done.error);
        let ext_text = fs::read_to_string(&ext_out).unwrap();
        let got_nos: Vec<u64> = ext_text
            .lines()
            .map(|l| l[..10].parse::<u64>().unwrap())
            .collect();
        assert_eq!(got_nos, vec![8, 9, 10, 11, 12, 13, 14]);

        // 2) 按行数与按字节拆分 → 原序合并 SHA-256 逐字节一致
        for (tag, mode, limit) in [
            ("lines", SplitMode::Lines, total_lines / 3 + 1),
            ("bytes", SplitMode::Bytes, 300 * 1024 * 1024),
        ] {
            let split_dir = dir.join(format!("split-{tag}"));
            let (cs, ss) = reg.register(format!("s-{tag}"), "split", written).unwrap();
            execute_job(
                TextJobSpec::Split(SplitSpec {
                    source_path: src.to_str().unwrap().into(),
                    output_dir: split_dir.to_str().unwrap().into(),
                    prefix: Some("big".into()),
                    encoding: Some("UTF-8".into()),
                    mode,
                    limit,
                    allow_oversized_single_line: false,
                    overwrite: false,
                }),
                &cs,
                &ss,
            );
            let sdone = reg.snapshot(&format!("s-{tag}"), true).unwrap();
            assert_eq!(sdone.state, JobState::Completed, "{tag}: {:?}", sdone.error);
            assert!(sdone.outputs.len() >= 3);
            let merged = dir.join(format!("merged-{tag}.log"));
            let (cm, sm) = reg.register(format!("m-{tag}"), "merge", written).unwrap();
            execute_job(
                TextJobSpec::Merge(MergeSpec {
                    parts: sdone
                        .outputs
                        .iter()
                        .map(|o| MergePart {
                            path: o.path.clone(),
                            expected_sha256: Some(o.sha256.clone()),
                            expected_encoding: Some("UTF-8".into()),
                            bom_hex: None,
                        })
                        .collect(),
                    output_path: merged.to_str().unwrap().into(),
                    expected_group_id: None,
                    expected_encoding: Some("UTF-8".into()),
                    overwrite: false,
                }),
                &cm,
                &sm,
            );
            let mdone = reg.snapshot(&format!("m-{tag}"), true).unwrap();
            assert_eq!(mdone.state, JobState::Completed, "{tag}: {:?}", mdone.error);
            assert_eq!(mdone.outputs[0].sha256, src_sha);
            assert_eq!(mdone.outputs[0].bytes, written.to_string());
        }

        // 3) 拒绝覆盖原件
        let (cr, sr) = reg.register("same".into(), "extract", written).unwrap();
        execute_job(
            TextJobSpec::Extract(ExtractSpec {
                source_path: src.to_str().unwrap().into(),
                output_path: src.to_str().unwrap().into(),
                encoding: None,
                start_line: None,
                end_line: None,
                mode: ExtractMode::Include,
                pattern: String::new(),
                regex: false,
                case_sensitive: false,
                whole_word: false,
                before: 0,
                after: 0,
                overwrite: true,
            }),
            &cr,
            &sr,
        );
        assert_eq!(reg.snapshot("same", true).unwrap().state, JobState::Failed);

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn split_rejects_traversal_and_reserved_prefix() {
        let dir = crate::paths::storage_test_dir("text-jobs-prefix");
        let src = dir.join("source.txt");
        let out_dir = dir.join("out");
        fs::write(&src, "line1\nline2\n").unwrap();
        let cancel = AtomicBool::new(false);

        for bad in ["../escape", r"a\b", "sub/part", "CON", "  ", ".."] {
            let snap = Mutex::new(TextJobSnapshot::new("j".into(), "split", 12));
            let err = run_split(
                &SplitSpec {
                    source_path: src.to_string_lossy().into_owned(),
                    output_dir: out_dir.to_string_lossy().into_owned(),
                    prefix: Some(bad.to_string()),
                    encoding: Some("UTF-8".into()),
                    mode: SplitMode::Lines,
                    limit: 1,
                    allow_oversized_single_line: false,
                    overwrite: false,
                },
                &cancel,
                &snap,
            )
            .unwrap_err();
            assert_eq!(err.code(), Some("INVALID_FILENAME_PREFIX"), "prefix={bad}");
        }
        assert!(
            !dir.join("escape.part0001.txt").exists(),
            "越界前缀不得落盘"
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn temp_output_publish_preserves_original_when_overwrite_fails() {
        let dir = crate::paths::storage_test_dir("text-jobs-publish");
        let target = dir.join("existing.txt");
        fs::write(&target, b"keep-original").unwrap();

        // overwrite=false 时映射为 TARGET_EXISTS，原件与临时清理均保持完好。
        let (temp, mut f) = TempOutput::create(&target).unwrap();
        f.write_all(b"new-content").unwrap();
        f.sync_all().unwrap();
        drop(f);
        let err = temp.publish(&target, false).unwrap_err();
        assert_eq!(err.to_string(), "TARGET_EXISTS");
        assert_eq!(fs::read(&target).unwrap(), b"keep-original");

        // Windows 下目标句柄被独占锁定时，atomic_replace_file 失败但原件不被预先删除。
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let _lock = OpenOptions::new()
                .write(true)
                .share_mode(0)
                .open(&target)
                .unwrap();
            let (temp2, mut f2) = TempOutput::create(&target).unwrap();
            f2.write_all(b"replacement").unwrap();
            f2.sync_all().unwrap();
            drop(f2);
            assert!(temp2.publish(&target, true).is_err());
            drop(_lock);
            assert_eq!(
                fs::read(&target).unwrap(),
                b"keep-original",
                "覆盖失败时原文件必须 100% 保留"
            );
        }

        // 正常覆盖替换成功。
        let (temp3, mut f3) = TempOutput::create(&target).unwrap();
        f3.write_all(b"replaced-ok").unwrap();
        f3.sync_all().unwrap();
        drop(f3);
        temp3.publish(&target, true).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"replaced-ok");

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn text_job_registry_evicts_oldest_finished_jobs_but_keeps_running() {
        let reg = TextJobRegistry::default();
        // 先注册一个保持 Running 的任务。
        let (_, _running_snap) = reg.register("running-0".into(), "extract", 10).unwrap();

        // 再连续注册并完成 40 个任务（超过 MAX_FINISHED_JOBS=32）。
        for i in 0..40usize {
            let id = format!("done-{i}");
            let (_, snap) = reg.register(id, "extract", 10).unwrap();
            snap.lock().unwrap().state = JobState::Completed;
        }

        // Running 任务仍在，最早完成的任务已被淘汰，驻留已完成数不超过 MAX_FINISHED_JOBS。
        assert!(reg.snapshot("running-0", false).is_ok());
        assert!(reg.snapshot("done-0", false).is_err());
        assert!(reg.snapshot("done-39", false).is_ok());
        let map = reg.jobs.lock().unwrap();
        let finished_count = map
            .values()
            .filter(|e| e.snapshot.lock().unwrap().state != JobState::Running)
            .count();
        assert!(finished_count <= MAX_FINISHED_JOBS);
    }
}
