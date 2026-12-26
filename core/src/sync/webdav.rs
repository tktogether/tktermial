//! Phase 2a WebDAV 异步同步适配器。
//!
//! 安全边界（严格落实 Rev.2 §5）：
//! - 默认强制 `https://` 与系统根证书校验（绝不提供跳过 TLS 校验开关）；
//! - 仅当 `allow_insecure_http_loopback == true` 且归一化主机严格为 `127.0.0.1` / `::1` / `localhost`
//!   时放行明文 `http://`；`localhost`/`localhost.` 先做 DNS 解析断言全部 IP 满足 `is_loopback()`，
//!   再经 `ClientBuilder::resolve_to_addrs` 锁定已校验地址（传与 `url.host_str()` 一致的主机名）并
//!   附加 `.no_proxy()` 防止系统代理劫持回环请求；
//! - `WebDavAdapter::build_client` 幂等调用 `rustls::crypto::ring::default_provider().install_default()`；
//! - `redirect::Policy::none()` 手工受限重定向（最多 3 次、禁跨源、禁 HTTPS→HTTP、禁 `303` 改
//!   `PUT`/`PROPFIND`/`MKCOL` 为 `GET`、校验 `Location` 无控制字符/穿越/双重编码且在空间前缀内、
//!   同源跳转后 Digest 必须按最终 URI 重算）；
//! - RFC 7616 Digest Auth（`SHA-256`/`SHA-256-sess`/`MD5`/`MD5-sess`；`md5` **仅限 HTTP Digest 兼容**）；
//!   禁 `qop=auth-int`、禁 `digest` 降级 `Basic`、`WWW-Authenticate` 限长 `4 KiB` / 16 参数 / 禁重复 / 禁 CR/LF；
//! - 流式 `response.chunk().await` 限流读取；`quick-xml 0.42` 严格流式解析无条件拒收全部 `Event::DocType`
//!   与未知/自定义 `Event::GeneralRef`；`<D:href>` 解码防双重编码、`%2f`/`%5c`/`%00`/`\`/`..`/`.`/禁用字符并强校验空间前缀。

use std::collections::BTreeMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use percent_encoding::{AsciiSet, CONTROLS, percent_decode_str, utf8_percent_encode};
use quick_xml::Reader;
use quick_xml::events::Event;
use reqwest::header::{self, HeaderMap, HeaderValue};
use reqwest::{Client, Method, Response, StatusCode, Url, redirect};
use ring::rand::{SecureRandom, SystemRandom};
use sha2::{Digest, Sha256};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::fs_guard;
use crate::sync::crypto::MAX_DEV_MANIFEST_BYTES;
use crate::sync::model::{DeviceId, MAX_MAN_ENVELOPE_BYTES, RecordKind};
use crate::sync::replicas::{ReplicaAuthMode, ReplicaCredentials, compute_replica_fingerprint};
use crate::sync::scheduler::{
    BoxFuture, RecordListPage, RemoteBlob, ReplicaCapabilities, ReplicaKind, ReplicaProbeResult,
    SyncAdapterError, SyncReplicaAdapter,
};

/// 连接超时（秒）。
pub const WEBDAV_CONNECT_TIMEOUT_SECS: u64 = 10;
/// 单请求超时（秒）。
pub const WEBDAV_REQUEST_TIMEOUT_SECS: u64 = 30;
/// `test_connection` 总超时（秒）。
pub const WEBDAV_PROBE_TIMEOUT_SECS: u64 = 15;
/// 手工重定向最大跳数。
pub const WEBDAV_MAX_REDIRECTS: usize = 3;
/// `WWW-Authenticate` 响应头长度硬上限（4 KiB）。
pub const MAX_WWW_AUTH_HEADER_BYTES: usize = 4 * 1024;
/// `WWW-Authenticate` 参数个数硬上限。
pub const MAX_WWW_AUTH_PARAMS: usize = 16;
/// `Retry-After` 最大截断秒数。
pub const MAX_RETRY_AFTER_SECS: u64 = 300;
/// `PROPFIND` XML 响应体硬上限（4 MiB）。
pub const MAX_PROPFIND_XML_BYTES: usize = 4 * 1024 * 1024;
/// `PROPFIND` XML 最大节点数。
pub const MAX_PROPFIND_XML_NODES: usize = 50_000;
/// `PROPFIND` XML 最大嵌套深度。
pub const MAX_PROPFIND_XML_DEPTH: usize = 16;
/// `TKREC1\0\0` 记录密文硬上限（16 MiB）。
pub const MAX_RECORD_ENVELOPE_BYTES: usize = 16 * 1024 * 1024;

/// RFC 3986 路径段安全编码集（保留 unreserved 字符）。
const PATH_SEGMENT_ENCODE_SET: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'#')
    .add(b'%')
    .add(b'<')
    .add(b'>')
    .add(b'?')
    .add(b'`')
    .add(b'{')
    .add(b'}')
    .add(b'/')
    .add(b'\\')
    .add(b':')
    .add(b'@');

/// 幂等安装 `rustls` `ring` CryptoProvider（`reqwest` `rustls-no-provider` 必需）。
pub fn ensure_rustls_ring_provider() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

/// WebDAV 适配器构建参数（秘密字段以 `Zeroizing` 包裹且 `Debug` 脱敏）。
#[derive(Clone)]
pub struct WebDavAdapterConfig {
    pub replica_id: String,
    pub endpoint_url: String,
    pub path_prefix: String,
    pub space_id: Uuid,
    pub auth_mode: ReplicaAuthMode,
    pub credentials: Option<ReplicaCredentials>,
    pub allow_insecure_http_loopback: bool,
    pub request_timeout: Option<Duration>,
}

impl std::fmt::Debug for WebDavAdapterConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WebDavAdapterConfig")
            .field("replica_id", &self.replica_id)
            .field("auth_mode", &self.auth_mode)
            .field("has_credentials", &self.credentials.is_some())
            .field("allow_insecure_http_loopback", &self.allow_insecure_http_loopback)
            .finish()
    }
}

/// 剥离 IPv6 方括号与 FQDN 尾部点号，用于严格回环主机白名单判定。
fn normalize_host_for_policy(host: &str) -> String {
    let unbracketed = host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host);
    unbracketed.trim_end_matches('.').to_ascii_lowercase()
}

/// 判断归一化主机是否属于允许的本机回环白名单。
fn is_allowed_loopback_host(normalized_host: &str) -> bool {
    matches!(normalized_host, "127.0.0.1" | "::1" | "localhost")
}

/// 归一化并严格校验用户路径前缀（拒绝 `..`/`.`/空段/`\`/`%`/控制与 Bidi 字符）。
pub fn normalize_path_prefix(raw: &str) -> Result<String, SyncAdapterError> {
    if raw.is_empty() {
        return Ok(String::new());
    }
    if fs_guard::has_forbidden_path_chars(raw) || raw.contains('\\') || raw.contains('%') {
        return Err(SyncAdapterError::Unsupported);
    }
    let trimmed = raw.trim_matches('/');
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    let mut parts = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." || seg.contains('\0') {
            return Err(SyncAdapterError::Unsupported);
        }
        parts.push(seg);
    }
    Ok(parts.join("/"))
}

/// 解析与校验 WebDAV endpoint URL，返回 `(base_url, normalized_host, is_loopback_http)`。
pub fn validate_endpoint_url(
    raw_url: &str,
    allow_insecure_http_loopback: bool,
) -> Result<(Url, String, bool), SyncAdapterError> {
    if raw_url.trim().is_empty() || raw_url.chars().any(|c| c.is_ascii_control()) {
        return Err(SyncAdapterError::Unsupported);
    }
    let url = Url::parse(raw_url.trim()).map_err(|_| SyncAdapterError::Unsupported)?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err(SyncAdapterError::Unsupported);
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err(SyncAdapterError::Unsupported);
    }
    let host_raw = url.host_str().ok_or(SyncAdapterError::Unsupported)?;
    if host_raw.is_empty() {
        return Err(SyncAdapterError::Unsupported);
    }
    let normalized_host = normalize_host_for_policy(host_raw);
    if normalized_host == "0.0.0.0" {
        return Err(SyncAdapterError::Unsupported);
    }
    match url.scheme() {
        "https" => Ok((url, normalized_host, false)),
        "http" => {
            if !allow_insecure_http_loopback || !is_allowed_loopback_host(&normalized_host) {
                return Err(SyncAdapterError::Tls);
            }
            Ok((url, normalized_host, true))
        }
        _ => Err(SyncAdapterError::Unsupported),
    }
}

/// 提取 URL 的规范源元组 `(scheme, normalized_host, effective_port)`。
fn url_origin(url: &Url) -> Option<(String, String, u16)> {
    let host = normalize_host_for_policy(url.host_str()?);
    let port = url.port_or_known_default()?;
    Some((url.scheme().to_ascii_lowercase(), host, port))
}

