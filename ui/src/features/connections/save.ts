//! 书签保存编排（S1/H2）：加密凭证库为长期秘密唯一真相，书签只存 credential_id。
//!
//! - `auth=password/key` 且 `targetCredentialId` 为空：为当前主机创建 host-owned
//!   凭证（owner_bookmark_id = 书签 id，名称自动取主机名，界面不要求输入）。
//!   创建前先清理本机遗留的孤儿 owned（owner=本机、无任何书签引用）；owner
//!   冲突时清理孤儿后自动重试一次，仍失败映射为本地化可操作错误。
//!   保存前孤儿清理失败与 owner 冲突最终失败同样以 [`OwnedCleanupError`]
//!   上抛（phase=`blocked`/`conflict`），App 可在表单关闭后保留“重试清理”
//!   入口，且不会把未保存的主机误写为“已保存”。
//!   成功后 upsert 书签；upsert 失败删除刚建凭证回滚；直接删除失败再按
//!   owner 幂等清理一次（二次清理成功即上抛原始保存错误，不留不可见 owned；
//!   两次都失败抛 [`OwnedCleanupError`] phase=`rollback`，不得静默）。
//! - `auth=password/key` 且带目标 id：走 `credentials_update`（留空秘密由表单
//!   表达为空串/缺省，`kind` 缺省即保留原秘密）；不新增凭证。目标既可以是
//!   本主机的 host-owned 凭证，也可以是用户显式确认后的共享凭证。
//! - `auth=existing` 只更新书签绑定（仅共享凭证）；`auth=none` 解绑。
//! - upsert 成功后若最终绑定不是本主机的 host-owned，而全量 summary 中仍存在
//!   `scope=host && owner_bookmark_id=本机` 的条目，调用
//!   `deleteOwnedCredentialForBookmark` 清理本机旧 secret（幂等，不依赖书签
//!   当前指向，首次清理失败后再次保存仍可重试）；清理失败上抛
//!   [`OwnedCleanupError`]（含 bookmarkId），App 可保留可重试入口。
//! - 书签错误语义依赖 core `BookmarkStore::upsert` 的写盘失败内存回滚：
//!   `upsertBookmark` 抛错即“书签未被应用”，因此无需再补偿/回写旧快照。
//!
//! 纯编排层：所有副作用经 deps 注入，便于测试失败路径；IPC 封装在 store.ts。

import { matchBindingErrorPrefix } from '../terminal/session'
import type { BookmarkFormInput } from './ConnectionForm'
import type {
  Bookmark,
  CredentialInput,
  CredentialInputKind,
  CredentialSummary,
  CredentialUpdateInput,
} from './store'

export interface BookmarkSaveDeps {
  bookmarks: Bookmark[]
  /** 全量 summary（含 host-owned）：更新既有凭证时保留原名称。 */
  credentials: CredentialSummary[]
  addCredential: (input: CredentialInput) => Promise<string>
  updateCredential: (input: CredentialUpdateInput) => Promise<void>
  upsertBookmark: (bookmark: Bookmark) => Promise<void>
  /** SEC-1 §8.3 守卫版书签写入（需确认时升级调用）。 */
  upsertBookmarkConfirmedTarget?: (bookmark: Bookmark) => Promise<void>
  deleteCredential: (id: string) => Promise<void>
  /** 清理某主机的 host-owned 凭证（无绑定返回 false，幂等）。 */
  deleteOwnedCredentialForBookmark: (bookmarkId: string) => Promise<boolean>
  /** 回滚二次清理失败（phase=rollback）的完整说明。 */
  rollbackCleanupFailedMessage: (reason: string) => string
  /** 保存前清理本机遗留 owned 失败的完整说明（可操作、不继续保存）。 */
  orphanCleanupFailedMessage: (reason: string) => string
  /** owner 冲突在清理重试后仍失败的本地化说明（不展示后端英文）。 */
  ownerConflictMessage: () => string
  /** 书签已保存但旧 host-owned 清理失败时的可重试说明。 */
  cleanupFailedMessage: (reason: string) => string
  /** 目标已更新但凭证材料未更新时的说明（可选，保持兼容现有调用方）。 */
  targetUpdatedSecretFailedMessage?: (reason: string) => string
}

function describeError(error: unknown): string {
  return typeof error === 'string' ? error : error instanceof Error ? error.message : String(error)
}

