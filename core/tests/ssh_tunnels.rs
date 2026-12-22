//! 进程内 `russh::server` 回环 SSH 隧道原语与 fail-closed 回调集成测试（零外部主机依赖）。

use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, Once};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use russh::server::{self, Auth, Msg, Session};
use russh::{Channel, ChannelOpenFailure};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, oneshot};
use zeroize::Zeroizing;

use tk_core::ssh::{
    load_key, ForwardedTcpIpCallback, ForwardedTcpIpRegistry, ForwardedTcpIpRequest,
    HostKeyConfirm, SshAuth, SshConfig, SshError, SshSession, SshTunnelClient,
};

/// 进程内回环 SSH 测试服务端私钥（ed25519，仅用于测试）。
const TEST_SERVER_KEY_PEM: &str = "-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW
QyNTUxOQAAACAwnedB3utybfIprRCAjKGNFtBXXztQjBDyXxYxB0XElwAAAKD+BYP+/gWD
/gAAAAtzc2gtZWQyNTUxOQAAACAwnedB3utybfIprRCAjKGNFtBXXztQjBDyXxYxB0XElw
AAAEDGBvjKcu/jYP46XwqmkBWRPOjmPSOsA+afrujg8l/E/zCd50He63Jt8imtEICMoY0W
0FdfO1CMEPJfFjEHRcSXAAAAGnRrdGVybWlhbC11bmVuY3J5cHRlZC10ZXN0AQID
-----END OPENSSH PRIVATE KEY-----";

const TEST_TIMEOUT: Duration = Duration::from_secs(10);

struct WarnCaptureLogger;

static WARN_LOGGER: WarnCaptureLogger = WarnCaptureLogger;
static WARN_LOGS: Mutex<Vec<String>> = Mutex::new(Vec::new());
static WARN_LOGGER_INIT: Once = Once::new();

impl log::Log for WarnCaptureLogger {
    fn enabled(&self, metadata: &log::Metadata<'_>) -> bool {
        metadata.level() <= log::Level::Warn
    }

    fn log(&self, record: &log::Record<'_>) {
        if record.level() == log::Level::Warn {
            WARN_LOGS
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(record.args().to_string());
        }
    }

    fn flush(&self) {}
}

fn init_warn_logger() {
    WARN_LOGGER_INIT.call_once(|| {
        let _ = log::set_logger(&WARN_LOGGER);
        log::set_max_level(log::LevelFilter::Warn);
    });
}

fn take_warn_logs_matching(needle: &str) -> Vec<String> {
    let mut guard = WARN_LOGS.lock().unwrap_or_else(|e| e.into_inner());
    let matched = guard
        .iter()
        .filter(|line| line.contains(needle))
        .cloned()
        .collect();
    guard.retain(|line| !line.contains(needle));
    matched
}

struct ServerState {
    allow_forward: AtomicBool,
    allow_cancel: AtomicBool,
    assigned_port: AtomicU32,
    direct_tcpip_requests: Mutex<Vec<(String, u32, String, u32)>>,
    forward_requests: Mutex<Vec<(String, u32)>>,
    cancel_requests: Mutex<Vec<(String, u32)>>,
    handle_tx: Mutex<Option<oneshot::Sender<server::Handle>>>,
}

impl ServerState {
    fn new(handle_tx: oneshot::Sender<server::Handle>) -> Arc<Self> {
        Arc::new(Self {
            allow_forward: AtomicBool::new(true),
            allow_cancel: AtomicBool::new(true),
            assigned_port: AtomicU32::new(41234),
            direct_tcpip_requests: Mutex::new(Vec::new()),
            forward_requests: Mutex::new(Vec::new()),
            cancel_requests: Mutex::new(Vec::new()),
            handle_tx: Mutex::new(Some(handle_tx)),
        })
    }
}

struct LoopbackHandler {
    state: Arc<ServerState>,
}

impl server::Handler for LoopbackHandler {
    type Error = russh::Error;

    async fn auth_password(&mut self, _user: &str, _password: &str) -> Result<Auth, Self::Error> {
        Ok(Auth::Accept)
    }

