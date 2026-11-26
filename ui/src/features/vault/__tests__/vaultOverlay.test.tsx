//! G3 凭证库恢复与主口令轮换（TDD）：
//! - VaultOverlay：创建弱口令/不一致、解锁 bad_passphrase 清空回焦、corrupt/io
//!   错误分类与重建入口、legacy 迁移切换与成功、重建复选框必选、成功备份面板
//!   （显示/删除）、IME 组合态不提交、退出/最小化按钮、busy/aria；
//! - App：loading 文案、vault_status 失败重试、missing/locked 渲染覆盖层、
//!   unlocked 渲染主界面。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import VaultOverlay from '../VaultOverlay'
import App from '../../../App'
import '../../../i18n'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
vi.mock('@tauri-apps/api/app', () => ({ getVersion: vi.fn().mockResolvedValue('0.1.0') }))
vi.mock('@tauri-apps/api/path', () => ({
  downloadDir: vi.fn().mockResolvedValue('C:\\Users\\me\\Downloads'),
  homeDir: vi.fn().mockResolvedValue('/home/user'),
}))
const windowApi = vi.hoisted(() => ({
  close: vi.fn().mockResolvedValue(undefined),
  minimize: vi.fn().mockResolvedValue(undefined),
  toggleMaximize: vi.fn().mockResolvedValue(undefined),
  isMaximized: vi.fn().mockResolvedValue(false),
  onResized: vi.fn().mockResolvedValue(() => {}),
}))
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => windowApi,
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

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const BACKUP_VAULT = {
  name: 'vault.json.bak-1700000000000',
  path: 'D:\\data\\vault.json.bak-1700000000000',
  kind: 'vault' as const,
  modified_at_ms: 1_700_000_000_000,
}
const BACKUP_BOOKMARKS = {
  name: 'bookmarks.json.bak-1700000000000',
  path: 'D:\\data\\bookmarks.json.bak-1700000000000',
  kind: 'bookmarks' as const,
  modified_at_ms: 1_700_000_000_000,
}

beforeEach(() => {
  vi.clearAllMocks()
  window.localStorage.clear()
  invokeMock.mockReset()
  invokeMock.mockResolvedValue(undefined)
  listenMock.mockReset()
  listenMock.mockImplementation((async () => () => {}) as never)
  windowApi.close.mockClear()
  windowApi.minimize.mockClear()
})

afterEach(() => {
  cleanup()
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
})

function vaultInput(): HTMLInputElement {
  return screen.getByLabelText('主口令') as HTMLInputElement
}

function confirmInput(): HTMLInputElement {
  return screen.getByLabelText('确认口令') as HTMLInputElement
}

function submitButton(): HTMLButtonElement {
  return screen.getByRole('button', { name: /创建|解锁|迁移并解锁|备份并重建/ }) as HTMLButtonElement
}

