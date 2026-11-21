//! 凭证库口令交互的前端封装：vault_status / vault_unlock / vault_create。
//!
//! 口令仅存在于前端表单状态与本命令参数（一次性上行），后端解锁后存于
//! 内存 store；不落盘、不缓存、不回传。解锁错误文案按后端 CredError
//! Display 串识别（与 session 断线分类同一模式：匹配已知文案）。

import { invoke } from '@tauri-apps/api/core'

/** 凭证库状态：missing=未创建（首次启动）/ locked=已落盘待解锁 / unlocked=已解锁。 */
export type VaultStatus = 'missing' | 'locked' | 'unlocked'

export async function fetchVaultStatus(): Promise<VaultStatus> {
  const result = await invoke<{ status: string }>('vault_status')
  return result.status as VaultStatus
}

/** 解锁既有凭证库（口令错误 → 拒绝，文案含 "bad passphrase"）。 */
export function unlockVault(password: string): Promise<void> {
  return invoke('vault_unlock', { password }).then(() => undefined)
}

/** 创建凭证库（文件已存在时后端拒绝；首次启动缺库场景专用）。 */
export function createVault(password: string): Promise<void> {
  return invoke('vault_create', { password }).then(() => undefined)
}

/** 后端错误是否为主口令错误（CredError::BadPassword 的 Display 文案）。 */
export function isBadPasswordError(error: unknown): boolean {
  return typeof error === 'string' && error.includes('bad passphrase')
}
