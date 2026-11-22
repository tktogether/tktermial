//! 书签保存编排（S1）：凭证库为长期秘密唯一真相，书签只存 credential_id。
//!
//! - `auth=password/key` 且 `targetCredentialId` 为空：显式新建一条具名凭证，
//!   成功后 upsert 书签；upsert 失败删除刚建凭证回滚（回滚失败保留并标注
//!   “未使用”，不得静默）。
//! - 书签错误语义依赖 core `BookmarkStore::upsert` 的写盘失败内存回滚：
//!   `upsertBookmark` 抛错即“书签未被应用”，因此无需再补偿/回写旧快照。
//! - `auth=password/key` 且带目标 id：走 `credentials_update`（留空秘密由
//!   表单表达为空串/缺省，`kind` 缺省即保留原秘密）；不新增凭证。
//! - `auth=existing` 只更新书签绑定；`auth=none` 解绑（不删除旧凭证）。
//!
//! 纯编排层：所有副作用经 deps 注入，便于测试失败路径；IPC 封装在 store.ts。

import type { BookmarkFormInput } from './ConnectionForm'
import type {
  Bookmark,
  CredentialInput,
  CredentialInputKind,
  CredentialUpdateInput,
} from './store'

export interface BookmarkSaveDeps {
  bookmarks: Bookmark[]
  addCredential: (input: CredentialInput) => Promise<string>
  updateCredential: (input: CredentialUpdateInput) => Promise<void>
  upsertBookmark: (bookmark: Bookmark) => Promise<void>
  deleteCredential: (id: string) => Promise<void>
  /** 回滚删除失败时的用户可见说明（保留凭证为未使用）。 */
  rollbackKeptMessage: (credentialName: string) => string
}

function describeError(error: unknown): string {
  return typeof error === 'string' ? error : error instanceof Error ? error.message : String(error)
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

/** 新建凭证的材料（表单已校验非空；此处只负责形态转换）。 */
function newKind(input: BookmarkFormInput): CredentialInputKind | undefined {
  if (input.auth.type === 'password') {
    return { Password: { secret: input.auth.secret } }
  }
  if (input.auth.type === 'key') {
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

/**
 * 执行一次书签保存。返回时多个副作用已按“凭证先、书签后”的顺序完成；
 * 任一步失败都会抛出（表单据此显示错误行并保持覆盖层打开）。
 */
export async function persistBookmark(
  input: BookmarkFormInput,
  deps: BookmarkSaveDeps,
): Promise<void> {
  let credentialId: string | null = null
  let created: { id: string; name: string } | null = null

  if (input.auth.type === 'existing') {
    credentialId = input.auth.credentialId
  } else if (input.auth.type === 'password' || input.auth.type === 'key') {
    const credentialName = (input.credentialName ?? '').trim()
    if (credentialName.length === 0) {
      throw new Error('credential name is required')
    }
    if (input.targetCredentialId !== undefined && input.targetCredentialId !== null) {
      credentialId = input.targetCredentialId
      await deps.updateCredential({
        id: credentialId,
        name: credentialName,
        kind: updateKind(input),
        clearKeyPassphrase: input.clearKeyPassphrase ?? false,
      })
    } else {
      const kind = newKind(input)
      if (kind === undefined) {
        throw new Error('credential material is required')
      }
      const id = await deps.addCredential({ name: credentialName, kind })
      credentialId = id
      created = { id, name: credentialName }
    }
  }

  // 收藏星标随既有书签保留（表单不管理 favorite；星标 toggle 走独立 upsert）。
  const existing = deps.bookmarks.find((b) => b.id === input.id)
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
      favorite: existing?.favorite ?? false,
      last_connected_at: existing?.last_connected_at ?? null,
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
}
