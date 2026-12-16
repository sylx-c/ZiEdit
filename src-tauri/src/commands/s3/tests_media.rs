use super::*;

use image::GenericImageView;

/// 单引号属性值里的双引号不能提前结束属性：后面的文本不得变成未经检查的新属性
#[test]
fn svg_single_quoted_attribute_cannot_inject_attributes() {
    let svg = br##"<svg xmlns="http://www.w3.org/2000/svg"><rect width='1" onload="evil()'/><image href='x" href="https://evil.example/a.png"'/></svg>"##;
    let out = String::from_utf8(sanitize_svg(svg).unwrap()).unwrap();
    // 值里出现的 onload= 文本属于 width 的值本身（无害）；关键是不产生真正的事件属性与外链
    assert!(!out.contains("evil.example"), "外链不得经属性值注入：{out}");
    // 再解析一次：仍是单个属性，值与原文一致（内容不被改写）
    let mut reader = quick_xml::Reader::from_str(&out);
    assert!(matches!(
        reader.read_event().unwrap(),
        quick_xml::events::Event::Start(_)
    ));
    let rect = match reader.read_event().unwrap() {
        quick_xml::events::Event::Empty(rect) => rect,
        other => panic!("expected empty rect, got {other:?}"),
    };
    let attrs: Vec<(String, String)> = rect
        .attributes()
        .map(|a| a.unwrap())
        .map(|a| {
            (
                a.key.as_ref().to_string(),
                quick_xml::escape::unescape(&a.value).unwrap().into_owned(),
            )
        })
        .collect();
    assert_eq!(
        attrs,
        [("width".to_string(), "1\" onload=\"evil()".to_string())]
    );
    // image：不安全的 href 整条丢弃，没有冒名的第二个属性
    let image = match reader.read_event().unwrap() {
        quick_xml::events::Event::Empty(image) => image,
        other => panic!("expected empty image, got {other:?}"),
    };
    assert_eq!(image.attributes().count(), 0, "href 属性整条丢弃");
}

/// 自定义实体引用（定义在被丢弃的 DOCTYPE 里）按不支持的输入拒绝，不上传一个解析不了的 SVG
#[test]
fn svg_custom_entity_references_are_rejected() {
    let svg = br#"<svg xmlns="http://www.w3.org/2000/svg"><desc>a &amp; b &#35; c</desc></svg>"#;
    assert!(sanitize_svg(svg).is_ok(), "预定义实体与数字引用照常通过");
    let svg = br#"<svg xmlns="http://www.w3.org/2000/svg"><desc>&ns_ai;</desc></svg>"#;
    assert_eq!(
        sanitize_svg(svg).unwrap_err(),
        "E6007:svg-entity",
        "正文里的自定义实体"
    );
    let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" xmlns:ai="&ns_ai;"/>"#;
    assert_eq!(
        sanitize_svg(svg).unwrap_err(),
        "E6007:svg-entity",
        "属性里的自定义实体"
    );
}

// ── 上传清洗夹具（全部以代码生成，不引入二进制测试资源） ──

fn jpeg_fixture(width: u32, height: u32) -> Vec<u8> {
    let image = image::RgbImage::from_fn(width, height, |x, y| {
        image::Rgb([(x * 40) as u8, (y * 80) as u8, 128])
    });
    let mut output = Vec::new();
    JpegEncoder::new_with_quality(&mut output, 92)
        .write_image(
            image.as_raw(),
            width,
            height,
            image::ExtendedColorType::Rgb8,
        )
        .unwrap();
    output
}

/// 在 SOI 后插入含 EXIF Orientation 的 APP1（可选附带 GPS 明文标记）。
fn jpeg_with_exif(jpeg: &[u8], orientation: u16, with_gps: bool) -> Vec<u8> {
    let mut tiff = Vec::new();
    tiff.extend_from_slice(b"II");
    tiff.extend_from_slice(&42u16.to_le_bytes());
    tiff.extend_from_slice(&8u32.to_le_bytes());
    tiff.extend_from_slice(&1u16.to_le_bytes());
    tiff.extend_from_slice(&0x0112u16.to_le_bytes());
    tiff.extend_from_slice(&3u16.to_le_bytes());
    tiff.extend_from_slice(&1u32.to_le_bytes());
    tiff.extend_from_slice(&orientation.to_le_bytes());
    tiff.extend_from_slice(&0u16.to_le_bytes());
    tiff.extend_from_slice(&0u32.to_le_bytes());
    if with_gps {
        tiff.extend_from_slice(b"GPSLatitude=31.2N\x00");
    }
    let mut payload = b"Exif\0\0".to_vec();
    payload.extend_from_slice(&tiff);
    let mut segment = Vec::new();
    segment.extend_from_slice(&[0xFF, 0xE1]);
    segment.extend_from_slice(&((payload.len() + 2) as u16).to_be_bytes());
    segment.extend_from_slice(&payload);
    let mut output = Vec::new();
    output.extend_from_slice(&jpeg[..2]);
    output.extend_from_slice(&segment);
    output.extend_from_slice(&jpeg[2..]);
    output
}

