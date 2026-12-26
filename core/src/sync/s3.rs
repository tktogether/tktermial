//! Phase 2b S3 兼容对象存储异步同步适配器与 AWS SigV4 签名实现。
//!
//! 安全边界（严格闭环 Rev.2 `F-1` / `F-3` / `F-5` / `F-6` / `F-9`）：
//! - 默认强制 `https://` 与系统根证书校验（绝不提供跳过 TLS 校验开关）；
//! - 仅当 `allow_insecure_http_loopback == true` 且归一化主机严格为 `127.0.0.1` / `::1` / `localhost`
//!   时放行明文 `http://`，且**强制要求 `path_style == true`**（`D-1`）；
//! - `virtual_hosted_style`（`path_style == false`）同时拒绝 IPv4 与 IPv6 字面量及非空 `base_url.path()`；
//!   若 bucket 名包含 `.`，调用方/UI 须提示通配 TLS 证书可能不匹配；
//! - 任意 `3xx` 重定向（`301`/`302`/`303`/`307`/`308`）**一律拒收返 `Unsupported`**（`D-2`），
//!   绝不向重定向目标转发 SigV4 `Authorization` 或 `x-amz-security-token`；
//! - 独立 `sigv4_uri_encode` unreserved 编码器，由未编码原始分段**单次编码同源生成**请求 URL 路径
//!   与 `CanonicalURI`；禁用 `Url::query_pairs_mut()`；显式写入与签名一致的 `header::HOST`；
//!   真实 SHA-256 `x-amz-content-sha256`（禁用 `UNSIGNED-PAYLOAD`）；全派生密钥 `Zeroizing` 包裹；
//! - 拆分 `supports_if_none_match` 与 `supports_if_match` 两个独立 `AtomicBool`（`F-1`）：
//!   `put_record` 遇 `501` 仅关闭 `If-None-Match: *`，**绝不关闭 `If-Match`**；
//!   `space.enc`/`manifest.enc` 遇 `501`/`400` 置 `supports_if_match = false` 并 **fail-closed 返 `Unsupported`**；
//!   `expected_etag` 为空/全空白或含控制字符直接返 `Corrupt`（`F-9`）；
//! - `ListObjectsV2` 分页上限 `MAX_LIST_PAGES = 1000`、`IsTruncated=true` 缺/空 token 报 `Corrupt`、
//!   重复 token 拦截；`<Error>` XML 与 `ListObjectsV2` XML 均无条件拒收 `DocType` 与未知 `GeneralRef`，
//!   且分片文本累加至 `Event::End`；零回显 `<Message>`/`<RequestId>`/`<HostId>`。

use std::collections::{BTreeMap, BTreeSet};
use std::net::{IpAddr, Ipv4Addr};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use hmac::{Hmac, KeyInit, Mac};
use quick_xml::Reader;
use quick_xml::events::Event;
use reqwest::header::{self, HeaderMap, HeaderName, HeaderValue};
use reqwest::{Client, Method, Response, StatusCode, Url};
use sha2::{Digest, Sha256};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::fs_guard;
use crate::sync::crypto::MAX_DEV_MANIFEST_BYTES;
use crate::sync::http_client::{
    MAX_RECORD_ENVELOPE_BYTES, MAX_XML_BYTES, MAX_XML_DEPTH, MAX_XML_NODES, PROBE_TIMEOUT_SECS,
    REQUEST_TIMEOUT_SECS, build_hardened_client, extract_etag, hex_lower, map_http_status,
    map_reqwest_error, normalize_path_prefix, read_body_bounded, resolve_allowed_general_ref,
    validate_endpoint_url, validate_rel_path, xml_local_name,
};
use crate::sync::model::{DeviceId, MAX_MAN_ENVELOPE_BYTES, RecordKind};
use crate::sync::replicas::{
    MAX_S3_CREDENTIAL_FIELD_BYTES as REPLICAS_MAX_S3_CRED_BYTES, canonical_s3_fingerprint,
    validate_s3_credential_field,
};
use crate::sync::scheduler::{
    BoxFuture, RecordListPage, RemoteBlob, ReplicaCapabilities, ReplicaKind, ReplicaProbeResult,
    SyncAdapterError, SyncReplicaAdapter,
};

/// S3 凭据单字段硬上限（4096 字节）。
pub const MAX_S3_CREDENTIAL_FIELD_BYTES: usize = REPLICAS_MAX_S3_CRED_BYTES;
/// S3 `<Error>` XML 响应体硬上限（64 KiB）。
pub const MAX_S3_ERROR_XML_BYTES: usize = 64 * 1024;
/// S3 `<Error>` XML 最大节点数。
pub const MAX_S3_ERROR_XML_NODES: usize = 256;
/// `ListObjectsV2` 单次调用最大分页数。
pub const MAX_LIST_PAGES: usize = 1000;
/// `ListObjectsV2` 单页 `max-keys` 请求值。
pub const S3_LIST_MAX_KEYS: usize = 1000;
/// 空请求体 SHA-256 十六进制小写摘要。
pub const EMPTY_SHA256_HEX: &str =
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

const S3_SERVICE_NAME: &str = "s3";
const AWS4_REQUEST: &str = "aws4_request";
const SIGV4_ALGORITHM: &str = "AWS4-HMAC-SHA256";
const X_AMZ_DATE: &str = "x-amz-date";
const X_AMZ_CONTENT_SHA256: &str = "x-amz-content-sha256";
const X_AMZ_SECURITY_TOKEN: &str = "x-amz-security-token";

/// S3 适配器构建参数（秘密字段以 `Zeroizing` 包裹且 `Debug` 脱敏）。
#[derive(Clone)]
pub struct S3AdapterConfig {
    pub replica_id: String,
    pub endpoint_url: String,
    pub region: String,
    pub bucket: String,
    pub path_prefix: String,
    pub path_style: bool,
    pub space_id: Uuid,
    pub access_key_id: Zeroizing<String>,
    pub secret_access_key: Zeroizing<String>,
    pub session_token: Option<Zeroizing<String>>,
    pub allow_insecure_http_loopback: bool,
    pub request_timeout: Option<Duration>,
}

impl std::fmt::Debug for S3AdapterConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("S3AdapterConfig")
            .field("replica_id", &self.replica_id)
            .field("region", &self.region)
            .field("path_style", &self.path_style)
            .field("has_session_token", &self.session_token.as_ref().is_some_and(|t| !t.is_empty()))
            .field("allow_insecure_http_loopback", &self.allow_insecure_http_loopback)
            .finish()
    }
}

#[derive(Clone)]
struct S3Credentials {
    access_key_id: Zeroizing<String>,
    secret_access_key: Zeroizing<String>,
    session_token: Option<Zeroizing<String>>,
}

impl std::fmt::Debug for S3Credentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("S3Credentials")
            .field("access_key_id", &"<redacted>")
            .field("secret_access_key", &"<redacted>")
            .field("has_session_token", &self.session_token.as_ref().is_some_and(|t| !t.is_empty()))
            .finish()
    }
}

/// Howard Hinnant `civil_from_days`：将自 1970-01-01 起的天数转换为 `(year, month, day)`。
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = doy - (153 * mp + 2) / 5 + 1; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 }; // [1, 12]
    let year = if m <= 2 { y + 1 } else { y };
    (year, m as u32, d as u32)
}

/// 将 UNIX 秒时间戳格式化为 AWS SigV4 UTC `YYYYMMDD'T'HHMMSS'Z'`（零 `chrono`/`time`）。
pub fn format_amz_date_unix_secs(unix_secs: u64) -> Result<String, SyncAdapterError> {
    let days = unix_secs / 86_400;
    let secs_of_day = unix_secs % 86_400;
    let days_i64 = i64::try_from(days).map_err(|_| SyncAdapterError::ClockSkew)?;
    let (year, month, day) = civil_from_days(days_i64);
    if !(1..=9999).contains(&year) {
        return Err(SyncAdapterError::ClockSkew);
    }
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;
    Ok(format!(
        "{year:04}{month:02}{day:02}T{hour:02}{minute:02}{second:02}Z"
    ))
}

fn current_amz_date() -> Result<String, SyncAdapterError> {
    let dur = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| SyncAdapterError::ClockSkew)?;
    format_amz_date_unix_secs(dur.as_secs())
}

/// 校验并归一化 S3 region 为小写（`[a-z0-9-]`，长度 `1..=64`，首尾为字母数字）。
pub fn validate_s3_region(raw: &str) -> Result<String, SyncAdapterError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return Err(SyncAdapterError::Unsupported);
    }
    let bytes = trimmed.as_bytes();
    if !bytes[0].is_ascii_alphanumeric() || !bytes[bytes.len() - 1].is_ascii_alphanumeric() {
        return Err(SyncAdapterError::Unsupported);
    }
    if !bytes.iter().all(|b| b.is_ascii_alphanumeric() || *b == b'-') {
        return Err(SyncAdapterError::Unsupported);
    }
    Ok(trimmed.to_ascii_lowercase())
}

/// 判断 bucket 名称是否包含 `.`（virtual-hosted-style 下可能触发 TLS 通配证书不匹配）。
pub fn bucket_contains_dot(bucket: &str) -> bool {
    bucket.contains('.')
}

