//! 主机指纹确认对话框（Round 10，design-spec §6 图签语法；S3 扩展变更模式）：
//! - `mode='first'`：首连（known_hosts 无记录）——标题"首次连接 · 主机指纹
//!   确认"、主机:端口行、等宽 SHA256 指纹值、[取消]/[信任并连接]；确认后
//!   写入本机记录并继续连接。
//! - `mode='changed'`：已记录指纹与服务器出示值不一致——标题"主机指纹已
//!   变更"、两组完整等宽指纹（已记录/当前出示，可选择文本）、风险说明、
//!   必选复选框（未勾选禁用更新）、[取消并断开]/[更新记录并连接]（danger
//!   面、非默认焦点）。Tab 顺序=取消→复选框→更新。
//! 关闭路径：显式按钮 / Esc（=拒绝——与 ConfirmDialog 同族交互）；背板
//! 不关闭（防误触）。

import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { useAlertDialogFocusTrap } from './useAlertDialogFocusTrap'
import { isUpdatePromptOpen } from './updatePromptGuard'

export interface HostKeyDialogProps {
  open: boolean
  /** 本次提示的关联 token：复选框/焦点按提示复位（S4）。同一内容连续出现
   * 的两条提示也因 token 不同而归零，不复用上一轮的同意。 */
  promptToken?: string
  /** 确认类别：首连（缺省）/ 指纹变更。 */
  mode?: 'first' | 'changed'
  host: string
  port: number
  /** OpenSSH 形态 SHA256 指纹串（服务器本次出示值）。 */
  fingerprint: string
  /** 已记录指纹（changed 模式必填并由弹窗显示旧值）。 */
  storedFingerprint?: string | null
  onAccept: () => void
  onReject: () => void
}

