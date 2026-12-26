//! Phase 2c 真实进程内 HTTP GitHub Gist Loopback 集成测试。
//!
//! 严格覆盖 Rev.2 Plan §1.5 全部必测项：
//! 1. 双设备 A/B 端到端收敛、零明文全扫描、`> 1 MiB` 多分片拆分重组（严格 `patch_count == 1`）；
//! 2. 连续三轮增量合并 + `vault_locked = true` 保留旧凭证 `TKREC1\0\0` 帧 + 修改/墓碑化零双存；
//! 3. 远端旧本机包缺失（`Ok(None)`）走 `full_live_fallback`（保留未变更记录 `idx.records[id].revision`）+ 损坏旧包 fail-closed 禁覆写；
//! 4. 容量超限（未压缩 `> 16 MiB` / 分片 `> 32`）→ 返 `PayloadTooLarge`、`patch_count == 0`；
//! 5. 撕裂读最多重读 1 次 `GET`（1 次成功推进 / 2 次失败不推进 `seq`/`hash`）+ 废弃尾片 `null` 清理严格白名单；
//! 6. `F-3` 全量负向矩阵：`Credential` 混入 `plain_section`、`plain_section` 与 `TKDEV1\0` 不一致/幽灵记录、
//!    `outer`/`inner` 四元错配、尾填充非零、`inner_frame` 尾随字节、伪造巨大 `cred_count`/`tkdev1_len`、
//!    旧 `key_epoch` 查表解密、gzip bomb（`> 16 MiB`）、回放/分叉、整帧 `4 KiB` 桶对齐与 CRIME/BREACH 隔离；
//! 7. `public: true`/缺失/非布尔硬拒、`truncated: true` 硬拒（`raw_url` 陷阱端口 `0` 请求）；
//! 8. `403` `X-RateLimit-Remaining: 0`（过去/未来 `Reset`）vs 权限不足、`Retry-After` 空/非法仍判 `RateLimited`、
//!    `422` 零正文 canary 回显、`401`/`404`/`429`、`3xx` 陷阱端口 `0` 请求；
//! 9. `WebDAV + S3 + Gist` 组合矩阵 `detect_replica_overlap`（`Ok` / `GistDelayedOnly` / `NoCommonAutoReplica`）。

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

use flate2::Compression;
use flate2::write::GzEncoder;
use serde_json::{Map, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use uuid::Uuid;
use zeroize::Zeroizing;

use tk_core::sync::crypto::{
    DeviceKeypair, KEY_LEN, KdfParams, MIN_RECORD_CT_LEN, NONCE_LEN, SALT_LEN, WrapPurpose,
    aead_decrypt_with_nonce, aead_encrypt_with_nonce, derive_gist_bundle_key, random_bytes,
    wrap_root_key_verified,
};
use tk_core::sync::engine::{
    DeviceManifestBody, DeviceRecordRef, LocalLiveRecord, PendingPushItem, ReplicaOverlapStatus,
    SyncEngineError, SyncRoundInput, SyncRunOutcomeStatus, detect_replica_overlap,
    encode_device_manifest, record_object_rel_path, seal_record_object,
};
use tk_core::sync::gist::{
    GIST_API_VERSION, GIST_BUNDLE_VERSION, GIST_CHUNK_RAW_BYTES, GIST_MAX_UNCOMPRESSED_BYTES,
    GIST_PAD_BUCKET_BYTES, GIST_PLAIN_MAGIC, GIST_SPACE_FILE_NAME, GIST_USER_AGENT, GistAdapter,
    GistAdapterConfig, GistPlainRecord, build_gist_bundle_aad, collect_stale_self_chunk_deletions,
    encode_gist_bundle, gist_device_chunk_file_name, gist_device_idx_file_name, open_gist_bundle,
    parse_gist_bundle_header, run_gist_sync_round, verify_gist_bundle_header,
};
use tk_core::sync::http_client::hex_lower;
use tk_core::sync::model::{
    DeviceEntry, DeviceReplicaFingerprints, LocalRecordMeta, RecordKind, Revision,
    SPACE_PROTOCOL_VERSION, SpaceManifest, compute_content_hash, decode_base64_standard,
    encode_base64_standard,
};
use tk_core::sync::scheduler::SyncAdapterError;

const TEST_GIST_ID: &str = "0123456789abcdef0123456789abcdef";
const TEST_TOKEN: &str = "ghp_loopback_secret_token_canary_99";

#[derive(Clone)]
enum ForcedHttpReply {
    Raw {
        status: u16,
        reason: &'static str,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
    },
    /// 首次 GET 返回被撕裂的文件集合，后续 GET 返回当前真实状态。
    TornOnce {
        mutated_files: BTreeMap<String, String>,
    },
    /// 每次 GET 都返回被撕裂的文件集合。
    TornAlways {
        mutated_files: BTreeMap<String, String>,
    },
}

struct MockGistState {
    expected_token: String,
    gist_id: String,
    public: bool,
    omit_public: bool,
    public_raw_override: Option<Value>,
    files: BTreeMap<String, String>,
    truncated_files: BTreeMap<String, String>, // name -> raw_url
    etag_seq: u64,
    get_count: usize,
    patch_count: usize,
    last_patch_keys: Vec<(String, bool)>, // (key, is_null)
    headers_seen: Vec<BTreeMap<String, String>>,
    forced_queue: Vec<ForcedHttpReply>,
}

impl MockGistState {
    fn new() -> Self {
        Self {
            expected_token: String::from(TEST_TOKEN),
            gist_id: String::from(TEST_GIST_ID),
            public: false,
            omit_public: false,
            public_raw_override: None,
            files: BTreeMap::new(),
            truncated_files: BTreeMap::new(),
            etag_seq: 1,
            get_count: 0,
            patch_count: 0,
            last_patch_keys: Vec::new(),
            headers_seen: Vec::new(),
            forced_queue: Vec::new(),
        }
    }

    fn current_etag(&self) -> String {
        format!("\"gist-etag-{}\"", self.etag_seq)
    }

    fn build_gist_json(&self, override_files: Option<&BTreeMap<String, String>>) -> Vec<u8> {
        let mut root = Map::new();
        root.insert(String::from("id"), Value::String(self.gist_id.clone()));
        if let Some(ref ov) = self.public_raw_override {
            root.insert(String::from("public"), ov.clone());
        } else if !self.omit_public {
            root.insert(String::from("public"), Value::Bool(self.public));
        }
        let mut files_obj = Map::new();
        let src = override_files.unwrap_or(&self.files);
        for (name, content) in src {
            let mut f = Map::new();
            f.insert(String::from("filename"), Value::String(name.clone()));
            if let Some(raw_url) = self.truncated_files.get(name) {
                f.insert(String::from("truncated"), Value::Bool(true));
                f.insert(String::from("content"), Value::String(content.chars().take(16).collect()));
                f.insert(String::from("raw_url"), Value::String(raw_url.clone()));
            } else {
                f.insert(String::from("truncated"), Value::Bool(false));
                f.insert(String::from("content"), Value::String(content.clone()));
            }
            files_obj.insert(name.clone(), Value::Object(f));
        }
        root.insert(String::from("files"), Value::Object(files_obj));
        serde_json::to_vec(&Value::Object(root)).unwrap()
    }
}

async fn read_http_request(stream: &mut TcpStream) -> Option<(String, String, BTreeMap<String, String>, Vec<u8>)> {
    let mut buf = Vec::with_capacity(4096);
    let mut tmp = [0u8; 8192];
    let header_end = loop {
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
    };
    let head = String::from_utf8_lossy(&buf[..header_end - 4]).to_string();
    let mut lines = head.split("\r\n");
    let req_line = lines.next()?;
    let mut parts = req_line.split_whitespace();
    let method = parts.next()?.to_string();
    let target = parts.next()?.to_string();
    let mut headers = BTreeMap::new();
    let mut content_len = 0usize;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let kl = k.trim().to_ascii_lowercase();
            let val = v.trim().to_string();
            if kl == "content-length" {
                content_len = val.parse::<usize>().unwrap_or(0);
            }
            headers.insert(kl, val);
        }
    }
    let mut body = buf[header_end..].to_vec();
    while body.len() < content_len {
        let n = stream.read(&mut tmp).await.ok()?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&tmp[..n]);
    }
    body.truncate(content_len);
    Some((method, target, headers, body))
}

async fn write_http_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    headers: &[(String, String)],
    body: &[u8],
) {
    let mut resp = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Length: {}\r\nConnection: close\r\n",
        body.len()
    );
    for (k, v) in headers {
        resp.push_str(&format!("{k}: {v}\r\n"));
    }
    resp.push_str("\r\n");
    let _ = stream.write_all(resp.as_bytes()).await;
    let _ = stream.write_all(body).await;
    let _ = stream.flush().await;
}

