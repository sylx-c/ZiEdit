use super::*;

// ---- 对比全文搜索（引擎：匹配判决 / 有界累计 / 流式解码行源）----

fn borrowed<'a>(v: &[&'a str]) -> Vec<Result<(u64, std::borrow::Cow<'a, str>), String>> {
    v.iter()
        .enumerate()
        .map(|(i, s)| Ok((i as u64 + 1, std::borrow::Cow::Borrowed(*s))))
        .collect()
}

/// 大小写 / 全词（含 CJK 邻接）/ 正则三口径。全词边界与文本查看态查找同一判决
/// （Unicode 字母数字 + `_`）：CJK 表意文字是词字符——"猫" 全词不命中 "小猫咪"，
/// 命中 "猫。" 与 "猫 cat"；正则 + 全词按同一词边界过滤每个正则命中。
#[test]
fn search_lines_case_word_regex_and_cjk() {
    let plain = SearchOpts::default();
    let m = LineMatcher::new("alpha", &plain).unwrap();
    assert_eq!(
        search_lines(borrowed(&["Alpha", "beta", "ALPHA x"]), &m, 100)
            .unwrap()
            .lines,
        vec![1, 3]
    );
    let sensitive = SearchOpts {
        case_sensitive: true,
        ..Default::default()
    };
    let m = LineMatcher::new("alpha", &sensitive).unwrap();
    assert_eq!(
        search_lines(borrowed(&["Alpha", "alpha", "ALPHA"]), &m, 100)
            .unwrap()
            .lines,
        vec![2]
    );
    let word = SearchOpts {
        whole_word: true,
        ..Default::default()
    };
    let m = LineMatcher::new("alpha", &word).unwrap();
    assert_eq!(
        search_lines(
            borrowed(&["alphabet", "alpha.", "x_alpha_", "alpha cat"]),
            &m,
            100
        )
        .unwrap()
        .lines,
        vec![2, 4]
    );
    let m = LineMatcher::new("猫", &word).unwrap();
    assert_eq!(
        search_lines(borrowed(&["小猫咪", "猫。", "猫 cat", "黑猫"]), &m, 100)
            .unwrap()
            .lines,
        vec![2, 3]
    );
    let re = SearchOpts {
        regex: true,
        ..Default::default()
    };
    let m = LineMatcher::new(r"item-\d+", &re).unwrap();
    assert_eq!(
        search_lines(borrowed(&["item-12", "item-ab", "ITEM-7"]), &m, 100)
            .unwrap()
            .lines,
        vec![1, 3]
    );
    let re_word = SearchOpts {
        regex: true,
        whole_word: true,
        ..Default::default()
    };
    let m = LineMatcher::new("cat", &re_word).unwrap();
    assert_eq!(
        search_lines(borrowed(&["猫cat狗", "cat.", "cat_1"]), &m, 100)
            .unwrap()
            .lines,
        vec![2]
    );
}

/// 非法正则显式报错（`Regex error:` 哨兵，与 text_find 同口径），不再静默无命中；
/// 行源错误原样透传。
#[test]
fn search_lines_invalid_regex_is_explicit_error() {
    let opts = SearchOpts {
        regex: true,
        ..Default::default()
    };
    let err = LineMatcher::new("(", &opts)
        .err()
        .expect("非法正则必须显式报错");
    assert!(err.starts_with("Regex error:"), "{err}");
    let m = LineMatcher::new("x", &SearchOpts::default()).unwrap();
    let bad: Vec<Result<(u64, std::borrow::Cow<'_, str>), String>> = vec![
        Ok((1, "x".into())),
        Err("CMP_SEARCH_LINE_LIMIT:1MiB".into()),
    ];
    assert_eq!(
        search_lines(bad, &m, 100).unwrap_err(),
        "CMP_SEARCH_LINE_LIMIT:1MiB"
    );
}

/// 命中上限哨兵：恰达上限不截断；再多一个命中置 truncated 并在該命中处停止消费行源。
#[test]
fn search_lines_caps_with_truncated_sentinel() {
    let m = LineMatcher::new("hit", &SearchOpts::default()).unwrap();
    let src: Vec<String> = (0..8)
        .map(|i| {
            if i % 2 == 0 {
                "hit".to_string()
            } else {
                "miss".to_string()
            }
        })
        .collect();
    let mk = || {
        src.iter()
            .enumerate()
            .map(|(i, s)| Ok::<_, String>((i as u64 + 1, std::borrow::Cow::Borrowed(s.as_str()))))
    };
    let exact = search_lines(mk(), &m, 4).unwrap();
    assert_eq!(
        (exact.lines.clone(), exact.truncated),
        (vec![1, 3, 5, 7], false)
    );
    let mut consumed = 0usize;
    let counting = src
        .iter()
        .enumerate()
        .inspect(|_| consumed += 1)
        .map(|(i, s)| Ok::<_, String>((i as u64 + 1, std::borrow::Cow::Borrowed(s.as_str()))));
    let cut = search_lines(counting, &m, 3).unwrap();
    assert_eq!(
        (cut.lines, cut.truncated),
        (vec![1, 3, 5], true),
        "第 4 个命中触发截断哨兵"
    );
    assert_eq!(
        consumed, 7,
        "在第 4 个命中（第 7 行）处停止，第 8 行不再消费"
    );
}

