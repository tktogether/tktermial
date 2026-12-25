//! 纯 TS 终端 normal buffer 序列化器与白名单 ANSI 清洗器（M3 B7 / M3b-4）。
//!
//! 约束：
//! - 零新增依赖（基于 `@xterm/xterm@6.0.0` 公开 `IBuffer` / `IBufferLine` / `IBufferCell`）；
//! - 恒只读 `term.buffer.normal`（即使 `active === alternate`）；
//! - 9 个样式方法在 xterm 6.0.0 返回 `number`，一律以 `!== 0` 转换；
//! - `sanitizeRestoreAnsi` 基于 UTF-8 字节状态机，与 Rust `core/src/session_restore.rs` 100% 同构：
//!   严格白名单视觉 SGR（仅 `[0-9;]`、`<= 64B`、`<= 16` 参数），剥离 DSR/DA/OSC/DCS/APC/PM/SOS/
//!   清屏/定位/alt-buffer/C0/DEL/C1/Bidi，严禁单字节匹配 `0x9C`（完整保护 UTF-8 `'服'`）。

export const MAX_RESTORE_LINES = 2000
export const MAX_RESTORE_BYTES = 512 * 1024 // 512 KiB UTF-8
export const MAX_SGR_PARAM_BYTES = 64
export const MAX_SGR_PARAMS = 16
export const MAX_CSI_BYTES = 64
export const MAX_OVERSIZED_SGR_BYTES = 1024
export const MAX_STRING_SEQ_BYTES = 4096

export const RESTORE_SEPARATOR_LINE = '── 会话已重新连接，以下为新输出 ──'
export const RESTORE_TRUNCATED_SUFFIX = '（已保留最近 2000 行 / 512 KiB）'

const TEXT_ENCODER = new TextEncoder()
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: false })

export interface SerializedBuffer {
  readonly version: 1
  readonly contentAnsi: string
  readonly cols: number
  readonly rows: number
  readonly scrollOffsetFromBottom: number
  readonly lineCount: number
  readonly truncated: boolean
  readonly capturedAtUnixMs: number
}

export interface BufferCellLike {
  getWidth(): number
  getChars(): string
  getCode(): number
  getFgColorMode(): number
  getBgColorMode(): number
  getFgColor(): number
  getBgColor(): number
  isBold(): number
  isItalic(): number
  isDim(): number
  isUnderline(): number
  isBlink(): number
  isInverse(): number
  isInvisible(): number
  isStrikethrough(): number
  isOverline(): number
  isFgRGB(): boolean
  isBgRGB(): boolean
  isFgPalette(): boolean
  isBgPalette(): boolean
  isFgDefault(): boolean
  isBgDefault(): boolean
  isAttributeDefault(): boolean
}

export interface BufferLineLike {
  readonly isWrapped: boolean
  readonly length: number
  getCell(x: number, cell?: BufferCellLike): BufferCellLike | undefined
}

export interface BufferLike {
  readonly type: 'normal' | 'alternate'
  readonly length: number
  readonly baseY: number
  readonly viewportY: number
  getLine(y: number): BufferLineLike | undefined
  getNullCell(): BufferCellLike
}

export interface TerminalLikeForSerialize {
  readonly cols: number
  readonly rows: number
  readonly buffer?: {
    readonly normal?: BufferLike
    readonly alternate?: BufferLike
    readonly active?: BufferLike
  }
}

interface CellStyle {
  readonly bold: boolean
  readonly dim: boolean
  readonly italic: boolean
  readonly underline: boolean
  readonly blink: boolean
  readonly inverse: boolean
  readonly invisible: boolean
  readonly strikethrough: boolean
  readonly overline: boolean
  readonly fgMode: 'default' | 'palette' | 'rgb'
  readonly fgColor: number
  readonly bgMode: 'default' | 'palette' | 'rgb'
  readonly bgColor: number
}

const DEFAULT_STYLE: CellStyle = {
  bold: false,
  dim: false,
  italic: false,
  underline: false,
  blink: false,
  inverse: false,
  invisible: false,
  strikethrough: false,
  overline: false,
  fgMode: 'default',
  fgColor: 0,
  bgMode: 'default',
  bgColor: 0,
}

