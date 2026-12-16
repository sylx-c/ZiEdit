use super::*;

#[test]
fn diff_blocks_basic() {
    let h = |b: &str, t: &str| LineHash {
        byte: hash_of(&b),
        text: hash_of(&t),
    };
    let a = vec![h("1", "1"), h("2", "2"), h("3", "3")];
    let b = vec![h("1", "1"), h("x", "x"), h("3", "3")];
    let blocks = diff_hashes(&a, &b);
    assert_eq!(blocks.len(), 3);
    assert_eq!(blocks[1].kind, "replace");
    assert_eq!((blocks[1].a_start, blocks[1].a_end), (2, 2));
}

#[test]
fn line_category_eol_and_encoding() {
    assert_eq!(line_category(b"a\r\n", b"a\n"), LineCat::Eol);
    assert_eq!(
        line_category("中\n".as_bytes(), "中\r\n".as_bytes()),
        LineCat::Eol
    );
    assert_eq!(
        line_category("中\n".as_bytes(), b"\xd6\xd0\n"),
        LineCat::Encoding
    );
}

#[test]
fn detail_line_cat_only_when_text_equal() {
    assert_eq!(
        detail_line_cat("same", "same", b"same\n", b"same\n", "UTF-8", "UTF-8"),
        None
    );
    // 文本不同 = 内容差异 → 无行级徽标（不能误标「编码」）
    assert_eq!(
        detail_line_cat("alpha", "beta", b"alpha\n", b"beta\n", "UTF-8", "UTF-8"),
        None
    );
    // 文本同、行尾异 → eol（CRLF vs LF）
    assert_eq!(
        detail_line_cat("row", "row", b"row\r\n", b"row\n", "UTF-8", "UTF-8"),
        Some(LineCat::Eol)
    );
    // 文本同、字节异 → encoding（同字形不同编码，如 GBK vs UTF-8）
    assert_eq!(
        detail_line_cat(
            "中文",
            "中文",
            b"\xd6\xd0\xce\xc4\n",
            "中文\n".as_bytes(),
            "GBK",
            "UTF-8",
        ),
        Some(LineCat::Encoding)
    );
}

#[test]
fn normalization() {
    let opts = NormalizeOpts {
        strip_bom: false,
        nfc: true,
        newline: Some("LF".into()),
        full_to_half: false,
    };
    assert_eq!(normalize_text("a\r\nb\r\n", &opts), "a\nb\n");
    assert_eq!(normalize_text("cafe\u{0301}", &opts), "caf\u{00E9}");
    let fw = NormalizeOpts {
        full_to_half: true,
        ..opts
    };
    assert_eq!(normalize_text("，；()", &fw), ",;()");
}

#[test]
fn bom_detect() {
    let dir = std::env::temp_dir().join("ZiEdit-cmp-test");
    std::fs::create_dir_all(&dir).unwrap();
    let p = dir.join("bom.txt");
    std::fs::write(&p, [0xEF, 0xBB, 0xBF, b'h', b'i']).unwrap();
    assert_eq!(bom_of(&p), "UTF-8");
    let p2 = dir.join("nobom.txt");
    std::fs::write(&p2, b"hi").unwrap();
    assert_eq!(bom_of(&p2), "");
}

