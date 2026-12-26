//! 本地应用锁 / 锁屏运行时控制器、`EmitGate` 与静态 IPC 门禁清单（M3 B4 / M3b-1）。
//!
//! 关键约束：
//! - 零新增第三方依赖；PBKDF2-HMAC-SHA256 推导与校验全部复用 `tk_core::app_lock`
//!   并在 `tokio::task::spawn_blocking` 中执行（生产恒 600,000 次迭代）。
//! - 全量 5 个校验入口共享同一单飞守卫（[`VerifyInFlightGuard`]，RAII Drop 释放）
//!   与同一 [`AppLockThrottle`] 退避槽位。
//! - 损坏态（`corrupt == true`）启动 fail closed，**严禁覆写原 `app_lock.json` 记录退避**
//!   （退避仅驻留进程内存 `Instant`）。
//! - 锁序纪律：`AppLockController::runtime` 为最外层同步短锁，**严禁**持有该锁时
//!   `await`、`spawn_blocking`、调用 `app.emit`、`muda` 菜单 API、`emit_gate`、`vault` 或 `bookmarks`。
//! - `AppLockStatusDto` 与 `app-lock://changed` 事件载荷零秘密、零主机名、零用户名、零路径。

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tk_core::app_lock::{
    ALLOWED_IDLE_TIMEOUTS_MINUTES, AppLockError as CoreAppLockError, AppLockFile,
    AppLockThrottle, load_app_lock, save_app_lock_atomic,
};
use zeroize::Zeroizing;

use crate::session::{AppError, SessionFailure, SessionId};

/// `<app_data_dir>/app_lock.json` 文件名（100% 本地专属，严禁同步或导出）。
pub const APP_LOCK_FILE_NAME: &str = "app_lock.json";
/// 锁屏状态变更事件名。
pub const APP_LOCK_CHANGED_EVENT: &str = "app-lock://changed";
/// `SftpPopout` 锁定态静态 OS 窗口标题（零主机名泄露）。
pub const APP_LOCK_STATIC_POPOUT_TITLE: &str = "TKTERMINAL";
/// 双时钟空闲自动锁屏巡检间隔。
pub const APP_LOCK_IDLE_POLL_INTERVAL: Duration = Duration::from_secs(5);
/// 单会话锁屏输出缓冲上限（256 KiB）。
pub const APP_LOCK_SESSION_BUFFER_MAX_BYTES: usize = 256 * 1024;
/// 全局锁屏输出缓冲上限（4 MiB）。
pub const APP_LOCK_TOTAL_BUFFER_MAX_BYTES: usize = 4 * 1024 * 1024;
/// 缓冲发生截断/淘汰时在解锁冲刷中注入的本地化提示行。
pub const APP_LOCK_TRUNCATED_NOTICE: &[u8] = "\r\n[锁屏期间部分输出已省略]\r\n".as_bytes();
/// IPC 口令参数拷贝进 `spawn_blocking` 前的字节上限（4 KiB，对齐 Task 1 M-5）。
pub const APP_LOCK_MAX_PASSPHRASE_INPUT_BYTES: usize = 4 * 1024;

/// 锁定态允许放行的最小 IPC 白名单（10 项，不含秘密与主机名）。
pub const APP_LOCK_ALLOWLIST: &[&str] = &[
    "app_lock_status",
    "app_lock_unlock",
    "app_lock_lock",
    "app_lock_activity",
    "app_lock_reset_with_vault_master",
    "app_lock_reset_destructive",
    "app_lock_focus_main",
    "app_lock_set_update_busy",
    "vault_status",
    "tray_set_enabled",
];

/// 锁定态强制拒绝的 IPC 门禁清单（159 项 = 125 既有 + 16 Phase 1b + 8 Phase 2a + 10 Phase 3 局域网同步）。
pub const APP_LOCK_GATED_COMMANDS: &[&str] = &[
    // 会话与 2FA/HostKey (7)
    "session_open",
    "session_attach",
    "session_write",
    "session_resize",
    "session_close",
    "session_hostkey_respond",
    "session_two_factor_respond",
    // TOTP 工具 (2)
    "totp_parse_uri",
    "totp_preview_code",
    // 探测 / 外链 / 弹出窗 (3)
    "shell_probe",
    "open_external",
    "sftp_popout_open",
    // 凭证库读写与轮换 (14)
    "vault_unlock",
    "vault_unlock_machine",
    "vault_create",
    "vault_migrate_legacy",
    "vault_change_master",
    "vault_set_master",
    "vault_remove_master",
    "vault_rebuild",
    "vault_list_backups",
    "vault_delete_backup",
    "vault_diagnose_bindings",
    "cleanup_orphan_host_bindings",
    "vault_cleanup_inert_bindings",
    "vault_delete_missing_owned",
    // 书签恢复 / 指纹 / 测连 (5)
    "bookmarks_recovery_notice",
    "known_hosts_list",
    "known_hosts_forget",
    "known_hosts_reset",
    "connection_test",
    // 传输队列与配置 (9)
    "transfer_add",
    "transfer_list",
    "transfer_pause",
    "transfer_resume",
    "transfer_cancel",
    "transfer_retry",
    "transfer_set_concurrency",
    "transfer_set_bandwidth",
    "transfer_set_sha256",
    // 端口转发隧道 (3)
    "tunnel_list",
    "tunnel_restart",
    "tunnel_stop",
    // SSH exec 监控 (1)
    "monitor_sample",
    // 远端 SFTP (8)
    "remote_list",
    "remote_stat_exists",
    "remote_mkdir",
    "remote_rename",
    "remote_remove",
    "remote_chmod",
    "remote_scan_parts",
    "remote_delete_parts",
    // 本地 FS (9)
    "local_list_dir",
    "local_list_roots",
    "local_probe_entry",
    "local_reveal_path",
    "local_create_dir",
    "local_check_writable_dir",
    "local_set_readonly",
    "local_scan_parts",
    "local_delete_parts",
    // store_commands::* (19)
    "bookmarks_list",
    "bookmarks_upsert",
    "bookmarks_upsert_confirmed_target",
    "bookmarks_delete",
    "groups_list",
    "groups_upsert",
    "groups_delete",
    "quick_commands_list",
    "quick_commands_status",
    "quick_commands_upsert",
    "quick_commands_delete",
    "quick_commands_reorder",
    "credentials_list",
    "credentials_add",
    "credentials_update",
    "credentials_delete",
    "credentials_delete_with_cleanup",
    "credentials_convert_to_host",
    "credentials_delete_owned_for_bookmark",
    // 导入导出 (3)
    "export_bookmarks_to_path",
    "import_bookmarks_preview",
    "import_bookmarks_commit",
    // Win32 文件选择器 (2)
    "pick_import_file",
    "pick_export_file",
    // 应用锁配置变更 (4)
    "app_lock_enable",
    "app_lock_change_passphrase",
    "app_lock_disable",
    "app_lock_update_settings",
    // 会话日志与自定义高亮规则 (9)
    "session_log_start",
    "session_log_stop",
    "session_log_status",
    "session_log_list",
    "session_log_delete",
    "session_log_pick_path",
    "highlight_rules_get",
    "highlight_rules_save",
    "highlight_rules_reset",
    // 会话恢复 (7)
    "session_restore_get_config",
    "session_restore_set_enabled",
    "session_restore_reset_config",
    "session_restore_save",
    "session_restore_load",
    "session_restore_delete",
    "session_restore_clear_all",
    // Phase 1a 数据收口与 Schema 状态 (20)
    "bookmarks_store_status",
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
    // Phase 1b 同步空间 / .tkman / .tksnap 快照 / 冲突中心 (16)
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
    // Phase 2a 云端副本（WebDAV）与端到端同步编排 (8)
    "sync_replicas_list",
    "sync_replica_upsert",
    "sync_replica_set_enabled",
    "sync_replica_delete",
    "sync_replica_test_connection",
    "sync_run_now",
    "sync_set_paused",
    "sync_replicas_reset_corrupt",
    // Phase 3 局域网自动发现与 6 位配对码直连同步 (10)
    "lan_sync_status",
    "lan_sync_set_config",
    "lan_pairing_start",
    "lan_pairing_join",
    "lan_pairing_confirm",
    "lan_pairing_cancel",
    "lan_peer_revoke",
    "lan_sync_now",
    "lan_peers_reset_corrupt",
    "lan_peers_prune_revoked",
];