/// 将 `host`（如 `localhost` / `localhost.`）解析并验证全部返回 IP 均满足 `is_loopback()`。
async fn resolve_verified_loopback_addrs(
    clean_host: &str,
    port: u16,
) -> Result<Vec<SocketAddr>, SyncAdapterError> {
    if let Ok(ip) = clean_host.parse::<IpAddr>() {
        if !ip.is_loopback() {
            return Err(SyncAdapterError::Tls);
        }
        return Ok(vec![SocketAddr::new(ip, port)]);
    }
    let lookup = tokio::net::lookup_host((clean_host, port))
        .await
        .map_err(|_| SyncAdapterError::Network)?;
    let addrs: Vec<SocketAddr> = lookup.collect();
    if addrs.is_empty() {
        return Err(SyncAdapterError::Network);
    }
    if !addrs.iter().all(|a| a.ip().is_loopback()) {
        return Err(SyncAdapterError::Tls);
    }
    Ok(addrs)
}

/// 解析 `Retry-After` 响应头（仅接受非负整数秒，截断上限 `300s`）。
pub fn parse_retry_after_secs(headers: &HeaderMap) -> Option<u64> {
    let raw = headers.get(header::RETRY_AFTER)?.to_str().ok()?.trim();
    let secs = raw.parse::<u64>().ok()?;
    Some(secs.min(MAX_RETRY_AFTER_SECS))
}

/// RFC 7616 Digest Auth 挑战结构体（已做长度、控制字符、重复参数校验）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DigestChallenge {
    pub realm: String,
    pub nonce: String,
    pub algorithm: String,
    pub qop: Option<String>,
    pub opaque: Option<String>,
    pub stale: bool,
}

