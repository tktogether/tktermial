//! 会话页签行（design-spec §3：32px，连接后出现，此前不占位；§6 页签语法）。
//!
//! 页签 = 等宽字符标签（会话名，.session-tab 承载 mono 字体）+ 方形状态点；
//! 状态点与图签状态同源——同一 pane.status 经 paneDotClass 推导：
//! 已建立=绿常亮、协商中=warn、失败=danger、断开=熄灭（§7.5）。
//! 页签状态取该页签活动 pane（分屏时图签也跟随活动 pane）。
//!
//! 交互（2026-12-03 spec §1/§2；2026-12-04 裁定 U4/U8/U9）：
//! - roving tabindex：活动页签 0、其余 -1；ArrowLeft/Right/Home/End 移动并
//!   激活；Enter/Space 激活；Delete 关闭；关闭位 tabIndex=-1（鼠标可点）。
//! - Shift+F10 / 菜单键在页签处打开共享 ContextMenu（不改变活动页签，
//!   关闭后回焦该页签）；右键同源。
//! - 中键单击关闭（auxclick button 1，并阻止按下触发自动滚动）。
//! - 条带 = 横向滚动容器（纯 deltaY 转横滚，deltaX/Shift 交原生）+ 固定
//!   溢出按钮（徽标总数，aria-label 含精确数）；溢出面板独立渲染。

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown, X } from 'lucide-react'
import ContextMenu, { type ContextMenuEntry } from '../../components/ContextMenu'
import { paneDotClass, type Pane, type Tab } from '../../stores/workspace'
import { writeClipboardText } from '../terminal/clipboard'
import TabOverflowPanel, {
  TAB_OVERFLOW_PANEL_ID,
  type TabOverflowAnchor,
} from './TabOverflowPanel'

export interface TabBarProps {
  tabs: Tab[]
  activeTabId: string | null
  onSelect: (tabId: string) => void
  onClose: (tabId: string) => void
  /** 失败/断开页签的重新连接（App 统一 reconnectPane，目标 activePane）。 */
  onReconnect: (tabId: string) => void
  /** 关闭其他（App 统一 handleCloseTab + 批量确认）。 */
  onCloseOthers: (tabId: string) => void
  /** 关闭右侧（App 统一 handleCloseTab + 批量确认）。 */
  onCloseRight: (tabId: string) => void
}

/** 页签当前活动 pane（分屏时状态点/标题跟随活动 pane）。 */
function activePaneOf(tab: Tab): Pane {
  return tab.panes.find((pane) => pane.id === tab.activePaneId) ?? tab.panes[0]
}

interface TabMenuState {
  tabId: string
  x: number
  y: number
  /** 打开时的页签集合/活动页签快照：期间变化则菜单自动关闭。 */
  tabsKey: string
  activeTabId: string | null
}

function tabsKeyOf(tabs: Tab[]): string {
  return tabs.map((tab) => tab.id).join('\u0000')
}