/// 校验 S3 bucket 名称。
pub fn validate_s3_bucket(raw: &str, path_style: bool) -> Result<String, SyncAdapterError> {
    if raw.len() < 3 || raw.len() > 63 {
        return Err(SyncAdapterError::Unsupported);
    }
    if raw.bytes().any(|b| b < 0x20 || b == 0x7F || b == b' ')
        || raw.contains('/')
        || raw.contains('\\')
        || raw.contains('%')
        || raw.contains('?')
        || raw.contains('#')
        || raw.contains("..")
        || fs_guard::has_forbidden_path_chars(raw)
    {
        return Err(SyncAdapterError::Unsupported);
    }
    // 禁止 IPv4 / IPv6 字面量作为 bucket 名。
    if raw.parse::<Ipv4Addr>().is_ok() || raw.parse::<IpAddr>().is_ok() {
        return Err(SyncAdapterError::Unsupported);
    }

    if path_style {
        // 放宽允许大写字母与 `_`，仍禁分隔符、穿越与首尾点号。
        let bytes = raw.as_bytes();
        if !bytes[0].is_ascii_alphanumeric() || !bytes[bytes.len() - 1].is_ascii_alphanumeric() {
            return Err(SyncAdapterError::Unsupported);
        }
        if !bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
        {
            return Err(SyncAdapterError::Unsupported);
        }
    } else {
        // virtual-hosted-style：严格 RFC 1123 DNS 标签 `[a-z0-9.-]`。
        let bytes = raw.as_bytes();
        if !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit() {
            return Err(SyncAdapterError::Unsupported);
        }
        let last = bytes[bytes.len() - 1];
        if !last.is_ascii_lowercase() && !last.is_ascii_digit() {
            return Err(SyncAdapterError::Unsupported);
        }
        if raw.contains("-.") || raw.contains(".-") || raw.contains("..") {
            return Err(SyncAdapterError::Unsupported);
        }
        if !bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'-'))
        {
            return Err(SyncAdapterError::Unsupported);
        }
        for label in raw.split('.') {
            if label.is_empty() || label.len() > 63 {
                return Err(SyncAdapterError::Unsupported);
            }
            let lb = label.as_bytes();
            let first = lb[0];
            let end = lb[lb.len() - 1];
            if !(first.is_ascii_lowercase() || first.is_ascii_digit())
                || !(end.is_ascii_lowercase() || end.is_ascii_digit())
            {
                return Err(SyncAdapterError::Unsupported);
            }
        }
    }

    Ok(raw.to_string())
}

/// 独立 AWS SigV4 RFC 3986 URI 编码器（仅保留 `A-Za-z0-9-_.~`，空格编码 `%20`）。
///
/// 严禁复用 WebDAV 的 `PATH_SEGMENT_ENCODE_SET`。
pub fn sigv4_uri_encode(input: &str, encode_slash: bool) -> String {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        let is_unreserved = b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~');
        if is_unreserved || (!encode_slash && b == b'/') {
            out.push(b as char);
        } else {
            let _ = write!(&mut out, "%{b:02X}");
        }
    }
    out
}

/// 由未编码原始分段**单次编码**生成规范路径（同时用于 `url.set_path` 与 `CanonicalURI`）。
pub fn encode_sigv4_path(raw_segments: &[&str], trailing_slash: bool) -> String {
    if raw_segments.is_empty() {
        return String::from("/");
    }
    let mut out = String::new();
    for seg in raw_segments {
        out.push('/');
        out.push_str(&sigv4_uri_encode(seg, true));
    }
    if trailing_slash {
        out.push('/');
    }
    out
}

/// 按 AWS SigV4 规则构造规范化查询字符串（禁用 `Url::query_pairs_mut()`）。
pub fn build_canonical_query_string(params: &[(&str, &str)]) -> String {
    if params.is_empty() {
        return String::new();
    }
    let mut encoded: Vec<(String, String)> = params
        .iter()
        .map(|(k, v)| (sigv4_uri_encode(k, true), sigv4_uri_encode(v, true)))
        .collect();
    encoded.sort();
    encoded
        .into_iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("&")
}

/// 计算与发出 `header::HOST` 逐字节一致的归一化 `Host` 值。
pub fn canonical_host_header(url: &Url) -> Result<String, SyncAdapterError> {
    let host_raw = url.host_str().ok_or(SyncAdapterError::Unsupported)?;
    let clean_host = if let Some(inner) = host_raw
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
    {
        format!("[{}]", inner.trim_end_matches('.').to_ascii_lowercase())
    } else {
        host_raw.trim_end_matches('.').to_ascii_lowercase()
    };
    let port_suffix = match (url.scheme(), url.port()) {
        ("https", Some(443)) | ("http", Some(80)) | (_, None) => String::new(),
        (_, Some(p)) => format!(":{p}"),
    };
    Ok(format!("{clean_host}{port_suffix}"))
}

fn sha256_hex(data: &[u8]) -> String {
    if data.is_empty() {
        return String::from(EMPTY_SHA256_HEX);
    }
    let mut h = Sha256::new();
    h.update(data);
    hex_lower(&h.finalize())
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> Result<Zeroizing<[u8; 32]>, SyncAdapterError> {
    let mut mac = <Hmac<Sha256> as KeyInit>::new_from_slice(key)
        .map_err(|_| SyncAdapterError::Auth)?;
    mac.update(data);
    let digest = mac.finalize().into_bytes();
    let mut out = Zeroizing::new([0u8; 32]);
    out.copy_from_slice(&digest);
    Ok(out)
}

fn normalize_header_value(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_space = false;
    for ch in raw.trim().chars() {
        if ch == ' ' || ch == '\t' {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = false;
        }
    }
    out
}

/// SigV4 签名结果（供测试与请求发送共用；手写 `Debug` 脱敏 `authorization` 与 `canonical_request`）。
#[derive(Clone)]
pub struct SigV4Signature {
    pub authorization: Zeroizing<String>,
    pub amz_date: String,
    pub payload_sha256: String,
    pub host: String,
    pub canonical_request: String,
    pub string_to_sign: String,
    pub signature: String,
}

impl std::fmt::Debug for SigV4Signature {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let signed_headers = self
            .canonical_request
            .lines()
            .rev()
            .nth(1)
            .unwrap_or("");
        f.debug_struct("SigV4Signature")
            .field("authorization", &"<redacted>")
            .field("amz_date", &self.amz_date)
            .field("content_sha256", &self.payload_sha256)
            .field("host", &self.host)
            .field("signed_headers", &signed_headers)
            .field("canonical_request", &"<redacted>")
            .field("string_to_sign", &"<redacted>")
            .field("signature", &"<redacted>")
            .finish()
    }
}

/// 计算 AWS SigV4 签名（所有派生密钥与 `"AWS4"+secret` 均以 `Zeroizing` 包裹）。
#[allow(clippy::too_many_arguments)]
pub fn compute_sigv4_signature(
    method: &str,
    canonical_uri: &str,
    canonical_query: &str,
    host: &str,
    region_lower: &str,
    service: &str,
    amz_date: &str,
    payload: &[u8],
    extra_headers: &[(String, String)],
    access_key_id: &str,
    secret_access_key: &str,
    session_token: Option<&str>,
) -> Result<SigV4Signature, SyncAdapterError> {
    validate_s3_credential_field(access_key_id, false).map_err(|_| SyncAdapterError::Auth)?;
    validate_s3_credential_field(secret_access_key, false).map_err(|_| SyncAdapterError::Auth)?;
    if let Some(tok) = session_token {
        validate_s3_credential_field(tok, true).map_err(|_| SyncAdapterError::Auth)?;
    }
    if amz_date.len() < 8 {
        return Err(SyncAdapterError::ClockSkew);
    }
    let date_stamp = &amz_date[..8];
    let payload_sha256 = sha256_hex(payload);

    let mut hdr_map: BTreeMap<String, Vec<String>> = BTreeMap::new();
    hdr_map.entry(String::from("host")).or_default().push(normalize_header_value(host));
    hdr_map
        .entry(String::from(X_AMZ_CONTENT_SHA256))
        .or_default()
        .push(payload_sha256.clone());
    hdr_map
        .entry(String::from(X_AMZ_DATE))
        .or_default()
        .push(normalize_header_value(amz_date));
    if let Some(tok) = session_token.filter(|t| !t.is_empty()) {
        hdr_map
            .entry(String::from(X_AMZ_SECURITY_TOKEN))
            .or_default()
            .push(normalize_header_value(tok));
    }
    let mut seen_extra_keys: BTreeSet<String> = BTreeSet::new();
    for (k, v) in extra_headers {
        let lk = k.trim().to_ascii_lowercase();
        if lk == "authorization"
            || lk == "host"
            || lk == X_AMZ_CONTENT_SHA256
            || lk == X_AMZ_DATE
            || lk == X_AMZ_SECURITY_TOKEN
        {
            continue;
        }
        // M-3: 拒收重复小写 header key，避免 CanonicalHeaders 合并值与实际发包 header 不一致。
        if !seen_extra_keys.insert(lk.clone()) {
            return Err(SyncAdapterError::Corrupt);
        }
        hdr_map.entry(lk).or_default().push(normalize_header_value(v));
    }

    let mut canonical_headers = String::new();
    let mut signed_header_names = Vec::with_capacity(hdr_map.len());
    for (k, vals) in &hdr_map {
        canonical_headers.push_str(k);
        canonical_headers.push(':');
        canonical_headers.push_str(&vals.join(","));
        canonical_headers.push('\n');
        signed_header_names.push(k.as_str());
    }
    let signed_headers = signed_header_names.join(";");

    let canonical_request = format!(
        "{method}\n{canonical_uri}\n{canonical_query}\n{canonical_headers}\n{signed_headers}\n{payload_sha256}"
    );
    let canonical_request_hash = sha256_hex(canonical_request.as_bytes());
    let credential_scope = format!("{date_stamp}/{region_lower}/{service}/{AWS4_REQUEST}");
    let string_to_sign = format!(
        "{SIGV4_ALGORITHM}\n{amz_date}\n{credential_scope}\n{canonical_request_hash}"
    );

    let k_secret = Zeroizing::new(format!("AWS4{secret_access_key}"));
    let k_date = hmac_sha256(k_secret.as_bytes(), date_stamp.as_bytes())?;
    let k_region = hmac_sha256(&*k_date, region_lower.as_bytes())?;
    let k_service = hmac_sha256(&*k_region, service.as_bytes())?;
    let k_signing = hmac_sha256(&*k_service, AWS4_REQUEST.as_bytes())?;
    let sig_bytes = hmac_sha256(&*k_signing, string_to_sign.as_bytes())?;
    let signature = hex_lower(&*sig_bytes);

    let authorization = Zeroizing::new(format!(
        "{SIGV4_ALGORITHM} Credential={access_key_id}/{credential_scope}, SignedHeaders={signed_headers}, Signature={signature}"
    ));

    Ok(SigV4Signature {
        authorization,
        amz_date: amz_date.to_string(),
        payload_sha256,
        host: host.to_string(),
        canonical_request,
        string_to_sign,
        signature,
    })
}

