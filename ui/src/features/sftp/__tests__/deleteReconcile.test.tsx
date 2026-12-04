//! 远端递归删除失败对账（F5 Task 4）：
//!
//! - 递归目录删除失败后刷新当前/父目录，列出仍存在的直接子项与错误摘要；
//! - 不得把部分删除显示为完全成功（不出现成功结果条）；
//! - 提供“重试删除”（重新确认目标仍是目录再删除）与“关闭”；
//! - 目标消失/类型变化/父目录读取失败都有明确文案，不伪造成功。

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useState } from 'react'
import RemoteBrowser from '../RemoteBrowser'
import DeleteReconcileDialog, {
  type DeleteReconcileState,
} from '../DeleteReconcileDialog'
import {
  listRemoteDirectory,
  removeRemote,
  type RemoteEntry,
} from '../transferApi'
import { useSftpViewContextStore } from '../sftpViewContext'
import '../../../i18n'

vi.mock('../transferApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../transferApi')>()
  return {
    ...actual,
    listRemoteDirectory: vi.fn(),
    removeRemote: vi.fn(),
  }
})

const listMock = vi.mocked(listRemoteDirectory)
const removeMock = vi.mocked(removeRemote)

const SESSION_ID = 7

function dirEntry(name: string): RemoteEntry {
  return { name, path: `/${name}`, is_dir: true, size: 0 }
}

function fileEntry(name: string, parent = ''): RemoteEntry {
  const path = parent === '' ? `/${name}` : `${parent}/${name}`
  return { name, path, is_dir: false, size: 10 }
}

/** 父目录当前条目；测试按需改写以模拟部分删除/类型变化。 */
let parentEntries: RemoteEntry[]
/** 目标目录仍存在的直接子项（部分删除后的剩余项）。 */
let remainingEntries: RemoteEntry[]
/** 置 true 后父目录读取失败（模拟会话断开/权限拒绝）。 */
let failParentReads: boolean
/** 置 true 后目标子项读取失败（父目录仍可读）。 */
let failChildReads: boolean
/** 非空时父目录读取挂起（模拟慢核对，对话框停在 reconciling）。 */
let parentReadGate: Promise<void> | null

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

beforeEach(() => {
  useSftpViewContextStore.getState().reset()
  parentEntries = [dirEntry('docs')]
  remainingEntries = [
    fileEntry('kept.txt', '/docs'),
    { ...dirEntry('sub'), path: '/docs/sub' },
  ]
  failParentReads = false
  failChildReads = false
  parentReadGate = null
  listMock.mockReset()
  listMock.mockImplementation(async (_sessionId, path) => {
    if (path === '/') {
      if (failParentReads) throw new Error('connection closed')
      if (parentReadGate !== null) await parentReadGate
      return parentEntries
    }
    if (path === '/docs') {
      if (failChildReads) throw new Error('permission denied reading children')
      return remainingEntries
    }
    return []
  })
  removeMock.mockReset()
})

afterEach(() => {
  cleanup()
})

async function requestDirDelete(): Promise<void> {
  const row = await screen.findByTestId('remote-entry-docs')
  fireEvent.click(within(row).getByRole('button', { name: '删除' }))
  const dialog = screen.getByRole('alertdialog')
  fireEvent.click(within(dialog).getByRole('button', { name: '删除' }))
}

