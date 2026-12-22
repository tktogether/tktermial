//! RFC 4226 (HOTP) / RFC 6238 (TOTP) 与 `otpauth://` URI 解析（M3 B3 / M3a）。
//!
//! - 密码学原语：复用已锁定的 `ring`（HMAC-SHA1 / HMAC-SHA256 / HMAC-SHA512）与
//!   `data-encoding`（RFC 4648 `BASE32_NOPAD`），零新依赖、零手写密码学。
//! - 内存卫生：`TotpConfig.secret`、`TotpCode.code` 与 Base32 编解码缓冲均以
//!   [`Zeroizing`] 包裹；[`TotpConfig`]、[`TotpCode`]、[`ParsedOtpAuth`] 手写脱敏
//!   [`fmt::Debug`]，绝不输出秘密或验证码。
//! - 校验与零回显：[`TotpError`] 全为固定短语，绝不回显原始 URI、Base32 秘密或元数据。
//! - 弱密钥策略（R-TOTP-3）：拒绝 `< 10` 字节（`< 80 bits`）与 `> 128` 字节（`> 1024 bits`）；
//!   `10..=15` 字节（`80..=120 bits`）允许保存并返回 `weak_secret_warning = true`。

use std::fmt;

use data_encoding::BASE32_NOPAD;
use ring::hmac;
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::credential_target::is_forbidden_target_char;
use crate::credentials::{constant_time_eq, serde_zeroing_bytes};

/// 最小秘密字节数（80 bits，兼容 Google Authenticator 16 字符旧种子）。
pub const MIN_SECRET_BYTES: usize = 10;
/// 强密钥阈值字节数（低于此值即 `10..=15` 字节时给出 `weak_secret_warning`）。
pub const STRONG_SECRET_BYTES: usize = 16;
/// 最大秘密字节数（1024 bits）。
pub const MAX_SECRET_BYTES: usize = 128;
/// 默认验证码位数。
pub const DEFAULT_DIGITS: u8 = 6;
/// 默认时间步长（秒）。
pub const DEFAULT_PERIOD_SECS: u32 = 30;
/// 最小允许时间步长（秒）。
pub const MIN_PERIOD_SECS: u32 = 15;
/// 最大允许时间步长（秒）。
pub const MAX_PERIOD_SECS: u32 = 120;
/// `otpauth://` URI 最大允许长度（字节）。
pub const MAX_OTPAUTH_URI_LEN: usize = 2048;
/// `issuer` / `account` 最大允许长度（Unicode 标量值与 UTF-16 码元双约束）。
pub const MAX_METADATA_LEN: usize = 128;

fn default_totp_digits() -> u8 {
    DEFAULT_DIGITS
}

fn default_totp_period() -> u32 {
    DEFAULT_PERIOD_SECS
}

/// TOTP 哈希算法（RFC 6238）。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum TotpAlgorithm {
    #[default]
    Sha1,
    Sha256,
    Sha512,
}

impl TotpAlgorithm {
    /// 规范小写名称（对齐同步记录冻结值与 serde 输出）。
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Sha1 => "sha1",
            Self::Sha256 => "sha256",
            Self::Sha512 => "sha512",
        }
    }

    /// 大小写不敏感解析 `SHA1`/`SHA-1`、`SHA256`/`SHA-256`、`SHA512`/`SHA-512`。
    fn parse_alias(raw: &str) -> Result<Self, TotpError> {
        if raw.eq_ignore_ascii_case("sha1") || raw.eq_ignore_ascii_case("sha-1") {
            Ok(Self::Sha1)
        } else if raw.eq_ignore_ascii_case("sha256") || raw.eq_ignore_ascii_case("sha-256") {
            Ok(Self::Sha256)
        } else if raw.eq_ignore_ascii_case("sha512") || raw.eq_ignore_ascii_case("sha-512") {
            Ok(Self::Sha512)
        } else {
            Err(TotpError::UnsupportedAlgorithm)
        }
    }
}

