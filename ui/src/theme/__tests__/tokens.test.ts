/// <reference types="node" />
// 本文件需要 node:fs 读盘（vitest 默认把 CSS import 打桩为空模块），
// 经三斜线引用仅本文件引入 node 类型，不改 tsconfig 的 types 白名单。

//! Task 13 主题系统测试（TDD 先行，brief Step 1）：
//! - tokens.css：`:root` 暴露 design-spec §4 全部变量（暗色默认值）；
//!   浅色覆盖块 key 集合与暗色一致，文字配对满足 §11 ≥4.5:1（本文件内置
//!   WCAG 2.x 计算，防止后续改值时回退）；
//! - ThemeProvider：默认 `data-theme="dark"`；切换即改 documentElement 并
//!   持久化（localStorage tk-theme）；启动恢复持久化值，非法值回退暗色；
//! - 终端 theme 项跟随：xterm theme 不支持 var()，运行时经 getComputedStyle
//!   读取 CSS 变量（terminalThemeFromStyle 映射 + 切换即时生效 §8）。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import React from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { THEME_STORAGE_KEY, TERMINAL_ANSI_DARK, TERMINAL_ANSI_LIGHT, terminalThemeFromStyle, useTheme } from '../theme-utils'
import ThemeProvider from '../ThemeProvider'
import TerminalView from '../../features/terminal/TerminalView'
import '../../i18n'

// —— tokens.css 解析（剥离注释后按选择器取块） ——

const TOKENS_CSS = readFileSync(
  join(import.meta.dirname, '..', '..', 'styles', 'tokens.css'),
  'utf-8',
).replace(/\/\*[\s\S]*?\*\//g, '')

function parseBlockVars(css: string, selector: string): Record<string, string> {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))
  if (match === null) throw new Error(`tokens.css 缺少 ${selector} 块`)
  const vars: Record<string, string> = {}
  for (const m of match[1].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
    vars[m[1]] = m[2].trim()
  }
  return vars
}

const darkVars = parseBlockVars(TOKENS_CSS, ':root')
const lightVars = parseBlockVars(TOKENS_CSS, '[data-theme="light"]')

// design-spec §4 暗色全表（值逐字取自规范；--on-accent 见 b0b759f 勘误裁定）。
const SPEC_DARK: Record<string, string> = {
  '--bg': '#161C19',
  '--panel': '#1E2622',
  '--cell': '#242E28',
  '--sel': '#26312A',
  '--line': '#35413A',
  '--accent': '#C75B2E',
  '--accent-strong': '#A8481F',
  '--on-accent': '#F2F4F1',
  '--green': '#529E6E',
  '--green-text': '#63B57F',
  '--warn': '#B98A3C',
  '--danger': '#B03A4A',
  '--text': '#CBD3CB',
  '--dim': '#8A948B',
  '--dim-strong': '#97A29A',
  '--disabled': '#4C574F',
}

// design-spec §4 浅色映射给定值（晒图白；accent-strong #DA8662 与 on-accent
// 亦为 spec 订正后的给定值）。
const SPEC_LIGHT_GIVEN: Record<string, string> = {
  '--bg': '#F2F4F1',
  '--panel': '#E9EDE8',
  '--cell': '#DFE5DE',
  '--sel': '#D5DFD3',
  '--line': '#B4C0B4',
  '--accent': '#C75B2E',
  '--accent-strong': '#DA8662',
  '--on-accent': '#1F2924',
  '--text': '#1F2924',
  '--dim': '#55604F',
}

// —— WCAG 2.x 相对亮度与对比度（测试内置，防回退） ——

function channel(c8: number): number {
  const c = c8 / 255
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
}

function luminance(hex: string): number {
  const h = hex.replace('#', '')
  return (
    0.2126 * channel(parseInt(h.slice(0, 2), 16)) +
    0.7152 * channel(parseInt(h.slice(2, 4), 16)) +
    0.0722 * channel(parseInt(h.slice(4, 6), 16))
  )
}

