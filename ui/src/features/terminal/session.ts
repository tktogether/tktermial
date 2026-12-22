//! 会话 IPC 绑定层：Task 8 命令与事件的前端唯一封装。
//!
//! - 命令：`session_open` / `session_attach` / `session_write` /
//!   `session_resize` / `session_close`；
//! - 事件：`session://output/{id}`（后端 `Vec<u8>` 经 JSON 送达为数字数组）、
//!   `session://closed/{id}`（结构化 `{code,summary,detail}`）。
//!
//! 字节纪律（计划固定）：JS 层不做跨块重组/缓冲——输出事件到一次交付一次，
//! UTF-8 截断由 xterm.js 统一解码；输入侧把 xterm `onData`（含 ConPTY DSR
//! `\x1b[6n` 的自动应答）原样经 `session_write` 回传（TS 字符串经
//! TextEncoder 编码为 UTF-8 字节）。
//!
//! 序列化说明：Tauri invoke 的对象参数走 JSON 序列化，嵌套 TypedArray 不会
//! 被序列化为字节数组，故 `session_write` 的 data 以普通数字数组承载——键击级
//! 负载体量下开销可忽略。

import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { respondTwoFactor } from '../totp/api'
import type { TwoFactorPromptPayload, TwoFactorResponder } from '../totp/types'

/** 会话来源，与 src-tauri `SessionKind` 的 serde 外部标签序列化一一对应。 */
export type SessionKind =
  | { Local: { shell: string | null } }
  | { Ssh: { bookmark_id: string } }

/** 会话事件处理器。 */
export interface SessionEventHandlers {
  /** 输出分块：payload 原样转 Uint8Array 上抛（不做跨块重组）。 */
  onOutput: (data: Uint8Array) => void
  /** 会话退出（`session://closed` 结构化载荷）。 */
  onClosed: (failure: SessionFailure) => void
}

/** 输入源的最小结构类型（xterm `term.onData` 为可调用 IEvent，测试桩亦可）。 */
export interface TerminalInputSource {
  onData(listener: (data: string) => void): { dispose(): void }
}

/** 已绑定的会话通路：输出/关闭监听 + 输入/尺寸/关闭命令。 */
export interface TerminalSessionBinding {
  /** 绑定的会话 id（十进制字符串）。 */
  readonly sessionId: string
  /** 放行输出闸门（session_attach）：注册完监听并确认本绑定将被使用后调用；
   * 此前缓冲的输出（ConPTY 启动 DSR 探测等）按序冲刷给本绑定。 */
  attach(): Promise<void>
  /** 输入回传（session_write）。 */
  write(data: string | Uint8Array): void
  /** 尺寸同步（session_resize）。 */
  resize(cols: number, rows: number): void
  /** 绑定输入源（xterm onData；重复绑定先解除旧的）。 */
  attachInput(source: TerminalInputSource): void
  /** 解除事件监听与输入绑定（不影响会话本身，会话生命周期归上层所有）。 */
  dispose(): void
  /** 关闭会话（session_close，后端幂等）。 */
  close(): Promise<void>
}

const TEXT_ENCODER = new TextEncoder()

/** 稳定失败码（S6，spec §2.9；与后端 `FailureCode` 的 serde snake_case 一一对齐）。 */
export type FailureCode =
  | 'hostkey_first_rejected'
  | 'hostkey_changed_rejected'
  | 'hostkey_prompt_timeout'
  | 'hostkey_write_failed'
  | 'hostkey_record_conflict'
  | 'known_hosts_corrupt'
  | 'credential_missing'
  | 'credential_deleted'
  | 'credential_invalid'
  | 'connect_failed'
  | 'auth_failed'
  | 'timeout'
  | 'unreachable'
  | 'refused'
  | 'process_exited'
  | 'remote_channel_closed'
  | 'credential_decrypt'
  | 'credential_binding_unconfirmed'
  | 'credential_target_mismatch'
  | 'credential_not_referenced'
  | 'credential_binding_missing'
  | 'two_factor_required'
  | 'two_factor_cancelled'
  | 'two_factor_timeout'
  | 'generic'