describe('VaultOverlay 创建与解锁', () => {
  it('创建弱口令：不调用后端，显示策略文案，保留输入并标记 aria-invalid', () => {
    render(<VaultOverlay mode="create" onUnlocked={vi.fn()} />)
    fireEvent.change(vaultInput(), { target: { value: 'short-pass1' } })
    fireEvent.change(confirmInput(), { target: { value: 'short-pass1' } })
    fireEvent.click(screen.getByRole('button', { name: '创建' }))

    const alert = screen.getByRole('alert')
    expect(alert.textContent).toBe('主口令至少 12 个字符。')
    expect(vaultInput().value).toBe('short-pass1')
    expect(vaultInput().getAttribute('aria-invalid')).toBe('true')
    expect(vaultInput().getAttribute('aria-describedby')).toContain(alert.id)
    expect(
      invokeMock.mock.calls.some(([command]) => command === 'vault_create'),
    ).toBe(false)
  })

  it('创建两次输入不一致：本地报错、不调用后端、输入保留', () => {
    render(<VaultOverlay mode="create" onUnlocked={vi.fn()} />)
    fireEvent.change(vaultInput(), { target: { value: 'correct-passphrase' } })
    fireEvent.change(confirmInput(), { target: { value: 'different-passphrase' } })
    fireEvent.click(screen.getByRole('button', { name: '创建' }))

    expect(screen.getByRole('alert').textContent).toBe('两次输入不一致')
    expect(vaultInput().value).toBe('correct-passphrase')
    expect(invokeMock.mock.calls.some(([command]) => command === 'vault_create')).toBe(false)
  })

  it('创建成功调用 vault_create 并 onUnlocked', async () => {
    const onUnlocked = vi.fn()
    render(<VaultOverlay mode="create" onUnlocked={onUnlocked} />)
    fireEvent.change(vaultInput(), { target: { value: 'correct-passphrase' } })
    fireEvent.change(confirmInput(), { target: { value: 'correct-passphrase' } })
    fireEvent.click(screen.getByRole('button', { name: '创建' }))

    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('vault_create', {
        password: 'correct-passphrase',
      }),
    )
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledTimes(1))
  })

  it('解锁口令错误：按 code 本地化，清空口令并回焦；不渲染后端 message', async () => {
    render(<VaultOverlay mode="unlock" onUnlocked={vi.fn()} />)
    fireEvent.change(vaultInput(), { target: { value: 'wrong-passphrase' } })
    invokeMock.mockRejectedValueOnce({
      code: 'bad_passphrase',
      message: 'credential vault: bad passphrase',
    })
    fireEvent.click(screen.getByRole('button', { name: '解锁' }))

    expect((await screen.findByRole('alert')).textContent).toBe('主口令错误，请重试。')
    expect(screen.queryByText(/credential vault: bad passphrase/)).toBeNull()
    expect(vaultInput().value).toBe('')
    expect(document.activeElement).toBe(vaultInput())
  })

  it.each([
    ['corrupt', '凭证库文件损坏或无法读取。'],
    ['io', '无法读写凭证库，请检查磁盘空间或权限。'],
  ])('解锁 %s 错误：本地化并保留输入，提供重建入口', async (code, text) => {
    invokeMock.mockRejectedValueOnce({ code, message: 'backend detail' })
    render(<VaultOverlay mode="unlock" onUnlocked={vi.fn()} />)
    fireEvent.change(vaultInput(), { target: { value: 'some-passphrase' } })
    fireEvent.click(screen.getByRole('button', { name: '解锁' }))

    expect((await screen.findByRole('alert')).textContent).toBe(text)
    expect(vaultInput().value).toBe('some-passphrase')
    expect(
      screen.getByRole('button', { name: '无法解锁？备份并重建凭证库' }),
    ).toBeTruthy()
  })

  it('旧版空口令库：解锁返回 legacy_migration_required 切换到迁移视图', async () => {
    invokeMock.mockRejectedValueOnce({
      code: 'legacy_migration_required',
      message: 'credential vault requires explicit migration',
    })
    render(<VaultOverlay mode="unlock" onUnlocked={vi.fn()} />)
    fireEvent.change(vaultInput(), { target: { value: 'legacy-passphrase' } })
    fireEvent.click(screen.getByRole('button', { name: '解锁' }))

    expect(
      await screen.findByRole('heading', { name: '迁移旧版凭证库' }),
    ).toBeTruthy()
    expect(
      screen.getByText(
        '检测到旧版空口令凭证库。请设置新的主口令；成功后凭证与主机绑定保留。',
      ),
    ).toBeTruthy()
    expect(screen.getByRole('button', { name: '迁移并解锁' })).toBeTruthy()
  })

  it('迁移：新口令+确认，调用 vault_migrate_legacy {newPassword} 后解锁', async () => {
    const onUnlocked = vi.fn()
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'vault_unlock') {
        throw { code: 'legacy_migration_required', message: 'migration required' }
      }
      return undefined
    })
    render(<VaultOverlay mode="unlock" onUnlocked={onUnlocked} />)
    fireEvent.change(vaultInput(), { target: { value: 'legacy-passphrase' } })
    fireEvent.click(screen.getByRole('button', { name: '解锁' }))
    await screen.findByRole('heading', { name: '迁移旧版凭证库' })
    fireEvent.change(vaultInput(), { target: { value: 'new-master-passphrase' } })
    fireEvent.change(confirmInput(), { target: { value: 'new-master-passphrase' } })
    fireEvent.click(screen.getByRole('button', { name: '迁移并解锁' }))

    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('vault_migrate_legacy', {
        newPassword: 'new-master-passphrase',
      }),
    )
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledTimes(1))
  })

  it('迁移口令不一致：本地报错、不调用后端', async () => {
    invokeMock.mockRejectedValueOnce({
      code: 'legacy_migration_required',
      message: 'migration required',
    })
    render(<VaultOverlay mode="unlock" onUnlocked={vi.fn()} />)
    fireEvent.change(vaultInput(), { target: { value: 'legacy-passphrase' } })
    fireEvent.click(screen.getByRole('button', { name: '解锁' }))
    await screen.findByRole('heading', { name: '迁移旧版凭证库' })
    await screen.findByRole('heading', { name: '迁移旧版凭证库' })
    fireEvent.change(vaultInput(), { target: { value: 'new-master-passphrase' } })
    fireEvent.change(confirmInput(), { target: { value: 'different-passphrase' } })
    fireEvent.click(screen.getByRole('button', { name: '迁移并解锁' }))

    expect(screen.getByRole('alert').textContent).toBe('两次输入不一致')
    expect(
      invokeMock.mock.calls.some(([command]) => command === 'vault_migrate_legacy'),
    ).toBe(false)
  })
})

