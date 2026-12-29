//! 接通前凭证预检（S2）：书签只存 credential_id，接通前必须确认引用可用。
//!
//! 结果三态（brief 契约 `assertConnectable`）：
//! - 未配置（credential_id=null）→ `missingCredential`；
//! - 悬空（credential_id 非空但凭证库不存在该 id）→ `danglingCredential`；
//! - 跨主机 host-owned（凭证存在但归属其他书签）→ `danglingCredential`：
//!   该秘密不属于本机，直连会越过“随主机管理”边界，必须回到编辑表单。
//! - 有效引用 → `ok`。
//!
//! 纯函数（无 IPC）：调用方（App）据此弹 ConfirmDialog 并打开主机编辑表单，
//! 且不得创建页签。引用计数/删除清理归 S2 其余部分，本模块只做可接通性判定。

import type { Bookmark, CredentialSummary } from './store'
import { matchBindingErrorPrefix } from '../terminal/session'

/** 台账批量接通单次上限（R-B2 裁定：防止多签雪崩）。 */
export const BATCH_CONNECT_MAX = 10

/** 不可接通原因：未配置 / 引用的凭证已删除 / 绑定未确认 / 目标不一致 / 绑定缺失 / 跨主机归属不匹配。 */
export type ConnectBlockReason =
  | 'missingCredential'
  | 'danglingCredential'
  | 'bindingUnconfirmed'
  | 'targetMismatch'
  | 'bindingMissing'
  | 'ownerMismatch'

export type ConnectPrecheck = { ok: true } | { ok: false; reason: ConnectBlockReason }

/** 判定书签当前是否可接通（credential_id 必须指向有效且绑定匹配目标的凭证）。 */
export function assertConnectable(
  bookmark: Bookmark,
  credentials: CredentialSummary[],
): ConnectPrecheck {
  if (bookmark.credential_id === null) {
    return { ok: false, reason: 'missingCredential' }
  }
  const referenced = credentials.find(
    (credential) => credential.id === bookmark.credential_id,
  )
  if (referenced === undefined) {
    return { ok: false, reason: 'danglingCredential' }
  }
  // I3 最后防线之一：host-owned 只能由 owner 书签接通（同属悬空处理）。
  if (
    referenced.scope === 'host' &&
    referenced.owner_bookmark_id != null &&
    referenced.owner_bookmark_id !== bookmark.id
  ) {
    return { ok: false, reason: 'danglingCredential' }
  }
  // SEC-1 §11.3：host-owned 绑定状态预检（fail closed——缺 binding_state 或
  // confirmed 缺 bound_target 均按未确认阻断）。
  if (referenced.scope === 'host') {
    if (referenced.binding_state === 'missing') {
      return { ok: false, reason: 'bindingMissing' }
    }
    if (
      referenced.binding_state === 'legacy_unconfirmed' ||
      referenced.binding_state == null ||
      referenced.bound_target == null
    ) {
      return { ok: false, reason: 'bindingUnconfirmed' }
    }
    const { host, port, username } = referenced.bound_target
    if (host !== bookmark.host || port !== bookmark.port || username !== bookmark.username) {
      return { ok: false, reason: 'targetMismatch' }
    }
  }
  return { ok: true }
}

/**
 * 会话建立失败原因 → 凭证预检原因（R1 I5 / SEC-1）。
 *
 * 预检通过后凭证仍可能被并发删除或绑定状态变更。调用方据此刷新快照并
 * 转入"编辑主机"预检，而不是停留在通用失败 pane 上循环重试。
 * 其他错误（网络/认证/PTY）返回 null，不误判为凭证问题。
 */
export function classifyCredentialFailure(error: unknown): ConnectBlockReason | null {
  const prefix = matchBindingErrorPrefix(error)
  if (prefix === 'credential_owner_mismatch:') return 'ownerMismatch'
  if (prefix === 'credential_binding_unconfirmed:') return 'bindingUnconfirmed'
  if (prefix === 'credential_target_mismatch:') return 'targetMismatch'
  if (prefix === 'credential_binding_missing:') return 'bindingMissing'
  if (prefix !== null) return null
  const text =
    typeof error === 'string'
      ? error
      : error instanceof Error
        ? error.message
        : String(error)
  if (text.includes('has no credential')) return 'missingCredential'
  if (text.includes('credential not found')) return 'danglingCredential'
  return null
}
