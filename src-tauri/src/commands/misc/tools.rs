use super::*;

const FORMAT_MAX_BYTES: usize = 20 * 1024 * 1024;

/// JSON 只读格式化（async + spawn_blocking：整文解析重排不冻结主线程）
#[tauri::command]
pub async fn format_json(text: String) -> Result<String, ZiEditError> {
    if text.len() > FORMAT_MAX_BYTES {
        return Err(ZiEditError::Msg("TOO_LARGE".into()));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let v: serde_json::Value = serde_json::from_str(&text)
            .map_err(|e| ZiEditError::Msg(format!("JSON parse error: {e}")))?;
        serde_json::to_string_pretty(&v).map_err(ZiEditError::Json)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// XML 只读格式化（quick-xml 流式事件重排缩进；
/// async + spawn_blocking：整文解析重排不冻结主线程
#[tauri::command]
pub async fn format_xml(text: String) -> Result<String, ZiEditError> {
    if text.len() > FORMAT_MAX_BYTES {
        return Err(ZiEditError::Msg("TOO_LARGE".into()));
    }
    tauri::async_runtime::spawn_blocking(move || format_xml_impl(&text))
        .await
        .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

fn format_xml_impl(text: &str) -> Result<String, ZiEditError> {
    use quick_xml::Reader;
    use quick_xml::Writer;
    use quick_xml::events::Event;
    let mut reader = Reader::from_str(text);
    reader.config_mut().trim_text(false);
    let mut out: Vec<u8> = Vec::new();
    let mut writer = Writer::new_with_indent(&mut out, b' ', 2);
    let mut depth: usize = 0;
    let mut pending_text = String::new();
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                flush_text(&mut writer, &mut pending_text)?;
                writer
                    .write_event(Event::Start(e.borrow()))
                    .map_err(|e| ZiEditError::Msg(e.to_string()))?;
                depth += 1;
            }
            Ok(Event::End(e)) => {
                flush_text(&mut writer, &mut pending_text)?;
                depth = depth.saturating_sub(1);
                writer
                    .write_event(Event::End(e.borrow()))
                    .map_err(|e| ZiEditError::Msg(e.to_string()))?;
            }
            Ok(Event::Empty(e)) => {
                flush_text(&mut writer, &mut pending_text)?;
                writer
                    .write_event(Event::Empty(e.borrow()))
                    .map_err(|e| ZiEditError::Msg(e.to_string()))?;
            }
            Ok(Event::Text(t)) => {
                let txt = quick_xml::escape::unescape(t.as_ref())
                    .map_err(|e| ZiEditError::Msg(e.to_string()))?;
                if !txt.trim().is_empty() {
                    pending_text.push_str(trim_indent(&txt));
                }
            }
            Ok(Event::CData(t)) => {
                flush_text(&mut writer, &mut pending_text)?;
                writer
                    .write_event(Event::CData(t))
                    .map_err(|e| ZiEditError::Msg(e.to_string()))?;
            }
            Ok(Event::Comment(t)) => {
                flush_text(&mut writer, &mut pending_text)?;
                writer
                    .write_event(Event::Comment(t))
                    .map_err(|e| ZiEditError::Msg(e.to_string()))?;
            }
            Ok(Event::Decl(t)) => {
                flush_text(&mut writer, &mut pending_text)?;
                writer
                    .write_event(Event::Decl(t))
                    .map_err(|e| ZiEditError::Msg(e.to_string()))?;
            }
            Ok(Event::PI(t)) => {
                flush_text(&mut writer, &mut pending_text)?;
                writer
                    .write_event(Event::PI(t))
                    .map_err(|e| ZiEditError::Msg(e.to_string()))?;
            }
            Ok(Event::GeneralRef(t)) => {
                flush_text(&mut writer, &mut pending_text)?;
                writer
                    .write_event(Event::GeneralRef(t))
                    .map_err(|e| ZiEditError::Msg(e.to_string()))?;
            }
            Ok(Event::DocType(t)) => {
                writer
                    .write_event(Event::DocType(t))
                    .map_err(|e| ZiEditError::Msg(e.to_string()))?;
            }
            Err(e) => return Err(ZiEditError::Msg(format!("XML parse error: {e}"))),
            Ok(Event::Eof) => break,
        }
    }
    flush_text(&mut writer, &mut pending_text)?;
    String::from_utf8(out).map_err(|e| ZiEditError::Msg(e.to_string()))
}