/** 与 Rust `core/src/credential_target.rs::is_forbidden_target_char` 同构。 */
export function isForbiddenRestoreChar(cp: number): boolean {
  if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) return true
  if (
    cp === 0x061c ||
    cp === 0x200e ||
    cp === 0x200f ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2066 && cp <= 0x2069)
  ) {
    return true
  }
  if (
    cp === 0x00ad ||
    cp === 0x034f ||
    (cp >= 0x200b && cp <= 0x200d) ||
    cp === 0x2060 ||
    (cp >= 0x2061 && cp <= 0x2064) ||
    cp === 0x3164 ||
    cp === 0xfeff ||
    (cp >= 0xe0000 && cp <= 0xe007f)
  ) {
    return true
  }
  return false
}

function isAsciiDigit(b: number): boolean {
  return b >= 0x30 && b <= 0x39
}

/** 向上推进到合法 UTF-8 字符边界（与 Rust `ceil_utf8_char_boundary` 同构）。 */
function ceilUtf8CharBoundary(bytes: Uint8Array, minIdx: number): number {
  if (minIdx >= bytes.length) return bytes.length
  let idx = minIdx
  while (idx < bytes.length && (bytes[idx] & 0xc0) === 0x80) {
    idx += 1
  }
  return idx
}

/** 解码 UTF-8 单字符及其字节长度（输入来自 `TextEncoder`，合法 UTF-8）。 */
function decodeUtf8At(bytes: Uint8Array, pos: number): { cp: number; len: number } {
  const b0 = bytes[pos]
  if (b0 < 0x80) return { cp: b0, len: 1 }
  if ((b0 & 0xe0) === 0xc0 && pos + 1 < bytes.length) {
    return {
      cp: ((b0 & 0x1f) << 6) | (bytes[pos + 1] & 0x3f),
      len: 2,
    }
  }
  if ((b0 & 0xf0) === 0xe0 && pos + 2 < bytes.length) {
    return {
      cp: ((b0 & 0x0f) << 12) | ((bytes[pos + 1] & 0x3f) << 6) | (bytes[pos + 2] & 0x3f),
      len: 3,
    }
  }
  if ((b0 & 0xf8) === 0xf0 && pos + 3 < bytes.length) {
    return {
      cp:
        ((b0 & 0x07) << 18) |
        ((bytes[pos + 1] & 0x3f) << 12) |
        ((bytes[pos + 2] & 0x3f) << 6) |
        (bytes[pos + 3] & 0x3f),
      len: 4,
    }
  }
  return { cp: b0, len: 1 }
}

function parseSgrParamBytes(bytes: Uint8Array, start: number, end: number): number | null {
  if (start === end) return 0
  if (end - start > 3) return null
  let val = 0
  for (let i = start; i < end; i++) {
    const b = bytes[i]
    if (!isAsciiDigit(b)) return null
    val = val * 10 + (b - 0x30)
  }
  return val <= 255 ? val : null
}

function isValidSgrParams(bytes: Uint8Array, start: number, end: number): boolean {
  if (start === end) return true
  const nums: number[] = []
  let partStart = start
  for (let i = start; i <= end; i++) {
    if (i === end || bytes[i] === 0x3b /* ';' */) {
      if (nums.length >= MAX_SGR_PARAMS) return false
      const parsed = parseSgrParamBytes(bytes, partStart, i)
      if (parsed === null) return false
      nums.push(parsed)
      partStart = i + 1
    }
  }

  let idx = 0
  while (idx < nums.length) {
    const code = nums[idx]
    if (code === 38 || code === 48) {
      if (idx + 1 >= nums.length) return false
      const mode = nums[idx + 1]
      if (mode === 5) {
        if (idx + 2 >= nums.length) return false
        idx += 3
      } else if (mode === 2) {
        if (idx + 4 >= nums.length) return false
        idx += 5
      } else {
        return false
      }
    } else if (
      code === 0 ||
      (code >= 1 && code <= 5) ||
      (code >= 7 && code <= 9) ||
      (code >= 21 && code <= 25) ||
      (code >= 27 && code <= 29) ||
      (code >= 30 && code <= 37) ||
      code === 39 ||
      (code >= 40 && code <= 47) ||
      code === 49 ||
      code === 53 ||
      code === 55 ||
      (code >= 90 && code <= 97) ||
      (code >= 100 && code <= 107)
    ) {
      idx += 1
    } else {
      return false
    }
  }
  return true
}

