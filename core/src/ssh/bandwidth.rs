//! 全局传输带宽限速器（F5 Task 5-3a）。
//!
//! [`BandwidthLimiter`] 以单一 `next` 时间点串行化所有调用方的字节预算：
//! 每次 [`BandwidthLimiter::reserve`] 从 `max(now, next)` 起按
//! `bytes / limit` 推进 `next`，调用方据此在 [`BandwidthLimiter::consume`]
//! 中异步等待。多个并发传输共享同一实例，总吞吐不超过上限，不按任务翻倍；
//! `limit == 0` 表示不限（不分配预算、不等待）。
//!
//! 边界：
//! - 时长用 `u128` 计算并向上取整（`bytes * 1e9 / limit` 纳秒），bytes 再大
//!   也不会溢出；单次等待另有上限（[`MAX_THROTTLE_DELAY`]），避免异常参数
//!   造成数年级睡眠或时间点溢出。
//! - [`BandwidthLimiter::set_limit`] 重置 `next` 为当前时刻：旧限额下已排队
//!   的预留不再延迟新限额的首块；已进入 sleep 的调用方不受影响（其 start
//!   已固定），下一块起按新限额。
//! - 等待为 tokio 异步 sleep，不阻塞 worker；取消由调用方（外层 select）
//!   负责，sleep future 被丢即取消。

use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use tokio::time::Instant;

/// 单次限速等待上限（24 小时）：防止极端参数（极小 limit + 极大 bytes）
/// 产生数年级 `Instant` 偏移或溢出；正常范围（≥64 KiB/s、256 KiB 块）
/// 远低于此值。
const MAX_THROTTLE_DELAY: Duration = Duration::from_secs(24 * 60 * 60);

/// 全局带宽限速器（限额按字节/秒，0 表示不限）。
pub struct BandwidthLimiter {
    limit_bytes_per_sec: AtomicU64,
    /// 下一块最早可开始的时间点（跨并发任务共享）。
    next: Mutex<Instant>,
}

impl std::fmt::Debug for BandwidthLimiter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BandwidthLimiter")
            .field("limit_bytes_per_sec", &self.limit())
            .finish()
    }
}

impl BandwidthLimiter {
    /// 以字节/秒创建限速器；0 表示不限。
    pub fn new(limit_bytes_per_sec: u64) -> Self {
        Self {
            limit_bytes_per_sec: AtomicU64::new(limit_bytes_per_sec),
            next: Mutex::new(Instant::now()),
        }
    }

    /// 当前限额（字节/秒，0 表示不限）。
    pub fn limit(&self) -> u64 {
        self.limit_bytes_per_sec.load(Ordering::SeqCst)
    }

    /// 更新限额并把 `next` 重置为当前时刻（避免旧预留延迟新限额的首块）。
    /// 0 表示不限。
    pub fn set_limit(&self, limit_bytes_per_sec: u64) {
        self.limit_bytes_per_sec
            .store(limit_bytes_per_sec, Ordering::SeqCst);
        *self.next.lock().unwrap_or_else(|error| error.into_inner()) = Instant::now();
    }

    /// 预留 `bytes` 的发送预算。
    ///
    /// `limit == 0` 返回 `None`（不限，调用方无需等待）；否则返回本块最早
    /// 可开始的时刻，并把共享 `next` 推进 `ceil(bytes * 1e9 / limit)` 纳秒。
    pub fn reserve(&self, bytes: u64) -> Option<Instant> {
        let limit = self.limit();
        if limit == 0 {
            return None;
        }
        let now = Instant::now();
        let mut next = self.next.lock().unwrap_or_else(|error| error.into_inner());
        let start = (*next).max(now);
        // u128：bytes 最大 2^64-1，乘 1e9 后仍远小于 2^128，不会溢出。
        let nanos = (u128::from(bytes) * 1_000_000_000u128).div_ceil(u128::from(limit));
        let duration =
            Duration::from_nanos(nanos.min(u128::from(u64::MAX)) as u64).min(MAX_THROTTLE_DELAY);
        *next = start + duration;
        Some(start)
    }

