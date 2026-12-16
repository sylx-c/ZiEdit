use super::*;

// ---- 编码感知行界（UTF-16 按码元 U+000A 切行；其余编码保持字节扫描）----

/// 路径钉死：只有 UTF-16LE/BE 走码元感知路径；UTF-8 与全部面向字节的编码（GBK/GB18030/
/// Shift_JIS/Big5/EUC-KR/Latin-1…）的尾字节不可能是 0x0A/0x0D，必须保持字节扫描路径，
/// 不得为它们增加探测或逐行解码。未知名按 UTF-8 字节路径。
#[test]
fn line_codec_paths_are_pinned() {
    assert_eq!(
        line_codec_of("UTF-16LE"),
        LineCodec::Utf16 { big_endian: false }
    );
    assert_eq!(
        line_codec_of("UTF-16BE"),
        LineCodec::Utf16 { big_endian: true }
    );
    for name in [
        "UTF-8",
        "utf-8",
        "GBK",
        "GB18030",
        "Shift_JIS",
        "Big5",
        "EUC-KR",
        "windows-1252",
        "ISO-8859-1",
        "UTF-32LE",
        "",
        "no-such-encoding",
    ] {
        assert_eq!(line_codec_of(name), LineCodec::Byte, "{name}");
    }
    assert_eq!(LineCodec::Byte.unit(), 1);
    assert_eq!(LineCodec::Utf16 { big_endian: false }.unit(), 2);
}

/// 行尾剥离按编码：字节路径剥 `\n`/`\r` 字节；UTF-16 剥换行/回车码元（LE `0A 00`、BE `00 0A`）。
#[test]
fn strip_line_terminator_per_codec() {
    assert_eq!(strip_line_terminator(b"a\r\n", "UTF-8"), b"a");
    assert_eq!(strip_line_terminator(b"a\n", "GBK"), b"a");
    assert_eq!(strip_line_terminator(b"a", "UTF-8"), b"a");
    assert_eq!(
        strip_line_terminator(&[0x61, 0x00, 0x0D, 0x00, 0x0A, 0x00], "UTF-16LE"),
        &[0x61, 0x00][..]
    );
    assert_eq!(
        strip_line_terminator(&[0x00, 0x61, 0x00, 0x0A], "UTF-16BE"),
        &[0x00, 0x61][..]
    );
    // 不以换行码元结尾：原样
    assert_eq!(
        strip_line_terminator(&[0x0A, 0x4E], "UTF-16LE"),
        &[0x0A, 0x4E][..],
        "「上」(U+4E0A) 的 LE 码元不是行尾"
    );
}

