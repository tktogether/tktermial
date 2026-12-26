//! Phase 3 Task 1 局域网同步协议综合集成与对抗测试（纯回环，零外部网络、零触碰真实 `%APPDATA%`）。

use std::collections::BTreeSet;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use uuid::Uuid;
use zeroize::Zeroizing;

use tk_core::sync::crypto::{
    DeviceKeypair, KEY_LEN, derive_lan_discovery_key, random_bytes,
};
use tk_core::sync::engine::DeviceRecordRef;
use tk_core::sync::lan::discovery::{
    BEACON_FLAG_PAIRING_OPEN, BEACON_FLAG_SYNC_READY, BEACON_LEN, BEACON_WINDOW_SECS,
    BeaconRateLimiter, DISCOVERED_PEER_TTL_MS, DiscoveryCache, MAX_DISCOVERED_PEERS,
    MAX_RATE_LIMIT_IPS, MULTICAST_V4_ADDR, beacon_window_id, bind_multicast_v4,
    decode_and_verify_beacon, encode_beacon, validate_beacon_send_target,
};
use tk_core::sync::lan::exchange::{
    MAX_RECORD_BATCH_SIZE, RecordBatchReq, SyncDone, decode_device_manifest_frame,
    decode_record_batch_req, decode_record_missing, decode_record_object_resp,
    decode_space_manifest_frame, decode_sync_done, encode_device_manifest_frame,
    encode_record_batch_req, encode_record_missing, encode_record_object_resp,
    encode_space_manifest_frame, encode_sync_done, filter_credential_refs_for_locked_vault,
};
use tk_core::sync::lan::pairing::{
    PAIR_MAX_PIN_ATTEMPTS, PAIR_P1_LEN, PAIR_P2_LEN, PAIR_P3_LEN, PairingError, PairingIdentity,
    PairingInitiatorSession, SAS_WORDS, initiator_accept_p1_to_p5, responder_run_p1_to_p5,
};
use tk_core::sync::lan::peers::{
    LAN_PEERS_FILE_NAME, LAN_PEERS_SCHEMA_VERSION, LanPeerEntry, LanPeersError, LanPeersFile,
    LanPeersLoadState, MAX_LAN_PEERS_BYTES, MAX_LAN_PEERS_COUNT, lan_peer_replica_key,
};
use tk_core::sync::lan::transport::{
    CloseReason, FramedCipher, HandshakeContext, InboundLimiter, InboundSlotKind,
    MAX_DATA_FRAME_BYTES, MAX_HANDSHAKE_FRAME_BYTES, MSG_CLOSE, MSG_RECORD_OBJECT_RESP,
    TransportError, client_handshake_sync, connect_and_handshake_sync, glare_should_keep_outbound,
    read_initial_hello_frame, read_raw_frame, server_handshake_sync, write_raw_frame,
};
use tk_core::sync::lan::{is_allowed_lan_ip, unix_now_ms, unix_now_secs};
use tk_core::sync::model::{
    DeviceEntry, MAX_MAN_ENVELOPE_BYTES, RecordKind, Revision, encode_base64_standard,
};
use tk_core::sync::webdav::MAX_RECORD_ENVELOPE_BYTES;