describe('VaultOverlay 策略提示与错误字段', () => {
  it('迁移/重建视图显示“至少 12 个字符”策略提示', async () => {
    invokeMock.mockRejectedValueOnce({
      code: 'legacy_migration_required',
      message: 'migration required',
    })
    render(<VaultOverlay mode="unlock" onUnlocked={vi.fn()} />)
    fireEvent.change(vaultInput(), { target: { value: 'legacy-passphrase' } })
    fireEvent.click(screen.getByRole('button', { name: '解锁' }))
    await screen.findByRole('heading', { name: '迁移旧版凭证库' })
    expect(screen.getByText('主口令至少 12 个字符。')).toBeTruthy()
    cleanup()

    render(<VaultOverlay mode="unlock" onUnlocked={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: '无法解锁？备份并重建凭证库' }))
    expect(screen.getByRole('heading', { name: '备份并重建凭证库' })).toBeTruthy()
    expect(screen.getByText('主口令至少 12 个字符。')).toBeTruthy()
  })

  it('IO 等表单级错误不标记口令字段 aria-invalid，焦点落到错误文案', async () => {
    invokeMock.mockRejectedValueOnce({ code: 'io', message: 'disk full' })
    render(<VaultOverlay mode="unlock" onUnlocked={vi.fn()} />)
    fireEvent.change(vaultInput(), { target: { value: 'some-passphrase' } })
    fireEvent.click(screen.getByRole('button', { name: '解锁' }))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('无法读写凭证库，请检查磁盘空间或权限。')
    expect(vaultInput().value).toBe('some-passphrase')
    expect(vaultInput().getAttribute('aria-invalid')).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(alert))
  })

  it('创建错误 already_exists 也是表单错误，不标红口令字段', async () => {
    invokeMock.mockRejectedValueOnce({
      code: 'already_exists',
      message: 'credential vault already exists',
    })
    render(<VaultOverlay mode="create" onUnlocked={vi.fn()} />)
    fireEvent.change(vaultInput(), { target: { value: 'correct-passphrase' } })
    fireEvent.change(confirmInput(), { target: { value: 'correct-passphrase' } })
    fireEvent.click(screen.getByRole('button', { name: '创建' }))

    expect((await screen.findByRole('alert')).textContent).toBe(
      '凭证库已存在，请重新检查状态或重启应用。',
    )
    expect(vaultInput().getAttribute('aria-invalid')).toBeNull()
    expect(confirmInput().getAttribute('aria-invalid')).toBeNull()
  })
})

