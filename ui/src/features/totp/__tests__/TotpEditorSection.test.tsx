//! M3 B3（M3a）TotpEditorSection 单元测试（TDD）。
//!
//! 覆盖：
//! - 新建/无 TOTP 默认折叠、切换 uri/base32、不回显 secret；
//! - `otpauth://` URI 一键解析展示非秘密元数据与弱密钥警告，错误零回显；
//! - Base32 密码框显/隐切换、默认值 sha1 / 6位 / 30s；
//! - 既有已配置 TOTP 仅显示元数据徽章（默认 keep）、弱密钥提醒、
//!   `legacy_unconfirmed` 显式警示文案、清除 TOTP 开关；
//! - 显式点击「预览验证码」才调用 `totp_preview_code`（绝不自动轮询）、
//!   `bindingWarning` 强制文案、复用 `writeClipboardText`（禁裸调 `navigator.clipboard`）、
//!   折叠/清除/关闭清空内存态验证码；
//! - 预览报错（missing/locked）显示中文提示不崩溃；无原生弹窗与「书签」文案。

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { writeClipboardText } from '../../terminal/clipboard'
import type { CredentialSummary } from '../../connections/store'
import type { TotpInput } from '../types'
import TotpEditorSection from '../TotpEditorSection'
import '../../../i18n'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('../../terminal/clipboard', () => ({
  writeClipboardText: vi.fn().mockResolvedValue(true),
}))

const invokeMock = vi.mocked(invoke)
const writeClipboardMock = vi.mocked(writeClipboardText)

function ControlledEditor(props: {
  initial?: TotpInput
  credential?: CredentialSummary | null
  bindingState?: 'shared' | 'confirmed' | 'legacy_unconfirmed' | 'missing' | null
  error?: string | null
  onChangeSpy?: (next: TotpInput) => void
  previewResetToken?: number
}) {
  const [value, setValue] = useState<TotpInput>(props.initial ?? { mode: 'keep' })
  return (
    <TotpEditorSection
      value={value}
      onChange={(next) => {
        setValue(next)
        props.onChangeSpy?.(next)
      }}
      credential={props.credential}
      bindingState={props.bindingState}
      error={props.error}
      previewResetToken={props.previewResetToken}
    />
  )
}

function makeCredWithTotp(overrides: Partial<CredentialSummary> = {}): CredentialSummary {
  return {
    id: 'cred-totp-1',
    name: 'prod-ops',
    kind: 'password',
    scope: 'host',
    owner_bookmark_id: 'bm-1',
    binding_state: 'confirmed',
    has_totp: true,
    totp_issuer: 'ProdSSH',
    totp_account: 'ops@prod',
    totp_algorithm: 'sha1',
    totp_digits: 6,
    totp_period: 30,
    totp_weak_secret: false,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  invokeMock.mockReset()
  writeClipboardMock.mockReset()
  writeClipboardMock.mockResolvedValue(true)
})

afterEach(() => {
  cleanup()
})

