//! russh SSH 连接与认证（协议层）。
//!
//! - [`SshSession::connect`]：TCP 连接 → 主机指纹校验（TOFU，见
//!   [`HostKeyConfirm`]）→ 认证（[`SshAuth`]），三者依次完成，任一失败即返回
//!   [`SshError`]（认证失败 [`SshError::Auth`]、指纹变更 [`SshError::HostKeyChanged`]、
//!   连接/握手失败 [`SshError::Connect`] 可区分）。
//! - [`SshSession::shell_channel`]：申请会话通道并请求 pty + shell，返回的
//!   `russh::Channel` 供终端层直接读写。
//! - [`SshSession::disconnect`]：发送断开报文；已断开的会话为无操作。
//! - [`SftpSession::sha256_remote`]：校验读取（F5 Task 5-3b）——远端文件
//!   分块 SHA256，每块消费共享带宽预算；本地等价实现为
//!   [`sha256_local_file`]（不受网络限速）。
//! - 状态语义对齐 design-spec §7 图签状态格（未校验/协商中/已建立/失败/断开）；
//!   本模块只提供协议层原语，状态推进由上层会话服务（Task 8）驱动。

mod auth;
mod bandwidth;
mod hash;
mod hostkeys;
mod sftp;
mod two_factor;

pub use auth::{load_key, SshAuth};
pub use bandwidth::BandwidthLimiter;
pub use hash::{ensure_sha256_match, sha256_local_file};
pub use hostkeys::{
    HostKeyConfirm, HostKeyDecision, HostKeyPrompt, HostKeyPromptInfo, KnownHostEntry, KnownHosts,
    ReplaceOutcome,
};
pub use sftp::{source_fingerprint, RemoteEntry, SftpSession, TransferFingerprint};
pub use two_factor::{
    classify_kbd_challenge, classify_kbd_prompt, sanitize_kbd_text, validate_two_factor_decision,
    ClassifiedKbdChallenge, KbdPromptKind, TwoFactorDecision, TwoFactorPrompt, TwoFactorPromptInfo,
    TwoFactorPromptItem, MAX_KBD_INSTRUCTIONS_CHARS, MAX_KBD_NAME_CHARS, MAX_KBD_PROMPTS,
    MAX_KBD_PROMPT_CHARS, MAX_KBD_RESPONSE_BYTES, MAX_KBD_ROUNDS,
};

/// 通道消息类型（`russh::Channel` 的 `wait` 流产出）；从 ssh 模块重导出，
/// 供终端层与测试使用而不必直接依赖 russh 路径。
pub use russh::ChannelMsg;
/// 服务器发起通道的拒绝原因枚举；供上层远程转发回调使用。
pub use russh::ChannelOpenFailure;
/// 服务器发起通道的应答句柄；供上层远程转发回调使用。
pub use russh::client::ChannelOpenHandle;

/// Ssh 会话通道读写半的类型别名（`SshSession::shell_channel` 返回的通道经
/// `split` 产出读半/写半；读半由事件泵私有，写半供 write/resize/close 使用）。
/// 以别名重导出使会话服务（Task 8）无需直接依赖 russh。
pub type SshChannelReadHalf = russh::ChannelReadHalf;
pub type SshChannelWriteHalf = russh::ChannelWriteHalf<russh::client::Msg>;
/// SSH 转发通道的 `AsyncRead + AsyncWrite` 流类型别名。
pub type SshChannelStream = russh::ChannelStream<russh::client::Msg>;

use std::collections::HashMap;
use std::fmt;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use russh::client::{self, Handle};
use russh::keys::PublicKeyOrCertificate;
use zeroize::Zeroizing;

use crate::credentials::CredentialKind;

/// 未请求服务端主动通道拒绝告警的限频汇总窗口。
const REJECT_WARN_WINDOW: Duration = Duration::from_secs(60);

/// 服务端通过 `forwarded-tcpip` 发起且已命中活跃注册表的连接请求。
///
/// `reply` 若在未调用 `accept`/`reject` 前被 drop，russh 会自动发送
/// `ChannelOpenFailure::AdministrativelyProhibited`。
pub struct ForwardedTcpIpRequest {
    pub channel: russh::Channel<russh::client::Msg>,
    pub reply: ChannelOpenHandle,
    pub connected_address: String,
    pub connected_port: u16,
    pub originator_address: String,
    pub originator_port: u32,
}

/// 活跃 `forwarded-tcpip` 注册表回调：必须在回调内保持非阻塞（通常仅做
/// `try_acquire_owned` 与 `tokio::spawn`），不得直接执行拨号或阻塞 IO。
pub type ForwardedTcpIpCallback = Arc<dyn Fn(ForwardedTcpIpRequest) + Send + Sync>;

#[derive(Default)]
struct RejectLogWindow {
    window_started: Option<Instant>,
    suppressed: u64,
}

/// 每会话专属的 `forwarded-tcpip` 活跃转发注册表（默认空，fail-closed）。
///
/// 内部使用 `std::sync::Mutex`，仅在内存中做查表/增删与 `Arc::clone`，
/// **绝不**跨越 `.await` 持锁。同时内置按通道类型分桶的 60s 限频告警状态，
/// 防止恶意服务端刷通道打爆日志。
#[derive(Default)]
pub struct ForwardedTcpIpRegistry {
    entries: Mutex<HashMap<(String, u16), ForwardedTcpIpCallback>>,
    reject_logs: Mutex<HashMap<&'static str, RejectLogWindow>>,
}

impl fmt::Debug for ForwardedTcpIpRegistry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let len = self
            .entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .len();
        f.debug_struct("ForwardedTcpIpRegistry")
            .field("active_forwards", &len)
            .finish()
    }
}

impl ForwardedTcpIpRegistry {
    /// 创建一个空的 fail-closed 注册表。
    pub fn new() -> Self {
        Self::default()
    }

    fn normalize_key(bind_host: &str, bind_port: u16) -> (String, u16) {
        (bind_host.trim().to_ascii_lowercase(), bind_port)
    }

