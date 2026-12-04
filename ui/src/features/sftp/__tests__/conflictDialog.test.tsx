//! ConflictDialog 焦点陷阱（N-03）：
//! - 顶层 Tab/Shift+Tab 在跳过/重命名/覆盖间循环；
//! - 关闭回焦入口（仅顶层）；
//! - 两 alertdialog 叠层时只有顶层接管 Tab（与 HostKeyDialog 组合）。

import { afterEach, describe, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import ConflictDialog from '../ConflictDialog'
import HostKeyDialog from '../../../components/HostKeyDialog'
import '../../../i18n'

afterEach(() => cleanup())

const TARGET = '/srv/report.txt'

function renderConflict(onResolve = vi.fn()) {
  render(
    <ConflictDialog
      open
      targetPath={TARGET}
      renameCandidate="report (1).txt"
      onResolve={onResolve}
      armWindowMs={0}
    />,
  )
  return onResolve
}

describe('ConflictDialog 焦点陷阱（N-03）', () => {
  it('顶层 Tab/Shift+Tab 在跳过→重命名→覆盖间循环，背景不可达', () => {
    renderConflict()
    const dialog = screen.getByRole('alertdialog')
    const skip = within(dialog).getByRole('button', { name: '跳过' })
    const rename = within(dialog).getByRole('button', { name: /重命名/ })
    const overwrite = within(dialog).getByRole('button', { name: '覆盖' })
    expect(document.activeElement).toBe(skip)

    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(rename)
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(overwrite)
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(skip)
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(overwrite)
    expect(dialog.contains(document.activeElement)).toBe(true)
  })

  it('关闭回焦入口', () => {
    function Harness() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <button
            type="button"
            data-testid="conflict-opener"
            onClick={() => setOpen(true)}
          >
            打开
          </button>
          <ConflictDialog
            open={open}
            targetPath={TARGET}
            onResolve={() => setOpen(false)}
            armWindowMs={0}
          />
        </>
      )
    }
    render(<Harness />)
    const opener = screen.getByTestId('conflict-opener')
    opener.focus()
    fireEvent.click(opener)
    const dialog = screen.getByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '跳过' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(document.activeElement).toBe(opener)
  })

  it('与 HostKeyDialog 叠层：只有顶层接管 Tab，下层按钮不可达', () => {
    const conflict = (
      <ConflictDialog
        open
        targetPath={TARGET}
        onResolve={vi.fn()}
        armWindowMs={0}
      />
    )
    const hostkey = (open: boolean) => (
      <HostKeyDialog
        open={open}
        host="测试环境"
        port={21002}
        fingerprint="SHA256:Stacked="
        onAccept={vi.fn()}
        onReject={vi.fn()}
      />
    )
    const view = render(
      <>
        {conflict}
        {hostkey(false)}
      </>,
    )
    const conflictDialog = screen.getByRole('alertdialog', { name: '目标已存在' })
    const conflictSkip = within(conflictDialog).getByRole('button', { name: '跳过' })
    expect(document.activeElement).toBe(conflictSkip)

    // 指纹确认后到成顶层：Tab 只在其内部循环。
    view.rerender(
      <>
        {conflict}
        {hostkey(true)}
      </>,
    )
    const hostkeyDialog = screen.getByRole('alertdialog', {
      name: '首次连接 · 主机指纹确认',
    })
    const cancel = within(hostkeyDialog).getByRole('button', { name: '取消' })
    const accept = within(hostkeyDialog).getByRole('button', { name: '信任并连接' })
    expect(document.activeElement).toBe(cancel)
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(accept)
    expect(document.activeElement).not.toBe(conflictSkip)
    expect(hostkeyDialog.contains(document.activeElement)).toBe(true)
  })
})