export default function TabBar({
  tabs,
  activeTabId,
  onSelect,
  onClose,
  onReconnect,
  onCloseOthers,
  onCloseRight,
}: TabBarProps) {
  const { t } = useTranslation()
  const stripRef = useRef<HTMLDivElement>(null)
  const overflowBtnRef = useRef<HTMLButtonElement>(null)
  const tabRefs = useRef<Array<HTMLDivElement | null>>([])
  /** 右键菜单关闭后的回焦目标（被右键/键盘打开的页签）。 */
  const returnFocusTargetRef = useRef<HTMLElement | null>(null)
  const [tabMenu, setTabMenu] = useState<TabMenuState | null>(null)
  const [overflowAnchor, setOverflowAnchor] = useState<TabOverflowAnchor | null>(null)
  const [edges, setEdges] = useState({ left: false, right: false })

  /** 条带边缘提示：仅在可横向滚动且未到边界时显示。 */
  const updateEdges = useCallback((): void => {
    const strip = stripRef.current
    if (strip === null) return
    const max = strip.scrollWidth - strip.clientWidth
    const left = strip.scrollLeft > 0
    const right = max > 0 && strip.scrollLeft < max - 1
    setEdges((prev) => (prev.left === left && prev.right === right ? prev : { left, right }))
  }, [])

  // 垂直滚轮转为横向滚动（React 根监听为 passive，必须原生非 passive 才能
  // preventDefault）。仅纯 deltaY 转换：deltaX（触控板横滑）/Shift 交原生。
  useEffect(() => {
    const strip = stripRef.current
    if (strip === null) return
    const onWheel = (event: WheelEvent): void => {
      if (event.shiftKey || event.deltaX !== 0 || event.deltaY === 0) return
      event.preventDefault()
      strip.scrollLeft += event.deltaY
    }
    strip.addEventListener('wheel', onWheel, { passive: false })
    return () => strip.removeEventListener('wheel', onWheel)
  }, [])

  useEffect(() => {
    updateEdges()
  }, [tabs.length, updateEdges])

  useEffect(() => {
    window.addEventListener('resize', updateEdges)
    return () => window.removeEventListener('resize', updateEdges)
  }, [updateEdges])

  // 活动页签（点击/溢出面板/Ctrl+Tab）滚入可见。
  useEffect(() => {
    if (activeTabId === null) return
    const strip = stripRef.current
    if (strip === null) return
    const element = strip.querySelector<HTMLElement>(`[data-tab-id="${activeTabId}"]`)
    if (element === null || typeof element.scrollIntoView !== 'function') return
    element.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    updateEdges()
  }, [activeTabId, updateEdges])

  const displayTitle = (tab: Tab): string => {
    const pane = activePaneOf(tab)
    if (pane.title.trim().length > 0) return pane.title
    if (pane.hostPort.trim().length > 0) return pane.hostPort
    return t('tabs.untitled')
  }

  const openTabMenu = (tabId: string, x: number, y: number): void => {
    setOverflowAnchor(null)
    setTabMenu({ tabId, x, y, tabsKey: tabsKeyOf(tabs), activeTabId })
  }

  const focusTabAt = (index: number): void => {
    const total = tabs.length
    if (total === 0) return
    const normalized = ((index % total) + total) % total
    const target = tabs[normalized]
    onSelect(target.id)
    tabRefs.current[normalized]?.focus({ preventScroll: true })
  }

  const menuTab = tabMenu === null ? undefined : tabs.find((tab) => tab.id === tabMenu.tabId)
  const menuTabIndex = menuTab === undefined ? -1 : tabs.indexOf(menuTab)
  const menuVisible =
    tabMenu !== null &&
    menuTab !== undefined &&
    tabMenu.tabsKey === tabsKeyOf(tabs) &&
    tabMenu.activeTabId === activeTabId
  // 隐藏即清空状态（F4）：切走再切回同一快照时不得复活。
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (tabMenu !== null && !menuVisible) setTabMenu(null)
  }, [tabMenu, menuVisible])
  // 条目按页签状态裁剪（U9：不可用项隐藏）。
  const menuEntries: ContextMenuEntry[] = []
  if (menuTab !== undefined) {
    const pane = activePaneOf(menuTab)
    if (pane.status === 'failed' || pane.status === 'disconnected') {
      menuEntries.push({ label: t('tabs.reconnect'), action: () => onReconnect(menuTab.id) })
    }
    menuEntries.push({
      label: t('tabs.copyName'),
      // F9：空标题按显示回退复制（主机地址 → tabs.untitled），不置灰。
      action: () => {
        void writeClipboardText(displayTitle(menuTab))
      },
    })
    if ('Ssh' in pane.kind && pane.hostPort.trim().length > 0) {
      menuEntries.push({
        label: t('tabs.copyHost'),
        action: () => {
          void writeClipboardText(pane.hostPort)
        },
      })
    }
    menuEntries.push({ label: t('session.close'), action: () => onClose(menuTab.id) })
    if (tabs.length > 1) {
      menuEntries.push({
        label: t('tabs.closeOthers'),
        action: () => onCloseOthers(menuTab.id),
      })
    }
    if (menuTabIndex >= 0 && menuTabIndex < tabs.length - 1) {
      menuEntries.push({
        label: t('tabs.closeRight'),
        action: () => onCloseRight(menuTab.id),
      })
    }
  }

  const toggleOverflow = (): void => {
    if (overflowAnchor !== null) {
      setOverflowAnchor(null)
      return
    }
    const button = overflowBtnRef.current
    if (button === null) return
    const rect = button.getBoundingClientRect()
    setOverflowAnchor({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom })
  }

  return (
    <div className="tab-row">
      <div
        ref={stripRef}
        className="tab-strip"
        role="tablist"
        aria-label={t('tabs.label')}
        onScroll={updateEdges}
      >
        {tabs.map((tab, index) => {
          const pane = activePaneOf(tab)
          const active = tab.id === activeTabId
          const title = displayTitle(tab)
          return (
            <div
              key={tab.id}
              ref={(element) => {
                tabRefs.current[index] = element
              }}
              id={`tab-${tab.id}`}
              role="tab"
              tabIndex={active ? 0 : -1}
              aria-selected={active}
              aria-controls={`tabpanel-${tab.id}`}
              title={title}
              data-testid={`tab-${tab.id}`}
              data-tab-id={tab.id}
              className={`session-tab${active ? ' active' : ''}`}
              onClick={() => onSelect(tab.id)}
              onContextMenu={(event) => {
                // 阻止原生菜单；右键不改变活动页签（动作只针对被右键页签）。
                event.preventDefault()
                event.stopPropagation()
                returnFocusTargetRef.current = event.currentTarget
                openTabMenu(tab.id, event.clientX, event.clientY)
              }}
              onMouseDown={(event) => {
                // 阻止中键按下触发 WebView2 自动滚动光标（auxclick 只拦默认
                // 动作，不拦按下）。
                if (event.button === 1) event.preventDefault()
              }}
              onAuxClick={(event) => {
                // 中键单击 = 关闭（与浏览器页签惯例一致），不触发激活。
                if (event.button !== 1) return
                event.preventDefault()
                event.stopPropagation()
                onClose(tab.id)
              }}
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
                  return
                }
                if (e.key === 'Delete') {
                  e.preventDefault()
                  e.stopPropagation()
                  onClose(tab.id)
                  return
                }
                if ((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu') {
                  // Shift+F10 / 菜单键：锚定页签打开右键菜单（不改变活动页签）。
                  e.preventDefault()
                  e.stopPropagation()
                  const rect = e.currentTarget.getBoundingClientRect()
                  returnFocusTargetRef.current = e.currentTarget
                  openTabMenu(tab.id, rect.left, rect.bottom)
                  return
                }
                if (
                  e.key === 'ArrowLeft' ||
                  e.key === 'ArrowRight' ||
                  e.key === 'Home' ||
                  e.key === 'End'
                ) {
                  e.preventDefault()
                  e.stopPropagation()
                  const nextIndex =
                    e.key === 'Home'
                      ? 0
                      : e.key === 'End'
                        ? tabs.length - 1
                        : index + (e.key === 'ArrowRight' ? 1 : -1)
                  focusTabAt(nextIndex)
                }
              }}
            >
              <span
                className={`ledger-status-dot ${paneDotClass(pane.status)}`}
                aria-hidden="true"
              />
              <span className="tab-label">{title}</span>
              <button
                type="button"
                className="tab-close"
                tabIndex={-1}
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
      {edges.left && <div className="tab-strip-fade tab-strip-fade-left" aria-hidden="true" />}
      {edges.right && <div className="tab-strip-fade tab-strip-fade-right" aria-hidden="true" />}
      <button
        type="button"
        ref={overflowBtnRef}
        className="tab-overflow-btn"
        data-testid="tab-overflow-btn"
        aria-label={`${t('tabs.overflow')}，${t('tabs.count', { count: tabs.length })}`}
        aria-haspopup="dialog"
        aria-expanded={overflowAnchor !== null}
        aria-controls={TAB_OVERFLOW_PANEL_ID}
        title={t('tabs.overflow')}
        onClick={toggleOverflow}
      >
        <ChevronDown size={12} strokeWidth={1.5} aria-hidden="true" />
        <span className="tab-count">{tabs.length > 99 ? '99+' : tabs.length}</span>
      </button>
      <ContextMenu
        open={menuVisible}
        x={tabMenu?.x ?? 0}
        y={tabMenu?.y ?? 0}
        entries={menuEntries}
        onClose={() => setTabMenu(null)}
        returnFocusRef={returnFocusTargetRef}
      />
      <TabOverflowPanel
        key={overflowAnchor === null ? 'closed' : 'open'}
        open={overflowAnchor !== null}
        anchorRect={overflowAnchor}
        tabs={tabs}
        activeTabId={activeTabId}
        onSelect={onSelect}
        onCloseTab={onClose}
        onClose={() => setOverflowAnchor(null)}
        returnFocusRef={overflowBtnRef}
        triggerRef={overflowBtnRef}
      />
    </div>
  )
}
