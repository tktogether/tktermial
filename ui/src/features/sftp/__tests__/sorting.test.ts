//! 文件列表排序纯函数测试（M2a Task 15，TDD）：
//!
//! - 默认排序状态：名称升序；
//! - 名称比较：大小写不敏感自然序（数字段按数值），目录与文件不分组；
//! - 修改时间比较：Unix 秒升降序；缺失值固定末尾（不随方向反转），
//!   缺失项之间按名称升序；
//! - 主键同值：名称升序作稳定次级键（文件夹/文件不区分优先级）；
//! - 输入数组不被修改，返回新数组；
//! - 本地 `mtime_secs` 与远端 `mtime` 由调用方适配，共用同一比较器。

import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SORT,
  compareNaturalNames,
  nextSortState,
  sortDirectoryEntries,
  type SortState,
} from '../sorting'

interface Entry {
  name: string
  is_dir?: boolean
  mtime?: number | null
  mtime_secs?: number | null
}

function names(entries: readonly Entry[]): string[] {
  return entries.map((entry) => entry.name)
}

function byName(entries: readonly Entry[], direction: 'asc' | 'desc'): string[] {
  return names(
    sortDirectoryEntries(entries, { key: 'name', direction }, (entry) => entry.mtime),
  )
}

function byMtime(
  entries: readonly Entry[],
  direction: 'asc' | 'desc',
  mtimeOf: (entry: Entry) => number | null | undefined = (entry) => entry.mtime,
): string[] {
  return names(sortDirectoryEntries(entries, { key: 'mtime', direction }, mtimeOf))
}

const ENTRIES: Entry[] = [
  { name: 'zeta', is_dir: true, mtime: 300 },
  { name: 'file10.txt', mtime: 200 },
  { name: 'file2.txt', mtime: 100 },
  { name: 'Alpha.txt', mtime: 100 },
  { name: 'Missing.txt', mtime: null },
  { name: 'zMissing.txt' },
]

describe('排序状态与名称比较', () => {
  it('默认状态为名称升序', () => {
    expect(DEFAULT_SORT).toEqual<SortState>({ key: 'name', direction: 'asc' })
  })

  it('名称自然序：数字段按数值、大小写不敏感', () => {
    expect(compareNaturalNames('file2.txt', 'file10.txt')).toBeLessThan(0)
    expect(compareNaturalNames('FILE2.txt', 'file10.txt')).toBeLessThan(0)
    expect(compareNaturalNames('file02.txt', 'file2.txt')).toBe(0)
    expect(compareNaturalNames('alpha', 'Beta')).toBeLessThan(0)
    expect(compareNaturalNames('beta', 'alpha')).toBeGreaterThan(0)
    expect(compareNaturalNames('same', 'SAME')).toBe(0)
  })

  it('名称升序：目录与文件一起比较（不保留后端目录置顶分组）', () => {
    expect(byName(ENTRIES, 'asc')).toEqual([
      'Alpha.txt',
      'file2.txt',
      'file10.txt',
      'Missing.txt',
      'zeta',
      'zMissing.txt',
    ])
  })

  it('名称降序：整体反转自然序（目录不单独置顶/置底）', () => {
    expect(byName(ENTRIES, 'desc')).toEqual([
      'zMissing.txt',
      'zeta',
      'Missing.txt',
      'file10.txt',
      'file2.txt',
      'Alpha.txt',
    ])
  })

  it('切换排序键时重置为升序；再次点击同一键反转方向', () => {
    expect(nextSortState({ key: 'name', direction: 'desc' }, 'mtime')).toEqual({
      key: 'mtime',
      direction: 'asc',
    })
    expect(nextSortState({ key: 'mtime', direction: 'asc' }, 'mtime')).toEqual({
      key: 'mtime',
      direction: 'desc',
    })
    expect(nextSortState({ key: 'mtime', direction: 'desc' }, 'name')).toEqual({
      key: 'name',
      direction: 'asc',
    })
  })
})

describe('修改时间排序（缺失固定末尾）', () => {
  it('mtime 升序：同值按名称升序；缺失值固定末尾且彼此按名称升序', () => {
    expect(byMtime(ENTRIES, 'asc')).toEqual([
      'Alpha.txt',
      'file2.txt',
      'file10.txt',
      'zeta',
      'Missing.txt',
      'zMissing.txt',
    ])
  })

  it('mtime 降序：缺失值仍固定末尾（不随方向反转），同值次级键仍名称升序', () => {
    expect(byMtime(ENTRIES, 'desc')).toEqual([
      'zeta',
      'file10.txt',
      'Alpha.txt',
      'file2.txt',
      'Missing.txt',
      'zMissing.txt',
    ])
  })

  it('本地 mtime_secs 与远端 mtime 通过同一比较器适配', () => {
    const localEntries: Entry[] = ENTRIES.map((entry) => ({
      name: entry.name,
      mtime_secs: entry.mtime,
    }))
    expect(byMtime(localEntries, 'asc', (entry) => entry.mtime_secs)).toEqual([
      'Alpha.txt',
      'file2.txt',
      'file10.txt',
      'zeta',
      'Missing.txt',
      'zMissing.txt',
    ])
    expect(byMtime(localEntries, 'desc', (entry) => entry.mtime_secs)).toEqual([
      'zeta',
      'file10.txt',
      'Alpha.txt',
      'file2.txt',
      'Missing.txt',
      'zMissing.txt',
    ])
  })

  it('不修改输入数组并返回新数组', () => {
    const input: Entry[] = [
      { name: 'b', mtime: 2 },
      { name: 'a', mtime: 1 },
    ]
    const sorted = sortDirectoryEntries(input, { key: 'mtime', direction: 'asc' }, (entry) => entry.mtime)
    expect(sorted).not.toBe(input)
    expect(names(input)).toEqual(['b', 'a'])
    expect(names(sorted)).toEqual(['a', 'b'])
  })
})