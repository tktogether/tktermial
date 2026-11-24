//! 临时文件（.part）清理 IPC 封装（F2b Task 2）：
//!
//! 后端只接受当前目录的直接子项；本模块只负责命令参数与传输 store 保护
//! 快照，不做递归、不自行构造候选。错误统一归一为带文本 message 的
//! `Error`，供对话框以行内原因展示（不弹原生 alert）。
//!
//! 线格式：顶层命令参数按 Tauri 约定 camelCase（`protectedPaths` /
//! `sessionId`）；DTO 字段保持后端 serde 名称（`name` / `path` / `size`；
//! 删除报告 `deleted` / `failed[{name,error}]`）。

import { invoke } from '@tauri-apps/api/core'
import { useTransferStore } from './transferStore'

/** 清理对话框所属侧（本地/远端；仅影响调用哪组命令）。 */
export type PartCleanupSide = 'local' | 'remote'

/**
 * 单次删除的 basename 上限，与后端 `MAX_PART_DELETE_NAMES` 一致。
 * 前端只用于候选默认选择与提交保护；后端仍会独立校验。
 */
export const PART_DELETE_BATCH_LIMIT = 2000

/** 扫描候选：应用创建的 `.part` 文件（名称、完整路径、字节大小）。 */
export interface PartFile {
  name: string
  path: string
  size: number
}

/** 删除结果中的单项失败（部分成功不中断整批删除）。 */
export interface PartDeleteFailure {
  name: string
  error: string
}

/** 批量删除应答：实际删除的 basename 与逐项失败原因。 */
export interface PartDeleteReport {
  deleted: string[]
  failed: PartDeleteFailure[]
}

/** IPC 错误 → 文本（Tauri 拒绝值为字符串，前端 Error 取 message）。 */
function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

/** 统一把拒绝值转成 `Error(文本)`，调用方只需读取 message。 */
async function invokeParts<T>(command: string, args: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args)
  } catch (reason) {
    throw new Error(errorText(reason))
  }
}

/** 扫描本地当前目录的应用 `.part` 文件（保护项由后端排除）。 */
export async function scanLocalParts(
  dir: string,
  protectedPaths: string[],
): Promise<PartFile[]> {
  return invokeParts<PartFile[]>('local_scan_parts', { dir, protectedPaths })
}

/** 删除本地当前目录选中的 `.part` basename（部分失败返回报告）。 */
export async function deleteLocalParts(
  dir: string,
  names: string[],
  protectedPaths: string[],
): Promise<PartDeleteReport> {
  return invokeParts<PartDeleteReport>('local_delete_parts', {
    dir,
    names,
    protectedPaths,
  })
}

/** 扫描远端当前目录的应用 `.part` 文件（保护项由后端排除）。 */
export async function scanRemoteParts(
  sessionId: number,
  dir: string,
  protectedPaths: string[],
): Promise<PartFile[]> {
  return invokeParts<PartFile[]>('remote_scan_parts', {
    sessionId,
    dir,
    protectedPaths,
  })
}

/** 删除远端当前目录选中的 `.part` basename（部分失败返回报告）。 */
export async function deleteRemoteParts(
  sessionId: number,
  dir: string,
  names: string[],
  protectedPaths: string[],
): Promise<PartDeleteReport> {
  return invokeParts<PartDeleteReport>('remote_delete_parts', {
    sessionId,
    dir,
    names,
    protectedPaths,
  })
}

/**
 * 打开清理对话框时的保护路径快照：transfer store 中全部未完成行
 * （active/paused/failed/restore-pending 等，state !== done）的 `partPath`。
 *
 * 只作为命令参数传入，后端仍会以 `transfer_list` 复核；返回新数组，调用方
 * 保存后不受后续 store 变化影响。
 */
export function protectedPartPaths(): string[] {
  return useTransferStore.getState().items.flatMap((item) =>
    item.state !== 'done' && item.partPath !== undefined && item.partPath !== ''
      ? [item.partPath]
      : [],
  )
}