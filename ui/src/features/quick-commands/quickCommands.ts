//! 快捷命令管理 UI 的数据/校验/错误映射层（M2c Task 2）。
//!
//! 边界：
//! - IPC 薄封装：`quick_commands_list/status/upsert/delete/reorder` 直通
//!   core（`src-tauri/src/store_commands.rs`），本层不新增业务语义；
//! - 前端预校验镜像 core 的规则（Unicode 字符计数、trim 后非空、重名拒绝），
//!   只用于就地提示与字段定位；最终裁决仍在 core，错误按结构化 code 映射
//!   i18n，**不渲染后端 `detail`/英文原文/路径**；
//! - 命令文本末尾 CR/LF 在提交前归一（core 落盘时同样归一）；命令中间的
//!   换行保留，发送层另行追加 `\r`（Task 3）；
//! - 未来版本/隔离失败为只读：本层透传 `readOnly` 与损坏通知（备份文件名/
//!   路径分开返回，界面只显示文件名）。

import { invoke } from '@tauri-apps/api/core'

/** 与 core `MAX_QUICK_COMMANDS` 一致。 */
export const MAX_QUICK_COMMANDS = 200
/** 与 core `MAX_QUICK_COMMAND_NAME_CHARS` 一致（Unicode chars）。 */
export const MAX_QUICK_COMMAND_NAME_CHARS = 100
/** 与 core `MAX_QUICK_COMMAND_CHARS` 一致（Unicode chars）。 */
export const MAX_QUICK_COMMAND_CHARS = 8000
/** 与 core `MAX_QUICK_COMMAND_DESCRIPTION_CHARS` 一致（Unicode chars）。 */
export const MAX_QUICK_COMMAND_DESCRIPTION_CHARS = 500

/** 快捷命令行（与 core 模型同形：`sort_order` 为 snake_case 线名）。 */
export interface QuickCommand {
  id: string
  name: string
  command: string
  description?: string | null
  sort_order: number
}

/** 损坏隔离通知：`backupFile` 可显示，`backupPath` 只用于“显示”调用。 */
export interface QuickCommandsCorruptionNotice {
  backupFile?: string | null
  backupPath?: string | null
  quarantineFailed: boolean
}

/** 存储状态快照（`quick_commands_status`）。 */
export interface QuickCommandsStatus {
  schemaVersion: number
  readOnly: boolean
  corruptionNotice?: QuickCommandsCorruptionNotice | null
}

/** 命令层结构化错误码（与 `QuickCommandErrorCode` 线名一致）。 */
export type QuickCommandErrorCode =
  | 'empty_name'
  | 'empty_command'
  | 'name_too_long'
  | 'command_too_long'
  | 'description_too_long'
  | 'too_many'
  | 'duplicate_id'
  | 'duplicate_name'
  | 'reorder_mismatch'
  | 'read_only'
  | 'io'
  | 'corrupt'
  | 'invalid_schema'

/** 前端未知错误的兜底码（不进入后端枚举）。 */
export type QuickCommandFailureCode = QuickCommandErrorCode | 'unknown'

/** 可定位的表单字段；`id`/`ids` 等集合错误不落字段。 */
export type QuickCommandField = 'name' | 'command' | 'description'

/** 解析后的错误：只保留白名单内的 code/field，`detail` 一律丢弃。 */
export interface ParsedQuickCommandError {
  code: QuickCommandFailureCode
  field: QuickCommandField | null
}

const ERROR_CODES: readonly QuickCommandErrorCode[] = [
  'empty_name',
  'empty_command',
  'name_too_long',
  'command_too_long',
  'description_too_long',
  'too_many',
  'duplicate_id',
  'duplicate_name',
  'reorder_mismatch',
  'read_only',
  'io',
  'corrupt',
  'invalid_schema',
]

/** 全部错误码 → i18n key（按键映射，测试会遍历断言 key 存在）。 */
const ERROR_KEY_BY_CODE: Record<QuickCommandFailureCode, string> = {
  empty_name: 'quickCommands.errorEmptyName',
  empty_command: 'quickCommands.errorEmptyCommand',
  name_too_long: 'quickCommands.errorNameTooLong',
  command_too_long: 'quickCommands.errorCommandTooLong',
  description_too_long: 'quickCommands.errorDescriptionTooLong',
  too_many: 'quickCommands.errorTooMany',
  duplicate_id: 'quickCommands.errorDuplicateId',
  duplicate_name: 'quickCommands.errorDuplicateName',
  reorder_mismatch: 'quickCommands.errorReorderMismatch',
  read_only: 'quickCommands.errorReadOnly',
  io: 'quickCommands.errorIo',
  corrupt: 'quickCommands.errorCorrupt',
  invalid_schema: 'quickCommands.errorInvalidSchema',
  unknown: 'quickCommands.errorUnknown',
}

/** 错误码 → i18n key；未知码按通用失败文案。 */
export function quickCommandErrorKey(code: QuickCommandFailureCode): string {
  return ERROR_KEY_BY_CODE[code]
}

/** 结构化错误 → 文案 key 与字段定位（缺失/未知字段返回 null）。 */
export function parseQuickCommandError(raw: unknown): ParsedQuickCommandError {
  if (typeof raw === 'object' && raw !== null) {
    const record = raw as Record<string, unknown>
    const code = record.code
    if (typeof code === 'string' && isQuickCommandErrorCode(code)) {
      return { code, field: parseField(record.field) }
    }
  }
  return { code: 'unknown', field: null }
}

function isQuickCommandErrorCode(value: string): value is QuickCommandErrorCode {
  return (ERROR_CODES as readonly string[]).includes(value)
}

function parseField(raw: unknown): QuickCommandField | null {
  return raw === 'name' || raw === 'command' || raw === 'description' ? raw : null
}