    /// 原子检查并注册 `(bind_host.trim().to_ascii_lowercase(), bind_port)`。
    ///
    /// 若该键已被占用，立即返回 `false` 且绝不覆盖既有回调。
    pub fn try_register(
        &self,
        bind_host: &str,
        bind_port: u16,
        callback: ForwardedTcpIpCallback,
    ) -> bool {
        let key = Self::normalize_key(bind_host, bind_port);
        let mut guard = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        if let std::collections::hash_map::Entry::Vacant(slot) = guard.entry(key) {
            slot.insert(callback);
            true
        } else {
            false
        }
    }

    /// 移除指定 `(bind_host, bind_port)` 的活跃注册项；存在并移除时返回 `true`。
    pub fn unregister(&self, bind_host: &str, bind_port: u16) -> bool {
        let key = Self::normalize_key(bind_host, bind_port);
        self.entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&key)
            .is_some()
    }

    /// 按精确规范化键查找回调（锁内仅 `Arc::clone`，不跨 `.await`）。
    pub fn get(&self, bind_host: &str, bind_port: u16) -> Option<ForwardedTcpIpCallback> {
        let key = Self::normalize_key(bind_host, bind_port);
        self.entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            .cloned()
    }

    /// 清空全部活跃注册项。
    pub fn clear(&self) {
        self.entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
    }

    /// 当前已注册的活跃转发条数。
    pub fn len(&self) -> usize {
        self.entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .len()
    }

    /// 注册表是否为空。
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// 限频记录指定类型的未请求通道拒绝事件。
    ///
    /// 返回 `Some(suppressed)` 表示调用方应立即输出 warn（其中 `suppressed`
    /// 为上一 60s 窗口内被抑制的次数）；返回 `None` 表示本次处于窗口内已被合并。
    pub fn check_reject_log_at(&self, kind: &'static str, now: Instant) -> Option<u64> {
        let mut guard = self.reject_logs.lock().unwrap_or_else(|e| e.into_inner());
        let state = guard.entry(kind).or_default();
        match state.window_started {
            None => {
                state.window_started = Some(now);
                state.suppressed = 0;
                Some(0)
            }
            Some(started) if now.duration_since(started) >= REJECT_WARN_WINDOW => {
                let suppressed = state.suppressed;
                state.window_started = Some(now);
                state.suppressed = 0;
                Some(suppressed)
            }
            Some(_) => {
                state.suppressed = state.suppressed.saturating_add(1);
                None
            }
        }
    }

    fn warn_rejected<F: FnOnce() -> String>(&self, kind: &'static str, make_detail: F) {
        if let Some(suppressed) = self.check_reject_log_at(kind, Instant::now()) {
            let detail = make_detail();
            if suppressed > 0 {
                log::warn!(
                    "rejected unsolicited ssh channel kind={kind} detail={detail} suppressed_prev_window={suppressed}"
                );
            } else {
                log::warn!(
                    "rejected unsolicited ssh channel kind={kind} detail={detail}"
                );
            }
        }
    }
}

/// 过滤日志字段中的控制/Bidi/零宽字符并限制长度，防止恶意服务端注入日志。
fn sanitize_log_field(value: &str) -> String {
    const MAX_LEN: usize = 128;
    let mut out = String::with_capacity(value.len().min(MAX_LEN));
    for ch in value.chars().take(MAX_LEN) {
        if crate::credential_target::is_forbidden_target_char(ch) || ch.is_control() {
            out.push('?');
        } else {
            out.push(ch);
        }
    }
    out
}

/// SSH 连接配置与认证材料。
#[derive(Clone)]
pub struct SshConfig {
    /// 主机名或 IP。
    pub host: String,
    /// 端口（通常 22）。
    pub port: u16,
    /// 登录用户名。
    pub username: String,
    /// 认证材料。
    pub auth: SshAuth,
}

impl fmt::Debug for SshConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // 认证材料经 SshAuth 的 Debug 已脱敏；此处仅呈现连接标识。
        f.debug_struct("SshConfig")
            .field("host", &self.host)
            .field("port", &self.port)
            .field("username", &self.username)
            .field("auth", &self.auth)
            .finish()
    }
}

