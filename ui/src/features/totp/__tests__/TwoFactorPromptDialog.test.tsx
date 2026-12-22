//! M3 B3（M3a）TwoFactorPromptDialog 单元测试（TDD）。
//!
//! 覆盖：
//! - `role="alertdialog"`, `aria-modal="true"`, `aria-labelledby` 语义；
//! - 多 prompt 渲染、`echo: false` → password、`echo: true` → text；
//! - 纯文本渲染防 XSS（无 dangerouslySetInnerHTML）；
//! - `autoAttemptFailed` 提示文案；
//! - `useSavedTotpIndex` 快捷按钮提交（槽位填 "" 且传索引）；
//! - IME `isComposing` Enter 守卫；
//! - `Escape` 取消并让出 `UpdateDialog` (z=55) 与上层 `[role="alertdialog"]`；
//! - 倒计时递减与防重入。

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useUpdateStore } from '../../update/updateStore'
import ConfirmDialog from '../../../components/ConfirmDialog'
import type { TwoFactorPromptPayload } from '../types'
import TwoFactorPromptDialog from '../TwoFactorPromptDialog'
import '../../../i18n'

function makePayload(overrides: Partial<TwoFactorPromptPayload> = {}): TwoFactorPromptPayload {
  return {
    token: 'tok-1',
    challengeId: 10,
    host: '10.0.0.8',
    port: 2222,
    name: 'Server <b>Name</b>',
    instructions: 'Please enter <img src=x onerror=alert(1)> code',
    prompts: [
      { index: 0, prompt: 'Password:', echo: false, kind: 'password' },
      { index: 1, prompt: 'Verification code:', echo: true, kind: 'otp' },
    ],
    hasSavedTotp: false,
    allowSavedTotpSlots: [],
    autoAttemptFailed: false,
    timeoutSecs: 120,
    ...overrides,
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  cleanup()
  act(() => {
    useUpdateStore.setState(useUpdateStore.getInitialState(), true)
  })
  vi.useRealTimers()
})

