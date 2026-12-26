//! Phase 2a 真实进程内 HTTP WebDAV Loopback 集成测试。
//!
//! 覆盖矩阵：
//! 1. 双模拟设备 A/B 端到端推拉收敛与云端字节零明文抽查；
//! 2. Basic Auth 与 RFC 7616 Digest Auth（`SHA-256` / `MD5` / `stale=true` 重试一次 / 禁降级 Basic）；
//! 3. 错误映射（`401` / `403` / `429`）与恢复后收敛；
//! 4. 跨源 `302` 拒收（验证 `Authorization` 绝不发往第二端口）；
//! 5. `303 See Other` 禁将 `PUT` / `PROPFIND` / `MKCOL` 改为 `GET`；
//! 6. 同源 `307` 重定向后 Digest Auth **使用最终 URI 重算**；
//! 7. `DocType` / 自定义 `GeneralRef` / 双重编码 `<D:href>` 拒收；
//! 8. 条件写忽略/501 自动降级不可变对象与 `If-None-Match: *` `412` 幂等成功；
//! 9. `space.enc` `412` 并发重读合并（`device_registry` 并集 + `revoked_devices` 只增不减）；
//! 10. 已签名引用 `404` 与失踪已知活跃设备进 `PartialSuccess` 告警（严禁当作删除）；
//! 11. 已 PUT 对象但未更新 `manifest.enc` 的崩溃后幂等重传；
//! 12. SEC-1 `host-owned` 凭证导入强置 `LegacyUnconfirmed` + `target == None`，且 `keep_both` 被禁。

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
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
    DeviceManifestBody, PendingPushItem, RemoteSpaceManifestIssue, ReplicaOverlapStatus,
    SyncRoundInput, SyncRunOutcomeStatus, encode_device_manifest, run_replica_sync_round,
};
use tk_core::sync::merge::{
    CredentialPayload, CredentialPayloadKind, MergeError, TotpPayload,
    apply_imported_host_owned_credential, validate_conflict_resolution,
};
use tk_core::sync::model::{
    ConflictResolution, DeviceEntry, DeviceReplicaFingerprints, LocalRecordMeta, RecordKind,
    Revision, RevokedDeviceEntry, SPACE_PROTOCOL_VERSION, SpaceManifest, compute_content_hash,
    encode_base64_standard, encode_manifest_envelope,
};
use tk_core::sync::replicas::{ReplicaAuthMode, ReplicaCredentials};
use tk_core::sync::scheduler::{SyncAdapterError, SyncReplicaAdapter};
use tk_core::sync::webdav::{WebDavAdapter, WebDavAdapterConfig, ensure_rustls_ring_provider};

#[derive(Clone, Debug)]
enum ServerAuth {
    None,
    Basic { user: String, pass: String },
    Digest { user: String, pass: String, alg: &'static str, send_stale_once: bool },
}

#[derive(Default)]
struct DavServerState {
    objects: BTreeMap<String, (Vec<u8>, String)>,
    collections: BTreeSet<String>,
    etag_seq: u64,
    writes_count: usize,
    requests_seen: Vec<(String, String, Option<String>)>,
    force_status_once: Option<(u16, Vec<(String, String)>)>,
    force_412_space_once: Option<Vec<u8>>,
    force_get_self_manifest_status: Option<u16>,
    force_put_self_manifest_status: Option<u16>,
    force_put_if_match_status: Option<u16>,
    reject_if_none_match_with_501: bool,
    stale_armed: bool,
    stale_sent: bool,
    stale_forever: bool,
    inject_xml_body: Option<String>,
    delete_404_path: Option<String>,
    hide_device_id: Option<String>,
}

impl DavServerState {
    fn next_etag(&mut self) -> String {
        self.etag_seq += 1;
        format!("\"etag-{}\"", self.etag_seq)
    }
}

struct MockDavServer {
    base_url: String,
    port: u16,
    state: Arc<Mutex<DavServerState>>,
    shutdown: tokio::sync::oneshot::Sender<()>,
}

impl MockDavServer {
    async fn start(auth: ServerAuth) -> Self {
        ensure_rustls_ring_provider();
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind loopback");
        let port = listener.local_addr().unwrap().port();
        let state = Arc::new(Mutex::new(DavServerState::default()));
        let state_clone = Arc::clone(&state);
        let (tx, mut rx) = tokio::sync::oneshot::channel::<()>();

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut rx => break,
                    res = listener.accept() => {
                        let Ok((stream, _)) = res else { break; };
                        let st = Arc::clone(&state_clone);
                        let a = auth.clone();
                        tokio::spawn(async move {
                            let _ = handle_conn(stream, st, a).await;
                        });
                    }
                }
            }
        });

        Self {
            base_url: format!("http://127.0.0.1:{port}"),
            port,
            state,
            shutdown: tx,
        }
    }

    fn stop(self) {
        let _ = self.shutdown.send(());
    }
}

fn hex_lower(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

fn parse_digest_param(hdr: &str, key: &str) -> Option<String> {
    let body = hdr.strip_prefix("Digest ")?.trim();
    for part in body.split(',') {
        let part = part.trim();
        let (k, v) = part.split_once('=')?;
        if k.trim().eq_ignore_ascii_case(key) {
            return Some(v.trim().trim_matches('"').to_string());
        }
    }
    None
}

fn verify_digest_auth(
    auth_hdr: &str,
    method: &str,
    uri: &str,
    user: &str,
    pass: &str,
    alg: &str,
    expected_nonce: &str,
) -> bool {
    let Some(u) = parse_digest_param(auth_hdr, "username") else { return false; };
    let Some(r) = parse_digest_param(auth_hdr, "realm") else { return false; };
    let Some(n) = parse_digest_param(auth_hdr, "nonce") else { return false; };
    let Some(req_uri) = parse_digest_param(auth_hdr, "uri") else { return false; };
    let Some(resp) = parse_digest_param(auth_hdr, "response") else { return false; };
    let Some(nc) = parse_digest_param(auth_hdr, "nc") else { return false; };
    let Some(cnonce) = parse_digest_param(auth_hdr, "cnonce") else { return false; };
    if u != user || n != expected_nonce || req_uri != uri {
        return false;
    }
    let hash_fn = |data: &[u8]| -> String {
        if alg.eq_ignore_ascii_case("SHA-256") {
            let mut h = Sha256::new();
            h.update(data);
            hex_lower(&h.finalize())
        } else {
            hex_lower(&md5::compute(data).0)
        }
    };
    let ha1 = hash_fn(format!("{u}:{r}:{pass}").as_bytes());
    let ha2 = hash_fn(format!("{method}:{req_uri}").as_bytes());
    let expected = hash_fn(format!("{ha1}:{n}:{nc}:{cnonce}:auth:{ha2}").as_bytes());
    expected.eq_ignore_ascii_case(&resp)
}

async fn read_http_request(stream: &mut TcpStream) -> Option<(String, String, BTreeMap<String, String>, Vec<u8>)> {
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
    let mut req_parts = req_line.split_whitespace();
    let method = req_parts.next()?.to_string();
    let path = req_parts.next()?.to_string();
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
    Some((method, path, headers, body))
}

async fn write_http_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    headers: &[(&str, String)],
    body: &[u8],
) {
    let mut resp = format!("HTTP/1.1 {status} {reason}\r\nContent-Length: {}\r\nConnection: close\r\n", body.len());
    for (k, v) in headers {
        resp.push_str(&format!("{k}: {v}\r\n"));
    }
    resp.push_str("\r\n");
    let _ = stream.write_all(resp.as_bytes()).await;
    if !body.is_empty() {
        let _ = stream.write_all(body).await;
    }
}