/// SSH 层错误。
#[derive(Debug, thiserror::Error)]
pub enum SshError {
    /// 认证失败：口令被拒绝或公钥不被服务器接受。
    #[error("ssh authentication failed")]
    Auth,
    /// 服务器主机指纹与 known_hosts 已存记录不符（疑似中间人攻击）；
    /// 携带旧（已记录）与新（本次出示）指纹，供交互流程展示与确认。
    #[error("ssh host key fingerprint changed")]
    HostKeyChanged { stored: String, presented: String },
    /// 用户拒绝主机指纹确认（首连或指纹变更）：连接中止，known_hosts 不写入。
    #[error("ssh host key rejected")]
    HostKeyRejected,
    /// 主机指纹确认超时（等待用户答复超过期限）：连接中止。
    #[error("ssh host key prompt timed out")]
    HostKeyPromptTimeout,
    /// 指纹记录写入失败（known_hosts 不可写等）：连接中止（fail closed）。
    #[error("ssh host key write failed: {0}")]
    HostKeyWriteFailed(String),
    /// 指纹变更加锁 CAS 冲突：记录已被其他连接更新；本次不写文件，需重试。
    #[error("ssh host key record conflict")]
    HostKeyRecordConflict,
    /// 服务器要求两步验证但当前调用为非交互模式（无可用 TOTP 且无交互回调）。
    #[error("ssh two-factor authentication required")]
    TwoFactorRequired,
    /// 用户取消了两步验证交互提示。
    #[error("ssh two-factor authentication cancelled")]
    TwoFactorCancelled,
    /// 两步验证交互提示等待超时。
    #[error("ssh two-factor authentication timed out")]
    TwoFactorTimeout,
    /// 认证材料无效：PEM 解析失败、密钥口令错误、口令非 UTF-8 等。
    #[error("invalid ssh credential: {0}")]
    Credential(String),
    /// 连接建立或 SSH 握手失败（TCP 失败、协议错误、算法协商失败等）。
    #[error("ssh connect failed: {0}")]
    Connect(String),
    /// 本地 IO 错误（known_hosts 文件读写等）。
    #[error("ssh io error: {0}")]
    Io(#[from] std::io::Error),
}

impl From<russh::Error> for SshError {
    fn from(e: russh::Error) -> Self {
        // russh 协议层错误统一归入连接/握手失败族，原文随 Display 呈现。
        SshError::Connect(e.to_string())
    }
}

/// russh 客户端配置：默认值 + keepalive（15 秒间隔 × 连续 4 次无应答即判死，
/// 静默断网约 60 秒内转为连接关闭，上层据此收到 Closed 事件而非无限悬挂）。
/// 字段名对齐 russh 0.65.2 `client::Config`（`keepalive_interval: Option<Duration>` /
/// `keepalive_max: usize`），其余字段保持 russh 默认。
fn client_config() -> client::Config {
    client::Config {
        keepalive_interval: Some(std::time::Duration::from_secs(15)),
        keepalive_max: 4,
        ..client::Config::default()
    }
}

/// TCP keepalive 空闲起点（秒）：与协议层 keepalive 同起点，网络层先行探测。
const TCP_KEEPALIVE_IDLE: std::time::Duration = std::time::Duration::from_secs(15);
/// TCP keepalive 探测间隔（秒）。
const TCP_KEEPALIVE_INTERVAL: std::time::Duration = std::time::Duration::from_secs(5);

/// 对已建立的 TCP 连接启用 socket keepalive（idle=15s、interval=5s）。
///
/// 平台差异：部分平台不支持 interval/retries 选项（socket2 对应 API 本身按
/// 平台裁剪）；设置失败由调用方降级为 warn 日志，不阻断 SSH 连接。
fn apply_tcp_keepalive(stream: &tokio::net::TcpStream) -> std::io::Result<()> {
    let keepalive = socket2::TcpKeepalive::new()
        .with_time(TCP_KEEPALIVE_IDLE)
        .with_interval(TCP_KEEPALIVE_INTERVAL);
    socket2::SockRef::from(stream).set_tcp_keepalive(&keepalive)
}

/// russh 客户端回调：主机指纹校验走 [`hostkeys`] 策略；全部 7 个
/// 默认 accept 的服务端主动开通道回调均显式覆写为 fail-closed。
struct SessionHandler {
    host: String,
    port: u16,
    confirm: HostKeyConfirm,
    /// 握手校验通过时记录服务器出示指纹（供已建立态图签显示；E2 顺手①
    /// 避免会话建立后二次读盘导致清除/重建窗口下显示"—"）。
    verified_fingerprint: Arc<Mutex<Option<String>>>,
    /// 本会话专属的 `forwarded-tcpip` 活跃注册表（初始为空，默认拒绝）。
    forwarded_registry: Arc<ForwardedTcpIpRegistry>,
}

// 编译期确认 `russh::client::Handle<SessionHandler>` 满足 `Send + Sync`：
// 满足时 `SshTunnelClient` 直接持有 `Arc<Handle<SessionHandler>>` 实现无锁并发。
const _: () = {
    fn assert_send_sync<T: Send + Sync>() {}
    let _ = assert_send_sync::<Handle<SessionHandler>>;
};

impl client::Handler for SessionHandler {
    type Error = SshError;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> Result<bool, SshError> {
        let accepted =
            hostkeys::verify_host_key(&mut self.confirm, &self.host, self.port, server_public_key)
                .await?;
        if accepted {
            *self
                .verified_fingerprint
                .lock()
                .unwrap_or_else(|e| e.into_inner()) =
                Some(hostkeys::fingerprint_of(server_public_key));
        }
        Ok(accepted)
    }

    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: russh::Channel<russh::client::Msg>,
        connected_address: &str,
        connected_port: u32,
        originator_address: &str,
        originator_port: u32,
        reply: ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<(), SshError> {
        let Some(port) = u16::try_from(connected_port).ok().filter(|&p| p != 0) else {
            self.forwarded_registry.warn_rejected("forwarded_tcpip", || {
                format!(
                    "addr={} port={connected_port} reason=invalid_port",
                    sanitize_log_field(connected_address)
                )
            });
            reply
                .reject(russh::ChannelOpenFailure::AdministrativelyProhibited)
                .await;
            return Ok(());
        };
        let Some(callback) = self.forwarded_registry.get(connected_address, port) else {
            self.forwarded_registry.warn_rejected("forwarded_tcpip", || {
                format!(
                    "addr={} port={port} reason=unregistered",
                    sanitize_log_field(connected_address)
                )
            });
            reply
                .reject(russh::ChannelOpenFailure::AdministrativelyProhibited)
                .await;
            return Ok(());
        };
        let request = ForwardedTcpIpRequest {
            channel,
            reply,
            connected_address: connected_address.to_string(),
            connected_port: port,
            originator_address: originator_address.to_string(),
            originator_port,
        };
        // 不阻塞 russh 事件循环：将回调调度到独立异步任务中执行。
        tokio::spawn(async move {
            callback(request);
        });
        Ok(())
    }

