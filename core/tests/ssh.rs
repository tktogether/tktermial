//! ssh 模块测试。
//!
//! 单测（离线）：PEM 加载（含带口令加密 key）、`SshAuth` 从凭证材料解析、
//! known_hosts 文件存取。
//! 集成测试（`#[ignore]`）：依赖真实 SSH 主机，通过环境变量提供——
//! `TKTERMIAL_SSH_TEST_HOST`（主机）、`TKTERMIAL_SSH_TEST_USER`（用户名）、
//! `TKTERMIAL_SSH_TEST_PATH`（口令，供口令认证用例）、`TKTERMIAL_SSH_TEST_KEY`
//! （私钥 PEM 文件路径，供密钥认证用例）、可选 `TKTERMIAL_SSH_TEST_PORT`
//! （默认 22）与 `TKTERMIAL_SSH_TEST_KEY_PASSPHRASE`（私钥口令）。
//! 环境变量齐备时以 `cargo test -p core --test ssh -- --ignored` 运行。

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use zeroize::Zeroizing;

use tk_core::credentials::CredentialKind;
use tk_core::ssh::{HostKeyConfirm, SshAuth, SshConfig, SshError, SshSession};

/// 无口令的 ed25519 测试私钥（OpenSSH PEM，仅用于本测试）。
const PLAIN_PEM: &str = "-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW
QyNTUxOQAAACAwnedB3utybfIprRCAjKGNFtBXXztQjBDyXxYxB0XElwAAAKD+BYP+/gWD
/gAAAAtzc2gtZWQyNTUxOQAAACAwnedB3utybfIprRCAjKGNFtBXXztQjBDyXxYxB0XElw
AAAEDGBvjKcu/jYP46XwqmkBWRPOjmPSOsA+afrujg8l/E/zCd50He63Jt8imtEICMoY0W
0FdfO1CMEPJfFjEHRcSXAAAAGnRrdGVybWlhbC11bmVuY3J5cHRlZC10ZXN0AQID
-----END OPENSSH PRIVATE KEY-----";

/// 带口令（`tktermial-test-passphrase`）的 ed25519 测试私钥（aes256-ctr 加密）。
const ENCRYPTED_PEM: &str = "-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAACmFlczI1Ni1jdHIAAAAGYmNyeXB0AAAAGAAAABBeOSRiAt
TwK05uv87Mfb2JAAAAGAAAAAEAAAAzAAAAC3NzaC1lZDI1NTE5AAAAIHZTUqOzCTbhUV+e
78DLk85srhzRJFG+DdEdZdq/HNhGAAAAoBeFgQYLSOZWJotg9uWtVX+7Xb1tDopVKhurpX
V2nf90V+Y3NV3nKZ0PuzIv39PB6+altjfdQdBKAyvziZJnPM3tHGo1ZW/9Yo/lb8zqJ4ZT
7zb8lLEoIGVkOCJqXIWbzFQA1R0v4GwOUZxMJ/AwGPGuDw2L+MNtcV/ibk4CkCtl+Lo5v0
FMPazwyKFHbamlACXgGabhCe+4vevvg/romYI=
-----END OPENSSH PRIVATE KEY-----";

const KEY_PASSPHRASE: &str = "tktermial-test-passphrase";

/// 在系统临时目录下创建一次性的独立目录，测试之间互不影响。
fn temp_dir(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system clock before epoch")
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "tktermial-ssh-test-{}-{}-{}",
        label,
        std::process::id(),
        nanos
    ));
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

// ---------------------------------------------------------------------------
// 单测：PEM 加载
// ---------------------------------------------------------------------------

#[test]
fn load_key_parses_unencrypted_pem() {
    let key = tk_core::ssh::load_key(PLAIN_PEM.as_bytes(), None).expect("plain pem loads");
    assert!(
        matches!(key.algorithm(), russh::keys::Algorithm::Ed25519),
        "test key must be ed25519, got {:?}",
        key.algorithm()
    );
}

