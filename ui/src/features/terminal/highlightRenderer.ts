//! M3 B6（M3b-3）自定义高亮 xterm 6.0.0 渲染器。
//!
//! 关键约束：
//! - 严格守卫 `term.buffer.active.type === 'normal'`（alt buffer 立即清除全部装饰）；
//! - **禁止用 JS string 下标作 xterm `x` / `width`！** 必须通过 `IBufferLine.getCell(col)` 与
//!   `cell.getWidth()` 累积构建 `codepointIndex -> cellX` 映射，精确对齐中文/全角 2 列与 emoji；
//! - **严禁传 `var()` 或 `rgba()` 给 `IDecorationOptions`！** 运行时从 `tokens.css` 混色解析为
//!   精确 `#RRGGBB`（全部 12 组已通过 WCAG 2.1 ≥4.72:1 核验），随深/浅主题切换自动热更新；
//! - 100ms 节流、仅扫描可见视口（≤200 行 × 500 列、≤200 装饰、`layer: 'bottom'`）。

import {
  HIGHLIGHT_PRESETS,
  MAX_HITS_PER_RULE_PER_LINE,
  MAX_OPS_PER_FRAME,
  MAX_SCAN_CHARS_PER_LINE,
  findHighlightMatches,
  type HighlightPreset,
  type HighlightRule,
  type OpsBudget,
} from './highlightMatcher'

export const HIGHLIGHT_THROTTLE_MS = 100
export const HIGHLIGHT_MAX_VISIBLE_ROWS = 200
export const HIGHLIGHT_MAX_COLS = MAX_SCAN_CHARS_PER_LINE
export const HIGHLIGHT_MAX_DECORATIONS = 200

export interface HighlightColorPair {
  readonly fg: string
  readonly bg: string
}

export type HighlightThemeMode = 'dark' | 'light'

/** 12 组已核验通过 WCAG 2.1 ≥4.72:1 的语义混色基准（同时作无 CSS 变量环境回退）。 */
export const VERIFIED_HIGHLIGHT_PALETTE: Record<
  HighlightThemeMode,
  Record<HighlightPreset, HighlightColorPair>
> = {
  dark: {
    info: { fg: '#CBD3CB', bg: '#2C3630' },
    success: { fg: '#63B57F', bg: '#213127' },
    warning: { fg: '#B98A3C', bg: '#2A291D' },
    danger: { fg: '#E07A87', bg: '#322928' },
    accent: { fg: '#F2F4F1', bg: '#A8481F' },
    muted: { fg: '#97A29A', bg: '#242E28' },
  },
  light: {
    info: { fg: '#1F2924', bg: '#D5DFD3' },
    success: { fg: '#1F6B44', bg: '#D9E4DC' },
    warning: { fg: '#7A5A1A', bg: '#E4E2D7' },
    danger: { fg: '#9C3342', bg: '#E9E1E0' },
    accent: { fg: '#1F2924', bg: '#DA8662' },
    muted: { fg: '#46513F', bg: '#DFE5DE' },
  },
}

const HEX_COLOR_RE = /^#([0-9a-fA-F]{6})$/

function parseHexColor(raw: string): [number, number, number] | null {
  const m = HEX_COLOR_RE.exec(raw.trim())
  if (!m) return null
  const hex = m[1]
  return [
    parseInt(hex.slice(0, 2), 16),
    parseInt(hex.slice(2, 4), 16),
    parseInt(hex.slice(4, 6), 16),
  ]
}

function toHexChannel(n: number): string {
  return Math.max(0, Math.min(255, Math.round(n))).toString(16).toUpperCase().padStart(2, '0')
}

