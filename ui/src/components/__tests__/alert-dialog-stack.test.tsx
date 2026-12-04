//! alertdialog 顶层仲裁测试（最终评审 R2）：
//! - HostKeyDialog 与 ConfirmDialog 同时打开时，后打开（登记）者是最顶层，
//!   独占初始焦点、Esc 与 z-index；下层不抢焦点、不响应 Esc。
//! - 两种顺序都覆盖（确认框先开/指纹后到，指纹先开/确认后到），并验证顶层
//!   关闭后下层恢复焦点与 Esc 处理。
//! - 业务语义不变：一次 Esc 只解决一个对话框；下层回调不得被连带触发。

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import HostKeyDialog from '../HostKeyDialog'
import ConfirmDialog from '../ConfirmDialog'
import '../../i18n'

afterEach(() => cleanup())

const HOSTKEY_NAME = '首次连接 · 主机指纹确认'
const CONFIRM_NAME = '删除确认'

function backdropZ(dialog: HTMLElement): number {
  return Number((dialog.parentElement as HTMLElement).style.zIndex)
}

function cancelButton(dialog: HTMLElement): HTMLElement {
  return within(dialog).getByRole('button', { name: '取消' })
}

describe('alertdialog 顶层仲裁', () => {
  it('确认框先开、指纹后到：指纹弹窗成顶层；Esc 只拒绝指纹，确认框不响应', () => {
    const onAccept = vi.fn()
    const onReject = vi.fn()
    const onConfirm = vi.fn()
    const onCancel = vi.fn()
    const hostkey = (open: boolean) => (
      <HostKeyDialog
        open={open}
        promptToken="stack-prompt"
        host="测试环境"
        port={21002}
        fingerprint="SHA256:StackedFingerprint"
        onAccept={onAccept}
        onReject={onReject}
      />
    )
    const confirm = (
      <ConfirmDialog
        open
        title={CONFIRM_NAME}
        message="删除凭证「共用凭证」？"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />
    )

    const view = render(
      <>
        {hostkey(false)}
        {confirm}
      </>,
    )
    const confirmDialog = screen.getByRole('alertdialog', { name: CONFIRM_NAME })
    expect(document.activeElement).toBe(cancelButton(confirmDialog))

    // 慢握手期间指纹确认到达（后登记）：指纹弹窗抢占焦点与层级。
    view.rerender(
      <>
        {hostkey(true)}
        {confirm}
      </>,
    )
    const hostkeyDialog = screen.getByRole('alertdialog', { name: HOSTKEY_NAME })
    expect(document.activeElement).toBe(cancelButton(hostkeyDialog))
    expect(backdropZ(hostkeyDialog)).toBeGreaterThan(backdropZ(confirmDialog))
    // N-03：只有顶层接管 Tab；下层确认框按钮不可达。
    const hostkeyAccept = within(hostkeyDialog).getByRole('button', {
      name: '信任并连接',
    })
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(hostkeyAccept)
    expect(hostkeyDialog.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).not.toBe(cancelButton(confirmDialog))

    // 一次 Esc 只作用于顶层指纹弹窗；下层确认框不得 resolve/action。
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onReject).toHaveBeenCalledTimes(1)
    expect(onCancel).not.toHaveBeenCalled()
    expect(onConfirm).not.toHaveBeenCalled()
    expect(onAccept).not.toHaveBeenCalled()
    expect(screen.getByRole('alertdialog', { name: CONFIRM_NAME })).toBeTruthy()
  })

  it('指纹先开、确认后到：后开确认框成顶层；Esc 只取消确认框，指纹保持', () => {
    const onAccept = vi.fn()
    const onReject = vi.fn()
    const onConfirm = vi.fn()
    const onCancel = vi.fn()
    const hostkey = (
      <HostKeyDialog
        open
        promptToken="stack-prompt"
        host="测试环境"
        port={21002}
        fingerprint="SHA256:StackedFingerprint"
        onAccept={onAccept}
        onReject={onReject}
      />
    )
    const confirm = (open: boolean) => (
      <ConfirmDialog
        open={open}
        title={CONFIRM_NAME}
        message="删除凭证「共用凭证」？"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />
    )

    const view = render(
      <>
        {hostkey}
        {confirm(false)}
      </>,
    )
    const hostkeyDialog = screen.getByRole('alertdialog', { name: HOSTKEY_NAME })
    expect(document.activeElement).toBe(cancelButton(hostkeyDialog))

    // 指纹确认期间用户从凭证库打开确认框（后登记）：确认框抢占焦点与层级。
    view.rerender(
      <>
        {hostkey}
        {confirm(true)}
      </>,
    )
    const confirmDialog = screen.getByRole('alertdialog', { name: CONFIRM_NAME })
    expect(document.activeElement).toBe(cancelButton(confirmDialog))
    expect(backdropZ(confirmDialog)).toBeGreaterThan(backdropZ(hostkeyDialog))

    // 一次 Esc 只取消顶层确认框；下层指纹弹窗不得 resolve/action。
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onReject).not.toHaveBeenCalled()
    expect(onAccept).not.toHaveBeenCalled()
    expect(onConfirm).not.toHaveBeenCalled()
    expect(screen.getByRole('alertdialog', { name: HOSTKEY_NAME })).toBeTruthy()
  })

  it('顶层关闭后下层恢复焦点与 Esc 处理（z-index 回落）', () => {
    const onAccept = vi.fn()
    const onReject = vi.fn()
    const onConfirm = vi.fn()
    const onCancel = vi.fn()
    const hostkey = (open: boolean) => (
      <HostKeyDialog
        open={open}
        promptToken="stack-prompt"
        host="测试环境"
        port={21002}
        fingerprint="SHA256:StackedFingerprint"
        onAccept={onAccept}
        onReject={onReject}
      />
    )
    const confirm = (
      <ConfirmDialog
        open
        title={CONFIRM_NAME}
        message="删除凭证「共用凭证」？"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />
    )

    // 确认框先开（但不执行动作），指纹后到成顶层。
    const view = render(
      <>
        {hostkey(false)}
        {confirm}
      </>,
    )
    view.rerender(
      <>
        {hostkey(true)}
        {confirm}
      </>,
    )
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onReject).toHaveBeenCalledTimes(1)
    expect(onCancel).not.toHaveBeenCalled()

    // 指纹弹窗关闭（App 侧解决后 open=false）：确认框回到顶层并恢复焦点。
    view.rerender(
      <>
        {hostkey(false)}
        {confirm}
      </>,
    )
    const confirmDialog = screen.getByRole('alertdialog', { name: CONFIRM_NAME })
    expect(document.activeElement).toBe(cancelButton(confirmDialog))
    expect(backdropZ(confirmDialog)).toBe(45)
    // 下层回到顶层后恢复 Tab 循环（N-03）。
    const confirmButton = within(confirmDialog).getByRole('button', { name: '删除' })
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(confirmButton)
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(cancelButton(confirmDialog))

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('下层关闭不抢顶层焦点（N-03：回焦仅在关闭层仍为顶层时）', () => {
    const onAccept = vi.fn()
    const onReject = vi.fn()
    const onConfirm = vi.fn()
    const onCancel = vi.fn()
    const confirm = (open: boolean) => (
      <ConfirmDialog
        open={open}
        title={CONFIRM_NAME}
        message="删除凭证「共用凭证」？"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />
    )
    const hostkey = (open: boolean) => (
      <HostKeyDialog
        open={open}
        promptToken="stack-prompt"
        host="测试环境"
        port={21002}
        fingerprint="SHA256:StackedFingerprint"
        onAccept={onAccept}
        onReject={onReject}
      />
    )

    const view = render(
      <>
        {confirm(true)}
        {hostkey(false)}
      </>,
    )
    view.rerender(
      <>
        {confirm(true)}
        {hostkey(true)}
      </>,
    )
    const hostkeyDialog = screen.getByRole('alertdialog', { name: HOSTKEY_NAME })
    expect(document.activeElement).toBe(cancelButton(hostkeyDialog))

    // 下层确认框关闭（open=false）时上层指纹弹窗保持顶层：焦点不得被
    // 下层回焦逻辑拉出（若误回焦会落到 body/入口，不再位于上层对话框内）。
    view.rerender(
      <>
        {confirm(false)}
        {hostkey(true)}
      </>,
    )
    expect(screen.getByRole('alertdialog', { name: HOSTKEY_NAME })).toBeTruthy()
    expect(hostkeyDialog.contains(document.activeElement)).toBe(true)
  })
})
