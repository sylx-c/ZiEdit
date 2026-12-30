use super::*;

/// 行宽度取行游标：只物化被请求的行段（非相等块覆盖的行，预算内），整文件的解码行不驻留内存。
/// [`compare::read_lines_raw`] 单次至多 [`compare::DETAIL_WINDOW`] 行；请求的行不在已取窗口内时
/// 从该行起重取一窗。累计取行字节达 [`compare::DETAIL_BYTE_BUDGET`] 即停止：后续行返回 None
/// （宽度按空行计），该侧峰值有界。取行失败（I/O / 单行超限）后置失败位：余下行按缺失处理
/// （宽度按空行计），记一次告警——行宽度只是显示辅助，不为此让已成功的对比失败。
struct WidthLines<'a> {
    path: &'a std::path::Path,
    enc: &'a str,
    window: Vec<String>,
    /// `window[0]` 的行号（1 基）
    start: u64,
    /// 已物化行的累计原始字节（两侧各自独立，峰值有界）
    bytes: usize,
    failed: bool,
}

impl<'a> WidthLines<'a> {
    fn new(path: &'a std::path::Path, enc: &'a str) -> Self {
        Self {
            path,
            enc,
            window: Vec::new(),
            start: 1,
            bytes: 0,
            failed: false,
        }
    }

    fn line(&mut self, n: u64) -> Option<String> {
        if self.failed || n < 1 {
            return None;
        }
        if n < self.start || n - self.start >= self.window.len() as u64 {
            if self.bytes >= compare::DETAIL_BYTE_BUDGET {
                self.failed = true;
                self.window.clear();
                log::warn!("[ZiEdit] 对比行宽度取行超出字节预算，余下变更块不带宽度");
                return None;
            }
            // 行宽度的文本按探测编码解码（不能对原始字节 from_utf8_lossy：非 UTF-8 文本的宽度会按
            // 乱码计量）；原始行由同一行界判决产出，窗口号与块坐标一致
            match compare::read_lines_raw(self.path, n, n + compare::DETAIL_WINDOW - 1, self.enc) {
                Ok(raw) => {
                    // 预算内截取窗口：read_lines_raw 自身有窗口预算，这里再按本侧累计
                    // 字节钳制，A/B 两侧的取行与解码峰值都有界
                    let mut take = raw.len();
                    let mut acc = self.bytes;
                    for (i, b) in raw.iter().enumerate() {
                        acc += b.len();
                        if acc > compare::DETAIL_BYTE_BUDGET {
                            take = i;
                            break;
                        }
                    }
                    self.bytes += raw[..take].iter().map(|b| b.len()).sum::<usize>();
                    self.window = raw[..take]
                        .iter()
                        .map(|b| encoding::decode(b, self.enc).0)
                        .collect();
                    self.start = n;
                }
                Err(e) => {
                    self.failed = true;
                    self.window.clear();
                    log::warn!("[ZiEdit] 对比行宽度取行失败，余下变更块不带宽度：{e}");
                    return None;
                }
            }
        }
        self.window.get((n - self.start) as usize).cloned()
    }
}

