//! 文件列表名称过滤与隐藏判定（F5 Task 1）：本地/远端浏览器共用。
//!
//! 规则（brief 为唯一需求源）：
//! - 名称过滤为大小写不敏感的子串匹配；空串显示全部；不 trim 用户输入
//!   （空格是有效字符）；
//! - 过滤只改变呈现，不修改输入数组与底层列表；调用方在排序前应用，
//!   排序只作用于可见项；
//! - 隐藏判定：本地条目以 `is_hidden`（后端点文件/Windows 属性标记）为准，
//!   旧载荷/测试夹具缺失该字段时按名称以 `.` 开头兜底；远端无隐藏属性，
//!   只按名称以 `.` 开头判定（不为此改 core）；
//! - 默认显示隐藏文件（调用方以 showHidden=true 初始化），保持既有可见性。

/** 点文件判定：名称以 `.` 开头（`..` 不进入列表，无需排除）。 */
export function isHiddenName(name: string): boolean {
  return name.startsWith('.')
}

/** 名称是否匹配过滤串：空串全部匹配；大小写不敏感子串；不 trim。 */
export function matchesNameFilter(name: string, filter: string): boolean {
  if (filter === '') return true
  return name.toLowerCase().includes(filter.toLowerCase())
}

/** 过滤呈现状态：名称串 + 是否显示隐藏条目。 */
export interface NameFilterState {
  filter: string
  showHidden: boolean
}

/**
 * 应用过滤并返回新数组（不修改输入）。`hiddenOf` 由调用方适配条目：
 * 本地为 `is_hidden` + 点文件兜底，远端为点文件。
 */
export function filterDirectoryEntries<T extends { name: string }>(
  entries: readonly T[],
  state: NameFilterState,
  hiddenOf: (entry: T) => boolean,
): T[] {
  return entries.filter(
    (entry) =>
      (state.showHidden || !hiddenOf(entry)) &&
      matchesNameFilter(entry.name, state.filter),
  )
}

/** 本地条目隐藏判定：后端标记优先；旧载荷缺失时按点文件兜底。 */
export function isLocalEntryHidden(entry: {
  name: string
  is_hidden?: boolean
}): boolean {
  return entry.is_hidden === true || isHiddenName(entry.name)
}

/** 远端条目隐藏判定：SFTP 无隐藏属性，只按点文件。 */
export function isRemoteEntryHidden(entry: { name: string }): boolean {
  return isHiddenName(entry.name)
}