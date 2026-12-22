//! M2b tunnel store 单测：单调 `revision` 去陈旧（R5）、`clearSession` 与在途 fetch 守卫。

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { useTunnelStore } from '../store'
import type { TunnelStatusSnapshot } from '../types'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))

const invokeMock = vi.mocked(invoke)

function snap(overrides: Partial<TunnelStatusSnapshot> = {}): TunnelStatusSnapshot {
  return {
    sessionId: 7,
    revision: 1,
    ruleId: 'r-1',
    kind: 'local',
    state: 'listening',
    bindHost: '127.0.0.1',
    bindPort: 8080,
    effectiveHost: '127.0.0.1',
    effectivePort: 8080,
    targetHost: '10.0.0.2',
    targetPort: 80,
    enabled: true,
    activeConnections: 0,
    errorCode: null,
    errorMessage: null,
    ...overrides,
  }
}

describe('useTunnelStore revision 单调去陈旧（R5）', () => {
  beforeEach(() => {
    invokeMock.mockReset()
    useTunnelStore.getState().resetAll()
  })

  it('丢弃旧 revision 的单条事件，接受新 revision 与同 revision', () => {
    const store = useTunnelStore.getState()
    store.applySnapshot(snap({ revision: 5, state: 'listening', activeConnections: 3 }))
    // 迟到的旧事件不得回滚
    store.applySnapshot(snap({ revision: 4, state: 'connecting', activeConnections: 0 }))

    let list = useTunnelStore.getState().snapshotsBySession[7]
    expect(list).toHaveLength(1)
    expect(list[0].revision).toBe(5)
    expect(list[0].state).toBe('listening')
    expect(list[0].activeConnections).toBe(3)

    // 同 revision 幂等更新、更高 revision 更新
    store.applySnapshot(snap({ revision: 6, state: 'stopped', activeConnections: 0 }))
    list = useTunnelStore.getState().snapshotsBySession[7]
    expect(list[0].revision).toBe(6)
    expect(list[0].state).toBe('stopped')
  })

  it('丢弃旧 revision 的 tunnel_list 整表响应', () => {
    const store = useTunnelStore.getState()
    store.applySnapshot(snap({ ruleId: 'r-1', revision: 10, state: 'listening' }))
    // 旧 tunnel_list 响应返回（revision=8 < max=10）
    store.applyList(7, [
      snap({ ruleId: 'r-1', revision: 8, state: 'connecting' }),
      snap({ ruleId: 'r-2', revision: 8, state: 'listening' }),
    ])

    const list = useTunnelStore.getState().snapshotsBySession[7]
    expect(list).toHaveLength(1)
    expect(list[0].ruleId).toBe('r-1')
    expect(list[0].state).toBe('listening')
    expect(list[0].revision).toBe(10)
  })

  it('混合 revision 的 tunnel_list 按规则保留较新快照', () => {
    const store = useTunnelStore.getState()
    store.applySnapshot(snap({ ruleId: 'r-1', revision: 10, state: 'failed', errorCode: 'address_in_use' }))
    store.applyList(7, [
      snap({ ruleId: 'r-1', revision: 9, state: 'connecting', errorCode: null }),
      snap({ ruleId: 'r-2', revision: 11, state: 'listening' }),
    ])

    const list = useTunnelStore.getState().snapshotsBySession[7]
    expect(list).toHaveLength(2)
    expect(list[0].state).toBe('failed')
    expect(list[0].revision).toBe(10)
    expect(list[1].ruleId).toBe('r-2')
    expect(list[1].revision).toBe(11)
  })

  it('clearSession 清理缓存并丢弃在途旧 fetchSession 结果', async () => {
    let resolveList: ((v: TunnelStatusSnapshot[]) => void) | undefined
    invokeMock.mockImplementationOnce(
      () =>
        new Promise<TunnelStatusSnapshot[]>((resolve) => {
          resolveList = resolve
        }),
    )

    const pending = useTunnelStore.getState().fetchSession(7)
    useTunnelStore.getState().clearSession(7)
    resolveList?.([snap({ sessionId: 7, revision: 1 })])
    await pending

    expect(useTunnelStore.getState().snapshotsBySession[7]).toBeUndefined()
  })

  it('会话隔离：清理会话 7 不影响会话 8', () => {
    const store = useTunnelStore.getState()
    store.applySnapshot(snap({ sessionId: 7, revision: 1 }))
    store.applySnapshot(snap({ sessionId: 8, revision: 1 }))
    store.clearSession(7)
    expect(useTunnelStore.getState().snapshotsBySession[7]).toBeUndefined()
    expect(useTunnelStore.getState().snapshotsBySession[8]).toHaveLength(1)
  })

  it('Important #1：clearSession 后迟到的高 revision 事件绝不复活会话；activateSession 后恢复接收', async () => {
    const store = useTunnelStore.getState()
    store.applySnapshot(snap({ sessionId: 9, revision: 1, state: 'listening' }))
    store.clearSession(9)

    // 迟到的高 revision 事件与 fetchSession 均不得复活会话 9
    store.applySnapshot(snap({ sessionId: 9, revision: 99, state: 'listening' }))
    expect(useTunnelStore.getState().snapshotsBySession[9]).toBeUndefined()

    invokeMock.mockResolvedValueOnce([snap({ sessionId: 9, revision: 100 })])
    await store.fetchSession(9)
    expect(invokeMock).not.toHaveBeenCalled()
    expect(useTunnelStore.getState().snapshotsBySession[9]).toBeUndefined()

    // 显式激活（新会话建立）后可正常拉取与接收事件
    store.activateSession(9)
    await store.fetchSession(9)
    expect(invokeMock).toHaveBeenCalledWith('tunnel_list', { sessionId: 9 })
    expect(useTunnelStore.getState().snapshotsBySession[9]).toHaveLength(1)
    expect(useTunnelStore.getState().snapshotsBySession[9][0].revision).toBe(100)
  })
})
