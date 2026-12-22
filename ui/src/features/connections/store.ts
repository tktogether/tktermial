//! 连接中心数据层：Task 11 后端命令（bookmarks_/groups_/credentials_）的
//! 前端唯一封装 + 领域类型 + 台账/目录共用的编号推导。
//!
//! - 领域类型与后端 tk_core serde 序列化一一对应（结构体字段 snake_case 原样）；
//! - 凭证只以 summary 形态回传（id/name/kind 类别名），秘密永不回传前端；
//! - 编号：无独立字段，按目录遍历顺序推导（分组 1、1.1…；未分组书签顺延）。

import { invoke } from '@tauri-apps/api/core'
import { normalizeTotpInputForAdd, normalizeTotpInputForUpdate } from '../totp/api'
import type { TotpAlgorithm, TotpInput } from '../totp/types'

/** 端口转发类型（与 tk_core model::TunnelKind 一致）。 */
export type TunnelKind = 'local' | 'remote' | 'dynamic'

/** 书签关联的单条端口转发规则（与 tk_core model::TunnelRule 一致）。 */
export interface TunnelRule {
  id: string
  kind: TunnelKind
  bind_host: string
  bind_port: number
  target_host: string
  target_port: number
  enabled: boolean
}

/** host-owned 凭证目标快照（与 tk_core credentials::CredentialTarget 一致）。 */
export interface CredentialTarget {
  host: string
  port: number
  username: string
}

/** host-owned 绑定状态（与后端 CredentialSummary.binding_state 一致）。 */
export type BindingState = 'confirmed' | 'legacy_unconfirmed' | 'missing'

/** 书签（与 tk_core model::Bookmark 一致）。 */
export interface Bookmark {
  id: string
  name: string
  group_id: string | null
  host: string
  port: number
  username: string
  credential_id: string | null
  color: string | null
  /** 收藏星标（M1.1 吸收段）：与 tk_core model::Bookmark::favorite 对应；
   * 旧数据缺字段经 serde default 读为 false。 */
  favorite: boolean
  /** 上次连接时间（epoch 秒；Round 9）：会话进入已建立态时后端戳记；
   * 空值显示"—"（旧数据缺字段经 serde default 为 null）。 */
  last_connected_at: number | null
  /** 端口转发规则（M2b）：保存时必须透传保真，避免覆盖清空。 */
  tunnels?: TunnelRule[]
}

/** 分组（与 tk_core model::Group 一致）。 */
export interface Group {
  id: string
  name: string
  parent_id: string | null
}

/** 凭证列表项：不含任何秘密字段（后端 CredentialSummary 直通）。 */
export interface CredentialSummary {
  id: string
  name: string
  /** 认证类别名（"password" | "key"），供图签/台账"认证"列展示，不含秘密。 */
  kind: 'password' | 'key'
  /** 密钥凭证是否带口令（计算字段，不落盘）；口令凭证为空。 */
  has_passphrase?: boolean | null
  /** 归属（H2）：共享凭证 / 随主机保存（host-owned，秘密仍在加密凭证库）。
   * 旧后端/旧夹具缺省时按 shared 处理。 */
  scope?: 'shared' | 'host'
  /** host-owned 时为 owner 主机 id；shared 或 missing 为空。 */
  owner_bookmark_id?: string | null
  /** SEC-1：confirmed 时为绑定目标快照；其余为 null/undefined。 */
  bound_target?: CredentialTarget | null
  /** SEC-1："confirmed" | "legacy_unconfirmed" | "missing"；shared 为 null/undefined。 */
  binding_state?: BindingState | null
  /** M3 B3（M3a）：是否已配置 TOTP（零秘密；仅非秘密元数据）。 */
  has_totp?: boolean
  totp_issuer?: string | null
  totp_account?: string | null
  totp_algorithm?: TotpAlgorithm | null
  totp_digits?: number | null
  totp_period?: number | null
  totp_weak_secret?: boolean
}

/** 新建凭证载荷：秘密仅本次保存上行，后端写入加密库。 */
export type CredentialInputKind =
  | { Password: { secret: string } }
  | { Key: { pem: string; passphrase?: string } }

export interface CredentialInput {
  name: string
  kind: CredentialInputKind
  /** 有值时创建 host-owned 凭证并绑定该主机（H2；秘密不进入书签）。 */
  owner_bookmark_id?: string | null
  /** SEC-1：host-owned 创建时必填精确目标快照；shared 必须为空。 */
  target?: CredentialTarget | null
  /** M3 B3（M3a）：可选 TOTP 配置（`keep`/`clear` 在 add 时自动省略）。 */
  totp?: TotpInput
}

/** 更新凭证载荷：`kind` 缺省保留原秘密，`clearKeyPassphrase` 清除密钥口令。 */
export interface CredentialUpdateInput {
  id: string
  name: string
  kind?: CredentialInputKind
  clearKeyPassphrase?: boolean
  /** M3 B3（M3a）：可选 TOTP 变更（`keep` 缺省省略）。 */
  totp?: TotpInput
}