fn hex_lower(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

/// 严格解析单条 `WWW-Authenticate: Digest ...` 挑战头。
pub fn parse_digest_challenge(header_value: &str) -> Result<DigestChallenge, SyncAdapterError> {
    if header_value.len() > MAX_WWW_AUTH_HEADER_BYTES {
        return Err(SyncAdapterError::Corrupt);
    }
    if header_value.bytes().any(|b| b < 0x20 || b == 0x7F) {
        return Err(SyncAdapterError::Corrupt);
    }
    let trimmed = header_value.trim();
    let rest = if trimmed.len() >= 7 && trimmed[..7].eq_ignore_ascii_case("digest ") {
        &trimmed[7..]
    } else {
        return Err(SyncAdapterError::Auth);
    };

    let mut params: BTreeMap<String, String> = BTreeMap::new();
    let mut chars = rest.char_indices().peekable();
    while let Some(&(i, ch)) = chars.peek() {
        if ch.is_ascii_whitespace() || ch == ',' {
            chars.next();
            continue;
        }
        // key
        let key_start = i;
        while let Some(&(j, c)) = chars.peek() {
            if c == '=' || c.is_ascii_whitespace() {
                break;
            }
            let _ = j;
            chars.next();
        }
        let key_end = chars.peek().map(|&(j, _)| j).unwrap_or(rest.len());
        let key = rest[key_start..key_end].trim().to_ascii_lowercase();
        if key.is_empty() {
            return Err(SyncAdapterError::Corrupt);
        }
        while let Some(&(_, c)) = chars.peek() {
            if c.is_ascii_whitespace() {
                chars.next();
            } else {
                break;
            }
        }
        if !matches!(chars.next(), Some((_, '='))) {
            return Err(SyncAdapterError::Corrupt);
        }
        while let Some(&(_, c)) = chars.peek() {
            if c.is_ascii_whitespace() {
                chars.next();
            } else {
                break;
            }
        }
        let value = if matches!(chars.peek(), Some(&(_, '"'))) {
            chars.next(); // consume opening quote
            let mut val = String::new();
            let mut closed = false;
            while let Some((_, c)) = chars.next() {
                if c == '\\' {
                    let (_, esc) = chars.next().ok_or(SyncAdapterError::Corrupt)?;
                    val.push(esc);
                } else if c == '"' {
                    closed = true;
                    break;
                } else {
                    val.push(c);
                }
            }
            if !closed {
                return Err(SyncAdapterError::Corrupt);
            }
            val
        } else {
            let val_start = chars.peek().map(|&(j, _)| j).unwrap_or(rest.len());
            while let Some(&(_, c)) = chars.peek() {
                if c == ',' || c.is_ascii_whitespace() {
                    break;
                }
                chars.next();
            }
            let val_end = chars.peek().map(|&(j, _)| j).unwrap_or(rest.len());
            rest[val_start..val_end].to_string()
        };

        if params.len() >= MAX_WWW_AUTH_PARAMS || params.contains_key(&key) {
            return Err(SyncAdapterError::Corrupt);
        }
        params.insert(key, value);
    }

    let realm = params.remove("realm").ok_or(SyncAdapterError::Corrupt)?;
    let nonce = params.remove("nonce").ok_or(SyncAdapterError::Corrupt)?;
    let algorithm_upper = params
        .remove("algorithm")
        .unwrap_or_else(|| String::from("MD5"))
        .to_ascii_uppercase();
    let algorithm = match algorithm_upper.as_str() {
        "MD5" => String::from("MD5"),
        "MD5-SESS" => String::from("MD5-sess"),
        "SHA-256" => String::from("SHA-256"),
        "SHA-256-SESS" => String::from("SHA-256-sess"),
        _ => return Err(SyncAdapterError::Unsupported),
    };

    let qop = if let Some(raw_qop) = params.remove("qop") {
        let has_auth = raw_qop
            .split(',')
            .any(|s| s.trim().eq_ignore_ascii_case("auth"));
        if has_auth {
            Some(String::from("auth"))
        } else {
            return Err(SyncAdapterError::Unsupported);
        }
    } else {
        None
    };

    let opaque = params.remove("opaque");
    let stale = params
        .remove("stale")
        .map(|s| s.eq_ignore_ascii_case("true"))
        .unwrap_or(false);

    Ok(DigestChallenge {
        realm,
        nonce,
        algorithm,
        qop,
        opaque,
        stale,
    })
}

/// 从多个 `WWW-Authenticate` 响应头中选取最强 Digest 挑战（优先 `SHA-256` / `SHA-256-sess`）。
fn select_digest_challenge(headers: &HeaderMap) -> Result<DigestChallenge, SyncAdapterError> {
    let mut best: Option<DigestChallenge> = None;
    let mut saw_unsupported = false;

    for val in headers.get_all(header::WWW_AUTHENTICATE) {
        if val.len() > MAX_WWW_AUTH_HEADER_BYTES {
            return Err(SyncAdapterError::Corrupt);
        }
        let s = val.to_str().map_err(|_| SyncAdapterError::Corrupt)?;
        if s.bytes().any(|b| b < 0x20 || b == 0x7F) {
            return Err(SyncAdapterError::Corrupt);
        }
        let trimmed = s.trim();
        if trimmed.len() >= 5 && trimmed[..5].eq_ignore_ascii_case("basic") {
            continue;
        }
        if trimmed.len() >= 7 && trimmed[..7].eq_ignore_ascii_case("digest ") {
            match parse_digest_challenge(trimmed) {
                Ok(ch) => {
                    let score = |alg: &str| {
                        if alg.eq_ignore_ascii_case("SHA-256")
                            || alg.eq_ignore_ascii_case("SHA-256-sess")
                        {
                            2
                        } else {
                            1
                        }
                    };
                    if best
                        .as_ref()
                        .is_none_or(|cur| score(&ch.algorithm) > score(&cur.algorithm))
                    {
                        best = Some(ch);
                    }
                }
                Err(SyncAdapterError::Unsupported) => {
                    saw_unsupported = true;
                }
                Err(e) => return Err(e),
            }
        }
    }

    if let Some(ch) = best {
        Ok(ch)
    } else if saw_unsupported {
        Err(SyncAdapterError::Unsupported)
    } else {
        Err(SyncAdapterError::Auth)
    }
}

fn digest_hash(algorithm: &str, data: &[u8]) -> String {
    if algorithm.starts_with("SHA-256") {
        let mut h = Sha256::new();
        h.update(data);
        hex_lower(&h.finalize())
    } else {
        // 仅用于 RFC 7616 HTTP Digest Auth MD5 / MD5-sess 兼容。
        let digest = md5::compute(data);
        hex_lower(&digest.0)
    }
}

/// 生成 RFC 7616 `Authorization: Digest ...` 头值。
pub fn build_digest_authorization(
    challenge: &DigestChallenge,
    username: &str,
    password: &str,
    method: &str,
    uri: &str,
    nc: u32,
    cnonce: &str,
) -> Result<Zeroizing<String>, SyncAdapterError> {
    if username.bytes().any(|b| b < 0x20 || b == 0x7F)
        || password.bytes().any(|b| b < 0x20 || b == 0x7F)
    {
        return Err(SyncAdapterError::Auth);
    }
    let a1_base = Zeroizing::new(format!("{username}:{}:{password}", challenge.realm));
    let mut ha1 = Zeroizing::new(digest_hash(&challenge.algorithm, a1_base.as_bytes()));
    if challenge.algorithm.len() >= 5
        && challenge.algorithm[challenge.algorithm.len() - 5..].eq_ignore_ascii_case("-sess")
    {
        let sess_in = Zeroizing::new(format!("{}:{}:{cnonce}", *ha1, challenge.nonce));
        ha1 = Zeroizing::new(digest_hash(&challenge.algorithm, sess_in.as_bytes()));
    }
    let a2 = format!("{method}:{uri}");
    let ha2 = digest_hash(&challenge.algorithm, a2.as_bytes());
    let nc_str = format!("{nc:08x}");

    let response = if challenge.qop.as_deref() == Some("auth") {
        let resp_in = Zeroizing::new(format!(
            "{}:{}:{nc_str}:{cnonce}:auth:{ha2}",
            *ha1, challenge.nonce
        ));
        digest_hash(&challenge.algorithm, resp_in.as_bytes())
    } else {
        let resp_in = Zeroizing::new(format!("{}:{}:{ha2}", *ha1, challenge.nonce));
        digest_hash(&challenge.algorithm, resp_in.as_bytes())
    };

    let quote = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
    let mut header = Zeroizing::new(format!(
        "Digest username=\"{}\", realm=\"{}\", nonce=\"{}\", uri=\"{}\", algorithm={}, response=\"{}\"",
        quote(username),
        quote(&challenge.realm),
        quote(&challenge.nonce),
        quote(uri),
        challenge.algorithm,
        response
    ));
    if challenge.qop.as_deref() == Some("auth") {
        header.push_str(&format!(", qop=auth, nc={nc_str}, cnonce=\"{cnonce}\""));
    }
    if let Some(ref opaque) = challenge.opaque {
        header.push_str(&format!(", opaque=\"{}\"", quote(opaque)));
    }
    Ok(header)
}

fn generate_cnonce() -> Result<String, SyncAdapterError> {
    let rng = SystemRandom::new();
    let mut buf = [0u8; 16];
    rng.fill(&mut buf).map_err(|_| SyncAdapterError::Network)?;
    Ok(hex_lower(&buf))
}

fn build_basic_authorization(username: &str, password: &str) -> Result<Zeroizing<String>, SyncAdapterError> {
    if username.bytes().any(|b| b < 0x20 || b == 0x7F)
        || password.bytes().any(|b| b < 0x20 || b == 0x7F)
    {
        return Err(SyncAdapterError::Auth);
    }
    let raw = Zeroizing::new(format!("{username}:{password}"));
    let encoded = Zeroizing::new(STANDARD.encode(raw.as_bytes()));
    Ok(Zeroizing::new(format!("Basic {}", *encoded)))
}

/// 检查原始或解码文本中是否存在禁止的百分比双重编码/穿越序列。
fn has_dangerous_encoded_sequence(raw: &str) -> bool {
    let lower = raw.to_ascii_lowercase();
    lower.contains("%2f")
        || lower.contains("%5c")
        || lower.contains("%00")
        || lower.contains('\\')
}

/// 解码并严格校验 `<D:href>` 或重定向 `Location`，断言落在 `space_root_path` 前缀内。
pub fn validate_and_resolve_href(
    raw_href: &str,
    request_url: &Url,
    space_root_url: &Url,
) -> Result<String, SyncAdapterError> {
    if raw_href.is_empty()
        || raw_href.bytes().any(|b| b < 0x20 || b == 0x7F)
        || has_dangerous_encoded_sequence(raw_href)
        || fs_guard::has_forbidden_path_chars(raw_href)
    {
        return Err(SyncAdapterError::Corrupt);
    }

    let resolved = request_url
        .join(raw_href)
        .map_err(|_| SyncAdapterError::Corrupt)?;
    if !resolved.username().is_empty() || resolved.password().is_some() {
        return Err(SyncAdapterError::Unsupported);
    }

    if url_origin(&resolved) != url_origin(space_root_url) {
        return Err(SyncAdapterError::Unsupported);
    }
    if resolved.query().is_some() || resolved.fragment().is_some() {
        return Err(SyncAdapterError::Corrupt);
    }

    let raw_path = resolved.path();
    if has_dangerous_encoded_sequence(raw_path) || raw_path.to_ascii_lowercase().contains("%25") {
        return Err(SyncAdapterError::Corrupt);
    }

    // 单次 percent-decode，严禁双重编码或解码后含穿越/禁用字符。
    let decoded = percent_decode_str(raw_path)
        .decode_utf8()
        .map_err(|_| SyncAdapterError::Corrupt)?;
    let decoded_lower = decoded.to_ascii_lowercase();
    if decoded.contains('\0')
        || decoded.contains('\\')
        || decoded_lower.contains("%2e")
        || decoded_lower.contains("%2f")
        || decoded_lower.contains("%5c")
        || decoded_lower.contains("%25")
        || fs_guard::has_forbidden_path_chars(&decoded)
    {
        return Err(SyncAdapterError::Corrupt);
    }
    // 校验原始未规范化路径与解码路径均不含 `.` / `..` 段。
    let raw_check = raw_href.split('?').next().unwrap_or(raw_href);
    let check_segments = |p: &str| {
        for seg in p.split('/') {
            if seg == "." || seg == ".." {
                return false;
            }
        }
        true
    };
    if !check_segments(&decoded) {
        return Err(SyncAdapterError::Corrupt);
    }
    // 若是相对路径或绝对 URL，均拒绝未归一化字面量中的 `.` / `..` 穿越段。
    let raw_path_for_seg_check = if let Some(after_scheme) = raw_check.split_once("://").map(|(_, r)| r) {
        after_scheme.split_once('/').map(|(_, p)| p).unwrap_or("")
    } else {
        raw_check
    };
    let decoded_raw = percent_decode_str(raw_path_for_seg_check)
        .decode_utf8()
        .map_err(|_| SyncAdapterError::Corrupt)?;
    if !check_segments(&decoded_raw) {
        return Err(SyncAdapterError::Corrupt);
    }

    let root_decoded = percent_decode_str(space_root_url.path())
        .decode_utf8()
        .map_err(|_| SyncAdapterError::Corrupt)?;
    let root_prefix = format!("{}/", root_decoded.trim_end_matches('/'));
    let normalized_decoded = if decoded == root_decoded.trim_end_matches('/') {
        format!("{}/", decoded)
    } else {
        decoded.to_string()
    };

    if !normalized_decoded.starts_with(&root_prefix) {
        return Err(SyncAdapterError::Unsupported);
    }
    Ok(normalized_decoded[root_prefix.len()..].to_string())
}

/// 严格校验 XML `GeneralRef`（仅允许 5 个标准预定义实体及合法非空数字字符引用）。
fn resolve_allowed_general_ref(ent: &quick_xml::events::BytesRef<'_>) -> Result<String, SyncAdapterError> {
    let raw: &str = ent.as_ref();
    match raw {
        "lt" => Ok(String::from("<")),
        "gt" => Ok(String::from(">")),
        "amp" => Ok(String::from("&")),
        "quot" => Ok(String::from("\"")),
        "apos" => Ok(String::from("'")),
        _ if ent.is_char_ref() => {
            let ch = ent
                .resolve_char_ref()
                .map_err(|_| SyncAdapterError::Corrupt)?
                .ok_or(SyncAdapterError::Corrupt)?;
            // 仅允许 XML 1.0 合法字符（拒绝 NUL 及除 \t / \r / \n 外的控制字符）。
            let code = ch as u32;
            if code == 0 || (code < 0x20 && !matches!(ch, '\t' | '\r' | '\n')) {
                return Err(SyncAdapterError::Corrupt);
            }
            Ok(ch.to_string())
        }
        _ => Err(SyncAdapterError::Corrupt),
    }
}

fn xml_local_name(raw_name: &str) -> &str {
    match raw_name.rfind(':') {
        Some(pos) => &raw_name[pos + 1..],
        None => raw_name,
    }
}

/// 使用 `quick-xml 0.42` 严格流式解析 `PROPFIND` 响应体，返回空间内相对路径列表。
pub fn parse_propfind_hrefs(
    xml_bytes: &[u8],
    request_url: &Url,
    space_root_url: &Url,
) -> Result<Vec<String>, SyncAdapterError> {
    if xml_bytes.len() > MAX_PROPFIND_XML_BYTES {
        return Err(SyncAdapterError::Corrupt);
    }
    let mut reader = Reader::from_reader(xml_bytes);
    reader.config_mut().trim_text(false);
    let mut buf = Vec::new();
    let mut nodes: usize = 0;
    let mut depth: usize = 0;
    let mut in_href = false;
    let mut current_href = String::new();
    let mut results = Vec::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::DocType(_)) => return Err(SyncAdapterError::Corrupt),
            Ok(Event::Start(e)) => {
                nodes += 1;
                depth += 1;
                if nodes > MAX_PROPFIND_XML_NODES || depth > MAX_PROPFIND_XML_DEPTH {
                    return Err(SyncAdapterError::Corrupt);
                }
                if xml_local_name(e.name().as_ref()).eq_ignore_ascii_case("href") {
                    in_href = true;
                    current_href.clear();
                }
            }
            Ok(Event::Empty(e)) => {
                nodes += 1;
                if nodes > MAX_PROPFIND_XML_NODES {
                    return Err(SyncAdapterError::Corrupt);
                }
                let _ = e;
            }
            Ok(Event::End(e)) => {
                if xml_local_name(e.name().as_ref()).eq_ignore_ascii_case("href") && in_href {
                    let rel = validate_and_resolve_href(
                        current_href.trim(),
                        request_url,
                        space_root_url,
                    )?;
                    results.push(rel);
                    in_href = false;
                    current_href.clear();
                }
                depth = depth.saturating_sub(1);
            }
            Ok(Event::Text(t)) => {
                if in_href {
                    current_href.push_str(t.as_ref());
                }
            }
            Ok(Event::GeneralRef(ent)) => {
                // 全文档均严格校验证明无自定义实体/XXE 攻击。
                let resolved = resolve_allowed_general_ref(&ent)?;
                if in_href {
                    current_href.push_str(&resolved);
                }
            }
            Ok(Event::CData(c)) => {
                if in_href {
                    current_href.push_str(c.as_ref());
                }
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(_) => return Err(SyncAdapterError::Corrupt),
        }
        buf.clear();
    }
    Ok(results)
}

