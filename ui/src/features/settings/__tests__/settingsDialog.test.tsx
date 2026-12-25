//! F5 Task 5-1b：应用内设置覆盖层（TDD）。
//!
//! 覆盖：
//! - 默认渲染：六个分区（外观/终端/传输/下载/历史/关于）与各自默认值，
//!   不出现同步、更新、语言、快捷键等未实现项；
//! - 外观：主题单选即时生效、方向键切换、焦点保留；
//! - 终端：字号步进（12–18，边界 aria-disabled 保留焦点）、光标闪烁即时
//!   写入共享 store；
//! - 传输：并发步进成功写 store、失败/忙碌/边界行为；带宽输入校验、应用
//!   成功/失败、忙碌防重复与当前值禁用；
//! - 下载：系统默认解析/无法解析、空输入禁用、相对路径前端拦截、合法路径
//!   后端探测成功写入、后端错误码映射、恢复默认只改草稿、打开时探测失败
//!   警告；
//! - 历史：非法值（空/0/3651/5001/小数/科学计数法）不写 store、双错误与
//!   首错聚焦、合法保存共享 useTransferHistoryStore 并立即裁剪、恢复默认；
//! - 焦点/关闭：初始焦点当前选中主题单选、Tab 循环、焦点外逃收回、Esc（isComposing
//!   不关闭）、背板 mousedown/mouseup 双确认、alertdialog 让出、关闭回入口；
//! - 关于：getVersion 成功/失败（未知）；
//! - App 入口：Settings 按钮非禁用、点击打开、设置打开期间全局快捷键不生效；
//! - CSS：面板尺寸、标题行 56、内容滚动、44px 关闭按钮。

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { StrictMode, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getVersion } from '@tauri-apps/api/app'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { downloadDir } from '@tauri-apps/api/path'
import SettingsDialog from '../SettingsDialog'
import { ThemeProvider } from '../../../theme/ThemeProvider'
import { THEME_STORAGE_KEY } from '../../../theme/theme-utils'
import {
  DEFAULT_TERMINAL_SETTINGS,
  useTerminalSettingsStore,
} from '../terminalSettings'
import {
  DEFAULT_DOWNLOAD_SETTINGS,
  useDownloadSettingsStore,
} from '../downloadSettings'
import {
  DEFAULT_TRANSFER_SETTINGS,
  TRANSFER_SETTINGS_STORAGE_KEY,
  useTransferSettingsStore,
} from '../transferSettings'
import {
  DEFAULT_TRANSFER_HISTORY_SETTINGS,
  TRANSFER_HISTORY_SETTINGS_KEY,
  useTransferHistoryStore,
  type TransferHistoryRecord,
} from '../../sftp/transferHistory'
import {
  CURSOR_HIGHLIGHT_STORAGE_KEY,
  DEFAULT_CURSOR_HIGHLIGHT,
  useCursorHighlightSettings,
} from '../../cursor/cursorHighlightSettings'
import { useUpdateStore } from '../../update/updateStore'
import { useDataConsolidationStore } from '../../dataConsolidation/settingsStore'
import type { UpdateStoreState } from '../../update/updateStore'
import UpdateDialog from '../../update/UpdateDialog'
import {
  UPDATE_SETTINGS_STORAGE_KEY,
  useUpdateSettings,
} from '../../update/updateSettings'
import {
  UpdateClientError,
  type PendingUpdate,
} from '../../update/updateClient'
import App from '../../../App'
import { useWorkspace } from '../../../stores/workspace'
import type { Bookmark } from '../../connections/store'
import '../../../i18n'

const checkForUpdateMock = vi.hoisted(() => vi.fn())

vi.mock('@tauri-apps/api/app', () => ({ getVersion: vi.fn() }))
vi.mock('../../update/updateClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../update/updateClient')>()
  return { ...actual, checkForUpdate: checkForUpdateMock }
})
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
vi.mock('@tauri-apps/api/path', () => ({
  downloadDir: vi.fn(),
  homeDir: vi.fn().mockResolvedValue('/home/user'),
}))
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    options: Record<string, unknown> = {}
    loadAddon = vi.fn()
    open = vi.fn()
    write = vi.fn()
    onData = vi.fn().mockReturnValue({ dispose: vi.fn() })
    onResize = vi.fn().mockReturnValue({ dispose: vi.fn() })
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
vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class {
    onContextLoss = vi.fn()
    dispose = vi.fn()
  },
}))

const invokeMock = vi.mocked(invoke)
const listenMock = vi.mocked(listen)
const downloadDirMock = vi.mocked(downloadDir)
const getVersionMock = vi.mocked(getVersion)

const WINDOWS_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko)'

/** 设置页测试宿主：入口按钮 + 条件渲染的覆盖层（关闭即卸载并归还焦点）。 */
function Harness({ onClose }: { onClose: () => void }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        data-testid="settings-opener"
        onClick={() => setOpen(true)}
      >
        打开设置
      </button>
      {open && (
        <SettingsDialog
          open
          onClose={() => {
            setOpen(false)
            onClose()
          }}
        />
      )}
    </>
  )
}

interface OpenedDialog {
  opener: HTMLButtonElement
  onClose: ReturnType<typeof vi.fn>
}

function openDialog(): OpenedDialog {
  const onClose = vi.fn()
  render(
    <ThemeProvider>
      <Harness onClose={onClose} />
    </ThemeProvider>,
  )
  const opener = screen.getByTestId('settings-opener') as HTMLButtonElement
  opener.focus()
  fireEvent.click(opener)
  return { opener, onClose }
}

function dialog(): HTMLElement {
  return screen.getByTestId('settings-dialog')
}

function section(
  id:
    | 'appearance'
    | 'terminal'
    | 'transfer'
    | 'download'
    | 'history'
    | 'security'
    | 'about',
): HTMLElement {
  return screen.getByTestId(`settings-section-${id}`)
}

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function storedJson(key: string): unknown {
  const raw = window.localStorage.getItem(key)
  return raw === null ? null : (JSON.parse(raw) as unknown)
}

function historyRecord(
  patch: Partial<TransferHistoryRecord> = {},
): TransferHistoryRecord {
  return {
    historyKey: 'hk-1',
    id: 1,
    sessionId: 7,
    hostId: 'host-a',
    direction: 'download',
    localPath: 'C:\\下载\\a.bin',
    remotePath: '/home/user/a.bin',
    size: 1024,
    result: 'done',
    finishedAt: Date.now(),
    ...patch,
  }
}

/** 读取样式表并返回指定选择器规则体（支持逗号选择器组；CSS 断言用）。 */
function cssRuleIn(styles: string, selector: string): string {
  const source = styles.replace(/\/\*[\s\S]*?\*\//g, '')
  for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = match[1].split(',').map((entry) => entry.trim())
    if (selectors.includes(selector)) return match[2]
  }
  throw new Error(`CSS rule not found: ${selector}`)
}

function cssFile(name: 'components.css' | 'tokens.css'): string {
  return readFileSync(
    join(import.meta.dirname, '..', '..', '..', 'styles', name),
    'utf-8',
  )
}

function cssRule(selector: string): string {
  return cssRuleIn(cssFile('components.css'), selector)
}

function tokenRule(selector: string): string {
  return cssRuleIn(cssFile('tokens.css'), selector)
}

/** 从规则体读取 #RRGGBB 字面量 token（用于对比度计算）。 */
function hexToken(rule: string, name: string): string {
  const match = new RegExp(`--${name}:\\s*(#[0-9A-Fa-f]{6})`).exec(rule)
  if (match === null) throw new Error(`Hex token not found: --${name}`)
  return match[1]
}

/** WCAG 2.x 相对亮度与对比度（与 tokens.test.ts 同口径）。 */
function srgbChannel(channel: number): number {
  const value = channel / 255
  return value <= 0.04045
    ? value / 12.92
    : ((value + 0.055) / 1.055) ** 2.4
}

function relativeLuminance(hex: string): number {
  const value = hex.replace('#', '')
  const [r, g, b] = [
    Number.parseInt(value.slice(0, 2), 16),
    Number.parseInt(value.slice(2, 4), 16),
    Number.parseInt(value.slice(4, 6), 16),
  ]
  return (
    0.2126 * srgbChannel(r) +
    0.7152 * srgbChannel(g) +
    0.0722 * srgbChannel(b)
  )
}

function contrastRatio(foreground: string, background: string): number {
  const first = relativeLuminance(foreground)
  const second = relativeLuminance(background)
  const lighter = Math.max(first, second)
  const darker = Math.min(first, second)
  return (lighter + 0.05) / (darker + 0.05)
}

beforeEach(() => {
  Object.defineProperty(window.navigator, 'userAgent', {
    configurable: true,
    value: WINDOWS_UA,
  })
  window.localStorage.clear()
  document.documentElement.removeAttribute('data-theme')
  act(() => {
    useTerminalSettingsStore.setState({
      settings: { ...DEFAULT_TERMINAL_SETTINGS },
    })
    useDownloadSettingsStore.setState({
      settings: { ...DEFAULT_DOWNLOAD_SETTINGS },
    })
    useTransferSettingsStore.setState({
      settings: { ...DEFAULT_TRANSFER_SETTINGS },
    })
    useTransferHistoryStore.setState({
      records: [],
      settings: { ...DEFAULT_TRANSFER_HISTORY_SETTINGS },
      tombstones: [],
      clearedAt: null,
      processKeys: {},
      persistenceEnabled: true,
    })
    useWorkspace.setState({ tabs: [], activeTabId: null })
    useDataConsolidationStore.getState().resetForTest()
    useUpdateStore.setState(useUpdateStore.getInitialState(), true)
    useUpdateSettings.setState({ autoCheck: true, skippedVersion: null })
  })
  checkForUpdateMock.mockReset()
  checkForUpdateMock.mockResolvedValue(null)
  invokeMock.mockReset()
  invokeMock.mockImplementation(async (command: string) => {
    if (command === 'local_check_writable_dir') return undefined
    return undefined
  })
  listenMock.mockReset()
  listenMock.mockImplementation((async () => () => {}) as never)
  downloadDirMock.mockReset()
  downloadDirMock.mockResolvedValue('C:\\Users\\me\\Downloads')
  getVersionMock.mockReset()
  getVersionMock.mockResolvedValue('0.1.0')
})

afterEach(() => {
  cleanup()
  window.localStorage.clear()
  document.documentElement.removeAttribute('data-theme')
})

