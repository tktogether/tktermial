//! 大目录虚拟滚动（F5 Task 2）：固定行高窗口化 + overscan。
//!
//! 规则（brief 为唯一需求源）：
//! - 本地/远端文件列表固定行高 36px；只渲染视口 + 上下 overscan（8 行），
//!   其余行由上下占位承担总高度（`总高度 = 行数 × 行高`）；
//! - 排序/过滤/选择/全选/批量/目录树/拖拽/右键菜单仍基于完整列表（调用方
//!   传入完整 `sortedEntries` 参与数据逻辑），窗口只决定 DOM 渲染切片；
//! - 视口高度由 `ResizeObserver` 监听；不可用或尚未测量（jsdom、
//!   `clientHeight = 0`）时固定回退 50 行，避免 1k/10k 测试一次性渲染全部；
//! - `scrollTop` 超出可滚动范围（过滤后总高度变小、旧上下文恢复值过大）时
//!   只在窗口计算内 clamp，不改写调用方的滚动上下文；
//! - 行高常量与 `components.css` 的 `.sftp-row` 高度保持一致；行同时以内联
//!   高度使用该常量，CSS 仅作无 JS 时的兜底，避免 CSS/JS 漂移导致占位误差。
//!
//! 已知限制：列表行本身没有 roving tabindex（焦点在复选框/动作按钮上）。
//! 键盘焦点位于某行复选框时，若用户滚动使该行移出窗口，行会被卸载、焦点
//! 丢失；选择集与批量动作仍基于完整列表，不受虚拟化影响。

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefCallback,
  type UIEvent,
} from 'react'

/** 文件列表固定行高（px）；与 `components.css` 的 `.sftp-row` 一致。 */
export const SFTP_ROW_HEIGHT = 36
/** 视口上下额外渲染的缓冲行数。 */
export const SFTP_OVERSCAN_ROWS = 8
/** 视口高度不可用（jsdom/未测量）时按 50 行估算。 */
export const VIRTUAL_FALLBACK_VIEWPORT_ROWS = 50

/** 窗口化结果：渲染切片 `[start, end)` 与上下占位（px）。 */
export interface VirtualListWindow {
  /** 首个渲染行的完整列表索引。 */
  start: number
  /** 渲染切片的结束索引（不含）。 */
  end: number
  /** 上方占位高度（px）：未渲染的前置行总高度。 */
  paddingTop: number
  /** 下方占位高度（px）：未渲染的后置行总高度。 */
  paddingBottom: number
  /** 完整列表总高度（px）。 */
  totalHeight: number
  /** 生效行高（px）。 */
  rowHeight: number
}

export interface VirtualWindowInput {
  /** 完整列表行数（排序/过滤后的可见条目数）。 */
  count: number
  /** 当前滚动位置（px）；非法值按 0 处理。 */
  scrollTop: number
  /** 视口高度（px）；<= 0 或非有限值按回退行数估算。 */
  viewportHeight: number
  /** 行高（px，缺省 36）。 */
  rowHeight?: number
  /** overscan 行数（缺省 8）。 */
  overscan?: number
  /** 视口不可用时的回退行数（缺省 50）。 */
  fallbackViewportRows?: number
}

function normalizeCount(count: number): number {
  return Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0
}

function normalizePositive(
  value: number | undefined,
  fallback: number,
): number {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? value
    : fallback
}

function normalizeOverscan(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : SFTP_OVERSCAN_ROWS
}

/**
 * 计算虚拟窗口（纯函数）。
 *
 * - 空列表返回全 0；
 * - `scrollTop` 先归一（负值/非有限值 → 0），再 clamp 到
 *   `[0, 总高度 - 视口高度]`，因此过滤后总高度变小时窗口落在末尾而非空白；
 * - `start = max(0, 首行 - overscan)`、`end = min(行数, 末行 + 1 + overscan)`。
 */
export function computeVirtualWindow(input: VirtualWindowInput): VirtualListWindow {
  const rowHeight = normalizePositive(input.rowHeight, SFTP_ROW_HEIGHT)
  const overscan = normalizeOverscan(input.overscan)
  const fallbackRows = normalizePositive(
    input.fallbackViewportRows,
    VIRTUAL_FALLBACK_VIEWPORT_ROWS,
  )
  const count = normalizeCount(input.count)
  const totalHeight = count * rowHeight
  if (count === 0) {
    return {
      start: 0,
      end: 0,
      paddingTop: 0,
      paddingBottom: 0,
      totalHeight: 0,
      rowHeight,
    }
  }
  const viewportHeight = normalizePositive(
    input.viewportHeight,
    fallbackRows * rowHeight,
  )
  const rawScrollTop =
    Number.isFinite(input.scrollTop) && input.scrollTop > 0 ? input.scrollTop : 0
  const maxScrollTop = Math.max(0, totalHeight - viewportHeight)
  const scrollTop = Math.min(rawScrollTop, maxScrollTop)
  const firstVisible = Math.min(
    count - 1,
    Math.floor(scrollTop / rowHeight),
  )
  const visibleRows = Math.max(1, Math.ceil(viewportHeight / rowHeight))
  const lastVisibleExclusive = Math.min(count, firstVisible + visibleRows)
  const start = Math.max(0, firstVisible - overscan)
  const end = Math.min(count, lastVisibleExclusive + overscan)
  return {
    start,
    end,
    paddingTop: start * rowHeight,
    paddingBottom: (count - end) * rowHeight,
    totalHeight,
    rowHeight,
  }
}