/// TOTP 错误（固定短语，严禁回显秘密、原始 URI 或元数据）。
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum TotpError {
    #[error("totp secret is empty")]
    EmptySecret,
    #[error("totp secret is not valid base32")]
    InvalidBase32,
    #[error("totp secret is too short")]
    SecretTooShort,
    #[error("totp secret is too long")]
    SecretTooLong,
    #[error("unsupported totp algorithm")]
    UnsupportedAlgorithm,
    #[error("totp digits must be 6 or 8")]
    InvalidDigits,
    #[error("totp period must be between 15 and 120 seconds")]
    InvalidPeriod,
    #[error("totp metadata is invalid")]
    InvalidMetadata,
    #[error("hotp_not_supported")]
    HotpNotSupported,
    #[error("invalid otpauth uri")]
    InvalidUri,
}

/// 持久化在凭证内的 TOTP 配置（磁盘仅存于 `vault.json` 密文信封内）。
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TotpConfig {
    /// 解码后的原始共享秘密字节（非 Base32 文本）；Drop 时自动清零。
    #[serde(with = "serde_zeroing_bytes")]
    pub secret: Zeroizing<Vec<u8>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issuer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    #[serde(default)]
    pub algorithm: TotpAlgorithm,
    #[serde(default = "default_totp_digits")]
    pub digits: u8,
    #[serde(default = "default_totp_period")]
    pub period: u32,
}

impl fmt::Debug for TotpConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TotpConfig")
            .field("secret", &"<redacted>")
            .field("issuer", &self.issuer)
            .field("account", &self.account)
            .field("algorithm", &self.algorithm)
            .field("digits", &self.digits)
            .field("period", &self.period)
            .finish()
    }
}

impl PartialEq for TotpConfig {
    fn eq(&self, other: &Self) -> bool {
        constant_time_eq(&self.secret, &other.secret)
            && self.issuer == other.issuer
            && self.account == other.account
            && self.algorithm == other.algorithm
            && self.digits == other.digits
            && self.period == other.period
    }
}

impl Eq for TotpConfig {}

impl TotpConfig {
    /// 校验配置参数与秘密长度；返回 `Ok(weak_secret_warning)`（`10..=15` 字节为 `true`）。
    pub fn validate(&self) -> Result<bool, TotpError> {
        let secret_len = self.secret.len();
        if secret_len == 0 {
            return Err(TotpError::EmptySecret);
        }
        if secret_len < MIN_SECRET_BYTES {
            return Err(TotpError::SecretTooShort);
        }
        if secret_len > MAX_SECRET_BYTES {
            return Err(TotpError::SecretTooLong);
        }
        if !matches!(self.digits, 6 | 8) {
            return Err(TotpError::InvalidDigits);
        }
        if !(MIN_PERIOD_SECS..=MAX_PERIOD_SECS).contains(&self.period) {
            return Err(TotpError::InvalidPeriod);
        }
        if let Some(issuer) = &self.issuer {
            validate_metadata_field(issuer)?;
        }
        if let Some(account) = &self.account {
            validate_metadata_field(account)?;
        }
        Ok(secret_len < STRONG_SECRET_BYTES)
    }

    /// 是否处于弱密钥兼容区间（`10..=15` 字节，`80..=120 bits`）。
    pub fn is_weak_secret(&self) -> bool {
        (MIN_SECRET_BYTES..STRONG_SECRET_BYTES).contains(&self.secret.len())
    }
}

/// 生成的单次 TOTP 验证码结果（验证码在 Drop 时自动清零）。
#[derive(Clone)]
pub struct TotpCode {
    pub code: Zeroizing<String>,
    pub time_step: u64,
    pub remaining_seconds: u32,
    pub period: u32,
}

impl fmt::Debug for TotpCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TotpCode")
            .field("code", &"<redacted>")
            .field("time_step", &self.time_step)
            .field("remaining_seconds", &self.remaining_seconds)
            .field("period", &self.period)
            .finish()
    }
}

/// `otpauth://totp/...` 解析结果。
#[derive(Clone, PartialEq, Eq)]
pub struct ParsedOtpAuth {
    pub config: TotpConfig,
    pub weak_secret_warning: bool,
}

impl fmt::Debug for ParsedOtpAuth {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ParsedOtpAuth")
            .field("config", &self.config)
            .field("weak_secret_warning", &self.weak_secret_warning)
            .finish()
    }
}