describe('默认渲染与分区范围', () => {
  it('七个分区按固定顺序渲染', () => {
    openDialog()
    const content = within(dialog())
    const headings = content
      .getAllByRole('heading', { level: 3 })
      .map((heading) => heading.textContent)
    expect(headings).toEqual([
      '外观',
      '终端',
      '终端增强',
      '命令历史',
      '数据与存储',
      '同步与备份',
      '传输',
      '窗口',
      '下载',
      '历史',
      '安全',
      '应用锁',
      '关于',
    ])
    expect(dialog().getAttribute('role')).toBe('dialog')
    expect(dialog().getAttribute('aria-modal')).toBe('true')
    expect(dialog().getAttribute('aria-labelledby')).toBeTruthy()
  })

  it('默认值：暗色主题、字号 13、光标闪烁开、并发 3、历史 30 天 / 200 条', async () => {
    openDialog()
    const content = within(dialog())
    expect(
      (content.getByRole('radio', { name: '暗色' }) as HTMLInputElement).checked,
    ).toBe(true)
    expect(
      (content.getByRole('radio', { name: '浅色' }) as HTMLInputElement).checked,
    ).toBe(false)
    expect(content.getByTestId('settings-font-value').textContent).toBe('13px')
    const terminal = within(section('terminal'))
    expect(
      (terminal.getByRole('radio', { name: '开' }) as HTMLInputElement).checked,
    ).toBe(true)
    expect(
      content.getByTestId('settings-concurrency-value').textContent,
    ).toBe('3')
    expect(
      (content.getByLabelText('保留天数') as HTMLInputElement).value,
    ).toBe('30')
    expect(
      (content.getByLabelText('保留条数') as HTMLInputElement).value,
    ).toBe('200')
    expect(
      content.getByTestId('settings-history-status').textContent,
    ).toBe('当前：30 天 / 200 条')
    await waitFor(() =>
      expect(content.getByTestId('settings-version').textContent).toBe('0.1.0'),
    )
    expect(
      content.getByText('TKtermial Source-Available License 1.0'),
    ).toBeTruthy()
  })

  it('内容区为可聚焦 region；关于字段与生效说明完整', async () => {
    openDialog()
    const content = screen.getByTestId('settings-content')
    expect(content.getAttribute('role')).toBe('region')
    expect(content.getAttribute('aria-label')).toBe('设置内容')
    expect(content.tabIndex).toBe(0)

    const about = section('about')
    expect(within(about).getByText('TKTERMINAL')).toBeTruthy()
    expect(
      within(about).getByText(
        '源码可见、可审计；使用、复制与分发范围以仓库 LICENSE 为准；按现状提供，不附带担保。',
      ),
    ).toBeTruthy()
    await waitFor(() =>
      expect(within(about).getByTestId('settings-version').textContent).toBe(
        '0.1.0',
      ),
    )
    expect(
      section('appearance').querySelector('.settings-section-effect')
        ?.textContent,
    ).toBe('即时生效')
    expect(
      section('terminal').querySelector('.settings-section-effect')?.textContent,
    ).toBe('即时生效')
    expect(
      section('transfer').querySelector('.settings-section-effect')?.textContent,
    ).toBe('即时生效')
    expect(
      section('download').querySelector('.settings-section-effect')?.textContent,
    ).toBe('保存后生效')
    expect(
      section('history').querySelector('.settings-section-effect')?.textContent,
    ).toBe('保存后生效')
    expect(
      section('about').querySelector('.settings-section-effect')?.textContent,
    ).toBe('可修改')
  })

  it('不出现语言、快捷键等未实现项；关于分区已有更新控件', () => {
    openDialog()
    const content = within(dialog())
    for (const absent of ['语言', '快捷键']) {
      expect(content.queryByText(absent)).toBeNull()
    }
    const about = section('about')
    expect(
      within(about).getByRole('switch', { name: '启动时自动检查更新' }),
    ).toBeTruthy()
    expect(
      within(about).getByRole('button', { name: '检查更新' }),
    ).toBeTruthy()
  })

  it('下载默认跟随系统目录并显示解析路径；空输入时保存与恢复默认禁用', async () => {
    openDialog()
    const download = section('download')
    await waitFor(() =>
      expect(
        within(download).getByTestId('settings-download-status').textContent,
      ).toBe('当前：系统下载目录（C:\\Users\\me\\Downloads）'),
    )
    expect(
      (within(download).getByRole('button', { name: '保存' }) as HTMLButtonElement)
        .getAttribute('aria-disabled'),
    ).toBe('true')
    expect(
      (within(download).getByRole('button', { name: '保存' }) as HTMLButtonElement)
        .disabled,
    ).toBe(false)
    expect(
      (
        within(download).getByRole('button', {
          name: '恢复默认值',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false)
    expect(
      (
        within(download).getByRole('button', {
          name: '恢复默认值',
        }) as HTMLButtonElement
      ).getAttribute('aria-disabled'),
    ).toBe('true')
    expect(
      (within(download).getByTestId(
        'settings-download-input',
      ) as HTMLInputElement).getAttribute('aria-invalid'),
    ).toBeNull()
    const downloadInput = within(download).getByTestId(
      'settings-download-input',
    ) as HTMLInputElement
    const downloadHint = within(download).getByText(
      '留空使用系统下载目录；填写时必须为存在且可写的绝对路径。保存只影响之后的下载任务。',
    )
    expect(downloadInput.getAttribute('aria-describedby')).toBe(
      downloadHint.id,
    )
    expect(useDownloadSettingsStore.getState().settings.downloadDir).toBeNull()
    expect(window.localStorage.getItem('tk-download-settings')).toBeNull()
  })

  it('系统默认目录无法解析时状态行显示警告，不阻塞空输入', async () => {
    downloadDirMock.mockResolvedValue('   ')
    openDialog()
    const download = section('download')
    const status = within(download).getByTestId('settings-download-status')
    await waitFor(() =>
      expect(status.textContent).toBe('当前：系统下载目录（无法解析）'),
    )
    expect(status.classList.contains('settings-status-warn')).toBe(true)
    expect(within(download).queryByRole('alert')).toBeNull()
    expect(useDownloadSettingsStore.getState().settings.downloadDir).toBeNull()
  })
})

describe('外观分区', () => {
  it('点击浅色/暗色即时切换 data-theme 与持久化，焦点保留在选项上', () => {
    openDialog()
    const dark = screen.getByRole('radio', { name: '暗色' }) as HTMLInputElement
    const light = screen.getByRole('radio', { name: '浅色' }) as HTMLInputElement

    light.focus()
    fireEvent.click(light)
    expect(document.documentElement.getAttribute('data-theme')).toBe('light')
    expect(window.localStorage.getItem('tk-theme')).toBeNull()
    expect(light.checked).toBe(true)
    expect(document.activeElement).toBe(light)

    dark.focus()
    fireEvent.click(dark)
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
    expect(window.localStorage.getItem('tk-theme')).toBeNull()
    expect(dark.checked).toBe(true)
    expect(document.activeElement).toBe(dark)
  })

  it('任意方向键在两主题选项间循环切换并移动焦点', () => {
    openDialog()
    const dark = screen.getByRole('radio', { name: '暗色' }) as HTMLInputElement
    const light = screen.getByRole('radio', { name: '浅色' }) as HTMLInputElement
    dark.focus()
    fireEvent.keyDown(dark, { key: 'ArrowLeft' })
    expect(document.documentElement.getAttribute('data-theme')).toBe('light')
    expect(document.activeElement).toBe(light)
    fireEvent.keyDown(light, { key: 'ArrowRight' })
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
    expect(document.activeElement).toBe(dark)
    fireEvent.keyDown(dark, { key: 'ArrowDown' })
    expect(document.documentElement.getAttribute('data-theme')).toBe('light')
    expect(document.activeElement).toBe(light)
    fireEvent.keyDown(light, { key: 'ArrowUp' })
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
    expect(document.activeElement).toBe(dark)
  })
})

describe('外观分区：晃动鼠标高亮指针（F4）', () => {
  function highlightOn(): HTMLInputElement {
    return screen.getByTestId('settings-cursor-highlight-on') as HTMLInputElement
  }

  function highlightOff(): HTMLInputElement {
    return screen.getByTestId('settings-cursor-highlight-off') as HTMLInputElement
  }

  it('默认开启：渲染行说明，「开」选中且未写持久化', () => {
    useCursorHighlightSettings.setState({ enabled: DEFAULT_CURSOR_HIGHLIGHT })
    openDialog()
    const appearance = section('appearance')
    expect(within(appearance).getByText('晃动鼠标高亮指针')).toBeTruthy()
    const hint = within(appearance).getByText(/快速左右晃动鼠标时/)
    expect(hint.textContent).toContain('指针位置将临时高亮')
    expect(highlightOn().checked).toBe(true)
    expect(highlightOff().checked).toBe(false)
    expect(useCursorHighlightSettings.getState().enabled).toBe(true)
    // 默认值不产生持久化写入。
    expect(window.localStorage.getItem(CURSOR_HIGHLIGHT_STORAGE_KEY)).toBeNull()
  })

  it('切换到关：off 选中、写入 tk-cursor-highlight=off 并更新 store，焦点随键盘切换移到新选中项', () => {
    useCursorHighlightSettings.setState({ enabled: DEFAULT_CURSOR_HIGHLIGHT })
    openDialog()
    const on = highlightOn()
    const off = highlightOff()
    // 行内方向键协议切换（焦点由回调移到新选中项，对照完成校验关闭模式行先例）。
    on.focus()
    fireEvent.keyDown(on, { key: 'ArrowLeft' })

    expect(off.checked).toBe(true)
    expect(on.checked).toBe(false)
    expect(useCursorHighlightSettings.getState().enabled).toBe(false)
    expect(window.localStorage.getItem(CURSOR_HIGHLIGHT_STORAGE_KEY)).toBeNull()
    expect(document.activeElement).toBe(off)
    expect(off.tabIndex).toBe(0)
    expect(on.tabIndex).toBe(-1)

    // 点击切回开：store 即时生效，不反写 localStorage。
    fireEvent.click(on)
    expect(window.localStorage.getItem(CURSOR_HIGHLIGHT_STORAGE_KEY)).toBeNull()
    expect(useCursorHighlightSettings.getState().enabled).toBe(true)
    expect(on.checked).toBe(true)
    expect(off.checked).toBe(false)
  })
})

describe('终端分区', () => {
  it('字号步进即时写入共享 store 并持久化', () => {
    openDialog()
    const plus = screen.getByRole('button', { name: '增大字号' })
    fireEvent.click(plus)
    expect(screen.getByTestId('settings-font-value').textContent).toBe('14px')
    expect(useTerminalSettingsStore.getState().settings.fontSize).toBe(14)
    expect(storedJson('tk-terminal-settings')).toEqual({
      fontSize: 14,
    })

    fireEvent.click(screen.getByRole('button', { name: '减小字号' }))
    expect(screen.getByTestId('settings-font-value').textContent).toBe('13px')
    expect(useTerminalSettingsStore.getState().settings.fontSize).toBe(13)
  })

  it('字号边界 12/18：aria-disabled 保留焦点且激活不改变值', () => {
    act(() => {
      useTerminalSettingsStore.setState({
        settings: { fontSize: 12, cursorBlink: true },
      })
    })
    openDialog()
    const decrease = screen.getByRole('button', {
      name: '减小字号',
    }) as HTMLButtonElement
    expect(decrease.getAttribute('aria-disabled')).toBe('true')
    decrease.focus()
    fireEvent.click(decrease)
    expect(useTerminalSettingsStore.getState().settings.fontSize).toBe(12)
    expect(document.activeElement).toBe(decrease)
    expect(screen.getByTestId('settings-font-value').textContent).toBe('12px')

    act(() => {
      useTerminalSettingsStore.getState().setFontSize(18)
    })
    const increase = screen.getByRole('button', {
      name: '增大字号',
    }) as HTMLButtonElement
    expect(increase.getAttribute('aria-disabled')).toBe('true')
    increase.focus()
    fireEvent.click(increase)
    expect(useTerminalSettingsStore.getState().settings.fontSize).toBe(18)
    expect(document.activeElement).toBe(increase)
    expect(screen.getByTestId('settings-font-value').textContent).toBe('18px')
  })

  it('光标闪烁二选一即时写入 store 并持久化', () => {
    openDialog()
    const terminal = within(section('terminal'))
    const off = terminal.getByRole('radio', { name: '关' }) as HTMLInputElement
    fireEvent.click(off)
    expect(useTerminalSettingsStore.getState().settings.cursorBlink).toBe(false)
    expect(storedJson('tk-terminal-settings')).toBeNull()
    expect(off.checked).toBe(true)

    fireEvent.click(terminal.getByRole('radio', { name: '开' }))
    expect(useTerminalSettingsStore.getState().settings.cursorBlink).toBe(true)
  })

  it('光标闪烁方向键在两选项间循环并保留焦点', () => {
    openDialog()
    const terminal = within(section('terminal'))
    const on = terminal.getByRole('radio', { name: '开' }) as HTMLInputElement
    const off = terminal.getByRole('radio', { name: '关' }) as HTMLInputElement
    on.focus()
    fireEvent.keyDown(on, { key: 'ArrowLeft' })
    expect(useTerminalSettingsStore.getState().settings.cursorBlink).toBe(false)
    expect(off.checked).toBe(true)
    expect(document.activeElement).toBe(off)
    fireEvent.keyDown(off, { key: 'ArrowRight' })
    expect(useTerminalSettingsStore.getState().settings.cursorBlink).toBe(true)
    expect(on.checked).toBe(true)
    expect(document.activeElement).toBe(on)
  })
})

describe('传输分区', () => {
  function setConcurrency(value: number): void {
    act(() => {
      useTransferSettingsStore.setState({
        settings: { ...DEFAULT_TRANSFER_SETTINGS, concurrency: value },
      })
    })
  }

  function transferCalls(): unknown[][] {
    return invokeMock.mock.calls.filter(
      ([command]) => command === 'transfer_set_concurrency',
    )
  }

  it('默认并发 3；显示 1–5 范围与“只影响之后任务”的说明', () => {
    openDialog()
    const transfer = section('transfer')
    expect(
      within(transfer).getByTestId('settings-concurrency-value').textContent,
    ).toBe('3')
    expect(within(transfer).getByText('并发传输')).toBeTruthy()
    const hint = within(transfer).getByText(/同时运行的传输任务上限/)
    expect(hint.textContent).toContain('1–5')
    expect(hint.textContent).toContain('只影响之后开始的排队任务')
    expect(hint.textContent).toContain('进行中的任务不中断')
    expect(
      transfer.querySelector('.settings-section-effect')?.textContent,
    ).toBe('即时生效')
  })

  it('边界 1/5：aria-disabled 保留焦点，点击不改变值也不调用后端', () => {
    setConcurrency(1)
    openDialog()
    const decrease = screen.getByTestId(
      'settings-concurrency-decrease',
    ) as HTMLButtonElement
    expect(decrease.getAttribute('aria-disabled')).toBe('true')
    decrease.focus()
    fireEvent.click(decrease)
    expect(document.activeElement).toBe(decrease)
    expect(
      screen.getByTestId('settings-concurrency-value').textContent,
    ).toBe('1')
    expect(transferCalls()).toHaveLength(0)

    setConcurrency(5)
    const increase = screen.getByTestId(
      'settings-concurrency-increase',
    ) as HTMLButtonElement
    expect(increase.getAttribute('aria-disabled')).toBe('true')
    increase.focus()
    fireEvent.click(increase)
    expect(document.activeElement).toBe(increase)
    expect(
      screen.getByTestId('settings-concurrency-value').textContent,
    ).toBe('5')
    expect(transferCalls()).toHaveLength(0)
  })

  it('步进成功：调用后端 {limit}，成功后才写 store 并持久化', async () => {
    const pending = deferred<undefined>()
    invokeMock.mockImplementation((command: string) =>
      command === 'transfer_set_concurrency'
        ? pending.promise
        : Promise.resolve(undefined),
    )
    openDialog()
    fireEvent.click(screen.getByTestId('settings-concurrency-increase'))

    // 调用经模块级 promise chain 串行化，在微任务中发出。
    await waitFor(() => expect(transferCalls()).toHaveLength(1))
    expect(transferCalls()).toEqual([
      ['transfer_set_concurrency', { limit: 4 }],
    ])
    try {
      // 请求未完成：界面与 store 都保持旧值。
      expect(
        screen.getByTestId('settings-concurrency-value').textContent,
      ).toBe('3')
      expect(useTransferSettingsStore.getState().settings.concurrency).toBe(3)
    } finally {
      // 即使断言失败也要放行 chain，避免污染同文件后续用例。
      await act(async () => {
        pending.resolve(undefined)
        await pending.promise
      })
    }
    await waitFor(() =>
      expect(
        screen.getByTestId('settings-concurrency-value').textContent,
      ).toBe('4'),
    )
    expect(useTransferSettingsStore.getState().settings.concurrency).toBe(4)
    expect(storedJson(TRANSFER_SETTINGS_STORAGE_KEY)).toEqual({
      concurrency: 4,
    })
  })

  it('步进减小同样调用后端 {limit:2}', async () => {
    openDialog()
    fireEvent.click(screen.getByTestId('settings-concurrency-decrease'))
    await waitFor(() =>
      expect(
        screen.getByTestId('settings-concurrency-value').textContent,
      ).toBe('2'),
    )
    expect(transferCalls()).toEqual([
      ['transfer_set_concurrency', { limit: 2 }],
    ])
    expect(useTransferSettingsStore.getState().settings.concurrency).toBe(2)
  })

  it('失败：保持旧值、store 不变，role=alert 显示错误并把详情放入 title', async () => {
    invokeMock.mockImplementation((command: string) =>
      command === 'transfer_set_concurrency'
        ? Promise.reject(new Error('backend rejected: out of range'))
        : Promise.resolve(undefined),
    )
    openDialog()
    fireEvent.click(screen.getByTestId('settings-concurrency-increase'))

    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('并发设置未生效，请重试')
    expect(alert.getAttribute('title')).toContain('out of range')
    expect(
      screen.getByTestId('settings-concurrency-value').textContent,
    ).toBe('3')
    expect(useTransferSettingsStore.getState().settings.concurrency).toBe(3)
    expect(storedJson(TRANSFER_SETTINGS_STORAGE_KEY)).toBeNull()
  })

  it('请求期间 aria-disabled 防重复，完成后恢复可用', async () => {
    const pending = deferred<undefined>()
    invokeMock.mockImplementation((command: string) =>
      command === 'transfer_set_concurrency'
        ? pending.promise
        : Promise.resolve(undefined),
    )
    openDialog()
    const increase = screen.getByTestId(
      'settings-concurrency-increase',
    ) as HTMLButtonElement
    const decrease = screen.getByTestId(
      'settings-concurrency-decrease',
    ) as HTMLButtonElement
    fireEvent.click(increase)
    expect(increase.getAttribute('aria-disabled')).toBe('true')
    expect(decrease.getAttribute('aria-disabled')).toBe('true')
    await waitFor(() => expect(transferCalls()).toHaveLength(1))

    fireEvent.click(increase)
    fireEvent.click(decrease)
    expect(transferCalls()).toHaveLength(1)

    try {
      expect(useTransferSettingsStore.getState().settings.concurrency).toBe(3)
    } finally {
      await act(async () => {
        pending.resolve(undefined)
        await pending.promise
      })
    }
    await waitFor(() =>
      expect(
        screen.getByTestId('settings-concurrency-value').textContent,
      ).toBe('4'),
    )
    expect(increase.getAttribute('aria-disabled')).toBe('false')
    expect(decrease.getAttribute('aria-disabled')).toBe('false')
  })
})

describe('带宽限制', () => {
  function setBandwidth(value: number, concurrency = 3): void {
    act(() => {
      useTransferSettingsStore.setState({
        settings: { ...DEFAULT_TRANSFER_SETTINGS, concurrency, bandwidthKBps: value },
      })
    })
  }

  function bandwidthCalls(): unknown[][] {
    return invokeMock.mock.calls.filter(
      ([command]) => command === 'transfer_set_bandwidth',
    )
  }

  function concurrencyCalls(): unknown[][] {
    return invokeMock.mock.calls.filter(
      ([command]) => command === 'transfer_set_concurrency',
    )
  }

  function bandwidthInput(): HTMLInputElement {
    return screen.getByTestId('settings-bandwidth-input') as HTMLInputElement
  }

  function applyButton(): HTMLButtonElement {
    return screen.getByTestId('settings-bandwidth-apply') as HTMLButtonElement
  }

  it('默认显示 0、范围说明与 KB/s 单位，应用按钮禁用', () => {
    openDialog()
    const transfer = section('transfer')
    expect(within(transfer).getByText('带宽限制')).toBeTruthy()
    const hint = within(transfer).getByText(/0 表示不限/)
    expect(hint.textContent).toContain('64–1048576 KB/s')
    expect(hint.textContent).toContain('作用于所有传输')
    expect(bandwidthInput().value).toBe('0')
    expect(bandwidthInput().getAttribute('inputmode')).toBe('numeric')
    expect(within(transfer).getByText('KB/s')).toBeTruthy()
    expect(applyButton().textContent).toBe('应用')
    expect(applyButton().disabled).toBe(false)
    expect(applyButton().getAttribute('aria-disabled')).toBe('true')
  })

  it('状态位于应用按钮左侧，应用按钮是控件行末项（右缘与参数列对齐）', () => {
    openDialog()
    const status = screen.getByTestId('settings-bandwidth-applied')
    const button = applyButton()
    expect(status.parentElement).toBe(button.parentElement)
    expect(status.nextElementSibling).toBe(button)
    expect(button.parentElement?.lastElementChild).toBe(button)
    // 布局保障：状态文字 margin-right:auto 吸收剩余空间，按钮被推到行右缘
    // （只断言 DOM 顺序无法检出右缘对齐；删除该声明本用例应失败）。
    expect(cssRule('.settings-action-status')).toContain('margin-right: auto')
  })

  it('非法输入不发 invoke、不写 store、行内 role=alert 报错', () => {
    openDialog()
    for (const invalid of ['63', '1048577', '1.5', '-1', '', 'abc']) {
      fireEvent.change(bandwidthInput(), { target: { value: invalid } })
      fireEvent.click(applyButton())
      const error = within(section('transfer')).getByTestId(
        'settings-bandwidth-error',
      )
      expect(error.textContent).toBe('请输入 0 或 64–1048576 之间的整数')
      expect(error.getAttribute('role')).toBe('alert')
      expect(bandwidthInput().getAttribute('aria-invalid')).toBe('true')
      expect(bandwidthCalls()).toHaveLength(0)
      expect(useTransferSettingsStore.getState().settings.bandwidthKBps).toBe(0)
    }
  })

  it('合法应用：调用 {kbps}，成功写 store/持久化并显示已应用', async () => {
    openDialog()
    fireEvent.change(bandwidthInput(), { target: { value: ' 512 ' } })
    fireEvent.click(applyButton())

    await waitFor(() =>
      expect(bandwidthCalls()).toEqual([
        ['transfer_set_bandwidth', { kbps: 512 }],
      ]),
    )
    await waitFor(() =>
      expect(
        screen.getByTestId('settings-bandwidth-applied').textContent,
      ).toBe('已应用'),
    )
    expect(useTransferSettingsStore.getState().settings).toEqual({
      concurrency: 3,
      bandwidthKBps: 512,
      verifySha256: false,
    })
    expect(storedJson(TRANSFER_SETTINGS_STORAGE_KEY)).toEqual({
      bandwidthKBps: 512,
    })
    expect(bandwidthInput().value).toBe('512')
    expect(applyButton().disabled).toBe(false)
    expect(applyButton().getAttribute('aria-disabled')).toBe('true')
  })

  it('后端失败：保持旧值与草稿，错误 role=alert，详情入 title', async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'transfer_set_bandwidth') {
        throw new Error('backend rejected: out of range')
      }
      return undefined
    })
    setBandwidth(256)
    openDialog()
    fireEvent.change(bandwidthInput(), { target: { value: '512' } })
    fireEvent.click(applyButton())

    const error = await within(section('transfer')).findByTestId(
      'settings-bandwidth-error',
    )
    expect(error.getAttribute('role')).toBe('alert')
    expect(error.textContent).toBe('带宽设置未生效，请重试')
    expect(error.getAttribute('title')).toContain('out of range')
    expect(useTransferSettingsStore.getState().settings).toEqual({
      concurrency: 3,
      bandwidthKBps: 256,
      verifySha256: false,
    })
    expect(storedJson(TRANSFER_SETTINGS_STORAGE_KEY)).toBeNull()
    expect(bandwidthInput().value).toBe('512')
    expect(applyButton().disabled).toBe(false)
    expect(applyButton().getAttribute('aria-disabled')).toBeNull()
  })

  it('应用期间 aria-disabled 保留焦点并防重复，完成后恢复可用', async () => {
    const pending = deferred<undefined>()
    invokeMock.mockImplementation((command: string) =>
      command === 'transfer_set_bandwidth'
        ? pending.promise
        : Promise.resolve(undefined),
    )
    openDialog()
    fireEvent.change(bandwidthInput(), { target: { value: '1024' } })
    applyButton().focus()
    fireEvent.click(applyButton())
    await waitFor(() => expect(bandwidthCalls()).toHaveLength(1))
    expect(applyButton().getAttribute('aria-disabled')).toBe('true')
    expect(document.activeElement).toBe(applyButton())

    fireEvent.click(applyButton())
    expect(bandwidthCalls()).toHaveLength(1)

    try {
      expect(useTransferSettingsStore.getState().settings.bandwidthKBps).toBe(0)
    } finally {
      await act(async () => {
        pending.resolve(undefined)
        await pending.promise
      })
    }
    await waitFor(() =>
      expect(
        screen.getByTestId('settings-bandwidth-applied').textContent,
      ).toBe('已应用'),
    )
    expect(applyButton().getAttribute('aria-disabled')).toBe('true')
    // 成功后按钮因“无改动”为 aria-disabled，但保持可聚焦，焦点不回移。
    expect(applyButton().disabled).toBe(false)
    expect(document.activeElement).toBe(applyButton())
    expect(useTransferSettingsStore.getState().settings.bandwidthKBps).toBe(1024)
  })

  it('输入等于当前 store 且无错误时 aria-disabled，改动后可用，改回再标记', () => {
    setBandwidth(512)
    openDialog()
    expect(bandwidthInput().value).toBe('512')
    expect(applyButton().disabled).toBe(false)
    expect(applyButton().getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(applyButton())
    expect(bandwidthCalls()).toHaveLength(0)
    fireEvent.change(bandwidthInput(), { target: { value: '513' } })
    expect(applyButton().disabled).toBe(false)
    expect(applyButton().getAttribute('aria-disabled')).toBeNull()
    fireEvent.change(bandwidthInput(), { target: { value: '512' } })
    expect(applyButton().disabled).toBe(false)
    expect(applyButton().getAttribute('aria-disabled')).toBe('true')
  })

  it('与并发步进器互不影响，写盘保留全部字段', async () => {
    openDialog()
    fireEvent.change(bandwidthInput(), { target: { value: '512' } })
    fireEvent.click(applyButton())
    await waitFor(() => expect(bandwidthCalls()).toHaveLength(1))
    expect(concurrencyCalls()).toHaveLength(0)
    expect(useTransferSettingsStore.getState().settings.concurrency).toBe(3)

    fireEvent.click(screen.getByTestId('settings-concurrency-increase'))
    await waitFor(() => expect(concurrencyCalls()).toHaveLength(1))
    expect(useTransferSettingsStore.getState().settings).toEqual({
      concurrency: 4,
      bandwidthKBps: 512,
      verifySha256: false,
    })
    expect(storedJson(TRANSFER_SETTINGS_STORAGE_KEY)).toEqual({
      concurrency: 4,
      bandwidthKBps: 512,
    })
  })

  it('请求期间输入只读；成功回调不覆盖请求中键入的新草稿', async () => {
    const pending = deferred<undefined>()
    invokeMock.mockImplementation((command: string) =>
      command === 'transfer_set_bandwidth'
        ? pending.promise
        : Promise.resolve(undefined),
    )
    openDialog()
    fireEvent.change(bandwidthInput(), { target: { value: '512' } })
    fireEvent.click(applyButton())
    await waitFor(() => expect(bandwidthCalls()).toHaveLength(1))
    expect(bandwidthInput().readOnly).toBe(true)

    // 模拟请求期间草稿被替换（真实界面由 readOnly 阻止，这里验证回调
    // 不会把成功值回写到新输入）。
    fireEvent.change(bandwidthInput(), { target: { value: '1024' } })
    try {
      expect(useTransferSettingsStore.getState().settings.bandwidthKBps).toBe(0)
    } finally {
      await act(async () => {
        pending.resolve(undefined)
        await pending.promise
      })
    }
    await waitFor(() =>
      expect(useTransferSettingsStore.getState().settings.bandwidthKBps).toBe(
        512,
      ),
    )
    expect(bandwidthInput().readOnly).toBe(false)
    expect(bandwidthInput().value).toBe('1024')
    expect(
      screen.getByTestId('settings-bandwidth-applied').textContent,
    ).toBe('')
  })
})

