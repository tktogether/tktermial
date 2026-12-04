//! M2c Task 3：命令面板组件（列表/搜索/键盘/发送/多行确认/竞态）。
//!
//! 组件级测试：workspace store 种子化会话，Tauri IPC 全隔离；发送走
//! `session_write`（payload = 命令 + 单个 `\r`），多行确认复用 ConfirmDialog
//! （role=alertdialog），确认摘要不含展开内容。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { invoke } from '@tauri-apps/api/core'
import QuickCommandPanel from '../QuickCommandPanel'
import { useWorkspace } from '../../../stores/workspace'
import type { QuickCommand } from '../quickCommands'
import '../../../i18n'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({
  readText: vi.fn(),
  writeText: vi.fn(),
}))
const clipboardRead = vi.hoisted(() => vi.fn())
vi.mock('../../terminal/clipboard', () => ({
  readClipboardTextResult: clipboardRead,
}))

const invokeMock = vi.mocked(invoke)

function command(
  id: string,
  name: string,
  text: string,
  description?: string,
): QuickCommand {
  return {
    id,
    name,
    command: text,
    description: description ?? null,
    sort_order: 0,
  }
}

const COMMANDS: QuickCommand[] = [
  command('q1', '查看日期', 'date +%F', '打印当前日期'),
  command('q2', '重启服务', 'systemctl restart nginx', '重启 Nginx'),
]

function installBackend(commands: QuickCommand[] = COMMANDS): void {
  invokeMock.mockImplementation(async (rawCommand: string) => {
    if (rawCommand === 'quick_commands_list') return commands
    return undefined
  })
}

/** 列表正常、session_write 失败（长列表错误可见性用例）。 */
function installBackendWithWriteError(commands: QuickCommand[]): void {
  invokeMock.mockImplementation(async (rawCommand: string) => {
    if (rawCommand === 'quick_commands_list') return commands
    if (rawCommand === 'session_write') throw new Error('session not found: 101')
    return undefined
  })
}

/** 读取 session_write 的 UTF-8 文本 payload。 */
function writes(): Array<{ id: number; text: string }> {
  return invokeMock.mock.calls
    .filter(([name]) => name === 'session_write')
    .map(([, args]) => {
      const payload = args as { id: number; data: number[] }
      return { id: payload.id, text: new TextDecoder().decode(new Uint8Array(payload.data)) }
    })
}

function seedEstablished(options: {
  sessionId?: string
  title?: string
  local?: boolean
} = {}): { tabId: string; paneId: string } {
  useWorkspace.setState({ tabs: [], activeTabId: null })
  const { tabId, paneId } = useWorkspace.getState().openTab({
    title: options.title ?? 'web-01',
    hostPort: '10.0.0.1:22',
    authLabel: '口令',
    bookmarkId: null,
    kind: options.local === true
      ? { Local: { shell: 'powershell' } }
      : { Ssh: { bookmark_id: 'bm-1' } },
  })
  useWorkspace.getState().setPaneSession(tabId, paneId, options.sessionId ?? '101')
  return { tabId, paneId }
}

function renderPanel(overrides: {
  onClose?: () => void
  onOpenManager?: () => void
  onSent?: (target: { tabId: string; paneId: string; sessionId: string }) => void
} = {}) {
  return render(
    <QuickCommandPanel
      open
      onClose={overrides.onClose ?? vi.fn()}
      onOpenManager={overrides.onOpenManager ?? vi.fn()}
      onSent={overrides.onSent}
    />,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  useWorkspace.setState({ tabs: [], activeTabId: null })
  clipboardRead.mockResolvedValue({ ok: true, text: 'clip' })
  installBackend()
})

afterEach(() => {
  cleanup()
})