describe('VaultOverlay 重建恢复与备份重试', () => {
  it('recovery_incomplete：本地化文案、保留输入并提供备份列表显示入口', async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'vault_rebuild') {
        throw { code: 'recovery_incomplete', message: 'raw backend detail' }
      }
      if (command === 'vault_list_backups') return [BACKUP_VAULT]
      return undefined
    })
    render(<VaultOverlay mode="unlock" onUnlocked={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: '无法解锁？备份并重建凭证库' }))
    fireEvent.change(vaultInput(), { target: { value: 'new-master-passphrase' } })
    fireEvent.change(confirmInput(), { target: { value: 'new-master-passphrase' } })
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: '备份并重建' }))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe(
      '重建失败，旧库可能已被替换；请使用备份列表恢复。',
    )
    expect(alert.textContent).not.toContain('raw backend detail')
    expect(vaultInput().value).toBe('new-master-passphrase')
    expect(vaultInput().getAttribute('aria-invalid')).toBeNull()
    const recovery = await screen.findByTestId('vault-recovery-backups')
    expect(recovery.textContent).toContain(BACKUP_VAULT.name)
    fireEvent.click(
      within(recovery).getByRole('button', { name: '在资源管理器中显示备份' }),
    )
    expect(invokeMock).toHaveBeenCalledWith('local_reveal_path', {
      path: BACKUP_VAULT.path,
    })
  })

  it('重建成功但备份路径查询失败：显示独立错误与重试，重试后按钮可用', async () => {
    let listCalls = 0
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'vault_rebuild') {
        return {
          backup_vault_file: BACKUP_VAULT.name,
          backup_bookmarks_file: null,
          cleared_bookmarks: 1,
        }
      }
      if (command === 'vault_list_backups') {
        listCalls += 1
        if (listCalls === 1) throw { code: 'io', message: 'list failed' }
        return [BACKUP_VAULT]
      }
      return undefined
    })
    render(<VaultOverlay mode="unlock" onUnlocked={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: '无法解锁？备份并重建凭证库' }))
    fireEvent.change(vaultInput(), { target: { value: 'new-master-passphrase' } })
    fireEvent.change(confirmInput(), { target: { value: 'new-master-passphrase' } })
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: '备份并重建' }))

    expect(
      await screen.findByText('无法读写凭证库，请检查磁盘空间或权限。'),
    ).toBeTruthy()
    const show = screen.getByRole('button', {
      name: '在资源管理器中显示备份',
    }) as HTMLButtonElement
    expect(show.disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() =>
      expect(
        (
          screen.getByRole('button', {
            name: '在资源管理器中显示备份',
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    )
    expect(
      screen.queryByText('无法读写凭证库，请检查磁盘空间或权限。'),
    ).toBeNull()
  })

  it('解锁 busy 时恢复入口禁用，晚到成功不切换视图', async () => {
    const pending = deferred<void>()
    const onUnlocked = vi.fn()
    invokeMock.mockImplementationOnce(() => pending.promise)
    render(<VaultOverlay mode="unlock" onUnlocked={onUnlocked} />)
    fireEvent.change(vaultInput(), { target: { value: 'typed-passphrase' } })
    fireEvent.click(screen.getByRole('button', { name: '解锁' }))

    const recover = screen.getByRole('button', {
      name: '无法解锁？备份并重建凭证库',
    }) as HTMLButtonElement
    expect(recover.disabled).toBe(true)
    fireEvent.click(recover)
    expect(screen.getByRole('heading', { name: '解锁凭证库' })).toBeTruthy()

    await act(async () => {
      pending.resolve(undefined)
      await pending.promise
    })
    await waitFor(() => expect(onUnlocked).toHaveBeenCalledTimes(1))
    expect(screen.getByRole('heading', { name: '解锁凭证库' })).toBeTruthy()
    expect(vaultInput().value).toBe('typed-passphrase')
  })
})

