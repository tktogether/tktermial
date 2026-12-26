//! WebDAV 与 S3 适配器共享的硬化 HTTP / 回环校验 / 流式读取 / XML 防护原语。
//!
//! 由 `core/src/sync/webdav.rs` 零语义变更抽离，避免协议适配器重复实现安全边界。
//! 注意：[`append_encoded_segments`] 使用 WebDAV `PATH_SEGMENT_ENCODE_SET`，
//! **S3 / AWS SigV4 严禁复用该函数**，必须使用 `s3::sigv4_uri_encode`（RFC 3986 unreserved）。

use std::net::{IpAddr, SocketAddr};
use std::time::Duration;

use percent_encoding::{AsciiSet, CONTROLS, utf8_percent_encode};
use reqwest::header::{self, HeaderMap};
use reqwest::{Client, Response, StatusCode, Url, redirect};

use crate::fs_guard;
use crate::sync::scheduler::SyncAdapterError;

/// 连接超时（秒）。
pub const CONNECT_TIMEOUT_SECS: u64 = 10;
/// 单请求超时（秒）。
pub const REQUEST_TIMEOUT_SECS: u64 = 30;
/// `test_connection` 总超时（秒）。
pub const PROBE_TIMEOUT_SECS: u64 = 15;
/// 手工重定向最大跳数。
pub const MAX_REDIRECTS: usize = 3;
/// `Retry-After` 最大截断秒数。
pub const MAX_RETRY_AFTER_SECS: u64 = 300;
/// XML 响应体硬上限（4 MiB）。
pub const MAX_XML_BYTES: usize = 4 * 1024 * 1024;
/// XML 最大节点数。
pub const MAX_XML_NODES: usize = 50_000;
/// XML 最大嵌套深度。
pub const MAX_XML_DEPTH: usize = 16;
/// `TKREC1\0\0` 记录密文硬上限（16 MiB）。
pub const MAX_RECORD_ENVELOPE_BYTES: usize = 16 * 1024 * 1024;

/// RFC 3986 WebDAV 路径段安全编码集（保留 unreserved 字符）。
/// 仅限 WebDAV 使用；S3 / AWS SigV4 严禁复用。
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

/// 剥离 IPv6 方括号与 FQDN 尾部点号，用于严格回环主机白名单判定。
pub fn normalize_host_for_policy(host: &str) -> String {
    let unbracketed = host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host);
    unbracketed.trim_end_matches('.').to_ascii_lowercase()
}

/// 判断归一化主机是否属于允许的本机回环白名单。
pub fn is_allowed_loopback_host(normalized_host: &str) -> bool {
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

/// 解析与校验同步后端 endpoint URL，返回 `(base_url, normalized_host, is_loopback_http)`。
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
pub fn url_origin(url: &Url) -> Option<(String, String, u16)> {
    let host = normalize_host_for_policy(url.host_str()?);
    let port = url.port_or_known_default()?;
    Some((url.scheme().to_ascii_lowercase(), host, port))
}

/// 将 `host`（如 `localhost` / `localhost.`）解析并验证全部返回 IP 均满足 `is_loopback()`。
pub async fn resolve_verified_loopback_addrs(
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

/// 构建硬化后的 `reqwest::Client`（幂等安装 `rustls` `ring` provider）。
pub async fn build_hardened_client(
    base_url: &Url,
    clean_host: &str,
    is_loopback_http: bool,
    request_timeout: Duration,
) -> Result<Client, SyncAdapterError> {
    ensure_rustls_ring_provider();
    let mut builder = Client::builder()
        .redirect(redirect::Policy::none())
        .connect_timeout(Duration::from_secs(CONNECT_TIMEOUT_SECS))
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

/// 解析 `Retry-After` 响应头（仅接受非负整数秒，截断上限 `300s`）。
pub fn parse_retry_after_secs(headers: &HeaderMap) -> Option<u64> {
    let raw = headers.get(header::RETRY_AFTER)?.to_str().ok()?.trim();
    let secs = raw.parse::<u64>().ok()?;
    Some(secs.min(MAX_RETRY_AFTER_SECS))
}

/// 小写十六进制编码。
pub fn hex_lower(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

/// 检查原始或解码文本中是否存在禁止的百分比双重编码/穿越序列。
pub fn has_dangerous_encoded_sequence(raw: &str) -> bool {
    let lower = raw.to_ascii_lowercase();
    lower.contains("%2f")
        || lower.contains("%5c")
        || lower.contains("%00")
        || lower.contains('\\')
}

/// 严格校验 XML `GeneralRef`（仅允许 5 个标准预定义实体及合法非空数字字符引用）。
pub fn resolve_allowed_general_ref(
    ent: &quick_xml::events::BytesRef<'_>,
) -> Result<String, SyncAdapterError> {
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

/// 提取 XML 元素的本地名（剥离命名空间前缀）。
pub fn xml_local_name(raw_name: &str) -> &str {
    match raw_name.rfind(':') {
        Some(pos) => &raw_name[pos + 1..],
        None => raw_name,
    }
}

/// 流式限流读取响应体（严禁信任 `Content-Length`）。
pub async fn read_body_bounded(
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

/// 将 `reqwest::Error` 映射为固定脱敏的 [`SyncAdapterError`]。
pub fn map_reqwest_error(err: &reqwest::Error) -> SyncAdapterError {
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

/// 将 HTTP 状态码映射为固定脱敏的 [`SyncAdapterError`]。
pub fn map_http_status(status: StatusCode) -> SyncAdapterError {
    match status.as_u16() {
        401 => SyncAdapterError::Auth,
        403 => SyncAdapterError::Permission,
        404 => SyncAdapterError::NotFound,
        409 | 412 => SyncAdapterError::Conflict,
        429 | 503 => SyncAdapterError::RateLimited,
        _ => SyncAdapterError::Network,
    }
}

/// 提取并校验 `ETag` 响应头（拒绝空值及控制字符）。
pub fn extract_etag(headers: &HeaderMap) -> Option<String> {
    headers
        .get(header::ETAG)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && !s.bytes().any(|b| b < 0x20 || b == 0x7F))
}

/// 校验对象相对路径无穿越/空段/禁用字符。
pub fn validate_rel_path(rel_path: &str) -> Result<Vec<&str>, SyncAdapterError> {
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

/// 追加并按 WebDAV `PATH_SEGMENT_ENCODE_SET` 编码路径分段。
/// 仅限 WebDAV 使用；S3 / AWS SigV4 严禁复用。
pub fn append_encoded_segments(
    base: &Url,
    segments: &[&str],
    trailing_slash: bool,
) -> Result<Url, SyncAdapterError> {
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
