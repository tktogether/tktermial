//! 共享应用内右键菜单（H1）：目录树/台账统一实现，替代两处重复的
//! `.ctx-menu` 标记与各自的事件监听。
//!
//! 交互协议：
//! - `role="menu"` / `role="menuitem"`；打开聚焦首个可用项（禁用项跳过）；
//! - ArrowUp/Down 循环、Home/End 首末、Enter/Space 执行、Esc 关闭、Tab 关闭
//!   （不拦截默认 Tab，关闭后由来源元素继续原生焦点顺序）；
//! - 点击外部（捕获阶段 pointerdown/click）/窗口 resize / 任意滚动 /
//!   其他区域 contextmenu 关闭（外部 stopPropagation 不影响）；菜单内部
//!   点击不关闭；
//! - 可选 `ignorePointerDownRef`：指定触发元素（及其后代）上的
//!   pointerdown/click 视为“由调用方自行处理”（如台账“更多”按钮的再次
//!   点击关闭），不触发外部关闭；其他外部按钮仍照常关闭；
//! - 近右/下窗沿向左/上翻转，并夹紧在视口内（4px 边距）；
//! - Esc/Tab/执行条目后焦点归还来源（`returnFocusRef`）；外部点击不抢焦点。
//!
//! 只做菜单外壳：动作由调用方提供，不复制业务逻辑；不引浮层库与原生菜单。

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react'
import { ALERT_DIALOG_OPEN_EVENT } from './alertDialogStack'
import { APP_LOCK_UI_CLOSE_EVENT } from '../features/appLock/api'
import {
  isUpdatePromptOpen,
  UPDATE_PROMPT_OPEN_EVENT,
} from './updatePromptGuard'
import { QUICK_COMMAND_PALETTE_OPEN_EVENT } from './quickCommandPaletteGuard'

/** 菜单条目：文案 + 动作；danger=删除类，disabled=当前不可用（跳过键盘焦点）。 */
export interface ContextMenuEntry {
  label: string
  action: () => void
  danger?: boolean
  disabled?: boolean
  title?: string
  /** 禁用原因等补充说明的 visually-hidden 文本 id（aria-describedby）。 */
  descriptionId?: string
}

export interface ContextMenuProps {
  open: boolean
  /** 屏幕坐标（viewport，与 position: fixed 一致）。 */
  x: number
  y: number
  entries: ContextMenuEntry[]
  onClose: () => void
  /** 关闭后回焦来源（行/按钮/滚动容器）。 */
  returnFocusRef?: RefObject<HTMLElement | null>
  /** 触发元素：其（含后代）pointerdown/click 不触发外部关闭，由调用方
   * 自行处理开关（避免“pointerdown 关闭后 click 又重开”）。 */
  ignorePointerDownRef?: RefObject<HTMLElement | null>
  /** 可访问名称（role=menu 的 aria-label）。 */
  label?: string
  /** 附加类名（如台账 more-menu 的既有 `.ledger-more`）。 */
  className?: string
  testId?: string
}

/** 未布局环境（jsdom）的尺寸回退：`.ctx-item` 36px 行高 + 菜单上下 4px。 */
const ITEM_HEIGHT = 36
const MENU_PADDING_Y = 8
const MENU_WIDTH_FALLBACK = 160
const VIEWPORT_MARGIN = 4

