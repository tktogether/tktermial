import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { createUnlockedFallbackStatus } from '../../appLock/api'
import { useAppLockStore } from '../../appLock/appLockStore'
import {
  MAX_MEMORY_PANES,
  useSessionRestoreStore,
  type PendingRestoreEntry,
} from '../sessionRestoreStore'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

const invokeMock = vi.mocked(invoke)

function makeEntry(label: string, extra: Partial<PendingRestoreEntry> = {}): PendingRestoreEntry {
  return {
    version: 1,
    contentAnsi: `line-${label}`,
    cols: 120,
    rows: 36,
    scrollOffsetFromBottom: 0,
    lineCount: 1,
    truncated: false,
    capturedAtUnixMs: Date.now(),
    ...extra,
  }
}

describe('sessionRestoreStore', () => {
  beforeEach(() => {
    invokeMock.mockReset()
    useSessionRestoreStore.getState().clearOnLock()
    useAppLockStore.setState({
      status: createUnlockedFallbackStatus(),
      hydrated: true,
      loadError: false,
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('peekPending 与 consumePending 分离（StrictMode 双挂载安全）', () => {
    const store = useSessionRestoreStore.getState()
    store.savePending('pane-1', makeEntry('alpha'))

    expect(store.peekPending('pane-1')?.contentAnsi).toBe('line-alpha')
    expect(store.peekPending('pane-1')?.contentAnsi).toBe('line-alpha')
    expect(store.consumePending('pane-1')?.contentAnsi).toBe('line-alpha')
    expect(store.peekPending('pane-1')).toBeNull()
    expect(store.consumePending('pane-1')).toBeNull()
  })

  it('LRU 上限 MAX_MEMORY_PANES = 20，访问后提升热度', () => {
    const store = useSessionRestoreStore.getState()
    for (let i = 0; i < MAX_MEMORY_PANES; i++) {
      store.savePending(`pane-${i}`, makeEntry(`${i}`))
    }
    // 触摸 pane-0，使其变为最新
    expect(store.peekPending('pane-0')?.contentAnsi).toBe('line-0')
    // 插入第 21 个，应淘汰 pane-1 而保留 pane-0
    store.savePending('pane-20', makeEntry('20'))
    expect(store.peekPending('pane-1')).toBeNull()
    expect(store.peekPending('pane-0')?.contentAnsi).toBe('line-0')
    expect(store.peekPending('pane-20')?.contentAnsi).toBe('line-20')
  })

  it('锁屏态 savePending 为 no-op，clearPane 与 clearOnLock 清空内存与缓存', () => {
    const store = useSessionRestoreStore.getState()
    store.savePending('pane-a', makeEntry('a'))
    store.savePending('pane-b', makeEntry('b'))
    store.setPersistCache(true, 'ok')
    store.registerFlushGetter('pane-a', () => ({
      kind: 'local',
      bookmarkId: null,
      label: 'local',
      cols: 80,
      rows: 24,
      scrollOffsetFromBottom: 0,
      contentAnsi: 'abc',
    }))

    store.clearPane('pane-a')
    expect(store.peekPending('pane-a')).toBeNull()
    expect(store.peekPending('pane-b')?.contentAnsi).toBe('line-b')

    store.clearOnLock()
    expect(store.peekPending('pane-b')).toBeNull()
    expect(useSessionRestoreStore.getState().persistEnabled).toBe(false)
    expect(useSessionRestoreStore.getState().configState).toBeNull()
    expect(Object.keys(useSessionRestoreStore.getState().flushGetters)).toHaveLength(0)

    useAppLockStore.setState({
      status: {
        ...createUnlockedFallbackStatus(),
        enabled: true,
        locked: true,
        idleTimeoutMinutes: 5,
      },
    })
    store.savePending('pane-locked', makeEntry('secret'))
    expect(store.peekPending('pane-locked')).toBeNull()
    // M-1: 锁屏态 setPersistCache 同样为 no-op
    store.setPersistCache(true, 'ok')
    expect(useSessionRestoreStore.getState().persistEnabled).toBe(false)
    expect(useSessionRestoreStore.getState().configState).toBeNull()
  })

  it('flushActiveSnapshotsForExit 遵守 persistEnabled && !locked 与 1500ms 超时', async () => {
    const getter = vi.fn(() => ({
      kind: 'local' as const,
      bookmarkId: null,
      label: '本地',
      cols: 80,
      rows: 24,
      scrollOffsetFromBottom: 0,
      contentAnsi: 'hello',
    }))
    useSessionRestoreStore.getState().registerFlushGetter('pane-1', getter)

    // persistEnabled 为 false 时不调用保存
    await useSessionRestoreStore.getState().flushActiveSnapshotsForExit(1500)
    expect(getter).not.toHaveBeenCalled()
    expect(invokeMock).not.toHaveBeenCalled()

    // 开启且锁屏时不调用保存
    useSessionRestoreStore.getState().setPersistCache(true, 'ok')
    useAppLockStore.setState({
      status: {
        ...createUnlockedFallbackStatus(),
        enabled: true,
        locked: true,
        idleTimeoutMinutes: 5,
      },
    })
    await useSessionRestoreStore.getState().flushActiveSnapshotsForExit(1500)
    expect(getter).not.toHaveBeenCalled()
    expect(invokeMock).not.toHaveBeenCalled()

    // 开启且解锁时并发保存
    useAppLockStore.setState({
      status: {
        ...createUnlockedFallbackStatus(),
        enabled: true,
        locked: false,
        idleTimeoutMinutes: 5,
      },
    })
    invokeMock.mockResolvedValue({ id: '1' })
    await useSessionRestoreStore.getState().flushActiveSnapshotsForExit(1500)
    expect(getter).toHaveBeenCalledTimes(1)
    expect(invokeMock).toHaveBeenCalledWith('session_restore_save', {
      input: {
        kind: 'local',
        bookmarkId: null,
        label: '本地',
        cols: 80,
        rows: 24,
        scrollOffsetFromBottom: 0,
        contentAnsi: 'hello',
      },
    })

    // 超时兜底不卡死
    vi.useFakeTimers()
    invokeMock.mockImplementation(() => new Promise(() => {}))
    const p = useSessionRestoreStore.getState().flushActiveSnapshotsForExit(50)
    await vi.advanceTimersByTimeAsync(60)
    await expect(p).resolves.toBeUndefined()
  })

  it('零触碰 localStorage 与 sessionStorage', () => {
    const lsSet = vi.spyOn(Storage.prototype, 'setItem')
    const lsGet = vi.spyOn(Storage.prototype, 'getItem')
    const store = useSessionRestoreStore.getState()
    store.savePending('pane-z', makeEntry('zero-storage'))
    store.peekPending('pane-z')
    store.consumePending('pane-z')
    store.clearOnLock()
    expect(lsSet).not.toHaveBeenCalled()
    expect(lsGet).not.toHaveBeenCalled()
  })
})
