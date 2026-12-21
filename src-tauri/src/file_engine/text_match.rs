//! text_match —— 行内文本匹配的单一判决（大小写 / 全字 / 正则）。
//!
//! 纯函数、不依赖 tauri 运行时：文本查看态查找、全项目查找与 CSV 全记录查找都从这里取
//! 同一份口径，三条查找路径不会各自漂移；匹配逻辑放在引擎层，csv_edit 也就不必为了
//! 复用它而反向调用命令薄层。

/// 大小写折叠 + 偏移映射：`to_lowercase` 会改变字节数
/// （İ U+0130 2B → i̇ 3B；ß 2B → ss 2B 等），折叠串上的字节偏移不能直接当原文偏移用——
/// 调用方 `l[..col]` 遇非字符边界即 panic（release `panic=abort` 整进程退出）。
/// 构建折叠串时同步产出「折叠字节位 → 原文字节位」映射（每个折叠产出字节记其源字符起点；
/// 映射值恒为原文字符边界）。大小写敏感路径不折叠、映射为空（恒等）。
fn fold_with_map(line: &str) -> (String, Vec<usize>) {
    let mut hay = String::with_capacity(line.len());
    let mut map: Vec<usize> = Vec::with_capacity(line.len() + 4);
    for (b, ch) in line.char_indices() {
        for lc in ch.to_lowercase() {
            let before = hay.len();
            // 词尾小型西格玛（U+03C2）与 σ（U+03C3）逐字符折叠为同一字符：查找词与正文同口径
            hay.push(if lc == '\u{03C2}' { '\u{03C3}' } else { lc });
            // 逐字节登记（折叠字符可占多字节：U+0307 = 2B——每字节都要指向源字符起点）
            for _ in before..hay.len() {
                map.push(b);
            }
        }
    }
    (hay, map)
}

/// 折叠串字节位 → 原文字节位（map 为空=大小写敏感恒等；越界=行尾）
fn orig_byte(map: &[usize], line: &str, hay_at: usize) -> usize {
    if map.is_empty() {
        hay_at
    } else if hay_at < map.len() {
        map[hay_at]
    } else {
        line.len()
    }
}

/// 行内全部命中的**原文字节半开区间**（恒为字符边界；重复映射到同一原区间只计一次）。
pub fn find_all_ranges_in(
    l: &str,
    re: Option<&regex::Regex>,
    needle: &str,
    case_sensitive: bool,
    whole_word: bool,
) -> Vec<(usize, usize)> {
    let mut out: Vec<(usize, usize)> = Vec::new();
    let word = |ch: char| ch.is_alphanumeric() || ch == '_';
    if let Some(re) = re {
        for m in re.find_iter(l) {
            let before = l[..m.start()].chars().next_back().is_some_and(word);
            let after = l[m.end()..].chars().next().is_some_and(word);
            if !whole_word || (!before && !after) {
                let range = (m.start(), m.end());
                if out.last() != Some(&range) {
                    out.push(range);
                }
            }
        }
        return out;
    }
    let (hay, map): (String, Vec<usize>) = if case_sensitive {
        (l.to_string(), Vec::new())
    } else {
        fold_with_map(l)
    };
    let ned = if case_sensitive {
        needle.to_string()
    } else {
        // 与正文同一套逐字符折叠（str::to_lowercase 带上下文规则，词尾 Σ 会折成 U+03C2 而对不上）
        fold_with_map(needle).0
    };
    if ned.is_empty() {
        return out;
    }
    let orig_end = |hay_end: usize| -> usize {
        if map.is_empty() {
            hay_end
        } else if hay_end == 0 {
            0
        } else {
            let start = orig_byte(&map, l, hay_end - 1);
            start + l[start..].chars().next().map_or(0, char::len_utf8)
        }
    };
    let mut from = 0usize;
    while let Some(p) = hay[from..].find(ned.as_str()) {
        let at = from + p;
        let ends = at + ned.len();
        let before_ok = !whole_word || hay[..at].chars().next_back().is_none_or(|c| !word(c));
        let after_ok = !whole_word || hay[ends..].chars().next().is_none_or(|c| !word(c));
        if before_ok && after_ok {
            let range = (orig_byte(&map, l, at), orig_end(ends));
            if out.last() != Some(&range) {
                out.push(range);
            }
        }
        from = if whole_word {
            at + hay[at..].chars().next().map_or(1, char::len_utf8)
        } else {
            at + ned.len().max(1)
        };
    }
    out
}

