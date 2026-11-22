//! 会话 IPC 绑定层：Task 8 命令与事件的前端唯一封装。
//!
//! - 命令：`session_open` / `session_attach` / `session_write` /
//!   `session_resize` / `session_close`；
//! - 事件：`session://output/{id}`（后端 `Vec<u8>` 经 JSON 送达为数字数组）、
//!   `session://closed/{id}`（String 原因）。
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

/** 会话来源，与 src-tauri `SessionKind` 的 serde 外部标签序列化一一对应。 */
export type SessionKind =
  | { Local: { shell: string | null } }
  | { Ssh: { bookmark_id: string } }

/** 会话事件处理器。 */
export interface SessionEventHandlers {
  /** 输出分块：payload 原样转 Uint8Array 上抛（不做跨块重组）。 */
  onOutput: (data: Uint8Array) => void
  /** 会话退出原因（`session://closed` payload 原文）。 */
  onClosed: (reason: string) => void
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

/** 断线原因分类（图签状态格语义，design-spec §6：失败/断开=danger）。 */
export type DisconnectCategory =
  /** 认证失败（core `SshError::Auth`）。 */
  | 'auth'
  /** 主机指纹变更（core `SshError::HostKeyChanged`）。 */
  | 'hostKeyChanged'
  /** 认证材料无效（core `SshError::Credential`）。 */
  | 'credential'
  /** 连接建立/握手失败（core `SshError::Connect`）。 */
  | 'connect'
  /** 远端进程退出（会话泵退出文案）。 */
  | 'exited'
  /** 未识别原因，按通用断开展示。 */
  | 'generic'
  /** 连接超时（Round 10 C：30s 全程超时）。 */
  | 'timeout'
  /** TCP 连接被拒绝（对端无监听）。 */
  | 'refused'
  /** 网络不可达（路由/防火墙）。 */
  | 'unreachable'
  /** 凭证解密失败（凭证库/材料损坏）。 */
  | 'credentialDecrypt'
  /** 用户取消指纹确认（Round 10 A）。 */
  | 'hostkeyRejected'

/** 断线信息：分类 + 后端原因原文（断线横幅渲染）。 */
export interface DisconnectInfo {
  category: DisconnectCategory
  reason: string
}

/**
 * 后端原因文本分类。`session://closed` 的原因与 `session_open` 拒绝文案
 * （AppError 序列化字符串）共用本分类，匹配对象为后端已知文案
 * （core `SshError` Display 前缀、src-tauri session.rs 会话泵退出文案）：
 * `ssh authentication failed` / `ssh host key fingerprint changed` /
 * `invalid ssh credential: …` / `ssh connect failed: …` /
 * `process exited …` / `remote channel closed`。未识别原因归入 generic。
 */
export function classifyDisconnect(reason: string): DisconnectCategory {
  if (reason.includes('authentication failed')) return 'auth'
  if (reason.includes('fingerprint changed')) return 'hostKeyChanged'
  if (reason.includes('host key rejected') || reason.includes('user rejected host key')) {
    return 'hostkeyRejected'
  }
  if (reason.includes('timeout')) return 'timeout'
  if (reason.includes('refused') || reason.includes('os error 10061')) return 'refused'
  if (
    reason.includes('unreachable') ||
    reason.includes('os error 10051') ||
    reason.includes('os error 10065')
  ) {
    return 'unreachable'
  }
  if (reason.includes('decrypt') || reason.includes('credential vault is corrupt')) {
    return 'credentialDecrypt'
  }
  if (reason.includes('invalid ssh credential')) return 'credential'
  if (reason.includes('connect failed')) return 'connect'
  if (reason.includes('process exited')) return 'exited'
  return 'generic'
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
): Promise<string> {
  if (onProgress === undefined && onHostkey === undefined) {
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

/** 直写会话输入（Round 4：PSReadLine 历史预测注入用——不经 xterm 输入通路，
 * 直接 session_write 上行一行命令文本）。会话不存在（已关闭）时按无操作处理。 */
export async function writeSessionText(sessionId: string, text: string): Promise<void> {
  const bytes = TEXT_ENCODER.encode(text)
  await invoke('session_write', {
    id: toSessionIdNumber(sessionId),
    data: Array.from(bytes),
  }).catch(() => {})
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
    unlistenClosed = await listen<string>(`session://closed/${sessionId}`, (event) => {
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
