//! 上次连接时间格式化（Round 9）：台账"上次连接"列与图签"上次会话"字段共用。
//! - 今日 → HH:mm（24 小时制）；
//! - 跨日 → MM-DD HH:mm（不带年份——台账空间纪律，年份在 M2"最近"组可考）；
//! - 空值 → "—"（历史数据缺字段语义）。
//! 目标时刻取浏览器本地时区（与界面日期一致）。

/** 上次连接时间显示文案（epoch 秒 → 本地时区格式化）。 */
export function formatLastConnected(epochSecs: number | null, now: number = Date.now()): string {
  if (epochSecs === null || !Number.isFinite(epochSecs) || epochSecs <= 0) return '—'
  const date = new Date(epochSecs * 1000)
  const nowDate = new Date(now)
  const pad = (n: number): string => String(n).padStart(2, '0')
  const hhmm = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  const sameDay =
    date.getFullYear() === nowDate.getFullYear() &&
    date.getMonth() === nowDate.getMonth() &&
    date.getDate() === nowDate.getDate()
  if (sameDay) return hhmm
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${hhmm}`
}
