//! 文件列表排序（M2a Task 15）：本地与远端浏览器共用同一套比较器。
//!
//! 规则（brief 为唯一需求源）：
//! - 排序键 `name | mtime`，方向 `asc | desc`；两侧各自维护状态；
//! - 名称：大小写不敏感自然序（数字段按数值比较），文件夹与文件一起比较，
//!   不保留后端的“目录置顶”分组；
//! - mtime：Unix 秒；缺失值（null/undefined/非正数）始终排末尾，不随
//!   asc/desc 反转；缺失项之间按名称升序；
//! - 主键同值（名称比较等值或 mtime 相同）时以名称升序作稳定次级键；
//! - 纯函数、不修改输入数组；调用方以 getter 适配本地 `mtime_secs` 与
//!   远端 `mtime`。

export type SortKey = 'name' | 'mtime'

export type SortDirection = 'asc' | 'desc'

export interface SortState {
  key: SortKey
  direction: SortDirection
}

/** 默认排序：名称升序（两侧一致）。 */
export const DEFAULT_SORT: SortState = { key: 'name', direction: 'asc' }

function isDigit(char: string | undefined): boolean {
  return char !== undefined && char >= '0' && char <= '9'
}

/** 数字段按数值比较；前导零不影响大小（`file02` 与 `file2` 等值）。 */
function compareNumericRuns(left: string, right: string): number {
  const leftDigits = left.replace(/^0+/, '') || '0'
  const rightDigits = right.replace(/^0+/, '') || '0'
  if (leftDigits.length !== rightDigits.length) {
    return leftDigits.length < rightDigits.length ? -1 : 1
  }
  if (leftDigits === rightDigits) return 0
  return leftDigits < rightDigits ? -1 : 1
}

/**
 * 名称自然序比较：大小写不敏感；连续数字段按数值比较（`file2` <
 * `file10`）；其余字符按小写后的码位顺序比较。
 */
export function compareNaturalNames(left: string, right: string): number {
  const a = left.toLowerCase()
  const b = right.toLowerCase()
  let indexA = 0
  let indexB = 0
  while (indexA < a.length && indexB < b.length) {
    if (isDigit(a[indexA]) && isDigit(b[indexB])) {
      let endA = indexA
      let endB = indexB
      while (endA < a.length && isDigit(a[endA])) endA += 1
      while (endB < b.length && isDigit(b[endB])) endB += 1
      const numericOrder = compareNumericRuns(a.slice(indexA, endA), b.slice(indexB, endB))
      if (numericOrder !== 0) return numericOrder
      indexA = endA
      indexB = endB
      continue
    }
    if (a[indexA] !== b[indexB]) {
      return a[indexA] < b[indexB] ? -1 : 1
    }
    indexA += 1
    indexB += 1
  }
  if (indexA < a.length) return 1
  if (indexB < b.length) return -1
  return 0
}

/** 点击排序控件：切换键时重置为升序；点击当前键则反转方向。 */
export function nextSortState(current: SortState, key: SortKey): SortState {
  if (current.key !== key) return { key, direction: 'asc' }
  return { key, direction: current.direction === 'asc' ? 'desc' : 'asc' }
}

/** 缺失/非法 mtime 统一为 null（固定末尾）；否则为 Unix 秒数值。 */
function normalizedMtime(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

/**
 * 对目录条目排序并返回新数组。`mtimeOf` 由调用方适配条目字段
 * （本地 `mtime_secs`、远端 `mtime`）；目录/文件类型不参与比较。
 */
export function sortDirectoryEntries<T extends { name: string }>(
  entries: readonly T[],
  sort: SortState,
  mtimeOf: (entry: T) => number | null | undefined,
): T[] {
  const sorted = entries.slice()
  sorted.sort((left, right) => {
    const nameOrder = compareNaturalNames(left.name, right.name)
    if (sort.key === 'name') {
      return sort.direction === 'asc' ? nameOrder : -nameOrder
    }
    const leftMtime = normalizedMtime(mtimeOf(left))
    const rightMtime = normalizedMtime(mtimeOf(right))
    if (leftMtime === null && rightMtime === null) return nameOrder
    if (leftMtime === null) return 1
    if (rightMtime === null) return -1
    if (leftMtime === rightMtime) return nameOrder
    const mtimeOrder = leftMtime < rightMtime ? -1 : 1
    return sort.direction === 'asc' ? mtimeOrder : -mtimeOrder
  })
  return sorted
}