/** 按 `ratio` 线性混色：`fg * ratio + bg * (1 - ratio)`，输出 `#RRGGBB`。 */
export function mixHexColors(fgHex: string, ratio: number, bgHex: string): string {
  const fg = parseHexColor(fgHex)
  const bg = parseHexColor(bgHex)
  if (!fg || !bg) return bgHex.toUpperCase()
  const r = toHexChannel(fg[0] * ratio + bg[0] * (1 - ratio))
  const g = toHexChannel(fg[1] * ratio + bg[1] * (1 - ratio))
  const b = toHexChannel(fg[2] * ratio + bg[2] * (1 - ratio))
  return `#${r}${g}${b}`
}

/** 计算 WCAG 2.1 相对亮度（供单元测试校验 12 组配对对比度 ≥4.5:1）。 */
export function relativeLuminance(hex: string): number {
  const rgb = parseHexColor(hex)
  if (!rgb) return 0
  const [r, g, b] = rgb.map((c) => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

export function wcagContrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex)
  const l2 = relativeLuminance(bgHex)
  const hi = Math.max(l1, l2)
  const lo = Math.min(l1, l2)
  return (hi + 0.05) / (lo + 0.05)
}

function readCssHexVar(style: CSSStyleDeclaration | null, name: string, fallback: string): string {
  if (!style) return fallback
  const value = style.getPropertyValue(name).trim()
  if (HEX_COLOR_RE.test(value)) return value.toUpperCase()
  return fallback
}

export function detectHighlightTheme(): HighlightThemeMode {
  if (typeof document !== 'undefined') {
    return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark'
  }
  return 'dark'
}

/** 从 `tokens.css` 变量运行时解析当前主题 6 档 `#RRGGBB` 语义混色。 */
export function resolveHighlightPalette(
  theme: HighlightThemeMode = detectHighlightTheme(),
): Record<HighlightPreset, HighlightColorPair> {
  const fallback = VERIFIED_HIGHLIGHT_PALETTE[theme]
  const style =
    typeof document !== 'undefined' && typeof getComputedStyle === 'function'
      ? getComputedStyle(document.documentElement)
      : null

  const bg = readCssHexVar(style, '--bg', theme === 'light' ? '#F2F4F1' : '#161C19')
  const line = readCssHexVar(style, '--line', theme === 'light' ? '#B4C0B4' : '#35413A')
  const sel = readCssHexVar(style, '--sel', theme === 'light' ? '#D5DFD3' : '#26312A')
  const cell = readCssHexVar(style, '--cell', theme === 'light' ? '#DFE5DE' : '#242E28')
  const text = readCssHexVar(style, '--text', fallback.info.fg)
  const greenText = readCssHexVar(style, '--green-text', fallback.success.fg)
  const warn = readCssHexVar(style, '--warn', fallback.warning.fg)
  const dangerText = readCssHexVar(style, '--danger-text', fallback.danger.fg)
  const onAccent = readCssHexVar(style, '--on-accent', fallback.accent.fg)
  const accentStrong = readCssHexVar(style, '--accent-strong', fallback.accent.bg)
  const dimStrong = readCssHexVar(style, '--dim-strong', fallback.muted.fg)

  if (theme === 'dark') {
    return {
      info: { fg: text, bg: mixHexColors(line, 0.7, bg) },
      success: { fg: greenText, bg: mixHexColors(greenText, 0.14, bg) },
      warning: { fg: warn, bg: mixHexColors(warn, 0.12, bg) },
      danger: { fg: dangerText, bg: mixHexColors(dangerText, 0.14, bg) },
      accent: { fg: onAccent, bg: accentStrong },
      muted: { fg: dimStrong, bg: cell },
    }
  }

  return {
    info: { fg: text, bg: sel },
    success: { fg: greenText, bg: mixHexColors(greenText, 0.12, bg) },
    warning: { fg: warn, bg: mixHexColors(warn, 0.12, bg) },
    danger: { fg: dangerText, bg: mixHexColors(dangerText, 0.1, bg) },
    accent: { fg: onAccent, bg: accentStrong },
    muted: { fg: dimStrong, bg: cell },
  }
}

