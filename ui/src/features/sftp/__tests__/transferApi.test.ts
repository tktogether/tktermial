//! transferApi 测试（M2a Task 5）：A4 命令薄封装的参数线格式（顶层参数
//! camelCase、嵌套 TransferJob snake_case）、事件名与监听解绑。

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import {
  addTransfers,
  cancelTransfer,
  doneEventName,
  listLocalDirectory,
  listRemoteDirectory,
  listTransfers,
  mkdirRemote,
  pauseTransfer,
  progressEventName,
  remotePathExists,
  removeRemote,
  renameRemote,
  resumeTransfer,
  retryTransfer,
  watchTransfer,
} from '../transferApi'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))

const invokeMock = vi.mocked(invoke)
const listenMock = vi.mocked(listen)

type TestEvent = { event: string; id: number; payload: unknown }
const listeners = new Map<string, (event: TestEvent) => void>()
const unlistenProgress = vi.fn()
const unlistenDone = vi.fn()

function fireEvent(name: string, payload: unknown): void {
  const handler = listeners.get(name)
  if (!handler) throw new Error(`no listener for ${name}`)
  handler({ event: name, id: 0, payload })
}

beforeEach(() => {
  vi.clearAllMocks()
  listeners.clear()
  invokeMock.mockResolvedValue(undefined)
  listenMock.mockImplementation(async (event: string, handler: (event: TestEvent) => void) => {
    listeners.set(event, handler)
    const unlisten = event.includes('progress') ? unlistenProgress : unlistenDone
    return () => {
      unlisten()
      listeners.delete(event)
    }
  })
})

describe('队列命令', () => {
  it('addTransfers 把 snake_case TransferJob 放进 jobs 并返回逐项结果', async () => {
    invokeMock.mockResolvedValueOnce([
      { id: 7 },
      { conflict: true, rename_candidate: 'b (1).bin' },
      { },
    ])

    const results = await addTransfers([
      {
        session_id: 3,
        direction: 'upload',
        local_path: 'C:/tmp/a.bin',
        remote_path: '/home/user/a.bin',
        conflict: 'overwrite',
      },
      {
        session_id: 3,
        direction: 'download',
        local_path: 'C:/tmp/b.bin',
        remote_path: '/home/user/b.bin',
      },
    ])

    expect(invokeMock).toHaveBeenCalledWith('transfer_add', {
      jobs: [
        {
          session_id: 3,
          direction: 'upload',
          local_path: 'C:/tmp/a.bin',
          remote_path: '/home/user/a.bin',
          conflict: 'overwrite',
        },
        {
          session_id: 3,
          direction: 'download',
          local_path: 'C:/tmp/b.bin',
          remote_path: '/home/user/b.bin',
        },
      ],
    })
    expect(results).toEqual([{ id: 7 }, { conflict: true, rename_candidate: 'b (1).bin' }, {}])
  })

  it('队列命令参数：list/pause/resume/cancel/retry', async () => {
    invokeMock.mockResolvedValueOnce([])
    await listTransfers()
    expect(invokeMock).toHaveBeenNthCalledWith(1, 'transfer_list')

    await pauseTransfer(9)
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'transfer_pause', { id: 9 })

    await resumeTransfer(9)
    expect(invokeMock).toHaveBeenNthCalledWith(3, 'transfer_resume', { id: 9 })

    await cancelTransfer(9)
    expect(invokeMock).toHaveBeenNthCalledWith(4, 'transfer_cancel', { id: 9 })

    await retryTransfer(9)
    expect(invokeMock).toHaveBeenNthCalledWith(5, 'transfer_retry', { id: 9 })
  })
})

