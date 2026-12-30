use super::*;

/// rustls ring provider 经 Once 幂等安装：连续构造两个 TLS 客户端都成功
/// （第二次安装尝试被 Once 短路，不会 panic，也不会因 provider 未装而失败）。
#[test]
fn guarded_client_builds_repeatedly_with_installed_provider() {
    let addrs = vec!["127.0.0.1:443".parse().unwrap()];
    let first = guarded_client("127.0.0.1", &addrs, REQ_TIMEOUT, REQ_TIMEOUT);
    let second = guarded_client("127.0.0.1", &addrs, REQ_TIMEOUT, REQ_TIMEOUT);
    assert!(first.is_ok(), "{:?}", first.err());
    assert!(second.is_ok(), "{:?}", second.err());
    // 安装幂等：Once 已执行过，provider 已在默认槽位（重复安装被忽略）
    install_rustls_provider();
}

#[test]
fn cache_atomic_write_failure_does_not_fall_back_to_overwrite() {
    let dir = std::env::temp_dir().join(format!("ziedit-cache-atomic-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let target = dir.join("0123456789abcdef");
    std::fs::create_dir_all(&target).unwrap();
    std::fs::write(target.join("keep"), b"original").unwrap();
    assert!(crate::store::atomic_write(&target, b"replacement").is_err());
    assert_eq!(std::fs::read(target.join("keep")).unwrap(), b"original");
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn network_errors_do_not_expose_request_urls() {
    guard::install_rustls_provider();
    let sensitive_url = reqwest::Url::parse(
        "https://sample-user:sample-password@example.test/private?token=sample-token#sample-fragment",
    )
    .unwrap();
    let err = reqwest::Client::new()
        .get("http://[")
        .build()
        .unwrap_err()
        .with_url(sensitive_url);
    let message = network_error(err);
    assert!(message.starts_with("E6004:"));
    for sensitive in [
        "sample-user",
        "sample-password",
        "sample-token",
        "sample-fragment",
        "example.test",
        "/private",
    ] {
        assert!(!message.contains(sensitive));
    }
}

#[test]
fn response_errors_keep_status_without_echoing_server_content() {
    assert_eq!(response_error(403), "E6006:403");
    assert_eq!(response_error(404), "E6005:404");
    assert_eq!(response_error(500), "E6005:500");
}

#[test]
fn validate_put_guards_before_connection() {
    // E6002：明文 http 未豁免（校验发生在任何网络动作之前——纯函数即证明）
    assert_eq!(
        validate_put("http://minio.local", false, 10),
        Err("E6002".to_string())
    );
    assert!(validate_put("http://minio.local", true, 10).is_ok());
    assert!(validate_put("https://s3.example.local", false, 10).is_ok());
    // E6003：超 20MB 上传前拒绝
    assert!(validate_put("https://s3.example.local", false, MAX_OBJECT_BYTES).is_ok());
    assert!(
        validate_put("https://s3.example.local", false, MAX_OBJECT_BYTES + 1)
            .unwrap_err()
            .starts_with("E6003:")
    );
    // 非法端点（无 scheme）
    assert!(validate_put("minio.local", false, 10).is_err());
}

#[test]
fn host_allowed_strict_equality() {
    assert!(
        host_allowed(
            "https://cdn.example.org/a/b.png",
            "https://cdn.example.org/"
        )
        .unwrap()
    );
    // 大小写归一
    assert!(host_allowed("https://CDN.Example.org/a.png", "https://cdn.example.org").unwrap());
    // 端口参与全等
    assert!(
        !host_allowed(
            "https://cdn.example.org:8443/a.png",
            "https://cdn.example.org"
        )
        .unwrap()
    );
    // 子域/他域一律拒绝（零请求边界）
    assert!(
        !host_allowed(
            "https://evil.com/cdn.example.org/a.png",
            "https://cdn.example.org"
        )
        .unwrap()
    );
    assert!(!host_allowed("https://x.cdn.example.org/a.png", "https://cdn.example.org").unwrap());
    // 公网基址是 https 时，同主机的明文 http 不能取图
    assert!(!host_allowed("http://cdn.example.org/a.png", "https://cdn.example.org").unwrap());
}

#[test]
fn sniff_and_cache_key() {
    assert_eq!(
        sniff_image_mime(&[0x89, b'P', b'N', b'G', 0, 0]),
        Some("image/png")
    );
    assert_eq!(
        sniff_image_mime(&[0xFF, 0xD8, 0xFF, 0xE0]),
        Some("image/jpeg")
    );
    assert_eq!(sniff_image_mime(b"GIF89a"), Some("image/gif"));
    assert_eq!(
        sniff_image_mime(b"RIFF\x00\x00\x00\x00WEBPVP8 "),
        Some("image/webp")
    );
    assert_eq!(
        sniff_image_mime(b"<svg xmlns=\"x\"></svg>"),
        Some("image/svg+xml")
    );
    assert_eq!(
        sniff_image_mime(b"<?xml version=\"1.0\"?><svg/>"),
        Some("image/svg+xml")
    );
    // AVIF：偏移 4..8 = "ftyp"、8..12 = 主 brand "avif"
    assert_eq!(
        sniff_image_mime(&[
            0x00, 0x00, 0x00, 0x20, b'f', b't', b'y', b'p', b'a', b'v', b'i', b'f', 0x00
        ]),
        Some("image/avif")
    );
    // S3 错误页 XML（根非 <svg>）不识别——不入缓存
    assert_eq!(
        sniff_image_mime(b"<?xml version=\"1.0\"?><Error><Code>AccessDenied</Code></Error>"),
        None
    );
    assert_eq!(sniff_image_mime(b"hello"), None);
    // 缓存键 = URL SHA-256 前 16 位；空串为 SHA-256 公知向量
    assert_eq!(cache_key(""), "e3b0c44298fc1c14");
    assert_eq!(cache_key("https://x/a.png").len(), 16);
    assert_ne!(cache_key("https://x/a.png"), cache_key("https://x/b.png"));
}

/// 最小 ftyp box：size + "ftyp" + 主 brand + minor version + 兼容 brand 列表
fn ftyp_box(major: &[u8; 4], compatible: &[&[u8; 4]]) -> Vec<u8> {
    let mut b = ((16 + 4 * compatible.len()) as u32).to_be_bytes().to_vec();
    b.extend_from_slice(b"ftyp");
    b.extend_from_slice(major);
    b.extend_from_slice(&0u32.to_be_bytes());
    for brand in compatible {
        b.extend_from_slice(*brand);
    }
    b
}

#[test]
fn avif_ftyp_major_and_compatible_brands_agree_between_sniff_and_upload() {
    // 主 brand `avis`（AVIF 序列/动画）：下载可缓存、上传按 AVIF 拒绝
    let avis = ftyp_box(b"avis", &[b"avif", b"avis"]);
    assert_eq!(sniff_image_mime(&avis), Some("image/avif"));
    // 静态图主 brand `mif1`：兼容 brand 含 avif 才算 AVIF
    let mif1 = ftyp_box(b"mif1", &[b"mif1", b"avif"]);
    assert_eq!(sniff_image_mime(&mif1), Some("image/avif"));
    // mif1 但兼容 brand 不含 avif/avis（HEIC 容器）不算——不入缓存
    let heic = ftyp_box(b"mif1", &[b"mif1", b"heic"]);
    assert_eq!(sniff_image_mime(&heic), None);
    // 兼容 brand 从 minor_version 之后（偏移 16）起：minor_version 的字节恰好是 avif 不算；
    // 声明 16 字节的 mif1 box 没有兼容 brand，也不是 AVIF
    let mut minor_only = 16u32.to_be_bytes().to_vec();
    minor_only.extend_from_slice(b"ftypmif1avif");
    assert_eq!(sniff_image_mime(&minor_only), None);
    let mut short = 12u32.to_be_bytes().to_vec();
    short.extend_from_slice(b"ftypmif1");
    short.extend_from_slice(b"avif");
    assert_eq!(sniff_image_mime(&short), None);
    // 上传与下载同一口径：avis / mif1+avif 都按 AVIF 拒绝，heic 按未知格式拒绝
    for avif in [&avis, &mif1] {
        assert_eq!(
            prepare_upload(avif, true).err().as_deref(),
            Some("E6007:avif-unsupported")
        );
    }
    assert_eq!(
        prepare_upload(&heic, true).err().as_deref(),
        Some("E6007:unsupported-image")
    );
}

#[test]
fn cache_lru_trim_oldest_first() {
    let dir = std::env::temp_dir().join("ZiEdit-s3-lru-test");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    // 三个合法键文件（各 10B）+ 一个 tmp 写入中文件（不应参与统计/删除）
    for (i, name) in ["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb", "cccccccccccccccc"]
        .iter()
        .enumerate()
    {
        let p = dir.join(name);
        std::fs::write(&p, vec![0u8; 10]).unwrap();
        // i 越大越新（aaaa 最旧）
        let t = std::time::SystemTime::now() + std::time::Duration::from_secs(i as u64 * 100);
        let f = std::fs::File::options().append(true).open(&p).unwrap();
        f.set_modified(t).unwrap();
    }
    std::fs::write(dir.join("dddddddddddddddd.tmp"), vec![0u8; 10]).unwrap();
    // 上限 25B < 30B：最旧的 aaaa 被逐出；tmp 不动
    trim_cache_lru(&dir, 25);
    assert!(!dir.join("aaaaaaaaaaaaaaaa").exists(), "oldest evicted");
    assert!(dir.join("bbbbbbbbbbbbbbbb").exists());
    assert!(dir.join("dddddddddddddddd.tmp").exists(), "tmp untouched");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn base64_roundtrip_with_misc() {
    // 上传路径 base64 解码与 misc 侧编码互逆（含空/填充边界）
    for case in [
        "" as &str,
        "f",
        "fo",
        "foo",
        "foob",
        "fooba",
        "foobar",
        "\u{4e2d}\u{6587}",
    ] {
        let enc = super::super::misc::base64_encode(case.as_bytes());
        let dec = super::super::misc::base64_decode(&enc).unwrap();
        assert_eq!(dec, case.as_bytes());
    }
    assert!(super::super::misc::base64_decode("!!!").is_err());
}

// ── 纵深安全用例 ──

fn addr(ip: &str, port: u16) -> SocketAddr {
    SocketAddr::new(ip.parse::<IpAddr>().unwrap(), port)
}

#[test]
fn cloud_metadata_ips_are_rejected() {
    for ip in [
        "169.254.169.254",
        "::ffff:169.254.169.254",
        "100.100.100.200",
        "::ffff:100.100.100.200",
        "0.0.0.0",
        "::",
        "fe80::1",
        "fd00:ec2::254",
    ] {
        let error = validate_resolved_ips("metadata-host", &[addr(ip, 443)])
            .expect_err("metadata ip must be rejected");
        assert!(error.starts_with("E6009:"), "{ip}: {error}");
    }
    let error = validate_resolved_ips("metadata.google.internal", &[addr("203.0.113.10", 443)])
        .unwrap_err();
    assert!(error.starts_with("E6009:"));
}

#[test]
fn private_and_loopback_ips_follow_allow_local_network_policy() {
    let local_ips = [
        "10.0.0.5",
        "172.16.4.2",
        "192.168.1.10",
        "100.64.0.1",
        "127.0.0.1",
        "::1",
        "fc00::1",
        "fd12:3456::1",
        "::ffff:192.168.1.10",
        // 6to4 (2002::/16) 内嵌 127.0.0.1 与 192.168.1.1
        "2002:7f00:0001::",
        "2002:c0a8:0101::",
        // 本地 NAT64 (64:ff9b:1::/48) 内嵌 192.168.1.1
        "64:ff9b:1::c0a8:0101",
        // Teredo (2001:0000::/32) 客户端 IPv4 为 segments[6..=7] ^ 0xffff → 127.0.0.1 (0x7f00 ^ 0xffff = 0x80ff, 0x0001 ^ 0xffff = 0xfffe)
        "2001:0000:4136:e378:8000:63bf:80ff:fffe",
    ];
    for ip in local_ips {
        // 默认策略 allow_local_network == false：一律拒绝并返回 S3_FORBIDDEN_PRIVATE_IP
        let parsed: IpAddr = ip.parse().unwrap();
        assert!(
            forbidden_ip_with_policy(parsed, false),
            "{ip} must be blocked by default"
        );
        let err = validate_resolved_ips_with_policy("minio.local", &[addr(ip, 9000)], false)
            .expect_err("private/loopback must be rejected when allow_local_network is false");
        assert!(
            err.starts_with("S3_FORBIDDEN_PRIVATE_IP:"),
            "{ip}: unexpected error {err}"
        );

        // 显式放行 allow_local_network == true：局域网/回环放行
        assert!(
            !forbidden_ip_with_policy(parsed, true),
            "{ip} should be allowed when allow_local_network is true"
        );
        validate_resolved_ips_with_policy("minio.local", &[addr(ip, 9000)], true)
            .unwrap_or_else(|error| panic!("{ip} should be allowed: {error}"));
    }

    // 即使 allow_local_network == true，云元数据与保留段（含 6to4 / 本地 NAT64 / Teredo 伪装）依然永久拦截 E6009
    let always_blocked = [
        "169.254.169.254",
        "100.100.100.200",
        "fd00:ec2::254",
        "2002:a9fe:a9fe::",
        "64:ff9b:1::a9fe:a9fe",
        // Teredo 内嵌 169.254.169.254 (0xa9fe ^ 0xffff = 0x5601)
        "2001:0000:4136:e378:8000:63bf:5601:5601",
        // Teredo 内嵌 192.0.2.45 文档段 (0xc000 ^ 0xffff = 0x3fff, 0x022d ^ 0xffff = 0xfdd2)
        "2001:0000:4136:e378:8000:63bf:3fff:fdd2",
    ];
    for ip in always_blocked {
        let parsed: IpAddr = ip.parse().unwrap();
        assert!(
            forbidden_ip_with_policy(parsed, true),
            "{ip} must stay blocked"
        );
        let err = validate_resolved_ips_with_policy("minio.local", &[addr(ip, 9000)], true)
            .expect_err("metadata/reserved must stay blocked even with allow_local_network=true");
        assert!(err.starts_with("E6009:"), "{ip}: unexpected error {err}");
    }

    // 公网地址在两种策略下均放行
    for ip in ["93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"] {
        let parsed: IpAddr = ip.parse().unwrap();
        assert!(!forbidden_ip_with_policy(parsed, false), "{ip}");
        assert!(!forbidden_ip_with_policy(parsed, true), "{ip}");
    }
}

fn test_config(endpoint: &str) -> ImageHostConfig {
    ImageHostConfig {
        enabled: true,
        endpoint: endpoint.to_string(),
        region: "us-east-1".to_string(),
        bucket: "ZiEdit-bucket".to_string(),
        style: "path".to_string(),
        allow_insecure: false,
        allow_local_network: false,
        public_base_url: "https://cdn.example.local".to_string(),
        strip_metadata: true,
        key_prefix: "img".to_string(),
    }
}

#[test]
fn endpoint_change_unbinds_saved_credentials() {
    let original = test_config("https://s3.example.local");
    let record = VaultRecord {
        version: 1,
        access_key_id: SecretString::new("AKIDEXAMPLE0001"),
        secret_access_key: SecretString::new("secret"),
        target_fingerprint: original.fingerprint(),
        saved_at_unix: 0,
    };
    verify_target(&original, &record).unwrap();
    let changed = test_config("https://evil.example.local");
    assert_eq!(
        verify_target(&changed, &record).unwrap_err(),
        "E6008:credential-target-mismatch"
    );
}

#[test]
fn settings_defaults_enable_metadata_stripping() {
    let dir = std::env::temp_dir().join(format!(
        "ziedit-s3-settings-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("settings.json");
    std::fs::write(
        &path,
        br#"{"imageHostEnabled":true,"s3Endpoint":"http://127.0.0.1:9000","s3Bucket":"pics"}"#,
    )
    .unwrap();
    let config = ImageHostConfig::load(&path).unwrap();
    assert!(config.enabled);
    assert!(
        config.strip_metadata,
        "absent s3StripMetadata defaults to true"
    );
    assert_eq!(config.region, "us-east-1");
    assert_eq!(config.style, "path");
    assert!(!config.allow_insecure);
    assert!(
        !config.allow_local_network,
        "absent s3AllowLocalNetwork defaults to false"
    );
    std::fs::write(
        &path,
        br#"{"imageHostEnabled":true,"s3Endpoint":"https://s3.example.local","s3Bucket":"b","s3StripMetadata":false,"s3AllowLocalNetwork":true}"#,
    )
    .unwrap();
    let updated = ImageHostConfig::load(&path).unwrap();
    assert!(!updated.strip_metadata);
    assert!(updated.allow_local_network);
    let _ = std::fs::remove_dir_all(&dir);
}

/// S3PutResult 的 key 字段序列化为 camelCase（与前端 S3PutResult.key 同名）
#[test]
fn s3_put_result_serializes_optional_key() {
    let json = serde_json::to_value(S3PutResult {
        status: 200,
        etag: Some("abc".into()),
        key: Some("img/a.png".into()),
    })
    .unwrap();
    assert_eq!(json["key"], "img/a.png");
    let json = serde_json::to_value(S3PutResult {
        status: 200,
        etag: None,
        key: None,
    })
    .unwrap();
    assert!(json.get("key").is_some_and(|v| v.is_null()));
}

#[test]
fn ipc_structs_use_camel_case_fields() {
    let request: S3PutRequest = serde_json::from_value(serde_json::json!({
        "key": "img/2026-12-02/a.png",
        "contentBase64": "Zm9v",
        "contentType": "image/png"
    }))
    .unwrap();
    assert_eq!(request.key, "img/2026-12-02/a.png");
    assert_eq!(request.content_base64, "Zm9v");
    let result = S3TestResult {
        ok: false,
        status: 403,
        latency_ms: 12,
        code: Some("E6006".to_string()),
    };
    let json = serde_json::to_value(result).unwrap();
    assert_eq!(json["latencyMs"], 12);
    assert_eq!(json["code"], "E6006");
    assert_eq!(json["ok"], false);
    assert_eq!(json["status"], 403);
}

#[test]
fn disguised_html_is_rejected_by_magic_bytes() {
    let error = prepare_upload(b"<html><body>not an image</body></html>", true)
        .err()
        .expect("html is not an image");
    assert!(error.starts_with("E6007:"), "{error}");
    let avif = [
        0x00, 0x00, 0x00, 0x20, b'f', b't', b'y', b'p', b'a', b'v', b'i', b'f', 0x00,
    ];
    assert_eq!(
        prepare_upload(&avif, true).err().expect("avif rejected"),
        "E6007:avif-unsupported"
    );
}

/// 测试连接的 3 秒硬超时是两段共用的一份预算：解析耗时从建连 / 请求的超时里扣除
#[test]
fn test_connection_budget_is_shared_by_dns_and_request() {
    assert_eq!(
        TEST_CONNECT_TIMEOUT,
        Duration::from_secs(3),
        "产品约定：测试连接 3 秒内返回"
    );
    assert_eq!(test_budget(Duration::ZERO).unwrap(), Duration::from_secs(3));
    assert_eq!(
        test_budget(Duration::from_millis(2500)).unwrap(),
        Duration::from_millis(500)
    );
    assert_eq!(
        test_budget(TEST_CONNECT_TIMEOUT).unwrap_err(),
        "E6004:timeout"
    );
    assert_eq!(
        test_budget(Duration::from_secs(9)).unwrap_err(),
        "E6004:timeout"
    );
}

#[test]
fn object_key_is_normalized_and_stays_inside_configured_prefix() {
    assert_eq!(
        validate_object_key("img/2026/ab.png", "img/"),
        Ok("img/2026/ab.png".into())
    );
    assert_eq!(
        validate_object_key("/img/2026/ab.png", "/img/"),
        Ok("img/2026/ab.png".into()),
        "键与前缀的首尾斜杠统一剥离后再比对"
    );
    assert_eq!(
        validate_object_key("notes/ab.png", "img"),
        Err("E6001:key-prefix".into())
    );
    assert_eq!(
        validate_object_key("img/../secret.png", "img"),
        Err("E6001:key".into())
    );
    assert_eq!(
        validate_object_key("img//ab.png", "img"),
        Err("E6001:key".into())
    );
    assert_eq!(
        validate_object_key("///", "img"),
        Err("E6001:key".into()),
        "剥离首尾斜杠后为空仍拒绝"
    );
    assert_eq!(
        validate_object_key("index.html", ""),
        Ok("index.html".into()),
        "未配置前缀：只约束形态"
    );
}

/// 阿里云 OSS 兼容端点下 `oss-` 前缀区域在出网前拦截，提示去除前缀；其余端点不受限
#[test]
fn oss_endpoints_reject_oss_prefixed_region() {
    let err =
        reject_oss_region_prefix("https://s3.oss-cn-hangzhou.aliyuncs.com", "oss-cn-hangzhou")
            .unwrap_err();
    assert!(err.starts_with("E6001:region:"), "{err}");
    assert!(
        err.contains("cn-hangzhou"),
        "提示须包含去除前缀的指引：{err}"
    );
    assert!(err.contains("oss-"), "{err}");
    // region 形态合法（无前缀）即放行
    reject_oss_region_prefix("https://s3.oss-cn-hangzhou.aliyuncs.com", "cn-hangzhou").unwrap();
    // 非 aliyuncs 端点（自建 MinIO 等）不做该约束
    reject_oss_region_prefix("http://192.168.1.10:9000", "oss-cn-hangzhou").unwrap();
    // 端点非法按端点错误报（不掩盖成 region 错误）
    assert!(
        reject_oss_region_prefix("https://bad/bucket", "oss-x")
            .unwrap_err()
            .starts_with("E6001:endpoint:")
    );
}

/// 公网基址空 / 非法 http(s) 一律 E6001:public-base-url（上传出网前拦截）
#[test]
fn public_base_url_must_be_valid_http_url() {
    let mut config = test_config("https://s3.example.local");
    config.public_base_url = "".into();
    assert_eq!(
        config.require_public_base_url(),
        Err("E6001:public-base-url".into())
    );
    config.public_base_url = "cdn.example.local".into();
    assert_eq!(
        config.require_public_base_url(),
        Err("E6001:public-base-url".into())
    );
    config.public_base_url = "ftp://cdn.example.local".into();
    assert_eq!(
        config.require_public_base_url(),
        Err("E6001:public-base-url".into())
    );
    config.public_base_url = "https://cdn.example.local/base/".into();
    config.require_public_base_url().unwrap();
}

/// 旋转 WebP 摆正后转码输出 PNG：落盘键后缀同步修正为 `.png`，其余 MIME/键组合原样保留
#[test]
fn rotated_webp_key_suffix_syncs_to_png() {
    assert_eq!(
        effective_object_key("img/2026-12-13/shot.webp", "image/png"),
        "img/2026-12-13/shot.png"
    );
    assert_eq!(
        effective_object_key("img/2026-12-13/SHOT.WEBP", "image/png"),
        "img/2026-12-13/SHOT.png",
        "扩展名比对不区分大小写，替换保留原干"
    );
    // 非 PNG 输出（正常 WebP 过滤）或非 webp 键：原样保留
    assert_eq!(
        effective_object_key("img/a.webp", "image/webp"),
        "img/a.webp"
    );
    assert_eq!(effective_object_key("img/a.png", "image/png"), "img/a.png");
}

/// 对象键含多字节字符：末 5 字节落在字符中间时不得 panic，键原样保留；`.webp` 后缀前是中文时照常改名
#[test]
fn object_key_with_multibyte_chars_never_panics() {
    for key in [
        "img/截图.png",
        "截图.png",
        "图.png",
        "报告集.jpeg",
        "截图",
        "图",
    ] {
        assert_eq!(effective_object_key(key, "image/png"), key, "{key}");
    }
    assert_eq!(
        effective_object_key("img/截图.webp", "image/png"),
        "img/截图.png"
    );
    assert_eq!(effective_object_key("截图.WEBP", "image/png"), "截图.png");
}

#[test]
fn forbidden_ip_blocks_nat64_compat_v6_and_multicast() {
    assert!(forbidden_ip("64:ff9b::169.254.169.254".parse().unwrap()));
    assert!(forbidden_ip("::169.254.169.254".parse().unwrap()));
    assert!(forbidden_ip("224.0.0.1".parse().unwrap()));
    assert!(forbidden_ip("240.0.0.1".parse().unwrap()));
    assert!(forbidden_ip("ff02::1".parse().unwrap()));
    // 默认策略（allow_local_network = false）同样拒绝回环与私网，显式开启时放行
    assert!(forbidden_ip("::1".parse().unwrap()));
    assert!(forbidden_ip("127.0.0.1".parse().unwrap()));
    assert!(forbidden_ip("192.168.1.10".parse().unwrap()));
    assert!(!forbidden_ip_with_policy("::1".parse().unwrap(), true));
    assert!(!forbidden_ip_with_policy(
        "127.0.0.1".parse().unwrap(),
        true
    ));
    assert!(!forbidden_ip_with_policy(
        "192.168.1.10".parse().unwrap(),
        true
    ));
}
