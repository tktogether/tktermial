//! F5 终端链接识别与打开（模块级）：
//! - shouldOpenLink 门控矩阵：Ctrl+左键 true；无 Ctrl / 右键 / 中键 /
//!   Cmd(meta) false（不加 metaKey——Windows 交付，见 terminalLinks.ts）；
//! - handleLinkActivation：命中时 preventDefault + invoke('open_external',
//!   { url })；未命中不 preventDefault、不 invoke；
//! - openExternal：非 Tauri 环境守卫（不触碰 invoke）、成功受理、后端
//!   拒绝/Shell 失败静默返回 false（无 toast/无 console 噪音）；
//! - setTerminalLinkHover：容器类切换与 null host 安全。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import {
  handleLinkActivation,
  isHttpLink,
  setTerminalLinkHover,
  shouldOpenLink,
  TERMINAL_LINK_HOVER_CLASS,
} from '../terminalLinks'
import { openExternal } from '../../../platform/openExternal'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

const invokeMock = vi.mocked(invoke)

beforeEach(() => {
  invokeMock.mockReset()
  invokeMock.mockResolvedValue(undefined)
})

afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
})

function mouseEvent(
  mods: Partial<{ ctrlKey: boolean; metaKey: boolean; button: number }> = {},
): MouseEvent {
  const event = new MouseEvent('mouseup', {
    ctrlKey: mods.ctrlKey ?? false,
    metaKey: mods.metaKey ?? false,
    button: mods.button ?? 0,
  })
  return event
}

describe('shouldOpenLink 门控矩阵（activator 语义：仅 Ctrl+左键）', () => {
  it('Ctrl+左键 → true（打开）', () => {
    expect(shouldOpenLink({ ctrlKey: true, button: 0 })).toBe(true)
  })

  it('无 Ctrl（左键裸点击）→ false', () => {
    expect(shouldOpenLink({ ctrlKey: false, button: 0 })).toBe(false)
  })

  it('右键 / 中键（即便按住 Ctrl）→ false', () => {
    expect(shouldOpenLink({ ctrlKey: false, button: 2 })).toBe(false)
    expect(shouldOpenLink({ ctrlKey: true, button: 2 })).toBe(false)
    expect(shouldOpenLink({ ctrlKey: true, button: 1 })).toBe(false)
  })

  it('Cmd(meta) 不参与门控：仅 meta 的真实事件 → false（Windows 交付，不加 metaKey）', () => {
    // 门控只读 ctrlKey/button；metaKey 无法单独触发打开。
    const event = new MouseEvent('mouseup', { metaKey: true, button: 0 })
    expect(shouldOpenLink(event)).toBe(false)
  })
})

describe('handleLinkActivation 链接激活 handler', () => {
  function setupTauri(): void {
    ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
  }

  it('Ctrl+左键：preventDefault + invoke("open_external", { url })', async () => {
    setupTauri()
    const event = mouseEvent({ ctrlKey: true, button: 0 })
    const preventDefault = vi.spyOn(event, 'preventDefault')

    handleLinkActivation(event, 'https://example.com/a?b=c')

    expect(preventDefault).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => {
      expect(invokeMock).toHaveBeenCalledTimes(1)
      expect(invokeMock).toHaveBeenCalledWith('open_external', { url: 'https://example.com/a?b=c' })
    })
  })

  it('未命中门控（无 Ctrl / 右键）：不 preventDefault、不 invoke', () => {
    setupTauri()
    const plain = mouseEvent({ ctrlKey: false, button: 0 })
    const plainPrevent = vi.spyOn(plain, 'preventDefault')
    const right = mouseEvent({ ctrlKey: true, button: 2 })
    const rightPrevent = vi.spyOn(right, 'preventDefault')

    handleLinkActivation(plain, 'https://example.com/')
    handleLinkActivation(right, 'https://example.com/')

    expect(plainPrevent).not.toHaveBeenCalled()
    expect(rightPrevent).not.toHaveBeenCalled()
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it('非 Tauri 环境（jsdom）：门控命中也不触发 invoke（守卫）', () => {
    const event = mouseEvent({ ctrlKey: true, button: 0 })
    const preventDefault = vi.spyOn(event, 'preventDefault')

    handleLinkActivation(event, 'https://example.com/')

    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(invokeMock).not.toHaveBeenCalled()
  })
})

describe('openExternal 打开通道（platform 封装）', () => {
  it('Tauri 环境：invoke("open_external", { url }) 并返回 true', async () => {
    ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}

    await expect(openExternal('https://example.com/')).resolves.toBe(true)
    expect(invokeMock).toHaveBeenCalledTimes(1)
    expect(invokeMock).toHaveBeenCalledWith('open_external', { url: 'https://example.com/' })
  })

  it('后端拒绝 / Shell 失败：静默返回 false（不抛错、不提示）', async () => {
    ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
    invokeMock.mockRejectedValueOnce(new Error('invalid-url: scheme'))

    await expect(openExternal('ftp://example.com')).resolves.toBe(false)
    expect(invokeMock).toHaveBeenCalledTimes(1)
  })

  it('非 Tauri 环境：直接返回 false，不触碰 invoke', async () => {
    await expect(openExternal('https://example.com/')).resolves.toBe(false)
    expect(invokeMock).not.toHaveBeenCalled()
  })
})

describe('isHttpLink 链接协议判定（右键菜单链接项门控）', () => {
  it('http:// 与 https://（大小写不敏感）→ true', () => {
    expect(isHttpLink('http://example.com')).toBe(true)
    expect(isHttpLink('https://example.com/a?b=c')).toBe(true)
    expect(isHttpLink('HTTPS://EXAMPLE.COM')).toBe(true)
  })

  it('其他协议 / 空值 / 裸域 → false', () => {
    expect(isHttpLink('ftp://example.com')).toBe(false)
    expect(isHttpLink('mailto:a@example.com')).toBe(false)
    expect(isHttpLink('file:///c:/windows')).toBe(false)
    expect(isHttpLink('www.example.com')).toBe(false)
    expect(isHttpLink('httpx://example.com')).toBe(false)
    expect(isHttpLink(null)).toBe(false)
    expect(isHttpLink(undefined)).toBe(false)
  })
})

describe('setTerminalLinkHover 悬停容器类', () => {
  function makeHost(): HTMLElement {
    const host = document.createElement('div')
    document.body.appendChild(host)
    return host
  }

  it('hover/leave 切换 tk-link-hover 容器类', () => {
    const host = makeHost()
    expect(host.classList.contains(TERMINAL_LINK_HOVER_CLASS)).toBe(false)

    setTerminalLinkHover(host, true)
    expect(host.classList.contains(TERMINAL_LINK_HOVER_CLASS)).toBe(true)

    setTerminalLinkHover(host, false)
    expect(host.classList.contains(TERMINAL_LINK_HOVER_CLASS)).toBe(false)

    host.remove()
  })

  it('重复 hover 幂等；null host 安全无操作', () => {
    const host = makeHost()
    setTerminalLinkHover(host, true)
    setTerminalLinkHover(host, true)
    expect(host.classList.length).toBe(1)

    expect(() => setTerminalLinkHover(null, true)).not.toThrow()
    host.remove()
  })
})
