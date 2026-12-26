//! 远端权限对话框（F5 Task 4）：展示当前权限/属主，输入八进制或 rwx 权限
//! 串并提交 chmod。
//!
//! - 当前值：`rwxr-xr-x` 与 4 位八进制（可含 setuid/setgid/sticky），属主
//!   只展示 `uid:gid`（缺失显示“属主未知”）；不提供 chown/chgrp；
//! - 输入：八进制（1–4 位）或 9 位权限串（可带类型前缀）；空/非法/超范围
//!   在客户端拒绝并显示明确文案，不静默降级；提交前不走默认值兜底；
//! - 保存失败：保留对话框并显示原始错误（服务器拒绝/会话断开等），由调用
//!   方决定保留目标；保存成功由调用方关闭并刷新列表；
//! - 交互：Esc/取消关闭（进行中不响应 Esc），初始焦点在输入框；阻断全局
//!   快捷键冒泡；复用 ConfirmDialog 的面板语法与 alertdialog 层级仲裁。

import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { useAlertDialogLayer } from '../../components/alertDialogStack'
import { isUpdatePromptOpen } from '../update/updateStore'
import type { RemoteEntry } from './transferApi'
import {
  formatModeOctal,
  formatModeString,
  formatOwner,
  parsePermissionInput,
  type PermissionInputResult,
} from './permissions'

export interface RemotePermissionDialogProps {
  open: boolean
  entry: RemoteEntry | null
  /** 提交进行中：禁用输入/保存并阻止 Esc 关闭。 */
  busy: boolean
  /** 服务器/会话错误原文；非空时在对话框内展示，不自动关闭。 */
  error: string | null
  /** 客户端校验/提交：mode 已通过 0..=0o7777 校验。 */
  onSave: (mode: number) => void
  onCancel: () => void
}

/** 输入校验错误 → i18n key。 */
const INPUT_ERROR_KEYS = {
  empty: 'sftp.permissionInputRequired',
  invalid: 'sftp.permissionInputInvalid',
  'out-of-range': 'sftp.permissionInputOutOfRange',
} as const

type PermissionBodyProps = Omit<RemotePermissionDialogProps, 'open' | 'entry'> & {
  entry: RemoteEntry
}