function contrast(a: string, b: string): number {
  const l1 = luminance(a)
  const l2 = luminance(b)
  const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1]
  return (hi + 0.05) / (lo + 0.05)
}

function expectContrastAtLeast(fg: string, bg: string, min: number, label: string): void {
  const ratio = contrast(fg, bg)
  expect(ratio, `${label} ${fg} 对 ${bg}`).toBeGreaterThanOrEqual(min)
}

/** 两 #RRGGBB 按 sRGB 通道加权混合（与 CSS color-mix(in srgb) 同口径）：
 * base 占 weight，另一色占 1 - weight；供禁用面等混合 token 现场计算。 */
function mixHex(base: string, other: string, weight: number): string {
  const parse = (hex: string): number[] => {
    const h = hex.replace('#', '')
    return [0, 2, 4].map((start) => parseInt(h.slice(start, start + 2), 16))
  }
  const a = parse(base)
  const b = parse(other)
  const hex = [0, 1, 2]
    .map((i) =>
      Math.round(a[i] * weight + b[i] * (1 - weight))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')
  return `#${hex.toUpperCase()}`
}

// —— 终端主题跟随的测试基建 ——

const { terminalInstances } = vi.hoisted(() => ({
  terminalInstances: [] as Array<{ options: Record<string, unknown> }>,
}))

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => undefined) }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => undefined) }))
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    options: Record<string, unknown>
    constructor(opts: { theme?: unknown } | undefined) {
      this.options = { theme: opts?.theme }
      terminalInstances.push(this)
    }
    loadAddon = vi.fn()
    open = vi.fn()
    write = vi.fn()
    onData = vi.fn(() => ({ dispose: vi.fn() }))
    onResize = vi.fn(() => ({ dispose: vi.fn() }))
    // Round 4 复制粘贴键路由桩（防未定义调用）。
    attachCustomKeyEventHandler = vi.fn()
    hasSelection = vi.fn().mockReturnValue(false)
    getSelection = vi.fn().mockReturnValue('')
    clearSelection = vi.fn()
    dispose = vi.fn()
  },
}))
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit = vi.fn()
    dispose = vi.fn()
  },
}))

/** jsdom 不解析 CSS 变量：getComputedStyle 按当前 data-theme 返回受控值，
 * 断言终端拿到的正是 tokens.css 里对应主题的 token 值。（文件级生效：
 * vitest 按文件隔离环境，无需恢复。） */
vi.spyOn(window, 'getComputedStyle').mockImplementation(() => {
  const theme = document.documentElement.getAttribute('data-theme')
  const source = theme === 'light' ? lightVars : darkVars
  return {
    getPropertyValue: (name: string) => source[name] ?? '',
  } as unknown as CSSStyleDeclaration
})

/** 主题探针：渲染当前主题值 + 切换按钮（避免在 .ts 文件里写 JSX）。 */
function ThemeProbe(): React.ReactElement {
  const { theme, setTheme } = useTheme()
  return React.createElement(
    'button',
    {
      'data-testid': 'theme-toggle',
      onClick: () => setTheme(theme === 'dark' ? 'light' : 'dark'),
    },
    theme,
  )
}

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    } as unknown as typeof ResizeObserver
  }
})

beforeEach(() => {
  terminalInstances.length = 0
  window.localStorage.clear()
  document.documentElement.removeAttribute('data-theme')
})

afterEach(() => {
  cleanup()
  document.documentElement.removeAttribute('data-theme')
})

// ===== tokens.css =====