    async fn server_channel_open_forwarded_streamlocal(
        &mut self,
        _channel: russh::Channel<russh::client::Msg>,
        socket_path: &str,
        reply: ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<(), SshError> {
        self.forwarded_registry
            .warn_rejected("forwarded_streamlocal", || {
                format!("socket={}", sanitize_log_field(socket_path))
            });
        reply
            .reject(russh::ChannelOpenFailure::AdministrativelyProhibited)
            .await;
        Ok(())
    }

    async fn server_channel_open_agent_forward(
        &mut self,
        _channel: russh::Channel<russh::client::Msg>,
        reply: ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<(), SshError> {
        self.forwarded_registry
            .warn_rejected("agent_forward", || String::from("unsolicited"));
        reply
            .reject(russh::ChannelOpenFailure::AdministrativelyProhibited)
            .await;
        Ok(())
    }

    async fn server_channel_open_session(
        &mut self,
        _channel: russh::Channel<russh::client::Msg>,
        reply: ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<(), SshError> {
        self.forwarded_registry
            .warn_rejected("session", || String::from("unsolicited"));
        reply
            .reject(russh::ChannelOpenFailure::AdministrativelyProhibited)
            .await;
        Ok(())
    }

    async fn server_channel_open_direct_tcpip(
        &mut self,
        _channel: russh::Channel<russh::client::Msg>,
        host_to_connect: &str,
        port_to_connect: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<(), SshError> {
        self.forwarded_registry.warn_rejected("direct_tcpip", || {
            format!(
                "host={} port={port_to_connect}",
                sanitize_log_field(host_to_connect)
            )
        });
        reply
            .reject(russh::ChannelOpenFailure::AdministrativelyProhibited)
            .await;
        Ok(())
    }

    async fn server_channel_open_direct_streamlocal(
        &mut self,
        _channel: russh::Channel<russh::client::Msg>,
        socket_path: &str,
        reply: ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<(), SshError> {
        self.forwarded_registry
            .warn_rejected("direct_streamlocal", || {
                format!("socket={}", sanitize_log_field(socket_path))
            });
        reply
            .reject(russh::ChannelOpenFailure::AdministrativelyProhibited)
            .await;
        Ok(())
    }

    async fn server_channel_open_x11(
        &mut self,
        _channel: russh::Channel<russh::client::Msg>,
        originator_address: &str,
        originator_port: u32,
        reply: ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> Result<(), SshError> {
        self.forwarded_registry.warn_rejected("x11", || {
            format!(
                "originator={} port={originator_port}",
                sanitize_log_field(originator_address)
            )
        });
        reply
            .reject(russh::ChannelOpenFailure::AdministrativelyProhibited)
            .await;
        Ok(())
    }
}

/// SSH 连接阶段（Round 4 连接过程展示）：拨号 → 握手 → 认证 → 终端请求 → shell 请求。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnectStage {
    /// TCP 拨号。
    Dial,
    /// SSH 版本交换与密钥协商（含主机指纹校验）。
    Handshake,
    /// 用户认证。
    Auth,
    /// pty 请求（含服务器确认）。
    Pty,
    /// shell 请求（含服务器确认）。
    Shell,
}

impl ConnectStage {
    /// 事件载荷用的阶段名（snake_case，与前端 i18n key 尾段一致）。
    pub fn as_str(self) -> &'static str {
        match self {
            ConnectStage::Dial => "dial",
            ConnectStage::Handshake => "handshake",
            ConnectStage::Auth => "auth",
            ConnectStage::Pty => "pty",
            ConnectStage::Shell => "shell",
        }
    }
}

/// 连接阶段回调：收到 `(阶段, 该阶段耗时毫秒)`。回调在连接推进路径上同步
/// 调用，实现体必须轻量（只做转发/记录，不做阻塞工作）。
pub type ConnectProgress = Arc<dyn Fn(ConnectStage, u64) + Send + Sync>;

/// SSH 隧道协议原语客户端（轻量可 `Clone`，与 [`SshSession`] 共享底层 `Handle` 与注册表）。
///
/// 因 `russh::client::Handle<SessionHandler>` 满足 `Send + Sync`，所有操作均无锁并发
/// 执行：挂起的 `direct-tcpip` 打开绝不会阻塞 `disconnect()` 或 SFTP 操作。
#[derive(Clone)]
pub struct SshTunnelClient {
    handle: Arc<Handle<SessionHandler>>,
    forwarded_registry: Arc<ForwardedTcpIpRegistry>,
}

impl fmt::Debug for SshTunnelClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SshTunnelClient")
            .field("closed", &self.handle.is_closed())
            .field("registered_forwards", &self.forwarded_registry.len())
            .finish()
    }
}

impl SshTunnelClient {
    /// 打开一条 `direct-tcpip` 转发通道并返回 `AsyncRead + AsyncWrite` 流。
    ///
    /// 调用 russh 前统一对 `target_host` 与 `originator_addr` 执行 `.trim()` 归一化。
    pub async fn open_direct_tcpip(
        &self,
        target_host: &str,
        target_port: u16,
        originator_addr: &str,
        originator_port: u16,
    ) -> Result<SshChannelStream, SshError> {
        let host = target_host.trim();
        let originator = originator_addr.trim();
        let channel = self
            .handle
            .channel_open_direct_tcpip(
                host,
                u32::from(target_port),
                originator,
                u32::from(originator_port),
            )
            .await?;
        Ok(channel.into_stream())
    }

    /// 请求服务器开启远程端口转发（`tcpip-forward`）。
    ///
    /// - 调用 russh 前对 `bind_host` 执行 `.trim()` 归一化。
    /// - `bind_port == 0` 时返回服务器实际分配的端口（校验在 `1..=65535`）；
    /// - `bind_port > 0` 时返回 `bind_port`；服务器拒绝时返回 `Err`。
    pub async fn tcpip_forward(&self, bind_host: &str, bind_port: u16) -> Result<u16, SshError> {
        let host = bind_host.trim();
        let assigned = self
            .handle
            .tcpip_forward(host, u32::from(bind_port))
            .await?;
        if bind_port == 0 {
            u16::try_from(assigned)
                .ok()
                .filter(|&port| port != 0)
                .ok_or_else(|| {
                    SshError::Connect(format!(
                        "server returned invalid assigned forward port: {assigned}"
                    ))
                })
        } else {
            Ok(bind_port)
        }
    }

    /// 请求服务器取消远程端口转发（`cancel-tcpip-forward`）。
    ///
    /// 调用 russh 前对 `bind_host` 执行 `.trim()` 归一化。
    pub async fn cancel_tcpip_forward(
        &self,
        bind_host: &str,
        bind_port: u16,
    ) -> Result<(), SshError> {
        let host = bind_host.trim();
        self.handle
            .cancel_tcpip_forward(host, u32::from(bind_port))
            .await?;
        Ok(())
    }

    /// 底层 SSH 连接是否已关闭。
    pub fn is_closed(&self) -> bool {
        self.handle.is_closed()
    }

    /// 获取本会话专属的 `forwarded-tcpip` 活跃注册表（默认为空，fail-closed）。
    pub fn forwarded_registry(&self) -> Arc<ForwardedTcpIpRegistry> {
        Arc::clone(&self.forwarded_registry)
    }
}

/// `exec_bounded` 超时/超限时主动关闭远端通道的宽限时长。
const EXEC_CLOSE_GRACE: Duration = Duration::from_millis(500);
/// `exec_bounded` 信号名与拒绝原因清洗长度上限。
const MAX_EXEC_SIGNAL_CHARS: usize = 64;
const MAX_EXEC_ERROR_DETAIL_CHARS: usize = 160;

/// 单次 exec 执行结果（已按字节上限有界截断）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecOutput {
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub exit_status: Option<u32>,
    pub exit_signal: Option<String>,
    pub stderr_truncated: bool,
}

/// SSH exec 原语错误。
#[derive(Debug, thiserror::Error)]
pub enum ExecError {
    #[error("ssh session closed")]
    Closed,
    #[error("ssh exec request rejected: {0}")]
    Rejected(String),
    #[error("ssh exec timed out")]
    Timeout,
    #[error("ssh exec output limit exceeded")]
    OutputLimit,
    #[error("ssh exec failed: {0}")]
    Transport(String),
}

async fn close_channel_best_effort(channel: &mut russh::Channel<russh::client::Msg>) {
    let _ = tokio::time::timeout(EXEC_CLOSE_GRACE, channel.close()).await;
}

/// SSH 只读 exec 协议原语客户端（轻量可 `Clone`，与 [`SshSession`] 共享底层 `Handle`）。
///
/// 因 `russh::client::Handle<SessionHandler>` 满足 `Send + Sync`，所有操作均无锁并发
/// 执行：慢速或挂起的 `exec` 绝不会阻塞交互式 PTY、SFTP 或 `disconnect()`。
#[derive(Clone)]
pub struct SshExecClient {
    handle: Arc<Handle<SessionHandler>>,
}

const _: () = {
    fn assert_send_sync<T: Send + Sync>() {}
    let _ = assert_send_sync::<SshExecClient>;
};

impl fmt::Debug for SshExecClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SshExecClient")
            .field("closed", &self.handle.is_closed())
            .finish()
    }
}