#[test]
fn load_key_parses_encrypted_pem_with_passphrase() {
    let key = tk_core::ssh::load_key(ENCRYPTED_PEM.as_bytes(), Some(KEY_PASSPHRASE))
        .expect("encrypted pem loads with correct passphrase");
    assert!(
        matches!(key.algorithm(), russh::keys::Algorithm::Ed25519),
        "test key must be ed25519, got {:?}",
        key.algorithm()
    );
}

#[test]
fn load_key_rejects_wrong_passphrase() {
    let result = tk_core::ssh::load_key(ENCRYPTED_PEM.as_bytes(), Some("definitely-wrong"));
    assert!(
        matches!(result, Err(SshError::Credential(_))),
        "wrong passphrase must yield SshError::Credential, got {result:?}"
    );
}

#[test]
fn load_key_rejects_encrypted_pem_without_passphrase() {
    let result = tk_core::ssh::load_key(ENCRYPTED_PEM.as_bytes(), None);
    assert!(
        matches!(result, Err(SshError::Credential(_))),
        "missing passphrase for encrypted key must yield SshError::Credential, got {result:?}"
    );
}

#[test]
fn load_key_rejects_garbage_input() {
    let result = tk_core::ssh::load_key(b"this is not a pem", None);
    assert!(
        matches!(result, Err(SshError::Credential(_))),
        "garbage input must yield SshError::Credential, got {result:?}"
    );
}

// ---------------------------------------------------------------------------
// 单测：SshAuth 解析（凭证材料 → SshAuth）
// ---------------------------------------------------------------------------

#[test]
fn ssh_auth_parses_password_credential() {
    let kind = CredentialKind::Password {
        secret: Zeroizing::new(b"S3cret-P@ssw0rd".to_vec()),
    };
    let auth = SshAuth::try_from(&kind).expect("password credential parses");
    match auth {
        SshAuth::Password(secret) => {
            assert_eq!(secret.as_str(), "S3cret-P@ssw0rd");
        }
        other => panic!("expected SshAuth::Password, got {other:?}"),
    }
}

#[test]
fn ssh_auth_parses_key_credential() {
    let kind = CredentialKind::Key {
        pem: Zeroizing::new(PLAIN_PEM.as_bytes().to_vec()),
        passphrase: Some(Zeroizing::new(KEY_PASSPHRASE.as_bytes().to_vec())),
    };
    let auth = SshAuth::try_from(&kind).expect("key credential parses");
    match auth {
        SshAuth::Key { pem, passphrase } => {
            assert_eq!(pem.as_slice(), PLAIN_PEM.as_bytes());
            assert_eq!(
                passphrase.as_ref().map(|p| p.as_str()),
                Some(KEY_PASSPHRASE)
            );
        }
        other => panic!("expected SshAuth::Key, got {other:?}"),
    }
}

#[test]
fn ssh_auth_parses_key_credential_without_passphrase() {
    let kind = CredentialKind::Key {
        pem: Zeroizing::new(PLAIN_PEM.as_bytes().to_vec()),
        passphrase: None,
    };
    let auth = SshAuth::try_from(&kind).expect("key credential parses");
    match auth {
        SshAuth::Key { passphrase, .. } => assert!(passphrase.is_none()),
        other => panic!("expected SshAuth::Key, got {other:?}"),
    }
}

#[test]
fn ssh_auth_rejects_non_utf8_password_secret() {
    let kind = CredentialKind::Password {
        secret: Zeroizing::new(vec![0xff, 0xfe, 0x01]),
    };
    let result = SshAuth::try_from(&kind);
    assert!(
        matches!(result, Err(SshError::Credential(_))),
        "non-utf8 password secret must yield SshError::Credential, got {result:?}"
    );
}

// ---------------------------------------------------------------------------
// 集成测试辅助（离线部分：known_hosts 文件也在 hostkeys 内，经公开 API 测试）
// ---------------------------------------------------------------------------

