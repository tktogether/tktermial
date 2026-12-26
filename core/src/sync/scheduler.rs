//! 同步调度抽象：异步 [`SyncReplicaAdapter`] trait、统一错误分类、单飞状态机与指数退避。
//!
//! 本模块使用标准库 `BoxFuture`（零新增过程宏依赖）定义对象安全异步适配器契约，
//! 供 WebDAV（Phase 2a）、S3（Phase 2b）、Gist（Phase 2c）、LAN（Phase 3）与 Android（Phase 4/5）复用。

use std::future::Future;
use std::pin::Pin;

use serde::{Deserialize, Serialize};

use crate::sync::model::{DeviceId, RecordKind};

/// 零依赖对象安全异步 Future 别名。
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// 指数退避初始延迟（秒）。
pub const BACKOFF_BASE_SECS: u64 = 5;
/// 指数退避最大延迟（秒）。
pub const BACKOFF_MAX_SECS: u64 = 300;

/// 同步副本类型。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReplicaKind {
    WebDav,
    S3,
    Gist,
    Lan,
}

impl ReplicaKind {
    /// 仅 WebDAV / S3 / LAN 属于自动副本；Gist 属于包级延迟副本。
    pub fn is_auto_replica(self) -> bool {
        !matches!(self, Self::Gist)
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::WebDav => "webdav",
            Self::S3 => "s3",
            Self::Gist => "gist",
            Self::Lan => "lan",
        }
    }
}

/// 副本能力探测结果（零秘密字段）。
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReplicaCapabilities {
    pub supports_conditional_write: bool,
    pub supports_etag: bool,
    pub supports_pagination: bool,
    pub supports_rate_limit_hint: bool,
    pub supports_directory_listing: bool,
    pub binary_safe: bool,
    #[serde(default)]
    pub auth_schemes: Vec<String>,
}

/// 只读连接探测结果（零写入副作用）。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReplicaProbeResult {
    pub reachable: bool,
    pub has_space_manifest: bool,
    pub capabilities: ReplicaCapabilities,
}

/// 远端二进制对象及其可选 ETag。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RemoteBlob {
    pub bytes: Vec<u8>,
    pub etag: Option<String>,
}

/// 记录路径分页结果。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RecordListPage {
    pub paths: Vec<String>,
    pub next_cursor: Option<String>,
}

/// 副本适配器错误（全部编译期固定短语，严禁回显 URL/用户名/响应正文/OS 路径）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum SyncAdapterError {
    #[error("sync adapter: network error")]
    Network,
    #[error("sync adapter: authentication failed")]
    Auth,
    #[error("sync adapter: permission denied")]
    Permission,
    #[error("sync adapter: rate limited")]
    RateLimited,
    #[error("sync adapter: conflict or precondition failed")]
    Conflict,
    #[error("sync adapter: not found")]
    NotFound,
    #[error("sync adapter: corrupt or invalid response")]
    Corrupt,
    #[error("sync adapter: tls verification failed")]
    Tls,
    #[error("sync adapter: system clock skewed")]
    ClockSkew,
    #[error("sync adapter: unsupported operation or policy")]
    Unsupported,
    #[error("sync adapter: public gist rejected")]
    PublicGistRejected,
    #[error("sync adapter: payload too large")]
    PayloadTooLarge,
}

impl SyncAdapterError {
    /// 返回用于日志与 UI 的固定脱敏错误码。
    pub fn as_code(self) -> &'static str {
        match self {
            Self::Network => "network",
            Self::Auth => "auth",
            Self::Permission => "permission",
            Self::RateLimited => "rate_limited",
            Self::Conflict => "conflict",
            Self::NotFound => "not_found",
            Self::Corrupt => "corrupt",
            Self::Tls => "tls",
            Self::ClockSkew => "clock_skew",
            Self::Unsupported => "unsupported",
            Self::PublicGistRejected => "public_gist_rejected",
            Self::PayloadTooLarge => "payload_too_large",
        }
    }
}

/// 异步同步副本适配器契约（对象安全，支持 `Box<dyn SyncReplicaAdapter>` 调度）。
pub trait SyncReplicaAdapter: Send + Sync {
    /// 本地配置的副本唯一标识。
    fn replica_id(&self) -> &str;
    /// 副本类型。
    fn replica_kind(&self) -> ReplicaKind;
    /// 是否属于自动副本（Gist 为 `false`）。
    fn is_auto_replica(&self) -> bool {
        self.replica_kind().is_auto_replica()
    }
    /// 仅包含 `SHA-256` 前 16 位 hex 的副本指纹（零明文 URL / 凭据）。
    fn replica_fingerprint(&self) -> &str;

    /// 探测副本能力（只读，零写入）。
    fn probe_capabilities(&self) -> BoxFuture<'_, Result<ReplicaCapabilities, SyncAdapterError>>;
    /// 执行连接测试（只读，零写入）。
    fn test_connection(&self) -> BoxFuture<'_, Result<ReplicaProbeResult, SyncAdapterError>>;

