use super::*;

/// docx：同内容 → 0 差异（按原始 ZIP 字节对比会噪声全红）；
/// 单段修改 → 恰好一个 replace 块（第 2 段）
#[test]
fn office_compare_docx_projection() {
    let a = docx_fixture("cmp-a.docx", "beta");
    let b = docx_fixture("cmp-b.docx", "beta");
    let c = docx_fixture("cmp-c.docx", "BETA");
    let registry = OoxmlRegistry::default();
    let state = compare::input_state(std::path::Path::new(&a), std::path::Path::new(&b)).unwrap();
    let same = compare_open_office(
        &registry,
        &a,
        &b,
        Some(OfficeKind::Docx),
        Some(OfficeKind::Docx),
        state,
        false,
        false,
    )
    .unwrap();
    assert!(!same.binary);
    assert_eq!(same.office_a, Some("docx"));
    assert_eq!(same.office_b, Some("docx"));
    assert!(!same.revisions);
    assert!(
        same.blocks.iter().all(|b| b.kind == "equal"),
        "同内容重存 → 0 差异，got {:?}",
        same.blocks
    );
    assert_eq!(same.meta_a.lines, 3);
    assert_eq!(same.meta_a.encoding, "-");
    assert_eq!(same.meta_a.bom, "");
    assert!(!same.degraded);
    assert!(same.enc_marks_a.is_empty());

    let state2 = compare::input_state(std::path::Path::new(&a), std::path::Path::new(&c)).unwrap();
    let diff = compare_open_office(
        &registry,
        &a,
        &c,
        Some(OfficeKind::Docx),
        Some(OfficeKind::Docx),
        state2,
        false,
        false,
    )
    .unwrap();
    let replaces: Vec<_> = diff.blocks.iter().filter(|b| b.kind == "replace").collect();
    assert_eq!(replaces.len(), 1, "单段修改 = 单 replace 块");
    assert_eq!((replaces[0].a_start, replaces[0].a_end), (2, 2));
    assert_eq!((replaces[0].b_start, replaces[0].b_end), (2, 2));
}

/// docx 修订标志传播：ins/del 出现 → revisions=true（对比头部如实告知终态口径）
#[test]
fn office_compare_docx_revisions_flag() {
    let plain = docx_fixture("rev-plain.docx", "beta");
    let xml =
        "<w:document xmlns:w='w'><w:p><w:ins><w:r><w:t>x</w:t></w:r></w:ins></w:p></w:document>";
    let marked = crate::ooxml::fixture(&[("word/document.xml", xml)], "rev-marked.docx");
    let registry = OoxmlRegistry::default();
    let state =
        compare::input_state(std::path::Path::new(&plain), std::path::Path::new(&marked)).unwrap();
    let res = compare_open_office(
        &registry,
        &plain,
        &marked,
        Some(OfficeKind::Docx),
        Some(OfficeKind::Docx),
        state,
        false,
        false,
    )
    .unwrap();
    assert!(res.revisions, "B 侧含修订 → 标志置位");
}

/// xlsx：sheet 头 + 行投影；改一格 = 单 replace（第 3 投影行 = 第 2 数据行）；
/// 元信息 encoding "-"（投影无编码语义）
#[test]
fn office_compare_xlsx_projection() {
    let a = xlsx_fixture("xl-a.xlsx", "old");
    let b = xlsx_fixture("xl-b.xlsx", "new");
    let registry = OoxmlRegistry::default();
    let state = compare::input_state(std::path::Path::new(&a), std::path::Path::new(&b)).unwrap();
    let res = compare_open_office(
        &registry,
        &a,
        &b,
        Some(OfficeKind::Xlsx),
        Some(OfficeKind::Xlsx),
        state,
        false,
        false,
    )
    .unwrap();
    assert_eq!(res.office_a, Some("xlsx"));
    // 投影：[sheet 头, "h1", "\told/new"] → 头两行等值 + 单行替换
    let replaces: Vec<_> = res.blocks.iter().filter(|b| b.kind == "replace").collect();
    assert_eq!(replaces.len(), 1, "got {:?}", res.blocks);
    assert_eq!((replaces[0].a_start, replaces[0].a_end), (3, 3));
    assert_eq!(res.meta_a.lines, 3);
    assert_eq!(res.meta_a.encoding, "-");
    // 相同内容 → 0 差异
    let c = xlsx_fixture("xl-c.xlsx", "old");
    let state2 = compare::input_state(std::path::Path::new(&a), std::path::Path::new(&c)).unwrap();
    let same = compare_open_office(
        &registry,
        &a,
        &c,
        Some(OfficeKind::Xlsx),
        Some(OfficeKind::Xlsx),
        state2,
        false,
        false,
    )
    .unwrap();
    assert!(same.blocks.iter().all(|b| b.kind == "equal"));
}

