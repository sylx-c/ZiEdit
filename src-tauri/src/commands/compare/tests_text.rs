use super::*;

/// 预览概要纯函数——改/增/删计数与样本（≤20 行、120 字符截断）
#[test]
fn preview_summary_counts() {
    let same = preview_summary("a\nb\nc", "a\nb\nc");
    assert!(same.same);
    let rep = preview_summary("a\nX\nc", "a\nY\nc");
    assert_eq!((rep.changed, rep.added, rep.removed), (1, 0, 0));
    assert_eq!(rep.sample.len(), 1);
    assert_eq!(rep.sample[0].before, "X");
    assert_eq!(rep.sample[0].after, "Y");
    assert_eq!(rep.sample[0].line, 2);
    let del = preview_summary("a\nb\nc", "a\nc");
    assert_eq!((del.changed, del.added, del.removed), (0, 0, 1));
    let ins = preview_summary("a\nc", "a\nb\nc");
    assert_eq!((ins.changed, ins.added, ins.removed), (0, 1, 0));
    // 行尾归一（CRLF→LF）在展示层剥 \r：不构成文本差异
    let eol = preview_summary("a\r\nb\r\n", "a\nb\n");
    assert!(eol.same, "CRLF→LF 应仅字节异，预览按文本行视为相同");
}

/// 收口缺陷 2：preview 计数确定性——大而异输入不再经 Myers/deadline，
/// 计数与机器速度无关（等行数逐位配对 / 大而异整体替换两条确定性路径）
#[test]
fn preview_counts_deterministic_no_deadline() {
    // ① 等行数 + 全量改写（全半角归一的最坏形态）：逐位配对，changed = N 精确值
    const N: usize = 150_000;
    let before: Vec<String> = (0..N).map(|i| format!("Ｆ{i}")).collect();
    let after: Vec<String> = (0..N).map(|i| format!("F{i}")).collect();
    let r = preview_summary(&before.join("\n"), &after.join("\n"));
    assert_eq!(r.changed, N as u64, "全量改写逐位计数必须精确");
    assert_eq!((r.added, r.removed), (0, 0));
    assert!(!r.same);
    assert_eq!(r.sample.len(), 20);
    assert_eq!(r.sample[0].line, 1);
    // ② 行数不等的大而异输入（lone-CR 源归一）：确定性整体替换，不跑 Myers
    const M: usize = 120_000;
    let cr_before = "x\r".repeat(M); // 无 \n → 1 行
    let cr_after = format!("{}x", "x\n".repeat(M - 1)); // M 行（无尾随空行）
    let r2 = preview_summary(&cr_before, &cr_after);
    assert_eq!(r2.changed, M as u64, "大而异按较大侧行数整体替换计数");
    assert_eq!((r2.added, r2.removed), (0, 0));
    // ③ 行数不等的小输入仍走 Myers 精确解（既有语义零变化）
    let r3 = preview_summary("a\nb\nc", "a\nc");
    assert_eq!((r3.changed, r3.added, r3.removed), (0, 0, 1));
}

fn plain_opts() -> CmpSearchOpts {
    CmpSearchOpts {
        case_sensitive: false,
        whole_word: false,
        regex: false,
    }
}
fn hit(side: &str, line: u64) -> CmpSearchMatch {
    CmpSearchMatch {
        side: side.into(),
        line,
    }
}

/// 关键词门禁在读文件之前：空关键词空结果、不触碰磁盘；超长关键词哨兵
#[test]
fn search_gate_rejects_empty_and_overlong_needles_before_reading() {
    let registry = OoxmlRegistry::default();
    let empty = compare_search_impl(
        &registry,
        "ghost-a.txt",
        "ghost-b.txt",
        "",
        &plain_opts(),
        false,
        false,
    )
    .unwrap();
    assert!(
        empty.matches.is_empty() && !empty.truncated,
        "空关键词不读文件"
    );
    let err = compare_search_impl(
        &registry,
        "a",
        "b",
        &"x".repeat(257),
        &plain_opts(),
        false,
        false,
    )
    .unwrap_err();
    assert!(err.to_string().contains("CMP_SEARCH_NEEDLE"));
    assert_eq!(compare::SEARCH_HIT_CAP, 2000);
}