/// 纯文本对打开（薄层实现，命令在 Office 分流之后转发）：行界经 compare 引擎的编码感知
/// 判定，`meta.lines`、块坐标与 compare_detail / compare_search 同源同号。
pub(crate) fn compare_open_text(
    a: &str,
    b: &str,
    input_state: compare::InputState,
) -> Result<CompareResult, ZiEditError> {
    let (a, b) = (a.to_string(), b.to_string());
    let pa = PathBuf::from(&a);
    let pb = PathBuf::from(&b);
    // PDF：对比暂不支持——文本层常为空，空对空会误报 0
    // 差异；诚实提示，不按原始字节出噪声 diff。
    let pdf_side = |p: &std::path::Path| crate::kind_detect::detect_fast(p).language == Some("Pdf");
    if pdf_side(&pa) || pdf_side(&pb) {
        return Ok(CompareResult {
            binary: false,
            input_state,
            blocks: Vec::new(),
            meta_a: meta_of(&a, "-", 0)?,
            meta_b: meta_of(&b, "-", 0)?,
            enc_marks_a: Vec::new(),
            enc_marks_b: Vec::new(),
            degraded: false,
            office_a: None,
            office_b: None,
            revisions: false,
            pdf_unsupported: true,
        });
    }
    let binary = compare::inputs_binary(&pa, &pb)?;
    if binary {
        return Ok(CompareResult {
            binary,
            input_state,
            blocks: Vec::new(),
            meta_a: meta_of(&a, "-", 0)?,
            meta_b: meta_of(&b, "-", 0)?,
            enc_marks_a: Vec::new(),
            enc_marks_b: Vec::new(),
            degraded: false,
            office_a: None,
            office_b: None,
            revisions: false,
            pdf_unsupported: false,
        });
    }
    let enc_a = enc_name_of(&a)?;
    let enc_b = enc_name_of(&b)?;
    reject_unsupported_encoding(&enc_a)?;
    reject_unsupported_encoding(&enc_b)?;

    let (ha, ta) = compare::hash_lines(&pa, &enc_a, compare::LINE_LIMIT)
        .map_err(|e| ZiEditError::ctx("Read failed", e))?;
    let (hb, tb) = compare::hash_lines(&pb, &enc_b, compare::LINE_LIMIT)
        .map_err(|e| ZiEditError::ctx("Read failed", e))?;

    let degraded = ta > compare::LINE_LIMIT
        || tb > compare::LINE_LIMIT
        // 采样预检：大输入且采样命中率 <15%（整体改写型）直接走既有
        // hash_windows 有界降级，避免 Myers O(N·M) 级代价；判据见 should_degrade
        || compare::should_degrade(&ha, &hb);
    let lines_a = if degraded { ta } else { ha.len() as u64 };
    let lines_b = if degraded { tb } else { hb.len() as u64 };
    let (blocks, marks_a, marks_b) = if degraded {
        // 进入降级分支前立即释放可能已收集的数百万行哈希数组，避免与窗口哈希双份驻留内存
        drop(ha);
        drop(hb);
        // 降级：按自适应对齐窗口哈希重跑（块级）。两侧共用按较大文件定出的窗口，边界才对得齐
        let window_size = compare::adaptive_window_size(
            std::fs::metadata(&pa)
                .map(|m| m.len())
                .unwrap_or(0)
                .max(std::fs::metadata(&pb).map(|m| m.len()).unwrap_or(0)),
        );
        let (wa, la) = compare::hash_windows_with_size(&pa, &enc_a, window_size)
            .map_err(|e| ZiEditError::ctx("Read failed", e))?;
        let (wb, lb) = compare::hash_windows_with_size(&pb, &enc_b, window_size)
            .map_err(|e| ZiEditError::ctx("Read failed", e))?;
        // 块号→行号映射：降级块的 a/b 坐标是自适应窗口号，而前端契约
        //（textLines/compareDetail）按行号拉取——不能把块号当行号下发，否则降级详情答错行
        //（5M 降级路径与采样降级路径同样适用）
        (
            compare::window_blocks_to_lines(compare::diff_hashes(&wa, &wb), &la, &lb),
            Vec::new(),
            Vec::new(),
        )
    } else {
        // 行级 diff + "文本同/字节异"标记（编码差异候选；detail 再细分 eol/encoding）
        let blocks = compare::diff_hashes(&ha, &hb);
        let mut marks_a = Vec::new();
        let mut marks_b = Vec::new();
        for blk in &blocks {
            if blk.kind != "replace" {
                continue;
            }
            let n = (blk.a_end - blk.a_start + 1).min(blk.b_end - blk.b_start + 1);
            for k in 0..n {
                let ia = (blk.a_start + k - 1) as usize;
                let ib = (blk.b_start + k - 1) as usize;
                if let (Some(va), Some(vb)) = (ha.get(ia), hb.get(ib))
                    && va.text == vb.text
                    && va.byte != vb.byte
                {
                    marks_a.push((blk.a_start + k, 1));
                    marks_b.push((blk.b_start + k, 1));
                }
            }
        }
        (blocks, marks_a, marks_b)
    };
    let mut blocks = blocks;
    if !degraded {
        // 行宽度只取非相等块覆盖的行（预算见 attach_widths）：不为此整文件重读并驻留两侧的全部解码行
        let mut a_src = WidthLines::new(&pa, &enc_a);
        let mut b_src = WidthLines::new(&pb, &enc_b);
        compare::attach_widths(&mut blocks, |is_b, n| {
            if is_b { b_src.line(n) } else { a_src.line(n) }
        });
    }

    Ok(CompareResult {
        binary,
        input_state,
        blocks,
        meta_a: meta_of(&a, &enc_a, lines_a)?,
        meta_b: meta_of(&b, &enc_b, lines_b)?,
        enc_marks_a: marks_a,
        enc_marks_b: marks_b,
        degraded,
        office_a: None,
        office_b: None,
        revisions: false,
        pdf_unsupported: false,
    })
}
