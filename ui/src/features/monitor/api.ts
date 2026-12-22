//! M3 B5（M3b-2）监控 IPC 封装与纯格式化函数。

import { invoke } from '@tauri-apps/api/core'
import type { MonitorSampleDto } from './types'

/** 调用后端单一有界监控采样命令 `monitor_sample`。 */
export async function sampleMonitor(sessionId: number): Promise<MonitorSampleDto> {
  return invoke<MonitorSampleDto>('monitor_sample', { sessionId })
}

const BYTE_UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'] as const

/** 将字节数格式化为人类可读的二进制单位（非法/负数安全回退 `—`）。 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  let value = bytes
  let unitIndex = 0
  while (value >= 1024 && unitIndex < BYTE_UNITS.length - 1) {
    value /= 1024
    unitIndex += 1
  }
  const decimals = value >= 100 ? 0 : value >= 10 ? 1 : 2
  return `${value.toFixed(decimals)} ${BYTE_UNITS[unitIndex]}`
}

/** 将字节速率（B/s）格式化为 `X.X KiB/s` 等可读形态。 */
export function formatRate(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec < 0) return '—'
  return `${formatBytes(bytesPerSec)}/s`
}

/** 格式化百分比（夹紧 0..100，非有限值返回 `—`）。 */
export function formatPercent(pct: number): string {
  if (!Number.isFinite(pct)) return '—'
  const clamped = Math.min(100, Math.max(0, pct))
  return `${clamped.toFixed(1)}%`
}

/** 格式化系统负载数值（2 位小数，非有限值返回 `—`）。 */
export function formatLoad(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '—'
  return value.toFixed(2)
}

export type DiskLevel = 'ok' | 'warn' | 'danger'

/** 磁盘使用率分级：<75% 正常，75%–89.9% 告警，≥90% 危险。 */
export function diskLevelClass(usedPct: number): DiskLevel {
  if (!Number.isFinite(usedPct)) return 'ok'
  if (usedPct >= 90) return 'danger'
  if (usedPct >= 75) return 'warn'
  return 'ok'
}
