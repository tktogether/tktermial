//! 主题系统（design-spec §4/§8）：暗色为默认主题，浅色以 tokens.css 的
//! `[data-theme="light"]` 覆盖块实现。`data-theme` 写在 documentElement，
//! 主题状态持久化于 localStorage（键 tk-theme），启动时恢复、非法值回退暗色。
//!
//! 切换零动效（§8）：换主题即属性即时生效，不引入任何过渡动画。
//!
//! 终端适配：xterm 的 theme 项不支持 `var()`（xterm 自绘 canvas/DOM，
//! 直接消费色值），故运行时经 getComputedStyle 读取 CSS 变量
//! （terminalThemeFromStyle）；样式未就绪或 jsdom 等取不到变量的环境回退
//! 暗色字面量。TerminalView 在主题变化时重读并热更新 term.options.theme。
//!
//! Provider 缺省语义：无 Provider 包裹时 useTheme 回退暗色常量——独立挂载
//! 的终端冒烟（T9）与既有测试（无 Provider）不强制包裹。

import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from 'react'

/** 主题名（M1 仅两主题，design-spec §4：不做第三主题）。 */
export type Theme = 'dark' | 'light'

/** 主题持久化键名。 */
export const THEME_STORAGE_KEY = 'tk-theme'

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

interface ThemeContextValue {
  theme: Theme
  setTheme: (theme: Theme) => void
}

const ThemeContext = createContext<ThemeContextValue>({
  theme: 'dark',
  setTheme: () => {
    // 无 Provider：主题不可切换（回退语义，见文件头）。
  },
})

/** 主题上下文。无 Provider 时回退暗色（独立挂载场景不强制包裹）。 */
export function useTheme(): ThemeContextValue {
  return useContext(ThemeContext)
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setTheme] = useState<Theme>(() => readStoredTheme(window.localStorage))
  // useLayoutEffect：首帧绘制前写 data-theme，持久化为浅色的用户无暗色闪帧。
  useLayoutEffect(() => {
    applyTheme(theme)
  }, [theme])

  const value = { theme, setTheme }
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
}

export default ThemeProvider

// —— xterm 终端主题（运行时读取 CSS 变量） ——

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
