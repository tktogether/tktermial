//! 共享右键菜单测试（H1）：role 语义、首项聚焦、方向键/Home/End/Enter/Space、
//! Esc/Tab/外部点击关闭与关闭回焦、禁用项跳过、近右/下窗沿翻转；
//! 外部目标 stopPropagation 时仍关闭（window 捕获 pointerdown/click）。

import { useRef, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within, waitFor } from '@testing-library/react'
import ContextMenu, { type ContextMenuEntry } from '../ContextMenu'
import { ALERT_DIALOG_OPEN_EVENT } from '../alertDialogStack'
import { QUICK_COMMAND_PALETTE_OPEN_EVENT } from '../quickCommandPaletteGuard'
import UpdateDialog from '../../features/update/UpdateDialog'
import { useUpdateStore } from '../../features/update/updateStore'
import '../../i18n'

/** 打开可 Esc 关闭的更新提示（available 态）。 */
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

function Host(props: {
  entries: ContextMenuEntry[]
  x?: number
  y?: number
  label?: string
  /** 外部阻断按钮动作（stopPropagation 模拟目录行/台账行的既有冒泡阻断）。 */
  onExternal?: () => void
}) {
  const { entries, x = 40, y = 40, label = '测试菜单', onExternal } = props
  const [open, setOpen] = useState(true)
  const triggerRef = useRef<HTMLButtonElement>(null)
  return (
    <div>
      <button ref={triggerRef} type="button" onClick={() => setOpen(true)}>
        来源
      </button>
      <button type="button">其他</button>
      <button
        type="button"
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation()
          onExternal?.()
        }}
      >
        阻断外部
      </button>
      <ContextMenu
        open={open}
        x={x}
        y={y}
        entries={entries}
        onClose={() => setOpen(false)}
        returnFocusRef={triggerRef}
        label={label}
      />
    </div>
  )
}

function entriesOf(labels: Array<string | { label: string; disabled?: boolean; danger?: boolean; title?: string; descriptionId?: string }>, action = vi.fn()): ContextMenuEntry[] {
  return labels.map((item) =>
    typeof item === 'string' ? { label: item, action } : { ...item, action },
  )
}

/** 触发元素排除宿主：pointerdown/click 落在开关按钮时不外部关闭，由宿主
 * 自己的 click 处理器切换开关（模拟台账“更多”按钮）。 */
function TriggerHost() {
  const [open, setOpen] = useState(true)
  const triggerRef = useRef<HTMLButtonElement>(null)
  return (
    <div>
      <button ref={triggerRef} type="button" onClick={() => setOpen((value) => !value)}>
        开关
      </button>
      <ContextMenu
        open={open}
        x={40}
        y={40}
        entries={entriesOf(['甲'])}
        onClose={() => setOpen(false)}
        returnFocusRef={triggerRef}
        ignorePointerDownRef={triggerRef}
        label="开关菜单"
      />
    </div>
  )
}

