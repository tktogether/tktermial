//! M2b 端口转发运行时管理器（本地 `-L` / 远程 `-R` / 动态 SOCKS5 `-D`）。
//!
//! 本模块不依赖 Tauri 运行时：状态事件通过注入的 [`TunnelEventEmitter`] 发射；
//! `localhost` 解析与 SSH 协议原语分别经内部 [`HostResolver`] / [`TunnelTransport`]
//! 抽象，便于单元测试确定性覆盖超时、非回环地址 fail-closed、`cancel_tcpip_forward`
//! 悬挂超时、重复远程绑定保护与并发上限等路径。
//!
//! 关键安全与并发不变量（对齐设计文档 §0 R1–R5、§2.2–2.5、§3.2）：
//! - **回环强制（R4）**：`local`/`dynamic` 仅允许 `127.0.0.1` / `::1` / `localhost`
//!   （忽略 ASCII 大小写，拒绝 `localhost.`、`127.0.0.2`、`::ffff:127.0.0.1`、`[::1]`）；
//!   `localhost` 解析 5s 超时，任一返回 IP `!is_loopback()` 即整体 fail-closed；
//!   优先 IPv4，禁跨协议族静默回退，Windows 显式关闭 `SO_REUSEADDR`。
//! - **最小 RFC 1928 SOCKS5**：仅 `NO-AUTH (0x00)` + `CONNECT (0x01)`；直接基于裸
//!   `TcpStream::read_exact` / `write_all`（禁止 `BufReader` 吞噬粘包字节）；整个握手
//!   （含最终状态回复写入）受 10s 超时约束；域名 `ATYP=0x03` 零客户端 DNS 泄漏。
//! - **远程转发**：`bind_port > 0` 在 `tcpip_forward` 前原子占位防覆盖；
//!   `bind_port == 0` 返回后通过 `try_register` 插入（碰撞即 3s 超时 cancel）；
//!   停止时先注销注册表并触发取消令牌，再以 3s 超时发送 `cancel_tcpip_forward`。
//! - **状态与节流（R5）**：每会话单调递增 `revision: u64` 与每规则 `generation: u64`；
//!   状态切换即时发送，`activeConnections` 变更采用 100ms leading + trailing 合并，
//!   确保最终归零永不丢失。
//! - **统一 trim**：所有绑定、解析、转发、取消、拨号及注册表键在执行前均 `.trim()`
//!   （注册表键额外 `.to_ascii_lowercase()`）。

use std::collections::HashMap;
use std::future::Future;
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tk_core::credential_target::is_forbidden_target_char;
use tk_core::model::{TunnelKind, TunnelRule};
use tk_core::ssh::{ChannelOpenFailure, ForwardedTcpIpRequest, SshError, SshTunnelClient};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{watch, OwnedSemaphorePermit, Semaphore};
use tokio::task::JoinHandle;
use tokio::time::Instant;
use uuid::Uuid;

use crate::session::{AppError, SessionId};

/// 单一全局 Tauri 事件名（对齐设计文档 §3.3）。
pub const TUNNEL_STATUS_EVENT: &str = "tunnel://status";

/// `localhost` 解析超时（裁定 R4）。
pub const LOCALHOST_RESOLVE_TIMEOUT: Duration = Duration::from_secs(5);
/// SOCKS5 握手总超时（含最终状态回复 `write_all`）。
pub const SOCKS5_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
/// `direct-tcpip` 打开超时。
pub const OPEN_DIRECT_TCPIP_TIMEOUT: Duration = Duration::from_secs(10);
/// 远程转发本地拨号超时。
pub const REMOTE_DIAL_TIMEOUT: Duration = Duration::from_secs(10);
/// `cancel_tcpip_forward` 超时上限。
pub const CANCEL_FORWARD_TIMEOUT: Duration = Duration::from_secs(3);
/// 活跃连接数 leading + trailing 合并窗口（裁定 R5）。
pub const CONN_EMIT_WINDOW: Duration = Duration::from_millis(100);
/// 单条规则最大并发连接数。
pub const MAX_CONNS_PER_RULE: usize = 64;
/// 单会话隧道总最大并发连接数。
pub const MAX_CONNS_PER_SESSION: usize = 256;

/// 隧道运行时状态（IPC 线格式：`stopped` / `connecting` / `listening` / `failed`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TunnelState {
    Stopped,
    Connecting,
    Listening,
    Failed,
}

/// 稳定脱敏错误码（对齐设计文档 §3.3）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TunnelErrorCode {
    NonLoopbackBind,
    AddressInUse,
    PermissionDenied,
    InvalidRule,
    BindFailed,
    ServerDenied,
    SessionClosed,
}

impl TunnelErrorCode {
    /// 面向前端的固定脱敏说明文案（不泄漏系统路径、栈信息或对端原始错误）。
    pub fn sanitized_message(self) -> &'static str {
        match self {
            Self::NonLoopbackBind => "本地或动态转发仅允许绑定回环地址（127.0.0.1 / ::1 / localhost）",
            Self::AddressInUse => "绑定地址与端口已被占用",
            Self::PermissionDenied => "没有权限绑定指定端口",
            Self::InvalidRule => "端口转发规则配置无效",
            Self::BindFailed => "绑定或解析本地监听地址失败",
            Self::ServerDenied => "远程主机拒绝了端口转发请求",
            Self::SessionClosed => "SSH 会话已关闭",
        }
    }

    /// 供日志与前端契约使用的 snake_case 稳定字符串。
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NonLoopbackBind => "non_loopback_bind",
            Self::AddressInUse => "address_in_use",
            Self::PermissionDenied => "permission_denied",
            Self::InvalidRule => "invalid_rule",
            Self::BindFailed => "bind_failed",
            Self::ServerDenied => "server_denied",
            Self::SessionClosed => "session_closed",
        }
    }
}

/// 隧道状态快照与 `"tunnel://status"` 事件载荷（`camelCase`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelStatusSnapshot {
    pub session_id: SessionId,
    /// 每会话单调递增版本号：用于丢弃旧 `tunnel_list` 响应或乱序事件。
    pub revision: u64,
    pub rule_id: Uuid,
    pub kind: TunnelKind,
    pub state: TunnelState,
    /// 规则配置的绑定主机（trim 后）。
    pub bind_host: String,
    /// 规则配置的绑定端口（远程可为 0）。
    pub bind_port: u16,
    /// 实际生效主机：local/dynamic 绑定 localhost 时显式区分 `127.0.0.1` 与 `::1`；未监听时为 `None`。
    pub effective_host: Option<String>,
    /// 实际生效端口（listening 时非空；远程 port 0 显示服务器分配端口）。
    pub effective_port: Option<u16>,
    /// 规则配置的目标主机（trim 后）。
    pub target_host: String,
    pub target_port: u16,
    pub enabled: bool,
    pub active_connections: usize,
    pub error_code: Option<TunnelErrorCode>,
    pub error_message: Option<String>,
}

/// 隧道状态事件发射器（生产由 Tauri `app.emit("tunnel://status", snapshot)` 注入）。
pub type TunnelEventEmitter = Arc<dyn Fn(TunnelStatusSnapshot) + Send + Sync>;

/// 零依赖取消令牌（基于 `tokio::sync::watch::channel(false)`）。
#[derive(Clone)]
pub(crate) struct CancelToken {
    tx: Arc<watch::Sender<bool>>,
}

impl CancelToken {
    pub(crate) fn new() -> Self {
        let (tx, _rx) = watch::channel(false);
        Self { tx: Arc::new(tx) }
    }

    pub(crate) fn cancel(&self) {
        let _ = self.tx.send(true);
    }

    pub(crate) fn is_cancelled(&self) -> bool {
        *self.tx.borrow()
    }

    pub(crate) async fn cancelled(&self) {
        let mut rx = self.tx.subscribe();
        if *rx.borrow_and_update() {
            return;
        }
        while rx.changed().await.is_ok() {
            if *rx.borrow_and_update() {
                return;
            }
        }
    }
}

pub(crate) type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub(crate) trait TunnelStream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> TunnelStream for T {}
pub(crate) type BoxTunnelStream = Box<dyn TunnelStream>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TransportError {
    Refused,
    Unreachable,
    Denied,
    Closed,
    Other,
}

impl From<SshError> for TransportError {
    fn from(err: SshError) -> Self {
        match err {
            SshError::Connect(msg) => {
                let lower = msg.to_ascii_lowercase();
                if lower.contains("disconnect") || lower.contains("closed") {
                    Self::Closed
                } else if lower.contains("request denied")
                    || lower.contains("administratively prohibited")
                    || lower.contains("denied")
                {
                    Self::Denied
                } else if lower.contains("unreachable")
                    || lower.contains("10051")
                    || lower.contains("10065")
                {
                    Self::Unreachable
                } else if lower.contains("refused")
                    || lower.contains("connect failed")
                    || lower.contains("10061")
                {
                    Self::Refused
                } else {
                    Self::Other
                }
            }
            _ => Self::Other,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RemoteRejectReason {
    AdministrativelyProhibited,
    ConnectFailed,
    ResourceShortage,
}

#[cfg(test)]
type AcceptFn =
    Box<dyn FnOnce() -> BoxFuture<'static, Result<BoxTunnelStream, TransportError>> + Send>;
#[cfg(test)]
type RejectFn = Box<dyn FnOnce(RemoteRejectReason) -> BoxFuture<'static, ()> + Send>;

fn map_reject_reason(reason: RemoteRejectReason) -> ChannelOpenFailure {
    match reason {
        RemoteRejectReason::AdministrativelyProhibited => {
            ChannelOpenFailure::AdministrativelyProhibited
        }
        RemoteRejectReason::ConnectFailed => ChannelOpenFailure::ConnectFailed,
        RemoteRejectReason::ResourceShortage => ChannelOpenFailure::ResourceShortage,
    }
}

pub(crate) enum IncomingRemoteChannel {
    Ssh(ForwardedTcpIpRequest),
    #[cfg(test)]
    Mock { accept: AcceptFn, reject: RejectFn },
}

impl IncomingRemoteChannel {
    #[cfg(test)]
    pub(crate) fn new(accept: AcceptFn, reject: RejectFn) -> Self {
        Self::Mock { accept, reject }
    }

    pub(crate) fn from_ssh(request: ForwardedTcpIpRequest) -> Self {
        Self::Ssh(request)
    }

    pub(crate) async fn accept(self) -> Result<BoxTunnelStream, TransportError> {
        match self {
            Self::Ssh(req) => {
                req.reply.accept().await;
                Ok(Box::new(req.channel.into_stream()) as BoxTunnelStream)
            }
            #[cfg(test)]
            Self::Mock { accept, .. } => accept().await,
        }
    }

    pub(crate) async fn reject(self, reason: RemoteRejectReason) {
        match self {
            Self::Ssh(req) => {
                req.reply.reject(map_reject_reason(reason)).await;
            }
            #[cfg(test)]
            Self::Mock { reject, .. } => reject(reason).await,
        }
    }
}

pub(crate) type RemoteAcceptHandler = Arc<dyn Fn(IncomingRemoteChannel) + Send + Sync>;

/// `localhost` 解析抽象接缝（生产走 `tokio::net::lookup_host`）。
pub(crate) trait HostResolver: Send + Sync {
    fn lookup_host<'a>(
        &'a self,
        host: &'a str,
        port: u16,
    ) -> BoxFuture<'a, std::io::Result<Vec<SocketAddr>>>;
}

struct TokioHostResolver;

impl HostResolver for TokioHostResolver {
    fn lookup_host<'a>(
        &'a self,
        host: &'a str,
        port: u16,
    ) -> BoxFuture<'a, std::io::Result<Vec<SocketAddr>>> {
        Box::pin(async move {
            let addrs = tokio::net::lookup_host((host, port)).await?;
            Ok(addrs.collect())
        })
    }
}

/// SSH 隧道传输抽象接缝（生产包装 `tk_core::ssh::SshTunnelClient`）。
pub(crate) trait TunnelTransport: Send + Sync {
    fn open_direct_tcpip<'a>(
        &'a self,
        target_host: &'a str,
        target_port: u16,
        originator_addr: &'a str,
        originator_port: u16,
    ) -> BoxFuture<'a, Result<BoxTunnelStream, TransportError>>;

    fn tcpip_forward<'a>(
        &'a self,
        bind_host: &'a str,
        bind_port: u16,
    ) -> BoxFuture<'a, Result<u16, TransportError>>;

    fn cancel_tcpip_forward<'a>(
        &'a self,
        bind_host: &'a str,
        bind_port: u16,
    ) -> BoxFuture<'a, Result<(), TransportError>>;

    fn is_closed(&self) -> bool;

    fn register_remote(
        &self,
        bind_host: &str,
        bind_port: u16,
        handler: RemoteAcceptHandler,
    ) -> bool;

    fn unregister_remote(&self, bind_host: &str, bind_port: u16) -> bool;
}

struct SshTunnelTransport(SshTunnelClient);

impl TunnelTransport for SshTunnelTransport {
    fn open_direct_tcpip<'a>(
        &'a self,
        target_host: &'a str,
        target_port: u16,
        originator_addr: &'a str,
        originator_port: u16,
    ) -> BoxFuture<'a, Result<BoxTunnelStream, TransportError>> {
        Box::pin(async move {
            let stream = self
                .0
                .open_direct_tcpip(target_host, target_port, originator_addr, originator_port)
                .await
                .map_err(TransportError::from)?;
            Ok(Box::new(stream) as BoxTunnelStream)
        })
    }

    fn tcpip_forward<'a>(
        &'a self,
        bind_host: &'a str,
        bind_port: u16,
    ) -> BoxFuture<'a, Result<u16, TransportError>> {
        Box::pin(async move {
            self.0
                .tcpip_forward(bind_host, bind_port)
                .await
                .map_err(TransportError::from)
        })
    }

    fn cancel_tcpip_forward<'a>(
        &'a self,
        bind_host: &'a str,
        bind_port: u16,
    ) -> BoxFuture<'a, Result<(), TransportError>> {
        Box::pin(async move {
            self.0
                .cancel_tcpip_forward(bind_host, bind_port)
                .await
                .map_err(TransportError::from)
        })
    }

    fn is_closed(&self) -> bool {
        self.0.is_closed()
    }

    fn register_remote(
        &self,
        bind_host: &str,
        bind_port: u16,
        handler: RemoteAcceptHandler,
    ) -> bool {
        let cb = Arc::new(move |req: ForwardedTcpIpRequest| {
            handler(IncomingRemoteChannel::from_ssh(req));
        });
        self.0
            .forwarded_registry()
            .try_register(bind_host, bind_port, cb)
    }

    fn unregister_remote(&self, bind_host: &str, bind_port: u16) -> bool {
        self.0
            .forwarded_registry()
            .unregister(bind_host, bind_port)
    }
}

/// 远程转发注册记录：保留原始 trimmed `bind_host` 与小写注册表键。
#[derive(Debug, Clone, PartialEq, Eq)]
struct RemoteRegistration {
    bind_host: String,
    key_host: String,
    port: u16,
    /// 创建该注册项的规则 `generation`，防止旧代任务误注销/取消新代转发。
    owner_gen: u64,
}

#[derive(Default)]
struct ConnThrottleState {
    last_emit: Option<Instant>,
    trailing_scheduled: bool,
    timer_epoch: u64,
}

