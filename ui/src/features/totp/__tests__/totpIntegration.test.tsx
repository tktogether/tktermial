//! M3 B3（M3a）集成回归测试（TDD）：
//! - C5 #1：`ConnectionForm` 编辑既有 host-owned 凭证且 `totpInput.mode !== 'keep'` 时禁用「测试连接」；
//! - C5 #2：`authMode === 'existing'` / `'none'` 绝不渲染可编辑 `TotpEditorSection`；`existing` 显示只读 TOTP 徽章引导去凭证库；
//! - C5 #3：`save.ts` 将 `totp` 放入同一 `updatePayload`；D5 改目标+改 TOTP 取消确认不调用 `updateCredential`；
//! - `ConnectionTestResult.twoFactorRequired` 渲染引导文案；
//! - `session.ts` 3 个新 FailureCode 映射 + `session://2fa/{token}` 监听与清理；
//! - `App.tsx`：收到 `session://2fa/{token}` 弹出对话框、关闭页签立即调 `session_two_factor_respond` 取消、凭证库行显示 TOTP 与弱密钥徽章。

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getVersion } from '@tauri-apps/api/app'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { downloadDir } from '@tauri-apps/api/path'
import App from '../../../App'
import ConnectionForm from '../../connections/ConnectionForm'
import CredentialForm from '../../connections/CredentialForm'
import { persistBookmark } from '../../connections/save'
import { addCredential, updateCredential, type Bookmark, type CredentialSummary } from '../../connections/store'
import { failureFromCommandError, failureSummary, openSession } from '../../terminal/session'
import { useWorkspace } from '../../../stores/workspace'
import i18n from '../../../i18n'
import '../../../i18n'

vi.mock('@tauri-apps/api/app', () => ({ getVersion: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
vi.mock('@tauri-apps/api/path', () => ({
  downloadDir: vi.fn(),
  homeDir: vi.fn().mockResolvedValue('/home/user'),
}))
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    options: Record<string, unknown> = {}
    loadAddon = vi.fn()
    open = vi.fn()
    write = vi.fn()
    onData = vi.fn().mockReturnValue({ dispose: vi.fn() })
    onResize = vi.fn().mockReturnValue({ dispose: vi.fn() })
    attachCustomKeyEventHandler = vi.fn()
    hasSelection = vi.fn().mockReturnValue(false)
    getSelection = vi.fn().mockReturnValue('')
    clearSelection = vi.fn()
    dispose = vi.fn()
  },
}))
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit = vi.fn()
    dispose = vi.fn()
  },
}))
vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class {
    onContextLoss = vi.fn()
    dispose = vi.fn()
  },
}))

const invokeMock = vi.mocked(invoke)
const listenMock = vi.mocked(listen)
const getVersionMock = vi.mocked(getVersion)
const downloadDirMock = vi.mocked(downloadDir)

function makeBookmark(overrides: Partial<Bookmark> = {}): Bookmark {
  return {
    id: 'bm-1',
    name: 'prod-01',
    group_id: null,
    host: '10.0.0.8',
    port: 22,
    username: 'ops',
    credential_id: 'owned-1',
    color: null,
    favorite: false,
    last_connected_at: null,
    tunnels: [],
    ...overrides,
  }
}

function makeHostCred(overrides: Partial<CredentialSummary> = {}): CredentialSummary {
  return {
    id: 'owned-1',
    name: 'prod-01',
    kind: 'password',
    scope: 'host',
    owner_bookmark_id: 'bm-1',
    binding_state: 'confirmed',
    bound_target: { host: '10.0.0.8', port: 22, username: 'ops' },
    has_totp: true,
    totp_issuer: 'ProdSSH',
    totp_account: 'ops',
    totp_algorithm: 'sha1',
    totp_digits: 6,
    totp_period: 30,
    totp_weak_secret: false,
    ...overrides,
  }
}

function makeSharedCred(overrides: Partial<CredentialSummary> = {}): CredentialSummary {
  return {
    id: 'shared-1',
    name: 'shared-key',
    kind: 'password',
    scope: 'shared',
    has_totp: true,
    totp_issuer: 'Corp',
    totp_account: 'team',
    totp_algorithm: 'sha1',
    totp_digits: 6,
    totp_period: 30,
    totp_weak_secret: true,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  useWorkspace.setState({ tabs: [], activeTabId: null })
  getVersionMock.mockResolvedValue('0.1.0')
  downloadDirMock.mockResolvedValue('C:\\Downloads')
  listenMock.mockResolvedValue(() => {})
})

