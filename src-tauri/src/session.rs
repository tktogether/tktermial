//! 统一会话服务：Local（portable-pty）与 Ssh（tk_core `SshSession`）双源
//! 汇入同一事件管线。
//!
//! - 输出面：每个会话一条有界 mpsc 通道（[`CHANNEL_BLOCKS`] 块 × 单块
//!   [`OUTPUT_CHUNK_MAX`] 字节），产出 [`SessionEvent`]；`open` 把接收端
//!   交还调用方——生产环境由 Tauri 命令层（commands.rs）转发为
//!   `session://output/{id}` / `session://closed/{id}` 事件，测试则直接
//!   消费通道。本模块不依赖 Tauri 运行时。
//! - 背压（计划固定）：读取侧（Local 为阻塞读线程、Ssh 为异步任务）把
//!   输出按固定 256 KiB 分块推入有界 mpsc；通道满时 `send` 等待，从而
//!   阻塞读取侧——不丢字节、不无限缓冲。
//! - 生命周期：`open` 返回自增 [`SessionId`]；会话进程/通道退出时恰好
//!   发送一次 `Closed(SessionFailure)`；`close` 幂等（不存在/已关闭为无操作）。

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use portable_pty::{CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde::{Deserialize, Serialize};
use tk_core::credentials::{CredentialStore, HostBindingState};
use tk_core::model::Bookmark;
use tk_core::ssh::{
    ChannelMsg, ConnectProgress, ConnectStage, HostKeyConfirm, HostKeyDecision, HostKeyPromptInfo,
    KbdPromptKind, SshAuth, SshChannelReadHalf, SshChannelWriteHalf, SshConfig, SshExecClient,
    SftpSession, SshSession, SshTunnelClient, TwoFactorDecision, TwoFactorPromptInfo,
};
use tk_core::store::BookmarkStore;
use tokio::sync::mpsc;
use tokio::sync::watch;
use uuid::Uuid;

/// 输出分块上限：256 KiB（brief 固定，前端事件 payload 逐块不超过此值）。
pub const OUTPUT_CHUNK_MAX: usize = 256 * 1024;
/// 事件通道容量：64 块（brief 固定背压窗口，64 × 256 KiB = 16 MiB 在途上限）。
pub const CHANNEL_BLOCKS: usize = 64;

/// 本地会话创建锁：ConPTY conhost 的快照与差分必须串行，否则并发打开
/// 会话时可能把别的会话新建的 conhost 收进本会话围栏（错误回收他人进程）。
static LOCAL_SPAWN_LOCK: Mutex<()> = Mutex::new(());

/// 会话标识：打开时自增分配（从 1 起）。
pub type SessionId = u64;

/// 会话来源。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum SessionKind {
    /// 本地 PTY；`shell` 缺省时使用平台默认 shell
    /// （Windows：ComSpec/cmd.exe，ConPTY 承载；Unix：`$SHELL`，缺省 passwd shell）。
    Local { shell: Option<String> },
    /// 远程 SSH：按书签 id 连接（书签解析主机与用户名，凭证库解出认证材料）。
    Ssh { bookmark_id: Uuid },
}

/// 稳定失败码（S6，spec §2.9）：`session://closed` 与图签失败态共用。
/// `serde(rename_all = "snake_case")` 与 UI `FailureCode` 联合类型一一对齐；
/// UI 按 code 取本地化摘要，`summary` 仅作英文兜底，`detail` 保留原始错误。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FailureCode {
    /// 首连确认被用户拒绝（未写入 known_hosts）。
    HostkeyFirstRejected,
    /// 指纹变更确认被用户拒绝（记录保持原样）。
    HostkeyChangedRejected,
    /// 指纹确认等待超过独立期限。
    HostkeyPromptTimeout,
    /// 指纹记录写入失败（known_hosts 不可写等）。
    HostkeyWriteFailed,
    /// 指纹变更加锁 CAS 冲突（记录已被其他连接更新）。
    HostkeyRecordConflict,
    /// known_hosts 文件损坏/无法解析。
    KnownHostsCorrupt,
    /// 主机未配置认证凭证。
    CredentialMissing,
    /// 主机引用的凭证已删除（悬空引用）。
    CredentialDeleted,
    /// 认证材料无效（PEM/口令/编码等）。
    CredentialInvalid,
    /// 连接建立失败（未细分到网络类别）。
    ConnectFailed,
    /// 认证失败（服务器拒绝口令或公钥）。
    AuthFailed,
    /// 服务器要求两步验证但当前为非交互模式（无可用 TOTP 且无交互回调）。
    TwoFactorRequired,
    /// 用户取消了两步验证交互提示。
    TwoFactorCancelled,
    /// 两步验证交互提示等待超过独立期限。
    TwoFactorTimeout,
    /// 连接活动时间超过 30 秒预算。
    Timeout,
    /// 网络不可达（路由/防火墙）。
    Unreachable,
    /// TCP 连接被拒绝（对端无监听）。
    Refused,
    /// 进程退出（本地 shell 或远端进程）。
    ProcessExited,
    /// 远端通道关闭（无退出码）。
    RemoteChannelClosed,
    /// 凭证解密失败（凭证库/材料损坏）。
    CredentialDecrypt,
    /// host-owned 凭证目标绑定尚未确认（SEC-1）。
    CredentialBindingUnconfirmed,
    /// host-owned 凭证目标与绑定不一致（SEC-1）。
    CredentialTargetMismatch,
    /// host-owned 凭证未被所属主机引用（SEC-1 F1-R3）。
    CredentialNotReferenced,
    /// host-owned 凭证目标绑定缺失（SEC-1 marker-only / owner 缺失）。
    CredentialBindingMissing,
    /// 未识别的通用失败。
    Generic,
}

impl FailureCode {
    /// 简短英文兜底摘要（zh-CN 界面以 UI i18n 文案为准）。
    pub fn summary(self) -> &'static str {
        match self {
            FailureCode::HostkeyFirstRejected => "host key confirmation cancelled",
            FailureCode::HostkeyChangedRejected => "host key changed; record was not updated",
            FailureCode::HostkeyPromptTimeout => "host key confirmation timed out",
            FailureCode::HostkeyWriteFailed => "failed to write host key record",
            FailureCode::HostkeyRecordConflict => {
                "host key record was updated by another connection"
            }
            FailureCode::KnownHostsCorrupt => "known hosts file is corrupt",
            FailureCode::CredentialMissing => "no authentication credential configured",
            FailureCode::CredentialDeleted => "referenced credential was deleted",
            FailureCode::CredentialInvalid => "authentication credential is invalid",
            FailureCode::ConnectFailed => "connection failed",
            FailureCode::AuthFailed => "authentication failed",
            FailureCode::TwoFactorRequired => "two-factor authentication required",
            FailureCode::TwoFactorCancelled => "two-factor authentication cancelled",
            FailureCode::TwoFactorTimeout => "two-factor authentication timed out",
            FailureCode::Timeout => "connection timed out",
            FailureCode::Unreachable => "network unreachable",
            FailureCode::Refused => "connection refused",
            FailureCode::ProcessExited => "process exited",
            FailureCode::RemoteChannelClosed => "remote channel closed",
            FailureCode::CredentialDecrypt => "credential decryption failed",
            FailureCode::CredentialBindingUnconfirmed => "credential target binding is not confirmed",
            FailureCode::CredentialTargetMismatch => "credential target does not match binding",
            FailureCode::CredentialNotReferenced => {
                "credential is not referenced by its owning host"
            }
            FailureCode::CredentialBindingMissing => "credential target binding is missing",
            FailureCode::Generic => "session failed",
        }
    }

    /// `SshError` → 稳定失败码（信任边界变体独立成码；连接错误按文案细分）。
    pub fn from_ssh_error(error: &tk_core::ssh::SshError) -> Self {
        use tk_core::ssh::SshError;
        match error {
            SshError::Auth => FailureCode::AuthFailed,
            SshError::HostKeyChanged { .. } => FailureCode::HostkeyChangedRejected,
            SshError::HostKeyRejected => FailureCode::HostkeyFirstRejected,
            SshError::HostKeyPromptTimeout => FailureCode::HostkeyPromptTimeout,
            SshError::HostKeyWriteFailed(_) => FailureCode::HostkeyWriteFailed,
            SshError::HostKeyRecordConflict => FailureCode::HostkeyRecordConflict,
            SshError::TwoFactorRequired => FailureCode::TwoFactorRequired,
            SshError::TwoFactorCancelled => FailureCode::TwoFactorCancelled,
            SshError::TwoFactorTimeout => FailureCode::TwoFactorTimeout,
            SshError::Credential(_) => FailureCode::CredentialInvalid,
            SshError::Connect(detail) => classify_connect_failure(detail),
            SshError::Io(error) => classify_io_failure(&error.to_string()),
        }
    }
}

/// 连接错误文案 → 细分码（只用于既有英文错误链，不进入 UI 文案）。
fn classify_connect_failure(detail: &str) -> FailureCode {
    let lower = detail.to_ascii_lowercase();
    if lower.contains("malformed known_hosts") || lower.contains("known_hosts corrupt") {
        return FailureCode::KnownHostsCorrupt;
    }
    if lower.contains("refused") || lower.contains("os error 10061") {
        return FailureCode::Refused;
    }
    if lower.contains("unreachable")
        || lower.contains("os error 10051")
        || lower.contains("os error 10065")
    {
        return FailureCode::Unreachable;
    }
    if lower.contains("timeout") || lower.contains("timed out") {
        return FailureCode::Timeout;
    }
    FailureCode::ConnectFailed
}

/// 本地 IO 错误文案 → 稳定码：known_hosts 解析失败归入损坏文件恢复入口。
fn classify_io_failure(detail: &str) -> FailureCode {
    let lower = detail.to_ascii_lowercase();
    if lower.contains("malformed known_hosts") || lower.contains("known_hosts corrupt") {
        FailureCode::KnownHostsCorrupt
    } else {
        FailureCode::Generic
    }
}

/// 会话失败信息（`session://closed/{id}` 载荷）：稳定码 + 英文兜底摘要 +
/// 原始错误文本（UI 以 code 本地化摘要，detail 进 title/日志）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionFailure {
    pub code: FailureCode,
    pub summary: String,
    pub detail: String,
}

impl SessionFailure {
    /// 以稳定码与原始文本构造；summary 取该码的英文兜底。
    pub fn new(code: FailureCode, detail: impl Into<String>) -> Self {
        Self {
            code,
            summary: code.summary().to_string(),
            detail: detail.into(),
        }
    }

    /// `SshError` → 失败信息（detail 保留 `Display` 原文）。
    pub fn from_ssh_error(error: &tk_core::ssh::SshError) -> Self {
        Self::new(FailureCode::from_ssh_error(error), error.to_string())
    }
}

/// 会话事件：输出分块或结构化失败原因。
#[derive(Debug)]
pub enum SessionEvent {
    /// 输出分块（长度 ≤ [`OUTPUT_CHUNK_MAX`]）。
    Output(Vec<u8>),
    /// 会话退出；恰好发送一次，之后通道关闭。
    Closed(SessionFailure),
}

/// SSH 连接（拨号/握手/认证/pty/shell）的活动时间预算（秒）。
/// S4：进入主机指纹确认后该预算挂起（见 [`ConnectDeadline`]），确认等待由
/// [`HOSTKEY_PROMPT_TIMEOUT`] 独立限界，不再计入 30 秒连接超时。
pub const CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);
/// 主机指纹确认独立期限（秒）：首连/变更弹窗等待用户答复的硬上限。
pub const HOSTKEY_PROMPT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(300);
/// 两步验证交互确认独立期限（秒）：`TwoFactorPromptDialog` 等待用户答复的硬上限。
pub const TWO_FACTOR_PROMPT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);
/// 连接预算耗尽的错误文案（与既有前端分类/文案契约保持一致）。
pub const CONNECT_TIMEOUT_MESSAGE: &str = "connection timeout (30s)";

/// 连接预算耗尽（拨号/握手等活动时间超过 [`CONNECT_TIMEOUT`]）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ConnectTimeout;