/// 新增 `app_lock_*` 命令统一错误码（design §3.2）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AppLockErrorCode {
    Locked,
    BadPassphrase,
    WeakPassphrase,
    Throttled,
    Busy,
    Corrupt,
    InvalidState,
    VaultLocked,
    VaultCorrupt,
    BadVaultMaster,
    ConfirmMismatch,
    Io,
}

/// 新增 `app_lock_*` 命令结构化错误（camelCase，零秘密/零路径回显）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppLockError {
    pub code: AppLockErrorCode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after_secs: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failed_attempts: Option<u32>,
}

impl AppLockError {
    pub const fn new(code: AppLockErrorCode) -> Self {
        Self {
            code,
            retry_after_secs: None,
            failed_attempts: None,
        }
    }

    pub const fn with_throttle(
        code: AppLockErrorCode,
        retry_after_secs: u64,
        failed_attempts: u32,
    ) -> Self {
        Self {
            code,
            retry_after_secs: Some(retry_after_secs),
            failed_attempts: Some(failed_attempts),
        }
    }

    pub const fn locked() -> Self {
        Self::new(AppLockErrorCode::Locked)
    }

    pub const fn busy() -> Self {
        Self::new(AppLockErrorCode::Busy)
    }

    pub const fn invalid_state() -> Self {
        Self::new(AppLockErrorCode::InvalidState)
    }

    pub const fn weak_passphrase() -> Self {
        Self::new(AppLockErrorCode::WeakPassphrase)
    }

    pub const fn throttled(retry_after_secs: u64, failed_attempts: u32) -> Self {
        Self::with_throttle(AppLockErrorCode::Throttled, retry_after_secs, failed_attempts)
    }
}

impl From<CoreAppLockError> for AppLockError {
    fn from(err: CoreAppLockError) -> Self {
        match err {
            CoreAppLockError::BadPassphrase => Self::new(AppLockErrorCode::BadPassphrase),
            CoreAppLockError::WeakPassphrase => Self::new(AppLockErrorCode::WeakPassphrase),
            CoreAppLockError::InvalidConfig => Self::new(AppLockErrorCode::InvalidState),
            CoreAppLockError::Corrupt | CoreAppLockError::UnsupportedVersion => {
                Self::new(AppLockErrorCode::Corrupt)
            }
            CoreAppLockError::Io => Self::new(AppLockErrorCode::Io),
        }
    }
}

/// 凭证库与恢复模式快照（由 `AppState` 在锁外采集传入）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VaultRecoverySnapshot {
    pub vault_state: &'static str,
    pub has_vault_master: bool,
    pub vault_corrupt: bool,
    pub recovery_mode: &'static str,
}

/// `app_lock_status` 与 `app-lock://changed` 事件 DTO（零秘密、零主机名、零用户名、零路径）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppLockStatusDto {
    pub enabled: bool,
    pub locked: bool,
    pub idle_timeout_minutes: u32,
    pub lock_on_startup: bool,
    pub lock_vault_on_lock: bool,
    pub failed_attempts: u32,
    pub retry_after_secs: u64,
    pub has_vault_master: bool,
    pub vault_state: &'static str,
    pub vault_corrupt: bool,
    pub recovery_mode: &'static str,
    pub corrupt: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<&'static str>,
}

/// 共享单飞守卫：RAII `Drop` 复位，确保 panic 或取消 future 时绝不永久卡死 `Busy`。
pub struct VerifyInFlightGuard {
    flag: Arc<AtomicBool>,
}

impl Drop for VerifyInFlightGuard {
    fn drop(&mut self) {
        self.flag.store(false, Ordering::Release);
    }
}

/// `AppLockController` 内部可变运行态（仅在同步短锁内访问）。
struct AppLockRuntime {
    enabled: bool,
    locked: bool,
    corrupt: bool,
    corrupt_reason: Option<&'static str>,
    file: Option<AppLockFile>,
    throttle: AppLockThrottle,
    last_activity_instant: Instant,
    last_activity_unix_ms: u64,
    update_busy: bool,
}

/// 进程级本地应用锁控制器（权威状态源）。
pub struct AppLockController {
    path: PathBuf,
    verify_in_flight: Arc<AtomicBool>,
    /// 与 `runtime.locked` 严格同步的无锁快路径，供 IPC 门禁、事件闸门与异步 reporter 读取。
    locked_flag: Arc<AtomicBool>,
    runtime: Mutex<AppLockRuntime>,
}