describe('列表与搜索', () => {
  it('显示名称/命令摘要/描述，搜索按名称与命令过滤', async () => {
    seedEstablished()
    renderPanel()
    await screen.findByTestId('quick-command-palette-list')

    expect(screen.getByText('查看日期')).toBeTruthy()
    expect(screen.getByText('date +%F')).toBeTruthy()
    expect(screen.getByText('打印当前日期')).toBeTruthy()

    // 截断文本补 title（与管理器一致，Minor 1）。
    expect(screen.getByText('查看日期').getAttribute('title')).toBe('查看日期')
    expect(screen.getByText('date +%F').getAttribute('title')).toBe('date +%F')
    expect(screen.getByText('打印当前日期').getAttribute('title')).toBe(
      '打印当前日期',
    )
    // listbox 下 li 为 role=none，option 直接构成可访问子树（Minor 5）。
    const option = screen.getByTestId('quick-command-option-q1')
    expect(option.parentElement?.getAttribute('role')).toBe('none')

    const search = screen.getByTestId('quick-command-palette-search')
    expect(search.getAttribute('aria-expanded')).toBe('true')
    fireEvent.change(search, { target: { value: '重启' } })
    expect(screen.getByText('重启服务')).toBeTruthy()
    expect(screen.queryByText('查看日期')).toBeNull()

    fireEvent.change(search, { target: { value: 'date +%F' } })
    expect(screen.getByText('查看日期')).toBeTruthy()
    expect(screen.queryByText('重启服务')).toBeNull()

    fireEvent.change(search, { target: { value: '不存在' } })
    expect(screen.getByTestId('quick-command-palette-no-match')).toBeTruthy()
    expect(search.getAttribute('aria-expanded')).toBe('false')
  })

  it('打开时聚焦搜索框；当前项 aria-current 与 aria-activedescendant 同步', async () => {
    seedEstablished()
    renderPanel()
    await screen.findByTestId('quick-command-palette-list')
    const search = screen.getByTestId('quick-command-palette-search')
    await waitFor(() => expect(document.activeElement).toBe(search))

    const first = screen.getByTestId('quick-command-option-q1')
    expect(first.getAttribute('aria-current')).toBe('true')
    expect(first.getAttribute('aria-selected')).toBe('true')
    expect(search.getAttribute('aria-activedescendant')).toBe(first.id)

    fireEvent.keyDown(search, { key: 'ArrowDown' })
    const second = screen.getByTestId('quick-command-option-q2')
    expect(second.getAttribute('aria-current')).toBe('true')
    expect(first.getAttribute('aria-current')).toBeNull()
    expect(search.getAttribute('aria-activedescendant')).toBe(second.id)

    fireEvent.keyDown(search, { key: 'Home' })
    expect(first.getAttribute('aria-current')).toBe('true')
    fireEvent.keyDown(search, { key: 'End' })
    expect(second.getAttribute('aria-current')).toBe('true')
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    expect(first.getAttribute('aria-current')).toBe('true')
    fireEvent.keyDown(search, { key: 'ArrowUp' })
    expect(second.getAttribute('aria-current')).toBe('true')
  })

  it('空列表显示空态与「打开管理器」入口（不依赖快捷键）', async () => {
    seedEstablished()
    installBackend([])
    const onOpenManager = vi.fn()
    renderPanel({ onOpenManager })

    const cta = await screen.findByTestId('quick-command-palette-open-manager')
    expect(cta.textContent).toBe('打开管理器')
    fireEvent.click(cta)
    expect(onOpenManager).toHaveBeenCalledTimes(1)
  })

  it('加载失败显示本地化错误并可重试', async () => {
    seedEstablished()
    invokeMock.mockImplementation(async (rawCommand: string) => {
      if (rawCommand === 'quick_commands_list') throw new Error('backend down')
      return undefined
    })
    renderPanel()
    const loadError = await screen.findByTestId('quick-command-palette-load-error')
    expect(loadError.getAttribute('role')).toBe('alert')

    installBackend()
    fireEvent.click(screen.getByTestId('quick-command-palette-retry'))
    await screen.findByTestId('quick-command-palette-list')
  })
})

