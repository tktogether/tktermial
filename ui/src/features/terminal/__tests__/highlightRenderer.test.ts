import { describe, expect, it, vi } from 'vitest'
import {
  HighlightRenderer,
  VERIFIED_HIGHLIGHT_PALETTE,
  buildCodepointCellMap,
  computeVisibleHighlights,
  mixHexColors,
  resolveHighlightPalette,
  wcagContrastRatio,
  type BufferLineLikeForHighlight,
  type TerminalLikeForHighlight,
} from '../highlightRenderer'
import { HIGHLIGHT_PRESETS, type HighlightRule } from '../highlightMatcher'

function makeCellLine(cells: Array<{ ch: string; width: number }>): BufferLineLikeForHighlight {
  return {
    length: cells.length,
    getCell: (col: number) => {
      const cell = cells[col]
      if (!cell) return undefined
      return {
        getWidth: () => cell.width,
        getChars: () => cell.ch,
      }
    },
  }
}

/** 模拟 xterm buffer cell 数组：宽字符占位 2 列（后跟 width=0 尾列）。 */
function lineFromVisual(tokens: Array<[string, number]>): BufferLineLikeForHighlight {
  const cells: Array<{ ch: string; width: number }> = []
  for (const [ch, width] of tokens) {
    cells.push({ ch, width })
    if (width === 2) {
      cells.push({ ch: '', width: 0 })
    }
  }
  return makeCellLine(cells)
}

function makeMockTerm(
  lines: BufferLineLikeForHighlight[],
  bufferType: 'normal' | 'alternate' = 'normal',
) {
  let activeType = bufferType
  const decorations: Array<{ options: Record<string, unknown>; dispose: ReturnType<typeof vi.fn> }> = []
  const markers: Array<{ line: number; dispose: ReturnType<typeof vi.fn> }> = []

  const term: TerminalLikeForHighlight = {
    rows: lines.length || 24,
    buffer: {
      active: {
        get type() {
          return activeType
        },
        viewportY: 0,
        baseY: 0,
        cursorY: 0,
        length: lines.length,
        getLine: (y: number) => lines[y],
      },
    },
    registerMarker: vi.fn((offset = 0) => {
      const m = { line: offset, dispose: vi.fn() }
      markers.push(m)
      return m
    }),
    registerDecoration: vi.fn((options) => {
      const d = { options: options as unknown as Record<string, unknown>, dispose: vi.fn() }
      decorations.push(d)
      return d
    }),
  }

  return {
    term,
    decorations,
    markers,
    setBufferType: (next: 'normal' | 'alternate') => {
      activeType = next
    },
  }
}