struct TunnelEntry {
    rule: TunnelRule,
    state: TunnelState,
    effective_host: Option<String>,
    effective_port: Option<u16>,
    active_connections: Arc<AtomicUsize>,
    throttle: ConnThrottleState,
    error_code: Option<TunnelErrorCode>,
    error_message: Option<String>,
    cancel: Option<CancelToken>,
    task: Option<JoinHandle<()>>,
    remote_registered: Option<RemoteRegistration>,
    rule_sem: Arc<Semaphore>,
    /// 单规则生命周期异步锁：串行化 `stop_rule` 与 `restart_rule` 的清理及重启。
    lifecycle_lock: Arc<tokio::sync::Mutex<()>>,
    generation: u64,
}

struct SessionTunnels {
    session_cancel: CancelToken,
    revision: u64,
    transport: Arc<dyn TunnelTransport>,
    session_sem: Arc<Semaphore>,
    entries: HashMap<Uuid, TunnelEntry>,
    order: Vec<Uuid>,
}

/// 停止屏障守卫：在任何返回/取消路径清理 `stopping` 表并唤醒并发 `stop_session` 等待者。
struct StopBarrierGuard {
    stopping: Arc<Mutex<HashMap<SessionId, Arc<watch::Sender<bool>>>>>,
    session_id: SessionId,
    done_tx: Arc<watch::Sender<bool>>,
}

impl Drop for StopBarrierGuard {
    fn drop(&mut self) {
        let mut guard = self.stopping.lock().unwrap_or_else(|e| e.into_inner());
        if guard
            .get(&self.session_id)
            .is_some_and(|cur| Arc::ptr_eq(cur, &self.done_tx))
        {
            guard.remove(&self.session_id);
        }
        let _ = self.done_tx.send(true);
    }
}

/// 隧道运行时管理器：按 `SessionId (u64)` 隔离管理每条会话的端口转发规则。
pub struct TunnelManager {
    emitter: TunnelEventEmitter,
    resolver: Arc<dyn HostResolver>,
    sessions: Arc<Mutex<HashMap<SessionId, SessionTunnels>>>,
    /// 进行中的会话关闭屏障（锁序固定：`sessions` -> `stopping`）。
    stopping: Arc<Mutex<HashMap<SessionId, Arc<watch::Sender<bool>>>>>,
}

impl TunnelManager {
    /// 创建生产 `TunnelManager`（真实 DNS/hosts 解析与 `SshTunnelClient`）。
    pub fn new(emitter: TunnelEventEmitter) -> Self {
        Self::new_with_resolver(emitter, Arc::new(TokioHostResolver))
    }