describe('会话状态守卫', () => {
  it('无活动会话：条目禁用并说明原因；Enter 不发送', async () => {
    renderPanel()
    await screen.findByTestId('quick-command-palette-list')
    const option = screen.getByTestId('quick-command-option-q1')
    expect(option.getAttribute('aria-disabled')).toBe('true')
    expect(
      screen.getByTestId('quick-command-palette-target-reason').textContent,
    ).toBe('当前没有活动会话')

    fireEvent.keyDown(screen.getByTestId('quick-command-palette-search'), {
      key: 'Enter',
    })
    expect(writes()).toHaveLength(0)
  })

  it('活动会话未建立：条目禁用并说明原因', async () => {
    useWorkspace.setState({ tabs: [], activeTabId: null })
    useWorkspace.getState().openTab({
      title: '协商中',
      hostPort: '10.0.0.1:22',
      authLabel: '口令',
      bookmarkId: null,
      kind: { Ssh: { bookmark_id: 'bm-1' } },
    })
    renderPanel()
    await screen.findByTestId('quick-command-palette-list')
    expect(
      screen.getByTestId('quick-command-option-q1').getAttribute('aria-disabled'),
    ).toBe('true')
    expect(
      screen.getByTestId('quick-command-palette-target-reason').textContent,
    ).toBe('活动会话未建立')
  })

  it('活动会话失败（failed）：条目禁用并说明原因', async () => {
    const target = seedEstablished({ sessionId: '101' })
    act(() => {
      useWorkspace.getState().setPaneFailed(target.tabId, target.paneId, {
        code: 'generic',
        summary: 'session failed',
        detail: 'boom',
      })
    })
    renderPanel()
    await screen.findByTestId('quick-command-palette-list')
    expect(
      screen.getByTestId('quick-command-option-q1').getAttribute('aria-disabled'),
    ).toBe('true')
    expect(
      screen.getByTestId('quick-command-palette-target-reason').textContent,
    ).toBe('活动会话未建立')
    fireEvent.keyDown(screen.getByTestId('quick-command-palette-search'), {
      key: 'Enter',
    })
    expect(writes()).toHaveLength(0)
  })

  it('本机会话（已建立）允许发送', async () => {
    seedEstablished({ sessionId: '202', title: '本机', local: true })
    const onSent = vi.fn()
    renderPanel({ onSent })
    await screen.findByTestId('quick-command-palette-list')

    fireEvent.click(screen.getByTestId('quick-command-option-q1'))
    await waitFor(() => expect(writes()).toHaveLength(1))
    expect(writes()[0]).toEqual({ id: 202, text: 'date +%F\r' })
    expect(onSent).toHaveBeenCalledWith({
      tabId: expect.any(String),
      paneId: expect.any(String),
      sessionId: '202',
    })
  })

  it('面板级 {{clipboard}} 成功展开且只读取一次', async () => {
    seedEstablished({ sessionId: '303' })
    installBackend([command('q1', '粘贴两次', 'echo {{clipboard}} {{clipboard}}')])
    clipboardRead.mockResolvedValue({ ok: true, text: 'clip' })
    renderPanel()
    await screen.findByTestId('quick-command-palette-list')

    fireEvent.click(screen.getByTestId('quick-command-option-q1'))
    await waitFor(() => expect(writes()).toHaveLength(1))
    expect(writes()[0]).toEqual({ id: 303, text: 'echo clip clip\r' })
    expect(clipboardRead).toHaveBeenCalledTimes(1)
  })
})

