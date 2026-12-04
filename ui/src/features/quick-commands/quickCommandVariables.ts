//! 快捷命令动态变量（M2c Task 3，纯函数模块）。
//!
//! 固定语法、大小写敏感：`{{date}}`、`{{time}}`、`{{uuid}}`、`{{clipboard}}`。
//! 不支持转义语法；含空格的变量名、未知变量、字面大括号与 `\{`/`\}` 一律
//! 判为语法错误并阻止发送（不产生半解析命令）。
//!
//! 求值顺序固定：语法校验 → 读剪贴板（仅当存在剪贴板变量，且只读一次）
//! → 展开 → 多行检查 → 超长检查。date/time 取同一次 now 的本地时区字段；
//! uuid 每次出现独立生成（同一命令内多个 `{{uuid}}` 不保证相同）。

import { readClipboardTextResult } from '../terminal/clipboard'

/** 展开后命令长度上限（与 core `MAX_QUICK_COMMAND_CHARS` 一致，Unicode chars）。 */
export const MAX_EXPANDED_COMMAND_CHARS = 8000

/** 受支持的变量名（固定顺序，大小写敏感）。 */
export const QUICK_COMMAND_VARIABLES = [
  'date',
  'time',
  'uuid',
  'clipboard',
] as const

export type QuickCommandVariableName = (typeof QUICK_COMMAND_VARIABLES)[number]

/** 变量语法/求值错误分类。 */
export type QuickCommandVariableErrorCode =
  | 'unknown_variable'
  | 'empty_variable'
  | 'spaced_variable'
  | 'literal_brace'
  | 'unsupported_escape'
  | 'unterminated_variable'
  | 'clipboard_empty'
  | 'clipboard_failed'
  | 'expanded_too_long'

/** 错误携带变量名/片段：语法类为变量名，剪贴板类为 `clipboard`。
 * `position`（1 基字符位置）仅用于未闭合变量等需要定位的错误，避免把
 * 命令尾部整段带入提示。 */
export interface QuickCommandVariableError {
  code: QuickCommandVariableErrorCode
  name: string
  position?: number
}

/** 解析出的变量出现（`end` 为右开区间）。 */
export interface QuickCommandVariableToken {
  name: QuickCommandVariableName
  start: number
  end: number
}

export type ParseQuickCommandVariablesResult =
  | { ok: true; tokens: QuickCommandVariableToken[] }
  | { ok: false; error: QuickCommandVariableError }

/** 错误码 → i18n key（发送失败提示按变量名插值）。 */
const ERROR_KEY_BY_CODE: Record<QuickCommandVariableErrorCode, string> = {
  unknown_variable: 'quickCommandPalette.errorUnknownVariable',
  empty_variable: 'quickCommandPalette.errorEmptyVariable',
  spaced_variable: 'quickCommandPalette.errorSpacedVariable',
  literal_brace: 'quickCommandPalette.errorLiteralBrace',
  unsupported_escape: 'quickCommandPalette.errorUnsupportedEscape',
  unterminated_variable: 'quickCommandPalette.errorUnterminatedVariable',
  clipboard_empty: 'quickCommandPalette.errorClipboardEmpty',
  clipboard_failed: 'quickCommandPalette.errorClipboardFailed',
  expanded_too_long: 'quickCommandPalette.errorTooLong',
}

/** 错误码 → i18n key；未知码按通用失败文案。 */
export function quickCommandVariableErrorKey(
  code: QuickCommandVariableErrorCode,
): string {
  return ERROR_KEY_BY_CODE[code]
}

/** 错误展示用的变量名上限（超长未知变量不把整段命令带入提示）。 */
const MAX_ERROR_NAME_CHARS = 64

function displayName(name: string): string {
  const chars = Array.from(name)
  return chars.length > MAX_ERROR_NAME_CHARS
    ? `${chars.slice(0, MAX_ERROR_NAME_CHARS).join('')}…`
    : name
}

/** 1 基码点位置（与 8000 字符上限的 Unicode 计数语义一致；emoji 记 1）。 */
function codePointPosition(source: string, index: number): number {
  return Array.from(source.slice(0, index)).length + 1
}

function isVariableName(value: string): value is QuickCommandVariableName {
  return (QUICK_COMMAND_VARIABLES as readonly string[]).includes(value)
}

/**
 * 语法校验：扫描全文，返回变量出现位置。
 *
 * 规则：
 * - `{{name}}` 必须在同一行内闭合，`name` 不含 `{`/`}` 与空白；
 * - 单独的 `{`/`}` 是字面大括号（拒绝）；`\{`/`\}` 是不支持的转义；
 * - 未闭合的 `{{` 指向其后全部文本（超长截断展示）。
 */
