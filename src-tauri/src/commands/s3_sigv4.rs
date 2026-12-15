//! s3_sigv4 —— AWS Signature Version 4 纯协议子模块（ADR 016 Rev.2：零新依赖、零 Tauri
//! 运行时）。只做三件事：SigV4 规范请求/待签串/签名、RFC3986 URI 编码与 x-amz-date 民用历
//! 换算、端点解析与 URL/Host/规范 URI 拼接。全部为纯函数，供 s3.rs 的三条出网命令复用，
//! 并由五家服务商（AWS S3 / 阿里云 OSS / 腾讯云 COS / Cloudflare R2 / MinIO）的离线黄金
//! 请求向量锁死协议正确性（期望值由独立参照实现算出后硬编码，绝不用被测函数自身回填）。
use crate::vault::secure_zero;
use sha2::{Digest, Sha256};

/// 空载荷 SHA-256（SigV4 HEAD 探针的载荷哈希恒为空体）
pub const EMPTY_SHA256: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

// ── 哈希基元（自研 HMAC-SHA256；sha2 已在依赖面） ──

pub fn sha256(data: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(data);
    h.finalize().into()
}

pub fn hex_lower(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

/// HMAC-SHA256（RFC 2104，块长 64；超长密钥先哈希）。内部密钥材料在返回前清零。
pub fn hmac_sha256(key: &[u8], msg: &[u8]) -> [u8; 32] {
    const B: usize = 64;
    let mut k = [0u8; B];
    if key.len() > B {
        k[..32].copy_from_slice(&sha256(key));
    } else {
        k[..key.len()].copy_from_slice(key);
    }
    let (mut ipad, mut opad) = ([0x36u8; B], [0x5cu8; B]);
    for i in 0..B {
        ipad[i] ^= k[i];
        opad[i] ^= k[i];
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(msg);
    let ih = inner.finalize();
    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(ih);
    let result = outer.finalize().into();
    secure_zero(&mut k);
    secure_zero(&mut ipad);
    secure_zero(&mut opad);
    result
}

// ── AWS Signature Version 4（纯函数，官方向量锁单测） ──

/// SigV4 签名入参：headers 为完整签名头集合（含 host / x-amz-date / 逐案追加头），
/// 函数内部按名排序；payload_hash 为规范请求末行（PUT 用载荷真实哈希，HEAD 用空体哈希）。
pub struct SigV4<'a> {
    pub method: &'a str,
    pub canonical_uri: &'a str,
    pub query: &'a str,
    pub headers: &'a [(String, String)],
    pub payload_hash: &'a str,
    pub amz_date: &'a str,
    pub date_stamp: &'a str,
    pub region: &'a str,
    pub service: &'a str,
    pub access_key: &'a str,
    pub secret: &'a str,
}

/// 规范请求（调试与向量断言用）
pub fn sigv4_canonical_request(r: &SigV4) -> String {
    let mut hs = r.headers.to_vec();
    hs.sort_by(|a, b| a.0.cmp(&b.0));
    let canonical_headers: String = hs.iter().map(|(k, v)| format!("{k}:{v}\n")).collect();
    let signed_headers = hs
        .iter()
        .map(|(k, _)| k.as_str())
        .collect::<Vec<_>>()
        .join(";");
    format!(
        "{}\n{}\n{}\n{}\n{}\n{}",
        r.method, r.canonical_uri, r.query, canonical_headers, signed_headers, r.payload_hash
    )
}

/// 待签串（独立导出便于向量逐段断言：规范请求哈希碰撞时能定位错误层）
pub fn sigv4_string_to_sign(r: &SigV4) -> String {
    let canonical = sigv4_canonical_request(r);
    let cr_hash = hex_lower(&sha256(canonical.as_bytes()));
    format!(
        "AWS4-HMAC-SHA256\n{}\n{}/{}/{}/aws4_request\n{}",
        r.amz_date, r.date_stamp, r.region, r.service, cr_hash
    )
}

/// Authorization 头（AWS4-HMAC-SHA256 …）；日期/区域/服务/签名派生键用完即擦。
pub fn sigv4_authorization(r: &SigV4) -> String {
    let mut signing_key = format!("AWS4{}", r.secret).into_bytes();
    let mut k_date = hmac_sha256(&signing_key, r.date_stamp.as_bytes());
    secure_zero(&mut signing_key);
    let mut k_region = hmac_sha256(&k_date, r.region.as_bytes());
    let mut k_service = hmac_sha256(&k_region, r.service.as_bytes());
    let mut k_signing = hmac_sha256(&k_service, b"aws4_request");
    let sts = sigv4_string_to_sign(r);
    let signature = hex_lower(&hmac_sha256(&k_signing, sts.as_bytes()));
    secure_zero(&mut k_date);
    secure_zero(&mut k_region);
    secure_zero(&mut k_service);
    secure_zero(&mut k_signing);
    let mut hs = r.headers.to_vec();
    hs.sort_by(|a, b| a.0.cmp(&b.0));
    let signed_headers = hs
        .iter()
        .map(|(k, _)| k.as_str())
        .collect::<Vec<_>>()
        .join(";");
    format!(
        "AWS4-HMAC-SHA256 Credential={}/{}/{}/{}/aws4_request, SignedHeaders={}, Signature={}",
        r.access_key, r.date_stamp, r.region, r.service, signed_headers, signature
    )
}

/// SigV4 URI 编码：保留 A-Za-z0-9 - . _ ~；其余按 UTF-8 百分号大写十六进制。
/// keep_slash=true（对象键路径模式）保留 '/'；false 时 '/' 亦编码（查询值模式）。
pub fn uri_encode(s: &str, keep_slash: bool) -> String {
    let mut out = String::with_capacity(s.len());
    for &b in s.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(b as char)
            }
            b'/' if keep_slash => out.push('/'),
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

/// UTC 时间 → x-amz-date（YYYYMMDDTHHMMSSZ）/ date_stamp（YYYYMMDD）。
/// 手写民用历换算（Howard Hinnant civil_from_days），零时区依赖；本地时区的 {date}
/// 命名模板由前端生成（Rust 侧只需 UTC 签名时间）。
pub fn amz_timestamps_from_unix(secs: u64) -> (String, String) {
    let days = (secs / 86400) as i64;
    let rem = secs % 86400;
    let (hh, mm, ss) = (rem / 3600, rem % 3600 / 60, rem % 60);
    // civil_from_days：1970-03-01 起算的 Era 算法（避免闰年特判表）
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    (
        format!("{:04}{:02}{:02}T{:02}{:02}{:02}Z", y, m, d, hh, mm, ss),
        format!("{:04}{:02}{:02}", y, m, d),
    )
}

// ── 端点解析与请求三要素拼接（纯函数，测试锁行为） ──

/// 端点解析结果：scheme 与 host[:port]（非默认端口显式保留——Host 头与 URL 必须一致）
#[derive(Debug)]
pub struct ParsedEndpoint {
    pub scheme: String,
    pub host_header: String,
    pub is_https: bool,
}

pub fn parse_endpoint(endpoint: &str) -> Result<ParsedEndpoint, String> {
    let url = reqwest::Url::parse(endpoint).map_err(|e| format!("E6001:endpoint:{e}"))?;
    let scheme = url.scheme().to_ascii_lowercase();
    if scheme != "https" && scheme != "http" {
        return Err(format!("E6001:endpoint:scheme {scheme}"));
    }
    // 端点只允许 origin 形态：多余路径段 / 查询串 / fragment 一律拒绝。若静默容忍，
    // 拼接对象键时会截断或叠加出与服务端规范化不一致的请求路径（签名 403 难排查）。
    if url.path().len() > 1 || url.query().is_some() || url.fragment().is_some() {
        return Err("E6001:endpoint:path".into());
    }
    // 凭据不得夹在端点里：静默丢弃会让它以明文留在设置文件里，而调用方还以为它生效了
    if !url.username().is_empty() || url.password().is_some() {
        return Err("E6001:endpoint:userinfo".into());
    }
    let mut host_header = url.host_str().ok_or("E6001:endpoint:no host")?.to_string();
    if let Some(p) = url.port() {
        host_header.push(':');
        host_header.push_str(&p.to_string());
    }
    let is_https = scheme == "https";
    Ok(ParsedEndpoint {
        scheme,
        host_header,
        is_https,
    })
}

/// PUT 请求三要素：完整 URL / Host 头 / 规范 URI（对象键按 SigV4 编码）。
/// 键在此剥离首尾斜杠：前缀或模板拼出的 `/前缀/键` 若不归一，URL 与规范 URI 会出现
/// `//键` 双斜杠——客户端签名 URI 与服务端规范化 URI 不一致会直接 403。
fn valid_bucket_name(bucket: &str) -> bool {
    !bucket.is_empty()
        && bucket.len() <= 63
        && !bucket.contains("..")
        && !bucket.starts_with(['.', '-'])
        && !bucket.ends_with(['.', '-'])
        && bucket
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_'))
}

pub fn build_put_parts(
    endpoint: &str,
    bucket: &str,
    key: &str,
    address_style: &str,
) -> Result<(String, String, String), String> {
    let ep = parse_endpoint(endpoint)?;
    let key = key.trim_matches('/');
    let enc_key = uri_encode(key, true);
    if !valid_bucket_name(bucket) {
        return Err("E6001:bucket".into());
    }
    let parts = match address_style {
        "virtual-host" => {
            let host = format!("{}.{}", bucket, ep.host_header);
            (
                format!("{}://{}/{}", ep.scheme, host, enc_key),
                host,
                format!("/{}", enc_key),
            )
        }
        // 默认 path（MinIO/R2/自建端点兼容面最广）
        _ => (
            format!("{}://{}/{}/{}", ep.scheme, ep.host_header, bucket, enc_key),
            ep.host_header,
            format!("/{}/{}", bucket, enc_key),
        ),
    };
    Ok(parts)
}

/// 桶级 HEAD 探针三要素（空载荷签名：path 风格 HEAD /{bucket}，virtual-host 风格 HEAD /）。
pub fn build_head_parts(
    endpoint: &str,
    bucket: &str,
    address_style: &str,
) -> Result<(String, String, String), String> {
    let ep = parse_endpoint(endpoint)?;
    if !valid_bucket_name(bucket) {
        return Err("E6001:bucket".into());
    }
    Ok(match address_style {
        "virtual-host" => {
            let host = format!("{}.{}", bucket, ep.host_header);
            (format!("{}://{}/", ep.scheme, host), host, "/".to_string())
        }
        _ => (
            format!("{}://{}/{}", ep.scheme, ep.host_header, bucket),
            ep.host_header,
            format!("/{bucket}"),
        ),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// AWS General Reference 官方示例（sigv4-signed-request-examples）：
    /// GET https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08 全量锁——
    /// 规范请求哈希 / 待签串 / 最终签名三段均为官方发布值。
    #[test]
    fn sigv4_official_iam_vector() {
        let headers = vec![
            (
                "content-type".to_string(),
                "application/x-www-form-urlencoded; charset=utf-8".to_string(),
            ),
            ("host".to_string(), "iam.amazonaws.com".to_string()),
            ("x-amz-date".to_string(), "20150830T123600Z".to_string()),
        ];
        let r = SigV4 {
            method: "GET",
            canonical_uri: "/",
            query: "Action=ListUsers&Version=2010-05-08",
            headers: &headers,
            payload_hash: EMPTY_SHA256,
            amz_date: "20150830T123600Z",
            date_stamp: "20150830",
            region: "us-east-1",
            service: "iam",
            access_key: "AKIDEXAMPLE",
            secret: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
        };
        // 规范请求与待签串的官方发布哈希（两中间值一并对锁——签名碰撞时中间值定位错误层）
        let canonical = sigv4_canonical_request(&r);
        assert_eq!(
            hex_lower(&sha256(canonical.as_bytes())),
            "f536975d06c0309214f805bb90ccff089219ecd68b2577efef23edd43b7e1a59",
            "canonical request hash (official)"
        );
        assert_eq!(
            hex_lower(&sha256(sigv4_string_to_sign(&r).as_bytes())),
            "bf336ef349a108bd9d6764b6b5202e90120038281f3774b363ff31e51a74b7e2",
            "string-to-sign hash (official)"
        );
        let auth = sigv4_authorization(&r);
        assert!(
            auth.ends_with(
                ", Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7"
            ),
            "official signature, got: {auth}"
        );
        assert!(auth.starts_with(
            "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, SignedHeaders=content-type;host;x-amz-date,"
        ));
    }

    // ── 五家服务商离线黄金请求向量（契约 §3；零真实密钥全自动验收） ──

    /// 黄金向量的固定输入（全部公开样例值，写入测试即文档）：
    /// - AK/SK 用 AWS 官方文档公开示例密钥对；
    /// - 签名时间固定为 2026-12-13T00:00:00Z（unix 1_797_120_000，amz_timestamps 换算另有单测）；
    /// - 载荷固定 21 字节 ASCII `b"ziedit-golden-payload"`，其十六进制小写 SHA-256 即
    ///   `GOLDEN_PAYLOAD_HASH`（PUT 的 x-amz-content-sha256 与规范请求末行）；
    /// - 期望值（CanonicalRequest / StringToSign / Signature / Authorization / Host /
    ///   规范 URI）由独立 Node crypto 参照实现按官方 SigV4 步骤逐步算出后硬编码，
    ///   绝不用被测函数自身输出回填。
    const AK: &str = "AKIDEXAMPLE";
    const SK: &str = "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY";
    const AMZ_DATE: &str = "20261213T000000Z";
    const DATE_STAMP: &str = "20261213";
    const GOLDEN_PAYLOAD: &[u8] = b"ziedit-golden-payload";
    const GOLDEN_PAYLOAD_HASH: &str =
        "69522cf192934f735bd76c2f31d84d7f4e4c64d161625bc99ba30fd949b232b8";

    /// 黄金载荷哈希自锁：独立实现给出的哈希必须对得上固定载荷（防常量抄错）。
    #[test]
    fn golden_payload_hash_is_sha256_of_fixed_payload() {
        assert_eq!(hex_lower(&sha256(GOLDEN_PAYLOAD)), GOLDEN_PAYLOAD_HASH);
    }

    /// 按生产请求形态签名：parse_endpoint + build_put_parts 得 URL/Host/规范 URI，
    /// 再以 s3_put_object 的最小标准头集合（host / x-amz-content-sha256 / x-amz-date）签名。
    fn sign_put(
        endpoint: &str,
        bucket: &str,
        key: &str,
        region: &str,
        style: &str,
    ) -> ((String, String, String), String, String, String) {
        let (url, host, uri) = build_put_parts(endpoint, bucket, key, style).unwrap();
        let headers = vec![
            ("host".to_string(), host.clone()),
            (
                "x-amz-content-sha256".to_string(),
                GOLDEN_PAYLOAD_HASH.to_string(),
            ),
            ("x-amz-date".to_string(), AMZ_DATE.to_string()),
        ];
        let r = SigV4 {
            method: "PUT",
            canonical_uri: &uri,
            query: "",
            headers: &headers,
            payload_hash: GOLDEN_PAYLOAD_HASH,
            amz_date: AMZ_DATE,
            date_stamp: DATE_STAMP,
            region,
            service: "s3",
            access_key: AK,
            secret: SK,
        };
        // 三段签名输出先在借用存活期内取完，再连同请求三要素一起返回
        let cr = sigv4_canonical_request(&r);
        let sts = sigv4_string_to_sign(&r);
        let auth = sigv4_authorization(&r);
        ((url, host, uri), cr, sts, auth)
    }

    /// 场景 1 AWS S3（virtual-host，s3.us-east-1.amazonaws.com，us-east-1）：PUT 真实
    /// SHA-256 的 CanonicalRequest / StringToSign / Authorization 全量锁。
    #[test]
    fn golden_aws_put_real_payload_sha256() {
        let ((url, host, uri), cr, sts, auth) = sign_put(
            "https://s3.us-east-1.amazonaws.com",
            "mybucket",
            "img/2026-12-13/abc.png",
            "us-east-1",
            "virtual-host",
        );
        assert_eq!(
            url,
            "https://mybucket.s3.us-east-1.amazonaws.com/img/2026-12-13/abc.png"
        );
        assert_eq!(host, "mybucket.s3.us-east-1.amazonaws.com");
        assert_eq!(uri, "/img/2026-12-13/abc.png");
        assert_eq!(
            cr,
            "PUT\n/img/2026-12-13/abc.png\n\nhost:mybucket.s3.us-east-1.amazonaws.com\n\
             x-amz-content-sha256:69522cf192934f735bd76c2f31d84d7f4e4c64d161625bc99ba30fd949b232b8\n\
             x-amz-date:20261213T000000Z\n\nhost;x-amz-content-sha256;x-amz-date\n\
             69522cf192934f735bd76c2f31d84d7f4e4c64d161625bc99ba30fd949b232b8"
        );
        assert_eq!(
            sts,
            "AWS4-HMAC-SHA256\n20261213T000000Z\n20261213/us-east-1/s3/aws4_request\n\
             4bd77c4a6e42af83a6e50dd7eface2e15b123761d9a4f2c1d9cfaf1116ff49c9"
        );
        assert_eq!(
            auth,
            "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261213/us-east-1/s3/aws4_request, \
             SignedHeaders=host;x-amz-content-sha256;x-amz-date, \
             Signature=ce2cf549b56cc60ce507bf63d935c1b24ab2453b9cb1deeb4148527a0fd53d91"
        );
    }

    /// 场景 2 阿里云 OSS（virtual-host，s3.oss-cn-hangzhou.aliyuncs.com，cn-hangzhou）：
    /// Host 含桶前缀的 s3.oss- 兼容端点，Credential scope 为 /cn-hangzhou/s3/aws4_request。
    #[test]
    fn golden_oss_put_virtual_host_scope() {
        let ((url, host, uri), cr, sts, auth) = sign_put(
            "https://s3.oss-cn-hangzhou.aliyuncs.com",
            "mybucket",
            "img/2026-12-13/abc.png",
            "cn-hangzhou",
            "virtual-host",
        );
        assert_eq!(
            url,
            "https://mybucket.s3.oss-cn-hangzhou.aliyuncs.com/img/2026-12-13/abc.png"
        );
        assert_eq!(host, "mybucket.s3.oss-cn-hangzhou.aliyuncs.com");
        assert_eq!(uri, "/img/2026-12-13/abc.png");
        assert_eq!(
            cr,
            "PUT\n/img/2026-12-13/abc.png\n\nhost:mybucket.s3.oss-cn-hangzhou.aliyuncs.com\n\
             x-amz-content-sha256:69522cf192934f735bd76c2f31d84d7f4e4c64d161625bc99ba30fd949b232b8\n\
             x-amz-date:20261213T000000Z\n\nhost;x-amz-content-sha256;x-amz-date\n\
             69522cf192934f735bd76c2f31d84d7f4e4c64d161625bc99ba30fd949b232b8"
        );
        assert_eq!(
            sts,
            "AWS4-HMAC-SHA256\n20261213T000000Z\n20261213/cn-hangzhou/s3/aws4_request\n\
             1409c22f3de28d4852c329db126aea266d6746ab26369972e3d2e7705671a907"
        );
        assert!(auth.contains("Credential=AKIDEXAMPLE/20261213/cn-hangzhou/s3/aws4_request"));
        assert!(
            auth.ends_with(
                "Signature=09cf5e746a313c72fc03e04b4d3dddd31a1791287113471501b0ac81f1f7a2f8"
            ),
            "oss signature, got: {auth}"
        );
    }

    /// 场景 3 腾讯云 COS（virtual-host，cos.ap-guangzhou.myqcloud.com，ap-guangzhou，
    /// 桶 img-1250000000）：Host 为 img-1250000000.cos.ap-guangzhou.myqcloud.com。
    #[test]
    fn golden_cos_put_appid_bucket_host() {
        let ((url, host, uri), _, sts, auth) = sign_put(
            "https://cos.ap-guangzhou.myqcloud.com",
            "img-1250000000",
            "img/2026-12-13/abc.png",
            "ap-guangzhou",
            "virtual-host",
        );
        assert_eq!(
            url,
            "https://img-1250000000.cos.ap-guangzhou.myqcloud.com/img/2026-12-13/abc.png"
        );
        assert_eq!(host, "img-1250000000.cos.ap-guangzhou.myqcloud.com");
        assert_eq!(uri, "/img/2026-12-13/abc.png");
        assert_eq!(
            sts,
            "AWS4-HMAC-SHA256\n20261213T000000Z\n20261213/ap-guangzhou/s3/aws4_request\n\
             141f1a075369be9e8a646acf060a4a8693933459e43eb8a0629f862e6320778e"
        );
        assert!(
            auth.ends_with(
                "Signature=c7e9cbe77de7713b147cd90ac4efb8178a7f400c12327cea49a2231c5730b896"
            ),
            "cos signature, got: {auth}"
        );
    }

    /// 场景 4 Cloudflare R2（path 风格，acct123.r2.cloudflarestorage.com，区域恒 auto）：
    /// 规范 URI 含桶段（/mybucket/ 加对象键），scope 为 /auto/s3/aws4_request。
    #[test]
    fn golden_r2_put_path_style_auto_region() {
        let ((url, host, uri), cr, sts, auth) = sign_put(
            "https://acct123.r2.cloudflarestorage.com",
            "mybucket",
            "img/2026-12-13/abc.png",
            "auto",
            "path",
        );
        assert_eq!(
            url,
            "https://acct123.r2.cloudflarestorage.com/mybucket/img/2026-12-13/abc.png"
        );
        assert_eq!(host, "acct123.r2.cloudflarestorage.com");
        assert_eq!(uri, "/mybucket/img/2026-12-13/abc.png");
        assert_eq!(
            cr,
            "PUT\n/mybucket/img/2026-12-13/abc.png\n\nhost:acct123.r2.cloudflarestorage.com\n\
             x-amz-content-sha256:69522cf192934f735bd76c2f31d84d7f4e4c64d161625bc99ba30fd949b232b8\n\
             x-amz-date:20261213T000000Z\n\nhost;x-amz-content-sha256;x-amz-date\n\
             69522cf192934f735bd76c2f31d84d7f4e4c64d161625bc99ba30fd949b232b8"
        );
        assert_eq!(
            sts,
            "AWS4-HMAC-SHA256\n20261213T000000Z\n20261213/auto/s3/aws4_request\n\
             82d485a654a31315a9616ecdfdfd289bb139c5b75eaed23e9423d3c3039dafd4"
        );
        assert!(
            auth.ends_with(
                "Signature=7e3f3de0bb9189ba136c54ad3432cf6410c4607b92a576c12b333aa0db15a374"
            ),
            "r2 signature, got: {auth}"
        );
    }

    /// 场景 5 MinIO 非默认端口（path 风格，http://192.168.1.10:9000，us-east-1）：
    /// Host 头携带端口，载荷哈希为真实 SHA-256（明文 HTTP 下同样带端到端校验）。
    #[test]
    fn golden_minio_put_host_with_port_real_hash() {
        let ((url, host, uri), cr, sts, auth) = sign_put(
            "http://192.168.1.10:9000",
            "mybucket",
            "img/2026-12-13/abc.png",
            "us-east-1",
            "path",
        );
        assert_eq!(
            url,
            "http://192.168.1.10:9000/mybucket/img/2026-12-13/abc.png"
        );
        assert_eq!(host, "192.168.1.10:9000");
        assert_eq!(uri, "/mybucket/img/2026-12-13/abc.png");
        assert_eq!(
            cr,
            "PUT\n/mybucket/img/2026-12-13/abc.png\n\nhost:192.168.1.10:9000\n\
             x-amz-content-sha256:69522cf192934f735bd76c2f31d84d7f4e4c64d161625bc99ba30fd949b232b8\n\
             x-amz-date:20261213T000000Z\n\nhost;x-amz-content-sha256;x-amz-date\n\
             69522cf192934f735bd76c2f31d84d7f4e4c64d161625bc99ba30fd949b232b8"
        );
        assert_eq!(
            sts,
            "AWS4-HMAC-SHA256\n20261213T000000Z\n20261213/us-east-1/s3/aws4_request\n\
             e04667b4a59ab43a5a153c4ef7ade440ede3a4b30b14bf627dc4af1eba738446"
        );
        assert!(
            auth.ends_with(
                "Signature=79c1fd130ae7be6bb51800e8ded173bbefba0ccaf763cac94aaf798a12eee661"
            ),
            "minio signature, got: {auth}"
        );
    }

    /// 边界回归：中文与空格键名按 RFC3986 编码进 URL 与规范 URI（百分号大写、空格 %20）。
    #[test]
    fn golden_cjk_and_space_key_rfc3986_encoded() {
        let ((url, host, uri), _, _, auth) = sign_put(
            "https://s3.us-east-1.amazonaws.com",
            "mybucket",
            "img/2026-12-13/截图 A.png",
            "us-east-1",
            "virtual-host",
        );
        assert_eq!(
            url,
            "https://mybucket.s3.us-east-1.amazonaws.com/img/2026-12-13/%E6%88%AA%E5%9B%BE%20A.png"
        );
        assert_eq!(host, "mybucket.s3.us-east-1.amazonaws.com");
        assert_eq!(uri, "/img/2026-12-13/%E6%88%AA%E5%9B%BE%20A.png");
        assert!(
            auth.ends_with(
                "Signature=9aa02b3e8daab94934a93a9b3f6222f8ae8e6b4d3d232af69a0d57e296d7a0fb"
            ),
            "cjk key signature, got: {auth}"
        );
    }

    /// HEAD 探针（空载荷哈希）：virtual-host 风格签 `/`，path 风格签 `/{bucket}`。
    #[test]
    fn golden_head_empty_payload_both_styles() {
        let sign_head = |endpoint: &str, bucket: &str, style: &str, region: &str| {
            let (_, host, uri) = build_head_parts(endpoint, bucket, style).unwrap();
            let headers = vec![
                ("host".to_string(), host),
                ("x-amz-content-sha256".to_string(), EMPTY_SHA256.to_string()),
                ("x-amz-date".to_string(), AMZ_DATE.to_string()),
            ];
            let r = SigV4 {
                method: "HEAD",
                canonical_uri: &uri,
                query: "",
                headers: &headers,
                payload_hash: EMPTY_SHA256,
                amz_date: AMZ_DATE,
                date_stamp: DATE_STAMP,
                region,
                service: "s3",
                access_key: AK,
                secret: SK,
            };
            let sts = sigv4_string_to_sign(&r);
            let auth = sigv4_authorization(&r);
            (uri, sts, auth)
        };
        let (uri, sts, auth) = sign_head(
            "https://s3.us-east-1.amazonaws.com",
            "mybucket",
            "virtual-host",
            "us-east-1",
        );
        assert_eq!(uri, "/");
        assert_eq!(
            sts,
            "AWS4-HMAC-SHA256\n20261213T000000Z\n20261213/us-east-1/s3/aws4_request\n\
             413e899b098b9437cdde8e16d1f29cc253f000cff9da138ef93090424ea4453d"
        );
        assert!(
            auth.ends_with(
                "Signature=b100e67a54f6b573159583e37dabde58c57cab411ffacd52aa0f4dc0c6b022e8"
            ),
            "head(vh) signature, got: {auth}"
        );
        let (uri, sts, auth) =
            sign_head("http://192.168.1.10:9000", "mybucket", "path", "us-east-1");
        assert_eq!(uri, "/mybucket");
        assert_eq!(
            sts,
            "AWS4-HMAC-SHA256\n20261213T000000Z\n20261213/us-east-1/s3/aws4_request\n\
             1007e413b1c633943023b5b1ffddd602f351c3e3c9d7b1dd6b35986500b4bb91"
        );
        assert!(
            auth.ends_with(
                "Signature=0b02ecb8ea39accbaef53058ed7cbb3ef7a73820a52fe133572b33dff2011def"
            ),
            "head(path) signature, got: {auth}"
        );
    }

    #[test]
    fn uri_encode_sigv4_rules() {
        // 非保留字符原样；空格 %20（非 '+'）；UTF-8 百分号大写；斜杠按模式
        assert_eq!(uri_encode("aA1-._~", true), "aA1-._~");
        assert_eq!(uri_encode("a b", true), "a%20b");
        assert_eq!(uri_encode("截图 A.png", true), "%E6%88%AA%E5%9B%BE%20A.png");
        assert_eq!(
            uri_encode("img/截图.png", true),
            "img/%E6%88%AA%E5%9B%BE.png"
        );
        assert_eq!(uri_encode("a/b", false), "a%2Fb");
    }

    #[test]
    fn amz_timestamps_civil_calendar() {
        // 期望值经 Python datetime（权威时区库）核对：纪元 / 闰日 / 2100 世纪非闰年
        assert_eq!(
            amz_timestamps_from_unix(0),
            ("19700101T000000Z".into(), "19700101".into())
        );
        assert_eq!(
            amz_timestamps_from_unix(951782400),
            ("20000229T000000Z".into(), "20000229".into())
        );
        assert_eq!(
            amz_timestamps_from_unix(4102444800),
            ("21000101T000000Z".into(), "21000101".into())
        );
        assert_eq!(
            amz_timestamps_from_unix(1_797_120_000),
            ("20261213T000000Z".into(), "20261213".into()),
            "黄金向量固定日期与民用历换算互锁"
        );
    }

    #[test]
    fn build_put_parts_styles_and_port() {
        // path 风格（默认）：bucket 进路径
        let (url, host, cu) = build_put_parts(
            "https://s3.example.local",
            "bucket",
            "2026-10-17/ab.png",
            "path",
        )
        .unwrap();
        assert_eq!(url, "https://s3.example.local/bucket/2026-10-17/ab.png");
        assert_eq!(host, "s3.example.local");
        assert_eq!(cu, "/bucket/2026-10-17/ab.png");
        // virtual-host：bucket 进 host
        let (url, host, cu) = build_put_parts(
            "https://s3.example.local",
            "bucket",
            "2026-10-17/ab.png",
            "virtual-host",
        )
        .unwrap();
        assert_eq!(url, "https://bucket.s3.example.local/2026-10-17/ab.png");
        assert_eq!(host, "bucket.s3.example.local");
        assert_eq!(cu, "/2026-10-17/ab.png");
        // 非默认端口：Host 头与 URL 一致携带
        let (url, host, _) =
            build_put_parts("http://minio.local:9000", "b", "k.png", "path").unwrap();
        assert_eq!(url, "http://minio.local:9000/b/k.png");
        assert_eq!(host, "minio.local:9000");
        // 对象键非 ASCII：URL 与规范 URI 同用 SigV4 编码
        let (url, _, cu) =
            build_put_parts("https://s3.example.local", "b", "截图 A.png", "path").unwrap();
        assert_eq!(url, "https://s3.example.local/b/%E6%88%AA%E5%9B%BE%20A.png");
        assert_eq!(cu, "/b/%E6%88%AA%E5%9B%BE%20A.png");
        // 对象键首尾斜杠在拼接前剥离：杜绝 `//键` 双斜杠（签名 URI 与服务端规范化不一致即 403）
        let (url, _, cu) =
            build_put_parts("https://s3.example.local", "b", "/img/k.png", "path").unwrap();
        assert_eq!(url, "https://s3.example.local/b/img/k.png");
        assert_eq!(cu, "/b/img/k.png");
        let (url, _, cu) =
            build_put_parts("https://s3.example.local", "b", "img/", "path").unwrap();
        assert_eq!(url, "https://s3.example.local/b/img");
        assert_eq!(cu, "/b/img");
        // 非法 bucket（空 / 含路径分隔符）拒绝
        assert!(build_put_parts("https://s3.example.local", "", "k", "path").is_err());
        assert!(build_put_parts("https://s3.example.local", "a/b", "k", "path").is_err());
    }

    /// 端点解析拒绝带非空路径段 / 查询串 / fragment 的输入：静默容忍会拼出与
    /// 服务端规范化不一致的请求路径（签名 403 难排查）。
    #[test]
    fn parse_endpoint_rejects_path_query_fragment() {
        assert!(parse_endpoint("https://s3.example.local").is_ok());
        assert!(parse_endpoint("https://s3.example.local/").is_ok());
        assert_eq!(
            parse_endpoint("https://s3.example.local/bucket").unwrap_err(),
            "E6001:endpoint:path"
        );
        assert_eq!(
            parse_endpoint("https://s3.example.local/?a=b").unwrap_err(),
            "E6001:endpoint:path"
        );
        assert_eq!(
            parse_endpoint("https://s3.example.local#frag").unwrap_err(),
            "E6001:endpoint:path"
        );
        // 非 http(s) 协议与缺 host 口径不变
        assert!(
            parse_endpoint("ftp://s3.example.local")
                .unwrap_err()
                .starts_with("E6001:endpoint:scheme")
        );
        assert!(
            parse_endpoint("s3.example.local")
                .unwrap_err()
                .starts_with("E6001:endpoint:")
        );
    }

    /// 夹带用户名 / 密码的端点一律拒绝，不静默丢弃
    #[test]
    fn parse_endpoint_rejects_userinfo() {
        for endpoint in ["https://ak@example.com", "https://ak:sk@example.com:9000"] {
            assert_eq!(
                parse_endpoint(endpoint).unwrap_err(),
                "E6001:endpoint:userinfo",
                "{endpoint}"
            );
        }
    }

    #[test]
    fn bucket_name_rejects_injection_and_traversal_chars() {
        for bad in [
            "",
            "a/b",
            "a\\b",
            "a?x=1",
            "a#frag",
            "a@evil.com",
            "a..b",
            ".leading",
            "trailing.",
            "has space",
        ] {
            assert_eq!(
                build_put_parts("https://s3.example.local", bad, "k.png", "path").unwrap_err(),
                "E6001:bucket",
                "{bad}"
            );
            assert_eq!(
                build_head_parts("https://s3.example.local", bad, "virtual-host").unwrap_err(),
                "E6001:bucket",
                "{bad}"
            );
        }
        assert!(
            build_put_parts(
                "https://s3.example.local",
                "my-bucket_01.ok",
                "k.png",
                "path"
            )
            .is_ok()
        );
    }
}
