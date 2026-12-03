//! 页签溢出面板（2026-12-03 spec §1；2026-12-04 裁定 U5/U11）：页签多时的
//! 独立全量入口，不是普通右键菜单。
//!
//! - 非模态 `role="dialog"` + 按钮列表（当前项 `aria-current`），不使用 menu
//!   语义；`position: fixed`、z-index 30（低于 overlay 40/vault 50）。
//! - 宽度 `min(320px, calc(100vw - 8px))` 并夹紧视口；max-height
//!   `min(60vh, 480px)`，列表内部滚动——任何页签数量都不撑出视口。
//! - 页签数 >8 时顶部搜索框（自动聚焦）按标题/主机过滤，无匹配 `aria-live`
//!   空态。
//! - 行 = 状态点 + 标题（title/ellipsis，空标题回退主机/未命名）+ 主机 +
//!   行尾关闭（可访问名称含标题）；当前项高亮并标注「当前」。点击行激活并
//!   关闭面板；行尾关闭只关闭、不激活。
//! - 键盘：行内 Up/Down/Home/End 移动、Enter 激活、Delete 关闭聚焦行、
//!   Esc 关闭并回焦溢出按钮；搜索框 Home/End 保持光标，ArrowDown/Enter/Tab
//!   进入列表。IME 组合期间不处理。
//! - 外部点击/滚动/窗口尺寸变化、alertdialog 打开时关闭面板。

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react'
import { useTranslation } from 'react-i18next'
import { Search, X } from 'lucide-react'
import { paneDotClass, type Pane, type Tab } from '../../stores/workspace'

/** 溢出按钮的视口矩形（作为面板锚点，右缘对齐）。 */
export interface TabOverflowAnchor {
  left: number
  top: number
  right: number
  bottom: number
}

export interface TabOverflowPanelProps {
  open: boolean
  anchorRect: TabOverflowAnchor | null
  tabs: Tab[]
  activeTabId: string | null
  onSelect: (tabId: string) => void
  onCloseTab: (tabId: string) => void
  onClose: () => void
  /** 关闭后回焦的溢出按钮。 */
  returnFocusRef: RefObject<HTMLElement | null>
  /** 触发按钮：其上的 pointerdown/click 由按钮自行切换开关，不按外部关闭。 */
  triggerRef: RefObject<HTMLElement | null>
}

export const TAB_OVERFLOW_PANEL_WIDTH = 320
export const TAB_OVERFLOW_PANEL_ID = 'tab-overflow-panel'
/** 搜索框出现阈值：页签数 >8。 */
const SEARCH_THRESHOLD = 8
const VIEWPORT_MARGIN = 4

function paneOf(tab: Tab): Pane {
  return tab.panes.find((pane) => pane.id === tab.activePaneId) ?? tab.panes[0]
}