/** SEC-1 §9.4 全部 15 个稳定错误前缀（与后端 `CredentialUseDenial::prefix` 1-to-1 对齐）。 */
export const BINDING_ERROR_PREFIXES = [
  'credential_owner_mismatch:',
  'credential_binding_missing:',
  'credential_binding_unconfirmed:',
  'credential_target_mismatch:',
  'credential_not_referenced:',
  'target_change_requires_confirmation:',
  'target_confirmation_cancelled:',
  'target_confirmation_in_progress:',
  'target_confirmation_unavailable:',
  'target_confirmation_requires_foreground:',
  'target_confirmation_stale:',
  'target_confirmation_target_not_displayable:',
  'target_binding_save_failed:',
  'target_binding_not_applied:',
  'target_binding_recovery_incomplete:',
] as const

export type BindingErrorPrefix = (typeof BINDING_ERROR_PREFIXES)[number]

/** 前缀 → i18n key（bindingError.*）。 */
const BINDING_ERROR_I18N_KEYS: Record<BindingErrorPrefix, string> = {
  'credential_owner_mismatch:': 'bindingError.ownerMismatch',
  'credential_binding_missing:': 'bindingError.bindingMissing',
  'credential_binding_unconfirmed:': 'bindingError.bindingUnconfirmed',
  'credential_target_mismatch:': 'bindingError.targetMismatch',
  'credential_not_referenced:': 'bindingError.notReferenced',
  'target_change_requires_confirmation:': 'bindingError.changeRequiresConfirmation',
  'target_confirmation_cancelled:': 'bindingError.confirmationCancelled',
  'target_confirmation_in_progress:': 'bindingError.confirmationInProgress',
  'target_confirmation_unavailable:': 'bindingError.confirmationUnavailable',
  'target_confirmation_requires_foreground:': 'bindingError.confirmationRequiresForeground',
  'target_confirmation_stale:': 'bindingError.confirmationStale',
  'target_confirmation_target_not_displayable:': 'bindingError.targetNotDisplayable',
  'target_binding_save_failed:': 'bindingError.bindingSaveFailed',
  'target_binding_not_applied:': 'bindingError.bindingNotApplied',
  'target_binding_recovery_incomplete:': 'bindingError.bindingRecoveryIncomplete',
}

/** 识别错误文本是否以 SEC-1 §9.4 的 15 个稳定前缀之一开头。 */
export function matchBindingErrorPrefix(error: unknown): BindingErrorPrefix | null {
  const text = commandErrorText(error).trimStart()
  for (const prefix of BINDING_ERROR_PREFIXES) {
    if (text.startsWith(prefix)) return prefix
  }
  return null
}

/** 绑定/确认前缀 → 本地化 i18n key（不匹配返回 null）。 */
export function bindingErrorI18nKey(error: unknown): string | null {
  const prefix = matchBindingErrorPrefix(error)
  return prefix === null ? null : BINDING_ERROR_I18N_KEYS[prefix]
}

/** 结构化失败信息（`session://closed/{id}` 载荷；pre-session 失败在 UI 边界同构）。 */
export interface SessionFailure {
  code: FailureCode
  /** 英文兜底摘要；zh-CN 界面按 code 取 i18n 文案。 */
  summary: string
  /** 原始错误文本（title 展示与日志排查）。 */
  detail: string
}

/** 失败恢复动作位：重试 / 编辑主机 / 打开主机指纹入口（S6 裁定）。 */
export type FailureAction = 'retry' | 'editHost' | 'openKnownHosts'

