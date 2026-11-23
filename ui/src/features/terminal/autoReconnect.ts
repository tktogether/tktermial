//! 自动重连记账的纯函数（M2a Task 14 评审轮 1）。
//!
//! 定时器、计数与稳定窗口由 App 持有；本模块只承载可单测的计数规则，
//! 避免“预检拦截也算一次自动尝试”的配额误耗。

/** 每 pane 连续自动重连上限（成功后 60s 稳定窗口重置计数）。 */
export const AUTO_RECONNECT_MAX_ATTEMPTS = 2

/**
 * 回滚一次“已预占但未真正发起”的自动重连尝试（S2 凭证预检拦截）。
 *
 * `startPaneReconnect` 返回 false 表示未调用 `session_open`，该次不计入
 * 连续自动重连次数；计数减一，减到 0 时删除条目（不留零值残留）。
 */
export function rollbackAutoReconnectAttempt(
  counts: Map<string, number>,
  paneId: string,
): void {
  const current = counts.get(paneId)
  if (current === undefined) return
  if (current <= 1) {
    counts.delete(paneId)
  } else {
    counts.set(paneId, current - 1)
  }
}
