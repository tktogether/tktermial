import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { invoke } from '@tauri-apps/api/core'
import { writeText as pluginWriteText } from '@tauri-apps/plugin-clipboard-manager'
import TerminalEnhanceSection from '../TerminalEnhanceSection'
import { useHighlightStore } from '../../terminal/highlightStore'
import { useSessionLogStore } from '../../sessionLog/sessionLogStore'
import '../../../i18n'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))
vi.mock('@tauri-apps/api/path', () => ({
  appDataDir: vi.fn(async () => 'C:\\data'),
}))
vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({
  readText: vi.fn(async () => null),
  writeText: vi.fn(async () => undefined),
}))

const invokeMock = vi.mocked(invoke)
const writeTextMock = vi.mocked(pluginWriteText)

describe('TerminalEnhanceSection', () => {
  beforeEach(() => {
    invokeMock.mockReset()
    writeTextMock.mockReset()
    writeTextMock.mockResolvedValue(undefined)
    ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
    useHighlightStore.setState({
      loadState: 'ok',
      rules: [],
      backupPath: null,
      loading: false,
      saving: false,
      errorCode: null,
      loaded: false,
    })
    useSessionLogStore.setState({
      statusBySession: {},
      errorBySession: {},
      busyBySession: {},
      logDirPath: null,
      files: [],
      listLoading: false,
      listError: null,
      revealError: null,
    })
  })

  afterEach(() => {
    cleanup()
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
  })

  it('Shell 集成片段可切换并一键复制', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'session_log_list') return { dirPath: 'C:\\logs', files: [] }
      if (cmd === 'highlight_rules_get') return { state: 'ok', rules: [] }
      return undefined
    })

    render(<TerminalEnhanceSection />)
    fireEvent.click(screen.getByTestId('enhance-shell-tab-powershell'))
    expect(screen.getByTestId('enhance-snippet-code').textContent).toContain('$PROFILE')

    fireEvent.click(screen.getByTestId('enhance-snippet-copy'))
    await waitFor(() => {
      expect(writeTextMock).toHaveBeenCalledTimes(1)
    })
  })

  it('点击「在资源管理器中显示日志目录」先调 session_log_list 再调 local_reveal_path', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'session_log_list') return { dirPath: 'C:\\logs', files: [] }
      if (cmd === 'highlight_rules_get') return { state: 'ok', rules: [] }
      if (cmd === 'local_reveal_path') return undefined
      return undefined
    })

    render(<TerminalEnhanceSection />)
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('session_log_list')
    })
    invokeMock.mockClear()

    fireEvent.click(screen.getByTestId('session-log-reveal-dir'))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('local_reveal_path', { path: 'C:\\logs' })
    })
    expect(invokeMock.mock.calls.map(([c]) => c)).toEqual([
      'session_log_list',
      'local_reveal_path',
    ])
  })

  it('删除日志必经应用内 ConfirmDialog（零 window.confirm）', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm')
    let deleted = false
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'session_log_list') {
        return {
          dirPath: 'C:\\logs',
          files: deleted
            ? []
            : [
                {
                  fileName: 'session-1.log',
                  path: 'C:\\logs\\session-1.log',
                  sizeBytes: 2048,
                  modifiedAtMs: 1000,
                  active: false,
                },
              ],
        }
      }
      if (cmd === 'session_log_delete') {
        deleted = true
        return undefined
      }
      if (cmd === 'highlight_rules_get') return { state: 'ok', rules: [] }
      return undefined
    })

    render(<TerminalEnhanceSection />)
    const deleteBtn = await screen.findByTestId('session-log-delete-session-1.log')
    fireEvent.click(deleteBtn)

    const dialog = await screen.findByRole('alertdialog')
    expect(confirmSpy).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: '删除' }))

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('session_log_delete', {
        fileName: 'session-1.log',
      })
    })
    confirmSpy.mockRestore()
  })

  it('损坏态禁止新建保存，备份重置后展示 backupPath 文件名并提供定位按钮', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'session_log_list') return { dirPath: 'C:\\logs', files: [] }
      if (cmd === 'highlight_rules_get') return { state: 'corrupt', rules: [] }
      if (cmd === 'highlight_rules_reset') {
        return {
          state: 'ok',
          rules: [],
          backupPath: 'C:\\data\\highlight_rules.json.bak-corrupt-999',
        }
      }
      if (cmd === 'local_reveal_path') return undefined
      return undefined
    })

    render(<TerminalEnhanceSection />)
    await screen.findByTestId('highlight-corrupt-banner')
    expect((screen.getByTestId('highlight-add-btn') as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(screen.getByTestId('highlight-reset-btn'))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '备份并重置' }))

    const notice = await screen.findByTestId('highlight-backup-notice')
    expect(notice.textContent).toContain('highlight_rules.json.bak-corrupt-999')

    fireEvent.click(screen.getByTestId('highlight-reveal-backup-btn'))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('local_reveal_path', {
        path: 'C:\\data\\highlight_rules.json.bak-corrupt-999',
      })
    })
  })

  it('F-3 & F-5: 常驻配置目录定位按钮、恢复指引文案、io 横幅提示与复制 timer 卸载清理', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'session_log_list') return { dirPath: 'C:\\data\\session-logs', files: [] }
      if (cmd === 'highlight_rules_get') return { state: 'io', rules: [] }
      if (cmd === 'local_reveal_path') return undefined
      return undefined
    })

    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout')
    const { unmount } = render(<TerminalEnhanceSection />)

    const banner = await screen.findByTestId('highlight-corrupt-banner')
    expect(banner.textContent).toContain('备份并重置亦可能失败')
    const guide = screen.getByTestId('highlight-recovery-guide')
    expect(guide.textContent).toContain('bak-corrupt-*')
    expect(guide.textContent).toContain('highlight_rules.json')

    fireEvent.click(screen.getByTestId('highlight-reveal-config-dir-btn'))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('local_reveal_path', { path: 'C:\\data' })
    })

    fireEvent.click(screen.getByTestId('enhance-snippet-copy'))
    await waitFor(() => {
      expect(writeTextMock).toHaveBeenCalledTimes(1)
    })
    clearTimeoutSpy.mockClear()
    unmount()
    expect(clearTimeoutSpy).toHaveBeenCalled()
    clearTimeoutSpy.mockRestore()
  })

  it('Bug #3: 切换 documentElement data-theme 后 6 档高亮 chip 实时刷新为新主题精确颜色', async () => {
    document.documentElement.setAttribute('data-theme', 'dark')
    const rules = (['info', 'success', 'warning', 'danger', 'accent', 'muted'] as const).map(
      (preset, idx) => ({
        id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
        name: preset,
        pattern: preset.toUpperCase(),
        match_mode: 'literal' as const,
        preset,
        case_sensitive: false,
        enabled: true,
      }),
    )
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'session_log_list') return { dirPath: 'C:\\data\\session-logs', files: [] }
      if (cmd === 'highlight_rules_get') return { state: 'ok', rules }
      return undefined
    })

    const { container } = render(<TerminalEnhanceSection />)
    await waitFor(() => {
      expect(container.querySelectorAll('.enhance-preset-chip')).toHaveLength(6)
    })
    const chipsDark = Array.from(
      container.querySelectorAll<HTMLElement>('.enhance-preset-chip'),
    )
    // dark info bg = #2C3630 -> rgb(44, 54, 48); dark accent bg = #A8481F -> rgb(168, 72, 31)
    expect(chipsDark[0].style.backgroundColor).toBe('rgb(44, 54, 48)')
    expect(chipsDark[4].style.backgroundColor).toBe('rgb(168, 72, 31)')

    document.documentElement.setAttribute('data-theme', 'light')
    await waitFor(() => {
      const chipsLight = Array.from(
        container.querySelectorAll<HTMLElement>('.enhance-preset-chip'),
      )
      // light info bg = #D5DFD3 -> rgb(213, 223, 211); light accent bg = #DA8662 -> rgb(218, 134, 98)
      expect(chipsLight[0].style.backgroundColor).toBe('rgb(213, 223, 211)')
      expect(chipsLight[4].style.backgroundColor).toBe('rgb(218, 134, 98)')
    })
    document.documentElement.removeAttribute('data-theme')
  })
})
