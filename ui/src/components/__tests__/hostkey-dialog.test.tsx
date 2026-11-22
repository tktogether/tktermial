//! HostKeyDialog 测试（Round 10）：首连指纹确认对话框——标题/主机:端口/
//! 等宽指纹渲染；信任/取消回调；Esc=取消；初始焦点在取消。

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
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