    /// 读取远端 `space.enc`（缺失返回 `Ok(None)`）。
    fn get_space_manifest(&self) -> BoxFuture<'_, Result<Option<RemoteBlob>, SyncAdapterError>>;
    /// 写入远端 `space.enc`（优先携带 `If-Match: expected_etag`）。
    fn put_space_manifest(
        &self,
        bytes: Vec<u8>,
        expected_etag: Option<String>,
    ) -> BoxFuture<'_, Result<Option<String>, SyncAdapterError>>;

    /// 列举远端 `devices/` 下的设备 ID 列表。
    fn list_device_ids(&self) -> BoxFuture<'_, Result<Vec<DeviceId>, SyncAdapterError>>;
    /// 读取指定设备的 `manifest.enc`（缺失返回 `Ok(None)`）。
    fn get_device_manifest(
        &self,
        device_id: DeviceId,
    ) -> BoxFuture<'_, Result<Option<RemoteBlob>, SyncAdapterError>>;
    /// 写入指定设备的 `manifest.enc`（优先携带 `If-Match: expected_etag`）。
    fn put_device_manifest(
        &self,
        device_id: DeviceId,
        bytes: Vec<u8>,
        expected_etag: Option<String>,
    ) -> BoxFuture<'_, Result<Option<String>, SyncAdapterError>>;

    /// 分页列举指定记录类型（及可选分片 `0..=255`）的对象相对路径。
    fn list_records(
        &self,
        kind: RecordKind,
        shard: Option<u8>,
        cursor: Option<String>,
    ) -> BoxFuture<'_, Result<RecordListPage, SyncAdapterError>>;
    /// 下载单条记录密文对象（`rel_path` 相对空间根目录）。
    fn get_record(&self, rel_path: String) -> BoxFuture<'_, Result<RemoteBlob, SyncAdapterError>>;
    /// 上传不可变记录密文对象；`if_none_match_star == true` 时若远端支持条件写则带 `If-None-Match: *`。
    fn put_record(
        &self,
        rel_path: String,
        bytes: Vec<u8>,
        if_none_match_star: bool,
    ) -> BoxFuture<'_, Result<Option<String>, SyncAdapterError>>;

    /// 预留显式 GC/重建接口；常规同步删除**只写墓碑，永不调用 `delete_object`**。
    fn delete_object(&self, rel_path: String) -> BoxFuture<'_, Result<(), SyncAdapterError>>;
}

/// 调度器运行状态。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SyncSchedulerState {
    Idle,
    Syncing,
    PartialSuccess { succeeded: usize, failed: usize },
    Failed { code: &'static str },
    WaitingNetwork,
    VaultLocked,
}

/// 指数退避状态（`5s → 10s → 20s → ... → 300s`）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RetryBackoff {
    failures: u32,
    next_retry_at_unix_secs: u64,
}

impl Default for RetryBackoff {
    fn default() -> Self {
        Self::new()
    }
}

impl RetryBackoff {
    pub fn new() -> Self {
        Self {
            failures: 0,
            next_retry_at_unix_secs: 0,
        }
    }

    /// 计算当前连续失败次数对应的退避秒数（上限 `300s`）。
    pub fn next_delay_secs(&self) -> u64 {
        if self.failures == 0 {
            return 0;
        }
        let exp = self.failures.saturating_sub(1).min(10);
        let factor = 1u64 << exp;
        BACKOFF_BASE_SECS
            .saturating_mul(factor)
            .min(BACKOFF_MAX_SECS)
    }

    /// 记录一次失败并推进下次允许重试时间戳。
    pub fn record_failure(&mut self, now_unix_secs: u64) -> u64 {
        self.failures = self.failures.saturating_add(1);
        let delay = self.next_delay_secs();
        self.next_retry_at_unix_secs = now_unix_secs.saturating_add(delay);
        delay
    }

    /// 成功后清零退避计数与重试时间。
    pub fn record_success(&mut self) {
        self.failures = 0;
        self.next_retry_at_unix_secs = 0;
    }

    /// 判断给定时间是否已过退避窗口。
    pub fn is_ready(&self, now_unix_secs: u64) -> bool {
        now_unix_secs >= self.next_retry_at_unix_secs
    }

    pub fn consecutive_failures(&self) -> u32 {
        self.failures
    }
}

/// 单飞同步调度状态机。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SyncScheduler {
    state: SyncSchedulerState,
    backoff: RetryBackoff,
}

impl Default for SyncScheduler {
    fn default() -> Self {
        Self::new()
    }
}

impl SyncScheduler {
    pub fn new() -> Self {
        Self {
            state: SyncSchedulerState::Idle,
            backoff: RetryBackoff::new(),
        }
    }

    pub fn state(&self) -> SyncSchedulerState {
        self.state
    }

    pub fn backoff(&self) -> &RetryBackoff {
        &self.backoff
    }

    pub fn is_syncing(&self) -> bool {
        matches!(self.state, SyncSchedulerState::Syncing)
    }