fn temp_dir(label: &str) -> PathBuf {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let id = SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "tk_lan_sync_test_{label}_{}_{}",
        std::process::id(),
        id
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn make_identity(
    space_id: Uuid,
    key_epoch: u64,
    display_name: &str,
) -> (PairingIdentity, [u8; 32]) {
    let kp = DeviceKeypair::generate().expect("gen keypair");
    let pk = kp.public_key();
    let id = PairingIdentity {
        space_id,
        key_epoch,
        device_id: Uuid::new_v4(),
        display_name: display_name.to_string(),
        device_keypair: kp,
        paired_peers: Vec::new(),
        monotone_revoked: BTreeSet::new(),
        manifest_revoked: BTreeSet::new(),
        listen_port: None,
    };
    (id, pk)
}

fn make_handshake_ctx(
    id: &PairingIdentity,
    root_key: [u8; KEY_LEN],
    paired_peers: Vec<LanPeerEntry>,
    registry: Vec<DeviceEntry>,
    manifest_revoked: BTreeSet<Uuid>,
) -> HandshakeContext {
    let disc = derive_lan_discovery_key(&root_key, id.space_id, id.key_epoch).expect("disc key");
    HandshakeContext {
        self_device_id: id.device_id,
        space_id: id.space_id,
        key_epoch: id.key_epoch,
        root_key: Zeroizing::new(root_key),
        discovery_key: disc,
        device_keypair: id.device_keypair.clone(),
        paired_peers,
        manifest_device_registry: registry,
        monotone_revoked: id.monotone_revoked.clone(),
        manifest_revoked,
        listen_port: None,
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

fn contains_subslice(haystack: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty() && haystack.windows(needle.len()).any(|w| w == needle)
}

#[test]
fn peers_file_load_version_matrix_corrupt_backup_limit_and_safe_archive() {
    let dir = temp_dir("peers_file");
    let path = dir.join(LAN_PEERS_FILE_NAME);

    assert_eq!(LanPeersFile::load(&path).state, LanPeersLoadState::Missing);

    // 版本探测矩阵（非精确整数 1 一律 UnsupportedVersion 且硬禁重置）。
    for raw in [
        serde_json::json!({}),
        serde_json::json!({ "schema_version": 0 }),
        serde_json::json!({ "schema_version": 2 }),
        serde_json::json!({ "schema_version": "1" }),
        serde_json::json!({ "schema_version": 1.0 }),
        serde_json::json!({ "schema_version": true }),
        serde_json::json!({ "schema_version": null }),
    ] {
        std::fs::write(&path, serde_json::to_vec(&raw).unwrap()).unwrap();
        assert_eq!(
            LanPeersFile::load(&path).state,
            LanPeersLoadState::UnsupportedVersion,
            "case: {raw}"
        );
        assert_eq!(
            LanPeersFile::reset_corrupt_with_backup(&path),
            Err(LanPeersError::UnsupportedVersion)
        );
    }

    // Corrupt 态允许备份 `.bak-corrupt-*`。
    std::fs::write(&path, b"{broken").unwrap();
    assert_eq!(LanPeersFile::load(&path).state, LanPeersLoadState::Corrupt);
    let bak = LanPeersFile::reset_corrupt_with_backup(&path).expect("reset corrupt");
    assert!(bak.file_name().unwrap().to_string_lossy().contains(".bak-corrupt-"));
    assert!(!path.exists());

    // 超 1 MiB 拒读。
    std::fs::write(&path, vec![b' '; (MAX_LAN_PEERS_BYTES + 1) as usize]).unwrap();
    assert_eq!(LanPeersFile::load(&path).state, LanPeersLoadState::PayloadTooLarge);
    std::fs::remove_file(&path).unwrap();

    // 正常保存 / 未知字段拒收 / 校验规则 / 64 条上限 / 安全归档。
    let self_id = Uuid::new_v4();
    let space_id = Uuid::new_v4();
    let mut file = LanPeersFile::default_new();
    assert_eq!(file.schema_version, LAN_PEERS_SCHEMA_VERSION);
    assert!(!file.config.enabled);
    assert!(!file.config.allow_loopback_test);

    // 拒绝自配对与跨空间。
    let self_entry = LanPeerEntry::new_paired(self_id, space_id, [1u8; 32], "self".into(), 100, None);
    assert_eq!(
        file.upsert_paired_peer(self_entry, self_id, space_id),
        Err(LanPeersError::SelfPairingForbidden)
    );
    let other_space = LanPeerEntry::new_paired(
        Uuid::new_v4(),
        Uuid::new_v4(),
        [1u8; 32],
        "other".into(),
        100,
        None,
    );
    assert_eq!(
        file.upsert_paired_peer(other_space, self_id, space_id),
        Err(LanPeersError::SpaceMismatch)
    );

    // 填满 64 条，第 65 条拒收。
    let first_peer = Uuid::new_v4();
    for i in 0..MAX_LAN_PEERS_COUNT {
        let dev = if i == 0 { first_peer } else { Uuid::new_v4() };
        let entry = LanPeerEntry::new_paired(
            dev,
            space_id,
            [i as u8; 32],
            format!("Peer-{i}"),
            1_000 + i as i64,
            Some("192.168.1.10:47890".into()),
        );
        file.upsert_paired_peer(entry, self_id, space_id).expect("upsert ok");
    }
    assert_eq!(file.lan_config_epoch, MAX_LAN_PEERS_COUNT as u64);
    let overflow = LanPeerEntry::new_paired(
        Uuid::new_v4(),
        space_id,
        [0xFF; 32],
        "Overflow".into(),
        2_000,
        None,
    );
    assert_eq!(
        file.upsert_paired_peer(overflow, self_id, space_id),
        Err(LanPeersError::LimitReached)
    );

    // 已有 device_id 但公钥不一致拒绝静默覆盖。
    let conflict = LanPeerEntry::new_paired(
        first_peer,
        space_id,
        [0xEE; 32],
        "Evil".into(),
        3_000,
        None,
    );
    assert_eq!(
        file.upsert_paired_peer(conflict, self_id, space_id),
        Err(LanPeersError::PubkeyMismatch)
    );

    // M-8: last_error_code 长度上限 <= 64 字节。
    let mut err_code_entry = LanPeerEntry::new_paired(
        Uuid::new_v4(),
        space_id,
        [0x12; 32],
        "ErrLen".into(),
        3_100,
        None,
    );
    err_code_entry.last_error_code = Some("e".repeat(64));
    assert!(err_code_entry.validate().is_ok());
    err_code_entry.last_error_code = Some("e".repeat(65));
    assert_eq!(err_code_entry.validate(), Err(LanPeersError::InvalidPeer));

    // 吊销并测试安全归档（仅移除已吊销且在 monotone_revoked 中的条目，绝不删 monotone_revoked）。
    assert!(file.revoke_peer(first_peer, 4_000));
    let mut monotone_revoked = BTreeSet::new();
    assert_eq!(file.prune_revoked_confirmed(&monotone_revoked), 0);
    monotone_revoked.insert(first_peer);
    assert_eq!(file.prune_revoked_confirmed(&monotone_revoked), 1);
    assert!(monotone_revoked.contains(&first_peer));
    assert_eq!(file.peers.len(), MAX_LAN_PEERS_COUNT - 1);

    // 保存 + 重读 + 副本键格式 + 脱敏 Debug。
    file.save_atomic(&path).expect("save ok");
    let reloaded = LanPeersFile::load_strict(&path).expect("load ok").unwrap();
    assert_eq!(reloaded, file);
    assert_eq!(
        lan_peer_replica_key(first_peer),
        format!("lan:{}", first_peer.hyphenated())
    );
    assert!(!format!("{reloaded:?}").contains("Peer-1"));

    // deny_unknown_fields。
    let mut val = serde_json::to_value(&file).unwrap();
    val.as_object_mut()
        .unwrap()
        .insert("extra".into(), serde_json::json!(123));
    std::fs::write(&path, serde_json::to_vec(&val).unwrap()).unwrap();
    assert_eq!(LanPeersFile::load(&path).state, LanPeersLoadState::Corrupt);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn discovery_beacon_wire_format_privacy_window_and_rejections() {
    let root_key = random_bytes::<KEY_LEN>().unwrap();
    let space_id = Uuid::from_bytes([0xAB; 16]);
    let dev_a = Uuid::from_bytes([0xCD; 16]);
    let dev_b = Uuid::from_bytes([0xEF; 16]);
    let disc_e1 = derive_lan_discovery_key(&root_key, space_id, 1).unwrap();
    let disc_e2 = derive_lan_discovery_key(&root_key, space_id, 2).unwrap();

    let now_secs = 1_800_000_000u64;
    let win = beacon_window_id(now_secs);
    let beacon = encode_beacon(
        &disc_e1,
        dev_a,
        BEACON_FLAG_SYNC_READY | BEACON_FLAG_PAIRING_OPEN,
        47890,
        win,
        false,
    )
    .expect("encode ok");
    assert_eq!(beacon.len(), BEACON_LEN);

    // 隐私断言：64B 报文中严禁出现 space_id / device_id / 十六进制 / 主机名 / 用户名。
    assert!(!contains_subslice(&beacon, space_id.as_bytes()));
    assert!(!contains_subslice(&beacon, dev_a.as_bytes()));
    assert!(!contains_subslice(&beacon, hex_lower(space_id.as_bytes()).as_bytes()));
    assert!(!contains_subslice(&beacon, hex_lower(dev_a.as_bytes()).as_bytes()));
    if let Ok(user) = std::env::var("USERNAME")
        && user.len() >= 3
    {
        assert!(!contains_subslice(&beacon, user.as_bytes()));
    }
    if let Ok(host) = std::env::var("COMPUTERNAME")
        && host.len() >= 3
    {
        assert!(!contains_subslice(&beacon, host.as_bytes()));
    }

    // 正常解码与自身回声抑制。
    let decoded = decode_and_verify_beacon(&beacon, &disc_e1, dev_b, now_secs, false)
        .expect("verify ok")
        .expect("not self echo");
    assert_eq!(decoded.tcp_port, 47890);
    assert_eq!(
        decoded.flags,
        BEACON_FLAG_SYNC_READY | BEACON_FLAG_PAIRING_OPEN
    );
    assert_eq!(
        decode_and_verify_beacon(&beacon, &disc_e1, dev_a, now_secs, false).expect("self echo"),
        None
    );

    // 窗口轮换变化与 ±1 容错（15 min），±2 拒收。
    let next_win_beacon =
        encode_beacon(&disc_e1, dev_a, BEACON_FLAG_SYNC_READY, 47890, win + 1, false).unwrap();
    assert_ne!(&beacon[16..48], &next_win_beacon[16..48]);
    assert!(
        decode_and_verify_beacon(&beacon, &disc_e1, dev_b, now_secs + BEACON_WINDOW_SECS, false)
            .is_ok()
    );
    assert!(
        decode_and_verify_beacon(&beacon, &disc_e1, dev_b, now_secs - BEACON_WINDOW_SECS, false)
            .is_ok()
    );
    assert!(
        decode_and_verify_beacon(
            &beacon,
            &disc_e1,
            dev_b,
            now_secs + 2 * BEACON_WINDOW_SECS,
            false
        )
        .is_err()
    );

    // 仅当前 key_epoch 有效。
    assert!(decode_and_verify_beacon(&beacon, &disc_e2, dev_b, now_secs, false).is_err());

    // 非零 reserved、未知 flags、错误长度、低端口拒收。
    let mut bad_reserved = beacon;
    bad_reserved[14] = 1;
    assert!(decode_and_verify_beacon(&bad_reserved, &disc_e1, dev_b, now_secs, false).is_err());

    let mut bad_flags = beacon;
    bad_flags[10] = 0x04;
    assert!(decode_and_verify_beacon(&bad_flags, &disc_e1, dev_b, now_secs, false).is_err());
    assert!(encode_beacon(&disc_e1, dev_a, 0x0004, 47890, win, false).is_err());
    assert!(encode_beacon(&disc_e1, dev_a, 0, 80, win, false).is_err());
    assert!(encode_beacon(&disc_e1, dev_a, 0, 0, win, true).is_err());

    assert!(decode_and_verify_beacon(&beacon[..63], &disc_e1, dev_b, now_secs, false).is_err());
    let mut long_buf = beacon.to_vec();
    long_buf.push(0);
    assert!(decode_and_verify_beacon(&long_buf, &disc_e1, dev_b, now_secs, false).is_err());

    // 受控 IP 地址白名单。
    assert!(is_allowed_lan_ip(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 5)), false));
    assert!(is_allowed_lan_ip(IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1)), false));
    assert!(is_allowed_lan_ip(IpAddr::V4(Ipv4Addr::new(172, 16, 0, 1)), false));
    assert!(is_allowed_lan_ip(IpAddr::V4(Ipv4Addr::new(169, 254, 1, 2)), false));
    assert!(is_allowed_lan_ip(IpAddr::V6("fe80::1".parse().unwrap()), false));
    assert!(is_allowed_lan_ip(IpAddr::V6("fd00::1".parse().unwrap()), false));
    assert!(!is_allowed_lan_ip(IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)), false));
    assert!(is_allowed_lan_ip(IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)), true));
    assert!(!is_allowed_lan_ip(IpAddr::V6(Ipv6Addr::LOCALHOST), false));
    assert!(is_allowed_lan_ip(IpAddr::V6(Ipv6Addr::LOCALHOST), true));
    assert!(!is_allowed_lan_ip(IpAddr::V4(Ipv4Addr::new(8, 8, 8, 8)), true));
    assert!(!is_allowed_lan_ip(IpAddr::V6("2001:4860:4860::8888".parse().unwrap()), true));
    assert!(!is_allowed_lan_ip(IpAddr::V6("::ffff:8.8.8.8".parse().unwrap()), true));
    assert!(!is_allowed_lan_ip(IpAddr::V4(Ipv4Addr::UNSPECIFIED), true));
    assert!(!is_allowed_lan_ip(IpAddr::V4(Ipv4Addr::BROADCAST), true));
    assert!(bind_multicast_v4(Ipv4Addr::new(8, 8, 8, 8), 47890, true).is_err());
    assert!(bind_multicast_v4(Ipv4Addr::LOCALHOST, 47890, false).is_err());
    assert!(
        validate_beacon_send_target(SocketAddr::new(IpAddr::V4(MULTICAST_V4_ADDR), 47890), false)
            .is_ok()
    );
    assert!(
        validate_beacon_send_target(SocketAddr::new(IpAddr::V4(Ipv4Addr::new(8, 8, 8, 8)), 47890), true)
            .is_err()
    );
}

