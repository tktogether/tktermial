import { StrictMode } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import TerminalView from '../TerminalView'
import { createUnlockedFallbackStatus } from '../../appLock/api'
import { useAppLockStore } from '../../appLock/appLockStore'
import { useCommandBlocksStore } from '../shellIntegration'
import { useSessionRestoreStore } from '../../sessionRestore/sessionRestoreStore'
import { failureForCode } from '../session'
import '../../../i18n'

const { eventOrder, termInstances, mockWriteMode } = vi.hoisted(() => ({
  eventOrder: [] as string[],
  termInstances: [] as Array<{
    write: ReturnType<typeof vi.fn>
    clear: ReturnType<typeof vi.fn>
    scrollToLine: ReturnType<typeof vi.fn>
    onData: ReturnType<typeof vi.fn>
    triggerData: (d: string) => void
    triggerOsc133: (d: string) => void
    buffer: {
      normal: {
        type: 'normal'
        length: number
        baseY: number
        viewportY: number
        cursorY: number
        getLine: (y: number) => { isWrapped: boolean; length: number; getCell: (x: number) => unknown; translateToString: () => string } | undefined
        getNullCell: () => unknown
      }
      active: unknown
    }
    setLines: (lines: string[], baseY?: number, viewportY?: number) => void
  }>,
  mockWriteMode: { mode: 'sync' as 'sync' | 'defer' | 'hang', pendingCbs: [] as Array<() => void> },
}))

function createMockCell(ch: string) {
  return {
    getWidth: () => 1,
    getChars: () => ch,
    getCode: () => ch.codePointAt(0) ?? 0,
    getFgColorMode: () => 0,
    getBgColorMode: () => 0,
    getFgColor: () => 0,
    getBgColor: () => 0,
    isBold: () => 0,
    isItalic: () => 0,
    isDim: () => 0,
    isUnderline: () => 0,
    isBlink: () => 0,
    isInverse: () => 0,
    isInvisible: () => 0,
    isStrikethrough: () => 0,
    isOverline: () => 0,
    isFgRGB: () => false,
    isBgRGB: () => false,
    isFgPalette: () => false,
    isBgPalette: () => false,
    isFgDefault: () => true,
    isBgDefault: () => true,
    isAttributeDefault: () => true,
  }
}

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    options: Record<string, unknown> = {}
    cols = 80
    rows = 24
    private _dataHandler: ((d: string) => void) | null = null
    private _osc133Handler: ((d: string) => boolean) | null = null
    private _lines: string[] = []
    buffer: {
      normal: {
        type: 'normal'
        length: number
        baseY: number
        viewportY: number
        cursorY: number
        getLine: (y: number) => { isWrapped: boolean; length: number; getCell: (x: number) => unknown; translateToString: () => string } | undefined
        getNullCell: () => unknown
      }
      active: unknown
    }
    parser = {
      registerOscHandler: vi.fn((ident: number, cb: (d: string) => boolean) => {
        if (ident === 133) this._osc133Handler = cb
        return { dispose: vi.fn() }
      }),
    }
    loadAddon = vi.fn()
    open = vi.fn()
    focus = vi.fn()
    refresh = vi.fn()
    scrollToLine = vi.fn()
    clear = vi.fn(() => {
      this._lines = []
      this.buffer.normal.length = 0
    })
    registerMarker = vi.fn(() => ({ line: 0, dispose: vi.fn() }))
    write = vi.fn((data: string | Uint8Array, cb?: () => void) => {
      const text = typeof data === 'string' ? data : new TextDecoder().decode(data)
      eventOrder.push(`write:${text.slice(0, 12)}`)
      // 模拟 xterm 对未清洗危险序列产生 DSR / OSC 133 副作用
      if (text.includes('\x1b[6n')) {
        this._dataHandler?.('\x1b[1;1R')
      }
      if (text.includes('\x1b]133;A')) {
        this._osc133Handler?.('A')
        this._osc133Handler?.('D;0')
      }
      if (cb) {
        if (mockWriteMode.mode === 'sync') {
          eventOrder.push('write-cb')
          cb()
        } else if (mockWriteMode.mode === 'defer') {
          mockWriteMode.pendingCbs.push(() => {
            eventOrder.push('write-cb')
            cb()
          })
        }
        // 'hang' 故意不调用 cb，测试 2000ms 超时兜底
      }
    })
    onData = vi.fn((cb: (d: string) => void) => {
      eventOrder.push('attachInput')
      this._dataHandler = cb
      return { dispose: vi.fn() }
    })
    onResize = vi.fn().mockReturnValue({ dispose: vi.fn() })
    attachCustomKeyEventHandler = vi.fn()
    hasSelection = vi.fn().mockReturnValue(false)
    getSelection = vi.fn().mockReturnValue('')
    clearSelection = vi.fn()
    dispose = vi.fn()
    triggerData = (d: string) => {
      this._dataHandler?.(d)
    }
    triggerOsc133 = (d: string) => {
      this._osc133Handler?.(d)
    }
    setLines = (lines: string[], baseY = 10, viewportY = 10) => {
      this._lines = lines
      this.buffer.normal.length = lines.length
      this.buffer.normal.baseY = baseY
      this.buffer.normal.viewportY = viewportY
    }

    constructor() {
      const normal = {
        type: 'normal' as const,
        length: 0,
        baseY: 0,
        viewportY: 0,
        cursorY: 0,
        getLine: (y: number) => {
          const s = this._lines[y]
          if (s === undefined) return undefined
          return {
            isWrapped: false,
            length: s.length,
            getCell: (x: number) => (x < s.length ? createMockCell(s[x]) : undefined),
            translateToString: () => s,
          }
        },
        getNullCell: () => createMockCell(' '),
      }
      this.buffer = {
        normal,
        active: normal,
      }
      termInstances.push(this)
    }
  },
}))
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit = vi.fn()
    dispose = vi.fn()
  },
}))

