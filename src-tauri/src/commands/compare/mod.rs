//! commands/compare —— 深度对比命令薄层（架构编码约定：只做参数校验与转发）

mod detail;
mod normalize;
mod office;
mod search;
mod snapshot;
#[cfg(test)]
mod tests_office;
#[cfg(test)]
mod tests_text;
mod text;

pub use detail::*;
pub use normalize::*;
pub use office::*;
pub use search::*;
pub use snapshot::*;
pub(crate) use text::compare_open_text;

use serde::Serialize;

use crate::commands::ooxml::{self, KIND_DOCX_BASE, KIND_DOCX_EXTENDED, OoxmlRegistry};
use crate::compare::{self, detect, office::OfficeKind};
use crate::encoding;
use crate::error::ZiEditError;
use crate::ooxml::docx;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::Manager;

/// 文件对比元信息
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileMeta {
    pub path: String,
    pub encoding: String,
    pub bom: &'static str,
    /// 行尾类型：LF/CRLF/CR/MIX/-
    pub eol: &'static str,
    pub lines: u64,
    pub len: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompareResult {
    pub binary: bool,
    pub input_state: compare::InputState,
    pub blocks: Vec<compare::Block>,
    pub meta_a: FileMeta,
    pub meta_b: FileMeta,
    /// 行哈希 diff 的行级"文本同/字节异"标记（块内 1 基行号 → encoding/eol）
    pub enc_marks_a: Vec<(u64, u8)>,
    pub enc_marks_b: Vec<(u64, u8)>,
    /// 降级为锚点块级对比
    pub degraded: bool,
    /// Office 投影侧标记（"docx"|"xlsx"；null=原始文本路径）。
    /// 投影侧的 encoding/bom/eol 无意义，前端隐藏徽标改示投影说明。
    pub office_a: Option<&'static str>,
    pub office_b: Option<&'static str>,
    /// 任一 docx 侧含修订标记（对比口径=接受修订后终态，头部如实告知）
    pub revisions: bool,
    /// PDF 侧：PDF 对比暂不支持——文本层常为空，空对空
    /// 会误报 0 差异；诚实提示改用导出的文本/PDF 查看源文件，不出噪声 diff。
    pub pdf_unsupported: bool,
}

fn meta_of(path: &str, enc: &str, lines: u64) -> std::io::Result<FileMeta> {
    let p = PathBuf::from(path);
    let len = std::fs::metadata(&p)?.len();
    Ok(FileMeta {
        path: path.into(),
        encoding: enc.into(),
        bom: compare::bom_of(&p),
        eol: compare::eol_of(&p),
        lines,
        len,
    })
}
fn enc_name_of(path: &str) -> Result<String, ZiEditError> {
    let p = PathBuf::from(path);
    // 探测走 (path,len,mtime) 进程内缓存：compare_open/compare_detail
    // 每次调用各探测两侧文件，不再每次调用重读头尾采样 ×2
    let info = encoding::detect_cached(&p)
        .map_err(|e| ZiEditError::ctx("Encoding detection failed", e))?;
    Ok(info.name)
}

/// 对比文本路径不支持 UTF-32：行界按 encoding_rs 身份判定（[`compare::line_codec_of`]），
/// UTF-32 没有 encoding_rs 身份会落进字节路径按 `0x0A` 字节切行——第二行起错位乱码、
/// 搜索不命中。显式拒绝（哨兵复用前端既有映射，展示为「不支持的编码」），不产出噪声对比。
fn reject_unsupported_encoding(enc: &str) -> Result<(), ZiEditError> {
    if enc.eq_ignore_ascii_case(encoding::UTF32LE) || enc.eq_ignore_ascii_case(encoding::UTF32BE) {
        return Err(ZiEditError::Msg(format!("Unsupported encoding: {enc}")));
    }
    Ok(())
}

/// 打开对比：流式行哈希 diff（超限降级为锚点块级）。
/// Office 投影分流：任一侧 docx/xlsx → 提取投影行序列再 diff，
/// 不再对原始 ZIP 字节做行哈希（deflate 噪声，同内容重存也全文标红）。
#[tauri::command]
pub async fn compare_open(
    app: tauri::AppHandle,
    a: String,
    b: String,
    // xlsx 投影公式模式：Some(true) 投影公式原文；缺省=显示值。
    // 可选参数向后兼容——既有调用不传即维持值投影。
    formula: Option<bool>,
    // docx 扩围模式：Some(true) 投影附加页眉脚/脚注/批注段与标题前缀。
    extended: Option<bool>,
) -> Result<CompareResult, ZiEditError> {
    crate::paths::reject_device_path(&a)?;
    crate::paths::reject_device_path(&b)?;
    let formula = formula.unwrap_or(false);
    let extended = extended.unwrap_or(false);
    // 行哈希 diff / 编码探测 / 元信息读取均为阻塞 IO+CPU，移阻塞线程不冻结异步运行时（照 misc.rs 范例）。
    tauri::async_runtime::spawn_blocking(move || {
        let pa = PathBuf::from(&a);
        let pb = PathBuf::from(&b);
        let input_state = compare::input_state(&pa, &pb)?;
        let kind_a = compare::office::office_kind(&pa);
        let kind_b = compare::office::office_kind(&pb);
        if kind_a.is_some() || kind_b.is_some() {
            let registry = app.state::<OoxmlRegistry>();
            return compare_open_office(
                &registry,
                &a,
                &b,
                kind_a,
                kind_b,
                input_state,
                formula,
                extended,
            );
        }
        compare_open_text(&a, &b, input_state)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

#[cfg(test)]
const BOM32LE: [u8; 4] = [0xFF, 0xFE, 0x00, 0x00];

// ---- Office 投影对比（docx/xlsx 分流）----

#[cfg(test)]
fn docx_fixture(name: &str, mid: &str) -> String {
    let xml = format!(
        "<w:document xmlns:w='w'><w:p><w:r><w:t>alpha</w:t></w:r></w:p><w:p><w:r><w:t>{mid}</w:t></w:r></w:p><w:p><w:r><w:t>gamma</w:t></w:r></w:p></w:document>"
    );
    crate::ooxml::fixture(&[("word/document.xml", &xml)], name)
}
#[cfg(test)]
fn xlsx_fixture(name: &str, b2: &str) -> String {
    crate::ooxml::fixture(
        &[
            (
                "[Content_Types].xml",
                "<Types xmlns='http://schemas.openxmlformats.org/package/2006/content-types'><Default Extension='rels' ContentType='application/vnd.openxmlformats-package.relationships+xml'/><Default Extension='xml' ContentType='application/xml'/><Override PartName='/xl/workbook.xml' ContentType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml'/><Override PartName='/xl/worksheets/sheet1.xml' ContentType='application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml'/></Types>",
            ),
            (
                "_rels/.rels",
                "<Relationships xmlns='http://schemas.openxmlformats.org/package/2006/relationships'><Relationship Id='rId1' Type='http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument' Target='xl/workbook.xml'/></Relationships>",
            ),
            (
                "xl/workbook.xml",
                "<workbook xmlns:r='http://schemas.openxmlformats.org/officeDocument/2006/relationships'><sheets><sheet name='Data' r:id='r1'/></sheets></workbook>",
            ),
            (
                "xl/_rels/workbook.xml.rels",
                "<Relationships><Relationship Id='r1' Type='http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet' Target='worksheets/sheet1.xml'/></Relationships>",
            ),
            (
                "xl/sharedStrings.xml",
                &format!("<sst><si><t>h1</t></si><si><t>{b2}</t></si></sst>"),
            ),
            (
                "xl/worksheets/sheet1.xml",
                "<worksheet><sheetData><row r='1'><c r='A1' t='s'><v>0</v></c></row><row r='2'><c r='B2' t='s'><v>1</v></c></row></sheetData></worksheet>",
            ),
        ],
        name,
    )
}
#[cfg(test)]
fn temp_txt(name: &str, text: &str) -> String {
    let dir = std::env::temp_dir().join(format!("ZiEdit-cmp-office-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let p = dir.join(name);
    std::fs::write(&p, text).unwrap();
    p.to_string_lossy().into_owned()
}
#[cfg(test)]
fn temp_bin(name: &str, bytes: &[u8]) -> String {
    let dir = std::env::temp_dir().join(format!("ZiEdit-cmp-office-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let p = dir.join(name);
    std::fs::write(&p, bytes).unwrap();
    p.to_string_lossy().into_owned()
}