async fn handle_conn(mut stream: TcpStream, state: Arc<Mutex<DavServerState>>, auth: ServerAuth) {
    let Some((method, path, headers, body)) = read_http_request(&mut stream).await else {
        return;
    };
    let auth_hdr = headers.get("authorization").cloned();

    // 记录请求
    {
        let mut st = state.lock().unwrap();
        st.requests_seen.push((method.clone(), path.clone(), auth_hdr.clone()));
    }

    // 认证校验
    match auth {
        ServerAuth::None => {}
        ServerAuth::Basic { ref user, ref pass } => {
            let expected = format!("Basic {}", STANDARD.encode(format!("{user}:{pass}").as_bytes()));
            if auth_hdr.as_deref() != Some(expected.as_str()) {
                write_http_response(
                    &mut stream,
                    401,
                    "Unauthorized",
                    &[("WWW-Authenticate", String::from("Basic realm=\"tk\""))],
                    b"",
                )
                .await;
                return;
            }
        }
        ServerAuth::Digest {
            ref user,
            ref pass,
            alg,
            send_stale_once,
        } => {
            let nonce1 = "nonce-v1-abc";
            let nonce2 = "nonce-v2-xyz";
            let (stale_armed, stale_sent, stale_forever) = {
                let st = state.lock().unwrap();
                (st.stale_armed, st.stale_sent, st.stale_forever)
            };
            let ok = match auth_hdr.as_deref() {
                Some(h) if stale_forever => {
                    let _ = h;
                    write_http_response(
                        &mut stream,
                        401,
                        "Unauthorized",
                        &[(
                            "WWW-Authenticate",
                            format!("Digest realm=\"tk\", nonce=\"{nonce2}\", algorithm={alg}, qop=\"auth\", stale=true"),
                        )],
                        b"",
                    )
                    .await;
                    return;
                }
                Some(h) if send_stale_once && stale_armed && !stale_sent => {
                    if verify_digest_auth(h, &method, &path, user, pass, alg, nonce1) {
                        {
                            let mut st = state.lock().unwrap();
                            st.stale_sent = true;
                        }
                        write_http_response(
                            &mut stream,
                            401,
                            "Unauthorized",
                            &[(
                                "WWW-Authenticate",
                                format!("Digest realm=\"tk\", nonce=\"{nonce2}\", algorithm={alg}, qop=\"auth\", stale=true"),
                            )],
                            b"",
                        )
                        .await;
                        return;
                    }
                    false
                }
                Some(h) => {
                    verify_digest_auth(h, &method, &path, user, pass, alg, nonce2)
                        || (!stale_sent && verify_digest_auth(h, &method, &path, user, pass, alg, nonce1))
                }
                _ => false,
            };
            if !ok {
                let nonce = if stale_sent { nonce2 } else { nonce1 };
                write_http_response(
                    &mut stream,
                    401,
                    "Unauthorized",
                    &[(
                        "WWW-Authenticate",
                        format!("Digest realm=\"tk\", nonce=\"{nonce}\", algorithm={alg}, qop=\"auth\""),
                    )],
                    b"",
                )
                .await;
                return;
            }
        }
    }

    // 注入一次性状态码/重定向
    let forced = {
        let mut st = state.lock().unwrap();
        st.force_status_once.take()
    };
    if let Some((code, hdrs)) = forced {
        let pairs: Vec<(&str, String)> = hdrs.iter().map(|(k, v)| (k.as_str(), v.clone())).collect();
        write_http_response(&mut stream, code, "Injected", &pairs, b"").await;
        return;
    }

    match method.as_str() {
        "OPTIONS" => {
            write_http_response(&mut stream, 200, "OK", &[("DAV", String::from("1, 2"))], b"").await;
        }
        "MKCOL" => {
            {
                let mut st = state.lock().unwrap();
                let norm = path.trim_end_matches('/').to_string();
                st.collections.insert(norm);
            }
            write_http_response(&mut stream, 201, "Created", &[], b"").await;
        }
        "PUT" => {
            enum PutReply {
                Created(String),
                Status(u16, &'static str),
            }
            let reply = {
                let mut st = state.lock().unwrap();
                st.writes_count += 1;
                if headers.contains_key("if-match")
                    && let Some(code) = st.force_put_if_match_status
                {
                    PutReply::Status(code, "Forced")
                } else if path.ends_with("/manifest.enc")
                    && let Some(code) = st.force_put_self_manifest_status
                {
                    PutReply::Status(code, "Forced")
                } else if headers.contains_key("if-none-match") && st.reject_if_none_match_with_501 {
                    PutReply::Status(501, "Not Implemented")
                } else if path.ends_with("/space.enc")
                    && let Some(new_space_bytes) = st.force_412_space_once.take()
                {
                    let etag = st.next_etag();
                    st.objects.insert(path, (new_space_bytes, etag));
                    PutReply::Status(412, "Precondition Failed")
                } else if headers.get("if-none-match").map(|s| s.as_str()) == Some("*")
                    && st.objects.contains_key(&path)
                {
                    PutReply::Status(412, "Precondition Failed")
                } else if let Some(if_match) = headers.get("if-match")
                    && let Some((_, cur_etag)) = st.objects.get(&path)
                    && if_match != cur_etag
                {
                    PutReply::Status(412, "Precondition Failed")
                } else {
                    let etag = st.next_etag();
                    st.objects.insert(path, (body, etag.clone()));
                    PutReply::Created(etag)
                }
            };
            match reply {
                PutReply::Created(etag) => {
                    write_http_response(&mut stream, 201, "Created", &[("ETag", etag)], b"").await;
                }
                PutReply::Status(code, reason) => {
                    write_http_response(&mut stream, code, reason, &[], b"").await;
                }
            }
        }
        "GET" => {
            enum GetReply {
                Ok(Vec<u8>, String),
                Status(u16, &'static str),
            }
            let reply = {
                let st = state.lock().unwrap();
                if path.ends_with("/manifest.enc")
                    && let Some(code) = st.force_get_self_manifest_status
                {
                    GetReply::Status(code, "Forced")
                } else if st.delete_404_path.as_deref() == Some(path.as_str()) {
                    GetReply::Status(404, "Not Found")
                } else if let Some((data, etag)) = st.objects.get(&path).cloned() {
                    GetReply::Ok(data, etag)
                } else {
                    GetReply::Status(404, "Not Found")
                }
            };
            match reply {
                GetReply::Ok(data, etag) => {
                    write_http_response(
                        &mut stream,
                        200,
                        "OK",
                        &[("ETag", etag), ("Content-Type", String::from("application/octet-stream"))],
                        &data,
                    )
                    .await;
                }
                GetReply::Status(code, reason) => {
                    write_http_response(&mut stream, code, reason, &[], b"").await;
                }
            }
        }
        "PROPFIND" => {
            enum PropReply {
                Xml(Vec<u8>),
                NotFound,
            }
            let reply = {
                let st = state.lock().unwrap();
                if let Some(ref xml) = st.inject_xml_body {
                    PropReply::Xml(xml.as_bytes().to_vec())
                } else {
                    let depth = headers.get("depth").map(|s| s.as_str()).unwrap_or("1");
                    if depth == "0" {
                        if st.objects.contains_key(&path)
                            || st.collections.contains(path.trim_end_matches('/'))
                        {
                            let xml = format!(
                                r#"<?xml version="1.0"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>{path}</D:href></D:response></D:multistatus>"#
                            );
                            PropReply::Xml(xml.into_bytes())
                        } else {
                            PropReply::NotFound
                        }
                    } else {
                        let prefix = format!("{}/", path.trim_end_matches('/'));
                        let mut entries = BTreeSet::new();
                        for obj_path in st.objects.keys() {
                            if let Some(rest) = obj_path.strip_prefix(&prefix) {
                                if let Some((first, _)) = rest.split_once('/') {
                                    if let Some(ref hide) = st.hide_device_id
                                        && first == hide
                                    {
                                        continue;
                                    }
                                    entries.insert(format!("{prefix}{first}/"));
                                } else {
                                    entries.insert(obj_path.clone());
                                }
                            }
                        }
                        let mut xml = String::from(
                            r#"<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">"#,
                        );
                        for href in entries {
                            xml.push_str(&format!("<D:response><D:href>{href}</D:href></D:response>"));
                        }
                        xml.push_str("</D:multistatus>");
                        PropReply::Xml(xml.into_bytes())
                    }
                }
            };
            match reply {
                PropReply::Xml(xml_bytes) => {
                    write_http_response(
                        &mut stream,
                        207,
                        "Multi-Status",
                        &[("Content-Type", String::from("application/xml"))],
                        &xml_bytes,
                    )
                    .await;
                }
                PropReply::NotFound => {
                    write_http_response(&mut stream, 404, "Not Found", &[], b"").await;
                }
            }
        }
        "DELETE" => {
            {
                let mut st = state.lock().unwrap();
                st.objects.remove(&path);
            }
            write_http_response(&mut stream, 204, "No Content", &[], b"").await;
        }
        _ => {
            write_http_response(&mut stream, 405, "Method Not Allowed", &[], b"").await;
        }
    }
}

fn make_device_entry(id: Uuid, kp: &DeviceKeypair, name: &str) -> DeviceEntry {
    DeviceEntry {
        device_id: id,
        ed25519_pubkey_b64: encode_base64_standard(&kp.public_key()),
        display_name: String::from(name),
        added_at_unix_ms: 1_790_000_000_000,
    }
}

fn make_space_manifest(space_id: Uuid, root_key: &[u8; KEY_LEN], key_epoch: u64, devices: Vec<DeviceEntry>) -> SpaceManifest {
    let pw = wrap_root_key_verified(&[0x11; KEY_LEN], root_key, space_id, WrapPurpose::Passphrase, key_epoch).unwrap();
    let rec = wrap_root_key_verified(&[0x22; KEY_LEN], root_key, space_id, WrapPurpose::Recovery, key_epoch).unwrap();
    SpaceManifest {
        space_id,
        protocol_version: SPACE_PROTOCOL_VERSION,
        key_epoch,
        kdf_params: KdfParams::default_production(),
        salt: [0x33u8; SALT_LEN],
        passphrase_wrapped_root_key: pw.to_vec(),
        recovery_wrapped_root_key: rec.to_vec(),
        created_at_unix_ms: 1_790_000_000_000,
        credential_sync_enabled: true,
        device_registry: devices,
        revoked_devices: Vec::new(),
        transfer_history_cleared_at_unix_ms: None,
        command_history_cleared_at_unix_ms: None,
    }
}

async fn make_adapter(
    base_url: &str,
    space_id: Uuid,
    auth_mode: ReplicaAuthMode,
    creds: Option<(&str, &str)>,
) -> WebDavAdapter {
    WebDavAdapter::new(WebDavAdapterConfig {
        replica_id: String::from("r1"),
        endpoint_url: base_url.to_string(),
        path_prefix: String::from("dav"),
        space_id,
        auth_mode,
        credentials: creds.map(|(u, p)| ReplicaCredentials::WebDav {
            username: Zeroizing::new(u.to_string()),
            password: Zeroizing::new(p.to_string()),
        }),
        allow_insecure_http_loopback: true,
        request_timeout: Some(Duration::from_secs(10)),
    })
    .await
    .expect("build adapter")
}

#[tokio::test]
async fn dual_device_e2e_convergence_zero_plaintext_and_missing_alerts() {
    let srv = MockDavServer::start(ServerAuth::None).await;
    let space_id = Uuid::new_v4();
    let root_key = random_bytes::<KEY_LEN>().unwrap();
    let dev_a = Uuid::new_v4();
    let dev_b = Uuid::new_v4();
    let kp_a = DeviceKeypair::generate().unwrap();
    let kp_b = DeviceKeypair::generate().unwrap();
    let manifest = make_space_manifest(
        space_id,
        &root_key,
        1,
        vec![
            make_device_entry(dev_a, &kp_a, "win-a"),
            make_device_entry(dev_b, &kp_b, "win-b"),
        ],
    );

    let adapter_a = make_adapter(&srv.base_url, space_id, ReplicaAuthMode::None, None).await;
    let adapter_b = make_adapter(&srv.base_url, space_id, ReplicaAuthMode::None, None).await;

    // 1. 只读探测零写入副作用。
    let probe = adapter_a.test_connection().await.expect("probe ok");
    assert!(probe.reachable);
    assert!(!probe.has_space_manifest);
    assert_eq!(srv.state.lock().unwrap().writes_count, 0);

    let fp_common = DeviceReplicaFingerprints {
        auto: [adapter_a.replica_fingerprint().to_string()].into_iter().collect(),
        delayed: BTreeSet::new(),
    };

    // 2. 设备 A 推送书签 + 设置 + 传输历史。
    let bm_id = format!("bookmark:{}", Uuid::new_v4());
    let bm_plain = br#"{"name":"secret-prod-host","host":"10.99.88.77","user":"deploy"}"#;
    let set_plain = br#"{"theme":"dark"}"#;
    let tx_id = "transfer:hk-private-tx-42";
    let tx_plain = br#"{"local_path":"C:\\Users\\secret\\id_rsa"}"#;
    let pushes_a = vec![
        PendingPushItem {
            id: bm_id.clone(),
            kind: RecordKind::Bookmark,
            revision: Revision { counter: 1, device_id: dev_a },
            content_hash: compute_content_hash(bm_plain),
            deleted: false,
            plaintext: Zeroizing::new(bm_plain.to_vec()),
            updated_at_unix_ms: 1000,
        },
        PendingPushItem {
            id: String::from("setting:theme"),
            kind: RecordKind::Setting,
            revision: Revision { counter: 2, device_id: dev_a },
            content_hash: compute_content_hash(set_plain),
            deleted: false,
            plaintext: Zeroizing::new(set_plain.to_vec()),
            updated_at_unix_ms: 1001,
        },
        PendingPushItem {
            id: String::from(tx_id),
            kind: RecordKind::TransferEvent,
            revision: Revision { counter: 3, device_id: dev_a },
            content_hash: compute_content_hash(tx_plain),
            deleted: false,
            plaintext: Zeroizing::new(tx_plain.to_vec()),
            updated_at_unix_ms: 1002,
        },
    ];

    let out_a = run_replica_sync_round(
        &adapter_a,
        SyncRoundInput {
            space_id,
            device_id: dev_a,
            device_display_name: String::from("win-a"),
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
            pending_pushes: pushes_a,
            vault_locked: false,
            explicit_local_credential_sync: None,
            full_live_fallback: None,
            now_unix_ms: 1000,
        },
        || false,
    )
    .await;
    assert_eq!(out_a.status, SyncRunOutcomeStatus::Success);
    assert_eq!(out_a.pushed.len(), 3);
    assert!(out_a.redacted_summary.contains("sync_run replica_kind=webdav status=success"));

    // 3. 云端字节零明文抽查（路径 + 对象内容）。
    {
        let st = srv.state.lock().unwrap();
        for (path, (bytes, _)) in &st.objects {
            assert!(!path.contains("setting:theme"), "leaked setting key in path: {path}");
            assert!(!path.contains("hk-private-tx-42"), "leaked historyKey in path: {path}");
            assert!(!path.contains(&bm_id), "leaked record_id in path: {path}");
            let lossy = String::from_utf8_lossy(bytes);
            assert!(!lossy.contains("secret-prod-host"));
            assert!(!lossy.contains("10.99.88.77"));
            assert!(!lossy.contains("hk-private-tx-42"));
            assert!(!lossy.contains("id_rsa"));
        }
    }

    // 4. 设备 B 拉取并验证收敛。
    let out_b = run_replica_sync_round(
        &adapter_b,
        SyncRoundInput {
            space_id,
            device_id: dev_b,
            device_display_name: String::from("win-b"),
            key_epoch: 1,
            root_key,
            previous_root_keys: BTreeMap::new(),
            device_keypair: &kp_b,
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
            pending_pushes: Vec::new(),
            vault_locked: false,
            explicit_local_credential_sync: None,
            full_live_fallback: None,
            now_unix_ms: 2000,
        },
        || false,
    )
    .await;
    assert_eq!(out_b.status, SyncRunOutcomeStatus::Success);
    assert_eq!(out_b.pulled.len(), 3);
    assert_eq!(out_b.overlap_status, ReplicaOverlapStatus::Ok);
    assert!(out_b.known_active_devices.contains(&dev_a));

    // 5. 模拟已签名 manifest 引用的对象返回 404 → 必须进入 PartialSuccess 告警！
    let target_404 = {
        let st = srv.state.lock().unwrap();
        st.objects
            .keys()
            .find(|p| p.contains("/records/bookmark/"))
            .unwrap()
            .clone()
    };
    srv.state.lock().unwrap().delete_404_path = Some(target_404);
    let out_b_404 = run_replica_sync_round(
        &adapter_b,
        SyncRoundInput {
            space_id,
            device_id: dev_b,
            device_display_name: String::from("win-b"),
            key_epoch: 1,
            root_key,
            previous_root_keys: BTreeMap::new(),
            device_keypair: &kp_b,
            manifest: out_b.manifest.clone(),
            self_manifest_seq: out_b.self_manifest_seq,
            device_manifest_seqs: out_b.device_manifest_seqs.clone(),
            device_manifest_hashes: out_b.device_manifest_hashes.clone(),
            known_active_devices: out_b.known_active_devices.clone(),
            monotone_revoked_devices: out_b.monotone_revoked_devices.clone(),
            space_etag: out_b.space_etag.clone(),
            self_manifest_etag: out_b.self_manifest_etag.clone(),
            local_fingerprints: fp_common.clone(),
            existing_records: BTreeMap::new(),
            pending_pushes: Vec::new(),
            vault_locked: false,
            explicit_local_credential_sync: None,
            full_live_fallback: None,
            now_unix_ms: 2500,
        },
        || false,
    )
    .await;
    assert_eq!(out_b_404.status, SyncRunOutcomeStatus::PartialSuccess);
    assert_eq!(out_b_404.missing_or_corrupt_count, 1);

    // 6. 模拟已知活跃设备 A 从 PROPFIND 中神秘失踪 → 必须进 PartialSuccess 且保留在 known_active_devices！
    {
        let mut st = srv.state.lock().unwrap();
        st.delete_404_path = None;
        st.hide_device_id = Some(dev_a.to_string());
    }
    let out_b_missing_dev = run_replica_sync_round(
        &adapter_b,
        SyncRoundInput {
            space_id,
            device_id: dev_b,
            device_display_name: String::from("win-b"),
            key_epoch: 1,
            root_key,
            previous_root_keys: BTreeMap::new(),
            device_keypair: &kp_b,
            manifest: out_b.manifest.clone(),
            self_manifest_seq: out_b.self_manifest_seq,
            device_manifest_seqs: out_b.device_manifest_seqs.clone(),
            device_manifest_hashes: out_b.device_manifest_hashes.clone(),
            known_active_devices: out_b.known_active_devices.clone(),
            monotone_revoked_devices: out_b.monotone_revoked_devices.clone(),
            space_etag: out_b.space_etag.clone(),
            self_manifest_etag: out_b.self_manifest_etag.clone(),
            local_fingerprints: fp_common.clone(),
            existing_records: BTreeMap::new(),
            pending_pushes: Vec::new(),
            vault_locked: false,
            explicit_local_credential_sync: None,
            full_live_fallback: None,
            now_unix_ms: 3000,
        },
        || false,
    )
    .await;
    assert_eq!(out_b_missing_dev.status, SyncRunOutcomeStatus::PartialSuccess);
    assert_eq!(out_b_missing_dev.missing_device_count, 1);
    assert!(out_b_missing_dev.known_active_devices.contains(&dev_a));

    // 7. 崩溃后幂等重传（远端对象已落盘但本机未更新 manifest_seq / index）：If-None-Match 412 视作成功！
    srv.state.lock().unwrap().hide_device_id = None;
    let out_a_retry = run_replica_sync_round(
        &adapter_a,
        SyncRoundInput {
            space_id,
            device_id: dev_a,
            device_display_name: String::from("win-a"),
            key_epoch: 1,
            root_key,
            previous_root_keys: BTreeMap::new(),
            device_keypair: &kp_a,
            manifest: out_a.manifest.clone(),
            self_manifest_seq: 0,
            device_manifest_seqs: BTreeMap::new(),
            device_manifest_hashes: BTreeMap::new(),
            known_active_devices: BTreeSet::new(),
            monotone_revoked_devices: BTreeSet::new(),
            space_etag: None,
            self_manifest_etag: None,
            local_fingerprints: fp_common,
            existing_records: BTreeMap::<String, LocalRecordMeta>::new(),
            pending_pushes: vec![PendingPushItem {
                id: bm_id,
                kind: RecordKind::Bookmark,
                revision: Revision { counter: 1, device_id: dev_a },
                content_hash: compute_content_hash(bm_plain),
                deleted: false,
                plaintext: Zeroizing::new(bm_plain.to_vec()),
                updated_at_unix_ms: 1000,
            }],
            vault_locked: false,
            explicit_local_credential_sync: None,
            full_live_fallback: None,
            now_unix_ms: 3500,
        },
        || false,
    )
    .await;
    assert_eq!(out_a_retry.status, SyncRunOutcomeStatus::Success);
    assert_eq!(out_a_retry.pushed.len(), 1);

    srv.stop();
}

#[tokio::test]
async fn basic_digest_stale_fault_matrix_and_no_downgrade() {
    let space_id = Uuid::new_v4();

    // Basic auth 正确与错误 401
    let srv_basic = MockDavServer::start(ServerAuth::Basic {
        user: String::from("alice"),
        pass: String::from("s3cr3t"),
    })
    .await;
    let ok_basic = make_adapter(&srv_basic.base_url, space_id, ReplicaAuthMode::Basic, Some(("alice", "s3cr3t"))).await;
    assert!(ok_basic.test_connection().await.is_ok());

    let bad_basic = make_adapter(&srv_basic.base_url, space_id, ReplicaAuthMode::Basic, Some(("alice", "wrong"))).await;
    assert_eq!(bad_basic.test_connection().await.unwrap_err(), SyncAdapterError::Auth);

    // 用户显式选 Digest 但服务端返回 Basic → 必须返 Auth 拒降级！
    let no_downgrade = make_adapter(&srv_basic.base_url, space_id, ReplicaAuthMode::Digest, Some(("alice", "s3cr3t"))).await;
    assert_eq!(no_downgrade.test_connection().await.unwrap_err(), SyncAdapterError::Auth);

    // 403 / 429 错误映射
    srv_basic.state.lock().unwrap().force_status_once = Some((403, vec![]));
    assert_eq!(ok_basic.test_connection().await.unwrap_err(), SyncAdapterError::Permission);
    srv_basic.state.lock().unwrap().force_status_once = Some((429, vec![("Retry-After".into(), "12".into())]));
    assert_eq!(ok_basic.put_space_manifest(b"x".to_vec(), None).await.unwrap_err(), SyncAdapterError::RateLimited);
    srv_basic.stop();

    // Digest SHA-256：先缓存 nonce1，再模拟 stale=true 触发单次重试；最后验证无限 stale=true 最多重试 1 次防死循环！
    let srv_digest = MockDavServer::start(ServerAuth::Digest {
        user: String::from("bob"),
        pass: String::from("hunter2"),
        alg: "SHA-256",
        send_stale_once: true,
    })
    .await;
    let ad_digest = make_adapter(&srv_digest.base_url, space_id, ReplicaAuthMode::Digest, Some(("bob", "hunter2"))).await;
    assert!(ad_digest.probe_capabilities().await.is_ok());
    srv_digest.state.lock().unwrap().stale_armed = true;
    assert!(ad_digest.test_connection().await.is_ok());
    assert!(srv_digest.state.lock().unwrap().stale_sent);
    srv_digest.state.lock().unwrap().requests_seen.clear();
    srv_digest.state.lock().unwrap().stale_forever = true;
    assert_eq!(ad_digest.probe_capabilities().await.unwrap_err(), SyncAdapterError::Auth);
    assert_eq!(srv_digest.state.lock().unwrap().requests_seen.len(), 2);
    srv_digest.stop();

    // Digest MD5 兼容 + 同源 307 重定向后 URI 重算
    let srv_md5 = MockDavServer::start(ServerAuth::Digest {
        user: String::from("carol"),
        pass: String::from("pw-md5"),
        alg: "MD5",
        send_stale_once: false,
    })
    .await;
    let target_loc = format!("/dav/tktermial/v1/spaces/{space_id}/space.enc");
    srv_md5.state.lock().unwrap().force_status_once = Some((
        307,
        vec![("Location".into(), target_loc)],
    ));
    let ad_md5 = make_adapter(&srv_md5.base_url, space_id, ReplicaAuthMode::Digest, Some(("carol", "pw-md5"))).await;
    let res = ad_md5.get_record(String::from("old-alias.enc")).await;
    // 跳转到 space.enc（不存在返回 NotFound，但 Digest 认证必须成功通过，不能是 Auth!）
    assert_eq!(res.unwrap_err(), SyncAdapterError::NotFound);
    srv_md5.stop();
}

#[tokio::test]
async fn cross_origin_redirect_303_xml_attacks_cond_write_downgrade_and_412_merge() {
    let space_id = Uuid::new_v4();
    let srv1 = MockDavServer::start(ServerAuth::None).await;
    let srv2 = MockDavServer::start(ServerAuth::None).await;
    let ad = make_adapter(&srv1.base_url, space_id, ReplicaAuthMode::Basic, Some(("u", "leak-me"))).await;

    // 跨源 302 拒收，且第二端口收到的请求数必须为 0！
    let evil_loc = format!("http://127.0.0.1:{}/dav/tktermial/v1/spaces/{space_id}/space.enc", srv2.port);
    srv1.state.lock().unwrap().force_status_once = Some((302, vec![("Location".into(), evil_loc)]));
    assert_eq!(ad.get_space_manifest().await.unwrap_err(), SyncAdapterError::Unsupported);
    assert!(srv2.state.lock().unwrap().requests_seen.is_empty());

    // 303 See Other 拒将 PUT 改为 GET！
    let same_loc = format!("/dav/tktermial/v1/spaces/{space_id}/space.enc");
    srv1.state.lock().unwrap().force_status_once = Some((303, vec![("Location".into(), same_loc.clone())]));
    assert_eq!(ad.put_space_manifest(b"abc".to_vec(), None).await.unwrap_err(), SyncAdapterError::Unsupported);

    // 303 See Other 拒将 PROPFIND 改为 GET！
    srv1.state.lock().unwrap().force_status_once = Some((303, vec![("Location".into(), same_loc)]));
    assert_eq!(ad.list_device_ids().await.unwrap_err(), SyncAdapterError::Unsupported);

    // XML DocType / 自定义实体 / 双重编码 href 全拒。
    srv1.state.lock().unwrap().inject_xml_body = Some(String::from("<!DOCTYPE foo><D:multistatus xmlns:D=\"DAV:\"/>"));
    assert_eq!(ad.list_device_ids().await.unwrap_err(), SyncAdapterError::Corrupt);

    srv1.state.lock().unwrap().inject_xml_body = Some(format!(
        r#"<D:multistatus xmlns:D="DAV:"><D:response><D:href>/dav/tktermial/v1/spaces/{space_id}/&boom;</D:href></D:response></D:multistatus>"#
    ));
    assert_eq!(ad.list_device_ids().await.unwrap_err(), SyncAdapterError::Corrupt);

    srv1.state.lock().unwrap().inject_xml_body = Some(format!(
        r#"<D:multistatus xmlns:D="DAV:"><D:response><D:href>/dav/tktermial/v1/spaces/{space_id}/devices/%252e%252e/</D:href></D:response></D:multistatus>"#
    ));
    assert_eq!(ad.list_device_ids().await.unwrap_err(), SyncAdapterError::Corrupt);
    srv1.state.lock().unwrap().inject_xml_body = None;

    // 远端 501 不支持 If-None-Match: * 时自动降级不可变对象写入！
    srv1.state.lock().unwrap().reject_if_none_match_with_501 = true;
    assert!(ad.supports_conditional_write());
    let rel = format!("records/bookmark/aa/{}/00000000000000000001-00000000000000000000000000000000-{}.enc", "a".repeat(64), "b".repeat(64));
    assert!(ad.put_record(rel, b"cipher".to_vec(), true).await.is_ok());
    assert!(!ad.supports_conditional_write());
    srv1.state.lock().unwrap().reject_if_none_match_with_501 = false;

    // space.enc 412 并发重读合并（device_registry 并集不丢新设备）。
    let root_key = [0x66u8; KEY_LEN];
    let dev_a = Uuid::new_v4();
    let dev_b = Uuid::new_v4();
    let kp_a = DeviceKeypair::generate().unwrap();
    let kp_b = DeviceKeypair::generate().unwrap();
    let man_a = make_space_manifest(space_id, &root_key, 1, vec![make_device_entry(dev_a, &kp_a, "a")]);
    let man_b = make_space_manifest(space_id, &root_key, 1, vec![make_device_entry(dev_b, &kp_b, "b")]);
    let man_b_env = encode_manifest_envelope(&man_b, &root_key).unwrap();
    srv1.state.lock().unwrap().force_412_space_once = Some(man_b_env);
    let out = run_replica_sync_round(
        &ad,
        SyncRoundInput {
            space_id,
            device_id: dev_a,
            device_display_name: String::from("a"),
            key_epoch: 1,
            root_key,
            previous_root_keys: BTreeMap::new(),
            device_keypair: &kp_a,
            manifest: man_a,
            self_manifest_seq: 0,
            device_manifest_seqs: BTreeMap::new(),
            device_manifest_hashes: BTreeMap::new(),
            known_active_devices: BTreeSet::new(),
            monotone_revoked_devices: BTreeSet::new(),
            space_etag: None,
            self_manifest_etag: None,
            local_fingerprints: DeviceReplicaFingerprints::default(),
            existing_records: BTreeMap::new(),
            pending_pushes: Vec::new(),
            vault_locked: false,
            explicit_local_credential_sync: None,
            full_live_fallback: None,
            now_unix_ms: 1000,
        },
        || false,
    )
    .await;
    assert_eq!(out.status, SyncRunOutcomeStatus::Success);
    assert_eq!(out.manifest.device_registry.len(), 2);

    // 协作中止（锁屏/暂停）。
    let aborted = AtomicBool::new(true);
    let calls = AtomicUsize::new(0);
    let out_abort = run_replica_sync_round(
        &ad,
        SyncRoundInput {
            space_id,
            device_id: dev_a,
            device_display_name: String::from("a"),
            key_epoch: 1,
            root_key,
            previous_root_keys: BTreeMap::new(),
            device_keypair: &kp_a,
            manifest: out.manifest,
            self_manifest_seq: out.self_manifest_seq,
            device_manifest_seqs: BTreeMap::new(),
            device_manifest_hashes: BTreeMap::new(),
            known_active_devices: BTreeSet::new(),
            monotone_revoked_devices: BTreeSet::new(),
            space_etag: None,
            self_manifest_etag: None,
            local_fingerprints: DeviceReplicaFingerprints::default(),
            existing_records: BTreeMap::new(),
            pending_pushes: Vec::new(),
            vault_locked: false,
            explicit_local_credential_sync: None,
            full_live_fallback: None,
            now_unix_ms: 1000,
        },
        || {
            calls.fetch_add(1, Ordering::Relaxed);
            aborted.load(Ordering::Relaxed)
        },
    )
    .await;
    assert_eq!(out_abort.status, SyncRunOutcomeStatus::Aborted);
    assert!(calls.load(Ordering::Relaxed) >= 1);

    srv1.stop();
    srv2.stop();
}

#[test]
fn sec1_host_owned_credential_import_and_keep_both_forbidden() {
    let dir = std::env::temp_dir().join(format!("tk_webdav_sec1_{}", Uuid::new_v4()));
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

#[tokio::test]
async fn review_regressions_c1_i1_i3_i4_i5_m8() {
    let space_id = Uuid::new_v4();
    let root_key = [0x77u8; KEY_LEN];
    let dev_a = Uuid::new_v4();
    let kp_a = DeviceKeypair::generate().unwrap();
    let manifest = make_space_manifest(space_id, &root_key, 1, vec![make_device_entry(dev_a, &kp_a, "win-a")]);
    let bm_id = format!("bookmark:{}", Uuid::new_v4());
    let bm_plain = br#"{"name":"regress"}"#;
    let push_item = PendingPushItem {
        id: bm_id,
        kind: RecordKind::Bookmark,
        revision: Revision { counter: 1, device_id: dev_a },
        content_hash: compute_content_hash(bm_plain),
        deleted: false,
        plaintext: Zeroizing::new(bm_plain.to_vec()),
        updated_at_unix_ms: 1000,
    };

    // === C-1: get_device_manifest(self) 返回 503 / 429 / 损坏密文时 fail-closed 且绝不覆写既有 manifest.enc ===
    let srv = MockDavServer::start(ServerAuth::None).await;
    let ad = make_adapter(&srv.base_url, space_id, ReplicaAuthMode::None, None).await;
    let existing_man_bytes = encode_device_manifest(
        &root_key,
        &kp_a,
        space_id,
        dev_a,
        1,
        5,
        &DeviceManifestBody {
            updated_at_unix_ms: 500,
            device_display_name: String::from("win-a"),
            auto_replica_fingerprints: Vec::new(),
            delayed_replica_fingerprints: Vec::new(),
            records: Vec::new(),
        },
    )
    .unwrap();
    let man_path = format!("/dav/tktermial/v1/spaces/{space_id}/devices/{dev_a}/manifest.enc");
    srv.state.lock().unwrap().objects.insert(man_path.clone(), (existing_man_bytes.clone(), "\"orig\"".into()));

    for fail_code in [503u16, 429u16] {
        {
            let mut st = srv.state.lock().unwrap();
            st.force_get_self_manifest_status = Some(fail_code);
            st.writes_count = 0;
        }
        let out = run_replica_sync_round(
            &ad,
            SyncRoundInput {
                space_id,
                device_id: dev_a,
                device_display_name: String::from("win-a"),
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
                local_fingerprints: DeviceReplicaFingerprints::default(),
                existing_records: BTreeMap::new(),
                pending_pushes: vec![push_item.clone()],
                vault_locked: false,
                explicit_local_credential_sync: None,
                full_live_fallback: None,
                now_unix_ms: 1000,
            },
            || false,
        )
        .await;
        assert_eq!(out.status, SyncRunOutcomeStatus::Failed);
        assert!(!out.manifest_uploaded);
        assert!(out.pushed.is_empty());
        assert_eq!(srv.state.lock().unwrap().objects.get(&man_path).unwrap().0, existing_man_bytes);
    }

    // 远端既有 manifest.enc 损坏时同样 fail-closed 不覆写。
    {
        let mut st = srv.state.lock().unwrap();
        st.force_get_self_manifest_status = None;
        st.objects.insert(man_path.clone(), (b"corrupted-bytes".to_vec(), "\"bad\"".into()));
    }
    let out_corrupt = run_replica_sync_round(
        &ad,
        SyncRoundInput {
            space_id,
            device_id: dev_a,
            device_display_name: String::from("win-a"),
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
            local_fingerprints: DeviceReplicaFingerprints::default(),
            existing_records: BTreeMap::new(),
            pending_pushes: vec![push_item.clone()],
            vault_locked: false,
            explicit_local_credential_sync: None,
            full_live_fallback: None,
            now_unix_ms: 1000,
        },
        || false,
    )
    .await;
    assert_eq!(out_corrupt.status, SyncRunOutcomeStatus::Failed);
    assert!(!out_corrupt.manifest_uploaded);
    assert!(out_corrupt.pushed.is_empty());
    assert_eq!(srv.state.lock().unwrap().objects.get(&man_path).unwrap().0, b"corrupted-bytes");

    // === I-1: put_record 返回 201 但 put_device_manifest 返回 503 / 412 耗尽 ===
    srv.state.lock().unwrap().objects.insert(man_path.clone(), (existing_man_bytes, "\"ok\"".into()));
    for put_code in [503u16, 412u16] {
        srv.state.lock().unwrap().force_put_self_manifest_status = Some(put_code);
        let out_i1 = run_replica_sync_round(
            &ad,
            SyncRoundInput {
                space_id,
                device_id: dev_a,
                device_display_name: String::from("win-a"),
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
                local_fingerprints: DeviceReplicaFingerprints::default(),
                existing_records: BTreeMap::new(),
                pending_pushes: vec![push_item.clone()],
                vault_locked: false,
                explicit_local_credential_sync: None,
                full_live_fallback: None,
                now_unix_ms: 1000,
            },
            || false,
        )
        .await;
        assert!(!out_i1.manifest_uploaded);
        assert!(out_i1.pushed.is_empty(), "must not return committed pushed when manifest failed");
        assert_eq!(out_i1.uncommitted_uploaded_count, 1);
        assert!(out_i1.failed_count >= 1);
        assert_eq!(out_i1.status, SyncRunOutcomeStatus::PartialSuccess);
    }
    srv.state.lock().unwrap().force_put_self_manifest_status = None;

    // === I-3: If-Match PUT 返回 400 不得降级/无条件覆写；非法 ETag 含 \r\n 直接报错不发 PUT ===
    {
        let mut st = srv.state.lock().unwrap();
        st.force_put_if_match_status = Some(400);
        st.writes_count = 0;
    }
    assert!(ad.supports_conditional_write());
    assert_eq!(
        ad.put_space_manifest(b"new".to_vec(), Some("\"old-etag\"".into())).await.unwrap_err(),
        SyncAdapterError::Unsupported
    );
    assert!(ad.supports_conditional_write(), "If-Match 400 must NOT disable conditional write");
    assert_eq!(srv.state.lock().unwrap().writes_count, 1, "must NOT retry with unconditional PUT");

    srv.state.lock().unwrap().writes_count = 0;
    assert_eq!(
        ad.put_space_manifest(b"new".to_vec(), Some("\"bad\r\netag\"".into())).await.unwrap_err(),
        SyncAdapterError::Corrupt
    );
    assert_eq!(srv.state.lock().unwrap().writes_count, 0, "invalid ETag must NOT send headerless PUT");
    srv.state.lock().unwrap().force_put_if_match_status = None;

    // === I-4: Auto 模式下畸形 Digest 或 qop=auth-int Digest + Basic 必须 fail-closed 且不发 Basic ===
    for bad_digest in [
        "Digest realm=\"a\", realm=\"b\", nonce=\"n\"",
        "Digest realm=\"r\", nonce=\"n\", qop=\"auth-int\"",
    ] {
        let srv_i4 = MockDavServer::start(ServerAuth::None).await;
        srv_i4.state.lock().unwrap().force_status_once = Some((
            401,
            vec![
                ("WWW-Authenticate".into(), bad_digest.into()),
                ("WWW-Authenticate".into(), "Basic realm=\"fallback\"".into()),
            ],
        ));
        let ad_i4 = make_adapter(&srv_i4.base_url, space_id, ReplicaAuthMode::Auto, Some(("alice", "secret"))).await;
        let err = ad_i4.probe_capabilities().await.unwrap_err();
        assert!(matches!(err, SyncAdapterError::Corrupt | SyncAdapterError::Unsupported));
        // 确认从未发送过 Basic Authorization。
        for (_, _, auth) in &srv_i4.state.lock().unwrap().requests_seen {
            assert!(
                !auth.as_deref().is_some_and(|h| h.starts_with("Basic ")),
                "must never downgrade to Basic on malformed/unsupported Digest"
            );
        }
        srv_i4.stop();
    }

    // === I-5: 远端 space.enc 已吊销本机 device_id → fail-closed 不上传任何 PUT ===
    let mut revoked_man = manifest.clone();
    revoked_man.revoked_devices.push(RevokedDeviceEntry {
        device_id: dev_a,
        ed25519_pubkey_b64: encode_base64_standard(&kp_a.public_key()),
        revoked_at_unix_ms: 999,
    });
    let space_path = format!("/dav/tktermial/v1/spaces/{space_id}/space.enc");
    {
        let mut st = srv.state.lock().unwrap();
        st.objects.insert(space_path.clone(), (encode_manifest_envelope(&revoked_man, &root_key).unwrap(), "\"rev\"".into()));
        st.writes_count = 0;
    }
    let out_i5 = run_replica_sync_round(
        &ad,
        SyncRoundInput {
            space_id,
            device_id: dev_a,
            device_display_name: String::from("win-a"),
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
            local_fingerprints: DeviceReplicaFingerprints::default(),
            existing_records: BTreeMap::new(),
            pending_pushes: vec![push_item.clone()],
            vault_locked: false,
            explicit_local_credential_sync: None,
            full_live_fallback: None,
            now_unix_ms: 1000,
        },
        || false,
    )
    .await;
    assert_eq!(out_i5.status, SyncRunOutcomeStatus::Failed);
    assert_eq!(out_i5.error_code, Some("device_revoked"));
    assert_eq!(srv.state.lock().unwrap().writes_count, 0);

    // === M-8: 远端 space.enc key_epoch 更高且本机无新密钥 → fail-closed 不强推旧纪元 ===
    let future_man = make_space_manifest(space_id, &root_key, 2, vec![make_device_entry(dev_a, &kp_a, "win-a")]);
    {
        let mut st = srv.state.lock().unwrap();
        st.objects.insert(space_path, (encode_manifest_envelope(&future_man, &root_key).unwrap(), "\"ep2\"".into()));
        st.writes_count = 0;
    }
    let out_m8 = run_replica_sync_round(
        &ad,
        SyncRoundInput {
            space_id,
            device_id: dev_a,
            device_display_name: String::from("win-a"),
            key_epoch: 1,
            root_key,
            previous_root_keys: BTreeMap::new(),
            device_keypair: &kp_a,
            manifest,
            self_manifest_seq: 0,
            device_manifest_seqs: BTreeMap::new(),
            device_manifest_hashes: BTreeMap::new(),
            known_active_devices: BTreeSet::new(),
            monotone_revoked_devices: BTreeSet::new(),
            space_etag: None,
            self_manifest_etag: None,
            local_fingerprints: DeviceReplicaFingerprints::default(),
            existing_records: BTreeMap::new(),
            pending_pushes: vec![push_item],
            vault_locked: false,
            explicit_local_credential_sync: None,
            full_live_fallback: None,
            now_unix_ms: 1000,
        },
        || false,
    )
    .await;
    assert_eq!(out_m8.status, SyncRunOutcomeStatus::Failed);
    assert_eq!(out_m8.error_code, Some("key_epoch_upgrade_required"));
    assert_eq!(out_m8.remote_space_issue, RemoteSpaceManifestIssue::KeyEpochUpgradeRequired);
    assert_eq!(srv.state.lock().unwrap().writes_count, 0);

    srv.stop();
}

/// 启动自定义 401 Digest 响应序列的回环 HTTP 服务（返回 `(base_url, request_count, auth_headers, join_handle)`）。
async fn spawn_digest_sequence_server(
    responses: Vec<(u16, Vec<(&'static str, &'static str)>)>,
) -> (
    String,
    Arc<std::sync::atomic::AtomicUsize>,
    Arc<Mutex<Vec<Option<String>>>>,
    tokio::task::JoinHandle<()>,
) {
    use std::sync::atomic::AtomicUsize;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let count = Arc::new(AtomicUsize::new(0));
    let auths = Arc::new(Mutex::new(Vec::new()));
    let c_srv = Arc::clone(&count);
    let a_srv = Arc::clone(&auths);
    let handle = tokio::spawn(async move {
        let mut idx = 0usize;
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let mut buf = Vec::with_capacity(2048);
            let mut tmp = [0u8; 1024];
            loop {
                match sock.read(&mut tmp).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        buf.extend_from_slice(&tmp[..n]);
                        if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                            break;
                        }
                    }
                }
            }
            let text = String::from_utf8_lossy(&buf);
            let auth_hdr = text
                .lines()
                .find_map(|l| {
                    let (k, v) = l.split_once(':')?;
                    if k.trim().eq_ignore_ascii_case("authorization") {
                        Some(v.trim().to_string())
                    } else {
                        None
                    }
                });
            a_srv.lock().unwrap().push(auth_hdr);
            c_srv.fetch_add(1, std::sync::atomic::Ordering::SeqCst);

            let (code, hdrs) = responses
                .get(idx)
                .cloned()
                .unwrap_or((500, Vec::new()));
            idx += 1;
            let reason = match code {
                200 => "OK",
                401 => "Unauthorized",
                _ => "Internal Server Error",
            };
            let mut resp = format!("HTTP/1.1 {code} {reason}\r\n");
            for (k, v) in hdrs {
                resp.push_str(&format!("{k}: {v}\r\n"));
            }
            resp.push_str("Content-Length: 0\r\nConnection: close\r\n\r\n");
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    });
    (format!("http://127.0.0.1:{}", addr.port()), count, auths, handle)
}