// —— 主机指纹记录（known_hosts；S5 展示/清除/重建） ——

/** 一条 known_hosts 记录（与后端 tk_core `KnownHostEntry` 一致）。 */
export interface KnownHostRecord {
  host: string
  port: number
  fingerprint: string
}

/** 全部记录（文件损坏时命令报错，前端据此显示"读取失败"而非空态）。 */
export async function listKnownHosts(): Promise<KnownHostRecord[]> {
  return invoke<KnownHostRecord[]>('known_hosts_list')
}

/** 清除单条记录；返回是否实际删除（幂等）。 */
export async function forgetKnownHost(host: string, port: number): Promise<boolean> {
  return invoke<boolean>('known_hosts_forget', { host, port })
}

/** 重建记录文件（清空全部指纹记录；调用方须先经 danger 确认）。 */
export async function resetKnownHosts(): Promise<void> {
  await invoke('known_hosts_reset')
}

// —— 书签 ——

export async function listBookmarks(): Promise<Bookmark[]> {
  return invoke<Bookmark[]>('bookmarks_list')
}

export async function upsertBookmark(bookmark: Bookmark): Promise<void> {
  await invoke('bookmarks_upsert', { bookmark })
}

/** 守卫版书签写入（SEC-1 §8.3）：必要时经原生确认后“绑定先落盘、书签后写”。 */
export async function upsertBookmarkConfirmedTarget(bookmark: Bookmark): Promise<void> {
  await invoke('bookmarks_upsert_confirmed_target', { bookmark })
}

export async function deleteBookmark(id: string): Promise<void> {
  await invoke('bookmarks_delete', { id })
}

// —— 分组 ——

export async function listGroups(): Promise<Group[]> {
  return invoke<Group[]>('groups_list')
}

export async function upsertGroup(group: Group): Promise<void> {
  await invoke('groups_upsert', { group })
}

export async function deleteGroup(id: string): Promise<void> {
  await invoke('groups_delete', { id })
}

// —— 凭证（summary 形态；秘密只进不出） ——

export async function listCredentials(): Promise<CredentialSummary[]> {
  return invoke<CredentialSummary[]>('credentials_list')
}

export async function addCredential(input: CredentialInput): Promise<string> {
  const normalizedTotp = normalizeTotpInputForAdd(input.totp)
  const credential: CredentialInput = {
    name: input.name,
    kind: input.kind,
    ...(input.owner_bookmark_id !== undefined ? { owner_bookmark_id: input.owner_bookmark_id } : {}),
    ...(input.target !== undefined ? { target: input.target } : {}),
    ...(normalizedTotp !== undefined ? { totp: normalizedTotp } : {}),
  }
  return invoke<string>('credentials_add', { credential })
}

export async function updateCredential(input: CredentialUpdateInput): Promise<void> {
  const normalizedTotp = normalizeTotpInputForUpdate(input.totp)
  await invoke('credentials_update', {
    id: input.id,
    name: input.name,
    kind: input.kind ?? null,
    clearKeyPassphrase: input.clearKeyPassphrase ?? false,
    ...(normalizedTotp !== undefined ? { totp: normalizedTotp } : {}),
  })
}

/** 按 id 删除凭证（仅供新建凭证失败回滚：目标尚未绑定书签）。 */
export async function deleteCredential(id: string): Promise<void> {
  await invoke('credentials_delete', { id })
}

/** 删除凭证（含引用清理）的两阶段结果状态（后端 CredentialDeleteStatus）。 */
export type CredentialDeleteStatus =
  | 'deleted'
  | 'references_cleared_delete_failed'
  | 'references_not_cleared'

/** `credentials_delete_with_cleanup` 应答：先清引用、后删凭证的结果。 */
export interface CredentialDeleteResult {
  /** 凭证是否实际删除（不存在时为 false）。 */
  removed: boolean
  /** 本次解除的书签引用数。 */
  cleared_bookmarks: number
  status: CredentialDeleteStatus
  /** 失败原因原文（成功为 null）。 */
  error: string | null
}

/**
 * 删除凭证并解除其全部书签引用（S2）：后端保证先重写书签、后删凭证；
 * 两步失败以 `status` 返回明确恢复状态。调用方须在返回后刷新书签与
 * 凭证两处（失败时引用可能已解除）。
 */
export async function deleteCredentialWithCleanup(
  id: string,
): Promise<CredentialDeleteResult> {
  return invoke<CredentialDeleteResult>('credentials_delete_with_cleanup', { id })
}

/**
 * 把仅被单台主机引用的共享凭证转为 host-owned（H2）：只加绑定，不复制
 * 秘密、不改主机 credential_id；返回更新后的 summary。
 */
export async function convertCredentialToHost(
  id: string,
  ownerBookmarkId: string,
): Promise<CredentialSummary> {
  return invoke<CredentialSummary>('credentials_convert_to_host', {
    id,
    ownerBookmarkId,
  })
}