#[test]
fn jpeg_gps_and_exif_are_stripped_and_orientation_applied() {
    let original = jpeg_fixture(4, 2);
    let tagged = jpeg_with_exif(&original, 6, true);
    // 夹具自检：输入确实带 Exif/GPS 与 90° 旋转标记。
    assert!(tagged.windows(4).any(|w| w == b"Exif"));
    assert!(tagged.windows(4).any(|w| w == b"GPSL"));
    let prepared = prepare_upload(&tagged, true).unwrap();
    let text = String::from_utf8_lossy(&prepared.bytes);
    assert!(!text.contains("Exif"), "APP1/EXIF must be dropped");
    assert!(!text.contains("GPS"), "GPS metadata must be dropped");
    assert_eq!(prepared.mime, "image/jpeg");
    let decoded = image::load_from_memory(&prepared.bytes).unwrap();
    assert_eq!(
        decoded.dimensions(),
        (2, 4),
        "orientation 6 must be applied before re-encoding"
    );
}

fn webp_fixture(width: u32, height: u32) -> Vec<u8> {
    let image = image::RgbImage::from_fn(width, height, |x, y| {
        image::Rgb([(x * 60) as u8, (y * 20) as u8, 200])
    });
    let mut output = Vec::new();
    image::codecs::webp::WebPEncoder::new_lossless(&mut output)
        .write_image(
            image.as_raw(),
            width,
            height,
            image::ExtendedColorType::Rgb8,
        )
        .unwrap();
    output
}

/// 把普通 VP8L WebP 包成 VP8X + EXIF 的扩展容器（EXIF 块带 GPS 文本）。
fn webp_with_exif(plain: &[u8], exif: &[u8]) -> Vec<u8> {
    assert_eq!(&plain[0..4], b"RIFF");
    assert_eq!(&plain[8..12], b"WEBP");
    let mut body = Vec::new();
    body.extend_from_slice(b"VP8X");
    body.extend_from_slice(&10u32.to_le_bytes());
    body.push(0x08); // EXIF flag
    body.extend_from_slice(&[0, 0, 0]);
    body.extend_from_slice(&[3, 0, 0]); // canvas width - 1
    body.extend_from_slice(&[1, 0, 0]); // canvas height - 1
    body.extend_from_slice(&plain[12..]);
    body.extend_from_slice(b"EXIF");
    body.extend_from_slice(&(exif.len() as u32).to_le_bytes());
    body.extend_from_slice(exif);
    if exif.len() % 2 == 1 {
        body.push(0);
    }
    let mut output = Vec::new();
    output.extend_from_slice(b"RIFF");
    output.extend_from_slice(&((body.len() + 4) as u32).to_le_bytes());
    output.extend_from_slice(b"WEBP");
    output.extend_from_slice(&body);
    output
}

fn webp_chunk_sizes(bytes: &[u8]) -> Vec<(String, usize)> {
    let mut chunks = Vec::new();
    let mut offset = 12;
    while offset + 8 <= bytes.len() {
        let name = String::from_utf8_lossy(&bytes[offset..offset + 4]).to_string();
        let size = u32::from_le_bytes(bytes[offset + 4..offset + 8].try_into().unwrap()) as usize;
        chunks.push((name, size));
        offset += 8 + size + (size % 2);
    }
    chunks
}

#[test]
fn webp_exif_chunk_is_removed_without_growth() {
    let plain = webp_fixture(4, 2);
    let tagged = webp_with_exif(&plain, b"Exif\0\0GPSLatitude=31.2N");
    assert!(
        webp_chunk_sizes(&tagged)
            .iter()
            .any(|(name, _)| name == "EXIF")
    );
    let prepared = prepare_upload(&tagged, true).unwrap();
    assert_eq!(prepared.mime, "image/webp");
    let chunks = webp_chunk_sizes(&prepared.bytes);
    assert!(
        chunks
            .iter()
            .all(|(name, _)| name != "EXIF" && name != "XMP "),
        "EXIF/XMP chunks removed: {chunks:?}"
    );
    assert!(
        prepared.bytes.len() < tagged.len(),
        "RIFF filtering must not grow the payload"
    );
    // VP8X 的 EXIF/XMP 标志位已清零
    let vp8x = chunks.iter().position(|(name, _)| name == "VP8X").unwrap();
    let flag_offset = 12
        + chunks[..vp8x]
            .iter()
            .map(|(_, size)| 8 + size + (size % 2))
            .sum::<usize>()
        + 8;
    assert_eq!(prepared.bytes[flag_offset] & 0x0C, 0);
    image::load_from_memory(&prepared.bytes).unwrap();
}