describe('VaultOverlay 备份并重建', () => {
  function enterRebuild(): void {
    render(<VaultOverlay mode="unlock" onUnlocked={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: '无法解锁？备份并重建凭证库' }))
  }

  it('重建页：提示文案与必选确认复选框，未勾选时提交禁用', () => {
    enterRebuild()
    expect(screen.getByRole('heading', { name: '备份并重建凭证库' })).toBeTruthy()
    expect(
      screen.getByText(
        '将备份旧凭证库与主机目录，清空主机上的凭证引用并创建新库；主机与分组保留，凭证需要重新录入。',
      ),
    ).toBeTruthy()
    fireEvent.change(vaultInput(), { target: { value: 'new-master-passphrase' } })
    fireEvent.change(confirmInput(), { target: { value: 'new-master-passphrase' } })
    expect(submitButton().disabled).toBe(true)
    fireEvent.click(submitButton())
    expect(
      invokeMock.mock.calls.some(([command]) => command === 'vault_rebuild'),
    ).toBe(false)
  })

  it('勾选后调用 vault_rebuild {newPassword}；成功展示备份名称、显示/删除与进入应用', async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'vault_rebuild') {
        return {
          backup_vault_file: BACKUP_VAULT.name,
          backup_bookmarks_file: BACKUP_BOOKMARKS.name,
          cleared_bookmarks: 2,
        }
      }
      if (command === 'vault_list_backups') return [BACKUP_VAULT, BACKUP_BOOKMARKS]
      return undefined
    })
    enterRebuild()
    fireEvent.change(vaultInput(), { target: { value: 'new-master-passphrase' } })
    fireEvent.change(confirmInput(), { target: { value: 'new-master-passphrase' } })
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: '备份并重建' }))

    expect(
      await screen.findByText('已备份旧凭证库并创建新库。'),
    ).toBeTruthy()
    expect(screen.getByText(BACKUP_VAULT.name)).toBeTruthy()
    expect(screen.getByText(BACKUP_BOOKMARKS.name)).toBeTruthy()
    expect(screen.getAllByText('旧凭证库备份').length).toBeGreaterThan(0)
    expect(screen.getAllByText('主机目录备份').length).toBeGreaterThan(0)
    expect(screen.getAllByRole('button', { name: '在资源管理器中显示备份' })).toHaveLength(2)
    expect(screen.getAllByRole('button', { name: '删除备份' })).toHaveLength(2)
    expect(screen.getByRole('button', { name: '进入应用' })).toBeTruthy()
  })

  it('显示备份调用 local_reveal_path；删除需应用内确认后调用 vault_delete_backup', async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'vault_rebuild') {
        return {
          backup_vault_file: BACKUP_VAULT.name,
          backup_bookmarks_file: null,
          cleared_bookmarks: 1,
        }
      }
      if (command === 'vault_list_backups') return [BACKUP_VAULT]
      return undefined
    })
    enterRebuild()
    fireEvent.change(vaultInput(), { target: { value: 'new-master-passphrase' } })
    fireEvent.change(confirmInput(), { target: { value: 'new-master-passphrase' } })
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: '备份并重建' }))
    expect(await screen.findByText('已备份旧凭证库并创建新库。')).toBeTruthy()
    const show = screen.getByRole('button', { name: '在资源管理器中显示备份' })
    await waitFor(() => expect((show as HTMLButtonElement).disabled).toBe(false))

    fireEvent.click(show)
    expect(invokeMock).toHaveBeenCalledWith('local_reveal_path', {
      path: BACKUP_VAULT.path,
    })

    fireEvent.click(screen.getByRole('button', { name: '删除备份' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('删除备份后无法恢复旧凭证库。确定删除？')
    fireEvent.click(within(dialog).getByRole('button', { name: '删除备份' }))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('vault_delete_backup', {
        name: BACKUP_VAULT.name,
      }),
    )
  })

  it('重建弱口令：本地策略报错且不调用后端', () => {
    enterRebuild()
    fireEvent.change(vaultInput(), { target: { value: 'short-pass1' } })
    fireEvent.change(confirmInput(), { target: { value: 'short-pass1' } })
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: '备份并重建' }))
    expect(screen.getByRole('alert').textContent).toBe('主口令至少 12 个字符。')
    expect(
      invokeMock.mock.calls.some(([command]) => command === 'vault_rebuild'),
    ).toBe(false)
  })
})

