//! 跨栏拖拽公共件（M2a Task 9）：MIME 常量、载荷读取、目标目录解析、
//! 路径拼接与入栏高亮计数。
//!
//! - 拖拽源 MIME 为跨栏契约：本地 → 远端 `application/x-tk-local`，
//!   远端 → 本地 `application/x-tk-remote`；
//! - drop 目标目录：目录行取其 `data-path`，文件行/列表空白/工具栏取
//!   当前路径（由调用方传入）；
//! - 入栏高亮用 enter/leave 计数：子元素间移动会成对触发 enter/leave，
//!   计数归零才熄灭，避免拖拽经过行/图标时抖动。

import { useRef } from 'react'

/** 本地拖拽源 MIME（Task 9 契约）。 */
export const LOCAL_DRAG_MIME = 'application/x-tk-local'

/** 远端拖拽源 MIME（Task 9 契约）。 */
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
}

/** 入栏高亮信号：compatible 由调用方按 MIME 判定后传入。 */
export interface DragOverSignal {
  enter: (compatible: boolean) => void
  over: (compatible: boolean) => void
  leave: (compatible: boolean) => void
  reset: () => void
}

/**
 * 入栏高亮计数：进入子元素时 enter 与 leave 成对出现，深度归零才通知
 * 外部熄灭；只在实际状态变化时回调 `onChange`。
 */
export function useDragOverSignal(onChange?: (over: boolean) => void): DragOverSignal {
  const depth = useRef(0)
  const active = useRef(false)

  const emit = (next: boolean): void => {
    if (active.current === next) return
    active.current = next
    onChange?.(next)
  }

  return {
    enter: (compatible) => {
      if (!compatible) return
      depth.current += 1
      emit(true)
    },
    over: (compatible) => {
      if (!compatible) return
      emit(true)
    },
    leave: (compatible) => {
      if (!compatible) return
      depth.current = Math.max(0, depth.current - 1)
      if (depth.current === 0) emit(false)
    },
    reset: () => {
      depth.current = 0
      emit(false)
    },
  }
}

/** dataTransfer.types 是否声明了指定 MIME（大小写按契约全小写）。 */
export function hasDragMime(dataTransfer: DataTransfer | null, mime: string): boolean {
  if (dataTransfer === null) return false
  return Array.from(dataTransfer.types as ArrayLike<string>).includes(mime)
}

/** 读取 JSON 拖拽载荷；缺失/损坏返回 null（调用方按忽略处理）。 */
export function readDragPayload<T>(
  dataTransfer: DataTransfer | null,
  mime: string,
): T | null {
  if (dataTransfer === null) return null
  const raw = dataTransfer.getData(mime)
  if (raw === '') return null
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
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
