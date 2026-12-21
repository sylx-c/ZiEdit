//! text_transform —— 纯结构诊断与文本提取引擎。
//! 特点：
//! - JSON 压缩仅去除字符串外空白，保留重复键与数字原词；
//! - JSON 路径提取遇重复键冲突时显式定位全部位置并停止，绝不擅取首末项；
//! - XML 校验禁用外部实体与任何网络/文件读取，精准报告行列位置；
//! - URL / Email / IP / 正则提取保留原序、重复与位置偏移。
use crate::error::ZiEditError;
use serde::Serialize;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TextLocation {
    pub line: usize,
    pub col: usize,
    pub offset: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExtractMatch {
    pub value: String,
    pub offset: usize,
    pub line: usize,
    pub col: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct JsonPathResult {
    pub found: bool,
    /// 若命中，为原始 JSON 词素切片（保留数字精度与字符串原貌；区分缺失与字面 null）。
    pub raw_value: Option<String>,
    pub is_null: bool,
    /// 若路径经过重复键，返回全部重复键的位置并拒绝静默取值。
    pub duplicate_key_locations: Vec<TextLocation>,
}

fn offset_to_loc(text: &str, offset: usize) -> TextLocation {
    let end = offset.min(text.length_safe());
    let mut line = 1;
    let mut col = 1;
    for ch in text[..end].chars() {
        if ch == '\n' {
            line += 1;
            col = 1;
        } else {
            col += 1;
        }
    }
    TextLocation {
        line,
        col,
        offset: end,
    }
}

trait StrLenSafe {
    fn length_safe(&self) -> usize;
}
impl StrLenSafe for str {
    fn length_safe(&self) -> usize {
        self.len()
    }
}

/// 验证 JSON 语法；失败返回含行列的错误消息。
fn validate_json_syntax(text: &str) -> Result<(), ZiEditError> {
    let res: Result<serde::de::IgnoredAny, _> = serde_json::from_str(text);
    if let Err(err) = res {
        return Err(ZiEditError::Msg(format!(
            "JSON_ERROR:{}:{}:{}",
            err.line(),
            err.column(),
            err
        )));
    }
    Ok(())
}

/// 保键、保数字原词的 JSON 压缩：仅剥离字符串字面量以外的 JSON 空白。
pub fn minify_json_preserve_tokens(text: &str) -> Result<String, ZiEditError> {
    validate_json_syntax(text)?;
    let mut out = String::with_capacity(text.len());
    let mut in_string = false;
    let mut escaped = false;
    for ch in text.chars() {
        if in_string {
            out.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
        } else if ch == '"' {
            in_string = true;
            out.push(ch);
        } else if !matches!(ch, ' ' | '\t' | '\r' | '\n') {
            out.push(ch);
        }
    }
    Ok(out)
}

/// 跳过 JSON 空白。
fn skip_ws(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() && matches!(bytes[i], b' ' | b'\t' | b'\r' | b'\n') {
        i += 1;
    }
    i
}

/// 解析 JSON 字符串起始于 `bytes[start] == b'"'`，返回 (解码字符串, 结束偏移(含引号后))。
fn scan_string(text: &str, start: usize) -> Result<(String, usize), ZiEditError> {
    let bytes = text.as_bytes();
    let mut i = start + 1;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => i += 2,
            b'"' => {
                let raw = &text[start..=i];
                let decoded: String = serde_json::from_str(raw).map_err(|e| {
                    ZiEditError::Msg(format!("JSON_ERROR:{}:{}:{e}", e.line(), e.column()))
                })?;
                return Ok((decoded, i + 1));
            }
            _ => i += 1,
        }
    }
    Err(ZiEditError::Msg(
        "JSON_ERROR:0:0:unterminated string".into(),
    ))
}