describe('VaultOverlay 键盘、可访问性与窗口控制', () => {
  it('IME 组合态 Enter 阻止默认提交，组合结束后不阻止', () => {
    render(<VaultOverlay mode="unlock" onUnlocked={vi.fn()} />)
    const input = vaultInput()
    const composing = fireEvent.keyDown(input, {
      key: 'Enter',
      isComposing: true,
    })
    expect(composing).toBe(false)
    const plain = fireEvent.keyDown(input, { key: 'Enter' })
    expect(plain).toBe(true)
  })

  it('提交中显示忙碌文案、aria-busy 与禁用按钮', async () => {
    const pending = deferred<void>()
    invokeMock.mockImplementationOnce(() => pending.promise)
    render(<VaultOverlay mode="unlock" onUnlocked={vi.fn()} />)
    fireEvent.change(vaultInput(), { target: { value: 'some-passphrase' } })
    fireEvent.click(screen.getByRole('button', { name: '解锁' }))

    const form = screen.getByRole('form')
    expect(form.getAttribute('aria-busy')).toBe('true')
    const busy = screen.getByRole('button', { name: '解锁中…' }) as HTMLButtonElement
    expect(busy.disabled).toBe(true)
    await act(async () => {
      pending.resolve(undefined)
      await pending.promise
    })
  })

  it('退出/最小化按钮存在且可键盘聚焦，点击调用窗口关闭/最小化', async () => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      configurable: true,
      value: {},
    })
    render(<VaultOverlay mode="unlock" onUnlocked={vi.fn()} />)
    const exit = screen.getByRole('button', { name: '退出应用' })
    const minimize = screen.getByRole('button', { name: '最小化' })
    expect(exit.getAttribute('title')).toBe('退出应用')
    expect(minimize.getAttribute('title')).toBe('最小化')

    minimize.focus()
    expect(document.activeElement).toBe(minimize)
    fireEvent.click(minimize)
    fireEvent.click(exit)
    await waitFor(() => {
      expect(windowApi.minimize).toHaveBeenCalledTimes(1)
      expect(windowApi.close).toHaveBeenCalledTimes(1)
    })
  })
})