/// 可暂停的活动时间预算（S4）：只有“未处于主机指纹确认等待”的时间消耗
/// 预算；确认期间挂起、期满后按暂停时长顺延。用于把 30 秒拨号/握手超时与
/// 独立 5 分钟确认期限解耦。
pub struct ConnectDeadline {
    state: Mutex<DeadlineState>,
    /// 暂停深度变化通知（watch 版本号），唤醒等待超时的 select。
    changed: watch::Sender<u64>,
}

struct DeadlineState {
    /// 当前截止时刻（暂停期间不再推进）。
    deadline: tokio::time::Instant,
    /// 当前暂停嵌套层数（0=计时中）。
    pause_depth: usize,
    /// 进入暂停的时刻（仅 depth 0→1 时记录）。
    paused_at: tokio::time::Instant,
}

impl ConnectDeadline {
    /// 新建预算：从当前时刻起算 `budget` 的活动时间。
    pub fn new(budget: std::time::Duration) -> Self {
        let now = tokio::time::Instant::now();
        let (changed, _) = watch::channel(0u64);
        Self {
            state: Mutex::new(DeadlineState {
                deadline: now + budget,
                pause_depth: 0,
                paused_at: now,
            }),
            changed,
        }
    }

    /// 进入暂停（返回的守卫在 Drop 时恢复计时；未 Drop 前预算不推进）。
    /// 支持嵌套：仅最外层暂停影响计时。
    pub fn pause(self: &Arc<Self>) -> ConnectPauseGuard {
        {
            let mut state = self.state.lock().expect("connect deadline poisoned");
            if state.pause_depth == 0 {
                state.paused_at = tokio::time::Instant::now();
            }
            state.pause_depth += 1;
        }
        self.bump();
        ConnectPauseGuard {
            deadline: Arc::clone(self),
        }
    }

    /// 运行 `future`，超过活动时间预算返回 [`ConnectTimeout`]；预算耗尽时
    /// future 被丢弃（连接中止）。
    pub async fn run<F: std::future::Future>(
        &self,
        future: F,
    ) -> Result<F::Output, ConnectTimeout> {
        tokio::select! {
            biased;
            output = future => Ok(output),
            _ = self.wait_expired() => Err(ConnectTimeout),
        }
    }

    /// 等待预算耗尽；暂停期间挂起，恢复后重新计算剩余活动时间。
    async fn wait_expired(&self) {
        loop {
            // 先订阅再读状态：避免“读状态后、等待前”发生的暂停/恢复变更
            // 丢失唤醒（watch 版本号保证已发生的变更在 changed() 中可见）。
            let mut changed = self.changed.subscribe();
            let deadline = {
                let state = self.state.lock().expect("connect deadline poisoned");
                if state.pause_depth > 0 {
                    None
                } else {
                    Some(state.deadline)
                }
            };
            match deadline {
                Some(deadline) => {
                    tokio::select! {
                        _ = tokio::time::sleep_until(deadline) => {
                            let state = self.state.lock().expect("connect deadline poisoned");
                            if state.pause_depth == 0
                                && tokio::time::Instant::now() >= state.deadline
                            {
                                return;
                            }
                        }
                        _ = changed.changed() => {}
                    }
                }
                None => {
                    let _ = changed.changed().await;
                }
            }
        }
    }

    fn bump(&self) {
        self.changed.send_modify(|version| {
            *version = version.wrapping_add(1);
        });
    }
}

/// 暂停守卫：Drop 时恢复预算计时（把本次暂停时长顺延到截止时刻）。
pub struct ConnectPauseGuard {
    deadline: Arc<ConnectDeadline>,
}

impl Drop for ConnectPauseGuard {
    fn drop(&mut self) {
        {
            let mut state = self
                .deadline
                .state
                .lock()
                .expect("connect deadline poisoned");
            if state.pause_depth > 0 {
                state.pause_depth -= 1;
                if state.pause_depth == 0 {
                    let paused_for = tokio::time::Instant::now() - state.paused_at;
                    state.deadline += paused_for;
                }
            }
        }
        self.deadline.bump();
    }
}

/// 主机指纹确认等待（S4）：暂停连接预算并施加独立确认期限。
/// 返回 `Timeout` 时 core 报 `SshError::HostKeyPromptTimeout`（与用户拒绝
/// 区分）；守卫在函数返回/取消（连接终止）时立即恢复预算。
async fn run_hostkey_prompt(
    reporter: &HostKeyReporter,
    info: HostKeyInfo,
    prompt_timeout: std::time::Duration,
    deadline: &Arc<ConnectDeadline>,
) -> HostKeyDecision {
    let _pause = deadline.pause();
    match tokio::time::timeout(prompt_timeout, reporter(info)).await {
        Ok(true) => HostKeyDecision::Accept,
        Ok(false) => HostKeyDecision::Reject,
        Err(_) => HostKeyDecision::Timeout,
    }
}

/// 主机指纹确认类别（事件载荷 `kind`）：首连确认 / 已记录指纹变更确认。
/// 反序列化缺省为 `First`（旧版/不完整载荷的安全默认；UI 仍以
/// `stored_fingerprint` 非空兜底为 changed）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum HostKeyPromptKind {
    #[default]
    First,
    Changed,
}

/// 主机指纹回报（Round 10/S3）：首连/变更确认与已建立后的指纹展示共用。
/// `needs_confirm=true` 时上层须弹确认对话框并等待答复（return 值）；
/// false 时仅回传指纹供图签展示（立即 return true）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HostKeyInfo {
    pub host: String,
    pub port: u16,
    /// OpenSSH 形态 `SHA256:<base64>` 指纹串（服务器本次出示值）。
    pub fingerprint: String,
    /// 首连或指纹变更需用户确认。
    pub needs_confirm: bool,
    /// 确认类别：`first`=首连、`changed`=已记录指纹变更；缺省 `first`。
    #[serde(default)]
    pub kind: HostKeyPromptKind,
    /// 已记录指纹（首连为 `None`；变更时供弹窗显示旧值）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stored_fingerprint: Option<String>,
}

/// 指纹回报回调：返回是否信任（`needs_confirm=false` 时应直接 true）。
pub type HostKeyReporter =
    Arc<dyn Fn(HostKeyInfo) -> std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send>> + Send + Sync>;

/// `session://2fa/{token}` 事件的单条提示项（文本已完成 ANSI 剥离/控制符过滤/截断）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TwoFactorPromptEventItem {
    pub index: usize,
    pub prompt: String,
    pub echo: bool,
    pub kind: KbdPromptKind,
}

/// `session://2fa/{token}` 事件载荷（零秘密）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TwoFactorEventPayload {
    pub token: String,
    pub challenge_id: u64,
    pub host: String,
    pub port: u16,
    pub name: String,
    pub instructions: String,
    pub prompts: Vec<TwoFactorPromptEventItem>,
    pub has_saved_totp: bool,
    pub allow_saved_totp_slots: Vec<usize>,
    pub auto_attempt_failed: bool,
    pub timeout_secs: u64,
}

impl TwoFactorEventPayload {
    /// 由 core [`TwoFactorPromptInfo`] 构造下发前端的脱敏事件载荷。
    pub fn from_info(
        token: String,
        host: String,
        port: u16,
        timeout_secs: u64,
        info: &TwoFactorPromptInfo,
    ) -> Self {
        Self {
            token,
            challenge_id: info.challenge_id,
            host,
            port,
            name: info.name.clone(),
            instructions: info.instructions.clone(),
            prompts: info
                .prompts
                .iter()
                .enumerate()
                .map(|(index, item)| TwoFactorPromptEventItem {
                    index,
                    prompt: item.prompt.clone(),
                    echo: item.echo,
                    kind: item.kind,
                })
                .collect(),
            has_saved_totp: info.has_saved_totp,
            allow_saved_totp_slots: info.allow_saved_totp_slots.clone(),
            auto_attempt_failed: info.auto_attempted_failed,
            timeout_secs,
        }
    }
}

/// 交互式 2FA 回调：收到清洗后的挑战信息与主机元数据，异步返回脱敏决策。
pub type TwoFactorReporter = Arc<
    dyn Fn(
            TwoFactorPromptInfo,
            String,
            u16,
            u64,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = TwoFactorDecision> + Send>>
        + Send
        + Sync,
>;

/// 2FA 交互确认等待：暂停 30s 连接活动预算并施加独立 120s 确认期限。
/// 超时返回 [`TwoFactorDecision::Timeout`]；守卫在返回或连接取消时恢复预算。
async fn run_two_factor_prompt(
    reporter: &TwoFactorReporter,
    info: TwoFactorPromptInfo,
    host: String,
    port: u16,
    prompt_timeout: std::time::Duration,
    deadline: &Arc<ConnectDeadline>,
) -> TwoFactorDecision {
    let _pause = deadline.pause();
    let timeout_secs = prompt_timeout.as_secs();
    match tokio::time::timeout(prompt_timeout, reporter(info, host, port, timeout_secs)).await {
        Ok(decision) => decision,
        Err(_) => TwoFactorDecision::Timeout,
    }
}

/// 连接进度标记（Round 4 连接过程展示）：阶段名 + 该阶段耗时毫秒。
/// 随连接推进逐个产生（`session://progress` 事件载荷）。
#[derive(Debug, Clone, Serialize)]
pub struct ConnectProgressMark {
    /// 阶段名（core `ConnectStage::as_str`：dial/handshake/auth/pty/shell）。
    pub stage: String,
    /// 该阶段耗时（毫秒）。
    pub ms: u64,
}

/// `credential_binding_missing:` 的固定子原因（不含目标值/秘密）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BindingMissingReason {
    /// 凭证带 `host_owned` 标记但缺少绑定记录（marker-only）。
    RecordMissing,
    /// 绑定记录指向的 owner 书签不存在。
    OwnerBookmarkNotFound,
}

/// host-owned 凭证绑定/目标/原生确认拒绝（SEC-1 §9.4 稳定错误前缀契约）。
///
/// 所有变体的 `Display` 与 IPC 字符串序列化均以稳定前缀开头，且仅含固定短语与
/// credential/bookmark UUID，**严禁**包含 host/port/username、凭证名或秘密。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CredentialUseDenial {
    OwnerMismatch {
        credential_id: Uuid,
        owner: Uuid,
    },
    BindingMissing {
        credential_id: Uuid,
        reason: BindingMissingReason,
    },
    BindingUnconfirmed {
        credential_id: Uuid,
    },
    TargetMismatch {
        credential_id: Uuid,
    },
    NotReferenced {
        credential_id: Uuid,
        bookmark_id: Uuid,
    },
    TargetChangeRequiresConfirmation {
        credential_id: Uuid,
        bookmark_id: Uuid,
    },
    TargetConfirmationCancelled,
    TargetConfirmationInProgress,
    TargetConfirmationUnavailable,
    TargetConfirmationRequiresForeground,
    TargetConfirmationStale,
    TargetConfirmationTargetNotDisplayable,
    TargetBindingSaveFailed,
    TargetBindingNotApplied,
    TargetBindingRecoveryIncomplete,
}

impl CredentialUseDenial {
    /// 稳定错误前缀（含冒号，与 UI `failureFromCommandError` 契约 1-to-1 对齐）。
    pub fn prefix(&self) -> &'static str {
        match self {
            Self::OwnerMismatch { .. } => "credential_owner_mismatch:",
            Self::BindingMissing { .. } => "credential_binding_missing:",
            Self::BindingUnconfirmed { .. } => "credential_binding_unconfirmed:",
            Self::TargetMismatch { .. } => "credential_target_mismatch:",
            Self::NotReferenced { .. } => "credential_not_referenced:",
            Self::TargetChangeRequiresConfirmation { .. } => "target_change_requires_confirmation:",
            Self::TargetConfirmationCancelled => "target_confirmation_cancelled:",
            Self::TargetConfirmationInProgress => "target_confirmation_in_progress:",
            Self::TargetConfirmationUnavailable => "target_confirmation_unavailable:",
            Self::TargetConfirmationRequiresForeground => "target_confirmation_requires_foreground:",
            Self::TargetConfirmationStale => "target_confirmation_stale:",
            Self::TargetConfirmationTargetNotDisplayable => {
                "target_confirmation_target_not_displayable:"
            }
            Self::TargetBindingSaveFailed => "target_binding_save_failed:",
            Self::TargetBindingNotApplied => "target_binding_not_applied:",
            Self::TargetBindingRecoveryIncomplete => "target_binding_recovery_incomplete:",
        }
    }
}