export function resolvePresetColors(
  preset: HighlightPreset,
  theme?: HighlightThemeMode,
): HighlightColorPair {
  const palette = resolveHighlightPalette(theme)
  return HIGHLIGHT_PRESETS.includes(preset) ? palette[preset] : palette.info
}

export interface BufferCellLike {
  getWidth(): number
  getChars(): string
}

export interface BufferLineLikeForHighlight {
  readonly length: number
  getCell(x: number): BufferCellLike | undefined
}

export interface CodepointCellMap {
  readonly text: string
  readonly cpStartCol: readonly number[]
  readonly cpEndCol: readonly number[]
}

/**
 * 通过 `IBufferLine.getCell(col)`（`cell.getWidth()` 累积）构建
 * `codepointIndex -> [startCol, endCol]` 精确映射，正确处理全角中文（2 列）
 * 与 emoji surrogate pair。
 */
export function buildCodepointCellMap(
  line: BufferLineLikeForHighlight,
  maxCols: number = HIGHLIGHT_MAX_COLS,
): CodepointCellMap {
  const limit = Math.min(Math.max(0, line.length), maxCols)
  let text = ''
  const cpStartCol: number[] = []
  const cpEndCol: number[] = []

  for (let col = 0; col < limit; col++) {
    const cell = line.getCell(col)
    if (!cell) continue
    const width = cell.getWidth()
    // 宽字符占位尾列（width === 0）跳过，避免重复计数。
    if (width === 0) continue
    const raw = cell.getChars()
    const chars = raw.length === 0 ? ' ' : raw
    const cellEnd = col + width
    for (const cp of chars) {
      text += cp
      cpStartCol.push(col)
      cpEndCol.push(cellEnd)
    }
  }

  return { text, cpStartCol, cpEndCol }
}

export interface DecorationLike {
  dispose(): void
}

export interface MarkerLike {
  readonly line: number
  dispose(): void
}

export interface DecorationOptionsLike {
  marker: MarkerLike
  x: number
  width: number
  backgroundColor: string
  foregroundColor: string
  layer: 'bottom' | 'top'
}

export interface TerminalLikeForHighlight {
  readonly rows: number
  readonly buffer: {
    readonly active: {
      readonly type: string
      readonly viewportY: number
      readonly baseY: number
      readonly cursorY: number
      readonly length: number
      getLine(y: number): BufferLineLikeForHighlight | undefined
    }
  }
  registerMarker(cursorYOffset?: number): MarkerLike | undefined
  registerDecoration(options: DecorationOptionsLike): DecorationLike | undefined
}

export interface ComputedHighlightSpan {
  readonly absLine: number
  readonly x: number
  readonly width: number
  readonly fg: string
  readonly bg: string
}

/** 计算当前可见视口的全部高亮装饰区间（纯函数，便于精准单测）。 */
export function computeVisibleHighlights(
  term: TerminalLikeForHighlight,
  rules: readonly HighlightRule[],
  palette: Record<HighlightPreset, HighlightColorPair>,
): ComputedHighlightSpan[] {
  if (term.buffer.active.type !== 'normal') return []
  const activeRules = rules.filter((r) => r.enabled && r.pattern.length > 0)
  if (activeRules.length === 0) return []

  const buf = term.buffer.active
  const startY = Math.max(0, buf.viewportY)
  const visibleRows = Math.min(Math.max(0, term.rows), HIGHLIGHT_MAX_VISIBLE_ROWS)
  const endY = Math.min(buf.length, startY + visibleRows)
  const budget: OpsBudget = { remaining: MAX_OPS_PER_FRAME }
  const spans: ComputedHighlightSpan[] = []

  for (let y = startY; y < endY; y++) {
    if (spans.length >= HIGHLIGHT_MAX_DECORATIONS || budget.remaining <= 0) break
    const line = buf.getLine(y)
    if (!line) continue
    const map = buildCodepointCellMap(line, HIGHLIGHT_MAX_COLS)
    if (map.text.length === 0) continue

    for (const rule of activeRules) {
      if (spans.length >= HIGHLIGHT_MAX_DECORATIONS || budget.remaining <= 0) break
      const hits = findHighlightMatches(map.text, rule, MAX_HITS_PER_RULE_PER_LINE, budget)
      if (hits.length === 0) continue
      const colors = palette[rule.preset] ?? palette.info

      for (const [startCp, endCp] of hits) {
        if (spans.length >= HIGHLIGHT_MAX_DECORATIONS) break
        if (startCp < 0 || endCp <= startCp || endCp > map.cpEndCol.length) continue
        const x = map.cpStartCol[startCp]
        const width = map.cpEndCol[endCp - 1] - x
        if (width <= 0) continue
        spans.push({
          absLine: y,
          x,
          width,
          fg: colors.fg,
          bg: colors.bg,
        })
      }
    }
  }

  return spans
}

