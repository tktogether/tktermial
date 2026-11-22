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
use std::sync::{Mutex, Once};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use zeroize::Zeroizing;

use tk_core::credentials::CredentialKind;
use tk_core::ssh::{
    HostKeyConfirm, HostKeyDecision, HostKeyPrompt, HostKeyPromptInfo, KnownHosts, ReplaceOutcome,
    SshAuth, SshConfig,
    SshError, SshSession,
};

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

/// 审计日志捕获（E2 集成用例）：本测试二进制内一次性安装。
struct AuditLogger;

static AUDIT_LOGGER: AuditLogger = AuditLogger;
static AUDIT_LOGS: Mutex<Vec<String>> = Mutex::new(Vec::new());
static AUDIT_LOGGER_INIT: Once = Once::new();

impl log::Log for AuditLogger {
    fn enabled(&self, _metadata: &log::Metadata<'_>) -> bool {
        true
    }

    fn log(&self, record: &log::Record<'_>) {
        AUDIT_LOGS
            .lock()
            .expect("audit log lock poisoned")
            .push(record.args().to_string());
    }

    fn flush(&self) {}
}

fn init_audit_logger() {
    AUDIT_LOGGER_INIT.call_once(|| {
        let _ = log::set_logger(&AUDIT_LOGGER);
        log::set_max_level(log::LevelFilter::Info);
    });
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

/// S3：list 返回全部记录（host/port/fingerprint），损坏行报错而非静默丢弃。
#[test]
fn known_hosts_list_returns_entries_and_errors_on_corruption() {
    let dir = temp_dir("kh-list");
    let path = dir.join("known_hosts");
    let kh = KnownHosts::new(&path);
    kh.record("alpha.example", 22, "SHA256:Alpha")
        .expect("record alpha");
    kh.record("beta.example", 2222, "SHA256:Beta")
        .expect("record beta");

    let entries = kh.list().expect("list known hosts");
    assert_eq!(entries.len(), 2, "all entries listed");
    assert_eq!(entries[0].host, "alpha.example");
    assert_eq!(entries[0].port, 22);
    assert_eq!(entries[0].fingerprint, "SHA256:Alpha");
    assert_eq!(entries[1].host, "beta.example");
    assert_eq!(entries[1].port, 2222);
    assert_eq!(entries[1].fingerprint, "SHA256:Beta");

    // 损坏行：list 必须失败关闭（InvalidData），不得把坏文件当空集合。
    fs::write(&path, "broken-line-without-separator\n").expect("corrupt file");
    let err = kh.list().expect_err("corrupt file must error");
    assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);

    let _ = fs::remove_dir_all(&dir);
}

/// S3：replace 以旧值匹配为前提（CAS）——匹配才替换；旧值不符返回 Conflict
/// 且不改文件；其他主机记录保留。
#[test]
fn known_hosts_replace_cas_requires_matching_old_value() {
    let dir = temp_dir("kh-cas");
    let path = dir.join("known_hosts");
    let kh = KnownHosts::new(&path);
    kh.record("target.example", 22, "SHA256:Old")
        .expect("record old target");
    kh.record("other.example", 22, "SHA256:Other")
        .expect("record other");

    let outcome = kh
        .replace("target.example", 22, "SHA256:Old", "SHA256:New")
        .expect("CAS replace with matching old value");
    assert_eq!(outcome, ReplaceOutcome::Replaced);
    assert_eq!(
        kh.lookup("target.example", 22)
            .expect("lookup")
            .as_deref(),
        Some("SHA256:New")
    );
    assert_eq!(
        kh.lookup("other.example", 22)
            .expect("lookup")
            .as_deref(),
        Some("SHA256:Other"),
        "other entries preserved"
    );

    // 旧值已不再匹配（例如另一连接已更新）：冲突，不写文件。
    let before = fs::read(&path).expect("read before conflict");
    let conflict = kh
        .replace("target.example", 22, "SHA256:Old", "SHA256:Newer")
        .expect("conflict reported");
    assert_eq!(conflict, ReplaceOutcome::Conflict);
    assert_eq!(
        fs::read(&path).expect("read after conflict"),
        before,
        "conflict must not rewrite the file"
    );
    assert_eq!(
        kh.lookup("target.example", 22)
            .expect("lookup")
            .as_deref(),
        Some("SHA256:New")
    );

    // 无记录同样视为冲突（CAS 前提不成立），不创建文件。
    let missing_path = dir.join("missing-target-known_hosts");
    let missing = KnownHosts::new(&missing_path)
        .replace("ghost.example", 22, "SHA256:Old", "SHA256:New")
        .expect("missing record is a conflict");
    assert_eq!(missing, ReplaceOutcome::Conflict);
    assert!(
        !missing_path.exists(),
        "conflict must not create known_hosts"
    );

    let _ = fs::remove_dir_all(&dir);
}

