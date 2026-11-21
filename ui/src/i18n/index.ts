//! i18n 初始化（design-spec §10：zh-CN 首发，全部字符串走 i18n key，不硬编码）。
//! 资源内联打包（离线分发，无 CDN / 后端加载）。本骨架仅含 Task 10 断线
//! 横幅所需 key；T11 起补全台账/图签等其余文案。

import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import zhCN from './zh-CN.json'

void i18n.use(initReactI18next).init({
  lng: 'zh-CN',
  fallbackLng: 'zh-CN',
  resources: {
    'zh-CN': { translation: zhCN },
  },
  // React 自行转义插值，无需二次转义。
  interpolation: { escapeValue: false },
  // 资源内联 + 显式语言：init 同步完成，t() 立即可用（测试无需等待）。
  react: { useSuspense: false },
})

export default i18n
