//! 目录递归收集测试（F4 Task 2，TDD）：
//!
//! - 深度优先语义由“目录先于其文件/子目录”的 BFS 顺序保证（父目录先建）；
//! - 空目录入计划；中文/空格名称原样保留相对路径；
//! - 符号链接（is_symlink=true）不跟随、不列目录、不计入失败，单独计数；
//! - 不安全名称不拼接路径并计数；列表读取失败/格式异常记录后继续同级；
//! - 深度/节点上限超限抛 RecursionLimitError（kind 区分），由 UI 汇总；
//! - 远端条目无 symlink 元数据时按普通目录/文件遍历（边界由上限兜底）。

import { describe, expect, it, vi } from 'vitest'
import {
  MAX_RECURSION_DEPTH,
  MAX_RECURSION_NODES,
  RecursionLimitError,
  collectDirectoryTree,
  resolveLocalTarget,
  resolveRemoteTarget,
  type DirectoryWalkEntry,
} from '../directoryTransfer'

const ROOT = { path: '/root', name: 'root' }

function entry(
  name: string,
  path: string,
  isDir: boolean,
  patch: Partial<DirectoryWalkEntry> = {},
): DirectoryWalkEntry {
  return { name, path, is_dir: isDir, size: isDir ? 0 : 3, ...patch }
}

describe('目标路径拼接（相对结构、中文/空格、根）', () => {
  it('远端：根与嵌套目录均使用 POSIX 分隔符，不产生双斜杠', () => {
    expect(resolveRemoteTarget('/', 'docs/中文 目录', 'a.txt')).toBe(
      '/docs/中文 目录/a.txt',
    )
    expect(resolveRemoteTarget('/target', 'docs', 'a b.txt')).toBe(
      '/target/docs/a b.txt',
    )
    expect(resolveRemoteTarget('/target', '')).toBe('/target')
  })

  it('本地：沿用基准分隔符（Windows 反斜杠 / POSIX 正斜杠）', () => {
    expect(resolveLocalTarget('C:\\Users\\me', 'docs/中文 目录', 'a.txt')).toBe(
      'C:\\Users\\me\\docs\\中文 目录\\a.txt',
    )
    expect(resolveLocalTarget('/home/me', 'docs', 'a b.txt')).toBe(
      '/home/me/docs/a b.txt',
    )
    expect(resolveLocalTarget('/home/me', '', 'a.txt')).toBe('/home/me/a.txt')
  })
})