describe('完成校验', () => {
  function verifyCalls(): unknown[][] {
    return invokeMock.mock.calls.filter(
      ([command]) => command === 'transfer_set_sha256',
    )
  }

  function verifyOn(): HTMLInputElement {
    return within(section('transfer')).getByTestId(
      'settings-verify-on',
    ) as HTMLInputElement
  }

  function verifyOff(): HTMLInputElement {
    return within(section('transfer')).getByTestId(
      'settings-verify-off',
    ) as HTMLInputElement
  }

  it('默认关闭：显示关/开与影响范围说明，不调用后端', () => {
    openDialog()
    const transfer = section('transfer')
    expect(within(transfer).getByText('完成校验')).toBeTruthy()
    const hint = within(transfer).getByText(/开启后，之后开始或重试的传输/)
    expect(hint.textContent).toContain('比较源与目标 SHA256')
    expect(hint.textContent).toContain('保留 .part')
    expect(hint.textContent).toContain('受带宽限制')
    expect(hint.textContent).toContain('进行中的任务不中断')
    expect(verifyOff().checked).toBe(true)
    expect(verifyOn().checked).toBe(false)
    expect(verifyCalls()).toHaveLength(0)
  })

  it('点击“开”调用 {enabled:true}，成功才写 store 并持久化（保留其他字段）', async () => {
    act(() => {
      useTransferSettingsStore.setState({
        settings: {
          concurrency: 4,
          bandwidthKBps: 512,
          verifySha256: false,
        },
      })
    })
    openDialog()
    const on = verifyOn()
    // 从关闭按钮起步：点击前焦点不在目标单选，成功后必须由回调移到
    // 新选中项（避免用例因“点击前已聚焦目标”而假通过）。
    screen.getByTestId('settings-close').focus()
    fireEvent.click(on)

    await waitFor(() =>
      expect(verifyCalls()).toEqual([
        ['transfer_set_sha256', { enabled: true }],
      ]),
    )
    await waitFor(() =>
      expect(useTransferSettingsStore.getState().settings.verifySha256).toBe(
        true,
      ),
    )
    expect(useTransferSettingsStore.getState().settings).toEqual({
      concurrency: 4,
      bandwidthKBps: 512,
      verifySha256: true,
    })
    expect(storedJson(TRANSFER_SETTINGS_STORAGE_KEY)).toBeNull()
    expect(verifyOn().checked).toBe(true)
    expect(document.activeElement).toBe(verifyOn())
    expect(verifyOn().tabIndex).toBe(0)
  })

  it('后端失败：保持关闭、错误 role=alert、详情入 title，焦点回到已选中项', async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'transfer_set_sha256') {
        throw new Error('backend rejected: not initialized')
      }
      return undefined
    })
    openDialog()
    const on = verifyOn()
    on.focus()
    fireEvent.click(on)

    const error = await within(section('transfer')).findByTestId(
      'settings-verify-error',
    )
    expect(error.getAttribute('role')).toBe('alert')
    expect(error.textContent).toBe('完成校验设置未生效，请重试')
    expect(error.getAttribute('title')).toContain('not initialized')
    expect(useTransferSettingsStore.getState().settings.verifySha256).toBe(
      false,
    )
    expect(storedJson(TRANSFER_SETTINGS_STORAGE_KEY)).toBeNull()
    expect(verifyOff().checked).toBe(true)
    // 失败不把焦点留在未提交、tabIndex=-1 的“开”上，而是回到已选中的“关”。
    expect(document.activeElement).toBe(verifyOff())
    expect(verifyOff().tabIndex).toBe(0)
    expect(verifyOn().tabIndex).toBe(-1)
  })

  it('请求期间 aria-disabled 防重复，完成后恢复并选中新值', async () => {
    const pending = deferred<undefined>()
    invokeMock.mockImplementation((command: string) =>
      command === 'transfer_set_sha256'
        ? pending.promise
        : Promise.resolve(undefined),
    )
    openDialog()
    const transfer = section('transfer')
    const group = () => within(transfer).getByRole('radiogroup', { name: '完成校验' })
    const on = verifyOn()
    const off = verifyOff()
    // 从已选中的“关”起步；点击未选中的“开”发起请求，焦点仍在“关”。
    off.focus()
    fireEvent.click(on)
    await waitFor(() => expect(verifyCalls()).toHaveLength(1))
    try {
      expect(group().getAttribute('aria-disabled')).toBe('true')
      expect(on.checked).toBe(false)
      expect(off.checked).toBe(true)
      expect(document.activeElement).toBe(off)

      const changes = vi.fn()
      on.addEventListener('change', changes)
      // 忙碌期间 cancelable mousedown 被 capture 阶段 preventDefault（阻止
      // 原生聚焦/选中），不阻断后续事件传播。
      const mouseDown = new MouseEvent('mousedown', {
        bubbles: true,
        cancelable: true,
      })
      on.dispatchEvent(mouseDown)
      expect(mouseDown.defaultPrevented).toBe(true)

      // 忙碌期间点击未选中的“开”：checked/change/焦点都不闪变，也不重复请求。
      fireEvent.click(on)
      expect(verifyCalls()).toHaveLength(1)
      expect(on.checked).toBe(false)
      expect(off.checked).toBe(true)
      expect(changes).not.toHaveBeenCalled()
      expect(document.activeElement).toBe(off)
      expect(useTransferSettingsStore.getState().settings.verifySha256).toBe(
        false,
      )
    } finally {
      // 断言失败也必须结束在途请求，避免污染后续用例。
      await act(async () => {
        pending.resolve(undefined)
        await pending.promise
      })
    }
    await waitFor(() =>
      expect(useTransferSettingsStore.getState().settings.verifySha256).toBe(
        true,
      ),
    )
    expect(group().getAttribute('aria-disabled')).toBeNull()
    expect(verifyOn().checked).toBe(true)
    expect(document.activeElement).toBe(on)
    expect(verifyOn().tabIndex).toBe(0)
  })

  it('方向键在关/开之间切换并保留焦点', async () => {
    openDialog()
    const off = verifyOff()
    const on = verifyOn()
    off.focus()
    fireEvent.keyDown(off, { key: 'ArrowRight' })
    await waitFor(() =>
      expect(verifyCalls()).toEqual([
        ['transfer_set_sha256', { enabled: true }],
      ]),
    )
    await waitFor(() =>
      expect(useTransferSettingsStore.getState().settings.verifySha256).toBe(
        true,
      ),
    )
    expect(document.activeElement).toBe(on)

    fireEvent.keyDown(on, { key: 'ArrowLeft' })
    await waitFor(() =>
      expect(verifyCalls()).toEqual([
        ['transfer_set_sha256', { enabled: true }],
        ['transfer_set_sha256', { enabled: false }],
      ]),
    )
    await waitFor(() =>
      expect(useTransferSettingsStore.getState().settings.verifySha256).toBe(
        false,
      ),
    )
    expect(document.activeElement).toBe(verifyOff())
  })
})

describe('下载分区', () => {
  it('相对路径前端拦截：不调用后端、错误提示、输入保留、焦点回输入', () => {
    openDialog()
    const download = section('download')
    const input = within(download).getByTestId(
      'settings-download-input',
    ) as HTMLInputElement
    fireEvent.change(input, { target: { value: 'relative/dir' } })
    fireEvent.click(within(download).getByRole('button', { name: '保存' }))

    expect(
      invokeMock.mock.calls.filter(
        ([command]) => command === 'local_check_writable_dir',
      ),
    ).toHaveLength(0)
    const error = within(download).getByRole('alert')
    expect(error.textContent).toBe(
      '请输入绝对路径，例如 D:\\目录 或 \\\\服务器\\共享',
    )
    expect(input.value).toBe('relative/dir')
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(document.activeElement).toBe(input)
    expect(useDownloadSettingsStore.getState().settings.downloadDir).toBeNull()
  })

  it('POSIX 用户代理使用 POSIX 绝对路径示例文案', () => {
    Object.defineProperty(window.navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36',
    })
    openDialog()
    const download = section('download')
    const input = within(download).getByTestId(
      'settings-download-input',
    ) as HTMLInputElement
    fireEvent.change(input, { target: { value: 'relative/dir' } })
    fireEvent.click(within(download).getByRole('button', { name: '保存' }))
    expect(within(download).getByRole('alert').textContent).toBe(
      '请输入绝对路径，例如 /home/user/下载',
    )
  })

  it('合法路径探测期间按钮校验中并忽略重复提交；成功后写入 store', async () => {
    let resolveProbe: (() => void) | undefined
    invokeMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveProbe = resolve
        }),
    )
    openDialog()
    const download = section('download')
    const input = within(download).getByTestId(
      'settings-download-input',
    ) as HTMLInputElement
    fireEvent.change(input, { target: { value: '  D:\\下载  ' } })
    const save = within(download).getByRole('button', {
      name: '保存',
    }) as HTMLButtonElement
    save.focus()
    fireEvent.click(save)

    expect(save.textContent).toBe('校验中…')
    expect(save.getAttribute('aria-disabled')).toBe('true')
    expect(document.activeElement).toBe(save)
    fireEvent.click(save)
    expect(
      invokeMock.mock.calls.filter(
        ([command]) => command === 'local_check_writable_dir',
      ),
    ).toHaveLength(1)
    expect(invokeMock).toHaveBeenCalledWith('local_check_writable_dir', {
      path: 'D:\\下载',
    })

    await act(async () => {
      resolveProbe?.()
    })
    await waitFor(() =>
      expect(useDownloadSettingsStore.getState().settings.downloadDir).toBe(
        'D:\\下载',
      ),
    )
    expect(save.textContent).toBe('保存')
    expect(input.value).toBe('D:\\下载')
    expect(
      within(download).getByTestId('settings-download-saved').textContent,
    ).toBe('已保存')
    // M8：分区说明不同时显示“已保存”，只保留动作行状态。
    expect(download.querySelector('.settings-section-effect')?.textContent).toBe(
      '保存后生效',
    )
    expect(
      within(download).getByTestId('settings-download-status').textContent,
    ).toBe('当前：D:\\下载')
    expect(storedJson('tk-download-settings')).toEqual({
      downloadDir: 'D:\\下载',
    })
    // 成功后按钮为 aria-disabled（无改动），但焦点仍留在按钮上，不滚动到顶部。
    expect(document.activeElement).toBe(save)
    expect(save.getAttribute('aria-disabled')).toBe('true')

    // 下一次修改清除“已保存”并回到“未保存”。
    fireEvent.change(input, { target: { value: 'D:\\另一个' } })
    expect(
      within(download).getByTestId('settings-download-saved').textContent,
    ).toBe('')
    expect(download.querySelector('.settings-section-effect')?.textContent).toBe(
      '未保存',
    )
  })

  it.each([
    ['invalid-path', '路径无效，请检查输入'],
    ['not-found', '该目录不存在，请检查路径'],
    ['not-directory', '该路径不是目录'],
    ['not-writable', '该目录不可写，请选择其他目录'],
    ['access-denied', '无法访问该目录，请检查权限或磁盘连接'],
    ['timeout', '校验超时，请检查该目录所在磁盘或网络连接'],
    ['probe-failed: sync failed', '目录校验失败，请重试'],
  ])('后端错误 %s 映射文案且不写 store', async (code, message) => {
    invokeMock.mockRejectedValue(code)
    openDialog()
    const download = section('download')
    const input = within(download).getByTestId(
      'settings-download-input',
    ) as HTMLInputElement
    fireEvent.change(input, { target: { value: 'D:\\下载' } })
    fireEvent.click(within(download).getByRole('button', { name: '保存' }))

    await waitFor(() =>
      expect(within(download).getByRole('alert').textContent).toBe(message),
    )
    expect(useDownloadSettingsStore.getState().settings.downloadDir).toBeNull()
    expect(window.localStorage.getItem('tk-download-settings')).toBeNull()
    expect(input.value).toBe('D:\\下载')
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(document.activeElement).toBe(input)
  })

  it('恢复默认值只清空草稿与错误，不写 store', () => {
    act(() => {
      useDownloadSettingsStore.setState({
        settings: { downloadDir: 'D:\\已保存' },
      })
    })
    openDialog()
    const download = section('download')
    const input = within(download).getByTestId(
      'settings-download-input',
    ) as HTMLInputElement
    expect(input.value).toBe('D:\\已保存')
    fireEvent.change(input, { target: { value: 'relative\\draft' } })
    fireEvent.click(within(download).getByRole('button', { name: '保存' }))
    expect(within(download).getByRole('alert')).toBeTruthy()

    const reset = within(download).getByRole('button', {
      name: '恢复默认值',
    }) as HTMLButtonElement
    reset.focus()
    fireEvent.click(reset)
    expect(input.value).toBe('')
    expect(within(download).queryByRole('alert')).toBeNull()
    expect(useDownloadSettingsStore.getState().settings.downloadDir).toBe(
      'D:\\已保存',
    )
    expect(reset.disabled).toBe(false)
    expect(reset.getAttribute('aria-disabled')).toBe('true')
    const save = within(download).getByRole('button', {
      name: '保存',
    }) as HTMLButtonElement
    expect(save.disabled).toBe(false)
    expect(save.getAttribute('aria-disabled')).toBeNull()
    // 恢复默认值按钮为 aria-disabled 但仍可聚焦，焦点不被挪走。
    expect(document.activeElement).toBe(reset)
  })

  it('恢复默认值后保存不可用时焦点保留在恢复默认值按钮', () => {
    openDialog()
    const download = section('download')
    const input = within(download).getByTestId(
      'settings-download-input',
    ) as HTMLInputElement
    fireEvent.change(input, { target: { value: 'D:\\草稿' } })
    const reset = within(download).getByRole('button', {
      name: '恢复默认值',
    }) as HTMLButtonElement
    reset.focus()
    fireEvent.click(reset)
    expect(input.value).toBe('')
    expect(reset.disabled).toBe(false)
    expect(reset.getAttribute('aria-disabled')).toBe('true')
    expect(
      (within(download).getByRole('button', { name: '保存' }) as HTMLButtonElement)
        .getAttribute('aria-disabled'),
    ).toBe('true')
    expect(document.activeElement).toBe(reset)
    // 无改动时再次提交（按钮 aria-disabled 可聚焦）不触发目录探测。
    fireEvent.click(
      within(download).getByRole('button', { name: '保存' }),
    )
    expect(
      invokeMock.mock.calls.filter(
        ([command]) => command === 'local_check_writable_dir',
      ),
    ).toHaveLength(0)
  })

  it('清空输入保存回到系统默认，不把解析路径写入 store', async () => {
    act(() => {
      useDownloadSettingsStore.setState({
        settings: { downloadDir: 'D:\\已保存' },
      })
    })
    openDialog()
    const download = section('download')
    const input = within(download).getByTestId(
      'settings-download-input',
    ) as HTMLInputElement
    fireEvent.change(input, { target: { value: '   ' } })
    fireEvent.click(within(download).getByRole('button', { name: '保存' }))

    expect(useDownloadSettingsStore.getState().settings.downloadDir).toBeNull()
    expect(storedJson('tk-download-settings')).toEqual({ downloadDir: null })
    await waitFor(() =>
      expect(
        within(download).getByTestId('settings-download-status').textContent,
      ).toBe('当前：系统下载目录（C:\\Users\\me\\Downloads）'),
    )
  })

  it('打开时已保存目录探测失败：状态行警告、输入保留、保存仍可用', async () => {
    act(() => {
      useDownloadSettingsStore.setState({
        settings: { downloadDir: 'D:\\失效' },
      })
    })
    invokeMock.mockRejectedValue('not-found')
    openDialog()
    const download = section('download')
    const status = await waitFor(() => {
      const element = within(download).getByTestId('settings-download-status')
      expect(element.textContent).toBe(
        '当前目录不可用：该目录不存在，请检查路径',
      )
      return element
    })
    expect(status.classList.contains('settings-status-warn')).toBe(true)
    expect(
      (
        within(download).getByTestId(
          'settings-download-input',
        ) as HTMLInputElement
      ).value,
    ).toBe('D:\\失效')
    expect(useDownloadSettingsStore.getState().settings.downloadDir).toBe(
      'D:\\失效',
    )
    expect(
      (within(download).getByRole('button', { name: '保存' }) as HTMLButtonElement)
        .getAttribute('aria-disabled'),
    ).toBeNull()
    expect(invokeMock).toHaveBeenCalledWith('local_check_writable_dir', {
      path: 'D:\\失效',
    })
  })

  it('探测期间修改输入：晚到结果被丢弃，不写 store', async () => {
    let resolveProbe: (() => void) | undefined
    invokeMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveProbe = resolve
        }),
    )
    openDialog()
    const download = section('download')
    const input = within(download).getByTestId(
      'settings-download-input',
    ) as HTMLInputElement
    fireEvent.change(input, { target: { value: 'D:\\甲' } })
    const save = within(download).getByRole('button', {
      name: '保存',
    }) as HTMLButtonElement
    fireEvent.click(save)
    expect(save.textContent).toBe('校验中…')
    fireEvent.change(input, { target: { value: 'D:\\乙' } })

    await act(async () => {
      resolveProbe?.()
    })
    expect(useDownloadSettingsStore.getState().settings.downloadDir).toBeNull()
    expect(save.textContent).toBe('保存')
    expect(
      within(download).getByTestId('settings-download-saved').textContent,
    ).toBe('')
  })

  it('探测期间关闭设置：晚到结果不写 store', async () => {
    let resolveProbe: (() => void) | undefined
    invokeMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveProbe = resolve
        }),
    )
    openDialog()
    const download = section('download')
    const input = within(download).getByTestId(
      'settings-download-input',
    ) as HTMLInputElement
    fireEvent.change(input, { target: { value: 'D:\\甲' } })
    fireEvent.click(within(download).getByRole('button', { name: '保存' }))
    fireEvent.click(screen.getByTestId('settings-close'))
    expect(screen.queryByTestId('settings-dialog')).toBeNull()

    await act(async () => {
      resolveProbe?.()
    })
    expect(useDownloadSettingsStore.getState().settings.downloadDir).toBeNull()
  })

  it('表单 Enter 在输入法组合期间阻止默认提交，组合结束后不阻止', () => {
    openDialog()
    const input = screen.getByTestId('settings-download-input')
    const composing = fireEvent.keyDown(input, {
      key: 'Enter',
      isComposing: true,
    })
    expect(composing).toBe(false)
    const plain = fireEvent.keyDown(input, { key: 'Enter' })
    expect(plain).toBe(true)
  })

  it('未保存草稿时分区说明为未保存', () => {
    openDialog()
    const download = section('download')
    fireEvent.change(
      within(download).getByTestId('settings-download-input'),
      { target: { value: 'D:\\草稿' } },
    )
    const effect = download.querySelector('.settings-section-effect')
    expect(effect?.textContent).toBe('未保存')
    expect(effect?.classList.contains('settings-effect-unsaved')).toBe(true)
  })
})