/**
 * host-owned 保存/清理失败：按阶段区分用户可见后果。
 *
 * - `saved`：书签已保存，但旧的本机 owned 未清理（App 关闭表单，仅保留
 *   顶部可重试错误条）；
 * - `rollback`：书签保存失败，且本次新建的凭证直接删除与按 owner 清理都
 *   失败（表单保持打开，错误行提示清理重试）；
 * - `blocked`：保存前清理本机遗留孤儿 owned 失败，未创建新凭证、书签未
 *   保存（遗留 owned 仍在，App 保留可重试清理入口）；
 * - `conflict`：owner 冲突在清理重试后仍失败，书签未保存（App 保留可重试
 *   清理/复查入口）。
 */
export type OwnedCleanupPhase = 'saved' | 'rollback' | 'blocked' | 'conflict'

/** 携带 bookmarkId，供 App 在表单关闭后继续提供“重试清理”入口。 */
export class OwnedCleanupError extends Error {
  readonly bookmarkId: string
  /** 后端原始失败原因（用于本地化重试文案）。 */
  readonly reason: string
  readonly phase: OwnedCleanupPhase

  constructor(
    bookmarkId: string,
    reason: string,
    phase: OwnedCleanupPhase,
    message: string,
    cause?: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'OwnedCleanupError'
    this.bookmarkId = bookmarkId
    this.reason = reason
    this.phase = phase
  }
}

/** 后端 owner 冲突文案（`host owner is already bound...`）的本地识别。 */
function isOwnerConflict(error: unknown): boolean {
  const text = describeError(error).toLowerCase()
  return text.includes('host owner') && text.includes('already bound')
}

/**
 * 本机已被某条 host-owned 占用、但没有书签引用它的遗留凭证（崩溃/中断遗留）。
 * 仍被任何书签引用的 owned 不是孤儿：后端会安全拒绝清理，不能当作可删目标。
 */
function orphanOwnedForBookmark(
  input: BookmarkFormInput,
  deps: BookmarkSaveDeps,
): CredentialSummary | undefined {
  return deps.credentials.find(
    (credential) =>
      credential.scope === 'host' &&
      credential.owner_bookmark_id === input.id &&
      !deps.bookmarks.some((bookmark) => bookmark.credential_id === credential.id),
  )
}

/** host-owned 自动名称：主机名为空时退回地址（界面不展示、也不来自输入）。 */
function autoCredentialName(input: BookmarkFormInput): string {
  const name = input.name.trim()
  return name.length > 0 ? name : input.host.trim()
}

/** 表单材料 → 更新载荷的 kind；留空/未提供时返回 undefined（保留原秘密）。 */
function updateKind(input: BookmarkFormInput): CredentialInputKind | undefined {
  if (input.auth.type === 'password') {
    return input.auth.secret.length > 0
      ? { Password: { secret: input.auth.secret } }
      : undefined
  }
  if (input.auth.type === 'key') {
    const passphrase = input.auth.passphrase
    // 空白 PEM 与空 PEM 同义：保留原私钥（表单校验与物化判定必须同一口径）。
    if (input.auth.pem.trim().length > 0) {
      return {
        Key: {
          pem: input.auth.pem,
          ...(passphrase !== undefined && passphrase.length > 0 ? { passphrase } : {}),
        },
      }
    }
    // 空/空白 PEM = 保留原私钥；仅口令有输入时才上行（清除口令走 clearKeyPassphrase）。
    if (passphrase !== undefined && passphrase.length > 0) {
      return { Key: { pem: '', passphrase } }
    }
    return undefined
  }
  return undefined
}

/** 新建凭证的材料（表单已校验非空；此处只负责形态转换与兜底判空）。 */
function newKind(input: BookmarkFormInput): CredentialInputKind | undefined {
  if (input.auth.type === 'password') {
    return input.auth.secret.length > 0
      ? { Password: { secret: input.auth.secret } }
      : undefined
  }
  if (input.auth.type === 'key') {
    // 新建密钥凭证必须有私钥；仅口令无法构成新凭证。
    if (input.auth.pem.trim().length === 0) return undefined
    const passphrase = input.auth.passphrase
    return {
      Key: {
        pem: input.auth.pem,
        ...(passphrase !== undefined && passphrase.length > 0 ? { passphrase } : {}),
      },
    }
  }
  return undefined
}