    pub(crate) fn new_with_resolver(
        emitter: TunnelEventEmitter,
        resolver: Arc<dyn HostResolver>,
    ) -> Self {
        Self {
            emitter,
            resolver,
            sessions: Arc::new(Mutex::new(HashMap::new())),
            stopping: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// 同步登记会话并异步启动所有 `enabled = true` 的规则。
    ///
    /// 必须在 `spawn_emitter` 之前调用，消除会话刚建立即断开时
    /// `Closed` 早于 `start_session` 到达的竞态。
    pub fn start_session(
        &self,
        session_id: SessionId,
        client: SshTunnelClient,
        rules: Vec<TunnelRule>,
    ) {
        self.start_session_with_transport(
            session_id,
            Arc::new(SshTunnelTransport(client)),
            rules,
        );
    }

    pub(crate) fn start_session_with_transport(
        &self,
        session_id: SessionId,
        transport: Arc<dyn TunnelTransport>,
        rules: Vec<TunnelRule>,
    ) {
        let session_cancel = CancelToken::new();
        let session_sem = Arc::new(Semaphore::new(MAX_CONNS_PER_SESSION));
        let mut to_emit = Vec::with_capacity(rules.len());
        let mut to_spawn = Vec::new();

        {
            let mut guard = self
                .sessions
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let mut entries = HashMap::with_capacity(rules.len());
            let mut order = Vec::with_capacity(rules.len());
            let mut revision = 0u64;
            let now = Instant::now();

            for raw_rule in rules {
                let rule = normalize_rule(raw_rule);
                let rule_id = rule.id;
                // 防御性跳过重复 rule.id，避免 order 出现重复条目。
                if entries.contains_key(&rule_id) {
                    log::warn!("skipping duplicate tunnel rule id={rule_id} in session={session_id}");
                    continue;
                }
                let rule_sem = Arc::new(Semaphore::new(MAX_CONNS_PER_RULE));
                let active_connections = Arc::new(AtomicUsize::new(0));
                let (state, cancel, generation) = if rule.enabled {
                    (TunnelState::Connecting, Some(CancelToken::new()), 1u64)
                } else {
                    (TunnelState::Stopped, None, 0u64)
                };
                if let Some(rule_cancel) = cancel.clone() {
                    to_spawn.push((
                        rule.clone(),
                        generation,
                        rule_cancel,
                        Arc::clone(&rule_sem),
                        Arc::clone(&active_connections),
                    ));
                }
                revision += 1;
                let entry = TunnelEntry {
                    rule,
                    state,
                    effective_host: None,
                    effective_port: None,
                    active_connections,
                    throttle: ConnThrottleState {
                        last_emit: Some(now),
                        trailing_scheduled: false,
                        timer_epoch: 1,
                    },
                    error_code: None,
                    error_message: None,
                    cancel,
                    task: None,
                    remote_registered: None,
                    rule_sem,
                    lifecycle_lock: Arc::new(tokio::sync::Mutex::new(())),
                    generation,
                };
                to_emit.push(build_snapshot(session_id, revision, &entry));
                order.push(rule_id);
                entries.insert(rule_id, entry);
            }

            // 在同一临界区内 spawn 并挂接 JoinHandle，消除 start 后立即可被 stop/restart 时的窗口。
            let mut session = SessionTunnels {
                session_cancel: session_cancel.clone(),
                revision,
                transport: Arc::clone(&transport),
                session_sem: Arc::clone(&session_sem),
                entries,
                order,
            };
            for (rule, generation, rule_cancel, rule_sem, active_connections) in to_spawn {
                let rule_id = rule.id;
                let task = self.spawn_rule_task(
                    session_id,
                    rule,
                    generation,
                    session_cancel.clone(),
                    rule_cancel,
                    Arc::clone(&transport),
                    Arc::clone(&session_sem),
                    rule_sem,
                    active_connections,
                );
                if let Some(entry) = session.entries.get_mut(&rule_id) {
                    entry.task = Some(task);
                } else {
                    task.abort();
                }
            }
            guard.insert(session_id, session);
        }

        for snap in to_emit {
            (self.emitter)(snap);
        }
    }

    /// 幂等停止所有会话的全部隧道（应用锁联动锁库 / 破坏性重置使用）。
    pub async fn stop_all(&self) {
        let ids: Vec<SessionId> = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .keys()
            .copied()
            .collect();
        for id in ids {
            self.stop_session(id).await;
        }
    }

    /// 幂等停止指定会话全部隧道：释放本机端口并带 3s 超时取消远程转发。
    ///
    /// 若另一调用方正在停止同一会话，本调用将等待该关闭屏障完成（仍受 3s 单条超时约束），
    /// 避免 `session_close` 与 `SessionEvent::Closed` 并发竞态时提前返回。
    pub async fn stop_session(&self, session_id: SessionId) {
        enum StopPlan {
            Wait(watch::Receiver<bool>),
            Run {
                session: SessionTunnels,
                done_tx: Arc<watch::Sender<bool>>,
            },
            AlreadyGone,
        }

        let plan = {
            let mut sessions = self
                .sessions
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(session) = sessions.remove(&session_id) {
                let mut stopping = self
                    .stopping
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                let (done_tx, _rx) = watch::channel(false);
                let done_tx = Arc::new(done_tx);
                stopping.insert(session_id, Arc::clone(&done_tx));
                StopPlan::Run { session, done_tx }
            } else {
                let stopping = self
                    .stopping
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                if let Some(done_tx) = stopping.get(&session_id) {
                    StopPlan::Wait(done_tx.subscribe())
                } else {
                    StopPlan::AlreadyGone
                }
            }
        };

        let (mut session, done_tx) = match plan {
            StopPlan::AlreadyGone => return,
            StopPlan::Wait(mut rx) => {
                if !*rx.borrow_and_update() {
                    while rx.changed().await.is_ok() {
                        if *rx.borrow_and_update() {
                            break;
                        }
                    }
                }
                return;
            }
            StopPlan::Run { session, done_tx } => (session, done_tx),
        };
        let _barrier = StopBarrierGuard {
            stopping: Arc::clone(&self.stopping),
            session_id,
            done_tx,
        };

        session.session_cancel.cancel();
        let transport = Arc::clone(&session.transport);
        let mut tasks = Vec::new();
        let mut remote_regs = Vec::new();
        let mut lifecycle_locks = Vec::new();
        for (_id, mut entry) in session.entries.drain() {
            entry.generation = entry.generation.wrapping_add(1);
            if let Some(cancel) = entry.cancel.take() {
                cancel.cancel();
            }
            if let Some(reg) = entry.remote_registered.take() {
                remote_regs.push(reg);
            }
            if let Some(task) = entry.task.take() {
                tasks.push(task);
            }
            lifecycle_locks.push(entry.lifecycle_lock);
        }

        // 先从注册表移除，确保取消请求在途期间不再接受新的 forwarded-tcpip 通道。
        for reg in &remote_regs {
            let _ = transport.unregister_remote(&reg.key_host, reg.port);
        }

        // 等待本地监听/启动任务退出（监听任务在取消令牌触发后立即 drop TcpListener）。
        for task in tasks {
            let _ = tokio::time::timeout(CANCEL_FORWARD_TIMEOUT + Duration::from_millis(500), task)
                .await;
        }

        // 并行发送 cancel_tcpip_forward，单条严格限制 3s 超时。
        let mut cancels = Vec::with_capacity(remote_regs.len());
        for reg in remote_regs {
            let transport = Arc::clone(&transport);
            cancels.push(tokio::spawn(async move {
                let _ = tokio::time::timeout(
                    CANCEL_FORWARD_TIMEOUT,
                    transport.cancel_tcpip_forward(&reg.bind_host, reg.port),
                )
                .await;
            }));
        }
        for handle in cancels {
            let _ = handle.await;
        }

        // 等待任何在途的单规则 stop_rule/restart_rule 清理收尾（无死锁：它们绝不反向等待 stop_session）。
        for lock in lifecycle_locks {
            let _ = tokio::time::timeout(CANCEL_FORWARD_TIMEOUT + Duration::from_millis(500), lock.lock())
                .await;
        }
    }

    /// 查询指定会话当前所有规则快照（按配置顺序）。
    ///
    /// 会话无隧道状态（例如本地会话或已关闭）时返回空列表。
    pub fn list_session(&self, session_id: SessionId) -> Result<Vec<TunnelStatusSnapshot>, AppError> {
        let guard = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let Some(session) = guard.get(&session_id) else {
            return Ok(Vec::new());
        };
        let rev = session.revision;
        let out = session
            .order
            .iter()
            .filter_map(|id| session.entries.get(id))
            .map(|entry| build_snapshot(session_id, rev, entry))
            .collect();
        Ok(out)
    }

    /// 幂等停止单条规则并释放端口/远端转发（不修改持久化 `Bookmark.tunnels[i].enabled`）。
    pub async fn stop_rule(&self, session_id: SessionId, rule_id: Uuid) -> Result<(), AppError> {
        // 严格锁序：lifecycle_lock -> sessions -> stopping（绝不反向持有）。
        let lifecycle_lock = {
            let guard = self
                .sessions
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let Some(session) = guard.get(&session_id) else {
                return Ok(());
            };
            let Some(entry) = session.entries.get(&rule_id) else {
                return Ok(());
            };
            Arc::clone(&entry.lifecycle_lock)
        };
        let _lifecycle = lifecycle_lock.lock().await;

        let (transport, old_cancel, old_task, old_reg, snap) = {
            let mut guard = self
                .sessions
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let Some(session) = guard.get_mut(&session_id) else {
                return Ok(());
            };
            let transport = Arc::clone(&session.transport);
            let Some(entry) = session.entries.get_mut(&rule_id) else {
                return Ok(());
            };
            if entry.state == TunnelState::Stopped
                && entry.task.is_none()
                && entry.remote_registered.is_none()
            {
                return Ok(());
            }
            entry.generation = entry.generation.wrapping_add(1);
            let old_cancel = entry.cancel.take();
            let old_task = entry.task.take();
            let old_reg = entry.remote_registered.take();
            entry.state = TunnelState::Stopped;
            entry.effective_host = None;
            entry.effective_port = None;
            entry.error_code = None;
            entry.error_message = None;
            entry.active_connections = Arc::new(AtomicUsize::new(0));
            entry.throttle.timer_epoch = entry.throttle.timer_epoch.wrapping_add(1);
            entry.throttle.trailing_scheduled = false;
            entry.throttle.last_emit = Some(Instant::now());
            session.revision += 1;
            let snap = build_snapshot(session_id, session.revision, entry);
            (transport, old_cancel, old_task, old_reg, snap)
        };

        if let Some(cancel) = old_cancel {
            cancel.cancel();
        }
        (self.emitter)(snap);
        cleanup_rule_resources(&transport, old_task, old_reg).await;
        Ok(())
    }

    /// 停止并按启动快照重新启动单条规则（递增 `generation` 防止旧任务覆盖）。
    pub async fn restart_rule(
        &self,
        session_id: SessionId,
        rule_id: Uuid,
    ) -> Result<(), AppError> {
        // 严格锁序：lifecycle_lock -> sessions -> stopping（绝不反向持有）。
        let lifecycle_lock = {
            let guard = self
                .sessions
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let Some(session) = guard.get(&session_id) else {
                return Err(AppError::SessionNotFound(session_id));
            };
            let Some(entry) = session.entries.get(&rule_id) else {
                return Err(AppError::Tunnel(format!("tunnel rule not found: {rule_id}")));
            };
            Arc::clone(&entry.lifecycle_lock)
        };
        let _lifecycle = lifecycle_lock.lock().await;

        let (
            transport,
            session_cancel,
            session_sem,
            rule,
            new_gen,
            new_cancel,
            rule_sem,
            active_connections,
            old_cancel,
            old_task,
            old_reg,
            snap,
        ) = {
            let mut guard = self
                .sessions
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let Some(session) = guard.get_mut(&session_id) else {
                return Ok(());
            };
            let transport = Arc::clone(&session.transport);
            let session_cancel = session.session_cancel.clone();
            let session_sem = Arc::clone(&session.session_sem);
            let Some(entry) = session.entries.get_mut(&rule_id) else {
                return Ok(());
            };
            entry.generation = entry.generation.wrapping_add(1);
            let new_gen = entry.generation;
            let old_cancel = entry.cancel.take();
            let old_task = entry.task.take();
            let old_reg = entry.remote_registered.take();
            let new_cancel = CancelToken::new();
            // 每代分配独立 active_connections 计数器，旧代排空不影响新代计数。
            let fresh_active_conns = Arc::new(AtomicUsize::new(0));
            entry.active_connections = Arc::clone(&fresh_active_conns);
            entry.cancel = Some(new_cancel.clone());
            entry.state = TunnelState::Connecting;
            entry.effective_host = None;
            entry.effective_port = None;
            entry.error_code = None;
            entry.error_message = None;
            entry.throttle.timer_epoch = entry.throttle.timer_epoch.wrapping_add(1);
            entry.throttle.trailing_scheduled = false;
            entry.throttle.last_emit = Some(Instant::now());
            session.revision += 1;
            let snap = build_snapshot(session_id, session.revision, entry);
            (
                transport,
                session_cancel,
                session_sem,
                entry.rule.clone(),
                new_gen,
                new_cancel,
                Arc::clone(&entry.rule_sem),
                fresh_active_conns,
                old_cancel,
                old_task,
                old_reg,
                snap,
            )
        };

        if let Some(cancel) = old_cancel {
            cancel.cancel();
        }
        (self.emitter)(snap);
        cleanup_rule_resources(&transport, old_task, old_reg).await;

        // 清理完后在同一 locks 下复核代号与会话取消状态、spawn 并写入 entry.task。
        let mut guard = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let Some(session) = guard.get_mut(&session_id) else {
            return Ok(());
        };
        let Some(entry) = session.entries.get_mut(&rule_id) else {
            return Ok(());
        };
        if entry.generation != new_gen || session.session_cancel.is_cancelled() {
            return Ok(());
        }
        let task = self.spawn_rule_task(
            session_id,
            rule,
            new_gen,
            session_cancel,
            new_cancel,
            transport,
            session_sem,
            rule_sem,
            active_connections,
        );
        entry.task = Some(task);
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn spawn_rule_task(
        &self,
        session_id: SessionId,
        rule: TunnelRule,
        generation: u64,
        session_cancel: CancelToken,
        rule_cancel: CancelToken,
        transport: Arc<dyn TunnelTransport>,
        session_sem: Arc<Semaphore>,
        rule_sem: Arc<Semaphore>,
        active_connections: Arc<AtomicUsize>,
    ) -> JoinHandle<()> {
        let ctx = RuleContext {
            sessions: Arc::clone(&self.sessions),
            emitter: Arc::clone(&self.emitter),
            resolver: Arc::clone(&self.resolver),
            session_id,
            rule,
            generation,
            session_cancel,
            rule_cancel,
            transport,
            session_sem,
            rule_sem,
            active_connections,
        };
        tokio::spawn(async move {
            match ctx.rule.kind {
                TunnelKind::Local | TunnelKind::Dynamic => run_local_or_dynamic(ctx).await,
                TunnelKind::Remote => run_remote(ctx).await,
            }
        })
    }
}

struct RuleContext {
    sessions: Arc<Mutex<HashMap<SessionId, SessionTunnels>>>,
    emitter: TunnelEventEmitter,
    resolver: Arc<dyn HostResolver>,
    session_id: SessionId,
    rule: TunnelRule,
    generation: u64,
    session_cancel: CancelToken,
    rule_cancel: CancelToken,
    transport: Arc<dyn TunnelTransport>,
    session_sem: Arc<Semaphore>,
    rule_sem: Arc<Semaphore>,
    active_connections: Arc<AtomicUsize>,
}

impl RuleContext {
    fn is_cancelled(&self) -> bool {
        self.session_cancel.is_cancelled() || self.rule_cancel.is_cancelled()
    }

    fn set_listening(&self, effective_host: String, effective_port: u16) -> bool {
        let snap = {
            let mut guard = self
                .sessions
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let Some(session) = guard.get_mut(&self.session_id) else {
                return false;
            };
            let Some(entry) = session.entries.get_mut(&self.rule.id) else {
                return false;
            };
            if entry.generation != self.generation || self.is_cancelled() {
                return false;
            }
            entry.state = TunnelState::Listening;
            entry.effective_host = Some(effective_host);
            entry.effective_port = Some(effective_port);
            entry.error_code = None;
            entry.error_message = None;
            entry.throttle.timer_epoch = entry.throttle.timer_epoch.wrapping_add(1);
            entry.throttle.trailing_scheduled = false;
            entry.throttle.last_emit = Some(Instant::now());
            session.revision += 1;
            build_snapshot(self.session_id, session.revision, entry)
        };
        (self.emitter)(snap);
        true
    }

    fn set_failed(&self, code: TunnelErrorCode) {
        let snap = {
            let mut guard = self
                .sessions
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let Some(session) = guard.get_mut(&self.session_id) else {
                return;
            };
            let Some(entry) = session.entries.get_mut(&self.rule.id) else {
                return;
            };
            if entry.generation != self.generation || self.is_cancelled() {
                return;
            }
            entry.state = TunnelState::Failed;
            entry.effective_host = None;
            entry.effective_port = None;
            entry.error_code = Some(code);
            entry.error_message = Some(code.sanitized_message().to_string());
            entry.throttle.timer_epoch = entry.throttle.timer_epoch.wrapping_add(1);
            entry.throttle.trailing_scheduled = false;
            entry.throttle.last_emit = Some(Instant::now());
            session.revision += 1;
            build_snapshot(self.session_id, session.revision, entry)
        };
        (self.emitter)(snap);
    }

    fn set_remote_registered(&self, reg: Option<RemoteRegistration>) -> bool {
        let mut guard = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let Some(session) = guard.get_mut(&self.session_id) else {
            return false;
        };
        let Some(entry) = session.entries.get_mut(&self.rule.id) else {
            return false;
        };
        if entry.generation != self.generation || self.is_cancelled() {
            return false;
        }
        entry.remote_registered = reg;
        true
    }

    /// 仅当当前代仍持有指定 `RemoteRegistration` 时才移除并注销，防止旧代任务误伤新代转发。
    fn unregister_remote_if_owned(&self, reg: &RemoteRegistration) -> bool {
        let should_unregister = {
            let mut guard = self
                .sessions
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let Some(session) = guard.get_mut(&self.session_id) else {
                return false;
            };
            let Some(entry) = session.entries.get_mut(&self.rule.id) else {
                return false;
            };
            if entry.generation != self.generation {
                return false;
            }
            let matches = entry.remote_registered.as_ref().is_some_and(|cur| {
                cur.owner_gen == reg.owner_gen
                    && cur.key_host == reg.key_host
                    && cur.port == reg.port
            });
            if matches {
                entry.remote_registered = None;
            }
            matches
        };
        if should_unregister {
            let _ = self.transport.unregister_remote(&reg.key_host, reg.port);
        }
        should_unregister
    }
}

fn normalize_rule(mut rule: TunnelRule) -> TunnelRule {
    rule.bind_host = rule.bind_host.trim().to_string();
    rule.target_host = rule.target_host.trim().to_string();
    rule
}

fn build_snapshot(session_id: SessionId, revision: u64, entry: &TunnelEntry) -> TunnelStatusSnapshot {
    TunnelStatusSnapshot {
        session_id,
        revision,
        rule_id: entry.rule.id,
        kind: entry.rule.kind,
        state: entry.state,
        bind_host: entry.rule.bind_host.clone(),
        bind_port: entry.rule.bind_port,
        effective_host: entry.effective_host.clone(),
        effective_port: entry.effective_port,
        target_host: entry.rule.target_host.clone(),
        target_port: entry.rule.target_port,
        enabled: entry.rule.enabled,
        active_connections: entry.active_connections.load(Ordering::Relaxed),
        error_code: entry.error_code,
        error_message: entry.error_message.clone(),
    }
}

async fn cleanup_rule_resources(
    transport: &Arc<dyn TunnelTransport>,
    old_task: Option<JoinHandle<()>>,
    old_reg: Option<RemoteRegistration>,
) {
    if let Some(reg) = &old_reg {
        let _ = transport.unregister_remote(&reg.key_host, reg.port);
    }
    if let Some(task) = old_task {
        let _ = tokio::time::timeout(CANCEL_FORWARD_TIMEOUT + Duration::from_millis(500), task)
            .await;
    }
    if let Some(reg) = old_reg {
        let _ = tokio::time::timeout(
            CANCEL_FORWARD_TIMEOUT,
            transport.cancel_tcpip_forward(&reg.bind_host, reg.port),
        )
        .await;
    }
}

async fn wait_cancelled(session_cancel: &CancelToken, rule_cancel: &CancelToken) {
    tokio::select! {
        biased;
        _ = session_cancel.cancelled() => {},
        _ = rule_cancel.cancelled() => {},
    }
}

fn is_loopback_tunnel_host(host: &str) -> bool {
    host == "127.0.0.1" || host == "::1" || host.eq_ignore_ascii_case("localhost")
}

async fn resolve_loopback_bind_addr(
    resolver: &Arc<dyn HostResolver>,
    bind_host: &str,
    bind_port: u16,
) -> Result<SocketAddr, TunnelErrorCode> {
    let host = bind_host.trim();
    if !is_loopback_tunnel_host(host) {
        return Err(TunnelErrorCode::NonLoopbackBind);
    }
    if host == "127.0.0.1" {
        return Ok(SocketAddr::from((Ipv4Addr::LOCALHOST, bind_port)));
    }
    if host == "::1" {
        return Ok(SocketAddr::from((Ipv6Addr::LOCALHOST, bind_port)));
    }
    // `localhost`（忽略 ASCII 大小写）：5s 超时，任一非回环 IP fail-closed，优先 IPv4。
    let resolved = tokio::time::timeout(
        LOCALHOST_RESOLVE_TIMEOUT,
        resolver.lookup_host("localhost", bind_port),
    )
    .await
    .map_err(|_| TunnelErrorCode::BindFailed)?
    .map_err(|_| TunnelErrorCode::BindFailed)?;
    if resolved.is_empty() {
        return Err(TunnelErrorCode::BindFailed);
    }
    if resolved.iter().any(|addr| !addr.ip().is_loopback()) {
        return Err(TunnelErrorCode::NonLoopbackBind);
    }
    if resolved.iter().any(|addr| addr.is_ipv4()) {
        Ok(SocketAddr::from((Ipv4Addr::LOCALHOST, bind_port)))
    } else {
        Ok(SocketAddr::from((Ipv6Addr::LOCALHOST, bind_port)))
    }
}

async fn bind_loopback_listener(addr: SocketAddr) -> std::io::Result<TcpListener> {
    let socket = match addr {
        SocketAddr::V4(_) => tokio::net::TcpSocket::new_v4()?,
        SocketAddr::V6(_) => tokio::net::TcpSocket::new_v6()?,
    };
    #[cfg(windows)]
    socket.set_reuseaddr(false)?;
    #[cfg(not(windows))]
    socket.set_reuseaddr(true)?;
    socket.bind(addr)?;
    socket.listen(1024)
}

fn map_bind_io_error(err: &std::io::Error) -> TunnelErrorCode {
    match err.kind() {
        std::io::ErrorKind::AddrInUse => TunnelErrorCode::AddressInUse,
        std::io::ErrorKind::PermissionDenied => TunnelErrorCode::PermissionDenied,
        _ => TunnelErrorCode::BindFailed,
    }
}

fn originator_from_peer_addr(peer: std::io::Result<SocketAddr>) -> (String, u16) {
    peer.map(|addr| (addr.ip().to_string(), addr.port()))
        .unwrap_or_else(|_| (String::from("127.0.0.1"), 0))
}

/// 活跃连接计数 RAII 守卫：同时持有规则/会话级信号量许可，并在增减时触发
/// 100ms leading + trailing 合并节流发射，确保最终归零（0）永不丢失。
struct ActiveConnGuard {
    sessions: Arc<Mutex<HashMap<SessionId, SessionTunnels>>>,
    emitter: TunnelEventEmitter,
    session_id: SessionId,
    rule_id: Uuid,
    generation: u64,
    counter: Arc<AtomicUsize>,
    _rule_permit: OwnedSemaphorePermit,
    _session_permit: OwnedSemaphorePermit,
}

impl ActiveConnGuard {
    #[allow(clippy::too_many_arguments)]
    fn new(
        sessions: Arc<Mutex<HashMap<SessionId, SessionTunnels>>>,
        emitter: TunnelEventEmitter,
        session_id: SessionId,
        rule_id: Uuid,
        generation: u64,
        counter: Arc<AtomicUsize>,
        rule_permit: OwnedSemaphorePermit,
        session_permit: OwnedSemaphorePermit,
    ) -> Self {
        counter.fetch_add(1, Ordering::Relaxed);
        notify_conn_change(&sessions, &emitter, session_id, rule_id, generation);
        Self {
            sessions,
            emitter,
            session_id,
            rule_id,
            generation,
            counter,
            _rule_permit: rule_permit,
            _session_permit: session_permit,
        }
    }
}

impl Drop for ActiveConnGuard {
    fn drop(&mut self) {
        self.counter.fetch_sub(1, Ordering::Relaxed);
        notify_conn_change(
            &self.sessions,
            &self.emitter,
            self.session_id,
            self.rule_id,
            self.generation,
        );
    }
}

fn notify_conn_change(
    sessions: &Arc<Mutex<HashMap<SessionId, SessionTunnels>>>,
    emitter: &TunnelEventEmitter,
    session_id: SessionId,
    rule_id: Uuid,
    generation: u64,
) {
    enum Action {
        EmitNow(TunnelStatusSnapshot),
        ScheduleTrailing { sleep_until: Instant, epoch: u64 },
        None,
    }

    let action = {
        let mut guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
        let Some(session) = guard.get_mut(&session_id) else {
            return;
        };
        let Some(entry) = session.entries.get_mut(&rule_id) else {
            return;
        };
        if entry.generation != generation {
            return;
        }
        let now = Instant::now();
        match entry.throttle.last_emit {
            Some(last) if now.duration_since(last) < CONN_EMIT_WINDOW => {
                if entry.throttle.trailing_scheduled {
                    Action::None
                } else {
                    entry.throttle.trailing_scheduled = true;
                    Action::ScheduleTrailing {
                        sleep_until: last + CONN_EMIT_WINDOW,
                        epoch: entry.throttle.timer_epoch,
                    }
                }
            }
            _ => {
                entry.throttle.last_emit = Some(now);
                entry.throttle.trailing_scheduled = false;
                entry.throttle.timer_epoch = entry.throttle.timer_epoch.wrapping_add(1);
                session.revision += 1;
                Action::EmitNow(build_snapshot(session_id, session.revision, entry))
            }
        }
    };

    match action {
        Action::EmitNow(snap) => (emitter)(snap),
        Action::ScheduleTrailing { sleep_until, epoch } => {
            let sessions = Arc::clone(sessions);
            let emitter = Arc::clone(emitter);
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn(async move {
                    tokio::time::sleep_until(sleep_until).await;
                    let snap = {
                        let mut guard = sessions.lock().unwrap_or_else(|e| e.into_inner());
                        let Some(session) = guard.get_mut(&session_id) else {
                            return;
                        };
                        let Some(entry) = session.entries.get_mut(&rule_id) else {
                            return;
                        };
                        if entry.generation != generation
                            || entry.throttle.timer_epoch != epoch
                            || !entry.throttle.trailing_scheduled
                        {
                            return;
                        }
                        entry.throttle.trailing_scheduled = false;
                        entry.throttle.last_emit = Some(Instant::now());
                        session.revision += 1;
                        build_snapshot(session_id, session.revision, entry)
                    };
                    (emitter)(snap);
                });
            }
        }
        Action::None => {}
    }
}

async fn run_local_or_dynamic(ctx: RuleContext) {
    if ctx.transport.is_closed() {
        ctx.set_failed(TunnelErrorCode::SessionClosed);
        return;
    }
    let bind_host = ctx.rule.bind_host.trim();
    if ctx.rule.bind_port == 0 {
        ctx.set_failed(TunnelErrorCode::InvalidRule);
        return;
    }
    let addr = tokio::select! {
        biased;
        _ = wait_cancelled(&ctx.session_cancel, &ctx.rule_cancel) => return,
        res = resolve_loopback_bind_addr(&ctx.resolver, bind_host, ctx.rule.bind_port) => res,
    };
    let addr = match addr {
        Ok(addr) => addr,
        Err(code) => {
            ctx.set_failed(code);
            return;
        }
    };

    let listener = match bind_loopback_listener(addr).await {
        Ok(listener) => listener,
        Err(err) => {
            // 裁定 R4：AddrInUse 严禁静默跨协议族回退。
            ctx.set_failed(map_bind_io_error(&err));
            return;
        }
    };
    let local_addr = match listener.local_addr() {
        Ok(addr) if addr.ip().is_loopback() => addr,
        Ok(_) => {
            ctx.set_failed(TunnelErrorCode::NonLoopbackBind);
            return;
        }
        Err(_) => {
            ctx.set_failed(TunnelErrorCode::BindFailed);
            return;
        }
    };
    let effective_host = local_addr.ip().to_string();
    let effective_port = local_addr.port();
    if !ctx.set_listening(effective_host, effective_port) {
        return;
    }

    let is_dynamic = ctx.rule.kind == TunnelKind::Dynamic;
    let target_host = ctx.rule.target_host.trim().to_string();
    let target_port = ctx.rule.target_port;

    loop {
        let accepted = tokio::select! {
            biased;
            _ = wait_cancelled(&ctx.session_cancel, &ctx.rule_cancel) => break,
            res = listener.accept() => res,
        };
        let (stream, _) = match accepted {
            Ok(pair) => pair,
            Err(_) => {
                tokio::task::yield_now().await;
                continue;
            }
        };
        let _ = stream.set_nodelay(true);
        let Ok(rule_permit) = ctx.rule_sem.clone().try_acquire_owned() else {
            drop(stream);
            continue;
        };
        let Ok(session_permit) = ctx.session_sem.clone().try_acquire_owned() else {
            drop(stream);
            continue;
        };
        let guard = ActiveConnGuard::new(
            Arc::clone(&ctx.sessions),
            Arc::clone(&ctx.emitter),
            ctx.session_id,
            ctx.rule.id,
            ctx.generation,
            Arc::clone(&ctx.active_connections),
            rule_permit,
            session_permit,
        );
        let transport = Arc::clone(&ctx.transport);
        let session_cancel = ctx.session_cancel.clone();
        let rule_cancel = ctx.rule_cancel.clone();
        if is_dynamic {
            tokio::spawn(async move {
                let _guard = guard;
                handle_socks5_connection(stream, transport, session_cancel, rule_cancel).await;
            });
        } else {
            let target_host = target_host.clone();
            tokio::spawn(async move {
                let _guard = guard;
                handle_local_connection(
                    stream,
                    transport,
                    target_host,
                    target_port,
                    session_cancel,
                    rule_cancel,
                )
                .await;
            });
        }
    }
}

async fn handle_local_connection(
    mut local_stream: TcpStream,
    transport: Arc<dyn TunnelTransport>,
    target_host: String,
    target_port: u16,
    session_cancel: CancelToken,
    rule_cancel: CancelToken,
) {
    let (orig_addr, orig_port) = originator_from_peer_addr(local_stream.peer_addr());
    let opened = tokio::select! {
        biased;
        _ = wait_cancelled(&session_cancel, &rule_cancel) => return,
        res = tokio::time::timeout(
            OPEN_DIRECT_TCPIP_TIMEOUT,
            transport.open_direct_tcpip(&target_host, target_port, &orig_addr, orig_port),
        ) => res,
    };
    let Ok(Ok(mut ssh_stream)) = opened else {
        return;
    };
    tokio::select! {
        biased;
        _ = wait_cancelled(&session_cancel, &rule_cancel) => {},
        _ = tokio::io::copy_bidirectional(&mut local_stream, &mut ssh_stream) => {},
    }
}

fn is_valid_socks5_domain(domain: &str) -> bool {
    !domain.is_empty()
        && !domain.chars().any(|c| {
            c.is_whitespace() || c.is_control() || is_forbidden_target_char(c)
        })
}

async fn write_socks5_reply<W: AsyncWrite + Unpin>(
    writer: &mut W,
    rep: u8,
    timeout: Duration,
) -> bool {
    let reply = [0x05, rep, 0x00, 0x01, 0, 0, 0, 0, 0, 0];
    matches!(
        tokio::time::timeout(timeout, writer.write_all(&reply)).await,
        Ok(Ok(()))
    )
}

/// 在裸异步流（无 `BufReader`，防粘包预读）上执行最小 RFC 1928 SOCKS5 握手。
async fn socks5_handshake<S: AsyncRead + AsyncWrite + Unpin>(
    stream: &mut S,
) -> Result<(String, u16), ()> {
    let mut greeting = [0u8; 2];
    stream.read_exact(&mut greeting).await.map_err(|_| ())?;
    if greeting[0] != 0x05 || greeting[1] == 0 {
        return Err(());
    }
    let mut methods = vec![0u8; usize::from(greeting[1])];
    stream.read_exact(&mut methods).await.map_err(|_| ())?;
    if !methods.contains(&0x00) {
        if stream.write_all(&[0x05, 0xFF]).await.is_ok() {
            let _ = stream.shutdown().await;
        }
        return Err(());
    }
    stream.write_all(&[0x05, 0x00]).await.map_err(|_| ())?;

    let mut header = [0u8; 4];
    stream.read_exact(&mut header).await.map_err(|_| ())?;
    if header[0] != 0x05 || header[2] != 0x00 {
        return Err(());
    }
    if header[1] != 0x01 {
        if stream
            .write_all(&[0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
            .await
            .is_ok()
        {
            let _ = stream.shutdown().await;
        }
        return Err(());
    }

    let target_host = match header[3] {
        0x01 => {
            let mut addr = [0u8; 4];
            stream.read_exact(&mut addr).await.map_err(|_| ())?;
            Ipv4Addr::from(addr).to_string()
        }
        0x04 => {
            let mut addr = [0u8; 16];
            stream.read_exact(&mut addr).await.map_err(|_| ())?;
            Ipv6Addr::from(addr).to_string()
        }
        0x03 => {
            let mut len = [0u8; 1];
            stream.read_exact(&mut len).await.map_err(|_| ())?;
            if len[0] == 0 {
                if stream
                    .write_all(&[0x05, 0x01, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                    .await
                    .is_ok()
                {
                    let _ = stream.shutdown().await;
                }
                return Err(());
            }
            let mut raw = vec![0u8; usize::from(len[0])];
            stream.read_exact(&mut raw).await.map_err(|_| ())?;
            let Ok(domain) = std::str::from_utf8(&raw) else {
                if stream
                    .write_all(&[0x05, 0x01, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                    .await
                    .is_ok()
                {
                    let _ = stream.shutdown().await;
                }
                return Err(());
            };
            if !is_valid_socks5_domain(domain) {
                if stream
                    .write_all(&[0x05, 0x01, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                    .await
                    .is_ok()
                {
                    let _ = stream.shutdown().await;
                }
                return Err(());
            }
            domain.to_string()
        }
        _ => {
            if stream
                .write_all(&[0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
                .await
                .is_ok()
            {
                let _ = stream.shutdown().await;
            }
            return Err(());
        }
    };

    let mut port_buf = [0u8; 2];
    stream.read_exact(&mut port_buf).await.map_err(|_| ())?;
    let target_port = u16::from_be_bytes(port_buf);
    if target_port == 0 {
        if stream
            .write_all(&[0x05, 0x01, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
            .await
            .is_ok()
        {
            let _ = stream.shutdown().await;
        }
        return Err(());
    }
    Ok((target_host, target_port))
}

async fn handle_socks5_connection(
    mut local_stream: TcpStream,
    transport: Arc<dyn TunnelTransport>,
    session_cancel: CancelToken,
    rule_cancel: CancelToken,
) {
    let (orig_addr, orig_port) = originator_from_peer_addr(local_stream.peer_addr());
    handle_socks5_stream(
        &mut local_stream,
        (orig_addr, orig_port),
        transport,
        session_cancel,
        rule_cancel,
        SOCKS5_HANDSHAKE_TIMEOUT,
    )
    .await;
}

async fn send_socks5_error_and_shutdown<S: AsyncWrite + Unpin>(
    stream: &mut S,
    rep: u8,
    session_cancel: &CancelToken,
    rule_cancel: &CancelToken,
    timeout: Duration,
) {
    let reply = [0x05, rep, 0x00, 0x01, 0, 0, 0, 0, 0, 0];
    let _ = tokio::select! {
        biased;
        _ = wait_cancelled(session_cancel, rule_cancel) => Ok(Ok(())),
        res = tokio::time::timeout(timeout, async {
            stream.write_all(&reply).await?;
            stream.shutdown().await
        }) => res,
    };
}

async fn handle_socks5_stream<S: AsyncRead + AsyncWrite + Unpin>(
    local_stream: &mut S,
    originator: (String, u16),
    transport: Arc<dyn TunnelTransport>,
    session_cancel: CancelToken,
    rule_cancel: CancelToken,
    handshake_timeout: Duration,
) {
    let handshake = tokio::select! {
        biased;
        _ = wait_cancelled(&session_cancel, &rule_cancel) => return,
        res = tokio::time::timeout(handshake_timeout, socks5_handshake(local_stream)) => res,
    };
    let Ok(Ok((target_host, target_port))) = handshake else {
        return;
    };

    let opened = tokio::select! {
        biased;
        _ = wait_cancelled(&session_cancel, &rule_cancel) => return,
        res = tokio::time::timeout(
            OPEN_DIRECT_TCPIP_TIMEOUT,
            transport.open_direct_tcpip(&target_host, target_port, &originator.0, originator.1),
        ) => res,
    };
    let mut ssh_stream = match opened {
        Ok(Ok(stream)) => stream,
        Ok(Err(TransportError::Refused)) => {
            send_socks5_error_and_shutdown(
                local_stream,
                0x05,
                &session_cancel,
                &rule_cancel,
                handshake_timeout,
            )
            .await;
            return;
        }
        Ok(Err(TransportError::Unreachable)) => {
            send_socks5_error_and_shutdown(
                local_stream,
                0x04,
                &session_cancel,
                &rule_cancel,
                handshake_timeout,
            )
            .await;
            return;
        }
        Ok(Err(_)) | Err(_) => {
            send_socks5_error_and_shutdown(
                local_stream,
                0x01,
                &session_cancel,
                &rule_cancel,
                handshake_timeout,
            )
            .await;
            return;
        }
    };

    let reply_ok = tokio::select! {
        biased;
        _ = wait_cancelled(&session_cancel, &rule_cancel) => false,
        ok = write_socks5_reply(local_stream, 0x00, handshake_timeout) => ok,
    };
    if !reply_ok {
        return;
    }

    tokio::select! {
        biased;
        _ = wait_cancelled(&session_cancel, &rule_cancel) => {},
        _ = tokio::io::copy_bidirectional(local_stream, &mut ssh_stream) => {},
    }
}

fn map_forward_error(err: TransportError) -> TunnelErrorCode {
    match err {
        TransportError::Closed => TunnelErrorCode::SessionClosed,
        _ => TunnelErrorCode::ServerDenied,
    }
}

fn make_remote_handler(ctx: &RuleContext) -> RemoteAcceptHandler {
    let sessions = Arc::clone(&ctx.sessions);
    let emitter = Arc::clone(&ctx.emitter);
    let session_id = ctx.session_id;
    let rule_id = ctx.rule.id;
    let generation = ctx.generation;
    let session_cancel = ctx.session_cancel.clone();
    let rule_cancel = ctx.rule_cancel.clone();
    let rule_sem = Arc::clone(&ctx.rule_sem);
    let session_sem = Arc::clone(&ctx.session_sem);
    let active_connections = Arc::clone(&ctx.active_connections);
    let target_host = ctx.rule.target_host.trim().to_string();
    let target_port = ctx.rule.target_port;

    Arc::new(move |incoming: IncomingRemoteChannel| {
        if session_cancel.is_cancelled() || rule_cancel.is_cancelled() {
            tokio::spawn(async move {
                incoming
                    .reject(RemoteRejectReason::AdministrativelyProhibited)
                    .await;
            });
            return;
        }
        let Ok(rule_permit) = rule_sem.clone().try_acquire_owned() else {
            tokio::spawn(async move {
                incoming.reject(RemoteRejectReason::ResourceShortage).await;
            });
            return;
        };
        let Ok(session_permit) = session_sem.clone().try_acquire_owned() else {
            tokio::spawn(async move {
                incoming.reject(RemoteRejectReason::ResourceShortage).await;
            });
            return;
        };
        let guard = ActiveConnGuard::new(
            Arc::clone(&sessions),
            Arc::clone(&emitter),
            session_id,
            rule_id,
            generation,
            Arc::clone(&active_connections),
            rule_permit,
            session_permit,
        );
        let session_cancel = session_cancel.clone();
        let rule_cancel = rule_cancel.clone();
        let target_host = target_host.clone();
        tokio::spawn(async move {
            let _guard = guard;
            let dialed = tokio::select! {
                biased;
                _ = wait_cancelled(&session_cancel, &rule_cancel) => {
                    incoming.reject(RemoteRejectReason::AdministrativelyProhibited).await;
                    return;
                }
                res = tokio::time::timeout(
                    REMOTE_DIAL_TIMEOUT,
                    TcpStream::connect((target_host.as_str(), target_port)),
                ) => res,
            };
            let Ok(Ok(mut local_stream)) = dialed else {
                incoming.reject(RemoteRejectReason::ConnectFailed).await;
                return;
            };
            let _ = local_stream.set_nodelay(true);
            let Ok(mut ssh_stream) = incoming.accept().await else {
                return;
            };
            tokio::select! {
                biased;
                _ = wait_cancelled(&session_cancel, &rule_cancel) => {},
                _ = tokio::io::copy_bidirectional(&mut local_stream, &mut ssh_stream) => {},
            }
        });
    })
}

async fn run_remote(ctx: RuleContext) {
    if ctx.transport.is_closed() {
        ctx.set_failed(TunnelErrorCode::SessionClosed);
        return;
    }
    let bind_host = ctx.rule.bind_host.trim().to_string();
    let key_host = bind_host.to_ascii_lowercase();
    let requested_port = ctx.rule.bind_port;
    let handler = make_remote_handler(&ctx);

    let active_reg = if requested_port > 0 {
        // 固定端口：必须在调用 tcpip_forward 前原子占位，防止第二条规则覆盖规则 1。
        if !ctx.transport.register_remote(&key_host, requested_port, handler) {
            ctx.set_failed(TunnelErrorCode::AddressInUse);
            return;
        }
        let reg = RemoteRegistration {
            bind_host: bind_host.clone(),
            key_host: key_host.clone(),
            port: requested_port,
            owner_gen: ctx.generation,
        };
        if !ctx.set_remote_registered(Some(reg.clone())) {
            // 尚未发布到 entry.remote_registered，本任务独占该注册项，直接回收。
            let _ = ctx.transport.unregister_remote(&key_host, requested_port);
            return;
        }
        let forwarded = tokio::select! {
            biased;
            _ = wait_cancelled(&ctx.session_cancel, &ctx.rule_cancel) => {
                let _ = ctx.unregister_remote_if_owned(&reg);
                return;
            }
            res = ctx.transport.tcpip_forward(&bind_host, requested_port) => res,
        };
        match forwarded {
            Ok(_) => reg,
            Err(err) => {
                let _ = ctx.unregister_remote_if_owned(&reg);
                ctx.set_failed(map_forward_error(err));
                return;
            }
        }
    } else {
        // 端口 0：先向服务器申请分配端口，再通过 Entry::Vacant 原子注册；若碰撞则立即 cancel。
        let forwarded = tokio::select! {
            biased;
            _ = wait_cancelled(&ctx.session_cancel, &ctx.rule_cancel) => return,
            res = ctx.transport.tcpip_forward(&bind_host, 0) => res,
        };
        let assigned = match forwarded {
            Ok(port) if port > 0 => port,
            Ok(_) => {
                ctx.set_failed(TunnelErrorCode::ServerDenied);
                return;
            }
            Err(err) => {
                ctx.set_failed(map_forward_error(err));
                return;
            }
        };
        if ctx.is_cancelled() {
            let _ = tokio::time::timeout(
                CANCEL_FORWARD_TIMEOUT,
                ctx.transport.cancel_tcpip_forward(&bind_host, assigned),
            )
            .await;
            return;
        }
        if !ctx.transport.register_remote(&key_host, assigned, handler) {
            let _ = tokio::time::timeout(
                CANCEL_FORWARD_TIMEOUT,
                ctx.transport.cancel_tcpip_forward(&bind_host, assigned),
            )
            .await;
            ctx.set_failed(TunnelErrorCode::AddressInUse);
            return;
        }
        let reg = RemoteRegistration {
            bind_host: bind_host.clone(),
            key_host: key_host.clone(),
            port: assigned,
            owner_gen: ctx.generation,
        };
        if !ctx.set_remote_registered(Some(reg.clone())) {
            // 尚未发布到 entry.remote_registered，本任务独占该注册项，直接回收。
            let _ = ctx.transport.unregister_remote(&key_host, assigned);
            let _ = tokio::time::timeout(
                CANCEL_FORWARD_TIMEOUT,
                ctx.transport.cancel_tcpip_forward(&bind_host, assigned),
            )
            .await;
            return;
        }
        reg
    };

    if !ctx.set_listening(bind_host.clone(), active_reg.port) {
        if ctx.unregister_remote_if_owned(&active_reg) {
            let _ = tokio::time::timeout(
                CANCEL_FORWARD_TIMEOUT,
                ctx.transport.cancel_tcpip_forward(&bind_host, active_reg.port),
            )
            .await;
        }
        return;
    }

    // 监听状态保持至会话或规则被取消（清理与 cancel_tcpip_forward 由 stop_rule/stop_session 统一执行）。
    wait_cancelled(&ctx.session_cancel, &ctx.rule_cancel).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicBool;
    use tokio::io::duplex;
    use tokio::sync::{mpsc, Notify};

    fn make_local_rule(bind_host: &str, bind_port: u16, target_host: &str, target_port: u16) -> TunnelRule {
        TunnelRule {
            id: Uuid::new_v4(),
            kind: TunnelKind::Local,
            bind_host: bind_host.to_string(),
            bind_port,
            target_host: target_host.to_string(),
            target_port,
            enabled: true,
        }
    }

    fn make_dynamic_rule(bind_host: &str, bind_port: u16) -> TunnelRule {
        TunnelRule {
            id: Uuid::new_v4(),
            kind: TunnelKind::Dynamic,
            bind_host: bind_host.to_string(),
            bind_port,
            target_host: String::new(),
            target_port: 0,
            enabled: true,
        }
    }

    fn make_remote_rule(bind_host: &str, bind_port: u16, target_host: &str, target_port: u16) -> TunnelRule {
        TunnelRule {
            id: Uuid::new_v4(),
            kind: TunnelKind::Remote,
            bind_host: bind_host.to_string(),
            bind_port,
            target_host: target_host.to_string(),
            target_port,
            enabled: true,
        }
    }

    fn reserve_free_port(addr: &str) -> u16 {
        let listener = std::net::TcpListener::bind((addr, 0)).expect("bind ephemeral port");
        listener.local_addr().expect("local_addr").port()
    }

    struct EventRecorder {
        events: Arc<Mutex<Vec<TunnelStatusSnapshot>>>,
        notify: Arc<Notify>,
    }

    impl EventRecorder {
        fn new() -> (Self, TunnelEventEmitter) {
            let events = Arc::new(Mutex::new(Vec::new()));
            let notify = Arc::new(Notify::new());
            let events_c = Arc::clone(&events);
            let notify_c = Arc::clone(&notify);
            let emitter: TunnelEventEmitter = Arc::new(move |snap| {
                events_c.lock().expect("events lock").push(snap);
                notify_c.notify_waiters();
            });
            (Self { events, notify }, emitter)
        }

        fn all(&self) -> Vec<TunnelStatusSnapshot> {
            self.events.lock().expect("events lock").clone()
        }

        async fn wait_for<F>(&self, timeout: Duration, mut pred: F) -> TunnelStatusSnapshot
        where
            F: FnMut(&TunnelStatusSnapshot) -> bool,
        {
            tokio::time::timeout(timeout, async {
                loop {
                    let notified = self.notify.notified();
                    if let Some(found) = self
                        .events
                        .lock()
                        .expect("events lock")
                        .iter()
                        .rev()
                        .find(|s| pred(s))
                        .cloned()
                    {
                        return found;
                    }
                    notified.await;
                }
            })
            .await
            .expect("timed out waiting for tunnel event")
        }
    }

    type ResolverBehavior =
        Arc<dyn Fn(&str, u16) -> BoxFuture<'static, std::io::Result<Vec<SocketAddr>>> + Send + Sync>;

    struct FakeResolver {
        behavior: ResolverBehavior,
    }

    impl HostResolver for FakeResolver {
        fn lookup_host<'a>(
            &'a self,
            host: &'a str,
            port: u16,
        ) -> BoxFuture<'a, std::io::Result<Vec<SocketAddr>>> {
            (self.behavior)(host, port)
        }
    }

    #[derive(Default)]
    struct FakeTransportState {
        closed: AtomicBool,
        forwards: Mutex<HashMap<(String, u16), RemoteAcceptHandler>>,
        forward_calls: Mutex<Vec<(String, u16)>>,
        cancel_calls: Mutex<Vec<(String, u16)>>,
        direct_calls: Mutex<Vec<(String, u16, String, u16)>>,
        assigned_port: Mutex<Option<u16>>,
        hang_cancel: AtomicBool,
        deny_forward: AtomicBool,
        direct_error: Mutex<Option<TransportError>>,
        direct_delay: Mutex<Option<Duration>>,
        forward_delay: Mutex<Option<Duration>>,
        cancel_delay: Mutex<Option<Duration>>,
        force_duplicate_on_assign: AtomicBool,
        connect_to_tcp_echo: AtomicBool,
        hold_direct_open: AtomicBool,
    }

    struct FakeTransport {
        state: Arc<FakeTransportState>,
    }

    impl FakeTransport {
        fn new() -> (Arc<Self>, Arc<FakeTransportState>) {
            let state = Arc::new(FakeTransportState::default());
            (Arc::new(Self { state: Arc::clone(&state) }), state)
        }
    }

    impl TunnelTransport for FakeTransport {
        fn open_direct_tcpip<'a>(
            &'a self,
            target_host: &'a str,
            target_port: u16,
            originator_addr: &'a str,
            originator_port: u16,
        ) -> BoxFuture<'a, Result<BoxTunnelStream, TransportError>> {
            let state = Arc::clone(&self.state);
            let target_host = target_host.to_string();
            let originator_addr = originator_addr.to_string();
            Box::pin(async move {
                state.direct_calls.lock().unwrap().push((
                    target_host.clone(),
                    target_port,
                    originator_addr,
                    originator_port,
                ));
                let delay = *state.direct_delay.lock().unwrap();
                if let Some(delay) = delay {
                    tokio::time::sleep(delay).await;
                }
                let err = *state.direct_error.lock().unwrap();
                if let Some(err) = err {
                    return Err(err);
                }
                if state.connect_to_tcp_echo.load(Ordering::SeqCst) {
                    let s = TcpStream::connect((target_host.as_str(), target_port))
                        .await
                        .map_err(|_| TransportError::Refused)?;
                    return Ok(Box::new(s) as BoxTunnelStream);
                }
                let (client_end, mut server_end) = duplex(8192);
                let hold = state.hold_direct_open.load(Ordering::SeqCst);
                tokio::spawn(async move {
                    if hold {
                        let mut buf = [0u8; 256];
                        while let Ok(n) = server_end.read(&mut buf).await {
                            if n == 0 {
                                break;
                            }
                        }
                        return;
                    }
                    let mut buf = [0u8; 4096];
                    loop {
                        match server_end.read(&mut buf).await {
                            Ok(0) => {
                                let _ = server_end.shutdown().await;
                                break;
                            }
                            Ok(n) => {
                                if server_end.write_all(&buf[..n]).await.is_err() {
                                    break;
                                }
                            }
                            Err(_) => break,
                        }
                    }
                });
                Ok(Box::new(client_end) as BoxTunnelStream)
            })
        }

        fn tcpip_forward<'a>(
            &'a self,
            bind_host: &'a str,
            bind_port: u16,
        ) -> BoxFuture<'a, Result<u16, TransportError>> {
            let state = Arc::clone(&self.state);
            let bind_host = bind_host.to_string();
            Box::pin(async move {
                state
                    .forward_calls
                    .lock()
                    .unwrap()
                    .push((bind_host.clone(), bind_port));
                let delay = *state.forward_delay.lock().unwrap();
                if let Some(delay) = delay {
                    tokio::time::sleep(delay).await;
                }
                if state.deny_forward.load(Ordering::SeqCst) {
                    return Err(TransportError::Denied);
                }
                if bind_port == 0 {
                    let port = state.assigned_port.lock().unwrap().unwrap_or(45000);
                    if state.force_duplicate_on_assign.load(Ordering::SeqCst) {
                        let key = (bind_host.trim().to_ascii_lowercase(), port);
                        state
                            .forwards
                            .lock()
                            .unwrap()
                            .entry(key)
                            .or_insert_with(|| Arc::new(|_| {}));
                    }
                    Ok(port)
                } else {
                    Ok(bind_port)
                }
            })
        }

        fn cancel_tcpip_forward<'a>(
            &'a self,
            bind_host: &'a str,
            bind_port: u16,
        ) -> BoxFuture<'a, Result<(), TransportError>> {
            let state = Arc::clone(&self.state);
            let bind_host = bind_host.to_string();
            Box::pin(async move {
                state
                    .cancel_calls
                    .lock()
                    .unwrap()
                    .push((bind_host, bind_port));
                if state.hang_cancel.load(Ordering::SeqCst) {
                    tokio::time::sleep(Duration::from_secs(30)).await;
                }
                let cancel_delay = *state.cancel_delay.lock().unwrap();
                if let Some(delay) = cancel_delay {
                    tokio::time::sleep(delay).await;
                }
                Ok(())
            })
        }

        fn is_closed(&self) -> bool {
            self.state.closed.load(Ordering::SeqCst)
        }

        fn register_remote(
            &self,
            bind_host: &str,
            bind_port: u16,
            handler: RemoteAcceptHandler,
        ) -> bool {
            let key = (bind_host.trim().to_ascii_lowercase(), bind_port);
            let mut map = self.state.forwards.lock().unwrap();
            if let std::collections::hash_map::Entry::Vacant(slot) = map.entry(key) {
                slot.insert(handler);
                true
            } else {
                false
            }
        }

        fn unregister_remote(&self, bind_host: &str, bind_port: u16) -> bool {
            let key = (bind_host.trim().to_ascii_lowercase(), bind_port);
            self.state.forwards.lock().unwrap().remove(&key).is_some()
        }
    }

    async fn spawn_echo_server() -> (SocketAddr, JoinHandle<()>) {
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("bind echo");
        let addr = listener.local_addr().expect("echo addr");
        let handle = tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    loop {
                        match sock.read(&mut buf).await {
                            Ok(0) => {
                                let _ = sock.shutdown().await;
                                break;
                            }
                            Ok(n) => {
                                if sock.write_all(&buf[..n]).await.is_err() {
                                    break;
                                }
                            }
                            Err(_) => break,
                        }
                    }
                });
            }
        });
        (addr, handle)
    }

    #[tokio::test]
    async fn local_forward_round_trip_and_half_close_eof() {
        let (echo_addr, echo_task) = spawn_echo_server().await;
        let (rec, emitter) = EventRecorder::new();
        let manager = TunnelManager::new(emitter);
        let (transport, state) = FakeTransport::new();
        state.connect_to_tcp_echo.store(true, Ordering::SeqCst);

        let port = reserve_free_port("127.0.0.1");
        let rule = make_local_rule("  127.0.0.1  ", port, "  127.0.0.1  ", echo_addr.port());
        manager.start_session_with_transport(1, transport, vec![rule.clone()]);

        let listening = rec
            .wait_for(Duration::from_secs(3), |s| {
                s.rule_id == rule.id && s.state == TunnelState::Listening
            })
            .await;
        assert_eq!(listening.effective_host.as_deref(), Some("127.0.0.1"));
        assert_eq!(listening.effective_port, Some(port));
        assert_eq!(listening.bind_host, "127.0.0.1");
        assert_eq!(listening.target_host, "127.0.0.1");

        let mut client = TcpStream::connect(("127.0.0.1", port))
            .await
            .expect("connect local forward");
        client.write_all(b"hello-m2b").await.expect("write");
        client.shutdown().await.expect("half close write");
        let mut resp = Vec::new();
        client.read_to_end(&mut resp).await.expect("read eof");
        assert_eq!(resp, b"hello-m2b");

        let calls = state.direct_calls.lock().unwrap().clone();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, "127.0.0.1");
        assert_eq!(calls[0].1, echo_addr.port());

        manager.stop_session(1).await;
        echo_task.abort();
    }