describe('发送契约', () => {
  it('payload 精确为命令 + 单个 \\r（命令末尾换行再次归一）', async () => {
    seedEstablished({ sessionId: '101' })
    installBackend([command('q1', '查看日期', 'date +%F\n\n')])
    renderPanel()
    await screen.findByTestId('quick-command-palette-list')

    fireEvent.click(screen.getByTestId('quick-command-option-q1'))
    await waitFor(() => expect(writes()).toHaveLength(1))
    expect(writes()[0]).toEqual({ id: 101, text: 'date +%F\r' })
  })

  it('分屏时只发活动 pane；切换活动 pane 后发往新 pane 会话', async () => {
    const first = seedEstablished({ sessionId: '301' })
    const secondPaneId = useWorkspace
      .getState()
      .split(first.tabId, 'vertical') as string
    useWorkspace.getState().setPaneSession(first.tabId, secondPaneId, '302')
    useWorkspace.getState().activatePane(first.tabId, first.paneId)
    renderPanel()
    await screen.findByTestId('quick-command-palette-list')

    fireEvent.click(screen.getByTestId('quick-command-option-q1'))
    await waitFor(() => expect(writes()).toHaveLength(1))
    expect(writes()[0].id).toBe(301)

    act(() => {
      useWorkspace.getState().activatePane(first.tabId, secondPaneId)
    })
    fireEvent.click(screen.getByTestId('quick-command-option-q1'))
    await waitFor(() => expect(writes()).toHaveLength(2))
    expect(writes()[1].id).toBe(302)
  })

  it('Enter 发送当前项；未知变量拒绝并显示变量名，不发送', async () => {
    seedEstablished()
    installBackend([command('q1', '坏变量', 'echo {{nope}}')])
    const onSent = vi.fn()
    renderPanel({ onSent })
    await screen.findByTestId('quick-command-palette-list')

    fireEvent.keyDown(screen.getByTestId('quick-command-palette-search'), {
      key: 'Enter',
    })
    const error = await screen.findByTestId('quick-command-palette-error')
    expect(error.textContent).toContain('nope')
    expect(writes()).toHaveLength(0)
    expect(onSent).not.toHaveBeenCalled()
    expect(screen.getByTestId('quick-command-palette')).toBeTruthy()
  })

  it('发送失败保留面板并显示本地化原因（含会话不存在）', async () => {
    seedEstablished({ sessionId: '101' })
    invokeMock.mockImplementation(async (rawCommand: string) => {
      if (rawCommand === 'quick_commands_list') return COMMANDS
      if (rawCommand === 'session_write') throw new Error('session not found: 101')
      return undefined
    })
    const onSent = vi.fn()
    renderPanel({ onSent })
    await screen.findByTestId('quick-command-palette-list')

    fireEvent.click(screen.getByTestId('quick-command-option-q1'))
    const error = await screen.findByTestId('quick-command-palette-error')
    expect(error.textContent).toBe('会话已不存在，命令未发送。')
    expect(error.getAttribute('title')).toContain('session not found')
    expect(onSent).not.toHaveBeenCalled()
    expect(screen.getByTestId('quick-command-palette')).toBeTruthy()
    // F2：错误位于滚动列表之外（固定底栏），不随列表滚出可视区。
    expect(
      document.querySelector('.quick-command-palette-body')?.contains(error),
    ).toBe(false)
    expect(error.closest('.quick-command-palette-footer')).not.toBeNull()
  })

  it('长列表（60 条）发送失败：错误在滚动容器之外，始终可见', async () => {
    seedEstablished({ sessionId: '101' })
    const many = Array.from({ length: 60 }, (_, index) =>
      command(`q${index}`, `命令 ${index}`, `echo ${index}`),
    )
    installBackendWithWriteError(many)
    renderPanel()
    const list = await screen.findByTestId('quick-command-palette-list')
    expect(within(list).getAllByRole('option')).toHaveLength(60)

    fireEvent.click(screen.getByTestId('quick-command-option-q59'))
    const error = await screen.findByTestId('quick-command-palette-error')
    const body = document.querySelector('.quick-command-palette-body')
    expect(body).not.toBeNull()
    expect(body?.contains(error)).toBe(false)
    expect(error.closest('.quick-command-palette-footer')).not.toBeNull()
    // 错误节点位于面板内，且不由列表滚动区承载。
    expect(
      screen.getByTestId('quick-command-palette').contains(error),
    ).toBe(true)
  })

  it('活动会话在发送前变化：拒绝发送且不写入任何会话', async () => {
    const target = seedEstablished({ sessionId: '101' })
    installBackend([command('q1', '两行', 'echo one\necho two')])
    const onSent = vi.fn()
    renderPanel({ onSent })
    await screen.findByTestId('quick-command-palette-list')

    fireEvent.click(screen.getByTestId('quick-command-option-q1'))
    const dialog = await screen.findByRole('alertdialog')

    // 确认对话框打开期间切换活动 pane（另一会话 302 成为目标）。
    const secondPaneId = useWorkspace
      .getState()
      .split(target.tabId, 'vertical') as string
    useWorkspace.getState().setPaneSession(target.tabId, secondPaneId, '302')
    useWorkspace.getState().activatePane(target.tabId, secondPaneId)

    const confirm = within(dialog).getByRole('button', { name: '发送' })
    fireEvent.click(confirm)

    const error = await screen.findByTestId('quick-command-palette-error')
    expect(error.textContent).toBe('活动会话已变化，命令未发送。')
    expect(writes()).toHaveLength(0)
    expect(onSent).not.toHaveBeenCalled()
  })

  it('确认期间会话断开：拒绝发送，不写入', async () => {
    const target = seedEstablished({ sessionId: '101' })
    installBackend([command('q1', '两行', 'echo one\necho two')])
    renderPanel()
    await screen.findByTestId('quick-command-palette-list')

    fireEvent.click(screen.getByTestId('quick-command-option-q1'))
    const dialog = await screen.findByRole('alertdialog')
    act(() => {
      useWorkspace
        .getState()
        .setPaneDisconnected(target.tabId, target.paneId, {
          code: 'remote_channel_closed',
          summary: 'remote channel closed',
          detail: 'closed',
        })
    })
    fireEvent.click(within(dialog).getByRole('button', { name: '发送' }))

    const error = await screen.findByTestId('quick-command-palette-error')
    expect(error.textContent).toBe('活动会话已变化，命令未发送。')
    expect(writes()).toHaveLength(0)
  })

  it('确认期间页签关闭：拒绝发送，不写入', async () => {
    const target = seedEstablished({ sessionId: '101' })
    installBackend([command('q1', '两行', 'echo one\necho two')])
    renderPanel()
    await screen.findByTestId('quick-command-palette-list')

    fireEvent.click(screen.getByTestId('quick-command-option-q1'))
    const dialog = await screen.findByRole('alertdialog')
    act(() => {
      useWorkspace.getState().closeTab(target.tabId)
    })
    fireEvent.click(within(dialog).getByRole('button', { name: '发送' }))

    const error = await screen.findByTestId('quick-command-palette-error')
    expect(error.textContent).toBe('活动会话已变化，命令未发送。')
    expect(writes()).toHaveLength(0)
  })

  it('同一 pane 重连（sessionId 变化）：拒绝发送，不写入新会话', async () => {
    const target = seedEstablished({ sessionId: '101' })
    installBackend([command('q1', '两行', 'echo one\necho two')])
    renderPanel()
    await screen.findByTestId('quick-command-palette-list')

    fireEvent.click(screen.getByTestId('quick-command-option-q1'))
    const dialog = await screen.findByRole('alertdialog')
    act(() => {
      useWorkspace.getState().setPaneNegotiating(target.tabId, target.paneId)
      useWorkspace.getState().setPaneSession(target.tabId, target.paneId, '999')
    })
    fireEvent.click(within(dialog).getByRole('button', { name: '发送' }))

    const error = await screen.findByTestId('quick-command-palette-error')
    expect(error.textContent).toBe('活动会话已变化，命令未发送。')
    expect(writes()).toHaveLength(0)
  })
})

