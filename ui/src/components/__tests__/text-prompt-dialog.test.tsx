//! TextPromptDialog 测试（M2a Task 7）：应用内文本输入对话框（远端新建目录/
//! 重命名复用）。与 ConfirmDialog 同族：overlay-panel + confirm-dialog 类
//! （直角、1px --line、--cell 底）；输入校验由 validate 回调承载；初始焦点
//! 落输入框、Esc = 取消、非法值不上抛。

import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import TextPromptDialog from '../TextPromptDialog'
import UpdateDialog from '../../features/update/UpdateDialog'
import { useUpdateStore } from '../../features/update/updateStore'
import '../../i18n'

function renderDialog(overrides: Partial<Parameters<typeof TextPromptDialog>[0]> = {}) {
  return render(
    <TextPromptDialog
      open
      title="新建目录"
      label="名称"
      validate={(value) => {
        if (value.trim() === '') return '名称不能为空'
        if (value.includes('/')) return '名称不能包含 /'
        return null
      }}
      onSubmit={vi.fn()}
      onCancel={vi.fn()}
      {...overrides}
    />,
  )
}

afterEach(() => {
  cleanup()
  useUpdateStore.setState(useUpdateStore.getInitialState(), true)
})

describe('TextPromptDialog 应用内输入对话框', () => {
  it('open 渲染 dialog：标题/字段标签/预填值；初始焦点落输入框', () => {
    const { rerender } = renderDialog()
    const dialog = screen.getByRole('dialog')
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(within(dialog).getByText('新建目录')).toBeTruthy()
    expect(within(dialog).getByText('名称')).toBeTruthy()
    expect(document.activeElement).toBe(within(dialog).getByRole('textbox'))

    rerender(
      <TextPromptDialog
        open
        title="重命名"
        label="名称"
        initialValue="docs"
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
      />,
    )
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('docs')
  })

  it('open=false 不渲染', () => {
    renderDialog({ open: false })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('非法值（空 / 含斜杠）不上抛，显示调用方校验文案；修改输入即清除错误', () => {
    const onSubmit = vi.fn()
    renderDialog({ onSubmit })
    const input = screen.getByRole('textbox')

    fireEvent.click(screen.getByRole('button', { name: '确定' }))
    expect(screen.getByText('名称不能为空')).toBeTruthy()
    expect(onSubmit).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: 'bad/name' } })
    expect(screen.queryByText('名称不能为空')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '确定' }))
    expect(screen.getByText('名称不能包含 /')).toBeTruthy()
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('合法值 → onSubmit 回传原值；取消/Esc 各回传一次 onCancel', () => {
    const onSubmit = vi.fn()
    const onCancel = vi.fn()
    renderDialog({ onSubmit, onCancel })

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'newdir' } })
    fireEvent.click(screen.getByRole('button', { name: '确定' }))
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(onSubmit.mock.calls[0][0]).toBe('newdir')
    expect(onCancel).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(onCancel).toHaveBeenCalledTimes(1)

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onCancel).toHaveBeenCalledTimes(2)
    expect(onSubmit).toHaveBeenCalledTimes(1)
  })

  it('复用 ConfirmDialog 同族样式：overlay-panel + confirm-dialog + prompt-dialog 类', () => {
    renderDialog()
    const dialog = screen.getByRole('dialog')
    expect(dialog.className).toContain('overlay-panel')
    expect(dialog.className).toContain('confirm-dialog')
    expect(dialog.className).toContain('prompt-dialog')
  })

  it('系统级更新提示打开时 Esc 只关提示，本对话框与草稿保留', () => {
    const onCancel = vi.fn()
    render(
      <>
        <TextPromptDialog
          open
          title="新建目录"
          label="名称"
          onSubmit={vi.fn()}
          onCancel={onCancel}
        />
        <UpdateDialog />
      </>,
    )
    const input = screen.getByRole('textbox') as HTMLInputElement
    fireEvent.change(input, { target: { value: '草稿目录' } })
    act(() => {
      useUpdateStore.setState({
        phase: 'available',
        info: {
          version: '1.4.0',
          notes: null,
          date: null,
          download: vi.fn(async () => {}),
          install: vi.fn(async () => {}),
          close: vi.fn(async () => {}),
        },
        promptOpen: true,
      })
    })
    expect(screen.getByRole('dialog', { name: '软件更新' })).toBeTruthy()

    fireEvent.keyDown(window, { key: 'Escape' })

    expect(onCancel).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: '新建目录' })).toBeTruthy()
    expect(screen.queryByRole('dialog', { name: '软件更新' })).toBeNull()
    expect(input.value).toBe('草稿目录')
  })

  it('系统级更新提示下载中时 Esc 不关闭任何一层', () => {
    const onCancel = vi.fn()
    render(
      <>
        <TextPromptDialog
          open
          title="新建目录"
          label="名称"
          onSubmit={vi.fn()}
          onCancel={onCancel}
        />
        <UpdateDialog />
      </>,
    )
    act(() => {
      useUpdateStore.setState({
        phase: 'downloading',
        info: {
          version: '1.4.0',
          notes: null,
          date: null,
          download: vi.fn(async () => {}),
          install: vi.fn(async () => {}),
          close: vi.fn(async () => {}),
        },
        progress: { received: 1, total: 2 },
        promptOpen: true,
      })
    })
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onCancel).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: '新建目录' })).toBeTruthy()
    expect(
      screen.getByRole('dialog', { name: '正在下载 v1.4.0…' }),
    ).toBeTruthy()
  })
})