describe('历史分区', () => {
  it.each(['', '0', '3651', '1.5', '1e3'])(
    '保留天数非法值 %s：报错、焦点回天数、store 不变',
    (value) => {
      openDialog()
      const history = section('history')
      const days = within(history).getByLabelText('保留天数') as HTMLInputElement
      fireEvent.change(days, { target: { value } })
      fireEvent.click(within(history).getByRole('button', { name: '保存' }))

      expect(within(history).getByRole('alert').textContent).toBe(
        '请输入 1–3650 之间的整数',
      )
      expect(days.getAttribute('aria-invalid')).toBe('true')
      expect(document.activeElement).toBe(days)
      expect(useTransferHistoryStore.getState().settings).toEqual({
        retentionDays: 30,
        retentionCount: 200,
      })
      expect(window.localStorage.getItem(TRANSFER_HISTORY_SETTINGS_KEY)).toBeNull()
    },
  )

  it.each(['', '0', '5001', '1.5', '1e3'])(
    '保留条数非法值 %s：报错、焦点回条数、store 不变',
    (value) => {
      openDialog()
      const history = section('history')
      const count = within(history).getByLabelText(
        '保留条数',
      ) as HTMLInputElement
      fireEvent.change(count, { target: { value } })
      fireEvent.click(within(history).getByRole('button', { name: '保存' }))

      expect(within(history).getByRole('alert').textContent).toBe(
        '请输入 1–5000 之间的整数',
      )
      expect(count.getAttribute('aria-invalid')).toBe('true')
      expect(document.activeElement).toBe(count)
      expect(useTransferHistoryStore.getState().settings).toEqual({
        retentionDays: 30,
        retentionCount: 200,
      })
    },
  )

  it('两字段可同时报错；先聚焦天数，再聚焦条数', () => {
    openDialog()
    const history = section('history')
    const days = within(history).getByLabelText('保留天数') as HTMLInputElement
    const count = within(history).getByLabelText('保留条数') as HTMLInputElement
    fireEvent.change(days, { target: { value: '0' } })
    fireEvent.change(count, { target: { value: '5001' } })
    fireEvent.click(within(history).getByRole('button', { name: '保存' }))

    const alerts = within(history).getAllByRole('alert')
    expect(alerts.map((alert) => alert.textContent)).toEqual([
      '请输入 1–3650 之间的整数',
      '请输入 1–5000 之间的整数',
    ])
    expect(document.activeElement).toBe(days)

    fireEvent.change(days, { target: { value: '10' } })
    expect(within(history).getAllByRole('alert')).toHaveLength(1)
    fireEvent.click(within(history).getByRole('button', { name: '保存' }))
    expect(within(history).getAllByRole('alert')).toHaveLength(1)
    expect(document.activeElement).toBe(count)
    expect(useTransferHistoryStore.getState().settings.retentionDays).toBe(30)
  })

  it('合法保存写入共享 store、显示已保存并立即裁剪', () => {
    const oldFinished = Date.now() - 40 * 86_400_000
    const recentFinished = Date.now() - 86_400_000
    act(() => {
      useTransferHistoryStore.setState({
        records: [
          historyRecord({ historyKey: 'old', id: 1, finishedAt: oldFinished }),
          historyRecord({ historyKey: 'recent', id: 2, finishedAt: recentFinished }),
        ],
      })
    })
    openDialog()
    const history = section('history')
    const days = within(history).getByLabelText('保留天数') as HTMLInputElement
    const count = within(history).getByLabelText('保留条数') as HTMLInputElement
    const hint = within(history).getByText('按天数和条数同时裁剪；保存后立即生效。')
    expect(days.getAttribute('aria-describedby')).toBe(hint.id)
    fireEvent.change(days, { target: { value: '10' } })
    fireEvent.change(count, { target: { value: '50' } })
    const save = within(history).getByRole('button', {
      name: '保存',
    }) as HTMLButtonElement
    const setSettingsSpy = vi.spyOn(
      useTransferHistoryStore.getState(),
      'setSettings',
    )
    save.focus()
    fireEvent.click(save)

    expect(useTransferHistoryStore.getState().settings).toEqual({
      retentionDays: 10,
      retentionCount: 50,
    })
    expect(storedJson(TRANSFER_HISTORY_SETTINGS_KEY)).toBeNull()
    expect(
      useTransferHistoryStore.getState().records.map((record) => record.historyKey),
    ).toEqual(['recent'])
    expect(
      within(history).getByTestId('settings-history-status').textContent,
    ).toBe('当前：10 天 / 50 条')
    expect(
      within(history).getByTestId('settings-history-saved').textContent,
    ).toBe('已保存')
    // 保存后按钮为 aria-disabled（无改动），但保持可聚焦，焦点不滚动到顶部。
    expect(save.disabled).toBe(false)
    expect(save.getAttribute('aria-disabled')).toBe('true')
    expect(document.activeElement).toBe(save)
    // 无改动时再次点击不再写入 store。
    fireEvent.click(save)
    expect(setSettingsSpy).toHaveBeenCalledTimes(1)
    setSettingsSpy.mockRestore()
    // M8：分区说明不同时显示“已保存”。
    expect(history.querySelector('.settings-section-effect')?.textContent).toBe(
      '保存后生效',
    )
    expect(within(history).queryByRole('alert')).toBeNull()

    // 下一次修改清除“已保存”并回到“未保存”。
    fireEvent.change(days, { target: { value: '11' } })
    expect(
      within(history).getByTestId('settings-history-saved').textContent,
    ).toBe('')
    expect(history.querySelector('.settings-section-effect')?.textContent).toBe(
      '未保存',
    )
  })

  it('F1：主窗 Tauri 下 settings_patch 失败时不显示「已保存」并展示告警错误', async () => {
    ;(window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {}
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'settings_patch') {
        throw { code: 'corrupt', message: 'data store file is corrupt' }
      }
      return undefined
    })
    try {
      openDialog()
      const history = section('history')
      fireEvent.change(within(history).getByLabelText('保留天数'), {
        target: { value: '15' },
      })
      fireEvent.click(within(history).getByTestId('settings-history-save'))
      const alert = await within(history).findByTestId('settings-history-error')
      expect(alert.getAttribute('role')).toBe('alert')
      expect(
        within(history).getByTestId('settings-history-saved').textContent,
      ).toBe('')
      expect(useTransferHistoryStore.getState().settings.retentionDays).toBe(30)
    } finally {
      delete (window as Window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
    }
  })

  it('恢复默认值只把草稿设为 30/200，不提交；当前值已默认时 aria-disabled', () => {
    act(() => {
      useTransferHistoryStore.setState({
        settings: { retentionDays: 10, retentionCount: 50 },
      })
    })
    openDialog()
    const history = section('history')
    const days = within(history).getByLabelText('保留天数') as HTMLInputElement
    const count = within(history).getByLabelText('保留条数') as HTMLInputElement
    const reset = within(history).getByRole('button', {
      name: '恢复默认值',
    }) as HTMLButtonElement
    expect((days as HTMLInputElement).value).toBe('10')
    expect((count as HTMLInputElement).value).toBe('50')
    expect(reset.disabled).toBe(false)
    expect(reset.getAttribute('aria-disabled')).toBeNull()

    reset.focus()
    fireEvent.click(reset)
    expect(days.value).toBe('30')
    expect(count.value).toBe('200')
    expect(useTransferHistoryStore.getState().settings).toEqual({
      retentionDays: 10,
      retentionCount: 50,
    })
    expect(reset.disabled).toBe(false)
    expect(reset.getAttribute('aria-disabled')).toBe('true')
    const save = within(history).getByRole('button', {
      name: '保存',
    }) as HTMLButtonElement
    expect(save.disabled).toBe(false)
    expect(save.getAttribute('aria-disabled')).toBeNull()
    // 恢复默认值按钮为 aria-disabled 但仍可聚焦，焦点不被挪走。
    expect(document.activeElement).toBe(reset)

    fireEvent.change(days, { target: { value: '30' } })
    expect(reset.getAttribute('aria-disabled')).toBe('true')
  })

  it('恢复默认值后保存不可用时焦点保留在恢复默认值按钮', () => {
    openDialog()
    const history = section('history')
    const days = within(history).getByLabelText('保留天数') as HTMLInputElement
    fireEvent.change(days, { target: { value: '99' } })
    const reset = within(history).getByRole('button', {
      name: '恢复默认值',
    }) as HTMLButtonElement
    reset.focus()
    fireEvent.click(reset)
    expect(days.value).toBe('30')
    expect(reset.disabled).toBe(false)
    expect(reset.getAttribute('aria-disabled')).toBe('true')
    const save = within(history).getByRole('button', {
      name: '保存',
    }) as HTMLButtonElement
    expect(save.disabled).toBe(false)
    expect(save.getAttribute('aria-disabled')).toBe('true')
    expect(document.activeElement).toBe(reset)
  })

  it('关闭再打开丢弃下载/历史草稿，显示已保存值', () => {
    const { opener } = openDialog()
    const downloadInput = screen.getByTestId(
      'settings-download-input',
    ) as HTMLInputElement
    const days = screen.getByLabelText('保留天数') as HTMLInputElement
    fireEvent.change(downloadInput, { target: { value: 'D:\\草稿' } })
    fireEvent.change(days, { target: { value: '99' } })
    expect(downloadInput.value).toBe('D:\\草稿')
    expect(days.value).toBe('99')

    fireEvent.click(screen.getByTestId('settings-close'))
    expect(screen.queryByTestId('settings-dialog')).toBeNull()
    fireEvent.click(opener)

    const reopenedDownload = screen.getByTestId(
      'settings-download-input',
    ) as HTMLInputElement
    const reopenedDays = screen.getByLabelText('保留天数') as HTMLInputElement
    expect(reopenedDownload.value).toBe('')
    expect(reopenedDays.value).toBe('30')
  })

  it('草稿与当前值不同时显示未保存', () => {
    openDialog()
    const history = section('history')
    fireEvent.change(
      within(history).getByLabelText('保留天数'),
      { target: { value: '31' } },
    )
    const effect = history.querySelector('.settings-section-effect')
    expect(effect?.textContent).toBe('未保存')
    expect(effect?.classList.contains('settings-effect-unsaved')).toBe(true)
  })
})