fn gif_with_comment() -> Vec<u8> {
    let mut buffer = Vec::new();
    {
        let mut encoder = image::codecs::gif::GifEncoder::new(&mut buffer);
        encoder
            .set_repeat(image::codecs::gif::Repeat::Infinite)
            .unwrap();
        for color in [[255u8, 0, 0, 255], [0, 255, 0, 255]] {
            let frame = image::RgbaImage::from_pixel(2, 2, image::Rgba(color));
            encoder
                .encode_frame(image::Frame::from_parts(
                    frame,
                    0,
                    0,
                    image::Delay::from_numer_denom_ms(100, 1),
                ))
                .unwrap();
        }
    }
    // 在 trailer 前插入 Comment 扩展块。
    let trailer = buffer.len() - 1;
    let mut comment = vec![0x21, 0xFE, 7];
    comment.extend_from_slice(b"COMMENT");
    comment.push(0);
    let mut output = buffer[..trailer].to_vec();
    output.extend_from_slice(&comment);
    output.push(0x3B);
    output
}

fn gif_frame_count(bytes: &[u8]) -> usize {
    GifDecoder::new(Cursor::new(bytes))
        .unwrap()
        .into_frames()
        .collect_frames()
        .unwrap()
        .len()
}

/// 带 EXIF Orientation 的 WebP 夹具：普通 VP8L 包成 VP8X + EXIF（TIFF IFD 携带 Orientation）。
fn webp_with_orientation(plain: &[u8], orientation: u16) -> Vec<u8> {
    let mut tiff = Vec::new();
    tiff.extend_from_slice(b"II");
    tiff.extend_from_slice(&42u16.to_le_bytes());
    tiff.extend_from_slice(&8u32.to_le_bytes());
    tiff.extend_from_slice(&1u16.to_le_bytes());
    tiff.extend_from_slice(&0x0112u16.to_le_bytes());
    tiff.extend_from_slice(&3u16.to_le_bytes());
    tiff.extend_from_slice(&1u32.to_le_bytes());
    tiff.extend_from_slice(&orientation.to_le_bytes());
    tiff.extend_from_slice(&0u16.to_le_bytes());
    tiff.extend_from_slice(&0u32.to_le_bytes());
    // WebP RIFF 的 EXIF 块数据是裸 TIFF（无 JPEG APP1 的 "Exif\0\0" 前缀）——
    // image 0.25 的 Orientation::from_exif_chunk 直接按 TIFF 魔数解析
    webp_with_exif(plain, &tiff)
}

/// 旋转 WebP 摆正后转码输出 PNG（image 0.25 仅支持无损 WebP 编码，转码是唯一
/// 摆正路径），落盘键后缀同步修正为 .png；未启用剥离时保持 .webp 不转码。
#[test]
fn rotated_webp_transcodes_to_png_and_key_suffix_syncs() {
    let plain = webp_fixture(4, 2);
    let tagged = webp_with_orientation(&plain, 6);
    let prepared = prepare_upload(&tagged, true).unwrap();
    assert_eq!(prepared.mime, "image/png", "orientation 6 必须转码 PNG");
    let decoded = image::load_from_memory(&prepared.bytes).unwrap();
    assert_eq!(decoded.dimensions(), (2, 4), "摆正后宽高互换");
    assert_eq!(
        effective_object_key("img/2026-12-13/shot.webp", prepared.mime),
        "img/2026-12-13/shot.png"
    );
    let kept = prepare_upload(&tagged, false).unwrap();
    assert_eq!(kept.mime, "image/webp", "关闭剥离：不转码、键不变");
    assert_eq!(
        effective_object_key("img/shot.webp", kept.mime),
        "img/shot.webp"
    );
}