    async fn auth_none(&mut self, _user: &str) -> Result<Auth, Self::Error> {
        Ok(Auth::Accept)
    }

    async fn auth_succeeded(&mut self, session: &mut Session) -> Result<(), Self::Error> {
        if let Some(tx) = self
            .state
            .handle_tx
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            let _ = tx.send(session.handle());
        }
        Ok(())
    }

    async fn channel_open_direct_tcpip(
        &mut self,
        channel: Channel<Msg>,
        host_to_connect: &str,
        port_to_connect: u32,
        originator_address: &str,
        originator_port: u32,
        reply: server::ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.state
            .direct_tcpip_requests
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push((
                host_to_connect.to_string(),
                port_to_connect,
                originator_address.to_string(),
                originator_port,
            ));
        reply.accept().await;
        tokio::spawn(async move {
            let mut stream = channel.into_stream();
            let mut buf = [0u8; 4096];
            loop {
                match stream.read(&mut buf).await {
                    Ok(0) => {
                        let _ = stream.shutdown().await;
                        break;
                    }
                    Ok(n) => {
                        if stream.write_all(&buf[..n]).await.is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        });
        Ok(())
    }

    async fn tcpip_forward(
        &mut self,
        address: &str,
        port: &mut u32,
        _session: &mut Session,
    ) -> Result<bool, Self::Error> {
        self.state
            .forward_requests
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push((address.to_string(), *port));
        if !self.state.allow_forward.load(Ordering::SeqCst) {
            return Ok(false);
        }
        if *port == 0 {
            *port = self.state.assigned_port.load(Ordering::SeqCst);
        }
        Ok(true)
    }

    async fn cancel_tcpip_forward(
        &mut self,
        address: &str,
        port: u32,
        _session: &mut Session,
    ) -> Result<bool, Self::Error> {
        self.state
            .cancel_requests
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push((address.to_string(), port));
        Ok(self.state.allow_cancel.load(Ordering::SeqCst))
    }
}

struct TestServer {
    addr: SocketAddr,
    state: Arc<ServerState>,
    handle_rx: oneshot::Receiver<server::Handle>,
    raw_handle_rx: oneshot::Receiver<server::Handle>,
    task: tokio::task::JoinHandle<()>,
}

impl TestServer {
    async fn start() -> Self {
        let key = load_key(TEST_SERVER_KEY_PEM.as_bytes(), None).expect("load test server key");
        let config = Arc::new(server::Config {
            keys: vec![key],
            auth_rejection_time: Duration::from_millis(10),
            nodelay: true,
            ..server::Config::default()
        });
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("bind loopback ssh server");
        let addr = listener.local_addr().expect("local addr");
        let (handle_tx, handle_rx) = oneshot::channel();
        let (raw_handle_tx, raw_handle_rx) = oneshot::channel();
        let state = ServerState::new(handle_tx);
        let server_state = Arc::clone(&state);

        let task = tokio::spawn(async move {
            let Ok((socket, _peer)) = listener.accept().await else {
                return;
            };
            let handler = LoopbackHandler {
                state: server_state,
            };
            let Ok(running) = server::run_stream(config, socket, handler).await else {
                return;
            };
            let _ = raw_handle_tx.send(running.handle());
            let _ = running.await;
        });

        Self {
            addr,
            state,
            handle_rx,
            raw_handle_rx,
            task,
        }
    }

    async fn server_handle(&mut self) -> server::Handle {
        tokio::time::timeout(TEST_TIMEOUT, &mut self.handle_rx)
            .await
            .expect("wait for auth_succeeded handle timeout")
            .expect("server handle channel closed")
    }

    async fn raw_server_handle(&mut self) -> server::Handle {
        tokio::time::timeout(TEST_TIMEOUT, &mut self.raw_handle_rx)
            .await
            .expect("wait for raw server handle timeout")
            .expect("raw server handle channel closed")
    }

    fn shutdown(self) {
        self.task.abort();
    }
}

fn temp_known_hosts(label: &str) -> (std::path::PathBuf, HostKeyConfirm) {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "tktermial-tunnel-test-{label}-{}-{nanos}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    let path = dir.join("known_hosts");
    let confirm = HostKeyConfirm::observe(path);
    (dir, confirm)
}

fn test_config(addr: SocketAddr) -> SshConfig {
    SshConfig {
        host: String::from("127.0.0.1"),
        port: addr.port(),
        username: String::from("tester"),
        auth: SshAuth::Password(Zeroizing::new(String::from("test-pass"))),
    }
}

async fn connect_client(addr: SocketAddr, label: &str) -> (SshSession, SshTunnelClient, std::path::PathBuf) {
    let (dir, confirm) = temp_known_hosts(label);
    let session = tokio::time::timeout(TEST_TIMEOUT, SshSession::connect(test_config(addr), confirm))
        .await
        .expect("connect timeout")
        .expect("connect succeeds");
    let client = session.tunnel_client();
    (session, client, dir)
}

#[tokio::test]
async fn direct_tcpip_roundtrips_bytes_and_half_closes_eof_with_trimmed_hosts() {
    let server = TestServer::start().await;
    let (mut session, client, dir) = connect_client(server.addr, "direct-tcpip").await;

    let mut stream = tokio::time::timeout(
        TEST_TIMEOUT,
        client.open_direct_tcpip("  127.0.0.1  ", 8080, "  127.0.0.1  ", 54321),
    )
    .await
    .expect("open_direct_tcpip timeout")
    .expect("open_direct_tcpip succeeds");

    // 验证发送前已执行 trim 归一化。
    let recorded = server
        .state
        .direct_tcpip_requests
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    assert_eq!(
        recorded,
        vec![(
            String::from("127.0.0.1"),
            8080,
            String::from("127.0.0.1"),
            54321
        )]
    );

    let payload = b"hello-direct-tcpip-roundtrip";
    stream.write_all(payload).await.expect("write payload");
    let mut echoed = vec![0u8; payload.len()];
    tokio::time::timeout(TEST_TIMEOUT, stream.read_exact(&mut echoed))
        .await
        .expect("echo timeout")
        .expect("echo read");
    assert_eq!(&echoed, payload);

    // 半关闭 EOF：客户端 shutdown 触发服务端 EOF，服务端随后回发 EOF。
    stream.shutdown().await.expect("shutdown sends EOF");
    let mut tail = Vec::new();
    let read_n = tokio::time::timeout(TEST_TIMEOUT, stream.read_to_end(&mut tail))
        .await
        .expect("read eof timeout")
        .expect("read eof");
    assert_eq!(read_n, 0);
    assert!(tail.is_empty());

    session.disconnect().await.expect("disconnect");
    let _ = std::fs::remove_dir_all(&dir);
    server.shutdown();
}

#[tokio::test]
async fn tcpip_forward_fixed_port_zero_port_cancel_and_server_denied() {
    let server = TestServer::start().await;
    let (mut session, client, dir) = connect_client(server.addr, "tcpip-forward").await;

    // 固定端口 > 0：返回实际绑定的端口。
    let fixed = tokio::time::timeout(TEST_TIMEOUT, client.tcpip_forward(" 127.0.0.1 ", 9001))
        .await
        .expect("fixed forward timeout")
        .expect("fixed forward succeeds");
    assert_eq!(fixed, 9001);

    // 端口 0：返回服务器分配的端口。
    let assigned = tokio::time::timeout(TEST_TIMEOUT, client.tcpip_forward(" 0.0.0.0 ", 0))
        .await
        .expect("dynamic forward timeout")
        .expect("dynamic forward succeeds");
    assert_eq!(assigned, 41234);

    // cancel_tcpip_forward 成功并执行 trim。
    tokio::time::timeout(TEST_TIMEOUT, client.cancel_tcpip_forward(" 127.0.0.1 ", 9001))
        .await
        .expect("cancel timeout")
        .expect("cancel succeeds");

    let forward_reqs = server
        .state
        .forward_requests
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    assert_eq!(
        forward_reqs,
        vec![
            (String::from("127.0.0.1"), 9001),
            (String::from("0.0.0.0"), 0),
        ]
    );
    let cancel_reqs = server
        .state
        .cancel_requests
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    assert_eq!(cancel_reqs, vec![(String::from("127.0.0.1"), 9001)]);

    // 服务端对 bind_port=0 返回非法端口（0 或 > u16::MAX）必须返回 Err。
    for bad_assigned in [0u32, 70_000u32] {
        server
            .state
            .assigned_port
            .store(bad_assigned, Ordering::SeqCst);
        let invalid = tokio::time::timeout(TEST_TIMEOUT, client.tcpip_forward("0.0.0.0", 0))
            .await
            .expect("invalid assigned port timeout");
        assert!(
            matches!(invalid, Err(SshError::Connect(_))),
            "assigned port {bad_assigned} must return Err, got {invalid:?}"
        );
    }

    // 服务端拒绝 tcpip_forward 必须返回 Err，不得静默成功。
    server.state.allow_forward.store(false, Ordering::SeqCst);
    let denied = tokio::time::timeout(TEST_TIMEOUT, client.tcpip_forward("127.0.0.1", 9002))
        .await
        .expect("denied forward timeout");
    assert!(
        matches!(denied, Err(SshError::Connect(_))),
        "denied tcpip_forward must return Err, got {denied:?}"
    );

    // 服务端拒绝 cancel_tcpip_forward 也必须返回 Err。
    server.state.allow_cancel.store(false, Ordering::SeqCst);
    let cancel_denied =
        tokio::time::timeout(TEST_TIMEOUT, client.cancel_tcpip_forward("0.0.0.0", 41234))
            .await
            .expect("denied cancel timeout");
    assert!(
        matches!(cancel_denied, Err(SshError::Connect(_))),
        "denied cancel_tcpip_forward must return Err, got {cancel_denied:?}"
    );

    session.disconnect().await.expect("disconnect");
    let _ = std::fs::remove_dir_all(&dir);
    server.shutdown();
}

#[tokio::test]
async fn unsolicited_server_channels_are_all_rejected_fail_closed() {
    init_warn_logger();
    let tcpip_marker = "fail-closed-unsolicited.invalid";
    let oversz_marker = "fail-closed-oversized.invalid";
    let stream_marker = "/tmp/fail-closed-unsolicited.sock";
    let direct_tcpip_marker = "fail-closed-direct-tcpip.invalid";
    let direct_stream_marker = "/tmp/fail-closed-direct.sock";
    let x11_marker = "fail-closed-x11.invalid";
    for m in [
        tcpip_marker,
        oversz_marker,
        stream_marker,
        direct_tcpip_marker,
        direct_stream_marker,
        x11_marker,
    ] {
        let _ = take_warn_logs_matching(m);
    }

    let mut server = TestServer::start().await;
    let (mut session, client, dir) = connect_client(server.addr, "fail-closed").await;
    let server_handle = server.server_handle().await;
    assert!(!client.is_closed());

    // 1. 未注册 forwarded-tcpip → AdministrativelyProhibited。
    let err = tokio::time::timeout(
        TEST_TIMEOUT,
        server_handle.channel_open_forwarded_tcpip(tcpip_marker, 8080, "10.0.0.9", 50000),
    )
    .await
    .expect("unsolicited forwarded-tcpip timeout")
    .expect_err("unsolicited forwarded-tcpip must be rejected");
    assert!(
        matches!(
            err,
            russh::Error::ChannelOpenFailure(ChannelOpenFailure::AdministrativelyProhibited)
        ),
        "expected AdministrativelyProhibited, got {err:?}"
    );

    // 2. 端口越界 (> u16::MAX) forwarded-tcpip → AdministrativelyProhibited。
    let err = tokio::time::timeout(
        TEST_TIMEOUT,
        server_handle.channel_open_forwarded_tcpip(oversz_marker, 70_000, "10.0.0.9", 50001),
    )
    .await
    .expect("oversized port forwarded-tcpip timeout")
    .expect_err("oversized port forwarded-tcpip must be rejected");
    assert!(
        matches!(
            err,
            russh::Error::ChannelOpenFailure(ChannelOpenFailure::AdministrativelyProhibited)
        ),
        "expected AdministrativelyProhibited, got {err:?}"
    );

    // 3. forwarded-streamlocal → 无条件 AdministrativelyProhibited。
    let err = tokio::time::timeout(
        TEST_TIMEOUT,
        server_handle.channel_open_forwarded_streamlocal(stream_marker),
    )
    .await
    .expect("streamlocal timeout")
    .expect_err("streamlocal must be rejected");
    assert!(
        matches!(
            err,
            russh::Error::ChannelOpenFailure(ChannelOpenFailure::AdministrativelyProhibited)
        ),
        "expected AdministrativelyProhibited, got {err:?}"
    );

    // 4. agent-forward → 无条件 AdministrativelyProhibited。
    let err = tokio::time::timeout(TEST_TIMEOUT, server_handle.channel_open_agent())
        .await
        .expect("agent-forward timeout")
        .expect_err("agent-forward must be rejected");
    assert!(
        matches!(
            err,
            russh::Error::ChannelOpenFailure(ChannelOpenFailure::AdministrativelyProhibited)
        ),
        "expected AdministrativelyProhibited, got {err:?}"
    );

    // 5. server_channel_open_session → 无条件 AdministrativelyProhibited。
    let err = tokio::time::timeout(TEST_TIMEOUT, server_handle.channel_open_session())
        .await
        .expect("server session timeout")
        .expect_err("server session channel must be rejected");
    assert!(
        matches!(
            err,
            russh::Error::ChannelOpenFailure(ChannelOpenFailure::AdministrativelyProhibited)
        ),
        "expected AdministrativelyProhibited, got {err:?}"
    );

    // 6. server_channel_open_direct_tcpip → 无条件 AdministrativelyProhibited。
    let err = tokio::time::timeout(
        TEST_TIMEOUT,
        server_handle.channel_open_direct_tcpip(direct_tcpip_marker, 80, "10.0.0.9", 50002),
    )
    .await
    .expect("server direct-tcpip timeout")
    .expect_err("server direct-tcpip channel must be rejected");
    assert!(
        matches!(
            err,
            russh::Error::ChannelOpenFailure(ChannelOpenFailure::AdministrativelyProhibited)
        ),
        "expected AdministrativelyProhibited, got {err:?}"
    );

    // 7. server_channel_open_direct_streamlocal → 无条件 AdministrativelyProhibited。
    let err = tokio::time::timeout(
        TEST_TIMEOUT,
        server_handle.channel_open_direct_streamlocal(direct_stream_marker),
    )
    .await
    .expect("server direct-streamlocal timeout")
    .expect_err("server direct-streamlocal channel must be rejected");
    assert!(
        matches!(
            err,
            russh::Error::ChannelOpenFailure(ChannelOpenFailure::AdministrativelyProhibited)
        ),
        "expected AdministrativelyProhibited, got {err:?}"
    );

    // 8. server_channel_open_x11 → 无条件 AdministrativelyProhibited。
    let err = tokio::time::timeout(
        TEST_TIMEOUT,
        server_handle.channel_open_x11(x11_marker, 6000),
    )
    .await
    .expect("server x11 timeout")
    .expect_err("server x11 channel must be rejected");
    assert!(
        matches!(
            err,
            russh::Error::ChannelOpenFailure(ChannelOpenFailure::AdministrativelyProhibited)
        ),
        "expected AdministrativelyProhibited, got {err:?}"
    );

    // 仅按本用例专属标记过滤日志，避免并发测试相互消费全局日志缓冲。
    let tcpip_logs = take_warn_logs_matching(tcpip_marker);
    assert_eq!(tcpip_logs.len(), 1, "expected 1 tcpip warn: {tcpip_logs:?}");
    let stream_logs = take_warn_logs_matching(stream_marker);
    assert_eq!(
        stream_logs.len(),
        1,
        "expected 1 streamlocal warn: {stream_logs:?}"
    );
    let direct_tcpip_logs = take_warn_logs_matching(direct_tcpip_marker);
    assert_eq!(
        direct_tcpip_logs.len(),
        1,
        "expected 1 direct_tcpip warn: {direct_tcpip_logs:?}"
    );
    let direct_stream_logs = take_warn_logs_matching(direct_stream_marker);
    assert_eq!(
        direct_stream_logs.len(),
        1,
        "expected 1 direct_streamlocal warn: {direct_stream_logs:?}"
    );
    let x11_logs = take_warn_logs_matching(x11_marker);
    assert_eq!(x11_logs.len(), 1, "expected 1 x11 warn: {x11_logs:?}");

    session.disconnect().await.expect("disconnect");
    let _ = std::fs::remove_dir_all(&dir);
    server.shutdown();
}

#[tokio::test]
async fn registered_forwarded_tcpip_routes_and_rejects_after_unregister() {
    let mut server = TestServer::start().await;
    let (mut session, client, dir) = connect_client(server.addr, "registered-forward").await;
    let server_handle = server.server_handle().await;
    let registry = client.forwarded_registry();

    let (meta_tx, mut meta_rx) = mpsc::channel(4);
    let cb: ForwardedTcpIpCallback = Arc::new(move |req: ForwardedTcpIpRequest| {
        let meta_tx = meta_tx.clone();
        tokio::spawn(async move {
            let _ = meta_tx
                .send((
                    req.connected_address.clone(),
                    req.connected_port,
                    req.originator_address.clone(),
                    req.originator_port,
                ))
                .await;
            req.reply.accept().await;
            let mut stream = req.channel.into_stream();
            let mut buf = [0u8; 4096];
            loop {
                match stream.read(&mut buf).await {
                    Ok(0) => {
                        let _ = stream.shutdown().await;
                        break;
                    }
                    Ok(n) => {
                        if stream.write_all(&buf[..n]).await.is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        });
    });

    // 注册时统一 trim + lowercase；重复注册同一 (host, port) 必须返回 false 且不覆盖先注册项。
    assert!(registry.try_register("  LOCALHOST  ", 9443, Arc::clone(&cb)));
    assert!(
        !registry.try_register("localhost", 9443, cb),
        "duplicate registration must fail without overwriting"
    );
    assert_eq!(registry.len(), 1);

    // 服务端发起大小写混合的地址也应精确命中。
    let channel = tokio::time::timeout(
        TEST_TIMEOUT,
        server_handle.channel_open_forwarded_tcpip("LocalHost", 9443, "198.51.100.7", 44444),
    )
    .await
    .expect("forwarded-tcpip accept timeout")
    .expect("registered forwarded-tcpip must be accepted");

    let meta = tokio::time::timeout(TEST_TIMEOUT, meta_rx.recv())
        .await
        .expect("meta recv timeout")
        .expect("meta present");
    assert_eq!(
        meta,
        (
            String::from("LocalHost"),
            9443,
            String::from("198.51.100.7"),
            44444
        )
    );

    let mut stream = channel.into_stream();
    let payload = b"reverse-forward-echo";
    stream.write_all(payload).await.expect("write reverse payload");
    let mut echoed = vec![0u8; payload.len()];
    tokio::time::timeout(TEST_TIMEOUT, stream.read_exact(&mut echoed))
        .await
        .expect("reverse echo timeout")
        .expect("reverse echo read");
    assert_eq!(&echoed, payload);
    stream.shutdown().await.expect("reverse shutdown");

    // 注销后迟到的通道必须立即按 AdministrativelyProhibited 拒绝。
    assert!(registry.unregister("LOCALHOST", 9443));
    assert!(registry.is_empty());
    let late = tokio::time::timeout(
        TEST_TIMEOUT,
        server_handle.channel_open_forwarded_tcpip("localhost", 9443, "198.51.100.7", 44445),
    )
    .await
    .expect("late forwarded-tcpip timeout")
    .expect_err("late forwarded-tcpip after unregister must be rejected");
    assert!(
        matches!(
            late,
            russh::Error::ChannelOpenFailure(ChannelOpenFailure::AdministrativelyProhibited)
        ),
        "expected AdministrativelyProhibited, got {late:?}"
    );

    session.disconnect().await.expect("disconnect");
    let _ = std::fs::remove_dir_all(&dir);
    server.shutdown();
}

#[tokio::test]
async fn connect_no_auth_mounts_empty_registry_and_cannot_open_server_channels() {
    let mut server = TestServer::start().await;
    let (dir, confirm) = temp_known_hosts("no-auth");
    let cfg = SshConfig {
        host: String::from("127.0.0.1"),
        port: server.addr.port(),
        username: String::new(),
        auth: SshAuth::Password(Zeroizing::new(String::new())),
    };
    let mut session = tokio::time::timeout(TEST_TIMEOUT, SshSession::connect_no_auth(cfg, confirm))
        .await
        .expect("connect_no_auth timeout")
        .expect("connect_no_auth succeeds");

    // `connect_no_auth` 挂载空 fail-closed 注册表（与 `connect_with_progress` 共用 `SessionHandler`）。
    let client = session.tunnel_client();
    assert!(client.forwarded_registry().is_empty());
    assert!(client.forwarded_registry().get("127.0.0.1", 8080).is_none());

    // 在 russh::server 未认证态下，channel_open_generic 直接返回 Error::Inconsistent
    // 并终止会话（表现为 Disconnect），无法打开任何服务端主动通道。
    let server_handle = server.raw_server_handle().await;
    for result in [
        tokio::time::timeout(
            TEST_TIMEOUT,
            server_handle.channel_open_forwarded_tcpip("127.0.0.1", 8080, "10.0.0.9", 50010),
        )
        .await
        .expect("no-auth forwarded-tcpip timeout"),
        tokio::time::timeout(
            TEST_TIMEOUT,
            server_handle.channel_open_forwarded_streamlocal("/tmp/no-auth.sock"),
        )
        .await
        .expect("no-auth streamlocal timeout"),
        tokio::time::timeout(TEST_TIMEOUT, server_handle.channel_open_agent())
            .await
            .expect("no-auth agent-forward timeout"),
    ] {
        let err = result.expect_err("connect_no_auth must never accept server-opened channel");
        assert!(
            matches!(
                err,
                russh::Error::ChannelOpenFailure(ChannelOpenFailure::AdministrativelyProhibited)
                    | russh::Error::Disconnect
                    | russh::Error::SendError
            ),
            "unexpected error for server-opened channel on connect_no_auth: {err:?}"
        );
    }

    session.disconnect().await.expect("disconnect");
    let _ = std::fs::remove_dir_all(&dir);
    server.shutdown();
}

#[tokio::test]
async fn unsolicited_forwarded_tcpip_flood_is_rate_limited() {
    init_warn_logger();
    let mut server = TestServer::start().await;
    let (mut session, _client, dir) = connect_client(server.addr, "rate-limit").await;
    let server_handle = server.server_handle().await;

    let marker = "flood-addr-rate-limit.invalid";
    let _ = take_warn_logs_matching(marker);

    for i in 0..25u32 {
        let err = tokio::time::timeout(
            TEST_TIMEOUT,
            server_handle.channel_open_forwarded_tcpip(marker, 9999, "10.0.0.9", 51000 + i),
        )
        .await
        .expect("flood forwarded-tcpip timeout")
        .expect_err("flood channel must be rejected");
        assert!(matches!(
            err,
            russh::Error::ChannelOpenFailure(ChannelOpenFailure::AdministrativelyProhibited)
        ));
    }

    // 同一 60s 窗口内只应打印首条 warn，不得产生 25 条日志洪水。
    let logs = take_warn_logs_matching(marker);
    assert_eq!(
        logs.len(),
        1,
        "expected exactly 1 rate-limited warn for 25 floods, got {}: {logs:?}",
        logs.len()
    );

    // 同样验证注册表本身的时间窗口汇总逻辑（避免测试 sleep 60s）。
    let registry = ForwardedTcpIpRegistry::new();
    let t0 = std::time::Instant::now();
    assert_eq!(registry.check_reject_log_at("forwarded_tcpip", t0), Some(0));
    assert_eq!(
        registry.check_reject_log_at("forwarded_tcpip", t0 + Duration::from_secs(10)),
        None
    );
    assert_eq!(
        registry.check_reject_log_at("forwarded_tcpip", t0 + Duration::from_secs(59)),
        None
    );
    assert_eq!(
        registry.check_reject_log_at("forwarded_tcpip", t0 + Duration::from_secs(60)),
        Some(2)
    );

    session.disconnect().await.expect("disconnect");
    let _ = std::fs::remove_dir_all(&dir);
    server.shutdown();
}