#[test]
fn discovery_rate_limiter_and_cache_dedup_eviction() {
    let now = Instant::now();
    let mut limiter = BeaconRateLimiter::new(now);
    let ip1 = IpAddr::V4(Ipv4Addr::new(192, 168, 1, 10));
    let mut allowed = 0;
    for _ in 0..15 {
        if limiter.allow(ip1, now) {
            allowed += 1;
        }
    }
    assert_eq!(allowed, 10);

    // 400 个不同源 IP 洪泛：跟踪表硬上限 <= 256。
    let mut t = now + Duration::from_secs(2);
    for i in 0..400u16 {
        let ip = IpAddr::V4(Ipv4Addr::new(10, 0, (i / 256) as u8, (i % 256) as u8));
        let _ = limiter.allow(ip, t);
        t += Duration::from_millis(12);
        assert!(limiter.tracked_ip_count() <= MAX_RATE_LIMIT_IPS);
    }

    // 发现缓存按 (source_ip, tcp_port) 去重并限 64 条。
    let mut cache = DiscoveryCache::new();
    let base_ms = 1_800_000_000_000i64;
    let first_edge = cache.upsert(ip1, 47890, [1u8; 16], BEACON_FLAG_SYNC_READY, base_ms);
    assert!(first_edge);
    let rotated_edge = cache.upsert(ip1, 47890, [2u8; 16], BEACON_FLAG_SYNC_READY, base_ms + 300);
    assert!(!rotated_edge);
    assert_eq!(cache.len(), 1);
    assert_eq!(cache.list(base_ms + 300)[0].peer_hint, [2u8; 16]);

    // 塞入 80 个不同对端 -> 硬上限 64 条，淘汰最老。
    for i in 0..80u16 {
        let ip = IpAddr::V4(Ipv4Addr::new(192, 168, 2, (i + 1) as u8));
        cache.upsert(ip, 47890, [i as u8; 16], BEACON_FLAG_SYNC_READY, base_ms + 1_000 + i as i64);
        assert!(cache.len() <= MAX_DISCOVERED_PEERS);
    }
    assert_eq!(cache.len(), MAX_DISCOVERED_PEERS);
    // TTL 90s 过期清理。
    assert!(cache.list(base_ms + 1_000 + 80 + DISCOVERED_PEER_TTL_MS).is_empty());
}

#[test]
fn sas_word_table_is_256_unique_ascii_words() {
    let mut set = BTreeSet::new();
    for w in SAS_WORDS {
        assert!(!w.is_empty());
        assert!(w.is_ascii());
        assert!(set.insert(w), "duplicate SAS word: {w}");
    }
    assert_eq!(set.len(), 256);
}

