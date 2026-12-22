//! TOTP (RFC 4226 / RFC 6238) 与 `otpauth://` 解析单测。

use tk_core::totp::{
    decode_secret_b32, encode_secret_b32, generate_hotp, generate_totp_at, parse_otpauth_uri,
    time_step, TotpAlgorithm, TotpConfig, TotpError, DEFAULT_DIGITS, DEFAULT_PERIOD_SECS,
    MAX_OTPAUTH_URI_LEN, MAX_SECRET_BYTES, MIN_SECRET_BYTES,
};
use zeroize::Zeroizing;

fn config_with(secret: &[u8], algorithm: TotpAlgorithm, digits: u8, period: u32) -> TotpConfig {
    TotpConfig {
        secret: Zeroizing::new(secret.to_vec()),
        issuer: None,
        account: None,
        algorithm,
        digits,
        period,
    }
}

/// RFC 4226 Appendix D 官方 HOTP 测试向量（密钥 ASCII "12345678901234567890"，6 位 SHA-1）。
#[test]
fn rfc4226_appendix_d_hotp_vectors() {
    let secret = b"12345678901234567890";
    let expected = [
        "755224", "287082", "359152", "969429", "338314", "254676", "287922", "162583", "399871",
        "520489",
    ];
    let cfg = config_with(secret, TotpAlgorithm::Sha1, 6, 30);
    for (counter, want) in expected.iter().enumerate() {
        let got = generate_hotp(&cfg, counter as u64).expect("hotp generation");
        assert_eq!(got.as_str(), *want, "counter={counter}");
    }
}

/// RFC 6238 Appendix B 官方全部 18 组 TOTP 测试向量（SHA-1 / SHA-256 / SHA-512，8 位，period=30）。
#[test]
fn rfc6238_appendix_b_totp_vectors() {
    // 密钥均为 ASCII 字符串重复至 20 / 32 / 64 字节。
    let sha1_secret = b"12345678901234567890";
    let sha256_secret = b"12345678901234567890123456789012";
    let sha512_secret =
        b"1234567890123456789012345678901234567890123456789012345678901234";

    let vectors: &[(u64, &str, &str, &str)] = &[
        (59, "94287082", "46119246", "90693936"),
        (1_111_111_109, "07081804", "68084774", "25091201"),
        (1_111_111_111, "14050471", "67062674", "99943326"),
        (1_234_567_890, "89005924", "91819424", "93441116"),
        (2_000_000_000, "69279037", "90698825", "38618901"),
        (20_000_000_000, "65353130", "77737706", "47863826"),
    ];

    let sha1_cfg = config_with(sha1_secret, TotpAlgorithm::Sha1, 8, 30);
    let sha256_cfg = config_with(sha256_secret, TotpAlgorithm::Sha256, 8, 30);
    let sha512_cfg = config_with(sha512_secret, TotpAlgorithm::Sha512, 8, 30);

    for &(ts, want_sha1, want_sha256, want_sha512) in vectors {
        let got1 = generate_totp_at(&sha1_cfg, ts).expect("sha1 totp");
        assert_eq!(got1.code.as_str(), want_sha1, "sha1 ts={ts}");
        assert_eq!(got1.time_step, ts / 30);
        assert_eq!(got1.period, 30);
        assert_eq!(got1.remaining_seconds, 30 - (ts % 30) as u32);
        assert!((1..=30).contains(&got1.remaining_seconds));

        let got2 = generate_totp_at(&sha256_cfg, ts).expect("sha256 totp");
        assert_eq!(got2.code.as_str(), want_sha256, "sha256 ts={ts}");

        let got5 = generate_totp_at(&sha512_cfg, ts).expect("sha512 totp");
        assert_eq!(got5.code.as_str(), want_sha512, "sha512 ts={ts}");
    }
}