impl std::fmt::Display for CredentialUseDenial {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::OwnerMismatch {
                credential_id,
                owner,
            } => write!(
                f,
                "{} credential {credential_id} is host-owned by bookmark {owner}",
                self.prefix()
            ),
            Self::BindingMissing {
                credential_id,
                reason: BindingMissingReason::RecordMissing,
            } => write!(
                f,
                "{} credential {credential_id} binding record is missing",
                self.prefix()
            ),
            Self::BindingMissing {
                credential_id,
                reason: BindingMissingReason::OwnerBookmarkNotFound,
            } => write!(
                f,
                "{} credential {credential_id} owning bookmark was not found",
                self.prefix()
            ),
            Self::BindingUnconfirmed { credential_id } => write!(
                f,
                "{} credential {credential_id} target binding is not confirmed",
                self.prefix()
            ),
            Self::TargetMismatch { credential_id } => write!(
                f,
                "{} credential {credential_id} target does not match binding",
                self.prefix()
            ),
            Self::NotReferenced {
                credential_id,
                bookmark_id,
            } => write!(
                f,
                "{} credential {credential_id} is not referenced by bookmark {bookmark_id}",
                self.prefix()
            ),
            Self::TargetChangeRequiresConfirmation {
                credential_id,
                bookmark_id,
            } => write!(
                f,
                "{} bookmark {bookmark_id} target change for credential {credential_id} requires confirmation",
                self.prefix()
            ),
            Self::TargetConfirmationCancelled => {
                write!(f, "{} confirmation was cancelled", self.prefix())
            }
            Self::TargetConfirmationInProgress => {
                write!(f, "{} another confirmation is already in progress", self.prefix())
            }
            Self::TargetConfirmationUnavailable => {
                write!(f, "{} native confirmation is unavailable", self.prefix())
            }
            Self::TargetConfirmationRequiresForeground => {
                write!(f, "{} confirmation requires foreground window", self.prefix())
            }
            Self::TargetConfirmationStale => {
                write!(f, "{} target state changed during confirmation", self.prefix())
            }
            Self::TargetConfirmationTargetNotDisplayable => write!(
                f,
                "{} target cannot be safely displayed for confirmation",
                self.prefix()
            ),
            Self::TargetBindingSaveFailed => {
                write!(f, "{} failed to persist updated target binding", self.prefix())
            }
            Self::TargetBindingNotApplied => {
                write!(f, "{} bookmark update failed and binding was rolled back", self.prefix())
            }
            Self::TargetBindingRecoveryIncomplete => write!(
                f,
                "{} bookmark update failed and binding rollback did not complete",
                self.prefix()
            ),
        }
    }
}

impl std::error::Error for CredentialUseDenial {}

/// 会话服务错误；Tauri 命令层原样透出（序列化为错误文案）。
#[derive(Debug, thiserror::Error)]
pub enum AppError {
    /// 会话 id 不存在（已被 close 或从未打开）。
    #[error("session not found: {0}")]
    SessionNotFound(SessionId),
    /// 书签 id 不存在。
    #[error("bookmark not found: {0}")]
    BookmarkNotFound(Uuid),
    /// 书签未关联凭证，无法发起 SSH 认证。
    #[error("bookmark {0} has no credential")]
    NoCredential(Uuid),
    /// host-owned 凭证绑定/目标/原生确认拒绝（SEC-1 §9.4，Display 即稳定前缀）。
    #[error("{0}")]
    CredentialUse(#[from] CredentialUseDenial),
    /// 存储层（书签/凭证库）错误。
    #[error("store error: {0}")]
    Store(String),
    /// SSH 连接/协议错误。
    #[error("ssh error: {0}")]
    Ssh(String),
    /// 本地 PTY 错误。
    #[error("pty error: {0}")]
    Pty(String),
    /// 传输服务错误（任务不存在/状态不允许操作/续传校验失败等）。
    #[error("transfer error: {0}")]
    Transfer(String),
    /// 端口转发隧道错误（M2b）。
    #[error("tunnel error: {0}")]
    Tunnel(String),
    /// 应用处于锁定状态（M3 B4 Fail-Closed IPC 门禁），线格式固定 `"app_locked"`。
    #[error("app_locked")]
    Locked,
    /// 本地 IO 错误。
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

impl Serialize for AppError {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.to_string())
    }
}

/// 本地 PTY 会话的 IO 句柄。
struct LocalIo {
    /// 主端：承载 resize；子进程退出时由退出监视线程取走并丢弃（ConPTY 语义：
    /// 客户进程退出不会关闭伪控制台输出管道，必须主动丢弃主端才能令读取端
    /// 收到 EOF）。取走后 resize 报错（会话已死）。
    master: Arc<Mutex<Option<Box<dyn MasterPty + Send>>>>,
    /// 独立终止句柄（`clone_killer`）：close 时不与退出监视线程的 `wait` 锁竞争。
    killer: Arc<Mutex<Box<dyn portable_pty::ChildKiller + Send + Sync>>>,
    /// 输入写入端（只能取一次）；close 时置空（丢弃写入端向从端发 EOF）。
    writer: Arc<Mutex<Option<Box<dyn std::io::Write + Send>>>>,
    /// Windows ConPTY Job 围栏（非 Windows 为空实现）：shell 退出或会话关闭时
    /// 终止 shell、孙进程与 conhost 整棵进程树；应用退出时句柄关闭亦兜底终止。
    job: Option<Arc<crate::pty_job::PtyJob>>,
}

/// SSH 会话的 IO 句柄。
struct SshIo {
    /// 通道写半：write/resize/close（russh 侧全部为 `&self` 方法）。
    write: SshChannelWriteHalf,
    /// 无锁隧道协议原语客户端（与底层 `Arc<Handle>` 共享，不经 `session` 互斥锁）。
    tunnel_client: SshTunnelClient,
    /// 无锁只读 exec 协议原语客户端（M3 B5，与底层 `Arc<Handle>` 共享）。
    exec_client: SshExecClient,
    /// 连接句柄：保持 SSH 连接存活，close 时断开（幂等）。
    /// 异步锁（guard 需跨 `disconnect().await` 持有，std 锁会使 future 失去 Send）。
    session: tokio::sync::Mutex<SshSession>,
}

/// 会话条目；命令层与泵经 `Arc` 共享。
struct SessionIo {
    /// 具体来源句柄。
    kind: SessionIoKind,
    /// 输出闸门发送端：`attach` 置真后，缓冲的输出事件按序冲刷并实时转发。
    gate_tx: watch::Sender<bool>,
}

/// 会话来源句柄。
enum SessionIoKind {
    Local(LocalIo),
    Ssh(SshIo),
}

/// 统一会话服务。方法只要求 `&self`，可跨线程共享（Tauri State / 测试皆可）。
pub struct SessionService {
    bookmarks: Arc<BookmarkStore>,
    credentials: Arc<CredentialStore>,
    known_hosts: PathBuf,
    sessions: Mutex<HashMap<SessionId, Arc<SessionIo>>>,
    next_id: AtomicU64,
}

/// SEC-1 §9.2 最后防线：在调用 `credentials.secret()` 之前完整校验
/// host-owned 凭证的标记、绑定、owner、书签引用、确认状态与精确目标。
///
/// 共享凭证（`is_host_owned == false`）直接放行（SEC-2 范围）。
pub(crate) fn ensure_session_credential_binding(
    credentials: &CredentialStore,
    bookmark: &Bookmark,
    credential_id: Uuid,
) -> Result<(), AppError> {
    if !credentials.is_host_owned(credential_id) {
        return Ok(());
    }
    let (Some(owner), Some(binding)) = (
        credentials.owner_of(credential_id),
        credentials.binding_of(credential_id),
    ) else {
        return Err(AppError::CredentialUse(CredentialUseDenial::BindingMissing {
            credential_id,
            reason: BindingMissingReason::RecordMissing,
        }));
    };
    if owner != bookmark.id {
        return Err(AppError::CredentialUse(CredentialUseDenial::OwnerMismatch {
            credential_id,
            owner,
        }));
    }
    if bookmark.credential_id != Some(credential_id) {
        return Err(AppError::CredentialUse(CredentialUseDenial::NotReferenced {
            credential_id,
            bookmark_id: bookmark.id,
        }));
    }
    let Some(bound_target) = binding
        .target
        .as_ref()
        .filter(|_| binding.state == HostBindingState::Confirmed)
    else {
        return Err(AppError::CredentialUse(
            CredentialUseDenial::BindingUnconfirmed { credential_id },
        ));
    };
    if bound_target.validate().is_err()
        || !bound_target.matches_parts(&bookmark.host, bookmark.port, &bookmark.username)
    {
        return Err(AppError::CredentialUse(CredentialUseDenial::TargetMismatch {
            credential_id,
        }));
    }
    Ok(())
}

impl SessionService {
    /// 构造服务：书签库、凭证库与 known_hosts 路径由调用方装配
    /// （应用侧为 AppState::init，测试侧为临时目录存储）。
    pub fn new(
        bookmarks: Arc<BookmarkStore>,
        credentials: Arc<CredentialStore>,
        known_hosts: impl Into<PathBuf>,
    ) -> Self {
        Self {
            bookmarks,
            credentials,
            known_hosts: known_hosts.into(),
            sessions: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
        }
    }

    /// 打开会话，返回 (会话 id, 事件接收端)。
    ///
    /// 调用方负责消费接收端（生产环境转发为 Tauri 事件；测试直接断言）。
    /// 接收端被丢弃时读取侧推块失败，泵随即退出，会话资源随条目回收。
    pub async fn open(
        &self,
        kind: SessionKind,
    ) -> Result<(SessionId, mpsc::Receiver<SessionEvent>), AppError> {
        self.open_with_progress(kind, None).await
    }

    /// [`SessionService::open`] 的带进度版本：SSH 连接各阶段（dial/handshake/
    /// auth/pty/shell）完成时经 `progress` 通道发出 [`ConnectProgressMark`]；
    /// `progress: None` 或接收端被丢弃时进度就地丢弃，连接行为不变。
    /// Local（ConPTY）会话无阶段可报，不发任何进度。
    pub async fn open_with_progress(
        &self,
        kind: SessionKind,
        progress: Option<mpsc::Sender<ConnectProgressMark>>,
    ) -> Result<(SessionId, mpsc::Receiver<SessionEvent>), AppError> {
        self.open_with(kind, progress, None).await
    }

    /// 三参入口（Round 10）：SSH 首连指纹确认经 `hostkey` 回报上层（确认答复
    /// 为异步回调返回）；已建立后同通道回传指纹（needs_confirm=false）供图签
    /// 展示。`hostkey=None` 时沿用 TOFU 自动信任（测试/旧路径）。
    pub async fn open_with(
        &self,
        kind: SessionKind,
        progress: Option<mpsc::Sender<ConnectProgressMark>>,
        hostkey: Option<HostKeyReporter>,
    ) -> Result<(SessionId, mpsc::Receiver<SessionEvent>), AppError> {
        self.open_with_2fa(kind, progress, hostkey, None).await
    }