function consumeStringSeq(bytes: Uint8Array, start: number, allowBel: boolean): number {
  let i = start
  let len = 0
  let sawEsc = false
  let sawC2 = false

  while (i < bytes.length) {
    const b = bytes[i]
    if (sawEsc) {
      if (b === 0x5c /* '\\' */ || (allowBel && b === 0x07)) {
        return ceilUtf8CharBoundary(bytes, i + 1)
      }
      len += 1
      if (len >= MAX_STRING_SEQ_BYTES) {
        return ceilUtf8CharBoundary(bytes, i + 1)
      }
      sawEsc = b === 0x1b
      sawC2 = b === 0xc2
      i += 1
      continue
    }
    if (sawC2) {
      if (b === 0x9c) {
        return ceilUtf8CharBoundary(bytes, i + 1)
      }
      len += 1
      if (len >= MAX_STRING_SEQ_BYTES) {
        return ceilUtf8CharBoundary(bytes, i + 1)
      }
      sawEsc = b === 0x1b
      sawC2 = b === 0xc2
      i += 1
      continue
    }
    if (allowBel && b === 0x07) {
      return ceilUtf8CharBoundary(bytes, i + 1)
    }
    len += 1
    if (len >= MAX_STRING_SEQ_BYTES) {
      return ceilUtf8CharBoundary(bytes, i + 1)
    }
    sawEsc = b === 0x1b
    sawC2 = b === 0xc2
    i += 1
  }
  return bytes.length
}

function consumeCsiDrop(bytes: Uint8Array, start: number): number {
  let end = start
  while (end < bytes.length && end - start < MAX_CSI_BYTES) {
    const b = bytes[end]
    if (b >= 0x20 && b <= 0x3f) {
      end += 1
    } else {
      break
    }
  }
  const paramLen = end - start
  if (paramLen < MAX_CSI_BYTES && end < bytes.length) {
    const finalB = bytes[end]
    if (finalB >= 0x40 && finalB <= 0x7e) {
      return end + 1
    }
  }
  return start + paramLen
}

function consumeCsiFromEsc(bytes: Uint8Array, start: number, out: number[]): number {
  let end = start
  let allSgrChars = true
  while (end < bytes.length && end - start < MAX_OVERSIZED_SGR_BYTES) {
    const b = bytes[end]
    if (b >= 0x20 && b <= 0x3f) {
      if (!isAsciiDigit(b) && b !== 0x3b /* ';' */) {
        allSgrChars = false
      }
      end += 1
    } else {
      break
    }
  }

  const paramLen = end - start
  if (allSgrChars && end < bytes.length && bytes[end] === 0x6d /* 'm' */) {
    if (paramLen <= MAX_SGR_PARAM_BYTES && isValidSgrParams(bytes, start, end)) {
      out.push(0x1b, 0x5b)
      for (let k = start; k < end; k++) out.push(bytes[k])
      out.push(0x6d)
    }
    return end + 1
  }

  if (paramLen < MAX_CSI_BYTES && end < bytes.length) {
    const finalB = bytes[end]
    if (finalB >= 0x40 && finalB <= 0x7e) {
      return end + 1
    }
  }

  return start + Math.min(paramLen, MAX_CSI_BYTES)
}