/// 流式限流读取响应体（严禁信任 `Content-Length`）。
async fn read_body_bounded(
    mut response: Response,
    max_bytes: usize,
) -> Result<Vec<u8>, SyncAdapterError> {
    let mut out = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| SyncAdapterError::Network)? {
        if out.len().saturating_add(chunk.len()) > max_bytes {
            return Err(SyncAdapterError::Corrupt);
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

fn map_reqwest_error(err: &reqwest::Error) -> SyncAdapterError {
    if err.is_builder() {
        return SyncAdapterError::Tls;
    }
    let msg = err.to_string().to_ascii_lowercase();
    if msg.contains("certificate")
        || msg.contains("tls")
        || msg.contains("ssl")
        || msg.contains("handshake")
        || msg.contains("invalid peer")
    {
        SyncAdapterError::Tls
    } else {
        SyncAdapterError::Network
    }
}

fn map_http_status(status: StatusCode) -> SyncAdapterError {
    match status.as_u16() {
        401 => SyncAdapterError::Auth,
        403 => SyncAdapterError::Permission,
        404 => SyncAdapterError::NotFound,
        409 | 412 => SyncAdapterError::Conflict,
        429 | 503 => SyncAdapterError::RateLimited,
        _ => SyncAdapterError::Network,
    }
}

fn extract_etag(headers: &HeaderMap) -> Option<String> {
    headers
        .get(header::ETAG)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && !s.bytes().any(|b| b < 0x20 || b == 0x7F))
}

/// 校验对象相对路径无穿越/空段/禁用字符。
fn validate_rel_path(rel_path: &str) -> Result<Vec<&str>, SyncAdapterError> {
    if rel_path.is_empty()
        || rel_path.starts_with('/')
        || rel_path.contains('\\')
        || rel_path.contains('\0')
        || has_dangerous_encoded_sequence(rel_path)
        || fs_guard::has_forbidden_path_chars(rel_path)
    {
        return Err(SyncAdapterError::Corrupt);
    }
    let mut segs = Vec::new();
    for seg in rel_path.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(SyncAdapterError::Corrupt);
        }
        segs.push(seg);
    }
    Ok(segs)
}

fn append_encoded_segments(base: &Url, segments: &[&str], trailing_slash: bool) -> Result<Url, SyncAdapterError> {
    let mut path = base.path().trim_end_matches('/').to_string();
    for seg in segments {
        path.push('/');
        let encoded = utf8_percent_encode(seg, PATH_SEGMENT_ENCODE_SET).to_string();
        path.push_str(&encoded);
    }
    if trailing_slash {
        path.push('/');
    }
    let mut url = base.clone();
    url.set_path(&path);
    Ok(url)
}

fn request_uri_for_digest(url: &Url) -> String {
    match url.query() {
        Some(q) => format!("{}?{q}", url.path()),
        None => url.path().to_string(),
    }
}

/// WebDAV 异步同步适配器实现。
pub struct WebDavAdapter {
    replica_id: String,
    fingerprint: String,
    space_root_url: Url,
    auth_mode: ReplicaAuthMode,
    credentials: Option<(Zeroizing<String>, Zeroizing<String>)>,
    client: Client,
    probe_timeout: Duration,
    supports_conditional_write: AtomicBool,
    supports_etag: AtomicBool,
    digest_state: Mutex<Option<DigestChallenge>>,
    digest_nc: AtomicU32,
}

impl std::fmt::Debug for WebDavAdapter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WebDavAdapter")
            .field("replica_id", &self.replica_id)
            .field("fingerprint", &self.fingerprint)
            .field("auth_mode", &self.auth_mode)
            .field("has_credentials", &self.credentials.is_some())
            .finish()
    }
}

impl WebDavAdapter {
    /// 构建 WebDAV 适配器（含 HTTPS/回环白名单校验、`resolve_to_addrs` 防 DNS rebinding、
    /// `.no_proxy()` 防回环代理劫持，以及幂等安装 `rustls` `ring` CryptoProvider）。
    pub async fn new(cfg: WebDavAdapterConfig) -> Result<Self, SyncAdapterError> {
        let (base_url, clean_host, is_loopback_http) =
            validate_endpoint_url(&cfg.endpoint_url, cfg.allow_insecure_http_loopback)?;
        let prefix = normalize_path_prefix(&cfg.path_prefix)?;

        let creds = match (cfg.auth_mode, cfg.credentials) {
            (ReplicaAuthMode::None, _) => None,
            (_, Some(ReplicaCredentials::WebDav { username, password })) => {
                Some((username, password))
            }
            (_, Some(_)) => return Err(SyncAdapterError::Auth),
            (ReplicaAuthMode::Basic | ReplicaAuthMode::Digest, None) => {
                return Err(SyncAdapterError::Auth);
            }
            (ReplicaAuthMode::Auto, None) => None,
        };

        let request_timeout = cfg
            .request_timeout
            .unwrap_or_else(|| Duration::from_secs(WEBDAV_REQUEST_TIMEOUT_SECS));
        let client = Self::build_client(&base_url, &clean_host, is_loopback_http, request_timeout)
            .await?;

        let mut segs: Vec<String> = Vec::new();
        if !prefix.is_empty() {
            segs.extend(prefix.split('/').map(|s| s.to_string()));
        }
        segs.push(String::from("tktermial"));
        segs.push(String::from("v1"));
        segs.push(String::from("spaces"));
        segs.push(cfg.space_id.to_string());
        let seg_refs: Vec<&str> = segs.iter().map(|s| s.as_str()).collect();
        let space_root_url = append_encoded_segments(&base_url, &seg_refs, true)?;

        let canonical_fp_key = format!(
            "{}/{}",
            cfg.endpoint_url.trim_end_matches('/').to_ascii_lowercase(),
            prefix
        );
        let fingerprint = compute_replica_fingerprint(ReplicaKind::WebDav, &canonical_fp_key);

        Ok(Self {
            replica_id: cfg.replica_id,
            fingerprint,
            space_root_url,
            auth_mode: cfg.auth_mode,
            credentials: creds,
            client,
            probe_timeout: Duration::from_secs(WEBDAV_PROBE_TIMEOUT_SECS),
            supports_conditional_write: AtomicBool::new(true),
            supports_etag: AtomicBool::new(true),
            digest_state: Mutex::new(None),
            digest_nc: AtomicU32::new(1),
        })
    }

    /// 构建硬化后的 `reqwest::Client`（幂等安装 `rustls` `ring` provider）。
    pub async fn build_client(
        base_url: &Url,
        clean_host: &str,
        is_loopback_http: bool,
        request_timeout: Duration,
    ) -> Result<Client, SyncAdapterError> {
        ensure_rustls_ring_provider();
        let mut builder = Client::builder()
            .redirect(redirect::Policy::none())
            .connect_timeout(Duration::from_secs(WEBDAV_CONNECT_TIMEOUT_SECS))
            .timeout(request_timeout);

        if is_loopback_http {
            // 防止系统代理劫持本机回环明文 HTTP 请求。
            builder = builder.no_proxy();
            let port = base_url
                .port_or_known_default()
                .ok_or(SyncAdapterError::Unsupported)?;
            let addrs = resolve_verified_loopback_addrs(clean_host, port).await?;
            // 传与 `url.host_str()` 完全一致的归一化主机名以匹配 `dns_overrides`。
            if let Some(host_str) = base_url.host_str() {
                builder = builder.resolve_to_addrs(host_str, &addrs);
            }
        }

        builder.build().map_err(|e| map_reqwest_error(&e))
    }

    /// 供测试或诊断验证条件写是否已自动降级。
    pub fn supports_conditional_write(&self) -> bool {
        self.supports_conditional_write.load(Ordering::Relaxed)
    }

    fn space_url(&self, rel_path: &str, trailing_slash: bool) -> Result<Url, SyncAdapterError> {
        let segs = validate_rel_path(rel_path)?;
        append_encoded_segments(&self.space_root_url, &segs, trailing_slash)
    }