/// 行内全部命中的**原文字节偏移**（恒为字符边界；列口径由调用方处理）。
/// 单一判决：文本查看态查找（text_find）、文件树全项目查找（find_in_files）与 CSV 全记录
/// 查找（csv_edit）共用本函数，大小写/全字/正则三种口径只此一处，查找路径不可能再各自漂移。
pub fn find_all_in(
    l: &str,
    re: Option<&regex::Regex>,
    needle: &str,
    case_sensitive: bool,
    whole_word: bool,
) -> Vec<usize> {
    find_all_ranges_in(l, re, needle, case_sensitive, whole_word)
        .into_iter()
        .map(|(start, _)| start)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn regex_whole_word_composition() {
        let re = regex::Regex::new("err").unwrap();
        assert_eq!(
            find_all_in("error err err_1 err-2", Some(&re), "err", true, true),
            vec![6, 16]
        );
    }

    #[test]
    fn whole_word_find_all() {
        // 通用词边界约定：- 与 _ 之外的非字母数字均算词边界（_ 算词内）；find_all_in 返回全部命中的字节偏移
        assert_eq!(
            find_all_in("error code err-101", None, "err", true, true),
            vec![11]
        );
        assert_eq!(
            find_all_in("an error here", None, "error", true, true),
            vec![3]
        );
        assert_eq!(
            find_all_in("errors here", None, "error", true, true),
            Vec::<usize>::new()
        );
        assert_eq!(
            find_all_in("err_code", None, "err", true, true),
            Vec::<usize>::new()
        );
        assert_eq!(
            find_all_in("plain find", None, "find", false, false),
            vec![6]
        );
        // 多命中一行全列出（计数/全部高亮依据）
        assert_eq!(
            find_all_in("err err err", None, "err", true, false),
            vec![0, 4, 8]
        );
        // 大小写不敏感
        assert_eq!(
            find_all_in("Err eRR", None, "err", false, false),
            vec![0, 4]
        );
    }

    #[test]
    fn find_case_fold_offset_map_rust02() {
        // to_lowercase 会变字节长（İ U+0130 2B → i̇ 3B、ß→ss），
        // 折叠串上的字节偏移不得直接当原文偏移（l[..col] 非边界 panic；release abort 杀进程）。
        let cols = find_all_in("İı", None, "ı", false, false);
        assert_eq!(cols, vec![2]); // İ 占 0..2，ı 在原文字节 2
        // KELVIN K（3B）→ k（1B）收缩：命中折叠位映射回原文字符起点（1）
        let cols2 = find_all_in("xKy", None, "k", false, false);
        assert_eq!(cols2, vec![1]);
        // 多命中 + 变长混合：原文字节偏移逐一正确
        let cols3 = find_all_in("aİbİc", None, "i", false, false);
        assert_eq!(cols3, vec![1, 4]);
        // 大小写敏感路径不受影响
        let cols4 = find_all_in("İı", None, "ı", true, false);
        assert_eq!(cols4, vec![2]);
        // 全字路径同样映射
        let cols5 = find_all_in("İ ı x", None, "ı", false, true);
        assert_eq!(cols5, vec![3]);
        // ASCII 快路径回归
        assert_eq!(find_all_in("abcABC", None, "b", false, false), vec![1, 4]);
    }

    #[test]
    fn shared_vectors_greek_dotted_i_and_cjk_ext() {
        // ΟΔΟΣ 搜自身、ΟΔΟΣ Σ 搜 ς、Σ σ ς 搜 σ（大小写不敏感归一 σ/ς）
        assert_eq!(
            find_all_ranges_in("ΟΔΟΣ", None, "ΟΔΟΣ", false, false),
            vec![(0, 8)]
        );
        assert_eq!(
            find_all_ranges_in("ΟΔΟΣ Σ", None, "ς", false, false),
            vec![(6, 8), (9, 11)]
        );
        assert_eq!(
            find_all_ranges_in("Σ σ ς", None, "σ", false, false),
            vec![(0, 2), (3, 5), (6, 8)]
        );
        // 大小写敏感保持区分
        assert_eq!(find_all_ranges_in("ΟΔΟΣ Σ", None, "ς", true, false), vec![]);
        // İ i 搜 i：İ 占 0..2B，i 占 3..4B
        assert_eq!(
            find_all_ranges_in("İ i", None, "i", false, false),
            vec![(0, 2), (3, 4)]
        );
        // 𠮷a a 全字搜 a：只命中最后一个 a（4+1+1 = 6）
        assert_eq!(
            find_all_ranges_in("𠮷a a", None, "a", false, true),
            vec![(6, 7)]
        );
    }
}