describe('焦点与关闭协议', () => {
  it('初始焦点落当前选中的主题单选（深色）', () => {
    openDialog()
    const dark = screen.getByTestId('settings-theme-dark') as HTMLInputElement
    expect(dark.checked).toBe(true)
    expect(document.activeElement).toBe(dark)
  })

  it('浅色主题初始焦点落“浅色”单选', () => {
    window.localStorage.setItem(THEME_STORAGE_KEY, 'light')
    openDialog()
    const light = screen.getByTestId('settings-theme-light') as HTMLInputElement
    expect(light.checked).toBe(true)
    expect(document.activeElement).toBe(light)
  })

  it('初始焦点后 Shift+Tab 可回到内容区与关闭按钮', () => {
    openDialog()
    const dark = screen.getByTestId('settings-theme-dark')
    expect(document.activeElement).toBe(dark)
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(screen.getByTestId('settings-content'))
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(screen.getByTestId('settings-close'))
  })

  it('Tab/Shift+Tab 在面板内循环，焦点外逃被收回', () => {
    openDialog()
    const close = screen.getByTestId('settings-close')
    const last = screen.getByRole('button', { name: '检查更新' })

    close.focus()
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(last)

    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(close)

    const outside = document.createElement('button')
    outside.type = 'button'
    outside.textContent = '面板外'
    document.body.appendChild(outside)
    outside.focus()
    // 焦点外逃收回初始焦点（当前选中主题单选）。
    expect(document.activeElement).toBe(
      screen.getByTestId('settings-theme-dark'),
    )
    outside.remove()
  })

  it('Tab 焦点使用默认滚动（不预防滚动，N-02）', () => {
    openDialog()
    const close = screen.getByTestId('settings-close')
    close.focus()
    const focusSpy = vi.spyOn(HTMLElement.prototype, 'focus')
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(focusSpy.mock.calls.at(-1)).toEqual([])
    focusSpy.mockRestore()
  })

  it('Esc 关闭并回入口；isComposing 时不关闭', () => {
    const { opener, onClose } = openDialog()
    fireEvent.keyDown(window, { key: 'Escape', isComposing: true })
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByTestId('settings-dialog')).toBeTruthy()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('settings-dialog')).toBeNull()
    expect(document.activeElement).toBe(opener)
  })

  it('关闭按钮关闭并回入口', () => {
    const { opener, onClose } = openDialog()
    fireEvent.click(screen.getByTestId('settings-close'))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('settings-dialog')).toBeNull()
    expect(document.activeElement).toBe(opener)
  })

  it('背板 mousedown/mouseup 双确认后才关闭', () => {
    const { opener, onClose } = openDialog()
    const panel = dialog()
    const backdrop = panel.parentElement as HTMLElement

    fireEvent.mouseDown(panel)
    fireEvent.mouseUp(backdrop)
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.mouseDown(backdrop)
    fireEvent.mouseUp(panel)
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.mouseDown(backdrop)
    fireEvent.mouseUp(backdrop)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('settings-dialog')).toBeNull()
    expect(document.activeElement).toBe(opener)
  })

  it('alertdialog 打开时让出焦点与 Esc，移除后焦点回到设置页', async () => {
    const { onClose } = openDialog()
    const days = screen.getByLabelText('保留天数') as HTMLInputElement
    days.focus()
    expect(document.activeElement).toBe(days)

    const alert = document.createElement('div')
    alert.setAttribute('role', 'alertdialog')
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = '确认'
    alert.appendChild(button)
    document.body.appendChild(alert)
    button.focus()
    expect(document.activeElement).toBe(button)

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByTestId('settings-dialog')).toBeTruthy()

    // I2：alertdialog 移除后立即回焦到设置页最后焦点元素，无需按 Tab。
    alert.remove()
    await waitFor(() => expect(document.activeElement).toBe(days))
  })

  it('面板内 Enter/Ctrl 不冒泡到全局，Tab 保留', () => {
    openDialog()
    const panel = dialog()
    const windowSpy = vi.fn()
    window.addEventListener('keydown', windowSpy)
    fireEvent.keyDown(panel, { key: 'Enter' })
    fireEvent.keyDown(panel, { key: 't', ctrlKey: true })
    expect(windowSpy).not.toHaveBeenCalled()
    fireEvent.keyDown(panel, { key: 'Tab' })
    expect(windowSpy).toHaveBeenCalledTimes(1)
    window.removeEventListener('keydown', windowSpy)
  })
})

describe('关于分区', () => {
  it('版本读取失败显示未知', async () => {
    getVersionMock.mockRejectedValue(new Error('app api unavailable'))
    openDialog()
    await waitFor(() =>
      expect(screen.getByTestId('settings-version').textContent).toBe('未知'),
    )
    expect(screen.getByTestId('settings-version').textContent).not.toBe('0.0.0')
  })
})

describe('关于分区：更新控件', () => {
  function makePending(version = '1.4.0'): PendingUpdate {
    return {
      version,
      notes: null,
      date: null,
      download: vi.fn(async () => {}),
      install: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    }
  }

  function setUpdateState(patch: Partial<UpdateStoreState>): void {
    act(() => {
      useUpdateStore.setState(patch)
    })
  }

  function autoCheckSwitch(): HTMLInputElement {
    return within(section('about')).getByRole('switch', {
      name: '启动时自动检查更新',
    }) as HTMLInputElement
  }

  function statusLine(): HTMLElement {
    return within(section('about')).getByTestId('settings-update-status')
  }

  it('自动检查开关默认开启；关闭写入 tk-update-settings', () => {
    openDialog()
    const toggle = autoCheckSwitch()
    expect(toggle.checked).toBe(true)
    fireEvent.click(toggle)
    expect(useUpdateSettings.getState().autoCheck).toBe(false)
    expect(storedJson(UPDATE_SETTINGS_STORAGE_KEY)).toEqual({
      autoCheck: false,
      skippedVersion: null,
    })
    expect(toggle.checked).toBe(false)
  })

  it('检查更新按钮调用 check(true)，成功后状态显示当前版本', async () => {
    openDialog()
    fireEvent.click(
      within(section('about')).getByRole('button', { name: '检查更新' }),
    )
    await waitFor(() =>
      expect(checkForUpdateMock).toHaveBeenCalledTimes(1),
    )
    await waitFor(() =>
      expect(statusLine().textContent).toBe('当前已是最新版本 0.1.0'),
    )
    expect(useUpdateStore.getState().manual).toBe(true)
  })

  it('检查期间按钮保持焦点与 aria-disabled，完成后恢复可操作', async () => {
    const pending = deferred<PendingUpdate | null>()
    checkForUpdateMock.mockReturnValue(pending.promise)
    openDialog()
    const button = within(section('about')).getByRole('button', {
      name: '检查更新',
    }) as HTMLButtonElement
    button.focus()
    fireEvent.click(button)

    expect(checkForUpdateMock).toHaveBeenCalledTimes(1)
    expect(statusLine().textContent).toBe('检查中…')
    // 焦点仍在按钮上：不会触发焦点陷阱回顶部初始焦点、把内容滚回顶部。
    expect(document.activeElement).toBe(button)
    expect(button.hasAttribute('disabled')).toBe(false)
    expect(button.getAttribute('aria-disabled')).toBe('true')

    await act(async () => {
      pending.resolve(null)
      await pending.promise
    })
    expect(statusLine().textContent).toBe('当前已是最新版本 0.1.0')
    expect(button.getAttribute('aria-disabled')).toBeNull()
    expect(document.activeElement).toBe(button)
  })

  it('检查期间再次点击不产生额外 check 调用', async () => {
    const pending = deferred<PendingUpdate | null>()
    checkForUpdateMock.mockReturnValue(pending.promise)
    openDialog()
    const button = within(section('about')).getByRole('button', {
      name: '检查更新',
    }) as HTMLButtonElement
    button.focus()
    fireEvent.click(button)
    fireEvent.click(button)
    fireEvent.click(button)

    expect(checkForUpdateMock).toHaveBeenCalledTimes(1)
    expect(useUpdateStore.getState().phase).toBe('checking')

    await act(async () => {
      pending.resolve(null)
      await pending.promise
    })
    expect(useUpdateStore.getState().phase).toBe('up-to-date')
  })

  it('手动检查发现新版本后关闭更新提示，焦点回到检查更新按钮', async () => {
    checkForUpdateMock.mockResolvedValue(makePending('1.4.0'))
    render(
      <ThemeProvider>
        <Harness onClose={() => {}} />
        <UpdateDialog />
      </ThemeProvider>,
    )
    const opener = screen.getByTestId('settings-opener') as HTMLButtonElement
    opener.focus()
    fireEvent.click(opener)

    const check = within(section('about')).getByRole('button', {
      name: '检查更新',
    }) as HTMLButtonElement
    check.focus()
    fireEvent.click(check)

    const updateDialog = await screen.findByRole('dialog', {
      name: '软件更新',
    })
    expect(
      within(updateDialog)
        .getByRole('button', { name: '下载并安装' }),
    ).toBe(document.activeElement)
    fireEvent.click(within(updateDialog).getByRole('button', { name: '稍后' }))

    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '软件更新' })).toBeNull(),
    )
    // 焦点陷阱 open 重跑不得回顶部主题单选：优先归还最后焦点。
    expect(document.activeElement).toBe(check)
    expect(document.activeElement).not.toBe(
      within(section('appearance')).getByRole('radio', { name: '暗色' }),
    )
  })

  it('检查失败后按钮移除 aria-disabled，可再次操作', async () => {
    checkForUpdateMock.mockRejectedValue(
      new UpdateClientError('network request failed', 'network'),
    )
    openDialog()
    const button = within(section('about')).getByRole('button', {
      name: '检查更新',
    }) as HTMLButtonElement
    button.focus()
    fireEvent.click(button)

    await waitFor(() =>
      expect(statusLine().textContent).toBe('检查更新失败'),
    )
    expect(button.getAttribute('aria-disabled')).toBeNull()
    expect(button.hasAttribute('disabled')).toBe(false)
    // 手动检查失败会打开更新提示（本用例未挂载提示层，焦点陷阱让出后
    // 归位入口按钮）；此处只验证检查按钮恢复可操作。
    fireEvent.click(button)
    await waitFor(() => expect(checkForUpdateMock).toHaveBeenCalledTimes(2))
  })

  it('状态行：尚未检查 / 检查中 / 发现新版本 / 已跳过', () => {
    openDialog()
    expect(statusLine().textContent).toBe('尚未检查')

    const checkingButton = within(section('about')).getByRole('button', {
      name: '检查更新',
    }) as HTMLButtonElement
    // 先显式聚焦，再进入检查中：aria-disabled 不得导致失焦。
    checkingButton.focus()
    setUpdateState({ phase: 'checking' })
    expect(statusLine().textContent).toBe('检查中…')
    // 不用 disabled：被禁用的聚焦按钮会失焦，焦点陷阱把内容滚回顶部。
    expect(checkingButton.disabled).toBe(false)
    expect(checkingButton.hasAttribute('disabled')).toBe(false)
    expect(checkingButton.getAttribute('aria-disabled')).toBe('true')
    expect(document.activeElement).toBe(checkingButton)

    setUpdateState({
      phase: 'available',
      info: makePending('1.4.0'),
      promptOpen: false,
    })
    expect(statusLine().textContent).toBe('发现新版本 1.4.0')

    act(() => {
      useUpdateSettings.setState({ skippedVersion: '1.4.0' })
    })
    expect(statusLine().textContent).toBe('已跳过版本 1.4.0')
  })

  it('下载/安装期间检查按钮标记 aria-disabled 且保持可聚焦', () => {
    openDialog()
    for (const phase of ['downloading', 'installing'] as const) {
      setUpdateState({
        phase,
        info: makePending('1.4.0'),
        promptOpen: true,
      })
      const button = within(section('about')).getByRole('button', {
        name: '检查更新',
      }) as HTMLButtonElement
      expect(button.disabled).toBe(false)
      expect(button.hasAttribute('disabled')).toBe(false)
      expect(button.getAttribute('aria-disabled')).toBe('true')
    }
  })

  it('检查失败显示固定摘要与按 code 映射的原因，不渲染原始 message', () => {
    openDialog()
    setUpdateState({
      phase: 'error',
      error: { code: 'signature', message: 'raw backend signature detail' },
      promptOpen: false,
    })
    expect(statusLine().textContent).toBe('检查更新失败')
    const reason = within(section('about')).getByTestId('settings-update-error')
    expect(reason.textContent).toBe('更新包签名校验失败，已拒绝安装。')
    expect(within(section('about')).queryByText(/raw backend/)).toBeNull()
  })

  it('有检查时间时显示上次检查', () => {
    openDialog()
    setUpdateState({ lastCheckedAt: '2026-11-26T10:20:30.000Z' })
    const text = within(section('about')).getByTestId(
      'settings-update-last-checked',
    ).textContent
    expect(text).toContain('上次检查：')
    expect(text).toContain('2026')
  })

  it('skippedVersion 非空时显示恢复提示；点击清除并隐藏', () => {
    act(() => {
      useUpdateSettings.setState({ skippedVersion: '1.4.0' })
      useUpdateSettings.getState().skipVersion('1.4.0')
    })
    openDialog()
    const resume = within(section('about')).getByRole('button', {
      name: '恢复提示',
    })
    fireEvent.click(resume)
    expect(useUpdateSettings.getState().skippedVersion).toBeNull()
    expect(storedJson(UPDATE_SETTINGS_STORAGE_KEY)).toEqual({
      autoCheck: true,
      skippedVersion: null,
    })
    expect(
      within(section('about')).queryByRole('button', { name: '恢复提示' }),
    ).toBeNull()
  })

  it('更新提示打开时 Esc 不关闭设置页', () => {
    openDialog()
    setUpdateState({
      phase: 'available',
      info: makePending('1.4.0'),
      promptOpen: true,
    })
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.getByTestId('settings-dialog')).toBeTruthy()
  })

  it('稍后关闭提示后仍显示最近一次可用更新与检查时间', async () => {
    checkForUpdateMock.mockResolvedValue(makePending('1.4.0'))
    openDialog()
    fireEvent.click(
      within(section('about')).getByRole('button', { name: '检查更新' }),
    )
    await waitFor(() =>
      expect(statusLine().textContent).toBe('发现新版本 1.4.0'),
    )
    act(() => {
      useUpdateStore.getState().dismiss()
    })
    expect(useUpdateStore.getState().phase).toBe('idle')
    expect(useUpdateStore.getState().lastResult).toEqual({
      status: 'available',
      version: '1.4.0',
    })
    expect(statusLine().textContent).toBe('发现新版本 1.4.0')
    expect(
      within(section('about')).getByTestId('settings-update-last-checked')
        .textContent,
    ).toContain('上次检查：')
  })

  it('稍后关闭检查失败后仍显示失败状态与按 code 映射的原因', async () => {
    checkForUpdateMock.mockRejectedValue(
      new UpdateClientError('network request failed', 'network'),
    )
    openDialog()
    fireEvent.click(
      within(section('about')).getByRole('button', { name: '检查更新' }),
    )
    await waitFor(() =>
      expect(statusLine().textContent).toBe('检查更新失败'),
    )
    act(() => {
      useUpdateStore.getState().dismiss()
    })
    expect(useUpdateStore.getState().phase).toBe('idle')
    expect(statusLine().textContent).toBe('检查更新失败')
    expect(
      within(section('about')).getByTestId('settings-update-error')
        .textContent,
    ).toBe('网络不可用或请求超时，请稍后重试。')
    expect(within(section('about')).queryByText(/network request failed/)).toBeNull()
  })

  it('旧 skippedVersion 与最近可用版本不匹配时不显示已跳过', async () => {
    act(() => {
      useUpdateSettings.setState({ skippedVersion: '1.0.0' })
    })
    checkForUpdateMock.mockResolvedValue(makePending('1.4.0'))
    openDialog()
    fireEvent.click(
      within(section('about')).getByRole('button', { name: '检查更新' }),
    )
    await waitFor(() =>
      expect(statusLine().textContent).toBe('发现新版本 1.4.0'),
    )
    act(() => {
      useUpdateStore.getState().dismiss()
    })
    expect(statusLine().textContent).toBe('发现新版本 1.4.0')
  })

  it('跳过与最近可用版本匹配时显示已跳过', async () => {
    act(() => {
      useUpdateSettings.setState({ skippedVersion: '1.4.0' })
    })
    checkForUpdateMock.mockResolvedValue(makePending('1.4.0'))
    openDialog()
    fireEvent.click(
      within(section('about')).getByRole('button', { name: '检查更新' }),
    )
    await waitFor(() =>
      expect(statusLine().textContent).toBe('已跳过版本 1.4.0'),
    )
    act(() => {
      useUpdateStore.getState().skip()
    })
    expect(useUpdateStore.getState().lastResult).toEqual({
      status: 'available',
      version: '1.4.0',
    })
    expect(statusLine().textContent).toBe('已跳过版本 1.4.0')
  })

  it('无最近结果时旧 skippedVersion 不误显示已跳过', () => {
    act(() => {
      useUpdateSettings.setState({ skippedVersion: '1.0.0' })
    })
    openDialog()
    expect(statusLine().textContent).toBe('尚未检查')
    expect(
      within(section('about')).getByRole('button', { name: '恢复提示' }),
    ).toBeTruthy()
  })

  it('最近结果为已是最新时，稍后仍显示当前版本', () => {
    openDialog()
    setUpdateState({
      phase: 'idle',
      lastResult: { status: 'up-to-date' },
    })
    expect(statusLine().textContent).toContain('当前已是最新版本')
  })
})

