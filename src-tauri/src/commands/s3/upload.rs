use super::*;

/// 魔数嗅探（缓存命中无 Content-Type 时的 MIME 判定；不识别返回 None → 调用方拒缓存）
pub fn sniff_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
        return Some("image/png");
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("image/jpeg");
    }
    if bytes.starts_with(b"GIF8") {
        return Some("image/gif");
    }
    if bytes.starts_with(b"RIFF") && bytes.len() > 12 && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if bytes.starts_with(b"BM") {
        return Some("image/bmp");
    }
    // AVIF 判决复用上传安全检查的同一口径（is_avif）：主 brand avif/avis，或主 brand
    // mif1 且兼容 brand 含 avif/avis——上传拒绝集与下载可缓存集一致。
    if is_avif(bytes) {
        return Some("image/avif");
    }
    // SVG 文本嗅探（容忍 BOM/空白/XML 声明前导；S3 错误页同为 XML 但根非 <svg>——
    // 只认文档根是 <svg> 的，错误页不误判）
    if looks_like_svg(bytes) {
        return Some("image/svg+xml");
    }
    None
}

pub(super) fn looks_like_svg(bytes: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(bytes) else {
        return false;
    };
    let text = text.trim_start_matches('\u{feff}');
    // 只看第一个元素事件：XML 声明、DOCTYPE、注释与空白文本是合法前导，
    // 根元素不是 <svg> 的一律不算 SVG（错误页等仍是 XML，但不误判）。
    let mut reader = Reader::from_str(text);
    loop {
        match reader.read_event() {
            Ok(Event::Start(start)) | Ok(Event::Empty(start)) => {
                return element_name(&start) == "svg";
            }
            Ok(
                Event::Decl(_)
                | Event::DocType(_)
                | Event::Comment(_)
                | Event::PI(_)
                | Event::GeneralRef(_),
            ) => {}
            Ok(Event::Text(body)) if body.trim().is_empty() => {}
            Ok(Event::Eof) | Err(_) | Ok(_) => return false,
        }
    }
}

// ── 上传内容安全：真实魔数、解压炸弹上限、隐私元数据剥离 ──

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ImageKind {
    Jpeg,
    Png,
    WebP,
    Gif,
    Svg,
}

pub(super) struct PreparedUpload {
    pub(super) bytes: Vec<u8>,
    pub(super) mime: &'static str,
}

const PNG_MAGIC: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// AVIF ftyp 判决（上传安全检查与下载嗅探共用，两侧口径一致）：主 brand `avif`
///（静态）或 `avis`（序列/动画）直接成立；主 brand `mif1`（HEIF 静态图封装，部分
/// 编码器写 AVIF 仍用它）须 ftyp 兼容 brand 列表含 `avif`/`avis` 才算。
fn is_avif(bytes: &[u8]) -> bool {
    if bytes.len() < 12 || &bytes[4..8] != b"ftyp" {
        return false;
    }
    let major = &bytes[8..12];
    if major == b"avif" || major == b"avis" {
        return true;
    }
    if major != b"mif1" {
        return false;
    }
    // 兼容 brand 从 box 体内 minor_version（4 字节）之后起，即文件偏移 16；只认 box 声明的范围之内。
    // ISO BMFF 规定 size 0 延伸到文件尾；声明的 size 小于一个完整头（16）时没有兼容 brand。
    let size = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
    let end = if size == 0 {
        bytes.len()
    } else {
        size.min(bytes.len())
    };
    if end < 16 {
        return false;
    }
    let (brands, _) = bytes[16..end].as_chunks::<4>();
    brands
        .iter()
        .any(|brand| brand == b"avif" || brand == b"avis")
}

fn detect_image_kind(bytes: &[u8]) -> Option<ImageKind> {
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some(ImageKind::Jpeg)
    } else if bytes.starts_with(&PNG_MAGIC) {
        Some(ImageKind::Png)
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some(ImageKind::WebP)
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some(ImageKind::Gif)
    } else if looks_like_svg(bytes) {
        Some(ImageKind::Svg)
    } else {
        None
    }
}

