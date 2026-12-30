//! text —— 文本视图服务：打开/行区间/跳转/查找
//! 行索引后台构建（不阻塞首屏，事件通知完成）；行读取走 file_engine 分块接口。

use crate::encoding::{self, EncodingInfo};
use crate::error::ZiEditError;
use crate::file_engine::{
    CHUNK, ChunkCache, CodeUnit, LineIndex, build_index_cached, build_index_encoded, jump_to_line,
};
// 行内匹配口径在引擎层（file_engine::text_match）：与全项目查找、CSV 全记录查找共用同一判决。
use crate::file_engine::text_match::find_all_in;
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;
use tauri::{AppHandle, Emitter, Manager};

/// 同步建索引的文件大小上限（超过则等后台线程）
const SYNC_INDEX_LIMIT: u64 = 8 * 1024 * 1024;
/// find 每批扫描行数
const FIND_BATCH_LINES: u64 = 200;
const REGISTRY_CAP: usize = 32;
static NEXT_GENERATION: AtomicU64 = AtomicU64::new(1);

/// 打开的文本文件。cache 走 `Arc<Mutex<ChunkCache>>`、index 走 `Arc<LineIndex>`：
/// registry 锁只做 map 查询拿 Arc 快照，读取/解码/切行/collect 在锁外进行
/// （Arc 快照模式，竞态安全：并发 text_refresh 换缓存时旧快照持有者读旧内容，不撕裂）。
pub struct TextFile {
    pub cache: Arc<Mutex<ChunkCache>>,
    pub index: Option<Arc<LineIndex>>,
    pub encoding: EncodingInfo,
    /// 打开时的磁盘 mtime（毫秒）：text_refresh 等长改写检测用（M11）
    pub mtime: u64,
    /// 在跑的索引重建所属代（None = 无在跑）：每文件同一时刻只跑一份全量扫描，
    /// 期间再次刷新时由收尾的一方按新代重启（跟随写入不再按追加节奏叠加扫描线程）
    index_build: Option<u64>,
    generation: u64,
    last_used: Instant,
}

#[derive(Default)]
pub struct TextRegistry(pub Mutex<HashMap<String, TextFile>>);

/// 锁外读取快照（text_read_all 复用 registry 块缓存用）。
/// 版本护栏在取快照前由 validate_registry_entry 把关（len/mtime 对账磁盘，
/// 失配即移除条目并重开），快照本身只携带读取所需的缓存与编码信息。
pub(crate) struct TextSnapshot {
    pub cache: Arc<Mutex<ChunkCache>>,
    pub len: u64,
    pub encoding_name: String,
}

/// registry 锁内取 Arc 快照（不持锁返回）
pub(crate) fn snapshot(registry: &TextRegistry, path: &str) -> Result<TextSnapshot, ZiEditError> {
    let reg = registry
        .0
        .lock()
        .map_err(|e| ZiEditError::Msg(e.to_string()))?;
    let tf = reg
        .get(path)
        .ok_or_else(|| ZiEditError::Msg("File is not open".into()))?;
    let len = tf
        .cache
        .lock()
        .map_err(|e| ZiEditError::Msg(e.to_string()))?
        .len();
    Ok(TextSnapshot {
        cache: tf.cache.clone(),
        len,
        encoding_name: tf.encoding.name.clone(),
    })
}

/// 失效条目（text_save 成功落盘后调用——后端块缓存/行索引若不失效，
/// 切走再切回可能装载旧块、后续保存可能覆盖新内容；探测缓存键含 len/mtime 自动失效）。
/// 下次 ensure_open 按 len/mtime 基线重新打开。
pub(crate) fn invalidate(registry: &TextRegistry, path: &str) -> Result<(), ZiEditError> {
    registry
        .0
        .lock()
        .map_err(|e| ZiEditError::Msg(e.to_string()))?
        .remove(path);
    Ok(())
}

