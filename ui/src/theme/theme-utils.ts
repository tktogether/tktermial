//! 主题系统助手（非组件模块）：Context/hook、持久化读写、documentElement
//! 应用、xterm 终端主题解析。与 ThemeProvider.tsx（组件文件）分离——
//! react-refresh only-export-components 要求组件文件只导出组件
//! （评审 Important 2；oxlint 对 use* hook 导出同样报警，故 useTheme 亦在
//! 本模块，评审"留在组件文件"的表述按其"回到基线 1 条"的验证目标修正）。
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

/** 应用主题：data-theme 写 documentElement + 持久化（幂等）。
 * localStorage 不可用（隐私模式等）时本会话内仍然生效。 */
export function applyTheme(theme: Theme): void {
  document.documentElement.setAttribute('data-theme', theme)
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme)
  } catch {
    // 持久化失败不阻断主题生效。
  }
}

/** xterm theme 的最小项集合：终端区底/字/光标（§4：终端=最高对比元素）。 */
export interface XtermTheme {
  background: string
  foreground: string
  cursor: string
  cursorAccent: string
}

/** 暗色字面量兜底：样式未就绪（或 jsdom）取不到 CSS 变量时的回退值，
 * 与 tokens.css :root 暗色值一致。 */
const DARK_FALLBACK: XtermTheme = {
  background: '#161C19',
  foreground: '#CBD3CB',
  cursor: '#CBD3CB',
  cursorAccent: '#161C19',
}

/** 从 computed style 读取终端主题项：background/cursorAccent ← --bg，
 * foreground/cursor ← --text。变量缺失（空串）逐项回退暗色字面量。 */
export function terminalThemeFromStyle(style: CSSStyleDeclaration): XtermTheme {
  const read = (name: string, fallback: string): string =>
    style.getPropertyValue(name).trim() || fallback
  return {
    background: read('--bg', DARK_FALLBACK.background),
    foreground: read('--text', DARK_FALLBACK.foreground),
    cursor: read('--text', DARK_FALLBACK.foreground),
    cursorAccent: read('--bg', DARK_FALLBACK.background),
  }
}

/** 当前主题的终端 theme 项（以 documentElement 的 computed style 为准）。 */
export function terminalTheme(): XtermTheme {
  return terminalThemeFromStyle(window.getComputedStyle(document.documentElement))
}
