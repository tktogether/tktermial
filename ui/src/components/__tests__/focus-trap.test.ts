//! 模态 Tab 焦点工具测试（N-02）。
//!
//! - Tab/Shift+Tab 在面板内首尾循环；
//! - `trapTabKey` 使用 `focus()` 默认滚动行为（不得 `preventScroll`），
//!   长列表/设置页 Tab 到屏外控件时焦点必须可滚入可视区。jsdom 无真实
//!   滚动，这里以 `focus` 调用参数作为可见行为断言。

import { afterEach, describe, expect, it, vi } from 'vitest'
import { getFocusableElements, trapTabKey } from '../focusTrap'

interface PanelFixture {
  panel: HTMLDivElement
  buttons: HTMLButtonElement[]
}

function makePanel(count: number): PanelFixture {
  const panel = document.createElement('div')
  const buttons = Array.from({ length: count }, (_, index) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = `按钮 ${index + 1}`
    panel.appendChild(button)
    return button
  })
  document.body.appendChild(panel)
  return { panel, buttons }
}

function tabEvent(shiftKey = false): KeyboardEvent {
  return new KeyboardEvent('keydown', {
    key: 'Tab',
    shiftKey,
    bubbles: true,
    cancelable: true,
  })
}

afterEach(() => {
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

describe('trapTabKey', () => {
  it('Tab 从末项回首项、Shift+Tab 从首项回末项，焦点留在面板内', () => {
    const { panel, buttons } = makePanel(3)
    const first = buttons[0]
    const last = buttons[2]

    last.focus()
    const forward = tabEvent()
    trapTabKey(forward, panel)
    expect(forward.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(first)

    const backward = tabEvent(true)
    trapTabKey(backward, panel)
    expect(backward.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(last)
    expect(panel.contains(document.activeElement)).toBe(true)
  })

  it('长列表：Tab 焦点使用默认滚动（不传 preventScroll，N-02）', () => {
    const { panel, buttons } = makePanel(40)
    const first = buttons[0]
    const last = buttons[39]

    last.focus()
    const focusSpy = vi.spyOn(HTMLElement.prototype, 'focus')
    trapTabKey(tabEvent(), panel)

    expect(document.activeElement).toBe(first)
    expect(focusSpy).toHaveBeenCalledTimes(1)
    // 关键断言：无 { preventScroll: true }；默认聚焦允许浏览器把屏外
    // 控件滚入可视区。
    expect(focusSpy.mock.calls[0]).toEqual([])
  })

  it('可聚焦查询排除禁用与 tabindex=-1 控件', () => {
    const { panel, buttons } = makePanel(3)
    buttons[1].disabled = true
    buttons[2].tabIndex = -1
    expect(getFocusableElements(panel)).toEqual([buttons[0]])
  })
})