#[test]
fn eol_detect() {
    // 行尾类型采样（LF/CRLF/CR/MIX/-）
    let dir = std::env::temp_dir().join("ZiEdit-cmp-test");
    std::fs::create_dir_all(&dir).unwrap();
    let lf = dir.join("eol-lf.txt");
    std::fs::write(&lf, b"a\nb\nc\n").unwrap();
    assert_eq!(eol_of(&lf), "LF");
    let crlf = dir.join("eol-crlf.txt");
    std::fs::write(&crlf, b"a\r\nb\r\n").unwrap();
    assert_eq!(eol_of(&crlf), "CRLF");
    let mix = dir.join("eol-mix.txt");
    std::fs::write(&mix, b"a\r\nb\nc").unwrap();
    assert_eq!(eol_of(&mix), "MIX");
    let cr = dir.join("eol-cr.txt");
    std::fs::write(&cr, b"a\rb\r").unwrap();
    assert_eq!(eol_of(&cr), "CR");
    let none = dir.join("eol-none.txt");
    std::fs::write(&none, b"abc").unwrap();
    assert_eq!(eol_of(&none), "-");
    // 带 BOM 的 UTF-16 / UTF-32：CRLF 的字节形态是 0D 00 0A 00，按码元还原后仍判为 CRLF（不能误报 MIX）
    let utf16 = dir.join("eol-utf16le.txt");
    std::fs::write(&utf16, b"\xFF\xFEa\x00\r\x00\n\x00b\x00\r\x00\n\x00").unwrap();
    assert_eq!(eol_of(&utf16), "CRLF");
    let utf32 = dir.join("eol-utf32be.txt");
    std::fs::write(
        &utf32,
        b"\x00\x00\xFE\xFF\x00\x00\x00a\x00\x00\x00\r\x00\x00\x00\n",
    )
    .unwrap();
    assert_eq!(eol_of(&utf32), "CRLF");
}

// ---- 降级护栏单测 ----

/// 采样预检：匹配率估算与降级判决
#[test]
fn sample_precheck_rates_and_gate() {
    let h = |n: u64| LineHash { byte: n, text: n };
    // 相同大输入：命中率 1.0，不降级
    let same: Vec<LineHash> = (0..SAMPLE_PRECHECK_MIN_LINES as u64 + 10).map(h).collect();
    assert_eq!(sample_match_rate(&same, &same), 1.0);
    assert!(!should_degrade(&same, &same));
    // 整体改写型（大输入、零公共行）：命中率 0 → 降级
    let other: Vec<LineHash> = (0..SAMPLE_PRECHECK_MIN_LINES as u64 + 10)
        .map(|n| h(u64::MAX / 2 + n))
        .collect();
    assert!(should_degrade(&same, &other));
    // 小输入不触发预检（保持既有行级结果零变化）
    let small_a: Vec<LineHash> = (0..100).map(h).collect();
    let small_b: Vec<LineHash> = (0..100).map(|n| h(9_000_000 + n)).collect();
    assert!(!should_degrade(&small_a, &small_b));
    // 大输入但九成行相同：命中率 ≈0.9，不降级
    // （替换行取 i%10==3，避免与采样步长 10 对齐——采样点恰好全落在替换行上是合法的低估）
    let mut mostly = same.clone();
    for (i, v) in mostly.iter_mut().enumerate() {
        if i % 10 == 3 {
            *v = h(7_000_000 + i as u64);
        }
    }
    assert!(sample_match_rate(&mostly, &same) > 0.85);
    assert!(!should_degrade(&mostly, &same));
    // 空侧是平凡全增/全删：不触发降级
    assert_eq!(sample_match_rate(&[], &same), 1.0);
    assert!(!should_degrade(&[], &same));
    assert!(!should_degrade(&same, &[]));
}

/// 成员判定位置无关——B 开头插入/删除行不得把高相似对误判为 0
#[test]
fn sample_membership_survives_offset_shift() {
    let h = |n: u64| LineHash { byte: n, text: n };
    let a: Vec<LineHash> = (0..SAMPLE_PRECHECK_MIN_LINES as u64 + 5).map(h).collect();
    // B 开头插入一行（其余与 A 完全一致，整体仅差 1 行）：同下标步进会全错位 → 0
    let mut b_shifted = vec![h(u64::MAX)];
    b_shifted.extend(a.iter().copied());
    let rate = sample_match_rate(&a, &b_shifted);
    assert!(rate > 0.99, "插入一行不得误降级：{rate}");
    assert!(!should_degrade(&a, &b_shifted));
    // 对称：B 开头删除一行（B ⊂ A）同样高命中
    assert!(!should_degrade(&a, &a[1..]));
}