describe('highlightRenderer', () => {
  it('12 组语义混色 #RRGGBB 精确匹配并全部满足 WCAG 2.1 ≥4.5:1', () => {
    expect(mixHexColors('#35413A', 0.7, '#161C19')).toBe('#2C3630')
    expect(mixHexColors('#63B57F', 0.14, '#161C19')).toBe('#213127')
    expect(mixHexColors('#B98A3C', 0.12, '#161C19')).toBe('#2A291D')
    expect(mixHexColors('#E07A87', 0.14, '#161C19')).toBe('#322928')
    expect(mixHexColors('#1F6B44', 0.12, '#F2F4F1')).toBe('#D9E4DC')
    expect(mixHexColors('#7A5A1A', 0.12, '#F2F4F1')).toBe('#E4E2D7')
    expect(mixHexColors('#9C3342', 0.1, '#F2F4F1')).toBe('#E9E1E0')

    for (const theme of ['dark', 'light'] as const) {
      const palette = VERIFIED_HIGHLIGHT_PALETTE[theme]
      for (const preset of HIGHLIGHT_PRESETS) {
        const pair = palette[preset]
        expect(pair.fg).toMatch(/^#[0-9A-F]{6}$/)
        expect(pair.bg).toMatch(/^#[0-9A-F]{6}$/)
        expect(wcagContrastRatio(pair.fg, pair.bg)).toBeGreaterThanOrEqual(4.5)
      }
    }
  })

  it('中文全角 2 列与 emoji surrogate pair 精确映射到 cellX / width', () => {
    const line = lineFromVisual([
      ['中', 2],
      ['文', 2],
      ['E', 1],
      ['R', 1],
      ['R', 1],
      ['O', 1],
      ['R', 1],
      ['测', 2],
      ['试', 2],
    ])
    const map = buildCodepointCellMap(line)
    expect(map.text).toBe('中文ERROR测试')
    // '中' -> col 0..2, '文' -> col 2..4, 'E' -> col 4..5, 'R' -> col 8..9
    expect(map.cpStartCol[2]).toBe(4)
    expect(map.cpEndCol[6]).toBe(9)

    const emojiLine = lineFromVisual([
      ['🚀', 2],
      ['W', 1],
      ['A', 1],
      ['R', 1],
      ['N', 1],
    ])
    const ruleError: HighlightRule = {
      id: '1',
      name: 'err',
      pattern: 'ERROR',
      match_mode: 'literal',
      preset: 'danger',
      case_sensitive: true,
      enabled: true,
    }
    const ruleWarn: HighlightRule = {
      id: '2',
      name: 'warn',
      pattern: 'WARN',
      match_mode: 'literal',
      preset: 'warning',
      case_sensitive: true,
      enabled: true,
    }
    const mock = makeMockTerm([line, emojiLine])
    const spans = computeVisibleHighlights(
      mock.term,
      [ruleError, ruleWarn],
      VERIFIED_HIGHLIGHT_PALETTE.dark,
    )
    expect(spans).toEqual([
      { absLine: 0, x: 4, width: 5, fg: '#E07A87', bg: '#322928' },
      { absLine: 1, x: 2, width: 4, fg: '#B98A3C', bg: '#2A291D' },
    ])
  })

  it('alt buffer 守卫：切入 alternate 清空装饰，回 normal 恢复', () => {
    const line = lineFromVisual([
      ['E', 1],
      ['R', 1],
      ['R', 1],
    ])
    const mock = makeMockTerm([line], 'normal')
    const renderer = new HighlightRenderer(mock.term, 'dark')
    renderer.setRules([
      {
        id: '1',
        name: 'err',
        pattern: 'ERR',
        match_mode: 'literal',
        preset: 'danger',
        case_sensitive: true,
        enabled: true,
      },
    ])
    expect(mock.decorations).toHaveLength(1)
    expect(mock.decorations[0].options.layer).toBe('bottom')

    mock.setBufferType('alternate')
    renderer.renderNow()
    expect(mock.decorations[0].dispose).toHaveBeenCalledTimes(1)
    expect(mock.decorations).toHaveLength(1)

    mock.setBufferType('normal')
    renderer.renderNow()
    expect(mock.decorations).toHaveLength(2)
    renderer.dispose()
  })

  it('主题切换热更新为对应 #RRGGBB（绝不含 var/rgba）', () => {
    const line = lineFromVisual([
      ['E', 1],
      ['R', 1],
      ['R', 1],
    ])
    const mock = makeMockTerm([line], 'normal')
    const renderer = new HighlightRenderer(mock.term, 'dark')
    renderer.setRules([
      {
        id: '1',
        name: 'err',
        pattern: 'ERR',
        match_mode: 'literal',
        preset: 'danger',
        case_sensitive: true,
        enabled: true,
      },
    ])
    expect(mock.decorations[0].options.foregroundColor).toBe('#E07A87')
    expect(mock.decorations[0].options.backgroundColor).toBe('#322928')

    renderer.refreshTheme('light')
    expect(mock.decorations[1].options.foregroundColor).toBe('#9C3342')
    expect(mock.decorations[1].options.backgroundColor).toBe('#E9E1E0')
    expect(resolveHighlightPalette('light').accent.bg).toBe('#DA8662')
    renderer.dispose()
  })
})
