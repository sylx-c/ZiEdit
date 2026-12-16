use super::*;

// ── SVG 白名单净化（quick-xml 事件流） ──

const ALLOWED_SVG_ELEMENTS: &[&str] = &[
    "svg",
    "g",
    "defs",
    "symbol",
    "use",
    "image",
    "switch",
    "title",
    "desc",
    "a",
    "rect",
    "circle",
    "ellipse",
    "line",
    "polyline",
    "polygon",
    "path",
    "text",
    "tspan",
    "textpath",
    "marker",
    "pattern",
    "clippath",
    "mask",
    "lineargradient",
    "radialgradient",
    "stop",
    "filter",
    "feblend",
    "fecolormatrix",
    "fecomponenttransfer",
    "fecomposite",
    "feconvolvematrix",
    "fediffuselighting",
    "fedisplacementmap",
    "fedistantlight",
    "fedropshadow",
    "feflood",
    "fefunca",
    "fefuncb",
    "fefuncg",
    "fefuncr",
    "fegaussianblur",
    "feimage",
    "femerge",
    "femergenode",
    "femorphology",
    "feoffset",
    "fepointlight",
    "fespecularlighting",
    "fespotlight",
    "fetile",
    "feturbulence",
    "animate",
    "animatemotion",
    "animatetransform",
];

/// SMIL 动画元素把 href / *:href / style / 事件属性改指外部或脚本目标（运行时生效，静态 href 过滤拦不住）：
/// attributeName 含冒号（任意自定义命名空间前缀如 x:href）或指向危险属性、或动画值含外链/脚本时整元素丢弃。
fn retargets_href(event: &BytesStart<'_>) -> bool {
    if !element_name(event).starts_with("animate") {
        return false;
    }
    event.attributes().flatten().any(|attribute| {
        let key = attribute.key.local_name().as_ref().to_ascii_lowercase();
        let decoded = quick_xml::escape::unescape(attribute.value.as_ref())
            .map(|value| value.into_owned())
            .unwrap_or_else(|_| attribute.value.as_ref().to_string());
        if key == "attributename" {
            let target = decoded.trim().to_ascii_lowercase();
            return target.contains(':')
                || target.starts_with("on")
                || matches!(
                    target.as_str(),
                    "href" | "src" | "srcset" | "action" | "formaction" | "style"
                );
        }
        if matches!(key.as_str(), "to" | "from" | "values" | "by") {
            let lower = decoded.to_ascii_lowercase();
            return contains_external_url(&decoded)
                || lower.contains("javascript:")
                || lower.contains("vbscript:")
                || lower.contains("data:image/svg")
                || lower.contains("http:")
                || lower.contains("https:");
        }
        false
    })
}

fn allowed_svg_element(name: &str) -> bool {
    ALLOWED_SVG_ELEMENTS.contains(&name)
}

pub(super) fn element_name(event: &BytesStart<'_>) -> String {
    event.name().into_inner().to_ascii_lowercase()
}

