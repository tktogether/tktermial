//! transferApi 测试（M2a Task 5）：A4 命令薄封装的参数线格式（顶层参数
//! camelCase、嵌套 TransferJob snake_case）、事件名与监听解绑。

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import {
  addTransfers,
  cancelTransfer,
  createBatchConflictHandler,
  createLocalDirectory,
  chmodRemote,
  doneEventName,
  enqueueTransferWithConflict,
  listLocalDirectory,
  listLocalDirectoryWithPartial,
  listLocalRoots,
  listRemoteDirectory,
  listTransfers,
  mkdirRemote,
  normalizeConflictDecision,
  pauseTransfer,
  progressEventName,
  remotePathExists,
  removeRemote,
  renameRemote,
  resumeTransfer,
  retryTransfer,
  setLocalReadonly,
  watchTransfer,
  type ConflictHandler,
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

describe('冲突决策与批量包装（F4 Task 2）', () => {
  const job = {
    session_id: 3,
    direction: 'upload' as const,
    local_path: 'C:/tmp/a.bin',
    remote_path: '/home/user/a.bin',
  }

  it('enqueueTransferWithConflict 接受 {strategy, applyToAll} 并归一为后端策略', async () => {
    invokeMock
      .mockResolvedValueOnce([{ conflict: true, rename_candidate: 'a (1).bin' }])
      .mockResolvedValueOnce([{ id: 9 }])
    const onConflict = vi.fn<ConflictHandler>(async () => ({
      strategy: 'overwrite' as const,
      applyToAll: true,
    }))

    const resolution = await enqueueTransferWithConflict(job, onConflict)

    expect(resolution).toEqual({ outcome: 'queued', results: [{ id: 9 }] })
    expect(onConflict).toHaveBeenCalledWith(job, 'a (1).bin')
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'transfer_add', {
      jobs: [{ ...job, conflict: 'overwrite' }],
    })
  })

  it('normalizeConflictDecision：字符串保持兼容，对象归一，非法策略拒绝', () => {
    expect(normalizeConflictDecision('skip')).toEqual({
      strategy: 'skip',
      applyToAll: false,
    })
    expect(
      normalizeConflictDecision({ strategy: 'rename', applyToAll: true }),
    ).toEqual({ strategy: 'rename', applyToAll: true })
    expect(() =>
      normalizeConflictDecision({ strategy: 'invalid' as never }),
    ).toThrow(/invalid conflict strategy/i)
  })

  it('批量包装器首次询问并携带 allowApplyToAll，勾选后本批后续冲突自动同策略', async () => {
    const base = vi.fn<ConflictHandler>(async () => ({
      strategy: 'overwrite' as const,
      applyToAll: true,
    }))
    const handler = createBatchConflictHandler(base)
    const first = await handler(job, 'a (1).bin')
    const second = await handler({ ...job, remote_path: '/home/user/b.bin' }, 'b (1).bin')

    expect(base).toHaveBeenCalledTimes(1)
    expect(base).toHaveBeenCalledWith(job, 'a (1).bin', {
      allowApplyToAll: true,
    })
    expect(normalizeConflictDecision(first)).toEqual({
      strategy: 'overwrite',
      applyToAll: true,
    })
    expect(normalizeConflictDecision(second)).toEqual({
      strategy: 'overwrite',
      applyToAll: true,
    })
  })

  it.each(['overwrite', 'skip', 'rename'] as const)(
    '批量包装器 applyToAll 对三种策略均在本批后续生效（%s）',
    async (strategy) => {
      const base = vi.fn<ConflictHandler>(async () => ({
        strategy,
        applyToAll: true,
      }))
      const handler = createBatchConflictHandler(base)
      await handler(job, 'a (1).bin')
      const next = normalizeConflictDecision(await handler(job, 'b (1).bin'))
      expect(base).toHaveBeenCalledTimes(1)
      expect(next).toEqual({ strategy, applyToAll: true })
    },
  )

  it('单文件冲突仍接受字符串策略（既有 handler 兼容）', async () => {
    invokeMock
      .mockResolvedValueOnce([{ conflict: true, rename_candidate: 'a (1).bin' }])
    const onConflict = vi.fn<ConflictHandler>(async () => 'skip')

    const resolution = await enqueueTransferWithConflict(job, onConflict)

    expect(resolution).toEqual({ outcome: 'skipped' })
    expect(invokeMock).toHaveBeenCalledTimes(1)
  })

  it('批量包装器未勾选时逐条询问；不同批次互不泄漏', async () => {
    const base = vi
      .fn<ConflictHandler>()
      .mockResolvedValueOnce({ strategy: 'skip' as const, applyToAll: false })
      .mockResolvedValueOnce({ strategy: 'overwrite' as const, applyToAll: true })
      .mockResolvedValueOnce({ strategy: 'rename' as const, applyToAll: false })
    const firstBatch = createBatchConflictHandler(base)
    await firstBatch(job, 'a (1).bin')
    expect(base).toHaveBeenCalledTimes(1)
    // 第一项未勾选：第二项继续询问（不缓存）。
    expect(
      normalizeConflictDecision(await firstBatch(job, 'b (1).bin')).strategy,
    ).toBe('overwrite')
    expect(base).toHaveBeenCalledTimes(2)

    // 新批次（新操作）不复用上一批的 applyToAll。
    const secondBatch = createBatchConflictHandler(base)
    expect(
      normalizeConflictDecision(await secondBatch(job, 'c (1).bin')).strategy,
    ).toBe('rename')
    expect(base).toHaveBeenCalledTimes(3)
    expect(base.mock.calls[2]?.[2]).toEqual({ allowApplyToAll: true })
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

    invokeMock.mockResolvedValueOnce({
      entries: [{ name: 'a.bin', path: 'C:/tmp/a.bin', is_dir: false, size: 12 }],
      partial: false,
      skippedCount: 0,
    })
    const local = await listLocalDirectory('C:/tmp')
    expect(invokeMock).toHaveBeenNthCalledWith(3, 'local_list_dir', { path: 'C:/tmp' })
    expect(local[0]).toMatchObject({ name: 'a.bin', is_dir: false, size: 12 })

    invokeMock.mockResolvedValueOnce(undefined)
    await createLocalDirectory('C:/tmp/新建 目录/deep')
    expect(invokeMock).toHaveBeenNthCalledWith(4, 'local_create_dir', {
      path: 'C:/tmp/新建 目录/deep',
    })
  })

  it('listLocalDirectoryWithPartial 原样返回部分失败元数据（F5 Task 2）', async () => {
    invokeMock.mockResolvedValueOnce({
      entries: [{ name: 'ok.txt', path: 'C:/tmp/ok.txt', is_dir: false, size: 4 }],
      partial: true,
      skippedCount: 2,
    })
    const listing = await listLocalDirectoryWithPartial('C:/tmp')
    expect(invokeMock).toHaveBeenNthCalledWith(1, 'local_list_dir', { path: 'C:/tmp' })
    expect(listing).toEqual({
      entries: [{ name: 'ok.txt', path: 'C:/tmp/ok.txt', is_dir: false, size: 4 }],
      partial: true,
      skippedCount: 2,
    })
  })

  it('本地根枚举绑定 local_list_roots（F5 Task 0）', async () => {
    invokeMock.mockResolvedValueOnce([
      { name: 'C:', path: 'C:\\' },
      { name: 'D:', path: 'D:\\' },
    ])
    const roots = await listLocalRoots()
    expect(invokeMock).toHaveBeenNthCalledWith(1, 'local_list_roots')
    expect(roots).toEqual([
      { name: 'C:', path: 'C:\\' },
      { name: 'D:', path: 'D:\\' },
    ])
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

  it('chmodRemote 提交 remote_chmod（camelCase）并拒绝越界权限', async () => {
    await chmodRemote(3, '/home/user/a.txt', 0o755)
    expect(invokeMock).toHaveBeenNthCalledWith(1, 'remote_chmod', {
      sessionId: 3,
      remotePath: '/home/user/a.txt',
      mode: 0o755,
    })
    await chmodRemote(3, '/home/user/a.txt', 0)
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'remote_chmod', {
      sessionId: 3,
      remotePath: '/home/user/a.txt',
      mode: 0,
    })
    await chmodRemote(3, '/home/user/a.txt', 0o7777)
    expect(invokeMock).toHaveBeenNthCalledWith(3, 'remote_chmod', {
      sessionId: 3,
      remotePath: '/home/user/a.txt',
      mode: 0o7777,
    })

    // 越界/非整数在客户端拒绝，不发起 IPC（后端 core 仍会二次校验）。
    for (const mode of [-1, 0o10000, 1.5, Number.NaN]) {
      await expect(chmodRemote(3, '/a', mode)).rejects.toThrow(
        'invalid permission mode',
      )
    }
    expect(invokeMock).toHaveBeenCalledTimes(3)
  })

  it('setLocalReadonly 提交 local_set_readonly（path + readonly）', async () => {
    await setLocalReadonly('C:\\tmp\\a.txt', true)
    expect(invokeMock).toHaveBeenNthCalledWith(1, 'local_set_readonly', {
      path: 'C:\\tmp\\a.txt',
      readonly: true,
    })
    await setLocalReadonly('C:\\tmp\\a.txt', false)
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'local_set_readonly', {
      path: 'C:\\tmp\\a.txt',
      readonly: false,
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
