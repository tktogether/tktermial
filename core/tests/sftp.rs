//! sftp 模块测试。
//!
//! 单测（离线）：russh-sftp 错误到 [`SshError`] 的分类映射
//! （远端状态码 → 本地 IO 语义，传输/协议异常 → 连接族）。
//! 集成测试（`#[ignore]`）：依赖真实 SSH 主机（本机无 sshd），环境变量与
//! `tests/ssh.rs` 一致——`TKTERMIAL_SSH_TEST_HOST`（主机）、
//! `TKTERMIAL_SSH_TEST_USER`（用户名）、`TKTERMIAL_SSH_TEST_PORT`（可选，默认 22）、
//! 口令认证 `TKTERMIAL_SSH_TEST_PATH` 或密钥认证 `TKTERMIAL_SSH_TEST_KEY`
//! （私钥 PEM 文件路径）+ 可选 `TKTERMIAL_SSH_TEST_KEY_PASSPHRASE`（私钥口令）、
//! 可选 `TKTERMIAL_SSH_TEST_REMOTE_DIR`（远端测试目录，默认远端家目录）。
//! 环境变量齐备时以 `cargo test -p core --test sftp -- --ignored` 运行。

use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use tk_core::ssh::{HostKeyConfirm, SshAuth, SshConfig, SshError, SshSession};

/// 1 MiB roundtrip 测试文件大小（M0 计划既定值）。
const ROUNDTRIP_SIZE: u64 = 1024 * 1024;

// ---------------------------------------------------------------------------
// 单测（离线）：russh-sftp 错误分类映射
// ---------------------------------------------------------------------------

/// 构造一条 russh-sftp 远端状态错误。
fn status_error(status_code: russh_sftp::protocol::StatusCode, message: &str) -> SshError {
    russh_sftp::client::error::Error::Status(russh_sftp::protocol::Status {
        id: 0,
        status_code,
        error_message: message.to_owned(),
        language_tag: "en".to_owned(),
    })
    .into()
}

#[test]
fn sftp_status_no_such_file_classifies_as_io_not_found() {
    let err = status_error(russh_sftp::protocol::StatusCode::NoSuchFile, "no such file");
    match err {
        SshError::Io(io) => assert_eq!(io.kind(), ErrorKind::NotFound),
        other => panic!("NoSuchFile must map to SshError::Io(NotFound), got {other:?}"),
    }
}

#[test]
fn sftp_status_permission_denied_classifies_as_io_permission_denied() {
    let err = status_error(
        russh_sftp::protocol::StatusCode::PermissionDenied,
        "permission denied",
    );
    match err {
        SshError::Io(io) => assert_eq!(io.kind(), ErrorKind::PermissionDenied),
        other => panic!("PermissionDenied must map to SshError::Io(PermissionDenied), got {other:?}"),
    }
}

#[test]
fn sftp_status_failure_classifies_as_connect() {
    let err = status_error(russh_sftp::protocol::StatusCode::Failure, "generic failure");
    assert!(
        matches!(err, SshError::Connect(_)),
        "generic remote status must classify into the connect family, got {err:?}"
    );
}

#[test]
fn sftp_transport_timeout_classifies_as_connect() {
    let err: SshError = russh_sftp::client::error::Error::Timeout.into();
    assert!(
        matches!(err, SshError::Connect(_)),
        "transport timeout must classify into the connect family, got {err:?}"
    );
}

#[test]
fn sftp_unexpected_packet_classifies_as_connect() {
    let err: SshError = russh_sftp::client::error::Error::UnexpectedPacket.into();
    assert!(
        matches!(err, SshError::Connect(_)),
        "protocol anomaly must classify into the connect family, got {err:?}"
    );
}

// ---------------------------------------------------------------------------
// 集成测试辅助（与 tests/ssh.rs 同一套环境变量约定）
// ---------------------------------------------------------------------------

/// 在系统临时目录下创建一次性的独立目录，测试之间互不影响。
fn temp_dir(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system clock before epoch")
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "tktermial-sftp-test-{}-{}-{}",
        label,
        std::process::id(),
        nanos
    ));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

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

/// 口令与密钥任一可用即可，与 tests/ssh.rs 的取材顺序一致。
fn auth_from_env() -> Option<SshAuth> {
    if let Ok(password) = std::env::var("TKTERMIAL_SSH_TEST_PATH") {
        return Some(SshAuth::Password(Zeroizing::new(password)));
    }
    let key_path = std::env::var("TKTERMIAL_SSH_TEST_KEY").ok()?;
    let pem = std::fs::read_to_string(Path::new(&key_path)).expect("read private key file");
    Some(SshAuth::Key {
        pem: Zeroizing::new(pem.into_bytes()),
        passphrase: std::env::var("TKTERMIAL_SSH_TEST_KEY_PASSPHRASE")
            .ok()
            .map(Zeroizing::new),
    })
}

/// 30 秒超时包裹的 connect，避免不可达主机让测试长时间挂起。
async fn connect_within_timeout(cfg: SshConfig) -> Result<SshSession, SshError> {
    tokio::time::timeout(Duration::from_secs(30), SshSession::connect(cfg, host_key_confirm()))
        .await
        .unwrap_or_else(|_| panic!("ssh connect exceeded 30s"))
}

/// known_hosts 写入一次性临时文件（TOFU 自动确认）。
fn host_key_confirm() -> HostKeyConfirm {
    let dir = temp_dir("known-hosts");
    HostKeyConfirm::auto(dir.join("known_hosts"))
}