/// 严格解码 RFC 4648 Base32 秘密到 `Zeroizing<Vec<u8>>`。
///
/// - 剥离 ASCII 空白与 `-`，ASCII 小写转为大写；
/// - 拒绝任何内部 `=` 与非法末尾 `=` 个数（仅允许 `0, 1, 3, 4, 6`，且有填充时总长须为 8 的倍数）；
/// - 必须先调用 `BASE32_NOPAD.decode_len(unpadded.len())` 并在失败时返回 `InvalidBase32`
///   （避免 `data-encoding` `decode_mut` 在长度不匹配时 panic，I1）；
/// - 校验解码后字节长度在 `10..=128` 范围内。
pub fn decode_secret_b32(input: &str) -> Result<Zeroizing<Vec<u8>>, TotpError> {
    let mut cleaned = Zeroizing::new(Vec::with_capacity(input.len()));
    for b in input.bytes() {
        if b.is_ascii_whitespace() || b == b'-' {
            continue;
        }
        cleaned.push(b.to_ascii_uppercase());
    }
    if cleaned.is_empty() {
        return Err(TotpError::EmptySecret);
    }

    let unpadded: &[u8] = if let Some(first_eq) = cleaned.iter().position(|&b| b == b'=') {
        if first_eq == 0 {
            // 全是 '='：若均为 '=' 则视为非法填充。
            return Err(TotpError::InvalidBase32);
        }
        if !cleaned[first_eq..].iter().all(|&b| b == b'=') {
            return Err(TotpError::InvalidBase32);
        }
        let pad_count = cleaned.len() - first_eq;
        if !matches!(pad_count, 1 | 3 | 4 | 6) || !cleaned.len().is_multiple_of(8) {
            return Err(TotpError::InvalidBase32);
        }
        &cleaned[..first_eq]
    } else {
        cleaned.as_slice()
    };

    let decoded_len = BASE32_NOPAD
        .decode_len(unpadded.len())
        .map_err(|_| TotpError::InvalidBase32)?;
    if decoded_len > MAX_SECRET_BYTES {
        return Err(TotpError::SecretTooLong);
    }
    let mut out = Zeroizing::new(vec![0u8; decoded_len]);
    let written = BASE32_NOPAD
        .decode_mut(unpadded, &mut out)
        .map_err(|_| TotpError::InvalidBase32)?;
    out.truncate(written);

    if out.len() < MIN_SECRET_BYTES {
        return Err(TotpError::SecretTooShort);
    }
    if out.len() > MAX_SECRET_BYTES {
        return Err(TotpError::SecretTooLong);
    }
    Ok(out)
}

/// 将原始秘密字节规范编码为无填充大写 RFC 4648 Base32（供同步记录序列化使用）。
pub fn encode_secret_b32(secret: &[u8]) -> Zeroizing<String> {
    let encoded_len = BASE32_NOPAD.encode_len(secret.len());
    let mut buf = Zeroizing::new(vec![0u8; encoded_len]);
    BASE32_NOPAD.encode_mut(secret, &mut buf);
    let mut raw = Vec::new();
    std::mem::swap(&mut raw, &mut *buf);
    Zeroizing::new(String::from_utf8(raw).expect("RFC 4648 Base32 output is pure ASCII"))
}

