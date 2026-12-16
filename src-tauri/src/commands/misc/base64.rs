/// base64 标准编码（无外部依赖自实现，字体导入专用）
/// base64（自研实现，零新依赖；hex_bytes 窗口返回与 font_read 共用；s3 上传/取图与
/// image_write 经 base64_decode 往返）
pub fn base64_encode(data: &[u8]) -> String {
    const TBL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        out.push(TBL[(n >> 18) as usize & 63] as char);
        out.push(TBL[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            TBL[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TBL[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

/// 有界 base64 解码的拒绝原因。`TooLarge` 的两个变体载荷都在分配解码缓冲之前得出。
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Base64DecodeError {
    /// 编码长度不是 4 的倍数
    InvalidLength(usize),
    /// 解码后字节数超过上限（估计值或精确值）
    TooLarge(usize),
    /// 字符集或填充非法（文案与历史错误串逐字一致）
    Invalid(String),
}

impl std::fmt::Display for Base64DecodeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidLength(len) => write!(f, "length {len} not multiple of 4"),
            Self::TooLarge(bytes) => write!(f, "decoded size {bytes} exceeds the limit"),
            Self::Invalid(reason) => f.write_str(reason),
        }
    }
}

/// base64 标准解码（自研实现，与 base64_encode 互逆；图床上传路径专用——
/// 前端 FileReader 读图为 base64 过 IPC，Rust 侧解码后走 s3_put_object）。
/// 严格校验：非法字符 / 长度非 4 倍数 / 填充位后仍有数据均报错（防静默截断）。
/// 不设上限；IPC 入口一律改走 [`base64_decode_bounded`]。
pub fn base64_decode(s: &str) -> Result<Vec<u8>, String> {
    base64_decode_bounded(s, usize::MAX).map_err(|e| e.to_string())
}

/// 有界 base64 标准解码：IPC 传入的编码串先过上限预检，再分配解码缓冲——
/// 超限输入不产生任何解码分配。旧路径先全量解码再查上限，渲染层异常传入超大载荷时
/// 峰值占用翻倍。判定顺序：
/// 1. 空串 → 空；
/// 2. 长度非 4 的倍数 → `InvalidLength`；
/// 3. 编码长度超过 `max_decoded_bytes.div_ceil(3) * 4` → `TooLarge`（估计解码字节数）；
/// 4. 按尾块填充算出精确解码长度，超上限 → `TooLarge`（精确值）；
/// 5. 校验填充位置与字符集，按精确长度一次预分配后解码。
pub(crate) fn base64_decode_bounded(
    input: &str,
    max_decoded_bytes: usize,
) -> Result<Vec<u8>, Base64DecodeError> {
    fn val(c: u8) -> Result<u32, Base64DecodeError> {
        match c {
            b'A'..=b'Z' => Ok((c - b'A') as u32),
            b'a'..=b'z' => Ok((c - b'a') as u32 + 26),
            b'0'..=b'9' => Ok((c - b'0') as u32 + 52),
            b'+' => Ok(62),
            b'/' => Ok(63),
            _ => Err(Base64DecodeError::Invalid(format!(
                "invalid base64 character: {}",
                c as char
            ))),
        }
    }
    let bytes = input.as_bytes();
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    if !bytes.len().is_multiple_of(4) {
        return Err(Base64DecodeError::InvalidLength(bytes.len()));
    }
    if bytes.len() > max_decoded_bytes.div_ceil(3).saturating_mul(4) {
        return Err(Base64DecodeError::TooLarge(bytes.len() / 4 * 3));
    }
    // 填充只可能出现在尾块：末 4 字节足以定出精确解码长度
    let tail = &bytes[bytes.len() - 4..];
    let tail_pad = tail.iter().rev().take_while(|&&c| c == b'=').count();
    if tail_pad > 2 || tail[..4 - tail_pad].contains(&b'=') {
        return Err(Base64DecodeError::Invalid("misplaced padding".into()));
    }
    let decoded_len = bytes.len() / 4 * 3 - tail_pad;
    if decoded_len > max_decoded_bytes {
        return Err(Base64DecodeError::TooLarge(decoded_len));
    }
    let mut out = Vec::with_capacity(decoded_len);
    let chunks = bytes.len() / 4;
    for (ci, chunk) in bytes.as_chunks::<4>().0.iter().enumerate() {
        let pad = chunk.iter().filter(|&&c| c == b'=').count();
        if pad > 2 || chunk[..4 - pad].contains(&b'=') {
            return Err(Base64DecodeError::Invalid("misplaced padding".into()));
        }
        // 尾块外的 '=' 都是非法（填充只出现在末块）
        if ci + 1 < chunks && pad > 0 {
            return Err(Base64DecodeError::Invalid(
                "padding in non-final chunk".into(),
            ));
        }
        let n = (val(chunk[0])? << 18)
            | (val(chunk[1])? << 12)
            | if pad < 2 { val(chunk[2])? << 6 } else { 0 }
            | if pad < 1 { val(chunk[3])? } else { 0 };
        out.push((n >> 16) as u8);
        if pad < 2 {
            out.push((n >> 8) as u8);
        }
        if pad < 1 {
            out.push(n as u8);
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    #[test]
    fn base64_decode_bounded_rejects_before_decoding() {
        use super::{Base64DecodeError as E, base64_decode_bounded as decode};
        let ok = |bytes: &[u8]| Ok(bytes.to_vec());
        // 空串恒放行；恰好等于上限放行（无填充 / 1 个 / 2 个填充各一档）
        assert_eq!(decode("", 0), ok(b""));
        assert_eq!(decode("QUJD", 3), ok(b"ABC"));
        assert_eq!(decode("QUI=", 2), ok(b"AB"));
        assert_eq!(decode("QQ==", 1), ok(b"A"));
        // 编码长度预检：超过 max_encoded 即拒，载荷为估计值（按满编估算，不扣除填充）
        assert_eq!(decode("QUJDRA==", 3), Err(E::TooLarge(6)));
        assert_eq!(decode("QQ==", 0), Err(E::TooLarge(3)));
        // 编码长度仍在 max_encoded 内，精确解码长度越线：载荷为精确值
        assert_eq!(decode("QUJDREVG", 4), Err(E::TooLarge(6)));
        assert_eq!(decode("QUI=", 1), Err(E::TooLarge(2)));
        // 对齐检查先于上限：超长的非 4 倍数输入报长度而非超限
        assert_eq!(decode("QUJDRA==QUJDRA", 1), Err(E::InvalidLength(14)));
        // 非法字符与填充位置
        assert_eq!(
            decode("QU!D", 1024),
            Err(E::Invalid("invalid base64 character: !".into()))
        );
        assert_eq!(
            decode("QQ==QUJD", 1024),
            Err(E::Invalid("padding in non-final chunk".into()))
        );
        assert_eq!(
            decode("QUJD====", 1024),
            Err(E::Invalid("misplaced padding".into()))
        );
        assert_eq!(
            decode("Q=JD", 1024),
            Err(E::Invalid("misplaced padding".into()))
        );
    }

    #[test]
    fn base64_decode_bounded_keeps_legacy_error_messages() {
        // 既有 IPC 错误口径不变：无上限解码的文案与有界实现逐字一致
        for bad in [
            "QUJ", "QU!D", "QU=DQUJD", "QQ==QUJD", "QUJD====", "Q=JD", "QQ=A",
        ] {
            assert_eq!(
                super::base64_decode(bad).unwrap_err(),
                super::base64_decode_bounded(bad, usize::MAX)
                    .unwrap_err()
                    .to_string(),
                "{bad}"
            );
        }
    }
}