/// 校验并拆分 S3 endpoint，返回 `(request_base_url, clean_host, is_loopback_http, base_path_segments)`。
fn validate_s3_endpoint(
    endpoint: &str,
    bucket: &str,
    path_style: bool,
    allow_insecure_http_loopback: bool,
) -> Result<(Url, String, bool, Vec<String>), SyncAdapterError> {
    let (base_url, normalized_host, is_loopback_http) =
        validate_endpoint_url(endpoint, allow_insecure_http_loopback)?;

    // D-1: 回环明文 HTTP 强制要求 path_style=true。
    if is_loopback_http && !path_style {
        return Err(SyncAdapterError::Unsupported);
    }

    if path_style {
        let base_prefix = normalize_path_prefix(base_url.path())?;
        let base_segments = if base_prefix.is_empty() {
            Vec::new()
        } else {
            base_prefix.split('/').map(String::from).collect()
        };
        Ok((base_url, normalized_host, is_loopback_http, base_segments))
    } else {
        // M-5: virtual-hosted-style 直接使用已剥离方括号与 FQDN 尾点的 normalized_host 校验 IPv4/IPv6 字面量。
        if normalized_host.parse::<IpAddr>().is_ok() {
            return Err(SyncAdapterError::Unsupported);
        }
        // virtual-hosted-style 拒绝非空 base_url.path()（仅允许 "" 或 "/"）。
        let path = base_url.path();
        if !path.is_empty() && path != "/" {
            return Err(SyncAdapterError::Unsupported);
        }
        let vhost = format!("{bucket}.{normalized_host}");
        let mut req_base = base_url.clone();
        req_base
            .set_host(Some(&vhost))
            .map_err(|_| SyncAdapterError::Unsupported)?;
        req_base.set_path("/");
        Ok((req_base, vhost, false, Vec::new()))
    }
}

/// 解析 `ListObjectsV2` 单页结果。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ListObjectsV2Page {
    pub keys: Vec<String>,
    pub common_prefixes: Vec<String>,
    pub is_truncated: bool,
    pub next_continuation_token: Option<String>,
}

/// 使用 `quick-xml 0.42` 严格流式解析 `ListObjectsV2` XML 响应体（闭环 `F-6`）。
///
/// - 上限 `4 MiB` / `50,000` 节点 / 深度 `16`；
/// - 无条件拒收 `Event::DocType` 与未知/非法 `Event::GeneralRef`；
/// - 分片文本跨 `Text` / `GeneralRef` / `CData` 累加至 `Event::End` 再校验/解析；
/// - 若 `IsTruncated == true` 但 `NextContinuationToken` 缺失或空 → 返回 `Err(Corrupt)`；
/// - `<Key>` 与 `<Prefix>` 必须以 `space_key_prefix` 开头，剥离后执行 `validate_rel_path`。
pub fn parse_list_objects_v2_xml(
    xml_bytes: &[u8],
    space_key_prefix: &str,
) -> Result<ListObjectsV2Page, SyncAdapterError> {
    if xml_bytes.len() > MAX_XML_BYTES {
        return Err(SyncAdapterError::Corrupt);
    }
    let mut reader = Reader::from_reader(xml_bytes);
    reader.config_mut().trim_text(false);
    let mut buf = Vec::new();
    let mut nodes: usize = 0;
    let mut depth: usize = 0;
    let mut stack: Vec<String> = Vec::new();
    let mut current_text = String::new();

    let mut saw_root = false;
    let mut saw_is_truncated = false;
    let mut keys = Vec::new();
    let mut common_prefixes = Vec::new();
    let mut is_truncated = false;
    let mut next_continuation_token: Option<String> = None;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::DocType(_)) => return Err(SyncAdapterError::Corrupt),
            Ok(Event::Start(e)) => {
                nodes += 1;
                depth += 1;
                if nodes > MAX_XML_NODES || depth > MAX_XML_DEPTH {
                    return Err(SyncAdapterError::Corrupt);
                }
                let local = xml_local_name(e.name().as_ref()).to_ascii_lowercase();
                // I-2: 强校验首个根元素必须为 ListBucketResult，防止 200 OK 返回 <Error> 或其它 XML 被误判为空列表。
                if depth == 1 {
                    if saw_root || local != "listbucketresult" {
                        return Err(SyncAdapterError::Corrupt);
                    }
                    saw_root = true;
                }
                stack.push(local);
                current_text.clear();
            }
            Ok(Event::Empty(e)) => {
                nodes += 1;
                if nodes > MAX_XML_NODES {
                    return Err(SyncAdapterError::Corrupt);
                }
                if depth == 0 {
                    // 自闭合根元素（如 <Empty/> 或无 <IsTruncated> 的 <ListBucketResult/>）一律拒收。
                    return Err(SyncAdapterError::Corrupt);
                }
                let _ = e;
            }
            Ok(Event::End(e)) => {
                let local = xml_local_name(e.name().as_ref()).to_ascii_lowercase();
                let parent = if stack.len() >= 2 {
                    Some(stack[stack.len() - 2].as_str())
                } else {
                    None
                };
                match (parent, local.as_str()) {
                    (Some("contents"), "key") => {
                        let raw_key = current_text.trim();
                        let rel = raw_key
                            .strip_prefix(space_key_prefix)
                            .ok_or(SyncAdapterError::Corrupt)?;
                        let _ = validate_rel_path(rel)?;
                        keys.push(rel.to_string());
                    }
                    (Some("commonprefixes"), "prefix") => {
                        let raw_prefix = current_text.trim();
                        let rel = raw_prefix
                            .strip_prefix(space_key_prefix)
                            .ok_or(SyncAdapterError::Corrupt)?;
                        let rel_no_slash = rel.strip_suffix('/').unwrap_or(rel);
                        let _ = validate_rel_path(rel_no_slash)?;
                        common_prefixes.push(rel_no_slash.to_string());
                    }
                    (Some("listbucketresult"), "istruncated") => {
                        saw_is_truncated = true;
                        match current_text.trim() {
                            "true" => is_truncated = true,
                            "false" => is_truncated = false,
                            _ => return Err(SyncAdapterError::Corrupt),
                        }
                    }
                    (Some("listbucketresult"), "nextcontinuationtoken") => {
                        let tok = current_text.trim();
                        if !tok.is_empty() {
                            if tok.bytes().any(|b| b < 0x20 || b == 0x7F) {
                                return Err(SyncAdapterError::Corrupt);
                            }
                            next_continuation_token = Some(tok.to_string());
                        }
                    }
                    _ => {}
                }
                current_text.clear();
                let _ = stack.pop();
                depth = depth.saturating_sub(1);
            }
            Ok(Event::Text(t)) => {
                current_text.push_str(t.as_ref());
            }
            Ok(Event::GeneralRef(ent)) => {
                let resolved = resolve_allowed_general_ref(&ent)?;
                current_text.push_str(&resolved);
            }
            Ok(Event::CData(c)) => {
                current_text.push_str(c.as_ref());
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(_) => return Err(SyncAdapterError::Corrupt),
        }
        buf.clear();
    }

    if !saw_root || !saw_is_truncated {
        return Err(SyncAdapterError::Corrupt);
    }
    if is_truncated && next_continuation_token.is_none() {
        return Err(SyncAdapterError::Corrupt);
    }

    Ok(ListObjectsV2Page {
        keys,
        common_prefixes,
        is_truncated,
        next_continuation_token,
    })
}