    #[tokio::test]
    async fn socks5_connect_ipv4_ipv6_domain_and_pipelined_bytes() {
        let (rec, emitter) = EventRecorder::new();
        let manager = TunnelManager::new(emitter);
        let (transport, state) = FakeTransport::new();
        let port = reserve_free_port("127.0.0.1");
        let rule = make_dynamic_rule("127.0.0.1", port);
        manager.start_session_with_transport(1, transport, vec![rule.clone()]);
        rec.wait_for(Duration::from_secs(3), |s| {
            s.rule_id == rule.id && s.state == TunnelState::Listening
        })
        .await;

        // Domain (ATYP=0x03) with NO client-side DNS + pipelined payload right after CONNECT
        let mut sock = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        sock.write_all(&[0x05, 0x01, 0x00]).await.unwrap();
        let mut method_resp = [0u8; 2];
        sock.read_exact(&mut method_resp).await.unwrap();
        assert_eq!(method_resp, [0x05, 0x00]);

        let domain = b"nonexistent.invalid.example";
        let mut req = vec![0x05, 0x01, 0x00, 0x03, domain.len() as u8];
        req.extend_from_slice(domain);
        req.extend_from_slice(&8080u16.to_be_bytes());
        // Pipeline application bytes immediately after CONNECT request.
        req.extend_from_slice(b"PIPELINED!");
        sock.write_all(&req).await.unwrap();

        let mut reply = [0u8; 10];
        sock.read_exact(&mut reply).await.unwrap();
        assert_eq!(reply[0], 0x05);
        assert_eq!(reply[1], 0x00);

        let mut echoed = [0u8; 10];
        sock.read_exact(&mut echoed).await.unwrap();
        assert_eq!(&echoed, b"PIPELINED!");

        // IPv4 (ATYP=0x01)
        let mut sock4 = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        sock4.write_all(&[0x05, 0x01, 0x00]).await.unwrap();
        sock4.read_exact(&mut method_resp).await.unwrap();
        sock4
            .write_all(&[0x05, 0x01, 0x00, 0x01, 10, 0, 0, 9, 0x00, 0x50])
            .await
            .unwrap();
        sock4.read_exact(&mut reply).await.unwrap();
        assert_eq!(reply[1], 0x00);

        // IPv6 (ATYP=0x04) — must send bare IPv6 without brackets
        let mut sock6 = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        sock6.write_all(&[0x05, 0x01, 0x00]).await.unwrap();
        sock6.read_exact(&mut method_resp).await.unwrap();
        let mut req6 = vec![0x05, 0x01, 0x00, 0x04];
        req6.extend_from_slice(&Ipv6Addr::LOCALHOST.octets());
        req6.extend_from_slice(&443u16.to_be_bytes());
        sock6.write_all(&req6).await.unwrap();
        sock6.read_exact(&mut reply).await.unwrap();
        assert_eq!(reply[1], 0x00);

        let calls = state.direct_calls.lock().unwrap().clone();
        assert_eq!(calls[0].0, "nonexistent.invalid.example");
        assert_eq!(calls[0].1, 8080);
        assert_eq!(calls[1].0, "10.0.0.9");
        assert_eq!(calls[1].1, 80);
        assert_eq!(calls[2].0, "::1");
        assert_eq!(calls[2].1, 443);

        manager.stop_session(1).await;
    }

