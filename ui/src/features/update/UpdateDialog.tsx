//! 更新提示对话框（Task 4）：available / downloading / installing / error 四态
//! （idle/checking/up-to-date 不渲染）。
//!
//! 行为边界：
//! - 状态与动作全部来自 `useUpdateStore`，本组件不直接 import Tauri 插件；
//! - `promptOpen=false` 或 phase 为 idle/checking/up-to-date 时返回 `null`；
//! - 下载/安装阶段不可关闭：无取消/稍后/跳过，Esc 与背板点击均无效；
//! - 更新说明按纯文本渲染（React 文本节点），最多 4000 字符，超出截断并
//!   提示；`white-space: pre-wrap` 保留换行；不解析 HTML/Markdown；
//! - 错误只按 code 映射固定文案，绝不渲染 `UpdateStoreError.message`；
//! - 会话计数取 `useWorkspace.tabs` 中 status 为 negotiating|established 的
//!   pane 总数；>0 时提示安装将关闭这些会话；
//! - 打开聚焦主按钮；Esc 在可关闭状态等同“稍后”。

import { useEffect, useId, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import OverlayBackdrop from '../../components/OverlayBackdrop'
import { notifyUpdatePromptOpen } from '../../components/updatePromptGuard'
import { useModalFocusTrap } from '../../components/useModalFocusTrap'
import { useWorkspace } from '../../stores/workspace'
import { useUpdateStore, type UpdateStoreState } from './updateStore'
import type { UpdateErrorCode } from './updateClient'

/** 更新说明最大字符数（按 Unicode 码点计；超出截断）。 */
const UPDATE_NOTES_MAX_CHARS = 4000

/**
 * 更新提示容器层级（N-05 裁定）：内容 < 设置/总览 40 < alertdialog 45 <
 * vault 50 < 更新提示 55 < CloseAsk/右键菜单 60。更新提示打开期间为系统级
 * 顶层，接管 Tab/Esc/焦点；下层 alertdialog 让出。
 */
export const UPDATE_PROMPT_Z_INDEX = 55

/** 活动会话状态：协商中与已建立（安装会关闭它们）。 */
const ACTIVE_SESSION_STATUSES = new Set(['negotiating', 'established'])

/** 统计全部页签中活动会话数。 */
function countActiveSessions(
  tabs: readonly { panes: readonly { status: string }[] }[],
): number {
  let count = 0
  for (const tab of tabs) {
    for (const pane of tab.panes) {
      if (ACTIVE_SESSION_STATUSES.has(pane.status)) count += 1
    }
  }
  return count
}

/** 错误码 → i18n key（不渲染原始错误字符串）。 */
function updateErrorMessageKey(code: UpdateErrorCode): string {
  switch (code) {
    case 'network':
      return 'update.errorNetwork'
    case 'signature':
      return 'update.errorSignature'
    case 'http':
      return 'update.errorHttp'
    case 'io':
      return 'update.errorIo'
    default:
      return 'update.errorUnknown'
  }
}

/** 字节数 → 可读大小（B/KB/MB/GB/TB，一位小数）。 */
function formatUpdateBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB'] as const
  let amount = value
  let unit = 0
  while (amount >= 1024 && unit < units.length - 1) {
    amount /= 1024
    unit += 1
  }
  return unit === 0
    ? `${Math.round(amount)} ${units[unit]}`
    : `${amount.toFixed(1)} ${units[unit]}`
}

/** 可关闭状态：仅 available / error；下载与安装进行中不可关闭。 */
function isDismissable(phase: UpdateStoreState['phase']): boolean {
  return phase === 'available' || phase === 'error'
}