/** 目标凭证名称：优先库中既有名称（更新不改名），缺失时用自动名兜底。 */
function targetCredentialName(input: BookmarkFormInput, deps: BookmarkSaveDeps, id: string): string {
  return deps.credentials.find((credential) => credential.id === id)?.name ?? autoCredentialName(input)
}

/**
 * 判断编辑既有 host-owned 凭证时是否必须先走原生目标确认，再更新凭证材料/名称
 * （SEC-1 W2/D5：避免取消确认或确认不可用时原目标旧秘密已被覆写）。
 */
function hostOwnedNeedsConfirmationBeforeUpdate(
  input: BookmarkFormInput,
  previous: Bookmark | undefined,
  existingCred: CredentialSummary | undefined,
): boolean {
  if (previous === undefined || existingCred === undefined) return false
  if (existingCred.scope !== 'host') return false
  if (existingCred.binding_state !== 'confirmed' || existingCred.bound_target == null) {
    return true
  }
  const { host, port, username } = existingCred.bound_target
  return host !== input.host || port !== input.port || username !== input.username
}

/**
 * 执行一次书签保存。返回时多个副作用已按“凭证先、书签后”的顺序完成；
 * 例外：编辑既有 host-owned 且改目标或处于未确认/缺失状态时，先完成原生目标
 * 确认与书签落盘，再更新凭证材料/名称（W2/D5）。任一步失败都会抛出（表单
 * 据此显示错误行并保持覆盖层打开）。
 */
