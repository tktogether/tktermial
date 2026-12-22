//! M3 B4 自有敏感剪贴板标记（零依赖共享模块，避免 `clipboard.ts` 与 `appLockStore.ts` 循环引用）。
//!
//! 规则（评审 I-2）：
//! - 仅在应用主动复制 TOTP 等敏感验证码时标记 `owned = true` 并设置 60s TTL；
//! - 应用内后续任意非敏感复制成功时立即清除标记（锁屏绝不抹掉用户随后复制的非敏感内容）；
//! - 绝不在锁屏时主动读取 OS 剪贴板做内容比对/哈希（避免触碰其他应用剪贴板）。

export const SENSITIVE_CLIPBOARD_TTL_MS = 60_000

let owned = false
let expiresAt: number | null = null

export function markSensitiveClipboardOwned(ttlMs: number = SENSITIVE_CLIPBOARD_TTL_MS): void {
  owned = true
  expiresAt = Date.now() + Math.max(0, ttlMs)
}

export function clearSensitiveClipboardOwned(): void {
  owned = false
  expiresAt = null
}

export function getSensitiveClipboardSnapshot(): { owned: boolean; expiresAt: number | null } {
  return { owned, expiresAt }
}

/** 消费当前敏感剪贴板标记；仅当仍处于有效期窗口内时返回 `true`。 */
export function consumeSensitiveClipboardOwned(): boolean {
  const shouldClear = owned && expiresAt !== null && Date.now() <= expiresAt
  owned = false
  expiresAt = null
  return shouldClear
}
