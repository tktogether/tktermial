//! 页签溢出（2026-12-03 spec §1；2026-12-04 裁定 U5/U8/U11）：
//! 滚动条带 + 固定溢出按钮 + 独立非模态面板。
//!
//! 覆盖：徽标/精确 aria-label、面板宽度与 max-height、内部滚动、搜索过滤与
//! aria-live 空态、当前项 aria-current、行内关闭/点击激活、实时更新、
//! alertdialog 让位、搜索框键盘边界（Home/End 保持光标，ArrowDown/Enter/Tab
//! 进列表）、IME、行键盘 Up/Down/Home/End/Enter/Delete、外部点击/Esc 回焦、
//! 纯 deltaY 横滚、活动页签滚入可见、边缘渐变。

import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import TabBar, { type TabBarProps } from '../TabBar'
import UpdateDialog from '../../update/UpdateDialog'
import { useUpdateStore } from '../../update/updateStore'
import { useWorkspace, type Tab } from '../../../stores/workspace'
import { failureForCode, type SessionKind } from '../../terminal/session'
import '../../../i18n'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))

const SSH_KIND: SessionKind = { Ssh: { bookmark_id: 'bm-1' } }

interface PaneSpec {
  title: string
  host?: string
  kind?: SessionKind
  status?: 'established' | 'failed' | 'disconnected'
}

function makeTabs(specs: PaneSpec[]): Array<{ tabId: string; paneId: string }> {
  useWorkspace.setState({ tabs: [], activeTabId: null })
  return specs.map((spec, index) => {
    const { tabId, paneId } = useWorkspace.getState().openTab({
      title: spec.title,
      hostPort: spec.host ?? '10.0.0.1:22',
      authLabel: '口令',
      bookmarkId: null,
      kind: spec.kind ?? SSH_KIND,
    })
    if (spec.status === 'failed') {
      useWorkspace
        .getState()
        .setPaneFailed(tabId, paneId, failureForCode('timeout', 'ssh connect failed: timeout'))
    } else {
      useWorkspace.getState().setPaneSession(tabId, paneId, `s-${index}`)
      if (spec.status === 'disconnected') {
        useWorkspace
          .getState()
          .setPaneDisconnected(
            tabId,
            paneId,
            failureForCode('remote_channel_closed', 'remote channel closed'),
          )
      }
    }
    return { tabId, paneId }
  })
}

function currentTabs(): Tab[] {
  return useWorkspace.getState().tabs
}

function renderBar(
  overrides: Partial<TabBarProps> = {},
  tabs: Tab[] = currentTabs(),
  activeTabId: string | null = null,
) {
  return render(
    <TabBar
      tabs={tabs}
      activeTabId={activeTabId}
      onSelect={vi.fn()}
      onClose={vi.fn()}
      onReconnect={vi.fn()}
      onCloseOthers={vi.fn()}
      onCloseRight={vi.fn()}
      {...overrides}
    />,
  )
}

/** 由 workspace store 驱动的 TabBar：行内关闭会真实移除行（焦点迁移用例）。 */
function StoreDrivenTabBar() {
  const tabs = useWorkspace((state) => state.tabs)
  const activeTabId = useWorkspace((state) => state.activeTabId)
  return (
    <TabBar
      tabs={tabs}
      activeTabId={activeTabId}
      onSelect={(tabId) => useWorkspace.getState().activateTab(tabId)}
      onClose={(tabId) => useWorkspace.getState().closeTab(tabId)}
      onReconnect={vi.fn()}
      onCloseOthers={vi.fn()}
      onCloseRight={vi.fn()}
    />
  )
}

const overflowButton = (): HTMLElement => screen.getByTestId('tab-overflow-btn')
const panelElement = (): HTMLElement => screen.getByTestId('tab-overflow-panel')
const rowButtons = (): HTMLButtonElement[] =>
  Array.from(
    screen
      .getByTestId('tab-overflow-list')
      .querySelectorAll<HTMLButtonElement>('.tab-overflow-main'),
  )
const openPanel = (): void => {
  fireEvent.click(overflowButton())
}