fn upload_limits() -> Limits {
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_UPLOAD_DIMENSION);
    limits.max_image_height = Some(MAX_UPLOAD_DIMENSION);
    limits.max_alloc = Some(MAX_UPLOAD_ALLOC);
    limits
}

fn image_error(stage: &str, err: image::ImageError) -> String {
    format!("E6007:{stage}:{err}")
}

/// 解码前预算检查（尺寸上限 + 单次分配上限），兜住不走 ImageReader::reserve 的解码器。
fn ensure_decoder_budget(decoder: &dyn ImageDecoder) -> Result<(), String> {
    let (width, height) = decoder.dimensions();
    upload_limits()
        .check_dimensions(width, height)
        .map_err(|e| image_error("limits", e))?;
    let total = decoder.total_bytes();
    if total > MAX_UPLOAD_ALLOC {
        return Err(format!("E6007:alloc:{total}"));
    }
    Ok(())
}

/// 在 spawn_blocking 中执行：真实魔数校验 + 默认隐私元数据剥离。
pub(super) fn prepare_upload(bytes: &[u8], strip: bool) -> Result<PreparedUpload, String> {
    if is_avif(bytes) {
        return Err("E6007:avif-unsupported".into());
    }
    match detect_image_kind(bytes) {
        Some(ImageKind::Jpeg) => process_jpeg(bytes, strip),
        Some(ImageKind::Png) => process_png(bytes, strip),
        Some(ImageKind::WebP) => process_webp(bytes, strip),
        Some(ImageKind::Gif) => process_gif(bytes, strip),
        Some(ImageKind::Svg) => process_svg(bytes),
        None => Err("E6007:unsupported-image".into()),
    }
}

fn process_jpeg(bytes: &[u8], strip: bool) -> Result<PreparedUpload, String> {
    let mut decoder = JpegDecoder::new(Cursor::new(bytes)).map_err(|e| image_error("jpeg", e))?;
    let orientation = decoder
        .orientation()
        .map_err(|e| image_error("jpeg-orientation", e))?;
    decoder
        .set_limits(upload_limits())
        .map_err(|e| image_error("jpeg-limits", e))?;
    ensure_decoder_budget(&decoder)?;
    let mut image = DynamicImage::from_decoder(decoder).map_err(|e| image_error("jpeg", e))?;
    if !strip {
        return Ok(PreparedUpload {
            bytes: bytes.to_vec(),
            mime: "image/jpeg",
        });
    }
    // 先按 EXIF Orientation 摆正，再重编码：APP1/EXIF/GPS/XMP 全部丢弃。
    image.apply_orientation(orientation);
    let mut output = Vec::new();
    JpegEncoder::new_with_quality(&mut output, 92)
        .write_image(
            image.as_bytes(),
            image.width(),
            image.height(),
            image.color().into(),
        )
        .map_err(|e| image_error("jpeg-encode", e))?;
    Ok(PreparedUpload {
        bytes: output,
        mime: "image/jpeg",
    })
}

fn process_png(bytes: &[u8], strip: bool) -> Result<PreparedUpload, String> {
    let mut reader = ImageReader::with_format(Cursor::new(bytes), ImageFormat::Png);
    reader.limits(upload_limits());
    let image = reader.decode().map_err(|e| image_error("png", e))?;
    if !strip {
        return Ok(PreparedUpload {
            bytes: bytes.to_vec(),
            mime: "image/png",
        });
    }
    let mut output = Vec::new();
    PngEncoder::new(&mut output)
        .write_image(
            image.as_bytes(),
            image.width(),
            image.height(),
            image.color().into(),
        )
        .map_err(|e| image_error("png-encode", e))?;
    Ok(PreparedUpload {
        bytes: output,
        mime: "image/png",
    })
}