/// 只剥掉含换行的首尾空白（元素之间的缩进）；同一行内与子元素相邻的边界空格属于文本本身
/// （混合内容 `<p>Hello <b>world</b> again</p>`、`<t>Result: </t>`），格式化结果原样保留——
/// 否则词与词、文字与标记会粘连，复制格式化结果就改变了文档内容。
fn trim_indent(txt: &str) -> &str {
    let lead = txt.len() - txt.trim_start().len();
    let body = if txt[..lead].contains(['\n', '\r']) {
        &txt[lead..]
    } else {
        txt
    };
    let tail = body.trim_end().len();
    if body[tail..].contains(['\n', '\r']) {
        &body[..tail]
    } else {
        body
    }
}

fn flush_text<W: std::io::Write>(
    writer: &mut quick_xml::Writer<W>,
    pending: &mut String,
) -> Result<(), ZiEditError> {
    use quick_xml::events::{BytesText, Event};
    if !pending.is_empty() {
        writer
            .write_event(Event::Text(BytesText::new(pending)))
            .map_err(ZiEditError::Io)?;
        pending.clear();
    }
    Ok(())
}

/// 校验和（流式，1MB 缓冲）。async：GB 级文件计算不冻结主线程
#[tauri::command]
pub async fn checksum(path: String, algo: String) -> Result<String, ZiEditError> {
    crate::paths::reject_device_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || checksum_impl(&path, &algo))
        .await
        .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 校验和算法的强类型哈希器：算法在构造时一次性确定，消除下游按字符串
/// 再匹配并以 `unreachable!()` 兜底的不可达分支。
enum ChecksumHasher {
    Crc32(crc32fast::Hasher),
    Md5(md5::Md5),
    Sha1(sha1::Sha1),
    Sha256(sha2::Sha256),
}

impl ChecksumHasher {
    /// 按算法名构造；未支持的算法返回 None（调用侧直接报错，不再兜底）。
    fn new(algo: &str) -> Option<Self> {
        use sha1::Digest as _;
        Some(match algo {
            "crc32" => Self::Crc32(crc32fast::Hasher::new()),
            "md5" => Self::Md5(md5::Md5::new()),
            "sha1" => Self::Sha1(sha1::Sha1::new()),
            "sha256" => Self::Sha256(sha2::Sha256::new()),
            _ => return None,
        })
    }

    fn update(&mut self, buf: &[u8]) {
        use sha1::Digest as _;
        match self {
            Self::Crc32(h) => h.update(buf),
            Self::Md5(h) => h.update(buf),
            Self::Sha1(h) => h.update(buf),
            Self::Sha256(h) => h.update(buf),
        }
    }

    /// 完成计算并输出十六进制摘要（crc32 为 8 位小写补零，其余 40/32/64 位）。
    fn finalize_hex(self) -> String {
        use sha1::Digest as _;
        match self {
            Self::Crc32(h) => format!("{:08x}", h.finalize()),
            Self::Md5(h) => format!("{:x}", h.finalize()),
            Self::Sha1(h) => format!("{:x}", h.finalize()),
            Self::Sha256(h) => format!("{:x}", h.finalize()),
        }
    }
}

