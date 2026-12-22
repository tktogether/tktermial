//! 进程内 `russh::server` 回环 `SshExecClient::exec_bounded` 集成测试（零外部主机依赖）。

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use russh::server::{self, Auth, Msg, Session};
use russh::{Channel, ChannelId, ChannelOpenFailure, Sig};
use tokio::net::TcpListener;
use tokio::sync::{oneshot, Notify};
use zeroize::Zeroizing;

use tk_core::monitor::{parse_probe_output, ProbeParseOutcome};
use tk_core::ssh::{
    load_key, ExecError, HostKeyConfirm, SshAuth, SshConfig, SshSession,
};

const TEST_SERVER_KEY_PEM: &str = "-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW
QyNTUxOQAAACAwnedB3utybfIprRCAjKGNFtBXXztQjBDyXxYxB0XElwAAAKD+BYP+/gWD
/gAAAAtzc2gtZWQyNTUxOQAAACAwnedB3utybfIprRCAjKGNFtBXXztQjBDyXxYxB0XElw
AAAEDGBvjKcu/jYP46XwqmkBWRPOjmPSOsA+afrujg8l/E/zCd50He63Jt8imtEICMoY0W
0FdfO1CMEPJfFjEHRcSXAAAAGnRrdGVybWlhbC11bmVuY3J5cHRlZC10ZXN0AQID
-----END OPENSSH PRIVATE KEY-----";

const TEST_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone)]
enum ExecBehavior {
    Normal {
        stdout: Vec<u8>,
        stderr: Vec<u8>,
        exit_status: u32,
    },
    EmptySuccess,
    Oversized {
        size: usize,
    },
    Hang,
    RefuseExec,
    ExitSignal,
}

struct ExecServerState {
    reject_channel_open: AtomicBool,
    behavior: ExecBehavior,
    channel_closed: AtomicBool,
    channel_closed_notify: Notify,
}

impl ExecServerState {
    fn new(behavior: ExecBehavior) -> Arc<Self> {
        Arc::new(Self {
            reject_channel_open: AtomicBool::new(false),
            behavior,
            channel_closed: AtomicBool::new(false),
            channel_closed_notify: Notify::new(),
        })
    }

    fn reject_open(behavior: ExecBehavior) -> Arc<Self> {
        Arc::new(Self {
            reject_channel_open: AtomicBool::new(true),
            behavior,
            channel_closed: AtomicBool::new(false),
            channel_closed_notify: Notify::new(),
        })
    }

    async fn wait_for_close(&self) {
        if self.channel_closed.load(Ordering::Acquire) {
            return;
        }
        tokio::time::timeout(Duration::from_secs(2), self.channel_closed_notify.notified())
            .await
            .expect("server should observe channel close from client");
    }
}

struct ExecHandler {
    state: Arc<ExecServerState>,
}

impl server::Handler for ExecHandler {
    type Error = russh::Error;

    async fn auth_password(&mut self, _user: &str, _password: &str) -> Result<Auth, Self::Error> {
        Ok(Auth::Accept)
    }

    async fn auth_none(&mut self, _user: &str) -> Result<Auth, Self::Error> {
        Ok(Auth::Accept)
    }

    async fn channel_open_session(
        &mut self,
        _channel: Channel<Msg>,
        reply: server::ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        if self.state.reject_channel_open.load(Ordering::Acquire) {
            reply
                .reject(ChannelOpenFailure::AdministrativelyProhibited)
                .await;
            return Ok(());
        }
        reply.accept().await;
        Ok(())
    }

    async fn channel_close(
        &mut self,
        _channel: ChannelId,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.state.channel_closed.store(true, Ordering::Release);
        self.state.channel_closed_notify.notify_waiters();
        Ok(())
    }