#[test]
fn time_step_and_remaining_seconds_boundaries() {
    assert_eq!(time_step(0, 30), 0);
    assert_eq!(time_step(29, 30), 0);
    assert_eq!(time_step(30, 30), 1);
    // 传入 0 周期时安全返回 0，不触发除零 panic。
    assert_eq!(time_step(100, 0), 0);

    let cfg = config_with(b"12345678901234567890", TotpAlgorithm::Sha1, 6, 30);
    let at_start = generate_totp_at(&cfg, 30).expect("at start");
    assert_eq!(at_start.time_step, 1);
    assert_eq!(at_start.remaining_seconds, 30);

    let at_end = generate_totp_at(&cfg, 59).expect("at end");
    assert_eq!(at_end.time_step, 1);
    assert_eq!(at_end.remaining_seconds, 1);
    assert_eq!(at_start.code.as_str(), at_end.code.as_str());
}

/// Base32 严格规则（I1）：
/// - 剥离 ASCII 空白与 `-`；
/// - 接受小写；
/// - 拒绝任何内部 `=`、非法末尾 `=` 数量、非 8 倍数填充、长度不匹配（严防 panic）、非零未用尾比特；
/// - 拒绝 `< 10B` 与 `> 128B`；
/// - `encode_secret_b32` 规范输出无填充大写 RFC 4648 Base32。
#[test]
fn base32_decode_and_encode_matrix() {
    // 10 字节（16 个 Base32 字符，无填充）。
    let decoded = decode_secret_b32("jbsw-y3dp ehpk 3pxp").expect("lowercase with ws & dash");
    assert_eq!(decoded.as_slice(), b"Hello!\xde\xad\xbe\xef");
    assert_eq!(encode_secret_b32(&decoded).as_str(), "JBSWY3DPEHPK3PXP");

    // 合法末尾填充：11 字节 -> 18 chars + 6 '=' = 24 chars。
    let eleven = b"12345678901";
    let b32_11 = format!("{}======", encode_secret_b32(eleven).as_str());
    assert_eq!(b32_11.len() % 8, 0);
    assert_eq!(decode_secret_b32(&b32_11).expect("6 pad valid").as_slice(), eleven);

    // 合法末尾填充：12 字节 -> 20 chars + 4 '=' = 24 chars。
    let twelve = b"123456789012";
    let b32_12 = format!("{}====", encode_secret_b32(twelve).as_str());
    assert_eq!(decode_secret_b32(&b32_12).expect("4 pad valid").as_slice(), twelve);

    // 合法末尾填充：13 字节 -> 21 chars + 3 '=' = 24 chars。
    let thirteen = b"1234567890123";
    let b32_13 = format!("{}===", encode_secret_b32(thirteen).as_str());
    assert_eq!(decode_secret_b32(&b32_13).expect("3 pad valid").as_slice(), thirteen);

    // 合法末尾填充：14 字节 -> 23 chars + 1 '=' = 24 chars。
    let fourteen = b"12345678901234";
    let b32_14 = format!("{}=", encode_secret_b32(fourteen).as_str());
    assert_eq!(decode_secret_b32(&b32_14).expect("1 pad valid").as_slice(), fourteen);

    // 空输入（或仅空白/连字符）。
    assert_eq!(decode_secret_b32(""), Err(TotpError::EmptySecret));
    assert_eq!(decode_secret_b32("  - \t "), Err(TotpError::EmptySecret));

    // 内部 `=`。
    assert_eq!(
        decode_secret_b32("JBSW=3DPEHPK3PXP"),
        Err(TotpError::InvalidBase32)
    );
    // 非法末尾填充数量（2、5、7、8）。
    assert_eq!(
        decode_secret_b32("JBSWY3DPEHPK3P=="),
        Err(TotpError::InvalidBase32)
    );
    assert_eq!(
        decode_secret_b32("JBSWY3DPEHP====="),
        Err(TotpError::InvalidBase32)
    );
    assert_eq!(
        decode_secret_b32("JBSWY3DPE======="),
        Err(TotpError::InvalidBase32)
    );
    assert_eq!(
        decode_secret_b32("================"),
        Err(TotpError::InvalidBase32)
    );
    // 有填充但总长非 8 的倍数。
    assert_eq!(
        decode_secret_b32("JBSWY3DPEHPK3PX="),
        Err(TotpError::InvalidBase32)
    );
    // 非法长度（mod 8 in {1, 3, 6}）— decode_len 必须先返回 Err 而不是 panic！
    for bad_len in [
        "J",
        "JBS",
        "JBSWY3",
        "JBSWY3DPEHPK3PXPK", // 17 chars (mod 8 == 1)
        "JBSWY3DPEHPK3PXPJBS", // 19 chars (mod 8 == 3)
        "JBSWY3DPEHPK3PXPJBSWY3", // 22 chars (mod 8 == 6)
    ] {
        assert_eq!(
            decode_secret_b32(bad_len),
            Err(TotpError::InvalidBase32),
            "bad_len={bad_len}"
        );
    }
    // 非法字符。
    assert_eq!(
        decode_secret_b32("JBSWY3DPEHPK3PX0"), // '0' not in RFC 4648 Base32
        Err(TotpError::InvalidBase32)
    );
    assert_eq!(
        decode_secret_b32("JBSWY3DPEHPK3PX8"), // '8' not in RFC 4648 Base32
        Err(TotpError::InvalidBase32)
    );
    assert_eq!(
        decode_secret_b32("JBSWY3DPEHPK3PX+"),
        Err(TotpError::InvalidBase32)
    );
    // 非零未用尾比特（11 字节有效末尾无填充需 18 chars，第 18 字符低 2 位必须为 0）。
    let bad_trailing = format!("{}D", &encode_secret_b32(eleven).as_str()[..17]); // 'D' = 3 (0b00011)
    assert_eq!(
        decode_secret_b32(&bad_trailing),
        Err(TotpError::InvalidBase32)
    );

    // 长度边界：<10B 拒绝，10..=15B 接受（weak），16B..=128B 接受（strong），>128B 拒绝。
    let nine_b32 = encode_secret_b32(&[0xAA; MIN_SECRET_BYTES - 1]);
    assert_eq!(decode_secret_b32(&nine_b32), Err(TotpError::SecretTooShort));

    let ten_b32 = encode_secret_b32(&[0xAA; MIN_SECRET_BYTES]);
    assert_eq!(decode_secret_b32(&ten_b32).expect("10B ok").len(), MIN_SECRET_BYTES);

    let max_b32 = encode_secret_b32(&[0x55; MAX_SECRET_BYTES]);
    assert_eq!(decode_secret_b32(&max_b32).expect("128B ok").len(), MAX_SECRET_BYTES);

    let over_b32 = encode_secret_b32(&[0x55; MAX_SECRET_BYTES + 1]);
    assert_eq!(decode_secret_b32(&over_b32), Err(TotpError::SecretTooLong));

    // 超大输入在分配解码输出缓冲前即被拒绝为 SecretTooLong。
    let huge_b32 = "A".repeat(4096);
    assert_eq!(decode_secret_b32(&huge_b32), Err(TotpError::SecretTooLong));
}