impl AppLockController {
    /// 启动时从 `<data_dir>/app_lock.json` 加载并初始化控制器。
    ///
    /// - 不存在或 `enabled: false` → 未启用、未锁定；
    /// - 合法启用 → 若 `lock_on_startup == true` 则启动即锁定；
    /// - 损坏 / 未知版本 / 读取失败 → **fail closed**（`enabled: true, locked: true, corrupt: true`）。
    pub fn load_from_disk(data_dir: &Path) -> Self {
        let path = data_dir.join(APP_LOCK_FILE_NAME);
        let now_instant = Instant::now();
        let now_unix_ms = now_unix_millis();
        let runtime = match load_app_lock(&path) {
            Ok(None) => AppLockRuntime {
                enabled: false,
                locked: false,
                corrupt: false,
                corrupt_reason: None,
                file: None,
                throttle: AppLockThrottle::new(),
                last_activity_instant: now_instant,
                last_activity_unix_ms: now_unix_ms,
                update_busy: false,
            },
            Ok(Some(file)) => {
                let throttle = AppLockThrottle::from_persisted(
                    file.failed_attempts,
                    file.cooldown_until_unix_ms,
                    now_instant,
                    now_unix_ms,
                );
                let locked = file.lock_on_startup;
                AppLockRuntime {
                    enabled: true,
                    locked,
                    corrupt: false,
                    corrupt_reason: None,
                    file: Some(file),
                    throttle,
                    last_activity_instant: now_instant,
                    last_activity_unix_ms: now_unix_ms,
                    update_busy: false,
                }
            }
            Err(CoreAppLockError::UnsupportedVersion) => {
                log::warn!("app_lock_load status=fail_closed reason=unsupported_version");
                AppLockRuntime {
                    enabled: true,
                    locked: true,
                    corrupt: true,
                    corrupt_reason: Some("unsupported_version"),
                    file: None,
                    throttle: AppLockThrottle::new(),
                    last_activity_instant: now_instant,
                    last_activity_unix_ms: now_unix_ms,
                    update_busy: false,
                }
            }
            Err(CoreAppLockError::Io) => {
                log::warn!("app_lock_load status=fail_closed reason=io");
                AppLockRuntime {
                    enabled: true,
                    locked: true,
                    corrupt: true,
                    corrupt_reason: Some("io"),
                    file: None,
                    throttle: AppLockThrottle::new(),
                    last_activity_instant: now_instant,
                    last_activity_unix_ms: now_unix_ms,
                    update_busy: false,
                }
            }
            Err(_) => {
                log::warn!("app_lock_load status=fail_closed reason=corrupt");
                AppLockRuntime {
                    enabled: true,
                    locked: true,
                    corrupt: true,
                    corrupt_reason: Some("corrupt"),
                    file: None,
                    throttle: AppLockThrottle::new(),
                    last_activity_instant: now_instant,
                    last_activity_unix_ms: now_unix_ms,
                    update_busy: false,
                }
            }
        };
        let locked_initial = runtime.locked;
        Self {
            path,
            verify_in_flight: Arc::new(AtomicBool::new(false)),
            locked_flag: Arc::new(AtomicBool::new(locked_initial)),
            runtime: Mutex::new(runtime),
        }
    }