describe('SFTP 浏览命令', () => {
  it('远端目录/存在性/本地目录参数与返回', async () => {
    invokeMock.mockResolvedValueOnce([
      { name: 'docs', path: '/home/user/docs', is_dir: true, size: 0, mtime: 1700000000 },
    ])
    const remote = await listRemoteDirectory(3, '/home/user')
    expect(invokeMock).toHaveBeenNthCalledWith(1, 'remote_list', {
      sessionId: 3,
      path: '/home/user',
    })
    expect(remote[0]).toMatchObject({ name: 'docs', is_dir: true })

    invokeMock.mockResolvedValueOnce(true)
    expect(await remotePathExists(3, '/home/user/a.bin')).toBe(true)
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'remote_stat_exists', {
      sessionId: 3,
      remotePath: '/home/user/a.bin',
    })

    invokeMock.mockResolvedValueOnce([
      { name: 'a.bin', path: 'C:/tmp/a.bin', is_dir: false, size: 12 },
    ])
    const local = await listLocalDirectory('C:/tmp')
    expect(invokeMock).toHaveBeenNthCalledWith(3, 'local_list_dir', { path: 'C:/tmp' })
    expect(local[0]).toMatchObject({ name: 'a.bin', is_dir: false, size: 12 })
  })
})

describe('远端管理命令（Task 7 薄封装）', () => {
  it('mkdir/rename/remove 顶层参数 camelCase，命令名与 Rust 端一致', async () => {
    await mkdirRemote(3, '/home/user/newdir')
    expect(invokeMock).toHaveBeenNthCalledWith(1, 'remote_mkdir', {
      sessionId: 3,
      remotePath: '/home/user/newdir',
    })

    await renameRemote(3, '/home/user/old.txt', '/home/user/new.txt')
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'remote_rename', {
      sessionId: 3,
      fromPath: '/home/user/old.txt',
      toPath: '/home/user/new.txt',
      overwrite: false,
    })

    await renameRemote(3, '/home/user/old.txt', '/home/user/new.txt', true)
    expect(invokeMock).toHaveBeenNthCalledWith(3, 'remote_rename', {
      sessionId: 3,
      fromPath: '/home/user/old.txt',
      toPath: '/home/user/new.txt',
      overwrite: true,
    })

    await removeRemote(3, '/home/user/docs', true)
    expect(invokeMock).toHaveBeenNthCalledWith(4, 'remote_remove', {
      sessionId: 3,
      remotePath: '/home/user/docs',
      isDir: true,
    })
  })
})

describe('传输事件', () => {
  it('事件名与 A4 契约一致', () => {
    expect(progressEventName(5)).toBe('transfer://progress/5')
    expect(doneEventName(5)).toBe('transfer://done/5')
  })

  it('watchTransfer 监听两个事件、逐条转发并一次解绑两者', async () => {
    const onProgress = vi.fn()
    const onDone = vi.fn()
    const unlisten = await watchTransfer(5, { onProgress, onDone })

    expect(listenMock).toHaveBeenCalledWith('transfer://progress/5', expect.any(Function))
    expect(listenMock).toHaveBeenCalledWith('transfer://done/5', expect.any(Function))

    fireEvent('transfer://progress/5', { bytes_done: 10, size: 100, speed_bps: 2 })
    fireEvent('transfer://done/5', { ok: false, error: 'boom' })

    expect(onProgress).toHaveBeenCalledWith({ bytes_done: 10, size: 100, speed_bps: 2 })
    expect(onDone).toHaveBeenCalledWith({ ok: false, error: 'boom' })

    unlisten()
    expect(unlistenProgress).toHaveBeenCalledTimes(1)
    expect(unlistenDone).toHaveBeenCalledTimes(1)
    expect(() => fireEvent('transfer://progress/5', {})).toThrow(
      'no listener for transfer://progress/5',
    )
  })

  it('第二个监听注册失败时注销第一个并上抛', async () => {
    listenMock
      .mockImplementationOnce(async (event: string, handler: (event: TestEvent) => void) => {
        listeners.set(event, handler)
        return () => {
          unlistenProgress()
          listeners.delete(event)
        }
      })
      .mockImplementationOnce(async () => {
        throw new Error('listen failed')
      })

    await expect(
      watchTransfer(5, { onProgress: vi.fn(), onDone: vi.fn() }),
    ).rejects.toThrow('listen failed')
    expect(unlistenProgress).toHaveBeenCalledTimes(1)
  })
})