    #[tokio::test]
    async fn socks5_rejects_invalid_methods_cmds_atyp_domain_and_port() {
        let (rec, emitter) = EventRecorder::new();
        let manager = TunnelManager::new(emitter);
        let (transport, state) = FakeTransport::new();
        let port = reserve_free_port("127.0.0.1");
        let rule = make_dynamic_rule("127.0.0.1", port);
        manager.start_session_with_transport(1, transport, vec![rule.clone()]);
        rec.wait_for(Duration::from_secs(3), |s| {
            s.rule_id == rule.id && s.state == TunnelState::Listening
        })
        .await;

        // Auth method without NO-AUTH (0x00) -> [0x05, 0xFF]
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(&[0x05, 0x01, 0x02]).await.unwrap();
        let mut m = [0u8; 2];
        s.read_exact(&mut m).await.unwrap();
        assert_eq!(m, [0x05, 0xFF]);

        // BIND (0x02) -> reply 0x07
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(&[0x05, 0x01, 0x00]).await.unwrap();
        s.read_exact(&mut m).await.unwrap();
        s.write_all(&[0x05, 0x02, 0x00, 0x01, 127, 0, 0, 1, 0x00, 0x50])
            .await
            .unwrap();
        let mut r = [0u8; 10];
        s.read_exact(&mut r).await.unwrap();
        assert_eq!(r[1], 0x07);

        // UDP ASSOCIATE (0x03) -> reply 0x07
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(&[0x05, 0x01, 0x00]).await.unwrap();
        s.read_exact(&mut m).await.unwrap();
        s.write_all(&[0x05, 0x03, 0x00, 0x01, 127, 0, 0, 1, 0x00, 0x50])
            .await
            .unwrap();
        s.read_exact(&mut r).await.unwrap();
        assert_eq!(r[1], 0x07);

        // Domain length 0 -> reply 0x01
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(&[0x05, 0x01, 0x00]).await.unwrap();
        s.read_exact(&mut m).await.unwrap();
        s.write_all(&[0x05, 0x01, 0x00, 0x03, 0x00, 0x00, 0x50])
            .await
            .unwrap();
        s.read_exact(&mut r).await.unwrap();
        assert_eq!(r[1], 0x01);

        // Invalid dst_port == 0 -> reply 0x01
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(&[0x05, 0x01, 0x00]).await.unwrap();
        s.read_exact(&mut m).await.unwrap();
        s.write_all(&[0x05, 0x01, 0x00, 0x01, 127, 0, 0, 1, 0x00, 0x00])
            .await
            .unwrap();
        s.read_exact(&mut r).await.unwrap();
        assert_eq!(r[1], 0x01);

        // Unknown ATYP (0x09) -> reply 0x08
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(&[0x05, 0x01, 0x00]).await.unwrap();
        s.read_exact(&mut m).await.unwrap();
        s.write_all(&[0x05, 0x01, 0x00, 0x09]).await.unwrap();
        s.read_exact(&mut r).await.unwrap();
        assert_eq!(r[1], 0x08);

        // Control char in domain -> reply 0x01
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(&[0x05, 0x01, 0x00]).await.unwrap();
        s.read_exact(&mut m).await.unwrap();
        s.write_all(&[0x05, 0x01, 0x00, 0x03, 0x03, b'a', b'\n', b'b', 0x00, 0x50])
            .await
            .unwrap();
        s.read_exact(&mut r).await.unwrap();
        assert_eq!(r[1], 0x01);

        // Bad VER in greeting (0x04) -> server closes without 0x05 reply
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(&[0x04, 0x01, 0x00]).await.unwrap();
        let mut one = [0u8; 1];
        assert!(matches!(s.read(&mut one).await, Ok(0) | Err(_)));

        // NMETHODS == 0 -> server closes immediately
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(&[0x05, 0x00]).await.unwrap();
        assert!(matches!(s.read(&mut one).await, Ok(0) | Err(_)));

        // Bad VER in request (0x04) -> server closes immediately
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(&[0x05, 0x01, 0x00]).await.unwrap();
        s.read_exact(&mut m).await.unwrap();
        s.write_all(&[0x04, 0x01, 0x00, 0x01, 127, 0, 0, 1, 0x00, 0x50])
            .await
            .unwrap();
        assert!(matches!(s.read(&mut one).await, Ok(0) | Err(_)));

        // Bad RSV in request (0x01) -> server closes immediately
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(&[0x05, 0x01, 0x00]).await.unwrap();
        s.read_exact(&mut m).await.unwrap();
        s.write_all(&[0x05, 0x01, 0x01, 0x01, 127, 0, 0, 1, 0x00, 0x50])
            .await
            .unwrap();
        assert!(matches!(s.read(&mut one).await, Ok(0) | Err(_)));

        // Invalid UTF-8 domain -> reply 0x01
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(&[0x05, 0x01, 0x00]).await.unwrap();
        s.read_exact(&mut m).await.unwrap();
        s.write_all(&[0x05, 0x01, 0x00, 0x03, 0x02, 0xFF, 0xFE, 0x00, 0x50])
            .await
            .unwrap();
        s.read_exact(&mut r).await.unwrap();
        assert_eq!(r[1], 0x01);

        // Bidi control char (\u{202E}) in domain -> reply 0x01
        let bidi_domain = "a\u{202E}b.example";
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(&[0x05, 0x01, 0x00]).await.unwrap();
        s.read_exact(&mut m).await.unwrap();
        let mut bidi_req = vec![0x05, 0x01, 0x00, 0x03, bidi_domain.len() as u8];
        bidi_req.extend_from_slice(bidi_domain.as_bytes());
        bidi_req.extend_from_slice(&80u16.to_be_bytes());
        s.write_all(&bidi_req).await.unwrap();
        s.read_exact(&mut r).await.unwrap();
        assert_eq!(r[1], 0x01);

        // None of the invalid requests should reach direct-tcpip.
        assert!(state.direct_calls.lock().unwrap().is_empty());

        manager.stop_session(1).await;
    }