#[tokio::test]
async fn pairing_normal_roundtrip_dual_sas_and_no_identity_in_plaintext() {
    let space_id = Uuid::new_v4();
    let (id_a, pk_a) = make_identity(space_id, 1, "Laptop-Alice");
    let (id_b, pk_b) = make_identity(space_id, 1, "Desktop-Bob");
    let mut session_a = PairingInitiatorSession::start(unix_now_ms()).unwrap();
    let pin = session_a.pin_secret().to_string();
    assert!(format!("{session_a:?}").contains("<redacted>"));
    assert!(!format!("{session_a:?}").contains(&pin));

    let (mut client_s, mut server_s) = tokio::io::duplex(64 * 1024);
    let (mut mitm_client, mut mitm_server) = tokio::io::duplex(64 * 1024);

    // 使用透明记录代理抓取明文 P1..P3 字节，验证零长期身份泄露。
    let tap = tokio::spawn(async move {
        let p1 = read_raw_frame(&mut server_s, MAX_HANDSHAKE_FRAME_BYTES).await.unwrap();
        assert_eq!(p1.len(), PAIR_P1_LEN);
        write_raw_frame(&mut mitm_client, &p1, MAX_HANDSHAKE_FRAME_BYTES).await.unwrap();

        let p2 = read_raw_frame(&mut mitm_client, MAX_HANDSHAKE_FRAME_BYTES).await.unwrap();
        assert_eq!(p2.len(), PAIR_P2_LEN);
        write_raw_frame(&mut server_s, &p2, MAX_HANDSHAKE_FRAME_BYTES).await.unwrap();

        let p3 = read_raw_frame(&mut server_s, MAX_HANDSHAKE_FRAME_BYTES).await.unwrap();
        assert_eq!(p3.len(), PAIR_P3_LEN);
        write_raw_frame(&mut mitm_client, &p3, MAX_HANDSHAKE_FRAME_BYTES).await.unwrap();

        let _ = tokio::io::copy_bidirectional(&mut server_s, &mut mitm_client).await;
        (p1, p2, p3)
    });

    let peer_ip = IpAddr::V4(Ipv4Addr::LOCALHOST);
    let server_task = tokio::spawn(async move {
        let (mode, p1) = read_initial_hello_frame(&mut mitm_server).await.unwrap();
        assert_eq!(mode, 0x02);
        let pending_a = initiator_accept_p1_to_p5(
            &mut mitm_server,
            &p1,
            peer_ip,
            &mut session_a,
            &id_a,
            None,
        )
        .await
        .expect("initiator p1..p5 ok");
        let sas_a = pending_a.sas.clone();
        let entry_a = pending_a.confirm_and_finish(&mut mitm_server).await.expect("initiator p6 ok");
        (sas_a, entry_a)
    });

    let pending_b = responder_run_p1_to_p5(&mut client_s, &pin, &id_b, None)
        .await
        .expect("responder p1..p5 ok");
    let sas_b = pending_b.sas.clone();
    let entry_b = pending_b.confirm_and_finish(&mut client_s).await.expect("responder p6 ok");

    let (sas_a, entry_a) = server_task.await.unwrap();
    drop(client_s);
    let (p1, p2, p3) = tap.await.unwrap();

    // 双方双屏 SAS 完全一致。
    assert_eq!(sas_a, sas_b);
    assert_eq!(sas_a.code.len(), 6);
    assert_eq!(sas_a.formatted_code().len(), 7);
    assert_eq!(entry_a.pubkey_bytes().unwrap(), pk_b);
    assert_eq!(entry_b.pubkey_bytes().unwrap(), pk_a);

    // 明文 P1..P3 零长期身份/显示名/空间ID泄露。
    let mut plaintext = Vec::new();
    plaintext.extend_from_slice(&p1);
    plaintext.extend_from_slice(&p2);
    plaintext.extend_from_slice(&p3);
    assert!(!contains_subslice(&plaintext, &pk_a));
    assert!(!contains_subslice(&plaintext, &pk_b));
    assert!(!contains_subslice(&plaintext, space_id.as_bytes()));
    assert!(!contains_subslice(&plaintext, b"Laptop-Alice"));
    assert!(!contains_subslice(&plaintext, b"Desktop-Bob"));
}

#[tokio::test]
async fn pairing_h1_fresh_ephemeral_x25519_per_inbound_connection() {
    let space_id = Uuid::new_v4();
    let (id_a, _) = make_identity(space_id, 1, "Alice");
    let (id_b, _) = make_identity(space_id, 1, "Bob");
    let mut session_a = PairingInitiatorSession::start(unix_now_ms()).unwrap();
    let pin = session_a.pin_secret().to_string();
    let peer_ip = IpAddr::V4(Ipv4Addr::LOCALHOST);

    let mut seen_ea = Vec::new();
    let mut seen_na = Vec::new();
    for _ in 0..2 {
        let (mut client_s, mut server_s) = tokio::io::duplex(64 * 1024);
        let id_b_clone = PairingIdentity {
            space_id: id_b.space_id,
            key_epoch: id_b.key_epoch,
            device_id: id_b.device_id,
            display_name: id_b.display_name.clone(),
            device_keypair: id_b.device_keypair.clone(),
            paired_peers: Vec::new(),
            monotone_revoked: BTreeSet::new(),
            manifest_revoked: BTreeSet::new(),
            listen_port: None,
        };
        let pin_clone = pin.clone();
        let client_fut = async move { responder_run_p1_to_p5(&mut client_s, &pin_clone, &id_b_clone, None).await };
        let server_fut = async {
            let (_mode, p1) = read_initial_hello_frame(&mut server_s).await.unwrap();
            initiator_accept_p1_to_p5(&mut server_s, &p1, peer_ip, &mut session_a, &id_a, None).await
        };
        let (res_b, res_a) = tokio::join!(client_fut, server_fut);
        let pending_a = res_a.expect("a ok");
        let pending_b = res_b.expect("b ok");
        assert_eq!(pending_a.ephemeral_pub_a, pending_b.ephemeral_pub_a);
        seen_ea.push(pending_a.ephemeral_pub_a);
        seen_na.push(pending_a.nonce_a);
    }

    assert_ne!(seen_ea[0], seen_ea[1], "H-1 VIOLATION: e_A reused across connections!");
    assert_ne!(seen_na[0], seen_na[1], "H-1 VIOLATION: n_A reused across connections!");
}

