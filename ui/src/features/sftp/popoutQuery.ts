//! 弹出窗口启动上下文解析（F1 Task 2）。
//!
//! 生产路径由 Rust 命令 `sftp_popout_open` 在创建 `sftp-popout` 窗口时通过
//! `initialization_script` 注入 `window.__TK_SFTP_POPOUT__ = {sessionId,
//! hostId, label}`（不依赖 URL query，dev 5173 与生产 tauri:// 加载路径一致）。
//! 同一纯函数保留 URL query 兜底（`popout=sftp&session=&host=&label=`），
//! 仅用于手工调试/等价入口；注入存在时以注入为权威，不回落 query。
//!
//! 解析纪律：session 必须为正安全整数；host/label 受限长度且不含控制字符；
//! 非法载荷返回 invalid（App 显示错误 + 关闭按钮，不发起任何文件命令）。

/** hostId 最大字符数（书签 uuid 远小于此；防御异常注入）。 */
export const POPOUT_HOST_ID_MAX_CHARS = 128
/** label（主机/会话名）最大字符数，Rust 侧同步截断。 */
export const POPOUT_LABEL_MAX_CHARS = 120
/** query 中的弹出窗口标记值。 */
export const POPOUT_QUERY_FLAG = 'sftp'

/** 合法弹出窗口上下文（App 顶层路由给 SftpPopout）。 */
export interface SftpPopoutContext {
  sessionId: number
  hostId: string | null
  label: string
}

/** 非法载荷的失败类别（仅用于测试/诊断；UI 显示统一 i18n 文案）。 */
export type PopoutParseFailure = 'shape' | 'session' | 'host' | 'label'

/** 顶层启动决策：主工作区 / 弹出窗口 / 非法弹窗参数。 */
export type PopoutBootstrap =
  | { kind: 'main' }
  | { kind: 'popout'; context: SftpPopoutContext }
  | { kind: 'invalid'; reason: PopoutParseFailure }

declare global {
  interface Window {
    /** Rust initialization_script 注入的启动载荷（未注入时不存在）。 */
    __TK_SFTP_POPOUT__?: unknown
  }
}

/** 正安全整数字符串（只接受十进制数字，拒绝空白/指数/小数点）。 */
function parseSessionId(value: unknown): number | null {
  let numeric: number
  if (typeof value === 'number') {
    numeric = value
  } else if (typeof value === 'string' && /^[0-9]+$/.test(value)) {
    numeric = Number(value)
  } else {
    return null
  }
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null
}

/** 是否含 C0/DEL 控制字符（不用带控制字符的正则，规避 lint 噪音）。 */
function hasControlChar(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/** hostId 归一化：缺省/空串 → null；超长/控制字符/非字符串 → 失败。 */
function normalizeHostId(value: unknown): { ok: true; value: string | null } | { ok: false } {
  if (value === undefined || value === null || value === '') return { ok: true, value: null }
  if (typeof value !== 'string') return { ok: false }
  if ([...value].length > POPOUT_HOST_ID_MAX_CHARS) return { ok: false }
  if (hasControlChar(value)) return { ok: false }
  return { ok: true, value }
}

/** label 归一化：去首尾空白、要求非空、限长且无控制字符。 */
function normalizeLabel(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '') return null
  if ([...trimmed].length > POPOUT_LABEL_MAX_CHARS) return null
  if (hasControlChar(trimmed)) return null
  return trimmed
}

/** 注入载荷解析（也用于 query 归一化后的对象）。 */
export function parsePopoutPayload(raw: unknown): PopoutBootstrap {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { kind: 'invalid', reason: 'shape' }
  }
  const record = raw as Record<string, unknown>
  const sessionId = parseSessionId(record.sessionId)
  if (sessionId === null) return { kind: 'invalid', reason: 'session' }
  const host = normalizeHostId(record.hostId)
  if (!host.ok) return { kind: 'invalid', reason: 'host' }
  const label = normalizeLabel(record.label)
  if (label === null) return { kind: 'invalid', reason: 'label' }
  return { kind: 'popout', context: { sessionId, hostId: host.value, label } }
}

/**
 * URL query 兜底解析：
 * - 无 `popout=sftp` → main（主窗口的其它 query 不受影响）；
 * - 有标记但 session/label 非法 → invalid（绝不带病渲染文件 UI）。
 */
export function parsePopoutSearch(search: string): PopoutBootstrap {
  let params: URLSearchParams
  try {
    params = new URLSearchParams(search)
  } catch {
    return { kind: 'main' }
  }
  if (params.get('popout') !== POPOUT_QUERY_FLAG) return { kind: 'main' }
  return parsePopoutPayload({
    sessionId: params.get('session') ?? undefined,
    hostId: params.get('host') ?? undefined,
    label: params.get('label') ?? '',
  })
}

/** 注入优先、query 兜底（注入存在但非法时直接 invalid，不用 query 补救）。 */
export function resolvePopoutBootstrap(injected: unknown, search: string): PopoutBootstrap {
  if (injected !== undefined) return parsePopoutPayload(injected)
  return parsePopoutSearch(search)
}

/** App 顶层读取启动上下文（SSR/jsdom 无 window 时按主窗口处理）。 */
export function readPopoutBootstrap(): PopoutBootstrap {
  if (typeof window === 'undefined') return { kind: 'main' }
  const injected =
    '__TK_SFTP_POPOUT__' in window ? window.__TK_SFTP_POPOUT__ : undefined
  return resolvePopoutBootstrap(injected, window.location.search)
}