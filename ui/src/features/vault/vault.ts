//! 凭证库口令交互的前端封装：状态/创建/解锁/迁移/重建/修改主口令/备份管理。
//!
//! 口令仅存在于前端表单状态与本命令参数（一次性上行），后端解锁后存于
//! 内存 store；不落盘、不缓存、不回传。G1/G2 起后端返回结构化
//! `{ code, message }`（VaultErrorCode 为 snake_case 稳定集合）；前端按 code
//! 映射本地化文案，不直接渲染后端 message。`parseVaultError` 同时兼容旧版
//! 字符串错误（"credential vault: bad passphrase" 等），供过渡期使用。

import { invoke } from '@tauri-apps/api/core'

/** 凭证库状态：missing=未创建（首次启动）/ locked=已落盘待解锁 / unlocked=已解锁。 */
export type VaultStatus = 'missing' | 'locked' | 'unlocked'

/**
 * 密钥来源（F2，与后端 vault_status.key_source 一致）：
 * none=未创建 / passphrase=主口令库 / machine=Windows 账户（DPAPI）库。
 * 未知/缺失值按 passphrase 呈现（保持既有口令解锁流，不误导进入机器流）。
 */
export type VaultKeySource = 'none' | 'passphrase' | 'machine'

/** vault_status 快照：状态 + 密钥来源（F2）+ v1 升级状态（SEC-1 F-9）。 */
export interface VaultStatusSnapshot {
  status: VaultStatus
  keySource: VaultKeySource
  /** 已解锁且磁盘仍为 v1（下次任何保存将备份并单向升级为 v2）。 */
  upgrade_pending?: boolean
  /** 已解锁时为加载/当前 schema 版本；锁定/缺失为 null。 */
  schema_version?: number | null
}

/** 凭证库命令的结构化错误码（与后端 serde snake_case 一致）。 */
export type VaultErrorCode =
  | 'bad_passphrase'
  | 'weak_passphrase'
  | 'corrupt'
  | 'io'
  | 'recovery_incomplete'
  | 'already_exists'
  | 'legacy_migration_required'
  | 'machine_key_unavailable'
  | 'invalid_state'
  | 'throttled'
  | 'internal'

/** 凭证库命令错误载荷（后端 VaultError 序列化字段）。 */
export interface VaultErrorPayload {
  code: VaultErrorCode
  message: string
}

const VAULT_ERROR_CODES: readonly VaultErrorCode[] = [
  'bad_passphrase',
  'weak_passphrase',
  'corrupt',
  'io',
  'recovery_incomplete',
  'already_exists',
  'legacy_migration_required',
  'machine_key_unavailable',
  'invalid_state',
  'throttled',
  'internal',
]

function isVaultErrorCode(value: string): value is VaultErrorCode {
  return (VAULT_ERROR_CODES as readonly string[]).includes(value)
}

/** 旧版后端字符串错误 → 稳定 code（按已知 Display 文案识别）。 */
function classifyLegacyMessage(message: string): VaultErrorCode {
  const text = message.toLowerCase()
  if (text.includes('bad passphrase') || text.includes('bad password')) {
    return 'bad_passphrase'
  }
  if (text.includes('weak passphrase')) return 'weak_passphrase'
  if (text.includes('already exists')) return 'already_exists'
  if (text.includes('explicit migration') || text.includes('legacy')) {
    return 'legacy_migration_required'
  }
  if (
    text.includes('corrupt') ||
    text.includes('decrypt') ||
    text.includes('unsupported vault version') ||
    text.includes('invalid vault')
  ) {
    return 'corrupt'
  }
  if (text.includes('io error')) return 'io'
  return 'internal'
}

/** 错误信息文本（对象 message / Error / 字符串兜底）。 */
function errorMessage(error: unknown): string {
  if (typeof error === 'string') return error
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null) {
    const message = (error as { message?: unknown }).message
    if (typeof message === 'string') return message
  }
  return String(error)
}

/**
 * 解析凭证库命令错误：结构化对象按 code 读取；未知 code 归 internal；
 * 旧版字符串按已知文案分类。绝不把后端 message 直接交给 UI 渲染。
 */
export function parseVaultError(error: unknown): VaultErrorPayload {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string') {
      return {
        code: isVaultErrorCode(code) ? code : 'internal',
        message: errorMessage(error),
      }
    }
  }
  const message = errorMessage(error)
  return { code: classifyLegacyMessage(message), message }
}

/** 错误码 → 本地化文案键（legacy 迁移由调用方先行切换视图）。 */
export function vaultErrorMessageKey(code: VaultErrorCode): string {
  switch (code) {
    case 'bad_passphrase':
      return 'vault.badPassword'
    case 'weak_passphrase':
      return 'vault.weakPassphrase'
    case 'corrupt':
      return 'vault.corrupt'
    case 'io':
      return 'vault.io'
    case 'recovery_incomplete':
      return 'vault.recoveryIncomplete'
    case 'already_exists':
      return 'vault.alreadyExists'
    case 'machine_key_unavailable':
      return 'vault.machineKeyUnavailable'
    case 'invalid_state':
      return 'vault.invalidState'
    case 'throttled':
      return 'vault.throttled'
    case 'legacy_migration_required':
    case 'internal':
      return 'vault.internal'
  }
}

/** key_source 反序列化：未知/缺失值按 passphrase 呈现（既有口令解锁流兜底）。 */
function parseVaultKeySource(value: unknown): VaultKeySource {
  if (value === 'machine' || value === 'none') return value
  return 'passphrase'
}