describe('TwoFactorPromptDialog', () => {
  it('渲染纯文本防 XSS、echo 掩码区分与多 prompt 提交', () => {
    const onSubmit = vi.fn()
    const onCancel = vi.fn()
    render(<TwoFactorPromptDialog open payload={makePayload()} onSubmit={onSubmit} onCancel={onCancel} />)

    const dialog = screen.getByRole('alertdialog')
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    const labelId = dialog.getAttribute('aria-labelledby')
    expect(labelId).toBeTruthy()
    expect(document.getElementById(labelId!)?.textContent).toBe('两步验证（2FA）')

    // 纯文本防 XSS
    expect(dialog.querySelector('b')).toBeNull()
    expect(dialog.querySelector('img')).toBeNull()
    expect(dialog.textContent).toContain('Server <b>Name</b>')
    expect(dialog.textContent).toContain('<img src=x onerror=alert(1)>')
    expect(dialog.textContent).toContain('10.0.0.8:2222')

    const pwd = screen.getByLabelText('Password:') as HTMLInputElement
    const otp = screen.getByLabelText('Verification code:') as HTMLInputElement
    expect(pwd.type).toBe('password')
    expect(otp.type).toBe('text')
    expect(otp.getAttribute('autocomplete')).toBe('one-time-code')

    fireEvent.change(pwd, { target: { value: 'pw123' } })
    fireEvent.change(otp, { target: { value: '654321' } })

    const submitBtn = screen.getByRole('button', { name: '提交' })
    fireEvent.mouseDown(submitBtn)
    fireEvent.click(submitBtn)
    // 防重入：第二次点击不重复触发
    fireEvent.mouseDown(submitBtn)
    fireEvent.click(submitBtn)

    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(onSubmit).toHaveBeenCalledWith(['pw123', '654321'], null)
  })

  it('autoAttemptFailed 展示提醒，允许的 OTP 槽位展示「使用已保存 TOTP」', () => {
    const onSubmit = vi.fn()
    render(
      <TwoFactorPromptDialog
        open
        payload={makePayload({
          hasSavedTotp: true,
          allowSavedTotpSlots: [1],
          autoAttemptFailed: true,
        })}
        onSubmit={onSubmit}
        onCancel={vi.fn()}
      />,
    )

    expect(screen.getByText('已保存的验证码验证未通过，请手动输入')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Password:'), { target: { value: 'pw' } })
    fireEvent.change(screen.getByLabelText('Verification code:'), { target: { value: 'ignored' } })

    const savedBtn = screen.getByRole('button', { name: '使用已保存 TOTP' })
    fireEvent.mouseDown(savedBtn)
    fireEvent.click(savedBtn)

    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(onSubmit).toHaveBeenCalledWith(['pw', ''], 1)
  })

  it('IME isComposing 期间按 Enter 不误提交', () => {
    const onSubmit = vi.fn()
    render(
      <TwoFactorPromptDialog
        open
        payload={makePayload({
          prompts: [{ index: 0, prompt: 'OTP:', echo: true, kind: 'otp' }],
        })}
        onSubmit={onSubmit}
        onCancel={vi.fn()}
      />,
    )

    const input = screen.getByLabelText('OTP:')
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    expect(onSubmit).not.toHaveBeenCalled()

    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('Escape 取消；UpdateDialog 打开与上层 alertdialog 打开时均让出 Escape', () => {
    const onCancel = vi.fn()
    const view = render(
      <TwoFactorPromptDialog open payload={makePayload()} onSubmit={vi.fn()} onCancel={onCancel} />,
    )

    // UpdateDialog 打开（DOM 存在 .update-dialog）→ 让出
    view.rerender(
      <>
        <TwoFactorPromptDialog open payload={makePayload()} onSubmit={vi.fn()} onCancel={onCancel} />
        <div className="update-dialog" />
      </>,
    )
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onCancel).not.toHaveBeenCalled()

    // UpdateDialog 关闭，上层 ConfirmDialog 打开 → 让出
    const confirmCancel = vi.fn()
    view.rerender(
      <>
        <TwoFactorPromptDialog open payload={makePayload()} onSubmit={vi.fn()} onCancel={onCancel} />
        <ConfirmDialog open title="Confirm" message="Top" onConfirm={vi.fn()} onCancel={confirmCancel} />
      </>,
    )
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(confirmCancel).toHaveBeenCalledTimes(1)
    expect(onCancel).not.toHaveBeenCalled()

    // 关闭上层 ConfirmDialog → 恢复 Escape 取消
    view.rerender(
      <>
        <TwoFactorPromptDialog open payload={makePayload()} onSubmit={vi.fn()} onCancel={onCancel} />
        <ConfirmDialog open={false} title="Confirm" message="Top" onConfirm={vi.fn()} onCancel={confirmCancel} />
      </>,
    )
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('倒计时按秒递减并在新挑战到达时复位输入与提交锁', () => {
    const onSubmit = vi.fn()
    const { rerender } = render(
      <TwoFactorPromptDialog
        open
        payload={makePayload({ challengeId: 1, timeoutSecs: 10 })}
        onSubmit={onSubmit}
        onCancel={vi.fn()}
      />,
    )

    expect(screen.getByText('剩余 10 秒')).toBeTruthy()
    act(() => {
      vi.advanceTimersByTime(3000)
    })
    expect(screen.getByText('剩余 7 秒')).toBeTruthy()

    const submitBtn = screen.getByRole('button', { name: '提交' })
    fireEvent.mouseDown(submitBtn)
    fireEvent.click(submitBtn)
    expect(onSubmit).toHaveBeenCalledTimes(1)

    // 新 challengeId 到达：重置倒计时与提交锁
    rerender(
      <TwoFactorPromptDialog
        open
        payload={makePayload({ challengeId: 2, timeoutSecs: 120 })}
        onSubmit={onSubmit}
        onCancel={vi.fn()}
      />,
    )
    expect(screen.getByText('剩余 120 秒')).toBeTruthy()
    const submitBtn2 = screen.getByRole('button', { name: '提交' })
    fireEvent.mouseDown(submitBtn2)
    fireEvent.click(submitBtn2)
    expect(onSubmit).toHaveBeenCalledTimes(2)
  })

  it('M1：倒计时归零时禁用输入、「使用已保存 TOTP」与「提交」，保持「取消」可用', () => {
    const onCancel = vi.fn()
    render(
      <TwoFactorPromptDialog
        open
        payload={makePayload({
          hasSavedTotp: true,
          allowSavedTotpSlots: [1],
          timeoutSecs: 2,
        })}
        onSubmit={vi.fn()}
        onCancel={onCancel}
      />,
    )

    act(() => {
      vi.advanceTimersByTime(2000)
    })

    expect(screen.getByText('等待已超时')).toBeTruthy()
    expect((screen.getByLabelText('Password:') as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByLabelText('Verification code:') as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: '使用已保存 TOTP' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: '提交' }) as HTMLButtonElement).disabled).toBe(true)

    const cancelBtn = screen.getByRole('button', { name: '取消' }) as HTMLButtonElement
    expect(cancelBtn.disabled).toBe(false)
    fireEvent.mouseDown(cancelBtn)
    fireEvent.click(cancelBtn)
    expect(onCancel).toHaveBeenCalledTimes(1)
  })
})