/// 缓存版本校验：条目 (len, mtime) 与磁盘当前版本一致返回 true；
/// 失配（保存/外部改写）→ 移除条目并返回 false（调用方随后 ensure_open 重开）。
pub(crate) fn validate_registry_entry(
    registry: &TextRegistry,
    path: &str,
) -> Result<bool, ZiEditError> {
    let entry = {
        let reg = registry
            .0
            .lock()
            .map_err(|e| ZiEditError::Msg(e.to_string()))?;
        reg.get(path)
            .map(|tf| (tf.cache.lock().map(|c| c.len()).unwrap_or(0), tf.mtime))
    };
    let Some((cache_len, entry_mtime)) = entry else {
        return Ok(false);
    };
    let p = PathBuf::from(path);
    let meta = match std::fs::metadata(&p) {
        Ok(m) => m,
        Err(_) => {
            invalidate(registry, path)?;
            return Ok(false);
        }
    };
    let disk_mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    if cache_len == meta.len() && entry_mtime == disk_mtime {
        Ok(true)
    } else {
        invalidate(registry, path)?;
        Ok(false)
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextOpenResult {
    pub path: String,
    pub len: u64,
    pub encoding: EncodingInfo,
    /// 换行类型（多数派主类型）：crlf / lf / cr / none
    pub newline: String,
    /// 是否混合行尾（次类占比 ≥2%：保存按主类型统一，前端提示）
    pub mixed: bool,
    /// 打开瞬间已知的总行数（0 = 索引后台构建中，等事件）
    pub total_lines: u64,
    pub index_ready: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextLine {
    pub no: u64,
    pub text: String,
}

/// 超长单行的有界分段结果。offset/next_offset 均为该逻辑行内的原始字节偏移，
/// 前端可以按段翻页而不把整行复制进 WebView。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextLineSegment {
    pub no: u64,
    pub offset: u64,
    pub next_offset: Option<u64>,
    pub total_bytes: u64,
    pub text: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FindHit {
    pub line: u64,
    pub col: u64, // 1 起的字符列
}

/// 打开核心（无 registry/app 依赖，供 ensure_open 与单测组合）：
/// stat 一次供 mtime 基线与探测缓存键；探测走 (path,len,mtime) 缓存，
/// 未命中时一次头 64KB 读喂编码探测并预热块 0（随后 detect_newline 命中零额外 I/O）。
pub(crate) fn open_text_file(
    p: &Path,
    preferred: Option<&str>,
) -> Result<(ChunkCache, EncodingInfo, u64), ZiEditError> {
    let meta = std::fs::metadata(p).map_err(|e| ZiEditError::ctx("Open failed", e))?;
    // 只接受普通文件（符号链接按跟随后的目标判定）：FIFO / 设备 / 套接字打开会阻塞或读不到内容，读盘前拒绝
    if !meta.is_file() {
        return Err(ZiEditError::ctx(
            "Open failed",
            std::io::Error::other("not a regular file"),
        ));
    }
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let mut cache = ChunkCache::open(p).map_err(|e| ZiEditError::ctx("Open failed", e))?;
    let encoding = match preferred {
        Some(name) => EncodingInfo {
            name: name.into(),
            source: encoding::EncodingSource::Manual,
            verified: false,
        },
        None => {
            let (info, head) = encoding::detect_cached_keep_head(p)
                .map_err(|e| ZiEditError::ctx("Encoding detection failed", e))?;
            if let Some(head) = head {
                cache.warm_block(0, head);
            }
            info
        }
    };
    Ok((cache, encoding, mtime))
}

/// 登记入口的手动编码名归一：UTF-32（无 encoding_rs 身份）按大小写不敏感归一为规范名放行，
/// 其余交给 encoding_rs 校验。放行的依据：探测（BOM）与解码（encoding::decode → decode_utf32）
/// 均支持 UTF-32，仅此前的 for_label 预检把整读挡在打开之前）；写回由 `encoding::encode`
/// 按标量值以 4 字节码元落盘，BOM 随原文件保留。
fn normalize_preferred_encoding(name: &str) -> Result<&'static str, ZiEditError> {
    if let Some(le) = encoding::utf32_byte_order(name) {
        return Ok(if le {
            encoding::UTF32LE
        } else {
            encoding::UTF32BE
        });
    }
    encoding_rs::Encoding::for_label(name.as_bytes())
        .map(|enc| enc.name())
        .ok_or_else(|| ZiEditError::Encode(crate::error::EncodeError::Unknown(name.into())))
}

pub(crate) fn ensure_open(
    registry: &TextRegistry,
    app: &AppHandle,
    path: &str,
    preferred: Option<&str>,
) -> Result<(), ZiEditError> {
    crate::paths::reject_device_path(path)?;
    let preferred = preferred.map(normalize_preferred_encoding).transpose()?;
    // 后台标签可能已被外部改写；命中前按长度/mtime 对账，失配后沿用重开路径。
    validate_registry_entry(registry, path)?;
    // 快路径：命中且编码一致仅刷新 last_used；锁内只做 map 查询/移除，不做 IO。
    {
        let mut reg = registry
            .0
            .lock()
            .map_err(|e| ZiEditError::Msg(e.to_string()))?;
        if let Some(tf) = reg.get_mut(path) {
            if preferred.is_none_or(|name| name == tf.encoding.name) {
                tf.last_used = Instant::now();
                return Ok(());
            }
            // 编码决定行界码元宽度；不能沿用另一编码建立的字节偏移。
            reg.remove(path);
        }
    }
    // 重活移锁外：open_text_file（stat+探测+头块读）与 build_index_cached（全量扫描建行索引）
    // 只操作本地 cache，不触碰 registry；持锁做这些 IO 会把不同标签的打开/刷新串行化。
    let p = PathBuf::from(path);
    // text_open 与直接 text_read_all 都经过这里，首次登记后复用同一份块缓存。
    let preloaded = app
        .try_state::<crate::cli_preload::CliPreloadCache>()
        .and_then(|slot| slot.take(&p, preferred));
    let (mut cache, encoding, mtime) = match preloaded {
        Some(opened) => opened,
        None => open_text_file(&p, preferred)?,
    };
    let len = cache.len();
    let index_encoding = encoding.name.clone();
    let generation = NEXT_GENERATION.fetch_add(1, Ordering::Relaxed);
    // 索引经块缓存顺序扫描（减少读盘）：同一遍磁盘读取同时建行索引并填充块缓存，
    // 随后的 text_read_all / 滚动窗口全部内存命中——不再对文件主体二读磁盘。
    let sync_index = if len <= SYNC_INDEX_LIMIT {
        Some(build_index_cached(&mut cache, &index_encoding)?)
    } else {
        None
    };
    // 回锁复核：并发 ensure_open 可能已就同一或更新版本建好条目——复用之、丢弃本地重复
    // 构建，不覆盖在途索引/缓存（mtime 双检；后台线程另有 generation 双检）。
    let mut reg = registry
        .0
        .lock()
        .map_err(|e| ZiEditError::Msg(e.to_string()))?;
    if let Some(tf) = reg.get_mut(path) {
        if tf.encoding.name == index_encoding && tf.mtime >= mtime {
            tf.last_used = Instant::now();
            return Ok(());
        }
        reg.remove(path);
    }
    if reg.len() >= REGISTRY_CAP
        && let Some(victim) = reg
            .iter()
            .min_by_key(|(_, tf)| tf.last_used)
            .map(|(key, _)| key.clone())
    {
        reg.remove(&victim);
    }
    let (index_ready, total) = if let Some(idx) = sync_index {
        let t = idx.total_lines;
        reg.insert(
            path.to_string(),
            TextFile {
                cache: Arc::new(Mutex::new(cache)),
                index: Some(Arc::new(idx)),
                encoding,
                mtime,
                index_build: None,
                generation,
                last_used: Instant::now(),
            },
        );
        (true, t)
    } else {
        reg.insert(
            path.to_string(),
            TextFile {
                cache: Arc::new(Mutex::new(cache)),
                index: None,
                encoding,
                mtime,
                index_build: Some(generation),
                generation,
                last_used: Instant::now(),
            },
        );
        drop(reg);
        // 后台构建索引，完成后发事件
        let key = path.to_string();
        let pp = p.clone();
        let app2 = app.clone();
        std::thread::spawn(move || {
            spawn_index_build_worker(app2, key, pp, index_encoding, generation);
        });
        (false, 0)
    };
    let _ = index_ready;
    let _ = total;
    Ok(())
}

#[tauri::command]
pub async fn text_open(
    app: AppHandle,
    path: String,
    encoding_name: Option<String>,
) -> Result<TextOpenResult, ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        let registry = app.state::<TextRegistry>();
        ensure_open(&registry, &app, &path, encoding_name.as_deref())?;
        // 短锁克隆 Arc 句柄后立即释放全局 TextRegistry 锁，绝不持全局锁做读块或换行探测
        let (cache, encoding, total_lines, index_ready) = {
            let mut reg = registry
                .0
                .lock()
                .map_err(|e| ZiEditError::Msg(e.to_string()))?;
            let tf = reg
                .get_mut(&path)
                .ok_or_else(|| ZiEditError::Msg("Internal state missing".into()))?;
            tf.last_used = Instant::now();
            (
                Arc::clone(&tf.cache),
                tf.encoding.clone(),
                tf.index.as_ref().map(|i| i.total_lines).unwrap_or(0),
                tf.index.is_some(),
            )
        };
        let len = cache
            .lock()
            .map_err(|e| ZiEditError::Msg(e.to_string()))?
            .len();
        let (newline, mixed) = detect_newline_from_cache(&cache, &encoding.name);
        Ok(TextOpenResult {
            path,
            len,
            encoding,
            newline,
            mixed,
            total_lines,
            index_ready,
        })
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 磁盘 mtime（毫秒）
fn disk_mtime(p: &std::path::Path) -> u64 {
    std::fs::metadata(p)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 首块行尾统计：返回 (主类型, 是否混合)。
/// 修复：块尾 `\r` 与下一块首字节联合判定（不再把 `\r\n` 误报成 cr）；
/// 混合判定：至少两类行尾且次类 ≥ 总数的 2%（可感知才报 mixed）。
/// 块读取走 ChunkCache（ensure_open 已用编码探测的头部采样预热块 0，通常零额外 I/O）。
fn detect_newline_from_cache(
    cache_arc: &Arc<Mutex<ChunkCache>>,
    encoding_name: &str,
) -> (String, bool) {
    let mut cache = match cache_arc.lock() {
        Ok(c) => c,
        Err(_) => return ("none".into(), false),
    };
    let raw = match cache.read_chunk(0) {
        Ok(c) => c,
        Err(_) => return ("none".into(), false),
    };
    if raw.is_empty() {
        return ("none".into(), false);
    }
    let (decoded, _) = encoding::decode(&raw, encoding_name);
    let chunk = decoded.as_bytes();
    let mut crlf = 0u64;
    let mut lf = 0u64;
    let mut cr = 0u64;
    let mut i = 0usize;
    while i < chunk.len() {
        match chunk[i] {
            b'\n' => {
                lf += 1;
                i += 1;
            }
            b'\r' => {
                if i + 1 < chunk.len() {
                    if chunk[i + 1] == b'\n' {
                        crlf += 1;
                    } else {
                        cr += 1;
                    }
                    i += if chunk[i + 1] == b'\n' { 2 } else { 1 };
                } else {
                    // 块尾 \r：读下一块首字节判定（文件尾则视为 lone \r）
                    let next_first = cache
                        .read_chunk(1)
                        .ok()
                        .and_then(|c| encoding::decode(&c, encoding_name).0.bytes().next());
                    if next_first == Some(b'\n') {
                        crlf += 1;
                    } else {
                        cr += 1;
                    }
                    i += 1;
                }
            }
            _ => i += 1,
        }
    }
    let total = crlf + lf + cr;
    if total == 0 {
        return ("none".into(), false);
    }
    // 与 max_by_key 一致，计数相同时取靠后的种类。
    let (major, major_n) =
        [("lf", lf), ("cr", cr)]
            .into_iter()
            .fold(
                ("crlf", crlf),
                |best, next| {
                    if next.1 >= best.1 { next } else { best }
                },
            );
    let second = total - major_n;
    let mixed = second > 0 && second * 50 >= total;
    (major.into(), mixed)
}

#[cfg(test)]
fn detect_newline(tf: &mut TextFile) -> (String, bool) {
    detect_newline_from_cache(&tf.cache, &tf.encoding.name)
}

/// 逻辑行切分：`\n` 或 lone `\r` 均为行界（`\r\n` 只切一次）；行内容不含行尾。
/// 与 file_engine 的 build_index/count_eols 同语义（CR 文件可读）。
fn split_lines(text: &str) -> Vec<&str> {
    let bytes = text.as_bytes();
    let mut out = Vec::new();
    let mut start = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        match bytes[i] {
            b'\n' => {
                out.push(&text[start..i]);
                i += 1;
                start = i;
            }
            b'\r' => {
                let eol = if bytes.get(i + 1) == Some(&b'\n') {
                    2
                } else {
                    1
                };
                out.push(&text[start..i]);
                i += eol;
                start = i;
            }
            _ => i += 1,
        }
    }
    if start < bytes.len() {
        out.push(&text[start..]);
    }
    out
}

/// 读取行区间 [from, to]（1 起含两端），按给定编码名解码。
/// 索引未就绪时返回 Err("INDEXING")。
/// 锁收窄：registry 锁只做 map 查询拿 Arc 快照，读取/解码/切行/collect 全在锁外。
#[tauri::command]
pub async fn text_lines(
    app: AppHandle,
    path: String,
    from: u64,
    to: u64,
    encoding_name: Option<String>,
) -> Result<Vec<TextLine>, ZiEditError> {
    if from == 0 || to < from {
        return Err(ZiEditError::Msg(
            "Line numbers start at 1 and to >= from".into(),
        ));
    }
    // 服务端窗口钳制：单次 ≤5000 行，防大相等块整读触碰性能红线
    let to = to.min(from.saturating_add(4999));
    tauri::async_runtime::spawn_blocking(move || {
        let registry = app.state::<TextRegistry>();
        ensure_open(&registry, &app, &path, encoding_name.as_deref())?;
        // registry 锁内只取快照（cache 与 index 的 Arc + 编码名）
        let (cache, index, enc_name) = {
            let mut reg = registry
                .0
                .lock()
                .map_err(|e| ZiEditError::Msg(e.to_string()))?;
            let tf = reg
                .get_mut(&path)
                .ok_or_else(|| ZiEditError::Msg("File is not open".into()))?;
            tf.last_used = Instant::now();
            (
                tf.cache.clone(),
                tf.index.clone(),
                encoding_name.unwrap_or_else(|| tf.encoding.name.clone()),
            )
        };
        let empty = cache
            .lock()
            .map_err(|e| ZiEditError::Msg(e.to_string()))?
            .is_empty();
        if empty {
            return Ok(vec![TextLine {
                no: 1,
                text: String::new(),
            }]);
        }
        let index = index.ok_or(ZiEditError::Indexing)?;
        let total = index.total_lines;
        if from > total {
            return Ok(Vec::new());
        }
        let want = (to - from + 1).min(total.saturating_sub(from - 1)).max(1);
        // 锁外：跳转 + 窗口读取 + 解码 + 切行 + collect（仅持 per-file cache 锁）
        let (raw, want) = {
            let mut cache = cache.lock().map_err(|e| ZiEditError::Msg(e.to_string()))?;
            let offset = jump_to_line(&mut cache, &index, from - 1)
                .ok_or_else(|| ZiEditError::Msg("Locate failed".into()))?;
            read_window(&mut cache, offset, want, index.unit)?
        };
        let (text, _replaced) = encoding::decode(&raw, &enc_name);
        let lines: Vec<TextLine> = split_lines(&text)
            .into_iter()
            .take(want as usize)
            .enumerate()
            .map(|(i, l)| TextLine {
                no: from + i as u64,
                text: l.to_string(),
            })
            .collect();
        Ok(lines)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

const LINE_SEGMENT_BYTES: u64 = 256 * 1024;

fn unit_at(cache: &mut ChunkCache, pos: u64, unit: CodeUnit) -> std::io::Result<Option<u32>> {
    if pos >= cache.len() {
        return Ok(None);
    }
    let chunk = cache.read_chunk(pos / CHUNK as u64)?;
    let at = (pos % CHUNK as u64) as usize;
    if at + unit.width() as usize > chunk.len() {
        return Ok(None);
    }
    Ok(Some(unit.read(&chunk, at)))
}

/// 返回一行内容的原始字节边界（不含 CR/LF），扫描只保留一个分块。
fn line_content_end(cache: &mut ChunkCache, start: u64, unit: CodeUnit) -> std::io::Result<u64> {
    let width = unit.width();
    let mut pos = start;
    while pos < cache.len() {
        let idx = pos / CHUNK as u64;
        let base = idx * CHUNK as u64;
        let chunk = cache.read_chunk(idx)?;
        let begin = (pos - base) as usize;
        let end = chunk.len().saturating_sub(width as usize - 1);
        for at in (begin..end).step_by(width as usize) {
            let value = unit.read(&chunk, at);
            if value == 10 || value == 13 {
                let content_end = base + at as u64;
                return Ok(content_end);
            }
        }
        pos = base + chunk.len() as u64;
    }
    Ok(cache.len())
}

fn aligned_segment_start(
    cache: &mut ChunkCache,
    line_start: u64,
    offset: u64,
    total: u64,
    encoding_name: &str,
    unit: CodeUnit,
) -> Result<u64, ZiEditError> {
    let mut at = line_start.saturating_add(offset.min(total));
    let width = unit.width();
    if width > 1 {
        at = line_start + (at.saturating_sub(line_start) / width) * width;
    } else if encoding_name.eq_ignore_ascii_case("UTF-8") {
        // 上一段从多字节字符中间结束时，向前退到字符首字节，避免下一段首字符变成 U+FFFD。
        while at > line_start && at > 0 {
            let b = unit_at(cache, at, CodeUnit::Byte)?.unwrap_or(0) as u8;
            if b & 0xc0 != 0x80 {
                break;
            }
            at -= 1;
        }
    }
    Ok(at)
}

/// 窗口末尾可能切断多字节字符：只裁到最后一个完整字符（≤3 字节）。窗口内部含非法字节时保留
/// 原样（解码显示 U+FFFD，与 text_lines 同口径）——整段丢弃会让分段不前进，长行分页卡死。
fn trim_partial_utf8(raw: &mut Vec<u8>) {
    if let Err(e) = std::str::from_utf8(raw)
        && e.error_len().is_none()
    {
        raw.truncate(e.valid_up_to());
    }
}

fn read_raw_range(cache: &mut ChunkCache, from: u64, len: u64) -> Result<Vec<u8>, ZiEditError> {
    let mut out = Vec::with_capacity(len as usize);
    let mut at = from;
    let end = from.saturating_add(len).min(cache.len());
    while at < end {
        let idx = at / CHUNK as u64;
        let chunk = cache.read_chunk(idx)?;
        let begin = (at % CHUNK as u64) as usize;
        let take = (end - at).min((chunk.len() - begin) as u64) as usize;
        out.extend_from_slice(&chunk[begin..begin + take]);
        at += take as u64;
    }
    Ok(out)
}

/// 读取超长单行的一个有界片段。普通行仍由 text_lines 承载，只有超过 4MiB 行窗时由前端调用。
#[tauri::command]
pub async fn text_line_segment(
    app: AppHandle,
    path: String,
    line: u64,
    offset: u64,
    max_bytes: Option<u64>,
    encoding_name: Option<String>,
) -> Result<TextLineSegment, ZiEditError> {
    if line == 0 {
        return Err(ZiEditError::Msg("Line numbers start at 1".into()));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let registry = app.state::<TextRegistry>();
        ensure_open(&registry, &app, &path, encoding_name.as_deref())?;
        // registry 锁内只取快照（锁收窄，同 text_lines）
        let (cache, index, enc_name) = {
            let mut reg = registry
                .0
                .lock()
                .map_err(|e| ZiEditError::Msg(e.to_string()))?;
            let tf = reg
                .get_mut(&path)
                .ok_or_else(|| ZiEditError::Msg("File is not open".into()))?;
            (tf.cache.clone(), tf.index.clone(), tf.encoding.name.clone())
        };
        let index = index.ok_or(ZiEditError::Indexing)?;
        if line > index.total_lines {
            return Err(ZiEditError::Msg("Line is out of range".into()));
        }
        // 锁外：跳转 + 行边界扫描 + 分段读取（仅持 per-file cache 锁）
        let mut cache = cache.lock().map_err(|e| ZiEditError::Msg(e.to_string()))?;
        let line_start = jump_to_line(&mut cache, &index, line - 1)
            .ok_or_else(|| ZiEditError::Msg("Locate failed".into()))?;
        let content_end = line_content_end(&mut cache, line_start, index.unit)?;
        let total = content_end.saturating_sub(line_start);
        let wanted = max_bytes
            .unwrap_or(LINE_SEGMENT_BYTES)
            .clamp(1024, LINE_SEGMENT_BYTES);
        let actual_start =
            aligned_segment_start(&mut cache, line_start, offset, total, &enc_name, index.unit)?;
        let mut raw = read_raw_range(
            &mut cache,
            actual_start,
            wanted.min(content_end.saturating_sub(actual_start)),
        )?;
        if enc_name.eq_ignore_ascii_case("UTF-8") {
            trim_partial_utf8(&mut raw);
        }
        let consumed = raw.len() as u64;
        let (text, _) = encoding::decode(&raw, &enc_name);
        let next = actual_start
            .saturating_add(consumed)
            .checked_sub(line_start)
            .filter(|v| *v < total);
        Ok(TextLineSegment {
            no: line,
            offset: actual_start - line_start,
            next_offset: next,
            total_bytes: total,
            text,
        })
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 大行窗口自动缩小，但单行超预算显式报错，绝不静默截断内容。
fn read_window(
    cache: &mut ChunkCache,
    offset: u64,
    mut want: u64,
    unit: CodeUnit,
) -> Result<(Vec<u8>, u64), ZiEditError> {
    loop {
        match cache.read_lines_encoded(offset, want, unit) {
            Ok(raw) => return Ok((raw, want)),
            Err(e) if want > 1 && e.to_string().contains("LINE_WINDOW_TOO_LARGE") => {
                want = (want / 2).max(1)
            }
            Err(e) => return Err(ZiEditError::Io(e)),
        }
    }
}

#[tauri::command]
pub async fn text_close(
    registry: tauri::State<'_, TextRegistry>,
    path: String,
) -> Result<(), ZiEditError> {
    registry
        .0
        .lock()
        .map_err(|e| ZiEditError::Msg(e.to_string()))?
        .remove(&path);
    Ok(())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FindOptions {
    pub case_sensitive: bool,
    pub whole_word: bool,
    pub regex: bool,
}

/// 查找结果（统一查找栏）：命中 + 计数（want_count=true 时统计）
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FindResult {
    pub hit: Option<FindHit>,
    /// 全文命中总数（未请求计数为 None）
    pub total: Option<u64>,
    /// 命中之前的匹配数（"第 N 处" = before + 1；未计数为 None）
    pub before: Option<u64>,
}

/// 查找正则小缓存（最近 8 条）：text_find 每次调用重编译正则 → 复用编译产物
type RegexCacheEntry = (String, Arc<regex::Regex>);

fn cached_regex(pat: &str) -> Result<Arc<regex::Regex>, String> {
    const CAP: usize = 8;
    fn cache() -> &'static Mutex<Vec<RegexCacheEntry>> {
        static CACHE: OnceLock<Mutex<Vec<RegexCacheEntry>>> = OnceLock::new();
        CACHE.get_or_init(|| Mutex::new(Vec::new()))
    }
    if let Ok(mut c) = cache().lock()
        && let Some(pos) = c.iter().position(|(p, _)| p == pat)
    {
        let entry = c.remove(pos);
        let re = Arc::clone(&entry.1);
        c.push(entry); // 移到尾部 = 最近使用
        return Ok(re);
    }
    let re = Arc::new(
        regex::RegexBuilder::new(pat)
            .size_limit(1 << 20)
            .dfa_size_limit(1 << 20)
            .build()
            .map_err(|e| e.to_string())?,
    );
    if let Ok(mut c) = cache().lock() {
        if c.len() >= CAP {
            c.remove(0); // 淘汰最旧
        }
        c.push((pat.into(), re.clone()));
    }
    Ok(re)
}

/// 统一查找：从 from_line 起找下一个匹配；backward=true 找 from_line 之前的
/// 最后一个匹配（环绕语义由前端二次调用实现）；want_count=true 时统计全文命中与序数。
/// 锁粒度 per-batch：大文件查找不再长时间阻塞其他文件的读取。
#[tauri::command]
// 保留既有 IPC 参数名，避免仅为 lint 改变调用契约。
#[allow(clippy::too_many_arguments)]
pub async fn text_find(
    app: AppHandle,
    path: String,
    needle: String,
    opts: FindOptions,
    from_line: u64,
    want_count: Option<bool>,
    backward: Option<bool>,
    from_col: Option<u64>,
) -> Result<FindResult, ZiEditError> {
    if needle.is_empty() {
        return Ok(FindResult {
            hit: None,
            total: Some(0),
            before: None,
        });
    }
    // 全文查找扫描为阻塞 IO+CPU，移阻塞线程；批间仍重锁 registry 保留关闭/刷新可见性（照 ooxml.rs 范例）。
    tauri::async_runtime::spawn_blocking(move || {
        let registry = app.state::<TextRegistry>();
        ensure_open(&registry, &app, &path, None)?;
        let want_count = want_count.unwrap_or(false);
        let backward = backward.unwrap_or(false);
        let start_line = from_line.max(1);
        let re = if opts.regex {
            let pat = if opts.case_sensitive {
                needle.clone()
            } else {
                format!("(?i){}", needle)
            };
            Some(cached_regex(&pat).map_err(|e| ZiEditError::Msg(format!("Regex error: {e}")))?)
        } else {
            None
        };
        let mut line: u64 = 1;
        let mut total_seen: u64 = 0; // 已扫过的命中数
        let mut hit: Option<FindHit> = None;
        let mut hit_before: u64 = 0; // 命中处之前的匹配数（正向计数路径用）
        loop {
            // 每批重新取快照：保留关闭/刷新文件时的批间可见性。
            // 批内先拿 cache/index 的 Arc 快照再锁 cache 做 I/O——registry 锁不再覆盖读取全程。
            let (cache, index, enc_name) = {
                let mut reg = registry
                    .0
                    .lock()
                    .map_err(|e| ZiEditError::Msg(e.to_string()))?;
                let tf = reg
                    .get_mut(&path)
                    .ok_or_else(|| ZiEditError::Msg("File is not open".into()))?;
                (tf.cache.clone(), tf.index.clone(), tf.encoding.name.clone())
            };
            let index = index.ok_or(ZiEditError::Indexing)?;
            let total_lines = index.total_lines;
            if line > total_lines {
                break;
            }
            let want = FIND_BATCH_LINES.min(total_lines - line + 1);
            let (raw, want) = {
                let mut cache = cache.lock().map_err(|e| ZiEditError::Msg(e.to_string()))?;
                let offset = jump_to_line(&mut cache, &index, line - 1)
                    .ok_or_else(|| ZiEditError::Msg("Locate failed".into()))?;
                read_window(&mut cache, offset, want, index.unit)?
            };
            let (text, _) = encoding::decode(&raw, &enc_name);
            for (i, l) in split_lines(&text)
                .into_iter()
                .take(want as usize)
                .enumerate()
            {
                let line_no = line + i as u64;
                if backward && line_no > start_line {
                    return Ok(FindResult {
                        hit,
                        total: None,
                        before: None,
                    });
                }
                let cols = find_all_in(
                    l,
                    re.as_deref(),
                    &needle,
                    opts.case_sensitive,
                    opts.whole_word,
                );
                if cols.is_empty() {
                    continue;
                }
                if !backward {
                    if hit.is_none() && line_no >= start_line {
                        let min_col = if line_no == start_line {
                            from_col.unwrap_or(1)
                        } else {
                            1
                        };
                        for (k, &byte_at) in cols.iter().enumerate() {
                            let col = l[..byte_at].chars().count() as u64 + 1;
                            if col >= min_col {
                                hit = Some(FindHit { line: line_no, col });
                                hit_before = total_seen + k as u64;
                                if !want_count {
                                    return Ok(FindResult {
                                        hit,
                                        total: None,
                                        before: None,
                                    });
                                }
                                break;
                            }
                        }
                    }
                } else if line_no < start_line {
                    // 反向：记录 from_line 之前的最后一个命中（含同一行末列）
                    let byte_at = *cols.last().unwrap_or(&cols[0]);
                    let col = l[..byte_at].chars().count() as u64 + 1;
                    hit = Some(FindHit { line: line_no, col });
                } else if line_no == start_line
                    && let Some(limit_col) = from_col
                {
                    // 反向行内续查：取同一行中严格早于 from_col 的最后一个命中
                    for &byte_at in cols.iter().rev() {
                        let col = l[..byte_at].chars().count() as u64 + 1;
                        if col < limit_col {
                            hit = Some(FindHit { line: line_no, col });
                            break;
                        }
                    }
                }
                total_seen += cols.len() as u64;
            }
            // 反向模式扫完 start_line 即停；环绕（找全文最后一个）由前端传超大 from_line 实现
            if backward && line + want > start_line {
                return Ok(FindResult {
                    hit,
                    total: None,
                    before: None,
                });
            }
            line += want;
        }
        let has_hit = hit.is_some();
        Ok(FindResult {
            hit,
            total: if want_count { Some(total_seen) } else { None },
            before: if has_hit && want_count {
                Some(hit_before)
            } else {
                None
            },
        })
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 探测文件是否变化（日志跟随用）：变化则换新缓存并后台重建索引（发 text-index 事件）
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextRefreshResult {
    pub len: u64,
    pub changed: bool,
}

#[tauri::command]
pub async fn text_refresh(app: AppHandle, path: String) -> Result<TextRefreshResult, ZiEditError> {
    tauri::async_runtime::spawn_blocking(move || {
        let registry = app.state::<TextRegistry>();
        let p = PathBuf::from(&path);
        let meta = std::fs::metadata(&p)?;
        let disk_len = meta.len();
        let disk_m = disk_mtime(&p);
        // 刷新必须先比较旧基线，不能让 ensure_open 提前重开而吞掉 changed 信号。
        let is_open = registry
            .0
            .lock()
            .map_err(|e| ZiEditError::Msg(e.to_string()))?
            .contains_key(&path);
        if !is_open {
            ensure_open(&registry, &app, &path, None)?;
        }
        // 在全局锁外打开新文件句柄（若需要）避免持全局锁做磁盘 open
        let current_snapshot = {
            let reg = registry
                .0
                .lock()
                .map_err(|e| ZiEditError::Msg(e.to_string()))?;
            let tf = reg
                .get(&path)
                .ok_or_else(|| ZiEditError::Msg("File is not open".into()))?;
            (Arc::clone(&tf.cache), tf.mtime)
        };
        let cache_len = current_snapshot
            .0
            .lock()
            .map_err(|e| ZiEditError::Msg(e.to_string()))?
            .len();
        if cache_len == disk_len && current_snapshot.1 == disk_m {
            return Ok(TextRefreshResult {
                len: disk_len,
                changed: false,
            });
        }
        let fresh = ChunkCache::open(&p)?;
        let mut reg = registry
            .0
            .lock()
            .map_err(|e| ZiEditError::Msg(e.to_string()))?;
        let tf = reg
            .get_mut(&path)
            .ok_or_else(|| ZiEditError::Msg("File is not open".into()))?;
        // 换新缓存（Arc 替换）：持旧 Arc 快照的并发读取继续读旧内容，不撕裂（Arc 快照模式）
        tf.cache = Arc::new(Mutex::new(fresh));
        tf.index = None;
        tf.mtime = disk_m;
        tf.generation = NEXT_GENERATION.fetch_add(1, Ordering::Relaxed);
        let generation = tf.generation;
        let index_encoding = tf.encoding.name.clone();
        // 已在跑全量扫描：本次只换缓存，索引由收尾的一方发现换代后按当前代重启（合并期间多次刷新）
        let start_build = tf.index_build.is_none();
        if start_build {
            tf.index_build = Some(generation);
        }
        drop(reg);
        if start_build {
            let key = path.clone();
            let app2 = app.clone();
            let pp = p.clone();
            std::thread::spawn(move || {
                spawn_index_build_worker(app2, key, pp, index_encoding, generation);
            });
        }
        Ok(TextRefreshResult {
            len: disk_len,
            changed: true,
        })
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 后台建索引收尾：换代（期间又刷新过）时本代结果作废并按当前代重启一份；否则装入索引并发
/// `text-index`。每文件同一时刻只跑一份全量扫描（`TextFile::index_build` 守护）。
fn spawn_index_build_worker(
    app: AppHandle,
    key: String,
    path: std::path::PathBuf,
    encoding: String,
    generation: u64,
) {
    let result = build_index_encoded(&path, &encoding);
    let state = app.state::<TextRegistry>();
    let mut installed: Option<u64> = None;
    let mut restart: Option<u64> = None;
    let mut error: Option<String> = None;
    if let Ok(mut reg) = state.0.lock()
        && let Some(tf) = reg.get_mut(&key)
    {
        match result {
            Ok(idx) => {
                if tf.generation == generation {
                    installed = Some(idx.total_lines);
                    tf.index = Some(Arc::new(idx));
                    tf.index_build = None;
                } else {
                    let next = tf.generation;
                    tf.index_build = Some(next);
                    restart = Some(next);
                }
            }
            Err(e) => {
                tf.index_build = None;
                error = Some(e.to_string());
            }
        }
    }
    if let Some(msg) = error {
        let _ = app.emit(
            "text-index",
            serde_json::json!({ "path": key, "error": msg }),
        );
        return;
    }
    if let Some(next) = restart {
        std::thread::spawn(move || spawn_index_build_worker(app, key, path, encoding, next));
        return;
    }
    if let Some(total) = installed {
        let _ = app.emit(
            "text-index",
            serde_json::json!({ "path": key, "totalLines": total }),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// FIFO / 设备不是普通文件：读盘前立即拒绝。测试先以读写方式占住 FIFO（不阻塞）——
    /// 若拒绝逻辑回归，打开只会读到 EOF 而不是把测试挂死。
    #[cfg(unix)]
    #[test]
    fn open_text_file_rejects_fifo_before_reading() {
        let dir = std::env::temp_dir().join("ZiEdit-text-tests");
        std::fs::create_dir_all(&dir).unwrap();
        let fifo = dir.join("open-text-fifo");
        let _ = std::fs::remove_file(&fifo);
        let status = std::process::Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .unwrap();
        assert!(status.success());
        let _holder = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&fifo)
            .unwrap();
        let err = match open_text_file(&fifo, None) {
            Err(err) => err,
            Ok(_) => panic!("FIFO 必须被拒绝"),
        };
        assert!(err.to_string().contains("not a regular file"), "{err}");
        drop(_holder);
        let _ = std::fs::remove_file(&fifo);
    }

    /// 分段末尾只裁被切断的多字节字符；窗口内部非法字节保留（解码为 U+FFFD），分段始终前进
    #[test]
    fn partial_utf8_trim_only_cuts_a_trailing_partial_char() {
        let mut tail = b"abc\xE4\xB8".to_vec(); // 末尾被切断的「中」
        trim_partial_utf8(&mut tail);
        assert_eq!(tail, b"abc");
        let mut invalid = b"ab\xFFcd".to_vec(); // 内部非法字节：保留
        trim_partial_utf8(&mut invalid);
        assert_eq!(invalid, b"ab\xFFcd");
        let mut ok = "中文".as_bytes().to_vec();
        trim_partial_utf8(&mut ok);
        assert_eq!(ok, "中文".as_bytes());
        let mut all_partial = vec![0xE4, 0xB8];
        trim_partial_utf8(&mut all_partial);
        assert!(all_partial.is_empty());
    }

    fn temp_text_file(name: &str, content: &[u8]) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join("ZiEdit-text-tests");
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join(name);
        std::fs::write(&p, content).unwrap();
        p
    }

    fn tf_of(p: &std::path::Path) -> TextFile {
        TextFile {
            cache: Arc::new(Mutex::new(ChunkCache::open(p).unwrap())),
            index: None,
            index_build: None,
            encoding: EncodingInfo {
                name: "UTF-8".into(),
                source: crate::encoding::EncodingSource::Fallback,
                verified: true,
            },
            mtime: 0,
            generation: 0,
            last_used: Instant::now(),
        }
    }

    #[test]
    fn regex_cache_roundtrip() {
        // 正则小缓存：命中复用、容量 8、错误模式不缓存
        let r1 = cached_regex("err+").unwrap();
        let r2 = cached_regex("err+").unwrap();
        assert!(
            std::sync::Arc::ptr_eq(&r1, &r2),
            "同模式必须命中同一编译产物"
        );
        for i in 0..10 {
            cached_regex(&format!("pat{i}_unique")).unwrap();
        }
        // 容量 8：最早条目被淘汰后重新编译（不再 ptr_eq），但不报错
        let fresh = cached_regex("err+").unwrap();
        assert!(!Arc::ptr_eq(&r1, &fresh));
        assert!(Arc::ptr_eq(&fresh, &cached_regex("err+").unwrap()));
        assert!(cached_regex("(unclosed").is_err());
    }

    /// 登记入口的手动编码名归一：UTF-32 变体放行并归一为规范名；裸「UTF-32」无法定端序仍拒；
    /// 其余编码名照旧走 encoding_rs 校验（未知名不因放行面扩大而漏过）。
    #[test]
    fn utf32_preferred_labels_are_normalized() {
        assert_eq!(
            normalize_preferred_encoding("UTF-32LE").unwrap(),
            "UTF-32LE"
        );
        assert_eq!(
            normalize_preferred_encoding("utf-32le").unwrap(),
            "UTF-32LE"
        );
        assert_eq!(
            normalize_preferred_encoding("Utf-32Be").unwrap(),
            "UTF-32BE"
        );
        assert_eq!(normalize_preferred_encoding("GBK").unwrap(), "GBK");
        let err = normalize_preferred_encoding("NOT-A-LABEL")
            .unwrap_err()
            .to_string();
        assert_eq!(err, "Unknown encoding: NOT-A-LABEL");
        let bare = normalize_preferred_encoding("UTF-32")
            .unwrap_err()
            .to_string();
        assert_eq!(bare, "Unknown encoding: UTF-32");
    }

    /// UTF-32 回归锁：UTF-32LE/BE（带 BOM 与不带 BOM 四变体）经登记入口打开后
    /// 能建行索引（4 字节码元）、跳转与窗口读取落在真实行首、整读解出全文；
    /// 同步索引与后台独立扫描同判；写回按原编码与原 BOM 逐字节还原。
    #[test]
    fn utf32_registers_and_reads_full_text() {
        let text = "u32-first\n中文 second\nneedle-third\n";
        let dir = std::env::temp_dir().join("ZiEdit-text-utf32");
        std::fs::create_dir_all(&dir).unwrap();
        for (name, le) in [("UTF-32LE", true), ("UTF-32BE", false)] {
            for with_bom in [true, false] {
                let mut raw = Vec::new();
                if with_bom {
                    raw.extend_from_slice(if le {
                        &[0xFF, 0xFE, 0x00, 0x00][..]
                    } else {
                        &[0x00, 0x00, 0xFE, 0xFF][..]
                    });
                }
                for ch in text.chars() {
                    let code = ch as u32;
                    let unit = if le {
                        code.to_le_bytes()
                    } else {
                        code.to_be_bytes()
                    };
                    raw.extend_from_slice(&unit);
                }
                let label = format!("{name}-{}.txt", if with_bom { "bom" } else { "nobom" });
                let p = dir.join(&label);
                std::fs::write(&p, &raw).unwrap();
                let display = format!("{name}/{with_bom}");

                // 登记打开（手动编码名走归一入口）：规范名回填、全文可读
                let (mut cache, encoding, _mtime) = open_text_file(&p, Some(name)).unwrap();
                assert_eq!(encoding.name, name, "{display}");
                let index = build_index_cached(&mut cache, &encoding.name).unwrap();
                assert_eq!(index.total_lines, 3, "{display}");
                // 自动探测路径（无 BOM 时探测可能不判 UTF-32，此处只锁 BOM 变体的探测回填）
                if with_bom {
                    let (auto, _head) = crate::encoding::detect_cached_keep_head(&p).unwrap();
                    assert_eq!(auto.name, name, "{display}");
                }
                // 跳转 + 行窗口落在真实行首（4 字节码元对齐）
                for (line_no, expected) in
                    [(0, "u32-first"), (1, "中文 second"), (2, "needle-third")]
                {
                    let off = jump_to_line(&mut cache, &index, line_no).unwrap();
                    let win = cache.read_lines_encoded(off, 1, index.unit).unwrap();
                    let (decoded, replaced) = encoding::decode(&win, &encoding.name);
                    assert!(!replaced, "{display}");
                    assert_eq!(
                        decoded.split(['\r', '\n']).next().unwrap(),
                        expected,
                        "{display}"
                    );
                }
                // 整读（编辑面装载路径）：全块读出后解码 = 原文
                let mut full = Vec::with_capacity(raw.len());
                for idx in 0..cache.len().div_ceil(CHUNK as u64) {
                    full.extend_from_slice(&cache.read_chunk(idx).unwrap());
                }
                let (whole, replaced) = encoding::decode(&full, &encoding.name);
                assert!(!replaced, "{display}");
                assert_eq!(whole, text, "{display}");
                // 同步索引与后台独立扫描同判（打开/大文件两条路径一致）
                let standalone = build_index_encoded(&p, &encoding.name).unwrap();
                assert_eq!(standalone.total_lines, index.total_lines, "{display}");
                assert_eq!(standalone.unit, index.unit, "{display}");

                // 写回按原编码：带 BOM 的保留 4 字节 BOM，逐字节还原；不带 BOM 的写回也不添 BOM
                let written = encoding::encode_preserving_bom(text, name, &raw).unwrap();
                assert_eq!(written, raw, "{display}: 写回逐字节还原");
                assert_eq!(
                    encoding::encode(text, name).unwrap(),
                    raw[if with_bom { 4 } else { 0 }..]
                );
            }
        }
    }

    /// 保存→失效→重开读取，不读回旧块；外部改写（未失效）也能被版本校验拦下。
    /// 组合层测试（text_save/text_read_all 命令带 AppHandle/State，无法在单测实例化），
    /// 逐段调用命令实现所用的同一组 pub(crate) 入口。
    #[test]
    fn save_invalidates_registry_and_read_all_sees_new_content() {
        use std::time::Duration;

        let open_into_registry = |registry: &TextRegistry, p: &std::path::Path| {
            let (cache, encoding, mtime) = open_text_file(p, None).unwrap();
            let idx = build_index_encoded(p, &encoding.name).unwrap();
            registry.0.lock().unwrap().insert(
                p.to_string_lossy().into_owned(),
                TextFile {
                    cache: Arc::new(Mutex::new(cache)),
                    index: Some(Arc::new(idx)),
                    index_build: None,
                    encoding,
                    mtime,
                    generation: 0,
                    last_used: Instant::now(),
                },
            );
        };
        let read_all_via_snapshot = |registry: &TextRegistry, p: &std::path::Path| -> String {
            let snap = snapshot(registry, &p.to_string_lossy()).unwrap();
            assert!(validate_registry_entry(registry, &p.to_string_lossy()).unwrap());
            let mut out = Vec::new();
            {
                let mut cache = snap.cache.lock().unwrap();
                for idx in 0..snap.len.div_ceil(CHUNK as u64) {
                    out.extend_from_slice(&cache.read_chunk(idx).unwrap());
                }
            }
            encoding::decode(&out, &snap.encoding_name).0
        };

        let p = temp_text_file("save-invalidate.txt", b"old content line\n");
        let registry = TextRegistry::default();
        open_into_registry(&registry, &p);
        assert_eq!(read_all_via_snapshot(&registry, &p), "old content line\n");

        // ① 保存路径：写新内容 + text_save 成功后的 invalidate（同一入口）
        std::thread::sleep(Duration::from_millis(10)); // 保证 mtime 前进
        std::fs::write(&p, b"NEW content line\n").unwrap();
        invalidate(&registry, &p.to_string_lossy()).unwrap();
        // read_all 获取序列：条目不在 → ensure_open 重开 → 校验 → 快照 → 组装
        open_into_registry(&registry, &p);
        assert_eq!(read_all_via_snapshot(&registry, &p), "NEW content line\n");

        // ② 外部改写（无人失效）：validate_registry_entry 必须检出失配并移除条目
        std::thread::sleep(Duration::from_millis(10));
        std::fs::write(&p, b"external rewrite\n").unwrap();
        let path_str = p.to_string_lossy().into_owned();
        assert!(!validate_registry_entry(&registry, &path_str).unwrap());
        assert!(
            registry.0.lock().unwrap().get(&path_str).is_none(),
            "失配条目必须被移除（下次 ensure_open 重开）"
        );
        assert!(snapshot(&registry, &path_str).is_err());
        // 重开后读到最新内容
        open_into_registry(&registry, &p);
        assert_eq!(read_all_via_snapshot(&registry, &p), "external rewrite\n");
        // 等长但 mtime 失配同样淘汰，不依赖测试执行时的文件系统时钟精度。
        registry.0.lock().unwrap().get_mut(&path_str).unwrap().mtime = 0;
        assert!(!validate_registry_entry(&registry, &path_str).unwrap());
        open_into_registry(&registry, &p);
        // 长度、编码与行尾一起变化，重开必须重新探测而非沿用后台标签的元数据。
        let fresh: Vec<u8> = [
            vec![0xff, 0xfe],
            "new\r\n"
                .encode_utf16()
                .flat_map(u16::to_le_bytes)
                .collect(),
        ]
        .concat();
        std::fs::write(&p, &fresh).unwrap();
        assert!(!validate_registry_entry(&registry, &path_str).unwrap());
        open_into_registry(&registry, &p);
        let mut reg = registry.0.lock().unwrap();
        let tf = reg.get_mut(&path_str).unwrap();
        assert_eq!(tf.cache.lock().unwrap().len(), fresh.len() as u64);
        assert_eq!(tf.encoding.name, "UTF-16LE");
        assert_eq!(detect_newline(tf), ("crlf".into(), false));
    }

    #[test]
    fn newline_detect_kinds() {
        let p = temp_text_file("lf.txt", b"a\nb\nc\n");
        assert_eq!(detect_newline(&mut tf_of(&p)), ("lf".into(), false));
        let p = temp_text_file("crlf.txt", b"a\r\nb\r\n");
        assert_eq!(detect_newline(&mut tf_of(&p)), ("crlf".into(), false));
        let p = temp_text_file("cr.txt", b"a\rb\r");
        assert_eq!(detect_newline(&mut tf_of(&p)), ("cr".into(), false));
        let p = temp_text_file("none.txt", b"single line");
        assert_eq!(detect_newline(&mut tf_of(&p)), ("none".into(), false));
        let p = temp_text_file("tie-lf.txt", b"a\r\nb\n");
        assert_eq!(detect_newline(&mut tf_of(&p)), ("lf".into(), true));
        let p = temp_text_file("tie-cr.txt", b"a\r\nb\nc\r");
        assert_eq!(detect_newline(&mut tf_of(&p)), ("cr".into(), true));
        // 混合：CRLF 主 + LF 次（次类 ≥2%）
        let p = temp_text_file("mixed.txt", b"a\r\nb\r\nc\nd\r\n");
        assert_eq!(detect_newline(&mut tf_of(&p)), ("crlf".into(), true));
        // 微量混杂（1/1000）不报 mixed
        let mut big = Vec::new();
        for i in 0..999 {
            big.extend_from_slice(format!("l{}\r\n", i).as_bytes());
        }
        big.extend_from_slice(b"tail\n");
        let p = temp_text_file("mostly.txt", &big);
        assert_eq!(detect_newline(&mut tf_of(&p)), ("crlf".into(), false));
        // 块尾 \r + 次块首 \n：不再误报 cr（构造 >64KB 文件，第 0 块末尾恰为 \r）
        let mut blk = Vec::new();
        while blk.len() < 64 * 1024 - 1 {
            blk.extend_from_slice(b"aaaa\r\n");
        }
        blk.push(b'\r'); // 第 0 块最后一个字节
        blk.extend_from_slice(b"\nrest\r\n");
        let p = temp_text_file("boundary.txt", &blk);
        assert_eq!(detect_newline(&mut tf_of(&p)), ("crlf".into(), false));
    }

    #[test]
    fn long_line_segment_keeps_memory_bounded() {
        let p = temp_text_file(
            "long-segment.txt",
            &[vec![b'x'; 4 * 1024 * 1024 + 123], b"\nnext".to_vec()].concat(),
        );
        let mut cache = ChunkCache::open(&p).unwrap();
        let end = line_content_end(&mut cache, 0, CodeUnit::Byte).unwrap();
        assert_eq!(end, 4 * 1024 * 1024 + 123);
        let raw = read_raw_range(&mut cache, 0, LINE_SEGMENT_BYTES).unwrap();
        assert_eq!(raw.len() as u64, LINE_SEGMENT_BYTES);
        assert!(end > LINE_SEGMENT_BYTES);
        assert_eq!(
            line_content_end(&mut cache, end + 1, CodeUnit::Byte).unwrap(),
            p.metadata().unwrap().len()
        );
    }

    #[test]
    fn split_lines_semantics() {
        assert_eq!(split_lines("a\r\nb\r\nc"), vec!["a", "b", "c"]);
        assert_eq!(split_lines("a\rb\rc"), vec!["a", "b", "c"]);
        assert_eq!(
            split_lines("one\r\ntwo\rthree\nfour"),
            vec!["one", "two", "three", "four"]
        );
        assert_eq!(split_lines(""), Vec::<&str>::new());
        assert_eq!(split_lines("no-eol"), vec!["no-eol"]);
        assert_eq!(split_lines("trail\n"), vec!["trail"]);
        assert_eq!(split_lines("trail\r"), vec!["trail"]);
    }
}

pub use crate::file_engine::text_jobs::{TextJobRegistry, TextJobSnapshot, TextJobSpec};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextJobStarted {
    pub job_id: String,
}

/// 启动后台流式文本任务（提取 / 拆分 / 合并），立即返回 jobId 供轮询与取消。
#[tauri::command]
pub async fn text_job_start(
    app: AppHandle,
    registry: tauri::State<'_, TextJobRegistry>,
    spec: TextJobSpec,
) -> Result<TextJobStarted, ZiEditError> {
    let kind = match &spec {
        TextJobSpec::Extract(_) => "extract",
        TextJobSpec::Split(_) => "split",
        TextJobSpec::Merge(_) => "merge",
    };
    let total_hint = match &spec {
        TextJobSpec::Extract(s) => std::fs::metadata(&s.source_path)
            .map(|m| m.len())
            .unwrap_or(0),
        TextJobSpec::Split(s) => std::fs::metadata(&s.source_path)
            .map(|m| m.len())
            .unwrap_or(0),
        TextJobSpec::Merge(s) => s
            .parts
            .iter()
            .filter_map(|p| std::fs::metadata(&p.path).ok().map(|m| m.len()))
            .sum(),
    };
    let job_id = crate::file_engine::protection::new_id()?;
    let (cancel, snapshot) = registry.register(job_id.clone(), kind, total_hint)?;
    let _app = app;
    tauri::async_runtime::spawn_blocking(move || {
        crate::file_engine::text_jobs::execute_job(spec, &cancel, &snapshot);
    });
    Ok(TextJobStarted { job_id })
}

/// 请求取消正在执行的文本任务；已提交的独立输出保留，未完成的临时文件自动清理。
#[tauri::command]
pub async fn text_job_cancel(
    registry: tauri::State<'_, TextJobRegistry>,
    job_id: String,
) -> Result<bool, ZiEditError> {
    registry.cancel(&job_id)
}

/// 查询文本任务进度或最终结果；完成后传 `release: true` 释放任务句柄。
#[tauri::command]
pub async fn text_job_result(
    registry: tauri::State<'_, TextJobRegistry>,
    job_id: String,
    release: Option<bool>,
) -> Result<TextJobSnapshot, ZiEditError> {
    registry.snapshot(&job_id, release.unwrap_or(false))
}
