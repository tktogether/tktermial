import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { invoke } from '@tauri-apps/api/core'
import MonitorPanel from '../MonitorPanel'
import { useMonitorStore } from '../monitorStore'
import { useAppLockStore } from '../../appLock/appLockStore'
import { createUnlockedFallbackStatus } from '../../appLock/api'
import type { MonitorSampleDto } from '../types'
import '../../../i18n'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

const invokeMock = vi.mocked(invoke)

function makeBaselineSample(sessionId = 101): MonitorSampleDto {
  return {
    sessionId,
    sampledAtMs: 1000,
    status: 'ok',
    baselinePending: true,
    baselineReason: 'initial',
    netBaselineReason: 'initial',
    diskUnavailable: false,
    osLabel: 'Linux',
    memory: {
      totalBytes: 8 * 1024 * 1024 * 1024,
      usedBytes: 2 * 1024 * 1024 * 1024,
      availableBytes: 6 * 1024 * 1024 * 1024,
      usedPct: 25,
      swapTotalBytes: 2 * 1024 * 1024 * 1024,
      swapUsedBytes: 512 * 1024 * 1024,
    },
    load: { load1: 0.42, load5: 0.35, load15: 0.28 },
    disks: [
      {
        mountPoint: '/',
        filesystem: '/dev/sda1',
        totalBytes: 100 * 1024 * 1024 * 1024,
        usedBytes: 40 * 1024 * 1024 * 1024,
        availBytes: 60 * 1024 * 1024 * 1024,
        usedPct: 40,
      },
    ],
  }
}

function makeFullSample(sessionId = 101, cpu = 33.3, sampledAtMs = 3000): MonitorSampleDto {
  return {
    ...makeBaselineSample(sessionId),
    sampledAtMs,
    baselinePending: false,
    baselineReason: undefined,
    netBaselineReason: undefined,
    cpu: { totalPct: cpu, userPct: 23.3, sysPct: 10, iowaitPct: 2.5 },
    network: {
      rxBytesPerSec: 4096,
      txBytesPerSec: 2048,
      interfaces: [{ name: 'eth0', rxBytesPerSec: 4096, txBytesPerSec: 2048 }],
    },
  }
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve()
    })
  }
}

