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
  basenameOfSystemPath,
  classifyProbeError,
  classifyRevealError,
  decideSystemDrop,
  dropSideOf,
  isAbsoluteSystemPath,
  isPartPath,
  relativeSystemPath,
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

  it('Windows 盘符/UNC 去重大小写不敏感；POSIX 保持敏感（R1 Minor 9）', () => {
    expect(
      sanitizeSystemPaths(['C:\\Data\\A.txt', 'c:\\data\\a.txt']),
    ).toEqual(['C:\\Data\\A.txt'])
    // R2 Minor 4：分隔符形态归一后去重（`/` 与 `\` 视为同一路径）。
    expect(
      sanitizeSystemPaths(['C:/Data/A.txt', 'C:\\Data\\a.txt']),
    ).toEqual(['C:/Data/A.txt'])
    expect(
      sanitizeSystemPaths([
        '\\\\Server\\Share\\A.txt',
        '\\\\server\\share\\a.txt',
      ]),
    ).toEqual(['\\\\Server\\Share\\A.txt'])
    // POSIX 区分大小写：两个不同文件都必须保留。
    expect(sanitizeSystemPaths(['/Data/A.txt', '/data/a.txt'])).toEqual([
      '/Data/A.txt',
      '/data/a.txt',
    ])
  })

  it('展示标签：末段名与相对路径（不泄露本地绝对前缀）', () => {
    expect(basenameOfSystemPath('C:\\Users\\me\\a.txt')).toBe('a.txt')
    expect(basenameOfSystemPath('/home/me/a.txt')).toBe('a.txt')
    expect(basenameOfSystemPath('/home/me/dir/')).toBe('dir')
    expect(relativeSystemPath('/root/dir', '/root/dir/sub/a.txt')).toBe('sub/a.txt')
    expect(relativeSystemPath('C:\\root', 'C:\\root\\Sub\\a.txt')).toBe('Sub\\a.txt')
    // 根前缀不匹配时退回末段名，绝不返回完整绝对路径。
    expect(relativeSystemPath('/root', 'D:\\other\\a.txt')).toBe('a.txt')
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

  it('错误码精确/前缀匹配：任意子串不误分类（R1 Minor 12）', () => {
    expect(classifyRevealError('not-found')).toBe('missing')
    expect(classifyRevealError('message contains not-found inside')).toBe('failed')
    expect(classifyRevealError('reveal-failed: not-found')).toBe('failed')
    expect(classifyRevealError('unsupported-platform')).toBe('unsupported')
    expect(classifyRevealError('unsupported-platform: extra')).toBe('unsupported')
  })

  it('probe 错误分类：特殊文件单独识别', () => {
    expect(classifyProbeError('unsupported-file-type')).toBe('unsupported')
    expect(classifyProbeError('unsupported-file-type: fifo')).toBe('unsupported')
    expect(classifyProbeError('not-found')).toBe('missing')
    expect(classifyProbeError('invalid-path')).toBe('invalid')
    expect(classifyProbeError('probe-failed: unsupported-file-type')).toBe('failed')
  })
})

describe('系统拖入决策（R1 I1/I5）', () => {
  const base = {
    paths: ['/tmp/a.txt'],
    side: 'remote' as const,
    remotePath: '/current',
    sessionId: 7,
    hasUploadHandler: true,
  }

  it('远端栏：目标固定为当前远端路径（不看目录行）', () => {
    expect(decideSystemDrop(base)).toEqual({
      kind: 'upload',
      paths: ['/tmp/a.txt'],
      targetDir: '/current',
    })
  })

  it.each([
    [{ paths: [] }, 'sftp.systemDropEmptyPaths'],
    [{ paths: ['relative.txt'] }, 'sftp.systemDropEmptyPaths'],
    [{ side: 'local' }, 'sftp.systemDropLocalTarget'],
    [{ side: null }, 'sftp.systemDropOutside'],
    [{ sessionId: 0 }, 'sftp.systemDropInvalidSession'],
    [{ sessionId: Number.NaN }, 'sftp.systemDropInvalidSession'],
    [{ remotePath: null }, 'sftp.systemDropTargetUnavailable'],
    [{ hasUploadHandler: false }, 'sftp.systemDropUnavailable'],
  ] as Array<[Record<string, unknown>, string]>)(
    '异常输入 %o → notice %s',
    (patch, key) => {
      expect(decideSystemDrop({ ...base, ...patch } as typeof base)).toEqual({
        kind: 'notice',
        key,
      })
    },
  )

  it('路径过滤先于落点：全部非法时不进入本地/栏外提示', () => {
    expect(
      decideSystemDrop({ ...base, paths: ['', 'x'], side: 'local' }),
    ).toEqual({ kind: 'notice', key: 'sftp.systemDropEmptyPaths' })
  })
})