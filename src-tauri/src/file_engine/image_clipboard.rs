//! 原始图片的有界解码；系统剪贴板写入留在 commands 薄层，便于独立测试。
use image::ImageReader;
use std::path::Path;

pub const MAX_SIDE: u32 = 16_384;
pub const MAX_PIXELS: u64 = 66_000_000;
pub const MAX_CLIPBOARD_BYTES: usize = 32 * 1024 * 1024;
/// RGBA 体积超限的错误串（解码前预检与解码后兜底共用，对外是同一个哨兵）。
const TOO_LARGE_BYTES: &str = "IMAGE_TOO_LARGE: clipboard RGBA exceeds 32MiB";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedImage {
    pub width: u32,
    pub height: u32,
    pub format: String,
    pub flattened: bool,
    pub rgba: Vec<u8>,
}

pub fn validate_dimensions(width: u32, height: u32) -> Result<(), String> {
    if width == 0
        || height == 0
        || width > MAX_SIDE
        || height > MAX_SIDE
        || u64::from(width) * u64::from(height) > MAX_PIXELS
    {
        return Err("IMAGE_TOO_LARGE".into());
    }
    Ok(())
}

/// 解码前的 RGBA 体积预检（按文件头尺寸）。MAX_PIXELS 只约束解码工作量；能否写入剪贴板
/// 取决于 RGBA 字节数——66MP×4≈253MiB，远超 32MiB。两个上限都是契约，故都保留：
/// 先过像素数，再过体积，任何像素解码发生之前就拒绝放不进剪贴板的大图。
pub fn validate_rgba_bytes(width: u32, height: u32) -> Result<(), String> {
    if u64::from(width) * u64::from(height) * 4 > MAX_CLIPBOARD_BYTES as u64 {
        return Err(TOO_LARGE_BYTES.into());
    }
    Ok(())
}

pub fn decode_image(path: &Path) -> Result<DecodedImage, String> {
    if path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("svg"))
    {
        return Err(
            "UNSUPPORTED_IMAGE_FORMAT: SVG is not supported by the native bitmap clipboard".into(),
        );
    }
    let size = imagesize::size(path)
        .map_err(|_| "IMAGE_DECODE_FAILED: invalid image header".to_string())?;
    let width = u32::try_from(size.width).map_err(|_| "IMAGE_TOO_LARGE".to_string())?;
    let height = u32::try_from(size.height).map_err(|_| "IMAGE_TOO_LARGE".to_string())?;
    validate_dimensions(width, height)?;
    validate_rgba_bytes(width, height)?;
    let mut reader = ImageReader::open(path)
        .map_err(|_| "IMAGE_DECODE_FAILED: cannot open image".to_string())?
        .with_guessed_format()
        .map_err(|_| "IMAGE_DECODE_FAILED: unknown image format".to_string())?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_SIDE);
    limits.max_image_height = Some(MAX_SIDE);
    limits.max_alloc = Some((MAX_CLIPBOARD_BYTES as u64).saturating_mul(2));
    reader.limits(limits);
    let format = reader.format().ok_or("UNSUPPORTED_IMAGE_FORMAT")?;
    let decoded = reader
        .decode()
        .map_err(|_| "IMAGE_DECODE_FAILED: pixel decode failed".to_string())?;
    let rgba = decoded.to_rgba8().into_raw();
    // 兜底：解码结果与文件头尺寸不一致时仍不得把超限位图交给剪贴板
    if rgba.len() > MAX_CLIPBOARD_BYTES {
        return Err(TOO_LARGE_BYTES.into());
    }
    Ok(DecodedImage {
        width,
        height,
        format: format!("{format:?}").to_lowercase(),
        flattened: matches!(format, image::ImageFormat::Gif | image::ImageFormat::WebP),
        rgba,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageBuffer, Rgba};
    use std::fs;

    #[test]
    fn dimensions_are_checked_before_decode() {
        assert!(validate_dimensions(16_384, 1).is_ok());
        assert_eq!(
            validate_dimensions(16_385, 1),
            Err("IMAGE_TOO_LARGE".into())
        );
        assert_eq!(
            validate_dimensions(8_125, 8_125),
            Err("IMAGE_TOO_LARGE".into())
        );
        assert_eq!(validate_dimensions(0, 1), Err("IMAGE_TOO_LARGE".into()));
    }

    /// 只有文件头、没有像素数据的 PNG（合法签名 + IHDR + IEND，无 IDAT）。
    fn header_only_png(width: u32, height: u32) -> Vec<u8> {
        fn chunk(kind: &[u8; 4], data: &[u8]) -> Vec<u8> {
            let mut out = (data.len() as u32).to_be_bytes().to_vec();
            out.extend_from_slice(kind);
            out.extend_from_slice(data);
            let mut crc = crc32fast::Hasher::new();
            crc.update(kind);
            crc.update(data);
            out.extend_from_slice(&crc.finalize().to_be_bytes());
            out
        }
        let mut ihdr = Vec::new();
        ihdr.extend_from_slice(&width.to_be_bytes());
        ihdr.extend_from_slice(&height.to_be_bytes());
        ihdr.extend_from_slice(&[8, 6, 0, 0, 0]); // 8 位 RGBA；无压缩/滤波/隔行
        let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
        png.extend(chunk(b"IHDR", &ihdr));
        png.extend(chunk(b"IEND", &[]));
        png
    }

    /// RGBA 体积必须在像素解码**之前**按文件头拒绝。若只查 MAX_PIXELS，合法尺寸的大图
    /// （如 8000×8000）会先整图解码成上百 MiB 再被拒。夹具没有像素数据：若先解码，
    /// 得到的是 IMAGE_DECODE_FAILED 而不是 IMAGE_TOO_LARGE。
    #[test]
    fn rgba_budget_is_rejected_before_pixel_decode() {
        // 恰好 32MiB 允许，多一行即拒
        assert_eq!(validate_rgba_bytes(16_384, 512), Ok(()));
        assert_eq!(
            validate_rgba_bytes(16_384, 513),
            Err(TOO_LARGE_BYTES.into())
        );
        assert_eq!(
            validate_rgba_bytes(8_000, 8_000),
            Err(TOO_LARGE_BYTES.into())
        );

        let dir = std::env::temp_dir().join(format!("ziedit-image-budget-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let png = dir.join("wide.png");
        // 16.8MP：在 66MP 之内，RGBA 64MiB
        fs::write(&png, header_only_png(8_192, 2_048)).unwrap();
        assert_eq!(validate_dimensions(8_192, 2_048), Ok(()));
        assert_eq!(decode_image(&png).unwrap_err(), TOO_LARGE_BYTES);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn decodes_original_pixels_and_marks_gif_flattened() {
        let dir = std::env::temp_dir().join(format!("ziedit-image-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let png = dir.join("pixel.png");
        let pixel = ImageBuffer::from_pixel(2, 1, Rgba([1u8, 2, 3, 255]));
        pixel.save(&png).unwrap();
        let decoded = decode_image(&png).unwrap();
        assert_eq!((decoded.width, decoded.height), (2, 1));
        assert_eq!(decoded.rgba, vec![1, 2, 3, 255, 1, 2, 3, 255]);
        assert!(!decoded.flattened);
        let svg = dir.join("vector.svg");
        fs::write(&svg, "<svg xmlns=\"http://www.w3.org/2000/svg\"/>").unwrap();
        assert!(
            decode_image(&svg)
                .unwrap_err()
                .starts_with("UNSUPPORTED_IMAGE_FORMAT")
        );
        fs::remove_dir_all(dir).unwrap();
    }
}
