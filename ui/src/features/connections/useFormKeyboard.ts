//! 连接/凭证表单共享键盘与焦点行为（S7 评审轮次 1）：
//! - Esc 走窗口级监听：焦点在表单、面板空白或 body 时均可关闭当前覆盖层；
//!   顶层 alertdialog 打开时让给对话框；保存中（或共享确认未决）不关闭、
//!   不提交且阻断传播；忽略自动重复；真实卸载时恢复打开表单前的焦点。
//! - Enter 在单行文本输入内显式 requestSubmit（复用表单 onSubmit 防重入）；
//!   textarea 不拦截，保留换行；输入法组合期间的 Enter 交给输入法。
//!
//! 捕获阶段注册：当前覆盖层先于 App 的指纹详情/known_hosts window 级 Esc
//! 监听处理；关闭时 stopPropagation 避免其他层重复关闭。StrictMode 的
//! effect 重放不恢复焦点（表单 DOM 仍在文档内）。

import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { isUpdatePromptOpen } from '../update/updateStore'

/** 单行文本类输入（Enter = 提交表单）；textarea 不在其列，保持换行。 */
const TEXT_INPUT_TYPES = new Set(['text', 'search', 'email', 'url', 'tel', 'password', 'number'])

export function isTextInput(element: EventTarget | null): element is HTMLInputElement {
  return element instanceof HTMLInputElement && TEXT_INPUT_TYPES.has(element.type)
}

export interface FormKeyboardOptions {
  /** 保存中（读 ref，避免闭包滞后于防重入状态）。 */
  savingRef: { current: boolean }
  /** 保存之外的阻塞条件（如共享凭证待确认）：true 时 Esc 不关闭。 */
  blocked?: () => boolean
  onCancel: () => void
}

export function useFormKeyboard({ savingRef, blocked, onCancel }: FormKeyboardOptions) {
  const formRef = useRef<HTMLFormElement>(null)
  // 回调经 ref 转发：内联箭头函数的身份变化不重新注册 window 监听。
  const onCancelRef = useRef(onCancel)
  const blockedRef = useRef(blocked)
  // 打开表单前的焦点在 render 阶段捕获（早于 autoFocus 的提交期聚焦）。
  const [previousFocus] = useState<Element | null>(() => document.activeElement)

  useEffect(() => {
    onCancelRef.current = onCancel
    blockedRef.current = blocked
  })

  useEffect(() => {
    const form = formRef.current
    const onKey = (e: globalThis.KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      // 系统级更新提示层优先：本层不拦截、不关闭、不丢草稿，事件交给
      // UpdateDialog 的 Esc 处理（下载/安装中它自己也不关闭）。
      if (isUpdatePromptOpen()) return
      // 顶层确认/指纹对话框优先；本层不拦截，事件继续交给对话框监听。
      if (document.querySelector('[role="alertdialog"]') !== null) return
      // 保存中（或共享确认未决）：不关闭、不提交、不外传。
      if (savingRef.current || blockedRef.current?.() === true) {
        e.preventDefault()
        e.stopPropagation()
        return
      }
      // 长按 Esc 的自动重复只处理首击。
      if (e.repeat) return
      e.preventDefault()
      e.stopPropagation()
      onCancelRef.current()
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      // 真实卸载才恢复焦点；StrictMode 的 effect 重放中表单仍在文档内。
      if (form !== null && form.isConnected) return
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) {
        previousFocus.focus()
      }
    }
  }, [savingRef, previousFocus])

  /** 表单层 keydown：单行文本 Enter 提交（Esc 已由 window 监听统一处理）。 */
  const onKeyDown = (e: ReactKeyboardEvent<HTMLFormElement>): void => {
    if (e.key !== 'Enter' || e.ctrlKey || e.metaKey || e.altKey) return
    if (e.nativeEvent.isComposing || !isTextInput(e.target)) return
    e.preventDefault()
    e.currentTarget.requestSubmit()
  }

  return { formRef, onKeyDown }
}