#[test]
fn gif_comment_removal_preserves_all_frames() {
    let tagged = gif_with_comment();
    assert_eq!(gif_frame_count(&tagged), 2);
    let prepared = prepare_upload(&tagged, true).unwrap();
    assert_eq!(prepared.mime, "image/gif");
    assert!(
        !prepared.bytes.windows(7).any(|window| window == b"COMMENT"),
        "comment block removed"
    );
    assert_eq!(gif_frame_count(&prepared.bytes), 2, "all frames preserved");
}

/// 解码体积按逻辑屏幕逐帧累计：压缩后很小的多帧大图同样触顶拒绝（解压炸弹防线），
/// 恰好不超限的帧数照常通过
#[test]
fn gif_decoded_volume_is_capped_across_frames() {
    fn tiny_frames_gif(frames: u8) -> Vec<u8> {
        // 逻辑屏幕 2048×2048（每帧解码预算 16MiB），帧内容只有 1×1 像素：文件几百字节，
        // 解码体积按逻辑屏幕累计——9 帧 144MiB 超过 128MiB 上限，8 帧恰好等于上限
        let mut gif = b"GIF89a".to_vec();
        gif.extend_from_slice(&2048u16.to_le_bytes());
        gif.extend_from_slice(&2048u16.to_le_bytes());
        gif.extend_from_slice(&[0x00, 0x00, 0x00]); // 无全局色表
        for _ in 0..frames {
            gif.push(0x2C); // image descriptor
            gif.extend_from_slice(&[0, 0, 0, 0]); // left, top
            gif.extend_from_slice(&1u16.to_le_bytes()); // width
            gif.extend_from_slice(&1u16.to_le_bytes()); // height
            gif.push(0x80); // 本地色表，2 项
            gif.extend_from_slice(&[0, 0, 0, 255, 255, 255]);
            gif.extend_from_slice(&[0x02, 0x02, 0x44, 0x01, 0x00]); // LZW：clear, 0, end
        }
        gif.push(0x3B);
        gif
    }
    let err = prepare_upload(&tiny_frames_gif(9), true)
        .err()
        .expect("累计超限被拒");
    assert!(err.starts_with("E6007:alloc:"), "{err}");
    assert_eq!(
        prepare_upload(&tiny_frames_gif(8), true).unwrap().mime,
        "image/gif"
    );
}

#[test]
fn svg_scripts_events_and_external_refs_are_removed() {
    let svg = br#"<?xml version="1.0" encoding="UTF-8"?>
<?xml-stylesheet type="text/xsl" href="https://evil.example/x.xsl"?>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" onload="evil()">
  <script>alert(1)</script>
  <foreignObject><iframe src="https://evil.example/x"></iframe></foreignObject>
  <rect width="10" height="10" onmouseover="evil()" style="fill:url(http://evil.example/x)"/>
  <image href="http://evil.example/a.png"/>
  <use xlink:href="https://evil.example/a"/>
  <animate attributeName="xlink:href" to="https://evil.example/"/>
  <animate attributeName="x" to="5"/>
  <text x="1">ok</text>
</svg>"#;
    let prepared = prepare_upload(svg, true).unwrap();
    assert_eq!(prepared.mime, "image/svg+xml");
    let output = String::from_utf8(prepared.bytes).unwrap();
    for forbidden in [
        "script",
        "onload",
        "onmouseover",
        "evil",
        "foreignObject",
        "iframe",
        "url(",
    ] {
        assert!(!output.contains(forbidden), "{forbidden} leaked: {output}");
    }
    assert!(output.contains("<svg"));
    assert!(output.contains("<rect"));
    assert!(output.contains("width=\"10\""));
    assert!(output.contains(">ok<"));
    // 处理指令（可把外站样式表 / XSL 引到发布后的文档上）与改指链接属性的 SMIL 动画整条丢弃；
    // 不碰链接的动画保留
    assert!(!output.contains("xml-stylesheet"));
    assert!(!output.contains("attributeName=\"xlink:href\""));
    assert!(output.contains("<animate attributeName=\"x\""));
    // 关闭元数据剥离也不放行活动内容：脚本剥离是安全控制，不属于隐私开关
    let unstripped = prepare_upload(svg, false).unwrap();
    assert!(
        !String::from_utf8(unstripped.bytes)
            .unwrap()
            .contains("script")
    );
}