describe('安全分区：修改主口令', () => {
  function security(): HTMLElement {
    return section('security')
  }

  function currentInput(): HTMLInputElement {
    return within(security()).getByLabelText('当前主口令') as HTMLInputElement
  }

  function newInput(): HTMLInputElement {
    return within(security()).getByLabelText('新主口令') as HTMLInputElement
  }

  function confirmInput(): HTMLInputElement {
    return within(security()).getByLabelText('确认新主口令') as HTMLInputElement
  }

  function submit(): HTMLButtonElement {
    return within(security()).getByRole('button', { name: '修改主口令' }) as HTMLButtonElement
  }

  it('分区位于“关于”之前，显示可见修改入口与策略提示', () => {
    openDialog()
    expect(
      within(security()).getByRole('button', { name: '修改主口令' }),
    ).toBeTruthy()
    const hint = within(security()).getByText(/至少 12 个字符；修改后旧主口令立即失效/)
    expect(hint.textContent).toContain('已复制到外部的旧凭证库/备份仍可被旧口令解密')
    expect(security().querySelector('.settings-section-effect')?.textContent).toBe('可修改')
    const headings = within(dialog())
      .getAllByRole('heading', { level: 3 })
      .map((heading) => heading.textContent)
    expect(headings.indexOf('安全')).toBe(headings.indexOf('应用锁') - 1)
    expect(headings.indexOf('应用锁')).toBe(headings.indexOf('关于') - 1)
  })

  it('成功：调用 vault_change_master（camelCase），清空字段并显示成功状态', async () => {
    openDialog()
    fireEvent.change(currentInput(), { target: { value: 'current-passphrase' } })
    fireEvent.change(newInput(), { target: { value: 'next-passphrase-1' } })
    fireEvent.change(confirmInput(), { target: { value: 'next-passphrase-1' } })
    fireEvent.click(submit())

    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain(
      '旧主口令立即失效；不会自动备份当前凭证库；已复制到外部的旧库/备份仍可被旧口令解密；确定修改？',
    )
    expect(
      invokeMock.mock.calls.some(([command]) => command === 'vault_change_master'),
    ).toBe(false)
    fireEvent.click(within(dialog).getByRole('button', { name: '确认修改' }))

    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('vault_change_master', {
        currentPassword: 'current-passphrase',
        newPassword: 'next-passphrase-1',
      }),
    )
    await waitFor(() =>
      expect(
        within(security()).getByTestId('settings-change-master-status').textContent,
      ).toBe('主口令已修改，下次请使用新口令。'),
    )
    expect(currentInput().value).toBe('')
    expect(newInput().value).toBe('')
    expect(confirmInput().value).toBe('')
    expect(within(security()).queryByRole('alert')).toBeNull()
  })

  it('取消确认：不调用命令、字段保留、不显示成功状态', async () => {
    openDialog()
    fireEvent.change(currentInput(), { target: { value: 'current-passphrase' } })
    fireEvent.change(newInput(), { target: { value: 'next-passphrase-1' } })
    fireEvent.change(confirmInput(), { target: { value: 'next-passphrase-1' } })
    fireEvent.click(submit())

    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(
      invokeMock.mock.calls.some(([command]) => command === 'vault_change_master'),
    ).toBe(false)
    expect(currentInput().value).toBe('current-passphrase')
    expect(newInput().value).toBe('next-passphrase-1')
    expect(
      within(security()).getByTestId('settings-change-master-status').textContent,
    ).toBe('')
  })

  it('当前口令错误：按 code 本地化并保留输入，不渲染后端 message', async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'vault_change_master') {
        throw { code: 'bad_passphrase', message: 'credential vault: bad passphrase' }
      }
      return undefined
    })
    openDialog()
    fireEvent.change(currentInput(), { target: { value: 'wrong-current' } })
    fireEvent.change(newInput(), { target: { value: 'next-passphrase-1' } })
    fireEvent.change(confirmInput(), { target: { value: 'next-passphrase-1' } })
    fireEvent.click(submit())
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '确认修改' }))

    const alert = await within(security()).findByRole('alert')
    expect(alert.textContent).toBe('主口令错误，请重试。')
    expect(alert.textContent).not.toContain('credential vault')
    expect(currentInput().value).toBe('wrong-current')
    expect(newInput().value).toBe('next-passphrase-1')
    expect(document.activeElement).toBe(currentInput())
  })

  it('限速锁定：throttled 码显示「尝试次数过多」文案，输入保留可重试，不渲染后端 message', async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'vault_change_master') {
        throw {
          code: 'throttled',
          message: 'too many failed passphrase attempts; try again later',
        }
      }
      return undefined
    })
    openDialog()
    fireEvent.change(currentInput(), { target: { value: 'current-passphrase' } })
    fireEvent.change(newInput(), { target: { value: 'next-passphrase-1' } })
    fireEvent.change(confirmInput(), { target: { value: 'next-passphrase-1' } })
    fireEvent.click(submit())
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '确认修改' }))

    const alert = await within(security()).findByRole('alert')
    expect(alert.textContent).toBe('尝试次数过多，请稍后再试。')
    expect(alert.textContent).not.toContain('too many failed')
    // 输入保留：用户可在锁定到期后直接重试。
    expect(currentInput().value).toBe('current-passphrase')
    expect(newInput().value).toBe('next-passphrase-1')
    expect(confirmInput().value).toBe('next-passphrase-1')
  })

  it('新口令过短/两次不一致：本地拦截且不调用后端', () => {
    openDialog()
    fireEvent.change(currentInput(), { target: { value: 'current-passphrase' } })
    fireEvent.change(newInput(), { target: { value: 'short-pass1' } })
    fireEvent.change(confirmInput(), { target: { value: 'short-pass1' } })
    fireEvent.click(submit())
    expect(within(security()).getByRole('alert').textContent).toBe('主口令至少 12 个字符。')
    expect(
      invokeMock.mock.calls.some(([command]) => command === 'vault_change_master'),
    ).toBe(false)

    fireEvent.change(newInput(), { target: { value: 'next-passphrase-1' } })
    fireEvent.change(confirmInput(), { target: { value: 'different-passphrase' } })
    fireEvent.click(submit())
    expect(within(security()).getByRole('alert').textContent).toBe('两次输入不一致')
    expect(
      invokeMock.mock.calls.some(([command]) => command === 'vault_change_master'),
    ).toBe(false)
  })

  it('提交中显示“修改中…”、aria-busy 并禁用重复提交', async () => {
    const pending = deferred<void>()
    invokeMock.mockImplementation((command: string) =>
      command === 'vault_change_master' ? pending.promise : Promise.resolve(undefined),
    )
    openDialog()
    fireEvent.change(currentInput(), { target: { value: 'current-passphrase' } })
    fireEvent.change(newInput(), { target: { value: 'next-passphrase-1' } })
    fireEvent.change(confirmInput(), { target: { value: 'next-passphrase-1' } })
    fireEvent.click(submit())
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '确认修改' }))

    const form = security().querySelector('form') as HTMLFormElement
    await waitFor(() => expect(form.getAttribute('aria-busy')).toBe('true'))
    const busyButton = within(security()).getByRole('button', {
      name: '修改中…',
    }) as HTMLButtonElement
    expect(busyButton.disabled).toBe(true)
    fireEvent.click(busyButton)
    expect(
      invokeMock.mock.calls.filter(([command]) => command === 'vault_change_master'),
    ).toHaveLength(1)

    await act(async () => {
      pending.resolve(undefined)
      await pending.promise
    })
    await waitFor(() =>
      expect(
        within(security()).getByTestId('settings-change-master-status').textContent,
      ).toBe('主口令已修改，下次请使用新口令。'),
    )
  })

  it('设置主口令对话框：Tab/Shift+Tab 在顶层对话框内循环（N-03）', async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'vault_status') {
        return { status: 'unlocked', key_source: 'machine' }
      }
      return undefined
    })
    openDialog()
    await waitFor(() =>
      expect(
        within(security()).getByTestId('settings-vault-key-source').textContent,
      ).toContain('Windows 账户加密'),
    )
    fireEvent.click(within(security()).getByTestId('settings-set-master'))

    const dialog = await screen.findByRole('alertdialog')
    const newInput = within(dialog).getByLabelText('新主口令')
    const confirmInput = within(dialog).getByLabelText('确认新主口令')
    const cancelButton = within(dialog).getByRole('button', { name: '取消' })
    const submitButton = within(dialog).getByRole('button', { name: '设置主口令' })
    expect(document.activeElement).toBe(newInput)

    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(confirmInput)
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(cancelButton)
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(submitButton)
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(newInput)
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(submitButton)
    expect(dialog.contains(document.activeElement)).toBe(true)
  })

  it('设置页嵌套确认 + 更新提示：更新提示接管焦点/Esc（N-05/N-07）', async () => {
    render(
      <ThemeProvider>
        <Harness onClose={() => {}} />
        <UpdateDialog />
      </ThemeProvider>,
    )
    const opener = screen.getByTestId('settings-opener') as HTMLButtonElement
    opener.focus()
    fireEvent.click(opener)

    fireEvent.change(currentInput(), { target: { value: 'current-passphrase' } })
    fireEvent.change(newInput(), { target: { value: 'next-passphrase-1' } })
    fireEvent.change(confirmInput(), { target: { value: 'next-passphrase-1' } })
    fireEvent.click(submit())
    const confirmDialog = await screen.findByRole('alertdialog', {
      name: '修改主口令',
    })
    const cancelButton = within(confirmDialog).getByRole('button', {
      name: '取消',
    })
    expect(document.activeElement).toBe(cancelButton)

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
    const updateDialog = await screen.findByRole('dialog', { name: '软件更新' })
    const download = within(updateDialog).getByRole('button', {
      name: '下载并安装',
    })
    expect(document.activeElement).toBe(download)
    expect(
      (updateDialog.parentElement as HTMLElement).style.zIndex,
    ).toBe('55')
    expect(
      (confirmDialog.parentElement as HTMLElement).style.zIndex,
    ).toBe('45')

    // 更新提示优先：Tab 只在提示内；Esc 只关闭提示，嵌套确认保留并回焦。
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(updateDialog.contains(document.activeElement)).toBe(true)
    expect(confirmDialog.contains(document.activeElement)).toBe(false)

    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '软件更新' })).toBeNull(),
    )
    expect(screen.getByRole('alertdialog', { name: '修改主口令' })).toBeTruthy()
    await waitFor(() =>
      expect(confirmDialog.contains(document.activeElement)).toBe(true),
    )

    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('更新提示先开、设置主口令对话框后开：提示关闭后 Esc 关闭对话框（N-08）', async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'vault_status') {
        return { status: 'unlocked', key_source: 'machine' }
      }
      return undefined
    })
    render(
      <ThemeProvider>
        <Harness onClose={() => {}} />
        <UpdateDialog />
      </ThemeProvider>,
    )
    const opener = screen.getByTestId('settings-opener') as HTMLButtonElement
    opener.focus()
    fireEvent.click(opener)
    await waitFor(() =>
      expect(
        within(security()).getByTestId('settings-vault-key-source').textContent,
      ).toContain('Windows 账户加密'),
    )

    // 提示先打开，再打开主口令对话框（提示已存在时对话框才登记）。
    act(() => {
      useUpdateStore.setState({
        phase: 'available',
        info: {
          version: '1.4.0',
          notes: null,
          date: null,
          download: vi.fn(async () => {}),
          install: vi.fn(async () => {}),
          close: vi.fn(async () => {}),
        },
        progress: null,
        error: null,
        lastCheckedAt: null,
        lastResult: null,
        manual: true,
        promptOpen: true,
      })
    })
    await screen.findByRole('dialog', { name: '软件更新' })
    fireEvent.click(within(security()).getByTestId('settings-set-master'))
    expect(
      screen.getByRole('alertdialog', { name: '设置主口令' }),
    ).toBeTruthy()

    // 提示期间 Esc 只关闭提示，主口令对话框保留。
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '软件更新' })).toBeNull(),
    )
    expect(
      screen.getByRole('alertdialog', { name: '设置主口令' }),
    ).toBeTruthy()

    // 提示关闭后 Esc 恢复：关闭主口令对话框。
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() =>
      expect(
        screen.queryByRole('alertdialog', { name: '设置主口令' }),
      ).toBeNull(),
    )
  })
})

describe('安全分区：备份列表', () => {
  function security(): HTMLElement {
    return section('security')
  }

  const vaultBackup = {
    name: 'vault.json.bak-1700000000000',
    path: 'D:\\data\\vault.json.bak-1700000000000',
    kind: 'vault' as const,
    modified_at_ms: 1_700_000_000_000,
  }
  const bookmarksBackup = {
    name: 'bookmarks.json.bak-1700000000000',
    path: 'D:\\data\\bookmarks.json.bak-1700000000000',
    kind: 'bookmarks' as const,
    modified_at_ms: 1_700_000_000_000,
  }

  it('空态显示暂无备份文件', async () => {
    openDialog()
    await waitFor(() =>
      expect(
        within(security()).getByTestId('settings-backups-empty').textContent,
      ).toBe('暂无备份文件。'),
    )
    expect(invokeMock).toHaveBeenCalledWith('vault_list_backups')
  })

  it('显示备份名称/类型/修改时间；“显示”调用 local_reveal_path', async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'vault_list_backups') return [vaultBackup, bookmarksBackup]
      return undefined
    })
    openDialog()

    const list = await waitFor(() => {
      const element = within(security()).getByTestId('settings-backup-list')
      expect(element.textContent).toContain(vaultBackup.name)
      return element
    })
    expect(list.textContent).toContain(bookmarksBackup.name)
    expect(list.textContent).toContain('旧凭证库备份')
    expect(list.textContent).toContain('主机目录备份')
    const timeText = new Date(vaultBackup.modified_at_ms).toLocaleString('zh-CN')
    expect(list.textContent).toContain(timeText)

    const row = within(security()).getByTestId(`settings-backup-${vaultBackup.name}`)
    fireEvent.click(within(row).getByRole('button', { name: '在资源管理器中显示备份' }))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('local_reveal_path', {
        path: vaultBackup.path,
      }),
    )
  })

  it('加载中显示文案，完成后进入空态', async () => {
    const pending = deferred<unknown[]>()
    invokeMock.mockImplementation((command: string) =>
      command === 'vault_list_backups' ? pending.promise : Promise.resolve(undefined),
    )
    openDialog()
    const loading = await within(security()).findByTestId('settings-backups-loading')
    expect(loading.textContent).toBe('正在读取备份列表…')
    await act(async () => {
      pending.resolve([])
      await pending.promise
    })
    expect(
      await within(security()).findByTestId('settings-backups-empty'),
    ).toBeTruthy()
  })

  it('加载失败显示错误与重试；重试成功后显示列表', async () => {
    let fail = true
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'vault_list_backups') {
        if (fail) throw { code: 'io', message: 'list failed' }
        return [vaultBackup]
      }
      return undefined
    })
    openDialog()
    const error = await within(security()).findByTestId('settings-backup-load-error')
    expect(error.getAttribute('role')).toBe('alert')
    expect(error.textContent).toBe('无法读写凭证库，请检查磁盘空间或权限。')
    expect(within(security()).queryByTestId('settings-backups-empty')).toBeNull()

    fail = false
    fireEvent.click(within(security()).getByTestId('settings-backup-retry'))
    expect(
      await within(security()).findByTestId(`settings-backup-${vaultBackup.name}`),
    ).toBeTruthy()
    expect(within(security()).queryByTestId('settings-backup-load-error')).toBeNull()
  })

  it('删除成功但刷新失败：保留成功状态、行已移除、刷新错误可重试', async () => {
    let listCalls = 0
    let refreshFails = true
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'vault_list_backups') {
        listCalls += 1
        if (listCalls === 1) return [vaultBackup]
        if (refreshFails) throw { code: 'io', message: 'refresh failed' }
        return []
      }
      return undefined
    })
    openDialog()
    const row = await within(security()).findByTestId(
      `settings-backup-${vaultBackup.name}`,
    )
    fireEvent.click(within(row).getByRole('button', { name: '删除备份' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '删除备份' }))

    await waitFor(() =>
      expect(
        within(security()).getByTestId('settings-backup-status').textContent,
      ).toBe('已删除备份。'),
    )
    expect(
      within(security()).queryByTestId(`settings-backup-${vaultBackup.name}`),
    ).toBeNull()
    expect(within(security()).getByTestId('settings-backup-load-error').textContent).toBe(
      '无法读写凭证库，请检查磁盘空间或权限。',
    )
    expect(
      invokeMock.mock.calls.filter(([command]) => command === 'vault_delete_backup'),
    ).toHaveLength(1)

    refreshFails = false
    fireEvent.click(within(security()).getByTestId('settings-backup-retry'))
    expect(
      await within(security()).findByTestId('settings-backups-empty'),
    ).toBeTruthy()
    expect(within(security()).queryByTestId('settings-backup-load-error')).toBeNull()
    expect(
      within(security()).getByTestId('settings-backup-status').textContent,
    ).toBe('已删除备份。')
  })

  it('删除请求进行中：行级按钮显示删除中并保留焦点', async () => {
    const pending = deferred<undefined>()
    invokeMock.mockImplementation((command: string) => {
      if (command === 'vault_list_backups') return Promise.resolve([vaultBackup])
      if (command === 'vault_delete_backup') return pending.promise
      return Promise.resolve(undefined)
    })
    openDialog()
    const row = await within(security()).findByTestId(
      `settings-backup-${vaultBackup.name}`,
    )
    const deleteButton = within(row).getByRole('button', {
      name: '删除备份',
    }) as HTMLButtonElement
    deleteButton.focus()
    fireEvent.click(deleteButton)
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '删除备份' }))

    const deleting = (await within(security()).findByRole('button', {
      name: '删除中…',
    })) as HTMLButtonElement
    // 不用 disabled：确认框关闭后焦点回到该行删除按钮（aria-disabled 可聚焦）。
    expect(deleting.disabled).toBe(false)
    expect(deleting.hasAttribute('disabled')).toBe(false)
    expect(deleting.getAttribute('aria-disabled')).toBe('true')
    expect(document.activeElement).toBe(deleting)

    // 删除中同一行的“显示备份”不打开 reveal，删除也不重复确认。
    const show = within(row).getByRole('button', {
      name: '在资源管理器中显示备份',
    }) as HTMLButtonElement
    expect(show.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(show)
    expect(
      invokeMock.mock.calls.filter(
        ([command]) => command === 'local_reveal_path',
      ),
    ).toHaveLength(0)
    fireEvent.click(deleting)
    expect(screen.queryByRole('alertdialog')).toBeNull()

    await act(async () => {
      pending.resolve(undefined)
      await pending.promise
    })
  })

  it('删除需应用内确认；成功后调用 vault_delete_backup 并刷新列表', async () => {
    let backups: typeof vaultBackup[] = [vaultBackup]
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'vault_list_backups') return backups
      if (command === 'vault_delete_backup') {
        backups = []
        return undefined
      }
      return undefined
    })
    openDialog()
    const row = await waitFor(() => {
      const element = within(security()).getByTestId(`settings-backup-${vaultBackup.name}`)
      return element
    })
    const deleteButton = within(row).getByRole('button', {
      name: '删除备份',
    }) as HTMLButtonElement
    deleteButton.focus()
    fireEvent.click(deleteButton)

    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('删除备份后无法恢复旧凭证库。确定删除？')
    expect(
      invokeMock.mock.calls.some(([command]) => command === 'vault_delete_backup'),
    ).toBe(false)
    fireEvent.click(within(dialog).getByRole('button', { name: '删除备份' }))

    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('vault_delete_backup', {
        name: vaultBackup.name,
      }),
    )
    await waitFor(() =>
      expect(within(security()).queryByTestId(`settings-backup-${vaultBackup.name}`)).toBeNull(),
    )
    expect(within(security()).getByTestId('settings-backups-empty')).toBeTruthy()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(
      within(security()).getByTestId('settings-backup-status').textContent,
    ).toBe('已删除备份。')
    // 行卸载不能把焦点交给 body/主题单选：稳定回焦到备份状态行。
    const status = within(security()).getByTestId('settings-backup-status')
    expect(status.getAttribute('tabindex')).toBe('-1')
    expect(document.activeElement).toBe(status)
    expect(document.activeElement).not.toBe(document.body)
  })

  it('删除失败：显示映射错误且备份保留可重试', async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'vault_list_backups') return [vaultBackup]
      if (command === 'vault_delete_backup') {
        throw { code: 'io', message: 'delete failed: permission denied' }
      }
      return undefined
    })
    openDialog()
    const row = await within(security()).findByTestId(`settings-backup-${vaultBackup.name}`)
    fireEvent.click(within(row).getByRole('button', { name: '删除备份' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '删除备份' }))

    const alert = await within(security()).findByTestId('settings-backup-error')
    expect(alert.getAttribute('role')).toBe('alert')
    expect(alert.textContent).toBe('无法读写凭证库，请检查磁盘空间或权限。')
    expect(within(security()).getByTestId(`settings-backup-${vaultBackup.name}`)).toBeTruthy()
  })
})