    /// 供 `spawn_emitter`、`transfer_hooks`、`tunnels` 及异步 reporter 共享的无锁锁定标志。
    pub fn locked_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.locked_flag)
    }

    /// `app_lock.json` 路径。
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// 无锁快速查询是否处于锁定状态。
    pub fn is_locked(&self) -> bool {
        self.locked_flag.load(Ordering::Acquire)
    }

    /// 锁定态门禁检查：锁定返回 `Err(AppError::Locked)`（线格式 `"app_locked"`）。
    pub fn ensure_unlocked(&self) -> Result<(), AppError> {
        if self.is_locked() {
            Err(AppError::Locked)
        } else {
            Ok(())
        }
    }

    /// 获取托盘初始化/刷新所需的 `(enabled, locked)` 快照并立即释放锁。
    pub fn tray_snapshot(&self) -> (bool, bool) {
        let rt = self.runtime.lock().expect("app_lock runtime poisoned");
        (rt.enabled, rt.locked)
    }

    /// 是否处于损坏 fail-closed 状态。
    pub fn is_corrupt(&self) -> bool {
        self.runtime
            .lock()
            .expect("app_lock runtime poisoned")
            .corrupt
    }

    /// 当前持久化配置快照（损坏/未启用返回 `None`）。
    pub fn current_file(&self) -> Option<AppLockFile> {
        self.runtime
            .lock()
            .expect("app_lock runtime poisoned")
            .file
            .clone()
    }

    /// 采集 `AppLockStatusDto`（零秘密、零主机名、零用户名、零路径）。
    pub fn status_snapshot(
        &self,
        vault: VaultRecoverySnapshot,
        now_instant: Instant,
    ) -> AppLockStatusDto {
        let rt = self.runtime.lock().expect("app_lock runtime poisoned");
        let (idle_timeout_minutes, lock_on_startup, lock_vault_on_lock) = match &rt.file {
            Some(f) => (
                f.idle_timeout_minutes,
                f.lock_on_startup,
                f.lock_vault_on_lock,
            ),
            None => (0, false, false),
        };
        AppLockStatusDto {
            enabled: rt.enabled,
            locked: rt.locked,
            idle_timeout_minutes,
            lock_on_startup,
            lock_vault_on_lock,
            failed_attempts: rt.throttle.failed_attempts(),
            retry_after_secs: rt.throttle.retry_after_secs(now_instant),
            has_vault_master: vault.has_vault_master,
            vault_state: vault.vault_state,
            vault_corrupt: vault.vault_corrupt,
            recovery_mode: vault.recovery_mode,
            corrupt: rt.corrupt,
            reason: rt.corrupt_reason,
        }
    }

    /// 尝试获取全 5 校验入口共享的单飞守卫；并发占用返回 `Err(Busy)`。
    pub fn try_acquire_verify(&self) -> Result<VerifyInFlightGuard, AppLockError> {
        self.verify_in_flight
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| VerifyInFlightGuard {
                flag: Arc::clone(&self.verify_in_flight),
            })
            .map_err(|_| AppLockError::busy())
    }

    /// 校验当前是否处于共享退避冷却期内。
    pub fn check_throttle(&self, now_instant: Instant) -> Result<(), AppLockError> {
        let rt = self.runtime.lock().expect("app_lock runtime poisoned");
        let retry = rt.throttle.retry_after_secs(now_instant);
        if retry > 0 {
            return Err(AppLockError::throttled(retry, rt.throttle.failed_attempts()));
        }
        Ok(())
    }

    /// 记录一次口令/主口令校验失败，返回 `(可选待落盘副本, 累计次数, 剩余退避秒数)`。
    ///
    /// **严禁覆写损坏文件（C3）**：当 `corrupt == true` 时恒返回 `None`，退避仅存内存 `Instant`。
    /// 正常态达到 `>= 5` 次时返回应用了退避字段的新 `AppLockFile` 供原子落盘防重启绕过。
    pub fn record_verify_failure(
        &self,
        now_instant: Instant,
        now_unix_ms: u64,
    ) -> (Option<AppLockFile>, u32, u64) {
        let mut rt = self.runtime.lock().expect("app_lock runtime poisoned");
        rt.throttle.record_failure(now_instant, now_unix_ms);
        let attempts = rt.throttle.failed_attempts();
        let retry_after = rt.throttle.retry_after_secs(now_instant);
        let to_persist = if !rt.corrupt && attempts >= 5 {
            let AppLockRuntime { file, throttle, .. } = &mut *rt;
            if let Some(f) = file.as_mut() {
                throttle.apply_to_file(f);
                f.updated_at_unix_ms = now_unix_ms;
                Some(f.clone())
            } else {
                None
            }
        } else {
            None
        };
        (to_persist, attempts, retry_after)
    }

    /// 记录一次口令/主口令校验成功：清零内存退避，必要时返回需落盘清除冷却的副本。
    pub fn record_verify_success(&self, now_instant: Instant, now_unix_ms: u64) -> Option<AppLockFile> {
        let mut rt = self.runtime.lock().expect("app_lock runtime poisoned");
        let had_failure =
            rt.throttle.failed_attempts() > 0 || rt.throttle.cooldown_until_unix_ms().is_some();
        rt.throttle.reset();
        rt.last_activity_instant = now_instant;
        rt.last_activity_unix_ms = now_unix_ms;
        if had_failure && !rt.corrupt {
            let AppLockRuntime { file, throttle, .. } = &mut *rt;
            if let Some(f) = file.as_mut() {
                throttle.apply_to_file(f);
                f.updated_at_unix_ms = now_unix_ms;
                return Some(f.clone());
            }
        }
        None
    }

    /// 记录真实用户交互活动时间戳（仅在启用且未锁定时更新）。
    pub fn record_activity(&self, now_instant: Instant, now_unix_ms: u64) {
        let mut rt = self.runtime.lock().expect("app_lock runtime poisoned");
        if rt.enabled && !rt.locked {
            rt.last_activity_instant = now_instant;
            rt.last_activity_unix_ms = now_unix_ms;
        }
    }

    /// 更新 `UpdateDialog` 是否处于 `installing` 阶段（暂缓自动空闲锁屏，不阻断手动锁）。
    pub fn set_update_busy(&self, busy: bool) {
        let mut rt = self.runtime.lock().expect("app_lock runtime poisoned");
        rt.update_busy = busy;
    }

    /// 双时钟空闲超时判定：`elapsed = max(mono_elapsed, wall_elapsed)`。
    ///
    /// 在 `confirmation_in_flight || update_busy` 时暂缓自动空闲锁屏（R-LOCK-4）。
    pub fn should_auto_lock(
        &self,
        now_instant: Instant,
        now_unix_ms: u64,
        confirmation_in_flight: bool,
    ) -> bool {
        let rt = self.runtime.lock().expect("app_lock runtime poisoned");
        if !rt.enabled || rt.locked || rt.corrupt || rt.update_busy || confirmation_in_flight {
            return false;
        }
        let Some(file) = &rt.file else {
            return false;
        };
        if file.idle_timeout_minutes == 0 {
            return false;
        }
        let mono_elapsed = now_instant.saturating_duration_since(rt.last_activity_instant);
        let wall_elapsed = Duration::from_millis(now_unix_ms.saturating_sub(rt.last_activity_unix_ms));
        let elapsed = mono_elapsed.max(wall_elapsed);
        elapsed >= Duration::from_secs(u64::from(file.idle_timeout_minutes) * 60)
    }

    /// 请求锁定应用。
    /// 返回 `Ok((newly_locked, lock_vault_on_lock))`；未启用时返回 `Err(InvalidState)`。
    pub fn mark_locked(&self) -> Result<(bool, bool), AppLockError> {
        let mut rt = self.runtime.lock().expect("app_lock runtime poisoned");
        if !rt.enabled {
            return Err(AppLockError::invalid_state());
        }
        let lock_vault = rt
            .file
            .as_ref()
            .is_some_and(|f| f.lock_vault_on_lock);
        if rt.locked {
            return Ok((false, lock_vault));
        }
        rt.locked = true;
        self.locked_flag.store(true, Ordering::Release);
        Ok((true, lock_vault))
    }

    /// 解锁应用并重置双时钟活动基准（同步清零 `locked_flag`）。
    pub fn mark_unlocked(&self, now_instant: Instant, now_unix_ms: u64) {
        let mut rt = self.runtime.lock().expect("app_lock runtime poisoned");
        rt.locked = false;
        rt.last_activity_instant = now_instant;
        rt.last_activity_unix_ms = now_unix_ms;
        self.locked_flag.store(false, Ordering::Release);
    }

    /// 应用已成功原子写入的启用/重置后配置文件（置未锁定、清损坏标志与退避）。
    pub fn apply_enabled_file(&self, file: AppLockFile, now_instant: Instant, now_unix_ms: u64) {
        let mut rt = self.runtime.lock().expect("app_lock runtime poisoned");
        rt.enabled = true;
        rt.locked = false;
        rt.corrupt = false;
        rt.corrupt_reason = None;
        rt.throttle.reset();
        rt.last_activity_instant = now_instant;
        rt.last_activity_unix_ms = now_unix_ms;
        rt.file = Some(file);
        self.locked_flag.store(false, Ordering::Release);
    }

    /// 应用配置更新后的文件（不改变当前锁定态）。
    pub fn apply_updated_file(&self, file: AppLockFile) {
        let mut rt = self.runtime.lock().expect("app_lock runtime poisoned");
        rt.file = Some(file);
    }

    /// 应用关闭/移除应用锁后的状态（置未启用、未锁定、清损坏标志与退避）。
    pub fn apply_disabled(&self, now_instant: Instant, now_unix_ms: u64) {
        let mut rt = self.runtime.lock().expect("app_lock runtime poisoned");
        rt.enabled = false;
        rt.locked = false;
        rt.corrupt = false;
        rt.corrupt_reason = None;
        rt.throttle.reset();
        rt.last_activity_instant = now_instant;
        rt.last_activity_unix_ms = now_unix_ms;
        rt.file = None;
        self.locked_flag.store(false, Ordering::Release);
    }

    /// 测试专用：直接置位锁定态以模拟运行期锁屏门禁。
    #[cfg(test)]
    pub fn set_locked_for_test(&self, enabled: bool, locked: bool) {
        let mut rt = self.runtime.lock().expect("app_lock runtime poisoned");
        rt.enabled = enabled;
        rt.locked = locked;
        self.locked_flag.store(locked, Ordering::Release);
    }

    /// 测试专用：直接注入一个已启用的 `AppLockFile`（如低迭代测试文件）。
    #[cfg(test)]
    pub fn seed_file_for_test(&self, file: AppLockFile, locked: bool, corrupt: bool) {
        let now_i = Instant::now();
        let now_ms = now_unix_millis();
        let mut rt = self.runtime.lock().expect("app_lock runtime poisoned");
        rt.enabled = true;
        rt.locked = locked;
        rt.corrupt = corrupt;
        rt.corrupt_reason = if corrupt { Some("corrupt") } else { None };
        rt.throttle = AppLockThrottle::from_persisted(
            file.failed_attempts,
            file.cooldown_until_unix_ms,
            now_i,
            now_ms,
        );
        rt.file = if corrupt { None } else { Some(file) };
        rt.last_activity_instant = now_i;
        rt.last_activity_unix_ms = now_ms;
        self.locked_flag.store(locked, Ordering::Release);
    }
}

