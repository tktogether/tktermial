//! 主题系统（design-spec §4/§8）：暗色为默认主题，浅色以 tokens.css 的
//! `[data-theme="light"]` 覆盖块实现。`data-theme` 写在 documentElement。
//!
//! Phase 1a 规范存储切换：
//! - 首帧从旧 `localStorage['tk-theme']` 只读兜底防止白闪；
//! - 主窗口水合 Rust `settings.json` 后以 Rust 端 `theme` 为准；
//! - 切换主题时在主窗口经 `settings_patch({ theme })` 写入规范存储，不再反写
//!   `localStorage`；非主窗（`SftpPopout`）或锁屏态只改内存。
//!
//! 切换零动效（§8）：换主题即属性即时生效，不引入任何过渡动画。
//!
//! 组件文件只承载 Provider（react-refresh only-export-components，评审
//! Important 2）；Context/hook 与终端主题解析助手在 theme-utils.ts。
//!
//! Provider 缺省语义：无 Provider 包裹时 useTheme 回退暗色常量——独立挂载
//! 的终端冒烟（T9）与既有测试（无 Provider）不强制包裹。

import { useCallback, useEffect, useLayoutEffect, useState, type ReactNode } from 'react'
import { ThemeContext, applyTheme, readStoredTheme, type Theme } from './theme-utils'
import {
  isAppLockedError,
  isMainWindowDataConsolidationAllowed,
  parseDataStoreErrorCode,
  settingsPatch,
} from '../features/dataConsolidation/api'
import { useDataConsolidationStore } from '../features/dataConsolidation/settingsStore'

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<Theme>(() => readStoredTheme(window.localStorage))
  // useLayoutEffect：首帧绘制前写 data-theme，避免浅色用户暗色闪帧（不写 localStorage）。
  useLayoutEffect(() => {
    applyTheme(theme)
  }, [theme])

  // 订阅 Rust 规范设置水合修订号：启动迁移/解锁对账成功后以 Rust 值覆盖内存兜底。
  useEffect(() => {
    let lastRevision = useDataConsolidationStore.getState().settingsHydratedRevision
    const unsubscribe = useDataConsolidationStore.subscribe((state) => {
      if (state.settingsHydratedRevision === lastRevision) return
      lastRevision = state.settingsHydratedRevision
      const nextTheme = state.settings?.theme
      if (nextTheme === 'dark' || nextTheme === 'light') {
        setThemeState(nextTheme)
      }
    })
    return unsubscribe
  }, [])

  const setTheme = useCallback((next: Theme) => {
    if (next !== 'dark' && next !== 'light') return
    useDataConsolidationStore.getState().bumpLocalSettingsDirty()
    setThemeState(next)
    if (!isMainWindowDataConsolidationAllowed()) return
    const epoch = useDataConsolidationStore.getState().lockEpoch
    void Promise.resolve(settingsPatch({ theme: next }))
      .then((file) => {
        if (!file || typeof file !== 'object') return
        if (useDataConsolidationStore.getState().lockEpoch !== epoch) return
        useDataConsolidationStore.getState().applySettingsFile(file, false)
      })
      .catch((error) => {
        if (useDataConsolidationStore.getState().lockEpoch !== epoch) return
        if (!isAppLockedError(error)) {
          useDataConsolidationStore
            .getState()
            .setSettingsError(parseDataStoreErrorCode(error))
        }
      })
  }, [])

  const value = { theme, setTheme }
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
}

export default ThemeProvider