/// 变更块详情对「空侧」不得报错。
/// insert/delete 块的一侧坐标为 (0,0)——office 投影窗口若走 ooxml::window 校验会
/// 直接返回 OOXML_WINDOW，前端变更块显示「详情加载失败」（xlsx/docx 对实测复现）。
/// 现口径：0 基或倒序窗口 = 合法空窗口，投影总行数照常回报（与文本侧 read_lines_raw 同口径）。
#[test]
fn office_window_empty_side_is_valid() {
    let docx = docx_fixture("emp-a.docx", "beta");
    let xlsx = xlsx_fixture("emp-x.xlsx", "old");
    let registry = OoxmlRegistry::default();

    let (lines, total) =
        office_window(&registry, &docx, OfficeKind::Docx, 0, 0, false, false).unwrap();
    assert!(lines.is_empty(), "空侧不得产出投影行");
    assert_eq!(total, 3, "空侧仍回报投影总行数（alpha/beta/gamma）");

    // 倒序窗口（to < from）同样按空侧处理，不得再抛 OOXML_WINDOW
    let (lines2, total2) =
        office_window(&registry, &xlsx, OfficeKind::Xlsx, 5, 4, false, false).unwrap();
    assert!(lines2.is_empty());
    assert_eq!(total2, 3, "xlsx 投影 = sheet 头 + 2 行");

    // 回归护栏：正常窗口仍然取到行（修空侧不得把正常窗口也变空）
    let (lines3, _) =
        office_window(&registry, &docx, OfficeKind::Docx, 1, 2, false, false).unwrap();
    assert_eq!(lines3, vec!["alpha".to_string(), "beta".to_string()]);
}

/// 混合对：docx 投影 vs 原始文本行（提取文本对源文本的对比成立）；
/// 二进制文本侧仍按既有语义拒绝（binary=true，但 office 标记保留）
#[test]
fn office_compare_mixed_and_binary_refusal() {
    let a = docx_fixture("mix-a.docx", "beta");
    let txt = temp_txt("mix.txt", "alpha\nbeta\ngamma\n");
    let registry = OoxmlRegistry::default();
    let state = compare::input_state(std::path::Path::new(&a), std::path::Path::new(&txt)).unwrap();
    let res = compare_open_office(
        &registry,
        &a,
        &txt,
        Some(OfficeKind::Docx),
        None,
        state,
        false,
        false,
    )
    .unwrap();
    assert_eq!(res.office_a, Some("docx"));
    assert_eq!(res.office_b, None);
    assert!(!res.meta_b.encoding.is_empty(), "文本侧编码语义保留");
    assert!(
        res.blocks.iter().all(|b| b.kind == "equal"),
        "投影与等价文本 → 0 差异，got {:?}",
        res.blocks
    );
    // 二进制文本侧：.ppt 扩展名（无宽松许可候选，维持拒绝）；.doc 已支持
    let doc_bin = temp_bin("legacy.ppt", &[0u8; 100]);
    let state2 =
        compare::input_state(std::path::Path::new(&a), std::path::Path::new(&doc_bin)).unwrap();
    let refused = compare_open_office(
        &registry,
        &a,
        &doc_bin,
        Some(OfficeKind::Docx),
        None,
        state2,
        false,
        false,
    )
    .unwrap();
    assert!(refused.binary);
    assert!(refused.blocks.is_empty());
    assert_eq!(refused.office_a, Some("docx"));
}