/// 严格解析 S3 `<Error><Code>` XML 响应体（闭环 `F-6`；零回显 `<Message>`/`<RequestId>`/`<HostId>`）。
pub fn parse_s3_error_code(xml_bytes: &[u8]) -> Result<Option<String>, SyncAdapterError> {
    if xml_bytes.len() > MAX_S3_ERROR_XML_BYTES {
        return Err(SyncAdapterError::Corrupt);
    }
    let mut reader = Reader::from_reader(xml_bytes);
    reader.config_mut().trim_text(false);
    let mut buf = Vec::new();
    let mut nodes: usize = 0;
    let mut depth: usize = 0;
    let mut stack: Vec<String> = Vec::new();
    let mut current_text = String::new();
    let mut code: Option<String> = None;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::DocType(_)) => return Err(SyncAdapterError::Corrupt),
            Ok(Event::Start(e)) => {
                nodes += 1;
                depth += 1;
                if nodes > MAX_S3_ERROR_XML_NODES || depth > MAX_XML_DEPTH {
                    return Err(SyncAdapterError::Corrupt);
                }
                let local = xml_local_name(e.name().as_ref()).to_ascii_lowercase();
                stack.push(local);
                current_text.clear();
            }
            Ok(Event::Empty(_)) => {
                nodes += 1;
                if nodes > MAX_S3_ERROR_XML_NODES {
                    return Err(SyncAdapterError::Corrupt);
                }
            }
            Ok(Event::End(e)) => {
                let local = xml_local_name(e.name().as_ref()).to_ascii_lowercase();
                let parent = if stack.len() >= 2 {
                    Some(stack[stack.len() - 2].as_str())
                } else {
                    None
                };
                if parent == Some("error") && local == "code" && code.is_none() {
                    let trimmed = current_text.trim();
                    if !trimmed.is_empty() && !trimmed.bytes().any(|b| b < 0x20 || b == 0x7F) {
                        code = Some(trimmed.to_string());
                    }
                }
                current_text.clear();
                let _ = stack.pop();
                depth = depth.saturating_sub(1);
            }
            Ok(Event::Text(t)) => {
                if stack.last().map(String::as_str) == Some("code") {
                    current_text.push_str(t.as_ref());
                }
            }
            Ok(Event::GeneralRef(ent)) => {
                let resolved = resolve_allowed_general_ref(&ent)?;
                if stack.last().map(String::as_str) == Some("code") {
                    current_text.push_str(&resolved);
                }
            }
            Ok(Event::CData(c)) => {
                if stack.last().map(String::as_str) == Some("code") {
                    current_text.push_str(c.as_ref());
                }
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(_) => return Err(SyncAdapterError::Corrupt),
        }
        buf.clear();
    }
    Ok(code)
}

/// 将 S3 `<Error><Code>` 映射为固定脱敏的 [`SyncAdapterError`]。
pub fn map_s3_error_code(code: &str, status: StatusCode) -> SyncAdapterError {
    match code {
        "AccessDenied" | "AllAccessDisabled" => SyncAdapterError::Permission,
        "SignatureDoesNotMatch"
        | "InvalidAccessKeyId"
        | "ExpiredToken"
        | "InvalidToken"
        | "TokenRefreshRequired"
        | "AccountProblem"
        | "InvalidSecurity"
        | "AuthorizationHeaderMalformed" => SyncAdapterError::Auth,
        "RequestTimeTooSkewed" => SyncAdapterError::ClockSkew,
        "NoSuchBucket" | "NoSuchKey" => SyncAdapterError::NotFound,
        "PreconditionFailed" | "ConditionalRequestConflict" | "OperationAborted" => {
            SyncAdapterError::Conflict
        }
        "SlowDown"
        | "Throttling"
        | "ThrottlingException"
        | "RequestLimitExceeded"
        | "ServiceUnavailable" => SyncAdapterError::RateLimited,
        "PermanentRedirect" | "TemporaryRedirect" | "NotImplemented" => {
            SyncAdapterError::Unsupported
        }
        _ => map_http_status(status),
    }
}

/// 从 `404` 响应区分 `NoSuchKey`/空体（`Ok(None)`）、`NoSuchBucket`/非 XML（`NotFound`）、超限/畸形 XML（`Corrupt`）。
async fn handle_get_manifest_404(resp: Response) -> Result<Option<RemoteBlob>, SyncAdapterError> {
    let is_xml_ct = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|s| s.to_ascii_lowercase().contains("xml"));
    let bytes = read_body_bounded(resp, MAX_S3_ERROR_XML_BYTES).await?;
    let first_non_ws = bytes.iter().copied().find(|b| !b.is_ascii_whitespace());
    if first_non_ws.is_none() {
        return Ok(None);
    }
    if is_xml_ct || first_non_ws == Some(b'<') {
        match parse_s3_error_code(&bytes)? {
            Some(code) if code == "NoSuchKey" => Ok(None),
            Some(code) if code == "NoSuchBucket" => Err(SyncAdapterError::NotFound),
            Some(code) => Err(map_s3_error_code(&code, StatusCode::NOT_FOUND)),
            None => Err(SyncAdapterError::NotFound),
        }
    } else {
        // 非空非 XML 体（例如代理纯文本 404），严禁误判 Ok(None)。
        Err(SyncAdapterError::NotFound)
    }
}

async fn map_error_response(resp: Response) -> SyncAdapterError {
    let status = resp.status();
    if status.is_redirection() {
        return SyncAdapterError::Unsupported;
    }
    let is_xml_ct = resp
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|s| s.to_ascii_lowercase().contains("xml"));
    let bytes = match read_body_bounded(resp, MAX_S3_ERROR_XML_BYTES).await {
        Ok(b) => b,
        Err(e) => return e,
    };
    let first_non_ws = bytes.iter().copied().find(|b| !b.is_ascii_whitespace());
    if first_non_ws.is_none() {
        return map_http_status(status);
    }
    if is_xml_ct || first_non_ws == Some(b'<') {
        match parse_s3_error_code(&bytes) {
            Ok(Some(code)) => map_s3_error_code(&code, status),
            Ok(None) => map_http_status(status),
            Err(e) => e,
        }
    } else {
        map_http_status(status)
    }
}

/// S3 兼容对象存储异步同步适配器。
pub struct S3Adapter {
    replica_id: String,
    fingerprint: String,
    base_url: Url,
    bucket_root_segments: Vec<String>,
    space_segments: Vec<String>,
    space_key_prefix: String,
    region: String,
    credentials: S3Credentials,
    client: Client,
    probe_timeout: Duration,
    supports_if_none_match: AtomicBool,
    supports_if_match: AtomicBool,
    supports_etag: AtomicBool,
}

impl std::fmt::Debug for S3Adapter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("S3Adapter")
            .field("replica_id", &self.replica_id)
            .field("fingerprint", &self.fingerprint)
            .field("region", &self.region)
            .field(
                "has_session_token",
                &self
                    .credentials
                    .session_token
                    .as_ref()
                    .is_some_and(|t| !t.is_empty()),
            )
            .field(
                "supports_if_none_match",
                &self.supports_if_none_match.load(Ordering::Relaxed),
            )
            .field(
                "supports_if_match",
                &self.supports_if_match.load(Ordering::Relaxed),
            )
            .finish()
    }
}

impl S3Adapter {
    /// 构建硬化后的 S3 适配器。
    pub async fn new(cfg: S3AdapterConfig) -> Result<Self, SyncAdapterError> {
        let region = validate_s3_region(&cfg.region)?;
        let bucket = validate_s3_bucket(&cfg.bucket, cfg.path_style)?;
        let prefix = normalize_path_prefix(&cfg.path_prefix)?;

        // 预检全部凭据字段（拒绝空必需项、控制字符、> 4096 B）。
        validate_s3_credential_field(&cfg.access_key_id, false)
            .map_err(|_| SyncAdapterError::Auth)?;
        validate_s3_credential_field(&cfg.secret_access_key, false)
            .map_err(|_| SyncAdapterError::Auth)?;
        let session_token = match cfg.session_token {
            Some(tok) => {
                validate_s3_credential_field(&tok, true).map_err(|_| SyncAdapterError::Auth)?;
                if tok.is_empty() { None } else { Some(tok) }
            }
            None => None,
        };

        let (base_url, clean_host, is_loopback_http, base_path_segments) = validate_s3_endpoint(
            &cfg.endpoint_url,
            &bucket,
            cfg.path_style,
            cfg.allow_insecure_http_loopback,
        )?;

        let request_timeout = cfg
            .request_timeout
            .unwrap_or_else(|| Duration::from_secs(REQUEST_TIMEOUT_SECS));
        let client =
            build_hardened_client(&base_url, &clean_host, is_loopback_http, request_timeout)
                .await?;

        let mut bucket_root_segments = base_path_segments;
        if cfg.path_style {
            bucket_root_segments.push(bucket.clone());
        }

        let mut space_segments = bucket_root_segments.clone();
        let mut space_key_prefix = String::new();
        if !prefix.is_empty() {
            for seg in prefix.split('/') {
                space_segments.push(seg.to_string());
                space_key_prefix.push_str(seg);
                space_key_prefix.push('/');
            }
        }
        let space_id_str = cfg.space_id.to_string();
        for seg in ["tktermial", "v1", "spaces", space_id_str.as_str()] {
            space_segments.push(seg.to_string());
            space_key_prefix.push_str(seg);
            space_key_prefix.push('/');
        }

        let fingerprint = canonical_s3_fingerprint(
            &cfg.endpoint_url,
            &region,
            &bucket,
            &prefix,
            cfg.path_style,
        );

        Ok(Self {
            replica_id: cfg.replica_id,
            fingerprint,
            base_url,
            bucket_root_segments,
            space_segments,
            space_key_prefix,
            region,
            credentials: S3Credentials {
                access_key_id: cfg.access_key_id,
                secret_access_key: cfg.secret_access_key,
                session_token,
            },
            client,
            probe_timeout: Duration::from_secs(PROBE_TIMEOUT_SECS),
            supports_if_none_match: AtomicBool::new(true),
            supports_if_match: AtomicBool::new(true),
            supports_etag: AtomicBool::new(true),
        })
    }

