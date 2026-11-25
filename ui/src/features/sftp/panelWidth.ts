//! 文件栏宽度规则（F5 Task 5a）。
//!
//! 诊断结论：固定上限 520px 偏紧（文件双栏每侧仅 260px，名称大量省略）；
//! 而小窗下无条件放宽会把终端挤到不可用（900×600 + 520px 侧栏时终端仅
//! 176px）。因此宽度分两层：
//! - 用户期望宽度：280–640px，持久化到 `tk-sftppanel-width`；
//! - 渲染宽度：`min(期望宽度, max(280, min(640, 可用宽度 - 480)))`，
//!   始终为终端预留至少 480px；父容器尚不可测（0/NaN）时保持 640 上限，
//!   避免首帧/测试环境缩成 280。
//!
//! 本模块只做纯计算，便于单元测试；侧栏/窗口跟随由 SftpPanel 的
//! ResizeObserver 驱动。

/** 文件栏最小宽度（px）。 */
export const PANEL_WIDTH_MIN = 280

/** 文件栏最大宽度（px）。 */
export const PANEL_WIDTH_MAX = 640

/** 文件栏默认宽度（px）。 */
export const PANEL_WIDTH_DEFAULT = 320

/** 终端至少保留的可用宽度（px）；用于按父容器宽度夹取文件栏。 */
export const TERMINAL_MIN_WIDTH = 480

/** 期望宽度夹取：非有限值回默认，夹到 280–640（取整像素）。 */
export function clampPanelWidth(width: number): number {
  if (!Number.isFinite(width)) return PANEL_WIDTH_DEFAULT
  return Math.min(PANEL_WIDTH_MAX, Math.max(PANEL_WIDTH_MIN, Math.round(width)))
}

/** 按可用宽度计算文件栏上限：预留终端最小宽度，下限 280、上限 640。 */
export function maxPanelWidth(availableWidth: number): number {
  if (!Number.isFinite(availableWidth) || availableWidth <= 0) return PANEL_WIDTH_MAX
  return Math.max(
    PANEL_WIDTH_MIN,
    Math.min(PANEL_WIDTH_MAX, Math.floor(availableWidth - TERMINAL_MIN_WIDTH)),
  )
}

/** 渲染宽度：先夹取期望宽度，再按可用宽度上限夹取（不修改期望值本身）。 */
export function resolvePanelWidth(desiredWidth: number, availableWidth: number): number {
  return Math.min(clampPanelWidth(desiredWidth), maxPanelWidth(availableWidth))
}