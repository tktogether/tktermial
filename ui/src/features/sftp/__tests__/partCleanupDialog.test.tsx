//! 临时文件清理对话框测试（F2b Task 2，TDD）：
//!
//! - 打开即扫描（本地/远端）；候选路径 + 格式化大小 + 默认全选；
//! - 全选/取消全选、逐项取消、数量与总计；确认只删除选中项；
//! - 取消不改；空态；扫描/删除错误；部分失败保留失败项与原因；
//! - 成功回调 onDeleted 后关闭；键盘（初始焦点/Esc）、role/aria、无原生弹窗；
//! - 模板 CSS：窄视口宽度、列表独立滚动、失败文本 --danger-text。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import PartCleanupDialog from '../PartCleanupDialog'
import {
  deleteLocalParts,
  deleteRemoteParts,
  scanLocalParts,
  scanRemoteParts,
} from '../partCleanup'
import '../../../i18n'

vi.mock('../partCleanup', () => ({
  scanLocalParts: vi.fn(),
  deleteLocalParts: vi.fn(),
  scanRemoteParts: vi.fn(),
  deleteRemoteParts: vi.fn(),
}))

const scanLocalMock = vi.mocked(scanLocalParts)
const deleteLocalMock = vi.mocked(deleteLocalParts)
const scanRemoteMock = vi.mocked(scanRemoteParts)
const deleteRemoteMock = vi.mocked(deleteRemoteParts)

const DIR = '/tmp'
const PROTECTED = ['/tmp/busy.1.part']

function renderDialog(
  overrides: Partial<React.ComponentProps<typeof PartCleanupDialog>> = {},
) {
  const onClose = vi.fn()
  const onDeleted = vi.fn()
  const view = render(
    <PartCleanupDialog
      open
      side="local"
      dir={DIR}
      protectedPaths={PROTECTED}
      onClose={onClose}
      onDeleted={onDeleted}
      {...overrides}
    />,
  )
  return { view, onClose, onDeleted }
}

function css(): string {
  return readFileSync(
    join(import.meta.dirname, '..', '..', '..', 'styles', 'components.css'),
    'utf-8',
  )
}

const TWO_PARTS = [
  { name: 'a.2.part', path: '/tmp/a.2.part', size: 1024 },
  { name: 'b.3.part', path: '/tmp/b.3.part', size: 2048 },
]

beforeEach(() => {
  scanLocalMock.mockReset()
  deleteLocalMock.mockReset()
  scanRemoteMock.mockReset()
  deleteRemoteMock.mockReset()
  scanLocalMock.mockResolvedValue(TWO_PARTS)
  scanRemoteMock.mockResolvedValue(TWO_PARTS)
  deleteLocalMock.mockResolvedValue({ deleted: [], failed: [] })
  deleteRemoteMock.mockResolvedValue({ deleted: [], failed: [] })
})

afterEach(() => {
  cleanup()
})

describe('扫描与候选展示', () => {
  it('打开即扫描（本地）：路径 + 格式化大小 + 默认全选 + 数量/总计 + 警告', async () => {
    renderDialog()

    expect(screen.getByTestId('part-cleanup-loading').textContent).toContain(
      '正在扫描临时文件',
    )
    expect(await screen.findByText('/tmp/a.2.part')).toBeTruthy()
    expect(scanLocalMock).toHaveBeenCalledWith(DIR, PROTECTED)
    expect(screen.getByText('/tmp/b.3.part')).toBeTruthy()
    expect(screen.getByText('1 KB')).toBeTruthy()
    expect(screen.getByText('2 KB')).toBeTruthy()

    const checkboxes = screen.getAllByRole('checkbox') as HTMLInputElement[]
    expect(checkboxes).toHaveLength(2)
    expect(checkboxes.every((box) => box.checked)).toBe(true)
    expect(screen.getByText('已选 2 / 共 2 个 · 合计 3 KB')).toBeTruthy()
    expect(
      screen.getByText('仅删除本应用生成的 .part；使用中的临时文件已排除；不可恢复。'),
    ).toBeTruthy()
    expect(screen.getByText(/目录：\/tmp$/)).toBeTruthy()
  })

  it('全选/取消全选与逐项选择；确认只删除选中项', async () => {
    renderDialog()
    await screen.findByText('/tmp/a.2.part')

    fireEvent.click(screen.getByRole('button', { name: '取消全选' }))
    const checkboxes = screen.getAllByRole('checkbox') as HTMLInputElement[]
    expect(checkboxes.every((box) => !box.checked)).toBe(true)
    expect(screen.getByText('已选 0 / 共 2 个 · 合计 0 B')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '全选' }))
    expect(
      (screen.getAllByRole('checkbox') as HTMLInputElement[]).every((box) => box.checked),
    ).toBe(true)

    // 逐项取消：只保留 b.3.part。
    fireEvent.click(screen.getAllByRole('checkbox')[0])
    expect(screen.getByText('已选 1 / 共 2 个 · 合计 2 KB')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '删除选中' }))

    await waitFor(() => expect(deleteLocalMock).toHaveBeenCalledTimes(1))
    expect(deleteLocalMock).toHaveBeenCalledWith(DIR, ['b.3.part'], PROTECTED)
  })

  it('空态：当前目录无临时文件；确认禁用', async () => {
    scanLocalMock.mockResolvedValueOnce([])
    renderDialog()

    expect(await screen.findByText('当前目录无临时文件')).toBeTruthy()
    const confirm = screen.getByRole('button', { name: '删除选中' }) as HTMLButtonElement
    expect(confirm.disabled).toBe(true)
  })

  it('取消不发起删除，仅关闭', async () => {
    const { onClose } = renderDialog()
    await screen.findByText('/tmp/a.2.part')

    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(deleteLocalMock).not.toHaveBeenCalled()
  })
})