/// PDF 对：诚实提示位，不出噪声 diff / 不误报 0 差异
#[test]
fn pdf_compare_reports_unsupported_without_noise() {
    let dir = std::env::temp_dir().join(format!("ZiEdit-cmp-pdf-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let a = dir.join("a.pdf");
    let b = dir.join("b.pdf");
    std::fs::write(&a, b"%PDF-1.4 fake").unwrap();
    std::fs::write(&b, b"%PDF-1.4 other").unwrap();
    let kind_a = compare::office::office_kind(&a);
    let kind_b = compare::office::office_kind(&b);
    assert_eq!((kind_a, kind_b), (None, None), "PDF 不走投影通道");
    // 命令层分支（compare_open 的 pdf_side 判定）：经 detect_fast 路由
    assert_eq!(crate::kind_detect::detect_fast(&a).language, Some("Pdf"));
    // 命令层：走 compare_open_text 的 pdf_side 分支——诚实提示位、不出块、不按原始字节出 diff
    let state = compare::input_state(&a, &b).unwrap();
    let opened = compare_open_text(&a.to_string_lossy(), &b.to_string_lossy(), state).unwrap();
    assert!(opened.pdf_unsupported, "PDF 对带诚实提示位");
    assert!(opened.blocks.is_empty(), "不出噪声 diff");
    assert!(!opened.binary, "不按原始字节出 diff");
    // 对照：普通文本对不带提示位，照常出块
    let c = dir.join("c.txt");
    let d = dir.join("d.txt");
    std::fs::write(&c, b"alpha\nbeta\n").unwrap();
    std::fs::write(&d, b"alpha\ngamma\n").unwrap();
    let state = compare::input_state(&c, &d).unwrap();
    let opened = compare_open_text(&c.to_string_lossy(), &d.to_string_lossy(), state).unwrap();
    assert!(!opened.pdf_unsupported);
    assert!(!opened.blocks.is_empty(), "文本对照对：有变更块");
    let _ = std::fs::remove_dir_all(&dir);
}

/// 扩围模式（docx 对）——页眉附加段 + 标题前缀参与 diff
#[test]
fn office_compare_extended_scope_changes_projection() {
    let doc_xml = "<w:document xmlns:w='w'><w:p><w:pPr><w:pStyle w:val='Heading1'/></w:pPr><w:r><w:t>标题</w:t></w:r></w:p></w:document>";
    let a = crate::ooxml::fixture(
        &[
            ("word/document.xml", doc_xml),
            (
                "word/header1.xml",
                "<w:hdr xmlns:w='w'><w:p><w:r><w:t>页眉A</w:t></w:r></w:p></w:hdr>",
            ),
        ],
        "ext-a.docx",
    );
    let b = crate::ooxml::fixture(
        &[
            ("word/document.xml", doc_xml),
            (
                "word/header1.xml",
                "<w:hdr xmlns:w='w'><w:p><w:r><w:t>页眉B</w:t></w:r></w:p></w:hdr>",
            ),
        ],
        "ext-b.docx",
    );
    let registry = OoxmlRegistry::default();
    let state = compare::input_state(std::path::Path::new(&a), std::path::Path::new(&b)).unwrap();
    // 默认（扩围关）：正文相同 → 0 差异
    let plain = compare_open_office(
        &registry,
        &a,
        &b,
        Some(OfficeKind::Docx),
        Some(OfficeKind::Docx),
        state,
        false,
        false,
    )
    .unwrap();
    assert!(plain.blocks.iter().all(|x| x.kind == "equal"));
    // 扩围开：正文带 H1 前缀 + 页眉附加段，页眉 A≠B → 差异恰好落在页眉行（第 3 行）
    let state2 = compare::input_state(std::path::Path::new(&a), std::path::Path::new(&b)).unwrap();
    let ext = compare_open_office(
        &registry,
        &a,
        &b,
        Some(OfficeKind::Docx),
        Some(OfficeKind::Docx),
        state2,
        false,
        true,
    )
    .unwrap();
    let replaces: Vec<_> = ext.blocks.iter().filter(|x| x.kind == "replace").collect();
    assert_eq!(replaces.len(), 1, "got {:?}", ext.blocks);
    assert_eq!(replaces[0].a_start, 3);
}

/// 判据：值同公式不同可检出——值投影 0 差异，公式投影恰好报一处
#[test]
fn office_compare_formula_mode_detects_formula_change() {
    let sheet = |f: &str| {
        format!(
            "<worksheet><sheetData><row r='1'><c r='A1'><f>{f}</f><v>2</v></c></row></sheetData></worksheet>"
        )
    };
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
                ("xl/worksheets/sheet1.xml", &sheet(f)),
            ],
            name,
        )
    };
    let a = mk("A1*2", "fml-a.xlsx");
    let b = mk("A1+A1", "fml-b.xlsx"); // 缓存值同为 2
    let registry = OoxmlRegistry::default();
    let state = compare::input_state(std::path::Path::new(&a), std::path::Path::new(&b)).unwrap();
    let values = compare_open_office(
        &registry,
        &a,
        &b,
        Some(OfficeKind::Xlsx),
        Some(OfficeKind::Xlsx),
        state,
        false,
        false,
    )
    .unwrap();
    assert!(
        values.blocks.iter().all(|x| x.kind == "equal"),
        "值投影：缓存值相同 → 0 差异，got {:?}",
        values.blocks
    );
    let state2 = compare::input_state(std::path::Path::new(&a), std::path::Path::new(&b)).unwrap();
    let formulas = compare_open_office(
        &registry,
        &a,
        &b,
        Some(OfficeKind::Xlsx),
        Some(OfficeKind::Xlsx),
        state2,
        true,
        false,
    )
    .unwrap();
    let replaces: Vec<_> = formulas
        .blocks
        .iter()
        .filter(|x| x.kind == "replace")
        .collect();
    assert_eq!(
        replaces.len(),
        1,
        "公式投影：公式不同 → 恰好一处，got {:?}",
        formulas.blocks
    );
    assert_eq!((replaces[0].a_start, replaces[0].a_end), (2, 2));
    // 窗口取行同口径：公式模式行文本
    let (lines, total) = office_window(&registry, &a, OfficeKind::Xlsx, 2, 2, true, false).unwrap();
    assert_eq!(total, 2);
    assert_eq!(lines, ["A1*2"]);
}

