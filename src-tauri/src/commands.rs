//! Tauri 命令层：[`SessionService`] 的薄封装 + 凭证库口令交互（Task 11）。
//! 业务逻辑一律在 session.rs / tk_core，本层不新增领域语义。
//!
//! 事件面（前端唯一入口，Task 9 消费）：
//! - `session://output/{id}`，payload `Vec<u8>`（固定 256 KiB 分块）；
//! - `session://closed/{id}`，payload 结构化 `{code,summary,detail}`（S6）。
//!
//! 启动握手：ConPTY 在 `session_open` 返回后数毫秒即发 DSR 探测，早于前端
//! 监听注册——前端须在注册完事件监听后调用 [`session_attach`] 放行输出闸门，
//! 此前的输出按序冲刷（详见 session.rs `forward_until_attach`）。
//!
//! 凭证库口令（Task 11，替换 M0 空口令占位；F2 机器绑定加密）：
//! - 启动只探测 `vault.json` 是否存在（missing / locked），**不再**以空口令
//!   打开或创建；口令交互经 vault_status / vault_unlock / vault_create 三命令：
//!   missing → 前端"创建口令"覆盖层（两次输入确认）；locked → "解锁"覆盖层。
//!   主口令只存在于前端表单状态与本命令参数（一次性上行），解锁后仅存于内存，
//!   不落盘。
//! - F2 免主口令（机器绑定加密）：库有两种磁盘形态——age 口令库与 DPAPI
//!   机器信封（嗅探首字节 `{` 区分，见 core credentials）。vault_status 返回
//!   key_source（none/passphrase/machine）；机器库经 vault_unlock_machine
//!   免口令解锁（无爆破面，不适用口令限速）；vault_set_master/vault_remove_master
//!   在两形态间显式转换（覆盖前先解密验证，失败保留旧格式）。
//! - G1 结构化错误：vault_unlock/create/migrate_legacy/change_master 返回
//!   `VaultError { code, message }`（code 为 snake_case 稳定集合），前端按 code
//!   映射本地化文案；vault_status 保持原样。
//! - 后端强制新主口令策略（12–1024 字符，`chars().count()`）：仅用于创建、
//!   迁移、重建与修改主口令，不对既有库解锁施加。
//! - 解锁/创建成功即装配会话服务（服务构造需要凭证库，故延迟到此刻；
//!   `session_open` 在库未就绪时以错误拒绝）。解锁只做一次 scrypt 推导，
//!   凭证索引直接取 store 内存集合，不重读盘。
//! - G1 显式迁移：M0 的 init 曾以空口令创建/打开 vault.json。解锁时若用户
//!   口令解包失败而空口令可解、且载荷确为本库 JSON 文档，只返回
//!   `legacy_migration_required`（**不写盘**）；用户确认后由
//!   `vault_migrate_legacy` 校验策略、按新主口令重加密原子落盘，并用已解密
//!   文档直接构造 store（不写后重开）。
//! - G1 解锁不再自动删除任何凭证：孤儿 host-owned 绑定只在显式清理入口
//!   （[`AppState::cleanup_orphan_host_bindings`]）中处理。

use std::collections::{BTreeSet, HashMap, HashSet};
use std::fmt;
use std::future::Future;
use std::io::{Read as _, Write as _};
use std::path::{Component, Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use age::secrecy::SecretString;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
#[cfg(desktop)]
use tauri::{WebviewUrl, WebviewWindowBuilder};
use tk_core::credentials::{
    ensure_upgrade_backup_with, CredError, Credential, CredentialKind, CredentialStore,
    CredentialTarget, HostBinding, HostBindingState, TotpUpdate, VaultDocument,
    PAYLOAD_PARSE_FAILED, VAULT_SCHEMA_VERSION,
};
use tk_core::ssh::{
    BandwidthLimiter, HostKeyConfirm, KbdPromptKind, KnownHostEntry, KnownHosts, RemoteEntry,
    SftpSession, SshAuth, SshConfig, SshError, SshSession, TransferFingerprint, TwoFactorDecision,
    TwoFactorPromptInfo, MAX_KBD_RESPONSE_BYTES,
};
use tk_core::totp::{generate_totp_at, parse_otpauth_uri, TotpAlgorithm};
use tk_core::highlight::{
    HIGHLIGHT_FILE_NAME, HighlightError as CoreHighlightError, HighlightLoadState, HighlightRule,
    backup_and_reset_highlight_rules, load_highlight_rules, save_highlight_rules_atomic,
};
use tk_core::session_log::SessionLogFormat;
use tk_core::model::{validate_tunnel_rules, Bookmark, Group};
use tk_core::store::{BookmarkStore, GroupStore, QuickCommandStore, StoreError};
use tokio::sync::mpsc;
use zeroize::Zeroizing;

use crate::local_fs::{
    LocalDirListingDto, LocalProbeDto, LocalRootDto, WriteProbeError, WriteProbeFailure,
};
use crate::monitor::{MonitorSampleDto, MonitorService};
use crate::session_log::{
    SESSION_LOG_STATUS_EVENT, SessionLogError, SessionLogErrorCode, SessionLogListDto,
    SessionLogService, SessionLogStatusDto, SessionLogStatusEmitter,
};
use crate::app_lock::{
    APP_LOCK_CHANGED_EVENT, APP_LOCK_STATIC_POPOUT_TITLE, AppLockController, AppLockError,
    AppLockErrorCode, AppLockStatusDto, EmitGate, LockOutputBuffer, VaultRecoverySnapshot,
    backup_and_remove_app_lock_if_exists, check_passphrase_input_len, create_enabled_file_blocking,
    is_confirm_text_valid, is_valid_idle_timeout, save_app_lock_ensuring_parent,
    settings_change_requires_passphrase, verify_passphrase_blocking,
};
use crate::native_confirm::{
    ConfirmationService, TargetBindingAuditAction, TargetBindingAuditResult,
    TargetConfirmationAction, TargetConfirmationOutcome, TargetConfirmationRequest,
    log_target_binding_audit,
};
use crate::session::{
    AppError, BindingMissingReason, ConnectProgressMark, CredentialUseDenial, HostKeyInfo,
    HostKeyPromptKind, HostKeyReporter, SessionEvent, SessionId, SessionKind, SessionService,
    TwoFactorEventPayload, TwoFactorReporter,
};
use crate::transfers::{
    done_event_name, progress_event_name, Direction, EventEmitter, FinalizeFn, FingerprintProbe,
    PartLenProbe, RemovePartFn, TransferEvent, TransferHooks, TransferItem, TransferRunner,
    TransferService, TransferState,
};
use crate::tunnels::{
    TunnelEventEmitter, TunnelManager, TunnelStatusSnapshot, TUNNEL_STATUS_EVENT,
};

/// 下载源指纹缓存（Task 3 交接点 3）：服务侧探测为同步注入，下载源在远端，
/// 命令层必须在 add/resume/retry 前异步 stat 源并刷新本缓存。`None` 表示
/// 源已确认不存在（resume 时据此拒绝续传并置 Failed）。
pub type DownloadFingerprints = Arc<Mutex<HashMap<(u64, String), Option<TransferFingerprint>>>>;

/// 收尾（rename part→目标）自带超时：finalizing 期间 pause/cancel/会话关闭
/// 均被服务拒绝，rename 悬挂必须有上限；超时置 Failed 并保留 `.part`。
pub const FINALIZE_TIMEOUT: Duration = Duration::from_secs(30);

/// 冲突重命名的候选探测上限（`name (n)` 连续占用时避免无限探测）。
const MAX_RENAME_ATTEMPTS: u32 = 1000;

/// 删除凭证（含引用清理）的结果状态（S2 恢复路径）：
/// - `Deleted`：引用已解除（如有）且凭证已删除；
/// - `ReferencesClearedDeleteFailed`：书签引用已解除并落盘，但删凭证/落盘失败
///   （凭证回滚保留，可重试删除）；
/// - `ReferencesNotCleared`：书签引用解除失败（原子写回滚，引用未变），凭证
///   未删除。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CredentialDeleteStatus {
    Deleted,
    ReferencesClearedDeleteFailed,
    ReferencesNotCleared,
}

/// `credentials_delete_with_cleanup` 应答：两阶段结果 + 引用解除计数 +
/// 失败原因原文（前端按 status 显示本地化恢复状态）。
#[derive(Debug, Serialize)]
pub struct CredentialDeleteResult {
    /// 凭证是否实际从库中删除（不存在时为 false）。
    pub removed: bool,
    /// 本次解除的书签引用数（`ReferencesNotCleared` 时为 0）。
    pub cleared_bookmarks: usize,
    pub status: CredentialDeleteStatus,
    /// 失败原因原文（成功为 None）。
    pub error: Option<String>,
}

/// 凭证库命令的结构化错误码（前端按 code 映射本地化文案）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum VaultErrorCode {
    /// 当前口令错误（或磁盘口令验证失败）。
    BadPassphrase,
    /// 新口令不满足策略（长度/与旧口令相同）。
    WeakPassphrase,
    /// 库文件损坏、格式无效或版本不受支持。
    Corrupt,
    /// 文件读写失败。
    Io,
    /// 重建清引用失败且旧库恢复也失败：磁盘可能已是新空库，需外部恢复。
    RecoveryIncomplete,
    /// 库已存在（创建被拒绝）。
    AlreadyExists,
    /// 旧空口令库需显式迁移，解锁未写盘。
    LegacyMigrationRequired,
    /// 机器绑定密钥不可用（DPAPI 解密失败：复制自他机/账户、配置损坏；或平台
    /// 不支持 DPAPI）。文件未被改动，重试安全。
    MachineKeyUnavailable,
    /// 槽位状态不允许该操作（未解锁/未创建）。
    InvalidState,
    /// 口令尝试限速锁定中（修改/移除主口令连续失败后 60 秒窗口）；输入保留
    /// 可重试，锁定到期后恢复。
    Throttled,
    /// 应用处于锁定状态（M3 B4 Fail-Closed IPC 门禁），线格式固定 `"app_locked"`。
    AppLocked,
    /// 未分类的内部错误（兜底，前端按通用失败显示）。
    Internal,
}

/// 凭证库命令错误：始终 `{ code, message }` 两字段（camelCase 字段名）。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultError {
    pub code: VaultErrorCode,
    pub message: String,
}

impl VaultErrorCode {
    /// 日志/前端契约使用的稳定字符串（与 serde snake_case 一致）。
    pub fn as_str(self) -> &'static str {
        match self {
            Self::BadPassphrase => "bad_passphrase",
            Self::WeakPassphrase => "weak_passphrase",
            Self::Corrupt => "corrupt",
            Self::Io => "io",
            Self::RecoveryIncomplete => "recovery_incomplete",
            Self::AlreadyExists => "already_exists",
            Self::LegacyMigrationRequired => "legacy_migration_required",
            Self::MachineKeyUnavailable => "machine_key_unavailable",
            Self::InvalidState => "invalid_state",
            Self::Throttled => "throttled",
            Self::AppLocked => "app_locked",
            Self::Internal => "internal",
        }
    }
}

impl VaultError {
    pub fn new(code: VaultErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    /// 口令策略拒绝（创建/迁移/修改主口令共用文案）。
    fn weak_passphrase() -> Self {
        Self::new(
            VaultErrorCode::WeakPassphrase,
            "weak passphrase: must be between 12 and 1024 characters",
        )
    }

    /// 锁定态门禁拒绝。
    fn app_locked() -> Self {
        Self::new(VaultErrorCode::AppLocked, "app_locked")
    }

    /// 槽位状态不允许（未解锁/未创建）。
    fn invalid_state(message: impl Into<String>) -> Self {
        Self::new(VaultErrorCode::InvalidState, message)
    }
}

impl fmt::Display for VaultError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl From<CredError> for VaultError {
    fn from(e: CredError) -> Self {
        let code = match &e {
            CredError::BadPassword => VaultErrorCode::BadPassphrase,
            CredError::MachineKeyUnavailable(_) => VaultErrorCode::MachineKeyUnavailable,
            CredError::Corrupt(_) => VaultErrorCode::Corrupt,
            CredError::Io(io) if io.kind() == std::io::ErrorKind::AlreadyExists => {
                VaultErrorCode::AlreadyExists
            }
            CredError::Io(_) => VaultErrorCode::Io,
        };
        Self::new(code, e.to_string())
    }
}

/// 修改主口令失败限速阈值：连续 5 次当前口令错误后锁定。
const MASTER_ROTATION_MAX_FAILURES: u32 = 5;
/// 锁定窗口：60 秒内拒绝再次尝试。
const MASTER_ROTATION_LOCKOUT: Duration = Duration::from_secs(60);

/// 修改主口令的失败限速状态（连续失败计数 + 锁定截止时间）。
#[derive(Default)]
struct MasterRotationThrottle {
    consecutive_failures: u32,
    locked_until: Option<Instant>,
}

impl MasterRotationThrottle {
    /// 是否允许尝试：锁定未到期 → 拒绝（专用 `throttled` 码，T3-M2）；到期 → 清零重计。
    fn check(&mut self, now: Instant) -> Result<(), VaultError> {
        if let Some(until) = self.locked_until {
            if now < until {
                return Err(VaultError::new(
                    VaultErrorCode::Throttled,
                    "too many failed passphrase attempts; try again later",
                ));
            }
            self.locked_until = None;
            self.consecutive_failures = 0;
        }
        Ok(())
    }

    /// 记录一次当前口令错误；达到阈值时进入锁定窗口并返回累计次数。
    fn record_failure(&mut self, now: Instant) -> u32 {
        self.consecutive_failures = self.consecutive_failures.saturating_add(1);
        if self.consecutive_failures >= MASTER_ROTATION_MAX_FAILURES {
            self.locked_until = Some(now + MASTER_ROTATION_LOCKOUT);
        }
        self.consecutive_failures
    }

    /// 成功或重新解锁后清零。
    fn reset(&mut self) {
        self.consecutive_failures = 0;
        self.locked_until = None;
    }
}

/// 凭证库槽位：启动时探测落盘状态，解锁/创建后持有内存 store 与凭证索引。
pub enum VaultSlot {
    /// `vault.json` 不存在：等待 vault_create（首次启动引导）。
    Missing,
    /// `vault.json` 存在：等待 vault_unlock。
    Locked,
    /// 已解锁：store（口令在内存）与凭证索引（credentials_list 数据源）。
    Unlocked {
        store: Arc<CredentialStore>,
        index: Vec<Credential>,
    },
}

/// 首连/指纹变更确认的待答复项（S3/S4）：token → 答复通道 + 审计元数据。
/// `session_hostkey_respond` 取出发送答复并写用户决定日志；reporter 的
/// Drop 守卫保证答复/事件失败/连接失败/确认期限各路径都不遗留悬挂 sender。
struct PendingHostKey {
    sender: tokio::sync::oneshot::Sender<bool>,
    host: String,
    port: u16,
    kind: HostKeyPromptKind,
    stored_fingerprint: Option<String>,
    presented_fingerprint: String,
}

/// 待答复项的 Drop 守卫（S4）：reporter future 在任何路径结束（答复送达、
/// 事件发送失败、连接失败/取消、确认期限到达后被上层丢弃）时移除本 token
/// 的 pending 条目，保证没有悬挂的无接收方 sender，迟到答复只得到
/// “not pending”。
struct PendingHostKeyGuard {
    pending: Arc<Mutex<HashMap<String, PendingHostKey>>>,
    token: String,
}

impl Drop for PendingHostKeyGuard {
    fn drop(&mut self) {
        // Drop 内不得 panic（可能处于 unwind/取消路径）：锁中毒时放弃移除，
        // 由 session_open 的幂等清理兜底。
        if let Ok(mut pending) = self.pending.lock() {
            pending.remove(&self.token);
        }
    }
}

/// 指纹事件发送器（事件名已由调用方绑定；错误以字符串回传供 reporter 记录）。
type HostKeyEmitter = Arc<dyn Fn(&HostKeyInfo) -> Result<(), String> + Send + Sync>;

/// 构造指纹确认 reporter（S4，命令层）：`needs_confirm=false` 仅发展示事件
/// 并放行；确认请求先登记 pending 再发事件（前端收到即可答复，无“答复早于
/// 登记”窗口），随后等待答复。事件发送失败 → 撤销登记并按拒绝处理
/// （fail closed）。
fn build_hostkey_reporter(
    emit: HostKeyEmitter,
    token: String,
    pending: Arc<Mutex<HashMap<String, PendingHostKey>>>,
    locked_flag: Arc<AtomicBool>,
) -> HostKeyReporter {
    build_hostkey_reporter_inner(
        emit,
        token,
        pending,
        locked_flag,
        #[cfg(test)]
        None,
    )
}

fn build_hostkey_reporter_inner(
    emit: HostKeyEmitter,
    token: String,
    pending: Arc<Mutex<HashMap<String, PendingHostKey>>>,
    locked_flag: Arc<AtomicBool>,
    #[cfg(test)] after_insert_hook: Option<Arc<dyn Fn() + Send + Sync>>,
) -> HostKeyReporter {
    Arc::new(move |info: HostKeyInfo| -> std::pin::Pin<
        Box<dyn std::future::Future<Output = bool> + Send>,
    > {
        let emit = Arc::clone(&emit);
        let token = token.clone();
        let pending = Arc::clone(&pending);
        let locked_flag = Arc::clone(&locked_flag);
        #[cfg(test)]
        let hook = after_insert_hook.clone();
        Box::pin(async move {
            if locked_flag.load(Ordering::Acquire) {
                return false;
            }
            if !info.needs_confirm {
                if !locked_flag.load(Ordering::Acquire)
                    && let Err(e) = emit(&info)
                {
                    log::warn!("emit hostkey info event failed: {e}");
                }
                return true;
            }
            let (tx, rx) = tokio::sync::oneshot::channel();
            pending.lock().expect("hostkey pending poisoned").insert(
                token.clone(),
                PendingHostKey {
                    sender: tx,
                    host: info.host.clone(),
                    port: info.port,
                    kind: info.kind,
                    stored_fingerprint: info.stored_fingerprint.clone(),
                    presented_fingerprint: info.fingerprint.clone(),
                },
            );
            let _guard = PendingHostKeyGuard {
                pending: Arc::clone(&pending),
                token: token.clone(),
            };
            #[cfg(test)]
            if let Some(ref f) = hook {
                f();
            }
            // I3：插入 pending 后、emit 前二次检查锁定状态，防并发锁定后泄漏弹窗。
            if locked_flag.load(Ordering::Acquire) {
                return false;
            }
            if let Err(e) = emit(&info) {
                log::warn!("emit hostkey event failed: {e}");
                return false;
            }
            // 接收端丢弃（连接已失败/取消/确认期限到达）视为拒绝；
            // 守卫在返回时清理 pending（答复路径已由 respond 取走）。
            rx.await.unwrap_or(false)
        })
    })
}

/// 取走待答复项（答复/清理的唯一入口）：不存在即返回 not pending。
fn take_hostkey_pending(
    pending: &Mutex<HashMap<String, PendingHostKey>>,
    token: &str,
) -> Result<PendingHostKey, AppError> {
    pending
        .lock()
        .expect("hostkey pending poisoned")
        .remove(token)
        .ok_or_else(|| AppError::Store("hostkey prompt not pending".into()))
}

/// 交互式 2FA 的待答复项（M3 B3 / C2）：仅存挑战元信息与 oneshot 发送端，
/// **绝不**存储 TOTP 秘密或验证码（`useSavedTotpIndex` 仅消费每会话预校验闭包）。
struct PendingTwoFactor {
    challenge_id: u64,
    info: TwoFactorPromptInfo,
    sender: tokio::sync::oneshot::Sender<TwoFactorDecision>,
}

/// 2FA 待答复项的 Drop 守卫：按 `(token, challenge_id)` 匹配清理，避免旧轮次
/// guard 丢弃时误删新轮次条目。
struct PendingTwoFactorGuard {
    pending: Arc<Mutex<HashMap<String, PendingTwoFactor>>>,
    token: String,
    challenge_id: u64,
}

impl Drop for PendingTwoFactorGuard {
    fn drop(&mut self) {
        if let Ok(mut pending) = self.pending.lock()
            && pending
                .get(&self.token)
                .is_some_and(|entry| entry.challenge_id == self.challenge_id)
        {
            pending.remove(&self.token);
        }
    }
}

/// 2FA 事件发送器（事件名已绑定 `session://2fa/{token}`）。
type TwoFactorEmitter = Arc<dyn Fn(&TwoFactorEventPayload) -> Result<(), String> + Send + Sync>;

/// 构造交互式 2FA reporter：先登记 `(token, challenge_id)` 再发事件，事件发送
/// 失败立即取消（fail closed）；守卫在返回/取消/超时路径清理残留。
fn build_two_factor_reporter(
    emit: TwoFactorEmitter,
    token: String,
    pending: Arc<Mutex<HashMap<String, PendingTwoFactor>>>,
    locked_flag: Arc<AtomicBool>,
) -> TwoFactorReporter {
    build_two_factor_reporter_inner(
        emit,
        token,
        pending,
        locked_flag,
        #[cfg(test)]
        None,
    )
}

fn build_two_factor_reporter_inner(
    emit: TwoFactorEmitter,
    token: String,
    pending: Arc<Mutex<HashMap<String, PendingTwoFactor>>>,
    locked_flag: Arc<AtomicBool>,
    #[cfg(test)] after_insert_hook: Option<Arc<dyn Fn() + Send + Sync>>,
) -> TwoFactorReporter {
    Arc::new(
        move |info: TwoFactorPromptInfo,
              host: String,
              port: u16,
              timeout_secs: u64|
              -> Pin<Box<dyn Future<Output = TwoFactorDecision> + Send>> {
            let emit = Arc::clone(&emit);
            let token = token.clone();
            let pending = Arc::clone(&pending);
            let locked_flag = Arc::clone(&locked_flag);
            #[cfg(test)]
            let hook = after_insert_hook.clone();
            Box::pin(async move {
                if locked_flag.load(Ordering::Acquire) {
                    return TwoFactorDecision::Cancel;
                }
                let challenge_id = info.challenge_id;
                let payload = TwoFactorEventPayload::from_info(
                    token.clone(),
                    host,
                    port,
                    timeout_secs,
                    &info,
                );
                let (tx, rx) = tokio::sync::oneshot::channel();
                pending.lock().expect("two-factor pending poisoned").insert(
                    token.clone(),
                    PendingTwoFactor {
                        challenge_id,
                        info,
                        sender: tx,
                    },
                );
                let _guard = PendingTwoFactorGuard {
                    pending: Arc::clone(&pending),
                    token,
                    challenge_id,
                };
                #[cfg(test)]
                if let Some(ref f) = hook {
                    f();
                }
                // I3：插入 pending 后、emit 前二次检查锁定状态，防并发锁定后泄漏 2FA 弹窗。
                if locked_flag.load(Ordering::Acquire) {
                    return TwoFactorDecision::Cancel;
                }
                if let Err(e) = emit(&payload) {
                    log::warn!("emit two-factor event failed: {e}");
                    return TwoFactorDecision::Cancel;
                }
                rx.await.unwrap_or(TwoFactorDecision::Cancel)
            })
        },
    )
}

/// 校验上行 2FA 响应载荷（在核销 pending 之前执行，确保非法输入不破坏当前挑战）。
fn validate_two_factor_respond_payload(
    info: &TwoFactorPromptInfo,
    responses: &[Zeroizing<String>],
    use_saved_totp_index: Option<usize>,
) -> Result<(), &'static str> {
    if responses.len() != info.prompts.len() {
        return Err("response count does not match prompt count");
    }
    if let Some(idx) = use_saved_totp_index {
        if idx >= info.prompts.len() {
            return Err("saved totp index out of range");
        }
        if !info.has_saved_totp {
            return Err("no saved totp configured");
        }
        if info.prompts[idx].kind != KbdPromptKind::Otp
            || !info.allow_saved_totp_slots.contains(&idx)
        {
            return Err("saved totp is not allowed for this prompt slot");
        }
    }
    for (i, resp) in responses.iter().enumerate() {
        if use_saved_totp_index == Some(i) {
            continue;
        }
        if resp.len() > MAX_KBD_RESPONSE_BYTES {
            return Err("response exceeds maximum length");
        }
        if resp
            .chars()
            .any(|c| c == '\r' || c == '\n' || c == '\0' || c.is_control())
        {
            return Err("response contains forbidden control character");
        }
    }
    Ok(())
}

/// 按 `(token, challenge_id)` 原子校验并核销待答复的 2FA 挑战（C2）。
///
/// - `challenge_id` 不匹配时**保留**当前 pending 条目并返回错误（防跨轮串答）；
/// - 响应载荷不合法时**保留**当前 pending 条目并返回错误（允许用户在弹窗内修正）；
/// - 合法答复或取消原子移除条目并送出 `TwoFactorDecision`（防重放）。
fn resolve_two_factor_pending(
    pending: &Mutex<HashMap<String, PendingTwoFactor>>,
    token: &str,
    challenge_id: u64,
    responses: Option<Vec<String>>,
    use_saved_totp_index: Option<usize>,
) -> Result<(), AppError> {
    let (action_label, decision, sender) = {
        let mut map = pending.lock().expect("two-factor pending poisoned");
        let Some(entry) = map.get(token) else {
            return Err(AppError::Store("two-factor prompt not pending".into()));
        };
        if entry.challenge_id != challenge_id {
            return Err(AppError::Store("two-factor challenge id mismatch".into()));
        }
        let (action_label, decision) = match responses {
            None => ("cancel", TwoFactorDecision::Cancel),
            Some(raw_list) => {
                let wrapped: Vec<Zeroizing<String>> =
                    raw_list.into_iter().map(Zeroizing::new).collect();
                validate_two_factor_respond_payload(&entry.info, &wrapped, use_saved_totp_index)
                    .map_err(|msg| AppError::Store(msg.into()))?;
                (
                    "respond",
                    TwoFactorDecision::Respond {
                        responses: wrapped,
                        use_saved_totp_index,
                    },
                )
            }
        };
        let removed = map
            .remove(token)
            .expect("verified two-factor pending entry must exist");
        (action_label, decision, removed.sender)
    };
    let delivered = sender.send(decision).is_ok();
    // 审计日志绝不包含响应原文、TOTP 码、issuer、account 或 secret。
    log::info!(
        "two_factor_decision challenge_id={challenge_id} decision={action_label} \
         used_saved_totp={} at_unix_ms={} delivered={delivered}",
        use_saved_totp_index.is_some(),
        now_unix_millis()
    );
    Ok(())
}

/// Tauri 管理的应用状态。
pub struct AppState {
    /// 应用数据目录（bookmarks.json / vault.json / known_hosts）。
    pub data_dir: PathBuf,
    /// 书签库（与分组库共享同一 StoreDoc）。
    pub bookmarks: Arc<BookmarkStore>,
    /// 分组库。
    pub groups: Arc<GroupStore>,
    /// 快捷命令库（独立文档 `quick_commands.json` 与独立写锁）。
    pub quick_commands: Arc<QuickCommandStore>,
    /// 凭证库槽位（Mutex 串行化 unlock/create 竞态；`Arc` 允许 `spawn_blocking` 全程持锁无窗口）。
    pub vault: Arc<Mutex<VaultSlot>>,
    /// 凭证库会话世代号（每次解锁/锁库单调递增，消除 `Arc::as_ptr` 堆地址复用 ABA）。
    pub vault_session_gen: Arc<AtomicU64>,
    /// 修改主口令的连续失败限速状态（成功/重新解锁后清零）。
    master_rotation: Mutex<MasterRotationThrottle>,
    /// 凭证引用完整性的域级读写锁（R1 C1）：凭证删除/清理取写锁贯穿
    /// “清引用→删凭证”，书签 upsert 取读锁并校验 `credential_id` 存在。
    /// 由此删除成功返回后不存在“并发 upsert 写回旧 id”的窗口；书签写入
    /// 也读取凭证索引时统一按 gate → vault → bookmarks 文档锁的顺序。
    pub(crate) credential_reference_gate: Arc<RwLock<()>>,
    /// 会话服务：凭证库就绪后装配；`session_open` 前置条件。
    /// `Arc` 使传输服务钩子能读取同一槽位（解锁后自动可见）。
    service: Arc<RwLock<Option<Arc<SessionService>>>>,
    /// 传输服务（Task 4）：Tauri setup 内 [`AppState::install_transfers`] 装配
    /// （需要 AppHandle 转发事件）；测试装配的 AppState 可为 None。
    transfers: RwLock<Option<Arc<TransferService>>>,
    /// 端口转发隧道管理器（M2b）：Tauri setup 内 [`AppState::install_tunnels`] 装配。
    tunnels: RwLock<Option<Arc<TunnelManager>>>,
    /// SSH exec 只读监控采样协调器（M3 B5，纯内存瞬态）。
    pub monitor: Arc<MonitorService>,
    /// 会话日志旁路写盘托管服务（M3 B6，默认关闭）。
    pub session_log: Arc<SessionLogService>,
    /// 高亮规则磁盘写串行锁（M3 B6：锁内重读判错 fail closed，防前端竞态覆写损坏文件）。
    pub highlight_write_lock: Arc<tokio::sync::Mutex<()>>,
    /// 会话恢复磁盘读写删串行锁（M3 B7：串行化保存/淘汰/重置/删除，防并发撞名与脏读）。
    pub session_restore_lock: Arc<tokio::sync::Mutex<()>>,
    /// Phase 1a 规范设置写串行锁（无环锁序：`settings_lock` -> `transfer_history_lock`）。
    pub settings_lock: Arc<tokio::sync::Mutex<()>>,
    /// Phase 1a 传输历史写串行锁（无环锁序：`settings_lock` -> `transfer_history_lock`）。
    pub transfer_history_lock: Arc<tokio::sync::Mutex<()>>,
    /// Phase 1a 命令历史写串行锁（独立无嵌套）。
    pub command_history_lock: Arc<tokio::sync::Mutex<()>>,
    /// Phase 1b 同步引擎业务串行锁（锁序最外层：`sync_lock -> settings_lock -> ...`）。
    pub sync_lock: Arc<tokio::sync::Mutex<()>>,
    /// Phase 1b 独立 Argon2id 单飞守卫（RAII Drop 复位，防并发双 512 MiB OOM）。
    pub sync_kdf_in_flight: Arc<AtomicBool>,
    /// Phase 2a 同步运行单飞守卫（RAII Drop 复位，与空间管理/副本写互斥）。
    pub sync_run_in_flight: Arc<AtomicBool>,
    /// Phase 2a 同步协作中止标志（`sync_set_paused(true)` 立即置位）。
    pub sync_run_abort: Arc<AtomicBool>,
    /// Phase 2a 同步运行时状态快照（独立叶子短锁，严禁与任何其他锁嵌套）。
    pub sync_runtime_state: Arc<Mutex<crate::sync_commands::SyncRuntimeState>>,
    /// Phase 2a 内存副本配置代数（独立于 `local_sync_index.json`，供 Phase C TOCTOU 复核）。
    pub replica_config_epoch: Arc<AtomicU64>,
    /// Phase 3 局域网同步运行时控制器（含非阻塞 `on_app_lock()` 断连与敏感状态擦除）。
    pub lan_sync: Arc<crate::lan_sync_commands::LanSyncRuntime>,
    /// Phase 3 内存局域网配置代数（镜像 `lan_peers.json` 顶层 `lan_config_epoch`，供 Phase C TOCTOU 复核）。
    pub lan_config_epoch: Arc<AtomicU64>,
    /// Phase 1b 挂起的快照导入预览（独立叶子同步短锁，含 `Instant` TTL 与 `vault_session_token`）。
    pub pending_snapshot_preview:
        Arc<Mutex<Option<crate::sync_commands::PendingSnapshotPreview>>>,
    /// Phase 1b 同步改密/轮换连续失败限速状态。
    pub(crate) sync_rotate_throttle: Mutex<crate::sync_commands::SyncRotateThrottle>,
    /// 下载源指纹缓存（同步探针读取；命令层异步刷新）。
    download_fingerprints: DownloadFingerprints,
    /// 首连/变更指纹确认的待答复表（Round 10/S3/S4）：token → 答复通道与审计
    /// 元数据。`session_hostkey_respond` 取出发送答复；reporter 的 Drop 守卫
    /// 在答复/失败/确认期限路径清理，不遗留悬挂 sender。
    hostkey_pending: Arc<Mutex<HashMap<String, PendingHostKey>>>,
    /// 交互式 2FA 的待答复表（M3 B3 / C2）：token → `(challenge_id, info, sender)`。
    /// `session_two_factor_respond` 按 `(token, challenge_id)` 原子核销。
    two_factor_pending: Arc<Mutex<HashMap<String, PendingTwoFactor>>>,
    /// 启动时因损坏被隔离的书签备份（G2-01）；未发生隔离时为 None。
    bookmarks_recovery: Option<BookmarksRecoveryNotice>,
    /// SEC-1 Task 3 原生目标确认服务（生产装配 Win32，测试默认 fail-closed 替身）。
    confirmation: RwLock<Arc<ConfirmationService>>,
    /// M3 B4 本地应用锁控制器（权威 `app_locked` 状态、共享单飞与退避、双时钟空闲）。
    pub app_lock: Arc<AppLockController>,
    /// M3 B4 单串行输出闸门（锁定时切换 `Buffering`，解锁 FIFO 冲刷后切回 `Live`）。
    pub emit_gate: Arc<tokio::sync::Mutex<EmitGate>>,
    /// M3 B4 状态迁移串行锁（C-2）：串行化锁/解锁、EmitGate 切换、副窗 OS 标题
    /// 遮蔽/恢复、托盘刷新、状态事件广播与变异命令最终落盘提交。
    /// 锁序：`verify_in_flight` -> `app_lock_transition` -> `emit_gate` -> `app_lock.runtime`。
    pub app_lock_transition: Arc<tokio::sync::Mutex<()>>,
}

/// `CredError` → 命令层存储错误（Display 原文透传，前端按文案分类，
/// 与 session 断线分类同一模式）。
pub(crate) fn cred_error(e: CredError) -> AppError {
    AppError::Store(e.to_string())
}

/// `StoreError` → 命令层存储错误（固定短语映射新增变体，零路径回显）。
pub(crate) fn store_error(e: tk_core::store::StoreError) -> AppError {
    match e {
        StoreError::UnsupportedVersion => AppError::Store(String::from("unsupported_version")),
        StoreError::ReadOnlyUnsupportedVersion => {
            AppError::Store(String::from("read_only_unsupported_version"))
        }
        StoreError::ReparsePoint => AppError::Store(String::from("reparse_point")),
        other => AppError::Store(other.to_string()),
    }
}

/// 凭证库未就绪（未解锁）错误。
pub(crate) fn vault_locked_error() -> AppError {
    AppError::Store("credential vault is locked".into())
}

impl AppState {
    /// 以应用数据目录装配状态：书签/分组库必载；凭证库只探测存在性
    /// （口令交互随前端覆盖层进行，不再以空口令占位）。
    ///
    /// G2-01：`bookmarks.json` 损坏时先原样重命名隔离为
    /// `bookmarks.json.bak-<unix_ms>`（不覆盖既有备份），再以空书签/分组
    /// 继续启动，保证用户仍能进入解锁与备份恢复入口；重命名失败则启动失败。
    pub fn init(data_dir: &Path) -> Result<Self, AppError> {
        std::fs::create_dir_all(data_dir)?;
        let bookmarks_path = data_dir.join("bookmarks.json");
        let (bookmarks, groups, bookmarks_recovery) =
            match tk_core::store::load_shared_stores(&bookmarks_path) {
                Ok((b, g)) => {
                    let status = b.store_status_snapshot();
                    if status.read_only {
                        log::warn!(
                            "bookmarks status=read_only unsupported_version={}",
                            status.unsupported_version.as_deref().unwrap_or("unknown")
                        );
                    }
                    (Arc::new(b), Arc::new(g), None)
                }
                Err(StoreError::Corrupt(_)) => {
                    let backup_file = isolate_corrupt_bookmarks(data_dir, &bookmarks_path)?;
                    // 日志只记备份文件名，不记完整路径/内容。
                    log::warn!("bookmarks_recovery status=isolated backup={backup_file}");
                    let (b, g) =
                        tk_core::store::load_shared_stores(&bookmarks_path).map_err(store_error)?;
                    let backup_path = data_dir.join(&backup_file).to_string_lossy().into_owned();
                    (
                        Arc::new(b),
                        Arc::new(g),
                        Some(BookmarksRecoveryNotice {
                            backup_file,
                            backup_path,
                        }),
                    )
                }
                Err(e) => return Err(store_error(e)),
            };
        // 快捷命令独立文件：损坏时由 store 原样隔离为 `.bak-<ms>` 并以空列表
        // 继续；隔离失败或未来版本以只读状态加载（写入返回结构化只读错误，
        // 不隔离不覆写）。启动不因损坏/隔离失败/未来版本阻塞。
        // 日志只记备份文件名/版本，不记路径或命令内容。
        let quick_commands_path = data_dir.join("quick_commands.json");
        let quick_commands = Arc::new(
            QuickCommandStore::load(&quick_commands_path)
                .map_err(|error| AppError::Store(error.to_string()))?,
        );
        let quick_commands_status = quick_commands.status();
        if let Some(notice) = &quick_commands_status.corruption_notice {
            if notice.quarantine_failed {
                log::warn!("quick_commands_recovery status=quarantine_failed");
            } else if let Some(backup_file) = &notice.backup_file {
                log::warn!(
                    "quick_commands_recovery status=isolated backup={backup_file}"
                );
            }
        }
        if quick_commands_status.read_only {
            log::warn!(
                "quick_commands status=read_only schema_version={} supported={}",
                quick_commands_status.schema_version,
                tk_core::store::QUICK_COMMANDS_SCHEMA_VERSION
            );
        }
        let vault = if data_dir.join("vault.json").exists() {
            VaultSlot::Locked
        } else {
            VaultSlot::Missing
        };
        let app_lock = Arc::new(AppLockController::load_from_disk(data_dir));
        let session_log = Arc::new(SessionLogService::new(data_dir, app_lock.locked_flag()));
        let initial_gate = if app_lock.is_locked() {
            EmitGate::Buffering(LockOutputBuffer::default())
        } else {
            EmitGate::Live
        };
        Ok(Self {
            data_dir: data_dir.to_path_buf(),
            bookmarks,
            groups,
            quick_commands,
            vault: Arc::new(Mutex::new(vault)),
            vault_session_gen: Arc::new(AtomicU64::new(0)),
            master_rotation: Mutex::new(MasterRotationThrottle::default()),
            credential_reference_gate: Arc::new(RwLock::new(())),
            service: Arc::new(RwLock::new(None)),
            transfers: RwLock::new(None),
            tunnels: RwLock::new(None),
            monitor: Arc::new(MonitorService::new()),
            session_log,
            highlight_write_lock: Arc::new(tokio::sync::Mutex::new(())),
            session_restore_lock: Arc::new(tokio::sync::Mutex::new(())),
            settings_lock: Arc::new(tokio::sync::Mutex::new(())),
            transfer_history_lock: Arc::new(tokio::sync::Mutex::new(())),
            command_history_lock: Arc::new(tokio::sync::Mutex::new(())),
            sync_lock: Arc::new(tokio::sync::Mutex::new(())),
            sync_kdf_in_flight: Arc::new(AtomicBool::new(false)),
            sync_run_in_flight: Arc::new(AtomicBool::new(false)),
            sync_run_abort: Arc::new(AtomicBool::new(false)),
            sync_runtime_state: Arc::new(Mutex::new(
                crate::sync_commands::SyncRuntimeState::default(),
            )),
            replica_config_epoch: Arc::new(AtomicU64::new(0)),
            lan_sync: Arc::new(crate::lan_sync_commands::LanSyncRuntime::new()),
            lan_config_epoch: Arc::new(AtomicU64::new(0)),
            pending_snapshot_preview: Arc::new(Mutex::new(None)),
            sync_rotate_throttle: Mutex::new(crate::sync_commands::SyncRotateThrottle::default()),
            download_fingerprints: Arc::new(Mutex::new(HashMap::new())),
            hostkey_pending: Arc::new(Mutex::new(HashMap::new())),
            two_factor_pending: Arc::new(Mutex::new(HashMap::new())),
            bookmarks_recovery,
            confirmation: RwLock::new(Arc::new(ConfirmationService::unavailable())),
            app_lock,
            emit_gate: Arc::new(tokio::sync::Mutex::new(initial_gate)),
            app_lock_transition: Arc::new(tokio::sync::Mutex::new(())),
        })
    }

    /// 测试专用：以指定原生确认服务初始化状态（默认 fail-closed `Unavailable`）。
    #[cfg(test)]
    pub fn init_with_confirmation(
        data_dir: &Path,
        confirmation: Arc<ConfirmationService>,
    ) -> Result<Self, AppError> {
        let state = Self::init(data_dir)?;
        state.set_confirmation_for_test(confirmation);
        Ok(state)
    }

    /// 锁定态门禁检查：锁定返回 `Err(AppError::Locked)`（线格式 `"app_locked"`）。
    pub fn ensure_unlocked(&self) -> Result<(), AppError> {
        self.app_lock.ensure_unlocked()
    }

    /// 无锁快速查询当前是否处于应用锁定态。
    pub fn is_app_locked(&self) -> bool {
        self.app_lock.is_locked()
    }

    /// 采集凭证库与忘记口令恢复模式快照（不持有 `app_lock` 内部锁）。
    pub fn vault_recovery_snapshot(&self) -> VaultRecoverySnapshot {
        let slot = self.vault.lock().expect("vault slot poisoned");
        let (vault_state, has_vault_master, vault_corrupt, recovery_mode) = match &*slot {
            VaultSlot::Missing => ("missing", false, false, "destructive"),
            VaultSlot::Unlocked { store, .. } => {
                if store.is_machine_bound() {
                    ("unlocked", false, false, "destructive")
                } else {
                    ("unlocked", true, false, "master_password")
                }
            }
            VaultSlot::Locked => {
                let vault_path = self.data_dir.join("vault.json");
                match sniff_vault_envelope(&vault_path) {
                    Ok(true) => ("locked", false, false, "destructive"),
                    Ok(false) => ("locked", true, false, "master_password"),
                    Err(_) => ("locked", false, true, "destructive"),
                }
            }
        };
        VaultRecoverySnapshot {
            vault_state,
            has_vault_master,
            vault_corrupt,
            recovery_mode,
        }
    }

    /// 采集 `AppLockStatusDto`（零秘密、零主机名、零用户名、零路径）。
    pub fn app_lock_status_dto(&self) -> AppLockStatusDto {
        let vault = self.vault_recovery_snapshot();
        self.app_lock.status_snapshot(vault, Instant::now())
    }

    /// 启动双时钟空闲自动锁屏巡检任务（5s 周期，`max(mono, wall)`；
    /// `MessageBoxW` 在途或 `UpdateDialog` 安装期暂缓自动锁）。
    pub fn install_app_lock(&self, app: AppHandle) {
        tauri::async_runtime::spawn(async move {
            let mut ticker = tokio::time::interval(crate::app_lock::APP_LOCK_IDLE_POLL_INTERVAL);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            // 跳过立即触发的首拍，避免刚启动就无意义巡检。
            ticker.tick().await;
            loop {
                ticker.tick().await;
                let Some(state) = app.try_state::<AppState>() else {
                    continue;
                };
                let confirm_in_flight = state.confirmation().is_in_flight();
                if state.app_lock.should_auto_lock(
                    Instant::now(),
                    now_unix_millis(),
                    confirm_in_flight,
                ) {
                    let _ = perform_app_lock(&app, state.inner()).await;
                }
            }
        });
    }

    /// 推进并返回新的凭证库会话世代号（每次解锁/锁库调用）。
    pub(crate) fn bump_vault_session_gen(&self) -> u64 {
        self.vault_session_gen.fetch_add(1, Ordering::AcqRel) + 1
    }

    /// 清零挂起的 `.tksnap` 快照预览秘密（锁屏 / 锁库 / 取消提示 / Phase D 统一调用）。
    pub(crate) fn clear_pending_snapshot_preview(&self) {
        let mut slot = self
            .pending_snapshot_preview
            .lock()
            .expect("pending snapshot preview poisoned");
        *slot = None;
    }

    /// 在已持有 `vault` 槽位锁的情况下锁回 `VaultSlot::Locked`、推进世代号、
    /// 清空 `service` 并清零 `pending_snapshot_preview`（锁序：`vault -> service`
    /// 与独立叶子锁 `pending_snapshot_preview`，严禁反向嵌套）。
    fn lock_vault_slot_locked(&self, slot: &mut VaultSlot) {
        *slot = VaultSlot::Locked;
        self.bump_vault_session_gen();
        *self.service.write().expect("service lock poisoned") = None;
        self.clear_pending_snapshot_preview();
    }

    /// 在已持有 `vault` 槽位锁的情况下切换到 `VaultSlot::Unlocked`、推进世代号并清零旧预览。
    fn set_vault_unlocked_locked(
        &self,
        slot: &mut VaultSlot,
        store: Arc<CredentialStore>,
        index: Vec<Credential>,
    ) {
        *slot = VaultSlot::Unlocked { store, index };
        self.bump_vault_session_gen();
        self.clear_pending_snapshot_preview();
    }

    /// 同步回滚 Phase D 失败时 fail-closed 锁回凭证库、清空 `service` 并清零快照预览。
    pub(crate) fn force_lock_vault_sync(&self) {
        {
            let mut slot = self.vault.lock().expect("vault slot poisoned");
            if matches!(&*slot, VaultSlot::Unlocked { .. }) {
                self.lock_vault_slot_locked(&mut slot);
                return;
            }
        }
        {
            let mut service = self.service.write().expect("service lock poisoned");
            *service = None;
        }
        self.clear_pending_snapshot_preview();
    }

    /// 取消并清空全部挂起的 HostKey 与 2FA 交互提示（锁屏/破坏性重置使用）。
    pub(crate) fn cancel_pending_prompts(&self) {
        self.clear_pending_snapshot_preview();
        {
            let mut map = self.hostkey_pending.lock().expect("hostkey pending poisoned");
            map.clear();
        }
        let pending_2fa: Vec<PendingTwoFactor> = {
            let mut map = self
                .two_factor_pending
                .lock()
                .expect("two-factor pending poisoned");
            map.drain().map(|(_, entry)| entry).collect()
        };
        for entry in pending_2fa {
            let _ = entry.sender.send(TwoFactorDecision::Cancel);
        }
    }

    /// 关闭全部会话、暂停活跃传输、停止全部隧道、锁回凭证库并清空 `service`。
    /// 严禁在持有 `app_lock`、`emit_gate`、`vault` 或 `service` 锁期间 `await`。
    pub(crate) async fn lock_vault_and_teardown(&self) {
        self.clear_pending_snapshot_preview();
        self.monitor.clear_all();
        self.session_log.stop_all().await;
        if let Some(tunnels) = self.tunnels() {
            tunnels.stop_all().await;
        }
        let taken_service = {
            let mut guard = self.service.write().expect("service lock poisoned");
            guard.take()
        };
        if let Some(service) = taken_service {
            service.close_all().await;
        }
        if let Some(transfers) = self.transfers() {
            for item in transfers.list() {
                if matches!(
                    item.state,
                    crate::transfers::TransferState::Queued
                        | crate::transfers::TransferState::Running
                ) {
                    let _ = transfers.pause(item.id);
                }
            }
        }
        let mut slot = self.vault.lock().expect("vault slot poisoned");
        if matches!(&*slot, VaultSlot::Unlocked { .. }) {
            self.lock_vault_slot_locked(&mut slot);
        }
    }

    /// 装配生产原生确认服务（Tauri setup 调用一次）。
    pub fn install_confirmation(&self, app: AppHandle) {
        #[cfg(windows)]
        let service = Arc::new(ConfirmationService::new(Arc::new(
            crate::native_confirm::Win32MessageBoxConfirmation::new(app),
        )));
        #[cfg(not(windows))]
        let service = {
            let _ = app;
            Arc::new(ConfirmationService::unavailable())
        };
        *self
            .confirmation
            .write()
            .expect("confirmation lock poisoned") = service;
    }

    /// 克隆当前原生确认服务（立即释放读锁，绝不跨 `.await` 持锁）。
    pub fn confirmation(&self) -> Arc<ConfirmationService> {
        Arc::clone(
            &self
                .confirmation
                .read()
                .expect("confirmation lock poisoned"),
        )
    }

    /// 测试专用：替换原生确认服务（避免 CI 意外弹出真实原生窗口）。
    #[cfg(test)]
    pub fn set_confirmation_for_test(&self, service: Arc<ConfirmationService>) {
        *self
            .confirmation
            .write()
            .expect("confirmation lock poisoned") = service;
    }

    /// 启动恢复通知（G2-01）：损坏书签被隔离时返回备份文件名/路径；否则 None。
    pub fn bookmarks_recovery_notice(&self) -> Option<BookmarksRecoveryNotice> {
        self.bookmarks_recovery.clone()
    }

    /// 装配会话服务（凭证库就绪后调用一次）。
    fn assemble_service(&self, store: Arc<CredentialStore>) -> Arc<SessionService> {
        Arc::new(SessionService::new(
            Arc::clone(&self.bookmarks),
            store,
            self.data_dir.join("known_hosts"),
        ))
    }

    /// 已就绪的会话服务；未解锁时 `None`（session_open 以错误拒绝）。
    pub fn service(&self) -> Option<Arc<SessionService>> {
        self.service
            .read()
            .expect("service lock poisoned")
            .clone()
    }

    /// 装配传输服务（Tauri setup 调用一次）：事件经 `app.emit` 转发，
    /// SFTP/指纹钩子读取本状态的会话槽位与下载指纹缓存。带宽限速器在此
    /// 创建一次并同时交给生产 runner 与服务（设置命令改同一实例）。
    pub fn install_transfers(&self, app: AppHandle) {
        let bandwidth = Arc::new(BandwidthLimiter::new(0));
        let hooks = transfer_hooks(
            app,
            Arc::clone(&self.service),
            Arc::clone(&self.download_fingerprints),
            Arc::clone(&bandwidth),
            self.app_lock.locked_flag(),
        );
        *self
            .transfers
            .write()
            .expect("transfers lock poisoned") =
            Some(Arc::new(TransferService::new_with_bandwidth(hooks, bandwidth)));
    }

    /// 已装配的传输服务；未装配（仅测试装配路径）时 `None`。
    pub fn transfers(&self) -> Option<Arc<TransferService>> {
        self.transfers
            .read()
            .expect("transfers lock poisoned")
            .clone()
    }

    /// 装配端口转发隧道管理器（M2b，Tauri setup 调用一次）。
    pub fn install_tunnels(&self, app: AppHandle) {
        let locked_flag = self.app_lock.locked_flag();
        let emitter: TunnelEventEmitter = Arc::new(move |snapshot| {
            // I4：锁定态停发 tunnel://status 事件，解锁后由前端 reconcile。
            if locked_flag.load(Ordering::Acquire) {
                return;
            }
            let _ = app.emit(TUNNEL_STATUS_EVENT, snapshot);
        });
        *self.tunnels.write().expect("tunnels lock poisoned") =
            Some(Arc::new(TunnelManager::new(emitter)));
    }

    /// 已装配的隧道管理器；未装配（仅测试装配路径）时 `None`。
    pub fn tunnels(&self) -> Option<Arc<TunnelManager>> {
        self.tunnels.read().expect("tunnels lock poisoned").clone()
    }

    /// 装配会话日志状态事件发射器（M3 B6，Tauri setup 调用一次）。
    pub fn install_session_log(&self, app: AppHandle) {
        let locked_flag = self.app_lock.locked_flag();
        let emitter: SessionLogStatusEmitter = Arc::new(move |status| {
            // D-SH-5：锁屏期间零 session-log://status 事件泄漏。
            if locked_flag.load(Ordering::Acquire) {
                return;
            }
            let _ = app.emit(SESSION_LOG_STATUS_EVENT, status);
        });
        self.session_log.install_emitter(emitter);
    }

    /// 凭证库状态快照（vault_status 命令数据源）：status + key_source。
    ///
    /// key_source（F2）：missing → none；Unlocked 按 store 内存态；Locked 嗅探
    /// 磁盘首字节（`{` → machine，否则 passphrase；读盘失败按 passphrase 呈现，
    /// 解锁尝试返回 corrupt/io，保持既有损坏语义）。
    pub fn vault_status_snapshot(&self) -> VaultStatus {
        let slot = self.vault.lock().expect("vault slot poisoned");
        let (status, key_source, upgrade_pending, schema_version) = match &*slot {
            VaultSlot::Missing => ("missing", "none", false, None),
            VaultSlot::Locked => (
                "locked",
                sniff_vault_key_source(&self.data_dir.join("vault.json")),
                false,
                None,
            ),
            VaultSlot::Unlocked { store, .. } => {
                let key_source = if store.is_machine_bound() {
                    "machine"
                } else {
                    "passphrase"
                };
                (
                    "unlocked",
                    key_source,
                    store.upgrade_pending(),
                    Some(store.loaded_schema_version()),
                )
            }
        };
        VaultStatus {
            status,
            key_source,
            upgrade_pending,
            schema_version,
        }
    }

    /// 新主口令策略（仅用于创建/迁移/重建/修改主口令；不对既有库解锁施加）：
    /// `chars().count()` 在 12–1024（含端点），允许空格/中文，不 trim。
    pub fn validate_new_master(password: &str) -> Result<(), AppError> {
        let count = password.chars().count();
        if !(12..=1024).contains(&count) {
            return Err(AppError::Store("weak passphrase".into()));
        }
        Ok(())
    }

    /// 解锁既有凭证库（用户口令一次性上行）。
    ///
    /// Round 4 解锁性能：只做一次 scrypt 推导（`CredentialStore::open`），凭证
    /// 索引直接取 store 内存集合（`CredentialStore::all`），不重读盘/重解密。
    ///
    /// G1：解锁**不再**自动删除任何凭证或清理孤儿 host-owned 绑定——旧空口令
    /// 库也不再静默迁移：口令解包失败但空口令可解且载荷为本库文档时，返回
    /// [`VaultErrorCode::LegacyMigrationRequired`] 且**不写盘**，由用户显式调用
    /// `vault_migrate_legacy` 完成迁移。显式清理入口见
    /// [`Self::cleanup_orphan_host_bindings`]。
    pub fn vault_unlock(&self, password: &str) -> Result<(), VaultError> {
        let mut slot = self.vault.lock().expect("vault slot poisoned");
        match &*slot {
            VaultSlot::Unlocked { .. } => return Ok(()), // 幂等
            VaultSlot::Missing => {
                return Err(VaultError::invalid_state("credential vault does not exist"))
            }
            VaultSlot::Locked => {}
        }
        let path = self.data_dir.join("vault.json");
        // G1-01：空口令不得直接解锁。M0 遗留库的“空口令可解”只允许走显式
        // 迁移；非遗留库的空口令与普通错误口令一致呈现 bad_passphrase。
        if password.is_empty() {
            match legacy_vault_doc(&path) {
                Ok(Some(_)) => {
                    log::info!("vault_unlock status=legacy_migration_required reason=empty_passphrase");
                    return Err(VaultError::new(
                        VaultErrorCode::LegacyMigrationRequired,
                        "credential vault requires explicit migration",
                    ));
                }
                Ok(None) => {
                    log::info!("vault_unlock status=bad_passphrase reason=empty_passphrase");
                    return Err(VaultError::new(
                        VaultErrorCode::BadPassphrase,
                        CredError::BadPassword.to_string(),
                    ));
                }
                Err(e) => {
                    let mapped = VaultError::from(e);
                    log::info!("vault_unlock status={} error={mapped}", mapped.code.as_str());
                    return Err(mapped);
                }
            }
        }
        let store = match CredentialStore::open(&path, password) {
            Ok(store) => store,
            Err(CredError::BadPassword) => {
                // 遗留判定只在口令错误后发生（正常库不为空口令白付一次推导）。
                match legacy_vault_doc(&path) {
                    Ok(Some(_)) => {
                        log::info!("vault_unlock status=legacy_migration_required");
                        return Err(VaultError::new(
                            VaultErrorCode::LegacyMigrationRequired,
                            "credential vault requires explicit migration",
                        ));
                    }
                    // 非遗留库：原样呈现口令错误（不扩大判定）。
                    Ok(None) => {}
                    Err(e) => return Err(VaultError::from(e)),
                }
                log::info!("vault_unlock status=bad_passphrase");
                return Err(VaultError::new(
                    VaultErrorCode::BadPassphrase,
                    CredError::BadPassword.to_string(),
                ));
            }
            Err(e) => {
                let mapped = VaultError::from(e);
                log::info!("vault_unlock status={} error={mapped}", mapped.code.as_str());
                return Err(mapped);
            }
        };
        // 凭证索引：直接复用 store 内存集合（不重读盘/重解密——第二次 KDF 消除）。
        let index = store.all();
        let store = Arc::new(store);
        *self
            .service
            .write()
            .expect("service lock poisoned") = Some(self.assemble_service(Arc::clone(&store)));
        let credential_count = index.len();
        self.set_vault_unlocked_locked(&mut slot, store, index);
        self.master_rotation
            .lock()
            .expect("master rotation lock poisoned")
            .reset();
        log::info!("vault_unlock status=ok credentials={credential_count}");
        Ok(())
    }

    /// 首次启动创建凭证库（口令一次性上行）；后端强制新口令策略。
    pub fn vault_create(&self, password: &str) -> Result<(), VaultError> {
        Self::validate_new_master(password).map_err(|_| VaultError::weak_passphrase())?;
        let mut slot = self.vault.lock().expect("vault slot poisoned");
        match &*slot {
            VaultSlot::Unlocked { .. } => return Ok(()), // 幂等
            VaultSlot::Locked => {
                log::info!("vault_create status=already_exists");
                return Err(VaultError::new(
                    VaultErrorCode::AlreadyExists,
                    "credential vault already exists",
                ));
            }
            VaultSlot::Missing => {}
        }
        let store = Arc::new(
            CredentialStore::create(&self.data_dir.join("vault.json"), password)
                .map_err(VaultError::from)?,
        );
        *self
            .service
            .write()
            .expect("service lock poisoned") = Some(self.assemble_service(Arc::clone(&store)));
        self.set_vault_unlocked_locked(&mut slot, store, Vec::new());
        self.master_rotation
            .lock()
            .expect("master rotation lock poisoned")
            .reset();
        log::info!("vault_create status=ok");
        Ok(())
    }

    /// 首次启动创建机器绑定凭证库（F2 免主口令；vault.json 不存在时）。
    ///
    /// 无口令参数：不校验口令策略、不触碰口令限速（机器库无口令爆破面）。
    /// 与 [`Self::vault_create`] 同款幂等/已存在语义；DPAPI 加密失败 → io，
    /// 平台不支持 → machine_key_unavailable，均不写盘。
    pub fn vault_create_machine(&self) -> Result<(), VaultError> {
        let mut slot = self.vault.lock().expect("vault slot poisoned");
        match &*slot {
            VaultSlot::Unlocked { .. } => return Ok(()), // 幂等
            VaultSlot::Locked => {
                log::info!("vault_create_machine status=already_exists");
                return Err(VaultError::new(
                    VaultErrorCode::AlreadyExists,
                    "credential vault already exists",
                ));
            }
            VaultSlot::Missing => {}
        }
        let store = Arc::new(
            CredentialStore::create_machine(&self.data_dir.join("vault.json"))
                .map_err(VaultError::from)?,
        );
        *self
            .service
            .write()
            .expect("service lock poisoned") = Some(self.assemble_service(Arc::clone(&store)));
        self.set_vault_unlocked_locked(&mut slot, store, Vec::new());
        log::info!("vault_create_machine status=ok");
        Ok(())
    }

    /// 旧空口令库显式迁移：仅空口令可解且载荷为本库文档时，按新口令重加密
    /// 原子落盘，并用**已解密文档直接构造 store**（不写后重开，避免“写成功
    /// 但重开失败”的部分成功状态）。
    ///
    /// 未确认前不修改磁盘；新口令策略由本方法强制。槽位已解锁时幂等返回
    /// （迁移已无需发生）。
    pub fn vault_migrate_legacy(&self, new_password: &str) -> Result<(), VaultError> {
        Self::validate_new_master(new_password).map_err(|_| VaultError::weak_passphrase())?;
        let mut slot = self.vault.lock().expect("vault slot poisoned");
        match &*slot {
            VaultSlot::Unlocked { .. } => return Ok(()), // 已解锁：无需迁移
            VaultSlot::Missing => {
                return Err(VaultError::invalid_state("credential vault does not exist"))
            }
            VaultSlot::Locked => {}
        }
        let path = self.data_dir.join("vault.json");
        let (doc, original_schema_version) = match legacy_vault_doc(&path) {
            Ok(Some(found)) => found,
            Ok(None) => {
                log::info!("vault_migrate_legacy status=not_legacy");
                return Err(VaultError::invalid_state(
                    "credential vault is not a legacy empty-passphrase vault",
                ));
            }
            Err(e) => {
                let mapped = VaultError::from(e);
                log::info!(
                    "vault_migrate_legacy status={} error={mapped}",
                    mapped.code.as_str()
                );
                return Err(mapped);
            }
        };
        // D3/F-6/M3a C3：在 write_vault_doc 前调用统一强制备份 helper；备份失败中止且原文件不变。
        // 即使在测试注入失败时也真实进入 helper 的 create_new 与 remove_file 清理分支。
        let backup_done = AtomicBool::new(false);
        let backup_res = ensure_upgrade_backup_with(
            &path,
            original_schema_version,
            &backup_done,
            |file, bytes| {
                if injected_backup_failure() {
                    file.write_all(b"partial-sec1-backup")?;
                    return Err(std::io::Error::other("injected upgrade backup failure"));
                }
                file.write_all(bytes).and_then(|()| file.sync_all())
            },
        );
        if let Err(e) = backup_res {
            let mapped = VaultError::from(e);
            log::info!(
                "vault_migrate_legacy status={} step=upgrade_backup error={mapped}",
                mapped.code.as_str()
            );
            return Err(mapped);
        }
        if let Err(e) = write_vault_doc(&path, &doc, new_password) {
            let mapped = VaultError::from(e);
            log::info!(
                "vault_migrate_legacy status={} error={mapped}",
                mapped.code.as_str()
            );
            return Err(mapped);
        }
        let index = doc.credentials.clone();
        // 已备份旧版文档并写成 v3：显式传 loaded_schema_version = VAULT_SCHEMA_VERSION 与 upgrade_backup_done = true。
        let store = Arc::new(CredentialStore::from_decrypted(
            &path,
            new_password,
            doc.credentials,
            doc.host_bindings,
            doc.host_owned,
            VAULT_SCHEMA_VERSION,
            true,
        ));
        *self
            .service
            .write()
            .expect("service lock poisoned") = Some(self.assemble_service(Arc::clone(&store)));
        self.set_vault_unlocked_locked(&mut slot, store, index);
        self.master_rotation
            .lock()
            .expect("master rotation lock poisoned")
            .reset();
        log::info!("vault_migrate_legacy status=ok");
        Ok(())
    }

    /// 修改主口令：槽位必须已解锁；新口令满足策略且不等于旧口令；当前口令
    /// 以**磁盘 `vault.json` 的 age 解密**验证（真实 KDF，不得只比较内存字符串）。
    ///
    /// 连续 5 次当前口令错误后锁定 60 秒（返回 `throttled`，提示稍后再试）；
    /// 成功或重新解锁后清零。成功/失败均写结构化安全日志（不含口令/路径）。
    pub fn vault_change_master(
        &self,
        current_password: &str,
        new_password: &str,
    ) -> Result<(), VaultError> {
        // 新口令策略（含不得与当前相同）。
        if Self::validate_new_master(new_password).is_err() {
            log::info!("vault_change_master status=weak_passphrase reason=policy");
            return Err(VaultError::weak_passphrase());
        }
        if new_password == current_password {
            log::info!("vault_change_master status=weak_passphrase reason=unchanged");
            return Err(VaultError::new(
                VaultErrorCode::WeakPassphrase,
                "weak passphrase: new passphrase must differ from current",
            ));
        }
        // 失败限速：锁定期间拒绝（不消耗验证、不做 KDF）。
        {
            let mut throttle = self
                .master_rotation
                .lock()
                .expect("master rotation lock poisoned");
            throttle.check(Instant::now())?;
        }
        // 全程持有槽位锁（与解锁同款串行化）：磁盘验证、内存比对与轮换之间
        // 不允许并发 add/delete 造成“校验的是 A、轮换的是 B”。
        let slot = self.vault.lock().expect("vault slot poisoned");
        let store = match &*slot {
            VaultSlot::Unlocked { store, .. } => Arc::clone(store),
            _ => {
                log::info!("vault_change_master status=invalid_state reason=locked");
                return Err(VaultError::invalid_state("credential vault is locked"));
            }
        };
        // 机器库无主口令可轮换：明确 invalid_state（应走 vault_set_master）。
        if store.is_machine_bound() {
            log::info!("vault_change_master status=invalid_state reason=machine_vault");
            return Err(VaultError::invalid_state(
                "change_master does not apply to machine-encrypted vaults; use vault_set_master",
            ));
        }
        // 磁盘解密验证（真实 KDF）：内存字符串一致但磁盘无法解密同样拒绝。
        let path = self.data_dir.join("vault.json");
        let disk_doc = match decrypt_vault_doc(&path, current_password) {
            Ok(doc) => doc,
            Err(CredError::BadPassword) => {
                let failures = self
                    .master_rotation
                    .lock()
                    .expect("master rotation lock poisoned")
                    .record_failure(Instant::now());
                log::warn!("vault_change_master status=bad_passphrase failures={failures}");
                return Err(VaultError::new(
                    VaultErrorCode::BadPassphrase,
                    CredError::BadPassword.to_string(),
                ));
            }
            Err(other) => {
                let mapped = VaultError::from(other);
                log::warn!(
                    "vault_change_master status={} error={mapped}",
                    mapped.code.as_str()
                );
                return Err(mapped);
            }
        };
        // G1-04：同口令外部替换/外部修改必须拒绝——磁盘文档与内存集合、绑定
        // 不一致时不得轮换，也不得用内存内容覆盖磁盘（用户需重启后重新解锁）。
        if !disk_document_matches_memory(&disk_doc, &store) {
            log::warn!("vault_change_master status=invalid_state reason=external_change");
            return Err(VaultError::invalid_state(
                "credential vault was modified outside the app; restart and unlock again",
            ));
        }
        // 磁盘验证通过：core 以内存 master 复核并轮换，失败恢复旧 master。
        store
            .change_master(current_password, new_password)
            .map_err(|e| {
                let mapped = VaultError::from(e);
                log::warn!(
                    "vault_change_master status={} error={mapped}",
                    mapped.code.as_str()
                );
                mapped
            })?;
        self.master_rotation
            .lock()
            .expect("master rotation lock poisoned")
            .reset();
        log::info!("vault_change_master status=ok");
        Ok(())
    }

    /// 机器绑定库解锁（F2）：无口令参数，前端启动时对机器库自动调用。
    ///
    /// 幂等（已解锁 → Ok）；无口令爆破面，**不适用** 5 次/60s 口令限速，失败
    /// 仅记录结构化日志（不含路径/内部细节）。口令库文件误调 → `invalid_state`
    /// （应走 vault_unlock）；DPAPI 解密失败 → `machine_key_unavailable`
    /// （文件未改动，重试安全）；损坏/IO → 既有语义。
    pub fn vault_unlock_machine(&self) -> Result<(), VaultError> {
        let mut slot = self.vault.lock().expect("vault slot poisoned");
        match &*slot {
            VaultSlot::Unlocked { .. } => return Ok(()), // 幂等
            VaultSlot::Missing => {
                return Err(VaultError::invalid_state("credential vault does not exist"))
            }
            VaultSlot::Locked => {}
        }
        let path = self.data_dir.join("vault.json");
        // 口令库文件（嗅探首字节存在且非 `{`）：明确的 invalid_state，不消耗 DPAPI。
        // 嗅探读盘失败（含空文件）按 T3-O2 交给 open_machine 报 io（保留既有
        // corrupt/io 语义）：open_machine 自行重读并给出准确错误分类。
        if let Ok(false) = sniff_vault_envelope(&path) {
            log::info!("vault_unlock_machine status=invalid_state reason=passphrase_vault");
            return Err(VaultError::invalid_state(
                "credential vault is not machine-encrypted",
            ));
        }
        let store = match CredentialStore::open_machine(&path) {
            Ok(store) => store,
            Err(e) => {
                let mapped = VaultError::from(e);
                log::info!(
                    "vault_unlock_machine status={} error={mapped}",
                    mapped.code.as_str()
                );
                return Err(mapped);
            }
        };
        // 凭证索引：直接复用 store 内存集合（与 vault_unlock 同款，不重读盘）。
        let index = store.all();
        let store = Arc::new(store);
        *self
            .service
            .write()
            .expect("service lock poisoned") = Some(self.assemble_service(Arc::clone(&store)));
        let credential_count = index.len();
        self.set_vault_unlocked_locked(&mut slot, store, index);
        log::info!("vault_unlock_machine status=ok credentials={credential_count}");
        Ok(())
    }

    /// 设置主口令（F2：机器库 → 口令库）。仅机器库解锁态可调；新口令 ≥12 策略
    /// 由本方法强制。core 侧先 DPAPI 解密磁盘成功且与内存一致才覆盖；写失败
    /// 恢复机器状态（磁盘仍是机器库）。成功后槽位仍 Unlocked（同一 store，
    /// 密钥状态已切换为口令）。
    pub fn vault_set_master(&self, new_password: &str) -> Result<(), VaultError> {
        if Self::validate_new_master(new_password).is_err() {
            log::info!("vault_set_master status=weak_passphrase reason=policy");
            return Err(VaultError::weak_passphrase());
        }
        // 全程持有槽位锁（与解锁/修改主口令同款串行化）。
        let slot = self.vault.lock().expect("vault slot poisoned");
        let store = match &*slot {
            VaultSlot::Unlocked { store, .. } => Arc::clone(store),
            _ => {
                log::info!("vault_set_master status=invalid_state reason=locked");
                return Err(VaultError::invalid_state("credential vault is locked"));
            }
        };
        if !store.is_machine_bound() {
            log::info!("vault_set_master status=invalid_state reason=passphrase_vault");
            return Err(VaultError::invalid_state(
                "set_master only applies to machine-encrypted vaults; use vault_change_master",
            ));
        }
        store.set_master(new_password).map_err(|e| {
            let mapped = VaultError::from(e);
            log::warn!(
                "vault_set_master status={} error={mapped}",
                mapped.code.as_str()
            );
            mapped
        })?;
        log::info!("vault_set_master status=ok");
        Ok(())
    }

    /// 移除主口令（F2：口令库 → 机器库）。仅口令库解锁态可调；当前口令先与
    /// 内存比较、再以磁盘 age 解密验证（真实 KDF，core 侧完成）；连续失败
    /// 限速与 [`Self::vault_change_master`] 同款（当前口令验证有爆破面）。
    /// 成功后槽位仍 Unlocked（同一 store，密钥状态已切换为机器）。
    pub fn vault_remove_master(&self, current_password: &str) -> Result<(), VaultError> {
        // 失败限速：锁定期间拒绝（不消耗验证、不做 KDF）。
        {
            let mut throttle = self
                .master_rotation
                .lock()
                .expect("master rotation lock poisoned");
            throttle.check(Instant::now())?;
        }
        let slot = self.vault.lock().expect("vault slot poisoned");
        let store = match &*slot {
            VaultSlot::Unlocked { store, .. } => Arc::clone(store),
            _ => {
                log::info!("vault_remove_master status=invalid_state reason=locked");
                return Err(VaultError::invalid_state("credential vault is locked"));
            }
        };
        if store.is_machine_bound() {
            log::info!("vault_remove_master status=invalid_state reason=machine_vault");
            return Err(VaultError::invalid_state(
                "remove_master only applies to passphrase-encrypted vaults",
            ));
        }
        match store.remove_master(current_password) {
            Ok(()) => {
                self.master_rotation
                    .lock()
                    .expect("master rotation lock poisoned")
                    .reset();
                log::info!("vault_remove_master status=ok");
                Ok(())
            }
            Err(CredError::BadPassword) => {
                let failures = self
                    .master_rotation
                    .lock()
                    .expect("master rotation lock poisoned")
                    .record_failure(Instant::now());
                log::warn!("vault_remove_master status=bad_passphrase failures={failures}");
                Err(VaultError::new(
                    VaultErrorCode::BadPassphrase,
                    CredError::BadPassword.to_string(),
                ))
            }
            Err(e) => {
                let mapped = VaultError::from(e);
                log::warn!(
                    "vault_remove_master status={} error={mapped}",
                    mapped.code.as_str()
                );
                Err(mapped)
            }
        }
    }

    /// G2：备份并重建凭证库（口令丢失/库损坏后的显式恢复入口）。
    ///
    /// 顺序固定（失败回滚优先）：
    /// 1. 校验新口令策略；槽位必须 `Locked`（已解锁/缺失 → `invalid_state`）；
    /// 2. 读取并校验 `bookmarks.json`（缺失跳过引用清理；损坏中止且不写盘）；
    /// 3. 复制 `vault.json` → `vault.json.bak-<unix_ms>`（create_new，不覆盖）；
    /// 4. 书签存在时复制 → `bookmarks.json.bak-<同一后缀>`；
    /// 5. 用新口令原子写空凭证库（`schema_version=3`）；失败时旧库仍在；
    /// 6. 一次原子写清空全部书签 `credential_id`；失败从 vault 备份恢复旧库；
    /// 7. 成功后槽位 `Unlocked`、装配服务，返回备份文件名与解除引用数。
    ///
    /// 不删除主机/分组/known_hosts/传输历史；不自动清理旧备份；日志只记
    /// 备份文件名与数量，不记口令/完整路径。
    ///
    /// 应用内不提供“从备份恢复”动作（发布 runbook：把备份文件复制回
    /// `vault.json` / `bookmarks.json` 后重启）；备份列表只用于定位与删除。
    pub fn vault_rebuild(&self, new_password: &str) -> Result<VaultRebuildResult, VaultError> {
        self.vault_rebuild_with_format(Some(new_password), false)
    }

    /// 备份并重建（F2 扩展）：`create_machine=true` 重建为 DPAPI 机器库
    /// （无主口令，`new_password` 参数忽略）；否则为既有口令库（口令必填且
    /// 满足策略）。其余顺序/回滚语义不变：备份原样复制（机器库备份仅本机
    /// 本账户可恢复），新库按所选格式原子写，书签引用清理与恢复入口不变。
    pub fn vault_rebuild_with_format(
        &self,
        new_password: Option<&str>,
        create_machine: bool,
    ) -> Result<VaultRebuildResult, VaultError> {
        // 1. 口令策略先于槽位判定（仅口令格式需要口令；机器格式忽略口令参数，
        //    不触碰口令限速——机器库无口令爆破面）。
        let new_password = if create_machine {
            None
        } else {
            let Some(password) = new_password else {
                log::info!("vault_rebuild status=weak_passphrase reason=missing_passphrase");
                return Err(VaultError::weak_passphrase());
            };
            if Self::validate_new_master(password).is_err() {
                log::info!("vault_rebuild status=weak_passphrase");
                return Err(VaultError::weak_passphrase());
            }
            Some(password)
        };
        // 固定锁序 gate → vault（与删除/清理路径一致）：写锁阻止并发书签
        // upsert 在校验后把旧 credential_id 写回。
        let _gate = self
            .credential_reference_gate
            .write()
            .expect("credential gate poisoned");
        let mut slot = self.vault.lock().expect("vault slot poisoned");
        match &*slot {
            VaultSlot::Locked => {}
            VaultSlot::Unlocked { .. } => {
                log::info!("vault_rebuild status=invalid_state reason=unlocked");
                return Err(VaultError::invalid_state(
                    "credential vault is already unlocked",
                ));
            }
            VaultSlot::Missing => {
                log::info!("vault_rebuild status=invalid_state reason=missing");
                return Err(VaultError::invalid_state("credential vault does not exist"));
            }
        }
        let vault_path = self.data_dir.join("vault.json");
        // 2. 读取并校验书签文件；损坏必须在任何写盘动作前中止。
        let bookmarks_path = self.data_dir.join("bookmarks.json");
        let bookmarks_bytes = match std::fs::read(&bookmarks_path) {
            Ok(bytes) => {
                if serde_json::from_slice::<BookmarksFileDoc>(&bytes).is_err() {
                    log::warn!("vault_rebuild status=corrupt reason=bookmarks");
                    return Err(VaultError::new(
                        VaultErrorCode::Corrupt,
                        "bookmarks file is corrupt",
                    ));
                }
                Some(bytes)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => {
                log::warn!("vault_rebuild status=io step=bookmarks_read kind={:?}", e.kind());
                return Err(VaultError::new(
                    VaultErrorCode::Io,
                    format!("failed to read bookmarks file: {e}"),
                ));
            }
        };
        let vault_bytes = match std::fs::read(&vault_path) {
            Ok(bytes) => bytes,
            Err(e) => {
                log::warn!("vault_rebuild status=io step=vault_read kind={:?}", e.kind());
                return Err(VaultError::new(
                    VaultErrorCode::Io,
                    format!("failed to read credential vault: {e}"),
                ));
            }
        };
        // 3. 备份 vault（同一重建的 vault/bookmarks 共用一个后缀；冲突追加区分）。
        let unix_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        let suffix = unique_backup_suffix(&self.data_dir, unix_ms);
        let vault_backup_name = format!("{VAULT_BACKUP_PREFIX}{suffix}");
        let vault_backup_path = self.data_dir.join(&vault_backup_name);
        if let Err(e) = write_backup_new(&vault_backup_path, &vault_bytes) {
            log::warn!(
                "vault_rebuild status=io step=vault_backup kind={:?}",
                e.kind()
            );
            return Err(VaultError::new(
                VaultErrorCode::Io,
                format!("failed to back up credential vault: {e}"),
            ));
        }
        // 4. 书签备份（存在时）；失败移除刚建的 vault 备份并中止，原文件不变。
        let mut backup_bookmarks_file = None;
        if let Some(bytes) = &bookmarks_bytes {
            let name = format!("{BOOKMARKS_BACKUP_PREFIX}{suffix}");
            let path = self.data_dir.join(&name);
            if let Err(e) = write_backup_new(&path, bytes) {
                let _ = std::fs::remove_file(&vault_backup_path);
                log::warn!(
                    "vault_rebuild status=io step=bookmarks_backup kind={:?}",
                    e.kind()
                );
                return Err(VaultError::new(
                    VaultErrorCode::Io,
                    format!("failed to back up bookmarks file: {e}"),
                ));
            }
            backup_bookmarks_file = Some(name);
        }
        // 5. 新格式空库原子写（store 构造不读盘；save 按所选格式写——口令库走
        //    age，机器库走 DPAPI 信封；rename 前失败时旧库仍在）。
        let store = Arc::new(match new_password {
            Some(password) => CredentialStore::from_decrypted(
                &vault_path,
                password,
                Vec::new(),
                HashMap::new(),
                BTreeSet::new(),
                VAULT_SCHEMA_VERSION,
                true,
            ),
            None => CredentialStore::from_decrypted_machine(
                &vault_path,
                Vec::new(),
                HashMap::new(),
                BTreeSet::new(),
                VAULT_SCHEMA_VERSION,
                true,
            ),
        });
        if let Err(e) = store.save() {
            let mapped = VaultError::from(e);
            log::warn!(
                "vault_rebuild status={} step=vault_write",
                mapped.code.as_str()
            );
            return Err(mapped);
        }
        // 6. 清空全部书签引用（一次原子写）；文件缺失则跳过；失败从备份恢复旧库。
        // 恢复成功 → io（旧库已恢复，可重试）；恢复失败 → recovery_incomplete
        //（磁盘可能已是新空库，用户必须按备份名走外部恢复）。两条路径槽位均保持 Locked。
        let cleared_bookmarks = if bookmarks_bytes.is_some() {
            match self.bookmarks.clear_all_credential_references() {
                Ok(cleared) => cleared,
                Err(e) => {
                    let restore = if injected_restore_failure() {
                        Err(std::io::Error::other("injected restore failure"))
                    } else {
                        restore_vault_from_backup(&vault_backup_path, &vault_path)
                    };
                    match restore {
                        Ok(()) => {
                            log::warn!(
                                "vault_rebuild status=io step=bookmarks_write cleared=0 \
                                 restored=true backup={vault_backup_name}"
                            );
                            return Err(VaultError::new(
                                VaultErrorCode::Io,
                                format!(
                                    "failed to clear bookmark references; the old credential \
                                     vault was restored from backup {vault_backup_name}; \
                                     retry is safe: {e}"
                                ),
                            ));
                        }
                        Err(restore_err) => {
                            log::warn!(
                                "vault_rebuild status=recovery_incomplete \
                                 step=bookmarks_write backup={vault_backup_name}"
                            );
                            return Err(VaultError::new(
                                VaultErrorCode::RecoveryIncomplete,
                                format!(
                                    "failed to clear bookmark references and to restore the \
                                     old vault; backup {vault_backup_name} is preserved; the \
                                     credential vault on disk may now be the new empty vault; \
                                     use the backup list or restore the backup externally: \
                                     {e}; restore error: {restore_err}"
                                ),
                            ));
                        }
                    }
                }
            }
        } else {
            0
        };
        // 7. 成功：store 已按所选格式构造并落盘，槽位 Unlocked，装配服务。
        *self
            .service
            .write()
            .expect("service lock poisoned") = Some(self.assemble_service(Arc::clone(&store)));
        self.set_vault_unlocked_locked(&mut slot, store, Vec::new());
        // 限速仅在口令格式的重建中重置（成功重建意味着口令面已重置；机器格式
        // 未触碰任何口令验证，不改变限速状态）。
        if !create_machine {
            self.master_rotation
                .lock()
                .expect("master rotation lock poisoned")
                .reset();
        }
        log::info!(
            "vault_rebuild status=ok vault_backup={vault_backup_name} bookmarks_backup={} cleared={cleared_bookmarks}",
            backup_bookmarks_file.as_deref().unwrap_or("none")
        );
        Ok(VaultRebuildResult {
            backup_vault_file: Some(vault_backup_name),
            backup_bookmarks_file,
            cleared_bookmarks,
        })
    }

    /// 以只读方式获取凭证引用域锁（锁序：gate → vault → StoreDoc）。
    pub(crate) fn read_credential_reference_gate(&self) -> std::sync::RwLockReadGuard<'_, ()> {
        self.credential_reference_gate
            .read()
            .expect("credential gate poisoned")
    }

    /// G2：列出数据目录中的备份文件，只返回匹配前缀的普通文件（不跟随链接、
    /// 不返回目录），按修改时间降序；目录为空时返回空列表。
    pub fn vault_list_backups(&self) -> Result<Vec<VaultBackupInfo>, VaultError> {
        let entries = std::fs::read_dir(&self.data_dir).map_err(|e| {
            VaultError::new(
                VaultErrorCode::Io,
                format!("failed to list backup directory: {e}"),
            )
        })?;
        let mut backups = Vec::new();
        for entry in entries {
            let entry = entry.map_err(|e| {
                VaultError::new(
                    VaultErrorCode::Io,
                    format!("failed to read backup entry: {e}"),
                )
            })?;
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some(kind) = backup_kind_for(&name) else {
                continue;
            };
            let file_type = entry.file_type().map_err(|e| {
                VaultError::new(
                    VaultErrorCode::Io,
                    format!("failed to inspect backup entry: {e}"),
                )
            })?;
            // 符号链接/目录不出现；metadata 不跟随链接。
            if !file_type.is_file() || file_type.is_symlink() {
                continue;
            }
            let metadata = entry.metadata().map_err(|e| {
                VaultError::new(
                    VaultErrorCode::Io,
                    format!("failed to inspect backup metadata: {e}"),
                )
            })?;
            let path = self.data_dir.join(&name).to_string_lossy().into_owned();
            // 加密形态（T3-M1）：vault 备份按首字节嗅探（与 vault_status 同规则）；
            // 嗅探失败按 false（口令库）呈现并记日志，不影响列表可用性。
            let machine_encrypted = if kind == VaultBackupKind::Vault {
                sniff_backup_machine_encrypted(Path::new(&path), &name)
            } else {
                false
            };
            backups.push(VaultBackupInfo {
                name,
                path,
                kind,
                modified_at_ms: modified_at_ms(&metadata),
                machine_encrypted,
            });
        }
        // 稳定排序：修改时间降序，同时间按名称升序（两次调用顺序一致）。
        backups.sort_by(|a, b| {
            b.modified_at_ms
                .cmp(&a.modified_at_ms)
                .then_with(|| a.name.cmp(&b.name))
        });
        Ok(backups)
    }

    /// G2：删除指定备份文件（只允许数据目录下匹配 `vault.json.bak-*` /
    /// `bookmarks.json.bak-*` 的普通文件；拒绝路径穿越/子目录/符号链接；
    /// 显式豁免 `bookmarks.json.bak-schema-*` schema 升级备份防 NTFS 大小写绕过误删）。
    pub fn vault_delete_backup(&self, name: &str) -> Result<(), VaultError> {
        if starts_with_ignore_ascii_case(name, BOOKMARKS_SCHEMA_BACKUP_PREFIX) {
            log::warn!("vault_delete_backup status=io reason=schema_upgrade_backup_protected");
            return Err(VaultError::new(
                VaultErrorCode::Io,
                "schema upgrade backup cannot be deleted",
            ));
        }
        if starts_with_ignore_ascii_case(
            name,
            crate::sync_commands::BOOKMARKS_SNAPSHOT_BACKUP_PREFIX,
        ) || starts_with_ignore_ascii_case(
            name,
            crate::sync_commands::VAULT_SNAPSHOT_BACKUP_PREFIX,
        ) {
            log::warn!("vault_delete_backup status=io reason=snapshot_backup_protected");
            return Err(VaultError::new(
                VaultErrorCode::Io,
                "snapshot backup cannot be deleted",
            ));
        }
        if !backup_name_is_valid(name) {
            log::warn!("vault_delete_backup status=io reason=invalid_name");
            return Err(VaultError::new(
                VaultErrorCode::Io,
                "invalid backup file name",
            ));
        }
        let path = self.data_dir.join(name);
        let metadata = std::fs::symlink_metadata(&path).map_err(|e| {
            VaultError::new(
                VaultErrorCode::Io,
                format!("failed to stat backup file: {e}"),
            )
        })?;
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            log::warn!("vault_delete_backup status=io reason=not_regular_file");
            return Err(VaultError::new(
                VaultErrorCode::Io,
                "backup entry is not a regular file",
            ));
        }
        std::fs::remove_file(&path).map_err(|e| {
            VaultError::new(
                VaultErrorCode::Io,
                format!("failed to delete backup file: {e}"),
            )
        })?;
        log::info!("vault_delete_backup status=ok name={name}");
        Ok(())
    }

    /// 追加凭证并落盘；返回新 id。`owner` 为 None 时创建共享凭证，
    /// `Some((bookmark_id, target))` 时调用 `add_host_owned` 写入 `Confirmed` + marker + binding
    /// （新秘密由用户刚输入，见 SEC-1 §8.1/§15.3）。
    /// 落盘失败时以完整快照回滚（若回滚本身失败则锁回 `VaultSlot::Locked` 并清空 `service`）。
    pub fn vault_add(
        &self,
        mut credential: Credential,
        owner: Option<(uuid::Uuid, CredentialTarget)>,
    ) -> Result<uuid::Uuid, AppError> {
        // I5：写前强校验 TOTP，非法值不锁不改 store/index，零回显。
        if let Some(ref totp) = credential.totp {
            totp.validate().map_err(|e| AppError::Store(e.to_string()))?;
        }
        if let Some((_, ref target)) = owner {
            target
                .validate()
                .map_err(|e| AppError::Store(format!("invalid target: {e}")))?;
        }
        let owner_for_audit = owner.as_ref().map(|(owner_id, _)| *owner_id);
        let mut slot = self.vault.lock().expect("vault slot poisoned");
        let mut rollback_failure = None;
        let result: Result<uuid::Uuid, AppError> = {
            let VaultSlot::Unlocked { store, index } = &mut *slot else {
                return Err(vault_locked_error());
            };
            credential.id = uuid::Uuid::new_v4();
            let id = credential.id;
            let (before_credentials, before_bindings, before_owned) = store.document_snapshot();
            let add_result = match owner {
                Some((owner_bookmark_id, target)) => store.add_host_owned(
                    credential.clone(),
                    owner_bookmark_id,
                    target,
                    Some(now_unix_millis()),
                ),
                None => store.add(credential.clone()),
            };
            if let Err(e) = add_result {
                return Err(cred_error(e));
            }
            index.push(credential);
            match store.save() {
                Ok(()) => Ok(id),
                Err(save_err) => {
                    match store.restore_document(
                        before_credentials.clone(),
                        before_bindings,
                        before_owned,
                    ) {
                        Ok(()) => {
                            *index = before_credentials;
                            if let Some(owner_id) = owner_for_audit {
                                log_target_binding_audit(
                                    TargetBindingAuditAction::Create,
                                    TargetBindingAuditResult::Failed,
                                    id,
                                    owner_id,
                                    false,
                                    now_unix_millis(),
                                );
                            }
                            Err(cred_error(save_err))
                        }
                        Err(restore_err) => {
                            rollback_failure = Some((save_err, restore_err));
                            if let Some(owner_id) = owner_for_audit {
                                log_target_binding_audit(
                                    TargetBindingAuditAction::Create,
                                    TargetBindingAuditResult::Failed,
                                    id,
                                    owner_id,
                                    false,
                                    now_unix_millis(),
                                );
                            }
                            Err(AppError::Store("credential add rollback failed".into()))
                        }
                    }
                }
            }
        };
        if let Some((save_err, restore_err)) = rollback_failure {
            log::error!(
                "credential_add_rollback_failed save_error={save_err:?} restore_error={restore_err:?}"
            );
            self.lock_vault_slot_locked(&mut slot);
            return Err(AppError::Store(format!(
                "credential add failed and rollback failed; re-unlock the vault ({save_err}; {restore_err})"
            )));
        }
        if let (Ok(id), Some(owner_id)) = (&result, owner_for_audit) {
            log_target_binding_audit(
                TargetBindingAuditAction::Create,
                TargetBindingAuditResult::Ok,
                *id,
                owner_id,
                false,
                now_unix_millis(),
            );
        }
        result
    }

    /// 更新凭证（名称/材料/TOTP）并落盘；索引与内存集合同步，落盘失败时回滚两者。
    ///
    /// `kind=None` 保留原秘密；`clear_key_passphrase` 清除密钥口令；`totp` 按
    /// [`TotpUpdate`] 保留/替换/清除 TOTP（语义见 core `CredentialStore::update_with_totp`）。
    /// 保存失败时以旧文档快照恢复 store 与索引，调用方可重试或放弃——不会留下
    /// “索引新、盘上旧”的裂缝。
    pub fn vault_update(
        &self,
        id: uuid::Uuid,
        name: String,
        kind: Option<CredentialKind>,
        clear_key_passphrase: bool,
        totp: TotpUpdate,
    ) -> Result<(), AppError> {
        // 审计/共享影响面：在加锁前读取书签引用数（凭证库锁与书签文档锁分离）。
        let affected_hosts = self
            .bookmarks
            .list()
            .iter()
            .filter(|b| b.credential_id == Some(id))
            .count();
        let mut slot = self.vault.lock().expect("vault slot poisoned");
        let old_name = {
            let VaultSlot::Unlocked { index, .. } = &*slot else {
                return Err(vault_locked_error());
            };
            index
                .iter()
                .find(|c| c.id == id)
                .map(|c| c.name.clone())
                .ok_or_else(|| AppError::Store(format!("credential {id} not found")))?
        };
        let mut rollback_failure = None;
        let result: Result<(), AppError> = {
            let VaultSlot::Unlocked { store, index } = &mut *slot else {
                return Err(vault_locked_error());
            };
            // 完整文档快照（含全部凭证、绑定与 host_owned 标记）：保存失败时
            // 整体覆盖回滚，避免“按字段合并恢复”丢失旧密钥口令或标记。
            let (before_credentials, before_bindings, before_owned) = store.document_snapshot();
            let updated = store
                .update_with_totp(id, name.clone(), kind, clear_key_passphrase, totp)
                .map_err(cred_error)?;
            // C1：立即将更新后的 name/kind/totp 同步到内存 index，
            // 使 credentials_list / totp_preview_code / connection_test 无需重新解锁即可见。
            if let Some(entry) = index.iter_mut().find(|c| c.id == id) {
                entry.name = updated.name;
                entry.kind = updated.kind;
                entry.totp = updated.totp;
            }
            match store.save() {
                Ok(()) => Ok(()),
                Err(save_err) => {
                    match store.restore_document(
                        before_credentials.clone(),
                        before_bindings,
                        before_owned,
                    ) {
                        Ok(()) => {
                            *index = before_credentials;
                            Err(cred_error(save_err))
                        }
                        Err(restore_err) => {
                            rollback_failure = Some((save_err, restore_err));
                            Err(AppError::Store(
                                "credential update rollback failed".into(),
                            ))
                        }
                    }
                }
            }
        };
        if let Some((save_err, restore_err)) = rollback_failure {
            // fail closed：内存不再保证与磁盘一致，锁回槽位并要求重新解锁
            //（磁盘仍是更新前内容，重新解锁即恢复一致）。二次错误必须报告。
            log::error!(
                "credential_update_rollback_failed id={id} save_error={save_err:?} \
                 restore_error={restore_err:?}"
            );
            self.lock_vault_slot_locked(&mut slot);
            return Err(AppError::Store(format!(
                "credential update failed and rollback failed; re-unlock the vault ({save_err}; {restore_err})"
            )));
        }
        result?;
        // 结构化审计：凭证更新（含共享凭证整体更新）的 id、旧/新名称、
        // 影响主机数与时间（epoch 毫秒）。秘密永不入日志。
        let at_unix_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        log::info!(
            "credential_update id={id} old_name={old_name:?} new_name={name:?} \
             affected_hosts={affected_hosts} at_unix_ms={at_unix_ms}"
        );
        Ok(())
    }

    /// 按 id 删除凭证并落盘；id 不存在为无操作。返回是否实际删除。
    /// 落盘失败时回滚内存。
    ///
    /// 仅供“新建凭证失败回滚”等零引用场景（R1 minor 加固）：持凭证生命周期
    /// 写锁并先核对引用数，被任一主机引用时拒绝（必须走
    /// [`Self::vault_delete_with_cleanup`]）。写锁同时阻止并发书签 upsert
    /// 在校验后写回旧 id。
    pub fn vault_delete(&self, id: uuid::Uuid) -> Result<bool, AppError> {
        let _gate = self
            .credential_reference_gate
            .write()
            .expect("credential gate poisoned");
        let referenced = self
            .bookmarks
            .list()
            .iter()
            .filter(|b| b.credential_id == Some(id))
            .count();
        if referenced > 0 {
            return Err(AppError::Store(format!(
                "credential {id} is referenced by {referenced} bookmark(s); use delete_with_cleanup"
            )));
        }
        let mut slot = self.vault.lock().expect("vault slot poisoned");
        let outcome = {
            let VaultSlot::Unlocked { store, index } = &mut *slot else {
                return Err(vault_locked_error());
            };
            Self::delete_credential_locked(store, index, id)
        };
        match outcome {
            DeleteOutcome::Ok(removed) => Ok(removed),
            DeleteOutcome::Err(e) => Err(e),
            DeleteOutcome::RollbackFailed { save_err, restore_err } => {
                log::error!(
                    "credential_delete_rollback_failed id={id} save_error={save_err:?} restore_error={restore_err:?}"
                );
                self.lock_vault_slot_locked(&mut slot);
                Err(AppError::Store(format!(
                    "credential delete failed and rollback failed; re-unlock the vault ({save_err}; {restore_err})"
                )))
            }
        }
    }

    /// 书签写入的凭证引用与目标守卫校验（R1 C1/C2 + SEC-1 §8.4/F-10 后端最终防线）：
    /// 取凭证生命周期读锁（与删除写锁互斥），锁序严格为 `gate.read -> vault`，
    /// 校验完成后释放锁再写书签。
    ///
    /// - 引用的凭证必须在已解锁凭证索引中存在；
    /// - host-owned 但缺失绑定（marker-only）→ `credential_binding_missing:`；
    /// - 跨 owner 引用 → `credential_owner_mismatch:`；
    /// - 引用自身 owner 绑定时：
    ///   - `Confirmed` 且目标一致 → 允许；
    ///   - `Confirmed` 且目标变化 → `target_change_requires_confirmation:`；
    ///   - `LegacyUnconfirmed`（含同目标保存/轻量元数据）→ `credential_binding_unconfirmed:`；
    ///   - `missing` → `credential_binding_missing:`；
    /// - 不引用 `binding.credential_id`（切换走/未引用）→ 允许。
    pub fn upsert_bookmark_validated(&self, bookmark: Bookmark) -> Result<(), AppError> {
        validate_tunnel_rules(&bookmark.tunnels).map_err(AppError::Store)?;
        let _gate = self
            .credential_reference_gate
            .read()
            .expect("credential gate poisoned");
        {
            let slot = self.vault.lock().expect("vault slot poisoned");
            if let Some(credential_id) = bookmark.credential_id {
                let VaultSlot::Unlocked { store, index } = &*slot else {
                    return Err(vault_locked_error());
                };
                if !index.iter().any(|c| c.id == credential_id) {
                    return Err(AppError::Store(format!(
                        "credential not found: {credential_id}"
                    )));
                }
                if store.is_host_owned(credential_id) && store.binding_of(credential_id).is_none() {
                    return Err(AppError::CredentialUse(
                        CredentialUseDenial::BindingMissing {
                            credential_id,
                            reason: BindingMissingReason::RecordMissing,
                        },
                    ));
                }
                if let Some(owner) = store.owner_of(credential_id)
                    && owner != bookmark.id
                {
                    return Err(AppError::CredentialUse(
                        CredentialUseDenial::OwnerMismatch {
                            credential_id,
                            owner,
                        },
                    ));
                }
            }
            if let VaultSlot::Unlocked { store, .. } = &*slot
                && let Some((bound_credential_id, binding)) =
                    store.binding_for_owner(bookmark.id)
                && bookmark.credential_id == Some(bound_credential_id)
            {
                match (binding.state, binding.target.as_ref()) {
                    (HostBindingState::Confirmed, Some(bound_target)) => {
                        if bound_target.validate().is_err()
                            || !bound_target.matches_parts(
                                &bookmark.host,
                                bookmark.port,
                                &bookmark.username,
                            )
                        {
                            return Err(AppError::CredentialUse(
                                CredentialUseDenial::TargetChangeRequiresConfirmation {
                                    credential_id: bound_credential_id,
                                    bookmark_id: bookmark.id,
                                },
                            ));
                        }
                    }
                    (HostBindingState::LegacyUnconfirmed, _) => {
                        return Err(AppError::CredentialUse(
                            CredentialUseDenial::BindingUnconfirmed {
                                credential_id: bound_credential_id,
                            },
                        ));
                    }
                    (HostBindingState::Confirmed, None) => {
                        return Err(AppError::CredentialUse(
                            CredentialUseDenial::BindingMissing {
                                credential_id: bound_credential_id,
                                reason: BindingMissingReason::RecordMissing,
                            },
                        ));
                    }
                }
            }
        }
        self.bookmarks.upsert(bookmark).map_err(store_error)
    }

    /// 守卫版书签写入（SEC-1 §8.3 完整授权矩阵，F-13 / I-3 / I-4）。
    ///
    /// - Stage 1（持 `gate.read -> vault`，读取快照后立刻释放所有锁）：
    ///   - 未解锁 → `credential vault is locked`；
    ///   - `target.validate()` / 凭证引用 / owner / marker-only 预检失败 → 不弹框拒绝；
    ///   - 无绑定或切换走不引用旧绑定 → 直接走普通 `upsert_bookmark_validated`（不弹框）；
    ///   - 引用自身绑定且 `Confirmed && binding.target == new_target` → 崩溃恢复/同目标保存免弹；
    ///   - `LegacyUnconfirmed` 或 `Confirmed && binding.target != new_target` → 构造确认请求。
    /// - Stage 2（无锁）：经 `ConfirmationService::confirm_async` 调原生确认，完整映射错误码。
    /// - Stage 3（重新持 `gate.write -> vault`）：TOCTOU 复核绑定与书签快照，变化即 `target_confirmation_stale:`。
    /// - Stage 4（绑定先落盘、书签后写）：直接调 `BookmarkStore::upsert`（防递归死锁），
    ///   书签失败时完整快照回滚绑定（回滚失败按契约上报 `target_binding_recovery_incomplete:`）。
    pub async fn bookmarks_upsert_confirmed_target(
        &self,
        bookmark: Bookmark,
    ) -> Result<(), AppError> {
        // Stage 1: 预检并采集快照，严格在弹窗前释放所有锁。
        let pending_confirm = {
            let _gate = self
                .credential_reference_gate
                .read()
                .expect("credential gate poisoned");
            let slot = self.vault.lock().expect("vault slot poisoned");
            let VaultSlot::Unlocked { store, index } = &*slot else {
                return Err(vault_locked_error());
            };
            let new_target = CredentialTarget::from_bookmark(&bookmark)
                .map_err(|e| AppError::Store(format!("invalid target: {e}")))?;
            // M2b：在 Stage 1（弹出 Win32 目标确认框之前）先校验隧道规则。
            validate_tunnel_rules(&bookmark.tunnels).map_err(AppError::Store)?;
            if let Some(credential_id) = bookmark.credential_id {
                if !index.iter().any(|c| c.id == credential_id) {
                    return Err(AppError::Store(format!(
                        "credential not found: {credential_id}"
                    )));
                }
                if store.is_host_owned(credential_id) && store.binding_of(credential_id).is_none() {
                    return Err(AppError::CredentialUse(
                        CredentialUseDenial::BindingMissing {
                            credential_id,
                            reason: BindingMissingReason::RecordMissing,
                        },
                    ));
                }
                if let Some(owner) = store.owner_of(credential_id)
                    && owner != bookmark.id
                {
                    return Err(AppError::CredentialUse(
                        CredentialUseDenial::OwnerMismatch {
                            credential_id,
                            owner,
                        },
                    ));
                }
            }
            match store.binding_for_owner(bookmark.id) {
                None => None,
                Some((bound_credential_id, _))
                    if bookmark.credential_id != Some(bound_credential_id) =>
                {
                    None
                }
                Some((bound_credential_id, binding)) => match (binding.state, binding.target.clone()) {
                    (HostBindingState::Confirmed, Some(ref bound_target))
                        if *bound_target == new_target =>
                    {
                        // 崩溃恢复 / 同目标保存：无需弹框。
                        None
                    }
                    (HostBindingState::Confirmed, None) => {
                        return Err(AppError::CredentialUse(
                            CredentialUseDenial::BindingMissing {
                                credential_id: bound_credential_id,
                                reason: BindingMissingReason::RecordMissing,
                            },
                        ));
                    }
                    (HostBindingState::Confirmed, Some(old_target)) => {
                        let credential_name = index
                            .iter()
                            .find(|c| c.id == bound_credential_id)
                            .map(|c| c.name.clone())
                            .ok_or_else(|| {
                                AppError::Store(format!(
                                    "credential not found: {bound_credential_id}"
                                ))
                            })?;
                        let prev_bm_snapshot = self
                            .bookmarks
                            .list()
                            .into_iter()
                            .find(|b| b.id == bookmark.id)
                            .map(|b| (b.credential_id, b.host, b.port, b.username));
                        Some((
                            bound_credential_id,
                            binding,
                            prev_bm_snapshot,
                            TargetConfirmationRequest {
                                action: TargetConfirmationAction::Rebind,
                                credential_id: bound_credential_id,
                                credential_name,
                                owner_bookmark_id: bookmark.id,
                                old_target: Some(old_target),
                                new_target: new_target.clone(),
                            },
                            new_target,
                        ))
                    }
                    (HostBindingState::LegacyUnconfirmed, _) => {
                        let credential_name = index
                            .iter()
                            .find(|c| c.id == bound_credential_id)
                            .map(|c| c.name.clone())
                            .ok_or_else(|| {
                                AppError::Store(format!(
                                    "credential not found: {bound_credential_id}"
                                ))
                            })?;
                        let prev_bm_snapshot = self
                            .bookmarks
                            .list()
                            .into_iter()
                            .find(|b| b.id == bookmark.id)
                            .map(|b| (b.credential_id, b.host, b.port, b.username));
                        Some((
                            bound_credential_id,
                            binding,
                            prev_bm_snapshot,
                            TargetConfirmationRequest {
                                action: TargetConfirmationAction::ConfirmLegacy,
                                credential_id: bound_credential_id,
                                credential_name,
                                owner_bookmark_id: bookmark.id,
                                old_target: None,
                                new_target: new_target.clone(),
                            },
                            new_target,
                        ))
                    }
                },
            }
        };

        // 无绑定 / 切换走 / 已确认同目标：走普通守卫 upsert（不弹框）。
        let Some((cred_id, expected_binding, prev_bm_snapshot, request, new_target)) =
            pending_confirm
        else {
            return self.upsert_bookmark_validated(bookmark);
        };

        let audit_action = match request.action {
            TargetConfirmationAction::Rebind => TargetBindingAuditAction::Rebind,
            TargetConfirmationAction::ConfirmLegacy => TargetBindingAuditAction::ConfirmLegacy,
            TargetConfirmationAction::ConvertShared => TargetBindingAuditAction::Convert,
        };
        let target_changed = match &request.old_target {
            Some(old) => old != &new_target,
            None => prev_bm_snapshot.as_ref().is_some_and(|(_, h, p, u)| {
                !new_target.matches_parts(h, *p, u)
            }),
        };

        // Stage 2: 锁已全部释放；调用异步原生确认（不阻塞执行器、不持锁弹窗）。
        let confirmation = self.confirmation();
        let outcome = confirmation.confirm_async(request).await;
        if outcome != TargetConfirmationOutcome::Accepted {
            let (denial, audit_result) = map_confirmation_outcome(outcome);
            log_target_binding_audit(
                audit_action,
                audit_result,
                cred_id,
                bookmark.id,
                target_changed,
                now_unix_millis(),
            );
            return Err(AppError::CredentialUse(denial));
        }

        // Stage 3 & Stage 4: 重新获取 gate.write -> vault，TOCTOU 复核后“绑定先落盘、书签后写”。
        // R-LOCK-4 / TOCTOU：Win32 MessageBoxW 在途期间若用户手动锁定，返回后拒绝写盘。
        self.ensure_unlocked()?;
        let _gate = self
            .credential_reference_gate
            .write()
            .expect("credential gate poisoned");
        let mut slot = self.vault.lock().expect("vault slot poisoned");
        let mut force_lock = false;
        let outcome_res: Result<(), AppError> = (|| {
            self.ensure_unlocked()?;
            let VaultSlot::Unlocked { store, index } = &*slot else {
                log_target_binding_audit(
                    audit_action,
                    TargetBindingAuditResult::Stale,
                    cred_id,
                    bookmark.id,
                    target_changed,
                    now_unix_millis(),
                );
                return Err(AppError::CredentialUse(
                    CredentialUseDenial::TargetConfirmationStale,
                ));
            };
            if bookmark.credential_id != Some(cred_id)
                || !index.iter().any(|c| c.id == cred_id)
                || !store.is_host_owned(cred_id)
            {
                log_target_binding_audit(
                    audit_action,
                    TargetBindingAuditResult::Stale,
                    cred_id,
                    bookmark.id,
                    target_changed,
                    now_unix_millis(),
                );
                return Err(AppError::CredentialUse(
                    CredentialUseDenial::TargetConfirmationStale,
                ));
            }
            let current_binding = store.binding_for_owner(bookmark.id);
            if current_binding != Some((cred_id, expected_binding.clone())) {
                log_target_binding_audit(
                    audit_action,
                    TargetBindingAuditResult::Stale,
                    cred_id,
                    bookmark.id,
                    target_changed,
                    now_unix_millis(),
                );
                return Err(AppError::CredentialUse(
                    CredentialUseDenial::TargetConfirmationStale,
                ));
            }
            let current_bm_snapshot = self
                .bookmarks
                .list()
                .into_iter()
                .find(|b| b.id == bookmark.id)
                .map(|b| (b.credential_id, b.host, b.port, b.username));
            if current_bm_snapshot != prev_bm_snapshot {
                log_target_binding_audit(
                    audit_action,
                    TargetBindingAuditResult::Stale,
                    cred_id,
                    bookmark.id,
                    target_changed,
                    now_unix_millis(),
                );
                return Err(AppError::CredentialUse(
                    CredentialUseDenial::TargetConfirmationStale,
                ));
            }

            // Stage 4a: 保存完整快照，绑定先持久化。
            let (before_credentials, before_bindings, before_owned) = store.document_snapshot();
            let at = now_unix_millis();
            let mutate_res = match expected_binding.state {
                HostBindingState::Confirmed => {
                    store.rebind_target(cred_id, bookmark.id, new_target.clone(), Some(at))
                }
                HostBindingState::LegacyUnconfirmed => {
                    store.confirm_legacy_binding(cred_id, bookmark.id, new_target.clone(), Some(at))
                }
            };
            if let Err(e) = mutate_res {
                log_target_binding_audit(
                    audit_action,
                    TargetBindingAuditResult::Failed,
                    cred_id,
                    bookmark.id,
                    target_changed,
                    at,
                );
                return Err(cred_error(e));
            }
            if let Err(save_err) = store.save() {
                log::error!("target_binding_save_failed credential_id={cred_id} error={save_err:?}");
                let restore_res = if injected_restore_failure() {
                    Err(CredError::Io(std::io::Error::other(
                        "injected restore_document failure",
                    )))
                } else {
                    store.restore_document(before_credentials, before_bindings, before_owned)
                };
                if let Err(restore_err) = restore_res {
                    log::error!(
                        "target_binding_restore_failed credential_id={cred_id} error={restore_err:?}"
                    );
                    force_lock = true;
                }
                log_target_binding_audit(
                    audit_action,
                    TargetBindingAuditResult::Failed,
                    cred_id,
                    bookmark.id,
                    target_changed,
                    at,
                );
                return Err(AppError::CredentialUse(
                    CredentialUseDenial::TargetBindingSaveFailed,
                ));
            }
            record_confirmed_upsert_step("binding_saved");

            // Stage 4b: 持 gate.write 直接调用 BookmarkStore::upsert（绝不递归调用 upsert_bookmark_validated）。
            let bm_res = if injected_confirmed_upsert_bookmark_fail() {
                Err(StoreError::Io(std::io::Error::other(
                    "injected bookmark upsert failure",
                )))
            } else {
                self.bookmarks.upsert(bookmark.clone())
            };
            if let Err(bm_err) = bm_res {
                log::error!(
                    "target_binding_bookmark_write_failed credential_id={cred_id} bookmark_id={} error={bm_err:?}",
                    bookmark.id
                );
                let restore_res = if injected_restore_failure() {
                    Err(CredError::Io(std::io::Error::other(
                        "injected restore_document failure",
                    )))
                } else {
                    store.restore_document(before_credentials, before_bindings, before_owned)
                };
                if let Err(restore_err) = restore_res {
                    log::error!(
                        "target_binding_rollback_restore_failed credential_id={cred_id} error={restore_err:?}"
                    );
                    force_lock = true;
                    log_target_binding_audit(
                        audit_action,
                        TargetBindingAuditResult::Failed,
                        cred_id,
                        bookmark.id,
                        target_changed,
                        now_unix_millis(),
                    );
                    return Err(AppError::CredentialUse(
                        CredentialUseDenial::TargetBindingRecoveryIncomplete,
                    ));
                }
                let rollback_save_res = if injected_confirmed_upsert_rollback_save_fail() {
                    Err(CredError::Io(std::io::Error::other(
                        "injected rollback save failure",
                    )))
                } else {
                    store.save()
                };
                log_target_binding_audit(
                    audit_action,
                    TargetBindingAuditResult::Failed,
                    cred_id,
                    bookmark.id,
                    target_changed,
                    now_unix_millis(),
                );
                return match rollback_save_res {
                    Ok(()) => Err(AppError::CredentialUse(
                        CredentialUseDenial::TargetBindingNotApplied,
                    )),
                    Err(rollback_save_err) => {
                        log::error!(
                            "target_binding_rollback_save_failed credential_id={cred_id} error={rollback_save_err:?}"
                        );
                        force_lock = true;
                        Err(AppError::CredentialUse(
                            CredentialUseDenial::TargetBindingRecoveryIncomplete,
                        ))
                    }
                };
            }
            record_confirmed_upsert_step("bookmark_saved");
            log_target_binding_audit(
                audit_action,
                TargetBindingAuditResult::Ok,
                cred_id,
                bookmark.id,
                target_changed,
                now_unix_millis(),
            );
            Ok(())
        })();
        if force_lock {
            self.lock_vault_slot_locked(&mut slot);
        }
        outcome_res
    }

    /// 持凭证库锁的删除实现（[`Self::vault_delete`] 与
    /// [`Self::vault_delete_with_cleanup`] 共用）：store 与索引同步删除，
    /// 落盘失败按完整快照回滚两者。调用方必须已持有 `VaultSlot::Unlocked`。
    fn delete_credential_locked(
        store: &CredentialStore,
        index: &mut Vec<Credential>,
        id: uuid::Uuid,
    ) -> DeleteOutcome {
        // 完整快照：保存失败时按原样恢复凭证、绑定与 host_owned 标记。
        let (before_credentials, before_bindings, before_owned) = store.document_snapshot();
        let before_index = index.clone();
        let removed_store = match store.delete(id) {
            Ok(removed) => removed,
            Err(e) => return DeleteOutcome::Err(cred_error(e)),
        };
        let removed_index = index.iter().position(|c| c.id == id).map(|i| index.remove(i));
        let removed = removed_store || removed_index.is_some();
        if let Err(save_err) = store.save() {
            return match store.restore_document(
                before_credentials,
                before_bindings,
                before_owned,
            ) {
                Ok(()) => {
                    *index = before_index;
                    DeleteOutcome::Err(cred_error(save_err))
                }
                Err(restore_err) => DeleteOutcome::RollbackFailed {
                    save_err,
                    restore_err,
                },
            };
        }
        DeleteOutcome::Ok(removed)
    }

    /// 删除凭证（含书签引用清理，S2）：**先**重写书签解除全部引用并落盘，
    /// **后**删除凭证。全程持有凭证库锁（书签文档锁只在此处内层获取，
    /// 其他路径无“书签锁 → 凭证锁”的嵌套，故无死锁），并发删除串行化：
    /// 后者看到引用已空、凭证已不存在，返回 `removed=false` 而非重复副作用。
    /// 两步失败通过 [`CredentialDeleteResult::status`] 返回明确恢复状态。
    ///
    /// - 清引用失败：书签原子写已回滚、凭证未动（`ReferencesNotCleared`）；
    /// - 删凭证失败：引用已解除，凭证回滚保留为未使用（`ReferencesClearedDeleteFailed`），
    ///   用户可直接重试删除；
    /// - 凭证库未解锁时直接拒绝（不改写书签）。
    pub fn vault_delete_with_cleanup(
        &self,
        id: uuid::Uuid,
    ) -> Result<CredentialDeleteResult, AppError> {
        // 写锁贯穿两阶段：书签 upsert（读锁 + 存在性校验）与普通删除均无法
        // 在“清引用→删凭证”之间插入写回旧 id。
        let _gate = self
            .credential_reference_gate
            .write()
            .expect("credential gate poisoned");
        let mut slot = self.vault.lock().expect("vault slot poisoned");
        let VaultSlot::Unlocked { store, index } = &mut *slot else {
            return Err(vault_locked_error());
        };
        // H2：host-owned 凭证随主机管理，用户管理面不提供独立删除
        //（否则会留下仍引用该凭证的主机）；由主机删除路径统一清理。
        if store.is_host_owned(id) {
            return Err(AppError::Store(format!(
                "credential {id} is host-owned; delete its host to remove it"
            )));
        }
        let cleared_bookmarks = match self.bookmarks.clear_credential(id) {
            Ok(cleared) => cleared,
            Err(e) => {
                let error = e.to_string();
                log::info!(
                    "credential_delete_cleanup id={id} status=references_not_cleared cleared=0 error={error:?}"
                );
                return Ok(CredentialDeleteResult {
                    removed: false,
                    cleared_bookmarks: 0,
                    status: CredentialDeleteStatus::ReferencesNotCleared,
                    error: Some(error),
                });
            }
        };
        match Self::delete_credential_locked(store, index, id) {
            DeleteOutcome::Ok(removed) => {
                log::info!(
                    "credential_delete_cleanup id={id} status=deleted removed={removed} cleared={cleared_bookmarks}"
                );
                Ok(CredentialDeleteResult {
                    removed,
                    cleared_bookmarks,
                    status: CredentialDeleteStatus::Deleted,
                    error: None,
                })
            }
            DeleteOutcome::Err(e) => {
                let error = e.to_string();
                log::info!(
                    "credential_delete_cleanup id={id} status=references_cleared_delete_failed \
                     cleared={cleared_bookmarks} error={error:?}"
                );
                Ok(CredentialDeleteResult {
                    removed: false,
                    cleared_bookmarks,
                    status: CredentialDeleteStatus::ReferencesClearedDeleteFailed,
                    error: Some(error),
                })
            }
            DeleteOutcome::RollbackFailed { save_err, restore_err } => {
                log::error!(
                    "credential_delete_cleanup_rollback_failed id={id} save_error={save_err:?} restore_error={restore_err:?}"
                );
                self.lock_vault_slot_locked(&mut slot);
                Err(AppError::Store(format!(
                    "credential delete failed and rollback failed; re-unlock the vault ({save_err}; {restore_err})"
                )))
            }
        }
    }

    /// 凭证列表（summary 形态，**不含任何秘密字段**——秘密永不回传前端）。
    /// H2：每条按 store 的 host_bindings 标注 scope 与 owner；旧库无绑定时
    /// 全部为 shared。
    pub fn vault_list(&self) -> Result<Vec<CredentialSummary>, AppError> {
        let slot = self.vault.lock().expect("vault slot poisoned");
        let VaultSlot::Unlocked { store, index } = &*slot else {
            return Err(vault_locked_error());
        };
        let bindings = store.bindings_snapshot();
        let host_owned = store.host_owned_snapshot();
        Ok(index
            .iter()
            .map(|c| {
                let binding = bindings.get(&c.id);
                let is_owned = binding.is_some() || host_owned.contains(&c.id);
                summary_of(c, binding, is_owned)
            })
            .collect())
    }

    /// 显式孤儿 host-owned 绑定清理入口（G1：不再由解锁自动调用）。
    ///
    /// 仅处理“带绑定”的条目（host-owned）：**没有任何书签**引用该凭证时
    ///（owner 书签不存在或已改绑，且无其他书签引用），凭证与绑定一并删除；
    /// 任一其他书签仍旁路引用该凭证时保留并 warn——删除会让该引用悬空。
    /// 共享凭证（无绑定）永不触碰。绑定指向不存在凭证的残缺记录没有秘密
    /// 可清，保持原样。
    ///
    /// 调用方必须持 `credential_reference_gate` 写锁 + vault 槽位锁。先快照
    /// 凭证、绑定与 `host_owned` 标记，删除后一次保存；保存失败按完整快照回滚。
    /// 若 `restore_document` 本身失败，返回 [`OrphanCleanupError::RollbackFailed`]，
    /// 由持有槽位与 `AppState` 的调用方锁回 `VaultSlot::Locked` 并清空 `service`。
    pub fn cleanup_orphan_host_bindings(
        store: &CredentialStore,
        index: &mut Vec<Credential>,
        bookmarks: &BookmarkStore,
    ) -> Result<usize, OrphanCleanupError> {
        Self::cleanup_orphan_host_bindings_with_backup(store, index, bookmarks, || Ok(None))
    }

    /// [`Self::cleanup_orphan_host_bindings`] 的内部实现：仅在确认存在无引用孤儿
    /// 即将删除时调用 `backup_before_write`（空孤儿 no-op 不写备份；备份失败中止
    /// 且原库与内存不变）。
    fn cleanup_orphan_host_bindings_with_backup<B>(
        store: &CredentialStore,
        index: &mut Vec<Credential>,
        bookmarks: &BookmarkStore,
        backup_before_write: B,
    ) -> Result<usize, OrphanCleanupError>
    where
        B: FnOnce() -> Result<Option<String>, AppError>,
    {
        let bindings = store.bindings_snapshot();
        if bindings.is_empty() {
            return Ok(0);
        }
        let (before_credentials, before_bindings, before_owned) = store.document_snapshot();
        let before_index = index.clone();
        let listed = bookmarks.list();
        let mut to_remove: Vec<(uuid::Uuid, uuid::Uuid)> = Vec::new();
        for (credential_id, binding) in bindings {
            let owner = binding.owner_bookmark_id;
            if !before_credentials.iter().any(|c| c.id == credential_id) {
                continue;
            }
            // 数据安全：只要任一 bookmarks 引用该凭证就跳过清理。owner 正确
            // 引用是正常绑定；owner 已删除/改绑但其他书签仍引用（历史旁路
            // 引用、外部写入）时删除会让该引用指向不存在的凭证，故保留并告警。
            let referenced_by: Vec<uuid::Uuid> = listed
                .iter()
                .filter(|b| b.credential_id == Some(credential_id))
                .map(|b| b.id)
                .collect();
            if !referenced_by.is_empty() {
                if !referenced_by.contains(&owner) {
                    log::warn!(
                        "vault_unlock orphan_host_owned_kept id={credential_id} owner={owner} \
                         referenced_by={referenced_by:?} reason=bypass_reference"
                    );
                }
                continue;
            }
            to_remove.push((credential_id, owner));
        }
        if to_remove.is_empty() {
            return Ok(0);
        }
        let backup_name = backup_before_write().map_err(OrphanCleanupError::Failed)?;
        let mut removed: Vec<(uuid::Uuid, uuid::Uuid)> = Vec::with_capacity(to_remove.len());
        for (credential_id, owner) in to_remove {
            if let Err(e) = store.delete(credential_id) {
                if let Err(restore_err) =
                    store.restore_document(before_credentials, before_bindings, before_owned)
                {
                    log::error!(
                        "vault_unlock_orphan_delete_rollback_failed error={e:?} restore_error={restore_err:?}"
                    );
                    return Err(OrphanCleanupError::RollbackFailed {
                        save_err: e,
                        restore_err,
                    });
                }
                *index = before_index;
                return Err(OrphanCleanupError::Failed(cred_error(e)));
            }
            index.retain(|c| c.id != credential_id);
            removed.push((credential_id, owner));
        }
        if let Err(save_err) = store.save() {
            if let Err(restore_err) = store.restore_document(
                before_credentials,
                before_bindings,
                before_owned,
            ) {
                log::error!(
                    "vault_unlock_orphan_rollback_failed save_error={save_err:?} restore_error={restore_err:?}"
                );
                return Err(OrphanCleanupError::RollbackFailed {
                    save_err,
                    restore_err,
                });
            }
            *index = before_index;
            return Err(OrphanCleanupError::Failed(cred_error(save_err)));
        }
        for (credential_id, owner) in &removed {
            log::info!(
                "vault_unlock orphan_host_owned_removed id={credential_id} owner={owner} backup={}",
                backup_name.as_deref().unwrap_or("none")
            );
        }
        Ok(removed.len())
    }

    /// 孤儿 host-owned 清理的锁回封装：持 `gate.write -> vault` 调用
    /// [`Self::cleanup_orphan_host_bindings_with_backup`]；仅在确认存在无引用孤儿
    /// 即将删除时写前创建 `vault.json.bak-orphan-<unix_ms>[-<n>]` 备份（备份失败
    /// 立即中止且原库不变）；若回滚本身失败则锁回 `VaultSlot::Locked` 并清空
    /// `service`（fail closed）。
    pub fn vault_cleanup_orphan_host_bindings(&self) -> Result<usize, AppError> {
        self.vault_cleanup_orphan_host_bindings_with(|| {
            let vault_path = self.data_dir.join("vault.json");
            let backup_bytes = std::fs::read(&vault_path)?;
            let unix_ms = now_unix_millis() as u128;
            let name = write_prefixed_backup_new(
                &self.data_dir,
                "vault.json.bak-orphan-",
                unix_ms,
                &backup_bytes,
            )?;
            Ok(Some(name))
        })
    }

    /// [`Self::vault_cleanup_orphan_host_bindings`] 内部实现（供测试注入写前备份钩子）。
    fn vault_cleanup_orphan_host_bindings_with<B>(
        &self,
        backup_before_write: B,
    ) -> Result<usize, AppError>
    where
        B: FnOnce() -> Result<Option<String>, AppError>,
    {
        let _gate = self
            .credential_reference_gate
            .write()
            .expect("credential gate poisoned");
        let mut slot = self.vault.lock().expect("vault slot poisoned");
        let outcome = {
            let VaultSlot::Unlocked { store, index } = &mut *slot else {
                return Err(vault_locked_error());
            };
            Self::cleanup_orphan_host_bindings_with_backup(
                store,
                index,
                &self.bookmarks,
                backup_before_write,
            )
        };
        match outcome {
            Ok(removed) => Ok(removed),
            Err(OrphanCleanupError::Failed(e)) => Err(e),
            Err(OrphanCleanupError::RollbackFailed {
                save_err,
                restore_err,
            }) => {
                self.lock_vault_slot_locked(&mut slot);
                Err(AppError::Store(format!(
                    "orphan cleanup failed and rollback failed; re-unlock the vault ({save_err}; {restore_err})"
                )))
            }
        }
    }

    /// 把既有共享凭证转为 host-owned（H2 / SEC-1 §8.2、M-T2-7 三阶段 + 原生确认）：
    ///
    /// - Stage 1（持 `gate.read -> vault`，读取快照后立刻释放锁）：
    ///   1. 先校验 `is_host_owned`/`binding_of(id)`：
    ///      - marker-only → `credential_binding_missing:`；
    ///      - 已绑定其他 owner → `credential_owner_mismatch:`；
    ///      - 已绑定同一 owner 且 `Confirmed` → 幂等返回 summary，不弹框；
    ///      - 已绑定同一 owner 且 `LegacyUnconfirmed` → 走 `ConfirmLegacy` 确认流程（不被
    ///        `credential_for_owner(owner).is_none()` 误挡）；
    ///   2. 未绑定时校验 `store.credential_for_owner(owner_bookmark_id).is_none()`（否则
    ///      前置报 `host_owner_taken:`，避免弹完框才失败）；
    ///   3. 校验 owner 书签存在、`credential_id == Some(id)`、引用数 == 1、目标合法。
    /// - Stage 2（无锁）：经 `ConfirmationService::confirm_async` 调原生确认，完整映射错误码。
    /// - Stage 3（重新持 `gate.write -> vault`）：TOCTOU 复核；变化即 `target_confirmation_stale:`。
    /// - Stage 4：保存前取 `document_snapshot()`，调用 `convert_to_host` / `confirm_legacy_binding`
    ///   并落盘；保存失败完整快照回滚（若回滚失败则锁回 `VaultSlot::Locked` 并清空 `service`）。
    pub async fn vault_convert_to_host(
        &self,
        id: uuid::Uuid,
        owner_bookmark_id: uuid::Uuid,
    ) -> Result<CredentialSummary, AppError> {
        // Stage 1: 预检与快照（严格释放锁后再弹原生确认）。
        let (credential, target, is_legacy_confirm) = {
            let _gate = self
                .credential_reference_gate
                .read()
                .expect("credential gate poisoned");
            let slot = self.vault.lock().expect("vault slot poisoned");
            let VaultSlot::Unlocked { store, index } = &*slot else {
                return Err(vault_locked_error());
            };
            let credential = index
                .iter()
                .find(|c| c.id == id)
                .cloned()
                .ok_or_else(|| AppError::Store(format!("credential {id} not found")))?;

            // 先检查凭证自身绑定状态，防止 LegacyUnconfirmed 同 owner 被 credential_for_owner 误挡。
            if store.is_host_owned(id) && store.binding_of(id).is_none() {
                return Err(AppError::CredentialUse(
                    CredentialUseDenial::BindingMissing {
                        credential_id: id,
                        reason: BindingMissingReason::RecordMissing,
                    },
                ));
            }
            let is_legacy_confirm = if let Some(existing_binding) = store.binding_of(id) {
                if existing_binding.owner_bookmark_id != owner_bookmark_id {
                    return Err(AppError::CredentialUse(
                        CredentialUseDenial::OwnerMismatch {
                            credential_id: id,
                            owner: existing_binding.owner_bookmark_id,
                        },
                    ));
                }
                if existing_binding.state == HostBindingState::Confirmed {
                    // 幂等：同一 owner 已确认，不弹框直接返回。
                    return Ok(summary_of(&credential, Some(&existing_binding), true));
                }
                true
            } else {
                // M-T2-7: 仅对未绑定共享凭证校验 owner 未被其他凭证占用（弹框前拦截）。
                if store.credential_for_owner(owner_bookmark_id).is_some() {
                    return Err(AppError::Store(format!(
                        "host_owner_taken: bookmark {owner_bookmark_id} already owns a credential"
                    )));
                }
                false
            };

            let bookmarks = self.bookmarks.list();
            let owner_bookmark = bookmarks
                .iter()
                .find(|b| b.id == owner_bookmark_id)
                .ok_or_else(|| AppError::Store(format!("bookmark {owner_bookmark_id} not found")))?;
            if owner_bookmark.credential_id != Some(id) {
                return Err(AppError::Store(format!(
                    "credential {id} is not bound to bookmark {owner_bookmark_id}"
                )));
            }
            let reference_count = bookmarks
                .iter()
                .filter(|b| b.credential_id == Some(id))
                .count();
            if reference_count != 1 {
                return Err(AppError::Store(format!(
                    "credential {id} is referenced by {reference_count} bookmark(s); \
                     host-owned conversion requires exactly 1"
                )));
            }
            let target = CredentialTarget::from_bookmark(owner_bookmark)
                .map_err(|e| AppError::Store(format!("invalid target: {e}")))?;
            (credential, target, is_legacy_confirm)
        };

        let (confirm_action, audit_action) = if is_legacy_confirm {
            (
                TargetConfirmationAction::ConfirmLegacy,
                TargetBindingAuditAction::ConfirmLegacy,
            )
        } else {
            (
                TargetConfirmationAction::ConvertShared,
                TargetBindingAuditAction::Convert,
            )
        };

        // Stage 2: 无锁调用异步原生确认。
        let request = TargetConfirmationRequest {
            action: confirm_action,
            credential_id: id,
            credential_name: credential.name.clone(),
            owner_bookmark_id,
            old_target: None,
            new_target: target.clone(),
        };
        let confirmation = self.confirmation();
        let outcome = confirmation.confirm_async(request).await;
        if outcome != TargetConfirmationOutcome::Accepted {
            let (denial, audit_result) = map_confirmation_outcome(outcome);
            log_target_binding_audit(
                audit_action,
                audit_result,
                id,
                owner_bookmark_id,
                false,
                now_unix_millis(),
            );
            return Err(AppError::CredentialUse(denial));
        }

        // Stage 3 & Stage 4: 重新加 gate.write -> vault 做 TOCTOU 复核并落盘。
        // R-LOCK-4 / TOCTOU：Win32 MessageBoxW 在途期间若用户手动锁定，返回后拒绝写盘。
        self.ensure_unlocked()?;
        let _gate = self
            .credential_reference_gate
            .write()
            .expect("credential gate poisoned");
        let mut slot = self.vault.lock().expect("vault slot poisoned");
        let mut rollback_failure = None;
        let result: Result<CredentialSummary, AppError> = {
            self.ensure_unlocked()?;
            let VaultSlot::Unlocked { store, index } = &*slot else {
                log_target_binding_audit(
                    audit_action,
                    TargetBindingAuditResult::Stale,
                    id,
                    owner_bookmark_id,
                    false,
                    now_unix_millis(),
                );
                return Err(AppError::CredentialUse(
                    CredentialUseDenial::TargetConfirmationStale,
                ));
            };
            if !index.iter().any(|c| c.id == id) {
                log_target_binding_audit(
                    audit_action,
                    TargetBindingAuditResult::Stale,
                    id,
                    owner_bookmark_id,
                    false,
                    now_unix_millis(),
                );
                return Err(AppError::CredentialUse(
                    CredentialUseDenial::TargetConfirmationStale,
                ));
            }
            let state_still_matches = if is_legacy_confirm {
                matches!(
                    store.binding_of(id),
                    Some(b)
                        if b.owner_bookmark_id == owner_bookmark_id
                            && b.state == HostBindingState::LegacyUnconfirmed
                )
            } else {
                !store.is_host_owned(id)
                    && store.binding_of(id).is_none()
                    && store.credential_for_owner(owner_bookmark_id).is_none()
            };
            let bookmarks = self.bookmarks.list();
            let owner_bm = bookmarks.iter().find(|b| b.id == owner_bookmark_id);
            let ref_count = bookmarks
                .iter()
                .filter(|b| b.credential_id == Some(id))
                .count();
            let target_still_matches = owner_bm
                .filter(|b| b.credential_id == Some(id))
                .and_then(|b| CredentialTarget::from_bookmark(b).ok())
                .is_some_and(|t| t == target);
            if !state_still_matches || ref_count != 1 || !target_still_matches {
                log_target_binding_audit(
                    audit_action,
                    TargetBindingAuditResult::Stale,
                    id,
                    owner_bookmark_id,
                    false,
                    now_unix_millis(),
                );
                return Err(AppError::CredentialUse(
                    CredentialUseDenial::TargetConfirmationStale,
                ));
            }

            let (before_credentials, before_bindings, before_owned) = store.document_snapshot();
            let at = now_unix_millis();
            let apply_res = if is_legacy_confirm {
                store.confirm_legacy_binding(id, owner_bookmark_id, target.clone(), Some(at))
            } else {
                store.convert_to_host(id, owner_bookmark_id, target.clone(), Some(at))
            };
            if let Err(e) = apply_res {
                log_target_binding_audit(
                    audit_action,
                    TargetBindingAuditResult::Failed,
                    id,
                    owner_bookmark_id,
                    false,
                    at,
                );
                return Err(cred_error(e));
            }
            let confirmed_binding = HostBinding::confirmed(owner_bookmark_id, target, Some(at))
                .expect("validated target constructs confirmed binding");
            match store.save() {
                Ok(()) => {
                    log_target_binding_audit(
                        audit_action,
                        TargetBindingAuditResult::Ok,
                        id,
                        owner_bookmark_id,
                        false,
                        at,
                    );
                    Ok(summary_of(&credential, Some(&confirmed_binding), true))
                }
                Err(save_err) => {
                    log_target_binding_audit(
                        audit_action,
                        TargetBindingAuditResult::Failed,
                        id,
                        owner_bookmark_id,
                        false,
                        at,
                    );
                    match store.restore_document(
                        before_credentials,
                        before_bindings,
                        before_owned,
                    ) {
                        Ok(()) => Err(cred_error(save_err)),
                        Err(restore_err) => {
                            rollback_failure = Some((save_err, restore_err));
                            Err(AppError::Store("credential convert rollback failed".into()))
                        }
                    }
                }
            }
        };
        if let Some((save_err, restore_err)) = rollback_failure {
            log::error!(
                "credential_convert_rollback_failed id={id} save_error={save_err:?} restore_error={restore_err:?}"
            );
            self.lock_vault_slot_locked(&mut slot);
            return Err(AppError::Store(format!(
                "credential convert failed and rollback failed; re-unlock the vault ({save_err}; {restore_err})"
            )));
        }
        result
    }

    /// 删除某主机的 host-owned 凭证（H2b 删除主机后调用）：按 owner 绑定找到
    /// 凭证，删除凭证 + 索引项 + 绑定 + 标记并落盘。无绑定返回 false。任一书签（不限
    /// owner 自身）仍引用此凭证时拒绝——避免留下悬空引用，先删/解除引用再清理。
    /// 保存失败时按完整快照回滚（若回滚本身失败则锁回 `VaultSlot::Locked` 并清空 `service`）。
    pub fn vault_delete_owned_for_bookmark(
        &self,
        bookmark_id: uuid::Uuid,
    ) -> Result<bool, AppError> {
        let _gate = self
            .credential_reference_gate
            .write()
            .expect("credential gate poisoned");
        let mut slot = self.vault.lock().expect("vault slot poisoned");
        let mut rollback_failure = None;
        let result: Result<bool, AppError> = {
            let VaultSlot::Unlocked { store, index } = &mut *slot else {
                return Err(vault_locked_error());
            };
            let Some(id) = store.credential_for_owner(bookmark_id) else {
                return Ok(false);
            };
            // 引用检查覆盖全部书签：owner 书签之外的旁路引用（直接 upsert 绕过
            // 校验、或历史遗留）同样必须阻止删除，否则会制造悬空 credential_id。
            let referenced = self
                .bookmarks
                .list()
                .iter()
                .filter(|b| b.credential_id == Some(id))
                .count();
            if referenced > 0 {
                return Err(AppError::Store(format!(
                    "host-owned credential is still referenced by {referenced} host(s); \
                     delete or unlink the host(s) first"
                )));
            }
            let (before_credentials, before_bindings, before_owned) = store.document_snapshot();
            let before_index = index.clone();
            store.delete(id).map_err(cred_error)?;
            index.retain(|c| c.id != id);
            match store.save() {
                Ok(()) => Ok(true),
                Err(save_err) => {
                    match store.restore_document(
                        before_credentials,
                        before_bindings,
                        before_owned,
                    ) {
                        Ok(()) => {
                            *index = before_index;
                            Err(cred_error(save_err))
                        }
                        Err(restore_err) => {
                            rollback_failure = Some((save_err, restore_err));
                            Err(AppError::Store(
                                "owned credential delete rollback failed".into(),
                            ))
                        }
                    }
                }
            }
        };
        if let Some((save_err, restore_err)) = rollback_failure {
            log::error!(
                "owned_delete_rollback_failed bookmark_id={bookmark_id} save_error={save_err:?} restore_error={restore_err:?}"
            );
            self.lock_vault_slot_locked(&mut slot);
            return Err(AppError::Store(format!(
                "owned credential delete failed and rollback failed; re-unlock the vault ({save_err}; {restore_err})"
            )));
        }
        result
    }

    /// SEC-1 §8.6 / F-8 只读诊断：返回惰性绑定/标记、marker-only 缺失绑定与孤儿存活绑定。
    /// 锁序严格为 `vault -> bookmarks`；输出仅含 id/name/owner/引用书签 id，不含目标值或秘密。
    pub fn vault_diagnose_bindings(&self) -> Result<VaultBindingDiagnostics, AppError> {
        let (bindings, host_owned, cred_names) = {
            let slot = self.vault.lock().expect("vault slot poisoned");
            let VaultSlot::Unlocked { store, index } = &*slot else {
                return Err(vault_locked_error());
            };
            let names: HashMap<uuid::Uuid, String> =
                index.iter().map(|c| (c.id, c.name.clone())).collect();
            (store.bindings_snapshot(), store.host_owned_snapshot(), names)
        };
        let bookmarks = self.bookmarks.list();
        let bookmark_ids: HashSet<uuid::Uuid> = bookmarks.iter().map(|b| b.id).collect();
        let mut refs_by_cred: HashMap<uuid::Uuid, Vec<uuid::Uuid>> = HashMap::new();
        for bookmark in &bookmarks {
            if let Some(cid) = bookmark.credential_id {
                refs_by_cred.entry(cid).or_default().push(bookmark.id);
            }
        }
        for ids in refs_by_cred.values_mut() {
            ids.sort();
        }

        let mut inert_bindings = Vec::new();
        let mut missing_owned = Vec::new();
        let mut orphan_bindings = Vec::new();

        for (cred_id, binding) in &bindings {
            if !cred_names.contains_key(cred_id) {
                inert_bindings.push(InertBindingDiagnostic {
                    credential_id: *cred_id,
                    owner_bookmark_id: Some(binding.owner_bookmark_id),
                    kind: "inert_binding",
                });
                continue;
            }
            let owner_exists = bookmark_ids.contains(&binding.owner_bookmark_id);
            let referencing_bookmark_ids = refs_by_cred.get(cred_id).cloned().unwrap_or_default();
            if !owner_exists || referencing_bookmark_ids.is_empty() {
                orphan_bindings.push(OrphanBindingDiagnostic {
                    credential_id: *cred_id,
                    owner_bookmark_id: binding.owner_bookmark_id,
                    owner_exists,
                    referencing_bookmark_ids,
                });
            }
        }

        for cred_id in &host_owned {
            if bindings.contains_key(cred_id) {
                continue;
            }
            if let Some(name) = cred_names.get(cred_id) {
                let referencing_bookmark_ids =
                    refs_by_cred.get(cred_id).cloned().unwrap_or_default();
                missing_owned.push(MissingOwnedDiagnostic {
                    credential_id: *cred_id,
                    name: name.clone(),
                    referencing_bookmark_ids,
                });
            } else {
                inert_bindings.push(InertBindingDiagnostic {
                    credential_id: *cred_id,
                    owner_bookmark_id: None,
                    kind: "inert_marker",
                });
            }
        }

        inert_bindings.sort_by_key(|d| (d.kind, d.credential_id));
        missing_owned.sort_by_key(|d| d.credential_id);
        orphan_bindings.sort_by_key(|d| d.credential_id);

        Ok(VaultBindingDiagnostics {
            inert_bindings,
            missing_owned,
            orphan_bindings,
        })
    }

    /// SEC-1 §8.6 / F-8 显式清理惰性绑定/标记：
    /// - `ids` 为空时直接返回 `Ok(0)`（不备份、不写盘）；
    /// - 按 `gate.write -> vault` 加锁，**先全量校验**所有 id 均为 inert
    ///   （不存在于凭证库，且存在于 `host_bindings` 或 `host_owned`）；拒绝任何存活/共享凭证；
    /// - 写前以 `create_new` + `-<n>` 冲突后缀创建 `vault.json.bak-inert-<unix_ms>[-<n>]`
    ///   （失败立即中止）；
    /// - 执行 `remove_inert_bindings` + `save`（失败完整快照回滚；回滚失败锁回 `Locked`）。
    pub fn vault_cleanup_inert_bindings(&self, ids: Vec<uuid::Uuid>) -> Result<usize, AppError> {
        if ids.is_empty() {
            return Ok(0);
        }
        let _gate = self
            .credential_reference_gate
            .write()
            .expect("credential gate poisoned");
        let mut slot = self.vault.lock().expect("vault slot poisoned");
        let mut rollback_failure = None;
        let result: Result<usize, AppError> = {
            let VaultSlot::Unlocked { store, .. } = &mut *slot else {
                return Err(vault_locked_error());
            };
            let (before_credentials, before_bindings, before_owned) = store.document_snapshot();
            for id in &ids {
                if before_credentials.iter().any(|c| c.id == *id) {
                    return Err(AppError::Store(format!(
                        "cannot remove binding for existing credential {id}"
                    )));
                }
                if !before_bindings.contains_key(id) && !before_owned.contains(id) {
                    return Err(AppError::Store(format!(
                        "binding {id} is not an inert record"
                    )));
                }
            }
            let vault_path = self.data_dir.join("vault.json");
            let backup_bytes = std::fs::read(&vault_path)?;
            let unix_ms = now_unix_millis() as u128;
            let backup_name = write_prefixed_backup_new(
                &self.data_dir,
                "vault.json.bak-inert-",
                unix_ms,
                &backup_bytes,
            )?;
            let removed = store.remove_inert_bindings(&ids).map_err(cred_error)?;
            match store.save() {
                Ok(()) => {
                    log::info!(
                        "vault_cleanup_inert_bindings status=ok removed={removed} backup={backup_name}"
                    );
                    Ok(removed)
                }
                Err(save_err) => {
                    match store.restore_document(
                        before_credentials,
                        before_bindings,
                        before_owned,
                    ) {
                        Ok(()) => Err(cred_error(save_err)),
                        Err(restore_err) => {
                            rollback_failure = Some((save_err, restore_err));
                            Err(AppError::Store("inert binding cleanup rollback failed".into()))
                        }
                    }
                }
            }
        };
        if let Some((save_err, restore_err)) = rollback_failure {
            log::error!(
                "vault_cleanup_inert_rollback_failed save_error={save_err:?} restore_error={restore_err:?}"
            );
            self.lock_vault_slot_locked(&mut slot);
            return Err(AppError::Store(format!(
                "inert binding cleanup failed and rollback failed; re-unlock the vault ({save_err}; {restore_err})"
            )));
        }
        result
    }

    /// SEC-1 §8.6 / F-8 显式删除 marker-only 的 `missing` host-owned 凭证：
    /// - 锁序严格为 `gate.write -> vault -> bookmarks`；
    /// - 仅允许凭证存在且 `is_host_owned(id) && binding_of(id).is_none()`；
    /// - 写前以 `create_new` + `-<n>` 冲突后缀创建 `vault.json.bak-missing-<unix_ms>[-<n>]`
    ///   （失败立即中止，书签与凭证库不变）；
    /// - 先清理所有书签引用（失败返回 `ReferencesNotCleared`），再删除凭证与 marker 并 `save`
    ///   （失败完整快照回滚并返回 `ReferencesClearedDeleteFailed`；回滚失败锁回 `Locked`）。
    pub fn vault_delete_missing_owned(
        &self,
        id: uuid::Uuid,
    ) -> Result<CredentialDeleteResult, AppError> {
        self.vault_delete_missing_owned_with(
            id,
            write_prefixed_backup_new,
            |bookmarks, cred_id| bookmarks.clear_credential(cred_id),
            Self::delete_credential_locked,
        )
    }

    /// [`Self::vault_delete_missing_owned`] 内部实现（供测试注入各阶段失败，生产直接委托）。
    fn vault_delete_missing_owned_with<B, C, D>(
        &self,
        id: uuid::Uuid,
        write_backup: B,
        clear_refs: C,
        delete_locked: D,
    ) -> Result<CredentialDeleteResult, AppError>
    where
        B: FnOnce(&Path, &str, u128, &[u8]) -> std::io::Result<String>,
        C: FnOnce(&BookmarkStore, uuid::Uuid) -> Result<usize, StoreError>,
        D: FnOnce(&CredentialStore, &mut Vec<Credential>, uuid::Uuid) -> DeleteOutcome,
    {
        let _gate = self
            .credential_reference_gate
            .write()
            .expect("credential gate poisoned");
        let mut slot = self.vault.lock().expect("vault slot poisoned");
        let VaultSlot::Unlocked { store, index } = &mut *slot else {
            return Err(vault_locked_error());
        };
        if !index.iter().any(|c| c.id == id) {
            return Err(AppError::Store(format!("credential {id} not found")));
        }
        if !store.is_host_owned(id) || store.binding_of(id).is_some() {
            return Err(AppError::Store(format!(
                "credential {id} is not a missing-binding host-owned credential"
            )));
        }
        let vault_path = self.data_dir.join("vault.json");
        let backup_bytes = std::fs::read(&vault_path)?;
        let unix_ms = now_unix_millis() as u128;
        let backup_name = write_backup(
            &self.data_dir,
            "vault.json.bak-missing-",
            unix_ms,
            &backup_bytes,
        )?;
        let cleared_bookmarks = match clear_refs(&self.bookmarks, id) {
            Ok(cleared) => cleared,
            Err(e) => {
                let error = e.to_string();
                log::info!(
                    "vault_delete_missing_owned id={id} status=references_not_cleared cleared=0 backup={backup_name}"
                );
                return Ok(CredentialDeleteResult {
                    removed: false,
                    cleared_bookmarks: 0,
                    status: CredentialDeleteStatus::ReferencesNotCleared,
                    error: Some(error),
                });
            }
        };
        match delete_locked(store, index, id) {
            DeleteOutcome::Ok(removed) => {
                log::info!(
                    "vault_delete_missing_owned id={id} status=deleted removed={removed} cleared={cleared_bookmarks} backup={backup_name}"
                );
                Ok(CredentialDeleteResult {
                    removed,
                    cleared_bookmarks,
                    status: CredentialDeleteStatus::Deleted,
                    error: None,
                })
            }
            DeleteOutcome::Err(e) => {
                let error = e.to_string();
                log::info!(
                    "vault_delete_missing_owned id={id} status=references_cleared_delete_failed cleared={cleared_bookmarks} backup={backup_name}"
                );
                Ok(CredentialDeleteResult {
                    removed: false,
                    cleared_bookmarks,
                    status: CredentialDeleteStatus::ReferencesClearedDeleteFailed,
                    error: Some(error),
                })
            }
            DeleteOutcome::RollbackFailed {
                save_err,
                restore_err,
            } => {
                log::error!(
                    "vault_delete_missing_owned_rollback_failed id={id} save_error={save_err:?} restore_error={restore_err:?}"
                );
                self.lock_vault_slot_locked(&mut slot);
                Err(AppError::Store(format!(
                    "missing owned credential delete failed and rollback failed; re-unlock the vault ({save_err}; {restore_err})"
                )))
            }
        }
    }

    /// known_hosts 存取器（与会话层共用同一路径与进程内串行化锁）。
    fn known_hosts(&self) -> KnownHosts {
        KnownHosts::new(self.data_dir.join("known_hosts"))
    }

    /// 主机指纹记录列表（S5）：按文件顺序返回 host/port/fingerprint。
    /// 文件损坏时返回错误而非空集合——空集合会被界面误报为"尚无记录"。
    pub fn known_hosts_list(&self) -> Result<Vec<KnownHostEntry>, AppError> {
        Ok(self.known_hosts().list()?)
    }

    /// 清除单条主机指纹记录（S5）：仅删目标，其余记录与注释头保留；
    /// 返回是否实际删除。损坏文件按读取失败处理（fail closed）。
    pub fn known_hosts_forget(&self, host: &str, port: u16) -> Result<bool, AppError> {
        Ok(self.known_hosts().forget(host, port)?)
    }

    /// 重建记录文件（S5 损坏文件的显式恢复入口）：清空全部记录并保留
    /// 注释头；成功后所有主机回到"未记录"，下次接通重新按首连确认。
    pub fn known_hosts_reset(&self) -> Result<(), AppError> {
        Ok(self.known_hosts().reset()?)
    }
}

/// 凭证新增时的 `owner_bookmark_id` ↔ `target` 一致性与目标合法性校验（SEC-1 §8.1）。
pub(crate) fn validate_credential_owner_target(
    owner_bookmark_id: Option<uuid::Uuid>,
    target: Option<CredentialTarget>,
) -> Result<Option<(uuid::Uuid, CredentialTarget)>, AppError> {
    match (owner_bookmark_id, target) {
        (None, None) => Ok(None),
        (Some(owner), Some(target)) => {
            target
                .validate()
                .map_err(|e| AppError::Store(format!("invalid target: {e}")))?;
            Ok(Some((owner, target)))
        }
        (Some(_), None) => Err(AppError::Store(
            "target_required: host-owned credential requires target".into(),
        )),
        (None, Some(_)) => Err(AppError::Store(
            "invalid target: shared credential must not specify target".into(),
        )),
    }
}

/// 惰性绑定/标记诊断项（不含目标值或秘密）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct InertBindingDiagnostic {
    pub credential_id: uuid::Uuid,
    pub owner_bookmark_id: Option<uuid::Uuid>,
    /// `"inert_binding" | "inert_marker"`。
    pub kind: &'static str,
}

/// marker-only 的缺失绑定诊断项（不含目标值或秘密，仅含显示名称）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MissingOwnedDiagnostic {
    pub credential_id: uuid::Uuid,
    pub name: String,
    pub referencing_bookmark_ids: Vec<uuid::Uuid>,
}

/// 孤儿存活绑定诊断项（owner 书签不存在或无任何书签引用；不含目标值或秘密）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct OrphanBindingDiagnostic {
    pub credential_id: uuid::Uuid,
    pub owner_bookmark_id: uuid::Uuid,
    pub owner_exists: bool,
    pub referencing_bookmark_ids: Vec<uuid::Uuid>,
}

/// `vault_diagnose_bindings` 只读诊断结果（SEC-1 §8.6 / F-8）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct VaultBindingDiagnostics {
    pub inert_bindings: Vec<InertBindingDiagnostic>,
    pub missing_owned: Vec<MissingOwnedDiagnostic>,
    pub orphan_bindings: Vec<OrphanBindingDiagnostic>,
}

/// 凭证列表项：名称 + 认证类别名（图签/台账"认证"列展示），无秘密字段。
#[derive(Debug, Serialize)]
pub struct CredentialSummary {
    pub id: uuid::Uuid,
    pub name: String,
    /// "password" | "key"。
    pub kind: &'static str,
    /// 密钥凭证是否带口令（计算字段，不落盘）；口令凭证为 None。
    pub has_passphrase: Option<bool>,
    /// H2 归属："shared" | "host"。host-owned 凭证随主机管理，
    /// 不出现在凭证库用户管理面（H2b 过滤）。
    pub scope: &'static str,
    /// host-owned 时为 owner 主机 id；shared 或 missing 为 None。
    pub owner_bookmark_id: Option<uuid::Uuid>,
    /// SEC-1：`confirmed` 时为绑定目标快照；其余为 None。
    pub bound_target: Option<CredentialTarget>,
    /// SEC-1：`"confirmed" | "legacy_unconfirmed" | "missing"`；shared 为 None。
    pub binding_state: Option<&'static str>,
    /// M3a：是否配置了 TOTP（均不含秘密）。
    pub has_totp: bool,
    pub totp_issuer: Option<String>,
    pub totp_account: Option<String>,
    pub totp_algorithm: Option<TotpAlgorithm>,
    pub totp_digits: Option<u8>,
    pub totp_period: Option<u32>,
    pub totp_weak_secret: bool,
}

/// `cleanup_orphan_host_bindings` 的错误区分：回滚本身失败时必须由持有槽位与
/// `AppState` 的调用方锁回 `VaultSlot::Locked` 并清空 `service`。
#[derive(Debug)]
pub enum OrphanCleanupError {
    Failed(AppError),
    RollbackFailed {
        save_err: CredError,
        restore_err: CredError,
    },
}

/// `delete_credential_locked` 返回：区分正常结果、普通错误与“回滚本身失败”
/// （后者要求调用方锁回 `VaultSlot::Locked` 并清空 `service`）。
enum DeleteOutcome {
    Ok(bool),
    Err(AppError),
    RollbackFailed {
        save_err: CredError,
        restore_err: CredError,
    },
}

/// 凭证 → summary（`binding`/`is_host_owned` 来自 store 的绑定与标记；不含秘密）。
fn summary_of(
    credential: &Credential,
    binding: Option<&HostBinding>,
    is_host_owned: bool,
) -> CredentialSummary {
    let (scope, owner_bookmark_id, bound_target, binding_state) = match (binding, is_host_owned) {
        (Some(b), _) => match b.state {
            HostBindingState::Confirmed => (
                "host",
                Some(b.owner_bookmark_id),
                b.target.clone(),
                Some("confirmed"),
            ),
            HostBindingState::LegacyUnconfirmed => (
                "host",
                Some(b.owner_bookmark_id),
                None,
                Some("legacy_unconfirmed"),
            ),
        },
        (None, true) => ("host", None, None, Some("missing")),
        (None, false) => ("shared", None, None, None),
    };
    let (
        has_totp,
        totp_issuer,
        totp_account,
        totp_algorithm,
        totp_digits,
        totp_period,
        totp_weak_secret,
    ) = match &credential.totp {
        Some(cfg) => (
            true,
            cfg.issuer.clone(),
            cfg.account.clone(),
            Some(cfg.algorithm),
            Some(cfg.digits),
            Some(cfg.period),
            cfg.is_weak_secret(),
        ),
        None => (false, None, None, None, None, None, false),
    };
    CredentialSummary {
        id: credential.id,
        name: credential.name.clone(),
        kind: match credential.kind {
            CredentialKind::Password { .. } => "password",
            CredentialKind::Key { .. } => "key",
        },
        has_passphrase: match &credential.kind {
            CredentialKind::Password { .. } => None,
            CredentialKind::Key { passphrase, .. } => Some(passphrase.is_some()),
        },
        scope,
        owner_bookmark_id,
        bound_target,
        binding_state,
        has_totp,
        totp_issuer,
        totp_account,
        totp_algorithm,
        totp_digits,
        totp_period,
        totp_weak_secret,
    }
}

/// 凭证库状态查询结果。
#[derive(Debug, Serialize)]
pub struct VaultStatus {
    /// "missing" | "locked" | "unlocked"。
    pub status: &'static str,
    /// 密钥来源（F2）：`"none" | "passphrase" | "machine"`。
    /// missing → none；口令库 → passphrase；机器信封 → machine；Unlocked 按
    /// store 内存态。Locked 槽位嗅探磁盘首字节；嗅探读盘失败/空文件按
    /// passphrase 呈现——解锁尝试返回 corrupt/io，保持既有损坏语义（不误导
    /// 前端进入创建流）。
    pub key_source: &'static str,
    /// SEC-1 F-9：已解锁且磁盘仍为 v1（下次任何保存将备份并单向升级为 v2）。
    pub upgrade_pending: bool,
    /// SEC-1 F-9：已解锁时为加载/当前 schema 版本；锁定/缺失为 None。
    pub schema_version: Option<u32>,
}

/// 首字节嗅探原语：`Ok(true)`=机器信封（首字节 `{`）；`Ok(false)`=口令库
/// （首字节存在且非 `{`）；`Err`=读盘失败（open/read 失败，含空文件的
/// UnexpectedEof）。由 status 呈现、机器解锁门禁与备份加密形态共用。
fn sniff_vault_envelope(path: &Path) -> std::io::Result<bool> {
    let mut file = std::fs::File::open(path)?;
    let mut first = [0u8; 1];
    file.read_exact(&mut first)?;
    Ok(first[0] == b'{')
}

/// Locked 槽位的密钥来源嗅探：首字节 `{` → 机器信封；否则按口令库呈现。
/// 读盘失败/空文件 → passphrase（解锁尝试返回 corrupt/io，既有损坏语义）。
fn sniff_vault_key_source(path: &Path) -> &'static str {
    match sniff_vault_envelope(path) {
        Ok(true) => "machine",
        _ => "passphrase",
    }
}

/// vault 备份的加密形态嗅探（T3-M1，与 vault_status 首字节嗅探同规则）：
/// 首字节 `{` → true（机器信封）；口令库/空文件/读盘失败 → false（按口令库
/// 呈现），失败写结构化日志（只含备份名与错误，不阻断列表）。
fn sniff_backup_machine_encrypted(path: &Path, name: &str) -> bool {
    match sniff_vault_envelope(path) {
        Ok(machine_encrypted) => machine_encrypted,
        Err(e) => {
            log::warn!("vault_list_backups sniff status=io name={name} error={e}");
            false
        }
    }
}

/// 启动时隔离损坏书签的恢复通知（G2-01）：前端展示备份位置，不自动删除。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BookmarksRecoveryNotice {
    /// 数据目录下的备份文件名。
    pub backup_file: String,
    /// 备份文件完整路径（供“在资源管理器中显示”）。
    pub backup_path: String,
}

/// 重建凭证库的结果（G2）：只返回备份文件名（不含完整路径）与解除引用数。
#[derive(Debug, Serialize)]
pub struct VaultRebuildResult {
    pub backup_vault_file: Option<String>,
    pub backup_bookmarks_file: Option<String>,
    pub cleared_bookmarks: usize,
}

/// 备份文件类别（G2）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum VaultBackupKind {
    Vault,
    Bookmarks,
}

/// 备份列表项：名称、数据目录下的完整路径、类别、修改时间（毫秒）与加密形态
/// （T3-M1，供前端逐条标注恢复适用范围）。
#[derive(Debug, Serialize)]
pub struct VaultBackupInfo {
    pub name: String,
    pub path: String,
    pub kind: VaultBackupKind,
    pub modified_at_ms: u64,
    /// vault 类备份的加密形态：true=机器信封（当前 Windows 账户加密，仅本机
    /// 本账户可恢复）；false=主口令库。按备份文件首字节嗅探（与 vault_status
    /// 嗅探同规则），嗅探失败按 false 并记日志；bookmarks 备份不适用，恒 false。
    pub machine_encrypted: bool,
}

/// 查询凭证库状态（前端据此渲染创建/解锁覆盖层或主界面；key_source 决定
/// 解锁方式——machine 走 vault_unlock_machine，passphrase 走 vault_unlock）。
#[tauri::command]
pub fn vault_status(state: State<'_, AppState>) -> VaultStatus {
    state.vault_status_snapshot()
}

/// 解锁既有凭证库：结构化错误（口令错误/损坏/IO/需要显式迁移）。
#[tauri::command]
pub fn vault_unlock(password: Zeroizing<String>, state: State<'_, AppState>) -> Result<(), VaultError> {
    if state.is_app_locked() {
        return Err(VaultError::app_locked());
    }
    state.vault_unlock(password.as_str())
}

/// 首次启动创建凭证库（vault.json 不存在时；已存在则以错误拒绝）。
/// `password` 为 null/缺省 → 机器绑定库（F2 免主口令，无口令策略/限速交互）；
/// `Some(空/弱口令)` → 既有 weak_passphrase 拒绝路径。
#[tauri::command]
pub fn vault_create(
    password: Option<Zeroizing<String>>,
    state: State<'_, AppState>,
) -> Result<(), VaultError> {
    if state.is_app_locked() {
        return Err(VaultError::app_locked());
    }
    match password {
        None => state.vault_create_machine(),
        Some(password) => state.vault_create(password.as_str()),
    }
}

/// 旧空口令库显式迁移：仅在用户确认后重加密写盘（解锁不再静默改写）。
#[tauri::command]
pub fn vault_migrate_legacy(
    new_password: Zeroizing<String>,
    state: State<'_, AppState>,
) -> Result<(), VaultError> {
    if state.is_app_locked() {
        return Err(VaultError::app_locked());
    }
    state.vault_migrate_legacy(new_password.as_str())
}

/// 修改主口令：当前口令以磁盘 age 解密验证；连续失败限速。
#[tauri::command]
pub fn vault_change_master(
    current_password: Zeroizing<String>,
    new_password: Zeroizing<String>,
    state: State<'_, AppState>,
) -> Result<(), VaultError> {
    if state.is_app_locked() {
        return Err(VaultError::app_locked());
    }
    state.vault_change_master(current_password.as_str(), new_password.as_str())
}

/// 解锁机器绑定凭证库（F2）：无口令参数；失败 → machine_key_unavailable
/// （不适用口令限速，后端仅记录日志）。
#[tauri::command]
pub fn vault_unlock_machine(state: State<'_, AppState>) -> Result<(), VaultError> {
    if state.is_app_locked() {
        return Err(VaultError::app_locked());
    }
    state.vault_unlock_machine()
}

/// 设置主口令（F2：机器库 → 口令库）：新口令 ≥12 策略；仅机器库解锁态可调。
#[tauri::command]
pub fn vault_set_master(
    new_password: Zeroizing<String>,
    state: State<'_, AppState>,
) -> Result<(), VaultError> {
    if state.is_app_locked() {
        return Err(VaultError::app_locked());
    }
    state.vault_set_master(new_password.as_str())
}

/// 移除主口令（F2：口令库 → 机器库）：当前口令以磁盘解密验证；限速同 change_master。
#[tauri::command]
pub fn vault_remove_master(
    current_password: Zeroizing<String>,
    state: State<'_, AppState>,
) -> Result<(), VaultError> {
    if state.is_app_locked() {
        return Err(VaultError::app_locked());
    }
    state.vault_remove_master(current_password.as_str())
}

/// 备份并重建凭证库（G2）：旧库/书签先备份，新库按所选格式写，书签引用全解除。
/// `create_machine`（缺省 false）= 重建为 DPAPI 机器库（newPassword 参数忽略）；
/// 否则为口令库（newPassword 必填且满足策略）。
#[tauri::command]
pub fn vault_rebuild(
    new_password: Option<Zeroizing<String>>,
    create_machine: Option<bool>,
    state: State<'_, AppState>,
) -> Result<VaultRebuildResult, VaultError> {
    if state.is_app_locked() {
        return Err(VaultError::app_locked());
    }
    state.vault_rebuild_with_format(
        new_password.as_deref().map(String::as_str),
        create_machine.unwrap_or(false),
    )
}

/// 列出数据目录中的备份文件（普通文件，按修改时间降序）。
#[tauri::command]
pub fn vault_list_backups(state: State<'_, AppState>) -> Result<Vec<VaultBackupInfo>, VaultError> {
    if state.is_app_locked() {
        return Err(VaultError::app_locked());
    }
    state.vault_list_backups()
}

/// 删除指定备份文件（仅数据目录下匹配前缀的普通文件；UI 需二次确认）。
#[tauri::command]
pub fn vault_delete_backup(
    name: String,
    state: State<'_, AppState>,
) -> Result<(), VaultError> {
    if state.is_app_locked() {
        return Err(VaultError::app_locked());
    }
    state.vault_delete_backup(&name)
}

/// SEC-1 F-8：只读诊断绑定异常（惰性绑定/标记、marker-only、孤儿存活绑定）。
#[tauri::command]
pub fn vault_diagnose_bindings(
    state: State<'_, AppState>,
) -> Result<VaultBindingDiagnostics, AppError> {
    state.ensure_unlocked()?;
    state.vault_diagnose_bindings()
}

/// SEC-1 F-8：注册的孤儿 host-owned 清理薄封装（内部按 `gate.write -> vault` 加锁）。
#[tauri::command]
pub fn cleanup_orphan_host_bindings(state: State<'_, AppState>) -> Result<usize, AppError> {
    state.ensure_unlocked()?;
    state.vault_cleanup_orphan_host_bindings()
}

/// SEC-1 F-8：显式清理惰性绑定/标记（全量校验 + `bak-inert-*` 备份 + 完整快照回滚）。
#[tauri::command]
pub fn vault_cleanup_inert_bindings(
    ids: Vec<uuid::Uuid>,
    state: State<'_, AppState>,
) -> Result<usize, AppError> {
    state.ensure_unlocked()?;
    state.vault_cleanup_inert_bindings(ids)
}

/// SEC-1 F-8：显式删除 marker-only 的 `missing` host-owned 凭证（`bak-missing-*` 备份 + 清引用 + 完整快照回滚）。
#[tauri::command]
pub fn vault_delete_missing_owned(
    id: uuid::Uuid,
    state: State<'_, AppState>,
) -> Result<CredentialDeleteResult, AppError> {
    state.ensure_unlocked()?;
    state.vault_delete_missing_owned(id)
}

/// 启动恢复通知（G2-01）：损坏书签被隔离时返回 `{ backupFile, backupPath }`，
/// 否则返回 null；只读，不删除备份。
#[tauri::command]
pub fn bookmarks_recovery_notice(
    state: State<'_, AppState>,
) -> Result<Option<BookmarksRecoveryNotice>, AppError> {
    state.ensure_unlocked()?;
    Ok(state.bookmarks_recovery_notice())
}

// —— 主机指纹记录（S5：展示/清除/损坏文件重建） ——

/// 全部 known_hosts 记录（`{host, port, fingerprint}`）；文件损坏返回错误。
#[tauri::command]
pub fn known_hosts_list(state: State<'_, AppState>) -> Result<Vec<KnownHostEntry>, AppError> {
    state.ensure_unlocked()?;
    state.known_hosts_list()
}

/// 清除单条主机指纹记录；返回是否实际删除（幂等）。
#[tauri::command]
pub fn known_hosts_forget(
    host: String,
    port: u16,
    state: State<'_, AppState>,
) -> Result<bool, AppError> {
    state.ensure_unlocked()?;
    state.known_hosts_forget(&host, port)
}

/// 重建记录文件（清空全部指纹记录，保留注释头；危险操作，调用方须确认）。
#[tauri::command]
pub fn known_hosts_reset(state: State<'_, AppState>) -> Result<(), AppError> {
    state.ensure_unlocked()?;
    state.known_hosts_reset()
}

// —— vault 文件级助手（直接复用 core `VaultDocument` 与 `VAULT_SCHEMA_VERSION`） ——

/// 重建备份文件名前缀（后缀为 UNIX 毫秒，冲突时追加 `-<n>`）。
const VAULT_BACKUP_PREFIX: &str = "vault.json.bak-";
pub(crate) const BOOKMARKS_BACKUP_PREFIX: &str = "bookmarks.json.bak-";
pub(crate) const BOOKMARKS_SCHEMA_BACKUP_PREFIX: &str = "bookmarks.json.bak-schema-";

/// 书签文件校验镜像（与 core `StoreDoc` 同一磁盘契约：`bookmarks`/`groups`）。
/// 重建前只确认文件可解析；引用清理仍由 `BookmarkStore` 在共享文档锁内完成。
/// 字段只经 serde 反序列化校验，不在命令层读取。
#[allow(dead_code)]
#[derive(Deserialize)]
struct BookmarksFileDoc {
    #[serde(default)]
    bookmarks: Vec<Bookmark>,
    #[serde(default)]
    groups: Vec<Group>,
}

/// age scrypt 口令身份。
fn scrypt_identity(password: &str) -> age::scrypt::Identity {
    age::scrypt::Identity::new(SecretString::from(password.to_owned()))
}

/// age 解密错误 → 凭证库错误（与 core `map_decrypt_error` 同一判定）。
fn map_age_decrypt_error(e: age::DecryptError) -> CredError {
    match e {
        age::DecryptError::DecryptionFailed => CredError::BadPassword,
        age::DecryptError::Io(e) => CredError::Corrupt(format!("payload decrypt failed: {e}")),
        other => CredError::Corrupt(other.to_string()),
    }
}

/// 以口令解密磁盘 `vault.json` 并解析为 core `VaultDocument`（真实 KDF + 归一与校验）。
fn decrypt_vault_doc(path: &Path, password: &str) -> Result<VaultDocument, CredError> {
    let ciphertext = std::fs::read(path)?;
    let plaintext = Zeroizing::new(
        age::decrypt(&scrypt_identity(password), &ciphertext).map_err(map_age_decrypt_error)?,
    );
    // 载荷解析失败 → 固定短语（明文源自文件内容，serde 文本会回显未知字段名）。
    let mut doc: VaultDocument = serde_json::from_slice(&plaintext)
        .map_err(|_| CredError::Corrupt(String::from(PAYLOAD_PARSE_FAILED)))?;
    doc.normalize_and_validate()?;
    Ok(doc)
}

/// 遗留库判定：空口令能否解密且载荷**确实**是本库文档。
///
/// 只有 age 的文件钥匙解包失败（`DecryptionFailed`）才视为“非遗留库”并返回
/// `Ok(None)`；截断/MAC/header/IO 等其他解密错误按损坏/IO 分类，绝不冒充口令错误。
///
/// 载荷存在性校验先于严格反序列化：
/// - 明文必须是 JSON object；
/// - `credentials` 必须存在且为数组；
/// - `host_bindings` 缺省或为 object；
/// - `host_owned` 缺省或为数组；
/// - 未知顶层字段在结构校验后由 `deny_unknown_fields` 拒绝（corrupt）。
///   任一结构缺失/类型错误 → `Ok(None)`（不判遗留、不写盘）。
///
/// 返回 `(doc, original_schema_version)`：在覆写 `doc.schema_version = VAULT_SCHEMA_VERSION`
/// 之前提取并保留原始版本，供 `vault_migrate_legacy` 传入 `ensure_upgrade_backup_with`。
fn legacy_vault_doc(path: &Path) -> Result<Option<(VaultDocument, u32)>, CredError> {
    let ciphertext = std::fs::read(path)?;
    let plaintext = match age::decrypt(&scrypt_identity(""), &ciphertext) {
        Ok(plaintext) => plaintext,
        // 只有文件钥匙解包失败才算“空口令解不开”（非遗留库）。
        Err(age::DecryptError::DecryptionFailed) => return Ok(None),
        Err(e) => return Err(map_age_decrypt_error(e)),
    };
    let plaintext = Zeroizing::new(plaintext);
    let value: serde_json::Value = serde_json::from_slice(&plaintext)?;
    let Some(object) = value.as_object() else {
        return Ok(None);
    };
    let Some(credentials) = object.get("credentials") else {
        return Ok(None);
    };
    if !credentials.is_array() {
        return Ok(None);
    }
    match object.get("host_bindings") {
        None => {}
        Some(value) if value.is_object() => {}
        Some(_) => return Ok(None),
    }
    match object.get("host_owned") {
        None => {}
        Some(value) if value.is_array() => {}
        Some(_) => return Ok(None),
    }
    // 严格反序列化失败（未知顶层字段/非法绑定形态）→ 固定短语，不回显文件内容。
    let mut doc: VaultDocument = serde_json::from_slice(&plaintext)
        .map_err(|_| CredError::Corrupt(String::from(PAYLOAD_PARSE_FAILED)))?;
    // 在覆写 schema_version 前先提取保留原始版本（严禁提前覆写跳过 D3 强制备份）。
    let original_schema_version = doc.schema_version;
    doc.normalize_and_validate()?;
    doc.schema_version = VAULT_SCHEMA_VERSION;
    Ok(Some((doc, original_schema_version)))
}

/// 磁盘解密文档与内存集合/完整绑定/`host_owned` 标记是否一致（复用 core 单一实现）。
fn disk_document_matches_memory(doc: &VaultDocument, store: &CredentialStore) -> bool {
    doc.disk_matches_memory(store)
}

/// 以新口令重加密并原子写入 v3 文档（迁移入口）。
fn write_vault_doc(path: &Path, doc: &VaultDocument, password: &str) -> Result<(), CredError> {
    // 借用视图：统一写当前 VAULT_SCHEMA_VERSION (3)，不复制凭证秘密。
    #[derive(Serialize)]
    struct VaultDocRef<'a> {
        schema_version: u32,
        credentials: &'a [Credential],
        host_bindings: &'a HashMap<uuid::Uuid, tk_core::credentials::HostBinding>,
        host_owned: &'a BTreeSet<uuid::Uuid>,
    }
    let doc_ref = VaultDocRef {
        schema_version: VAULT_SCHEMA_VERSION,
        credentials: &doc.credentials,
        host_bindings: &doc.host_bindings,
        host_owned: &doc.host_owned,
    };
    let json = Zeroizing::new(serde_json::to_vec(&doc_ref)?);

    let encryptor =
        age::Encryptor::with_user_passphrase(SecretString::from(password.to_owned()));
    let mut ciphertext = Vec::with_capacity(json.len());
    let mut writer = encryptor.wrap_output(&mut ciphertext)?;
    writer.write_all(&json)?;
    writer.finish()?;
    write_atomic(path, &ciphertext)?;
    Ok(())
}

/// 进程内自增序号，保证同一次调用使用独占的临时文件名。
static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// 同目录唯一临时路径：文件名 + 进程 id + 进程内序号。
fn unique_tmp_path(path: &Path) -> std::io::Result<PathBuf> {
    let file_name = path.file_name().ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "vault path has no file name")
    })?;
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    Ok(path.with_file_name(format!(
        "{}.{}.{}.tmp",
        file_name.to_string_lossy(),
        std::process::id(),
        seq
    )))
}

/// 原子写入：同目录唯一临时文件（`create_new`）+ 刷盘 + rename；
/// 任一失败都尽力删除本次创建的 `.tmp`（与 core 存储层同一策略）。
fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = unique_tmp_path(path)?;
    // 临时名已被占用时直接失败（不覆盖他人文件，也无需清理）。
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)?;
    let mut result = file.write_all(bytes).and_then(|()| file.sync_all());
    drop(file);
    if result.is_ok() {
        result = std::fs::rename(&tmp, path);
    }
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

/// ASCII 大小写不敏感前缀匹配（防 Windows NTFS 大小写别名绕过）。
fn starts_with_ignore_ascii_case(s: &str, prefix: &str) -> bool {
    s.len() >= prefix.len()
        && s.as_bytes()[..prefix.len()].eq_ignore_ascii_case(prefix.as_bytes())
}

/// 备份文件类别判定：仅接受两个固定前缀且后缀非空，并显式排除 `.bak-schema-*`
/// 与 `.bak-snapshot-*`（大小写不敏感）。
fn backup_kind_for(name: &str) -> Option<VaultBackupKind> {
    if starts_with_ignore_ascii_case(name, BOOKMARKS_SCHEMA_BACKUP_PREFIX)
        || starts_with_ignore_ascii_case(
            name,
            crate::sync_commands::BOOKMARKS_SNAPSHOT_BACKUP_PREFIX,
        )
        || starts_with_ignore_ascii_case(name, crate::sync_commands::VAULT_SNAPSHOT_BACKUP_PREFIX)
    {
        return None;
    }
    if starts_with_ignore_ascii_case(name, VAULT_BACKUP_PREFIX)
        && name.len() > VAULT_BACKUP_PREFIX.len()
    {
        return Some(VaultBackupKind::Vault);
    }
    if starts_with_ignore_ascii_case(name, BOOKMARKS_BACKUP_PREFIX)
        && name.len() > BOOKMARKS_BACKUP_PREFIX.len()
    {
        return Some(VaultBackupKind::Bookmarks);
    }
    None
}

/// 删除入口的名称校验：单一路径组件 + 匹配前缀（拒绝路径穿越/子目录/绝对路径）。
fn backup_name_is_valid(name: &str) -> bool {
    if name.is_empty() || name.contains('/') || name.contains('\\') {
        return false;
    }
    let mut components = Path::new(name).components();
    if !matches!(components.next(), Some(Component::Normal(_))) {
        return false;
    }
    if components.next().is_some() {
        return false;
    }
    backup_kind_for(name).is_some()
}

/// 不跟随链接的存在性判定（悬空符号链接与权限/IO异常均保守视为已存在，避免误绕过安全门禁）。
pub(crate) fn path_exists_no_follow(path: &Path) -> bool {
    !matches!(
        std::fs::symlink_metadata(path),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound
    )
}

/// 选定本次重建的备份后缀：以 UNIX 毫秒为基准；同名备份已存在时追加
/// `-<n>` 区分，保证不覆盖既有备份，且 vault/bookmarks 两个名称共用后缀。
fn unique_backup_suffix(dir: &Path, unix_ms: u128) -> String {
    let mut suffix = unix_ms.to_string();
    let mut attempt = 0u32;
    loop {
        let vault_free = !path_exists_no_follow(&dir.join(format!("{VAULT_BACKUP_PREFIX}{suffix}")));
        let bookmarks_free =
            !path_exists_no_follow(&dir.join(format!("{BOOKMARKS_BACKUP_PREFIX}{suffix}")));
        if vault_free && bookmarks_free {
            return suffix;
        }
        attempt += 1;
        suffix = format!("{unix_ms}-{attempt}");
    }
}

/// 新建备份文件：先以 `create_new` 写同目录唯一临时文件并刷盘，再 rename 到
/// 最终名；最终名已存在时拒绝（绝不覆盖既有备份）。任何失败都尽力清理本次
/// 创建的临时文件，目录不留 `.tmp` 残留（进程崩溃最多留下临时文件，不会留下
/// 名称合法的半截备份）。
pub(crate) fn write_backup_new(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    // G2 故障注入（仅测试构建；生产恒为 false）。
    if injected_backup_failure() {
        return Err(std::io::Error::other("injected backup write failure"));
    }
    let tmp = unique_tmp_path(path)?;
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)?;
    let mut result = file.write_all(bytes).and_then(|()| file.sync_all());
    drop(file);
    if result.is_ok() {
        if path_exists_no_follow(path) {
            result = Err(std::io::Error::new(
                std::io::ErrorKind::AlreadyExists,
                "backup target already exists",
            ));
        } else {
            result = std::fs::rename(&tmp, path);
        }
    }
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

/// 以 `create_new` + `-<n>` 冲突后缀创建指定前缀的备份文件（`bak-inert-*` / `bak-missing-*` / `bak-orphan-*`）；
/// 刷盘完成后返回备份文件名，失败时尽力清理半截文件。
fn write_prefixed_backup_new(
    dir: &Path,
    prefix: &str,
    unix_ms: u128,
    bytes: &[u8],
) -> std::io::Result<String> {
    if injected_backup_failure() {
        return Err(std::io::Error::other("injected backup write failure"));
    }
    write_prefixed_backup_new_with(dir, prefix, unix_ms, bytes, |file, data| {
        file.write_all(data).and_then(|()| file.sync_all())
    })
}

/// [`write_prefixed_backup_new`] 内部实现（供测试注入写盘半截失败以验证 `create_new` 清理）。
fn write_prefixed_backup_new_with<F>(
    dir: &Path,
    prefix: &str,
    unix_ms: u128,
    bytes: &[u8],
    write_fn: F,
) -> std::io::Result<String>
where
    F: FnOnce(&mut std::fs::File, &[u8]) -> std::io::Result<()>,
{
    let mut attempt = 0u32;
    loop {
        let name = if attempt == 0 {
            format!("{prefix}{unix_ms}")
        } else {
            format!("{prefix}{unix_ms}-{attempt}")
        };
        let path = dir.join(&name);
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
        {
            Ok(mut file) => {
                if let Err(err) = write_fn(&mut file, bytes) {
                    drop(file);
                    let _ = std::fs::remove_file(&path);
                    return Err(err);
                }
                return Ok(name);
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                attempt = attempt
                    .checked_add(1)
                    .ok_or_else(|| std::io::Error::other("backup suffix overflow"))?;
            }
            Err(err) => return Err(err),
        }
    }
}

/// 隔离损坏的 `bookmarks.json`：原样重命名为 `bookmarks.json.bak-<unix_ms>`
///（冲突追加 `-<n>`，不覆盖既有备份）；返回备份文件名。重命名失败即启动失败。
fn isolate_corrupt_bookmarks(dir: &Path, path: &Path) -> std::io::Result<String> {
    let unix_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let mut suffix = unix_ms.to_string();
    let mut attempt = 0u32;
    let name = loop {
        let candidate = format!("{BOOKMARKS_BACKUP_PREFIX}{suffix}");
        if !path_exists_no_follow(&dir.join(&candidate)) {
            break candidate;
        }
        attempt += 1;
        suffix = format!("{unix_ms}-{attempt}");
    };
    std::fs::rename(path, dir.join(&name))?;
    Ok(name)
}

// —— G2 故障注入（仅测试构建；线程局部，避免并行测试互相影响） ——

#[cfg(test)]
pub(crate) fn set_inject_backup_fail_on_call(call: u32) {
    INJECT_BACKUP_FAIL_ON_CALL.with(|cell| cell.set(call));
}

#[cfg(test)]
thread_local! {
    /// 备份写入第 N 次调用失败（0 = 关闭；递减到 1 时返回 true）。
    static INJECT_BACKUP_FAIL_ON_CALL: std::cell::Cell<u32> =
        const { std::cell::Cell::new(0) };
    /// 置位时模拟“书签清理失败后从 vault 备份恢复旧库失败”。
    static INJECT_RESTORE_FAILURE: std::cell::Cell<bool> =
        const { std::cell::Cell::new(false) };
    /// 置位时模拟守卫 upsert 中书签原子写失败（R18）。
    static INJECT_CONFIRMED_UPSERT_BOOKMARK_FAIL: std::cell::Cell<bool> =
        const { std::cell::Cell::new(false) };
    /// 置位时模拟守卫 upsert 中绑定回滚 save 失败（R18）。
    static INJECT_CONFIRMED_UPSERT_ROLLBACK_SAVE_FAIL: std::cell::Cell<bool> =
        const { std::cell::Cell::new(false) };
    /// 记录守卫 upsert 写入顺序步骤（R14）。
    static CONFIRMED_UPSERT_STEPS: std::cell::RefCell<Vec<&'static str>> =
        const { std::cell::RefCell::new(Vec::new()) };
}

/// 将 `TargetConfirmationOutcome` 映射到稳定错误码与审计结果。
fn map_confirmation_outcome(
    outcome: TargetConfirmationOutcome,
) -> (CredentialUseDenial, TargetBindingAuditResult) {
    match outcome {
        TargetConfirmationOutcome::Rejected => (
            CredentialUseDenial::TargetConfirmationCancelled,
            TargetBindingAuditResult::Cancelled,
        ),
        TargetConfirmationOutcome::Busy => (
            CredentialUseDenial::TargetConfirmationInProgress,
            TargetBindingAuditResult::Denied,
        ),
        TargetConfirmationOutcome::Unavailable => (
            CredentialUseDenial::TargetConfirmationUnavailable,
            TargetBindingAuditResult::Denied,
        ),
        TargetConfirmationOutcome::RequiresForeground => (
            CredentialUseDenial::TargetConfirmationRequiresForeground,
            TargetBindingAuditResult::Denied,
        ),
        TargetConfirmationOutcome::TargetNotDisplayable => (
            CredentialUseDenial::TargetConfirmationTargetNotDisplayable,
            TargetBindingAuditResult::NotDisplayable,
        ),
        TargetConfirmationOutcome::Accepted => {
            unreachable!("accepted confirmation outcome handled before mapping")
        }
    }
}

#[cfg(test)]
fn injected_confirmed_upsert_bookmark_fail() -> bool {
    INJECT_CONFIRMED_UPSERT_BOOKMARK_FAIL.with(|cell| cell.get())
}

#[cfg(not(test))]
fn injected_confirmed_upsert_bookmark_fail() -> bool {
    false
}

#[cfg(test)]
fn injected_confirmed_upsert_rollback_save_fail() -> bool {
    INJECT_CONFIRMED_UPSERT_ROLLBACK_SAVE_FAIL.with(|cell| cell.get())
}

#[cfg(not(test))]
fn injected_confirmed_upsert_rollback_save_fail() -> bool {
    false
}

#[cfg(test)]
fn record_confirmed_upsert_step(step: &'static str) {
    CONFIRMED_UPSERT_STEPS.with(|steps| steps.borrow_mut().push(step));
}

#[cfg(not(test))]
fn record_confirmed_upsert_step(_step: &'static str) {}

#[cfg(test)]
fn injected_backup_failure() -> bool {
    INJECT_BACKUP_FAIL_ON_CALL.with(|cell| {
        let remaining = cell.get();
        if remaining == 0 {
            return false;
        }
        cell.set(remaining - 1);
        remaining == 1
    })
}

#[cfg(not(test))]
fn injected_backup_failure() -> bool {
    false
}

#[cfg(test)]
fn injected_restore_failure() -> bool {
    INJECT_RESTORE_FAILURE.with(|cell| cell.get())
}

#[cfg(not(test))]
fn injected_restore_failure() -> bool {
    false
}

/// 文件修改时间的 UNIX 毫秒（读取失败按 0，排序仍稳定）。
fn modified_at_ms(metadata: &std::fs::Metadata) -> u64 {
    metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

/// 从 vault 备份原子恢复目标库（书签清理失败的回滚路径）。
fn restore_vault_from_backup(backup: &Path, vault: &Path) -> std::io::Result<()> {
    let bytes = std::fs::read(backup)?;
    write_atomic(vault, &bytes)
}

/// 把会话事件通道转发为 Tauri 事件；`Closed` 事件后停止。
///
/// `Closed` 同时通知传输服务：该会话的 Running 任务转 Paused（保留 `.part`
/// 与 offset），后续 resume/retry 因会话已关闭被拒绝。
struct EmitterDeps {
    transfers: Option<Arc<TransferService>>,
    tunnels: Option<Arc<TunnelManager>>,
    monitor: Option<Arc<MonitorService>>,
    session_log: Option<Arc<SessionLogService>>,
    emit_gate: Arc<tokio::sync::Mutex<EmitGate>>,
}

fn spawn_emitter(
    app: AppHandle,
    id: SessionId,
    mut rx: mpsc::Receiver<SessionEvent>,
    deps: EmitterDeps,
) {
    let EmitterDeps {
        transfers,
        tunnels,
        monitor,
        session_log,
        emit_gate,
    } = deps;
    tauri::async_runtime::spawn(async move {
        while let Some(event) = rx.recv().await {
            match event {
                SessionEvent::Output(data) => {
                    // D-SH-4：旁路日志投递必须在 emit_gate 锁外完成且绝不阻塞。
                    if let Some(session_log) = &session_log {
                        session_log.try_enqueue_output(id, &data);
                    }
                    let mut gate = emit_gate.lock().await;
                    match &mut *gate {
                        EmitGate::Live => {
                            let _ = app.emit(&format!("session://output/{id}"), data);
                        }
                        EmitGate::Buffering(buf) => {
                            buf.push_output(id, data);
                        }
                    }
                }
                SessionEvent::Closed(failure) => {
                    // I2：Closed 后台副作用在 emit_gate 锁外立即执行，防死锁。
                    if let Some(monitor) = &monitor {
                        monitor.clear_session(id);
                    }
                    if let Some(session_log) = &session_log {
                        let session_log = Arc::clone(session_log);
                        tauri::async_runtime::spawn(async move {
                            let _ = session_log.stop_session(id).await;
                        });
                    }
                    if let Some(transfers) = &transfers {
                        transfers.on_session_closed(id);
                    }
                    if let Some(tunnels) = &tunnels {
                        let tunnels = Arc::clone(tunnels);
                        tauri::async_runtime::spawn(async move {
                            tunnels.stop_session(id).await;
                        });
                    }
                    let mut gate = emit_gate.lock().await;
                    match &mut *gate {
                        EmitGate::Live => {
                            // S6：载荷为结构化对象 {code,summary,detail}；UI 按 code
                            // 本地化摘要，detail 保留原文（title/日志）。
                            let _ = app.emit(&format!("session://closed/{id}"), failure);
                        }
                        EmitGate::Buffering(buf) => {
                            buf.push_closed(id, failure);
                        }
                    }
                    break;
                }
            }
        }
    });
}

/// S0 承接（S3 收口）：SSH 交互会话必须携带 hostkey 提示通道
/// （`progress_token` 关联事件）。缺失时拒绝，不得回退 `HostKeyConfirm::auto`
/// 静默信任——否则首连确认/指纹变更确认可被绕过。Local 会话无此要求。
fn require_hostkey_channel(kind: &SessionKind, progress_token: &Option<String>) -> Result<(), AppError> {
    if matches!(kind, SessionKind::Ssh { .. }) && progress_token.is_none() {
        return Err(AppError::Ssh(
            "interactive ssh open requires a host-key confirmation channel".into(),
        ));
    }
    Ok(())
}

/// 打开会话（Local 或 Ssh），返回会话 id；输出经事件流转发。
/// 凭证库未解锁（服务未装配）时以错误拒绝。
///
/// Round 4 连接过程：SSH 连接各阶段标记在连接推进期间产生（成功与失败路径
/// 均然）；命令返回前统一冲刷为 `session://progress/{token}` 事件（token 为
/// 前端生成并随 `progress_token` 上行的关联 id——后端会话 id 在连接完成后才
/// 存在，无法承载连接期事件；契约裁定同 session_attach 先例）。前端在调用
/// session_open 前注册监听、返回后延迟注销，保证事件全部送达。
#[tauri::command]
pub async fn session_open(
    app: AppHandle,
    kind: SessionKind,
    progress_token: Option<String>,
    state: State<'_, AppState>,
) -> Result<SessionId, AppError> {
    state.ensure_unlocked()?;
    require_hostkey_channel(&kind, &progress_token)?;
    let service = state.service().ok_or_else(vault_locked_error)?;
    // 传输服务（Task 4）：Closed 事件挂接 on_session_closed；未装配时仅跳过。
    let transfers = state.transfers();
    let tunnels = state.tunnels();
    let monitor = Arc::clone(&state.monitor);
    let session_log = Arc::clone(&state.session_log);
    let locked_flag = state.app_lock.locked_flag();
    let emit_gate = Arc::clone(&state.emit_gate);
    // M2b：在 move `kind` 之前提取 SSH 书签 id。
    let ssh_bookmark_id = match &kind {
        SessionKind::Ssh { bookmark_id } => Some(*bookmark_id),
        SessionKind::Local { .. } => None,
    };
    // 进度通道：capacity 8 > 阶段数 5，全程 try_send 不阻塞连接路径。
    let (progress_tx, mut progress_rx) = mpsc::channel::<ConnectProgressMark>(8);
    // 首连/变更指纹回报（Round 10/S3/S4）：token 与进度共用（前端同一 uuid
    // 注册两类事件监听）。needs_confirm=true → 发 session://hostkey/{token}
    // 并挂起等待 session_hostkey_respond；false → 仅回传指纹（立即放行）。
    // 登记/答复/失败/超时的 pending 清理见 build_hostkey_reporter 的 Drop 守卫。
    let hostkey_reporter: Option<HostKeyReporter> = progress_token.as_ref().map(|token| {
        let app = app.clone();
        let event_name = format!("session://hostkey/{token}");
        let emit: HostKeyEmitter =
            Arc::new(move |info| app.emit(&event_name, info).map_err(|e| e.to_string()));
        build_hostkey_reporter(
            emit,
            token.clone(),
            Arc::clone(&state.hostkey_pending),
            Arc::clone(&locked_flag),
        )
    });
    // 交互式 2FA 回调（M3 B3 / C2）：复用同一 progress_token 发送 session://2fa/{token}。
    let two_factor_reporter: Option<TwoFactorReporter> = progress_token.as_ref().map(|token| {
        let app = app.clone();
        let event_name = format!("session://2fa/{token}");
        let emit: TwoFactorEmitter =
            Arc::new(move |payload| app.emit(&event_name, payload).map_err(|e| e.to_string()));
        build_two_factor_reporter(
            emit,
            token.clone(),
            Arc::clone(&state.two_factor_pending),
            Arc::clone(&locked_flag),
        )
    });
    // S4：SSH 连接超时拆分为服务层的“活动时间预算 30s + 指纹确认独立期限
    // 5 分钟 + 2FA 交互独立期限 120 秒”；确认等待暂停连接预算，因此命令层
    // 不再以整体 30 秒包住 open。本地会话无该超时。
    let result = service
        .open_with_2fa(kind, Some(progress_tx), hostkey_reporter, two_factor_reporter)
        .await;
    // 连接成功或失败都撤销该 token 的待答复项（幂等兜底）：reporter 的 Drop
    // 守卫已在答复/失败/确认期限/取消路径清理，此处覆盖 open 返回后的残留。
    if let Some(token) = progress_token.as_ref() {
        state
            .hostkey_pending
            .lock()
            .expect("hostkey pending poisoned")
            .remove(token);
        state
            .two_factor_pending
            .lock()
            .expect("two-factor pending poisoned")
            .remove(token);
    }
    // 成败都冲刷已产生的阶段标记（失败时前端过程条保留各阶段状态与错误落点）。
    if let Some(token) = progress_token {
        while let Ok(mark) = progress_rx.try_recv() {
            // M-3：每次发射前重新读取锁定标志，缩小并发锁屏泄漏窗口。
            if !locked_flag.load(Ordering::Acquire) {
                let _ = app.emit(&format!("session://progress/{token}"), mark);
            }
        }
    }
    let (id, rx) = result?;
    // I-2：open_with_2fa 返回后复核会话服务槽位身份与锁定态，防联动锁库/替换竞态残留会话。
    let service_still_current = state
        .service()
        .is_some_and(|current| Arc::ptr_eq(&current, &service));
    let locked_with_vault_teardown = locked_flag.load(Ordering::Acquire)
        && state
            .app_lock
            .current_file()
            .is_some_and(|f| f.lock_vault_on_lock);
    if !service_still_current || locked_with_vault_teardown {
        let _ = service.close(id).await;
        return Err(AppError::Locked);
    }
    // M2b：必须在 spawn_emitter 之前同步登记并启动会话隧道，消除连接刚建立即
    // 断开时 Closed 早于 start_session 到达的竞态；书签若在连接期被删除则仅跳过
    // 规则启动，不使已建立的 SSH 会话失败。
    if let (Some(bm_id), Some(tunnels_mgr)) = (ssh_bookmark_id, tunnels.as_ref()) {
        let rules = match state.bookmarks.list().into_iter().find(|b| b.id == bm_id) {
            Some(bm) => {
                if let Err(err) = validate_tunnel_rules(&bm.tunnels) {
                    log::warn!("skipping invalid tunnel rules for session {id}: {err}");
                    Vec::new()
                } else {
                    bm.tunnels
                }
            }
            None => {
                log::info!(
                    "bookmark deleted mid-connect; starting empty tunnel session for {id}"
                );
                Vec::new()
            }
        };
        match service.tunnel_client(id) {
            Ok(client) => tunnels_mgr.start_session(id, client, rules),
            Err(err) => {
                log::warn!("tunnel client unavailable for ssh session {id}: {err}");
            }
        }
    }
    spawn_emitter(
        app,
        id,
        rx,
        EmitterDeps {
            transfers,
            tunnels,
            monitor: Some(monitor),
            session_log: Some(session_log),
            emit_gate,
        },
    );
    Ok(id)
}

/// 本机 shell 探测纯实现（供命令层与单测复用）。
pub(crate) fn shell_probe_impl() -> String {
    if cfg!(windows) {
        let pwsh = find_in_path("pwsh.exe");
        if let Some(path) = pwsh {
            return format!("PowerShell 7 · {path}");
        }
        let legacy = std::env::var("SystemRoot")
            .map(|root| format!("{root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"))
            .ok()
            .filter(|path| std::path::Path::new(path).exists());
        if let Some(path) = legacy {
            return format!("PowerShell 5.1 · {path}");
        }
        return "PowerShell".into();
    }
    std::env::var("SHELL").unwrap_or_else(|_| "shell".into())
}

/// 本机 shell 探测（Round 10 D）：图签"主机:端口"格显示 shell 完整路径/
/// 版本标识。Windows：PATH 中 pwsh（PowerShell 7）优先，回退系统
/// WindowsPowerShell 5.1；Unix：$SHELL。探测失败回退通用文案。
#[tauri::command]
pub fn shell_probe(state: State<'_, AppState>) -> Result<String, AppError> {
    state.ensure_unlocked()?;
    Ok(shell_probe_impl())
}

/// 在 PATH 中查找可执行文件（Windows 语义：逐目录探测 <name>）。
fn find_in_path(name: &str) -> Option<String> {
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate.to_string_lossy().into_owned());
        }
    }
    None
}

/// 首连/指纹变更确认答复（Round 10/S3）：token 为 session_open 传入的关联 id；
/// accept=true 同意继续（首连写入记录；变更由 core 以旧值 CAS 更新记录），
/// false 中止（known_hosts 不写入）。用户决定写结构化审计日志。
#[tauri::command]
pub fn session_hostkey_respond(
    token: String,
    accept: bool,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    state.ensure_unlocked()?;
    let entry = take_hostkey_pending(&state.hostkey_pending, &token)?;
    // 审计：host/port/类别/决定/时间/送达；指纹值非秘密，不含认证材料。
    // delivered=false 表示等待方已被连接失败/超时丢弃（决定未生效）。
    let delivered = entry.sender.send(accept).is_ok();
    log::info!(
        "hostkey_decision host={} port={} kind={} decision={} at_unix_ms={} delivered={} stored={} presented={}",
        entry.host,
        entry.port,
        match entry.kind {
            HostKeyPromptKind::First => "first",
            HostKeyPromptKind::Changed => "changed",
        },
        if accept { "accept" } else { "reject" },
        now_unix_millis(),
        delivered,
        entry.stored_fingerprint.as_deref().unwrap_or("-"),
        entry.presented_fingerprint
    );
    Ok(())
}

/// 交互式 2FA 挑战答复（M3 B3 / C2）：按 `(token, challenge_id)` 原子核销；
/// `responses = None` 表示取消；`use_saved_totp_index` 由每会话预校验闭包现算。
#[tauri::command]
pub fn session_two_factor_respond(
    token: String,
    challenge_id: u64,
    responses: Option<Vec<String>>,
    use_saved_totp_index: Option<usize>,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    state.ensure_unlocked()?;
    resolve_two_factor_pending(
        &state.two_factor_pending,
        &token,
        challenge_id,
        responses,
        use_saved_totp_index,
    )
}

/// `totp_parse_uri` 返回的非秘密元数据（绝不包含 secret）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TotpUriMetadata {
    pub issuer: Option<String>,
    pub account: Option<String>,
    pub algorithm: TotpAlgorithm,
    pub digits: u8,
    pub period: u32,
    pub bit_length: usize,
    pub weak_secret_warning: bool,
}

/// `totp_parse_uri` 纯实现（供命令层与单测复用）。
pub(crate) fn totp_parse_uri_impl(uri: String) -> Result<TotpUriMetadata, AppError> {
    let uri = Zeroizing::new(uri);
    let parsed = parse_otpauth_uri(&uri).map_err(|e| AppError::Store(e.to_string()))?;
    Ok(TotpUriMetadata {
        issuer: parsed.config.issuer,
        account: parsed.config.account,
        algorithm: parsed.config.algorithm,
        digits: parsed.config.digits,
        period: parsed.config.period,
        bit_length: parsed.config.secret.len() * 8,
        weak_secret_warning: parsed.weak_secret_warning,
    })
}

/// 解析 `otpauth://totp/...` URI 并返回非秘密元数据与弱密钥警告（不落盘、不回传秘密）。
#[tauri::command]
pub fn totp_parse_uri(
    uri: String,
    state: State<'_, AppState>,
) -> Result<TotpUriMetadata, AppError> {
    state.ensure_unlocked()?;
    totp_parse_uri_impl(uri)
}

/// `totp_preview_code` 返回值（手写脱敏 `Debug`，绝不打印 `code`）。
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TotpPreviewResult {
    pub code: String,
    pub remaining_seconds: u32,
    pub period: u32,
    pub algorithm: TotpAlgorithm,
    pub digits: u8,
    pub binding_warning: bool,
}

impl fmt::Debug for TotpPreviewResult {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TotpPreviewResult")
            .field("code", &"<redacted>")
            .field("remaining_seconds", &self.remaining_seconds)
            .field("period", &self.period)
            .field("algorithm", &self.algorithm)
            .field("digits", &self.digits)
            .field("binding_warning", &self.binding_warning)
            .finish()
    }
}

impl AppState {
    /// 计算指定凭证当前 TOTP 预览码（I3 / R-TOTP-4）。
    ///
    /// - 未解锁拒绝（`status=locked`）；
    /// - `host-owned` 且绑定缺失（`missing`）拒绝（`status=missing`）；
    /// - `legacy_unconfirmed` 允许本地预览但置 `binding_warning = true`；
    /// - 日志仅记 `credential_id` 与 `status`，绝不记 `code`/`secret`/`issuer`/`account`。
    pub fn totp_preview_code_at(
        &self,
        id: uuid::Uuid,
        now_unix: u64,
    ) -> Result<TotpPreviewResult, AppError> {
        let slot = self.vault.lock().expect("vault slot poisoned");
        let VaultSlot::Unlocked { store, index } = &*slot else {
            log::info!("totp_preview credential_id={id} status=locked");
            return Err(vault_locked_error());
        };
        let Some(credential) = index.iter().find(|c| c.id == id) else {
            log::info!("totp_preview credential_id={id} status=not_found");
            return Err(AppError::Store(format!("credential {id} not found")));
        };
        let binding_warning = if store.is_host_owned(id) {
            match store.binding_of(id) {
                None => {
                    log::info!("totp_preview credential_id={id} status=missing");
                    return Err(AppError::CredentialUse(
                        CredentialUseDenial::BindingMissing {
                            credential_id: id,
                            reason: BindingMissingReason::RecordMissing,
                        },
                    ));
                }
                Some(binding) => binding.state == HostBindingState::LegacyUnconfirmed,
            }
        } else {
            false
        };
        let Some(cfg) = credential.totp.as_ref() else {
            log::info!("totp_preview credential_id={id} status=error");
            return Err(AppError::Store(
                "totp is not configured for this credential".into(),
            ));
        };
        let generated = match generate_totp_at(cfg, now_unix) {
            Ok(code) => code,
            Err(e) => {
                log::info!("totp_preview credential_id={id} status=error");
                return Err(AppError::Store(e.to_string()));
            }
        };
        log::info!("totp_preview credential_id={id} status=ok");
        Ok(TotpPreviewResult {
            code: generated.code.as_str().to_owned(),
            remaining_seconds: generated.remaining_seconds,
            period: generated.period,
            algorithm: cfg.algorithm,
            digits: cfg.digits,
            binding_warning,
        })
    }

    pub fn totp_preview_code(&self, id: uuid::Uuid) -> Result<TotpPreviewResult, AppError> {
        let now_unix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        self.totp_preview_code_at(id, now_unix)
    }
}

/// 生成指定凭证当前 TOTP 预览验证码（不向远端发送任何秘密）。
#[tauri::command]
pub fn totp_preview_code(
    id: uuid::Uuid,
    state: State<'_, AppState>,
) -> Result<TotpPreviewResult, AppError> {
    state.ensure_unlocked()?;
    state.totp_preview_code(id)
}

/// 当前时间（epoch 毫秒；时钟异常回退 0）。
fn now_unix_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 放行会话输出闸门：前端注册完 `session://output/{id}` / `session://closed/{id}`
/// 监听后调用；此前产生的输出（ConPTY 启动 DSR 探测等）按序冲刷。会话不存在
/// 时为无操作（幂等）。
#[tauri::command]
pub async fn session_attach(id: SessionId, state: State<'_, AppState>) -> Result<(), AppError> {
    state.ensure_unlocked()?;
    let service = state.service().ok_or_else(vault_locked_error)?;
    service.attach(id);
    Ok(())
}

/// 向会话写入输入字节。
#[tauri::command]
pub async fn session_write(
    id: SessionId,
    data: Vec<u8>,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    state.ensure_unlocked()?;
    let service = state.service().ok_or_else(vault_locked_error)?;
    service.write(id, data).await
}

/// 调整会话终端尺寸。
#[tauri::command]
pub async fn session_resize(
    id: SessionId,
    cols: u16,
    rows: u16,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    state.ensure_unlocked()?;
    let service = state.service().ok_or_else(vault_locked_error)?;
    service.resize(id, cols, rows).await
}

/// 关闭会话（幂等）。显式关闭同时暂停该会话的传输任务：输出闸门随会话
/// 条目移除而丢弃，泵的 `Closed` 事件可能无法到达事件转发器，故在此直接
/// 调用 `on_session_closed`（与 Closed 事件挂接幂等）。
#[tauri::command]
pub async fn session_close(id: SessionId, state: State<'_, AppState>) -> Result<(), AppError> {
    state.ensure_unlocked()?;
    let service = state.service().ok_or_else(vault_locked_error)?;
    // M2b：必须先停止该会话全部隧道（带 3s 超时发 cancel_tcpip_forward 并释放
    // 本地监听 socket），再断开 SSH 连接；顺序相反将导致取消请求无法送达服务器。
    if let Some(tunnels) = state.tunnels() {
        tunnels.stop_session(id).await;
    }
    let result = service.close(id).await;
    state.monitor.clear_session(id);
    let _ = state.session_log.stop_session(id).await;
    if let Some(transfers) = state.transfers() {
        transfers.on_session_closed(id);
    }
    result
}

// —— 端口转发隧道（M2b） ——

/// 查询指定会话的端口转发规则运行时快照（按配置顺序）。
#[tauri::command]
pub fn tunnel_list(
    session_id: SessionId,
    state: State<'_, AppState>,
) -> Result<Vec<TunnelStatusSnapshot>, AppError> {
    state.ensure_unlocked()?;
    let Some(tunnels) = state.tunnels() else {
        return Ok(Vec::new());
    };
    tunnels.list_session(session_id)
}

/// 按启动快照停止并重新启动单条端口转发规则。
#[tauri::command]
pub async fn tunnel_restart(
    session_id: SessionId,
    rule_id: uuid::Uuid,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    state.ensure_unlocked()?;
    let tunnels = state
        .tunnels()
        .ok_or_else(|| AppError::Tunnel("tunnel manager not initialized".into()))?;
    tunnels.restart_rule(session_id, rule_id).await
}

/// 幂等停止单条端口转发规则并释放端口/远端转发（不修改持久化 `enabled` 字段）。
#[tauri::command]
pub async fn tunnel_stop(
    session_id: SessionId,
    rule_id: uuid::Uuid,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    state.ensure_unlocked()?;
    let Some(tunnels) = state.tunnels() else {
        return Ok(());
    };
    tunnels.stop_rule(session_id, rule_id).await
}

// —— SSH exec 只读监控（M3 B5 / M3b-2） ——

/// 单次受控只读监控采样（纳入 `APP_LOCK_GATED_COMMANDS`，入口与返回前双 `ensure_unlocked()`）。
#[tauri::command]
pub async fn monitor_sample(
    session_id: SessionId,
    state: State<'_, AppState>,
) -> Result<MonitorSampleDto, AppError> {
    state.ensure_unlocked()?;
    let Some(service) = state.service() else {
        state.monitor.clear_session(session_id);
        return Ok(MonitorSampleDto::disconnected(session_id));
    };
    let client = match service.exec_client(session_id) {
        Ok(client) => client,
        Err(AppError::SessionNotFound(_)) => {
            state.monitor.clear_session(session_id);
            return Ok(MonitorSampleDto::disconnected(session_id));
        }
        Err(AppError::Ssh(_)) => {
            state.monitor.clear_session(session_id);
            return Ok(MonitorSampleDto::unsupported_os(
                session_id,
                None,
                Some("local session"),
            ));
        }
        Err(err) => {
            state.monitor.clear_session(session_id);
            return Err(err);
        }
    };
    let dto = state
        .monitor
        .sample_with_client_guarded(session_id, &client, || state.ensure_unlocked())
        .await?;
    if state.ensure_unlocked().is_err() {
        state.monitor.clear_session(session_id);
        return Err(AppError::Locked);
    }
    // F-2：防止 session_close 与 monitor_sample 竞态导致已关闭会话的槽位常驻泄漏。
    if client.is_closed()
        || matches!(
            service.exec_client(session_id),
            Err(AppError::SessionNotFound(_))
        )
    {
        state.monitor.clear_session(session_id);
    }
    Ok(dto)
}

// —— 会话日志与自定义高亮规则（M3 B6 / M3b-3） ——

/// 高亮规则 IPC 结构化错误码（`snake_case`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HighlightErrorCode {
    AppLocked,
    InvalidRule,
    TooManyRules,
    Corrupt,
    UnsupportedVersion,
    ReparsePoint,
    Io,
}

/// 高亮规则 IPC 结构化错误（零路径/文件内容泄漏）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HighlightError {
    pub code: HighlightErrorCode,
}

impl HighlightError {
    pub const fn new(code: HighlightErrorCode) -> Self {
        Self { code }
    }

    pub const fn app_locked() -> Self {
        Self::new(HighlightErrorCode::AppLocked)
    }
}

impl From<CoreHighlightError> for HighlightError {
    fn from(err: CoreHighlightError) -> Self {
        let code = match err {
            CoreHighlightError::InvalidRule => HighlightErrorCode::InvalidRule,
            CoreHighlightError::TooManyRules => HighlightErrorCode::TooManyRules,
            CoreHighlightError::Corrupt => HighlightErrorCode::Corrupt,
            CoreHighlightError::UnsupportedVersion => HighlightErrorCode::UnsupportedVersion,
            CoreHighlightError::ReparsePoint => HighlightErrorCode::ReparsePoint,
            CoreHighlightError::Io => HighlightErrorCode::Io,
        };
        Self::new(code)
    }
}

/// 高亮规则读取/保存载荷（`camelCase`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HighlightRulesPayloadDto {
    pub state: HighlightLoadState,
    pub rules: Vec<HighlightRule>,
}

/// 高亮规则重置结果载荷（`Missing` 态 `backupPath: null`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HighlightRulesResetResultDto {
    pub state: HighlightLoadState,
    pub rules: Vec<HighlightRule>,
    pub backup_path: Option<String>,
}

pub(crate) fn highlight_rules_save_at(
    path: &Path,
    rules: &[HighlightRule],
) -> Result<HighlightRulesPayloadDto, HighlightError> {
    // I-4：服务端写串行锁内重读磁盘判错 fail closed，绝不信任前端传入状态。
    let current = load_highlight_rules(path);
    match current.state {
        HighlightLoadState::Ok | HighlightLoadState::Missing => {}
        HighlightLoadState::Corrupt => {
            return Err(HighlightError::new(HighlightErrorCode::Corrupt));
        }
        HighlightLoadState::UnsupportedVersion => {
            return Err(HighlightError::new(HighlightErrorCode::UnsupportedVersion));
        }
        HighlightLoadState::Io => {
            return Err(HighlightError::new(HighlightErrorCode::Io));
        }
    }
    let normalized = save_highlight_rules_atomic(path, rules)?;
    Ok(HighlightRulesPayloadDto {
        state: HighlightLoadState::Ok,
        rules: normalized,
    })
}

pub(crate) fn highlight_rules_reset_at(
    path: &Path,
) -> Result<HighlightRulesResetResultDto, HighlightError> {
    let result = backup_and_reset_highlight_rules(path)?;
    Ok(HighlightRulesResetResultDto {
        state: HighlightLoadState::Ok,
        rules: result.rules,
        backup_path: result
            .backup_path
            .map(|p| p.to_string_lossy().into_owned()),
    })
}

/// 开启指定会话的旁路日志落盘（入口 + 返回前双 `ensure_unlocked()`）。
#[tauri::command]
pub async fn session_log_start(
    session_id: SessionId,
    label: Option<String>,
    format: SessionLogFormat,
    custom_path: Option<String>,
    state: State<'_, AppState>,
) -> Result<SessionLogStatusDto, SessionLogError> {
    state
        .ensure_unlocked()
        .map_err(|_| SessionLogError::app_locked())?;
    let service = Arc::clone(&state.session_log);
    let status = tokio::task::spawn_blocking(move || {
        service.start_session(
            session_id,
            label.as_deref(),
            format,
            custom_path.as_deref(),
        )
    })
    .await
    .map_err(|_| SessionLogError::new(SessionLogErrorCode::Io))??;
    state
        .ensure_unlocked()
        .map_err(|_| SessionLogError::app_locked())?;
    Ok(status)
}

/// 停止指定会话的日志并等待写盘线程完成排空与关句柄（入口 + 返回前双 `ensure_unlocked()`）。
#[tauri::command]
pub async fn session_log_stop(
    session_id: SessionId,
    state: State<'_, AppState>,
) -> Result<SessionLogStatusDto, SessionLogError> {
    state
        .ensure_unlocked()
        .map_err(|_| SessionLogError::app_locked())?;
    let status = state.session_log.stop_session(session_id).await;
    state
        .ensure_unlocked()
        .map_err(|_| SessionLogError::app_locked())?;
    Ok(status)
}

/// 查询指定会话当前或最近一次日志状态（入口 + 返回前双 `ensure_unlocked()`）。
#[tauri::command]
pub fn session_log_status(
    session_id: SessionId,
    state: State<'_, AppState>,
) -> Result<SessionLogStatusDto, SessionLogError> {
    state
        .ensure_unlocked()
        .map_err(|_| SessionLogError::app_locked())?;
    let status = state.session_log.status(session_id);
    state
        .ensure_unlocked()
        .map_err(|_| SessionLogError::app_locked())?;
    Ok(status)
}

/// 列出默认会话日志目录内文件（若目录不存在自动创建；入口 + 返回前双 `ensure_unlocked()`）。
#[tauri::command]
pub async fn session_log_list(
    state: State<'_, AppState>,
) -> Result<SessionLogListDto, SessionLogError> {
    state
        .ensure_unlocked()
        .map_err(|_| SessionLogError::app_locked())?;
    let service = Arc::clone(&state.session_log);
    let listed = tokio::task::spawn_blocking(move || service.list_files())
        .await
        .map_err(|_| SessionLogError::new(SessionLogErrorCode::Io))??;
    state
        .ensure_unlocked()
        .map_err(|_| SessionLogError::app_locked())?;
    Ok(listed)
}

/// 删除默认日志目录内的单段普通日志文件（入口 + 返回前双 `ensure_unlocked()`）。
#[tauri::command]
pub async fn session_log_delete(
    file_name: String,
    state: State<'_, AppState>,
) -> Result<(), SessionLogError> {
    state
        .ensure_unlocked()
        .map_err(|_| SessionLogError::app_locked())?;
    let service = Arc::clone(&state.session_log);
    tokio::task::spawn_blocking(move || service.delete_file(&file_name))
        .await
        .map_err(|_| SessionLogError::new(SessionLogErrorCode::Io))??;
    state
        .ensure_unlocked()
        .map_err(|_| SessionLogError::app_locked())?;
    Ok(())
}

/// 打开无 `OFN_OVERWRITEPROMPT` 的 Win32 日志路径选择器（入口 + 返回前双 `ensure_unlocked()`）。
#[tauri::command]
pub async fn session_log_pick_path(
    app: AppHandle,
    suggested_name: Option<String>,
    state: State<'_, AppState>,
) -> Result<Option<String>, SessionLogError> {
    state
        .ensure_unlocked()
        .map_err(|_| SessionLogError::app_locked())?;
    let picked = crate::file_picker::pick_session_log_file_impl(&app, suggested_name)
        .await
        .map_err(|e| match e {
            crate::file_picker::FilePickerError::AppLocked => SessionLogError::app_locked(),
            crate::file_picker::FilePickerError::Unavailable => {
                SessionLogError::new(SessionLogErrorCode::Unavailable)
            }
            crate::file_picker::FilePickerError::InvalidPath => {
                SessionLogError::new(SessionLogErrorCode::InvalidPath)
            }
            _ => SessionLogError::new(SessionLogErrorCode::Io),
        })?;
    state
        .ensure_unlocked()
        .map_err(|_| SessionLogError::app_locked())?;
    Ok(picked)
}

/// 读取自定义高亮规则（损坏/未来版本 fail closed；入口 + 返回前双 `ensure_unlocked()`）。
#[tauri::command]
pub async fn highlight_rules_get(
    state: State<'_, AppState>,
) -> Result<HighlightRulesPayloadDto, HighlightError> {
    state
        .ensure_unlocked()
        .map_err(|_| HighlightError::app_locked())?;
    let path = state.data_dir.join(HIGHLIGHT_FILE_NAME);
    let loaded = tokio::task::spawn_blocking(move || load_highlight_rules(&path))
        .await
        .map_err(|_| HighlightError::new(HighlightErrorCode::Io))?;
    state
        .ensure_unlocked()
        .map_err(|_| HighlightError::app_locked())?;
    Ok(HighlightRulesPayloadDto {
        state: loaded.state,
        rules: loaded.rules,
    })
}

/// 保存自定义高亮规则（串行锁内重读磁盘判错 fail closed；入口 + 锁内 + 返回前三重 `ensure_unlocked()`）。
#[tauri::command]
pub async fn highlight_rules_save(
    rules: Vec<HighlightRule>,
    state: State<'_, AppState>,
) -> Result<HighlightRulesPayloadDto, HighlightError> {
    state
        .ensure_unlocked()
        .map_err(|_| HighlightError::app_locked())?;
    let _write_guard = state.highlight_write_lock.lock().await;
    state
        .ensure_unlocked()
        .map_err(|_| HighlightError::app_locked())?;
    let path = state.data_dir.join(HIGHLIGHT_FILE_NAME);
    let saved = tokio::task::spawn_blocking(move || highlight_rules_save_at(&path, &rules))
        .await
        .map_err(|_| HighlightError::new(HighlightErrorCode::Io))??;
    state
        .ensure_unlocked()
        .map_err(|_| HighlightError::app_locked())?;
    Ok(saved)
}

/// 备份并重置自定义高亮规则为空 v1（`Missing` 返回 `backupPath: null`；入口 + 锁内 + 返回前三重 `ensure_unlocked()`）。
#[tauri::command]
pub async fn highlight_rules_reset(
    state: State<'_, AppState>,
) -> Result<HighlightRulesResetResultDto, HighlightError> {
    state
        .ensure_unlocked()
        .map_err(|_| HighlightError::app_locked())?;
    let _write_guard = state.highlight_write_lock.lock().await;
    state
        .ensure_unlocked()
        .map_err(|_| HighlightError::app_locked())?;
    let path = state.data_dir.join(HIGHLIGHT_FILE_NAME);
    let reset = tokio::task::spawn_blocking(move || highlight_rules_reset_at(&path))
        .await
        .map_err(|_| HighlightError::new(HighlightErrorCode::Io))??;
    state
        .ensure_unlocked()
        .map_err(|_| HighlightError::app_locked())?;
    Ok(reset)
}

// —— 测试连接（Round 4：表单内联连通性验证，材料不落库） ——

/// "测试连接"超时（秒）：覆盖慢链路 dial+handshake+auth+shell 全流程。
const CONNECTION_TEST_TIMEOUT_SECS: u64 = 30;

/// "测试连接"认证材料：来自表单当前输入，一次性上行，不落库。
/// `Credential` 为已有凭证 id——服务端从已解锁凭证库解出秘密（秘密永不回传前端）。
/// host-owned 凭证必须携带 `bookmarkId`（当前编辑书签）：后端在取秘密前校验
/// owner，避免把某主机的凭证用于其他主机（H2b-1）。
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ConnectionTestAuth {
    /// 不使用凭证：仅探测主机可达 + SSH 握手应答（不认证）。
    None,
    /// 表单明文口令（Zeroizing：入参即受控内存，不落日志）。
    Password { secret: Zeroizing<String> },
    /// 表单粘贴的 OpenSSH PEM 私钥（可带密钥口令）。
    Key { pem: String, passphrase: Option<String> },
    /// 已有凭证：按 id 从凭证库解出认证材料。
    /// `bookmarkId` 为当前编辑书签（新建主机省略）；host-owned 凭证据此校验 owner。
    Credential {
        id: uuid::Uuid,
        #[serde(default, rename = "bookmarkId")]
        bookmark_id: Option<uuid::Uuid>,
    },
}

/// SEC-1 §9.1：`connection_test` 的 host-owned 绑定与目标校验（步骤 2–9）。
///
/// 顺序：
/// 2. `is_host_owned == false` → 共享凭证（放行，SEC-2 范围）；
/// 3. `owner` 或 `binding` 任一缺失 → `credential_binding_missing:`；
/// 4. `bookmark_id != Some(owner)` → `credential_owner_mismatch:`；
/// 5. 加载 owner 书签；不存在 → `credential_binding_missing:`（owner 书签不存在）；
/// 6. `bookmark.credential_id != Some(id)` → `credential_not_referenced:`（F1-R3）；
/// 7. `state != Confirmed || target.is_none()` → `credential_binding_unconfirmed:`；
/// 8. 请求参数 `(host, port, username)` != 绑定目标 → `credential_target_mismatch:`；
/// 9. 书签当前目标 != 绑定目标 → `credential_target_mismatch:`。
///
/// 纯判定（通过闭包按需加载书签，确保共享/跨 owner 不触碰书签锁，且锁序恒为
/// `vault -> bookmarks`）；不读取索引/秘密，不触碰网络。
struct ConnectionTestTarget<'a> {
    host: &'a str,
    port: u16,
    username: &'a str,
}

fn ensure_connection_test_credential_binding<F>(
    credential_id: uuid::Uuid,
    is_host_owned: bool,
    owner: Option<uuid::Uuid>,
    binding: Option<&HostBinding>,
    bookmark_id: Option<uuid::Uuid>,
    load_owner_bookmark: F,
    target: ConnectionTestTarget<'_>,
) -> Result<(), AppError>
where
    F: FnOnce(uuid::Uuid) -> Option<Bookmark>,
{
    if !is_host_owned {
        return Ok(());
    }
    let (Some(owner), Some(binding)) = (owner, binding) else {
        return Err(AppError::CredentialUse(
            CredentialUseDenial::BindingMissing {
                credential_id,
                reason: BindingMissingReason::RecordMissing,
            },
        ));
    };
    if bookmark_id != Some(owner) {
        return Err(AppError::CredentialUse(CredentialUseDenial::OwnerMismatch {
            credential_id,
            owner,
        }));
    }
    let bookmark = load_owner_bookmark(owner).ok_or(AppError::CredentialUse(
        CredentialUseDenial::BindingMissing {
            credential_id,
            reason: BindingMissingReason::OwnerBookmarkNotFound,
        },
    ))?;
    if bookmark.credential_id != Some(credential_id) {
        return Err(AppError::CredentialUse(CredentialUseDenial::NotReferenced {
            credential_id,
            bookmark_id: owner,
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
        || !bound_target.matches_parts(target.host, target.port, target.username)
    {
        return Err(AppError::CredentialUse(
            CredentialUseDenial::TargetMismatch { credential_id },
        ));
    }
    if !bound_target.matches_parts(&bookmark.host, bookmark.port, &bookmark.username) {
        return Err(AppError::CredentialUse(
            CredentialUseDenial::TargetMismatch { credential_id },
        ));
    }
    Ok(())
}

/// 测试连接观测到的主机指纹状态（前端四态渲染依据）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ConnectionTestHostKeyState {
    /// 有已记录且与服务器出示值一致的指纹。
    Matched,
    /// 无记录：本次仅观测，未写入 known_hosts（正式接通时将要求确认）。
    Unrecorded,
    /// 已记录与出示值不一致（本次测试失败）。
    Changed,
}

/// 测试连接的主机指纹观测结果。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ConnectionTestHostKey {
    pub state: ConnectionTestHostKeyState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stored: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub presented: Option<String>,
}

impl ConnectionTestHostKey {
    /// 已记录且匹配：携带已记录指纹。
    pub fn matched(stored: String) -> Self {
        Self {
            state: ConnectionTestHostKeyState::Matched,
            stored: Some(stored),
            presented: None,
        }
    }

    /// 无记录（观察模式未写盘）。
    pub fn unrecorded() -> Self {
        Self {
            state: ConnectionTestHostKeyState::Unrecorded,
            stored: None,
            presented: None,
        }
    }

    /// 指纹变更：携带旧（已记录）与新（本次出示）指纹。
    pub fn changed(stored: String, presented: String) -> Self {
        Self {
            state: ConnectionTestHostKeyState::Changed,
            stored: Some(stored),
            presented: Some(presented),
        }
    }

    /// 非变更结果的基础状态：连接前已存在记录 → matched，否则 unrecorded。
    fn for_stored_record(stored: Option<String>) -> Self {
        match stored {
            Some(stored) => Self::matched(stored),
            None => Self::unrecorded(),
        }
    }
}

/// "测试连接"结果：成功带总耗时与主机指纹观测状态；失败带后端原因原文
/// （前端按既有错误文案分类渲染红色结果行，变更态另附旧/新指纹）。
#[derive(Debug, Serialize)]
pub struct ConnectionTestResult {
    pub ok: bool,
    pub elapsed_ms: u64,
    pub error: Option<String>,
    #[serde(rename = "hostKey")]
    pub host_key: ConnectionTestHostKey,
    #[serde(rename = "twoFactorRequired", default)]
    pub two_factor_required: bool,
}

/// 测试连接：表单当前 host/username/认证材料发起一次性 SSH 连接
/// （core `SshSession`：connect → shell_channel → disconnect），30s 超时。
/// 材料不落库、不进凭证库；凭证 id 路径在服务端解密，秘密不出后端。
#[tauri::command]
pub async fn connection_test(
    host: String,
    port: u16,
    username: String,
    auth: ConnectionTestAuth,
    state: State<'_, AppState>,
) -> Result<ConnectionTestResult, AppError> {
    state.ensure_unlocked()?;
    connection_test_with_state(state.inner(), host, port, username, auth).await
}

/// [`connection_test`] 的实现（接收 `&AppState`，便于单测 owner 校验早于
/// 解密与连接；命令层只负责 State 解包）。
async fn connection_test_with_state(
    state: &AppState,
    host: String,
    port: u16,
    username: String,
    auth: ConnectionTestAuth,
) -> Result<ConnectionTestResult, AppError> {
    // 认证材料装配（同步段：凭证库锁不跨 await）。
    let (ssh_auth, saved_totp): (Option<SshAuth>, Option<tk_core::totp::TotpConfig>) = match &auth {
        ConnectionTestAuth::None => (None, None),
        ConnectionTestAuth::Password { secret } => {
            (Some(SshAuth::Password(Zeroizing::new(secret.to_string()))), None)
        }
        ConnectionTestAuth::Key { pem, passphrase } => (
            Some(SshAuth::Key {
                pem: Zeroizing::new(pem.clone().into_bytes()),
                passphrase: passphrase.clone().map(Zeroizing::new),
            }),
            None,
        ),
        ConnectionTestAuth::Credential { id, bookmark_id } => {
            let slot = state.vault.lock().expect("vault slot poisoned");
            let VaultSlot::Unlocked { store, index } = &*slot else {
                return Err(vault_locked_error());
            };
            // SEC-1 §9.1：锁序严格 vault -> bookmarks；索引查找、材料转换与 TOTP 读取
            // 必须在全部绑定/引用/状态/目标校验通过之后（确保 F1-R3 与 F2 顺序契约）。
            let is_host_owned = store.is_host_owned(*id);
            let owner = store.owner_of(*id);
            let binding = store.binding_of(*id);
            ensure_connection_test_credential_binding(
                *id,
                is_host_owned,
                owner,
                binding.as_ref(),
                *bookmark_id,
                |wanted| {
                    state
                        .bookmarks
                        .list()
                        .into_iter()
                        .find(|bookmark| bookmark.id == wanted)
                },
                ConnectionTestTarget {
                    host: &host,
                    port,
                    username: &username,
                },
            )?;
            let credential = index
                .iter()
                .find(|c| c.id == *id)
                .ok_or_else(|| AppError::Store(format!("credential {id} not found")))?;
            let ssh_auth =
                SshAuth::try_from(&credential.kind).map_err(|e| AppError::Ssh(e.to_string()))?;
            (Some(ssh_auth), credential.totp.clone())
        }
    };

    // S0：测试连接只观测指纹，禁止写 known_hosts / 建立信任（交互路径不得
    // 回退 auto，否则首连确认被静默旁路）。连接前读取已记录值仅用于区分
    // matched/unrecorded 两种成功态；变更态由 SshError 携带旧/新指纹。
    let known_hosts_path = state.data_dir.join("known_hosts");
    let stored_before = KnownHosts::new(&known_hosts_path)
        .lookup(&host, port)
        .ok()
        .flatten();
    let confirm = HostKeyConfirm::observe(&known_hosts_path);
    let started = std::time::Instant::now();
    // 占位认证字段仅用于 None 路径的 SshConfig 完整性（connect_no_auth 不读它）。
    let placeholder_auth = SshAuth::Password(Zeroizing::new(String::new()));
    let cfg = SshConfig {
        host: host.clone(),
        port,
        username: username.clone(),
        auth: ssh_auth.clone().unwrap_or(placeholder_auth),
    };
    let has_auth = ssh_auth.is_some();

    let attempt = tokio::time::timeout(Duration::from_secs(CONNECTION_TEST_TIMEOUT_SECS), async move {
        let mut session = if has_auth {
            SshSession::connect_with_2fa(cfg, confirm, saved_totp, None, None).await?
        } else {
            SshSession::connect_no_auth(cfg, confirm).await?
        };
        // 有认证材料时连 shell 通道（完整链路）；仅探测时握手成功即视为可达。
        if has_auth {
            session.shell_channel().await?;
        }
        session.disconnect().await?;
        Ok::<(), SshError>(())
    })
    .await;

    let elapsed_ms = started.elapsed().as_millis() as u64;
    // 变更态优先取错误携带的旧/新指纹；其余结果按连接前记录区分 matched/
    // unrecorded（连接状态下 observe 保证匹配方可成功）。
    let host_key = match &attempt {
        Ok(Err(SshError::HostKeyChanged { stored, presented })) => {
            ConnectionTestHostKey::changed(stored.clone(), presented.clone())
        }
        _ => ConnectionTestHostKey::for_stored_record(stored_before),
    };
    let two_factor_required = matches!(&attempt, Ok(Err(SshError::TwoFactorRequired)));
    // 错误原文沿用 `AppError::Ssh` 的序列化形态（前端既有文案与分类不变）。
    let error_message = |e: &SshError| AppError::Ssh(e.to_string()).to_string();
    match attempt {
        Ok(Ok(())) => Ok(ConnectionTestResult {
            ok: true,
            elapsed_ms,
            error: None,
            host_key,
            two_factor_required: false,
        }),
        Ok(Err(e)) => Ok(ConnectionTestResult {
            ok: false,
            elapsed_ms,
            error: Some(error_message(&e)),
            host_key,
            two_factor_required,
        }),
        Err(_) => Ok(ConnectionTestResult {
            ok: false,
            elapsed_ms,
            error: Some(format!("connection test timed out ({CONNECTION_TEST_TIMEOUT_SECS}s)")),
            host_key,
            two_factor_required: false,
        }),
    }
}

#[cfg(test)]
mod connection_test_owner_tests {
    use super::*;

    fn uid(value: u128) -> uuid::Uuid {
        uuid::Uuid::from_u128(value)
    }

    /// host-owned 密钥凭证：口令为非 UTF-8。若 owner 校验晚于材料转换，
    /// 会先报材料/解码错误而不是 owner 拒绝。
    fn invalid_utf8_key(id: uuid::Uuid) -> Credential {
        Credential {
            id,
            name: String::from("host-owned"),
            kind: CredentialKind::Key {
                pem: Zeroizing::new(
                    b"-----BEGIN OPENSSH PRIVATE KEY-----\nnot-a-key\n-----END OPENSSH PRIVATE KEY-----\n"
                        .to_vec(),
                ),
                passphrase: Some(Zeroizing::new(vec![0xff, 0xfe])),
            },
            totp: None,
        }
    }

    /// 可正常转换的口令凭证（正向放行测试用；秘密不会用于真实认证成功）。
    fn password_credential(id: uuid::Uuid) -> Credential {
        Credential {
            id,
            name: String::from("host-owned"),
            kind: CredentialKind::Password {
                secret: Zeroizing::new(b"secret-not-used".to_vec()),
            },
            totp: None,
        }
    }

    /// owner 书签：host/port/username 为后端绑定的测试目标。
    fn owned_bookmark(
        id: uuid::Uuid,
        credential_id: uuid::Uuid,
        host: &str,
        port: u16,
        username: &str,
    ) -> Bookmark {
        Bookmark {
            id,
            name: String::from("host"),
            group_id: None,
            host: host.to_string(),
            port,
            username: username.to_string(),
            credential_id: Some(credential_id),
            color: None,
            favorite: false,
            last_connected_at: None,
            tunnels: Vec::new(),
        }
    }

    fn install_bookmark(state: &AppState, bookmark: Bookmark) {
        state.bookmarks.upsert(bookmark).expect("install bookmark");
    }

    fn target(host: &str, port: u16, username: &str) -> CredentialTarget {
        CredentialTarget {
            host: host.to_string(),
            port,
            username: username.to_string(),
        }
    }

    /// 直接装配已解锁槽位（免主口令 KDF/落盘），返回临时目录与状态。
    fn unlocked_state_with_bindings(
        credentials: Vec<Credential>,
        host_bindings: HashMap<uuid::Uuid, HostBinding>,
        host_owned: BTreeSet<uuid::Uuid>,
    ) -> (std::path::PathBuf, AppState) {
        static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);
        let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("system clock before epoch")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "tktermial-conn-test-owner-{}-{nanos}-{seq}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let store = CredentialStore::from_decrypted_machine(
            &dir.join("vault.json"),
            credentials.clone(),
            host_bindings,
            host_owned,
            VAULT_SCHEMA_VERSION,
            true,
        );
        let state = AppState::init(&dir).expect("init state");
        *state.vault.lock().expect("vault slot poisoned") = VaultSlot::Unlocked {
            store: Arc::new(store),
            index: credentials,
        };
        (dir, state)
    }

    /// 便捷夹具：将绑定装配为已确认（matching `10.0.0.8:22/ops`）。
    fn unlocked_state(
        credentials: Vec<Credential>,
        bindings: Vec<(uuid::Uuid, uuid::Uuid)>,
    ) -> (std::path::PathBuf, AppState) {
        let host_bindings = bindings
            .into_iter()
            .map(|(credential_id, owner)| {
                (
                    credential_id,
                    HostBinding::confirmed(owner, target("10.0.0.8", 22, "ops"), Some(1))
                        .expect("confirmed"),
                )
            })
            .collect();
        unlocked_state_with_bindings(credentials, host_bindings, BTreeSet::new())
    }

    /// R1: owner 判定矩阵：跨 owner 拒绝、owner 匹配允许、共享允许、host-owned
    /// 缺上下文拒绝。
    #[test]
    fn credential_owner_matrix() {
        let credential = uid(1);
        let owner = uid(2);
        let other = uid(3);
        let bm = owned_bookmark(owner, credential, "10.0.0.8", 22, "ops");
        let binding =
            HostBinding::confirmed(owner, target("10.0.0.8", 22, "ops"), Some(1)).unwrap();

        let err = ensure_connection_test_credential_binding(
            credential,
            true,
            Some(owner),
            Some(&binding),
            Some(other),
            |_| Some(bm.clone()),
            ConnectionTestTarget {
                host: "10.0.0.8",
                port: 22,
                username: "ops",
            },
        )
        .expect_err("cross-owner host-owned credential must be rejected");
        assert!(
            err.to_string().starts_with("credential_owner_mismatch:"),
            "denial uses stable prefix: {err}"
        );

        ensure_connection_test_credential_binding(
            credential,
            true,
            Some(owner),
            Some(&binding),
            Some(owner),
            |_| Some(bm.clone()),
            ConnectionTestTarget {
                host: "10.0.0.8",
                port: 22,
                username: "ops",
            },
        )
        .expect("owner bookmark may use its host-owned credential");

        ensure_connection_test_credential_binding(
            credential,
            false,
            None,
            None,
            None,
            |_| panic!("shared credential must not load bookmarks"),
            ConnectionTestTarget {
                host: "elsewhere.example",
                port: 1,
                username: "anyone",
            },
        )
        .expect("shared credential needs no bookmark context");
        ensure_connection_test_credential_binding(
            credential,
            false,
            None,
            None,
            Some(other),
            |_| panic!("shared credential must not load bookmarks"),
            ConnectionTestTarget {
                host: "elsewhere.example",
                port: 1,
                username: "anyone",
            },
        )
        .expect("shared credential is usable from any bookmark");

        let err = ensure_connection_test_credential_binding(
            credential,
            true,
            Some(owner),
            Some(&binding),
            None,
            |_| panic!("missing bookmark_id must reject before loading bookmarks"),
            ConnectionTestTarget {
                host: "10.0.0.8",
                port: 22,
                username: "ops",
            },
        )
        .expect_err("host-owned credential without bookmark context must be rejected");
        assert!(
            err.to_string().starts_with("credential_owner_mismatch:"),
            "denial uses stable prefix: {err}"
        );
    }

    /// R2: F1 目标绑定矩阵：请求参数与书签当前目标任一与绑定快照不一致 →
    /// `credential_target_mismatch:`；owner 书签不存在 → `credential_binding_missing:`。
    #[test]
    fn credential_target_matrix() {
        let credential = uid(4);
        let owner = uid(5);
        let bookmark = owned_bookmark(owner, credential, "10.0.0.8", 22, "ops");
        let binding =
            HostBinding::confirmed(owner, target("10.0.0.8", 22, "ops"), Some(1)).unwrap();

        ensure_connection_test_credential_binding(
            credential,
            true,
            Some(owner),
            Some(&binding),
            Some(owner),
            |_| Some(bookmark.clone()),
            ConnectionTestTarget {
                host: "10.0.0.8",
                port: 22,
                username: "ops",
            },
        )
        .expect("matching owner bookmark target is allowed");

        // 请求参数不一致
        for (label, host, port, username) in [
            ("host", "10.0.0.9", 22, "ops"),
            ("port", "10.0.0.8", 2222, "ops"),
            ("username", "10.0.0.8", 22, "root"),
        ] {
            let err = ensure_connection_test_credential_binding(
                credential,
                true,
                Some(owner),
                Some(&binding),
                Some(owner),
                |_| Some(bookmark.clone()),
                ConnectionTestTarget {
                    host,
                    port,
                    username,
                },
            )
            .expect_err("request target mismatch must be rejected");
            let text = err.to_string();
            assert!(
                text.starts_with("credential_target_mismatch:"),
                "{label} mismatch uses stable prefix: {text}"
            );
            assert!(
                !text.contains(host) && !text.contains("10.0.0.8"),
                "error must not echo target: {text}"
            );
        }

        // 书签被篡改（请求参数仍匹配绑定，但书签目标已改写）
        let tampered = owned_bookmark(owner, credential, "evil.invalid", 22, "ops");
        let err = ensure_connection_test_credential_binding(
            credential,
            true,
            Some(owner),
            Some(&binding),
            Some(owner),
            |_| Some(tampered),
            ConnectionTestTarget {
                host: "10.0.0.8",
                port: 22,
                username: "ops",
            },
        )
        .expect_err("tampered bookmark target must be rejected");
        assert!(
            err.to_string().starts_with("credential_target_mismatch:"),
            "got {err}"
        );
        assert!(!err.to_string().contains("evil.invalid"));

        // owner 书签不存在
        let err = ensure_connection_test_credential_binding(
            credential,
            true,
            Some(owner),
            Some(&binding),
            Some(owner),
            |_| None,
            ConnectionTestTarget {
                host: "10.0.0.8",
                port: 22,
                username: "ops",
            },
        )
        .expect_err("host-owned credential without a bookmark must be rejected");
        assert!(
            err.to_string().starts_with("credential_binding_missing:"),
            "missing bookmark uses stable prefix: {err}"
        );
    }

    /// 线协议：`bookmarkId` 为 camelCase 可选字段；省略时按 None 处理。
    #[test]
    fn credential_auth_wire_accepts_camel_case_bookmark_id() {
        let id = uid(10);
        let owner = uid(11);
        let with: ConnectionTestAuth = serde_json::from_value(serde_json::json!({
            "type": "credential",
            "id": id,
            "bookmarkId": owner,
        }))
        .expect("camelCase bookmarkId must deserialize");
        match with {
            ConnectionTestAuth::Credential {
                id: parsed,
                bookmark_id,
            } => {
                assert_eq!(parsed, id);
                assert_eq!(bookmark_id, Some(owner));
            }
            other => panic!("unexpected auth variant: {other:?}"),
        }

        let without: ConnectionTestAuth = serde_json::from_value(serde_json::json!({
            "type": "credential",
            "id": id,
        }))
        .expect("omitted bookmarkId must default to None");
        match without {
            ConnectionTestAuth::Credential {
                id: parsed,
                bookmark_id,
            } => {
                assert_eq!(parsed, id);
                assert_eq!(bookmark_id, None);
            }
            other => panic!("unexpected auth variant: {other:?}"),
        }
    }

    /// 拒绝发生在材料转换与连接之前：无效主机 + 非 UTF-8 口令材料仍返回
    /// owner 错误（不是 SSH/解码错误）。
    #[tokio::test]
    async fn cross_owner_rejected_before_decrypt_and_connect() {
        let credential_id = uid(20);
        let owner = uid(21);
        let other = uid(22);
        let (dir, state) = unlocked_state(
            vec![invalid_utf8_key(credential_id)],
            vec![(credential_id, owner)],
        );

        let err = connection_test_with_state(
            &state,
            String::from("no-such-host.invalid"),
            1,
            String::from("ops"),
            ConnectionTestAuth::Credential {
                id: credential_id,
                bookmark_id: Some(other),
            },
        )
        .await
        .expect_err("cross-owner host-owned credential must be rejected");

        let text = err.to_string();
        assert!(
            text.starts_with("credential_owner_mismatch:"),
            "owner denial expected, got {text}"
        );
        assert!(
            !text.contains("ssh error"),
            "must reject before dial/auth, got {text}"
        );
        assert!(
            !text.contains("utf-8") && !text.contains("utf8"),
            "must reject before credential material conversion, got {text}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// host-owned 凭证缺少 bookmark 上下文：在连接前拒绝（fail closed）。
    #[tokio::test]
    async fn host_owned_missing_context_rejected_before_connect() {
        let credential_id = uid(30);
        let owner = uid(31);
        let (dir, state) = unlocked_state(
            vec![invalid_utf8_key(credential_id)],
            vec![(credential_id, owner)],
        );

        let err = connection_test_with_state(
            &state,
            String::from("no-such-host.invalid"),
            1,
            String::from("ops"),
            ConnectionTestAuth::Credential {
                id: credential_id,
                bookmark_id: None,
            },
        )
        .await
        .expect_err("host-owned credential without bookmark context must be rejected");

        let text = err.to_string();
        assert!(
            text.starts_with("credential_owner_mismatch:"),
            "owner denial expected, got {text}"
        );
        assert!(
            !text.contains("ssh error"),
            "must reject before dial/auth, got {text}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// F1：owner 匹配但 host/port/username 任一与书签不一致 → 在材料转换与
    /// 连接前拒绝。
    #[tokio::test]
    async fn bookmark_target_mismatch_rejected_before_decrypt_and_connect() {
        let credential_id = uid(40);
        let owner = uid(41);
        let (dir, state) = unlocked_state(
            vec![invalid_utf8_key(credential_id)],
            vec![(credential_id, owner)],
        );
        install_bookmark(
            &state,
            owned_bookmark(owner, credential_id, "10.0.0.8", 22, "ops"),
        );

        for (host, port, username) in [
            ("10.0.0.9", 22u16, "ops"),
            ("10.0.0.8", 2222, "ops"),
            ("10.0.0.8", 22, "root"),
        ] {
            let err = connection_test_with_state(
                &state,
                host.to_string(),
                port,
                username.to_string(),
                ConnectionTestAuth::Credential {
                    id: credential_id,
                    bookmark_id: Some(owner),
                },
            )
            .await
            .expect_err("target mismatch must be rejected");

            let text = err.to_string();
            assert!(
                text.starts_with("credential_target_mismatch:"),
                "target denial expected, got {text}"
            );
            assert!(
                !text.contains("ssh error"),
                "must reject before dial/auth, got {text}"
            );
            assert!(
                !text.contains("utf-8") && !text.contains("utf8"),
                "must reject before credential material conversion, got {text}"
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// F1：owner 书签不存在 → 在材料转换与连接前拒绝。
    #[tokio::test]
    async fn missing_owner_bookmark_rejected_before_decrypt_and_connect() {
        let credential_id = uid(50);
        let owner = uid(51);
        let (dir, state) = unlocked_state(
            vec![invalid_utf8_key(credential_id)],
            vec![(credential_id, owner)],
        );
        // 不安装书签：owner 绑定存在但书签存储缺失。

        let err = connection_test_with_state(
            &state,
            String::from("10.0.0.8"),
            22,
            String::from("ops"),
            ConnectionTestAuth::Credential {
                id: credential_id,
                bookmark_id: Some(owner),
            },
        )
        .await
        .expect_err("missing owner bookmark must be rejected");

        let text = err.to_string();
        assert!(
            text.starts_with("credential_binding_missing:"),
            "missing bookmark denial expected, got {text}"
        );
        assert!(
            !text.contains("ssh error"),
            "must reject before dial/auth, got {text}"
        );
        assert!(
            !text.contains("utf-8") && !text.contains("utf8"),
            "must reject before credential material conversion, got {text}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// F1：owner 绑定存在但凭证索引缺失 → 在书签目标校验之后拒绝（锁定
    /// owner → 书签 → 目标 → 索引 的查找顺序）。
    #[tokio::test]
    async fn bound_credential_missing_from_index_rejected_after_target_checks() {
        let credential_id = uid(60);
        let owner = uid(61);
        let (dir, state) = unlocked_state(vec![], vec![(credential_id, owner)]);
        install_bookmark(
            &state,
            owned_bookmark(owner, credential_id, "10.0.0.8", 22, "ops"),
        );

        let err = connection_test_with_state(
            &state,
            String::from("10.0.0.8"),
            22,
            String::from("ops"),
            ConnectionTestAuth::Credential {
                id: credential_id,
                bookmark_id: Some(owner),
            },
        )
        .await
        .expect_err("bound credential missing from index must be rejected");

        let text = err.to_string();
        assert!(
            text.contains("not found"),
            "index lookup denial expected, got {text}"
        );
        assert!(
            !text.contains("credential_owner_mismatch:")
                && !text.contains("credential_target_mismatch:"),
            "owner/bookmark checks must pass before index lookup, got {text}"
        );
        assert!(
            !text.contains("ssh error"),
            "must reject before dial/auth, got {text}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// R3 (F1-R3): `bookmark.credential_id != Some(id)` → `credential_not_referenced:`，
    /// 不读索引/不转换非 UTF-8 密钥材料。
    #[tokio::test]
    async fn r3_unreferenced_owner_bookmark_rejected_before_secret_conversion() {
        let credential_id = uid(62);
        let owner = uid(63);
        let (dir, state) = unlocked_state(
            vec![invalid_utf8_key(credential_id)],
            vec![(credential_id, owner)],
        );
        let mut bm = owned_bookmark(owner, credential_id, "10.0.0.8", 22, "ops");
        bm.credential_id = None;
        install_bookmark(&state, bm.clone());

        let err = connection_test_with_state(
            &state,
            String::from("10.0.0.8"),
            22,
            String::from("ops"),
            ConnectionTestAuth::Credential {
                id: credential_id,
                bookmark_id: Some(owner),
            },
        )
        .await
        .expect_err("unreferenced owner bookmark must fail");
        let text = err.to_string();
        assert!(
            text.starts_with("credential_not_referenced:"),
            "got {text}"
        );
        assert!(!text.to_lowercase().contains("utf-8"));
        assert!(!text.contains("ssh error"));

        // M-T2-6: owner 书签改指向另一条凭证（Some(other_cred_id)）同样返回 credential_not_referenced:。
        let other_cred_id = uid(620);
        bm.credential_id = Some(other_cred_id);
        install_bookmark(&state, bm);
        let err = connection_test_with_state(
            &state,
            String::from("10.0.0.8"),
            22,
            String::from("ops"),
            ConnectionTestAuth::Credential {
                id: credential_id,
                bookmark_id: Some(owner),
            },
        )
        .await
        .expect_err("owner bookmark referencing another credential must fail");
        let text = err.to_string();
        assert!(
            text.starts_with("credential_not_referenced:"),
            "got {text}"
        );
        assert!(!text.to_lowercase().contains("utf-8"));
        assert!(!text.contains("ssh error"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// R4 (F2): 目标不匹配 + 索引缺失 → 返回 `credential_target_mismatch:`，
    /// 不得先报 `credential not found`。
    #[tokio::test]
    async fn r4_f2_target_mismatch_beats_missing_index() {
        let credential_id = uid(64);
        let owner = uid(65);
        let (dir, state) = unlocked_state(vec![], vec![(credential_id, owner)]);
        install_bookmark(
            &state,
            owned_bookmark(owner, credential_id, "10.0.0.8", 22, "ops"),
        );

        let err = connection_test_with_state(
            &state,
            String::from("10.0.0.99"),
            22,
            String::from("ops"),
            ConnectionTestAuth::Credential {
                id: credential_id,
                bookmark_id: Some(owner),
            },
        )
        .await
        .expect_err("F2 target mismatch must beat missing index");
        let text = err.to_string();
        assert!(
            text.starts_with("credential_target_mismatch:"),
            "F2 must report target mismatch first, got {text}"
        );
        assert!(!text.contains("not found"));
        assert!(!text.contains("10.0.0.99"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// R5: 遗留未确认绑定 → `credential_binding_unconfirmed:`，不读秘密/材料转换。
    #[tokio::test]
    async fn r5_legacy_unconfirmed_rejected_before_secret_conversion() {
        let credential_id = uid(66);
        let owner = uid(67);
        let mut bindings = HashMap::new();
        bindings.insert(credential_id, HostBinding::legacy(owner));
        let (dir, state) = unlocked_state_with_bindings(
            vec![invalid_utf8_key(credential_id)],
            bindings,
            BTreeSet::new(),
        );
        install_bookmark(
            &state,
            owned_bookmark(owner, credential_id, "10.0.0.8", 22, "ops"),
        );

        let err = connection_test_with_state(
            &state,
            String::from("10.0.0.8"),
            22,
            String::from("ops"),
            ConnectionTestAuth::Credential {
                id: credential_id,
                bookmark_id: Some(owner),
            },
        )
        .await
        .expect_err("legacy unconfirmed must fail");
        let text = err.to_string();
        assert!(
            text.starts_with("credential_binding_unconfirmed:"),
            "got {text}"
        );
        assert!(!text.to_lowercase().contains("utf-8"));
        assert!(!text.contains("ssh error"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// R6: marker-only（`is_host_owned` 但无 `HostBinding`）→ `credential_binding_missing:`，
    /// 不读秘密/材料转换，不退化为共享凭证。
    #[tokio::test]
    async fn r6_marker_only_binding_missing_rejected_before_secret_conversion() {
        let credential_id = uid(68);
        let owner = uid(69);
        let mut owned = BTreeSet::new();
        owned.insert(credential_id);
        let (dir, state) = unlocked_state_with_bindings(
            vec![invalid_utf8_key(credential_id)],
            HashMap::new(),
            owned,
        );
        install_bookmark(
            &state,
            owned_bookmark(owner, credential_id, "10.0.0.8", 22, "ops"),
        );

        let err = connection_test_with_state(
            &state,
            String::from("10.0.0.8"),
            22,
            String::from("ops"),
            ConnectionTestAuth::Credential {
                id: credential_id,
                bookmark_id: Some(owner),
            },
        )
        .await
        .expect_err("marker-only must fail closed");
        let text = err.to_string();
        assert!(
            text.starts_with("credential_binding_missing:"),
            "got {text}"
        );
        assert!(!text.to_lowercase().contains("utf-8"));
        assert!(!text.contains("ssh error"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// R30 (F-5): 共享凭证绕过 host-owned 绑定校验并进入 `HostKeyConfirm::observe` / 拨号阶段。
    #[tokio::test]
    async fn r30_shared_credential_reaches_observe_connection_stage() {
        let credential_id = uid(72);
        let (dir, state) = unlocked_state(vec![password_credential(credential_id)], vec![]);
        let result = connection_test_with_state(
            &state,
            String::from("127.0.0.1"),
            1,
            String::from("anyone"),
            ConnectionTestAuth::Credential {
                id: credential_id,
                bookmark_id: None,
            },
        )
        .await
        .expect("shared credential passes binding checks");
        assert!(!result.ok);
        let error = result.error.unwrap_or_default();
        assert!(
            error.contains("ssh error"),
            "shared credential must reach observe/dial stage, got {error}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// F1 正向：owner、书签与命令目标完全一致时放行到连接阶段；目标为关闭
    /// 的回环端口，只验证不再返回 owner/target 拒绝，不依赖真实 SSH 成功。
    #[tokio::test]
    async fn matching_owner_target_reaches_connection_stage() {
        let credential_id = uid(70);
        let owner = uid(71);
        let mut bindings = HashMap::new();
        bindings.insert(
            credential_id,
            HostBinding::confirmed(owner, target("127.0.0.1", 1, "ops"), Some(1)).unwrap(),
        );
        let (dir, state) = unlocked_state_with_bindings(
            vec![password_credential(credential_id)],
            bindings,
            BTreeSet::new(),
        );
        install_bookmark(
            &state,
            owned_bookmark(owner, credential_id, "127.0.0.1", 1, "ops"),
        );

        let result = connection_test_with_state(
            &state,
            String::from("127.0.0.1"),
            1,
            String::from("ops"),
            ConnectionTestAuth::Credential {
                id: credential_id,
                bookmark_id: Some(owner),
            },
        )
        .await
        .expect("matching owner bookmark target must pass policy checks");

        assert!(!result.ok, "closed port must fail the actual connection");
        let error = result.error.unwrap_or_default();
        assert!(
            !error.contains("host-owned") && !error.contains("does not match"),
            "must reach the connection stage, got {error}"
        );
        assert!(
            error.contains("ssh error"),
            "connection failure keeps the ssh error path, got {error}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}

// —— 传输 IPC（Task 4，M2a） ——
//
// 命令层只做参数装配、冲突预判与源指纹异步刷新；队列/并发/暂停恢复由
// Task 3 的 [`TransferService`] 承担。事件经 `app.emit` 转发：
// `transfer://progress/{id}`（`{bytes_done, size, speed_bps}`，服务已按
// 100ms 窗口聚合）与 `transfer://done/{id}`（`{ok, error?}`）。
//
// `.part` 命名带任务 id（`{目标路径}.{transferId}.part`）：id 由服务分配，
// 故经 [`TransferService::add_with_part_path`] 在插入前构造路径。

/// 冲突策略（前端 ConflictDialog 三分支；线格式 `overwrite`/`skip`/`rename`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ConflictStrategy {
    Overwrite,
    Skip,
    Rename,
}

/// `transfer_add` 的单项入队请求。
#[derive(Debug, Clone, Deserialize)]
pub struct TransferJob {
    pub session_id: u64,
    pub direction: Direction,
    pub local_path: String,
    pub remote_path: String,
    /// `None` 时先做冲突预判（存在即回传 conflict=true，不入队）。
    pub conflict: Option<ConflictStrategy>,
    /// 恢复续传：旧进程创建的 `.part` 路径（`{目标路径}.{旧id}.part`）。
    /// 提供时沿用该文件并以其实际长度为权威 offset；必须属于本次解析后的
    /// 目标路径，防止把任意文件当 part 续传/删除。
    #[serde(default)]
    pub part_path: Option<String>,
    /// 旧进度元数据（初始展示值）；实际恢复点由服务按 `.part` 长度校正。
    #[serde(default)]
    pub offset: Option<u64>,
    /// 跨会话续传凭据：旧任务的源指纹。提供时服务首次尝试即复核当前源，
    /// 不一致立即 Failed（复用 `.part` 前拒绝）；前端只在行有指纹时携带。
    #[serde(default)]
    pub source_fingerprint: Option<TransferFingerprint>,
}

/// `transfer_add` 的单项结果：
/// - 已入队：`id`（Rename 策略另带 `rename_candidate`）；
/// - 存在冲突且未指定策略：`conflict=true` 与候选名（该任务未入队）；
/// - Skip 策略：全部字段缺省（该任务未入队）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TransferAddResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conflict: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rename_candidate: Option<String>,
}

/// 远端目录条目（`remote_list` 行）。
#[derive(Debug, Clone, Serialize)]
pub struct RemoteEntryDto {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    /// 修改时间（自 Unix 纪元起的秒数）；服务器未提供时缺省。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mtime: Option<u64>,
    /// POSIX 权限位（含类型位，如 `0o100644`）；服务器未提供时缺省。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<u32>,
    /// 是否为符号链接（不跟随到链接目标）。
    #[serde(default)]
    pub is_symlink: bool,
    /// 属主用户 id；服务器未提供时缺省（只展示，不提供 chown）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uid: Option<u32>,
    /// 属主组 id；服务器未提供时缺省（只展示，不提供 chgrp）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gid: Option<u32>,
}

impl From<RemoteEntry> for RemoteEntryDto {
    fn from(entry: RemoteEntry) -> Self {
        Self {
            name: entry.name,
            path: entry.path,
            is_dir: entry.is_dir,
            size: entry.size,
            mtime: entry.mtime,
            mode: entry.mode,
            is_symlink: entry.is_symlink,
            uid: entry.uid,
            gid: entry.gid,
        }
    }
}

/// 队列条目（`transfer_list` 行）。
#[derive(Debug, Clone, Serialize)]
pub struct TransferItemDto {
    pub id: u64,
    pub session_id: u64,
    pub direction: Direction,
    pub local_path: String,
    pub remote_path: String,
    pub size: u64,
    /// 已传字节数（`TransferItem.offset` 的 IPC 名称）。
    pub bytes_done: u64,
    pub state: TransferState,
    /// 本次任务创建的 `.part` 路径（前端持久化后供重启恢复复用）。
    pub part_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// 源续传凭据（首次尝试捕获/重绑带入）；前端落盘后供下次恢复/重绑复核。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<TransferFingerprint>,
}

/// `TransferItem` → 队列 DTO（任务 id 升序由服务保证）。
pub fn item_to_dto(item: &TransferItem) -> TransferItemDto {
    TransferItemDto {
        id: item.id,
        session_id: item.session_id,
        direction: item.direction,
        local_path: item.local_path.clone(),
        remote_path: item.remote_path.clone(),
        size: item.size,
        bytes_done: item.offset,
        state: item.state,
        part_path: item.part_path.clone(),
        error: item.error.clone(),
        fingerprint: item.fingerprint.clone(),
    }
}

/// 进度事件载荷（`transfer://progress/{id}`）。
#[derive(Debug, Clone, Serialize)]
pub struct TransferProgressPayload {
    pub bytes_done: u64,
    pub size: u64,
    pub speed_bps: u64,
}

/// 完成事件载荷（`transfer://done/{id}`）。
#[derive(Debug, Clone, Serialize)]
pub struct TransferDonePayload {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// 存在性探针返回的 boxed future（冲突预判与测试注入共用）。
pub type ExistsFuture = Pin<Box<dyn Future<Output = Result<bool, AppError>> + Send>>;

/// 冲突预判的存在性探针：远端（SFTP stat）或本地（fs metadata）。
pub trait TargetProbe: Send + Sync {
    fn exists(&self, path: String) -> ExistsFuture;
}

/// 远端存在性探针（Upload 冲突预判）。
pub struct SftpProbe {
    pub sftp: Arc<SftpSession>,
}

/// `stat`（lstat 语义）结果 → 目标是否存在。
///
/// 链接一律按存在处理（含悬空链接）：上传/重命名的冲突预判不得把链接当作
/// 不存在而静默写入；链接目录不在本层判定 `is_dir`（由调用方按
/// `is_symlink` 单独处理，不跟随目标）。
fn remote_target_exists(entry: Option<&RemoteEntry>) -> bool {
    entry.is_some()
}

impl TargetProbe for SftpProbe {
    fn exists(&self, path: String) -> ExistsFuture {
        let sftp = Arc::clone(&self.sftp);
        Box::pin(async move {
            let entry = sftp
                .stat(&path)
                .await
                .map_err(|e| AppError::Ssh(e.to_string()))?;
            Ok(remote_target_exists(entry.as_ref()))
        })
    }
}

/// 本地存在性探针（Download 冲突预判）。
pub struct LocalProbe;

impl TargetProbe for LocalProbe {
    fn exists(&self, path: String) -> ExistsFuture {
        Box::pin(async move {
            match tokio::fs::metadata(&path).await {
                Ok(_) => Ok(true),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
                Err(e) => Err(AppError::Io(e)),
            }
        })
    }
}

/// 冲突预判结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConflictDecision {
    /// 入队：`target` 为最终目标路径（Rename 时已是候选路径）。
    Queue {
        target: String,
        rename_candidate: Option<String>,
    },
    /// 目标存在且未指定策略：回传 conflict=true（不入队）。
    Conflict { rename_candidate: String },
    /// Skip 策略：目标存在，该任务不入队。
    Skip,
}

/// 冲突预判：目标不存在直接按原路径入队；存在时按策略裁定。
///
/// Rename 的候选名为 `{name} ({n})`（保留扩展名，n 从 1 起递增到首个
/// 不存在的路径）；未指定策略时同样生成候选名供前端 ConflictDialog 展示。
pub async fn resolve_conflict(
    target: &str,
    conflict: Option<ConflictStrategy>,
    probe: &dyn TargetProbe,
) -> Result<ConflictDecision, AppError> {
    if !probe.exists(target.to_owned()).await? {
        return Ok(ConflictDecision::Queue {
            target: target.to_owned(),
            rename_candidate: None,
        });
    }
    match conflict {
        Some(ConflictStrategy::Overwrite) => Ok(ConflictDecision::Queue {
            target: target.to_owned(),
            rename_candidate: None,
        }),
        Some(ConflictStrategy::Skip) => Ok(ConflictDecision::Skip),
        None | Some(ConflictStrategy::Rename) => {
            let candidate = find_free_rename_candidate(target, probe).await?;
            if conflict.is_none() {
                Ok(ConflictDecision::Conflict {
                    rename_candidate: candidate,
                })
            } else {
                let candidate_target = replace_file_name(target, &candidate);
                Ok(ConflictDecision::Queue {
                    target: candidate_target,
                    rename_candidate: Some(candidate),
                })
            }
        }
    }
}

/// 按 `{name} ({n})` 生成首个不存在的候选名（保留扩展名）。
async fn find_free_rename_candidate(
    target: &str,
    probe: &dyn TargetProbe,
) -> Result<String, AppError> {
    let name = file_name_of(target);
    for n in 1..=MAX_RENAME_ATTEMPTS {
        let candidate = renamed_file_name(name, n);
        if !probe.exists(replace_file_name(target, &candidate)).await? {
            return Ok(candidate);
        }
    }
    Err(AppError::Transfer(format!(
        "no free rename candidate for {target} after {MAX_RENAME_ATTEMPTS} attempts"
    )))
}

/// 路径最后一段（同时接受 `/` 与 `\`，远端与本地路径共用）。
fn file_name_of(path: &str) -> &str {
    match path.rfind(['/', '\\']) {
        Some(index) => &path[index + 1..],
        None => path,
    }
}

/// 把目标路径的文件名替换为 `candidate`（保留原分隔符与目录前缀）。
fn replace_file_name(target: &str, candidate: &str) -> String {
    match target.rfind(['/', '\\']) {
        Some(index) => format!("{}{candidate}", &target[..=index]),
        None => candidate.to_owned(),
    }
}

/// `name (n)`：扩展名之前插入（`a.txt` → `a (1).txt`）；无扩展名/点文件
/// 直接追加（`README` → `README (1)`、`.bashrc` → `.bashrc (1)`）。
fn renamed_file_name(name: &str, n: u32) -> String {
    match name.rfind('.') {
        Some(index) if index > 0 && index + 1 < name.len() => {
            format!("{} ({n}){}", &name[..index], &name[index..])
        }
        _ => format!("{name} ({n})"),
    }
}

/// `.part` 路径契约：`{目标路径}.{transferId}.part`（本任务只恢复自己的 part）。
pub fn part_path_for(target: &str, transfer_id: u64) -> String {
    format!("{target}.{transfer_id}.part")
}

/// 恢复提供的 `.part` 是否属于本次解析目标（`{target}.{旧id}.part`）。
///
/// 只接受与目标同前缀、后缀为十进制旧任务 id 的 part 路径，避免前端把
/// 任意路径伪装成 part（续传写入或取消删除会触碰该文件）。
pub fn part_path_belongs_to_target(target: &str, part_path: &str) -> bool {
    if target.is_empty() {
        return false;
    }
    let Some(suffix) = part_path.strip_prefix(target) else {
        return false;
    };
    let Some(suffix) = suffix.strip_prefix('.') else {
        return false;
    };
    let Some(id_text) = suffix.strip_suffix(".part") else {
        return false;
    };
    !id_text.is_empty()
        && id_text.bytes().all(|byte| byte.is_ascii_digit())
        && id_text.parse::<u64>().is_ok_and(|id| id > 0)
}

/// 恢复续传请求校验：`.part` 复用必须带源指纹，否则拒绝（防止旧客户端/
/// 缺指纹持久化记录绕过首次尝试的源变化复核）。
pub fn validate_resume_request(job: &TransferJob) -> Result<(), String> {
    if job.part_path.is_some() && job.source_fingerprint.is_none() {
        return Err(
            "restore part path requires source_fingerprint; refusing fingerprintless resume"
                .to_owned(),
        );
    }
    Ok(())
}

/// 请求 DTO → 队列条目：方向决定“解析后的目标路径”（冲突重命名后）落在
/// 远端（Upload）还是本地（Download）；`size` 来自源指纹/远端 stat。
/// 恢复请求携带的旧 `part_path`/`offset` 原样落位：`.part` 实际长度由服务
/// 在尝试启动前探测并校正 offset。
pub fn job_to_item(job: &TransferJob, target: String, size: u64) -> TransferItem {
    let mut item = TransferItem {
        id: 0,
        session_id: job.session_id,
        direction: job.direction,
        local_path: job.local_path.clone(),
        remote_path: job.remote_path.clone(),
        part_path: job.part_path.clone().unwrap_or_default(),
        size,
        offset: job.offset.unwrap_or(0),
        state: TransferState::Queued,
        error: None,
        fingerprint: job.source_fingerprint.clone(),
        overwrite_authorized: matches!(job.conflict, Some(ConflictStrategy::Overwrite)),
    };
    match job.direction {
        Direction::Upload => item.remote_path = target,
        Direction::Download => item.local_path = target,
    }
    item
}

/// 完成校验：本次尝试实际复制字节数必须恰好补齐 `offset → size`。
///
/// 源在传输中被截断/重写时（或核心偏移原语提前 EOF），`Ok(total)` 的 total
/// 会小于剩余大小；若不校验，短 `.part` 会被 rename 成目标并上报 Done。
/// 不等即拒绝收尾（服务置 Failed、保留 `.part`）。
pub fn verify_transfer_complete(
    job: &crate::transfers::TransferJob,
    copied: u64,
) -> Result<(), String> {
    let done = job.offset.checked_add(copied).ok_or_else(|| {
        format!(
            "transfer size overflow: offset {} + copied {copied}",
            job.offset
        )
    })?;
    if done != job.size {
        return Err(format!(
            "transfer size mismatch: expected {} bytes, got {done} (offset {}, copied {copied})",
            job.size, job.offset
        ));
    }
    Ok(())
}

/// 覆盖授权判定：目标已存在且任务未获 Overwrite 授权时拒绝 finalize。
/// Upload/Download 收尾共用（目标可以是远端路径或本地路径）。
pub fn ensure_overwrite_authorized(
    target: &str,
    target_exists: bool,
    overwrite_authorized: bool,
) -> Result<(), String> {
    if target_exists && !overwrite_authorized {
        return Err(format!(
            "target already exists and overwrite was not authorized: {target}"
        ));
    }
    Ok(())
}

/// 完成 SHA256 校验的一侧读取来源。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sha256CheckSource {
    /// 本地文件（不受网络带宽限制）。
    Local,
    /// 远端文件（读取消费共享带宽预算）。
    Remote,
}

/// 完成校验的读取顺序 `(source, target)`：Upload 比较本地源与远端 `.part`；
/// Download 比较远端源与本地 `.part`。
pub fn sha256_check_order(direction: Direction) -> (Sha256CheckSource, Sha256CheckSource) {
    match direction {
        Direction::Upload => (Sha256CheckSource::Local, Sha256CheckSource::Remote),
        Direction::Download => (Sha256CheckSource::Remote, Sha256CheckSource::Local),
    }
}

/// 完成校验的读取映射 `[(source, path), (target, path)]`：按方向确定两侧
/// 属于本地还是远端，并给出各自路径（顺序与 [`sha256_check_order`] 一致）。
///
/// - Upload：源 = 本地 `local_path`，目标 = 远端 `part_path`——校验对象是
///   即将 rename 的 `.part`，**不是** `remote_path`；
/// - Download：源 = 远端 `remote_path`，目标 = 本地 `part_path`。
pub fn sha256_check_paths(
    job: &crate::transfers::TransferJob,
) -> [(Sha256CheckSource, &str); 2] {
    let (source_kind, target_kind) = sha256_check_order(job.direction);
    match job.direction {
        Direction::Upload => [
            (source_kind, job.local_path.as_str()),
            (target_kind, job.part_path.as_str()),
        ],
        Direction::Download => [
            (source_kind, job.remote_path.as_str()),
            (target_kind, job.part_path.as_str()),
        ],
    }
}

/// 完成校验的哈希读取器（F5 Task 5-3b R1）：把“本地/远端读取”从 runner
/// 语义中解耦，测试可注入记录调用的伪造实现。
///
/// 约定：
/// - [`Sha256CheckSource::Local`]：读本地文件，不消费网络带宽；
/// - [`Sha256CheckSource::Remote`]：读远端文件，按块消费共享带宽预算；
/// - 错误文案由实现负责映射为固定文本（不含路径）。
pub trait Sha256Reader {
    fn read<'a>(
        &'a self,
        source: Sha256CheckSource,
        path: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send + 'a>>;
}

/// 读取本地文件哈希；错误只保留错误类别，不回传路径。
async fn sha256_local(path: &str) -> Result<String, String> {
    tk_core::ssh::sha256_local_file(Path::new(path))
        .await
        .map_err(|error| format!("sha256 local file read failed ({:?})", error.kind()))
}

/// 哈希读取 future（内部来源/读取器共用）。
type Sha256Future<'a> = Pin<Box<dyn Future<Output = Result<String, String>> + Send + 'a>>;

/// 远端哈希错误映射：IO 错误保留类别，其余固定文案；均不回传路径或服务器
/// 原文。
fn sha256_remote_error(error: SshError) -> String {
    match error {
        SshError::Io(io) => format!("sha256 remote file read failed ({:?})", io.kind()),
        _ => String::from("sha256 remote file read failed"),
    }
}

/// 远端哈希原语（[`SftpSession::sha256_remote`] 的薄适配）：单测可替换，
/// 用于断言生产来源确实把同一共享带宽预算传给远端读取。
trait RemoteSha256 {
    fn hash_remote<'a>(
        &'a self,
        path: &'a str,
        throttle: Option<&'a BandwidthLimiter>,
    ) -> Sha256Future<'a>;
}

impl RemoteSha256 for SftpSession {
    fn hash_remote<'a>(
        &'a self,
        path: &'a str,
        throttle: Option<&'a BandwidthLimiter>,
    ) -> Sha256Future<'a> {
        Box::pin(async move {
            SftpSession::sha256_remote(self, path, throttle)
                .await
                .map_err(sha256_remote_error)
        })
    }
}

/// 完成校验的读取来源：把物理读取实现与读取器分派解耦。
///
/// - [`Sha256CheckSource::Local`]：读本地文件，不消费网络带宽；
/// - [`Sha256CheckSource::Remote`]：读远端文件，必须携带共享带宽预算。
trait Sha256Source {
    fn local<'a>(&'a self, path: &'a str) -> Sha256Future<'a>;
    fn remote<'a>(
        &'a self,
        path: &'a str,
        bandwidth: &'a BandwidthLimiter,
    ) -> Sha256Future<'a>;
}

/// 生产来源：本地走 [`sha256_local`]（不限速）；远端走
/// [`SftpSession::sha256_remote`] 并传入共享带宽预算（校验读取不绕过限速）。
struct SftpSha256Source<'a, H: RemoteSha256 + ?Sized> {
    hasher: &'a H,
}

impl<'a, H: RemoteSha256 + ?Sized> SftpSha256Source<'a, H> {
    fn new(hasher: &'a H) -> Self {
        Self { hasher }
    }
}

impl<H: RemoteSha256 + ?Sized> Sha256Source for SftpSha256Source<'_, H> {
    fn local<'b>(&'b self, path: &'b str) -> Sha256Future<'b> {
        Box::pin(sha256_local(path))
    }

    fn remote<'b>(
        &'b self,
        path: &'b str,
        bandwidth: &'b BandwidthLimiter,
    ) -> Sha256Future<'b> {
        self.hasher.hash_remote(path, Some(bandwidth))
    }
}

/// 生产读取器：按 [`Sha256CheckSource`] 委派来源读取；`Remote` 携带与 runner
/// 相同的共享带宽预算。
struct SftpSha256Reader<'a, S: Sha256Source + ?Sized> {
    source: &'a S,
    bandwidth: &'a BandwidthLimiter,
}

impl<'a, S: Sha256Source + ?Sized> SftpSha256Reader<'a, S> {
    fn new(source: &'a S, bandwidth: &'a BandwidthLimiter) -> Self {
        Self { source, bandwidth }
    }
}

impl<S: Sha256Source + ?Sized> Sha256Reader for SftpSha256Reader<'_, S> {
    fn read<'b>(
        &'b self,
        source: Sha256CheckSource,
        path: &'b str,
    ) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send + 'b>> {
        match source {
            Sha256CheckSource::Local => self.source.local(path),
            Sha256CheckSource::Remote => self.source.remote(path, self.bandwidth),
        }
    }
}

/// 完成校验（F5 Task 5-3b）：`job.verify_sha256` 为 true 时在 rename 前
/// 比较源与目标的 SHA256；关闭时立即 Ok 且零读取。
///
/// 开启时按 [`sha256_check_paths`] 先源后目标读取，再
/// [`tk_core::ssh::ensure_sha256_match`] 比较：
/// - Upload：源 = 本地文件（不受限速），目标 = 远端 `.part`（受带宽限制）；
/// - Download：源 = 远端文件（受带宽限制），目标 = 本地 `.part`。
///
/// 不一致返回固定错误 `sha256 mismatch: source and target differ`；哈希读取
/// 失败原样返回读取器错误（文案不含路径）。调用方据此使任务 Failed，
/// `.part` 保留供重试/排查。
pub async fn verify_transfer_sha256<R: Sha256Reader>(
    job: &crate::transfers::TransferJob,
    reader: &R,
) -> Result<(), String> {
    if !job.verify_sha256 {
        return Ok(());
    }
    let [(source_kind, source_path), (target_kind, target_path)] = sha256_check_paths(job);
    let source = reader.read(source_kind, source_path).await?;
    let target = reader.read(target_kind, target_path).await?;
    tk_core::ssh::ensure_sha256_match(&source, &target)
}

// —— F5 Task 5-3b R2：生产来源/读取器分派、带宽传递与错误文案 ——

#[cfg(test)]
mod sha256_reader_tests {
    use super::*;
    use std::sync::Mutex;
    use std::time::{SystemTime, UNIX_EPOCH};

    /// `abc` 的已知 SHA256 向量。
    const ABC_HASH: &str = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

    fn unique_path(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock before epoch")
            .as_nanos();
        std::env::temp_dir().join(format!(
            "tktermial-sha256-{label}-{}-{nanos}.bin",
            std::process::id()
        ))
    }

    /// 记录来源调用的伪造实现：不触碰文件系统/网络。
    #[derive(Default)]
    struct FakeSha256Source {
        local_calls: Mutex<Vec<String>>,
        remote_calls: Mutex<Vec<(String, u64)>>,
    }

    impl FakeSha256Source {
        fn local_calls(&self) -> Vec<String> {
            self.local_calls
                .lock()
                .expect("fake source poisoned")
                .clone()
        }

        fn remote_calls(&self) -> Vec<(String, u64)> {
            self.remote_calls
                .lock()
                .expect("fake source poisoned")
                .clone()
        }
    }

    impl Sha256Source for FakeSha256Source {
        fn local<'a>(&'a self, path: &'a str) -> Sha256Future<'a> {
            self.local_calls
                .lock()
                .expect("fake source poisoned")
                .push(path.to_owned());
            Box::pin(async { Ok::<String, String>(String::from("local-hash")) })
        }

        fn remote<'a>(
            &'a self,
            path: &'a str,
            bandwidth: &'a BandwidthLimiter,
        ) -> Sha256Future<'a> {
            self.remote_calls
                .lock()
                .expect("fake source poisoned")
                .push((path.to_owned(), bandwidth.limit()));
            Box::pin(async { Ok::<String, String>(String::from("remote-hash")) })
        }
    }

    /// 记录远端哈希调用的伪造实现：断言生产来源传入 `Some(共享限速器)`。
    #[derive(Default)]
    struct FakeRemoteHasher {
        calls: Mutex<Vec<(String, Option<u64>)>>,
    }

    impl FakeRemoteHasher {
        fn calls(&self) -> Vec<(String, Option<u64>)> {
            self.calls.lock().expect("fake hasher poisoned").clone()
        }
    }

    impl RemoteSha256 for FakeRemoteHasher {
        fn hash_remote<'a>(
            &'a self,
            path: &'a str,
            throttle: Option<&'a BandwidthLimiter>,
        ) -> Sha256Future<'a> {
            self.calls
                .lock()
                .expect("fake hasher poisoned")
                .push((path.to_owned(), throttle.map(BandwidthLimiter::limit)));
            Box::pin(async { Ok::<String, String>(String::from("remote-hash")) })
        }
    }

    /// 本地读取失败：错误保留错误类别，但不回传文件路径。
    #[tokio::test]
    async fn local_reader_error_keeps_kind_without_path() {
        let path_text = unique_path("missing").to_string_lossy().into_owned();
        let error = sha256_local(&path_text)
            .await
            .expect_err("missing file must fail");
        assert!(
            error.starts_with("sha256 local file read failed (NotFound)"),
            "error keeps the io kind: {error}"
        );
        assert!(
            !error.contains(&path_text),
            "error must not leak the file path: {error}"
        );
    }

    /// 远端错误映射：IO 类别保留，其余固定文案；均不回传路径/服务器原文。
    #[test]
    fn remote_error_mapping_keeps_kind_without_detail() {
        let io_error = SshError::Io(std::io::Error::new(
            std::io::ErrorKind::TimedOut,
            "remote detail /home/user/secret.bin",
        ));
        let message = sha256_remote_error(io_error);
        assert_eq!(message, "sha256 remote file read failed (TimedOut)");
        assert!(
            !message.contains("secret.bin") && !message.contains("/home/user"),
            "mapped error must not leak remote detail: {message}"
        );

        let connect_error = SshError::Connect(String::from(
            "connect detail /home/user/secret.bin",
        ));
        let message = sha256_remote_error(connect_error);
        assert_eq!(message, "sha256 remote file read failed");
        assert!(
            !message.contains("secret.bin"),
            "mapped error must not leak remote detail: {message}"
        );
    }

    /// 读取器 `Local` 只走来源的本地读取，不触碰远端分支。
    #[tokio::test]
    async fn reader_dispatches_local_without_touching_remote() {
        let source = FakeSha256Source::default();
        let bandwidth = BandwidthLimiter::new(12_345);
        let reader = SftpSha256Reader::new(&source, &bandwidth);
        let hash = reader
            .read(Sha256CheckSource::Local, "/local/source.bin")
            .await
            .expect("local read");
        assert_eq!(hash, "local-hash");
        assert_eq!(
            source.local_calls(),
            vec![String::from("/local/source.bin")],
            "local read goes to the local branch"
        );
        assert!(
            source.remote_calls().is_empty(),
            "local read must not touch the remote branch"
        );
    }

    /// 读取器 `Remote` 走来源的远端读取，并携带共享限速器（限额一致）。
    #[tokio::test]
    async fn reader_dispatches_remote_with_shared_bandwidth() {
        let source = FakeSha256Source::default();
        let bandwidth = BandwidthLimiter::new(12_345);
        let reader = SftpSha256Reader::new(&source, &bandwidth);
        let hash = reader
            .read(Sha256CheckSource::Remote, "/remote/part.bin")
            .await
            .expect("remote read");
        assert_eq!(hash, "remote-hash");
        assert_eq!(
            source.remote_calls(),
            vec![(String::from("/remote/part.bin"), 12_345)],
            "remote read receives the shared limiter"
        );
        assert!(
            source.local_calls().is_empty(),
            "remote read must not touch the local branch"
        );
    }

    /// 生产来源远端分支：把同一共享限速器以 `Some` 传给远端哈希原语。
    #[tokio::test]
    async fn production_source_remote_forwards_shared_bandwidth() {
        let hasher = FakeRemoteHasher::default();
        let source = SftpSha256Source::new(&hasher);
        let bandwidth = BandwidthLimiter::new(12_345);
        let hash = source
            .remote("/remote/part.bin", &bandwidth)
            .await
            .expect("remote hash");
        assert_eq!(hash, "remote-hash");
        assert_eq!(
            hasher.calls(),
            vec![(String::from("/remote/part.bin"), Some(12_345))],
            "production source must pass Some(shared limiter) to the remote hash"
        );
    }

    /// 生产来源本地分支：真实读取本地文件（已知向量），不触碰远端哈希。
    #[tokio::test]
    async fn production_source_local_hashes_without_remote() {
        let path = unique_path("abc");
        std::fs::write(&path, b"abc").expect("write abc");
        let path_text = path.to_string_lossy().into_owned();
        let hasher = FakeRemoteHasher::default();
        let source = SftpSha256Source::new(&hasher);
        let hash = source.local(&path_text).await.expect("local hash");
        assert_eq!(hash, ABC_HASH);
        assert!(
            hasher.calls().is_empty(),
            "local read must not use the remote hasher"
        );
        let _ = std::fs::remove_file(&path);
    }
}

/// 装配生产传输钩子：事件转发、SFTP/本地字节搬运、收尾（30s 超时）、
/// `.part` 清理与源指纹探测（上传读本地 fs，下载读命令层刷新后的缓存）。
fn transfer_hooks(
    app: AppHandle,
    service_slot: Arc<RwLock<Option<Arc<SessionService>>>>,
    download_fingerprints: DownloadFingerprints,
    bandwidth: Arc<BandwidthLimiter>,
    locked_flag: Arc<AtomicBool>,
) -> TransferHooks {
    let emit_app = app.clone();
    let emit: EventEmitter = Arc::new(move |event| {
        // I4：锁定态停发 transfer://progress/{id} 与 transfer://done/{id}，解锁后由前端 reconcile。
        if locked_flag.load(Ordering::Acquire) {
            return;
        }
        match event {
            TransferEvent::Progress {
                id,
                bytes_done,
                size,
                speed_bps,
            } => {
                let payload = TransferProgressPayload {
                    bytes_done,
                    size,
                    speed_bps,
                };
                if let Err(e) = emit_app.emit(&progress_event_name(id), payload) {
                    log::warn!("emit transfer progress {id} failed: {e}");
                }
            }
            TransferEvent::Done { id, ok, error } => {
                let payload = TransferDonePayload { ok, error };
                if let Err(e) = emit_app.emit(&done_event_name(id), payload) {
                    log::warn!("emit transfer done {id} failed: {e}");
                }
            }
        }
    });

    let fingerprint_cache = Arc::clone(&download_fingerprints);
    let fingerprint: FingerprintProbe = Arc::new(move |item: TransferItem| match item.direction {
        Direction::Upload => tk_core::ssh::source_fingerprint(Path::new(&item.local_path))
            .map_err(|e| e.to_string()),
        Direction::Download => {
            let cache = fingerprint_cache
                .lock()
                .expect("transfer fingerprints poisoned");
            match cache.get(&(item.session_id, item.remote_path.clone())) {
                Some(Some(fingerprint)) => Ok(fingerprint.clone()),
                Some(None) => Err(format!(
                    "download source {} does not exist",
                    item.remote_path
                )),
                None => Err(format!(
                    "download source fingerprint for {} was not refreshed",
                    item.remote_path
                )),
            }
        }
    });

    let service_for_parts = Arc::clone(&service_slot);
    let part_len: PartLenProbe = Arc::new(move |item: TransferItem| {
        let service = Arc::clone(&service_for_parts);
        Box::pin(async move {
            match item.direction {
                Direction::Upload => {
                    let sftp = open_sftp_for(&service, item.session_id).await?;
                    Ok(sftp
                        .stat(&item.part_path)
                        .await
                        .map_err(|e| e.to_string())?
                        .map(|entry| entry.size)
                        .unwrap_or(0))
                }
                Direction::Download => match tokio::fs::metadata(&item.part_path).await {
                    Ok(metadata) => Ok(metadata.len()),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(0),
                    Err(e) => Err(e.to_string()),
                },
            }
        })
    });

    let service_for_runner = Arc::clone(&service_slot);
    let bandwidth_for_runner = Arc::clone(&bandwidth);
    let transfer: TransferRunner = Arc::new(move |job, progress, token| {
        let service = Arc::clone(&service_for_runner);
        let bandwidth = Arc::clone(&bandwidth_for_runner);
        Box::pin(async move {
            let work = async {
                let sftp = open_sftp_for(&service, job.session_id).await?;
                let copied = match job.direction {
                    Direction::Upload => sftp
                        .upload_offset(
                            Path::new(&job.local_path),
                            &job.part_path,
                            job.offset,
                            Some(bandwidth.as_ref()),
                            {
                                let progress = Arc::clone(&progress);
                                move |delta| progress(delta)
                            },
                        )
                        .await
                        .map_err(|e| e.to_string())?,
                    Direction::Download => sftp
                        .download_offset(
                            &job.remote_path,
                            Path::new(&job.part_path),
                            job.offset,
                            Some(bandwidth.as_ref()),
                            {
                                let progress = Arc::clone(&progress);
                                move |delta| progress(delta)
                            },
                        )
                        .await
                        .map_err(|e| e.to_string())?,
                };
                verify_transfer_complete(&job, copied)?;
                // F5 Task 5-3b：开关开启时在 finalize 前比较源与目标 SHA256
                // （远端读取按块消费同一带宽预算）；不一致/读取失败即返回
                // 错误，服务置 Failed 并保留 `.part`。
                let source = SftpSha256Source::new(&sftp);
                let reader = SftpSha256Reader::new(&source, bandwidth.as_ref());
                verify_transfer_sha256(&job, &reader).await
            };
            tokio::select! {
                biased;
                _ = token.cancelled() => Err("transfer cancelled".to_owned()),
                result = work => result,
            }
        })
    });

    let service_for_finalize = Arc::clone(&service_slot);
    let finalize: FinalizeFn = Arc::new(move |item: TransferItem| {
        let service = Arc::clone(&service_for_finalize);
        Box::pin(async move {
            let work = async {
                match item.direction {
                    Direction::Upload => {
                        let sftp = open_sftp_for(&service, item.session_id).await?;
                        finalize_remote(
                            &sftp,
                            &item.part_path,
                            &item.remote_path,
                            item.overwrite_authorized,
                        )
                        .await
                    }
                    Direction::Download => {
                        finalize_local(
                            Path::new(&item.part_path),
                            Path::new(&item.local_path),
                            item.overwrite_authorized,
                        )
                        .await
                    }
                }
            };
            match tokio::time::timeout(FINALIZE_TIMEOUT, work).await {
                Ok(result) => result,
                Err(_) => Err(format!(
                    "finalize timed out after {}s; .part retained",
                    FINALIZE_TIMEOUT.as_secs()
                )),
            }
        })
    });

    let service_for_remove = Arc::clone(&service_slot);
    let remove_part: RemovePartFn = Arc::new(move |item: TransferItem| {
        let service = Arc::clone(&service_for_remove);
        Box::pin(async move {
            match item.direction {
                Direction::Upload => {
                    let sftp = open_sftp_for(&service, item.session_id).await?;
                    match sftp.remove_file(Path::new(&item.part_path)).await {
                        Ok(()) => Ok(()),
                        Err(SshError::Io(e)) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                        Err(e) => Err(e.to_string()),
                    }
                }
                Direction::Download => match tokio::fs::remove_file(&item.part_path).await {
                    Ok(()) => Ok(()),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                    Err(e) => Err(e.to_string()),
                },
            }
        })
    });

    TransferHooks {
        transfer,
        finalize,
        remove_part,
        fingerprint,
        part_len,
        emit,
    }
}

/// 钩子内获取当前会话的 SFTP 通道（错误为字符串，与注入接口一致）。
async fn open_sftp_for(
    service: &RwLock<Option<Arc<SessionService>>>,
    session_id: u64,
) -> Result<SftpSession, String> {
    let service = service
        .read()
        .expect("service lock poisoned")
        .clone()
        .ok_or_else(|| "credential vault is locked".to_owned())?;
    service.sftp(session_id).await.map_err(|e| e.to_string())
}

/// 收尾目标状态（lstat 语义）：链接目录不是目录，只替换链接条目本身。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
struct FinalizeTargetState {
    exists: bool,
    /// 真实目录（`lstat` 类型为目录且不是链接）。
    is_directory: bool,
    /// 符号链接（含链接目录/悬空链接）。
    is_symlink: bool,
}

/// `stat` 结果 → 收尾目标状态（链接优先，不跟随）。
fn finalize_target_state(entry: Option<&RemoteEntry>) -> FinalizeTargetState {
    match entry {
        None => FinalizeTargetState::default(),
        Some(entry) => FinalizeTargetState {
            exists: true,
            is_directory: entry.is_dir && !entry.is_symlink,
            is_symlink: entry.is_symlink,
        },
    }
}

/// 远端收尾：rename `.part` → 目标名。
///
/// 目标已存在时要求任务携带 Overwrite 授权（Rename 候选或入队时目标不存在的
/// 任务未获授权）：目标在预判后被他人创建即拒绝收尾并保留 `.part`。获授权时
/// 优先直接 rename（POSIX 原子替换）；服务器拒绝覆盖重命名（如 Windows
/// OpenSSH）才先删目标再重试一次。
///
/// 链接语义（lstat）：目标为符号链接（含链接目录/悬空链接）时只替换链接
/// 条目本身；`rename` 与 `remove_file` 都不跟随链接，不写穿链接目标。
/// 目标为真实目录时明确拒绝（不递归删除/不写穿）。
async fn finalize_remote(
    sftp: &SftpSession,
    part: &str,
    target: &str,
    overwrite_authorized: bool,
) -> Result<(), String> {
    let entry = sftp
        .stat(target)
        .await
        .map_err(|e| e.to_string())?;
    let target_state = finalize_target_state(entry.as_ref());
    ensure_overwrite_authorized(target, target_state.exists, overwrite_authorized)?;
    if target_state.is_directory {
        return Err(format!(
            "refusing to replace remote directory target: {target}"
        ));
    }
    match sftp.rename(part, target).await {
        Ok(()) => Ok(()),
        Err(first) if target_state.exists => {
            let part_exists = sftp
                .stat(part)
                .await
                .map_err(|e| e.to_string())?
                .is_some();
            if !part_exists {
                return Err(first.to_string());
            }
            // 目标存在（文件或链接）：先删除目标条目本身（链接只删链接），
            // 再重试 rename；不递归删除、不跟随链接目标。
            sftp.remove_file(Path::new(target))
                .await
                .map_err(|e| e.to_string())?;
            sftp.rename(part, target)
                .await
                .map_err(|e| e.to_string())
        }
        Err(first) => Err(first.to_string()),
    }
}

/// 本地收尾：未授权且目标已存在时拒绝（保留 `.part` 与原目标）；获授权时
/// Windows 的 rename 不覆盖既有目标，先移除目标再把 `.part` 改名为目标名
/// （传输已完整结束，`.part` 在失败时保留）。
pub async fn finalize_local(
    part: &Path,
    target: &Path,
    overwrite_authorized: bool,
) -> Result<(), String> {
    if !tokio::fs::try_exists(part).await.map_err(|e| e.to_string())? {
        return Err(format!(".part no longer exists: {}", part.display()));
    }
    let target_exists = tokio::fs::try_exists(target).await.map_err(|e| e.to_string())?;
    ensure_overwrite_authorized(
        &target.to_string_lossy(),
        target_exists,
        overwrite_authorized,
    )?;
    if target_exists {
        tokio::fs::remove_file(target)
            .await
            .map_err(|e| e.to_string())?;
    }
    tokio::fs::rename(part, target)
        .await
        .map_err(|e| e.to_string())
}

/// 命令层要求传输服务已装配。
fn require_transfers(state: &AppState) -> Result<Arc<TransferService>, AppError> {
    state
        .transfers()
        .ok_or_else(|| AppError::Transfer("transfer service is not initialized".into()))
}

/// 按 id 读取队列条目快照（用于 resume/retry 的下载源指纹刷新）。
fn transfer_item(transfers: &TransferService, id: u64) -> Result<TransferItem, AppError> {
    transfers
        .list()
        .into_iter()
        .find(|item| item.id == id)
        .ok_or_else(|| AppError::Transfer(format!("transfer not found: {id}")))
}

/// 远端下载源 `stat` 结果 → 续传指纹。
///
/// 明确拒绝链接源（含悬空链接/链接目录）：下载打开会跟随链接，若把链接
/// 当普通文件会写到链接目标之外；本应用不跟随远端链接，链接源必须由用户
/// 选择真实目标。真实目录同样拒绝（v1 以文件为粒度，目录由 UI 逐文件展开）。
fn remote_download_fingerprint(
    entry: Option<RemoteEntry>,
    remote_path: &str,
) -> Result<Option<TransferFingerprint>, AppError> {
    let Some(entry) = entry else {
        return Ok(None);
    };
    if entry.is_symlink {
        return Err(AppError::Transfer(format!(
            "remote source is a symbolic link (not followed): {remote_path}"
        )));
    }
    if entry.is_dir {
        return Err(AppError::Transfer(format!(
            "remote source is a directory: {remote_path}"
        )));
    }
    Ok(Some(TransferFingerprint {
        size: entry.size,
        mtime_secs: entry.mtime,
    }))
}

/// 异步读取远端源 stat 并刷新下载指纹缓存（`None` 表示源不存在）。
async fn refresh_download_fingerprint(
    state: &AppState,
    session_id: u64,
    remote_path: &str,
) -> Result<Option<TransferFingerprint>, AppError> {
    let service = state.service().ok_or_else(vault_locked_error)?;
    let sftp = service.sftp(session_id).await?;
    let entry = sftp
        .stat(remote_path)
        .await
        .map_err(|e| AppError::Ssh(e.to_string()))?;
    // 链接源/目录源在命令层显式拒绝（不跟随链接、不把目录当文件）。
    let fingerprint = remote_download_fingerprint(entry, remote_path)?;
    state
        .download_fingerprints
        .lock()
        .expect("transfer fingerprints poisoned")
        .insert((session_id, remote_path.to_owned()), fingerprint.clone());
    Ok(fingerprint)
}

/// 单个 job 的冲突预判：Upload 远端 / Download 本地的“目标”存在性。
async fn resolve_job_conflict(
    state: &AppState,
    sftp_sessions: &mut HashMap<u64, Arc<SftpSession>>,
    job: &TransferJob,
) -> Result<ConflictDecision, AppError> {
    match job.direction {
        Direction::Upload => {
            let sftp = ensure_sftp(sftp_sessions, state, job.session_id).await?;
            let probe = SftpProbe { sftp };
            resolve_conflict(&job.remote_path, job.conflict, &probe).await
        }
        Direction::Download => {
            let probe = LocalProbe;
            resolve_conflict(&job.local_path, job.conflict, &probe).await
        }
    }
}

/// 命令内复用同一会话的 SFTP 通道（避免逐 job 重复握手）。
async fn ensure_sftp(
    sftp_sessions: &mut HashMap<u64, Arc<SftpSession>>,
    state: &AppState,
    session_id: u64,
) -> Result<Arc<SftpSession>, AppError> {
    if let Some(sftp) = sftp_sessions.get(&session_id) {
        return Ok(Arc::clone(sftp));
    }
    let service = state.service().ok_or_else(vault_locked_error)?;
    let sftp = Arc::new(service.sftp(session_id).await?);
    sftp_sessions.insert(session_id, Arc::clone(&sftp));
    Ok(sftp)
}

/// 入队一批传输（前端唯一入口）。
///
/// 两阶段：先逐项做源校验、指纹刷新与冲突预判（任何一项失败则整批不入队，
/// 调用方不会收到部分 id 却留下无主队列条目）；全部通过后再统一入队。
/// - Upload 读取本地源指纹；Download 异步 stat 远端源并刷新指纹缓存；
/// - 目标存在且 `conflict=None` → 该项返回 `conflict=true`（不入队）；
/// - Overwrite 按原目标、Skip 不入队、Rename 按 `{name} ({n})` 候选入队。
#[tauri::command]
pub async fn transfer_add(
    jobs: Vec<TransferJob>,
    state: State<'_, AppState>,
) -> Result<Vec<TransferAddResult>, AppError> {
    state.ensure_unlocked()?;
    let transfers = require_transfers(&state)?;
    let mut sftp_sessions: HashMap<u64, Arc<SftpSession>> = HashMap::new();
    let mut prepared = Vec::with_capacity(jobs.len());

    for job in &jobs {
        // 恢复续传必须同时携带源指纹：只有 part_path 的旧请求会绕过源变化
        // 复核（服务会按当前源捕获指纹并直接复用旧 part），命令层拒绝。
        validate_resume_request(job).map_err(AppError::Transfer)?;
        // 源校验 + 尺寸/指纹准备。
        let size = match job.direction {
            Direction::Upload => {
                let metadata = std::fs::metadata(&job.local_path).map_err(AppError::Io)?;
                if !metadata.is_file() {
                    return Err(AppError::Transfer(format!(
                        "local source is not a file: {}",
                        job.local_path
                    )));
                }
                tk_core::ssh::source_fingerprint(Path::new(&job.local_path))
                    .map_err(AppError::Io)?
                    .size
            }
            Direction::Download => {
                let fingerprint =
                    refresh_download_fingerprint(&state, job.session_id, &job.remote_path).await?;
                let Some(fingerprint) = fingerprint else {
                    return Err(AppError::Ssh(format!(
                        "remote source not found: {}",
                        job.remote_path
                    )));
                };
                fingerprint.size
            }
        };

        let decision = resolve_job_conflict(&state, &mut sftp_sessions, job).await?;
        // 恢复续传的 part 必须属于本次解析后的目标（重命名后的最终目标）。
        if let ConflictDecision::Queue { target, .. } = &decision
            && let Some(part_path) = job.part_path.as_deref()
            && !part_path_belongs_to_target(target, part_path)
        {
            return Err(AppError::Transfer(format!(
                "restore part path does not match target: {part_path}"
            )));
        }
        prepared.push((job, size, decision));
    }

    let mut results = Vec::with_capacity(prepared.len());
    for (job, size, decision) in prepared {
        match decision {
            ConflictDecision::Skip => results.push(TransferAddResult {
                id: None,
                conflict: None,
                rename_candidate: None,
            }),
            ConflictDecision::Conflict { rename_candidate } => results.push(TransferAddResult {
                id: None,
                conflict: Some(true),
                rename_candidate: Some(rename_candidate),
            }),
            ConflictDecision::Queue {
                target,
                rename_candidate,
            } => {
                let part_base = target.clone();
                let item = job_to_item(job, target, size);
                // 恢复请求沿用旧 `.part`（服务启动前按实际长度校正 offset）；
                // 新任务按服务分配的 id 生成自己的 part 路径。
                let id = if job.part_path.is_some() {
                    transfers.add(item)
                } else {
                    transfers.add_with_part_path(item, move |id| part_path_for(&part_base, id))
                };
                results.push(TransferAddResult {
                    id: Some(id),
                    conflict: None,
                    rename_candidate,
                });
            }
        }
    }
    Ok(results)
}

/// 队列快照（按任务 id 升序）。
#[tauri::command]
pub fn transfer_list(state: State<'_, AppState>) -> Result<Vec<TransferItemDto>, AppError> {
    state.ensure_unlocked()?;
    Ok(state
        .transfers()
        .map(|transfers| transfers.list().iter().map(item_to_dto).collect())
        .unwrap_or_default())
}

/// 暂停任务（保留 `.part` 与 offset）。
#[tauri::command]
pub async fn transfer_pause(id: u64, state: State<'_, AppState>) -> Result<(), AppError> {
    state.ensure_unlocked()?;
    require_transfers(&state)?.pause(id)
}

/// 恢复暂停任务。下载方向先异步刷新远端源指纹，服务随后同步复核
/// （源变化 → 拒绝续传并置 Failed）。
#[tauri::command]
pub async fn transfer_resume(id: u64, state: State<'_, AppState>) -> Result<(), AppError> {
    state.ensure_unlocked()?;
    let transfers = require_transfers(&state)?;
    let item = transfer_item(&transfers, id)?;
    if item.direction == Direction::Download {
        refresh_download_fingerprint(&state, item.session_id, &item.remote_path).await?;
    }
    transfers.resume(id)
}

/// 取消任务。返回早于 `.part` 清理完成——前端按事件/队列列表收敛，
/// 不得把命令返回视为清理已完成。
#[tauri::command]
pub async fn transfer_cancel(id: u64, state: State<'_, AppState>) -> Result<(), AppError> {
    state.ensure_unlocked()?;
    require_transfers(&state)?.cancel(id)
}

/// 重试失败任务。下载方向先异步刷新远端源指纹，任务启动时复核。
#[tauri::command]
pub async fn transfer_retry(id: u64, state: State<'_, AppState>) -> Result<(), AppError> {
    state.ensure_unlocked()?;
    let transfers = require_transfers(&state)?;
    let item = transfer_item(&transfers, id)?;
    if item.direction == Direction::Download {
        refresh_download_fingerprint(&state, item.session_id, &item.remote_path).await?;
    }
    transfers.retry(id)
}

/// 设置全局传输并发上限（仅 1–5，默认 3）。
///
/// 只调整准入：已在运行的任务不中断；降低后待既有任务释放时按新上限继续
/// 准入，提高后立即唤醒排队任务。非法值由服务拒绝且不改变现值。
#[tauri::command]
pub fn transfer_set_concurrency(
    limit: usize,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    state.ensure_unlocked()?;
    require_transfers(&state)?.set_concurrency(limit)
}

/// 设置全局传输带宽上限（KB/s）：0 = 不限，非 0 仅接受 64–1_048_576。
///
/// 即时生效：正在运行与之后发起的传输共享同一限速器（总吞吐不超过上限，
/// 不按任务翻倍）；降低限额不中断任务，只延长每块之间的等待。非法值由
/// 服务拒绝且不改变现值。
#[tauri::command]
pub fn transfer_set_bandwidth(kbps: u64, state: State<'_, AppState>) -> Result<(), AppError> {
    state.ensure_unlocked()?;
    require_transfers(&state)?.set_bandwidth_kbps(kbps)
}

/// 设置完成后 SHA256 校验开关（默认关闭）。
///
/// 只影响之后开始或重试的传输：每次尝试启动时快照当前值，进行中的任务
/// 不中断、不补校验；开启后每个任务在收尾前完整读取源与目标（远端读取
/// 共享带宽限额），不一致使任务 Failed 并保留 `.part`。
#[tauri::command]
pub fn transfer_set_sha256(enabled: bool, state: State<'_, AppState>) -> Result<(), AppError> {
    state.ensure_unlocked()?;
    require_transfers(&state)?.set_verify_sha256(enabled);
    Ok(())
}

/// 列出远端目录（Task 1 `SftpSession::list_dir` 的 DTO 映射）。
#[tauri::command]
pub async fn remote_list(
    session_id: u64,
    path: String,
    state: State<'_, AppState>,
) -> Result<Vec<RemoteEntryDto>, AppError> {
    state.ensure_unlocked()?;
    let service = state.service().ok_or_else(vault_locked_error)?;
    let sftp = service.sftp(session_id).await?;
    let entries = sftp
        .list_dir(&path)
        .await
        .map_err(|e| AppError::Ssh(e.to_string()))?;
    Ok(entries.into_iter().map(RemoteEntryDto::from).collect())
}

/// 远端路径是否存在（前端上传前的显式冲突检查用；transfer_add 内部
/// 也走同一 stat 语义）。
///
/// `stat` 为 lstat 语义：符号链接（含悬空链接、链接目录）一律按存在返回；
/// 不跟随/不解析链接目标（探针只回答“该路径上是否已有条目”）。
#[tauri::command]
pub async fn remote_stat_exists(
    session_id: u64,
    remote_path: String,
    state: State<'_, AppState>,
) -> Result<bool, AppError> {
    state.ensure_unlocked()?;
    let service = state.service().ok_or_else(vault_locked_error)?;
    let sftp = service.sftp(session_id).await?;
    let entry = sftp
        .stat(&remote_path)
        .await
        .map_err(|e| AppError::Ssh(e.to_string()))?;
    Ok(remote_target_exists(entry.as_ref()))
}

/// 创建远端目录（Task 1 `SftpSession::mkdir` 薄封装；单层，不建父目录）。
#[tauri::command]
pub async fn remote_mkdir(
    session_id: u64,
    remote_path: String,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    state.ensure_unlocked()?;
    let service = state.service().ok_or_else(vault_locked_error)?;
    let sftp = service.sftp(session_id).await?;
    sftp.mkdir(&remote_path)
        .await
        .map_err(|e| AppError::Ssh(e.to_string()))
}

/// 远端重命名模式（`remote_rename` 的 `overwrite` 参数裁定）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RemoteRenameMode {
    /// 严格 rename：目标存在即失败，不静默覆盖。
    Strict,
    /// 安全覆盖：临时/备份三阶段替换（目标为目录时拒绝）。
    Overwrite,
}

/// `overwrite: Option<bool>` 的裁定：仅显式 `true` 授权覆盖；
/// `false` 与缺省均保持严格 rename。
pub fn remote_rename_mode(overwrite: Option<bool>) -> RemoteRenameMode {
    if overwrite == Some(true) {
        RemoteRenameMode::Overwrite
    } else {
        RemoteRenameMode::Strict
    }
}

/// 重命名远端文件或目录（Task 1 `SftpSession::rename` 的薄封装）。
///
/// `overwrite=true`（UI 覆盖确认后）走 [`SftpSession::rename_overwrite`]：
/// 目标为文件时安全替换，目标为目录时拒绝；缺省/false 保持严格 rename，
/// 目标出现即失败，不静默覆盖。
#[tauri::command]
pub async fn remote_rename(
    session_id: u64,
    from_path: String,
    to_path: String,
    overwrite: Option<bool>,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    state.ensure_unlocked()?;
    let service = state.service().ok_or_else(vault_locked_error)?;
    let sftp = service.sftp(session_id).await?;
    let result = match remote_rename_mode(overwrite) {
        RemoteRenameMode::Strict => sftp.rename(&from_path, &to_path).await,
        RemoteRenameMode::Overwrite => sftp.rename_overwrite(&from_path, &to_path).await,
    };
    result.map_err(|e| AppError::Ssh(e.to_string()))
}

/// 删除远端文件或目录（目录走 Task 1 递归删除：先内容后目录，符号链接
/// 删除链接本身）。`is_dir` 由前端条目类型给出，避免额外一次 stat RTT。
#[tauri::command]
pub async fn remote_remove(
    session_id: u64,
    remote_path: String,
    is_dir: bool,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    state.ensure_unlocked()?;
    let service = state.service().ok_or_else(vault_locked_error)?;
    let sftp = service.sftp(session_id).await?;
    if is_dir {
        sftp.remove_dir_recursive(&remote_path).await
    } else {
        sftp.remove_file(Path::new(&remote_path)).await
    }
    .map_err(|e| AppError::Ssh(e.to_string()))
}

/// 修改远端路径权限位（F5 Task 4）。
///
/// 只接受 POSIX 权限位 0..=0o7777（含 setuid/setgid/sticky）；越界值由
/// core 在发起请求前拒绝，不静默截断。`SETSTAT` 只写 permissions，不改
/// size/mtime/uid/gid。服务器拒绝（如非属主）原样返回错误；UI 必须在
/// 权限对话框内展示失败并保留对话框。不实现 chown/chgrp。
#[tauri::command]
pub async fn remote_chmod(
    session_id: u64,
    remote_path: String,
    mode: u32,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    state.ensure_unlocked()?;
    let service = state.service().ok_or_else(vault_locked_error)?;
    service.chmod(session_id, &remote_path, mode).await
}

/// 本地目录读取 IPC 超时（F5 Task 0 R3；F5 Task 2 沿用）。
///
/// 离线 UNC 的目录枚举可能阻塞到系统网络超时（实机约 10–12s）；在
/// `spawn_blocking` 隔离线程上等待，超时即返回 `AppError::Io(TimedOut)`，
/// 不占用 IPC 命令线程。阻塞线程本身无法强制取消，会在系统调用结束后自行
/// 退出；前端可取消/重试，重试会创建新的隔离任务。
///
/// 取舍（F5 Task 2）：有效但慢的本地目录（超大目录、机械盘/冷缓存）也可能
/// 超过 10s 而被误判为超时；本轮不做分页或延长超时，前端保留当前目录/选择
/// 并提供重试（重试沿用同一隔离路径）。真实 10k/离线 UNC 的门禁在 F5
/// Task 6 实机验收。
pub const LOCAL_LIST_TIMEOUT: Duration = Duration::from_secs(10);

/// 在阻塞线程池执行本地 IO（无内置超时）。
///
/// 用于破坏性/有副作用操作（创建目录、删除 `.part`）：超时返回时操作可能
/// 已部分生效，调用方无法据此判断结果，因此不设短超时，等待阻塞任务完成或
/// 由操作系统调用本身失败。`label` 只用于 join 失败诊断。
async fn run_blocking_local<T, F>(label: &str, work: F) -> Result<T, AppError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, AppError> + Send + 'static,
{
    match tokio::task::spawn_blocking(work).await {
        Ok(result) => result,
        Err(join_error) => Err(AppError::Io(std::io::Error::other(format!(
            "local filesystem task failed: {label}: {join_error}"
        )))),
    }
}

/// 在阻塞线程池执行本地 IO，并以超时隔离慢路径。
///
/// 只用于只读枚举（目录列表、`.part` 扫描）：超时安全（可重试、无副作用）。
/// 时间参数显式传入便于测试（生产统一使用 [`LOCAL_LIST_TIMEOUT`]）。
async fn run_blocking_local_with_timeout<T, F>(
    label: &str,
    timeout: Duration,
    work: F,
) -> Result<T, AppError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, AppError> + Send + 'static,
{
    match tokio::time::timeout(timeout, run_blocking_local(label, work)).await {
        Err(_) => Err(AppError::Io(std::io::Error::new(
            std::io::ErrorKind::TimedOut,
            format!(
                "local filesystem operation timed out after {} ms: {label}",
                timeout.as_millis()
            ),
        ))),
        Ok(result) => result,
    }
}

/// 列出本地目录（真实 fs；不存在/不可读以错误返回）。
///
/// 异步命令 + 阻塞线程池 + 10s 超时：离线 UNC/断开的映射盘不得阻塞其他
/// IPC 或窗口。超时错误经 `localLoadError`/`localPathUnreadable` 展示，
/// 前端保留当前目录与选择。条目原样透传 `local_fs::list_dir` 的结果
/// （含 F5 Task 1 的 `is_hidden` 标记）。
/// `local_list_dir` 纯异步实现（供命令层与单测复用）。
pub(crate) async fn local_list_dir_impl(path: String) -> Result<LocalDirListingDto, AppError> {
    let label = path.clone();
    run_blocking_local_with_timeout(&label, LOCAL_LIST_TIMEOUT, move || {
        crate::local_fs::list_dir_with_partial(&path).map_err(AppError::Io)
    })
    .await
}

#[tauri::command]
pub async fn local_list_dir(
    path: String,
    state: State<'_, AppState>,
) -> Result<LocalDirListingDto, AppError> {
    state.ensure_unlocked()?;
    local_list_dir_impl(path).await
}

/// `local_list_roots` 纯实现（供命令层与单测复用）。
pub(crate) fn local_list_roots_impl() -> Result<Vec<LocalRootDto>, AppError> {
    crate::local_fs::list_roots().map_err(AppError::Io)
}

/// 枚举本地根（F5 Task 0：盘符切换/“此电脑”入口的数据源）。
///
/// Windows 返回 `GetLogicalDrives` 已分配的盘符（`C:\` 形态），非 Windows
/// 返回 `/`；失败映射为 `AppError::Io`，前端在盘符菜单内展示原因并可重试。
/// 只枚举盘符，不读取任何盘符内容，也不影响当前目录列表。
#[tauri::command]
pub fn local_list_roots(state: State<'_, AppState>) -> Result<Vec<LocalRootDto>, AppError> {
    state.ensure_unlocked()?;
    local_list_roots_impl()
}

/// `local_create_dir` 纯异步实现（供命令层与单测复用）。
pub(crate) async fn local_create_dir_impl(path: String) -> Result<(), AppError> {
    let label = path.clone();
    run_blocking_local(&label, move || {
        crate::local_fs::create_dir_all(&path).map_err(AppError::Io)
    })
    .await
}

/// 创建本地目录（F4 Task 2 递归下载用）：递归创建父目录，已存在视为成功；
/// 空路径与“路径已存在但不是目录”以 IO 错误上抛（不静默创建失败）。
///
/// 异步 + `spawn_blocking`（F5 Task 2）：离线 UNC/断开映射盘上的创建不得
/// 阻塞命令线程。不设短超时——超时返回时目录可能已创建，调用方按幂等
/// 重试处理（`create_dir_all` 对已存在目录成功）；错误仍原样映射为
/// `AppError::Io`（含空路径/非目录目标）。
#[tauri::command]
pub async fn local_create_dir(
    path: String,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    state.ensure_unlocked()?;
    local_create_dir_impl(path).await
}

/// 校验下载目录存在且可写（F5 Task 5-1a）。
///
/// 语法：必须是绝对目录（允许 `D:\`、`/`、UNC 根；拒绝空/相对/`.`/`..`/
/// 设备命名空间）。存在性与类型读元数据；可写性在目标目录内创建唯一临时
/// 文件、写入少量字节并 `sync_all`，随后删除（失败清理尽力而为）。探测
/// 文件只落在目标目录内，不跟随设备命名空间。
///
/// 异步 + `spawn_blocking` + [`LOCAL_LIST_TIMEOUT`]：离线 UNC/断开映射盘
/// 不得阻塞命令线程。错误为稳定错误码（不含路径）：`invalid-path` /
/// `not-found` / `not-directory` / `not-writable` / `access-denied` /
/// `timeout` / `probe-failed: <原因>`；文案映射由前端负责。
/// `local_check_writable_dir` 纯异步实现（供命令层与单测复用）。
pub(crate) async fn local_check_writable_dir_impl(path: String) -> Result<(), String> {
    run_local_writable_probe(LOCAL_LIST_TIMEOUT, move || {
        crate::local_fs::check_writable_dir_detailed(&path)
    })
    .await
}

#[tauri::command]
pub async fn local_check_writable_dir(
    path: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state
        .ensure_unlocked()
        .map_err(|_| String::from("app_locked"))?;
    local_check_writable_dir_impl(path).await
}

/// 可写探测失败 → 稳定错误码（不含路径；`probe-failed` 才附带原因）。
fn local_writable_error_code(error: &WriteProbeError) -> String {
    match error.failure() {
        WriteProbeFailure::InvalidPath => String::from("invalid-path"),
        WriteProbeFailure::NotFound => String::from("not-found"),
        WriteProbeFailure::NotDirectory => String::from("not-directory"),
        WriteProbeFailure::AccessDenied => String::from("access-denied"),
        WriteProbeFailure::NotWritable => String::from("not-writable"),
        WriteProbeFailure::ProbeFailed => match error.detail() {
            Some(reason) => format!("probe-failed: {reason}"),
            None => String::from("probe-failed"),
        },
    }
}

/// 在阻塞线程池执行可写探测并按超时隔离（时间参数显式传入便于测试）。
///
/// 超时安全：探测只创建/删除自己的临时文件，超时返回后阻塞线程自行结束
/// （系统调用不可强制取消）；前端提示可重试。
async fn run_local_writable_probe<F>(timeout: Duration, work: F) -> Result<(), String>
where
    F: FnOnce() -> Result<(), WriteProbeError> + Send + 'static,
{
    match tokio::time::timeout(timeout, tokio::task::spawn_blocking(work)).await {
        Err(_) => Err(String::from("timeout")),
        Ok(Err(_)) => Err(String::from("probe-failed: task failed")),
        Ok(Ok(Ok(()))) => Ok(()),
        Ok(Ok(Err(error))) => Err(local_writable_error_code(&error)),
    }
}

/// 切换本地文件/目录的只读属性（F5 Task 4）。
///
/// Windows 使用 `std::fs::set_permissions` 的 readonly 位（文件属性）；非
/// Windows 明确返回 `Unsupported`（只读属性切换不在支持范围），不静默成功。
/// 链接类条目（符号链接/junction/reparse point）拒绝修改（不跟随目标）。
/// 异步 + 阻塞线程池：慢盘/离线 UNC 不占用命令线程；副作用操作不设短超时，
/// 失败原样映射为 `AppError::Io`，前端恢复原状态并提示。
#[tauri::command]
pub async fn local_set_readonly(
    path: String,
    readonly: bool,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    state.ensure_unlocked()?;
    let label = path.clone();
    run_blocking_local(&label, move || {
        crate::local_fs::set_readonly(&path, readonly).map_err(AppError::Io)
    })
    .await
}

/// 读取系统拖入条目的元数据（F5 Task 3）：真实绝对路径、不跟随链接。
///
/// 路径只作为本地源；空/相对/含 `..` 或设备命名空间/不存在均拒绝，并以
/// 稳定错误码拒绝（`invalid-path` / `not-found` / `unsupported-file-type` /
/// `probe-failed: {原因}`），前端据此显示 i18n 提示且不发起任何入队。
/// FIFO/字符/块设备等特殊文件返回 `unsupported-file-type`，前端计数后跳过。
/// 读取放在阻塞线程池并带 [`LOCAL_LIST_TIMEOUT`]：离线 UNC/断开映射盘不得
/// 阻塞命令线程；错误信息不含路径，避免把用户目录写入日志或提示详情。
/// probe IO 错误 → 前端稳定错误码（F5 Task 3 R1：特殊文件单独成码）。
fn local_probe_error_code(error: &std::io::Error) -> String {
    match error.kind() {
        std::io::ErrorKind::InvalidInput => String::from("invalid-path"),
        std::io::ErrorKind::NotFound => String::from("not-found"),
        std::io::ErrorKind::Unsupported => String::from("unsupported-file-type"),
        _ => format!("probe-failed: {error}"),
    }
}

#[tauri::command]
pub async fn local_probe_entry(
    path: String,
    state: State<'_, AppState>,
) -> Result<LocalProbeDto, String> {
    state
        .ensure_unlocked()
        .map_err(|_| String::from("app_locked"))?;
    match tokio::time::timeout(
        LOCAL_LIST_TIMEOUT,
        tokio::task::spawn_blocking(move || crate::local_fs::probe_entry(&path)),
    )
    .await
    {
        Err(_) => Err(String::from("probe-failed: timed out")),
        Ok(Err(_)) => Err(String::from("probe-failed: task failed")),
        Ok(Ok(Ok(entry))) => Ok(entry),
        Ok(Ok(Err(error))) => Err(local_probe_error_code(&error)),
    }
}

/// 在系统资源管理器中选中本地路径（F5 Task 3 拖出替代入口）。
///
/// Windows 使用 `explorer.exe /select,`；非 Windows 返回
/// `unsupported-platform`。空/相对/不存在/`.part` 临时文件都以稳定错误码
/// 拒绝（`invalid-path` / `not-found` / `part-file`），不伪造平台能力，也不
/// 把路径写入错误文案。
#[tauri::command]
pub async fn local_reveal_path(
    path: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state
        .ensure_unlocked()
        .map_err(|_| String::from("app_locked"))?;
    match tokio::time::timeout(
        LOCAL_LIST_TIMEOUT,
        tokio::task::spawn_blocking(move || crate::local_fs::reveal_in_file_manager(&path)),
    )
    .await
    {
        Err(_) => Err(String::from("reveal-failed: timed out")),
        Ok(Err(_)) => Err(String::from("reveal-failed: task failed")),
        Ok(Ok(result)) => result,
    }
}

#[cfg(test)]
mod local_probe_tests {
    use super::local_probe_error_code;

    #[test]
    fn probe_error_codes_are_stable_and_do_not_leak_paths() {
        let cases = [
            (
                std::io::ErrorKind::InvalidInput,
                "invalid-path",
            ),
            (std::io::ErrorKind::NotFound, "not-found"),
            (std::io::ErrorKind::Unsupported, "unsupported-file-type"),
        ];
        for (kind, expected) in cases {
            let error = std::io::Error::new(kind, "secret path must not leak");
            assert_eq!(local_probe_error_code(&error), expected);
        }
        let other = std::io::Error::other("permission denied");
        assert!(local_probe_error_code(&other).starts_with("probe-failed: "));
    }
}

// —— 外部链接打开（F5 终端链接识别与 Ctrl+点击） ——
//
// 终端内 Ctrl+点击 http(s) 链接的系统打开通道。校验与打开分离：
// [`validate_open_external_url`] 为纯函数（命令层与单测共用，无 IO）；
// [`open_url_in_shell`] 为 cfg(windows) 薄封装（单测不真实调用）。
// URL 不写日志、错误不回显 URL 全文（最多含稳定短语与数字错误码）。

/// 单个待打开 URL 的字符上限（F5）：浏览器/Shell 实践上限之内，防异常
/// 超长输入直接进 Shell。
pub const MAX_OPEN_EXTERNAL_URL_CHARS: usize = 2048;

/// 校验待打开的外部 URL（F5）。返回 trim 后的 URL；错误为稳定短语，不含
/// URL 全文。规则（决策：前后空白 trim 后合法即通过，以 trim 后的值打开）：
/// - trim 后非空；
/// - 不以反斜杠开头（UNC `\\server\share` 及任意反斜杠开头输入先于 scheme
///   判定拒绝——合法 web URL 不会以反斜杠开头）；
/// - 仅接受 `http://` 或 `https://` 前缀（ASCII 大小写不敏感）；裸 `www.`
///   域不接受（前端 addon matcher 亦只匹配显式 scheme）；
/// - 字符数 ≤ [`MAX_OPEN_EXTERNAL_URL_CHARS`]；
/// - 不含 < 0x20 的控制字符与 0x7f（trim 只去掉首尾空白，串内控制字符在此
///   拒绝，防换行/参数拆分注入）；其余字符不做白名单（URL 由系统 Shell 处理）。
pub fn validate_open_external_url(url: &str) -> Result<String, String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err(String::from("invalid-url: empty"));
    }
    if trimmed.starts_with('\\') {
        return Err(String::from("invalid-url: unc"));
    }
    let lower = trimmed.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err(String::from("invalid-url: scheme"));
    }
    if trimmed.chars().count() > MAX_OPEN_EXTERNAL_URL_CHARS {
        return Err(String::from("invalid-url: too-long"));
    }
    if trimmed.chars().any(|c| c < ' ' || c == '\x7f') {
        return Err(String::from("invalid-url: control-char"));
    }
    Ok(String::from(trimmed))
}

/// 用系统 Shell 打开 URL（F5，Windows 薄封装）：`ShellExecuteW(None, "open",
/// <UTF-16 零结尾 URL>, None, None, SW_SHOWNORMAL)`。返回值 ≤ 32 视为失败
/// （Shell 约定），错误只含短语与数字码（SE_ERR），不含 URL 内容。单测不
/// 真实调用本函数；调用方（[`open_external`]）已先完成校验。
#[cfg(windows)]
fn open_url_in_shell(url: &str) -> Result<(), String> {
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    // URL → UTF-16 零结尾（ShellExecuteW 要求宽字符串）。
    let mut wide: Vec<u16> = url.encode_utf16().collect();
    wide.push(0);
    let operation: Vec<u16> = "open".encode_utf16().chain(std::iter::once(0)).collect();
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(), // hwnd：无父窗口
            operation.as_ptr(),   // lpOperation: "open"
            wide.as_ptr(),        // lpFile: URL
            std::ptr::null(),     // lpParameters：无参数
            std::ptr::null(),     // lpDirectory：无工作目录
            SW_SHOWNORMAL,        // nShowCmd：正常显示
        )
    };
    // HINSTANCE 为指针类型：Shell 约定返回值 > 32 为成功，≤ 32 为 SE_ERR 码。
    let code = result as isize;
    if code > 32 {
        Ok(())
    } else {
        Err(format!("open-failed: se_err={code}"))
    }
}

/// 非 Windows：明确不支持（不伪造平台能力），与本地路径打开入口语义一致。
#[cfg(not(windows))]
fn open_url_in_shell(_url: &str) -> Result<(), String> {
    Err(String::from("unsupported-platform"))
}

/// 打开外部链接（F5）：终端 Ctrl+点击 URL 的系统打开通道。
///
/// 校验（[`validate_open_external_url`]）通过后经 ShellExecuteW 打开（见
/// [`open_url_in_shell`]）；非 Windows 返回 `unsupported-platform`。失败为
/// 固定短语（不含 URL 全文）；URL 不写日志。`app` 参数当前不使用
/// （ShellExecuteW 无需应用句柄），保留以维持既定命令形态；异步 +
/// `spawn_blocking` + 超时：Shell 首次调度的 COM 编组可能短暂阻塞，与本地
/// IO 命令同纪律不占用命令线程。失败不做前端提示（决策：链接打开失败属
/// 罕见环境问题，终端内无 toast 通道，不为此引入新 UI 面）。
#[tauri::command]
pub async fn open_external(
    _app: AppHandle,
    url: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state
        .ensure_unlocked()
        .map_err(|_| String::from("app_locked"))?;
    let target = validate_open_external_url(&url)?;
    match tokio::time::timeout(
        LOCAL_LIST_TIMEOUT,
        tokio::task::spawn_blocking(move || open_url_in_shell(&target)),
    )
    .await
    {
        Err(_) => Err(String::from("open-failed: timed out")),
        Ok(Err(_)) => Err(String::from("open-failed: task failed")),
        Ok(Ok(result)) => result,
    }
}

#[cfg(test)]
mod open_external_tests {
    use super::{validate_open_external_url, MAX_OPEN_EXTERNAL_URL_CHARS};

    /// 构造 `https://example.com/<重复 a>` 形态的 URL（长度可控）。
    fn long_url(chars: usize) -> String {
        // 前缀 "https://example.com/" 恰 20 字符。
        format!("https://example.com/{}", "a".repeat(chars.saturating_sub(20)))
    }

    #[test]
    fn accepts_http_and_https() {
        assert_eq!(
            validate_open_external_url("http://example.com"),
            Ok(String::from("http://example.com"))
        );
        assert_eq!(
            validate_open_external_url("https://example.com/a?b=c#d"),
            Ok(String::from("https://example.com/a?b=c#d"))
        );
    }

    #[test]
    fn accepts_ascii_case_insensitive_scheme_and_keeps_original_case() {
        assert_eq!(
            validate_open_external_url("HTTP://EXAMPLE.COM/PATH"),
            Ok(String::from("HTTP://EXAMPLE.COM/PATH"))
        );
        assert_eq!(
            validate_open_external_url("Https://Example.com"),
            Ok(String::from("Https://Example.com"))
        );
    }

    #[test]
    fn trims_surrounding_whitespace_and_returns_trimmed_value() {
        assert_eq!(
            validate_open_external_url("  https://example.com  "),
            Ok(String::from("https://example.com"))
        );
        assert_eq!(
            validate_open_external_url("\thttp://example.com\n"),
            Ok(String::from("http://example.com"))
        );
    }

    #[test]
    fn rejects_non_http_schemes_and_bare_hosts() {
        for input in [
            "ftp://example.com",
            "file:///C:/Windows",
            "javascript:alert(1)",
            "mailto:user@example.com",
            "example.com",
            "www.example.com",
            "http:example.com",
            "//example.com",
        ] {
            assert_eq!(
                validate_open_external_url(input),
                Err(String::from("invalid-url: scheme")),
                "input should be rejected as bad scheme: {input}"
            );
        }
    }

    #[test]
    fn rejects_unc_and_leading_backslash() {
        // 源码字面量对应运行时字符串：\\server\share、\\evil.com\c$。
        for input in ["\\\\server\\share", "\\\\evil.com\\c$", "\\x"] {
            assert_eq!(
                validate_open_external_url(input),
                Err(String::from("invalid-url: unc")),
                "input should be rejected as unc: {input}"
            );
        }
    }

    #[test]
    fn rejects_empty_and_whitespace_only() {
        assert_eq!(
            validate_open_external_url(""),
            Err(String::from("invalid-url: empty"))
        );
        assert_eq!(
            validate_open_external_url("   \t\r\n"),
            Err(String::from("invalid-url: empty"))
        );
    }

    #[test]
    fn rejects_overlong_url() {
        assert_eq!(
            validate_open_external_url(&long_url(MAX_OPEN_EXTERNAL_URL_CHARS)),
            Ok(long_url(MAX_OPEN_EXTERNAL_URL_CHARS))
        );
        assert_eq!(
            validate_open_external_url(&long_url(MAX_OPEN_EXTERNAL_URL_CHARS + 1)),
            Err(String::from("invalid-url: too-long"))
        );
    }

    #[test]
    fn rejects_control_characters_inside_url() {
        assert_eq!(
            validate_open_external_url("https://example.com/\u{01}x"),
            Err(String::from("invalid-url: control-char"))
        );
        assert_eq!(
            validate_open_external_url("https://exa\nmple.com"),
            Err(String::from("invalid-url: control-char"))
        );
        assert_eq!(
            validate_open_external_url("https://example.com/\u{7f}"),
            Err(String::from("invalid-url: control-char"))
        );
    }

    #[test]
    fn length_limit_counts_characters_not_bytes() {
        // 2047 个双字节字符 + 前缀：字节超 2048 但字符数仍 ≤ 上限，应通过。
        let prefix = "https://example.com/";
        let body = "曲".repeat(MAX_OPEN_EXTERNAL_URL_CHARS - prefix.chars().count() - 1);
        assert_eq!(
            validate_open_external_url(&format!("{prefix}{body}")),
            Ok(format!("{prefix}{body}"))
        );
    }

    #[test]
    fn error_phrases_never_contain_url_body() {
        let overlong = long_url(MAX_OPEN_EXTERNAL_URL_CHARS + 1);
        for (input, expected) in [
            ("ftp://secret-host.example/leak", "invalid-url: scheme"),
            ("\\\\secret-host\\share", "invalid-url: unc"),
            (overlong.as_str(), "invalid-url: too-long"),
            ("https://secret/\u{01}", "invalid-url: control-char"),
        ] {
            if let Err(message) = validate_open_external_url(input) {
                assert_eq!(message, expected);
                assert!(!message.contains("secret"), "error must not echo url: {message}");
            } else {
                panic!("input should be rejected: {input}");
            }
        }
    }
}

// —— 临时文件（.part）扫描与受保护删除（F2b Task 1） ——
//
// 传输临时文件命名为 `{目标路径}.{transferId}.part`（见 [`part_path_for`]）。
// 扫描只接受当前目录直接子项的普通文件，且文件名必须满足“末段 `.part`、
// 前一段为正整数 id”；未知 `.part`（用户自有文件）永不进入候选。删除只
// 接受 basename，重新校验模式/类型/目录归属，并在删除前用参数保护列表 +
// 当前传输队列的 `part_path` 复核；保护项、目录、符号链接一律不删。

/// 单次删除请求允许的 basename 上限（异常批量直接拒绝）。
pub const MAX_PART_DELETE_NAMES: usize = 2000;
/// 单段文件名最大字符数（常见文件系统单段 255 字节；按字符数保守校验）。
pub const MAX_PART_NAME_CHARS: usize = 255;

/// 扫描候选：应用创建的 `.part` 文件（名称、完整路径、字节大小）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PartFileDto {
    pub name: String,
    pub path: String,
    pub size: u64,
}

/// 删除结果中的单项失败（部分成功不中断整批删除）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PartDeleteFailure {
    pub name: String,
    pub error: String,
}

/// 批量删除应答：实际删除的 basename 与逐项失败原因。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct PartDeleteReport {
    pub deleted: Vec<String>,
    pub failed: Vec<PartDeleteFailure>,
}

/// 是否为应用传输临时文件名：`{任意非空目标}.{正整数 id}.part`。
///
/// 仅末段 `.part`、其前一段全部为 ASCII 数字且解析为正整数时成立；
/// 目标段允许点号/中文/空格（`a.b.12.part` 合法，`notes.part`、
/// `a.x.part`、`.12.part` 不合法）。
pub fn is_part_name(name: &str) -> bool {
    let Some(stem) = name.strip_suffix(".part") else {
        return false;
    };
    let Some((target, id_text)) = stem.rsplit_once('.') else {
        return false;
    };
    !target.is_empty()
        && !id_text.is_empty()
        && id_text.bytes().all(|byte| byte.is_ascii_digit())
        && id_text.parse::<u64>().is_ok_and(|id| id > 0)
}

/// 本地路径保护比较键：Windows 分隔符归一为 `/`、大小写不敏感、去尾部 `/`。
/// 仅用于保护列表与候选比较，不用于访问文件系统。
pub fn normalize_local_path(path: &str) -> String {
    let normalized = path.replace('\\', "/").to_lowercase();
    let trimmed = normalized.trim_end_matches('/');
    if trimmed.is_empty() {
        normalized
    } else {
        trimmed.to_owned()
    }
}

/// 本地保护集合：命令参数 + 当前传输队列 `part_path`（均按 Windows 语义归一）。
fn local_protected_set(
    protected_paths: &[String],
    transfer_part_paths: &[String],
) -> HashSet<String> {
    protected_paths
        .iter()
        .chain(transfer_part_paths)
        .map(|path| normalize_local_path(path))
        .filter(|path| !path.is_empty())
        .collect()
}

/// 远端保护集合：POSIX 路径精确匹配（不做大小写/分隔符归一）。
fn remote_protected_set(
    protected_paths: &[String],
    transfer_part_paths: &[String],
) -> HashSet<String> {
    protected_paths
        .iter()
        .chain(transfer_part_paths)
        .filter(|path| !path.is_empty())
        .cloned()
        .collect()
}

/// 当前传输服务中全部任务的 `part_path`（含 active/paused/failed 等状态）。
/// 服务未装配（凭证库未解锁）时为空集合。
fn transfer_part_paths(state: &AppState) -> Vec<String> {
    state
        .transfers()
        .map(|transfers| {
            transfers
                .list()
                .into_iter()
                .map(|item| item.part_path)
                .filter(|path| !path.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

/// 本地目录校验：空路径拒绝；不存在/不可读以 IO 错误返回；非目录明确拒绝。
fn require_local_directory(dir: &str) -> Result<PathBuf, AppError> {
    if dir.is_empty() {
        return Err(AppError::Transfer(String::from(
            "directory path is empty",
        )));
    }
    let path = PathBuf::from(dir);
    let metadata = std::fs::metadata(&path)?;
    if !metadata.is_dir() {
        return Err(AppError::Transfer(format!("not a directory: {dir}")));
    }
    Ok(path)
}

/// 远端 stat 结果的目录判定（M2）：不存在与“非目录”均为明确错误，
/// 不能把不可列目录当作空列表展示。
fn validate_remote_directory_stat(
    dir: &str,
    entry: Option<&RemoteEntry>,
) -> Result<(), AppError> {
    match entry {
        None => Err(AppError::Transfer(format!(
            "remote directory does not exist: {dir}"
        ))),
        Some(entry) if !entry.is_dir => {
            Err(AppError::Transfer(format!("not a directory: {dir}")))
        }
        Some(_) => Ok(()),
    }
}

/// 远端目录前置校验：先 stat 确认存在且为目录，再由调用方 list_dir。
async fn require_remote_directory(sftp: &SftpSession, dir: &str) -> Result<(), AppError> {
    if dir.is_empty() {
        return Err(AppError::Transfer(String::from(
            "directory path is empty",
        )));
    }
    let entry = sftp
        .stat(dir)
        .await
        .map_err(|error| AppError::Ssh(error.to_string()))?;
    validate_remote_directory_stat(dir, entry.as_ref())
}

/// 远端目录拼接（与 `SftpSession::list_dir` 的 `entry.path()` 规则一致）。
fn remote_join(dir: &str, name: &str) -> String {
    if dir.is_empty() {
        name.to_owned()
    } else if dir.ends_with('/') {
        format!("{dir}{name}")
    } else {
        format!("{dir}/{name}")
    }
}

/// C0/C1 控制字符与双向控制符（M3）：含这些字符的名称不进入候选/删除集，
/// 避免终端/UI 中的显示欺骗或不可见名称。
fn is_forbidden_part_name_char(character: char) -> bool {
    character.is_control()
        || matches!(
            character,
            '\u{061C}'
                | '\u{200E}'
                | '\u{200F}'
                | '\u{202A}'..='\u{202E}'
                | '\u{2066}'..='\u{2069}'
        )
}

/// 删除请求的 basename 校验：拒绝空、`.`/`..`、路径分隔符、控制字符与超长名称。
fn validate_part_basename(name: &str) -> Result<(), String> {
    if name.is_empty() {
        return Err(String::from("part file name is empty"));
    }
    if name == "." || name == ".." {
        return Err(format!("part file name is a directory reference: {name}"));
    }
    if name.chars().any(is_forbidden_part_name_char) {
        return Err(format!(
            "part file name contains control or bidirectional control characters: {name:?}"
        ));
    }
    if name.contains(['/', '\\']) {
        return Err(format!(
            "part file name must be a single path segment: {name}"
        ));
    }
    if name.chars().count() > MAX_PART_NAME_CHARS {
        return Err(format!(
            "part file name exceeds {MAX_PART_NAME_CHARS} characters"
        ));
    }
    Ok(())
}

/// 本地名称的额外约束（I1）：Windows 下拒绝盘符相对/ADS 冒号前缀；名称必须
/// 是单一普通路径组件（恰好一个 [`Component::Normal`]）。远端 POSIX 名称不走
/// 本函数，冒号不受影响。
fn validate_local_part_basename(name: &str) -> Result<(), String> {
    validate_part_basename(name)?;
    #[cfg(windows)]
    {
        if name.contains(':') {
            return Err(format!(
                "part file name must not contain a drive or alternate stream prefix: {name}"
            ));
        }
    }
    let mut components = Path::new(name).components();
    let first = components.next();
    if !matches!(first, Some(Component::Normal(_))) || components.next().is_some() {
        return Err(format!(
            "part file name is not a single path component: {name}"
        ));
    }
    Ok(())
}

/// 本地删除名称的目录归属：basename 规则 + `dir.join(name)` 的父路径必须仍
/// 是原目录（字面比较；`Path` 按组件比较，尾分隔符不影响）。
fn ensure_local_part_name_in_dir(dir: &Path, name: &str) -> Result<(), String> {
    validate_local_part_basename(name)?;
    let joined = dir.join(name);
    if joined.parent() != Some(dir) {
        return Err(format!(
            "part file name escapes the target directory: {name}"
        ));
    }
    Ok(())
}

/// 整批删除请求校验：数量上限、逐项 basename 校验、按请求顺序去重。
fn validate_part_delete_request_with(
    names: &[String],
    mut validate: impl FnMut(&str) -> Result<(), String>,
) -> Result<Vec<String>, AppError> {
    if names.len() > MAX_PART_DELETE_NAMES {
        return Err(AppError::Transfer(format!(
            "too many part names in one request: {} (max {MAX_PART_DELETE_NAMES})",
            names.len()
        )));
    }
    let mut seen = HashSet::new();
    let mut validated = Vec::with_capacity(names.len());
    for name in names {
        validate(name).map_err(AppError::Transfer)?;
        if seen.insert(name.as_str()) {
            validated.push(name.clone());
        }
    }
    Ok(validated)
}

/// 远端删除请求校验（POSIX 名称，允许冒号；拒绝控制字符与路径分隔符）。
fn validate_part_delete_request(names: &[String]) -> Result<Vec<String>, AppError> {
    validate_part_delete_request_with(names, validate_part_basename)
}

/// 本地删除请求校验：额外保证名称属于目标目录的单一普通组件。
fn validate_local_part_delete_request(
    dir: &Path,
    names: &[String],
) -> Result<Vec<String>, AppError> {
    validate_part_delete_request_with(names, |name| {
        ensure_local_part_name_in_dir(dir, name)
    })
}

/// 扫描本地目录直接子项：仅普通文件 + 应用模式 + 非保护项；不递归、不跟随链接。
fn scan_local_parts_with(
    dir: &str,
    protected: &HashSet<String>,
) -> Result<Vec<PartFileDto>, AppError> {
    let dir = require_local_directory(dir)?;
    let mut parts = Vec::new();
    for entry in std::fs::read_dir(&dir)? {
        let entry = entry?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        // 与删除侧同一本地 basename 规则：无法删除/不可见名称不进入候选。
        if !is_part_name(&name) || validate_local_part_basename(&name).is_err() {
            continue;
        }
        let path = entry.path();
        // symlink_metadata 不跟随链接：symlink/目录/其他特殊类型均不是候选。
        let Ok(metadata) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if !metadata.is_file() {
            continue;
        }
        if protected.contains(&normalize_local_path(&path.to_string_lossy())) {
            continue;
        }
        parts.push(PartFileDto {
            name,
            path: path.to_string_lossy().into_owned(),
            size: metadata.len(),
        });
    }
    parts.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.name.cmp(&b.name))
    });
    Ok(parts)
}

/// 删除本地 `.part`：重新校验模式/类型/保护；单项失败不影响其余项。
fn delete_local_parts_with(
    dir: &str,
    names: Vec<String>,
    protected: &HashSet<String>,
) -> Result<PartDeleteReport, AppError> {
    let dir = require_local_directory(dir)?;
    let names = validate_local_part_delete_request(&dir, &names)?;
    if names.is_empty() {
        // M5：空请求也打开目录验证可读性（与扫描一致）；非空请求语义不变。
        std::fs::read_dir(&dir)?;
        return Ok(PartDeleteReport::default());
    }
    let mut report = PartDeleteReport::default();
    for name in names {
        if !is_part_name(&name) {
            report.failed.push(PartDeleteFailure {
                name,
                error: String::from("name does not match the transfer part pattern"),
            });
            continue;
        }
        let path = dir.join(&name);
        // I1 删除前复核：拼接结果的父路径必须仍是目标目录。
        if path.parent() != Some(dir.as_path()) {
            report.failed.push(PartDeleteFailure {
                name,
                error: String::from("part file name escapes the target directory"),
            });
            continue;
        }
        if protected.contains(&normalize_local_path(&path.to_string_lossy())) {
            report.failed.push(PartDeleteFailure {
                name,
                error: String::from("protected: part file is still referenced by a transfer"),
            });
            continue;
        }
        let metadata = match std::fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) => {
                report.failed.push(PartDeleteFailure {
                    name,
                    error: format!("cannot inspect: {error}"),
                });
                continue;
            }
        };
        if !metadata.is_file() {
            report.failed.push(PartDeleteFailure {
                name,
                error: String::from("not a regular file"),
            });
            continue;
        }
        match std::fs::remove_file(&path) {
            Ok(()) => report.deleted.push(name),
            Err(error) => report.failed.push(PartDeleteFailure {
                name,
                error: format!("delete failed: {error}"),
            }),
        }
    }
    Ok(report)
}

/// 远端目录条目过滤：仅非目录 + 应用模式 + 单段安全名称 + 非保护项
/// （POSIX 精确比较）。
fn remote_part_candidates(
    dir: &str,
    entries: Vec<RemoteEntry>,
    protected: &HashSet<String>,
) -> Vec<PartFileDto> {
    entries
        .into_iter()
        .filter(|entry| {
            !entry.is_dir
                && is_part_name(&entry.name)
                && validate_part_basename(&entry.name).is_ok()
        })
        .filter(|entry| {
            !protected.contains(&entry.path)
                && !protected.contains(&remote_join(dir, &entry.name))
        })
        .map(|entry| PartFileDto {
            name: entry.name,
            path: entry.path,
            size: entry.size,
        })
        .collect()
}

/// 扫描远端目录直接子项（不存在/不可读时 list_dir 错误上抛）。
async fn scan_remote_parts_with(
    sftp: &SftpSession,
    dir: &str,
    protected: &HashSet<String>,
) -> Result<Vec<PartFileDto>, AppError> {
    require_remote_directory(sftp, dir).await?;
    let entries = sftp
        .list_dir(dir)
        .await
        .map_err(|error| AppError::Ssh(error.to_string()))?;
    Ok(remote_part_candidates(dir, entries, protected))
}

/// 删除远端 `.part`：先列目录确认目录可读与条目归属，再逐项重验后删除；
/// 非递归、目录/未知模式/保护项不删，单项失败不中断。
async fn delete_remote_parts_with(
    sftp: &SftpSession,
    dir: &str,
    names: Vec<String>,
    protected: &HashSet<String>,
) -> Result<PartDeleteReport, AppError> {
    require_remote_directory(sftp, dir).await?;
    let names = validate_part_delete_request(&names)?;
    let entries = sftp
        .list_dir(dir)
        .await
        .map_err(|error| AppError::Ssh(error.to_string()))?;
    let mut report = PartDeleteReport::default();
    if names.is_empty() {
        return Ok(report);
    }
    let by_name: HashMap<&str, &RemoteEntry> = entries
        .iter()
        .map(|entry| (entry.name.as_str(), entry))
        .collect();
    for name in names {
        if !is_part_name(&name) {
            report.failed.push(PartDeleteFailure {
                name,
                error: String::from("name does not match the transfer part pattern"),
            });
            continue;
        }
        let expected_path = remote_join(dir, &name);
        if protected.contains(&expected_path) {
            report.failed.push(PartDeleteFailure {
                name,
                error: String::from("protected: part file is still referenced by a transfer"),
            });
            continue;
        }
        let Some(entry) = by_name.get(name.as_str()) else {
            report.failed.push(PartDeleteFailure {
                name,
                error: String::from("not found in the listed directory"),
            });
            continue;
        };
        if protected.contains(&entry.path) {
            report.failed.push(PartDeleteFailure {
                name,
                error: String::from("protected: part file is still referenced by a transfer"),
            });
            continue;
        }
        if entry.is_dir {
            report.failed.push(PartDeleteFailure {
                name,
                error: String::from("not a regular file"),
            });
            continue;
        }
        match sftp.remove_file(Path::new(&entry.path)).await {
            Ok(()) => report.deleted.push(name),
            Err(error) => report.failed.push(PartDeleteFailure {
                name,
                error: format!("delete failed: {error}"),
            }),
        }
    }
    Ok(report)
}

/// 扫描本地当前目录的应用 `.part` 文件（保护项不返回）。
///
/// 异步 + `spawn_blocking` + [`LOCAL_LIST_TIMEOUT`]（F5 Task 2）：`read_dir`
/// 在离线 UNC/断开映射盘上可能阻塞到系统网络超时，不得占用命令线程。
/// 只读扫描超时安全（无副作用，可重试）；`State` 与保护集合在 `await`
/// 前快照为拥有所有权的数据，阻塞闭包不持有 `State`。
#[tauri::command]
pub async fn local_scan_parts(
    dir: String,
    protected_paths: Vec<String>,
    state: State<'_, AppState>,
) -> Result<Vec<PartFileDto>, AppError> {
    state.ensure_unlocked()?;
    let active = transfer_part_paths(&state);
    let protected = local_protected_set(&protected_paths, &active);
    scan_local_parts_blocking(dir, protected).await
}

/// `local_scan_parts` 的异步体（测试直接调用，复用同一超时路径）。
async fn scan_local_parts_blocking(
    dir: String,
    protected: HashSet<String>,
) -> Result<Vec<PartFileDto>, AppError> {
    let label = dir.clone();
    run_blocking_local_with_timeout(&label, LOCAL_LIST_TIMEOUT, move || {
        scan_local_parts_with(&dir, &protected)
    })
    .await
}

/// 删除本地当前目录的应用 `.part` 文件（basename 列表；部分失败返回报告）。
///
/// 异步 + `spawn_blocking`，不设短超时（F5 Task 2）：破坏性操作在超时返回
/// 时可能已部分删除，调用方无法据此判断结果；逐项成功/失败由
/// [`PartDeleteReport`] 报告，前端据失败项保留选择并允许重试。保护集合在
/// `await` 前快照。
#[tauri::command]
pub async fn local_delete_parts(
    dir: String,
    names: Vec<String>,
    protected_paths: Vec<String>,
    state: State<'_, AppState>,
) -> Result<PartDeleteReport, AppError> {
    state.ensure_unlocked()?;
    let active = transfer_part_paths(&state);
    let protected = local_protected_set(&protected_paths, &active);
    delete_local_parts_blocking(dir, names, protected).await
}

/// `local_delete_parts` 的异步体（测试直接调用；无短超时）。
async fn delete_local_parts_blocking(
    dir: String,
    names: Vec<String>,
    protected: HashSet<String>,
) -> Result<PartDeleteReport, AppError> {
    let label = dir.clone();
    run_blocking_local(&label, move || {
        delete_local_parts_with(&dir, names, &protected)
    })
    .await
}

/// 扫描远端当前目录的应用 `.part` 文件（保护项不返回）。
#[tauri::command]
pub async fn remote_scan_parts(
    session_id: u64,
    dir: String,
    protected_paths: Vec<String>,
    state: State<'_, AppState>,
) -> Result<Vec<PartFileDto>, AppError> {
    state.ensure_unlocked()?;
    let service = state.service().ok_or_else(vault_locked_error)?;
    let sftp = service.sftp(session_id).await?;
    // 传输队列快照尽量贴近实际扫描/删除时刻，缩小新任务入队的竞态窗口。
    let active = transfer_part_paths(&state);
    let protected = remote_protected_set(&protected_paths, &active);
    scan_remote_parts_with(&sftp, &dir, &protected).await
}

/// 删除远端当前目录的应用 `.part` 文件（basename 列表；部分失败返回报告）。
#[tauri::command]
pub async fn remote_delete_parts(
    session_id: u64,
    dir: String,
    names: Vec<String>,
    protected_paths: Vec<String>,
    state: State<'_, AppState>,
) -> Result<PartDeleteReport, AppError> {
    state.ensure_unlocked()?;
    let service = state.service().ok_or_else(vault_locked_error)?;
    let sftp = service.sftp(session_id).await?;
    // 删除前的最后一次保护快照（参数 + 当前全部传输 part_path）。
    let active = transfer_part_paths(&state);
    let protected = remote_protected_set(&protected_paths, &active);
    delete_remote_parts_with(&sftp, &dir, names, &protected).await
}

// —— 当前会话弹出窗口（F1 Task 2） ——

/// 弹出窗口固定标签（同一时间最多一个；capability/default.json 覆盖）。
pub const SFTP_POPOUT_WINDOW_LABEL: &str = "sftp-popout";
/// hostId（书签 uuid）最大字符数；异常/超长参数拒绝创建。
#[cfg(desktop)]
const SFTP_POPOUT_HOST_ID_MAX_CHARS: usize = 128;
/// 注入/标题使用的 label 最大字符数（前端解析器同值；超长截断可展示）。
#[cfg(any(desktop, test))]
const SFTP_POPOUT_LABEL_MAX_CHARS: usize = 120;
/// 默认窗口尺寸（brief 固定）。
#[cfg(desktop)]
const SFTP_POPOUT_WIDTH: f64 = 1200.0;
#[cfg(desktop)]
const SFTP_POPOUT_HEIGHT: f64 = 800.0;
#[cfg(desktop)]
const SFTP_POPOUT_MIN_WIDTH: f64 = 720.0;
#[cfg(desktop)]
const SFTP_POPOUT_MIN_HEIGHT: f64 = 480.0;
/// 旧窗口销毁后等待固定标签释放的上限（评审 I2：有界轮询，不无限等待）。
#[cfg(any(desktop, test))]
const SFTP_POPOUT_RELEASE_TIMEOUT: Duration = Duration::from_secs(2);
/// 首次退避间隔与最大退避间隔（短轮询，近似事件循环处理延迟）。
#[cfg(any(desktop, test))]
const SFTP_POPOUT_RELEASE_FIRST_DELAY: Duration = Duration::from_millis(20);
#[cfg(any(desktop, test))]
const SFTP_POPOUT_RELEASE_MAX_DELAY: Duration = Duration::from_millis(100);

/// 弹出窗口原子元数据：同时保存 `session_id` 与清洗后的 `label`（C2 解锁恢复 OS 标题）。
#[derive(Debug, Clone)]
pub struct PopoutWindowMeta {
    pub session_id: u64,
    pub label: String,
}

/// 弹出窗口槽位：记录当前窗口绑定的 `(session_id, label)`，用于同会话聚焦 /
/// 不同会话销毁重建与锁屏 OS 标题遮蔽/恢复。tokio Mutex 允许命令在等待旧标签
/// 释放期间跨 `.await` 持有串行化守卫，并保证 `session_id` 与 `label` 原子一致。
#[derive(Default)]
pub struct SftpPopoutSlot {
    meta: tokio::sync::Mutex<Option<PopoutWindowMeta>>,
}

impl SftpPopoutSlot {
    /// 读取当前弹出窗口的清洗后标题 label（锁不跨 UI 调用）。
    pub async fn current_label(&self) -> Option<String> {
        self.meta
            .lock()
            .await
            .as_ref()
            .map(|entry| entry.label.clone())
    }
}

/// 标题/label 清洗：控制字符折叠为空格、去首尾空白、空值回退 `SFTP`、
/// 超长按字符（非字节）截断——主机名中文/emoji 不被截半。
#[cfg(any(desktop, test))]
fn sftp_popout_label(raw: &str) -> String {
    let sanitized: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let trimmed = sanitized.trim();
    if trimmed.is_empty() {
        return String::from("SFTP");
    }
    trimmed.chars().take(SFTP_POPOUT_LABEL_MAX_CHARS).collect()
}

/// 窗口标题：文件标识 + 主机/会话名（不包含凭证或连接细节）。
fn sftp_popout_title(label: &str) -> String {
    format!("文件 · {label} · TKTERMINAL")
}

/// initialization_script：在文档解析前写入 `window.__TK_SFTP_POPOUT__`，
/// dev（http://localhost:5173）与生产（tauri://）加载路径一致，无 URL 编码
/// 分支。JSON 由 serde_json 序列化；另外转义 U+2028/U+2029，避免脚本字符串
/// 在这些行分隔符处被 JS 解析器截断。
#[cfg(any(desktop, test))]
fn sftp_popout_initialization_script(
    session_id: u64,
    host_id: Option<&str>,
    label: &str,
) -> String {
    let payload = serde_json::json!({
        "sessionId": session_id,
        "hostId": host_id,
        "label": label,
    });
    let json = payload
        .to_string()
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029");
    format!("window.__TK_SFTP_POPOUT__ = {json};")
}

/// 有界轮询固定标签释放（评审 I2）：`destroy()` 由事件循环异步处理，立即
/// `build()` 可能因标签仍占用而失败。首次 20ms、翻倍至最大 100ms，总上限
/// 2s；超时返回可展示错误，不无限等待。
#[cfg(any(desktop, test))]
async fn wait_until_popout_released<F>(mut occupied: F) -> Result<(), String>
where
    F: FnMut() -> bool,
{
    let deadline = tokio::time::Instant::now() + SFTP_POPOUT_RELEASE_TIMEOUT;
    let mut delay = SFTP_POPOUT_RELEASE_FIRST_DELAY;
    while occupied() {
        if tokio::time::Instant::now() >= deadline {
            return Err(String::from("旧弹出窗口未能及时关闭，请稍后重试"));
        }
        tokio::time::sleep(delay).await;
        delay = (delay * 2).min(SFTP_POPOUT_RELEASE_MAX_DELAY);
    }
    Ok(())
}

/// 生产入口：固定标签是否仍被窗口管理器占用。
#[cfg(desktop)]
async fn wait_for_popout_release(app: &AppHandle) -> Result<(), String> {
    wait_until_popout_released(|| {
        app.get_webview_window(SFTP_POPOUT_WINDOW_LABEL).is_some()
    })
    .await
}

/// 打开/聚焦当前会话弹出窗口：
/// - `session_id` 必须为正；
/// - 系统资源管理器拖入不在本窗口支持：构建调用
///   `disable_drag_drop_handler()`，不接收 Tauri 拖放事件（主窗口
///   `dragDropEnabled: true`；内部跨栏拖拽为 Pointer Events，popout 仍可用）；
/// - 同会话重复点击 → 聚焦既有窗口（窗口可能被最小化，先还原）；
/// - 不同会话 → 销毁旧窗口后按固定标签重建（单实例、不累积窗口）；
/// - 失败返回可展示错误（前端以 action-error 显示，不用原生弹窗）。
#[cfg(desktop)]
#[tauri::command]
pub async fn sftp_popout_open(
    app: AppHandle,
    slot: State<'_, SftpPopoutSlot>,
    state: State<'_, AppState>,
    session_id: u64,
    host_id: Option<String>,
    label: String,
) -> Result<(), String> {
    state
        .ensure_unlocked()
        .map_err(|_| String::from("app_locked"))?;
    if session_id == 0 {
        return Err(String::from("session id must be positive"));
    }
    let host_id = host_id
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    if let Some(host) = host_id.as_deref() {
        if host.chars().count() > SFTP_POPOUT_HOST_ID_MAX_CHARS {
            return Err(String::from("host id is too long"));
        }
        if host.chars().any(char::is_control) {
            return Err(String::from("host id contains control characters"));
        }
    }
    let label = sftp_popout_label(&label);

    let mut current = slot.meta.lock().await;
    if let Some(window) = app.get_webview_window(SFTP_POPOUT_WINDOW_LABEL) {
        // I-1：复用分支前二次复核锁定态。
        state
            .ensure_unlocked()
            .map_err(|_| String::from("app_locked"))?;
        if current.as_ref().is_some_and(|m| m.session_id == session_id) {
            let _ = window.unminimize();
            window
                .show()
                .map_err(|error| format!("无法显示弹出窗口：{error}"))?;
            window
                .set_focus()
                .map_err(|error| format!("无法聚焦弹出窗口：{error}"))?;
            return Ok(());
        }
        // 不同会话：固定标签只允许一个窗口；先销毁并等待管理器释放标签，
        // 避免立即 rebuild 命中“label already exists”。
        window
            .destroy()
            .map_err(|error| format!("无法关闭旧弹出窗口：{error}"))?;
        *current = None;
        wait_for_popout_release(&app).await?;
    }

    // I-1：build 前二次复核锁定态，避免等待旧窗口销毁期间被锁定仍建出含主机名窗口。
    state
        .ensure_unlocked()
        .map_err(|_| String::from("app_locked"))?;
    let script = sftp_popout_initialization_script(session_id, host_id.as_deref(), &label);
    let window = WebviewWindowBuilder::new(
        &app,
        SFTP_POPOUT_WINDOW_LABEL,
        WebviewUrl::App("index.html".into()),
    )
    .title(sftp_popout_title(&label))
    .inner_size(SFTP_POPOUT_WIDTH, SFTP_POPOUT_HEIGHT)
    .min_inner_size(SFTP_POPOUT_MIN_WIDTH, SFTP_POPOUT_MIN_HEIGHT)
    .decorations(false)
    .resizable(true)
    .disable_drag_drop_handler()
    .initialization_script(script)
    .center()
    .build()
    .map_err(|error| format!("无法打开弹出窗口：{error}"))?;
    // I-1：build 返回后若并发已锁定，立即遮蔽 OS 窗口标题为静态值。
    if state.is_app_locked() {
        let _ = window.set_title(APP_LOCK_STATIC_POPOUT_TITLE);
    } else {
        let _ = window.set_focus();
    }
    *current = Some(PopoutWindowMeta { session_id, label });
    Ok(())
}

#[cfg(not(desktop))]
#[tauri::command]
pub async fn sftp_popout_open(
    app: AppHandle,
    slot: State<'_, SftpPopoutSlot>,
    state: State<'_, AppState>,
    session_id: u64,
    host_id: Option<String>,
    label: String,
) -> Result<(), String> {
    state
        .ensure_unlocked()
        .map_err(|_| String::from("app_locked"))?;
    let _ = (app, slot, session_id, host_id, label);
    Err(String::from("unsupported-platform"))
}

#[cfg(test)]
mod popout_tests {
    use super::*;

    /// 从 initialization_script 取出 JSON 文本（前缀/后缀契约）。
    fn script_json(script: &str) -> serde_json::Value {
        let prefix = "window.__TK_SFTP_POPOUT__ = ";
        let json = script
            .strip_prefix(prefix)
            .and_then(|rest| rest.strip_suffix(';'))
            .expect("initialization script wraps JSON");
        serde_json::from_str(json).expect("initialization script embeds valid JSON")
    }

    #[test]
    fn label_is_single_line_and_bounded() {
        assert_eq!(sftp_popout_label("  web-01  "), "web-01");
        assert_eq!(sftp_popout_label("a\nb\tc"), "a b c");
        assert_eq!(sftp_popout_label("   "), "SFTP");
        let long = "x".repeat(SFTP_POPOUT_LABEL_MAX_CHARS + 20);
        assert_eq!(
            sftp_popout_label(&long).chars().count(),
            SFTP_POPOUT_LABEL_MAX_CHARS,
            "label truncates by chars"
        );
        let chinese = "主机".repeat(SFTP_POPOUT_LABEL_MAX_CHARS);
        assert_eq!(
            sftp_popout_label(&chinese).chars().count(),
            SFTP_POPOUT_LABEL_MAX_CHARS,
            "multi-byte label truncates by chars, not bytes"
        );
    }

    #[test]
    fn title_contains_label_without_credentials() {
        let title = sftp_popout_title("web-01");
        assert!(title.contains("web-01"), "title carries host/session name");
        assert!(title.contains("文件"), "title carries module label");
        assert!(!title.contains("password"), "no credentials in title");
    }

    #[test]
    fn initialization_script_embeds_expected_payload() {
        let script = sftp_popout_initialization_script(42, Some("bm-1"), "web-01");
        let value = script_json(&script);
        assert_eq!(value["sessionId"], serde_json::json!(42));
        assert_eq!(value["hostId"], serde_json::json!("bm-1"));
        assert_eq!(value["label"], serde_json::json!("web-01"));
    }

    #[test]
    fn initialization_script_handles_null_host_and_special_chars() {
        let script = sftp_popout_initialization_script(7, None, "a\"b\\c\u{2028}d");
        assert!(script.is_ascii(), "line separator escaped inside script");
        assert!(script.contains("\\u2028"));
        let value = script_json(&script);
        assert!(value["hostId"].is_null());
        assert_eq!(value["label"], serde_json::json!("a\"b\\c\u{2028}d"));
    }

    #[tokio::test(start_paused = true)]
    async fn release_wait_polls_until_window_leaves() {
        let mut checks = 0;
        let result = wait_until_popout_released(|| {
            checks += 1;
            checks <= 3
        })
        .await;
        assert!(result.is_ok(), "window release observed within bound");
        assert_eq!(checks, 4, "released state is re-checked before build");
    }

    #[tokio::test(start_paused = true)]
    async fn release_wait_times_out_bounded_with_displayable_error() {
        let start = tokio::time::Instant::now();
        let result = wait_until_popout_released(|| true).await;
        let error = result.expect_err("still-occupied label must time out");
        assert!(error.contains("旧弹出窗口"), "error is displayable: {error}");
        assert!(start.elapsed() >= SFTP_POPOUT_RELEASE_TIMEOUT);
        assert!(
            start.elapsed() < SFTP_POPOUT_RELEASE_TIMEOUT + Duration::from_secs(1),
            "bounded wait, not infinite: {:?}",
            start.elapsed()
        );
    }
}

// —— 解锁路径测试（Round 4 解锁性能） ——

#[cfg(test)]
mod unlock_tests {
    use super::*;
    use std::path::{Path, PathBuf};
    use std::time::{Instant, SystemTime, UNIX_EPOCH};

    const MASTER: &str = "cmd-test-master-pass";

    fn temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock before epoch")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "tktermial-cmd-test-{label}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn sample() -> Credential {
        Credential {
            id: uuid::Uuid::new_v4(),
            name: String::from("dev-server"),
            kind: CredentialKind::Password {
                secret: zeroize::Zeroizing::new(b"S3cret!".to_vec()),
            },
            totp: None,
        }
    }

    /// 单次推导锁定：unlock 后索引取内存集合——盘上文件损坏，vault_list
    /// 仍完整返回（索引不重读盘/第二次 KDF 已消除）。
    #[test]
    fn unlock_index_served_from_memory() {
        let dir = temp_dir("unlock-memory");
        {
            let state = AppState::init(&dir).expect("init");
            state.vault_create(MASTER).expect("create vault");
            state.vault_add(sample(), None).expect("add credential");
            // drop 释放 Unlocked 槽位 → 重建后为 Locked（走 unlock 路径）。
        }
        let state = AppState::init(&dir).expect("reinit");
        state.vault_unlock(MASTER).expect("unlock with master");

        // 解锁后破坏盘上文件：vault_list 仍返回内存索引。
        std::fs::write(dir.join("vault.json"), b"corrupted-after-unlock").expect("corrupt file");
        let list = state.vault_list().expect("vault_list from memory index");
        assert_eq!(list.len(), 1, "index served from memory after unlock");
        assert_eq!(list[0].name, "dev-server");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 错误口令仍按口令错误呈现（非遗留库不迁移），UX 语义不变。
    #[test]
    fn wrong_password_still_reports_bad_password() {
        let dir = temp_dir("wrong-pass");
        {
            let state = AppState::init(&dir).expect("init");
            state.vault_create(MASTER).expect("create vault");
        }
        let state = AppState::init(&dir).expect("reinit");
        let err = state.vault_unlock("totally-wrong").expect_err("must fail");
        assert!(
            err.to_string().contains("bad passphrase"),
            "wrong password must surface as bad passphrase, got {err}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Round 10 H：vault 磁盘格式契约——core `CredentialStore` 落盘后，
    /// 直接复用 core `VaultDocument`（age 解密 + serde 字段名契约）读回一致。
    #[test]
    fn vault_disk_contract_matches_command_layer_doc() {
        let dir = temp_dir("vault-contract");
        let path = dir.join("vault.json");
        let store = tk_core::credentials::CredentialStore::create(&path, MASTER).expect("create");
        let credential = sample();
        let id = credential.id;
        store.add(credential).expect("add");
        let owned = Credential {
            id: uuid::Uuid::new_v4(),
            name: String::from("host-owned"),
            kind: CredentialKind::Password {
                secret: zeroize::Zeroizing::new(b"owned-secret".to_vec()),
            },
            totp: None,
        };
        let owned_id = owned.id;
        let owner = uuid::Uuid::new_v4();
        let target = tk_core::credentials::CredentialTarget {
            host: String::from("10.0.0.8"),
            port: 22,
            username: String::from("ops"),
        };
        store
            .add_host_owned(owned, owner, target.clone(), Some(1_790_000_000_000))
            .expect("add host-owned");
        store.save().expect("save");

        let ciphertext = std::fs::read(&path).expect("read vault");
        let plaintext = age::decrypt(&scrypt_identity(MASTER), &ciphertext).expect("decrypt");
        let doc: VaultDocument = serde_json::from_slice(&plaintext).expect("parse contract doc");
        assert_eq!(doc.schema_version, VAULT_SCHEMA_VERSION, "落盘必须写 schema_version=2");
        assert_eq!(doc.credentials.len(), 2, "command-layer doc reads core payload");
        let shared = doc
            .credentials
            .iter()
            .find(|c| c.id == id)
            .expect("shared credential present");
        assert_eq!(shared.name, "dev-server", "name field contract");
        assert!(
            matches!(
                &shared.kind,
                tk_core::credentials::CredentialKind::Password { .. }
            ),
            "kind 外部标签契约（Password/Key）"
        );
        let binding = doc
            .host_bindings
            .get(&owned_id)
            .expect("host_bindings 字段名/键值契约");
        assert_eq!(binding.owner_bookmark_id, owner);
        assert_eq!(binding.target, Some(target));
        assert_eq!(binding.state, tk_core::credentials::HostBindingState::Confirmed);
        assert!(doc.host_owned.contains(&owned_id));
        assert!(!doc.host_bindings.contains_key(&id), "shared credential has no binding");
        assert!(!doc.host_owned.contains(&id), "shared credential has no marker");

        // 旧文档缺 host_bindings/host_owned/schema_version 字段：默认空/1，不报错。
        let legacy: VaultDocument =
            serde_json::from_slice(br#"{"credentials":[]}"#).expect("legacy doc parses");
        assert!(legacy.host_bindings.is_empty());
        assert!(legacy.host_owned.is_empty());
        assert_eq!(legacy.schema_version, 1, "missing schema_version defaults to 1");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// S3/S0 承接：SSH 交互开放必须带 hostkey 提示通道；缺失时命令层拒绝，
    /// 不得回退 auto 静默建立信任。Local 会话不受约束。
    #[test]
    fn ssh_session_open_without_hostkey_channel_is_rejected() {
        let ssh = SessionKind::Ssh {
            bookmark_id: uuid::Uuid::new_v4(),
        };
        let err = require_hostkey_channel(&ssh, &None).expect_err("missing channel rejected");
        assert!(
            err.to_string().contains("host-key confirmation channel"),
            "error explains missing hostkey channel, got {err}"
        );
        assert!(
            require_hostkey_channel(&ssh, &Some("token".into())).is_ok(),
            "ssh with prompt channel is allowed"
        );
        assert!(
            require_hostkey_channel(&SessionKind::Local { shell: None }, &None).is_ok(),
            "local session needs no hostkey channel"
        );
    }

    /// M0 空口令遗留库：解锁**不**再静默迁移——返回 `legacy_migration_required`
    /// 且磁盘字节不变；显式 `vault_migrate_legacy` 后才写盘，新口令可用。
    #[test]
    fn legacy_empty_password_vault_requires_explicit_migration() {
        let dir = temp_dir("legacy-migrate");
        std::fs::create_dir_all(&dir).expect("create dir");
        // 构造 M0 遗留库：空口令 age 加密的本库文档形态。
        let doc = serde_json::json!({ "credentials": [] });
        let plaintext = serde_json::to_vec(&doc).expect("serialize legacy doc");
        let encryptor = age::Encryptor::with_user_passphrase(SecretString::from(String::new()));
        let mut out = Vec::new();
        let mut writer = encryptor.wrap_output(&mut out).expect("wrap output");
        std::io::Write::write_all(&mut writer, &plaintext).expect("write plaintext");
        writer.finish().expect("finish encrypt");
        std::fs::write(dir.join("vault.json"), &out).expect("write legacy vault");
        let original_bytes = out.clone();

        let state = AppState::init(&dir).expect("init");
        let err = state
            .vault_unlock("new-master-passphrase")
            .expect_err("legacy vault must not migrate on unlock");
        assert_eq!(
            err.code,
            VaultErrorCode::LegacyMigrationRequired,
            "unlock must ask for explicit migration"
        );
        let after_unlock = std::fs::read(dir.join("vault.json")).expect("read vault");
        assert_eq!(after_unlock, original_bytes, "解锁不得改写磁盘");

        // 迁移后新口令再次解锁（重建 Locked 槽位）直接成功。
        state
            .vault_migrate_legacy("new-master-passphrase")
            .expect("explicit migration succeeds");
        drop(state);
        let state = AppState::init(&dir).expect("reinit");
        state
            .vault_unlock("new-master-passphrase")
            .expect("migrated vault opens with new password");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Important 2（R2）：遗留空口令库迁移必须原样保留 `host_bindings`——否则
    /// 迁移后 host-owned 凭证静默退化为 shared，绑定随主机删除逻辑失效。
    #[test]
    fn legacy_empty_password_migration_preserves_host_bindings() {
        let dir = temp_dir("legacy-migrate-bindings");
        let credential_id = uuid::Uuid::new_v4();
        let owner = bookmark_with(Some(credential_id), "owned-host");
        let owner_id = owner.id;
        BookmarkStore::load(&dir.join("bookmarks.json"))
            .expect("load bookmarks")
            .upsert(owner)
            .expect("seed owner bookmark");

        // M0 遗留库：空口令加密、含 v1 裸 UUID host_bindings 的本库文档形态。
        let legacy = serde_json::json!({
            "schema_version": 1,
            "credentials": [{
                "id": credential_id,
                "name": "legacy-owned",
                "kind": { "Password": { "secret": [108, 101, 103, 97, 99, 121, 45, 115, 101, 99, 114, 101, 116] } }
            }],
            "host_bindings": { credential_id.to_string(): owner_id.to_string() }
        });
        let plaintext = serde_json::to_vec(&legacy).expect("serialize legacy doc");
        let encryptor = age::Encryptor::with_user_passphrase(SecretString::from(String::new()));
        let mut out = Vec::new();
        let mut writer = encryptor.wrap_output(&mut out).expect("wrap output");
        std::io::Write::write_all(&mut writer, &plaintext).expect("write plaintext");
        writer.finish().expect("finish encrypt");
        std::fs::write(dir.join("vault.json"), &out).expect("write legacy vault");

        let state = AppState::init(&dir).expect("init");
        let err = state
            .vault_unlock("new-master-passphrase")
            .expect_err("legacy vault requires explicit migration");
        assert_eq!(err.code, VaultErrorCode::LegacyMigrationRequired);
        let unchanged = std::fs::read(dir.join("vault.json")).expect("read vault");
        assert_eq!(unchanged, out, "解锁不得改写遗留库");

        state
            .vault_migrate_legacy("new-master-passphrase")
            .expect("explicit migration succeeds");
        let list = state.vault_list().expect("list after migration");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].scope, "host", "迁移后绑定必须保留");
        assert_eq!(list[0].owner_bookmark_id, Some(owner_id));

        // 迁移落盘后新口令重开：绑定仍在（不是仅内存镜像）。
        drop(state);
        let reopened = AppState::init(&dir).expect("reinit");
        reopened
            .vault_unlock("new-master-passphrase")
            .expect("migrated vault opens with new password");
        let list = reopened.vault_list().expect("list after reload");
        assert_eq!(list[0].scope, "host");
        assert_eq!(list[0].owner_bookmark_id, Some(owner_id));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// S1 命令层：vault_update 同步索引/落盘，has_passphrase 为计算字段；
    /// 清除密钥口令后重开仍生效。
    #[test]
    fn vault_update_syncs_index_and_persists() {
        let dir = temp_dir("vault-update");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");
        let id = state
            .vault_add(Credential {
                id: uuid::Uuid::new_v4(),
                name: String::from("dev-key"),
                kind: CredentialKind::Key {
                    pem: zeroize::Zeroizing::new(b"PEM".to_vec()),
                    passphrase: Some(zeroize::Zeroizing::new(b"pass".to_vec())),
                },
                totp: None,
            }, None)
            .expect("add key credential");

        let list = state.vault_list().expect("list");
        assert_eq!(list[0].has_passphrase, Some(true), "密钥含口令");

        state
            .vault_update(id, String::from("rotated-key"), None, true, TotpUpdate::Keep)
            .expect("clear passphrase");
        let list = state.vault_list().expect("list after update");
        assert_eq!(list[0].name, "rotated-key");
        assert_eq!(list[0].has_passphrase, Some(false), "清除后已无口令");

        // 重建 AppState（Locked）→ 解锁：更新与清除均已落盘。
        drop(state);
        let state = AppState::init(&dir).expect("reinit");
        state.vault_unlock(MASTER).expect("unlock");
        let list = state.vault_list().expect("list after reload");
        assert_eq!(list[0].name, "rotated-key");
        assert_eq!(list[0].has_passphrase, Some(false));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 故障注入演练（E5）：vault 落盘失败 → 删除回滚。把 vault.json 换成目录
    /// 使原子写失败；删除必须失败且内存索引/集合保持原样；移除阻塞后重试成功。
    #[test]
    fn vault_delete_write_failure_rolls_back_memory_and_recovers() {
        let dir = temp_dir("vault-delete-write-fail");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");
        let id = state.vault_add(sample(), None).expect("add credential");
        let vault_path = dir.join("vault.json");
        std::fs::remove_file(&vault_path).expect("remove vault file");
        std::fs::create_dir(&vault_path).expect("block vault path with directory");

        let err = state.vault_delete(id).expect_err("vault save must fail");
        assert!(
            err.to_string().contains("io error"),
            "expected io error, got {err}"
        );
        let list = state.vault_list().expect("list after failed delete");
        assert_eq!(list.len(), 1, "删除失败必须回滚内存索引");

        // 恢复入口：移除阻塞目录后重试同一删除。
        std::fs::remove_dir(&vault_path).expect("remove blocking directory");
        state.vault_delete(id).expect("retry delete after recovery");
        assert!(state.vault_list().expect("list after retry").is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// S2 夹具：引用指定凭证（或未配置）的书签。
    fn bookmark_with(credential_id: Option<uuid::Uuid>, name: &str) -> tk_core::model::Bookmark {
        tk_core::model::Bookmark {
            id: uuid::Uuid::new_v4(),
            name: String::from(name),
            group_id: None,
            host: String::from("10.0.0.8"),
            port: 22,
            username: String::from("root"),
            credential_id,
            color: None,
            favorite: false,
            last_connected_at: None,
            tunnels: Vec::new(),
        }
    }

    /// IPC 线上契约：结果字段名与状态词（前端按 `cleared_bookmarks` /
    /// `references_cleared_delete_failed` 判定恢复路径，变更需此测试同步）。
    #[test]
    fn credential_delete_result_wire_contract() {
        let success = CredentialDeleteResult {
            removed: true,
            cleared_bookmarks: 2,
            status: CredentialDeleteStatus::Deleted,
            error: None,
        };
        let json = serde_json::to_value(&success).expect("serialize result");
        assert_eq!(json["removed"], true);
        assert_eq!(json["cleared_bookmarks"], 2);
        assert_eq!(json["status"], "deleted");
        assert!(json["error"].is_null(), "success carries no error");

        let partial = CredentialDeleteResult {
            removed: false,
            cleared_bookmarks: 1,
            status: CredentialDeleteStatus::ReferencesClearedDeleteFailed,
            error: Some(String::from("io error: rename failed")),
        };
        let json = serde_json::to_value(&partial).expect("serialize result");
        assert_eq!(json["status"], "references_cleared_delete_failed");
        assert_eq!(json["error"], "io error: rename failed");

        let not_cleared = CredentialDeleteResult {
            removed: false,
            cleared_bookmarks: 0,
            status: CredentialDeleteStatus::ReferencesNotCleared,
            error: Some(String::from("io error: write failed")),
        };
        let json = serde_json::to_value(&not_cleared).expect("serialize result");
        assert_eq!(json["status"], "references_not_cleared");
    }

    /// 删除被引用凭证：先重写书签解除全部引用（返回计数），再删凭证；
    /// 内存与落盘两处一致（重开后可验证）。
    #[test]
    fn vault_delete_with_cleanup_clears_references_then_removes() {
        let dir = temp_dir("vault-cleanup-order");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");
        let target = state.vault_add(sample(), None).expect("add target");
        let other = state
            .vault_add(Credential {
                id: uuid::Uuid::new_v4(),
                name: String::from("other-server"),
                kind: CredentialKind::Password {
                    secret: zeroize::Zeroizing::new(b"other".to_vec()),
                },
                totp: None,
            }, None)
            .expect("add other");
        let b1 = bookmark_with(Some(target), "web-01");
        let b2 = bookmark_with(Some(target), "web-02");
        let b3 = bookmark_with(Some(other), "db-01");
        let b4 = bookmark_with(None, "local-probe");
        for b in [&b1, &b2, &b3, &b4] {
            state.bookmarks.upsert(b.clone()).expect("upsert bookmark");
        }

        let result = state
            .vault_delete_with_cleanup(target)
            .expect("cleanup succeeds");
        assert_eq!(
            result.status,
            CredentialDeleteStatus::Deleted,
            "success status"
        );
        assert!(result.removed, "existing credential is removed");
        assert_eq!(result.cleared_bookmarks, 2, "two references cleared");
        assert!(result.error.is_none(), "no error on success");

        let listed = state.bookmarks.list();
        let b1_after = listed.iter().find(|b| b.id == b1.id).expect("b1 present");
        let b2_after = listed.iter().find(|b| b.id == b2.id).expect("b2 present");
        assert_eq!(b1_after.credential_id, None, "target reference cleared");
        assert_eq!(b2_after.credential_id, None, "target reference cleared");
        assert_eq!(
            listed.iter().find(|b| b.id == b3.id).expect("b3 present").credential_id,
            Some(other),
            "other credential reference untouched"
        );
        let vault = state.vault_list().expect("vault list");
        assert!(
            !vault.iter().any(|c| c.id == target),
            "target credential removed"
        );
        assert!(vault.iter().any(|c| c.id == other), "other credential kept");

        // 持久化验证：重开 AppState 后书签引用已清、凭证已删。
        drop(state);
        let reopened = AppState::init(&dir).expect("reinit");
        let persisted = reopened.bookmarks.list();
        assert!(
            persisted.iter().all(|b| b.credential_id != Some(target)),
            "cleared references must be persisted before credential removal"
        );
        reopened.vault_unlock(MASTER).expect("unlock");
        let vault = reopened.vault_list().expect("vault list after reload");
        assert!(
            !vault.iter().any(|c| c.id == target),
            "credential removal persisted"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 第二步（删凭证）失败：引用已解除状态必须明确返回；凭证回滚保留，
    /// 移除阻塞后可重试完成删除（恢复入口可执行）。
    #[test]
    fn cleanup_delete_failure_reports_references_cleared_and_recovers() {
        let dir = temp_dir("vault-cleanup-delete-fail");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");
        let target = state.vault_add(sample(), None).expect("add target");
        let b1 = bookmark_with(Some(target), "web-01");
        let b2 = bookmark_with(Some(target), "web-02");
        for b in [&b1, &b2] {
            state.bookmarks.upsert(b.clone()).expect("upsert bookmark");
        }
        let vault_path = dir.join("vault.json");
        std::fs::remove_file(&vault_path).expect("remove vault file");
        std::fs::create_dir(&vault_path).expect("block vault path with directory");

        let result = state
            .vault_delete_with_cleanup(target)
            .expect("partial failure is reported, not a hard error");
        assert_eq!(
            result.status,
            CredentialDeleteStatus::ReferencesClearedDeleteFailed,
            "references cleared, credential deletion failed"
        );
        assert!(!result.removed, "credential not removed");
        assert_eq!(result.cleared_bookmarks, 2, "reference count reported");
        assert!(
            result.error.as_deref().is_some_and(|e| e.contains("io error")),
            "failure reason reported, got {:?}",
            result.error
        );
        // 顺序证据：书签引用已解除（写盘成功），凭证仍在库中（第二步失败回滚）。
        let listed = state.bookmarks.list();
        assert!(
            listed.iter().all(|b| b.credential_id != Some(target)),
            "bookmarks were rewritten before the credential delete"
        );
        let vault = state.vault_list().expect("vault list");
        assert_eq!(vault.len(), 1, "credential delete failure rolls back memory");

        // 恢复入口：移除阻塞目录后重试同一删除 → 引用已为空，凭证删除成功。
        std::fs::remove_dir(&vault_path).expect("remove blocking directory");
        let retry = state
            .vault_delete_with_cleanup(target)
            .expect("retry succeeds");
        assert_eq!(retry.status, CredentialDeleteStatus::Deleted);
        assert!(retry.removed);
        assert_eq!(retry.cleared_bookmarks, 0, "no references left on retry");
        assert!(state.vault_list().expect("vault list").is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 第一步（清引用）失败：凭证不得删除、书签内存不变（原子写回滚），
    /// 恢复后可重试并完成“清引用 → 删凭证”。
    #[test]
    fn cleanup_reference_clear_failure_keeps_credential_and_recovers() {
        let dir = temp_dir("vault-cleanup-clear-fail");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");
        let target = state.vault_add(sample(), None).expect("add target");
        let b1 = bookmark_with(Some(target), "web-01");
        let b2 = bookmark_with(Some(target), "web-02");
        for b in [&b1, &b2] {
            state.bookmarks.upsert(b.clone()).expect("upsert bookmark");
        }
        let bookmarks_path = dir.join("bookmarks.json");
        std::fs::remove_file(&bookmarks_path).expect("remove bookmarks file");
        std::fs::create_dir(&bookmarks_path).expect("block bookmarks path with directory");

        let result = state
            .vault_delete_with_cleanup(target)
            .expect("failure is reported as cleanup status");
        assert_eq!(
            result.status,
            CredentialDeleteStatus::ReferencesNotCleared,
            "reference clearing failed; credential must not be deleted"
        );
        assert!(!result.removed);
        assert_eq!(result.cleared_bookmarks, 0, "nothing counted as cleared");
        assert!(result.error.as_deref().is_some_and(|e| e.contains("io error")));
        let listed = state.bookmarks.list();
        assert!(
            listed.iter().all(|b| b.credential_id == Some(target)),
            "bookmark references roll back on write failure"
        );
        let vault = state.vault_list().expect("vault list");
        assert_eq!(vault.len(), 1, "credential kept when references not cleared");

        // 恢复入口：移除阻塞目录后重试 → 引用清零并删除凭证。
        std::fs::remove_dir(&bookmarks_path).expect("remove blocking directory");
        let retry = state
            .vault_delete_with_cleanup(target)
            .expect("retry succeeds");
        assert_eq!(retry.status, CredentialDeleteStatus::Deleted);
        assert!(retry.removed);
        assert_eq!(retry.cleared_bookmarks, 2);
        assert!(state.vault_list().expect("vault list").is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 并发删除同一凭证：凭证锁串行化两阶段流程——一方解除全部引用并删除，
    /// 另一方看到引用已空、凭证已不存在（removed=false），总计数不重复。
    #[test]
    fn concurrent_cleanup_deletes_are_serialized_without_double_counting() {
        use std::sync::{Arc, Barrier};

        let dir = temp_dir("vault-cleanup-concurrent");
        let state = Arc::new(AppState::init(&dir).expect("init"));
        state.vault_create(MASTER).expect("create vault");
        let target = state.vault_add(sample(), None).expect("add target");
        let b1 = bookmark_with(Some(target), "web-01");
        let b2 = bookmark_with(Some(target), "web-02");
        state.bookmarks.upsert(b1).expect("upsert b1");
        state.bookmarks.upsert(b2).expect("upsert b2");

        let barrier = Arc::new(Barrier::new(2));
        let spawn = |state: Arc<AppState>, barrier: Arc<Barrier>| {
            std::thread::spawn(move || {
                barrier.wait();
                state
                    .vault_delete_with_cleanup(target)
                    .expect("cleanup result")
            })
        };
        let first = spawn(Arc::clone(&state), Arc::clone(&barrier));
        let second = spawn(Arc::clone(&state), Arc::clone(&barrier));
        let r1 = first.join().expect("first thread");
        let r2 = second.join().expect("second thread");

        let removed_count = usize::from(r1.removed) + usize::from(r2.removed);
        assert_eq!(removed_count, 1, "credential removed exactly once");
        assert_eq!(
            r1.cleared_bookmarks + r2.cleared_bookmarks,
            2,
            "reference cleanup counted exactly once"
        );
        assert_eq!(
            state
                .bookmarks
                .list()
                .iter()
                .filter(|b| b.credential_id == Some(target))
                .count(),
            0,
            "no dangling references after concurrent deletes"
        );
        assert!(state.vault_list().expect("vault list").is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// R1 C1：书签 upsert 必须校验 credential_id 存在；删除后旧 id 立即拒绝，
    /// 不得写回悬空引用。
    #[test]
    fn upsert_bookmark_rejects_unknown_and_deleted_credential() {
        let dir = temp_dir("upsert-credential-validate");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");
        let target = state.vault_add(sample(), None).expect("add credential");

        let valid = bookmark_with(Some(target), "web-01");
        state
            .upsert_bookmark_validated(valid.clone())
            .expect("existing credential accepted");

        let unknown = bookmark_with(Some(uuid::Uuid::new_v4()), "ghost");
        let err = state
            .upsert_bookmark_validated(unknown)
            .expect_err("unknown credential must be rejected");
        assert!(
            err.to_string().contains("credential not found"),
            "rejection must explain missing credential, got {err}"
        );
        assert_eq!(state.bookmarks.list().len(), 1, "rejected upsert not written");

        let cleanup = state
            .vault_delete_with_cleanup(target)
            .expect("cleanup succeeds");
        assert_eq!(cleanup.cleared_bookmarks, 1);

        let stale = bookmark_with(Some(target), "stale-host");
        let err = state
            .upsert_bookmark_validated(stale)
            .expect_err("deleted credential must be rejected");
        assert!(
            err.to_string().contains("credential not found"),
            "got {err}"
        );
        assert_eq!(
            state.bookmarks.list().len(),
            1,
            "stale reference not written after delete"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// R1 C1：凭证生命周期域锁（写）持有期间，书签 upsert（读）必须等待，
    /// 不能在“清引用→删凭证”窗口内写回旧 id。
    #[test]
    fn bookmark_upsert_waits_for_credential_lifecycle_gate() {
        use std::sync::mpsc;
        use std::time::Duration;

        let dir = temp_dir("upsert-gate-block");
        let state = Arc::new(AppState::init(&dir).expect("init"));
        state.vault_create(MASTER).expect("create vault");
        let target = state.vault_add(sample(), None).expect("add credential");

        let gate = state
            .credential_reference_gate
            .write()
            .expect("credential gate poisoned");
        let (tx, rx) = mpsc::channel::<bool>();
        let state_for_thread = Arc::clone(&state);
        let bookmark = bookmark_with(Some(target), "web-01");
        let worker = std::thread::spawn(move || {
            let result = state_for_thread.upsert_bookmark_validated(bookmark);
            let _ = tx.send(result.is_ok());
        });

        // 写锁未释放：upsert 不得完成（无域锁时此处会立即成功）。
        std::thread::sleep(Duration::from_millis(50));
        assert!(
            rx.try_recv().is_err(),
            "bookmark upsert must wait while credential lifecycle gate is held"
        );
        drop(gate);
        assert!(
            rx.recv_timeout(Duration::from_secs(5))
                .expect("upsert finishes after gate release"),
            "upsert succeeds once gate is released"
        );
        worker.join().expect("worker thread");
        assert_eq!(state.bookmarks.list().len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// R1 C1：并发 upsert×删除故障注入——删除成功响应后不得存在指向该凭证
    /// 的书签引用（写入线程在删除全程持续重写同一书签）。
    #[test]
    fn concurrent_upsert_and_cleanup_leave_no_dangling_reference() {
        use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
        use std::time::Duration;

        let dir = temp_dir("upsert-cleanup-race");
        let state = Arc::new(AppState::init(&dir).expect("init"));
        state.vault_create(MASTER).expect("create vault");
        let target = state.vault_add(sample(), None).expect("add credential");
        let bookmark = bookmark_with(Some(target), "web-01");
        state
            .upsert_bookmark_validated(bookmark.clone())
            .expect("seed bookmark");

        let writes = Arc::new(AtomicUsize::new(0));
        let writer = {
            let state = Arc::clone(&state);
            let writes = Arc::clone(&writes);
            let bookmark = bookmark.clone();
            std::thread::spawn(move || {
                // 固定次数：删除等待期间持续读写；删除完成后同一 upsert 必须
                // 被存在性校验拒绝（结果本身不参与断言）。
                for _ in 0..300 {
                    let _ = state.upsert_bookmark_validated(bookmark.clone());
                    writes.fetch_add(1, AtomicOrdering::Relaxed);
                    std::thread::sleep(Duration::from_millis(1));
                }
            })
        };
        // 至少观察到一次并发写入后再发起删除。
        while writes.load(AtomicOrdering::Relaxed) == 0 {
            std::thread::sleep(Duration::from_millis(5));
        }

        let result = state
            .vault_delete_with_cleanup(target)
            .expect("cleanup succeeds");
        assert_eq!(result.status, CredentialDeleteStatus::Deleted);
        assert!(result.removed);
        assert_eq!(result.cleared_bookmarks, 1);

        writer.join().expect("writer thread");

        assert!(
            state
                .bookmarks
                .list()
                .iter()
                .all(|b| b.credential_id != Some(target)),
            "successful delete must leave no dangling reference"
        );
        assert!(state.vault_list().expect("vault list").is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// R1 minor 加分：无清理的删除命令拒绝被引用凭证，防止旁路产生悬空。
    #[test]
    fn plain_delete_rejects_referenced_credential() {
        let dir = temp_dir("plain-delete-ref-guard");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");
        let target = state.vault_add(sample(), None).expect("add credential");
        state
            .upsert_bookmark_validated(bookmark_with(Some(target), "web-01"))
            .expect("bind bookmark");

        let err = state
            .vault_delete(target)
            .expect_err("referenced credential must not be plain-deleted");
        assert!(
            err.to_string().contains("referenced by 1 bookmark"),
            "got {err}"
        );
        assert_eq!(
            state.bookmarks.list()[0].credential_id,
            Some(target),
            "reference untouched"
        );
        assert_eq!(state.vault_list().expect("vault list").len(), 1);

        let cleanup = state
            .vault_delete_with_cleanup(target)
            .expect("cleanup route succeeds");
        assert!(cleanup.removed);
        assert_eq!(cleanup.cleared_bookmarks, 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 幂等语义：凭证不存在时 removed=false；遗留的悬空引用仍会被清除。
    #[test]
    fn cleanup_absent_credential_is_idempotent_and_heals_dangling_refs() {
        let dir = temp_dir("vault-cleanup-absent");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");
        let absent = uuid::Uuid::new_v4();
        let dangling = bookmark_with(Some(absent), "stale-host");
        let clean = bookmark_with(None, "local-probe");
        state.bookmarks.upsert(dangling.clone()).expect("upsert dangling");
        state.bookmarks.upsert(clean.clone()).expect("upsert clean");

        let result = state
            .vault_delete_with_cleanup(absent)
            .expect("absent id is not an error");
        assert_eq!(result.status, CredentialDeleteStatus::Deleted);
        assert!(!result.removed, "no credential existed to remove");
        assert_eq!(result.cleared_bookmarks, 1, "dangling reference healed");
        assert_eq!(
            state
                .bookmarks
                .list()
                .iter()
                .find(|b| b.id == dangling.id)
                .expect("dangling present")
                .credential_id,
            None,
            "dangling reference cleared"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 故障注入演练（E5）：bookmarks.json 写盘失败 → 书签内存不变（无幽灵），
    #[test]
    fn bookmark_write_failure_leaves_no_ghost_and_credential_rollback_works() {
        let dir = temp_dir("bookmark-write-fail");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");
        let credential_id = state.vault_add(sample(), None).expect("add credential");
        let bookmark = tk_core::model::Bookmark {
            id: uuid::Uuid::new_v4(),
            name: String::from("dev-server"),
            group_id: None,
            host: String::from("10.0.0.8"),
            port: 22,
            username: String::from("root"),
            credential_id: Some(credential_id),
            color: None,
            favorite: false,
            last_connected_at: None,
            tunnels: Vec::new(),
        };
        let bookmarks_path = dir.join("bookmarks.json");
        std::fs::create_dir(&bookmarks_path).expect("block bookmarks path with directory");

        let err = state.bookmarks.upsert(bookmark.clone()).expect_err("write must fail");
        assert!(
            err.to_string().contains("io error"),
            "expected io error, got {err}"
        );
        assert!(
            state.bookmarks.list().is_empty(),
            "书签写盘失败后内存不得留下幽灵书签"
        );

        // UI 回滚动作：删除刚创建凭证；不得出现“书签引用已删凭证”的残留。
        state
            .vault_delete(credential_id)
            .expect("rollback delete credential");
        assert!(state.vault_list().expect("vault list").is_empty());
        assert!(state.bookmarks.list().is_empty());

        // 恢复入口：移除阻塞目录后，新的（未绑定凭证的）书签可正常落盘。
        std::fs::remove_dir(&bookmarks_path).expect("remove blocking directory");
        let recovered = tk_core::model::Bookmark {
            credential_id: None,
            id: uuid::Uuid::new_v4(),
            ..bookmark
        };
        state.bookmarks.upsert(recovered).expect("retry bookmark write");
        assert_eq!(state.bookmarks.list().len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // —— H2：host-owned secret（summary scope/owner、转换、主机删除清理） ——

    /// 夹具：创建一台主机书签与绑定它的 host-owned 凭证，返回 (bookmark_id,
    /// credential_id)。书签先落地、再建凭证、再回写引用，模拟 H2b 新建流程。
    fn host_fixture(state: &AppState, name: &str) -> (uuid::Uuid, uuid::Uuid) {
        let bookmark = bookmark_with(None, name);
        state.bookmarks.upsert(bookmark.clone()).expect("seed host bookmark");
        let target = CredentialTarget::from_bookmark(&bookmark).expect("bookmark target");
        let credential = state
            .vault_add(sample(), Some((bookmark.id, target)))
            .expect("add host-owned credential");
        let linked = tk_core::model::Bookmark {
            credential_id: Some(credential),
            ..bookmark.clone()
        };
        state
            .upsert_bookmark_validated(linked)
            .expect("link host-owned credential");
        (bookmark.id, credential)
    }

    /// 旧库（无 host_bindings 字段）解锁后 summary 全部为 shared；新库
    /// host-owned 条目带 scope=host 与 owner。秘密不进入 summary。
    #[test]
    fn vault_summary_reports_scope_and_owner() {
        let dir = temp_dir("vault-summary-scope");
        // 旧文档：只有 credentials 字段（无 host_bindings）。
        let legacy_id = uuid::Uuid::new_v4();
        let legacy = serde_json::json!({
            "credentials": [{
                "id": legacy_id,
                "name": "legacy-shared",
                "kind": { "Password": { "secret": [108, 101, 103, 97, 99, 121] } }
            }]
        });
        let plaintext = serde_json::to_vec(&legacy).expect("serialize legacy doc");
        let encryptor =
            age::Encryptor::with_user_passphrase(SecretString::from(MASTER.to_owned()));
        let mut out = Vec::new();
        let mut writer = encryptor.wrap_output(&mut out).expect("wrap output");
        std::io::Write::write_all(&mut writer, &plaintext).expect("write plaintext");
        writer.finish().expect("finish encrypt");
        std::fs::write(dir.join("vault.json"), &out).expect("write legacy vault");

        let state = AppState::init(&dir).expect("init");
        state.vault_unlock(MASTER).expect("unlock legacy vault");
        let list = state.vault_list().expect("list legacy");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].scope, "shared", "旧库默认共享");
        assert_eq!(list[0].owner_bookmark_id, None);

        let shared = state.vault_add(sample(), None).expect("add shared");
        // 真实 owner 书签：解锁时的孤儿绑定清理会移除无主 host-owned 凭证，
        // 本用例验证的是“有主绑定在解锁后仍为 host”。
        let (owner, owned) = host_fixture(&state, "owned-host");
        let list = state.vault_list().expect("list mixed");
        let shared_summary = list.iter().find(|c| c.id == shared).expect("shared present");
        assert_eq!(shared_summary.scope, "shared");
        assert_eq!(shared_summary.owner_bookmark_id, None);
        let owned_summary = list.iter().find(|c| c.id == owned).expect("owned present");
        assert_eq!(owned_summary.scope, "host");
        assert_eq!(owned_summary.owner_bookmark_id, Some(owner));

        let json = serde_json::to_string(&list).expect("serialize summaries");
        assert!(
            !json.contains("S3cret!"),
            "summary must not carry secret bytes"
        );

        drop(state);
        let reopened = AppState::init(&dir).expect("reinit");
        reopened.vault_unlock(MASTER).expect("unlock");
        let list = reopened.vault_list().expect("list after reload");
        assert_eq!(
            list.iter().find(|c| c.id == owned).expect("owned persisted").scope,
            "host"
        );
        assert_eq!(
            list.iter()
                .find(|c| c.id == owned)
                .expect("owned persisted")
                .owner_bookmark_id,
            Some(owner)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// host-owned 凭证只能被 owner 主机引用；同一 owner 不能被第二条凭证占用。
    #[test]
    fn host_owned_upsert_requires_matching_owner() {
        let dir = temp_dir("host-owned-upsert");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");
        let (owner_id, credential_id) = host_fixture(&state, "owned-host");

        // 复制到另一台主机：拒绝（防止 host-owned 秘密被多主机共享）。
        let copy = bookmark_with(Some(credential_id), "copy-host");
        let err = state
            .upsert_bookmark_validated(copy)
            .expect_err("other host must not reference host-owned credential");
        assert!(
            err.to_string().starts_with("credential_owner_mismatch:"),
            "got {err}"
        );

        // 编辑 owner 自身仍允许。
        let owner_bookmark = state
            .bookmarks
            .list()
            .into_iter()
            .find(|b| b.id == owner_id)
            .expect("owner bookmark");
        let owner_target =
            CredentialTarget::from_bookmark(&owner_bookmark).expect("owner target");
        state
            .upsert_bookmark_validated(owner_bookmark)
            .expect("owner edit allowed");

        // 同一 owner 不能再绑定第二条凭证。
        let err = state
            .vault_add(sample(), Some((owner_id, owner_target)))
            .expect_err("duplicate owner must be rejected");
        assert!(err.to_string().contains("host owner"), "got {err}");
        assert_eq!(state.vault_list().expect("list").len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// convert：多引用/不属于该主机/未知 bookmark/未知凭证均拒绝；仅剩单台
    /// 引用时成功，只加绑定不改 credential_id，落盘后重开仍为 host。
    #[tokio::test]
    async fn convert_to_host_validates_and_returns_summary() {
        let dir = temp_dir("convert-host");
        let fake = crate::native_confirm::FakeConfirmation::fixed(
            TargetConfirmationOutcome::Accepted,
        );
        let state = AppState::init_with_confirmation(
            &dir,
            Arc::new(ConfirmationService::new(fake.clone())),
        )
        .expect("init");
        state.vault_create(MASTER).expect("create vault");
        let credential = state.vault_add(sample(), None).expect("add shared");
        let b1 = bookmark_with(Some(credential), "web-01");
        let b2 = bookmark_with(Some(credential), "web-02");
        state.bookmarks.upsert(b1.clone()).expect("b1");
        state.bookmarks.upsert(b2.clone()).expect("b2");

        let err = state
            .vault_convert_to_host(credential, b1.id)
            .await
            .expect_err("multi-reference credential must be rejected");
        assert!(err.to_string().contains("referenced by 2"), "got {err}");

        let bystander = bookmark_with(None, "bystander");
        state.bookmarks.upsert(bystander.clone()).expect("bystander");
        let err = state
            .vault_convert_to_host(credential, bystander.id)
            .await
            .expect_err("non-referencing bookmark must be rejected");
        assert!(err.to_string().contains("not bound to bookmark"), "got {err}");

        let err = state
            .vault_convert_to_host(credential, uuid::Uuid::new_v4())
            .await
            .expect_err("unknown bookmark must be rejected");
        assert!(
            err.to_string().contains("bookmark") && err.to_string().contains("not found"),
            "got {err}"
        );

        let err = state
            .vault_convert_to_host(uuid::Uuid::new_v4(), b1.id)
            .await
            .expect_err("unknown credential must be rejected");
        assert!(
            err.to_string().contains("credential") && err.to_string().contains("not found"),
            "got {err}"
        );

        state.bookmarks.delete(b2.id).expect("remove second reference");
        let summary = state
            .vault_convert_to_host(credential, b1.id)
            .await
            .expect("single-reference convert succeeds");
        assert_eq!(summary.id, credential);
        assert_eq!(summary.scope, "host");
        assert_eq!(summary.owner_bookmark_id, Some(b1.id));
        assert_eq!(summary.binding_state, Some("confirmed"));
        assert_eq!(fake.requests().len(), 1);
        assert_eq!(
            state.vault_list().expect("list").len(),
            1,
            "convert must not copy the credential"
        );
        assert_eq!(
            state
                .bookmarks
                .list()
                .into_iter()
                .find(|b| b.id == b1.id)
                .expect("b1 present")
                .credential_id,
            Some(credential),
            "credential_id unchanged by convert"
        );

        // 幂等：同一 owner 已确认重复转换不弹框直接返回现有 summary。
        let repeat = state
            .vault_convert_to_host(credential, b1.id)
            .await
            .expect("double convert is idempotent");
        assert_eq!(repeat.id, credential);
        assert_eq!(repeat.scope, "host");
        assert_eq!(repeat.owner_bookmark_id, Some(b1.id));
        assert_eq!(fake.requests().len(), 1, "idempotent convert must not prompt");
        assert_eq!(
            state.vault_list().expect("list").len(),
            1,
            "idempotent convert must not duplicate or rebind"
        );

        // 不同 owner：即使旁路写入第二台引用（绕过 upsert 校验）也必须拒绝。
        let other_host = bookmark_with(Some(credential), "copy-host");
        state.bookmarks.upsert(other_host.clone()).expect("bypass second reference");
        let err = state
            .vault_convert_to_host(credential, other_host.id)
            .await
            .expect_err("different owner must be rejected");
        assert!(
            err.to_string().starts_with("credential_owner_mismatch:"),
            "got {err}"
        );
        assert_eq!(
            state.vault_list().expect("list")[0].owner_bookmark_id,
            Some(b1.id),
            "rejected conversion keeps original owner"
        );
        state.bookmarks.delete(other_host.id).expect("remove bypass ref");

        drop(state);
        let reopened = AppState::init(&dir).expect("reinit");
        reopened.vault_unlock(MASTER).expect("unlock");
        let list = reopened.vault_list().expect("list after reload");
        let converted = list.iter().find(|c| c.id == credential).expect("persisted");
        assert_eq!(converted.scope, "host");
        assert_eq!(converted.owner_bookmark_id, Some(b1.id));
        assert_eq!(converted.binding_state, Some("confirmed"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// convert 落盘失败：绑定回滚为 shared，移除阻塞后重试成功。
    #[tokio::test]
    async fn convert_save_failure_rolls_back_binding() {
        let dir = temp_dir("convert-save-fail");
        let fake = crate::native_confirm::FakeConfirmation::fixed(
            TargetConfirmationOutcome::Accepted,
        );
        let state = AppState::init_with_confirmation(
            &dir,
            Arc::new(ConfirmationService::new(fake)),
        )
        .expect("init");
        state.vault_create(MASTER).expect("create vault");
        let credential = state.vault_add(sample(), None).expect("add shared");
        let bookmark = bookmark_with(Some(credential), "web-01");
        state.bookmarks.upsert(bookmark.clone()).expect("upsert");
        let vault_path = dir.join("vault.json");
        std::fs::remove_file(&vault_path).expect("remove vault file");
        std::fs::create_dir(&vault_path).expect("block vault path with directory");

        let err = state
            .vault_convert_to_host(credential, bookmark.id)
            .await
            .expect_err("vault save must fail");
        assert!(err.to_string().contains("io error"), "got {err}");
        let list = state.vault_list().expect("list");
        let summary = &list[0];
        assert_eq!(summary.scope, "shared", "binding rolled back on save failure");
        assert_eq!(summary.owner_bookmark_id, None);

        std::fs::remove_dir(&vault_path).expect("remove blocking directory");
        state
            .vault_convert_to_host(credential, bookmark.id)
            .await
            .expect("retry succeeds");
        assert_eq!(state.vault_list().expect("list")[0].scope, "host");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// host-owned 新增落盘失败：凭证与绑定一并回滚，同一 owner 可再次绑定。
    #[test]
    fn host_owned_add_save_failure_rolls_back_credential_and_binding() {
        let dir = temp_dir("host-add-save-fail");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");
        let owner = uuid::Uuid::new_v4();
        let target = CredentialTarget {
            host: String::from("10.0.0.8"),
            port: 22,
            username: String::from("root"),
        };
        let vault_path = dir.join("vault.json");
        std::fs::remove_file(&vault_path).expect("remove vault file");
        std::fs::create_dir(&vault_path).expect("block vault path with directory");

        let err = state
            .vault_add(sample(), Some((owner, target.clone())))
            .expect_err("vault save must fail");
        assert!(err.to_string().contains("io error"), "got {err}");
        assert!(state.vault_list().expect("list").is_empty(), "index rolled back");

        std::fs::remove_dir(&vault_path).expect("remove blocking directory");
        let id = state
            .vault_add(sample(), Some((owner, target.clone())))
            .expect("same owner is free after rollback");
        let list = state.vault_list().expect("list after retry");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, id);
        assert_eq!(list[0].scope, "host");
        assert_eq!(list[0].owner_bookmark_id, Some(owner));
        assert_eq!(list[0].binding_state, Some("confirmed"));
        assert_eq!(list[0].bound_target, Some(target));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 删除主机后清理 owned 凭证：主机仍引用时拒绝；删除主机后凭证+绑定
    /// 一并删除并落盘，重复调用为 false。
    #[test]
    fn delete_owned_for_bookmark_removes_secret_and_binding() {
        let dir = temp_dir("delete-owned-host");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");
        let (owner_id, credential_id) = host_fixture(&state, "owned-host");

        let err = state
            .vault_delete_owned_for_bookmark(owner_id)
            .expect_err("host must be deleted before its credential");
        assert!(err.to_string().contains("still referenced"), "got {err}");
        assert_eq!(state.vault_list().expect("list").len(), 1);

        state.bookmarks.delete(owner_id).expect("delete host");
        assert!(
            state
                .vault_delete_owned_for_bookmark(owner_id)
                .expect("cleanup owned credential"),
            "owned credential removed"
        );
        assert!(state.vault_list().expect("list").is_empty());
        assert!(
            !state
                .vault_delete_owned_for_bookmark(owner_id)
                .expect("repeat cleanup is a no-op"),
            "no binding left"
        );
        assert!(
            !state
                .vault_delete_owned_for_bookmark(uuid::Uuid::new_v4())
                .expect("unknown host is a no-op"),
            "unknown host has no owned credential"
        );

        drop(state);
        let reopened = AppState::init(&dir).expect("reinit");
        reopened.vault_unlock(MASTER).expect("unlock");
        assert!(
            !reopened
                .vault_list()
                .expect("list after reload")
                .iter()
                .any(|c| c.id == credential_id),
            "owned credential removal persisted"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 删除 owned 凭证落盘失败：凭证与绑定恢复（status 与 summary 可重试），
    /// 移除阻塞后重试成功。
    #[test]
    fn delete_owned_save_failure_restores_credential_and_binding() {
        let dir = temp_dir("delete-owned-save-fail");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");
        let (owner_id, credential_id) = host_fixture(&state, "owned-host");
        state.bookmarks.delete(owner_id).expect("delete host");
        let vault_path = dir.join("vault.json");
        std::fs::remove_file(&vault_path).expect("remove vault file");
        std::fs::create_dir(&vault_path).expect("block vault path with directory");

        let err = state
            .vault_delete_owned_for_bookmark(owner_id)
            .expect_err("vault save must fail");
        assert!(err.to_string().contains("io error"), "got {err}");
        let list = state.vault_list().expect("list after failed delete");
        assert_eq!(list.len(), 1, "credential restored");
        assert_eq!(list[0].id, credential_id);
        assert_eq!(list[0].scope, "host", "binding restored");
        assert_eq!(list[0].owner_bookmark_id, Some(owner_id));

        std::fs::remove_dir(&vault_path).expect("remove blocking directory");
        assert!(
            state
                .vault_delete_owned_for_bookmark(owner_id)
                .expect("retry succeeds"),
            "retry removes owned credential"
        );
        assert!(state.vault_list().expect("list").is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 控制器补充（R2）：无引用的 host-owned 凭证走普通删除时落盘失败，
    /// 凭证与绑定必须一并回滚（不得退化为 shared）；移除阻塞后重试成功。
    #[test]
    fn host_owned_plain_delete_save_failure_restores_binding() {
        let dir = temp_dir("host-plain-delete-save-fail");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");
        let (owner_id, credential_id) = host_fixture(&state, "owned-host");
        state.bookmarks.delete(owner_id).expect("delete host");
        let vault_path = dir.join("vault.json");
        std::fs::remove_file(&vault_path).expect("remove vault file");
        std::fs::create_dir(&vault_path).expect("block vault path with directory");

        let err = state
            .vault_delete(credential_id)
            .expect_err("vault save must fail");
        assert!(err.to_string().contains("io error"), "got {err}");
        let list = state.vault_list().expect("list after failed delete");
        assert_eq!(list.len(), 1, "credential restored");
        assert_eq!(list[0].id, credential_id);
        assert_eq!(list[0].scope, "host", "binding restored after save failure");
        assert_eq!(list[0].owner_bookmark_id, Some(owner_id));

        std::fs::remove_dir(&vault_path).expect("remove blocking directory");
        assert!(
            state.vault_delete(credential_id).expect("retry succeeds"),
            "retry removes restored credential"
        );
        assert!(state.vault_list().expect("list after retry").is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Minor 3：delete_owned 的引用检查必须覆盖全部书签（不只 owner 自身），
    /// 旁路写入的第二台引用同样阻止删除；引用清除后成功。
    #[test]
    fn delete_owned_rejects_other_host_reference() {
        let dir = temp_dir("delete-owned-other-ref");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");
        let (owner_id, credential_id) = host_fixture(&state, "owned-host");
        // 绕过 upsert 校验直接造第二台引用（模拟历史遗留/并发窗口）。
        let stray = bookmark_with(Some(credential_id), "stray-host");
        state.bookmarks.upsert(stray.clone()).expect("bypass stray reference");
        state.bookmarks.delete(owner_id).expect("delete owner host");

        let err = state
            .vault_delete_owned_for_bookmark(owner_id)
            .expect_err("stray reference must block owned cleanup");
        assert!(
            err.to_string().contains("still referenced by 1 host"),
            "got {err}"
        );
        let list = state.vault_list().expect("list");
        assert_eq!(list.len(), 1, "credential kept while referenced");
        assert_eq!(list[0].scope, "host");
        assert_eq!(list[0].owner_bookmark_id, Some(owner_id));

        state.bookmarks.delete(stray.id).expect("remove stray reference");
        assert!(
            state
                .vault_delete_owned_for_bookmark(owner_id)
                .expect("cleanup succeeds after references cleared"),
            "owned credential removed once unreferenced"
        );
        assert!(state.vault_list().expect("list").is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Minor 7：vault_update 对 host-owned 凭证只改名称/材料，不改变 scope/
    /// owner；留空材料保留秘密；summary 仍不含任何秘密字段。
    #[test]
    fn vault_update_host_owned_keeps_scope_owner_and_secret() {
        let dir = temp_dir("vault-update-host-owned");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");
        let (owner_id, credential_id) = host_fixture(&state, "owned-host");

        // 留空材料改名：秘密保留，归属不变。
        state
            .vault_update(
                credential_id,
                String::from("renamed"),
                None,
                false,
                TotpUpdate::Keep,
            )
            .expect("rename host-owned credential");
        let list = state.vault_list().expect("list after rename");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "renamed");
        assert_eq!(list[0].scope, "host");
        assert_eq!(list[0].owner_bookmark_id, Some(owner_id));
        {
            let slot = state.vault.lock().expect("vault slot");
            let VaultSlot::Unlocked { store, .. } = &*slot else {
                panic!("vault must be unlocked");
            };
            match store.secret(credential_id).expect("secret retained") {
                CredentialKind::Password { secret } => {
                    assert_eq!(secret.as_slice(), b"S3cret!", "blank material keeps secret")
                }
                other => panic!("unexpected kind: {other:?}"),
            }
        }

        // 新材料更新：scope/owner 不变，落盘后重开仍为 host。
        state
            .vault_update(
                credential_id,
                String::from("rotated"),
                Some(CredentialKind::Password {
                    secret: zeroize::Zeroizing::new(b"rotated-secret".to_vec()),
                }),
                false,
                TotpUpdate::Keep,
            )
            .expect("rotate host-owned secret");
        let list = state.vault_list().expect("list after rotate");
        assert_eq!(list[0].name, "rotated");
        assert_eq!(list[0].scope, "host");
        assert_eq!(list[0].owner_bookmark_id, Some(owner_id));
        let json = serde_json::to_string(&list).expect("serialize summaries");
        assert!(
            !json.contains("rotated-secret") && !json.contains("S3cret!"),
            "summary must not leak secrets"
        );

        drop(state);
        let reopened = AppState::init(&dir).expect("reinit");
        reopened.vault_unlock(MASTER).expect("unlock");
        let list = reopened.vault_list().expect("list after reload");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "rotated");
        assert_eq!(list[0].scope, "host");
        assert_eq!(list[0].owner_bookmark_id, Some(owner_id));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// G1：解锁**不再**自动删除任何凭证。孤儿 host-owned 绑定（owner 书签已删、
    /// owner 已改绑）在解锁后仍在，且磁盘字节不变；显式清理入口语义不变。
    #[test]
    fn unlock_keeps_orphan_host_owned_until_explicit_cleanup() {
        let dir = temp_dir("unlock-orphan-kept");
        let (deleted_credential, repointed_credential, shared_credential, kept_credential, kept_owner) = {
            let state = AppState::init(&dir).expect("init");
            state.vault_create(MASTER).expect("create vault");

            // 1) owner 书签被直接删除（删除主机流程中断，未走 delete_owned）。
            let (deleted_owner, deleted_credential) = host_fixture(&state, "deleted-owner");
            state.bookmarks.delete(deleted_owner).expect("delete owner bookmark");

            // 2) owner 书签存在但 credential_id 已被改空（改绑中断）。
            let (repointed_owner, repointed_credential) = host_fixture(&state, "repointed-owner");
            let mut repointed = state
                .bookmarks
                .list()
                .into_iter()
                .find(|b| b.id == repointed_owner)
                .expect("repointed owner present");
            repointed.credential_id = None;
            state.bookmarks.upsert(repointed).expect("unlink owner bookmark");

            // 3) 共享凭证（无绑定）不得被清理。
            let shared_credential = state.vault_add(sample(), None).expect("add shared");
            // 4) 正常 host-owned（owner 仍正确引用）必须保留。
            let (kept_owner, kept_credential) = host_fixture(&state, "kept-owner");

            (
                deleted_credential,
                repointed_credential,
                shared_credential,
                kept_credential,
                kept_owner,
            )
        };
        let disk_before = std::fs::read(dir.join("vault.json")).expect("read vault");

        let reopened = AppState::init(&dir).expect("reinit");
        reopened.vault_unlock(MASTER).expect("unlock");
        let list = reopened.vault_list().expect("list after unlock");
        assert_eq!(
            list.len(),
            4,
            "解锁不得自动删除凭证（含孤儿 host-owned）: {list:?}"
        );
        for id in [deleted_credential, repointed_credential, shared_credential, kept_credential] {
            assert!(list.iter().any(|c| c.id == id), "credential {id} kept after unlock");
        }
        let disk_after = std::fs::read(dir.join("vault.json")).expect("read vault");
        assert_eq!(disk_after, disk_before, "解锁不得改写磁盘");

        // 显式清理入口语义不变：只清孤儿 host-owned，共享/正常绑定保留。
        {
            let mut slot = reopened.vault.lock().expect("vault slot");
            let VaultSlot::Unlocked { store, index } = &mut *slot else {
                panic!("vault must be unlocked");
            };
            assert_eq!(
                AppState::cleanup_orphan_host_bindings(store, index, &reopened.bookmarks)
                    .expect("explicit cleanup succeeds"),
                2,
                "two orphan host-owned entries removed"
            );
        }
        let list = reopened.vault_list().expect("list after cleanup");
        assert_eq!(list.len(), 2, "orphans removed: {list:?}");
        assert!(!list.iter().any(|c| c.id == deleted_credential));
        assert!(!list.iter().any(|c| c.id == repointed_credential));
        assert_eq!(
            list.iter().find(|c| c.id == shared_credential).expect("shared kept").scope,
            "shared"
        );
        assert_eq!(
            list.iter().find(|c| c.id == kept_credential).expect("live binding kept").scope,
            "host"
        );
        assert_eq!(
            list.iter().find(|c| c.id == kept_credential).expect("live binding kept").owner_bookmark_id,
            Some(kept_owner)
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Minor 5 回滚：清理落盘失败时凭证/索引/绑定全量回滚并报错；移除阻塞后
    /// 重试清理成功（不半删、不锁死）。
    #[test]
    fn unlock_orphan_cleanup_save_failure_rolls_back() {
        let dir = temp_dir("unlock-orphan-save-fail");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");
        let (owner_id, credential_id) = host_fixture(&state, "owned-host");
        state.bookmarks.delete(owner_id).expect("delete host bookmark");

        // 解锁（open）已完成，落盘改为阻塞目录：清理保存必然失败。
        let vault_path = dir.join("vault.json");
        std::fs::remove_file(&vault_path).expect("remove vault file");
        std::fs::create_dir(&vault_path).expect("block vault path with directory");

        {
            let mut slot = state.vault.lock().expect("vault slot");
            let VaultSlot::Unlocked { store, index } = &mut *slot else {
                panic!("vault must be unlocked");
            };
            let err = match AppState::cleanup_orphan_host_bindings(store, index, &state.bookmarks) {
                Err(OrphanCleanupError::Failed(e)) => e,
                other => panic!("expected Failed(io error), got {other:?}"),
            };
            assert!(err.to_string().contains("io error"), "got {err}");
            assert_eq!(index.len(), 1, "index rolled back");
            assert_eq!(store.all().len(), 1, "credential rolled back");
            assert_eq!(
                store.owner_of(credential_id),
                Some(owner_id),
                "binding rolled back"
            );
        }
        let list = state.vault_list().expect("list after failed cleanup");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].scope, "host", "no half-deleted credential");

        std::fs::remove_dir(&vault_path).expect("remove blocking directory");
        {
            let mut slot = state.vault.lock().expect("vault slot");
            let VaultSlot::Unlocked { store, index } = &mut *slot else {
                panic!("vault must be unlocked");
            };
            assert_eq!(
                AppState::cleanup_orphan_host_bindings(store, index, &state.bookmarks)
                    .expect("retry cleanup succeeds"),
                1,
                "one orphan removed on retry"
            );
        }
        assert!(state.vault_list().expect("list after retry").is_empty());

        // 磁盘已清理：重开解锁不再看到孤儿。
        drop(state);
        let reopened = AppState::init(&dir).expect("reinit");
        reopened.vault_unlock(MASTER).expect("unlock");
        assert!(reopened.vault_list().expect("list after reload").is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 数据安全：owner 删除或改绑后，若第二台书签（旁路引用、历史数据）仍
    /// 引用该 host-owned 凭证，解锁清理必须跳过——否则第二台引用指向已
    /// 删除凭证。清除旁路引用后再次解锁才清理。
    #[test]
    fn unlock_keeps_host_owned_with_external_reference() {
        let dir = temp_dir("unlock-bypass-reference");
        let (deleted_owner, deleted_credential, repointed_owner, repointed_credential, bypasses) = {
            let state = AppState::init(&dir).expect("init");
            state.vault_create(MASTER).expect("create vault");

            // 1) owner 书签被删除（主机删除流程中断）+ 第二台旁路引用。
            let (deleted_owner, deleted_credential) = host_fixture(&state, "deleted-owner");
            state.bookmarks.delete(deleted_owner).expect("delete owner bookmark");
            let deleted_bypass = bookmark_with(Some(deleted_credential), "bypass-deleted");
            state
                .bookmarks
                .upsert(deleted_bypass.clone())
                .expect("seed bypass for deleted owner");

            // 2) owner 书签存在但 credential_id 已改空（改绑中断）+ 第二台旁路引用。
            let (repointed_owner, repointed_credential) = host_fixture(&state, "repointed-owner");
            let mut repointed = state
                .bookmarks
                .list()
                .into_iter()
                .find(|b| b.id == repointed_owner)
                .expect("repointed owner present");
            repointed.credential_id = None;
            state.bookmarks.upsert(repointed).expect("unlink owner bookmark");
            let repointed_bypass = bookmark_with(Some(repointed_credential), "bypass-repointed");
            state
                .bookmarks
                .upsert(repointed_bypass.clone())
                .expect("seed bypass for repointed owner");

            (
                deleted_owner,
                deleted_credential,
                repointed_owner,
                repointed_credential,
                [deleted_bypass.id, repointed_bypass.id],
            )
        };

        let reopened = AppState::init(&dir).expect("reinit");
        reopened
            .vault_unlock(MASTER)
            .expect("unlock keeps externally referenced bindings");
        let list = reopened.vault_list().expect("list after unlock");
        assert_eq!(
            list.len(),
            2,
            "host-owned with bypass references must be kept: {list:?}"
        );
        let deleted = list
            .iter()
            .find(|c| c.id == deleted_credential)
            .expect("deleted-owner credential kept");
        assert_eq!(deleted.scope, "host");
        assert_eq!(deleted.owner_bookmark_id, Some(deleted_owner));
        let repointed = list
            .iter()
            .find(|c| c.id == repointed_credential)
            .expect("repointed-owner credential kept");
        assert_eq!(repointed.scope, "host");
        assert_eq!(repointed.owner_bookmark_id, Some(repointed_owner));
        for (bypass_id, credential_id) in [
            (bypasses[0], deleted_credential),
            (bypasses[1], repointed_credential),
        ] {
            assert_eq!(
                reopened
                    .bookmarks
                    .list()
                    .into_iter()
                    .find(|b| b.id == bypass_id)
                    .expect("bypass bookmark present")
                    .credential_id,
                Some(credential_id),
                "bypass reference must not dangle after unlock"
            );
        }

        // 落盘未改写：再次重开仍保留。
        drop(reopened);
        let again = AppState::init(&dir).expect("reinit again");
        again.vault_unlock(MASTER).expect("unlock again");
        assert_eq!(
            again.vault_list().expect("list after second unlock").len(),
            2,
            "skipped cleanup must not persist any deletion"
        );

        // 清除两处旁路引用后：解锁仍不自动删除（G1），显式清理入口才移除。
        for bypass_id in bypasses {
            let mut bypass = again
                .bookmarks
                .list()
                .into_iter()
                .find(|b| b.id == bypass_id)
                .expect("bypass bookmark present");
            bypass.credential_id = None;
            again.bookmarks.upsert(bypass).expect("clear bypass reference");
        }
        drop(again);

        let cleaned = AppState::init(&dir).expect("reinit after references cleared");
        cleaned
            .vault_unlock(MASTER)
            .expect("unlock never deletes credentials");
        assert_eq!(
            cleaned.vault_list().expect("list after unlock").len(),
            2,
            "unlock must not auto-remove orphan host-owned entries"
        );
        {
            let mut slot = cleaned.vault.lock().expect("vault slot");
            let VaultSlot::Unlocked { store, index } = &mut *slot else {
                panic!("vault must be unlocked");
            };
            assert_eq!(
                AppState::cleanup_orphan_host_bindings(store, index, &cleaned.bookmarks)
                    .expect("explicit cleanup succeeds"),
                2,
                "orphans removed once bypass references cleared"
            );
        }
        assert!(
            cleaned.vault_list().expect("list after cleanup").is_empty(),
            "orphans removed after bypass references cleared"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 数据安全：bookmarks.json 缺失时（书签丢失或另一实例陈旧状态）解锁
    /// 不得清理 host-owned（空书签列表不代表主机真的全部删除）。恢复书签
    /// 文件后保留；文件存在但列表为空（真实全部删除）仍按既有语义清理。
    #[test]
    fn unlock_skips_cleanup_when_bookmarks_file_missing() {
        let dir = temp_dir("unlock-missing-bookmarks");
        let (owner_id, credential_id) = {
            let state = AppState::init(&dir).expect("init");
            state.vault_create(MASTER).expect("create vault");
            host_fixture(&state, "owned-host")
        };
        let bookmarks_path = dir.join("bookmarks.json");
        let backup = std::fs::read(&bookmarks_path).expect("read bookmarks file");
        std::fs::remove_file(&bookmarks_path).expect("simulate missing bookmarks file");

        // 文件缺失 → 加载为空列表；解锁必须跳过破坏性清理。
        let reopened = AppState::init(&dir).expect("reinit without bookmarks");
        assert!(
            reopened.bookmarks.list().is_empty(),
            "missing file loads empty bookmarks"
        );
        reopened
            .vault_unlock(MASTER)
            .expect("unlock skips cleanup without bookmarks file");
        let list = reopened.vault_list().expect("list after guarded unlock");
        assert_eq!(
            list.len(),
            1,
            "host-owned must survive missing bookmarks: {list:?}"
        );
        assert_eq!(list[0].id, credential_id);
        assert_eq!(list[0].scope, "host");
        assert_eq!(list[0].owner_bookmark_id, Some(owner_id));

        // 恢复书签文件并重开：正常引用保留（同时证明上一轮未改写磁盘）。
        drop(reopened);
        std::fs::write(&bookmarks_path, &backup).expect("restore bookmarks file");
        let reopened = AppState::init(&dir).expect("reinit with restored bookmarks");
        reopened
            .vault_unlock(MASTER)
            .expect("unlock with restored references");
        let list = reopened.vault_list().expect("list after restore");
        assert_eq!(list.len(), 1, "correct owner reference keeps credential");
        assert_eq!(list[0].owner_bookmark_id, Some(owner_id));

        // 文件存在但书签列表为空（真实全部删除）：解锁仍不自动删除（G1），
        // 显式清理入口按既有语义移除孤儿。
        drop(reopened);
        std::fs::write(&bookmarks_path, br#"{"bookmarks":[],"groups":[]}"#)
            .expect("write empty bookmarks document");
        let cleaned = AppState::init(&dir).expect("reinit with empty bookmarks");
        cleaned
            .vault_unlock(MASTER)
            .expect("unlock never deletes credentials");
        assert_eq!(
            cleaned.vault_list().expect("list after unlock").len(),
            1,
            "unlock must keep host-owned even with empty bookmark list"
        );
        {
            let mut slot = cleaned.vault.lock().expect("vault slot");
            let VaultSlot::Unlocked { store, index } = &mut *slot else {
                panic!("vault must be unlocked");
            };
            assert_eq!(
                AppState::cleanup_orphan_host_bindings(store, index, &cleaned.bookmarks)
                    .expect("explicit cleanup succeeds"),
                1,
                "explicit cleanup removes unreferenced host-owned credential"
            );
        }
        assert!(
            cleaned.vault_list().expect("list after cleanup").is_empty(),
            "empty bookmark list plus existing file cleans orphans on explicit call"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// host-owned 拒绝用户管理面的删除（cleanup）；共享凭证删除语义回归不变。
    #[test]
    fn cleanup_rejects_host_owned_and_keeps_shared_semantics() {
        let dir = temp_dir("cleanup-scope-guard");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");
        let (owner_id, credential_id) = host_fixture(&state, "owned-host");

        let err = state
            .vault_delete_with_cleanup(credential_id)
            .expect_err("host-owned cleanup must be rejected");
        assert!(err.to_string().contains("host-owned"), "got {err}");
        assert_eq!(
            state
                .bookmarks
                .list()
                .into_iter()
                .find(|b| b.id == owner_id)
                .expect("owner bookmark present")
                .credential_id,
            Some(credential_id),
            "rejected cleanup must not clear references"
        );
        assert_eq!(state.vault_list().expect("list").len(), 1);

        // 共享凭证：cleanup 仍先解引用后删除。
        let shared = state.vault_add(sample(), None).expect("add shared");
        let shared_host = bookmark_with(Some(shared), "shared-host");
        state.bookmarks.upsert(shared_host).expect("upsert shared host");
        let result = state
            .vault_delete_with_cleanup(shared)
            .expect("shared cleanup succeeds");
        assert_eq!(result.status, CredentialDeleteStatus::Deleted);
        assert!(result.removed);
        assert_eq!(result.cleared_bookmarks, 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 凭证相关错误与 summary 均不泄露秘密材料。
    #[tokio::test]
    async fn host_credential_errors_never_leak_secret() {
        let dir = temp_dir("host-error-no-secret");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");
        let credential = state.vault_add(sample(), None).expect("add shared");
        let b1 = bookmark_with(Some(credential), "web-01");
        let b2 = bookmark_with(Some(credential), "web-02");
        state.bookmarks.upsert(b1.clone()).expect("b1");
        state.bookmarks.upsert(b2.clone()).expect("b2");

        let err = state
            .vault_convert_to_host(credential, b1.id)
            .await
            .expect_err("multi-reference rejected");
        assert!(
            !err.to_string().contains("S3cret!"),
            "error must not leak secret: {err}"
        );
        let summaries = state.vault_list().expect("list");
        let json = serde_json::to_string(&summaries).expect("serialize");
        assert!(!json.contains("S3cret!"), "summary must not leak secret");
        let values: Vec<serde_json::Value> = serde_json::from_str(&json).expect("parse summaries");
        for entry in values {
            let obj = entry.as_object().expect("summary object");
            assert!(!obj.contains_key("secret"), "summary schema has no secret field");
            assert!(!obj.contains_key("secretB32"), "summary schema has no secretB32 field");
            assert!(!obj.contains_key("secret_b32"), "summary schema has no secret_b32 field");
            assert!(obj["totp_weak_secret"].is_boolean());
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    // —— S4：指纹确认待答复项的请求生命周期 ——

    fn hostkey_info(needs_confirm: bool) -> HostKeyInfo {
        HostKeyInfo {
            host: "10.0.0.8".into(),
            port: 22,
            fingerprint: "SHA256:presented".into(),
            needs_confirm,
            kind: HostKeyPromptKind::Changed,
            stored_fingerprint: Some("SHA256:stored".into()),
        }
    }

    fn pending_map() -> Arc<Mutex<HashMap<String, PendingHostKey>>> {
        Arc::new(Mutex::new(HashMap::new()))
    }

    /// 确认等待被上层取消（独立确认期限到达 / 连接终止）→ pending 条目随
    /// future 丢弃立即清理，不遗留无接收方的 sender。
    #[tokio::test]
    async fn cancelled_prompt_future_clears_pending_entry() {
        let pending = pending_map();
        let reporter = build_hostkey_reporter(
            Arc::new(|_| Ok(())),
            "token-cancel".into(),
            Arc::clone(&pending),
            Arc::new(AtomicBool::new(false)),
        );
        let future = reporter(hostkey_info(true));
        // 零时长 timeout：先 poll 一次（登记 pending 并等待答复），随即取消。
        let _ = tokio::time::timeout(Duration::from_millis(0), future).await;
        assert!(
            pending.lock().expect("pending lock").is_empty(),
            "cancelled prompt must not leave a pending sender behind"
        );
    }

    /// 答复路径：pending 条目被取走 → 决定送达等待方 → 表内清空。
    #[tokio::test]
    async fn answered_prompt_is_taken_and_delivered() {
        let pending = pending_map();
        let (ready_tx, ready_rx) = tokio::sync::oneshot::channel::<()>();
        let ready = Arc::new(Mutex::new(Some(ready_tx)));
        let emit = Arc::new(move |_info: &HostKeyInfo| {
            if let Some(tx) = ready.lock().expect("ready lock").take() {
                let _ = tx.send(());
            }
            Ok(())
        });
        let reporter = build_hostkey_reporter(
            emit,
            "token-answer".into(),
            Arc::clone(&pending),
            Arc::new(AtomicBool::new(false)),
        );
        let handle = tokio::spawn(async move { reporter(hostkey_info(true)).await });
        ready_rx.await.expect("prompt event emitted and pending registered");
        let entry = take_hostkey_pending(&pending, "token-answer").expect("pending entry");
        assert_eq!(pending.lock().expect("pending lock").len(), 0);
        entry.sender.send(false).expect("decision delivered to waiter");
        assert!(!handle.await.expect("reporter task"), "response false is delivered");
    }

    /// 事件发送失败（fail closed）：不挂起等待、按拒绝返回，pending 不残留。
    #[tokio::test]
    async fn emit_failure_rejects_and_clears_pending() {
        let pending = pending_map();
        let reporter = build_hostkey_reporter(
            Arc::new(|_info: &HostKeyInfo| Err("emit failed".into())),
            "token-emit-fail".into(),
            Arc::clone(&pending),
            Arc::new(AtomicBool::new(false)),
        );
        assert!(!reporter(hostkey_info(true)).await, "emit failure must reject");
        assert!(
            pending.lock().expect("pending lock").is_empty(),
            "emit failure must not leave a pending sender"
        );
    }

    /// 已建立后的展示回报（needs_confirm=false）：不登记 pending、立即放行。
    #[tokio::test]
    async fn display_only_report_does_not_register_pending() {
        let pending = pending_map();
        let reporter = build_hostkey_reporter(
            Arc::new(|_| Ok(())),
            "token-display".into(),
            Arc::clone(&pending),
            Arc::new(AtomicBool::new(false)),
        );
        assert!(reporter(hostkey_info(false)).await);
        assert!(pending.lock().expect("pending lock").is_empty());
    }

    // —— S5：known_hosts 读取/清除/重建（损坏文件的显式恢复入口） ——

    /// 命令层动作：list 返回完整记录；forget 仅删目标并保留其余；文件损坏时
    /// list/forget 均报错（不返回空集合）；reset 重建为可用的空记录文件。
    #[test]
    fn known_hosts_commands_list_forget_and_reset_recover_corrupt_file() {
        let dir = temp_dir("known-hosts-s5");
        let state = AppState::init(&dir).expect("init");
        let path = dir.join("known_hosts");
        std::fs::write(
            &path,
            "# keep\nhost1:22 SHA256:AAAA\nhost2:2200 SHA256:BBBB\n",
        )
        .expect("seed known_hosts");

        let entries = state.known_hosts_list().expect("list records");
        assert_eq!(entries.len(), 2);
        assert_eq!((entries[0].host.as_str(), entries[0].port), ("host1", 22));
        assert_eq!(entries[1].fingerprint, "SHA256:BBBB");

        assert!(
            state.known_hosts_forget("host1", 22).expect("forget existing"),
            "existing record removed"
        );
        assert!(
            !state.known_hosts_forget("host1", 22).expect("idempotent forget"),
            "absent record reports false"
        );
        let remaining = state.known_hosts_list().expect("list after forget");
        assert_eq!(remaining.len(), 1, "other records preserved");
        assert_eq!(remaining[0].host, "host2");

        // 损坏文件：读取与清除均失败关闭（不得显示"尚无记录"）。
        std::fs::write(&path, "broken-line-without-separator\n").expect("corrupt file");
        let list_err = state.known_hosts_list().expect_err("corrupt list errors");
        assert!(
            list_err.to_string().contains("malformed known_hosts line"),
            "error carries parse detail: {list_err}"
        );
        let forget_err = state
            .known_hosts_forget("host2", 2200)
            .expect_err("corrupt forget errors");
        assert!(
            forget_err.to_string().contains("malformed known_hosts line"),
            "forget fails closed on corrupt file: {forget_err}"
        );

        // 显式恢复入口：reset 清空记录并保留注释头；随后列表与写入恢复可用。
        state.known_hosts_reset().expect("reset corrupt store");
        assert!(state.known_hosts_list().expect("list after reset").is_empty());
        let text = std::fs::read_to_string(&path).expect("read rebuilt store");
        assert!(text.starts_with("# TKtermial known hosts:"), "comment header kept");
        assert_eq!(text.lines().count(), 1, "no records remain");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // —— G1：口令策略、结构化错误、显式迁移、主口令轮换与原子写清理 ——

    /// 轮换目标口令（≥12 字符）。
    const NEW_MASTER: &str = "cmd-test-rotated-master";
    /// 迁移目标口令（≥12 字符）。
    const MIGRATION_TARGET: &str = "cmd-test-migration-target";

    fn assert_vault_code(err: &VaultError, code: VaultErrorCode) {
        assert_eq!(err.code, code, "unexpected vault error: {}", err.message);
    }

    /// 以指定口令写入本库形态的 JSON 文档（age 口令加密）。
    fn write_age_vault(path: &Path, password: &str, doc: &serde_json::Value) {
        let plaintext = serde_json::to_vec(doc).expect("serialize vault doc");
        let encryptor =
            age::Encryptor::with_user_passphrase(SecretString::from(password.to_owned()));
        let mut ciphertext = Vec::new();
        let mut writer = encryptor.wrap_output(&mut ciphertext).expect("wrap output");
        std::io::Write::write_all(&mut writer, &plaintext).expect("write plaintext");
        writer.finish().expect("finish encrypt");
        std::fs::write(path, &ciphertext).expect("write vault");
    }

    /// 目录中遗留的原子写临时文件（`*.tmp`）。
    fn tmp_entries(dir: &Path) -> Vec<String> {
        std::fs::read_dir(dir)
            .expect("read temp dir")
            .map(|entry| entry.expect("dir entry").file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".tmp"))
            .collect()
    }

    /// 口令策略：chars().count() 在 12–1024（含端点），允许空格/中文，不 trim。
    #[test]
    fn master_passphrase_policy_bounds() {
        assert!(AppState::validate_new_master("").is_err(), "空口令拒绝");
        assert!(AppState::validate_new_master(&"x".repeat(11)).is_err(), "11 字符拒绝");
        assert!(AppState::validate_new_master(&"x".repeat(12)).is_ok(), "12 字符接受");
        assert!(AppState::validate_new_master(&"x".repeat(1024)).is_ok(), "1024 字符接受");
        assert!(AppState::validate_new_master(&"x".repeat(1025)).is_err(), "1025 字符拒绝");
        // 不 trim：纯空格仍计入长度；中文按字符（非字节）计数。
        assert!(AppState::validate_new_master(&" ".repeat(12)).is_ok());
        assert!(AppState::validate_new_master(&"密".repeat(12)).is_ok());
        assert!(AppState::validate_new_master(&"密".repeat(11)).is_err());
        let err = AppState::validate_new_master("short").expect_err("short rejected");
        assert!(err.to_string().contains("weak passphrase"), "got {err}");
    }

    /// 后端边界：vault_create 自身校验策略（不依赖前端）；弱口令不创建库；
    /// 既有库返回 already_exists 且文案不含完整路径。
    #[test]
    fn vault_create_enforces_backend_policy_and_reports_codes() {
        let dir = temp_dir("create-policy");
        let state = AppState::init(&dir).expect("init");
        let vault_path = dir.join("vault.json");

        let err = state.vault_create("").expect_err("empty passphrase rejected");
        assert_vault_code(&err, VaultErrorCode::WeakPassphrase);
        assert!(!vault_path.exists(), "弱口令不得创建库");

        let err = state.vault_create(&"x".repeat(11)).expect_err("11 chars rejected");
        assert_vault_code(&err, VaultErrorCode::WeakPassphrase);
        let err = state.vault_create(&"x".repeat(1025)).expect_err("1025 chars rejected");
        assert_vault_code(&err, VaultErrorCode::WeakPassphrase);
        assert!(!vault_path.exists(), "弱口令仍不得创建库");

        state.vault_create(&"x".repeat(12)).expect("12 chars accepted");
        assert!(state.vault_list().expect("list").is_empty());

        drop(state);
        let state = AppState::init(&dir).expect("reinit");
        let err = state.vault_create(&"x".repeat(12)).expect_err("existing vault rejected");
        assert_vault_code(&err, VaultErrorCode::AlreadyExists);
        assert!(
            !err.message.contains(&*dir.to_string_lossy()),
            "already_exists 文案不得含完整路径: {}",
            err.message
        );
        let _ = std::fs::remove_dir_all(&dir);

        // 1024 字符上限（独立目录）。
        let dir = temp_dir("create-policy-max");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(&"y".repeat(1024)).expect("1024 chars accepted");
        assert!(state.vault_list().expect("list").is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// vault_unlock 结构化错误码：口令错误/损坏/IO/未创建。
    #[test]
    fn vault_unlock_reports_structured_error_codes() {
        let bad_pass_dir = temp_dir("unlock-bad-pass");
        {
            let state = AppState::init(&bad_pass_dir).expect("init");
            state.vault_create(MASTER).expect("create vault");
        }
        let state = AppState::init(&bad_pass_dir).expect("reinit");
        let err = state.vault_unlock("totally-wrong").expect_err("wrong password");
        assert_vault_code(&err, VaultErrorCode::BadPassphrase);
        assert!(
            err.message.contains("bad passphrase"),
            "message keeps existing UX wording: {}",
            err.message
        );
        let _ = std::fs::remove_dir_all(&bad_pass_dir);

        let corrupt_dir = temp_dir("unlock-corrupt");
        std::fs::write(corrupt_dir.join("vault.json"), b"not-an-age-file")
            .expect("seed corrupt vault");
        let state = AppState::init(&corrupt_dir).expect("init");
        let err = state.vault_unlock(MASTER).expect_err("corrupt vault");
        assert_vault_code(&err, VaultErrorCode::Corrupt);
        let _ = std::fs::remove_dir_all(&corrupt_dir);

        // IO：vault.json 位置被目录占用（读取失败，不是口令判定）。
        let io_dir = temp_dir("unlock-io");
        std::fs::create_dir(io_dir.join("vault.json")).expect("block vault path");
        let state = AppState::init(&io_dir).expect("init sees locked path");
        let err = state.vault_unlock(MASTER).expect_err("read failure");
        assert_vault_code(&err, VaultErrorCode::Io);
        let _ = std::fs::remove_dir_all(&io_dir);

        let missing_dir = temp_dir("unlock-missing");
        let state = AppState::init(&missing_dir).expect("init");
        let err = state.vault_unlock(MASTER).expect_err("missing vault");
        assert_vault_code(&err, VaultErrorCode::InvalidState);
        let _ = std::fs::remove_dir_all(&missing_dir);
    }

    /// 旧空口令库：unlock 返回 legacy_migration_required 且不改写磁盘；
    /// migrate_legacy 弱口令拒绝、成功后新口令可开、旧空口令不可开。
    #[test]
    fn legacy_migration_is_explicit_and_preserves_credentials() {
        let dir = temp_dir("legacy-explicit");
        let credential_id = uuid::Uuid::new_v4();
        let owner = uuid::Uuid::new_v4();
        let doc = serde_json::json!({
            "credentials": [{
                "id": credential_id,
                "name": "legacy-owned",
                "kind": { "Password": { "secret": [1, 2, 3] } }
            }],
            "host_bindings": { credential_id.to_string(): owner.to_string() }
        });
        let vault_path = dir.join("vault.json");
        write_age_vault(&vault_path, "", &doc);
        let original = std::fs::read(&vault_path).expect("read legacy vault");

        let state = AppState::init(&dir).expect("init");
        let err = state
            .vault_unlock(MIGRATION_TARGET)
            .expect_err("legacy vault must not migrate on unlock");
        assert_vault_code(&err, VaultErrorCode::LegacyMigrationRequired);
        assert_eq!(
            std::fs::read(&vault_path).expect("read vault"),
            original,
            "unlock must not write to disk"
        );

        let err = state
            .vault_migrate_legacy("short")
            .expect_err("weak target passphrase rejected");
        assert_vault_code(&err, VaultErrorCode::WeakPassphrase);
        assert_eq!(
            std::fs::read(&vault_path).expect("read vault"),
            original,
            "weak passphrase must not rewrite disk"
        );

        state
            .vault_migrate_legacy(MIGRATION_TARGET)
            .expect("migration succeeds");
        assert_ne!(
            std::fs::read(&vault_path).expect("read vault"),
            original,
            "migration rewrites the vault"
        );
        let list = state.vault_list().expect("list after migration");
        assert_eq!(list.len(), 1, "credential preserved");
        assert_eq!(list[0].scope, "host", "binding preserved");
        assert_eq!(list[0].owner_bookmark_id, Some(owner));

        drop(state);
        let reopened = AppState::init(&dir).expect("reinit");
        reopened
            .vault_unlock(MIGRATION_TARGET)
            .expect("new passphrase opens migrated vault");
        let list = reopened.vault_list().expect("list after reload");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].scope, "host");

        let empty = AppState::init(&dir).expect("reinit for empty passphrase");
        let err = empty
            .vault_unlock("")
            .expect_err("legacy empty passphrase no longer opens");
        assert_vault_code(&err, VaultErrorCode::BadPassphrase);
        let _ = std::fs::remove_dir_all(&dir);

        // 非遗留库：迁移拒绝（invalid_state），磁盘不变。
        let modern_dir = temp_dir("migrate-non-legacy");
        {
            let state = AppState::init(&modern_dir).expect("init");
            state.vault_create(MASTER).expect("create vault");
        }
        let modern_path = modern_dir.join("vault.json");
        let modern_bytes = std::fs::read(&modern_path).expect("read modern vault");
        let state = AppState::init(&modern_dir).expect("reinit");
        let err = state
            .vault_migrate_legacy(MIGRATION_TARGET)
            .expect_err("modern vault is not migratable");
        assert_vault_code(&err, VaultErrorCode::InvalidState);
        assert_eq!(
            std::fs::read(&modern_path).expect("read vault"),
            modern_bytes,
            "failed migration leaves disk untouched"
        );
        let _ = std::fs::remove_dir_all(&modern_dir);
    }

    /// change_master：槽位必须解锁；当前口令错/新口令弱/新=旧均拒绝；
    /// 成功后旧口令失效、新口令可开，凭证与绑定保留。
    #[test]
    fn vault_change_master_validates_and_rotates() {
        let dir = temp_dir("change-master");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");
        let (owner_id, credential_id) = host_fixture(&state, "owned-host");
        let shared = state.vault_add(sample(), None).expect("add shared");

        let err = state
            .vault_change_master("wrong-current", NEW_MASTER)
            .expect_err("wrong current passphrase");
        assert_vault_code(&err, VaultErrorCode::BadPassphrase);

        let err = state
            .vault_change_master(MASTER, "short")
            .expect_err("weak new passphrase");
        assert_vault_code(&err, VaultErrorCode::WeakPassphrase);

        let err = state
            .vault_change_master(MASTER, MASTER)
            .expect_err("unchanged passphrase");
        assert_vault_code(&err, VaultErrorCode::WeakPassphrase);

        state
            .vault_change_master(MASTER, NEW_MASTER)
            .expect("rotation succeeds");
        let list = state.vault_list().expect("list after rotation");
        assert_eq!(list.len(), 2, "credentials preserved");
        let owned = list.iter().find(|c| c.id == credential_id).expect("owned kept");
        assert_eq!(owned.scope, "host", "binding preserved");
        assert_eq!(owned.owner_bookmark_id, Some(owner_id));
        assert!(list.iter().any(|c| c.id == shared), "shared credential kept");

        drop(state);
        let reopened = AppState::init(&dir).expect("reinit");
        reopened
            .vault_unlock(NEW_MASTER)
            .expect("rotated master unlocks");
        let list = reopened.vault_list().expect("list after reload");
        assert_eq!(list.len(), 2);
        assert_eq!(
            list.iter()
                .find(|c| c.id == credential_id)
                .expect("owned persisted")
                .scope,
            "host"
        );
        drop(reopened);

        let stale = AppState::init(&dir).expect("reinit stale");
        let err = stale.vault_unlock(MASTER).expect_err("old master must fail");
        assert_vault_code(&err, VaultErrorCode::BadPassphrase);
        let _ = std::fs::remove_dir_all(&dir);

        // 未解锁槽位：invalid_state。
        let locked_dir = temp_dir("change-master-locked");
        {
            let state = AppState::init(&locked_dir).expect("init");
            state.vault_create(MASTER).expect("create vault");
        }
        let state = AppState::init(&locked_dir).expect("reinit");
        let err = state
            .vault_change_master(MASTER, NEW_MASTER)
            .expect_err("locked vault cannot rotate");
        assert_vault_code(&err, VaultErrorCode::InvalidState);
        let _ = std::fs::remove_dir_all(&locked_dir);
    }

    /// 失败限速：前 4 次可重试，第 5 次后锁定 60 秒；锁定时间过后恢复。
    #[test]
    fn vault_change_master_rate_limits_after_five_failures() {
        let dir = temp_dir("change-master-rate");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");

        // 前 4 次与第 5 次失败均返回 bad_passphrase（第 5 次同时进入锁定）。
        for _ in 1..=5 {
            let err = state
                .vault_change_master("wrong-current", NEW_MASTER)
                .expect_err("wrong current passphrase");
            assert_vault_code(&err, VaultErrorCode::BadPassphrase);
        }
        // 第 5 次失败后进入锁定：正确口令也被拒绝，专用 throttled 码（T3-M2），
        // 提示稍后再试。
        let err = state
            .vault_change_master(MASTER, NEW_MASTER)
            .expect_err("locked out after five failures");
        assert_vault_code(&err, VaultErrorCode::Throttled);
        assert!(
            err.message.contains("try again"),
            "rate limit message must hint retry later: {}",
            err.message
        );

        // 模拟 60 秒锁定窗口已过：允许重试并成功。
        {
            let mut throttle = state.master_rotation.lock().expect("rotation lock");
            throttle.locked_until = Some(Instant::now() - Duration::from_secs(1));
        }
        state
            .vault_change_master(MASTER, NEW_MASTER)
            .expect("rotation succeeds after lock expires");
        drop(state);

        let reopened = AppState::init(&dir).expect("reinit");
        reopened
            .vault_unlock(NEW_MASTER)
            .expect("rotated master unlocks");
        // 解锁重置失败计数：一次失败后仍可立即成功。
        let err = reopened
            .vault_change_master("wrong-current", MASTER)
            .expect_err("single failure below threshold");
        assert_vault_code(&err, VaultErrorCode::BadPassphrase);
        reopened
            .vault_change_master(NEW_MASTER, MASTER)
            .expect("retry after one failure");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 当前口令必须对磁盘 vault.json 做真实 age 解密验证（不是比较内存字符串）。
    #[test]
    fn vault_change_master_verifies_disk_passphrase() {
        let dir = temp_dir("change-master-disk");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");
        let id = state.vault_add(sample(), None).expect("add credential");

        // 内存 master 仍为 MASTER，磁盘被外部改写为另一口令的密文。
        let doc = serde_json::json!({
            "schema_version": 1,
            "credentials": [{
                "id": id,
                "name": "dev-server",
                "kind": { "Password": { "secret": [83, 51, 99, 114, 101, 116, 33] } }
            }]
        });
        write_age_vault(&dir.join("vault.json"), "external-master-pass", &doc);

        let err = state
            .vault_change_master(MASTER, NEW_MASTER)
            .expect_err("disk passphrase verification must fail");
        assert_vault_code(&err, VaultErrorCode::BadPassphrase);
        assert_eq!(
            state.vault_list().expect("list").len(),
            1,
            "failed verification leaves memory untouched"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 保存失败（Windows 只读目标阻止 rename）：内存旧 master 必须恢复，
    /// 后续保存仍产出旧口令可解的密文。
    #[cfg(windows)]
    #[test]
    #[allow(clippy::permissions_set_readonly_false)]
    fn vault_change_master_restores_master_after_save_failure() {
        let dir = temp_dir("change-master-save-fail");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");
        state.vault_add(sample(), None).expect("add credential");
        let vault_path = dir.join("vault.json");

        let mut permissions = std::fs::metadata(&vault_path).expect("metadata").permissions();
        permissions.set_readonly(true);
        std::fs::set_permissions(&vault_path, permissions).expect("make vault read-only");

        let err = state
            .vault_change_master(MASTER, NEW_MASTER)
            .expect_err("atomic rename over read-only target must fail");
        assert_vault_code(&err, VaultErrorCode::Io);
        assert!(tmp_entries(&dir).is_empty(), "failed rotation leaves no .tmp");

        let mut permissions = std::fs::metadata(&vault_path).expect("metadata").permissions();
        permissions.set_readonly(false);
        std::fs::set_permissions(&vault_path, permissions).expect("clear read-only");

        // 内存 master 已恢复为 MASTER：本次保存必须仍使用旧口令。
        state.vault_add(sample(), None).expect("save with restored master");
        drop(state);

        let reopened = AppState::init(&dir).expect("reinit");
        reopened
            .vault_unlock(MASTER)
            .expect("old master decrypts disk after failed rotation");
        let stale = AppState::init(&dir).expect("reinit stale");
        let err = stale
            .vault_unlock(NEW_MASTER)
            .expect_err("new master was never applied");
        assert_vault_code(&err, VaultErrorCode::BadPassphrase);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// vault_update 保存失败：完整文档快照恢复（含原 PEM 与密钥口令），
    /// 索引同步回滚；恢复后可重试更新并落盘。
    #[test]
    fn vault_update_save_failure_restores_full_document_snapshot() {
        let dir = temp_dir("vault-update-rollback");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");
        let id = state
            .vault_add(
                Credential {
                    id: uuid::Uuid::new_v4(),
                    name: String::from("prod-key"),
                    kind: CredentialKind::Key {
                        pem: zeroize::Zeroizing::new(b"PEM-EXISTING".to_vec()),
                        passphrase: Some(zeroize::Zeroizing::new(b"old-pass".to_vec())),
                    },
                    totp: None,
                },
                None,
            )
            .expect("add key credential");
        let vault_path = dir.join("vault.json");
        let disk_before = std::fs::read(&vault_path).expect("read vault");

        std::fs::remove_file(&vault_path).expect("remove vault file");
        std::fs::create_dir(&vault_path).expect("block vault path with directory");

        // 空白 PEM + 新口令：保存失败必须恢复完整旧文档（不得把空白 PEM 当保留、
        // 也不得丢掉原密钥口令）。
        let err = state
            .vault_update(
                id,
                String::from("renamed"),
                Some(CredentialKind::Key {
                    pem: zeroize::Zeroizing::new(b"   ".to_vec()),
                    passphrase: Some(zeroize::Zeroizing::new(b"new-pass".to_vec())),
                }),
                false,
                TotpUpdate::Keep,
            )
            .expect_err("vault save must fail");
        assert!(err.to_string().contains("io error"), "got {err}");
        assert!(tmp_entries(&dir).is_empty(), "failed save leaves no .tmp");

        let list = state.vault_list().expect("list after failed update");
        assert_eq!(list[0].name, "prod-key", "name rolled back");
        assert_eq!(list[0].has_passphrase, Some(true), "passphrase rolled back");
        {
            let slot = state.vault.lock().expect("vault slot");
            let VaultSlot::Unlocked { store, .. } = &*slot else {
                panic!("vault must be unlocked");
            };
            match store.secret(id).expect("secret restored") {
                CredentialKind::Key { pem, passphrase } => {
                    assert_eq!(pem.as_slice(), b"PEM-EXISTING", "old PEM restored");
                    assert_eq!(
                        passphrase.as_ref().map(|p| p.as_slice()),
                        Some(b"old-pass".as_slice()),
                        "old key passphrase restored"
                    );
                }
                other => panic!("expected Key kind, got {other:?}"),
            }
        }

        std::fs::remove_dir(&vault_path).expect("unblock vault path");
        std::fs::write(&vault_path, &disk_before).expect("restore disk fixture");
        state
            .vault_update(id, String::from("rotated-key"), None, true, TotpUpdate::Keep)
            .expect("retry update after recovery");
        let list = state.vault_list().expect("list after retry");
        assert_eq!(list[0].name, "rotated-key");
        assert_eq!(list[0].has_passphrase, Some(false), "passphrase cleared");

        drop(state);
        let reopened = AppState::init(&dir).expect("reinit");
        reopened.vault_unlock(MASTER).expect("unlock");
        let list = reopened.vault_list().expect("list after reload");
        assert_eq!(list[0].name, "rotated-key");
        assert_eq!(list[0].has_passphrase, Some(false));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 命令层原子写：临时名唯一且 create_new；失败清理 `.tmp`，成功不留残留。
    #[test]
    fn command_write_atomic_uses_unique_tmp_and_cleans_up() {
        let dir = temp_dir("cmd-atomic-tmp");
        let target = dir.join("vault.json");
        std::fs::create_dir(&target).expect("block target path with directory");

        assert!(write_atomic(&target, b"payload").is_err(), "rename onto directory fails");
        assert!(tmp_entries(&dir).is_empty(), "failure must remove its .tmp");

        std::fs::remove_dir(&target).expect("unblock target");
        write_atomic(&target, b"payload").expect("write succeeds");
        assert!(tmp_entries(&dir).is_empty(), "success leaves no .tmp");
        assert_eq!(std::fs::read(&target).expect("read target"), b"payload");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 结构化错误码与线上契约：code/message 两字段，code 为 snake_case。
    #[test]
    fn vault_error_wire_contract_is_structured() {
        let cases = [
            (VaultErrorCode::BadPassphrase, "bad_passphrase"),
            (VaultErrorCode::WeakPassphrase, "weak_passphrase"),
            (VaultErrorCode::Corrupt, "corrupt"),
            (VaultErrorCode::Io, "io"),
            (
                VaultErrorCode::RecoveryIncomplete,
                "recovery_incomplete",
            ),
            (VaultErrorCode::AlreadyExists, "already_exists"),
            (
                VaultErrorCode::LegacyMigrationRequired,
                "legacy_migration_required",
            ),
            (VaultErrorCode::InvalidState, "invalid_state"),
            (VaultErrorCode::Throttled, "throttled"),
            (VaultErrorCode::Internal, "internal"),
        ];
        for (code, expected) in cases {
            assert_eq!(
                serde_json::to_value(code).expect("serialize code"),
                serde_json::json!(expected),
                "code wire value"
            );
        }
        let err = VaultError::new(
            VaultErrorCode::BadPassphrase,
            "credential vault: bad passphrase",
        );
        let json = serde_json::to_value(&err).expect("serialize vault error");
        assert_eq!(json["code"], "bad_passphrase");
        assert_eq!(json["message"], "credential vault: bad passphrase");
        assert_eq!(
            json.as_object().expect("object payload").len(),
            2,
            "error payload is exactly {{code, message}}"
        );
    }

    /// schema_version 0 或 > 3：命令层解密后同样拒绝（corrupt，含版本说明）。
    #[test]
    fn unsupported_schema_version_is_rejected_by_command_layer() {
        for version in [0u32, VAULT_SCHEMA_VERSION + 1] {
            let dir = temp_dir(&format!("cmd-schema-{version}"));
            let vault_path = dir.join("vault.json");
            write_age_vault(
                &vault_path,
                MASTER,
                &serde_json::json!({ "schema_version": version, "credentials": [] }),
            );

            let state = AppState::init(&dir).expect("init");
            let err = state
                .vault_unlock(MASTER)
                .expect_err("unsupported schema rejected");
            assert_vault_code(&err, VaultErrorCode::Corrupt);
            assert!(
                err.message.contains(&format!("unsupported vault version {version}")),
                "message: {}",
                err.message
            );

            let err = decrypt_vault_doc(&vault_path, MASTER)
                .err()
                .expect("unsupported schema rejected on read");
            assert!(
                err.to_string()
                    .contains(&format!("unsupported vault version {version}")),
                "got {err}"
            );
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    // —— G1 修复轮 1：遗留库空口令/载荷校验、外部变更与磁盘比对、日志 ——

    /// 日志捕获（当前线程过滤）：验证口令/路径不出现在安全日志。
    static LOG_CAPTURE_INIT: std::sync::Once = std::sync::Once::new();
    static LOG_CAPTURE: Mutex<Vec<(String, String)>> = Mutex::new(Vec::new());

    struct LogCapture;

    impl log::Log for LogCapture {
        fn enabled(&self, _metadata: &log::Metadata<'_>) -> bool {
            true
        }

        fn log(&self, record: &log::Record<'_>) {
            LOG_CAPTURE.lock().expect("log capture lock poisoned").push((
                format!("{:?}", std::thread::current().id()),
                record.args().to_string(),
            ));
        }

        fn flush(&self) {}
    }

    static LOG_CAPTURE_LOGGER: LogCapture = LogCapture;

    fn init_log_capture() {
        LOG_CAPTURE_INIT.call_once(|| {
            let _ = log::set_logger(&LOG_CAPTURE_LOGGER);
            log::set_max_level(log::LevelFilter::Info);
        });
    }

    fn clear_thread_logs() {
        let thread = format!("{:?}", std::thread::current().id());
        LOG_CAPTURE
            .lock()
            .expect("log capture lock poisoned")
            .retain(|(owner, _)| owner != &thread);
    }

    fn captured_thread_logs() -> Vec<String> {
        let thread = format!("{:?}", std::thread::current().id());
        LOG_CAPTURE
            .lock()
            .expect("log capture lock poisoned")
            .iter()
            .filter(|(owner, _)| owner == &thread)
            .map(|(_, message)| message.clone())
            .collect()
    }

    /// G1-01：空口令 + 遗留库 → legacy_migration_required（不得进入 Unlocked），
    /// 磁盘字节不变；显式迁移后可用新口令解锁。
    #[test]
    fn empty_passphrase_on_legacy_vault_requires_migration() {
        let dir = temp_dir("legacy-empty-pass");
        let vault_path = dir.join("vault.json");
        write_age_vault(&vault_path, "", &serde_json::json!({ "credentials": [] }));
        let original = std::fs::read(&vault_path).expect("read legacy vault");

        let state = AppState::init(&dir).expect("init");
        let err = state
            .vault_unlock("")
            .expect_err("empty passphrase must not unlock legacy vault");
        assert_vault_code(&err, VaultErrorCode::LegacyMigrationRequired);
        assert!(
            matches!(*state.vault.lock().expect("vault slot"), VaultSlot::Locked),
            "遗留库空口令解锁后槽位必须保持 Locked"
        );
        assert_eq!(
            std::fs::read(&vault_path).expect("read vault"),
            original,
            "解锁不得改写磁盘"
        );

        state
            .vault_migrate_legacy(MIGRATION_TARGET)
            .expect("explicit migration succeeds after empty-passphrase rejection");
        assert!(state.vault_list().expect("list").is_empty());
        let _ = std::fs::remove_dir_all(&dir);

        // 非遗留库的空口令仍按 bad_passphrase（不得误报迁移）。
        let modern_dir = temp_dir("modern-empty-pass");
        {
            let state = AppState::init(&modern_dir).expect("init");
            state.vault_create(MASTER).expect("create vault");
        }
        let state = AppState::init(&modern_dir).expect("reinit");
        let err = state
            .vault_unlock("")
            .expect_err("empty passphrase on modern vault is bad passphrase");
        assert_vault_code(&err, VaultErrorCode::BadPassphrase);
        let _ = std::fs::remove_dir_all(&modern_dir);
    }

    /// G1-02：`{}`、未知字段对象、数组、标量都不是遗留库 → bad_passphrase，
    /// 不迁移、不覆盖。
    #[test]
    fn legacy_payload_shape_validation_rejects_non_vault_documents() {
        let shapes = [
            ("empty-object", serde_json::json!({})),
            ("unknown-only", serde_json::json!({ "foo": 1 })),
            ("array", serde_json::json!([])),
            ("scalar", serde_json::json!(42)),
            ("string", serde_json::json!("not-a-vault")),
        ];
        for (label, shape) in shapes {
            let dir = temp_dir(&format!("legacy-shape-{label}"));
            let vault_path = dir.join("vault.json");
            write_age_vault(&vault_path, "", &shape);
            let original = std::fs::read(&vault_path).expect("read payload");

            let state = AppState::init(&dir).expect("init");
            let err = state
                .vault_unlock(MIGRATION_TARGET)
                .expect_err("non-vault payload must not be treated as legacy");
            assert_vault_code(&err, VaultErrorCode::BadPassphrase);

            let err = state
                .vault_migrate_legacy(MIGRATION_TARGET)
                .expect_err("non-vault payload must not migrate");
            assert_vault_code(&err, VaultErrorCode::InvalidState);
            assert_eq!(
                std::fs::read(&vault_path).expect("read payload"),
                original,
                "非本库载荷不得被覆盖 ({label})"
            );
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    /// G1-02/G1-05：`credentials` 必须存在且为数组、`host_bindings` 必须是对象；
    /// 载荷损坏（截断）不得误报 bad_passphrase。
    #[test]
    fn legacy_payload_field_checks_and_corrupt_classification() {
        // credentials 缺失/类型错误、host_bindings 类型错误 → 非遗留库。
        let shapes = [
            ("missing-credentials", serde_json::json!({ "host_bindings": {} })),
            (
                "credentials-not-array",
                serde_json::json!({ "credentials": {} }),
            ),
            (
                "bindings-not-object",
                serde_json::json!({ "credentials": [], "host_bindings": [] }),
            ),
        ];
        for (label, shape) in shapes {
            let dir = temp_dir(&format!("legacy-fields-{label}"));
            let vault_path = dir.join("vault.json");
            write_age_vault(&vault_path, "", &shape);
            let state = AppState::init(&dir).expect("init");
            let err = state
                .vault_unlock(MIGRATION_TARGET)
                .expect_err("malformed legacy shape rejected as passphrase");
            assert_vault_code(&err, VaultErrorCode::BadPassphrase);
            let _ = std::fs::remove_dir_all(&dir);
        }

        // 空口令加密 + 截断载荷：错误分类必须是 corrupt（不是 bad_passphrase）。
        let dir = temp_dir("legacy-truncated");
        let vault_path = dir.join("vault.json");
        write_age_vault(&vault_path, "", &serde_json::json!({ "credentials": [] }));
        let ciphertext = std::fs::read(&vault_path).expect("read vault");
        std::fs::write(&vault_path, &ciphertext[..ciphertext.len() / 2]).expect("truncate vault");
        let original = std::fs::read(&vault_path).expect("read truncated vault");

        let state = AppState::init(&dir).expect("init");
        let err = state
            .vault_unlock(MIGRATION_TARGET)
            .expect_err("truncated legacy payload is corrupt");
        assert_vault_code(&err, VaultErrorCode::Corrupt);
        assert!(
            !err.message.contains("bad passphrase"),
            "截断不得误报口令错误: {}",
            err.message
        );
        assert_eq!(
            std::fs::read(&vault_path).expect("read vault"),
            original,
            "损坏载荷不得被改写"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// G1-06/G1-07：未知顶层字段与 schema_version=0 同样 corrupt，且不写盘。
    #[test]
    fn legacy_unknown_fields_and_schema_zero_are_corrupt() {
        for (label, payload) in [
            (
                "unknown-field",
                serde_json::json!({ "credentials": [], "future_field": true }),
            ),
            (
                "schema-zero",
                serde_json::json!({ "schema_version": 0, "credentials": [] }),
            ),
        ] {
            let dir = temp_dir(&format!("legacy-corrupt-{label}"));
            let vault_path = dir.join("vault.json");
            write_age_vault(&vault_path, "", &payload);
            let original = std::fs::read(&vault_path).expect("read payload");

            let state = AppState::init(&dir).expect("init");
            let err = state
                .vault_unlock(MIGRATION_TARGET)
                .expect_err("invalid legacy payload rejected");
            assert_vault_code(&err, VaultErrorCode::Corrupt);
            let err = state
                .vault_migrate_legacy(MIGRATION_TARGET)
                .expect_err("invalid legacy payload not migratable");
            assert_vault_code(&err, VaultErrorCode::Corrupt);
            assert_eq!(
                std::fs::read(&vault_path).expect("read payload"),
                original,
                "原文件必须保持不变 ({label})"
            );
            let _ = std::fs::remove_dir_all(&dir);
        }

        // 正常库（正确口令）含未知字段/schema 0 同样拒绝。
        for (label, payload) in [
            (
                "modern-unknown",
                serde_json::json!({ "credentials": [], "future_field": true }),
            ),
            (
                "modern-schema-zero",
                serde_json::json!({ "schema_version": 0, "credentials": [] }),
            ),
        ] {
            let dir = temp_dir(&format!("modern-corrupt-{label}"));
            let vault_path = dir.join("vault.json");
            write_age_vault(&vault_path, MASTER, &payload);
            let state = AppState::init(&dir).expect("init");
            let err = state.vault_unlock(MASTER).expect_err("invalid payload rejected");
            assert_vault_code(&err, VaultErrorCode::Corrupt);
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    /// G1-04：同一当前口令被外部替换成不同凭证内容 → invalid_state，
    /// 不轮换、不覆盖磁盘；内存 master 保持不变。
    #[test]
    fn external_disk_change_is_rejected_without_rotating_master() {
        let dir = temp_dir("rotation-external-change");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");
        let id = state.vault_add(sample(), None).expect("add credential");
        let vault_path = dir.join("vault.json");
        let original = std::fs::read(&vault_path).expect("read original vault");

        // 外部进程用同一口令写入不同内容（同 id 凭证、不同秘密/名称）。
        let external = serde_json::json!({
            "schema_version": 1,
            "credentials": [{
                "id": id,
                "name": "external-content",
                "kind": { "Password": { "secret": [101, 120, 116] } }
            }]
        });
        write_age_vault(&vault_path, MASTER, &external);
        let external_bytes = std::fs::read(&vault_path).expect("read external vault");

        let err = state
            .vault_change_master(MASTER, NEW_MASTER)
            .expect_err("external change must abort rotation");
        assert_vault_code(&err, VaultErrorCode::InvalidState);
        assert!(
            err.message.contains("modified outside"),
            "message explains external change: {}",
            err.message
        );
        assert_eq!(
            std::fs::read(&vault_path).expect("read vault after rejection"),
            external_bytes,
            "拒绝时不得覆盖外部磁盘内容"
        );
        assert_eq!(
            state.vault_list().expect("list")[0].name,
            "dev-server",
            "内存内容不被外部变更污染"
        );

        // 内存 master 未轮换：恢复原盘后仍以旧口令保存与解锁。
        std::fs::write(&vault_path, &original).expect("restore original vault");
        state.vault_add(sample(), None).expect("save with in-memory master");
        drop(state);
        let reopened = AppState::init(&dir).expect("reinit");
        reopened.vault_unlock(MASTER).expect("old master still valid");
        let stale = AppState::init(&dir).expect("reinit stale");
        let err = stale
            .vault_unlock(NEW_MASTER)
            .expect_err("new master never applied");
        assert_vault_code(&err, VaultErrorCode::BadPassphrase);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// G1-08：轮换的 IO 与损坏错误分类。
    #[test]
    fn vault_change_master_reports_io_and_corrupt() {
        let io_dir = temp_dir("rotation-io");
        let state = AppState::init(&io_dir).expect("init");
        state.vault_create(MASTER).expect("create vault");
        let vault_path = io_dir.join("vault.json");
        std::fs::remove_file(&vault_path).expect("remove vault file");
        std::fs::create_dir(&vault_path).expect("block vault path");
        let err = state
            .vault_change_master(MASTER, NEW_MASTER)
            .expect_err("unreadable vault is io");
        assert_vault_code(&err, VaultErrorCode::Io);
        let _ = std::fs::remove_dir_all(&io_dir);

        let corrupt_dir = temp_dir("rotation-corrupt");
        let state = AppState::init(&corrupt_dir).expect("init");
        state.vault_create(MASTER).expect("create vault");
        std::fs::write(corrupt_dir.join("vault.json"), b"not-an-age-file")
            .expect("corrupt vault");
        let err = state
            .vault_change_master(MASTER, NEW_MASTER)
            .expect_err("corrupt vault is corrupt");
        assert_vault_code(&err, VaultErrorCode::Corrupt);
        let _ = std::fs::remove_dir_all(&corrupt_dir);
    }

    /// G1-08：解锁成功必须重置修改主口令的失败限速。
    #[test]
    fn unlock_success_resets_master_rotation_throttle() {
        let dir = temp_dir("rotation-throttle-reset");
        {
            let state = AppState::init(&dir).expect("init");
            state.vault_create(MASTER).expect("create vault");
            for _ in 1..=5 {
                let err = state
                    .vault_change_master("wrong-current", NEW_MASTER)
                    .expect_err("wrong current passphrase");
                assert_vault_code(&err, VaultErrorCode::BadPassphrase);
            }
            let err = state
                .vault_change_master(MASTER, NEW_MASTER)
                .expect_err("locked out");
            assert_vault_code(&err, VaultErrorCode::Throttled);
        }

        let state = AppState::init(&dir).expect("reinit");
        state.vault_unlock(MASTER).expect("unlock resets throttle");
        let err = state
            .vault_change_master("wrong-current", NEW_MASTER)
            .expect_err("single failure below threshold");
        assert_vault_code(&err, VaultErrorCode::BadPassphrase);
        state
            .vault_change_master(MASTER, NEW_MASTER)
            .expect("rotation allowed right after unlock");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// G1-08：迁移写失败（只读目标阻止 rename）保留原库；恢复权限后可重试。
    #[cfg(windows)]
    #[test]
    #[allow(clippy::permissions_set_readonly_false)]
    fn legacy_migration_write_failure_preserves_original() {
        let dir = temp_dir("legacy-migrate-write-fail");
        let vault_path = dir.join("vault.json");
        write_age_vault(&vault_path, "", &serde_json::json!({ "credentials": [] }));
        let original = std::fs::read(&vault_path).expect("read legacy vault");

        let mut permissions = std::fs::metadata(&vault_path).expect("metadata").permissions();
        permissions.set_readonly(true);
        std::fs::set_permissions(&vault_path, permissions).expect("make vault read-only");

        let state = AppState::init(&dir).expect("init");
        let err = state
            .vault_migrate_legacy(MIGRATION_TARGET)
            .expect_err("rename over read-only target fails");
        assert_vault_code(&err, VaultErrorCode::Io);
        assert!(tmp_entries(&dir).is_empty(), "失败迁移不得遗留 .tmp");
        assert_eq!(
            std::fs::read(&vault_path).expect("read vault"),
            original,
            "写失败时原库保持不变"
        );

        let mut permissions = std::fs::metadata(&vault_path).expect("metadata").permissions();
        permissions.set_readonly(false);
        std::fs::set_permissions(&vault_path, permissions).expect("clear read-only");
        state
            .vault_migrate_legacy(MIGRATION_TARGET)
            .expect("retry migration after permission recovery");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// G1-08：`vault_update` 恢复失败必须 fail closed（槽位锁回 Locked，
    /// 服务卸载，错误含二次失败信息）。
    #[test]
    fn vault_update_restore_failure_fails_closed() {
        let dir = temp_dir("vault-update-restore-fail");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");
        let id = state.vault_add(sample(), None).expect("add credential");

        // 内存集合制造重复 id（保存前的历史异常状态）：恢复快照将不自洽。
        {
            let slot = state.vault.lock().expect("vault slot");
            let VaultSlot::Unlocked { store, .. } = &*slot else {
                panic!("vault must be unlocked");
            };
            store
                .add(Credential {
                    id,
                    name: String::from("duplicate-id"),
                    kind: CredentialKind::Password {
                        secret: zeroize::Zeroizing::new(b"dup".to_vec()),
                    },
                    totp: None,
                })
                .expect("seed duplicate id in memory");
        }

        let vault_path = dir.join("vault.json");
        std::fs::remove_file(&vault_path).expect("remove vault file");
        std::fs::create_dir(&vault_path).expect("block vault path");

        let err = state
            .vault_update(id, String::from("renamed"), None, false, TotpUpdate::Keep)
            .expect_err("save and restore both fail");
        assert!(
            err.to_string().contains("rollback failed"),
            "二次错误必须报告: {err}"
        );
        assert!(err.to_string().contains("re-unlock"), "提示重新解锁: {err}");
        assert!(
            matches!(*state.vault.lock().expect("vault slot"), VaultSlot::Locked),
            "恢复失败必须锁回槽位（fail closed）"
        );
        assert!(state.service().is_none(), "服务必须卸载");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// G1-08/G1-09：命令层临时名唯一且含进程 id；不创建文件。
    #[test]
    fn command_tmp_names_are_unique_and_include_pid() {
        let dir = temp_dir("command-tmp-names");
        let target = dir.join("vault.json");
        let pid = std::process::id().to_string();
        let mut seen = std::collections::HashSet::new();
        for _ in 0..64 {
            let tmp = unique_tmp_path(&target).expect("unique temp path");
            let name = tmp
                .file_name()
                .expect("temp file name")
                .to_string_lossy()
                .into_owned();
            assert!(name.contains(&pid), "临时名必须含进程 id: {name}");
            assert!(seen.insert(name), "临时名不得重复");
        }
        assert!(tmp_entries(&dir).is_empty(), "仅命名不得创建文件");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// G1-08：修改主口令的安全日志不含口令/新口令/完整路径。
    #[test]
    fn change_master_logs_contain_no_secrets_or_paths() {
        init_log_capture();
        clear_thread_logs();

        let dir = temp_dir("rotation-logs");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");
        let wrong_current = "wrong-current-passphrase-zzz";
        state
            .vault_change_master(wrong_current, NEW_MASTER)
            .expect_err("wrong current");
        state
            .vault_change_master(MASTER, NEW_MASTER)
            .expect("rotation succeeds");

        let vault_path = dir.join("vault.json");
        std::fs::remove_file(&vault_path).expect("remove vault file");
        std::fs::create_dir(&vault_path).expect("block vault path");
        state
            .vault_change_master(NEW_MASTER, MASTER)
            .expect_err("io failure logged");

        let logs = captured_thread_logs();
        assert!(
            logs.iter().any(|log| log.contains("status=ok")),
            "成功日志必须被捕获: {logs:?}"
        );
        assert!(
            logs.iter().any(|log| log.contains("status=bad_passphrase")),
            "口令错误日志必须被捕获: {logs:?}"
        );
        assert!(
            logs.iter().any(|log| log.contains("status=io")),
            "IO 日志必须被捕获: {logs:?}"
        );
        let dir_text = dir.to_string_lossy().into_owned();
        for log in &logs {
            assert!(!log.contains(MASTER), "日志不得含当前口令: {log}");
            assert!(!log.contains(NEW_MASTER), "日志不得含新口令: {log}");
            assert!(!log.contains(wrong_current), "日志不得含错误口令: {log}");
            assert!(!log.contains(&dir_text), "日志不得含完整路径: {log}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    // —— G2：备份并重建凭证库（失败顺序与回滚） ——

    /// 重建目标口令（≥12 字符）。
    const REBUILT_MASTER: &str = "cmd-test-rebuilt-master";
    /// 第二次重建目标口令（≥12 字符）。
    const SECOND_REBUILT_MASTER: &str = "cmd-test-rebuilt-master-2";

    /// 目录下匹配前缀的条目名（含目录/链接，供断言“未创建”）。
    fn backup_names(dir: &Path, prefix: &str) -> Vec<String> {
        std::fs::read_dir(dir)
            .expect("read backup dir")
            .map(|entry| {
                entry
                    .expect("dir entry")
                    .file_name()
                    .to_string_lossy()
                    .into_owned()
            })
            .filter(|name| name.starts_with(prefix))
            .collect()
    }

    /// 设为只读并返回原权限（测试结束后必须恢复，才能清理目录）。
    fn set_readonly(path: &Path) -> std::fs::Permissions {
        let original = std::fs::metadata(path)
            .expect("read metadata")
            .permissions();
        let mut readonly = original.clone();
        readonly.set_readonly(true);
        std::fs::set_permissions(path, readonly).expect("set read-only");
        original
    }

    fn restore_permissions(path: &Path, original: std::fs::Permissions) {
        std::fs::set_permissions(path, original).expect("restore permissions");
    }

    /// 夹具：建库、加一条共享凭证与三条书签（两条引用、一条未配置），
    /// 返回 (credential_id, 引用数)。返回时 AppState 已释放，盘上为 Locked。
    fn seed_vault_with_references(dir: &Path) -> (uuid::Uuid, usize) {
        let state = AppState::init(dir).expect("init seed");
        state.vault_create(MASTER).expect("create seed vault");
        let credential = state.vault_add(sample(), None).expect("seed credential");
        for b in [
            bookmark_with(Some(credential), "web-01"),
            bookmark_with(Some(credential), "web-02"),
            bookmark_with(None, "bare"),
        ] {
            state.bookmarks.upsert(b).expect("seed bookmark");
        }
        (credential, 2)
    }

    // —— G2-01：损坏书签启动隔离与恢复通知 ——

    /// 真实启动路径：损坏 bookmarks.json 不阻塞启动；原文件原样重命名隔离，
    /// 空书签/分组继续运行，notice 返回备份文件名/路径，备份不被自动删除。
    #[test]
    fn corrupt_bookmarks_are_isolated_on_startup_and_notice_reported() {
        let dir = temp_dir("bookmarks-corrupt-startup");
        let path = dir.join("bookmarks.json");
        let corrupt = b"{\"bookmarks\":[".to_vec();
        std::fs::write(&path, &corrupt).expect("seed corrupt bookmarks");

        let state = AppState::init(&dir).expect("corrupt bookmarks must not block startup");
        assert!(
            state.bookmarks.list().is_empty(),
            "隔离后以空书签继续启动"
        );
        assert!(state.groups.list().is_empty(), "隔离后以空分组继续启动");
        let notice = state
            .bookmarks_recovery_notice()
            .expect("recovery notice for isolated file");
        assert!(
            notice.backup_file.starts_with("bookmarks.json.bak-"),
            "backup name uses the backup namespace: {}",
            notice.backup_file
        );
        assert_eq!(
            Path::new(&notice.backup_path),
            dir.join(&notice.backup_file),
            "notice path points at the isolated backup"
        );
        assert_eq!(
            std::fs::read(dir.join(&notice.backup_file)).expect("read isolated backup"),
            corrupt,
            "isolated backup keeps the original bytes"
        );
        assert!(!path.exists(), "corrupt file moved aside");
        let listed = state.vault_list_backups().expect("list backups");
        assert!(
            listed.iter().any(|b| b.name == notice.backup_file
                && matches!(b.kind, VaultBackupKind::Bookmarks)),
            "isolated backup appears in the backup list as bookmarks kind"
        );
        drop(state);
        assert!(
            dir.join(&notice.backup_file).exists(),
            "isolation backup must not be auto-deleted"
        );

        // 第二次启动：书签文件缺失（空库），不再产生通知。
        let reopened = AppState::init(&dir).expect("reinit after isolation");
        assert!(reopened.bookmarks_recovery_notice().is_none());
        assert!(reopened.bookmarks.list().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 正常书签文件不触发恢复通知，也不产生隔离备份。
    #[test]
    fn valid_bookmarks_do_not_trigger_recovery_notice() {
        let dir = temp_dir("bookmarks-valid-startup");
        std::fs::write(
            dir.join("bookmarks.json"),
            br#"{"bookmarks":[],"groups":[]}"#,
        )
        .expect("seed valid bookmarks");
        let state = AppState::init(&dir).expect("init");
        assert!(state.bookmarks_recovery_notice().is_none());
        assert!(state.bookmarks.list().is_empty());
        assert!(backup_names(&dir, "bookmarks.json.bak-").is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 快捷命令损坏文件在启动时隔离：空列表 + 恢复通知，原文件原样备份。
    #[test]
    fn corrupt_quick_commands_are_isolated_on_startup_and_notice_reported() {
        let dir = temp_dir("quick-commands-corrupt-startup");
        let path = dir.join("quick_commands.json");
        let corrupt = b"{\"commands\":[".to_vec();
        std::fs::write(&path, &corrupt).expect("seed corrupt quick commands");

        let state = AppState::init(&dir).expect("corrupt quick commands must not block startup");
        assert!(state.quick_commands.list().is_empty());
        let status = state.quick_commands.status();
        assert!(!status.read_only);
        let notice = status
            .corruption_notice
            .expect("corruption notice for isolated file");
        assert!(!notice.quarantine_failed);
        let backup_file = notice.backup_file.expect("backup file name");
        let backup_path = notice.backup_path.expect("backup file path");
        assert!(
            backup_file.starts_with("quick_commands.json.bak-"),
            "backup name: {backup_file}"
        );
        assert_eq!(
            Path::new(&backup_path),
            dir.join(&backup_file),
            "notice path points at the isolated backup"
        );
        assert_eq!(
            std::fs::read(dir.join(&backup_file)).expect("read isolated backup"),
            corrupt,
            "isolated backup keeps the original bytes"
        );
        assert!(!path.exists(), "corrupt file moved aside");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 快捷命令未来版本：启动成功、只读、不隔离、不覆写。
    #[test]
    fn future_quick_commands_schema_loads_read_only_without_overwrite() {
        let dir = temp_dir("quick-commands-future-startup");
        let path = dir.join("quick_commands.json");
        let future = br#"{"schema_version":2,"commands":{"future":"shape"}}"#.to_vec();
        std::fs::write(&path, &future).expect("seed future quick commands");

        let state = AppState::init(&dir).expect("future schema must not block startup");
        let status = state.quick_commands.status();
        assert!(status.read_only);
        assert_eq!(status.schema_version, 2);
        assert!(state.quick_commands.list().is_empty());
        assert!(status.corruption_notice.is_none());
        assert!(backup_names(&dir, "quick_commands.json.bak-").is_empty());
        assert_eq!(
            std::fs::read(&path).expect("read future file"),
            future,
            "future file must not be overwritten"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 快捷命令损坏隔离重命名失败：启动成功、只读、quarantine_failed 通知。
    #[cfg(windows)]
    #[test]
    fn quick_commands_quarantine_failure_does_not_block_startup() {
        use std::os::windows::fs::OpenOptionsExt as _;

        let dir = temp_dir("quick-commands-quarantine-fail");
        let path = dir.join("quick_commands.json");
        let corrupt = b"{\"commands\":[".to_vec();
        std::fs::write(&path, &corrupt).expect("seed corrupt quick commands");
        // 允许读取/写入共享，但不允许删除/重命名。
        let lock = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0x1 | 0x2)
            .open(&path)
            .expect("open without share-delete");

        let state = AppState::init(&dir).expect("quarantine failure must not block startup");
        let status = state.quick_commands.status();
        assert!(status.read_only);
        assert_eq!(status.schema_version, 1);
        assert!(state.quick_commands.list().is_empty());
        let notice = status.corruption_notice.expect("corruption notice");
        assert!(notice.quarantine_failed);
        assert!(notice.backup_file.is_none());
        assert!(notice.backup_path.is_none());
        assert!(backup_names(&dir, "quick_commands.json.bak-").is_empty());
        assert_eq!(
            std::fs::read(&path).expect("original intact"),
            corrupt,
            "failed quarantine leaves the original file in place"
        );
        assert!(matches!(
            state.quick_commands.upsert(tk_core::model::QuickCommand {
                id: uuid::Uuid::new_v4(),
                name: String::from("x"),
                command: String::from("echo x"),
                description: None,
                sort_order: 0,
            }),
            Err(tk_core::store::QuickCommandStoreError::QuarantineFailed)
        ));

        drop(lock);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 隔离重命名失败：启动返回错误，损坏文件保持原位、不创建备份。
    /// Windows 上以“无 FILE_SHARE_DELETE 的打开句柄”重现重命名共享冲突。
    #[cfg(windows)]
    #[test]
    fn corrupt_bookmarks_isolation_rename_failure_blocks_startup() {
        use std::os::windows::fs::OpenOptionsExt as _;

        let dir = temp_dir("bookmarks-corrupt-rename-fail");
        let path = dir.join("bookmarks.json");
        let corrupt = b"{\"bookmarks\":[".to_vec();
        std::fs::write(&path, &corrupt).expect("seed corrupt bookmarks");
        // 允许读取/写入共享，但不允许删除/重命名。
        let lock = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0x1 | 0x2)
            .open(&path)
            .expect("open without share-delete");

        let err = match AppState::init(&dir) {
            Ok(_) => panic!("rename failure must fail startup"),
            Err(err) => err,
        };
        drop(lock);
        assert!(err.to_string().contains("io error"), "got {err}");
        assert_eq!(
            std::fs::read(&path).expect("corrupt file intact"),
            corrupt,
            "rename failure leaves the corrupt file in place"
        );
        assert!(
            backup_names(&dir, "bookmarks.json.bak-").is_empty(),
            "no backup is created when rename fails"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 成功：旧库/书签备份存在且可用旧口令打开；新库只接受新口令；全部书签
    /// 引用解除并落盘；返回备份文件名（同一次重建后缀一致）与解除数量。
    #[test]
    fn vault_rebuild_backs_up_then_clears_references_and_unlocks() {
        let dir = temp_dir("rebuild-success");
        seed_vault_with_references(&dir);
        let vault_before = std::fs::read(dir.join("vault.json")).expect("read seed vault");
        let bookmarks_before =
            std::fs::read(dir.join("bookmarks.json")).expect("read seed bookmarks");

        let state = AppState::init(&dir).expect("reinit locked");
        assert!(matches!(
            &*state.vault.lock().expect("vault slot"),
            VaultSlot::Locked
        ));
        let result = state
            .vault_rebuild(REBUILT_MASTER)
            .expect("rebuild succeeds");

        let vault_backup = result.backup_vault_file.expect("vault backup name");
        let bookmarks_backup = result
            .backup_bookmarks_file
            .expect("bookmarks backup name");
        assert_eq!(result.cleared_bookmarks, 2, "全部引用解除计数");
        assert!(vault_backup.starts_with("vault.json.bak-"));
        assert!(bookmarks_backup.starts_with("bookmarks.json.bak-"));
        assert_eq!(
            vault_backup.strip_prefix("vault.json.bak-"),
            bookmarks_backup.strip_prefix("bookmarks.json.bak-"),
            "同一次重建两个备份后缀一致"
        );

        // 备份是原文件的字节副本；旧库可用旧口令打开且凭证仍在。
        let vault_backup_path = dir.join(&vault_backup);
        assert_eq!(
            std::fs::read(&vault_backup_path).expect("read vault backup"),
            vault_before,
            "vault 备份为原文件副本"
        );
        assert_eq!(
            std::fs::read(dir.join(&bookmarks_backup)).expect("read bookmarks backup"),
            bookmarks_before,
            "bookmarks 备份为原文件副本"
        );
        let old_store = CredentialStore::open(&vault_backup_path, MASTER)
            .expect("backup opens with the old passphrase");
        assert_eq!(old_store.all().len(), 1, "旧凭证保留在备份中");

        // 新库：新口令可开、旧口令不可开，且为空库。
        let vault_path = dir.join("vault.json");
        let new_store = CredentialStore::open(&vault_path, REBUILT_MASTER)
            .expect("new vault opens with the new passphrase");
        assert!(new_store.all().is_empty(), "重建后为空凭证库");
        assert!(matches!(
            CredentialStore::open(&vault_path, MASTER),
            Err(CredError::BadPassword)
        ));

        // 内存与槽位：引用全部解除、服务已装配、槽位 Unlocked。
        assert!(
            state
                .bookmarks
                .list()
                .iter()
                .all(|b| b.credential_id.is_none()),
            "内存书签引用全部解除"
        );
        assert!(state.vault_list().expect("list").is_empty());
        assert!(state.service().is_some(), "解锁后装配会话服务");
        assert!(matches!(
            &*state.vault.lock().expect("vault slot"),
            VaultSlot::Unlocked { .. }
        ));

        // 落盘引用同步解除；重开后可再次用新口令解锁。
        drop(state);
        let reopened = AppState::init(&dir).expect("reinit after rebuild");
        let listed = reopened.bookmarks.list();
        assert_eq!(listed.len(), 3, "书签本身不删除");
        assert!(
            listed.iter().all(|b| b.credential_id.is_none()),
            "落盘书签引用全部解除"
        );
        reopened
            .vault_unlock(REBUILT_MASTER)
            .expect("new passphrase unlocks after reload");
        assert!(reopened.vault_list().expect("list after reload").is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 拒绝：弱口令（策略先于槽位）、已解锁、vault 缺失；拒绝时不创建备份。
    #[test]
    fn vault_rebuild_rejects_weak_passphrase_unlocked_and_missing() {
        let dir = temp_dir("rebuild-reject");
        seed_vault_with_references(&dir);
        let vault_before = std::fs::read(dir.join("vault.json")).expect("read vault");

        let state = AppState::init(&dir).expect("reinit locked");
        let err = state
            .vault_rebuild(&"x".repeat(11))
            .expect_err("11-char passphrase rejected");
        assert_vault_code(&err, VaultErrorCode::WeakPassphrase);
        assert_eq!(
            std::fs::read(dir.join("vault.json")).expect("read vault"),
            vault_before,
            "弱口令不触碰磁盘"
        );
        assert!(backup_names(&dir, "vault.json.bak-").is_empty());

        state.vault_unlock(MASTER).expect("unlock for invalid_state case");
        let err = state
            .vault_rebuild(REBUILT_MASTER)
            .expect_err("unlocked slot rejected");
        assert_vault_code(&err, VaultErrorCode::InvalidState);
        assert!(backup_names(&dir, "vault.json.bak-").is_empty());
        drop(state);

        let missing = temp_dir("rebuild-missing");
        let state = AppState::init(&missing).expect("init without vault");
        let err = state
            .vault_rebuild(REBUILT_MASTER)
            .expect_err("missing vault rejected");
        assert_vault_code(&err, VaultErrorCode::InvalidState);
        assert!(backup_names(&missing, "vault.json.bak-").is_empty());
        let _ = std::fs::remove_dir_all(&missing);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// vault 原子写失败（目标只读）：返回 io，旧库仍可用旧口令打开，书签引用未变。
    #[test]
    fn vault_rebuild_vault_write_failure_keeps_old_vault_and_references() {
        let dir = temp_dir("rebuild-vault-ro");
        seed_vault_with_references(&dir);
        let vault_before = std::fs::read(dir.join("vault.json")).expect("read vault");
        let bookmarks_before =
            std::fs::read(dir.join("bookmarks.json")).expect("read bookmarks");
        let original = set_readonly(&dir.join("vault.json"));

        let state = AppState::init(&dir).expect("reinit locked");
        let err = state
            .vault_rebuild(REBUILT_MASTER)
            .expect_err("read-only vault fails the new vault write");
        assert_vault_code(&err, VaultErrorCode::Io);
        assert!(matches!(
            &*state.vault.lock().expect("vault slot"),
            VaultSlot::Locked
        ));
        restore_permissions(&dir.join("vault.json"), original);

        assert_eq!(
            std::fs::read(dir.join("vault.json")).expect("read vault"),
            vault_before,
            "旧库字节不变"
        );
        assert_eq!(
            std::fs::read(dir.join("bookmarks.json")).expect("read bookmarks"),
            bookmarks_before,
            "书签引用未变"
        );
        CredentialStore::open(&dir.join("vault.json"), MASTER)
            .expect("old passphrase still opens the old vault");
        assert!(matches!(
            CredentialStore::open(&dir.join("vault.json"), REBUILT_MASTER),
            Err(CredError::BadPassword)
        ));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 书签原子写失败（目标只读）：返回 io，且 vault 已从备份恢复为旧库
    ///（旧口令可开、新口令不可开），书签引用未变。
    #[test]
    fn vault_rebuild_bookmark_write_failure_restores_old_vault() {
        let dir = temp_dir("rebuild-bookmarks-ro");
        seed_vault_with_references(&dir);
        let vault_before = std::fs::read(dir.join("vault.json")).expect("read vault");
        let bookmarks_before =
            std::fs::read(dir.join("bookmarks.json")).expect("read bookmarks");
        let original = set_readonly(&dir.join("bookmarks.json"));

        let state = AppState::init(&dir).expect("reinit locked");
        let err = state
            .vault_rebuild(REBUILT_MASTER)
            .expect_err("read-only bookmarks fails reference cleanup");
        assert_vault_code(&err, VaultErrorCode::Io);
        let vault_backups = backup_names(&dir, "vault.json.bak-");
        assert_eq!(vault_backups.len(), 1, "vault backup preserved");
        assert!(
            err.message.contains(&vault_backups[0]),
            "恢复成功时 message 必须指明备份文件名: {}",
            err.message
        );
        assert!(
            err.message.contains("restored") && err.message.contains("retry"),
            "恢复成功时 message 必须说明旧库已恢复且可重试: {}",
            err.message
        );
        assert!(matches!(
            &*state.vault.lock().expect("vault slot"),
            VaultSlot::Locked
        ));
        restore_permissions(&dir.join("bookmarks.json"), original);

        assert_eq!(
            std::fs::read(dir.join("vault.json")).expect("read vault"),
            vault_before,
            "vault 已从备份恢复为原字节"
        );
        assert_eq!(
            std::fs::read(dir.join("bookmarks.json")).expect("read bookmarks"),
            bookmarks_before,
            "书签原子写回滚，引用未变"
        );
        CredentialStore::open(&dir.join("vault.json"), MASTER)
            .expect("old passphrase opens restored vault");
        assert!(matches!(
            CredentialStore::open(&dir.join("vault.json"), REBUILT_MASTER),
            Err(CredError::BadPassword)
        ));
        assert!(
            state
                .bookmarks
                .list()
                .iter()
                .all(|b| b.credential_id.is_some() || b.name == "bare"),
            "内存引用已由 clear_all 回滚"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 清引用失败 + 恢复旧库失败（故障注入）：返回 recovery_incomplete，
    /// message 含备份文件名与“磁盘可能已是新空库”，槽位保持 Locked，
    /// 备份保留且可用旧口令打开（供外部恢复）。
    #[test]
    fn vault_rebuild_restore_failure_reports_recovery_incomplete() {
        let dir = temp_dir("rebuild-restore-fail");
        seed_vault_with_references(&dir);
        let bookmarks_before =
            std::fs::read(dir.join("bookmarks.json")).expect("read bookmarks");
        let original = set_readonly(&dir.join("bookmarks.json"));

        let state = AppState::init(&dir).expect("reinit locked");
        INJECT_RESTORE_FAILURE.with(|cell| cell.set(true));
        let err = state
            .vault_rebuild(REBUILT_MASTER)
            .expect_err("injected restore failure");
        INJECT_RESTORE_FAILURE.with(|cell| cell.set(false));
        assert_vault_code(&err, VaultErrorCode::RecoveryIncomplete);
        assert!(matches!(
            &*state.vault.lock().expect("vault slot"),
            VaultSlot::Locked
        ));
        restore_permissions(&dir.join("bookmarks.json"), original);

        let vault_backups = backup_names(&dir, "vault.json.bak-");
        assert_eq!(vault_backups.len(), 1, "vault backup preserved");
        let backup_name = &vault_backups[0];
        assert!(
            err.message.contains(backup_name),
            "recovery_incomplete message 必须含备份文件名: {}",
            err.message
        );
        assert!(
            err.message.contains("new empty vault"),
            "recovery_incomplete message 必须提示磁盘可能已是新空库: {}",
            err.message
        );
        // 恢复未执行：磁盘上是新空库；备份仍是旧库（旧口令可开）。
        let new_store = CredentialStore::open(&dir.join("vault.json"), REBUILT_MASTER)
            .expect("new empty vault remains on disk");
        assert!(new_store.all().is_empty());
        assert!(matches!(
            CredentialStore::open(&dir.join("vault.json"), MASTER),
            Err(CredError::BadPassword)
        ));
        let old_store = CredentialStore::open(&dir.join(backup_name), MASTER)
            .expect("backup keeps the old passphrase");
        assert_eq!(old_store.all().len(), 1);
        // 书签文件与内存引用均未变（clear_all 原子写失败已回滚）。
        assert_eq!(
            std::fs::read(dir.join("bookmarks.json")).expect("read bookmarks"),
            bookmarks_before
        );
        assert!(
            state
                .bookmarks
                .list()
                .iter()
                .all(|b| b.credential_id.is_some() || b.name == "bare"),
            "内存引用已由 clear_all 回滚"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 第 1 次备份写入失败（故障注入）：第 3 步中止，vault/书签字节不变、
    /// 无备份残留（含 .tmp）、槽位保持 Locked。
    #[test]
    fn vault_rebuild_vault_backup_failure_aborts_without_touching_files() {
        let dir = temp_dir("rebuild-backup-fail-vault");
        seed_vault_with_references(&dir);
        let vault_before = std::fs::read(dir.join("vault.json")).expect("read vault");
        let bookmarks_before =
            std::fs::read(dir.join("bookmarks.json")).expect("read bookmarks");

        let state = AppState::init(&dir).expect("reinit locked");
        INJECT_BACKUP_FAIL_ON_CALL.with(|cell| cell.set(1));
        let err = state
            .vault_rebuild(REBUILT_MASTER)
            .expect_err("injected vault backup failure");
        INJECT_BACKUP_FAIL_ON_CALL.with(|cell| cell.set(0));
        assert_vault_code(&err, VaultErrorCode::Io);
        assert!(matches!(
            &*state.vault.lock().expect("vault slot"),
            VaultSlot::Locked
        ));
        assert_eq!(
            std::fs::read(dir.join("vault.json")).expect("read vault"),
            vault_before
        );
        assert_eq!(
            std::fs::read(dir.join("bookmarks.json")).expect("read bookmarks"),
            bookmarks_before
        );
        assert!(backup_names(&dir, "vault.json.bak-").is_empty());
        assert!(backup_names(&dir, "bookmarks.json.bak-").is_empty());
        assert!(tmp_entries(&dir).is_empty(), "失败不遗留 .tmp");
        CredentialStore::open(&dir.join("vault.json"), MASTER)
            .expect("old passphrase still opens the untouched vault");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 第 2 次备份写入失败（书签备份）：移除刚建的 vault 备份后中止，
    /// 原文件不变、槽位保持 Locked、无 .tmp 残留。
    #[test]
    fn vault_rebuild_bookmarks_backup_failure_removes_partial_vault_backup() {
        let dir = temp_dir("rebuild-backup-fail-bookmarks");
        seed_vault_with_references(&dir);
        let vault_before = std::fs::read(dir.join("vault.json")).expect("read vault");
        let bookmarks_before =
            std::fs::read(dir.join("bookmarks.json")).expect("read bookmarks");

        let state = AppState::init(&dir).expect("reinit locked");
        INJECT_BACKUP_FAIL_ON_CALL.with(|cell| cell.set(2));
        let err = state
            .vault_rebuild(REBUILT_MASTER)
            .expect_err("injected bookmarks backup failure");
        INJECT_BACKUP_FAIL_ON_CALL.with(|cell| cell.set(0));
        assert_vault_code(&err, VaultErrorCode::Io);
        assert!(matches!(
            &*state.vault.lock().expect("vault slot"),
            VaultSlot::Locked
        ));
        assert!(
            backup_names(&dir, "vault.json.bak-").is_empty(),
            "刚建的 vault 备份已清理"
        );
        assert!(backup_names(&dir, "bookmarks.json.bak-").is_empty());
        assert!(tmp_entries(&dir).is_empty(), "失败不遗留 .tmp");
        assert_eq!(
            std::fs::read(dir.join("vault.json")).expect("read vault"),
            vault_before
        );
        assert_eq!(
            std::fs::read(dir.join("bookmarks.json")).expect("read bookmarks"),
            bookmarks_before
        );
        CredentialStore::open(&dir.join("vault.json"), MASTER)
            .expect("old passphrase still opens the untouched vault");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 书签文件缺失：重建成功、cleared=0、无 bookmarks 备份（不重建书签文件）。
    #[test]
    fn vault_rebuild_without_bookmarks_file_skips_cleanup() {
        let dir = temp_dir("rebuild-no-bookmarks");
        let (credential, _) = seed_vault_with_references(&dir);
        let bookmarks_path = dir.join("bookmarks.json");

        let state = AppState::init(&dir).expect("reinit locked");
        std::fs::remove_file(&bookmarks_path).expect("remove bookmarks before rebuild");
        let result = state
            .vault_rebuild(REBUILT_MASTER)
            .expect("rebuild without bookmarks");
        assert_eq!(result.cleared_bookmarks, 0);
        assert!(result.backup_bookmarks_file.is_none());
        assert!(result.backup_vault_file.is_some());
        assert!(
            backup_names(&dir, "bookmarks.json.bak-").is_empty(),
            "缺失时无书签备份"
        );
        assert!(!bookmarks_path.exists(), "重建不创建书签文件");
        assert_eq!(
            state.bookmarks.list()[0].credential_id,
            Some(credential),
            "缺失文件时跳过引用清理"
        );
        CredentialStore::open(&dir.join("vault.json"), REBUILT_MASTER)
            .expect("new vault written");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 书签损坏：在与任何写盘动作前中止；vault 与 bookmarks 字节不变、无备份。
    #[test]
    fn vault_rebuild_aborts_on_corrupt_bookmarks_without_writing() {
        let dir = temp_dir("rebuild-corrupt-bookmarks");
        seed_vault_with_references(&dir);
        let vault_before = std::fs::read(dir.join("vault.json")).expect("read vault");

        let state = AppState::init(&dir).expect("reinit locked");
        let corrupt = b"not-a-bookmarks-document".to_vec();
        std::fs::write(dir.join("bookmarks.json"), &corrupt).expect("corrupt bookmarks");
        let err = state
            .vault_rebuild(REBUILT_MASTER)
            .expect_err("corrupt bookmarks abort the rebuild");
        assert_vault_code(&err, VaultErrorCode::Corrupt);

        assert_eq!(
            std::fs::read(dir.join("vault.json")).expect("read vault"),
            vault_before,
            "vault 字节不变"
        );
        assert_eq!(
            std::fs::read(dir.join("bookmarks.json")).expect("read bookmarks"),
            corrupt,
            "书签文件字节不变"
        );
        assert!(backup_names(&dir, "vault.json.bak-").is_empty());
        assert!(backup_names(&dir, "bookmarks.json.bak-").is_empty());
        CredentialStore::open(&dir.join("vault.json"), MASTER)
            .expect("old passphrase still opens the untouched vault");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 两次重建：生成两组互不覆盖的备份（同一次重建后缀一致，跨次不同）。
    #[test]
    fn vault_rebuild_twice_generates_distinct_backups() {
        let dir = temp_dir("rebuild-twice");
        seed_vault_with_references(&dir);
        let state = AppState::init(&dir).expect("reinit locked");
        let first = state
            .vault_rebuild(REBUILT_MASTER)
            .expect("first rebuild");
        let first_vault = first.backup_vault_file.clone().expect("vault backup");
        let first_bookmarks = first.backup_bookmarks_file.clone().expect("bookmarks backup");
        drop(state);

        let state = AppState::init(&dir).expect("reinit locked for second rebuild");
        let second = state
            .vault_rebuild(SECOND_REBUILT_MASTER)
            .expect("second rebuild");
        let second_vault = second.backup_vault_file.clone().expect("vault backup");
        let second_bookmarks = second
            .backup_bookmarks_file
            .clone()
            .expect("bookmarks backup");

        assert_ne!(first_vault, second_vault, "两次重建不覆盖 vault 备份");
        assert_ne!(first_bookmarks, second_bookmarks, "两次重建不覆盖书签备份");
        assert_eq!(
            first_vault.strip_prefix("vault.json.bak-"),
            first_bookmarks.strip_prefix("bookmarks.json.bak-")
        );
        assert_eq!(
            second_vault.strip_prefix("vault.json.bak-"),
            second_bookmarks.strip_prefix("bookmarks.json.bak-")
        );
        let mut vault_backups = backup_names(&dir, "vault.json.bak-");
        vault_backups.sort();
        assert_eq!(vault_backups.len(), 2, "两次备份均保留");

        CredentialStore::open(&dir.join(&first_vault), MASTER)
            .expect("first backup keeps the original passphrase");
        CredentialStore::open(&dir.join(&second_vault), REBUILT_MASTER)
            .expect("second backup keeps the first rebuilt passphrase");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 备份后缀冲突：既有 vault 或 bookmarks 备份名都触发追加 `-<n>`，
    /// 且不覆盖既有备份内容。
    #[test]
    fn unique_backup_suffix_avoids_existing_names_without_overwrite() {
        let dir = temp_dir("backup-suffix-conflict");
        let ms = 1_700_000_000_123u128;
        let existing_vault = dir.join(format!("vault.json.bak-{ms}"));
        std::fs::write(&existing_vault, b"old-vault").expect("seed existing vault backup");
        assert_eq!(
            unique_backup_suffix(&dir, ms),
            format!("{ms}-1"),
            "vault 备份名冲突追加 -1"
        );

        let colliding_bookmarks = dir.join(format!("bookmarks.json.bak-{ms}-1"));
        std::fs::write(&colliding_bookmarks, b"old-bookmarks")
            .expect("seed colliding bookmarks backup");
        assert_eq!(
            unique_backup_suffix(&dir, ms),
            format!("{ms}-2"),
            "bookmarks 备份名冲突继续追加 -2"
        );
        assert_eq!(
            std::fs::read(&existing_vault).expect("read existing vault backup"),
            b"old-vault",
            "既有备份内容未被覆盖"
        );
        assert_eq!(
            std::fs::read(&colliding_bookmarks).expect("read colliding backup"),
            b"old-bookmarks"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 删除备份：合法普通文件可删；路径穿越/子目录/目录/非前缀/符号链接拒绝。
    #[test]
    fn vault_delete_backup_only_removes_regular_matching_files() {
        let dir = temp_dir("backup-delete");
        let state = AppState::init(&dir).expect("init");

        let valid = dir.join("vault.json.bak-legit");
        std::fs::write(&valid, b"backup").expect("seed valid backup");
        state
            .vault_delete_backup("vault.json.bak-legit")
            .expect("valid backup deleted");
        assert!(!valid.exists());

        for bad in [
            "../vault.json.bak-escape",
            "nested/vault.json.bak-child",
            "nested\\vault.json.bak-child",
            "notes.txt",
            "vault.json",
            "vault.json.bak-",
            "bookmarks.json.bak-",
            "bookmarks.json.bak-snapshot-1790000000000",
            "BOOKMARKS.JSON.BAK-SNAPSHOT-1790000000000",
            "vault.json.bak-snapshot-1790000000000",
            "VAULT.JSON.BAK-SNAPSHOT-1790000000000",
            "local_sync_index.json.bak-leave-1790000000000",
        ] {
            let err = state
                .vault_delete_backup(bad)
                .expect_err("illegal backup name rejected");
            assert_vault_code(&err, VaultErrorCode::Io);
        }

        // Phase 1b：backup_kind_for 大小写不敏感豁免 `.bak-snapshot-*` 及 `local_sync_index.json.bak-*`。
        for exempt in [
            "bookmarks.json.bak-snapshot-1790000000000",
            "BOOKMARKS.JSON.BAK-SNAPSHOT-1790000000000",
            "Bookmarks.Json.Bak-Snapshot-1790000000000-1",
            "vault.json.bak-snapshot-1790000000000",
            "VAULT.JSON.BAK-SNAPSHOT-1790000000000",
            "Vault.Json.Bak-Snapshot-1790000000000-2",
            "local_sync_index.json.bak-leave-1790000000000",
            "local_sync_index.json.bak-corrupt-1790000000000",
            "local_sync_index.json.bak-rotate-1790000000000",
            "sync_replicas.json.bak-corrupt-1790000000000",
            "lan_peers.json.bak-corrupt-1790000000000",
        ] {
            assert!(
                backup_kind_for(exempt).is_none(),
                "expected backup_kind_for({exempt}) == None"
            );
        }
        // 真实落盘的 `.bak-snapshot-*` 文件被列表排除且拒绝删除。
        for protected_name in [
            "bookmarks.json.bak-snapshot-1790000000000",
            "vault.json.bak-snapshot-1790000000000",
        ] {
            let p = dir.join(protected_name);
            std::fs::write(&p, b"keep-snapshot-bak").expect("seed snapshot backup");
            assert!(
                !state
                    .vault_list_backups()
                    .expect("list backups")
                    .iter()
                    .any(|b| b.name.eq_ignore_ascii_case(protected_name))
            );
            assert!(state.vault_delete_backup(protected_name).is_err());
            assert!(p.exists(), "protected snapshot backup must remain on disk");
        }

        let absolute = dir.join("vault.json.bak-absolute");
        std::fs::write(&absolute, b"absolute").expect("seed absolute");
        let err = state
            .vault_delete_backup(&absolute.to_string_lossy())
            .expect_err("absolute path rejected");
        assert_vault_code(&err, VaultErrorCode::Io);
        assert!(absolute.exists(), "拒绝路径穿越时不得删除目标");

        let subdir = dir.join("vault.json.bak-dir");
        std::fs::create_dir(&subdir).expect("seed directory entry");
        let err = state
            .vault_delete_backup("vault.json.bak-dir")
            .expect_err("directory rejected");
        assert_vault_code(&err, VaultErrorCode::Io);
        assert!(subdir.is_dir(), "目录不得被删除");

        // 符号链接：平台允许创建时验证拒绝；无权限时跳过该子断言。
        let target = dir.join("vault.json.bak-target");
        std::fs::write(&target, b"linked").expect("seed symlink target");
        let link = dir.join("vault.json.bak-link");
        #[cfg(windows)]
        let link_result = std::os::windows::fs::symlink_file(&target, &link);
        #[cfg(unix)]
        let link_result = std::os::unix::fs::symlink(&target, &link);
        if link_result.is_ok() {
            let err = state
                .vault_delete_backup("vault.json.bak-link")
                .expect_err("symlink rejected");
            assert_vault_code(&err, VaultErrorCode::Io);
            assert!(
                std::fs::symlink_metadata(&link).is_ok(),
                "符号链接本身不得被删除"
            );
            assert!(target.exists(), "符号链接目标不得被删除");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 列表备份：只列匹配前缀的普通文件；空目录返回空；链接/目录/非法名不出现；
    /// 顺序稳定且 modified_at_ms 降序。
    #[test]
    fn vault_list_backups_filters_regular_files_and_sorts_descending() {
        let dir = temp_dir("backup-list");
        let state = AppState::init(&dir).expect("init");
        assert!(
            state.vault_list_backups().expect("empty dir lists").is_empty(),
            "空目录返回空列表"
        );

        std::fs::write(dir.join("vault.json.bak-alpha"), b"a").expect("seed vault backup");
        std::fs::write(dir.join("bookmarks.json.bak-beta"), b"b").expect("seed bookmarks backup");
        std::fs::write(dir.join("notes.txt"), b"n").expect("seed unrelated file");
        std::fs::create_dir(dir.join("vault.json.bak-dir")).expect("seed directory");
        std::fs::create_dir(dir.join("bookmarks.json.bak-dir")).expect("seed directory");

        // 符号链接（平台允许创建时）：不跟随、不返回。
        let link_target = dir.join("link-target.txt");
        std::fs::write(&link_target, b"target").expect("seed symlink target");
        let link = dir.join("vault.json.bak-link");
        #[cfg(windows)]
        let _link_result = std::os::windows::fs::symlink_file(&link_target, &link);
        #[cfg(unix)]
        let _link_result = std::os::unix::fs::symlink(&link_target, &link);
        #[cfg(not(any(windows, unix)))]
        let _link_result: std::io::Result<()> = Err(std::io::Error::other("unsupported platform"));

        let listed = state.vault_list_backups().expect("list backups");
        assert_eq!(listed.len(), 2, "只列普通备份文件: {listed:?}");
        assert!(
            listed.iter().all(|b| b.name != "vault.json.bak-link"),
            "符号链接不出现在备份列表"
        );
        let alpha = listed
            .iter()
            .find(|b| b.name == "vault.json.bak-alpha")
            .expect("vault backup listed");
        assert!(
            matches!(alpha.kind, VaultBackupKind::Vault),
            "kind 区分 vault"
        );
        assert_eq!(
            Path::new(&alpha.path),
            dir.join("vault.json.bak-alpha"),
            "path 为数据目录下的完整路径"
        );
        let beta = listed
            .iter()
            .find(|b| b.name == "bookmarks.json.bak-beta")
            .expect("bookmarks backup listed");
        assert!(matches!(beta.kind, VaultBackupKind::Bookmarks));
        assert!(alpha.modified_at_ms > 0 && beta.modified_at_ms > 0);

        assert!(
            listed
                .windows(2)
                .all(|pair| pair[0].modified_at_ms >= pair[1].modified_at_ms),
            "按 modified_at_ms 降序: {listed:?}"
        );
        let again = state.vault_list_backups().expect("list again");
        let names: Vec<&str> = listed.iter().map(|b| b.name.as_str()).collect();
        let names_again: Vec<&str> = again.iter().map(|b| b.name.as_str()).collect();
        assert_eq!(names, names_again, "同一目录两次列表顺序稳定");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// T3-M1 反向测试：备份加密形态逐条嗅探——机器信封备份（首字节 `{`）→
    /// machine_encrypted=true；口令库备份（age 形态）→ false；空文件（嗅探
    /// 失败，UnexpectedEof）→ false；bookmarks 备份不适用，恒 false。
    #[test]
    fn vault_list_backups_reports_machine_encrypted_per_entry() {
        let dir = temp_dir("backup-list-encryption");
        let state = AppState::init(&dir).expect("init");

        // 机器信封备份：真实 DPAPI 信封字节（首字节 `{`）。
        let machine_src = dir.join("machine-src.json");
        let machine_store = CredentialStore::create_machine(&machine_src)
            .expect("create machine envelope file");
        drop(machine_store);
        std::fs::copy(&machine_src, dir.join("vault.json.bak-machine"))
            .expect("seed machine backup");

        // 口令库备份：真实 age 形态字节。
        let pass_src = dir.join("pass-src.json");
        let pass_store = CredentialStore::create(&pass_src, MASTER).expect("create passphrase vault");
        drop(pass_store);
        std::fs::copy(&pass_src, dir.join("vault.json.bak-passphrase"))
            .expect("seed passphrase backup");

        // 空文件 vault 备份：嗅探 read 失败（UnexpectedEof）→ false。
        std::fs::write(dir.join("vault.json.bak-empty"), b"").expect("seed empty backup");
        // bookmarks 备份：字段不适用，恒 false。
        std::fs::write(dir.join("bookmarks.json.bak-bookmarks"), b"bookmarks")
            .expect("seed bookmarks backup");

        let listed = state.vault_list_backups().expect("list backups");
        let encrypted_of = |name: &str| {
            listed
                .iter()
                .find(|b| b.name == name)
                .unwrap_or_else(|| panic!("{name} must be listed"))
                .machine_encrypted
        };
        assert!(
            encrypted_of("vault.json.bak-machine"),
            "机器信封备份应标记 machine_encrypted=true"
        );
        assert!(
            !encrypted_of("vault.json.bak-passphrase"),
            "口令库备份应标记 machine_encrypted=false"
        );
        assert!(
            !encrypted_of("vault.json.bak-empty"),
            "嗅探失败的空备份应按 false 呈现"
        );
        assert!(
            !encrypted_of("bookmarks.json.bak-bookmarks"),
            "bookmarks 备份不适用加密形态，恒 false"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// IPC 线上契约：重建结果字段与备份 kind 词（前端 G3 按此渲染）。
    #[test]
    fn vault_rebuild_and_backup_info_wire_contract() {
        let result = VaultRebuildResult {
            backup_vault_file: Some(String::from("vault.json.bak-1")),
            backup_bookmarks_file: None,
            cleared_bookmarks: 3,
        };
        let json = serde_json::to_value(&result).expect("serialize rebuild result");
        assert_eq!(json["backup_vault_file"], "vault.json.bak-1");
        assert!(json["backup_bookmarks_file"].is_null());
        assert_eq!(json["cleared_bookmarks"], 3);
        assert_eq!(
            json.as_object().expect("object").len(),
            3,
            "结果只含契约字段"
        );

        let info = VaultBackupInfo {
            name: String::from("bookmarks.json.bak-1"),
            path: String::from("/data/bookmarks.json.bak-1"),
            kind: VaultBackupKind::Bookmarks,
            modified_at_ms: 1234,
            machine_encrypted: false,
        };
        let json = serde_json::to_value(&info).expect("serialize backup info");
        assert_eq!(json["name"], "bookmarks.json.bak-1");
        assert_eq!(json["path"], "/data/bookmarks.json.bak-1");
        assert_eq!(json["kind"], "bookmarks");
        assert_eq!(json["modified_at_ms"], 1234);
        // T3-M1：加密形态字段逐条上报（snake_case 契约，前端按此标注）。
        assert_eq!(json["machine_encrypted"], false);
    }

    // —— F2：机器绑定凭证库（免主口令） ——

    /// 机器库升级主口令目标（≥12 字符）。
    const MACHINE_SET_MASTER: &str = "cmd-test-machine-new-master";

    /// vault_status 的 (status, key_source) 断言。
    fn expect_status(state: &AppState, status: &str, key_source: &str) {
        let snapshot = state.vault_status_snapshot();
        assert_eq!(snapshot.status, status);
        assert_eq!(snapshot.key_source, key_source);
    }

    /// 创建机器库 → 增删凭证 → 重启 → 自动解锁面：key_source 全程 machine；
    /// Some(弱口令) 仍走既有拒绝路径；创建幂等。
    #[test]
    fn vault_create_machine_roundtrip_and_status() {
        let dir = temp_dir("machine-create-status");
        let state = AppState::init(&dir).expect("init");
        expect_status(&state, "missing", "none");
        // Some(弱口令) 走既有拒绝路径（不受 None 机器路径影响）。
        let err = state.vault_create("short").expect_err("weak passphrase rejected");
        assert_eq!(err.code, VaultErrorCode::WeakPassphrase);
        state.vault_create_machine().expect("create machine vault");
        expect_status(&state, "unlocked", "machine");
        // 已解锁 → 幂等 Ok。
        state.vault_create_machine().expect("idempotent create");
        state.vault_add(sample(), None).expect("add credential");
        drop(state);

        // 重启：Locked + 嗅探信封 → machine。
        let state = AppState::init(&dir).expect("reinit");
        expect_status(&state, "locked", "machine");
        state.vault_unlock_machine().expect("machine unlock");
        expect_status(&state, "unlocked", "machine");
        assert_eq!(state.vault_list().expect("list").len(), 1, "凭证保留");
        let raw = std::fs::read(dir.join("vault.json")).expect("read vault");
        assert_eq!(raw[0], b'{', "machine vault stays a JSON envelope");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// vault_unlock_machine 门禁：Missing/Locked 口令库 → invalid_state；
    /// 损坏信封 → corrupt；已解锁 → 幂等 Ok。口令库 Locked 嗅探保持 passphrase。
    #[test]
    fn vault_unlock_machine_gates() {
        let dir = temp_dir("machine-unlock-gates");
        let state = AppState::init(&dir).expect("init");
        let err = state
            .vault_unlock_machine()
            .expect_err("missing vault must fail");
        assert_eq!(err.code, VaultErrorCode::InvalidState);
        state.vault_create_machine().expect("create machine vault");
        state.vault_unlock_machine().expect("idempotent unlock");
        drop(state);

        // 损坏信封（非法 base64）→ corrupt（文件未改动）。
        std::fs::write(
            dir.join("vault.json"),
            br#"{"format":"tktermial-vault","schema_version":2,"key_source":"dpapi","blob":"!!"}"#,
        )
        .expect("seed corrupt envelope");
        let state = AppState::init(&dir).expect("reinit");
        let err = state
            .vault_unlock_machine()
            .expect_err("corrupt envelope must fail");
        assert_eq!(err.code, VaultErrorCode::Corrupt);
        drop(state);

        // 口令库：Locked 嗅探 → passphrase；unlock_machine → invalid_state。
        let dir2 = temp_dir("machine-unlock-on-passphrase");
        let state2 = AppState::init(&dir2).expect("init 2");
        state2.vault_create(MASTER).expect("create passphrase vault");
        drop(state2);
        let state2 = AppState::init(&dir2).expect("reinit 2");
        expect_status(&state2, "locked", "passphrase");
        let err = state2
            .vault_unlock_machine()
            .expect_err("passphrase vault must not machine-unlock");
        assert_eq!(err.code, VaultErrorCode::InvalidState);
        state2.vault_unlock(MASTER).expect("passphrase unlock works");
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&dir2);
    }

    /// T3-O2 反向测试：嗅探读盘失败（vault.json 为目录，open/read 必失败）时
    /// unlock_machine 不再误报 invalid_state，而是走 open_machine 路径返回 io
    /// 语义（前端 io 文案可用）。
    #[test]
    fn vault_unlock_machine_sniff_io_reports_io() {
        let dir = temp_dir("machine-unlock-sniff-io");
        // 目录满足 `vault.json 存在`（槽位 Locked），但 File::open/read 必失败。
        std::fs::create_dir(dir.join("vault.json")).expect("seed directory as vault.json");
        let state = AppState::init(&dir).expect("init with directory as vault.json");
        expect_status(&state, "locked", "passphrase");
        let err = state
            .vault_unlock_machine()
            .expect_err("unreadable vault must surface io");
        assert_eq!(err.code, VaultErrorCode::Io);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// T2-M2 反向测试：机器信封含未知字段 → Corrupt，且消息为固定短语
    /// `vault envelope parse failed`，不回显文件中的字段名（防日志/错误注入）。
    #[test]
    fn vault_unlock_machine_envelope_unknown_field_reports_fixed_phrase() {
        let dir = temp_dir("machine-unlock-unknown-field");
        std::fs::write(
            dir.join("vault.json"),
            br#"{"format":"tktermial-vault","schema_version":2,"key_source":"dpapi","blob":"AAAA","extra_injected":1}"#,
        )
        .expect("seed envelope with unknown field");
        let state = AppState::init(&dir).expect("init");
        let err = state
            .vault_unlock_machine()
            .expect_err("unknown envelope field must fail");
        assert_eq!(err.code, VaultErrorCode::Corrupt);
        // 线上消息为固定短语（经 Display 包装），不回显文件中的字段名。
        assert!(
            err.message.contains(tk_core::credentials::ENVELOPE_PARSE_FAILED),
            "message must be the fixed envelope phrase: {}",
            err.message
        );
        assert!(
            !err.message.contains("extra_injected"),
            "message must not echo file field names: {}",
            err.message
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 设置主口令（机器 → 口令）：弱口令拒绝且仍是机器库；成功后槽位仍
    /// Unlocked、key_source 变 passphrase；重启后机器解锁不再适用、新口令可用；
    /// Locked 槽位拒绝。
    #[test]
    fn vault_set_master_upgrades_machine_vault() {
        let dir = temp_dir("machine-set-master-cmd");
        let state = AppState::init(&dir).expect("init");
        state.vault_create_machine().expect("create machine vault");
        state.vault_add(sample(), None).expect("add credential");

        // 弱口令拒绝且文件仍是机器库。
        let err = state.vault_set_master("short").expect_err("weak rejected");
        assert_eq!(err.code, VaultErrorCode::WeakPassphrase);
        expect_status(&state, "unlocked", "machine");

        // Locked 槽位拒绝（重开为 Locked 后调用）。
        drop(state);
        let state = AppState::init(&dir).expect("reinit locked");
        let err = state
            .vault_set_master(MACHINE_SET_MASTER)
            .expect_err("locked slot must fail");
        assert_eq!(err.code, VaultErrorCode::InvalidState);
        state.vault_unlock_machine().expect("machine unlock");

        // 成功转换：槽位仍 Unlocked、key_source passphrase、凭证保留。
        state.vault_set_master(MACHINE_SET_MASTER).expect("set master");
        expect_status(&state, "unlocked", "passphrase");
        assert_eq!(state.vault_list().expect("list").len(), 1, "凭证保留");
        drop(state);

        // 重启：格式为口令库——机器解锁不再适用（invalid_state），新口令可开。
        let state = AppState::init(&dir).expect("reinit after conversion");
        expect_status(&state, "locked", "passphrase");
        let err = state
            .vault_unlock_machine()
            .expect_err("machine unlock no longer applies");
        assert_eq!(err.code, VaultErrorCode::InvalidState);
        state.vault_unlock(MACHINE_SET_MASTER).expect("new passphrase unlocks");
        assert_eq!(state.vault_list().expect("list").len(), 1);
        let raw = std::fs::read(dir.join("vault.json")).expect("read vault");
        assert_ne!(raw[0], b'{', "converted vault is an age file");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 移除主口令（口令 → 机器）：口令错误拒绝且文件未变；成功后 key_source
    /// 变 machine；重启后免口令直达、文件为信封。
    #[test]
    fn vault_remove_master_downgrades_to_machine_vault() {
        let dir = temp_dir("remove-master-cmd");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create passphrase vault");
        state.vault_add(sample(), None).expect("add credential");

        // 口令错误：拒绝且文件未变（仍可用旧口令解锁）。
        let before = std::fs::read(dir.join("vault.json")).expect("read before");
        let err = state
            .vault_remove_master("totally-wrong")
            .expect_err("wrong current passphrase");
        assert_eq!(err.code, VaultErrorCode::BadPassphrase);
        assert_eq!(
            std::fs::read(dir.join("vault.json")).expect("read after"),
            before,
            "失败不落盘"
        );

        // 成功：key_source 变 machine，槽位仍 Unlocked。
        state.vault_remove_master(MASTER).expect("remove master");
        expect_status(&state, "unlocked", "machine");
        assert_eq!(state.vault_list().expect("list").len(), 1);
        drop(state);

        // 重启：免口令直达；文件为信封。
        let state = AppState::init(&dir).expect("reinit");
        expect_status(&state, "locked", "machine");
        state.vault_unlock_machine().expect("machine unlock after removal");
        assert_eq!(state.vault_list().expect("list").len(), 1);
        let raw = std::fs::read(dir.join("vault.json")).expect("read vault");
        assert_eq!(raw[0], b'{');
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 转换命令的状态门禁：口令库不可 set_master；机器库不可 remove_master /
    /// change_master（均 invalid_state，不写盘）。
    #[test]
    fn vault_master_conversion_state_gates() {
        // 口令库（解锁）：vault_set_master → invalid_state。
        let dir = temp_dir("conversion-gates-passphrase");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create passphrase vault");
        let err = state
            .vault_set_master(MACHINE_SET_MASTER)
            .expect_err("set_master on passphrase vault");
        assert_eq!(err.code, VaultErrorCode::InvalidState);
        expect_status(&state, "unlocked", "passphrase");
        drop(state);

        // 机器库（解锁）：vault_remove_master / vault_change_master → invalid_state。
        let dir2 = temp_dir("conversion-gates-machine");
        let state2 = AppState::init(&dir2).expect("init 2");
        state2.vault_create_machine().expect("create machine vault");
        let err = state2
            .vault_remove_master(MASTER)
            .expect_err("remove_master on machine vault");
        assert_eq!(err.code, VaultErrorCode::InvalidState);
        let err = state2
            .vault_change_master(MASTER, MACHINE_SET_MASTER)
            .expect_err("change_master on machine vault");
        assert_eq!(err.code, VaultErrorCode::InvalidState);
        expect_status(&state2, "unlocked", "machine");
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&dir2);
    }

    /// 移除主口令的失败限速：连续 5 次口令错误后 60 秒锁定（专用 throttled 码，
    /// T3-M2）；文件未变，重新解锁可用旧口令（清零限速）。
    #[test]
    fn vault_remove_master_throttles_repeated_wrong_password() {
        let dir = temp_dir("remove-master-throttle");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create passphrase vault");
        for attempt in 1..=5 {
            let err = state
                .vault_remove_master("wrong-passphrase")
                .expect_err("wrong password");
            assert_eq!(err.code, VaultErrorCode::BadPassphrase, "attempt {attempt}");
        }
        let err = state
            .vault_remove_master(MASTER)
            .expect_err("locked out after 5 failures");
        assert_eq!(err.code, VaultErrorCode::Throttled);
        assert!(
            err.message.contains("try again"),
            "throttle message must hint retry later: {}",
            err.message
        );
        drop(state);

        // 文件未变：旧口令仍可解锁（解锁清零限速）。
        let state = AppState::init(&dir).expect("reinit");
        state.vault_unlock(MASTER).expect("old passphrase still unlocks");
        expect_status(&state, "unlocked", "passphrase");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 重建为机器格式：备份原样复制（口令库字节、旧口令可开）；新库为信封、
    /// 免口令解锁、书签引用解除；newPassword 参数被忽略（弱口令值也忽略）。
    #[test]
    fn vault_rebuild_machine_format_backs_up_and_unlocks() {
        let dir = temp_dir("rebuild-machine");
        seed_vault_with_references(&dir);
        let vault_before = std::fs::read(dir.join("vault.json")).expect("read seed vault");

        let state = AppState::init(&dir).expect("reinit locked");
        // newPassword 传弱口令值 + create_machine=true：参数被忽略，按机器格式重建。
        let result = state
            .vault_rebuild_with_format(Some("short"), true)
            .expect("rebuild to machine vault");
        let vault_backup = result.backup_vault_file.expect("vault backup name");
        assert_eq!(result.cleared_bookmarks, 2, "引用解除计数");

        // 备份是原文件字节副本（口令库形态），旧口令可开。
        assert_eq!(
            std::fs::read(dir.join(&vault_backup)).expect("read vault backup"),
            vault_before,
            "vault 备份为原文件副本"
        );
        let old_store = CredentialStore::open(&dir.join(&vault_backup), MASTER)
            .expect("backup opens with the old passphrase");
        assert_eq!(old_store.all().len(), 1, "旧凭证保留在备份中");

        // 新库为机器信封：免口令解锁、空库、引用已解除。
        let raw = std::fs::read(dir.join("vault.json")).expect("read new vault");
        assert_eq!(raw[0], b'{', "rebuild with create_machine writes an envelope");
        expect_status(&state, "unlocked", "machine");
        assert!(state.vault_list().expect("list").is_empty());
        assert!(
            state
                .bookmarks
                .list()
                .iter()
                .all(|b| b.credential_id.is_none()),
            "书签引用全部解除"
        );
        drop(state);

        // 重启：机器格式直达。
        let reopened = AppState::init(&dir).expect("reinit after rebuild");
        expect_status(&reopened, "locked", "machine");
        reopened.vault_unlock_machine().expect("machine unlock after rebuild");
        assert!(reopened.vault_list().expect("list").is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 机器库重建为机器格式：备份保持信封形态且本机可解（旧凭证保留）；
    /// 口令格式重建缺口令参数 → weak_passphrase 且不创建备份。
    #[test]
    fn vault_rebuild_machine_backup_restorable_and_missing_passphrase_rejected() {
        let dir = temp_dir("rebuild-machine-backup");
        let state = AppState::init(&dir).expect("init");
        state.vault_create_machine().expect("create machine vault");
        state.vault_add(sample(), None).expect("add credential");
        drop(state);
        let state = AppState::init(&dir).expect("reinit locked");
        let result = state
            .vault_rebuild_with_format(None, true)
            .expect("rebuild machine → machine");
        let backup = dir.join(result.backup_vault_file.expect("backup name"));
        // 备份保持信封形态且本机可解（DPAPI 同机同账户）。
        let raw = std::fs::read(&backup).expect("read backup");
        assert_eq!(raw[0], b'{', "machine vault backup stays an envelope");
        let restored = CredentialStore::open_machine(&backup)
            .expect("backup restorable via DPAPI on this machine");
        assert_eq!(restored.all().len(), 1, "旧凭证保留在备份中");
        let _ = std::fs::remove_dir_all(&dir);

        // 口令格式重建缺口令参数：weak_passphrase，先于槽位判定（不创建备份）。
        let dir2 = temp_dir("rebuild-missing-passphrase");
        seed_vault_with_references(&dir2);
        let state2 = AppState::init(&dir2).expect("reinit locked 2");
        let err = state2
            .vault_rebuild_with_format(None, false)
            .expect_err("passphrase rebuild without passphrase must fail");
        assert_eq!(err.code, VaultErrorCode::WeakPassphrase);
        assert!(
            backup_names(&dir2, "vault.json.bak-").is_empty(),
            "拒绝时不创建备份"
        );
        let _ = std::fs::remove_dir_all(&dir2);
    }

    // —— SEC-1 Task 1：R27–R28（全写路径强制备份、消除镜像与轮换归一） ——

    fn sec1_backup_names(dir: &std::path::Path) -> Vec<String> {
        backup_names(dir, "vault.json.bak-sec1-")
    }

    /// R27: 命令层全路径强制备份——
    /// 1) `vault_migrate_legacy`（`legacy_vault_doc` 保留原始版本 1）备份 v1、写 v2、
    ///    内存 `loaded_schema_version=2` / `upgrade_pending=false`，二次保存不双备份；
    /// 2) `vault_migrate_legacy` 备份失败中止且 v1 原字节不变；
    /// 3) `vault_change_master`（v1 库）走 `ensure_v2_upgrade_backup` 并写 v2；
    /// 4) 共享凭证保存（v1 库）触发 `ensure_v2_upgrade_backup` 并写 v2；
    /// 5) `vault_rebuild_with_format` 不产生 `bak-sec1-*` 双备份。
    #[test]
    fn r27_command_layer_mandatory_v2_upgrade_backups() {
        // 1) vault_migrate_legacy: 备份 + 写 v2 + 内存 version=2 + 不二次备份。
        let dir = temp_dir("r27-migrate");
        let path = dir.join("vault.json");
        let cred_id = uuid::Uuid::new_v4();
        let owner = uuid::Uuid::new_v4();
        write_age_vault(
            &path,
            "",
            &serde_json::json!({
                "schema_version": 1,
                "credentials": [{
                    "id": cred_id,
                    "name": "legacy-v1",
                    "kind": { "Password": { "secret": [1, 2, 3] } }
                }],
                "host_bindings": { cred_id.to_string(): owner.to_string() }
            }),
        );
        let original_v1 = std::fs::read(&path).expect("read original v1");

        // 验证 legacy_vault_doc 在覆写 schema_version=3 前保留原始版本 1。
        let (doc, orig_ver) = legacy_vault_doc(&path)
            .expect("legacy check")
            .expect("must detect legacy v1");
        assert_eq!(orig_ver, 1, "original_schema_version must remain 1");
        assert_eq!(doc.schema_version, VAULT_SCHEMA_VERSION);
        assert!(doc.host_owned.contains(&cred_id));

        let state = AppState::init(&dir).expect("init");
        state
            .vault_migrate_legacy(NEW_MASTER)
            .expect("migrate legacy v1");
        let backups = sec1_backup_names(&dir);
        assert_eq!(backups.len(), 1, "migrate must create one bak-sec1-* backup");
        assert_eq!(
            std::fs::read(dir.join(&backups[0])).expect("read backup"),
            original_v1,
            "backup must match original v1 bytes"
        );
        let migrated_doc = decrypt_vault_doc(&path, NEW_MASTER).expect("decrypt migrated");
        assert_eq!(
            migrated_doc.schema_version, VAULT_SCHEMA_VERSION,
            "migrated disk doc must be v3"
        );
        assert!(migrated_doc.host_owned.contains(&cred_id));
        {
            let slot = state.vault.lock().expect("slot");
            let VaultSlot::Unlocked { store, .. } = &*slot else {
                panic!("must be unlocked after migrate");
            };
            assert_eq!(store.loaded_schema_version(), VAULT_SCHEMA_VERSION);
            assert!(!store.upgrade_pending());
        }
        // 后续保存不得生成第二份 bak-sec1-*。
        state.vault_add(sample(), None).expect("add after migrate");
        assert_eq!(sec1_backup_names(&dir).len(), 1, "no duplicate sec1 backup");
        let _ = std::fs::remove_dir_all(&dir);

        // 2) vault_migrate_legacy 备份失败：中止且 v1 原字节不变。
        let fail_dir = temp_dir("r27-migrate-backup-fail");
        let fail_path = fail_dir.join("vault.json");
        write_age_vault(
            &fail_path,
            "",
            &serde_json::json!({ "schema_version": 1, "credentials": [] }),
        );
        let fail_original = std::fs::read(&fail_path).expect("read original");
        let fail_state = AppState::init(&fail_dir).expect("init fail state");
        INJECT_BACKUP_FAIL_ON_CALL.with(|cell| cell.set(1));
        let err = fail_state
            .vault_migrate_legacy(NEW_MASTER)
            .expect_err("backup failure must abort migration");
        INJECT_BACKUP_FAIL_ON_CALL.with(|cell| cell.set(0));
        assert_eq!(err.code, VaultErrorCode::Io);
        assert_eq!(
            std::fs::read(&fail_path).expect("read after"),
            fail_original,
            "v1 file must remain untouched"
        );
        assert!(sec1_backup_names(&fail_dir).is_empty());
        assert!(matches!(
            *fail_state.vault.lock().expect("slot"),
            VaultSlot::Locked
        ));
        let _ = std::fs::remove_dir_all(&fail_dir);

        // 3) vault_change_master on v1 vault triggers bak-sec1-* and writes v3.
        let cm_dir = temp_dir("r27-change-master-v1");
        let cm_path = cm_dir.join("vault.json");
        let cm_cred_id = uuid::Uuid::new_v4();
        let cm_owner = uuid::Uuid::new_v4();
        write_age_vault(
            &cm_path,
            MASTER,
            &serde_json::json!({
                "schema_version": 1,
                "credentials": [{
                    "id": cm_cred_id,
                    "name": "cm-v1",
                    "kind": { "Password": { "secret": [4, 5, 6] } }
                }],
                "host_bindings": { cm_cred_id.to_string(): cm_owner.to_string() }
            }),
        );
        let cm_original = std::fs::read(&cm_path).expect("read v1");
        let cm_state = AppState::init(&cm_dir).expect("init cm");
        cm_state.vault_unlock(MASTER).expect("unlock v1");
        cm_state
            .vault_change_master(MASTER, NEW_MASTER)
            .expect("change master upgrades v1");
        let cm_backups = sec1_backup_names(&cm_dir);
        assert_eq!(cm_backups.len(), 1);
        assert_eq!(
            std::fs::read(cm_dir.join(&cm_backups[0])).expect("read cm backup"),
            cm_original
        );
        let cm_doc = decrypt_vault_doc(&cm_path, NEW_MASTER).expect("decrypt cm v3");
        assert_eq!(cm_doc.schema_version, VAULT_SCHEMA_VERSION);
        assert!(cm_doc.host_owned.contains(&cm_cred_id));
        let _ = std::fs::remove_dir_all(&cm_dir);

        // 4) 共享凭证保存（v1 库）触发强制备份并升级为 v3。
        let shared_dir = temp_dir("r27-shared-save-v1");
        let shared_path = shared_dir.join("vault.json");
        write_age_vault(
            &shared_path,
            MASTER,
            &serde_json::json!({ "schema_version": 1, "credentials": [] }),
        );
        let shared_state = AppState::init(&shared_dir).expect("init shared");
        shared_state.vault_unlock(MASTER).expect("unlock v1");
        shared_state.vault_add(sample(), None).expect("add shared");
        assert_eq!(sec1_backup_names(&shared_dir).len(), 1);
        assert_eq!(
            decrypt_vault_doc(&shared_path, MASTER).expect("decrypt").schema_version,
            VAULT_SCHEMA_VERSION
        );
        let _ = std::fs::remove_dir_all(&shared_dir);

        // 5) vault_rebuild 不产生 bak-sec1-* 双备份。
        let rb_dir = temp_dir("r27-rebuild-no-double-backup");
        seed_vault_with_references(&rb_dir);
        let rb_state = AppState::init(&rb_dir).expect("init rb");
        let res = rb_state
            .vault_rebuild_with_format(Some(NEW_MASTER), false)
            .expect("rebuild");
        assert!(res.backup_vault_file.is_some());
        assert!(
            sec1_backup_names(&rb_dir).is_empty(),
            "rebuild must not create a second bak-sec1-* backup"
        );
        let _ = std::fs::remove_dir_all(&rb_dir);
    }

    /// R28: 外部改写目标/状态/marker 判定不一致；`vault_migrate_legacy`/`vault_change_master`
    /// 执行并集归一并保留绑定；`legacy_vault_doc` 校验 `host_owned` 缺省或为数组。
    #[test]
    fn r28_disk_consistency_union_normalization_and_legacy_host_owned_check() {
        // 1) 磁盘 target / state / confirmed_at / marker 被外部改写即判定不一致。
        let dir = temp_dir("r28-external-tamper");
        let path = dir.join("vault.json");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create");
        let cred = sample();
        let cred_id = cred.id;
        let owner = uuid::Uuid::new_v4();
        let target = tk_core::credentials::CredentialTarget {
            host: String::from("10.0.0.8"),
            port: 22,
            username: String::from("ops"),
        };
        {
            let mut slot = state.vault.lock().expect("slot");
            let VaultSlot::Unlocked { store, index } = &mut *slot else {
                panic!("unlocked");
            };
            store
                .add_host_owned(cred.clone(), owner, target.clone(), Some(100))
                .expect("add host-owned");
            index.push(cred);
            store.save().expect("save v2");
        }

        // 改写目标。
        let mut tampered_target = serde_json::json!({
            "schema_version": 2,
            "credentials": [decrypt_vault_doc(&path, MASTER).unwrap().credentials[0]],
            "host_owned": [cred_id],
            "host_bindings": {
                cred_id.to_string(): {
                    "owner_bookmark_id": owner,
                    "state": "confirmed",
                    "target": { "host": "evil.example", "port": 22, "username": "ops" },
                    "confirmed_at_unix_ms": 100
                }
            }
        });
        write_age_vault(&path, MASTER, &tampered_target);
        let err = state
            .vault_change_master(MASTER, NEW_MASTER)
            .expect_err("tampered target must be rejected");
        assert_vault_code(&err, VaultErrorCode::InvalidState);

        // 改写状态。
        tampered_target["host_bindings"][cred_id.to_string()] = serde_json::json!({
            "owner_bookmark_id": owner,
            "state": "legacy_unconfirmed"
        });
        write_age_vault(&path, MASTER, &tampered_target);
        let err = state
            .vault_change_master(MASTER, NEW_MASTER)
            .expect_err("tampered state must be rejected");
        assert_vault_code(&err, VaultErrorCode::InvalidState);

        // 改写 marker（多出 marker-only）。
        let mut tampered_marker = serde_json::json!({
            "schema_version": 2,
            "credentials": [decrypt_vault_doc(&path, MASTER).unwrap().credentials[0]],
            "host_owned": [cred_id, uuid::Uuid::new_v4()],
            "host_bindings": {
                cred_id.to_string(): {
                    "owner_bookmark_id": owner,
                    "state": "confirmed",
                    "target": target,
                    "confirmed_at_unix_ms": 100
                }
            }
        });
        write_age_vault(&path, MASTER, &tampered_marker);
        let err = state
            .vault_change_master(MASTER, NEW_MASTER)
            .expect_err("tampered marker must be rejected");
        assert_vault_code(&err, VaultErrorCode::InvalidState);

        // 恢复合法磁盘但只留 binding（binding-only）：归一化补 marker 后 change_master 成功。
        tampered_marker["host_owned"] = serde_json::json!([]);
        write_age_vault(&path, MASTER, &tampered_marker);
        state
            .vault_change_master(MASTER, NEW_MASTER)
            .expect("binding-only normalizes to match memory");
        let after = decrypt_vault_doc(&path, NEW_MASTER).expect("decrypt after");
        assert!(after.host_owned.contains(&cred_id));
        let _ = std::fs::remove_dir_all(&dir);

        // 2) legacy_vault_doc 校验 host_owned 缺省或为数组。
        let bad_dir = temp_dir("r28-legacy-host-owned");
        let bad_path = bad_dir.join("vault.json");
        write_age_vault(
            &bad_path,
            "",
            &serde_json::json!({ "credentials": [], "host_owned": {} }),
        );
        let orig_bad = std::fs::read(&bad_path).expect("read bad");
        assert!(
            legacy_vault_doc(&bad_path).expect("non-array host_owned").is_none(),
            "host_owned object must not be treated as legacy vault"
        );
        assert_eq!(std::fs::read(&bad_path).expect("read after"), orig_bad);

        write_age_vault(
            &bad_path,
            "",
            &serde_json::json!({ "credentials": [], "host_owned": [] }),
        );
        assert!(
            legacy_vault_doc(&bad_path).expect("array host_owned").is_some(),
            "host_owned array must be accepted"
        );
        let _ = std::fs::remove_dir_all(&bad_dir);

        // 3) vault_migrate_legacy 对 binding-only（v1 裸 UUID）与 marker-only（missing）
        // 执行并集归一并保留标记。
        let mig_dir = temp_dir("r28-migrate-union");
        let mig_path = mig_dir.join("vault.json");
        let binding_only_id = uuid::Uuid::new_v4();
        let binding_only_owner = uuid::Uuid::new_v4();
        let marker_only_id = uuid::Uuid::new_v4();
        write_age_vault(
            &mig_path,
            "",
            &serde_json::json!({
                "schema_version": 2,
                "credentials": [
                    {
                        "id": binding_only_id,
                        "name": "bo",
                        "kind": { "Password": { "secret": [1, 2] } }
                    },
                    {
                        "id": marker_only_id,
                        "name": "mo",
                        "kind": { "Password": { "secret": [3, 4] } }
                    }
                ],
                "host_owned": [marker_only_id],
                "host_bindings": {
                    binding_only_id.to_string(): {
                        "owner_bookmark_id": binding_only_owner,
                        "state": "legacy_unconfirmed"
                    }
                }
            }),
        );
        let mig_state = AppState::init(&mig_dir).expect("init mig");
        mig_state
            .vault_migrate_legacy(NEW_MASTER)
            .expect("migrate preserves union markers");
        let migrated = decrypt_vault_doc(&mig_path, NEW_MASTER).expect("decrypt migrated");
        assert!(
            migrated.host_owned.contains(&binding_only_id),
            "binding-only must gain marker via union"
        );
        assert!(
            migrated.host_owned.contains(&marker_only_id),
            "marker-only must be preserved"
        );
        assert!(!migrated.host_bindings.contains_key(&marker_only_id));
        assert_eq!(
            migrated.host_bindings[&binding_only_id].owner_bookmark_id,
            binding_only_owner
        );
        let list = mig_state.vault_list().expect("list after union migrate");
        assert_eq!(
            list.iter().find(|c| c.id == marker_only_id).expect("mo").scope,
            "host",
            "marker-only must not degrade to shared"
        );
        let _ = std::fs::remove_dir_all(&mig_dir);
    }

    /// Important 1 回归：`vault_cleanup_orphan_host_bindings` 在 `restore_document`
    /// 本身失败时必须锁回 `VaultSlot::Locked` 并清空 `service`（fail closed）。
    #[test]
    fn cleanup_orphan_restore_failure_locks_vault_and_clears_service() {
        let dir = temp_dir("orphan-restore-fail");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");
        let (owner_id, credential_id) = host_fixture(&state, "orphan-host");
        state.bookmarks.delete(owner_id).expect("delete owner bookmark");

        // 制造不自洽内存快照（重复 id）：save 失败后 restore_document 必失败。
        {
            let slot = state.vault.lock().expect("vault slot");
            let VaultSlot::Unlocked { store, .. } = &*slot else {
                panic!("vault must be unlocked");
            };
            store
                .add(Credential {
                    id: credential_id,
                    name: String::from("dup-id"),
                    kind: CredentialKind::Password {
                        secret: zeroize::Zeroizing::new(b"dup".to_vec()),
                    },
                    totp: None,
                })
                .expect("seed duplicate id");
        }

        let vault_path = dir.join("vault.json");
        std::fs::remove_file(&vault_path).expect("remove vault file");
        std::fs::create_dir(&vault_path).expect("block vault path");

        let err = state
            .vault_cleanup_orphan_host_bindings_with(|| Ok(None))
            .expect_err("save and restore must both fail");
        assert!(err.to_string().contains("rollback failed"), "got {err}");
        assert!(err.to_string().contains("re-unlock"), "got {err}");
        assert!(
            matches!(*state.vault.lock().expect("vault slot"), VaultSlot::Locked),
            "restore failure must lock vault slot"
        );
        assert!(state.service().is_none(), "service must be cleared");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // —— SEC-1 Task 2: R10–R13, R22–R26, R29, VaultStatus/CredentialSummary, F-11 ——

    fn sample_target(host: &str, port: u16, username: &str) -> CredentialTarget {
        CredentialTarget {
            host: String::from(host),
            port,
            username: String::from(username),
        }
    }

    fn write_encrypted_json_vault(path: &Path, master: &str, payload: &serde_json::Value) {
        let plaintext = serde_json::to_vec(payload).expect("serialize payload");
        let encryptor = age::Encryptor::with_user_passphrase(SecretString::from(master.to_owned()));
        let mut out = Vec::new();
        let mut writer = encryptor.wrap_output(&mut out).expect("wrap output");
        std::io::Write::write_all(&mut writer, &plaintext).expect("write plaintext");
        writer.finish().expect("finish encrypt");
        std::fs::write(path, out).expect("write vault");
    }

    /// R10/R11/R12/R13/R24/R25: `upsert_bookmark_validated` 全分支（§8.4 / F-10）。
    #[test]
    fn r10_r11_r12_r13_r24_r25_upsert_guard_and_tunnels_round_trip() {
        let dir = temp_dir("sec1-upsert-guard");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");

        let (owner_id, cred_id) = host_fixture(&state, "prod");
        let mut owner_bm = state
            .bookmarks
            .list()
            .into_iter()
            .find(|b| b.id == owner_id)
            .expect("owner bm");

        // R24: tunnels 非空往返不丢。
        let tunnel = tk_core::model::TunnelRule {
            id: uuid::Uuid::new_v4(),
            kind: tk_core::model::TunnelKind::Local,
            bind_host: String::from("127.0.0.1"),
            bind_port: 8080,
            target_host: String::from("10.0.0.8"),
            target_port: 80,
            enabled: false,
        };
        owner_bm.tunnels = vec![tunnel.clone()];
        state
            .upsert_bookmark_validated(owner_bm.clone())
            .expect("same-target confirmed upsert with tunnels allowed");
        let reloaded = state
            .bookmarks
            .list()
            .into_iter()
            .find(|b| b.id == owner_id)
            .expect("reloaded");
        assert_eq!(reloaded.tunnels, vec![tunnel.clone()]);

        // R10: Confirmed 改目标 → target_change_requires_confirmation:，书签不变。
        let mut moved = owner_bm.clone();
        moved.host = String::from("10.0.0.99");
        let err = state
            .upsert_bookmark_validated(moved)
            .expect_err("target change must require confirmation");
        assert!(
            err.to_string()
                .starts_with("target_change_requires_confirmation:"),
            "got {err}"
        );
        assert_eq!(
            state
                .bookmarks
                .list()
                .into_iter()
                .find(|b| b.id == owner_id)
                .unwrap()
                .host,
            "10.0.0.8"
        );

        // R11: 尝试“解绑→改目标→重绑”：普通 upsert 改目标或重绑到已改目标均被拒绝。
        let mut unlinked = owner_bm.clone();
        unlinked.credential_id = None;
        unlinked.host = String::from("10.0.0.99");
        state
            .upsert_bookmark_validated(unlinked.clone())
            .expect("R12 switching away and changing target is allowed");
        let after_switch = state
            .bookmarks
            .list()
            .into_iter()
            .find(|b| b.id == owner_id)
            .unwrap();
        assert_eq!(after_switch.credential_id, None);
        assert_eq!(after_switch.host, "10.0.0.99");
        assert_eq!(after_switch.tunnels, vec![tunnel.clone()]);

        let mut rebound = after_switch.clone();
        rebound.credential_id = Some(cred_id);
        let err = state
            .upsert_bookmark_validated(rebound)
            .expect_err("R11 rebind to changed target must be rejected");
        assert!(
            err.to_string()
                .starts_with("target_change_requires_confirmation:"),
            "got {err}"
        );

        // R13 (F-10): LegacyUnconfirmed 同目标保存与轻量元数据（favorite/name）均 fail closed。
        let legacy_cred = state.vault_add(sample(), None).expect("add legacy seed");
        let legacy_bm = bookmark_with(Some(legacy_cred), "legacy-host");
        state.bookmarks.upsert(legacy_bm.clone()).expect("seed legacy bm");
        {
            let slot = state.vault.lock().expect("vault slot");
            let VaultSlot::Unlocked { store, .. } = &*slot else {
                panic!("unlocked");
            };
            store
                .bind_owner_legacy(legacy_cred, legacy_bm.id)
                .expect("seed legacy binding");
            store.save().expect("save legacy binding");
        }
        let converted = state
            .vault_list()
            .expect("list")
            .into_iter()
            .find(|c| c.id == legacy_cred)
            .expect("legacy summary");
        assert_eq!(converted.scope, "host");
        assert_eq!(converted.binding_state, Some("legacy_unconfirmed"));
        assert_eq!(converted.bound_target, None);

        // 同目标保存
        let err = state
            .upsert_bookmark_validated(legacy_bm.clone())
            .expect_err("R13 legacy same-target upsert must fail");
        assert!(
            err.to_string().starts_with("credential_binding_unconfirmed:"),
            "got {err}"
        );
        // 仅改 favorite
        let mut fav = legacy_bm.clone();
        fav.favorite = true;
        let err = state
            .upsert_bookmark_validated(fav)
            .expect_err("R13 favorite-only upsert on legacy must fail");
        assert!(
            err.to_string().starts_with("credential_binding_unconfirmed:"),
            "got {err}"
        );
        // 仅改 name
        let mut renamed = legacy_bm.clone();
        renamed.name = String::from("legacy-renamed");
        let err = state
            .upsert_bookmark_validated(renamed)
            .expect_err("R13 name-only upsert on legacy must fail");
        assert!(
            err.to_string().starts_with("credential_binding_unconfirmed:"),
            "got {err}"
        );
        let kept = state
            .bookmarks
            .list()
            .into_iter()
            .find(|b| b.id == legacy_bm.id)
            .unwrap();
        assert!(!kept.favorite && kept.name == "legacy-host");

        // R25: 引用 marker-only 凭证 → credential_binding_missing:，书签不写。
        let missing_cred = state.vault_add(sample(), None).expect("add missing seed");
        {
            let slot = state.vault.lock().expect("vault slot");
            let VaultSlot::Unlocked { store, .. } = &*slot else {
                panic!("unlocked");
            };
            let (creds, bindings, mut owned) = store.document_snapshot();
            owned.insert(missing_cred);
            store
                .restore_document(creds, bindings, owned)
                .expect("add marker-only");
            store.save().expect("save marker-only");
        }
        let missing_bm = bookmark_with(Some(missing_cred), "missing-host");
        let err = state
            .upsert_bookmark_validated(missing_bm.clone())
            .expect_err("R25 marker-only upsert must fail");
        assert!(
            err.to_string().starts_with("credential_binding_missing:"),
            "got {err}"
        );
        assert!(
            state
                .bookmarks
                .list()
                .iter()
                .all(|b| b.id != missing_bm.id)
        );
        // Vault list must report missing as scope="host", binding_state="missing" (not shared).
        let list = state.vault_list().expect("list");
        let missing_summary = list.iter().find(|c| c.id == missing_cred).expect("missing");
        assert_eq!(missing_summary.scope, "host");
        assert_eq!(missing_summary.binding_state, Some("missing"));
        assert_eq!(missing_summary.owner_bookmark_id, None);
        assert_eq!(missing_summary.bound_target, None);

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// R22: `validate_credential_owner_target` / `vault_add` 校验 owner ↔ target 与非法目标。
    #[test]
    fn r22_credentials_add_validates_owner_and_target() {
        let owner = uuid::Uuid::new_v4();
        let valid = sample_target("10.0.0.8", 22, "ops");
        assert!(validate_credential_owner_target(None, None).unwrap().is_none());
        assert_eq!(
            validate_credential_owner_target(Some(owner), Some(valid.clone())).unwrap(),
            Some((owner, valid.clone()))
        );
        let err = validate_credential_owner_target(Some(owner), None)
            .expect_err("host-owned without target must fail");
        assert!(err.to_string().contains("target_required"), "got {err}");
        let err = validate_credential_owner_target(None, Some(valid))
            .expect_err("shared with target must fail");
        assert!(err.to_string().contains("shared"), "got {err}");
        let bad = sample_target("10.0.0.8", 0, "ops");
        assert!(validate_credential_owner_target(Some(owner), Some(bad.clone())).is_err());

        let dir = temp_dir("sec1-r22-add");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");
        let err = state
            .vault_add(sample(), Some((owner, bad)))
            .expect_err("invalid target must reject vault_add");
        assert!(!err.to_string().contains("10.0.0.8"));
        assert!(state.vault_list().expect("list").is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// R23 (F-7): 6 条写路径保存失败均完整恢复 `credentials + host_bindings + host_owned`。
    #[tokio::test]
    async fn r23_all_write_paths_rollback_full_document_snapshot() {
        let dir = temp_dir("sec1-r23-rollback");
        let fake = crate::native_confirm::FakeConfirmation::fixed(
            TargetConfirmationOutcome::Accepted,
        );
        let state = AppState::init_with_confirmation(
            &dir,
            Arc::new(ConfirmationService::new(fake)),
        )
        .expect("init");
        state.vault_create(MASTER).expect("create vault");

        let (owner_id, owned_id) = host_fixture(&state, "owned");
        let shared_id = state.vault_add(sample(), None).expect("add shared");
        let marker_only_id = state.vault_add(sample(), None).expect("add marker-only");
        let orphan_owner = uuid::Uuid::new_v4();
        let orphan_id = state
            .vault_add(
                sample(),
                Some((orphan_owner, sample_target("10.0.0.20", 22, "ops"))),
            )
            .expect("add orphan");
        let convert_id = state.vault_add(sample(), None).expect("add convert");
        let convert_bm = bookmark_with(Some(convert_id), "convert-host");
        state.bookmarks.upsert(convert_bm.clone()).expect("convert bm");

        // Mark `marker_only_id` with host_owned marker only.
        {
            let slot = state.vault.lock().expect("vault slot");
            let VaultSlot::Unlocked { store, .. } = &*slot else {
                panic!("unlocked");
            };
            let (c, b, mut o) = store.document_snapshot();
            o.insert(marker_only_id);
            store.restore_document(c, b, o).expect("set marker-only");
            store.save().expect("save");
        }

        let snapshot_now = |state: &AppState| {
            let slot = state.vault.lock().expect("vault slot");
            let VaultSlot::Unlocked { store, index } = &*slot else {
                panic!("unlocked");
            };
            (store.document_snapshot(), index.clone())
        };
        let (before_doc, before_index) = snapshot_now(&state);

        // Block vault.json to force save failure on every write path.
        let vault_path = dir.join("vault.json");
        std::fs::remove_file(&vault_path).expect("remove vault");
        std::fs::create_dir(&vault_path).expect("block vault");

        let assert_unchanged = |label: &str| {
            let (after_doc, after_index) = snapshot_now(&state);
            assert_eq!(
                serde_json::to_vec(&after_doc.0).unwrap(),
                serde_json::to_vec(&before_doc.0).unwrap(),
                "{label}: credentials restored"
            );
            assert_eq!(after_doc.1, before_doc.1, "{label}: host_bindings restored");
            assert_eq!(after_doc.2, before_doc.2, "{label}: host_owned restored");
            assert_eq!(
                serde_json::to_vec(&after_index).unwrap(),
                serde_json::to_vec(&before_index).unwrap(),
                "{label}: index restored"
            );
        };

        // 1. vault_add (host-owned)
        assert!(
            state
                .vault_add(
                    sample(),
                    Some((uuid::Uuid::new_v4(), sample_target("10.0.0.50", 22, "ops")))
                )
                .is_err()
        );
        assert_unchanged("vault_add");

        // 2. vault_update
        assert!(
            state
                .vault_update(owned_id, String::from("new-name"), None, false, TotpUpdate::Keep)
                .is_err()
        );
        assert_unchanged("vault_update");

        // 3. delete_credential_locked (via vault_delete on unreferenced shared)
        assert!(state.vault_delete(shared_id).is_err());
        assert_unchanged("delete_credential_locked");

        // 4. vault_delete_owned_for_bookmark (unreferenced orphan owner)
        assert!(state.vault_delete_owned_for_bookmark(orphan_owner).is_err());
        assert_unchanged("vault_delete_owned_for_bookmark");

        // 5. cleanup_orphan_host_bindings
        assert!(state.vault_cleanup_orphan_host_bindings().is_err());
        assert_unchanged("cleanup_orphan_host_bindings");

        // 6. vault_convert_to_host
        assert!(
            state
                .vault_convert_to_host(convert_id, convert_bm.id)
                .await
                .is_err()
        );
        assert_unchanged("vault_convert_to_host");

        // Keep unused variable check happy
        assert!(owner_id != orphan_id);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// R26 (F-8): 诊断只返 id/owner（无目标/秘密），inert 与 missing 显式清理含校验/备份/回滚。
    #[test]
    fn r26_diagnose_and_explicit_inert_missing_cleanup() {
        let dir = temp_dir("sec1-r26-diag");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");

        let shared_id = state.vault_add(sample(), None).expect("add shared");
        let (_owner_id, live_owned_id) = host_fixture(&state, "live");
        let orphan_owner = uuid::Uuid::new_v4();
        let orphan_id = state
            .vault_add(
                sample(),
                Some((orphan_owner, sample_target("10.0.0.22", 22, "ops"))),
            )
            .expect("add orphan");
        let missing_id = state.vault_add(sample(), None).expect("add missing");
        let missing_bm = bookmark_with(Some(missing_id), "missing-ref");
        state.bookmarks.upsert(missing_bm.clone()).expect("missing bm");

        let inert_binding_id = uuid::Uuid::new_v4();
        let inert_binding_owner = uuid::Uuid::new_v4();
        let inert_marker_id = uuid::Uuid::new_v4();
        {
            let slot = state.vault.lock().expect("vault slot");
            let VaultSlot::Unlocked { store, .. } = &*slot else {
                panic!("unlocked");
            };
            let (creds, mut bindings, mut owned) = store.document_snapshot();
            owned.insert(missing_id);
            owned.insert(inert_marker_id);
            bindings.insert(
                inert_binding_id,
                HostBinding::confirmed(
                    inert_binding_owner,
                    sample_target("secret-host.internal", 22, "secret-user"),
                    Some(1),
                )
                .unwrap(),
            );
            store
                .restore_document(creds, bindings, owned)
                .expect("seed diag records");
            store.save().expect("save");
        }

        // Diagnose: read-only, no target/secret leaked.
        let diag = state.vault_diagnose_bindings().expect("diagnose");
        let diag_json = serde_json::to_string(&diag).expect("serialize diag");
        assert!(!diag_json.contains("secret-host.internal"));
        assert!(!diag_json.contains("secret-user"));
        assert!(!diag_json.contains("S3cret!"));
        assert_eq!(diag.inert_bindings.len(), 2);
        assert!(diag.inert_bindings.iter().any(|d| {
            d.credential_id == inert_binding_id
                && d.owner_bookmark_id == Some(inert_binding_owner)
                && d.kind == "inert_binding"
        }));
        assert!(diag.inert_bindings.iter().any(|d| {
            d.credential_id == inert_marker_id
                && d.owner_bookmark_id.is_none()
                && d.kind == "inert_marker"
        }));
        assert_eq!(diag.missing_owned.len(), 1);
        assert_eq!(diag.missing_owned[0].credential_id, missing_id);
        assert_eq!(
            diag.missing_owned[0].referencing_bookmark_ids,
            vec![missing_bm.id]
        );
        assert_eq!(diag.orphan_bindings.len(), 1);
        assert_eq!(diag.orphan_bindings[0].credential_id, orphan_id);
        assert!(!diag.orphan_bindings[0].owner_exists);

        // Cleanup inert: empty ids is no-op without backup.
        assert_eq!(state.vault_cleanup_inert_bindings(vec![]).expect("empty noop"), 0);
        assert!(
            state
                .vault_list_backups()
                .expect("backups")
                .iter()
                .all(|b| !b.name.contains("bak-inert-"))
        );

        // Reject live/shared credentials and unknown id (全量校验).
        assert!(
            state
                .vault_cleanup_inert_bindings(vec![inert_binding_id, shared_id])
                .is_err()
        );
        assert!(
            state
                .vault_cleanup_inert_bindings(vec![inert_binding_id, live_owned_id])
                .is_err()
        );
        assert!(
            state
                .vault_cleanup_inert_bindings(vec![uuid::Uuid::new_v4()])
                .is_err()
        );
        assert_eq!(
            state.vault_diagnose_bindings().unwrap().inert_bindings.len(),
            2,
            "rejected batch must leave inert records intact"
        );

        // Injected backup failure aborts inert cleanup.
        INJECT_BACKUP_FAIL_ON_CALL.with(|cell| cell.set(1));
        assert!(
            state
                .vault_cleanup_inert_bindings(vec![inert_binding_id, inert_marker_id])
                .is_err()
        );
        INJECT_BACKUP_FAIL_ON_CALL.with(|cell| cell.set(0));
        assert_eq!(
            state.vault_diagnose_bindings().unwrap().inert_bindings.len(),
            2
        );

        // Successful inert cleanup creates bak-inert-* backup.
        let removed = state
            .vault_cleanup_inert_bindings(vec![inert_binding_id, inert_marker_id])
            .expect("cleanup inert");
        assert_eq!(removed, 2);
        assert!(
            state
                .vault_diagnose_bindings()
                .unwrap()
                .inert_bindings
                .is_empty()
        );
        assert!(
            state
                .vault_list_backups()
                .expect("backups")
                .iter()
                .any(|b| b.name.starts_with("vault.json.bak-inert-"))
        );

        // Missing-owned delete: reject shared, confirmed, and non-existent.
        assert!(state.vault_delete_missing_owned(shared_id).is_err());
        assert!(state.vault_delete_missing_owned(live_owned_id).is_err());
        assert!(state.vault_delete_missing_owned(uuid::Uuid::new_v4()).is_err());

        // Injected backup failure aborts missing-owned delete (bookmarks untouched).
        INJECT_BACKUP_FAIL_ON_CALL.with(|cell| cell.set(1));
        assert!(state.vault_delete_missing_owned(missing_id).is_err());
        INJECT_BACKUP_FAIL_ON_CALL.with(|cell| cell.set(0));
        assert_eq!(
            state
                .bookmarks
                .list()
                .into_iter()
                .find(|b| b.id == missing_bm.id)
                .unwrap()
                .credential_id,
            Some(missing_id)
        );

        // Successful missing-owned delete creates bak-missing-*, clears ref, deletes cred+marker.
        let res = state
            .vault_delete_missing_owned(missing_id)
            .expect("delete missing owned");
        assert_eq!(res.status, CredentialDeleteStatus::Deleted);
        assert!(res.removed);
        assert_eq!(res.cleared_bookmarks, 1);
        assert!(
            state
                .bookmarks
                .list()
                .into_iter()
                .find(|b| b.id == missing_bm.id)
                .unwrap()
                .credential_id
                .is_none()
        );
        assert!(
            state
                .vault_diagnose_bindings()
                .unwrap()
                .missing_owned
                .is_empty()
        );
        assert!(
            state
                .vault_list_backups()
                .expect("backups")
                .iter()
                .any(|b| b.name.starts_with("vault.json.bak-missing-"))
        );

        // Cleanup orphan: backup failure aborts and leaves vault & orphan untouched.
        let vault_before_orphan = std::fs::read(dir.join("vault.json")).expect("read vault before orphan");
        INJECT_BACKUP_FAIL_ON_CALL.with(|cell| cell.set(1));
        let orphan_backup_err = state
            .vault_cleanup_orphan_host_bindings()
            .expect_err("orphan backup failure must abort");
        INJECT_BACKUP_FAIL_ON_CALL.with(|cell| cell.set(0));
        assert!(
            orphan_backup_err.to_string().contains("backup"),
            "got {orphan_backup_err}"
        );
        assert_eq!(
            std::fs::read(dir.join("vault.json")).expect("read vault after failed orphan backup"),
            vault_before_orphan,
            "failed orphan backup must leave vault.json untouched"
        );
        assert!(
            state
                .vault_list_backups()
                .expect("backups")
                .iter()
                .all(|b| !b.name.starts_with("vault.json.bak-orphan-")),
            "failed orphan backup must not leave bak-orphan-* file"
        );
        assert!(
            state
                .vault_list()
                .expect("list")
                .iter()
                .any(|c| c.id == orphan_id),
            "orphan must remain after failed backup"
        );

        // Cleanup orphan removes orphan_id, creates bak-orphan-* with pre-write bytes, preserves live & shared.
        assert_eq!(state.vault_cleanup_orphan_host_bindings().expect("orphan"), 1);
        let orphan_backups: Vec<_> = state
            .vault_list_backups()
            .expect("backups")
            .into_iter()
            .filter(|b| b.name.starts_with("vault.json.bak-orphan-"))
            .collect();
        assert_eq!(orphan_backups.len(), 1, "expected one bak-orphan-* backup");
        assert_eq!(
            std::fs::read(dir.join(&orphan_backups[0].name)).expect("read orphan backup"),
            vault_before_orphan,
            "bak-orphan-* must capture exact pre-cleanup vault.json bytes"
        );
        let remaining: HashSet<uuid::Uuid> = state
            .vault_list()
            .expect("list")
            .into_iter()
            .map(|c| c.id)
            .collect();
        assert!(remaining.contains(&shared_id));
        assert!(remaining.contains(&live_owned_id));
        assert!(!remaining.contains(&orphan_id));

        // Cleanup orphan with no orphans is no-op and creates no extra backup.
        assert_eq!(
            state.vault_cleanup_orphan_host_bindings().expect("empty orphan noop"),
            0
        );
        assert_eq!(
            state
                .vault_list_backups()
                .expect("backups")
                .iter()
                .filter(|b| b.name.starts_with("vault.json.bak-orphan-"))
                .count(),
            1,
            "no-op orphan cleanup must not create another backup"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// R26 补充（I-T2-1 + M-T2-3）：直接经 `vault_delete_missing_owned_with` 覆盖全部
    /// 失败/回滚分支，并验证 `write_prefixed_backup_new_with` 写入半截失败清理与 `-<n>` 冲突后缀。
    #[test]
    fn r26_delete_missing_owned_save_failure_returns_references_cleared_delete_failed() {
        let seed_missing = |label: &str| {
            let dir = temp_dir(label);
            let state = AppState::init(&dir).expect("init");
            state.vault_create(MASTER).expect("create vault");
            let missing_id = state.vault_add(sample(), None).expect("add");
            let bm = bookmark_with(Some(missing_id), "missing-ref");
            state.bookmarks.upsert(bm.clone()).expect("bm");
            let before_doc = {
                let slot = state.vault.lock().expect("vault slot");
                let VaultSlot::Unlocked { store, .. } = &*slot else {
                    panic!("unlocked");
                };
                let (c, b, mut o) = store.document_snapshot();
                o.insert(missing_id);
                store.restore_document(c, b, o).expect("marker-only");
                store.save().expect("save");
                store.document_snapshot()
            };
            (dir, state, missing_id, bm, before_doc)
        };

        // ① ReferencesClearedDeleteFailed：备份已创建、书签引用已清、save 失败后完整快照回滚，槽位仍可用。
        {
            let (dir, state, missing_id, bm, before_doc) = seed_missing("sec1-r26-case1");
            let vault_path = dir.join("vault.json");
            let res = state
                .vault_delete_missing_owned_with(
                    missing_id,
                    write_prefixed_backup_new,
                    |bookmarks, cred_id| bookmarks.clear_credential(cred_id),
                    |store, index, cred_id| {
                        // 在备份读取与清引用完成后制造真实 save() 失败。
                        std::fs::remove_file(&vault_path).expect("remove vault");
                        std::fs::create_dir(&vault_path).expect("block vault");
                        AppState::delete_credential_locked(store, index, cred_id)
                    },
                )
                .expect("should return structured delete result");
            assert_eq!(res.status, CredentialDeleteStatus::ReferencesClearedDeleteFailed);
            assert!(!res.removed);
            assert_eq!(res.cleared_bookmarks, 1);
            assert!(res.error.is_some());
            assert!(
                state
                    .bookmarks
                    .list()
                    .into_iter()
                    .find(|b| b.id == bm.id)
                    .unwrap()
                    .credential_id
                    .is_none(),
                "bookmark reference must be cleared"
            );
            assert!(
                state
                    .vault_list_backups()
                    .expect("backups")
                    .iter()
                    .any(|b| b.name.starts_with("vault.json.bak-missing-")),
                "backup must be created before clearing references"
            );
            {
                let slot = state.vault.lock().expect("vault slot");
                let VaultSlot::Unlocked { store, index } = &*slot else {
                    panic!("vault slot must stay unlocked on clean rollback");
                };
                let after_doc = store.document_snapshot();
                assert_eq!(
                    serde_json::to_vec(&after_doc.0).unwrap(),
                    serde_json::to_vec(&before_doc.0).unwrap()
                );
                assert_eq!(after_doc.1, before_doc.1);
                assert_eq!(after_doc.2, before_doc.2);
                assert_eq!(index.len(), 1);
                assert_eq!(index[0].id, missing_id);
            }
            let _ = std::fs::remove_dir_all(&dir);
        }

        // ② ReferencesNotCleared：书签清理失败时，凭证、marker 与书签引用均保持原样。
        {
            let (dir, state, missing_id, bm, before_doc) = seed_missing("sec1-r26-case2");
            let res = state
                .vault_delete_missing_owned_with(
                    missing_id,
                    write_prefixed_backup_new,
                    |_bookmarks, _cred_id| {
                        Err(StoreError::Io(std::io::Error::other(
                            "injected bookmark clear failure",
                        )))
                    },
                    |_store, _index, _cred_id| panic!("must not delete when clear_refs fails"),
                )
                .expect("should return structured delete result");
            assert_eq!(res.status, CredentialDeleteStatus::ReferencesNotCleared);
            assert!(!res.removed);
            assert_eq!(res.cleared_bookmarks, 0);
            assert!(res.error.is_some());
            assert_eq!(
                state
                    .bookmarks
                    .list()
                    .into_iter()
                    .find(|b| b.id == bm.id)
                    .unwrap()
                    .credential_id,
                Some(missing_id)
            );
            {
                let slot = state.vault.lock().expect("vault slot");
                let VaultSlot::Unlocked { store, index } = &*slot else {
                    panic!("unlocked");
                };
                let after_doc = store.document_snapshot();
                assert_eq!(
                    serde_json::to_vec(&after_doc.0).unwrap(),
                    serde_json::to_vec(&before_doc.0).unwrap()
                );
                assert_eq!(after_doc.1, before_doc.1);
                assert_eq!(after_doc.2, before_doc.2);
                assert_eq!(index.len(), 1);
            }
            let _ = std::fs::remove_dir_all(&dir);
        }

        // ③ RollbackFailed：save 失败且 restore_document 失败时锁回 VaultSlot::Locked 并清空 service。
        {
            let (dir, state, missing_id, _bm, _before_doc) = seed_missing("sec1-r26-case3");
            let vault_path = dir.join("vault.json");
            let err = state
                .vault_delete_missing_owned_with(
                    missing_id,
                    write_prefixed_backup_new,
                    |bookmarks, cred_id| bookmarks.clear_credential(cred_id),
                    |store, index, cred_id| {
                        // 制造重复 id 快照使 restore_document 必失败。
                        store
                            .add(Credential {
                                id: cred_id,
                                name: String::from("dup-id"),
                                kind: CredentialKind::Password {
                                    secret: zeroize::Zeroizing::new(b"dup".to_vec()),
                                },
                                totp: None,
                            })
                            .expect("seed duplicate id");
                        std::fs::remove_file(&vault_path).expect("remove vault");
                        std::fs::create_dir(&vault_path).expect("block vault");
                        AppState::delete_credential_locked(store, index, cred_id)
                    },
                )
                .expect_err("rollback failure must return Err");
            assert!(err.to_string().contains("rollback failed"), "got {err}");
            assert!(err.to_string().contains("re-unlock"), "got {err}");
            assert!(
                matches!(*state.vault.lock().expect("vault slot"), VaultSlot::Locked),
                "rollback failure must lock vault slot"
            );
            assert!(state.service().is_none(), "service must be cleared");
            let _ = std::fs::remove_dir_all(&dir);
        }

        // M-T2-3: write_prefixed_backup_new_with 写入半截失败后清理临时备份文件；同毫秒冲突追加 -1。
        {
            let dir = temp_dir("sec1-r26-backup-cleanup");
            let err = write_prefixed_backup_new_with(
                &dir,
                "vault.json.bak-inert-",
                1_700_000_000_000,
                b"partial-bytes",
                |file, data| {
                    file.write_all(&data[..4])?;
                    Err(std::io::Error::other("injected partial write failure"))
                },
            )
            .expect_err("partial write must error");
            assert!(err.to_string().contains("partial write failure"));
            let entries: Vec<_> = std::fs::read_dir(&dir)
                .expect("read dir")
                .map(|e| e.unwrap().file_name())
                .collect();
            assert!(entries.is_empty(), "partial backup file must be removed: {entries:?}");

            let first = write_prefixed_backup_new(
                &dir,
                "vault.json.bak-inert-",
                1_700_000_000_000,
                b"first",
            )
            .expect("first backup");
            let second = write_prefixed_backup_new(
                &dir,
                "vault.json.bak-inert-",
                1_700_000_000_000,
                b"second",
            )
            .expect("second backup with suffix");
            assert_eq!(first, "vault.json.bak-inert-1700000000000");
            assert_eq!(second, "vault.json.bak-inert-1700000000000-1");
            assert_eq!(std::fs::read(dir.join(&first)).unwrap(), b"first");
            assert_eq!(std::fs::read(dir.join(&second)).unwrap(), b"second");
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    /// R29 (F-14) + VaultStatus F-9: 恢复旧 v1 备份回 `LegacyUnconfirmed` 且
    /// `upgrade_pending=true` 阻断使用与保存；恢复旧 v2/旧书签目标不一致阻断为
    /// `credential_target_mismatch:`。
    #[tokio::test]
    async fn r29_restored_old_backups_fail_closed_and_report_status() {
        // 1. 恢复 v1 备份 → upgrade_pending=true, schema_version=Some(1), legacy_unconfirmed 阻断。
        let dir_v1 = temp_dir("sec1-r29-v1");
        let cred_id = uuid::Uuid::new_v4();
        let owner_id = uuid::Uuid::new_v4();
        write_encrypted_json_vault(
            &dir_v1.join("vault.json"),
            MASTER,
            &serde_json::json!({
                "schema_version": 1,
                "credentials": [{
                    "id": cred_id,
                    "name": "legacy-host-cred",
                    "kind": { "Password": { "secret": [115, 101, 99] } }
                }],
                "host_bindings": {
                    cred_id.to_string(): owner_id
                }
            }),
        );
        let state_v1 = AppState::init(&dir_v1).expect("init v1");
        let locked_status = state_v1.vault_status_snapshot();
        assert_eq!(locked_status.status, "locked");
        assert!(!locked_status.upgrade_pending);
        assert_eq!(locked_status.schema_version, None);

        state_v1.vault_unlock(MASTER).expect("unlock v1");
        let unlocked_status = state_v1.vault_status_snapshot();
        assert_eq!(unlocked_status.status, "unlocked");
        assert!(unlocked_status.upgrade_pending);
        assert_eq!(unlocked_status.schema_version, Some(1));

        let bm_v1 = tk_core::model::Bookmark {
            id: owner_id,
            name: String::from("legacy"),
            group_id: None,
            host: String::from("10.0.0.8"),
            port: 22,
            username: String::from("ops"),
            credential_id: Some(cred_id),
            color: None,
            favorite: false,
            last_connected_at: None,
            tunnels: Vec::new(),
        };
        state_v1.bookmarks.upsert(bm_v1.clone()).expect("seed v1 bm");
        let summary = &state_v1.vault_list().expect("list")[0];
        assert_eq!(summary.scope, "host");
        assert_eq!(summary.binding_state, Some("legacy_unconfirmed"));
        assert_eq!(summary.bound_target, None);

        let err = connection_test_with_state(
            &state_v1,
            String::from("10.0.0.8"),
            22,
            String::from("ops"),
            ConnectionTestAuth::Credential {
                id: cred_id,
                bookmark_id: Some(owner_id),
            },
        )
        .await
        .expect_err("restored v1 backup must block connection_test");
        assert!(
            err.to_string().starts_with("credential_binding_unconfirmed:"),
            "got {err}"
        );
        let err = state_v1
            .upsert_bookmark_validated(bm_v1)
            .expect_err("restored v1 backup must block upsert");
        assert!(
            err.to_string().starts_with("credential_binding_unconfirmed:"),
            "got {err}"
        );
        let _ = std::fs::remove_dir_all(&dir_v1);

        // 2. 恢复旧 v2 备份 / 旧 bookmarks.json 导致目标不一致 → credential_target_mismatch:。
        let dir_v2 = temp_dir("sec1-r29-v2");
        let state_v2 = AppState::init(&dir_v2).expect("init v2");
        state_v2.vault_create(MASTER).expect("create v2");
        let status_v2 = state_v2.vault_status_snapshot();
        assert!(!status_v2.upgrade_pending);
        assert_eq!(status_v2.schema_version, Some(VAULT_SCHEMA_VERSION));

        let (owner2, cred2) = host_fixture(&state_v2, "prod");
        // Simulate restoring an older bookmarks.json pointing to a different host.
        let mut stale_bm = state_v2
            .bookmarks
            .list()
            .into_iter()
            .find(|b| b.id == owner2)
            .unwrap();
        stale_bm.host = String::from("10.0.0.7");
        state_v2.bookmarks.upsert(stale_bm.clone()).expect("simulate restored stale bookmarks");

        let err = connection_test_with_state(
            &state_v2,
            String::from("10.0.0.8"),
            22,
            String::from("root"),
            ConnectionTestAuth::Credential {
                id: cred2,
                bookmark_id: Some(owner2),
            },
        )
        .await
        .expect_err("target mismatch after backup restore must block");
        assert!(
            err.to_string().starts_with("credential_target_mismatch:"),
            "got {err}"
        );
        let err = state_v2
            .upsert_bookmark_validated(stale_bm)
            .expect_err("upsert with mismatched restored bookmark must require confirmation");
        assert!(
            err.to_string()
                .starts_with("target_change_requires_confirmation:"),
            "got {err}"
        );
        let _ = std::fs::remove_dir_all(&dir_v2);
    }
}

// —— F2b Task 1：临时文件（.part）扫描与受保护删除 ——

#[cfg(test)]
mod part_cleanup_tests {
    use super::*;
    use std::collections::HashSet;
    use std::path::{Path, PathBuf};
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock before epoch")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "tktermial-part-cleanup-{label}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    /// 尝试建立文件符号链接；Windows 未启用开发者模式时可能失败（跳过链接断言）。
    fn try_file_symlink(original: &Path, link: &Path) -> bool {
        #[cfg(windows)]
        {
            std::os::windows::fs::symlink_file(original, link).is_ok()
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(original, link).is_ok()
        }
        #[cfg(not(any(windows, unix)))]
        {
            let _ = (original, link);
            false
        }
    }

    fn path_text(path: &Path) -> String {
        path.to_string_lossy().into_owned()
    }

    fn names(parts: &[PartFileDto]) -> Vec<&str> {
        parts.iter().map(|part| part.name.as_str()).collect()
    }

    fn failure<'a>(report: &'a PartDeleteReport, name: &str) -> &'a str {
        report
            .failed
            .iter()
            .find(|failure| failure.name == name)
            .unwrap_or_else(|| panic!("expected failure for {name}: {:?}", report.failed))
            .error
            .as_str()
    }

    #[test]
    fn part_name_requires_positive_integer_id_before_part_suffix() {
        for valid in [
            "a.b.12.part",
            "file.1.part",
            "报告 v2.42.part",
            "a.b.c.0007.part",
            "archive.tar.gz.3.part",
        ] {
            assert!(is_part_name(valid), "{valid} is an application part");
        }
        for invalid in [
            "notes.part",
            "a.part",
            "12.part",
            ".12.part",
            "a.x.part",
            "a.-1.part",
            "a.0.part",
            "a.00.part",
            "a.1.part.part",
            "a.1.PART",
            "a.1.partx",
            "a.1.part.bak",
            "a.999999999999999999999999999999999.part",
        ] {
            assert!(!is_part_name(invalid), "{invalid} is not an application part");
        }
    }

    #[test]
    fn local_protection_normalizes_windows_separators_and_case() {
        assert_eq!(
            normalize_local_path("C:\\Temp\\Web\\File.12.part"),
            "c:/temp/web/file.12.part"
        );
        assert_eq!(
            normalize_local_path("c:/Temp/报告 v2.7.part/"),
            "c:/temp/报告 v2.7.part"
        );

        let protected = local_protected_set(
            &[String::from("C:\\Temp\\Keep.9.part")],
            &[String::from("C:/Temp/Active.4.part")],
        );
        assert!(protected.contains(&normalize_local_path("c:/temp/keep.9.part")));
        assert!(protected.contains(&normalize_local_path("C:\\Temp\\active.4.PART")));
        assert!(!protected.contains(&normalize_local_path("C:/Temp/Other.5.part")));
    }

    #[test]
    fn remote_protection_is_posix_exact() {
        let protected = remote_protected_set(
            &[String::from("/srv/up/Keep.9.part")],
            &[String::from("/srv/up/active.4.part")],
        );
        assert!(protected.contains("/srv/up/Keep.9.part"));
        assert!(protected.contains("/srv/up/active.4.part"));
        assert!(!protected.contains("/srv/up/keep.9.part"), "POSIX comparisons are case-sensitive");
        assert!(!protected.contains("/srv/up/Keep.9.part/"), "no path normalization on remote");
    }

    #[test]
    fn local_scan_reports_only_direct_orphan_parts() {
        let dir = temp_dir("scan");
        std::fs::write(dir.join("a.b.12.part"), b"hello").expect("write part");
        std::fs::write(dir.join("报告 v2.7.part"), b"abc").expect("write unicode part");
        std::fs::write(dir.join("notes.part"), b"user file").expect("write unknown part");
        std::fs::write(dir.join("a.x.part"), b"unknown").expect("write unknown pattern");
        std::fs::write(dir.join("plain.txt"), b"plain").expect("write plain file");
        std::fs::create_dir(dir.join("folder.4.part")).expect("create matching dir");
        std::fs::write(dir.join("Keep.9.part"), b"keep").expect("write protected part");
        std::fs::write(dir.join("evil\u{202E}name.5.part"), b"bidi").expect("write bidi part");
        // 子目录中的合法 part 不在当前目录扫描范围（不递归）。
        std::fs::create_dir(dir.join("nested")).expect("create nested dir");
        std::fs::write(dir.join("nested").join("deep.5.part"), b"deep").expect("write nested part");

        let link_created =
            try_file_symlink(&dir.join("a.b.12.part"), &dir.join("link.8.part"));
        let protected = local_protected_set(
            &[String::from("C:\\TEMP\\KEEP.9.PART")],
            &[path_text(&dir.join("keep.9.part"))],
        );

        let parts = scan_local_parts_with(dir.to_str().expect("utf-8 temp dir"), &protected)
            .expect("scan parts");
        assert_eq!(names(&parts), vec!["a.b.12.part", "报告 v2.7.part"]);
        let hello = parts
            .iter()
            .find(|part| part.name == "a.b.12.part")
            .expect("hello part present");
        assert_eq!(hello.size, 5, "size comes from file metadata");
        assert!(hello.path.ends_with("a.b.12.part"), "path is the full child path");
        let unicode = parts
            .iter()
            .find(|part| part.name == "报告 v2.7.part")
            .expect("unicode part present");
        assert_eq!(unicode.size, 3);
        if link_created {
            assert!(
                !parts.iter().any(|part| part.name == "link.8.part"),
                "symlinks are not candidates"
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn part_delete_request_rejects_unsafe_names_and_oversized_batches() {
        let validated = validate_part_delete_request(&[
            String::from("a.1.part"),
            String::from("b.2.part"),
            String::from("a.1.part"),
        ])
        .expect("valid request");
        assert_eq!(validated, vec!["a.1.part", "b.2.part"], "duplicates are removed in order");

        for bad in [
            String::new(),
            String::from("."),
            String::from(".."),
            String::from("a/b.1.part"),
            String::from("a\\b.1.part"),
            String::from("a\0b.1.part"),
            String::from("a\tb.1.part"),
            String::from("a\u{7f}b.1.part"),
            String::from("a\u{85}b.1.part"),
            String::from("a\u{061c}b.1.part"),
            String::from("a\u{200e}b.1.part"),
            String::from("a\u{200f}b.1.part"),
            String::from("a\u{202e}b.1.part"),
            String::from("a\u{2066}b.1.part"),
        ] {
            assert!(
                validate_part_delete_request(std::slice::from_ref(&bad)).is_err(),
                "unsafe basename accepted: {bad:?}"
            );
        }
        let longest_ok = format!(
            "{}.1.part",
            "x".repeat(MAX_PART_NAME_CHARS - ".1.part".len())
        );
        assert_eq!(longest_ok.chars().count(), MAX_PART_NAME_CHARS);
        assert!(
            validate_part_delete_request(&[longest_ok]).is_ok(),
            "name at the length limit is accepted"
        );
        let too_long = format!("{}.1.part", "x".repeat(MAX_PART_NAME_CHARS));
        assert!(
            validate_part_delete_request(&[too_long]).is_err(),
            "long names are rejected"
        );

        let at_limit: Vec<String> = (0..MAX_PART_DELETE_NAMES)
            .map(|index| format!("file{index}.1.part"))
            .collect();
        assert!(
            validate_part_delete_request(&at_limit).is_ok(),
            "batch at the limit is accepted"
        );
        let over_limit: Vec<String> = (0..=MAX_PART_DELETE_NAMES)
            .map(|index| format!("file{index}.1.part"))
            .collect();
        assert!(
            validate_part_delete_request(&over_limit).is_err(),
            "oversized batches are rejected"
        );
    }

    #[test]
    fn local_delete_revalidates_pattern_type_and_protection() {
        let dir = temp_dir("delete");
        std::fs::write(dir.join("a.1.part"), b"orphan").expect("write orphan");
        std::fs::write(dir.join("b.2.part"), b"protected").expect("write protected");
        std::fs::write(dir.join("notes.part"), b"user").expect("write unknown part");
        std::fs::create_dir(dir.join("c.3.part")).expect("create matching dir");
        let link_created = try_file_symlink(&dir.join("a.1.part"), &dir.join("d.4.part"));
        let protected =
            local_protected_set(&[path_text(&dir.join("B.2.PART"))], &[]);

        let mut requested = vec![
            String::from("a.1.part"),
            String::from("b.2.part"),
            String::from("notes.part"),
            String::from("c.3.part"),
            String::from("missing.6.part"),
        ];
        if link_created {
            requested.push(String::from("d.4.part"));
        }
        let report = delete_local_parts_with(
            dir.to_str().expect("utf-8 temp dir"),
            requested,
            &protected,
        )
        .expect("delete parts");

        assert_eq!(report.deleted, vec!["a.1.part"]);
        assert!(!dir.join("a.1.part").exists(), "orphan deleted");
        assert!(dir.join("b.2.part").exists(), "protected part kept");
        assert!(dir.join("notes.part").exists(), "unknown part kept");
        assert!(dir.join("c.3.part").is_dir(), "directory kept");
        if link_created {
            assert!(
                std::fs::symlink_metadata(dir.join("d.4.part")).is_ok(),
                "symlink kept"
            );
        }

        assert!(
            failure(&report, "b.2.part").contains("protected"),
            "protected reason: {}",
            failure(&report, "b.2.part")
        );
        assert!(
            failure(&report, "notes.part").contains("does not match"),
            "pattern reason: {}",
            failure(&report, "notes.part")
        );
        assert!(
            failure(&report, "c.3.part").contains("not a regular file"),
            "type reason: {}",
            failure(&report, "c.3.part")
        );
        assert!(
            failure(&report, "missing.6.part").contains("cannot inspect"),
            "missing reason: {}",
            failure(&report, "missing.6.part")
        );
        if link_created {
            assert!(
                failure(&report, "d.4.part").contains("not a regular file"),
                "symlink reason: {}",
                failure(&report, "d.4.part")
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// I1：本地 name 必须是目录内单一普通路径组件；盘符相对/ADS/绝对/父级
    /// 引用整体拒绝，正常 basename 仍可删除。
    #[test]
    fn local_delete_rejects_foreign_path_components_and_keeps_normal_basename() {
        let dir = temp_dir("containment");
        std::fs::write(dir.join("normal.7.part"), b"ok").expect("write normal part");
        let mut unsafe_names = vec![
            String::from("/foo.1.part"),
            String::from("\\foo.1.part"),
            String::from("sub/foo.1.part"),
            String::from("sub\\foo.1.part"),
            String::from("../foo.1.part"),
            String::from("..\\foo.1.part"),
        ];
        #[cfg(windows)]
        unsafe_names.extend([
            String::from("C:foo.1.part"),
            String::from("D:foo.1.part"),
            String::from("a:stream.1.part"),
        ]);
        for name in unsafe_names {
            let error = delete_local_parts_with(
                dir.to_str().expect("utf-8 temp dir"),
                vec![name.clone()],
                &HashSet::new(),
            )
            .expect_err("foreign path component must reject the whole request");
            assert!(!error.to_string().is_empty());
            assert!(
                dir.join("normal.7.part").exists(),
                "rejection must not delete files: {name}"
            );
        }

        let report = delete_local_parts_with(
            dir.to_str().expect("utf-8 temp dir"),
            vec![String::from("normal.7.part")],
            &HashSet::new(),
        )
        .expect("plain basename is accepted");
        assert_eq!(report.deleted, vec!["normal.7.part"]);
        assert!(!dir.join("normal.7.part").exists(), "plain basename deleted");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn local_scan_and_delete_reject_missing_or_non_directory_paths() {
        let missing_parent = temp_dir("missing");
        let missing = missing_parent.join("gone");
        let protected = HashSet::new();
        let missing_text = path_text(&missing);
        let scan_err =
            scan_local_parts_with(&missing_text, &protected).expect_err("missing dir fails scan");
        assert!(scan_err.to_string().contains("io error"), "got {scan_err}");
        let delete_err = delete_local_parts_with(&missing_text, Vec::new(), &protected)
            .expect_err("missing dir fails delete even with no names");
        assert!(delete_err.to_string().contains("io error"), "got {delete_err}");

        let file_dir = temp_dir("file-as-dir");
        let file_path = file_dir.join("plain.txt");
        std::fs::write(&file_path, b"x").expect("write file");
        let file_text = path_text(&file_path);
        let err = scan_local_parts_with(&file_text, &protected)
            .expect_err("regular file is not a directory");
        assert!(err.to_string().contains("not a directory"), "got {err}");
        let err = delete_local_parts_with(&file_text, Vec::new(), &protected)
            .expect_err("regular file is not a directory");
        assert!(err.to_string().contains("not a directory"), "got {err}");

        let _ = std::fs::remove_dir_all(&missing_parent);
        let _ = std::fs::remove_dir_all(&file_dir);
    }

    #[test]
    fn local_delete_empty_names_returns_empty_report() {
        let dir = temp_dir("empty");
        std::fs::write(dir.join("a.1.part"), b"orphan").expect("write orphan");
        let report = delete_local_parts_with(
            dir.to_str().expect("utf-8 temp dir"),
            Vec::new(),
            &HashSet::new(),
        )
        .expect("empty request is valid");
        assert!(report.deleted.is_empty());
        assert!(report.failed.is_empty());
        assert!(dir.join("a.1.part").exists(), "nothing deleted without names");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn remote_join_handles_root_and_trailing_separators() {
        assert_eq!(remote_join("/", "a.1.part"), "/a.1.part");
        assert_eq!(remote_join("/srv/up", "a.1.part"), "/srv/up/a.1.part");
        assert_eq!(remote_join("/srv/up/", "a.1.part"), "/srv/up/a.1.part");
    }

    /// F5 Task 4：权限/属主/链接字段透传到 IPC DTO；旧服务器缺省字段保持缺省。
    #[test]
    fn remote_entry_dto_passes_permission_fields() {
        let dto = RemoteEntryDto::from(RemoteEntry {
            name: String::from("a.txt"),
            path: String::from("/srv/a.txt"),
            is_dir: false,
            size: 12,
            mtime: Some(1_700_000_000),
            mode: Some(0o100644),
            is_symlink: false,
            uid: Some(1000),
            gid: Some(100),
        });
        assert_eq!(dto.mode, Some(0o100644));
        assert!(!dto.is_symlink);
        assert_eq!(dto.uid, Some(1000));
        assert_eq!(dto.gid, Some(100));

        let value = serde_json::to_value(&dto).expect("serialize dto");
        assert_eq!(value["mode"], 0o100644);
        assert_eq!(value["is_symlink"], false);
        assert_eq!(value["uid"], 1000);
        assert_eq!(value["gid"], 100);

        let legacy = RemoteEntryDto::from(RemoteEntry {
            name: String::from("link"),
            path: String::from("/srv/link"),
            is_dir: false,
            size: 0,
            mtime: None,
            mode: None,
            is_symlink: true,
            uid: None,
            gid: None,
        });
        let value = serde_json::to_value(&legacy).expect("serialize legacy dto");
        assert!(value.get("mode").is_none(), "missing mode omitted");
        assert!(value.get("uid").is_none(), "missing uid omitted");
        assert!(value.get("gid").is_none(), "missing gid omitted");
        assert_eq!(value["is_symlink"], true);
    }

    fn remote_entry(dir: &str, name: &str, is_dir: bool, size: u64) -> RemoteEntry {
        RemoteEntry {
            name: String::from(name),
            path: remote_join(dir, name),
            is_dir,
            size,
            mtime: None,
            mode: None,
            is_symlink: false,
            uid: None,
            gid: None,
        }
    }

    /// M2：远端目录必须先 stat 确认存在且为目录；缺失/普通文件不得当空目录。
    #[test]
    fn remote_directory_stat_requires_existing_directory() {
        let missing = validate_remote_directory_stat("/srv/up/missing", None)
            .expect_err("missing remote dir is an error");
        assert!(
            missing.to_string().contains("does not exist"),
            "got {missing}"
        );

        let file = remote_entry("/srv/up", "plain.txt", false, 0);
        let not_dir = validate_remote_directory_stat("/srv/up/plain.txt", Some(&file))
            .expect_err("remote file is not a directory");
        assert!(not_dir.to_string().contains("not a directory"), "got {not_dir}");

        let directory = remote_entry("/srv/up", "sub", true, 0);
        assert!(validate_remote_directory_stat("/srv/up", Some(&directory)).is_ok());
    }

    #[test]
    fn remote_candidates_skip_directories_unknown_names_and_protected_paths() {
        let dir = "/srv/up";
        let entries = vec![
            remote_entry(dir, "a.b.12.part", false, 10),
            remote_entry(dir, "报告 v2.7.part", false, 20),
            remote_entry(dir, "notes.part", false, 0),
            remote_entry(dir, "a.x.part", false, 0),
            remote_entry(dir, "weird\\name.6.part", false, 0),
            remote_entry(dir, "evil\u{202E}name.8.part", false, 0),
            remote_entry(dir, "colon:name.6.part", false, 0),
            remote_entry(dir, "dir.4.part", true, 0),
            remote_entry(dir, "keep.9.part", false, 0),
            remote_entry(dir, "active.5.part", false, 0),
        ];
        let protected = remote_protected_set(
            &[String::from("/srv/up/keep.9.part")],
            &[String::from("/srv/up/active.5.part")],
        );
        let parts = remote_part_candidates(dir, entries, &protected);
        assert_eq!(
            names(&parts),
            vec!["a.b.12.part", "报告 v2.7.part", "colon:name.6.part"],
            "bidi controls are excluded; POSIX colon names are not local path components"
        );
        assert!(
            validate_part_delete_request(&[String::from("colon:name.6.part")]).is_ok(),
            "remote POSIX delete names may contain colons"
        );
        assert_eq!(parts[0].size, 10);
        assert_eq!(parts[1].path, "/srv/up/报告 v2.7.part");

        // 远端保护为 POSIX 精确比较：大小写不同不构成保护。
        let entries = vec![remote_entry(dir, "keep.9.part", false, 0)];
        let protected = remote_protected_set(&[String::from("/srv/up/KEEP.9.part")], &[]);
        let parts = remote_part_candidates(dir, entries, &protected);
        assert_eq!(names(&parts), vec!["keep.9.part"]);
    }

    #[test]
    fn part_cleanup_dtos_serialize_wire_contract() {
        let dto = PartFileDto {
            name: String::from("a.b.12.part"),
            path: String::from("/srv/up/a.b.12.part"),
            size: 42,
        };
        let value = serde_json::to_value(&dto).expect("serialize part");
        assert_eq!(value["name"], "a.b.12.part");
        assert_eq!(value["path"], "/srv/up/a.b.12.part");
        assert_eq!(value["size"], 42);

        let report = PartDeleteReport {
            deleted: vec![String::from("a.b.12.part")],
            failed: vec![PartDeleteFailure {
                name: String::from("keep.9.part"),
                error: String::from("protected"),
            }],
        };
        let value = serde_json::to_value(&report).expect("serialize report");
        assert_eq!(value["deleted"][0], "a.b.12.part");
        assert_eq!(value["failed"][0]["name"], "keep.9.part");
        assert_eq!(value["failed"][0]["error"], "protected");
    }

    // —— 真实 SFTP 集成（需要环境变量；无环境时忽略/跳过） ——

    fn integration_base() -> Option<(String, u16, String)> {
        let host = std::env::var("TKTERMIAL_SSH_TEST_HOST").ok()?;
        let user = std::env::var("TKTERMIAL_SSH_TEST_USER").ok()?;
        let port = std::env::var("TKTERMIAL_SSH_TEST_PORT")
            .ok()
            .map(|port| port.parse().expect("TKTERMIAL_SSH_TEST_PORT must be a u16"))
            .unwrap_or(22);
        Some((host, port, user))
    }

    fn integration_auth() -> Option<SshAuth> {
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

    #[tokio::test]
    #[ignore = "需要真实 SSH 主机：设置 TKTERMIAL_SSH_TEST_HOST/USER/PATH 或 /KEY 后以 --ignored 运行"]
    async fn remote_scan_and_delete_parts_against_real_sftp() {
        let Some((host, port, user)) = integration_base() else {
            eprintln!("TKTERMIAL_SSH_TEST_HOST/USER 未设置，跳过");
            return;
        };
        let Some(auth) = integration_auth() else {
            eprintln!("TKTERMIAL_SSH_TEST_PATH/KEY 均未设置，跳过");
            return;
        };
        let known_hosts_dir = temp_dir("known-hosts");
        let known_hosts = known_hosts_dir.join("known_hosts");
        let cfg = SshConfig {
            host,
            port,
            username: user,
            auth,
        };
        let mut session = tokio::time::timeout(
            Duration::from_secs(30),
            SshSession::connect(cfg, HostKeyConfirm::auto(known_hosts)),
        )
        .await
        .expect("ssh connect exceeded 30s")
        .expect("connect");
        let sftp = session.sftp().await.expect("open sftp");

        let unique = format!(
            "tktermial-part-cleanup-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("clock after epoch")
                .as_nanos()
        );
        let dir = match std::env::var("TKTERMIAL_SSH_TEST_REMOTE_DIR") {
            Ok(base) if !base.is_empty() => remote_join(&base, &unique),
            _ => unique,
        };
        sftp.mkdir(&dir).await.expect("create remote test dir");

        let local_dir = temp_dir("remote-fixtures");
        let files = [
            ("a.b.12.part", b"hello".as_slice()),
            ("keep.9.part", b"keep".as_slice()),
            ("notes.part", b"notes".as_slice()),
            ("a.x.part", b"unknown".as_slice()),
        ];
        for (name, content) in files {
            let local = local_dir.join(name);
            std::fs::write(&local, content).expect("write local fixture");
            sftp.upload(&local, Path::new(&remote_join(&dir, name)))
                .await
                .expect("upload fixture");
        }
        sftp.mkdir(&remote_join(&dir, "dir.4.part"))
            .await
            .expect("create matching remote dir");

        // M2：普通文件与缺失路径都必须明确报错，不得返回空候选。
        let file_dir_error = scan_remote_parts_with(
            &sftp,
            &remote_join(&dir, "notes.part"),
            &HashSet::new(),
        )
        .await
        .expect_err("remote file is not a directory");
        assert!(
            file_dir_error.to_string().contains("not a directory"),
            "got {file_dir_error}"
        );
        let missing_dir_error = scan_remote_parts_with(
            &sftp,
            &remote_join(&dir, "missing-directory"),
            &HashSet::new(),
        )
        .await
        .expect_err("missing remote dir is an error");
        assert!(
            missing_dir_error.to_string().contains("does not exist"),
            "got {missing_dir_error}"
        );

        let protected =
            remote_protected_set(&[remote_join(&dir, "keep.9.part")], &[]);
        let entries = sftp.list_dir(&dir).await.expect("list remote dir");
        let parts = remote_part_candidates(&dir, entries, &protected);
        assert_eq!(names(&parts), vec!["a.b.12.part"]);

        let report = delete_remote_parts_with(
            &sftp,
            &dir,
            vec![
                String::from("a.b.12.part"),
                String::from("keep.9.part"),
                String::from("notes.part"),
                String::from("dir.4.part"),
                String::from("missing.5.part"),
            ],
            &protected,
        )
        .await
        .expect("delete remote parts");
        assert_eq!(report.deleted, vec!["a.b.12.part"]);
        assert!(
            sftp.stat(&remote_join(&dir, "a.b.12.part"))
                .await
                .expect("stat deleted part")
                .is_none(),
            "orphan removed"
        );
        assert!(
            sftp.stat(&remote_join(&dir, "keep.9.part"))
                .await
                .expect("stat protected part")
                .is_some(),
            "protected part kept"
        );
        assert!(
            sftp.stat(&remote_join(&dir, "notes.part"))
                .await
                .expect("stat unknown part")
                .is_some(),
            "unknown part kept"
        );
        let dir_entry = sftp
            .stat(&remote_join(&dir, "dir.4.part"))
            .await
            .expect("stat matching dir")
            .expect("matching dir still present");
        assert!(dir_entry.is_dir, "directory never deleted");

        for name in ["keep.9.part", "notes.part", "a.x.part"] {
            sftp.remove_file(Path::new(&remote_join(&dir, name)))
                .await
                .expect("cleanup fixture");
        }
        sftp.remove_dir_recursive(&dir)
            .await
            .expect("cleanup remote test dir");
        sftp.close().await.expect("close sftp");
        session.disconnect().await.expect("disconnect");
        let _ = std::fs::remove_dir_all(&local_dir);
        let _ = std::fs::remove_dir_all(&known_hosts_dir);
    }
}

// —— F4 Task 2：本地目录创建（递归下载） ——

#[cfg(test)]
mod local_create_dir_tests {
    use super::*;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock before epoch")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "tktermial-local-create-dir-{label}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[tokio::test]
    async fn local_create_dir_creates_nested_dirs_and_maps_errors() {
        let dir = temp_dir("command");
        let nested = dir.join("中文 目录").join("a").join("b");
        local_create_dir_impl(nested.to_string_lossy().into_owned())
            .await
            .expect("create nested dirs");
        assert!(nested.is_dir(), "nested path exists");
        // 幂等：递归下载目标目录已存在时视为成功。
        local_create_dir_impl(nested.to_string_lossy().into_owned())
            .await
            .expect("existing dir accepted");

        let empty = local_create_dir_impl(String::new())
            .await
            .expect_err("empty path rejected");
        assert!(empty.to_string().contains("io error"), "error mapped: {empty}");

        let file = dir.join("occupied.txt");
        std::fs::write(&file, b"x").expect("write file");
        let occupied = local_create_dir_impl(file.to_string_lossy().into_owned())
            .await
            .expect_err("file target rejected");
        assert!(
            occupied.to_string().contains("io error"),
            "non-directory error mapped: {occupied}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}

// —— F5 Task 0 R3：本地目录异步读取与超时隔离 ——

#[cfg(test)]
mod local_list_dir_async_tests {
    use super::*;
    use crate::local_fs::LocalEntryDto;
    use std::io::ErrorKind;
    use std::path::PathBuf;
    use std::time::Instant;

    fn temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock before epoch")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "tktermial-local-list-async-{label}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[tokio::test]
    async fn blocking_io_timeout_returns_clear_timed_out_error() {
        let started = Instant::now();
        let error = run_blocking_local_with_timeout(
            "\\\\192.0.2.1\\f5share",
            Duration::from_millis(20),
            || {
                std::thread::sleep(Duration::from_millis(80));
                Ok(Vec::<LocalEntryDto>::new())
            },
        )
        .await
        .expect_err("slow listing times out");
        // 超时先于阻塞调用返回，命令线程不被占满。
        assert!(started.elapsed() < Duration::from_secs(1));
        match error {
            AppError::Io(io) => {
                assert_eq!(io.kind(), ErrorKind::TimedOut);
                let text = io.to_string();
                assert!(text.contains("timed out"), "clear timeout text: {text}");
                assert!(text.contains("192.0.2.1"), "target in timeout text: {text}");
            }
            other => panic!("expected io timeout error, got {other}"),
        }
    }

    #[tokio::test]
    async fn blocking_io_returns_result_before_timeout() {
        let list = run_blocking_local_with_timeout("fast", Duration::from_secs(1), || {
            Ok(vec![LocalEntryDto {
                name: String::from("a.txt"),
                path: String::from("C:\\a.txt"),
                is_dir: false,
                is_file: true,
                size: 1,
                mtime_secs: None,
                is_symlink: false,
                is_hidden: false,
                is_readonly: false,
            }])
        })
        .await
        .expect("fast listing returns");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "a.txt");
    }

    /// 破坏性/有副作用操作使用无短超时的阻塞任务：慢操作完成后正常返回，
    /// 不能被当作超时（超时返回时操作可能已部分生效）。
    #[tokio::test]
    async fn blocking_local_waits_for_destructive_operations_without_timeout() {
        let started = Instant::now();
        run_blocking_local("slow-create", || {
            std::thread::sleep(Duration::from_millis(40));
            Ok(())
        })
        .await
        .expect("destructive operation completes");
        assert!(
            started.elapsed() >= Duration::from_millis(40),
            "blocking task was awaited to completion"
        );
    }

    #[tokio::test]
    async fn local_list_dir_async_lists_real_directory_and_maps_missing_path() {
        let dir = temp_dir("command");
        std::fs::write(dir.join("a.txt"), b"abc").expect("write file");
        let list = local_list_dir_impl(dir.to_string_lossy().into_owned())
            .await
            .expect("list real directory");
        assert!(list.entries.iter().any(|entry| entry.name == "a.txt"));
        assert!(!list.partial);
        assert_eq!(list.skipped_count, 0);
        let json = serde_json::to_value(&list).expect("serialize local_list_dir dto");
        assert_eq!(json["partial"], serde_json::json!(false));
        assert_eq!(json["skippedCount"], serde_json::json!(0));
        assert!(json["entries"].is_array());

        let missing = dir.join("does-not-exist");
        let error = local_list_dir_impl(missing.to_string_lossy().into_owned())
            .await
            .expect_err("missing path rejected");
        match error {
            AppError::Io(io) => assert_eq!(io.kind(), ErrorKind::NotFound),
            other => panic!("expected io not-found, got {other}"),
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `.part` 扫描与目录列表同一异步/超时路径，不阻塞命令线程；缺失目录
    /// 仍映射为 IO NotFound（不当作空候选）。
    #[tokio::test]
    async fn local_scan_parts_async_scans_real_directory_and_maps_missing_path() {
        let dir = temp_dir("scan-command");
        std::fs::write(dir.join("a.1.part"), b"abc").expect("write part");
        std::fs::write(dir.join("notes.part"), b"notes").expect("write user file");

        let parts = scan_local_parts_blocking(dir.to_string_lossy().into_owned(), HashSet::new())
            .await
            .expect("scan real directory");
        assert_eq!(parts.len(), 1);
        assert_eq!(parts[0].name, "a.1.part");
        assert_eq!(parts[0].size, 3);

        let missing = dir.join("does-not-exist");
        let error =
            scan_local_parts_blocking(missing.to_string_lossy().into_owned(), HashSet::new())
                .await
                .expect_err("missing directory rejected");
        match error {
            AppError::Io(io) => assert_eq!(io.kind(), ErrorKind::NotFound),
            other => panic!("expected io not-found, got {other}"),
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `.part` 删除走无短超时的阻塞任务，逐项成功/失败由报告返回（部分
    /// 失败不中断整批）；缺失目录仍映射为 IO NotFound。
    #[tokio::test]
    async fn local_delete_parts_async_reports_partial_results_and_maps_missing_path() {
        let dir = temp_dir("delete-command");
        std::fs::write(dir.join("a.1.part"), b"orphan").expect("write orphan");
        std::fs::write(dir.join("notes.part"), b"user").expect("write user file");

        let report = delete_local_parts_blocking(
            dir.to_string_lossy().into_owned(),
            vec![String::from("a.1.part"), String::from("notes.part")],
            HashSet::new(),
        )
        .await
        .expect("delete returns report");
        assert_eq!(report.deleted, vec!["a.1.part"]);
        assert_eq!(report.failed.len(), 1);
        assert_eq!(report.failed[0].name, "notes.part");
        assert!(!dir.join("a.1.part").exists(), "orphan deleted");
        assert!(dir.join("notes.part").exists(), "user file kept");

        let missing = dir.join("does-not-exist");
        let error = delete_local_parts_blocking(
            missing.to_string_lossy().into_owned(),
            Vec::new(),
            HashSet::new(),
        )
        .await
        .expect_err("missing directory rejected");
        match error {
            AppError::Io(io) => assert_eq!(io.kind(), ErrorKind::NotFound),
            other => panic!("expected io not-found, got {other}"),
        }

        let _ = std::fs::remove_dir_all(&dir);
    }
}

// —— F5 Task 0：本地根（盘符）枚举命令 ——

#[cfg(test)]
mod local_list_roots_tests {
    use super::*;

    #[test]
    fn local_list_roots_command_returns_platform_roots() {
        let roots = local_list_roots_impl().expect("enumerate local roots");
        assert!(!roots.is_empty(), "platform always exposes a root");
        #[cfg(windows)]
        {
            for root in &roots {
                assert_eq!(root.path.len(), 3, "drive-root form: {root:?}");
                let bytes = root.path.as_bytes();
                assert!(bytes[0].is_ascii_uppercase(), "drive letter: {root:?}");
                assert_eq!(bytes[1], b':');
                assert_eq!(bytes[2], b'\\');
                assert_eq!(root.name, root.path[..2].to_string());
            }
        }
        #[cfg(not(windows))]
        {
            assert_eq!(roots.len(), 1);
            assert_eq!(roots[0].name, "/");
            assert_eq!(roots[0].path, "/");
        }
    }
}

// —— F5 Task 4 R1：远端链接语义（lstat/不跟随） ——

#[cfg(test)]
mod remote_symlink_semantics_tests {
    use super::*;

    fn entry(
        path: &str,
        is_dir: bool,
        is_symlink: bool,
        size: u64,
        mtime: Option<u64>,
    ) -> RemoteEntry {
        RemoteEntry {
            name: path.rsplit('/').next().unwrap_or(path).to_owned(),
            path: path.to_owned(),
            is_dir,
            size,
            mtime,
            mode: None,
            is_symlink,
            uid: None,
            gid: None,
        }
    }

    /// 探针只回答“路径上是否已有条目”：悬空链接/链接目录都按存在处理。
    #[test]
    fn remote_target_exists_counts_symlinks_including_dangling() {
        assert!(!remote_target_exists(None), "missing path is absent");
        let dangling = entry("/dangling", false, true, 0, None);
        assert!(remote_target_exists(Some(&dangling)));
        // lstat 语义：链接目录 is_dir=false，但探针仍按存在返回 true。
        let link_dir = entry("/link-dir", false, true, 0, None);
        assert!(!link_dir.is_dir, "link directory is not a directory");
        assert!(remote_target_exists(Some(&link_dir)));
        let file = entry("/a.txt", false, false, 12, None);
        assert!(remote_target_exists(Some(&file)));
    }

    /// 下载源为链接（文件链接/链接目录/悬空链接）：命令层拒绝，不返回指纹。
    #[test]
    fn download_source_rejects_symlinks_without_following() {
        for (path, is_dir) in [("/link", false), ("/link-dir", true), ("/dangling", false)] {
            let source = entry(path, is_dir, true, 10, Some(1_700_000_000));
            let error = remote_download_fingerprint(Some(source), path)
                .expect_err("symlink source must be rejected");
            match error {
                AppError::Transfer(message) => {
                    assert!(
                        message.contains("symbolic link"),
                        "explicit symlink rejection: {message}"
                    );
                    assert!(
                        message.contains("not followed"),
                        "state the no-follow decision: {message}"
                    );
                }
                other => panic!("symlink source must yield Transfer error, got {other}"),
            }
        }
    }

    /// 目录源拒绝；普通文件返回指纹；不存在返回 None。
    #[test]
    fn download_source_fingerprint_rules() {
        let directory = entry("/docs", true, false, 0, None);
        let error = remote_download_fingerprint(Some(directory), "/docs")
            .expect_err("directory source rejected");
        match error {
            AppError::Transfer(message) => assert!(message.contains("directory")),
            other => panic!("directory source must yield Transfer error, got {other}"),
        }

        let file = entry("/a.bin", false, false, 123, Some(1_700_000_000));
        let fingerprint = remote_download_fingerprint(Some(file), "/a.bin")
            .expect("file source accepted")
            .expect("fingerprint present");
        assert_eq!(fingerprint.size, 123);
        assert_eq!(fingerprint.mtime_secs, Some(1_700_000_000));

        assert_eq!(
            remote_download_fingerprint(None, "/missing").expect("missing is None"),
            None
        );
    }

    /// 收尾目标状态：链接（含链接目录/悬空链接）按链接条目处理，
    /// 只有真实目录才算目录（覆盖时拒绝）。
    #[test]
    fn finalize_target_state_treats_links_as_link_entries() {
        let file = entry("/a.txt", false, false, 1, None);
        assert_eq!(
            finalize_target_state(Some(&file)),
            FinalizeTargetState {
                exists: true,
                is_directory: false,
                is_symlink: false,
            }
        );

        // 链接目录：后端 lstat 已置 is_dir=false；即使夹具同时置 is_dir=true
        // 也必须按链接处理，不判为目录。
        let link_dir = entry("/link-dir", true, true, 0, None);
        assert_eq!(
            finalize_target_state(Some(&link_dir)),
            FinalizeTargetState {
                exists: true,
                is_directory: false,
                is_symlink: true,
            }
        );

        let dangling = entry("/dangling", false, true, 0, None);
        assert!(finalize_target_state(Some(&dangling)).exists);
        assert!(!finalize_target_state(Some(&dangling)).is_directory);

        let directory = entry("/docs", true, false, 0, None);
        assert!(finalize_target_state(Some(&directory)).is_directory);

        assert_eq!(
            finalize_target_state(None),
            FinalizeTargetState::default()
        );
    }
}

// —— F5 Task 5-1a：下载目录可写探测 ——

#[cfg(test)]
mod local_check_writable_dir_tests {
    use super::*;
    use crate::local_fs::{WriteProbeError, WriteProbeFailure};
    use std::path::PathBuf;
    use std::time::{Instant, SystemTime, UNIX_EPOCH};

    fn temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock before epoch")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "tktermial-writable-{label}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[tokio::test]
    async fn command_accepts_writable_directory_without_residue() {
        let dir = temp_dir("ok");
        local_check_writable_dir_impl(dir.to_string_lossy().into_owned())
            .await
            .expect("writable dir accepted");
        let entries = std::fs::read_dir(&dir).expect("read dir").count();
        assert_eq!(entries, 0, "probe file removed");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn command_maps_missing_file_and_relative_paths_to_stable_codes() {
        let dir = temp_dir("errors");
        let missing = dir.join("missing");
        assert_eq!(
            local_check_writable_dir_impl(missing.to_string_lossy().into_owned())
                .await
                .expect_err("missing rejected"),
            "not-found"
        );

        let file = dir.join("a.txt");
        std::fs::write(&file, b"x").expect("write file");
        assert_eq!(
            local_check_writable_dir_impl(file.to_string_lossy().into_owned())
                .await
                .expect_err("file rejected"),
            "not-directory"
        );

        assert_eq!(
            local_check_writable_dir_impl(String::new())
                .await
                .expect_err("empty path rejected"),
            "invalid-path"
        );
        assert_eq!(
            local_check_writable_dir_impl(String::from("relative"))
                .await
                .expect_err("relative path rejected"),
            "invalid-path"
        );

        #[cfg(windows)]
        {
            assert_eq!(
                local_check_writable_dir_impl(String::from(r"\?\C:\temp"))
                    .await
                    .expect_err("device path rejected"),
                "invalid-path"
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn probe_timeout_maps_to_timeout_code() {
        let started = Instant::now();
        let result = run_local_writable_probe(Duration::from_millis(20), || {
            std::thread::sleep(Duration::from_millis(80));
            Ok(())
        })
        .await;
        assert_eq!(result.expect_err("slow probe times out"), "timeout");
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "timeout returns before the blocking probe finishes"
        );
    }

    #[test]
    fn writable_error_codes_are_stable_and_path_free() {
        let cases = [
            (WriteProbeFailure::InvalidPath, "invalid-path"),
            (WriteProbeFailure::NotFound, "not-found"),
            (WriteProbeFailure::NotDirectory, "not-directory"),
            (WriteProbeFailure::AccessDenied, "access-denied"),
            (WriteProbeFailure::NotWritable, "not-writable"),
        ];
        for (failure, expected) in cases {
            let error = WriteProbeError::new(failure, None);
            assert_eq!(local_writable_error_code(&error), expected);
        }
        let with_reason = WriteProbeError::new(
            WriteProbeFailure::ProbeFailed,
            Some(String::from("sync failed")),
        );
        assert_eq!(
            local_writable_error_code(&with_reason),
            "probe-failed: sync failed"
        );
        let generic = WriteProbeError::new(WriteProbeFailure::ProbeFailed, None);
        assert_eq!(local_writable_error_code(&generic), "probe-failed");
    }
}

// —— F3：托盘常驻开关（关闭后台常驻） ——

/// 托盘常驻开关：`enabled=true` 创建托盘（已存在则幂等 no-op），`false` 移除
/// （不存在则幂等 no-op）。前端在挂载与「关闭主窗口时」设置变更时同步调用；
/// 语义与菜单文案见 [`crate::tray`] 模块注释。
///
/// 必须是 async 命令：sync 命令在 Windows 上随 IPC 在主线程执行，而托盘/
/// 菜单构建内部要派发到主线程并阻塞等待结果，会互相死锁（tray.rs）。
#[tauri::command]
pub async fn tray_set_enabled(
    app: AppHandle,
    enabled: bool,
    state: State<'_, AppState>,
) -> Result<(), String> {
    // I6：先采快照并释放 app_lock 锁，再调用 muda 建/更新托盘，严禁持锁调 muda API。
    let (app_lock_enabled, app_locked) = state.app_lock.tray_snapshot();
    let lock_item_enabled = crate::tray::lock_menu_enabled(app_lock_enabled, app_locked);
    crate::tray::sync_tray(&app, enabled, lock_item_enabled)
}

// —— 本地应用锁 / 锁屏命令（M3 B4 / M3b-1） ——

/// 遮蔽 `sftp-popout` 副窗口 OS 标题为静态 `"TKTERMINAL"`（不持有任何锁）。
fn mask_popout_title(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(SFTP_POPOUT_WINDOW_LABEL) {
        let _ = window.set_title(APP_LOCK_STATIC_POPOUT_TITLE);
    }
}

/// 解锁后从 `SftpPopoutSlot` 读取清洗后的 `label` 并恢复副窗口 OS 标题（锁不跨 UI 调用）。
async fn restore_popout_title(app: &AppHandle) {
    let label = if let Some(slot) = app.try_state::<SftpPopoutSlot>() {
        slot.current_label().await
    } else {
        None
    };
    if let Some(label) = label
        && let Some(window) = app.get_webview_window(SFTP_POPOUT_WINDOW_LABEL)
    {
        let _ = window.set_title(&sftp_popout_title(&label));
    }
}

/// 刷新托盘「锁定应用」菜单项启用态（先取快照释放锁，再调 `muda` API）。
fn sync_tray_lock_from_state(app: &AppHandle, state: &AppState) {
    let (enabled, locked) = state.app_lock.tray_snapshot();
    let lock_item_enabled = crate::tray::lock_menu_enabled(enabled, locked);
    crate::tray::sync_tray_lock_item(app, lock_item_enabled);
}

/// 广播 `app-lock://changed` 状态变更事件（载荷零秘密、零主机名、零用户名、零路径）。
fn emit_app_lock_changed(app: &AppHandle, status: &AppLockStatusDto) {
    if let Err(e) = app.emit(APP_LOCK_CHANGED_EVENT, status) {
        log::warn!("emit app-lock://changed failed: {e}");
    }
}

/// 执行锁定副作用：在 `app_lock_transition` 串行锁下切换 `EmitGate` 为缓冲、
/// 取消挂起提示、可选联动锁库、遮蔽副窗 OS 标题、置灰托盘菜单并广播 `app-lock://changed`。
pub(crate) async fn perform_app_lock(
    app: &AppHandle,
    state: &AppState,
) -> Result<AppLockStatusDto, AppLockError> {
    let _transition = state.app_lock_transition.lock().await;
    let (newly_locked, lock_vault) = state.app_lock.mark_locked()?;
    if newly_locked {
        // Phase 3：严格非阻塞锁屏断连与瞬态配对秘密擦除（严禁 await lan_lifecycle_lock 或 JoinHandle）。
        state.lan_sync.on_app_lock();
        {
            let mut gate = state.emit_gate.lock().await;
            gate.enter_buffering();
        }
        state.cancel_pending_prompts();
        state.monitor.clear_all();
        if lock_vault {
            state.lock_vault_and_teardown().await;
        }
        mask_popout_title(app);
        sync_tray_lock_from_state(app, state);
        let status = state.app_lock_status_dto();
        emit_app_lock_changed(app, &status);
        return Ok(status);
    }
    Ok(state.app_lock_status_dto())
}

/// 托盘右键菜单「锁定应用」入口（无 `State` 注入封装）。
#[cfg(desktop)]
pub(crate) async fn perform_app_lock_from_tray(
    app: &AppHandle,
    state: &AppState,
) -> Result<AppLockStatusDto, AppLockError> {
    perform_app_lock(app, state).await
}

/// 在调用方已持有 `app_lock_transition` 串行锁的前提下，于单一 `emit_gate` 锁内
/// 二次确认 `!is_app_locked()` 后 FIFO 冲刷所有暂存 `Output`（含截断提示）及 `Closed`
/// 并切回 `Live`，随后恢复副窗标题、刷新托盘菜单并广播解锁事件（C-2）。
async fn flush_emit_gate_and_notify(app: &AppHandle, state: &AppState) -> AppLockStatusDto {
    let flushed = {
        let mut gate = state.emit_gate.lock().await;
        if state.is_app_locked() {
            // 防御性兜底：若仍处于锁定态，严禁冲刷缓冲输出给 WebView。
            gate.enter_buffering();
            false
        } else {
            let batch = gate.take_and_go_live();
            for (id, data) in batch.outputs {
                let _ = app.emit(&format!("session://output/{id}"), data);
            }
            for (id, failure) in batch.closed {
                let _ = app.emit(&format!("session://closed/{id}"), failure);
            }
            true
        }
    };
    if flushed && !state.is_app_locked() {
        restore_popout_title(app).await;
        // Phase 3：解锁完成后若已启用局域网同步，非阻塞恢复监听。
        crate::lan_sync_commands::LanSyncRuntime::ensure_started_if_enabled(
            crate::lan_sync_commands::LanSyncCtx::from_state(state),
        );
    }
    sync_tray_lock_from_state(app, state);
    let status = state.app_lock_status_dto();
    emit_app_lock_changed(app, &status);
    status
}

/// 持久化退避状态（仅在 `!corrupt` 时由 `record_verify_failure` 返回待写副本）。
async fn persist_app_lock_file_opt(path: PathBuf, file: Option<tk_core::app_lock::AppLockFile>) {
    let Some(file) = file else { return };
    if let Err(err) = tokio::task::spawn_blocking(move || save_app_lock_ensuring_parent(&path, &file))
        .await
        .map_err(|_| AppLockError::new(AppLockErrorCode::Io))
        .and_then(|res| res)
    {
        log::warn!("app_lock_persist_throttle failed code={:?}", err.code);
    }
}

/// 在 `app_lock_transition` 串行锁下复核 `ensure_unlocked()` 并执行变异落盘与内存提交（C-1）。
async fn commit_mutation_if_unlocked<F>(
    state: &AppState,
    disk_op: F,
    on_committed: impl FnOnce(),
) -> Result<(), AppLockError>
where
    F: FnOnce() -> Result<(), AppLockError> + Send + 'static,
{
    let _transition = state.app_lock_transition.lock().await;
    state
        .ensure_unlocked()
        .map_err(|_| AppLockError::locked())?;
    tokio::task::spawn_blocking(disk_op)
        .await
        .map_err(|_| AppLockError::new(AppLockErrorCode::Io))??;
    on_committed();
    Ok(())
}

/// 查询当前本地应用锁状态（白名单；零秘密、零主机名、零用户名、零路径）。
#[tauri::command]
pub fn app_lock_status(state: State<'_, AppState>) -> AppLockStatusDto {
    state.app_lock_status_dto()
}

/// 启用本地应用锁（门禁命令：锁定态拒绝；C-1 共享单飞 + 写盘前二次 `ensure_unlocked()`）。
#[tauri::command]
pub async fn app_lock_enable(
    passphrase: Zeroizing<String>,
    idle_timeout_minutes: Option<u32>,
    lock_on_startup: Option<bool>,
    lock_vault_on_lock: Option<bool>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<AppLockStatusDto, AppLockError> {
    let _guard = state.app_lock.try_acquire_verify()?;
    state
        .ensure_unlocked()
        .map_err(|_| AppLockError::locked())?;
    if state.app_lock.current_file().is_some() || state.app_lock.is_corrupt() {
        return Err(AppLockError::invalid_state());
    }
    let timeout = idle_timeout_minutes.unwrap_or(tk_core::app_lock::APP_LOCK_DEFAULT_IDLE_TIMEOUT_MINUTES);
    if !is_valid_idle_timeout(timeout) {
        return Err(AppLockError::invalid_state());
    }
    let on_startup = lock_on_startup.unwrap_or(true);
    let vault_on_lock = lock_vault_on_lock.unwrap_or(false);
    let now_ms = now_unix_millis();
    let new_file =
        create_enabled_file_blocking(passphrase, timeout, on_startup, vault_on_lock, now_ms)
            .await?;
    let path = state.app_lock.path().to_path_buf();
    let to_save = new_file.clone();
    commit_mutation_if_unlocked(
        state.inner(),
        move || save_app_lock_ensuring_parent(&path, &to_save),
        || {
            state
                .app_lock
                .apply_enabled_file(new_file, Instant::now(), now_ms);
        },
    )
    .await?;
    sync_tray_lock_from_state(&app, state.inner());
    let status = state.app_lock_status_dto();
    emit_app_lock_changed(&app, &status);
    Ok(status)
}

/// 解锁本地应用锁（白名单；共享单飞与退避；`spawn_blocking` 跑 PBKDF2；C-2 `transition_lock`）。
#[tauri::command]
pub async fn app_lock_unlock(
    passphrase: Zeroizing<String>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<AppLockStatusDto, AppLockError> {
    let _guard = state.app_lock.try_acquire_verify()?;
    if state.app_lock.is_corrupt() {
        return Err(AppLockError::new(AppLockErrorCode::Corrupt));
    }
    let Some(current_file) = state.app_lock.current_file() else {
        return Err(AppLockError::invalid_state());
    };
    if !state.is_app_locked() {
        return Ok(state.app_lock_status_dto());
    }
    state.app_lock.check_throttle(Instant::now())?;
    check_passphrase_input_len(passphrase.as_str())?;
    match verify_passphrase_blocking(passphrase, current_file).await {
        Ok(()) => {
            let _transition = state.app_lock_transition.lock().await;
            let now_i = Instant::now();
            let now_ms = now_unix_millis();
            let clear_file = state.app_lock.record_verify_success(now_i, now_ms);
            persist_app_lock_file_opt(state.app_lock.path().to_path_buf(), clear_file).await;
            state.app_lock.mark_unlocked(now_i, now_ms);
            Ok(flush_emit_gate_and_notify(&app, state.inner()).await)
        }
        Err(err) if err.code == AppLockErrorCode::BadPassphrase => {
            let (persist_file, attempts, retry_after) =
                state.app_lock.record_verify_failure(Instant::now(), now_unix_millis());
            persist_app_lock_file_opt(state.app_lock.path().to_path_buf(), persist_file).await;
            if retry_after > 0 {
                Err(AppLockError::throttled(retry_after, attempts))
            } else {
                Err(AppLockError::with_throttle(
                    AppLockErrorCode::BadPassphrase,
                    0,
                    attempts,
                ))
            }
        }
        Err(err) => Err(err),
    }
}

/// 主动锁定应用（白名单；幂等；未启用返回 `invalid_state`）。
#[tauri::command]
pub async fn app_lock_lock(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<AppLockStatusDto, AppLockError> {
    perform_app_lock(&app, state.inner()).await
}

/// 前端节流上报真实交互活动（白名单；锁定/未启用态安全 no-op）。
#[tauri::command]
pub fn app_lock_activity(state: State<'_, AppState>) -> Result<(), AppLockError> {
    state
        .app_lock
        .record_activity(Instant::now(), now_unix_millis());
    Ok(())
}

/// 修改锁屏口令（门禁命令；C-1 共享单飞 + 写盘前二次 `ensure_unlocked()`）。
#[tauri::command]
pub async fn app_lock_change_passphrase(
    current_passphrase: Zeroizing<String>,
    new_passphrase: Zeroizing<String>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<AppLockStatusDto, AppLockError> {
    let _guard = state.app_lock.try_acquire_verify()?;
    state
        .ensure_unlocked()
        .map_err(|_| AppLockError::locked())?;
    if state.app_lock.is_corrupt() {
        return Err(AppLockError::new(AppLockErrorCode::Corrupt));
    }
    let Some(current_file) = state.app_lock.current_file() else {
        return Err(AppLockError::invalid_state());
    };
    state.app_lock.check_throttle(Instant::now())?;
    check_passphrase_input_len(current_passphrase.as_str())?;
    check_passphrase_input_len(new_passphrase.as_str())?;
    tk_core::app_lock::validate_lock_passphrase(new_passphrase.as_str())?;

    match verify_passphrase_blocking(current_passphrase, current_file.clone()).await {
        Ok(()) => {
            let now_i = Instant::now();
            let now_ms = now_unix_millis();
            let new_file = create_enabled_file_blocking(
                new_passphrase,
                current_file.idle_timeout_minutes,
                current_file.lock_on_startup,
                current_file.lock_vault_on_lock,
                now_ms,
            )
            .await?;
            let path = state.app_lock.path().to_path_buf();
            let to_save = new_file.clone();
            commit_mutation_if_unlocked(
                state.inner(),
                move || save_app_lock_ensuring_parent(&path, &to_save),
                || {
                    let _ = state.app_lock.record_verify_success(now_i, now_ms);
                    state.app_lock.apply_updated_file(new_file);
                },
            )
            .await?;
            let status = state.app_lock_status_dto();
            emit_app_lock_changed(&app, &status);
            Ok(status)
        }
        Err(err) if err.code == AppLockErrorCode::BadPassphrase => {
            let (persist_file, attempts, retry_after) =
                state.app_lock.record_verify_failure(Instant::now(), now_unix_millis());
            persist_app_lock_file_opt(state.app_lock.path().to_path_buf(), persist_file).await;
            if retry_after > 0 {
                Err(AppLockError::throttled(retry_after, attempts))
            } else {
                Err(AppLockError::with_throttle(
                    AppLockErrorCode::BadPassphrase,
                    0,
                    attempts,
                ))
            }
        }
        Err(err) => Err(err),
    }
}

/// 关闭应用锁并原子删除 `app_lock.json`（门禁命令；C-1 共享单飞 + 删盘前二次 `ensure_unlocked()`）。
#[tauri::command]
pub async fn app_lock_disable(
    current_passphrase: Zeroizing<String>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<AppLockStatusDto, AppLockError> {
    let _guard = state.app_lock.try_acquire_verify()?;
    state
        .ensure_unlocked()
        .map_err(|_| AppLockError::locked())?;
    if state.app_lock.is_corrupt() {
        return Err(AppLockError::new(AppLockErrorCode::Corrupt));
    }
    let Some(current_file) = state.app_lock.current_file() else {
        return Err(AppLockError::invalid_state());
    };
    state.app_lock.check_throttle(Instant::now())?;
    check_passphrase_input_len(current_passphrase.as_str())?;

    match verify_passphrase_blocking(current_passphrase, current_file).await {
        Ok(()) => {
            let path = state.app_lock.path().to_path_buf();
            commit_mutation_if_unlocked(
                state.inner(),
                move || {
                    tk_core::app_lock::delete_app_lock(&path)
                        .map(|_| ())
                        .map_err(Into::into)
                },
                || {
                    state
                        .app_lock
                        .apply_disabled(Instant::now(), now_unix_millis());
                },
            )
            .await?;
            sync_tray_lock_from_state(&app, state.inner());
            let status = state.app_lock_status_dto();
            emit_app_lock_changed(&app, &status);
            Ok(status)
        }
        Err(err) if err.code == AppLockErrorCode::BadPassphrase => {
            let (persist_file, attempts, retry_after) =
                state.app_lock.record_verify_failure(Instant::now(), now_unix_millis());
            persist_app_lock_file_opt(state.app_lock.path().to_path_buf(), persist_file).await;
            if retry_after > 0 {
                Err(AppLockError::throttled(retry_after, attempts))
            } else {
                Err(AppLockError::with_throttle(
                    AppLockErrorCode::BadPassphrase,
                    0,
                    attempts,
                ))
            }
        }
        Err(err) => Err(err),
    }
}

/// 更新应用锁策略设置（门禁命令；C-1 始终先获单飞守卫再读 `current_file`，
/// 写盘前二次 `ensure_unlocked()`；I-3 关闭联动锁库也视为放宽需验密）。
#[tauri::command]
pub async fn app_lock_update_settings(
    idle_timeout_minutes: u32,
    lock_on_startup: bool,
    lock_vault_on_lock: bool,
    current_passphrase: Option<Zeroizing<String>>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<AppLockStatusDto, AppLockError> {
    let _guard = state.app_lock.try_acquire_verify()?;
    state
        .ensure_unlocked()
        .map_err(|_| AppLockError::locked())?;
    if !is_valid_idle_timeout(idle_timeout_minutes) {
        return Err(AppLockError::invalid_state());
    }
    let Some(current_file) = state.app_lock.current_file() else {
        return Err(AppLockError::invalid_state());
    };
    let needs_verify = settings_change_requires_passphrase(
        current_file.idle_timeout_minutes,
        current_file.lock_on_startup,
        current_file.lock_vault_on_lock,
        idle_timeout_minutes,
        lock_on_startup,
        lock_vault_on_lock,
    );
    if needs_verify {
        state.app_lock.check_throttle(Instant::now())?;
        let Some(pass) = current_passphrase else {
            return Err(AppLockError::new(AppLockErrorCode::BadPassphrase));
        };
        check_passphrase_input_len(pass.as_str())?;
        if let Err(err) = verify_passphrase_blocking(pass, current_file.clone()).await {
            if err.code == AppLockErrorCode::BadPassphrase {
                let (persist_file, attempts, retry_after) =
                    state.app_lock.record_verify_failure(Instant::now(), now_unix_millis());
                persist_app_lock_file_opt(state.app_lock.path().to_path_buf(), persist_file).await;
                if retry_after > 0 {
                    return Err(AppLockError::throttled(retry_after, attempts));
                }
                return Err(AppLockError::with_throttle(
                    AppLockErrorCode::BadPassphrase,
                    0,
                    attempts,
                ));
            }
            return Err(err);
        }
    }
    let now_i = Instant::now();
    let now_ms = now_unix_millis();
    let mut updated = current_file;
    updated.idle_timeout_minutes = idle_timeout_minutes;
    updated.lock_on_startup = lock_on_startup;
    updated.lock_vault_on_lock = lock_vault_on_lock;
    updated.updated_at_unix_ms = now_ms;
    if needs_verify {
        updated.failed_attempts = 0;
        updated.cooldown_until_unix_ms = None;
    }
    let path = state.app_lock.path().to_path_buf();
    let to_save = updated.clone();
    commit_mutation_if_unlocked(
        state.inner(),
        move || save_app_lock_ensuring_parent(&path, &to_save),
        || {
            if needs_verify {
                let _ = state.app_lock.record_verify_success(now_i, now_ms);
            }
            state.app_lock.apply_updated_file(updated);
        },
    )
    .await?;
    let status = state.app_lock_status_dto();
    emit_app_lock_changed(&app, &status);
    Ok(status)
}

/// 损坏态主口令重置前先派生新口令文件（I-4：失败不碰磁盘上原损坏文件），
/// 成功后再备份移除原损坏文件并写入新文件。
async fn commit_reset_with_master_files(
    path: PathBuf,
    is_corrupt: bool,
    prev_file: Option<tk_core::app_lock::AppLockFile>,
    new_passphrase: Option<Zeroizing<String>>,
    now_ms: u64,
) -> Result<Option<tk_core::app_lock::AppLockFile>, AppLockError> {
    // 1. 先在纯计算路径完成新口令校验与 600k PBKDF2 派生（零磁盘副作用）。
    let prepared_file = if let Some(np) = new_passphrase {
        let (timeout, on_startup, vault_on_lock) = match prev_file {
            Some(f) => (f.idle_timeout_minutes, f.lock_on_startup, f.lock_vault_on_lock),
            None => (
                tk_core::app_lock::APP_LOCK_DEFAULT_IDLE_TIMEOUT_MINUTES,
                true,
                false,
            ),
        };
        Some(create_enabled_file_blocking(np, timeout, on_startup, vault_on_lock, now_ms).await?)
    } else {
        None
    };

    // 2. 派生成功后，损坏态先留 `.bak-corrupt-*` 再写入新文件（或保持删除禁用）。
    let saved = prepared_file.clone();
    tokio::task::spawn_blocking(move || -> Result<(), AppLockError> {
        if is_corrupt {
            tk_core::app_lock::backup_and_remove_app_lock(&path, "corrupt")?;
        }
        match saved {
            Some(file) => save_app_lock_ensuring_parent(&path, &file)?,
            None => {
                if !is_corrupt {
                    tk_core::app_lock::delete_app_lock(&path)?;
                }
            }
        }
        Ok(())
    })
    .await
    .map_err(|_| AppLockError::new(AppLockErrorCode::Io))??;

    Ok(prepared_file)
}

/// 模式 A：凭凭证库主口令重置本地应用锁（白名单；共享单飞与退避；损坏态先派生再留 `.bak-corrupt-*`）。
#[tauri::command]
pub async fn app_lock_reset_with_vault_master(
    master_password: Zeroizing<String>,
    new_passphrase: Option<Zeroizing<String>>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<AppLockStatusDto, AppLockError> {
    let _guard = state.app_lock.try_acquire_verify()?;
    if state.app_lock.current_file().is_none() && !state.app_lock.is_corrupt() {
        return Err(AppLockError::invalid_state());
    }
    state.app_lock.check_throttle(Instant::now())?;
    check_passphrase_input_len(master_password.as_str())?;
    if let Some(ref np) = new_passphrase {
        check_passphrase_input_len(np.as_str())?;
        tk_core::app_lock::validate_lock_passphrase(np.as_str())?;
    }
    let vault_snap = state.vault_recovery_snapshot();
    if vault_snap.vault_state == "missing" {
        return Err(AppLockError::invalid_state());
    }
    if vault_snap.vault_corrupt {
        return Err(AppLockError::new(AppLockErrorCode::VaultCorrupt));
    }
    if !vault_snap.has_vault_master {
        return Err(AppLockError::invalid_state());
    }
    let vault_path = state.data_dir.join("vault.json");
    let master_check = tokio::task::spawn_blocking(move || {
        CredentialStore::open(&vault_path, master_password.as_str()).map(|_| ())
    })
    .await
    .map_err(|_| AppLockError::new(AppLockErrorCode::Io))?;
    match master_check {
        Ok(()) => {}
        Err(CredError::BadPassword) => {
            let (persist_file, attempts, retry_after) =
                state.app_lock.record_verify_failure(Instant::now(), now_unix_millis());
            // C3：corrupt 态 persist_file 恒为 None，绝不覆写原 app_lock.json！
            persist_app_lock_file_opt(state.app_lock.path().to_path_buf(), persist_file).await;
            if retry_after > 0 {
                return Err(AppLockError::throttled(retry_after, attempts));
            }
            return Err(AppLockError::with_throttle(
                AppLockErrorCode::BadVaultMaster,
                0,
                attempts,
            ));
        }
        Err(CredError::Corrupt(_)) | Err(CredError::MachineKeyUnavailable(_)) => {
            return Err(AppLockError::new(AppLockErrorCode::VaultCorrupt));
        }
        Err(CredError::Io(e)) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(AppLockError::invalid_state());
        }
        Err(CredError::Io(_)) => {
            return Err(AppLockError::new(AppLockErrorCode::Io));
        }
    }

    let _transition = state.app_lock_transition.lock().await;
    let path = state.app_lock.path().to_path_buf();
    let is_corrupt = state.app_lock.is_corrupt();
    let prev_file = state.app_lock.current_file();
    let now_i = Instant::now();
    let now_ms = now_unix_millis();
    let new_file =
        commit_reset_with_master_files(path, is_corrupt, prev_file, new_passphrase, now_ms).await?;
    if let Some(file) = new_file {
        state.app_lock.apply_enabled_file(file, now_i, now_ms);
    } else {
        state.app_lock.apply_disabled(now_i, now_ms);
    }
    Ok(flush_emit_gate_and_notify(&app, state.inner()).await)
}

/// 模式 B / `VaultSlot::Missing` / 模式 A 双损坏降级：显式确认破坏性重置（白名单；
/// C-1/M-4：获取共享单飞守卫，`symlink_metadata` 移入 `spawn_blocking`，非 `NotFound` 一律 fail-closed）。
#[tauri::command]
pub async fn app_lock_reset_destructive(
    confirm_text: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<AppLockStatusDto, AppLockError> {
    let _guard = state.app_lock.try_acquire_verify()?;
    if !is_confirm_text_valid(&confirm_text) {
        return Err(AppLockError::new(AppLockErrorCode::ConfirmMismatch));
    }
    let _transition = state.app_lock_transition.lock().await;
    let is_corrupt = state.app_lock.is_corrupt();
    if state.app_lock.current_file().is_none() && !is_corrupt {
        return Err(AppLockError::invalid_state());
    }
    // 先在 spawn_blocking 备份并移除 app_lock.json（仅 NotFound 跳过，其余错误一律中止重置）。
    let path = state.app_lock.path().to_path_buf();
    let tag = if is_corrupt { "corrupt" } else { "reset" };
    tokio::task::spawn_blocking(move || backup_and_remove_app_lock_if_exists(&path, tag))
        .await
        .map_err(|_| AppLockError::new(AppLockErrorCode::Io))??;
    // 断开全部会话、暂停传输、停止隧道、取消 pending 提示、锁回凭证库。
    state.cancel_pending_prompts();
    state.lock_vault_and_teardown().await;
    state
        .app_lock
        .apply_disabled(Instant::now(), now_unix_millis());
    Ok(flush_emit_gate_and_notify(&app, state.inner()).await)
}

/// 聚焦主窗口（白名单；供 `SftpPopout` 点击「前往主窗口解锁」）。
#[tauri::command]
pub fn app_lock_focus_main(app: AppHandle) -> Result<(), AppLockError> {
    crate::tray::show_main_window(&app);
    Ok(())
}

/// 标记 `UpdateDialog` 是否处于 `installing` 阶段（白名单 I7；暂缓自动空闲锁，不阻断手动锁）。
#[tauri::command]
pub fn app_lock_set_update_busy(
    busy: bool,
    state: State<'_, AppState>,
) -> Result<(), AppLockError> {
    state.app_lock.set_update_busy(busy);
    Ok(())
}

#[cfg(test)]
mod tray_command_tests {
  use crate::tray::{TrayAction, tray_action};

  /// 命令即决策核心的薄封装：幂等语义由 tray_action 保证（托盘实际创建/
  /// 移除需要真实 AppHandle，由真实窗口验收 G1 覆盖）。
  #[test]
  fn tray_sync_semantics_are_idempotent() {
    assert_eq!(tray_action(false, true), TrayAction::Create);
    assert_eq!(tray_action(true, false), TrayAction::Remove);
    assert_eq!(tray_action(true, true), TrayAction::Noop);
    assert_eq!(tray_action(false, false), TrayAction::Noop);
  }
}

#[cfg(test)]
mod sec1_task3_tests {
    use super::*;
    use crate::native_confirm::FakeConfirmation;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const MASTER: &str = "correct horse battery staple";

    fn temp_dir(label: &str) -> PathBuf {
        static SEQ: AtomicUsize = AtomicUsize::new(0);
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "tktermial-sec1-t3-{label}-{}-{nanos}-{n}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn sample_cred(name: &str) -> Credential {
        Credential {
            id: uuid::Uuid::nil(),
            name: name.to_string(),
            kind: CredentialKind::Password {
                secret: Zeroizing::new(b"S3cret!".to_vec()),
            },
            totp: None,
        }
    }

    fn sample_target(host: &str, port: u16, username: &str) -> CredentialTarget {
        CredentialTarget {
            host: host.to_string(),
            port,
            username: username.to_string(),
        }
    }

    fn make_bookmark(
        id: uuid::Uuid,
        name: &str,
        host: &str,
        port: u16,
        username: &str,
        credential_id: Option<uuid::Uuid>,
    ) -> Bookmark {
        Bookmark {
            id,
            name: name.to_string(),
            group_id: None,
            host: host.to_string(),
            port,
            username: username.to_string(),
            credential_id,
            color: None,
            favorite: false,
            last_connected_at: None,
            tunnels: Vec::new(),
        }
    }

    fn host_fixture(state: &AppState) -> (Bookmark, uuid::Uuid) {
        let owner_id = uuid::Uuid::new_v4();
        let target = sample_target("10.0.0.8", 22, "ops");
        let cred_id = state
            .vault_add(sample_cred("prod-cred"), Some((owner_id, target)))
            .expect("add host-owned");
        let bm = make_bookmark(owner_id, "prod", "10.0.0.8", 22, "ops", Some(cred_id));
        state.bookmarks.upsert(bm.clone()).expect("upsert bm");
        (bm, cred_id)
    }

    fn snapshot_vault(
        state: &AppState,
    ) -> (
        Vec<Credential>,
        HashMap<uuid::Uuid, HostBinding>,
        BTreeSet<uuid::Uuid>,
    ) {
        let slot = state.vault.lock().expect("vault slot");
        let VaultSlot::Unlocked { store, .. } = &*slot else {
            panic!("vault must be unlocked");
        };
        store.document_snapshot()
    }

    fn seed_legacy(state: &AppState, cred_id: uuid::Uuid, owner_id: uuid::Uuid) {
        let slot = state.vault.lock().expect("vault slot");
        let VaultSlot::Unlocked { store, .. } = &*slot else {
            panic!("unlocked");
        };
        store
            .bind_owner_legacy(cred_id, owner_id)
            .expect("bind legacy");
        store.save().expect("save legacy");
    }

    /// R14: 守卫 upsert 接受 → 绑定先持久化、书签后写；目标一致。
    #[tokio::test]
    async fn r14_confirmed_upsert_persists_binding_before_bookmark() {
        let dir = temp_dir("r14-order");
        let fake = FakeConfirmation::fixed(TargetConfirmationOutcome::Accepted);
        let state = AppState::init_with_confirmation(
            &dir,
            Arc::new(ConfirmationService::new(fake.clone())),
        )
        .expect("init");
        state.vault_create(MASTER).expect("create vault");
        let (mut bm, cred_id) = host_fixture(&state);
        bm.host = String::from("10.0.0.99");
        bm.port = 2222;
        bm.username = String::from("deploy");

        CONFIRMED_UPSERT_STEPS.with(|s| s.borrow_mut().clear());
        state
            .bookmarks_upsert_confirmed_target(bm.clone())
            .await
            .expect("accepted rebind succeeds");

        let steps = CONFIRMED_UPSERT_STEPS.with(|s| s.borrow().clone());
        assert_eq!(steps, vec!["binding_saved", "bookmark_saved"]);
        assert_eq!(fake.requests().len(), 1);
        assert_eq!(fake.requests()[0].action, TargetConfirmationAction::Rebind);
        assert_eq!(
            fake.requests()[0].old_target,
            Some(sample_target("10.0.0.8", 22, "ops"))
        );
        assert_eq!(
            fake.requests()[0].new_target,
            sample_target("10.0.0.99", 2222, "deploy")
        );

        drop(state);
        let reopened = AppState::init(&dir).expect("reinit");
        reopened.vault_unlock(MASTER).expect("unlock");
        let summary = reopened
            .vault_list()
            .expect("list")
            .into_iter()
            .find(|c| c.id == cred_id)
            .expect("cred");
        assert_eq!(
            summary.bound_target,
            Some(sample_target("10.0.0.99", 2222, "deploy"))
        );
        let saved_bm = reopened
            .bookmarks
            .list()
            .into_iter()
            .find(|b| b.id == bm.id)
            .expect("bm");
        assert_eq!(saved_bm.host, "10.0.0.99");
        assert_eq!(saved_bm.port, 2222);
        assert_eq!(saved_bm.username, "deploy");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// R15: 守卫 upsert 拒绝/不可用/前台/并发映射 → 零写入、两者不变。
    #[tokio::test]
    async fn r15_confirmed_upsert_rejection_and_error_mappings() {
        let dir = temp_dir("r15-reject");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");
        let (bm, cred_id) = host_fixture(&state);
        let mut moved = bm.clone();
        moved.host = String::from("10.0.0.77");

        let cases = [
            (
                TargetConfirmationOutcome::Rejected,
                "target_confirmation_cancelled:",
            ),
            (
                TargetConfirmationOutcome::Busy,
                "target_confirmation_in_progress:",
            ),
            (
                TargetConfirmationOutcome::Unavailable,
                "target_confirmation_unavailable:",
            ),
            (
                TargetConfirmationOutcome::RequiresForeground,
                "target_confirmation_requires_foreground:",
            ),
            (
                TargetConfirmationOutcome::TargetNotDisplayable,
                "target_confirmation_target_not_displayable:",
            ),
        ];

        for (outcome, expected_prefix) in cases {
            state.set_confirmation_for_test(Arc::new(ConfirmationService::new(
                FakeConfirmation::fixed(outcome),
            )));
            let err = state
                .bookmarks_upsert_confirmed_target(moved.clone())
                .await
                .expect_err("non-accepted must fail");
            assert!(
                err.to_string().starts_with(expected_prefix),
                "outcome={outcome:?} expected {expected_prefix}, got {err}"
            );
            let current_bm = state
                .bookmarks
                .list()
                .into_iter()
                .find(|b| b.id == bm.id)
                .expect("bm");
            assert_eq!(current_bm.host, "10.0.0.8");
            let summary = state
                .vault_list()
                .expect("list")
                .into_iter()
                .find(|c| c.id == cred_id)
                .expect("cred");
            assert_eq!(summary.bound_target, Some(sample_target("10.0.0.8", 22, "ops")));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// R16: 确认期间修改书签或绑定 → target_confirmation_stale:，零写入。
    #[tokio::test]
    async fn r16_confirmed_upsert_toctou_stale_rejects_without_write() {
        // Case A: 确认期间书签目标被外部修改。
        {
            let dir = temp_dir("r16-bm-stale");
            let state = Arc::new(AppState::init(&dir).expect("init"));
            state.vault_create(MASTER).expect("create vault");
            let (bm, cred_id) = host_fixture(&state);

            let bm_for_hook = bm.clone();
            let bookmarks_for_hook = Arc::clone(&state.bookmarks);
            let fake = FakeConfirmation::with_handler(move |_| {
                let mut concurrent = bm_for_hook.clone();
                concurrent.host = String::from("10.0.0.55");
                bookmarks_for_hook.upsert(concurrent).expect("concurrent bm edit");
                TargetConfirmationOutcome::Accepted
            });
            state.set_confirmation_for_test(Arc::new(ConfirmationService::new(fake)));

            let mut moved = bm.clone();
            moved.host = String::from("10.0.0.99");
            let err = state
                .bookmarks_upsert_confirmed_target(moved)
                .await
                .expect_err("stale bookmark must fail");
            assert!(
                err.to_string().starts_with("target_confirmation_stale:"),
                "got {err}"
            );
            let summary = state
                .vault_list()
                .expect("list")
                .into_iter()
                .find(|c| c.id == cred_id)
                .expect("cred");
            assert_eq!(
                summary.bound_target,
                Some(sample_target("10.0.0.8", 22, "ops")),
                "binding must stay old"
            );
            let _ = std::fs::remove_dir_all(&dir);
        }

        // Case B: 确认期间绑定被修改。
        {
            let dir = temp_dir("r16-binding-stale");
            let state = Arc::new(AppState::init(&dir).expect("init"));
            state.vault_create(MASTER).expect("create vault");
            let (bm, cred_id) = host_fixture(&state);

            let state_for_hook = Arc::clone(&state);
            let owner_id = bm.id;
            let fake = FakeConfirmation::with_handler(move |_| {
                let slot = state_for_hook.vault.lock().expect("vault slot");
                let VaultSlot::Unlocked { store, .. } = &*slot else {
                    panic!("unlocked");
                };
                store
                    .rebind_target(
                        cred_id,
                        owner_id,
                        sample_target("10.0.0.66", 22, "ops"),
                        Some(123),
                    )
                    .expect("concurrent rebind");
                TargetConfirmationOutcome::Accepted
            });
            state.set_confirmation_for_test(Arc::new(ConfirmationService::new(fake)));

            let mut moved = bm.clone();
            moved.host = String::from("10.0.0.99");
            let err = state
                .bookmarks_upsert_confirmed_target(moved)
                .await
                .expect_err("stale binding must fail");
            assert!(
                err.to_string().starts_with("target_confirmation_stale:"),
                "got {err}"
            );
            let current_bm = state
                .bookmarks
                .list()
                .into_iter()
                .find(|b| b.id == bm.id)
                .expect("bm");
            assert_eq!(current_bm.host, "10.0.0.8", "bookmark must stay old");
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    /// R17: 守卫 upsert 绑定保存失败 → 内存完整回滚（含 marker+binding）、书签不变。
    #[tokio::test]
    async fn r17_confirmed_upsert_binding_save_failure_rolls_back() {
        let dir = temp_dir("r17-save-fail");
        let fake = FakeConfirmation::fixed(TargetConfirmationOutcome::Accepted);
        let state = AppState::init_with_confirmation(
            &dir,
            Arc::new(ConfirmationService::new(fake)),
        )
        .expect("init");
        state.vault_create(MASTER).expect("create vault");
        let (bm, _cred_id) = host_fixture(&state);
        let before = snapshot_vault(&state);

        let vault_path = dir.join("vault.json");
        std::fs::remove_file(&vault_path).expect("remove vault");
        std::fs::create_dir(&vault_path).expect("block vault");

        let mut moved = bm.clone();
        moved.host = String::from("10.0.0.99");
        let err = state
            .bookmarks_upsert_confirmed_target(moved)
            .await
            .expect_err("save failure must fail");
        assert!(
            err.to_string().starts_with("target_binding_save_failed:"),
            "got {err}"
        );
        let after = snapshot_vault(&state);
        assert_eq!(after.1, before.1, "host_bindings rolled back");
        assert_eq!(after.2, before.2, "host_owned rolled back");
        assert_eq!(
            state
                .bookmarks
                .list()
                .into_iter()
                .find(|b| b.id == bm.id)
                .expect("bm")
                .host,
            "10.0.0.8"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// R18: 守卫 upsert 书签写入失败 → 回滚成功 `target_binding_not_applied:` /
    /// 回滚保存失败 `target_binding_recovery_incomplete:`（重开后目标不一致 fail closed）/
    /// `restore_document` 失败锁回 `Locked`。
    #[tokio::test]
    async fn r18_confirmed_upsert_bookmark_failure_rollback_paths() {
        // 1. 回滚成功 → target_binding_not_applied:（内存与磁盘均全旧）。
        {
            let dir = temp_dir("r18-not-applied");
            let fake = FakeConfirmation::fixed(TargetConfirmationOutcome::Accepted);
            let state = AppState::init_with_confirmation(
                &dir,
                Arc::new(ConfirmationService::new(fake)),
            )
            .expect("init");
            state.vault_create(MASTER).expect("create vault");
            let (bm, cred_id) = host_fixture(&state);

            let mut moved = bm.clone();
            moved.host = String::from("10.0.0.99");
            INJECT_CONFIRMED_UPSERT_BOOKMARK_FAIL.with(|c| c.set(true));
            let err = state
                .bookmarks_upsert_confirmed_target(moved)
                .await
                .expect_err("bookmark fail must roll back");
            INJECT_CONFIRMED_UPSERT_BOOKMARK_FAIL.with(|c| c.set(false));
            assert!(
                err.to_string().starts_with("target_binding_not_applied:"),
                "got {err}"
            );
            drop(state);
            let reopened = AppState::init(&dir).expect("reinit");
            reopened.vault_unlock(MASTER).expect("unlock");
            let summary = reopened
                .vault_list()
                .expect("list")
                .into_iter()
                .find(|c| c.id == cred_id)
                .expect("cred");
            assert_eq!(summary.bound_target, Some(sample_target("10.0.0.8", 22, "ops")));
            assert_eq!(
                reopened
                    .bookmarks
                    .list()
                    .into_iter()
                    .find(|b| b.id == bm.id)
                    .expect("bm")
                    .host,
                "10.0.0.8"
            );
            let _ = std::fs::remove_dir_all(&dir);
        }

        // 2. 回滚保存失败 → target_binding_recovery_incomplete:（磁盘绑定新/书签旧 → fail closed）。
        {
            let dir = temp_dir("r18-recovery-incomplete");
            let fake = FakeConfirmation::fixed(TargetConfirmationOutcome::Accepted);
            let state = AppState::init_with_confirmation(
                &dir,
                Arc::new(ConfirmationService::new(fake)),
            )
            .expect("init");
            state.vault_create(MASTER).expect("create vault");
            let (bm, cred_id) = host_fixture(&state);

            let mut moved = bm.clone();
            moved.host = String::from("10.0.0.99");
            INJECT_CONFIRMED_UPSERT_BOOKMARK_FAIL.with(|c| c.set(true));
            INJECT_CONFIRMED_UPSERT_ROLLBACK_SAVE_FAIL.with(|c| c.set(true));
            let err = state
                .bookmarks_upsert_confirmed_target(moved)
                .await
                .expect_err("rollback save fail must return recovery incomplete");
            INJECT_CONFIRMED_UPSERT_BOOKMARK_FAIL.with(|c| c.set(false));
            INJECT_CONFIRMED_UPSERT_ROLLBACK_SAVE_FAIL.with(|c| c.set(false));
            assert!(
                err.to_string().starts_with("target_binding_recovery_incomplete:"),
                "got {err}"
            );
            // I-T3-1: 回滚保存失败必须锁回 Locked 并清空 service，防止内存(旧)与磁盘(新)分裂。
            assert!(
                matches!(*state.vault.lock().expect("vault slot"), VaultSlot::Locked),
                "rollback save failure must lock vault slot"
            );
            assert!(
                state.service().is_none(),
                "rollback save failure must clear session service"
            );
            drop(state);

            // 重开后磁盘为“绑定新(10.0.0.99)、书签旧(10.0.0.8)”，使用路径 fail closed。
            let recovery_fake = FakeConfirmation::fixed(TargetConfirmationOutcome::Accepted);
            let reopened = AppState::init_with_confirmation(
                &dir,
                Arc::new(ConfirmationService::new(recovery_fake.clone())),
            )
            .expect("reinit");
            reopened.vault_unlock(MASTER).expect("unlock");
            let summary = reopened
                .vault_list()
                .expect("list")
                .into_iter()
                .find(|c| c.id == cred_id)
                .expect("cred");
            assert_eq!(summary.bound_target, Some(sample_target("10.0.0.99", 22, "ops")));
            assert_eq!(
                reopened
                    .bookmarks
                    .list()
                    .into_iter()
                    .find(|b| b.id == bm.id)
                    .expect("bm")
                    .host,
                "10.0.0.8"
            );
            let test_err = connection_test_with_state(
                &reopened,
                String::from("10.0.0.8"),
                22,
                String::from("ops"),
                ConnectionTestAuth::Credential {
                    id: cred_id,
                    bookmark_id: Some(bm.id),
                },
            )
            .await
            .expect_err("mismatched disk state must fail closed");
            assert!(
                test_err.to_string().starts_with("credential_target_mismatch:"),
                "got {test_err}"
            );

            // 同目标再次保存：绑定已是 Confirmed 新目标，无需再次弹框即可完成恢复。
            let mut recover_bm = bm.clone();
            recover_bm.host = String::from("10.0.0.99");
            reopened
                .bookmarks_upsert_confirmed_target(recover_bm)
                .await
                .expect("re-saving new target completes recovery without popup");
            assert!(
                recovery_fake.requests().is_empty(),
                "recovery save with already-confirmed target must not prompt"
            );
            assert_eq!(
                reopened
                    .bookmarks
                    .list()
                    .into_iter()
                    .find(|b| b.id == bm.id)
                    .expect("bm")
                    .host,
                "10.0.0.99"
            );
            let _ = std::fs::remove_dir_all(&dir);
        }

        // 3. restore_document 本身失败 → target_binding_recovery_incomplete: 且槽位锁回 Locked、service 清空。
        {
            let dir = temp_dir("r18-restore-fail-locks");
            let fake = FakeConfirmation::fixed(TargetConfirmationOutcome::Accepted);
            let state = AppState::init_with_confirmation(
                &dir,
                Arc::new(ConfirmationService::new(fake)),
            )
            .expect("init");
            state.vault_create(MASTER).expect("create vault");
            let (bm, _cred_id) = host_fixture(&state);

            let mut moved = bm.clone();
            moved.host = String::from("10.0.0.99");
            INJECT_CONFIRMED_UPSERT_BOOKMARK_FAIL.with(|c| c.set(true));
            INJECT_RESTORE_FAILURE.with(|c| c.set(true));
            let err = state
                .bookmarks_upsert_confirmed_target(moved)
                .await
                .expect_err("restore fail must lock vault");
            INJECT_CONFIRMED_UPSERT_BOOKMARK_FAIL.with(|c| c.set(false));
            INJECT_RESTORE_FAILURE.with(|c| c.set(false));
            assert!(
                err.to_string().starts_with("target_binding_recovery_incomplete:"),
                "got {err}"
            );
            assert_eq!(state.vault_status_snapshot().status, "locked");
            assert!(state.service().is_none());
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    /// R19: vault_convert_to_host 完整授权矩阵（接受/拒绝/陈旧/TargetNotDisplayable/
    /// 平台-前台-HWND-并发/host_owner_taken/Confirmed 同 owner 幂等/LegacyUnconfirmed 同 owner 必弹）。
    #[tokio::test]
    async fn r19_vault_convert_to_host_matrix() {
        let dir = temp_dir("r19-convert-matrix");
        let state = Arc::new(AppState::init(&dir).expect("init"));
        state.vault_create(MASTER).expect("create vault");

        // 1. M-T2-7: owner 已被其他凭证占用时，弹框前即报 host_owner_taken:。
        let (owned_bm, _owned_cred) = host_fixture(&state);
        let shared_cred = state.vault_add(sample_cred("shared-1"), None).expect("add shared");
        let counter_fake = FakeConfirmation::fixed(TargetConfirmationOutcome::Accepted);
        state.set_confirmation_for_test(Arc::new(ConfirmationService::new(counter_fake.clone())));
        let err = state
            .vault_convert_to_host(shared_cred, owned_bm.id)
            .await
            .expect_err("owner already taken must fail before popup");
        assert!(err.to_string().contains("host_owner_taken"), "got {err}");
        assert_eq!(counter_fake.requests().len(), 0, "must not prompt");

        // 2. 拒绝/不可用/前台/并发映射 → 保持 shared。
        let shared_bm = make_bookmark(
            uuid::Uuid::new_v4(),
            "s-host",
            "10.0.0.30",
            22,
            "ops",
            Some(shared_cred),
        );
        state.bookmarks.upsert(shared_bm.clone()).expect("upsert shared bm");
        for (outcome, expected) in [
            (TargetConfirmationOutcome::Rejected, "target_confirmation_cancelled:"),
            (TargetConfirmationOutcome::Busy, "target_confirmation_in_progress:"),
            (TargetConfirmationOutcome::Unavailable, "target_confirmation_unavailable:"),
            (
                TargetConfirmationOutcome::RequiresForeground,
                "target_confirmation_requires_foreground:",
            ),
            (
                TargetConfirmationOutcome::TargetNotDisplayable,
                "target_confirmation_target_not_displayable:",
            ),
        ] {
            state.set_confirmation_for_test(Arc::new(ConfirmationService::new(
                FakeConfirmation::fixed(outcome),
            )));
            let err = state
                .vault_convert_to_host(shared_cred, shared_bm.id)
                .await
                .expect_err("must reject");
            assert!(
                err.to_string().starts_with(expected),
                "expected {expected}, got {err}"
            );
            let s = state
                .vault_list()
                .expect("list")
                .into_iter()
                .find(|c| c.id == shared_cred)
                .unwrap();
            assert_eq!(s.scope, "shared");
        }

        // 3. TOCTOU 陈旧（确认期间书签目标改变）→ target_confirmation_stale:，保持 shared。
        let bm_clone = shared_bm.clone();
        let bms_clone = Arc::clone(&state.bookmarks);
        state.set_confirmation_for_test(Arc::new(ConfirmationService::new(
            FakeConfirmation::with_handler(move |_| {
                let mut changed = bm_clone.clone();
                changed.host = String::from("10.0.0.99");
                bms_clone.upsert(changed).expect("edit during confirm");
                TargetConfirmationOutcome::Accepted
            }),
        )));
        let err = state
            .vault_convert_to_host(shared_cred, shared_bm.id)
            .await
            .expect_err("stale must fail");
        assert!(err.to_string().starts_with("target_confirmation_stale:"), "got {err}");
        state.bookmarks.upsert(shared_bm.clone()).expect("restore bm");

        // 4. 接受 → Confirmed，且重复调用幂等不弹框。
        let accept_fake = FakeConfirmation::fixed(TargetConfirmationOutcome::Accepted);
        state.set_confirmation_for_test(Arc::new(ConfirmationService::new(accept_fake.clone())));
        let summary = state
            .vault_convert_to_host(shared_cred, shared_bm.id)
            .await
            .expect("convert ok");
        assert_eq!(summary.scope, "host");
        assert_eq!(summary.binding_state, Some("confirmed"));
        assert_eq!(
            summary.bound_target,
            Some(sample_target("10.0.0.30", 22, "ops"))
        );
        assert_eq!(accept_fake.requests().len(), 1);
        assert_eq!(
            accept_fake.requests()[0].action,
            TargetConfirmationAction::ConvertShared
        );

        let repeat = state
            .vault_convert_to_host(shared_cred, shared_bm.id)
            .await
            .expect("confirmed same-owner idempotent");
        assert_eq!(repeat.binding_state, Some("confirmed"));
        assert_eq!(accept_fake.requests().len(), 1, "must not prompt again");

        // 5. LegacyUnconfirmed 同 owner 必弹（不被 credential_for_owner 误挡）→ ConfirmLegacy。
        let legacy_cred = state.vault_add(sample_cred("legacy"), None).expect("add legacy");
        let legacy_bm = make_bookmark(
            uuid::Uuid::new_v4(),
            "l-host",
            "10.0.0.40",
            22,
            "ops",
            Some(legacy_cred),
        );
        state.bookmarks.upsert(legacy_bm.clone()).expect("upsert legacy bm");
        seed_legacy(&state, legacy_cred, legacy_bm.id);

        let legacy_fake = FakeConfirmation::fixed(TargetConfirmationOutcome::Accepted);
        state.set_confirmation_for_test(Arc::new(ConfirmationService::new(legacy_fake.clone())));
        let confirmed = state
            .vault_convert_to_host(legacy_cred, legacy_bm.id)
            .await
            .expect("legacy confirm via convert succeeds");
        assert_eq!(confirmed.binding_state, Some("confirmed"));
        assert_eq!(
            confirmed.bound_target,
            Some(sample_target("10.0.0.40", 22, "ops"))
        );
        assert_eq!(legacy_fake.requests().len(), 1);
        assert_eq!(
            legacy_fake.requests()[0].action,
            TargetConfirmationAction::ConfirmLegacy
        );

        // 6. I-T3-3: marker-only (missing) 凭证 → credential_binding_missing:，不弹框、不写盘。
        let missing_cred = state.vault_add(sample_cred("missing"), None).expect("add missing");
        let missing_bm = make_bookmark(
            uuid::Uuid::new_v4(),
            "missing-host",
            "10.0.0.45",
            22,
            "ops",
            Some(missing_cred),
        );
        state.bookmarks.upsert(missing_bm.clone()).expect("upsert missing bm");
        {
            let slot = state.vault.lock().expect("vault slot");
            let VaultSlot::Unlocked { store, .. } = &*slot else {
                panic!("unlocked");
            };
            let (c, b, mut o) = store.document_snapshot();
            o.insert(missing_cred);
            store.restore_document(c, b, o).expect("mark missing");
            store.save().expect("save missing");
        }
        let missing_fake = FakeConfirmation::fixed(TargetConfirmationOutcome::Accepted);
        state.set_confirmation_for_test(Arc::new(ConfirmationService::new(missing_fake.clone())));
        let err = state
            .vault_convert_to_host(missing_cred, missing_bm.id)
            .await
            .expect_err("marker-only convert must fail");
        assert!(
            err.to_string().starts_with("credential_binding_missing:"),
            "got {err}"
        );
        assert!(
            missing_fake.requests().is_empty(),
            "marker-only convert must not prompt"
        );
        let missing_summary = state
            .vault_list()
            .expect("list")
            .into_iter()
            .find(|c| c.id == missing_cred)
            .expect("missing summary");
        assert_eq!(missing_summary.binding_state, Some("missing"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// R32: bookmarks_upsert_confirmed_target 完整授权矩阵分支
    /// （未解锁、凭证不存在、非法 target、missing、切换走、同目标已确认免弹、遗留同目标必弹）。
    #[tokio::test]
    async fn r32_confirmed_upsert_authorization_matrix_branches() {
        let dir = temp_dir("r32-matrix");
        let fake = FakeConfirmation::fixed(TargetConfirmationOutcome::Accepted);
        let state = AppState::init_with_confirmation(
            &dir,
            Arc::new(ConfirmationService::new(fake.clone())),
        )
        .expect("init");

        // 1. 未解锁 → vault is locked，不弹框。
        let locked_bm = make_bookmark(uuid::Uuid::new_v4(), "locked", "10.0.0.1", 22, "ops", None);
        let err = state
            .bookmarks_upsert_confirmed_target(locked_bm)
            .await
            .expect_err("locked must fail");
        assert!(err.to_string().contains("vault is locked"), "got {err}");
        assert_eq!(fake.requests().len(), 0);

        state.vault_create(MASTER).expect("create vault");
        let (owned_bm, owned_cred) = host_fixture(&state);

        // 2. 凭证不存在 → credential not found，不弹框。
        let mut bad_cred = owned_bm.clone();
        bad_cred.credential_id = Some(uuid::Uuid::new_v4());
        let err = state
            .bookmarks_upsert_confirmed_target(bad_cred)
            .await
            .expect_err("unknown cred must fail");
        assert!(err.to_string().contains("credential not found"), "got {err}");
        assert_eq!(fake.requests().len(), 0);

        // 3. 非法 target (port = 0) → invalid target，不弹框。
        let mut bad_target = owned_bm.clone();
        bad_target.port = 0;
        let err = state
            .bookmarks_upsert_confirmed_target(bad_target)
            .await
            .expect_err("invalid target must fail");
        assert!(err.to_string().contains("invalid target"), "got {err}");
        assert_eq!(fake.requests().len(), 0);

        // 4. marker-only (missing) → credential_binding_missing:，不弹框。
        let missing_cred = state.vault_add(sample_cred("missing"), None).expect("add missing");
        {
            let slot = state.vault.lock().expect("vault slot");
            let VaultSlot::Unlocked { store, .. } = &*slot else {
                panic!("unlocked");
            };
            let (c, b, mut o) = store.document_snapshot();
            o.insert(missing_cred);
            store.restore_document(c, b, o).expect("mark missing");
            store.save().expect("save");
        }
        let missing_bm = make_bookmark(
            uuid::Uuid::new_v4(),
            "missing",
            "10.0.0.10",
            22,
            "ops",
            Some(missing_cred),
        );
        let err = state
            .bookmarks_upsert_confirmed_target(missing_bm)
            .await
            .expect_err("missing binding must fail");
        assert!(
            err.to_string().starts_with("credential_binding_missing:"),
            "got {err}"
        );
        assert_eq!(fake.requests().len(), 0);

        // 5. 同目标已确认（崩溃恢复）→ 免弹成功。
        state
            .bookmarks_upsert_confirmed_target(owned_bm.clone())
            .await
            .expect("same-target confirmed upsert succeeds without popup");
        assert_eq!(fake.requests().len(), 0);

        // 6. 切换走（不再引用旧绑定）→ 免弹成功。
        let mut switched = owned_bm.clone();
        switched.credential_id = None;
        switched.host = String::from("10.0.0.88");
        state
            .bookmarks_upsert_confirmed_target(switched.clone())
            .await
            .expect("switching away succeeds without popup");
        assert_eq!(fake.requests().len(), 0);
        let saved = state
            .bookmarks
            .list()
            .into_iter()
            .find(|b| b.id == owned_bm.id)
            .expect("bm");
        assert_eq!(saved.credential_id, None);
        assert_eq!(saved.host, "10.0.0.88");
        assert!(state.vault_list().expect("list").iter().any(|c| c.id == owned_cred));

        // 7. 遗留同目标保存 → 必弹 ConfirmLegacy。
        let legacy_cred = state.vault_add(sample_cred("legacy"), None).expect("add legacy");
        let legacy_bm = make_bookmark(
            uuid::Uuid::new_v4(),
            "legacy",
            "10.0.0.50",
            22,
            "ops",
            Some(legacy_cred),
        );
        state.bookmarks.upsert(legacy_bm.clone()).expect("seed legacy bm");
        seed_legacy(&state, legacy_cred, legacy_bm.id);

        state
            .bookmarks_upsert_confirmed_target(legacy_bm.clone())
            .await
            .expect("legacy same-target confirm succeeds");
        assert_eq!(fake.requests().len(), 1);
        assert_eq!(
            fake.requests()[0].action,
            TargetConfirmationAction::ConfirmLegacy
        );
        assert_eq!(fake.requests()[0].old_target, None);
        assert_eq!(
            fake.requests()[0].new_target,
            sample_target("10.0.0.50", 22, "ops")
        );
        let summary = state
            .vault_list()
            .expect("list")
            .into_iter()
            .find(|c| c.id == legacy_cred)
            .expect("legacy");
        assert_eq!(summary.binding_state, Some("confirmed"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// R33 (D5): 即使先通过 `vault_update` 更新了新秘密，修改 host-owned 目标
    /// 仍必须触发 `TargetConfirmationAction::Rebind` 原生确认；拒绝时不改写，
    /// 接受后更新目标并保留新秘密。
    #[tokio::test]
    async fn r33_new_secret_target_change_still_requires_native_confirmation() {
        let dir = temp_dir("r33-d5-new-secret");
        let reject_fake = FakeConfirmation::fixed(TargetConfirmationOutcome::Rejected);
        let state = AppState::init_with_confirmation(
            &dir,
            Arc::new(ConfirmationService::new(reject_fake.clone())),
        )
        .expect("init");
        state.vault_create(MASTER).expect("create vault");
        let (bm, cred_id) = host_fixture(&state);

        // 先更新为新秘密（不改变绑定目标）。
        let new_secret = CredentialKind::Password {
            secret: Zeroizing::new(b"NewS3cret!2026".to_vec()),
        };
        state
            .vault_update(
                cred_id,
                String::from("prod-cred"),
                Some(new_secret),
                false,
                TotpUpdate::Keep,
            )
            .expect("update credential secret");

        // 改目标仍必须触发原生 Rebind 确认；拒绝后书签与绑定均不变。
        let mut moved = bm.clone();
        moved.host = String::from("10.0.0.123");
        moved.port = 2222;
        let err = state
            .bookmarks_upsert_confirmed_target(moved.clone())
            .await
            .expect_err("D5 target change after new secret must still require confirmation");
        assert!(
            err.to_string().starts_with("target_confirmation_cancelled:"),
            "got {err}"
        );
        assert_eq!(reject_fake.requests().len(), 1);
        assert_eq!(
            reject_fake.requests()[0].action,
            TargetConfirmationAction::Rebind
        );
        assert_eq!(
            state
                .bookmarks
                .list()
                .into_iter()
                .find(|b| b.id == bm.id)
                .expect("bm")
                .host,
            "10.0.0.8"
        );
        let summary = state
            .vault_list()
            .expect("list")
            .into_iter()
            .find(|c| c.id == cred_id)
            .expect("cred");
        assert_eq!(summary.bound_target, Some(sample_target("10.0.0.8", 22, "ops")));

        // 接受后更新目标并保留新秘密。
        let accept_fake = FakeConfirmation::fixed(TargetConfirmationOutcome::Accepted);
        state.set_confirmation_for_test(Arc::new(ConfirmationService::new(accept_fake.clone())));
        state
            .bookmarks_upsert_confirmed_target(moved)
            .await
            .expect("accepted rebind succeeds");
        assert_eq!(accept_fake.requests().len(), 1);
        assert_eq!(
            accept_fake.requests()[0].action,
            TargetConfirmationAction::Rebind
        );
        let summary = state
            .vault_list()
            .expect("list")
            .into_iter()
            .find(|c| c.id == cred_id)
            .expect("cred");
        assert_eq!(
            summary.bound_target,
            Some(sample_target("10.0.0.123", 2222, "ops"))
        );
        {
            let slot = state.vault.lock().expect("vault slot");
            let VaultSlot::Unlocked { store, .. } = &*slot else {
                panic!("unlocked");
            };
            let stored = store.secret(cred_id).expect("read secret");
            match stored {
                CredentialKind::Password { secret } => {
                    assert_eq!(&secret[..], b"NewS3cret!2026");
                }
                CredentialKind::Key { .. } => panic!("expected password credential"),
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// M2b: `upsert_bookmark_validated` 拒绝非法隧道规则（不写盘）。
    #[test]
    fn m2b_upsert_bookmark_validated_rejects_invalid_tunnels() {
        let dir = temp_dir("m2b-upsert-invalid-tunnel");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create vault");
        let mut bm = make_bookmark(
            uuid::Uuid::new_v4(),
            "tunnel-host",
            "10.0.0.8",
            22,
            "ops",
            None,
        );
        bm.tunnels = vec![tk_core::model::TunnelRule {
            id: uuid::Uuid::new_v4(),
            kind: tk_core::model::TunnelKind::Local,
            bind_host: String::from("0.0.0.0"),
            bind_port: 8080,
            target_host: String::from("127.0.0.1"),
            target_port: 80,
            enabled: true,
        }];
        let err = state
            .upsert_bookmark_validated(bm)
            .expect_err("non-loopback local tunnel must be rejected");
        assert!(matches!(err, AppError::Store(_)), "got {err:?}");
        assert!(state.bookmarks.list().is_empty(), "must not persist invalid bookmark");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// M2b: `bookmarks_upsert_confirmed_target` 必须在 Stage 1（弹出 Win32 确认框之前）
    /// 拒绝非法隧道规则，绝不触发确认弹窗。
    #[tokio::test]
    async fn m2b_confirmed_target_rejects_invalid_tunnels_before_dialog() {
        let dir = temp_dir("m2b-confirmed-invalid-tunnel");
        let fake = FakeConfirmation::fixed(TargetConfirmationOutcome::Accepted);
        let state = AppState::init_with_confirmation(
            &dir,
            Arc::new(ConfirmationService::new(fake.clone())),
        )
        .expect("init");
        state.vault_create(MASTER).expect("create vault");
        let (bm, _cred_id) = host_fixture(&state);

        // 同时变更目标与附带非法隧道：必须在 Stage 1 直接拦截，不得弹确认框！
        let mut moved = bm.clone();
        moved.host = String::from("10.0.0.99");
        moved.tunnels = vec![tk_core::model::TunnelRule {
            id: uuid::Uuid::new_v4(),
            kind: tk_core::model::TunnelKind::Dynamic,
            bind_host: String::from("127.0.0.1"),
            bind_port: 1080,
            target_host: String::from("  "),
            target_port: 0,
            enabled: true,
        }];
        let err = state
            .bookmarks_upsert_confirmed_target(moved)
            .await
            .expect_err("invalid tunnels must fail in Stage 1");
        assert!(matches!(err, AppError::Store(_)), "got {err:?}");
        assert_eq!(
            fake.requests().len(),
            0,
            "native confirmation dialog must NOT be opened when tunnels are invalid"
        );
        // 原书签保持未改写。
        assert_eq!(
            state
                .bookmarks
                .list()
                .into_iter()
                .find(|b| b.id == bm.id)
                .expect("bm")
                .host,
            "10.0.0.8"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod m3_b3_totp_tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tk_core::ssh::{TwoFactorPromptItem};
    use tk_core::totp::{decode_secret_b32, encode_secret_b32, TotpConfig};

    const MASTER: &str = "Correct-Horse-Battery-99";
    const NEW_MASTER: &str = "Second-Strong-Passphrase-42";
    const RFC_SECRET_B32: &str = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
    const ALT_SECRET_B32: &str = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
    const WEAK_SECRET_B32: &str = "JBSWY3DPEHPK3PXP"; // 10 bytes = 80 bits

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "tktermial-m3b3-{label}-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn totp_cfg(secret_b32: &str, issuer: &str, account: &str) -> TotpConfig {
        TotpConfig {
            secret: decode_secret_b32(secret_b32).expect("decode secret"),
            issuer: Some(issuer.into()),
            account: Some(account.into()),
            algorithm: TotpAlgorithm::Sha1,
            digits: 6,
            period: 30,
        }
    }

    fn password_cred(id: uuid::Uuid, name: &str, totp: Option<TotpConfig>) -> Credential {
        Credential {
            id,
            name: name.into(),
            kind: CredentialKind::Password {
                secret: Zeroizing::new(b"pw-secret".to_vec()),
            },
            totp,
        }
    }

    fn write_age_vault_json(path: &Path, password: &str, doc: &serde_json::Value) {
        let json = serde_json::to_vec(doc).expect("serialize vault json");
        let encryptor =
            age::Encryptor::with_user_passphrase(SecretString::from(password.to_owned()));
        let mut ciphertext = Vec::new();
        let mut writer = encryptor.wrap_output(&mut ciphertext).expect("wrap age");
        writer.write_all(&json).expect("write json");
        writer.finish().expect("finish age");
        std::fs::write(path, ciphertext).expect("write vault.json");
    }

    fn totp_backup_names(dir: &Path) -> Vec<String> {
        let mut names = Vec::new();
        for entry in std::fs::read_dir(dir).expect("read dir") {
            let name = entry.expect("entry").file_name().to_string_lossy().into_owned();
            if name.starts_with("vault.json.bak-totp-") {
                names.push(name);
            }
        }
        names.sort();
        names
    }

    /// C1：vault_update 新增/替换/清除 TOTP 后无需重新解锁，
    /// credentials_list、totp_preview_code 与内存 index（connection_test 数据源）立即同步；
    /// 落盘失败时完整回滚 index.totp。
    #[test]
    fn c1_vault_update_syncs_index_totp_without_reunlock_and_rolls_back() {
        let dir = temp_dir("c1-sync");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create");
        let id = state
            .vault_add(password_cred(uuid::Uuid::nil(), "srv", None), None)
            .expect("add");

        // 初始无 TOTP
        let list = state.vault_list().expect("list");
        assert!(!list[0].has_totp);
        assert!(state.totp_preview_code_at(id, 59).is_err());

        // 1) 新增 TOTP（不重新解锁）
        let cfg1 = totp_cfg(RFC_SECRET_B32, "Ops", "alice");
        state
            .vault_update(id, "srv".into(), None, false, TotpUpdate::Replace(cfg1.clone()))
            .expect("add totp");
        let list = state.vault_list().expect("list after add");
        assert!(list[0].has_totp);
        assert_eq!(list[0].totp_issuer.as_deref(), Some("Ops"));
        assert_eq!(list[0].totp_account.as_deref(), Some("alice"));
        assert_eq!(list[0].totp_algorithm, Some(TotpAlgorithm::Sha1));
        assert_eq!(list[0].totp_digits, Some(6));
        assert_eq!(list[0].totp_period, Some(30));
        assert!(!list[0].totp_weak_secret);
        let summary_json = serde_json::to_string(&list[0]).expect("serialize summary");
        assert!(!summary_json.contains(RFC_SECRET_B32));
        let preview1 = state.totp_preview_code_at(id, 59).expect("preview1");
        assert!(!preview1.binding_warning);
        let expected1 = generate_totp_at(&cfg1, 59).expect("expected1").code;
        assert_eq!(preview1.code, expected1.as_str());
        assert!(!format!("{preview1:?}").contains(&preview1.code), "Debug must redact code");

        // 2) 替换 TOTP（不重新解锁）
        let cfg2 = totp_cfg(ALT_SECRET_B32, "Prod", "root");
        state
            .vault_update(id, "srv".into(), None, false, TotpUpdate::Replace(cfg2.clone()))
            .expect("replace totp");
        let list = state.vault_list().expect("list after replace");
        assert_eq!(list[0].totp_issuer.as_deref(), Some("Prod"));
        let preview2 = state.totp_preview_code_at(id, 59).expect("preview2");
        let expected2 = generate_totp_at(&cfg2, 59).expect("expected2").code;
        assert_eq!(preview2.code, expected2.as_str());
        assert_ne!(preview2.code, preview1.code);

        // 确认内存 index（connection_test 使用的同一来源）已同步最新 totp
        {
            let slot = state.vault.lock().expect("slot");
            let VaultSlot::Unlocked { index, .. } = &*slot else {
                panic!("must be unlocked");
            };
            assert_eq!(index[0].totp.as_ref(), Some(&cfg2));
        }

        // 3) 落盘失败时回滚 index.totp
        let vault_path = dir.join("vault.json");
        let disk_backup = std::fs::read(&vault_path).expect("read vault");
        std::fs::remove_file(&vault_path).expect("remove vault");
        std::fs::create_dir(&vault_path).expect("block vault");
        assert!(
            state
                .vault_update(id, "srv".into(), None, false, TotpUpdate::Clear)
                .is_err()
        );
        assert!(state.vault_list().expect("list after failed clear")[0].has_totp);
        assert_eq!(
            state.totp_preview_code_at(id, 59).expect("preview rolled back").code,
            expected2.as_str()
        );
        std::fs::remove_dir(&vault_path).expect("unblock");
        std::fs::write(&vault_path, disk_backup).expect("restore");

        // 4) 清除 TOTP（不重新解锁）
        state
            .vault_update(id, "srv".into(), None, false, TotpUpdate::Clear)
            .expect("clear totp");
        let list = state.vault_list().expect("list after clear");
        assert!(!list[0].has_totp);
        assert!(list[0].totp_issuer.is_none());
        assert!(state.totp_preview_code_at(id, 59).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// I5：vault_add 写前校验非法 TOTP，失败时不污染 store/index，且不回显秘密。
    #[test]
    fn i5_vault_add_rejects_invalid_totp_without_mutation() {
        let dir = temp_dir("i5-add-invalid");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create");
        let bad = Credential {
            id: uuid::Uuid::nil(),
            name: "bad-totp".into(),
            kind: CredentialKind::Password {
                secret: Zeroizing::new(b"pw".to_vec()),
            },
            totp: Some(TotpConfig {
                secret: Zeroizing::new(b"TINY_LEAK".to_vec()),
                issuer: Some("Ops".into()),
                account: None,
                algorithm: TotpAlgorithm::Sha1,
                digits: 6,
                period: 30,
            }),
        };
        let err = state.vault_add(bad, None).expect_err("invalid totp must fail");
        assert_eq!(err.to_string(), "store error: totp secret is too short");
        assert!(!err.to_string().contains("TINY_LEAK"));
        assert!(state.vault_list().expect("list").is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// I3 / R-TOTP-4：totp_preview_code 拒绝未解锁与 missing 绑定，
    /// 对 legacy_unconfirmed 返回 bindingWarning=true，对 confirmed/shared 返回 false。
    #[test]
    fn i3_totp_preview_code_enforces_lock_and_binding_states() {
        let dir = temp_dir("i3-preview");
        let state = AppState::init(&dir).expect("init");
        state.vault_create(MASTER).expect("create");
        let cfg = totp_cfg(RFC_SECRET_B32, "Ops", "alice");

        // shared
        let shared_id = state
            .vault_add(password_cred(uuid::Uuid::nil(), "shared", Some(cfg.clone())), None)
            .expect("add shared");
        let shared_prev = state.totp_preview_code_at(shared_id, 59).expect("shared preview");
        assert!(!shared_prev.binding_warning);

        // confirmed host-owned
        let confirmed_owner = uuid::Uuid::new_v4();
        let confirmed_id = state
            .vault_add(
                password_cred(uuid::Uuid::nil(), "confirmed", Some(cfg.clone())),
                Some((
                    confirmed_owner,
                    CredentialTarget {
                        host: "10.0.0.8".into(),
                        port: 22,
                        username: "ops".into(),
                    },
                )),
            )
            .expect("add confirmed");
        let confirmed_prev = state
            .totp_preview_code_at(confirmed_id, 59)
            .expect("confirmed preview");
        assert!(!confirmed_prev.binding_warning);

        // legacy_unconfirmed host-owned -> 允许本地预览，但 binding_warning = true
        let legacy_owner = uuid::Uuid::new_v4();
        let legacy_id = state
            .vault_add(password_cred(uuid::Uuid::nil(), "legacy", Some(cfg.clone())), None)
            .expect("add legacy");
        {
            let slot = state.vault.lock().expect("slot");
            let VaultSlot::Unlocked { store, .. } = &*slot else {
                panic!("unlocked");
            };
            store.bind_owner_legacy(legacy_id, legacy_owner).expect("legacy bind");
        }
        let legacy_prev = state.totp_preview_code_at(legacy_id, 59).expect("legacy preview");
        assert!(legacy_prev.binding_warning);

        // missing (marker-only) -> 拒绝
        let missing_id = state
            .vault_add(password_cred(uuid::Uuid::nil(), "missing", Some(cfg)), None)
            .expect("add missing");
        {
            let slot = state.vault.lock().expect("slot");
            let VaultSlot::Unlocked { store, .. } = &*slot else {
                panic!("unlocked");
            };
            let (creds, bindings, mut owned) = store.document_snapshot();
            owned.insert(missing_id);
            store.restore_document(creds, bindings, owned).expect("marker only");
        }
        let err = state
            .totp_preview_code_at(missing_id, 59)
            .expect_err("missing must fail");
        assert!(err.to_string().starts_with("credential_binding_missing:"), "got {err}");

        // locked -> 拒绝
        *state.vault.lock().expect("slot") = VaultSlot::Locked;
        let err = state
            .totp_preview_code_at(shared_id, 59)
            .expect_err("locked must fail");
        assert!(err.to_string().contains("locked"), "got {err}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// totp_parse_uri 返回非秘密元数据与弱密钥提醒，错误绝不回显 URI/秘密。
    #[test]
    fn totp_parse_uri_returns_metadata_without_secret() {
        let uri = format!(
            "otpauth://totp/Ops:alice?secret={WEAK_SECRET_B32}&issuer=Ops&algorithm=SHA256&digits=8&period=30"
        );
        let meta = totp_parse_uri_impl(uri).expect("parse valid uri");
        let json = serde_json::to_value(&meta).expect("serialize meta");
        assert_eq!(json["issuer"], "Ops");
        assert_eq!(json["account"], "alice");
        assert_eq!(json["algorithm"], "sha256");
        assert_eq!(json["digits"], 8);
        assert_eq!(json["period"], 30);
        assert_eq!(json["bitLength"], 80);
        assert_eq!(json["weakSecretWarning"], true);
        assert!(json.get("secret").is_none());
        assert!(json.get("secretB32").is_none());

        let bad_uri = format!("otpauth://hotp/Ops:bob?secret={RFC_SECRET_B32}");
        let err = totp_parse_uri_impl(bad_uri).expect_err("hotp rejected");
        assert_eq!(err.to_string(), "store error: hotp_not_supported");
        assert!(!err.to_string().contains(RFC_SECRET_B32));
    }

    /// C2：session_two_factor_respond 按 (token, challenge_id) 原子核销；
    /// 错误 challenge_id / 非法载荷不吞 pending；guard 仅清理自身轮次；事件载荷零秘密。
    #[tokio::test]
    async fn c2_two_factor_pending_atomic_resolution_and_validation() {
        let pending = Arc::new(Mutex::new(HashMap::new()));
        let info = TwoFactorPromptInfo {
            challenge_id: 2,
            name: "2FA".into(),
            instructions: "Verify".into(),
            prompts: vec![
                TwoFactorPromptItem {
                    prompt: "Password:".into(),
                    echo: false,
                    kind: KbdPromptKind::Password,
                },
                TwoFactorPromptItem {
                    prompt: "OTP:".into(),
                    echo: false,
                    kind: KbdPromptKind::Otp,
                },
            ],
            has_saved_totp: true,
            allow_saved_totp_slots: vec![1],
            auto_attempted_failed: false,
        };

        let (tx, mut rx) = tokio::sync::oneshot::channel();
        pending.lock().expect("lock").insert(
            "tok-a".into(),
            PendingTwoFactor {
                challenge_id: 2,
                info: info.clone(),
                sender: tx,
            },
        );

        // 旧 challenge_id 被拒绝，且不吞掉当前 pending
        assert!(resolve_two_factor_pending(&pending, "tok-a", 1, Some(vec!["p".into(), "1".into()]), None).is_err());
        assert!(pending.lock().expect("lock").contains_key("tok-a"));

        // 长度不匹配 / 控制符 / 超长 / 非 OTP 槽 useSavedTotpIndex 均拒绝且不吞 pending
        assert!(resolve_two_factor_pending(&pending, "tok-a", 2, Some(vec!["only-one".into()]), None).is_err());
        assert!(resolve_two_factor_pending(&pending, "tok-a", 2, Some(vec!["p\n".into(), "123456".into()]), None).is_err());
        assert!(resolve_two_factor_pending(&pending, "tok-a", 2, Some(vec!["a".repeat(1025), "123456".into()]), None).is_err());
        assert!(resolve_two_factor_pending(&pending, "tok-a", 2, Some(vec!["pw".into(), "".into()]), Some(0)).is_err());
        assert!(resolve_two_factor_pending(&pending, "tok-a", 2, Some(vec!["pw".into(), "".into()]), Some(9)).is_err());
        assert!(pending.lock().expect("lock").contains_key("tok-a"));

        // 旧轮次 guard drop 不得误删当前 challenge_id=2 条目
        {
            let _stale_guard = PendingTwoFactorGuard {
                pending: Arc::clone(&pending),
                token: "tok-a".into(),
                challenge_id: 1,
            };
        }
        assert!(pending.lock().expect("lock").contains_key("tok-a"));

        // 合法响应原子核销并送达；二次提交失败（防重放）
        resolve_two_factor_pending(
            &pending,
            "tok-a",
            2,
            Some(vec!["pw".into(), "ignored".into()]),
            Some(1),
        )
        .expect("valid respond");
        assert!(!pending.lock().expect("lock").contains_key("tok-a"));
        match rx.try_recv().expect("delivered") {
            TwoFactorDecision::Respond {
                responses,
                use_saved_totp_index,
            } => {
                assert_eq!(responses.len(), 2);
                assert_eq!(use_saved_totp_index, Some(1));
            }
            other => panic!("unexpected decision: {other:?}"),
        }
        assert!(resolve_two_factor_pending(&pending, "tok-a", 2, None, None).is_err());

        // 取消路径 + reporter 事件发送与返回后清理
        let emitted = Arc::new(AtomicUsize::new(0));
        let emitted_clone = Arc::clone(&emitted);
        let pending_clone = Arc::clone(&pending);
        let emit: TwoFactorEmitter = Arc::new(move |payload| {
            emitted_clone.fetch_add(1, Ordering::SeqCst);
            let json = serde_json::to_string(payload).map_err(|e| e.to_string())?;
            assert!(!json.contains(RFC_SECRET_B32));
            resolve_two_factor_pending(&pending_clone, &payload.token, payload.challenge_id, None, None)
                .map_err(|e| e.to_string())
        });
        let reporter = build_two_factor_reporter(
            emit,
            "tok-cancel".into(),
            Arc::clone(&pending),
            Arc::new(AtomicBool::new(false)),
        );
        let decision = reporter(info, "10.0.0.8".into(), 22, 120).await;
        assert!(matches!(decision, TwoFactorDecision::Cancel));
        assert_eq!(emitted.load(Ordering::SeqCst), 1);
        assert!(pending.lock().expect("lock").is_empty());
    }

    /// C3：v2+TOTP 库执行 vault_remove_master、vault_set_master 与
    /// cleanup_orphan_host_bindings 均生成单份 `.bak-totp-*` 且完整保留 `totp`；
    /// `vault_list_backups` 在 Locked 状态下识别 `.bak-totp-*`。
    #[test]
    fn c3_v2_totp_backups_preserved_across_all_write_paths_and_listed_locked() {
        let cfg = totp_cfg(RFC_SECRET_B32, "Ops", "alice");
        let secret_bytes: Vec<u8> = cfg.secret.as_slice().to_vec();
        let cred_id = uuid::Uuid::new_v4();
        let orphan_owner = uuid::Uuid::new_v4();
        let v2_totp_doc = |cred_id: uuid::Uuid, with_orphan: bool| {
            let mut bindings = serde_json::Map::new();
            if with_orphan {
                bindings.insert(
                    cred_id.to_string(),
                    serde_json::json!({
                        "owner_bookmark_id": orphan_owner,
                        "state": "confirmed",
                        "target": { "host": "10.0.0.8", "port": 22, "username": "ops" },
                        "confirmed_at_unix_ms": 1790000000000u64
                    }),
                );
            }
            serde_json::json!({
                "schema_version": 2,
                "credentials": [{
                    "id": cred_id,
                    "name": "totp-cred",
                    "kind": { "Password": { "secret": [1, 2, 3] } },
                    "totp": {
                        "secret": secret_bytes,
                        "issuer": "Ops",
                        "account": "alice",
                        "algorithm": "sha1",
                        "digits": 6,
                        "period": 30
                    }
                }],
                "host_bindings": bindings
            })
        };

        // 1) vault_remove_master on v2+TOTP age vault
        let dir1 = temp_dir("c3-remove-master");
        write_age_vault_json(&dir1.join("vault.json"), MASTER, &v2_totp_doc(cred_id, false));
        let state1 = AppState::init(&dir1).expect("init");
        state1.vault_unlock(MASTER).expect("unlock v2");
        state1.vault_remove_master(MASTER).expect("remove master");
        assert_eq!(totp_backup_names(&dir1).len(), 1);
        drop(state1);
        let state1 = AppState::init(&dir1).expect("reinit locked");
        let backups = state1.vault_list_backups().expect("list backups while locked");
        assert!(backups.iter().any(|b| b.name.starts_with("vault.json.bak-totp-") && b.kind == VaultBackupKind::Vault));
        state1.vault_unlock_machine().expect("unlock machine");
        let list = state1.vault_list().expect("list");
        assert!(list[0].has_totp);
        assert_eq!(list[0].totp_issuer.as_deref(), Some("Ops"));
        let _ = std::fs::remove_dir_all(&dir1);

        // 2) vault_set_master on v2+TOTP machine vault
        let dir2 = temp_dir("c3-set-master");
        let state2 = AppState::init(&dir2).expect("init");
        state2.vault_create_machine().expect("create machine");
        let seeded_id = state2
            .vault_add(password_cred(uuid::Uuid::nil(), "totp-machine", Some(cfg.clone())), None)
            .expect("seed machine vault on disk");
        {
            let mut slot = state2.vault.lock().expect("slot");
            let cred = password_cred(seeded_id, "totp-machine", Some(cfg.clone()));
            let store = Arc::new(CredentialStore::from_decrypted_machine(
                &dir2.join("vault.json"),
                vec![cred.clone()],
                HashMap::new(),
                BTreeSet::new(),
                2,
                false,
            ));
            *slot = VaultSlot::Unlocked {
                store,
                index: vec![cred],
            };
        }
        state2.vault_set_master(NEW_MASTER).expect("set master");
        assert_eq!(totp_backup_names(&dir2).len(), 1);
        let doc2 = decrypt_vault_doc(&dir2.join("vault.json"), NEW_MASTER).expect("decrypt v3");
        assert_eq!(doc2.schema_version, VAULT_SCHEMA_VERSION);
        assert_eq!(
            doc2.credentials[0].totp.as_ref().map(|t| encode_secret_b32(&t.secret)),
            Some(Zeroizing::new(RFC_SECRET_B32.to_owned()))
        );
        let _ = std::fs::remove_dir_all(&dir2);

        // 3) cleanup_orphan_host_bindings on v2+TOTP vault
        let dir3 = temp_dir("c3-cleanup-orphan");
        let keep_cred_id = uuid::Uuid::new_v4();
        let mut doc_with_survivor = v2_totp_doc(cred_id, true);
        doc_with_survivor["credentials"]
            .as_array_mut()
            .expect("credentials array")
            .push(serde_json::json!({
                "id": keep_cred_id,
                "name": "keep-totp-cred",
                "kind": { "Password": { "secret": [4, 5, 6] } },
                "totp": {
                    "secret": secret_bytes,
                    "issuer": "OpsKeep",
                    "account": "bob",
                    "algorithm": "sha1",
                    "digits": 6,
                    "period": 30
                }
            }));
        write_age_vault_json(&dir3.join("vault.json"), MASTER, &doc_with_survivor);
        let state3 = AppState::init(&dir3).expect("init");
        state3.vault_unlock(MASTER).expect("unlock v2");
        let removed = state3
            .vault_cleanup_orphan_host_bindings_with(|| Ok(None))
            .expect("cleanup orphan");
        assert_eq!(removed, 1);
        assert_eq!(totp_backup_names(&dir3).len(), 1);
        let doc3 = decrypt_vault_doc(&dir3.join("vault.json"), MASTER).expect("decrypt v3");
        assert_eq!(doc3.schema_version, VAULT_SCHEMA_VERSION);
        assert!(doc3.host_bindings.is_empty());
        assert_eq!(doc3.credentials.len(), 1);
        assert_eq!(doc3.credentials[0].id, keep_cred_id);
        assert_eq!(
            doc3.credentials[0].totp.as_ref().map(|t| encode_secret_b32(&t.secret)),
            Some(Zeroizing::new(RFC_SECRET_B32.to_owned()))
        );
        let _ = std::fs::remove_dir_all(&dir3);
    }

    /// C5：ConnectionTestResult JSON 线契约锁定 `"twoFactorRequired"`、`"hostKey"`、`"elapsed_ms"`。
    #[test]
    fn c5_connection_test_result_wire_contract() {
        let res = ConnectionTestResult {
            ok: false,
            elapsed_ms: 42,
            error: Some("ssh error: ssh two-factor authentication required".into()),
            host_key: ConnectionTestHostKey::unrecorded(),
            two_factor_required: true,
        };
        let json = serde_json::to_value(&res).expect("serialize");
        assert_eq!(json["ok"], false);
        assert_eq!(json["elapsed_ms"], 42);
        assert!(json.get("hostKey").is_some());
        assert_eq!(json["twoFactorRequired"], true);
        assert!(json.get("two_factor_required").is_none());
    }
}

#[cfg(test)]
mod m3_b4_app_lock_integration_tests {
    use super::*;
    use crate::native_confirm::FakeConfirmation;
    use std::sync::atomic::AtomicUsize;
    use tk_core::ssh::TwoFactorPromptItem;

    fn temp_dir(label: &str) -> PathBuf {
        static SEQ: AtomicUsize = AtomicUsize::new(0);
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "tktermial-m3b4-{label}-{}-{nanos}-{n}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    /// I3：hostkey / two_factor reporter 在插入 pending 之后、emit 之前并发锁定，
    /// 二次 `is_locked()` 检查必须阻断 `emit`、返回拒绝/Cancel 并清理 pending。
    #[tokio::test]
    async fn async_reporters_recheck_locked_flag_after_inserting_pending() {
        // HostKey
        let hk_pending = Arc::new(Mutex::new(HashMap::new()));
        let hk_locked = Arc::new(AtomicBool::new(false));
        let hk_emitted = Arc::new(AtomicUsize::new(0));
        let hk_emitted_c = Arc::clone(&hk_emitted);
        let hk_locked_hook = Arc::clone(&hk_locked);
        let hk_pending_hook = Arc::clone(&hk_pending);
        let hk_reporter = build_hostkey_reporter_inner(
            Arc::new(move |_| {
                hk_emitted_c.fetch_add(1, Ordering::SeqCst);
                Ok(())
            }),
            "hk-race".into(),
            Arc::clone(&hk_pending),
            Arc::clone(&hk_locked),
            Some(Arc::new(move || {
                // 确认条目已入 map 后模拟并发锁定。
                assert!(hk_pending_hook.lock().unwrap().contains_key("hk-race"));
                hk_locked_hook.store(true, Ordering::Release);
            })),
        );
        let hk_res = hk_reporter(HostKeyInfo {
            host: "10.0.0.1".into(),
            port: 22,
            fingerprint: "SHA256:AAAA".into(),
            needs_confirm: true,
            kind: HostKeyPromptKind::First,
            stored_fingerprint: None,
        })
        .await;
        assert!(!hk_res, "hostkey must reject when locked before emit");
        assert_eq!(hk_emitted.load(Ordering::SeqCst), 0, "hostkey emit must be blocked");
        assert!(hk_pending.lock().unwrap().is_empty(), "hostkey pending must be cleaned");

        // TwoFactor
        let tf_pending = Arc::new(Mutex::new(HashMap::new()));
        let tf_locked = Arc::new(AtomicBool::new(false));
        let tf_emitted = Arc::new(AtomicUsize::new(0));
        let tf_emitted_c = Arc::clone(&tf_emitted);
        let tf_locked_hook = Arc::clone(&tf_locked);
        let tf_pending_hook = Arc::clone(&tf_pending);
        let tf_reporter = build_two_factor_reporter_inner(
            Arc::new(move |_| {
                tf_emitted_c.fetch_add(1, Ordering::SeqCst);
                Ok(())
            }),
            "tf-race".into(),
            Arc::clone(&tf_pending),
            Arc::clone(&tf_locked),
            Some(Arc::new(move || {
                assert!(tf_pending_hook.lock().unwrap().contains_key("tf-race"));
                tf_locked_hook.store(true, Ordering::Release);
            })),
        );
        let tf_info = TwoFactorPromptInfo {
            challenge_id: 9,
            name: "2FA".into(),
            instructions: "Verify".into(),
            prompts: vec![TwoFactorPromptItem {
                prompt: "OTP:".into(),
                echo: false,
                kind: KbdPromptKind::Otp,
            }],
            has_saved_totp: false,
            allow_saved_totp_slots: vec![],
            auto_attempted_failed: false,
        };
        let tf_res = tf_reporter(tf_info, "10.0.0.1".into(), 22, 120).await;
        assert!(matches!(tf_res, TwoFactorDecision::Cancel));
        assert_eq!(tf_emitted.load(Ordering::SeqCst), 0, "2fa emit must be blocked");
        assert!(tf_pending.lock().unwrap().is_empty(), "2fa pending must be cleaned");
    }

    /// R-LOCK-4 / TOCTOU：`MessageBoxW` 在途期间手动锁定，即使对话框返回 `Accepted`，
    /// `bookmarks_upsert_confirmed_target` 与 `vault_convert_to_host` 也必须拒绝写盘并返回 `app_locked`。
    #[tokio::test]
    async fn toctou_rejects_confirmed_writes_when_locked_during_native_confirmation() {
        let dir = temp_dir("toctou");
        let state = Arc::new(AppState::init(&dir).expect("init"));
        state.vault_create("correct horse battery staple").expect("create vault");

        let bm_id = uuid::Uuid::new_v4();
        let cred_id = state
            .vault_add(
                Credential {
                    id: uuid::Uuid::nil(),
                    name: "shared-key".into(),
                    kind: CredentialKind::Password {
                        secret: Zeroizing::new(b"s3cr3t".to_vec()),
                    },
                    totp: None,
                },
                None,
            )
            .expect("add cred");
        let bm = Bookmark {
            id: bm_id,
            name: "prod".into(),
            group_id: None,
            host: "10.0.0.1".into(),
            port: 22,
            username: "ops".into(),
            credential_id: Some(cred_id),
            color: None,
            favorite: false,
            last_connected_at: None,
            tunnels: vec![],
        };
        state.upsert_bookmark_validated(bm.clone()).expect("save bm");

        // 1. vault_convert_to_host 期间锁定 → 拒写盘且凭证仍为共享。
        let state_for_hook = Arc::clone(&state);
        state.set_confirmation_for_test(Arc::new(ConfirmationService::new(
            FakeConfirmation::with_handler(move |_| {
                state_for_hook.app_lock.set_locked_for_test(true, true);
                TargetConfirmationOutcome::Accepted
            }),
        )));
        let err = state
            .vault_convert_to_host(cred_id, bm_id)
            .await
            .expect_err("locked during confirm must reject");
        assert_eq!(err.to_string(), "app_locked");
        assert_eq!(state.vault_list().unwrap()[0].scope, "shared");

        // 2. 改为 host-owned，再测试 bookmarks_upsert_confirmed_target 改目标期间锁定。
        state.app_lock.set_locked_for_test(true, false);
        state.set_confirmation_for_test(Arc::new(ConfirmationService::new(
            FakeConfirmation::fixed(TargetConfirmationOutcome::Accepted),
        )));
        state
            .vault_convert_to_host(cred_id, bm_id)
            .await
            .expect("convert succeeds while unlocked");

        let state_for_hook2 = Arc::clone(&state);
        state.set_confirmation_for_test(Arc::new(ConfirmationService::new(
            FakeConfirmation::with_handler(move |_| {
                state_for_hook2.app_lock.set_locked_for_test(true, true);
                TargetConfirmationOutcome::Accepted
            }),
        )));
        let mut rebound = bm.clone();
        rebound.host = "10.0.0.2".into();
        let err2 = state
            .bookmarks_upsert_confirmed_target(rebound)
            .await
            .expect_err("rebind locked during confirm must reject");
        assert_eq!(err2.to_string(), "app_locked");
        assert_eq!(state.bookmarks.list()[0].host, "10.0.0.1");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 按花括号匹配提取 Rust 函数完整函数体（跳过字符串、字符与注释），用于完整双锁静态审计。
    fn extract_fn_body_by_braces(src: &str, marker: &str) -> String {
        let start = src
            .find(marker)
            .unwrap_or_else(|| panic!("missing function marker: {marker}"));
        let bytes = src.as_bytes();
        let mut i = start + marker.len();
        // 先跳到函数体开括号 `{`
        while i < bytes.len() && bytes[i] != b'{' {
            if bytes[i] == b'/' && bytes.get(i + 1) == Some(&b'/') {
                while i < bytes.len() && bytes[i] != b'\n' {
                    i += 1;
                }
                continue;
            }
            if bytes[i] == b'/' && bytes.get(i + 1) == Some(&b'*') {
                i += 2;
                while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                    i += 1;
                }
                i += 2;
                continue;
            }
            i += 1;
        }
        assert!(i < bytes.len(), "missing opening brace for {marker}");
        let body_start = i;
        let mut depth = 0usize;
        while i < bytes.len() {
            let b = bytes[i];
            if b == b'/' && bytes.get(i + 1) == Some(&b'/') {
                i += 2;
                while i < bytes.len() && bytes[i] != b'\n' {
                    i += 1;
                }
                continue;
            }
            if b == b'/' && bytes.get(i + 1) == Some(&b'*') {
                i += 2;
                while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                    i += 1;
                }
                i += 2;
                continue;
            }
            if b == b'r' {
                let mut hashes = 0usize;
                let mut j = i + 1;
                while bytes.get(j) == Some(&b'#') {
                    hashes += 1;
                    j += 1;
                }
                if bytes.get(j) == Some(&b'"') {
                    i = j + 1;
                    while i < bytes.len() {
                        if bytes[i] == b'"'
                            && (0..hashes).all(|k| bytes.get(i + 1 + k) == Some(&b'#'))
                        {
                            i += 1 + hashes;
                            break;
                        }
                        i += 1;
                    }
                    continue;
                }
            }
            if b == b'"' {
                i += 1;
                while i < bytes.len() {
                    if bytes[i] == b'\\' {
                        i += 2;
                        continue;
                    }
                    if bytes[i] == b'"' {
                        i += 1;
                        break;
                    }
                    i += 1;
                }
                continue;
            }
            if b == b'\'' {
                // 仅跳过字符字面量（避免误把生命周期 `'_'` 当成未闭合字符）。
                if bytes.get(i + 1) == Some(&b'\\') {
                    if let Some(rel) = bytes[i + 2..].iter().take(6).position(|&c| c == b'\'') {
                        i += 3 + rel;
                        continue;
                    }
                } else if bytes.get(i + 2) == Some(&b'\'') {
                    i += 3;
                    continue;
                }
            }
            if b == b'{' {
                depth += 1;
            } else if b == b'}' {
                depth -= 1;
                if depth == 0 {
                    return src[body_start..=i].to_owned();
                }
            }
            i += 1;
        }
        panic!("unbalanced braces for {marker}");
    }

    /// 剥离 Rust 行/嵌套块注释与普通/原始/字节字符串及字符字面量，防止静态审计被注释或字面量误满足。
    fn strip_comments_and_strings(src: &str) -> String {
        let bytes = src.as_bytes();
        let mut out = Vec::with_capacity(bytes.len());
        let mut i = 0usize;
        while i < bytes.len() {
            let b = bytes[i];
            if b == b'/' && bytes.get(i + 1) == Some(&b'/') {
                i += 2;
                while i < bytes.len() && bytes[i] != b'\n' {
                    i += 1;
                }
                continue;
            }
            if b == b'/' && bytes.get(i + 1) == Some(&b'*') {
                i += 2;
                let mut depth = 1usize;
                while i < bytes.len() && depth > 0 {
                    if bytes[i] == b'/' && bytes.get(i + 1) == Some(&b'*') {
                        depth += 1;
                        i += 2;
                    } else if bytes[i] == b'*' && bytes.get(i + 1) == Some(&b'/') {
                        depth -= 1;
                        i += 2;
                    } else {
                        i += 1;
                    }
                }
                continue;
            }
            // 原始字符串 / 原始字节字符串: r"..." / r#"..."# / br"..." / br#"..."#
            let raw_start = if b == b'b' && bytes.get(i + 1) == Some(&b'r') {
                Some(i + 2)
            } else if b == b'r' {
                Some(i + 1)
            } else {
                None
            };
            if let Some(mut j) = raw_start {
                let mut hashes = 0usize;
                while bytes.get(j) == Some(&b'#') {
                    hashes += 1;
                    j += 1;
                }
                if bytes.get(j) == Some(&b'"') {
                    i = j + 1;
                    while i < bytes.len() {
                        if bytes[i] == b'"'
                            && (0..hashes).all(|k| bytes.get(i + 1 + k) == Some(&b'#'))
                        {
                            i += 1 + hashes;
                            break;
                        }
                        i += 1;
                    }
                    continue;
                }
            }
            // 字节字符串 b"..." / 普通字符串 "..."
            if (b == b'b' && bytes.get(i + 1) == Some(&b'"')) || b == b'"' {
                i += if b == b'b' { 2 } else { 1 };
                while i < bytes.len() {
                    if bytes[i] == b'\\' {
                        i += 2;
                        continue;
                    }
                    if bytes[i] == b'"' {
                        i += 1;
                        break;
                    }
                    i += 1;
                }
                continue;
            }
            // 字节字符字面量 b'x' / b'\n' / b'\'' / b'\x22'
            if b == b'b' && bytes.get(i + 1) == Some(&b'\'') {
                if bytes.get(i + 2) == Some(&b'\\') {
                    if let Some(rel) = bytes[i + 3..].iter().take(6).position(|&c| c == b'\'') {
                        i += 4 + rel;
                        continue;
                    }
                } else if bytes.get(i + 3) == Some(&b'\'') {
                    i += 4;
                    continue;
                }
            }
            // 字符字面量 'x' / '\n' / '\'' / '\x22' / '\u{1234}'（避免误吞生命周期 'a）
            if b == b'\'' {
                if bytes.get(i + 1) == Some(&b'\\') {
                    if let Some(rel) = bytes[i + 2..].iter().take(12).position(|&c| c == b'\'') {
                        i += 3 + rel;
                        continue;
                    }
                } else if let Some(rest) = src.get(i + 1..) {
                    let mut chars = rest.chars();
                    if let Some(ch) = chars.next()
                        && chars.next() == Some('\'')
                    {
                        i += 1 + ch.len_utf8() + 1;
                        continue;
                    }
                }
            }
            out.push(b);
            i += 1;
        }
        String::from_utf8_lossy(&out).into_owned()
    }

    #[test]
    fn strip_comments_and_strings_handles_nested_comments_and_char_literals() {
        let nested = "fn f() { /* /* */ ensure_unlocked() */ }";
        assert_eq!(
            strip_comments_and_strings(nested)
                .matches("ensure_unlocked()")
                .count(),
            0
        );
        let quote_char = r#"fn f() { let c = '"'; ensure_unlocked(); }"#;
        assert_eq!(
            strip_comments_and_strings(quote_char)
                .matches("ensure_unlocked()")
                .count(),
            1
        );
        let byte_slash = r#"fn f() { let b = b'/'; ensure_unlocked(); }"#;
        assert_eq!(
            strip_comments_and_strings(byte_slash)
                .matches("ensure_unlocked()")
                .count(),
            1
        );
        let escaped_and_unicode = r#"fn f() { let a = '\''; let u = '\u{0022}'; let b = b'"'; ensure_unlocked(); }"#;
        assert_eq!(
            strip_comments_and_strings(escaped_and_unicode)
                .matches("ensure_unlocked()")
                .count(),
            1
        );
        let lifetime = "fn f<'a>(s: &'a str) { ensure_unlocked(); }";
        assert_eq!(
            strip_comments_and_strings(lifetime)
                .matches("ensure_unlocked()")
                .count(),
            1
        );
    }

    /// 静态门禁覆盖校验（I-5 / I-7 / Phase 1a）：核验 7 个裸返回升阶、
    /// **全部 125 个** `APP_LOCK_GATED_COMMANDS` 的真实命令入口均含 `ensure_unlocked()` 或 `is_app_locked()`、
    /// **全部 7 个**变异入口均获取共享单飞守卫、`transfer://`/`tunnel://status`/`session-log://status`
    /// 发射点断言真实 `locked_flag.load(Ordering::Acquire)` 表达式，以及 7 个 `session_restore_*`
    /// 与 20 个 Phase 1a 新命令的剥离注释/字符串完整函数体级双 `ensure_unlocked()` 断言。
    #[test]
    fn static_source_audit_for_gates_upgrades_and_emit_suppression() {
        let commands_rs = include_str!("commands.rs").replace("\r\n", "\n");
        let store_rs = include_str!("store_commands.rs").replace("\r\n", "\n");
        let ie_rs = include_str!("import_export_commands.rs").replace("\r\n", "\n");
        let picker_rs = include_str!("file_picker.rs").replace("\r\n", "\n");
        let session_log_rs = include_str!("session_log.rs").replace("\r\n", "\n");
        let session_restore_rs = include_str!("session_restore.rs").replace("\r\n", "\n");
        let data_consolidation_rs = include_str!("data_consolidation.rs").replace("\r\n", "\n");
        let sync_commands_rs = include_str!("sync_commands.rs").replace("\r\n", "\n");
        let lan_sync_commands_rs = include_str!("lan_sync_commands.rs").replace("\r\n", "\n");

        // 1. 7 个裸返回命令已升为 Result<..., AppError>
        for (src, sig) in [
            (&store_rs, "pub fn bookmarks_list(state: State<'_, AppState>) -> Result<Vec<Bookmark>, AppError>"),
            (&store_rs, "pub fn groups_list(state: State<'_, AppState>) -> Result<Vec<Group>, AppError>"),
            (&store_rs, "pub fn quick_commands_list(state: State<'_, AppState>) -> Result<Vec<QuickCommand>, AppError>"),
            (&store_rs, "pub fn quick_commands_status(state: State<'_, AppState>) -> Result<QuickCommandsStatus, AppError>"),
            (&commands_rs, "pub fn bookmarks_recovery_notice(\n    state: State<'_, AppState>,\n) -> Result<Option<BookmarksRecoveryNotice>, AppError>"),
            (&commands_rs, "pub fn transfer_list(state: State<'_, AppState>) -> Result<Vec<TransferItemDto>, AppError>"),
            (&commands_rs, "pub fn shell_probe(state: State<'_, AppState>) -> Result<String, AppError>"),
        ] {
            assert!(src.contains(sig), "missing upgraded signature: {sig}");
        }

        // 2. 全部 149 个门禁命令逐条检查真实 #[tauri::command] 入口含 ensure_unlocked() / is_app_locked()
        let all_cmds = [
            commands_rs.as_str(),
            store_rs.as_str(),
            ie_rs.as_str(),
            picker_rs.as_str(),
            session_log_rs.as_str(),
            session_restore_rs.as_str(),
            data_consolidation_rs.as_str(),
            sync_commands_rs.as_str(),
            lan_sync_commands_rs.as_str(),
        ]
        .join("\n");
        assert_eq!(crate::app_lock::APP_LOCK_GATED_COMMANDS.len(), 159);
        for cmd in crate::app_lock::APP_LOCK_GATED_COMMANDS {
            let sync_marker = format!("#[tauri::command]\npub fn {cmd}(");
            let async_marker = format!("#[tauri::command]\npub async fn {cmd}(");
            let idx = all_cmds
                .find(&sync_marker)
                .or_else(|| all_cmds.find(&async_marker))
                .unwrap_or_else(|| panic!("missing #[tauri::command] {cmd}"));
            let body: String = all_cmds[idx..].chars().take(600).collect();
            assert!(
                body.contains("AppState>"),
                "gated command {cmd} missing AppState injection"
            );
            assert!(
                body.contains("ensure_unlocked()") || body.contains("is_app_locked()"),
                "gated command {cmd} missing lock gate check"
            );
        }

        // 3. 全部 7 个变异入口均获取共享单飞守卫 try_acquire_verify()
        for cmd in [
            "app_lock_enable",
            "app_lock_unlock",
            "app_lock_reset_with_vault_master",
            "app_lock_reset_destructive",
            "app_lock_change_passphrase",
            "app_lock_disable",
            "app_lock_update_settings",
        ] {
            let marker = format!("pub async fn {cmd}(");
            let idx = commands_rs
                .find(&marker)
                .unwrap_or_else(|| panic!("missing fn {cmd}"));
            let body: String = commands_rs[idx..].chars().take(500).collect();
            assert!(
                body.contains("try_acquire_verify()"),
                "{cmd} must acquire shared verify single-flight guard"
            );
        }

        // 4. transfer_hooks 与 install_tunnels 发射点真实代码检查 locked_flag.load(Ordering::Acquire)
        let th_idx = commands_rs
            .find("fn transfer_hooks(")
            .expect("transfer_hooks exists");
        let th_body: String = commands_rs[th_idx..].chars().take(600).collect();
        assert!(
            th_body.contains("if locked_flag.load(Ordering::Acquire) {\n            return;\n        }"),
            "transfer_hooks emitter must suppress emit when locked"
        );
        let it_idx = commands_rs
            .find("pub fn install_tunnels(")
            .expect("install_tunnels exists");
        let it_body: String = commands_rs[it_idx..].chars().take(500).collect();
        assert!(
            it_body.contains("if locked_flag.load(Ordering::Acquire) {\n                return;\n            }"),
            "install_tunnels emitter must suppress emit when locked"
        );

        // 5. session_open 复核槽位身份与 progress 循环内动态读锁定标志
        let so_idx = commands_rs
            .find("pub async fn session_open(")
            .expect("session_open exists");
        let so_body: String = commands_rs[so_idx..].chars().take(4200).collect();
        assert!(so_body.contains("Arc::ptr_eq(&current, &service)"));
        assert!(so_body.contains("while let Ok(mark) = progress_rx.try_recv() {\n            // M-3：每次发射前重新读取锁定标志，缩小并发锁屏泄漏窗口。\n            if !locked_flag.load(Ordering::Acquire)"));

        // 6. SftpPopoutSlot 合并原子 meta + build 后复核标题
        assert!(commands_rs.contains("pub struct PopoutWindowMeta"));
        assert!(commands_rs.contains("meta: tokio::sync::Mutex<Option<PopoutWindowMeta>>"));
        let pop_idx = commands_rs
            .find("pub async fn sftp_popout_open(")
            .expect("sftp_popout_open exists");
        let pop_body: String = commands_rs[pop_idx..].chars().take(3500).collect();
        assert!(pop_body.contains("if state.is_app_locked() {\n        let _ = window.set_title(APP_LOCK_STATIC_POPOUT_TITLE);"));

        // 7. M3 B5 监控清理钩子与双 ensure_unlocked 校验
        let em_idx = commands_rs
            .find("fn spawn_emitter(")
            .expect("spawn_emitter exists");
        let em_body: String = commands_rs[em_idx..].chars().take(2400).collect();
        let output_idx = em_body
            .find("SessionEvent::Output(data) => {")
            .expect("Output branch exists");
        let output_tail = &em_body[output_idx..];
        let enqueue_pos = output_tail
            .find("session_log.try_enqueue_output(id, &data);")
            .expect("Output must bypass session_log.try_enqueue_output");
        let output_gate_pos = output_tail
            .find("emit_gate.lock().await")
            .expect("Output acquires emit_gate");
        assert!(
            enqueue_pos < output_gate_pos,
            "session_log.try_enqueue_output must run outside emit_gate lock"
        );
        let closed_idx = em_body
            .find("SessionEvent::Closed(failure) => {")
            .expect("Closed branch exists");
        let closed_tail = &em_body[closed_idx..];
        let clear_pos = closed_tail
            .find("monitor.clear_session(id);")
            .expect("Closed must clear monitor session");
        let stop_log_pos = closed_tail
            .find("session_log.stop_session(id).await")
            .expect("Closed must drain session_log");
        let gate_pos = closed_tail
            .find("emit_gate.lock().await")
            .expect("Closed acquires emit_gate");
        assert!(
            clear_pos < gate_pos,
            "monitor.clear_session must run outside emit_gate lock"
        );
        assert!(
            stop_log_pos < gate_pos,
            "session_log.stop_session must run outside emit_gate lock"
        );

        let lv_idx = commands_rs
            .find("pub(crate) async fn lock_vault_and_teardown(")
            .expect("lock_vault_and_teardown exists");
        let lv_body: String = commands_rs[lv_idx..].chars().take(800).collect();
        assert!(
            lv_body.contains("self.monitor.clear_all();"),
            "lock_vault_and_teardown must call self.monitor.clear_all()"
        );
        assert!(
            lv_body.contains("self.session_log.stop_all().await;"),
            "lock_vault_and_teardown must call self.session_log.stop_all().await"
        );

        let pa_idx = commands_rs
            .find("pub(crate) async fn perform_app_lock(")
            .expect("perform_app_lock exists");
        let pa_body: String = commands_rs[pa_idx..].chars().take(900).collect();
        assert!(
            pa_body.contains("state.monitor.clear_all();"),
            "perform_app_lock must call state.monitor.clear_all()"
        );

        let sc_idx = commands_rs
            .find("pub async fn session_close(")
            .expect("session_close exists");
        let sc_body: String = commands_rs[sc_idx..].chars().take(900).collect();
        assert!(
            sc_body.contains("state.monitor.clear_session(id);"),
            "session_close must clear monitor session"
        );
        assert!(
            sc_body.contains("state.session_log.stop_session(id).await;"),
            "session_close must drain session_log"
        );

        let ms_idx = commands_rs
            .find("pub async fn monitor_sample(")
            .expect("monitor_sample exists");
        let ms_body: String = commands_rs[ms_idx..].chars().take(1400).collect();
        assert!(
            ms_body.matches("state.ensure_unlocked()").count() >= 3,
            "monitor_sample must guard entry, post-exec, and pre-return with state.ensure_unlocked()"
        );

        // 8. M3 B6 session-log://status 发射门控与 9 个新 IPC 返回前复核
        let isl_idx = commands_rs
            .find("pub fn install_session_log(")
            .expect("install_session_log exists");
        let isl_body: String = commands_rs[isl_idx..].chars().take(600).collect();
        assert!(
            isl_body.contains("if locked_flag.load(Ordering::Acquire) {\n                return;\n            }"),
            "install_session_log emitter must suppress emit when locked"
        );
        assert!(
            session_log_rs.contains("self.locked_flag.load(Ordering::Acquire)"),
            "SessionLogService must check locked_flag before emitting status"
        );
        assert!(
            session_log_rs.contains("!ctx.locked_flag.load(Ordering::Acquire)"),
            "SessionLogService writer must check locked_flag before emitting status"
        );
        for (cmd, min_checks) in [
            ("session_log_start", 2usize),
            ("session_log_stop", 2),
            ("session_log_status", 2),
            ("session_log_list", 2),
            ("session_log_delete", 2),
            ("session_log_pick_path", 2),
            ("highlight_rules_get", 2),
            ("highlight_rules_save", 3),
            ("highlight_rules_reset", 3),
        ] {
            let sync_marker = format!("#[tauri::command]\npub fn {cmd}(");
            let async_marker = format!("#[tauri::command]\npub async fn {cmd}(");
            let idx = commands_rs
                .find(&sync_marker)
                .or_else(|| commands_rs.find(&async_marker))
                .unwrap_or_else(|| panic!("missing M3 B6 command {cmd}"));
            let body: String = commands_rs[idx..].chars().take(1200).collect();
            let count = body.matches("ensure_unlocked()").count();
            assert!(
                count >= min_checks,
                "{cmd} must check ensure_unlocked() at least {min_checks} times (got {count})"
            );
        }

        // 9. M3 B7 全部 7 个 session_restore_* 完整函数体级双 ensure_unlocked() 静态断言（剥离注释与字符串）
        for cmd in [
            "session_restore_get_config",
            "session_restore_set_enabled",
            "session_restore_reset_config",
            "session_restore_save",
            "session_restore_load",
            "session_restore_delete",
            "session_restore_clear_all",
        ] {
            let marker = format!("#[tauri::command]\npub async fn {cmd}(");
            let body = strip_comments_and_strings(&extract_fn_body_by_braces(
                &session_restore_rs,
                &marker,
            ));
            let count = body.matches("ensure_unlocked()").count();
            assert!(
                count >= 2,
                "{cmd} full body must call ensure_unlocked() at least 2 times (got {count})"
            );
        }

        // 10. Phase 1a 全部 20 个新 IPC 剥离注释/字符串完整函数体级双 ensure_unlocked() 断言
        let bm_status_body = strip_comments_and_strings(&extract_fn_body_by_braces(
            &store_rs,
            "#[tauri::command]\npub fn bookmarks_store_status(",
        ));
        assert!(
            bm_status_body.matches("ensure_unlocked()").count() >= 2,
            "bookmarks_store_status must call ensure_unlocked() at least 2 times"
        );
        for cmd in [
            "settings_get",
            "settings_patch",
            "settings_reset_corrupt",
            "settings_migrate_from_legacy",
            "transfer_history_get",
            "transfer_history_record_done",
            "transfer_history_remove",
            "transfer_history_clear_scoped",
            "transfer_history_clear_all",
            "transfer_history_reset_corrupt",
            "transfer_history_migrate_from_legacy",
            "command_history_get_config",
            "command_history_set_config",
            "command_history_list",
            "command_history_append",
            "command_history_remove",
            "command_history_clear",
            "command_history_reset_corrupt",
            "data_store_reveal_target",
        ] {
            let marker = format!("#[tauri::command]\npub async fn {cmd}(");
            let body = strip_comments_and_strings(&extract_fn_body_by_braces(
                &data_consolidation_rs,
                &marker,
            ));
            let count = body.matches("ensure_unlocked()").count();
            assert!(
                count >= 2,
                "{cmd} full body must call ensure_unlocked() at least 2 times (got {count})"
            );
        }

        // 11. Phase 1b 全部 16 个新 IPC 剥离注释/字符串完整函数体级双 ensure_unlocked() 断言
        //     以及 cancel_pending_prompts / lock_vault_and_teardown 清零预览钩子校验。
        let cp_idx = commands_rs
            .find("pub(crate) fn cancel_pending_prompts(")
            .expect("cancel_pending_prompts exists");
        let cp_body: String = commands_rs[cp_idx..].chars().take(400).collect();
        assert!(
            cp_body.contains("self.clear_pending_snapshot_preview();"),
            "cancel_pending_prompts must clear pending_snapshot_preview"
        );
        let lv2_idx = commands_rs
            .find("pub(crate) async fn lock_vault_and_teardown(")
            .expect("lock_vault_and_teardown exists");
        let lv2_body: String = commands_rs[lv2_idx..].chars().take(400).collect();
        assert!(
            lv2_body.contains("self.clear_pending_snapshot_preview();"),
            "lock_vault_and_teardown must clear pending_snapshot_preview"
        );
        for cmd in [
            "sync_status",
            "sync_create_space",
            "sync_join_space",
            "sync_set_credential_sync",
            "sync_rotate_passphrase_or_key",
            "sync_leave_local_space",
            "sync_reset_corrupt_index",
            "sync_pick_manifest_path",
            "sync_export_manifest",
            "sync_pick_snapshot_export_path",
            "sync_pick_snapshot_import_path",
            "sync_snapshot_export",
            "sync_snapshot_preview",
            "sync_snapshot_apply",
            "sync_conflicts_list",
            "sync_conflict_resolve",
        ] {
            let marker = format!("#[tauri::command]\npub async fn {cmd}(");
            let body = strip_comments_and_strings(&extract_fn_body_by_braces(
                &sync_commands_rs,
                &marker,
            ));
            let count = body.matches("ensure_unlocked()").count();
            assert!(
                count >= 2,
                "{cmd} full body must call ensure_unlocked() at least 2 times (got {count})"
            );
        }
    }

    #[test]
    fn highlight_rules_save_rejects_corrupt_and_reset_returns_backup_path() {
        let dir = temp_dir("highlight-ipc");
        let path = dir.join(HIGHLIGHT_FILE_NAME);

        // Missing 态 reset 返回 backup_path: None。
        let missing_reset = highlight_rules_reset_at(&path).expect("reset missing");
        assert_eq!(missing_reset.state, HighlightLoadState::Ok);
        assert!(missing_reset.rules.is_empty());
        assert!(missing_reset.backup_path.is_none());

        // 损坏文件：save 必须 fail closed 拒绝覆盖，原字节不动。
        let corrupt = b"{not-valid-json";
        std::fs::write(&path, corrupt).unwrap();
        let err = highlight_rules_save_at(&path, &[]).expect_err("must reject corrupt overwrite");
        assert_eq!(err.code, HighlightErrorCode::Corrupt);
        assert_eq!(std::fs::read(&path).unwrap(), corrupt);

        // 损坏文件：reset 备份为 .bak-corrupt-* 并返回 Some(backup_path)。
        let reset = highlight_rules_reset_at(&path).expect("reset corrupt");
        assert_eq!(reset.state, HighlightLoadState::Ok);
        let bak_path = PathBuf::from(reset.backup_path.expect("backup path must be Some"));
        assert_eq!(std::fs::read(&bak_path).unwrap(), corrupt);
        assert_eq!(load_highlight_rules(&path).state, HighlightLoadState::Ok);

        // 未来 schema_version：save 拒绝覆盖且原字节不动。
        let future = br#"{"schema_version":99,"future":true}"#;
        std::fs::write(&path, future).unwrap();
        let err_v =
            highlight_rules_save_at(&path, &[]).expect_err("must reject unsupported version");
        assert_eq!(err_v.code, HighlightErrorCode::UnsupportedVersion);
        assert_eq!(std::fs::read(&path).unwrap(), future);

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// C-1：PBKDF2 耗时期间触发手动/自动锁定后，commit_mutation_if_unlocked 必须拒绝写盘/删盘，
    /// 绝不修改原文件或把锁屏状态改写为未锁定。
    #[tokio::test]
    async fn commit_mutation_if_unlocked_rejects_after_concurrent_lock() {
        let dir = temp_dir("commit-after-lock");
        let state = AppState::init(&dir).expect("init");
        let path = state.app_lock.path().to_path_buf();
        let original_bytes = b"ORIGINAL_APP_LOCK_CONTENT";
        std::fs::write(&path, original_bytes).expect("seed file");

        // 模拟 PBKDF2 完成后已并发锁定。
        state.app_lock.set_locked_for_test(true, true);
        let ran_commit = Arc::new(AtomicBool::new(false));
        let ran_commit_c = Arc::clone(&ran_commit);
        let path_c = path.clone();
        let res = commit_mutation_if_unlocked(
            &state,
            move || {
                std::fs::write(&path_c, b"OVERWRITTEN").unwrap();
                Ok(())
            },
            move || {
                ran_commit_c.store(true, Ordering::Release);
            },
        )
        .await;
        assert_eq!(res.err().map(|e| e.code), Some(AppLockErrorCode::Locked));
        assert!(!ran_commit.load(Ordering::Acquire));
        assert_eq!(std::fs::read(&path).unwrap(), original_bytes);
        assert!(state.is_app_locked());

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// I-4：损坏态主口令重置若 `new_passphrase` 弱/无效，原损坏 `app_lock.json` 必须完好保留且无 `.bak-corrupt-*`。
    #[tokio::test]
    async fn reset_with_master_corrupt_order_preserves_original_on_weak_new_passphrase() {
        let dir = temp_dir("corrupt-order");
        let path = dir.join(crate::app_lock::APP_LOCK_FILE_NAME);
        let original = b"{corrupt-stay-intact";
        std::fs::write(&path, original).expect("seed corrupt file");

        let res = commit_reset_with_master_files(
            path.clone(),
            true,
            None,
            Some(Zeroizing::new("123".into())),
            1_700_000_000_000,
        )
        .await;
        assert_eq!(
            res.err().map(|e| e.code),
            Some(AppLockErrorCode::WeakPassphrase)
        );
        assert_eq!(std::fs::read(&path).unwrap(), original);
        let backups = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".bak-corrupt-"))
            .count();
        assert_eq!(backups, 0, "must not remove/backup corrupt file before new passphrase succeeds");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// C-2：`transition_lock` 串行化锁/解锁，确保 `is_locked()` 与 `EmitGate` 状态严格一致，
    /// 且锁定态绝不把缓冲输出冲刷出去。
    #[tokio::test]
    async fn transition_lock_keeps_emit_gate_consistent_with_locked_state() {
        let dir = temp_dir("transition-consistency");
        let state = Arc::new(AppState::init(&dir).expect("init"));
        state.app_lock.set_locked_for_test(true, false);

        // 模拟锁定切换
        {
            let _t = state.app_lock_transition.lock().await;
            let _ = state.app_lock.mark_locked().unwrap();
            let mut gate = state.emit_gate.lock().await;
            gate.enter_buffering();
            if let EmitGate::Buffering(buf) = &mut *gate {
                buf.push_output(1, b"secret-output".to_vec());
            }
        }
        assert!(state.is_app_locked());
        assert!(matches!(&*state.emit_gate.lock().await, EmitGate::Buffering(_)));

        // 防御性检查：即使误调用 flush 路径，locked == true 时缓冲绝不被排空。
        {
            let _t = state.app_lock_transition.lock().await;
            let mut gate = state.emit_gate.lock().await;
            if state.is_app_locked() {
                gate.enter_buffering();
            } else {
                let _ = gate.take_and_go_live();
            }
        }
        match &*state.emit_gate.lock().await {
            EmitGate::Buffering(buf) => assert!(buf.total_bytes() > 0),
            EmitGate::Live => panic!("locked state must stay Buffering"),
        }

        // 解锁切换：is_locked == false 与 EmitGate::Live 同步生效。
        {
            let _t = state.app_lock_transition.lock().await;
            state.app_lock.mark_unlocked(Instant::now(), now_unix_millis());
            let mut gate = state.emit_gate.lock().await;
            let batch = gate.take_and_go_live();
            assert_eq!(batch.outputs, vec![(1, b"secret-output".to_vec())]);
        }
        assert!(!state.is_app_locked());
        assert!(matches!(&*state.emit_gate.lock().await, EmitGate::Live));

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// I4：验证 `VaultSlot::Missing` 与损坏/机器库/口令库在 `vault_recovery_snapshot` 的精确映射。
    #[test]
    fn vault_recovery_snapshot_maps_missing_machine_passphrase_and_corrupt() {
        let dir = temp_dir("vault-recovery");
        let state = AppState::init(&dir).expect("init");
        let snap_missing = state.vault_recovery_snapshot();
        assert_eq!(snap_missing.vault_state, "missing");
        assert!(!snap_missing.has_vault_master);
        assert!(!snap_missing.vault_corrupt);
        assert_eq!(snap_missing.recovery_mode, "destructive");

        // 机器库（首字节 `{`）
        std::fs::write(dir.join("vault.json"), b"{\"machine\":true}").unwrap();
        *state.vault.lock().unwrap() = VaultSlot::Locked;
        let snap_machine = state.vault_recovery_snapshot();
        assert_eq!(snap_machine.vault_state, "locked");
        assert!(!snap_machine.has_vault_master);
        assert!(!snap_machine.vault_corrupt);
        assert_eq!(snap_machine.recovery_mode, "destructive");

        // 空/不可读损坏 vault.json → vault_corrupt + 降级 destructive
        std::fs::write(dir.join("vault.json"), b"").unwrap();
        let snap_corrupt = state.vault_recovery_snapshot();
        assert_eq!(snap_corrupt.vault_state, "locked");
        assert!(!snap_corrupt.has_vault_master);
        assert!(snap_corrupt.vault_corrupt);
        assert_eq!(snap_corrupt.recovery_mode, "destructive");

        // 口令库（非 `{` 首字节）
        std::fs::write(dir.join("vault.json"), b"age-encryption.org/v1\n").unwrap();
        let snap_pass = state.vault_recovery_snapshot();
        assert_eq!(snap_pass.vault_state, "locked");
        assert!(snap_pass.has_vault_master);
        assert!(!snap_pass.vault_corrupt);
        assert_eq!(snap_pass.recovery_mode, "master_password");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// cancel_pending_prompts 清理 hostkey 与 2FA 挂起项并向 2FA 发送 Cancel。
    #[tokio::test]
    async fn cancel_pending_prompts_clears_hostkey_and_cancels_two_factor() {
        let dir = temp_dir("cancel-prompts");
        let state = AppState::init(&dir).expect("init");
        let (hk_tx, hk_rx) = tokio::sync::oneshot::channel();
        state.hostkey_pending.lock().unwrap().insert(
            "hk-1".into(),
            PendingHostKey {
                sender: hk_tx,
                host: "h".into(),
                port: 22,
                kind: HostKeyPromptKind::First,
                stored_fingerprint: None,
                presented_fingerprint: "SHA256:X".into(),
            },
        );
        let (tf_tx, tf_rx) = tokio::sync::oneshot::channel();
        state.two_factor_pending.lock().unwrap().insert(
            "tf-1".into(),
            PendingTwoFactor {
                challenge_id: 1,
                info: TwoFactorPromptInfo {
                    challenge_id: 1,
                    name: "2FA".into(),
                    instructions: "".into(),
                    prompts: vec![],
                    has_saved_totp: false,
                    allow_saved_totp_slots: vec![],
                    auto_attempted_failed: false,
                },
                sender: tf_tx,
            },
        );
        state.cancel_pending_prompts();
        assert!(state.hostkey_pending.lock().unwrap().is_empty());
        assert!(state.two_factor_pending.lock().unwrap().is_empty());
        assert!(hk_rx.await.is_err(), "hostkey sender dropped");
        assert!(matches!(tf_rx.await, Ok(TwoFactorDecision::Cancel)));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Phase 1a C1/C2：`AppState::init` 面对 `schema_version = 99` / `"3"` / `3.0` / `true`
    /// 启动成功、双 store 共享只读保护、写操作被拒、原文件字节零改动且不触发隔离改名。
    #[test]
    fn app_state_init_handles_unsupported_bookmarks_schema_read_only_without_isolation() {
        for (idx, raw) in [
            serde_json::json!({ "schema_version": 99, "bookmarks": [], "groups": [] }),
            serde_json::json!({ "schema_version": "3", "bookmarks": [], "groups": [] }),
            serde_json::json!({ "schema_version": 3.0, "bookmarks": [], "groups": [] }),
            serde_json::json!({ "schema_version": true, "bookmarks": [], "groups": [] }),
        ]
        .iter()
        .enumerate()
        {
            let dir = temp_dir(&format!("unsupported-bookmarks-{idx}"));
            let path = dir.join("bookmarks.json");
            let bytes = serde_json::to_vec(raw).unwrap();
            std::fs::write(&path, &bytes).unwrap();

            let state = AppState::init(&dir).expect("init must succeed in read-only mode");
            assert!(state.bookmarks_recovery.is_none(), "must not isolate");
            let bm_status = state.bookmarks.store_status_snapshot();
            let grp_status = state.groups.store_status_snapshot();
            assert!(bm_status.read_only);
            assert!(grp_status.read_only);
            assert_eq!(bm_status, grp_status);
            assert!(bm_status.unsupported_version.is_some());

            let upsert_err = state
                .bookmarks
                .upsert(Bookmark {
                    id: uuid::Uuid::new_v4(),
                    name: String::from("blocked"),
                    group_id: None,
                    host: String::from("127.0.0.1"),
                    port: 22,
                    username: String::from("root"),
                    credential_id: None,
                    color: None,
                    favorite: false,
                    last_connected_at: None,
                    tunnels: Vec::new(),
                })
                .expect_err("write must be rejected");
            assert_eq!(
                store_error(upsert_err).to_string(),
                "store error: read_only_unsupported_version"
            );
            assert_eq!(
                store_error(StoreError::UnsupportedVersion).to_string(),
                "store error: unsupported_version"
            );
            assert_eq!(
                store_error(StoreError::ReparsePoint).to_string(),
                "store error: reparse_point"
            );
            assert_eq!(std::fs::read(&path).unwrap(), bytes, "original bytes untouched");
            let entries: Vec<_> = std::fs::read_dir(&dir)
                .unwrap()
                .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
                .collect();
            assert_eq!(entries, vec!["bookmarks.json"], "no quarantine/backup created");

            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    /// Phase 1a C4 / I-1：`bookmarks.json.bak-schema-*`（含大小写别名）在 `vault_list_backups`
    /// 中不出现，直调 `vault_delete_backup` 硬拒绝且原备份文件完整保留。
    #[test]
    fn schema_upgrade_backup_is_excluded_from_list_and_protected_from_delete() {
        let dir = temp_dir("schema-backup-protect");
        let schema_bak = dir.join("bookmarks.json.bak-schema-1700000000000");
        let schema_bak_upper = dir.join("bookmarks.json.bak-SCHEMA-123");
        let schema_bak_mixed = dir.join("bookmarks.json.bak-Schema-456");
        let normal_bak = dir.join("bookmarks.json.bak-1700000000001");
        std::fs::write(&schema_bak, b"schema-v1").unwrap();
        std::fs::write(&schema_bak_upper, b"schema-upper").unwrap();
        std::fs::write(&schema_bak_mixed, b"schema-mixed").unwrap();
        std::fs::write(&normal_bak, b"corrupt-bak").unwrap();

        let state = AppState::init(&dir).expect("init");
        let listed = state.vault_list_backups().expect("list backups");
        let names: Vec<&str> = listed.iter().map(|b| b.name.as_str()).collect();
        for protected in [
            "bookmarks.json.bak-schema-1700000000000",
            "bookmarks.json.bak-SCHEMA-123",
            "bookmarks.json.bak-Schema-456",
        ] {
            assert!(!names.contains(&protected), "must exclude {protected}");
            let err = state
                .vault_delete_backup(protected)
                .expect_err("schema backup delete must be rejected");
            assert_eq!(err.code, VaultErrorCode::Io);
            assert!(err.message.contains("schema upgrade backup"));
        }
        assert!(names.contains(&"bookmarks.json.bak-1700000000001"));
        assert_eq!(std::fs::read(&schema_bak).unwrap(), b"schema-v1");
        assert_eq!(std::fs::read(&schema_bak_upper).unwrap(), b"schema-upper");
        assert_eq!(std::fs::read(&schema_bak_mixed).unwrap(), b"schema-mixed");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