function PermissionBody({
  entry,
  busy,
  error,
  onSave,
  onCancel,
}: PermissionBodyProps) {
  const { t } = useTranslation()
  const inputId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const panelRef = useRef<HTMLFormElement>(null)
  const [value, setValue] = useState(() => formatModeOctal(entry.mode) ?? '')
  const [inputError, setInputError] = useState<string | null>(null)
  const { isTop, zIndex } = useAlertDialogLayer(true)
  const cancelRef = useRef(onCancel)
  useEffect(() => {
    cancelRef.current = onCancel
  })

  const modeText = formatModeString(entry.mode) ?? t('sftp.permissionUnknown')
  const octalText = formatModeOctal(entry.mode) ?? t('sftp.permissionUnknown')
  const ownerText = formatOwner(entry.uid, entry.gid)

  // 打开时聚焦并全选当前权限输入（直接键入替换）。
  useEffect(() => {
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [])

  // 保存中所有控件 disabled：焦点落到面板自身，保持对话框内焦点与 Tab 陷阱。
  useEffect(() => {
    if (busy) panelRef.current?.focus()
  }, [busy])

  // Esc 关闭（进行中不关闭，避免提交中丢失上下文）；仅顶层响应。
  useEffect(() => {
    if (!isTop) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      // 系统级更新提示优先：不拦截、不关闭本对话框、不丢权限输入。
      if (isUpdatePromptOpen()) return
      event.stopPropagation()
      if (!busy) cancelRef.current()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [busy, isTop])

  const submit = (): void => {
    if (busy) return
    const result: PermissionInputResult = parsePermissionInput(value)
    if (!result.ok) {
      setInputError(t(INPUT_ERROR_KEYS[result.reason]))
      return
    }
    setInputError(null)
    onSave(result.mode)
  }

  /** Tab 在对话框内循环（与现有 dialog 的初始焦点/键盘阻断一致的小步增强）。 */
  const trapFocus = (event: ReactKeyboardEvent<HTMLFormElement>): void => {
    if (event.key !== 'Tab') return
    const panel = panelRef.current
    const focusables = Array.from(
      panel?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), [href], select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ) ?? [],
    )
    if (focusables.length === 0) {
      event.preventDefault()
      panel?.focus()
      return
    }
    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    const active = document.activeElement
    if (active === panel || active === null || !panel?.contains(active)) {
      event.preventDefault()
      ;(event.shiftKey ? last : first).focus()
    } else if (event.shiftKey && active === first) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && active === last) {
      event.preventDefault()
      first.focus()
    }
  }

  return (
    <div
      className="overlay-backdrop"
      style={{ zIndex }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) event.preventDefault()
      }}
    >
      <form
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={t('sftp.permissionTitle')}
        aria-busy={busy}
        tabIndex={-1}
        className="overlay-panel confirm-dialog permission-dialog"
        noValidate
        data-testid="remote-permission-dialog"
        onSubmit={(event) => {
          event.preventDefault()
          submit()
        }}
        onKeyDown={(event) => {
          trapFocus(event)
          if (event.key === 'Enter' || event.ctrlKey || event.metaKey || event.altKey) {
            event.stopPropagation()
          }
        }}
      >
        <h2 className="overlay-title">{t('sftp.permissionTitle')}</h2>
        <dl className="permission-meta">
          <div className="permission-meta-row">
            <dt>{t('sftp.permissionTarget')}</dt>
            <dd className="permission-path" data-testid="permission-path">
              {entry.path}
            </dd>
          </div>
          <div className="permission-meta-row">
            <dt>{t('sftp.permissionCurrent')}</dt>
            <dd>
              <span className="permission-mode" data-testid="permission-current-mode">
                {modeText}
              </span>
              <span className="permission-octal" data-testid="permission-current-octal">
                {octalText}
              </span>
            </dd>
          </div>
          <div className="permission-meta-row">
            <dt>{t('sftp.permissionOwner')}</dt>
            <dd className="permission-owner" data-testid="permission-owner">
              {ownerText ?? t('sftp.permissionOwnerUnknown')}
            </dd>
          </div>
        </dl>
        <div className="field">
          <label className="field-label" htmlFor={inputId}>
            {t('sftp.permissionInputLabel')}
          </label>
          <input
            ref={inputRef}
            id={inputId}
            className="input prompt-input"
            type="text"
            data-testid="permission-input"
            spellCheck={false}
            autoComplete="off"
            placeholder={t('sftp.permissionPlaceholder')}
            value={value}
            disabled={busy}
            onChange={(event) => {
              setValue(event.target.value)
              setInputError(null)
            }}
            onKeyDown={(event) => {
              // 输入法组合期间的 Enter 交给输入法，不得提交表单。
              if (event.key === 'Enter' && event.nativeEvent.isComposing) {
                event.preventDefault()
                return
              }
              if (event.key === 'Enter' || event.ctrlKey || event.metaKey || event.altKey) {
                event.stopPropagation()
              }
            }}
          />
          <p className="field-hint">{t('sftp.permissionInputHint')}</p>
          {inputError !== null && (
            <p className="field-error" role="alert" data-testid="permission-input-error">
              {inputError}
            </p>
          )}
        </div>
        {error !== null && (
          <p className="overlay-error" role="alert" data-testid="permission-save-error">
            {t('sftp.permissionSaveFailed', { reason: error })}
          </p>
        )}
        <div className="overlay-actions">
          <button
            type="button"
            className="btn"
            onClick={onCancel}
            disabled={busy}
            data-testid="permission-cancel"
          >
            {t('confirm.cancel')}
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={busy}
            data-testid="permission-save"
          >
            {busy ? t('sftp.permissionSaving') : t('sftp.permissionSave')}
          </button>
        </div>
      </form>
    </div>
  )
}

export default function RemotePermissionDialog(props: RemotePermissionDialogProps) {
  if (!props.open || props.entry === null) return null
  return <PermissionBody key={props.entry.path} {...props} entry={props.entry} />
}