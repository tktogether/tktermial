//! 内部跨栏拖拽（F5 Task 3 起由 HTML5 DnD 改为 Pointer Events）：
//!
//! 背景：Windows 上 Tauri 的系统文件拖入处理器会替换 WebView2 的
//! IDropTarget，页内 HTML5 拖拽在 dragstart 后不再派发 dragover/drop。
//! 为同时保留“系统拖入（真实路径）”与“内部跨栏拖拽”，内部拖拽改用
//! pointerdown/pointermove/pointerup 自实现：
//!
//! - 拖拽源：行上 `pointerdown` 登记候选；移动超过阈值（4px）才进入拖拽，
//!   普通点击/勾选不受影响；
//! - 落点：`document.elementFromPoint` + 最近 `[data-side]` 祖先判定栏位，
//!   只允许落到对侧栏；落点元素交给浏览器复用 `dropTargetDirectory`；
//! - 高亮：进入/离开/取消时向订阅者广播当前悬停侧；
//! - 拖拽结束后的 click 被一次性吞掉，避免“拖到对侧”后触发源行导航；
//! - 目录等不可拖拽项由调用方传 `rejected`：越过阈值时回调提示并取消；
//! - Escape / pointercancel / 组件卸载统一取消，不残留监听或高亮。

/** 拖拽源侧。 */
export type InternalDragSide = 'local' | 'remote'

/** 拖拽源载荷（本地/远端 DTO 子集；结构校验由接收侧负责）。 */
export interface InternalDragSource<T> {
  side: InternalDragSide
  payload: T
  /** 不可拖拽项（目录等）：越过阈值时调用 `onRejected` 并取消。 */
  rejected?: boolean
  /** 不可拖拽项越过阈值时的提示回调（每次拖拽最多一次）。 */
  onRejected?: () => void
}

/** pointerdown 所需字段（React.PointerEvent 兼容；避免依赖 React 类型）。 */
export interface PointerPress {
  button: number
  clientX: number
  clientY: number
  target: EventTarget | null
}

/** 落点处理器：payload + 落点元素（null 表示栏内但无具体元素）。 */
export type InternalDropHandler<T> = (
  payload: T,
  element: Element | null,
) => void

/** 拖拽移动阈值（px）：低于该距离视为点击，不进入拖拽。 */
export const DRAG_THRESHOLD_PX = 4

type HoverListener = (side: InternalDragSide | null) => void

const dropHandlers: Record<InternalDragSide, InternalDropHandler<unknown> | null> = {
  local: null,
  remote: null,
}
const hoverListeners = new Set<HoverListener>()

interface ActiveDrag<T = unknown> extends InternalDragSource<T> {
  startX: number
  startY: number
  active: boolean
}

let drag: ActiveDrag | null = null
let hoverSide: InternalDragSide | null = null

function emitHover(next: InternalDragSide | null): void {
  if (hoverSide === next) return
  hoverSide = next
  for (const listener of hoverListeners) listener(next)
}

function sideAtPoint(
  x: number,
  y: number,
): { side: InternalDragSide | null; element: Element | null } {
  // 非浏览器/测试环境可能没有 elementFromPoint：视为栏外，不处理落下。
  if (typeof document.elementFromPoint !== 'function') {
    return { side: null, element: null }
  }
  const element = document.elementFromPoint(x, y)
  if (!(element instanceof Element)) return { side: null, element: null }
  const section = element.closest('[data-side="local"], [data-side="remote"]')
  const side = section?.getAttribute('data-side')
  return side === 'local' || side === 'remote'
    ? { side, element }
    : { side: null, element }
}

/** 吞掉拖拽结束后紧随的一次 click（源行导航/勾选不触发）。 */
function suppressNextClick(): void {
  const click = (event: MouseEvent): void => {
    event.preventDefault()
    event.stopPropagation()
  }
  const remove = (): void => {
    window.removeEventListener('click', click, true)
    window.removeEventListener('pointerdown', remove, true)
  }
  window.addEventListener('click', click, true)
  // click 未到达（拖拽落在窗口外等）时，下一次 pointerdown 兜底移除；
  // 再用 0ms 定时器兜底：拖拽后的合成 click 在同一任务内派发，晚到的
  // 用户点击（对话框按钮等）不得被吞掉。
  window.addEventListener('pointerdown', remove, true)
  window.setTimeout(remove, 0)
}