#[test]
fn config_validate_and_weak_secret_warning() {
    let weak = config_with(&[1u8; 10], TotpAlgorithm::Sha1, DEFAULT_DIGITS, DEFAULT_PERIOD_SECS);
    assert_eq!(weak.validate(), Ok(true));

    let weak_15 = config_with(&[1u8; 15], TotpAlgorithm::Sha1, 6, 30);
    assert_eq!(weak_15.validate(), Ok(true));

    let strong = config_with(&[1u8; 16], TotpAlgorithm::Sha1, 6, 30);
    assert_eq!(strong.validate(), Ok(false));

    let too_short = config_with(&[1u8; 9], TotpAlgorithm::Sha1, 6, 30);
    assert_eq!(too_short.validate(), Err(TotpError::SecretTooShort));

    let empty = config_with(&[], TotpAlgorithm::Sha1, 6, 30);
    assert_eq!(empty.validate(), Err(TotpError::EmptySecret));

    let too_long = config_with(&[1u8; 129], TotpAlgorithm::Sha1, 6, 30);
    assert_eq!(too_long.validate(), Err(TotpError::SecretTooLong));

    let bad_digits = config_with(&[1u8; 20], TotpAlgorithm::Sha1, 7, 30);
    assert_eq!(bad_digits.validate(), Err(TotpError::InvalidDigits));

    let bad_period_lo = config_with(&[1u8; 20], TotpAlgorithm::Sha1, 6, 14);
    assert_eq!(bad_period_lo.validate(), Err(TotpError::InvalidPeriod));

    let bad_period_hi = config_with(&[1u8; 20], TotpAlgorithm::Sha1, 6, 121);
    assert_eq!(bad_period_hi.validate(), Err(TotpError::InvalidPeriod));

    let mut bad_meta = strong.clone();
    bad_meta.issuer = Some(String::from("bad\u{202E}issuer"));
    assert_eq!(bad_meta.validate(), Err(TotpError::InvalidMetadata));

    let mut too_long_meta = strong.clone();
    too_long_meta.account = Some("a".repeat(129));
    assert_eq!(too_long_meta.validate(), Err(TotpError::InvalidMetadata));

    let mut blank_meta = strong.clone();
    blank_meta.issuer = Some(String::from("   "));
    assert_eq!(blank_meta.validate(), Err(TotpError::InvalidMetadata));
}

