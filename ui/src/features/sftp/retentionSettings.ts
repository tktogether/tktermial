//! 历史保留范围共享模块（F5 Task 5-1a）。
//!
//! 常量与输入解析原在 `TransferQueue.tsx` 内；设置页（5-1b）与传输总览需要
//! 同一组范围与文案依据，抽到本模块避免两套范围。行为与抽取前一致：
//! 只接受去首尾空白后的纯数字字符串、安全整数、且落在 [min, max]。

/** 历史保留天数下限。 */
export const RETENTION_DAYS_MIN = 1

/** 历史保留天数上限。 */
export const RETENTION_DAYS_MAX = 3650

/** 历史保留条数下限。 */
export const RETENTION_COUNT_MIN = 1

/** 历史保留条数上限。 */
export const RETENTION_COUNT_MAX = 5000

/**
 * 保留设置输入校验：去首尾空白后必须为纯数字字符串（不接受正负号、小数、
 * 科学计数法），且为落在 [min, max] 的安全整数；非法返回 null。
 */
export function parseRetentionInput(raw: string, min: number, max: number): number | null {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value) || value < min || value > max) return null
  return value
}