async fn spawn_mock_gist_server(
    state: Arc<Mutex<MockGistState>>,
) -> (String, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock gist");
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let st = Arc::clone(&state);
            tokio::spawn(async move {
                let Some((method, target, headers, body)) = read_http_request(&mut stream).await
                else {
                    return;
                };
                let (status, reason, resp_headers, resp_body) = {
                    let mut guard = st.lock().unwrap();
                    guard.headers_seen.push(headers.clone());

                    let auth_ok = headers
                        .get("authorization")
                        .is_some_and(|v| v == &format!("Bearer {}", guard.expected_token));
                    if !auth_ok {
                        (
                            401u16,
                            "Unauthorized",
                            vec![(String::from("Content-Type"), String::from("application/json"))],
                            b"{\"message\":\"bad credentials\"}".to_vec(),
                        )
                    } else if target != format!("/gists/{}", guard.gist_id)
                        && target != format!("/api/v3/gists/{}", guard.gist_id)
                    {
                        (
                            404,
                            "Not Found",
                            vec![(String::from("Content-Type"), String::from("application/json"))],
                            b"{\"message\":\"not found\"}".to_vec(),
                        )
                    } else if method == "GET" {
                        guard.get_count += 1;
                        let forced = if !guard.forced_queue.is_empty() {
                            match &guard.forced_queue[0] {
                                ForcedHttpReply::TornAlways { .. } => {
                                    Some(guard.forced_queue[0].clone())
                                }
                                _ => Some(guard.forced_queue.remove(0)),
                            }
                        } else {
                            None
                        };
                        match forced {
                            Some(ForcedHttpReply::Raw {
                                status,
                                reason,
                                headers,
                                body,
                            }) => (status, reason, headers, body),
                            Some(ForcedHttpReply::TornOnce { mutated_files })
                            | Some(ForcedHttpReply::TornAlways { mutated_files }) => {
                                let json = guard.build_gist_json(Some(&mutated_files));
                                (
                                    200,
                                    "OK",
                                    vec![
                                        (
                                            String::from("Content-Type"),
                                            String::from("application/json"),
                                        ),
                                        (String::from("ETag"), guard.current_etag()),
                                    ],
                                    json,
                                )
                            }
                            None => {
                                let etag = guard.current_etag();
                                if headers.get("if-none-match").is_some_and(|v| v == &etag) {
                                    (304, "Not Modified", vec![(String::from("ETag"), etag)], Vec::new())
                                } else {
                                    let json = guard.build_gist_json(None);
                                    (
                                        200,
                                        "OK",
                                        vec![
                                            (
                                                String::from("Content-Type"),
                                                String::from("application/json"),
                                            ),
                                            (String::from("ETag"), etag),
                                        ],
                                        json,
                                    )
                                }
                            }
                        }
                    } else if method == "PATCH" {
                        guard.patch_count += 1;
                        if !guard.forced_queue.is_empty()
                            && matches!(guard.forced_queue[0], ForcedHttpReply::Raw { .. })
                        {
                            let ForcedHttpReply::Raw {
                                status,
                                reason,
                                headers,
                                body,
                            } = guard.forced_queue.remove(0)
                            else {
                                unreachable!()
                            };
                            (status, reason, headers, body)
                        } else {
                            let val: Value = serde_json::from_slice(&body).unwrap();
                            let files = val.get("files").and_then(Value::as_object).unwrap();
                            guard.last_patch_keys.clear();
                            for (name, v) in files {
                                if v.is_null() {
                                    guard.files.remove(name);
                                    guard.last_patch_keys.push((name.clone(), true));
                                } else {
                                    let c = v
                                        .get("content")
                                        .and_then(Value::as_str)
                                        .unwrap()
                                        .to_string();
                                    guard.files.insert(name.clone(), c);
                                    guard.last_patch_keys.push((name.clone(), false));
                                }
                            }
                            guard.etag_seq += 1;
                            let json = guard.build_gist_json(None);
                            (
                                200,
                                "OK",
                                vec![
                                    (
                                        String::from("Content-Type"),
                                        String::from("application/json"),
                                    ),
                                    (String::from("ETag"), guard.current_etag()),
                                ],
                                json,
                            )
                        }
                    } else {
                        (405, "Method Not Allowed", Vec::new(), Vec::new())
                    }
                };
                write_http_response(&mut stream, status, reason, &resp_headers, &resp_body).await;
            });
        }
    });
    (format!("http://127.0.0.1:{}", addr.port()), handle)
}

async fn spawn_trap_server(hits: Arc<Mutex<usize>>) -> (String, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind trap");
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            *hits.lock().unwrap() += 1;
            write_http_response(&mut stream, 200, "OK", &[], b"trap").await;
        }
    });
    (format!("http://127.0.0.1:{}", addr.port()), handle)
}