#[test]
fn parse_otpauth_uri_valid_and_encoding_rules() {
    // 基础解析 + query issuer 覆盖 label 前缀 + label 内 `+` 保持字面量 + 首个 `:` 拆分。
    let uri = "otpauth://totp/OldIssuer:alice+ops:prod@example.com?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=New+Issuer&algorithm=SHA-256&digits=8&period=60&image=https%3A%2F%2Fexample.com%2Flogo.png";
    let parsed = parse_otpauth_uri(uri).expect("valid otpauth uri");
    assert!(!parsed.weak_secret_warning);
    assert_eq!(parsed.config.issuer.as_deref(), Some("New Issuer"));
    assert_eq!(
        parsed.config.account.as_deref(),
        Some("alice+ops:prod@example.com")
    );
    assert_eq!(parsed.config.algorithm, TotpAlgorithm::Sha256);
    assert_eq!(parsed.config.digits, 8);
    assert_eq!(parsed.config.period, 60);
    assert_eq!(parsed.config.secret.as_slice(), b"12345678901234567890");

    // 无 query issuer 时回退 label 前缀；SHA-1 / SHA-512 大小写不敏感。
    let uri2 = "OTPAUTH://TOTP/Acme%3Abob%2B1%40acme.io?secret=jbswy3dpehpk3pxp&algorithm=sha-512";
    let parsed2 = parse_otpauth_uri(uri2).expect("valid weak sha-512 uri");
    assert!(parsed2.weak_secret_warning, "10B secret should warn");
    assert_eq!(parsed2.config.issuer.as_deref(), Some("Acme"));
    assert_eq!(parsed2.config.account.as_deref(), Some("bob+1@acme.io"));
    assert_eq!(parsed2.config.algorithm, TotpAlgorithm::Sha512);
    assert_eq!(parsed2.config.digits, 6);
    assert_eq!(parsed2.config.period, 30);

    // SHA1 / SHA-1 / SHA256 / SHA512 全支持。
    for (alg, want) in [
        ("SHA1", TotpAlgorithm::Sha1),
        ("sha-1", TotpAlgorithm::Sha1),
        ("SHA256", TotpAlgorithm::Sha256),
        ("sha-256", TotpAlgorithm::Sha256),
        ("SHA512", TotpAlgorithm::Sha512),
        ("sha-512", TotpAlgorithm::Sha512),
    ] {
        let u = format!("otpauth://totp/ops?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&algorithm={alg}");
        let p = parse_otpauth_uri(&u).expect("valid algorithm alias");
        assert_eq!(p.config.algorithm, want, "alg={alg}");
    }
}

