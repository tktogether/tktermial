//! SFTP 视图上下文 store 测试（F3 Task 1/4，TDD）：
//!
//! - 键为 contextKey（主窗 `${tabId}:${activePaneId}`、popout
//!   `popout:${sessionId}`），缺省/空串归入 `default`；
//! - 字段 localPath/localSort/localScrollTop/remotePath/remoteSort/
//!   remoteScrollTop/localSelectedPaths/remoteSelectedPaths；未写字段读取
//!   默认（无路径、名称升序、滚动 0、空选择）；
//! - 写入按 contextKey 合并，不同键互不影响；清理只作用于目标键；
//! - 持久化（F3 Task 4）：只有 `popout:` 键写入 localStorage
//!   `tk-sftp-popout-view`（JSON map）；主窗 tab/pane 键保持纯内存；
//!   坏 JSON/非法记录在读取时丢弃；写失败静默；
//! - 评审轮次 2：主窗启动清理旧批次；滚动 leading+trailing 节流（路径/
//!   排序即时），flush 补写最后位置；合法写入重写 map 时删除非法项。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_CONTEXT_KEY,
  DEFAULT_SFTP_VIEW_CONTEXT,
  POPOUT_VIEW_STORAGE_KEY,
  clearPersistedPopoutViewContexts,
  clearSftpViewContext,
  flushPopoutViewPersistence,
  getSftpViewContext,
  hydratePopoutViewContext,
  readPersistedPopoutViewContexts,
  updateSftpViewContext,
  useSftpViewContextStore,
} from '../sftpViewContext'

