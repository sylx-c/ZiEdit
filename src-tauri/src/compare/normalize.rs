use super::*;

/// 行尾类型：前 64KiB 采样统计行尾；混合→"MIX"；无换行→"-"。
/// 与 bom_of 同为有界前缀读，不整读文件（分块红线）。字节统计与冻结对比共用同一份判定
/// （`snapshot::eol_of_bytes`）：带 BOM 的 UTF-16 / UTF-32 按码元还原后统计，不会把 CRLF 拆成 CR + LF。
pub fn eol_of(path: &Path) -> &'static str {
    use std::io::Read as _;
    let mut f = match File::open(path) {
        Ok(f) => f,
        Err(_) => return "-",
    };
    let mut buf = [0u8; 65536];
    let n = f.read(&mut buf).unwrap_or(0);
    snapshot::eol_of_bytes(&buf[..n])
}

/// 文件头部 BOM 探测（BOM 差异判定）
pub fn bom_of(path: &Path) -> &'static str {
    use std::io::Read as _;
    let mut f = File::open(path).ok();
    let mut head = [0u8; 4];
    // 只含 BOM 的文件（2 / 3 字节）读不满 4 字节：按实际读到的长度判定
    let n = f.as_mut().and_then(|f| f.read(&mut head).ok()).unwrap_or(0);
    match &head[..n] {
        [0xEF, 0xBB, 0xBF, ..] => "UTF-8",
        [0xFF, 0xFE, 0x00, 0x00] | [0x00, 0x00, 0xFE, 0xFF] => "UTF-32",
        [0xFF, 0xFE, ..] => "UTF-16LE",
        [0xFE, 0xFF, ..] => "UTF-16BE",
        _ => "",
    }
}

// ---- 规范化另存 ----

/// 规范化选项
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NormalizeOpts {
    #[serde(default)]
    pub strip_bom: bool,
    #[serde(default)]
    pub nfc: bool,
    #[serde(default)]
    pub newline: Option<String>, // Some("LF"|"CRLF"|"CR")
    #[serde(default)]
    pub full_to_half: bool,
}

/// 文本规范化（纯函数，单测覆盖）。
/// 单趟扫描：流式规范化（NFKC/NFC 迭代器逐字符产出）→ 行尾状态机
/// （`\r\n` 与 lone `\r` 归一为一个行界再按目标行尾输出），避免最坏 5 份全文本
/// 拷贝的链式 replace/collect。输出与旧版逐字节一致（`normalize_single_pass_matches_legacy`
/// 单测锁定）；`\r`/`\n` 不参与 NFC/NFKC 的组合分解，规范化与行尾转换先后可交换。
pub fn normalize_text(text: &str, opts: &NormalizeOpts) -> String {
    use unicode_normalization::UnicodeNormalization;
    let nl = opts.newline.as_deref();
    let push_break = |out: &mut String| match nl {
        Some("CRLF") => out.push_str("\r\n"),
        Some("CR") => out.push('\r'),
        _ => out.push('\n'),
    };
    let norm: Box<dyn Iterator<Item = char> + '_> = match (opts.full_to_half, opts.nfc) {
        (true, false) => Box::new(text.chars().nfkc()),
        (false, true) => Box::new(text.chars().nfc()),
        (true, true) => Box::new(text.chars().nfkc().nfc()),
        (false, false) => Box::new(text.chars()),
    };
    if nl.is_none() {
        return norm.collect();
    }
    let mut out = String::with_capacity(text.len());
    // 上一字符是 \r：与下一字符联合判定（\r\n 只切一次；lone \r 也是一个行界）
    let mut pending_cr = false;
    for ch in norm {
        match ch {
            '\r' => {
                if pending_cr {
                    // 连续 lone \r：前一个是独立行界
                    push_break(&mut out);
                }
                pending_cr = true;
            }
            '\n' => {
                pending_cr = false;
                push_break(&mut out);
            }
            c => {
                if pending_cr {
                    pending_cr = false;
                    push_break(&mut out);
                }
                out.push(c);
            }
        }
    }
    if pending_cr {
        push_break(&mut out);
    }
    out
}