    /// 供测试或诊断查看 `If-None-Match: *` 独立能力位。
    pub fn supports_if_none_match(&self) -> bool {
        self.supports_if_none_match.load(Ordering::Relaxed)
    }

    /// 供测试或诊断查看 `If-Match` 独立能力位。
    pub fn supports_if_match(&self) -> bool {
        self.supports_if_match.load(Ordering::Relaxed)
    }

    fn space_object_segments(&self, rel_path: &str) -> Result<Vec<String>, SyncAdapterError> {
        let rel_segs = validate_rel_path(rel_path)?;
        let mut all = self.space_segments.clone();
        all.extend(rel_segs.into_iter().map(String::from));
        Ok(all)
    }

    async fn send_signed(
        &self,
        method: Method,
        raw_segments: &[String],
        query_params: &[(&str, &str)],
        extra_headers: &[(String, String)],
        body: Option<&[u8]>,
        timeout: Option<Duration>,
    ) -> Result<Response, SyncAdapterError> {
        let seg_refs: Vec<&str> = raw_segments.iter().map(String::as_str).collect();
        let canonical_uri = encode_sigv4_path(&seg_refs, false);
        let canonical_query = build_canonical_query_string(query_params);

        let mut url = self.base_url.clone();
        url.set_path(&canonical_uri);
        url.set_query(if canonical_query.is_empty() {
            None
        } else {
            Some(&canonical_query)
        });

        let host = canonical_host_header(&url)?;
        let amz_date = current_amz_date()?;
        let payload = body.unwrap_or(&[]);

        let sig = compute_sigv4_signature(
            method.as_str(),
            &canonical_uri,
            &canonical_query,
            &host,
            &self.region,
            S3_SERVICE_NAME,
            &amz_date,
            payload,
            extra_headers,
            &self.credentials.access_key_id,
            &self.credentials.secret_access_key,
            self.credentials.session_token.as_deref().map(String::as_str),
        )?;

        let mut headers = HeaderMap::new();
        headers.insert(
            header::HOST,
            HeaderValue::from_str(&sig.host).map_err(|_| SyncAdapterError::Unsupported)?,
        );
        headers.insert(
            HeaderName::from_static(X_AMZ_DATE),
            HeaderValue::from_str(&sig.amz_date).map_err(|_| SyncAdapterError::ClockSkew)?,
        );
        headers.insert(
            HeaderName::from_static(X_AMZ_CONTENT_SHA256),
            HeaderValue::from_str(&sig.payload_sha256).map_err(|_| SyncAdapterError::Corrupt)?,
        );
        if let Some(ref tok) = self.credentials.session_token
            && !tok.is_empty()
        {
            headers.insert(
                HeaderName::from_static(X_AMZ_SECURITY_TOKEN),
                HeaderValue::from_str(tok).map_err(|_| SyncAdapterError::Auth)?,
            );
        }
        for (k, v) in extra_headers {
            let hn = HeaderName::from_bytes(k.as_bytes()).map_err(|_| SyncAdapterError::Corrupt)?;
            let hv = HeaderValue::from_str(v).map_err(|_| SyncAdapterError::Corrupt)?;
            headers.insert(hn, hv);
        }
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_str(&sig.authorization).map_err(|_| SyncAdapterError::Auth)?,
        );

        let mut req = self.client.request(method, url).headers(headers);
        if let Some(t) = timeout {
            req = req.timeout(t);
        }
        if let Some(b) = body {
            req = req.body(b.to_vec());
        }
        let resp = req.send().await.map_err(|e| map_reqwest_error(&e))?;
        // D-2: 任意 3xx 重定向一律拒收，绝不转发 SigV4 凭据。
        if resp.status().is_redirection() {
            return Err(SyncAdapterError::Unsupported);
        }
        Ok(resp)
    }

    async fn list_objects_v2_all(
        &self,
        prefix: &str,
        delimiter: Option<&str>,
        initial_cursor: Option<String>,
    ) -> Result<(Vec<String>, Vec<String>), SyncAdapterError> {
        let rel_prefix = prefix
            .strip_prefix(&self.space_key_prefix)
            .ok_or(SyncAdapterError::Corrupt)?;

        let mut all_keys = Vec::new();
        let mut all_prefixes = Vec::new();
        let mut seen_tokens: BTreeSet<String> = BTreeSet::new();
        let mut continuation: Option<String> = None;

        if let Some(cur) = initial_cursor {
            let trimmed = cur.trim();
            if trimmed.is_empty() || trimmed.bytes().any(|b| b < 0x20 || b == 0x7F) {
                return Err(SyncAdapterError::Corrupt);
            }
            seen_tokens.insert(trimmed.to_string());
            continuation = Some(trimmed.to_string());
        }

        let max_keys_str = S3_LIST_MAX_KEYS.to_string();
        for _page_idx in 0..MAX_LIST_PAGES {
            let mut params = vec![
                ("list-type", "2"),
                ("max-keys", max_keys_str.as_str()),
                ("prefix", prefix),
            ];
            if let Some(d) = delimiter {
                params.push(("delimiter", d));
            }
            if let Some(ref tok) = continuation {
                params.push(("continuation-token", tok.as_str()));
            }
            let resp = self
                .send_signed(
                    Method::GET,
                    &self.bucket_root_segments,
                    &params,
                    &[],
                    None,
                    None,
                )
                .await?;
            if !resp.status().is_success() {
                return Err(map_error_response(resp).await);
            }
            let xml_bytes = read_body_bounded(resp, MAX_XML_BYTES).await?;
            let page = parse_list_objects_v2_xml(&xml_bytes, &self.space_key_prefix)?;
            // M-2: 强校验返回的 <Key> 与 <CommonPrefixes><Prefix> 均归属本次请求的 prefix。
            if !page.keys.iter().all(|k| k.starts_with(rel_prefix))
                || !page.common_prefixes.iter().all(|p| p.starts_with(rel_prefix))
            {
                return Err(SyncAdapterError::Corrupt);
            }
            all_keys.extend(page.keys);
            all_prefixes.extend(page.common_prefixes);

            if !page.is_truncated {
                return Ok((all_keys, all_prefixes));
            }
            let next_tok = page
                .next_continuation_token
                .ok_or(SyncAdapterError::Corrupt)?;
            if next_tok.trim().is_empty() || !seen_tokens.insert(next_tok.clone()) {
                return Err(SyncAdapterError::Corrupt);
            }
            continuation = Some(next_tok);
        }

        // 超过 MAX_LIST_PAGES 仍未结束：fail-closed 返回 Corrupt。
        Err(SyncAdapterError::Corrupt)
    }

    async fn get_manifest_object(
        &self,
        rel_path: &str,
        max_bytes: usize,
    ) -> Result<Option<RemoteBlob>, SyncAdapterError> {
        let segs = self.space_object_segments(rel_path)?;
        let resp = self
            .send_signed(Method::GET, &segs, &[], &[], None, None)
            .await?;
        let status = resp.status();
        if status == StatusCode::NOT_FOUND {
            return handle_get_manifest_404(resp).await;
        }
        if !status.is_success() {
            return Err(map_error_response(resp).await);
        }
        let etag = extract_etag(resp.headers());
        if etag.is_none() {
            self.supports_etag.store(false, Ordering::Relaxed);
        }
        let bytes = read_body_bounded(resp, max_bytes).await?;
        Ok(Some(RemoteBlob { bytes, etag }))
    }

    async fn put_manifest_object(
        &self,
        rel_path: &str,
        bytes: Vec<u8>,
        expected_etag: Option<String>,
        max_bytes: usize,
    ) -> Result<Option<String>, SyncAdapterError> {
        if bytes.len() > max_bytes {
            return Err(SyncAdapterError::Corrupt);
        }
        let segs = self.space_object_segments(rel_path)?;
        let mut extra_headers = vec![(
            String::from("content-type"),
            String::from("application/octet-stream"),
        )];
        let mut sent_if_match = false;
        if let Some(raw_etag) = expected_etag {
            // F-9: 拒发空/全空白或含控制字符的 If-Match。
            let trimmed = raw_etag.trim();
            if trimmed.is_empty() || trimmed.bytes().any(|b| b < 0x20 || b == 0x7F) {
                return Err(SyncAdapterError::Corrupt);
            }
            // F-1: 始终发送 If-Match，绝不受 put_record 501 影响。
            extra_headers.push((String::from("if-match"), trimmed.to_string()));
            sent_if_match = true;
        }

        let resp = self
            .send_signed(Method::PUT, &segs, &[], &extra_headers, Some(&bytes), None)
            .await?;
        let status = resp.status();
        if status.is_success() {
            return Ok(extract_etag(resp.headers()));
        }
        if sent_if_match && status == StatusCode::PRECONDITION_FAILED {
            return Err(SyncAdapterError::Conflict);
        }
        if sent_if_match && matches!(status, StatusCode::NOT_IMPLEMENTED | StatusCode::BAD_REQUEST) {
            // F-1: 仅关闭 supports_if_match 并 fail-closed，严禁静默无条件覆写。
            self.supports_if_match.store(false, Ordering::Relaxed);
            return Err(SyncAdapterError::Unsupported);
        }
        Err(map_error_response(resp).await)
    }

    fn current_capabilities(&self) -> ReplicaCapabilities {
        ReplicaCapabilities {
            supports_conditional_write: self.supports_if_none_match.load(Ordering::Relaxed)
                && self.supports_if_match.load(Ordering::Relaxed),
            supports_etag: self.supports_etag.load(Ordering::Relaxed),
            supports_pagination: true,
            supports_rate_limit_hint: true,
            supports_directory_listing: true,
            binary_safe: true,
            auth_schemes: vec![String::from("sigv4")],
        }
    }
}