/// 跳过任意合法 JSON 值，返回结束偏移。
fn skip_value(text: &str, start: usize) -> Result<usize, ZiEditError> {
    let bytes = text.as_bytes();
    let i = skip_ws(bytes, start);
    if i >= bytes.len() {
        return Err(ZiEditError::Msg("JSON_ERROR:0:0:unexpected eof".into()));
    }
    match bytes[i] {
        b'"' => Ok(scan_string(text, i)?.1),
        b'{' => {
            let mut cur = skip_ws(bytes, i + 1);
            if cur < bytes.len() && bytes[cur] == b'}' {
                return Ok(cur + 1);
            }
            loop {
                cur = skip_ws(bytes, cur);
                let (_, after_key) = scan_string(text, cur)?;
                cur = skip_ws(bytes, after_key);
                if cur >= bytes.len() || bytes[cur] != b':' {
                    return Err(ZiEditError::Msg("JSON_ERROR:0:0:expected ':'".into()));
                }
                cur = skip_value(text, cur + 1)?;
                cur = skip_ws(bytes, cur);
                if cur < bytes.len() && bytes[cur] == b',' {
                    cur += 1;
                } else if cur < bytes.len() && bytes[cur] == b'}' {
                    return Ok(cur + 1);
                } else {
                    return Err(ZiEditError::Msg(
                        "JSON_ERROR:0:0:expected ',' or '}'".into(),
                    ));
                }
            }
        }
        b'[' => {
            let mut cur = skip_ws(bytes, i + 1);
            if cur < bytes.len() && bytes[cur] == b']' {
                return Ok(cur + 1);
            }
            loop {
                cur = skip_value(text, cur)?;
                cur = skip_ws(bytes, cur);
                if cur < bytes.len() && bytes[cur] == b',' {
                    cur += 1;
                } else if cur < bytes.len() && bytes[cur] == b']' {
                    return Ok(cur + 1);
                } else {
                    return Err(ZiEditError::Msg(
                        "JSON_ERROR:0:0:expected ',' or ']'".into(),
                    ));
                }
            }
        }
        _ => {
            let mut cur = i;
            while cur < bytes.len()
                && !matches!(
                    bytes[cur],
                    b',' | b'}' | b']' | b' ' | b'\t' | b'\r' | b'\n'
                )
            {
                cur += 1;
            }
            Ok(cur)
        }
    }
}

/// 路径段：对象键名或数组下标。
pub enum PathSegment<'a> {
    Key(&'a str),
    Index(usize),
}