fn make_manifest(space_id: Uuid, root_key: &[u8; KEY_LEN], mut devices: Vec<DeviceEntry>) -> SpaceManifest {
    devices.sort_by_key(|d| d.device_id);
    let pw = wrap_root_key_verified(&[1u8; KEY_LEN], root_key, space_id, WrapPurpose::Passphrase, 1)
        .unwrap();
    let rec = wrap_root_key_verified(&[2u8; KEY_LEN], root_key, space_id, WrapPurpose::Recovery, 1)
        .unwrap();
    SpaceManifest {
        space_id,
        protocol_version: SPACE_PROTOCOL_VERSION,
        key_epoch: 1,
        kdf_params: KdfParams::default_production(),
        salt: [0x22u8; SALT_LEN],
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

fn make_dev_entry(device_id: Uuid, kp: &DeviceKeypair, name: &str) -> DeviceEntry {
    DeviceEntry {
        device_id,
        ed25519_pubkey_b64: encode_base64_standard(&kp.public_key()),
        display_name: String::from(name),
        added_at_unix_ms: 1_790_000_000_000,
    }
}

fn make_push(id: String, kind: RecordKind, rev: Revision, payload: &[u8], deleted: bool, now_ms: i64) -> PendingPushItem {
    let plain = if deleted { Vec::new() } else { payload.to_vec() };
    PendingPushItem {
        id,
        kind,
        revision: rev,
        content_hash: compute_content_hash(&plain),
        deleted,
        plaintext: Zeroizing::new(plain),
        updated_at_unix_ms: now_ms,
    }
}

async fn make_adapter(api_base: &str) -> GistAdapter {
    GistAdapter::new(GistAdapterConfig {
        replica_id: String::from("rep-gist-1"),
        gist_id: String::from(TEST_GIST_ID),
        api_base_url: Some(api_base.to_string()),
        space_id: Uuid::new_v4(),
        access_token: Zeroizing::new(String::from(TEST_TOKEN)),
        allow_insecure_http_loopback: true,
        request_timeout: None,
    })
    .await
    .expect("build gist adapter")
}

#[tokio::test]
async fn gist_dual_device_convergence_zero_plaintext_and_multichunk_single_patch() {
    let state = Arc::new(Mutex::new(MockGistState::new()));
    let (base_url, _h) = spawn_mock_gist_server(Arc::clone(&state)).await;
    let adapter = make_adapter(&base_url).await;

    let space_id = Uuid::new_v4();
    let root_key = random_bytes::<KEY_LEN>().unwrap();
    let dev_a = Uuid::new_v4();
    let dev_b = Uuid::new_v4();
    let kp_a = DeviceKeypair::generate().unwrap();
    let kp_b = DeviceKeypair::generate().unwrap();
    let manifest = make_manifest(
        space_id,
        &root_key,
        vec![make_dev_entry(dev_a, &kp_a, "win-a"), make_dev_entry(dev_b, &kp_b, "win-b")],
    );

    // 构造 > 1 MiB 不可压缩随机载荷触发多分片（至少 3 片 × <= 525 KiB raw / <= 700 KiB b64）。
    let mut big_payload = vec![0u8; 1_200_000];
    for (i, b) in big_payload.iter_mut().enumerate() {
        // 混合伪随机确保 gzip 无法压缩到单片以内。
        let x = (i as u64).wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        *b = (x >> 33) as u8 ^ (x >> 17) as u8;
    }
    let bm_big_id = format!("bookmark:{}", Uuid::new_v4());
    let bm_secret_id = format!("bookmark:{}", Uuid::new_v4());
    let secret_payload = br#"{"host":"ultra-secret-prod.internal","note":"CANARY_ZERO_PLAINTEXT_HOST"}"#;
    let cred_id = format!("credential:{}", Uuid::new_v4());
    let cred_payload = br#"{"password":"CANARY_CRED_SECRET_XYZ"}"#;

    let pushes_a = vec![
        make_push(bm_big_id.clone(), RecordKind::Bookmark, Revision { counter: 1, device_id: dev_a }, &big_payload, false, 1000),
        make_push(bm_secret_id.clone(), RecordKind::Bookmark, Revision { counter: 2, device_id: dev_a }, secret_payload, false, 1001),
        make_push(cred_id.clone(), RecordKind::Credential, Revision { counter: 3, device_id: dev_a }, cred_payload, false, 1002),
    ];

    let fp_gist = DeviceReplicaFingerprints {
        auto: BTreeSet::new(),
        delayed: [adapter.replica_fingerprint().to_string()].into_iter().collect(),
    };

    let out_a = run_gist_sync_round(
        &adapter,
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
            local_fingerprints: fp_gist.clone(),
            existing_records: BTreeMap::new(),
            pending_pushes: pushes_a,
            full_live_fallback: None,
            vault_locked: false,
            explicit_local_credential_sync: None,
            now_unix_ms: 1002,
        },
        || false,
    )
    .await;
    assert_eq!(out_a.status, SyncRunOutcomeStatus::Success);
    assert!(out_a.manifest_uploaded);
    assert_eq!(out_a.pushed.len(), 3);

    // 验证严格 1 GET + 1 PATCH + 必备请求头 + 多分片 <= 700 KiB + 零明文。
    {
        let st = state.lock().unwrap();
        assert_eq!(st.get_count, 1);
        assert_eq!(st.patch_count, 1);
        let h = &st.headers_seen[0];
        assert_eq!(h.get("accept").map(String::as_str), Some("application/vnd.github+json"));
        assert_eq!(h.get("x-github-api-version").map(String::as_str), Some(GIST_API_VERSION));
        assert_eq!(h.get("user-agent").map(String::as_str), Some(GIST_USER_AGENT));

        let chunk_count = st
            .files
            .keys()
            .filter(|k| k.starts_with(&format!("tk_dev_{}_p", hex_lower(dev_a.as_bytes()))))
            .count();
        assert!(chunk_count >= 3, "expected >=3 chunks for >1MiB incompressible payload, got {chunk_count}");

        for (k, v) in &st.files {
            assert!(!k.contains("CANARY"));
            assert!(!k.contains("ultra-secret"));
            assert!(!v.contains("CANARY_ZERO_PLAINTEXT_HOST"));
            assert!(!v.contains("CANARY_CRED_SECRET_XYZ"));
            assert!(v.len() <= 700 * 1024 + 1024, "chunk {k} too large: {}", v.len());
        }
    }

    // 2. 无变更第二轮 -> 0 PATCH（带 If-None-Match 命中 304）。
    let prev_patches = state.lock().unwrap().patch_count;
    let out_idle = run_gist_sync_round(
        &adapter,
        SyncRoundInput {
            space_id,
            device_id: dev_a,
            device_display_name: String::from("win-a"),
            key_epoch: 1,
            root_key,
            previous_root_keys: BTreeMap::new(),
            device_keypair: &kp_a,
            manifest: out_a.manifest.clone(),
            self_manifest_seq: out_a.self_manifest_seq,
            device_manifest_seqs: out_a.device_manifest_seqs.clone(),
            device_manifest_hashes: out_a.device_manifest_hashes.clone(),
            known_active_devices: out_a.known_active_devices.clone(),
            monotone_revoked_devices: out_a.monotone_revoked_devices.clone(),
            space_etag: out_a.space_etag.clone(),
            self_manifest_etag: out_a.self_manifest_etag.clone(),
            local_fingerprints: fp_gist.clone(),
            existing_records: BTreeMap::new(),
            pending_pushes: Vec::new(),
            full_live_fallback: None,
            vault_locked: false,
            explicit_local_credential_sync: None,
            now_unix_ms: 1500,
        },
        || false,
    )
    .await;
    assert_eq!(out_idle.status, SyncRunOutcomeStatus::Success);
    assert_eq!(state.lock().unwrap().patch_count, prev_patches);

    // 3. 设备 B 拉取并验证完整重组、外层 idx SHA-256 存入 device_manifest_hashes。
    let out_b = run_gist_sync_round(
        &adapter,
        SyncRoundInput {
            space_id,
            device_id: dev_b,
            device_display_name: String::from("win-b"),
            key_epoch: 1,
            root_key,
            previous_root_keys: BTreeMap::new(),
            device_keypair: &kp_b,
            manifest,
            self_manifest_seq: 0,
            device_manifest_seqs: BTreeMap::new(),
            device_manifest_hashes: BTreeMap::new(),
            known_active_devices: BTreeSet::new(),
            monotone_revoked_devices: BTreeSet::new(),
            space_etag: None,
            self_manifest_etag: None,
            local_fingerprints: fp_gist,
            existing_records: BTreeMap::new(),
            pending_pushes: Vec::new(),
            full_live_fallback: None,
            vault_locked: false,
            explicit_local_credential_sync: None,
            now_unix_ms: 2000,
        },
        || false,
    )
    .await;
    assert_eq!(out_b.status, SyncRunOutcomeStatus::Success);
    assert_eq!(out_b.pulled.len(), 3);
    assert_eq!(out_b.device_manifest_seqs.get(&dev_a), Some(&1));

    let expected_idx_hash = {
        let st = state.lock().unwrap();
        let idx_b64 = st.files.get(&gist_device_idx_file_name(dev_a)).unwrap();
        let idx_raw = decode_base64_standard(idx_b64).unwrap();
        compute_content_hash(&idx_raw)
    };
    assert_eq!(out_b.device_manifest_hashes.get(&dev_a), Some(&expected_idx_hash));

    let pulled_big = out_b.pulled.iter().find(|r| r.entry.id == bm_big_id).unwrap();
    assert_eq!(&*pulled_big.plaintext, &big_payload);
    let pulled_cred = out_b.pulled.iter().find(|r| r.entry.id == cred_id).unwrap();
    assert_eq!(&*pulled_cred.plaintext, cred_payload);
}

#[tokio::test]
async fn gist_incremental_merge_vault_locked_preserves_old_creds_and_tombstone_no_dups() {
    let state = Arc::new(Mutex::new(MockGistState::new()));
    let (base_url, _h) = spawn_mock_gist_server(Arc::clone(&state)).await;
    let adapter = make_adapter(&base_url).await;

    let space_id = Uuid::new_v4();
    let root_key = random_bytes::<KEY_LEN>().unwrap();
    let dev_a = Uuid::new_v4();
    let dev_b = Uuid::new_v4();
    let kp_a = DeviceKeypair::generate().unwrap();
    let kp_b = DeviceKeypair::generate().unwrap();
    let manifest = make_manifest(
        space_id,
        &root_key,
        vec![make_dev_entry(dev_a, &kp_a, "win-a"), make_dev_entry(dev_b, &kp_b, "win-b")],
    );

    let bm_a = format!("bookmark:{}", Uuid::new_v4());
    let bm_b = format!("bookmark:{}", Uuid::new_v4());
    let cred_c1 = format!("credential:{}", Uuid::new_v4());

    // 第 1 轮：推送书签 A + 凭证 C1。
    let r1 = run_gist_sync_round(
        &adapter,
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
            pending_pushes: vec![
                make_push(bm_a.clone(), RecordKind::Bookmark, Revision { counter: 1, device_id: dev_a }, b"bm-a-v1", false, 100),
                make_push(cred_c1.clone(), RecordKind::Credential, Revision { counter: 2, device_id: dev_a }, b"cred-c1-secret", false, 101),
            ],
            full_live_fallback: None,
            vault_locked: false,
            explicit_local_credential_sync: None,
            now_unix_ms: 101,
        },
        || false,
    )
    .await;
    assert_eq!(r1.status, SyncRunOutcomeStatus::Success);

    // 第 2 轮：vault_locked == true，仅推增量书签 B（同时附带一条 Setting 墓碑必须被跳过）。
    let r2 = run_gist_sync_round(
        &adapter,
        SyncRoundInput {
            space_id,
            device_id: dev_a,
            device_display_name: String::from("win-a"),
            key_epoch: 1,
            root_key,
            previous_root_keys: BTreeMap::new(),
            device_keypair: &kp_a,
            manifest: r1.manifest.clone(),
            self_manifest_seq: r1.self_manifest_seq,
            device_manifest_seqs: r1.device_manifest_seqs.clone(),
            device_manifest_hashes: r1.device_manifest_hashes.clone(),
            known_active_devices: r1.known_active_devices.clone(),
            monotone_revoked_devices: r1.monotone_revoked_devices.clone(),
            space_etag: r1.space_etag.clone(),
            self_manifest_etag: None,
            local_fingerprints: DeviceReplicaFingerprints::default(),
            existing_records: BTreeMap::new(),
            pending_pushes: vec![
                make_push(bm_b.clone(), RecordKind::Bookmark, Revision { counter: 3, device_id: dev_a }, b"bm-b-v1", false, 200),
                make_push(String::from("setting:theme"), RecordKind::Setting, Revision { counter: 4, device_id: dev_a }, b"", true, 201),
            ],
            full_live_fallback: None,
            vault_locked: true,
            explicit_local_credential_sync: None,
            now_unix_ms: 201,
        },
        || false,
    )
    .await;
    assert_eq!(r2.status, SyncRunOutcomeStatus::Success);

    // 用设备 B 验证：A、B、C1 全部完好保留，且 setting:theme 墓碑不存在！
    let b_after_r2 = run_gist_sync_round(
        &adapter,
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
            local_fingerprints: DeviceReplicaFingerprints::default(),
            existing_records: BTreeMap::new(),
            pending_pushes: Vec::new(),
            full_live_fallback: None,
            vault_locked: false,
            explicit_local_credential_sync: None,
            now_unix_ms: 250,
        },
        || false,
    )
    .await;
    assert_eq!(b_after_r2.status, SyncRunOutcomeStatus::Success);
    assert_eq!(b_after_r2.pulled.len(), 3);
    assert_eq!(
        &*b_after_r2.pulled.iter().find(|r| r.entry.id == bm_a).unwrap().plaintext,
        b"bm-a-v1"
    );
    assert_eq!(
        &*b_after_r2.pulled.iter().find(|r| r.entry.id == bm_b).unwrap().plaintext,
        b"bm-b-v1"
    );
    assert_eq!(
        &*b_after_r2.pulled.iter().find(|r| r.entry.id == cred_c1).unwrap().plaintext,
        b"cred-c1-secret"
    );

    // 第 3 轮：修改 A 并墓碑化 B，零双条目。
    let r3 = run_gist_sync_round(
        &adapter,
        SyncRoundInput {
            space_id,
            device_id: dev_a,
            device_display_name: String::from("win-a"),
            key_epoch: 1,
            root_key,
            previous_root_keys: BTreeMap::new(),
            device_keypair: &kp_a,
            manifest: r2.manifest.clone(),
            self_manifest_seq: r2.self_manifest_seq,
            device_manifest_seqs: r2.device_manifest_seqs.clone(),
            device_manifest_hashes: r2.device_manifest_hashes.clone(),
            known_active_devices: r2.known_active_devices.clone(),
            monotone_revoked_devices: r2.monotone_revoked_devices.clone(),
            space_etag: r2.space_etag.clone(),
            self_manifest_etag: None,
            local_fingerprints: DeviceReplicaFingerprints::default(),
            existing_records: BTreeMap::new(),
            pending_pushes: vec![
                make_push(bm_a.clone(), RecordKind::Bookmark, Revision { counter: 5, device_id: dev_a }, b"bm-a-v2", false, 300),
                make_push(bm_b.clone(), RecordKind::Bookmark, Revision { counter: 6, device_id: dev_a }, b"", true, 301),
            ],
            full_live_fallback: None,
            vault_locked: false,
            explicit_local_credential_sync: None,
            now_unix_ms: 301,
        },
        || false,
    )
    .await;
    assert_eq!(r3.status, SyncRunOutcomeStatus::Success);

    let b_after_r3 = run_gist_sync_round(
        &adapter,
        SyncRoundInput {
            space_id,
            device_id: dev_b,
            device_display_name: String::from("win-b"),
            key_epoch: 1,
            root_key,
            previous_root_keys: BTreeMap::new(),
            device_keypair: &kp_b,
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
            pending_pushes: Vec::new(),
            full_live_fallback: None,
            vault_locked: false,
            explicit_local_credential_sync: None,
            now_unix_ms: 350,
        },
        || false,
    )
    .await;
    assert_eq!(b_after_r3.pulled.len(), 3);
    assert_eq!(
        &*b_after_r3.pulled.iter().find(|r| r.entry.id == bm_a).unwrap().plaintext,
        b"bm-a-v2"
    );
    assert!(b_after_r3.pulled.iter().find(|r| r.entry.id == bm_b).unwrap().entry.deleted);
}