export interface UseVirtualListOptions {
  /** 完整列表行数（排序/过滤后的可见条目数，不是渲染切片长度）。 */
  count: number
  /** 滚动位置变化回调（写入视图上下文；不参与窗口计算的状态同步）。 */
  onScrollTopChange?: (scrollTop: number) => void
}

export interface UseVirtualListResult {
  /** 滚动容器 ref（callback ref：挂载/卸载时重测视口并恢复滚动位置）。 */
  listRef: RefCallback<HTMLDivElement>
  /** 当前窗口化切片与占位。 */
  range: VirtualListWindow
  /** 滚动容器 onScroll：更新窗口并回调调用方。 */
  handleScroll: (event: UIEvent<HTMLDivElement>) => void
  /** 设置滚动位置（同时写 DOM 与窗口状态；缺省用于恢复上下文滚动）。 */
  scrollTo: (scrollTop: number) => void
  /** 回到顶部（目录切换用；旧滚动位置不带入新目录）。 */
  resetScroll: () => void
}

/**
 * 虚拟列表运行时：持有滚动容器、视口高度与滚动位置，返回渲染窗口。
 *
 * 滚动位置只保存在本 hook（不写回视图上下文以外的组件状态）；列表因
 * loading/刷新卸载后重新挂载时，会把内存位置写回新 DOM 节点，保证“刷新
 * 保留滚动位置”。目录切换由调用方 `resetScroll()` 明确回到顶部。
 *
 * 节点保存在 ref（不放进 state）：DOM 节点是可变外部对象，避免渲染期
 * 依赖/修改 state 中的元素；`elementEpoch` 只用于在挂载/卸载时触发重测。
 */
export function useVirtualList({
  count,
  onScrollTopChange,
}: UseVirtualListOptions): UseVirtualListResult {
  const [scrollTop, setScrollTopState] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(0)
  const [elementEpoch, setElementEpoch] = useState(0)
  const listElementRef = useRef<HTMLDivElement | null>(null)
  // 同步镜像：DOM 重挂载时读取最新值，不依赖渲染时序。
  const scrollTopRef = useRef(0)
  const onScrollTopChangeRef = useRef(onScrollTopChange)
  useEffect(() => {
    onScrollTopChangeRef.current = onScrollTopChange
  }, [onScrollTopChange])

  const listRef = useCallback<RefCallback<HTMLDivElement>>((node) => {
    listElementRef.current = node
    setElementEpoch((epoch) => epoch + 1)
  }, [])

  useLayoutEffect(() => {
    const element = listElementRef.current
    if (element === null) return
    // 刷新/加载完成后列表节点会重建：把内存滚动位置写回新节点，避免窗口
    // 状态与 DOM scrollTop 脱节。
    if (element.scrollTop !== scrollTopRef.current) {
      element.scrollTop = scrollTopRef.current
    }
    const measure = (): void => {
      setViewportHeight(element.clientHeight)
    }
    measure()
    if (typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => {
      observer.disconnect()
    }
  }, [elementEpoch])

  const handleScroll = useCallback((event: UIEvent<HTMLDivElement>): void => {
    const next = event.currentTarget.scrollTop
    scrollTopRef.current = next
    setScrollTopState(next)
    onScrollTopChangeRef.current?.(next)
  }, [])

  const scrollTo = useCallback((next: number): void => {
    scrollTopRef.current = next
    setScrollTopState(next)
    const element = listElementRef.current
    if (element !== null) element.scrollTop = next
  }, [])

  const resetScroll = useCallback((): void => {
    scrollTopRef.current = 0
    setScrollTopState(0)
    const element = listElementRef.current
    if (element !== null) element.scrollTop = 0
  }, [])

  const range = useMemo(
    () =>
      computeVirtualWindow({
        count,
        scrollTop,
        viewportHeight,
      }),
    [count, scrollTop, viewportHeight],
  )

  return { listRef, range, handleScroll, scrollTo, resetScroll }
}