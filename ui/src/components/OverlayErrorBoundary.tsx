//! 懒加载覆盖层错误边界（Track B Task B1 / I-2）：
//! 捕获 React.lazy chunk 加载失败或覆盖层渲染异常，以应用内 OverlayBackdrop
//! 降级展示错误提示与关闭按钮，绝不拖垮已存活的终端会话与工作区。

import { Component, useEffect, useId, useRef, type ErrorInfo, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import OverlayBackdrop from './OverlayBackdrop'

export interface OverlayErrorBoundaryProps {
  /** 重置键：覆盖层切换目标或重新打开时变化，自动清除上次错误态。 */
  resetKey?: string | number | boolean | null
  /** 关闭当前覆盖层的回调。 */
  onClose: () => void
  /** 可选自定义标题/说明/按钮文案。 */
  title?: string
  message?: string
  closeLabel?: string
  /** 可选背板 z-index（例如未解锁态覆盖层传 52）。 */
  zIndex?: number
  children: ReactNode
}

interface OverlayErrorBoundaryState {
  hasError: boolean
  prevResetKey: OverlayErrorBoundaryProps['resetKey']
}

function OverlayFallbackDialog({
  title,
  message,
  closeLabel,
  zIndex,
  onClose,
}: {
  title?: string
  message?: string
  closeLabel?: string
  zIndex?: number
  onClose: () => void
}) {
  const { t } = useTranslation()
  const titleId = useId()
  const closeRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    closeRef.current?.focus({ preventScroll: true })
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [onClose])

  return (
    <OverlayBackdrop onCancel={onClose} zIndex={zIndex}>
      <div
        className="overlay-panel confirm-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="overlay-error-boundary"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) e.preventDefault()
        }}
      >
        <div id={titleId} className="overlay-title">
          {title ?? t('overlayError.title')}
        </div>
        <p className="overlay-hint">{message ?? t('overlayError.message')}</p>
        <div className="overlay-actions">
          <button
            ref={closeRef}
            type="button"
            className="btn btn-primary"
            onClick={onClose}
          >
            {closeLabel ?? t('overlayError.close')}
          </button>
        </div>
      </div>
    </OverlayBackdrop>
  )
}

export default class OverlayErrorBoundary extends Component<
  OverlayErrorBoundaryProps,
  OverlayErrorBoundaryState
> {
  state: OverlayErrorBoundaryState = {
    hasError: false,
    prevResetKey: this.props.resetKey,
  }

  static getDerivedStateFromError(): Partial<OverlayErrorBoundaryState> {
    return { hasError: true }
  }

  static getDerivedStateFromProps(
    props: OverlayErrorBoundaryProps,
    state: OverlayErrorBoundaryState,
  ): Partial<OverlayErrorBoundaryState> | null {
    if (props.resetKey !== state.prevResetKey) {
      return { hasError: false, prevResetKey: props.resetKey }
    }
    return null
  }

  componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // 错误已由降级对话框承接，保持工作区与终端会话存活。
  }

  private readonly handleClose = (): void => {
    this.setState({ hasError: false, prevResetKey: this.props.resetKey })
    this.props.onClose()
  }

  render(): ReactNode {
    if (this.state.hasError) {
      return (
        <OverlayFallbackDialog
          title={this.props.title}
          message={this.props.message}
          closeLabel={this.props.closeLabel}
          zIndex={this.props.zIndex}
          onClose={this.handleClose}
        />
      )
    }
    return this.props.children
  }
}