#[tokio::test]
async fn gist_full_live_fallback_preserves_index_revision_and_corrupt_self_fails_closed() {
    let state = Arc::new(Mutex::new(MockGistState::new()));
    let (base_url, _h) = spawn_mock_gist_server(Arc::clone(&state)).await;
    let adapter = make_adapter(&base_url).await;

    let space_id = Uuid::new_v4();
    let root_key = random_bytes::<KEY_LEN>().unwrap();
    let dev_a = Uuid::new_v4();
    let dev_b = Uuid::new_v4();
    let kp_a = DeviceKeypair::generate().unwrap();
    let kp_b = DeviceKeypair::generate().unwrap();
    let manifest = make_manifest(
        space_id,
        &root_key,
        vec![make_dev_entry(dev_a, &kp_a, "win-a"), make_dev_entry(dev_b, &kp_b, "win-b")],
    );

    let bm_existing = format!("bookmark:{}", Uuid::new_v4());
    let bm_new = format!("bookmark:{}", Uuid::new_v4());
    let existing_rev = Revision { counter: 42, device_id: dev_a };
    let existing_hash = compute_content_hash(b"existing-body");

    let mut existing_records = BTreeMap::new();
    existing_records.insert(
        bm_existing.clone(),
        LocalRecordMeta {
            kind: RecordKind::Bookmark,
            revision: existing_rev,
            content_hash: existing_hash,
            deleted: false,
            conflict_state: false,
        },
    );

    let fallback = vec![LocalLiveRecord {
        id: bm_existing.clone(),
        kind: RecordKind::Bookmark,
        content_hash: existing_hash,
        plaintext: Zeroizing::new(b"existing-body".to_vec()),
        updated_at_unix_ms: 500,
    }];

    // 远端旧本机包缺失（Ok(None)）-> 用 full_live_fallback 重建，必须保留 existing_rev(42)！
    let out = run_gist_sync_round(
        &adapter,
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
            existing_records,
            pending_pushes: vec![make_push(
                bm_new.clone(),
                RecordKind::Bookmark,
                Revision { counter: 43, device_id: dev_a },
                b"new-body",
                false,
                600,
            )],
            full_live_fallback: Some(&fallback),
            vault_locked: false,
            explicit_local_credential_sync: None,
            now_unix_ms: 600,
        },
        || false,
    )
    .await;
    assert_eq!(out.status, SyncRunOutcomeStatus::Success);
    assert_eq!(out.pushed.len(), 1); // 仅 pending_pushes 报告为 pushed。

    let out_b = run_gist_sync_round(
        &adapter,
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
            local_fingerprints: DeviceReplicaFingerprints::default(),
            existing_records: BTreeMap::new(),
            pending_pushes: Vec::new(),
            full_live_fallback: None,
            vault_locked: false,
            explicit_local_credential_sync: None,
            now_unix_ms: 700,
        },
        || false,
    )
    .await;
    assert_eq!(out_b.pulled.len(), 2);
    assert_eq!(
        out_b.pulled.iter().find(|r| r.entry.id == bm_existing).unwrap().entry.revision,
        existing_rev
    );

    // 破坏远端本机 idx -> fail-closed 禁覆写（patch_count 不增加）。
    let patches_before = {
        let mut st = state.lock().unwrap();
        st.files.insert(gist_device_idx_file_name(dev_a), String::from("AAAA"));
        st.patch_count
    };
    let out_corrupt = run_gist_sync_round(
        &adapter,
        SyncRoundInput {
            space_id,
            device_id: dev_a,
            device_display_name: String::from("win-a"),
            key_epoch: 1,
            root_key,
            previous_root_keys: BTreeMap::new(),
            device_keypair: &kp_a,
            manifest,
            self_manifest_seq: 1,
            device_manifest_seqs: BTreeMap::new(),
            device_manifest_hashes: BTreeMap::new(),
            known_active_devices: BTreeSet::new(),
            monotone_revoked_devices: BTreeSet::new(),
            space_etag: None,
            self_manifest_etag: None,
            local_fingerprints: DeviceReplicaFingerprints::default(),
            existing_records: BTreeMap::new(),
            pending_pushes: vec![make_push(
                bm_new,
                RecordKind::Bookmark,
                Revision { counter: 44, device_id: dev_a },
                b"should-not-overwrite",
                false,
                800,
            )],
            full_live_fallback: None,
            vault_locked: false,
            explicit_local_credential_sync: None,
            now_unix_ms: 800,
        },
        || false,
    )
    .await;
    assert_eq!(out_corrupt.status, SyncRunOutcomeStatus::Failed);
    assert_eq!(out_corrupt.error_code, Some("corrupt"));
    assert_eq!(state.lock().unwrap().patch_count, patches_before);
}

#[tokio::test]
async fn gist_payload_too_large_rejects_without_patching() {
    let state = Arc::new(Mutex::new(MockGistState::new()));
    let (base_url, _h) = spawn_mock_gist_server(Arc::clone(&state)).await;
    let adapter = make_adapter(&base_url).await;

    let space_id = Uuid::new_v4();
    let root_key = random_bytes::<KEY_LEN>().unwrap();
    let dev_a = Uuid::new_v4();
    let kp_a = DeviceKeypair::generate().unwrap();
    let manifest = make_manifest(space_id, &root_key, vec![make_dev_entry(dev_a, &kp_a, "win-a")]);

    // 超过 16 MiB 未压缩 plain_section 上限 -> PayloadTooLarge 且 0 PATCH。
    let huge = vec![b'A'; GIST_MAX_UNCOMPRESSED_BYTES + 1024];
    let out = run_gist_sync_round(
        &adapter,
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
            pending_pushes: vec![make_push(
                format!("bookmark:{}", Uuid::new_v4()),
                RecordKind::Bookmark,
                Revision { counter: 1, device_id: dev_a },
                &huge,
                false,
                1000,
            )],
            full_live_fallback: None,
            vault_locked: false,
            explicit_local_credential_sync: None,
            now_unix_ms: 1000,
        },
        || false,
    )
    .await;
    assert_eq!(out.status, SyncRunOutcomeStatus::Failed);
    assert_eq!(out.error_code, Some("payload_too_large"));
    assert!(!out.manifest_uploaded);
    assert!(out.pushed.is_empty());
    assert_eq!(state.lock().unwrap().patch_count, 0);
}

