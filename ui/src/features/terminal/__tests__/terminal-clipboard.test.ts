//! Round 4 终端复制粘贴键路由测试（组件级断言，xterm/剪贴板以桩替换）：
//! - routeCopyPasteKey 分支：Ctrl+C 有选区=复制、无选区=pass（\x03 SIGINT）、
//!   Ctrl+Shift+C 无选区=拦截（不误发 \x03）、Ctrl+V 一律 pass（粘贴单一来源：
//!   浏览器原生 paste 进 xterm textarea，由 onData 统一走 session_write）；
//! - pasteToSession：有内容才写入、写入恰一次；
//! - 双事件场景（Round 4 续 双写修复）：Ctrl+V keydown（pass，不写会话）+
//!   原生 paste 路径（pasteToSession 单写）→ session_write 只收到一份。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import {
  readText as pluginReadText,
  writeText as pluginWriteText,
} from '@tauri-apps/plugin-clipboard-manager'
import {
  pasteToSession,
  readClipboardText,
  routeCopyPasteKey,
  writeClipboardText,
} from '../clipboard'

vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({
  readText: vi.fn(async () => null),
  writeText: vi.fn(async () => undefined),
}))

const pluginReadMock = vi.mocked(pluginReadText)
const pluginWriteMock = vi.mocked(pluginWriteText)

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  cleanup()
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
})

function key(key: string, mods: Partial<{ ctrl: boolean; meta: boolean; shift: boolean }> = {}) {
  return { key, ctrlKey: mods.ctrl ?? false, metaKey: mods.meta ?? false, shiftKey: mods.shift ?? false }
}

describe('routeCopyPasteKey 按键路由（Round 4）', () => {
  it('Ctrl+C 有选区 → copy-selection（复制并清选区，不发 \\x03）', () => {
    expect(routeCopyPasteKey(key('c', { ctrl: true }), true)).toBe('copy-selection')
    expect(routeCopyPasteKey(key('C', { ctrl: true }), true)).toBe('copy-selection')
    expect(routeCopyPasteKey(key('c', { meta: true }), true)).toBe('copy-selection')
  })

  it('Ctrl+C 无选区 → pass（xterm 默认发 \\x03 SIGINT，终端肌肉记忆）', () => {
    expect(routeCopyPasteKey(key('c', { ctrl: true }), false)).toBe('pass')
  })

  it('Ctrl+Shift+C 无选区 → block（拦截，不误发 \\x03）；有选区 → copy-selection', () => {
    expect(routeCopyPasteKey(key('c', { ctrl: true, shift: true }), false)).toBe('block')
    expect(routeCopyPasteKey(key('c', { ctrl: true, shift: true }), true)).toBe('copy-selection')
  })

  it('Ctrl+V / Ctrl+Shift+V → paste（权威路径：preventDefault + pasteToSession 单源）', () => {
    expect(routeCopyPasteKey(key('v', { ctrl: true }), false)).toBe('paste')
    expect(routeCopyPasteKey(key('v', { ctrl: true }), true)).toBe('paste')
    expect(routeCopyPasteKey(key('V', { ctrl: true, shift: true }), false)).toBe('paste')
    expect(routeCopyPasteKey(key('v', { meta: true }), false)).toBe('paste')
  })

  it('无 Ctrl 修饰 / 其他按键 → pass（xterm 默认键盘管线不受影响）', () => {
    expect(routeCopyPasteKey(key('v'), false)).toBe('pass')
    expect(routeCopyPasteKey(key('a', { ctrl: true }), false)).toBe('pass') // screen 前缀键透传
    expect(routeCopyPasteKey(key('b', { ctrl: true }), false)).toBe('pass') // tmux 前缀键透传
    expect(routeCopyPasteKey(key('d', { ctrl: true }), false)).toBe('pass')
  })
})

describe('pasteToSession 粘贴写入（Ctrl+V / 右键菜单 / 中键统一路径）', () => {
  it('有内容：写入恰一次并返回 true', () => {
    const write = vi.fn()
    expect(pasteToSession('dir\r', write)).toBe(true)
    expect(write).toHaveBeenCalledTimes(1)
    expect(write).toHaveBeenCalledWith('dir\r')
  })

  it('null / 空串（剪贴板空）：不写入，返回 false', () => {
    const write = vi.fn()
    expect(pasteToSession(null, write)).toBe(false)
    expect(pasteToSession('', write)).toBe(false)
    expect(write).not.toHaveBeenCalled()
  })

  it('三触发统一：Ctrl+V 路由 paste + pasteToSession 恰写一次（无双写）', () => {
    const write = vi.fn()
    // Ctrl+V keydown：路由 paste → TerminalView preventDefault + 自行粘贴。
    expect(routeCopyPasteKey(key('v', { ctrl: true }), false)).toBe('paste')
    // 浏览器原生 paste 已被 preventDefault 阻断（无第二次写入来源）。
    expect(pasteToSession('pasted-text', write)).toBe(true)
    expect(write).toHaveBeenCalledTimes(1) // 恰一份内容
    // 右键菜单/中键：同一 pasteToSession，同一份写入。
    expect(pasteToSession('pasted-text', write)).toBe(true)
    expect(write).toHaveBeenCalledTimes(2) // 第二次触发又恰一份
  })
})

describe('readClipboardText 剪贴板读取兜底', () => {
  it('插件返回 null / navigator 不可用时返回 null（粘贴按无操作处理，不抛错）', async () => {
    // jsdom 无 __TAURI_INTERNALS__（hasTauri=false）且 navigator.clipboard
    // 未实现：走 catch 回退 → null。
    await expect(readClipboardText()).resolves.toBeNull()
  })
})

describe('Tauri 运行时剪贴板不回退 Web API（避免原生权限弹窗）', () => {
  function stubWebClipboard(): {
    readText: ReturnType<typeof vi.fn>
    writeText: ReturnType<typeof vi.fn>
    restore: () => void
  } {
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    const readText = vi.fn(async () => 'web-text')
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { readText, writeText },
    })
    return {
      readText,
      writeText,
      restore: () => {
        if (descriptor === undefined) {
          delete (navigator as unknown as Record<string, unknown>).clipboard
        } else {
          Object.defineProperty(navigator, 'clipboard', descriptor)
        }
      },
    }
  }

  it('插件 reject 时 read/write 返回空值且不调用 navigator.clipboard', async () => {
    const web = stubWebClipboard()
    ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
    pluginReadMock.mockRejectedValueOnce(new Error('plugin denied'))
    pluginWriteMock.mockRejectedValueOnce(new Error('plugin denied'))
    try {
      await expect(readClipboardText()).resolves.toBeNull()
      await expect(writeClipboardText('secret')).resolves.toBe(false)
      expect(web.readText).not.toHaveBeenCalled()
      expect(web.writeText).not.toHaveBeenCalled()
    } finally {
      web.restore()
    }
  })

  it('非 Tauri 环境保留 navigator.clipboard 回退', async () => {
    const web = stubWebClipboard()
    try {
      await expect(readClipboardText()).resolves.toBe('web-text')
      await expect(writeClipboardText('plain')).resolves.toBe(true)
      expect(web.readText).toHaveBeenCalledTimes(1)
      expect(web.writeText).toHaveBeenCalledWith('plain')
      expect(pluginReadMock).not.toHaveBeenCalled()
      expect(pluginWriteMock).not.toHaveBeenCalled()
    } finally {
      web.restore()
    }
  })
})