/// UTF-16 行界按码元判定：「上」U+4E0A / 「不」U+4E0D 的码元含 0x0A/0x0D 字节，按原始字节
/// 切行会把它们劈开、行数虚增、逐行解码错位（不能按字节切 UTF-16 文本）。
/// 断言：行数 = 逻辑行数；原始行 = 该行的精确编码字节（首行含 BOM）；解码文本 = 逻辑行；
/// 窗口取行（锚点路径）与顺序扫描一致；无 BOM 同样成立。
#[test]
fn utf16_line_boundaries_are_code_units_not_bytes() {
    let dir = std::env::temp_dir().join(format!("ZiEdit-cmp-utf16-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    // 4 个逻辑行：CRLF 行、「上不」行、空行、无尾换行的「不上」行
    let text = "甲\r\n上不\n\n不上";
    let expected = ["甲", "上不", "", "不上"];
    let terminators = ["\r\n", "\n", "\n", ""];
    for (enc, be) in [("UTF-16LE", false), ("UTF-16BE", true)] {
        for with_bom in [true, false] {
            let unit = |s: &str| -> Vec<u8> {
                s.encode_utf16()
                    .flat_map(|u| if be { u.to_be_bytes() } else { u.to_le_bytes() })
                    .collect()
            };
            let mut bytes = Vec::new();
            if with_bom {
                bytes.extend(if be { [0xFE, 0xFF] } else { [0xFF, 0xFE] });
            }
            bytes.extend(unit(text));
            // 证明按字节切必然出错：原始字节里的 0x0A 多于真实换行数（3）
            assert!(
                bytes.iter().filter(|&&b| b == 0x0A).count() > 3,
                "{enc} bom={with_bom}"
            );
            let tag = format!("{enc}-{}", with_bom);
            let p = dir.join(format!("{tag}.txt"));
            std::fs::write(&p, &bytes).unwrap();
            // (a) compare_open 的行哈希来源：行数与每行解码文本哈希
            let (hashes, total) = hash_lines(&p, enc, LINE_LIMIT).unwrap();
            assert_eq!(
                (hashes.len(), total as usize),
                (4, 4),
                "{tag}: 行数 = 逻辑行数"
            );
            for (i, h) in hashes.iter().enumerate() {
                assert_eq!(
                    h.text,
                    hash_of(&expected[i].to_string()),
                    "{tag}: 第 {} 行解码文本",
                    i + 1
                );
            }
            // 原始行 = 精确编码字节（含换行码元；首行含 BOM）
            let raw = read_lines_raw(&p, 1, u64::MAX, enc).unwrap();
            assert_eq!(raw.len(), 4, "{tag}");
            for i in 0..4 {
                let mut want = if i == 0 && with_bom {
                    bytes[..2].to_vec()
                } else {
                    Vec::new()
                };
                want.extend(unit(&format!("{}{}", expected[i], terminators[i])));
                assert_eq!(raw[i], want, "{tag}: 第 {} 行原始字节", i + 1);
            }
            // 搜索行源：行号与文本
            let lines: Vec<(u64, String)> = DecodedLines::new(&p, enc)
                .unwrap()
                .map(Result::unwrap)
                .collect();
            assert_eq!(
                lines,
                expected
                    .iter()
                    .enumerate()
                    .map(|(i, s)| (i as u64 + 1, s.to_string()))
                    .collect::<Vec<_>>(),
                "{tag}"
            );
        }
    }
    // 锚点路径：>4KB 前缀后再放特殊行，窗口取行必须与顺序扫描一致
    let mut bytes = vec![0xFF, 0xFE];
    let prefix: String = (0..2000u32).map(|i| format!("row{i}\n")).collect();
    bytes.extend(prefix.encode_utf16().flat_map(u16::to_le_bytes));
    bytes.extend(text.encode_utf16().flat_map(u16::to_le_bytes));
    let p = dir.join("anchored.txt");
    std::fs::write(&p, &bytes).unwrap();
    let (_, total) = hash_lines(&p, "UTF-16LE", LINE_LIMIT).unwrap();
    assert_eq!(total, 2004);
    let win = read_lines_raw(&p, 2001, 2004, "UTF-16LE").unwrap();
    assert_eq!(win.len(), 4);
    assert_eq!(crate::encoding::decode(&win[1], "UTF-16LE").0, "上不\n");
    assert_eq!(crate::encoding::decode(&win[3], "UTF-16LE").0, "不上");
    let hits: Vec<(u64, String)> = DecodedLines::new(&p, "UTF-16LE")
        .unwrap()
        .map(Result::unwrap)
        .filter(|(_, t)| t.contains('上'))
        .collect();
    assert_eq!(
        hits,
        vec![(2002, "上不".to_string()), (2004, "不上".to_string())]
    );
    std::fs::remove_dir_all(&dir).unwrap();
}

/// 降级路径 hash_windows 的行号区间按同一行界判决：UTF-16 「上」的 0x0A 字节不是换行，
/// 窗口行区间末行 = 逻辑行数（不能按字节数虚增）。
#[test]
fn hash_windows_counts_utf16_newline_units() {
    let dir = std::env::temp_dir().join(format!("ZiEdit-cmp-win16-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    // 3000 行「上\n」：LE 每行 4 字节 = 12000 字节 → 3 个窗口；原始 0x0A 字节 6000 个
    let mut bytes = vec![0xFF, 0xFE];
    bytes.extend(
        std::iter::repeat_n("上\n", 3000)
            .flat_map(str::encode_utf16)
            .flat_map(u16::to_le_bytes),
    );
    let p = dir.join("win16.txt");
    std::fs::write(&p, &bytes).unwrap();
    let (hashes, lines) = hash_windows(&p, "UTF-16LE").unwrap();
    assert_eq!(hashes.len(), 3);
    assert_eq!(lines.last().unwrap().1, 3000, "末窗口末行 = 逻辑行数");
    let (_, total) = hash_lines(&p, "UTF-16LE", LINE_LIMIT).unwrap();
    assert_eq!(total, 3000, "与行级路径行数一致");
    std::fs::remove_dir_all(&dir).unwrap();
}

/// 单行超过 MAX_COMPARE_LINE_BYTES：read_lines_raw 显式哨兵 `CMP_DETAIL_LINE_LIMIT:1MiB`
/// （不能无界缓冲整行）；hash_lines 的降级信号不变；UTF-16 同样有界。
#[test]
fn read_lines_raw_oversize_line_is_explicit() {
    let dir = std::env::temp_dir().join(format!("ZiEdit-cmp-linecap-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let p = dir.join("big.txt");
    let mut bytes = vec![b'a'; MAX_COMPARE_LINE_BYTES + 1];
    bytes.push(b'\n');
    std::fs::write(&p, &bytes).unwrap();
    let err = read_lines_raw(&p, 1, 1, "UTF-8").unwrap_err();
    assert_eq!(err.to_string(), "CMP_DETAIL_LINE_LIMIT:1MiB");
    let (_, total) = hash_lines(&p, "UTF-8", LINE_LIMIT).unwrap();
    assert!(total > LINE_LIMIT, "hash_lines 仍以超 cap 信号触发降级");
    // 恰到上限：放行
    std::fs::write(&p, vec![b'a'; MAX_COMPARE_LINE_BYTES]).unwrap();
    assert_eq!(read_lines_raw(&p, 1, 1, "UTF-8").unwrap().len(), 1);
    // UTF-16：按码元切行的行同样受字节上限约束
    let mut u16bytes = vec![0xFF, 0xFE];
    u16bytes.extend(
        std::iter::repeat_n(0x0061u16, MAX_COMPARE_LINE_BYTES / 2 + 1).flat_map(u16::to_le_bytes),
    );
    u16bytes.extend([0x0A, 0x00]);
    let p16 = dir.join("big-le.txt");
    std::fs::write(&p16, &u16bytes).unwrap();
    assert_eq!(
        read_lines_raw(&p16, 1, 1, "UTF-16LE")
            .err()
            .unwrap()
            .to_string(),
        "CMP_DETAIL_LINE_LIMIT:1MiB"
    );
    assert!(matches!(
        DecodedLines::new(&p16, "UTF-16LE").unwrap().next(),
        Some(Err(SearchError::LineLimit))
    ));
    std::fs::remove_dir_all(&dir).unwrap();
}

/// 用指定容量的读缓冲逐行扫描（行号、解码文本、原始行字节）
fn scan_with_capacity(path: &Path, enc: &str, capacity: usize) -> Vec<(u64, String, Vec<u8>)> {
    let mut sc = LineScanner::new(
        BufReader::with_capacity(capacity, File::open(path).unwrap()),
        enc,
    );
    let mut out = Vec::new();
    while let Some(line) = sc.next_line().unwrap() {
        out.push((line.no, line.text.to_string(), line.raw.to_vec()));
    }
    out
}

/// 旧式单回车行尾：lone `\r` 与 `\r\n`、`\n` 同为行界（CRLF 只算一个），行界旁的汉字码元含
/// 0x0D / 0x0A 字节也不受影响；行级哈希、解码行源、窗口取行、降级窗口的行号口径一致。
/// 读缓冲取 1–7 字节逐个试：回车落在批尾、CRLF 被批边界分开、半个码元跨批都不改变结果。
#[test]
fn lone_carriage_return_is_a_line_boundary() {
    let dir = std::env::temp_dir().join(format!("ZiEdit-cmp-cr-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    // 行与行尾：CRLF、lone CR、LF、只有一个回车的空行、以 lone CR 收尾的文件
    let pieces = ["一\r\n", "二不\r", "三上\n", "\r", "四\r"];
    let texts = ["一", "二不", "三上", "", "四"];
    for (name, enc) in [
        ("cr-utf8.txt", "UTF-8"),
        ("cr-le.txt", "UTF-16LE"),
        ("cr-be.txt", "UTF-16BE"),
    ] {
        let utf16 = enc != "UTF-8";
        let big_endian = enc == "UTF-16BE";
        let mut raws: Vec<Vec<u8>> = Vec::new();
        for (k, piece) in pieces.iter().enumerate() {
            let mut raw = Vec::new();
            if k == 0 && utf16 {
                raw.extend_from_slice(if big_endian {
                    &[0xFE, 0xFF]
                } else {
                    &[0xFF, 0xFE]
                });
            }
            if utf16 {
                raw.extend(piece.encode_utf16().flat_map(|u| {
                    if big_endian {
                        u.to_be_bytes()
                    } else {
                        u.to_le_bytes()
                    }
                }));
            } else {
                raw.extend_from_slice(piece.as_bytes());
            }
            raws.push(raw);
        }
        let p = dir.join(name);
        std::fs::write(&p, raws.concat()).unwrap();
        let (_, total) = hash_lines(&p, enc, LINE_LIMIT).unwrap();
        assert_eq!(total, texts.len() as u64, "{enc}: 行数");
        let decoded: Vec<(u64, String)> = DecodedLines::new(&p, enc)
            .unwrap()
            .map(Result::unwrap)
            .collect();
        let expected: Vec<(u64, String)> = texts
            .iter()
            .enumerate()
            .map(|(k, text)| (k as u64 + 1, text.to_string()))
            .collect();
        assert_eq!(decoded, expected, "{enc}: 解码行");
        assert_eq!(
            read_lines_raw(&p, 1, texts.len() as u64, enc).unwrap(),
            raws,
            "{enc}: 原始行字节"
        );
        let (_, windows) = hash_windows(&p, enc).unwrap();
        assert_eq!(
            windows.last().unwrap().1,
            texts.len() as u64,
            "{enc}: 窗口行号"
        );
        let whole: Vec<(u64, String, Vec<u8>)> = decoded
            .into_iter()
            .zip(&raws)
            .map(|((no, text), raw)| (no, text, raw.clone()))
            .collect();
        assert_eq!(
            scan_with_capacity(&p, enc, 1 << 20),
            whole,
            "{enc}: 整块读取"
        );
        for capacity in 1..=7 {
            assert_eq!(
                scan_with_capacity(&p, enc, capacity),
                whole,
                "{enc}: 缓冲 {capacity} 字节"
            );
        }
    }
    std::fs::remove_dir_all(&dir).unwrap();
}

/// 行界被 64KB 块 / 4KB 窗口边界分开：块 0 以回车收尾、块 1 以换行起头（CRLF 被块边界分开，只算一个
/// 行界）；块 1 以 lone `\r` 收尾；其后是不带行界的末行。锚点定位与顺序扫描同号。
#[test]
fn carriage_return_across_block_boundaries() {
    use crate::file_engine::CHUNK;
    let dir = std::env::temp_dir().join(format!("ZiEdit-cmp-cr-block-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let unit = |text: &str| {
        text.encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect::<Vec<u8>>()
    };
    let byte_lines: Vec<Vec<u8>> = vec![
        [vec![b'a'; CHUNK - 1], b"\r\n".to_vec()].concat(),
        [vec![b'b'; CHUNK - 2], b"\r".to_vec()].concat(),
        b"last".to_vec(),
    ];
    let utf16_lines: Vec<Vec<u8>> = vec![
        [
            vec![0xFF, 0xFE],
            unit(&"a".repeat(CHUNK / 2 - 2)),
            unit("\r\n"),
        ]
        .concat(),
        [unit(&"b".repeat(CHUNK / 2 - 2)), unit("\r")].concat(),
        unit("last"),
    ];
    for (name, enc, lines) in [
        ("block-utf8.txt", "UTF-8", byte_lines),
        ("block-le.txt", "UTF-16LE", utf16_lines),
    ] {
        let bytes = lines.concat();
        // 行界确实落在块边界上：块 0 的最后是回车，块 1 的开头是换行
        let (cr, lf) = if enc == "UTF-8" {
            (1usize, 1usize)
        } else {
            (2usize, 2usize)
        };
        let first = &lines[0];
        assert_eq!(
            &bytes[CHUNK - cr..CHUNK],
            &first[first.len() - cr - lf..first.len() - lf],
            "{enc}: 块 0 以回车收尾"
        );
        assert_eq!(
            &bytes[CHUNK..CHUNK + lf],
            &first[first.len() - lf..],
            "{enc}: 块 1 以换行起头"
        );
        let p = dir.join(name);
        std::fs::write(&p, &bytes).unwrap();
        let (_, total) = hash_lines(&p, enc, LINE_LIMIT).unwrap();
        assert_eq!(total, 3, "{enc}");
        let raw = read_lines_raw(&p, 1, 3, enc).unwrap();
        let lengths = |rows: &[Vec<u8>]| rows.iter().map(Vec::len).collect::<Vec<_>>();
        assert_eq!(lengths(&raw), lengths(&lines), "{enc}: 各行字节数");
        assert_eq!(
            read_lines_raw(&p, 1, 3, enc).unwrap(),
            lines,
            "{enc}: 全部行"
        );
        assert_eq!(
            read_lines_raw(&p, 2, 2, enc).unwrap(),
            lines[1..2].to_vec(),
            "{enc}: 第二行"
        );
        assert_eq!(
            read_lines_raw(&p, 3, 3, enc).unwrap(),
            lines[2..3].to_vec(),
            "{enc}: 末行"
        );
        let (_, windows) = hash_windows(&p, enc).unwrap();
        assert_eq!(windows.last().unwrap().1, 3, "{enc}: 末窗口末行");
        // 行号只增不减，相邻窗口首尾衔接
        for pair in windows.windows(2) {
            assert!(
                pair[1].0 >= pair[0].0 && pair[1].0 <= pair[0].1 + 1,
                "{enc}: {pair:?}"
            );
        }
        // 第 16 号窗口（0 基）以 CRLF 的换行半边起头：被它收掉的第一行也落在这个窗口里
        assert_eq!(windows[16], (1, 2), "{enc}");
    }
    std::fs::remove_dir_all(&dir).unwrap();
}

/// 行界判决的下标口径（单元测试）：
/// - UTF-16 回车后能看到的完整码元（下标 i+3 存在）即可判定 lone CR；
///   `a\rb` 的 `b` 恰在 EOF 时不得悬垂成 Pending。
/// - 码元对齐按缓冲区全局起点判定，批内偏移不改变对齐。
#[test]
fn utf16_terminator_lookahead_sees_full_unit_at_eof() {
    let le = |units: &[u16]| {
        units
            .iter()
            .flat_map(|u| u.to_le_bytes())
            .collect::<Vec<u8>>()
    };
    // a\r b：CR 后的完整码元恰在批尾
    let buf = le(&[u16::from(b'a'), 0x0D, u16::from(b'b')]);
    assert!(
        matches!(
            terminator_at(LineCodec::Utf16 { big_endian: false }, &buf, 2, 2),
            Hit::Len(2)
        ),
        "CR 后看到完整码元即可判 lone CR"
    );
    // a\r\n：CRLF 完整时 4 字节
    let crlf = le(&[u16::from(b'a'), 0x0D, 0x0A]);
    assert!(matches!(
        terminator_at(LineCodec::Utf16 { big_endian: false }, &crlf, 2, 2),
        Hit::Len(4)
    ));
    // a\r：CR 后没有字节才是 Pending
    let cr_only = le(&[u16::from(b'a'), 0x0D]);
    assert!(matches!(
        terminator_at(LineCodec::Utf16 { big_endian: false }, &cr_only, 2, 2),
        Hit::Pending
    ));
    // 只有半个码元放不下：不是行界
    let half = vec![b'a', 0x00, 0x0D];
    assert!(matches!(
        terminator_at(LineCodec::Utf16 { big_endian: false }, &half, 2, 2),
        Hit::No
    ));
}

/// 索引锚点须落在码元边界：UTF-16 内容里跨码元形似 LF 的字节对（奇数偏移上的
/// `0A 00`）不得被当成换行，否则锚点带出奇数偏移、详情从半个码元开始读错行。
/// 用「跳到第二行」的真实内容验证。
#[test]
fn nl_index_anchors_stay_unit_aligned_across_false_lf() {
    let dir = std::env::temp_dir().join(format!("ZiEdit-cmp-nl-anchor-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("anchor.txt");
    // 布局（UTF-16LE，字节偏移）：'a'×2047（0..4094）、U+0A14（4094=14, 4095=0A）、
    // U+4E00（4096=00, 4097=4E）、LF（4098=0A, 4099=00）、'b'（4100=62, 4101=00）、LF。
    // (4095,4096) 是跨码元的 `0A 00`：错误的对齐判定会把 4095 当行界，
    // 记下奇数偏移 4097 的锚点（行号还虚增）。
    let mut raw: Vec<u8> = Vec::new();
    for _ in 0..2047 {
        raw.extend_from_slice(&u16::from(b'a').to_le_bytes());
    }
    raw.extend_from_slice(&0x0A14_u16.to_le_bytes());
    raw.extend_from_slice(&0x4E00_u16.to_le_bytes());
    raw.extend_from_slice(&0x000A_u16.to_le_bytes());
    raw.extend_from_slice(&u16::from(b'b').to_le_bytes());
    raw.extend_from_slice(&0x000A_u16.to_le_bytes());
    std::fs::write(&path, &raw).unwrap();
    let codec = LineCodec::Utf16 { big_endian: false };
    let index = nl_index_cached(&path, codec).unwrap();
    assert!(
        index.anchors.iter().all(|a| a.offset % 2 == 0),
        "锚点必须落在码元边界：{:?}",
        index.anchors
    );
    // 跳到第二行：内容必须是 'b'，不得从半个码元或错误行开始
    let lines = read_lines_raw(&path, 2, 2, "UTF-16LE").unwrap();
    assert_eq!(lines.len(), 1);
    let (text, replaced) = crate::encoding::decode(&lines[0], "UTF-16LE");
    assert!(!replaced);
    assert_eq!(
        text.trim_end_matches(['\r', '\n']),
        "b",
        "第二行是 b：{text:?}"
    );
    std::fs::remove_dir_all(&dir).unwrap();
}

/// 逐字节分批的读入器：控制 fill_buf 的批长，验证跨批补 LF 的预算口径。
struct Chunky<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> Chunky<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }
}

impl std::io::Read for Chunky<'_> {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        let n = out.len().min(2).min(self.data.len() - self.pos);
        out[..n].copy_from_slice(&self.data[self.pos..self.pos + n]);
        self.pos += n;
        Ok(n)
    }
}

impl BufRead for Chunky<'_> {
    fn fill_buf(&mut self) -> std::io::Result<&[u8]> {
        let end = (self.pos + 2).min(self.data.len());
        Ok(&self.data[self.pos..end])
    }
    fn consume(&mut self, n: usize) {
        self.pos += n;
    }
}

/// 跨批补入的行界走同一预算入口：批尾回车 + 下一批换行时，
/// 补进来的 LF 也要计入单行上限——超限即整行放弃并报超限，不得悄悄超一行。
#[test]
fn cross_batch_lf_respects_line_cap() {
    // 字节路径：批长 2。批尾回车后的 LF 来自下一批：
    // cap=4 只放得下 "abc\r"（4 字节），补入的 LF 必须触发超限而不是越成 5 字节；
    // cap=5 时 CRLF 完整收下，第三行照常
    let data = b"abc\r\nd";
    // cap=4 只放得下 "abc\r"（4 字节）：跨批补入的 LF 计入预算 → 整行放弃并报超限
    // （旧实现会悄悄写进第 5 字节，返回 5 字节的「行」）
    let mut reader = PieceReader::new(Chunky::new(data), LineCodec::Byte);
    let mut raw = Vec::new();
    assert!(matches!(
        reader.read_piece(&mut raw, 4).unwrap(),
        Piece::TooLong
    ));
    assert!(raw.is_empty(), "超限即清空");
    // cap=5 时 CRLF 完整收下，下一行照常
    let mut reader = PieceReader::new(Chunky::new(data), LineCodec::Byte);
    let mut raw = Vec::new();
    assert!(matches!(
        reader.read_piece(&mut raw, 5).unwrap(),
        Piece::Line
    ));
    assert_eq!(raw, b"abc\r\n");
    let mut raw = Vec::new();
    assert!(matches!(
        reader.read_piece(&mut raw, 5).unwrap(),
        Piece::Line
    ));
    assert_eq!(raw, b"d");

    // UTF-16 路径：'a' + '\r' 两个码元共 4 字节，CRLF 的换行码元在下一批：
    // cap=5 放不下补入的码元 → 超限；cap=6 照常收下成 CRLF
    let mut data16: Vec<u8> = Vec::new();
    for u in [u16::from(b'a'), 0x0D, 0x0A, u16::from(b'b')] {
        data16.extend_from_slice(&u.to_le_bytes());
    }
    let mut reader = PieceReader::new(Chunky::new(&data16), LineCodec::Utf16 { big_endian: false });
    let mut raw = Vec::new();
    assert!(matches!(
        reader.read_piece(&mut raw, 5).unwrap(),
        Piece::TooLong
    ));
    assert!(raw.is_empty(), "超限即清空");
    let mut reader = PieceReader::new(Chunky::new(&data16), LineCodec::Utf16 { big_endian: false });
    let mut raw = Vec::new();
    assert!(matches!(
        reader.read_piece(&mut raw, 6).unwrap(),
        Piece::Line
    ));
    assert_eq!(raw, &data16[..6], "跨批 CRLF 完整收下");
}