    /// 四参入口（M3 B3）：在 [`Self::open_with`] 基础上注入交互式 2FA 回调。
    pub async fn open_with_2fa(
        &self,
        kind: SessionKind,
        progress: Option<mpsc::Sender<ConnectProgressMark>>,
        hostkey: Option<HostKeyReporter>,
        two_factor: Option<TwoFactorReporter>,
    ) -> Result<(SessionId, mpsc::Receiver<SessionEvent>), AppError> {
        // S4 收紧（S3 裁定 Minor）：无 reporter 的 SSH 自动信任回退仅保留给
        // crate 内单元测试的显式调用；生产构建（含集成测试构建的库）一律
        // 拒绝——交互命令层 session_open 已强制携带确认通道，禁止静默
        // TOFU 建立信任。
        #[cfg(not(test))]
        if matches!(&kind, SessionKind::Ssh { .. }) && hostkey.is_none() {
            return Err(AppError::Ssh(
                "interactive ssh open requires a host-key confirmation channel".into(),
            ));
        }
        match kind {
            SessionKind::Local { shell } => self.open_local(shell).await,
            SessionKind::Ssh { bookmark_id } => {
                self.open_ssh(bookmark_id, progress, hostkey, two_factor)
                    .await
            }
        }
    }

    /// 向会话写入输入字节。会话不存在时返回 [`AppError::SessionNotFound`]。
    pub async fn write(&self, id: SessionId, data: Vec<u8>) -> Result<(), AppError> {
        let io = self.get(id)?;
        match &io.kind {
            SessionIoKind::Local(local) => {
                // 阻塞写放独立线程池，避免占住异步执行器。
                let writer = Arc::clone(&local.writer);
                tokio::task::spawn_blocking(move || {
                    let mut guard = writer.lock().expect("pty writer lock poisoned");
                    let w = guard.as_mut().ok_or_else(|| {
                        std::io::Error::new(std::io::ErrorKind::BrokenPipe, "pty writer unavailable")
                    })?;
                    w.write_all(&data)?;
                    w.flush()
                })
                .await
                .map_err(|e| AppError::Pty(format!("pty writer task failed: {e}")))?
                .map_err(AppError::from)
            }
            SessionIoKind::Ssh(ssh) => {
                ssh.write
                    .data(&data[..])
                    .await
                    .map_err(|e| AppError::Ssh(e.to_string()))
            }
        }
    }

    /// 在当前 SSH 会话上打开一条新的 SFTP 子系统通道（M2a Task 4）。
    ///
    /// 每次调用建立独立 SFTP 会话，调用方独占使用（浏览命令与传输执行互不
    /// 共享句柄）；底层 SSH 连接与会话同生灭，会话关闭后调用返回错误。
    /// 本地 PTY 会话没有 SFTP 能力，以错误拒绝。
    pub async fn sftp(&self, id: SessionId) -> Result<SftpSession, AppError> {
        let io = self.get(id)?;
        let SessionIoKind::Ssh(ssh) = &io.kind else {
            return Err(AppError::Ssh(format!("session {id} is not an ssh session")));
        };
        ssh.session
            .lock()
            .await
            .sftp()
            .await
            .map_err(|e| AppError::Ssh(e.to_string()))
    }

    /// 获取活跃 SSH 会话的无锁隧道协议原语客户端（M2b）。
    ///
    /// 会话不存在返回 [`AppError::SessionNotFound`]；非 SSH 会话返回
    /// [`AppError::Tunnel`]。不获取 `ssh.session` 异步互斥锁。
    pub fn tunnel_client(&self, id: SessionId) -> Result<SshTunnelClient, AppError> {
        let io = self.get(id)?;
        let SessionIoKind::Ssh(ssh) = &io.kind else {
            return Err(AppError::Tunnel(format!("session {id} is not an ssh session")));
        };
        Ok(ssh.tunnel_client.clone())
    }

    /// 获取活跃 SSH 会话的无锁只读 exec 协议原语客户端（M3 B5）。
    ///
    /// 会话不存在返回 [`AppError::SessionNotFound`]；非 SSH 会话返回
    /// [`AppError::Ssh`]。不获取 `ssh.session` 异步互斥锁。
    pub fn exec_client(&self, id: SessionId) -> Result<SshExecClient, AppError> {
        let io = self.get(id)?;
        let SessionIoKind::Ssh(ssh) = &io.kind else {
            return Err(AppError::Ssh(format!("session {id} is not an ssh session")));
        };
        Ok(ssh.exec_client.clone())
    }

    /// 修改远端路径权限（F5 Task 4）。
    ///
    /// 只提交 POSIX 权限位 `0..=0o7777`；越界值由 core 在请求前拒绝（命令层
    /// 不重复放宽）。不实现 chown/chgrp，错误原样映射为 [`AppError::Ssh`]，
    /// 不静默成功；会话不存在/非 SSH 会话同样返回错误。
    pub async fn chmod(&self, id: SessionId, path: &str, mode: u32) -> Result<(), AppError> {
        let sftp = self.sftp(id).await?;
        sftp.chmod(path, mode)
            .await
            .map_err(|e| AppError::Ssh(e.to_string()))
    }

    /// 放行会话的输出闸门：attach 前产生的输出事件按序冲刷给已注册的
    /// 监听方，此后实时转发。会话不存在时为无操作（幂等）。
    pub fn attach(&self, id: SessionId) {
        if let Some(io) = self
            .sessions
            .lock()
            .expect("session map poisoned")
            .get(&id)
        {
            let _ = io.gate_tx.send(true);
        }
    }

    /// 调整会话终端尺寸（cols × rows）。会话不存在时返回
    /// [`AppError::SessionNotFound`]。
    pub async fn resize(&self, id: SessionId, cols: u16, rows: u16) -> Result<(), AppError> {
        let io = self.get(id)?;
        match &io.kind {
            SessionIoKind::Local(local) => {
                let guard = local.master.lock().expect("pty master lock poisoned");
                let master = guard
                    .as_ref()
                    .ok_or_else(|| AppError::Pty("pty master closed (session ended)".into()))?;
                master
                    .resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
                    .map_err(|e| AppError::Pty(e.to_string()))
            }
            SessionIoKind::Ssh(ssh) => ssh
                .write
                .window_change(u32::from(cols), u32::from(rows), 0, 0)
                .await
                .map_err(|e| AppError::Ssh(e.to_string())),
        }
    }

    /// 关闭会话：终止本地子进程 / 断开 SSH 连接；泵线程在读取侧收到
    /// EOF 或通道关闭后发送 `Closed` 事件收尾。幂等：会话不存在时为
    /// 无操作。
    pub async fn close(&self, id: SessionId) -> Result<(), AppError> {
        let io = self.sessions.lock().expect("session map poisoned").remove(&id);
        let Some(io) = io else { return Ok(()) };
        match &io.kind {
            SessionIoKind::Local(local) => {
                // 先终止 Job 围栏：shell 的孙进程与 ConPTY conhost 一并回收，
                // 避免 `TerminateProcess` 只杀 shell 后 conhost 空转成孤儿
                // （随后 ClosePseudoConsole 也可能因未回收的进程长时间阻塞）。
                if let Some(job) = &local.job {
                    job.terminate();
                }
                // 用独立终止句柄 kill（不与退出监视线程的 `wait` 锁竞争）；
                // 已退出的进程 kill 会失败，忽略。随后丢弃写入端；退出监视线程
                // 取走主端后读取端 EOF，泵发送 Closed。
                local.killer.lock().expect("pty killer lock poisoned").kill().ok();
                *local.writer.lock().expect("pty writer lock poisoned") = None;
                Ok(())
            }
            SessionIoKind::Ssh(ssh) => {
                let _ = ssh.write.close().await;
                ssh.session
                    .lock()
                    .await
                    .disconnect()
                    .await
                    .map_err(|e| AppError::Ssh(e.to_string()))
            }
        }
    }

    /// 关闭全部活跃会话（M3 B4 联动锁库 / 破坏性重置路径使用）。
    /// 先持短锁提取全部 id 并释放锁，再逐个执行 `close().await`。
    pub async fn close_all(&self) {
        let ids: Vec<SessionId> = self
            .sessions
            .lock()
            .expect("session map poisoned")
            .keys()
            .copied()
            .collect();
        for id in ids {
            let _ = self.close(id).await;
        }
    }

    /// 按 id 取会话条目（Arc 克隆，锁不跨 await）。
    fn get(&self, id: SessionId) -> Result<Arc<SessionIo>, AppError> {
        self.sessions
            .lock()
            .expect("session map poisoned")
            .get(&id)
            .cloned()
            .ok_or(AppError::SessionNotFound(id))
    }

    /// 分配自增会话 id（从 1 起）。
    fn alloc_id(&self) -> SessionId {
        self.next_id.fetch_add(1, Ordering::Relaxed)
    }

    /// 本地会话围栏内的 conhost PID（诊断/回归测试用；非本地会话为 None）。
    #[doc(hidden)]
    pub fn local_conhost_pids(&self, id: SessionId) -> Option<Vec<u32>> {
        let io = self
            .sessions
            .lock()
            .expect("session map poisoned")
            .get(&id)
            .cloned()?;
        match &io.kind {
            SessionIoKind::Local(local) => local.job.as_ref().map(|job| job.conhost_pids()),
            SessionIoKind::Ssh(_) => None,
        }
    }