afterEach(() => {
  cleanup()
})

describe('C5 #1 & #2: ConnectionForm TOTP 门控与 twoFactorRequired', () => {
  it('编辑既有 host-owned 凭证且修改 TOTP 时禁用「测试连接」', () => {
    render(
      <ConnectionForm
        bookmark={makeBookmark()}
        groups={[]}
        credentials={[makeHostCred()]}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
    )

    const testBtn = screen.getByRole('button', { name: '测试连接' }) as HTMLButtonElement
    expect(testBtn.disabled).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: /两步验证（TOTP）/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: '清除 TOTP' }))

    expect(testBtn.disabled).toBe(true)
    expect(screen.getByText(/已修改两步验证（TOTP）设置/)).toBeTruthy()
  })

  it('authMode 为 existing 或 none 时绝不渲染可编辑 TotpEditorSection；existing 显示只读徽章引导去凭证库', () => {
    const shared = makeSharedCred()
    render(
      <ConnectionForm
        bookmark={makeBookmark({ credential_id: shared.id })}
        groups={[]}
        credentials={[shared]}
        credentialUsage={{ [shared.id]: 2 }}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
    )

    expect(screen.queryByRole('button', { name: /两步验证（TOTP）/ })).toBeNull()
    expect(screen.getByText('TOTP 6位/30s')).toBeTruthy()
    expect(screen.getByText('弱密钥')).toBeTruthy()
    expect(screen.getByText(/共享凭证的两步验证设置请在凭证库中编辑/)).toBeTruthy()

    // 切到暂不配置凭证（none）也不渲染
    fireEvent.click(screen.getByRole('radio', { name: '暂不配置凭证' }))
    expect(screen.queryByRole('button', { name: /两步验证（TOTP）/ })).toBeNull()
  })

  it('connection_test 返回 twoFactorRequired=true 时展示引导文案', async () => {
    invokeMock.mockResolvedValueOnce({
      ok: false,
      elapsed_ms: 120,
      error: 'ssh two-factor authentication required',
      hostKey: { state: 'matched' },
      twoFactorRequired: true,
    })

    render(
      <ConnectionForm
        bookmark={makeBookmark()}
        groups={[]}
        credentials={[makeHostCred({ has_totp: false })]}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '测试连接' }))
    await waitFor(() => {
      expect(screen.getByText(/服务器要求两步验证（2FA），连接测试不弹出交互输入/)).toBeTruthy()
    })
  })
})

describe('C5 #3 & D5: save.ts / store.ts TOTP 透传与确认取消保护', () => {
  it('store.ts 透传 addCredential / updateCredential 的 totp（keep/clear 按契约省略）', async () => {
    invokeMock.mockResolvedValue('cred-new')
    await addCredential({
      name: 'n1',
      kind: { Password: { secret: 'pw' } },
      totp: { mode: 'keep' },
    })
    expect(invokeMock).toHaveBeenLastCalledWith('credentials_add', {
      credential: { name: 'n1', kind: { Password: { secret: 'pw' } } },
    })

    await addCredential({
      name: 'n2',
      kind: { Password: { secret: 'pw' } },
      totp: { mode: 'uri', uri: 'otpauth://totp/a:b?secret=JBSWY3DPEHPK3PXP' },
    })
    expect(invokeMock).toHaveBeenLastCalledWith('credentials_add', {
      credential: {
        name: 'n2',
        kind: { Password: { secret: 'pw' } },
        totp: { mode: 'uri', uri: 'otpauth://totp/a:b?secret=JBSWY3DPEHPK3PXP' },
      },
    })

    invokeMock.mockResolvedValue(undefined)
    await updateCredential({ id: 'c1', name: 'n1', totp: { mode: 'clear' } })
    expect(invokeMock).toHaveBeenLastCalledWith('credentials_update', {
      id: 'c1',
      name: 'n1',
      kind: null,
      clearKeyPassphrase: false,
      totp: { mode: 'clear' },
    })
  })

  it('D5：改目标且同时清除/修改 TOTP 时，确认取消绝不调用 updateCredential', async () => {
    const updateCredentialSpy = vi.fn().mockResolvedValue(undefined)
    const upsertConfirmed = vi.fn().mockRejectedValue(new Error('target_confirmation_cancelled: cancelled'))

    await expect(
      persistBookmark(
        {
          id: 'bm-1',
          name: 'prod-01',
          host: '10.0.0.99', // 改了目标
          port: 22,
          username: 'ops',
          groupId: null,
          auth: { type: 'password', secret: '' },
          targetCredentialId: 'owned-1',
          totp: { mode: 'clear' },
        },
        {
          bookmarks: [makeBookmark()],
          credentials: [makeHostCred()],
          addCredential: vi.fn(),
          updateCredential: updateCredentialSpy,
          upsertBookmark: vi.fn(),
          upsertBookmarkConfirmedTarget: upsertConfirmed,
          deleteCredential: vi.fn(),
          deleteOwnedCredentialForBookmark: vi.fn(),
          rollbackCleanupFailedMessage: (r) => r,
          orphanCleanupFailedMessage: (r) => r,
          ownerConflictMessage: () => 'conflict',
          cleanupFailedMessage: (r) => r,
        },
      ),
    ).rejects.toThrow('target_confirmation_cancelled')

    expect(upsertConfirmed).toHaveBeenCalledTimes(1)
    expect(updateCredentialSpy).not.toHaveBeenCalled()
  })
})