/// 集成测试远端路径：可选目录前缀 + 带进程/时间戳的独占文件名。
fn remote_path(name: &str) -> PathBuf {
    match std::env::var("TKTERMIAL_SSH_TEST_REMOTE_DIR") {
        Ok(dir) if !dir.is_empty() => Path::new(&dir).join(name),
        _ => PathBuf::from(name),
    }
}

/// xorshift64 填充伪随机内容（无第三方随机依赖；仅用于传输内容不可压缩）。
fn fill_random(buf: &mut [u8]) {
    let mut state = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system clock before epoch")
        .as_nanos() as u64
        | 1;
    for chunk in buf.chunks_mut(8) {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        let bytes = state.to_le_bytes();
        let take = chunk.len().min(bytes.len());
        chunk[..take].copy_from_slice(&bytes[..take]);
    }
}

/// 流式计算本地文件 SHA-256。
fn sha256_of(path: &Path) -> String {
    let mut file = std::fs::File::open(path).expect("open file for hashing");
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        use std::io::Read;
        let n = file.read(&mut buf).expect("read file for hashing");
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest.iter() {
        use std::fmt::Write as _;
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

/// 集成测试建立会话（主机 + 认证材料任一缺失时打印说明并跳过）。
async fn connect_session() -> Option<SshSession> {
    let Some((host, port, user)) = base_env() else {
        eprintln!("TKTERMIAL_SSH_TEST_HOST/USER 未设置，跳过");
        return None;
    };
    let Some(auth) = auth_from_env() else {
        eprintln!("TKTERMIAL_SSH_TEST_PATH/KEY 均未设置，跳过");
        return None;
    };
    let cfg = SshConfig {
        host,
        port,
        username: user,
        auth,
    };
    let session = connect_within_timeout(cfg).await.expect("connect");
    Some(session)
}

// ---------------------------------------------------------------------------
// 集成测试（#[ignore]）：需要真实 SSH 主机
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "需要真实 SSH 主机：设置 TKTERMIAL_SSH_TEST_HOST/USER/PATH 或 /KEY 后以 --ignored 运行"]
async fn sftp_roundtrip_1mb_sha256_matches() {
    let Some(mut session) = connect_session().await else {
        return;
    };

    let local_dir = temp_dir("roundtrip");
    let local_src = local_dir.join("payload-1mib.bin");
    let mut content = vec![0u8; ROUNDTRIP_SIZE as usize];
    fill_random(&mut content);
    std::fs::write(&local_src, &content).expect("write local payload");

    let sftp = session.sftp().await.expect("open sftp session");

    let remote = remote_path(&format!(
        "tktermial-sftp-test-{}-roundtrip.bin",
        std::process::id()
    ));
    let uploaded = sftp.upload(&local_src, &remote).await.expect("upload");
    assert_eq!(
        uploaded, ROUNDTRIP_SIZE,
        "upload must report the full byte count"
    );

    let local_dst = local_dir.join("received-1mib.bin");
    let downloaded = sftp.download(&remote, &local_dst).await.expect("download");
    assert_eq!(
        downloaded, ROUNDTRIP_SIZE,
        "download must report the full byte count"
    );

    assert_eq!(
        sha256_of(&local_src),
        sha256_of(&local_dst),
        "roundtrip content must match byte for byte"
    );

    sftp.remove_file(&remote).await.expect("cleanup remote file");
    sftp.close().await.expect("close sftp session");
    session.disconnect().await.expect("disconnect");
    let _ = std::fs::remove_dir_all(&local_dir);
}

#[tokio::test]
#[ignore = "需要真实 SSH 主机：设置 TKTERMIAL_SSH_TEST_HOST/USER/PATH 或 /KEY 后以 --ignored 运行"]
async fn sftp_upload_missing_local_reports_io_not_found() {
    let Some(mut session) = connect_session().await else {
        return;
    };
    let sftp = session.sftp().await.expect("open sftp session");

    let local_dir = temp_dir("missing-local");
    let missing = local_dir.join("definitely-absent.bin");
    let remote = remote_path(&format!(
        "tktermial-sftp-test-{}-missing-local.bin",
        std::process::id()
    ));
    let result = sftp.upload(&missing, &remote).await;
    match result {
        Err(SshError::Io(io)) => assert_eq!(io.kind(), ErrorKind::NotFound),
        other => panic!("missing local file must yield Io(NotFound), got {other:?}"),
    }

    sftp.close().await.expect("close sftp session");
    session.disconnect().await.expect("disconnect");
    let _ = std::fs::remove_dir_all(&local_dir);
}

#[tokio::test]
#[ignore = "需要真实 SSH 主机：设置 TKTERMIAL_SSH_TEST_HOST/USER/PATH 或 /KEY 后以 --ignored 运行"]
async fn sftp_download_missing_remote_reports_io_not_found() {
    let Some(mut session) = connect_session().await else {
        return;
    };
    let sftp = session.sftp().await.expect("open sftp session");

    let local_dir = temp_dir("missing-remote");
    let remote = remote_path(&format!(
        "tktermial-sftp-test-{}-absent-{}.bin",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock before epoch")
            .as_nanos()
    ));
    let local_dst = local_dir.join("should-not-exist.bin");
    let result = sftp.download(&remote, &local_dst).await;
    match result {
        Err(SshError::Io(io)) => assert_eq!(io.kind(), ErrorKind::NotFound),
        other => panic!("missing remote file must yield Io(NotFound), got {other:?}"),
    }

    sftp.close().await.expect("close sftp session");
    session.disconnect().await.expect("disconnect");
    let _ = std::fs::remove_dir_all(&local_dir);
}