let scrollCalls: HTMLElement[] = []

beforeAll(() => {
  // jsdom 不实现 scrollIntoView：记录调用元素按行为断言。
  HTMLElement.prototype.scrollIntoView = vi.fn(function (this: HTMLElement) {
    scrollCalls.push(this)
  })
})

beforeEach(() => {
  useWorkspace.setState({ tabs: [], activeTabId: null })
  useUpdateStore.setState(useUpdateStore.getInitialState(), true)
  scrollCalls = []
  vi.clearAllMocks()
})

afterEach(() => {
  cleanup()
})

describe('溢出按钮与徽标', () => {
  it('页签存在时始终显示；徽标精确计数（>99 为 99+），aria-label 含精确数', () => {
    const ids = makeTabs([
      { title: 'web-01' },
      { title: 'web-02' },
    ])
    const { unmount } = renderBar({}, currentTabs(), ids[0].tabId)
    const button = overflowButton()
    expect(button.getAttribute('aria-label')).toBe('全部页签，共 2 个页签')
    expect(button.getAttribute('aria-haspopup')).toBe('dialog')
    expect(button.getAttribute('aria-controls')).toBe('tab-overflow-panel')
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(button.querySelector('.tab-count')?.textContent).toBe('2')
    fireEvent.click(button)
    expect(button.getAttribute('aria-expanded')).toBe('true')
    unmount()

    const many = makeTabs(
      Array.from({ length: 100 }, (_, index) => ({ title: `t-${index}` })),
    )
    renderBar({}, currentTabs(), many[0].tabId)
    const dense = overflowButton()
    expect(dense.querySelector('.tab-count')?.textContent).toBe('99+')
    expect(dense.getAttribute('aria-label')).toContain('100')
  })
})

describe('溢出面板尺寸与搜索', () => {
  it('30 个页签：320px 夹紧宽度、max-height 受限、列表内部滚动、搜索自动聚焦与过滤', () => {
    const ids = makeTabs(
      Array.from({ length: 30 }, (_, index) => ({
        title: `web-${String(index + 1).padStart(2, '0')}`,
      })),
    )
    const onSelect = vi.fn()
    renderBar({ onSelect }, currentTabs(), ids[4].tabId)
    openPanel()

    // 非模态对话框（无 aria-modal），宽度按视口夹紧。
    const panel = screen.getByRole('dialog', { name: '全部页签' })
    expect(panel.hasAttribute('aria-modal')).toBe(false)
    // jsdom 会把 calc() 归一为 "-8px + 100vw"；断言夹紧表达式本身。
    expect(panel.style.width).toContain('min(320px')
    expect(panel.style.width).toContain('100vw')
    expect(panel.style.maxHeight).toBe('min(60vh, 480px)')
    expect(screen.getByTestId('tab-overflow-list').className).toContain('tab-overflow-list')
    expect(rowButtons()).toHaveLength(30)

    const search = screen.getByTestId('tab-overflow-search')
    expect(document.activeElement).toBe(search)

    fireEvent.change(search, { target: { value: 'web-30' } })
    expect(rowButtons()).toHaveLength(1)
    expect(screen.getByTestId('tab-overflow-list').textContent).toContain('web-30')

    // 主机同为主字段。
    fireEvent.change(search, { target: { value: '10.0.0.1' } })
    expect(rowButtons()).toHaveLength(30)

    // 常驻 aria-live 节点：有结果时为空，无结果时填充文案。
    const empty = screen.getByTestId('tab-overflow-empty')
    expect(empty.textContent).toBe('')
    expect(empty.getAttribute('aria-live')).toBe('polite')
    fireEvent.change(search, { target: { value: '无此页签' } })
    expect(rowButtons()).toHaveLength(0)
    expect(screen.getByTestId('tab-overflow-empty')).toBe(empty)
    expect(empty.textContent).toBe('没有匹配的页签')

    fireEvent.change(search, { target: { value: 'web-30' } })
    fireEvent.click(rowButtons()[0])
    expect(onSelect).toHaveBeenCalledWith(ids[29].tabId)
    expect(screen.queryByTestId('tab-overflow-panel')).toBeNull()
    expect(document.activeElement).toBe(overflowButton())
  })

  it('页签数 ≤8 不显示搜索框；9 个起显示', () => {
    const eight = makeTabs(
      Array.from({ length: 8 }, (_, index) => ({ title: `web-${index + 1}` })),
    )
    const { unmount } = renderBar({}, currentTabs(), eight[0].tabId)
    openPanel()
    expect(screen.queryByTestId('tab-overflow-search')).toBeNull()
    unmount()

    const nine = makeTabs(
      Array.from({ length: 9 }, (_, index) => ({ title: `web-${index + 1}` })),
    )
    renderBar({}, currentTabs(), nine[0].tabId)
    openPanel()
    expect(screen.getByTestId('tab-overflow-search')).toBeTruthy()
  })
})