    #[tokio::test(start_paused = true)]
    async fn localhost_resolve_timeout_and_non_loopback_fail_closed() {
        // 5s timeout -> bind_failed
        let resolver_timeout = Arc::new(FakeResolver {
            behavior: Arc::new(|_, _| {
                Box::pin(async {
                    tokio::time::sleep(Duration::from_secs(10)).await;
                    Ok(vec![SocketAddr::from((Ipv4Addr::LOCALHOST, 1080))])
                })
            }),
        });
        let (rec, emitter) = EventRecorder::new();
        let manager = TunnelManager::new_with_resolver(emitter, resolver_timeout);
        let (transport, _) = FakeTransport::new();
        let rule = make_local_rule("localhost", 18080, "127.0.0.1", 80);
        manager.start_session_with_transport(1, transport, vec![rule.clone()]);
        // Let spawned rule task enter tokio::time::timeout(5s, ...) before advancing virtual clock.
        for _ in 0..4 {
            tokio::task::yield_now().await;
        }
        tokio::time::advance(Duration::from_secs(6)).await;
        let snap = rec
            .wait_for(Duration::from_secs(1), |s| {
                s.rule_id == rule.id && s.state == TunnelState::Failed
            })
            .await;
        assert_eq!(snap.error_code, Some(TunnelErrorCode::BindFailed));
        manager.stop_session(1).await;

        // Mixed loopback + non-loopback -> non_loopback_bind (fail-closed!)
        let resolver_mixed = Arc::new(FakeResolver {
            behavior: Arc::new(|_, port| {
                Box::pin(async move {
                    Ok(vec![
                        SocketAddr::from((Ipv4Addr::LOCALHOST, port)),
                        SocketAddr::from((Ipv4Addr::new(192, 168, 1, 5), port)),
                    ])
                })
            }),
        });
        let (rec2, emitter2) = EventRecorder::new();
        let manager2 = TunnelManager::new_with_resolver(emitter2, resolver_mixed);
        let (transport2, _) = FakeTransport::new();
        let rule2 = make_local_rule("LOCALHOST", 18081, "127.0.0.1", 80);
        manager2.start_session_with_transport(2, transport2, vec![rule2.clone()]);
        let snap2 = rec2
            .wait_for(Duration::from_secs(1), |s| {
                s.rule_id == rule2.id && s.state == TunnelState::Failed
            })
            .await;
        assert_eq!(snap2.error_code, Some(TunnelErrorCode::NonLoopbackBind));
        manager2.stop_session(2).await;
    }

    #[tokio::test]
    async fn localhost_prefers_ipv4_and_does_not_fallback_to_ipv6_on_addr_in_use() {
        let port = reserve_free_port("127.0.0.1");
        let occupier = TcpListener::bind(("127.0.0.1", port)).await.unwrap();

        let resolver = Arc::new(FakeResolver {
            behavior: Arc::new(|_, port| {
                Box::pin(async move {
                    Ok(vec![
                        SocketAddr::from((Ipv6Addr::LOCALHOST, port)),
                        SocketAddr::from((Ipv4Addr::LOCALHOST, port)),
                    ])
                })
            }),
        });
        let (rec, emitter) = EventRecorder::new();
        let manager = TunnelManager::new_with_resolver(emitter, resolver);
        let (transport, _) = FakeTransport::new();
        let rule = make_local_rule("localhost", port, "127.0.0.1", 80);
        manager.start_session_with_transport(1, transport, vec![rule.clone()]);
        let snap = rec
            .wait_for(Duration::from_secs(2), |s| {
                s.rule_id == rule.id && s.state == TunnelState::Failed
            })
            .await;
        assert_eq!(snap.error_code, Some(TunnelErrorCode::AddressInUse));
        assert_eq!(snap.effective_host, None);
        drop(occupier);
        manager.stop_session(1).await;
    }

    #[tokio::test]
    async fn reject_non_loopback_names_for_local_and_dynamic() {
        for bad in ["0.0.0.0", "::", "localhost.", "127.0.0.2", "::ffff:127.0.0.1", "[::1]"] {
            let (rec, emitter) = EventRecorder::new();
            let manager = TunnelManager::new(emitter);
            let (transport, _) = FakeTransport::new();
            let rule = make_local_rule(bad, 18082, "127.0.0.1", 80);
            manager.start_session_with_transport(1, transport, vec![rule.clone()]);
            let snap = rec
                .wait_for(Duration::from_secs(1), |s| {
                    s.rule_id == rule.id && s.state == TunnelState::Failed
                })
                .await;
            assert_eq!(
                snap.error_code,
                Some(TunnelErrorCode::NonLoopbackBind),
                "expected NonLoopbackBind for {bad}"
            );
            manager.stop_session(1).await;
        }
    }

    #[tokio::test]
    async fn port_in_use_isolates_conflicting_rule_and_close_releases_socket() {
        let busy_port = reserve_free_port("127.0.0.1");
        let _occupier = TcpListener::bind(("127.0.0.1", busy_port)).await.unwrap();
        let ok_port = reserve_free_port("127.0.0.1");

        let (rec, emitter) = EventRecorder::new();
        let manager = TunnelManager::new(emitter);
        let (transport, _) = FakeTransport::new();
        let r_bad = make_local_rule("127.0.0.1", busy_port, "127.0.0.1", 80);
        let r_ok = make_local_rule("127.0.0.1", ok_port, "127.0.0.1", 80);
        manager.start_session_with_transport(1, transport, vec![r_bad.clone(), r_ok.clone()]);

        let bad_snap = rec
            .wait_for(Duration::from_secs(2), |s| {
                s.rule_id == r_bad.id && s.state == TunnelState::Failed
            })
            .await;
        let ok_snap = rec
            .wait_for(Duration::from_secs(2), |s| {
                s.rule_id == r_ok.id && s.state == TunnelState::Listening
            })
            .await;
        assert_eq!(bad_snap.error_code, Some(TunnelErrorCode::AddressInUse));
        assert_eq!(ok_snap.effective_port, Some(ok_port));

        // Closing session 1 immediately releases ok_port for rebind.
        manager.stop_session(1).await;
        let rebound = TcpListener::bind(("127.0.0.1", ok_port)).await;
        assert!(rebound.is_ok(), "socket must be released immediately after stop_session");
    }

    #[tokio::test]
    async fn multi_session_isolation() {
        let p1 = reserve_free_port("127.0.0.1");
        let p2 = reserve_free_port("127.0.0.1");
        let (rec, emitter) = EventRecorder::new();
        let manager = TunnelManager::new(emitter);
        let (t1, _) = FakeTransport::new();
        let (t2, _) = FakeTransport::new();
        let r1 = make_local_rule("127.0.0.1", p1, "127.0.0.1", 80);
        let r2 = make_local_rule("127.0.0.1", p2, "127.0.0.1", 80);
        manager.start_session_with_transport(1, t1, vec![r1.clone()]);
        manager.start_session_with_transport(2, t2, vec![r2.clone()]);
        rec.wait_for(Duration::from_secs(2), |s| {
            s.session_id == 1 && s.state == TunnelState::Listening
        })
        .await;
        rec.wait_for(Duration::from_secs(2), |s| {
            s.session_id == 2 && s.state == TunnelState::Listening
        })
        .await;

        manager.stop_session(1).await;
        let list2 = manager.list_session(2).unwrap();
        assert_eq!(list2.len(), 1);
        assert_eq!(list2[0].state, TunnelState::Listening);
        assert!(TcpStream::connect(("127.0.0.1", p2)).await.is_ok());

        manager.stop_session(2).await;
    }