fn process_webp(bytes: &[u8], strip: bool) -> Result<PreparedUpload, String> {
    let mut decoder = WebPDecoder::new(Cursor::new(bytes)).map_err(|e| image_error("webp", e))?;
    let orientation = decoder
        .orientation()
        .map_err(|e| image_error("webp-orientation", e))?;
    decoder
        .set_limits(upload_limits())
        .map_err(|e| image_error("webp-limits", e))?;
    ensure_decoder_budget(&decoder)?;
    let mut image = DynamicImage::from_decoder(decoder).map_err(|e| image_error("webp", e))?;
    if !strip {
        return Ok(PreparedUpload {
            bytes: bytes.to_vec(),
            mime: "image/webp",
        });
    }
    if orientation == Orientation::NoTransforms {
        // 无旋转时走 RIFF 块过滤：避免 VP8L 重编码导致体积暴涨。
        return Ok(PreparedUpload {
            bytes: strip_webp_metadata(bytes)?,
            mime: "image/webp",
        });
    }
    // 需要摆正：解码后转 PNG（保留 Alpha，且不产生有损二次压缩）。
    image.apply_orientation(orientation);
    let mut output = Vec::new();
    PngEncoder::new(&mut output)
        .write_image(
            image.as_bytes(),
            image.width(),
            image.height(),
            image.color().into(),
        )
        .map_err(|e| image_error("webp-orientation", e))?;
    Ok(PreparedUpload {
        bytes: output,
        mime: "image/png",
    })
}

fn process_gif(bytes: &[u8], strip: bool) -> Result<PreparedUpload, String> {
    let mut decoder = GifDecoder::new(Cursor::new(bytes)).map_err(|e| image_error("gif", e))?;
    decoder
        .set_limits(upload_limits())
        .map_err(|e| image_error("gif-limits", e))?;
    ensure_decoder_budget(&decoder)?;
    // 逐帧取用即丢：只按逻辑屏幕累计解码体积，避免整段动画留在内存里。
    let (width, height) = decoder.dimensions();
    let frame_bytes = u64::from(width) * u64::from(height) * 4;
    let mut frames = 0usize;
    let mut decoded = 0u64;
    for frame in decoder.into_frames() {
        frame.map_err(|e| image_error("gif", e))?;
        frames += 1;
        decoded = decoded.saturating_add(frame_bytes);
        if decoded > MAX_UPLOAD_ALLOC {
            return Err(format!("E6007:alloc:{decoded}"));
        }
    }
    if frames == 0 {
        return Err("E6007:gif-empty".into());
    }
    if !strip {
        return Ok(PreparedUpload {
            bytes: bytes.to_vec(),
            mime: "image/gif",
        });
    }
    Ok(PreparedUpload {
        bytes: strip_gif_comment_blocks(bytes)?,
        mime: "image/gif",
    })
}

/// SVG 一律经白名单净化后上传：剥离脚本 / 外链是活动内容安全控制，不随「剥离照片位置 /
/// 设备隐私元数据」开关（那只管 JPEG/PNG/WebP/GIF 的元数据）。
fn process_svg(bytes: &[u8]) -> Result<PreparedUpload, String> {
    Ok(PreparedUpload {
        bytes: sanitize_svg(bytes)?,
        mime: "image/svg+xml",
    })
}

/// WebP：剔除 RIFF 容器中的 `EXIF` / `XMP ` 块并清 VP8X 对应标志位，其余块原样保留。
fn strip_webp_metadata(bytes: &[u8]) -> Result<Vec<u8>, String> {
    if bytes.len() < 20 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
        return Err("E6007:webp-header".into());
    }
    let declared =
        u32::from_le_bytes(bytes[4..8].try_into().map_err(|_| "E6007:webp-size")?) as usize;
    let end = declared
        .checked_add(8)
        .filter(|end| *end <= bytes.len())
        .ok_or("E6007:webp-truncated")?;
    let mut kept: Vec<Vec<u8>> = Vec::new();
    let mut offset = 12;
    while offset + 8 <= end {
        let fourcc = &bytes[offset..offset + 4];
        let size = u32::from_le_bytes(
            bytes[offset + 4..offset + 8]
                .try_into()
                .map_err(|_| "E6007:webp-chunk")?,
        ) as usize;
        let data_end = offset
            .checked_add(8)
            .and_then(|v| v.checked_add(size))
            .filter(|v| *v <= end)
            .ok_or("E6007:webp-chunk")?;
        let padded_end = if size % 2 == 1 && data_end < end {
            data_end + 1
        } else {
            data_end
        };
        if fourcc != b"EXIF" && fourcc != b"XMP " {
            let mut chunk = bytes[offset..padded_end].to_vec();
            if fourcc == b"VP8X" && size >= 10 {
                // 清 EXIF(0x08) / XMP(0x04) 标志位
                chunk[8] &= !0x0C;
            }
            kept.push(chunk);
        }
        offset = padded_end;
    }
    if offset != end {
        return Err("E6007:webp-trailing".into());
    }
    let body_len: usize = kept.iter().map(Vec::len).sum();
    let mut output = Vec::with_capacity(body_len + 12);
    output.extend_from_slice(b"RIFF");
    output.extend_from_slice(
        &u32::try_from(body_len + 4)
            .map_err(|_| "E6007:webp-size")?
            .to_le_bytes(),
    );
    output.extend_from_slice(b"WEBP");
    for chunk in kept {
        output.extend_from_slice(&chunk);
    }
    Ok(output)
}