/** 读取凭证库状态快照（F2/SEC-1）：status + keySource + 可选升级状态。 */
export async function fetchVaultStatus(): Promise<VaultStatusSnapshot> {
  const result = await invoke<{
    status: string
    key_source?: string
    upgrade_pending?: boolean
    schema_version?: number | null
  }>('vault_status')
  return {
    status: result.status as VaultStatus,
    keySource: parseVaultKeySource(result.key_source),
    ...(result.upgrade_pending !== undefined ? { upgrade_pending: result.upgrade_pending } : {}),
    ...(result.schema_version !== undefined ? { schema_version: result.schema_version } : {}),
  }
}

/** 解锁既有凭证库；口令错误/损坏/IO/需要显式迁移以 VaultErrorPayload 拒绝。 */
export function unlockVault(password: string): Promise<void> {
  return invoke('vault_unlock', { password }).then(() => undefined)
}

/**
 * 解锁机器绑定凭证库（F2）：无口令参数，后端幂等；DPAPI 解密失败以
 * machine_key_unavailable 拒绝（不适用口令限速）。
 */
export function unlockMachineVault(): Promise<void> {
  return invoke('vault_unlock_machine').then(() => undefined)
}

/**
 * 创建凭证库（文件已存在时后端拒绝；首次启动缺库场景专用）。
 * `password` 为 null → 机器绑定库（F2 免主口令，无口令策略交互）。
 */
export function createVault(password: string | null): Promise<void> {
  return invoke('vault_create', { password }).then(() => undefined)
}

/** 旧空口令库显式迁移：仅用户确认后重加密写盘；成功后库已解锁。 */
export function migrateLegacyVault(newPassword: string): Promise<void> {
  return invoke('vault_migrate_legacy', { newPassword }).then(() => undefined)
}

/** 重建结果：只含备份文件名（不含完整路径）与解除的凭证引用数。 */
export interface VaultRebuildResult {
  backup_vault_file: string | null
  backup_bookmarks_file: string | null
  cleared_bookmarks: number
}

/**
 * 备份并重建凭证库（旧库/书签先备份，引用全解除；F2 扩展加密方式）：
 * `createMachine=true` 重建为机器绑定库（后端忽略 newPassword，传 null）；
 * 否则为既有口令库（newPassword 必填且满足 ≥12 策略）。
 */
export function rebuildVault(input: {
  newPassword: string | null
  createMachine: boolean
}): Promise<VaultRebuildResult> {
  return invoke<VaultRebuildResult>('vault_rebuild', {
    newPassword: input.newPassword,
    createMachine: input.createMachine,
  })
}

/** 备份列表项（Rust VaultBackupInfo 无 rename_all，按 snake_case 读取）。 */
export interface VaultBackupInfo {
  name: string
  path: string
  kind: 'vault' | 'bookmarks'
  modified_at_ms: number
  /**
   * vault 类备份的加密形态（T3-M1，后端逐条嗅探）：true=机器信封（当前
   * Windows 账户加密，仅本机本账户可恢复）；false/缺省=主口令库或
   * bookmarks 备份（不适用）。仅在该字段为 true 时展示适用范围标注。
   */
  machine_encrypted?: boolean
}

/** 数据目录中的备份文件（按修改时间降序；非数组应答视为空列表）。 */
export function listVaultBackups(): Promise<VaultBackupInfo[]> {
  return invoke<VaultBackupInfo[]>('vault_list_backups').then((list) =>
    Array.isArray(list) ? list : [],
  )
}

/** 删除指定备份文件（后端只接受数据目录下匹配前缀的普通文件名）。 */
export function deleteVaultBackup(name: string): Promise<void> {
  return invoke('vault_delete_backup', { name }).then(() => undefined)
}

/** 修改主口令：当前口令以磁盘解密验证；旧主口令随后失效。 */
export function changeMasterPassphrase(
  currentPassword: string,
  newPassword: string,
): Promise<void> {
  return invoke('vault_change_master', { currentPassword, newPassword }).then(
    () => undefined,
  )
}

/** 设置主口令（F2：机器库 → 口令库）；≥12 策略由后端强制。 */
export function setMasterPassphrase(newPassword: string): Promise<void> {
  return invoke('vault_set_master', { newPassword }).then(() => undefined)
}

/** 移除主口令（F2：口令库 → 机器库）；当前口令经后端验证，限速同修改主口令。 */
export function removeMasterPassphrase(currentPassword: string): Promise<void> {
  return invoke('vault_remove_master', { currentPassword }).then(() => undefined)
}

/** 启动时损坏主机目录文件被隔离后的恢复通知（G2-01）。 */
export interface BookmarksRecoveryNotice {
  /** 数据目录下的备份文件名（界面只显示该名称）。 */
  backup_file: string
  /** 备份文件完整路径（仅用于“在资源管理器中显示”）。 */
  backup_path: string
}

/**
 * 读取恢复通知：后端实际结构为 `{ backupFile, backupPath }`（camelCase），
 * 兼容旧/简报中的 `{ backup_file, backup_path }`（camelCase 优先）。无通知返回 null。
 */
export function fetchBookmarksRecoveryNotice(): Promise<BookmarksRecoveryNotice | null> {
  return invoke<unknown>('bookmarks_recovery_notice').then((raw) => {
    if (typeof raw !== 'object' || raw === null) return null
    const record = raw as Record<string, unknown>
    const backupFile = record.backupFile ?? record.backup_file
    const backupPath = record.backupPath ?? record.backup_path
    if (typeof backupFile !== 'string' || typeof backupPath !== 'string') {
      return null
    }
    return { backup_file: backupFile, backup_path: backupPath }
  })
}
