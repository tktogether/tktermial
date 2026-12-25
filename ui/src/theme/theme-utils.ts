//! 主题系统助手（非组件模块）：Context/hook、旧版 `localStorage` 只读回退读取、
//! documentElement 应用、xterm 终端主题解析。与 ThemeProvider.tsx（组件文件）分离——
//! react-refresh only-export-components 要求组件文件只导出组件
//! （评审 Important 2；oxlint 对 use* hook 导出同样报警，故 useTheme 亦在
//! 本模块，评审"留在组件文件"的表述按其"回到基线 1 条"的验证目标修正）。
//!
//! Phase 1a 规范存储切换：权威源为 Rust `settings.json`（经 `settings_patch` 写入）。
//! `applyTheme` 仅更新 `<html data-theme>`，**不再**向 `localStorage['tk-theme']` 反写
//! （保留原旧键值供回滚与一次性幂等迁移）。
//!
//! xterm 适配说明：xterm 的 theme 项不支持 `var()`（xterm 自绘 canvas/DOM，
//! 直接消费色值），故运行时经 getComputedStyle 读取 CSS 变量；样式未就绪
//! 或 jsdom 等取不到变量的环境回退暗色字面量。

import { createContext, useContext } from 'react'

/** 主题名（M1 仅两主题，design-spec §4：不做第三主题）。 */
export type Theme = 'dark' | 'light'

/** 主题持久化键名。 */
export const THEME_STORAGE_KEY = 'tk-theme'

interface ThemeContextValue {
  theme: Theme
  setTheme: (theme: Theme) => void
}

const ThemeContext = createContext<ThemeContextValue>({
  theme: 'dark',
  setTheme: () => {
    // 无 Provider：主题不可切换（回退语义）。
  },
})

/** 主题上下文。无 Provider 时回退暗色（独立挂载场景不强制包裹）。 */
export function useTheme(): ThemeContextValue {
  return useContext(ThemeContext)
}

export { ThemeContext }

/** 读取并校验持久化的主题；缺省/非法值回退暗色（默认主题）。 */
export function readStoredTheme(storage: Storage | null): Theme {
  try {
    return storage?.getItem(THEME_STORAGE_KEY) === 'light' ? 'light' : 'dark'
  } catch {
    return 'dark'
  }
}

/** 应用主题：仅更新 documentElement 的 data-theme（幂等，不再反写 localStorage）。
 * 持久化由 ThemeProvider 在主窗通过 Rust `settings_patch({ theme })` 完成。 */
export function applyTheme(theme: Theme): void {
  document.documentElement.setAttribute('data-theme', theme)
}

/** xterm ITheme 的 ANSI 16 色位键名（常规 8 色 + 亮色 8 色）。 */
export type AnsiColorName =
  | 'black' | 'red' | 'green' | 'yellow' | 'blue' | 'magenta' | 'cyan' | 'white'
  | 'brightBlack' | 'brightRed' | 'brightGreen' | 'brightYellow' | 'brightBlue'
  | 'brightMagenta' | 'brightCyan' | 'brightWhite'

/** 单主题 ANSI 调色板：键序即 ANSI 0-15 映射顺序（xterm ITheme 同名键）。 */
export type AnsiPalette = Record<AnsiColorName, string>

/** xterm theme 项集合：终端区底/字/光标 + 选区 + ANSI 16×2 调色板
 * （Round 3：此前只映射 background/foreground/cursor，PSReadLine 的
 * ANSI Yellow 命令文本在浅底上对比不足）。 */
export interface XtermTheme extends AnsiPalette {
  background: string
  foreground: string
  cursor: string
  cursorAccent: string
  selectionBackground: string
  selectionInactiveBackground: string
}

