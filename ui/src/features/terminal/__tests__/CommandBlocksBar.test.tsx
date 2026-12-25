import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { writeText as pluginWriteText } from '@tauri-apps/plugin-clipboard-manager'
import CommandBlocksBar from '../CommandBlocksBar'
import { APP_LOCK_UI_CLOSE_EVENT } from '../../appLock/api'
import { getSensitiveClipboardSnapshot, clearSensitiveClipboardOwned } from '../../appLock/sensitiveClipboard'
import type { CommandBlockSnapshot } from '../shellIntegration'
import '../../../i18n'

vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({
  readText: vi.fn(async () => null),
  writeText: vi.fn(async () => undefined),
}))

const writeTextMock = vi.mocked(pluginWriteText)

const SAMPLE_BLOCKS: CommandBlockSnapshot[] = [
  {
    id: 1,
    summary: 'echo first',
    summaryRedacted: false,
    exitCode: 0,
    startedAt: 1000,
    finishedAt: 1050,
    durationMs: 50,
    phase: 'finished',
    line: 2,
  },
  {
    id: 2,
    summary: '',
    summaryRedacted: true,
    exitCode: 1,
    startedAt: 2000,
    finishedAt: 2200,
    durationMs: 200,
    phase: 'finished',
    line: 5,
  },
]

describe('CommandBlocksBar', () => {
  beforeEach(() => {
    writeTextMock.mockReset()
    writeTextMock.mockResolvedValue(undefined)
    clearSensitiveClipboardOwned()
    ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
  })

  afterEach(() => {
    cleanup()
    clearSensitiveClipboardOwned()
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
  })

  it('无命令块且无日志活跃/报错时不渲染状态条（零高度损失）', () => {
    const { container } = render(
      <CommandBlocksBar
        blocks={[]}
        selectedBlockId={null}
        popoverOpen={false}
        logStatus={null}
        logError={null}
        logBusy={false}
        onTogglePopover={vi.fn()}
        onClosePopover={vi.fn()}
        onStepBlock={vi.fn()}
        onJumpToBlock={vi.fn()}
        onStopLog={vi.fn()}
        onRevealLogDir={vi.fn()}
        onDismissLogError={vi.fn()}
      />,
    )
    expect(container.firstChild).toBeNull()
  })

  it('复制命令走 writeClipboardText(cmd, { sensitive: true }) 并登记敏感标记', async () => {
    render(
      <CommandBlocksBar
        blocks={SAMPLE_BLOCKS}
        selectedBlockId={1}
        popoverOpen={true}
        logStatus={null}
        logError={null}
        logBusy={false}
        onTogglePopover={vi.fn()}
        onClosePopover={vi.fn()}
        onStepBlock={vi.fn()}
        onJumpToBlock={vi.fn()}
        onStopLog={vi.fn()}
        onRevealLogDir={vi.fn()}
        onDismissLogError={vi.fn()}
      />,
    )

    const item1 = screen.getByTestId('command-block-item-1')
    const copyBtn = item1.querySelector<HTMLButtonElement>('button[aria-label*="复制"]')
    expect(copyBtn).not.toBeNull()
    fireEvent.click(copyBtn!)

    await waitFor(() => {
      expect(writeTextMock).toHaveBeenCalledWith('echo first')
    })
    expect(getSensitiveClipboardSnapshot().owned).toBe(true)

    // 脱敏块禁复制
    const item2 = screen.getByTestId('command-block-item-2')
    const redactedCopyBtn = item2.querySelector<HTMLButtonElement>('button[aria-label*="复制"]')
    expect(redactedCopyBtn?.disabled).toBe(true)
  })

  it('popover 打开态按下 Ctrl+Shift+ArrowUp/Down 仍触发跳块', () => {
    const onStepBlock = vi.fn()
    render(
      <CommandBlocksBar
        blocks={SAMPLE_BLOCKS}
        selectedBlockId={2}
        popoverOpen={true}
        logStatus={null}
        logError={null}
        logBusy={false}
        onTogglePopover={vi.fn()}
        onClosePopover={vi.fn()}
        onStepBlock={onStepBlock}
        onJumpToBlock={vi.fn()}
        onStopLog={vi.fn()}
        onRevealLogDir={vi.fn()}
        onDismissLogError={vi.fn()}
      />,
    )

    fireEvent.keyDown(window, { key: 'ArrowUp', ctrlKey: true, shiftKey: true })
    expect(onStepBlock).toHaveBeenCalledWith('prev')
    fireEvent.keyDown(window, { key: 'ArrowDown', ctrlKey: true, shiftKey: true })
    expect(onStepBlock).toHaveBeenCalledWith('next')
  })

  it('app_locked 错误静默不展示错误提示，锁屏事件关闭 popover', () => {
    const onClosePopover = vi.fn()
    const { container } = render(
      <CommandBlocksBar
        blocks={[]}
        selectedBlockId={null}
        popoverOpen={true}
        logStatus={null}
        logError={'app_locked'}
        logBusy={false}
        onTogglePopover={vi.fn()}
        onClosePopover={onClosePopover}
        onStepBlock={vi.fn()}
        onJumpToBlock={vi.fn()}
        onStopLog={vi.fn()}
        onRevealLogDir={vi.fn()}
        onDismissLogError={vi.fn()}
      />,
    )
    expect(container.querySelector('[role="alert"]')).toBeNull()

    window.dispatchEvent(new Event(APP_LOCK_UI_CLOSE_EVENT))
    expect(onClosePopover).toHaveBeenCalledWith(false)
  })

  it('无命令块、无日志、仅 restoredNotice !== null 时正常渲染且清空/关闭按钮可用', () => {
    const onClearRestored = vi.fn()
    const onDismissRestored = vi.fn()
    render(
      <CommandBlocksBar
        blocks={[]}
        selectedBlockId={null}
        popoverOpen={false}
        logStatus={null}
        logError={null}
        logBusy={false}
        restoredNotice={{ truncated: true, source: 'reconnect' }}
        onClearRestored={onClearRestored}
        onDismissRestored={onDismissRestored}
        onTogglePopover={vi.fn()}
        onClosePopover={vi.fn()}
        onStepBlock={vi.fn()}
        onJumpToBlock={vi.fn()}
        onStopLog={vi.fn()}
        onRevealLogDir={vi.fn()}
        onDismissLogError={vi.fn()}
      />,
    )
    const notice = screen.getByTestId('session-restore-notice')
    expect(notice.textContent).toContain('已恢复上次滚动内容')
    expect(notice.textContent).toContain('2000')

    fireEvent.click(screen.getByTestId('session-restore-notice-clear'))
    expect(onClearRestored).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId('session-restore-notice-dismiss'))
    expect(onDismissRestored).toHaveBeenCalledTimes(1)
  })
})
