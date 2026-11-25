//! 临时文件清理对话框测试（F2b Task 2，TDD）：
//!
//! - 打开即扫描（本地/远端）；候选路径 + 格式化大小 + 默认全选；
//! - 全选/取消全选、逐项取消、数量与总计；确认只删除选中项；
//! - 取消不改；空态；扫描/删除错误；部分失败保留失败项与原因；
//! - 成功回调 onDeleted 后关闭；键盘（初始焦点/Esc）、role/aria、无原生弹窗；
//! - 模板 CSS：窄视口宽度、列表独立滚动、失败文本 --danger-text。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import PartCleanupDialog from '../PartCleanupDialog'
import {
  deleteLocalParts,
  deleteRemoteParts,
  scanLocalParts,
  scanRemoteParts,
  type PartDeleteReport,
} from '../partCleanup'
import '../../../i18n'

vi.mock('../partCleanup', () => ({
  PART_DELETE_BATCH_LIMIT: 2000,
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

/** 手动控制 promise 的 resolve/reject（删除在途锁定断言用）。 */
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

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
    expect(screen.getByRole('button', { name: '删除选中 2 项' })).toBeTruthy()
    expect(
      screen.getByText('仅删除本应用生成的 .part；使用中的临时文件已排除；不可恢复。'),
    ).toBeTruthy()
    const hint = screen.getByText(/目录：\/tmp$/)
    expect(hint).toBeTruthy()

    // M3：说明与警告都进入 aria-describedby。
    const dialog = screen.getByRole('dialog', { name: '清理临时文件' })
    const describedBy = (dialog.getAttribute('aria-describedby') ?? '').split(/\s+/)
    expect(describedBy).toContain(hint.id)
    const warning = screen.getByText(
      '仅删除本应用生成的 .part；使用中的临时文件已排除；不可恢复。',
    )
    expect(describedBy).toContain(warning.id)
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
    fireEvent.click(screen.getByRole('button', { name: '删除选中 1 项' }))

    await waitFor(() => expect(deleteLocalMock).toHaveBeenCalledTimes(1))
    expect(deleteLocalMock).toHaveBeenCalledWith(DIR, ['b.3.part'], PROTECTED)
  })

  it('空态：当前目录无临时文件；确认禁用', async () => {
    scanLocalMock.mockResolvedValueOnce([])
    renderDialog()

    expect(await screen.findByText('当前目录无临时文件')).toBeTruthy()
    const confirm = screen.getByRole('button', { name: '删除选中 0 项' }) as HTMLButtonElement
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
    // M3：扫描错误进入 live region（role=alert）。
    expect(screen.getByRole('alert').textContent).toContain(
      '扫描临时文件失败：permission denied',
    )
    expect(screen.queryByText('/tmp/a.2.part')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText('/tmp/a.2.part')).toBeTruthy()
    expect(scanLocalMock).toHaveBeenCalledTimes(2)
  })

  it('删除整体失败：显示原因并保留选中；不回调 onDeleted', async () => {
    deleteLocalMock.mockRejectedValueOnce(new Error('delete denied'))
    const { onDeleted } = renderDialog()
    await screen.findByText('/tmp/a.2.part')

    fireEvent.click(screen.getByRole('button', { name: /删除选中/ }))

    expect(
      await screen.findByText('删除临时文件失败：delete denied'),
    ).toBeTruthy()
    // M3：整体删除错误进入 live region（role=alert）。
    expect(screen.getByRole('alert').textContent).toContain(
      '删除临时文件失败：delete denied',
    )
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

    fireEvent.click(screen.getByRole('button', { name: /删除选中/ }))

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

    fireEvent.click(screen.getByRole('button', { name: /删除选中/ }))
    await waitFor(() => expect(onDeleted).toHaveBeenCalledWith(2, []))
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

describe('评审轮次 1：I1 / M2 / M3 / M5 / M7 / M8', () => {
  it('I1 删除在途：选择控件禁用、固定显示已提交数量、Esc/取消不关闭；返回后按失败项收敛', async () => {
    const pending = deferred<PartDeleteReport>()
    deleteLocalMock.mockReturnValueOnce(pending.promise)
    const { onClose, onDeleted } = renderDialog()
    await screen.findByText('/tmp/a.2.part')

    fireEvent.click(screen.getByRole('button', { name: '删除选中 2 项' }))
    await waitFor(() =>
      expect(deleteLocalMock).toHaveBeenCalledWith(
        DIR,
        ['a.2.part', 'b.3.part'],
        PROTECTED,
      ),
    )
    // 固定展示已提交数量，不随任何交互改变。
    expect(screen.getByText('正在删除已提交的 2 项…')).toBeTruthy()
    expect(
      (screen.getByRole('button', { name: '全选' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(
      (screen.getByRole('button', { name: '取消全选' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    const checkboxes = screen.getAllByRole('checkbox') as HTMLInputElement[]
    expect(checkboxes.every((box) => box.disabled)).toBe(true)

    // 点击/键盘改选不改变已提交集合（已提交 2 项、仅发起一次请求）。
    fireEvent.click(checkboxes[0])
    fireEvent.keyDown(checkboxes[0], { key: ' ', code: 'Space' })
    expect(screen.getByText('正在删除已提交的 2 项…')).toBeTruthy()
    expect(deleteLocalMock).toHaveBeenCalledTimes(1)

    // 取消在途禁用；Esc 忽略。
    const cancel = screen.getByRole('button', { name: '取消' }) as HTMLButtonElement
    expect(cancel.disabled).toBe(true)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()

    await act(async () => {
      pending.resolve({
        deleted: ['a.2.part'],
        failed: [
          {
            name: 'b.3.part',
            error: 'protected: part file is still referenced by a transfer',
          },
        ],
      })
      await pending.promise
    })

    await waitFor(() =>
      expect(onDeleted).toHaveBeenCalledWith(1, [
        {
          name: 'b.3.part',
          error: 'protected: part file is still referenced by a transfer',
        },
      ]),
    )
    expect(screen.getByText('已选 1 / 共 1 个 · 合计 2 KB')).toBeTruthy()
    const remaining = screen.getAllByRole('checkbox') as HTMLInputElement[]
    expect(remaining).toHaveLength(1)
    expect(remaining[0].checked).toBe(true)
    expect(cancel.disabled).toBe(false)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('M7 删除应答格式异常：显示错误、复位删除中状态并保留选择，不回调', async () => {
    deleteLocalMock.mockResolvedValueOnce(null as unknown as PartDeleteReport)
    const { onClose, onDeleted } = renderDialog()
    await screen.findByText('/tmp/a.2.part')

    fireEvent.click(screen.getByRole('button', { name: /删除选中/ }))

    expect(await screen.findByText('删除结果返回格式异常')).toBeTruthy()
    expect(onDeleted).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    const cancel = screen.getByRole('button', { name: '取消' }) as HTMLButtonElement
    expect(cancel.disabled).toBe(false)
    expect(
      (screen.getByRole('button', { name: '取消全选' }) as HTMLButtonElement).disabled,
    ).toBe(false)
    expect(
      (screen.getByRole('button', { name: '删除选中 2 项' }) as HTMLButtonElement).disabled,
    ).toBe(false)
    expect(screen.getByText('已选 2 / 共 2 个 · 合计 3 KB')).toBeTruthy()
  })

  it('全部失败：保留全部候选与勾选，展示全部原因，不关闭', async () => {
    const failed = [
      { name: 'a.2.part', error: 'protected: a is still referenced' },
      { name: 'b.3.part', error: 'not found in the listed directory' },
    ]
    deleteLocalMock.mockResolvedValueOnce({ deleted: [], failed })
    const { onClose, onDeleted } = renderDialog()
    await screen.findByText('/tmp/a.2.part')

    fireEvent.click(screen.getByRole('button', { name: /删除选中/ }))

    await waitFor(() => expect(onDeleted).toHaveBeenCalledWith(0, failed))
    expect(screen.getByTestId('part-cleanup-failures')).toBeTruthy()
    expect(screen.getByText('protected: a is still referenced')).toBeTruthy()
    expect(screen.getByText('not found in the listed directory')).toBeTruthy()
    const checkboxes = screen.getAllByRole('checkbox') as HTMLInputElement[]
    expect(checkboxes).toHaveLength(2)
    expect(checkboxes.every((box) => box.checked)).toBe(true)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('M5 候选超过单批上限：默认只选前 2000 项、提示上限，确认文案含数量且提交不超过 2000', async () => {
    const many = Array.from({ length: 2001 }, (_, index) => ({
      name: `p${index}.1.part`,
      path: `/tmp/p${index}.1.part`,
      size: 10,
    }))
    scanLocalMock.mockResolvedValueOnce(many)
    deleteLocalMock.mockResolvedValueOnce({
      deleted: many.slice(0, 2000).map((file) => file.name),
      failed: [],
    })
    renderDialog()

    const limitNotice = await screen.findByTestId('part-cleanup-batch-limit')
    expect(limitNotice.textContent).toContain('候选共 2001 个')
    expect(limitNotice.textContent).toContain('单次最多删除 2000 个')
    expect(screen.getByText(/已选 2000 \/ 共 2001 个/)).toBeTruthy()
    expect(
      screen.getByRole('button', { name: '删除选中 2000 项' }),
    ).toBeTruthy()

    const checkboxes = screen.getAllByRole('checkbox') as HTMLInputElement[]
    expect(checkboxes).toHaveLength(2001)
    expect(checkboxes[2000].checked).toBe(false)
    expect(checkboxes[2000].disabled).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: /删除选中/ }))
    await waitFor(() => expect(deleteLocalMock).toHaveBeenCalledTimes(1))
    const submitted = deleteLocalMock.mock.calls[0][1]
    expect(submitted).toHaveLength(2000)
    expect(submitted).toEqual(many.slice(0, 2000).map((file) => file.name))
  })

  it('M2 背板 mousedown 仅自身阻止默认；子元素不阻止且点背板不关闭', async () => {
    const { onClose } = renderDialog()
    await screen.findByText('/tmp/a.2.part')
    const dialog = screen.getByRole('dialog', { name: '清理临时文件' })
    const backdrop = dialog.parentElement as HTMLElement

    expect(fireEvent.mouseDown(backdrop)).toBe(false)
    expect(onClose).not.toHaveBeenCalled()
    // 子元素（标题）上的 mousedown 不被 preventDefault，允许焦点/选择行为。
    expect(fireEvent.mouseDown(within(dialog).getByText('清理临时文件'))).toBe(true)

    fireEvent.click(backdrop)
    expect(onClose).not.toHaveBeenCalled()
  })
})

describe('远端模式与键盘/aria', () => {
  it('远端：扫描/删除携带 sessionId 与保护快照', async () => {
    renderDialog({ side: 'remote', dir: '/srv', sessionId: 9, protectedPaths: [] })
    await screen.findByText('/tmp/a.2.part')

    expect(scanRemoteMock).toHaveBeenCalledWith(9, '/srv', [])
    fireEvent.click(screen.getByRole('button', { name: /删除选中/ }))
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
    // M4：对话框主按钮聚焦可见（与 ConfirmDialog 同语法）；实心主/危险
    // 按钮焦点环外移 2px，落在面板底色上。
    expect(styles).toMatch(
      /\.part-cleanup-dialog \.btn:focus\s*\{[^}]*outline:\s*1px solid var\(--focus-ring\)[^}]*outline-offset:\s*2px/,
    )
    // R2：原生 checkbox/radio 勾选色统一 --accent（浅色图形对底色 ≥3:1），
    // 不得回退到 --accent-strong 等文字面 token。
    expect(styles).not.toMatch(/accent-color:\s*var\(--accent-strong/)
    for (const selector of [
      ".conflict-apply-all input[type='checkbox']",
      ".part-cleanup-item input[type='checkbox']",
      ".radio-item input[type='radio']",
      ".checkbox-item input[type='checkbox']",
      ".sftp-row-check input[type='checkbox']",
    ]) {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      expect(styles, selector).toMatch(
        new RegExp(`${escaped}\\s*\\{[^}]*accent-color:\\s*var\\(--accent\\)`),
      )
    }
    // M6：禁用图标按钮不保留悬停底色。
    expect(styles).toMatch(
      /\.row-btn:disabled\s*\{[^}]*color:\s*var\(--disabled-text\)[^}]*cursor:\s*default/,
    )
    expect(styles).toMatch(
      /\.row-btn:disabled:hover\s*\{[^}]*background:\s*transparent/,
    )
  })
})