/**
 * 删除某主机的 host-owned 凭证（H2b 删除主机后调用）：凭证与绑定一并删除；
 * 无绑定返回 false。主机仍存在并引用该凭证时后端拒绝，须先删除主机。
 */
export async function deleteOwnedCredentialForBookmark(
  bookmarkId: string,
): Promise<boolean> {
  return invoke<boolean>('credentials_delete_owned_for_bookmark', { bookmarkId })
}

// —— SEC-1 绑定诊断与显式清理 IPC ——

/** 惰性绑定/标记诊断项（与后端 `InertBindingDiagnostic` 一致）。 */
export interface InertBindingDiagnostic {
  credential_id: string
  owner_bookmark_id: string | null
  kind: 'inert_binding' | 'inert_marker'
}

/** marker-only 的缺失绑定诊断项（与后端 `MissingOwnedDiagnostic` 一致）。 */
export interface MissingOwnedDiagnostic {
  credential_id: string
  name: string
  referencing_bookmark_ids: string[]
}

/** 孤儿存活绑定诊断项（与后端 `OrphanBindingDiagnostic` 一致）。 */
export interface OrphanBindingDiagnostic {
  credential_id: string
  owner_bookmark_id: string
  owner_exists: boolean
  referencing_bookmark_ids: string[]
}

/** `vault_diagnose_bindings` 返回结构（与后端 `VaultBindingDiagnostics` 一致）。 */
export interface VaultBindingDiagnostics {
  inert_bindings: InertBindingDiagnostic[]
  missing_owned: MissingOwnedDiagnostic[]
  orphan_bindings: OrphanBindingDiagnostic[]
}

/** 只读诊断凭证库绑定异常（不含目标值或秘密）。 */
export async function vaultDiagnoseBindings(): Promise<VaultBindingDiagnostics> {
  return invoke<VaultBindingDiagnostics>('vault_diagnose_bindings')
}

/** 清理无任何主机引用的存活孤儿 host-owned 凭证（返回清理条数）。 */
export async function cleanupOrphanHostBindings(): Promise<number> {
  return invoke<number>('cleanup_orphan_host_bindings')
}

/** 清理指向不存在凭证的惰性绑定/标记（后端写前备份）。 */
export async function vaultCleanupInertBindings(ids: string[]): Promise<number> {
  return invoke<number>('vault_cleanup_inert_bindings', { ids })
}

/** 删除 marker-only 的 missing host-owned 凭证（后端写前备份并先清引用）。 */
export async function vaultDeleteMissingOwned(
  id: string,
): Promise<CredentialDeleteResult> {
  return invoke<CredentialDeleteResult>('vault_delete_missing_owned', { id })
}

// —— 分组删除的再挂接（评审修复 #1） ——

/**
 * 删除分组前取回其直接子分组的升级形态（`parent_id` 置空 → 升为根分组）。
 *
 * core `GroupStore::delete` 只把本组书签的 `group_id` 置空、不处理子分组
 * `parent_id`（core 冻结不改）；若不先升级，子分组及其后代书签会因父链断裂
 * 从目录与台账消失（不可达）。调用方逐个 `groups_upsert` 回写升级结果后再
 * `groups_delete`（App.removeGroup 与树测试共用本函数）。
 */
export function reparentChildrenOnDelete(groups: Group[], groupId: string): Group[] {
  return groups
    .filter((g) => g.parent_id === groupId)
    .map((g) => ({ ...g, parent_id: null }))
}

// —— 编号推导（目录与台账共用） ——

/**
 * 按目录层级推导显示编号：分组按声明顺序取根层序号（1、2…），
 * 子分组/组内书签以点分层级（1.1、1.2…）顺延；未分组书签排在全部分组
 * 之后取根层序号。返回 id → 编号文本。
 */
export function computeNumbers(groups: Group[], bookmarks: Bookmark[]): Map<string, string> {
  const numbers = new Map<string, string>()
  const childrenOf = (parentId: string | null): Group[] =>
    groups.filter((g) => g.parent_id === parentId)
  const bookmarksOf = (groupId: string | null): Bookmark[] =>
    bookmarks.filter((b) => b.group_id === groupId)

  let rootNo = 0
  const walkGroup = (group: Group, prefix: string): void => {
    numbers.set(group.id, prefix)
    childrenOf(group.id).forEach((child, i) => walkGroup(child, `${prefix}.${i + 1}`))
    bookmarksOf(group.id).forEach((b, i) => numbers.set(b.id, `${prefix}.${i + 1}`))
  }

  const roots = childrenOf(null)
  const ungrouped = bookmarksOf(null)
  // 全部根层条目（分组优先，其后未分组书签）共用一套根序号。
  roots.forEach((g) => walkGroup(g, String(++rootNo)))
  ungrouped.forEach((b) => numbers.set(b.id, String(++rootNo)))
  return numbers
}
