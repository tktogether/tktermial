//! 会话生命周期 → 传输 store 桥（M2a Task 11）。
//!
//! App 会话流与传输恢复门控的唯一接线点：SSH `session_open` 成功后登记
//! hostId（书签 uuid）→ sessionId；会话 closed / 页签/pane 关闭时解除登记
//! 并把该会话未完成任务本地置 paused；重连先解除旧会话再登记新会话。
//! 本地会话（hostId=null）不参与恢复门控。

import { useTransferStore } from './transferStore'

/** 后端会话 id（十进制字符串）→ 正整数；无效/缺省返回 null。 */
export function parseSessionNumber(
  sessionId: string | null | undefined,
): number | null {
  if (sessionId === null || sessionId === undefined || sessionId === '') return null
  const parsed = Number(sessionId)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

/** 主机会话建立：登记 hostId → sessionId（恢复按钮门控）。本地会话跳过。 */
export function registerTransferHostSession(
  hostId: string | null | undefined,
  sessionId: string | null | undefined,
): void {
  if (hostId === null || hostId === undefined || hostId === '') return
  const numeric = parseSessionNumber(sessionId)
  if (numeric === null) return
  useTransferStore.getState().registerHostSession(hostId, numeric)
}

/** 会话结束（closed / 关闭页签/pane）：解除登记并暂停该会话未完成任务。 */
export function notifyTransferSessionClosed(
  sessionId: string | null | undefined,
): void {
  const numeric = parseSessionNumber(sessionId)
  if (numeric === null) return
  useTransferStore.getState().onSessionClosed(numeric)
}

/** 会话换绑（终端内重连成功）：先解除旧 sessionId，再登记新 sessionId。 */
export function replaceTransferHostSession(
  hostId: string | null | undefined,
  oldSessionId: string | null | undefined,
  newSessionId: string | null | undefined,
): void {
  notifyTransferSessionClosed(oldSessionId)
  registerTransferHostSession(hostId, newSessionId)
}