#[test]
fn parse_otpauth_uri_rejections_and_zero_echo() {
    let secret = "JBSWY3DPEHPK3PXP";
    let cases: &[(&str, TotpError)] = &[
        // hotp 明确拒绝。
        (
            "otpauth://hotp/Test:user?secret=JBSWY3DPEHPK3PXP&counter=1",
            TotpError::HotpNotSupported,
        ),
        // 错误 scheme / host / fragment。
        (
            "https://totp/Test:user?secret=JBSWY3DPEHPK3PXP",
            TotpError::InvalidUri,
        ),
        (
            "otpauth://other/Test:user?secret=JBSWY3DPEHPK3PXP",
            TotpError::InvalidUri,
        ),
        (
            "otpauth://totp/Test:user?secret=JBSWY3DPEHPK3PXP#frag",
            TotpError::InvalidUri,
        ),
        // 缺少 secret。
        ("otpauth://totp/Test:user?issuer=Test", TotpError::EmptySecret),
        // 非法 / 截断 percent-encoding。
        (
            "otpauth://totp/Test%ZZ:user?secret=JBSWY3DPEHPK3PXP",
            TotpError::InvalidUri,
        ),
        (
            "otpauth://totp/Test%2:user?secret=JBSWY3DPEHPK3PXP",
            TotpError::InvalidUri,
        ),
        (
            "otpauth://totp/Test:user?secret=JBSWY3DPEHPK3PXP&issuer=%ZZ",
            TotpError::InvalidUri,
        ),
        (
            "otpauth://totp/Test:user?secret=JBSWY3DPEHPK3PXP&issuer=abc%2",
            TotpError::InvalidUri,
        ),
        // 解码产出 NUL / 控制 / Bidi / 零宽字符。
        (
            "otpauth://totp/Test%00:user?secret=JBSWY3DPEHPK3PXP",
            TotpError::InvalidUri,
        ),
        (
            "otpauth://totp/Test:user?secret=JBSWY3DPEHPK3PXP&issuer=foo%E2%80%AEbar",
            TotpError::InvalidUri,
        ),
        (
            "otpauth://totp/Test:user?secret=JBSWY3DPEHPK3PXP&image=https://x/%E2%80%8B",
            TotpError::InvalidUri,
        ),
        // 重复已知参数。
        (
            "otpauth://totp/Test:user?secret=JBSWY3DPEHPK3PXP&secret=JBSWY3DPEHPK3PXP",
            TotpError::InvalidUri,
        ),
        (
            "otpauth://totp/Test:user?secret=JBSWY3DPEHPK3PXP&issuer=A&issuer=B",
            TotpError::InvalidUri,
        ),
        (
            "otpauth://totp/Test:user?secret=JBSWY3DPEHPK3PXP&algorithm=SHA1&algorithm=SHA256",
            TotpError::InvalidUri,
        ),
        (
            "otpauth://totp/Test:user?secret=JBSWY3DPEHPK3PXP&digits=6&digits=8",
            TotpError::InvalidUri,
        ),
        (
            "otpauth://totp/Test:user?secret=JBSWY3DPEHPK3PXP&period=30&period=60",
            TotpError::InvalidUri,
        ),
        // 无效算法。
        (
            "otpauth://totp/Test:user?secret=JBSWY3DPEHPK3PXP&algorithm=MD5",
            TotpError::UnsupportedAlgorithm,
        ),
        // 严格 ASCII 数字（拒绝 `+` / `-` / 空白）。
        (
            "otpauth://totp/Test:user?secret=JBSWY3DPEHPK3PXP&digits=+6",
            TotpError::InvalidDigits,
        ),
        (
            "otpauth://totp/Test:user?secret=JBSWY3DPEHPK3PXP&digits=-6",
            TotpError::InvalidDigits,
        ),
        (
            "otpauth://totp/Test:user?secret=JBSWY3DPEHPK3PXP&digits=7",
            TotpError::InvalidDigits,
        ),
        (
            "otpauth://totp/Test:user?secret=JBSWY3DPEHPK3PXP&period=+30",
            TotpError::InvalidPeriod,
        ),
        (
            "otpauth://totp/Test:user?secret=JBSWY3DPEHPK3PXP&period=-30",
            TotpError::InvalidPeriod,
        ),
        (
            "otpauth://totp/Test:user?secret=JBSWY3DPEHPK3PXP&period=14",
            TotpError::InvalidPeriod,
        ),
        (
            "otpauth://totp/Test:user?secret=JBSWY3DPEHPK3PXP&period=121",
            TotpError::InvalidPeriod,
        ),
        // secret 内含字面量 `+` 拒绝为 InvalidBase32。
        (
            "otpauth://totp/Test:user?secret=JBSW+Y3DPEHPK3PXP",
            TotpError::InvalidBase32,
        ),
        // 裸 query 键无 `=`。
        (
            "otpauth://totp/Test:user?secret=JBSWY3DPEHPK3PXP&bare",
            TotpError::InvalidUri,
        ),
        // 无效 UTF-8 percent 序列。
        (
            "otpauth://totp/Test:user?secret=%FF%FE",
            TotpError::InvalidUri,
        ),
    ];

    for (uri, want) in cases {
        let err = parse_otpauth_uri(uri).expect_err(&format!("expected err for {uri}"));
        assert_eq!(&err, want, "uri={uri}");
        let msg = err.to_string();
        assert!(!msg.contains(secret), "error echoed secret: {msg}");
        assert!(!msg.contains("otpauth://"), "error echoed uri: {msg}");
    }

    // 超长 URI（> 2048 字节）。
    let pad = "a".repeat(MAX_OTPAUTH_URI_LEN);
    let long_uri = format!("otpauth://totp/{pad}?secret={secret}");
    assert!(long_uri.len() > MAX_OTPAUTH_URI_LEN);
    assert_eq!(parse_otpauth_uri(&long_uri), Err(TotpError::InvalidUri));
}