#[tokio::test]
async fn gist_torn_read_retry_once_and_stale_chunk_cleanup_whitelist() {
    let state = Arc::new(Mutex::new(MockGistState::new()));
    let (base_url, _h) = spawn_mock_gist_server(Arc::clone(&state)).await;
    let adapter = make_adapter(&base_url).await;

    let space_id = Uuid::new_v4();
    let root_key = random_bytes::<KEY_LEN>().unwrap();
    let dev_a = Uuid::new_v4();
    let dev_b = Uuid::new_v4();
    let kp_a = DeviceKeypair::generate().unwrap();
    let kp_b = DeviceKeypair::generate().unwrap();
    let manifest = make_manifest(
        space_id,
        &root_key,
        vec![make_dev_entry(dev_a, &kp_a, "win-a"), make_dev_entry(dev_b, &kp_b, "win-b")],
    );

    // 1. 先让设备 A 推 1 个大包（>=3 片），同时注入 4 类受保护文件。
    let mut big = vec![0u8; 1_200_000];
    let mut prng: u64 = 0x9e37_79b9_7f4a_7c15;
    for b in &mut big {
        prng ^= prng << 13;
        prng ^= prng >> 7;
        prng ^= prng << 17;
        *b = (prng >> 24) as u8;
    }
    let bm_big = format!("bookmark:{}", Uuid::new_v4());
    let r1 = run_gist_sync_round(
        &adapter,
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
            pending_pushes: vec![make_push(bm_big.clone(), RecordKind::Bookmark, Revision { counter: 1, device_id: dev_a }, &big, false, 100)],
            full_live_fallback: None,
            vault_locked: false,
            explicit_local_credential_sync: None,
            now_unix_ms: 100,
        },
        || false,
    )
    .await;
    assert_eq!(r1.status, SyncRunOutcomeStatus::Success);
    let self_hex = hex_lower(dev_a.as_bytes());
    let r1_chunks = state
        .lock()
        .unwrap()
        .files
        .keys()
        .filter(|k| k.starts_with(&format!("tk_dev_{self_hex}_p")))
        .count();
    assert!(r1_chunks >= 3, "expected >=3 chunks in r1, got {r1_chunks}");

    let other_chunk = gist_device_chunk_file_name(dev_b, 5);
    let bad_name_chunk = format!("tk_dev_{self_hex}_pabc.b64");
    {
        let mut st = state.lock().unwrap();
        st.files.insert(other_chunk.clone(), String::from("OTHER"));
        st.files.insert(String::from("notes.md"), String::from("keep-me"));
        st.files.insert(bad_name_chunk.clone(), String::from("BADNAME"));
    }

    // 2. 缩小包（墓碑化大记录）-> 仅合法尾片 tk_dev_<self>_p001/p002 被置 null，其余 4 类文件完好！
    let r2 = run_gist_sync_round(
        &adapter,
        SyncRoundInput {
            space_id,
            device_id: dev_a,
            device_display_name: String::from("win-a"),
            key_epoch: 1,
            root_key,
            previous_root_keys: BTreeMap::new(),
            device_keypair: &kp_a,
            manifest: r1.manifest.clone(),
            self_manifest_seq: r1.self_manifest_seq,
            device_manifest_seqs: r1.device_manifest_seqs.clone(),
            device_manifest_hashes: r1.device_manifest_hashes.clone(),
            known_active_devices: r1.known_active_devices.clone(),
            monotone_revoked_devices: r1.monotone_revoked_devices.clone(),
            space_etag: r1.space_etag.clone(),
            self_manifest_etag: None,
            local_fingerprints: DeviceReplicaFingerprints::default(),
            existing_records: BTreeMap::new(),
            pending_pushes: vec![make_push(bm_big, RecordKind::Bookmark, Revision { counter: 2, device_id: dev_a }, b"", true, 200)],
            full_live_fallback: None,
            vault_locked: false,
            explicit_local_credential_sync: None,
            now_unix_ms: 200,
        },
        || false,
    )
    .await;
    assert_eq!(r2.status, SyncRunOutcomeStatus::Success);
    {
        let st = state.lock().unwrap();
        assert!(st.files.contains_key(&other_chunk));
        assert!(st.files.contains_key("notes.md"));
        assert!(st.files.contains_key(GIST_SPACE_FILE_NAME));
        assert!(st.files.contains_key(&bad_name_chunk));
        assert!(
            st.last_patch_keys
                .iter()
                .any(|(k, is_null)| *is_null && k == &gist_device_chunk_file_name(dev_a, 1)),
            "expected p001 to be deleted, got last_patch_keys={:?}, all_files={:?}",
            st.last_patch_keys,
            st.files.keys().collect::<Vec<_>>()
        );
        assert!(st.last_patch_keys.iter().all(|(k, is_null)| {
            !*is_null || (k.starts_with(&format!("tk_dev_{self_hex}_p")) && k.ends_with(".b64"))
        }));
    }

    // 3. 先为设备 B 初始化远端本机空包（确保后续撕裂读轮次为 0 PATCH 纯读），再验证撕裂读最多重读 1 次！
    let b_warm = run_gist_sync_round(
        &adapter,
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
            local_fingerprints: DeviceReplicaFingerprints::default(),
            existing_records: BTreeMap::new(),
            pending_pushes: Vec::new(),
            full_live_fallback: None,
            vault_locked: false,
            explicit_local_credential_sync: None,
            now_unix_ms: 250,
        },
        || false,
    )
    .await;
    assert_eq!(b_warm.status, SyncRunOutcomeStatus::Success);

    // 3a. 撕裂读重试：首次 GET 缺失 dev_a 的 p000，重读 1 次成功收敛（0 PATCH）。
    {
        let mut st = state.lock().unwrap();
        st.files.remove(&other_chunk);
        st.files.remove("notes.md");
        st.files.remove(&bad_name_chunk);
        let mut torn = st.files.clone();
        torn.remove(&gist_device_chunk_file_name(dev_a, 0));
        st.forced_queue.push(ForcedHttpReply::TornOnce { mutated_files: torn });
        st.get_count = 0;
        st.patch_count = 0;
    }
    let b_ok = run_gist_sync_round(
        &adapter,
        SyncRoundInput {
            space_id,
            device_id: dev_b,
            device_display_name: String::from("win-b"),
            key_epoch: 1,
            root_key,
            previous_root_keys: BTreeMap::new(),
            device_keypair: &kp_b,
            manifest: b_warm.manifest.clone(),
            self_manifest_seq: b_warm.self_manifest_seq,
            device_manifest_seqs: BTreeMap::new(),
            device_manifest_hashes: BTreeMap::new(),
            known_active_devices: BTreeSet::new(),
            monotone_revoked_devices: BTreeSet::new(),
            space_etag: None,
            self_manifest_etag: None,
            local_fingerprints: DeviceReplicaFingerprints::default(),
            existing_records: BTreeMap::new(),
            pending_pushes: Vec::new(),
            full_live_fallback: None,
            vault_locked: false,
            explicit_local_credential_sync: None,
            now_unix_ms: 300,
        },
        || false,
    )
    .await;
    assert_eq!(b_ok.status, SyncRunOutcomeStatus::Success);
    assert_eq!(state.lock().unwrap().get_count, 2); // 1 次撕裂 + 1 次重读重试
    assert_eq!(state.lock().unwrap().patch_count, 0);
    assert_eq!(b_ok.device_manifest_seqs.get(&dev_a), Some(&2));

    // 4. 撕裂读连续 2 次失败 -> PartialSuccess，绝不推进 device_manifest_seqs / hashes（0 PATCH）！
    {
        let mut st = state.lock().unwrap();
        let mut torn = st.files.clone();
        torn.remove(&gist_device_chunk_file_name(dev_a, 0));
        st.forced_queue.clear();
        st.forced_queue.push(ForcedHttpReply::TornAlways { mutated_files: torn });
        st.get_count = 0;
        st.patch_count = 0;
    }
    let b_fail = run_gist_sync_round(
        &adapter,
        SyncRoundInput {
            space_id,
            device_id: dev_b,
            device_display_name: String::from("win-b"),
            key_epoch: 1,
            root_key,
            previous_root_keys: BTreeMap::new(),
            device_keypair: &kp_b,
            manifest: b_warm.manifest,
            self_manifest_seq: b_warm.self_manifest_seq,
            device_manifest_seqs: BTreeMap::new(),
            device_manifest_hashes: BTreeMap::new(),
            known_active_devices: BTreeSet::new(),
            monotone_revoked_devices: BTreeSet::new(),
            space_etag: None,
            self_manifest_etag: None,
            local_fingerprints: DeviceReplicaFingerprints::default(),
            existing_records: BTreeMap::new(),
            pending_pushes: Vec::new(),
            full_live_fallback: None,
            vault_locked: false,
            explicit_local_credential_sync: None,
            now_unix_ms: 400,
        },
        || false,
    )
    .await;
    assert_eq!(b_fail.status, SyncRunOutcomeStatus::PartialSuccess);
    assert_eq!(state.lock().unwrap().get_count, 2); // 最多重读 1 次！
    assert_eq!(state.lock().unwrap().patch_count, 0);
    assert!(!b_fail.device_manifest_seqs.contains_key(&dev_a));
    assert!(!b_fail.device_manifest_hashes.contains_key(&dev_a));

    // 确认白名单函数直接断言。
    let mut keys = BTreeSet::new();
    keys.insert(gist_device_chunk_file_name(dev_a, 2));
    keys.insert(other_chunk.clone());
    keys.insert(String::from("tk_space.b64"));
    assert_eq!(
        collect_stale_self_chunk_deletions(&keys, &self_hex, 2),
        vec![gist_device_chunk_file_name(dev_a, 2)]
    );
}

