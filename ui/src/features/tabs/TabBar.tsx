//! 会话页签行（design-spec §3：32px，连接后出现，此前不占位；§6 页签语法）。
//!
//! 页签 = 等宽字符标签（会话名，.session-tab 承载 mono 字体）+ 方形状态点；
//! 状态点与图签状态同源——同一 pane.status 经 paneDotClass 推导：
//! 已建立=绿常亮、协商中=warn、失败=danger、断开=熄灭（§7.5）。
//! 页签状态取该页签活动 pane（分屏时图签也跟随活动 pane）。
//!
//! 交互：点击/Enter 激活页签；关闭位单独回传 onClose（不触发激活）。

import { useTranslation } from 'react-i18next'
import { X } from 'lucide-react'
import { paneDotClass, type Tab } from '../../stores/workspace'

export interface TabBarProps {
  tabs: Tab[]
  activeTabId: string | null
  onSelect: (tabId: string) => void
  onClose: (tabId: string) => void
}

export default function TabBar({ tabs, activeTabId, onSelect, onClose }: TabBarProps) {
  const { t } = useTranslation()
  return (
    <div className="tab-row" role="tablist" aria-label={t('tabs.label')}>
      {tabs.map((tab) => {
        const pane = tab.panes.find((p) => p.id === tab.activePaneId) ?? tab.panes[0]
        const active = tab.id === activeTabId
        return (
          <div
            key={tab.id}
            role="tab"
            tabIndex={0}
            aria-selected={active}
            data-testid={`tab-${tab.id}`}
            className={`session-tab${active ? ' active' : ''}`}
            onClick={() => onSelect(tab.id)}
            onKeyDown={(e) => {
              // T12 minor①：仅页签本体响应激活键。关闭位（tab-close 按钮）
              // 聚焦时按 Enter/Space，keydown 会冒泡至此——若不排除，父级
              // preventDefault 会吞掉按钮的原生 click 激活（关闭失效）。
              if (e.target !== e.currentTarget) return
              if (e.key === 'Enter' || e.key === ' ') {
                // 页签自己的键盘激活自成一体：阻断冒泡，避免同时触发全局
                // Enter（图签动作位）造成"激活页签 + 新开/接通"双重动作。
                e.stopPropagation()
                e.preventDefault()
                onSelect(tab.id)
              }
            }}
          >
            <span className={`ledger-status-dot ${paneDotClass(pane.status)}`} aria-hidden="true" />
            <span className="tab-label">{pane.title}</span>
            <button
              type="button"
              className="tab-close"
              aria-label={t('session.close')}
              onClick={(e) => {
                e.stopPropagation()
                onClose(tab.id)
              }}
            >
              <X size={14} strokeWidth={1.5} />
            </button>
          </div>
        )
      })}
    </div>
  )
}
