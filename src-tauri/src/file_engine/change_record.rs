//! 按操作登记目标与提交意图。完整清单先于写入；重启只核对证据，绝不重放。
use super::protection::{
    self as private, Format, ProtectionCopy, ProtectionStore, Role, digest, error, failed, new_id,
    record_failed, unavailable,
};
use super::{
    version::FileVersion,
    write_target::{CommitReceipt, WriteTarget},
};
use crate::error::ZiEditError;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs::File;
use std::io::Read;
use std::path::Path;
use std::sync::{LazyLock, Mutex, MutexGuard};

/// 与目录扫描、清理、结束核对共用。文件准备与实际提交不占用登记锁。
static ACTIVE: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Mutex::default);
fn registry() -> Result<MutexGuard<'static, HashSet<String>>, ZiEditError> {
    ACTIVE.lock().map_err(|_| record_failed())
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
enum Phase {
    Pending,
    Protected,
    Committing,
    Committed,
    Unchanged,
    Failed,
    Review,
    Resolved,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Intended {
    digest: String,
    len: u64,
    format: Format,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Target {
    target_id: String,
    target: String,
    before: FileVersion,
    intended_after: Intended,
    after: Option<FileVersion>,
    copies: Vec<ProtectionCopy>,
    phase: Phase,
    selected_count: u64,
    actual_count: Option<u64>,
    committed_at: Option<u64>,
    expires_at: u64,
    error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Operation {
    operation_id: String,
    created_at: u64,
    expires_at: u64,
    targets: Vec<Target>,
}
impl Operation {
    fn bytes(&self) -> Result<Vec<u8>, ZiEditError> {
        // 只把核对必需的版本、目标和副本引用写入清单，不保存正文或匹配内容。
        let bytes = serde_json::to_vec(self).map_err(|_| record_failed())?;
        let mut plain = format!("ZEC1 {} {}\n", self.targets.len(), digest(&bytes)).into_bytes();
        plain.extend_from_slice(&bytes);
        Ok(plain)
    }
    fn read(store: &ProtectionStore, id: &str) -> Result<Self, ZiEditError> {
        let plain = store.read_record(id)?;
        let end = plain
            .iter()
            .take(128)
            .position(|b| *b == b'\n')
            .ok_or_else(record_failed)?;
        let record: Self =
            serde_json::from_slice(&plain[end + 1..]).map_err(|_| record_failed())?;
        if record.operation_id != id || record.targets.is_empty() || record.bytes()? != plain {
            return Err(record_failed());
        }
        let mut ids = HashSet::new();
        for target in &record.targets {
            if !private::valid_id(&target.target_id)
                || !ids.insert(&target.target_id)
                || target.expires_at <= record.created_at
                || target.expires_at > record.expires_at
                || target.copies.iter().any(|c| {
                    c.operation_id != id
                        || c.target_id != target.target_id
                        || c.target != target.target
                        || !private::valid_id(&c.copy_id)
                        || !ids.insert(&c.copy_id)
                        || c.expires_at > target.expires_at
                        || c.expires_at <= c.created_at
                })
            {
                return Err(record_failed());
            }
        }
        Ok(record)
    }
    fn save(&self, store: &ProtectionStore, create: bool) -> Result<(), ZiEditError> {
        if !create {
            let existing = Self::read(store, &self.operation_id)?;
            if existing.created_at != self.created_at
                || existing.targets.len() != self.targets.len()
                || existing
                    .targets
                    .iter()
                    .zip(&self.targets)
                    .any(|(old, new)| old.target_id != new.target_id || old.target != new.target)
            {
                return Err(record_failed());
            }
        }
        store.write_record(&self.operation_id, &self.bytes()?, create)
    }
}

pub struct ChangeInput<'a> {
    pub target: &'a str,
    pub before: &'a FileVersion,
    pub after: &'a [u8],
    pub format: &'a Format,
    pub edited: Option<(&'a str, Option<String>)>,
    pub days: u64,
}

pub struct ChangeResult {
    pub receipt: CommitReceipt,
    pub operation_id: String,
    pub target_id: String,
    pub copy_ids: Vec<String>,
    pub cleanup_failed: bool,
}

pub fn read_original(path: &Path, expected: &FileVersion) -> Result<Vec<u8>, ZiEditError> {
    if expected.absent || expected.len > private::DISK_LIMIT as u64 {
        return Err(ZiEditError::TooLarge);
    }
    let mut file = File::open(path).map_err(|_| ZiEditError::ExternalChanged)?;
    let mut bytes = Vec::with_capacity(expected.len as usize);
    (&mut file).take(expected.len + 1).read_to_end(&mut bytes)?;
    if &FileVersion::from_read(path, &file, &bytes, &expected.encoding)? != expected {
        return Err(ZiEditError::ExternalChanged);
    }
    Ok(bytes)
}

fn expires(start: u64, days: u64) -> Result<u64, ZiEditError> {
    private::expiration(start, days).ok_or_else(|| error("PROTECTION_RETENTION_INVALID"))
}
impl Target {
    fn plan_copy(
        &mut self,
        operation: &str,
        role: Role,
        format: Format,
        bytes: &[u8],
        created_at: u64,
        days: u64,
    ) -> Result<(), ZiEditError> {
        let expires_at = expires(created_at, days)?;
        self.expires_at = self.expires_at.max(expires_at);
        self.copies.push(ProtectionCopy {
            operation_id: operation.to_owned(),
            target_id: self.target_id.clone(),
            copy_id: new_id()?,
            target: self.target.clone(),
            role,
            format,
            created_at,
            expires_at,
            size: bytes.len(),
            digest: digest(bytes),
        });
        Ok(())
    }

    fn copies_verified(&self, store: &ProtectionStore) -> bool {
        self.copies
            .iter()
            .any(|copy| copy.role == Role::Disk && copy.digest == self.before.content_digest)
            && self.copies.iter().all(|copy| store.get(copy).is_ok())
    }

    fn reconcile(&mut self, store: &ProtectionStore) {
        if matches!(self.phase, Phase::Pending | Phase::Protected) {
            self.phase = Phase::Failed;
            self.actual_count = Some(0);
            self.error = Some("CANCELLED".into());
            return;
        }
        if self.phase != Phase::Committing {
            return;
        }
        self.phase = Phase::Review;
        self.actual_count = None;
        self.error = Some("PROTECTION_REVIEW_REQUIRED".into());
        let after = &self.intended_after;
        let Ok(current) = FileVersion::capture(Path::new(&self.target), &after.format.encoding)
        else {
            return;
        };
        if current.absent
            || current.entry_key() != self.before.entry_key()
            || current.resolved_parent != self.before.resolved_parent
            || current.name != self.before.name
        {
            return;
        }
        if current.content_digest == self.before.content_digest && current.len == self.before.len {
            self.phase = Phase::Unchanged;
            self.actual_count = Some(0);
            self.error = None;
        } else if current.content_digest == after.digest
            && current.len == after.len
            && Format::disk(&current) == after.format
            && self.copies_verified(store)
        {
            self.phase = Phase::Committed;
            self.actual_count = Some(self.selected_count);
            self.after = Some(current);
            self.error = None;
        }
    }

    fn hold(&self, copy: &ProtectionCopy, now: u64, active: bool) -> Option<&'static str> {
        if now < copy.expires_at {
            return None;
        }
        if active
            && matches!(
                self.phase,
                Phase::Pending | Phase::Protected | Phase::Committing
            )
        {
            return Some("committing");
        }
        if self.phase != Phase::Review {
            return None;
        }
        // 磁盘已有同样的字节时，此份不是唯一版本。取证失败则保守地保留。
        if FileVersion::capture(Path::new(&self.target), &self.before.encoding).is_ok_and(|v| {
            !v.absent && v.content_digest == copy.digest && v.len == copy.size as u64
        }) {
            None
        } else {
            Some("review")
        }
    }
}

/// 一条记录的准备与收尾。保护策略由命令层复核，本模块只接收已经限定的目标版本。
pub fn commit(
    store: &ProtectionStore,
    input: ChangeInput<'_>,
    clock: impl Fn() -> u64,
    cancelled: impl Fn() -> bool,
) -> Result<ChangeResult, ZiEditError> {
    if input.after.len() > private::DISK_LIMIT
        || input
            .edited
            .as_ref()
            .is_some_and(|(text, _)| text.len() > private::EDITED_LIMIT)
    {
        return Err(ZiEditError::TooLarge);
    }
    let path = Path::new(input.target);
    let created_at = clock();
    let expires_at = expires(created_at, input.days)?;
    let target_id = new_id()?;
    let operation_id = new_id()?;
    let mut operation = Operation {
        operation_id: operation_id.clone(),
        created_at,
        expires_at,
        targets: vec![Target {
            target_id: target_id.clone(),
            target: input.target.to_owned(),
            before: input.before.clone(),
            intended_after: Intended {
                digest: digest(input.after),
                len: input.after.len() as u64,
                format: input.format.clone(),
            },
            after: None,
            copies: vec![],
            phase: Phase::Pending,
            selected_count: 1,
            actual_count: None,
            committed_at: None,
            expires_at,
            error: None,
        }],
    };
    let unchanged = input.before.content_digest == operation.targets[0].intended_after.digest;
    let mut registered = false;
    let mut prepare = || -> Result<(), ZiEditError> {
        let original = read_original(path, input.before)?;
        // 先登记全部目标。每份副本落盘之前记录预定引用，避免中断后留下无法归属的文件。
        {
            let mut active = registry()?;
            operation.save(store, true)?;
            active.insert(operation_id.clone());
            registered = true;
        }
        let mut protect = |role: Role, format: Format, bytes: &[u8]| -> Result<(), ZiEditError> {
            let target = &mut operation.targets[0];
            target.plan_copy(&operation_id, role, format, bytes, clock(), input.days)?;
            operation.expires_at = operation.expires_at.max(target.expires_at);
            operation.save(store, false)?;
            let copy = operation.targets[0].copies.last().ok_or_else(failed)?;
            store.put(copy, bytes)
        };
        protect(Role::Disk, Format::disk(input.before), &original)?;
        if let Some((text, delimiter)) = &input.edited {
            protect(
                Role::Edited,
                Format::edited(text, delimiter.clone()),
                text.as_bytes(),
            )?;
        }
        operation.targets[0].phase = Phase::Protected;
        operation.save(store, false)?;
        if !operation.targets[0].copies_verified(store) {
            return Err(failed());
        }
        operation.targets[0].phase = Phase::Committing;
        operation.save(store, false)?;
        Ok(())
    };
    let result = if unchanged {
        (|| {
            input.before.verify(path, None)?;
            if cancelled() {
                return Err(error("CANCELLED"));
            }
            prepare()?;
            input.before.verify(path, None)?;
            if cancelled() {
                return Err(error("CANCELLED"));
            }
            Ok(CommitReceipt {
                version: input.before.clone(),
                cleanup_failed: false,
            })
        })()
    } else {
        WriteTarget::new(path, input.before.clone(), None)
            .with_output_encoding(&input.format.encoding)
            .commit(input.after, prepare, cancelled)
    };
    if !registered {
        return Err(result.err().unwrap_or_else(record_failed));
    }
    let target = &mut operation.targets[0];
    let mut uncertain = false;
    match &result {
        Ok(receipt) => {
            target.phase = if unchanged {
                Phase::Unchanged
            } else {
                Phase::Committed
            };
            target.actual_count = Some(u64::from(!unchanged));
            target.after = Some(receipt.version.clone());
            if !unchanged {
                target.committed_at = Some(clock());
            }
        }
        Err(e) if e.to_string().starts_with("WRITE_UNVERIFIED") => {
            target.phase = Phase::Review;
            target.error = Some("PROTECTION_REVIEW_REQUIRED".into());
            uncertain = true;
        }
        Err(e) => {
            target.phase = Phase::Failed;
            target.error = Some(
                match e.to_string().split([':', '\n']).next() {
                    Some("CANCELLED") => "CANCELLED",
                    Some("EXTERNAL_CHANGED") => "EXTERNAL_CHANGED",
                    Some("PROTECTION_RECORD_FAILED") => "PROTECTION_RECORD_FAILED",
                    _ => "PROTECTION_FAILED",
                }
                .into(),
            );
            target.actual_count = Some(0);
        }
    }
    let copy_ids = target
        .copies
        .iter()
        .map(|copy| copy.copy_id.clone())
        .collect();
    let mut active = registry()?;
    let saved = operation.save(store, false);
    active.remove(&operation_id);
    if uncertain || (saved.is_err() && result.is_ok()) {
        return Err(error("PROTECTION_REVIEW_REQUIRED"));
    }
    saved?;
    let mut errors = Vec::new();
    if maintain(store, &mut operation, clock(), false, &mut errors).is_err() {
        errors.push("PROTECTION_CLEANUP_FAILED".into());
    }
    Ok(ChangeResult {
        receipt: result?,
        operation_id,
        target_id,
        copy_ids,
        cleanup_failed: !errors.is_empty(),
    })
}

/// 提交期间账本由提交方独占。核对与清理共用登记锁，失败不更新原到期时间。
fn maintain(
    store: &ProtectionStore,
    op: &mut Operation,
    now: u64,
    active: bool,
    errors: &mut Vec<String>,
) -> Result<bool, ZiEditError> {
    if active {
        return Ok(true);
    }
    let original = op.clone();
    for target in &mut op.targets {
        target.reconcile(store);
        let mut kept = Vec::new();
        for copy in &target.copies {
            if copy.expires_at > now || target.hold(copy, now, false).is_some() {
                kept.push(copy.clone());
            } else if store.remove_copy(copy).is_err() {
                errors.push("PROTECTION_CLEANUP_FAILED".into());
                kept.push(copy.clone());
            }
        }
        target.copies = kept;
    }
    if op.expires_at <= now
        && op
            .targets
            .iter()
            .all(|t| t.copies.is_empty() && t.phase != Phase::Review)
    {
        if store
            .remove_record(&original.operation_id, &original.bytes()?)
            .is_err()
        {
            errors.push("PROTECTION_CLEANUP_FAILED".into());
        }
        return Ok(false);
    }
    if *op != original {
        op.save(store, false)?;
    }
    Ok(true)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProtectionItem {
    #[serde(flatten)]
    pub copy: ProtectionCopy,
    pub available: bool,
    pub hold_reason: Option<&'static str>,
    pub error: Option<String>,
    pub needs_review: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProtectionPage {
    pub items: Vec<ProtectionItem>,
    pub errors: Vec<String>,
    pub next_cursor: Option<usize>,
    pub protection_dir: String,
    pub needs_review: bool,
    pub has_warnings: bool,
}

#[derive(Debug, Default, Serialize)]
pub struct Maintenance {
    pub errors: Vec<String>,
}

fn scan(
    store: &ProtectionStore,
    operation_filter: Option<&str>,
    now: u64,
    errors: &mut Vec<String>,
    mut visit: impl FnMut(&Operation, bool),
) -> Result<(), ZiEditError> {
    let active = registry()?;
    let ids = match operation_filter {
        Some(id) if private::valid_id(id) => vec![id.to_owned()],
        Some(_) => return Err(unavailable()),
        None => store.ids()?,
    };
    for id in ids {
        let Ok(mut op) = Operation::read(store, &id) else {
            errors.push("PROTECTION_RECORD_FAILED".into());
            continue;
        };
        let running = active.contains(&id);
        match maintain(store, &mut op, now, running, errors) {
            Ok(true) => visit(&op, running),
            Ok(false) => {}
            Err(_) => errors.push("PROTECTION_RECORD_FAILED".into()),
        }
    }
    errors.sort_unstable();
    errors.dedup();
    Ok(())
}

pub fn list(
    store: &ProtectionStore,
    target: Option<&str>,
    operation: Option<&str>,
    cursor: usize,
    limit: usize,
    now: u64,
) -> Result<ProtectionPage, ZiEditError> {
    let mut errors = Vec::new();
    let mut items = Vec::new();
    scan(store, operation, now, &mut errors, |op, running| {
        for entry in &op.targets {
            if target.is_some_and(|path| entry.target != path) {
                continue;
            }
            for copy in &entry.copies {
                let hold = entry.hold(copy, now, running);
                items.push(ProtectionItem {
                    copy: copy.clone(),
                    available: now < copy.expires_at || hold.is_some(),
                    hold_reason: hold,
                    needs_review: entry.phase == Phase::Review,
                    error: entry.error.clone(),
                });
            }
        }
    })?;
    items.sort_unstable_by(|a, b| {
        b.copy
            .created_at
            .cmp(&a.copy.created_at)
            .then_with(|| a.copy.copy_id.cmp(&b.copy.copy_id))
    });
    let needs_review = items.iter().any(|i| i.needs_review);
    let has_warnings =
        needs_review || !errors.is_empty() || items.iter().any(|i| i.error.is_some());
    let end = cursor.saturating_add(limit.clamp(1, 100)).min(items.len());
    let next_cursor = (end < items.len()).then_some(end);
    let mut items: Vec<_> = items.drain(cursor.min(end)..end).collect();
    for item in &mut items {
        if item.available && store.get(&item.copy).is_err() {
            item.available = false;
            item.error = Some("PROTECTION_UNAVAILABLE".into());
        }
    }
    Ok(ProtectionPage {
        needs_review,
        has_warnings: has_warnings || items.iter().any(|i| !i.available),
        items,
        errors,
        next_cursor,
        protection_dir: crate::paths::display_path(&store.root),
    })
}

pub fn cleanup(store: &ProtectionStore, now: u64) -> Result<Maintenance, ZiEditError> {
    let mut result = Maintenance::default();
    scan(store, None, now, &mut result.errors, |_, _| {})?;
    Ok(result)
}

pub fn read_copy(
    store: &ProtectionStore,
    operation_id: &str,
    target_id: &str,
    copy_id: &str,
    now: u64,
) -> Result<(ProtectionCopy, Vec<u8>), ZiEditError> {
    let active = registry()?;
    let mut op = Operation::read(store, operation_id)?;
    let running = active.contains(operation_id);
    if !maintain(store, &mut op, now, running, &mut vec![])? {
        return Err(unavailable());
    }
    let target = op
        .targets
        .iter()
        .find(|t| t.target_id == target_id)
        .ok_or_else(unavailable)?;
    let copy = target
        .copies
        .iter()
        .find(|copy| copy.copy_id == copy_id)
        .ok_or_else(unavailable)?;
    if now >= copy.expires_at && target.hold(copy, now, running).is_none() {
        return Err(unavailable());
    }
    Ok((copy.clone(), store.get(copy)?))
}

/// 结束核对不会写目标。确认所依据的磁盘版已变化时，必须重新比较。
pub fn resolve(
    store: &ProtectionStore,
    operation_id: &str,
    target_id: &str,
    expected: &FileVersion,
    confirmed: bool,
    now: u64,
) -> Result<Maintenance, ZiEditError> {
    let active = registry()?;
    let mut result = Maintenance::default();
    if active.contains(operation_id) {
        return Err(error("PROTECTION_REVIEW_BLOCKED"));
    }
    let mut op = Operation::read(store, operation_id)?;
    let target = op
        .targets
        .iter_mut()
        .find(|t| t.target_id == target_id)
        .ok_or_else(unavailable)?;
    if target.phase != Phase::Review {
        return Err(error("PROTECTION_REVIEW_BLOCKED"));
    }
    if !confirmed {
        return Ok(result);
    }
    if &FileVersion::capture(Path::new(&target.target), &expected.encoding)? != expected {
        return Err(ZiEditError::ExternalChanged);
    }
    target.phase = Phase::Resolved;
    target.error = None;
    op.save(store, false)?;
    maintain(store, &mut op, now, false, &mut result.errors)?;
    Ok(result)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationSummary {
    pub operation_id: String,
    pub created_at: u64,
    pub expires_at: u64,
    pub target_count: usize,
    pub needs_review: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationTargetReport {
    pub target_id: String,
    pub target: String,
    pub phase: String,
    pub selected_count: u64,
    pub actual_count: Option<u64>,
    pub committed_at: Option<u64>,
    pub expires_at: u64,
    pub error: Option<String>,
    pub copy_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationReport {
    pub operation_id: String,
    pub created_at: u64,
    pub expires_at: u64,
    pub targets: Vec<OperationTargetReport>,
}

/// 枚举当前用户可查的最近操作记录（重启后无需用户记住编号）。
pub fn list_operations(
    store: &ProtectionStore,
    now: u64,
) -> Result<Vec<OperationSummary>, ZiEditError> {
    let mut errors = Vec::new();
    let mut out = Vec::new();
    scan(store, None, now, &mut errors, |op, _| {
        out.push(OperationSummary {
            operation_id: op.operation_id.clone(),
            created_at: op.created_at,
            expires_at: op.expires_at,
            target_count: op.targets.len(),
            needs_review: op.targets.iter().any(|t| t.phase == Phase::Review),
        });
    })?;
    out.sort_unstable_by_key(|a| std::cmp::Reverse(a.created_at));
    Ok(out)
}

/// 查询某次操作的逐目标完整报告（含未执行、已提交、失败与待核对状态）。
pub fn report_operation(
    store: &ProtectionStore,
    operation_id: &str,
    now: u64,
) -> Result<OperationReport, ZiEditError> {
    let mut found: Option<OperationReport> = None;
    let mut errors = Vec::new();
    scan(store, Some(operation_id), now, &mut errors, |op, _| {
        found = Some(OperationReport {
            operation_id: op.operation_id.clone(),
            created_at: op.created_at,
            expires_at: op.expires_at,
            targets: op
                .targets
                .iter()
                .map(|t| OperationTargetReport {
                    target_id: t.target_id.clone(),
                    target: t.target.clone(),
                    phase: format!("{:?}", t.phase).to_lowercase(),
                    selected_count: t.selected_count,
                    actual_count: t.actual_count,
                    committed_at: t.committed_at,
                    expires_at: t.expires_at,
                    error: t.error.clone(),
                    copy_ids: t.copies.iter().map(|c| c.copy_id.clone()).collect(),
                })
                .collect(),
        });
    })?;
    found.ok_or_else(unavailable)
}

/// 回退某个目标至操作前的保护副本：先检查磁盘是否仍是当时写入版本（第三种内容转比较，绝不覆盖），
/// 再作为一次独立的新操作先行保护并原子写回。
pub fn revert_target(
    store: &ProtectionStore,
    operation_id: &str,
    target_id: &str,
    days: u64,
    clock: impl Fn() -> u64,
) -> Result<ChangeResult, ZiEditError> {
    let now = clock();
    let op = Operation::read(store, operation_id)?;
    let target = op
        .targets
        .iter()
        .find(|t| t.target_id == target_id)
        .ok_or_else(unavailable)?;
    let disk_copy = target
        .copies
        .iter()
        .find(|c| c.role == Role::Disk)
        .ok_or_else(unavailable)?;
    if now >= disk_copy.expires_at {
        return Err(error("PROTECTION_EXPIRED"));
    }
    let orig_bytes = store.get(disk_copy)?;
    let current = FileVersion::capture(Path::new(&target.target), &target.before.encoding)?;
    if let Some(ref committed_after) = target.after
        && current.content_digest != committed_after.content_digest
    {
        // 原件在提交后又被外部改过（第三种内容），禁止自动覆盖，交用户比较。
        return Err(ZiEditError::ExternalChanged);
    }
    let format = Format::disk(&target.before);
    commit(
        store,
        ChangeInput {
            target: &target.target,
            before: &current,
            after: &orig_bytes,
            format: &format,
            edited: None,
            days,
        },
        clock,
        || false,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ziedit-change-{tag}-{}-{}",
            std::process::id(),
            new_id().unwrap()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn expired_committing_and_review_copies_hold_until_resolved_and_cleanup_retries() {
        let root = temp_dir("hold");
        let target_path = root.join("note.txt");
        let store = ProtectionStore::new(&root);
        let start = 1_700_000_000_000_u64;
        let orig = b"disk-original";
        let third = b"external-third-version";
        fs::write(&target_path, orig).unwrap();
        let before = FileVersion::capture(&target_path, "UTF-8").unwrap();
        let format = Format::disk(&before);

        // 先正常创建一次操作及副本，再模拟提交中与待核对两种暂留态。
        let res = commit(
            &store,
            ChangeInput {
                target: target_path.to_str().unwrap(),
                before: &before,
                after: b"intended-after",
                format: &format,
                edited: Some(("unsaved-edit", None)),
                days: private::DEFAULT_DAYS,
            },
            || start,
            || false,
        )
        .unwrap();

        let after_expiry = start + private::DEFAULT_DAYS * private::DAY_MS;
        let mut op = Operation::read(&store, &res.operation_id).unwrap();
        // 1) 提交中且活动登记在列：到期仍暂留，hold_reason = "committing"。
        op.targets[0].phase = Phase::Committing;
        op.targets[0].error = None;
        op.save(&store, false).unwrap();
        {
            let mut active = registry().unwrap();
            active.insert(res.operation_id.clone());
        }
        let committing_page = list(&store, None, None, 0, 20, after_expiry).unwrap();
        assert_eq!(committing_page.items.len(), 2);
        assert!(
            committing_page
                .items
                .iter()
                .all(|i| i.available && i.hold_reason == Some("committing"))
        );
        {
            let mut active = registry().unwrap();
            active.remove(&res.operation_id);
        }

        // 2) 重启核对遇到第三种磁盘内容：转入 Phase::Review，唯一副本到期仍暂留。
        fs::write(&target_path, third).unwrap();
        let review_page = list(&store, None, None, 0, 20, after_expiry).unwrap();
        assert!(review_page.needs_review);
        assert_eq!(review_page.items.len(), 2);
        assert!(
            review_page
                .items
                .iter()
                .all(|i| i.available && i.hold_reason == Some("review"))
        );
        // 目标未被自动覆盖。
        assert_eq!(fs::read(&target_path).unwrap(), third);

        // 3) 取消核对不解除暂留、不删除副本；磁盘版本已变时也拒绝结束。
        let third_ver = FileVersion::capture(&target_path, "UTF-8").unwrap();
        resolve(
            &store,
            &res.operation_id,
            &res.target_id,
            &third_ver,
            false,
            after_expiry,
        )
        .unwrap();
        assert_eq!(
            list(&store, None, None, 0, 20, after_expiry)
                .unwrap()
                .items
                .len(),
            2
        );
        assert!(
            resolve(
                &store,
                &res.operation_id,
                &res.target_id,
                &before,
                true,
                after_expiry
            )
            .is_err()
        );

        // 4) 篡改其中一份待清理副本使校验/删除失败，验证解除暂留后报 cleanup error 且恢复后重试可清净。
        let copy_path = store.root.join(format!("{}.copy", res.copy_ids[0]));
        let saved_copy_bytes = fs::read(&copy_path).unwrap();
        fs::write(&copy_path, b"corrupted-blocker").unwrap();
        let resolved = resolve(
            &store,
            &res.operation_id,
            &res.target_id,
            &third_ver,
            true,
            after_expiry,
        )
        .unwrap();
        assert!(
            resolved
                .errors
                .contains(&"PROTECTION_CLEANUP_FAILED".to_string())
        );
        assert_eq!(fs::read(&target_path).unwrap(), third);

        // 恢复原副本文件后重试清理，过期副本与记录全部清除。
        fs::write(&copy_path, saved_copy_bytes).unwrap();
        let retried = cleanup(&store, after_expiry).unwrap();
        assert!(retried.errors.is_empty());
        assert!(
            list(&store, None, None, 0, 20, after_expiry)
                .unwrap()
                .items
                .is_empty()
        );
        assert!(store.ids().unwrap().is_empty());

        fs::remove_dir_all(root).unwrap();
    }
}