/** 英文兜底摘要（与后端 `FailureCode::summary` 对齐）。 */
const FAILURE_FALLBACK_SUMMARY: Record<FailureCode, string> = {
  hostkey_first_rejected: 'host key confirmation cancelled',
  hostkey_changed_rejected: 'host key changed; record was not updated',
  hostkey_prompt_timeout: 'host key confirmation timed out',
  hostkey_write_failed: 'failed to write host key record',
  hostkey_record_conflict: 'host key record was updated by another connection',
  known_hosts_corrupt: 'known hosts file is corrupt',
  credential_missing: 'no authentication credential configured',
  credential_deleted: 'referenced credential was deleted',
  credential_invalid: 'authentication credential is invalid',
  connect_failed: 'connection failed',
  auth_failed: 'authentication failed',
  timeout: 'connection timed out',
  unreachable: 'network unreachable',
  refused: 'connection refused',
  process_exited: 'process exited',
  remote_channel_closed: 'remote channel closed',
  credential_decrypt: 'credential decryption failed',
  credential_binding_unconfirmed: 'credential target binding is unconfirmed',
  credential_target_mismatch: 'credential target does not match binding',
  credential_not_referenced: 'credential is not referenced by its owning host',
  credential_binding_missing: 'credential target binding is missing',
  two_factor_required: 'two-factor authentication required',
  two_factor_cancelled: 'two-factor authentication cancelled',
  two_factor_timeout: 'two-factor authentication timed out',
  generic: 'session failed',
}

/** 按 code 构造失败信息（summary 取英文兜底；detail 为原始文本）。 */
export function failureForCode(code: FailureCode, detail = ''): SessionFailure {
  return { code, summary: FAILURE_FALLBACK_SUMMARY[code], detail }
}

/** code → 恢复动作位（信任/传输类=重试；凭证类=编辑主机；记录损坏=主机指纹）。 */
export function failureAction(code: FailureCode): FailureAction {
  switch (code) {
    case 'credential_missing':
    case 'credential_deleted':
    case 'credential_binding_unconfirmed':
    case 'credential_target_mismatch':
    case 'credential_not_referenced':
    case 'credential_binding_missing':
      return 'editHost'
    case 'known_hosts_corrupt':
      return 'openKnownHosts'
    default:
      return 'retry'
  }
}

/** 完整失败信息 → 恢复动作位：先检查 §9.4 需编辑主机处置的详情前缀，再退回 code 映射。 */
export function failureActionFor(failure: SessionFailure): FailureAction {
  if (failure.detail.length > 0) {
    const prefix = matchBindingErrorPrefix(failure.detail)
    if (
      prefix === 'target_confirmation_target_not_displayable:' ||
      prefix === 'credential_owner_mismatch:'
    ) {
      return 'editHost'
    }
  }
  return failureAction(failure.code)
}

/** 本地化摘要：zh-CN 以 i18n key `failure.<code>` 为准，缺 key 时退回后端 summary。
 * SEC-1：若 `detail` 携 `credential_owner_mismatch:`，或 `code === 'generic'` 且携
 * §9.4 绑定/确认前缀，优先返回对应 `bindingError.*` 摘要（避免 owner_mismatch 误报为绑定缺失）。 */
export function failureSummary(
  t: (key: string) => string,
  failure: SessionFailure,
): string {
  if (failure.detail.length > 0) {
    const prefix = matchBindingErrorPrefix(failure.detail)
    if (
      prefix === 'credential_owner_mismatch:' ||
      (failure.code === 'generic' && prefix !== null)
    ) {
      const bindingKey = bindingErrorI18nKey(failure.detail)
      if (bindingKey !== null) {
        const bindingText = t(bindingKey)
        if (bindingText !== bindingKey) return bindingText
      }
    }
  }
  const key = `failure.${failure.code}`
  const translated = t(key)
  return translated === key ? failure.summary : translated
}