describe('tokens.css（design-spec §4）', () => {
  it(':root 暴露 §4 全部变量，暗色值逐字一致', () => {
    for (const [name, value] of Object.entries(SPEC_DARK)) {
      expect(darkVars[name], name).toBeDefined()
      expect(darkVars[name].toUpperCase(), name).toBe(value.toUpperCase())
    }
  })

  it(':root 为默认暗色（color-scheme: dark）', () => {
    expect(TOKENS_CSS).toMatch(/:root\s*\{[^}]*color-scheme:\s*dark/)
  })

  it('浅色覆盖块 key 集合与暗色一致', () => {
    expect(Object.keys(lightVars).sort()).toEqual(Object.keys(darkVars).sort())
  })

  it('浅色覆盖块采用 spec 给定值（晒图白）', () => {
    for (const [name, value] of Object.entries(SPEC_LIGHT_GIVEN)) {
      expect(lightVars[name], name).toBeDefined()
      expect(lightVars[name].toUpperCase(), name).toBe(value.toUpperCase())
    }
  })

  it('浅色文字配对 ≥4.5:1（§11 对比度规则）', () => {
    const text = lightVars['--text']
    expectContrastAtLeast(text, lightVars['--bg'], 4.5, 'text/bg')
    expectContrastAtLeast(text, lightVars['--panel'], 4.5, 'text/panel')
    expectContrastAtLeast(text, lightVars['--cell'], 4.5, 'text/cell')
    expectContrastAtLeast(text, lightVars['--sel'], 4.5, 'text/sel')
    expectContrastAtLeast(lightVars['--dim'], lightVars['--bg'], 4.5, 'dim/bg')
    expectContrastAtLeast(lightVars['--dim'], lightVars['--panel'], 4.5, 'dim/panel')
    expectContrastAtLeast(lightVars['--dim-strong'], lightVars['--cell'], 4.5, 'dim-strong/cell')
    expectContrastAtLeast(lightVars['--green-text'], lightVars['--cell'], 4.5, 'green-text/cell')
    expectContrastAtLeast(lightVars['--warn'], lightVars['--cell'], 4.5, 'warn/cell')
    expectContrastAtLeast(lightVars['--danger'], lightVars['--cell'], 4.5, 'danger/cell')
    // §11 抽测项：按钮文字（--on-accent）对 accent-strong 面 ≥4.5:1
    // （b0b759f 勘误裁定：暗 5.2 / 浅 5.4，两主题断言）。
    expectContrastAtLeast(lightVars['--on-accent'], lightVars['--accent-strong'], 4.5, 'on-accent/accent-strong(light 按钮)')
  })

  it('审计新增 token：两主题均存在且 light 关键配对达标', () => {
    for (const name of [
      '--line-strong',
      '--disabled-text',
      '--disabled-surface',
      '--focus-ring',
      '--placeholder',
      '--note-text',
    ]) {
      expect(darkVars[name], `dark ${name}`).toBeDefined()
      expect(lightVars[name], `light ${name}`).toBeDefined()
    }

    // 交互边界（非文字）：≥3:1，四种底色均覆盖。
    for (const bg of ['--bg', '--panel', '--cell', '--sel'] as const) {
      expectContrastAtLeast(lightVars['--line-strong'], lightVars[bg], 3, `line-strong/${bg}(light)`)
    }
    // 禁用文字：审计期望 ≥3.5:1（禁用态豁免 4.5）。
    for (const bg of ['--bg', '--panel', '--cell', '--sel'] as const) {
      expectContrastAtLeast(lightVars['--disabled-text'], lightVars[bg], 3.5, `disabled-text/${bg}(light)`)
    }
    // 焦点描边：按普通文本 4.5:1 锁定，四种底色均覆盖（B2-A T1 R-7；
    // 旧值对 sel 仅 4.49，不得回退到 4.4 下限）。
    for (const bg of ['--bg', '--panel', '--cell', '--sel'] as const) {
      expectContrastAtLeast(lightVars['--focus-ring'], lightVars[bg], 4.5, `focus-ring/${bg}(light)`)
    }
    // 占位文字按普通文本 4.5:1。
    for (const bg of ['--bg', '--panel', '--cell', '--sel'] as const) {
      expectContrastAtLeast(lightVars['--placeholder'], lightVars[bg], 4.5, `placeholder/${bg}(light)`)
    }
    // 说明/状态文字：比 dim-strong 更清晰（审计要求 ≥8:1 于 cell）。
    for (const bg of ['--bg', '--panel', '--cell', '--sel'] as const) {
      expectContrastAtLeast(lightVars['--note-text'], lightVars[bg], 7.5, `note-text/${bg}(light)`)
    }
    expectContrastAtLeast(lightVars['--note-text'], lightVars['--cell'], 8, 'note-text/cell(light ≥8)')
    // 浅色禁用面为 --line 与 --cell 的 26% 混合（与设置页已验收值一致），
    // 测试内按同一权重现场计算混合面（不写死结果字面量），再断言禁用文字
    // 对实际混合面 ≥3.5:1。
    expect(lightVars['--disabled-surface']).toContain('color-mix(in srgb, var(--line) 26%, var(--cell))')
    const disabledSurface = mixHex(lightVars['--line'], lightVars['--cell'], 0.26)
    expectContrastAtLeast(lightVars['--disabled-text'], disabledSurface, 3.5, 'disabled-text/disabled-surface(light)')
  })

  it('审计新增 token：暗色映射可读且不降低既有观感', () => {
    expect(darkVars['--line-strong']).toBe('#6F7B6F')
    expect(darkVars['--focus-ring']).toBe('var(--accent)')
    expect(darkVars['--placeholder']).toBe('var(--dim-strong)')
    expect(darkVars['--note-text']).toBe('var(--dim-strong)')
    // 交互边界（非文字）在四种底色上 ≥3:1；不把 --line-strong 退化为 --line。
    for (const bg of ['--bg', '--panel', '--cell', '--sel'] as const) {
      expectContrastAtLeast(darkVars['--line-strong'], darkVars[bg], 3, `line-strong/${bg}(dark)`)
    }
    // 禁用文字对 panel/cell ≥4:1、sel ≥4.2；禁用面与前景 ≥3.5:1。
    for (const bg of ['--panel', '--cell'] as const) {
      expectContrastAtLeast(darkVars['--disabled-text'], darkVars[bg], 4, `disabled-text/${bg}(dark)`)
    }
    expectContrastAtLeast(darkVars['--disabled-text'], darkVars['--sel'], 4.2, 'disabled-text/sel(dark)')
    expectContrastAtLeast(darkVars['--disabled-text'], '#2B352F', 3.5, 'disabled-text/disabled-surface(dark)')
    // 焦点描边对 cell/sel ≥3:1（非文字焦点指示）。
    for (const bg of ['--cell', '--sel'] as const) {
      expectContrastAtLeast(darkVars['--accent'], darkVars[bg], 3, `focus-ring/${bg}(dark)`)
    }
    // 占位与说明文字按普通文本 4.5:1（四种底色）。
    for (const bg of ['--bg', '--panel', '--cell', '--sel'] as const) {
      // 两 token 在暗色都映射到 --dim-strong，按解析后的字面值计算。
      expectContrastAtLeast(darkVars['--dim-strong'], darkVars[bg], 4.5, `placeholder/${bg}(dark)`)
      expectContrastAtLeast(darkVars['--dim-strong'], darkVars[bg], 4.5, `note-text/${bg}(dark)`)
    }
  })

  it('暗色按钮文字（--on-accent）对 accent-strong ≥4.5:1（§11，b0b759f 勘误后）', () => {
    expectContrastAtLeast(darkVars['--on-accent'], darkVars['--accent-strong'], 4.5, 'on-accent/accent-strong(dark 按钮)')
  })

  it('浅色 --accent 仅作图形，对底色 ≥3:1（非文字）', () => {
    expectContrastAtLeast(lightVars['--accent'], lightVars['--bg'], 3, 'accent/bg')
    expectContrastAtLeast(lightVars['--accent'], lightVars['--cell'], 3, 'accent/cell')
  })

  it('暗色关键配对复核（green-text、dim-strong 对 cell ≥4.5:1）', () => {
    expectContrastAtLeast(darkVars['--green-text'], darkVars['--cell'], 4.5, 'green-text/cell(dark)')
    expectContrastAtLeast(darkVars['--dim-strong'], darkVars['--cell'], 4.5, 'dim-strong/cell(dark)')
  })

  it('F2 Task 2 I2：--danger-text 对 panel/cell/sel ≥4.5:1（两主题）', () => {
    for (const [theme, vars] of [
      ['dark', darkVars],
      ['light', lightVars],
    ] as const) {
      const value = vars['--danger-text']
      expect(value, `${theme} --danger-text`).toBeDefined()
      expectContrastAtLeast(value, vars['--panel'], 4.5, `danger-text/panel(${theme})`)
      expectContrastAtLeast(value, vars['--cell'], 4.5, `danger-text/cell(${theme})`)
      expectContrastAtLeast(value, vars['--sel'], 4.5, `danger-text/sel(${theme})`)
    }
  })

  it('Round 10 I：浅色状态点图形（--green）对 cell ≥3:1（非文字阈值）', () => {
    expectContrastAtLeast(lightVars['--green'], lightVars['--cell'], 3, 'green/cell(light 状态点)')
    expectContrastAtLeast(lightVars['--warn'], lightVars['--cell'], 3, 'warn/cell(light 状态点)')
  })

  it('Round 10 I：主按钮 hover/active 档 on-accent 对底色 ≥4.5:1（两主题）', () => {
    expectContrastAtLeast(darkVars['--on-accent'], darkVars['--accent-strong-hover'], 4.5, 'on-accent/accent-hover(dark)')
    expectContrastAtLeast(darkVars['--on-accent'], darkVars['--accent-strong-active'], 4.5, 'on-accent/accent-active(dark)')
    expectContrastAtLeast(lightVars['--on-accent'], lightVars['--accent-strong-hover'], 4.5, 'on-accent/accent-hover(light)')
    expectContrastAtLeast(lightVars['--on-accent'], lightVars['--accent-strong-active'], 4.5, 'on-accent/accent-active(light)')
  })

  it('Track B C-4：实测延迟徽标三档对比度（暗色 --warn 图形 ≥3.0，文字 token 四底色 ≥4.5）', () => {
    const surfaces = ['--bg', '--panel', '--cell', '--sel'] as const
    for (const bg of surfaces) {
      // 暗色 .latency-warn 指示点与边框：--warn 对四底色（含最严 --sel）须 ≥3.0:1。
      expectContrastAtLeast(darkVars['--warn'], darkVars[bg], 3.0, `dark warn/${bg}(图形/边框)`)
      // 暗/浅文字色：--text、--green-text、--danger-text 对四底色均须 ≥4.5:1。
      expectContrastAtLeast(darkVars['--text'], darkVars[bg], 4.5, `dark text/${bg}`)
      expectContrastAtLeast(darkVars['--green-text'], darkVars[bg], 4.5, `dark green-text/${bg}`)
      expectContrastAtLeast(darkVars['--danger-text'], darkVars[bg], 4.5, `dark danger-text/${bg}`)
      expectContrastAtLeast(lightVars['--text'], lightVars[bg], 4.5, `light text/${bg}`)
      expectContrastAtLeast(lightVars['--green-text'], lightVars[bg], 4.5, `light green-text/${bg}`)
      expectContrastAtLeast(lightVars['--danger-text'], lightVars[bg], 4.5, `light danger-text/${bg}`)
    }
    // components.css 延迟徽标与多选样式零硬编码 #xxx 且零 backdrop-filter。
    const componentsCss = readFileSync(
      join(import.meta.dirname, '..', '..', 'styles', 'components.css'),
      'utf-8',
    ).replace(/\/\*[\s\S]*?\*\//g, '')
    expect(componentsCss).not.toMatch(/backdrop-filter\s*:/)
    const latencySection = componentsCss.match(/\.latency-badge\s*\{[\s\S]*?\.latency-slow\s*\{[^}]*\}/)
    expect(latencySection).not.toBeNull()
    expect(latencySection![0]).not.toMatch(/#[0-9a-fA-F]{3,8}/)
    expect(latencySection![0]).toMatch(/\.latency-warn\s*\{[^}]*color:\s*var\(--text\)/)
    expect(latencySection![0]).toMatch(/\.latency-dot\s*\{[^}]*background:\s*var\(--warn\)/)
  })
})

// ===== 终端 ANSI 调色板（Round 3，机验锁定） =====

describe('终端 ANSI 调色板（16 色 × 常规/亮色，对终端底色）', () => {
  const ANSI_KEYS = [
    'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
    'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue',
    'brightMagenta', 'brightCyan', 'brightWhite',
  ] as const

  it('浅色调色板全部 32 色位对 --bg #F2F4F1 ≥4.5:1（PSReadLine 黄字可读根因修复）', () => {
    const bg = lightVars['--bg']
    expect(bg.toUpperCase()).toBe('#F2F4F1')
    for (const key of ANSI_KEYS) {
      const value = TERMINAL_ANSI_LIGHT[key]
      expect(value, `light ${key}`).toMatch(/^#[0-9A-Fa-f]{6}$/)
      expectContrastAtLeast(value, bg, 4.5, `light ansi ${key}/bg`)
    }
    // PSReadLine 重点色显式复核（Command=Yellow 最常用）。
    expectContrastAtLeast(TERMINAL_ANSI_LIGHT.yellow, bg, 4.5, 'light ansi yellow(PSReadLine Command)/bg')
    expectContrastAtLeast(TERMINAL_ANSI_LIGHT.brightYellow, bg, 4.5, 'light ansi brightYellow(PSReadLine bold Command)/bg')
    expectContrastAtLeast(TERMINAL_ANSI_LIGHT.cyan, bg, 4.5, 'light ansi cyan(PSReadLine String)/bg')
    expectContrastAtLeast(TERMINAL_ANSI_LIGHT.red, bg, 4.5, 'light ansi red/error/bg')
  })

  it('暗色调色板对 --bg #161C19 ≥3:1（black 豁免：深底黑前景不用于正文文本）', () => {
    const bg = darkVars['--bg']
    expect(bg.toUpperCase()).toBe('#161C19')
    for (const key of ANSI_KEYS) {
      if (key === 'black') continue // 豁免：theme-utils.ts 注释说明
      const value = TERMINAL_ANSI_DARK[key]
      expect(value, `dark ${key}`).toMatch(/^#[0-9A-Fa-f]{6}$/)
      expectContrastAtLeast(value, bg, 3, `dark ansi ${key}/bg`)
    }
  })

  it('两主题调色板键集合一致（16 色 × 2 档全量）', () => {
    expect(Object.keys(TERMINAL_ANSI_LIGHT).sort()).toEqual([...ANSI_KEYS].sort())
    expect(Object.keys(TERMINAL_ANSI_DARK).sort()).toEqual([...ANSI_KEYS].sort())
  })

  it('terminalThemeFromStyle 输出含 ANSI 调色板与选区底色（随主题切换）', () => {
    // 模拟浅色主题的 data-theme（getComputedStyle 桩按 data-theme 返回变量）。
    document.documentElement.setAttribute('data-theme', 'light')
    const light = terminalThemeFromStyle(window.getComputedStyle(document.documentElement))
    expect(light.background.toUpperCase()).toBe(lightVars['--bg'].toUpperCase())
    expect(light.selectionBackground.toUpperCase()).toBe(lightVars['--sel'].toUpperCase())
    expect(light.selectionInactiveBackground.toUpperCase()).toBe(lightVars['--cell'].toUpperCase())
    expect(light.yellow).toBe(TERMINAL_ANSI_LIGHT.yellow)
    expect(light.brightYellow).toBe(TERMINAL_ANSI_LIGHT.brightYellow)

    document.documentElement.setAttribute('data-theme', 'dark')
    const dark = terminalThemeFromStyle(window.getComputedStyle(document.documentElement))
    expect(dark.yellow).toBe(TERMINAL_ANSI_DARK.yellow)
    expect(dark.selectionBackground.toUpperCase()).toBe(darkVars['--sel'].toUpperCase())
    document.documentElement.removeAttribute('data-theme')
  })
})

// ===== ThemeProvider =====

describe('ThemeProvider', () => {
  it('默认 data-theme="dark" 且 applyTheme 不反写 localStorage', () => {
    render(React.createElement(ThemeProvider, null, React.createElement(ThemeProbe)))
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
    expect(screen.getByTestId('theme-toggle').textContent).toBe('dark')
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBeNull()
  })

  it('切换即改 documentElement 的 data-theme 且不反写 localStorage（§8 零动效即时生效）', () => {
    render(React.createElement(ThemeProvider, null, React.createElement(ThemeProbe)))
    fireEvent.click(screen.getByTestId('theme-toggle'))
    expect(document.documentElement.getAttribute('data-theme')).toBe('light')
    expect(screen.getByTestId('theme-toggle').textContent).toBe('light')
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBeNull()
    fireEvent.click(screen.getByTestId('theme-toggle'))
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBeNull()
  })

  it('启动恢复持久化主题', () => {
    window.localStorage.setItem(THEME_STORAGE_KEY, 'light')
    render(React.createElement(ThemeProvider, null, React.createElement(ThemeProbe)))
    expect(document.documentElement.getAttribute('data-theme')).toBe('light')
    expect(screen.getByTestId('theme-toggle').textContent).toBe('light')
  })

  it('非法存储值回退默认暗色', () => {
    window.localStorage.setItem(THEME_STORAGE_KEY, 'nuclear-pink')
    render(React.createElement(ThemeProvider, null, React.createElement(ThemeProbe)))
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
    expect(screen.getByTestId('theme-toggle').textContent).toBe('dark')
  })
})

// ===== 终端主题跟随 =====

describe('终端 theme 项跟随（xterm 不支持 var()，JS 读取）', () => {
  it('terminalThemeFromStyle 映射 --bg/--text 并去空白；缺失回退暗色字面量', () => {
    const style = {
      getPropertyValue: (name: string) => (name === '--bg' ? ' #F2F4F1 ' : name === '--text' ? '#1F2924' : ''),
    } as unknown as CSSStyleDeclaration
    expect(terminalThemeFromStyle(style)).toMatchObject({
      background: '#F2F4F1',
      foreground: '#1F2924',
      cursor: '#1F2924',
      cursorAccent: '#F2F4F1',
    })
    const empty = { getPropertyValue: () => '' } as unknown as CSSStyleDeclaration
    expect(terminalThemeFromStyle(empty)).toMatchObject({
      background: '#161C19',
      foreground: '#CBD3CB',
      cursor: '#CBD3CB',
      cursorAccent: '#161C19',
    })
  })

  it('xterm theme 项随主题切换即时更新（暗→浅取对应 token 值）', async () => {
    render(
      React.createElement(
        ThemeProvider,
        null,
        React.createElement('div', null, React.createElement(ThemeProbe), React.createElement(TerminalView, { sessionId: '1', onClose: () => undefined })),
      ),
    )
    const term = terminalInstances[0]
    expect(term).toBeDefined()
    // 初始（暗色）：终端 background/foreground = :root token 值。
    expect(term.options.theme).toMatchObject({ background: darkVars['--bg'], foreground: darkVars['--text'] })
    // 切浅色：终端 theme 项即时跟随（[data-theme="light"] token 值）。
    fireEvent.click(screen.getByTestId('theme-toggle'))
    await waitFor(() => {
      expect(term.options.theme).toMatchObject({ background: lightVars['--bg'], foreground: lightVars['--text'] })
    })
  })
})