/// 判定修改应用锁设置是否属于“放宽安全策略”，需要验证当前锁屏口令：
/// - 关闭空闲超时（`old != 0 && new == 0`）；
/// - 增大空闲超时（`old != 0 && new > old`）；
/// - 关闭启动时锁定（`old == true && new == false`）；
/// - 关闭锁定时同时锁定凭证库（`old == true && new == false`，I-3）。
pub fn settings_change_requires_passphrase(
    old_idle_timeout: u32,
    old_lock_on_startup: bool,
    old_lock_vault_on_lock: bool,
    new_idle_timeout: u32,
    new_lock_on_startup: bool,
    new_lock_vault_on_lock: bool,
) -> bool {
    let relaxed_idle = old_idle_timeout != 0
        && (new_idle_timeout == 0 || new_idle_timeout > old_idle_timeout);
    let disabled_startup_lock = old_lock_on_startup && !new_lock_on_startup;
    let disabled_vault_lock = old_lock_vault_on_lock && !new_lock_vault_on_lock;
    relaxed_idle || disabled_startup_lock || disabled_vault_lock
}

/// 若目标文件存在则原样备份并移除（`NotFound` 返回 `Ok(None)`；
/// 其他任何 `symlink_metadata` 错误一律 fail-closed 返回 `Err(Io)`，严禁静默跳过，C-1/M-4）。
pub fn backup_and_remove_app_lock_if_exists(
    path: &Path,
    tag: &str,
) -> Result<Option<PathBuf>, AppLockError> {
    match std::fs::symlink_metadata(path) {
        Ok(_) => tk_core::app_lock::backup_and_remove_app_lock(path, tag)
            .map(Some)
            .map_err(Into::into),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(AppLockError::new(AppLockErrorCode::Io)),
    }
}

/// 校验空闲超时档位合法性。
pub fn is_valid_idle_timeout(minutes: u32) -> bool {
    ALLOWED_IDLE_TIMEOUTS_MINUTES.contains(&minutes)
}

/// 校验模式 B 破坏性重置确认词（仅接受 `RESET` 或 `重置`）。
pub fn is_confirm_text_valid(confirm_text: &str) -> bool {
    let trimmed = confirm_text.trim();
    trimmed == "RESET" || trimmed == "重置"
}

/// 校验 IPC 传入的口令字节长度上界（防超大载荷拷贝到 `spawn_blocking`）。
pub fn check_passphrase_input_len(pass: &str) -> Result<(), AppLockError> {
    if pass.len() > APP_LOCK_MAX_PASSPHRASE_INPUT_BYTES {
        return Err(AppLockError::weak_passphrase());
    }
    Ok(())
}

/// 首次写入前确保 `<app_data_dir>` 父目录存在（对齐 Task 1 M-6），再调用原子写。
pub fn save_app_lock_ensuring_parent(path: &Path, file: &AppLockFile) -> Result<(), AppLockError> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        std::fs::create_dir_all(parent).map_err(|_| AppLockError::new(AppLockErrorCode::Io))?;
    }
    save_app_lock_atomic(path, file).map_err(Into::into)
}

/// 在 `spawn_blocking` 中执行生产级 PBKDF2 口令校验（绝不阻塞 Tokio worker / 主线程）。
pub async fn verify_passphrase_blocking(
    pass: Zeroizing<String>,
    file: AppLockFile,
) -> Result<(), AppLockError> {
    check_passphrase_input_len(pass.as_str())?;
    tokio::task::spawn_blocking(move || tk_core::app_lock::verify_passphrase(pass.as_str(), &file))
        .await
        .map_err(|_| AppLockError::new(AppLockErrorCode::Io))?
        .map_err(Into::into)
}

/// 在 `spawn_blocking` 中执行生产恒定 600,000 次 PBKDF2 派生构造新 `AppLockFile`。
pub async fn create_enabled_file_blocking(
    pass: Zeroizing<String>,
    idle_timeout_minutes: u32,
    lock_on_startup: bool,
    lock_vault_on_lock: bool,
    now_unix_ms: u64,
) -> Result<AppLockFile, AppLockError> {
    check_passphrase_input_len(pass.as_str())?;
    tokio::task::spawn_blocking(move || {
        AppLockFile::new_enabled(
            pass.as_str(),
            idle_timeout_minutes,
            lock_on_startup,
            lock_vault_on_lock,
            now_unix_ms,
        )
    })
    .await
    .map_err(|_| AppLockError::new(AppLockErrorCode::Io))?
    .map_err(Into::into)
}

/// 当前 epoch 毫秒（时钟异常回退 0）。
pub fn now_unix_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

// —— EmitGate 与有界锁屏输出缓冲（I2） ——

/// 解锁冲刷批次：必须先完整冲刷全部 `outputs`（含截断提示），再发出 `closed`。
#[derive(Debug, Default)]
pub struct FlushBatch {
    pub outputs: Vec<(SessionId, Vec<u8>)>,
    pub closed: Vec<(SessionId, SessionFailure)>,
}

/// 锁屏期间有界 FIFO 输出缓冲：单会话 ≤256 KiB、全局 ≤4 MiB。
#[derive(Debug)]
pub struct LockOutputBuffer {
    session_max_bytes: usize,
    total_max_bytes: usize,
    output_queue: VecDeque<(SessionId, Vec<u8>)>,
    session_bytes: HashMap<SessionId, usize>,
    truncated_sessions: HashSet<SessionId>,
    closed: Vec<(SessionId, SessionFailure)>,
    total_bytes: usize,
}

impl Default for LockOutputBuffer {
    fn default() -> Self {
        Self::new(APP_LOCK_SESSION_BUFFER_MAX_BYTES, APP_LOCK_TOTAL_BUFFER_MAX_BYTES)
    }
}

impl LockOutputBuffer {
    pub fn new(session_max_bytes: usize, total_max_bytes: usize) -> Self {
        Self {
            session_max_bytes,
            total_max_bytes,
            output_queue: VecDeque::new(),
            session_bytes: HashMap::new(),
            truncated_sessions: HashSet::new(),
            closed: Vec::new(),
            total_bytes: 0,
        }
    }