const invokeMock = vi.mocked(invoke)
const listenMock = vi.mocked(listen)

type TestEvent = { event: string; id: number; payload: unknown }
const listeners = new Map<string, (event: TestEvent) => void>()

function emit(name: string, payload: unknown): void {
  const handler = listeners.get(name)
  if (!handler) throw new Error(`no listener for ${name}`)
  handler({ event: name, id: 0, payload })
}

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      },
    )
  }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
})

beforeEach(() => {
  vi.clearAllMocks()
  listeners.clear()
  eventOrder.length = 0
  termInstances.length = 0
  mockWriteMode.mode = 'sync'
  mockWriteMode.pendingCbs = []
  useSessionRestoreStore.getState().clearOnLock()
  useCommandBlocksStore.getState().clearAll()
  useAppLockStore.setState({
    status: createUnlockedFallbackStatus(),
    hydrated: true,
    loadError: false,
  })
  invokeMock.mockImplementation(async (cmd: string) => {
    if (cmd === 'session_attach') {
      eventOrder.push('attach')
    }
    return undefined
  })
  listenMock.mockImplementation(async (event: string, handler: (event: TestEvent) => void) => {
    listeners.set(event, handler)
    return () => {
      listeners.delete(event)
    }
  })
})

afterEach(() => {
  vi.useRealTimers()
  cleanup()
})