#[test]
fn known_hosts_roundtrips_fingerprint() {
    let dir = temp_dir("kh-roundtrip");
    let kh = tk_core::ssh::KnownHosts::new(dir.join("known_hosts"));
    kh.record("example.com", 22, "SHA256:AbCdEf0123456789")
        .expect("record fingerprint");
    let stored = kh
        .lookup("example.com", 22)
        .expect("lookup succeeds")
        .expect("fingerprint recorded");
    assert_eq!(stored, "SHA256:AbCdEf0123456789");

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn known_hosts_unknown_host_is_none() {
    let dir = temp_dir("kh-unknown");
    let kh = tk_core::ssh::KnownHosts::new(dir.join("known_hosts"));
    let stored = kh
        .lookup("never-recorded.example.com", 2222)
        .expect("lookup succeeds");
    assert!(stored.is_none(), "unknown host must have no fingerprint");

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn known_hosts_record_replaces_stale_entry() {
    let dir = temp_dir("kh-replace");
    let kh = tk_core::ssh::KnownHosts::new(dir.join("known_hosts"));
    kh.record("example.com", 22, "SHA256:OldFingerprint")
        .expect("record old fingerprint");
    kh.record("example.com", 22, "SHA256:NewFingerprint")
        .expect("record new fingerprint");

    let stored = kh
        .lookup("example.com", 22)
        .expect("lookup succeeds")
        .expect("fingerprint recorded");
    assert_eq!(stored, "SHA256:NewFingerprint", "stale entry must be replaced");

    // 其他主机的记录不受影响。
    kh.record("other.example.com", 22, "SHA256:OtherHost")
        .expect("record other host");
    let other = kh
        .lookup("other.example.com", 22)
        .expect("lookup succeeds")
        .expect("other host recorded");
    assert_eq!(other, "SHA256:OtherHost");

    let _ = fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// 集成测试（#[ignore]）：需要真实 SSH 主机
// ---------------------------------------------------------------------------

/// 集成测试基础配置：HOST（必需）+ USER（必需）+ PORT（可选，默认 22）。
fn base_env() -> Option<(String, u16, String)> {
    let host = std::env::var("TKTERMIAL_SSH_TEST_HOST").ok()?;
    let user = std::env::var("TKTERMIAL_SSH_TEST_USER").ok()?;
    let port = std::env::var("TKTERMIAL_SSH_TEST_PORT")
        .ok()
        .map(|p| p.parse().expect("TKTERMIAL_SSH_TEST_PORT must be a u16"))
        .unwrap_or(22);
    Some((host, port, user))
}

fn temp_known_hosts() -> (PathBuf, HostKeyConfirm) {
    let dir = temp_dir("integration");
    let path = dir.join("known_hosts");
    let confirm = HostKeyConfirm::auto(path.clone());
    (path, confirm)
}

/// 30 秒超时包裹的 connect，避免不可达主机让测试长时间挂起。
async fn connect_within_timeout(cfg: SshConfig, confirm: HostKeyConfirm) -> Result<SshSession, SshError> {
    tokio::time::timeout(Duration::from_secs(30), SshSession::connect(cfg, confirm))
        .await
        .unwrap_or_else(|_| panic!("ssh connect exceeded 30s"))
}

#[tokio::test]
#[ignore = "需要真实 SSH 主机：设置 TKTERMIAL_SSH_TEST_HOST/USER/PATH 后以 --ignored 运行"]
async fn password_auth_connects_and_records_fingerprint() {
    let Some((host, port, user)) = base_env() else {
        eprintln!("TKTERMIAL_SSH_TEST_HOST/USER/PATH 未设置，跳过");
        return;
    };
    let password = std::env::var("TKTERMIAL_SSH_TEST_PATH").expect("TKTERMIAL_SSH_TEST_PATH set");
    let (kh_path, confirm) = temp_known_hosts();

    let kh_host = host.clone();
    let kh_port = port;
    let cfg = SshConfig {
        host,
        port,
        username: user,
        auth: SshAuth::Password(Zeroizing::new(password)),
    };
    let mut session = connect_within_timeout(cfg, confirm)
        .await
        .expect("connect with correct password");

    // 首连成功后指纹应已写入 known_hosts 文件。
    let kh = tk_core::ssh::KnownHosts::new(&kh_path);
    let stored = kh
        .lookup(&kh_host, kh_port)
        .expect("known_hosts readable")
        .expect("fingerprint recorded on first connect");
    assert!(
        stored.starts_with("SHA256:"),
        "recorded fingerprint must be SHA256 form, got {stored}"
    );

    session.disconnect().await.expect("disconnect");
}

#[tokio::test]
#[ignore = "需要真实 SSH 主机：设置 TKTERMIAL_SSH_TEST_HOST/USER/PATH 后以 --ignored 运行"]
async fn wrong_password_reports_auth_error() {
    let Some((host, port, user)) = base_env() else {
        eprintln!("TKTERMIAL_SSH_TEST_HOST/USER/PATH 未设置，跳过");
        return;
    };
    let password = std::env::var("TKTERMIAL_SSH_TEST_PATH").expect("TKTERMIAL_SSH_TEST_PATH set");
    let (_, confirm) = temp_known_hosts();

    let cfg = SshConfig {
        host,
        port,
        username: user,
        auth: SshAuth::Password(Zeroizing::new(format!("{password}-definitely-wrong"))),
    };
    let result = connect_within_timeout(cfg, confirm).await;
    assert!(
        matches!(result, Err(SshError::Auth)),
        "wrong password must yield SshError::Auth, got {result:?}"
    );
}

#[tokio::test]
#[ignore = "需要真实 SSH 主机：设置 TKTERMIAL_SSH_TEST_HOST/USER/KEY 后以 --ignored 运行"]
async fn key_auth_connects() {
    let Some((host, port, user)) = base_env() else {
        eprintln!("TKTERMIAL_SSH_TEST_HOST/USER/KEY 未设置，跳过");
        return;
    };
    let Ok(key_path) = std::env::var("TKTERMIAL_SSH_TEST_KEY") else {
        eprintln!("TKTERMIAL_SSH_TEST_KEY 未设置，跳过密钥认证用例");
        return;
    };
    let pem = fs::read_to_string(Path::new(&key_path)).expect("read private key file");
    let passphrase = std::env::var("TKTERMIAL_SSH_TEST_KEY_PASSPHRASE").ok();
    let (_, confirm) = temp_known_hosts();

    let cfg = SshConfig {
        host,
        port,
        username: user,
        auth: SshAuth::Key {
            pem: Zeroizing::new(pem.into_bytes()),
            passphrase: passphrase.map(Zeroizing::new),
        },
    };
    let mut session = connect_within_timeout(cfg, confirm)
        .await
        .expect("connect with key");
    session.disconnect().await.expect("disconnect");
}

#[tokio::test]
#[ignore = "需要真实 SSH 主机：设置 TKTERMIAL_SSH_TEST_HOST/USER/PATH 或 /KEY 后以 --ignored 运行"]
async fn shell_channel_is_writable() {
    let Some((host, port, user)) = base_env() else {
        eprintln!("TKTERMIAL_SSH_TEST_HOST/USER 未设置，跳过");
        return;
    };
    let (_, confirm) = temp_known_hosts();

    // 口令与密钥任一可用即可。
    let auth = if let Ok(password) = std::env::var("TKTERMIAL_SSH_TEST_PATH") {
        SshAuth::Password(Zeroizing::new(password))
    } else if let Ok(key_path) = std::env::var("TKTERMIAL_SSH_TEST_KEY") {
        let pem = fs::read_to_string(Path::new(&key_path)).expect("read private key file");
        SshAuth::Key {
            pem: Zeroizing::new(pem.into_bytes()),
            passphrase: std::env::var("TKTERMIAL_SSH_TEST_KEY_PASSPHRASE").ok().map(Zeroizing::new),
        }
    } else {
        eprintln!("TKTERMIAL_SSH_TEST_PATH/KEY 均未设置，跳过");
        return;
    };

    let cfg = SshConfig {
        host,
        port,
        username: user,
        auth,
    };
    let mut session = connect_within_timeout(cfg, confirm)
        .await
        .expect("connect");

    let mut channel = session.shell_channel().await.expect("open shell channel");
    const PROBE: &str = "tktermial-shell-probe";
    channel
        .data(format!("echo {PROBE}\n").as_bytes())
        .await
        .expect("write to shell channel");

    // 带超时读回：终端回显或命令输出里应出现探针串，证明 shell 真在运行。
    let mut seen = String::new();
    loop {
        let msg = tokio::time::timeout(Duration::from_secs(15), channel.wait())
            .await
            .expect("shell output within 15s")
            .expect("channel stays open while probing");
        if let tk_core::ssh::ChannelMsg::Data { data } = msg {
            seen.push_str(&String::from_utf8_lossy(&data));
            if seen.contains(PROBE) {
                break;
            }
        }
    }

    session.disconnect().await.expect("disconnect");
}

#[tokio::test]
#[ignore = "需要真实 SSH 主机：设置 TKTERMIAL_SSH_TEST_HOST/USER/PATH 或 /KEY 后以 --ignored 运行"]
async fn changed_host_fingerprint_reports_host_key_changed() {
    let Some((host, port, user)) = base_env() else {
        eprintln!("TKTERMIAL_SSH_TEST_HOST/USER 未设置，跳过");
        return;
    };
    let (kh_path, confirm) = temp_known_hosts();

    let auth = if let Ok(password) = std::env::var("TKTERMIAL_SSH_TEST_PATH") {
        SshAuth::Password(Zeroizing::new(password))
    } else if let Ok(key_path) = std::env::var("TKTERMIAL_SSH_TEST_KEY") {
        let pem = fs::read_to_string(Path::new(&key_path)).expect("read private key file");
        SshAuth::Key {
            pem: Zeroizing::new(pem.into_bytes()),
            passphrase: std::env::var("TKTERMIAL_SSH_TEST_KEY_PASSPHRASE").ok().map(Zeroizing::new),
        }
    } else {
        eprintln!("TKTERMIAL_SSH_TEST_PATH/KEY 均未设置，跳过");
        return;
    };

    let cfg = SshConfig {
        host: host.clone(),
        port,
        username: user,
        auth,
    };

    // 首连：正常建立并把真实指纹写入 known_hosts。
    let mut session = connect_within_timeout(cfg.clone(), confirm)
        .await
        .expect("first connect");
    session.disconnect().await.expect("disconnect");

    // 篡改 known_hosts 为一个必然不同的指纹，重连必须报 HostKeyChanged。
    let kh = tk_core::ssh::KnownHosts::new(&kh_path);
    kh.record(&host, port, "SHA256:fake-mitm-fingerprint-0000=")
        .expect("tamper known_hosts");

    let result = connect_within_timeout(cfg, HostKeyConfirm::auto(kh_path)).await;
    match result {
        Err(SshError::HostKeyChanged { stored, presented }) => {
            assert_eq!(
                stored, "SHA256:fake-mitm-fingerprint-0000=",
                "error carries the stored fingerprint"
            );
            assert!(
                presented.starts_with("SHA256:"),
                "error carries the presented fingerprint, got {presented}"
            );
        }
        other => panic!(
            "changed host fingerprint must yield SshError::HostKeyChanged {{ stored, presented }}, got {other:?}"
        ),
    }
}

#[tokio::test]
#[ignore = "需要真实 SSH 主机：设置 TKTERMIAL_SSH_TEST_HOST/USER/PORT 后以 --ignored 运行"]
async fn observe_first_connect_does_not_write_known_hosts() {
    let Some((host, port, _user)) = base_env() else {
        eprintln!("TKTERMIAL_SSH_TEST_HOST/USER 未设置，跳过");
        return;
    };
    let dir = temp_dir("observe-no-write");
    let kh_path = dir.join("known_hosts");
    let confirm = HostKeyConfirm::observe(kh_path.clone());
    // 无认证探测即覆盖 observe 路径的握手校验；connect_no_auth 不读 auth。
    let cfg = SshConfig {
        host,
        port,
        username: String::new(),
        auth: SshAuth::Password(Zeroizing::new(String::new())),
    };
    let mut session = tokio::time::timeout(Duration::from_secs(30), SshSession::connect_no_auth(cfg, confirm))
        .await
        .expect("ssh handshake exceeded 30s")
        .expect("observe first connect should pass");
    session.disconnect().await.expect("disconnect");
    assert!(
        !kh_path.exists(),
        "observe must not create known_hosts on first connect"
    );
}
