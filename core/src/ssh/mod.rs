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

pub use auth::{load_key, SshAuth};
pub use bandwidth::BandwidthLimiter;
pub use hash::{ensure_sha256_match, sha256_local_file};
pub use hostkeys::{
    HostKeyConfirm, HostKeyDecision, HostKeyPrompt, HostKeyPromptInfo, KnownHostEntry, KnownHosts,
    ReplaceOutcome,
};
pub use sftp::{source_fingerprint, RemoteEntry, SftpSession, TransferFingerprint};

/// 通道消息类型（`russh::Channel` 的 `wait` 流产出）；从 ssh 模块重导出，
/// 供终端层与测试使用而不必直接依赖 russh 路径。
pub use russh::ChannelMsg;

/// Ssh 会话通道读写半的类型别名（`SshSession::shell_channel` 返回的通道经
/// `split` 产出读半/写半；读半由事件泵私有，写半供 write/resize/close 使用）。
/// 以别名重导出使会话服务（Task 8）无需直接依赖 russh。
pub type SshChannelReadHalf = russh::ChannelReadHalf;
pub type SshChannelWriteHalf = russh::ChannelWriteHalf<russh::client::Msg>;

use std::fmt;
use std::sync::{Arc, Mutex};

use russh::client::{self, Handle};
use russh::keys::PublicKeyOrCertificate;
use zeroize::Zeroizing;

use crate::credentials::CredentialKind;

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

/// russh 客户端回调：主机指纹校验走 [`hostkeys`] 策略。
struct SessionHandler {
    host: String,
    port: u16,
    confirm: HostKeyConfirm,
    /// 握手校验通过时记录服务器出示指纹（供已建立态图签显示；E2 顺手①
    /// 避免会话建立后二次读盘导致清除/重建窗口下显示"—"）。
    verified_fingerprint: Arc<Mutex<Option<String>>>,
}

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

/// 一条已认证的 SSH 会话。
///
/// 由 [`SshSession::connect`] 建立；句柄持有连接的通道，丢弃前应显式
/// [`SshSession::disconnect`]（丢弃句柄也会令底层会话任务退出并关闭连接）。
pub struct SshSession {
    handle: Handle<SessionHandler>,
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
        let handler = SessionHandler {
            host: cfg.host.clone(),
            port: cfg.port,
            confirm: host_key_confirm,
            verified_fingerprint: Arc::clone(&verified_fingerprint),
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
            handle,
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
        let handler = SessionHandler {
            host: cfg.host.clone(),
            port: cfg.port,
            confirm: host_key_confirm,
            verified_fingerprint: Arc::clone(&verified_fingerprint),
        };
        let handle = client::connect_stream(Arc::new(client_config()), stream, handler).await?;
        Ok(Self {
            handle,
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