impl SyncReplicaAdapter for S3Adapter {
    fn replica_id(&self) -> &str {
        &self.replica_id
    }

    fn replica_kind(&self) -> ReplicaKind {
        ReplicaKind::S3
    }

    fn replica_fingerprint(&self) -> &str {
        &self.fingerprint
    }

    fn probe_capabilities(&self) -> BoxFuture<'_, Result<ReplicaCapabilities, SyncAdapterError>> {
        Box::pin(async move {
            let resp = self
                .send_signed(
                    Method::HEAD,
                    &self.bucket_root_segments,
                    &[],
                    &[],
                    None,
                    Some(self.probe_timeout),
                )
                .await?;
            if !resp.status().is_success() {
                return Err(map_error_response(resp).await);
            }
            Ok(self.current_capabilities())
        })
    }

    fn test_connection(&self) -> BoxFuture<'_, Result<ReplicaProbeResult, SyncAdapterError>> {
        Box::pin(async move {
            // 严格只读：仅发签名 HEAD 桶根与 HEAD space.enc，零写入。
            let caps = self.probe_capabilities().await?;
            let space_segs = self.space_object_segments("space.enc")?;
            let resp = self
                .send_signed(
                    Method::HEAD,
                    &space_segs,
                    &[],
                    &[],
                    None,
                    Some(self.probe_timeout),
                )
                .await?;
            let has_space_manifest = match resp.status() {
                s if s.is_success() => true,
                StatusCode::NOT_FOUND => false,
                _ => return Err(map_error_response(resp).await),
            };
            Ok(ReplicaProbeResult {
                reachable: true,
                has_space_manifest,
                capabilities: caps,
            })
        })
    }

    fn get_space_manifest(&self) -> BoxFuture<'_, Result<Option<RemoteBlob>, SyncAdapterError>> {
        Box::pin(async move {
            self.get_manifest_object("space.enc", MAX_MAN_ENVELOPE_BYTES)
                .await
        })
    }

    fn put_space_manifest(
        &self,
        bytes: Vec<u8>,
        expected_etag: Option<String>,
    ) -> BoxFuture<'_, Result<Option<String>, SyncAdapterError>> {
        Box::pin(async move {
            self.put_manifest_object("space.enc", bytes, expected_etag, MAX_MAN_ENVELOPE_BYTES)
                .await
        })
    }

    fn list_device_ids(&self) -> BoxFuture<'_, Result<Vec<DeviceId>, SyncAdapterError>> {
        Box::pin(async move {
            let prefix = format!("{}devices/", self.space_key_prefix);
            let (_keys, common_prefixes) = self
                .list_objects_v2_all(&prefix, Some("/"), None)
                .await?;
            let mut ids = Vec::new();
            for rel in common_prefixes {
                let Some(rest) = rel.strip_prefix("devices/") else {
                    continue;
                };
                let trimmed = rest.trim_matches('/');
                if trimmed.is_empty() || trimmed.contains('/') {
                    continue;
                }
                // M-4: 对齐 webdav.rs:1248-1261 的 UUID 解析；S3 进一步收紧为规范小写连字符形式。
                if let Ok(id) = Uuid::parse_str(trimmed)
                    && id.to_string() == trimmed
                {
                    ids.push(id);
                }
            }
            ids.sort();
            ids.dedup();
            Ok(ids)
        })
    }

    fn get_device_manifest(
        &self,
        device_id: DeviceId,
    ) -> BoxFuture<'_, Result<Option<RemoteBlob>, SyncAdapterError>> {
        Box::pin(async move {
            let rel = format!("devices/{device_id}/manifest.enc");
            self.get_manifest_object(&rel, MAX_DEV_MANIFEST_BYTES).await
        })
    }

    fn put_device_manifest(
        &self,
        device_id: DeviceId,
        bytes: Vec<u8>,
        expected_etag: Option<String>,
    ) -> BoxFuture<'_, Result<Option<String>, SyncAdapterError>> {
        Box::pin(async move {
            let rel = format!("devices/{device_id}/manifest.enc");
            self.put_manifest_object(&rel, bytes, expected_etag, MAX_DEV_MANIFEST_BYTES)
                .await
        })
    }

    fn list_records(
        &self,
        kind: RecordKind,
        shard: Option<u8>,
        cursor: Option<String>,
    ) -> BoxFuture<'_, Result<RecordListPage, SyncAdapterError>> {
        Box::pin(async move {
            let kind_seg = crate::sync::engine::record_kind_path_segment(kind);
            let prefix = match shard {
                Some(s) => format!("{}records/{kind_seg}/{s:02x}/", self.space_key_prefix),
                None => format!("{}records/{kind_seg}/", self.space_key_prefix),
            };
            let (keys, _common_prefixes) = self
                .list_objects_v2_all(&prefix, None, cursor)
                .await?;
            let paths = keys.into_iter().filter(|p| p.ends_with(".enc")).collect();
            Ok(RecordListPage {
                paths,
                next_cursor: None,
            })
        })
    }

    fn get_record(&self, rel_path: String) -> BoxFuture<'_, Result<RemoteBlob, SyncAdapterError>> {
        Box::pin(async move {
            let segs = self.space_object_segments(&rel_path)?;
            let resp = self
                .send_signed(Method::GET, &segs, &[], &[], None, None)
                .await?;
            if !resp.status().is_success() {
                return Err(map_error_response(resp).await);
            }
            let etag = extract_etag(resp.headers());
            let bytes = read_body_bounded(resp, MAX_RECORD_ENVELOPE_BYTES).await?;
            Ok(RemoteBlob { bytes, etag })
        })
    }

    fn put_record(
        &self,
        rel_path: String,
        bytes: Vec<u8>,
        if_none_match_star: bool,
    ) -> BoxFuture<'_, Result<Option<String>, SyncAdapterError>> {
        Box::pin(async move {
            if bytes.len() > MAX_RECORD_ENVELOPE_BYTES {
                return Err(SyncAdapterError::Corrupt);
            }
            let segs = self.space_object_segments(&rel_path)?;
            let use_if_none_match =
                if_none_match_star && self.supports_if_none_match.load(Ordering::Relaxed);
            let mut extra_headers = vec![(
                String::from("content-type"),
                String::from("application/octet-stream"),
            )];
            if use_if_none_match {
                extra_headers.push((String::from("if-none-match"), String::from("*")));
            }
            let resp = self
                .send_signed(Method::PUT, &segs, &[], &extra_headers, Some(&bytes), None)
                .await?;
            let status = resp.status();
            if status.is_success() {
                return Ok(extract_etag(resp.headers()));
            }
            if use_if_none_match && status == StatusCode::PRECONDITION_FAILED {
                return Ok(None);
            }
            // F-1: put_record 遇 501 仅关闭 supports_if_none_match，绝不触碰 supports_if_match！
            if use_if_none_match && status == StatusCode::NOT_IMPLEMENTED {
                self.supports_if_none_match.store(false, Ordering::Relaxed);
                let fallback_headers = vec![(
                    String::from("content-type"),
                    String::from("application/octet-stream"),
                )];
                let resp2 = self
                    .send_signed(
                        Method::PUT,
                        &segs,
                        &[],
                        &fallback_headers,
                        Some(&bytes),
                        None,
                    )
                    .await?;
                if resp2.status().is_success() {
                    return Ok(extract_etag(resp2.headers()));
                }
                return Err(map_error_response(resp2).await);
            }
            Err(map_error_response(resp).await)
        })
    }

    fn delete_object(&self, rel_path: String) -> BoxFuture<'_, Result<(), SyncAdapterError>> {
        Box::pin(async move {
            let segs = self.space_object_segments(&rel_path)?;
            let resp = self
                .send_signed(Method::DELETE, &segs, &[], &[], None, None)
                .await?;
            let status = resp.status();
            if status.is_success() {
                return Ok(());
            }
            if status == StatusCode::NOT_FOUND {
                // M-1: 复用 handle_get_manifest_404 同等严格边界（空体/NoSuchKey -> Ok(())；非空非 XML/NoSuchBucket -> NotFound；超限/畸形 XML -> Corrupt）。
                return match handle_get_manifest_404(resp).await {
                    Ok(_) => Ok(()),
                    Err(e) => Err(e),
                };
            }
            Err(map_error_response(resp).await)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const AWS_TEST_AK: &str = "AKIAIOSFODNN7EXAMPLE";
    const AWS_TEST_SK: &str = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
    const AWS_TEST_DATE: &str = "20130524T000000Z";

    #[test]
    fn aws_official_sigv4_get_object_vector() {
        let sig = compute_sigv4_signature(
            "GET",
            "/test.txt",
            "",
            "examplebucket.s3.amazonaws.com",
            "us-east-1",
            "s3",
            AWS_TEST_DATE,
            b"",
            &[(String::from("Range"), String::from("bytes=0-9"))],
            AWS_TEST_AK,
            AWS_TEST_SK,
            None,
        )
        .expect("sig ok");
        assert_eq!(
            sig.canonical_request,
            "GET\n\
/test.txt\n\
\n\
host:examplebucket.s3.amazonaws.com\n\
range:bytes=0-9\n\
x-amz-content-sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855\n\
x-amz-date:20130524T000000Z\n\
\n\
host;range;x-amz-content-sha256;x-amz-date\n\
e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sig.string_to_sign,
            "AWS4-HMAC-SHA256\n\
20130524T000000Z\n\
20130524/us-east-1/s3/aws4_request\n\
7344ae5b7ee6c3e7e6b0fe0640412a37625d1fbfff95c48bbb2dc43964946972"
        );
        assert_eq!(
            sig.signature,
            "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"
        );
    }

    #[test]
    fn aws_official_sigv4_put_object_vector() {
        let canonical_uri = encode_sigv4_path(&["test$file.text"], false);
        assert_eq!(canonical_uri, "/test%24file.text");
        let sig = compute_sigv4_signature(
            "PUT",
            &canonical_uri,
            "",
            "examplebucket.s3.amazonaws.com",
            "us-east-1",
            "s3",
            AWS_TEST_DATE,
            b"Welcome to Amazon S3.",
            &[
                (
                    String::from("Date"),
                    String::from("Fri, 24 May 2013 00:00:00 GMT"),
                ),
                (
                    String::from("x-amz-storage-class"),
                    String::from("REDUCED_REDUNDANCY"),
                ),
            ],
            AWS_TEST_AK,
            AWS_TEST_SK,
            None,
        )
        .expect("sig ok");
        assert_eq!(
            sig.payload_sha256,
            "44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072"
        );
        assert_eq!(
            sig.signature,
            "98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd"
        );
    }

    #[test]
    fn aws_official_sigv4_list_objects_query_vector() {
        let qs = build_canonical_query_string(&[("prefix", "J"), ("max-keys", "2")]);
        assert_eq!(qs, "max-keys=2&prefix=J");
        let sig = compute_sigv4_signature(
            "GET",
            "/",
            &qs,
            "examplebucket.s3.amazonaws.com",
            "us-east-1",
            "s3",
            AWS_TEST_DATE,
            b"",
            &[],
            AWS_TEST_AK,
            AWS_TEST_SK,
            None,
        )
        .expect("sig ok");
        assert_eq!(
            sig.signature,
            "34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7"
        );
    }

    #[test]
    fn sigv4_encoding_host_header_region_and_session_token_edge_cases() {
        // 单次 unreserved 编码（空格->%20 绝非 +，!*'() 全编码），且 url.set_path 不二次编码。
        assert_eq!(
            sigv4_uri_encode("a b/!*'()~-_.中文", true),
            "a%20b%2F%21%2A%27%28%29~-_.%E4%B8%AD%E6%96%87"
        );
        let encoded_path = encode_sigv4_path(&["minio", "s3", "my bucket", "a!*'()b"], false);
        assert_eq!(encoded_path, "/minio/s3/my%20bucket/a%21%2A%27%28%29b");
        let mut u = Url::parse("http://127.0.0.1:9000").unwrap();
        u.set_path(&encoded_path);
        assert_eq!(u.path(), encoded_path);

        // 查询串禁止 '+' 并按编码后字节序排序。
        let qs = build_canonical_query_string(&[("prefix", "a b/c"), ("list-type", "2")]);
        assert_eq!(qs, "list-type=2&prefix=a%20b%2Fc");
        u.set_query(Some(&qs));
        assert_eq!(u.query(), Some(qs.as_str()));

        // Host 头归一化：去默认端口、保留非默认端口、剥离 FQDN 尾点、保留 IPv6 []。
        assert_eq!(
            canonical_host_header(&Url::parse("https://S3.EXAMPLE.COM.:443/").unwrap()).unwrap(),
            "s3.example.com"
        );
        assert_eq!(
            canonical_host_header(&Url::parse("http://localhost.:80/").unwrap()).unwrap(),
            "localhost"
        );
        assert_eq!(
            canonical_host_header(&Url::parse("http://127.0.0.1:9000/").unwrap()).unwrap(),
            "127.0.0.1:9000"
        );
        assert_eq!(
            canonical_host_header(&Url::parse("http://[::1]:9000/").unwrap()).unwrap(),
            "[::1]:9000"
        );

        // region 大写归一化与 session token 纳入签名。
        let norm_region = validate_s3_region(" US-West-2 ").unwrap();
        assert_eq!(norm_region, "us-west-2");
        let sig = compute_sigv4_signature(
            "GET",
            &encoded_path,
            &qs,
            "127.0.0.1:9000",
            &norm_region,
            "s3",
            AWS_TEST_DATE,
            b"",
            &[],
            AWS_TEST_AK,
            AWS_TEST_SK,
            Some("TOKEN-XYZ-123"),
        )
        .expect("sig with session token");
        assert!(sig.canonical_request.contains("x-amz-security-token:TOKEN-XYZ-123\n"));
        assert!(sig.authorization.contains("x-amz-security-token"));
        assert!(sig.authorization.contains("us-west-2/s3/aws4_request"));

        // I-1: SigV4Signature Debug 必须完全脱敏 AK/SK/SessionToken 与 Signature=。
        let sig_dbg = format!("{sig:?}");
        assert!(!sig_dbg.contains(AWS_TEST_AK));
        assert!(!sig_dbg.contains(AWS_TEST_SK));
        assert!(!sig_dbg.contains("TOKEN-XYZ-123"));
        assert!(!sig_dbg.contains("Signature="));
        assert!(sig_dbg.contains("<redacted>"));

        // M-3: 重复小写 extra header key 必须被拒收，避免签名与实际发包 header 不一致。
        assert_eq!(
            compute_sigv4_signature(
                "GET",
                "/",
                "",
                "example.com",
                "us-east-1",
                "s3",
                AWS_TEST_DATE,
                b"",
                &[
                    (String::from("x-custom-hdr"), String::from("a")),
                    (String::from("X-Custom-Hdr"), String::from("b")),
                ],
                AWS_TEST_AK,
                AWS_TEST_SK,
                None,
            )
            .unwrap_err(),
            SyncAdapterError::Corrupt
        );

        // 含控制字符的凭据字段在签名前即被拒收。
        assert_eq!(
            compute_sigv4_signature(
                "GET",
                "/",
                "",
                "example.com",
                "us-east-1",
                "s3",
                AWS_TEST_DATE,
                b"",
                &[],
                "AK\r\nBAD",
                AWS_TEST_SK,
                None,
            )
            .unwrap_err(),
            SyncAdapterError::Auth
        );
    }

    #[test]
    fn amz_date_formatting_without_chrono() {
        assert_eq!(format_amz_date_unix_secs(0).unwrap(), "19700101T000000Z");
        assert_eq!(
            format_amz_date_unix_secs(1_369_353_600).unwrap(),
            "20130524T000000Z"
        );
        // 世纪闰年 2000-02-29 00:00:00 UTC 与常规闰年 2024-02-29 23:59:59 UTC
        assert_eq!(
            format_amz_date_unix_secs(951_782_400).unwrap(),
            "20000229T000000Z"
        );
        assert_eq!(
            format_amz_date_unix_secs(1_709_251_199).unwrap(),
            "20240229T235959Z"
        );
        assert_eq!(
            format_amz_date_unix_secs(u64::MAX).unwrap_err(),
            SyncAdapterError::ClockSkew
        );
        assert!(current_amz_date().is_ok());
    }

    #[test]
    fn s3_bucket_region_and_endpoint_policy() {
        // Region 校验与小写归一化。
        assert_eq!(validate_s3_region("Auto").unwrap(), "auto");
        assert_eq!(validate_s3_region("AP-Northeast-1").unwrap(), "ap-northeast-1");
        for bad_region in ["", "  ", "-us", "us-", "us_east_1", "us east", &"a".repeat(65)] {
            assert!(validate_s3_region(bad_region).is_err(), "bad region: {bad_region}");
        }

        // Bucket 校验。
        assert_eq!(validate_s3_bucket("my-bucket-1", false).unwrap(), "my-bucket-1");
        assert!(bucket_contains_dot("my.dotted.bucket"));
        assert!(!bucket_contains_dot("my-bucket-1"));
        assert_eq!(validate_s3_bucket("My_Bucket_1", true).unwrap(), "My_Bucket_1");
        for bad_vhost in ["MyBucket", "my_bucket", "ab", "127.0.0.1", "a..b", "a-.b", "a/b", "a%2fb"] {
            assert!(validate_s3_bucket(bad_vhost, false).is_err(), "bad vhost bucket: {bad_vhost}");
        }

        // 回环 HTTP 必须 path_style=true。
        assert_eq!(
            validate_s3_endpoint("http://127.0.0.1:9000", "my-bucket", false, true).unwrap_err(),
            SyncAdapterError::Unsupported
        );
        // 公网/私网 HTTP 及 0.0.0.0 拒收。
        assert_eq!(
            validate_s3_endpoint("http://s3.amazonaws.com", "my-bucket", false, true).unwrap_err(),
            SyncAdapterError::Tls
        );
        assert_eq!(
            validate_s3_endpoint("http://0.0.0.0:9000", "my-bucket", true, true).unwrap_err(),
            SyncAdapterError::Unsupported
        );
        // virtual_hosted_style 同时拒绝 IPv4 与 IPv6 字面量。
        assert_eq!(
            validate_s3_endpoint("https://192.0.2.10:9000", "my-bucket", false, false).unwrap_err(),
            SyncAdapterError::Unsupported
        );
        assert_eq!(
            validate_s3_endpoint("https://[2001:db8::1]:9000", "my-bucket", false, false).unwrap_err(),
            SyncAdapterError::Unsupported
        );
        // virtual_hosted_style 拒绝非空 base_url.path()。
        assert_eq!(
            validate_s3_endpoint("https://s3.us-east-1.amazonaws.com/sub", "my-bucket", false, false)
                .unwrap_err(),
            SyncAdapterError::Unsupported
        );
        // path_style 纳入非空 base_url.path()。
        let (_, _, is_lo, base_segs) =
            validate_s3_endpoint("http://127.0.0.1:9000/minio/s3/", "my-bucket", true, true)
                .expect("path style base path ok");
        assert!(is_lo);
        assert_eq!(base_segs, vec![String::from("minio"), String::from("s3")]);
        // virtual_hosted_style 正确拼装主机。
        let (vhost_url, vhost, _, segs) =
            validate_s3_endpoint("https://s3.us-east-1.amazonaws.com", "my-bucket", false, false)
                .expect("vhost ok");
        assert_eq!(vhost, "my-bucket.s3.us-east-1.amazonaws.com");
        assert_eq!(vhost_url.host_str(), Some("my-bucket.s3.us-east-1.amazonaws.com"));
        assert!(segs.is_empty());
    }

    #[test]
    fn list_objects_v2_and_error_xml_strict_parsing() {
        let prefix = "tk/tktermial/v1/spaces/11111111-1111-4111-8111-111111111111/";

        // 分片文本跨 Text / GeneralRef / CData 累加至 Event::End。
        let chunked = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
            <ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
              <IsTruncated>tr<![CDATA[u]]>e</IsTruncated>
              <NextContinuationToken>tok&#45;<![CDATA[1]]></NextContinuationToken>
              <Contents><Key>{prefix}records/bookmark/&#x30;0/a.enc</Key></Contents>
              <CommonPrefixes><Prefix>{prefix}devices/22222222-2222-4222-8222-222222222222/</Prefix></CommonPrefixes>
            </ListBucketResult>"#
        );
        let page = parse_list_objects_v2_xml(chunked.as_bytes(), prefix).expect("chunked ok");
        assert!(page.is_truncated);
        assert_eq!(page.next_continuation_token.as_deref(), Some("tok-1"));
        assert_eq!(page.keys, vec![String::from("records/bookmark/00/a.enc")]);
        assert_eq!(
            page.common_prefixes,
            vec![String::from("devices/22222222-2222-4222-8222-222222222222")]
        );

        // I-2: 200 OK 返回 <Error>、<Empty/>、或缺少 <IsTruncated> 的 <ListBucketResult> 必须返 Corrupt。
        assert_eq!(
            parse_list_objects_v2_xml(
                br#"<Error><Code>AccessDenied</Code><Message>denied</Message></Error>"#,
                prefix
            ),
            Err(SyncAdapterError::Corrupt)
        );
        assert_eq!(
            parse_list_objects_v2_xml(br#"<Empty/>"#, prefix),
            Err(SyncAdapterError::Corrupt)
        );
        assert_eq!(
            parse_list_objects_v2_xml(br#"<ListBucketResult/>"#, prefix),
            Err(SyncAdapterError::Corrupt)
        );
        assert_eq!(
            parse_list_objects_v2_xml(
                format!(
                    r#"<ListBucketResult><Contents><Key>{prefix}records/bookmark/00/a.enc</Key></Contents></ListBucketResult>"#
                )
                .as_bytes(),
                prefix
            ),
            Err(SyncAdapterError::Corrupt)
        );

        // IsTruncated=true 缺/空 NextContinuationToken 必报 Corrupt。
        let missing_tok = r#"<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>"#;
        assert_eq!(
            parse_list_objects_v2_xml(missing_tok.as_bytes(), prefix),
            Err(SyncAdapterError::Corrupt)
        );
        let empty_tok = r#"<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>   </NextContinuationToken></ListBucketResult>"#;
        assert_eq!(
            parse_list_objects_v2_xml(empty_tok.as_bytes(), prefix),
            Err(SyncAdapterError::Corrupt)
        );

        // 拒绝 DocType 与未知实体与越界 Key。
        let doctype = r#"<!DOCTYPE x><ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>"#;
        assert_eq!(
            parse_list_objects_v2_xml(doctype.as_bytes(), prefix),
            Err(SyncAdapterError::Corrupt)
        );
        let bad_ent = r#"<ListBucketResult><IsTruncated>&xxe;</IsTruncated></ListBucketResult>"#;
        assert_eq!(
            parse_list_objects_v2_xml(bad_ent.as_bytes(), prefix),
            Err(SyncAdapterError::Corrupt)
        );
        let bad_key = format!(
            r#"<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>{prefix}records/../evil.enc</Key></Contents></ListBucketResult>"#
        );
        assert_eq!(
            parse_list_objects_v2_xml(bad_key.as_bytes(), prefix),
            Err(SyncAdapterError::Corrupt)
        );

        // <Error> XML 严格防护与错误码映射（零回显 Message/RequestId/HostId）。
        let err_xml = r#"<Error><Code>RequestTimeTooSkewed</Code><Message>secret-bucket-detail</Message><RequestId>req-1</RequestId><HostId>host-1</HostId></Error>"#;
        let code = parse_s3_error_code(err_xml.as_bytes()).unwrap().unwrap();
        assert_eq!(code, "RequestTimeTooSkewed");
        let mapped = map_s3_error_code(&code, StatusCode::FORBIDDEN);
        assert_eq!(mapped, SyncAdapterError::ClockSkew);
        assert!(!mapped.to_string().contains("secret-bucket-detail"));

        assert_eq!(
            parse_s3_error_code(br#"<!DOCTYPE err><Error><Code>AccessDenied</Code></Error>"#),
            Err(SyncAdapterError::Corrupt)
        );
        assert_eq!(
            parse_s3_error_code(br#"<Error><Code>&xxe;</Code></Error>"#),
            Err(SyncAdapterError::Corrupt)
        );
        let big_err = format!("<Error><Message>{}</Message></Error>", "x".repeat(MAX_S3_ERROR_XML_BYTES));
        assert_eq!(
            parse_s3_error_code(big_err.as_bytes()),
            Err(SyncAdapterError::Corrupt)
        );

        assert_eq!(
            map_s3_error_code("AccessDenied", StatusCode::FORBIDDEN),
            SyncAdapterError::Permission
        );
        assert_eq!(
            map_s3_error_code("SignatureDoesNotMatch", StatusCode::FORBIDDEN),
            SyncAdapterError::Auth
        );
        assert_eq!(
            map_s3_error_code("ExpiredToken", StatusCode::BAD_REQUEST),
            SyncAdapterError::Auth
        );
        assert_eq!(
            map_s3_error_code("NoSuchBucket", StatusCode::NOT_FOUND),
            SyncAdapterError::NotFound
        );
        assert_eq!(
            map_s3_error_code("PreconditionFailed", StatusCode::PRECONDITION_FAILED),
            SyncAdapterError::Conflict
        );
        assert_eq!(
            map_s3_error_code("SlowDown", StatusCode::SERVICE_UNAVAILABLE),
            SyncAdapterError::RateLimited
        );
        assert_eq!(
            map_s3_error_code("PermanentRedirect", StatusCode::MOVED_PERMANENTLY),
            SyncAdapterError::Unsupported
        );
    }
}