#[test]
fn f3_bundle_security_negative_matrix_and_crime_isolation() {
    let space_id = Uuid::new_v4();
    let other_space = Uuid::new_v4();
    let dev_a = Uuid::new_v4();
    let kp_a = DeviceKeypair::generate().unwrap();
    let root_v1 = [0x11u8; KEY_LEN];
    let root_v2 = [0x22u8; KEY_LEN];
    let fps = DeviceReplicaFingerprints::default();

    let bm_id = format!("bookmark:{}", Uuid::new_v4());
    let bm_plain = b"bookmark-plain-marker";
    let bm_hash = compute_content_hash(bm_plain);
    let bm_rev = Revision { counter: 1, device_id: dev_a };
    let bm_ref = DeviceRecordRef {
        id: bm_id.clone(),
        kind: RecordKind::Bookmark,
        revision: bm_rev,
        content_hash: bm_hash,
        deleted: false,
        updated_at_unix_ms: 100,
        key_epoch: 1,
        object_rel_path: record_object_rel_path(RecordKind::Bookmark, &bm_id, bm_rev, &bm_hash).unwrap(),
    };
    let mut plain_map = BTreeMap::new();
    plain_map.insert(
        bm_id.clone(),
        GistPlainRecord {
            entry: bm_ref.clone(),
            plaintext_b64: encode_base64_standard(bm_plain),
        },
    );

    let cred_id = format!("credential:{}", Uuid::new_v4());
    let cred_secret = b"UNIQUE_CRED_CRIME_CANARY_8848";
    let (cred_ref, cred_frame) = seal_record_object(
        &root_v1,
        space_id,
        1,
        &cred_id,
        RecordKind::Credential,
        Revision { counter: 2, device_id: dev_a },
        compute_content_hash(cred_secret),
        false,
        101,
        cred_secret,
    )
    .unwrap();
    let mut cred_map = BTreeMap::new();
    cred_map.insert(cred_id.clone(), (cred_ref.clone(), cred_frame.clone()));

    // 1. 合法包（key_epoch = 1）在 key_epoch = 2 时经 root_key_for_epoch 查表可解密；
    //    并验证整帧 4 KiB 桶对齐与 Credential 绝不出现在 gzip 流中（CRIME/BREACH 隔离）。
    let encoded = encode_gist_bundle(
        &root_v1, &kp_a, space_id, dev_a, 1, 5, "a", &fps, 100, &plain_map, &cred_map,
    )
    .unwrap();
    let header = parse_gist_bundle_header(&encoded.idx_bytes).unwrap();
    let bundle_ct: Vec<u8> = encoded.chunks.iter().flatten().copied().collect();

    let decoded = open_gist_bundle(
        &header,
        encoded.idx_sha256,
        &bundle_ct,
        &kp_a.public_key(),
        &BTreeSet::new(),
        |e| match e {
            1 => Some(root_v1),
            2 => Some(root_v2),
            _ => None,
        },
        true,
    )
    .unwrap();
    assert_eq!(decoded.plain_records.len(), 1);
    assert_eq!(&*decoded.opened_creds.get(&cred_id).unwrap().1, cred_secret);

    // 验证 outer_plain 长度为 4 KiB 整数倍且 Credential 不在 gz_bytes 内。
    let nonce: [u8; NONCE_LEN] = bundle_ct[..NONCE_LEN].try_into().unwrap();
    let key = derive_gist_bundle_key(&root_v1, &nonce, space_id, 1, dev_a).unwrap();
    let aad = build_gist_bundle_aad(GIST_BUNDLE_VERSION, space_id, dev_a, 1, 5);
    let outer_plain = aead_decrypt_with_nonce(&key, &nonce, &aad, &bundle_ct[NONCE_LEN..]).unwrap();
    assert_eq!(outer_plain.len() % GIST_PAD_BUCKET_BYTES, 0);
    let inner_len = u32::from_be_bytes(outer_plain[0..4].try_into().unwrap()) as usize;
    let gz_len = u32::from_be_bytes(outer_plain[4 + 8..4 + 12].try_into().unwrap()) as usize;
    let gz_slice = &outer_plain[4 + 12..4 + 12 + gz_len];
    assert!(!gz_slice.windows(cred_secret.len()).any(|w| w == cred_secret));
    let mut dec = flate2::read::GzDecoder::new(gz_slice);
    let mut plain_json = Vec::new();
    std::io::Read::read_to_end(&mut dec, &mut plain_json).unwrap();
    assert!(!String::from_utf8_lossy(&plain_json).contains("UNIQUE_CRED_CRIME_CANARY_8848"));
    let _ = inner_len;

    // 2. Credential 塞入 plain_section -> encode 拒绝。
    let mut bad_plain_map = BTreeMap::new();
    bad_plain_map.insert(
        cred_id.clone(),
        GistPlainRecord {
            entry: cred_ref.clone(),
            plaintext_b64: encode_base64_standard(cred_secret),
        },
    );
    assert_eq!(
        encode_gist_bundle(&root_v1, &kp_a, space_id, dev_a, 1, 6, "a", &fps, 100, &bad_plain_map, &BTreeMap::new()).unwrap_err(),
        SyncAdapterError::Corrupt
    );

    // 3. outer.space_id 错配 -> SpaceMismatch。
    assert_eq!(
        verify_gist_bundle_header(&encoded.idx_bytes, other_space, dev_a, &kp_a.public_key(), &BTreeSet::new(), None, None).unwrap_err(),
        SyncEngineError::SpaceMismatch
    );
    // 4. 回放与分叉拒绝。
    assert_eq!(
        verify_gist_bundle_header(&encoded.idx_bytes, space_id, dev_a, &kp_a.public_key(), &BTreeSet::new(), Some(6), None).unwrap_err(),
        SyncEngineError::ManifestReplay
    );
    assert_eq!(
        verify_gist_bundle_header(&encoded.idx_bytes, space_id, dev_a, &kp_a.public_key(), &BTreeSet::new(), Some(5), Some([0xFF; 32])).unwrap_err(),
        SyncEngineError::ManifestFork
    );
    // 5. idx 尾随字节拒绝。
    let mut idx_trailing = encoded.idx_bytes.clone();
    idx_trailing.push(0);
    assert_eq!(parse_gist_bundle_header(&idx_trailing).unwrap_err(), SyncAdapterError::Corrupt);

    // 辅助函数：自行封装任意 outer_plain 为已签名 TKGST1\0 并调用 open_gist_bundle。
    let wrap_and_open = |outer_plain: &[u8], seq: u64| {
        let n = random_bytes::<NONCE_LEN>().unwrap();
        let k = derive_gist_bundle_key(&root_v1, &n, space_id, 1, dev_a).unwrap();
        let a = build_gist_bundle_aad(GIST_BUNDLE_VERSION, space_id, dev_a, 1, seq);
        let ct = aead_encrypt_with_nonce(&k, &n, &a, outer_plain).unwrap();
        let mut full = Vec::with_capacity(NONCE_LEN + ct.len());
        full.extend_from_slice(&n);
        full.extend_from_slice(&ct);
        let h_bundle = compute_content_hash(&full);
        let mut idx = Vec::new();
        idx.extend_from_slice(b"TKGST1\0");
        idx.extend_from_slice(&GIST_BUNDLE_VERSION.to_be_bytes());
        idx.extend_from_slice(space_id.as_bytes());
        idx.extend_from_slice(dev_a.as_bytes());
        idx.extend_from_slice(&1u64.to_be_bytes());
        idx.extend_from_slice(&seq.to_be_bytes());
        idx.extend_from_slice(&1u32.to_be_bytes());
        idx.extend_from_slice(&(full.len() as u32).to_be_bytes());
        idx.extend_from_slice(&h_bundle);
        idx.extend_from_slice(&h_bundle); // 1 chunk
        let sig = kp_a.sign(&idx).unwrap();
        idx.extend_from_slice(&sig);
        let hdr = parse_gist_bundle_header(&idx).unwrap();
        open_gist_bundle(&hdr, compute_content_hash(&idx), &full, &kp_a.public_key(), &BTreeSet::new(), |e| (e == 1).then_some(root_v1), true)
    };

    // 6. 尾填充非零必须拒收。
    let mut bad_pad = outer_plain.to_vec();
    *bad_pad.last_mut().unwrap() = 0x01;
    assert_eq!(wrap_and_open(&bad_pad, 5).unwrap_err(), SyncAdapterError::Corrupt);

    // 7. inner_frame 尾随字节必须拒收。
    let mut bad_inner = outer_plain[4..4 + inner_len].to_vec();
    bad_inner.push(0x42);
    let mut bad_outer = vec![0u8; GIST_PAD_BUCKET_BYTES];
    bad_outer[0..4].copy_from_slice(&(bad_inner.len() as u32).to_be_bytes());
    bad_outer[4..4 + bad_inner.len()].copy_from_slice(&bad_inner);
    assert_eq!(wrap_and_open(&bad_outer, 5).unwrap_err(), SyncAdapterError::Corrupt);

    // 8. 幽灵记录（plain_section 与 TKDEV1\0 body.records 不一致）必须拒收。
    let build_custom_inner = |gz_raw: &[u8], tkdev_seq: u64, tkdev_records: Vec<DeviceRecordRef>, cred_cnt: u32, creds: &[&[u8]]| {
        let mut gz_enc = GzEncoder::new(Vec::new(), Compression::new(6));
        std::io::Write::write_all(&mut gz_enc, gz_raw).unwrap();
        let gz = gz_enc.finish().unwrap();
        let body = DeviceManifestBody {
            updated_at_unix_ms: 100,
            device_display_name: String::from("a"),
            auto_replica_fingerprints: Vec::new(),
            delayed_replica_fingerprints: Vec::new(),
            records: tkdev_records,
        };
        let tkdev = encode_device_manifest(&root_v1, &kp_a, space_id, dev_a, 1, tkdev_seq, &body).unwrap();
        let mut frame = Vec::new();
        frame.extend_from_slice(GIST_PLAIN_MAGIC);
        frame.extend_from_slice(&(gz.len() as u32).to_be_bytes());
        frame.extend_from_slice(&gz);
        frame.extend_from_slice(&(tkdev.len() as u32).to_be_bytes());
        frame.extend_from_slice(&tkdev);
        frame.extend_from_slice(&cred_cnt.to_be_bytes());
        for c in creds {
            frame.extend_from_slice(&(c.len() as u32).to_be_bytes());
            frame.extend_from_slice(c);
        }
        let total_unpadded = 4 + frame.len();
        let padded = total_unpadded.div_ceil(GIST_PAD_BUCKET_BYTES) * GIST_PAD_BUCKET_BYTES;
        let mut out = vec![0u8; padded];
        out[0..4].copy_from_slice(&(frame.len() as u32).to_be_bytes());
        out[4..4 + frame.len()].copy_from_slice(&frame);
        out
    };

    // 幽灵记录：plain 有 bm_ref，TKDEV1\0 为空。
    let plain_json_one = serde_json::to_vec(&serde_json::json!({
        "records": [{ "entry": bm_ref, "plaintext_b64": encode_base64_standard(bm_plain) }]
    }))
    .unwrap();
    let ghost_outer = build_custom_inner(&plain_json_one, 5, Vec::new(), 0, &[]);
    assert_eq!(wrap_and_open(&ghost_outer, 5).unwrap_err(), SyncAdapterError::Corrupt);

    // 9. outer/inner manifest_seq 错配。
    let mismatch_seq_outer = build_custom_inner(&plain_json_one, 99, vec![bm_ref.clone()], 0, &[]);
    assert_eq!(wrap_and_open(&mismatch_seq_outer, 5).unwrap_err(), SyncAdapterError::Corrupt);

    // 10. 伪造巨大 cred_count（防 OOM 反除炸弹）。
    let bomb_cred_cnt_outer = build_custom_inner(&plain_json_one, 5, vec![bm_ref], u32::MAX, &[]);
    assert_eq!(wrap_and_open(&bomb_cred_cnt_outer, 5).unwrap_err(), SyncAdapterError::Corrupt);

    // 11. gzip bomb（解压后 > 16 MiB 必须立即中止返 Corrupt）。
    let bomb_payload = vec![b'Z'; GIST_MAX_UNCOMPRESSED_BYTES + 128];
    let mut bomb_gz = GzEncoder::new(Vec::new(), Compression::fast());
    std::io::Write::write_all(&mut bomb_gz, &bomb_payload).unwrap();
    let bomb_gz_bytes = bomb_gz.finish().unwrap();
    assert!(bomb_gz_bytes.len() < GIST_CHUNK_RAW_BYTES);
    let body_empty = DeviceManifestBody {
        updated_at_unix_ms: 100,
        device_display_name: String::from("a"),
        auto_replica_fingerprints: Vec::new(),
        delayed_replica_fingerprints: Vec::new(),
        records: Vec::new(),
    };
    let tkdev_empty = encode_device_manifest(&root_v1, &kp_a, space_id, dev_a, 1, 5, &body_empty).unwrap();
    let mut bomb_frame = Vec::new();
    bomb_frame.extend_from_slice(GIST_PLAIN_MAGIC);
    bomb_frame.extend_from_slice(&(bomb_gz_bytes.len() as u32).to_be_bytes());
    bomb_frame.extend_from_slice(&bomb_gz_bytes);
    bomb_frame.extend_from_slice(&(tkdev_empty.len() as u32).to_be_bytes());
    bomb_frame.extend_from_slice(&tkdev_empty);
    bomb_frame.extend_from_slice(&0u32.to_be_bytes());
    let padded_bomb = (4 + bomb_frame.len()).div_ceil(GIST_PAD_BUCKET_BYTES) * GIST_PAD_BUCKET_BYTES;
    let mut bomb_outer = vec![0u8; padded_bomb];
    bomb_outer[0..4].copy_from_slice(&(bomb_frame.len() as u32).to_be_bytes());
    bomb_outer[4..4 + bomb_frame.len()].copy_from_slice(&bomb_frame);
    assert_eq!(wrap_and_open(&bomb_outer, 5).unwrap_err(), SyncAdapterError::Corrupt);

    // 12. 伪造巨大 tkdev1_len（防 OOM 切片越界）。
    let mut bad_tkdev_frame = Vec::new();
    bad_tkdev_frame.extend_from_slice(GIST_PLAIN_MAGIC);
    bad_tkdev_frame.extend_from_slice(&0u32.to_be_bytes());
    bad_tkdev_frame.extend_from_slice(&u32::MAX.to_be_bytes());
    let mut bad_tkdev_outer = vec![0u8; GIST_PAD_BUCKET_BYTES];
    bad_tkdev_outer[0..4].copy_from_slice(&(bad_tkdev_frame.len() as u32).to_be_bytes());
    bad_tkdev_outer[4..4 + bad_tkdev_frame.len()].copy_from_slice(&bad_tkdev_frame);
    assert_eq!(wrap_and_open(&bad_tkdev_outer, 5).unwrap_err(), SyncAdapterError::Corrupt);

    // 13. inner_frame 长度超过 4 KiB 外层容量也必拒（防越界）。
    let mut bad_content_len = vec![0u8; GIST_PAD_BUCKET_BYTES];
    bad_content_len[0..4].copy_from_slice(&u32::MAX.to_be_bytes());
    assert_eq!(wrap_and_open(&bad_content_len, 5).unwrap_err(), SyncAdapterError::Corrupt);
    let _ = MIN_RECORD_CT_LEN;
}

