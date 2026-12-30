use super::{Attribute, BytesStart, Writer};

pub(super) fn element_name(event: &BytesStart<'_>) -> String {
    event.name().into_inner().to_ascii_lowercase()
}

/// SVG 白名单净化：收敛复用 `export::html::sanitize_svg_into_writer` 共享安全内核，
/// 丢弃 `<script>`/`<foreignObject>`/`<iframe>`/`<style>` 等非白名单元素、注释、DOCTYPE 与 PI；
/// 剥离 `on*` 事件属性、SMIL 链接劫持、外部 `href`/`xlink:href` 与非局部 `url(...)` 引用。
pub(super) fn sanitize_svg(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let text = std::str::from_utf8(bytes).map_err(|_| "E6007:svg-encoding".to_string())?;
    let writer = Writer::new(Vec::with_capacity(bytes.len()));
    crate::export::html::sanitize_svg_into_writer(
        text,
        crate::export::html::SvgSanitizePolicy::S3_ASSET,
        writer,
        |key, value| Attribute { key, value },
    )
    .map_err(|err| match err {
        crate::export::html::SvgSanitizeError::Parse(msg) => format!("E6007:svg-parse:{msg}"),
        crate::export::html::SvgSanitizeError::NoSvgRoot => "E6007:svg-root".into(),
        crate::export::html::SvgSanitizeError::CustomEntity => "E6007:svg-entity".into(),
        crate::export::html::SvgSanitizeError::Write => "E6007:svg-write".into(),
    })
}