beforeEach(() => {
  // 取消上一用例可能遗留的节流定时器，再复位内存与存储。
  clearPersistedPopoutViewContexts()
  useSftpViewContextStore.getState().reset()
  window.localStorage.clear()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('sftpViewContext：默认值与键归一化', () => {
  it('未写入的键读取默认上下文：无本地/远端路径、名称升序、滚动 0', () => {
    const view = getSftpViewContext('tab-1:pane-1')
    expect(view).toBe(DEFAULT_SFTP_VIEW_CONTEXT)
    expect(view.localPath).toBeUndefined()
    expect(view.remotePath).toBeUndefined()
    expect(view.localSort).toEqual({ key: 'name', direction: 'asc' })
    expect(view.remoteSort).toEqual({ key: 'name', direction: 'asc' })
    expect(view.localScrollTop).toBe(0)
    expect(view.remoteScrollTop).toBe(0)
    expect(view.localSelectedPaths).toEqual([])
    expect(view.remoteSelectedPaths).toEqual([])
  })

  it('contextKey 缺省/空串/null 归入 default，与显式 default 为同一上下文', () => {
    updateSftpViewContext(undefined, { localPath: '/tmp/work' })
    expect(getSftpViewContext(DEFAULT_CONTEXT_KEY).localPath).toBe('/tmp/work')
    expect(getSftpViewContext().localPath).toBe('/tmp/work')
    expect(getSftpViewContext('').localPath).toBe('/tmp/work')
    expect(getSftpViewContext(null).localPath).toBe('/tmp/work')
    // 独立键不受 default 写入影响。
    expect(getSftpViewContext('tab-1:pane-1').localPath).toBeUndefined()
  })
})

describe('sftpViewContext：读写与隔离', () => {
  it('按 contextKey 合并写入；未写字段保持默认，先写字段不被后续写入清空', () => {
    updateSftpViewContext('tab-1:pane-1', {
      localPath: '/home/user/docs',
      localSort: { key: 'mtime', direction: 'desc' },
      localScrollTop: 120,
    })
    updateSftpViewContext('tab-1:pane-1', { remotePath: '/var/log' })

    const view = getSftpViewContext('tab-1:pane-1')
    expect(view.localPath).toBe('/home/user/docs')
    expect(view.localSort).toEqual({ key: 'mtime', direction: 'desc' })
    expect(view.localScrollTop).toBe(120)
    expect(view.remotePath).toBe('/var/log')
    expect(view.remoteSort).toEqual({ key: 'name', direction: 'asc' })
    expect(view.remoteScrollTop).toBe(0)
  })

  it('不同 contextKey（页签/pane/popout）互不影响', () => {
    updateSftpViewContext('tab-a:pane-1', {
      localPath: '/a/local',
      remotePath: '/a/remote',
      remoteScrollTop: 10,
    })
    updateSftpViewContext('tab-a:pane-2', {
      localPath: '/b/local',
      remotePath: '/b/remote',
      remoteScrollTop: 20,
    })
    updateSftpViewContext('popout:42', {
      localPath: '/pop/local',
      remotePath: '/pop/remote',
      remoteScrollTop: 30,
    })

    expect(getSftpViewContext('tab-a:pane-1')).toMatchObject({
      localPath: '/a/local',
      remotePath: '/a/remote',
      remoteScrollTop: 10,
    })
    expect(getSftpViewContext('tab-a:pane-2')).toMatchObject({
      localPath: '/b/local',
      remotePath: '/b/remote',
      remoteScrollTop: 20,
    })
    expect(getSftpViewContext('popout:42')).toMatchObject({
      localPath: '/pop/local',
      remotePath: '/pop/remote',
      remoteScrollTop: 30,
    })
  })

  it('clear 只清目标键；reset 清空全部上下文', () => {
    updateSftpViewContext('tab-a:pane-1', { localPath: '/a' })
    updateSftpViewContext('tab-a:pane-2', { localPath: '/b' })

    clearSftpViewContext('tab-a:pane-1')
    expect(getSftpViewContext('tab-a:pane-1')).toBe(DEFAULT_SFTP_VIEW_CONTEXT)
    expect(getSftpViewContext('tab-a:pane-2').localPath).toBe('/b')

    useSftpViewContextStore.getState().reset()
    expect(getSftpViewContext('tab-a:pane-2')).toBe(DEFAULT_SFTP_VIEW_CONTEXT)
    expect(useSftpViewContextStore.getState().contexts).toEqual({})
  })

  it('主窗键纯内存：写入不产生 localStorage 键', () => {
    updateSftpViewContext('tab-a:pane-1', {
      localPath: '/a',
      remotePath: '/b',
      localScrollTop: 5,
      remoteScrollTop: 6,
    })
    expect(window.localStorage.length).toBe(0)
  })
})

describe('选择状态：按 contextKey 隔离、路径变化清空本侧', () => {
  it('local/remote 选择分别写入并隔离；未写侧保持空选择', () => {
    updateSftpViewContext('tab-a:pane-1', {
      localSelectedPaths: ['/a/one.txt', '/a/two.txt'],
      remoteSelectedPaths: ['/r/one.txt'],
    })
    updateSftpViewContext('tab-a:pane-2', {
      localSelectedPaths: ['/b/one.txt'],
    })

    expect(getSftpViewContext('tab-a:pane-1')).toMatchObject({
      localSelectedPaths: ['/a/one.txt', '/a/two.txt'],
      remoteSelectedPaths: ['/r/one.txt'],
    })
    expect(getSftpViewContext('tab-a:pane-2')).toMatchObject({
      localSelectedPaths: ['/b/one.txt'],
      remoteSelectedPaths: [],
    })
  })

  it('本地路径变化只清空本地选择；远端路径变化只清空远端选择', () => {
    updateSftpViewContext('sel', { localPath: '/local' })
    updateSftpViewContext('sel', {
      localSelectedPaths: ['/local/a.txt', '/local/b.txt'],
      remoteSelectedPaths: ['/remote/a.txt'],
    })

    updateSftpViewContext('sel', { localPath: '/local/next' })
    expect(getSftpViewContext('sel').localSelectedPaths).toEqual([])
    expect(getSftpViewContext('sel').remoteSelectedPaths).toEqual(['/remote/a.txt'])

    updateSftpViewContext('sel', { remotePath: '/remote/next' })
    expect(getSftpViewContext('sel').remoteSelectedPaths).toEqual([])
  })

  it('同一路径重写（值未变化）不清空选择', () => {
    updateSftpViewContext('sel-same', { localPath: '/local' })
    updateSftpViewContext('sel-same', {
      localSelectedPaths: ['/local/a.txt'],
    })
    updateSftpViewContext('sel-same', { localPath: '/local' })
    expect(getSftpViewContext('sel-same').localSelectedPaths).toEqual(['/local/a.txt'])
  })

  it('popout 持久化包含选择；旧记录缺失字段解析为空；非法选择置空但保留其余字段', () => {
    updateSftpViewContext('popout:42', {
      localPath: '/local',
      remotePath: '/remote',
      localSelectedPaths: ['/local/a.txt'],
      remoteSelectedPaths: ['/remote/b.txt'],
    })
    expect(readPersistedPopoutViewContexts()['popout:42']).toMatchObject({
      localSelectedPaths: ['/local/a.txt'],
      remoteSelectedPaths: ['/remote/b.txt'],
    })

    window.localStorage.setItem(
      POPOUT_VIEW_STORAGE_KEY,
      JSON.stringify({
        // F3 旧记录：没有选择字段 → 空选择，其余字段照常恢复。
        'popout:old': { localPath: '/legacy/local' },
        // 非法选择（非数组/含非字符串/空串）→ 置空，不丢弃整条记录。
        'popout:bad-type': { localPath: '/bad/type', localSelectedPaths: 'nope' },
        'popout:bad-item': {
          remotePath: '/bad/item',
          remoteSelectedPaths: ['/ok', 42],
        },
        'popout:bad-empty': { localPath: '/bad/empty', localSelectedPaths: [''] },
        'popout:valid': {
          localPath: '/valid/local',
          localSelectedPaths: ['/valid/local/a.txt'],
        },
      }),
    )

    const persisted = readPersistedPopoutViewContexts()
    expect(persisted['popout:old']).toMatchObject({
      localPath: '/legacy/local',
      localSelectedPaths: [],
      remoteSelectedPaths: [],
    })
    expect(persisted['popout:bad-type']).toMatchObject({
      localPath: '/bad/type',
      localSelectedPaths: [],
    })
    expect(persisted['popout:bad-item']).toMatchObject({
      remotePath: '/bad/item',
      remoteSelectedPaths: [],
    })
    expect(persisted['popout:bad-empty']).toMatchObject({
      localPath: '/bad/empty',
      localSelectedPaths: [],
    })
    expect(persisted['popout:valid']).toMatchObject({
      localPath: '/valid/local',
      localSelectedPaths: ['/valid/local/a.txt'],
      remoteSelectedPaths: [],
    })

    // hydrate 恢复同 key 的选择（路径未变化）。
    useSftpViewContextStore.getState().reset()
    hydratePopoutViewContext('popout:valid')
    expect(getSftpViewContext('popout:valid')).toMatchObject({
      localPath: '/valid/local',
      localSelectedPaths: ['/valid/local/a.txt'],
    })
  })
})

describe('popout 持久化：仅 popout 键落盘', () => {
  it('popout 更新写出 JSON map（字段与 store 一致）；主窗更新不改动 map', () => {
    const popoutView = {
      localPath: '/home/user/docs',
      localSort: { key: 'mtime' as const, direction: 'desc' as const },
      localScrollTop: 120,
      remotePath: '/tmp/work',
      remoteSort: { key: 'name' as const, direction: 'desc' as const },
      remoteScrollTop: 340,
      localSelectedPaths: ['/home/user/docs'],
      remoteSelectedPaths: ['/tmp/work'],
      localNameFilter: ' notes ',
      localShowHidden: false,
      remoteNameFilter: '日志',
      remoteShowHidden: true,
    }
    updateSftpViewContext('popout:42', popoutView)

    const raw = window.localStorage.getItem(POPOUT_VIEW_STORAGE_KEY)
    expect(raw).not.toBeNull()
    expect(JSON.parse(raw ?? '{}')).toEqual({ 'popout:42': popoutView })
    expect(readPersistedPopoutViewContexts()).toEqual({ 'popout:42': popoutView })

    updateSftpViewContext('tab-a:pane-1', { localPath: '/main/only' })
    expect(window.localStorage.getItem(POPOUT_VIEW_STORAGE_KEY)).toBe(raw)
    expect(readPersistedPopoutViewContexts()).toEqual({ 'popout:42': popoutView })
  })

  it('合并写入保留已持久化字段；clear popout 键同时删除持久化记录', () => {
    updateSftpViewContext('popout:42', {
      localPath: '/home/user/docs',
      localScrollTop: 120,
    })
    updateSftpViewContext('popout:42', { remotePath: '/tmp' })

    expect(readPersistedPopoutViewContexts()['popout:42']).toMatchObject({
      localPath: '/home/user/docs',
      localScrollTop: 120,
      remotePath: '/tmp',
      localSort: { key: 'name', direction: 'asc' },
    })

    clearSftpViewContext('popout:42')
    expect(readPersistedPopoutViewContexts()).toEqual({})
    expect(getSftpViewContext('popout:42')).toBe(DEFAULT_SFTP_VIEW_CONTEXT)
  })

  it('hydrate 当前 key：恢复路径/排序/滚动；其他 key 保持未加载', () => {
    window.localStorage.setItem(
      POPOUT_VIEW_STORAGE_KEY,
      JSON.stringify({
        'popout:42': {
          localPath: '/home/user/docs',
          localSort: { key: 'mtime', direction: 'asc' },
          localScrollTop: 160,
          remotePath: '/var/log',
          remoteSort: { key: 'mtime', direction: 'desc' },
          remoteScrollTop: 340,
        },
        'popout:43': { localPath: '/other/session' },
      }),
    )

    hydratePopoutViewContext('popout:42')
    expect(getSftpViewContext('popout:42')).toMatchObject({
      localPath: '/home/user/docs',
      localSort: { key: 'mtime', direction: 'asc' },
      localScrollTop: 160,
      remotePath: '/var/log',
      remoteSort: { key: 'mtime', direction: 'desc' },
      remoteScrollTop: 340,
    })
    expect(useSftpViewContextStore.getState().contexts['popout:43']).toBeUndefined()
  })

  it('非法记录整体丢弃（排序键/方向、路径类型、负滚动、过滤/开关类型），合法记录保留', () => {
    window.localStorage.setItem(
      POPOUT_VIEW_STORAGE_KEY,
      JSON.stringify({
        'popout:42': { localPath: '/ok' },
        'popout:43': { localSort: { key: 'size', direction: 'asc' } },
        'popout:44': { remoteSort: { key: 'name', direction: 'sideways' } },
        'popout:45': { localPath: 42 },
        'popout:46': { localScrollTop: -1 },
        'popout:47': { remoteScrollTop: '120' },
        'popout:48': 'not-an-object',
        // F5 Task 1：过滤必须为字符串、开关必须为布尔；非法整条丢弃。
        'popout:49': { localNameFilter: 42 },
        'popout:50': { remoteNameFilter: null },
        'popout:51': { localShowHidden: 'false' },
        'popout:52': { remoteShowHidden: 0 },
        'tab-a:pane-1': { localPath: '/not-persisted' },
      }),
    )

    expect(readPersistedPopoutViewContexts()).toEqual({
      'popout:42': {
        localPath: '/ok',
        localSort: { key: 'name', direction: 'asc' },
        localScrollTop: 0,
        remoteSort: { key: 'name', direction: 'asc' },
        remoteScrollTop: 0,
        localSelectedPaths: [],
        remoteSelectedPaths: [],
        localNameFilter: '',
        localShowHidden: true,
        remoteNameFilter: '',
        remoteShowHidden: true,
      },
    })

    hydratePopoutViewContext('popout:43')
    expect(getSftpViewContext('popout:43')).toBe(DEFAULT_SFTP_VIEW_CONTEXT)
  })

  it('坏 JSON：读取/hydrate 降级为空，后续合法写入重建 map', () => {
    window.localStorage.setItem(POPOUT_VIEW_STORAGE_KEY, '{not-json')

    expect(readPersistedPopoutViewContexts()).toEqual({})
    hydratePopoutViewContext('popout:42')
    expect(getSftpViewContext('popout:42')).toBe(DEFAULT_SFTP_VIEW_CONTEXT)

    updateSftpViewContext('popout:42', { localPath: '/rebuilt' })
    expect(readPersistedPopoutViewContexts()['popout:42']).toMatchObject({
      localPath: '/rebuilt',
    })
  })

  it('同 key 已有内存状态时 hydrate 不覆盖（内存总是比持久化新）', () => {
    updateSftpViewContext('popout:42', { localPath: '/memory/newer' })
    window.localStorage.setItem(
      POPOUT_VIEW_STORAGE_KEY,
      JSON.stringify({ 'popout:42': { localPath: '/stale/persisted' } }),
    )

    hydratePopoutViewContext('popout:42')
    expect(getSftpViewContext('popout:42').localPath).toBe('/memory/newer')
  })

  it('写失败静默：内存更新与清理仍生效', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError')
    })

    expect(() => {
      updateSftpViewContext('popout:42', { localPath: '/still/in-memory' })
    }).not.toThrow()
    expect(getSftpViewContext('popout:42').localPath).toBe('/still/in-memory')
    expect(() => clearSftpViewContext('popout:42')).not.toThrow()
    expect(getSftpViewContext('popout:42')).toBe(DEFAULT_SFTP_VIEW_CONTEXT)
  })

  it('非 popout 键调用 hydrate 不读也不写持久化数据', () => {
    window.localStorage.setItem(
      POPOUT_VIEW_STORAGE_KEY,
      JSON.stringify({ 'popout:42': { localPath: '/x' } }),
    )

    hydratePopoutViewContext('tab-a:pane-1')
    hydratePopoutViewContext(undefined)
    expect(useSftpViewContextStore.getState().contexts).toEqual({})
  })

  it('主窗启动清理：删除旧 map、取消待写滚动，内存上下文不变', () => {
    updateSftpViewContext('popout:42', { localPath: '/previous/run' })
    updateSftpViewContext('popout:42', { localScrollTop: 20 })
    expect(readPersistedPopoutViewContexts()['popout:42']).toBeTruthy()

    clearPersistedPopoutViewContexts()
    expect(window.localStorage.getItem(POPOUT_VIEW_STORAGE_KEY)).toBeNull()
    // 内存状态不清（主窗清理只影响跨进程持久化批次）。
    expect(getSftpViewContext('popout:42').localPath).toBe('/previous/run')

    // 待写滚动已取消：flush 不会把旧批次重新写回。
    flushPopoutViewPersistence()
    expect(window.localStorage.getItem(POPOUT_VIEW_STORAGE_KEY)).toBeNull()
  })

  it('滚动落盘 leading+trailing 节流；flush 补写最后位置', () => {
    updateSftpViewContext('popout:42', { localScrollTop: 10 })
    // 首个滚动事件立即落盘（快速关闭也有位置）。
    expect(readPersistedPopoutViewContexts()['popout:42']?.localScrollTop).toBe(10)

    // 100ms 窗口内的连续滚动只保留最新值，不逐事件写盘。
    updateSftpViewContext('popout:42', { localScrollTop: 20 })
    updateSftpViewContext('popout:42', { localScrollTop: 30 })
    expect(readPersistedPopoutViewContexts()['popout:42']?.localScrollTop).toBe(10)

    flushPopoutViewPersistence()
    expect(readPersistedPopoutViewContexts()['popout:42']?.localScrollTop).toBe(30)
  })

  it('路径/排序更新立即落盘并取消待写滚动（合并最新快照）', () => {
    updateSftpViewContext('popout:42', { localScrollTop: 10 })
    updateSftpViewContext('popout:42', { localScrollTop: 20 })
    updateSftpViewContext('popout:42', { localPath: '/next' })

    expect(readPersistedPopoutViewContexts()['popout:42']).toMatchObject({
      localPath: '/next',
      localScrollTop: 20,
    })
    // 无待写值：flush 不改变结果。
    flushPopoutViewPersistence()
    expect(readPersistedPopoutViewContexts()['popout:42']).toMatchObject({
      localPath: '/next',
      localScrollTop: 20,
    })
  })

  it('合法写入重写 map 时删除非法记录与非 popout 键', () => {
    window.localStorage.setItem(
      POPOUT_VIEW_STORAGE_KEY,
      JSON.stringify({
        'popout:42': { localPath: '/valid' },
        'popout:43': { localSort: { key: 'size', direction: 'asc' } },
        'tab-1:pane-1': { localPath: '/not-persisted' },
      }),
    )
    hydratePopoutViewContext('popout:42')
    updateSftpViewContext('popout:42', { localScrollTop: 5 })

    const persisted = JSON.parse(
      window.localStorage.getItem(POPOUT_VIEW_STORAGE_KEY) ?? '{}',
    ) as Record<string, unknown>
    expect(Object.keys(persisted)).toEqual(['popout:42'])
    expect(persisted['popout:42']).toMatchObject({
      localPath: '/valid',
      localScrollTop: 5,
    })
  })
})

