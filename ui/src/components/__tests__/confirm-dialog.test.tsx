//! ConfirmDialog 测试（polish #3）：替代浏览器原生 window.confirm 的确认
//! 对话框（design-spec §6 控件语法 + §8 覆盖层动效）。
//! - open 时渲染 alertdialog（aria-modal，标题+正文+取消/删除），初始焦点
//!   落取消按钮（破坏性动作默认安全侧）；
//! - 确认/取消各回传一次 onConfirm/onCancel（受控 open，关闭归调用方）；
//! - Esc = 取消；
//! - danger 态主按钮挂 btn-danger 类（--danger 底 + --on-danger 文字）。

import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import ConfirmDialog from '../ConfirmDialog'
import '../../i18n'

function renderDialog(overrides: Partial<Parameters<typeof ConfirmDialog>[0]> = {}) {
  return render(
    <ConfirmDialog
      open
      title="删除确认"
      message="删除书签「web-01」？"
      onConfirm={vi.fn()}
      onCancel={vi.fn()}
      {...overrides}
    />,
  )
}

afterEach(() => {
  cleanup()
})

describe('ConfirmDialog 确认对话框', () => {
  it('open 渲染 alertdialog：aria-modal、标题/正文、取消/删除按钮；初始焦点在取消', () => {
    renderDialog()
    const dialog = screen.getByRole('alertdialog')
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(screen.getByText('删除书签「web-01」？')).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '取消' }))
  })

  it('open=false 不渲染', () => {
    renderDialog({ open: false })
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('确认/取消各回传一次回调；按钮互不串扰', () => {
    const onConfirm = vi.fn()
    const onCancel = vi.fn()
    renderDialog({ onConfirm, onCancel })
    fireEvent.click(screen.getByRole('button', { name: '删除' }))
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(onCancel).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('Esc = 取消（window 级监听）；danger 主按钮挂 btn-danger 类', () => {
    const onConfirm = vi.fn()
    const onCancel = vi.fn()
    renderDialog({ onConfirm, onCancel, danger: true })
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onConfirm).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: '删除' }).className).toContain('btn-danger')
  })

  it('Tab/Shift+Tab 在顶层 alertdialog 内循环（QC-01）', () => {
    renderDialog()
    const dialog = screen.getByRole('alertdialog')
    const cancelButton = within(dialog).getByRole('button', { name: '取消' })
    const confirmButton = within(dialog).getByRole('button', { name: '删除' })
    expect(document.activeElement).toBe(cancelButton)

    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(confirmButton)
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(cancelButton)
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(confirmButton)
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(cancelButton)
    expect(dialog.contains(document.activeElement)).toBe(true)
  })

  it('更新提示打开时 Esc 让出；移除后恢复取消（QC-05）', () => {
    const onCancel = vi.fn()
    renderDialog({ onCancel })
    const prompt = document.createElement('div')
    prompt.className = 'update-dialog'
    document.body.append(prompt)

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onCancel).not.toHaveBeenCalled()
    expect(screen.getByRole('alertdialog')).toBeTruthy()

    prompt.remove()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('CSS：对话框所有按钮 :focus 显 1px focus-ring 描边，环统一外移 2px 落面板底（复审 R2-2/R3 M5）', () => {
    const css = readFileSync(
      join(import.meta.dirname, '..', '..', 'styles', 'components.css'),
      'utf-8',
    ).replace(/\/\*[\s\S]*?\*\//g, '')
    const ruleBody = (selector: string): string => {
      for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const selectors = match[1].split(',').map((entry) => entry.trim())
        if (selectors.includes(selector)) return match[2]
      }
      throw new Error(`CSS rule not found: ${selector}`)
    }

    expect(ruleBody('.btn:focus-visible')).toContain(
      'outline: 1px solid var(--focus-ring)',
    )
    // accent/danger 实心面上的 focus-ring 仅 1.15–2.22:1：主/危险按钮必须
    // 外移 2px，让 1px 环落在面板底色上。
    for (const selector of [
      '.btn-primary:focus-visible',
      '.btn-danger:focus-visible',
    ]) {
      const rule = ruleBody(selector)
      expect(rule, selector).toContain('outline-offset: 2px')
      expect(rule, selector).not.toContain('outline-offset: -1px')
    }
    // 程序化初始焦点不触发 :focus-visible，对话框所有按钮 :focus 即显描边；
    // 环统一外移 2px（含取消按钮），落在面板底色而非按钮自身 1px 边框上。
    const dialogRule = ruleBody('.confirm-dialog .btn:focus')
    expect(dialogRule).toContain('outline: 1px solid var(--focus-ring)')
    expect(dialogRule).toContain('outline-offset: 2px')
  })
})
