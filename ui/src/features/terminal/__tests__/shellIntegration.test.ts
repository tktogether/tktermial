import { describe, expect, it, vi } from 'vitest'
import {
  MAX_COMMAND_BLOCKS,
  MAX_OSC_PAYLOAD_CHARS,
  SHELL_INTEGRATION_SNIPPETS,
  ShellIntegrationController,
  isPasswordPromptLine,
  parseOsc133Payload,
  sanitizeCommandSummary,
  useCommandBlocksStore,
  type TerminalLikeForShell,
} from '../shellIntegration'

function makeMockTerminal(initialLines: string[] = [], bufferType: 'normal' | 'alternate' = 'normal') {
  let oscHandler: ((data: string) => boolean) | null = null
  const markers: Array<{ line: number; dispose: ReturnType<typeof vi.fn> }> = []
  let activeType = bufferType
  let cursorY = 0
  let lines = [...initialLines]

  const term: TerminalLikeForShell = {
    buffer: {
      active: {
        get type() {
          return activeType
        },
        baseY: 0,
        get cursorY() {
          return cursorY
        },
        getLine: (idx: number) => {
          const text = lines[idx]
          if (text === undefined) return undefined
          return { translateToString: () => text }
        },
      },
    },
    parser: {
      registerOscHandler: vi.fn((ident: number, cb: (data: string) => boolean) => {
        if (ident === 133) oscHandler = cb
        return { dispose: vi.fn() }
      }),
    },
    registerMarker: vi.fn(() => {
      const m = { line: cursorY, dispose: vi.fn() }
      markers.push(m)
      return m
    }),
  }

  return {
    term,
    markers,
    emitOsc: (data: string) => oscHandler?.(data) ?? false,
    setBufferType: (next: 'normal' | 'alternate') => {
      activeType = next
    },
    setCursorY: (y: number) => {
      cursorY = y
    },
    setLines: (next: string[]) => {
      lines = [...next]
    },
  }
}

