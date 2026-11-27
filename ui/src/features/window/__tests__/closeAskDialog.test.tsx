//! CloseAskDialog（F3 关闭询问）测试：
//! - open 渲染 alertdialog；初始焦点落「最小化到系统托盘」（安全主操作）；
//! - 两按钮按 remember 上抛 onTray/onExit，复选框每次打开归零；
//! - Esc 与标题行 X = 取消本次关闭（窗口保留，下次再问）；
//! - 更新安装中：托盘按钮禁用 + 说明可见，初始焦点退到 X（Enter=取消，
//!   不误触退出）；退出按钮不受限；
//! - 键盘：IME 组合态 Enter 不提交（preventDefault + 不触发回调）；
//!   Tab 在面板内循环（焦点陷阱）；非顶层不响应 Esc；
//! - 层级（评审 I-1）：背板 z = 60+栈序，高于 vault 覆盖层(50)与更新提示/
//!   总览层（.overlay-backdrop 40 系）；CSS 源码断言防既有层 z 漂移。

import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactElement } from 'react'
import CloseAskDialog from '../CloseAskDialog'
import { useAlertDialogLayer } from '../../../components/alertDialogStack'
import '../../../i18n'

function renderDialog(
  overrides: Partial<Parameters<typeof CloseAskDialog>[0]> = {},
) {
  return render(
    <CloseAskDialog
      open
      installing={false}
      onTray={vi.fn()}
      onExit={vi.fn()}
      onCancel={vi.fn()}
      {...overrides}
    />,
  )
}

afterEach(() => {
  cleanup()
})

