//! 接通前凭证预检（S2）：书签只存 credential_id，接通前必须确认引用可用。
//!
//! 结果三态（brief 契约 `assertConnectable`）：
//! - 未配置（credential_id=null）→ `missingCredential`；
//! - 悬空（credential_id 非空但凭证库不存在该 id）→ `danglingCredential`；
//! - 有效引用 → `ok`。
//!
//! 纯函数（无 IPC）：调用方（App）据此弹 ConfirmDialog 并打开主机编辑表单，
//! 且不得创建页签。引用计数/删除清理归 S2 其余部分，本模块只做可接通性判定。

import type { Bookmark, CredentialSummary } from './store'

/** 不可接通原因：未配置 / 引用的凭证已删除。 */
export type ConnectBlockReason = 'missingCredential' | 'danglingCredential'

export type ConnectPrecheck = { ok: true } | { ok: false; reason: ConnectBlockReason }

/** 判定书签当前是否可接通（credential_id 必须指向凭证库中存在的凭证）。 */
export function assertConnectable(
  bookmark: Bookmark,
  credentials: CredentialSummary[],
): ConnectPrecheck {
  if (bookmark.credential_id === null) {
    return { ok: false, reason: 'missingCredential' }
  }
  if (!credentials.some((credential) => credential.id === bookmark.credential_id)) {
    return { ok: false, reason: 'danglingCredential' }
  }
  return { ok: true }
}

/**
 * 会话建立失败原因 → 凭证预检原因（R1 I5）。
 *
 * 预检通过后凭证仍可能被并发删除，`session_open` 此时以
 * `bookmark <id> has no credential`（AppError::NoCredential）或
 * `credential not found: <id>`（AppError::Store）拒绝。调用方据此刷新
 * 快照并转入"编辑主机"预检，而不是停留在通用失败 pane 上循环重试。
 * 其他错误（网络/认证/PTY）返回 null，不误判为凭证问题。
 */
export function classifyCredentialFailure(error: unknown): ConnectBlockReason | null {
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
