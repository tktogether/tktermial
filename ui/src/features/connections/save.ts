//! 书签保存编排（S1/H2）：加密凭证库为长期秘密唯一真相，书签只存 credential_id。
//!
//! - `auth=password/key` 且 `targetCredentialId` 为空：为当前主机创建 host-owned
//!   凭证（owner_bookmark_id = 书签 id，名称自动取主机名，界面不要求输入），
//!   成功后 upsert 书签；upsert 失败删除刚建凭证回滚（回滚失败保留并标注
//!   “未使用”，不得静默）。
//! - `auth=password/key` 且带目标 id：走 `credentials_update`（留空秘密由表单
//!   表达为空串/缺省，`kind` 缺省即保留原秘密）；不新增凭证。目标既可以是
//!   本主机的 host-owned 凭证，也可以是用户显式确认后的共享凭证。
//! - `auth=existing` 只更新书签绑定（仅共享凭证）；`auth=none` 解绑。
//! - upsert 成功后若新绑定不再是 host-owned（none / existing），调用
//!   `deleteOwnedCredentialForBookmark` 清理本机旧 secret；清理失败上抛
//!   可重试错误，不静默留下无引用的 host-owned 秘密。
//! - 书签错误语义依赖 core `BookmarkStore::upsert` 的写盘失败内存回滚：
//!   `upsertBookmark` 抛错即“书签未被应用”，因此无需再补偿/回写旧快照。
//!
//! 纯编排层：所有副作用经 deps 注入，便于测试失败路径；IPC 封装在 store.ts。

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
  deleteCredential: (id: string) => Promise<void>
  /** 清理某主机的 host-owned 凭证（无绑定返回 false，幂等）。 */
  deleteOwnedCredentialForBookmark: (bookmarkId: string) => Promise<boolean>
  /** 回滚删除失败时的用户可见说明（保留凭证为未使用）。 */
  rollbackKeptMessage: (credentialName: string) => string
  /** 书签已保存但旧 host-owned 清理失败时的可重试说明。 */
  cleanupFailedMessage: (reason: string) => string
}

function describeError(error: unknown): string {
  return typeof error === 'string' ? error : error instanceof Error ? error.message : String(error)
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
 * 执行一次书签保存。返回时多个副作用已按“凭证先、书签后”的顺序完成；
 * 任一步失败都会抛出（表单据此显示错误行并保持覆盖层打开）。
 */
export async function persistBookmark(
  input: BookmarkFormInput,
  deps: BookmarkSaveDeps,
): Promise<void> {
  // 旧绑定快照决定保存成功后是否需要清理本机 secret。
  const previous = deps.bookmarks.find((b) => b.id === input.id)
  const previousCredentialId = previous?.credential_id ?? null
  const previousWasHostOwned =
    previousCredentialId !== null &&
    deps.credentials.some(
      (credential) => credential.id === previousCredentialId && credential.scope === 'host',
    )

  let credentialId: string | null = null
  let created: { id: string; name: string } | null = null

  if (input.auth.type === 'existing') {
    credentialId = input.auth.credentialId
  } else if (input.auth.type === 'password' || input.auth.type === 'key') {
    if (input.targetCredentialId !== undefined && input.targetCredentialId !== null) {
      credentialId = input.targetCredentialId
      await deps.updateCredential({
        id: credentialId,
        name: targetCredentialName(input, deps, credentialId),
        kind: updateKind(input),
        clearKeyPassphrase: input.clearKeyPassphrase ?? false,
      })
    } else {
      const kind = newKind(input)
      if (kind === undefined) {
        throw new Error('credential material is required')
      }
      const name = autoCredentialName(input)
      // H2：新口令/密钥随主机保存——owner 即当前书签，秘密仍在加密凭证库。
      const id = await deps.addCredential({ name, kind, owner_bookmark_id: input.id })
      credentialId = id
      created = { id, name }
    }
  }

  // 收藏星标随既有书签保留（表单不管理 favorite；星标 toggle 走独立 upsert）。
  try {
    await deps.upsertBookmark({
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
    })
  } catch (error) {
    if (created !== null) {
      try {
        await deps.deleteCredential(created.id)
      } catch (rollbackError) {
        // 回滚失败：凭证保留在库中（引用为 0 = 未使用），必须向用户说明。
        throw new Error(
          `${deps.rollbackKeptMessage(created.name)}（书签保存失败：${describeError(error)}；` +
            `回滚失败：${describeError(rollbackError)}）`,
          { cause: error },
        )
      }
    }
    throw error
  }

  // 旧绑定是 host-owned 且新绑定已换走（暂不配置 / 共享凭证）：清理本机旧
  // secret。共享/悬空/未知旧绑定不清理；后端对无绑定幂等返回 false。
  if (previousWasHostOwned && credentialId !== previousCredentialId) {
    try {
      await deps.deleteOwnedCredentialForBookmark(input.id)
    } catch (error) {
      // 书签已保存、旧秘密仍在：明确可重试，不静默。
      throw new Error(deps.cleanupFailedMessage(describeError(error)), { cause: error })
    }
  }
}