    /// 打开本地 PTY 会话。
    async fn open_local(
        &self,
        shell: Option<String>,
    ) -> Result<(SessionId, mpsc::Receiver<SessionEvent>), AppError> {
        // ConPTY 围栏：openpty 前快照本进程的 conhost 子进程，spawn 后差分把
        // 新 conhost 与 shell 一起收入 Job Object。创建锁覆盖整个快照/差分窗口。
        let _spawn_guard = LOCAL_SPAWN_LOCK.lock().expect("local spawn lock poisoned");
        let conhost_before = crate::pty_job::conhost_children_of_self();
        let mut job = match crate::pty_job::PtyJob::create() {
            Ok(job) => Some(job),
            Err(err) => {
                // 围栏不可用时仍允许打开本地终端（降级），但孤儿风险回归，
                // 必须留痕便于诊断。
                log::warn!("local pty job unavailable, orphan conhost containment disabled: {err}");
                None
            }
        };

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize::default())
            .map_err(|e| AppError::Pty(e.to_string()))?;
        // shell 缺省走 portable-pty 的平台默认（Windows: ComSpec；Unix: $SHELL）。
        let cmd = match shell {
            Some(prog) => CommandBuilder::new(prog),
            None => CommandBuilder::new_default_prog(),
        };
        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| AppError::Pty(e.to_string()))?;
        if let Some(job) = &mut job {
            match child.process_id() {
                Some(pid) => {
                    if let Err(err) = job.assign_child(pid) {
                        log::warn!("local pty job: assign shell pid={pid} failed: {err}");
                    }
                }
                None => log::warn!("local pty job: shell process id unavailable"),
            }
            // ConPTY 的 `conhost.exe --headless` 是应用进程的直接子进程，
            // 不属于 shell 的后代，必须单独收入围栏。
            let assigned = job.assign_new_conhosts(&conhost_before);
            if assigned == 0 {
                log::warn!(
                    "local pty job: no conpty conhost observed after spawn; \
                     close may block on ClosePseudoConsole"
                );
            }
        }
        drop(_spawn_guard);
        // 丢弃自身的从端句柄：从端全部关闭后主端才能感知 EOF。
        drop(pair.slave);
        let reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| AppError::Pty(e.to_string()))?;
        let writer = pair.master.take_writer().map_err(|e| AppError::Pty(e.to_string()))?;

        let (tx, rx) = mpsc::channel::<SessionEvent>(CHANNEL_BLOCKS);
        let child = Arc::new(Mutex::new(child));
        let killer = Arc::new(Mutex::new(
            child.lock().expect("pty child lock poisoned").clone_killer(),
        ));
        let master_cell = Arc::new(Mutex::new(Some(pair.master)));
        let job = job.map(Arc::new);

        // 退出监视线程：阻塞等待子进程退出；退出后终止 Job 围栏（回收残留
        // 孙进程与 conhost，保证 ClosePseudoConsole 不被未回收进程阻塞），
        // 再取走并丢弃主端，读取端随之 EOF（ConPTY 下客户进程退出不会自行
        // 关闭输出管道）。
        let (status_tx, status_rx) = std::sync::mpsc::channel();
        {
            let child = Arc::clone(&child);
            let master_cell = Arc::clone(&master_cell);
            let job_for_exit = job.clone();
            std::thread::Builder::new()
                .name("tktermial-pty-exit".into())
                .spawn(move || {
                    let status = child.lock().expect("pty child lock poisoned").wait();
                    if let Some(job) = &job_for_exit {
                        job.terminate();
                    }
                    drop(master_cell.lock().expect("pty master lock poisoned").take());
                    let _ = status_tx.send(status);
                })
                .map_err(AppError::Io)?;
        }

        // 读取线程：阻塞读 → 固定 256 KiB 分块 → 有界 mpsc（满则本线程阻塞）。
        let killer_for_pump = Arc::clone(&killer);
        let master_for_pump = Arc::clone(&master_cell);
        std::thread::Builder::new()
            .name("tktermial-pty-pump".into())
            .spawn(move || pump_local(reader, tx, killer_for_pump, master_for_pump, status_rx))
            .map_err(AppError::Io)?;

        // 输出闸门：attach 前缓冲（ConPTY 启动探测早于前端监听注册），attach
        // 后按序冲刷并实时转发。
        let (gate_tx, gate_rx) = watch::channel(false);
        let (tx_out, rx_out) = mpsc::channel(CHANNEL_BLOCKS);
        tokio::spawn(forward_until_attach(rx, tx_out, gate_rx));

        let id = self.alloc_id();
        self.sessions.lock().expect("session map poisoned").insert(
            id,
            Arc::new(SessionIo {
                kind: SessionIoKind::Local(LocalIo {
                    master: master_cell,
                    killer,
                    writer: Arc::new(Mutex::new(Some(writer))),
                    job,
                }),
                gate_tx,
            }),
        );
        Ok((id, rx_out))
    }

    /// 打开 SSH 会话：书签 → 凭证 → 连接（分阶段上报）→ shell 通道，汇入同一
    /// 事件管线。
    async fn open_ssh(
        &self,
        bookmark_id: Uuid,
        progress: Option<mpsc::Sender<ConnectProgressMark>>,
        hostkey: Option<HostKeyReporter>,
        two_factor: Option<TwoFactorReporter>,
    ) -> Result<(SessionId, mpsc::Receiver<SessionEvent>), AppError> {
        let bookmark = self
            .bookmarks
            .list()
            .into_iter()
            .find(|b| b.id == bookmark_id)
            .ok_or(AppError::BookmarkNotFound(bookmark_id))?;
        let credential_id = bookmark.credential_id.ok_or(AppError::NoCredential(bookmark_id))?;
        // host-owned 目标绑定最后防线（SEC-1 §9.2）：在取秘密与 TOTP 前校验完整绑定。
        ensure_session_credential_binding(&self.credentials, &bookmark, credential_id)?;
        let kind = self
            .credentials
            .secret(credential_id)
            .map_err(|e| AppError::Store(e.to_string()))?;
        // C2：TOTP 仅在 SEC-1 绑定校验通过后一次性读取并传入每会话 connect_with_2fa 闭包，
        // 严禁回调期间重新从 AppState 未校验读取。
        let saved_totp = self
            .credentials
            .totp(credential_id)
            .map_err(|e| AppError::Store(e.to_string()))?;
        let auth = SshAuth::try_from(&kind).map_err(|e| AppError::Ssh(e.to_string()))?;
        let cfg_host = bookmark.host.clone();
        let cfg_port = bookmark.port;
        let cfg = SshConfig {
            host: bookmark.host,
            port: bookmark.port,
            username: bookmark.username,
            auth,
        };
        // Round 10/S3：首连/变更确认接线——有 reporter 时用 prompted 策略
        // （弹确认框等待用户答复；首连拒绝不写 known_hosts，变更接受由 core
        // 以 CAS 更新记录）。无 reporter 仅限 crate 内单元测试（open_with 在
        // 非 test 构建已拒绝），生产/集成构建不存在自动信任路径（S0/S4）。
        // 变更类别由 core 的 HostKeyPromptInfo.stored 判定（Some=已记录指纹
        // 与出示值不一致）。CAS 成功的结果日志由 core 在 replace 成功处直接
        // 记录（认证之前），本层不再以连接成功作为审计前提（E2）。
        //
        // S4 定时拆分：活动时间预算（30s）在确认等待期间挂起；确认期限
        // （5 分钟）独立计，到期返回 HostKeyDecision::Timeout → core 报
        // HostKeyPromptTimeout。
        let deadline = Arc::new(ConnectDeadline::new(CONNECT_TIMEOUT));
        let confirm = match &hostkey {
            Some(reporter) => {
                let reporter = Arc::clone(reporter);
                let deadline = Arc::clone(&deadline);
                let prompt: tk_core::ssh::HostKeyPrompt =
                    Box::new(move |info: HostKeyPromptInfo| {
                        let reporter = Arc::clone(&reporter);
                        let deadline = Arc::clone(&deadline);
                        // 变更检测/首连确认的审计线索（指纹值非秘密，含时间）。
                        log::info!(
                            "hostkey_prompt host={} port={} kind={} stored={} presented={} at_unix_ms={}",
                            info.host,
                            info.port,
                            if info.stored.is_some() { "changed" } else { "first" },
                            info.stored.as_deref().unwrap_or("-"),
                            info.presented,
                            now_epoch_millis()
                        );
                        let kind = if info.stored.is_some() {
                            HostKeyPromptKind::Changed
                        } else {
                            HostKeyPromptKind::First
                        };
                        let stored_fingerprint = info.stored.clone();
                        Box::pin(async move {
                            run_hostkey_prompt(
                                &reporter,
                                HostKeyInfo {
                                    host: info.host,
                                    port: info.port,
                                    fingerprint: info.presented,
                                    needs_confirm: true,
                                    kind,
                                    stored_fingerprint,
                                },
                                HOSTKEY_PROMPT_TIMEOUT,
                                &deadline,
                            )
                            .await
                        })
                    });
                HostKeyConfirm::prompted(&self.known_hosts, prompt)
            }
            None => HostKeyConfirm::auto(&self.known_hosts),
        };
        // 阶段回调：core 连接推进时逐阶段发出 (阶段名, 毫秒)。接收端被丢弃
        // （调用方未取进度）时发送失败，就地忽略——连接行为不受影响。
        let on_stage: ConnectProgress = Arc::new(move |stage: ConnectStage, ms: u64| {
            if let Some(progress) = &progress {
                let _ = progress.try_send(ConnectProgressMark {
                    stage: stage.as_str().to_owned(),
                    ms,
                });
            }
        });
        let two_factor_prompt: Option<tk_core::ssh::TwoFactorPrompt> = two_factor.map(|reporter| {
            let deadline = Arc::clone(&deadline);
            let host = cfg_host.clone();
            let port = cfg_port;
            let prompt: tk_core::ssh::TwoFactorPrompt =
                Box::new(move |info: TwoFactorPromptInfo| {
                    let reporter = Arc::clone(&reporter);
                    let deadline = Arc::clone(&deadline);
                    let host = host.clone();
                    Box::pin(async move {
                        run_two_factor_prompt(
                            &reporter,
                            info,
                            host,
                            port,
                            TWO_FACTOR_PROMPT_TIMEOUT,
                            &deadline,
                        )
                        .await
                    })
                });
            prompt
        });
        // S4：拨号/握手/认证/pty/shell 合并为“活动时间”预算；指纹确认与 2FA 等待
        // 由各自 guard 暂停该预算，不消耗 30 秒。
        let network = async {
            let mut session = SshSession::connect_with_2fa(
                cfg,
                confirm,
                saved_totp,
                two_factor_prompt,
                Some(&on_stage),
            )
            .await
            .map_err(|e| {
                log_hostkey_outcome(&cfg_host, cfg_port, &e);
                AppError::Ssh(e.to_string())
            })?;
            // 变更确认接受后的“记录已替换”审计由 core 在 CAS 成功时写（E2）。
            let channel = session
                .shell_channel_with_progress(Some(&on_stage))
                .await
                .map_err(|e| AppError::Ssh(e.to_string()))?;
            Ok::<_, AppError>((session, channel))
        };
        let (session, channel) = deadline.run(network).await.map_err(|ConnectTimeout| {
            log::warn!(
                "ssh_connect_timeout host={} port={} at_unix_ms={}",
                cfg_host,
                cfg_port,
                now_epoch_millis()
            );
            AppError::Ssh(CONNECT_TIMEOUT_MESSAGE.to_string())
        })??;
        // Round 10：已建立态回传指纹（needs_confirm=false，图签"指纹"格显示；
        // known_hosts 已在握手校验时记录/匹配）。E2 顺手①：直接使用握手
        // 校验通过时捕获的出示指纹，不二次读盘——清除/重建记录窗口下
        // "已建立"仍显示本次实际信任的指纹，而不是"—"。
        if let Some(reporter) = &hostkey
            && let Some(fingerprint) = session.verified_fingerprint().map(str::to_string)
        {
            reporter(HostKeyInfo {
                host: cfg_host.clone(),
                port: cfg_port,
                fingerprint,
                needs_confirm: false,
                kind: HostKeyPromptKind::First,
                stored_fingerprint: None,
            })
            .await;
        }
        // Round 9：SSH 会话进入已建立态 → 戳记书签"上次连接"落盘（本地会话
        // 不调用；失败路径自然不写）。落盘失败仅记录，不影响会话建立。
        if let Err(e) = mark_bookmark_connected(&self.bookmarks, bookmark_id) {
            log::warn!("mark bookmark last_connected_at failed: {e}");
        }
        let (read_half, write_half) = channel.split();

        let (tx, rx) = mpsc::channel::<SessionEvent>(CHANNEL_BLOCKS);
        tokio::spawn(pump_ssh(read_half, tx));

        // 输出闸门：与 Local 同一语义（attach 前缓冲、attach 后放行）。
        let (gate_tx, gate_rx) = watch::channel(false);
        let (tx_out, rx_out) = mpsc::channel(CHANNEL_BLOCKS);
        tokio::spawn(forward_until_attach(rx, tx_out, gate_rx));

        let id = self.alloc_id();
        let tunnel_client = session.tunnel_client();
        let exec_client = session.exec_client();
        self.sessions.lock().expect("session map poisoned").insert(
            id,
            Arc::new(SessionIo {
                kind: SessionIoKind::Ssh(SshIo {
                    write: write_half,
                    tunnel_client,
                    exec_client,
                    session: tokio::sync::Mutex::new(session),
                }),
                gate_tx,
            }),
        );
        Ok((id, rx_out))
    }
}

/// 信任边界失败的结果审计（连接失败路径）：确认拒绝/变更未信任/CAS 冲突/
/// 写失败/超时各自一条结构化日志；成功路径不在此记录。指纹值非秘密。
fn log_hostkey_outcome(host: &str, port: u16, error: &tk_core::ssh::SshError) {
    let at = now_epoch_millis();
    match error {
        tk_core::ssh::SshError::HostKeyRejected => {
            log::info!("hostkey_rejected host={host} port={port} at_unix_ms={at}");
        }
        tk_core::ssh::SshError::HostKeyChanged { stored, presented } => {
            log::warn!(
                "hostkey_changed_untrusted host={host} port={port} stored={stored} presented={presented} at_unix_ms={at}"
            );
        }
        tk_core::ssh::SshError::HostKeyRecordConflict => {
            log::warn!("hostkey_record_conflict host={host} port={port} at_unix_ms={at}");
        }
        tk_core::ssh::SshError::HostKeyWriteFailed(detail) => {
            log::warn!(
                "hostkey_write_failed host={host} port={port} detail={detail} at_unix_ms={at}"
            );
        }
        tk_core::ssh::SshError::HostKeyPromptTimeout => {
            log::info!("hostkey_prompt_timeout host={host} port={port} at_unix_ms={at}");
        }
        tk_core::ssh::SshError::TwoFactorRequired => {
            log::info!("two_factor_required host={host} port={port} at_unix_ms={at}");
        }
        tk_core::ssh::SshError::TwoFactorCancelled => {
            log::info!("two_factor_cancelled host={host} port={port} at_unix_ms={at}");
        }
        tk_core::ssh::SshError::TwoFactorTimeout => {
            log::info!("two_factor_timeout host={host} port={port} at_unix_ms={at}");
        }
        _ => {}
    }
}