/** 托管单个 xterm 实例的高亮装饰生命周期（100ms 节流 + 主题热更新）。 */
export class HighlightRenderer {
  private readonly term: TerminalLikeForHighlight
  private rules: readonly HighlightRule[] = []
  private palette: Record<HighlightPreset, HighlightColorPair>
  private activeHandles: Array<{ decoration: DecorationLike; marker: MarkerLike }> = []
  private timer: ReturnType<typeof setTimeout> | null = null
  private disposed = false
  private warnedDecorationError = false

  constructor(term: TerminalLikeForHighlight, initialTheme?: HighlightThemeMode) {
    this.term = term
    this.palette = resolveHighlightPalette(initialTheme)
  }

  setRules(rules: readonly HighlightRule[]): void {
    this.rules = rules
    this.renderNow()
  }

  refreshTheme(theme?: HighlightThemeMode): void {
    this.palette = resolveHighlightPalette(theme)
    this.renderNow()
  }

  scheduleRender(): void {
    if (this.disposed || this.timer !== null) return
    this.timer = setTimeout(() => {
      this.timer = null
      if (!this.disposed) {
        this.renderNow()
      }
    }, HIGHLIGHT_THROTTLE_MS)
  }

  renderNow(): void {
    if (this.disposed) return
    this.clearDecorations()
    // C-5：alt buffer 守卫，切入 vim/tmux/less 时不绘制任何装饰。
    if (this.term.buffer.active.type !== 'normal') return
    if (typeof this.term.registerDecoration !== 'function') return
    if (typeof this.term.registerMarker !== 'function') return

    const spans = computeVisibleHighlights(this.term, this.rules, this.palette)
    const buf = this.term.buffer.active
    const cursorAbs = buf.baseY + buf.cursorY

    for (const span of spans) {
      const offset = span.absLine - cursorAbs
      let marker: MarkerLike | undefined
      try {
        marker = this.term.registerMarker(offset)
      } catch {
        continue
      }
      if (!marker) continue
      try {
        const decoration = this.term.registerDecoration({
          marker,
          x: span.x,
          width: span.width,
          backgroundColor: span.bg,
          foregroundColor: span.fg,
          layer: 'bottom',
        })
        if (decoration) {
          this.activeHandles.push({ decoration, marker })
        } else {
          marker.dispose()
        }
      } catch (error) {
        marker.dispose()
        if (!this.warnedDecorationError) {
          this.warnedDecorationError = true
          console.warn('[highlightRenderer] registerDecoration failed:', error)
        }
      }
    }
  }

  clearDecorations(): void {
    for (const handle of this.activeHandles) {
      try {
        handle.decoration.dispose()
      } catch {
        // 安全忽略。
      }
      try {
        handle.marker.dispose()
      } catch {
        // 安全忽略。
      }
    }
    this.activeHandles = []
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.clearDecorations()
  }
}