export default function TabOverflowPanel({
  open,
  anchorRect,
  tabs,
  activeTabId,
  onSelect,
  onCloseTab,
  onClose,
  returnFocusRef,
  triggerRef,
}: TabOverflowPanelProps) {
  const { t } = useTranslation()
  const panelRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const rowRefs = useRef<Array<HTMLButtonElement | null>>([])
  const [query, setQuery] = useState('')
  /** 行内关闭后的焦点落点（关闭后行索引，末行回退上一行）。 */
  const [pendingFocusIndex, setPendingFocusIndex] = useState<number | null>(null)
  const [pos, setPos] = useState({ left: 0, top: 0 })
  /** 上一轮页签数（R1：面板内重复 Ctrl+W 时迁移焦点）。 */
  const prevTabCountRef = useRef(tabs.length)

  const displayTitle = (tab: Tab): string => {
    const pane = paneOf(tab)
    if (pane.title.trim().length > 0) return pane.title
    if (pane.hostPort.trim().length > 0) return pane.hostPort
    return t('tabs.untitled')
  }

  const showSearch = tabs.length > SEARCH_THRESHOLD
  // 搜索框因页签减少而隐藏时清空查询，列表立即恢复全部；隐藏期间不再用
  // 旧查询过滤（避免 9→8 后仍只显示匹配项）。
  useEffect(() => {
    if (!showSearch && query !== '') setQuery('')
    // eslint-disable-next-line react-hooks/set-state-in-effect
  }, [showSearch, query])
  const activeQuery = showSearch ? query : ''
  const normalizedQuery = activeQuery.trim().toLocaleLowerCase()
  const filtered =
    normalizedQuery.length === 0
      ? tabs
      : tabs.filter((tab) => {
          const pane = paneOf(tab)
          // 搜索包含显示标题回退（未命名页签/主机地址，F11）。
          return (
            displayTitle(tab).toLocaleLowerCase().includes(normalizedQuery) ||
            pane.hostPort.toLocaleLowerCase().includes(normalizedQuery)
          )
        })

  const dismiss = useCallback(
    (restoreFocus: boolean): void => {
      if (restoreFocus) {
        const target = returnFocusRef.current
        if (target !== null && target.isConnected) target.focus({ preventScroll: true })
      }
      onClose()
    },
    [onClose, returnFocusRef],
  )

  /** 面板外是否存在覆盖层/模态（N2/R2）：仅 overlay、alertdialog 与
   * aria-modal!=false 的 dialog 视为模态；`aria-modal="false"` 的非模态浮层
   *（如远端目录树）不得关闭面板。存在时面板不抢 Esc，并主动关闭。 */
  const hasExternalModal = useCallback((): boolean => {
    const panel = panelRef.current
    return Array.from(
      document.querySelectorAll<HTMLElement>(
        '.overlay-backdrop, [role="alertdialog"], [role="dialog"]:not([aria-modal="false"])',
      ),
    ).some((element) => panel === null || !panel.contains(element))
  }, [])

  const focusRow = useCallback(
    (index: number): void => {
      const total = filtered.length
      if (total === 0) return
      const target = rowRefs.current[((index % total) + total) % total]
      if (target === null || target === undefined) return
      target.focus({ preventScroll: true })
      if (typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ block: 'nearest' })
      }
    },
    [filtered.length],
  )

  /** 焦点所在行的索引（包含行尾关闭位上的焦点）。 */
  const focusedRowIndex = (): number =>
    rowRefs.current.findIndex(
      (row) => row !== null && row !== undefined && row.parentElement?.contains(document.activeElement),
    )

  const activate = (tab: Tab): void => {
    onSelect(tab.id)
    dismiss(true)
  }

  /** 行内关闭：记下当前索引，待列表更新后把焦点交给下一行/上一行。 */
  const closeRowAt = (tab: Tab, index: number): void => {
    onCloseTab(tab.id)
    setPendingFocusIndex(index)
  }

  // 行内关闭/Delete 后的焦点迁移（F3）：下一行 → 上一行 → 溢出按钮。
  useEffect(() => {
    if (pendingFocusIndex === null) return
    if (!open) {
      setPendingFocusIndex(null)
      return
    }
    if (filtered.length === 0) {
      const target = returnFocusRef.current
      if (target !== null && target.isConnected) target.focus({ preventScroll: true })
      setPendingFocusIndex(null)
      return
    }
    focusRow(Math.min(pendingFocusIndex, filtered.length - 1))
    setPendingFocusIndex(null)
    // 仅在页签集合变化（关闭生效）后执行一次。
    // eslint-disable-next-line react-hooks/exhaustive-deps, react-hooks/set-state-in-effect
  }, [tabs, pendingFocusIndex])

  // 打开后定位：搜索框存在时聚焦输入（自动聚焦）；否则聚焦当前行/首行。
  useEffect(() => {
    if (!open) return
    if (showSearch) {
      searchRef.current?.focus({ preventScroll: true })
      return
    }
    const activeIndex = filtered.findIndex((tab) => tab.id === activeTabId)
    rowRefs.current[activeIndex >= 0 ? activeIndex : 0]?.focus({ preventScroll: true })
    // 仅打开时聚焦一次；过滤/重渲染不抢焦点。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  // 活动页签变化（含面板内切换策略/Ctrl+Tab）时把当前行滚入可见。
  useEffect(() => {
    if (!open) return
    const index = filtered.findIndex((tab) => tab.id === activeTabId)
    if (index === -1) return
    const row = rowRefs.current[index]
    if (row !== null && row !== undefined && typeof row.scrollIntoView === 'function') {
      row.scrollIntoView({ block: 'nearest' })
    }
    // 搜索条件变化会改变行索引，同样重算。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, activeTabId, normalizedQuery, filtered.length])

  // 锚点定位：右缘对齐按钮，测量实际宽度夹紧视口；近底翻到按钮上方。
  useLayoutEffect(() => {
    if (!open || anchorRect === null) return
    const rect = panelRef.current?.getBoundingClientRect()
    const fallbackWidth = Math.max(0, Math.min(TAB_OVERFLOW_PANEL_WIDTH, window.innerWidth - 8))
    const width = rect !== undefined && rect.width > 0 ? rect.width : fallbackWidth
    const height = rect !== undefined && rect.height > 0 ? rect.height : 0
    let left = anchorRect.right - width
    left = Math.max(VIEWPORT_MARGIN, Math.min(left, window.innerWidth - width - VIEWPORT_MARGIN))
    let top = anchorRect.bottom + 4
    if (height > 0 && top + height > window.innerHeight - VIEWPORT_MARGIN) {
      const above = anchorRect.top - height - 4
      top =
        above >= VIEWPORT_MARGIN
          ? above
          : Math.max(VIEWPORT_MARGIN, window.innerHeight - height - VIEWPORT_MARGIN)
    }
    setPos((prev) => (prev.left === left && prev.top === top ? prev : { left, top }))
  }, [open, anchorRect, filtered.length])

  // 外部 pointerdown/click/contextmenu 关闭；触发按钮上的事件由按钮自行处理。
  // 面板内部滚动不关闭；条带等外部滚动关闭（与共享菜单一致）。
  useEffect(() => {
    if (!open) return
    const isInside = (target: EventTarget | null): boolean =>
      panelRef.current !== null && target instanceof Node && panelRef.current.contains(target)
    const isTrigger = (target: EventTarget | null): boolean => {
      const trigger = triggerRef.current
      return trigger !== null && target instanceof Node && trigger.contains(target)
    }
    const closeIfOutside = (event: Event): void => {
      if (isInside(event.target) || isTrigger(event.target)) return
      dismiss(false)
    }
    // 2026-12-04 G1-1：条带在行删除后宽度收缩会把 scrollLeft 夹紧并触发
    // scroll；这属于页签条带自身布局变化，不得关闭面板。只对终端/页面/
    // 其他区域滚动关闭。
    const isTabStripScroll = (target: EventTarget | null): boolean =>
      target instanceof Element && target.closest('.tab-strip, .tab-row') !== null
    const onScroll = (event: Event): void => {
      if (isInside(event.target)) return
      if (isTabStripScroll(event.target)) return
      dismiss(false)
    }
    const onResize = (): void => dismiss(false)
    window.addEventListener('pointerdown', closeIfOutside, true)
    window.addEventListener('click', closeIfOutside, true)
    window.addEventListener('contextmenu', closeIfOutside, true)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('pointerdown', closeIfOutside, true)
      window.removeEventListener('click', closeIfOutside, true)
      window.removeEventListener('contextmenu', closeIfOutside, true)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
    }
  }, [open, dismiss, triggerRef])

  // 任意覆盖层/模态（alertdialog/更新提示/设置等）出现时关闭面板（N2/U11），
  // 焦点原本在面板内则回焦溢出按钮。
  useEffect(() => {
    if (!open) return
    const observer = new MutationObserver(() => {
      if (!hasExternalModal()) return
      const focusInside = panelRef.current?.contains(document.activeElement) === true
      dismiss(focusInside)
    })
    observer.observe(document.body, { childList: true, subtree: true })
    return () => observer.disconnect()
  }, [open, dismiss, hasExternalModal])

  // 焦点在面板外按 Esc 也关闭（F14）；面板内的 Esc 由 onKeyDown 处理。
  // 面板外存在覆盖层/模态时让出 Esc（N2）：不阻止、不关闭，由最上层处理。
  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.isComposing) return
      if (
        panelRef.current !== null &&
        event.target instanceof Node &&
        panelRef.current.contains(event.target)
      ) {
        return
      }
      if (hasExternalModal()) return
      event.preventDefault()
      event.stopPropagation()
      dismiss(false)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [open, dismiss, hasExternalModal])

  // 面板打开期间页签减少（Ctrl+W/其它统一关闭路径，含 9→8 搜索框卸载后的
  // 连续关闭）时保持焦点可用（N4/R1）：原焦点随行/搜索框卸载落到 body 或
  // 面板外时，聚焦当前活动行 → 首行；列表为空聚焦溢出按钮；0 页签关闭面板
  // 交由台账规则接管。焦点仍在面板内（如搜索框保持挂载）时不抢。
  useEffect(() => {
    const previousCount = prevTabCountRef.current
    prevTabCountRef.current = tabs.length
    if (!open || tabs.length >= previousCount) return
    // 行内关闭有专用焦点迁移（下一行→上一行），此处不重复。
    if (pendingFocusIndex !== null) return
    const active = document.activeElement
    const focusLost =
      active === null ||
      active === document.body ||
      panelRef.current === null ||
      !panelRef.current.contains(active)
    if (!focusLost) return
    if (tabs.length === 0) {
      dismiss(false)
      return
    }
    const activeIndex = filtered.findIndex((tab) => tab.id === activeTabId)
    if (filtered.length > 0) {
      focusRow(activeIndex >= 0 ? activeIndex : 0)
      return
    }
    const target = returnFocusRef.current
    if (target !== null && target.isConnected) target.focus({ preventScroll: true })
  }, [
    tabs,
    filtered,
    open,
    activeTabId,
    pendingFocusIndex,
    dismiss,
    focusRow,
    returnFocusRef,
  ])

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    // IME 组合中的按键归输入法（避免 Enter/Esc/方向键被面板截走）。
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      dismiss(true)
      return
    }
    // 搜索框：Home/End/ArrowUp 保持光标；ArrowDown/Enter/正向 Tab 在有余项时
    // 进入列表。空结果不拦截（允许 Tab 离开）；Shift+Tab 始终交原生反向焦点。
    if (event.target === searchRef.current) {
      if (event.key === 'Tab') {
        if (event.shiftKey || filtered.length === 0) return
        event.preventDefault()
        const activeIndex = filtered.findIndex((tab) => tab.id === activeTabId)
        focusRow(activeIndex >= 0 ? activeIndex : 0)
        return
      }
      if (event.key === 'ArrowDown' || event.key === 'Enter') {
        if (filtered.length === 0) return
        event.preventDefault()
        const activeIndex = filtered.findIndex((tab) => tab.id === activeTabId)
        focusRow(activeIndex >= 0 ? activeIndex : 0)
      }
      return
    }
    // 行尾关闭按钮：Enter/Space 交给原生按钮激活，面板不得抢成“激活行”
    //（行主体本身也是按钮，需按类名区分）。
    if (
      event.target instanceof Element &&
      event.target.closest('.tab-overflow-close') !== null &&
      (event.key === 'Enter' || event.key === ' ')
    ) {
      return
    }
    const index = focusedRowIndex()
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      event.stopPropagation()
      if (index === -1) {
        focusRow(event.key === 'ArrowDown' ? 0 : -1)
      } else {
        focusRow(index + (event.key === 'ArrowDown' ? 1 : -1))
      }
      return
    }
    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      event.stopPropagation()
      focusRow(event.key === 'Home' ? 0 : -1)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      const target = index === -1 ? filtered[0] : filtered[index]
      if (target !== undefined) activate(target)
      return
    }
    if (event.key === 'Delete') {
      event.preventDefault()
      event.stopPropagation()
      const target = index === -1 ? undefined : filtered[index]
      if (target !== undefined) closeRowAt(target, index)
    }
  }

  if (!open || anchorRect === null) return null

  return (
    <div
      ref={panelRef}
      id={TAB_OVERFLOW_PANEL_ID}
      role="dialog"
      aria-label={t('tabs.panelLabel')}
      className="tab-overflow-panel"
      data-testid="tab-overflow-panel"
      style={{
        left: pos.left,
        top: pos.top,
        width: `min(${TAB_OVERFLOW_PANEL_WIDTH}px, calc(100vw - 8px))`,
        maxHeight: 'min(60vh, 480px)',
      }}
      onKeyDown={onKeyDown}
    >
      {showSearch && (
        <div className="tab-overflow-search">
          <Search
            size={13}
            strokeWidth={1.5}
            className="tab-overflow-search-icon"
            aria-hidden="true"
          />
          <input
            ref={searchRef}
            type="text"
            className="tab-overflow-search-input"
            data-testid="tab-overflow-search"
            value={query}
            placeholder={t('tabs.searchPlaceholder')}
            aria-label={t('tabs.searchPlaceholder')}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
      )}
      <div
        className="tab-overflow-list"
        data-testid="tab-overflow-list"
        aria-label={t('tabs.count', { count: filtered.length })}
      >
        {filtered.map((tab, index) => {
          const pane = paneOf(tab)
          const active = tab.id === activeTabId
          const title = displayTitle(tab)
          return (
            <div key={tab.id} className={`tab-overflow-row${active ? ' active' : ''}`}>
              <button
                type="button"
                ref={(element) => {
                  rowRefs.current[index] = element
                }}
                className="tab-overflow-main"
                aria-current={active ? 'true' : undefined}
                title={title}
                data-testid={`tab-overflow-row-${tab.id}`}
                onClick={() => activate(tab)}
              >
                <span
                  className={`ledger-status-dot ${paneDotClass(pane.status)}`}
                  aria-hidden="true"
                />
                <span className="tab-overflow-title">{title}</span>
                <span className="tab-overflow-host">{pane.hostPort}</span>
                {active && <span className="tab-overflow-current">{t('tabs.current')}</span>}
              </button>
              <button
                type="button"
                className="tab-overflow-close"
                aria-label={t('tabs.closeTabLabel', { title })}
                data-testid={`tab-overflow-close-${tab.id}`}
                onClick={() => closeRowAt(tab, index)}
              >
                <X size={14} strokeWidth={1.5} />
              </button>
            </div>
          )
        })}
        {/* 常驻 aria-live 节点（F15）：仅在无结果时填充文案，避免条件挂载
            导致屏幕阅读器漏播；空内容由 CSS :empty 隐藏。 */}
        <div
          className="tab-overflow-empty"
          data-testid="tab-overflow-empty"
          aria-live="polite"
        >
          {filtered.length === 0 ? t('tabs.searchEmpty') : ''}
        </div>
      </div>
    </div>
  )
}