/// 非法正则显式报错（`Regex error:`，与 text_find 同哨兵），不再静默无命中
#[test]
fn search_invalid_regex_is_explicit_error() {
    let registry = OoxmlRegistry::default();
    let txt = temp_txt("srch-re.txt", "x\n");
    let err = compare_search_impl(
        &registry,
        &txt,
        &txt,
        "(",
        &CmpSearchOpts {
            regex: true,
            ..plain_opts()
        },
        false,
        false,
    )
    .unwrap_err();
    assert!(err.to_string().starts_with("Regex error:"), "{err}");
}

/// 行源与 compare_open 严格同源：Office 投影（遵守 formula / extended 口径）与探测编码
/// 解码文本各自返回准确的 1 基行号；混合对可用；命中上限哨兵与设备路径守卫。
/// 不能对原始字节 from_utf8_lossy——docx/xlsx 的 deflate 流与 UTF-16 / GB18030 文本都查不到。
#[test]
fn compare_search_uses_projection_and_detected_encoding() {
    let registry = OoxmlRegistry::default();
    // docx：投影 alpha / beta / gamma
    let docx = docx_fixture("srch.docx", "beta");
    let res =
        compare_search_impl(&registry, &docx, &docx, "BETA", &plain_opts(), false, false).unwrap();
    assert_eq!(res.matches, vec![hit("a", 2), hit("b", 2)]);
    assert!(!res.truncated);
    // xlsx：值投影无公式原文；公式模式切换为公式原文口径（与 compare_open 同一开关）
    let mk = |f: &str, name: &str| {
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
                    "<workbook xmlns:r='http://schemas.openxmlformats.org/officeDocument/2006/relationships'><sheets><sheet name='S' r:id='r1'/></sheets></workbook>",
                ),
                (
                    "xl/_rels/workbook.xml.rels",
                    "<Relationships><Relationship Id='r1' Type='http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet' Target='worksheets/sheet1.xml'/></Relationships>",
                ),
                (
                    "xl/worksheets/sheet1.xml",
                    &format!(
                        "<worksheet><sheetData><row r='1'><c r='A1'><f>{f}</f><v>2</v></c></row></sheetData></worksheet>"
                    ),
                ),
            ],
            name,
        )
    };
    let a = mk("A1*2", "srch-fml-a.xlsx");
    let values =
        compare_search_impl(&registry, &a, &a, "A1*2", &plain_opts(), false, false).unwrap();
    assert!(
        values.matches.is_empty(),
        "值投影不含公式原文：{:?}",
        values.matches
    );
    let formulas =
        compare_search_impl(&registry, &a, &a, "A1*2", &plain_opts(), true, false).unwrap();
    assert_eq!(formulas.matches, vec![hit("a", 2), hit("b", 2)]);
    // docx 扩围：页眉附加段只在 extended 口径下参与（第 3 投影行）
    let doc_xml = "<w:document xmlns:w='w'><w:p><w:pPr><w:pStyle w:val='Heading1'/></w:pPr><w:r><w:t>标题</w:t></w:r></w:p></w:document>";
    let ext = |hdr: &str, name: &str| {
        crate::ooxml::fixture(
            &[
                ("word/document.xml", doc_xml),
                (
                    "word/header1.xml",
                    &format!("<w:hdr xmlns:w='w'><w:p><w:r><w:t>{hdr}</w:t></w:r></w:p></w:hdr>"),
                ),
            ],
            name,
        )
    };
    let (ext_a, ext_b) = (
        ext("页眉A", "srch-ext-a.docx"),
        ext("页眉B", "srch-ext-b.docx"),
    );
    let base = compare_search_impl(
        &registry,
        &ext_a,
        &ext_b,
        "页眉",
        &plain_opts(),
        false,
        false,
    )
    .unwrap();
    assert!(
        base.matches.is_empty(),
        "基础投影不含页眉：{:?}",
        base.matches
    );
    let ext_res = compare_search_impl(
        &registry,
        &ext_a,
        &ext_b,
        "页眉B",
        &plain_opts(),
        false,
        true,
    )
    .unwrap();
    assert_eq!(ext_res.matches, vec![hit("b", 3)]);
    // 文本：GB18030（无 BOM，探测器判定）与 UTF-16LE/BE（BOM）解码后命中，行号 1 基
    let cn = "小猫在窗台上晒太阳，屋里屋外都很安静。\
              这是一段足够长的中文文本，用来让编码探测器给出稳定的高置信度判断，\
              避免启发式结果随样本长度波动。猫咪还在打盹。\n\
              第二行没有目标词，只是普通叙述。\n";
    let gb = temp_bin(
        "srch-gb.txt",
        &crate::encoding::encode(cn, "GB18030").unwrap(),
    );
    let res =
        compare_search_impl(&registry, &gb, &gb, "猫咪", &plain_opts(), false, false).unwrap();
    assert_eq!(res.matches, vec![hit("a", 1), hit("b", 1)]);
    for (name, be) in [("srch-le.txt", false), ("srch-be.txt", true)] {
        let mut bytes = if be {
            vec![0xFE, 0xFF]
        } else {
            vec![0xFF, 0xFE]
        };
        bytes.extend(
            "cat\r\nconcatenate\r\nCAT\n"
                .encode_utf16()
                .flat_map(|u| if be { u.to_be_bytes() } else { u.to_le_bytes() }),
        );
        let p = temp_bin(name, &bytes);
        let res = compare_search_impl(
            &registry,
            &p,
            &p,
            "concatenate",
            &plain_opts(),
            false,
            false,
        )
        .unwrap();
        assert_eq!(res.matches, vec![hit("a", 2), hit("b", 2)], "{name}");
    }
    // 混合对：docx 投影 vs 文本
    let txt = temp_txt("srch-mix.txt", "alpha\nbeta\ngamma\n");
    let res =
        compare_search_impl(&registry, &docx, &txt, "GAMMA", &plain_opts(), false, false).unwrap();
    assert_eq!(res.matches, vec![hit("a", 3), hit("b", 3)]);
    // 命中上限哨兵：两侧合计达 SEARCH_HIT_CAP 停止并置 truncated
    let many = temp_txt(
        "srch-many.txt",
        &"hit\n".repeat(compare::SEARCH_HIT_CAP + 100),
    );
    let res =
        compare_search_impl(&registry, &many, &many, "hit", &plain_opts(), false, false).unwrap();
    assert_eq!(res.matches.len(), compare::SEARCH_HIT_CAP);
    assert!(res.truncated);
    // 设备路径两侧拒绝（compare_search 需有守卫）。裸设备名只在 Windows 上是设备
    //（类 Unix 上 NUL 是普通文件名）：只在 Windows 上断言
    #[cfg(windows)]
    {
        let err = compare_search_impl(&registry, "NUL", &txt, "x", &plain_opts(), false, false)
            .unwrap_err();
        assert_eq!(err.to_string(), "Device paths are not allowed");
    }
    let err = compare_search_impl(
        &registry,
        &txt,
        r"\\.\PIPE\x",
        "x",
        &plain_opts(),
        false,
        false,
    )
    .unwrap_err();
    assert!(err.to_string().contains("Device paths"));
    // 单行超上限：显式哨兵（不静默、不无界缓冲）
    let big = temp_bin(
        "srch-big.txt",
        &vec![b'a'; compare::MAX_COMPARE_LINE_BYTES + 1],
    );
    let err =
        compare_search_impl(&registry, &big, &txt, "a", &plain_opts(), false, false).unwrap_err();
    assert_eq!(err.to_string(), "CMP_SEARCH_LINE_LIMIT:1MiB");
}