describe('shellIntegration (OSC 133)', () => {
  it('解析 A/B/C/D 正常命令块生命周期并计算耗时', () => {
    let t = 1000
    const mock = makeMockTerminal(['echo hello world'])
    const onChange = vi.fn()
    const ctrl = new ShellIntegrationController(mock.term, { now: () => t, onChange })

    expect(mock.emitOsc('A')).toBe(true)
    expect(mock.emitOsc('B')).toBe(true)
    t = 1250
    expect(mock.emitOsc('C')).toBe(true)
    t = 1400
    expect(mock.emitOsc('D;0')).toBe(true)

    const blocks = ctrl.getBlocks()
    expect(blocks).toHaveLength(1)
    expect(blocks[0].summary).toBe('echo hello world')
    expect(blocks[0].summaryRedacted).toBe(false)
    expect(blocks[0].exitCode).toBe(0)
    expect(blocks[0].durationMs).toBe(150)
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('非数字 exitCode 安全忽略并置为 null', () => {
    expect(parseOsc133Payload('D;abc')).toEqual({ kind: 'D', exitCode: null })
    expect(parseOsc133Payload('D;')).toEqual({ kind: 'D', exitCode: null })
    expect(parseOsc133Payload('D;999999')).toEqual({ kind: 'D', exitCode: null })
    expect(parseOsc133Payload('D;127')).toEqual({ kind: 'D', exitCode: 127 })
    expect(parseOsc133Payload('D;-1')).toEqual({ kind: 'D', exitCode: -1 })
  })

  it('无 A 直接来 D 不崩溃且安全记录 exitCode', () => {
    const mock = makeMockTerminal([])
    const ctrl = new ShellIntegrationController(mock.term)
    expect(() => mock.emitOsc('D;42')).not.toThrow()
    const blocks = ctrl.getBlocks()
    expect(blocks).toHaveLength(1)
    expect(blocks[0].exitCode).toBe(42)
    expect(blocks[0].summary).toBe('')
  })

  it('alt buffer 守卫：不注册 marker 且不创建命令块', () => {
    const mock = makeMockTerminal(['vim file.txt'], 'alternate')
    const ctrl = new ShellIntegrationController(mock.term)
    expect(mock.emitOsc('A')).toBe(true)
    expect(mock.emitOsc('B')).toBe(true)
    expect(mock.emitOsc('C')).toBe(true)
    expect(mock.emitOsc('D;0')).toBe(true)
    expect(mock.term.registerMarker).not.toHaveBeenCalled()
    expect(ctrl.getBlocks()).toHaveLength(0)
  })

  it('超长 payload (>4096) 立即丢弃返回 true', () => {
    const mock = makeMockTerminal(['cmd'])
    const ctrl = new ShellIntegrationController(mock.term)
    const oversized = 'A;' + 'x'.repeat(MAX_OSC_PAYLOAD_CHARS)
    expect(mock.emitOsc(oversized)).toBe(true)
    expect(mock.term.registerMarker).not.toHaveBeenCalled()
    expect(ctrl.getBlocks()).toHaveLength(0)
  })

  it('环缓冲上限 200 块，FIFO 淘汰时必调 marker.dispose()', () => {
    const mock = makeMockTerminal(['ls'])
    const ctrl = new ShellIntegrationController(mock.term)
    for (let i = 0; i < MAX_COMMAND_BLOCKS + 5; i++) {
      mock.emitOsc('A')
      mock.emitOsc('B')
      mock.emitOsc('C')
      mock.emitOsc(`D;${i % 2}`)
    }
    expect(ctrl.getBlocks()).toHaveLength(MAX_COMMAND_BLOCKS)
    const disposedCount = mock.markers.filter((m) => m.dispose.mock.calls.length > 0).length
    expect(disposedCount).toBeGreaterThanOrEqual(5)
  })

  it('密码提示行隐去命令摘要并标记 summaryRedacted', () => {
    expect(isPasswordPromptLine('[sudo] password for root: secret')).toBe(true)
    expect(isPasswordPromptLine('请输入密码：abc')).toBe(true)
    expect(isPasswordPromptLine('Enter passphrase: foo')).toBe(true)
    expect(sanitizeCommandSummary('Password: mysecret')).toEqual({
      summary: '',
      summaryRedacted: true,
    })
  })

  it('锁屏 clearAll 清空全部内存命令块并调用控制器 clear 回调', () => {
    const mock = makeMockTerminal(['whoami'])
    const ctrl = new ShellIntegrationController(mock.term, {
      onChange: (blocks) => useCommandBlocksStore.getState().setBlocks('7', blocks),
    })
    const unregister = useCommandBlocksStore
      .getState()
      .registerClearCallback('7', () => ctrl.clear())
    mock.emitOsc('A')
    mock.emitOsc('B')
    mock.emitOsc('C')
    mock.emitOsc('D;0')
    expect(useCommandBlocksStore.getState().blocksBySession['7']).toHaveLength(1)

    useCommandBlocksStore.getState().clearAll()
    expect(useCommandBlocksStore.getState().blocksBySession['7']).toBeUndefined()
    expect(ctrl.getBlocks()).toHaveLength(0)
    unregister()
    ctrl.dispose()
  })

  it('提供四套只读集成片段（bash/zsh/fish/powershell）', () => {
    expect(SHELL_INTEGRATION_SNIPPETS.map((s) => s.id)).toEqual([
      'bash',
      'zsh',
      'fish',
      'powershell',
    ])
    for (const s of SHELL_INTEGRATION_SNIPPETS) {
      expect(s.code).toContain('133;')
    }
  })

  it('F-4: A→B→C→A（无 D）收尾运行中旧块并立即触发 emitChange()', () => {
    let t = 100
    const mock = makeMockTerminal(['sleep 10'])
    const onChange = vi.fn()
    const ctrl = new ShellIntegrationController(mock.term, { now: () => t, onChange })

    mock.emitOsc('A')
    mock.emitOsc('B')
    mock.emitOsc('C')
    expect(onChange).not.toHaveBeenCalled()

    t = 450
    mock.emitOsc('A')
    expect(onChange).toHaveBeenCalledTimes(1)
    const blocks = ctrl.getBlocks()
    expect(blocks).toHaveLength(1)
    expect(blocks[0].phase).toBe('finished')
    expect(blocks[0].exitCode).toBeNull()
    expect(blocks[0].durationMs).toBe(350)
    ctrl.dispose()
  })
})