describe('session.ts: FailureCode 与 session://2fa/{token} 监听', () => {
  it('3 个新 FailureCode 正确映射并有中文文案', () => {
    const t = (key: string) => i18n.t(key)
    const req = failureFromCommandError('ssh two-factor authentication required')
    expect(req.code).toBe('two_factor_required')
    expect(failureSummary(t, req)).toBe('服务器要求两步验证')

    const cancelled = failureFromCommandError('ssh two-factor authentication cancelled')
    expect(cancelled.code).toBe('two_factor_cancelled')
    expect(failureSummary(t, cancelled)).toBe('已取消两步验证')

    const timeout = failureFromCommandError('ssh two-factor authentication timed out')
    expect(timeout.code).toBe('two_factor_timeout')
    expect(failureSummary(t, timeout)).toBe('两步验证已超时，连接已中止')
  })

  it('openSession 在 session_open 前注册 session://2fa/{token} 并在结束时清理', async () => {
    const unlisten2fa = vi.fn()
    let handler: ((e: { payload: unknown }) => void) | undefined
    listenMock.mockImplementation(async (eventName, cb) => {
      if (eventName.startsWith('session://2fa/')) {
        handler = cb as (e: { payload: unknown }) => void
        return unlisten2fa
      }
      return () => {}
    })
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === 'session_open') {
        expect(handler).toBeDefined()
        return 42
      }
      return undefined
    })

    const onTwoFactor = vi.fn()
    const id = await openSession({ Ssh: { bookmark_id: 'bm-1' } }, undefined, undefined, onTwoFactor)
    expect(id).toBe('42')
    expect(unlisten2fa).toHaveBeenCalledTimes(1)
  })
})

