//! 目录递归收集（F4 Task 2）：把选中目录展开为“目录计划 + 文件计划”。
//!
//! - 只收集元数据，不建目录、不入队；调用方先按 `directories` 顺序
//!   （父目录先于子目录，BFS）创建目标目录，再按 `files` 顺序逐文件入队；
//! - 空目录保留在 `directories`（调用方建目录后无需文件）；
//! - 不跟随任何链接类条目：本地/远端 `is_symlink=true`（符号链接；本地
//!   另含 Windows junction/mount point 等 reparse point）的文件/目录一律
//!   跳过并计数；远端 lstat 已把链接目录置 `is_dir=false`，本函数仍以
//!   `is_symlink` 为最终判定，避免任何调用方遗漏；
//! - 名称安全：每层条目名必须是单层名称（拒绝空、`.`、`..`、分隔符），
//!   不安全项不进入计划、不拼接目标路径；
//! - 失败隔离：单个目录读取失败/返回格式异常记入 `failures`，继续同级
//!   其他目录；超限（深度/节点）抛 `RecursionLimitError` 中止本次收集，
//!   由调用方汇总且不产生部分计划（收集发生在任何创建/入队之前）。

import { isSafeEntryName, joinLocalPath, joinRemotePath } from './dragDrop'

/** 单次递归的最大目录深度（根为 0；32 层足以覆盖常规工程目录）。 */
export const MAX_RECURSION_DEPTH = 32
/** 单次递归的最大节点数（目录 + 文件；防止异常大树拖垮 UI/IPC 队列）。 */
export const MAX_RECURSION_NODES = 5000
/** 非数组列表响应的失败占位（UI 映射为本地化“格式异常”）。 */
export const RECURSIVE_INVALID_LISTING = 'invalid directory listing'

/** 目录遍历所需的最小条目形状（本地/远端 DTO 结构兼容）。 */
export interface DirectoryWalkEntry {
  name: string
  path: string
  is_dir: boolean
  size: number
  /** 本地普通文件标记（F5 Task 3 R1）：`false` 表示 FIFO/设备等特殊文件，
   * 遍历跳过并计入 `special`；远端 DTO 无此字段（undefined 按普通文件）。 */
  is_file?: boolean
  /** 本地链接类标记（符号链接；Windows 含 junction/reparse point）。 */
  is_symlink?: boolean
}

/** 待创建的目录（relative 为相对选中根目录的 POSIX 路径，根为 ''）。 */
export interface PlannedDirectory {
  sourcePath: string
  relative: string
}

/** 待入队的文件（relative 为其父目录相对选中根目录的 POSIX 路径）。 */
export interface PlannedFile {
  sourcePath: string
  name: string
  relative: string
  size: number
}

/** 目录读取失败项（路径 + 原始错误；继续其他同级条目）。 */
export interface DirectoryWalkFailure {
  path: string
  error: string
}

/** 收集结果。 */
export interface CollectedDirectoryTree {
  /** 含选中根目录（relative=''），父目录先于子目录。 */
  directories: PlannedDirectory[]
  files: PlannedFile[]
  /** 因符号链接/Windows junction 等链接类条目被跳过的数量（文件与目录都计入）。 */
  symlinks: number
  /** 因特殊文件类型（FIFO/字符/块设备等，`is_file=false` 且非目录/链接）
   * 被跳过的数量（F5 Task 3 R1）。 */
  special: number
  /** 因名称不安全被跳过的条目数（含根目录）。 */
  unsafe: number
  /** 目录读取失败/格式异常（不中断其他分支）。 */
  failures: DirectoryWalkFailure[]
}

export type RecursionLimitKind = 'depth' | 'nodes'

/** 递归深度/节点超限；调用方按 kind 汇总并保留该选中项以便缩小范围重试。 */
export class RecursionLimitError extends Error {
  readonly kind: RecursionLimitKind

  constructor(kind: RecursionLimitKind) {
    super(`directory recursion limit exceeded: ${kind}`)
    this.name = 'RecursionLimitError'
    this.kind = kind
  }
}

export interface WalkOptions {
  maxDepth?: number
  maxNodes?: number
}