    /// 尝试进入单飞同步态；已在同步中、锁库中或处于退避窗口时拒绝。
    pub fn begin_sync(&mut self, now_unix_secs: u64, vault_locked: bool) -> Result<(), &'static str> {
        if vault_locked {
            self.state = SyncSchedulerState::VaultLocked;
            return Err("vault_locked");
        }
        if self.is_syncing() {
            return Err("already_syncing");
        }
        if !self.backoff.is_ready(now_unix_secs) {
            return Err("backoff_active");
        }
        self.state = SyncSchedulerState::Syncing;
        Ok(())
    }

    /// 全部记录同步成功：回到 `Idle` 并清零退避。
    pub fn finish_success(&mut self) {
        self.backoff.record_success();
        self.state = SyncSchedulerState::Idle;
    }

    /// 部分记录失败：进入 `PartialSuccess` 并按失败退避。
    pub fn finish_partial(&mut self, succeeded: usize, failed: usize, now_unix_secs: u64) {
        if failed > 0 {
            let _ = self.backoff.record_failure(now_unix_secs);
            self.state = SyncSchedulerState::PartialSuccess { succeeded, failed };
        } else {
            self.finish_success();
        }
    }

    /// 本轮失败：记录固定错误码并触发指数退避。
    pub fn finish_failed(&mut self, code: &'static str, now_unix_secs: u64) {
        let _ = self.backoff.record_failure(now_unix_secs);
        self.state = SyncSchedulerState::Failed { code };
    }

    /// 标记等待网络。
    pub fn set_waiting_network(&mut self) {
        self.state = SyncSchedulerState::WaitingNetwork;
    }

    /// 标记凭证库锁定。
    pub fn set_vault_locked(&mut self) {
        self.state = SyncSchedulerState::VaultLocked;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_scales_exponentially_caps_at_300s_and_resets_on_success() {
        let mut b = RetryBackoff::new();
        assert_eq!(b.next_delay_secs(), 0);
        assert!(b.is_ready(0));

        let expected = [5, 10, 20, 40, 80, 160, 300, 300];
        let mut now = 100u64;
        for delay in expected {
            assert_eq!(b.record_failure(now), delay);
            assert!(!b.is_ready(now + delay - 1));
            assert!(b.is_ready(now + delay));
            now += delay;
        }

        b.record_success();
        assert_eq!(b.consecutive_failures(), 0);
        assert_eq!(b.next_delay_secs(), 0);
        assert!(b.is_ready(0));
    }

    #[test]
    fn scheduler_single_flight_partial_failure_and_vault_locked() {
        let mut sched = SyncScheduler::new();
        assert_eq!(sched.state(), SyncSchedulerState::Idle);

        // 锁库态拒启动。
        assert_eq!(sched.begin_sync(10, true), Err("vault_locked"));
        assert_eq!(sched.state(), SyncSchedulerState::VaultLocked);

        // 单飞：二次并发 begin_sync 拒绝。
        assert!(sched.begin_sync(10, false).is_ok());
        assert_eq!(sched.begin_sync(10, false), Err("already_syncing"));

        // 部分失败：进入 PartialSuccess 且启用退避。
        sched.finish_partial(8, 2, 10);
        assert_eq!(
            sched.state(),
            SyncSchedulerState::PartialSuccess {
                succeeded: 8,
                failed: 2
            }
        );
        assert_eq!(sched.begin_sync(14, false), Err("backoff_active"));
        assert!(sched.begin_sync(15, false).is_ok());

        // 失败 + 成功复位。
        sched.finish_failed("network", 15);
        assert_eq!(
            sched.state(),
            SyncSchedulerState::Failed { code: "network" }
        );
        assert_eq!(sched.backoff().consecutive_failures(), 2);
        assert!(sched.begin_sync(25, false).is_ok());
        sched.finish_success();
        assert_eq!(sched.state(), SyncSchedulerState::Idle);
        assert_eq!(sched.backoff().consecutive_failures(), 0);

        sched.set_waiting_network();
        assert_eq!(sched.state(), SyncSchedulerState::WaitingNetwork);
        sched.set_vault_locked();
        assert_eq!(sched.state(), SyncSchedulerState::VaultLocked);
    }

    #[test]
    fn replica_kind_and_error_codes_are_fixed_and_redacted() {
        assert!(ReplicaKind::WebDav.is_auto_replica());
        assert!(ReplicaKind::S3.is_auto_replica());
        assert!(ReplicaKind::Lan.is_auto_replica());
        assert!(!ReplicaKind::Gist.is_auto_replica());

        let all_errs = [
            SyncAdapterError::Network,
            SyncAdapterError::Auth,
            SyncAdapterError::Permission,
            SyncAdapterError::RateLimited,
            SyncAdapterError::Conflict,
            SyncAdapterError::NotFound,
            SyncAdapterError::Corrupt,
            SyncAdapterError::Tls,
            SyncAdapterError::ClockSkew,
            SyncAdapterError::Unsupported,
            SyncAdapterError::PublicGistRejected,
            SyncAdapterError::PayloadTooLarge,
        ];
        for err in all_errs {
            assert!(!err.as_code().is_empty());
            assert!(err.to_string().starts_with("sync adapter:"));
        }
    }
}