/// 解析 `otpauth://totp/...` URI。
///
/// - 长度限制 `<= 2048` 字节，拒绝 fragment（`#`）、控制/Bidi/零宽字符；
/// - 明确拒绝 `otpauth://hotp/...`（`TotpError::HotpNotSupported`）；
/// - `label` 路径段 percent-decode 保留 `+` 为字面量；`query` 段分开解码（`secret` 不将 `+` 视为空间）；
/// - `label` 按首个 `:` 拆分为 `(issuer_prefix, account)`，query `issuer` 优先覆盖；
/// - 拒绝重复已知参数（`secret`/`issuer`/`algorithm`/`digits`/`period`），忽略未知 benign 参数；
/// - `digits` 与 `period` 仅接受纯 ASCII 数字（拒绝 `+`/`-`/空白）。
pub fn parse_otpauth_uri(uri: &str) -> Result<ParsedOtpAuth, TotpError> {
    if uri.len() > MAX_OTPAUTH_URI_LEN {
        return Err(TotpError::InvalidUri);
    }
    if uri.chars().any(is_forbidden_target_char) {
        return Err(TotpError::InvalidUri);
    }

    let Some((scheme, rest)) = uri.split_once("://") else {
        return Err(TotpError::InvalidUri);
    };
    if !scheme.eq_ignore_ascii_case("otpauth") {
        return Err(TotpError::InvalidUri);
    }
    if rest.contains('#') {
        return Err(TotpError::InvalidUri);
    }

    let (host, tail) = match rest.find(['/', '?']) {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, ""),
    };
    if host.eq_ignore_ascii_case("hotp") {
        return Err(TotpError::HotpNotSupported);
    }
    if !host.eq_ignore_ascii_case("totp") {
        return Err(TotpError::InvalidUri);
    }

    let (raw_label, raw_query) = if let Some(after_slash) = tail.strip_prefix('/') {
        match after_slash.split_once('?') {
            Some((l, q)) => (l, Some(q)),
            None => (after_slash, None),
        }
    } else if let Some(q) = tail.strip_prefix('?') {
        ("", Some(q))
    } else {
        ("", None)
    };

    // path label 中 `+` 保留为字面量 `+`。
    let label = percent_decode(raw_label, false)?;
    let (label_issuer, label_account) = if label.is_empty() {
        (None, None)
    } else if let Some((prefix, account_rest)) = label.split_once(':') {
        (
            normalize_optional_metadata(prefix)?,
            normalize_optional_metadata(account_rest)?,
        )
    } else {
        (None, normalize_optional_metadata(&label)?)
    };

    let Some(query) = raw_query else {
        return Err(TotpError::EmptySecret);
    };

    let mut secret: Option<Zeroizing<Vec<u8>>> = None;
    let mut query_issuer: Option<Option<String>> = None;
    let mut algorithm: Option<TotpAlgorithm> = None;
    let mut digits: Option<u8> = None;
    let mut period: Option<u32> = None;

    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let Some((raw_key, raw_val)) = pair.split_once('=') else {
            return Err(TotpError::InvalidUri);
        };
        if raw_key.is_empty() {
            return Err(TotpError::InvalidUri);
        }
        let key = percent_decode(raw_key, true)?;
        let key_lower = key.to_ascii_lowercase();
        match key_lower.as_str() {
            "secret" => {
                if secret.is_some() {
                    return Err(TotpError::InvalidUri);
                }
                // secret 中不把 `+` 当作空格转义，确保畸形 `+` 被拒绝为 InvalidBase32。
                let val = percent_decode(raw_val, false)?;
                secret = Some(decode_secret_b32(&val)?);
            }
            "issuer" => {
                if query_issuer.is_some() {
                    return Err(TotpError::InvalidUri);
                }
                let val = percent_decode(raw_val, true)?;
                query_issuer = Some(normalize_optional_metadata(&val)?);
            }
            "algorithm" => {
                if algorithm.is_some() {
                    return Err(TotpError::InvalidUri);
                }
                let val = percent_decode(raw_val, true)?;
                algorithm = Some(TotpAlgorithm::parse_alias(&val)?);
            }
            "digits" => {
                if digits.is_some() {
                    return Err(TotpError::InvalidUri);
                }
                let val = percent_decode(raw_val, false)?;
                let parsed = parse_strict_ascii_u32(&val).ok_or(TotpError::InvalidDigits)?;
                match parsed {
                    6 | 8 => digits = Some(parsed as u8),
                    _ => return Err(TotpError::InvalidDigits),
                }
            }
            "period" => {
                if period.is_some() {
                    return Err(TotpError::InvalidUri);
                }
                let val = percent_decode(raw_val, false)?;
                let parsed = parse_strict_ascii_u32(&val).ok_or(TotpError::InvalidPeriod)?;
                if (MIN_PERIOD_SECS..=MAX_PERIOD_SECS).contains(&parsed) {
                    period = Some(parsed);
                } else {
                    return Err(TotpError::InvalidPeriod);
                }
            }
            _ => {
                // 未知 benign 参数仍需通过 percent-decode 与控制/Bidi 字符校验。
                let _ = percent_decode(raw_val, true)?;
            }
        }
    }

    let secret = secret.ok_or(TotpError::EmptySecret)?;
    let issuer = query_issuer.flatten().or(label_issuer);
    let config = TotpConfig {
        secret,
        issuer,
        account: label_account,
        algorithm: algorithm.unwrap_or_default(),
        digits: digits.unwrap_or(DEFAULT_DIGITS),
        period: period.unwrap_or(DEFAULT_PERIOD_SECS),
    };
    let weak_secret_warning = config.validate()?;
    Ok(ParsedOtpAuth {
        config,
        weak_secret_warning,
    })
}

