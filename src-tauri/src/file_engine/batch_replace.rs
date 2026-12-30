//! batch_replace —— 冻结的跨文件替换预览与逐目标保护提交。
//! 先核验同实体别名、未保存状态、只读、超限和版本变化；保护获准后才登记完整清单并先保护再写入。

use super::change_record::{self, BatchChangeItem};
use super::protection::{self as private, Format, ProtectionStore, digest, error, new_id};
use super::text_match::find_all_ranges_in;
use super::version::FileVersion;
use crate::encoding;
use crate::error::ZiEditError;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

const MAX_ACTIVE_PREVIEWS: usize = 8;
const MAX_TOTAL_FROZEN_BYTES: usize = 128 * 1024 * 1024;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceQuery {
    pub pattern: String,
    pub replacement: String,
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub whole_word: bool,
    #[serde(default)]
    pub regex: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceSourceInput {
    pub path: String,
    #[serde(default)]
    pub unsaved: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceItem {
    pub id: String,
    pub path: String,
    pub line: u64,
    pub col: u64,
    pub from_byte: usize,
    pub to_byte: usize,
    pub before: String,
    pub after: String,
    pub selectable: bool,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceFilePreview {
    pub path: String,
    pub selectable: bool,
    pub skip_reason: Option<String>,
    pub duplicate_of: Option<String>,
    pub hit_count: usize,
    pub items: Vec<ReplaceItem>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplacePreviewResult {
    pub preview_id: String,
    pub files: Vec<ReplaceFilePreview>,
    pub needs_consent: bool,
    pub retention_days: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceTargetResult {
    pub path: String,
    pub status: String,
    pub operation_id: Option<String>,
    pub target_id: Option<String>,
    pub selected_count: usize,
    pub actual_count: usize,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceApplyResult {
    pub preview_id: String,
    pub results: Vec<ReplaceTargetResult>,
}

struct FrozenTarget {
    path: String,
    version: FileVersion,
    raw_bytes: Vec<u8>,
    matches: Vec<(String, usize, usize, String)>, // (id, from_byte, to_byte, replacement)
}

struct StoredPreview {
    created_at_ms: u64,
    seq: u64,
    total_frozen_bytes: usize,
    targets: HashMap<String, FrozenTarget>,
    needs_consent: bool,
}

#[derive(Default)]
pub struct BatchReplaceRegistry {
    previews: Mutex<HashMap<String, StoredPreview>>,
    next_seq: AtomicU64,
}

fn compile_regex(query: &ReplaceQuery) -> Result<Option<regex::Regex>, ZiEditError> {
    if !query.regex {
        return Ok(None);
    }
    regex::RegexBuilder::new(&query.pattern)
        .case_insensitive(!query.case_sensitive)
        .size_limit(1 << 20)
        .dfa_size_limit(1 << 20)
        .build()
        .map(Some)
        .map_err(|e| ZiEditError::Msg(format!("Regex error: {e}")))
}

/// 展开简化替换模板：支持 `$$`、`$&` 和 `$1..$9` 编号捕获组。
fn expand_rust_replacement(template: &str, caps: &regex::Captures<'_>) -> String {
    let mut out = String::with_capacity(template.len());
    let chars: Vec<char> = template.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '$' && i + 1 < chars.len() {
            match chars[i + 1] {
                '$' => {
                    out.push('$');
                    i += 2;
                    continue;
                }
                '&' => {
                    if let Some(m) = caps.get(0) {
                        out.push_str(m.as_str());
                    }
                    i += 2;
                    continue;
                }
                d @ '1'..='9' => {
                    let idx = (d as u8 - b'0') as usize;
                    if let Some(m) = caps.get(idx) {
                        out.push_str(m.as_str());
                    }
                    i += 2;
                    continue;
                }
                _ => {}
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

impl BatchReplaceRegistry {
    pub fn preview(
        &self,
        sources: &[ReplaceSourceInput],
        query: &ReplaceQuery,
        needs_consent: bool,
        retention_days: u64,
    ) -> Result<ReplacePreviewResult, ZiEditError> {
        if query.pattern.is_empty() {
            return Err(ZiEditError::Msg("EMPTY_PATTERN".into()));
        }
        let re = compile_regex(query)?;
        let preview_id = new_id()?;
        let mut seen_entities: HashMap<String, String> = HashMap::new();
        let mut files = Vec::with_capacity(sources.len());
        let mut targets = HashMap::new();

        for src in sources {
            if src.unsaved {
                files.push(ReplaceFilePreview {
                    path: src.path.clone(),
                    selectable: false,
                    skip_reason: Some("UNSAVED_TAB".into()),
                    duplicate_of: None,
                    hit_count: 0,
                    items: Vec::new(),
                });
                continue;
            }
            if crate::paths::reject_device_path(&src.path).is_err() {
                files.push(ReplaceFilePreview {
                    path: src.path.clone(),
                    selectable: false,
                    skip_reason: Some("INVALID_PATH".into()),
                    duplicate_of: None,
                    hit_count: 0,
                    items: Vec::new(),
                });
                continue;
            }
            let path = Path::new(&src.path);
            let meta = match fs::metadata(path) {
                Ok(m) => m,
                Err(e) => {
                    files.push(ReplaceFilePreview {
                        path: src.path.clone(),
                        selectable: false,
                        skip_reason: Some(format!("READ_FAILED:{e}")),
                        duplicate_of: None,
                        hit_count: 0,
                        items: Vec::new(),
                    });
                    continue;
                }
            };
            if !meta.is_file() {
                files.push(ReplaceFilePreview {
                    path: src.path.clone(),
                    selectable: false,
                    skip_reason: Some("NOT_REGULAR_FILE".into()),
                    duplicate_of: None,
                    hit_count: 0,
                    items: Vec::new(),
                });
                continue;
            }
            if meta.len() > private::DISK_LIMIT as u64 {
                files.push(ReplaceFilePreview {
                    path: src.path.clone(),
                    selectable: false,
                    skip_reason: Some("SIZE_LIMIT".into()),
                    duplicate_of: None,
                    hit_count: 0,
                    items: Vec::new(),
                });
                continue;
            }
            if meta.permissions().readonly() {
                files.push(ReplaceFilePreview {
                    path: src.path.clone(),
                    selectable: false,
                    skip_reason: Some("READ_ONLY".into()),
                    duplicate_of: None,
                    hit_count: 0,
                    items: Vec::new(),
                });
                continue;
            }
            let enc = match encoding::detect(path) {
                Ok(info) => info.name,
                Err(_) => "UTF-8".into(),
            };
            let version = match FileVersion::capture(path, &enc) {
                Ok(v) => v,
                Err(e) => {
                    files.push(ReplaceFilePreview {
                        path: src.path.clone(),
                        selectable: false,
                        skip_reason: Some(e.to_string()),
                        duplicate_of: None,
                        hit_count: 0,
                        items: Vec::new(),
                    });
                    continue;
                }
            };
            let entity = version
                .file_id
                .clone()
                .unwrap_or_else(|| version.entry_key());
            if let Some(first_path) = seen_entities.get(&entity) {
                files.push(ReplaceFilePreview {
                    path: src.path.clone(),
                    selectable: false,
                    skip_reason: Some("DUPLICATE_ENTITY".into()),
                    duplicate_of: Some(first_path.clone()),
                    hit_count: 0,
                    items: Vec::new(),
                });
                continue;
            }
            seen_entities.insert(entity, src.path.clone());

            let raw_bytes = match fs::read(path) {
                Ok(b) => b,
                Err(e) => {
                    files.push(ReplaceFilePreview {
                        path: src.path.clone(),
                        selectable: false,
                        skip_reason: Some(format!("READ_FAILED:{e}")),
                        duplicate_of: None,
                        hit_count: 0,
                        items: Vec::new(),
                    });
                    continue;
                }
            };
            let (text, lossy) = encoding::decode(&raw_bytes, &enc);
            if lossy {
                files.push(ReplaceFilePreview {
                    path: src.path.clone(),
                    selectable: false,
                    skip_reason: Some("LOSSY_DECODE".into()),
                    duplicate_of: None,
                    hit_count: 0,
                    items: Vec::new(),
                });
                continue;
            }
            if !enc.eq_ignore_ascii_case("UTF-8") {
                files.push(ReplaceFilePreview {
                    path: src.path.clone(),
                    selectable: false,
                    skip_reason: Some("NON_UTF8_BATCH_UNSUPPORTED".into()),
                    duplicate_of: None,
                    hit_count: 0,
                    items: Vec::new(),
                });
                continue;
            }

            let mut items = Vec::new();
            let mut frozen_matches = Vec::new();
            let mut line_no = 1u64;
            let mut line_start = 0usize;
            for line in text.split_inclusive('\n') {
                let clean = line.strip_suffix('\n').unwrap_or(line);
                let clean = clean.strip_suffix('\r').unwrap_or(clean);
                if let Some(ref re_obj) = re {
                    for caps in re_obj.captures_iter(clean) {
                        let Some(m) = caps.get(0) else { continue };
                        let before_ok = !query.whole_word
                            || clean[..m.start()]
                                .chars()
                                .next_back()
                                .is_none_or(|c| !(c.is_alphanumeric() || c == '_'));
                        let after_ok = !query.whole_word
                            || clean[m.end()..]
                                .chars()
                                .next()
                                .is_none_or(|c| !(c.is_alphanumeric() || c == '_'));
                        if !before_ok || !after_ok {
                            continue;
                        }
                        let after = expand_rust_replacement(&query.replacement, &caps);
                        let id = format!(
                            "{}:{}",
                            items.len() + 1,
                            digest(m.as_str().as_bytes())[..8].to_owned()
                        );
                        let col = clean[..m.start()].chars().count() as u64 + 1;
                        let from_byte = line_start + m.start();
                        let to_byte = line_start + m.end();
                        items.push(ReplaceItem {
                            id: id.clone(),
                            path: src.path.clone(),
                            line: line_no,
                            col,
                            from_byte,
                            to_byte,
                            before: m.as_str().to_owned(),
                            after: after.clone(),
                            selectable: true,
                            reason: None,
                        });
                        frozen_matches.push((id, from_byte, to_byte, after));
                    }
                } else {
                    for (from_in_line, to_in_line) in find_all_ranges_in(
                        clean,
                        None,
                        &query.pattern,
                        query.case_sensitive,
                        query.whole_word,
                    ) {
                        let before = &clean[from_in_line..to_in_line];
                        let id = format!(
                            "{}:{}",
                            items.len() + 1,
                            digest(before.as_bytes())[..8].to_owned()
                        );
                        let col = clean[..from_in_line].chars().count() as u64 + 1;
                        let from_byte = line_start + from_in_line;
                        let to_byte = line_start + to_in_line;
                        items.push(ReplaceItem {
                            id: id.clone(),
                            path: src.path.clone(),
                            line: line_no,
                            col,
                            from_byte,
                            to_byte,
                            before: before.to_owned(),
                            after: query.replacement.clone(),
                            selectable: true,
                            reason: None,
                        });
                        frozen_matches.push((id, from_byte, to_byte, query.replacement.clone()));
                    }
                }
                line_start += line.len();
                line_no += 1;
            }
            let hit_count = items.len();
            if hit_count > 0 {
                targets.insert(
                    src.path.clone(),
                    FrozenTarget {
                        path: src.path.clone(),
                        version,
                        raw_bytes,
                        matches: frozen_matches,
                    },
                );
            }
            files.push(ReplaceFilePreview {
                path: src.path.clone(),
                selectable: hit_count > 0,
                skip_reason: (hit_count == 0).then(|| "NO_MATCH".into()),
                duplicate_of: None,
                hit_count,
                items,
            });
        }

        let total_frozen_bytes = targets.values().fold(0usize, |acc, target| {
            acc.saturating_add(target.raw_bytes.len())
        });
        self.insert_preview_bounded(
            preview_id.clone(),
            StoredPreview {
                created_at_ms: private::now_ms(),
                seq: self.next_seq.fetch_add(1, Ordering::Relaxed),
                total_frozen_bytes,
                targets,
                needs_consent,
            },
            MAX_TOTAL_FROZEN_BYTES,
        )?;
        Ok(ReplacePreviewResult {
            preview_id,
            files,
            needs_consent,
            retention_days,
        })
    }

    fn insert_preview_bounded(
        &self,
        preview_id: String,
        stored: StoredPreview,
        max_total_bytes: usize,
    ) -> Result<(), ZiEditError> {
        if stored.total_frozen_bytes > max_total_bytes {
            return Err(ZiEditError::TooLarge);
        }
        let mut map = self.previews.lock().map_err(|_| error("PREVIEW_LOCK"))?;
        loop {
            let current_total = map
                .values()
                .fold(0usize, |acc, p| acc.saturating_add(p.total_frozen_bytes));
            let need_evict = map.len() >= MAX_ACTIVE_PREVIEWS
                || current_total.saturating_add(stored.total_frozen_bytes) > max_total_bytes;
            if !need_evict {
                break;
            }
            let Some(oldest_id) = map
                .iter()
                .min_by_key(|(_, p)| (p.created_at_ms, p.seq))
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            map.remove(&oldest_id);
        }
        map.insert(preview_id, stored);
        Ok(())
    }

    pub fn apply(
        &self,
        store: &ProtectionStore,
        preview_id: &str,
        selected_by_file: &HashMap<String, Vec<String>>,
        allow_once: bool,
        retention_days: u64,
        clock: impl Fn() -> u64,
    ) -> Result<ReplaceApplyResult, ZiEditError> {
        // 先校验存在性与单次保护授权，未同意时绝不移除 preview_id，确保用户同意后可用同一 ID 重试。
        let preview = {
            let mut map = self.previews.lock().map_err(|_| error("PREVIEW_LOCK"))?;
            let entry = map
                .get(preview_id)
                .ok_or_else(|| error("PREVIEW_EXPIRED"))?;
            if entry.needs_consent && !allow_once {
                return Err(error("PROTECTION_CONSENT_REQUIRED"));
            }
            map.remove(preview_id)
                .ok_or_else(|| error("PREVIEW_EXPIRED"))?
        };

        // 按路径升序确定性排序，保证多目标批量提交顺序可复现。
        let mut ordered_paths: Vec<&String> = selected_by_file.keys().collect();
        ordered_paths.sort();

        enum PlannedSlot {
            Skipped(ReplaceTargetResult),
            BatchIndex(usize),
        }

        let mut slots: Vec<PlannedSlot> = Vec::with_capacity(ordered_paths.len());
        let mut batch_items: Vec<BatchChangeItem> = Vec::new();

        for path_str in ordered_paths {
            let Some(wanted_ids) = selected_by_file.get(path_str) else {
                continue;
            };
            if wanted_ids.is_empty() {
                continue;
            }
            let Some(target) = preview.targets.get(path_str) else {
                slots.push(PlannedSlot::Skipped(ReplaceTargetResult {
                    path: path_str.clone(),
                    status: "skipped".into(),
                    operation_id: None,
                    target_id: None,
                    selected_count: wanted_ids.len(),
                    actual_count: 0,
                    reason: Some("NOT_IN_PREVIEW".into()),
                }));
                continue;
            };
            let wanted: HashSet<&str> = wanted_ids.iter().map(String::as_str).collect();
            let mut chosen: Vec<&(String, usize, usize, String)> = target
                .matches
                .iter()
                .filter(|(id, _, _, _)| wanted.contains(id.as_str()))
                .collect();
            if chosen.is_empty() {
                continue;
            }
            // 从后向前重建字节，确保不破坏前序偏移。
            chosen.sort_by_key(|a| std::cmp::Reverse(a.1));
            let mut overlap = false;
            for pair in chosen.windows(2) {
                if pair[1].2 > pair[0].1 {
                    overlap = true;
                    break;
                }
            }
            if overlap {
                slots.push(PlannedSlot::Skipped(ReplaceTargetResult {
                    path: path_str.clone(),
                    status: "skipped".into(),
                    operation_id: None,
                    target_id: None,
                    selected_count: chosen.len(),
                    actual_count: 0,
                    reason: Some("OVERLAPPING_RANGE".into()),
                }));
                continue;
            }
            let mut next_bytes = target.raw_bytes.clone();
            let bom_offset = if next_bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
                3
            } else {
                0
            };
            for (_, from_b, to_b, repl) in &chosen {
                let start = bom_offset + *from_b;
                let end = bom_offset + *to_b;
                if end <= next_bytes.len() {
                    next_bytes.splice(start..end, repl.as_bytes().iter().copied());
                }
            }
            let batch_idx = batch_items.len();
            batch_items.push(BatchChangeItem {
                target: target.path.clone(),
                before: target.version.clone(),
                after: next_bytes,
                format: Format::disk(&target.version),
                selected_count: chosen.len() as u64,
            });
            slots.push(PlannedSlot::BatchIndex(batch_idx));
        }

        let batch_result = if batch_items.is_empty() {
            None
        } else {
            Some(change_record::commit_batch(
                store,
                batch_items,
                retention_days,
                &clock,
                || false,
            )?)
        };

        let mut results = Vec::with_capacity(slots.len());
        for slot in slots {
            match slot {
                PlannedSlot::Skipped(item) => results.push(item),
                PlannedSlot::BatchIndex(idx) => {
                    if let Some(ref batch) = batch_result
                        && let Some(outcome) = batch.outcomes.get(idx)
                    {
                        let status = match outcome.status {
                            "committed" | "unchanged" => "committed",
                            _ => "failed",
                        };
                        results.push(ReplaceTargetResult {
                            path: outcome.target.clone(),
                            status: status.into(),
                            operation_id: Some(batch.operation_id.clone()),
                            target_id: Some(outcome.target_id.clone()),
                            selected_count: outcome.selected_count as usize,
                            actual_count: outcome.actual_count as usize,
                            reason: outcome.error.clone(),
                        });
                    }
                }
            }
        }
        Ok(ReplaceApplyResult {
            preview_id: preview_id.to_owned(),
            results,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_filters_unsaved_readonly_duplicate_and_applies_with_revert_guard() {
        let dir = std::env::temp_dir().join(format!(
            "ziedit-batch-replace-{}-{}",
            std::process::id(),
            new_id().unwrap()
        ));
        fs::create_dir_all(&dir).unwrap();
        let ok_file = dir.join("ok.txt");
        let ro_file = dir.join("ro.txt");
        let alias_file = dir.join("alias.txt");
        fs::write(&ok_file, "foo one foo two\n").unwrap();
        fs::write(&ro_file, "foo ro\n").unwrap();
        let mut perms = fs::metadata(&ro_file).unwrap().permissions();
        perms.set_readonly(true);
        fs::set_permissions(&ro_file, perms).unwrap();
        let linked = fs::hard_link(&ok_file, &alias_file).is_ok();

        let reg = BatchReplaceRegistry::default();
        let mut sources = vec![
            ReplaceSourceInput {
                path: ok_file.to_string_lossy().into_owned(),
                unsaved: false,
            },
            ReplaceSourceInput {
                path: ro_file.to_string_lossy().into_owned(),
                unsaved: false,
            },
            ReplaceSourceInput {
                path: dir.join("unsaved.txt").to_string_lossy().into_owned(),
                unsaved: true,
            },
        ];
        if linked {
            sources.push(ReplaceSourceInput {
                path: alias_file.to_string_lossy().into_owned(),
                unsaved: false,
            });
        }
        let preview = reg
            .preview(
                &sources,
                &ReplaceQuery {
                    pattern: "foo".into(),
                    replacement: "bar".into(),
                    case_sensitive: true,
                    whole_word: true,
                    regex: false,
                },
                true,
                7,
            )
            .unwrap();
        assert!(preview.needs_consent);
        assert_eq!(preview.files[0].hit_count, 2);
        assert_eq!(preview.files[1].skip_reason.as_deref(), Some("READ_ONLY"));
        assert_eq!(preview.files[2].skip_reason.as_deref(), Some("UNSAVED_TAB"));
        if linked {
            assert_eq!(
                preview.files[3].skip_reason.as_deref(),
                Some("DUPLICATE_ENTITY")
            );
        }

        let store = ProtectionStore::new(&dir);
        let mut selected = HashMap::new();
        selected.insert(
            preview.files[0].path.clone(),
            vec![preview.files[0].items[1].id.clone()],
        );
        // 未同意单次保护：拒绝，不生成副本、不写盘
        assert!(
            reg.apply(
                &store,
                &preview.preview_id,
                &selected,
                false,
                7,
                private::now_ms
            )
            .is_err()
        );
        assert_eq!(fs::read_to_string(&ok_file).unwrap(), "foo one foo two\n");

        // 重新预览并同意，仅替换第 2 处
        let p2 = reg
            .preview(
                &[sources[0].clone()],
                &ReplaceQuery {
                    pattern: "foo".into(),
                    replacement: "bar".into(),
                    case_sensitive: true,
                    whole_word: true,
                    regex: false,
                },
                true,
                7,
            )
            .unwrap();
        let mut sel2 = HashMap::new();
        sel2.insert(
            p2.files[0].path.clone(),
            vec![p2.files[0].items[1].id.clone()],
        );
        let done = reg
            .apply(&store, &p2.preview_id, &sel2, true, 7, || 1_700_000_000_000)
            .unwrap();
        assert_eq!(done.results[0].status, "committed");
        assert_eq!(fs::read_to_string(&ok_file).unwrap(), "foo one bar two\n");

        // list_operations / report_operation / revert_target
        let op_id = done.results[0].operation_id.clone().unwrap();
        let tgt_id = done.results[0].target_id.clone().unwrap();
        let ops = change_record::list_operations(&store, 1_700_000_000_000).unwrap();
        assert_eq!(ops.len(), 1);
        let report = change_record::report_operation(&store, &op_id, 1_700_000_000_000).unwrap();
        assert_eq!(report.targets[0].phase, "committed");
        change_record::revert_target(&store, &op_id, &tgt_id, 7, || 1_700_000_000_100).unwrap();
        assert_eq!(fs::read_to_string(&ok_file).unwrap(), "foo one foo two\n");

        // 外部改写为第三种内容后拒绝自动回退覆盖
        fs::write(&ok_file, "third-version\n").unwrap();
        assert!(
            change_record::revert_target(&store, &op_id, &tgt_id, 7, || 1_700_000_000_200).is_err()
        );
        assert_eq!(fs::read_to_string(&ok_file).unwrap(), "third-version\n");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = fs::metadata(&ro_file).unwrap().permissions();
            perms.set_mode(0o644);
            fs::set_permissions(&ro_file, perms).unwrap();
        }
        #[cfg(windows)]
        #[allow(clippy::permissions_set_readonly_false)]
        {
            let mut perms = fs::metadata(&ro_file).unwrap().permissions();
            perms.set_readonly(false);
            fs::set_permissions(&ro_file, perms).unwrap();
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn consent_required_preserves_preview_for_retry_with_same_id() {
        let dir = std::env::temp_dir().join(format!(
            "ziedit-batch-consent-{}-{}",
            std::process::id(),
            new_id().unwrap()
        ));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("note.txt");
        fs::write(&file, "hello old world\n").unwrap();

        let reg = BatchReplaceRegistry::default();
        let preview = reg
            .preview(
                &[ReplaceSourceInput {
                    path: file.to_string_lossy().into_owned(),
                    unsaved: false,
                }],
                &ReplaceQuery {
                    pattern: "old".into(),
                    replacement: "new".into(),
                    case_sensitive: true,
                    whole_word: true,
                    regex: false,
                },
                true,
                7,
            )
            .unwrap();

        let store = ProtectionStore::new(&dir);
        let mut selected = HashMap::new();
        selected.insert(
            preview.files[0].path.clone(),
            vec![preview.files[0].items[0].id.clone()],
        );

        let err = reg
            .apply(&store, &preview.preview_id, &selected, false, 7, || {
                1_700_000_000_000
            })
            .unwrap_err();
        assert_eq!(err.to_string(), "PROTECTION_CONSENT_REQUIRED");
        assert_eq!(fs::read_to_string(&file).unwrap(), "hello old world\n");

        // 使用同一个 preview_id 传入 allow_once=true 必须成功提交。
        let done = reg
            .apply(&store, &preview.preview_id, &selected, true, 7, || {
                1_700_000_000_100
            })
            .unwrap();
        assert_eq!(done.results.len(), 1);
        assert_eq!(done.results[0].status, "committed");
        assert_eq!(fs::read_to_string(&file).unwrap(), "hello new world\n");

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn multi_file_batch_shares_operation_id_and_persists_manifest_before_write() {
        let dir = std::env::temp_dir().join(format!(
            "ziedit-batch-multi-{}-{}",
            std::process::id(),
            new_id().unwrap()
        ));
        fs::create_dir_all(&dir).unwrap();
        let file_b = dir.join("b.txt");
        let file_a = dir.join("a.txt");
        fs::write(&file_b, "foo in b\n").unwrap();
        fs::write(&file_a, "foo in a\n").unwrap();

        let reg = BatchReplaceRegistry::default();
        let preview = reg
            .preview(
                &[
                    ReplaceSourceInput {
                        path: file_b.to_string_lossy().into_owned(),
                        unsaved: false,
                    },
                    ReplaceSourceInput {
                        path: file_a.to_string_lossy().into_owned(),
                        unsaved: false,
                    },
                ],
                &ReplaceQuery {
                    pattern: "foo".into(),
                    replacement: "bar".into(),
                    case_sensitive: true,
                    whole_word: true,
                    regex: false,
                },
                false,
                7,
            )
            .unwrap();

        let store = ProtectionStore::new(&dir);
        let mut selected = HashMap::new();
        for f in &preview.files {
            selected.insert(
                f.path.clone(),
                f.items.iter().map(|it| it.id.clone()).collect(),
            );
        }

        let saw_batch_before_write = std::cell::Cell::new(false);
        let done = reg
            .apply(&store, &preview.preview_id, &selected, true, 7, || {
                if !saw_batch_before_write.get()
                    && let Ok(ops) = change_record::list_operations(&store, 1_700_000_000_000)
                    && ops.len() == 1
                    && ops[0].target_count == 2
                    && fs::read_to_string(&file_a).unwrap() == "foo in a\n"
                {
                    saw_batch_before_write.set(true);
                }
                1_700_000_000_000
            })
            .unwrap();

        assert!(saw_batch_before_write.get());
        assert_eq!(done.results.len(), 2);
        // 路径升序：a.txt 在 b.txt 之前
        assert!(done.results[0].path.ends_with("a.txt"));
        assert!(done.results[1].path.ends_with("b.txt"));
        assert_eq!(done.results[0].status, "committed");
        assert_eq!(done.results[1].status, "committed");
        assert_eq!(done.results[0].operation_id, done.results[1].operation_id);

        let op_id = done.results[0].operation_id.clone().unwrap();
        let report = change_record::report_operation(&store, &op_id, 1_700_000_000_000).unwrap();
        assert_eq!(report.targets.len(), 2);
        assert_eq!(fs::read_to_string(&file_a).unwrap(), "bar in a\n");
        assert_eq!(fs::read_to_string(&file_b).unwrap(), "bar in b\n");

        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn preview_registry_enforces_frozen_byte_budget_and_evicts_oldest() {
        let reg = BatchReplaceRegistry::default();
        let make = |seq: u64, bytes: usize| StoredPreview {
            created_at_ms: 1_700_000_000_000 + seq,
            seq,
            total_frozen_bytes: bytes,
            targets: HashMap::new(),
            needs_consent: false,
        };
        // 单个预览超过总预算：立即报 TOO_LARGE
        let err = reg
            .insert_preview_bounded("huge".into(), make(0, 1025), 1024)
            .unwrap_err();
        assert!(matches!(err, ZiEditError::TooLarge));

        // 连续插入超出总字节预算：淘汰最旧预览
        reg.insert_preview_bounded("p1".into(), make(1, 600), 1024)
            .unwrap();
        reg.insert_preview_bounded("p2".into(), make(2, 400), 1024)
            .unwrap();
        reg.insert_preview_bounded("p3".into(), make(3, 500), 1024)
            .unwrap();
        let map = reg.previews.lock().unwrap();
        assert!(!map.contains_key("p1"));
        assert!(map.contains_key("p2"));
        assert!(map.contains_key("p3"));
        assert_eq!(MAX_TOTAL_FROZEN_BYTES, 128 * 1024 * 1024);
    }
}