#[test]
fn search_needle_gate_empty_and_overlong() {
    assert_eq!(search_needle_gate(""), Ok(Some(LineMatches::default())));
    assert_eq!(
        search_needle_gate(&"x".repeat(SEARCH_NEEDLE_MAX_CHARS + 1)).unwrap_err(),
        "CMP_SEARCH_NEEDLE"
    );
    assert_eq!(search_needle_gate("ok"), Ok(None));
    assert_eq!(SEARCH_HIT_CAP, 2_000);
}

/// 流式解码行源：行号与 compare 口径一致（原始 `\n`），文本按编码解码、BOM 不进首行；
/// UTF-16 的 `\n` 码元跨原始行界（LE：`0A` | `00`）由持久解码器拼回——逐行独立解码会
/// 产出替换字符与错位码元。单行超上限显式哨兵，不静默截断。
#[test]
fn decoded_lines_follow_compare_numbering_across_encodings() {
    let dir = std::env::temp_dir().join(format!("ZiEdit-cmp-search-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let text = "alpha\r\nbeta 中文\ngamma\n";
    let utf16 = |be: bool| -> Vec<u8> {
        let mut v = vec![0xFF, 0xFE];
        if be {
            v = vec![0xFE, 0xFF];
        }
        v.extend(
            text.encode_utf16()
                .flat_map(|u| if be { u.to_be_bytes() } else { u.to_le_bytes() }),
        );
        v
    };
    let bom_utf8 = {
        let mut v = vec![0xEF, 0xBB, 0xBF];
        v.extend_from_slice(text.as_bytes());
        v
    };
    let gb = crate::encoding::encode(text, "GB18030").unwrap();
    for (name, enc, bytes) in [
        ("utf8.txt", "UTF-8", bom_utf8),
        ("gb.txt", "GB18030", gb),
        ("le.txt", "UTF-16LE", utf16(false)),
        ("be.txt", "UTF-16BE", utf16(true)),
    ] {
        let p = dir.join(name);
        std::fs::write(&p, &bytes).unwrap();
        let lines: Vec<(u64, String)> = DecodedLines::new(&p, enc)
            .unwrap()
            .map(Result::unwrap)
            .collect();
        assert_eq!(
            lines,
            vec![
                (1, "alpha".into()),
                (2, "beta 中文".into()),
                (3, "gamma".into())
            ],
            "{enc}"
        );
    }
    // lone \r 也是行界；空行保留行号；末行无换行仍计一行
    let p = dir.join("cr.txt");
    std::fs::write(&p, b"first\rsecond\n\nlast").unwrap();
    let lines: Vec<(u64, String)> = DecodedLines::new(&p, "UTF-8")
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert_eq!(
        lines,
        vec![
            (1, "first".into()),
            (2, "second".into()),
            (3, "".into()),
            (4, "last".into())
        ]
    );
    // 行数与 hash_lines 的 compare 行号口径一致
    let p = dir.join("n.txt");
    std::fs::write(&p, b"a\nb\nc\nd").unwrap();
    let (_, total) = hash_lines(&p, "UTF-8", LINE_LIMIT).unwrap();
    assert_eq!(
        DecodedLines::new(&p, "UTF-8").unwrap().count() as u64,
        total
    );
    // 单行超 MAX_COMPARE_LINE_BYTES → 显式哨兵并终止（不能无界缓冲整行）
    let big = dir.join("big.txt");
    std::fs::write(&big, vec![b'a'; MAX_COMPARE_LINE_BYTES + 1]).unwrap();
    let mut it = DecodedLines::new(&big, "UTF-8").unwrap();
    assert_eq!(
        it.next().unwrap().unwrap_err().to_string(),
        "CMP_SEARCH_LINE_LIMIT:1MiB"
    );
    assert!(it.next().is_none(), "错误后行源终止");
    // 不存在的文件 → Io 错误（命令层按既有口径包装）
    assert!(DecodedLines::new(&dir.join("ghost.txt"), "UTF-8").is_err());
    std::fs::remove_dir_all(&dir).unwrap();
}