describe('TerminalView 会话恢复', () => {
  it('StrictMode 双挂载：历史完整恢复且仅消费一次，write-cb 早于 attachInput 与 attach', async () => {
    mockWriteMode.mode = 'defer'
    useSessionRestoreStore.getState().savePending('pane-sm', {
      version: 1,
      contentAnsi: 'prev-output\x1b[6n\x1b]133;A\x07',
      cols: 80,
      rows: 24,
      scrollOffsetFromBottom: 15,
      lineCount: 1,
      truncated: true,
      capturedAtUnixMs: 1000,
    })

    render(
      <StrictMode>
        <TerminalView
          sessionId="10"
          paneId="pane-sm"
          kind={{ Local: null } as never}
          onClose={vi.fn()}
        />
      </StrictMode>,
    )

    // StrictMode 首次卸载后，第二次挂载仍能 peek 到 pending（未提前消费）
    expect(useSessionRestoreStore.getState().peekPending('pane-sm')).not.toBeNull()
    expect(termInstances.length).toBeGreaterThanOrEqual(2)
    const activeTerm = termInstances[termInstances.length - 1]
    activeTerm.setLines(Array.from({ length: 50 }, (_, i) => `row-${i}`), 40, 40)

    // 回调完成前尚未 attachInput / attach，且未消费 pending
    await act(async () => {
      await Promise.resolve()
    })
    expect(eventOrder.includes('attachInput')).toBe(false)
    expect(eventOrder.includes('attach')).toBe(false)
    expect(useSessionRestoreStore.getState().peekPending('pane-sm')).not.toBeNull()

    // 触发最后一次挂载对应的 write 回调
    await act(async () => {
      const lastCb = mockWriteMode.pendingCbs[mockWriteMode.pendingCbs.length - 1]
      lastCb()
    })

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('session_attach', { id: 10 })
    })

    // 严格顺序：write-cb 早于 attachInput 与 attach
    const cbIdx = eventOrder.indexOf('write-cb')
    const inputIdx = eventOrder.indexOf('attachInput')
    const attachIdx = eventOrder.indexOf('attach')
    expect(cbIdx).toBeGreaterThanOrEqual(0)
    expect(inputIdx).toBeGreaterThan(cbIdx)
    expect(attachIdx).toBeGreaterThan(cbIdx)

    // 危险序列已被清洗：零 session_write、零假命令块
    const writeCalls = invokeMock.mock.calls.filter(([cmd]) => cmd === 'session_write')
    expect(writeCalls).toHaveLength(0)
    expect(useCommandBlocksStore.getState().blocksBySession['10'] ?? []).toHaveLength(0)

    // pending 已消费
    expect(useSessionRestoreStore.getState().peekPending('pane-sm')).toBeNull()

    // viewportY 按 scrollOffsetFromBottom = 15 恢复到 40 - 15 = 25
    expect(activeTerm.scrollToLine).toHaveBeenCalledWith(25)

    // 显示顶部恢复提示条（含截断说明）
    const notice = await screen.findByTestId('session-restore-notice')
    expect(notice.textContent).toContain('已恢复上次滚动内容')
    expect(notice.textContent).toContain('2000')
  })

  it('2000ms 超时兜底：term.write 回调永不触发时仍完成恢复与 attach', async () => {
    vi.useFakeTimers()
    mockWriteMode.mode = 'hang'
    useSessionRestoreStore.getState().savePending('pane-timeout', {
      version: 1,
      contentAnsi: 'slow-output',
      cols: 80,
      rows: 24,
      scrollOffsetFromBottom: 0,
      lineCount: 1,
      truncated: false,
      capturedAtUnixMs: 1000,
    })

    render(
      <TerminalView
        sessionId="11"
        paneId="pane-timeout"
        kind={{ Local: null } as never}
        onClose={vi.fn()}
      />,
    )

    await act(async () => {
      await Promise.resolve()
      await vi.advanceTimersByTimeAsync(2050)
    })

    expect(invokeMock).toHaveBeenCalledWith('session_attach', { id: 11 })
    expect(useSessionRestoreStore.getState().peekPending('pane-timeout')).toBeNull()
  })

  it('clearedByUserRef：点击断线横幅「清空输出」后卸载不重新写回 savePending', async () => {
    const { unmount } = render(
      <TerminalView
        sessionId="12"
        paneId="pane-clear"
        kind={{ Local: null } as never}
        onClose={vi.fn()}
      />,
    )
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('session_attach', { id: 12 })
    })
    const term = termInstances[termInstances.length - 1]
    term.setLines(['important-line'])

    act(() => {
      emit('session://closed/12', failureForCode('remote_channel_closed', 'closed'))
    })
    expect(useSessionRestoreStore.getState().peekPending('pane-clear')?.contentAnsi).toBe(
      'important-line',
    )

    fireEvent.click(screen.getByTestId('disconnect-clear-output'))
    expect(useSessionRestoreStore.getState().peekPending('pane-clear')).toBeNull()
    expect(term.clear).toHaveBeenCalled()

    // 即使 buffer 在某些桩中仍留有内容，卸载也绝不写回
    term.setLines(['should-not-save'])
    unmount()
    expect(useSessionRestoreStore.getState().peekPending('pane-clear')).toBeNull()
  })

  it('锁屏状态下 cleanup 不写回 savePending', async () => {
    const { unmount } = render(
      <TerminalView
        sessionId="13"
        paneId="pane-lock"
        kind={{ Local: null } as never}
        onClose={vi.fn()}
      />,
    )
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('session_attach', { id: 13 })
    })
    const term = termInstances[termInstances.length - 1]
    term.setLines(['secret-line'])

    useAppLockStore.setState({
      status: {
        ...createUnlockedFallbackStatus(),
        enabled: true,
        locked: true,
        idleTimeoutMinutes: 5,
      },
    })
    unmount()
    expect(useSessionRestoreStore.getState().peekPending('pane-lock')).toBeNull()
  })

  it('I-1: 分屏双 TerminalView 均 active={true} 时手动恢复仅写入目标 targetPaneId', async () => {
    render(
      <div>
        <TerminalView
          sessionId="21"
          paneId="pane-a"
          active={true}
          kind={{ Local: null } as never}
          onClose={vi.fn()}
        />
        <TerminalView
          sessionId="22"
          paneId="pane-b"
          active={true}
          kind={{ Local: null } as never}
          onClose={vi.fn()}
        />
      </div>,
    )
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('session_attach', { id: 21 })
      expect(invokeMock).toHaveBeenCalledWith('session_attach', { id: 22 })
    })
    const termA = termInstances[0]
    const termB = termInstances[1]
    termA.write.mockClear()
    termB.write.mockClear()

    act(() => {
      useSessionRestoreStore.getState().requestManualRestore(
        {
          id: '550e8400-e29b-41d4-a716-446655440000',
          kind: 'local',
          bookmarkId: null,
          label: '本地',
          cols: 80,
          rows: 24,
          savedAtUnixMs: 1000,
          scrollOffsetFromBottom: 0,
          lineCount: 1,
          truncated: false,
          contentAnsi: 'ONLY_FOR_PANE_B',
        },
        'pane-b',
      )
    })

    await waitFor(() => {
      expect(termB.write).toHaveBeenCalledTimes(1)
    })
    expect(termB.write.mock.calls[0][0]).toContain('ONLY_FOR_PANE_B')
    expect(termA.write).not.toHaveBeenCalled()
    expect(useSessionRestoreStore.getState().manualRestoreRequest).toBeNull()
  })

  it('I-2: 右键保存/恢复对 reparse_point/io/config_corrupt/空快照均展示明确提示', async () => {
    useSessionRestoreStore.getState().setPersistCache(true, 'ok')
    const { container } = render(
      <TerminalView
        sessionId="23"
        paneId="pane-ctx"
        kind={{ Local: null } as never}
        onClose={vi.fn()}
      />,
    )
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('session_attach', { id: 23 })
    })
    const term = termInstances[termInstances.length - 1]
    const host = container.querySelector('.terminal-host')!

    // 1) 空 buffer 保存 → 明确提示
    fireEvent.contextMenu(host)
    fireEvent.click(await screen.findByRole('menuitem', { name: '保存恢复快照' }))
    expect((await screen.findByTestId('session-restore-feedback')).textContent).toContain(
      '没有可保存',
    )

    // 2) 保存报 reparse_point / io / config_corrupt
    term.setLines(['data-to-save'])
    for (const [code, expectedText] of [
      ['reparse_point', '符号链接'],
      ['io', '读写失败'],
      ['config_corrupt', '已损坏'],
    ] as const) {
      invokeMock.mockImplementationOnce(async () => {
        throw { code, message: 'err' }
      })
      fireEvent.contextMenu(host)
      fireEvent.click(await screen.findByRole('menuitem', { name: '保存恢复快照' }))
      await waitFor(() => {
        expect(screen.getByTestId('session-restore-feedback').textContent).toContain(
          expectedText,
        )
      })
    }

    // 3) 空快照列表恢复 → 明确提示
    invokeMock.mockImplementationOnce(async (cmd: string) => {
      if (cmd === 'session_restore_get_config') {
        return {
          persistEnabled: true,
          configState: 'ok',
          snapshots: [],
          skippedCorruptCount: 0,
          dirPath: 'C:\\data\\session-restore',
        }
      }
      return undefined
    })
    fireEvent.contextMenu(host)
    fireEvent.click(await screen.findByRole('menuitem', { name: '恢复上次快照' }))
    await waitFor(() => {
      expect(screen.getByTestId('session-restore-feedback').textContent).toContain('暂无可恢复')
    })

    // 4) 恢复报 reparse_point → 明确错误
    invokeMock.mockImplementationOnce(async () => {
      throw { code: 'reparse_point', message: 'reparse' }
    })
    fireEvent.contextMenu(host)
    fireEvent.click(await screen.findByRole('menuitem', { name: '恢复上次快照' }))
    await waitFor(() => {
      expect(screen.getByTestId('session-restore-feedback').textContent).toContain('符号链接')
    })
  })

  it('M-3: 回放完成前发生锁屏时 finishReplay 直接返回，不滚动且不显示恢复提示', async () => {
    mockWriteMode.mode = 'defer'
    useSessionRestoreStore.getState().savePending('pane-lock-replay', {
      version: 1,
      contentAnsi: 'hello-secret',
      cols: 80,
      rows: 24,
      scrollOffsetFromBottom: 5,
      lineCount: 1,
      truncated: false,
      capturedAtUnixMs: 1000,
    })

    render(
      <TerminalView
        sessionId="24"
        paneId="pane-lock-replay"
        kind={{ Local: null } as never}
        onClose={vi.fn()}
      />,
    )
    const term = termInstances[termInstances.length - 1]
    term.setLines(['row1'], 20, 20)

    useAppLockStore.setState({
      status: {
        ...createUnlockedFallbackStatus(),
        enabled: true,
        locked: true,
        idleTimeoutMinutes: 5,
      },
    })
    await act(async () => {
      const cb = mockWriteMode.pendingCbs[mockWriteMode.pendingCbs.length - 1]
      cb()
    })

    expect(term.scrollToLine).not.toHaveBeenCalled()
    expect(screen.queryByTestId('session-restore-notice')).toBeNull()
  })
})
