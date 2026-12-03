//! Task 10 断线处理：`session://closed/{id}` → 终端上方断线横幅（图签状态格
//! 语法）+ 同参重连。
//!
//! 依据 T9 移交要点：断线横幅以"收到 closed 事件"为准（open→attach 窗口的
//! 盲区场景由 T14 真实环境验证）；重连 = 以相同 kind（bookmark）参数再次
//! `session_open`，新 sessionId 复用组件重绑，旧会话不重复 close。
//!
//! 测试不依赖真实主机：invoke 桩使 `session_open(Ssh)` 直接成功返回
//! sessionId，closed 事件手动触发（真实断网验收在 T14）。xterm 本体以桩
//! 替换（jsdom 无 canvas 测量能力），断线行为在 DOM 层断言。

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import TerminalView from '../TerminalView'
import { failureForCode, type SessionFailure } from '../session'
import '../../../i18n'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
// xterm 本体以可 new 的类桩替换（jsdom 无 canvas 测量能力，断线行为在 DOM 层断言）。
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    // T13 起 TerminalView 会热更新 options.theme（真实 xterm 提供 options）。
    options: Record<string, unknown> = {}
    loadAddon = vi.fn()
    open = vi.fn()
    write = vi.fn()
    onData = vi.fn().mockReturnValue({ dispose: vi.fn() })
    onResize = vi.fn().mockReturnValue({ dispose: vi.fn() })
    // Round 4 复制粘贴键路由（TerminalView 挂载时注册；路由测试见
    // terminal-clipboard.test.ts，此处仅补桩防未定义调用）。
    attachCustomKeyEventHandler = vi.fn()
    hasSelection = vi.fn().mockReturnValue(false)
    getSelection = vi.fn().mockReturnValue('')
    clearSelection = vi.fn()
    dispose = vi.fn()
  },
}))
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit = vi.fn()
    dispose = vi.fn()
  },
}))

const invokeMock = vi.mocked(invoke)
const listenMock = vi.mocked(listen)

type TestEvent = { event: string; id: number; payload: unknown }

/** 按事件名登记的监听回调（模拟 Tauri 事件总线）。 */
const listeners = new Map<string, (event: TestEvent) => void>()

/** 手动触发后端事件。 */
function emit(name: string, payload: unknown): void {
  const handler = listeners.get(name)
  if (!handler) throw new Error(`no listener for ${name}`)
  handler({ event: name, id: 0, payload })
}

const BOOKMARK_ID = '3f9d1c7e-8a4b-4c2d-9e0f-1a2b3c4d5e6f'
/** 与 src-tauri SessionKind::Ssh 的 serde 外部标签序列化一致。 */
const SSH_KIND = { Ssh: { bookmark_id: BOOKMARK_ID } }

beforeAll(() => {
  // jsdom 未实现 ResizeObserver：断线测试不关心 fit，登记空实现即可。
  if (typeof globalThis.ResizeObserver === 'undefined') {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      },
    )
  }
  // jsdom 的 canvas getContext 未实现（每次挂载产生噪音日志）；固定返回
  // null 使 pickRenderer 走 DOM 渲染回退，与真实浏览器无 WebGL2 时一致。
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
})

beforeEach(() => {
  vi.clearAllMocks()
  listeners.clear()
  invokeMock.mockResolvedValue(undefined)
  listenMock.mockImplementation(
    async (event: string, handler: (event: TestEvent) => void) => {
      listeners.set(event, handler)
      return () => {
        listeners.delete(event)
      }
    },
  )
})

afterEach(() => {
  cleanup()
})

/** 渲染已挂接会话的终端视图，等待 attach 闸门放行（绑定通路就绪）。 */
async function renderAttachedSession(sessionId = '7') {
  const onClose = vi.fn()
  render(<TerminalView sessionId={sessionId} kind={SSH_KIND} onClose={onClose} />)
  await waitFor(() => {
    expect(invokeMock).toHaveBeenCalledWith('session_attach', { id: Number(sessionId) })
  })
  return { onClose }
}