#[tokio::test]
async fn gist_public_truncated_redirect_and_http_error_matrix() {
    let trap_hits = Arc::new(Mutex::new(0usize));
    let (trap_url, _trap_h) = spawn_trap_server(Arc::clone(&trap_hits)).await;

    let state = Arc::new(Mutex::new(MockGistState::new()));
    let (base_url, _h) = spawn_mock_gist_server(Arc::clone(&state)).await;
    let adapter = make_adapter(&base_url).await;

    // 1. public: true / 缺失 public / 非布尔 public 一律 PublicGistRejected 且零 PATCH。
    for mode in ["true", "omit", "str"] {
        {
            let mut st = state.lock().unwrap();
            st.public = mode == "true";
            st.omit_public = mode == "omit";
            st.public_raw_override = (mode == "str").then(|| Value::String(String::from("false")));
            st.patch_count = 0;
        }
        assert_eq!(
            adapter.test_connection().await.unwrap_err(),
            SyncAdapterError::PublicGistRejected,
            "mode={mode}"
        );
        assert_eq!(state.lock().unwrap().patch_count, 0);
    }
    {
        let mut st = state.lock().unwrap();
        st.public = false;
        st.omit_public = false;
        st.public_raw_override = None;
    }

    // 2. truncated: true 硬拒 Corrupt，raw_url 陷阱端口 0 请求。
    {
        let mut st = state.lock().unwrap();
        st.files.insert(String::from(GIST_SPACE_FILE_NAME), String::from("AAAA"));
        st.truncated_files.insert(
            String::from(GIST_SPACE_FILE_NAME),
            format!("{trap_url}/raw-steal"),
        );
    }
    assert_eq!(adapter.get_gist(None).await.unwrap_err(), SyncAdapterError::Corrupt);
    assert_eq!(*trap_hits.lock().unwrap(), 0);
    state.lock().unwrap().truncated_files.clear();

    // 3. 3xx 重定向（Policy::none()）一律 Unsupported，陷阱端口 0 请求。
    state.lock().unwrap().forced_queue.push(ForcedHttpReply::Raw {
        status: 302,
        reason: "Found",
        headers: vec![(String::from("Location"), format!("{trap_url}/redirect-steal"))],
        body: Vec::new(),
    });
    assert_eq!(adapter.get_gist(None).await.unwrap_err(), SyncAdapterError::Unsupported);
    assert_eq!(*trap_hits.lock().unwrap(), 0);

    // 4. 403 X-RateLimit-Remaining: 0 (未来与过去 Reset) vs 无头 403 Permission。
    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    state.lock().unwrap().forced_queue.push(ForcedHttpReply::Raw {
        status: 403,
        reason: "Forbidden",
        headers: vec![
            (String::from("X-RateLimit-Remaining"), String::from("0")),
            (String::from("X-RateLimit-Reset"), (now_secs + 60).to_string()),
        ],
        body: b"{\"message\":\"API rate limit exceeded\"}".to_vec(),
    });
    assert_eq!(adapter.get_gist(None).await.unwrap_err(), SyncAdapterError::RateLimited);
    let hint = adapter.last_retry_after_secs().unwrap();
    assert!(hint <= 60);

    state.lock().unwrap().forced_queue.push(ForcedHttpReply::Raw {
        status: 403,
        reason: "Forbidden",
        headers: vec![
            (String::from("X-RateLimit-Remaining"), String::from("0")),
            (String::from("X-RateLimit-Reset"), (now_secs.saturating_sub(10)).to_string()),
        ],
        body: b"{}".to_vec(),
    });
    assert_eq!(adapter.get_gist(None).await.unwrap_err(), SyncAdapterError::RateLimited);
    assert_eq!(adapter.last_retry_after_secs(), Some(0));

    state.lock().unwrap().forced_queue.push(ForcedHttpReply::Raw {
        status: 403,
        reason: "Forbidden",
        headers: Vec::new(),
        body: b"{\"message\":\"no gist scope\"}".to_vec(),
    });
    assert_eq!(adapter.get_gist(None).await.unwrap_err(), SyncAdapterError::Permission);

    // 5. 429 空 Retry-After 仍判 RateLimited；422 零正文 canary 回显；404 -> NotFound；401 -> Auth。
    state.lock().unwrap().forced_queue.push(ForcedHttpReply::Raw {
        status: 429,
        reason: "Too Many Requests",
        headers: vec![(String::from("Retry-After"), String::new())],
        body: b"{}".to_vec(),
    });
    assert_eq!(adapter.get_gist(None).await.unwrap_err(), SyncAdapterError::RateLimited);

    state.lock().unwrap().forced_queue.push(ForcedHttpReply::Raw {
        status: 422,
        reason: "Unprocessable Entity",
        headers: Vec::new(),
        body: b"{\"message\":\"CANARY_422_BODY_MUST_NOT_LEAK\"}".to_vec(),
    });
    let err422 = adapter.get_gist(None).await.unwrap_err();
    assert_eq!(err422, SyncAdapterError::Corrupt);
    assert!(!err422.to_string().contains("CANARY_422"));

    state.lock().unwrap().forced_queue.push(ForcedHttpReply::Raw {
        status: 404,
        reason: "Not Found",
        headers: Vec::new(),
        body: b"{}".to_vec(),
    });
    assert_eq!(adapter.get_gist(None).await.unwrap_err(), SyncAdapterError::NotFound);

    let bad_auth = GistAdapter::new(GistAdapterConfig {
        replica_id: String::from("rep-bad"),
        gist_id: String::from(TEST_GIST_ID),
        api_base_url: Some(base_url),
        space_id: Uuid::new_v4(),
        access_token: Zeroizing::new(String::from("ghp_wrong_token")),
        allow_insecure_http_loopback: true,
        request_timeout: None,
    })
    .await
    .unwrap();
    assert_eq!(bad_auth.test_connection().await.unwrap_err(), SyncAdapterError::Auth);
}

#[test]
fn multi_backend_overlap_matrix_webdav_s3_gist() {
    let other = Uuid::new_v4();
    let dav_fp = String::from("1111111111111111");
    let s3_fp = String::from("2222222222222222");
    let gist_fp = String::from("3333333333333333");

    // 1. A(WebDAV + S3 + Gist) vs B(S3 + Gist) -> Ok
    let mut remote = BTreeMap::new();
    remote.insert(
        other,
        DeviceReplicaFingerprints {
            auto: [s3_fp.clone()].into_iter().collect(),
            delayed: [gist_fp.clone()].into_iter().collect(),
        },
    );
    assert_eq!(
        detect_replica_overlap(
            &[dav_fp.clone(), s3_fp.clone()].into_iter().collect(),
            &[gist_fp.clone()].into_iter().collect(),
            &remote,
            &BTreeSet::new()
        ),
        ReplicaOverlapStatus::Ok
    );

    // 2. A(WebDAV + Gist) vs B(S3 + Gist) -> GistDelayedOnly
    assert_eq!(
        detect_replica_overlap(
            &[dav_fp.clone()].into_iter().collect(),
            &[gist_fp.clone()].into_iter().collect(),
            &remote,
            &BTreeSet::new()
        ),
        ReplicaOverlapStatus::GistDelayedOnly
    );

    // 3. A(WebDAV) vs B(S3) -> NoCommonAutoReplica
    remote.insert(
        other,
        DeviceReplicaFingerprints {
            auto: [s3_fp].into_iter().collect(),
            delayed: BTreeSet::new(),
        },
    );
    assert_eq!(
        detect_replica_overlap(
            &[dav_fp].into_iter().collect(),
            &BTreeSet::new(),
            &remote,
            &BTreeSet::new()
        ),
        ReplicaOverlapStatus::NoCommonAutoReplica
    );
}