describe('collectDirectoryTree', () => {
  it('父目录先于子目录、空目录入计划；文件保留相对目录', async () => {
    const files: Record<string, DirectoryWalkEntry[]> = {
      '/root': [
        entry('docs', '/root/docs', true),
        entry('a.txt', '/root/a.txt', false),
        entry('empty', '/root/empty', true),
      ],
      '/root/docs': [
        entry('中文 目录', '/root/docs/中文 目录', true),
        entry('b.txt', '/root/docs/b.txt', false),
      ],
      '/root/docs/中文 目录': [entry('c.txt', '/root/docs/中文 目录/c.txt', false)],
      '/root/empty': [],
    }
    const list = vi.fn(async (path: string) => files[path] ?? [])

    const tree = await collectDirectoryTree(ROOT, list)

    expect(tree.directories.map((dir) => dir.relative)).toEqual([
      '',
      'docs',
      'empty',
      'docs/中文 目录',
    ])
    expect(tree.directories.map((dir) => dir.sourcePath)).toEqual([
      '/root',
      '/root/docs',
      '/root/empty',
      '/root/docs/中文 目录',
    ])
    expect(tree.files).toEqual([
      {
        sourcePath: '/root/a.txt',
        name: 'a.txt',
        relative: '',
        size: 3,
      },
      {
        sourcePath: '/root/docs/b.txt',
        name: 'b.txt',
        relative: 'docs',
        size: 3,
      },
      {
        sourcePath: '/root/docs/中文 目录/c.txt',
        name: 'c.txt',
        relative: 'docs/中文 目录',
        size: 3,
      },
    ])
    expect(tree.symlinks).toBe(0)
    expect(tree.unsafe).toBe(0)
    expect(tree.failures).toEqual([])
    expect(list.mock.calls.map(([path]) => path)).toEqual([
      '/root',
      '/root/docs',
      '/root/empty',
      '/root/docs/中文 目录',
    ])
  })

  it('符号链接（文件/目录）一律跳过且不列目录；不安全名称不拼接', async () => {
    const list = vi.fn(async (path: string) => {
      if (path === '/root') {
        return [
          entry('link-dir', '/root/link-dir', true, { is_symlink: true }),
          entry('link.txt', '/root/link.txt', false, { is_symlink: true }),
          entry('bad/name', '/root/bad/name', false),
          entry('..', '/root/..', false),
          entry('ok.txt', '/root/ok.txt', false),
        ]
      }
      throw new Error(`unexpected list: ${path}`)
    })

    const tree = await collectDirectoryTree(ROOT, list)

    expect(tree.directories.map((dir) => dir.relative)).toEqual([''])
    expect(tree.files.map((file) => file.name)).toEqual(['ok.txt'])
    expect(tree.symlinks).toBe(2)
    expect(tree.unsafe).toBe(2)
    expect(tree.failures).toEqual([])
    expect(list).toHaveBeenCalledTimes(1)
  })

  it('特殊文件（is_file=false 非目录）跳过并计数；远端无 is_file 仍按文件', async () => {
    const list = vi.fn(async (path: string) => {
      if (path === '/root') {
        return [
          entry('fifo', '/root/fifo', false, { is_file: false }),
          entry('char', '/root/char', false, { is_file: false }),
          entry('local.txt', '/root/local.txt', false, { is_file: true }),
          // 远端 DTO 没有 is_file 字段：undefined 必须按普通文件处理。
          { name: 'remote.txt', path: '/root/remote.txt', is_dir: false, size: 3 },
        ]
      }
      throw new Error(`unexpected list: ${path}`)
    })

    const tree = await collectDirectoryTree(ROOT, list)

    expect(tree.files.map((file) => file.name)).toEqual(['local.txt', 'remote.txt'])
    expect(tree.special).toBe(2)
    expect(tree.symlinks).toBe(0)
    expect(tree.failures).toEqual([])
  })

  it('列表读取失败/格式异常记录失败并继续其他目录', async () => {
    const list = vi.fn(async (path: string) => {
      if (path === '/root') {
        return [
          entry('denied', '/root/denied', true),
          entry('bad', '/root/bad', true),
          entry('ok.txt', '/root/ok.txt', false),
        ]
      }
      if (path === '/root/denied') throw new Error('permission denied')
      if (path === '/root/bad') return null as never
      return []
    })

    const tree = await collectDirectoryTree(ROOT, list)

    expect(tree.files.map((file) => file.name)).toEqual(['ok.txt'])
    expect(tree.failures).toHaveLength(2)
    expect(tree.failures[0]).toMatchObject({
      path: '/root/denied',
      error: 'permission denied',
    })
    expect(tree.failures[1].path).toBe('/root/bad')
  })

  it('深度上限（默认常量）超限抛 depth；节点上限抛 nodes', async () => {
    expect(MAX_RECURSION_DEPTH).toBeGreaterThan(0)
    expect(MAX_RECURSION_NODES).toBeGreaterThan(0)

    const deepList = async (path: string): Promise<DirectoryWalkEntry[]> => {
      const depth = path.split('/').length - 2
      return [entry(`d${depth}`, `${path}/d${depth}`, true)]
    }
    await expect(
      collectDirectoryTree(ROOT, deepList, { maxDepth: 2 }),
    ).rejects.toMatchObject({ kind: 'depth' })

    const wideList = async (): Promise<DirectoryWalkEntry[]> => [
      entry('a.txt', '/root/a.txt', false),
      entry('b.txt', '/root/b.txt', false),
      entry('c.txt', '/root/c.txt', false),
    ]
    await expect(
      collectDirectoryTree(ROOT, wideList, { maxNodes: 2 }),
    ).rejects.toBeInstanceOf(RecursionLimitError)
    await expect(
      collectDirectoryTree(ROOT, wideList, { maxNodes: 2 }),
    ).rejects.toMatchObject({ kind: 'nodes' })
  })

  it('根目录名称不安全时不做任何读取并计数', async () => {
    const list = vi.fn(async () => [] as DirectoryWalkEntry[])
    const tree = await collectDirectoryTree(
      { path: '/root/..', name: '..' },
      list,
    )
    expect(tree).toEqual({
      directories: [],
      files: [],
      symlinks: 0,
      special: 0,
      unsafe: 1,
      failures: [],
    })
    expect(list).not.toHaveBeenCalled()
  })
})