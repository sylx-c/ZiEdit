//! 跨文件搜索：并行分块扫描、取消、进度和显式的不完整结果。
use crate::search_ignore::IgnoreStack;
use crate::{encoding, file_engine, kind_detect};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{
    Arc, LazyLock, Mutex,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};
use std::time::{Duration, Instant};
use tauri::Emitter;

/// 一次搜索最多扫描的文件数（哨兵文案与之同源）
const SCAN_LIMIT: usize = 2000;
/// 每个文件最多回报的命中数（哨兵文案与之同源）
const HITS_PER_FILE: usize = 50;
/// skipped 明细最多保留的条数（总数照常计入 skippedCount）
const SKIPPED_DETAIL: usize = 200;
/// 单个文件的大小上限（哨兵文案与之同源）
const SIZE_LIMIT: u64 = 100 * 1024 * 1024;
/// 不进搜索的目录名：依赖目录、构建产物、版本库内部目录
const EXCLUDED_DIRS: [&str; 7] = [
    "node_modules",
    ".git",
    "target",
    "dist",
    "EBWebView",
    "__pycache__",
    ".venv",
];

/// 搜索上限。命令入口用默认值；测试可以调小，用少量文件覆盖上限分支
#[derive(Clone, Copy)]
struct Limits {
    max_files: usize,
    scan_limit: usize,
}

/// 目录联接（junction）在 Windows 上 `is_symlink()` 为 false，但仍会走出用户选择的根。
/// 只跳过目录重解析点，避免把 OneDrive 文件占位也排除出搜索。
fn is_reparse_point(path: &Path) -> bool {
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

/// 参与扫描的线程数：按可用并行度取 2–8
fn worker_count() -> usize {
    std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(2, 8)
}

/// 路径的统一排序口径：按路径编码字节的字典序，与平台的大小写折叠、线程调度都无关
fn path_order(a: &Path, b: &Path) -> std::cmp::Ordering {
    a.as_os_str()
        .as_encoded_bytes()
        .cmp(b.as_os_str().as_encoded_bytes())
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FifOptions {
    pub case_sensitive: bool,
    pub whole_word: bool,
    pub regex: bool,
}
#[derive(Debug, Serialize, Clone)]
pub struct FifHit {
    pub line: u64,
    pub col: u64,
    pub text: String,
}
#[derive(Debug, Serialize, Clone)]
pub struct FifFile {
    pub path: String,
    pub hits: Vec<FifHit>,
}
#[derive(Debug, Serialize)]
pub struct FifSkipped {
    pub path: String,
    pub reason: String,
}
#[derive(Debug, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct FifResult {
    pub files: Vec<FifFile>,
    pub scanned: usize,
    pub skipped: Vec<FifSkipped>,
    pub skipped_count: usize,
    pub limits: Vec<String>,
    pub cancelled: bool,
}
type Jobs = Mutex<HashMap<String, Arc<AtomicBool>>>;
static JOBS: LazyLock<Jobs> = LazyLock::new(Default::default);
fn jobs() -> &'static Jobs {
    &JOBS
}

fn glob_regex(glob: &str) -> Result<regex::Regex, String> {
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
/// skipped 明细的积累：明细只保留路径最小的 `SKIPPED_DETAIL` 条，其余只计数。
/// 顺序不随线程调度变化，占用也不随被跳过的条目数无界增长
#[derive(Default)]
struct SkipLog {
    kept: Vec<(PathBuf, String)>,
    overflow: usize,
}
impl SkipLog {
    /// 攒到这个条数就裁剪一次
    const TRIM_AT: usize = 4 * SKIPPED_DETAIL;
    fn push(&mut self, path: PathBuf, reason: String) {
        self.kept.push((path, reason));
        if self.kept.len() >= Self::TRIM_AT {
            self.trim();
        }
    }
    /// 并入另一份日志（线程各自的层结果）： kept 有界，合并后超预算就立即裁剪
    fn merge(&mut self, other: SkipLog) {
        self.overflow += other.overflow;
        self.kept.extend(other.kept);
        if self.kept.len() >= Self::TRIM_AT {
            self.trim();
        }
    }
    /// 丢弃路径最大的条目：它们不可能再进入明细
    fn trim(&mut self) {
        self.kept.sort_by(|a, b| path_order(&a.0, &b.0));
        self.overflow += self.kept.len().saturating_sub(SKIPPED_DETAIL);
        self.kept.truncate(SKIPPED_DETAIL);
    }
    /// 排好序写入结果：明细按路径排列，总数照常累计
    fn finish(mut self, out: &mut FifResult) {
        self.trim();
        out.skipped_count = self.kept.len() + self.overflow;
        out.skipped = self
            .kept
            .into_iter()
            .map(|(path, reason)| FifSkipped {
                path: path.to_string_lossy().into(),
                reason,
            })
            .collect();
    }
}
fn limit(out: &mut FifResult, reason: &str) {
    if !out.limits.iter().any(|x| x == reason) {
        out.limits.push(reason.into());
    }
}

/// 一次搜索里各线程共用的只读参数
struct SearchParams<'a> {
    root: &'a Path,
    needle: &'a str,
    re: Option<regex::Regex>,
    filter: regex::Regex,
    opts: FifOptions,
    respect_gitignore: bool,
    cancel: &'a AtomicBool,
}

/// 一组线程共用的进度回调：调用串行化在一把锁后面
type SharedProgress<'a> = Mutex<&'a mut (dyn FnMut(usize) + Send)>;

/// 一个待展开的目录及其生效的 `.gitignore` 规则链
struct PendingDir {
    dir: PathBuf,
    chain: Vec<Arc<IgnoreStack>>,
}

/// 候选文件的在线收集：只保留路径排序后最小的 `cap` 条（排序截断后仍可能进入最终候选的那部分），
/// 其余只计入总数。目录项动辄几十万时，临时内存不再随目录项总数同步增长；候选顺序与截断结果
/// 对调用方保持不变（最终候选永远是路径最小的那一批）。
/// 需要保证：`kept` 始终按路径升序、不超过 `cap`。
struct CandidateSet {
    cap: usize,
    kept: Vec<PathBuf>,
    total: usize,
}
impl CandidateSet {
    fn new(cap: usize) -> Self {
        Self {
            cap,
            kept: Vec::new(),
            total: 0,
        }
    }
    fn push(&mut self, path: PathBuf) {
        self.total += 1;
        self.insert(path);
    }
    /// 只动保留集，不计总数（`merge` 的总数走 `other.total`）
    fn insert(&mut self, path: PathBuf) {
        let pos = self
            .kept
            .partition_point(|p| path_order(p, &path) == std::cmp::Ordering::Less);
        if pos >= self.cap {
            return; // 比已保留的 cap 条都大：截断后不可能入选
        }
        self.kept.insert(pos, path);
        self.kept.truncate(self.cap);
    }
    /// 并入一份线程批次：总数走 `other.total`，保留集逐条走同一套插入
    fn merge(&mut self, other: CandidateSet) {
        self.total += other.total;
        for path in other.kept {
            self.insert(path);
        }
    }
    /// 收尾：按路径排好序的保留集
    fn finish(self) -> Vec<PathBuf> {
        self.kept
    }
}

/// 一个线程在一层目录上收到的结果，层结束后按路径归并。候选与跳过明细在线封顶：
/// 单个大目录也不会让临时内存随目录项总数增长
struct WalkBatch {
    files: CandidateSet,
    dirs: Vec<PendingDir>,
    skipped: SkipLog,
}
impl WalkBatch {
    fn new(cap: usize) -> Self {
        Self {
            files: CandidateSet::new(cap),
            dirs: Vec::new(),
            skipped: SkipLog::default(),
        }
    }
}