/// 长行块的详情按字节预算截断：窗口只按行数钳制时 2000 行 × 1MiB 可达 GB 级载荷
#[test]
fn compare_detail_text_side_is_bounded_by_bytes() {
    let registry = OoxmlRegistry::default();
    let dir = std::env::temp_dir().join(format!("ZiEdit-cmp-detail-bytes-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    // 每行恰 1MiB（不超单行上限）：16 行用满预算，第 17 行超出
    let mut line = "a".repeat(compare::MAX_COMPARE_LINE_BYTES - 1);
    line.push('\n');
    let text = line.repeat(17);
    let a = dir.join("a.log");
    let b = dir.join("b.log");
    std::fs::write(&a, &text).unwrap();
    std::fs::write(&b, &text).unwrap();
    let sides = compare_detail_impl(
        &registry,
        &a.to_string_lossy(),
        &b.to_string_lossy(),
        1,
        17,
        1,
        17,
        false,
        false,
    )
    .unwrap();
    assert_eq!(sides.len(), 2);
    assert_eq!(sides[0].len(), 16, "超出字节预算的行不下发");
    assert_eq!(sides[1].len(), 16, "两侧同一口径");
    assert_eq!(sides[0][15].no, 16);
    let _ = std::fs::remove_dir_all(&dir);
}

/// compare_detail 纯文本分支补齐设备路径守卫；投影 / 文本取行口径不变
#[test]
fn compare_detail_rejects_device_paths_on_text_side() {
    let registry = OoxmlRegistry::default();
    let txt = temp_txt("det.txt", "alpha\nbeta\n");
    // 设备命名空间前缀各平台一律拒绝；裸设备名只在 Windows 上是设备
    let err =
        compare_detail_impl(&registry, r"\\.\NUL", &txt, 1, 1, 1, 1, false, false).unwrap_err();
    assert_eq!(err.to_string(), "Device paths are not allowed");
    #[cfg(windows)]
    {
        let err =
            compare_detail_impl(&registry, "NUL", &txt, 1, 1, 1, 1, false, false).unwrap_err();
        assert_eq!(err.to_string(), "Device paths are not allowed");
    }
    let docx = docx_fixture("det.docx", "beta");
    let ok = compare_detail_impl(&registry, &docx, &txt, 1, 2, 1, 2, false, false).unwrap();
    assert_eq!(ok[0][1].text, "beta");
    assert_eq!(ok[1][1].text, "beta");
}

fn utf16_bytes(text: &str, be: bool, bom: bool) -> Vec<u8> {
    let mut v = Vec::new();
    if bom {
        v.extend(if be { [0xFE, 0xFF] } else { [0xFF, 0xFE] });
    }
    v.extend(
        text.encode_utf16()
            .flat_map(|u| if be { u.to_be_bytes() } else { u.to_le_bytes() }),
    );
    v
}

/// 文本对比三条路径同源同号（UTF-16LE 带/不带 BOM、UTF-16BE；含「上」U+4E0A /「不」U+4E0D
/// 这类码元含 0x0A/0x0D 字节的常用字）：(a) compare_open 的块按正确解码行与正确行号对齐，
/// (b) compare_detail 相等块 / 变更块文本正确，(c) compare_search 命中行号指向视图显示的同一行，
/// (d) 含此类字符的一行改动恰好报一个变更行。GB18030 / UTF-8 为对照（行为不变）。
#[test]
fn compare_text_paths_agree_on_utf16_lines() {
    let registry = OoxmlRegistry::default();
    let a_text = "甲\r\n上不\n\n不上";
    let b_text = "甲\r\n不上\n\n不上";
    let cases: [(&str, bool, bool); 4] = [
        ("UTF-16LE", false, true),
        ("UTF-16LE", false, false),
        ("UTF-16BE", true, true),
        ("UTF-8", false, false),
    ];
    for (enc, be, bom) in cases {
        let tag = format!("{enc}-{}", bom);
        let bytes = |t: &str| {
            if enc == "UTF-8" {
                t.as_bytes().to_vec()
            } else {
                utf16_bytes(t, be, bom)
            }
        };
        let a = temp_bin(&format!("agree-{tag}-a.txt"), &bytes(a_text));
        let b = temp_bin(&format!("agree-{tag}-b.txt"), &bytes(b_text));
        let state =
            compare::input_state(std::path::Path::new(&a), std::path::Path::new(&b)).unwrap();
        // (a) 块坐标：1 等值行、1 个 replace（第 2 行）、2 等值行；(d) 恰好一个变更行
        let opened = compare_open_text(&a, &b, state).unwrap();
        assert_eq!(opened.meta_a.lines, 4, "{tag}: 行数 = 逻辑行数");
        assert_eq!(opened.meta_a.encoding.as_str(), enc, "{tag}: 探测编码");
        let kinds: Vec<(&str, u64, u64)> = opened
            .blocks
            .iter()
            .map(|x| (x.kind.as_str(), x.a_start, x.a_end))
            .collect();
        assert_eq!(
            kinds,
            vec![("equal", 1, 1), ("replace", 2, 2), ("equal", 3, 4)],
            "{tag}"
        );
        // (b) 详情：变更块第 2 行两侧文本、相等块第 3-4 行文本（去换行）
        let det = compare_detail_impl(&registry, &a, &b, 2, 2, 2, 2, false, false).unwrap();
        assert_eq!(
            (det[0][0].no, det[0][0].text.as_str()),
            (2, "上不"),
            "{tag}"
        );
        assert_eq!(
            (det[1][0].no, det[1][0].text.as_str()),
            (2, "不上"),
            "{tag}"
        );
        let eq = compare_detail_impl(&registry, &a, &b, 3, 4, 3, 4, false, false).unwrap();
        let texts: Vec<(u64, &str)> = eq[0].iter().map(|l| (l.no, l.text.as_str())).collect();
        assert_eq!(texts, vec![(3, ""), (4, "不上")], "{tag}");
        // (c) 搜索命中行号 = 视图显示的同一行（命中行的详情文本含关键词）
        let hits =
            compare_search_impl(&registry, &a, &a, "不上", &plain_opts(), false, false).unwrap();
        assert_eq!(hits.matches, vec![hit("a", 4), hit("b", 4)], "{tag}");
        let hits =
            compare_search_impl(&registry, &a, &a, "上", &plain_opts(), false, false).unwrap();
        assert_eq!(
            hits.matches,
            vec![hit("a", 2), hit("a", 4), hit("b", 2), hit("b", 4)],
            "{tag}"
        );
        for h in &hits.matches {
            let d = compare_detail_impl(
                &registry, &a, &a, h.line, h.line, h.line, h.line, false, false,
            )
            .unwrap();
            assert!(
                d[0][0].text.contains("上"),
                "{tag}: 第 {} 行详情应含关键词",
                h.line
            );
        }
        // 行级徽标：LE CRLF vs LF → eol；LE vs BE 同文 → encoding（UTF-16 徽标须按字符而非错位字节）
        if enc == "UTF-16LE" && bom {
            let lf = temp_bin(
                "agree-le-lf.txt",
                &utf16_bytes("甲\n上不\n\n不上", false, true),
            );
            let eol = compare_detail_impl(&registry, &a, &lf, 1, 1, 1, 1, false, false).unwrap();
            assert_eq!(eol[0][0].line_cat.as_deref(), Some("eol"), "CRLF vs LF");
            assert_eq!(eol[0][0].text, "甲");
            let be = temp_bin("agree-be.txt", &utf16_bytes(a_text, true, true));
            let encb = compare_detail_impl(&registry, &a, &be, 2, 2, 2, 2, false, false).unwrap();
            assert_eq!(
                encb[0][0].line_cat.as_deref(),
                Some("encoding"),
                "LE vs BE 同文异码"
            );
            assert_eq!(encb[1][0].text, "上不");
        }
    }
    // 对照：GB18030（字节路径，行为不变）
    let a = temp_bin(
        "agree-gb-a.txt",
        &crate::encoding::encode(a_text, "GB18030").unwrap(),
    );
    let b = temp_bin(
        "agree-gb-b.txt",
        &crate::encoding::encode(b_text, "GB18030").unwrap(),
    );
    let state = compare::input_state(std::path::Path::new(&a), std::path::Path::new(&b)).unwrap();
    let opened = compare_open_text(&a, &b, state).unwrap();
    assert_eq!(
        opened
            .blocks
            .iter()
            .map(|x| (x.kind.as_str(), x.a_start))
            .collect::<Vec<_>>(),
        vec![("equal", 1), ("replace", 2), ("equal", 3)]
    );
    let hits = compare_search_impl(&registry, &a, &a, "不上", &plain_opts(), false, false).unwrap();
    assert_eq!(hits.matches, vec![hit("a", 4), hit("b", 4)]);
    // (c) 超限行：compare_detail 显式哨兵
    let big = temp_bin(
        "agree-big.txt",
        &vec![b'a'; compare::MAX_COMPARE_LINE_BYTES + 1],
    );
    let err = compare_detail_impl(&registry, &big, &big, 1, 1, 1, 1, false, false).unwrap_err();
    assert_eq!(err.to_string(), "CMP_DETAIL_LINE_LIMIT:1MiB");
}

/// 编码转换另存核心（同步 impl，命令薄包装）
#[test]
fn encode_convert_impl_gbk() {
    // 独占目录：并行用例可能共用 temp_dir 下其他名字，本用例收尾只删自己的文件
    let dir = std::env::temp_dir().join(format!("ZiEdit-cmp-test-enc-gbk-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let src = dir.join("enc-utf8.txt");
    std::fs::write(&src, "中文abc".as_bytes()).unwrap();
    let dst = dir.join("enc-gbk-out.txt");
    let n = super::encode_convert_impl(&src, &dst, "GBK").unwrap();
    assert_eq!(n, 7); // GBK：中文=4 字节 + abc
    assert_eq!(
        std::fs::read(&dst).unwrap(),
        [0xD6, 0xD0, 0xCE, 0xC4, b'a', b'b', b'c']
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// 转存到 UTF-32：按目标端序写 4 字节码元并补上 BOM——不带 BOM 的 UTF-32 重新打开时探测判不出端序。
#[test]
fn encode_convert_impl_utf32_writes_bom() {
    // 独占目录：本用例收尾时整目录删除，不能与并行用例共用 ZiEdit-cmp-test（会删掉别人的源文件）
    let dir = std::env::temp_dir().join("ZiEdit-cmp-test-enc-utf32");
    std::fs::create_dir_all(&dir).unwrap();
    let src = dir.join("enc-src-utf8.txt");
    std::fs::write(&src, "中文a".as_bytes()).unwrap();
    for (name, bom) in [
        ("UTF-32LE", [0xFFu8, 0xFE, 0x00, 0x00]),
        ("UTF-32BE", [0x00u8, 0x00, 0xFE, 0xFF]),
    ] {
        let dst = dir.join(format!("enc-{}.txt", name.to_ascii_lowercase()));
        let n = super::encode_convert_impl(&src, &dst, name).unwrap();
        assert_eq!(n, 4 + 3 * 4, "{name}: BOM + 3 个码元");
        let saved = std::fs::read(&dst).unwrap();
        assert!(saved.starts_with(&bom), "{name}: 必须带 BOM");
        assert_eq!(
            crate::encoding::decode(&saved, name),
            ("中文a".to_string(), false),
            "{name}"
        );
        let _ = std::fs::remove_file(&dst);
    }
    std::fs::remove_dir_all(&dir).unwrap();
}

/// 有损打开裁决：源字节解不出来（孤立代理码位 + 尾部残字节）的文件打开登记后，
/// 只改一行再普通保存必须被拒绝、原始字节一字不变；干净的 UTF-32 对照文件照常保存。
#[test]
fn lossy_open_blocks_in_place_save() {
    let dir = std::env::temp_dir().join(format!("ZiEdit-cmp-lossy-save-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let unit = |u: u32| u.to_le_bytes();
    // 损坏源：BOM + 0xD800（孤立代理 → U+FFFD）+ 'a' + 2 字节残尾
    let mut lossy = BOM32LE.to_vec();
    lossy.extend_from_slice(&unit(0xD800));
    lossy.extend_from_slice(&unit(b'a' as u32));
    lossy.extend_from_slice(&[0x41, 0x00]);
    let lossy_path = dir.join("lossy.txt");
    std::fs::write(&lossy_path, &lossy).unwrap();
    let (text, had_errors) = crate::encoding::decode(&lossy, "UTF-32LE");
    assert!(had_errors, "损坏源必须报有损");
    assert!(text.contains('\u{FFFD}'));
    crate::encoding::register_lossy_open(&lossy_path);
    let err = crate::commands::misc::text_save_impl(
        lossy_path.to_str().unwrap(),
        "只改了这一行".to_string(),
        "UTF-32LE",
        None,
        None,
        None,
    )
    .unwrap_err();
    assert!(
        err.to_string()
            .starts_with(crate::commands::misc::LOSSY_DECODE_SAVE_MESSAGE)
    );
    assert_eq!(
        std::fs::read(&lossy_path).unwrap(),
        lossy,
        "被拒的保存不得动原始字节"
    );
    // 清登记（模拟另存后重开干净文件）后可以保存：对照证明拒绝来自登记裁决而非编码本身
    crate::encoding::clear_lossy_open(&lossy_path);
    let stat = crate::commands::misc::text_save_impl(
        lossy_path.to_str().unwrap(),
        "只改了这一行".to_string(),
        "UTF-32LE",
        None,
        None,
        None,
    )
    .unwrap();
    assert_eq!(stat.len, 4 + 6 * 4, "BOM + 6 个码元");

    // 对照：干净 UTF-32 文件不受裁决影响
    let clean_path = dir.join("clean.txt");
    let mut clean = BOM32LE.to_vec();
    clean.extend_from_slice(&unit(b'a' as u32));
    clean.extend_from_slice(&unit(0x0A));
    std::fs::write(&clean_path, &clean).unwrap();
    crate::commands::misc::text_save_impl(
        clean_path.to_str().unwrap(),
        "b\n".to_string(),
        "UTF-32LE",
        None,
        None,
        None,
    )
    .unwrap();
    assert_eq!(
        std::fs::read(&clean_path).unwrap(),
        clean[..4]
            .iter()
            .copied()
            .chain(unit(b'b' as u32))
            .chain(unit(0x0A))
            .collect::<Vec<u8>>(),
        "干净文件正常写回（保留 BOM）"
    );
    std::fs::remove_dir_all(&dir).unwrap();
}

/// 规范化另存拒绝有损解码的来源：目标文件不得被创建。
#[test]
fn normalize_save_rejects_lossy_source() {
    let dir = std::env::temp_dir().join(format!("ZiEdit-cmp-lossy-norm-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let mut src = BOM32LE.to_vec();
    src.extend_from_slice(&0xD800_u32.to_le_bytes());
    let src_path = dir.join("src.txt");
    std::fs::write(&src_path, &src).unwrap();
    let dst = dir.join("dst.txt");
    let err = super::normalize_save_impl(
        src_path.to_str().unwrap(),
        dst.to_str().unwrap(),
        &compare::NormalizeOpts {
            strip_bom: false,
            nfc: false,
            newline: None,
            full_to_half: false,
        },
        None,
    )
    .unwrap_err();
    assert!(
        err.to_string()
            .starts_with(crate::commands::misc::LOSSY_DECODE_SAVE_MESSAGE)
    );
    assert!(!dst.exists(), "拒绝后不得落盘");
    std::fs::remove_dir_all(&dir).unwrap();
}

/// 编码转换只消费一次文件签名：正文自身的 U+FEFF 是内容，转换后仍在
/// （此前 trim_start_matches 会把连续前导 U+FEFF 全部删掉）。
#[test]
fn encode_convert_keeps_body_feff() {
    let dir = std::env::temp_dir().join(format!("ZiEdit-cmp-feff-conv-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let src = dir.join("src.txt");
    // 原文件 = UTF-8 BOM + 正文 U+FEFF + 'A'
    let original: Vec<u8> = b"\xEF\xBB\xBF"
        .iter()
        .copied()
        .chain("\u{FEFF}A".as_bytes().iter().copied())
        .collect();
    std::fs::write(&src, &original).unwrap();
    let dst = dir.join("dst.txt");
    super::encode_convert_impl(&src, &dst, "UTF-16LE").unwrap();
    // UTF-16LE：文件 BOM + 正文 U+FEFF + 'A'
    assert_eq!(
        std::fs::read(&dst).unwrap(),
        [0xFF, 0xFE, 0xFF, 0xFE, 0x41, 0x00]
    );
    std::fs::remove_dir_all(&dir).unwrap();
}