/// 会话进入已建立态时戳记书签"上次连接"（Round 9：记录时刻 = 进入已建立态；
/// 失败不写；同时为 M2"最近"虚拟组的依赖字段）。落盘失败上抛由调用方降级。
///
/// R1 C1：只更新时间戳（`BookmarkStore::touch_last_connected`），不重写整条
/// 书签——并发凭证删除正在解除引用时，戳记不会把旧 `credential_id` 写回。
pub(crate) fn mark_bookmark_connected(
    bookmarks: &BookmarkStore,
    bookmark_id: Uuid,
) -> Result<(), AppError> {
    let updated = bookmarks
        .touch_last_connected(bookmark_id, now_epoch_secs())
        .map_err(|e| AppError::Store(e.to_string()))?;
    if !updated {
        return Err(AppError::BookmarkNotFound(bookmark_id));
    }
    Ok(())
}

/// 当前 epoch 秒（时钟回拨等异常回退 0）。
fn now_epoch_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// 当前 epoch 毫秒（审计日志用；时钟异常回退 0）。
fn now_epoch_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// attach 前缓冲输出事件、attach 后按序冲刷并实时转发。
///
/// ConPTY 启动即发 DSR 光标查询（`\x1b[6n`）并等待终端应答后才渲染；该探测
/// 在 `session_open` 返回后数毫秒内到达，早于前端事件监听注册——直接转发会
/// 使首批字节（含 DSR）丢失，ConPTY 因等不到应答而永久停滞。前端注册完
/// 监听后调用 `attach`，缓冲事件按序冲刷，随后实时转发（字节不丢、顺序不变）。
/// 缓冲达上限（与既有背压窗口一致）后暂停消费泵通道，泵侧自然阻塞，不丢字节。
async fn forward_until_attach(
    mut rx: mpsc::Receiver<SessionEvent>,
    tx: mpsc::Sender<SessionEvent>,
    mut gate: watch::Receiver<bool>,
) {
    let mut buffered: Vec<SessionEvent> = Vec::new();
    loop {
        if *gate.borrow_and_update() {
            for event in std::mem::take(&mut buffered) {
                if tx.send(event).await.is_err() {
                    return; // 接收端已丢弃
                }
            }
            match rx.recv().await {
                Some(event) => {
                    if tx.send(event).await.is_err() {
                        return;
                    }
                }
                None => break,
            }
        } else {
            tokio::select! {
                biased;
                changed = gate.changed() => {
                    if changed.is_err() {
                        // 闸门随会话条目移除而丢弃（已 close 且从未 attach）：
                        // 缓冲与后续事件均无处投递，直接收尾。
                        break;
                    }
                }
                event = rx.recv(), if buffered.len() < CHANNEL_BLOCKS => {
                    match event {
                        Some(event) => buffered.push(event),
                        None => break, // 泵已结束且未 attach：缓冲随转发器丢弃
                    }
                }
            }
        }
    }
}

/// 本地会话退出 → 结构化失败（退出码归入 process_exited；detail 保留泵文案）。
fn local_session_failure(reason: &str) -> SessionFailure {
    SessionFailure::new(FailureCode::ProcessExited, reason)
}

/// SSH 会话退出 → 结构化失败：有退出码=process_exited，无则 remote_channel_closed。
fn ssh_session_failure(exit_code: Option<u32>, reason: &str) -> SessionFailure {
    let code = match exit_code {
        Some(_) => FailureCode::ProcessExited,
        None => FailureCode::RemoteChannelClosed,
    };
    SessionFailure::new(code, reason)
}

/// 本地会话泵：阻塞读取 → 固定 256 KiB 分块推入有界 mpsc；EOF/读错误后经
/// 退出监视线程取子进程退出码，恰好发送一次 `Closed`。接收端被丢弃时直接
/// 退出。读取端异常中断（子进程仍在运行）时先终止子进程再收退出码。
fn pump_local(
    mut reader: Box<dyn Read + Send>,
    tx: mpsc::Sender<SessionEvent>,
    killer: Arc<Mutex<Box<dyn portable_pty::ChildKiller + Send + Sync>>>,
    master: Arc<Mutex<Option<Box<dyn MasterPty + Send>>>>,
    status_rx: std::sync::mpsc::Receiver<std::io::Result<portable_pty::ExitStatus>>,
) {
    let mut buf = vec![0u8; OUTPUT_CHUNK_MAX];
    let mut read_error: Option<std::io::Error> = None;
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if tx.blocking_send(SessionEvent::Output(buf[..n].to_vec())).is_err() {
                    // 接收端已丢弃：无处投递，直接退出。
                    return;
                }
            }
            Err(e) => {
                read_error = Some(e);
                break;
            }
        }
    }
    // 读取端先于子进程退出中断（如 master 被外部提前丢弃）：用独立终止句柄
    // 终止子进程（不碰退出监视线程持有的子进程锁，避免与 wait 死锁），让
    // 监视线程完成并交出退出码。
    if read_error.is_some() {
        if let Some(m) = master.lock().expect("pty master lock poisoned").take() {
            drop(m);
        }
        killer.lock().expect("pty killer lock poisoned").kill().ok();
    }
    let exit_code = status_rx.recv().ok().and_then(|status| status.ok()).map(|s| s.exit_code());
    let reason = match (read_error, exit_code) {
        (Some(e), Some(code)) => format!("pty read error: {e}; process exited with code {code}"),
        (Some(e), None) => format!("pty read error: {e}; process exited"),
        (None, Some(code)) => format!("process exited with code {code}"),
        (None, None) => "process exited".to_string(),
    };
    let _ = tx.blocking_send(SessionEvent::Closed(local_session_failure(&reason)));
}

/// SSH 会话泵：通道消息 → 同一事件管线；`ExitStatus` 记录退出码，EOF/Close
/// 结束读取并恰好发送一次 `Closed`。通道满时 `send().await` 暂停读取
/// （SSH 流控窗口自然限流，不丢字节）。
async fn pump_ssh(mut read_half: SshChannelReadHalf, tx: mpsc::Sender<SessionEvent>) {
    let mut exit_code: Option<u32> = None;
    loop {
        match read_half.wait().await {
            Some(ChannelMsg::Data { data }) => {
                if tx.send(SessionEvent::Output(data.to_vec())).await.is_err() {
                    return;
                }
            }
            // stderr（ext=1）并入输出流，终端渲染需要。
            Some(ChannelMsg::ExtendedData { data, .. }) => {
                if tx.send(SessionEvent::Output(data.to_vec())).await.is_err() {
                    return;
                }
            }
            Some(ChannelMsg::ExitStatus { exit_status }) => exit_code = Some(exit_status),
            Some(ChannelMsg::Eof) => {}
            Some(ChannelMsg::Close) => break,
            Some(_) => {}
            None => break,
        }
    }
    let reason = match exit_code {
        Some(code) => format!("remote process exited with code {code}"),
        None => "remote channel closed".to_string(),
    };
    let _ = tx.send(SessionEvent::Closed(ssh_session_failure(exit_code, &reason))).await;
}

// —— 主机指纹事件载荷测试（S3） ——

#[cfg(test)]
mod hostkey_payload_tests {
    use super::{HostKeyInfo, HostKeyPromptKind};

    /// 事件契约：kind（first|changed）与 stored_fingerprint 进入载荷；
    /// 首连 stored 缺省时不输出（serde default 语义）。
    #[test]
    fn hostkey_info_serializes_kind_and_stored_fingerprint() {
        let changed = HostKeyInfo {
            host: "db-01".into(),
            port: 2222,
            fingerprint: "SHA256:presented".into(),
            needs_confirm: true,
            kind: HostKeyPromptKind::Changed,
            stored_fingerprint: Some("SHA256:stored".into()),
        };
        let json = serde_json::to_value(&changed).expect("serialize changed");
        assert_eq!(json["kind"], "changed");
        assert_eq!(json["stored_fingerprint"], "SHA256:stored");
        assert_eq!(json["fingerprint"], "SHA256:presented");
        assert_eq!(json["needs_confirm"], true);

        let first = HostKeyInfo {
            host: "db-01".into(),
            port: 2222,
            fingerprint: "SHA256:presented".into(),
            needs_confirm: true,
            kind: HostKeyPromptKind::First,
            stored_fingerprint: None,
        };
        let json = serde_json::to_value(&first).expect("serialize first");
        assert_eq!(json["kind"], "first");
        assert!(
            json.get("stored_fingerprint").is_none(),
            "first-connect payload omits stored fingerprint"
        );
    }

    /// E1：载荷缺 `kind` 时反序列化默认 `First`；显式 changed 正常解析。
    /// UI 侧另有 stored_fingerprint 非空兜底，二者共同防止变更提示降级为
    /// 可直接接受的首连形态。
    #[test]
    fn hostkey_info_defaults_kind_to_first_when_absent() {
        let json = serde_json::json!({
            "host": "db-01",
            "port": 2222,
            "fingerprint": "SHA256:presented",
            "needs_confirm": true
        });
        let info: HostKeyInfo = serde_json::from_value(json).expect("missing kind deserializes");
        assert_eq!(info.kind, HostKeyPromptKind::First);
        assert_eq!(info.stored_fingerprint, None);

        let json = serde_json::json!({
            "host": "db-01",
            "port": 2222,
            "fingerprint": "SHA256:presented",
            "needs_confirm": true,
            "kind": "changed",
            "stored_fingerprint": "SHA256:stored"
        });
        let info: HostKeyInfo = serde_json::from_value(json).expect("changed deserializes");
        assert_eq!(info.kind, HostKeyPromptKind::Changed);
        assert_eq!(info.stored_fingerprint.as_deref(), Some("SHA256:stored"));
    }
}

// —— 上次连接戳记测试（Round 9） ——

#[cfg(test)]
mod last_connected_tests {
    use super::*;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_store(label: &str) -> (BookmarkStore, PathBuf) {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock before epoch")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "tktermial-lastconn-{label}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let store = BookmarkStore::load(&dir.join("bookmarks.json")).expect("load store");
        (store, dir)
    }

    fn sample(id: Uuid) -> tk_core::model::Bookmark {
        tk_core::model::Bookmark {
            id,
            name: String::from("h"),
            group_id: None,
            host: String::from("192.168.8.111"),
            port: 22,
            username: String::from("root"),
            credential_id: None,
            color: None,
            favorite: false,
            last_connected_at: None,
            tunnels: Vec::new(),
        }
    }

    /// 已建立态戳记：last_connected_at 填为当前 epoch 秒并落盘。
    #[test]
    fn mark_connected_persists_epoch_seconds() {
        let (store, dir) = temp_store("mark");
        let id = Uuid::new_v4();
        store.upsert(sample(id)).expect("upsert");
        let before = now_epoch_secs();
        mark_bookmark_connected(&store, id).expect("mark");
        let saved = store
            .list()
            .into_iter()
            .find(|b| b.id == id)
            .expect("bookmark present")
            .last_connected_at
            .expect("last_connected_at set");
        assert!(saved >= before, "timestamp is now-or-later");
        // 落盘复查（重新加载 store 文件）。
        let reloaded = BookmarkStore::load(&dir.join("bookmarks.json")).expect("reload");
        let from_disk = reloaded.list()[0].last_connected_at.expect("persisted");
        assert_eq!(from_disk, saved, "timestamp persisted to disk");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 未知书签：上抛 BookmarkNotFound 且不产生写入。
    #[test]
    fn mark_unknown_bookmark_errors_without_write() {
        let (store, dir) = temp_store("unknown");
        let err = mark_bookmark_connected(&store, Uuid::new_v4()).expect_err("must fail");
        assert!(matches!(err, AppError::BookmarkNotFound(_)), "got {err}");
        assert!(store.list().is_empty(), "no rows written");
        let _ = std::fs::remove_dir_all(&dir);
    }
}

// —— 连接预算与指纹确认独立期限（S4） ——

#[cfg(test)]
mod connect_deadline_tests {
    use super::{
        run_hostkey_prompt, ConnectDeadline, ConnectTimeout, HostKeyInfo, HostKeyPromptKind,
        HostKeyReporter,
    };
    use std::sync::Arc;
    use std::time::Duration;
    use tk_core::ssh::HostKeyDecision;