/// 成员采样阈值边界——恰好 15% 不降级（严格小于），差一行即降级
#[test]
fn sample_membership_threshold_boundary() {
    let h = |n: u64| LineHash { byte: n, text: n };
    const N: usize = 200_000; // stride = 20 → 采样 10000 个
    let a: Vec<LineHash> = (0..N as u64)
        .map(|i| {
            // 采样点（i%20==0）中前 1500 个为成员：恰好 1500/10000 = 15%
            if i % 20 == 0 && i < 30_000 {
                h(i)
            } else {
                h(1_000_000 + i)
            }
        })
        .collect();
    let members: Vec<LineHash> = (0..30_000u64).step_by(20).map(h).collect();
    let rate = sample_match_rate(&a, &members);
    assert!((rate - 0.15).abs() < 1e-9, "rate={rate}");
    assert!(!should_degrade(&a, &members), "恰在阈值上不降级");
    // 抽掉一个成员 → 1499/10000 < 15% → 降级
    let mut fewer = members.clone();
    fewer[0] = h(2_000_000);
    assert!(should_degrade(&a, &fewer), "低于阈值必须降级");
}

/// 降级块（4KB 窗口号）→ 行号映射的坐标契约
#[test]
fn hash_windows_line_ranges_and_block_mapping() {
    let dir = std::env::temp_dir().join("ZiEdit-cmp-win-tests");
    std::fs::create_dir_all(&dir).unwrap();
    // 100 行 × 100 字节 = 10000 字节 → 3 个窗口（4096/4096/1808）
    let line = |i: usize| -> Vec<u8> {
        let mut v = format!("L{i:03}").into_bytes();
        v.resize(99, b'x');
        v.push(b'\n');
        v
    };
    let content: Vec<u8> = (0..100).flat_map(|i| line(i).into_iter()).collect();
    let p = dir.join("win.txt");
    std::fs::write(&p, &content).unwrap();
    let (hashes, lines) = hash_windows(&p, "UTF-8").unwrap();
    assert_eq!(hashes.len(), 3);
    // w0: bytes 0..4096 含 40 个 \n，尾随 96 字节属第 41 行 → (1, 41)
    // w1: 41..81 行的 \n + 第 82 行开头 92 字节 → (41, 82)；w2: (82, 100)
    assert_eq!(lines, vec![(1, 41), (41, 82), (82, 100)]);
    // 块映射：equal 窗口块 [1..2] → 行 (1..41)；replace 块 [3..3] → 行 (82..100)
    let blocks = vec![
        Block {
            kind: "equal".into(),
            a_start: 1,
            a_end: 2,
            b_start: 1,
            b_end: 2,
            aw: None,
            bw: None,
        },
        Block {
            kind: "replace".into(),
            a_start: 3,
            a_end: 3,
            b_start: 3,
            b_end: 3,
            aw: None,
            bw: None,
        },
        Block {
            kind: "delete".into(),
            a_start: 1,
            a_end: 3,
            b_start: 0,
            b_end: 0,
            aw: None,
            bw: None,
        },
    ];
    let mapped = window_blocks_to_lines(blocks, &lines, &lines);
    // equal 窗口块 [1..2] → 首窗首行 .. 末窗末行 = (1, 82)
    assert_eq!((mapped[0].a_start, mapped[0].a_end), (1, 82));
    assert_eq!((mapped[0].b_start, mapped[0].b_end), (1, 82));
    assert_eq!((mapped[1].a_start, mapped[1].a_end), (82, 100));
    assert_eq!((mapped[1].b_start, mapped[1].b_end), (82, 100));
    // delete 块的 b 坐标为 0（无 B 侧）：不做映射，保持 0
    assert_eq!((mapped[2].a_start, mapped[2].a_end), (1, 100));
    assert_eq!((mapped[2].b_start, mapped[2].b_end), (0, 0));
    // 越界窗口号（防御）：不映射不 panic
    let oob = vec![Block {
        kind: "equal".into(),
        a_start: 1,
        a_end: 99,
        b_start: 1,
        b_end: 1,
        aw: None,
        bw: None,
    }];
    let mapped = window_blocks_to_lines(oob, &lines, &lines);
    assert_eq!((mapped[0].a_start, mapped[0].a_end), (1, 99));
}