#[tokio::test]
async fn gist_review_regressions_unsolicited_304_missing_truncated_self_rollback_and_step8_revalidation()
{
    let state = Arc::new(Mutex::new(MockGistState::new()));
    let (base_url, _h) = spawn_mock_gist_server(Arc::clone(&state)).await;
    let adapter = make_adapter(&base_url).await;

    let space_id = Uuid::new_v4();
    let root_key = random_bytes::<KEY_LEN>().unwrap();
    let dev_a = Uuid::new_v4();
    let dev_b = Uuid::new_v4();
    let kp_a = DeviceKeypair::generate().unwrap();
    let kp_b = DeviceKeypair::generate().unwrap();
    let manifest = make_manifest(
        space_id,
        &root_key,
        vec![
            make_dev_entry(dev_a, &kp_a, "win-a"),
            make_dev_entry(dev_b, &kp_b, "win-b"),
        ],
    );

    // 1. Important #1：无 If-None-Match 收到 304 必须返 Unsupported，run_gist_sync_round 不误报 Success。
    state.lock().unwrap().forced_queue.push(ForcedHttpReply::Raw {
        status: 304,
        reason: "Not Modified",
        headers: Vec::new(),
        body: Vec::new(),
    });
    assert_eq!(
        adapter.get_gist(None).await.unwrap_err(),
        SyncAdapterError::Unsupported
    );
    state.lock().unwrap().forced_queue.push(ForcedHttpReply::Raw {
        status: 304,
        reason: "Not Modified",
        headers: Vec::new(),
        body: Vec::new(),
    });
    let out_304 = run_gist_sync_round(
        &adapter,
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
            pending_pushes: Vec::new(),
            full_live_fallback: None,
            vault_locked: false,
            explicit_local_credential_sync: None,
            now_unix_ms: 100,
        },
        || false,
    )
    .await;
    assert_eq!(out_304.status, SyncRunOutcomeStatus::Failed);
    assert_eq!(out_304.error_code, Some("unsupported"));

    // 2. Important #2：tk_* 缺失 truncated 字段必须 fail-closed 返 Corrupt。
    state.lock().unwrap().forced_queue.push(ForcedHttpReply::Raw {
        status: 200,
        reason: "OK",
        headers: vec![(String::from("Content-Type"), String::from("application/json"))],
        body: br#"{"public":false,"files":{"tk_space.b64":{"content":"AA=="}}}"#.to_vec(),
    });
    assert_eq!(
        adapter.get_gist(None).await.unwrap_err(),
        SyncAdapterError::Corrupt
    );

    // 3. Important #3：远端本机包回滚到旧但签名合法的 seq 时，返 Failed / replay_or_fork 且 0 PATCH。
    let old_bundle = encode_gist_bundle(
        &root_key,
        &kp_a,
        space_id,
        dev_a,
        1,
        1, // 旧 seq = 1（本机已知 self_manifest_seq = 5）
        "win-a",
        &DeviceReplicaFingerprints::default(),
        100,
        &BTreeMap::new(),
        &BTreeMap::new(),
    )
    .unwrap();
    let man_env = tk_core::sync::model::encode_manifest_envelope(&manifest, &root_key).unwrap();
    {
        let mut st = state.lock().unwrap();
        st.files.clear();
        st.files.insert(
            String::from(GIST_SPACE_FILE_NAME),
            encode_base64_standard(&man_env),
        );
        st.files.insert(
            gist_device_idx_file_name(dev_a),
            encode_base64_standard(&old_bundle.idx_bytes),
        );
        for (i, ch) in old_bundle.chunks.iter().enumerate() {
            st.files.insert(
                gist_device_chunk_file_name(dev_a, i),
                encode_base64_standard(ch),
            );
        }
        st.patch_count = 0;
    }
    let out_rollback = run_gist_sync_round(
        &adapter,
        SyncRoundInput {
            space_id,
            device_id: dev_a,
            device_display_name: String::from("win-a"),
            key_epoch: 1,
            root_key,
            previous_root_keys: BTreeMap::new(),
            device_keypair: &kp_a,
            manifest: manifest.clone(),
            self_manifest_seq: 5,
            device_manifest_seqs: BTreeMap::new(),
            device_manifest_hashes: BTreeMap::new(),
            known_active_devices: BTreeSet::new(),
            monotone_revoked_devices: BTreeSet::new(),
            space_etag: None,
            self_manifest_etag: None,
            local_fingerprints: DeviceReplicaFingerprints::default(),
            existing_records: BTreeMap::new(),
            pending_pushes: vec![make_push(
                format!("bookmark:{}", Uuid::new_v4()),
                RecordKind::Bookmark,
                Revision { counter: 6, device_id: dev_a },
                b"should-not-write",
                false,
                200,
            )],
            full_live_fallback: None,
            vault_locked: false,
            explicit_local_credential_sync: None,
            now_unix_ms: 200,
        },
        || false,
    )
    .await;
    assert_eq!(out_rollback.status, SyncRunOutcomeStatus::Failed);
    assert_eq!(out_rollback.error_code, Some("replay_or_fork"));
    assert_eq!(state.lock().unwrap().patch_count, 0);

    // 4. Important #4：Step 8 撕裂读重试 GET 返回新增吊销本机的 tk_space.b64 时立即 fail-closed 返 Failed / device_revoked。
    let dev_b_bundle = encode_gist_bundle(
        &root_key,
        &kp_b,
        space_id,
        dev_b,
        1,
        1,
        "win-b",
        &DeviceReplicaFingerprints::default(),
        250,
        &BTreeMap::new(),
        &BTreeMap::new(),
    )
    .unwrap();
    let mut revoked_manifest = manifest.clone();
    revoked_manifest.revoked_devices.push(tk_core::sync::model::RevokedDeviceEntry {
        device_id: dev_a,
        ed25519_pubkey_b64: encode_base64_standard(&kp_a.public_key()),
        revoked_at_unix_ms: 300,
    });
    let revoked_env =
        tk_core::sync::model::encode_manifest_envelope(&revoked_manifest, &root_key).unwrap();
    {
        let mut st = state.lock().unwrap();
        st.files.insert(
            gist_device_idx_file_name(dev_b),
            encode_base64_standard(&dev_b_bundle.idx_bytes),
        );
        for (i, ch) in dev_b_bundle.chunks.iter().enumerate() {
            st.files.insert(
                gist_device_chunk_file_name(dev_b, i),
                encode_base64_standard(ch),
            );
        }
        // 首次 GET 缺 dev_b_p000 触发 Step 8 撕裂读重试。
        let mut torn_files = st.files.clone();
        torn_files.remove(&gist_device_chunk_file_name(dev_b, 0));
        st.forced_queue
            .push(ForcedHttpReply::TornOnce { mutated_files: torn_files });
        // 第二次 GET（Step 8 重读）返回已吊销 dev_a 的 tk_space.b64。
        st.files.insert(
            String::from(GIST_SPACE_FILE_NAME),
            encode_base64_standard(&revoked_env),
        );
    }
    let out_step8_revoked = run_gist_sync_round(
        &adapter,
        SyncRoundInput {
            space_id,
            device_id: dev_a,
            device_display_name: String::from("win-a"),
            key_epoch: 1,
            root_key,
            previous_root_keys: BTreeMap::new(),
            device_keypair: &kp_a,
            manifest: manifest.clone(),
            self_manifest_seq: 1,
            device_manifest_seqs: BTreeMap::new(),
            device_manifest_hashes: BTreeMap::new(),
            known_active_devices: BTreeSet::new(),
            monotone_revoked_devices: BTreeSet::new(),
            space_etag: None,
            self_manifest_etag: None,
            local_fingerprints: DeviceReplicaFingerprints::default(),
            existing_records: BTreeMap::new(),
            pending_pushes: Vec::new(),
            full_live_fallback: None,
            vault_locked: false,
            explicit_local_credential_sync: None,
            now_unix_ms: 350,
        },
        || false,
    )
    .await;
    assert_eq!(out_step8_revoked.status, SyncRunOutcomeStatus::Failed);
    assert_eq!(out_step8_revoked.error_code, Some("device_revoked"));
    assert_eq!(state.lock().unwrap().patch_count, 0);
    assert!(out_step8_revoked.monotone_revoked_devices.contains(&dev_a));
    assert!(!out_step8_revoked.device_manifest_seqs.contains_key(&dev_b));

    // Minor #3：验证 GistPlainRecord Debug 脱敏不回显 plaintext_b64。
    let bm_id = format!("bookmark:{}", Uuid::new_v4());
    let bm_rev = Revision { counter: 1, device_id: dev_a };
    let bm_hash = compute_content_hash(b"secret-plain");
    let rec = GistPlainRecord {
        entry: DeviceRecordRef {
            id: bm_id.clone(),
            kind: RecordKind::Bookmark,
            revision: bm_rev,
            content_hash: bm_hash,
            deleted: false,
            updated_at_unix_ms: 100,
            key_epoch: 1,
            object_rel_path: record_object_rel_path(RecordKind::Bookmark, &bm_id, bm_rev, &bm_hash)
                .unwrap(),
        },
        plaintext_b64: String::from("CANARY_PLAIN_B64_SECRET"),
    };
    let dbg = format!("{rec:?}");
    assert!(!dbg.contains("CANARY_PLAIN_B64_SECRET"));
    assert!(dbg.contains("plaintext_b64_len"));
}