describe('错误与部分失败', () => {
  it('扫描失败：行内原因 + 重试；不显示候选', async () => {
    scanLocalMock.mockRejectedValueOnce('permission denied')
    renderDialog()

    expect(
      await screen.findByText('扫描临时文件失败：permission denied'),
    ).toBeTruthy()
    expect(screen.queryByText('/tmp/a.2.part')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText('/tmp/a.2.part')).toBeTruthy()
    expect(scanLocalMock).toHaveBeenCalledTimes(2)
  })

  it('删除整体失败：显示原因并保留选中；不回调 onDeleted', async () => {
    deleteLocalMock.mockRejectedValueOnce(new Error('delete denied'))
    const { onDeleted } = renderDialog()
    await screen.findByText('/tmp/a.2.part')

    fireEvent.click(screen.getByRole('button', { name: '删除选中' }))

    expect(
      await screen.findByText('删除临时文件失败：delete denied'),
    ).toBeTruthy()
    expect(onDeleted).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: '清理临时文件' })).toBeTruthy()
    expect(
      (screen.getAllByRole('checkbox') as HTMLInputElement[]).every((box) => box.checked),
    ).toBe(true)
  })

  it('部分失败：展示失败名称+原因，移除已删除项，保留失败项供重试', async () => {
    deleteLocalMock.mockResolvedValueOnce({
      deleted: ['a.2.part'],
      failed: [
        {
          name: 'b.3.part',
          error: 'protected: part file is still referenced by a transfer',
        },
      ],
    })
    const { onClose, onDeleted } = renderDialog()
    await screen.findByText('/tmp/a.2.part')

    fireEvent.click(screen.getByRole('button', { name: '删除选中' }))

    await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1))
    expect(onDeleted).toHaveBeenCalledWith(1, [
      { name: 'b.3.part', error: 'protected: part file is still referenced by a transfer' },
    ])
    expect(screen.getByTestId('part-cleanup-failures')).toBeTruthy()
    expect(screen.getByText('b.3.part')).toBeTruthy()
    expect(
      screen.getByText('protected: part file is still referenced by a transfer'),
    ).toBeTruthy()
    // 已删除项移出候选；失败项保留且仍选中，可直接重试。
    expect(screen.queryByText('/tmp/a.2.part')).toBeNull()
    expect(screen.getByText('/tmp/b.3.part')).toBeTruthy()
    const remaining = screen.getAllByRole('checkbox') as HTMLInputElement[]
    expect(remaining).toHaveLength(1)
    expect(remaining[0].checked).toBe(true)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('全部成功：回调已删除数量后关闭', async () => {
    deleteLocalMock.mockResolvedValueOnce({
      deleted: ['a.2.part', 'b.3.part'],
      failed: [],
    })
    const { onClose, onDeleted } = renderDialog()
    await screen.findByText('/tmp/a.2.part')

    fireEvent.click(screen.getByRole('button', { name: '删除选中' }))
    await waitFor(() => expect(onDeleted).toHaveBeenCalledWith(2, []))
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

describe('远端模式与键盘/aria', () => {
  it('远端：扫描/删除携带 sessionId 与保护快照', async () => {
    renderDialog({ side: 'remote', dir: '/srv', sessionId: 9, protectedPaths: [] })
    await screen.findByText('/tmp/a.2.part')

    expect(scanRemoteMock).toHaveBeenCalledWith(9, '/srv', [])
    fireEvent.click(screen.getByRole('button', { name: '删除选中' }))
    await waitFor(() => expect(deleteRemoteMock).toHaveBeenCalledTimes(1))
    expect(deleteRemoteMock).toHaveBeenCalledWith(
      9,
      '/srv',
      ['a.2.part', 'b.3.part'],
      [],
    )
    expect(scanLocalMock).not.toHaveBeenCalled()
    expect(deleteLocalMock).not.toHaveBeenCalled()
  })

  it('初始焦点在取消按钮；Esc 关闭；role=dialog/aria-modal；不使用原生弹窗', async () => {
    const nativeConfirm = vi.spyOn(window, 'confirm')
    const nativeAlert = vi.spyOn(window, 'alert')
    const { onClose } = renderDialog()
    await screen.findByText('/tmp/a.2.part')

    const dialog = screen.getByRole('dialog', { name: '清理临时文件' })
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(dialog).getByRole('button', { name: '取消' }),
      ),
    )
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(nativeConfirm).not.toHaveBeenCalled()
    expect(nativeAlert).not.toHaveBeenCalled()
  })

  it('CSS：窄视口不溢出、列表独立滚动、44px 行、失败文本 --danger-text', () => {
    const styles = css()
    expect(styles).toMatch(
      /\.part-cleanup-dialog\s*\{[^}]*width:\s*min\(560px, calc\(100vw - 32px\)\)/,
    )
    expect(styles).toMatch(/\.part-cleanup-dialog\s*\{[^}]*overflow:\s*hidden/)
    expect(styles).toMatch(/\.part-cleanup-body\s*\{[^}]*overflow:\s*auto/)
    expect(styles).toMatch(/\.part-cleanup-item\s*\{[^}]*min-height:\s*44px/)
    expect(styles).toMatch(/\.part-cleanup-select\s*\{[^}]*min-height:\s*44px/)
    expect(styles).toMatch(/\.part-cleanup-failure-reason\s*\{[^}]*var\(--danger-text\)/)
  })
})