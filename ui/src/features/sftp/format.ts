//! 传输数值/时间格式化（M2a Task 5；F2 Task 2 增加历史完成时间）。
//!
//! 纯函数、无 IPC/i18n 依赖：单位符号（B/KB/MB…）跨语言一致，不做翻译；
//! 采用 1024 进制；非有限值/负值回退为 0（后端 u64 不会产生负值，防御
//! 旧存档或异常载荷）。

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'] as const

/** 字节数 → 人类可读文本（整数省略小数位，非整数保留一位）。 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024
    unit += 1
  }
  if (unit === 0) return `${Math.round(value)} B`
  const rounded = Math.round(value * 10) / 10
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)} ${BYTE_UNITS[unit]}`
}

/** 速率（字节/秒）→ 文本（如 "1.5 MB/s"）。 */
export function formatSpeed(bytesPerSecond: number): string {
  return `${formatBytes(bytesPerSecond)}/s`
}

/**
 * 传输完成时间（Unix 毫秒）→ 本地时区 `YYYY-MM-DD HH:mm`；
 * 缺失/非法值 → "—"（历史 done 记录与 failed 行共用，F2 Task 2）。
 */
export function formatFinishedAt(value: number | null | undefined): string {
  if (
    value === null ||
    value === undefined ||
    !Number.isFinite(value) ||
    value <= 0
  ) {
    return '—'
  }
  const date = new Date(value)
  const pad = (part: number): string => String(part).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`
}

/**
 * 远端修改时间（Unix 秒）→ 本地时区完整日期文本：
 * - 同年 `MM-DD HH:mm`；跨年 `YYYY-MM-DD HH:mm`（跨年必含年份）；
 * - 缺失/非法值 → "—"。
 */
export function formatRemoteMtime(
  epochSecs: number | null | undefined,
  now: number = Date.now(),
): string {
  if (
    epochSecs === null ||
    epochSecs === undefined ||
    !Number.isFinite(epochSecs) ||
    epochSecs <= 0
  ) {
    return '—'
  }
  const date = new Date(epochSecs * 1000)
  const nowDate = new Date(now)
  const pad = (value: number): string => String(value).padStart(2, '0')
  const monthDay = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  return date.getFullYear() === nowDate.getFullYear()
    ? `${monthDay} ${clock}`
    : `${date.getFullYear()}-${monthDay} ${clock}`
}