    fn build_auth_header(
        &self,
        method: &Method,
        url: &Url,
        override_digest: Option<&DigestChallenge>,
    ) -> Result<Option<Zeroizing<String>>, SyncAdapterError> {
        let Some((ref user, ref pass)) = self.credentials else {
            return Ok(None);
        };
        match self.auth_mode {
            ReplicaAuthMode::None => Ok(None),
            ReplicaAuthMode::Basic => Ok(Some(build_basic_authorization(user, pass)?)),
            ReplicaAuthMode::Digest => {
                let cached = override_digest.cloned().or_else(|| {
                    self.digest_state
                        .lock()
                        .ok()
                        .and_then(|g| g.clone())
                });
                if let Some(ch) = cached {
                    let nc = self.digest_nc.fetch_add(1, Ordering::Relaxed);
                    let cnonce = generate_cnonce()?;
                    let uri = request_uri_for_digest(url);
                    Ok(Some(build_digest_authorization(
                        &ch,
                        user,
                        pass,
                        method.as_str(),
                        &uri,
                        nc,
                        &cnonce,
                    )?))
                } else {
                    Ok(None)
                }
            }
            ReplicaAuthMode::Auto => {
                if let Some(ch) = override_digest.cloned().or_else(|| {
                    self.digest_state
                        .lock()
                        .ok()
                        .and_then(|g| g.clone())
                }) {
                    let nc = self.digest_nc.fetch_add(1, Ordering::Relaxed);
                    let cnonce = generate_cnonce()?;
                    let uri = request_uri_for_digest(url);
                    Ok(Some(build_digest_authorization(
                        &ch,
                        user,
                        pass,
                        method.as_str(),
                        &uri,
                        nc,
                        &cnonce,
                    )?))
                } else {
                    Ok(None)
                }
            }
        }
    }

    async fn send_once(
        &self,
        method: &Method,
        url: &Url,
        extra_headers: &HeaderMap,
        body: Option<&[u8]>,
        timeout: Option<Duration>,
        auth_override: Option<Option<Zeroizing<String>>>,
    ) -> Result<(Response, bool), SyncAdapterError> {
        let mut req = self.client.request(method.clone(), url.clone());
        if let Some(t) = timeout {
            req = req.timeout(t);
        }
        for (name, val) in extra_headers {
            req = req.header(name, val);
        }
        let auth_hdr = match auth_override {
            Some(explicit) => explicit,
            None => self.build_auth_header(method, url, None)?,
        };
        let sent_auth = auth_hdr.is_some();
        if let Some(ref auth) = auth_hdr {
            let hv = HeaderValue::from_str(auth).map_err(|_| SyncAdapterError::Auth)?;
            req = req.header(header::AUTHORIZATION, hv);
        }
        if let Some(b) = body {
            req = req.body(b.to_vec());
        }
        let resp = req.send().await.map_err(|e| map_reqwest_error(&e))?;
        Ok((resp, sent_auth))
    }

    /// 发送请求并执行受限手工重定向与独立有界的 Basic/Digest 401 挑战/stale 重试。
    ///
    /// 返回 `(最终响应, 最终 URL)`；Digest 在同源跳转后**严格使用最终 URI 重算**；
    /// - `challenge_fetched`：最多 1 次（仅未带凭据收到 401 时获取挑战）；
    /// - `stale_retried`：最多 1 次（仅已带凭据收到 401 且合法 Digest 挑战 `stale=true` 时重试）；
    /// - 冷启动总请求硬上限 3 次，热启动硬上限 2 次；`stale=false`（密码错误）绝不重试。
    async fn send_with_safe_redirect(
        &self,
        initial_method: Method,
        initial_url: Url,
        extra_headers: HeaderMap,
        body: Option<Vec<u8>>,
        timeout: Option<Duration>,
    ) -> Result<(Response, Url), SyncAdapterError> {
        let mut method = initial_method;
        let mut url = initial_url;
        let mut redirects = 0usize;
        let mut challenge_fetched = false;
        let mut stale_retried = false;
        let mut next_auth_override: Option<Option<Zeroizing<String>>> = None;

        loop {
            let (resp, sent_auth) = self
                .send_once(
                    &method,
                    &url,
                    &extra_headers,
                    body.as_deref(),
                    timeout,
                    next_auth_override.take(),
                )
                .await?;
            let status = resp.status();

            // 手工受限重定向（仅 301/302/303/307/308）。
            if matches!(status.as_u16(), 301 | 302 | 303 | 307 | 308) {
                if redirects >= WEBDAV_MAX_REDIRECTS {
                    return Err(SyncAdapterError::Unsupported);
                }
                let loc = resp
                    .headers()
                    .get(header::LOCATION)
                    .ok_or(SyncAdapterError::Corrupt)?
                    .to_str()
                    .map_err(|_| SyncAdapterError::Corrupt)?;
                if loc.is_empty() || loc.bytes().any(|b| b < 0x20 || b == 0x7F) {
                    return Err(SyncAdapterError::Corrupt);
                }
                let next_url = url.join(loc).map_err(|_| SyncAdapterError::Corrupt)?;
                if !next_url.username().is_empty() || next_url.password().is_some() {
                    return Err(SyncAdapterError::Unsupported);
                }
                // 禁 HTTPS -> HTTP 降级。
                if url.scheme() == "https" && next_url.scheme() == "http" {
                    return Err(SyncAdapterError::Tls);
                }
                // 禁跨源跳转（杜绝 Authorization 泄露与 SSRF）。
                if url_origin(&next_url) != url_origin(&self.space_root_url) {
                    return Err(SyncAdapterError::Unsupported);
                }
                // 严格校验 Location 无穿越/双重编码且在空间前缀内。
                let _ = validate_and_resolve_href(loc, &url, &self.space_root_url)?;

                // 303 方法安全：严禁将 PUT / PROPFIND / MKCOL / DELETE 改为 GET。
                if status.as_u16() == 303
                    && matches!(method.as_str(), "PUT" | "PROPFIND" | "MKCOL" | "DELETE")
                {
                    return Err(SyncAdapterError::Unsupported);
                }
                if status.as_u16() == 303 && method != Method::GET && method != Method::HEAD {
                    method = Method::GET;
                }

                url = next_url;
                redirects += 1;
                // 若存在 Digest 状态，下一次循环会调用 build_auth_header 按新的 `url` 重新计算 uri 与 response。
                continue;
            }

            // 401 挑战与 stale=true 独立有界重试（冷启动最多 3 次，热启动最多 2 次）。
            if status == StatusCode::UNAUTHORIZED
                && let Some((ref user, ref pass)) = self.credentials
            {
                match self.auth_mode {
                    ReplicaAuthMode::None | ReplicaAuthMode::Basic => {
                        // 已带 Basic 仍 401 或 auth_mode=none，不再重试。
                        return Ok((resp, url));
                    }
                    ReplicaAuthMode::Digest => {
                        // 禁静默降级 Basic；仅接受合法 Digest 挑战。
                        if !sent_auth && !challenge_fetched {
                            let challenge = select_digest_challenge(resp.headers())?;
                            if let Ok(mut g) = self.digest_state.lock() {
                                *g = Some(challenge.clone());
                            }
                            let nc = self.digest_nc.fetch_add(1, Ordering::Relaxed);
                            let cnonce = generate_cnonce()?;
                            let uri = request_uri_for_digest(&url);
                            let auth = build_digest_authorization(
                                &challenge,
                                user,
                                pass,
                                method.as_str(),
                                &uri,
                                nc,
                                &cnonce,
                            )?;
                            challenge_fetched = true;
                            next_auth_override = Some(Some(auth));
                            continue;
                        }
                        if sent_auth && !stale_retried {
                            let challenge = select_digest_challenge(resp.headers())?;
                            if challenge.stale {
                                if let Ok(mut g) = self.digest_state.lock() {
                                    *g = Some(challenge.clone());
                                }
                                let nc = self.digest_nc.fetch_add(1, Ordering::Relaxed);
                                let cnonce = generate_cnonce()?;
                                let uri = request_uri_for_digest(&url);
                                let auth = build_digest_authorization(
                                    &challenge,
                                    user,
                                    pass,
                                    method.as_str(),
                                    &uri,
                                    nc,
                                    &cnonce,
                                )?;
                                stale_retried = true;
                                next_auth_override = Some(Some(auth));
                                continue;
                            }
                        }
                        return Ok((resp, url));
                    }
                    ReplicaAuthMode::Auto => {
                        if !sent_auth && !challenge_fetched {
                            // 优先 Digest；若存在畸形/不支持的 Digest 挑战则立即 fail-closed，严禁退回 Basic！
                            match select_digest_challenge(resp.headers()) {
                                Ok(challenge) => {
                                    if let Ok(mut g) = self.digest_state.lock() {
                                        *g = Some(challenge.clone());
                                    }
                                    let nc = self.digest_nc.fetch_add(1, Ordering::Relaxed);
                                    let cnonce = generate_cnonce()?;
                                    let uri = request_uri_for_digest(&url);
                                    let auth = build_digest_authorization(
                                        &challenge,
                                        user,
                                        pass,
                                        method.as_str(),
                                        &uri,
                                        nc,
                                        &cnonce,
                                    )?;
                                    challenge_fetched = true;
                                    next_auth_override = Some(Some(auth));
                                    continue;
                                }
                                Err(SyncAdapterError::Auth) => {
                                    // 确实无 Digest 挑战，才允许尝试 Basic。
                                }
                                Err(err) => return Err(err),
                            }
                            // 确认确实为 Basic 挑战再发送 Basic。
                            let has_basic = resp
                                .headers()
                                .get_all(header::WWW_AUTHENTICATE)
                                .iter()
                                .any(|v| {
                                    v.len() <= MAX_WWW_AUTH_HEADER_BYTES
                                        && v.to_str().ok().is_some_and(|s| {
                                            let t = s.trim_start();
                                            t.len() >= 5 && t[..5].eq_ignore_ascii_case("basic")
                                        })
                                });
                            if has_basic {
                                let auth = build_basic_authorization(user, pass)?;
                                challenge_fetched = true;
                                next_auth_override = Some(Some(auth));
                                continue;
                            }
                            return Ok((resp, url));
                        }
                        if sent_auth && !stale_retried {
                            // 已认证 401：仅在存在合法 Digest 且 stale=true 时重试 1 次；
                            // 畸形/不支持的 Digest 挑战一律 fail-closed，严禁降级 Basic！
                            match select_digest_challenge(resp.headers()) {
                                Ok(challenge) if challenge.stale => {
                                    if let Ok(mut g) = self.digest_state.lock() {
                                        *g = Some(challenge.clone());
                                    }
                                    let nc = self.digest_nc.fetch_add(1, Ordering::Relaxed);
                                    let cnonce = generate_cnonce()?;
                                    let uri = request_uri_for_digest(&url);
                                    let auth = build_digest_authorization(
                                        &challenge,
                                        user,
                                        pass,
                                        method.as_str(),
                                        &uri,
                                        nc,
                                        &cnonce,
                                    )?;
                                    stale_retried = true;
                                    next_auth_override = Some(Some(auth));
                                    continue;
                                }
                                Ok(_) | Err(SyncAdapterError::Auth) => {
                                    return Ok((resp, url));
                                }
                                Err(err) => return Err(err),
                            }
                        }
                        return Ok((resp, url));
                    }
                }
            }

            return Ok((resp, url));
        }
    }