describe('App 主窗设置入口', () => {
  function installAppBackend(): void {
    invokeMock.mockImplementation(async (command: string) => {
      switch (command) {
        case 'vault_status':
          return { status: 'unlocked' }
        case 'bookmarks_list':
          return [{ ...bookmark('host-a', 'Web'), credential_id: 'cred-1' }]
        case 'groups_list':
          return []
        case 'credentials_list':
          return [{ id: 'cred-1', name: '主机凭证', kind: 'password' }]
        case 'known_hosts_list':
          return []
        case 'shell_probe':
          return 'pwsh'
        case 'transfer_list':
          return []
        default:
          return undefined
      }
    })
  }

  function bookmark(id: string, name: string): Bookmark {
    return {
      id,
      name,
      group_id: null,
      host: '10.0.0.8',
      port: 22,
      username: 'root',
      credential_id: null,
      color: null,
      favorite: false,
      last_connected_at: null,
    }
  }

  it('Settings 按钮非禁用，点击打开设置；关闭回入口', async () => {
    installAppBackend()
    render(<App />)

    const entry = (await screen.findByRole('button', {
      name: '设置',
    })) as HTMLButtonElement
    expect(entry.disabled).toBe(false)
    expect(entry.getAttribute('aria-haspopup')).toBe('dialog')

    entry.focus()
    fireEvent.click(entry)
    const settings = await screen.findByRole('dialog', { name: '设置' })
    expect(within(settings).getByTestId('settings-font-value').textContent).toBe(
      '13px',
    )

    fireEvent.click(within(settings).getByTestId('settings-close'))
    expect(screen.queryByRole('dialog', { name: '设置' })).toBeNull()
    expect(document.activeElement).toBe(entry)
  })

  it('设置打开期间 Ctrl+N/T/W/\\ 与 Enter 不生效', async () => {
    installAppBackend()
    render(<App />)

    const entry = (await screen.findByRole('button', {
      name: '设置',
    })) as HTMLButtonElement
    entry.focus()
    fireEvent.click(entry)
    await screen.findByRole('dialog', { name: '设置' })

    fireEvent.keyDown(window, { key: 'n', ctrlKey: true })
    expect(screen.queryByRole('form', { name: '新建主机' })).toBeNull()

    fireEvent.keyDown(window, { key: 't', ctrlKey: true })
    expect(useWorkspace.getState().tabs).toEqual([])

    fireEvent.keyDown(window, { key: 'w', ctrlKey: true })
    expect(useWorkspace.getState().tabs).toEqual([])

    fireEvent.keyDown(window, { key: '\\', ctrlKey: true })
    expect(useWorkspace.getState().tabs).toEqual([])

    fireEvent.keyDown(window, { key: 'Enter' })
    expect(
      invokeMock.mock.calls.filter(([command]) => command === 'session_open'),
    ).toHaveLength(0)
  })

  it('更新提示打开时全局快捷键不穿透背景工作区', async () => {
    installAppBackend()
    render(<App />)
    await screen.findByRole('button', { name: '设置' })

    act(() => {
      useUpdateStore.setState({
        phase: 'available',
        info: {
          version: '1.4.0',
          notes: null,
          date: null,
          download: vi.fn(async () => {}),
          install: vi.fn(async () => {}),
          close: vi.fn(async () => {}),
        },
        promptOpen: true,
      })
    })
    await screen.findByRole('dialog', { name: '软件更新' })

    fireEvent.keyDown(window, { key: 't', ctrlKey: true })
    expect(useWorkspace.getState().tabs).toEqual([])
    fireEvent.keyDown(window, { key: '\\', ctrlKey: true })
    expect(useWorkspace.getState().tabs).toEqual([])
  })

  it('启动时把已保存的并发应用一次（不随重渲染重复）', async () => {
    act(() => {
      useTransferSettingsStore.setState({
        settings: { ...DEFAULT_TRANSFER_SETTINGS, concurrency: 2 },
      })
    })
    installAppBackend()
    render(<App />)

    await waitFor(() =>
      expect(
        invokeMock.mock.calls.filter(
          ([command]) => command === 'transfer_set_concurrency',
        ),
      ).toEqual([['transfer_set_concurrency', { limit: 2 }]]),
    )
    const entry = await screen.findByRole('button', { name: '设置' })
    fireEvent.click(entry)
    await screen.findByRole('dialog', { name: '设置' })
    expect(
      invokeMock.mock.calls.filter(
        ([command]) => command === 'transfer_set_concurrency',
      ),
    ).toHaveLength(1)
  })

  it('启动时把已保存的带宽应用一次（StrictMode 下不重复）', async () => {
    act(() => {
      useTransferSettingsStore.setState({
        settings: {
          ...DEFAULT_TRANSFER_SETTINGS,
          concurrency: 2,
          bandwidthKBps: 512,
        },
      })
    })
    installAppBackend()
    render(
      <StrictMode>
        <App />
      </StrictMode>,
    )

    await waitFor(() =>
      expect(
        invokeMock.mock.calls.filter(
          ([command]) => command === 'transfer_set_bandwidth',
        ),
      ).toEqual([['transfer_set_bandwidth', { kbps: 512 }]]),
    )
    expect(
      invokeMock.mock.calls.filter(
        ([command]) => command === 'transfer_set_concurrency',
      ),
    ).toEqual([['transfer_set_concurrency', { limit: 2 }]])
    const entry = await screen.findByRole('button', { name: '设置' })
    fireEvent.click(entry)
    await screen.findByRole('dialog', { name: '设置' })
    expect(
      invokeMock.mock.calls.filter(
        ([command]) => command === 'transfer_set_bandwidth',
      ),
    ).toHaveLength(1)
  })

  it('启动时把已保存的完成校验应用一次（StrictMode 下不重复）', async () => {
    act(() => {
      useTransferSettingsStore.setState({
        settings: {
          ...DEFAULT_TRANSFER_SETTINGS,
          concurrency: 2,
          bandwidthKBps: 512,
          verifySha256: true,
        },
      })
    })
    installAppBackend()
    render(
      <StrictMode>
        <App />
      </StrictMode>,
    )

    await waitFor(() =>
      expect(
        invokeMock.mock.calls.filter(
          ([command]) => command === 'transfer_set_sha256',
        ),
      ).toEqual([['transfer_set_sha256', { enabled: true }]]),
    )
    const entry = await screen.findByRole('button', { name: '设置' })
    fireEvent.click(entry)
    await screen.findByRole('dialog', { name: '设置' })
    expect(
      invokeMock.mock.calls.filter(
        ([command]) => command === 'transfer_set_sha256',
      ),
    ).toHaveLength(1)
  })

  it('启动并发/带宽/完成校验应用失败时静默，不阻断界面', async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (
        command === 'transfer_set_concurrency' ||
        command === 'transfer_set_bandwidth' ||
        command === 'transfer_set_sha256'
      ) {
        throw new Error('transfer service is not initialized')
      }
      switch (command) {
        case 'vault_status':
          return { status: 'unlocked' }
        case 'bookmarks_list':
        case 'groups_list':
        case 'credentials_list':
        case 'known_hosts_list':
        case 'transfer_list':
          return []
        case 'shell_probe':
          return 'pwsh'
        default:
          return undefined
      }
    })
    render(<App />)

    expect(await screen.findByRole('button', { name: '设置' })).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('App 根安装 browserChrome：Ctrl+R 取消默认动作且输入关闭原生提示', async () => {
    installAppBackend()
    render(<App />)

    await screen.findByRole('button', { name: '设置' })
    await waitFor(() => {
      const input = document.querySelector('input')
      expect(input).not.toBeNull()
      expect(input?.getAttribute('autocomplete')).toBe('off')
      expect(input?.getAttribute('spellcheck')).toBe('false')
      expect(input?.getAttribute('autocorrect')).toBe('off')
      expect(input?.getAttribute('autocapitalize')).toBe('off')
    })

    const event = new KeyboardEvent('keydown', {
      key: 'r',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    })
    document.body.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
  })
})

describe('原生表单校验策略', () => {
  it('Vault/TextPrompt/RemotePermission/GroupForm 均声明 noValidate', () => {
    const files: Array<[string, string[]]> = [
      ['VaultOverlay', ['features', 'vault', 'VaultOverlay.tsx']],
      ['TextPromptDialog', ['components', 'TextPromptDialog.tsx']],
      [
        'RemotePermissionDialog',
        ['features', 'sftp', 'RemotePermissionDialog.tsx'],
      ],
      ['GroupForm', ['App.tsx']],
    ]
    for (const [name, parts] of files) {
      const source = readFileSync(
        join(import.meta.dirname, '..', '..', '..', ...parts),
        'utf-8',
      )
      const forms = source.match(/<form\b/g) ?? []
      const noValidate = source.match(/\bnoValidate\b/g) ?? []
      expect(forms.length, `${name} 应包含 form`).toBeGreaterThan(0)
      expect(noValidate.length, `${name} 的 form 均应 noValidate`).toBe(
        forms.length,
      )
    }
  })
})

describe('CSS 规格', () => {
  it('面板尺寸、标题行 56px、内容滚动与 44px 关闭按钮', () => {
    const panel = cssRule('.overlay-panel.settings-dialog')
    expect(panel).toContain('min(640px, calc(100vw - 48px))')
    expect(panel).toContain('min(640px, calc(100vh - 96px))')
    expect(panel).toContain('padding: 0')
    expect(panel).toContain('overflow: hidden')

    expect(cssRule('.settings-dialog-header')).toContain('height: 56px')
    expect(cssRule('.settings-dialog-content')).toContain('overflow-y: auto')
    expect(cssRule('.settings-dialog-close')).toContain('width: 44px')
    expect(cssRule('.settings-dialog-close')).toContain('height: 44px')
    expect(cssRule('.settings-dialog-close:focus')).toContain(
      'outline: 1px solid var(--focus-ring)',
    )
  })

  it('滚动边距、可见悬停档、44px 命中区与主次按钮聚焦描边', () => {
    expect(cssRule('.settings-dialog-content')).toContain(
      'scroll-padding-block: 12px',
    )
    expect(cssRule('.settings-choice:hover')).toContain('var(--panel)')
    expect(cssRule('.settings-stepper-btn:hover')).toContain('var(--panel)')
    expect(cssRule('.settings-choice.selected:hover')).toContain('var(--sel)')

    const choiceGroup = cssRule('.settings-choice-group')
    expect(choiceGroup).toContain('border: 0')
    expect(choiceGroup).toContain('height: 44px')
    expect(choiceGroup).toContain('outline: 1px solid var(--line-strong)')
    expect(choiceGroup).toContain('outline-offset: -1px')
    expect(cssRule('.settings-choice')).toContain('height: 100%')
    // 程序化/鼠标初始焦点（:focus，非 :focus-visible）也必须可见。
    const focusChoice = cssRule(
      '.settings-choice:has(.settings-radio-input:focus)',
    )
    expect(focusChoice).toContain('outline: 1px solid var(--focus-ring)')
    expect(focusChoice).toContain('outline-offset: -1px')
    const stepper = cssRule('.settings-stepper')
    expect(stepper).toContain('border: 0')
    expect(stepper).toContain('height: 44px')
    expect(stepper).toContain('outline: 1px solid var(--line-strong)')
    expect(stepper).toContain('outline-offset: -1px')
    expect(cssRule('.settings-stepper-btn')).toContain('height: 100%')

    expect(
      cssRule('.settings-dialog .settings-action-primary:focus-visible'),
    ).toContain('outline-offset: 2px')
    expect(
      cssRule('.settings-dialog .settings-action-secondary:focus-visible'),
    ).toContain('outline-offset: 2px')
  })

  it('步进器禁用图标使用全局 --disabled-text，并保留禁用交互', () => {
    const disabled = cssRule(".settings-stepper-btn[aria-disabled='true']")
    expect(disabled).toContain('color: var(--disabled-text)')
    expect(disabled).toContain('cursor: default')
    // 局部深色覆盖已删除：两主题统一走 --disabled-text。
    expect(cssFile('components.css')).not.toContain(
      '[data-theme="dark"] .settings-stepper-btn',
    )
    expect(
      cssRule(".settings-stepper-btn[aria-disabled='true']:hover"),
    ).toContain('background: transparent')
    expect(
      cssRule(".settings-stepper-btn[aria-disabled='true']:active"),
    ).toContain('background: transparent')

    const darkTokens = tokenRule(':root')
    const lightTokens = tokenRule('[data-theme="light"]')
    // 禁用态豁免 4.5，但保持 ≥3.5:1 的可读下限（审计 §6.1）。
    expect(
      contrastRatio(
        hexToken(lightTokens, 'disabled-text'),
        hexToken(lightTokens, 'cell'),
      ),
    ).toBeGreaterThanOrEqual(3.5)
    expect(
      contrastRatio(
        hexToken(darkTokens, 'disabled-text'),
        hexToken(darkTokens, 'cell'),
      ),
    ).toBeGreaterThanOrEqual(3.5)
  })

  it('带宽输入 120×44 等宽，应用按钮 88×44', () => {
    const input = cssRule('.settings-bandwidth-input')
    expect(input).toContain('width: 120px')
    expect(input).toContain('height: 44px')
    expect(input).toContain('font-family: var(--font-mono)')
    const button = cssRule('.settings-bandwidth-apply')
    expect(button).toContain('width: 88px')
    expect(button).toContain('height: 44px')
  })

  it('说明/状态文字使用全局 note token 与 UI 字体，语义色保持不变', () => {
    // 设置页局部 --settings-note 已删除，统一引用 tokens.css --note-text。
    expect(cssFile('components.css')).not.toContain('--settings-note')

    const noteRules: Array<[string, string]> = [
      ['.settings-description', '12px/1.5'],
      ['.settings-section-effect', '12px/1.5'],
      ['.settings-status-line', '12px/1.5'],
      ['.settings-history-label', '12px/1.5'],
      ['.settings-unit', '12px/1'],
      ['.settings-bandwidth-unit', '12px/1.5'],
      ['.settings-history-suffix', '12px/1.5'],
      ['.settings-about-summary', '12px/1.6'],
    ]
    for (const [selector, size] of noteRules) {
      const rule = cssRule(selector)
      expect(rule).toContain(`${size} var(--font-ui)`)
      expect(rule).toContain('color: var(--note-text)')
    }
    const aboutKey = cssRule('.settings-about-row dt')
    expect(aboutKey).toContain('13px/1.4 var(--font-ui)')
    expect(aboutKey).toContain('color: var(--note-text)')

    // 未保存 warn / 已保存 green / 错误 danger-text 仍走语义色。
    expect(
      cssRule('.settings-section-effect.settings-effect-unsaved'),
    ).toContain('color: var(--warn)')
    expect(cssRule('.settings-status-line.settings-status-warn')).toContain(
      'color: var(--warn)',
    )
    expect(cssRule('.settings-action-status')).toContain(
      'color: var(--green-text)',
    )
    expect(cssRule('.settings-field-error')).toContain(
      'color: var(--danger-text)',
    )
  })

  it('设置页禁用按钮复用全局禁用 token（无局部覆盖）', () => {
    // 局部覆盖已删除：全局 .btn*:disabled 的浅面 + 线 + 可读文字即设置页样式。
    expect(cssFile('components.css')).not.toContain('.settings-dialog .btn:disabled')
    for (const selector of [
      '.btn:disabled',
      '.btn-primary:disabled',
      '.btn-danger:disabled',
    ]) {
      const rule = cssRule(selector)
      expect(rule).toContain('background: var(--disabled-surface)')
      expect(rule).toContain('border-color: var(--line)')
      expect(rule).toContain('color: var(--disabled-text)')
      expect(rule).not.toContain('var(--disabled)')
    }
  })

  it('操作行按钮右对齐、状态留左，占位文字使用 --placeholder', () => {
    expect(cssRule('.settings-action-row')).toContain(
      'justify-content: flex-end',
    )
    expect(cssRule('.settings-action-status')).toContain('margin-right: auto')
    expect(cssRule('.settings-action-primary')).toContain('height: 44px')
    expect(cssRule('.settings-action-secondary')).toContain('height: 44px')
    // 与全局 .input::placeholder 统一，不再用 note-text + 透明度模拟弱化。
    const placeholder = cssRule('.settings-dialog .input::placeholder')
    expect(placeholder).toContain('color: var(--placeholder)')
    expect(placeholder).not.toContain('opacity')
  })

  it('输入框聚焦保留 focus-ring 边框并加 1px 外描边；错误态覆盖不冲突', () => {
    const focus = cssRule('.input:focus')
    expect(focus).toContain('outline: 1px solid var(--focus-ring)')
    expect(focus).toContain('outline-offset: 1px')
    expect(focus).toContain('border-color: var(--focus-ring)')
    expect(focus).not.toContain('outline: none')
    // 错误输入聚焦：边框保持危险色，外描边仍为 focus-ring，偏移一致。
    for (const selector of [
      ".settings-bandwidth-input[aria-invalid='true']:focus",
      ".settings-download-input[aria-invalid='true']:focus",
    ]) {
      const invalid = cssRule(selector)
      expect(invalid, selector).toContain('border-color: var(--danger-text)')
      expect(invalid, selector).toContain('outline: 1px solid var(--focus-ring)')
      expect(invalid, selector).toContain('outline-offset: 1px')
    }
  })

  it('关于分区更新开关为直角轨道、44×24 命中区并有可见焦点描边', () => {
    expect(cssRule('.settings-about-update')).toContain(
      'border-top: 1px solid var(--line)',
    )
    const track = cssRule('.settings-switch-track')
    expect(track).toContain('width: 44px')
    expect(track).toContain('height: 24px')
    expect(track).toContain('border: 1px solid var(--line-strong)')
    expect(cssRule('.settings-switch-input:checked + .settings-switch-track')).toContain(
      'background: var(--accent-strong)',
    )
    expect(
      cssRule(
        '.settings-switch:has(.settings-switch-input:focus) .settings-switch-track',
      ),
    ).toContain('outline: 1px solid var(--focus-ring)')
    expect(cssRule('.settings-update-check')).toContain('height: 44px')
    // 忙碌态沿用全局禁用面/文字 token，且不提供悬停/按下反馈。
    const busy = cssRule(
      ".settings-dialog .settings-action-primary[aria-disabled='true']",
    )
    expect(busy).toContain('background: var(--disabled-surface)')
    expect(busy).toContain('color: var(--disabled-text)')
    expect(busy).toContain('cursor: default')
    expect(
      cssRule(
        ".settings-dialog .settings-action-primary[aria-disabled='true']:hover",
      ),
    ).toContain('background: var(--disabled-surface)')
    expect(
      cssRule(
        ".settings-dialog .settings-action-primary[aria-disabled='true']:active",
      ),
    ).toContain('background: var(--disabled-surface)')
    // 备份行内按钮（删除中）同样保持可聚焦，去掉悬停/按下反馈。
    const backupBusy = cssRule(
      ".settings-backup-action[aria-disabled='true']",
    )
    expect(backupBusy).toContain('color: var(--disabled-text)')
    expect(backupBusy).toContain('cursor: default')
    expect(
      cssRule(".settings-backup-action[aria-disabled='true']:hover"),
    ).toContain('background: var(--panel)')
    // 恢复默认值等次按钮复用同一禁用观感。
    const secondaryBusy = cssRule(
      ".settings-dialog .settings-action-secondary[aria-disabled='true']",
    )
    expect(secondaryBusy).toContain('background: var(--disabled-surface)')
    expect(secondaryBusy).toContain('color: var(--disabled-text)')
    expect(secondaryBusy).toContain('cursor: default')
  })

  it('说明色对 cell/panel 的对比度 ≥4.5:1（浅色 ≥8:1）', () => {
    const darkTokens = tokenRule(':root')
    const lightTokens = tokenRule('[data-theme="light"]')
    const darkNote = hexToken(darkTokens, 'dim-strong')
    expect(darkTokens).toContain('--note-text: var(--dim-strong)')
    const lightNote = hexToken(lightTokens, 'note-text')
    const darkCell = hexToken(darkTokens, 'cell')
    const darkPanel = hexToken(darkTokens, 'panel')
    const lightCell = hexToken(lightTokens, 'cell')
    const lightPanel = hexToken(lightTokens, 'panel')

    expect(contrastRatio(lightNote, lightCell)).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(lightNote, lightPanel)).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(darkNote, darkCell)).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(darkNote, darkPanel)).toBeGreaterThanOrEqual(4.5)
    // 浅色说明文字应明显深于旧 dim-strong，不是勉强达标的 4.5:1。
    expect(contrastRatio(lightNote, lightCell)).toBeGreaterThanOrEqual(8)
  })
})

