use super::*;

/// 规范化预览行（另存前的修复 diff 预览）
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewLine {
    pub line: u64,
    pub before: String,
    pub after: String,
}

/// 规范化预览结果（有界载荷：计数 + ≤20 行样本，正文不整篇回传——分块红线）
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NormalizePreview {
    pub same: bool,
    pub changed: u64,
    pub added: u64,
    pub removed: u64,
    pub sample: Vec<PreviewLine>,
}

/// 规范化预览：按当前选项计算修复 diff 概要，不落盘。
/// 读取与限额口径同 normalize_save（≤100MB 有界读）。
#[tauri::command]
pub async fn normalize_preview(
    src: String,
    opts: compare::NormalizeOpts,
    encoding_name: Option<String>,
) -> Result<NormalizePreview, ZiEditError> {
    // 读盘 + 解码 + 整文规范化 + diff 概要是阻塞 IO/CPU：移出异步运行时（与 compare_open 同口径）
    tauri::async_runtime::spawn_blocking(move || {
        normalize_preview_impl(&src, &opts, encoding_name.as_deref())
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

fn normalize_preview_impl(
    src: &str,
    opts: &compare::NormalizeOpts,
    encoding_name: Option<&str>,
) -> Result<NormalizePreview, ZiEditError> {
    crate::paths::reject_device_path(src)?;
    const LIMIT: u64 = 100 * 1024 * 1024;
    let p = PathBuf::from(&src);
    let enc = match &encoding_name {
        Some(e) => e.to_string(),
        None => enc_name_of(src)?,
    };
    let len = std::fs::metadata(&p)?.len();
    if len > LIMIT {
        return Err(ZiEditError::Msg(
            "File exceeds the 100MB normalization limit".into(),
        ));
    }
    use std::io::Read;
    let mut raw = Vec::new();
    std::fs::File::open(&p).and_then(|f| f.take(LIMIT + 1).read_to_end(&mut raw))?;
    if raw.len() as u64 > LIMIT {
        return Err(ZiEditError::Msg(
            "File grew beyond the 100MB normalization limit".into(),
        ));
    }
    let (text, _) = encoding::decode(&raw, &enc);
    // 文件签名只在解码层消费一次：正文自身的 U+FEFF 是内容（与另存实现同口径）
    let after = compare::normalize_text(&text, opts);
    Ok(preview_summary(&text, &after))
}

/// 纯函数：行级修复概要（单测覆盖）。display 截断 120 字符、样本 ≤20 行。
/// 计数确定性保证：**计数不随机器速度变化**——
/// - 行数相等（normalize 的绝大多数情形）：逐位配对计数。normalize 是逐字符变换 +
///   行尾映射，不移动/增删行，等行数时逐位配对即最小编辑脚本的计数（单行替换 run 的
///   合计相同），O(N) 且不经过 Myers/diff_deadline。
/// - 行数不等（lone-CR 源的行尾归一会拆行）：小输入走 Myers 精确解；大而异输入
///   （成员采样 <15% 且 ≥10 万行，[`compare::should_degrade`] 同一确定性路由）按
///   「整体替换」计数，不依赖 deadline 的时间行为。
pub(super) fn preview_summary(before: &str, after: &str) -> NormalizePreview {
    fn strip_cr(s: &str) -> &str {
        if let Some(t) = s.strip_suffix('\r') {
            t
        } else {
            s
        }
    }
    let take120 = |s: &str| -> String { s.chars().take(120).collect() };
    let a: Vec<&str> = before.split('\n').map(strip_cr).collect();
    let b: Vec<&str> = after.split('\n').map(strip_cr).collect();
    if a.len() == b.len() {
        // 逐位配对（确定性，见函数注释）
        let mut changed = 0u64;
        let mut sample = Vec::new();
        for (i, (x, y)) in a.iter().zip(b.iter()).enumerate() {
            if x != y {
                changed += 1;
                if sample.len() < 20 {
                    sample.push(PreviewLine {
                        line: i as u64 + 1,
                        before: take120(x),
                        after: take120(y),
                    });
                }
            }
        }
        return NormalizePreview {
            same: changed == 0,
            changed,
            added: 0,
            removed: 0,
            sample,
        };
    }
    let lh = |v: &[&str]| -> Vec<compare::LineHash> {
        v.iter()
            .map(|l| compare::LineHash {
                byte: compare::hash_of(l),
                text: compare::hash_of(l),
            })
            .collect()
    };
    if compare::should_degrade(&lh(&a), &lh(&b)) {
        // 确定性路由：大而异输入按整体替换计数（changed = 较大侧行数），与机器速度无关
        let n = a.len().max(b.len()) as u64;
        let mut sample = Vec::new();
        for i in 0..a.len().min(b.len()) {
            if sample.len() >= 20 {
                break;
            }
            sample.push(PreviewLine {
                line: i as u64 + 1,
                before: take120(a[i]),
                after: take120(b[i]),
            });
        }
        return NormalizePreview {
            same: false,
            changed: n,
            added: 0,
            removed: 0,
            sample,
        };
    }
    let blocks = compare::diff_hashes(&lh(&a), &lh(&b));
    let mut changed = 0u64;
    let mut added = 0u64;
    let mut removed = 0u64;
    let mut sample = Vec::new();
    for blk in &blocks {
        match blk.kind.as_str() {
            "replace" => {
                changed += (blk.a_end - blk.a_start + 1).max(blk.b_end - blk.b_start + 1);
                for i in 0..(blk.a_end - blk.a_start + 1).max(blk.b_end - blk.b_start + 1) {
                    if sample.len() >= 20 {
                        break;
                    }
                    let ai = (blk.a_start - 1) + i; // 1 基 → 0 基
                    let bi = (blk.b_start - 1) + i;
                    sample.push(PreviewLine {
                        line: (ai + 1).min(a.len() as u64),
                        before: a
                            .get(ai as usize)
                            .map(|s| s.chars().take(120).collect())
                            .unwrap_or_default(),
                        after: b
                            .get(bi as usize)
                            .map(|s| s.chars().take(120).collect())
                            .unwrap_or_default(),
                    });
                }
            }
            "insert" => {
                added += blk.b_end - blk.b_start + 1;
                for i in blk.b_start..=blk.b_end {
                    if sample.len() >= 20 {
                        break;
                    }
                    sample.push(PreviewLine {
                        line: blk.a_start.min(a.len() as u64),
                        before: String::new(),
                        after: b
                            .get((i - 1) as usize)
                            .map(|s| s.chars().take(120).collect())
                            .unwrap_or_default(),
                    });
                }
            }
            "delete" => {
                removed += blk.a_end - blk.a_start + 1;
                for i in blk.a_start..=blk.a_end {
                    if sample.len() >= 20 {
                        break;
                    }
                    sample.push(PreviewLine {
                        line: i,
                        before: a
                            .get((i - 1) as usize)
                            .map(|s| s.chars().take(120).collect())
                            .unwrap_or_default(),
                        after: String::new(),
                    });
                }
            }
            _ => {}
        }
    }
    let same = changed == 0 && added == 0 && removed == 0;
    NormalizePreview {
        same,
        changed,
        added,
        removed,
        sample,
    }
}

/// 规范化另存（NFC/去 BOM/行尾/全半角 → 新文件）
#[tauri::command]
pub async fn normalize_save(
    src: String,
    dst: String,
    opts: compare::NormalizeOpts,
    encoding_name: Option<String>,
) -> Result<u64, ZiEditError> {
    // 读盘 + 解码 + 整文规范化 + 编码 + 原子落盘（fsync）都是阻塞 IO/CPU：移出异步运行时
    tauri::async_runtime::spawn_blocking(move || {
        normalize_save_impl(&src, &dst, &opts, encoding_name.as_deref())
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

pub(super) fn normalize_save_impl(
    src: &str,
    dst: &str,
    opts: &compare::NormalizeOpts,
    encoding_name: Option<&str>,
) -> Result<u64, ZiEditError> {
    crate::paths::reject_device_path(src)?;
    let dst_path = crate::paths::validate_user_output_target(std::path::Path::new(dst), false)?;
    const LIMIT: u64 = 100 * 1024 * 1024;
    let p = PathBuf::from(&src);
    let enc = match &encoding_name {
        Some(e) => e.to_string(),
        None => enc_name_of(src)?,
    };
    let len = std::fs::metadata(&p)?.len();
    if len > LIMIT {
        return Err(ZiEditError::Msg(
            "File exceeds the 100MB normalization limit".into(),
        ));
    }
    use std::io::Read;
    let mut raw = Vec::new();
    std::fs::File::open(&p).and_then(|f| f.take(LIMIT + 1).read_to_end(&mut raw))?;
    if raw.len() as u64 > LIMIT {
        return Err(ZiEditError::Msg(
            "File grew beyond the 100MB normalization limit".into(),
        ));
    }
    let (text, had_errors) = encoding::decode(&raw, &enc);
    if had_errors {
        // 有损解码的来源写进新文件就是丢数据：明确拒绝（与编码转换同口径）
        return Err(ZiEditError::Msg(
            crate::commands::misc::LOSSY_DECODE_SAVE_MESSAGE.into(),
        ));
    }
    // 文件签名只在解码层消费一次：decode 已剥掉文件 BOM，正文自身的 U+FEFF 是内容不删
    let before = text.len();
    let text = compare::normalize_text(&text, opts);
    let changed = (before != text.len()
        || opts.nfc
        || opts.full_to_half
        || opts.newline.is_some()
        || opts.strip_bom) as u64;
    let bytes =
        encoding::encode_preserving_bom(&text, &enc, if opts.strip_bom { &[] } else { &raw })
            .map_err(|e| ZiEditError::Msg(format!("Encoding write-back failed: {e}")))?;
    crate::store::atomic_write(&dst_path, &bytes)?;
    Ok(changed)
}

/// 编码转换另存核心：原编码读（自动探测）→ 目标编码写新文件；
/// 目标不可映射时失败不落盘。≤100MB 有界读（与 normalize_save 同口径）。
pub fn encode_convert_impl(
    src: &std::path::Path,
    dst: &std::path::Path,
    to_enc: &str,
) -> Result<u64, ZiEditError> {
    crate::paths::reject_device_path(&src.to_string_lossy())?;
    let dst_path = crate::paths::validate_user_output_target(dst, false)?;
    const LIMIT: u64 = 100 * 1024 * 1024;
    let len = std::fs::metadata(src)?.len();
    if len > LIMIT {
        return Err(ZiEditError::Msg(
            "File exceeds the 100MB encoding conversion limit".into(),
        ));
    }
    use std::io::Read;
    let mut raw = Vec::new();
    std::fs::File::open(src).and_then(|f| f.take(LIMIT + 1).read_to_end(&mut raw))?;
    if raw.len() as u64 > LIMIT {
        return Err(ZiEditError::Msg(
            "File grew beyond the 100MB encoding conversion limit".into(),
        ));
    }
    let info =
        encoding::detect(src).map_err(|e| ZiEditError::ctx("Encoding detection failed", e))?;
    let (text, had_errors) = encoding::decode(&raw, &info.name);
    // 解码出错时文本里已经是替换字符：静默写进新文件就是丢数据，明确拒绝
    if had_errors {
        return Err(ZiEditError::Msg(
            "Encoding conversion stopped: the source contains bytes that cannot be decoded".into(),
        ));
    }
    // 文件签名只在解码层消费一次：decode 已剥掉文件 BOM，正文自身的 U+FEFF 是内容不删
    let mut bytes = encoding::encode(&text, to_enc)
        .map_err(|e| ZiEditError::Msg(format!("Encoding conversion failed: {e:?}")))?;
    // 新文件没有原文件的 BOM 可沿用（decode 已消费源文件签名，正文自身的 U+FEFF
    // 是内容不是签名，不能当作「已有 BOM」跳过）：目标编码一律补上签名，
    // 否则 UTF-16 不带 BOM 重新打开只能靠猜，纯非 ASCII 内容常被认成别的编码
    if let Some(enc) = encoding_rs::Encoding::for_label(to_enc.as_bytes())
        && (enc == encoding_rs::UTF_16LE || enc == encoding_rs::UTF_16BE)
    {
        let bom: &[u8] = if enc == encoding_rs::UTF_16LE {
            &[0xFF, 0xFE]
        } else {
            &[0xFE, 0xFF]
        };
        bytes.splice(0..0, bom.iter().copied());
    }
    // UTF-32 同理，且不带 BOM 时探测根本判不出端序：转存一律补上 4 字节 BOM
    if let Some(little_endian) = encoding::utf32_byte_order(to_enc) {
        let bom: &[u8] = if little_endian {
            &[0xFF, 0xFE, 0x00, 0x00]
        } else {
            &[0x00, 0x00, 0xFE, 0xFF]
        };
        bytes.splice(0..0, bom.iter().copied());
    }
    crate::store::atomic_write(&dst_path, &bytes)?;
    Ok(bytes.len() as u64)
}

/// 编码转换另存命令（薄包装）
#[tauri::command]
pub async fn encode_convert_save(
    src: String,
    dst: String,
    to_enc: String,
) -> Result<u64, ZiEditError> {
    // 读盘 + 解码 + 编码 + 原子落盘（fsync）都是阻塞 IO/CPU：移出异步运行时
    tauri::async_runtime::spawn_blocking(move || {
        encode_convert_impl(
            std::path::Path::new(&src),
            std::path::Path::new(&dst),
            &to_enc,
        )
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

#[cfg(test)]
mod output_target_tests {
    use super::*;

    #[test]
    fn normalize_and_encode_convert_reject_symlink_and_relative_targets() {
        let dir = crate::paths::storage_test_dir("compare-normalize-target");
        let src = dir.join("src.txt");
        let real = dir.join("real.txt");
        let link = dir.join("link.txt");
        std::fs::write(&src, "hello\n").unwrap();
        std::fs::write(&real, "keep-real").unwrap();

        let opts = compare::NormalizeOpts {
            strip_bom: false,
            nfc: false,
            newline: Some("lf".into()),
            full_to_half: false,
        };

        // 相对路径另存被输出路径守卫拦截。
        let rel_err = normalize_save_impl(
            src.to_str().unwrap(),
            "relative-out.txt",
            &opts,
            Some("UTF-8"),
        )
        .unwrap_err();
        assert_eq!(rel_err.code(), Some("SYSTEM_PATH_FORBIDDEN"));
        let rel_enc_err =
            encode_convert_impl(&src, std::path::Path::new("relative-enc.txt"), "UTF-8")
                .unwrap_err();
        assert_eq!(rel_enc_err.code(), Some("SYSTEM_PATH_FORBIDDEN"));

        // 符号链接目标拒绝穿透覆盖。
        let linked = {
            #[cfg(windows)]
            {
                std::os::windows::fs::symlink_file(&real, &link).is_ok()
            }
            #[cfg(unix)]
            {
                std::os::unix::fs::symlink(&real, &link).is_ok()
            }
            #[cfg(not(any(windows, unix)))]
            {
                false
            }
        };
        if linked {
            let norm_err = normalize_save_impl(
                src.to_str().unwrap(),
                link.to_str().unwrap(),
                &opts,
                Some("UTF-8"),
            )
            .unwrap_err();
            assert_eq!(norm_err.code(), Some("SYMLINK_TARGET_REJECTED"));
            let enc_err = encode_convert_impl(&src, &link, "UTF-8").unwrap_err();
            assert_eq!(enc_err.code(), Some("SYMLINK_TARGET_REJECTED"));
            assert_eq!(std::fs::read(&real).unwrap(), b"keep-real");
        }

        std::fs::remove_dir_all(&dir).unwrap();
    }
}