impl SshExecClient {
    /// 底层 SSH 连接是否已关闭。
    pub fn is_closed(&self) -> bool {
        self.handle.is_closed()
    }

    /// 在独立会话通道上执行有界命令（总超时覆盖开通道、exec 请求与读取全过程）。
    ///
    /// - 超时或 `stdout` 超限时显式执行带 500ms 短超时的 `channel.close().await`，
    ///   绝不通过丢弃 `channel` 泄漏远端通道槽位；
    /// - `stdout.len().saturating_add(data.len()) > max_stdout` 在 `extend_from_slice` 前拦截；
    /// - `stderr` 按剩余空间截断并置 `stderr_truncated = true`；
    /// - 收到 `Success` 但 `stdout` 为空时返回 `Ok(ExecOutput { stdout: Vec::new(), .. })`。
    pub async fn exec_bounded(
        &self,
        command: &str,
        timeout: Duration,
        max_stdout: usize,
        max_stderr: usize,
    ) -> Result<ExecOutput, ExecError> {
        if self.handle.is_closed() {
            return Err(ExecError::Closed);
        }

        let deadline = tokio::time::Instant::now() + timeout;

        let mut channel = tokio::select! {
            res = self.handle.channel_open_session() => match res {
                Ok(ch) => ch,
                Err(russh::Error::ChannelOpenFailure(reason)) => {
                    return Err(ExecError::Rejected(sanitize_kbd_text(
                        &format!("channel open failed: {reason:?}"),
                        MAX_EXEC_ERROR_DETAIL_CHARS,
                    )));
                }
                Err(err) => {
                    if self.handle.is_closed() {
                        return Err(ExecError::Closed);
                    }
                    return Err(ExecError::Transport(sanitize_kbd_text(
                        &err.to_string(),
                        MAX_EXEC_ERROR_DETAIL_CHARS,
                    )));
                }
            },
            _ = tokio::time::sleep_until(deadline) => {
                return Err(ExecError::Timeout);
            }
        };

        let exec_res = tokio::select! {
            res = channel.exec(true, command) => res,
            _ = tokio::time::sleep_until(deadline) => {
                close_channel_best_effort(&mut channel).await;
                return Err(ExecError::Timeout);
            }
        };
        if let Err(err) = exec_res {
            close_channel_best_effort(&mut channel).await;
            if self.handle.is_closed() {
                return Err(ExecError::Closed);
            }
            return Err(ExecError::Transport(sanitize_kbd_text(
                &err.to_string(),
                MAX_EXEC_ERROR_DETAIL_CHARS,
            )));
        }

        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        let mut exit_status = None;
        let mut exit_signal = None;
        let mut stderr_truncated = false;
        let mut exec_accepted = false;

        loop {
            let msg = tokio::select! {
                msg = channel.wait() => msg,
                _ = tokio::time::sleep_until(deadline) => {
                    close_channel_best_effort(&mut channel).await;
                    return Err(ExecError::Timeout);
                }
            };
            match msg {
                Some(russh::ChannelMsg::Success) => {
                    exec_accepted = true;
                }
                Some(russh::ChannelMsg::Failure) => {
                    close_channel_best_effort(&mut channel).await;
                    return Err(ExecError::Rejected("exec request refused".into()));
                }
                Some(russh::ChannelMsg::WindowAdjusted { .. }) => continue,
                Some(russh::ChannelMsg::OpenFailure(reason)) => {
                    return Err(ExecError::Rejected(sanitize_kbd_text(
                        &format!("channel open failure: {reason:?}"),
                        MAX_EXEC_ERROR_DETAIL_CHARS,
                    )));
                }
                Some(russh::ChannelMsg::Data { data }) => {
                    if stdout.len().saturating_add(data.len()) > max_stdout {
                        close_channel_best_effort(&mut channel).await;
                        return Err(ExecError::OutputLimit);
                    }
                    stdout.extend_from_slice(&data);
                }
                Some(russh::ChannelMsg::ExtendedData { data, ext: 1 }) => {
                    let remain = max_stderr.saturating_sub(stderr.len());
                    if data.len() > remain {
                        if remain > 0 {
                            stderr.extend_from_slice(&data[..remain]);
                        }
                        stderr_truncated = true;
                    } else {
                        stderr.extend_from_slice(&data);
                    }
                }
                Some(russh::ChannelMsg::ExitStatus { exit_status: code }) => {
                    exit_status = Some(code);
                }
                Some(russh::ChannelMsg::ExitSignal { signal_name, .. }) => {
                    exit_signal = Some(sanitize_kbd_text(
                        &format!("{signal_name:?}"),
                        MAX_EXEC_SIGNAL_CHARS,
                    ));
                }
                Some(russh::ChannelMsg::Eof | russh::ChannelMsg::Close) | None => break,
                Some(_) => continue,
            }
        }

        if !exec_accepted && stdout.is_empty() {
            if self.handle.is_closed() {
                return Err(ExecError::Closed);
            }
            return Err(ExecError::Rejected(
                "exec closed without confirmation".into(),
            ));
        }

        Ok(ExecOutput {
            stdout,
            stderr,
            exit_status,
            exit_signal,
            stderr_truncated,
        })
    }
}

