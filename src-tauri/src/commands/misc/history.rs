//! 历史选择与单次确认只存在本进程。令牌绑定实际预览字节、文档修订及保护策略。
use super::{LOSSY_DECODE_SAVE_MESSAGE, SaveStat, load_snapshot_in, settings::retention_days};
use crate::file_engine::{
    change_record::{self, ChangeInput},
    protection::{self as private, Format, ProtectionStore, digest, error, failed, new_id},
    version::FileVersion,
};
use crate::{encoding, error::ZiEditError};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs::File,
    io::Read,
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};

const REVIEW_LIFETIME_MS: u64 = 10 * 60 * 1000;
const CACHE_CAPACITY: usize = 4;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HistoryRef {
    owner: String,
    version_id: String,
    created_at: u64,
    size: u64,
    digest: String,
    format: Format,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub content: String,
    pub history_ref: HistoryRef,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HistoryRevision {
    session_id: u64,
    pub(super) path: String,
    path_epoch: u64,
    revision: u64,
    save_epoch: u64,
    source: String,
    dirty: bool,
    read_only: bool,
    pub(super) payload: String,
    format: RevisionFormat,
}
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RevisionFormat {
    encoding: String,
    newline: Option<String>,
    mixed: Option<bool>,
    delimiter: Option<String>,
}
impl HistoryRevision {
    fn fingerprint(&self) -> Result<Self, ZiEditError> {
        if self.payload.len() > private::EDITED_LIMIT {
            return Err(ZiEditError::TooLarge);
        }
        if !matches!(
            self.source.as_str(),
            "source" | "rich" | "table" | "recovery"
        ) || self
            .format
            .delimiter
            .as_ref()
            .is_some_and(|s| s.chars().count() != 1 || s.contains(['\r', '\n', '"']))
            || self.format.newline.as_ref().is_some_and(|s| s.len() > 16)
            || self.read_only
            || self.session_id == 0
        {
            return Err(error("HISTORY_CHANGED"));
        }
        encoding::canonical_name(&self.format.encoding)?;
        // 已确认内容只保留摘要。复核时再次从发起会话取值。
        Ok(Self {
            session_id: self.session_id,
            path: self.path.clone(),
            path_epoch: self.path_epoch,
            revision: self.revision,
            save_epoch: self.save_epoch,
            source: self.source.clone(),
            dirty: self.dirty,
            read_only: self.read_only,
            payload: digest(self.payload.as_bytes()),
            format: self.format.clone(),
        })
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditedSummary {
    size: usize,
    digest: String,
    encoding: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryReview {
    pub review_id: String,
    history_ref: HistoryRef,
    disk: FileVersion,
    edited: Option<EditedSummary>,
    pub needs_consent: bool,
    protection_dir: String,
    pub retention_days: u64,
    expires_at: u64,
}
#[derive(Debug, Deserialize, PartialEq, Eq, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub enum Decision {
    Confirm,
    AllowOnce,
    Cancel,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryResult {
    pub stat: SaveStat,
    pub operation_id: String,
    pub target_id: String,
    pub copy_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Policy {
    enabled: bool,
    keep: u64,
    days: u64,
    backup_dir: String,
}
impl Policy {
    fn read(config: &Path, now: u64) -> Result<Self, ZiEditError> {
        // 设置读取异常时不能误用出厂默认值当作授权。只兼容缺失字段与无效的旧期限。
        let changed = || error("PROTECTION_SETTINGS_CHANGED");
        let settings = match File::open(config.join("settings.json")) {
            Ok(file) => {
                let mut bytes = Vec::new();
                file.take(8 * 1024 * 1024 + 1)
                    .read_to_end(&mut bytes)
                    .map_err(|_| changed())?;
                if bytes.len() > 8 * 1024 * 1024 {
                    return Err(changed());
                }
                serde_json::from_slice::<serde_json::Value>(&bytes).map_err(|_| changed())?
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => serde_json::json!({}),
            Err(_) => return Err(changed()),
        };
        if !settings.is_object()
            || settings
                .get("readOnlyMode")
                .is_some_and(|v| v.as_bool() != Some(false))
        {
            return Err(changed());
        }
        let enabled = settings
            .get("backupEnabled")
            .map(|v| v.as_bool().ok_or_else(changed))
            .transpose()?
            .unwrap_or(true);
        let keep = settings
            .get("backupKeep")
            .map(|v| v.as_u64().ok_or_else(changed))
            .transpose()?
            .unwrap_or(3);
        let backup_dir = settings
            .get("backupDir")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .into();
        Ok(Self {
            enabled,
            keep,
            days: retention_days(&settings, now),
            backup_dir,
        })
    }
    fn needs_consent(&self) -> bool {
        !self.enabled || self.keep == 0
    }
}

#[derive(Clone)]
struct Selection {
    reference: HistoryRef,
    bytes: Arc<[u8]>,
}
struct Review {
    selection: Selection,
    disk: FileVersion,
    revision: HistoryRevision,
    policy: Policy,
    protect_edit: bool,
}
struct ActiveReview {
    session_id: u64,
    path: String,
    cancel: Arc<AtomicBool>,
}
#[derive(Default)]
struct Pool {
    selections: HashMap<String, (u64, Selection)>,
    reviews: HashMap<String, (u64, Review)>,
    active: HashMap<String, ActiveReview>,
}

fn insert<T>(map: &mut HashMap<String, (u64, T)>, id: String, value: T, now: u64) {
    if map.len() >= CACHE_CAPACITY
        && let Some(oldest) = map
            .iter()
            .min_by_key(|(_, v)| v.0)
            .map(|(id, _)| id.clone())
    {
        map.remove(&oldest);
    }
    map.insert(id, (now.saturating_add(REVIEW_LIFETIME_MS), value));
}

#[derive(Default)]
pub struct HistoryRegistry(Mutex<Pool>);

impl HistoryRegistry {
    fn pool(&self, now: u64) -> Result<std::sync::MutexGuard<'_, Pool>, ZiEditError> {
        let mut pool = self.0.lock().map_err(|_| failed())?;
        pool.selections.retain(|_, (end, _)| *end > now);
        pool.reviews.retain(|_, (end, _)| *end > now);
        Ok(pool)
    }

    pub(super) fn select(
        &self,
        dir: &Path,
        target: &Path,
        backup: &Path,
        now: u64,
    ) -> Result<Snapshot, ZiEditError> {
        let (content, bytes, version) = load_snapshot_in(dir, target, backup)?;
        let history_ref = HistoryRef {
            owner: target.to_str().ok_or_else(failed)?.into(),
            version_id: new_id()?,
            created_at: version.modified_ms,
            size: version.len,
            format: Format::disk(&version),
            digest: version.content_digest,
        };
        let selection = Selection {
            reference: history_ref.clone(),
            bytes: bytes.into(),
        };
        insert(
            &mut self.pool(now)?.selections,
            history_ref.version_id.clone(),
            selection,
            now,
        );
        Ok(Snapshot {
            content,
            history_ref,
        })
    }

    pub(super) fn prepare(
        &self,
        config: &Path,
        target: &str,
        expected: &FileVersion,
        reference: &HistoryRef,
        revision: &HistoryRevision,
        now: u64,
    ) -> Result<HistoryReview, ZiEditError> {
        crate::paths::reject_device_path(target)?;
        let selection = self
            .pool(now)?
            .selections
            .get(&reference.version_id)
            .ok_or_else(|| error("HISTORY_EXPIRED"))?
            .1
            .clone();
        if reference.owner != target || &selection.reference != reference {
            return Err(error("BACKUP_NOT_OWNED"));
        }
        if revision.path != target {
            return Err(error("HISTORY_CHANGED"));
        }
        let fingerprint = revision.fingerprint()?;
        let policy = Policy::read(config, now)?;
        let path = Path::new(target);
        let disk = change_record::read_original(path, expected)?;
        let (text, lossy) = encoding::decode(&disk, &expected.encoding);
        if lossy || encoding::opened_lossy(path) {
            return Err(ZiEditError::Msg(LOSSY_DECODE_SAVE_MESSAGE.into()));
        }
        if path.metadata()?.permissions().readonly() {
            return Err(failed());
        }
        let protect_edit = revision.dirty && revision.payload != text;
        let result = HistoryReview {
            review_id: new_id()?,
            history_ref: reference.clone(),
            disk: expected.clone(),
            edited: protect_edit.then(|| EditedSummary {
                size: revision.payload.len(),
                digest: fingerprint.payload.clone(),
                encoding: "UTF-8".into(),
            }),
            needs_consent: policy.needs_consent(),
            retention_days: policy.days,
            protection_dir: crate::paths::display_path(&ProtectionStore::new(config).root),
            expires_at: private::expiration(now, policy.days)
                .ok_or_else(|| error("PROTECTION_RETENTION_INVALID"))?,
        };
        let review = Review {
            selection,
            disk: expected.clone(),
            revision: fingerprint,
            policy,
            protect_edit,
        };
        insert(
            &mut self.pool(now)?.reviews,
            result.review_id.clone(),
            review,
            now,
        );
        Ok(result)
    }

    pub(super) fn apply(
        &self,
        config: &Path,
        id: &str,
        revision: &HistoryRevision,
        decision: Decision,
        clock: impl Fn() -> u64,
    ) -> Result<Option<HistoryResult>, ZiEditError> {
        let now = clock();
        let mut pool = self.pool(now)?;
        if decision == Decision::Cancel
            && let Some(active) = pool.active.get(id)
        {
            if active.session_id != revision.session_id || active.path != revision.path {
                return Err(error("HISTORY_CHANGED"));
            }
            active.cancel.store(true, Ordering::Release);
            return Ok(None);
        }
        let (deadline, review) = pool
            .reviews
            .remove(id)
            .ok_or_else(|| error("HISTORY_EXPIRED"))?;
        if decision == Decision::Cancel {
            return Ok(None);
        }
        if review.revision != revision.fingerprint()? {
            return Err(error("HISTORY_CHANGED"));
        }
        if review.policy.needs_consent() != (decision == Decision::AllowOnce) {
            return Err(error("PROTECTION_CONSENT_REQUIRED"));
        }
        let cancel = Arc::new(AtomicBool::new(false));
        pool.active.insert(
            id.to_owned(),
            ActiveReview {
                session_id: revision.session_id,
                path: revision.path.clone(),
                cancel: cancel.clone(),
            },
        );
        drop(pool);
        let check = || -> Result<(), ZiEditError> {
            let at = clock();
            if cancel.load(Ordering::Acquire) {
                return Err(error("CANCELLED"));
            }
            if at >= deadline {
                return Err(error("HISTORY_EXPIRED"));
            }
            if Policy::read(config, at)? != review.policy {
                return Err(error("PROTECTION_SETTINGS_CHANGED"));
            }
            Ok(())
        };
        let result = (|| {
            check()?;
            let pending = std::cell::RefCell::new(None);
            let input = ChangeInput {
                target: &revision.path,
                before: &review.disk,
                after: &review.selection.bytes,
                format: &review.selection.reference.format,
                edited: review
                    .protect_edit
                    .then(|| (revision.payload.as_str(), revision.format.delimiter.clone())),
                days: review.policy.days,
            };
            let result =
                change_record::commit(&ProtectionStore::new(config), input, &clock, || {
                    *pending.borrow_mut() = check().err();
                    pending.borrow().is_some()
                });
            let change = result.map_err(|err| {
                if err.to_string() == "CANCELLED" {
                    pending.into_inner().unwrap_or(err)
                } else {
                    err
                }
            })?;
            let version = change.receipt.version;
            let mut warnings = Vec::new();
            if change.receipt.cleanup_failed {
                warnings.push("TEMP_CLEANUP_FAILED");
            }
            if change.cleanup_failed {
                warnings.push("PROTECTION_CLEANUP_FAILED");
            }
            Ok(Some(HistoryResult {
                stat: SaveStat {
                    len: version.len,
                    modified_ms: version.modified_ms,
                    version,
                    warnings,
                },
                operation_id: change.operation_id,
                target_id: change.target_id,
                copy_ids: change.copy_ids,
            }))
        })();
        self.pool(clock())?.active.remove(id);
        result
    }
}