#[tokio::test]
async fn pairing_p6_drop_prevents_commit_and_mitm_breaks_sas() {
    let space_id = Uuid::new_v4();
    let (id_a, _) = make_identity(space_id, 1, "Alice");
    let (id_b, _) = make_identity(space_id, 1, "Bob");
    let mut session_a = PairingInitiatorSession::start(unix_now_ms()).unwrap();
    let pin = session_a.pin_secret().to_string();
    let peer_ip = IpAddr::V4(Ipv4Addr::LOCALHOST);

    // 1. 响应端未发 P6b 即断开 -> 发起端不得提交。
    let (mut client_s, mut server_s) = tokio::io::duplex(64 * 1024);
    let pin_c = pin.clone();
    let client_task = tokio::spawn(async move {
        let pending_b = responder_run_p1_to_p5(&mut client_s, &pin_c, &id_b, None).await.unwrap();
        drop(pending_b);
        drop(client_s);
    });
    let (_mode, p1) = read_initial_hello_frame(&mut server_s).await.unwrap();
    let pending_a = initiator_accept_p1_to_p5(&mut server_s, &p1, peer_ip, &mut session_a, &id_a, None)
        .await
        .unwrap();
    let res = pending_a.confirm_and_finish(&mut server_s).await;
    assert!(res.is_err(), "must not commit without peer P6");
    client_task.await.unwrap();

    // 2. MITM 篡改 P3 中的 e_B -> Commit-Reveal 校验必须拒绝。
    let (id_b2, _) = make_identity(space_id, 1, "Bob2");
    let (mut client_s, mut mitm_s) = tokio::io::duplex(64 * 1024);
    let (mut mitm_c, mut server_s) = tokio::io::duplex(64 * 1024);
    let pin_c = pin.clone();
    let mitm_task = tokio::spawn(async move {
        let p1 = read_raw_frame(&mut mitm_s, MAX_HANDSHAKE_FRAME_BYTES).await.unwrap();
        write_raw_frame(&mut mitm_c, &p1, MAX_HANDSHAKE_FRAME_BYTES).await.unwrap();
        let p2 = read_raw_frame(&mut mitm_c, MAX_HANDSHAKE_FRAME_BYTES).await.unwrap();
        write_raw_frame(&mut mitm_s, &p2, MAX_HANDSHAKE_FRAME_BYTES).await.unwrap();
        let mut p3 = read_raw_frame(&mut mitm_s, MAX_HANDSHAKE_FRAME_BYTES).await.unwrap();
        p3[0] ^= 0x01; // 篡改 e_B
        write_raw_frame(&mut mitm_c, &p3, MAX_HANDSHAKE_FRAME_BYTES).await.unwrap();
    });
    let client_fut = async move { responder_run_p1_to_p5(&mut client_s, &pin_c, &id_b2, None).await };
    let server_fut = async {
        let (_mode, p1) = read_initial_hello_frame(&mut server_s).await.unwrap();
        initiator_accept_p1_to_p5(&mut server_s, &p1, peer_ip, &mut session_a, &id_a, None).await
    };
    let (_rb, ra) = tokio::join!(client_fut, server_fut);
    assert_eq!(ra.unwrap_err(), PairingError::SasMismatch);
    mitm_task.await.unwrap();

    // 3. 主动 MITM 在 P1..P3 替换自己的 e_M1 / e_M2（绕过 C_B）并试图透传 P4 密文 ->
    // 发起端 AEAD 解密 P4 必失败，且不消耗 3 次 PIN 配额。
    let prev_attempts = session_a.failed_pin_attempts();
    let peer_ip_3 = IpAddr::V4(Ipv4Addr::new(192, 168, 1, 77));
    let (id_b3, _) = make_identity(space_id, 1, "Bob3");
    let (mut client_s, mut mitm_s) = tokio::io::duplex(64 * 1024);
    let (mut mitm_c, mut server_s) = tokio::io::duplex(64 * 1024);
    let pin_c = pin.clone();
    let mitm_active = tokio::spawn(async move {
        let mut p1 = read_raw_frame(&mut mitm_s, MAX_HANDSHAKE_FRAME_BYTES).await.unwrap();
        let fake_e_b = [0x42u8; 32];
        let fake_n_b = [0x24u8; 32];
        let mut p3_fake = [0u8; PAIR_P3_LEN];
        p3_fake[0..32].copy_from_slice(&fake_e_b);
        p3_fake[32..64].copy_from_slice(&fake_n_b);
        use sha2::{Digest, Sha256};
        let mut h = Sha256::new();
        h.update(b"TKLAN-CB\0");
        h.update(fake_e_b);
        h.update(fake_n_b);
        let fake_cb = h.finalize();
        p1[12..44].copy_from_slice(&fake_cb);
        write_raw_frame(&mut mitm_c, &p1, MAX_HANDSHAKE_FRAME_BYTES).await.unwrap();

        let mut p2 = read_raw_frame(&mut mitm_c, MAX_HANDSHAKE_FRAME_BYTES).await.unwrap();
        // 替换发起端 e_A 后转发给响应端。
        p2[0..32].copy_from_slice(&[0x99u8; 32]);
        write_raw_frame(&mut mitm_s, &p2, MAX_HANDSHAKE_FRAME_BYTES).await.unwrap();

        let _real_p3 = read_raw_frame(&mut mitm_s, MAX_HANDSHAKE_FRAME_BYTES).await.unwrap();
        write_raw_frame(&mut mitm_c, &p3_fake, MAX_HANDSHAKE_FRAME_BYTES).await.unwrap();

        // 原样转发 B 加密的 P4 -> 双方密钥不同，发起端必 AEAD 解密失败。
        let p4 = read_raw_frame(&mut mitm_s, MAX_HANDSHAKE_FRAME_BYTES).await.unwrap();
        write_raw_frame(&mut mitm_c, &p4, MAX_HANDSHAKE_FRAME_BYTES).await.unwrap();
    });
    let client_fut = async move {
        let r = responder_run_p1_to_p5(&mut client_s, &pin_c, &id_b3, None).await;
        drop(client_s);
        r
    };
    let server_fut = async {
        let (_mode, p1) = read_initial_hello_frame(&mut server_s).await.unwrap();
        let r = initiator_accept_p1_to_p5(&mut server_s, &p1, peer_ip_3, &mut session_a, &id_a, None).await;
        drop(server_s);
        r
    };
    let (rb, ra) = tokio::join!(client_fut, server_fut);
    assert!(ra.is_err());
    assert!(rb.is_err());
    assert_eq!(session_a.failed_pin_attempts(), prev_attempts);
    mitm_active.await.unwrap();
}

#[tokio::test]
async fn pairing_pre_pin_garbage_no_quota_and_3_wrong_pins_destroy_across_ips() {
    let space_id = Uuid::new_v4();
    let (id_a, _) = make_identity(space_id, 1, "Alice");
    let mut session_a = PairingInitiatorSession::start(unix_now_ms()).unwrap();
    let real_pin = session_a.pin_secret().to_string();
    let wrong_pin = if real_pin == "000000" { "111111" } else { "000000" };

    // Pre-PIN 垃圾包（未解密 P4）绝不消耗 3 次配额。
    let (mut c_bad, mut s_bad) = tokio::io::duplex(64 * 1024);
    let ip_junk = IpAddr::V4(Ipv4Addr::new(192, 168, 1, 50));
    let junk_client = tokio::spawn(async move {
        let mut p1 = [0u8; PAIR_P1_LEN];
        p1[0..8].copy_from_slice(b"TKLH1\0\0\0");
        p1[8..10].copy_from_slice(&1u16.to_be_bytes());
        p1[10] = 0x02;
        p1[12..44].copy_from_slice(&[0xAA; 32]);
        write_raw_frame(&mut c_bad, &p1, MAX_HANDSHAKE_FRAME_BYTES).await.unwrap();
        let _p2 = read_raw_frame(&mut c_bad, MAX_HANDSHAKE_FRAME_BYTES).await.unwrap();
        // 发送不匹配 C_B 的垃圾 P3。
        write_raw_frame(&mut c_bad, &[0xBB; PAIR_P3_LEN], MAX_HANDSHAKE_FRAME_BYTES).await.unwrap();
    });
    let (_mode, p1) = read_initial_hello_frame(&mut s_bad).await.unwrap();
    assert!(
        initiator_accept_p1_to_p5(&mut s_bad, &p1, ip_junk, &mut session_a, &id_a, None)
            .await
            .is_err()
    );
    junk_client.await.unwrap();
    assert_eq!(session_a.failed_pin_attempts(), 0);
    assert!(!session_a.is_destroyed());

    // 连续 3 次来自不同 IP 的 AEAD 解密后错 PIN -> 第 3 次立刻全局销毁会话。
    for attempt in 1..=PAIR_MAX_PIN_ATTEMPTS {
        let (id_b, _) = make_identity(space_id, 1, "Attacker");
        let (mut cs, mut ss) = tokio::io::duplex(64 * 1024);
        let ip = IpAddr::V4(Ipv4Addr::new(192, 168, 1, 100 + attempt));
        let wp = wrong_pin.to_string();
        let (rb, ra) = tokio::join!(
            responder_run_p1_to_p5(&mut cs, &wp, &id_b, None),
            async {
                let (_mode, p1) = read_initial_hello_frame(&mut ss).await.unwrap();
                initiator_accept_p1_to_p5(&mut ss, &p1, ip, &mut session_a, &id_a, None).await
            }
        );
        let expected = if attempt < PAIR_MAX_PIN_ATTEMPTS {
            PairingError::InvalidCode
        } else {
            PairingError::Exhausted
        };
        assert_eq!(ra.unwrap_err(), expected);
        assert_eq!(rb.unwrap_err(), expected);
        assert_eq!(session_a.failed_pin_attempts(), attempt);
    }
    assert!(session_a.is_destroyed());

    // 销毁后即便提交正确 PIN 也必须拒绝。
    let (id_b, _) = make_identity(space_id, 1, "LateBob");
    let (mut cs, mut ss) = tokio::io::duplex(64 * 1024);
    let (rb, ra) = tokio::join!(
        responder_run_p1_to_p5(&mut cs, &real_pin, &id_b, None),
        async {
            let (_mode, p1) = read_initial_hello_frame(&mut ss).await.unwrap();
            initiator_accept_p1_to_p5(
                &mut ss,
                &p1,
                IpAddr::V4(Ipv4Addr::new(192, 168, 1, 200)),
                &mut session_a,
                &id_a,
                None,
            )
            .await
        }
    );
    assert_eq!(ra.unwrap_err(), PairingError::Exhausted);
    assert!(rb.is_err());
}