fn safe_href(value: &str) -> bool {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.starts_with('#') {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    // 仅允许安全位图 data URI，明确排除可携带脚本的 data:image/svg+xml
    matches!(
        lower.split(';').next().unwrap_or(""),
        "data:image/png"
            | "data:image/jpeg"
            | "data:image/jpg"
            | "data:image/gif"
            | "data:image/webp"
            | "data:image/bmp"
            | "data:image/avif"
    )
}

fn contains_external_url(value: &str) -> bool {
    let lowered = value.to_ascii_lowercase();
    if lowered.contains('\\')
        || lowered.contains("/*")
        || lowered.contains("@import")
        || lowered.contains("expression(")
        || lowered.contains("image-set(")
        || lowered.contains("javascript:")
        || lowered.contains("vbscript:")
    {
        return true;
    }
    let mut rest = lowered.as_str();
    while let Some(position) = rest.find("url(") {
        let after = &rest[position + 4..];
        let target = after
            .split(')')
            .next()
            .unwrap_or("")
            .trim()
            .trim_matches(['"', '\''])
            .trim();
        if !target.starts_with('#') {
            return true;
        }
        rest = after;
    }
    false
}

/// 过滤事件上的 `<script>`/`on*`/外链等；返回可写出的开始标签。
/// 元素名保留事件里的原始拼写（结束标签原样写出，两边才能配对；白名单比较仍用小写）。
/// 属性值按解码后的内容重新转义写出，不回写原文：写出时值一律包在双引号里，单引号原文里的 `"`
/// 会提前结束属性，把后面的文本变成未经检查的新属性（on* / href 过滤即被绕过）。
fn sanitize_start(event: &BytesStart<'_>) -> Result<BytesStart<'static>, String> {
    let mut start = BytesStart::new(event.local_name().into_inner().to_string());
    for attribute in event.attributes().flatten() {
        let key = attribute.key.local_name().as_ref().to_ascii_lowercase();
        if key.starts_with("on") || key == "srcset" || key == "formaction" {
            continue;
        }
        let raw_value = attribute.value.as_ref();
        if has_custom_entity_ref(raw_value) {
            return Err("E6007:svg-entity".into());
        }
        let decoded = quick_xml::escape::unescape(raw_value)
            .map(|value| value.into_owned())
            .unwrap_or_else(|_| raw_value.to_string());
        if (key == "href" || key == "src") && !safe_href(&decoded) {
            continue;
        }
        if contains_external_url(&decoded) {
            continue;
        }
        start.push_attribute(Attribute {
            key: attribute.key,
            value: quick_xml::escape::escape(&decoded),
        });
    }
    Ok(start)
}

/// 预定义实体（amp / lt / gt / quot / apos）与数字字符引用之外的名字
fn is_predefined_ref(name: &str) -> bool {
    matches!(name, "amp" | "lt" | "gt" | "quot" | "apos") || name.starts_with('#')
}

/// 属性原文是否引用了自定义实体。实体定义只能写在 DOCTYPE 里，而 DOCTYPE 已被丢弃：
/// 保留这类引用会让上传后的 SVG 在任何解析器里都不再合法（引用未定义），故按不支持的输入拒绝。
/// 未闭合的 `&` 不算引用——解码失败的值会被重新转义成普通文本。
fn has_custom_entity_ref(raw: &str) -> bool {
    let mut rest = raw;
    while let Some(position) = rest.find('&') {
        rest = &rest[position + 1..];
        let Some(end) = rest.find(';') else {
            return false;
        };
        if !is_predefined_ref(&rest[..end]) {
            return true;
        }
        rest = &rest[end + 1..];
    }
    false
}

fn svg_write_error(_: std::io::Error) -> String {
    "E6007:svg-write".to_string()
}

/// SVG 白名单净化：丢弃 `<script>`/`<foreignObject>`/`<iframe>`/`<style>` 等非白名单元素、
/// 注释与 DOCTYPE；剥离 `on*` 事件属性、外部 `href`/`xlink:href` 与 `url(...)` 引用。
pub(super) fn sanitize_svg(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let text = std::str::from_utf8(bytes).map_err(|_| "E6007:svg-encoding".to_string())?;
    let mut reader = Reader::from_str(text);
    let mut writer = Writer::new(Vec::with_capacity(bytes.len()));
    let mut skip_depth = 0usize;
    let mut root_seen = false;
    loop {
        let event = reader
            .read_event()
            .map_err(|e| format!("E6007:svg-parse:{e}"))?;
        match event {
            Event::Eof => break,
            Event::Start(start) => {
                let name = element_name(&start);
                if skip_depth > 0 {
                    skip_depth += 1;
                    continue;
                }
                if !root_seen {
                    if name != "svg" {
                        return Err("E6007:svg-root".into());
                    }
                    root_seen = true;
                }
                if !allowed_svg_element(&name) || retargets_href(&start) {
                    skip_depth = 1;
                    continue;
                }
                writer
                    .write_event(Event::Start(sanitize_start(&start)?))
                    .map_err(svg_write_error)?;
            }
            Event::Empty(start) => {
                let name = element_name(&start);
                if skip_depth > 0 {
                    continue;
                }
                if !root_seen {
                    if name != "svg" {
                        return Err("E6007:svg-root".into());
                    }
                    root_seen = true;
                }
                if !allowed_svg_element(&name) || retargets_href(&start) {
                    continue;
                }
                writer
                    .write_event(Event::Empty(sanitize_start(&start)?))
                    .map_err(svg_write_error)?;
            }
            Event::End(end) => {
                if skip_depth > 0 {
                    skip_depth -= 1;
                    continue;
                }
                writer
                    .write_event(Event::End(end))
                    .map_err(svg_write_error)?;
            }
            Event::Text(text) => {
                if skip_depth == 0 {
                    writer
                        .write_event(Event::Text(text))
                        .map_err(svg_write_error)?;
                }
            }
            Event::CData(data) => {
                if skip_depth == 0 {
                    writer
                        .write_event(Event::CData(data))
                        .map_err(svg_write_error)?;
                }
            }
            Event::Decl(decl) => {
                if skip_depth == 0 {
                    writer
                        .write_event(Event::Decl(decl))
                        .map_err(svg_write_error)?;
                }
            }
            Event::GeneralRef(reference) => {
                // 只放行预定义实体与数字字符引用：其余名字定义在被丢弃的 DOCTYPE 里（见 sanitize_start）
                if !is_predefined_ref(reference.as_ref()) {
                    return Err("E6007:svg-entity".into());
                }
                if skip_depth == 0 {
                    writer
                        .write_event(Event::GeneralRef(reference))
                        .map_err(svg_write_error)?;
                }
            }
            // 注释、DOCTYPE 与处理指令一律丢弃：DOCTYPE 可夹带实体定义，
            // `<?xml-stylesheet …?>` 能把外站样式表 / XSL 引到发布后的文档上。
            Event::Comment(_) | Event::DocType(_) | Event::PI(_) => {}
        }
    }
    if !root_seen {
        return Err("E6007:svg-root".into());
    }
    Ok(writer.into_inner())
}