describe('MonitorPanel', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    invokeMock.mockReset()
    useMonitorStore.getState().clearAll()
    useAppLockStore.getState().resetForTest()
    useAppLockStore.getState().applyStatus(createUnlockedFallbackStatus())
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('首帧 baselinePending 不展示假 0%，同时正常展示内存/负载/磁盘', async () => {
    invokeMock.mockResolvedValueOnce(makeBaselineSample()).mockResolvedValueOnce(makeFullSample())

    render(<MonitorPanel sessionId={101} phase="ready" />)
    await flushMicrotasks()

    expect(screen.getByTestId('monitor-cpu-pending').textContent).toBe('等待基准差值')
    expect(screen.getByTestId('monitor-kpi-cpu').textContent).not.toContain('0.0%')
    expect(screen.getByTestId('monitor-chart-net-notice').textContent).toBe('等待网络基准差值')
    expect(screen.getByTestId('monitor-kpi-mem').textContent).toContain('25.0%')
    expect(screen.getByTestId('monitor-kpi-load').textContent).toContain('0.42')
    expect(screen.getByTestId('monitor-disks-section').textContent).toContain('/')

    await act(async () => {
      vi.advanceTimersByTime(2000)
    })
    await flushMicrotasks()

    expect(screen.getByTestId('monitor-kpi-cpu').textContent).toContain('33.3%')
    expect(screen.queryByTestId('monitor-chart-net-notice')).toBeNull()
    expect(screen.getByTestId('monitor-net-ifaces').textContent).toContain('eth0')
  })

  it('网络独立重置与 diskUnavailable 不连坐 CPU 指标', async () => {
    const sample: MonitorSampleDto = {
      ...makeFullSample(101, 55.5),
      network: undefined,
      netBaselineReason: 'net_iface_changed',
      diskUnavailable: true,
      disks: [],
    }
    invokeMock.mockResolvedValueOnce(sample)

    render(<MonitorPanel sessionId={101} phase="ready" />)
    await flushMicrotasks()

    expect(screen.getByTestId('monitor-kpi-cpu').textContent).toContain('55.5%')
    expect(screen.getByTestId('monitor-chart-net-notice').textContent).toBe('网卡变化，正在重新建立基准')
    expect(screen.getByTestId('monitor-disk-unavailable').textContent).toContain('磁盘信息暂不可用')
  })

  it('串行 setTimeout 慢响应不并发堆积', async () => {
    let resolveFirst: ((val: MonitorSampleDto) => void) | null = null
    invokeMock.mockImplementationOnce(
      () =>
        new Promise<MonitorSampleDto>((resolve) => {
          resolveFirst = resolve
        }),
    )

    render(<MonitorPanel sessionId={101} phase="ready" />)
    await flushMicrotasks()
    expect(invokeMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      vi.advanceTimersByTime(10_000)
    })
    // 上一帧未 resolve 前绝不再发第二次
    expect(invokeMock).toHaveBeenCalledTimes(1)

    invokeMock.mockResolvedValueOnce(makeFullSample())
    await act(async () => {
      resolveFirst?.(makeBaselineSample())
    })
    await flushMicrotasks()
    expect(invokeMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      vi.advanceTimersByTime(2000)
    })
    await flushMicrotasks()
    expect(invokeMock).toHaveBeenCalledTimes(2)
  })

  it('visibilitychange 隐藏立即暂停，恢复可见重新采样', async () => {
    invokeMock.mockResolvedValue(makeFullSample())
    render(<MonitorPanel sessionId={101} phase="ready" />)
    await flushMicrotasks()
    expect(invokeMock).toHaveBeenCalledTimes(1)

    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
    })

    await act(async () => {
      vi.advanceTimersByTime(10_000)
    })
    expect(invokeMock).toHaveBeenCalledTimes(1)

    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await flushMicrotasks()
    expect(invokeMock).toHaveBeenCalledTimes(2)
  })

  it('连续 3 次可恢复错误自动暂停并支持手动重试', async () => {
    invokeMock.mockResolvedValue({
      sessionId: 101,
      sampledAtMs: 1000,
      status: 'timeout',
      baselinePending: false,
      diskUnavailable: false,
      disks: [],
    })

    render(<MonitorPanel sessionId={101} phase="ready" />)
    await flushMicrotasks()
    expect(invokeMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      vi.advanceTimersByTime(2000)
    })
    await flushMicrotasks()
    expect(invokeMock).toHaveBeenCalledTimes(2)

    await act(async () => {
      vi.advanceTimersByTime(2000)
    })
    await flushMicrotasks()
    expect(invokeMock).toHaveBeenCalledTimes(3)
    expect(screen.getByTestId('monitor-status-text').textContent).toBe('已自动暂停')

    await act(async () => {
      vi.advanceTimersByTime(10_000)
    })
    expect(invokeMock).toHaveBeenCalledTimes(3)

    invokeMock.mockResolvedValueOnce(makeFullSample())
    fireEvent.click(screen.getByTestId('monitor-retry-btn'))
    await flushMicrotasks()
    expect(invokeMock).toHaveBeenCalledTimes(4)
    expect(screen.getByTestId('monitor-status-text').textContent).toBe('采集中')
  })

  it.each(['unsupported_os', 'exec_rejected', 'output_limit'] as const)(
    '不可恢复状态 %s 首次即自动暂停轮询',
    async (status) => {
      invokeMock.mockResolvedValueOnce({
        sessionId: 101,
        sampledAtMs: 1000,
        status,
        baselinePending: false,
        diskUnavailable: false,
        disks: [],
      })

      render(<MonitorPanel sessionId={101} phase="ready" />)
      await flushMicrotasks()
      expect(invokeMock).toHaveBeenCalledTimes(1)
      expect(screen.getByTestId('monitor-error-banner')).toBeTruthy()
      expect(screen.getByTestId('monitor-status-text').textContent).toBe('已自动暂停')

      await act(async () => {
        vi.advanceTimersByTime(10_000)
      })
      expect(invokeMock).toHaveBeenCalledTimes(1)
    },
  )

  it('disconnected 状态展示关闭分屏按钮并停止轮询', async () => {
    const onClosePane = vi.fn()
    invokeMock.mockResolvedValueOnce({
      sessionId: 101,
      sampledAtMs: 1000,
      status: 'disconnected',
      baselinePending: false,
      diskUnavailable: false,
      disks: [],
    })

    render(<MonitorPanel sessionId={101} phase="ready" onClosePane={onClosePane} />)
    await flushMicrotasks()
    expect(screen.getByTestId('monitor-panel-disconnected')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '关闭分屏' }))
    expect(onClosePane).toHaveBeenCalledTimes(1)

    await act(async () => {
      vi.advanceTimersByTime(10_000)
    })
    expect(invokeMock).toHaveBeenCalledTimes(1)
  })

  it('app_locked 错误静默吞掉（无错误横幅/无 parse_error/不计失败）', async () => {
    invokeMock.mockRejectedValueOnce('app_locked')

    render(<MonitorPanel sessionId={101} phase="ready" />)
    await flushMicrotasks()
    expect(screen.queryByTestId('monitor-error-banner')).toBeNull()
    expect(useMonitorStore.getState().latestBySession[101]).toBeUndefined()
  })

  it('clearEpoch 锁屏竞态丢弃在途晚到响应', async () => {
    let resolveInFlight: ((val: MonitorSampleDto) => void) | null = null
    invokeMock.mockImplementationOnce(
      () =>
        new Promise<MonitorSampleDto>((resolve) => {
          resolveInFlight = resolve
        }),
    )

    render(<MonitorPanel sessionId={101} phase="ready" />)
    await flushMicrotasks()

    act(() => {
      useMonitorStore.getState().clearAll()
    })

    await act(async () => {
      resolveInFlight?.(makeFullSample(101, 88.8))
    })
    await flushMicrotasks()

    expect(useMonitorStore.getState().historyBySession[101]).toBeUndefined()
    expect(useMonitorStore.getState().latestBySession[101]).toBeUndefined()
  })

  it('I-1 回归：慢请求在途切后台再切回前台不死锁，刷新按钮可点且晚到旧响应不破坏状态', async () => {
    let resolveSlow: ((val: MonitorSampleDto) => void) | null = null
    invokeMock.mockImplementationOnce(
      () =>
        new Promise<MonitorSampleDto>((resolve) => {
          resolveSlow = resolve
        }),
    )

    render(<MonitorPanel sessionId={101} phase="ready" />)
    await flushMicrotasks()
    expect(invokeMock).toHaveBeenCalledTimes(1)
    expect((screen.getByTestId('monitor-refresh-btn') as HTMLButtonElement).disabled).toBe(true)

    // 切后台：必须立即取消并复位 inFlight。
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect((screen.getByTestId('monitor-refresh-btn') as HTMLButtonElement).disabled).toBe(false)

    // 切回前台：立即发起新请求，不再被旧在途锁死。
    invokeMock.mockResolvedValueOnce(makeFullSample(101, 44.4, 3000))
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await flushMicrotasks()
    expect(invokeMock).toHaveBeenCalledTimes(2)
    expect(screen.getByTestId('monitor-kpi-cpu').textContent).toContain('44.4%')
    expect((screen.getByTestId('monitor-refresh-btn') as HTMLButtonElement).disabled).toBe(false)

    // 旧慢请求晚到必须被丢弃，不能回滚 44.4% 或破坏后续调度。
    await act(async () => {
      resolveSlow?.(makeFullSample(101, 99.9, 1000))
    })
    await flushMicrotasks()
    expect(screen.getByTestId('monitor-kpi-cpu').textContent).toContain('44.4%')

    // 后续定时轮询继续正常触发。
    invokeMock.mockResolvedValueOnce(makeFullSample(101, 22.2, 5000))
    await act(async () => {
      vi.advanceTimersByTime(2000)
    })
    await flushMicrotasks()
    expect(invokeMock).toHaveBeenCalledTimes(3)
    expect(screen.getByTestId('monitor-kpi-cpu').textContent).toContain('22.2%')
  })

  it('M-1 回归：低流量/全 0 网络图 Y 轴上限标签与图形 effectiveMax 统一为 1.00 KiB/s', async () => {
    invokeMock.mockResolvedValueOnce({
      ...makeFullSample(101, 10),
      network: { rxBytesPerSec: 0, txBytesPerSec: 0, interfaces: [] },
    })

    render(<MonitorPanel sessionId={101} phase="ready" />)
    await flushMicrotasks()
    expect(screen.getByTestId('monitor-chart-net').querySelector('.monitor-chart-scale')?.textContent).toBe('1.00 KiB/s')
  })

  it('M-2 回归：切换 sessionId 首帧不闪现旧会话错误横幅且重置 autoPaused', async () => {
    invokeMock.mockResolvedValueOnce({
      sessionId: 101,
      sampledAtMs: 1000,
      status: 'exec_rejected',
      baselinePending: false,
      diskUnavailable: false,
      disks: [],
    })

    const { rerender } = render(<MonitorPanel sessionId={101} phase="ready" />)
    await flushMicrotasks()
    expect(screen.getByTestId('monitor-error-banner')).toBeTruthy()
    expect(screen.getByTestId('monitor-status-text').textContent).toBe('已自动暂停')

    invokeMock.mockResolvedValueOnce(makeFullSample(102, 18.8, 3000))
    rerender(<MonitorPanel sessionId={102} phase="ready" />)
    await flushMicrotasks()
    expect(screen.queryByTestId('monitor-error-banner')).toBeNull()
    expect(screen.getByTestId('monitor-kpi-cpu').textContent).toContain('18.8%')
    expect(screen.getByTestId('monitor-status-text').textContent).toBe('采集中')
  })

  it('components.css 监控状态文字统一使用 --green-text，零硬编码色值且零 backdrop-filter', () => {
    const css = readFileSync(join(import.meta.dirname, '..', '..', '..', 'styles', 'components.css'), 'utf-8')
    const start = css.indexOf('/* ===== M3 B5 会话右侧 SSH 实时监控面板 =====')
    expect(start).toBeGreaterThan(-1)
    const section = css.slice(start)
    const stripped = section.replace(/\/\*[\s\S]*?\*\//g, '')
    expect(stripped).toContain('.monitor-status-text.tone-ok { color: var(--green-text); }')
    expect(stripped).not.toMatch(/color:\s*var\(--green\)\s*;/)
    expect(stripped).not.toContain('backdrop-filter')
    expect(stripped).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
  })
})
