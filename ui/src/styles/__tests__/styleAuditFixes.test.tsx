import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import ConfirmDialog from '../../components/ConfirmDialog'
import HostKeyDialog from '../../components/HostKeyDialog'
import TextPromptDialog from '../../components/TextPromptDialog'
import { SyncTypedConfirmDialog } from '../../features/settings/SyncTypedConfirmDialog'
import DeleteReconcileDialog from '../../features/sftp/DeleteReconcileDialog'
import RemotePermissionDialog from '../../features/sftp/RemotePermissionDialog'
import type { RemoteEntry } from '../../features/sftp/transferApi'
import CloseAskDialog from '../../features/window/CloseAskDialog'
import '../../i18n'

const UI_ROOT = resolve(import.meta.dirname, '../../..')
const COMPONENTS_CSS = readFileSync(
  resolve(UI_ROOT, 'src/styles/components.css'),
  'utf8',
)
const COMPONENTS_CSS_NO_COMMENTS = COMPONENTS_CSS.replace(/\/\*[\s\S]*?\*\//g, '')

function getRuleBody(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = COMPONENTS_CSS_NO_COMMENTS.match(
    new RegExp(`${escaped}\\s*\\{([^}]*)\\}`),
  )
  expect(match, `未找到样式规则: ${selector}`).not.toBeNull()
  return match![1]
}

function getZIndex(selector: string): number {
  const body = getRuleBody(selector)
  const match = body.match(/z-index:\s*(\d+)/)
  expect(match, `规则 ${selector} 缺少 z-index`).not.toBeNull()
  return Number(match![1])
}

function dispatchMouseDownCancelable(el: Element): boolean {
  const event = new MouseEvent('mousedown', {
    bubbles: true,
    cancelable: true,
  })
  el.dispatchEvent(event)
  return event.defaultPrevented
}

afterEach(() => {
  cleanup()
})

describe('样式审计修复 CSS 契约', () => {
  it('components.css 不再包含 word-break: break-all 或 backdrop-filter', () => {
    expect(COMPONENTS_CSS_NO_COMMENTS).not.toMatch(/word-break:\s*break-all/)
    expect(COMPONENTS_CSS_NO_COMMENTS).not.toMatch(/backdrop-filter\s*:/)
  })

  it('命令块弹出层 z-index 严格低于模态背板且高度随容器夹紧', () => {
    const popoverZ = getZIndex('.command-blocks-popover')
    const backdropZ = getZIndex('.overlay-backdrop')
    expect(popoverZ).toBeLessThan(backdropZ)
    expect(getRuleBody('.command-blocks-popover')).toMatch(
      /max-height:\s*min\(360px,\s*calc\(100%\s*-\s*40px\)\)/,
    )
  })

  it('恢复码容器禁用组内撕裂并提供不可断行组样式', () => {
    const recovery = getRuleBody('.sync-recovery-code')
    expect(recovery).toMatch(/word-break:\s*keep-all/)
    expect(recovery).toMatch(/overflow-wrap:\s*break-word/)
    expect(getRuleBody('.sync-recovery-group')).toMatch(/white-space:\s*nowrap/)
  })

  it('台账表最小宽度支持窄窗无截断，且主机地址优先按自然边界换行', () => {
    const ledger = getRuleBody('.ledger-table')
    const minW = ledger.match(/min-width:\s*(\d+)px/)
    expect(minW).not.toBeNull()
    expect(Number(minW![1])).toBeLessThanOrEqual(720)
    expect(getRuleBody('.host-cell .host-text')).toMatch(/word-break:\s*normal/)
    expect(getRuleBody('.host-cell .host-text')).toMatch(
      /overflow-wrap:\s*anywhere/,
    )
  })

  it('弹窗面板均使用响应式宽度夹紧并避免硬编码 min-width', () => {
    for (const selector of [
      '.overlay-panel',
      '.hostkey-dialog',
      '.overlay-panel.hostkey-dialog-changed',
      '.confirm-dialog',
      '.conflict-dialog',
      '.prompt-dialog',
      '.permission-dialog',
      '.delete-reconcile-dialog',
    ]) {
      const body = getRuleBody(selector)
      expect(body, selector).toMatch(/min-width:\s*0/)
      expect(body, selector).toMatch(/calc\(100vw\s*-\s*32px\)/)
    }
  })

  it('按钮基类与状态徽章禁折行，操作栏支持换行', () => {
    expect(getRuleBody('.overlay-actions')).toMatch(/flex-wrap:\s*wrap/)
    expect(getRuleBody('.btn')).toMatch(/white-space:\s*nowrap/)
    expect(getRuleBody('.sync-status-badge')).toMatch(/white-space:\s*nowrap/)
    expect(getRuleBody('.enhance-active-pill')).toMatch(/white-space:\s*nowrap/)
  })

  it('副本来型 select、高缩放外壳与微缺陷契约', () => {
    expect(getRuleBody('.sync-field-full')).toMatch(/grid-column:\s*1\s*\/\s*-1/)
    expect(getRuleBody('.tree-panel')).toMatch(/max-width:\s*min\(400px,\s*42%\)/)
    const settings = getRuleBody('.overlay-panel.settings-dialog')
    expect(settings).toMatch(/width:\s*min\(640px,\s*calc\(100%\s*-\s*24px\)\)/)
    expect(settings).toMatch(/max-height:\s*calc\(100%\s*-\s*24px\)/)
    expect(settings).toMatch(/display:\s*flex/)
    expect(settings).toMatch(/flex-direction:\s*column/)
    expect(getRuleBody('.overlay-backdrop')).toMatch(/overflow:\s*auto/)
    expect(getRuleBody('.app-root')).toMatch(/width:\s*100%/)
    expect(getRuleBody('.app-root')).toMatch(/height:\s*100%/)
    expect(getRuleBody('.app-header .app-workspace')).toMatch(/flex:\s*0\s+0\s+auto/)
    expect(getRuleBody('.vault-tick.tl')).toMatch(/top:\s*0/)
    expect(getRuleBody('.vault-tick.tl')).toMatch(/left:\s*0/)
    expect(getRuleBody('.radio-item')).toMatch(/line-height|1\.4/)
    const enhanceBar = getRuleBody('.terminal-enhance-bar')
    expect(enhanceBar).toMatch(/flex-wrap:\s*wrap/)
    expect(enhanceBar).not.toMatch(/(?<!min-)height:\s*28px/)
  })
})

describe('弹窗背板 onMouseDown 不阻塞子控件聚焦与文本拖选', () => {
  it('SyncTypedConfirmDialog 仅拦截背板自身 mousedown', () => {
    const { container } = render(
      <SyncTypedConfirmDialog
        open
        title="确认退出同步"
        message="提示文本"
        placeholder="输入 LEAVE"
        confirmLabel="退出"
        isValid={(v) => v === 'LEAVE'}
        busy={false}
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
        inputTestId="sync-typed-input"
        confirmTestId="sync-typed-confirm"
      />,
    )
    const backdrop = container.querySelector('.overlay-backdrop')!
    const input = screen.getByTestId('sync-typed-input')
    const hint = container.querySelector('.overlay-hint')!
    expect(dispatchMouseDownCancelable(input)).toBe(false)
    expect(dispatchMouseDownCancelable(hint)).toBe(false)
    expect(dispatchMouseDownCancelable(backdrop)).toBe(true)
  })

  it('TextPromptDialog 仅拦截背板自身 mousedown', () => {
    const { container } = render(
      <TextPromptDialog
        open
        title="新建目录"
        label="名称"
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
      />,
    )
    const backdrop = container.querySelector('.overlay-backdrop')!
    const input = screen.getByRole('textbox')
    expect(dispatchMouseDownCancelable(input)).toBe(false)
    expect(dispatchMouseDownCancelable(backdrop)).toBe(true)
  })

  it('RemotePermissionDialog 仅拦截背板自身 mousedown', () => {
    const entry: RemoteEntry = {
      name: 'demo.txt',
      path: '/tmp/demo.txt',
      is_dir: false,
      size: 12,
      mode: 0o100644,
      uid: 1000,
      gid: 1000,
    }
    const { container } = render(
      <RemotePermissionDialog
        open
        entry={entry}
        busy={false}
        error={null}
        onSave={vi.fn()}
        onCancel={vi.fn()}
      />,
    )
    const backdrop = container.querySelector('.overlay-backdrop')!
    const input = screen.getByRole('textbox')
    const pathEl = container.querySelector('.permission-path')!
    expect(dispatchMouseDownCancelable(input)).toBe(false)
    expect(dispatchMouseDownCancelable(pathEl)).toBe(false)
    expect(dispatchMouseDownCancelable(backdrop)).toBe(true)
  })

  it('HostKeyDialog 仅拦截背板自身 mousedown', () => {
    const { container } = render(
      <HostKeyDialog
        open
        host="example.invalid"
        port={22}
        fingerprint="SHA256:abcdef123456"
        onAccept={vi.fn()}
        onReject={vi.fn()}
      />,
    )
    const backdrop = container.querySelector('.overlay-backdrop')!
    const fp = container.querySelector('.hostkey-fingerprint')!
    expect(dispatchMouseDownCancelable(fp)).toBe(false)
    expect(dispatchMouseDownCancelable(backdrop)).toBe(true)
  })

  it('DeleteReconcileDialog 仅拦截背板自身 mousedown', () => {
    const { container } = render(
      <DeleteReconcileDialog
        state={{
          path: '/tmp/demo',
          error: 'permission denied',
          phase: 'ready',
          targetExists: true,
          typeChanged: false,
          retryable: true,
          remainingKnown: true,
          remaining: ['/tmp/demo/leftover.txt'],
          truncated: false,
          listingError: null,
        }}
        onRetry={vi.fn()}
        onClose={vi.fn()}
      />,
    )
    const backdrop = container.querySelector('.overlay-backdrop')!
    const item = container.querySelector('.delete-reconcile-item')!
    expect(dispatchMouseDownCancelable(item)).toBe(false)
    expect(dispatchMouseDownCancelable(backdrop)).toBe(true)
  })

  it('ConfirmDialog 与 CloseAskDialog 仅拦截背板自身 mousedown', () => {
    const { container: confirmContainer } = render(
      <ConfirmDialog
        open
        title="确认删除"
        message="提示内容"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    )
    const confirmBackdrop = confirmContainer.querySelector('.overlay-backdrop')!
    const confirmHint = confirmContainer.querySelector('.overlay-hint')!
    expect(dispatchMouseDownCancelable(confirmHint)).toBe(false)
    expect(dispatchMouseDownCancelable(confirmBackdrop)).toBe(true)
    cleanup()

    const { container: closeContainer } = render(
      <CloseAskDialog
        open
        installing={false}
        onTray={vi.fn()}
        onExit={vi.fn()}
        onCancel={vi.fn()}
      />,
    )
    const closeBackdrop = closeContainer.querySelector('.overlay-backdrop')!
    const closeTitle = closeContainer.querySelector('.overlay-title')!
    expect(dispatchMouseDownCancelable(closeTitle)).toBe(false)
    expect(dispatchMouseDownCancelable(closeBackdrop)).toBe(true)
    fireEvent.mouseDown(closeBackdrop)
  })

  it('全部 8 处弹窗源码均已改为 e.target === e.currentTarget 守卫', () => {
    for (const rel of [
      'src/features/settings/SettingsDialog.tsx',
      'src/features/settings/SyncTypedConfirmDialog.tsx',
      'src/components/TextPromptDialog.tsx',
      'src/features/sftp/RemotePermissionDialog.tsx',
      'src/components/HostKeyDialog.tsx',
      'src/features/sftp/DeleteReconcileDialog.tsx',
      'src/components/ConfirmDialog.tsx',
      'src/features/window/CloseAskDialog.tsx',
    ]) {
      const source = readFileSync(resolve(UI_ROOT, rel), 'utf8')
      expect(source, rel).not.toMatch(
        /onMouseDown=\{\(\w+\)\s*=>\s*\w+\.preventDefault\(\)\}/,
      )
      expect(source, rel).toMatch(/target\s*===\s*\w+\.currentTarget/)
    }
  })
})
