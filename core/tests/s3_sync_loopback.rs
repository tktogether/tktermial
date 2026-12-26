//! Phase 2b 真实进程内 HTTP S3 Loopback 集成测试（含独立 AWS SigV4 验签器）。
//!
//! 覆盖矩阵：
//! 1. 双模拟设备 A/B 端到端推拉收敛、非空 `base_url.path()`（`/minio/s3`）与云端字节/Key 零明文；
//! 2. 只读 `test_connection`（仅签名 `HEAD`、零写入）与 STS `x-amz-security-token` 验签；
//! 3. `F-1` + `F-9`：`put_record` `501` 仅关闭 `supports_if_none_match` 绝不关闭 `supports_if_match`；
//!    `space.enc`/`manifest.enc` 仍发 `If-Match` 且遇 `501`/`400` fail-closed；空/空白 ETag 拒发返 `Corrupt`；
//! 4. `ListObjectsV2` 多页分页（强制 `max-keys=1`）、空 token、重复 token、超 `MAX_LIST_PAGES` 拦截与规范 UUID 过滤；
//! 5. `404` 严格区分（空体 / `NoSuchKey` → `Ok(None)`；`NoSuchBucket` / 非 XML / HTML → `NotFound`；
//!    超 `64 KiB` / 畸形 XML / `DocType` → `Corrupt`）、`RequestTimeTooSkewed` → `ClockSkew`、零回显 `<Message>`；
//! 6. 任意 `3xx` 重定向（`301`/`302`/`303`/`307`/`308`）一律拒收返 `Unsupported`，第二端口 `0` 请求；
//! 7. `DocType` / 恶意 `<Key>` 拒收；
//! 8. SEC-1 `host-owned` 凭证导入强置 `LegacyUnconfirmed` + `target == None` 且禁 `keep_both`。

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use hmac::{Hmac, KeyInit, Mac};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use uuid::Uuid;
use zeroize::Zeroizing;

use tk_core::credential_target::{CredentialTarget, HostBindingState};
use tk_core::credentials::CredentialStore;
use tk_core::sync::crypto::{
    DeviceKeypair, KEY_LEN, KdfParams, SALT_LEN, WrapPurpose, random_bytes, wrap_root_key_verified,
};
use tk_core::sync::engine::{
    PendingPushItem, SyncRoundInput, SyncRunOutcomeStatus, run_replica_sync_round,
};
use tk_core::sync::http_client::{ensure_rustls_ring_provider, hex_lower};
use tk_core::sync::merge::{
    CredentialPayload, CredentialPayloadKind, MergeError, TotpPayload,
    apply_imported_host_owned_credential, validate_conflict_resolution,
};
use tk_core::sync::model::{
    ConflictResolution, DeviceEntry, DeviceReplicaFingerprints, RecordKind,
    Revision, SPACE_PROTOCOL_VERSION, SpaceManifest, compute_content_hash,
    encode_base64_standard,
};
use tk_core::sync::s3::{MAX_LIST_PAGES, MAX_S3_ERROR_XML_BYTES, S3Adapter, S3AdapterConfig};
use tk_core::sync::scheduler::{SyncAdapterError, SyncReplicaAdapter};

const TEST_AK: &str = "AKIA-LOOPBACK-TEST";
const TEST_SK: &str = "sk-loopback-secret-value-9999";
const TEST_REGION: &str = "us-east-1";
const TEST_BUCKET: &str = "tk-sync-bucket";

#[derive(Clone, Debug)]
struct ExpectedCreds {
    access_key_id: String,
    secret_access_key: String,
    session_token: Option<String>,
    region: String,
}

impl Default for ExpectedCreds {
    fn default() -> Self {
        Self {
            access_key_id: String::from(TEST_AK),
            secret_access_key: String::from(TEST_SK),
            session_token: None,
            region: String::from(TEST_REGION),
        }
    }
}

#[derive(Clone)]
enum ForcedResponse {
    Raw {
        status: u16,
        reason: &'static str,
        content_type: &'static str,
        body: Vec<u8>,
        extra_headers: Vec<(String, String)>,
    },
    InfiniteListPages {
        prefix: String,
    },
    DuplicateTokenList {
        token: String,
    },
}

struct MockS3State {
    creds: ExpectedCreds,
    mount_prefix: String,
    objects: BTreeMap<String, (Vec<u8>, String)>,
    etag_seq: u64,
    writes_count: usize,
    requests_seen: Vec<(String, String, Option<String>)>, // (method, raw_target, if_match)
    sig_failures: usize,
    reject_if_none_match_501: bool,
    reject_if_match_status: Option<u16>,
    force_max_keys_override: Option<usize>,
    force_next: Option<ForcedResponse>,
    force_put_manifest_412_once: bool,
    list_page_counter: usize,
}

impl MockS3State {
    fn new(mount_prefix: &str, creds: ExpectedCreds) -> Self {
        Self {
            creds,
            mount_prefix: mount_prefix.trim_matches('/').to_string(),
            objects: BTreeMap::new(),
            etag_seq: 0,
            writes_count: 0,
            requests_seen: Vec::new(),
            sig_failures: 0,
            reject_if_none_match_501: false,
            reject_if_match_status: None,
            force_max_keys_override: None,
            force_next: None,
            force_put_manifest_412_once: false,
            list_page_counter: 0,
        }
    }

    fn next_etag(&mut self) -> String {
        self.etag_seq += 1;
        format!("\"s3-etag-{}\"", self.etag_seq)
    }
}

struct MockS3Server {
    base_url: String,
    state: Arc<Mutex<MockS3State>>,
    shutdown: tokio::sync::oneshot::Sender<()>,
}

