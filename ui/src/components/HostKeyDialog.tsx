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

import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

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
  const cancelRef = useRef<HTMLButtonElement>(null)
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

  useEffect(() => {
    if (!open) return
    // 队列推进到下一提示时焦点回到[取消]（初始焦点契约，S4）。
    cancelRef.current?.focus()
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onRejectRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, promptToken])

  if (!open) return null

  const changed = mode === 'changed'
  const title = changed ? t('hostkey.changedTitle') : t('hostkey.title')

  return (
    // 背板 mousedown 阻断默认焦点转移：焦点保持在对话框按钮（Enter 语义稳定）。
    <div className="overlay-backdrop" onMouseDown={(e) => e.preventDefault()}>
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label={title}
        className={`overlay-panel confirm-dialog hostkey-dialog${changed ? ' hostkey-dialog-changed' : ''}`}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.ctrlKey || e.metaKey || e.altKey) e.stopPropagation()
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
                onClick={onReject}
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
                onClick={onAccept}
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
              <button ref={cancelRef} type="button" className="btn" onClick={onReject}>
                {t('hostkey.cancel')}
              </button>
              <button type="button" className="btn btn-primary" onClick={onAccept}>
                {t('hostkey.trust')}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
