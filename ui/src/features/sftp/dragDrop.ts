//! 跨栏拖拽公共件（M2a Task 9；F5 Task 3 改为 Pointer Events 自实现）：
//! 载荷类型、目标目录解析、路径拼接与名称安全。
//!
//! - F5 Task 3 起内部跨栏拖拽不再使用 HTML5 DnD / dataTransfer：Windows 上
//!   Tauri 系统拖入处理器会替换 WebView2 的 IDropTarget，页内 dragover/drop
//!   不再派发。载荷由 `pointerDrag.ts` 在拖拽源直接构造并传给对侧处理器，
//!   结构与本模块的 `LocalDragPayload` / `RemoteDragPayload` 一致；
//! - drop 目标目录：目录行取其 `data-path`，文件行/列表空白/工具栏取
//!   当前路径（由调用方传入）；
//! - 名称安全：拖拽载荷的 `name` 必须是单层文件名（拒绝空、`.`、`..`、
//!   含 `/` 或 `\`），防止远端可控名称在下载时写出本地目标目录。

/** 历史拖拽源 MIME（保留常量供旧文档/诊断引用；内部拖拽已不用 dataTransfer）。 */
export const LOCAL_DRAG_MIME = 'application/x-tk-local'

/** 历史拖拽源 MIME（同上）。 */
export const REMOTE_DRAG_MIME = 'application/x-tk-remote'

/** 拖拽动作提示条：message 为 i18n 文案，detail 为原始错误（title）。 */
export interface DropNotice {
  message: string
  detail?: string
}

/** 本地拖拽源载荷（字段名为跨栏契约，保持 camelCase）。 */
export interface LocalDragPayload {
  path: string
  name: string
  isDir: boolean
  size: number
}

/** 远端拖拽源载荷（后端行字段直通，保持 snake_case）。 */
export interface RemoteDragPayload {
  path: string
  name: string
  is_dir: boolean
  /** 文件大小（入队登记用；旧载荷缺省按 0）。 */
  size?: number
}

/**
 * 载荷名称安全校验：仅允许单层文件名。拒绝空名、`.`、`..` 以及含
 * `/` 或 `\` 的名称（同时覆盖 Windows 与 POSIX 分隔符），防止远端可控
 * 名称在本地拼接时越出目标目录。
 */
export function isSafeEntryName(name: string): boolean {
  if (name === '' || name === '.' || name === '..') return false
  return !name.includes('/') && !name.includes('\\')
}

/** drop 目标目录：目录行取该行路径，文件行与空白区取当前路径。 */
export function dropTargetDirectory(
  target: EventTarget | null,
  currentPath: string,
): string {
  if (!(target instanceof Element)) return currentPath
  const row = target.closest('.sftp-row[data-path][data-is-dir]')
  if (row === null || row.getAttribute('data-is-dir') !== '1') return currentPath
  const path = row.getAttribute('data-path')
  return path === null || path === '' ? currentPath : path
}

/** 远端 POSIX 路径拼接（根路径避免产生 `//name`）。 */
export function joinRemotePath(base: string, name: string): string {
  return base.endsWith('/') ? `${base}${name}` : `${base}/${name}`
}

/**
 * 本地路径拼接：沿用基准路径的分隔符形态（Windows 反斜杠 / POSIX 正斜杠）；
 * 根路径（含尾分隔符）直接拼接。
 */
export function joinLocalPath(base: string, name: string): string {
  if (base.endsWith('/') || base.endsWith('\\')) return `${base}${name}`
  const separator = base.includes('\\') ? '\\' : '/'
  return `${base}${separator}${name}`
}