/// 一条已认证的 SSH 会话。
///
/// 由 [`SshSession::connect`] 建立；句柄持有连接的通道，丢弃前应显式
/// [`SshSession::disconnect`]（丢弃句柄也会令底层会话任务退出并关闭连接）。
pub struct SshSession {
    handle: Arc<Handle<SessionHandler>>,
    /// 本会话专属的 `forwarded-tcpip` 活跃注册表（初始为空，默认拒绝）。
    forwarded_registry: Arc<ForwardedTcpIpRegistry>,
    /// 握手校验通过时服务器出示的指纹（已建立态图签显示用，不二次读盘）。
    verified_fingerprint: Option<String>,
}

impl fmt::Debug for SshSession {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // 会话内部持有认证后的连接；调试输出只呈现存活性，不呈现任何会话内容。
        f.debug_struct("SshSession")
            .field("closed", &self.handle.is_closed())
            .finish()
    }
}

impl SshSession {
    /// 握手校验通过时服务器出示的指纹（`SHA256:` 形态；未完成校验为 None）。
    /// 供上层"已建立"态图签直接展示，不依赖 known_hosts 二次读盘。
    pub fn verified_fingerprint(&self) -> Option<&str> {
        self.verified_fingerprint.as_deref()
    }

    /// 获取可跨任务无锁并发使用的隧道协议原语客户端。
    pub fn tunnel_client(&self) -> SshTunnelClient {
        SshTunnelClient {
            handle: Arc::clone(&self.handle),
            forwarded_registry: Arc::clone(&self.forwarded_registry),
        }
    }

    /// 获取可跨任务无锁并发使用的只读 exec 协议原语客户端。
    pub fn exec_client(&self) -> SshExecClient {
        SshExecClient {
            handle: Arc::clone(&self.handle),
        }
    }

    /// 连接服务器并完成主机指纹校验与认证。
    ///
    /// - 首连（known_hosts 无记录）：按 [`HostKeyConfirm`] 策略确认后记录指纹；
    /// - 已存指纹不匹配：直接返回 [`SshError::HostKeyChanged`]；
    /// - 认证被拒：返回 [`SshError::Auth`]。
    pub async fn connect(cfg: SshConfig, host_key_confirm: HostKeyConfirm) -> Result<Self, SshError> {
        Self::connect_with_progress(cfg, host_key_confirm, None).await
    }

    /// [`SshSession::connect`] 的分阶段版本（签名兼容：新增方法而非改参）。
    /// 经 russh 公开的 `client::connect_stream` 把 TCP 拨号与 SSH 握手拆开
    /// 计时，逐阶段回调 `(阶段, 该阶段耗时毫秒)`；`progress: None` 时行为与
    /// [`SshSession::connect`] 完全一致（dial 与 handshake 顺序、nodelay 语义
    /// 与 russh `client::connect` 内部实现相同）。
    pub async fn connect_with_progress(
        cfg: SshConfig,
        host_key_confirm: HostKeyConfirm,
        progress: Option<&ConnectProgress>,
    ) -> Result<Self, SshError> {
        // 拨号：TCP 连接（与 russh connect 内部等价，nodelay 同语义）。
        let start = std::time::Instant::now();
        let stream = tokio::net::TcpStream::connect((cfg.host.as_str(), cfg.port))
            .await
            .map_err(|e| {
                SshError::Connect(format!("dial {}:{} failed: {e}", cfg.host, cfg.port))
            })?;
        let _ = stream.set_nodelay(true);
        // Task 14：socket keepalive 与协议层 keepalive 并行兜底；平台不支持
        // 或设置失败仅 warn，不阻断连接（传输层已有 15s×4 判死）。
        if let Err(error) = apply_tcp_keepalive(&stream) {
            log::warn!(
                "failed to enable TCP keepalive for {}:{}: {error}",
                cfg.host,
                cfg.port
            );
        }
        if let Some(progress) = progress {
            progress(ConnectStage::Dial, start.elapsed().as_millis() as u64);
        }

        // 握手：SSH 版本交换 + KEX + 主机指纹校验（SessionHandler 内）。
        let start = std::time::Instant::now();
        let verified_fingerprint = Arc::new(Mutex::new(None));
        let forwarded_registry = Arc::new(ForwardedTcpIpRegistry::new());
        let handler = SessionHandler {
            host: cfg.host.clone(),
            port: cfg.port,
            confirm: host_key_confirm,
            verified_fingerprint: Arc::clone(&verified_fingerprint),
            forwarded_registry: Arc::clone(&forwarded_registry),
        };
        let mut handle = client::connect_stream(Arc::new(client_config()), stream, handler).await?;
        if let Some(progress) = progress {
            progress(ConnectStage::Handshake, start.elapsed().as_millis() as u64);
        }

        // 认证。
        let start = std::time::Instant::now();
        auth::authenticate(&mut handle, &cfg.username, &cfg.auth).await?;
        if let Some(progress) = progress {
            progress(ConnectStage::Auth, start.elapsed().as_millis() as u64);
        }
        Ok(Self {
            handle: Arc::new(handle),
            forwarded_registry,
            verified_fingerprint: verified_fingerprint
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone(),
        })
    }