function consumeEscape(bytes: Uint8Array, pos: number, out: number[]): number {
  if (pos >= bytes.length) return bytes.length
  const next = bytes[pos]
  if (next === 0x5b /* '[' */) return consumeCsiFromEsc(bytes, pos + 1, out)
  if (next === 0x5d /* ']' */) return consumeStringSeq(bytes, pos + 1, true)
  if (
    next === 0x50 /* 'P' */ ||
    next === 0x5f /* '_' */ ||
    next === 0x5e /* '^' */ ||
    next === 0x58 /* 'X' */
  ) {
    return consumeStringSeq(bytes, pos + 1, false)
  }
  if (
    next === 0x28 /* '(' */ ||
    next === 0x29 /* ')' */ ||
    next === 0x2a /* '*' */ ||
    next === 0x2b /* '+' */
  ) {
    if (pos + 1 < bytes.length && bytes[pos + 1] >= 0x20 && bytes[pos + 1] <= 0x7e) {
      return pos + 2
    }
    return pos + 1
  }
  if (
    next === 0x3d /* '=' */ ||
    next === 0x3e /* '>' */ ||
    next === 0x37 /* '7' */ ||
    next === 0x38 /* '8' */ ||
    next === 0x63 /* 'c' */ ||
    next === 0x44 /* 'D' */ ||
    next === 0x45 /* 'E' */ ||
    next === 0x4d /* 'M' */ ||
    next === 0x48 /* 'H' */ ||
    next === 0x4e /* 'N' */ ||
    next === 0x4f /* 'O' */ ||
    next === 0x5a /* 'Z' */ ||
    next === 0x5c /* '\\' */
  ) {
    return pos + 1
  }
  return pos
}

/**
 * 白名单 ANSI 清洗：仅保留安全可读文本、`\r\n` 换行及严格视觉 SGR `ESC [ <params> m`。
 * 与 Rust `core/src/session_restore.rs::sanitize_restore_ansi` 同构。
 */
export function sanitizeRestoreAnsi(input: string): string {
  if (input.length === 0) return ''
  const bytes = TEXT_ENCODER.encode(input)
  const out: number[] = []
  let i = 0

  while (i < bytes.length) {
    const { cp, len } = decodeUtf8At(bytes, i)
    if (cp === 0x0d /* '\r' */) {
      i += len
      continue
    }
    if (cp === 0x0a /* '\n' */) {
      out.push(0x0d, 0x0a)
      i += len
      continue
    }
    if (cp === 0x1b) {
      i = consumeEscape(bytes, i + 1, out)
      continue
    }
    if (cp === 0x9b) {
      i = consumeCsiDrop(bytes, i + len)
      continue
    }
    if (cp === 0x9d) {
      i = consumeStringSeq(bytes, i + len, true)
      continue
    }
    if (cp === 0x90 || cp === 0x9f || cp === 0x9e || cp === 0x98) {
      i = consumeStringSeq(bytes, i + len, false)
      continue
    }
    if (!isForbiddenRestoreChar(cp)) {
      for (let k = 0; k < len; k++) out.push(bytes[i + k])
    }
    i += len
  }

  return TEXT_DECODER.decode(new Uint8Array(out))
}

function readCellStyle(cell: BufferCellLike): CellStyle {
  // xterm 6.0.0 中 9 个样式方法返回 number，必须使用 !== 0 转换。
  const fgMode: CellStyle['fgMode'] = cell.isFgRGB()
    ? 'rgb'
    : cell.isFgPalette()
      ? 'palette'
      : 'default'
  const bgMode: CellStyle['bgMode'] = cell.isBgRGB()
    ? 'rgb'
    : cell.isBgPalette()
      ? 'palette'
      : 'default'
  return {
    bold: cell.isBold() !== 0,
    dim: cell.isDim() !== 0,
    italic: cell.isItalic() !== 0,
    underline: cell.isUnderline() !== 0,
    blink: cell.isBlink() !== 0,
    inverse: cell.isInverse() !== 0,
    invisible: cell.isInvisible() !== 0,
    strikethrough: cell.isStrikethrough() !== 0,
    overline: cell.isOverline() !== 0,
    fgMode,
    fgColor: fgMode === 'default' ? 0 : cell.getFgColor(),
    bgMode,
    bgColor: bgMode === 'default' ? 0 : cell.getBgColor(),
  }
}