    #[tokio::test]
    async fn remote_forward_port_zero_duplicate_guard_trim_and_dial_failure_reject() {
        let (echo_addr, echo_task) = spawn_echo_server().await;
        let (rec, emitter) = EventRecorder::new();
        let manager = TunnelManager::new(emitter);
        let (transport, state) = FakeTransport::new();
        *state.assigned_port.lock().unwrap() = Some(43210);

        let r1 = make_remote_rule("  LocalHost  ", 9000, "  127.0.0.1  ", echo_addr.port());
        let r_dup = make_remote_rule("localhost", 9000, "127.0.0.1", echo_addr.port());
        let r_zero = make_remote_rule("  127.0.0.1 ", 0, "127.0.0.1", echo_addr.port());
        manager.start_session_with_transport(
            1,
            transport,
            vec![r1.clone(), r_dup.clone(), r_zero.clone()],
        );

        let s1 = rec
            .wait_for(Duration::from_secs(2), |s| {
                s.rule_id == r1.id && s.state == TunnelState::Listening
            })
            .await;
        assert_eq!(s1.bind_host, "LocalHost");
        assert_eq!(s1.effective_port, Some(9000));

        let s_dup = rec
            .wait_for(Duration::from_secs(2), |s| {
                s.rule_id == r_dup.id && s.state == TunnelState::Failed
            })
            .await;
        assert_eq!(s_dup.error_code, Some(TunnelErrorCode::AddressInUse));
        // Rule 1 must still be registered!
        assert!(state.forwards.lock().unwrap().contains_key(&("localhost".into(), 9000)));

        let s_zero = rec
            .wait_for(Duration::from_secs(2), |s| {
                s.rule_id == r_zero.id && s.state == TunnelState::Listening
            })
            .await;
        assert_eq!(s_zero.effective_port, Some(43210));
        assert_eq!(s_zero.effective_host.as_deref(), Some("127.0.0.1"));

        // Dial success round-trip via registered callback for r1.
        let cb = state
            .forwards
            .lock()
            .unwrap()
            .get(&("localhost".into(), 9000))
            .cloned()
            .expect("r1 registered");
        let (mut remote_side, ssh_side) = duplex(4096);
        let (accepted_tx, mut accepted_rx) = mpsc::channel(1);
        let (rejected_tx, rejected_rx) = mpsc::channel(1);
        cb(IncomingRemoteChannel::new(
            Box::new(move || {
                Box::pin(async move {
                    let _ = accepted_tx.send(true).await;
                    Ok(Box::new(ssh_side) as BoxTunnelStream)
                })
            }),
            Box::new(move |reason| {
                Box::pin(async move {
                    let _ = rejected_tx.send(reason).await;
                })
            }),
        ));
        assert_eq!(accepted_rx.recv().await, Some(true));
        remote_side.write_all(b"remote-ok").await.unwrap();
        let mut out = [0u8; 9];
        remote_side.read_exact(&mut out).await.unwrap();
        assert_eq!(&out, b"remote-ok");
        drop(rejected_rx);

        // Stop cancels with exact trimmed original bind_host ("LocalHost")!
        manager.stop_session(1).await;
        let cancels = state.cancel_calls.lock().unwrap().clone();
        assert!(
            cancels.contains(&("LocalHost".into(), 9000)),
            "expected trimmed original bind_host in cancel calls, got {cancels:?}"
        );
        assert!(cancels.contains(&("127.0.0.1".into(), 43210)));

        // Dial failure rejects channel with ConnectFailed.
        let closed_port = reserve_free_port("127.0.0.1");
        let (t2, s2) = FakeTransport::new();
        let r_fail = make_remote_rule("127.0.0.1", 9100, "127.0.0.1", closed_port);
        manager.start_session_with_transport(2, t2, vec![r_fail.clone()]);
        rec.wait_for(Duration::from_secs(2), |s| {
            s.rule_id == r_fail.id && s.state == TunnelState::Listening
        })
        .await;
        let cb2 = s2
            .forwards
            .lock()
            .unwrap()
            .get(&("127.0.0.1".into(), 9100))
            .cloned()
            .unwrap();
        let (rej_tx, mut rej_rx) = mpsc::channel(1);
        cb2(IncomingRemoteChannel::new(
            Box::new(|| panic!("must not accept when local dial fails")),
            Box::new(move |reason| {
                Box::pin(async move {
                    let _ = rej_tx.send(reason).await;
                })
            }),
        ));
        let reason = tokio::time::timeout(Duration::from_secs(5), rej_rx.recv())
            .await
            .expect("reject timeout")
            .expect("reject reason");
        assert_eq!(reason, RemoteRejectReason::ConnectFailed);
        manager.stop_session(2).await;
        echo_task.abort();
    }

    #[tokio::test]
    async fn remote_port_zero_collision_cancels_immediately_and_fails() {
        let (rec, emitter) = EventRecorder::new();
        let manager = TunnelManager::new(emitter);
        let (transport, state) = FakeTransport::new();
        *state.assigned_port.lock().unwrap() = Some(44444);
        state
            .force_duplicate_on_assign
            .store(true, Ordering::SeqCst);

        let r = make_remote_rule("127.0.0.1", 0, "127.0.0.1", 8080);
        manager.start_session_with_transport(1, transport, vec![r.clone()]);
        let snap = rec
            .wait_for(Duration::from_secs(2), |s| {
                s.rule_id == r.id && s.state == TunnelState::Failed
            })
            .await;
        assert_eq!(snap.error_code, Some(TunnelErrorCode::AddressInUse));
        assert!(state
            .cancel_calls
            .lock()
            .unwrap()
            .contains(&("127.0.0.1".into(), 44444)));
        manager.stop_session(1).await;
    }

    #[tokio::test(start_paused = true)]
    async fn cancel_tcpip_forward_hang_is_bounded_by_3s() {
        let (rec, emitter) = EventRecorder::new();
        let manager = TunnelManager::new(emitter);
        let (transport, state) = FakeTransport::new();
        state.hang_cancel.store(true, Ordering::SeqCst);

        let r = make_remote_rule("127.0.0.1", 9200, "127.0.0.1", 8080);
        manager.start_session_with_transport(1, transport, vec![r.clone()]);
        rec.wait_for(Duration::from_secs(1), |s| {
            s.rule_id == r.id && s.state == TunnelState::Listening
        })
        .await;

        let stop = tokio::spawn({
            let sessions = Arc::clone(&manager.sessions);
            let stopping = Arc::clone(&manager.stopping);
            let emitter = Arc::clone(&manager.emitter);
            let resolver = Arc::clone(&manager.resolver);
            async move {
                let mgr = TunnelManager {
                    emitter,
                    resolver,
                    sessions,
                    stopping,
                };
                mgr.stop_session(1).await;
            }
        });
        tokio::task::yield_now().await;
        // Registry must be unregistered immediately before cancel finishes.
        assert!(!state.forwards.lock().unwrap().contains_key(&("127.0.0.1".into(), 9200)));
        tokio::time::advance(Duration::from_secs(4)).await;
        stop.await.expect("stop_session must complete within 3s timeout");
    }

    #[tokio::test(start_paused = true)]
    async fn revision_monotonic_and_active_connections_leading_trailing_never_drops_zero() {
        let (rec, emitter) = EventRecorder::new();
        let manager = TunnelManager::new(emitter);
        let (transport, state) = FakeTransport::new();
        state.hold_direct_open.store(true, Ordering::SeqCst);
        let port = reserve_free_port("127.0.0.1");
        let r = make_local_rule("127.0.0.1", port, "127.0.0.1", 80);
        manager.start_session_with_transport(1, transport, vec![r.clone()]);
        rec.wait_for(Duration::from_secs(1), |s| {
            s.rule_id == r.id && s.state == TunnelState::Listening
        })
        .await;

        let mut c1 = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let mut c2 = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        rec.wait_for(Duration::from_secs(1), |s| s.active_connections >= 1)
            .await;
        // Close both within the 100ms window.
        let _ = c1.shutdown().await;
        let _ = c2.shutdown().await;
        drop(c1);
        drop(c2);

        tokio::time::advance(Duration::from_millis(200)).await;
        let final_zero = rec
            .wait_for(Duration::from_secs(1), |s| {
                s.rule_id == r.id && s.state == TunnelState::Listening && s.active_connections == 0
            })
            .await;
        assert_eq!(final_zero.active_connections, 0);

        let all = rec.all();
        for win in all.windows(2) {
            assert!(
                win[1].revision > win[0].revision,
                "revision must strictly increase: {} -> {}",
                win[0].revision,
                win[1].revision
            );
        }
        manager.stop_session(1).await;
    }

    #[tokio::test]
    async fn generation_counter_prevents_stale_task_overwriting_restart() {
        let (rec, emitter) = EventRecorder::new();
        let manager = TunnelManager::new(emitter);
        let (transport, state) = FakeTransport::new();
        *state.forward_delay.lock().unwrap() = Some(Duration::from_millis(120));

        let r = make_remote_rule("127.0.0.1", 9300, "127.0.0.1", 8080);
        manager.start_session_with_transport(1, transport, vec![r.clone()]);
        // Immediately restart while first attempt is still connecting.
        tokio::time::sleep(Duration::from_millis(20)).await;
        *state.forward_delay.lock().unwrap() = Some(Duration::from_millis(10));
        manager.restart_rule(1, r.id).await.unwrap();

        let snap = rec
            .wait_for(Duration::from_secs(2), |s| {
                s.rule_id == r.id && s.state == TunnelState::Listening
            })
            .await;
        assert_eq!(snap.effective_port, Some(9300));
        // Wait past first attempt delay to confirm it doesn't overwrite state or unregister.
        tokio::time::sleep(Duration::from_millis(180)).await;
        let list = manager.list_session(1).unwrap();
        assert_eq!(list[0].state, TunnelState::Listening);
        assert!(state
            .forwards
            .lock()
            .unwrap()
            .contains_key(&("127.0.0.1".into(), 9300)));

        manager.stop_session(1).await;
    }

    #[tokio::test]
    async fn max_connections_per_rule_enforced() {
        let (rec, emitter) = EventRecorder::new();
        let manager = TunnelManager::new(emitter);
        let (transport, state) = FakeTransport::new();
        let r = make_remote_rule("127.0.0.1", 9400, "127.0.0.1", 8080);
        manager.start_session_with_transport(1, transport, vec![r.clone()]);
        rec.wait_for(Duration::from_secs(2), |s| {
            s.rule_id == r.id && s.state == TunnelState::Listening
        })
        .await;

        let cb = state
            .forwards
            .lock()
            .unwrap()
            .get(&("127.0.0.1".into(), 9400))
            .cloned()
            .unwrap();

        // Spawn a slow target listener that holds connections open.
        let target = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let tport = target.local_addr().unwrap().port();
        // Rebuild rule pointing to real holding target.
        manager.stop_session(1).await;
        let r2 = make_remote_rule("127.0.0.1", 9401, "127.0.0.1", tport);
        let (t2, s2) = FakeTransport::new();
        manager.start_session_with_transport(1, t2, vec![r2.clone()]);
        rec.wait_for(Duration::from_secs(2), |s| {
            s.rule_id == r2.id && s.state == TunnelState::Listening
        })
        .await;
        let cb2 = s2
            .forwards
            .lock()
            .unwrap()
            .get(&("127.0.0.1".into(), 9401))
            .cloned()
            .unwrap();
        drop(cb);

        let _holder = tokio::spawn(async move {
            let mut conns = Vec::new();
            while let Ok((c, _)) = target.accept().await {
                conns.push(c);
            }
        });

        let mut held = Vec::new();
        for _ in 0..MAX_CONNS_PER_RULE {
            let (remote_side, ssh_side) = duplex(1024);
            held.push(remote_side);
            let (rej_tx, _rej_rx) = mpsc::channel(1);
            cb2(IncomingRemoteChannel::new(
                Box::new(move || Box::pin(async move { Ok(Box::new(ssh_side) as BoxTunnelStream) })),
                Box::new(move |reason| {
                    Box::pin(async move {
                        let _ = rej_tx.send(reason).await;
                    })
                }),
            ));
        }

        // Wait until permits are occupied, then the 65th must get ResourceShortage.
        tokio::time::sleep(Duration::from_millis(50)).await;
        let (rej_tx, mut rej_rx) = mpsc::channel(1);
        cb2(IncomingRemoteChannel::new(
            Box::new(|| panic!("65th remote connection must be rejected")),
            Box::new(move |reason| {
                Box::pin(async move {
                    let _ = rej_tx.send(reason).await;
                })
            }),
        ));
        let reason = tokio::time::timeout(Duration::from_secs(2), rej_rx.recv())
            .await
            .expect("reject timeout")
            .expect("reason");
        assert_eq!(reason, RemoteRejectReason::ResourceShortage);

        drop(held);
        manager.stop_session(1).await;
    }

    /// `peer_addr()` 失败时安全回退 `("127.0.0.1", 0)`。
    #[test]
    fn originator_falls_back_on_peer_addr_error() {
        let err = std::io::Error::new(std::io::ErrorKind::NotConnected, "closed");
        assert_eq!(originator_from_peer_addr(Err(err)), (String::from("127.0.0.1"), 0));
        let ok: SocketAddr = "127.0.0.1:54321".parse().unwrap();
        assert_eq!(originator_from_peer_addr(Ok(ok)), (String::from("127.0.0.1"), 54321));
    }

    /// SOCKS5 握手超时覆盖最终状态回复 `write_all` 悬挂（零真实等待，虚拟时钟）。
    #[tokio::test(start_paused = true)]
    async fn socks5_handshake_timeout_covers_reply_write_stall() {
        struct StallReplyStream {
            input: std::io::Cursor<Vec<u8>>,
        }
        impl AsyncRead for StallReplyStream {
            fn poll_read(
                mut self: Pin<&mut Self>,
                cx: &mut std::task::Context<'_>,
                buf: &mut tokio::io::ReadBuf<'_>,
            ) -> std::task::Poll<std::io::Result<()>> {
                Pin::new(&mut self.input).poll_read(cx, buf)
            }
        }
        impl AsyncWrite for StallReplyStream {
            fn poll_write(
                self: Pin<&mut Self>,
                _cx: &mut std::task::Context<'_>,
                buf: &[u8],
            ) -> std::task::Poll<std::io::Result<usize>> {
                // Allow initial greeting reply [0x05, 0x00] (2 bytes), stall final reply (10 bytes).
                if buf.len() == 2 {
                    std::task::Poll::Ready(Ok(2))
                } else {
                    std::task::Poll::Pending
                }
            }
            fn poll_flush(
                self: Pin<&mut Self>,
                _cx: &mut std::task::Context<'_>,
            ) -> std::task::Poll<std::io::Result<()>> {
                std::task::Poll::Ready(Ok(()))
            }
            fn poll_shutdown(
                self: Pin<&mut Self>,
                _cx: &mut std::task::Context<'_>,
            ) -> std::task::Poll<std::io::Result<()>> {
                std::task::Poll::Ready(Ok(()))
            }
        }

        let mut bytes = vec![0x05, 0x01, 0x00];
        bytes.extend_from_slice(&[0x05, 0x01, 0x00, 0x01, 127, 0, 0, 1, 0x00, 0x50]);
        let mut stream = StallReplyStream {
            input: std::io::Cursor::new(bytes),
        };
        let (transport, _) = FakeTransport::new();
        let task = tokio::spawn(async move {
            handle_socks5_stream(
                &mut stream,
                (String::from("127.0.0.1"), 12345),
                transport,
                CancelToken::new(),
                CancelToken::new(),
                SOCKS5_HANDSHAKE_TIMEOUT,
            )
            .await;
        });
        tokio::task::yield_now().await;
        tokio::time::advance(SOCKS5_HANDSHAKE_TIMEOUT + Duration::from_millis(50)).await;
        tokio::time::timeout(Duration::from_secs(1), task)
            .await
            .expect("stalled reply write must exit after handshake timeout")
            .expect("task join");
    }

    /// `tunnel_stop` 幂等且不修改持久化规则的 `enabled` 字段（裁定 R1）。
    #[tokio::test]
    async fn tunnel_stop_is_idempotent_and_preserves_enabled_flag() {
        let port = reserve_free_port("127.0.0.1");
        let (rec, emitter) = EventRecorder::new();
        let manager = TunnelManager::new(emitter);
        let (transport, _) = FakeTransport::new();
        let r = make_local_rule("127.0.0.1", port, "127.0.0.1", 80);
        manager.start_session_with_transport(1, transport, vec![r.clone()]);
        rec.wait_for(Duration::from_secs(2), |s| {
            s.rule_id == r.id && s.state == TunnelState::Listening
        })
        .await;

        manager.stop_rule(1, r.id).await.unwrap();
        // Idempotent second stop + unknown session/rule stop must succeed.
        manager.stop_rule(1, r.id).await.unwrap();
        manager.stop_rule(999, Uuid::new_v4()).await.unwrap();

        let list = manager.list_session(1).unwrap();
        assert_eq!(list[0].state, TunnelState::Stopped);
        assert!(list[0].enabled, "stop_rule must not mutate persisted enabled flag");
        // Port is immediately re-bindable after stop_rule.
        assert!(TcpListener::bind(("127.0.0.1", port)).await.is_ok());

        manager.stop_session(1).await;
    }