describe('多行确认', () => {
  it('摘要只显示行数与目标，不显示展开内容', async () => {
    seedEstablished({ title: '生产机' })
    installBackend([command('q1', '两行', 'echo secret-one\necho secret-two')])
    renderPanel()
    await screen.findByTestId('quick-command-palette-list')

    fireEvent.click(screen.getByTestId('quick-command-option-q1'))
    const dialog = await screen.findByRole('alertdialog')
    // 复用 alertdialog 栈基准层 45（高于面板 40 系）。
    expect(dialog.parentElement?.style.zIndex).toBe('45')
    const text = dialog.textContent ?? ''
    expect(text).toContain('2')
    expect(text).toContain('生产机')
    expect(text).not.toContain('secret-one')
    expect(text).not.toContain('secret-two')
    expect(writes()).toHaveLength(0)
  })

  it('取消确认：不发送、面板保留、焦点回面板', async () => {
    seedEstablished()
    installBackend([command('q1', '两行', 'echo one\necho two')])
    const onClose = vi.fn()
    renderPanel({ onClose })
    await screen.findByTestId('quick-command-palette-list')
    const search = screen.getByTestId('quick-command-palette-search')

    fireEvent.click(screen.getByTestId('quick-command-option-q1'))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))

    await waitFor(() =>
      expect(screen.queryByRole('alertdialog')).toBeNull(),
    )
    expect(writes()).toHaveLength(0)
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByTestId('quick-command-palette')).toBeTruthy()
    await waitFor(() => expect(document.activeElement).toBe(search))
  })

  it('确认后发送；Esc 只取消确认不关闭面板', async () => {
    seedEstablished({ sessionId: '101' })
    installBackend([command('q1', '两行', 'echo one\necho two')])
    const onClose = vi.fn()
    renderPanel({ onClose })
    await screen.findByTestId('quick-command-palette-list')

    fireEvent.click(screen.getByTestId('quick-command-option-q1'))
    await screen.findByRole('alertdialog')
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(writes()).toHaveLength(0)

    fireEvent.click(screen.getByTestId('quick-command-option-q1'))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '发送' }))
    await waitFor(() => expect(writes()).toHaveLength(1))
    expect(writes()[0]).toEqual({ id: 101, text: 'echo one\necho two\r' })
  })
})