    /// 记录会话输出分块（超限按最旧字节 FIFO 淘汰并置 `truncated`）。
    pub fn push_output(&mut self, id: SessionId, mut data: Vec<u8>) {
        if data.is_empty() {
            return;
        }
        if self.session_max_bytes == 0 || self.total_max_bytes == 0 {
            self.truncated_sessions.insert(id);
            return;
        }
        let max_keep = self.session_max_bytes.min(self.total_max_bytes);
        if data.len() > max_keep {
            let drop_len = data.len() - max_keep;
            data.drain(0..drop_len);
            self.truncated_sessions.insert(id);
        }

        // 1. 满足单会话上限：淘汰该会话最旧的输出字节。
        let mut s_used = *self.session_bytes.get(&id).unwrap_or(&0);
        if s_used + data.len() > self.session_max_bytes {
            let mut need_drop = s_used + data.len() - self.session_max_bytes;
            self.truncated_sessions.insert(id);
            for (entry_id, chunk) in &mut self.output_queue {
                if need_drop == 0 {
                    break;
                }
                if *entry_id != id || chunk.is_empty() {
                    continue;
                }
                if chunk.len() <= need_drop {
                    let removed = chunk.len();
                    chunk.clear();
                    need_drop -= removed;
                    s_used -= removed;
                    self.total_bytes -= removed;
                } else {
                    chunk.drain(0..need_drop);
                    s_used -= need_drop;
                    self.total_bytes -= need_drop;
                    need_drop = 0;
                }
            }
            self.output_queue.retain(|(_, chunk)| !chunk.is_empty());
            self.session_bytes.insert(id, s_used);
        }

        // 2. 满足全局上限：按全局 FIFO 淘汰最旧输出字节。
        while self.total_bytes + data.len() > self.total_max_bytes {
            let Some((front_id, mut front_chunk)) = self.output_queue.pop_front() else {
                break;
            };
            let need_drop = self.total_bytes + data.len() - self.total_max_bytes;
            self.truncated_sessions.insert(front_id);
            if front_chunk.len() <= need_drop {
                let removed = front_chunk.len();
                self.total_bytes -= removed;
                if let Some(used) = self.session_bytes.get_mut(&front_id) {
                    *used = used.saturating_sub(removed);
                }
            } else {
                front_chunk.drain(0..need_drop);
                self.total_bytes -= need_drop;
                if let Some(used) = self.session_bytes.get_mut(&front_id) {
                    *used = used.saturating_sub(need_drop);
                }
                self.output_queue.push_front((front_id, front_chunk));
                break;
            }
        }

        let len = data.len();
        self.output_queue.push_back((id, data));
        *self.session_bytes.entry(id).or_insert(0) += len;
        self.total_bytes += len;
    }

    /// 暂存 `session://closed/{id}` 事件（后台副作用已在闸门外执行）。
    pub fn push_closed(&mut self, id: SessionId, failure: SessionFailure) {
        self.closed.push((id, failure));
    }

    /// 当前是否记录了指定会话的截断标志。
    #[cfg(test)]
    pub fn is_truncated(&self, id: SessionId) -> bool {
        self.truncated_sessions.contains(&id)
    }

    /// 当前缓冲总字节数。
    #[cfg(test)]
    pub fn total_bytes(&self) -> usize {
        self.total_bytes
    }

    /// 排空全部缓冲：FIFO 输出全部 `Output`（截断会话首条输出前注入本地化截断提示），
    /// 最后再返回全部暂存的 `Closed` 事件。
    pub fn drain_for_flush(&mut self) -> FlushBatch {
        let mut outputs = Vec::with_capacity(self.output_queue.len() + self.truncated_sessions.len());
        let mut notice_injected = HashSet::new();
        while let Some((id, chunk)) = self.output_queue.pop_front() {
            if chunk.is_empty() {
                continue;
            }
            if self.truncated_sessions.contains(&id) && notice_injected.insert(id) {
                outputs.push((id, APP_LOCK_TRUNCATED_NOTICE.to_vec()));
            }
            outputs.push((id, chunk));
        }
        // 若某截断会话的全部输出均被淘汰，仍补发截断提示（先于 Closed）。
        let mut remaining_truncated: Vec<SessionId> = self
            .truncated_sessions
            .drain()
            .filter(|id| !notice_injected.contains(id))
            .collect();
        remaining_truncated.sort_unstable();
        for id in remaining_truncated {
            outputs.push((id, APP_LOCK_TRUNCATED_NOTICE.to_vec()));
        }
        self.session_bytes.clear();
        self.total_bytes = 0;
        let closed = std::mem::take(&mut self.closed);
        FlushBatch { outputs, closed }
    }
}

/// 单串行事件输出闸门（由 `tokio::sync::Mutex<EmitGate>` 保护）。
#[derive(Debug, Default)]
pub enum EmitGate {
    #[default]
    Live,
    Buffering(LockOutputBuffer),
}

impl EmitGate {
    /// 切换至缓冲态（若已在缓冲态则保持现有缓冲幂等无操作）。
    pub fn enter_buffering(&mut self) {
        if matches!(self, Self::Live) {
            *self = Self::Buffering(LockOutputBuffer::default());
        }
    }