function cleanup(): void {
  window.removeEventListener('pointermove', onPointerMove, true)
  window.removeEventListener('pointerup', onPointerUp, true)
  window.removeEventListener('pointercancel', onPointerCancel, true)
  window.removeEventListener('keydown', onKeyDown, true)
  window.removeEventListener('blur', onPointerCancel)
  document.body.classList.remove('tk-pointer-drag')
  drag = null
  emitHover(null)
}

function onPointerMove(event: PointerEvent): void {
  if (drag === null) return
  if (!drag.active) {
    const dx = event.clientX - drag.startX
    const dy = event.clientY - drag.startY
    if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return
    if (drag.rejected === true) {
      const notify = drag.onRejected
      cleanup()
      notify?.()
      return
    }
    drag.active = true
    document.body.classList.add('tk-pointer-drag')
    // 拖拽期间不保留文本选区（跨行拖动会选中名称文本）。
    window.getSelection()?.removeAllRanges()
  }
  const { side } = sideAtPoint(event.clientX, event.clientY)
  emitHover(side === drag.side ? null : side)
}

function onPointerUp(event: PointerEvent): void {
  if (drag === null) return
  const current = drag
  const active = current.active
  cleanup()
  if (!active) return
  const { side, element } = sideAtPoint(event.clientX, event.clientY)
  if (side === null || side === current.side) return
  const handler = dropHandlers[side]
  if (handler === null) return
  suppressNextClick()
  handler(current.payload, element)
}

function onPointerCancel(): void {
  cleanup()
}

function onKeyDown(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return
  event.preventDefault()
  event.stopPropagation()
  cleanup()
}

/**
 * 登记内部拖拽源（行 pointerdown 调用）。只接受主键；交互控件（复选框/
 * 按钮/输入框）上的按下不启动拖拽。
 */
export function beginInternalDrag<T>(
  source: InternalDragSource<T>,
  press: PointerPress,
): void {
  if (press.button !== 0) return
  if (
    press.target instanceof Element &&
    press.target.closest('input, button, a, select, textarea, [contenteditable]') !== null
  ) {
    return
  }
  // 已有拖拽（异常未清理）：先取消，保证单一活动拖拽。
  if (drag !== null) cleanup()
  drag = {
    ...source,
    startX: press.clientX,
    startY: press.clientY,
    active: false,
  }
  window.addEventListener('pointermove', onPointerMove, true)
  window.addEventListener('pointerup', onPointerUp, true)
  window.addEventListener('pointercancel', onPointerCancel, true)
  window.addEventListener('keydown', onKeyDown, true)
  // 窗口失焦（拖出应用/Alt+Tab）统一取消，避免高亮与光标残留。
  window.addEventListener('blur', onPointerCancel)
}

/** 登记某侧的落点处理器（浏览器挂载时注册；返回注销函数）。 */
export function registerInternalDropHandler<T>(
  side: InternalDragSide,
  handler: InternalDropHandler<T>,
): () => void {
  dropHandlers[side] = handler as InternalDropHandler<unknown>
  return () => {
    if (dropHandlers[side] === (handler as InternalDropHandler<unknown>)) {
      dropHandlers[side] = null
    }
  }
}

/** 订阅悬停侧变化（DualPane 驱动 `data-drag-over`）；返回注销函数。 */
export function subscribeInternalDragHover(listener: HoverListener): () => void {
  hoverListeners.add(listener)
  return () => {
    hoverListeners.delete(listener)
  }
}

/** 取消当前内部拖拽（卸载/导航等场景；幂等）。 */
export function cancelInternalDrag(): void {
  if (drag === null) return
  cleanup()
}