/// 有界解码错误映射：超限 E6003（带精确解码字节数、零解码分配——判定顺序由
/// misc 侧单测锁定），非法 Base64 E6001:content:* 文案与历史口径逐字一致
#[test]
fn upload_content_decode_maps_bounded_errors() {
    // 超过 20 MiB 编码上限：估计解码字节数进 E6003（零分配路径）
    let max_encoded = MAX_OBJECT_BYTES.div_ceil(3) * 4;
    let oversized = "A".repeat(max_encoded + 4);
    let err = decode_upload_content(&oversized).unwrap_err();
    assert!(err.starts_with("E6003:"), "{err}");
    assert_eq!(
        err,
        format!("E6003:{}", (max_encoded + 4) / 4 * 3),
        "估计解码字节数 = 编码长度/4*3"
    );
    // 恰好 20 MiB 的合法编码（尾块 1 个填充位）放行
    let fit = format!("{}=", "A".repeat(max_encoded - 1));
    assert_eq!(fit.len(), max_encoded);
    let decoded = decode_upload_content(&fit).unwrap();
    assert_eq!(decoded.len(), MAX_OBJECT_BYTES);
    // 非法 Base64：字符集 / 长度 / 填充三类文案与 misc::base64_decode 一致
    assert_eq!(
        decode_upload_content("abc").unwrap_err(),
        "E6001:content:length 3 not multiple of 4"
    );
    assert!(
        decode_upload_content("a!*c")
            .unwrap_err()
            .starts_with("E6001:content:invalid base64 character")
    );
    assert_eq!(
        decode_upload_content("=abc").unwrap_err(),
        "E6001:content:misplaced padding"
    );
    // 空载荷合法（HEAD 探针之外，PUT 空内容同样可解码）
    assert_eq!(decode_upload_content("").unwrap(), Vec::<u8>::new());
}

/// 凭据入库前 trim：尾随换行 / 空白清理后才判空；纯空白等同未填写
#[test]
fn credentials_are_trimmed_before_validation() {
    assert!(validate_credentials("AKID", "sk\n").is_ok());
    assert_eq!(
        validate_credentials("AKID", "  \r\n "),
        Err("E6001:credentials".into())
    );
    assert_eq!(
        validate_credentials("", "sk"),
        Err("E6001:credentials".into())
    );
}

#[test]
fn svg_keeps_original_element_case_in_matched_tags() {
    let svg = br#"<svg xmlns="http://www.w3.org/2000/svg"><linearGradient id="g"><stop offset="0"/></linearGradient></svg>"#;
    let prepared = prepare_upload(svg, true).unwrap();
    let output = String::from_utf8(prepared.bytes).unwrap();
    assert!(output.contains("<linearGradient"));
    assert!(output.contains("</linearGradient>"));
    assert!(!output.contains("lineargradient"));

    // 开始 / 结束标签必须能配对：解析到 EOF 不报错即说明是合法 XML
    let mut reader = Reader::from_str(&output);
    reader.config_mut().check_end_names = true;
    while reader.read_event().unwrap() != Event::Eof {}
}

#[test]
fn svg_sniffing_accepts_declaration_doctype_and_comments() {
    let svg = br#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">
<!-- exported by an editor -->
<svg xmlns="http://www.w3.org/2000/svg"><rect width="2" height="2"/></svg>"#;
    assert_eq!(sniff_image_mime(svg), Some("image/svg+xml"));
    let prepared = prepare_upload(svg, true).unwrap();
    let output = String::from_utf8(prepared.bytes).unwrap();
    assert!(!output.contains("DOCTYPE"));
    assert!(output.contains("<svg"));
    // 第一个元素不是 <svg> 仍然拒绝
    assert!(!looks_like_svg(
        br#"<?xml version="1.0"?><!-- note --><html/>"#
    ));
}

#[test]
fn svg_sanitizer_blocks_custom_prefix_animate_data_svg_and_css_evasion() {
    let svg = br##"<svg xmlns="http://www.w3.org/2000/svg" xmlns:x="http://www.w3.org/1999/xlink">
        <a x:href="data:image/svg+xml;base64,PHN2Zy8+"><rect width="4" height="4"/></a>
        <animate attributeName="x:href" to="javascript:alert(1)"/>
        <animate attributeName="fill" values="url(https://evil.test/x)"/>
        <rect style="background:\75rl(https://evil.test/a);background-image:image-set(url(https://evil.test/b) 1x)"/>
        <rect fill="url(#ok) url(https://evil.test/c)"/>
        <image href="data:image/png;base64,AAAA"/>
    </svg>"##;
    let out = String::from_utf8(sanitize_svg(svg).unwrap()).unwrap();
    assert!(!out.contains("data:image/svg+xml"), "{out}");
    assert!(!out.contains("javascript:"), "{out}");
    assert!(!out.contains("evil.test"), "{out}");
    assert!(!out.contains("image-set"), "{out}");
    assert!(out.contains("data:image/png;base64,AAAA"), "{out}");
}