    /// 待确认请求载荷（needs_confirm=true）。
    fn prompt_info() -> HostKeyInfo {
        HostKeyInfo {
            host: "10.0.0.8".into(),
            port: 22,
            fingerprint: "SHA256:presented".into(),
            needs_confirm: true,
            kind: HostKeyPromptKind::First,
            stored_fingerprint: None,
        }
    }

    /// 永不答复的 reporter（模拟用户长时间不操作）。
    fn silent_reporter() -> HostKeyReporter {
        Arc::new(|_info: HostKeyInfo| Box::pin(std::future::pending::<bool>()))
    }

    /// 确认期限 5 分钟（虚拟时钟）：到期返回 Timeout（core 据此报
    /// HostKeyPromptTimeout），不再无限挂起。
    #[tokio::test(start_paused = true)]
    async fn prompt_deadline_yields_timeout_decision() {
        let deadline = Arc::new(ConnectDeadline::new(Duration::from_secs(30)));
        let decision = run_hostkey_prompt(
            &silent_reporter(),
            prompt_info(),
            Duration::from_secs(300),
            &deadline,
        )
        .await;
        assert_eq!(
            decision,
            HostKeyDecision::Timeout,
            "5-minute prompt deadline must yield Timeout, not Accept/Reject"
        );
    }

    /// 确认等待挂起连接预算：30 秒按“活动时间”计，300 秒确认等待不消耗
    /// 拨号/握手预算（否则确认框一打开就会被 30 秒超时吞掉）。
    #[tokio::test(start_paused = true)]
    async fn prompt_wait_does_not_consume_connect_budget() {
        let deadline = Arc::new(ConnectDeadline::new(Duration::from_secs(30)));
        let reporter: HostKeyReporter = Arc::new(|_info: HostKeyInfo| {
            Box::pin(async {
                tokio::time::sleep(Duration::from_secs(120)).await;
                true
            })
        });
        let deadline_for_prompt = Arc::clone(&deadline);
        let result = deadline
            .run(async move {
                // 预算内活动 10s → 进入确认（120s，暂停计时）→ 恢复后活动 10s。
                tokio::time::sleep(Duration::from_secs(10)).await;
                let decision = run_hostkey_prompt(
                    &reporter,
                    prompt_info(),
                    Duration::from_secs(300),
                    &deadline_for_prompt,
                )
                .await;
                assert_eq!(decision, HostKeyDecision::Accept);
                tokio::time::sleep(Duration::from_secs(10)).await;
                "connected"
            })
            .await;
        assert!(
            result.is_ok(),
            "prompt wait must not count toward the 30s connect budget"
        );
    }

    /// 无确认等待时预算仍然生效：活动工作超过 30 秒即超时。
    #[tokio::test(start_paused = true)]
    async fn connect_budget_expires_for_slow_active_work() {
        let deadline = Arc::new(ConnectDeadline::new(Duration::from_secs(30)));
        let result = deadline
            .run(async {
                tokio::time::sleep(Duration::from_secs(31)).await;
                "late"
            })
            .await;
        assert!(
            matches!(result, Err(ConnectTimeout)),
            "31s of active work must exceed the 30s budget"
        );
    }

    /// 未进入确认等待的快速路径不受预算影响。
    #[tokio::test(start_paused = true)]
    async fn fast_work_completes_within_budget() {
        let deadline = Arc::new(ConnectDeadline::new(Duration::from_secs(30)));
        let result = deadline
            .run(async {
                tokio::time::sleep(Duration::from_secs(10)).await;
                "connected"
            })
            .await;
        assert!(result.is_ok(), "10s of active work is within the 30s budget");
    }
}

// —— host-owned 所有权最后防线（I3） ——

#[cfg(test)]
mod credential_owner_tests {
    use super::{AppError, Uuid, ensure_session_credential_binding};
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};
    use tk_core::credentials::{Credential, CredentialKind, CredentialStore};
    use tk_core::model::Bookmark;

    fn temp_vault(label: &str) -> (CredentialStore, PathBuf) {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock before epoch")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "tktermial-owner-{label}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let store = CredentialStore::create(&dir.join("vault.json"), "owner-test")
            .expect("create vault");
        (store, dir)
    }