/// GIF：块级剔除 Comment（0x21 0xFE）与 XMP 应用扩展，保留全部图像帧与循环块。
fn strip_gif_comment_blocks(bytes: &[u8]) -> Result<Vec<u8>, String> {
    if bytes.len() < 13 || (!bytes.starts_with(b"GIF87a") && !bytes.starts_with(b"GIF89a")) {
        return Err("E6007:gif-header".into());
    }
    let mut output = Vec::with_capacity(bytes.len());
    output.extend_from_slice(&bytes[..13]);
    let mut offset = 13;
    let flags = bytes[10];
    if flags & 0x80 != 0 {
        let table_len = 3usize * (1usize << ((flags & 0x07) + 1));
        let table_end = offset + table_len;
        if table_end > bytes.len() {
            return Err("E6007:gif-color-table".into());
        }
        output.extend_from_slice(&bytes[offset..table_end]);
        offset = table_end;
    }
    loop {
        let Some(&block) = bytes.get(offset) else {
            return Err("E6007:gif-truncated".into());
        };
        match block {
            0x3B => {
                output.push(0x3B);
                break;
            }
            0x21 => {
                let start = offset;
                let label = *bytes.get(offset + 1).ok_or("E6007:gif-extension")?;
                offset += 2;
                loop {
                    let size = *bytes.get(offset).ok_or("E6007:gif-extension")? as usize;
                    offset += 1;
                    if size == 0 {
                        break;
                    }
                    offset = offset
                        .checked_add(size)
                        .filter(|v| *v <= bytes.len())
                        .ok_or("E6007:gif-extension")?;
                }
                let block_bytes = &bytes[start..offset];
                let xmp = label == 0xFF
                    && block_bytes.len() >= 14
                    && &block_bytes[3..14] == b"XMP DataXMP";
                if label != 0xFE && !xmp {
                    output.extend_from_slice(block_bytes);
                }
            }
            0x2C => {
                let start = offset;
                let descriptor_end = offset.checked_add(10).ok_or("E6007:gif-image")?;
                if descriptor_end > bytes.len() {
                    return Err("E6007:gif-image".into());
                }
                let local_flags = bytes[offset + 9];
                offset = descriptor_end;
                if local_flags & 0x80 != 0 {
                    let table_len = 3usize * (1usize << ((local_flags & 0x07) + 1));
                    offset = offset
                        .checked_add(table_len)
                        .filter(|v| *v <= bytes.len())
                        .ok_or("E6007:gif-image")?;
                }
                // LZW 最小码长 + 数据子块
                offset = offset.checked_add(1).ok_or("E6007:gif-image")?;
                loop {
                    let size = *bytes.get(offset).ok_or("E6007:gif-image")? as usize;
                    offset += 1;
                    if size == 0 {
                        break;
                    }
                    offset = offset
                        .checked_add(size)
                        .filter(|v| *v <= bytes.len())
                        .ok_or("E6007:gif-image")?;
                }
                output.extend_from_slice(&bytes[start..offset]);
            }
            _ => return Err("E6007:gif-block".into()),
        }
    }
    Ok(output)
}