fn checksum_impl(path: &str, algo: &str) -> Result<String, ZiEditError> {
    let algo_l = algo.to_lowercase();
    let mut hasher = ChecksumHasher::new(&algo_l).ok_or_else(|| {
        ZiEditError::Msg("Unsupported algorithm; use crc32/md5/sha1/sha256".into())
    })?;
    let mut f = std::fs::File::open(path)?;
    let mut buf = vec![0u8; 1024 * 1024];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher.finalize_hex())
}

/// 删除到系统回收站（二次确认由 UI 负责；移入阻塞池防止网络盘/慢速回收站冻结 UI）
#[tauri::command]
pub async fn delete_to_trash(path: String) -> Result<(), ZiEditError> {
    crate::paths::reject_device_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || {
        trash::delete(&path).map_err(|e| ZiEditError::Msg(e.to_string()))
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 强类型哈希器：四种算法与既有字符串分派口径结果一致；未知算法显式 None
    /// 而不是不可达兜底分支。
    #[test]
    fn checksum_hasher_matches_previous_outputs_and_rejects_unknown_algo() {
        use sha1::Digest as _;
        let data = b"hello ziedit";
        let run = |algo: &str| {
            let mut h = ChecksumHasher::new(algo).unwrap();
            h.update(data);
            h.finalize_hex()
        };
        let mut crc = crc32fast::Hasher::new();
        crc.update(data);
        assert_eq!(run("crc32"), format!("{:08x}", crc.finalize()));
        assert!(ChecksumHasher::new("CRC32").is_none());
        assert!(ChecksumHasher::new("xyz").is_none());
        assert_eq!(run("md5"), {
            let mut h = md5::Md5::new();
            h.update(data);
            format!("{:x}", h.finalize())
        });
        assert_eq!(run("sha1"), {
            let mut h = sha1::Sha1::new();
            h.update(data);
            format!("{:x}", h.finalize())
        });
        assert_eq!(run("sha256"), {
            let mut h = sha2::Sha256::new();
            h.update(data);
            format!("{:x}", h.finalize())
        });
        // 分块喂入与一次喂入等价（流式口径）
        let mut h = ChecksumHasher::new("sha256").unwrap();
        h.update(b"hello ");
        h.update(b"ziedit");
        assert_eq!(h.finalize_hex(), run("sha256"));
    }

    #[test]
    fn checksum_blocking_worker_preserves_digest() {
        let path = std::env::temp_dir().join(format!("ziedit-checksum-abc-{}", std::process::id()));
        std::fs::write(&path, b"abc").unwrap();
        let digest = tauri::async_runtime::block_on(checksum(
            path.to_string_lossy().into_owned(),
            "sha256".into(),
        ))
        .unwrap();
        assert_eq!(
            digest,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        std::fs::remove_file(path).unwrap();
        assert!(
            tauri::async_runtime::block_on(checksum(r"\\.\PhysicalDrive0".into(), "sha256".into()))
                .is_err()
        );
    }

    #[test]
    fn checksum_empty_file_rejects_invalid_algorithm() {
        let path = std::env::temp_dir().join(format!(
            "ziedit-checksum-empty-{}-{}.tmp",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::File::create_new(&path).unwrap();
        let result = tauri::async_runtime::block_on(checksum(
            path.to_string_lossy().into_owned(),
            "invalid".into(),
        ));
        std::fs::remove_file(path).unwrap();
        assert!(result.is_err());
        assert!(
            result
                .unwrap_err()
                .to_string()
                .contains("Unsupported algorithm")
        );
    }

    #[test]
    fn format_json_pretty() {
        let out =
            tauri::async_runtime::block_on(format_json(r#"{"a":1,"b":[1,2]}"#.into())).unwrap();
        assert!(out.contains("\n  \"a\": 1"));
    }

    #[test]
    fn format_xml_pretty() {
        let out =
            tauri::async_runtime::block_on(format_xml("<root><a>1</a><b><c/></b></root>".into()))
                .unwrap();
        assert!(out.contains("<root>\n  <a>1</a>"), "got: {}", out);
        assert!(out.contains("<c/>"), "self-closing preserved: {}", out);
    }

    #[test]
    fn format_xml_rejects_broken() {
        assert!(tauri::async_runtime::block_on(format_xml("<a><b></a>".into())).is_err());
    }

    #[test]
    fn format_xml_keeps_boundary_spaces_of_mixed_content() {
        let out = tauri::async_runtime::block_on(format_xml(
            "<p>Hello <b>world</b> again</p><t>Result: </t><a>\n  x\n</a>".into(),
        ))
        .unwrap();
        assert!(
            out.contains("<p>Hello <b>world</b> again</p>"),
            "混合内容的边界空格属于文本：{out}"
        );
        assert!(
            out.contains("<t>Result: </t>"),
            "行内尾部空格属于文本：{out}"
        );
        assert!(
            out.contains("<a>x</a>"),
            "跨行的首尾空白仍按缩进剥掉：{out}"
        );
    }
}

/// 保键、保数字原词的 JSON 压缩（仅剥离字符串外空白）。
#[tauri::command]
pub async fn json_minify(text: String) -> Result<String, ZiEditError> {
    if text.len() > FORMAT_MAX_BYTES {
        return Err(ZiEditError::Msg("TOO_LARGE".into()));
    }
    tauri::async_runtime::spawn_blocking(move || {
        crate::file_engine::text_transform::minify_json_preserve_tokens(&text)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// JSON 简单路径提取（对象键 / 数组下标），遇重复键返回全部位置并停止。
#[tauri::command]
pub async fn json_extract_path(
    text: String,
    segments: Vec<serde_json::Value>,
) -> Result<crate::file_engine::text_transform::JsonPathResult, ZiEditError> {
    if text.len() > FORMAT_MAX_BYTES {
        return Err(ZiEditError::Msg("TOO_LARGE".into()));
    }
    tauri::async_runtime::spawn_blocking(move || {
        use crate::file_engine::text_transform::{PathSegment, extract_json_path};
        let mut owned: Vec<(bool, String, usize)> = Vec::with_capacity(segments.len());
        for seg in segments {
            if let Some(s) = seg.as_str() {
                owned.push((true, s.to_string(), 0));
            } else if let Some(n) = seg.as_u64() {
                owned.push((false, String::new(), n as usize));
            } else {
                return Err(ZiEditError::Msg("INVALID_JSON_PATH_SEGMENT".into()));
            }
        }
        let refs: Vec<PathSegment<'_>> = owned
            .iter()
            .map(|(is_key, k, idx)| {
                if *is_key {
                    PathSegment::Key(k.as_str())
                } else {
                    PathSegment::Index(*idx)
                }
            })
            .collect();
        extract_json_path(&text, &refs)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// XML 离线语法校验（零外部实体、带行列错误定位）。
#[tauri::command]
pub async fn xml_validate(text: String) -> Result<(), ZiEditError> {
    if text.len() > FORMAT_MAX_BYTES {
        return Err(ZiEditError::Msg("TOO_LARGE".into()));
    }
    tauri::async_runtime::spawn_blocking(move || {
        crate::file_engine::text_transform::validate_xml(&text)
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}

/// 提取 URL / Email / IPv4 / 自定义正则（保留原序、重复与位置）。
#[tauri::command]
pub async fn text_extract_patterns(
    text: String,
    kind: String,
    custom_regex: Option<String>,
) -> Result<Vec<crate::file_engine::text_transform::ExtractMatch>, ZiEditError> {
    if text.len() > FORMAT_MAX_BYTES {
        return Err(ZiEditError::Msg("TOO_LARGE".into()));
    }
    tauri::async_runtime::spawn_blocking(move || {
        crate::file_engine::text_transform::extract_patterns(&text, &kind, custom_regex.as_deref())
    })
    .await
    .map_err(|e| ZiEditError::Msg(e.to_string()))?
}
