//! 更新客户端（Task 3）：本任务唯一允许直接调用 Tauri 更新/进程插件的模块。
//!
//! 职责：
//! - `checkForUpdate()` 调用 updater 插件并把 `Update` 适配为纯数据 +
//!   三个操作（download/install/close）的 `PendingUpdate`；
//! - `download()` 把插件的 Started/Progress/Finished 事件累积为
//!   `{received, total}`；
//! - 所有插件异常包装为 `UpdateClientError`，`code` 由
//!   [`classifyUpdateError`] 从错误字符串稳定分类；
//! - `check()` 只传检查超时，不限制下载；
//! - 已安装 `@tauri-apps/plugin-updater` 的 `InstallOptions` 只有
//!   `restartAfterInstall`：显式传 `true`；随后仍调用 `relaunchApp()`，
//!   该路径在 Windows 上因 installer 已退出进程不可达，仅 macOS/Linux 生效。
//!   不得传 `allowDowngrades`。
//!
//! 纪律：store 与设置模块不得 import 本模块之外的任何 Tauri 插件；分类
//! 只读错误字符串，不记录、不打印秘密。

import { relaunch } from '@tauri-apps/plugin-process'
import { check } from '@tauri-apps/plugin-updater'
import type { DownloadEvent, Update as PluginUpdate } from '@tauri-apps/plugin-updater'

/** 检查更新的超时（毫秒）；只作用于检查，不限制下载。 */
export const UPDATE_CHECK_TIMEOUT_MS = 30_000

/** 可用更新的纯数据部分。 */
export interface UpdateInfo {
  version: string
  notes: string | null
  date: string | null
}

/** 下载进度；`total` 未知时为 `null`。 */
export interface UpdateProgress {
  received: number
  total: number | null
}

/** 稳定可测的更新错误分类。 */
export type UpdateErrorCode =
  | 'network'
  | 'signature'
  | 'http'
  | 'io'
  | 'unknown'

/** 更新流程错误：保留分类码与原始错误字符串。 */
export class UpdateClientError extends Error {
  readonly code: UpdateErrorCode

  constructor(message: string, code: UpdateErrorCode) {
    super(message)
    this.name = 'UpdateClientError'
    this.code = code
  }
}

/** 签名/校验类错误（仅限签名语境，优先于其他分类）。 */
const SIGNATURE_PATTERNS: readonly RegExp[] = [
  /signature/i,
  /minisign/i,
  /signed\s+(?:for|by)/i,
  /checksum mismatch|digest mismatch/i,
  /签名|校验/,
]

/** 磁盘/写入类错误（优先于 HTTP/网络）。 */
const IO_PATTERNS: readonly RegExp[] = [
  /\b(?:io|i\/o|os)\s+error\b/i,
  /\bdisk\b|\bfilesystem\b|file system/i,
  /\bwrit(?:e|ing|ten)\b/i,
  /no space|space left/i,
  /permission denied|access denied/i,
  /read[- ]only/i,
  /\btemporary director(?:y|ies)\b/i,
  /\bupdater binary\b|binary format/i,
  /\bremove\b|\brename\b/i,
]

/** HTTP 状态类错误。 */
const HTTP_PATTERNS: readonly RegExp[] = [
  /(?:http|status(?:\s+code)?)\s*[:=]?\s*[1-5]\d\d/i,
  /respond(?:ed|s)?\s+with\s+(?:status\s*)?(?:code\s*)?[1-5]\d\d/i,
  /(?:^|[^0-9.])404(?:[^0-9.]|$)/,
  /(?:^|[^0-9.])[45]\d\d\s+(?:not found|bad request|unauthorized|forbidden|internal server error|service unavailable|bad gateway|gateway timeout|too many requests|request timeout)/i,
]

/** 网络/请求类错误。 */
const NETWORK_PATTERNS: readonly RegExp[] = [
  /network/i,
  /timeout|timed out|time out/i,
  /\bdns\b|lookup address/i,
  /connect(?:ion|ing)?|socket|unreachable|refused|reset by peer/i,
  /fetch(?:ing)?|request/i,
  /offline|proxy|remote server|could not resolve/i,
  /tls|certificate/i,
]