    /// `localhost` 仅返回 IPv6 回环时绑定 `[::1]` 并回填 `effectiveHost = "::1"`。
    #[tokio::test]
    async fn localhost_ipv6_only_binds_ipv6_loopback() {
        let port = reserve_free_port("::1");
        let resolver = Arc::new(FakeResolver {
            behavior: Arc::new(|_, port| {
                Box::pin(async move { Ok(vec![SocketAddr::from((Ipv6Addr::LOCALHOST, port))]) })
            }),
        });
        let (rec, emitter) = EventRecorder::new();
        let manager = TunnelManager::new_with_resolver(emitter, resolver);
        let (transport, _) = FakeTransport::new();
        let r = make_local_rule("localhost", port, "127.0.0.1", 80);
        manager.start_session_with_transport(1, transport, vec![r.clone()]);
        let snap = rec
            .wait_for(Duration::from_secs(2), |s| {
                s.rule_id == r.id && s.state == TunnelState::Listening
            })
            .await;
        assert_eq!(snap.effective_host.as_deref(), Some("::1"));
        assert_eq!(snap.effective_port, Some(port));
        manager.stop_session(1).await;
    }

    /// Important #1: 并发双 `restart_rule` 与 `stop_rule`+`restart_rule` 串行化清理，
    /// 旧代绝不能注销或取消新代的远程转发。
    #[tokio::test]
    async fn concurrent_restart_and_stop_serialize_and_preserve_latest_generation() {
        let (rec, emitter) = EventRecorder::new();
        let manager = Arc::new(TunnelManager::new(emitter));
        let (transport, state) = FakeTransport::new();
        *state.cancel_delay.lock().unwrap() = Some(Duration::from_millis(80));
        *state.forward_delay.lock().unwrap() = Some(Duration::from_millis(30));

        let r = make_remote_rule("127.0.0.1", 9500, "127.0.0.1", 8080);
        manager.start_session_with_transport(1, transport, vec![r.clone()]);
        rec.wait_for(Duration::from_secs(2), |s| {
            s.rule_id == r.id && s.state == TunnelState::Listening
        })
        .await;

        // Fire two concurrent restarts + verify final generation stays Listening & registered.
        let m1 = Arc::clone(&manager);
        let m2 = Arc::clone(&manager);
        let (res1, res2) = tokio::join!(m1.restart_rule(1, r.id), m2.restart_rule(1, r.id));
        res1.unwrap();
        res2.unwrap();

        let snap = rec
            .wait_for(Duration::from_secs(2), |s| {
                s.rule_id == r.id && s.state == TunnelState::Listening
            })
            .await;
        assert_eq!(snap.effective_port, Some(9500));
        tokio::time::sleep(Duration::from_millis(150)).await;
        let list = manager.list_session(1).unwrap();
        assert_eq!(list[0].state, TunnelState::Listening);
        assert!(
            state
                .forwards
                .lock()
                .unwrap()
                .contains_key(&("127.0.0.1".into(), 9500)),
            "latest generation must remain registered after concurrent restarts"
        );

        // Concurrent stop + restart serialized by lifecycle_lock must not leave orphan forward.
        let m3 = Arc::clone(&manager);
        let m4 = Arc::clone(&manager);
        let _ = tokio::join!(m3.stop_rule(1, r.id), m4.restart_rule(1, r.id));
        tokio::time::sleep(Duration::from_millis(150)).await;
        let final_state = manager.list_session(1).unwrap()[0].state;
        let registered = state
            .forwards
            .lock()
            .unwrap()
            .contains_key(&("127.0.0.1".into(), 9500));
        assert_eq!(
            final_state == TunnelState::Listening || final_state == TunnelState::Connecting,
            registered,
            "registration must match final rule state (state={final_state:?}, registered={registered})"
        );
        manager.stop_session(1).await;
    }

    /// Important #2: SOCKS5 错误回复 `shutdown()` 在 tarpit 客户端下受超时与取消双重约束。
    #[tokio::test(start_paused = true)]
    async fn socks5_error_reply_shutdown_is_bounded_and_cancellable() {
        struct StallShutdownStream {
            input: std::io::Cursor<Vec<u8>>,
        }
        impl AsyncRead for StallShutdownStream {
            fn poll_read(
                mut self: Pin<&mut Self>,
                cx: &mut std::task::Context<'_>,
                buf: &mut tokio::io::ReadBuf<'_>,
            ) -> std::task::Poll<std::io::Result<()>> {
                Pin::new(&mut self.input).poll_read(cx, buf)
            }
        }
        impl AsyncWrite for StallShutdownStream {
            fn poll_write(
                self: Pin<&mut Self>,
                _cx: &mut std::task::Context<'_>,
                buf: &[u8],
            ) -> std::task::Poll<std::io::Result<usize>> {
                std::task::Poll::Ready(Ok(buf.len()))
            }
            fn poll_flush(
                self: Pin<&mut Self>,
                _cx: &mut std::task::Context<'_>,
            ) -> std::task::Poll<std::io::Result<()>> {
                std::task::Poll::Ready(Ok(()))
            }
            fn poll_shutdown(
                self: Pin<&mut Self>,
                _cx: &mut std::task::Context<'_>,
            ) -> std::task::Poll<std::io::Result<()>> {
                std::task::Poll::Pending
            }
        }

        // Case A: bounded by handshake_timeout
        let mut bytes = vec![0x05, 0x01, 0x00];
        bytes.extend_from_slice(&[0x05, 0x01, 0x00, 0x01, 127, 0, 0, 1, 0x00, 0x50]);
        let mut s1 = StallShutdownStream {
            input: std::io::Cursor::new(bytes.clone()),
        };
        let (t1, st1) = FakeTransport::new();
        *st1.direct_error.lock().unwrap() = Some(TransportError::Refused);
        let task1 = tokio::spawn(async move {
            handle_socks5_stream(
                &mut s1,
                (String::from("127.0.0.1"), 12345),
                t1,
                CancelToken::new(),
                CancelToken::new(),
                SOCKS5_HANDSHAKE_TIMEOUT,
            )
            .await;
        });
        for _ in 0..4 {
            tokio::task::yield_now().await;
        }
        tokio::time::advance(SOCKS5_HANDSHAKE_TIMEOUT + Duration::from_millis(50)).await;
        tokio::time::timeout(Duration::from_secs(1), task1)
            .await
            .expect("stalled error shutdown must exit on handshake timeout")
            .expect("join task1");

        // Case B: cancelled immediately on rule_cancel
        let mut s2 = StallShutdownStream {
            input: std::io::Cursor::new(bytes),
        };
        let (t2, st2) = FakeTransport::new();
        *st2.direct_error.lock().unwrap() = Some(TransportError::Refused);
        let rule_cancel = CancelToken::new();
        let rc2 = rule_cancel.clone();
        let task2 = tokio::spawn(async move {
            handle_socks5_stream(
                &mut s2,
                (String::from("127.0.0.1"), 12346),
                t2,
                CancelToken::new(),
                rc2,
                SOCKS5_HANDSHAKE_TIMEOUT,
            )
            .await;
        });
        for _ in 0..4 {
            tokio::task::yield_now().await;
        }
        rule_cancel.cancel();
        tokio::time::timeout(Duration::from_millis(200), task2)
            .await
            .expect("stalled error shutdown must abort immediately on cancel")
            .expect("join task2");
    }

    /// Important #3: `restart_rule` 为新代分配独立 `active_connections`，旧代排空不影响新代计数。
    #[tokio::test]
    async fn restart_rule_resets_active_connections_independently_of_draining_gen() {
        let target = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let tport = target.local_addr().unwrap().port();
        let _holder = tokio::spawn(async move {
            let mut conns = Vec::new();
            while let Ok((c, _)) = target.accept().await {
                conns.push(c);
            }
        });

        let (rec, emitter) = EventRecorder::new();
        let manager = TunnelManager::new(emitter);
        let (transport, state) = FakeTransport::new();
        let r = make_remote_rule("127.0.0.1", 9600, "127.0.0.1", tport);
        manager.start_session_with_transport(1, transport, vec![r.clone()]);
        rec.wait_for(Duration::from_secs(2), |s| {
            s.rule_id == r.id && s.state == TunnelState::Listening
        })
        .await;

        let cb1 = state
            .forwards
            .lock()
            .unwrap()
            .get(&("127.0.0.1".into(), 9600))
            .cloned()
            .unwrap();
        let (gen1_remote, gen1_ssh) = duplex(1024);
        cb1(IncomingRemoteChannel::new(
            Box::new(move || Box::pin(async move { Ok(Box::new(gen1_ssh) as BoxTunnelStream) })),
            Box::new(|_| Box::pin(async {})),
        ));
        rec.wait_for(Duration::from_secs(2), |s| {
            s.rule_id == r.id && s.active_connections == 1
        })
        .await;

        // Restart rule while gen1 connection is still open and draining.
        manager.restart_rule(1, r.id).await.unwrap();
        let gen2 = rec
            .wait_for(Duration::from_secs(2), |s| {
                s.rule_id == r.id && s.state == TunnelState::Listening && s.active_connections == 0
            })
            .await;
        assert_eq!(gen2.active_connections, 0);

        // Drop gen1 connection after gen2 is already listening; gen2 must stay at 0!
        drop(gen1_remote);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(manager.list_session(1).unwrap()[0].active_connections, 0);

        manager.stop_session(1).await;
    }

    /// Important #4: 并发 `stop_session` 等待同一会话正在执行的关闭屏障（不提前返回）。
    #[tokio::test(start_paused = true)]
    async fn concurrent_stop_session_waits_for_in_flight_shutdown_barrier() {
        let (rec, emitter) = EventRecorder::new();
        let manager = Arc::new(TunnelManager::new(emitter));
        let (transport, state) = FakeTransport::new();
        *state.cancel_delay.lock().unwrap() = Some(Duration::from_secs(2));

        let r = make_remote_rule("127.0.0.1", 9700, "127.0.0.1", 8080);
        manager.start_session_with_transport(1, transport, vec![r.clone()]);
        rec.wait_for(Duration::from_secs(1), |s| {
            s.rule_id == r.id && s.state == TunnelState::Listening
        })
        .await;

        let done1 = Arc::new(AtomicBool::new(false));
        let done2 = Arc::new(AtomicBool::new(false));
        let m1 = Arc::clone(&manager);
        let d1 = Arc::clone(&done1);
        let t1 = tokio::spawn(async move {
            m1.stop_session(1).await;
            d1.store(true, Ordering::SeqCst);
        });
        for _ in 0..4 {
            tokio::task::yield_now().await;
        }
        let m2 = Arc::clone(&manager);
        let d2 = Arc::clone(&done2);
        let t2 = tokio::spawn(async move {
            m2.stop_session(1).await;
            d2.store(true, Ordering::SeqCst);
        });
        for _ in 0..4 {
            tokio::task::yield_now().await;
        }
        // After 500ms (< 2s cancel_delay), NEITHER stop_session may have returned.
        tokio::time::advance(Duration::from_millis(500)).await;
        for _ in 0..4 {
            tokio::task::yield_now().await;
        }
        assert!(!done1.load(Ordering::SeqCst));
        assert!(
            !done2.load(Ordering::SeqCst),
            "second concurrent stop_session must wait for in-flight shutdown barrier"
        );

        tokio::time::advance(Duration::from_secs(2)).await;
        t1.await.unwrap();
        t2.await.unwrap();
        assert!(done1.load(Ordering::SeqCst));
        assert!(done2.load(Ordering::SeqCst));
        assert!(
            manager.stopping.lock().unwrap().is_empty(),
            "stopping barrier entry must be cleaned up after completion"
        );
    }

    /// Minor #6: 单会话总并发上限 `MAX_CONNS_PER_SESSION (256)` 跨多条规则强制生效。
    #[tokio::test]
    async fn max_connections_per_session_enforced() {
        let target = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let tport = target.local_addr().unwrap().port();
        let _holder = tokio::spawn(async move {
            let mut conns = Vec::new();
            while let Ok((c, _)) = target.accept().await {
                conns.push(c);
            }
        });

        let (rec, emitter) = EventRecorder::new();
        let manager = TunnelManager::new(emitter);
        let (transport, state) = FakeTransport::new();
        // 5 rules × 64/rule = 320 per-rule capacity > 256 session cap.
        let rules: Vec<TunnelRule> = (0..5)
            .map(|i| make_remote_rule("127.0.0.1", 9800 + i, "127.0.0.1", tport))
            .collect();
        manager.start_session_with_transport(1, transport, rules.clone());
        for rule in &rules {
            rec.wait_for(Duration::from_secs(2), |s| {
                s.rule_id == rule.id && s.state == TunnelState::Listening
            })
            .await;
        }

        let mut held = Vec::with_capacity(MAX_CONNS_PER_SESSION);
        for i in 0..MAX_CONNS_PER_SESSION {
            let port = 9800 + ((i / MAX_CONNS_PER_RULE) as u16);
            let cb = state
                .forwards
                .lock()
                .unwrap()
                .get(&("127.0.0.1".into(), port))
                .cloned()
                .unwrap();
            let (remote_side, ssh_side) = duplex(256);
            held.push(remote_side);
            cb(IncomingRemoteChannel::new(
                Box::new(move || Box::pin(async move { Ok(Box::new(ssh_side) as BoxTunnelStream) })),
                Box::new(|_| Box::pin(async {})),
            ));
        }
        tokio::time::sleep(Duration::from_millis(120)).await;

        // 257th connection on the 5th rule (which has only 0 rule permits used!) must be rejected with ResourceShortage.
        let cb5 = state
            .forwards
            .lock()
            .unwrap()
            .get(&("127.0.0.1".into(), 9804))
            .cloned()
            .unwrap();
        let (rej_tx, mut rej_rx) = mpsc::channel(1);
        cb5(IncomingRemoteChannel::new(
            Box::new(|| panic!("257th session connection must be rejected")),
            Box::new(move |reason| {
                Box::pin(async move {
                    let _ = rej_tx.send(reason).await;
                })
            }),
        ));
        let reason = tokio::time::timeout(Duration::from_secs(2), rej_rx.recv())
            .await
            .expect("reject timeout")
            .expect("reason");
        assert_eq!(reason, RemoteRejectReason::ResourceShortage);

        drop(held);
        manager.stop_session(1).await;
    }

    /// Minor #7: `start_session_with_transport` 防御性去重重复 `rule.id`。
    #[tokio::test]
    async fn duplicate_rule_ids_are_deduplicated_in_start_session() {
        let port = reserve_free_port("127.0.0.1");
        let (rec, emitter) = EventRecorder::new();
        let manager = TunnelManager::new(emitter);
        let (transport, _) = FakeTransport::new();
        let r1 = make_local_rule("127.0.0.1", port, "127.0.0.1", 80);
        let mut r_dup = make_local_rule("127.0.0.1", port + 1, "127.0.0.1", 80);
        r_dup.id = r1.id;

        manager.start_session_with_transport(1, transport, vec![r1.clone(), r_dup]);
        rec.wait_for(Duration::from_secs(2), |s| {
            s.rule_id == r1.id && s.state == TunnelState::Listening
        })
        .await;
        let list = manager.list_session(1).unwrap();
        assert_eq!(list.len(), 1, "duplicate rule.id must not create duplicate entries");
        assert_eq!(list[0].bind_port, port);
        manager.stop_session(1).await;
    }
}