/// office_window：1 基窗口切片、越界空、xlsx 投影行取窗（含 sheet 头行）
#[test]
fn office_window_slicing() {
    let a = xlsx_fixture("win-a.xlsx", "v");
    let registry = OoxmlRegistry::default();
    let (lines, total) =
        office_window(&registry, &a, OfficeKind::Xlsx, 2, 3, false, false).unwrap();
    assert_eq!(total, 3);
    assert_eq!(lines, ["h1", "\tv"]);
    // 越界：from 超投影总行数 → 空（total 仍如实）
    let (none, t2) = office_window(&registry, &a, OfficeKind::Xlsx, 9, 12, false, false).unwrap();
    assert!(none.is_empty());
    assert_eq!(t2, 3);
    // docx：段落行窗口
    let d = docx_fixture("win-d.docx", "beta");
    let (dl, dt) = office_window(&registry, &d, OfficeKind::Docx, 2, 2, false, false).unwrap();
    assert_eq!(dt, 3);
    assert_eq!(dl, ["beta"]);
}

/// 性能实测：贴 10MiB 红线的 xlsx 与大 docx 的 Office 投影对比打开耗时，
/// 与同规模文本对比（hash_lines + diff_hashes）同量级。默认 #[ignore]（语料生成 +
/// 全量解析为秒级，日常门禁不跑）：
/// `cargo test --release --manifest-path src-tauri/Cargo.toml office_compare_perf -- --ignored --nocapture`
/// （release 才是发行口径；实测数据以 Office 对比第一批的本地性能收口记录为准）。
#[test]
#[ignore]
fn office_compare_perf_200k_scale_matches_text() {
    use std::time::Instant;
    let dir = std::env::temp_dir().join("ZiEdit-cmp-perf");
    std::fs::create_dir_all(&dir).unwrap();
    let registry = OoxmlRegistry::default();
    let run = |a: &str, b: &str, kind_a, kind_b| {
        let state = compare::input_state(std::path::Path::new(a), std::path::Path::new(b)).unwrap();
        let t = Instant::now();
        let res =
            compare_open_office(&registry, a, b, kind_a, kind_b, state, false, false).unwrap();
        (t.elapsed().as_millis(), res)
    };

    // —— 贴 10MiB 红线的 xlsx（1 列单位数取值）——
    // 记账口径见 xlsx::RecordsBuilder::push：行 Vec 头 + 首格稠密化 + 格 String 头 + 文本。
    // 64 位下 1 字节取值的单列行 = 24 + 24 + 24 + 1 = 73B，200,000 行仅结构开销就 ≈13.7MiB：
    // 不是贴红线的可行规模，而是必超限。按口径反推，夹具落在红线内 90% 以上。
    let row_head = std::mem::size_of::<Vec<String>>();
    let cell_head = std::mem::size_of::<String>();
    let bytes_per_row = row_head + 2 * cell_head + 1;
    let limit = crate::ooxml::TEXT_LIMIT;
    let budget = |rows: usize| rows * bytes_per_row;
    let rows: u32 = 135_000;
    // 夹具预算（上侧断言）：预计记账字节贴近红线且在红线内
    assert!(
        budget(rows as usize) >= limit * 9 / 10,
        "夹具应贴近红线：{}",
        budget(rows as usize)
    );
    assert!(
        budget(rows as usize) < limit,
        "夹具不得越线：{}",
        budget(rows as usize)
    );
    let xlsx_sheet = |row_count: u32, mutate: bool| {
        let mut s = String::with_capacity(16 << 20);
        s.push_str("<worksheet><sheetData>");
        for r in 1..=row_count {
            let v = if mutate && r == 100_000 { 9u32 } else { r % 10 };
            s.push_str(&format!(
                "<row r='{r}'><c r='A{r}' t='n'><v>{v}</v></c></row>"
            ));
        }
        s.push_str("</sheetData></worksheet>");
        s
    };
    // 完整 OPC 包（calamine 需 _rels/.rels 与 rel Type）
    let xlsx_meta: &[(&str, &str)] = &[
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
    ];
    let plain = xlsx_sheet(rows, false);
    let big = crate::ooxml::fixture(
        &[
            xlsx_meta[0],
            xlsx_meta[1],
            xlsx_meta[2],
            xlsx_meta[3],
            ("xl/worksheets/sheet1.xml", &plain),
        ],
        "perf-200k.xlsx",
    );
    // 同内容重存场景：字节拷贝成独立文件——投影按提取内容对比，与真实「不同 deflate
    // 流的同内容重存」等价；两侧独立解析（路径不同，注册表不命中）。
    let twin = dir.join("perf-200k-twin.xlsx");
    std::fs::copy(&big, &twin).unwrap();
    let twin = twin.to_string_lossy().into_owned();
    let (ms, same) = run(&big, &twin, Some(OfficeKind::Xlsx), Some(OfficeKind::Xlsx));
    println!("perf: xlsx {rows} rows same-content compare_open = {ms}ms");
    assert!(same.blocks.iter().all(|b| b.kind == "equal"));
    assert_eq!(same.meta_a.lines, u64::from(rows) + 1); // sheet 头 + 数据行
    let mutated = xlsx_sheet(rows, true);
    let big2 = crate::ooxml::fixture(
        &[
            xlsx_meta[0],
            xlsx_meta[1],
            xlsx_meta[2],
            xlsx_meta[3],
            ("xl/worksheets/sheet1.xml", &mutated),
        ],
        "perf-200k-mut.xlsx",
    );
    let (ms2, diff) = run(&big, &big2, Some(OfficeKind::Xlsx), Some(OfficeKind::Xlsx));
    println!("perf: xlsx {rows} rows one-cell-change compare_open = {ms2}ms");
    let replaces: Vec<_> = diff.blocks.iter().filter(|b| b.kind == "replace").collect();
    assert_eq!(replaces.len(), 1, "改一格恰好一处，got {:?}", diff.blocks);
    assert_eq!((replaces[0].a_start, replaces[0].a_end), (100_001, 100_001));

    // 夹具预算（下侧断言）：按口径再多一行即越线，同一夹具必须命中显式哨兵（绝不静默截断）
    let over_rows = (limit / bytes_per_row) as u32 + 1;
    assert!(
        budget(over_rows as usize) > limit,
        "越线夹具必须真的越线：{}",
        budget(over_rows as usize)
    );
    let over = crate::ooxml::fixture(
        &[
            xlsx_meta[0],
            xlsx_meta[1],
            xlsx_meta[2],
            xlsx_meta[3],
            ("xl/worksheets/sheet1.xml", &xlsx_sheet(over_rows, false)),
        ],
        "perf-over-limit.xlsx",
    );
    let over_state =
        compare::input_state(std::path::Path::new(&big), std::path::Path::new(&over)).unwrap();
    let err = compare_open_office(
        &registry,
        &big,
        &over,
        Some(OfficeKind::Xlsx),
        Some(OfficeKind::Xlsx),
        over_state,
        false,
        false,
    )
    .err()
    .expect("越线夹具必须被显式拒绝");
    assert!(
        err.to_string().contains("OOXML_TEXT_LIMIT"),
        "越线哨兵，got {err}"
    );

    // —— 大 docx（12 万段 × ~40 字符 ≈7.7MiB 提取文本）——
    let docx_xml = |mutate: bool| {
        let mut s = String::with_capacity(8 << 20);
        s.push_str("<w:document xmlns:w='w'>");
        for i in 0..120_000u32 {
            let tag = if mutate && i == 60_000 {
                "CHANGED-para"
            } else {
                "para"
            };
            s.push_str(&format!(
                "<w:p><w:r><w:t>{tag} {i:06} ——— padding text to body size</w:t></w:r></w:p>"
            ));
        }
        s.push_str("</w:document>");
        s
    };
    let dxml = docx_xml(false);
    let dmut = docx_xml(true);
    let d1 = crate::ooxml::fixture(&[("word/document.xml", &dxml)], "perf-docx.docx");
    let d2 = crate::ooxml::fixture(&[("word/document.xml", &dmut)], "perf-docx-mut.docx");
    let dtwin = dir.join("perf-docx-twin.docx");
    std::fs::copy(&d1, &dtwin).unwrap();
    let dtwin = dtwin.to_string_lossy().into_owned();
    let (dms, dsame) = run(&d1, &dtwin, Some(OfficeKind::Docx), Some(OfficeKind::Docx));
    println!("perf: docx 120k paragraphs same-content compare_open = {dms}ms");
    assert!(dsame.blocks.iter().all(|b| b.kind == "equal"));
    let (dms2, ddiff) = run(&d1, &d2, Some(OfficeKind::Docx), Some(OfficeKind::Docx));
    println!("perf: docx 120k paragraphs one-para-change compare_open = {dms2}ms");
    assert_eq!(
        ddiff.blocks.iter().filter(|b| b.kind == "replace").count(),
        1
    );

    // —— 同规模文本基线（对比量级参照）——
    let txt = dir.join("perf-200k.txt");
    let mut body = String::with_capacity(4 << 20);
    for r in 1..=200_000u32 {
        body.push_str(&format!("{r}\n"));
    }
    std::fs::write(&txt, body.as_bytes()).unwrap();
    let t = Instant::now();
    let (ha, _) = compare::hash_lines(&txt, "UTF-8", compare::LINE_LIMIT).unwrap();
    let (hb, _) = compare::hash_lines(&txt, "UTF-8", compare::LINE_LIMIT).unwrap();
    let blocks = compare::diff_hashes(&ha, &hb);
    println!(
        "perf: text 200k lines hash_lines x2 + diff = {}ms ({} blocks)",
        t.elapsed().as_millis(),
        blocks.len()
    );
    let _ = std::fs::remove_dir_all(&dir);
}