/// 一个线程扫完的一批文件：命中文件带着它在候选序里的位置，归并后按它恢复候选顺序
#[derive(Default)]
struct ScanBatch {
    files: Vec<(usize, FifFile)>,
    skipped: Vec<(PathBuf, String)>,
    hits_limited: bool,
}

#[allow(clippy::too_many_arguments)] // 命令入口与测试共用的搜索入口，参数即一次搜索的完整输入
fn search(
    root: &Path,
    needle: &str,
    opts: FifOptions,
    glob: &str,
    max_files: usize,
    respect_gitignore: bool,
    cancel: &AtomicBool,
    progress: impl FnMut(usize) + Send,
) -> Result<FifResult, String> {
    search_with_limits(
        root,
        needle,
        opts,
        glob,
        Limits {
            max_files,
            scan_limit: SCAN_LIMIT,
        },
        respect_gitignore,
        cancel,
        progress,
    )
}

#[allow(clippy::too_many_arguments)] // 同 search：上限取自调用方，便于用少量文件覆盖上限分支
fn search_with_limits(
    root: &Path,
    needle: &str,
    opts: FifOptions,
    glob: &str,
    limits: Limits,
    respect_gitignore: bool,
    cancel: &AtomicBool,
    mut progress: impl FnMut(usize) + Send,
) -> Result<FifResult, String> {
    // 唯一的文件路径参数即搜索根：设备路径在读盘前拒绝（命令层门禁，find_in_files 转发于此）
    crate::paths::reject_device_path(&root.to_string_lossy()).map_err(|e| e.to_string())?;
    if !root.is_dir() {
        return Err("Search root is not a directory".into());
    }
    let mut out = FifResult::default();
    if needle.is_empty() {
        return Ok(out);
    }
    let re = if opts.regex {
        Some(
            regex::RegexBuilder::new(needle)
                .case_insensitive(!opts.case_sensitive)
                .size_limit(1 << 20)
                .dfa_size_limit(1 << 20)
                .build()
                .map_err(|e| e.to_string())?,
        )
    } else {
        None
    };
    let params = SearchParams {
        root,
        needle,
        re,
        filter: glob_regex(glob)?,
        opts,
        respect_gitignore,
        cancel,
    };
    let callback: &mut (dyn FnMut(usize) + Send) = &mut progress;
    let progress: SharedProgress<'_> = Mutex::new(callback);
    let mut skipped = SkipLog::default();
    let (files, unexplored) = walk(&params, limits, &mut skipped);
    let (batches, scanned) = scan(&params, &files, &progress);
    let mut matches: Vec<(usize, FifFile)> = Vec::new();
    for batch in batches {
        let ScanBatch {
            files,
            skipped: batch_skipped,
            hits_limited,
        } = batch;
        matches.extend(files);
        // 扫描阶段跳过的条目不超过扫描上限，直接并入，收尾时一并排序
        skipped.kept.extend(batch_skipped);
        if hits_limited {
            limit(&mut out, &format!("hits-per-file:{HITS_PER_FILE}"));
        }
    }
    // 并行扫描的完成顺序不固定：命中文件按候选顺序（即路径顺序）排好，再截到上限
    matches.sort_by_key(|(order, _)| *order);
    out.scanned = scanned;
    skipped.finish(&mut out);
    if out.scanned >= limits.scan_limit && unexplored {
        limit(&mut out, &format!("scanned-files:{}", limits.scan_limit));
    }
    if matches.len() > limits.max_files {
        matches.truncate(limits.max_files);
        limit(&mut out, &format!("matching-files:{}", limits.max_files));
    }
    out.files = matches.into_iter().map(|(_, file)| file).collect();
    out.cancelled = cancel.load(Ordering::Relaxed);
    Ok(out)
}

/// 走目录，收集候选文件。逐层推进：同一层的目录分给各线程并行读取，每层结束按路径排序——
/// 不论线程怎样调度，候选顺序都一样，之后按上限截到的是同一批文件。
/// 返回（按路径排好序的候选文件，候选数达到扫描上限时是否还有没展开的目录）
fn walk(params: &SearchParams<'_>, limits: Limits, skipped: &mut SkipLog) -> (Vec<PathBuf>, bool) {
    // 根目录的规则文件读不出来时不吞掉：记入跳过明细后继续，本次搜索按「无根规则」进行
    let root_chain = if params.respect_gitignore {
        match IgnoreStack::chain_under(&[], params.root) {
            Ok(chain) => chain,
            Err(e) => {
                skipped.push(
                    params.root.to_path_buf(),
                    format!("gitignore-unreadable:{e}"),
                );
                Vec::new()
            }
        }
    } else {
        Vec::new()
    };
    let mut frontier = vec![PendingDir {
        dir: params.root.to_path_buf(),
        chain: root_chain,
    }];
    let mut candidates = CandidateSet::new(limits.scan_limit);
    let mut unexplored = false;
    while !frontier.is_empty() && !params.cancel.load(Ordering::Relaxed) {
        let workers = worker_count().min(frontier.len());
        let mut parts: Vec<Vec<PendingDir>> = (0..workers).map(|_| Vec::new()).collect();
        for (k, dir) in frontier.drain(..).enumerate() {
            parts[k % workers].push(dir);
        }
        // 每份目录任务一个线程，全部同时启动：两份任务时并行推进，主线程只等归并
        let mut batches = std::thread::scope(|scope| {
            let mut spawned = Vec::with_capacity(parts.len());
            for part in parts {
                spawned.push(scope.spawn(move || {
                    let mut batch = WalkBatch::new(limits.scan_limit);
                    for dir in part {
                        walk_dir(dir, params, &mut batch);
                    }
                    batch
                }));
            }
            let mut batches = Vec::with_capacity(spawned.len());
            for handle in spawned {
                batches.push(
                    handle
                        .join()
                        .unwrap_or_else(|e| std::panic::resume_unwind(e)),
                );
            }
            batches
        });
        let mut next: Vec<PendingDir> = Vec::new();
        for batch in batches.drain(..) {
            let WalkBatch {
                files,
                dirs,
                skipped: batch_skipped,
            } = batch;
            candidates.merge(files);
            next.extend(dirs);
            skipped.merge(batch_skipped);
        }
        next.sort_by(|a, b| path_order(&a.dir, &b.dir));
        if candidates.total >= limits.scan_limit {
            unexplored = !next.is_empty();
            break;
        }
        frontier = next;
    }
    unexplored |= candidates.total > limits.scan_limit;
    let files = candidates.finish();
    (files, unexplored)
}

