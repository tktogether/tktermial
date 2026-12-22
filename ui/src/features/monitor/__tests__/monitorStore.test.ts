import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useMonitorStore } from '../monitorStore'
import { MONITOR_MAX_HISTORY_POINTS, type MonitorSampleDto } from '../types'

function makeSample(sessionId: number, sampledAtMs: number, cpuPct = 20): MonitorSampleDto {
  return {
    sessionId,
    sampledAtMs,
    status: 'ok',
    baselinePending: false,
    diskUnavailable: false,
    osLabel: 'Linux',
    cpu: { totalPct: cpuPct, userPct: cpuPct * 0.7, sysPct: cpuPct * 0.3, iowaitPct: 1 },
    memory: {
      totalBytes: 8 * 1024 * 1024 * 1024,
      usedBytes: 4 * 1024 * 1024 * 1024,
      availableBytes: 4 * 1024 * 1024 * 1024,
      usedPct: 50,
      swapTotalBytes: 0,
      swapUsedBytes: 0,
    },
    load: { load1: 0.5, load5: 0.4, load15: 0.3 },
    disks: [],
    network: { rxBytesPerSec: 1024, txBytesPerSec: 2048, interfaces: [] },
  }
}

describe('useMonitorStore', () => {
  beforeEach(() => {
    useMonitorStore.getState().clearAll()
    window.localStorage.clear()
  })

  it('单会话 60 点环缓冲淘汰最旧点，且零 localStorage 写入', () => {
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem')
    const store = useMonitorStore.getState()

    for (let i = 1; i <= MONITOR_MAX_HISTORY_POINTS + 15; i += 1) {
      store.pushSample(makeSample(1, i * 1000, i % 100))
    }

    const hist = useMonitorStore.getState().historyBySession[1]
    expect(hist).toHaveLength(MONITOR_MAX_HISTORY_POINTS)
    expect(hist[0].sampledAtMs).toBe(16_000)
    expect(hist[hist.length - 1].sampledAtMs).toBe(75_000)
    expect(setItemSpy).not.toHaveBeenCalled()
    expect(window.localStorage.length).toBe(0)
    setItemSpy.mockRestore()
  })

  it('clearEpoch 在 clearAll 后严格自增并阻断晚到写入', () => {
    const epoch0 = useMonitorStore.getState().clearEpoch
    useMonitorStore.getState().pushSample(makeSample(1, 1000, 10), epoch0)
    expect(useMonitorStore.getState().historyBySession[1]).toHaveLength(1)

    useMonitorStore.getState().clearAll()
    const epoch1 = useMonitorStore.getState().clearEpoch
    expect(epoch1).toBe(epoch0 + 1)
    expect(useMonitorStore.getState().historyBySession[1]).toBeUndefined()
    expect(useMonitorStore.getState().latestBySession[1]).toBeUndefined()

    // 旧 epoch 晚到响应必须被拒绝
    const accepted = useMonitorStore.getState().pushSample(makeSample(1, 2000, 99), epoch0)
    expect(accepted).toBe(false)
    expect(useMonitorStore.getState().historyBySession[1]).toBeUndefined()
    expect(useMonitorStore.getState().latestBySession[1]).toBeUndefined()

    // 新 epoch 正常写入
    const acceptedNew = useMonitorStore.getState().pushSample(makeSample(1, 3000, 30), epoch1)
    expect(acceptedNew).toBe(true)
    expect(useMonitorStore.getState().historyBySession[1]).toHaveLength(1)
  })

  it('clearSession 仅清理目标会话且 busy 不覆盖既有样本', () => {
    useMonitorStore.getState().pushSample(makeSample(1, 1000, 25))
    useMonitorStore.getState().pushSample(makeSample(2, 1000, 75))

    const busyAccepted = useMonitorStore.getState().pushSample({
      sessionId: 1,
      sampledAtMs: 2000,
      status: 'busy',
      baselinePending: false,
      diskUnavailable: false,
      disks: [],
    })
    expect(busyAccepted).toBe(false)
    expect(useMonitorStore.getState().latestBySession[1].cpu?.totalPct).toBe(25)

    useMonitorStore.getState().clearSession(1)
    expect(useMonitorStore.getState().latestBySession[1]).toBeUndefined()
    expect(useMonitorStore.getState().historyBySession[1]).toBeUndefined()
    expect(useMonitorStore.getState().latestBySession[2].cpu?.totalPct).toBe(75)
    expect(useMonitorStore.getState().historyBySession[2]).toHaveLength(1)
  })
})