/** 提取错误字符串（仅文本，不遍历任意深层结构，避免循环）。 */
function errorText(value: unknown, depth = 0): string {
  if (typeof value === 'string') return value
  if (value instanceof Error) {
    const cause =
      depth < 3 && value.cause !== undefined
        ? errorText(value.cause, depth + 1)
        : ''
    return cause === '' ? value.message : `${value.message} ${cause}`
  }
  if (typeof value === 'object' && value !== null) {
    if (depth >= 3) return ''
    const record = value as Record<string, unknown>
    const parts: string[] = []
    for (const key of ['message', 'error', 'cause', 'reason'] as const) {
      const part = record[key]
      if (typeof part === 'string' || part instanceof Error) {
        const text = errorText(part, depth + 1)
        if (text !== '') parts.push(text)
      }
    }
    return parts.join(' ')
  }
  return String(value)
}

/** 分类更新错误：签名 → io → http → network → unknown。 */
export function classifyUpdateError(error: unknown): UpdateErrorCode {
  if (error instanceof UpdateClientError) return error.code
  const text = errorText(error)
  if (SIGNATURE_PATTERNS.some((pattern) => pattern.test(text))) {
    return 'signature'
  }
  if (IO_PATTERNS.some((pattern) => pattern.test(text))) return 'io'
  if (HTTP_PATTERNS.some((pattern) => pattern.test(text))) return 'http'
  if (NETWORK_PATTERNS.some((pattern) => pattern.test(text))) return 'network'
  return 'unknown'
}

function toErrorText(error: unknown): string {
  const text = errorText(error).trim()
  return text === '' ? 'update failed' : text
}

function toUpdateClientError(error: unknown): UpdateClientError {
  if (error instanceof UpdateClientError) return error
  return new UpdateClientError(
    toErrorText(error),
    classifyUpdateError(error),
  )
}

/**
 * 待安装的可用更新。
 *
 * 未安装时应调用 `close()` 释放后端资源；安装成功后不得再调用 `close()`
 * （Windows 上安装会退出进程）。
 */
export interface PendingUpdate extends UpdateInfo {
  /** 下载更新包；每次收到插件事件时回调累积进度。 */
  download(onProgress: (progress: UpdateProgress) => void): Promise<void>
  /** 下载完成后安装；无 `restart` 选项时安装后重新启动应用。 */
  install(): Promise<void>
  /** 释放更新资源（未安装时使用）。 */
  close(): Promise<void>
}

/**
 * 检查可用更新；没有更新返回 `null`。
 *
 * 插件异常统一包装为 `UpdateClientError`。
 */
export async function checkForUpdate(): Promise<PendingUpdate | null> {
  let update: PluginUpdate | null
  try {
    update = await check({ timeout: UPDATE_CHECK_TIMEOUT_MS })
  } catch (error) {
    throw toUpdateClientError(error)
  }
  if (update === null) return null

  return {
    version: update.version,
    notes: update.body ?? null,
    date: update.date ?? null,

    async download(onProgress) {
      let received = 0
      let total: number | null = null
      try {
        await update.download((event: DownloadEvent) => {
          if (event.event === 'Started') {
            total =
              typeof event.data.contentLength === 'number'
                ? event.data.contentLength
                : null
            onProgress({ received, total })
            return
          }
          if (event.event === 'Progress') {
            received += event.data.chunkLength
            onProgress({ received, total })
            return
          }
          onProgress({ received, total })
        })
      } catch (error) {
        throw toUpdateClientError(error)
      }
    },

    async install() {
      try {
        // Windows installer 成功后自行退出进程，下方 relaunch 不可达；
        // macOS/Linux 不回退安装器退出流程，需要在 install 后重启。
        await update.install({ restartAfterInstall: true })
        await relaunchApp()
      } catch (error) {
        throw toUpdateClientError(error)
      }
    },

    async close() {
      try {
        await update.close()
      } catch (error) {
        throw toUpdateClientError(error)
      }
    },
  }
}

/** 通过 process 插件重新启动应用；失败包装为 `UpdateClientError`。 */
export async function relaunchApp(): Promise<void> {
  try {
    await relaunch()
  } catch (error) {
    throw toUpdateClientError(error)
  }
}
