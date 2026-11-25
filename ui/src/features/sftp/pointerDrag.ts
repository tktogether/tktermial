//! 内部跨栏拖拽（F5 Task 3 起由 HTML5 DnD 改为 Pointer Events）：
//!
//! 背景：Windows 上 Tauri 的系统文件拖入处理器会替换 WebView2 的
//! IDropTarget，页内 HTML5 拖拽在 dragstart 后不再派发 dragover/drop。
//! 为同时保留“系统拖入（真实路径）”与“内部跨栏拖拽”，内部拖拽改用
//! pointerdown/pointermove/pointerup 自实现：
//!
//! - 拖拽源：行上 `pointerdown` 登记候选；移动超过阈值（4px）才进入拖拽，
//!   普通点击/勾选不受影响；
//! - 指针安全（R1）：记录 pointerId 并对拖拽源 `setPointerCapture`；仅接受
//!   主键释放与同一 pointerId；`buttons===0`、`pointercancel`、
//!   `lostpointercapture`、窗口 `blur`/指针离开窗口、拖拽期间任何新
//!   pointerdown（同一/第二指针）均取消，不保留陈旧载荷；
//! - 落点：`document.elementFromPoint` + 最近 `[data-side]` 祖先判定栏位，
//!   只允许落到对侧栏；落点元素交给浏览器复用 `dropTargetDirectory`；
//! - 高亮：进入/离开/取消时向订阅者广播当前悬停侧；
//! - 拖拽结束后的 click 被一次性吞掉，避免“拖到对侧”后触发源行导航；
//!   目录等 rejected 拖拽越过阈值时同样吞掉本次 click；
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
  pointerId: number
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
  pointerId: number
  /** 接收 pointer capture 的元素（拖拽源行）；DOM 移除时 lostpointercapture 取消。 */
  capture: Element | null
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
  const current = drag
  window.removeEventListener('pointermove', onPointerMove, true)
  window.removeEventListener('pointerup', onPointerUp, true)
  window.removeEventListener('pointercancel', onPointerCancel, true)
  window.removeEventListener('keydown', onKeyDown, true)
  window.removeEventListener('pointerdown', onAnyPointerDown, true)
  window.removeEventListener('pointerout', onWindowPointerOut, true)
  window.removeEventListener('blur', onAbort)
  document.documentElement.removeEventListener('pointerleave', onAbort)
  if (current !== null && current.capture !== null) {
    current.capture.removeEventListener('lostpointercapture', onLostPointerCapture)
    try {
      if (
        typeof current.capture.hasPointerCapture === 'function' &&
        current.capture.hasPointerCapture(current.pointerId)
      ) {
        current.capture.releasePointerCapture(current.pointerId)
      }
    } catch {
      // 元素已从 DOM 移除/指针已失效：无需释放。
    }
  }
  document.body.classList.remove('tk-pointer-drag')
  drag = null
  emitHover(null)
}

function onPointerMove(event: PointerEvent): void {
  if (drag === null || event.pointerId !== drag.pointerId) return
  // 指针已无按键（在窗口外释放/系统取消）：立即丢弃载荷，不做落点判断。
  if (event.buttons === 0) {
    cleanup()
    return
  }
  // 移出窗口边界：取消，避免保留陈旧载荷后在重新进入时误落点。
  if (
    window.innerWidth > 0 &&
    window.innerHeight > 0 &&
    (event.clientX < 0 ||
      event.clientY < 0 ||
      event.clientX > window.innerWidth ||
      event.clientY > window.innerHeight)
  ) {
    cleanup()
    return
  }
  if (!drag.active) {
    const dx = event.clientX - drag.startX
    const dy = event.clientY - drag.startY
    if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return
    if (drag.rejected === true) {
      const notify = drag.onRejected
      // 目录等不可拖拽项：本次手势不产生落点，但同样不得触发源行 click。
      suppressNextClick()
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
  if (drag === null || event.pointerId !== drag.pointerId) return
  // 只接受主键释放；右键/中键释放一律取消，不得触发 drop。
  if (event.button !== 0) {
    cleanup()
    return
  }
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

function onPointerCancel(event: PointerEvent): void {
  if (drag === null || event.pointerId !== drag.pointerId) return
  cleanup()
}

/** 失焦/指针离开窗口/DOM 捕获丢失：无条件取消（不依赖 pointerId）。 */
function onAbort(): void {
  if (drag === null) return
  cleanup()
}

function onLostPointerCapture(): void {
  // 仅当仍处于本拖拽才取消；cleanup 会先移除监听，避免自身释放触发递归。
  onAbort()
}

/** 拖拽期间任何新 pointerdown（同一/第二指针、右键按下）一律取消。
 * 初始按下在监听注册之前发生（capture 阶段已过），不会自我取消。 */
function onAnyPointerDown(): void {
  if (drag === null) return
  cleanup()
}

/** 指针离开窗口（relatedTarget=null）：取消；普通元素间移动不触发。 */
function onWindowPointerOut(event: PointerEvent): void {
  if (drag === null || event.pointerId !== drag.pointerId) return
  if (event.relatedTarget !== null) return
  cleanup()
}

function onKeyDown(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return
  event.preventDefault()
  event.stopPropagation()
  cleanup()
}

/** 拖拽源元素：优先行自身（子元素可能随虚拟滚动卸载）。 */
function captureElementFor(target: EventTarget | null): Element | null {
  if (!(target instanceof Element)) return null
  return target.closest('.sftp-row') ?? target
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
  const capture = captureElementFor(press.target)
  drag = {
    ...source,
    pointerId: press.pointerId,
    capture,
    startX: press.clientX,
    startY: press.clientY,
    active: false,
  }
  if (capture !== null && typeof capture.setPointerCapture === 'function') {
    try {
      capture.setPointerCapture(press.pointerId)
    } catch {
      // 合成事件/指针已失效：仍用窗口监听完成拖拽，释放时不强行 capture。
    }
  }
  capture?.addEventListener('lostpointercapture', onLostPointerCapture)
  window.addEventListener('pointermove', onPointerMove, true)
  window.addEventListener('pointerup', onPointerUp, true)
  window.addEventListener('pointercancel', onPointerCancel, true)
  window.addEventListener('keydown', onKeyDown, true)
  // 拖拽期间任何新按下（同一/第二指针、右键按下）取消旧拖拽；
  // 初始按下早于本监听注册，不会自我取消。
  window.addEventListener('pointerdown', onAnyPointerDown, true)
  // 指针离开窗口：pointerout（relatedTarget=null）+ documentElement
  // pointerleave 双保险；普通子元素间移动不会命中。
  window.addEventListener('pointerout', onWindowPointerOut, true)
  document.documentElement.addEventListener('pointerleave', onAbort)
  // 窗口失焦（拖出应用/Alt+Tab）统一取消，避免高亮与光标残留。
  window.addEventListener('blur', onAbort)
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