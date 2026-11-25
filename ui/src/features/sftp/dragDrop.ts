//! 跨栏拖拽公共件（M2a Task 9；F5 Task 3 改为 Pointer Events 自实现）：
//! 载荷类型、目标目录解析、路径拼接与名称安全。
//!
//! - F5 Task 3 起内部跨栏拖拽不再使用 HTML5 DnD / dataTransfer：Windows 上
//!   Tauri 系统拖入处理器会替换 WebView2 的 IDropTarget，页内 dragover/drop
//!   不再派发。载荷由 `pointerDrag.ts` 在拖拽源直接构造并传给对侧处理器，
//!   结构与本模块的 `LocalDragPayload` / `RemoteDragPayload` 一致；
//!   原 `application/x-tk-*` MIME 常量已删除（无引用）；
//! - drop 目标目录：目录行取其 `data-path`，文件行/列表空白/工具栏取
//!   当前路径（由调用方传入）；
//! - 名称安全：拖拽载荷的 `name` 必须是单层文件名（拒绝空、`.`、`..`、
//!   含 `/` 或 `\`），防止远端可控名称在下载时写出本地目标目录。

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
  /** F5 R2：是否为普通文件/链接（旧载荷缺省视为普通文件/非链接）。 */
  isFile?: boolean
  isSymlink?: boolean
}

/** 远端拖拽源载荷（后端行字段直通，保持 snake_case）。 */
export interface RemoteDragPayload {
  path: string
  name: string
  is_dir: boolean
  /** 文件大小（入队登记用；旧载荷缺省按 0）。 */
  size?: number
  /** F5 R2：是否为普通文件/链接（旧载荷缺省视为普通文件/非链接）。 */
  is_file?: boolean
  is_symlink?: boolean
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

/**
 * 本地源载荷守卫（F5 R2）：字段/名称/类型校验；显式 `isFile=false` 或
 * `isSymlink=true` 一律拒绝（特殊文件/链接不得入队）。旧载荷缺省视为
 * 普通文件/非链接。
 */
export function isLocalDragPayload(value: unknown): value is LocalDragPayload {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.path === 'string' &&
    typeof record.name === 'string' &&
    isSafeEntryName(record.name) &&
    typeof record.isDir === 'boolean' &&
    (record.isFile === undefined || typeof record.isFile === 'boolean') &&
    (record.isSymlink === undefined || typeof record.isSymlink === 'boolean') &&
    record.isFile !== false &&
    record.isSymlink !== true
  )
}

/** 远端源载荷守卫（F5 R2）：同上，字段为 snake_case。 */
export function isRemoteDragPayload(value: unknown): value is RemoteDragPayload {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.path === 'string' &&
    typeof record.name === 'string' &&
    isSafeEntryName(record.name) &&
    typeof record.is_dir === 'boolean' &&
    (record.size === undefined ||
      (typeof record.size === 'number' &&
        Number.isFinite(record.size) &&
        record.size >= 0)) &&
    (record.is_file === undefined || typeof record.is_file === 'boolean') &&
    (record.is_symlink === undefined ||
      typeof record.is_symlink === 'boolean') &&
    record.is_file !== false &&
    record.is_symlink !== true
  )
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