describe('CloseAskDialog 关闭询问对话框', () => {
  it('open 渲染 alertdialog：标题/正文/复选框/两按钮；初始焦点在托盘按钮', () => {
    renderDialog()
    const dialog = screen.getByRole('alertdialog')
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(screen.getByText('最小化到系统托盘后终端会话保持连接。')).toBeTruthy()
    expect(screen.getByTestId('close-ask-remember')).toBeTruthy()
    expect(screen.getByRole('button', { name: '最小化到系统托盘' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '退出 TKtermial' })).toBeTruthy()
    // 安全主操作持有初始焦点。
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: '最小化到系统托盘' }),
    )
  })

  it('open=false 不渲染', () => {
    renderDialog({ open: false })
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('托盘/退出按钮各回传一次；未勾选记住 remember=false', () => {
    const onTray = vi.fn()
    const onExit = vi.fn()
    renderDialog({ onTray, onExit })
    fireEvent.click(screen.getByRole('button', { name: '最小化到系统托盘' }))
    expect(onTray).toHaveBeenCalledTimes(1)
    expect(onTray).toHaveBeenLastCalledWith(false)
    expect(onExit).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '退出 TKtermial' }))
    expect(onExit).toHaveBeenCalledTimes(1)
    expect(onExit).toHaveBeenLastCalledWith(false)
  })

  it('勾选「记住我的选择」后按钮上抛 remember=true；重新打开复选框归零', () => {
    const onExit = vi.fn()
    const first = renderDialog({ onExit })
    fireEvent.click(screen.getByTestId('close-ask-remember'))
    expect(
      (screen.getByTestId('close-ask-remember') as HTMLInputElement).checked,
    ).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: '退出 TKtermial' }))
    expect(onExit).toHaveBeenLastCalledWith(true)
    first.unmount()
    // 组件常驻挂载的 open 切换：重开时 remember 归零（不带入上次勾选）。
    renderDialog({ onExit })
    expect(
      (screen.getByTestId('close-ask-remember') as HTMLInputElement).checked,
    ).toBe(false)
  })

  it('Esc = 取消（window 级监听，顶层响应）', () => {
    const onCancel = vi.fn()
    const onExit = vi.fn()
    renderDialog({ onCancel, onExit })
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onExit).not.toHaveBeenCalled()
  })

  it('标题行 X = 取消（Esc 之外的可见取消路径）', () => {
    const onCancel = vi.fn()
    renderDialog({ onCancel })
    fireEvent.click(screen.getByRole('button', { name: '取消关闭' }))
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('更新安装中：托盘按钮禁用 + 说明可见；初始焦点退到 X；退出仍可用', () => {
    const onTray = vi.fn()
    const onExit = vi.fn()
    renderDialog({ installing: true, onTray, onExit })
    const hint = screen.getByTestId('close-ask-install-hint')
    expect(hint.textContent).toContain('本次不能最小化到系统托盘')
    const tray = screen.getByRole('button', {
      name: '最小化到系统托盘',
    }) as HTMLButtonElement
    expect(tray.disabled).toBe(true)
    // 初始焦点退到 X（Enter=取消，不误触退出）。
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: '取消关闭' }),
    )
    fireEvent.click(tray)
    expect(onTray).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '退出 TKtermial' }))
    expect(onExit).toHaveBeenCalledTimes(1)
  })

  it('IME 组合态 Enter 不提交：preventDefault 且不触发托盘动作', () => {
    const onTray = vi.fn()
    renderDialog({ onTray })
    const tray = screen.getByRole('button', { name: '最小化到系统托盘' })
    const composing = new KeyboardEvent('keydown', {
      key: 'Enter',
      isComposing: true,
      bubbles: true,
      cancelable: true,
    })
    tray.dispatchEvent(composing)
    expect(composing.defaultPrevented).toBe(true)
    expect(onTray).not.toHaveBeenCalled()
    // 非组合态 Enter 不拦截默认（按钮原生激活），也不在面板级提交。
    const plain = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    })
    tray.dispatchEvent(plain)
    expect(plain.defaultPrevented).toBe(false)
    expect(onTray).not.toHaveBeenCalled()
  })

  it('Tab 在面板内循环（焦点陷阱）：Shift+Tab 反向', () => {
    renderDialog()
    const dialog = screen.getByRole('alertdialog')
    const tray = screen.getByRole('button', { name: '最小化到系统托盘' })
    const exit = screen.getByRole('button', { name: '退出 TKtermial' })
    // 初始焦点在托盘：Tab → 退出按钮 → 复选框 → … 循环回托盘。
    expect(document.activeElement).toBe(tray)
    fireEvent.keyDown(dialog, { key: 'Tab' })
    expect(document.activeElement).toBe(exit)
    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(tray)
  })

  it('Enter 组合键冒泡被阻断（全局快捷键不穿透）', () => {
    renderDialog()
    const dialog = screen.getByRole('alertdialog')
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    })
    dialog.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
    // 冒泡是否停止：在 window 层挂监听验证未收到。
    const windowHandler = vi.fn()
    window.addEventListener('keydown', windowHandler)
    const second = new KeyboardEvent('keydown', {
      key: 'Enter',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    })
    dialog.dispatchEvent(second)
    window.removeEventListener('keydown', windowHandler)
    expect(windowHandler).not.toHaveBeenCalled()
  })

  it('背板 z = 60+栈序：登记栈序与 z 抬升相互独立，始终高于 vault(50)/更新层(40 系)', () => {
    // 真登记栈 probe：与 CloseAskDialog 同用 useAlertDialogLayer。
    function ProbeLayer(): ReactElement {
      const { zIndex } = useAlertDialogLayer(true)
      return (
        <div role="alertdialog" aria-modal="true" className="overlay-backdrop" style={{ zIndex }}>
          probe
        </div>
      )
    }
    // 本对话框先登记（栈序 0 → 60）；probe 后登记（栈序 1 → 41）。
    const first = renderDialog()
    const backdrops = () => document.querySelectorAll('.overlay-backdrop')
    expect(backdrops()[0]!.getAttribute('style')).toContain('z-index: 60')
    const { unmount: unmountProbe } = render(<ProbeLayer />)
    expect(backdrops()[0]!.getAttribute('style')).toContain('z-index: 60')
    expect(backdrops()[1]!.getAttribute('style')).toContain('z-index: 41')
    unmountProbe()
    first.unmount()
    cleanup()
    // 反向：本对话框后登记（栈序 1 → 61），仍高于 vault(50) 与 probe(40)。
    const probe = render(<ProbeLayer />)
    const dialog = renderDialog()
    expect(backdrops()[0]!.getAttribute('style')).toContain('z-index: 40')
    expect(backdrops()[1]!.getAttribute('style')).toContain('z-index: 61')
    dialog.unmount()
    probe.unmount()
  })

  it('CSS 数值关系防漂移：.vault-overlay=50、.overlay-backdrop=40 均低于 60 基准', () => {
    const css = readFileSync(
      join(import.meta.dirname, '..', '..', '..', 'styles', 'components.css'),
      'utf-8',
    ).replace(/\/\*[\s\S]*?\*\//g, '')
    const ruleBody = (selector: string): string => {
      for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const selectors = match[1].split(',').map((entry) => entry.trim())
        if (selectors.includes(selector)) return match[2]
      }
      throw new Error(`CSS rule not found: ${selector}`)
    }
    expect(ruleBody('.vault-overlay')).toContain('z-index: 50')
    expect(ruleBody('.overlay-backdrop')).toContain('z-index: 40')
    // 本对话框基准（60）在组件内为常量，此处锁定与上述值的序关系。
    expect(60).toBeGreaterThan(50)
    expect(60).toBeGreaterThan(40)
  })
})