#[test]
fn debug_outputs_redact_secret_and_code() {
    let parsed = parse_otpauth_uri(
        "otpauth://totp/Prod:ops?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=Prod",
    )
    .expect("valid uri");
    let code = generate_totp_at(&parsed.config, 1_234_567_890).expect("totp");

    let cfg_dbg = format!("{:?}", parsed.config);
    assert!(cfg_dbg.contains("<redacted>"), "got {cfg_dbg}");
    assert!(!cfg_dbg.contains("1234567890"), "got {cfg_dbg}");
    assert!(!cfg_dbg.contains("GEZDGNBV"), "got {cfg_dbg}");

    let parsed_dbg = format!("{parsed:?}");
    assert!(parsed_dbg.contains("<redacted>"), "got {parsed_dbg}");
    assert!(!parsed_dbg.contains("1234567890"), "got {parsed_dbg}");

    let code_dbg = format!("{code:?}");
    assert!(code_dbg.contains("<redacted>"), "got {code_dbg}");
    assert!(!code_dbg.contains(code.code.as_str()), "got {code_dbg}");
}

#[test]
fn totp_algorithm_serde_and_as_str_match_frozen_sync_shape() {
    for (alg, expected) in [
        (TotpAlgorithm::Sha1, "sha1"),
        (TotpAlgorithm::Sha256, "sha256"),
        (TotpAlgorithm::Sha512, "sha512"),
    ] {
        assert_eq!(alg.as_str(), expected);
        assert_eq!(
            serde_json::to_string(&alg).expect("serialize"),
            format!("\"{expected}\"")
        );
        assert_eq!(
            serde_json::from_str::<TotpAlgorithm>(&format!("\"{expected}\"")).expect("deserialize"),
            alg
        );
    }
}