    async fn exec_request(
        &mut self,
        channel: ChannelId,
        _data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        match &self.state.behavior {
            ExecBehavior::Normal {
                stdout,
                stderr,
                exit_status,
            } => {
                let _ = session.channel_success(channel);
                let _ = session.data(channel, stdout.clone());
                if !stderr.is_empty() {
                    let _ = session.extended_data(channel, 1, stderr.clone());
                }
                let _ = session.exit_status_request(channel, *exit_status);
                let _ = session.eof(channel);
                let _ = session.close(channel);
            }
            ExecBehavior::EmptySuccess => {
                let _ = session.channel_success(channel);
                let _ = session.exit_status_request(channel, 0);
                let _ = session.eof(channel);
                let _ = session.close(channel);
            }
            ExecBehavior::Oversized { size } => {
                let _ = session.channel_success(channel);
                let chunk = vec![b'A'; 32 * 1024];
                let mut sent = 0usize;
                while sent < *size {
                    let to_send = (*size - sent).min(chunk.len());
                    let _ = session.data(channel, chunk[..to_send].to_vec());
                    sent += to_send;
                }
            }
            ExecBehavior::Hang => {
                let _ = session.channel_success(channel);
                // 刻意不发送 EOF / Close，验证客户端超时并主动发送 close。
            }
            ExecBehavior::RefuseExec => {
                let _ = session.channel_failure(channel);
            }
            ExecBehavior::ExitSignal => {
                let _ = session.channel_success(channel);
                let _ = session.exit_signal_request(channel, Sig::KILL, false, "killed", "");
                let _ = session.eof(channel);
                let _ = session.close(channel);
            }
        }
        Ok(())
    }
}

async fn spawn_exec_server(state: Arc<ExecServerState>) -> (SocketAddr, oneshot::Sender<()>) {
    let key = load_key(TEST_SERVER_KEY_PEM.as_bytes(), None).expect("load test server key");
    let config = Arc::new(server::Config {
        keys: vec![key],
        auth_rejection_time: Duration::from_millis(0),
        ..Default::default()
    });
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .expect("bind loopback");
    let addr = listener.local_addr().expect("local addr");
    let (stop_tx, mut stop_rx) = oneshot::channel::<()>();

    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut stop_rx => break,
                accepted = listener.accept() => {
                    let Ok((stream, _)) = accepted else { break };
                    let cfg = Arc::clone(&config);
                    let handler = ExecHandler { state: Arc::clone(&state) };
                    tokio::spawn(async move {
                        let _ = server::run_stream(cfg, stream, handler).await;
                    });
                }
            }
        }
    });

    (addr, stop_tx)
}

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempKnownHosts(PathBuf);

impl TempKnownHosts {
    fn new() -> (Self, HostKeyConfirm) {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "tktermial-ssh-exec-test-{}-{nanos}-{seq}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let path = dir.join("known_hosts");
        (Self(dir), HostKeyConfirm::observe(path))
    }
}