describe('App 凭证库状态探测', () => {
  function backendUnlocked(): void {
    invokeMock.mockImplementation(async (command: string) => {
      switch (command) {
        case 'vault_status':
          return { status: 'unlocked' }
        case 'bookmarks_list':
        case 'groups_list':
        case 'credentials_list':
        case 'known_hosts_list':
        case 'transfer_list':
          return []
        case 'shell_probe':
          return 'pwsh'
        default:
          return undefined
      }
    })
  }

  it('探测中显示“正在读取凭证库…”，不渲染空白或覆盖层', async () => {
    const pending = deferred<{ status: string }>()
    invokeMock.mockImplementationOnce(() => pending.promise)
    render(<App />)

    expect(screen.getByText('正在读取凭证库…')).toBeTruthy()
    expect(screen.queryByRole('form')).toBeNull()
    expect(screen.getByRole('button', { name: '最小化' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '退出应用' })).toBeTruthy()
    expect(document.querySelector('[data-tauri-drag-region]')).not.toBeNull()
    await act(async () => {
      pending.resolve({ status: 'missing' })
      await pending.promise
    })
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: '创建凭证库口令' })).toBeTruthy(),
    )
  })

  it('探测失败：显示错误与“重新检查”，不静默按 locked 渲染；重试后进入解锁覆盖层', async () => {
    invokeMock.mockRejectedValueOnce('io error: status read failed')
    render(<App />)

    expect(
      await screen.findByText('无法读取凭证库状态。'),
    ).toBeTruthy()
    expect(screen.getByRole('button', { name: '重新检查' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '最小化' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '退出应用' })).toBeTruthy()
    expect(screen.queryByRole('form', { name: '解锁凭证库' })).toBeNull()

    invokeMock.mockResolvedValueOnce({ status: 'locked' })
    fireEvent.click(screen.getByRole('button', { name: '重新检查' }))
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: '解锁凭证库' })).toBeTruthy(),
    )
  })

  it('missing 渲染创建覆盖层；locked 渲染解锁覆盖层；unlocked 渲染主界面', async () => {
    invokeMock.mockResolvedValueOnce({ status: 'missing' })
    invokeMock.mockResolvedValue(undefined)
    render(<App />)
    expect(
      await screen.findByRole('heading', { name: '创建凭证库口令' }),
    ).toBeTruthy()
    cleanup()

    invokeMock.mockReset()
    invokeMock.mockResolvedValueOnce({ status: 'locked' })
    invokeMock.mockResolvedValue(undefined)
    render(<App />)
    expect(
      await screen.findByRole('heading', { name: '解锁凭证库' }),
    ).toBeTruthy()
    cleanup()

    backendUnlocked()
    render(<App />)
    expect(await screen.findByRole('button', { name: '设置' })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: '解锁凭证库' })).toBeNull()
  })

  it('损坏主机目录通知（snake_case 兜底）：可见、可显示备份、可关闭；无通知不渲染', async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'vault_status') return { status: 'locked' }
      if (command === 'bookmarks_recovery_notice') {
        return {
          backup_file: 'bookmarks.json.bak-1700000000000',
          backup_path: 'D:\\data\\bookmarks.json.bak-1700000000000',
        }
      }
      return undefined
    })
    render(<App />)

    const notice = await screen.findByTestId('recovery-notice')
    expect(notice.textContent).toContain(
      '主机目录文件损坏，已备份为 bookmarks.json.bak-1700000000000；主机列表为空',
    )
    fireEvent.click(
      within(notice).getByRole('button', { name: '在资源管理器中显示备份' }),
    )
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('local_reveal_path', {
        path: 'D:\\data\\bookmarks.json.bak-1700000000000',
      }),
    )
    fireEvent.click(within(notice).getByRole('button', { name: '关闭提示' }))
    await waitFor(() =>
      expect(screen.queryByTestId('recovery-notice')).toBeNull(),
    )
    cleanup()

    invokeMock.mockReset()
    invokeMock.mockImplementation(async (command: string) =>
      command === 'vault_status' ? { status: 'locked' } : undefined,
    )
    render(<App />)
    await screen.findByRole('heading', { name: '解锁凭证库' })
    expect(screen.queryByTestId('recovery-notice')).toBeNull()
  })

  it('实际 camelCase 通知在解锁后主界面仍可见并优先解析', async () => {
    invokeMock.mockImplementation(async (command: string) => {
      switch (command) {
        case 'vault_status':
          return { status: 'unlocked' }
        case 'bookmarks_recovery_notice':
          return {
            backupFile: 'bookmarks.json.bak-42',
            backupPath: 'D:\\data\\bookmarks.json.bak-42',
          }
        case 'bookmarks_list':
        case 'groups_list':
        case 'credentials_list':
        case 'known_hosts_list':
        case 'transfer_list':
          return []
        case 'shell_probe':
          return 'pwsh'
        default:
          return undefined
      }
    })
    render(<App />)

    const notice = await screen.findByTestId('recovery-notice')
    expect(notice.textContent).toContain('bookmarks.json.bak-42')
    expect(await screen.findByRole('button', { name: '设置' })).toBeTruthy()
  })
})