impl MockS3Server {
    async fn start(mount_prefix: &str, creds: ExpectedCreds) -> Self {
        ensure_rustls_ring_provider();
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind s3");
        let port = listener.local_addr().unwrap().port();
        let state = Arc::new(Mutex::new(MockS3State::new(mount_prefix, creds)));
        let st_clone = Arc::clone(&state);
        let (tx, mut rx) = tokio::sync::oneshot::channel::<()>();

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut rx => break,
                    res = listener.accept() => {
                        let Ok((stream, _)) = res else { break; };
                        let st = Arc::clone(&st_clone);
                        tokio::spawn(async move {
                            let _ = handle_s3_conn(stream, st).await;
                        });
                    }
                }
            }
        });

        let mount = mount_prefix.trim_matches('/');
        let base_url = if mount.is_empty() {
            format!("http://127.0.0.1:{port}")
        } else {
            format!("http://127.0.0.1:{port}/{mount}")
        };
        Self {
            base_url,
            state,
            shutdown: tx,
        }
    }

    fn stop(self) {
        let _ = self.shutdown.send(());
    }
}

fn sha256_hex(data: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(data);
    hex_lower(&h.finalize())
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut mac = <Hmac<Sha256> as KeyInit>::new_from_slice(key).unwrap();
    mac.update(data);
    let b = mac.finalize().into_bytes();
    let mut out = [0u8; 32];
    out.copy_from_slice(&b);
    out
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn pct_decode_query_val(raw: &str) -> String {
    let mut bytes = Vec::with_capacity(raw.len());
    let b = raw.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len()
            && let Ok(hex) = std::str::from_utf8(&b[i + 1..i + 3])
            && let Ok(v) = u8::from_str_radix(hex, 16)
        {
            bytes.push(v);
            i += 3;
            continue;
        }
        bytes.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

fn parse_query_map(qs: &str) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    if qs.is_empty() {
        return map;
    }
    for pair in qs.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            map.insert(pct_decode_query_val(k), pct_decode_query_val(v));
        }
    }
    map
}

fn verify_sigv4(
    method: &str,
    raw_target: &str,
    headers: &BTreeMap<String, String>,
    body: &[u8],
    expected: &ExpectedCreds,
) -> Result<(), &'static str> {
    let auth = headers.get("authorization").ok_or("MissingAuth")?;
    let rest = auth
        .strip_prefix("AWS4-HMAC-SHA256 ")
        .ok_or("BadScheme")?;
    let mut credential = None;
    let mut signed_headers = None;
    let mut signature = None;
    for part in rest.split(',') {
        let p = part.trim();
        if let Some(v) = p.strip_prefix("Credential=") {
            credential = Some(v);
        } else if let Some(v) = p.strip_prefix("SignedHeaders=") {
            signed_headers = Some(v);
        } else if let Some(v) = p.strip_prefix("Signature=") {
            signature = Some(v);
        }
    }
    let credential = credential.ok_or("MissingCred")?;
    let signed_headers = signed_headers.ok_or("MissingSignedHeaders")?;
    let signature = signature.ok_or("MissingSig")?;

    let mut cred_parts = credential.split('/');
    let ak = cred_parts.next().ok_or("BadCred")?;
    let date_stamp = cred_parts.next().ok_or("BadCred")?;
    let region = cred_parts.next().ok_or("BadCred")?;
    let service = cred_parts.next().ok_or("BadCred")?;
    let term = cred_parts.next().ok_or("BadCred")?;

    if ak != expected.access_key_id {
        return Err("InvalidAccessKeyId");
    }
    if region != expected.region || service != "s3" || term != "aws4_request" {
        return Err("AuthorizationHeaderMalformed");
    }
    if expected.session_token.as_deref() != headers.get("x-amz-security-token").map(String::as_str) {
        return Err("InvalidToken");
    }

    let payload_hash = sha256_hex(body);
    let sent_payload_hash = headers.get("x-amz-content-sha256").ok_or("MissingPayloadHash")?;
    if sent_payload_hash != &payload_hash {
        return Err("XAmzContentSHA256Mismatch");
    }
    let amz_date = headers.get("x-amz-date").ok_or("MissingDate")?;
    if !amz_date.starts_with(date_stamp) {
        return Err("RequestTimeTooSkewed");
    }

    let (path, qs) = raw_target.split_once('?').unwrap_or((raw_target, ""));
    let mut canonical_headers = String::new();
    for h in signed_headers.split(';') {
        let val = headers.get(h).ok_or("MissingSignedHeader")?;
        canonical_headers.push_str(h);
        canonical_headers.push(':');
        canonical_headers.push_str(val.trim());
        canonical_headers.push('\n');
    }
    let canonical_req = format!(
        "{method}\n{path}\n{qs}\n{canonical_headers}\n{signed_headers}\n{payload_hash}"
    );
    let scope = format!("{date_stamp}/{region}/s3/aws4_request");
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{}",
        sha256_hex(canonical_req.as_bytes())
    );
    let k_date = hmac_sha256(format!("AWS4{}", expected.secret_access_key).as_bytes(), date_stamp.as_bytes());
    let k_region = hmac_sha256(&k_date, region.as_bytes());
    let k_service = hmac_sha256(&k_region, b"s3");
    let k_signing = hmac_sha256(&k_service, b"aws4_request");
    let expected_sig = hex_lower(&hmac_sha256(&k_signing, string_to_sign.as_bytes()));
    if expected_sig != signature {
        return Err("SignatureDoesNotMatch");
    }
    Ok(())
}

async fn read_http_request(
    stream: &mut TcpStream,
) -> Option<(String, String, BTreeMap<String, String>, Vec<u8>)> {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let header_end;
    loop {
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            header_end = pos;
            break;
        }
        if buf.len() > 64 * 1024 {
            return None;
        }
    }
    let header_str = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let mut lines = header_str.split("\r\n");
    let req_line = lines.next()?;
    let mut parts = req_line.split_whitespace();
    let method = parts.next()?.to_string();
    let raw_target = parts.next()?.to_string();
    let mut headers = BTreeMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    let content_len = headers
        .get("content-length")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(0);
    let mut body = buf[header_end + 4..].to_vec();
    while body.len() < content_len {
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&tmp[..n]);
    }
    body.truncate(content_len);
    Some((method, raw_target, headers, body))
}