/** 统一错误文本（Tauri 命令错误为 AppError 序列化字符串）。 */
function commandErrorText(error: unknown): string {
  if (typeof error === 'string') return error
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * pre-session 失败（session_open 拒绝）在 UI 边界转换为结构化失败。
 * 后端命令错误仍按 AppError Display 字符串透出（契约为兼容既有调用方）；
 * 本函数是该边界唯一的字符串→code 映射，closed 事件不再经过字符串分类。
 */
export function failureFromCommandError(error: unknown): SessionFailure {
  const detail = commandErrorText(error)
  // SEC-1 §9.4：优先匹配全部 15 个稳定前缀（先于 `credential not found` 等通用分支）。
  const bindingPrefix = matchBindingErrorPrefix(detail)
  if (bindingPrefix !== null) {
    switch (bindingPrefix) {
      case 'credential_binding_unconfirmed:':
        return failureForCode('credential_binding_unconfirmed', detail)
      case 'credential_target_mismatch:':
        return failureForCode('credential_target_mismatch', detail)
      case 'credential_not_referenced:':
        return failureForCode('credential_not_referenced', detail)
      case 'credential_binding_missing:':
        return failureForCode('credential_binding_missing', detail)
      case 'credential_owner_mismatch:':
        return {
          code: 'credential_binding_missing',
          summary: 'credential belongs to another host',
          detail,
        }
      default:
        return failureForCode('generic', detail)
    }
  }
  const lower = detail.toLowerCase()
  let code: FailureCode = 'generic'
  if (lower.includes('host key write failed')) {
    code = 'hostkey_write_failed'
  } else if (lower.includes('host key record conflict')) {
    code = 'hostkey_record_conflict'
  } else if (lower.includes('host key prompt timed out')) {
    code = 'hostkey_prompt_timeout'
  } else if (
    lower.includes('host key fingerprint changed') ||
    lower.includes('host key changed')
  ) {
    code = 'hostkey_changed_rejected'
  } else if (lower.includes('host key rejected') || lower.includes('user rejected host key')) {
    code = 'hostkey_first_rejected'
  } else if (lower.includes('malformed known_hosts') || lower.includes('known_hosts corrupt')) {
    code = 'known_hosts_corrupt'
  } else if (lower.includes('has no credential')) {
    code = 'credential_missing'
  } else if (lower.includes('credential not found')) {
    code = 'credential_deleted'
  } else if (lower.includes('two-factor authentication required')) {
    code = 'two_factor_required'
  } else if (lower.includes('two-factor authentication cancelled')) {
    code = 'two_factor_cancelled'
  } else if (lower.includes('two-factor authentication timed out')) {
    code = 'two_factor_timeout'
  } else if (lower.includes('authentication failed')) {
    code = 'auth_failed'
  } else if (lower.includes('invalid ssh credential')) {
    code = 'credential_invalid'
  } else if (
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('connect timeout')
  ) {
    code = 'timeout'
  } else if (lower.includes('refused') || lower.includes('os error 10061')) {
    code = 'refused'
  } else if (
    lower.includes('unreachable') ||
    lower.includes('os error 10051') ||
    lower.includes('os error 10065')
  ) {
    code = 'unreachable'
  } else if (
    lower.includes('decrypt') ||
    lower.includes('credential vault is corrupt')
  ) {
    code = 'credential_decrypt'
  } else if (lower.includes('connect failed')) {
    code = 'connect_failed'
  } else if (lower.includes('process exited')) {
    code = 'process_exited'
  } else if (lower.includes('remote channel closed')) {
    code = 'remote_channel_closed'
  }
  return failureForCode(code, detail)
}

/** 会话事件来源：closed 事件（已建立后断开）或 open 拒绝（尚未建立）。 */
export interface DisconnectInfo {
  failure: SessionFailure
  origin: 'closed' | 'open'
}

/** 会话 id 约定：session_open 返回的 u64 的十进制字符串。 */
function toSessionIdNumber(sessionId: string): number {
  const id = Number(sessionId)
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error(`invalid session id: "${sessionId}"`)
  }
  return id
}