#[tokio::test]
async fn pairing_policy_rejections_space_epoch_self_pubkey_and_revoked() {
    let space_a = Uuid::new_v4();
    let space_b = Uuid::new_v4();
    let (mut id_a, _) = make_identity(space_a, 2, "Alice");
    let peer_ip = IpAddr::V4(Ipv4Addr::LOCALHOST);

    let cases = vec![
        ("space", space_b, 2u64, None, PairingError::SpaceMismatch),
        ("epoch", space_a, 1u64, None, PairingError::KeyEpochMismatch),
        ("self", space_a, 2u64, Some(id_a.device_id), PairingError::SelfPairingForbidden),
    ];

    for (label, sp, ep, forced_dev, expected) in cases {
        let mut session = PairingInitiatorSession::start(unix_now_ms()).unwrap();
        let pin = session.pin_secret().to_string();
        let (mut id_b, _) = make_identity(sp, ep, label);
        if let Some(d) = forced_dev {
            id_b.device_id = d;
        }
        let (mut cs, mut ss) = tokio::io::duplex(64 * 1024);
        let (rb, ra) = tokio::join!(
            responder_run_p1_to_p5(&mut cs, &pin, &id_b, None),
            async {
                let (_m, p1) = read_initial_hello_frame(&mut ss).await.unwrap();
                initiator_accept_p1_to_p5(&mut ss, &p1, peer_ip, &mut session, &id_a, None).await
            }
        );
        assert_eq!(ra.unwrap_err(), expected, "case {label}");
        assert_eq!(rb.unwrap_err(), expected, "case {label}");
    }

    // 已有 device_id 但公钥不同 -> PubkeyMismatch。
    let (id_b, _pk_b) = make_identity(space_a, 2, "Bob");
    id_a.paired_peers.push(LanPeerEntry::new_paired(
        id_b.device_id,
        space_a,
        [0x77; 32],
        "OldBob".into(),
        100,
        None,
    ));
    let mut session = PairingInitiatorSession::start(unix_now_ms()).unwrap();
    let pin = session.pin_secret().to_string();
    let (mut cs, mut ss) = tokio::io::duplex(64 * 1024);
    let (rb, ra) = tokio::join!(
        responder_run_p1_to_p5(&mut cs, &pin, &id_b, None),
        async {
            let (_m, p1) = read_initial_hello_frame(&mut ss).await.unwrap();
            initiator_accept_p1_to_p5(&mut ss, &p1, peer_ip, &mut session, &id_a, None).await
        }
    );
    assert_eq!(ra.unwrap_err(), PairingError::PubkeyMismatch);
    assert_eq!(rb.unwrap_err(), PairingError::PubkeyMismatch);
}

#[tokio::test]
async fn transport_sync_handshake_roundtrip_busy_revoked_registry_and_glare() {
    let space_id = Uuid::new_v4();
    let root_key = random_bytes::<KEY_LEN>().unwrap();
    let (id_a, pk_a) = make_identity(space_id, 1, "Alice");
    let (id_b, pk_b) = make_identity(space_id, 1, "Bob");
    let peer_a_in_b = LanPeerEntry::new_paired(id_a.device_id, space_id, pk_a, "Alice".into(), 100, None);
    let peer_b_in_a = LanPeerEntry::new_paired(id_b.device_id, space_id, pk_b, "Bob".into(), 100, None);

    // 真实 TCP loopback 监听 + 正常双向认证。
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let ctx_a = make_handshake_ctx(&id_a, root_key, vec![peer_b_in_a.clone()], vec![], BTreeSet::new());
    let ctx_b = make_handshake_ctx(&id_b, root_key, vec![peer_a_in_b.clone()], vec![], BTreeSet::new());

    let srv = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let (mode, hello) = read_initial_hello_frame(&mut stream).await.unwrap();
        assert_eq!(mode, 0x01);
        let mut sess = server_handshake_sync(&mut stream, &hello, &ctx_b, unix_now_secs(), |_| None)
            .await
            .expect("server auth ok");
        assert_eq!(sess.cipher.send_seq(), 0);
        assert_eq!(sess.cipher.recv_seq(), 0);
        assert_eq!(sess.peer_device_id, id_a.device_id);
        let (mt, payload) = sess.cipher.recv_frame(&mut stream).await.unwrap();
        assert_eq!(mt, 0x15);
        assert_eq!(payload, b"ping");
        sess.cipher.send_close(&mut stream, CloseReason::Normal).await.unwrap();
        // Close 后拒收后续数据。
        assert_eq!(sess.cipher.recv_frame(&mut stream).await.unwrap_err(), TransportError::Closed);
    });

    let (mut cli_stream, mut cli_sess) = connect_and_handshake_sync(addr, true, &ctx_a).await.unwrap();
    assert_eq!(cli_sess.cipher.send_seq(), 0);
    assert_eq!(cli_sess.cipher.recv_seq(), 0);
    cli_sess.cipher.send_frame(&mut cli_stream, 0x15, b"ping").await.unwrap();
    let (mt, close_pl) = cli_sess.cipher.recv_frame(&mut cli_stream).await.unwrap();
    assert_eq!(mt, MSG_CLOSE);
    assert_eq!(close_pl, vec![CloseReason::Normal.as_u8()]);
    assert!(cli_sess.cipher.is_closed());
    srv.await.unwrap();

    // 错 space_tag_proof / 旧 key_epoch 在 ClientHello 即被拦截。
    let other_root = [0x99; KEY_LEN];
    let ctx_bad = make_handshake_ctx(&id_a, other_root, vec![peer_b_in_a.clone()], vec![], BTreeSet::new());
    let ctx_b2 = make_handshake_ctx(&id_b, root_key, vec![peer_a_in_b.clone()], vec![], BTreeSet::new());
    let (mut cs, mut ss) = tokio::io::duplex(64 * 1024);
    let (_rc, rs) = tokio::join!(
        client_handshake_sync(&mut cs, &ctx_bad, unix_now_secs()),
        async {
            let (_m, h) = read_initial_hello_frame(&mut ss).await.unwrap();
            server_handshake_sync(&mut ss, &h, &ctx_b2, unix_now_secs(), |_| None).await
        }
    );
    assert_eq!(rs.unwrap_err(), TransportError::SpaceTagProofRejected);

    // Server Busy 精准传递 Close(Busy)。
    let (mut cs, mut ss) = tokio::io::duplex(64 * 1024);
    let (rc, rs) = tokio::join!(
        client_handshake_sync(&mut cs, &ctx_a, unix_now_secs()),
        async {
            let (_m, h) = read_initial_hello_frame(&mut ss).await.unwrap();
            server_handshake_sync(&mut ss, &h, &ctx_b2, unix_now_secs(), |_| Some(CloseReason::Busy)).await
        }
    );
    assert_eq!(rc.unwrap_err(), TransportError::RemoteClosed(CloseReason::Busy));
    assert_eq!(rs.unwrap_err(), TransportError::RemoteClosed(CloseReason::Busy));

    // manifest.device_registry 公钥与 lan_peers 不一致必须拒绝！
    let bad_registry = vec![DeviceEntry {
        device_id: id_a.device_id,
        ed25519_pubkey_b64: encode_base64_standard(&[0x55; 32]),
        display_name: "Alice".into(),
        added_at_unix_ms: 100,
    }];
    let ctx_b_bad_reg = make_handshake_ctx(&id_b, root_key, vec![peer_a_in_b], bad_registry, BTreeSet::new());
    let (mut cs, mut ss) = tokio::io::duplex(64 * 1024);
    let (rc, rs) = tokio::join!(
        client_handshake_sync(&mut cs, &ctx_a, unix_now_secs()),
        async {
            let (_m, h) = read_initial_hello_frame(&mut ss).await.unwrap();
            server_handshake_sync(&mut ss, &h, &ctx_b_bad_reg, unix_now_secs(), |_| None).await
        }
    );
    assert_eq!(rs.unwrap_err(), TransportError::PubkeyMismatch);
    assert_eq!(rc.unwrap_err(), TransportError::RemoteClosed(CloseReason::Revoked));

    // Glare 字节序破僵规则。
    let low = Uuid::from_bytes([0x01; 16]);
    let high = Uuid::from_bytes([0xFF; 16]);
    assert!(glare_should_keep_outbound(high, low));
    assert!(!glare_should_keep_outbound(low, high));
}

