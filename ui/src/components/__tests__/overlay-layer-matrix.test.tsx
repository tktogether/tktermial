//! 覆盖层层级矩阵（N-05 固定裁定）：
//! 内容 < 设置/总览 40 < alertdialog 45 < vault 50 < 更新提示 55 <
//! CloseAsk/右键菜单 60。
//!
//! 断言运行时背板内联 z-index 与 components.css 固定层数值；只校验序关系，
//! 不依赖真实浏览器堆叠。

import { act, cleanup, render, screen } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useAlertDialogLayer } from '../alertDialogStack'
import CloseAskDialog from '../../features/window/CloseAskDialog'
import UpdateDialog, {
  UPDATE_PROMPT_Z_INDEX,
} from '../../features/update/UpdateDialog'
import { useUpdateStore } from '../../features/update/updateStore'
import '../../i18n'

afterEach(() => {
  cleanup()
  act(() => {
    useUpdateStore.setState(useUpdateStore.getInitialState(), true)
  })
})

function ProbeAlertDialog() {
  const { zIndex } = useAlertDialogLayer(true)
  return (
    <div
      role="alertdialog"
      aria-modal="true"
      className="overlay-backdrop"
      style={{ zIndex }}
      data-testid="probe-alert-dialog"
    >
      probe
    </div>
  )
}

function showUpdatePrompt(): void {
  act(() => {
    useUpdateStore.setState({
      phase: 'available',
      info: {
        version: '1.4.0',
        notes: null,
        date: null,
        download: async () => {},
        install: async () => {},
        close: async () => {},
      },
      progress: null,
      error: null,
      lastCheckedAt: null,
      lastResult: null,
      manual: true,
      promptOpen: true,
    })
  })
}

function cssRule(selector: string): string {
  const css = readFileSync(
    join(import.meta.dirname, '..', '..', 'styles', 'components.css'),
    'utf-8',
  ).replace(/\/\*[\s\S]*?\*\//g, '')
  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1].split(',').map((entry) => entry.trim())
    if (selectors.includes(selector)) return match[2]
  }
  throw new Error(`CSS rule not found: ${selector}`)
}

describe('覆盖层层级矩阵（N-05）', () => {
  it('settings/overview 40 < alertdialog 45 < vault 50 < update 55 < CloseAsk/menu 60', () => {
    const probe = render(<ProbeAlertDialog />)
    const alertZ = Number(
      screen.getByTestId('probe-alert-dialog').style.zIndex,
    )
    expect(alertZ).toBe(45)
    probe.unmount()

    const closeAsk = render(
      <CloseAskDialog
        open
        installing={false}
        onTray={vi.fn()}
        onExit={vi.fn()}
        onCancel={vi.fn()}
      />,
    )
    const closeAskBackdrop = document.querySelector('.close-ask-dialog')
      ?.parentElement
    if (closeAskBackdrop === null || closeAskBackdrop === undefined) {
      throw new Error('CloseAsk backdrop missing')
    }
    const closeAskZ = Number((closeAskBackdrop as HTMLElement).style.zIndex)
    expect(closeAskZ).toBe(60)
    closeAsk.unmount()

    const update = render(<UpdateDialog />)
    showUpdatePrompt()
    const updateBackdrop = document.querySelector('.update-dialog')?.parentElement
    if (updateBackdrop === null || updateBackdrop === undefined) {
      throw new Error('update prompt backdrop missing')
    }
    const updateZ = Number((updateBackdrop as HTMLElement).style.zIndex)
    expect(updateZ).toBe(UPDATE_PROMPT_Z_INDEX)
    expect(updateZ).toBe(55)
    update.unmount()

    expect(cssRule('.overlay-backdrop')).toContain('z-index: 40')
    expect(cssRule('.vault-overlay')).toContain('z-index: 50')
    expect(cssRule('.ctx-menu')).toContain('z-index: 60')

    expect(40).toBeLessThan(alertZ)
    expect(alertZ).toBeLessThan(50)
    expect(50).toBeLessThan(updateZ)
    expect(updateZ).toBeLessThan(closeAskZ)
  })
})
