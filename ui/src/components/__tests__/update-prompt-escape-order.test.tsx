//! N-08 回归：更新提示先于 alertdialog 打开时，alertdialog 的 Esc 监听不得
//! 因提示层已存在而缺席。
//!
//! - 更新提示先开 → 确认框/指纹/冲突框后开：提示期间 Esc 只关提示，不误关
//!   背景对话框；提示关闭后 Esc 自动恢复，关闭对话框。
//! - 对话框先开 → 更新提示后开：提示期间 Esc 仍只关提示；关闭提示后 Esc
//!   继续作用于对话框（监听始终注册，按键时判断提示层）。

import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import ConfirmDialog from '../ConfirmDialog'
import HostKeyDialog from '../HostKeyDialog'
import ConflictDialog from '../../features/sftp/ConflictDialog'
import UpdateDialog from '../../features/update/UpdateDialog'
import { useUpdateStore } from '../../features/update/updateStore'
import '../../i18n'

/** 打开可 Esc 关闭的更新提示（available 态）。 */
function showUpdatePrompt(): void {
  act(() => {
    useUpdateStore.setState({
      phase: 'available',
      info: {
        version: '1.4.0',
        notes: null,
        date: null,
        download: async () => {},
        install: async () => {},
        close: async () => {},
      },
      progress: null,
      error: null,
      lastCheckedAt: null,
      lastResult: null,
      manual: true,
      promptOpen: true,
    })
  })
}

function resetUpdateStore(): void {
  act(() => {
    useUpdateStore.setState(useUpdateStore.getInitialState(), true)
  })
}

afterEach(() => {
  cleanup()
  resetUpdateStore()
})

/** 入口按钮 + 受控对话框（对话框在提示已打开后由按钮触发打开）。 */
function ConfirmHarness({
  onCancel,
  onConfirm,
}: {
  onCancel: () => void
  onConfirm: () => void
}) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        打开确认
      </button>
      <ConfirmDialog
        open={open}
        title="删除确认"
        message="删除书签「web-01」？"
        onCancel={() => {
          onCancel()
          setOpen(false)
        }}
        onConfirm={onConfirm}
      />
    </>
  )
}

function HostKeyHarness({ onReject }: { onReject: () => void }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        打开指纹
      </button>
      <HostKeyDialog
        open={open}
        promptToken="n08-prompt"
        host="测试环境"
        port={21002}
        fingerprint="SHA256:PromptFirstFingerprint"
        onAccept={() => {}}
        onReject={() => {
          onReject()
          setOpen(false)
        }}
      />
    </>
  )
}

function ConflictHarness({
  onResolve,
}: {
  onResolve: (strategy: 'skip' | 'overwrite' | 'rename') => void
}) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        打开冲突
      </button>
      <ConflictDialog
        open={open}
        targetPath="/srv/report.txt"
        renameCandidate="report (1).txt"
        armWindowMs={0}
        onResolve={(strategy) => {
          onResolve(strategy)
          setOpen(false)
        }}
      />
    </>
  )
}

describe('更新提示先开、alertdialog 后开（N-08）', () => {
  it('确认框：提示期间 Esc 只关提示；提示关闭后 Esc 关闭确认框', async () => {
    const onCancel = vi.fn()
    const onConfirm = vi.fn()
    render(
      <>
        <UpdateDialog />
        <ConfirmHarness onCancel={onCancel} onConfirm={onConfirm} />
      </>,
    )
    showUpdatePrompt()
    await screen.findByRole('dialog', { name: '软件更新' })

    // 提示已打开后确认框才出现（模拟异步业务流程）。
    fireEvent.click(screen.getByRole('button', { name: '打开确认' }))
    expect(screen.getByRole('alertdialog', { name: '删除确认' })).toBeTruthy()

    // 提示打开期间：Esc 不关闭背景确认框。
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onCancel).not.toHaveBeenCalled()
    expect(onConfirm).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '软件更新' })).toBeNull(),
    )
    expect(screen.getByRole('alertdialog', { name: '删除确认' })).toBeTruthy()

    // 提示关闭后：始终注册的 Esc 监听恢复生效。
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('指纹确认：提示期间 Esc 不拒绝；提示关闭后 Esc 拒绝并关闭', async () => {
    const onReject = vi.fn()
    render(
      <>
        <UpdateDialog />
        <HostKeyHarness onReject={onReject} />
      </>,
    )
    showUpdatePrompt()
    await screen.findByRole('dialog', { name: '软件更新' })
    fireEvent.click(screen.getByRole('button', { name: '打开指纹' }))
    expect(
      screen.getByRole('alertdialog', { name: '首次连接 · 主机指纹确认' }),
    ).toBeTruthy()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onReject).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '软件更新' })).toBeNull(),
    )
    expect(
      screen.getByRole('alertdialog', { name: '首次连接 · 主机指纹确认' }),
    ).toBeTruthy()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onReject).toHaveBeenCalledTimes(1)
  })

  it('冲突处理：提示期间 Esc 不按跳过；提示关闭后 Esc 按跳过', async () => {
    const onResolve = vi.fn()
    render(
      <>
        <UpdateDialog />
        <ConflictHarness onResolve={onResolve} />
      </>,
    )
    showUpdatePrompt()
    await screen.findByRole('dialog', { name: '软件更新' })
    fireEvent.click(screen.getByRole('button', { name: '打开冲突' }))
    expect(screen.getByRole('alertdialog', { name: '目标已存在' })).toBeTruthy()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onResolve).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '软件更新' })).toBeNull(),
    )
    expect(screen.getByRole('alertdialog', { name: '目标已存在' })).toBeTruthy()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onResolve).toHaveBeenCalledTimes(1)
    expect(onResolve).toHaveBeenCalledWith('skip')
  })
})

describe('alertdialog 先开、更新提示后开（N-08 反向顺序）', () => {
  it('提示期间 Esc 只关提示；提示关闭后 Esc 关闭确认框', async () => {
    const onCancel = vi.fn()
    const onConfirm = vi.fn()
    render(
      <>
        <UpdateDialog />
        <ConfirmHarness onCancel={onCancel} onConfirm={onConfirm} />
      </>,
    )
    fireEvent.click(screen.getByRole('button', { name: '打开确认' }))
    expect(screen.getByRole('alertdialog', { name: '删除确认' })).toBeTruthy()

    showUpdatePrompt()
    await screen.findByRole('dialog', { name: '软件更新' })

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onCancel).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '软件更新' })).toBeNull(),
    )
    expect(screen.getByRole('alertdialog', { name: '删除确认' })).toBeTruthy()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onCancel).toHaveBeenCalledTimes(1)
  })
})