#[tokio::test]
async fn digest_cold_start_stale_true_retries_once_and_succeeds() {
    let (base, count, auths, handle) = spawn_digest_sequence_server(vec![
        (
            401,
            vec![(
                "WWW-Authenticate",
                r#"Digest realm="tk", nonce="nonce1", algorithm=SHA-256, qop="auth""#,
            )],
        ),
        (
            401,
            vec![(
                "WWW-Authenticate",
                r#"Digest realm="tk", nonce="nonce2", algorithm=SHA-256, qop="auth", stale=true"#,
            )],
        ),
        (200, vec![("DAV", "1, 2")]),
    ])
    .await;

    let adapter = make_adapter(&base, Uuid::new_v4(), ReplicaAuthMode::Digest, Some(("u", "p"))).await;
    let caps = adapter.probe_capabilities().await.expect("stale=true retry should succeed");
    assert!(caps.supports_directory_listing);
    assert_eq!(count.load(std::sync::atomic::Ordering::SeqCst), 3);
    let seen = auths.lock().unwrap().clone();
    assert_eq!(seen.len(), 3);
    assert!(seen[0].is_none(), "req 1 must be unauthenticated cold start");
    assert!(seen[1].as_deref().is_some_and(|h| h.contains("nonce=\"nonce1\"")));
    assert!(seen[2].as_deref().is_some_and(|h| h.contains("nonce=\"nonce2\"")));
    handle.abort();
}

