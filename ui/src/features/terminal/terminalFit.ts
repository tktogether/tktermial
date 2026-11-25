//! 终端 fit 稳定性控制器（F5 Task 5a）。
//!
//! 诊断结论（resize-diagnosis.md）：窗口最大化/还原动画期间 `.terminal-host`
//! 会出现 `clientWidth=0` 的中间帧；FitAddon 在该帧 propose 出约 1 列，
//! `term.onResize` 立即把退化尺寸发给 PTY，远端 shell 按 1 列重绘并把逐字
//! 竖排固化进 xterm 缓冲。强制 reflow 不会恢复。
//!
//! 本模块把所有 fit 收敛到单一控制器：
//! - `fitNow()`：宿主 0/负/非有限尺寸、propose 缺失/非有限/低于
//!   `MIN_TERMINAL_COLS × MIN_TERMINAL_ROWS` 时一律不 fit；仅通过守卫后
//!   调用 `addon.fit()`，异常吞掉返回 false（容器尚不可量测不是错误）。
//! - `schedule()`：trailing debounce（默认 80ms），窗口动画中的连续尺寸
//!   变化只按最终尺寸 fit 一次。
//! - `dispose()`：清除未决定时器，并使后续 `fitNow()`/`schedule()` 全部失效
//!   （卸载后不得再触碰已 dispose 的 xterm）。
//!
//! 兼容无 `proposeDimensions` 的测试/替代 addon：以宿主像素阈值（宽高均
//! ≥32px）兜底，避免 0 宽 fit；真实 `FitAddon` 0.11.0 走 propose 路径。

/** 终端最小可用列数；低于此值视为退化尺寸，不发给 PTY。 */
export const MIN_TERMINAL_COLS = 20

/** 终端最小可用行数；低于此值视为退化尺寸，不发给 PTY。 */
export const MIN_TERMINAL_ROWS = 5

/** resize 结束后的 trailing debounce 时长（窗口动画约数十毫秒）。 */
export const TERMINAL_FIT_DEBOUNCE_MS = 80

/** 无 proposeDimensions 时的宿主像素下限（宽高均需满足）。 */
const MIN_HOST_PIXELS = 32

/** 可量测宿主（`.terminal-host` 等 HTMLElement 的结构子集）。 */
export interface TerminalFitTarget {
  clientWidth: number
  clientHeight: number
}

/** proposeDimensions 返回值（与 FitAddon 0.11.0 类型一致）。 */
export interface ProposedTerminalDimensions {
  cols: number
  rows: number
}

/** fit addon 的结构子集：真实 FitAddon 与测试桩均可传入。 */
export interface TerminalFitAddon {
  fit(): void
  proposeDimensions?(): ProposedTerminalDimensions | undefined
}

export interface TerminalFitControllerOptions {
  target: TerminalFitTarget
  addon: TerminalFitAddon
  /** 去抖时长（默认 `TERMINAL_FIT_DEBOUNCE_MS`）。 */
  delayMs?: number
}

export interface TerminalFitController {
  /** 立即尝试一次 fit；通过守卫并成功调用返回 true，跳过/异常返回 false。 */
  fitNow(): boolean
  /** 安排一次 trailing debounce fit（连续调用只保留最后一次）。 */
  schedule(): void
  /** 清除未决定时器；此后 schedule 不再生效。 */
  dispose(): void
}

/**
 * 创建终端 fit 控制器（不自动触发；首帧由调用方 `fitNow()`）。
 */
export function createTerminalFitController({
  target,
  addon,
  delayMs = TERMINAL_FIT_DEBOUNCE_MS,
}: TerminalFitControllerOptions): TerminalFitController {
  let timer: ReturnType<typeof setTimeout> | null = null
  let disposed = false

  const fitNow = (): boolean => {
    if (disposed) return false
    const width = target.clientWidth
    const height = target.clientHeight
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return false
    }
    if (typeof addon.proposeDimensions === 'function') {
      let proposed: ProposedTerminalDimensions | undefined
      try {
        proposed = addon.proposeDimensions()
      } catch {
        // 渲染器/样式尚未就绪：本轮不 fit，等下一次尺寸事件。
        return false
      }
      if (proposed === undefined || proposed === null) return false
      const { cols, rows } = proposed
      if (!Number.isFinite(cols) || !Number.isFinite(rows)) return false
      if (cols < MIN_TERMINAL_COLS || rows < MIN_TERMINAL_ROWS) return false
    } else if (width < MIN_HOST_PIXELS || height < MIN_HOST_PIXELS) {
      // 旧桩/替代 addon：没有 propose 能力时只做宿主像素兜底。
      return false
    }
    try {
      addon.fit()
      return true
    } catch {
      return false
    }
  }

  const schedule = (): void => {
    if (disposed) return
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      fitNow()
    }, delayMs)
  }

  const dispose = (): void => {
    disposed = true
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  return { fitNow, schedule, dispose }
}