describe('TerminalView 断线横幅', () => {
  it('session://closed → 终端上方断线横幅（本地化摘要 + 原文 title）与重连按钮；onClose 仍上抛原因', async () => {
    const { onClose } = await renderAttachedSession()

    act(() => {
      emit('session://closed/7', failureForCode('remote_channel_closed', 'remote channel closed'))
    })

    const banner = screen.getByRole('alert')
    // Round 10 G：横幅行只显示"连接已断开 · 原因摘要"；原始原因在 title。
    expect(banner.textContent).toContain('连接已断开 · 远端通道已关闭')
    expect(banner.querySelector('.disconnect-label')!.getAttribute('title')).toBe(
      'remote channel closed',
    )
    // 分类文案走 i18n：渲染 zh-CN 值，不出现原始 key。
    expect(screen.getByText('连接已断开 · 远端通道已关闭')).toBeTruthy()
    expect(document.body.textContent).not.toContain('failure.')
    // 重连按钮渲染。
    expect(screen.getByRole('button', { name: '重连' })).toBeTruthy()
    // 上层回调仍收到原因（T11 页签状态源）。
    expect(onClose).toHaveBeenCalledWith(
      failureForCode('remote_channel_closed', 'remote channel closed'),
    )
  })

  it('点击重连：以相同 bookmark 参数调 session_open，新会话重绑、横幅清除、旧会话不重复 close', async () => {
    await renderAttachedSession()
    act(() => {
      emit('session://closed/7', failureForCode('remote_channel_closed', 'remote channel closed'))
    })

    invokeMock.mockResolvedValueOnce(9) // session_open 返回新会话 id
    fireEvent.click(screen.getByRole('button', { name: '重连' }))

    // 以相同 bookmark 参数再次 session_open。
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('session_open', { kind: SSH_KIND })
    })
    // 新会话完成绑定（复用组件重绑）。
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('session_attach', { id: 9 })
    })
    // 横幅清除，回到终端态。
    expect(screen.queryByRole('alert')).toBeNull()
    // 旧会话不重复 close（后端幂等，但前端不发多余命令）。
    expect(invokeMock).not.toHaveBeenCalledWith('session_close', { id: 7 })
  })

  it('重连成功上抛新 sessionId（供上层回写 pane.sessionId，文件栏随新会话重拉）', async () => {
    const onSessionReplaced = vi.fn()
    render(
      <TerminalView
        sessionId="7"
        kind={SSH_KIND}
        onClose={vi.fn()}
        onSessionReplaced={onSessionReplaced}
      />,
    )
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('session_attach', { id: 7 })
    })
    act(() => {
      emit('session://closed/7', failureForCode('remote_channel_closed', 'remote channel closed'))
    })

    invokeMock.mockResolvedValueOnce(9)
    fireEvent.click(screen.getByRole('button', { name: '重连' }))
    await waitFor(() => {
      expect(onSessionReplaced).toHaveBeenCalledWith('9')
    })
    expect(onSessionReplaced).toHaveBeenCalledTimes(1)
  })

  it('重连失败（session_open 拒绝）→ 横幅保留，按失败码本地化摘要渲染', async () => {
    await renderAttachedSession()
    act(() => {
      emit('session://closed/7', failureForCode('remote_channel_closed', 'remote channel closed'))
    })

    // Tauri 命令错误为序列化字符串（AppError Display）。
    invokeMock.mockRejectedValueOnce('ssh error: ssh connect failed: network unreachable')
    fireEvent.click(screen.getByRole('button', { name: '重连' }))

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('session_open', { kind: SSH_KIND })
    })
    const banner = screen.getByRole('alert')
    // pre-session 失败（重连的 session_open 拒绝）不得显示"连接已断开"。
    expect(banner.textContent).toContain('网络不可达')
    expect(banner.textContent).not.toContain('连接已断开')
    expect(banner.querySelector('.disconnect-label')!.getAttribute('title')).toBe(
      'ssh error: ssh connect failed: network unreachable',
    )
    // 未拿到新会话：不重绑。
    expect(invokeMock).not.toHaveBeenCalledWith('session_attach', { id: 9 })
  })

  it('横幅状态文案按原因分类：认证失败 / 主机指纹变更 / 凭证无效 / 进程退出 / 连接超时 / 用户取消 / 未识别归通用断开', async () => {
    await renderAttachedSession()

    const cases: Array<[SessionFailure, string]> = [
      [failureForCode('auth_failed'), '连接已断开 · 认证失败'],
      [failureForCode('hostkey_changed_rejected'), '连接已断开 · 主机指纹变更 · 未信任，记录未更新'],
      [failureForCode('credential_invalid'), '连接已断开 · 凭证材料无效'],
      [failureForCode('process_exited'), '连接已断开 · 进程已退出'],
      [failureForCode('timeout'), '连接已断开 · 连接超时'],
      [failureForCode('hostkey_first_rejected'), '连接已断开 · 已取消主机指纹确认'],
      [failureForCode('generic'), '连接已断开 · 连接失败'],
    ]
    for (const [failure, label] of cases) {
      act(() => {
        emit('session://closed/7', failure)
      })
      expect(screen.getByText(label)).toBeTruthy()
    }
    // 全程走 i18n key，不渲染原始 key。
    expect(document.body.textContent).not.toContain('failure.')
  })

  it('未提供 kind 时横幅仍渲染（含原因），但不出现重连按钮', async () => {
    const onClose = vi.fn()
    render(<TerminalView sessionId="7" onClose={onClose} />)
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('session_attach', { id: 7 })
    })

    act(() => {
      emit('session://closed/7', failureForCode('remote_channel_closed', 'remote channel closed'))
    })

    const banner = screen.getByRole('alert')
    expect(banner.textContent).toContain('连接已断开 · 远端通道已关闭')
    expect(banner.querySelector('.disconnect-label')!.getAttribute('title')).toBe(
      'remote channel closed',
    )
    expect(screen.queryByRole('button', { name: '重连' })).toBeNull()
    expect(onClose).toHaveBeenCalledWith(
      failureForCode('remote_channel_closed', 'remote channel closed'),
    )
  })

  // R1 C3：终端内重连接口由上层注入（App 预检/统一重连流），不得绕过
  // 凭证预检直接调用 session_open。
  it('onReconnect 提供时：横幅重连按钮走上层回调，不直接 session_open', async () => {
    const onReconnect = vi.fn()
    render(
      <TerminalView
        sessionId="7"
        kind={SSH_KIND}
        onClose={vi.fn()}
        onReconnect={onReconnect}
      />,
    )
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('session_attach', { id: 7 })
    })
    act(() => {
      emit('session://closed/7', failureForCode('remote_channel_closed', 'remote channel closed'))
    })

    fireEvent.click(screen.getByRole('button', { name: '重连' }))
    expect(onReconnect).toHaveBeenCalledTimes(1)
    expect(
      invokeMock.mock.calls.some(([command]) => command === 'session_open'),
    ).toBe(false)
  })

  // Task 14：用户主动断开必须先通知上层标记 sessionId（closed 事件到达时
  // 依赖该标记抑制自动重连），再发 session_close。
  it('右键断开连接：先回调 onUserDisconnect(sessionId)，再关闭会话', async () => {
    const onUserDisconnect = vi.fn()
    render(
      <TerminalView
        sessionId="7"
        kind={SSH_KIND}
        onClose={vi.fn()}
        onUserDisconnect={onUserDisconnect}
      />,
    )
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('session_attach', { id: 7 })
    })

    const host = document.querySelector('.terminal-host') as HTMLElement
    fireEvent.contextMenu(host)
    const menu = document.querySelector('.ctx-menu') as HTMLElement
    expect(menu).toBeTruthy()
    fireEvent.click(within(menu).getByRole('menuitem', { name: '断开连接' }))

    expect(onUserDisconnect).toHaveBeenCalledWith('7')
    const closeIndex = invokeMock.mock.calls.findIndex(([command]) => command === 'session_close')
    expect(closeIndex).toBeGreaterThanOrEqual(0)
    expect(invokeMock).toHaveBeenCalledWith('session_close', { id: 7 })
    // 顺序契约：标记回调先于 session_close 发出。
    expect(onUserDisconnect.mock.invocationCallOrder[0]).toBeLessThan(
      invokeMock.mock.invocationCallOrder[closeIndex],
    )
  })

  it('onReconnect 提供时：右键菜单重连同样走上层回调，不直接 session_open', async () => {
    const onReconnect = vi.fn()
    render(
      <TerminalView
        sessionId="7"
        kind={SSH_KIND}
        onClose={vi.fn()}
        onReconnect={onReconnect}
      />,
    )
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('session_attach', { id: 7 })
    })
    act(() => {
      emit('session://closed/7', failureForCode('remote_channel_closed', 'remote channel closed'))
    })

    const host = document.querySelector('.terminal-host') as HTMLElement
    fireEvent.contextMenu(host)
    const menu = document.querySelector('.ctx-menu') as HTMLElement
    expect(menu).toBeTruthy()
    fireEvent.click(within(menu).getByRole('menuitem', { name: '重连' }))
    expect(onReconnect).toHaveBeenCalledTimes(1)
    expect(
      invokeMock.mock.calls.some(([command]) => command === 'session_open'),
    ).toBe(false)
  })
})