function isDefaultStyle(s: CellStyle): boolean {
  return (
    !s.bold &&
    !s.dim &&
    !s.italic &&
    !s.underline &&
    !s.blink &&
    !s.inverse &&
    !s.invisible &&
    !s.strikethrough &&
    !s.overline &&
    s.fgMode === 'default' &&
    s.bgMode === 'default'
  )
}

function stylesEqual(a: CellStyle, b: CellStyle): boolean {
  return (
    a.bold === b.bold &&
    a.dim === b.dim &&
    a.italic === b.italic &&
    a.underline === b.underline &&
    a.blink === b.blink &&
    a.inverse === b.inverse &&
    a.invisible === b.invisible &&
    a.strikethrough === b.strikethrough &&
    a.overline === b.overline &&
    a.fgMode === b.fgMode &&
    a.fgColor === b.fgColor &&
    a.bgMode === b.bgMode &&
    a.bgColor === b.bgColor
  )
}

function hasVisibleBoxAttr(s: CellStyle): boolean {
  return s.bgMode !== 'default' || s.inverse || s.underline || s.strikethrough || s.overline
}

function encodeFgParams(mode: CellStyle['fgMode'], color: number, params: string[]): void {
  if (mode === 'default') return
  if (mode === 'palette') {
    const idx = Math.max(0, Math.min(255, Math.floor(color)))
    if (idx <= 7) params.push(String(30 + idx))
    else if (idx <= 15) params.push(String(90 + (idx - 8)))
    else params.push('38', '5', String(idx))
    return
  }
  const r = (color >> 16) & 0xff
  const g = (color >> 8) & 0xff
  const b = color & 0xff
  params.push('38', '2', String(r), String(g), String(b))
}

function encodeBgParams(mode: CellStyle['bgMode'], color: number, params: string[]): void {
  if (mode === 'default') return
  if (mode === 'palette') {
    const idx = Math.max(0, Math.min(255, Math.floor(color)))
    if (idx <= 7) params.push(String(40 + idx))
    else if (idx <= 15) params.push(String(100 + (idx - 8)))
    else params.push('48', '5', String(idx))
    return
  }
  const r = (color >> 16) & 0xff
  const g = (color >> 8) & 0xff
  const b = color & 0xff
  params.push('48', '2', String(r), String(g), String(b))
}

function emitSgrTransition(prev: CellStyle, next: CellStyle): string {
  if (stylesEqual(prev, next)) return ''
  if (isDefaultStyle(next)) return '\x1b[0m'

  const turnedOffFlag =
    (prev.bold && !next.bold) ||
    (prev.dim && !next.dim) ||
    (prev.italic && !next.italic) ||
    (prev.underline && !next.underline) ||
    (prev.blink && !next.blink) ||
    (prev.inverse && !next.inverse) ||
    (prev.invisible && !next.invisible) ||
    (prev.strikethrough && !next.strikethrough) ||
    (prev.overline && !next.overline) ||
    (prev.fgMode !== 'default' && next.fgMode === 'default') ||
    (prev.bgMode !== 'default' && next.bgMode === 'default')

  const params: string[] = []
  const base = turnedOffFlag ? DEFAULT_STYLE : prev
  if (turnedOffFlag) params.push('0')

  if (!base.bold && next.bold) params.push('1')
  if (!base.dim && next.dim) params.push('2')
  if (!base.italic && next.italic) params.push('3')
  if (!base.underline && next.underline) params.push('4')
  if (!base.blink && next.blink) params.push('5')
  if (!base.inverse && next.inverse) params.push('7')
  if (!base.invisible && next.invisible) params.push('8')
  if (!base.strikethrough && next.strikethrough) params.push('9')
  if (!base.overline && next.overline) params.push('53')

  if (base.fgMode !== next.fgMode || base.fgColor !== next.fgColor) {
    encodeFgParams(next.fgMode, next.fgColor, params)
  }
  if (base.bgMode !== next.bgMode || base.bgColor !== next.bgColor) {
    encodeBgParams(next.bgMode, next.bgColor, params)
  }

  return params.length > 0 ? `\x1b[${params.join(';')}m` : ''
}