describe('TotpEditorSection', () => {
  it('默认折叠，新建态展开后支持 otpauth:// 解析且不回显 URI/秘密', async () => {
    const spy = vi.fn()
    const secretUri = 'otpauth://totp/Prod:ops%40prod?secret=JBSWY3DPEHPK3PXP&issuer=Prod&digits=8&period=30'
    invokeMock.mockResolvedValueOnce({
      issuer: 'Prod',
      account: 'ops@prod',
      algorithm: 'sha256',
      digits: 8,
      period: 30,
      bitLength: 80,
      weakSecretWarning: true,
    })

    render(<ControlledEditor onChangeSpy={spy} />)
    const toggle = screen.getByRole('button', { name: /两步验证（TOTP）/ })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')

    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')

    fireEvent.click(screen.getByRole('radio', { name: /otpauth:\/\/ URI/ }))
    const uriInput = screen.getByPlaceholderText('粘贴 otpauth://totp/... URI') as HTMLInputElement
    expect(uriInput.type).toBe('password')

    fireEvent.change(uriInput, { target: { value: secretUri } })
    fireEvent.click(screen.getByRole('button', { name: '解析 URI' }))

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('totp_parse_uri', { uri: secretUri })
      expect(screen.getByText(/签发方：Prod/)).toBeTruthy()
      expect(screen.getByText(/账户：ops@prod/)).toBeTruthy()
      expect(screen.getByText(/SHA256/)).toBeTruthy()
      expect(screen.getByText(/80 位/)).toBeTruthy()
      expect(screen.getByText(/密钥长度较短/)).toBeTruthy()
    })

    const lastCall = spy.mock.calls[spy.mock.calls.length - 1]?.[0] as TotpInput
    expect(lastCall).toEqual({ mode: 'uri', uri: secretUri })
    expect(document.body.textContent).not.toContain('JBSWY3DPEHPK3PXP')
  })

  it('URI 解析失败时展示本地化错误且绝不回显原始 URI', async () => {
    const rawUri = 'otpauth://hotp/Bad:user?secret=SUPERSECRETBASE32'
    invokeMock.mockRejectedValueOnce('hotp_not_supported')

    render(<ControlledEditor />)
    fireEvent.click(screen.getByRole('button', { name: /两步验证（TOTP）/ }))
    fireEvent.click(screen.getByRole('radio', { name: /otpauth:\/\/ URI/ }))
    fireEvent.change(screen.getByPlaceholderText('粘贴 otpauth://totp/... URI'), { target: { value: rawUri } })
    fireEvent.click(screen.getByRole('button', { name: '解析 URI' }))

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('HOTP')
    })
    expect(screen.getByRole('alert').textContent).not.toContain('SUPERSECRETBASE32')
  })

  it('Base32 输入默认掩码/SHA-1/6位/30s，支持显隐切换', () => {
    const spy = vi.fn()
    render(<ControlledEditor onChangeSpy={spy} />)
    fireEvent.click(screen.getByRole('button', { name: /两步验证（TOTP）/ }))
    fireEvent.click(screen.getByRole('radio', { name: /Base32 密钥/ }))

    const secretInput = screen.getByPlaceholderText('例如 JBSWY3DPEHPK3PXP') as HTMLInputElement
    expect(secretInput.type).toBe('password')

    fireEvent.click(screen.getByRole('button', { name: '显示密钥' }))
    expect(secretInput.type).toBe('text')
    fireEvent.click(screen.getByRole('button', { name: '隐藏密钥' }))
    expect(secretInput.type).toBe('password')

    expect((screen.getByLabelText('哈希算法') as HTMLSelectElement).value).toBe('sha1')
    expect((screen.getByLabelText('位数') as HTMLSelectElement).value).toBe('6')
    expect((screen.getByLabelText('周期（秒）') as HTMLInputElement).value).toBe('30')

    fireEvent.change(secretInput, { target: { value: 'JBSWY3DPEHPK3PXP' } })
    fireEvent.change(screen.getByLabelText('周期（秒）'), { target: { value: '60' } })

    const lastCall = spy.mock.calls[spy.mock.calls.length - 1]?.[0] as TotpInput
    expect(lastCall).toMatchObject({
      mode: 'base32',
      secretB32: 'JBSWY3DPEHPK3PXP',
      algorithm: 'sha1',
      digits: 6,
      period: 60,
    })
  })

  it('既有已配置 TOTP 显示元数据与弱密钥提醒、绝不自动调预览、支持显式预览/bindingWarning/writeClipboardText 复制/折叠清空', async () => {
    const cred = makeCredWithTotp({ totp_weak_secret: true })
    invokeMock.mockResolvedValueOnce({
      code: '123456',
      remainingSeconds: 18,
      period: 30,
      algorithm: 'sha1',
      digits: 6,
      bindingWarning: true,
    })

    const spy = vi.fn()
    render(<ControlledEditor credential={cred} bindingState="legacy_unconfirmed" onChangeSpy={spy} />)
    const toggle = screen.getByRole('button', { name: /两步验证（TOTP）/ })
    expect(toggle.textContent).toContain('TOTP 6位/30s')
    expect(toggle.textContent).toContain('弱密钥')
    expect(invokeMock).not.toHaveBeenCalled()

    fireEvent.click(toggle)
    expect(screen.getByText(/已配置 TOTP（留空保持不变）/)).toBeTruthy()
    expect(screen.getByText(/签发方：ProdSSH/)).toBeTruthy()
    expect(screen.getByText(/账户：ops@prod/)).toBeTruthy()
    expect(screen.getByText(/密钥长度较短/)).toBeTruthy()
    expect(screen.getByText('目标绑定尚未确认，远端自动填充已禁用')).toBeTruthy()
    expect(invokeMock).not.toHaveBeenCalled()

    // 显式点击预览
    fireEvent.click(screen.getByRole('button', { name: '预览验证码' }))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledTimes(1)
      expect(invokeMock).toHaveBeenCalledWith('totp_preview_code', { id: 'cred-totp-1' })
      expect(screen.getByTestId('totp-preview-code').textContent).toBe('123456')
    })
    expect(screen.getByText(/剩余 18s \/ 30s/)).toBeTruthy()
    expect(screen.getAllByText('目标绑定尚未确认，远端自动填充已禁用').length).toBeGreaterThanOrEqual(1)

    // 复制复用 writeClipboardText，绝不裸调 navigator.clipboard
    const navClipSpy = vi.fn()
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: navClipSpy },
      configurable: true,
    })
    fireEvent.click(screen.getByRole('button', { name: '复制验证码' }))
    await waitFor(() => {
      expect(writeClipboardMock).toHaveBeenCalledWith('123456', { sensitive: true })
      expect(screen.getByText('已复制')).toBeTruthy()
    })
    expect(navClipSpy).not.toHaveBeenCalled()

    // 折叠后立即清空预览验证码内存态
    fireEvent.click(toggle)
    expect(screen.queryByTestId('totp-preview-code')).toBeNull()
    fireEvent.click(toggle)
    expect(screen.queryByTestId('totp-preview-code')).toBeNull()

    // 清除 TOTP 开关
    fireEvent.click(screen.getByRole('checkbox', { name: '清除 TOTP' }))
    expect(spy).toHaveBeenLastCalledWith({ mode: 'clear' })
    expect(document.body.textContent).not.toContain('书签')
  })

  it('预览失败（missing / 未解锁）展示中文错误不崩溃', async () => {
    const cred = makeCredWithTotp({ binding_state: 'missing' })
    invokeMock.mockRejectedValueOnce('credential_binding_missing: record missing')

    render(<ControlledEditor credential={cred} bindingState="missing" />)
    fireEvent.click(screen.getByRole('button', { name: /两步验证（TOTP）/ }))
    fireEvent.click(screen.getByRole('button', { name: '预览验证码' }))

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('目标绑定缺失')
    })
  })

  it('previewResetToken 变化（如凭证库锁定）立即清空预览验证码', async () => {
    const cred = makeCredWithTotp()
    invokeMock.mockResolvedValueOnce({
      code: '654321',
      remainingSeconds: 22,
      period: 30,
      algorithm: 'sha1',
      digits: 6,
      bindingWarning: false,
    })

    const { rerender } = render(<ControlledEditor credential={cred} previewResetToken={0} />)
    fireEvent.click(screen.getByRole('button', { name: /两步验证（TOTP）/ }))
    fireEvent.click(screen.getByRole('button', { name: '预览验证码' }))

    await waitFor(() => {
      expect(screen.getByTestId('totp-preview-code').textContent).toBe('654321')
    })

    rerender(<ControlledEditor credential={cred} previewResetToken={1} />)
    expect(screen.queryByTestId('totp-preview-code')).toBeNull()
  })

  it('I1：延迟 resolve 凭证 A 的预览码在切换到凭证 B 后不得串显', async () => {
    const credA = makeCredWithTotp({ id: 'cred-A' })
    const credB = makeCredWithTotp({ id: 'cred-B' })
    let resolveA!: (value: unknown) => void
    invokeMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveA = resolve
      }),
    )

    const { rerender } = render(<ControlledEditor credential={credA} />)
    fireEvent.click(screen.getByRole('button', { name: /两步验证（TOTP）/ }))
    fireEvent.click(screen.getByRole('button', { name: '预览验证码' }))

    // 在凭证 A 的请求尚未返回时切换到凭证 B
    rerender(<ControlledEditor credential={credB} />)
    resolveA({
      code: '111111',
      remainingSeconds: 20,
      period: 30,
      algorithm: 'sha1',
      digits: 6,
      bindingWarning: false,
    })

    // 等待 microtask 刷完，断言绝不出现凭证 A 的验证码
    await Promise.resolve()
    await Promise.resolve()
    expect(screen.queryByTestId('totp-preview-code')).toBeNull()
  })

  it('I1：延迟 resolve totp_parse_uri 后修改 URI / 折叠 / 切模式，旧结果不覆盖且不卡死「解析中…」', async () => {
    let resolveParse!: (value: unknown) => void
    invokeMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveParse = resolve
      }),
    )

    render(<ControlledEditor />)
    const toggle = screen.getByRole('button', { name: /两步验证（TOTP）/ })
    fireEvent.click(toggle)
    fireEvent.click(screen.getByRole('radio', { name: /otpauth:\/\/ URI/ }))
    const uriInput = screen.getByPlaceholderText('粘贴 otpauth://totp/... URI')
    fireEvent.change(uriInput, { target: { value: 'otpauth://totp/Old:a?secret=JBSWY3DPEHPK3PXP' } })
    fireEvent.click(screen.getByRole('button', { name: '解析 URI' }))
    expect((screen.getByRole('button', { name: '解析中…' }) as HTMLButtonElement).disabled).toBe(true)

    // 修改 URI → 立即作废在途请求并解除「解析中…」
    fireEvent.change(uriInput, { target: { value: 'otpauth://totp/New:b?secret=JBSWY3DPEHPK3PXP' } })
    const parseBtn = screen.getByRole('button', { name: '解析 URI' }) as HTMLButtonElement
    expect(parseBtn.disabled).toBe(false)

    // 旧请求随后 resolve，不得写入旧元数据
    resolveParse({
      issuer: 'Old',
      account: 'a',
      algorithm: 'sha1',
      digits: 6,
      period: 30,
      bitLength: 80,
      weakSecretWarning: false,
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(screen.queryByTestId('totp-parsed-meta')).toBeNull()
    expect(screen.queryByText(/签发方：Old/)).toBeNull()
  })

  it('I2：清空 period 输入时不向受控 input 传入 NaN', () => {
    const consoleErr = vi.spyOn(console, 'error').mockImplementation(() => {})
    render(<ControlledEditor />)
    fireEvent.click(screen.getByRole('button', { name: /两步验证（TOTP）/ }))
    fireEvent.click(screen.getByRole('radio', { name: /Base32 密钥/ }))

    const periodInput = screen.getByLabelText('周期（秒）') as HTMLInputElement
    fireEvent.change(periodInput, { target: { value: '' } })
    expect(periodInput.value).toBe('')
    expect(periodInput.getAttribute('value')).not.toBe('NaN')

    const nanWarnings = consoleErr.mock.calls.filter((args) =>
      String(args[0]).toLowerCase().includes('nan'),
    )
    expect(nanWarnings).toHaveLength(0)
    consoleErr.mockRestore()
  })
})