/** 名称/命令的 Unicode 字符数（与 core 的 chars().count() 一致）。 */
export function charCount(value: string): number {
  return Array.from(value).length
}

/** 去除命令末尾所有 CR/LF（保留内部换行）。 */
export function stripTrailingNewlines(value: string): string {
  return value.replace(/[\r\n]+$/, '')
}

/** 列表中的单行命令摘要：首个非空行、trim；空命令返回空串。 */
export function commandSummary(command: string): string {
  const line = command.split(/\r\n|\r|\n/).find((item) => item.trim() !== '')
  return line === undefined ? '' : line.trim()
}

/** 前端校验结果：code 用于文案，field 用于聚焦。 */
export interface QuickCommandDraftIssue {
  code: QuickCommandErrorCode
  field: QuickCommandField | null
}

/** 归一化草稿（提交前）：名称/描述 trim，命令去末尾 CR/LF。 */
export interface QuickCommandDraft {
  name: string
  command: string
  description: string
}

/**
 * 镜像 core 的逐条校验：名称/命令 trim 后非空、长度上限（Unicode chars）、
 * 名称在同一列表中唯一（排除正在编辑的 id）。返回首个问题或 null。
 */
export function validateQuickCommandDraft(
  draft: QuickCommandDraft,
  existing: readonly QuickCommand[],
  editingId: string | null,
): QuickCommandDraftIssue | null {
  const name = draft.name.trim()
  if (name === '') return { code: 'empty_name', field: 'name' }
  if (charCount(name) > MAX_QUICK_COMMAND_NAME_CHARS) {
    return { code: 'name_too_long', field: 'name' }
  }
  const command = stripTrailingNewlines(draft.command)
  if (command.trim() === '') return { code: 'empty_command', field: 'command' }
  if (charCount(command) > MAX_QUICK_COMMAND_CHARS) {
    return { code: 'command_too_long', field: 'command' }
  }
  const description = draft.description.trim()
  if (charCount(description) > MAX_QUICK_COMMAND_DESCRIPTION_CHARS) {
    return { code: 'description_too_long', field: 'description' }
  }
  const duplicate = existing.some(
    (item) => item.id !== editingId && item.name.trim() === name,
  )
  if (duplicate) return { code: 'duplicate_name', field: 'name' }
  return null
}

/** 生成新条目 id（UUID v4）；测试环境无 randomUUID 时回退 getRandomValues。 */
export function newQuickCommandId(): string {
  const cryptoObject = globalThis.crypto
  if (typeof cryptoObject?.randomUUID === 'function') {
    return cryptoObject.randomUUID()
  }
  const bytes = new Uint8Array(16)
  if (typeof cryptoObject?.getRandomValues === 'function') {
    cryptoObject.getRandomValues(bytes)
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256)
    }
  }
  // RFC 4122 v4：版本位 0100、变体位 10xx。
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, '0'))
  return [
    hex.slice(0, 4).join(''),
    hex.slice(4, 6).join(''),
    hex.slice(6, 8).join(''),
    hex.slice(8, 10).join(''),
    hex.slice(10, 16).join(''),
  ].join('-')
}

// —— IPC 薄封装 ——

/** 快捷命令列表（按 `sort_order` 升序；只读时后端返回空列表）。 */
export async function listQuickCommands(): Promise<QuickCommand[]> {
  const rows = await invoke<QuickCommand[]>('quick_commands_list')
  return Array.isArray(rows) ? rows : []
}

/** 存储状态：版本、只读标记与损坏隔离通知。 */
export async function fetchQuickCommandsStatus(): Promise<QuickCommandsStatus> {
  const raw = await invoke<unknown>('quick_commands_status')
  return normalizeStatus(raw)
}

/** 新增或按 id 覆盖，并立即原子落盘；失败返回结构化错误（由调用方解析）。 */
export async function upsertQuickCommand(command: QuickCommand): Promise<void> {
  await invoke('quick_commands_upsert', { command })
}

/** 按 id 删除（幂等）。 */
export async function deleteQuickCommand(id: string): Promise<void> {
  await invoke('quick_commands_delete', { id })
}

/** 按 id 顺序重排；`ids` 必须与当前集合完全一致（后端校验并拒绝不符）。 */
export async function reorderQuickCommands(ids: string[]): Promise<void> {
  await invoke('quick_commands_reorder', { ids })
}

/** 在资源管理器中显示备份文件（复用既有 reveal 命令；路径来自状态快照）。 */
export async function revealQuickCommandsBackup(path: string): Promise<void> {
  await invoke('local_reveal_path', { path })
}

/** 状态快照防御性归一：缺字段按可写/版本 1；异常结构不视为损坏通知。 */
function normalizeStatus(raw: unknown): QuickCommandsStatus {
  if (typeof raw !== 'object' || raw === null) {
    return { schemaVersion: 1, readOnly: false }
  }
  const record = raw as Record<string, unknown>
  const schemaVersion =
    typeof record.schemaVersion === 'number' && Number.isFinite(record.schemaVersion)
      ? record.schemaVersion
      : 1
  const readOnly = record.readOnly === true
  const noticeRaw = record.corruptionNotice
  let corruptionNotice: QuickCommandsCorruptionNotice | null = null
  if (typeof noticeRaw === 'object' && noticeRaw !== null) {
    const notice = noticeRaw as Record<string, unknown>
    corruptionNotice = {
      backupFile: typeof notice.backupFile === 'string' ? notice.backupFile : null,
      backupPath: typeof notice.backupPath === 'string' ? notice.backupPath : null,
      quarantineFailed: notice.quarantineFailed === true,
    }
  }
  return { schemaVersion, readOnly, corruptionNotice }
}