export async function persistBookmark(
  input: BookmarkFormInput,
  deps: BookmarkSaveDeps,
): Promise<void> {
  // 旧绑定快照只用于保留星标/连接时间；host-owned 清理判定不依赖它。
  const previous = deps.bookmarks.find((b) => b.id === input.id)

  let credentialId: string | null = null
  let created: { id: string } | null = null
  let deferredUpdate: CredentialUpdateInput | null = null

  if (input.auth.type === 'existing') {
    credentialId = input.auth.credentialId
  } else if (input.auth.type === 'password' || input.auth.type === 'key') {
    if (input.targetCredentialId !== undefined && input.targetCredentialId !== null) {
      credentialId = input.targetCredentialId
      const existingCred = deps.credentials.find((credential) => credential.id === credentialId)
      const updatePayload: CredentialUpdateInput = {
        id: credentialId,
        name: targetCredentialName(input, deps, credentialId),
        kind: updateKind(input),
        clearKeyPassphrase: input.clearKeyPassphrase ?? false,
        ...(input.totp !== undefined && input.totp.mode !== 'keep' ? { totp: input.totp } : {}),
      }
      if (hostOwnedNeedsConfirmationBeforeUpdate(input, previous, existingCred)) {
        deferredUpdate = updatePayload
      } else {
        await deps.updateCredential(updatePayload)
      }
    } else {
      const kind = newKind(input)
      if (kind === undefined) {
        throw new Error('credential material is required')
      }
      const name = autoCredentialName(input)
      // I2：owner 唯一性——本机残留的孤儿 owned 先清理（仅当无任何书签引用）。
      const orphan = orphanOwnedForBookmark(input, deps)
      if (orphan !== undefined) {
        try {
          await deps.deleteOwnedCredentialForBookmark(input.id)
        } catch (error) {
          // 书签未保存、本机遗留 owned 仍在：携带 bookmarkId 上抛，App 在
          // 表单关闭后仍保留“重试清理”入口（文案统一为“未保存”语义）。
          const reason = describeError(error)
          throw new OwnedCleanupError(
            input.id,
            reason,
            'blocked',
            deps.orphanCleanupFailedMessage(reason),
            error,
          )
        }
      }
      const create = (): Promise<string> =>
        deps.addCredential({
          name,
          kind,
          owner_bookmark_id: input.id,
          target: {
            host: input.host,
            port: input.port,
            username: input.username,
          },
          ...(input.totp !== undefined && input.totp.mode !== 'keep' && input.totp.mode !== 'clear'
            ? { totp: input.totp }
            : {}),
        })
      let id: string
      try {
        id = await create()
      } catch (error) {
        if (!isOwnerConflict(error)) throw error
        // owner 仍被占用（summary 未反映的崩溃遗留/并发写入）：安全清理一次
        // 后重试一次；清理因仍有引用被拒时保持现状，只给本地化可操作说明。
        try {
          await deps.deleteOwnedCredentialForBookmark(input.id)
        } catch (cleanupError) {
          throw new Error(deps.orphanCleanupFailedMessage(describeError(cleanupError)), {
            cause: error,
          })
        }
        try {
          id = await create()
        } catch (retryError) {
          // 书签未保存、绑定仍未释放：同样上抛可重试清理错误，App 顶部
          // 错误条不得写成“主机已保存”。
          throw new OwnedCleanupError(
            input.id,
            describeError(retryError),
            'conflict',
            deps.ownerConflictMessage(),
            retryError,
          )
        }
      }
      credentialId = id
      created = { id }
    }
  }

  // 收藏星标、上次连接时间与端口转发规则随既有书签保留（SEC-1 §8.7 修复 tunnels 丢失）。
  const nextBookmark: Bookmark = {
    id: input.id,
    name: input.name,
    group_id: input.groupId,
    host: input.host,
    port: input.port,
    username: input.username,
    credential_id: credentialId,
    color: null,
    favorite: previous?.favorite ?? false,
    last_connected_at: previous?.last_connected_at ?? null,
    tunnels: input.tunnels ?? previous?.tunnels ?? [],
  }
  try {
    if (deferredUpdate !== null) {
      if (deps.upsertBookmarkConfirmedTarget === undefined) {
        throw new Error('target_change_requires_confirmation: confirmation handler unavailable')
      }
      await deps.upsertBookmarkConfirmedTarget(nextBookmark)
    } else {
      try {
        await deps.upsertBookmark(nextBookmark)
      } catch (upsertError) {
        const prefix = matchBindingErrorPrefix(upsertError)
        const needsConfirmedUpsert =
          prefix === 'target_change_requires_confirmation:' ||
          prefix === 'credential_binding_unconfirmed:'
        if (needsConfirmedUpsert && deps.upsertBookmarkConfirmedTarget !== undefined) {
          await deps.upsertBookmarkConfirmedTarget(nextBookmark)
        } else {
          throw upsertError
        }
      }
    }
  } catch (error) {
    if (created !== null) {
      try {
        await deps.deleteCredential(created.id)
      } catch (rollbackError) {
        // I1：直接删除失败不放弃——再按 owner 幂等清理一次（书签未引用新
        // 凭证，后端可安全删除；仍被引用时也会安全拒绝）。
        try {
          await deps.deleteOwnedCredentialForBookmark(input.id)
        } catch (cleanupError) {
          const reason = `${describeError(rollbackError)}；${describeError(cleanupError)}`
          throw new OwnedCleanupError(
            input.id,
            reason,
            'rollback',
            deps.rollbackCleanupFailedMessage(reason),
            error,
          )
        }
        // 二次清理成功（或确认无本机 owned）：回到原始保存失败，不留孤儿。
      }
    }
    throw error
  }

  // 原生目标确认并落盘成功后，再更新既有 host-owned 凭证材料/名称；
  // 失败时明确报告“目标已更新、凭证材料未更新”，不误报“未保存”。
  if (deferredUpdate !== null) {
    try {
      await deps.updateCredential(deferredUpdate)
    } catch (error) {
      const reason = describeError(error)
      throw new Error(
        deps.targetUpdatedSecretFailedMessage
          ? deps.targetUpdatedSecretFailedMessage(reason)
          : `target updated, credential material update failed: ${reason}`,
        { cause: error },
      )
    }
  }

  // 最终绑定是本主机的 host-owned（新建 owned / 更新本机 owned）时不清理；
  // 否则只要 summary 仍存在 owner=本机的 host-owned（含首次清理失败后书签
  // 已指向共享/未配置的场景），就再次尝试幂等清理。共享/悬空且无本机 owned
  // 条目时不调用，避免误删共享凭证。
  const finalIsHostOwned =
    created !== null ||
    (credentialId !== null &&
      deps.credentials.some(
        (credential) => credential.id === credentialId && credential.scope === 'host',
      ))
  const hasOwnedForBookmark = deps.credentials.some(
    (credential) => credential.scope === 'host' && credential.owner_bookmark_id === input.id,
  )
  if (!finalIsHostOwned && hasOwnedForBookmark) {
    try {
      await deps.deleteOwnedCredentialForBookmark(input.id)
    } catch (error) {
      // 书签已保存、旧秘密仍在：携带 bookmarkId 上抛，表单与 App 均可重试。
      const reason = describeError(error)
      throw new OwnedCleanupError(
        input.id,
        reason,
        'saved',
        deps.cleanupFailedMessage(reason),
        error,
      )
    }
  }
}