describe('溢出面板行与焦点', () => {
  it('当前项高亮/aria-current/「当前」；打开时当前项滚入可见', () => {
    const ids = makeTabs(
      Array.from({ length: 30 }, (_, index) => ({ title: `web-${index + 1}` })),
    )
    scrollCalls = []
    renderBar({}, currentTabs(), ids[10].tabId)
    openPanel()

    const rows = rowButtons()
    expect(rows[10].getAttribute('aria-current')).toBe('true')
    expect(rows[10].className).toContain('tab-overflow-main')
    expect(rows[10].textContent).toContain('当前')
    expect(rows[9].hasAttribute('aria-current')).toBe(false)
    expect(scrollCalls).toContain(rows[10])
  })

  it('行尾关闭不激活且面板保留；点击行激活并关闭、回焦溢出按钮', () => {
    const ids = makeTabs([
      { title: 'web-01' },
      { title: 'web-02' },
      { title: 'web-03' },
    ])
    const onSelect = vi.fn()
    const onClose = vi.fn()
    renderBar({ onSelect, onClose }, currentTabs(), ids[0].tabId)
    openPanel()

    const closeBtn = screen.getByTestId(`tab-overflow-close-${ids[2].tabId}`)
    expect(closeBtn.getAttribute('aria-label')).toBe('关闭 web-03')
    fireEvent.click(closeBtn)
    expect(onClose).toHaveBeenCalledWith(ids[2].tabId)
    expect(onSelect).not.toHaveBeenCalled()
    expect(panelElement()).toBeTruthy()

    fireEvent.click(rowButtons()[1])
    expect(onSelect).toHaveBeenCalledWith(ids[1].tabId)
    expect(screen.queryByTestId('tab-overflow-panel')).toBeNull()
    expect(document.activeElement).toBe(overflowButton())
  })

  it('条带末端行内关闭：条带 scroll 不关闭面板，焦点落相邻行（G1-1）', async () => {
    const ids = makeTabs(
      Array.from({ length: 30 }, (_, index) => ({ title: `web-${index + 1}` })),
    )
    render(<StoreDrivenTabBar />)
    openPanel()
    const strip = screen.getByRole('tablist')
    Object.defineProperty(strip, 'scrollWidth', { value: 2_000, configurable: true })
    Object.defineProperty(strip, 'clientWidth', { value: 300, configurable: true })
    strip.scrollLeft = 1_700
    fireEvent.scroll(strip)
    expect(panelElement()).toBeTruthy()

    // 关闭末行 → 条带宽度收缩/scrollLeft 夹紧并触发 scroll：面板不得关闭。
    fireEvent.click(screen.getByTestId(`tab-overflow-close-${ids[29].tabId}`))
    await waitFor(() => expect(rowButtons()).toHaveLength(29))
    strip.scrollLeft = 1_600
    fireEvent.scroll(strip)
    expect(panelElement()).toBeTruthy()
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByTestId(`tab-overflow-row-${ids[28].tabId}`),
      ),
    )

    // 其他区域（终端/页面）滚动仍按原行为关闭面板。
    fireEvent.scroll(document.body)
    expect(screen.queryByTestId('tab-overflow-panel')).toBeNull()
  })

  it('行内关闭/Delete 后焦点迁移：下一行 → 上一行 → 溢出按钮', async () => {
    const ids = makeTabs([{ title: 'web-01' }, { title: 'web-02' }, { title: 'web-03' }])
    render(<StoreDrivenTabBar />)
    openPanel()
    expect(rowButtons()).toHaveLength(3)

    // Delete 中间行 → 焦点落到下一行。
    rowButtons()[1].focus()
    fireEvent.keyDown(rowButtons()[1], { key: 'Delete' })
    await waitFor(() => expect(rowButtons()).toHaveLength(2))
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByTestId(`tab-overflow-row-${ids[2].tabId}`),
      ),
    )

    // 关闭末行 → 焦点落到上一行。
    fireEvent.click(screen.getByTestId(`tab-overflow-close-${ids[2].tabId}`))
    await waitFor(() => expect(rowButtons()).toHaveLength(1))
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByTestId(`tab-overflow-row-${ids[0].tabId}`),
      ),
    )

    // 关闭最后一行 → 空列表焦点落溢出按钮。
    fireEvent.click(screen.getByTestId(`tab-overflow-close-${ids[0].tabId}`))
    await waitFor(() => expect(rowButtons()).toHaveLength(0))
    await waitFor(() => expect(document.activeElement).toBe(overflowButton()))
  })

  it('面板打开期间页签集合变化时列表实时更新', () => {
    const ids = makeTabs([
      { title: 'web-01' },
      { title: 'web-02' },
      { title: 'web-03' },
    ])
    const { rerender } = renderBar({}, currentTabs(), ids[0].tabId)
    openPanel()
    expect(rowButtons()).toHaveLength(3)

    rerender(
      <TabBar
        tabs={currentTabs().filter((tab) => tab.id !== ids[1].tabId)}
        activeTabId={ids[0].tabId}
        onSelect={vi.fn()}
        onClose={vi.fn()}
        onReconnect={vi.fn()}
        onCloseOthers={vi.fn()}
        onCloseRight={vi.fn()}
      />,
    )
    expect(rowButtons()).toHaveLength(2)
    expect(screen.getByTestId('tab-overflow-list').textContent).not.toContain('web-02')
  })

  it('alertdialog 打开时面板自动关闭并回焦溢出按钮（焦点原在面板内）', async () => {
    const ids = makeTabs([
      { title: 'web-01' },
      { title: 'web-02' },
    ])
    renderBar({}, currentTabs(), ids[0].tabId)
    openPanel()
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'alertdialog')
    document.body.appendChild(dialog)
    await waitFor(() => expect(screen.queryByTestId('tab-overflow-panel')).toBeNull())
    expect(document.activeElement).toBe(overflowButton())
    dialog.remove()
  })

  it('面板 + 更新提示（role=dialog）：外部模态 Esc 不被面板吞，模态出现时面板关闭', async () => {
    const ids = makeTabs([
      { title: 'web-01' },
      { title: 'web-02' },
    ])
    renderBar({}, currentTabs(), ids[0].tabId)
    openPanel()
    const overlay = document.createElement('div')
    overlay.className = 'overlay-backdrop'
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    dialog.tabIndex = -1
    overlay.appendChild(dialog)
    document.body.appendChild(overlay)

    // MutationObserver 关闭面板前先派发 Esc：面板不得 preventDefault/stop。
    const notBlocked = fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(notBlocked).toBe(true)
    await waitFor(() => expect(screen.queryByTestId('tab-overflow-panel')).toBeNull())
    expect(document.activeElement).toBe(overflowButton())
    overlay.remove()
  })

  it('aria-modal=false 非模态浮层不关闭面板（R2）', async () => {
    const ids = makeTabs([
      { title: 'web-01' },
      { title: 'web-02' },
    ])
    renderBar({}, currentTabs(), ids[0].tabId)
    openPanel()
    const floating = document.createElement('div')
    floating.setAttribute('role', 'dialog')
    floating.setAttribute('aria-modal', 'false')
    document.body.appendChild(floating)
    // 让 MutationObserver 回调跑完后仍保持面板打开。
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.getByTestId('tab-overflow-panel')).toBeTruthy()
    // 非模态浮层不接管 Esc：面板仍按 F14 关闭。
    expect(fireEvent.keyDown(document.body, { key: 'Escape' })).toBe(false)
    expect(screen.queryByTestId('tab-overflow-panel')).toBeNull()
    floating.remove()
  })

  it('真实 UpdateDialog（aria-modal=true）出现时关闭面板，Esc 由更新提示处理（R2）', async () => {
    const ids = makeTabs([
      { title: 'web-01' },
      { title: 'web-02' },
    ])
    render(
      <>
        <TabBar
          tabs={currentTabs()}
          activeTabId={ids[0].tabId}
          onSelect={vi.fn()}
          onClose={vi.fn()}
          onReconnect={vi.fn()}
          onCloseOthers={vi.fn()}
          onCloseRight={vi.fn()}
        />
        <UpdateDialog />
      </>,
    )
    openPanel()
    act(() => {
      useUpdateStore.setState({
        phase: 'available',
        info: {
          version: '0.3.0',
          notes: null,
          date: null,
          download: vi.fn(),
          install: vi.fn(),
          close: vi.fn(),
        },
        promptOpen: true,
      })
    })
    await waitFor(() => expect(screen.queryByTestId('tab-overflow-panel')).toBeNull())

    // 面板已让出 Esc：更新提示按自身规则“稍后”关闭。
    fireEvent.keyDown(document.body, { key: 'Escape' })
    await waitFor(() => expect(useUpdateStore.getState().promptOpen).toBe(false))
  })

  it('搜索框：Home/End/ArrowUp 保持光标；ArrowDown/Enter/Tab 进列表；IME 不处理', () => {
    const ids = makeTabs(
      Array.from({ length: 9 }, (_, index) => ({ title: `web-${index + 1}` })),
    )
    renderBar({}, currentTabs(), ids[0].tabId)
    openPanel()
    const search = screen.getByTestId('tab-overflow-search')
    expect(document.activeElement).toBe(search)

    for (const key of ['Home', 'End', 'ArrowUp']) {
      const notBlocked = fireEvent.keyDown(search, { key })
      expect(notBlocked).toBe(true)
      expect(document.activeElement).toBe(search)
    }

    fireEvent.keyDown(search, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(rowButtons()[0])

    search.focus()
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(document.activeElement).toBe(rowButtons()[0])
    expect(panelElement()).toBeTruthy()

    search.focus()
    const tabNotBlocked = fireEvent.keyDown(search, { key: 'Tab' })
    expect(tabNotBlocked).toBe(false)
    expect(document.activeElement).toBe(rowButtons()[0])

    // Shift+Tab 不当作正向 Tab，交原生反向焦点。
    search.focus()
    const shiftTab = fireEvent.keyDown(search, { key: 'Tab', shiftKey: true })
    expect(shiftTab).toBe(true)
    expect(document.activeElement).toBe(search)

    // 无匹配时不拦截 Tab/Enter/ArrowDown（允许离开/无操作）。
    fireEvent.change(search, { target: { value: '无匹配' } })
    search.focus()
    for (const key of ['Tab', 'Enter', 'ArrowDown']) {
      const notBlocked = fireEvent.keyDown(search, { key })
      expect(notBlocked).toBe(true)
      expect(document.activeElement).toBe(search)
    }

    search.focus()
    const imeNotBlocked = fireEvent.keyDown(search, { key: 'Enter', isComposing: true })
    expect(imeNotBlocked).toBe(true)
    expect(document.activeElement).toBe(search)
  })

  it('搜索包含显示标题回退（主机地址/未命名页签）', () => {
    const ids = makeTabs([
      ...Array.from({ length: 8 }, (_, index) => ({ title: `web-${index + 1}` })),
      { title: '', host: 'fallback-host:22' },
      { title: '', host: '' },
    ])
    renderBar({}, currentTabs(), ids[0].tabId)
    openPanel()
    const search = screen.getByTestId('tab-overflow-search')

    fireEvent.change(search, { target: { value: 'fallback-host' } })
    expect(rowButtons()).toHaveLength(1)
    expect(rowButtons()[0].textContent).toContain('fallback-host:22')

    fireEvent.change(search, { target: { value: '未命名页签' } })
    expect(rowButtons()).toHaveLength(1)
    expect(rowButtons()[0].textContent).toContain('未命名页签')
  })

  it('9→8 页签搜索框隐藏时清空查询并恢复全部（再显示时输入为空）', () => {
    const ids = makeTabs(
      Array.from({ length: 9 }, (_, index) => ({ title: `web-${index + 1}` })),
    )
    const renderWith = (count: number) =>
      renderBar({}, currentTabs().slice(0, count), ids[0].tabId)
    const { rerender } = renderWith(9)
    openPanel()
    const search = screen.getByTestId('tab-overflow-search')
    fireEvent.change(search, { target: { value: 'web-9' } })
    expect(rowButtons()).toHaveLength(1)

    rerender(
      <TabBar
        tabs={currentTabs().slice(0, 8)}
        activeTabId={ids[0].tabId}
        onSelect={vi.fn()}
        onClose={vi.fn()}
        onReconnect={vi.fn()}
        onCloseOthers={vi.fn()}
        onCloseRight={vi.fn()}
      />,
    )
    expect(screen.queryByTestId('tab-overflow-search')).toBeNull()
    expect(rowButtons()).toHaveLength(8)

    rerender(
      <TabBar
        tabs={currentTabs()}
        activeTabId={ids[0].tabId}
        onSelect={vi.fn()}
        onClose={vi.fn()}
        onReconnect={vi.fn()}
        onCloseOthers={vi.fn()}
        onCloseRight={vi.fn()}
      />,
    )
    expect((screen.getByTestId('tab-overflow-search') as HTMLInputElement).value).toBe('')
    expect(rowButtons()).toHaveLength(9)
  })

  it('行键盘 Up/Down/Home/End/Enter；Delete 关闭聚焦行且面板保留', () => {
    const ids = makeTabs([
      { title: 'web-01' },
      { title: 'web-02' },
      { title: 'web-03' },
    ])
    const onSelect = vi.fn()
    const onClose = vi.fn()
    renderBar({ onSelect, onClose }, currentTabs(), ids[0].tabId)
    openPanel()
    const rows = rowButtons()
    expect(document.activeElement).toBe(rows[0])

    fireEvent.keyDown(rows[0], { key: 'ArrowDown' })
    expect(document.activeElement).toBe(rows[1])
    fireEvent.keyDown(rows[1], { key: 'End' })
    expect(document.activeElement).toBe(rows[2])
    fireEvent.keyDown(rows[2], { key: 'ArrowDown' })
    expect(document.activeElement).toBe(rows[0])
    fireEvent.keyDown(rows[0], { key: 'End' })
    expect(document.activeElement).toBe(rows[2])
    fireEvent.keyDown(rows[2], { key: 'Home' })
    expect(document.activeElement).toBe(rows[0])
    fireEvent.keyDown(rows[0], { key: 'ArrowUp' })
    expect(document.activeElement).toBe(rows[2])

    fireEvent.keyDown(rows[2], { key: 'Delete' })
    expect(onClose).toHaveBeenCalledWith(ids[2].tabId)
    expect(onSelect).not.toHaveBeenCalled()
    expect(panelElement()).toBeTruthy()

    // Enter 激活当前聚焦行并关闭。
    rowButtons()[1].focus()
    fireEvent.keyDown(rowButtons()[1], { key: 'Enter' })
    expect(onSelect).toHaveBeenCalledWith(ids[1].tabId)
    expect(screen.queryByTestId('tab-overflow-panel')).toBeNull()
  })

  it('Esc 关闭回焦溢出按钮；外部点击关闭不激活', () => {
    const ids = makeTabs([
      { title: 'web-01' },
      { title: 'web-02' },
    ])
    const onSelect = vi.fn()
    renderBar({ onSelect }, currentTabs(), ids[0].tabId)

    openPanel()
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })
    expect(screen.queryByTestId('tab-overflow-panel')).toBeNull()
    expect(document.activeElement).toBe(overflowButton())

    openPanel()
    fireEvent.pointerDown(document.body)
    expect(screen.queryByTestId('tab-overflow-panel')).toBeNull()
    expect(onSelect).not.toHaveBeenCalled()

    // 焦点在面板外时 Esc 同样关闭（F14）。
    openPanel()
    overflowButton().focus()
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(screen.queryByTestId('tab-overflow-panel')).toBeNull()
    expect(document.activeElement).toBe(overflowButton())
  })

  it('标题 title/ellipsis 回退：空标题用主机，再无则「未命名页签」', () => {
    const ids = makeTabs([
      { title: '', host: 'host-a:22' },
      { title: '', host: '' },
    ])
    renderBar({}, currentTabs(), ids[0].tabId)
    expect(screen.getByTestId(`tab-${ids[0].tabId}`).getAttribute('title')).toBe('host-a:22')
    expect(screen.getByTestId(`tab-${ids[0].tabId}`).textContent).toContain('host-a:22')
    expect(screen.getByTestId(`tab-${ids[1].tabId}`).getAttribute('title')).toBe('未命名页签')

    fireEvent.click(overflowButton())
    const rows = rowButtons()
    expect(rows[0].getAttribute('title')).toBe('host-a:22')
    expect(rows[1].getAttribute('title')).toBe('未命名页签')
  })
})

