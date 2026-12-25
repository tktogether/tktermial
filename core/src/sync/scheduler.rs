//! Phase 1b 离线同步调度抽象：[`SyncReplicaAdapter`] trait、单飞状态机与指数退避。
//!
//! 本模块不接入 WebDAV / S3 / Gist / LAN 网络实现（留待 Phase 2 / Phase 3）。

use crate::sync::model::{RecordId, SyncRecord};

/// 指数退避初始延迟（秒）。
pub const BACKOFF_BASE_SECS: u64 = 5;
/// 指数退避最大延迟（秒）。
pub const BACKOFF_MAX_SECS: u64 = 300;

/// 副本适配器错误（固定短语、零路径/零凭证回显）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum SyncAdapterError {
    #[error("sync adapter: network unavailable")]
    NetworkUnavailable,
    #[error("sync adapter: authentication failed")]
    AuthFailed,
    #[error("sync adapter: conflict or precondition failed")]
    PreconditionFailed,
    #[error("sync adapter: not found")]
    NotFound,
    #[error("sync adapter: rate limited")]
    RateLimited,
    #[error("sync adapter: internal error")]
    Internal,
}

/// 副本探测信息。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReplicaProbeInfo {
    pub reachable: bool,
    pub has_manifest: bool,
    pub remote_cursor: Option<String>,
}

/// 远端空间清单密文信封及其版本标记（ETag / 游标）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RemoteManifestBlob {
    pub envelope_bytes: Vec<u8>,
    pub etag: Option<String>,
}

/// 同步副本离线抽象接口（为 Phase 2 云端 / Phase 3 局域网 / Phase 4-5 Android 预留）。
pub trait SyncReplicaAdapter: Send + Sync {
    fn probe(&self) -> Result<ReplicaProbeInfo, SyncAdapterError>;
    fn pull_manifest(&self) -> Result<Option<RemoteManifestBlob>, SyncAdapterError>;
    fn pull_records(
        &self,
        since_cursor: Option<&str>,
    ) -> Result<(Vec<SyncRecord>, Option<String>), SyncAdapterError>;
    fn push_records(&self, records: &[SyncRecord]) -> Result<Vec<RecordId>, SyncAdapterError>;
    fn push_manifest(
        &self,
        envelope_bytes: &[u8],
        expected_etag: Option<&str>,
    ) -> Result<Option<String>, SyncAdapterError>;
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
        sched.finish_failed("network_unavailable", 15);
        assert_eq!(
            sched.state(),
            SyncSchedulerState::Failed {
                code: "network_unavailable"
            }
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
}
