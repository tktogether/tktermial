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
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use tk_core::ssh::{HostKeyConfirm, SshAuth, SshConfig, SshError, SshSession, TransferFingerprint, source_fingerprint};

/// 续传指纹 IPC 线格式：`mtime_secs` 缺省/`null` 均反序列化为 `None`。
#[test]
fn transfer_fingerprint_serde_defaults_missing_mtime() {
    let fingerprint = TransferFingerprint {
        size: 42,
        mtime_secs: Some(1_700_000_000),
    };
    let json = serde_json::to_string(&fingerprint).expect("serialize fingerprint");
    assert_eq!(json, r#"{"size":42,"mtime_secs":1700000000}"#);

    let missing: TransferFingerprint =
        serde_json::from_str(r#"{"size":7}"#).expect("missing mtime defaults");
    assert_eq!(
        missing,
        TransferFingerprint {
            size: 7,
            mtime_secs: None,
        }
    );
    let null: TransferFingerprint =
        serde_json::from_str(r#"{"size":7,"mtime_secs":null}"#).expect("null mtime");
    assert_eq!(null, missing);
}

/// 1 MiB roundtrip 测试文件大小（M0 计划既定值）。
const ROUNDTRIP_SIZE: u64 = 1024 * 1024;

/// 续传集成测试的源文件大小与暂停点（M2a 计划既定值：1MiB、600KB）。
const RESUME_SIZE: u64 = 1024 * 1024;
const RESUME_OFFSET: u64 = 600 * 1024;

/// core 内 `CHUNK_SIZE` 的单块上限（256 KiB）：进度增量不得超过一个块。
const PROGRESS_CHUNK_LIMIT: u64 = 256 * 1024;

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
// 单测（离线）：本地源文件指纹
// ---------------------------------------------------------------------------

/// `source_fingerprint` 返回文件大小与修改时间秒数（续传凭据）。
#[test]
fn source_fingerprint_reports_size_and_mtime_secs() {
    let dir = temp_dir("fingerprint");
    let path = dir.join("source.bin");
    let content = b"tktermial resume fingerprint";
    std::fs::write(&path, content).expect("write source file");
    let expected_mtime = std::fs::metadata(&path)
        .expect("stat source file")
        .modified()
        .expect("source mtime")
        .duration_since(UNIX_EPOCH)
        .expect("mtime after the epoch")
        .as_secs();

    let fingerprint = source_fingerprint(&path).expect("source fingerprint");
    assert_eq!(fingerprint.size, content.len() as u64);
    assert_eq!(fingerprint.mtime_secs, Some(expected_mtime));

    let _ = std::fs::remove_dir_all(&dir);
}

/// 源文件不存在时透传 IO 错误类别（NotFound）。
#[test]
fn source_fingerprint_missing_file_is_io_not_found() {
    let dir = temp_dir("fingerprint-missing");
    let path = dir.join("absent.bin");
    let err = source_fingerprint(&path).expect_err("missing source must fail");
    assert_eq!(err.kind(), ErrorKind::NotFound);

    let _ = std::fs::remove_dir_all(&dir);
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

/// 断言进度回调按块增量汇报：每块为正且不超过单块上限，总和等于实际复制字节数。
fn assert_chunk_progress(events: &[u64], expected_total: u64) {
    assert_eq!(
        events.iter().sum::<u64>(),
        expected_total,
        "progress increments must add up to the bytes copied"
    );
    assert_eq!(
        events.is_empty(),
        expected_total == 0,
        "non-empty transfers must report at least one progress increment"
    );
    for &increment in events {
        assert!(increment > 0, "progress increments must be positive");
        assert!(
            increment <= PROGRESS_CHUNK_LIMIT,
            "progress increment {increment} exceeds one chunk ({PROGRESS_CHUNK_LIMIT} bytes)"
        );
    }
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

/// 断点续传闭环：上传与下载各在 600KB 处“中断”后续传，最终大小与 SHA256
/// 与源文件一致；同时覆盖 offset 0（含截断）、文件尾空续传与越界报错。
///
/// 单连接内完成两个方向，避免共享主机对短时间连续 SSH 连接的节流。
#[tokio::test]
#[ignore = "需要真实 SSH 主机：设置 TKTERMIAL_SSH_TEST_HOST/USER/PATH 或 /KEY 后以 --ignored 运行"]
async fn sftp_offset_resume_upload_and_download_sha256_match() {
    let Some(mut session) = connect_session().await else {
        return;
    };
    let sftp = session.sftp().await.expect("open sftp session");
    let local_dir = temp_dir("offset-resume");

    let mut content = vec![0u8; RESUME_SIZE as usize];
    fill_random(&mut content);
    let src = local_dir.join("source-1mib.bin");
    std::fs::write(&src, &content).expect("write local source");

    let pid = std::process::id();
    let upload_part_path =
        remote_path(&format!("tktermial-sftp-test-{pid}-resume-upload.bin.part"));
    let upload_part = upload_part_path.to_str().expect("utf-8 remote part path");

    // 模拟上传在 600KB 处中断：以 offset 0 写入 600KB 前缀（等价于暂停时的 .part）。
    let prefix = local_dir.join("prefix-600k.bin");
    std::fs::write(&prefix, &content[..RESUME_OFFSET as usize]).expect("write local prefix");
    let seed_events = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&seed_events);
    let seeded_bytes = sftp
        .upload_offset(&prefix, upload_part, 0, None, move |increment| {
            sink.lock().expect("progress mutex").push(increment);
        })
        .await
        .expect("seed partial upload part");
    assert_eq!(
        seeded_bytes, RESUME_OFFSET,
        "offset 0 upload must copy the whole prefix file"
    );
    {
        let events = seed_events.lock().expect("progress mutex").clone();
        assert!(!events.is_empty(), "offset 0 upload must report progress");
        assert_chunk_progress(&events, RESUME_OFFSET);
    }
    let seeded = sftp
        .stat(upload_part)
        .await
        .expect("stat seeded part")
        .expect("seeded part must exist");
    assert_eq!(
        seeded.size, RESUME_OFFSET,
        "seeded part must hold the paused prefix"
    );

    // 从 600KB 续传上传，进度按块增量回调。
    let upload_events = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&upload_events);
    let resumed = sftp
        .upload_offset(&src, upload_part, RESUME_OFFSET, None, move |increment| {
            sink.lock().expect("progress mutex").push(increment);
        })
        .await
        .expect("resume upload from offset");
    assert_eq!(
        resumed,
        RESUME_SIZE - RESUME_OFFSET,
        "resume must copy only the remaining bytes"
    );
    {
        let events = upload_events.lock().expect("progress mutex").clone();
        assert!(
            !events.is_empty(),
            "resumed upload must report chunk progress"
        );
        assert_chunk_progress(&events, RESUME_SIZE - RESUME_OFFSET);
    }

    let completed = sftp
        .stat(upload_part)
        .await
        .expect("stat completed part")
        .expect("completed part must exist");
    assert_eq!(
        completed.size, RESUME_SIZE,
        "resumed upload must reach the full source size"
    );
    let uploaded_copy = local_dir.join("uploaded-full.bin");
    sftp.download(&upload_part_path, &uploaded_copy)
        .await
        .expect("download completed part");
    assert_eq!(
        sha256_of(&src),
        sha256_of(&uploaded_copy),
        "resumed upload content must match the source byte for byte"
    );

    // 文件尾（offset == 源大小）是合法空续传，且不触发进度回调。
    let noop_events = Arc::new(AtomicU64::new(0));
    let sink = Arc::clone(&noop_events);
    let noop = sftp
        .upload_offset(&src, upload_part, RESUME_SIZE, None, move |increment| {
            sink.fetch_add(increment, Ordering::SeqCst);
        })
        .await
        .expect("upload resume at EOF");
    assert_eq!(noop, 0, "EOF resume must copy no bytes");
    assert_eq!(
        noop_events.load(Ordering::SeqCst),
        0,
        "EOF resume must not report progress"
    );

    // 越界（offset > 源大小）必须报错。
    match sftp
        .upload_offset(&src, upload_part, RESUME_SIZE + 1, None, |_| {})
        .await
    {
        Err(SshError::Io(io)) => assert_eq!(io.kind(), ErrorKind::InvalidInput),
        other => panic!("upload offset past source size must be Io(InvalidInput), got {other:?}"),
    }

    // offset 0 边界（小文件）：本地既有 .part 更长，必须被截断为远端源大小。
    let small_remote_path = remote_path(&format!("tktermial-sftp-test-{pid}-offset0.bin"));
    let small_src = local_dir.join("small-64k.bin");
    std::fs::write(&small_src, &content[..64 * 1024]).expect("write small source");
    sftp.upload(&small_src, &small_remote_path)
        .await
        .expect("upload small source");
    let small_remote = small_remote_path.to_str().expect("utf-8 small remote path");
    let small_part = local_dir.join("small-offset0.part");
    std::fs::write(&small_part, vec![0xAAu8; 64 * 1024 + 4096]).expect("seed stale small part");
    let small_events = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&small_events);
    let small = sftp
        .download_offset(small_remote, &small_part, 0, None, move |increment| {
            sink.lock().expect("progress mutex").push(increment);
        })
        .await
        .expect("download from offset 0");
    assert_eq!(small, 64 * 1024, "offset 0 download must copy the source");
    {
        let events = small_events.lock().expect("progress mutex").clone();
        assert!(!events.is_empty(), "offset 0 download must report progress");
        assert_chunk_progress(&events, 64 * 1024);
    }
    assert_eq!(
        std::fs::metadata(&small_part)
            .expect("stat small part")
            .len(),
        64 * 1024,
        "offset 0 download must truncate the stale local part"
    );
    assert_eq!(
        sha256_of(&small_src),
        sha256_of(&small_part),
        "offset 0 download content must match the source byte for byte"
    );
    sftp.remove_file(&small_remote_path)
        .await
        .expect("cleanup small remote source");

    // ---- 下载方向：本地 .part 预置 600KB 前缀后从 offset 续写。 ----
    let download_src_path = remote_path(&format!("tktermial-sftp-test-{pid}-resume-download.bin"));
    let download_src = download_src_path
        .to_str()
        .expect("utf-8 remote source path");
    sftp.upload(&src, &download_src_path)
        .await
        .expect("upload download source");

    let local_part = local_dir.join("download-resume.part");
    std::fs::write(&local_part, &content[..RESUME_OFFSET as usize]).expect("seed local part");

    let download_events = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&download_events);
    let resumed = sftp
        .download_offset(download_src, &local_part, RESUME_OFFSET, None, move |increment| {
            sink.lock().expect("progress mutex").push(increment);
        })
        .await
        .expect("resume download from offset");
    assert_eq!(
        resumed,
        RESUME_SIZE - RESUME_OFFSET,
        "download resume must copy only the remaining bytes"
    );
    {
        let events = download_events.lock().expect("progress mutex").clone();
        assert!(
            !events.is_empty(),
            "resumed download must report chunk progress"
        );
        assert_chunk_progress(&events, RESUME_SIZE - RESUME_OFFSET);
    }
    assert_eq!(
        std::fs::metadata(&local_part)
            .expect("stat local part")
            .len(),
        RESUME_SIZE,
        "resumed download must reach the full source size"
    );
    assert_eq!(
        sha256_of(&src),
        sha256_of(&local_part),
        "resumed download content must match the source byte for byte"
    );

    // 文件尾空续传与越界报错（下载同构）。
    let eof = sftp
        .download_offset(download_src, &local_part, RESUME_SIZE, None, |_| {})
        .await
        .expect("download resume at EOF");
    assert_eq!(eof, 0, "EOF resume must copy no bytes");
    match sftp
        .download_offset(download_src, &local_part, RESUME_SIZE + 1, None, |_| {})
        .await
    {
        Err(SshError::Io(io)) => assert_eq!(io.kind(), ErrorKind::InvalidInput),
        other => panic!("download offset past source size must be Io(InvalidInput), got {other:?}"),
    }

    sftp.remove_file(&upload_part_path)
        .await
        .expect("cleanup remote upload part");
    sftp.remove_file(&download_src_path)
        .await
        .expect("cleanup remote download source");
    sftp.close().await.expect("close sftp session");
    session.disconnect().await.expect("disconnect");
    let _ = std::fs::remove_dir_all(&local_dir);
}
