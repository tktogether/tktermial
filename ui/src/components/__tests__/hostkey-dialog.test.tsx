//! HostKeyDialog 测试（Round 10/S3）：
//! - 首连：标题/主机:端口/等宽指纹渲染；信任/取消回调；Esc=取消；初始焦点取消。
//! - 变更：双指纹（已记录/当前出示）、风险说明、必选复选框 gate（未勾选禁用
//!   更新）、取消初始焦点、Esc=取消、Tab 顺序取消→复选框→更新。

import { afterEach, describe, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import HostKeyDialog from '../HostKeyDialog'
import '../../i18n'

function renderDialog(overrides: Partial<Parameters<typeof HostKeyDialog>[0]> = {}) {
  return render(
    <HostKeyDialog
      open
      host="测试环境"
      port={21002}
      fingerprint="SHA256:AbCdEf0123456789+/xyz="
      onAccept={vi.fn()}
      onReject={vi.fn()}
      {...overrides}
    />,
  )
}

function renderChanged(overrides: Partial<Parameters<typeof HostKeyDialog>[0]> = {}) {
  return renderDialog({
    mode: 'changed',
    storedFingerprint: 'SHA256:StoredOldFingerprint0123456789+/=',
    ...overrides,
  })
}

afterEach(() => cleanup())

describe('HostKeyDialog 首连指纹确认', () => {
  it('渲染标题/主机:端口/SHA256 指纹；初始焦点在取消；信任回调', () => {
    const onAccept = vi.fn()
    const onReject = vi.fn()
    renderDialog({ onAccept, onReject })
    const dialog = screen.getByRole('alertdialog')
    expect(dialog.getAttribute('aria-label')).toBe('首次连接 · 主机指纹确认')
    expect(screen.getByText('测试环境:21002')).toBeTruthy()
    expect(screen.getByText('SHA256:AbCdEf0123456789+/xyz=')).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '取消' }))
    fireEvent.click(screen.getByRole('button', { name: '信任并连接' }))
    expect(onAccept).toHaveBeenCalledTimes(1)
    expect(onReject).not.toHaveBeenCalled()
  })

  it('取消按钮与 Esc 均回调 onReject', () => {
    const onAccept = vi.fn()
    const onReject = vi.fn()
    renderDialog({ onAccept, onReject })
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(onReject).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onReject).toHaveBeenCalledTimes(2)
    expect(onAccept).not.toHaveBeenCalled()
  })
})

describe('HostKeyDialog 指纹变更确认', () => {
  it('标题/双指纹/风险说明；未勾选禁用更新；勾选后更新回调；初始焦点取消', () => {
    const onAccept = vi.fn()
    const onReject = vi.fn()
    renderChanged({ onAccept, onReject })
    const dialog = screen.getByRole('alertdialog')
    expect(dialog.getAttribute('aria-label')).toBe('主机指纹已变更')
    expect(screen.getByText('已记录指纹')).toBeTruthy()
    expect(screen.getByText('SHA256:StoredOldFingerprint0123456789+/=')).toBeTruthy()
    expect(screen.getByText('当前出示指纹')).toBeTruthy()
    expect(screen.getByText('SHA256:AbCdEf0123456789+/xyz=')).toBeTruthy()
    expect(dialog.textContent).toContain('中间人攻击')
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '取消并断开' }))

    const update = screen.getByRole('button', { name: '更新记录并连接' })
    expect(update).toHaveProperty('disabled', true)
    const checkbox = screen.getByRole('checkbox')
    fireEvent.click(checkbox)
    expect(checkbox).toHaveProperty('checked', true)
    expect(update).toHaveProperty('disabled', false)
    fireEvent.click(update)
    expect(onAccept).toHaveBeenCalledTimes(1)
    expect(onReject).not.toHaveBeenCalled()
  })

  it('取消并断开与 Esc 均回调 onReject；不调用 onAccept', () => {
    const onAccept = vi.fn()
    const onReject = vi.fn()
    renderChanged({ onAccept, onReject })
    fireEvent.click(screen.getByRole('button', { name: '取消并断开' }))
    expect(onReject).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onReject).toHaveBeenCalledTimes(2)
    expect(onAccept).not.toHaveBeenCalled()
  })

  it('Tab 顺序：取消→复选框→更新（DOM 顺序契约）', () => {
    renderChanged()
    const cancel = screen.getByRole('button', { name: '取消并断开' })
    const checkbox = screen.getByRole('checkbox')
    const update = screen.getByRole('button', { name: '更新记录并连接' })
    // Node.DOCUMENT_POSITION_FOLLOWING = 4：前者位于后者之前。
    expect(cancel.compareDocumentPosition(checkbox) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(checkbox.compareDocumentPosition(update) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('重新出现的提示复位勾选状态（不能沿用上一条的确认）', () => {
    const onAccept = vi.fn()
    const first = renderChanged({ onAccept })
    fireEvent.click(screen.getByRole('checkbox'))
    expect(screen.getByRole('button', { name: '更新记录并连接' })).toHaveProperty('disabled', false)
    // 模拟同一路径下一条提示（不同出示指纹）：组件重渲染并复位。
    first.rerender(
      <HostKeyDialog
        open
        mode="changed"
        host="测试环境"
        port={21002}
        fingerprint="SHA256:AnotherPresentedFingerprint="
        storedFingerprint="SHA256:StoredOldFingerprint0123456789+/="
        onAccept={onAccept}
        onReject={vi.fn()}
      />,
    )
    expect(screen.getByRole('checkbox')).toHaveProperty('checked', false)
    expect(screen.getByRole('button', { name: '更新记录并连接' })).toHaveProperty('disabled', true)
  })
})

describe('HostKeyDialog 焦点陷阱（N-03）', () => {
  it('首连顶层 Tab/Shift+Tab 在取消/信任间循环，背景不可达', () => {
    renderDialog()
    const dialog = screen.getByRole('alertdialog')
    const cancel = within(dialog).getByRole('button', { name: '取消' })
    const accept = within(dialog).getByRole('button', { name: '信任并连接' })
    expect(document.activeElement).toBe(cancel)

    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(accept)
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(cancel)
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(accept)
    expect(dialog.contains(document.activeElement)).toBe(true)
  })

  it('变更模式：禁用更新不参与循环；勾选后取消→复选框→更新→取消', () => {
    renderChanged()
    const dialog = screen.getByRole('alertdialog')
    const cancel = within(dialog).getByRole('button', { name: '取消并断开' })
    const checkbox = within(dialog).getByRole('checkbox')
    const update = within(dialog).getByRole('button', { name: '更新记录并连接' })
    expect(document.activeElement).toBe(cancel)

    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(checkbox)
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(cancel)

    fireEvent.click(checkbox)
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(checkbox)
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(update)
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(cancel)
    expect(dialog.contains(document.activeElement)).toBe(true)
  })

  it('关闭回焦入口（仅顶层）', () => {
    function Harness() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <button
            type="button"
            data-testid="hostkey-opener"
            onClick={() => setOpen(true)}
          >
            打开
          </button>
          <HostKeyDialog
            open={open}
            host="测试环境"
            port={21002}
            fingerprint="SHA256:AbCdEf0123456789+/xyz="
            onAccept={() => setOpen(false)}
            onReject={() => setOpen(false)}
          />
        </>
      )
    }
    render(<Harness />)
    const opener = screen.getByTestId('hostkey-opener')
    opener.focus()
    fireEvent.click(opener)
    const dialog = screen.getByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(document.activeElement).toBe(opener)
  })
})
