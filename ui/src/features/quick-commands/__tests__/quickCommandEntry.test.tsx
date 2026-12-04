//! M2c Task 2：快捷命令管理入口（App 级）。
//!
//! 验证默认浏览态文件头图标按钮（aria-label「快捷命令」）可见可点击并打开
//! 管理覆盖层；设置页「快捷命令」分区提供同一入口（打开后替换设置覆盖层）。

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { getVersion } from '@tauri-apps/api/app'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { downloadDir } from '@tauri-apps/api/path'
import App from '../../../App'
import { useWorkspace } from '../../../stores/workspace'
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

/** 解锁后的最小后端：空台账 + 空快捷命令，全部 IPC 隔离。 */
function installBackend(): void {
  invokeMock.mockImplementation(async (command: string) => {
    switch (command) {
      case 'vault_status':
        return { status: 'unlocked', key_source: 'machine' }
      case 'bookmarks_list':
      case 'groups_list':
      case 'credentials_list':
      case 'known_hosts_list':
      case 'transfer_list':
        return []
      case 'shell_probe':
        return 'pwsh'
      case 'quick_commands_status':
        return { schemaVersion: 1, readOnly: false }
      case 'quick_commands_list':
        return []
      default:
        return undefined
    }
  })
  listenMock.mockResolvedValue(() => {})
  getVersionMock.mockResolvedValue('0.2.3')
  downloadDirMock.mockResolvedValue('/home/user/Downloads')
}

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      },
    )
  }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
})

beforeEach(() => {
  vi.clearAllMocks()
  useWorkspace.setState({ tabs: [], activeTabId: null })
  window.localStorage.clear()
  installBackend()
})

afterEach(() => {
  cleanup()
})

describe('快捷命令入口', () => {
  it('默认浏览态文件头按钮按可见语义/aria 可见可点，关闭后回焦（QC-02）', async () => {
    render(<App />)

    const headerButton = await screen.findByRole('button', { name: '快捷命令' })
    expect(headerButton.getAttribute('aria-haspopup')).toBe('dialog')
    expect((headerButton as HTMLButtonElement).disabled).toBe(false)

    headerButton.focus()
    fireEvent.click(headerButton)
    const dialog = await screen.findByTestId('quick-commands-dialog')
    expect(dialog.getAttribute('role')).toBe('dialog')
    expect(within(dialog).getByTestId('quick-commands-close')).toBeTruthy()
    expect(await screen.findByTestId('quick-commands-empty')).toBeTruthy()

    fireEvent.click(within(dialog).getByTestId('quick-commands-close'))
    await waitFor(() =>
      expect(screen.queryByTestId('quick-commands-dialog')).toBeNull(),
    )
    await waitFor(() => expect(document.activeElement).toBe(headerButton))
  })

  it('设置页「快捷命令」分区提供入口，关闭后回焦文件头设置入口（N-04）', async () => {
    render(<App />)
    await screen.findByRole('button', { name: '快捷命令' })

    const settingsButton = screen.getByTestId('settings-open')
    settingsButton.focus()
    fireEvent.click(settingsButton)
    const settings = await screen.findByTestId('settings-dialog')
    expect(settings).toBeTruthy()
    const section = screen.getByTestId('settings-section-quickCommands')
    expect(section.textContent).toContain('快捷命令')
    const entry = within(section).getByRole('button', { name: '管理快捷命令' })

    fireEvent.click(entry)
    const manager = await screen.findByTestId('quick-commands-dialog')
    await waitFor(() =>
      expect(screen.queryByTestId('settings-dialog')).toBeNull(),
    )
    expect(headerButtonCount()).toBe(1)

    fireEvent.click(within(manager).getByTestId('quick-commands-close'))
    await waitFor(() =>
      expect(screen.queryByTestId('quick-commands-dialog')).toBeNull(),
    )
    await waitFor(() => expect(document.activeElement).toBe(settingsButton))
  })
})

function headerButtonCount(): number {
  return document.querySelectorAll('[data-testid="quick-commands-open"]').length
}