/// 提取简单点/下标路径（如 `a.b[0].c`）。
/// 遇重复键则仅针对经过的该键报告全部重复位置并停止，无关路径仍可正常提取。
pub fn extract_json_path(
    text: &str,
    segments: &[PathSegment<'_>],
) -> Result<JsonPathResult, ZiEditError> {
    validate_json_syntax(text)?;
    let bytes = text.as_bytes();
    let mut cur = skip_ws(bytes, 0);
    for seg in segments {
        cur = skip_ws(bytes, cur);
        match seg {
            PathSegment::Key(target_key) => {
                if cur >= bytes.len() || bytes[cur] != b'{' {
                    return Ok(JsonPathResult {
                        found: false,
                        raw_value: None,
                        is_null: false,
                        duplicate_key_locations: Vec::new(),
                    });
                }
                let mut pos = skip_ws(bytes, cur + 1);
                let mut matches: Vec<(usize, usize)> = Vec::new();
                while pos < bytes.len() && bytes[pos] != b'}' {
                    let key_start = pos;
                    let (key, after_key) = scan_string(text, pos)?;
                    let colon = skip_ws(bytes, after_key);
                    let val_start = skip_ws(bytes, colon + 1);
                    let val_end = skip_value(text, val_start)?;
                    if key == *target_key {
                        matches.push((key_start, val_start));
                    }
                    pos = skip_ws(bytes, val_end);
                    if pos < bytes.len() && bytes[pos] == b',' {
                        pos = skip_ws(bytes, pos + 1);
                    }
                }
                if matches.len() > 1 {
                    return Ok(JsonPathResult {
                        found: false,
                        raw_value: None,
                        is_null: false,
                        duplicate_key_locations: matches
                            .into_iter()
                            .map(|(k, _)| offset_to_loc(text, k))
                            .collect(),
                    });
                }
                if let Some((_, val_start)) = matches.first() {
                    cur = *val_start;
                } else {
                    return Ok(JsonPathResult {
                        found: false,
                        raw_value: None,
                        is_null: false,
                        duplicate_key_locations: Vec::new(),
                    });
                }
            }
            PathSegment::Index(target_idx) => {
                if cur >= bytes.len() || bytes[cur] != b'[' {
                    return Ok(JsonPathResult {
                        found: false,
                        raw_value: None,
                        is_null: false,
                        duplicate_key_locations: Vec::new(),
                    });
                }
                let mut pos = skip_ws(bytes, cur + 1);
                let mut idx = 0usize;
                let mut hit = None;
                while pos < bytes.len() && bytes[pos] != b']' {
                    let val_start = pos;
                    let val_end = skip_value(text, val_start)?;
                    if idx == *target_idx {
                        hit = Some(val_start);
                        break;
                    }
                    idx += 1;
                    pos = skip_ws(bytes, val_end);
                    if pos < bytes.len() && bytes[pos] == b',' {
                        pos = skip_ws(bytes, pos + 1);
                    }
                }
                if let Some(val_start) = hit {
                    cur = val_start;
                } else {
                    return Ok(JsonPathResult {
                        found: false,
                        raw_value: None,
                        is_null: false,
                        duplicate_key_locations: Vec::new(),
                    });
                }
            }
        }
    }
    let val_start = skip_ws(bytes, cur);
    let val_end = skip_value(text, val_start)?;
    let raw = text[val_start..val_end].to_string();
    Ok(JsonPathResult {
        is_null: raw == "null",
        raw_value: Some(raw),
        found: true,
        duplicate_key_locations: Vec::new(),
    })
}

/// 严格离线校验 XML 语法（零外部实体展开、零网络读取），错误附字节与行列位置。
pub fn validate_xml(text: &str) -> Result<(), ZiEditError> {
    use quick_xml::Reader;
    use quick_xml::events::Event;
    let mut reader = Reader::from_str(text);
    loop {
        match reader.read_event() {
            Ok(Event::Eof) => return Ok(()),
            Ok(_) => {}
            Err(err) => {
                let offset = reader.buffer_position() as usize;
                let loc = offset_to_loc(text, offset);
                return Err(ZiEditError::Msg(format!(
                    "XML_ERROR:{}:{}:{err}",
                    loc.line, loc.col
                )));
            }
        }
    }
}

/// 提取 URL / Email / IPv4 或自定义正则（保留原序、重复与位置偏移）。
pub fn extract_patterns(
    text: &str,
    kind: &str,
    custom_regex: Option<&str>,
) -> Result<Vec<ExtractMatch>, ZiEditError> {
    let pattern = match kind {
        "url" => r"https?://[^\s<>()\[\]]+",
        "email" => r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}",
        "ip" => r"\b(?:\d{1,3}\.){3}\d{1,3}\b",
        "regex" => custom_regex.ok_or_else(|| ZiEditError::Msg("EMPTY_REGEX".into()))?,
        other => return Err(ZiEditError::Msg(format!("UNKNOWN_EXTRACT_KIND:{other}"))),
    };
    let re = regex::RegexBuilder::new(pattern)
        .size_limit(1 << 20)
        .dfa_size_limit(1 << 20)
        .build()
        .map_err(|e| ZiEditError::Msg(format!("Regex error: {e}")))?;
    let mut out = Vec::new();
    for m in re.find_iter(text) {
        let loc = offset_to_loc(text, m.start());
        out.push(ExtractMatch {
            value: m.as_str().to_string(),
            offset: loc.offset,
            line: loc.line,
            col: loc.col,
        });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_minify_and_path_preserve_numbers_duplicates_and_null() {
        let src = r#"{ "dup": 1, "dup": 2, "big": 900719925474099312345, "empty": null, "ok": { "v": 1.50 } }"#;
        let min = minify_json_preserve_tokens(src).unwrap();
        assert_eq!(
            min,
            r#"{"dup":1,"dup":2,"big":900719925474099312345,"empty":null,"ok":{"v":1.50}}"#
        );

        // 经过重复键 → 定位全部重复位置并停止
        let dup = extract_json_path(src, &[PathSegment::Key("dup")]).unwrap();
        assert!(!dup.found);
        assert_eq!(dup.duplicate_key_locations.len(), 2);

        // 无关路径仍可正常提取，且保留原词精度
        let big = extract_json_path(src, &[PathSegment::Key("big")]).unwrap();
        assert!(big.found);
        assert_eq!(big.raw_value.as_deref(), Some("900719925474099312345"));

        // 区分 null 与缺失
        let null_res = extract_json_path(src, &[PathSegment::Key("empty")]).unwrap();
        assert!(null_res.found && null_res.is_null);
        let miss_res = extract_json_path(src, &[PathSegment::Key("absent")]).unwrap();
        assert!(!miss_res.found && !miss_res.is_null);

        // 语法错误带行列
        assert!(
            minify_json_preserve_tokens("{ bad }")
                .unwrap_err()
                .to_string()
                .starts_with("JSON_ERROR:")
        );
    }

    #[test]
    fn xml_errors_and_pattern_extraction_keep_order_and_duplicates() {
        assert!(validate_xml("<root><a/></root>").is_ok());
        assert!(
            validate_xml("<root><a></root>")
                .unwrap_err()
                .to_string()
                .starts_with("XML_ERROR:")
        );

        let sample = "see https://a.test and a@b.co then https://a.test and 10.0.0.1";
        let urls = extract_patterns(sample, "url", None).unwrap();
        assert_eq!(urls.len(), 2);
        assert_eq!(urls[0].value, "https://a.test");
        assert_eq!(urls[1].value, "https://a.test");
        assert_eq!(
            extract_patterns(sample, "email", None).unwrap()[0].value,
            "a@b.co"
        );
        assert_eq!(
            extract_patterns(sample, "ip", None).unwrap()[0].value,
            "10.0.0.1"
        );
        assert!(extract_patterns(sample, "regex", Some("[unclosed")).is_err());
    }
}