#[test]
fn advance_units_counts_narrow_wide_tab_and_zero_width() {
    assert_eq!(advance_units("ab"), 120);
    assert_eq!(advance_units("中"), 100);
    assert_eq!(advance_units("\t"), 480);
    assert_eq!(advance_units("a\t"), 480);
    assert_eq!(advance_units("\u{200b}"), 0);
}

#[test]
fn attach_widths_fills_changed_blocks_and_empty_missing_side() {
    let mut blocks = vec![Block {
        kind: "delete".into(),
        a_start: 1,
        a_end: 1,
        b_start: 0,
        b_end: 0,
        aw: None,
        bw: None,
    }];
    attach_widths_from_lines(&mut blocks, &["ab".into()], &[]);
    assert_eq!(blocks[0].aw.as_deref(), Some(&[120][..]));
    assert_eq!(blocks[0].bw.as_deref(), Some(&[][..]));
}

#[test]
fn attach_widths_stops_when_the_line_budget_is_spent() {
    let mut blocks = vec![
        Block {
            kind: "delete".into(),
            a_start: 1,
            a_end: WIDTH_LINE_BUDGET as u64 + 1,
            b_start: 0,
            b_end: 0,
            aw: None,
            bw: None,
        },
        Block {
            kind: "insert".into(),
            a_start: 0,
            a_end: 0,
            b_start: 1,
            b_end: 1,
            aw: None,
            bw: None,
        },
    ];
    attach_widths_from_lines(&mut blocks, &[], &["x".into()]);
    assert!(blocks[0].aw.is_none(), "超限块不带宽度");
    assert!(blocks[1].aw.is_some(), "预算仍够的后续块继续计量");
}

/// 按需取行：相等块不取，非相等块只取它覆盖的行号
#[test]
fn attach_widths_asks_only_for_lines_of_changed_blocks() {
    let mut blocks = vec![
        Block {
            kind: "equal".into(),
            a_start: 1,
            a_end: 3,
            b_start: 1,
            b_end: 3,
            aw: None,
            bw: None,
        },
        Block {
            kind: "replace".into(),
            a_start: 4,
            a_end: 4,
            b_start: 4,
            b_end: 5,
            aw: None,
            bw: None,
        },
    ];
    let mut asked = Vec::new();
    attach_widths(&mut blocks, |is_b, n| {
        asked.push((is_b, n));
        Some("ab".into())
    });
    assert_eq!(asked, vec![(false, 4), (true, 4), (true, 5)]);
    assert_eq!(blocks[0].aw, None, "相等块不带宽度");
    assert_eq!(blocks[1].aw.as_deref(), Some(&[120][..]));
    assert_eq!(blocks[1].bw.as_deref(), Some(&[120, 120][..]));
}