function cleanCellChars(raw: string): string {
  if (raw.length === 0) return ''
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const unit = raw.charCodeAt(i)
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) {
        const cp = ((unit - 0xd800) << 10) + (next - 0xdc00) + 0x10000
        if (!isForbiddenRestoreChar(cp)) {
          out += raw[i] + raw[i + 1]
        }
        i += 1
      }
      // 孤立高位代理直接丢弃。
      continue
    }
    if (unit >= 0xdc00 && unit <= 0xdfff) {
      // 孤立低位代理直接丢弃。
      continue
    }
    if (!isForbiddenRestoreChar(unit)) {
      out += raw[i]
    }
  }
  return out
}

interface RowCellToken {
  readonly text: string
  readonly style: CellStyle
}

function readRowTokens(
  line: BufferLineLike,
  maxCols: number,
  nullCell: BufferCellLike,
  trimTrailingSpaces: boolean,
): RowCellToken[] {
  const limit = Math.min(line.length, maxCols)
  const tokens: RowCellToken[] = []
  for (let x = 0; x < limit; x++) {
    const cell = line.getCell(x, nullCell)
    if (cell === undefined || cell.getWidth() === 0) continue
    const raw = cell.getChars()
    const cleaned = raw.length === 0 ? ' ' : cleanCellChars(raw)
    if (cleaned.length === 0) continue
    const style = readCellStyle(cell)
    tokens.push({ text: cleaned, style })
  }
  if (trimTrailingSpaces) {
    let end = tokens.length
    while (end > 0) {
      const tok = tokens[end - 1]
      if (tok.text.trim().length === 0 && !hasVisibleBoxAttr(tok.style)) {
        end -= 1
      } else {
        break
      }
    }
    tokens.length = end
  }
  return tokens
}

function serializeLogicalGroup(
  rows: readonly { line: BufferLineLike; isLastInGroup: boolean }[],
  maxCols: number,
  nullCell: BufferCellLike,
): { text: string; hasVisibleContent: boolean } {
  let out = ''
  let currentStyle = DEFAULT_STYLE
  let hasVisibleContent = false

  for (const { line, isLastInGroup } of rows) {
    const tokens = readRowTokens(line, maxCols, nullCell, isLastInGroup)
    for (const tok of tokens) {
      if (tok.text.trim().length > 0 || hasVisibleBoxAttr(tok.style)) {
        hasVisibleContent = true
      }
      out += emitSgrTransition(currentStyle, tok.style)
      currentStyle = tok.style
      out += tok.text
    }
  }

  if (!isDefaultStyle(currentStyle)) {
    out += '\x1b[0m'
  }
  return { text: out, hasVisibleContent }
}

function tailUtf8WithinBytes(line: string, maxBytes: number): string {
  const bytes = TEXT_ENCODER.encode(line)
  if (bytes.byteLength <= maxBytes) return line
  const rawStart = bytes.byteLength - maxBytes
  let start = ceilUtf8CharBoundary(bytes, rawStart)

  // 若切断点落在合法 SGR（\x1b[...m）内部，跳过该残缺 SGR 尾部。
  let escPos = -1
  for (let i = start - 1; i >= 0; i--) {
    if (bytes[i] === 0x1b) {
      escPos = i
      break
    }
  }
  if (escPos !== -1) {
    let looksLikeOpenSgr = escPos + 1 === start
    if (!looksLikeOpenSgr && bytes[escPos + 1] === 0x5b /* '[' */) {
      looksLikeOpenSgr = true
      for (let i = escPos + 2; i < start; i++) {
        const b = bytes[i]
        if (!isAsciiDigit(b) && b !== 0x3b /* ';' */) {
          looksLikeOpenSgr = false
          break
        }
      }
    }
    if (looksLikeOpenSgr) {
      for (let i = start; i < bytes.byteLength; i++) {
        if (bytes[i] === 0x6d /* 'm' */) {
          start = i + 1
          break
        }
      }
    }
  }

  return TEXT_DECODER.decode(bytes.subarray(start))
}