#[tokio::test]
async fn digest_cold_start_repeated_stale_true_stops_at_three_requests() {
    let (base, count, _auths, handle) = spawn_digest_sequence_server(vec![
        (
            401,
            vec![(
                "WWW-Authenticate",
                r#"Digest realm="tk", nonce="nonce1", algorithm=SHA-256, qop="auth""#,
            )],
        ),
        (
            401,
            vec![(
                "WWW-Authenticate",
                r#"Digest realm="tk", nonce="nonce2", algorithm=SHA-256, qop="auth", stale=true"#,
            )],
        ),
        (
            401,
            vec![(
                "WWW-Authenticate",
                r#"Digest realm="tk", nonce="nonce3", algorithm=SHA-256, qop="auth", stale=true"#,
            )],
        ),
    ])
    .await;

    let adapter = make_adapter(&base, Uuid::new_v4(), ReplicaAuthMode::Digest, Some(("u", "p"))).await;
    let err = adapter.probe_capabilities().await.unwrap_err();
    assert_eq!(err, SyncAdapterError::Auth);
    assert_eq!(count.load(std::sync::atomic::Ordering::SeqCst), 3);
    handle.abort();
}

#[tokio::test]
async fn digest_cold_start_stale_false_does_not_retry_wrong_password() {
    let (base, count, _auths, handle) = spawn_digest_sequence_server(vec![
        (
            401,
            vec![(
                "WWW-Authenticate",
                r#"Digest realm="tk", nonce="nonce1", algorithm=SHA-256, qop="auth""#,
            )],
        ),
        (
            401,
            vec![(
                "WWW-Authenticate",
                r#"Digest realm="tk", nonce="nonce2", algorithm=SHA-256, qop="auth", stale=false"#,
            )],
        ),
    ])
    .await;

    let adapter = make_adapter(&base, Uuid::new_v4(), ReplicaAuthMode::Auto, Some(("u", "bad"))).await;
    let err = adapter.probe_capabilities().await.unwrap_err();
    assert_eq!(err, SyncAdapterError::Auth);
    assert_eq!(count.load(std::sync::atomic::Ordering::SeqCst), 2);
    handle.abort();
}