    /// 连接服务器并完成主机指纹校验与支持 2FA / `keyboard-interactive` 的认证（M3 B3）。
    ///
    /// - 既有 [`Self::connect`] 与 [`Self::connect_with_progress`] 保持 100% 向后兼容；
    /// - `saved_totp` 须在连接前通过 SEC-1 绑定校验后一次性传入；
    /// - `two_factor_prompt` 为 `None` 且无法自动完成认证时返回 [`SshError::TwoFactorRequired`]。
    pub async fn connect_with_2fa(
        cfg: SshConfig,
        host_key_confirm: HostKeyConfirm,
        saved_totp: Option<crate::totp::TotpConfig>,
        two_factor_prompt: Option<TwoFactorPrompt>,
        progress: Option<&ConnectProgress>,
    ) -> Result<Self, SshError> {
        Self::connect_with_2fa_at(
            cfg,
            host_key_confirm,
            saved_totp,
            two_factor_prompt,
            progress,
            two_factor::current_unix_secs,
        )
        .await
    }

    /// 与 [`Self::connect_with_2fa`] 等价，但允许注入确定性时钟（供回环集成测试消除跨秒抖动）。
    #[doc(hidden)]
    pub async fn connect_with_2fa_at<F>(
        cfg: SshConfig,
        host_key_confirm: HostKeyConfirm,
        saved_totp: Option<crate::totp::TotpConfig>,
        mut two_factor_prompt: Option<TwoFactorPrompt>,
        progress: Option<&ConnectProgress>,
        now_fn: F,
    ) -> Result<Self, SshError>
    where
        F: Fn() -> u64,
    {
        // 拨号。
        let start = std::time::Instant::now();
        let stream = tokio::net::TcpStream::connect((cfg.host.as_str(), cfg.port))
            .await
            .map_err(|e| {
                SshError::Connect(format!("dial {}:{} failed: {e}", cfg.host, cfg.port))
            })?;
        let _ = stream.set_nodelay(true);
        if let Err(error) = apply_tcp_keepalive(&stream) {
            log::warn!(
                "failed to enable TCP keepalive for {}:{}: {error}",
                cfg.host,
                cfg.port
            );
        }
        if let Some(progress) = progress {
            progress(ConnectStage::Dial, start.elapsed().as_millis() as u64);
        }

        // 握手 + 主机指纹校验。
        let start = std::time::Instant::now();
        let verified_fingerprint = Arc::new(Mutex::new(None));
        let forwarded_registry = Arc::new(ForwardedTcpIpRegistry::new());
        let handler = SessionHandler {
            host: cfg.host.clone(),
            port: cfg.port,
            confirm: host_key_confirm,
            verified_fingerprint: Arc::clone(&verified_fingerprint),
            forwarded_registry: Arc::clone(&forwarded_registry),
        };
        let mut handle = client::connect_stream(Arc::new(client_config()), stream, handler).await?;
        if let Some(progress) = progress {
            progress(ConnectStage::Handshake, start.elapsed().as_millis() as u64);
        }

        // 认证（含 keyboard-interactive / 2FA 状态机）。
        let start = std::time::Instant::now();
        two_factor::authenticate_with_2fa(
            &mut handle,
            &cfg.username,
            &cfg.auth,
            saved_totp.as_ref(),
            two_factor_prompt.as_mut(),
            now_fn,
        )
        .await?;
        if let Some(progress) = progress {
            progress(ConnectStage::Auth, start.elapsed().as_millis() as u64);
        }
        Ok(Self {
            handle: Arc::new(handle),
            forwarded_registry,
            verified_fingerprint: verified_fingerprint
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone(),
        })
    }

    /// 连接并完成握手与主机指纹校验，**不认证**（"测试连接"的可达性探测用：
    /// 认证材料尚未确定时先验证主机可达且 SSH 服务应答）。`cfg.auth` 不参与
    /// 本流程（占位值即可）。
    pub async fn connect_no_auth(cfg: SshConfig, host_key_confirm: HostKeyConfirm) -> Result<Self, SshError> {
        // 与 connect_with_progress 相同的 dial+handshake 顺序，跳过认证步。
        let stream = tokio::net::TcpStream::connect((cfg.host.as_str(), cfg.port))
            .await
            .map_err(|e| {
                SshError::Connect(format!("dial {}:{} failed: {e}", cfg.host, cfg.port))
            })?;
        let _ = stream.set_nodelay(true);
        // 与 connect_with_progress 同一 TCP keepalive 策略。
        if let Err(error) = apply_tcp_keepalive(&stream) {
            log::warn!(
                "failed to enable TCP keepalive for {}:{}: {error}",
                cfg.host,
                cfg.port
            );
        }
        let verified_fingerprint = Arc::new(Mutex::new(None));
        let forwarded_registry = Arc::new(ForwardedTcpIpRegistry::new());
        let handler = SessionHandler {
            host: cfg.host.clone(),
            port: cfg.port,
            confirm: host_key_confirm,
            verified_fingerprint: Arc::clone(&verified_fingerprint),
            forwarded_registry: Arc::clone(&forwarded_registry),
        };
        let handle = client::connect_stream(Arc::new(client_config()), stream, handler).await?;
        Ok(Self {
            handle: Arc::new(handle),
            forwarded_registry,
            verified_fingerprint: verified_fingerprint
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone(),
        })
    }

    /// 申请会话通道并请求 pty + shell；返回的通道可立即读写。
    ///
    /// 服务器对两个请求的确认在本方法内等待并消费：任一请求被拒或通道在
    /// 确认前关闭即报错，避免返回一个永远不会产出 shell 数据的通道；
    /// 后续 `wait()` 流里因此不再出现 Success/Failure 确认消息。
    ///
    /// 等待期间服务器可能插发流控消息（实测 Debian OpenSSH 在 pty 与 shell
    /// 确认之间发送 WindowAdjusted）——此类消息就地消费，不影响数据流；
    /// 其余非预期消息（Data/Eof 等）视为异常报错，保证 T8 数据泵的字节流
    /// 不被本方法截流。
    pub async fn shell_channel(&mut self) -> Result<russh::Channel<russh::client::Msg>, SshError> {
        self.shell_channel_with_progress(None).await
    }

