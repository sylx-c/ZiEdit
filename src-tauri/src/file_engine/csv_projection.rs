//! csv_projection —— 按完整逻辑记录的稳定排序、组合筛选、分页与视图顺序导出。
//! 原件保存仍按原始记录号；视图投影只维护原记录号排列，不改动未选字段和原字节。

use super::version::FileVersion;
use crate::error::ZiEditError;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufWriter, Write};
use std::path::Path;
use std::sync::Mutex;

pub const PROJECTION_CAP: usize = 8;
pub const MAX_PROJECTED_RECORDS: usize = 200_000;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SortKind {
    Text,
    Numeric,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SortDir {
    Asc,
    Desc,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SortSpec {
    pub col: usize,
    pub kind: SortKind,
    pub dir: SortDir,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum FilterOp {
    Eq,
    Contains,
    Empty,
    NumericRange,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FilterCondition {
    pub col: usize,
    pub op: FilterOp,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default)]
    pub min: Option<f64>,
    #[serde(default)]
    pub max: Option<f64>,
    #[serde(default)]
    pub case_sensitive: bool,
}

/// 一条已确认逻辑记录（保留原始 1 起记录号，编辑和导出永远映射回原号）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectedRecord {
    pub no: u64,
    pub cells: Vec<String>,
    /// 该记录对应原始字节文本（不含行尾），导出时用于未改动记录保真。
    #[serde(skip_serializing)]
    pub raw_line: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CsvProjectionSummary {
    pub view_id: String,
    pub base_key: String,
    pub patch_revision: u64,
    pub has_header: bool,
    pub total: usize,
    pub matched: usize,
    pub complete: bool,
    pub header: Option<ProjectedRecord>,
    pub row_order_preview: Vec<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CsvProjectionPage {
    pub view_id: String,
    pub patch_revision: u64,
    pub total: usize,
    pub matched: usize,
    pub complete: bool,
    pub records: Vec<ProjectedRecord>,
}

#[derive(Debug, Clone)]
pub struct ProjectionBuildInput {
    pub base_key: String,
    pub delimiter: char,
    pub encoding: String,
    pub bom: Vec<u8>,
    pub default_eol: String,
    pub patch_revision: u64,
    pub has_header: bool,
    pub sort: Option<SortSpec>,
    pub filters: Vec<FilterCondition>,
    pub records: Vec<ProjectedRecord>,
    pub complete: bool,
}

#[derive(Debug, Clone)]
struct StoredProjection {
    view_id: String,
    delimiter: char,
    encoding: String,
    bom: Vec<u8>,
    default_eol: String,
    patch_revision: u64,
    total: usize,
    complete: bool,
    header: Option<ProjectedRecord>,
    records_by_no: HashMap<u64, ProjectedRecord>,
    row_order: Vec<u64>,
}

fn cell_at(rec: &ProjectedRecord, col: usize) -> &str {
    rec.cells.get(col).map(String::as_str).unwrap_or("")
}

fn parse_finite_number(s: &str) -> Option<f64> {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return None;
    }
    trimmed.parse::<f64>().ok().filter(|v| v.is_finite())
}

fn matches_filter(rec: &ProjectedRecord, cond: &FilterCondition) -> bool {
    let raw = cell_at(rec, cond.col);
    match cond.op {
        FilterOp::Empty => raw.trim().is_empty(),
        FilterOp::Eq => {
            let want = cond.value.as_deref().unwrap_or("");
            if cond.case_sensitive {
                raw == want
            } else {
                raw.to_lowercase() == want.to_lowercase()
            }
        }
        FilterOp::Contains => {
            let want = cond.value.as_deref().unwrap_or("");
            if want.is_empty() {
                true
            } else if cond.case_sensitive {
                raw.contains(want)
            } else {
                raw.to_lowercase().contains(&want.to_lowercase())
            }
        }
        FilterOp::NumericRange => {
            let Some(v) = parse_finite_number(raw) else {
                return false;
            };
            if let Some(min) = cond.min
                && v < min
            {
                return false;
            }
            if let Some(max) = cond.max
                && v > max
            {
                return false;
            }
            true
        }
    }
}

/// 纯函数：执行组合筛选与稳定排序，返回表头与原记录号顺序（空值、非数值排在数值之后）。
pub fn project_records(
    records: &[ProjectedRecord],
    has_header: bool,
    filters: &[FilterCondition],
    sort: Option<&SortSpec>,
) -> (Option<ProjectedRecord>, Vec<u64>) {
    let (header, data) = if has_header {
        (records.first().cloned(), records.get(1..).unwrap_or(&[]))
    } else {
        (None, records)
    };
    let mut selected: Vec<&ProjectedRecord> = data
        .iter()
        .filter(|rec| filters.iter().all(|f| matches_filter(rec, f)))
        .collect();

    if let Some(spec) = sort {
        selected.sort_by(|a, b| {
            let av = cell_at(a, spec.col);
            let bv = cell_at(b, spec.col);
            let ord = match spec.kind {
                SortKind::Text => match spec.dir {
                    SortDir::Asc => av.cmp(bv),
                    SortDir::Desc => bv.cmp(av),
                },
                SortKind::Numeric => {
                    // 排名分组：0 = 有限数值，1 = 空值，2 = 非数值（升降序下空值与非数值都在数值之后）。
                    let bucket = |s: &str| -> (u8, Option<f64>) {
                        if s.trim().is_empty() {
                            (1, None)
                        } else if let Some(n) = parse_finite_number(s) {
                            (0, Some(n))
                        } else {
                            (2, None)
                        }
                    };
                    let (ga, na) = bucket(av);
                    let (gb, nb) = bucket(bv);
                    if ga != gb {
                        ga.cmp(&gb)
                    } else if let (Some(x), Some(y)) = (na, nb) {
                        let c = x.total_cmp(&y);
                        if spec.dir == SortDir::Asc {
                            c
                        } else {
                            c.reverse()
                        }
                    } else {
                        std::cmp::Ordering::Equal
                    }
                }
            };
            ord.then_with(|| a.no.cmp(&b.no))
        });
    }
    (header, selected.into_iter().map(|r| r.no).collect())
}

/// 将 CSV/TSV 字段安全序列化回一行文本（必要时加引号并转义双引号，保留前导零）。
pub fn format_csv_cell(cell: &str, delim: char) -> String {
    if cell.contains(delim) || cell.contains('"') || cell.contains('\n') || cell.contains('\r') {
        format!("\"{}\"", cell.replace('"', "\"\""))
    } else {
        cell.to_owned()
    }
}

/// 按给定投影导出到新文件，拒绝覆盖原件别名或导出不完整投影。
fn export_projected_to_file(
    proj: &StoredProjection,
    output_path: &Path,
    source_path: Option<&Path>,
    include_header: bool,
    overwrite: bool,
) -> Result<u64, ZiEditError> {
    if !proj.complete {
        return Err(ZiEditError::Msg("CSV_PROJECTION_INCOMPLETE".into()));
    }
    let validated_output = crate::paths::validate_user_output_target(output_path, false)?;
    let output_path = validated_output.as_path();
    if let Some(src) = source_path {
        let ver = FileVersion::capture(output_path, &proj.encoding)?;
        ver.reject_alias(src)?;
    }
    if !overwrite && output_path.exists() {
        return Err(ZiEditError::Msg("TARGET_EXISTS".into()));
    }
    let temp_name = format!(
        ".{}.{}.ziedit-csv.tmp",
        output_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("export"),
        super::protection::new_id()?
    );
    let temp_path = output_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
        .join(temp_name);
    let mut rows: Vec<&ProjectedRecord> = Vec::with_capacity(proj.row_order.len() + 1);
    if include_header && let Some(ref h) = proj.header {
        rows.push(h);
    }
    for no in &proj.row_order {
        if let Some(rec) = proj.records_by_no.get(no) {
            rows.push(rec);
        }
    }

    let result = (|| -> Result<u64, ZiEditError> {
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp_path)?;
        let mut writer = BufWriter::new(file);
        if !proj.bom.is_empty() {
            writer.write_all(&proj.bom)?;
        }
        let mut text = String::new();
        for rec in &rows {
            let line = if !rec.raw_line.is_empty() {
                rec.raw_line.clone()
            } else {
                rec.cells
                    .iter()
                    .map(|c| format_csv_cell(c, proj.delimiter))
                    .collect::<Vec<_>>()
                    .join(&proj.delimiter.to_string())
            };
            text.push_str(&line);
            // 移到中间的原末行若无尾换行，必须补齐行尾防止和下一条记录粘连。
            text.push_str(&proj.default_eol);
        }
        let enc_bytes = match proj.encoding.to_ascii_uppercase().as_str() {
            "UTF-16LE" => text
                .encode_utf16()
                .flat_map(u16::to_le_bytes)
                .collect::<Vec<u8>>(),
            "UTF-16BE" => text
                .encode_utf16()
                .flat_map(u16::to_be_bytes)
                .collect::<Vec<u8>>(),
            _ => {
                let enc = encoding_rs::Encoding::for_label(proj.encoding.as_bytes())
                    .unwrap_or(encoding_rs::UTF_8);
                let (cow, _, _) = enc.encode(&text);
                cow.into_owned()
            }
        };
        writer.write_all(&enc_bytes)?;
        writer.flush()?;
        let file = writer
            .into_inner()
            .map_err(|e| ZiEditError::Io(e.into_error()))?;
        file.sync_all()?;
        drop(file);
        crate::store::atomic_replace_file(&temp_path, output_path, overwrite).map_err(|e| {
            if !overwrite && e.kind() == io::ErrorKind::AlreadyExists {
                ZiEditError::Msg("TARGET_EXISTS".into())
            } else {
                ZiEditError::Io(e)
            }
        })?;
        Ok(rows.len() as u64)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp_path);
    }
    let _ = File::open(output_path);
    result
}

#[derive(Default)]
pub struct CsvProjectionRegistry {
    views: Mutex<HashMap<String, StoredProjection>>,
}

impl CsvProjectionRegistry {
    pub fn create(&self, input: ProjectionBuildInput) -> Result<CsvProjectionSummary, ZiEditError> {
        if input.records.len() > MAX_PROJECTED_RECORDS {
            return Err(ZiEditError::Msg("CSV_PROJECTION_LIMIT".into()));
        }
        let view_id = super::protection::new_id()?;
        let (header, row_order) = project_records(
            &input.records,
            input.has_header,
            &input.filters,
            input.sort.as_ref(),
        );
        let total = if input.has_header {
            input.records.len().saturating_sub(1)
        } else {
            input.records.len()
        };
        let matched = row_order.len();
        let preview: Vec<u64> = row_order.iter().take(100).copied().collect();
        let records_by_no: HashMap<u64, ProjectedRecord> =
            input.records.into_iter().map(|r| (r.no, r)).collect();
        let stored = StoredProjection {
            view_id: view_id.clone(),
            delimiter: input.delimiter,
            encoding: input.encoding,
            bom: input.bom,
            default_eol: if input.default_eol.is_empty() {
                "\n".into()
            } else {
                input.default_eol
            },
            patch_revision: input.patch_revision,
            total,
            complete: input.complete,
            header: header.clone(),
            records_by_no,
            row_order,
        };
        let mut map = self
            .views
            .lock()
            .map_err(|_| ZiEditError::Msg("CSV_PROJECTION_LOCK".into()))?;
        if map.len() >= PROJECTION_CAP
            && let Some(oldest) = map.keys().next().cloned()
        {
            map.remove(&oldest);
        }
        map.insert(view_id.clone(), stored);
        Ok(CsvProjectionSummary {
            view_id,
            base_key: input.base_key,
            patch_revision: input.patch_revision,
            has_header: input.has_header,
            total,
            matched,
            complete: input.complete,
            header,
            row_order_preview: preview,
        })
    }

    pub fn page(
        &self,
        view_id: &str,
        expected_patch_revision: u64,
        offset: usize,
        limit: usize,
    ) -> Result<CsvProjectionPage, ZiEditError> {
        let map = self
            .views
            .lock()
            .map_err(|_| ZiEditError::Msg("CSV_PROJECTION_LOCK".into()))?;
        let proj = map
            .get(view_id)
            .ok_or_else(|| ZiEditError::Msg("CSV_PROJECTION_EXPIRED".into()))?;
        if proj.patch_revision != expected_patch_revision {
            return Err(ZiEditError::Msg("CSV_PROJECTION_STALE".into()));
        }
        let end = offset
            .saturating_add(limit.clamp(1, 500))
            .min(proj.row_order.len());
        let records = proj.row_order[offset.min(end)..end]
            .iter()
            .filter_map(|no| proj.records_by_no.get(no).cloned())
            .collect();
        Ok(CsvProjectionPage {
            view_id: proj.view_id.clone(),
            patch_revision: proj.patch_revision,
            total: proj.total,
            matched: proj.row_order.len(),
            complete: proj.complete,
            records,
        })
    }

    pub fn export(
        &self,
        view_id: &str,
        expected_patch_revision: u64,
        output_path: &Path,
        source_path: Option<&Path>,
        include_header: bool,
        overwrite: bool,
    ) -> Result<u64, ZiEditError> {
        let proj = {
            let map = self
                .views
                .lock()
                .map_err(|_| ZiEditError::Msg("CSV_PROJECTION_LOCK".into()))?;
            map.get(view_id)
                .ok_or_else(|| ZiEditError::Msg("CSV_PROJECTION_EXPIRED".into()))?
                .clone()
        };
        if proj.patch_revision != expected_patch_revision {
            return Err(ZiEditError::Msg("CSV_PROJECTION_STALE".into()));
        }
        export_projected_to_file(&proj, output_path, source_path, include_header, overwrite)
    }

    pub fn drop_view(&self, view_id: &str) -> Result<(), ZiEditError> {
        self.views
            .lock()
            .map_err(|_| ZiEditError::Msg("CSV_PROJECTION_LOCK".into()))?
            .remove(view_id);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rec(no: u64, cells: &[&str]) -> ProjectedRecord {
        ProjectedRecord {
            no,
            cells: cells.iter().map(|s| (*s).to_owned()).collect(),
            raw_line: String::new(),
        }
    }

    #[test]
    fn stable_numeric_sort_filter_intersection_and_export_preserve_leading_zeros_and_quotes() {
        let records = vec![
            rec(1, &["id", "score", "memo"]),
            rec(2, &["001", "10", "a\nb"]),
            rec(3, &["002", "", "empty"]),
            rec(4, &["003", "2", "dup"]),
            rec(5, &["004", "2", "dup2"]),
            rec(6, &["005", "N/A", "text"]),
        ];
        // 数值升序：2(首), 2(次), 10, 空值, 非数值
        let (header, order) = project_records(
            &records,
            true,
            &[],
            Some(&SortSpec {
                col: 1,
                kind: SortKind::Numeric,
                dir: SortDir::Asc,
            }),
        );
        assert_eq!(header.unwrap().no, 1);
        assert_eq!(order, vec![4, 5, 2, 3, 6]);

        // 数值降序：10, 2(原序4), 2(原序5), 空值(3), 非数值(6)
        let (_, desc) = project_records(
            &records,
            true,
            &[],
            Some(&SortSpec {
                col: 1,
                kind: SortKind::Numeric,
                dir: SortDir::Desc,
            }),
        );
        assert_eq!(desc, vec![2, 4, 5, 3, 6]);

        // 组合筛选：score 包含 "2" 且 memo 包含 "dup2" → 只有记录 5
        let (_, filtered) = project_records(
            &records,
            true,
            &[
                FilterCondition {
                    col: 1,
                    op: FilterOp::Contains,
                    value: Some("2".into()),
                    min: None,
                    max: None,
                    case_sensitive: false,
                },
                FilterCondition {
                    col: 2,
                    op: FilterOp::Eq,
                    value: Some("dup2".into()),
                    min: None,
                    max: None,
                    case_sensitive: true,
                },
            ],
            None,
        );
        assert_eq!(filtered, vec![5]);

        // 导出视图：保留前导零、引号与跨行字段，并拒绝覆盖原件
        let reg = CsvProjectionRegistry::default();
        let summary = reg
            .create(ProjectionBuildInput {
                base_key: "sample.csv".into(),
                delimiter: ',',
                encoding: "UTF-8".into(),
                bom: vec![],
                default_eol: "\r\n".into(),
                patch_revision: 7,
                has_header: true,
                sort: Some(SortSpec {
                    col: 1,
                    kind: SortKind::Numeric,
                    dir: SortDir::Asc,
                }),
                filters: vec![],
                records,
                complete: true,
            })
            .unwrap();
        assert_eq!(summary.matched, 5);
        assert!(reg.page(&summary.view_id, 6, 0, 10).is_err()); // 过期 revision

        let dir = std::env::temp_dir().join(format!(
            "ziedit-csv-proj-{}-{}",
            std::process::id(),
            super::super::protection::new_id().unwrap()
        ));
        fs::create_dir_all(&dir).unwrap();
        let src = dir.join("orig.csv");
        let out = dir.join("view.csv");
        fs::write(&src, b"orig").unwrap();
        assert!(
            reg.export(&summary.view_id, 7, &src, Some(&src), true, true)
                .is_err()
        );
        let written = reg
            .export(&summary.view_id, 7, &out, Some(&src), true, false)
            .unwrap();
        assert_eq!(written, 6);
        let text = fs::read_to_string(&out).unwrap();
        assert!(text.contains("001,10,\"a\nb\""));
        assert!(text.starts_with("id,score,memo\r\n003,2,dup\r\n004,2,dup2\r\n"));
        assert_eq!(fs::read(&src).unwrap(), b"orig");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn export_rejects_symlink_target_and_preserves_existing_on_failure() {
        let dir = crate::paths::storage_test_dir("csv-proj-safety");
        let reg = CsvProjectionRegistry::default();
        let summary = reg
            .create(ProjectionBuildInput {
                base_key: "sample.csv".into(),
                delimiter: ',',
                encoding: "UTF-8".into(),
                bom: vec![],
                default_eol: "\n".into(),
                patch_revision: 1,
                has_header: true,
                sort: None,
                filters: vec![],
                records: vec![rec(1, &["a", "b"]), rec(2, &["1", "2"])],
                complete: true,
            })
            .unwrap();

        let existing = dir.join("existing.csv");
        fs::write(&existing, b"keep-me").unwrap();
        let err = reg
            .export(&summary.view_id, 1, &existing, None, true, false)
            .unwrap_err();
        assert_eq!(err.to_string(), "TARGET_EXISTS");
        assert_eq!(fs::read(&existing).unwrap(), b"keep-me");

        // 符号链接目标拒绝穿透覆盖。
        let real_target = dir.join("real.csv");
        fs::write(&real_target, b"secret-real").unwrap();
        let link = dir.join("link.csv");
        let linked = {
            #[cfg(windows)]
            {
                std::os::windows::fs::symlink_file(&real_target, &link).is_ok()
            }
            #[cfg(unix)]
            {
                std::os::unix::fs::symlink(&real_target, &link).is_ok()
            }
            #[cfg(not(any(windows, unix)))]
            {
                false
            }
        };
        if linked {
            let err = reg
                .export(&summary.view_id, 1, &link, None, true, true)
                .unwrap_err();
            assert_eq!(err.code(), Some("SYMLINK_TARGET_REJECTED"));
            assert_eq!(fs::read(&real_target).unwrap(), b"secret-real");
        }

        fs::remove_dir_all(&dir).unwrap();
    }
}
