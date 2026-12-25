import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { invoke } from '@tauri-apps/api/core'
import TerminalEnhanceSection from '../TerminalEnhanceSection'
import { useHighlightStore } from '../../terminal/highlightStore'
import { useSessionLogStore } from '../../sessionLog/sessionLogStore'
import { useSessionRestoreStore } from '../../sessionRestore/sessionRestoreStore'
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

const SAMPLE_SNAP_ID = '550e8400-e29b-41d4-a716-446655440000'

describe('TerminalEnhanceSection 会话恢复区块', () => {
  beforeEach(() => {
    invokeMock.mockReset()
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
    useSessionRestoreStore.getState().clearOnLock()
  })

  afterEach(() => {
    cleanup()
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
  })

  it('默认关闭，展示诚实隐私/退出边界/卸载保留说明与常驻目录定位按钮', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'session_log_list') return { dirPath: 'C:\\logs', files: [] }
      if (cmd === 'highlight_rules_get') return { state: 'ok', rules: [] }
      if (cmd === 'session_restore_get_config') {
        return {
          persistEnabled: false,
          configState: 'missing',
          snapshots: [],
          skippedCorruptCount: 0,
          dirPath: 'C:\\data\\session-restore',
        }
      }
      if (cmd === 'local_reveal_path') return undefined
      return undefined
    })

    render(<TerminalEnhanceSection />)
    const section = await screen.findByTestId('enhance-session-restore')
    const toggle = screen.getByTestId('session-restore-toggle') as HTMLInputElement
    expect(toggle.checked).toBe(false)

    expect(section.textContent).toContain('明文')
    expect(section.textContent).toContain('托盘退出')
    expect(section.textContent).toContain('强杀')
    expect(section.textContent).toContain('关机')
    expect(section.textContent).toContain('崩溃')
    expect(section.textContent).toContain('卸载')
    expect(section.textContent).toContain('清除全部恢复快照')

    fireEvent.click(screen.getByTestId('session-restore-reveal-dir'))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('local_reveal_path', {
        path: 'C:\\data\\session-restore',
      })
    })
  })

  it('损坏态禁开关、ConfirmDialog 备份重置展示 backupPath、提示 skippedCorruptCount，且仍可清除全部快照', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm')
    let cleared = false
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'session_log_list') return { dirPath: 'C:\\logs', files: [] }
      if (cmd === 'highlight_rules_get') return { state: 'ok', rules: [] }
      if (cmd === 'session_restore_get_config') {
        return {
          persistEnabled: false,
          configState: 'corrupt',
          snapshots: cleared
            ? []
            : [
                {
                  id: SAMPLE_SNAP_ID,
                  kind: 'ssh',
                  bookmarkId: null,
                  label: '生产节点',
                  cols: 120,
                  rows: 36,
                  savedAtUnixMs: 1_766_660_000_000,
                  scrollOffsetFromBottom: 0,
                  lineCount: 42,
                  truncated: false,
                },
              ],
          skippedCorruptCount: cleared ? 0 : 2,
          dirPath: 'C:\\data\\session-restore',
        }
      }
      if (cmd === 'session_restore_clear_all') {
        cleared = true
        return 1
      }
      if (cmd === 'session_restore_reset_config') {
        return {
          backupPath: 'C:\\data\\session-restore\\config.json.bak-corrupt-777',
          config: {
            persistEnabled: false,
            configState: 'ok',
            snapshots: [],
            skippedCorruptCount: 0,
            dirPath: 'C:\\data\\session-restore',
          },
        }
      }
      return undefined
    })

    render(<TerminalEnhanceSection />)
    await screen.findByTestId('session-restore-corrupt-banner')
    expect((screen.getByTestId('session-restore-toggle') as HTMLInputElement).disabled).toBe(true)
    expect(screen.getByTestId('session-restore-skipped-notice').textContent).toContain('2')

    // 损坏态仍可清除全部快照（经 ConfirmDialog）
    const clearAllBtn = screen.getByTestId('session-restore-clear-all-btn') as HTMLButtonElement
    expect(clearAllBtn.disabled).toBe(false)
    fireEvent.click(clearAllBtn)
    const clearDialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(clearDialog).getByRole('button', { name: '清除全部恢复快照' }))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('session_restore_clear_all')
    })

    // 损坏态备份重置并展示 backupPath
    fireEvent.click(screen.getByTestId('session-restore-reset-btn'))
    const resetDialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(resetDialog).getByRole('button', { name: '备份并重置配置' }))
    const notice = await screen.findByTestId('session-restore-backup-notice')
    expect(notice.textContent).toContain('config.json.bak-corrupt-777')
    expect(confirmSpy).not.toHaveBeenCalled()
    confirmSpy.mockRestore()
  })

  it('reparse_point 错误明确展示，严禁静默吞掉', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'session_log_list') return { dirPath: 'C:\\logs', files: [] }
      if (cmd === 'highlight_rules_get') return { state: 'ok', rules: [] }
      if (cmd === 'session_restore_get_config') {
        throw { code: 'reparse_point', message: 'session restore reparse point rejected' }
      }
      return undefined
    })

    render(<TerminalEnhanceSection />)
    const err = await screen.findByTestId('session-restore-error')
    expect(err.textContent).toContain('符号链接')
  })
})
