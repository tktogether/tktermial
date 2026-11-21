//! 主题系统（design-spec §4/§8）：暗色为默认主题，浅色以 tokens.css 的
//! `[data-theme="light"]` 覆盖块实现。`data-theme` 写在 documentElement，
//! 主题状态持久化于 localStorage（键 tk-theme），启动时恢复、非法值回退暗色。
//!
//! 切换零动效（§8）：换主题即属性即时生效，不引入任何过渡动画。
//!
//! 组件文件只承载 Provider（react-refresh only-export-components，评审
//! Important 2）；Context/hook 与持久化、终端主题解析助手在 theme-utils.ts。
//!
//! Provider 缺省语义：无 Provider 包裹时 useTheme 回退暗色常量——独立挂载
//! 的终端冒烟（T9）与既有测试（无 Provider）不强制包裹。

import { useLayoutEffect, useState, type ReactNode } from 'react'
import { ThemeContext, applyTheme, readStoredTheme, type Theme } from './theme-utils'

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