/** 连接进度标记（session://progress 载荷，与后端 ConnectProgressMark 对应）。 */
export interface SessionProgressMark {
  /** 阶段名：dial / handshake / auth / pty / shell。 */
  stage: string
  /** 该阶段耗时（毫秒）。 */
  ms: number
}

/** 进度回调：SSH 连接各阶段完成时逐个触发。 */
export type ProgressListener = (mark: SessionProgressMark) => void

/** 主机指纹回报（Round 10/S3；与后端 HostKeyInfo 对应）。 */
export interface SessionHostKeyInfo {
  host: string
  port: number
  /** OpenSSH 形态 SHA256 指纹串（服务器本次出示值）。 */
  fingerprint: string
  /** 首连或指纹变更需用户确认（false=已记录指纹的常规回报，仅用于展示）。 */
  needs_confirm: boolean
  /** 确认类别：首连 / 已记录指纹变更（展示回报缺省为 first）。 */
  kind?: 'first' | 'changed'
  /** 已记录指纹（首连缺省；变更时供弹窗显示旧值）。 */
  stored_fingerprint?: string | null
}

/** 指纹确认答复回调（accept=true 继续连接，false 中止）。 */
export type HostKeyResponder = (accept: boolean) => void

/** 指纹回报回调（needs_confirm=true 时须调用 responder 答复）。
 * `token` 为本次 session_open 的关联 id（提示队列身份/复选框复位依据）。 */
export type HostKeyListener = (
  info: SessionHostKeyInfo,
  respond: HostKeyResponder,
  token: string,
) => void

/** 首连/变更指纹确认答复（session_hostkey_respond）。 */
export async function respondHostKey(token: string, accept: boolean): Promise<void> {
  await invoke('session_hostkey_respond', { token, accept }).catch(() => {})
}

/** 2FA 挑战回报回调（需通过 responder 答复，responses=null 表示取消）。 */
export type TwoFactorListener = (
  info: TwoFactorPromptPayload,
  respond: TwoFactorResponder,
  token: string,
) => void

/** 进度事件监听保持时长（毫秒）：session_open 返回后进度事件可能仍在
 * 送达通道上，延迟注销保证最后阶段不丢。 */
const PROGRESS_SETTLE_MS = 150

/**
 * 打开会话，返回字符串 id（供上层 UI 使用；TerminalView 只消费已开的 sessionId）。
 * `onProgress` 提供时：先注册 `session://progress/{token}` 监听（token 为本次
 * 打开生成的关联 id），再发起 session_open——SSH 连接各阶段标记在连接期间
 * 逐个回调（成败皆然）；返回后短暂保持监听，让在途标记送达。
 */
export async function openSession(
  kind: SessionKind,
  onProgress?: ProgressListener,
  onHostkey?: HostKeyListener,
  onTwoFactor?: TwoFactorListener,
): Promise<string> {
  if (onProgress === undefined && onHostkey === undefined && onTwoFactor === undefined) {
    const id = await invoke<number>('session_open', { kind })
    return String(id)
  }
  const token = crypto.randomUUID()
  const unlisteners: UnlistenFn[] = []
  try {
    if (onProgress !== undefined) {
      unlisteners.push(
        await listen<SessionProgressMark>(`session://progress/${token}`, (event) => {
          onProgress(event.payload)
        }),
      )
    }
    if (onHostkey !== undefined) {
      unlisteners.push(
        await listen<SessionHostKeyInfo>(`session://hostkey/${token}`, (event) => {
          onHostkey(
            event.payload,
            (accepted) => {
              void respondHostKey(token, accepted)
            },
            token,
          )
        }),
      )
    }
    if (onTwoFactor !== undefined) {
      unlisteners.push(
        await listen<TwoFactorPromptPayload>(`session://2fa/${token}`, (event) => {
          const payload = event.payload
          onTwoFactor(
            payload,
            (responses, useSavedTotpIndex = null) => {
              void respondTwoFactor(
                token,
                payload.challengeId,
                responses,
                useSavedTotpIndex ?? null,
              ).catch(() => {})
            },
            token,
          )
        }),
      )
    }
    const id = await invoke<number>('session_open', { kind, progressToken: token })
    // 进度/指纹事件在连接期间已实时送达；再留出通道排空窗口防末条丢失。
    await new Promise((resolve) => setTimeout(resolve, PROGRESS_SETTLE_MS))
    return String(id)
  } finally {
    for (const unlisten of unlisteners) unlisten()
  }
}

