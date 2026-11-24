//! 临时文件清理 IPC 封装测试（F2b Task 2，TDD）：
//!
//! - 本地/远端扫描与删除的命令名、camelCase 参数（`protectedPaths` /
//!   `sessionId`）与返回 DTO；
//! - 错误归一为带文本 message 的 Error（对话框据此显示行内原因）；
//! - `protectedPartPaths()` 只取 transfer store 中未完成（state !== done）
//!   且 `partPath` 非空的路径，并返回打开对话框时使用的快照。

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import {
  deleteLocalParts,
  deleteRemoteParts,
  protectedPartPaths,
  scanLocalParts,
  scanRemoteParts,
} from '../partCleanup'
import { useTransferStore, type TransferItemView } from '../transferStore'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

const invokeMock = vi.mocked(invoke)

function transferItem(overrides: Partial<TransferItemView>): TransferItemView {
  return {
    id: 1,
    sessionId: 7,
    hostId: 'bm-1',
    direction: 'upload',
    localPath: '/local/a.txt',
    remotePath: '/remote/a.txt',
    state: 'running',
    bytesDone: 0,
    size: 10,
    speedBps: 0,
    ...overrides,
  }
}

beforeEach(() => {
  invokeMock.mockReset()
  useTransferStore.setState({ items: [] })
})

describe('本地扫描/删除封装', () => {
  it('scanLocalParts 调用 local_scan_parts：dir + camelCase protectedPaths', async () => {
    const parts = [
      { name: 'a.2.part', path: '/tmp/a.2.part', size: 10 },
      { name: 'b.3.part', path: '/tmp/b.3.part', size: 20 },
    ]
    invokeMock.mockResolvedValueOnce(parts)

    await expect(scanLocalParts('/tmp', ['/tmp/busy.1.part'])).resolves.toEqual(parts)
    expect(invokeMock).toHaveBeenCalledTimes(1)
    expect(invokeMock).toHaveBeenCalledWith('local_scan_parts', {
      dir: '/tmp',
      protectedPaths: ['/tmp/busy.1.part'],
    })
  })

  it('deleteLocalParts 调用 local_delete_parts：dir + names + protectedPaths', async () => {
    const report = {
      deleted: ['a.2.part'],
      failed: [{ name: 'b.3.part', error: 'protected: part file is still referenced by a transfer' }],
    }
    invokeMock.mockResolvedValueOnce(report)

    await expect(
      deleteLocalParts('/tmp', ['a.2.part', 'b.3.part'], ['/tmp/busy.1.part']),
    ).resolves.toEqual(report)
    expect(invokeMock).toHaveBeenCalledWith('local_delete_parts', {
      dir: '/tmp',
      names: ['a.2.part', 'b.3.part'],
      protectedPaths: ['/tmp/busy.1.part'],
    })
  })
})

describe('远端扫描/删除封装', () => {
  it('scanRemoteParts 调用 remote_scan_parts：sessionId + dir + protectedPaths', async () => {
    const parts = [{ name: 'a.2.part', path: '/srv/a.2.part', size: 10 }]
    invokeMock.mockResolvedValueOnce(parts)

    await expect(
      scanRemoteParts(9, '/srv', ['/srv/busy.1.part']),
    ).resolves.toEqual(parts)
    expect(invokeMock).toHaveBeenCalledWith('remote_scan_parts', {
      sessionId: 9,
      dir: '/srv',
      protectedPaths: ['/srv/busy.1.part'],
    })
  })

  it('deleteRemoteParts 调用 remote_delete_parts：sessionId + dir + names + protectedPaths', async () => {
    const report = { deleted: ['a.2.part'], failed: [] }
    invokeMock.mockResolvedValueOnce(report)

    await expect(
      deleteRemoteParts(9, '/srv', ['a.2.part'], ['/srv/busy.1.part']),
    ).resolves.toEqual(report)
    expect(invokeMock).toHaveBeenCalledWith('remote_delete_parts', {
      sessionId: 9,
      dir: '/srv',
      names: ['a.2.part'],
      protectedPaths: ['/srv/busy.1.part'],
    })
  })
})

describe('错误归一文本', () => {
  it('字符串拒绝值 → Error(message 为原文)', async () => {
    invokeMock.mockRejectedValueOnce('permission denied')

    await expect(scanLocalParts('/tmp', [])).rejects.toMatchObject({
      message: 'permission denied',
    })
  })

  it('Error 拒绝值保留原始 message；远端删除同样归一', async () => {
    invokeMock.mockRejectedValueOnce(new Error('connection reset'))

    await expect(
      deleteRemoteParts(9, '/srv', ['a.2.part'], []),
    ).rejects.toMatchObject({ message: 'connection reset' })
  })
})

describe('protectedPartPaths（打开时快照）', () => {
  it('只取 state !== done 且 partPath 非空的行；done/空路径/缺路径排除', () => {
    useTransferStore.setState({
      items: [
        transferItem({ id: 1, state: 'running', partPath: '/tmp/run.1.part' }),
        transferItem({ id: 2, state: 'queued', partPath: '/tmp/queue.2.part' }),
        transferItem({ id: 3, state: 'paused', partPath: '/tmp/paused.3.part' }),
        transferItem({ id: 4, state: 'failed', partPath: '/tmp/failed.4.part' }),
        transferItem({ id: 5, state: 'restore-pending', partPath: '/tmp/restore.5.part' }),
        transferItem({ id: 6, state: 'done', partPath: '/tmp/done.6.part' }),
        transferItem({ id: 7, state: 'running', partPath: '' }),
        transferItem({ id: 8, state: 'paused' }),
      ],
    })

    expect(protectedPartPaths()).toEqual([
      '/tmp/run.1.part',
      '/tmp/queue.2.part',
      '/tmp/paused.3.part',
      '/tmp/failed.4.part',
      '/tmp/restore.5.part',
    ])
  })

  it('返回数组是快照：后续 store 变化不影响已取得的列表', () => {
    useTransferStore.setState({
      items: [transferItem({ id: 1, state: 'running', partPath: '/tmp/a.1.part' })],
    })
    const snapshot = protectedPartPaths()
    useTransferStore.setState({
      items: [
        transferItem({ id: 1, state: 'running', partPath: '/tmp/a.1.part' }),
        transferItem({ id: 2, state: 'running', partPath: '/tmp/b.2.part' }),
      ],
    })

    expect(snapshot).toEqual(['/tmp/a.1.part'])
  })
})