export default function UpdateDialog() {
  const { t } = useTranslation()
  const titleId = useId()
  const panelRef = useRef<HTMLDivElement>(null)
  const primaryRef = useRef<HTMLButtonElement>(null)

  const phase = useUpdateStore((state) => state.phase)
  const info = useUpdateStore((state) => state.info)
  const progress = useUpdateStore((state) => state.progress)
  const error = useUpdateStore((state) => state.error)
  const promptOpen = useUpdateStore((state) => state.promptOpen)
  const tabs = useWorkspace((state) => state.tabs)

  const visible =
    promptOpen &&
    phase !== 'idle' &&
    phase !== 'checking' &&
    phase !== 'up-to-date'
  const locked = phase === 'downloading' || phase === 'installing'

  // N-09：提示可见即派发“更新提示打开”事件，固定 60 层右键菜单监听后
  // 关闭并回焦来源。必须声明在 useModalFocusTrap 之前：菜单先把焦点还给
  // 来源，焦点陷阱随后记录入口并接管焦点；提示关闭时入口仍是来源元素。
  useEffect(() => {
    if (!visible) return
    notifyUpdatePromptOpen()
  }, [visible])

  useModalFocusTrap({
    open: visible,
    panelRef,
    initialFocusRef: primaryRef,
    // N-05：更新提示为系统级顶层（z=55），即使存在 alertdialog 也由本层
    // 接管焦点/Tab；下层 alertdialog 通过 isUpdatePromptOpen 让出。
    // CloseAsk/右键菜单固定 60 层高于更新提示：CloseAsk 打开时仍让出。
    yieldToAlertDialogs: false,
    yieldSelector: '.close-ask-dialog',
  })

  // 进入下载/安装后原主按钮卸载或禁用：焦点收回面板，避免落到 body。
  useEffect(() => {
    if (!locked) return
    panelRef.current?.focus()
  }, [locked])

  // Esc：可关闭状态等同“稍后”；下载/安装中无效。N-05：更新提示系统级
  // 优先，存在 alertdialog 时同样处理（下层已让出）；CloseAsk(60) 高于
  // 更新提示(55)，其打开时让出。
  useEffect(() => {
    if (!visible || !isDismissable(phase)) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      if (event.isComposing) return
      if (document.querySelector('.close-ask-dialog') !== null) return
      event.preventDefault()
      useUpdateStore.getState().dismiss()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [phase, visible])

  if (!visible) return null

  const dismiss = (): void => {
    if (!isDismissable(useUpdateStore.getState().phase)) return
    useUpdateStore.getState().dismiss()
  }

  /** 错误态重试：检查失败（无 info）重新手动检查；下载/安装失败重新下载。 */
  const retry = (): void => {
    const state = useUpdateStore.getState()
    if (state.info !== null) {
      void state.downloadAndInstall()
    } else {
      void state.check(true)
    }
  }

  const sessionCount = countActiveSessions(tabs)
  const notesText = info?.notes ?? ''
  // 先按 UTF-16 预裁剪到 2×上限 + 2：每个码点最多 2 个 code unit，可保证
  // 超长说明在 Array.from 之前就被截断，不把极大文本整串展开成数组。
  const notesPreviewUnits = UPDATE_NOTES_MAX_CHARS * 2 + 2
  const notesPreview =
    notesText.length > notesPreviewUnits
      ? notesText.slice(0, notesPreviewUnits)
      : notesText
  const notesPreviewChars = Array.from(notesPreview)
  const notesTruncated =
    notesPreview.length < notesText.length ||
    notesPreviewChars.length > UPDATE_NOTES_MAX_CHARS
  const notesVisible = notesTruncated
    ? notesPreviewChars.slice(0, UPDATE_NOTES_MAX_CHARS).join('')
    : notesText
  const hasNotes = notesText.trim() !== ''
  const dateText =
    info !== null && info.date !== null ? info.date.trim() : ''

  const infoVersion = info?.version ?? ''
  const dialogTitle =
    phase === 'downloading' && infoVersion !== ''
      ? t('update.downloadingTitle', { version: infoVersion })
      : phase === 'installing' && infoVersion !== ''
        ? t('update.installingTitle', { version: infoVersion })
        : phase === 'error'
          ? infoVersion !== ''
            ? t('update.errorTitleWithVersion', { version: infoVersion })
            : t('update.errorTitle')
          : t('update.title')

  const received = progress?.received ?? 0
  const total = progress?.total ?? null
  const percent =
    total !== null && total > 0
      ? Math.min(100, Math.max(0, (received / total) * 100))
      : 0

  return (
    <OverlayBackdrop
      onCancel={dismiss}
      locked={locked}
      zIndex={UPDATE_PROMPT_Z_INDEX}
    >
      <div
        ref={panelRef}
        className="overlay-panel update-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <h2 className="overlay-title" id={titleId}>
          {dialogTitle}
        </h2>

        {phase === 'available' && info !== null && (
          <>
            <h3 className="update-version">
              {t('update.availableTitle', { version: info.version })}
            </h3>
            {dateText !== '' && (
              <p className="update-date">{t('update.date', { date: dateText })}</p>
            )}
            <div className="update-notes-block">
              <span className="update-notes-label">{t('update.notes')}</span>
              {hasNotes ? (
                <div className="update-notes" data-testid="update-notes">
                  {notesVisible}
                </div>
              ) : (
                <p className="update-notes-empty">{t('update.noNotes')}</p>
              )}
              {notesTruncated && (
                <p className="update-notes-truncated">
                  {t('update.notesTruncated')}
                </p>
              )}
            </div>
            <p className="update-session-warning">
              {sessionCount > 0
                ? t('update.sessionWarning', { count: sessionCount })
                : t('update.installWarning')}
            </p>
            <div className="overlay-actions update-actions">
              <button
                type="button"
                className="btn update-action-secondary"
                onClick={() => useUpdateStore.getState().skip()}
              >
                {t('update.skipVersion')}
              </button>
              <button
                type="button"
                className="btn update-action-secondary"
                onClick={dismiss}
              >
                {t('update.later')}
              </button>
              <button
                ref={primaryRef}
                type="button"
                className="btn btn-primary update-action-primary"
                onClick={() => void useUpdateStore.getState().downloadAndInstall()}
              >
                {t('update.downloadAndInstall')}
              </button>
            </div>
          </>
        )}

        {phase === 'downloading' && (
          <div className="update-progress-block">
            <div
              className="update-progress"
              role="progressbar"
              aria-label={t('update.downloading')}
              aria-valuemin={0}
              aria-valuemax={total ?? undefined}
              aria-valuenow={total !== null ? Math.min(received, total) : undefined}
            >
              <div
                className="update-progress-fill"
                style={{ width: `${percent}%` }}
              />
            </div>
            <p className="update-progress-text" data-testid="update-progress-text">
              {total !== null
                ? t('update.progress', {
                    received: formatUpdateBytes(received),
                    total: formatUpdateBytes(total),
                  })
                : t('update.progressUnknown', {
                    received: formatUpdateBytes(received),
                  })}
            </p>
            <div className="overlay-actions update-actions">
              <button
                type="button"
                className="btn btn-primary update-action-primary"
                disabled
                ref={primaryRef}
              >
                {t('update.downloading')}
              </button>
            </div>
          </div>
        )}

        {phase === 'installing' && (
          <p className="update-state-text" role="status">
            {t('update.installing')}
          </p>
        )}

        {phase === 'error' && (
          <>
            <p className="overlay-error" role="alert">
              {error === null
                ? t('update.errorUnknown')
                : t(updateErrorMessageKey(error.code))}
            </p>
            <div className="overlay-actions update-actions">
              <button
                type="button"
                className="btn update-action-secondary"
                onClick={dismiss}
              >
                {t('update.later')}
              </button>
              <button
                ref={primaryRef}
                type="button"
                className="btn btn-primary update-action-primary"
                onClick={retry}
              >
                {t('update.retry')}
              </button>
            </div>
          </>
        )}
      </div>
    </OverlayBackdrop>
  )
}