describe('C5 #4: App.tsx 交互式 2FA 弹窗、关页签主动取消与凭证库徽章', () => {
  it('收到 session://2fa/{token} 弹出 TwoFactorPromptDialog，关闭页签立即发 responses=null 取消；凭证库行显示 TOTP 与弱密钥徽章', async () => {
    const bm = makeBookmark({ id: 'bm-1', name: 'prod-2fa', credential_id: 'shared-1' })
    const shared = makeSharedCred()
    let twoFactorHandler: ((e: { payload: unknown }) => void) | null = null
    let twoFactorToken = ''
    let resolveOpen!: (id: number) => void
    const openPromise = new Promise<number>((resolve) => {
      resolveOpen = resolve
    })

    listenMock.mockImplementation(async (eventName, cb) => {
      if (eventName.startsWith('session://2fa/')) {
        twoFactorToken = eventName.slice('session://2fa/'.length)
        twoFactorHandler = cb as (e: { payload: unknown }) => void
      }
      return () => {}
    })

    invokeMock.mockImplementation(async (cmd) => {
      switch (cmd) {
        case 'vault_status':
          return { status: 'unlocked', key_source: 'passphrase' }
        case 'bookmarks_recovery_notice':
          return null
        case 'bookmarks_list':
          return [bm]
        case 'groups_list':
          return []
        case 'credentials_list':
          return [shared]
        case 'known_hosts_list':
          return []
        case 'shell_probe':
          return 'pwsh'
        case 'session_open':
          return openPromise
        case 'session_two_factor_respond':
          return undefined
        default:
          return undefined
      }
    })

    render(<App />)

    // 1. 先检查凭证库行显示 TOTP 徽章与弱密钥徽章
    await waitFor(() => {
      expect(screen.getAllByText('prod-2fa').length).toBeGreaterThan(0)
    })
    fireEvent.click(screen.getByTestId('credentials-open'))
    await waitFor(() => {
      const dialog = screen.getByRole('dialog', { name: '凭证库' })
      expect(within(dialog).getByText('TOTP 6位/30s')).toBeTruthy()
      expect(within(dialog).getByText('弱密钥')).toBeTruthy()
    })
    fireEvent.keyDown(window, { key: 'Escape' })

    // 2. 发起连接（打开页签并等待 session_open）
    const row = screen.getByRole('row', { name: /prod-2fa/ })
    fireEvent.click(within(row).getByRole('button', { name: '连接' }))

    await waitFor(() => {
      expect(twoFactorHandler).not.toBeNull()
    })

    // 模拟后端发出 session://2fa/{token}
    act(() => {
      twoFactorHandler!({
        payload: {
          token: twoFactorToken,
          challengeId: 77,
          host: '10.0.0.8',
          port: 22,
          name: '2FA',
          instructions: 'Enter OTP',
          prompts: [{ index: 0, prompt: 'Code:', echo: false, kind: 'otp' }],
          hasSavedTotp: true,
          allowSavedTotpSlots: [0],
          autoAttemptFailed: false,
          timeoutSecs: 120,
        },
      })
    })

    await waitFor(() => {
      expect(screen.getByRole('alertdialog')).toBeTruthy()
      expect(screen.getByText('两步验证（2FA）')).toBeTruthy()
    })

    // 3. 用户关闭正在等待 2FA 的页签 → 立即调用 session_two_factor_respond(responses=null)
    const closeTabBtn = screen.getByRole('button', { name: '关闭会话' })
    fireEvent.click(closeTabBtn)

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('session_two_factor_respond', {
        token: twoFactorToken,
        challengeId: 77,
        responses: null,
        useSavedTotpIndex: null,
      })
    })
    expect(screen.queryByRole('alertdialog')).toBeNull()

    // 清理挂起 promise
    resolveOpen(999)
  })

  it('CredentialForm 编辑共享凭证（usageCount > 1）并清除 TOTP 必须经过 danger ConfirmDialog', async () => {
    const onSave = vi.fn().mockResolvedValue(undefined)
    render(
      <CredentialForm
        credential={makeSharedCred()}
        usageCount={2}
        onSave={onSave}
        onCancel={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /两步验证（TOTP）/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: '清除 TOTP' }))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => {
      expect(screen.getByRole('alertdialog')).toBeTruthy()
    })
    expect(onSave).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: /更新共享凭证（影响 2 台主机）/ }))
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledTimes(1)
    })
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        credentialId: 'shared-1',
        totp: { mode: 'clear' },
      }),
    )
  })

  it('I3：ConnectionForm 与 CredentialForm 保存遇到后端 TOTP 错误时显示本地化中文文案（不暴露英文原串）', async () => {
    const failingSave = vi
      .fn()
      .mockRejectedValue(new Error('store error: totp secret is not valid base32'))

    const connView = render(
      <ConnectionForm
        bookmark={makeBookmark()}
        groups={[]}
        credentials={[makeHostCred({ has_totp: false })]}
        onSave={failingSave}
        onCancel={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => {
      const alert = connView.getByRole('alert')
      expect(alert.textContent).toBe('Base32 密钥格式无效，请检查字符与填充')
      expect(alert.textContent).not.toContain('store error')
      expect(alert.getAttribute('title')).toBeNull()
    })
    connView.unmount()

    const credView = render(
      <CredentialForm
        credential={makeSharedCred({ has_totp: false })}
        usageCount={1}
        onSave={failingSave}
        onCancel={vi.fn()}
      />,
    )
    fireEvent.click(credView.getByRole('button', { name: '保存' }))
    await waitFor(() => {
      const alert = credView.getByRole('alert')
      expect(alert.textContent).toBe('Base32 密钥格式无效，请检查字符与填充')
      expect(alert.textContent).not.toContain('store error')
    })
  })
})