describe('安全分区：加密方式与免主口令（F2）', () => {
  function security(): HTMLElement {
    return section('security')
  }

  function keySourceRow(): HTMLElement {
    return within(security()).getByTestId('settings-vault-key-source')
  }

  it('口令库（快照缺失按口令库兜底）：状态行「主口令加密」+ 修改/移除两个入口', async () => {
    openDialog()
    const row = await within(security()).findByTestId('settings-vault-key-source')
    expect(row.textContent).toContain('加密方式')
    expect(row.textContent).toContain('主口令加密')
    expect(within(security()).getByRole('button', { name: '修改主口令' })).toBeTruthy()
    expect(within(security()).getByTestId('settings-remove-master')).toBeTruthy()
    expect(within(security()).queryByTestId('settings-set-master')).toBeNull()
  })

  it('机器库：状态行「Windows 账户加密（无主口令）」，仅显示「设置主口令」，不渲染口令表单', async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'vault_status') {
        return { status: 'unlocked', key_source: 'machine' }
      }
      return undefined
    })
    openDialog()
    await waitFor(() =>
      expect(keySourceRow().textContent).toContain('Windows 账户加密（无主口令）'),
    )
    expect(within(security()).getByTestId('settings-set-master')).toBeTruthy()
    expect(within(security()).queryByRole('button', { name: '修改主口令' })).toBeNull()
    expect(within(security()).queryByTestId('settings-remove-master')).toBeNull()
    expect(within(security()).queryByLabelText('当前主口令')).toBeNull()
  })

  it('机器库设置主口令：对话框新口令+确认+≥12 提示；成功后状态行更新为「主口令加密」', async () => {
    let statusCalls = 0
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'vault_status') {
        statusCalls += 1
        // 打开设置时为机器库；设置主口令成功后的刷新返回口令库。
        return {
          status: 'unlocked',
          key_source: statusCalls > 1 ? 'passphrase' : 'machine',
        }
      }
      return undefined
    })
    openDialog()
    await waitFor(() =>
      expect(keySourceRow().textContent).toContain('Windows 账户加密（无主口令）'),
    )
    fireEvent.click(within(security()).getByTestId('settings-set-master'))

    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('设置主口令')
    expect(dialog.textContent).toContain('主口令至少 12 个字符。')

    // 弱口令本地拦截：不调用后端
    fireEvent.change(within(dialog).getByLabelText('新主口令'), {
      target: { value: 'short-pass1' },
    })
    fireEvent.change(within(dialog).getByLabelText('确认新主口令'), {
      target: { value: 'short-pass1' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: '设置主口令' }))
    expect(within(dialog).getByRole('alert').textContent).toBe('主口令至少 12 个字符。')
    expect(
      invokeMock.mock.calls.some(([command]) => command === 'vault_set_master'),
    ).toBe(false)

    // 合法提交 → vault_set_master {newPassword}（camelCase）
    fireEvent.change(within(dialog).getByLabelText('新主口令'), {
      target: { value: 'next-passphrase-1' },
    })
    fireEvent.change(within(dialog).getByLabelText('确认新主口令'), {
      target: { value: 'next-passphrase-1' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: '设置主口令' }))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('vault_set_master', {
        newPassword: 'next-passphrase-1',
      }),
    )
    await waitFor(() =>
      expect(keySourceRow().textContent).toContain('主口令加密'),
    )
    expect(
      within(security()).getByTestId('settings-change-master-status').textContent,
    ).toBe('主口令已设置，下次打开应用需输入主口令。')
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('口令库移除主口令：确认文案照设计 → 当前口令验证 → vault_remove_master {currentPassword}；成功后状态行更新', async () => {
    let statusCalls = 0
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'vault_status') {
        statusCalls += 1
        // 打开设置时为口令库；移除主口令成功后的刷新返回机器库。
        return {
          status: 'unlocked',
          key_source: statusCalls > 1 ? 'machine' : 'passphrase',
        }
      }
      return undefined
    })
    openDialog()
    await within(security()).findByTestId('settings-vault-key-source')
    fireEvent.click(within(security()).getByTestId('settings-remove-master'))

    const confirmDialog = await screen.findByRole('alertdialog')
    expect(confirmDialog.textContent).toContain(
      '移除主口令后，凭证库改用当前 Windows 账户加密，无需口令即可打开；文件复制到其他电脑或其他账户将无法解密。确认移除？',
    )
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '确认移除' }))

    // 当前口令验证对话框；空口令本地拦截
    const prompt = await screen.findByRole('alertdialog')
    expect(within(prompt).getByLabelText('当前主口令')).toBeTruthy()
    fireEvent.click(within(prompt).getByRole('button', { name: '确认移除' }))
    expect(within(prompt).getByRole('alert').textContent).toBe('口令不能为空')
    expect(
      invokeMock.mock.calls.some(([command]) => command === 'vault_remove_master'),
    ).toBe(false)

    fireEvent.change(within(prompt).getByLabelText('当前主口令'), {
      target: { value: 'current-passphrase' },
    })
    fireEvent.click(within(prompt).getByRole('button', { name: '确认移除' }))
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('vault_remove_master', {
        currentPassword: 'current-passphrase',
      }),
    )
    await waitFor(() =>
      expect(keySourceRow().textContent).toContain('Windows 账户加密（无主口令）'),
    )
    expect(
      within(security()).getByTestId('settings-change-master-status').textContent,
    ).toBe('主口令已移除，打开应用无需口令。')
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('移除主口令当前口令错误：bad_passphrase 文案在对话框内显示且输入保留，不渲染后端 message', async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'vault_remove_master') {
        throw { code: 'bad_passphrase', message: 'credential vault: bad passphrase' }
      }
      return undefined
    })
    openDialog()
    await within(security()).findByTestId('settings-vault-key-source')
    fireEvent.click(within(security()).getByTestId('settings-remove-master'))
    const confirmDialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '确认移除' }))
    const prompt = await screen.findByRole('alertdialog')
    const input = within(prompt).getByLabelText('当前主口令') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'wrong-passphrase' } })
    fireEvent.click(within(prompt).getByRole('button', { name: '确认移除' }))

    const alert = await within(prompt).findByRole('alert')
    expect(alert.textContent).toBe('主口令错误，请重试。')
    expect(alert.textContent).not.toContain('credential vault')
    expect(input.value).toBe('wrong-passphrase')
    // 对话框打开期间内联表单不重复渲染错误
    expect(within(security()).queryByRole('alert')).toBeNull()
    // 取消关闭对话框：错误随之消失，表单可用
    fireEvent.click(within(prompt).getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(within(security()).getByRole('button', { name: '修改主口令' })).toBeTruthy()
  })

  it('移除主口令限速：throttled 文案在对话框内显示且输入保留，不渲染后端 message', async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'vault_remove_master') {
        throw {
          code: 'throttled',
          message: 'too many failed passphrase attempts; try again later',
        }
      }
      return undefined
    })
    openDialog()
    await within(security()).findByTestId('settings-vault-key-source')
    fireEvent.click(within(security()).getByTestId('settings-remove-master'))
    const confirmDialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '确认移除' }))
    const prompt = await screen.findByRole('alertdialog')
    const input = within(prompt).getByLabelText('当前主口令') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'current-passphrase' } })
    fireEvent.click(within(prompt).getByRole('button', { name: '确认移除' }))

    const alert = await within(prompt).findByRole('alert')
    expect(alert.textContent).toBe('尝试次数过多，请稍后再试。')
    expect(alert.textContent).not.toContain('too many failed')
    expect(input.value).toBe('current-passphrase')
  })

  it('备份适用范围说明按逐条 machine_encrypted 字段标注（不再按当前 keySource 近似）', async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'vault_status') {
        // 当前库为口令库：keySource 不参与标注判定（T3-M1）。
        return { status: 'unlocked', key_source: 'passphrase' }
      }
      if (command === 'vault_list_backups') {
        return [
          {
            name: 'vault.json.bak-machine',
            path: 'D:\\data\\vault.json.bak-machine',
            kind: 'vault',
            modified_at_ms: 1_700_000_000_000,
            machine_encrypted: true,
          },
          {
            name: 'vault.json.bak-passphrase',
            path: 'D:\\data\\vault.json.bak-passphrase',
            kind: 'vault',
            modified_at_ms: 1_699_999_000_000,
            machine_encrypted: false,
          },
          {
            name: 'bookmarks.json.bak-1',
            path: 'D:\\data\\bookmarks.json.bak-1',
            kind: 'bookmarks',
            modified_at_ms: 1_699_998_000_000,
            machine_encrypted: false,
          },
        ]
      }
      return undefined
    })
    openDialog()
    const list = await within(security()).findByTestId('settings-backup-list')
    const noteText = '此备份由当前 Windows 账户加密，仅本机本账户可恢复'
    // 机器信封备份：标注出现。
    expect(
      within(list).getByTestId('settings-backup-vault.json.bak-machine').textContent,
    ).toContain(noteText)
    // 口令库备份与 bookmarks 备份：不标注。
    expect(
      within(list).getByTestId('settings-backup-vault.json.bak-passphrase').textContent,
    ).not.toContain(noteText)
    expect(
      within(list).getByTestId('settings-backup-bookmarks.json.bak-1').textContent,
    ).not.toContain(noteText)
  })

  it('旧应答缺 machine_encrypted 字段时不标注（字段可选，兼容旧调用点）', async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'vault_status') {
        return { status: 'unlocked', key_source: 'machine' }
      }
      if (command === 'vault_list_backups') {
        return [
          {
            name: 'vault.json.bak-legacy',
            path: 'D:\\data\\vault.json.bak-legacy',
            kind: 'vault',
            modified_at_ms: 1_700_000_000_000,
          },
        ]
      }
      return undefined
    })
    openDialog()
    const list = await within(security()).findByTestId('settings-backup-list')
    expect(list.textContent).toContain('vault.json.bak-legacy')
    expect(list.textContent).not.toContain('此备份由当前 Windows 账户加密')
  })
})

describe('SEC-1 Task 5：U12 设置页安全警示', () => {
  const security = () => screen.getByTestId('settings-section-security')

  function openDialog(): void {
    render(
      <ThemeProvider>
        <SettingsDialog open onClose={() => {}} />
      </ThemeProvider>,
    )
  }

  it('upgrade_pending === true 显示 v1 备份与单向升级警示；修改主口令刷新为 false 后隐藏', async () => {
    let upgraded = false
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'vault_status') {
        return {
          status: 'unlocked',
          key_source: 'passphrase',
          upgrade_pending: !upgraded,
          schema_version: upgraded ? 2 : 1,
        }
      }
      if (command === 'vault_change_master') {
        upgraded = true
        return undefined
      }
      if (command === 'vault_list_backups') return []
      return undefined
    })
    openDialog()

    const warning = await within(security()).findByTestId('settings-upgrade-warning')
    expect(warning.textContent).toContain('vault.json.bak-sec1-')
    expect(warning.textContent).toContain('v2')
    expect(warning.textContent).toMatch(/旧版|旧版本/)

    fireEvent.change(within(security()).getByLabelText('当前主口令'), {
      target: { value: 'old-strong-passphrase' },
    })
    fireEvent.change(within(security()).getByLabelText('新主口令'), {
      target: { value: 'new-strong-passphrase' },
    })
    fireEvent.change(within(security()).getByLabelText('确认新主口令'), {
      target: { value: 'new-strong-passphrase' },
    })
    fireEvent.click(within(security()).getByTestId('settings-change-master'))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '确认修改' }))

    await waitFor(() =>
      expect(within(security()).queryByTestId('settings-upgrade-warning')).toBeNull(),
    )
  })

  it('key_source === machine 显示 DPAPI 同账户可解密警示；passphrase 不显示', async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'vault_status') {
        return { status: 'unlocked', key_source: 'machine', upgrade_pending: false, schema_version: 2 }
      }
      if (command === 'vault_list_backups') return []
      return undefined
    })
    openDialog()

    const warning = await within(security()).findByTestId('settings-machine-warning')
    expect(warning.textContent).toContain('DPAPI')
    expect(warning.textContent).toMatch(/同一 Windows 账户|同账户/)
    expect(within(security()).getByTestId('settings-set-master')).toBeTruthy()

    cleanup()
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'vault_status') {
        return { status: 'unlocked', key_source: 'passphrase', upgrade_pending: false, schema_version: 2 }
      }
      if (command === 'vault_list_backups') return []
      return undefined
    })
    openDialog()

    await within(security()).findByTestId('settings-vault-key-source')
    expect(within(security()).queryByTestId('settings-machine-warning')).toBeNull()
  })
})
