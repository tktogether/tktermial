//! 首连主机指纹确认对话框（Round 10，design-spec §6 图签语法）：
//! 首连（known_hosts 无记录）时由 SSH 握手挂起流程弹出——标题"首次连接 ·
//! 主机指纹确认"、主机:端口行、等宽 SHA256 指纹值、[取消]/[信任并连接]。
//! 确认放行继续连接并记录 known_hosts；拒绝中止连接且不写入。
//! 关闭路径：显式按钮 / Esc（=取消——与 ConfirmDialog 同族交互）；背板
//! 不关闭（防误触）。

import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'

export interface HostKeyDialogProps {
  open: boolean
  host: string
  port: number
  /** OpenSSH 形态 SHA256 指纹串。 */
  fingerprint: string
  onAccept: () => void
  onReject: () => void
}

export default function HostKeyDialog({
  open,
  host,
  port,
  fingerprint,
  onAccept,
  onReject,
}: HostKeyDialogProps) {
  const { t } = useTranslation()
  const cancelRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!open) return
    cancelRef.current?.focus()
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onReject()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onReject])

  if (!open) return null

  return (
    // 背板 mousedown 阻断默认焦点转移：焦点保持在对话框按钮（Enter 语义稳定）。
    <div className="overlay-backdrop" onMouseDown={(e) => e.preventDefault()}>
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label={t('hostkey.title')}
        className="overlay-panel confirm-dialog hostkey-dialog"
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.ctrlKey || e.metaKey || e.altKey) e.stopPropagation()
        }}
      >
        <h2 className="overlay-title">{t('hostkey.title')}</h2>
        <div className="hostkey-target">{`${host}:${port}`}</div>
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
      </div>
    </div>
  )
}