    /// 逐级 `MKCOL` 确保空间内目录链存在（容忍 `201`/`405` 已存在）。
    async fn ensure_collection_chain(&self, dir_rel_path: &str) -> Result<(), SyncAdapterError> {
        let mkcol = Method::from_bytes(b"MKCOL").map_err(|_| SyncAdapterError::Unsupported)?;
        let mut chain: Vec<Url> = Vec::new();
        // 先确保空间根目录的各级祖先目录存在（从 `/tktermial/` 开始）。
        let root_path = self.space_root_url.path().trim_matches('/');
        if !root_path.is_empty() {
            let mut acc = String::new();
            for seg in root_path.split('/') {
                acc.push('/');
                acc.push_str(seg);
                let mut u = self.space_root_url.clone();
                u.set_path(&format!("{acc}/"));
                chain.push(u);
            }
        }
        if !dir_rel_path.is_empty() {
            let segs = validate_rel_path(dir_rel_path)?;
            let mut rel_acc = String::new();
            for seg in segs {
                if !rel_acc.is_empty() {
                    rel_acc.push('/');
                }
                rel_acc.push_str(seg);
                chain.push(self.space_url(&rel_acc, true)?);
            }
        }

        for dir_url in chain {
            let (resp, _) = self
                .send_with_safe_redirect(mkcol.clone(), dir_url, HeaderMap::new(), None, None)
                .await?;
            let status = resp.status();
            // 仅容忍 2xx 创建成功或 405 集合已存在；409（父集合缺失）等错误必须 fail-closed 返回。
            if status.is_success() || status == StatusCode::METHOD_NOT_ALLOWED {
                continue;
            }
            return Err(map_http_status(status));
        }
        Ok(())
    }

    async fn propfind_list(&self, dir_url: Url, depth: &str) -> Result<Vec<String>, SyncAdapterError> {
        let method = Method::from_bytes(b"PROPFIND").map_err(|_| SyncAdapterError::Unsupported)?;
        let mut headers = HeaderMap::new();
        headers.insert(
            "Depth",
            HeaderValue::from_str(depth).map_err(|_| SyncAdapterError::Unsupported)?,
        );
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/xml; charset=utf-8"),
        );
        let body = br#"<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>"#.to_vec();
        let (resp, final_url) = self
            .send_with_safe_redirect(method, dir_url, headers, Some(body), None)
            .await?;
        let status = resp.status();
        if status == StatusCode::NOT_FOUND {
            return Ok(Vec::new());
        }
        if !(status.is_success() || status.as_u16() == 207) {
            return Err(map_http_status(status));
        }
        let xml_bytes = read_body_bounded(resp, MAX_PROPFIND_XML_BYTES).await?;
        parse_propfind_hrefs(&xml_bytes, &final_url, &self.space_root_url)
    }

    async fn get_bounded(
        &self,
        url: Url,
        max_bytes: usize,
        timeout: Option<Duration>,
    ) -> Result<Option<RemoteBlob>, SyncAdapterError> {
        let (resp, _) = self
            .send_with_safe_redirect(Method::GET, url, HeaderMap::new(), None, timeout)
            .await?;
        let status = resp.status();
        if status == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if !status.is_success() {
            return Err(map_http_status(status));
        }
        let etag = extract_etag(resp.headers());
        if etag.is_none() {
            self.supports_etag.store(false, Ordering::Relaxed);
        }
        let bytes = read_body_bounded(resp, max_bytes).await?;
        Ok(Some(RemoteBlob { bytes, etag }))
    }

    async fn put_object(
        &self,
        rel_path: &str,
        bytes: Vec<u8>,
        expected_etag: Option<String>,
        if_none_match_star: bool,
    ) -> Result<Option<String>, SyncAdapterError> {
        if let Some((parent, _)) = rel_path.rsplit_once('/') {
            self.ensure_collection_chain(parent).await?;
        } else {
            self.ensure_collection_chain("").await?;
        }
        let url = self.space_url(rel_path, false)?;
        let mut headers = HeaderMap::new();
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/octet-stream"),
        );
        let use_cond = self.supports_conditional_write.load(Ordering::Relaxed);
        let mut sent_if_none_match = false;
        let mut sent_if_match = false;
        if use_cond && if_none_match_star {
            headers.insert(header::IF_NONE_MATCH, HeaderValue::from_static("*"));
            sent_if_none_match = true;
        } else if use_cond
            && let Some(ref etag) = expected_etag
        {
            // 非法 ETag（如含 CR/LF）必须直接报错，严禁静默丢弃 If-Match 无条件覆写！
            let hv = HeaderValue::from_str(etag).map_err(|_| SyncAdapterError::Corrupt)?;
            headers.insert(header::IF_MATCH, hv);
            sent_if_match = true;
        }

        let (resp, _) = self
            .send_with_safe_redirect(Method::PUT, url.clone(), headers, Some(bytes.clone()), None)
            .await?;
        let status = resp.status();
        if status.is_success() {
            return Ok(extract_etag(resp.headers()));
        }
        // 不可变对象条件写 412 表示已存在，视为幂等成功。
        if sent_if_none_match && status == StatusCode::PRECONDITION_FAILED {
            return Ok(None);
        }
        // 仅在不可变对象（If-None-Match: *）且远端明确返回 501 Not Implemented 时自动降级；
        // 对 If-Match 路径严禁因 400/501 关闭条件写并静默无条件覆写 space.enc / manifest.enc！
        if sent_if_none_match && status == StatusCode::NOT_IMPLEMENTED {
            self.supports_conditional_write.store(false, Ordering::Relaxed);
            let mut fallback_headers = HeaderMap::new();
            fallback_headers.insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/octet-stream"),
            );
            let (resp2, _) = self
                .send_with_safe_redirect(Method::PUT, url, fallback_headers, Some(bytes), None)
                .await?;
            if resp2.status().is_success() {
                return Ok(extract_etag(resp2.headers()));
            }
            return Err(map_http_status(resp2.status()));
        }
        if sent_if_match && matches!(status, StatusCode::NOT_IMPLEMENTED | StatusCode::BAD_REQUEST) {
            return Err(SyncAdapterError::Unsupported);
        }
        Err(map_http_status(status))
    }

    fn current_capabilities(&self) -> ReplicaCapabilities {
        let schemes = match self.auth_mode {
            ReplicaAuthMode::Basic => vec![String::from("basic")],
            ReplicaAuthMode::Digest => vec![String::from("digest")],
            ReplicaAuthMode::None => Vec::new(),
            ReplicaAuthMode::Auto => {
                if self.digest_state.lock().ok().and_then(|g| g.clone()).is_some() {
                    vec![String::from("digest")]
                } else {
                    vec![String::from("basic"), String::from("digest")]
                }
            }
        };
        ReplicaCapabilities {
            supports_conditional_write: self.supports_conditional_write.load(Ordering::Relaxed),
            supports_etag: self.supports_etag.load(Ordering::Relaxed),
            supports_pagination: false,
            supports_rate_limit_hint: true,
            supports_directory_listing: true,
            binary_safe: true,
            auth_schemes: schemes,
        }
    }
}

impl SyncReplicaAdapter for WebDavAdapter {
    fn replica_id(&self) -> &str {
        &self.replica_id
    }