/** 关闭会话（幂等）。 */
export async function closeSession(sessionId: string): Promise<void> {
  await invoke('session_close', { id: toSessionIdNumber(sessionId) })
}

/**
 * 直写会话输入并**不吞错**（M2c Task 3：命令面板发送失败必须可见，不得
 * 静默当作成功）。调用方负责展示本地化原因并保留界面。
 */
export async function writeSessionTextStrict(
  sessionId: string,
  text: string,
): Promise<void> {
  const bytes = TEXT_ENCODER.encode(text)
  await invoke('session_write', {
    id: toSessionIdNumber(sessionId),
    data: Array.from(bytes),
  })
}

/** 直写会话输入（Round 4：PSReadLine 历史预测注入用——不经 xterm 输入通路，
 * 直接 session_write 上行一行命令文本）。会话不存在（已关闭）时按无操作处理。 */
export async function writeSessionText(sessionId: string, text: string): Promise<void> {
  await writeSessionTextStrict(sessionId, text).catch(() => {})
}

/** 事件 payload 规整为 Uint8Array：Tauri JSON 事件送达数字数组，兼容 Uint8Array。 */
function toBytes(payload: unknown): Uint8Array {
  if (payload instanceof Uint8Array) return payload
  return new Uint8Array(payload as ArrayLike<number>)
}

/** 绑定会话：监听输出/关闭事件并暴露输入、尺寸与关闭通路。 */
export async function bindSession(
  sessionId: string,
  handlers: SessionEventHandlers,
): Promise<TerminalSessionBinding> {
  const id = toSessionIdNumber(sessionId)

  const unlistenOutput: UnlistenFn = await listen<unknown>(
    `session://output/${sessionId}`,
    (event) => {
      handlers.onOutput(toBytes(event.payload))
    },
  )
  let unlistenClosed: UnlistenFn
  try {
    unlistenClosed = await listen<SessionFailure>(`session://closed/${sessionId}`, (event) => {
      handlers.onClosed(event.payload)
    })
  } catch (error) {
    unlistenOutput()
    throw error
  }

  let inputDisposer: { dispose(): void } | null = null

  const write = (data: string | Uint8Array): void => {
    const bytes = typeof data === 'string' ? TEXT_ENCODER.encode(data) : data
    // 写失败（会话已结束）按无操作处理：Closed 事件随后到达。
    void invoke('session_write', { id, data: Array.from(bytes) }).catch(() => {})
  }

  const binding: TerminalSessionBinding = {
    sessionId,
    // 由调用方在确认本绑定存活后调用（React StrictMode 双挂载下，首个
    // 绑定会被立即弃用——闸门必须由最终存活的绑定放行，否则冲刷的首批
    // 字节会投递给即将销毁的实例而丢失）。
    attach() {
      return invoke('session_attach', { id }).then(() => undefined)
    },
    write,
    resize(cols, rows) {
      // 尺寸同步失败按无操作处理（resize 不参与数据完整性）。
      void invoke('session_resize', { id, cols, rows }).catch(() => {})
    },
    attachInput(source) {
      inputDisposer?.dispose()
      inputDisposer = source.onData(write)
    },
    dispose() {
      unlistenOutput()
      unlistenClosed()
      inputDisposer?.dispose()
      inputDisposer = null
    },
    close() {
      return invoke('session_close', { id }).then(() => undefined)
    },
  }
  return binding
}