describe('远端目录删除失败对账', () => {
  it('失败后刷新并列出剩余项与错误摘要；不显示成功', async () => {
    removeMock.mockRejectedValueOnce(new Error('permission denied deleting child'))
    const { container } = render(
      <RemoteBrowser hostId="bm-1" sessionId={SESSION_ID} />,
    )
    await requestDirDelete()

    const reconcile = await screen.findByTestId('remote-delete-reconcile')
    expect(reconcile.textContent).toContain('删除未完成')
    expect(screen.getByTestId('delete-reconcile-error').textContent).toContain(
      '/docs',
    )
    expect(screen.getByTestId('delete-reconcile-error').textContent).toContain(
      'permission denied deleting child',
    )
    const list = await screen.findByTestId('delete-reconcile-list')
    expect(list.textContent).toContain('/docs/kept.txt')
    expect(list.textContent).toContain('/docs/sub')
    expect(await screen.findAllByText(/剩余项（2）/)).toBeTruthy()

    // 当前/父目录刷新：初始 + 删除前复核 + 对账刷新。
    expect(listMock.mock.calls.filter(([, path]) => path === '/').length).toBeGreaterThanOrEqual(3)
    // 部分删除不得显示为成功结果条。
    expect(screen.queryByTestId('remote-batch-notice')).toBeNull()
    expect(container.querySelector('.sftp-batch-notice')).toBeNull()

    // 关闭：对话框消失，列表刷新，不再发起删除。
    fireEvent.click(screen.getByTestId('delete-reconcile-close'))
    await waitFor(() =>
      expect(screen.queryByTestId('remote-delete-reconcile')).toBeNull(),
    )
    expect(removeMock).toHaveBeenCalledTimes(1)
  })

  it('重试删除：重新确认目标类型后再次删除，成功关闭并提示', async () => {
    removeMock
      .mockRejectedValueOnce(new Error('connection reset during delete'))
      .mockResolvedValueOnce(undefined)
    render(<RemoteBrowser hostId="bm-1" sessionId={SESSION_ID} />)
    await requestDirDelete()
    await screen.findByTestId('delete-reconcile-list')

    fireEvent.click(screen.getByTestId('delete-reconcile-retry'))
    await waitFor(() => expect(removeMock).toHaveBeenCalledTimes(2))
    expect(removeMock.mock.calls[1]).toEqual([SESSION_ID, '/docs', true])
    await waitFor(() =>
      expect(screen.queryByTestId('remote-delete-reconcile')).toBeNull(),
    )
    const notice = await screen.findByTestId('remote-batch-notice')
    expect(notice.textContent).toContain('重试删除成功')
    expect(notice.getAttribute('role')).toBe('status')
    // 重试成功（行已删除）：焦点回退到工具栏刷新按钮，不留在 body。
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: '刷新' }),
      ),
    )
  })

  it('重试前目标被替换为链接/文件：拒绝递归删除并显示类型变化', async () => {
    removeMock.mockRejectedValueOnce(new Error('partial delete failed'))
    render(<RemoteBrowser hostId="bm-1" sessionId={SESSION_ID} />)
    await requestDirDelete()
    await screen.findByTestId('delete-reconcile-list')

    // 重试前父目录显示目标已不是目录（例如被替换为链接）。
    parentEntries = [
      { name: 'docs', path: '/docs', is_dir: false, size: 0, is_symlink: true },
    ]
    fireEvent.click(screen.getByTestId('delete-reconcile-retry'))

    await screen.findByTestId('delete-reconcile-changed')
    expect(screen.getByTestId('delete-reconcile-changed').textContent).toContain(
      '目标类型已变化',
    )
    expect(removeMock).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('remote-delete-reconcile')).toBeTruthy()
  })

  it('重试时目标已不存在：关闭并说明目标已不存在（不伪造删除成功）', async () => {
    removeMock.mockRejectedValueOnce(new Error('partial delete failed'))
    render(<RemoteBrowser hostId="bm-1" sessionId={SESSION_ID} />)
    await requestDirDelete()
    await screen.findByTestId('delete-reconcile-list')

    parentEntries = []
    fireEvent.click(screen.getByTestId('delete-reconcile-retry'))
    await waitFor(() =>
      expect(screen.queryByTestId('remote-delete-reconcile')).toBeNull(),
    )
    const notice = await screen.findByTestId('remote-batch-notice')
    expect(notice.textContent).toContain('目标已不存在')
    expect(notice.textContent).not.toContain('重试删除成功')
    expect(notice.className).toContain('info')
    expect(notice.className).not.toContain('success')
    expect(removeMock).toHaveBeenCalledTimes(1)
    // 目标不存在：焦点回退刷新按钮（行可能已消失）。
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: '刷新' }),
      ),
    )
  })

  it('对账读取失败：明确“无法读取剩余项”，不声称已无剩余项', async () => {
    removeMock.mockImplementationOnce(async () => {
      failParentReads = true
      throw new Error('connection closed')
    })
    render(<RemoteBrowser hostId="bm-1" sessionId={SESSION_ID} />)
    await requestDirDelete()

    const listError = await screen.findByTestId('delete-reconcile-list-error')
    expect(listError.textContent).toContain('无法读取剩余项')
    expect(screen.queryByTestId('delete-reconcile-empty')).toBeNull()
    expect(screen.queryByTestId('delete-reconcile-absent')).toBeNull()
    // 重试入口仍可用（会重新读取并确认类型）。
    expect(
      screen.getByTestId('delete-reconcile-retry').hasAttribute('disabled'),
    ).toBe(false)
    expect(removeMock).toHaveBeenCalledTimes(1)
  })

  it('重试再次失败：继续对账并更新错误/剩余项', async () => {
    removeMock
      .mockRejectedValueOnce(new Error('first failure'))
      .mockRejectedValueOnce(new Error('second failure'))
    render(<RemoteBrowser hostId="bm-1" sessionId={SESSION_ID} />)
    await requestDirDelete()
    await screen.findByTestId('delete-reconcile-list')

    remainingEntries = [fileEntry('only.txt', '/docs')]
    fireEvent.click(screen.getByTestId('delete-reconcile-retry'))
    await waitFor(() => expect(removeMock).toHaveBeenCalledTimes(2))
    await waitFor(() =>
      expect(screen.getByTestId('delete-reconcile-error').textContent).toContain(
        'second failure',
      ),
    )
    const list = await screen.findByTestId('delete-reconcile-list')
    expect(list.textContent).toContain('/docs/only.txt')
    expect(list.textContent).not.toContain('/docs/kept.txt')
  })

  it('父目录可读、目标子项不可读：显示读取失败，不声称已无剩余项', async () => {
    failChildReads = true
    removeMock.mockRejectedValueOnce(new Error('child delete failed'))
    render(<RemoteBrowser hostId="bm-1" sessionId={SESSION_ID} />)
    await requestDirDelete()

    const listError = await screen.findByTestId('delete-reconcile-list-error')
    expect(listError.textContent).toContain('无法读取剩余项')
    expect(screen.queryByTestId('delete-reconcile-empty')).toBeNull()
    expect(screen.queryByTestId('delete-reconcile-list')).toBeNull()
    const dialog = screen.getByTestId('remote-delete-reconcile')
    expect(dialog.getAttribute('data-remaining-known')).toBe('0')
    expect(dialog.getAttribute('data-type-changed')).toBe('0')
    expect(dialog.getAttribute('data-target-exists')).toBe('1')
    // 读取失败不阻止重试（重试会重新核对类型与子项）。
    expect(
      screen.getByTestId('delete-reconcile-retry').hasAttribute('disabled'),
    ).toBe(false)
  })

  it('重试时目标子项不可读：不得显示类型变化，保留重试入口', async () => {
    removeMock.mockRejectedValueOnce(new Error('partial delete failed'))
    render(<RemoteBrowser hostId="bm-1" sessionId={SESSION_ID} />)
    await requestDirDelete()
    await screen.findByTestId('delete-reconcile-list')

    failChildReads = true
    fireEvent.click(screen.getByTestId('delete-reconcile-retry'))

    await screen.findByTestId('delete-reconcile-list-error')
    expect(screen.queryByTestId('delete-reconcile-changed')).toBeNull()
    const dialog = screen.getByTestId('remote-delete-reconcile')
    expect(dialog.getAttribute('data-type-changed')).toBe('0')
    expect(dialog.getAttribute('data-remaining-known')).toBe('0')
    expect(removeMock).toHaveBeenCalledTimes(1)
    expect(
      screen.getByTestId('delete-reconcile-retry').hasAttribute('disabled'),
    ).toBe(false)
  })

  it('成功核对清除旧 listingError：剩余项恢复展示', async () => {
    failChildReads = true
    removeMock.mockRejectedValueOnce(new Error('first failure'))
    render(<RemoteBrowser hostId="bm-1" sessionId={SESSION_ID} />)
    await requestDirDelete()
    await screen.findByTestId('delete-reconcile-list-error')

    failChildReads = false
    removeMock.mockRejectedValueOnce(new Error('second failure'))
    fireEvent.click(screen.getByTestId('delete-reconcile-retry'))
    await waitFor(() => expect(removeMock).toHaveBeenCalledTimes(2))

    const list = await screen.findByTestId('delete-reconcile-list')
    expect(list.textContent).toContain('/docs/kept.txt')
    expect(screen.queryByTestId('delete-reconcile-list-error')).toBeNull()
  })

  it('打开即 reconciling：初始焦点在对话框内，关闭可用且可取消慢核对', async () => {
    const gate = deferred<void>()
    removeMock.mockImplementationOnce(async () => {
      parentReadGate = gate.promise
      throw new Error('partial delete failed')
    })
    render(<RemoteBrowser hostId="bm-1" sessionId={SESSION_ID} />)
    await requestDirDelete()

    const dialog = await screen.findByTestId('remote-delete-reconcile')
    await waitFor(() =>
      expect(dialog.getAttribute('data-phase')).toBe('reconciling'),
    )
    const close = screen.getByTestId('delete-reconcile-close')
    expect(close.hasAttribute('disabled')).toBe(false)
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true))
    expect(document.activeElement).toBe(close)

    // reconciling 可关闭：seq 作废晚到核对结果。
    fireEvent.click(close)
    await waitFor(() =>
      expect(screen.queryByTestId('remote-delete-reconcile')).toBeNull(),
    )
    gate.resolve()
    await waitFor(() =>
      expect(screen.queryByTestId('remote-delete-reconcile')).toBeNull(),
    )
  })

  it('ready 阶段把焦点放到首个可用控件（不依赖仅打开时聚焦）', async () => {
    const gate = deferred<void>()
    removeMock.mockImplementationOnce(async () => {
      parentReadGate = gate.promise
      throw new Error('partial delete failed')
    })
    render(<RemoteBrowser hostId="bm-1" sessionId={SESSION_ID} />)
    await requestDirDelete()
    const dialog = await screen.findByTestId('remote-delete-reconcile')
    await waitFor(() =>
      expect(dialog.getAttribute('data-phase')).toBe('reconciling'),
    )
    const close = screen.getByTestId('delete-reconcile-close')

    // 模拟焦点离开：ready 后必须重新落入对话框内首个可用控件。
    ;(document.activeElement as HTMLElement | null)?.blur()
    expect(dialog.contains(document.activeElement)).toBe(false)

    gate.resolve()
    await waitFor(() => expect(dialog.getAttribute('data-phase')).toBe('ready'))
    await waitFor(() => expect(document.activeElement).toBe(close))
  })

  it('重试进行中：禁用关闭/Esc，按钮文案按 phase 显示', async () => {
    removeMock.mockRejectedValueOnce(new Error('first failure'))
    render(<RemoteBrowser hostId="bm-1" sessionId={SESSION_ID} />)
    await requestDirDelete()
    await screen.findByTestId('delete-reconcile-list')

    const pending = deferred<void>()
    removeMock.mockReturnValueOnce(pending.promise)
    fireEvent.click(screen.getByTestId('delete-reconcile-retry'))
    await waitFor(() => expect(removeMock).toHaveBeenCalledTimes(2))

    const retry = screen.getByTestId('delete-reconcile-retry')
    const close = screen.getByTestId('delete-reconcile-close')
    await waitFor(() => expect(retry.textContent).toBe('正在重试删除…'))
    expect(retry.hasAttribute('disabled')).toBe(true)
    expect(close.hasAttribute('disabled')).toBe(true)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.getByTestId('remote-delete-reconcile')).toBeTruthy()

    pending.resolve()
    await waitFor(() =>
      expect(screen.queryByTestId('remote-delete-reconcile')).toBeNull(),
    )
  })

  it('焦点陷阱：Tab 在对话框内循环；关闭后焦点归还（行已重挂载时回退刷新）', async () => {
    removeMock.mockRejectedValueOnce(new Error('partial delete failed'))
    render(<RemoteBrowser hostId="bm-1" sessionId={SESSION_ID} />)
    const row = await screen.findByTestId('remote-entry-docs')
    const trigger = within(row).getByRole('button', { name: '删除' })
    trigger.focus()
    fireEvent.click(trigger)
    fireEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: '删除' }),
    )
    await screen.findByTestId('remote-delete-reconcile')
    await screen.findByTestId('delete-reconcile-list')

    // 最后可聚焦元素（重试）Tab 回到关闭按钮。
    const retry = screen.getByTestId('delete-reconcile-retry')
    const close = screen.getByTestId('delete-reconcile-close')
    retry.focus()
    fireEvent.keyDown(retry, { key: 'Tab' })
    expect(document.activeElement).toBe(close)
    // 反向：首个控件 Shift+Tab 回到最后一个控件，焦点不逃逸。
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(retry)

    fireEvent.click(close)
    await waitFor(() =>
      expect(screen.queryByTestId('remote-delete-reconcile')).toBeNull(),
    )
    // 对账期间刷新会重挂载行（旧触发按钮已断开）：回退到工具栏刷新按钮。
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: '刷新' }),
      ),
    )
    expect(trigger.isConnected).toBe(false)
  })
})