/** 暗色 ANSI 调色板（Round 3）：以 xterm 默认 Tango 系为基固化现状观感；
 * red/blue/magenta/brightBlack 四值在原默认上按同色相提亮一档，使对
 * --bg #161C19 ≥3:1（黑前景豁免——深底黑不用于正文文本）。机验锁进
 * tokens.test「终端 ANSI 调色板」。 */
export const TERMINAL_ANSI_DARK: AnsiPalette = {
  black: '#2e3436',
  red: '#d41111',
  green: '#4e9a06',
  yellow: '#c4a000',
  blue: '#3868b8',
  magenta: '#8f5c9b',
  cyan: '#06989a',
  white: '#d3d7cf',
  brightBlack: '#6a6e6a',
  brightRed: '#ef2929',
  brightGreen: '#8ae234',
  brightYellow: '#fce94f',
  brightBlue: '#729fcf',
  brightMagenta: '#ad7fa8',
  brightCyan: '#34e2e2',
  brightWhite: '#eeeeec',
}

/** 浅色 ANSI 调色板（Round 3）：全部 32 色位对 --bg #F2F4F1 ≥4.5:1
 * （机验锁进 tokens.test）。重点覆盖 PSReadLine 用色：Command=Yellow
 * （#8A6100）、String=DarkCyan→cyan、Number/Type=White→white（中灰）、
 * Operator=Gray→brightBlack、错误=Red。 */
export const TERMINAL_ANSI_LIGHT: AnsiPalette = {
  black: '#1F2924',
  yellow: '#8A6100',
  cyan: '#0E6A6A',
  white: '#6B6B66',
  brightBlack: '#565650',
  red: '#A03028',
  green: '#1F6B44',
  blue: '#2757A6',
  magenta: '#8E2C60',
  brightRed: '#8C1F18',
  brightGreen: '#14652D',
  brightYellow: '#6E4E00',
  brightBlue: '#1E3F8F',
  brightMagenta: '#711E52',
  brightCyan: '#0A5252',
  brightWhite: '#33332F',
}

/** 暗色字面量兜底：样式未就绪（或 jsdom）取不到 CSS 变量时的回退值，
 * 与 tokens.css :root 暗色值一致。 */
const DARK_FALLBACK: XtermTheme = {
  background: '#161C19',
  foreground: '#CBD3CB',
  cursor: '#CBD3CB',
  cursorAccent: '#161C19',
  selectionBackground: '#26312A',
  selectionInactiveBackground: '#242E28',
  ...TERMINAL_ANSI_DARK,
}


/** 按主题取 ANSI 调色板（未知主题回退暗色）。 */
export function ansiPalette(theme: string | null): AnsiPalette {
  return theme === 'light' ? TERMINAL_ANSI_LIGHT : TERMINAL_ANSI_DARK
}

/** 从 computed style 读取终端主题项：background/cursorAccent ← --bg，
 * foreground/cursor ← --text，selection ← --sel/--cell；ANSI 调色板按
 * data-theme 取预定义值。变量缺失（空串）逐项回退暗色字面量。 */
export function terminalThemeFromStyle(style: CSSStyleDeclaration): XtermTheme {
  const read = (name: string, fallback: string): string =>
    style.getPropertyValue(name).trim() || fallback
  const theme = document?.documentElement?.getAttribute('data-theme') ?? null
  return {
    background: read('--bg', DARK_FALLBACK.background),
    foreground: read('--text', DARK_FALLBACK.foreground),
    cursor: read('--text', DARK_FALLBACK.foreground),
    cursorAccent: read('--bg', DARK_FALLBACK.background),
    selectionBackground: read('--sel', DARK_FALLBACK.selectionBackground),
    selectionInactiveBackground: read('--cell', DARK_FALLBACK.selectionInactiveBackground),
    ...ansiPalette(theme),
  }
}

/** 当前主题的终端 theme 项（以 documentElement 的 computed style 为准）。 */
export function terminalTheme(): XtermTheme {
  return terminalThemeFromStyle(window.getComputedStyle(document.documentElement))
}