    /// 切换回实时态并取出待冲刷批次（`Output` 恒在 `Closed` 之前）。
    pub fn take_and_go_live(&mut self) -> FlushBatch {
        match std::mem::replace(self, Self::Live) {
            Self::Live => FlushBatch::default(),
            Self::Buffering(mut buf) => buf.drain_for_flush(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;
    use std::sync::atomic::AtomicU64;
    use tk_core::app_lock::{AppLockKdf, APP_LOCK_PBKDF2_ITERATIONS, APP_LOCK_SCHEMA_VERSION};
    use crate::session::FailureCode;

    fn temp_dir(label: &str) -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let id = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "tk_src_tauri_app_lock_{label}_{}_{}",
            std::process::id(),
            id
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn sample_file(idle_timeout_minutes: u32, lock_on_startup: bool) -> AppLockFile {
        AppLockFile {
            schema_version: APP_LOCK_SCHEMA_VERSION,
            enabled: true,
            kdf: AppLockKdf::Pbkdf2HmacSha256,
            iterations: APP_LOCK_PBKDF2_ITERATIONS,
            salt_b64: "AQEBAQEBAQEBAQEBAQEBAQ==".into(),
            hash_b64: "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI=".into(),
            idle_timeout_minutes,
            lock_on_startup,
            lock_vault_on_lock: false,
            updated_at_unix_ms: 1_700_000_000_000,
            failed_attempts: 0,
            cooldown_until_unix_ms: None,
        }
    }

    /// 从 `src-tauri/src/lib.rs` 解析 `generate_handler![...]` 注册的全部命令名（剥离模块前缀）。
    fn parse_registered_commands_from_lib_rs() -> BTreeSet<String> {
        let lib_rs = include_str!("lib.rs");
        let start_marker = "tauri::generate_handler![";
        let start = lib_rs
            .find(start_marker)
            .expect("generate_handler! must exist in lib.rs")
            + start_marker.len();
        let rest = &lib_rs[start..];
        let end = rest.find("])").expect("closing ]) for generate_handler!");
        let block = &rest[..end];
        let mut names = BTreeSet::new();
        for raw_line in block.lines() {
            let line = raw_line.split("//").next().unwrap_or("").trim();
            if line.is_empty() {
                continue;
            }
            for item in line.split(',') {
                let token = item.trim();
                if token.is_empty() {
                    continue;
                }
                let cmd = token.rsplit("::").next().unwrap_or(token).trim();
                if !cmd.is_empty() {
                    assert!(
                        names.insert(cmd.to_owned()),
                        "duplicate command in generate_handler!: {cmd}"
                    );
                }
            }
        }
        names
    }

    #[test]
    fn static_handler_classification_covers_all_169_commands() {
        let registered = parse_registered_commands_from_lib_rs();
        let allow: BTreeSet<String> = APP_LOCK_ALLOWLIST.iter().map(|s| (*s).to_owned()).collect();
        let gated: BTreeSet<String> = APP_LOCK_GATED_COMMANDS
            .iter()
            .map(|s| (*s).to_owned())
            .collect();

        assert_eq!(allow.len(), APP_LOCK_ALLOWLIST.len(), "allowlist duplicates");
        assert_eq!(gated.len(), APP_LOCK_GATED_COMMANDS.len(), "gated duplicates");
        assert_eq!(allow.len(), 10, "expected 10 allowlisted commands");
        assert_eq!(gated.len(), 159, "expected 159 gated commands");

        let overlap: Vec<_> = allow.intersection(&gated).collect();
        assert!(overlap.is_empty(), "commands in both lists: {overlap:?}");

        let combined: BTreeSet<String> = allow.union(&gated).cloned().collect();
        assert_eq!(registered.len(), 169, "expected 169 registered IPC commands");

        let unclassified: Vec<_> = registered.difference(&combined).collect();
        let ghosts: Vec<_> = combined.difference(&registered).collect();
        assert!(
            unclassified.is_empty(),
            "unclassified commands in generate_handler!: {unclassified:?}"
        );
        assert!(
            ghosts.is_empty(),
            "ghost commands not in generate_handler!: {ghosts:?}"
        );
    }

    #[test]
    fn shared_single_flight_guard_releases_on_panic_and_shares_throttle() {
        let dir = temp_dir("single-flight");
        let ctrl = Arc::new(AppLockController::load_from_disk(&dir));
        ctrl.seed_file_for_test(sample_file(15, true), true, false);

        // 1. 单飞守卫占用期间并发获取必须返回 Busy；panic 展开时 RAII Drop 自动释放。
        let ctrl_clone = Arc::clone(&ctrl);
        let res = std::panic::catch_unwind(move || {
            let _guard = ctrl_clone.try_acquire_verify().expect("first acquire");
            let second = ctrl_clone.try_acquire_verify();
            assert_eq!(second.err().map(|e| e.code), Some(AppLockErrorCode::Busy));
            panic!("simulated panic while holding verify guard");
        });
        assert!(res.is_err());
        assert!(
            ctrl.try_acquire_verify().is_ok(),
            "guard must release on unwind"
        );

        // 2. 阶梯退避：1..=4 无冷却，第 5 次触发 15s 并返回待落盘副本。
        let t0 = Instant::now();
        let ms0 = 1_700_000_000_000u64;
        for attempt in 1..=4 {
            let (persist, count, retry) = ctrl.record_verify_failure(t0, ms0);
            assert_eq!(count, attempt);
            assert_eq!(retry, 0);
            assert!(persist.is_none(), "no disk write needed before attempt 5");
        }
        let (persist5, count5, retry5) = ctrl.record_verify_failure(t0, ms0);
        assert_eq!(count5, 5);
        assert_eq!(retry5, 15);
        let persisted = persist5.expect("attempt 5 must persist cooldown");
        assert_eq!(persisted.failed_attempts, 5);
        assert!(persisted.cooldown_until_unix_ms.is_some());
        assert_eq!(
            ctrl.check_throttle(t0 + Duration::from_secs(5))
                .expect_err("still throttled")
                .code,
            AppLockErrorCode::Throttled
        );

        // 3. 成功后清零并返回需落盘清除冷却的副本。
        let cleared = ctrl
            .record_verify_success(t0 + Duration::from_secs(16), ms0 + 16_000)
            .expect("clear persisted throttle");
        assert_eq!(cleared.failed_attempts, 0);
        assert_eq!(cleared.cooldown_until_unix_ms, None);
        assert!(ctrl.check_throttle(t0 + Duration::from_secs(16)).is_ok());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn emit_gate_fifo_flush_order_and_truncation_caps() {
        // 1. FIFO 冲刷：所有 Output（含截断提示）先于 Closed。
        let mut gate = EmitGate::Live;
        gate.enter_buffering();
        match &mut gate {
            EmitGate::Buffering(buf) => {
                buf.push_output(1, b"hello ".to_vec());
                buf.push_output(2, b"world".to_vec());
                buf.push_closed(1, SessionFailure::new(FailureCode::ProcessExited, "exit"));
                buf.push_output(1, b"tail".to_vec());
                buf.push_closed(2, SessionFailure::new(FailureCode::RemoteChannelClosed, "eof"));
            }
            EmitGate::Live => unreachable!(),
        }
        let batch = gate.take_and_go_live();
        assert!(matches!(gate, EmitGate::Live));
        assert_eq!(
            batch.outputs,
            vec![
                (1, b"hello ".to_vec()),
                (2, b"world".to_vec()),
                (1, b"tail".to_vec()),
            ]
        );
        assert_eq!(batch.closed.len(), 2);
        assert_eq!(batch.closed[0].0, 1);
        assert_eq!(batch.closed[1].0, 2);

        // 2. 单会话上限 256 KiB：超限丢弃最旧字节并注入截断提示。
        let mut buf = LockOutputBuffer::default();
        buf.push_output(7, vec![b'A'; APP_LOCK_SESSION_BUFFER_MAX_BYTES]);
        buf.push_output(7, vec![b'B'; 1024]);
        assert!(buf.is_truncated(7));
        assert_eq!(buf.total_bytes(), APP_LOCK_SESSION_BUFFER_MAX_BYTES);
        let flushed = buf.drain_for_flush();
        assert_eq!(flushed.outputs[0], (7, APP_LOCK_TRUNCATED_NOTICE.to_vec()));
        let payload_len: usize = flushed.outputs[1..].iter().map(|(_, d)| d.len()).sum();
        assert_eq!(payload_len, APP_LOCK_SESSION_BUFFER_MAX_BYTES);
        assert_eq!(flushed.outputs.last().unwrap().1.last().copied(), Some(b'B'));

        // 3. 全局上限 4 MiB：按全局 FIFO 淘汰最旧会话并为其补发截断提示。
        let mut global = LockOutputBuffer::default();
        for sid in 1..=16u64 {
            global.push_output(sid, vec![sid as u8; APP_LOCK_SESSION_BUFFER_MAX_BYTES]);
        }
        assert_eq!(global.total_bytes(), APP_LOCK_TOTAL_BUFFER_MAX_BYTES);
        assert!(!global.is_truncated(1));
        global.push_output(17, vec![17u8; 4096]);
        assert!(global.is_truncated(1), "oldest session 1 evicted globally");
        assert_eq!(global.total_bytes(), APP_LOCK_TOTAL_BUFFER_MAX_BYTES);

        // 4. 某会话的全部输出被全局淘汰时，解锁仍必须补发截断提示（先于 Closed）。
        let mut tiny = LockOutputBuffer::new(100, 100);
        tiny.push_output(1, vec![b'X'; 80]);
        tiny.push_closed(1, SessionFailure::new(FailureCode::ProcessExited, "done"));
        tiny.push_output(2, vec![b'Y'; 100]);
        let batch = tiny.drain_for_flush();
        assert_eq!(batch.outputs[0], (2, vec![b'Y'; 100]));
        assert_eq!(batch.outputs[1], (1, APP_LOCK_TRUNCATED_NOTICE.to_vec()));
        assert_eq!(batch.closed[0].0, 1);
    }

    #[test]
    fn corrupt_file_fails_closed_and_never_overwrites_original_bytes() {
        let dir = temp_dir("corrupt-immutable");
        let path = dir.join(APP_LOCK_FILE_NAME);
        let original = b"{broken-json-must-stay-intact!!!";
        std::fs::write(&path, original).expect("seed corrupt file");

        let ctrl = AppLockController::load_from_disk(&dir);
        assert!(ctrl.is_locked());
        assert!(ctrl.is_corrupt());

        let now = Instant::now();
        let now_ms = 1_700_000_000_000u64;
        for _ in 0..6 {
            let (persist, _, _) = ctrl.record_verify_failure(now, now_ms);
            assert!(
                persist.is_none(),
                "corrupt mode MUST NOT persist throttle over original file"
            );
        }
        assert_eq!(
            std::fs::read(&path).expect("read corrupt file"),
            original,
            "original corrupt bytes must remain identical"
        );
        // 内存中仍触发退避！
        assert!(ctrl.check_throttle(now).is_err());

        // 损坏态重置留 `.bak-corrupt-*`。
        let backup = tk_core::app_lock::backup_and_remove_app_lock(&path, "corrupt")
            .expect("backup corrupt");
        assert!(backup.file_name().unwrap().to_string_lossy().contains(".bak-corrupt-"));
        assert!(!path.exists());
        assert_eq!(std::fs::read(&backup).expect("read backup"), original);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn status_dto_contains_zero_secrets_or_hostnames_and_maps_missing_vault_to_destructive() {
        let dir = temp_dir("dto-hygiene");
        let ctrl = AppLockController::load_from_disk(&dir);
        let mut f = sample_file(15, true);
        f.salt_b64 = "SUPER_SECRET_SALT_VALUE".into();
        f.hash_b64 = "SUPER_SECRET_HASH_VALUE".into();
        ctrl.seed_file_for_test(f, true, false);

        let dto = ctrl.status_snapshot(
            VaultRecoverySnapshot {
                vault_state: "missing",
                has_vault_master: false,
                vault_corrupt: false,
                recovery_mode: "destructive",
            },
            Instant::now(),
        );
        assert_eq!(dto.vault_state, "missing");
        assert!(!dto.has_vault_master);
        assert_eq!(dto.recovery_mode, "destructive");

        let json = serde_json::to_string(&dto).expect("serialize status");
        assert!(!json.contains("SUPER_SECRET_SALT_VALUE"));
        assert!(!json.contains("SUPER_SECRET_HASH_VALUE"));
        assert!(!json.contains("saltB64"));
        assert!(!json.contains("hashB64"));
        assert!(!json.contains("host"));
        assert!(!json.contains("username"));
        assert!(!json.contains(&dir.to_string_lossy().to_string()));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn dual_clock_auto_lock_defers_for_confirmation_and_update_busy() {
        let dir = temp_dir("dual-clock");
        let ctrl = AppLockController::load_from_disk(&dir);
        ctrl.seed_file_for_test(sample_file(5, true), false, false);

        let now_i = Instant::now();
        let future_wall = now_unix_millis().saturating_add(6 * 60 * 1000);
        // 休眠唤醒：单调时钟几乎未动，但壁钟已超过 5 分钟 → 触发自动锁。
        assert!(ctrl.should_auto_lock(now_i, future_wall, false));
        // MessageBoxW 在途 → 暂缓自动锁。
        assert!(!ctrl.should_auto_lock(now_i, future_wall, true));
        // UpdateDialog installing → 暂缓自动锁。
        ctrl.set_update_busy(true);
        assert!(!ctrl.should_auto_lock(now_i, future_wall, false));
        // 手动锁定不受 update_busy 或 confirmation_in_flight 阻断！
        assert_eq!(ctrl.mark_locked().unwrap(), (true, false));
        assert!(ctrl.is_locked());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn settings_relaxation_detection_and_confirm_text() {
        assert!(!settings_change_requires_passphrase(15, true, false, 5, true, false));
        assert!(!settings_change_requires_passphrase(0, true, false, 15, true, true));
        assert!(!settings_change_requires_passphrase(15, true, false, 15, true, true));
        assert!(settings_change_requires_passphrase(15, true, false, 30, true, false));
        assert!(settings_change_requires_passphrase(15, true, false, 0, true, false));
        assert!(settings_change_requires_passphrase(15, true, false, 15, false, false));
        // I-3：关闭联动锁库视为放宽策略，必须验密。
        assert!(settings_change_requires_passphrase(15, true, true, 15, true, false));

        assert!(is_confirm_text_valid("RESET"));
        assert!(is_confirm_text_valid(" 重置 "));
        assert!(!is_confirm_text_valid("reset"));
        assert!(!is_confirm_text_valid(""));
    }

    #[test]
    fn backup_and_remove_if_exists_fails_closed_on_non_not_found() {
        let dir = temp_dir("backup-fail-closed");
        // NotFound -> Ok(None)
        let missing = dir.join("missing.json");
        assert_eq!(backup_and_remove_app_lock_if_exists(&missing, "reset"), Ok(None));

        // 占位目录（非普通文件）-> 必须 fail-closed 返回 Err，绝不静默跳过。
        let dir_as_file = dir.join("app_lock.json");
        std::fs::create_dir(&dir_as_file).expect("create blocking dir");
        assert!(backup_and_remove_app_lock_if_exists(&dir_as_file, "reset").is_err());
        assert!(dir_as_file.exists(), "blocking path must remain untouched");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn error_enums_and_codes_serialize_as_snake_case() {
        assert_eq!(
            serde_json::to_string(&AppLockError::locked()).unwrap(),
            r#"{"code":"locked"}"#
        );
        assert_eq!(
            serde_json::to_string(&AppLockError::throttled(15, 5)).unwrap(),
            r#"{"code":"throttled","retryAfterSecs":15,"failedAttempts":5}"#
        );
        assert_eq!(
            serde_json::to_string(&AppError::Locked).unwrap(),
            r#""app_locked""#
        );
        assert_eq!(
            serde_json::to_string(&crate::file_picker::FilePickerError::AppLocked).unwrap(),
            r#"{"code":"app_locked"}"#
        );
        assert_eq!(
            serde_json::to_string(&crate::store_commands::QuickCommandErrorCode::AppLocked).unwrap(),
            r#""app_locked""#
        );
        assert_eq!(
            serde_json::to_string(&crate::import_export_commands::ImportExportError::new("app_locked")).unwrap(),
            r#"{"code":"app_locked"}"#
        );
        assert_eq!(
            serde_json::to_string(&crate::commands::VaultErrorCode::AppLocked).unwrap(),
            r#""app_locked""#
        );
    }
}