afterEach(() => {
  cleanup()
  act(() => {
    useUpdateStore.setState(useUpdateStore.getInitialState(), true)
  })
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('ContextMenu 共享右键菜单', () => {
  it('role=menu/menuitem + aria-label；打开聚焦首个可用项（跳过禁用项）', () => {
    const entries = entriesOf([
      { label: '禁用项', disabled: true },
      '第一项',
      { label: '危险项', danger: true, title: '不可恢复' },
    ])
    render(<Host entries={entries} />)

    const menu = screen.getByRole('menu', { name: '测试菜单' })
    expect(menu.className).toContain('ctx-menu')
    const items = within(menu).getAllByRole('menuitem')
    expect(items).toHaveLength(3)
    expect(items[0].hasAttribute('disabled')).toBe(true)
    expect(items[2].className).toContain('danger')
    expect(items[2].getAttribute('title')).toBe('不可恢复')
    // 首项聚焦 = 首个可用项。
    expect(document.activeElement).toBe(items[1])
  })

  it('ArrowUp/Down 循环、Home/End 首末，禁用项被跳过', () => {
    render(<Host entries={entriesOf([{ label: '禁用', disabled: true }, '一', '二', '三'])} />)
    const items = within(screen.getByRole('menu')).getAllByRole('menuitem')

    expect(document.activeElement).toBe(items[1])
    fireEvent.keyDown(document.activeElement as Element, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(items[2])
    fireEvent.keyDown(document.activeElement as Element, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(items[3])
    // 末项向下回到首个可用项（跳过禁用项）。
    fireEvent.keyDown(document.activeElement as Element, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(items[1])
    // 首项向上回到末项。
    fireEvent.keyDown(document.activeElement as Element, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(items[3])
    fireEvent.keyDown(document.activeElement as Element, { key: 'Home' })
    expect(document.activeElement).toBe(items[1])
    fireEvent.keyDown(document.activeElement as Element, { key: 'End' })
    expect(document.activeElement).toBe(items[3])
  })

  it('Enter/Space 执行当前项：动作恰一次、菜单关闭并回焦来源', () => {
    const action = vi.fn()
    render(<Host entries={entriesOf(['执行'], action)} />)
    const first = within(screen.getByRole('menu')).getByRole('menuitem', { name: '执行' })
    expect(document.activeElement).toBe(first)

    fireEvent.keyDown(first, { key: 'Enter' })
    expect(action).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '来源' }))

    // 再次打开（来源按钮）→ Space 同样执行。
    fireEvent.click(screen.getByRole('button', { name: '来源' }))
    fireEvent.keyDown(document.activeElement as Element, { key: ' ' })
    expect(action).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('点击条目执行并回焦来源；Esc/Tab 关闭并回焦', () => {
    const action = vi.fn()
    render(<Host entries={entriesOf(['甲', '乙'], action)} />)
    const trigger = screen.getByRole('button', { name: '来源' })

    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '乙' }))
    expect(action).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(trigger)

    // Esc。
    fireEvent.click(trigger)
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)

    // Tab：关闭但不拦截默认键（回焦来源后由浏览器继续原生顺序）。
    fireEvent.click(trigger)
    fireEvent.keyDown(document.activeElement as Element, { key: 'Tab' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('点击外部关闭（不强行回焦）；resize 关闭', () => {
    render(<Host entries={entriesOf(['甲'])} />)
    expect(screen.getByRole('menu')).toBeTruthy()
    fireEvent.click(document.body)
    expect(screen.queryByRole('menu')).toBeNull()

    // 重新打开 → resize 关闭。
    fireEvent.click(screen.getByRole('button', { name: '来源' }))
    expect(screen.getByRole('menu')).toBeTruthy()
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('外部按钮 stopPropagation 仍关闭菜单（window 捕获），按钮动作照常执行', () => {
    const onExternal = vi.fn()
    render(<Host entries={entriesOf(['甲'])} onExternal={onExternal} />)
    expect(screen.getByRole('menu')).toBeTruthy()

    const external = screen.getByRole('button', { name: '阻断外部' })
    // 真实点击序列：pointerdown 先到 window 捕获监听；按钮 onClick 阻断冒泡。
    fireEvent.pointerDown(external)
    fireEvent.click(external)
    expect(onExternal).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('菜单内 pointerdown/click 不误关：动作恰一次并正常关闭', () => {
    const action = vi.fn()
    render(<Host entries={entriesOf(['执行'], action)} />)
    const item = within(screen.getByRole('menu')).getByRole('menuitem', { name: '执行' })

    fireEvent.pointerDown(item)
    expect(screen.getByRole('menu')).toBeTruthy()
    fireEvent.click(item)
    expect(action).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('近右窗沿向左翻、近下窗沿向上翻，并夹紧在视口内', () => {
    vi.stubGlobal('innerWidth', 320)
    vi.stubGlobal('innerHeight', 200)
    render(<Host entries={entriesOf(['一', '二', '三', '四'])} x={300} y={190} />)
    const menu = screen.getByRole('menu')
    // 回退尺寸 160×152（4×36+8）：300-160=140；190-152=38。
    expect(menu.style.left).toBe('140px')
    expect(menu.style.top).toBe('38px')
  })

  it('全部禁用时聚焦菜单壳，方向键不移动焦点', () => {
    render(<Host entries={entriesOf([{ label: '甲', disabled: true }, { label: '乙', disabled: true }])} />)
    const menu = screen.getByRole('menu')
    expect(document.activeElement).toBe(menu)
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(menu)
  })

  it('ignorePointerDownRef：触发元素 pointerdown 不关闭；click 由宿主切换并最终关闭', () => {
    render(<TriggerHost />)
    const trigger = screen.getByRole('button', { name: '开关' })
    expect(screen.getByRole('menu', { name: '开关菜单' })).toBeTruthy()

    // 真实序列：pointerdown 不被当成外部点击（否则 click 后又重开）。
    fireEvent.pointerDown(trigger)
    expect(screen.getByRole('menu', { name: '开关菜单' })).toBeTruthy()
    fireEvent.click(trigger)
    expect(screen.queryByRole('menu')).toBeNull()

    // 再次点击（菜单关闭态）→ 宿主正常打开。
    fireEvent.click(trigger)
    expect(screen.getByRole('menu', { name: '开关菜单' })).toBeTruthy()
  })

  it('菜单打开期间滚动（捕获）关闭；卸载时清理 scroll 监听', () => {
    const addSpy = vi.spyOn(window, 'addEventListener')
    const removeSpy = vi.spyOn(window, 'removeEventListener')
    const view = render(<Host entries={entriesOf(['甲'])} />)
    expect(screen.getByRole('menu')).toBeTruthy()

    // 内部/外部容器滚动都会冒泡到 window 捕获监听。
    fireEvent.scroll(document.body)
    expect(screen.queryByRole('menu')).toBeNull()

    // 重新打开：验证捕获注册（scroll, capture=true）。
    fireEvent.click(screen.getByRole('button', { name: '来源' }))
    expect(screen.getByRole('menu')).toBeTruthy()
    const scrollAdd = addSpy.mock.calls.find(
      ([type, , options]) => type === 'scroll' && options === true,
    )
    expect(scrollAdd).toBeTruthy()

    view.unmount()
    const scrollRemove = removeSpy.mock.calls.find(
      ([type, , options]) => type === 'scroll' && options === true,
    )
    expect(scrollRemove).toBeTruthy()
  })

  it('条目 descriptionId 写入 aria-describedby（禁用原因可读）', () => {
    render(
      <Host
        entries={entriesOf([
          { label: '下载', disabled: true, title: '目录不可用', descriptionId: 'reason-1' },
        ])}
      />,
    )
    const item = within(screen.getByRole('menu')).getByRole('menuitem', { name: '下载' })
    expect(item.getAttribute('aria-describedby')).toBe('reason-1')
  })

  it('alertdialog 打开时关闭菜单并回焦来源元素（N-06）', () => {
    render(<Host entries={entriesOf(['甲'])} />)
    expect(screen.getByRole('menu')).toBeTruthy()

    act(() => {
      window.dispatchEvent(
        new CustomEvent(ALERT_DIALOG_OPEN_EVENT, {
          detail: { kind: null },
        }),
      )
    })

    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: '来源' }),
    )
  })

  it('命令面板打开事件关闭菜单并回焦来源元素（M2c Task 3 F1）', () => {
    render(<Host entries={entriesOf(['甲'])} />)
    expect(screen.getByRole('menu')).toBeTruthy()

    act(() => {
      window.dispatchEvent(new CustomEvent(QUICK_COMMAND_PALETTE_OPEN_EVENT))
    })

    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: '来源' }),
    )
  })

  it('更新提示打开时关闭菜单并回焦来源；关闭提示后来源仍是焦点（N-09）', async () => {
    render(
      <>
        <Host entries={entriesOf(['甲'])} />
        <UpdateDialog />
      </>,
    )
    const menu = screen.getByRole('menu')
    // 菜单打开聚焦首项（焦点分裂的起点）。
    expect(menu.contains(document.activeElement)).toBe(true)

    showUpdatePrompt()
    await screen.findByRole('dialog', { name: '软件更新' })

    // 55 提示与 60 菜单不并存；菜单关闭路径已把焦点交还来源。
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: '下载并安装' }),
    )

    // 提示关闭后入口归位：焦点回到菜单来源。
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '软件更新' })).toBeNull(),
    )
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: '来源' }),
    )
  })

  it('更新提示已打开时菜单不打开（打开即关闭，N-09）', async () => {
    render(<UpdateDialog />)
    showUpdatePrompt()
    await screen.findByRole('dialog', { name: '软件更新' })

    render(<Host entries={entriesOf(['甲'])} />)
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
  })
})