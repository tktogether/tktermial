use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use tk_core::credential_target::{CredentialTarget, HostBinding};
use tk_core::import_export::{
    build_export_document, compute_preview_token, parse_and_validate_import, ExportBookmark,
    ExportDocumentV1, ExportGroup, ExportTunnel, PreviewCredentialSnapshot, PreviewVaultSnapshot,
    IMPORT_EXPORT_SCHEMA_VERSION, MAX_IMPORT_FILE_BYTES, PAYLOAD_PARSE_FAILED,
};
use tk_core::model::{Bookmark, Group, TunnelKind, TunnelRule};
use tk_core::store::{BookmarkStore, GroupStore, StoreError};
use uuid::Uuid;

fn temp_dir(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system clock before epoch")
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "tktermial-ie-test-{label}-{}-{nanos}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn tmp_entries(dir: &Path) -> Vec<String> {
    std::fs::read_dir(dir)
        .expect("read temp dir")
        .map(|entry| {
            entry
                .expect("dir entry")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .filter(|name| name.ends_with(".tmp"))
        .collect()
}

fn sample_group(id: Uuid, name: &str, parent_id: Option<Uuid>) -> ExportGroup {
    ExportGroup {
        id,
        name: String::from(name),
        parent_id,
    }
}

fn sample_bookmark(id: Uuid, group_id: Option<Uuid>, host: &str, port: u16, user: &str) -> ExportBookmark {
    ExportBookmark {
        id,
        name: String::from("prod-web-01"),
        group_id,
        host: String::from(host),
        port,
        username: String::from(user),
        credential_name: None,
        color: Some(String::from("#4f8cff")),
        favorite: false,
    }
}

fn sample_local_tunnel(id: Uuid, bookmark_id: Uuid) -> ExportTunnel {
    ExportTunnel {
        id,
        bookmark_id,
        kind: TunnelKind::Local,
        bind_host: String::from("127.0.0.1"),
        bind_port: 8080,
        target_host: String::from("127.0.0.1"),
        target_port: 80,
        enabled: true,
    }
}

fn sample_doc() -> ExportDocumentV1 {
    let gid = Uuid::new_v4();
    let bid = Uuid::new_v4();
    let tid = Uuid::new_v4();
    ExportDocumentV1 {
        schema_version: IMPORT_EXPORT_SCHEMA_VERSION,
        exported_at: String::from("2026-12-21T15:30:00Z"),
        groups: vec![sample_group(gid, "prod", None)],
        bookmarks: vec![sample_bookmark(bid, Some(gid), "10.0.0.8", 22, "ops")],
        tunnels: vec![sample_local_tunnel(tid, bid)],
    }
}

fn to_bytes(doc: &ExportDocumentV1) -> Vec<u8> {
    serde_json::to_vec(doc).expect("serialize doc")
}

fn model_group(id: Uuid, name: &str, parent_id: Option<Uuid>) -> Group {
    Group {
        id,
        name: String::from(name),
        parent_id,
    }
}

fn model_bookmark(
    id: Uuid,
    group_id: Option<Uuid>,
    name: &str,
    host: &str,
    credential_id: Option<Uuid>,
) -> Bookmark {
    Bookmark {
        id,
        name: String::from(name),
        group_id,
        host: String::from(host),
        port: 22,
        username: String::from("ops"),
        credential_id,
        color: None,
        favorite: false,
        last_connected_at: None,
        tunnels: Vec::new(),
    }
}

fn all_forbidden_chars() -> Vec<char> {
    vec![
        // C0 / C1
        '\u{0000}', '\u{0007}', '\u{000A}', '\u{000D}', '\u{001F}', '\u{007F}', '\u{0085}',
        '\u{009F}', // Bidi
        '\u{061C}', '\u{200E}', '\u{200F}', '\u{202A}', '\u{202E}', '\u{2066}', '\u{2069}',
        // Zero-width / invisible / filler / tag
        '\u{00AD}', '\u{034F}', '\u{200B}', '\u{200C}', '\u{200D}', '\u{2060}', '\u{2061}',
        '\u{2062}', '\u{2063}', '\u{2064}', '\u{3164}', '\u{FEFF}', '\u{E0000}', '\u{E0041}',
        '\u{E007F}',
    ]
}

// IE-C1: Export DTO contains schema_version: 1, exported_at, groups, bookmarks, tunnels;
// NO credential_id, NO last_connected_at, NO secrets.
#[test]
fn ie_c1_export_dto_has_required_fields_and_no_secrets() {
    let gid = Uuid::new_v4();
    let shared_cred_id = Uuid::new_v4();
    let host_owned_cred_id = Uuid::new_v4();
    let b1_id = Uuid::new_v4();
    let b2_id = Uuid::new_v4();
    let t_id = Uuid::new_v4();

    let groups = vec![model_group(gid, "prod", None)];
    let mut b1 = model_bookmark(b1_id, Some(gid), "web-01", "10.0.0.1", Some(shared_cred_id));
    b1.last_connected_at = Some(1_790_000_000);
    b1.favorite = true;
    b1.color = Some(String::from("#4f8cff"));
    b1.tunnels = vec![TunnelRule {
        id: t_id,
        kind: TunnelKind::Local,
        bind_host: String::from("127.0.0.1"),
        bind_port: 8080,
        target_host: String::from("127.0.0.1"),
        target_port: 80,
        enabled: true,
    }];
    let mut b2 = model_bookmark(
        b2_id,
        None,
        "db-01",
        "10.0.0.2",
        Some(host_owned_cred_id),
    );
    b2.last_connected_at = Some(1_790_000_123);

    // Caller supplies only shared credentials.
    let mut shared_names = HashMap::new();
    shared_names.insert(shared_cred_id, String::from("ops-shared-key"));

    let exported = build_export_document(
        String::from("2026-12-21T15:30:00Z"),
        &groups,
        &[b1, b2],
        &shared_names,
    );

    let json = serde_json::to_value(&exported).expect("serialize export dto");
    let obj = json.as_object().expect("top-level object");
    assert_eq!(obj.len(), 5, "only 5 top-level fields");
    assert_eq!(obj["schema_version"], 1);
    assert_eq!(obj["exported_at"], "2026-12-21T15:30:00Z");
    assert_eq!(obj["groups"].as_array().unwrap().len(), 1);
    assert_eq!(obj["bookmarks"].as_array().unwrap().len(), 2);
    assert_eq!(obj["tunnels"].as_array().unwrap().len(), 1);

    let bm0 = obj["bookmarks"][0].as_object().unwrap();
    assert_eq!(bm0["credential_name"], "ops-shared-key");
    assert!(bm0.get("credential_id").is_none());
    assert!(bm0.get("last_connected_at").is_none());
    assert!(bm0.get("tunnels").is_none());

    let bm1 = obj["bookmarks"][1].as_object().unwrap();
    assert!(bm1["credential_name"].is_null());
    assert!(bm1.get("credential_id").is_none());
    assert!(bm1.get("last_connected_at").is_none());

    let raw = serde_json::to_string(&exported).expect("stringify export dto");
    assert!(!raw.contains(&shared_cred_id.to_string()));
    assert!(!raw.contains(&host_owned_cred_id.to_string()));
    assert!(!raw.contains("credential_id"));
    assert!(!raw.contains("last_connected_at"));
    assert!(!raw.contains("password"));
    assert!(!raw.contains("private_key"));
    assert!(!raw.contains("passphrase"));
    assert!(!raw.contains("token"));
    assert!(!raw.contains("sync_key"));
    assert!(!raw.contains("recovery_code"));

    // Exported bytes must also pass import validation.
    let parsed = parse_and_validate_import(raw.as_bytes()).expect("roundtrip validates");
    assert_eq!(parsed, exported);
}

// IE-C2: Unknown fields rejected with unknown_field and error leaks NO raw field or value.
#[test]
fn ie_c2_unknown_fields_rejected_without_leaking_text() {
    let secret_fields = [
        "credential_id",
        "password",
        "private_key",
        "token",
        "sync_key",
        "recovery_code",
    ];
    let sentinel = "CANARY_SECRET_VALUE_999";

    for field in secret_fields {
        // Top-level unknown field
        let top = serde_json::json!({
            "schema_version": 1,
            "exported_at": "2026-12-21T15:30:00Z",
            "groups": [],
            "bookmarks": [],
            "tunnels": [],
            field: sentinel,
        });
        let err = parse_and_validate_import(&serde_json::to_vec(&top).unwrap())
            .expect_err("top-level unknown field must fail");
        assert_eq!(err.code, "unknown_field", "field {field}");
        let msg = format!("{err:?} {err}");
        assert!(!msg.contains(field), "error leaked field {field}: {msg}");
        assert!(!msg.contains(sentinel), "error leaked value: {msg}");

        // Group unknown field
        let grp = serde_json::json!({
            "schema_version": 1,
            "exported_at": "2026-12-21T15:30:00Z",
            "groups": [{ "id": Uuid::new_v4(), "name": "g", "parent_id": null, field: sentinel }],
            "bookmarks": [],
            "tunnels": [],
        });
        let err = parse_and_validate_import(&serde_json::to_vec(&grp).unwrap())
            .expect_err("group unknown field must fail");
        assert_eq!(err.code, "unknown_field", "group field {field}");
        let msg = format!("{err:?} {err}");
        assert!(!msg.contains(field), "error leaked field {field}: {msg}");
        assert!(!msg.contains(sentinel), "error leaked value: {msg}");

        // Bookmark unknown field
        let bm = serde_json::json!({
            "schema_version": 1,
            "exported_at": "2026-12-21T15:30:00Z",
            "groups": [],
            "bookmarks": [{
                "id": Uuid::new_v4(),
                "name": "b",
                "group_id": null,
                "host": "10.0.0.8",
                "port": 22,
                "username": "ops",
                field: sentinel
            }],
            "tunnels": [],
        });
        let err = parse_and_validate_import(&serde_json::to_vec(&bm).unwrap())
            .expect_err("bookmark unknown field must fail");
        assert_eq!(err.code, "unknown_field", "bookmark field {field}");
        let msg = format!("{err:?} {err}");
        assert!(!msg.contains(field), "error leaked field {field}: {msg}");
        assert!(!msg.contains(sentinel), "error leaked value: {msg}");

        // Tunnel unknown field
        let bid = Uuid::new_v4();
        let tun = serde_json::json!({
            "schema_version": 1,
            "exported_at": "2026-12-21T15:30:00Z",
            "groups": [],
            "bookmarks": [{
                "id": bid,
                "name": "b",
                "group_id": null,
                "host": "10.0.0.8",
                "port": 22,
                "username": "ops"
            }],
            "tunnels": [{
                "id": Uuid::new_v4(),
                "bookmark_id": bid,
                "kind": "local",
                "bind_host": "127.0.0.1",
                "bind_port": 8080,
                "target_host": "127.0.0.1",
                "target_port": 80,
                "enabled": true,
                field: sentinel
            }],
        });
        let err = parse_and_validate_import(&serde_json::to_vec(&tun).unwrap())
            .expect_err("tunnel unknown field must fail");
        assert_eq!(err.code, "unknown_field", "tunnel field {field}");
        let msg = format!("{err:?} {err}");
        assert!(!msg.contains(field), "error leaked field {field}: {msg}");
        assert!(!msg.contains(sentinel), "error leaked value: {msg}");
    }
}

// IE-C3: Version boundary: missing, 0, 2 rejected with unsupported_version.
#[test]
fn ie_c3_version_boundary() {
    let missing = serde_json::json!({
        "exported_at": "2026-12-21T15:30:00Z",
        "groups": [],
        "bookmarks": [],
        "tunnels": [],
    });
    let err = parse_and_validate_import(&serde_json::to_vec(&missing).unwrap()).unwrap_err();
    assert_eq!(err.code, "unsupported_version");

    for bad in [0u32, 2, 99] {
        let doc = serde_json::json!({
            "schema_version": bad,
            "exported_at": "2026-12-21T15:30:00Z",
            "groups": [],
            "bookmarks": [],
            "tunnels": [],
        });
        let err = parse_and_validate_import(&serde_json::to_vec(&doc).unwrap()).unwrap_err();
        assert_eq!(err.code, "unsupported_version", "version {bad}");
    }
}

// IE-C4: Byte limit 10 MiB allowed, 10 MiB + 1 rejected;
// invalid UTF-8 / bad JSON / trailing bytes rejected with PAYLOAD_PARSE_FAILED.
#[test]
fn ie_c4_size_limit_and_parse_errors() {
    let mut exact = serde_json::to_vec(&serde_json::json!({
        "schema_version": 1,
        "exported_at": "2026-12-21T15:30:00Z",
        "groups": [],
        "bookmarks": [],
        "tunnels": [],
    }))
    .unwrap();
    assert!(exact.len() < MAX_IMPORT_FILE_BYTES);
    exact.resize(MAX_IMPORT_FILE_BYTES, b' ');
    assert_eq!(exact.len(), MAX_IMPORT_FILE_BYTES);
    parse_and_validate_import(&exact).expect("exactly 10 MiB must be allowed");

    let mut over = exact;
    over.push(b' ');
    assert_eq!(over.len(), MAX_IMPORT_FILE_BYTES + 1);
    let err = parse_and_validate_import(&over).unwrap_err();
    assert_eq!(err.code, "file_too_large");

    // Invalid UTF-8
    let err = parse_and_validate_import(&[0xff, 0xfe, 0xfd]).unwrap_err();
    assert_eq!(err.code, "invalid_utf8");
    assert_eq!(err.detail, Some(PAYLOAD_PARSE_FAILED));

    // Malformed JSON
    let bad_json = b"{\"schema_version\": 1, CANARY_BAD_TOKEN";
    let err = parse_and_validate_import(bad_json).unwrap_err();
    assert_eq!(err.code, "invalid_json");
    assert_eq!(err.detail, Some(PAYLOAD_PARSE_FAILED));
    assert!(!format!("{err:?} {err}").contains("CANARY_BAD_TOKEN"));

    // Trailing non-whitespace bytes
    let mut trailing = serde_json::to_vec(&sample_doc()).unwrap();
    trailing.extend_from_slice(b" TRAILING_CANARY");
    let err = parse_and_validate_import(&trailing).unwrap_err();
    assert_eq!(err.code, "invalid_json");
    assert_eq!(err.detail, Some(PAYLOAD_PARSE_FAILED));
    assert!(!format!("{err:?} {err}").contains("TRAILING_CANARY"));
}

// IE-C5: exported_at empty / > 64 / non-RFC-3339 / forbidden chars rejected.
#[test]
fn ie_c5_exported_at_validation() {
    let mut doc = sample_doc();

    // Valid forms
    for good in [
        "2026-12-21T15:30:00Z",
        "2026-12-21T15:30:00.123Z",
        "2026-12-21T23:30:00+08:00",
        "2024-02-29T00:00:00Z",
    ] {
        doc.exported_at = String::from(good);
        parse_and_validate_import(&to_bytes(&doc)).unwrap_or_else(|e| panic!("{good}: {e}"));
    }

    // Empty / > 64 / non-RFC-3339
    for bad in [
        "",
        "   ",
        "2026-12-21 15:30:00Z",
        "2026-12-21",
        "2026-12-21T15:30:00",
        "2026-13-01T00:00:00Z",
        "2025-02-29T00:00:00Z",
        "2026-12-21T24:00:00Z",
        "2026-12-21T15:30:00.Z",
        "2026-12-21T15:30:00+25:00",
    ] {
        doc.exported_at = String::from(bad);
        let err = parse_and_validate_import(&to_bytes(&doc))
            .expect_err(&format!("expected invalid_field for {bad:?}"));
        assert_eq!(err.code, "invalid_field", "bad exported_at {bad:?}");
    }

    // > 64 chars (valid RFC 3339 shape with very long fractional seconds)
    doc.exported_at = format!("2026-12-21T15:30:00.{}Z", "1".repeat(44));
    assert_eq!(doc.exported_at.len(), 65);
    let err = parse_and_validate_import(&to_bytes(&doc)).unwrap_err();
    assert_eq!(err.code, "invalid_field");

    // 64 chars exact allowed
    doc.exported_at = format!("2026-12-21T15:30:00.{}Z", "1".repeat(43));
    assert_eq!(doc.exported_at.len(), 64);
    parse_and_validate_import(&to_bytes(&doc)).expect("64-char RFC 3339 allowed");

    // Forbidden char
    doc.exported_at = String::from("2026-12-21T15:30:00Z\u{200B}");
    let err = parse_and_validate_import(&to_bytes(&doc)).unwrap_err();
    assert_eq!(err.code, "forbidden_char");
}

// IE-C6: Count limits: groups 500/501, bookmarks 2000/2001, total tunnels 10000/10001, per-bookmark 32/33.
#[test]
fn ie_c6_count_limits() {
    // Groups 500 / 501
    let mut doc = ExportDocumentV1 {
        schema_version: 1,
        exported_at: String::from("2026-12-21T15:30:00Z"),
        groups: (0..500)
            .map(|i| sample_group(Uuid::new_v4(), &format!("g{i}"), None))
            .collect(),
        bookmarks: Vec::new(),
        tunnels: Vec::new(),
    };
    parse_and_validate_import(&to_bytes(&doc)).expect("500 groups ok");
    doc.groups.push(sample_group(Uuid::new_v4(), "g500", None));
    assert_eq!(
        parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code,
        "too_many_groups"
    );

    // Bookmarks 2000 / 2001
    let mut doc = ExportDocumentV1 {
        schema_version: 1,
        exported_at: String::from("2026-12-21T15:30:00Z"),
        groups: Vec::new(),
        bookmarks: (0..2000)
            .map(|i| sample_bookmark(Uuid::new_v4(), None, &format!("h{i}.example"), 22, "ops"))
            .collect(),
        tunnels: Vec::new(),
    };
    parse_and_validate_import(&to_bytes(&doc)).expect("2000 bookmarks ok");
    doc.bookmarks
        .push(sample_bookmark(Uuid::new_v4(), None, "h2000.example", 22, "ops"));
    assert_eq!(
        parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code,
        "too_many_bookmarks"
    );

    // Per-bookmark tunnels 32 / 33
    let bid = Uuid::new_v4();
    let mut doc = ExportDocumentV1 {
        schema_version: 1,
        exported_at: String::from("2026-12-21T15:30:00Z"),
        groups: Vec::new(),
        bookmarks: vec![sample_bookmark(bid, None, "10.0.0.1", 22, "ops")],
        tunnels: (0..32)
            .map(|_| sample_local_tunnel(Uuid::new_v4(), bid))
            .collect(),
    };
    parse_and_validate_import(&to_bytes(&doc)).expect("32 tunnels per bookmark ok");
    doc.tunnels.push(sample_local_tunnel(Uuid::new_v4(), bid));
    assert_eq!(
        parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code,
        "too_many_tunnels"
    );

    // Total tunnels 10000 / 10001 across 400 bookmarks (25 each = 10000)
    let bookmarks: Vec<ExportBookmark> = (0..400)
        .map(|i| sample_bookmark(Uuid::new_v4(), None, &format!("t{i}.example"), 22, "ops"))
        .collect();
    let mut tunnels = Vec::with_capacity(10_001);
    for b in &bookmarks {
        for _ in 0..25 {
            tunnels.push(sample_local_tunnel(Uuid::new_v4(), b.id));
        }
    }
    let mut doc = ExportDocumentV1 {
        schema_version: 1,
        exported_at: String::from("2026-12-21T15:30:00Z"),
        groups: Vec::new(),
        bookmarks,
        tunnels,
    };
    assert_eq!(doc.tunnels.len(), 10_000);
    parse_and_validate_import(&to_bytes(&doc)).expect("10000 total tunnels ok");
    let extra_bid = doc.bookmarks[0].id;
    doc.tunnels
        .push(sample_local_tunnel(Uuid::new_v4(), extra_bid));
    assert_eq!(
        parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code,
        "too_many_tunnels"
    );
}

// IE-C7: Field length boundaries: name 100/101, host/username 255/256 (chars & UTF-16, no silent trim),
// credential_name 100/101, color allowlist (#RGB / #RRGGBB / #RRGGBBAA).
#[test]
fn ie_c7_field_length_boundaries_and_color_allowlist() {
    let mut doc = sample_doc();

    // Group name 100 / 101 (chars and UTF-16)
    doc.groups[0].name = "a".repeat(100);
    parse_and_validate_import(&to_bytes(&doc)).expect("group name 100 ok");
    doc.groups[0].name = "a".repeat(101);
    assert_eq!(parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code, "invalid_field");
    doc.groups[0].name = "😀".repeat(50); // 100 UTF-16
    parse_and_validate_import(&to_bytes(&doc)).expect("group name 100 utf16 ok");
    doc.groups[0].name = "😀".repeat(51); // 102 UTF-16
    assert_eq!(parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code, "invalid_field");
    doc.groups[0].name = String::from("prod");

    // Bookmark name 100 / 101 (chars and UTF-16)
    doc.bookmarks[0].name = "b".repeat(100);
    parse_and_validate_import(&to_bytes(&doc)).expect("bookmark name 100 ok");
    doc.bookmarks[0].name = "b".repeat(101);
    assert_eq!(parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code, "invalid_field");
    doc.bookmarks[0].name = "😀".repeat(50);
    parse_and_validate_import(&to_bytes(&doc)).expect("bookmark name 100 utf16 ok");
    doc.bookmarks[0].name = "😀".repeat(51);
    assert_eq!(parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code, "invalid_field");
    doc.bookmarks[0].name = String::from("prod-web-01");

    // Host 255 / 256 (chars, UTF-16, no silent trim)
    doc.bookmarks[0].host = "h".repeat(255);
    parse_and_validate_import(&to_bytes(&doc)).expect("host 255 ok");
    doc.bookmarks[0].host = "h".repeat(256);
    assert_eq!(parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code, "invalid_field");
    doc.bookmarks[0].host = format!(" {} ", "h".repeat(254)); // 256 raw chars: must NOT be trimmed
    assert_eq!(parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code, "invalid_field");
    doc.bookmarks[0].host = "😀".repeat(127); // 254 UTF-16
    parse_and_validate_import(&to_bytes(&doc)).expect("host 254 utf16 ok");
    doc.bookmarks[0].host = "😀".repeat(128); // 256 UTF-16
    assert_eq!(parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code, "invalid_field");
    doc.bookmarks[0].host = String::from("10.0.0.8");

    // Username 255 / 256 (chars, UTF-16, no silent trim)
    doc.bookmarks[0].username = "u".repeat(255);
    parse_and_validate_import(&to_bytes(&doc)).expect("username 255 ok");
    doc.bookmarks[0].username = "u".repeat(256);
    assert_eq!(parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code, "invalid_field");
    doc.bookmarks[0].username = format!(" {} ", "u".repeat(254)); // 256 raw chars
    assert_eq!(parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code, "invalid_field");
    doc.bookmarks[0].username = "😀".repeat(127);
    parse_and_validate_import(&to_bytes(&doc)).expect("username 254 utf16 ok");
    doc.bookmarks[0].username = "😀".repeat(128);
    assert_eq!(parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code, "invalid_field");
    doc.bookmarks[0].username = String::from("ops");

    // Preserves leading/trailing spaces without silent trim
    doc.bookmarks[0].host = String::from(" 10.0.0.8 ");
    doc.bookmarks[0].username = String::from(" ops ");
    let parsed = parse_and_validate_import(&to_bytes(&doc)).expect("padded values preserved");
    assert_eq!(parsed.bookmarks[0].host, " 10.0.0.8 ");
    assert_eq!(parsed.bookmarks[0].username, " ops ");
    doc.bookmarks[0].host = String::from("10.0.0.8");
    doc.bookmarks[0].username = String::from("ops");

    // credential_name 100 / 101
    doc.bookmarks[0].credential_name = Some("c".repeat(100));
    parse_and_validate_import(&to_bytes(&doc)).expect("credential_name 100 ok");
    doc.bookmarks[0].credential_name = Some("c".repeat(101));
    assert_eq!(parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code, "invalid_field");
    doc.bookmarks[0].credential_name = Some(String::from("   "));
    assert_eq!(parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code, "invalid_field");
    doc.bookmarks[0].credential_name = None;

    // Color allowlist
    for good in ["#fff", "#ABC", "#4f8cff", "#4F8CFF", "#4f8cffaa"] {
        doc.bookmarks[0].color = Some(String::from(good));
        parse_and_validate_import(&to_bytes(&doc))
            .unwrap_or_else(|e| panic!("color {good} failed: {e}"));
    }
    for bad in ["", "red", "#12", "#1234", "#12345", "#1234567", "#123456789", "#gggggg", "4f8cff"] {
        doc.bookmarks[0].color = Some(String::from(bad));
        let err = parse_and_validate_import(&to_bytes(&doc))
            .expect_err(&format!("color {bad:?} must fail"));
        assert_eq!(err.code, "invalid_field", "bad color {bad:?}");
    }
    doc.bookmarks[0].color = Some(format!("#{}", "a".repeat(32)));
    assert_eq!(parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code, "invalid_field");
}

// IE-C8: Forbidden chars on ALL string fields (C0/C1, Bidi, zero-width, invisible/filler).
#[test]
fn ie_c8_forbidden_chars_rejected_on_all_string_fields() {
    for ch in all_forbidden_chars() {
        let injected = format!("a{ch}b");

        let mut doc = sample_doc();
        doc.exported_at = format!("2026-12-21T15:30:00Z{ch}");
        assert_eq!(parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code, "forbidden_char");

        let mut doc = sample_doc();
        doc.groups[0].name = injected.clone();
        assert_eq!(parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code, "forbidden_char");

        let mut doc = sample_doc();
        doc.bookmarks[0].name = injected.clone();
        assert_eq!(parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code, "forbidden_char");

        let mut doc = sample_doc();
        doc.bookmarks[0].host = injected.clone();
        assert_eq!(parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code, "forbidden_char");

        let mut doc = sample_doc();
        doc.bookmarks[0].username = injected.clone();
        assert_eq!(parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code, "forbidden_char");

        let mut doc = sample_doc();
        doc.bookmarks[0].credential_name = Some(injected.clone());
        assert_eq!(parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code, "forbidden_char");

        let mut doc = sample_doc();
        doc.bookmarks[0].color = Some(format!("#4f8{ch}ff"));
        assert_eq!(parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code, "forbidden_char");

        let mut doc = sample_doc();
        doc.tunnels[0].bind_host = format!("127.0.0.1{ch}");
        assert_eq!(parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code, "forbidden_char");

        let mut doc = sample_doc();
        doc.tunnels[0].target_host = format!("127.0.0.1{ch}");
        assert_eq!(parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code, "forbidden_char");
    }
}

// IE-C9: Bookmark port 0 rejected, 1 and 65535 allowed.
#[test]
fn ie_c9_bookmark_port_boundaries() {
    let mut doc = sample_doc();
    doc.bookmarks[0].port = 0;
    assert_eq!(parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code, "invalid_port");

    doc.bookmarks[0].port = 1;
    parse_and_validate_import(&to_bytes(&doc)).expect("port 1 ok");

    doc.bookmarks[0].port = 65535;
    parse_and_validate_import(&to_bytes(&doc)).expect("port 65535 ok");
}

// IE-C10: Group duplicate ID, dangling parent_id, self-reference, 2-node and 3-node cycle rejected.
#[test]
fn ie_c10_group_id_parent_and_cycle_validation() {
    // Duplicate ID
    let dup = Uuid::new_v4();
    let doc = ExportDocumentV1 {
        schema_version: 1,
        exported_at: String::from("2026-12-21T15:30:00Z"),
        groups: vec![sample_group(dup, "a", None), sample_group(dup, "b", None)],
        bookmarks: Vec::new(),
        tunnels: Vec::new(),
    };
    assert_eq!(parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code, "duplicate_group_id");

    // Dangling parent_id
    let doc = ExportDocumentV1 {
        schema_version: 1,
        exported_at: String::from("2026-12-21T15:30:00Z"),
        groups: vec![sample_group(Uuid::new_v4(), "a", Some(Uuid::new_v4()))],
        bookmarks: Vec::new(),
        tunnels: Vec::new(),
    };
    assert_eq!(
        parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code,
        "dangling_group_parent"
    );

    // Self-reference
    let g1 = Uuid::new_v4();
    let doc = ExportDocumentV1 {
        schema_version: 1,
        exported_at: String::from("2026-12-21T15:30:00Z"),
        groups: vec![sample_group(g1, "a", Some(g1))],
        bookmarks: Vec::new(),
        tunnels: Vec::new(),
    };
    assert_eq!(parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code, "group_cycle");

    // 2-node cycle
    let (a, b) = (Uuid::new_v4(), Uuid::new_v4());
    let doc = ExportDocumentV1 {
        schema_version: 1,
        exported_at: String::from("2026-12-21T15:30:00Z"),
        groups: vec![sample_group(a, "a", Some(b)), sample_group(b, "b", Some(a))],
        bookmarks: Vec::new(),
        tunnels: Vec::new(),
    };
    assert_eq!(parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code, "group_cycle");

    // 3-node cycle
    let (a, b, c) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    let doc = ExportDocumentV1 {
        schema_version: 1,
        exported_at: String::from("2026-12-21T15:30:00Z"),
        groups: vec![
            sample_group(a, "a", Some(b)),
            sample_group(b, "b", Some(c)),
            sample_group(c, "c", Some(a)),
        ],
        bookmarks: Vec::new(),
        tunnels: Vec::new(),
    };
    assert_eq!(parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code, "group_cycle");
}

// IE-C11: Group nesting depth 16 allowed, 17 rejected; sibling duplicate name rejected;
// same name under different parents allowed.
#[test]
fn ie_c11_group_depth_and_sibling_name_uniqueness() {
    let mut groups = Vec::new();
    let mut parent = None;
    for i in 0..16 {
        let id = Uuid::new_v4();
        groups.push(sample_group(id, &format!("level-{i}"), parent));
        parent = Some(id);
    }
    let mut doc = ExportDocumentV1 {
        schema_version: 1,
        exported_at: String::from("2026-12-21T15:30:00Z"),
        groups,
        bookmarks: Vec::new(),
        tunnels: Vec::new(),
    };
    parse_and_validate_import(&to_bytes(&doc)).expect("depth 16 ok");

    doc.groups
        .push(sample_group(Uuid::new_v4(), "level-16", parent));
    assert_eq!(
        parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code,
        "group_depth_exceeded"
    );

    // Sibling duplicate name (after trim) rejected
    let p = Uuid::new_v4();
    let doc = ExportDocumentV1 {
        schema_version: 1,
        exported_at: String::from("2026-12-21T15:30:00Z"),
        groups: vec![
            sample_group(p, "parent", None),
            sample_group(Uuid::new_v4(), "web", Some(p)),
            sample_group(Uuid::new_v4(), " web ", Some(p)),
        ],
        bookmarks: Vec::new(),
        tunnels: Vec::new(),
    };
    assert_eq!(
        parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code,
        "duplicate_group_name"
    );

    // Same name under different parents allowed
    let (p1, p2) = (Uuid::new_v4(), Uuid::new_v4());
    let doc = ExportDocumentV1 {
        schema_version: 1,
        exported_at: String::from("2026-12-21T15:30:00Z"),
        groups: vec![
            sample_group(p1, "p1", None),
            sample_group(p2, "p2", None),
            sample_group(Uuid::new_v4(), "web", Some(p1)),
            sample_group(Uuid::new_v4(), "web", Some(p2)),
        ],
        bookmarks: Vec::new(),
        tunnels: Vec::new(),
    };
    parse_and_validate_import(&to_bytes(&doc)).expect("same name under different parents ok");
}

// IE-C12: Bookmark duplicate ID, dangling group_id, duplicate (host, port, username) exact match rejected.
#[test]
fn ie_c12_bookmark_id_group_and_duplicate_host() {
    // Duplicate ID
    let bid = Uuid::new_v4();
    let doc = ExportDocumentV1 {
        schema_version: 1,
        exported_at: String::from("2026-12-21T15:30:00Z"),
        groups: Vec::new(),
        bookmarks: vec![
            sample_bookmark(bid, None, "10.0.0.1", 22, "ops"),
            sample_bookmark(bid, None, "10.0.0.2", 22, "ops"),
        ],
        tunnels: Vec::new(),
    };
    assert_eq!(
        parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code,
        "duplicate_bookmark_id"
    );

    // Dangling group_id
    let doc = ExportDocumentV1 {
        schema_version: 1,
        exported_at: String::from("2026-12-21T15:30:00Z"),
        groups: Vec::new(),
        bookmarks: vec![sample_bookmark(
            Uuid::new_v4(),
            Some(Uuid::new_v4()),
            "10.0.0.1",
            22,
            "ops",
        )],
        tunnels: Vec::new(),
    };
    assert_eq!(
        parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code,
        "dangling_bookmark_group"
    );

    // Duplicate (host, port, username) exact match rejected
    let doc = ExportDocumentV1 {
        schema_version: 1,
        exported_at: String::from("2026-12-21T15:30:00Z"),
        groups: Vec::new(),
        bookmarks: vec![
            sample_bookmark(Uuid::new_v4(), None, "10.0.0.1", 22, "ops"),
            sample_bookmark(Uuid::new_v4(), None, "10.0.0.1", 22, "ops"),
        ],
        tunnels: Vec::new(),
    };
    assert_eq!(
        parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code,
        "duplicate_import_host"
    );

    // Exact match differs by case or whitespace or port or username -> allowed
    let doc = ExportDocumentV1 {
        schema_version: 1,
        exported_at: String::from("2026-12-21T15:30:00Z"),
        groups: Vec::new(),
        bookmarks: vec![
            sample_bookmark(Uuid::new_v4(), None, "Server.Example", 22, "ops"),
            sample_bookmark(Uuid::new_v4(), None, "server.example", 22, "ops"),
            sample_bookmark(Uuid::new_v4(), None, " Server.Example", 22, "ops"),
            sample_bookmark(Uuid::new_v4(), None, "Server.Example", 2222, "ops"),
            sample_bookmark(Uuid::new_v4(), None, "Server.Example", 22, "Ops"),
        ],
        tunnels: Vec::new(),
    };
    parse_and_validate_import(&to_bytes(&doc)).expect("distinct exact triples allowed");
}

// IE-C13: Tunnel dangling bookmark_id, duplicate tunnel ID across bookmarks,
// local non-loopback, dynamic non-empty target, remote port 0 allowed.
#[test]
fn ie_c13_tunnel_validation_rules() {
    let b1 = Uuid::new_v4();
    let b2 = Uuid::new_v4();

    // Dangling bookmark_id
    let doc = ExportDocumentV1 {
        schema_version: 1,
        exported_at: String::from("2026-12-21T15:30:00Z"),
        groups: Vec::new(),
        bookmarks: vec![sample_bookmark(b1, None, "10.0.0.1", 22, "ops")],
        tunnels: vec![sample_local_tunnel(Uuid::new_v4(), b2)],
    };
    assert_eq!(
        parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code,
        "dangling_tunnel_bookmark"
    );

    // Duplicate tunnel ID across bookmarks
    let tid = Uuid::new_v4();
    let doc = ExportDocumentV1 {
        schema_version: 1,
        exported_at: String::from("2026-12-21T15:30:00Z"),
        groups: Vec::new(),
        bookmarks: vec![
            sample_bookmark(b1, None, "10.0.0.1", 22, "ops"),
            sample_bookmark(b2, None, "10.0.0.2", 22, "ops"),
        ],
        tunnels: vec![sample_local_tunnel(tid, b1), sample_local_tunnel(tid, b2)],
    };
    assert_eq!(
        parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code,
        "duplicate_tunnel_id"
    );

    // Local non-loopback rejected
    let mut doc = sample_doc();
    doc.tunnels[0].bind_host = String::from("0.0.0.0");
    assert_eq!(
        parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code,
        "invalid_tunnel"
    );

    // Dynamic non-empty target rejected
    let mut doc = sample_doc();
    doc.tunnels[0].kind = TunnelKind::Dynamic;
    doc.tunnels[0].target_host = String::from("10.0.0.8");
    doc.tunnels[0].target_port = 0;
    assert_eq!(
        parse_and_validate_import(&to_bytes(&doc)).unwrap_err().code,
        "invalid_tunnel"
    );

    // Remote port 0 allowed
    let mut doc = sample_doc();
    doc.tunnels[0].kind = TunnelKind::Remote;
    doc.tunnels[0].bind_host = String::from("0.0.0.0");
    doc.tunnels[0].bind_port = 0;
    doc.tunnels[0].target_host = String::from("127.0.0.1");
    doc.tunnels[0].target_port = 80;
    parse_and_validate_import(&to_bytes(&doc)).expect("remote bind_port 0 ok");
}

// IE-C14: compute_preview_token is deterministic regardless of input ordering;
// ANY change in StoreDoc, owner_bookmark_id, VaultSlot 3 states, or file bytes yields a different token.
#[test]
fn ie_c14_preview_token_determinism_and_sensitivity() {
    let g1 = model_group(Uuid::new_v4(), "g1", None);
    let g2 = model_group(Uuid::new_v4(), "g2", None);
    let cred1 = Uuid::new_v4();
    let cred2 = Uuid::new_v4();
    let owner1 = Uuid::new_v4();
    let owner2 = Uuid::new_v4();
    let mut b1 = model_bookmark(owner1, Some(g1.id), "b1", "10.0.0.1", Some(cred1));
    let t1 = TunnelRule {
        id: Uuid::new_v4(),
        kind: TunnelKind::Local,
        bind_host: String::from("127.0.0.1"),
        bind_port: 8080,
        target_host: String::from("127.0.0.1"),
        target_port: 80,
        enabled: true,
    };
    let t2 = TunnelRule {
        id: Uuid::new_v4(),
        kind: TunnelKind::Remote,
        bind_host: String::from("0.0.0.0"),
        bind_port: 9090,
        target_host: String::from("127.0.0.1"),
        target_port: 90,
        enabled: false,
    };
    b1.tunnels = vec![t1.clone(), t2.clone()];
    let b2 = model_bookmark(owner2, None, "b2", "10.0.0.2", None);

    let binding = HostBinding::confirmed(
        owner1,
        CredentialTarget {
            host: String::from("10.0.0.1"),
            port: 22,
            username: String::from("ops"),
        },
        Some(1234),
    )
    .unwrap();
    let c1 = PreviewCredentialSnapshot {
        id: cred1,
        name: String::from("c1"),
        is_host_owned: true,
        binding: Some(binding.clone()),
    };
    let c2 = PreviewCredentialSnapshot {
        id: cred2,
        name: String::from("c2"),
        is_host_owned: false,
        binding: None,
    };
    let mut host_owned = BTreeSet::new();
    host_owned.insert(cred1);

    let vault = PreviewVaultSnapshot::Unlocked {
        credentials: vec![c1.clone(), c2.clone()],
        host_owned: host_owned.clone(),
    };
    let base = compute_preview_token(b"file-v1", &[g1.clone(), g2.clone()], &[b1.clone(), b2.clone()], &vault);
    assert_eq!(base.len(), 64, "SHA-256 hex digest length");

    // Reordered inputs produce identical token.
    let mut b1_reordered = b1.clone();
    b1_reordered.tunnels = vec![t2, t1];
    let vault_reordered = PreviewVaultSnapshot::Unlocked {
        credentials: vec![c2.clone(), c1.clone()],
        host_owned: host_owned.clone(),
    };
    let reordered = compute_preview_token(
        b"file-v1",
        &[g2.clone(), g1.clone()],
        &[b2.clone(), b1_reordered],
        &vault_reordered,
    );
    assert_eq!(base, reordered, "token must be order-independent");

    // File bytes change
    assert_ne!(
        base,
        compute_preview_token(b"file-v2", &[g1.clone(), g2.clone()], &[b1.clone(), b2.clone()], &vault)
    );

    // Bookmark last_connected_at change
    let mut b1_ts = b1.clone();
    b1_ts.last_connected_at = Some(999);
    assert_ne!(
        base,
        compute_preview_token(b"file-v1", &[g1.clone(), g2.clone()], &[b1_ts, b2.clone()], &vault)
    );

    // Bookmark credential_id change
    let mut b1_cred = b1.clone();
    b1_cred.credential_id = Some(cred2);
    assert_ne!(
        base,
        compute_preview_token(b"file-v1", &[g1.clone(), g2.clone()], &[b1_cred, b2.clone()], &vault)
    );

    // Bookmark tunnel change
    let mut b1_tun = b1.clone();
    b1_tun.tunnels[0].bind_port = 8081;
    assert_ne!(
        base,
        compute_preview_token(b"file-v1", &[g1.clone(), g2.clone()], &[b1_tun, b2.clone()], &vault)
    );

    // Group name change
    let mut g1_renamed = g1.clone();
    g1_renamed.name = String::from("g1-renamed");
    assert_ne!(
        base,
        compute_preview_token(b"file-v1", &[g1_renamed, g2.clone()], &[b1.clone(), b2.clone()], &vault)
    );

    // owner_bookmark_id change
    let mut c1_owner = c1.clone();
    let mut binding_other_owner = binding;
    binding_other_owner.owner_bookmark_id = owner2;
    c1_owner.binding = Some(binding_other_owner);
    let vault_owner = PreviewVaultSnapshot::Unlocked {
        credentials: vec![c1_owner, c2],
        host_owned,
    };
    assert_ne!(
        base,
        compute_preview_token(b"file-v1", &[g1.clone(), g2.clone()], &[b1.clone(), b2.clone()], &vault_owner)
    );

    // VaultSlot 3 states are all distinct.
    let t_missing = compute_preview_token(
        b"file-v1",
        &[g1.clone(), g2.clone()],
        &[b1.clone(), b2.clone()],
        &PreviewVaultSnapshot::Missing,
    );
    let t_locked = compute_preview_token(
        b"file-v1",
        &[g1, g2],
        &[b1, b2],
        &PreviewVaultSnapshot::Locked,
    );
    assert_ne!(t_missing, t_locked);
    assert_ne!(t_missing, base);
    assert_ne!(t_locked, base);
}

// IE-C15: BookmarkStore::transact_import happy path: single lock runs closure check/backup callback
// and writes multiple groups & bookmarks in one atomic save.
#[test]
fn ie_c15_transact_import_happy_path() {
    let dir = temp_dir("transact-ok");
    let path = dir.join("bookmarks.json");
    let bookmarks = BookmarkStore::load(&path).expect("load bookmarks");
    let groups = GroupStore::load(&path).expect("load groups");

    let existing_g = model_group(Uuid::new_v4(), "existing", None);
    let existing_b = model_bookmark(Uuid::new_v4(), Some(existing_g.id), "old", "10.0.0.1", None);
    groups.upsert(existing_g.clone()).expect("seed group");
    bookmarks.upsert(existing_b.clone()).expect("seed bookmark");

    let new_g1 = model_group(Uuid::new_v4(), "new-1", None);
    let new_g2 = model_group(Uuid::new_v4(), "new-2", Some(new_g1.id));
    let new_b1 = model_bookmark(Uuid::new_v4(), Some(new_g1.id), "nb-1", "10.0.0.2", None);
    let new_b2 = model_bookmark(Uuid::new_v4(), Some(new_g2.id), "nb-2", "10.0.0.3", None);
    let callback_ran = AtomicBool::new(false);

    bookmarks
        .transact_import::<StoreError, _>(|gs, bs| {
            assert_eq!(gs, std::slice::from_ref(&existing_g));
            assert_eq!(bs, std::slice::from_ref(&existing_b));
            callback_ran.store(true, Ordering::SeqCst);
            Ok((
                vec![new_g1.clone(), new_g2.clone()],
                vec![new_b1.clone(), new_b2.clone()],
            ))
        })
        .expect("transact_import succeeds");

    assert!(callback_ran.load(Ordering::SeqCst));
    assert_eq!(groups.list().len(), 3);
    assert_eq!(bookmarks.list().len(), 3);
    assert!(tmp_entries(&dir).is_empty());

    // Verify persisted JSON contains both collections.
    let raw = std::fs::read_to_string(&path).expect("read bookmarks.json");
    let val: serde_json::Value = serde_json::from_str(&raw).expect("parse persisted json");
    assert_eq!(val["groups"].as_array().unwrap().len(), 3);
    assert_eq!(val["bookmarks"].as_array().unwrap().len(), 3);

    let _ = std::fs::remove_dir_all(&dir);
}

// IE-C16: transact_import write failure rolls back BOTH groups AND bookmarks in memory,
// disk unchanged, no .tmp left; closure returning Err does not write disk.
#[test]
fn ie_c16_transact_import_failure_rolls_back_both_collections() {
    let dir = temp_dir("transact-fail");
    let path = dir.join("bookmarks.json");
    let bookmarks = BookmarkStore::load(&path).expect("load bookmarks");
    let groups = GroupStore::load(&path).expect("load groups");

    let g0 = model_group(Uuid::new_v4(), "orig-g", None);
    let b0 = model_bookmark(Uuid::new_v4(), Some(g0.id), "orig-b", "10.0.0.1", None);
    groups.upsert(g0.clone()).expect("seed group");
    bookmarks.upsert(b0.clone()).expect("seed bookmark");
    let before = std::fs::read(&path).expect("read before");

    // 1) Closure returning Err must not touch disk or memory.
    #[derive(Debug, PartialEq, Eq)]
    enum TestErr {
        Aborted,
        Store,
    }
    impl From<StoreError> for TestErr {
        fn from(_: StoreError) -> Self {
            Self::Store
        }
    }
    let err = bookmarks
        .transact_import::<TestErr, _>(|_, _| Err(TestErr::Aborted))
        .unwrap_err();
    assert_eq!(err, TestErr::Aborted);
    assert_eq!(groups.list(), vec![g0.clone()]);
    assert_eq!(bookmarks.list(), vec![b0.clone()]);
    assert_eq!(std::fs::read(&path).expect("read after abort"), before);

    // 2) Write failure on read-only target rolls back BOTH groups and bookmarks.
    #[cfg(windows)]
    let orig_perms = {
        let orig = std::fs::metadata(&path).expect("metadata").permissions();
        let mut ro = orig.clone();
        ro.set_readonly(true);
        std::fs::set_permissions(&path, ro).expect("set read-only");
        orig
    };

    #[cfg(not(windows))]
    {
        // On non-Windows fallback, test with directory occupying target.
        let dir2 = temp_dir("transact-fail-unix");
        let path2 = dir2.join("bookmarks.json");
        let bm2 = BookmarkStore::load(&path2).expect("load");
        let gr2 = GroupStore::load(&path2).expect("load");
        std::fs::create_dir(&path2).expect("block with dir");
        let err = bm2
            .transact_import::<StoreError, _>(|_, _| {
                Ok((
                    vec![model_group(Uuid::new_v4(), "x", None)],
                    vec![model_bookmark(Uuid::new_v4(), None, "y", "10.0.0.9", None)],
                ))
            })
            .unwrap_err();
        assert!(matches!(err, StoreError::Io(_)));
        assert!(gr2.list().is_empty());
        assert!(bm2.list().is_empty());
        assert!(tmp_entries(&dir2).is_empty());
        let _ = std::fs::remove_dir_all(&dir2);
    }

    #[cfg(windows)]
    {
        let err = bookmarks
            .transact_import::<StoreError, _>(|_, _| {
                Ok((
                    vec![model_group(Uuid::new_v4(), "rollback-g", None)],
                    vec![model_bookmark(Uuid::new_v4(), None, "rollback-b", "10.0.0.9", None)],
                ))
            })
            .unwrap_err();
        assert!(matches!(err, StoreError::Io(_)), "expected Io error: {err}");
        assert_eq!(groups.list(), vec![g0], "groups rolled back");
        assert_eq!(bookmarks.list(), vec![b0], "bookmarks rolled back");
        assert_eq!(std::fs::read(&path).expect("read after fail"), before);
        assert!(tmp_entries(&dir).is_empty(), "no .tmp left behind");

        std::fs::set_permissions(&path, orig_perms).expect("restore permissions");
    }

    let _ = std::fs::remove_dir_all(&dir);
}

// IE-C17: transact_import empty changeset is a no-op (even if target is read-only).
#[test]
fn ie_c17_transact_import_empty_changeset_is_noop() {
    let dir = temp_dir("transact-noop");
    let path = dir.join("bookmarks.json");
    let bookmarks = BookmarkStore::load(&path).expect("load bookmarks");
    bookmarks
        .upsert(model_bookmark(Uuid::new_v4(), None, "b", "10.0.0.1", None))
        .expect("seed");
    let before = std::fs::read(&path).expect("read before");

    #[cfg(windows)]
    let orig_perms = {
        let orig = std::fs::metadata(&path).expect("metadata").permissions();
        let mut ro = orig.clone();
        ro.set_readonly(true);
        std::fs::set_permissions(&path, ro).expect("set read-only");
        orig
    };

    bookmarks
        .transact_import::<StoreError, _>(|_, _| Ok((Vec::new(), Vec::new())))
        .expect("empty changeset must not write disk");

    assert_eq!(std::fs::read(&path).expect("read after"), before);
    assert!(tmp_entries(&dir).is_empty());

    #[cfg(windows)]
    std::fs::set_permissions(&path, orig_perms).expect("restore permissions");
    let _ = std::fs::remove_dir_all(&dir);
}