describe('关闭与键盘', () => {
  it('Esc 关闭面板；关闭按钮同效', async () => {
    seedEstablished()
    const onClose = vi.fn()
    renderPanel({ onClose })
    await screen.findByTestId('quick-command-palette-list')

    fireEvent.keyDown(screen.getByTestId('quick-command-palette-search'), {
      key: 'Escape',
    })
    expect(onClose).toHaveBeenCalledTimes(1)

    cleanup()
    renderPanel({ onClose })
    fireEvent.click(await screen.findByTestId('quick-command-palette-close'))
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('Tab 焦点陷阱：焦点始终留在面板内，Shift+Tab 首尾循环', async () => {
    seedEstablished()
    renderPanel()
    await screen.findByTestId('quick-command-palette-list')
    const panel = screen.getByTestId('quick-command-palette')
    const search = screen.getByTestId('quick-command-palette-search')
    await waitFor(() => expect(document.activeElement).toBe(search))

    // 搜索框 Shift+Tab → 标题行关闭按钮（面板内）。
    fireEvent.keyDown(search, { key: 'Tab', shiftKey: true })
    expect(panel.contains(document.activeElement)).toBe(true)

    // 关闭按钮 Shift+Tab → 最后一个可聚焦项（列表末项），仍在面板内。
    const close = screen.getByTestId('quick-command-palette-close')
    close.focus()
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true })
    expect(panel.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).toBe(
      screen.getByTestId('quick-command-option-q2'),
    )

    // 连续 Tab 不离开面板。
    for (let step = 0; step < 6; step += 1) {
      fireEvent.keyDown(document.activeElement ?? panel, { key: 'Tab' })
      expect(panel.contains(document.activeElement)).toBe(true)
    }
  })

  it('面板内 Ctrl/Enter 不冒泡到全局快捷键', async () => {
    seedEstablished()
    renderPanel()
    await screen.findByTestId('quick-command-palette-list')
    const search = screen.getByTestId('quick-command-palette-search')
    const seen: KeyboardEvent[] = []
    const listener = (event: KeyboardEvent): void => {
      seen.push(event)
    }
    window.addEventListener('keydown', listener)
    fireEvent.keyDown(search, { key: 'w', ctrlKey: true })
    fireEvent.keyDown(search, { key: 'Enter' })
    window.removeEventListener('keydown', listener)
    expect(seen).toHaveLength(0)
  })
})