export function parseQuickCommandVariables(
  source: string,
): ParseQuickCommandVariablesResult {
  const tokens: QuickCommandVariableToken[] = []
  let index = 0
  while (index < source.length) {
    const char = source[index]
    const next = source[index + 1]
    if (char === '\\' && (next === '{' || next === '}')) {
      return {
        ok: false,
        error: {
          code: 'unsupported_escape',
          name: `\\${next}`,
        },
      }
    }
    if (char === '{' && next === '{') {
      const close = source.indexOf('}}', index + 2)
      if (close === -1) {
        return {
          ok: false,
          error: {
            code: 'unterminated_variable',
            // 固定占位 + 码点位置：不把命令尾部（可能含敏感内容）带入提示。
            name: '{{',
            position: codePointPosition(source, index),
          },
        }
      }
      const inner = source.slice(index + 2, close)
      const braceIndex = inner.search(/[{}]/)
      if (braceIndex !== -1) {
        return {
          ok: false,
          error: { code: 'literal_brace', name: inner[braceIndex] },
        }
      }
      if (inner === '') {
        return { ok: false, error: { code: 'empty_variable', name: '' } }
      }
      if (/\s/.test(inner)) {
        return {
          ok: false,
          error: { code: 'spaced_variable', name: displayName(inner) },
        }
      }
      if (!isVariableName(inner)) {
        return {
          ok: false,
          error: { code: 'unknown_variable', name: displayName(inner) },
        }
      }
      tokens.push({ name: inner, start: index, end: close + 2 })
      index = close + 2
      continue
    }
    if (char === '{' || char === '}') {
      return { ok: false, error: { code: 'literal_brace', name: char } }
    }
    index += 1
  }
  return { ok: true, tokens }
}

/** 变量求值注入点（测试固定时间/剪贴板/UUID）。 */
export interface ResolveQuickCommandOptions {
  /** 固定时刻：Date 或只调用一次的工厂（date/time 共用同一结果）。 */
  now?: Date | (() => Date)
  /** 剪贴板读取：仅在存在 `{{clipboard}}` 且语法通过后调用一次。 */
  clipboard?: () => Promise<string | null>
  /** UUID 生成：每次出现独立调用。 */
  uuid?: () => string
}

/** 展开结果：文本、行数与多行标记（发送前多行确认依据）。 */
export interface ResolvedQuickCommand {
  text: string
  lineCount: number
  multiline: boolean
}

export type ResolveQuickCommandResult =
  | { ok: true; value: ResolvedQuickCommand }
  | { ok: false; error: QuickCommandVariableError }

/** 两位补零（本地时区字段）。 */
function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/** 本地时区 date：YYYY-MM-DD。 */
export function formatLocalDate(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

/** 本地时区 time：HH:mm:ss。 */
export function formatLocalTime(date: Date): string {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}

/** UUID v4：优先 crypto.randomUUID；不可用时按 RFC 4122 v4 生成。 */
function defaultUuid(): string {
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

/** 解析并展开变量；任何错误都返回分类码，不产生部分结果。 */
export async function resolveQuickCommandVariables(
  source: string,
  options: ResolveQuickCommandOptions = {},
): Promise<ResolveQuickCommandResult> {
  const parsed = parseQuickCommandVariables(source)
  if (!parsed.ok) return parsed

  const hasClipboard = parsed.tokens.some((token) => token.name === 'clipboard')
  let clipboardText = ''
  if (hasClipboard) {
    const read =
      options.clipboard ??
      (async (): Promise<string | null> => {
        const result = await readClipboardTextResult()
        // 失败与空分别分类：读取失败可归因于权限/插件，空则是内容问题。
        if (!result.ok) throw new Error('clipboard read failed')
        return result.text
      })
    try {
      const value = await read()
      if (value === null || value === '') {
        return {
          ok: false,
          error: { code: 'clipboard_empty', name: 'clipboard' },
        }
      }
      clipboardText = value
    } catch {
      return {
        ok: false,
        error: { code: 'clipboard_failed', name: 'clipboard' },
      }
    }
  }

  // date/time 共用同一次 now：工厂只调用一次，多个变量语义一致。
  const nowOption = options.now
  const now =
    nowOption === undefined
      ? new Date()
      : typeof nowOption === 'function'
        ? nowOption()
        : nowOption
  const dateText = formatLocalDate(now)
  const timeText = formatLocalTime(now)
  const uuidGenerator = options.uuid ?? defaultUuid

  let text = ''
  let cursor = 0
  for (const token of parsed.tokens) {
    text += source.slice(cursor, token.start)
    if (token.name === 'date') text += dateText
    else if (token.name === 'time') text += timeText
    else if (token.name === 'uuid') text += uuidGenerator()
    else text += clipboardText
    cursor = token.end
  }
  text += source.slice(cursor)

  if (Array.from(text).length > MAX_EXPANDED_COMMAND_CHARS) {
    return {
      ok: false,
      error: {
        code: 'expanded_too_long',
        name: hasClipboard ? 'clipboard' : (parsed.tokens[0]?.name ?? 'command'),
      },
    }
  }

  const lineCount = text.split(/\r\n|\r|\n/).length
  return { ok: true, value: { text, lineCount, multiline: lineCount > 1 } }
}