impl Drop for TempKnownHosts {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn connect_client(addr: SocketAddr) -> (SshSession, TempKnownHosts) {
    let cfg = SshConfig {
        host: addr.ip().to_string(),
        port: addr.port(),
        username: "tester".into(),
        auth: SshAuth::Password(Zeroizing::new("secret".into())),
    };
    let (guard, confirm) = TempKnownHosts::new();
    let session = tokio::time::timeout(TEST_TIMEOUT, SshSession::connect(cfg, confirm))
        .await
        .expect("connect timeout")
        .expect("connect ok");
    (session, guard)
}

#[tokio::test]
async fn exec_bounded_returns_stdout_stderr_and_truncates_stderr() {
    let state = ExecServerState::new(ExecBehavior::Normal {
        stdout: b"hello monitor\n".to_vec(),
        stderr: vec![b'E'; 64],
        exit_status: 0,
    });
    let (addr, _stop) = spawn_exec_server(state).await;
    let (mut session, _kh) = connect_client(addr).await;
    let client = session.exec_client();

    let out = client
        .exec_bounded("echo hi", TEST_TIMEOUT, 1024, 16)
        .await
        .expect("exec ok");
    assert_eq!(out.stdout, b"hello monitor\n");
    assert_eq!(out.stderr.len(), 16);
    assert!(out.stderr_truncated);
    assert_eq!(out.exit_status, Some(0));
    assert_eq!(out.exit_signal, None);

    let _ = session.disconnect().await;
}

#[tokio::test]
async fn exec_bounded_success_with_empty_stdout_maps_to_unsupported_os() {
    let state = ExecServerState::new(ExecBehavior::EmptySuccess);
    let (addr, _stop) = spawn_exec_server(state).await;
    let (mut session, _kh) = connect_client(addr).await;
    let client = session.exec_client();

    let out = client
        .exec_bounded("true", TEST_TIMEOUT, 1024, 1024)
        .await
        .expect("empty success returns Ok");
    assert!(out.stdout.is_empty());
    assert_eq!(
        parse_probe_output(&out.stdout),
        ProbeParseOutcome::UnsupportedOs {
            os_label: None,
            detail: "empty exec output".into(),
        }
    );

    let _ = session.disconnect().await;
}

#[tokio::test]
async fn exec_bounded_stdout_limit_rejects_and_closes_channel() {
    let max_stdout = 256 * 1024;
    let state = ExecServerState::new(ExecBehavior::Oversized {
        size: max_stdout + 32 * 1024,
    });
    let (addr, _stop) = spawn_exec_server(Arc::clone(&state)).await;
    let (mut session, _kh) = connect_client(addr).await;
    let client = session.exec_client();

    let err = client
        .exec_bounded("yes", TEST_TIMEOUT, max_stdout, 1024)
        .await
        .expect_err("oversized stdout must fail");
    assert!(matches!(err, ExecError::OutputLimit));
    state.wait_for_close().await;

    let _ = session.disconnect().await;
}

#[tokio::test]
async fn exec_bounded_timeout_returns_timeout_and_closes_channel() {
    let state = ExecServerState::new(ExecBehavior::Hang);
    let (addr, _stop) = spawn_exec_server(Arc::clone(&state)).await;
    let (mut session, _kh) = connect_client(addr).await;
    let client = session.exec_client();

    let err = client
        .exec_bounded("sleep 30", Duration::from_millis(250), 1024, 1024)
        .await
        .expect_err("hanging exec must timeout");
    assert!(matches!(err, ExecError::Timeout));
    state.wait_for_close().await;

    let _ = session.disconnect().await;
}

#[tokio::test]
async fn exec_bounded_exec_failure_and_open_failure_return_rejected() {
    let refuse_state = ExecServerState::new(ExecBehavior::RefuseExec);
    let (addr1, _stop1) = spawn_exec_server(refuse_state).await;
    let (mut session1, _kh1) = connect_client(addr1).await;
    let err1 = session1
        .exec_client()
        .exec_bounded("nope", TEST_TIMEOUT, 1024, 1024)
        .await
        .expect_err("refused exec must fail");
    assert!(matches!(err1, ExecError::Rejected(_)));
    let _ = session1.disconnect().await;

    let open_fail_state = ExecServerState::reject_open(ExecBehavior::EmptySuccess);
    let (addr2, _stop2) = spawn_exec_server(open_fail_state).await;
    let (mut session2, _kh2) = connect_client(addr2).await;
    let err2 = session2
        .exec_client()
        .exec_bounded("nope", TEST_TIMEOUT, 1024, 1024)
        .await
        .expect_err("rejected channel open must fail");
    assert!(matches!(err2, ExecError::Rejected(_)));
    let _ = session2.disconnect().await;
}

#[tokio::test]
async fn exec_bounded_captures_exit_signal_and_handles_disconnect() {
    let state = ExecServerState::new(ExecBehavior::ExitSignal);
    let (addr, _stop) = spawn_exec_server(state).await;
    let (mut session, _kh) = connect_client(addr).await;
    let client = session.exec_client();

    let out = client
        .exec_bounded("killme", TEST_TIMEOUT, 1024, 1024)
        .await
        .expect("exit signal returns Ok");
    assert_eq!(out.exit_signal.as_deref(), Some("KILL"));

    session.disconnect().await.expect("disconnect ok");
    let err = client
        .exec_bounded("after", TEST_TIMEOUT, 1024, 1024)
        .await
        .expect_err("closed session must fail");
    assert!(matches!(err, ExecError::Closed));
}