describe('名称过滤与隐藏开关（F5 Task 1：按 contextKey 隔离）', () => {
  it('缺省：过滤空串、显示隐藏文件（保持既有可见性）', () => {
    const view = getSftpViewContext('filter-default')
    expect(view.localNameFilter).toBe('')
    expect(view.remoteNameFilter).toBe('')
    expect(view.localShowHidden).toBe(true)
    expect(view.remoteShowHidden).toBe(true)
  })

  it('写入按 contextKey 隔离；字符串保留空格（不 trim）', () => {
    updateSftpViewContext('filter-a', {
      localNameFilter: ' notes ',
      localShowHidden: false,
    })
    updateSftpViewContext('filter-b', {
      remoteNameFilter: '日志',
      remoteShowHidden: false,
    })

    expect(getSftpViewContext('filter-a')).toMatchObject({
      localNameFilter: ' notes ',
      localShowHidden: false,
      remoteNameFilter: '',
      remoteShowHidden: true,
    })
    expect(getSftpViewContext('filter-b')).toMatchObject({
      localNameFilter: '',
      localShowHidden: true,
      remoteNameFilter: '日志',
      remoteShowHidden: false,
    })
    // 主窗键不落盘。
    expect(window.localStorage.length).toBe(0)
  })

  it('popout 持久化并恢复过滤/开关；旧记录缺失字段按缺省恢复', () => {
    updateSftpViewContext('popout:42', {
      localNameFilter: '报告',
      localShowHidden: false,
      remoteNameFilter: 'log ',
      remoteShowHidden: false,
    })
    expect(readPersistedPopoutViewContexts()['popout:42']).toMatchObject({
      localNameFilter: '报告',
      localShowHidden: false,
      remoteNameFilter: 'log ',
      remoteShowHidden: false,
    })

    // F3/F4 旧记录没有过滤字段：恢复缺省，不丢弃其余字段。
    window.localStorage.setItem(
      POPOUT_VIEW_STORAGE_KEY,
      JSON.stringify({
        ...readPersistedPopoutViewContexts(),
        'popout:legacy': { localPath: '/legacy' },
      }),
    )
    expect(readPersistedPopoutViewContexts()['popout:legacy']).toMatchObject({
      localPath: '/legacy',
      localNameFilter: '',
      localShowHidden: true,
      remoteNameFilter: '',
      remoteShowHidden: true,
    })

    useSftpViewContextStore.getState().reset()
    hydratePopoutViewContext('popout:42')
    expect(getSftpViewContext('popout:42')).toMatchObject({
      localNameFilter: '报告',
      localShowHidden: false,
      remoteNameFilter: 'log ',
      remoteShowHidden: false,
    })
  })
})