#[tokio::test]
async fn transport_framing_tamper_replay_reflection_eof_and_seq_overflow() {
    // 严格 10 值 CloseReason。
    for code in 0u8..=9u8 {
        let r = CloseReason::try_from_u8(code).expect("valid close reason");
        assert_eq!(r.as_u8(), code);
    }
    assert_eq!(CloseReason::try_from_u8(10), None);

    let c2s = [0x11u8; KEY_LEN];
    let s2c = [0x22u8; KEY_LEN];

    // 篡改密文拒绝。
    let mut sender = FramedCipher::new(c2s, s2c, true, MAX_HANDSHAKE_FRAME_BYTES);
    let mut receiver = FramedCipher::new(c2s, s2c, false, MAX_HANDSHAKE_FRAME_BYTES);
    let mut wire = Vec::new();
    sender.send_frame(&mut wire, 0x15, b"hello").await.unwrap();
    let mut tampered = wire.clone();
    tampered[6] ^= 0x01;
    assert_eq!(
        receiver.recv_frame(&mut tampered.as_slice()).await.unwrap_err(),
        TransportError::AeadFailed
    );

    // 反射攻击（C->S 帧发回给 C 自身）拒绝。
    let mut self_recv = FramedCipher::new(c2s, s2c, true, MAX_HANDSHAKE_FRAME_BYTES);
    assert_eq!(
        self_recv.recv_frame(&mut wire.as_slice()).await.unwrap_err(),
        TransportError::AeadFailed
    );

    // 重放帧（seq=0 发给期望 seq=1 的接收端）拒绝。
    let mut valid_recv = FramedCipher::new(c2s, s2c, false, MAX_HANDSHAKE_FRAME_BYTES);
    assert!(valid_recv.recv_frame(&mut wire.as_slice()).await.is_ok());
    assert_eq!(
        valid_recv.recv_frame(&mut wire.as_slice()).await.unwrap_err(),
        TransportError::AeadFailed
    );

    // 无 Close 直接 EOF 必报错 UnexpectedEof。
    assert_eq!(
        valid_recv.recv_frame(&mut (&[][..])).await.unwrap_err(),
        TransportError::UnexpectedEof
    );

    // seq >= u64::MAX - 1 拒绝非 Close 数据帧并强制 Close。
    let mut near_max = FramedCipher::new(c2s, s2c, true, MAX_HANDSHAKE_FRAME_BYTES);
    near_max.set_send_seq_for_test(u64::MAX - 1);
    let mut close_out = Vec::new();
    assert_eq!(
        near_max.send_frame(&mut close_out, 0x15, b"overflow").await.unwrap_err(),
        TransportError::SeqOverflow
    );
    assert!(near_max.is_closed());
    assert!(!close_out.is_empty());
}

#[tokio::test]
async fn exchange_binary_16mib_record_roundtrip_and_vault_locked_filter() {
    assert_eq!(MAX_MAN_ENVELOPE_BYTES, 65_553);

    // 0x10 / 0x11 / 0x12 / 0x14 / 0x15 编解码。
    let man = encode_space_manifest_frame(b"TKMAN1\0body").unwrap();
    assert_eq!(decode_space_manifest_frame(&man).unwrap(), b"TKMAN1\0body");

    let dev = encode_device_manifest_frame(true, b"TKDEV1\0body").unwrap();
    let parsed_dev = decode_device_manifest_frame(&dev).unwrap();
    assert!(parsed_dev.vault_locked);
    assert_eq!(parsed_dev.envelope_bytes, b"TKDEV1\0body");
    let mut bad_dev = dev.clone();
    bad_dev[0] = 2;
    assert!(decode_device_manifest_frame(&bad_dev).is_err());

    let too_many_paths: Vec<String> = (0..=MAX_RECORD_BATCH_SIZE)
        .map(|i| format!("records/bookmark/aa/{i}.enc"))
        .collect();
    assert!(encode_record_batch_req(&RecordBatchReq { paths: too_many_paths }).is_err());
    let req_bytes = encode_record_batch_req(&RecordBatchReq {
        paths: vec!["records/bookmark/aa/test.enc".into()],
    })
    .unwrap();
    assert_eq!(decode_record_batch_req(&req_bytes).unwrap().paths.len(), 1);

    let miss = encode_record_missing("records/bookmark/aa/missing.enc").unwrap();
    assert_eq!(decode_record_missing(&miss).unwrap(), "records/bookmark/aa/missing.enc");

    let done = SyncDone {
        pushed_count: 2,
        pulled_count: 3,
        failed_count: 0,
        vault_locked_skipped_credentials: true,
    };
    let done_bytes = encode_sync_done(&done).unwrap();
    assert_eq!(decode_sync_done(&done_bytes).unwrap(), done);

    // vault_locked 过滤 credential:*。
    let dev_id = Uuid::new_v4();
    let refs = vec![
        DeviceRecordRef {
            id: format!("bookmark:{}", Uuid::new_v4()),
            kind: RecordKind::Bookmark,
            revision: Revision { counter: 1, device_id: dev_id },
            content_hash: [1; 32],
            deleted: false,
            updated_at_unix_ms: 1,
            key_epoch: 1,
            object_rel_path: "records/bookmark/00/x/1.enc".into(),
        },
        DeviceRecordRef {
            id: format!("credential:{}", Uuid::new_v4()),
            kind: RecordKind::Credential,
            revision: Revision { counter: 2, device_id: dev_id },
            content_hash: [2; 32],
            deleted: false,
            updated_at_unix_ms: 2,
            key_epoch: 1,
            object_rel_path: "records/credential/00/y/2.enc".into(),
        },
    ];
    assert_eq!(filter_credential_refs_for_locked_vault(&refs, true).len(), 1);
    assert_eq!(filter_credential_refs_for_locked_vault(&refs, false).len(), 2);

    // 近 16 MiB 完整 TKREC1 记录对象经二进制前缀长度 0x13 往返真实 TCP 加密通道！
    let big_env = vec![0x42u8; MAX_RECORD_ENVELOPE_BYTES];
    let rel_path = "records/bookmark/ab/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef/00000000000000000001-0123456789abcdef0123456789abcdef-0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef.enc";
    let encoded_resp = encode_record_object_resp(rel_path, &big_env).expect("16MiB binary fits!");
    assert!(encoded_resp.len() + 1 + 16 <= MAX_DATA_FRAME_BYTES);
    assert!(encode_record_object_resp(rel_path, &vec![0u8; MAX_RECORD_ENVELOPE_BYTES + 1]).is_err());

    let c2s = [0x33u8; KEY_LEN];
    let s2c = [0x44u8; KEY_LEN];
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let srv = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let _ = stream.set_nodelay(true);
        let mut cipher = FramedCipher::new(c2s, s2c, false, MAX_DATA_FRAME_BYTES);
        let (mt, payload) = cipher.recv_frame(&mut stream).await.expect("recv 16MiB frame ok");
        assert_eq!(mt, MSG_RECORD_OBJECT_RESP);
        let decoded = decode_record_object_resp(&payload).expect("decode 16MiB ok");
        assert_eq!(decoded.rel_path, rel_path);
        assert_eq!(decoded.envelope_bytes.len(), MAX_RECORD_ENVELOPE_BYTES);
        cipher.send_close(&mut stream, CloseReason::Normal).await.unwrap();
    });

    let mut cli = TcpStream::connect(addr).await.unwrap();
    let _ = cli.set_nodelay(true);
    let mut cli_cipher = FramedCipher::new(c2s, s2c, true, MAX_DATA_FRAME_BYTES);
    cli_cipher
        .send_frame(&mut cli, MSG_RECORD_OBJECT_RESP, &encoded_resp)
        .await
        .expect("send 16MiB frame ok");
    let (mt, _) = cli_cipher.recv_frame(&mut cli).await.unwrap();
    assert_eq!(mt, MSG_CLOSE);
    srv.await.unwrap();

    // 验证 raw TCP 字节流可读（无残留悬挂）。
    let mut rest = Vec::new();
    let _ = tokio::time::timeout(Duration::from_millis(50), cli.read_to_end(&mut rest)).await;
    assert!(rest.is_empty());
    let _ = cli.shutdown().await;
}