export default function ContextMenu({
  open,
  x,
  y,
  entries,
  onClose,
  returnFocusRef,
  ignorePointerDownRef,
  label,
  className,
  testId = 'context-menu',
}: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null)
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([])
  const [pos, setPos] = useState({ left: x, top: y })

  /** 关闭前回焦来源：来源已卸载/失联时保持现状（不把焦点丢到 body）。 */
  const restoreFocus = useCallback((): void => {
    const target = returnFocusRef?.current
    if (target !== null && target !== undefined && target.isConnected) {
      target.focus({ preventScroll: true })
    }
  }, [returnFocusRef])

  // N-06：alertdialog 打开时关闭任意右键菜单（60 层不得覆盖后开的
  // alertdialog），并回焦来源元素；关闭路径与 Esc 一致。
  useEffect(() => {
    if (!open) return
    const closeForAlertDialog = (): void => {
      restoreFocus()
      onClose()
    }
    window.addEventListener(ALERT_DIALOG_OPEN_EVENT, closeForAlertDialog)
    window.addEventListener(APP_LOCK_UI_CLOSE_EVENT, closeForAlertDialog)
    return () => {
      window.removeEventListener(ALERT_DIALOG_OPEN_EVENT, closeForAlertDialog)
      window.removeEventListener(APP_LOCK_UI_CLOSE_EVENT, closeForAlertDialog)
    }
  }, [open, onClose, restoreFocus])

  // N-09：更新提示（z=55）为系统级顶层，右键菜单（z=60）不得与其并存。
  // 提示已打开时菜单不打开（立即关闭），提示随后打开时关闭并回焦来源。
  useEffect(() => {
    if (!open) return
    if (isUpdatePromptOpen()) {
      restoreFocus()
      onClose()
      return
    }
    const closeForUpdatePrompt = (): void => {
      restoreFocus()
      onClose()
    }
    window.addEventListener(UPDATE_PROMPT_OPEN_EVENT, closeForUpdatePrompt)
    return () =>
      window.removeEventListener(UPDATE_PROMPT_OPEN_EVENT, closeForUpdatePrompt)
  }, [open, onClose, restoreFocus])

  // M2c Task 3 F1：命令面板（z=40）打开时，菜单（z=60）不得覆盖面板或
  // 截获 Esc；关闭并回焦来源（面板随后聚焦搜索框）。
  useEffect(() => {
    if (!open) return
    const closeForQuickCommandPalette = (): void => {
      restoreFocus()
      onClose()
    }
    window.addEventListener(
      QUICK_COMMAND_PALETTE_OPEN_EVENT,
      closeForQuickCommandPalette,
    )
    return () =>
      window.removeEventListener(
        QUICK_COMMAND_PALETTE_OPEN_EVENT,
        closeForQuickCommandPalette,
      )
  }, [open, onClose, restoreFocus])

  // 打开/换锚点：按实际菜单尺寸在近右/下窗沿翻转并夹紧视口。
  useLayoutEffect(() => {
    if (!open) return
    const rect = menuRef.current?.getBoundingClientRect()
    const width = rect !== undefined && rect.width > 0 ? rect.width : MENU_WIDTH_FALLBACK
    const fallbackHeight = entries.length * ITEM_HEIGHT + MENU_PADDING_Y
    const height = rect !== undefined && rect.height > 0 ? rect.height : fallbackHeight
    let left = x
    let top = y
    if (x + width > window.innerWidth) left = x - width
    if (y + height > window.innerHeight) top = y - height
    left = Math.max(VIEWPORT_MARGIN, Math.min(left, window.innerWidth - width - VIEWPORT_MARGIN))
    top = Math.max(VIEWPORT_MARGIN, Math.min(top, window.innerHeight - height - VIEWPORT_MARGIN))
    setPos({ left, top })
  }, [open, x, y, entries.length])

  // 打开（或换锚点）后聚焦首个可用项；全部禁用时聚焦菜单壳，方向键仍可用。
  useEffect(() => {
    if (!open) return
    const firstEnabled = entries.findIndex((entry) => entry.disabled !== true)
    const target = firstEnabled >= 0 ? itemRefs.current[firstEnabled] : menuRef.current
    target?.focus({ preventScroll: true })
    // entries 由打开时快照提供；仅 open/锚点变化触发聚焦，避免父级普通重渲染
    // 把焦点拉回首项、破坏方向键导航。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, x, y])

  // 外部点击/指针按下/右键/滚动/窗口尺寸变化关闭；点击菜单内部不关闭
  // （菜单根 stopPropagation）。监听固定在 window 捕获阶段：外部目标在冒泡
  // 阶段 stopPropagation（行/按钮的既有阻断）时，外部点击仍能关闭菜单。
  // 触发元素（ignorePointerDownRef）上的 pointerdown/click 交给调用方
  // 处理开关，不做外部关闭。
  useEffect(() => {
    if (!open) return
    const isInside = (target: EventTarget | null): boolean =>
      menuRef.current !== null && target instanceof Node && menuRef.current.contains(target)
    const isTrigger = (target: EventTarget | null): boolean => {
      const trigger = ignorePointerDownRef?.current
      return (
        trigger !== null &&
        trigger !== undefined &&
        target instanceof Node &&
        trigger.contains(target)
      )
    }
    const closeIfOutside = (event: Event): void => {
      if (isInside(event.target) || isTrigger(event.target)) return
      onClose()
    }
    const onScroll = (): void => onClose()
    const onResize = (): void => onClose()
    window.addEventListener('pointerdown', closeIfOutside, true)
    window.addEventListener('click', closeIfOutside, true)
    window.addEventListener('contextmenu', closeIfOutside, true)
    // 滚动关闭覆盖树/台账/文件列表：任何滚动容器（捕获）滚动即关闭。
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('pointerdown', closeIfOutside, true)
      window.removeEventListener('click', closeIfOutside, true)
      window.removeEventListener('contextmenu', closeIfOutside, true)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
    }
  }, [open, onClose, ignorePointerDownRef])

  /** 可用项索引（Arrow/Home/End 的移动域）。 */
  const enabledIndexes = (): number[] =>
    entries.reduce<number[]>((indexes, entry, index) => {
      if (entry.disabled !== true) indexes.push(index)
      return indexes
    }, [])

  const focusAt = (index: number): void => {
    itemRefs.current[index]?.focus({ preventScroll: true })
  }

  const moveFocus = (delta: 1 | -1): void => {
    const enabled = enabledIndexes()
    if (enabled.length === 0) return
    const current = enabled.findIndex((index) => itemRefs.current[index] === document.activeElement)
    const next =
      current === -1
        ? delta === 1
          ? enabled[0]
          : enabled[enabled.length - 1]
        : enabled[(current + delta + enabled.length) % enabled.length]
    focusAt(next)
  }

  const focusEdge = (edge: 'first' | 'last'): void => {
    const enabled = enabledIndexes()
    if (enabled.length === 0) return
    focusAt(edge === 'first' ? enabled[0] : enabled[enabled.length - 1])
  }

  /** 执行条目：先回焦来源，再关闭，最后执行业务动作（确认框/表单接管后续焦点）。 */
  const activate = (entry: ContextMenuEntry): void => {
    if (entry.disabled === true) return
    restoreFocus()
    onClose()
    entry.action()
  }

  const closeWithFocus = (): void => {
    restoreFocus()
    onClose()
  }

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      event.stopPropagation()
      moveFocus(1)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      event.stopPropagation()
      moveFocus(-1)
    } else if (event.key === 'Home') {
      event.preventDefault()
      event.stopPropagation()
      focusEdge('first')
    } else if (event.key === 'End') {
      event.preventDefault()
      event.stopPropagation()
      focusEdge('last')
    } else if (event.key === 'Enter' || event.key === ' ') {
      const index = itemRefs.current.findIndex((item) => item === document.activeElement)
      if (index === -1) return
      // 阻断全局 Enter/Space 与按钮原生二次激活，由本组件单次执行。
      event.preventDefault()
      event.stopPropagation()
      activate(entries[index])
    } else if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeWithFocus()
    } else if (event.key === 'Tab') {
      // 不拦截默认 Tab：关闭后浏览器从回焦来源继续原生顺序。
      event.stopPropagation()
      closeWithFocus()
    }
  }

  if (!open) return null

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label={label}
      data-testid={testId}
      className={className === undefined ? 'ctx-menu' : `ctx-menu ${className}`}
      style={{ left: pos.left, top: pos.top }}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      // 点击菜单内部不触发外部关闭，也不冒泡到宿主行/滚动容器。
      onClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => {
        event.preventDefault()
        event.stopPropagation()
      }}
    >
      {entries.map((entry, index) => (
        <button
          key={`${index}-${entry.label}`}
          ref={(element) => {
            itemRefs.current[index] = element
          }}
          type="button"
          role="menuitem"
          className={`ctx-item${entry.danger === true ? ' danger' : ''}`}
          title={entry.title}
          aria-describedby={entry.descriptionId}
          disabled={entry.disabled === true}
          onClick={() => activate(entry)}
        >
          {entry.label}
        </button>
      ))}
    </div>
  )
}