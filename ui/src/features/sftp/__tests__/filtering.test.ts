//! 名称过滤与隐藏判定测试（F5 Task 1，TDD）：
//!
//! - 过滤：空串显示全部；大小写不敏感子串；中文与空格参与匹配；
//!   不 trim 用户输入（尾空格是有效字符）；
//! - 隐藏：本地 `is_hidden` 标记优先、旧载荷按点文件兜底；远端只按点文件；
//! - 组合：过滤在排序前应用，排序只作用于可见项；不修改输入数组；
//! - 目录/文件混合时两者同样参与过滤。

import { describe, expect, it } from 'vitest'
import {
  filterDirectoryEntries,
  isHiddenName,
  isLocalEntryHidden,
  isRemoteEntryHidden,
  matchesNameFilter,
} from '../filter'
import { sortDirectoryEntries, type SortState } from '../sorting'

interface Row {
  name: string
  is_hidden?: boolean
}

const NAME_ASC: SortState = { key: 'name', direction: 'asc' }

describe('matchesNameFilter（大小写不敏感子串；空串全部；不 trim）', () => {
  it('空串匹配任意名称（含空名称）', () => {
    expect(matchesNameFilter('readme.md', '')).toBe(true)
    expect(matchesNameFilter('', '')).toBe(true)
  })

  it('大小写不敏感子串匹配', () => {
    expect(matchesNameFilter('README.md', 'read')).toBe(true)
    expect(matchesNameFilter('readme.md', 'README')).toBe(true)
    expect(matchesNameFilter('QuarterlyReport.TXT', 'report')).toBe(true)
    expect(matchesNameFilter('readme.md', 'log')).toBe(false)
  })

  it('中文与空格参与匹配；不 trim 输入', () => {
    expect(matchesNameFilter('季度报告.txt', '报告')).toBe(true)
    expect(matchesNameFilter('季度报告.txt', '季度')).toBe(true)
    expect(matchesNameFilter('季度报告.txt', '年报')).toBe(false)
    expect(matchesNameFilter('my notes.txt', ' notes')).toBe(true)
    // 尾空格必须原样参与匹配：`notes ` 不匹配 `notes.txt`。
    expect(matchesNameFilter('notes.txt', 'notes ')).toBe(false)
    expect(matchesNameFilter('notes .txt', 'notes ')).toBe(true)
    expect(matchesNameFilter('ab.txt', 'a b')).toBe(false)
    expect(matchesNameFilter('a b.txt', 'a b')).toBe(true)
  })
})

describe('隐藏判定（本地点文件/属性；远端只按点文件）', () => {
  it('isHiddenName 只识别前导点', () => {
    expect(isHiddenName('.env')).toBe(true)
    expect(isHiddenName('.config')).toBe(true)
    expect(isHiddenName('mid.dle')).toBe(false)
    expect(isHiddenName('')).toBe(false)
  })

  it('本地：is_hidden 标记优先；旧载荷缺失时按点文件兜底', () => {
    expect(isLocalEntryHidden({ name: '.env', is_hidden: true })).toBe(true)
    // Windows HIDDEN/SYSTEM 属性可落在非点名称上。
    expect(isLocalEntryHidden({ name: 'desktop.ini', is_hidden: true })).toBe(true)
    expect(isLocalEntryHidden({ name: '.env' })).toBe(true)
    expect(isLocalEntryHidden({ name: 'a.txt', is_hidden: false })).toBe(false)
    expect(isLocalEntryHidden({ name: 'a.txt' })).toBe(false)
  })

  it('远端：只按点文件（无隐藏属性元数据）', () => {
    expect(isRemoteEntryHidden({ name: '.bashrc' })).toBe(true)
    expect(isRemoteEntryHidden({ name: 'bashrc' })).toBe(false)
  })
})

describe('filterDirectoryEntries（过滤先于排序；不修改输入）', () => {
  const ENTRIES: Row[] = [
    { name: 'zeta.log' },
    { name: '.env' },
    { name: 'docs' },
    { name: 'Alpha.TXT' },
    { name: 'my notes.txt' },
    { name: 'hidden-by-attr', is_hidden: true },
  ]

  function visible(
    filter: string,
    showHidden: boolean,
    entries: readonly Row[] = ENTRIES,
  ): string[] {
    return filterDirectoryEntries(
      entries,
      { filter, showHidden },
      isLocalEntryHidden,
    ).map((entry) => entry.name)
  }

  it('默认显示隐藏文件并保留全部（过滤为空）', () => {
    expect(visible('', true)).toEqual(ENTRIES.map((entry) => entry.name))
  })

  it('关闭隐藏开关：点文件与 is_hidden 条目都不呈现', () => {
    expect(visible('', false)).toEqual([
      'zeta.log',
      'docs',
      'Alpha.TXT',
      'my notes.txt',
    ])
  })

  it('过滤大小写不敏感；目录与文件混合参与', () => {
    expect(visible('TXT', true)).toEqual(['Alpha.TXT', 'my notes.txt'])
    expect(visible('DOC', true)).toEqual(['docs'])
    expect(visible('报告', true)).toEqual([])
  })

  it('过滤与隐藏开关同时生效', () => {
    expect(visible('e', false)).toEqual(['zeta.log', 'my notes.txt'])
    expect(visible('hidden', true)).toEqual(['hidden-by-attr'])
    expect(visible('hidden', false)).toEqual([])
  })

  it('过滤在排序前应用：只对可见项排序，顺序与纯排序一致', () => {
    const visibleEntries = filterDirectoryEntries(
      ENTRIES,
      { filter: 'txt', showHidden: true },
      isLocalEntryHidden,
    )
    const sorted = sortDirectoryEntries(visibleEntries, NAME_ASC, () => null)
    expect(sorted.map((entry) => entry.name)).toEqual([
      'Alpha.TXT',
      'my notes.txt',
    ])
    // 未过滤时 zeta.log 排在 Alpha.TXT 前（名称序），被过滤后不参与排序结果。
    const all = sortDirectoryEntries(ENTRIES, NAME_ASC, () => null)
    expect(all[0].name).toBe('.env')
  })

  it('不修改输入数组与条目引用', () => {
    const inputCopy = [...ENTRIES]
    const result = filterDirectoryEntries(
      ENTRIES,
      { filter: 'a', showHidden: false },
      isLocalEntryHidden,
    )
    expect(ENTRIES).toEqual(inputCopy)
    expect(result).not.toBe(ENTRIES)
    expect(result.every((entry) => ENTRIES.includes(entry))).toBe(true)
  })
})