/// 读一个目录：文件按通配过滤后成为候选，子目录进入下一层；符号链接、目录联接、
/// 排除目录与 `.gitignore` 命中的条目记入 skipped
fn walk_dir(pending: PendingDir, params: &SearchParams<'_>, batch: &mut WalkBatch) {
    let PendingDir { dir, chain } = pending;
    #[cfg(test)]
    tests::run_visit_hook(&dir);
    let entries = match std::fs::read_dir(&dir) {
        Ok(rd) => rd,
        Err(e) => {
            batch.skipped.push(dir, e.to_string());
            return;
        }
    };
    for entry in entries {
        if params.cancel.load(Ordering::Relaxed) {
            return;
        }
        let entry = match entry {
            Ok(e) => e,
            Err(e) => {
                batch.skipped.push(dir.clone(), e.to_string());
                continue;
            }
        };
        let path = entry.path();
        let ty = match entry.file_type() {
            Ok(t) => t,
            Err(e) => {
                batch.skipped.push(path, e.to_string());
                continue;
            }
        };
        if ty.is_symlink() {
            batch.skipped.push(path, "symlink".into());
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if ty.is_dir() {
            if is_reparse_point(&path) {
                batch.skipped.push(path, "reparse".into());
                continue;
            }
            if EXCLUDED_DIRS.contains(&name.as_str()) {
                batch.skipped.push(path, "excluded-directory".into());
                continue;
            }
            // 目录被忽略后整棵子树都不进搜索（其中的 `!` 放行不生效，同 git）
            if params.respect_gitignore && IgnoreStack::is_ignored(&chain, &path, true) {
                batch.skipped.push(path, "gitignore".into());
                continue;
            }
            // 内层规则文件读不出来时记入跳过明细，目录本身照常带着外层规则下探
            let inner_chain = if params.respect_gitignore {
                match IgnoreStack::chain_under(&chain, &path) {
                    Ok(inner) => inner,
                    Err(e) => {
                        batch
                            .skipped
                            .push(path.clone(), format!("gitignore-unreadable:{e}"));
                        chain.clone()
                    }
                }
            } else {
                Vec::new()
            };
            batch.dirs.push(PendingDir {
                dir: path,
                chain: inner_chain,
            });
            continue;
        }
        if !ty.is_file() {
            continue;
        }
        let relative = path
            .strip_prefix(params.root)
            .unwrap_or(&path)
            .to_string_lossy()
            .replace('\\', "/");
        if !(params.filter.is_match(&name) || params.filter.is_match(&relative)) {
            continue;
        }
        if params.respect_gitignore && IgnoreStack::is_ignored(&chain, &path, false) {
            batch.skipped.push(path, "gitignore".into());
            continue;
        }
        batch.files.push(path);
    }
}

/// 并行扫描候选文件：各线程按原子计数取文件（文件大小不均时自然负载均衡），
/// 每个线程攒一批结果，归并时恢复候选顺序。返回（各线程的结果批次，已扫描的文件数）
fn scan(
    params: &SearchParams<'_>,
    files: &[PathBuf],
    progress: &SharedProgress<'_>,
) -> (Vec<ScanBatch>, usize) {
    let next_file = AtomicUsize::new(0);
    let scanned = AtomicUsize::new(0);
    let gate = Mutex::new(());
    let workers = worker_count().min(files.len()).max(1);
    let batches = std::thread::scope(|scope| {
        let mut spawned = Vec::with_capacity(workers - 1);
        for _ in 1..workers {
            spawned.push(scope.spawn(|| {
                let mut batch = ScanBatch::default();
                while take_and_scan(
                    params, files, &next_file, &scanned, &gate, progress, &mut batch,
                ) {}
                batch
            }));
        }
        let mut mine = ScanBatch::default();
        while take_and_scan(
            params, files, &next_file, &scanned, &gate, progress, &mut mine,
        ) {}
        let mut batches = vec![mine];
        for handle in spawned {
            batches.push(
                handle
                    .join()
                    .unwrap_or_else(|e| std::panic::resume_unwind(e)),
            );
        }
        batches
    });
    (batches, scanned.load(Ordering::Relaxed))
}

/// 取下一个候选文件并扫描。返回 false 表示文件取完或搜索已取消。
/// 计数与进度在同一把锁后面：回调里置取消时，下一个文件不会再被计入
fn take_and_scan(
    params: &SearchParams<'_>,
    files: &[PathBuf],
    next_file: &AtomicUsize,
    scanned: &AtomicUsize,
    gate: &Mutex<()>,
    progress: &SharedProgress<'_>,
    batch: &mut ScanBatch,
) -> bool {
    let k = next_file.fetch_add(1, Ordering::Relaxed);
    if k >= files.len() {
        return false;
    }
    let serial = gate.lock().unwrap_or_else(|e| e.into_inner());
    if params.cancel.load(Ordering::Relaxed) {
        return false;
    }
    let n = scanned.fetch_add(1, Ordering::Relaxed) + 1;
    (progress.lock().unwrap_or_else(|e| e.into_inner()))(n);
    drop(serial);
    scan_file(params, k, &files[k], batch);
    true
}

/// 扫一个文件：类型探测 → 编码探测 → 分块流式匹配。跳过与读取失败都进 skipped，不中断整次搜索
fn scan_file(params: &SearchParams<'_>, order: usize, path: &Path, batch: &mut ScanBatch) {
    let meta = match std::fs::metadata(path) {
        Ok(m) => m,
        Err(e) => {
            batch.skipped.push((path.to_path_buf(), e.to_string()));
            return;
        }
    };
    if meta.len() > SIZE_LIMIT {
        batch
            .skipped
            .push((path.to_path_buf(), "size-limit:100MiB".into()));
        return;
    }
    // 探测缓存：kind/encoding 走 (path,len,mtime) 进程内 LRU，
    // 重复扫描同一项目时探测零 I/O（visit_lines 全文扫描仍是内容主力）
    let kind = match kind_detect::detect_cached(path) {
        Ok(k) => k,
        Err(e) => {
            batch.skipped.push((path.to_path_buf(), e.to_string()));
            return;
        }
    };
    // 跳过二进制与图片文件
    if kind.binary || kind.route != kind_detect::ViewRoute::Text {
        batch.skipped.push((path.to_path_buf(), "binary".into()));
        return;
    }
    let enc = match encoding::detect_cached(path) {
        Ok(e) => e,
        Err(e) => {
            batch.skipped.push((path.to_path_buf(), e.to_string()));
            return;
        }
    };
    let mut hits = Vec::new();
    let mut hits_limited = false;
    let read = file_engine::visit_lines(path, &enc.name, SIZE_LIMIT, |no, line| {
        if params.cancel.load(Ordering::Relaxed) {
            return false;
        }
        let cols = file_engine::text_match::find_all_in(
            line,
            params.re.as_ref(),
            params.needle,
            params.opts.case_sensitive,
            params.opts.whole_word,
        );
        if let Some(col) = cols.first() {
            if hits.len() == HITS_PER_FILE {
                hits_limited = true;
                return false;
            }
            hits.push(FifHit {
                line: no,
                col: line[..*col].chars().count() as u64 + 1,
                text: line.chars().take(200).collect(),
            });
        }
        true
    });
    if let Err(e) = read {
        batch.skipped.push((path.to_path_buf(), e));
    }
    batch.hits_limited |= hits_limited;
    if !hits.is_empty() {
        batch.files.push((
            order,
            FifFile {
                path: path.to_string_lossy().into(),
                hits,
            },
        ));
    }
}

#[allow(clippy::too_many_arguments)] // IPC 边界：命令参数逐个对应前端 invoke 的键
#[tauri::command]
pub async fn find_in_files(
    app: tauri::AppHandle,
    root: String,
    needle: String,
    opts: FifOptions,
    max_files: Option<usize>,
    job_id: String,
    glob: Option<String>,
    // 旧调用方不传时按「遵守 .gitignore」处理
    respect_gitignore: Option<bool>,
) -> Result<FifResult, String> {
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut registry = jobs().lock().map_err(|e| e.to_string())?;
        if registry.len() >= 4 || registry.contains_key(&job_id) {
            return Err("Search already running or job limit reached".into());
        }
        registry.insert(job_id.clone(), cancel.clone());
    }
    let id = job_id.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let mut last = Instant::now() - Duration::from_secs(1);
        search(
            &PathBuf::from(root),
            &needle,
            opts,
            glob.as_deref().unwrap_or("*"),
            max_files.unwrap_or(100).clamp(1, 100),
            respect_gitignore.unwrap_or(true),
            &cancel,
            |scanned| {
                if last.elapsed() >= Duration::from_millis(100) {
                    let _ = app.emit(
                        "find-progress",
                        serde_json::json!({ "jobId": id, "scanned": scanned }),
                    );
                    last = Instant::now();
                }
            },
        )
    })
    .await
    .map_err(|e| e.to_string());
    jobs().lock().map_err(|e| e.to_string())?.remove(&job_id);
    result?
}
#[tauri::command]
pub fn find_cancel(
    pages: tauri::State<'_, SearchPageRegistry>,
    job_id: String,
) -> Result<(), String> {
    if let Some(cancel) = jobs().lock().map_err(|e| e.to_string())?.get(&job_id) {
        cancel.store(true, Ordering::Relaxed);
    }
    let _ = pages.cancel(&job_id, None);
    Ok(())
}