#[tokio::test]
async fn pairing_i1_cancel_drops_active_conn_guard_and_allows_retry() {
    let space_id = Uuid::new_v4();
    let (id_a, _) = make_identity(space_id, 1, "Alice");
    let (id_b, _) = make_identity(space_id, 1, "Bob");
    let mut session_a = PairingInitiatorSession::start(unix_now_ms()).unwrap();
    let pin = session_a.pin_secret().to_string();

    // 构造合法 P1 后让对端挂起不发 P3，在 await 中途取消/drop future。
    let (mut client_stall, mut server_stall) = tokio::io::duplex(64 * 1024);
    let mut p1 = [0u8; PAIR_P1_LEN];
    p1[0..8].copy_from_slice(b"TKLH1\0\0\0");
    p1[8..10].copy_from_slice(&1u16.to_be_bytes());
    p1[10] = 0x02;
    p1[12..44].copy_from_slice(&[0x55; 32]);
    write_raw_frame(&mut client_stall, &p1, MAX_HANDSHAKE_FRAME_BYTES)
        .await
        .unwrap();
    let (_mode, got_p1) = read_initial_hello_frame(&mut server_stall).await.unwrap();

    let cancelled = tokio::time::timeout(
        Duration::from_millis(80),
        initiator_accept_p1_to_p5(
            &mut server_stall,
            &got_p1,
            IpAddr::V4(Ipv4Addr::new(192, 168, 1, 11)),
            &mut session_a,
            &id_a,
            None,
        ),
    )
    .await;
    assert!(cancelled.is_err(), "future should have been cancelled by timeout");
    drop(client_stall);
    drop(server_stall);

    // 取消后 active_conn 必须被 RAII Drop 释放，会话立刻恢复可用。
    assert!(session_a.ensure_usable(unix_now_ms()).is_ok());

    // 用新 IP 完成一次正常配对以验证会话完全健康。
    let (mut cs, mut ss) = tokio::io::duplex(64 * 1024);
    let (rb, ra) = tokio::join!(
        responder_run_p1_to_p5(&mut cs, &pin, &id_b, None),
        async {
            let (_m, p1_ok) = read_initial_hello_frame(&mut ss).await.unwrap();
            initiator_accept_p1_to_p5(
                &mut ss,
                &p1_ok,
                IpAddr::V4(Ipv4Addr::new(192, 168, 1, 12)),
                &mut session_a,
                &id_a,
                None,
            )
            .await
        }
    );
    let pa = ra.expect("initiator succeeds after cancel");
    let pb = rb.expect("responder succeeds after cancel");
    assert_eq!(pa.sas, pb.sas);
}

#[test]
fn inbound_limiter_caps_promotion_failure_and_raii_drop() {
    let limiter = InboundLimiter::new();
    let ip = |last: u8| IpAddr::V4(Ipv4Addr::new(192, 168, 10, last));

    // 单 IP 上限 2。
    let g1_a = limiter.try_acquire_pre_auth(ip(1)).expect("ip1 #1");
    let mut g1_b = limiter.try_acquire_pre_auth(ip(1)).expect("ip1 #2");
    assert!(limiter.try_acquire_pre_auth(ip(1)).is_none(), "per-IP cap 2");

    // 预认证上限 3。
    let mut g2_a = limiter.try_acquire_pre_auth(ip(2)).expect("ip2 #1");
    assert!(limiter.try_acquire_pre_auth(ip(3)).is_none(), "pre-auth cap 3");

    // 提升 Pair（上限 1），第二次提升 Pair 失败。
    assert!(limiter.try_promote(&mut g1_b, InboundSlotKind::Pair));
    assert!(!limiter.try_promote(&mut g2_a, InboundSlotKind::Pair), "pair cap 1");

    // 提升 Sync（上限 4）。
    let mut sync_guards = Vec::new();
    assert!(limiter.try_promote(&mut g2_a, InboundSlotKind::Sync));
    sync_guards.push(g2_a);
    for i in 3..=5u8 {
        let mut g = limiter.try_acquire_pre_auth(ip(i)).expect("sync slot");
        assert!(limiter.try_promote(&mut g, InboundSlotKind::Sync));
        sync_guards.push(g);
    }
    // 此时全局 = 1 (pre-auth g1_a) + 1 (pair g1_b) + 4 (sync) = 6，再拿 2 个 pre-auth 达到全局上限 8。
    let mut g6 = limiter.try_acquire_pre_auth(ip(6)).expect("pre-auth #2");
    let g7 = limiter.try_acquire_pre_auth(ip(7)).expect("pre-auth #3");
    assert!(limiter.try_acquire_pre_auth(ip(8)).is_none(), "global cap 8");
    // 第 5 个 sync 提升失败。
    assert!(!limiter.try_promote(&mut g6, InboundSlotKind::Sync), "sync cap 4");

    // RAII Drop 释放 pair 与 pre-auth 后可再次获取并提升。
    drop(g1_b);
    drop(g7);
    let mut g8 = limiter.try_acquire_pre_auth(ip(8)).expect("slot freed by drop");
    assert!(limiter.try_promote(&mut g8, InboundSlotKind::Pair));

    drop(g1_a);
    drop(g6);
    drop(g8);
    drop(sync_guards);
}