describe('条带滚轮与滚动', () => {
  it('纯 deltaY 转横滚并阻止默认；deltaX/Shift 与组合增量交原生', () => {
    const ids = makeTabs([
      { title: 'web-01' },
      { title: 'web-02' },
    ])
    renderBar({}, currentTabs(), ids[0].tabId)
    const strip = screen.getByRole('tablist')

    const notBlocked = fireEvent.wheel(strip, { deltaY: 120 })
    expect(notBlocked).toBe(false)
    expect(strip.scrollLeft).toBe(120)

    const shiftNotBlocked = fireEvent.wheel(strip, { deltaY: 120, shiftKey: true })
    expect(shiftNotBlocked).toBe(true)
    expect(strip.scrollLeft).toBe(120)

    const horizontal = fireEvent.wheel(strip, { deltaX: 40, deltaY: 0 })
    expect(horizontal).toBe(true)

    const mixed = fireEvent.wheel(strip, { deltaX: 20, deltaY: 30 })
    expect(mixed).toBe(true)
    expect(strip.scrollLeft).toBe(120)
  })

  it('活动页签变化时滚入可见（block/inline: nearest）', () => {
    const ids = makeTabs([
      { title: 'web-01' },
      { title: 'web-02' },
    ])
    const props = (activeTabId: string): TabBarProps => ({
      tabs: currentTabs(),
      activeTabId,
      onSelect: vi.fn(),
      onClose: vi.fn(),
      onReconnect: vi.fn(),
      onCloseOthers: vi.fn(),
      onCloseRight: vi.fn(),
    })
    const { rerender } = render(<TabBar {...props(ids[0].tabId)} />)
    const target = screen.getByTestId(`tab-${ids[1].tabId}`)
    const scrollSpy = vi.fn()
    target.scrollIntoView = scrollSpy

    rerender(<TabBar {...props(ids[1].tabId)} />)
    expect(scrollSpy).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' })
  })

  it('条带可滚时显示边缘渐变提示', () => {
    const ids = makeTabs([
      { title: 'web-01' },
      { title: 'web-02' },
    ])
    const { container } = renderBar({}, currentTabs(), ids[0].tabId)
    const strip = screen.getByRole('tablist')
    Object.defineProperty(strip, 'scrollWidth', { value: 900, configurable: true })
    Object.defineProperty(strip, 'clientWidth', { value: 300, configurable: true })

    fireEvent.scroll(strip)
    expect(container.querySelector('.tab-strip-fade-right')).toBeTruthy()
    expect(container.querySelector('.tab-strip-fade-left')).toBeNull()

    strip.scrollLeft = 600
    fireEvent.scroll(strip)
    expect(container.querySelector('.tab-strip-fade-left')).toBeTruthy()
    expect(container.querySelector('.tab-strip-fade-right')).toBeNull()
  })
})