pub use crate::file_engine::search_pages::{
    SearchCursor, SearchPage, SearchPageRegistry, SearchPageRequest,
};

/// 启动可续取分页搜索（当前文档 / 已开标签 / 目录）。
#[tauri::command]
pub async fn search_open(
    app: tauri::AppHandle,
    request: SearchPageRequest,
) -> Result<SearchPage, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let pages = app.state::<SearchPageRegistry>();
        pages.open(request)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 沿游标续取下一页命中，不重报；代次过期或游标不匹配返回 expired=true。
#[tauri::command]
pub async fn search_next(
    app: tauri::AppHandle,
    query_id: String,
    generation: u64,
    cursor: SearchCursor,
) -> Result<SearchPage, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let pages = app.state::<SearchPageRegistry>();
        pages.next(&query_id, generation, cursor)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 取消指定代次的分页搜索，释放后台句柄并保留已得结果供查阅导出。
#[tauri::command]
pub fn search_cancel(
    pages: tauri::State<'_, SearchPageRegistry>,
    query_id: String,
    generation: Option<u64>,
) -> Result<bool, String> {
    pages.cancel(&query_id, generation)
}

pub use crate::file_engine::batch_replace::{
    BatchReplaceRegistry, ReplaceApplyResult, ReplacePreviewResult, ReplaceQuery,
    ReplaceSourceInput,
};
pub use crate::file_engine::change_record::{OperationReport, OperationSummary};

fn load_protection_policy(
    app: &tauri::AppHandle,
) -> Result<(bool, u64), crate::error::ZiEditError> {
    let config = crate::paths::config_dir(app)?;
    let now = crate::file_engine::protection::now_ms();
    let settings_val = std::fs::read(config.join("settings.json"))
        .ok()
        .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
        .unwrap_or_else(|| serde_json::json!({}));
    let enabled = settings_val
        .get("backupEnabled")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(true);
    let keep = settings_val
        .get("backupKeep")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(3);
    let days = super::misc::retention_days(&settings_val, now);
    Ok((!enabled || keep == 0, days))
}

fn invalidate_changed_path(app: &tauri::AppHandle, path: &str) {
    use tauri::Manager;
    encoding::invalidate_probes(Path::new(path));
    let _ = crate::commands::text::invalidate(
        &app.state::<crate::commands::text::TextRegistry>(),
        path,
    );
    let _ =
        crate::commands::csv::invalidate(&app.state::<crate::commands::csv::CsvRegistry>(), path);
}

/// 生成跨文件替换冻结预览（识别未保存、只读、超限、重复实体）。
#[tauri::command]
pub async fn replace_preview(
    app: tauri::AppHandle,
    sources: Vec<ReplaceSourceInput>,
    query: ReplaceQuery,
) -> Result<ReplacePreviewResult, crate::error::ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let previews = app.state::<BatchReplaceRegistry>();
        let (needs_consent, retention_days) = load_protection_policy(&app)?;
        previews.preview(&sources, &query, needs_consent, retention_days)
    })
    .await
    .map_err(|e| crate::error::ZiEditError::Msg(e.to_string()))?
}

/// 按预览标识逐目标保护并原子提交跨文件替换，写盘后同步失效文本/表格/编码缓存。
#[tauri::command]
pub async fn replace_apply(
    app: tauri::AppHandle,
    preview_id: String,
    selected_by_file: std::collections::HashMap<String, Vec<String>>,
    allow_once: Option<bool>,
) -> Result<ReplaceApplyResult, crate::error::ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        let previews = app.state::<BatchReplaceRegistry>();
        let config = crate::paths::config_dir(&app)?;
        let (_, retention_days) = load_protection_policy(&app)?;
        let store = crate::file_engine::protection::ProtectionStore::new(&config);
        let result = previews.apply(
            &store,
            &preview_id,
            &selected_by_file,
            allow_once.unwrap_or(false),
            retention_days,
            crate::file_engine::protection::now_ms,
        )?;
        for target in &result.results {
            if target.status == "committed" {
                invalidate_changed_path(&app, &target.path);
            }
        }
        Ok(result)
    })
    .await
    .map_err(|e| crate::error::ZiEditError::Msg(e.to_string()))?
}

/// 枚举当前用户的最近变更操作（重启后无需记住操作编号）。
#[tauri::command]
pub async fn change_list(
    app: tauri::AppHandle,
) -> Result<Vec<OperationSummary>, crate::error::ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        let store =
            crate::file_engine::protection::ProtectionStore::new(&crate::paths::config_dir(&app)?);
        crate::file_engine::change_record::list_operations(
            &store,
            crate::file_engine::protection::now_ms(),
        )
    })
    .await
    .map_err(|e| crate::error::ZiEditError::Msg(e.to_string()))?
}

/// 查询某次操作的逐目标报告。
#[tauri::command]
pub async fn change_report(
    app: tauri::AppHandle,
    operation_id: String,
) -> Result<OperationReport, crate::error::ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        let store =
            crate::file_engine::protection::ProtectionStore::new(&crate::paths::config_dir(&app)?);
        crate::file_engine::change_record::report_operation(
            &store,
            &operation_id,
            crate::file_engine::protection::now_ms(),
        )
    })
    .await
    .map_err(|e| crate::error::ZiEditError::Msg(e.to_string()))?
}