/// 计算指定 Unix 秒数与周期下的 TOTP 时间步长。
///
/// # Precondition
/// `period` 必须大于 0（已校验 [`TotpConfig`] 恒在 `15..=120` 秒内）；
/// 传入 `0` 时安全返回 `0`（避免除零 panic）。
pub fn time_step(unix_secs: u64, period: u32) -> u64 {
    if period == 0 {
        return 0;
    }
    unix_secs / u64::from(period)
}

/// 按 RFC 4226 生成 HOTP 验证码（输出缓冲在 Drop 时清零）。
pub fn generate_hotp(config: &TotpConfig, counter: u64) -> Result<Zeroizing<String>, TotpError> {
    let _ = config.validate()?;
    let alg = match config.algorithm {
        TotpAlgorithm::Sha1 => hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY,
        TotpAlgorithm::Sha256 => hmac::HMAC_SHA256,
        TotpAlgorithm::Sha512 => hmac::HMAC_SHA512,
    };
    // ring::hmac::Key 未暴露 Zeroize trait：计算完成后立即丢弃。
    let tag = {
        let key = hmac::Key::new(alg, &config.secret);
        hmac::sign(&key, &counter.to_be_bytes())
    };
    let digest = tag.as_ref();
    let offset = usize::from(digest[digest.len() - 1] & 0x0f);
    let binary = ((u32::from(digest[offset]) & 0x7f) << 24)
        | (u32::from(digest[offset + 1]) << 16)
        | (u32::from(digest[offset + 2]) << 8)
        | u32::from(digest[offset + 3]);
    let modulus = 10u32.pow(u32::from(config.digits));
    let otp = binary % modulus;
    let width = usize::from(config.digits);
    Ok(Zeroizing::new(format!("{otp:0width$}")))
}

/// 按 RFC 6238 计算指定 Unix 秒数的 TOTP 验证码及剩余秒数（`1..=period`）。
pub fn generate_totp_at(config: &TotpConfig, unix_secs: u64) -> Result<TotpCode, TotpError> {
    let _ = config.validate()?;
    let period_u64 = u64::from(config.period);
    let step = unix_secs / period_u64;
    let elapsed = (unix_secs % period_u64) as u32;
    let remaining_seconds = config.period - elapsed;
    let code = generate_hotp(config, step)?;
    Ok(TotpCode {
        code,
        time_step: step,
        remaining_seconds,
        period: config.period,
    })
}

fn validate_metadata_field(value: &str) -> Result<(), TotpError> {
    if value.trim().is_empty() {
        return Err(TotpError::InvalidMetadata);
    }
    if value.chars().count() > MAX_METADATA_LEN
        || value.encode_utf16().count() > MAX_METADATA_LEN
        || value.chars().any(is_forbidden_target_char)
    {
        return Err(TotpError::InvalidMetadata);
    }
    Ok(())
}

fn normalize_optional_metadata(raw: &str) -> Result<Option<String>, TotpError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    validate_metadata_field(trimmed)?;
    Ok(Some(trimmed.to_owned()))
}

fn parse_strict_ascii_u32(s: &str) -> Option<u32> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse::<u32>().ok()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn percent_decode(input: &str, plus_as_space: bool) -> Result<Zeroizing<String>, TotpError> {
    let bytes = input.as_bytes();
    let mut out = Zeroizing::new(Vec::with_capacity(bytes.len()));
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' => {
                if i + 2 >= bytes.len() {
                    return Err(TotpError::InvalidUri);
                }
                let hi = hex_val(bytes[i + 1]).ok_or(TotpError::InvalidUri)?;
                let lo = hex_val(bytes[i + 2]).ok_or(TotpError::InvalidUri)?;
                out.push((hi << 4) | lo);
                i += 3;
            }
            b'+' if plus_as_space => {
                out.push(b' ');
                i += 1;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    let mut owned = Vec::new();
    std::mem::swap(&mut owned, &mut *out);
    let decoded = match String::from_utf8(owned) {
        Ok(s) => Zeroizing::new(s),
        Err(e) => {
            // 即便 UTF-8 无效也包裹 Zeroizing，避免 secret 残留堆内存。
            let _ = Zeroizing::new(e.into_bytes());
            return Err(TotpError::InvalidUri);
        }
    };
    if decoded.chars().any(is_forbidden_target_char) {
        return Err(TotpError::InvalidUri);
    }
    Ok(decoded)
}
