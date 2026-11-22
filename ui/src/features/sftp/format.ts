//! 传输数值格式化（M2a Task 5）：队列抽屉（Task 10）展示的字节数与速率。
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