/// 将指定目标回退至操作前保护副本（遇第三种内容拒绝覆盖并交用户比较；回退后同步失效后端缓存）。
#[tauri::command]
pub async fn change_revert(
    app: tauri::AppHandle,
    operation_id: String,
    target_id: String,
    allow_once: Option<bool>,
) -> Result<String, crate::error::ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        let (needs_consent, retention_days) = load_protection_policy(&app)?;
        if needs_consent && !allow_once.unwrap_or(false) {
            return Err(crate::file_engine::protection::error(
                "PROTECTION_CONSENT_REQUIRED",
            ));
        }
        let store =
            crate::file_engine::protection::ProtectionStore::new(&crate::paths::config_dir(&app)?);
        let reverted_path = crate::file_engine::change_record::report_operation(
            &store,
            &operation_id,
            crate::file_engine::protection::now_ms(),
        )
        .ok()
        .and_then(|report| {
            report
                .targets
                .into_iter()
                .find(|t| t.target_id == target_id)
                .map(|t| t.target)
        });
        let done = crate::file_engine::change_record::revert_target(
            &store,
            &operation_id,
            &target_id,
            retention_days,
            crate::file_engine::protection::now_ms,
        )?;
        if let Some(path) = reverted_path {
            invalidate_changed_path(&app, &path);
        }
        Ok(done.operation_id)
    })
    .await
    .map_err(|e| crate::error::ZiEditError::Msg(e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plain_options() -> FifOptions {
        FifOptions {
            case_sensitive: false,
            whole_word: false,
            regex: false,
        }
    }

    fn temp_root(name: &str) -> PathBuf {
        let root =
            std::env::temp_dir().join(format!("ZiEdit-search-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    /// 在 `root` 下写一个文件（建好父目录）
    fn put(root: &Path, relative: &str, content: &str) -> PathBuf {
        let path = root.join(relative);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, content).unwrap();
        path
    }

    fn names(result: &FifResult) -> Vec<String> {
        result
            .files
            .iter()
            .map(|f| f.path.replace('\\', "/"))
            .collect()
    }

    #[test]
    fn encoding_filter_limits_and_cancellation() {
        let root = std::env::temp_dir().join(format!("ZiEdit-search-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let utf16: Vec<_> = [0xff, 0xfe]
            .into_iter()
            .chain(
                "cat\r\nconcatenate\r\nCAT"
                    .encode_utf16()
                    .flat_map(u16::to_le_bytes),
            )
            .collect();
        std::fs::write(root.join("utf16.txt"), utf16).unwrap();
        std::fs::write(root.join("plain.log"), "cat\n".repeat(60)).unwrap();
        std::fs::write(root.join("binary.dll"), b"cat").unwrap();
        let cancel = AtomicBool::new(false);
        let options = || FifOptions {
            case_sensitive: false,
            whole_word: true,
            regex: true,
        };
        let result = search(
            &root,
            "cat",
            options(),
            "*.txt;*.log",
            100,
            true,
            &cancel,
            |_| {},
        )
        .unwrap();
        assert_eq!(result.files.len(), 2);
        assert!(result.limits.contains(&"hits-per-file:50".into()));
        let utf16 = result
            .files
            .iter()
            .find(|f| f.path.ends_with("utf16.txt"))
            .unwrap();
        assert_eq!(
            utf16.hits.iter().map(|h| h.line).collect::<Vec<_>>(),
            vec![1, 3]
        );
        let result = search(&root, "cat", options(), "*", 100, true, &cancel, |_| {}).unwrap();
        assert!(result.skipped.iter().any(|s| s.reason == "binary"));
        let result = search(&root, "cat", options(), "*", 100, true, &cancel, |_| {
            cancel.store(true, Ordering::Relaxed)
        })
        .unwrap();
        assert!(result.cancelled);
        assert!(result.scanned <= 1);
        std::fs::remove_dir_all(root).unwrap();
    }

    /// 逐文件按编码搜索（GBK）、跨 64KB 分块流式扫描、
    /// 文件名与相对路径双口径通配（`*` 前缀目录段 / `?` 单字符）。
    #[test]
    fn gbk_multichunk_and_relative_glob() {
        let root = std::env::temp_dir().join(format!("ZiEdit-search2-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("sub")).unwrap();
        // GBK 无 BOM 文件：命中依赖 detect→按 GBK 解码（非 UTF-8 直读必失真）
        let cn = "小猫在窗台上晒太阳，屋里屋外都很安静。\
                  这是一段足够长的中文文本，用来让编码探测器给出稳定的高置信度判断，\
                  避免启发式结果随样本长度波动。猫咪还在打盹。\n\
                  第二行没有目标词，只是普通叙述。\n";
        let (gbk, _, had_errors) = encoding_rs::GBK.encode(cn);
        assert!(!had_errors);
        std::fs::write(root.join("sub").join("gbk.txt"), gbk.as_ref()).unwrap();
        // >64KB（跨 ≥3 个 CHUNK）文件：唯一命中压在文件尾，锁分块流式扫描不静默截断
        let mut big = String::new();
        while big.len() < 200_000 {
            big.push_str("filler line without the needle\n");
        }
        big.push_str("the tail says cat now\n");
        std::fs::write(root.join("sub").join("big.log"), big).unwrap();
        std::fs::write(root.join("sub").join("ab.log"), "cat\n").unwrap();
        std::fs::write(root.join("skiproot.log"), "cat\n").unwrap();
        let cancel = AtomicBool::new(false);
        let options = |whole_word: bool| FifOptions {
            case_sensitive: false,
            whole_word,
            regex: false,
        };
        // 相对路径通配：sub/*.log 只扫子目录，根下 skiproot.log 不进结果
        let r = search(
            &root,
            "cat",
            options(true),
            "sub/*.log",
            100,
            true,
            &cancel,
            |_| {},
        )
        .unwrap();
        let names: Vec<String> = r
            .files
            .iter()
            .map(|f| {
                f.path
                    .replace('\\', "/")
                    .rsplit('/')
                    .next()
                    .unwrap()
                    .to_string()
            })
            .collect();
        assert!(names.contains(&"big.log".to_string()));
        assert!(names.contains(&"ab.log".to_string()));
        assert!(!names.contains(&"skiproot.log".to_string()));
        assert!(!names.contains(&"gbk.txt".to_string()));
        assert_eq!(r.scanned, 2);
        let big_hit = r
            .files
            .iter()
            .find(|f| f.path.ends_with("big.log"))
            .unwrap();
        assert_eq!(big_hit.hits.len(), 1);
        assert!(big_hit.hits[0].text.contains("cat now"));
        // 文件名通配 ?：a?.log 匹配 ab.log（两字符），不匹配 skiproot.log
        let r = search(
            &root,
            "cat",
            options(true),
            "a?.log",
            100,
            true,
            &cancel,
            |_| {},
        )
        .unwrap();
        assert_eq!(r.files.len(), 1);
        assert!(r.files[0].path.replace('\\', "/").ends_with("sub/ab.log"));
        // GBK 逐文件按编码搜索：中文词命中且行号/摘要在解码后的文本口径
        let r = search(
            &root,
            "猫咪",
            options(false),
            "*.txt",
            100,
            true,
            &cancel,
            |_| {},
        )
        .unwrap();
        assert_eq!(r.files.len(), 1);
        assert!(r.files[0].path.ends_with("gbk.txt"));
        assert_eq!(r.files[0].hits.len(), 1);
        assert_eq!(r.files[0].hits[0].line, 1);
        assert!(r.files[0].hits[0].text.contains("猫咪"));
        std::fs::remove_dir_all(root).unwrap();
    }

    /// find_in_files：搜索根为设备路径时在读盘前拒绝（唯一的文件路径参数 root）
    #[test]
    fn search_rejects_device_root() {
        let cancel = AtomicBool::new(false);
        let opts = FifOptions {
            case_sensitive: false,
            whole_word: false,
            regex: false,
        };
        // 设备命名空间前缀各平台一律拒绝
        assert_eq!(
            search(
                Path::new(r"\\.\PIPE\x"),
                "cat",
                opts.clone(),
                "*",
                100,
                true,
                &cancel,
                |_| {},
            )
            .unwrap_err(),
            "Device paths are not allowed"
        );
        // 裸设备名只在 Windows 上是设备（类 Unix 上 notes/nul 是普通文件名，找不到时照常报「不是目录」）：只在 Windows 上断言
        #[cfg(windows)]
        for root in ["NUL", "notes/nul"] {
            let err = search(
                Path::new(root),
                "cat",
                opts.clone(),
                "*",
                100,
                true,
                &cancel,
                |_| {},
            )
            .unwrap_err();
            assert_eq!(err, "Device paths are not allowed", "{root}");
        }
        let err = search(
            Path::new("ghost-dir"),
            "cat",
            opts,
            "*",
            100,
            true,
            &cancel,
            |_| {},
        )
        .unwrap_err();
        assert_eq!(
            err, "Search root is not a directory",
            "非设备路径的既有哨兵不变"
        );
    }

    /// 遵守 .gitignore：各层规则只管自己目录之下的路径，`!` 放行覆盖外层的忽略，被忽略的目录整棵不进搜索；
    /// 关掉开关后同一棵目录全量扫描。
    #[test]
    fn gitignore_rules_prune_the_search() {
        let root = temp_root("ignore");
        put(
            &root,
            ".gitignore",
            "vendor/\n*.min.js\n!important.min.js\n",
        );
        put(&root, "sub/.gitignore", "*.log\n!keep.log\n");
        put(&root, "src/a.txt", "needle here\n");
        put(&root, "vendor/big.txt", "needle ignored\n");
        put(&root, "sub/vendor/deep.txt", "needle ignored deeper\n");
        put(&root, "lib/x.min.js", "needle ignored\n");
        put(&root, "important.min.js", "needle kept\n");
        put(&root, "sub/keep.log", "needle kept\n");
        put(&root, "sub/other.log", "needle ignored\n");
        let cancel = AtomicBool::new(false);

        let respected = search(
            &root,
            "needle",
            plain_options(),
            "*",
            100,
            true,
            &cancel,
            |_| {},
        )
        .unwrap();
        let kept = names(&respected);
        assert_eq!(kept.len(), 3, "{kept:?}");
        for expected in ["src/a.txt", "important.min.js", "sub/keep.log"] {
            assert!(
                kept.iter().any(|p| p.ends_with(expected)),
                "{expected} 应在结果里：{kept:?}"
            );
        }
        // 被忽略的 4 个文件不占扫描额度；两个 .gitignore 文件自身照常参与扫描
        assert_eq!(respected.scanned, 5);
        let ignored: Vec<String> = respected
            .skipped
            .iter()
            .filter(|s| s.reason == "gitignore")
            .map(|s| s.path.replace('\\', "/"))
            .collect();
        // 目录只记目录自己一次（不逐个记里面的文件），条目按路径排序
        let base = root.display().to_string().replace('\\', "/");
        let expected_skips: Vec<String> = ["lib/x.min.js", "sub/other.log", "sub/vendor", "vendor"]
            .iter()
            .map(|p| format!("{base}/{p}"))
            .collect();
        assert_eq!(ignored, expected_skips);

        let full = search(
            &root,
            "needle",
            plain_options(),
            "*",
            100,
            false,
            &cancel,
            |_| {},
        )
        .unwrap();
        assert_eq!(full.files.len(), 7, "关掉开关后全量扫描");
        assert_eq!(full.scanned, 9);
        assert!(full.skipped.iter().all(|s| s.reason != "gitignore"));
        std::fs::remove_dir_all(root).unwrap();
    }

    /// 并行扫描的结果是确定的：命中文件按路径顺序排列，多次运行完全一致；上限文案如实反映生效的上限值，
    /// 命中文件超过上限时截断，候选文件达到扫描上限时如实上报。
    #[test]
    fn parallel_scan_is_deterministic_and_reports_effective_limits() {
        let root = temp_root("order");
        let mut all = Vec::new();
        for dir in 0..8 {
            for file in 0..30 {
                let relative = format!("d{dir}/f{file:03}.txt");
                put(&root, &relative, "hit\n");
                all.push(format!(
                    "{}/{}",
                    root.display().to_string().replace('\\', "/"),
                    relative
                ));
            }
        }
        all.sort();
        let cancel = AtomicBool::new(false);
        let mut previous: Option<(Vec<String>, usize)> = None;
        for _ in 0..5 {
            let result = search(
                &root,
                "hit",
                plain_options(),
                "*",
                100,
                true,
                &cancel,
                |_| {},
            )
            .unwrap();
            assert_eq!(result.scanned, 240);
            assert_eq!(result.files.len(), 100);
            assert_eq!(names(&result), all[..100].to_vec(), "按路径顺序截到上限");
            assert!(
                result.limits.contains(&"matching-files:100".into()),
                "{:?}",
                result.limits
            );
            let snapshot = (names(&result), result.skipped_count);
            if let Some(expected) = &previous {
                assert_eq!(&snapshot, expected, "多次运行结果一致");
            }
            previous = Some(snapshot);
        }
        // 上限取别的值：文案跟着变，截断位置也跟着变
        let result = search(&root, "hit", plain_options(), "*", 7, true, &cancel, |_| {}).unwrap();
        assert_eq!(names(&result), all[..7].to_vec());
        assert_eq!(result.limits, vec!["matching-files:7".to_string()]);
        // 候选文件达到扫描上限：只扫上限内的文件（路径顺序靠前的那一批），并如实上报
        let capped = search_with_limits(
            &root,
            "hit",
            plain_options(),
            "*",
            Limits {
                max_files: 100,
                scan_limit: 61,
            },
            true,
            &cancel,
            |_| {},
        )
        .unwrap();
        assert_eq!(capped.scanned, 61);
        assert!(
            capped.limits.contains(&"scanned-files:61".into()),
            "{:?}",
            capped.limits
        );
        assert_eq!(
            names(&capped),
            all[..61].to_vec(),
            "达到扫描上限时截到的是路径顺序靠前的文件"
        );
        // 候选数正好等于扫描上限：没有漏扫，不算截断
        let exact = search_with_limits(
            &root,
            "hit",
            plain_options(),
            "d3/*.txt",
            Limits {
                max_files: 100,
                scan_limit: 30,
            },
            true,
            &cancel,
            |_| {},
        )
        .unwrap();
        assert_eq!(exact.scanned, 30);
        assert_eq!(exact.files.len(), 30);
        assert!(exact.limits.is_empty(), "{:?}", exact.limits);
        std::fs::remove_dir_all(root).unwrap();
    }

    /// 含典型依赖目录的项目：遵守 .gitignore 时被忽略的文件完全不扫描。
    /// 这里只断言确定性的工作量口径；耗时对比见下方显式运行的基准测试
    /// （并行单测混跑时计时互相干扰，墙钟断言放在安静机器上单独跑）。
    #[test]
    fn gitignore_cuts_the_scan_work() {
        let root = temp_root("bench");
        put(&root, ".gitignore", "vendor/\n");
        for i in 0..1000 {
            put(
                &root,
                &format!("vendor/pkg{}/mod{i}.rs", i % 20),
                "fn ignored() {}\n",
            );
        }
        for i in 0..200 {
            put(
                &root,
                &format!("src/mod{i}.rs"),
                "fn source() {} // needlecat\n",
            );
        }
        let cancel = AtomicBool::new(false);
        let run = |respect: bool| {
            search(
                &root,
                "needlecat",
                plain_options(),
                "*.rs",
                500,
                respect,
                &cancel,
                |_| {},
            )
            .unwrap()
        };
        let full = run(false);
        let ignored = run(true);
        assert_eq!(full.files.len(), 200, "{:?}", full.limits);
        assert_eq!(ignored.files.len(), 200, "{:?}", ignored.limits);
        // 被忽略的 1000 个文件不占扫描额度
        assert_eq!(full.scanned, 1200);
        assert_eq!(ignored.scanned, 200);
        std::fs::remove_dir_all(root).unwrap();
    }

    /// 串行全扫基线：不剪枝、不开线程，逐文件走与搜索相同的探测与匹配逻辑
    fn serial_full_scan(root: &Path, needle: &str) -> usize {
        let mut files = Vec::new();
        let mut stack = vec![root.to_path_buf()];
        while let Some(dir) = stack.pop() {
            for entry in std::fs::read_dir(&dir).unwrap() {
                let entry = entry.unwrap();
                let ty = entry.file_type().unwrap();
                if ty.is_dir() {
                    stack.push(entry.path());
                } else if ty.is_file() && entry.file_name().to_string_lossy().ends_with(".rs") {
                    files.push(entry.path());
                }
            }
        }
        let hits = AtomicUsize::new(0);
        for path in &files {
            let kind = kind_detect::detect_cached(path).unwrap();
            if kind.binary || kind.route != kind_detect::ViewRoute::Text {
                continue;
            }
            let enc = encoding::detect_cached(path).unwrap();
            file_engine::visit_lines(path, &enc.name, SIZE_LIMIT, |_no, line| {
                if !file_engine::text_match::find_all_in(line, None, needle, false, false)
                    .is_empty()
                {
                    hits.fetch_add(1, Ordering::Relaxed);
                }
                true
            })
            .unwrap();
        }
        hits.load(Ordering::Relaxed)
    }

    /// 中位数：样本量取奇数，直接取排序后的中点
    fn median(times: &mut [Duration]) -> Duration {
        times.sort();
        times[times.len() / 2]
    }

    /// 验收口径：含典型依赖目录的项目，搜索耗时较串行全扫下降不少于 50%。
    /// 显式运行（`cargo test --lib search -- --ignored --nocapture`）：计时必须独占安静的机器，
    /// 与并行单测混跑会互相干扰，所以默认忽略。
    #[test]
    #[ignore = "计时基准需要安静机器：与并行单测同时运行会互相干扰，单独用 --ignored 运行"]
    fn gitignore_search_at_least_half_the_serial_full_scan_time() {
        let root = temp_root("bench-serial");
        put(&root, ".gitignore", "vendor/\n");
        for i in 0..1000 {
            put(
                &root,
                &format!("vendor/pkg{}/mod{i}.rs", i % 20),
                "fn ignored() {}\n",
            );
        }
        for i in 0..200 {
            put(
                &root,
                &format!("src/mod{i}.rs"),
                "fn source() {} // needlecat\n",
            );
        }
        let cancel = AtomicBool::new(false);
        let parallel = || {
            let started = Instant::now();
            let result = search(
                &root,
                "needlecat",
                plain_options(),
                "*.rs",
                500,
                true,
                &cancel,
                |_| {},
            )
            .unwrap();
            assert_eq!(result.scanned, 200);
            started.elapsed()
        };
        let serial = || {
            let started = Instant::now();
            let hits = serial_full_scan(&root, "needlecat");
            assert!(hits > 0, "串行基线必须真的找到命中");
            started.elapsed()
        };
        // 两个方向各先预热一轮（探测缓存对两者一视同仁），其后交替测量 6 轮
        serial();
        parallel();
        let mut serial_times = Vec::new();
        let mut parallel_times = Vec::new();
        for round in 0..6 {
            if round % 2 == 0 {
                serial_times.push(serial());
                parallel_times.push(parallel());
            } else {
                parallel_times.push(parallel());
                serial_times.push(serial());
            }
        }
        let median_serial = median(&mut serial_times);
        let median_parallel = median(&mut parallel_times);
        eprintln!(
            "搜索基准：串行全扫 {:?}，并行+遵守 .gitignore {:?}，降幅 {:.1}%",
            median_serial,
            median_parallel,
            100.0 * (1.0 - median_parallel.as_secs_f64() / median_serial.as_secs_f64())
        );
        assert!(
            median_parallel * 2 <= median_serial,
            "并行+遵守 .gitignore 应比串行全扫至少快一倍：串行 {median_serial:?}，并行 {median_parallel:?}"
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    /// 遍历过程中的测试挂钩：记录每次进入 `walk_dir` 的目录，供并发推进断言使用
    type VisitHook = dyn Fn(&Path) + Send + Sync;
    static VISIT_HOOK: Mutex<Option<std::sync::Arc<VisitHook>>> = Mutex::new(None);

    pub(crate) fn run_visit_hook(dir: &Path) {
        // 先取出再调用：挂钩在锁外执行，多线程同时进入 walk_dir 时互等才不会被这把锁卡死
        let hook = {
            let guard = VISIT_HOOK.lock().unwrap_or_else(|e| e.into_inner());
            guard.as_ref().map(std::sync::Arc::clone)
        };
        if let Some(hook) = hook {
            hook(dir);
        }
    }

    /// 测试结束（包括断言失败）时摘掉挂钩，不影响其他测试
    struct VisitHookGuard;
    impl VisitHookGuard {
        fn install(hook: std::sync::Arc<VisitHook>) -> Self {
            *VISIT_HOOK.lock().unwrap_or_else(|e| e.into_inner()) = Some(hook);
            Self
        }
    }
    impl Drop for VisitHookGuard {
        fn drop(&mut self) {
            *VISIT_HOOK.lock().unwrap_or_else(|e| e.into_inner()) = None;
        }
    }

    /// 两份目录任务并发推进：同一层的 a/ 与 b/ 在各自的线程里同时进入（通道互等，不靠墙钟计时）。
    /// 先扫完一份再起另一份的串行实现会在互等处超时失败。
    #[test]
    fn two_directory_tasks_progress_concurrently() {
        let root = temp_root("concurrent-walk");
        std::fs::create_dir_all(root.join("a")).unwrap();
        std::fs::create_dir_all(root.join("b")).unwrap();
        std::fs::write(root.join("a").join("a.txt"), "needle\n").unwrap();
        std::fs::write(root.join("b").join("b.txt"), "needle\n").unwrap();
        let (tx_a, rx_a) = std::sync::mpsc::channel::<()>();
        let (tx_b, rx_b) = std::sync::mpsc::channel::<()>();
        let (send_a, send_b) = (Mutex::new(tx_a), Mutex::new(tx_b));
        let (wait_a, wait_b) = (Mutex::new(rx_a), Mutex::new(rx_b));
        let _guard = VisitHookGuard::install(std::sync::Arc::new(Box::new(move |dir: &Path| {
            let name = dir.file_name().and_then(|n| n.to_str()).unwrap_or("");
            let (send, wait) = match name {
                "a" => (&send_a, &wait_b),
                "b" => (&send_b, &wait_a),
                _ => return,
            };
            send.lock().unwrap().send(()).ok();
            let waited = wait.lock().unwrap().recv_timeout(Duration::from_secs(10));
            assert!(
                waited.is_ok(),
                "另一份目录任务没有并发推进（{name} 先进入，互等超时）"
            );
        })));
        let cancel = AtomicBool::new(false);
        let result = search(
            &root,
            "needle",
            plain_options(),
            "*",
            100,
            true,
            &cancel,
            |_| {},
        )
        .unwrap();
        assert_eq!(
            result.files.len(),
            2,
            "两份目录任务都要扫完：{:?}",
            result.files
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    /// 单个大目录的候选在线封顶：目录项总数远超扫描上限时，只保留路径最小的一批，
    /// 扫描数与上限文案对调用方的口径不变。
    #[test]
    fn single_huge_directory_keeps_bounded_candidates() {
        let root = temp_root("bound-candidates");
        let mut all = Vec::new();
        for i in 0..600 {
            let name = format!("f{i:03}.txt");
            std::fs::write(root.join(&name), "needle\n").unwrap();
            all.push(format!(
                "{}/{}",
                root.display().to_string().replace('\\', "/"),
                name
            ));
        }
        all.sort();
        let cancel = AtomicBool::new(false);
        let result = search_with_limits(
            &root,
            "needle",
            plain_options(),
            "*",
            Limits {
                max_files: 100,
                scan_limit: 120,
            },
            true,
            &cancel,
            |_| {},
        )
        .unwrap();
        assert_eq!(result.files.len(), 100);
        assert_eq!(
            names(&result),
            all[..100].to_vec(),
            "截到的是路径最小的一批"
        );
        assert_eq!(result.scanned, 120, "扫描数按扫描上限的候选集计");
        assert!(result.limits.contains(&"scanned-files:120".into()));
        assert!(result.limits.contains(&"matching-files:100".into()));
        std::fs::remove_dir_all(root).unwrap();
    }

    /// 单个大目录的跳过明细在线封顶：一次遍历里跳过条目远超明细预算时，总数如实累计，
    /// 明细保留路径最小的预算条。
    #[test]
    fn single_huge_directory_keeps_bounded_skip_details() {
        let root = temp_root("bound-skips");
        std::fs::write(root.join(".gitignore"), "zz*.log\n").unwrap();
        let mut all = Vec::new();
        for i in 0..900 {
            let name = format!("zz{i:03}.log");
            std::fs::write(root.join(&name), "needle\n").unwrap();
            all.push(format!(
                "{}/{}",
                root.display().to_string().replace('\\', "/"),
                name
            ));
        }
        all.sort();
        let cancel = AtomicBool::new(false);
        let result = search(
            &root,
            "needle",
            plain_options(),
            "*",
            100,
            true,
            &cancel,
            |_| {},
        )
        .unwrap();
        assert_eq!(
            result.scanned, 1,
            "被忽略的 900 个文件不进扫描，只剩 .gitignore 自身"
        );
        assert_eq!(result.skipped_count, 900, "总数照常累计");
        assert_eq!(result.skipped.len(), 200, "明细封顶");
        let expected: Vec<String> = all.iter().take(200).cloned().collect();
        let got: Vec<String> = result
            .skipped
            .iter()
            .map(|s| s.path.replace('\\', "/"))
            .collect();
        assert_eq!(got, expected, "明细保留的是路径最小的条目");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn search_pages_handle_50_boundary_same_line_paging_limits_and_changed_sources() {
        use crate::file_engine::search_pages::{
            SearchFlags, SearchOrigin, SearchPageRegistry, SearchPageRequest, SearchScope,
            SearchSourceRef,
        };
        let root = std::env::temp_dir().join(format!(
            "ziedit-search-pages-{}-{}",
            std::process::id(),
            crate::file_engine::protection::new_id().unwrap()
        ));
        std::fs::create_dir_all(&root).unwrap();
        // 1) 同一行 120 处命中，按 50 条分页需三批续取且不重不漏
        let same_line = root.join("many.txt");
        let line = "hit ".repeat(120);
        std::fs::write(&same_line, &line).unwrap();
        let reg = SearchPageRegistry::default();
        let p1 = reg
            .open(SearchPageRequest {
                query_id: "q1".into(),
                generation: 1,
                scope: SearchScope::Directory,
                root: Some(root.to_string_lossy().into_owned()),
                sources: vec![],
                pattern: "hit".into(),
                flags: SearchFlags::default(),
                include: "*".into(),
                exclude: String::new(),
                respect_gitignore: true,
                page_size: Some(50),
                scan_limit: None,
                max_files: None,
            })
            .unwrap();
        assert_eq!(p1.hits.len(), 50);
        assert_eq!(p1.hits_matched, 50);
        assert_eq!(p1.files_matched, 1);
        assert_eq!(p1.lines_matched, 1);
        assert!(!p1.complete);
        let c1 = p1.cursor.clone().unwrap();

        // 变更旧代次取消不会影响当前代次
        assert!(!reg.cancel("q1", Some(99)).unwrap());
        let p2 = reg.next("q1", 1, c1.clone()).unwrap();
        assert_eq!(p2.hits.len(), 50);
        assert_eq!(p2.hits_matched, 100);
        assert_eq!(p2.lines_matched, 1);
        // 重复使用过期游标返回 expired=true
        let dup = reg.next("q1", 1, c1).unwrap();
        assert!(dup.expired);
        let p3 = reg.next("q1", 1, p2.cursor.unwrap()).unwrap();
        assert_eq!(p3.hits.len(), 20);
        assert_eq!(p3.hits_matched, 120);
        assert!(p3.complete);
        assert!(p3.cursor.is_none());
        let all_cols: Vec<u64> = p1
            .hits
            .iter()
            .chain(p2.hits.iter())
            .chain(p3.hits.iter())
            .map(|h| h.col)
            .collect();
        assert_eq!(all_cols.len(), 120);
        assert_eq!(all_cols[0], 1);
        assert_eq!(all_cols[119], 1 + 119 * 4);

        // 2) 扫描上限与命中文件上限显式报 limits
        for i in 0..4 {
            std::fs::write(root.join(format!("f{i}.txt")), "hit\n").unwrap();
        }
        let limited = reg
            .open(SearchPageRequest {
                query_id: "q-lim".into(),
                generation: 1,
                scope: SearchScope::Directory,
                root: Some(root.to_string_lossy().into_owned()),
                sources: vec![],
                pattern: "hit".into(),
                flags: SearchFlags::default(),
                include: "f*.txt".into(),
                exclude: String::new(),
                respect_gitignore: true,
                page_size: Some(50),
                scan_limit: Some(2),
                max_files: Some(1),
            })
            .unwrap();
        assert!(!limited.complete);
        assert!(limited.limits.iter().any(|l| l == "scanned-files:2"));
        assert!(limited.limits.iter().any(|l| l == "matching-files:1"));

        // 3) 变更来源检测（磁盘来源 len/mtime 与快照不一致时跳过并报 source-changed）
        let changed = reg
            .open(SearchPageRequest {
                query_id: "q-chg".into(),
                generation: 1,
                scope: SearchScope::OpenTabs,
                root: None,
                sources: vec![SearchSourceRef {
                    path: same_line.to_string_lossy().into_owned(),
                    origin: SearchOrigin::Disk,
                    content: None,
                    expected_len: Some(1),
                    expected_modified_ms: Some(1),
                }],
                pattern: "hit".into(),
                flags: SearchFlags::default(),
                include: "*".into(),
                exclude: String::new(),
                respect_gitignore: true,
                page_size: Some(50),
                scan_limit: None,
                max_files: None,
            })
            .unwrap();
        assert!(changed.hits.is_empty());
        assert!(changed.skipped.iter().any(|s| s.reason == "source-changed"));

        // 4) 内存来源（未保存编辑）标记 origin=memory
        let mem = reg
            .open(SearchPageRequest {
                query_id: "q-mem".into(),
                generation: 1,
                scope: SearchScope::Current,
                root: None,
                sources: vec![SearchSourceRef {
                    path: "draft://1".into(),
                    origin: SearchOrigin::Memory,
                    content: Some("alpha hit beta".into()),
                    expected_len: None,
                    expected_modified_ms: None,
                }],
                pattern: "hit".into(),
                flags: SearchFlags::default(),
                include: "*".into(),
                exclude: String::new(),
                respect_gitignore: true,
                page_size: Some(50),
                scan_limit: None,
                max_files: None,
            })
            .unwrap();
        assert_eq!(mem.hits.len(), 1);
        assert_eq!(mem.hits[0].origin, SearchOrigin::Memory);
        assert_eq!(mem.hits[0].col, 7);

        // 5) 取消释放游标
        let p_cancel = reg
            .open(SearchPageRequest {
                query_id: "q-can".into(),
                generation: 2,
                scope: SearchScope::Directory,
                root: Some(root.to_string_lossy().into_owned()),
                sources: vec![],
                pattern: "hit".into(),
                flags: SearchFlags::default(),
                include: "many.txt".into(),
                exclude: String::new(),
                respect_gitignore: true,
                page_size: Some(50),
                scan_limit: None,
                max_files: None,
            })
            .unwrap();
        assert!(reg.cancel("q-can", Some(2)).unwrap());
        let after_cancel = reg.next("q-can", 2, p_cancel.cursor.unwrap()).unwrap();
        assert!(after_cancel.expired);

        std::fs::remove_dir_all(root).unwrap();
    }
}