    fn replica_kind(&self) -> ReplicaKind {
        ReplicaKind::WebDav
    }

    fn replica_fingerprint(&self) -> &str {
        &self.fingerprint
    }

    fn probe_capabilities(&self) -> BoxFuture<'_, Result<ReplicaCapabilities, SyncAdapterError>> {
        Box::pin(async move {
            let (resp, _) = self
                .send_with_safe_redirect(
                    Method::OPTIONS,
                    self.space_root_url.clone(),
                    HeaderMap::new(),
                    None,
                    Some(self.probe_timeout),
                )
                .await?;
            if resp.status() == StatusCode::UNAUTHORIZED {
                return Err(SyncAdapterError::Auth);
            }
            if resp.status() == StatusCode::FORBIDDEN {
                return Err(SyncAdapterError::Permission);
            }
            if let Some(dav) = resp.headers().get("dav").and_then(|v| v.to_str().ok())
                && !dav.trim().is_empty()
            {
                self.supports_conditional_write.store(true, Ordering::Relaxed);
            }
            Ok(self.current_capabilities())
        })
    }

    fn test_connection(&self) -> BoxFuture<'_, Result<ReplicaProbeResult, SyncAdapterError>> {
        Box::pin(async move {
            // 严格只读：仅发 OPTIONS 与 PROPFIND Depth: 0，零写入。
            let caps = self.probe_capabilities().await?;
            let pf_method =
                Method::from_bytes(b"PROPFIND").map_err(|_| SyncAdapterError::Unsupported)?;
            let mut headers = HeaderMap::new();
            headers.insert("Depth", HeaderValue::from_static("0"));
            let space_enc_url = self.space_url("space.enc", false)?;
            let (resp, _) = self
                .send_with_safe_redirect(
                    pf_method,
                    space_enc_url,
                    headers,
                    None,
                    Some(self.probe_timeout),
                )
                .await?;
            let has_space_manifest = match resp.status().as_u16() {
                200 | 207 => true,
                404 => false,
                401 => return Err(SyncAdapterError::Auth),
                403 => return Err(SyncAdapterError::Permission),
                429 | 503 => return Err(SyncAdapterError::RateLimited),
                _ => false,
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
            let url = self.space_url("space.enc", false)?;
            self.get_bounded(url, MAX_MAN_ENVELOPE_BYTES, None).await
        })
    }

    fn put_space_manifest(
        &self,
        bytes: Vec<u8>,
        expected_etag: Option<String>,
    ) -> BoxFuture<'_, Result<Option<String>, SyncAdapterError>> {
        Box::pin(async move {
            if bytes.len() > MAX_MAN_ENVELOPE_BYTES {
                return Err(SyncAdapterError::Corrupt);
            }
            self.put_object("space.enc", bytes, expected_etag, false)
                .await
        })
    }

    fn list_device_ids(&self) -> BoxFuture<'_, Result<Vec<DeviceId>, SyncAdapterError>> {
        Box::pin(async move {
            let url = self.space_url("devices", true)?;
            let hrefs = self.propfind_list(url, "1").await?;
            let mut ids = Vec::new();
            for rel in hrefs {
                let Some(rest) = rel.strip_prefix("devices/") else {
                    continue;
                };
                let trimmed = rest.trim_matches('/');
                if trimmed.is_empty() || trimmed.contains('/') {
                    continue;
                }
                if let Ok(id) = Uuid::parse_str(trimmed) {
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
            let url = self.space_url(&format!("devices/{device_id}/manifest.enc"), false)?;
            self.get_bounded(url, MAX_DEV_MANIFEST_BYTES, None).await
        })
    }

    fn put_device_manifest(
        &self,
        device_id: DeviceId,
        bytes: Vec<u8>,
        expected_etag: Option<String>,
    ) -> BoxFuture<'_, Result<Option<String>, SyncAdapterError>> {
        Box::pin(async move {
            if bytes.len() > MAX_DEV_MANIFEST_BYTES {
                return Err(SyncAdapterError::Corrupt);
            }
            let rel = format!("devices/{device_id}/manifest.enc");
            self.put_object(&rel, bytes, expected_etag, false).await
        })
    }

    fn list_records(
        &self,
        kind: RecordKind,
        shard: Option<u8>,
        _cursor: Option<String>,
    ) -> BoxFuture<'_, Result<RecordListPage, SyncAdapterError>> {
        Box::pin(async move {
            let kind_seg = crate::sync::engine::record_kind_path_segment(kind);
            let rel = match shard {
                Some(s) => format!("records/{kind_seg}/{s:02x}"),
                None => format!("records/{kind_seg}"),
            };
            let url = self.space_url(&rel, true)?;
            // 注：部分 WebDAV 服务端默认禁用 `Depth: infinity` 并返回 `403`；
            // 当前同步编排引擎（`engine.rs`）按已签名设备清单拉取记录，不依赖此列举接口。
            let hrefs = self.propfind_list(url, "infinity").await?;
            let paths = hrefs
                .into_iter()
                .filter(|p| p.ends_with(".enc"))
                .collect();
            Ok(RecordListPage {
                paths,
                next_cursor: None,
            })
        })
    }

    fn get_record(&self, rel_path: String) -> BoxFuture<'_, Result<RemoteBlob, SyncAdapterError>> {
        Box::pin(async move {
            let url = self.space_url(&rel_path, false)?;
            self.get_bounded(url, MAX_RECORD_ENVELOPE_BYTES, None)
                .await?
                .ok_or(SyncAdapterError::NotFound)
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
            self.put_object(&rel_path, bytes, None, if_none_match_star)
                .await
        })
    }

    fn delete_object(&self, rel_path: String) -> BoxFuture<'_, Result<(), SyncAdapterError>> {
        Box::pin(async move {
            let url = self.space_url(&rel_path, false)?;
            let (resp, _) = self
                .send_with_safe_redirect(Method::DELETE, url, HeaderMap::new(), None, None)
                .await?;
            let status = resp.status();
            if status.is_success() || status == StatusCode::NOT_FOUND {
                Ok(())
            } else {
                Err(map_http_status(status))
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_policy_rejects_non_loopback_http_and_allows_normalized_loopback() {
        ensure_rustls_ring_provider();

        // 拒绝公网/私网 http、0.0.0.0、userinfo、query、fragment。
        for bad in [
            "http://example.com/dav",
            "http://192.168.1.10/dav",
            "http://10.0.0.1:8080/dav",
            "http://0.0.0.0:8080/dav",
            "https://user:pass@dav.example.com/dav",
            "https://dav.example.com/dav?token=1",
            "https://dav.example.com/dav#frag",
            "ftp://dav.example.com/dav",
        ] {
            assert!(
                validate_endpoint_url(bad, true).is_err(),
                "should reject: {bad}"
            );
        }

        // 未显式开启时拒回环 http。
        assert_eq!(
            validate_endpoint_url("http://127.0.0.1:8080/dav", false).unwrap_err(),
            SyncAdapterError::Tls
        );

        // 显式开启放行 127.0.0.1 / [::1] / localhost / localhost.。
        for ok in [
            "http://127.0.0.1:8080/dav",
            "http://[::1]:8080/dav",
            "http://localhost:8080/dav",
            "http://localhost.:8080/dav",
        ] {
            let (url, norm, is_lo) = validate_endpoint_url(ok, true).expect("loopback ok");
            assert!(is_lo);
            assert!(is_allowed_loopback_host(&norm), "norm={norm}, url={url}");
        }

        // 非规范 IPv4 形式（WHATWG URL 规范化后均为 127.0.0.1，且无 userinfo/query）。
        for non_canon in [
            "http://127.1:8080/dav",
            "http://0x7f000001:8080/dav",
            "http://2130706433:8080/dav",
        ] {
            let (url, norm, is_lo) = validate_endpoint_url(non_canon, true).expect("canonicalized loopback");
            assert!(is_lo);
            assert_eq!(norm, "127.0.0.1");
            assert_eq!(url.host_str(), Some("127.0.0.1"));
        }

        // 前缀穿越拒绝。
        for bad_prefix in ["../evil", "a/../b", "a/./b", "a\\b", "a%2fb", "a//b"] {
            assert!(
                normalize_path_prefix(bad_prefix).is_err(),
                "should reject prefix: {bad_prefix}"
            );
        }
        assert_eq!(normalize_path_prefix("/tk/prod/").unwrap(), "tk/prod");
    }

    #[tokio::test]
    async fn resolve_to_addrs_locks_loopback_for_localhost_variants() {
        ensure_rustls_ring_provider();
        for raw in [
            "http://127.0.0.1:8080/dav",
            "http://[::1]:8080/dav",
            "http://localhost:8080/dav",
            "http://localhost.:8080/dav",
        ] {
            let (url, clean_host, is_lo) = validate_endpoint_url(raw, true).unwrap();
            assert!(is_lo);
            let client = WebDavAdapter::build_client(
                &url,
                &clean_host,
                is_lo,
                Duration::from_secs(5),
            )
            .await;
            assert!(client.is_ok(), "build_client failed for {raw}");
        }
    }

    #[test]
    fn rfc7616_digest_vectors_and_hardening() {
        // MD5 qop=auth 向量（RFC 2617 / RFC 7616）
        let ch_md5 = parse_digest_challenge(
            r#"Digest realm="testrealm@host.com", qop="auth", nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093", opaque="5ccc069c403ebaf9f0171e9517f40e41""#,
        )
        .expect("parse md5");
        let hdr_md5 = build_digest_authorization(
            &ch_md5,
            "Mufasa",
            "Circle Of Life",
            "GET",
            "/dir/index.html",
            1,
            "0a4f113b",
        )
        .expect("build md5");
        assert!(
            hdr_md5.contains("response=\"6629fae49393a05397450978507c4ef1\""),
            "unexpected md5 digest: {}",
            *hdr_md5
        );

        // SHA-256 qop=auth 向量（RFC 7616 §3.9.1）
        let ch_sha = parse_digest_challenge(
            r#"Digest realm="http-auth@example.org", qop="auth", algorithm=SHA-256, nonce="7ypf/xlj9XXwfDPEoM4URrv/xwf94BcCAzFZH4GiTo0v", opaque="FQhe/qaU925kfnzjCev0ciny7QMkPqMAFRtzCUYo5tdS""#,
        )
        .expect("parse sha256");
        let hdr_sha = build_digest_authorization(
            &ch_sha,
            "Mufasa",
            "Circle of Life",
            "GET",
            "/dir/index.html",
            1,
            "f2/wE4q74E6zIJEtWaHKaf5wv/H5QzzpXusqGemxURZJ",
        )
        .expect("build sha256");
        assert!(
            hdr_sha.contains("algorithm=SHA-256"),
            "missing alg: {}",
            *hdr_sha
        );
        assert!(
            hdr_sha.contains("response=\"753927fa0e85d155564e2e272a28d1802ca10daf4496794697cf8db5856cb6c1\""),
            "unexpected sha256 digest: {}",
            *hdr_sha
        );

        // MD5-sess 与 SHA-256-sess 向量校验（验证确定性与算法分离）。
        let ch_md5_sess = parse_digest_challenge(
            r#"Digest realm="r", qop="auth", algorithm=MD5-sess, nonce="n1""#,
        )
        .expect("parse md5-sess");
        let h_md5_sess = build_digest_authorization(&ch_md5_sess, "u", "p", "GET", "/x", 1, "c1").unwrap();
        assert!(h_md5_sess.contains("algorithm=MD5-sess"));
        let ch_sha_sess = parse_digest_challenge(
            r#"Digest realm="r", qop="auth", algorithm=SHA-256-sess, nonce="n1""#,
        )
        .expect("parse sha256-sess");
        let h_sha_sess = build_digest_authorization(&ch_sha_sess, "u", "p", "GET", "/x", 1, "c1").unwrap();
        assert!(h_sha_sess.contains("algorithm=SHA-256-sess"));
        assert_ne!(*h_md5_sess, *h_sha_sess);

        // 拒绝超过 16 个参数。
        let mut many_params = String::from("Digest realm=\"r\", nonce=\"n\"");
        for i in 0..MAX_WWW_AUTH_PARAMS {
            many_params.push_str(&format!(", p{i}=\"v{i}\""));
        }
        assert_eq!(parse_digest_challenge(&many_params), Err(SyncAdapterError::Corrupt));

        // 拒绝 qop=auth-int。
        assert_eq!(
            parse_digest_challenge(r#"Digest realm="r", nonce="n", qop="auth-int""#),
            Err(SyncAdapterError::Unsupported)
        );
        // 拒绝重复参数。
        assert_eq!(
            parse_digest_challenge(r#"Digest realm="a", realm="b", nonce="n""#),
            Err(SyncAdapterError::Corrupt)
        );
        // 拒绝 CR/LF。
        assert_eq!(
            parse_digest_challenge("Digest realm=\"a\",\r\n nonce=\"n\""),
            Err(SyncAdapterError::Corrupt)
        );
        // 拒绝超 4 KiB 响应头。
        let huge = format!("Digest realm=\"{}\", nonce=\"n\"", "a".repeat(MAX_WWW_AUTH_HEADER_BYTES));
        assert_eq!(parse_digest_challenge(&huge), Err(SyncAdapterError::Corrupt));

        // 禁止将 Basic 挑战当作 Digest（防降级）。
        let mut hdrs = HeaderMap::new();
        hdrs.insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Basic realm=\"x\""));
        assert_eq!(select_digest_challenge(&hdrs), Err(SyncAdapterError::Auth));

        // MD5 在前 + SHA-256-sess 在后时优先选中 SHA-256-sess（大小写不敏感评分）。
        let mut multi = HeaderMap::new();
        multi.append(
            header::WWW_AUTHENTICATE,
            HeaderValue::from_static(r#"Digest realm="r", nonce="n1", algorithm=MD5, qop="auth""#),
        );
        multi.append(
            header::WWW_AUTHENTICATE,
            HeaderValue::from_static(
                r#"Digest realm="r", nonce="n2", algorithm=SHA-256-sess, qop="auth""#,
            ),
        );
        let picked = select_digest_challenge(&multi).expect("prefer sha256-sess");
        assert!(picked.algorithm.eq_ignore_ascii_case("SHA-256-SESS"));
        assert_eq!(picked.nonce, "n2");
    }

    #[test]
    fn xml_parser_rejects_doctype_custom_entities_limits_and_bad_hrefs() {
        let space_id = Uuid::new_v4();
        let root = Url::parse(&format!("https://dav.example.test/tk/tktermial/v1/spaces/{space_id}/")).unwrap();
        let req = root.join("devices/").unwrap();

        // 合法 XML + 预定义实体与合法数字引用。
        let ok_xml = format!(
            r#"<?xml version="1.0" encoding="utf-8"?>
            <D:multistatus xmlns:D="DAV:">
              <D:response><D:href>/tk/tktermial/v1/spaces/{space_id}/devices/&#x61;bc/</D:href></D:response>
            </D:multistatus>"#
        );
        let hrefs = parse_propfind_hrefs(ok_xml.as_bytes(), &req, &root).expect("valid xml");
        assert_eq!(hrefs, vec![String::from("devices/abc/")]);

        // 无条件拒收所有 DocType（即便无 ENTITY）。
        let doctype_xml = r#"<?xml version="1.0"?><!DOCTYPE html><D:multistatus xmlns:D="DAV:"/>"#;
        assert_eq!(
            parse_propfind_hrefs(doctype_xml.as_bytes(), &req, &root),
            Err(SyncAdapterError::Corrupt)
        );

        // 拒绝未知/自定义实体引用 GeneralRef 与 XML 1.0 非法控制字符引用。
        let ent_xml = format!(
            r#"<D:multistatus xmlns:D="DAV:"><D:response><D:href>/tk/tktermial/v1/spaces/{space_id}/&xxe;</D:href></D:response></D:multistatus>"#
        );
        assert_eq!(
            parse_propfind_hrefs(ent_xml.as_bytes(), &req, &root),
            Err(SyncAdapterError::Corrupt)
        );
        let ctrl_xml = format!(
            r#"<D:multistatus xmlns:D="DAV:"><D:response><D:href>/tk/tktermial/v1/spaces/{space_id}/&#x01;</D:href></D:response></D:multistatus>"#
        );
        assert_eq!(
            parse_propfind_hrefs(ctrl_xml.as_bytes(), &req, &root),
            Err(SyncAdapterError::Corrupt)
        );
        // userinfo href 拒收。
        assert_eq!(
            validate_and_resolve_href(
                &format!("https://user:pass@dav.example.test/tk/tktermial/v1/spaces/{space_id}/space.enc"),
                &req,
                &root,
            ),
            Err(SyncAdapterError::Unsupported)
        );

        // 拒收嵌套深度 > 16。
        let deep = format!(
            "{}{}",
            "<a>".repeat(MAX_PROPFIND_XML_DEPTH + 1),
            "</a>".repeat(MAX_PROPFIND_XML_DEPTH + 1)
        );
        assert_eq!(
            parse_propfind_hrefs(deep.as_bytes(), &req, &root),
            Err(SyncAdapterError::Corrupt)
        );

        // <D:href> 双重编码 / %2f / %5c / %00 / \ / .. / . / 跨前缀全部拒收。
        for bad_href in [
            format!("/tk/tktermial/v1/spaces/{space_id}/%252e%252e/secret"),
            format!("/tk/tktermial/v1/spaces/{space_id}/a%2fb"),
            format!("/tk/tktermial/v1/spaces/{space_id}/a%5cb"),
            format!("/tk/tktermial/v1/spaces/{space_id}/a%00b"),
            format!("/tk/tktermial/v1/spaces/{space_id}/a\\b"),
            format!("/tk/tktermial/v1/spaces/{space_id}/../other"),
            format!("/tk/tktermial/v1/spaces/{space_id}/./space.enc"),
            String::from("/tk/tktermial/v1/spaces/00000000-0000-0000-0000-000000000000/space.enc"),
            format!("https://evil.example.test/tk/tktermial/v1/spaces/{space_id}/space.enc"),
        ] {
            assert!(
                validate_and_resolve_href(&bad_href, &req, &root).is_err(),
                "should reject href: {bad_href}"
            );
        }
    }
}