export default function HostKeyDialog({
  open,
  promptToken = '',
  mode = 'first',
  host,
  port,
  fingerprint,
  storedFingerprint,
  onAccept,
  onReject,
}: HostKeyDialogProps) {
  const { t } = useTranslation()
  // 顶层仲裁（最终评审 R2/N-03）：只有最顶层处理初始焦点、Esc 与 Tab 循环；
  // 层级同时用于背板 z-index，保证后到的指纹确认覆盖先开的确认框。
  const cancelRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const { isTop, zIndex } = useAlertDialogFocusTrap({ open, panelRef })
  // onReject 经 ref 转发：回调身份变化不触发重新聚焦/重复监听。
  const onRejectRef = useRef(onReject)
  useEffect(() => {
    onRejectRef.current = onReject
  }, [onReject])

  // 变更模式的必选确认框：每条新提示（token 或身份参数变化）都归零，
  // 避免上一轮的勾选带入下一条提示；同内容连续提示靠 token 区分（S4）。
  const identity = `${promptToken}|${open ? 'open' : 'closed'}|${mode}|${host}|${port}|${storedFingerprint ?? ''}|${fingerprint}`
  const [check, setCheck] = useState(false)
  const [checkIdentity, setCheckIdentity] = useState(identity)
  if (checkIdentity !== identity) {
    setCheckIdentity(identity)
    setCheck(false)
  }

  // 动作按压归属（S4 评审 E-1）：鼠标按下时记录当前提示 token；旧提示上
  // 按下的抬起（队列已推进）不得激活新提示。token 变化即作废旧归属，新提示
  // 在自身 mousedown 或键盘激活（detail=0）时重新解锁；双击第二击
  // （detail>1）一律忽略，避免一次双击连续接受/拒绝两条提示。
  const pressTokenRef = useRef<string | null>(null)
  useEffect(() => {
    pressTokenRef.current = null
  }, [promptToken])
  // 键盘手势归属（最终评审 R2）：Enter/Space keydown 记下起始提示 token，
  // 松开按键前该手势只作用于这一条；队列推进后残余 click（按住 Enter 的
  // 自动重复）不得答复下一条。
  const keyGestureTokenRef = useRef<string | null>(null)
  useEffect(() => {
    if (!open) {
      keyGestureTokenRef.current = null
      return
    }
    const reset = (): void => {
      keyGestureTokenRef.current = null
    }
    const onKeyUp = (e: KeyboardEvent): void => {
      if (e.key === 'Enter' || e.key === ' ') reset()
    }
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', reset)
    return () => {
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', reset)
      keyGestureTokenRef.current = null
    }
  }, [open])
  const allowAction = (e: ReactMouseEvent<HTMLButtonElement>): boolean => {
    if (e.detail > 1) return false
    if (e.detail > 0) return pressTokenRef.current === promptToken
    // 键盘/辅助技术激活（detail=0）：手势起始于另一条提示时丢弃；没有
    // 按键手势的辅助技术激活照常放行。
    return keyGestureTokenRef.current === null || keyGestureTokenRef.current === promptToken
  }
  const recordPress = (): void => {
    pressTokenRef.current = promptToken
  }

  useEffect(() => {
    if (!open || !isTop) return
    // 队列推进到下一提示时焦点回到[取消]（初始焦点契约，S4）；非顶层
    // 不抢焦点（最终评审 R2）。N-05：更新提示系统级优先，打开期间让出
    // 焦点与 Esc。N-08：Esc 监听始终注册（提示可能先于本提示打开），
    // 按键时再判断提示层，提示关闭后 Esc 自动恢复。
    if (!isUpdatePromptOpen()) cancelRef.current?.focus()
    const onKey = (e: KeyboardEvent): void => {
      // Esc 长按的自动重复不得连续拒绝多条提示（S4 评审 E-1）。
      if (e.key !== 'Escape' || e.repeat) return
      if (isUpdatePromptOpen()) return
      onRejectRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, promptToken, isTop])

  if (!open) return null

  const changed = mode === 'changed'
  const title = changed ? t('hostkey.changedTitle') : t('hostkey.title')

  return (
    // 背板 mousedown 阻断默认焦点转移：焦点保持在对话框按钮（Enter 语义稳定）。
    // zIndex 由顶层仲裁按登记顺序分配（最终评审 R2）。
    <div
      className="overlay-backdrop"
      style={{ zIndex }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) e.preventDefault()
      }}
    >
      <div
        ref={panelRef}
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
        className={`overlay-panel confirm-dialog hostkey-dialog${changed ? ' hostkey-dialog-changed' : ''}`}
        tabIndex={-1}
        onKeyDown={(e) => {
          // 非顶层不参与键盘动作：阻断 Enter/Space 的原生按钮激活与全局
          // 快捷键冒泡，避免焦点残留时触发被遮盖的按钮（最终评审 R2）。
          if (!isTop) {
            if (e.key === 'Enter' || e.key === ' ') e.preventDefault()
            if (e.key === 'Enter' || e.ctrlKey || e.metaKey || e.altKey) e.stopPropagation()
            return
          }
          // 按住 Enter 的自动重复：阻断原生重复 click（否则队列推进后同一
          // 按键手势会继续激活下一条提示的按钮）。
          if (e.key === 'Enter' && e.repeat) {
            e.preventDefault()
            e.stopPropagation()
            return
          }
          // 记录本次按键手势所属提示：detail=0 的激活只作用于当前条。
          if (e.key === 'Enter' || e.key === ' ') {
            keyGestureTokenRef.current = promptToken
          }
          if (e.key === 'Enter' || e.ctrlKey || e.metaKey || e.altKey) e.stopPropagation()
        }}
        onKeyUp={(e) => {
          if (e.key === 'Enter' || e.key === ' ') keyGestureTokenRef.current = null
        }}
      >
        <h2 className="overlay-title">{title}</h2>
        <div className="hostkey-target">{`${host}:${port}`}</div>
        {changed ? (
          <>
            <div className="hostkey-fingerprint-group">
              <div className="hostkey-fingerprint-label">{t('hostkey.storedLabel')}</div>
              <div className="hostkey-fingerprint" title={storedFingerprint ?? ''}>
                {storedFingerprint ?? '—'}
              </div>
              <div className="hostkey-fingerprint-label">{t('hostkey.presentedLabel')}</div>
              <div className="hostkey-fingerprint" title={fingerprint}>
                {fingerprint}
              </div>
            </div>
            <p className="overlay-hint">{t('hostkey.changedHint')}</p>
            <p className="overlay-hint hostkey-risk">{t('hostkey.changedRisk')}</p>
            {/* DOM 顺序=取消→复选框→更新（Tab 顺序契约）；CSS grid 把复选框
              * 排在按钮行上方（grid-template-areas），视觉为"确认门"在上、
              * 两枚动作按钮在下。 */}
            <div className="hostkey-changed-footer">
              <button
                ref={cancelRef}
                type="button"
                className="btn hostkey-cancel"
                onMouseDown={recordPress}
                onClick={(e) => {
                  if (allowAction(e)) onReject()
                }}
              >
                {t('hostkey.cancelChanged')}
              </button>
              <label className="hostkey-confirm-check checkbox-item">
                <input
                  type="checkbox"
                  checked={check}
                  onChange={(e) => setCheck(e.target.checked)}
                />
                <span>{t('hostkey.confirmCheckbox')}</span>
              </label>
              <button
                type="button"
                className="btn btn-danger hostkey-update"
                disabled={!check}
                onMouseDown={recordPress}
                onClick={(e) => {
                  if (allowAction(e)) onAccept()
                }}
              >
                {t('hostkey.update')}
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="hostkey-fingerprint" title={fingerprint}>
              {fingerprint}
            </div>
            <p className="overlay-hint">{t('hostkey.hint')}</p>
            <div className="overlay-actions">
              <button
                ref={cancelRef}
                type="button"
                className="btn"
                onMouseDown={recordPress}
                onClick={(e) => {
                  if (allowAction(e)) onReject()
                }}
              >
                {t('hostkey.cancel')}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onMouseDown={recordPress}
                onClick={(e) => {
                  if (allowAction(e)) onAccept()
                }}
              >
                {t('hostkey.trust')}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
