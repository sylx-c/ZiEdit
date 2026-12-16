use super::*;

/// 一行文本的前进宽度，单位 1/100 em。窄 60、宽 100、零宽 0，制表符对齐到 8 的倍数列。
pub fn advance_units(text: &str) -> u32 {
    let mut units = 0u32;
    let mut col = 0u32;
    for ch in text.chars() {
        if ch == '\t' {
            let next = col.div_ceil(8) * 8;
            let next = if next == col { next + 8 } else { next };
            units += (next - col) * 60;
            col = next;
            continue;
        }
        let wide = is_wide(ch);
        let zero = matches!(ch, '\u{200b}' | '\u{200c}' | '\u{200d}' | '\u{feff}');
        units += if wide {
            100
        } else if zero {
            0
        } else {
            60
        };
        if !zero {
            col += if wide { 2 } else { 1 };
        }
    }
    units
}

fn is_wide(ch: char) -> bool {
    let c = ch as u32;
    (0x1100..=0x115f).contains(&c)
        || (0x2e80..=0xa4cf).contains(&c)
        || (0xac00..=0xd7a3).contains(&c)
        || (0xf900..=0xfaff).contains(&c)
        || (0xfe10..=0xfe19).contains(&c)
        || (0xfe30..=0xfe6f).contains(&c)
        || (0xff00..=0xff60).contains(&c)
        || (0xffe0..=0xffe6).contains(&c)
        || (0x1f300..=0x1f64f).contains(&c)
        || (0x20000..=0x3fffd).contains(&c)
}

pub const WIDTH_LINE_BUDGET: usize = 400_000;

/// 给非相等块附上每行前进宽度。预算用尽后剩余块不带宽度。
/// 行文本经 `line_at(is_b, 行号)` 按需取（1 基；None 按空行计宽）：调用方只需物化非相等块
/// 覆盖的行段——整文件的解码行不必为此重读并驻留内存。
pub fn attach_widths(blocks: &mut [Block], mut line_at: impl FnMut(bool, u64) -> Option<String>) {
    let mut used = 0usize;
    for blk in blocks.iter_mut() {
        if blk.kind == "equal" {
            continue;
        }
        let a_count = if blk.a_start == 0 {
            0
        } else {
            (blk.a_end - blk.a_start + 1) as usize
        };
        let b_count = if blk.b_start == 0 {
            0
        } else {
            (blk.b_end - blk.b_start + 1) as usize
        };
        if used + a_count + b_count > WIDTH_LINE_BUDGET {
            blk.aw = None;
            blk.bw = None;
            continue;
        }
        blk.aw = Some(if blk.a_start == 0 {
            Vec::new()
        } else {
            (blk.a_start..=blk.a_end)
                .map(|n| advance_units(&line_at(false, n).unwrap_or_default()))
                .collect()
        });
        blk.bw = Some(if blk.b_start == 0 {
            Vec::new()
        } else {
            (blk.b_start..=blk.b_end)
                .map(|n| advance_units(&line_at(true, n).unwrap_or_default()))
                .collect()
        });
        used += a_count + b_count;
    }
}

/// [`attach_widths`] 的切片形式：行文本已在内存（快照文本、单测）。
pub fn attach_widths_from_lines(blocks: &mut [Block], a_lines: &[String], b_lines: &[String]) {
    attach_widths(blocks, |is_b, n| {
        let lines = if is_b { b_lines } else { a_lines };
        n.checked_sub(1)
            .and_then(|i| lines.get(i as usize))
            .cloned()
    });
}