async fn write_http_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    content_type: &str,
    extra_headers: &[(String, String)],
    body: &[u8],
    is_head: bool,
) {
    let mut resp = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n",
        body.len()
    );
    for (k, v) in extra_headers {
        resp.push_str(&format!("{k}: {v}\r\n"));
    }
    resp.push_str("\r\n");
    let _ = stream.write_all(resp.as_bytes()).await;
    if !is_head && !body.is_empty() {
        let _ = stream.write_all(body).await;
    }
}

fn s3_err_xml(code: &str, message: &str) -> Vec<u8> {
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?><Error><Code>{code}</Code><Message>{message}</Message><RequestId>req-mock</RequestId></Error>"
    )
    .into_bytes()
}

async fn handle_s3_conn(mut stream: TcpStream, state: Arc<Mutex<MockS3State>>) -> Option<()> {
    let (method, raw_target, headers, body) = read_http_request(&mut stream).await?;
    let is_head = method == "HEAD";
    let (path, qs) = raw_target.split_once('?').unwrap_or((raw_target.as_str(), ""));

    let (creds, mount_prefix, forced) = {
        let mut st = state.lock().unwrap();
        st.requests_seen.push((
            method.clone(),
            raw_target.clone(),
            headers.get("if-match").cloned(),
        ));
        let forced = match &st.force_next {
            Some(ForcedResponse::InfiniteListPages { .. }) => st.force_next.clone(),
            _ => st.force_next.take(),
        };
        (st.creds.clone(), st.mount_prefix.clone(), forced)
    };

    if let Err(code) = verify_sigv4(&method, &raw_target, &headers, &body, &creds) {
        state.lock().unwrap().sig_failures += 1;
        let xml = s3_err_xml(code, "sigv4-check-failed");
        write_http_response(&mut stream, 403, "Forbidden", "application/xml", &[], &xml, is_head).await;
        return Some(());
    }

    if let Some(f) = forced {
        match f {
            ForcedResponse::Raw {
                status,
                reason,
                content_type,
                body: fb,
                extra_headers,
            } => {
                write_http_response(&mut stream, status, reason, content_type, &extra_headers, &fb, is_head).await;
                return Some(());
            }
            ForcedResponse::InfiniteListPages { prefix } => {
                let n = {
                    let mut st = state.lock().unwrap();
                    st.list_page_counter += 1;
                    st.list_page_counter
                };
                let xml = format!(
                    r#"<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>tok-{n}</NextContinuationToken><Contents><Key>{prefix}records/bookmark/00/p{n}.enc</Key></Contents></ListBucketResult>"#
                );
                write_http_response(&mut stream, 200, "OK", "application/xml", &[], xml.as_bytes(), is_head).await;
                return Some(());
            }
            ForcedResponse::DuplicateTokenList { token } => {
                let xml = format!(
                    r#"<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>{token}</NextContinuationToken></ListBucketResult>"#
                );
                write_http_response(&mut stream, 200, "OK", "application/xml", &[], xml.as_bytes(), is_head).await;
                return Some(());
            }
        }
    }

    // 剥离 mount_prefix 和 bucket（path-style）。
    let trimmed = path.trim_start_matches('/');
    let after_mount = if mount_prefix.is_empty() {
        trimmed
    } else if let Some(rest) = trimmed.strip_prefix(&mount_prefix) {
        rest.trim_start_matches('/')
    } else {
        let xml = s3_err_xml("NoSuchBucket", "mount-mismatch");
        write_http_response(&mut stream, 404, "Not Found", "application/xml", &[], &xml, is_head).await;
        return Some(());
    };
    let (bucket, key) = match after_mount.split_once('/') {
        Some((b, k)) => (b, k),
        None => (after_mount, ""),
    };
    if bucket != TEST_BUCKET {
        let xml = s3_err_xml("NoSuchBucket", "missing-bucket");
        write_http_response(&mut stream, 404, "Not Found", "application/xml", &[], &xml, is_head).await;
        return Some(());
    }

    match method.as_str() {
        "HEAD" if key.is_empty() => {
            write_http_response(&mut stream, 200, "OK", "application/octet-stream", &[], &[], true).await;
        }
        "HEAD" => {
            let entry = state.lock().unwrap().objects.get(key).cloned();
            match entry {
                Some((data, etag)) => {
                    let hdrs = vec![
                        (String::from("ETag"), etag),
                        (String::from("Content-Length"), data.len().to_string()),
                    ];
                    write_http_response(&mut stream, 200, "OK", "application/octet-stream", &hdrs, &[], true).await;
                }
                None => {
                    write_http_response(&mut stream, 404, "Not Found", "application/xml", &[], &[], true).await;
                }
            }
        }
        "GET" if key.is_empty() => {
            let q = parse_query_map(qs);
            if q.get("list-type").map(String::as_str) != Some("2") {
                write_http_response(&mut stream, 400, "Bad Request", "application/xml", &[], &s3_err_xml("InvalidArgument", "missing list-type=2"), false).await;
                return Some(());
            }
            let prefix = q.get("prefix").map(String::as_str).unwrap_or("");
            let delimiter = q.get("delimiter").map(String::as_str);
            let start_idx = q
                .get("continuation-token")
                .and_then(|s| s.parse::<usize>().ok())
                .unwrap_or(0);
            let (items, max_keys) = {
                let st = state.lock().unwrap();
                let req_mk = q
                    .get("max-keys")
                    .and_then(|s| s.parse::<usize>().ok())
                    .unwrap_or(1000);
                let mk = st.force_max_keys_override.map(|o| o.min(req_mk)).unwrap_or(req_mk).max(1);
                let mut keys: Vec<String> = Vec::new();
                let mut prefixes: BTreeSet<String> = BTreeSet::new();
                for k in st.objects.keys() {
                    if let Some(rest) = k.strip_prefix(prefix) {
                        if let Some(delim) = delimiter
                            && let Some(pos) = rest.find(delim)
                        {
                            prefixes.insert(format!("{prefix}{}", &rest[..pos + delim.len()]));
                        } else {
                            keys.push(k.clone());
                        }
                    }
                }
                let mut combined: Vec<(bool, String)> = keys.into_iter().map(|k| (false, k)).collect();
                combined.extend(prefixes.into_iter().map(|p| (true, p)));
                combined.sort_by(|a, b| a.1.cmp(&b.1));
                (combined, mk)
            };

            let end_idx = (start_idx + max_keys).min(items.len());
            let is_truncated = end_idx < items.len();
            let mut xml = format!(
                r#"<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>{is_truncated}</IsTruncated>"#
            );
            if is_truncated {
                xml.push_str(&format!("<NextContinuationToken>{end_idx}</NextContinuationToken>"));
            }
            for (is_prefix, val) in &items[start_idx..end_idx] {
                if *is_prefix {
                    xml.push_str(&format!("<CommonPrefixes><Prefix>{}</Prefix></CommonPrefixes>", xml_escape(val)));
                } else {
                    xml.push_str(&format!("<Contents><Key>{}</Key></Contents>", xml_escape(val)));
                }
            }
            xml.push_str("</ListBucketResult>");
            write_http_response(&mut stream, 200, "OK", "application/xml", &[], xml.as_bytes(), false).await;
        }
        "GET" => {
            let entry = state.lock().unwrap().objects.get(key).cloned();
            match entry {
                Some((data, etag)) => {
                    let hdrs = vec![(String::from("ETag"), etag)];
                    write_http_response(&mut stream, 200, "OK", "application/octet-stream", &hdrs, &data, false).await;
                }
                None => {
                    let xml = s3_err_xml("NoSuchKey", "key-missing");
                    write_http_response(&mut stream, 404, "Not Found", "application/xml", &[], &xml, false).await;
                }
            }
        }
        "PUT" => {
            enum PutReply {
                Ok { etag: String },
                Status { status: u16, reason: &'static str, code: &'static str, msg: &'static str },
            }
            let reply = {
                let mut st = state.lock().unwrap();
                if headers.get("if-none-match").map(String::as_str) == Some("*") {
                    if st.reject_if_none_match_501 {
                        PutReply::Status {
                            status: 501,
                            reason: "Not Implemented",
                            code: "NotImplemented",
                            msg: "if-none-match-unsupported",
                        }
                    } else if st.objects.contains_key(key) {
                        PutReply::Status {
                            status: 412,
                            reason: "Precondition Failed",
                            code: "PreconditionFailed",
                            msg: "already-exists",
                        }
                    } else {
                        let etag = st.next_etag();
                        st.objects.insert(key.to_string(), (body, etag.clone()));
                        st.writes_count += 1;
                        PutReply::Ok { etag }
                    }
                } else if let Some(if_match) = headers.get("if-match") {
                    if let Some(status) = st.reject_if_match_status {
                        let reason = if status == 501 { "Not Implemented" } else { "Bad Request" };
                        let code = if status == 501 { "NotImplemented" } else { "InvalidRequest" };
                        PutReply::Status {
                            status,
                            reason,
                            code,
                            msg: "no-if-match",
                        }
                    } else if key.ends_with("space.enc") && st.force_put_manifest_412_once {
                        st.force_put_manifest_412_once = false;
                        PutReply::Status {
                            status: 412,
                            reason: "Precondition Failed",
                            code: "PreconditionFailed",
                            msg: "etag-mismatch",
                        }
                    } else if st.objects.get(key).map(|(_, e)| e.as_str()) != Some(if_match.as_str()) {
                        PutReply::Status {
                            status: 412,
                            reason: "Precondition Failed",
                            code: "PreconditionFailed",
                            msg: "etag-mismatch",
                        }
                    } else {
                        let etag = st.next_etag();
                        st.objects.insert(key.to_string(), (body, etag.clone()));
                        st.writes_count += 1;
                        PutReply::Ok { etag }
                    }
                } else {
                    let etag = st.next_etag();
                    st.objects.insert(key.to_string(), (body, etag.clone()));
                    st.writes_count += 1;
                    PutReply::Ok { etag }
                }
            };
            match reply {
                PutReply::Ok { etag } => {
                    let hdrs = vec![(String::from("ETag"), etag)];
                    write_http_response(&mut stream, 200, "OK", "application/octet-stream", &hdrs, &[], false).await;
                }
                PutReply::Status { status, reason, code, msg } => {
                    let xml = s3_err_xml(code, msg);
                    write_http_response(&mut stream, status, reason, "application/xml", &[], &xml, false).await;
                }
            }
        }
        "DELETE" => {
            {
                let mut st = state.lock().unwrap();
                let removed = st.objects.remove(key);
                if removed.is_some() {
                    st.writes_count += 1;
                }
            }
            write_http_response(&mut stream, 204, "No Content", "application/octet-stream", &[], &[], false).await;
        }
        _ => {
            write_http_response(&mut stream, 405, "Method Not Allowed", "application/xml", &[], &[], false).await;
        }
    }
    Some(())
}

async fn build_adapter(
    base_url: &str,
    space_id: Uuid,
    prefix: &str,
    session_token: Option<&str>,
) -> S3Adapter {
    S3Adapter::new(S3AdapterConfig {
        replica_id: String::from("s3-rep-1"),
        endpoint_url: base_url.to_string(),
        region: String::from("US-East-1"), // 故意大写，验证归一化！
        bucket: String::from(TEST_BUCKET),
        path_prefix: prefix.to_string(),
        path_style: true,
        space_id,
        access_key_id: Zeroizing::new(String::from(TEST_AK)),
        secret_access_key: Zeroizing::new(String::from(TEST_SK)),
        session_token: session_token.map(|s| Zeroizing::new(s.to_string())),
        allow_insecure_http_loopback: true,
        request_timeout: Some(Duration::from_secs(10)),
    })
    .await
    .expect("build s3 adapter")
}

#[tokio::test]
async fn dual_device_end_to_end_convergence_and_zero_plaintext() {
    let srv = MockS3Server::start("/minio/s3", ExpectedCreds::default()).await;
    let space_id = Uuid::new_v4();
    let root_key = random_bytes::<KEY_LEN>().unwrap();
    let now_ms = 1_790_000_000_000i64;

    let kp_a = DeviceKeypair::generate().unwrap();
    let kp_b = DeviceKeypair::generate().unwrap();
    let dev_a = Uuid::new_v4();
    let dev_b = Uuid::new_v4();

    let pw = wrap_root_key_verified(&[0x11; KEY_LEN], &root_key, space_id, WrapPurpose::Passphrase, 1).unwrap();
    let rec = wrap_root_key_verified(&[0x22; KEY_LEN], &root_key, space_id, WrapPurpose::Recovery, 1).unwrap();
    let manifest = SpaceManifest {
        space_id,
        protocol_version: SPACE_PROTOCOL_VERSION,
        key_epoch: 1,
        kdf_params: KdfParams::default_production(),
        salt: [0x33u8; SALT_LEN],
        passphrase_wrapped_root_key: pw.to_vec(),
        recovery_wrapped_root_key: rec.to_vec(),
        created_at_unix_ms: now_ms,
        credential_sync_enabled: true,
        device_registry: vec![
            DeviceEntry {
                device_id: dev_a,
                ed25519_pubkey_b64: encode_base64_standard(&kp_a.public_key()),
                display_name: String::from("Device A"),
                added_at_unix_ms: now_ms,
            },
            DeviceEntry {
                device_id: dev_b,
                ed25519_pubkey_b64: encode_base64_standard(&kp_b.public_key()),
                display_name: String::from("Device B"),
                added_at_unix_ms: now_ms,
            },
        ],
        revoked_devices: Vec::new(),
        transfer_history_cleared_at_unix_ms: None,
        command_history_cleared_at_unix_ms: None,
    };

    let adapter_a = build_adapter(&srv.base_url, space_id, "tk-prod", None).await;
    let adapter_b = build_adapter(&srv.base_url, space_id, "tk-prod", None).await;

    let fp_common = DeviceReplicaFingerprints {
        auto: [adapter_a.replica_fingerprint().to_string()].into_iter().collect(),
        delayed: BTreeSet::new(),
    };

    let secret_host = "prod-secret-host-99.internal.test";
    let secret_user = "ops-secret-user-s3";
    let secret_pass = "UltraSecretPass!S3#2026";
    let payload_a = serde_json::json!({
        "host": secret_host,
        "username": secret_user,
        "password": secret_pass,
    });
    let payload_bytes = serde_json::to_vec(&payload_a).unwrap();
    let rec_id = format!("bookmark:{}", Uuid::new_v4());
    let rev_a = Revision { counter: 1, device_id: dev_a };
    let hash_a = compute_content_hash(&payload_bytes);

    let out_a = run_replica_sync_round(
        &adapter_a,
        SyncRoundInput {
            space_id,
            device_id: dev_a,
            device_display_name: String::from("Device A"),
            key_epoch: 1,
            root_key,
            previous_root_keys: BTreeMap::new(),
            device_keypair: &kp_a,
            manifest: manifest.clone(),
            self_manifest_seq: 0,
            device_manifest_seqs: BTreeMap::new(),
            device_manifest_hashes: BTreeMap::new(),
            known_active_devices: BTreeSet::new(),
            monotone_revoked_devices: BTreeSet::new(),
            space_etag: None,
            self_manifest_etag: None,
            local_fingerprints: fp_common.clone(),
            existing_records: BTreeMap::new(),
            pending_pushes: vec![PendingPushItem {
                id: rec_id.clone(),
                kind: RecordKind::Bookmark,
                revision: rev_a,
                content_hash: hash_a,
                deleted: false,
                plaintext: Zeroizing::new(payload_bytes.clone()),
                updated_at_unix_ms: now_ms,
            }],
            vault_locked: false,
            explicit_local_credential_sync: None,
            full_live_fallback: None,
            now_unix_ms: now_ms,
        },
        || false,
    )
    .await;
    assert_eq!(out_a.status, SyncRunOutcomeStatus::Success);
    assert_eq!(out_a.pushed.len(), 1);
    assert!(out_a.redacted_summary.contains("replica_kind=s3"));

    // 确认云端所有 Key 与字节零明文。
    {
        let st = srv.state.lock().unwrap();
        assert_eq!(st.sig_failures, 0, "every SigV4 signature must verify");
        for (k, (v, _)) in &st.objects {
            assert!(!k.contains(secret_host));
            assert!(!k.contains(secret_user));
            assert!(!k.contains(secret_pass));
            let s = String::from_utf8_lossy(v);
            assert!(!s.contains(secret_host));
            assert!(!s.contains(secret_user));
            assert!(!s.contains(secret_pass));
        }
    }

    // 设备 B 拉取并收敛。
    let out_b = run_replica_sync_round(
        &adapter_b,
        SyncRoundInput {
            space_id,
            device_id: dev_b,
            device_display_name: String::from("Device B"),
            key_epoch: 1,
            root_key,
            previous_root_keys: BTreeMap::new(),
            device_keypair: &kp_b,
            manifest: out_a.manifest,
            self_manifest_seq: 0,
            device_manifest_seqs: BTreeMap::new(),
            device_manifest_hashes: BTreeMap::new(),
            known_active_devices: BTreeSet::new(),
            monotone_revoked_devices: BTreeSet::new(),
            space_etag: None,
            self_manifest_etag: None,
            local_fingerprints: fp_common,
            existing_records: BTreeMap::new(),
            pending_pushes: Vec::new(),
            vault_locked: false,
            explicit_local_credential_sync: None,
            full_live_fallback: None,
            now_unix_ms: now_ms + 1000,
        },
        || false,
    )
    .await;
    assert_eq!(out_b.status, SyncRunOutcomeStatus::Success);
    assert_eq!(out_b.pulled.len(), 1);
    assert_eq!(out_b.pulled[0].entry.id, rec_id);
    assert_eq!(out_b.pulled[0].plaintext.as_slice(), payload_bytes.as_slice());
    assert_eq!(srv.state.lock().unwrap().sig_failures, 0);

    srv.stop();
}

#[tokio::test]
async fn test_connection_read_only_head_and_sts_session_token() {
    let srv = MockS3Server::start(
        "",
        ExpectedCreds {
            session_token: Some(String::from("STS-TEMP-TOKEN-ABC")),
            ..ExpectedCreds::default()
        },
    )
    .await;
    let space_id = Uuid::new_v4();
    let adapter = build_adapter(&srv.base_url, space_id, "tk", Some("STS-TEMP-TOKEN-ABC")).await;
    let probe = adapter.test_connection().await.expect("probe ok");
    assert!(probe.reachable);
    assert!(!probe.has_space_manifest);
    assert!(probe.capabilities.supports_pagination);
    assert!(probe.capabilities.supports_conditional_write);
    assert_eq!(probe.capabilities.auth_schemes, vec![String::from("sigv4")]);

    {
        let st = srv.state.lock().unwrap();
        assert_eq!(st.writes_count, 0);
        assert_eq!(st.sig_failures, 0);
        assert!(st.requests_seen.iter().all(|(m, _, _)| m == "HEAD"));
    }

    // 错误 session token 在 GET 请求中返回 XML InvalidToken -> Auth（HEAD 无响应体按 403 -> Permission）。
    let bad_adapter = build_adapter(&srv.base_url, space_id, "tk", Some("WRONG-TOKEN")).await;
    assert_eq!(bad_adapter.get_space_manifest().await.unwrap_err(), SyncAdapterError::Auth);
    assert_eq!(bad_adapter.test_connection().await.unwrap_err(), SyncAdapterError::Permission);

    srv.stop();
}

#[tokio::test]
async fn f1_f9_if_none_match_501_does_not_disable_if_match_and_fail_closed() {
    let srv = MockS3Server::start("", ExpectedCreds::default()).await;
    srv.state.lock().unwrap().reject_if_none_match_501 = true;

    let space_id = Uuid::new_v4();
    let adapter = build_adapter(&srv.base_url, space_id, "tk", None).await;

    // 1. put_record 遇 501 仅关闭 supports_if_none_match，重试成功且 supports_if_match 仍为 true！
    let etag_rec = adapter
        .put_record(String::from("records/bookmark/00/r1.enc"), b"rec1".to_vec(), true)
        .await
        .expect("put_record fallback ok");
    assert!(etag_rec.is_some());
    assert!(!adapter.supports_if_none_match());
    assert!(adapter.supports_if_match());

    // 2. 初始写入 space.enc，拿到 etag1。
    let etag1 = adapter
        .put_space_manifest(b"man-v1".to_vec(), None)
        .await
        .expect("put space v1")
        .expect("etag1");

    // 3. F-9: 空/全空白/CRLF expected_etag 拒发，直接返 Corrupt（零新增请求）。
    let before = srv.state.lock().unwrap().requests_seen.len();
    for bad_etag in ["", "   ", "etag\r\ninj"] {
        assert_eq!(
            adapter
                .put_space_manifest(b"man-bad".to_vec(), Some(bad_etag.to_string()))
                .await
                .unwrap_err(),
            SyncAdapterError::Corrupt
        );
    }
    assert_eq!(srv.state.lock().unwrap().requests_seen.len(), before);

    // 4. F-1: 尽管 supports_if_none_match == false，put_space_manifest 仍必须发 If-Match！
    srv.state.lock().unwrap().force_put_manifest_412_once = true;
    assert_eq!(
        adapter
            .put_space_manifest(b"man-v2".to_vec(), Some(etag1.clone()))
            .await
            .unwrap_err(),
        SyncAdapterError::Conflict
    );
    let last_if_match = srv
        .state
        .lock()
        .unwrap()
        .requests_seen
        .last()
        .and_then(|(_, _, im)| im.clone());
    assert_eq!(last_if_match.as_deref(), Some(etag1.as_str()));

    // 5. F-1: space.enc If-Match 遇 501 fail-closed 返 Unsupported 且绝不覆写！
    srv.state.lock().unwrap().reject_if_match_status = Some(501);
    assert_eq!(
        adapter
            .put_space_manifest(b"man-overwrite".to_vec(), Some(etag1.clone()))
            .await
            .unwrap_err(),
        SyncAdapterError::Unsupported
    );
    assert!(!adapter.supports_if_match());
    let stored = adapter.get_space_manifest().await.unwrap().unwrap();
    assert_eq!(stored.bytes, b"man-v1");

    // 6. If-Match 遇 400 同样 fail-closed 返 Unsupported。
    let adapter2 = build_adapter(&srv.base_url, space_id, "tk", None).await;
    srv.state.lock().unwrap().reject_if_match_status = Some(400);
    assert_eq!(
        adapter2
            .put_space_manifest(b"man-overwrite-2".to_vec(), Some(etag1))
            .await
            .unwrap_err(),
        SyncAdapterError::Unsupported
    );
    assert!(!adapter2.supports_if_match());
    let stored2 = adapter2.get_space_manifest().await.unwrap().unwrap();
    assert_eq!(stored2.bytes, b"man-v1");

    // 7. If-None-Match: * 遇 412 幂等返回 Ok(None)。
    srv.state.lock().unwrap().reject_if_none_match_501 = false;
    let adapter3 = build_adapter(&srv.base_url, space_id, "tk", None).await;
    assert_eq!(
        adapter3
            .put_record(String::from("records/bookmark/00/r1.enc"), b"rec1-dup".to_vec(), true)
            .await
            .unwrap(),
        None
    );

    srv.stop();
}

#[tokio::test]
async fn list_objects_v2_pagination_uuid_filter_and_loop_guards() {
    let srv = MockS3Server::start("", ExpectedCreds::default()).await;
    srv.state.lock().unwrap().force_max_keys_override = Some(1);
    let space_id = Uuid::new_v4();
    let adapter = build_adapter(&srv.base_url, space_id, "tk", None).await;

    let d1 = Uuid::new_v4();
    let d2 = Uuid::new_v4();
    let d_upper = Uuid::new_v4().to_string().to_ascii_uppercase();
    {
        let mut st = srv.state.lock().unwrap();
        let p = format!("tk/tktermial/v1/spaces/{space_id}/");
        st.objects.insert(format!("{p}devices/{d1}/manifest.enc"), (b"m1".to_vec(), "\"e1\"".to_string()));
        st.objects.insert(format!("{p}devices/{d2}/manifest.enc"), (b"m2".to_vec(), "\"e2\"".to_string()));
        st.objects.insert(format!("{p}devices/{d_upper}/manifest.enc"), (b"mu".to_vec(), "\"eu\"".to_string()));
        st.objects.insert(format!("{p}devices/not-a-uuid/manifest.enc"), (b"mx".to_vec(), "\"ex\"".to_string()));
        st.objects.insert(format!("{p}records/bookmark/0a/a.enc"), (b"a".to_vec(), "\"ea\"".to_string()));
        st.objects.insert(format!("{p}records/bookmark/0a/b.enc"), (b"b".to_vec(), "\"eb\"".to_string()));
        st.objects.insert(format!("{p}records/bookmark/0a/c.enc"), (b"c".to_vec(), "\"ec\"".to_string()));
    }

    // 仅保留规范小写连字符 UUID。
    let ids = adapter.list_device_ids().await.expect("list devices");
    let mut expected_ids = vec![d1, d2];
    expected_ids.sort();
    assert_eq!(ids, expected_ids);

    // max-keys=1 强制多页拉齐全部 3 条记录。
    let page = adapter.list_records(RecordKind::Bookmark, Some(0x0a), None).await.expect("list records");
    assert_eq!(page.paths.len(), 3);
    assert!(page.next_cursor.is_none());

    // 重复 token 拦截。
    srv.state.lock().unwrap().force_next = Some(ForcedResponse::DuplicateTokenList {
        token: String::from("same-tok"),
    });
    assert_eq!(
        adapter.list_records(RecordKind::Bookmark, Some(0x0a), Some(String::from("same-tok"))).await.unwrap_err(),
        SyncAdapterError::Corrupt
    );

    // 空 token 拦截。
    srv.state.lock().unwrap().force_next = Some(ForcedResponse::Raw {
        status: 200,
        reason: "OK",
        content_type: "application/xml",
        body: br#"<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken></NextContinuationToken></ListBucketResult>"#.to_vec(),
        extra_headers: Vec::new(),
    });
    assert_eq!(adapter.list_device_ids().await.unwrap_err(), SyncAdapterError::Corrupt);

    // 超过 MAX_LIST_PAGES 拦截。
    let prefix = format!("tk/tktermial/v1/spaces/{space_id}/");
    srv.state.lock().unwrap().force_next = Some(ForcedResponse::InfiniteListPages { prefix });
    assert_eq!(
        adapter.list_records(RecordKind::Bookmark, None, None).await.unwrap_err(),
        SyncAdapterError::Corrupt
    );
    assert_eq!(srv.state.lock().unwrap().list_page_counter, MAX_LIST_PAGES);

    srv.stop();
}

#[tokio::test]
async fn s3_404_distinction_error_xml_sanitization_clock_skew_and_doctype() {
    let srv = MockS3Server::start("", ExpectedCreds::default()).await;
    let space_id = Uuid::new_v4();
    let adapter = build_adapter(&srv.base_url, space_id, "tk", None).await;

    // 1. 404 空体 -> Ok(None)
    srv.state.lock().unwrap().force_next = Some(ForcedResponse::Raw {
        status: 404,
        reason: "Not Found",
        content_type: "text/plain",
        body: Vec::new(),
        extra_headers: Vec::new(),
    });
    assert!(adapter.get_space_manifest().await.unwrap().is_none());

    // 2. 404 NoSuchKey -> Ok(None)
    srv.state.lock().unwrap().force_next = Some(ForcedResponse::Raw {
        status: 404,
        reason: "Not Found",
        content_type: "application/xml",
        body: s3_err_xml("NoSuchKey", "missing-key"),
        extra_headers: Vec::new(),
    });
    assert!(adapter.get_space_manifest().await.unwrap().is_none());

    // 3. 404 NoSuchBucket -> Err(NotFound)
    srv.state.lock().unwrap().force_next = Some(ForcedResponse::Raw {
        status: 404,
        reason: "Not Found",
        content_type: "application/xml",
        body: s3_err_xml("NoSuchBucket", "bucket-gone"),
        extra_headers: Vec::new(),
    });
    assert_eq!(adapter.get_space_manifest().await.unwrap_err(), SyncAdapterError::NotFound);

    // 4. 404 非空非 XML / HTML 404 -> Err(NotFound)（严禁误判 Ok(None)！）
    srv.state.lock().unwrap().force_next = Some(ForcedResponse::Raw {
        status: 404,
        reason: "Not Found",
        content_type: "text/plain",
        body: b"proxy not found".to_vec(),
        extra_headers: Vec::new(),
    });
    assert_eq!(adapter.get_space_manifest().await.unwrap_err(), SyncAdapterError::NotFound);

    srv.state.lock().unwrap().force_next = Some(ForcedResponse::Raw {
        status: 404,
        reason: "Not Found",
        content_type: "text/html",
        body: b"<html><body>404 Not Found</body></html>".to_vec(),
        extra_headers: Vec::new(),
    });
    assert_eq!(adapter.get_space_manifest().await.unwrap_err(), SyncAdapterError::NotFound);

    // 5. 404 超 64 KiB -> Err(Corrupt)
    srv.state.lock().unwrap().force_next = Some(ForcedResponse::Raw {
        status: 404,
        reason: "Not Found",
        content_type: "application/xml",
        body: vec![b'a'; MAX_S3_ERROR_XML_BYTES + 1],
        extra_headers: Vec::new(),
    });
    assert_eq!(adapter.get_space_manifest().await.unwrap_err(), SyncAdapterError::Corrupt);

    // 6. 404 DocType -> Err(Corrupt)
    srv.state.lock().unwrap().force_next = Some(ForcedResponse::Raw {
        status: 404,
        reason: "Not Found",
        content_type: "application/xml",
        body: br#"<!DOCTYPE foo><Error><Code>NoSuchKey</Code></Error>"#.to_vec(),
        extra_headers: Vec::new(),
    });
    assert_eq!(adapter.get_space_manifest().await.unwrap_err(), SyncAdapterError::Corrupt);

    // 7. RequestTimeTooSkewed -> ClockSkew 且零回显 <Message>（GET 携带 XML 响应体）
    srv.state.lock().unwrap().force_next = Some(ForcedResponse::Raw {
        status: 403,
        reason: "Forbidden",
        content_type: "application/xml",
        body: s3_err_xml("RequestTimeTooSkewed", "SECRET-LEAK-DETAIL"),
        extra_headers: Vec::new(),
    });
    let err = adapter.get_space_manifest().await.unwrap_err();
    assert_eq!(err, SyncAdapterError::ClockSkew);
    assert_eq!(err.as_code(), "clock_skew");
    assert!(!err.to_string().contains("SECRET-LEAK-DETAIL"));

    // 8. AccessDenied / SlowDown / ListObjectsV2 DocType
    srv.state.lock().unwrap().force_next = Some(ForcedResponse::Raw {
        status: 403,
        reason: "Forbidden",
        content_type: "application/xml",
        body: s3_err_xml("AccessDenied", "nope"),
        extra_headers: Vec::new(),
    });
    assert_eq!(adapter.get_space_manifest().await.unwrap_err(), SyncAdapterError::Permission);

    srv.state.lock().unwrap().force_next = Some(ForcedResponse::Raw {
        status: 503,
        reason: "Service Unavailable",
        content_type: "application/xml",
        body: s3_err_xml("SlowDown", "slow"),
        extra_headers: Vec::new(),
    });
    assert_eq!(adapter.get_space_manifest().await.unwrap_err(), SyncAdapterError::RateLimited);

    srv.state.lock().unwrap().force_next = Some(ForcedResponse::Raw {
        status: 200,
        reason: "OK",
        content_type: "application/xml",
        body: br#"<!DOCTYPE evil><ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>"#.to_vec(),
        extra_headers: Vec::new(),
    });
    assert_eq!(adapter.list_device_ids().await.unwrap_err(), SyncAdapterError::Corrupt);

    srv.stop();
}

#[tokio::test]
async fn redirect_3xx_strictly_rejected_with_zero_hits_on_second_port() {
    let srv = MockS3Server::start(
        "",
        ExpectedCreds {
            session_token: Some(String::from("SECRET-STS")),
            ..ExpectedCreds::default()
        },
    )
    .await;
    let trap = TcpListener::bind("127.0.0.1:0").await.expect("bind trap");
    let trap_port = trap.local_addr().unwrap().port();
    let trap_hits = Arc::new(AtomicUsize::new(0));
    let trap_hits_clone = Arc::clone(&trap_hits);
    let (tx, mut rx) = tokio::sync::oneshot::channel::<()>();

    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut rx => break,
                res = trap.accept() => {
                    if let Ok((_s, _)) = res {
                        trap_hits_clone.fetch_add(1, Ordering::SeqCst);
                    }
                }
            }
        }
    });

    let space_id = Uuid::new_v4();
    let adapter = build_adapter(&srv.base_url, space_id, "tk", Some("SECRET-STS")).await;

    for (status, reason) in [
        (301u16, "Moved Permanently"),
        (302, "Found"),
        (303, "See Other"),
        (307, "Temporary Redirect"),
        (308, "Permanent Redirect"),
    ] {
        srv.state.lock().unwrap().force_next = Some(ForcedResponse::Raw {
            status,
            reason,
            content_type: "application/xml",
            body: Vec::new(),
            extra_headers: vec![(
                String::from("Location"),
                format!("http://127.0.0.1:{trap_port}/leak"),
            )],
        });
        assert_eq!(
            adapter.test_connection().await.unwrap_err(),
            SyncAdapterError::Unsupported,
            "redirect {status} must be rejected"
        );
    }
    assert_eq!(trap_hits.load(Ordering::SeqCst), 0);

    let _ = tx.send(());
    srv.stop();
}

