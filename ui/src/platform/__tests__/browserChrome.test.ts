//! 浏览器 chrome 集中策略测试：
//! - 加速键命中/不命中清单（含开发环境仅放行 F12/Ctrl+Shift+I/J）；
//! - capture 监听只 preventDefault、不阻断传播，终端/输入框仍收到按键；
//! - 全局 autofill 与原生控件装饰的 CSS 中和规则存在。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  installBrowserChrome,
  isDevtoolsShortcut,
  shouldSuppressBrowserShortcut,
  type BrowserShortcutLike,
} from '../browserChrome'

function key(
  value: string,
  mods: Partial<Omit<BrowserShortcutLike, 'key'>> = {},
): BrowserShortcutLike {
  return {
    key: value,
    ctrlKey: mods.ctrlKey ?? false,
    metaKey: mods.metaKey ?? false,
    shiftKey: mods.shiftKey ?? false,
    altKey: mods.altKey ?? false,
  }
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('shouldSuppressBrowserShortcut 命中清单', () => {
  it('F5/F3/F12（含 Shift 导航）命中；开发环境仍抑制 F5/F3', () => {
    for (const value of ['F5', 'F3', 'F12']) {
      expect(shouldSuppressBrowserShortcut(key(value), false)).toBe(true)
      expect(shouldSuppressBrowserShortcut(key(value, { shiftKey: true }), false)).toBe(true)
    }
    expect(shouldSuppressBrowserShortcut(key('F5'), true)).toBe(true)
    expect(shouldSuppressBrowserShortcut(key('F3'), true)).toBe(true)
  })

  it('Ctrl/Cmd + R/Shift+R/P/F/U/W/N/Shift+N/T/Shift+T/O/S 命中', () => {
    const hits: Array<[string, boolean]> = [
      ['r', false],
      ['r', true],
      ['p', false],
      ['f', false],
      ['u', false],
      ['w', false],
      ['n', false],
      ['n', true],
      ['t', false],
      ['t', true],
      ['o', false],
      ['s', false],
    ]
    for (const [value, shiftKey] of hits) {
      expect(
        shouldSuppressBrowserShortcut(key(value, { ctrlKey: true, shiftKey }), false),
      ).toBe(true)
      expect(
        shouldSuppressBrowserShortcut(key(value, { metaKey: true, shiftKey }), false),
      ).toBe(true)
    }
  })

  it('Ctrl/Cmd + Shift+I/J 仅生产环境抑制；Ctrl+Shift+F 不抑制', () => {
    expect(isDevtoolsShortcut(key('F12'))).toBe(true)
    expect(isDevtoolsShortcut(key('i', { ctrlKey: true, shiftKey: true }))).toBe(true)
    expect(isDevtoolsShortcut(key('j', { metaKey: true, shiftKey: true }))).toBe(true)
    expect(shouldSuppressBrowserShortcut(key('i', { ctrlKey: true, shiftKey: true }), false)).toBe(true)
    expect(shouldSuppressBrowserShortcut(key('j', { ctrlKey: true, shiftKey: true }), false)).toBe(true)
    expect(shouldSuppressBrowserShortcut(key('i', { ctrlKey: true, shiftKey: true }), true)).toBe(false)
    expect(shouldSuppressBrowserShortcut(key('j', { ctrlKey: true, shiftKey: true }), true)).toBe(false)
    expect(shouldSuppressBrowserShortcut(key('f', { ctrlKey: true, shiftKey: true }), false)).toBe(false)
  })

  it('Ctrl/Cmd + 缩放符号命中', () => {
    for (const value of ['+', '-', '0', '=']) {
      expect(shouldSuppressBrowserShortcut(key(value, { ctrlKey: true }), false)).toBe(true)
      expect(shouldSuppressBrowserShortcut(key(value, { metaKey: true }), false)).toBe(true)
    }
  })
})

describe('shouldSuppressBrowserShortcut 不命中清单', () => {
  it('Ctrl+C/V/X/A/Z 与 Ctrl+Shift 业务组合不抑制', () => {
    for (const value of ['c', 'v', 'x', 'a', 'z']) {
      expect(
        shouldSuppressBrowserShortcut(key(value, { ctrlKey: true }), false),
      ).toBe(false)
      expect(
        shouldSuppressBrowserShortcut(key(value, { metaKey: true }), false),
      ).toBe(false)
    }
    expect(
      shouldSuppressBrowserShortcut(key('f', { ctrlKey: true, shiftKey: true }), false),
    ).toBe(false)
    expect(
      shouldSuppressBrowserShortcut(key('p', { ctrlKey: true, shiftKey: true }), false),
    ).toBe(false)
  })

  it('Alt 组合、无修饰普通键与未列出的 Ctrl 组合不抑制', () => {
    expect(shouldSuppressBrowserShortcut(key('F5', { altKey: true }), false)).toBe(false)
    expect(shouldSuppressBrowserShortcut(key('r', { altKey: true }), false)).toBe(false)
    expect(shouldSuppressBrowserShortcut(key('r'), false)).toBe(false)
    expect(shouldSuppressBrowserShortcut(key('g', { ctrlKey: true }), false)).toBe(false)
    expect(shouldSuppressBrowserShortcut(key('\\', { ctrlKey: true }), false)).toBe(false)
  })
})

describe('installBrowserChrome 事件传播', () => {
  it('命中只 preventDefault，事件仍冒泡到输入框与上层监听', () => {
    const input = document.createElement('input')
    document.body.appendChild(input)
    const onInput = vi.fn()
    const onWindow = vi.fn()
    input.addEventListener('keydown', onInput)
    window.addEventListener('keydown', onWindow)
    const stop = installBrowserChrome({ allowDevtools: false })
    try {
      const event = new KeyboardEvent('keydown', {
        key: 'r',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      })
      input.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(true)
      expect(onInput).toHaveBeenCalledTimes(1)
      expect(onWindow).toHaveBeenCalledTimes(1)
      expect(onInput.mock.calls[0][0]).toBe(event)
    } finally {
      stop()
      window.removeEventListener('keydown', onWindow)
    }
  })

  it('不命中（Ctrl+C）不 preventDefault，业务按键不受影响', () => {
    const input = document.createElement('input')
    document.body.appendChild(input)
    const stop = installBrowserChrome({ allowDevtools: false })
    try {
      const event = new KeyboardEvent('keydown', {
        key: 'c',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      })
      input.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(false)
    } finally {
      stop()
    }
  })

  it('开发环境放行 F12 / Ctrl+Shift+I，但 F5 仍抑制；卸载后全部放行', () => {
    const stop = installBrowserChrome({ allowDevtools: true })
    const make = (init: KeyboardEventInit): KeyboardEvent =>
      new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
    try {
      const devtools = make({ key: 'F12' })
      document.body.dispatchEvent(devtools)
      expect(devtools.defaultPrevented).toBe(false)
      const inspect = make({ key: 'i', ctrlKey: true, shiftKey: true })
      document.body.dispatchEvent(inspect)
      expect(inspect.defaultPrevented).toBe(false)
      const reload = make({ key: 'F5' })
      document.body.dispatchEvent(reload)
      expect(reload.defaultPrevented).toBe(true)
    } finally {
      stop()
    }
    const afterStop = make({ key: 'F5' })
    document.body.dispatchEvent(afterStop)
    expect(afterStop.defaultPrevented).toBe(false)
  })
})

describe('全局 autofill/原生控件 CSS 中和', () => {
  it('index.css 含 autofill token 覆盖与原生装饰隐藏规则', () => {
    const css = readFileSync(
      join(import.meta.dirname, '..', '..', 'index.css'),
      'utf-8',
    )
    expect(css).toContain('input:-webkit-autofill')
    expect(css).toContain('-webkit-text-fill-color: var(--text)')
    expect(css).toContain('box-shadow: 0 0 0 1000px var(--bg) inset')
    expect(css).toContain('input::-ms-reveal')
    expect(css).toContain('input::-ms-clear')
    expect(css).toContain('input::-webkit-contacts-auto-fill-button')
    expect(css).toContain(
      "input[type='search']::-webkit-search-cancel-button",
    )
  })
})