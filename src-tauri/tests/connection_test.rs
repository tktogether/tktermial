//! S0 测试连接结果契约：`hostKey` 四态字段的序列化形态（前端
//! `ConnectionForm` 按 `state` 渲染 matched / unrecorded / changed 与
//! 无凭证探测四态）。命令本体依赖 Tauri State 与真实网络，此处只锁定
//! 前端可见的线格式。

use tktermial_lib::commands::{ConnectionTestHostKey, ConnectionTestResult};

#[test]
fn unrecorded_result_serializes_host_key_state_without_stored() {
    let result = ConnectionTestResult {
        ok: true,
        elapsed_ms: 800,
        error: None,
        host_key: ConnectionTestHostKey::unrecorded(),
        two_factor_required: false,
    };
    let value = serde_json::to_value(&result).expect("serialize result");
    assert_eq!(value["ok"], true);
    assert_eq!(value["elapsed_ms"], 800);
    assert_eq!(value["twoFactorRequired"], false);
    assert_eq!(value["hostKey"]["state"], "unrecorded");
    assert!(
        value["hostKey"].get("stored").is_none(),
        "unrecorded has no stored fingerprint: {value}"
    );
    assert!(
        value["hostKey"].get("presented").is_none(),
        "unrecorded has no presented fingerprint: {value}"
    );
}

#[test]
fn matched_result_serializes_stored_fingerprint() {
    let result = ConnectionTestResult {
        ok: true,
        elapsed_ms: 1200,
        error: None,
        host_key: ConnectionTestHostKey::matched("SHA256:recorded".to_string()),
        two_factor_required: false,
    };
    let value = serde_json::to_value(&result).expect("serialize result");
    assert_eq!(value["hostKey"]["state"], "matched");
    assert_eq!(value["hostKey"]["stored"], "SHA256:recorded");
}

#[test]
fn changed_result_serializes_stored_and_presented_fingerprints() {
    let result = ConnectionTestResult {
        ok: false,
        elapsed_ms: 600,
        error: Some("ssh error: ssh host key fingerprint changed".to_string()),
        host_key: ConnectionTestHostKey::changed(
            "SHA256:recorded".to_string(),
            "SHA256:presented".to_string(),
        ),
        two_factor_required: false,
    };
    let value = serde_json::to_value(&result).expect("serialize result");
    assert_eq!(value["hostKey"]["state"], "changed");
    assert_eq!(value["hostKey"]["stored"], "SHA256:recorded");
    assert_eq!(value["hostKey"]["presented"], "SHA256:presented");
    assert_eq!(
        value["error"],
        "ssh error: ssh host key fingerprint changed"
    );
}