describe('DeleteReconcileDialog 焦点陷阱（N-03）', () => {
  function readyState(): DeleteReconcileState {
    return {
      path: '/docs',
      error: 'permission denied',
      phase: 'ready',
      targetExists: true,
      typeChanged: false,
      retryable: true,
      remainingKnown: true,
      remaining: [],
      truncated: false,
      listingError: null,
    }
  }

  it('顶层 Tab/Shift+Tab 在关闭/重试间循环，背景不可达', () => {
    render(
      <DeleteReconcileDialog
        state={readyState()}
        onRetry={vi.fn()}
        onClose={vi.fn()}
      />,
    )
    const dialog = screen.getByTestId('remote-delete-reconcile')
    const close = screen.getByTestId('delete-reconcile-close')
    const retry = screen.getByTestId('delete-reconcile-retry')
    expect(document.activeElement).toBe(close)

    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(retry)
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(close)
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(retry)
    expect(dialog.contains(document.activeElement)).toBe(true)
  })

  it('关闭回焦入口（仅顶层）', () => {
    function Harness() {
      const [state, setState] = useState<DeleteReconcileState | null>(null)
      return (
        <>
          <button
            type="button"
            data-testid="reconcile-opener"
            onClick={() => setState(readyState())}
          >
            打开
          </button>
          <DeleteReconcileDialog
            state={state}
            onRetry={vi.fn()}
            onClose={() => setState(null)}
          />
        </>
      )
    }
    render(<Harness />)
    const opener = screen.getByTestId('reconcile-opener')
    opener.focus()
    fireEvent.click(opener)
    const close = screen.getByTestId('delete-reconcile-close')
    fireEvent.click(close)
    expect(screen.queryByTestId('remote-delete-reconcile')).toBeNull()
    expect(document.activeElement).toBe(opener)
  })
})