interface WalkNode {
  sourcePath: string
  relative: string
  depth: number
}

/** IPC/读取错误 → 文本（与浏览器 errorText 同语义）。 */
function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

/** 拼接相对 POSIX 路径（根相对路径为空）。 */
function childRelative(parent: string, name: string): string {
  return parent === '' ? name : `${parent}/${name}`
}

/** 本地目标路径：按相对 POSIX 目录逐段沿用基准分隔符拼接（可再带文件名）。 */
export function resolveLocalTarget(
  base: string,
  relative: string,
  name?: string,
): string {
  const parts = relative === '' ? [] : relative.split('/')
  if (name !== undefined) parts.push(name)
  return parts.reduce((path, part) => joinLocalPath(path, part), base)
}

/** 远端目标路径：按相对 POSIX 目录逐段拼接（根 `/` 不产生 `//`）。 */
export function resolveRemoteTarget(
  base: string,
  relative: string,
  name?: string,
): string {
  const parts = relative === '' ? [] : relative.split('/')
  if (name !== undefined) parts.push(name)
  return parts.reduce((path, part) => joinRemotePath(path, part), base)
}

/**
 * 收集目录树。`list` 为本地 `local_list_dir` 或远端 `remote_list` 的薄封装。
 * 超限抛 `RecursionLimitError`；其他失败按目录记录后继续。
 */
export async function collectDirectoryTree(
  root: { path: string; name: string },
  list: (path: string) => Promise<readonly DirectoryWalkEntry[]>,
  options: WalkOptions = {},
): Promise<CollectedDirectoryTree> {
  const maxDepth = options.maxDepth ?? MAX_RECURSION_DEPTH
  const maxNodes = options.maxNodes ?? MAX_RECURSION_NODES
  const tree: CollectedDirectoryTree = {
    directories: [],
    files: [],
    symlinks: 0,
    special: 0,
    unsafe: 0,
    failures: [],
  }
  // 根名称来自目录列表，仍做防御性校验：不安全名称不产生任何读取/计划。
  if (!isSafeEntryName(root.name)) {
    tree.unsafe = 1
    return tree
  }
  tree.directories.push({ sourcePath: root.path, relative: '' })

  const queue: WalkNode[] = [{ sourcePath: root.path, relative: '', depth: 0 }]
  let nodes = 0
  while (queue.length > 0) {
    const current = queue.shift() as WalkNode
    let entries: readonly DirectoryWalkEntry[]
    try {
      const response = await list(current.sourcePath)
      if (!Array.isArray(response)) {
        tree.failures.push({
          path: current.sourcePath,
          error: RECURSIVE_INVALID_LISTING,
        })
        continue
      }
      entries = response
    } catch (reason) {
      tree.failures.push({
        path: current.sourcePath,
        error: errorText(reason),
      })
      continue
    }

    for (const entry of entries) {
      nodes += 1
      if (nodes > maxNodes) throw new RecursionLimitError('nodes')
      if (
        typeof entry?.name !== 'string' ||
        typeof entry.path !== 'string' ||
        !isSafeEntryName(entry.name)
      ) {
        tree.unsafe += 1
        continue
      }
      // 不跟随符号链接（文件与目录都跳过；远端没有该字段时按普通条目）。
      if (entry.is_symlink === true) {
        tree.symlinks += 1
        continue
      }
      // 特殊文件（FIFO/字符/块设备等）：本地 DTO 显式 is_file=false；
      // 远端 DTO 无 is_file（undefined）时按普通文件处理。
      if (!entry.is_dir && entry.is_file === false) {
        tree.special += 1
        continue
      }
      const relative = childRelative(current.relative, entry.name)
      if (entry.is_dir) {
        if (current.depth + 1 > maxDepth) {
          throw new RecursionLimitError('depth')
        }
        tree.directories.push({ sourcePath: entry.path, relative })
        queue.push({
          sourcePath: entry.path,
          relative,
          depth: current.depth + 1,
        })
      } else {
        tree.files.push({
          sourcePath: entry.path,
          name: entry.name,
          relative: current.relative,
          size: Number.isFinite(entry.size) && entry.size > 0 ? entry.size : 0,
        })
      }
    }
  }
  return tree
}