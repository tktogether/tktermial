import { beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { bindSession, closeSession, openSession, type SessionFailure } from '../session'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))

const invokeMock = vi.mocked(invoke)
const listenMock = vi.mocked(listen)

type TestEvent = { event: string; id: number; payload: unknown }

/** 按事件名登记的监听回调（模拟 Tauri 事件总线）。 */
const listeners = new Map<string, (event: TestEvent) => void>()
const unlistenOutput = vi.fn()
const unlistenClosed = vi.fn()

function fireEvent(name: string, payload: unknown): void {
  const handler = listeners.get(name)
  if (!handler) throw new Error(`no listener for ${name}`)
  handler({ event: name, id: 0, payload })
}

function makeHandlers() {
  const outputs: Uint8Array[] = []
  const closed: SessionFailure[] = []
  return {
    outputs,
    closed,
    handlers: {
      onOutput: (data: Uint8Array) => outputs.push(data),
      onClosed: (failure: SessionFailure) => closed.push(failure),
    },
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  listeners.clear()
  invokeMock.mockResolvedValue(undefined)
  listenMock.mockImplementation(
    async (event: string, handler: (event: TestEvent) => void) => {
      listeners.set(event, handler)
      const unlisten = event.includes('closed') ? unlistenClosed : unlistenOutput
      return () => {
        unlisten()
        listeners.delete(event)
      }
    },
  )
})

describe('bindSession', () => {
  it('监听 session://output/{id} 与 session://closed/{id}', async () => {
    await bindSession('7', makeHandlers().handlers)
    expect(listenMock).toHaveBeenCalledWith('session://output/7', expect.any(Function))
    expect(listenMock).toHaveBeenCalledWith('session://closed/7', expect.any(Function))
  })

  it('output payload 原样透传为 Uint8Array——逐事件交付，不做跨块字节重组', async () => {
    const { outputs, handlers } = makeHandlers()
    await bindSession('7', handlers)

    // Tauri JSON 事件把 Vec<u8> 送达为数字数组；两块之间可发生 UTF-8 截断，
    // 由 xterm.js 统一解码，本层不拼接。
    fireEvent('session://output/7', [104, 105])
    fireEvent('session://output/7', [32, 230, 177, 151])

    expect(outputs).toHaveLength(2)
    expect(outputs[0]).toEqual(new Uint8Array([104, 105]))
    expect(outputs[1]).toEqual(new Uint8Array([32, 230, 177, 151]))
  })

  it('session://closed payload 原样转发结构化失败对象', async () => {
    const { closed, handlers } = makeHandlers()
    await bindSession('7', handlers)

    const payload: SessionFailure = {
      code: 'process_exited',
      summary: 'process exited',
      detail: 'process exited with code 0',
    }
    fireEvent('session://closed/7', payload)

    expect(closed).toEqual([payload])
  })

  it('xterm onData（ConPTY DSR 应答 \\x1b[6n）→ session_write 参数正确', async () => {
    const binding = await bindSession('7', makeHandlers().handlers)
    const dataCallbacks: Array<(data: string) => void> = []
    binding.attachInput({
      onData: (callback) => {
        dataCallbacks.push(callback)
        return { dispose: () => {} }
      },
    })

    dataCallbacks[0]('\x1b[6n')

    expect(invokeMock).toHaveBeenCalledWith('session_write', {
      id: 7,
      data: [27, 91, 54, 110],
    })
  })

  it('write(Uint8Array) → session_write 字节透传', async () => {
    const binding = await bindSession('7', makeHandlers().handlers)

    binding.write(new Uint8Array([65, 230, 177, 151]))

    expect(invokeMock).toHaveBeenCalledWith('session_write', {
      id: 7,
      data: [65, 230, 177, 151],
    })
  })

  it('resize → session_resize 参数正确', async () => {
    const binding = await bindSession('7', makeHandlers().handlers)

    binding.resize(120, 40)

    expect(invokeMock).toHaveBeenCalledWith('session_resize', { id: 7, cols: 120, rows: 40 })
  })

  it('close → session_close', async () => {
    const binding = await bindSession('7', makeHandlers().handlers)

    await binding.close()

    expect(invokeMock).toHaveBeenCalledWith('session_close', { id: 7 })
  })

  it('dispose 解除事件监听与输入绑定，不再转发事件', async () => {
    const { outputs, handlers } = makeHandlers()
    const binding = await bindSession('7', handlers)

    binding.dispose()

    expect(unlistenOutput).toHaveBeenCalled()
    expect(unlistenClosed).toHaveBeenCalled()
    // 解除后监听已注销：事件总线再无对应 handler，输出不再到达 onOutput。
    expect(() => fireEvent('session://output/7', [1])).toThrow(
      'no listener for session://output/7',
    )
    expect(outputs).toHaveLength(0)
  })

  it('bindSession 不主动 attach（由存活的绑定调用方放行闸门）', async () => {
    await bindSession('7', makeHandlers().handlers)
    const attachCalls = invokeMock.mock.calls.filter(([cmd]) => cmd === 'session_attach')
    expect(attachCalls).toHaveLength(0)
  })

  it('binding.attach() → session_attach 参数正确', async () => {
    const binding = await bindSession('7', makeHandlers().handlers)

    await binding.attach()

    expect(invokeMock).toHaveBeenCalledWith('session_attach', { id: 7 })
  })

  it('binding.attach() 失败时上抛且不影响已建立的监听', async () => {
    const { outputs, handlers } = makeHandlers()
    const binding = await bindSession('7', handlers)
    invokeMock.mockImplementationOnce((cmd: string) =>
      cmd === 'session_attach' ? Promise.reject(new Error('boom')) : Promise.resolve(undefined),
    )

    await expect(binding.attach()).rejects.toThrow('boom')

    // 监听仍存活：事件照常转发。
    fireEvent('session://output/7', [104, 105])
    expect(outputs).toEqual([new Uint8Array([104, 105])])
  })

  it('非法 sessionId 抛出且不发起监听', async () => {
    await expect(bindSession('abc', makeHandlers().handlers)).rejects.toThrow('invalid session id')
    expect(listenMock).not.toHaveBeenCalled()
  })
})

describe('openSession / closeSession', () => {
  it('openSession 以 serde 外部标签形式传 kind，返回字符串 id', async () => {
    invokeMock.mockResolvedValueOnce(3)

    const id = await openSession({ Local: { shell: null } })

    expect(invokeMock).toHaveBeenCalledWith('session_open', {
      kind: { Local: { shell: null } },
    })
    expect(id).toBe('3')
  })

  it('closeSession 转换 id 并调用 session_close', async () => {
    await closeSession('9')
    expect(invokeMock).toHaveBeenCalledWith('session_close', { id: 9 })
  })
})
