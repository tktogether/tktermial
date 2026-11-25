//! 系统拖入路由纯函数测试（F5 Task 3，TDD）：
//!
//! - 物理像素 → CSS 像素：devicePixelRatio 缩放；0/NaN/负值按 1；
//! - 绝对路径过滤：POSIX、Windows 盘符、UNC 接受；空串/NUL/相对路径/
//!   `C:relative`/设备命名空间拒绝；去重保持顺序；
//! - 落点路由：`elementFromPoint` 在 CSS 坐标上调用，最近 `[data-side]`
//!   祖先判定栏位；栏外返回 null；
//! - reveal 错误分类：稳定错误码 → 提示类别与 i18n key。

import { describe, expect, it, vi } from 'vitest'
import {
  classifyRevealError,
  dropSideOf,
  isAbsoluteSystemPath,
  isPartPath,
  resolveSystemDropTarget,
  revealFailureKey,
  sanitizeSystemPaths,
  toCssPoint,
} from '../systemDrag'

describe('坐标换算（物理 → CSS）', () => {
  it('按 devicePixelRatio 缩放', () => {
    expect(toCssPoint({ x: 200, y: 100 }, 2)).toEqual({ x: 100, y: 50 })
    expect(toCssPoint({ x: 300, y: 150 }, 1.5)).toEqual({ x: 200, y: 100 })
  })

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    '无效 dpr %s 按 1 处理',
    (dpr) => {
      expect(toCssPoint({ x: 10, y: 20 }, dpr)).toEqual({ x: 10, y: 20 })
    },
  )
})

describe('绝对路径过滤（安全边界）', () => {
  it.each([
    '/home/user/a.txt',
    'C:\\Users\\a.txt',
    'C:/Users/a.txt',
    '\\\\server\\share\\a.txt',
    '//server/share/a.txt',
  ])('接受绝对路径 %j', (path) => {
    expect(isAbsoluteSystemPath(path)).toBe(true)
  })

  it.each([
    '',
    'relative.txt',
    './a.txt',
    '../a.txt',
    'C:relative.txt',
    'a/b.txt',
    'C:\\a\u0000b',
    '\\\\?\\C:\\a.txt',
    '\\\\.\\PhysicalDrive0',
  ])('拒绝非绝对/非法路径 %j', (path) => {
    expect(isAbsoluteSystemPath(path)).toBe(false)
  })

  it('过滤空/相对/非字符串并去重，保持顺序', () => {
    const paths: unknown[] = [
      '/b.txt',
      '',
      'relative.txt',
      42,
      '/a.txt',
      '/b.txt',
      'C:\\c.txt',
      null,
    ]
    expect(sanitizeSystemPaths(paths)).toEqual(['/b.txt', '/a.txt', 'C:\\c.txt'])
  })

  it('空数组与全部非法返回空数组（调用方据此提示，不入队）', () => {
    expect(sanitizeSystemPaths([])).toEqual([])
    expect(sanitizeSystemPaths(['', 'x', {}])).toEqual([])
  })
})

describe('落点路由（elementFromPoint）', () => {
  function section(side: 'local' | 'remote'): HTMLElement {
    const element = document.createElement('section')
    element.setAttribute('data-side', side)
    const child = document.createElement('div')
    element.appendChild(child)
    document.body.appendChild(element)
    return child
  }

  it('最近 data-side 祖先判定栏位；栏外返回 null', () => {
    const localChild = section('local')
    const remoteChild = section('remote')
    const outside = document.createElement('div')
    document.body.appendChild(outside)

    expect(dropSideOf(localChild)).toBe('local')
    expect(dropSideOf(remoteChild)).toBe('remote')
    expect(dropSideOf(outside)).toBeNull()
    expect(dropSideOf(null)).toBeNull()

    localChild.parentElement?.remove()
    remoteChild.parentElement?.remove()
    outside.remove()
  })

  it('物理坐标按 dpr 转 CSS 后调用 elementFromPoint', () => {
    const target = section('remote')
    const elementFromPoint = vi.fn(() => target)
    const doc = { elementFromPoint } as unknown as Document

    const result = resolveSystemDropTarget({ x: 200, y: 120 }, 2, doc)
    expect(elementFromPoint).toHaveBeenCalledWith(100, 60)
    expect(result.side).toBe('remote')
    expect(result.element).toBe(target)
    expect(result.point).toEqual({ x: 100, y: 60 })

    target.parentElement?.remove()
  })

  it('elementFromPoint 不可用/返回 null：栏位为 null（不落点）', () => {
    const doc = {} as Document
    expect(resolveSystemDropTarget({ x: 1, y: 2 }, 1, doc).side).toBeNull()

    const docNull = {
      elementFromPoint: () => null,
    } as unknown as Document
    expect(resolveSystemDropTarget({ x: 1, y: 2 }, 1, docNull).side).toBeNull()
  })
})

describe('reveal 错误分类', () => {
  it('稳定错误码映射到提示类别与 i18n key', () => {
    const cases: Array<[unknown, string, string]> = [
      ['unsupported-platform', 'unsupported', 'sftp.revealUnsupported'],
      [new Error('not-found'), 'missing', 'sftp.revealMissing'],
      ['part-file', 'part', 'sftp.revealPartFile'],
      ['invalid-path', 'invalid', 'sftp.revealInvalidPath'],
      ['reveal-failed: access denied', 'failed', 'sftp.revealFailed'],
    ]
    for (const [reason, kind, key] of cases) {
      const classified = classifyRevealError(reason)
      expect(classified).toBe(kind)
      expect(revealFailureKey(classified)).toBe(key)
    }
  })

  it('.part 判定大小写不敏感', () => {
    expect(isPartPath('/tmp/a.part')).toBe(true)
    expect(isPartPath('C:\\tmp\\A.PART')).toBe(true)
    expect(isPartPath('/tmp/part.txt')).toBe(false)
    expect(isPartPath('')).toBe(false)
  })
})