/**
 * 序列化终端 `buffer.normal` 为有界安全 SGR 快照；全空白返回 `null`。
 * 始终忽略 `term.buffer.alternate` 与 `term.buffer.active`。
 */
export function serializeNormalBuffer(term: TerminalLikeForSerialize): SerializedBuffer | null {
  const buf = term.buffer?.normal
  if (buf === undefined || buf.length <= 0) return null

  const maxCols = Math.max(1, term.cols || 80)
  const rows = Math.max(1, term.rows || 24)
  const nullCell = buf.getNullCell()

  // 按连续 isWrapped 将物理行聚合成逻辑行。
  const groups: Array<Array<BufferLineLike>> = []
  for (let y = 0; y < buf.length; y++) {
    const line = buf.getLine(y)
    if (line === undefined) continue
    if (line.isWrapped && groups.length > 0) {
      groups[groups.length - 1].push(line)
    } else {
      groups.push([line])
    }
  }

  // 裁剪尾部全空白且无可见属性的逻辑行。
  let lastNonEmpty = -1
  for (let g = groups.length - 1; g >= 0; g--) {
    const grp = groups[g]
    const lastLine = grp[grp.length - 1]
    const tokens = readRowTokens(lastLine, maxCols, nullCell, true)
    const hasContent =
      tokens.length > 0 ||
      grp.slice(0, -1).some((l) => readRowTokens(l, maxCols, nullCell, false).length > 0)
    if (hasContent) {
      lastNonEmpty = g
      break
    }
  }
  if (lastNonEmpty < 0) return null

  const activeGroups = groups.slice(0, lastNonEmpty + 1)

  // 从底部（最新）倒序序列化完整逻辑行，严格受 MAX_RESTORE_LINES / MAX_RESTORE_BYTES 限制。
  const keptRev: string[] = []
  let totalBytes = 0
  let anyVisible = false

  for (let g = activeGroups.length - 1; g >= 0 && keptRev.length < MAX_RESTORE_LINES; g--) {
    const grp = activeGroups[g]
    const { text, hasVisibleContent } = serializeLogicalGroup(
      grp.map((line, idx) => ({ line, isLastInGroup: idx === grp.length - 1 })),
      maxCols,
      nullCell,
    )
    if (hasVisibleContent) anyVisible = true
    const lineBytes = TEXT_ENCODER.encode(text).byteLength
    const sepBytes = keptRev.length === 0 ? 0 : 2
    if (totalBytes + sepBytes + lineBytes <= MAX_RESTORE_BYTES) {
      keptRev.push(text)
      totalBytes += sepBytes + lineBytes
    } else {
      break
    }
  }

  if (keptRev.length === 0) {
    // 最后一条逻辑行本身超 MAX_RESTORE_BYTES：按 UTF-8 / SGR 安全边界保留尾部。
    const grp = activeGroups[activeGroups.length - 1]
    const { text, hasVisibleContent } = serializeLogicalGroup(
      grp.map((line, idx) => ({ line, isLastInGroup: idx === grp.length - 1 })),
      maxCols,
      nullCell,
    )
    if (!hasVisibleContent) return null
    const clipped = tailUtf8WithinBytes(text, MAX_RESTORE_BYTES)
    return {
      version: 1,
      contentAnsi: clipped,
      cols: maxCols,
      rows,
      scrollOffsetFromBottom: Math.max(0, (buf.baseY ?? 0) - (buf.viewportY ?? 0)),
      lineCount: 1,
      truncated: true,
      capturedAtUnixMs: Date.now(),
    }
  }

  if (!anyVisible) return null

  const truncated = keptRev.length < activeGroups.length
  keptRev.reverse()
  return {
    version: 1,
    contentAnsi: keptRev.join('\r\n'),
    cols: maxCols,
    rows,
    scrollOffsetFromBottom: Math.max(0, (buf.baseY ?? 0) - (buf.viewportY ?? 0)),
    lineCount: keptRev.length,
    truncated,
    capturedAtUnixMs: Date.now(),
  }
}
