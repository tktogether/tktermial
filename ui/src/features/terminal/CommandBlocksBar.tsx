//! M3 B6（M3b-3）终端轻量顶部增强状态条（28px）与命令块弹出层。
//!
//! 约束：
//! - 仅在检测到 `OSC 133` 命令块或会话日志活跃/报错时渲染（普通终端零高度损失）；
//! - 弹出层 `role="dialog"`，尺寸 `min(420px, calc(100vw - 32px))` × `min(360px, 60vh)`；
//! - 复制命令必走 `writeClipboardText(cmd, { sensitive: true })`（对齐 60s 锁屏清理）；
//! - 打开态按下 `Ctrl+Shift+ArrowUp/Down` 同样跳块并保持/回焦终端；
//! - 锁屏 / Esc / alertdialog / 更新提示 / 命令面板打开时立即关闭。

import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown, ChevronUp, Copy, FolderOpen, List, Square, X } from 'lucide-react'
import { ALERT_DIALOG_OPEN_EVENT } from '../../components/alertDialogStack'
import { UPDATE_PROMPT_OPEN_EVENT } from '../../components/updatePromptGuard'
import { QUICK_COMMAND_PALETTE_OPEN_EVENT } from '../../components/quickCommandPaletteGuard'
import { APP_LOCK_UI_CLOSE_EVENT } from '../appLock/api'
import { writeClipboardText } from './clipboard'
import type { CommandBlockSnapshot } from './shellIntegration'
import {
  formatLogBytes,
  sessionLogErrorMessageKey,
  type SessionLogErrorCode,
  type SessionLogStatusDto,
} from '../sessionLog/api'

export interface RestoredNoticeState {
  readonly truncated: boolean
  readonly source: 'reconnect' | 'snapshot'
}

export interface RestoreFeedbackState {
  readonly kind: 'info' | 'error'
  readonly messageKey: string
}

export interface CommandBlocksBarProps {
  readonly blocks: readonly CommandBlockSnapshot[]
  readonly selectedBlockId: number | null
  readonly popoverOpen: boolean
  readonly logStatus: SessionLogStatusDto | null
  readonly logError: SessionLogErrorCode | null
  readonly logBusy: boolean
  readonly restoredNotice?: RestoredNoticeState | null
  readonly restoreFeedback?: RestoreFeedbackState | null
  readonly onClearRestored?: () => void
  readonly onDismissRestored?: () => void
  readonly onDismissRestoreFeedback?: () => void
  readonly onTogglePopover: () => void
  readonly onClosePopover: (restoreFocus: boolean) => void
  readonly onStepBlock: (direction: 'prev' | 'next') => void
  readonly onJumpToBlock: (block: CommandBlockSnapshot) => void
  readonly onStopLog: () => void
  readonly onRevealLogDir: () => void
  readonly onDismissLogError: () => void
}

function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return '—'
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

function latestExitCode(blocks: readonly CommandBlockSnapshot[]): number | null {
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (blocks[i].exitCode !== null) return blocks[i].exitCode
  }
  return null
}