    /// owner 自己可连接；其他书签被明确拒绝且错误文案点明 host-owned；
    /// 共享凭证（无绑定）不受影响。
    #[test]
    fn cross_owner_host_owned_is_rejected_before_secret_use() {
        let (store, dir) = temp_vault("cross");
        let credential_id = Uuid::new_v4();
        let owner = Uuid::new_v4();
        let other = Uuid::new_v4();
        store
            .add_host_owned(
                Credential {
                    id: credential_id,
                    name: "host-secret".into(),
                    kind: CredentialKind::Password {
                        secret: b"secret".to_vec().into(),
                    },
                    totp: None,
                },
                owner,
                tk_core::credentials::CredentialTarget {
                    host: "192.0.2.1".into(),
                    port: 22,
                    username: "root".into(),
                },
                Some(1),
            )
            .expect("add host-owned");

        let bookmark_for = |id: Uuid, credential_id: Uuid| Bookmark {
            id,
            name: "host".into(),
            group_id: None,
            host: "192.0.2.1".into(),
            port: 22,
            username: "root".into(),
            credential_id: Some(credential_id),
            color: None,
            favorite: false,
            last_connected_at: None,
            tunnels: Vec::new(),
        };

        ensure_session_credential_binding(&store, &bookmark_for(owner, credential_id), credential_id)
            .expect("owner may use its own credential");

        let err = ensure_session_credential_binding(
            &store,
            &bookmark_for(other, credential_id),
            credential_id,
        )
        .expect_err("another bookmark must not use host-owned credential");
        assert!(matches!(err, AppError::CredentialUse(_)), "got {err}");
        let text = err.to_string();
        assert!(
            text.starts_with("credential_owner_mismatch:"),
            "rejection uses stable prefix: {text}"
        );
        assert!(text.contains(&owner.to_string()), "rejection names the owner: {text}");
        assert!(text.contains(&credential_id.to_string()), "rejection names the credential: {text}");
        assert!(!text.contains("192.0.2.1"), "rejection must not echo target: {text}");

        let shared_id = Uuid::new_v4();
        store
            .add(Credential {
                id: shared_id,
                name: "shared".into(),
                kind: CredentialKind::Password {
                    secret: b"shared-secret".to_vec().into(),
                },
                totp: None,
            })
            .expect("add shared");
        ensure_session_credential_binding(&store, &bookmark_for(other, shared_id), shared_id)
            .expect("shared credentials stay usable by any bookmark");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// SEC-1 §9.4: 全部 15 个稳定错误前缀、Display 与 IPC 字符串一致、不含目标/秘密。
    #[test]
    fn credential_use_denial_prefixes_are_stable_and_sanitized() {
        use super::{BindingMissingReason, CredentialUseDenial};
        let cred_id = Uuid::new_v4();
        let owner_id = Uuid::new_v4();
        let cases = [
            (
                CredentialUseDenial::OwnerMismatch {
                    credential_id: cred_id,
                    owner: owner_id,
                },
                "credential_owner_mismatch:",
            ),
            (
                CredentialUseDenial::BindingMissing {
                    credential_id: cred_id,
                    reason: BindingMissingReason::RecordMissing,
                },
                "credential_binding_missing:",
            ),
            (
                CredentialUseDenial::BindingMissing {
                    credential_id: cred_id,
                    reason: BindingMissingReason::OwnerBookmarkNotFound,
                },
                "credential_binding_missing:",
            ),
            (
                CredentialUseDenial::BindingUnconfirmed {
                    credential_id: cred_id,
                },
                "credential_binding_unconfirmed:",
            ),
            (
                CredentialUseDenial::TargetMismatch {
                    credential_id: cred_id,
                },
                "credential_target_mismatch:",
            ),
            (
                CredentialUseDenial::NotReferenced {
                    credential_id: cred_id,
                    bookmark_id: owner_id,
                },
                "credential_not_referenced:",
            ),
            (
                CredentialUseDenial::TargetChangeRequiresConfirmation {
                    credential_id: cred_id,
                    bookmark_id: owner_id,
                },
                "target_change_requires_confirmation:",
            ),
            (
                CredentialUseDenial::TargetConfirmationCancelled,
                "target_confirmation_cancelled:",
            ),
            (
                CredentialUseDenial::TargetConfirmationInProgress,
                "target_confirmation_in_progress:",
            ),
            (
                CredentialUseDenial::TargetConfirmationUnavailable,
                "target_confirmation_unavailable:",
            ),
            (
                CredentialUseDenial::TargetConfirmationRequiresForeground,
                "target_confirmation_requires_foreground:",
            ),
            (
                CredentialUseDenial::TargetConfirmationStale,
                "target_confirmation_stale:",
            ),
            (
                CredentialUseDenial::TargetConfirmationTargetNotDisplayable,
                "target_confirmation_target_not_displayable:",
            ),
            (
                CredentialUseDenial::TargetBindingSaveFailed,
                "target_binding_save_failed:",
            ),
            (
                CredentialUseDenial::TargetBindingNotApplied,
                "target_binding_not_applied:",
            ),
            (
                CredentialUseDenial::TargetBindingRecoveryIncomplete,
                "target_binding_recovery_incomplete:",
            ),
        ];

        for (denial, expected_prefix) in cases {
            assert_eq!(denial.prefix(), expected_prefix);
            let err = AppError::CredentialUse(denial);
            let displayed = err.to_string();
            assert!(
                displayed.starts_with(expected_prefix),
                "expected prefix {expected_prefix}, got {displayed}"
            );
            let wire = serde_json::to_value(&err).expect("serialize AppError");
            assert_eq!(
                wire,
                serde_json::Value::String(displayed.clone()),
                "IPC string must match Display verbatim"
            );
            assert!(!displayed.contains("192.0.2"));
            assert!(!displayed.contains("secret"));
            assert!(!displayed.contains("root"));
        }
    }

    /// R7/R8/R9 (+ F1-R3/missing/cross-owner): `ensure_session_credential_binding`
    /// 与 `SessionService::open` 在读取秘密/转换材料前强制校验完整绑定。
    #[tokio::test]
    async fn r7_r8_r9_session_binding_checks() {
        use super::{SessionKind, SessionService, ensure_session_credential_binding};
        use std::sync::Arc;
        use tk_core::credentials::CredentialTarget;
        use tk_core::model::Bookmark;
        use tk_core::store::BookmarkStore;

        let (store, dir) = temp_vault("r7-r8-r9");
        let store = Arc::new(store);
        let bookmarks =
            Arc::new(BookmarkStore::load(&dir.join("bookmarks.json")).expect("bookmark store"));
        let service = SessionService::new(
            Arc::clone(&bookmarks),
            Arc::clone(&store),
            dir.join("known_hosts"),
        );

        let make_bm = |id: Uuid, cred: Option<Uuid>, host: &str, port: u16, user: &str| Bookmark {
            id,
            name: "host".into(),
            group_id: None,
            host: host.into(),
            port,
            username: user.into(),
            credential_id: cred,
            color: None,
            favorite: false,
            last_connected_at: None,
            tunnels: Vec::new(),
        };
        let bad_key = |id: Uuid| Credential {
            id,
            name: "host-key".into(),
            kind: CredentialKind::Key {
                pem: b"-----BEGIN OPENSSH PRIVATE KEY-----\nbad\n-----END OPENSSH PRIVATE KEY-----\n"
                    .to_vec()
                    .into(),
                passphrase: Some(vec![0xff, 0xfe].into()),
            },
            totp: None,
        };

        // R7: 目标不匹配（非 UTF-8 密钥证明未调用 secret()/SshAuth::try_from）。
        let r7_cred = Uuid::new_v4();
        let r7_owner = Uuid::new_v4();
        store
            .add_host_owned(
                bad_key(r7_cred),
                r7_owner,
                CredentialTarget {
                    host: "10.0.0.8".into(),
                    port: 22,
                    username: "ops".into(),
                },
                Some(1),
            )
            .expect("add r7");
        let r7_moved = make_bm(r7_owner, Some(r7_cred), "10.0.0.9", 22, "ops");
        bookmarks.upsert(r7_moved.clone()).expect("upsert r7");
        let err = service
            .open(SessionKind::Ssh {
                bookmark_id: r7_owner,
            })
            .await
            .expect_err("R7 mismatch must fail");
        let msg = err.to_string();
        assert!(msg.starts_with("credential_target_mismatch:"), "got {msg}");
        assert!(!msg.contains("10.0.0.9") && !msg.contains("10.0.0.8"), "no target echo: {msg}");
        assert!(!msg.to_lowercase().contains("utf-8"), "must fail before secret conversion: {msg}");

        // F1-R3: 书签未引用该凭证 → credential_not_referenced:。
        let unref = make_bm(r7_owner, None, "10.0.0.8", 22, "ops");
        let err = ensure_session_credential_binding(&store, &unref, r7_cred)
            .expect_err("unreferenced must fail");
        assert!(
            err.to_string().starts_with("credential_not_referenced:"),
            "got {err}"
        );

        // R8: 遗留未确认 → credential_binding_unconfirmed:。
        let r8_cred = Uuid::new_v4();
        let r8_owner = Uuid::new_v4();
        store.add(bad_key(r8_cred)).expect("add r8");
        store.bind_owner_legacy(r8_cred, r8_owner).expect("legacy r8");
        bookmarks
            .upsert(make_bm(r8_owner, Some(r8_cred), "10.0.0.8", 22, "ops"))
            .expect("upsert r8");
        let err = service
            .open(SessionKind::Ssh {
                bookmark_id: r8_owner,
            })
            .await
            .expect_err("R8 legacy must fail");
        assert!(
            err.to_string().starts_with("credential_binding_unconfirmed:"),
            "got {err}"
        );

        // 绑定缺失（marker-only）→ credential_binding_missing:。
        let missing_cred = Uuid::new_v4();
        let missing_owner = Uuid::new_v4();
        store.add(bad_key(missing_cred)).expect("add missing");
        let (creds, bindings, mut owned) = store.document_snapshot();
        owned.insert(missing_cred);
        store
            .restore_document(creds, bindings, owned)
            .expect("insert marker-only");
        bookmarks
            .upsert(make_bm(
                missing_owner,
                Some(missing_cred),
                "10.0.0.8",
                22,
                "ops",
            ))
            .expect("upsert missing");
        let err = service
            .open(SessionKind::Ssh {
                bookmark_id: missing_owner,
            })
            .await
            .expect_err("missing binding must fail");
        assert!(
            err.to_string().starts_with("credential_binding_missing:"),
            "got {err}"
        );

        // R9: 匹配目标与已确认绑定 → 放行校验并进入拨号阶段（以非路由地址报错为证）。
        let r9_cred = Uuid::new_v4();
        let r9_owner = Uuid::new_v4();
        store
            .add_host_owned(
                Credential {
                    id: r9_cred,
                    name: "r9-key".into(),
                    kind: CredentialKind::Password {
                        secret: b"pw".to_vec().into(),
                    },
                    totp: None,
                },
                r9_owner,
                CredentialTarget {
                    host: "127.0.0.1".into(),
                    port: 1,
                    username: "ops".into(),
                },
                Some(2),
            )
            .expect("add r9");
        let r9_bm = make_bm(r9_owner, Some(r9_cred), "127.0.0.1", 1, "ops");
        bookmarks.upsert(r9_bm.clone()).expect("upsert r9");
        ensure_session_credential_binding(&store, &r9_bm, r9_cred)
            .expect("R9 matching confirmed binding allowed");
        let err = service
            .open(SessionKind::Ssh {
                bookmark_id: r9_owner,
            })
            .await
            .expect_err("dial to closed port fails after binding check");
        assert!(
            matches!(err, AppError::Ssh(_)),
            "R9 must pass binding checks and enter dial phase, got {err}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}

// —— S6 失败码映射测试（Task 7） ——

#[cfg(test)]
mod failure_code_tests {
    use super::{
        FailureCode, SessionFailure, local_session_failure, ssh_session_failure,
    };
    use tk_core::ssh::SshError;

    /// 线协议：全部失败码以 snake_case 序列化（UI `FailureCode` 联合类型对齐）。
    #[test]
    fn failure_codes_serialize_snake_case() {
        let cases = [
            (FailureCode::HostkeyFirstRejected, "hostkey_first_rejected"),
            (FailureCode::HostkeyChangedRejected, "hostkey_changed_rejected"),
            (FailureCode::HostkeyPromptTimeout, "hostkey_prompt_timeout"),
            (FailureCode::HostkeyWriteFailed, "hostkey_write_failed"),
            (FailureCode::HostkeyRecordConflict, "hostkey_record_conflict"),
            (FailureCode::KnownHostsCorrupt, "known_hosts_corrupt"),
            (FailureCode::CredentialMissing, "credential_missing"),
            (FailureCode::CredentialDeleted, "credential_deleted"),
            (FailureCode::CredentialInvalid, "credential_invalid"),
            (
                FailureCode::CredentialBindingUnconfirmed,
                "credential_binding_unconfirmed",
            ),
            (
                FailureCode::CredentialTargetMismatch,
                "credential_target_mismatch",
            ),
            (
                FailureCode::CredentialNotReferenced,
                "credential_not_referenced",
            ),
            (
                FailureCode::CredentialBindingMissing,
                "credential_binding_missing",
            ),
            (FailureCode::ConnectFailed, "connect_failed"),
            (FailureCode::AuthFailed, "auth_failed"),
            (FailureCode::TwoFactorRequired, "two_factor_required"),
            (FailureCode::TwoFactorCancelled, "two_factor_cancelled"),
            (FailureCode::TwoFactorTimeout, "two_factor_timeout"),
            (FailureCode::Timeout, "timeout"),
            (FailureCode::Unreachable, "unreachable"),
            (FailureCode::Refused, "refused"),
            (FailureCode::ProcessExited, "process_exited"),
            (FailureCode::RemoteChannelClosed, "remote_channel_closed"),
            (FailureCode::CredentialDecrypt, "credential_decrypt"),
            (FailureCode::Generic, "generic"),
        ];
        for (code, expected) in cases {
            assert_eq!(
                serde_json::to_value(code).expect("serialize failure code"),
                serde_json::Value::String(expected.to_string())
            );
        }
    }

    /// SshError → 稳定码：信任边界失败各自独立，连接/认证/网络细分。
    #[test]
    fn ssh_errors_map_to_stable_failure_codes() {
        let cases: Vec<(SshError, FailureCode)> = vec![
            (SshError::Auth, FailureCode::AuthFailed),
            (
                SshError::HostKeyChanged {
                    stored: "SHA256:old".into(),
                    presented: "SHA256:new".into(),
                },
                FailureCode::HostkeyChangedRejected,
            ),
            (SshError::HostKeyRejected, FailureCode::HostkeyFirstRejected),
            (SshError::HostKeyPromptTimeout, FailureCode::HostkeyPromptTimeout),
            (
                SshError::HostKeyWriteFailed("access denied".into()),
                FailureCode::HostkeyWriteFailed,
            ),
            (SshError::HostKeyRecordConflict, FailureCode::HostkeyRecordConflict),
            (SshError::Credential("bad pem".into()), FailureCode::CredentialInvalid),
            (
                SshError::Connect("os error 10061".into()),
                FailureCode::Refused,
            ),
            (
                SshError::Connect("network unreachable".into()),
                FailureCode::Unreachable,
            ),
            (
                SshError::Connect("connection timeout (30s)".into()),
                FailureCode::Timeout,
            ),
            (
                SshError::Connect("negotiation failed".into()),
                FailureCode::ConnectFailed,
            ),
            (
                SshError::Io(std::io::Error::other(
                    "malformed known_hosts line: broken",
                )),
                FailureCode::KnownHostsCorrupt,
            ),
        ];
        for (error, expected) in cases {
            let failure = SessionFailure::from_ssh_error(&error);
            assert_eq!(failure.code, expected, "error: {error}");
            assert_eq!(
                failure.detail,
                error.to_string(),
                "detail keeps the raw backend text"
            );
            assert!(!failure.summary.is_empty(), "summary fallback is present");
        }
    }

    /// 会话泵退出：本地与远端进程退出统一 process_exited；远端无退出码时为
    /// remote_channel_closed。detail 保留原始文案（UI title 展示）。
    #[test]
    fn pump_exit_paths_map_to_process_exit_or_channel_closed() {
        let local = local_session_failure("process exited with code 0");
        assert_eq!(local.code, FailureCode::ProcessExited);
        assert_eq!(local.detail, "process exited with code 0");

        let remote = ssh_session_failure(Some(3), "remote process exited with code 3");
        assert_eq!(remote.code, FailureCode::ProcessExited);
        assert_eq!(remote.detail, "remote process exited with code 3");

        let channel = ssh_session_failure(None, "remote channel closed");
        assert_eq!(channel.code, FailureCode::RemoteChannelClosed);
        assert_eq!(channel.detail, "remote channel closed");
    }

    /// M3 B3：2FA 交互等待超时返回 Timeout 且正确暂停/恢复连接活动预算；
    /// `TwoFactorEventPayload` 序列化键名为 camelCase 且不含秘密。
    #[tokio::test]
    async fn two_factor_prompt_timeout_and_event_payload_contract() {
        use super::{
            ConnectDeadline, TwoFactorEventPayload, TwoFactorReporter, run_two_factor_prompt,
        };
        use std::sync::Arc;
        use std::time::Duration;
        use tk_core::ssh::{KbdPromptKind, TwoFactorDecision, TwoFactorPromptInfo, TwoFactorPromptItem};

        let info = TwoFactorPromptInfo {
            challenge_id: 7,
            name: "2FA".into(),
            instructions: "Enter OTP".into(),
            prompts: vec![TwoFactorPromptItem {
                prompt: "Verification code:".into(),
                echo: false,
                kind: KbdPromptKind::Otp,
            }],
            has_saved_totp: true,
            allow_saved_totp_slots: vec![0],
            auto_attempted_failed: true,
        };
        let payload =
            TwoFactorEventPayload::from_info("tok-1".into(), "10.0.0.8".into(), 22, 120, &info);
        let json = serde_json::to_value(&payload).expect("serialize payload");
        assert_eq!(json["token"], "tok-1");
        assert_eq!(json["challengeId"], 7);
        assert_eq!(json["host"], "10.0.0.8");
        assert_eq!(json["port"], 22);
        assert_eq!(json["hasSavedTotp"], true);
        assert_eq!(json["allowSavedTotpSlots"], serde_json::json!([0]));
        assert_eq!(json["autoAttemptFailed"], true);
        assert_eq!(json["timeoutSecs"], 120);
        assert_eq!(json["prompts"][0]["index"], 0);
        assert_eq!(json["prompts"][0]["kind"], "otp");
        assert!(json.get("secret").is_none());

        let deadline = Arc::new(ConnectDeadline::new(Duration::from_millis(60)));
        let hanging: TwoFactorReporter = Arc::new(|_info, _host, _port, _timeout| {
            Box::pin(async {
                tokio::time::sleep(Duration::from_secs(5)).await;
                TwoFactorDecision::Cancel
            })
        });
        let decision = run_two_factor_prompt(
            &hanging,
            info,
            "10.0.0.8".into(),
            22,
            Duration::from_millis(25),
            &deadline,
        )
        .await;
        assert!(matches!(decision, TwoFactorDecision::Timeout));
        // 预算在超时守卫 drop 后恢复，仍未耗尽（至少 25ms 余量）。
        deadline
            .run(async { tokio::time::sleep(Duration::from_millis(5)).await })
            .await
            .expect("deadline must stay paused during prompt");
    }
}