#[test]
fn sec1_host_owned_credential_import_is_legacy_unconfirmed_and_forbids_keep_both() {
    let dir = std::env::temp_dir().join(format!("tk_s3_sec1_{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let vault_path = dir.join("vault.json");
    let store = CredentialStore::create(&vault_path, "test-master-pass").unwrap();
    let owner = Uuid::new_v4();
    let cred_id = Uuid::new_v4();
    let payload = CredentialPayload {
        id: cred_id,
        name: String::from("prod-host-cred"),
        kind: CredentialPayloadKind::Password {
            secret_b64: STANDARD.encode(b"top-secret"),
        },
        totp: Some(TotpPayload {
            secret_b32: String::from("JBSWY3DPEHPK3PXP"),
            issuer: Some(String::from("TK")),
            account: Some(String::from("root")),
            algorithm: String::from("sha1"),
            digits: 6,
            period: 30,
        }),
        is_host_owned: true,
        owner_bookmark_id: Some(owner),
        remote_target_hint: Some(CredentialTarget {
            host: String::from("prod.internal"),
            port: 22,
            username: String::from("root"),
        }),
    };
    apply_imported_host_owned_credential(&store, &payload, false).unwrap();
    let binding = store.binding_of(cred_id).unwrap();
    assert_eq!(binding.state, HostBindingState::LegacyUnconfirmed);
    assert_eq!(binding.target, None);
    assert_eq!(
        validate_conflict_resolution(RecordKind::Credential, true, ConflictResolution::KeepBoth),
        Err(MergeError::HostOwnedKeepBothForbidden)
    );
    let _ = std::fs::remove_dir_all(&dir);
}
