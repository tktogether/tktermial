//! 应用内文本输入对话框（M2a Task 7）：远端新建目录/重命名复用。
//!
//! 与 ConfirmDialog 同族（复用 .overlay-panel + .confirm-dialog：直角、
//! 1px --line 描边、--cell 底、160ms overlay-in），主按钮为普通主色
//! （非破坏性动作）。校验语义归调用方：validate 返回 i18n 文案即拒绝提交；
//! 初始焦点落输入框，Esc = 取消，Enter = 提交；表单 keydown 阻断全局
//! Ctrl+N/Enter 等快捷键冒泡（App 全局键位不穿透对话框）。
//!
//! 关闭即卸载正文（open=false → null）；每次打开都是全新挂载，预填值与
//! 错误态自然复位，无需在 effect 内同步 setState。

import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { isUpdatePromptOpen } from '../features/update/updateStore'

export interface TextPromptDialogProps {
  open: boolean
  title: string
  /** 字段标签（如「名称」）。 */
  label: string
  /** 预填值（重命名时为当前名）；每次打开时重置输入。 */
  initialValue?: string
  /** 返回非空错误文案即拒绝提交（文案由调用方 i18n）。 */
  validate?: (value: string) => string | null
  confirmLabel?: string
  cancelLabel?: string
  onSubmit: (value: string) => void
  onCancel: () => void
}

type PromptBodyProps = Omit<TextPromptDialogProps, 'open'>

export default function TextPromptDialog(props: TextPromptDialogProps) {
  if (!props.open) return null
  // key：同一对话框实例在打开期间换了预填值（重命名目标切换）时重置正文。
  return <PromptBody key={props.initialValue ?? ''} {...props} />
}

function PromptBody({
  title,
  label,
  initialValue = '',
  validate,
  confirmLabel,
  cancelLabel,
  onSubmit,
  onCancel,
}: PromptBodyProps) {
  const { t } = useTranslation()
  const inputRef = useRef<HTMLInputElement>(null)
  const fieldId = useId()
  const [value, setValue] = useState(initialValue)
  const [error, setError] = useState<string | null>(null)
  // 取消回调最新值（调用方通常传内联箭头）：Esc 监听只注册一次，避免每次
  // 重渲染重设监听/重选输入框。
  const cancelRef = useRef(onCancel)
  useEffect(() => {
    cancelRef.current = onCancel
  })

  // 挂载时聚焦并全选预填值（重命名可直接键入替换）；Esc = 取消。
  useEffect(() => {
    inputRef.current?.focus()
    inputRef.current?.select()
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      // 系统级更新提示优先：不关闭本对话框、不清理草稿。
      if (isUpdatePromptOpen()) return
      cancelRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const submit = (): void => {
    const message = validate?.(value) ?? null
    if (message !== null) {
      setError(message)
      return
    }
    onSubmit(value)
  }

  return (
    <div
      className="overlay-backdrop"
      // 仅点击背板本身时阻断焦点转移，避免阻塞子输入框聚焦与文本拖选。
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) e.preventDefault()
      }}
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="overlay-panel confirm-dialog prompt-dialog"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
        onKeyDown={(e) => {
          // 阻断全局快捷键冒泡（App Enter/Ctrl+N 等不在对话框内接管）；
          // Enter 的默认动作（输入框内提交表单）保留。
          if (e.key === 'Enter' || e.ctrlKey || e.metaKey || e.altKey) {
            e.stopPropagation()
          }
        }}
      >
        <h2 className="overlay-title">{title}</h2>
        <div className="field">
          <label className="field-label" htmlFor={fieldId}>
            {label}
          </label>
          <input
            ref={inputRef}
            id={fieldId}
            className="input prompt-input"
            type="text"
            value={value}
            onChange={(e) => {
              setValue(e.target.value)
              setError(null)
            }}
            onKeyDown={(e) => {
              // 输入框内 Enter 显式提交（抵消部分环境不派发隐式提交的差异；
              // 输入法组合期间的 Enter 交给输入法）。
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault()
                submit()
              }
            }}
          />
          {error !== null && (
            <p className="field-error" role="alert">
              {error}
            </p>
          )}
        </div>
        <div className="overlay-actions">
          <button type="button" className="btn" onClick={onCancel}>
            {cancelLabel ?? t('confirm.cancel')}
          </button>
          <button type="submit" className="btn btn-primary">
            {confirmLabel ?? t('confirm.ok')}
          </button>
        </div>
      </form>
    </div>
  )
}