    /// [`SshSession::shell_channel`] 的分阶段版本：pty 与 shell 两个请求各自
    /// 完成确认后回调耗时（`progress: None` 时与 [`SshSession::shell_channel`]
    /// 行为一致）。
    pub async fn shell_channel_with_progress(
        &mut self,
        progress: Option<&ConnectProgress>,
    ) -> Result<russh::Channel<russh::client::Msg>, SshError> {
        let mut channel = self.handle.channel_open_session().await?;
        let mut pty_start = std::time::Instant::now();
        channel
            .request_pty(true, "xterm-256color", 80, 24, 0, 0, &[])
            .await?;
        channel.request_shell(true).await?;
        for what in ["pty", "shell"] {
            let stage = if what == "pty" { ConnectStage::Pty } else { ConnectStage::Shell };
            loop {
                match channel.wait().await {
                    Some(russh::ChannelMsg::Success) => {
                        if let Some(progress) = progress {
                            progress(stage, pty_start.elapsed().as_millis() as u64);
                        }
                        // shell 阶段计时从 pty 确认后起算。
                        pty_start = std::time::Instant::now();
                        break;
                    }
                    Some(russh::ChannelMsg::Failure) => {
                        return Err(SshError::Connect(format!(
                            "server rejected {what} request"
                        )));
                    }
                    Some(russh::ChannelMsg::WindowAdjusted { .. }) => continue,
                    Some(other) => {
                        return Err(SshError::Connect(format!(
                            "unexpected message while confirming {what} request: {other:?}"
                        )));
                    }
                    None => {
                        return Err(SshError::Connect(format!(
                            "channel closed while confirming {what} request"
                        )));
                    }
                }
            }
        }
        Ok(channel)
    }

    /// 主动断开连接；已断开的会话为无操作（幂等）。
    pub async fn disconnect(&mut self) -> Result<(), SshError> {
        if self.handle.is_closed() {
            return Ok(());
        }
        self.handle
            .disconnect(russh::Disconnect::ByApplication, "user disconnect", "")
            .await?;
        Ok(())
    }
}

/// 允许从凭证库认证材料（Task 5）构造认证方式，供会话服务桥接使用。
impl TryFrom<&CredentialKind> for SshAuth {
    type Error = SshError;

    fn try_from(kind: &CredentialKind) -> Result<Self, SshError> {
        match kind {
            CredentialKind::Password { secret } => {
                Ok(SshAuth::Password(Zeroizing::new(auth::utf8_string(
                    secret.as_slice(),
                    "password secret",
                )?)))
            }
            CredentialKind::Key { pem, passphrase } => {
                let passphrase = match passphrase {
                    Some(p) => Some(Zeroizing::new(auth::utf8_string(
                        p.as_slice(),
                        "key passphrase",
                    )?)),
                    None => None,
                };
                Ok(SshAuth::Key {
                    pem: Zeroizing::new(pem.as_slice().to_vec()),
                    passphrase,
                })
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::client_config;
    use super::{ConnectStage, ConnectProgress};
    use std::sync::Arc;
    use std::time::Duration;

    /// keepalive 配置（Task 14）：15 秒间隔 × 4 次上限，静默断网约 60 秒内
    /// 判死；其余字段保持 russh 默认（不引入计划外行为变化）。
    #[test]
    fn client_config_enables_keepalive_15s_x4() {
        let cfg = client_config();
        assert_eq!(cfg.keepalive_interval, Some(Duration::from_secs(15)));
        assert_eq!(cfg.keepalive_max, 4);
        let default = russh::client::Config::default();
        assert_eq!(cfg.inactivity_timeout, default.inactivity_timeout);
        assert_eq!(cfg.window_size, default.window_size);
        assert_eq!(cfg.maximum_packet_size, default.maximum_packet_size);
        assert_eq!(cfg.anonymous, default.anonymous);
        assert_eq!(cfg.nodelay, default.nodelay);
    }

    /// TCP keepalive 参数（Task 14）：idle 15 秒、probe interval 5 秒。
    /// 平台不提供可读回的 sockopt（Windows 无 keepalive time getter）时以
    /// 常量断言保证配置未被改回。
    #[test]
    fn tcp_keepalive_settings_match_idle_15s_interval_5s() {
        assert_eq!(super::TCP_KEEPALIVE_IDLE, Duration::from_secs(15));
        assert_eq!(super::TCP_KEEPALIVE_INTERVAL, Duration::from_secs(5));
    }

    /// TCP keepalive 应用于已建立连接：设置成功并实际启用 SO_KEEPALIVE；
    /// 用本机回环 socket 避免平台差异（真实拨号路径调用同一函数）。
    #[tokio::test]
    async fn tcp_keepalive_applies_to_established_stream() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("bind loopback listener");
        let addr = listener.local_addr().expect("listener addr");
        let accept = tokio::spawn(async move { listener.accept().await.map(|_| ()) });
        let stream = tokio::net::TcpStream::connect(addr)
            .await
            .expect("connect loopback");
        super::apply_tcp_keepalive(&stream).expect("set TCP keepalive on loopback socket");
        let enabled = socket2::SockRef::from(&stream)
            .keepalive()
            .expect("read SO_KEEPALIVE");
        assert!(enabled, "SO_KEEPALIVE should be enabled");
        accept.await.expect("accept task").expect("accept connection");
    }

    /// Round 4 连接阶段名：snake_case 且覆盖五阶段（事件载荷契约）。
    #[test]
    fn connect_stage_names_cover_five_stages() {
        let names: Vec<&'static str> = [
            ConnectStage::Dial,
            ConnectStage::Handshake,
            ConnectStage::Auth,
            ConnectStage::Pty,
            ConnectStage::Shell,
        ]
        .iter()
        .map(|s| s.as_str())
        .collect();
        assert_eq!(names, ["dial", "handshake", "auth", "pty", "shell"]);
    }

    /// 阶段回调类型可跨线程共享（SessionService 在异步任务里调用）。
    #[test]
    fn connect_progress_is_send_sync() {
        fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<ConnectProgress>();
        let _ = Arc::new(|_stage: ConnectStage, _ms: u64| {}) as ConnectProgress;
    }
}