/// S3：forget 只移除目标记录并保留其他条目；无记录返回 false 且不重写文件。
#[test]
fn known_hosts_forget_removes_only_target_entry() {
    let dir = temp_dir("kh-forget");
    let path = dir.join("known_hosts");
    let kh = KnownHosts::new(&path);
    kh.record("a.example", 22, "SHA256:A")
        .expect("record a");
    kh.record("b.example", 22, "SHA256:B")
        .expect("record b");
    kh.record("c.example", 2200, "SHA256:C")
        .expect("record c");

    assert!(kh.forget("b.example", 22).expect("forget present"), "present entry removed");
    assert_eq!(kh.lookup("b.example", 22).expect("lookup"), None);
    assert_eq!(
        kh.lookup("a.example", 22).expect("lookup").as_deref(),
        Some("SHA256:A")
    );
    assert_eq!(
        kh.lookup("c.example", 2200).expect("lookup").as_deref(),
        Some("SHA256:C")
    );

    // 无记录：返回 false，文件字节不变（不产生无意义重写）。
    let before = fs::read(&path).expect("read before noop forget");
    assert!(!kh.forget("b.example", 22).expect("absent forget"), "absent entry reports false");
    assert_eq!(
        fs::read(&path).expect("read after noop forget"),
        before,
        "no-op forget must not rewrite the file"
    );

    let _ = fs::remove_dir_all(&dir);
}

/// S3：known_hosts 读改写以进程内锁串行化——并发记录不同主机不得互相覆盖丢失。
#[test]
fn known_hosts_concurrent_records_do_not_lose_entries() {
    let dir = temp_dir("kh-concurrent");
    let path = dir.join("known_hosts");

    let mut handles = Vec::new();
    for worker in 0..8 {
        let path = path.clone();
        handles.push(std::thread::spawn(move || {
            for item in 0..10 {
                let host = format!("worker-{worker}-{item}.example");
                KnownHosts::new(&path)
                    .record(&host, 22, &format!("SHA256:fp-{worker}-{item}"))
                    .expect("concurrent record");
            }
        }));
    }
    for handle in handles {
        handle.join().expect("worker join");
    }

    let entries = KnownHosts::new(&path).list().expect("list after concurrent writes");
    assert_eq!(entries.len(), 80, "every concurrent record is preserved");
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
#[ignore = "需要真实 SSH 主机：设置 TKTERMIAL_SSH_TEST_HOST/USER/PATH 后以 --ignored 运行"]
async fn changed_accept_then_auth_failure_keeps_record_and_audit() {
    let Some((host, port, user)) = base_env() else {
        eprintln!("TKTERMIAL_SSH_TEST_HOST/USER 未设置，跳过");
        return;
    };
    // 故意口令错误：握手阶段接受指纹变更后，认证必须失败。
    let password = std::env::var("TKTERMIAL_SSH_TEST_PATH").unwrap_or_default();
    let dir = temp_dir("changed-auth-fail");
    let kh_path = dir.join("known_hosts");
    let old = "SHA256:fake-old-fingerprint-auth-failure-case";
    KnownHosts::new(&kh_path)
        .record(&host, port, old)
        .expect("seed stale known_hosts");
    init_audit_logger();

    let prompt: HostKeyPrompt = Box::new(|_info: HostKeyPromptInfo| {
        Box::pin(async move { HostKeyDecision::Accept })
    });
    let confirm = HostKeyConfirm::prompted(kh_path.clone(), prompt);
    let cfg = SshConfig {
        host: host.clone(),
        port,
        username: user,
        auth: SshAuth::Password(Zeroizing::new(format!("{password}-definitely-wrong"))),
    };
    let result = connect_within_timeout(cfg, confirm).await;
    assert!(
        matches!(result, Err(SshError::Auth)),
        "wrong password after accepted host key change must yield Auth, got {result:?}"
    );

    // CAS 在握手阶段完成：即使认证失败，记录也已更新。
    let stored = KnownHosts::new(&kh_path)
        .lookup(&host, port)
        .expect("known_hosts readable")
        .expect("record present");
    assert_ne!(stored, old, "record replaced before authentication");
    assert!(stored.starts_with("SHA256:"), "stored fingerprint is SHA256");

    // 结果审计在 CAS 成功处写入，与认证结果无关。
    let logs = AUDIT_LOGS.lock().expect("audit log lock poisoned");
    assert!(
        logs.iter().any(|line| {
            line.contains("hostkey_changed_replaced")
                && line.contains(&format!("host={host}"))
                && line.contains(&format!("port={port}"))
        }),
        "replaced audit must exist after auth failure; captured: {logs:?}"
    );
    drop(logs);
    let _ = fs::remove_dir_all(&dir);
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