export default function CommandBlocksBar({
  blocks,
  selectedBlockId,
  popoverOpen,
  logStatus,
  logError,
  logBusy,
  restoredNotice = null,
  restoreFeedback = null,
  onClearRestored,
  onDismissRestored,
  onDismissRestoreFeedback,
  onTogglePopover,
  onClosePopover,
  onStepBlock,
  onJumpToBlock,
  onStopLog,
  onRevealLogDir,
  onDismissLogError,
}: CommandBlocksBarProps) {
  const { t } = useTranslation()
  const popoverRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)

  const logActive = logStatus?.state === 'active'
  const logCapReached = logStatus?.state === 'stopped_cap_reached'
  const effectiveLogError: SessionLogErrorCode | null =
    logError !== null && logError !== 'app_locked'
      ? logError
      : logStatus?.error !== undefined && logStatus.error !== 'app_locked'
        ? logStatus.error
        : null
  const showLogSection = logActive || logCapReached || effectiveLogError !== null
  const visible =
    blocks.length > 0 ||
    showLogSection ||
    restoredNotice !== null ||
    restoreFeedback !== null

  // 弹出层打开期间：Esc / 系统事件 / 外部点击关闭；Ctrl+Shift+ArrowUp/Down 仍跳块并回焦终端。
  useEffect(() => {
    if (!popoverOpen) return
    const closeNoFocus = (): void => onClosePopover(false)
    const onPointerDown = (e: PointerEvent): void => {
      const target = e.target
      if (
        popoverRef.current !== null &&
        target instanceof Node &&
        popoverRef.current.contains(target)
      ) {
        return
      }
      if (
        triggerRef.current !== null &&
        target instanceof Node &&
        triggerRef.current.contains(target)
      ) {
        return
      }
      onClosePopover(false)
    }
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.isComposing) return
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onClosePopover(true)
        return
      }
      if (
        e.ctrlKey &&
        e.shiftKey &&
        !e.altKey &&
        !e.metaKey &&
        (e.key === 'ArrowUp' || e.key === 'ArrowDown')
      ) {
        e.preventDefault()
        e.stopPropagation()
        onStepBlock(e.key === 'ArrowUp' ? 'prev' : 'next')
      }
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener(APP_LOCK_UI_CLOSE_EVENT, closeNoFocus)
    window.addEventListener(ALERT_DIALOG_OPEN_EVENT, closeNoFocus)
    window.addEventListener(UPDATE_PROMPT_OPEN_EVENT, closeNoFocus)
    window.addEventListener(QUICK_COMMAND_PALETTE_OPEN_EVENT, closeNoFocus)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener(APP_LOCK_UI_CLOSE_EVENT, closeNoFocus)
      window.removeEventListener(ALERT_DIALOG_OPEN_EVENT, closeNoFocus)
      window.removeEventListener(UPDATE_PROMPT_OPEN_EVENT, closeNoFocus)
      window.removeEventListener(QUICK_COMMAND_PALETTE_OPEN_EVENT, closeNoFocus)
    }
  }, [popoverOpen, onClosePopover, onStepBlock])

  if (!visible) return null

  const lastCode = latestExitCode(blocks)
  const exitToneClass =
    lastCode === null ? 'tone-unknown' : lastCode === 0 ? 'tone-ok' : 'tone-fail'

  return (
    <div className="terminal-enhance-bar" data-testid="terminal-enhance-bar">
      <div className="terminal-enhance-left">
        {blocks.length > 0 && (
          <>
            <button
              type="button"
              className="enhance-icon-btn"
              aria-label={t('commandBlocks.prev')}
              title={t('commandBlocks.prevHint')}
              data-testid="command-blocks-prev"
              onClick={() => onStepBlock('prev')}
            >
              <ChevronUp size={14} strokeWidth={1.75} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="enhance-icon-btn"
              aria-label={t('commandBlocks.next')}
              title={t('commandBlocks.nextHint')}
              data-testid="command-blocks-next"
              onClick={() => onStepBlock('next')}
            >
              <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />
            </button>
            <span
              className={`enhance-exit-badge ${exitToneClass}`}
              data-testid="command-blocks-exit-badge"
              title={t('commandBlocks.latestExitTitle')}
            >
              {lastCode === null ? t('commandBlocks.exitUnknown') : `exit ${lastCode}`}
            </span>
            <button
              ref={triggerRef}
              type="button"
              className="enhance-pill-btn"
              aria-expanded={popoverOpen}
              aria-haspopup="dialog"
              data-testid="command-blocks-toggle"
              onClick={onTogglePopover}
            >
              <List size={13} strokeWidth={1.75} aria-hidden="true" />
              <span>{t('commandBlocks.toggle', { count: blocks.length })}</span>
            </button>
          </>
        )}
      </div>

      <div className="terminal-enhance-right">
        {restoreFeedback !== null && (
          <div
            className="enhance-restore-notice"
            role={restoreFeedback.kind === 'error' ? 'alert' : 'status'}
            data-testid="session-restore-feedback"
          >
            <span
              className={
                restoreFeedback.kind === 'error'
                  ? 'enhance-log-error-text'
                  : 'enhance-restore-text'
              }
            >
              {t(restoreFeedback.messageKey)}
            </span>
            {onDismissRestoreFeedback !== undefined && (
              <button
                type="button"
                className="enhance-icon-btn"
                aria-label={t('sessionRestore.dismissFeedback')}
                data-testid="session-restore-feedback-dismiss"
                onClick={onDismissRestoreFeedback}
              >
                <X size={13} strokeWidth={1.75} aria-hidden="true" />
              </button>
            )}
          </div>
        )}
        {restoredNotice !== null && (
          <div className="enhance-restore-notice" data-testid="session-restore-notice">
            <span className="enhance-restore-text">
              {restoredNotice.truncated
                ? t('sessionRestore.noticeRestoredTruncated')
                : t('sessionRestore.noticeRestored')}
            </span>
            {onClearRestored !== undefined && (
              <button
                type="button"
                className="enhance-pill-btn"
                data-testid="session-restore-notice-clear"
                onClick={onClearRestored}
              >
                {t('sessionRestore.noticeClear')}
              </button>
            )}
            {onDismissRestored !== undefined && (
              <button
                type="button"
                className="enhance-icon-btn"
                aria-label={t('sessionRestore.noticeDismiss')}
                data-testid="session-restore-notice-dismiss"
                onClick={onDismissRestored}
              >
                <X size={13} strokeWidth={1.75} aria-hidden="true" />
              </button>
            )}
          </div>
        )}
        {logActive && logStatus !== null && (
          <div className="enhance-log-active" data-testid="session-log-active-indicator">
            <span className="enhance-log-dot" aria-hidden="true" />
            <span className="enhance-log-text">
              {t('sessionLog.recording', { size: formatLogBytes(logStatus.bytesWritten) })}
            </span>
            <button
              type="button"
              className="enhance-pill-btn"
              disabled={logBusy}
              data-testid="session-log-stop-btn"
              onClick={onStopLog}
            >
              <Square size={11} strokeWidth={2} aria-hidden="true" />
              <span>{t('sessionLog.stop')}</span>
            </button>
          </div>
        )}
        {!logActive && logCapReached && (
          <div className="enhance-log-notice" data-testid="session-log-cap-notice">
            <span className="enhance-log-warn-text">{t('sessionLog.capReached')}</span>
            <button
              type="button"
              className="enhance-pill-btn"
              data-testid="session-log-reveal-dir-btn"
              onClick={onRevealLogDir}
            >
              <FolderOpen size={12} strokeWidth={1.75} aria-hidden="true" />
              <span>{t('sessionLog.revealDirShort')}</span>
            </button>
          </div>
        )}
        {!logActive && !logCapReached && effectiveLogError !== null && (
          <div className="enhance-log-notice" role="alert" data-testid="session-log-error-notice">
            <span className="enhance-log-error-text">
              {t(sessionLogErrorMessageKey(effectiveLogError))}
            </span>
            <button
              type="button"
              className="enhance-pill-btn"
              onClick={onRevealLogDir}
            >
              <FolderOpen size={12} strokeWidth={1.75} aria-hidden="true" />
              <span>{t('sessionLog.revealDirShort')}</span>
            </button>
            <button
              type="button"
              className="enhance-icon-btn"
              aria-label={t('sessionLog.dismissError')}
              onClick={onDismissLogError}
            >
              <X size={13} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </div>
        )}
      </div>

      {popoverOpen && (
        <div
          ref={popoverRef}
          role="dialog"
          aria-modal="false"
          aria-label={t('commandBlocks.dialogLabel')}
          className="command-blocks-popover"
          data-testid="command-blocks-popover"
        >
          <div className="command-blocks-popover-head">
            <span className="command-blocks-popover-title">
              {t('commandBlocks.dialogTitle', { count: blocks.length })}
            </span>
            <button
              type="button"
              className="enhance-icon-btn"
              aria-label={t('commandBlocks.close')}
              onClick={() => onClosePopover(true)}
            >
              <X size={14} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </div>
          <ul className="command-blocks-list" data-testid="command-blocks-list">
            {[...blocks].reverse().map((block) => {
              const exitCls =
                block.exitCode === null
                  ? 'tone-unknown'
                  : block.exitCode === 0
                    ? 'tone-ok'
                    : 'tone-fail'
              const isSelected = selectedBlockId === block.id
              const canCopy = !block.summaryRedacted && block.summary.length > 0
              return (
                <li
                  key={block.id}
                  className={`command-block-item${isSelected ? ' is-selected' : ''}`}
                  data-testid={`command-block-item-${block.id}`}
                >
                  <div className="command-block-main">
                    <span
                      className={`command-block-summary${block.summaryRedacted ? ' is-redacted' : ''}`}
                      title={block.summaryRedacted ? undefined : block.summary}
                    >
                      {block.summaryRedacted
                        ? t('commandBlocks.redacted')
                        : block.summary.length > 0
                          ? block.summary
                          : t('commandBlocks.emptySummary')}
                    </span>
                    <div className="command-block-meta">
                      <span className={`enhance-exit-badge ${exitCls}`}>
                        {block.exitCode === null
                          ? t('commandBlocks.exitUnknown')
                          : `exit ${block.exitCode}`}
                      </span>
                      <span className="command-block-duration">
                        {formatDuration(block.durationMs)}
                      </span>
                    </div>
                  </div>
                  <div className="command-block-actions">
                    <button
                      type="button"
                      className="btn enhance-action-btn"
                      disabled={block.line === null}
                      onClick={() => onJumpToBlock(block)}
                    >
                      {t('commandBlocks.jump')}
                    </button>
                    <button
                      type="button"
                      className="btn enhance-action-btn"
                      disabled={!canCopy}
                      aria-label={t('commandBlocks.copyAria')}
                      onClick={() => {
                        if (!canCopy) return
                        // D-SH-3：复制命令走 sensitive: true 对齐 60s 锁屏清理。
                        void writeClipboardText(block.summary, { sensitive: true })
                      }}
                    >
                      <Copy size={12} strokeWidth={1.75} aria-hidden="true" />
                      <span>{t('commandBlocks.copy')}</span>
                    </button>
                  </div>
                </li>
              )
            })}
          </ul>
        </div>
      )}
    </div>
  )
}