    /// 预支 `bytes` 预算并异步等待到可发送时刻（`limit == 0` 立即返回）。
    pub async fn consume(&self, bytes: u64) {
        if let Some(start) = self.reserve(bytes) {
            tokio::time::sleep_until(start).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    /// 0 表示不限：不预留、不等待。
    #[tokio::test(start_paused = true)]
    async fn zero_limit_is_unlimited() {
        let limiter = BandwidthLimiter::new(0);
        assert_eq!(limiter.limit(), 0);
        assert!(limiter.reserve(u64::MAX).is_none());
        let before = Instant::now();
        limiter.consume(1024 * 1024).await;
        assert_eq!(Instant::now(), before, "unlimited consume must not wait");
    }

    /// 预留按顺序累计：500+500+1000 字节在 1000 B/s 下分别从 0/500/1000ms
    /// 起算，累计 2 秒。
    #[tokio::test(start_paused = true)]
    async fn reserve_schedules_blocks_sequentially() {
        let limiter = BandwidthLimiter::new(1000);
        let base = Instant::now();
        assert_eq!(limiter.reserve(500), Some(base));
        assert_eq!(
            limiter.reserve(500),
            Some(base + Duration::from_millis(500))
        );
        assert_eq!(
            limiter.reserve(1000),
            Some(base + Duration::from_millis(1000))
        );
        // 第四次预留排在第三次之后（next 累计到 2s）。
        assert_eq!(limiter.reserve(1), Some(base + Duration::from_millis(2000)));
    }

    /// 时长向上取整：1 字节 / 3 B/s 必须至少等待 1ns，不能为 0（否则
    /// 极小分块永不限速）。
    #[tokio::test(start_paused = true)]
    async fn duration_rounds_up_to_at_least_one_nanosecond() {
        let limiter = BandwidthLimiter::new(3);
        let base = Instant::now();
        assert_eq!(limiter.reserve(1), Some(base));
        assert_eq!(
            limiter.reserve(1),
            Some(base + Duration::from_nanos(333_333_334))
        );
    }

    /// set_limit 重置 next：旧限额造成的排队延迟不透传到新限额的首块；
    /// 0 同样立即取消等待。
    #[tokio::test(start_paused = true)]
    async fn set_limit_resets_schedule() {
        let limiter = BandwidthLimiter::new(1000);
        limiter.reserve(10_000); // next 推进 10s。
        let base = Instant::now();
        limiter.set_limit(2000);
        assert_eq!(limiter.limit(), 2000);
        assert_eq!(limiter.reserve(2000), Some(base));
        limiter.set_limit(0);
        assert_eq!(limiter.limit(), 0);
        assert!(limiter.reserve(1).is_none());
    }

    /// 超大 bytes 不溢出：u64::MAX 字节在极小限额下只产生受上限约束的
    /// 时长，reserve 仍返回有效时刻，后续预留继续排队。
    #[tokio::test(start_paused = true)]
    async fn huge_reservation_does_not_overflow() {
        let limiter = BandwidthLimiter::new(1);
        let base = Instant::now();
        assert_eq!(limiter.reserve(u64::MAX), Some(base));
        assert_eq!(
            limiter.reserve(1),
            Some(base + MAX_THROTTLE_DELAY),
            "duration must saturate at the delay cap"
        );
    }

    /// 并发 consume 共享同一 next：4×250 字节在 1000 B/s 下总等待 750ms
    /// （若按任务各自限速则只需 250ms）；等待为异步 sleep。
    #[tokio::test(start_paused = true)]
    async fn concurrent_consume_shares_one_schedule() {
        let limiter = BandwidthLimiter::new(1000);
        let start = Instant::now();
        tokio::join!(
            limiter.consume(250),
            limiter.consume(250),
            limiter.consume(250),
            limiter.consume(250),
        );
        assert_eq!(
            Instant::now() - start,
            Duration::from_millis(750),
            "total budget is shared across concurrent transfers"
        );
    }

    /// 多个任务从不同线程并发预留：收集返回的 start，按时间排序后每块恰好
    /// 占用 1 秒槽位、互不重叠且严格递增（不依赖 wall clock 的当前时刻）。
    #[test]
    fn reserve_is_atomic_across_threads() {
        const THREADS: usize = 8;
        let limiter = Arc::new(BandwidthLimiter::new(1000));
        let mut handles = Vec::new();
        for _ in 0..THREADS {
            let limiter = Arc::clone(&limiter);
            handles.push(std::thread::spawn(move || {
                limiter
                    .reserve(1000)
                    .expect("finite limit must reserve a start time")
            }));
        }
        let mut starts: Vec<Instant> = handles
            .into_iter()
            .map(|handle| handle.join().expect("reserve thread"))
            .collect();
        assert_eq!(starts.len(), THREADS);
        starts.sort();
        for pair in starts.windows(2) {
            assert!(pair[1] > pair[0], "starts must be strictly increasing");
            assert_eq!(
                pair[1] - pair[0],
                Duration::from_secs(1),
                "each reservation owns a non-overlapping 1s slot"
            );
        }
    }
}