/// 单趟 normalize_text 与旧链式实现逐字节一致（锁定）
#[test]
fn normalize_single_pass_matches_legacy() {
    fn legacy(text: &str, opts: &NormalizeOpts) -> String {
        use unicode_normalization::UnicodeNormalization;
        let mut s: String = text.to_string();
        if opts.full_to_half {
            s = s.nfkc().collect();
        }
        if opts.nfc {
            s = s.nfc().collect();
        }
        if let Some(nl) = &opts.newline {
            let joined = s.replace("\r\n", "\n").replace('\r', "\n");
            s = match nl.as_str() {
                "CRLF" => joined.replace('\n', "\r\n"),
                "CR" => joined.replace('\n', "\r"),
                _ => joined,
            };
        }
        s
    }
    let inputs = [
        "",
        "a\nb\r\nc\rd",
        "\r\n\r\n\n\r\r",
        "cafe\u{0301}",
        "，；()\r\n全角",
        "a\r\rb\r\n\n",
        "\u{FEFF}bom\r\n",
        "mixed ＡＢ\u{0301}c\r\nd\re",
        "no newline at all",
    ];
    let combos: [(bool, bool, Option<&str>); 9] = [
        (false, false, None),
        (true, false, None),
        (false, true, None),
        (false, false, Some("LF")),
        (false, false, Some("CRLF")),
        (false, false, Some("CR")),
        (true, true, Some("CRLF")),
        (true, false, Some("LF")),
        (false, true, Some("CR")),
    ];
    for text in inputs {
        for (fwh, nfc, nl) in combos {
            let opts = NormalizeOpts {
                strip_bom: false,
                nfc,
                newline: nl.map(Into::into),
                full_to_half: fwh,
            };
            assert_eq!(
                normalize_text(text, &opts),
                legacy(text, &opts),
                "text={text:?} opts={opts:?}"
            );
        }
    }
}

/// read_lines_raw：与旧 read_until(b'\n') 口径一致 + 锚点定位（跨 4KB 步长）
#[test]
fn read_lines_raw_window_and_anchors() {
    let dir = std::env::temp_dir().join("ZiEdit-cmp-raw-tests");
    std::fs::create_dir_all(&dir).unwrap();
    // 行长 > 4KB：锚点必然跨步长，验证二分定位正确
    let mut content = String::new();
    for i in 0..50 {
        content.push_str(&format!("line-{:03}-", i));
        content.push_str(&"x".repeat(200));
        content.push('\n');
    }
    content.push_str("tail-no-newline");
    let p = dir.join("anchors.txt");
    std::fs::write(&p, content.as_bytes()).unwrap();
    let raw = read_lines_raw(&p, 2, 4, "UTF-8").unwrap();
    assert_eq!(raw.len(), 3);
    assert_eq!(raw[0], format!("line-001-{}\n", "x".repeat(200)).as_bytes());
    assert_eq!(raw[2], format!("line-003-{}\n", "x".repeat(200)).as_bytes());
    // 末行无换行
    let tail = read_lines_raw(&p, 51, 60, "UTF-8").unwrap();
    assert_eq!(tail, vec![b"tail-no-newline".to_vec()]);
    // from 超界 → 空
    assert!(read_lines_raw(&p, 99, 100, "UTF-8").unwrap().is_empty());
    // lone \r 也是行界（与通用文本查看同口径）；CRLF 只算一个
    let p2 = dir.join("cr.txt");
    std::fs::write(&p2, b"aa\rbb\r\ncc").unwrap();
    assert_eq!(
        read_lines_raw(&p2, 1, 10, "UTF-8").unwrap(),
        vec![b"aa\r".to_vec(), b"bb\r\n".to_vec(), b"cc".to_vec()]
    );
    // 窗口上限：DETAIL_WINDOW 钳制（生成足够多行）
    let mut big = Vec::new();
    for _ in 0..DETAIL_WINDOW + 500 {
        big.extend_from_slice(b"row\n");
    }
    let p3 = dir.join("many.txt");
    std::fs::write(&p3, &big).unwrap();
    assert_eq!(
        read_lines_raw(&p3, 1, u64::MAX, "UTF-8").unwrap().len(),
        DETAIL_WINDOW as usize
    );
}

#[test]
fn hash_lines_stops_before_a_giant_line_is_buffered() {
    let dir = std::env::temp_dir().join(format!("ziedit-linecap-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("nonewline.bin");
    std::fs::write(&file, vec![b'a'; super::MAX_COMPARE_LINE_BYTES + 8]).unwrap();
    let (lines, total) = super::hash_lines(&file, "UTF-8", super::LINE_LIMIT).unwrap();
    assert!(lines.is_empty(), "oversize line must not be hashed");
    assert!(
        total > super::LINE_LIMIT,
        "caller degrades when total exceeds the line cap"
    );
    std::fs::remove_dir_all(dir).unwrap();
}
