//! 更新提示对话框测试（Task 4，TDD）。
//!
//! 契约：
//! - 仅 `promptOpen=true` 且 phase 为 available/downloading/installing/error
//!   时渲染；idle/checking/up-to-date 与提示关闭时不渲染；
//! - `role="dialog"`、`aria-modal="true"`，打开聚焦主按钮；
//! - 更新说明只按纯文本渲染（`<script>` 字面量不执行）、最多 4000 字符、
//!   超出截断并提示、空说明显示未提供；`white-space: pre-wrap`；
//! - 会话计数 = 全部页签中 negotiating|established 的 pane 数；
//! - available：下载并安装 / 稍后 / 跳过此版本；跳过写 `tk-update-settings`；
//! - downloading：进度条与已下载文案，无取消，主按钮禁用，Esc/背板无效；
//! - installing：不可关闭；
//! - error：按 code 映射文案，不渲染原始 message；重试按 info 选择检查或
//!   下载安装。

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import UpdateDialog from '../UpdateDialog'
import { useUpdateStore } from '../updateStore'
import {
  UPDATE_SETTINGS_STORAGE_KEY,
  useUpdateSettings,
} from '../updateSettings'
import type { PendingUpdate } from '../updateClient'
import {
  useWorkspace,
  type Pane,
  type PaneStatus,
  type Tab,
} from '../../../stores/workspace'
import '../../../i18n'

const NOTES_MAX_CHARS = 4000

const checkForUpdateMock = vi.hoisted(() => vi.fn())

vi.mock('../updateClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../updateClient')>()
  return { ...actual, checkForUpdate: checkForUpdateMock }
})

function makeInfo(overrides: Partial<PendingUpdate> = {}): PendingUpdate {
  return {
    version: '1.4.0',
    notes: '修复若干问题。',
    date: '2026-11-26',
    download: vi.fn(async () => {}),
    install: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    ...overrides,
  }
}

function makePane(id: string, status: PaneStatus): Pane {
  return {
    id,
    sessionId: null,
    bookmarkId: null,
    kind: { Local: { shell: null } },
    title: id,
    hostPort: '—',
    authLabel: '—',
    status,
    failure: null,
    startedAt: null,
    fingerprint: null,
    progress: [],
  }
}

function makeTab(id: string, statuses: PaneStatus[]): Tab {
  const panes = statuses.map((status, index) => makePane(`${id}-${index}`, status))
  return {
    id,
    panes,
    activePaneId: panes[0]?.id ?? `${id}-0`,
    splitDir: null,
    splitRatio: 0.5,
  }
}

function show(
  phase: 'available' | 'downloading' | 'installing' | 'error',
  patch: Record<string, unknown> = {},
): PendingUpdate {
  const info = (patch.info as PendingUpdate | undefined) ?? makeInfo()
  act(() => {
    useUpdateStore.setState({
      phase,
      info,
      progress: null,
      error: null,
      lastCheckedAt: null,
      manual: false,
      promptOpen: true,
      ...patch,
    })
  })
  render(<UpdateDialog />)
  return info
}

function storedUpdateSettings(): unknown {
  const raw = window.localStorage.getItem(UPDATE_SETTINGS_STORAGE_KEY)
  return raw === null ? null : (JSON.parse(raw) as unknown)
}

function backdrop(): HTMLElement {
  const element = document.querySelector('.overlay-backdrop')
  if (element === null) throw new Error('backdrop not rendered')
  return element as HTMLElement
}

/** 在背板上完成一次 mousedown/mouseup（OverlayBackdrop 双确认语义）。 */
function clickBackdrop(): void {
  const target = backdrop()
  fireEvent.mouseDown(target)
  fireEvent.mouseUp(target)
}

beforeEach(() => {
  checkForUpdateMock.mockReset()
  checkForUpdateMock.mockResolvedValue(null)
  window.localStorage.clear()
  act(() => {
    useUpdateStore.setState(useUpdateStore.getInitialState(), true)
    useUpdateSettings.setState({ autoCheck: true, skippedVersion: null })
    useWorkspace.setState({ tabs: [], activeTabId: null })
  })
})

afterEach(() => {
  cleanup()
  window.localStorage.clear()
})

describe('渲染门控', () => {
  it.each(['idle', 'checking', 'up-to-date'] as const)(
    'phase=%s 时不渲染',
    (phase) => {
      act(() => {
        useUpdateStore.setState({
          phase,
          info: null,
          promptOpen: true,
        })
      })
      const { container } = render(<UpdateDialog />)
      expect(container.firstChild).toBeNull()
    },
  )

  it.each(['available', 'downloading', 'installing', 'error'] as const)(
    'phase=%s 且 promptOpen=true 时渲染对话框',
    (phase) => {
      show(phase)
      const dialog = screen.getByRole('dialog')
      expect(dialog.getAttribute('role')).toBe('dialog')
      expect(dialog.getAttribute('aria-modal')).toBe('true')
    },
  )

  it.each(['available', 'error'] as const)(
    'promptOpen=false 时 phase=%s 也不渲染',
    (phase) => {
      act(() => {
        useUpdateStore.setState({
          phase,
          info: makeInfo(),
          promptOpen: false,
        })
      })
      const { container } = render(<UpdateDialog />)
      expect(container.firstChild).toBeNull()
    },
  )
})

describe('available：版本、说明与会话提示', () => {
  it('显示版本、日期、说明、会话数与三个动作；打开聚焦主按钮', () => {
    act(() => {
      useWorkspace.setState({
        tabs: [
          makeTab('a', ['established', 'negotiating']),
          makeTab('b', ['failed', 'disconnected']),
          makeTab('c', ['established']),
        ],
        activeTabId: 'a',
      })
    })
    show('available', {
      info: makeInfo({
        version: '1.4.2',
        date: '2026-11-26',
        notes: '第一行\n第二行',
      }),
    })

    expect(
      screen.getByRole('heading', { name: '发现新版本 1.4.2' }),
    ).toBeTruthy()
    expect(screen.getByText('发布日期：2026-11-26')).toBeTruthy()
    expect(screen.getByText('更新说明')).toBeTruthy()
    const notes = screen.getByTestId('update-notes')
    expect(notes.textContent).toBe('第一行\n第二行')
    expect(
      screen.getByText(
        '当前有 3 个终端会话，安装将关闭当前所有终端会话，未保存的终端输出不会保留。安装后应用将退出。',
      ),
    ).toBeTruthy()
    expect(
      screen.getByText(/未保存的终端输出不会保留/).textContent,
    ).toContain('安装将关闭当前所有终端会话')

    const download = screen.getByRole('button', { name: '下载并安装' })
    expect(screen.getByRole('button', { name: '稍后' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '跳过此版本' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: '取消' })).toBeNull()
    expect(document.activeElement).toBe(download)
  })

  it('无活动会话时使用安装提醒，同样包含未保存输出提示', () => {
    show('available')
    const warning = screen.getByText(
      '安装将关闭当前所有终端会话，未保存的终端输出不会保留。安装后应用将退出。',
    )
    expect(warning.textContent).toContain('未保存的终端输出不会保留')
    expect(screen.queryByText(/终端会话，安装/)).toBeNull()
  })

  it('无日期/无说明时显示未提供说明，不显示日期行', () => {
    show('available', { info: makeInfo({ date: null, notes: null }) })
    expect(screen.getByText('此版本未提供更新说明。')).toBeTruthy()
    expect(screen.queryByText(/发布日期/)).toBeNull()
    expect(screen.queryByTestId('update-notes')).toBeNull()
  })

  it('说明按纯文本渲染：<script> 字面量不生成脚本节点', () => {
    const notes = '修复说明\n<script>alert("x")</script>\n完毕'
    show('available', { info: makeInfo({ notes }) })
    const region = screen.getByTestId('update-notes')
    expect(region.querySelector('script')).toBeNull()
    expect(region.textContent).toBe(notes)
    expect(region.querySelector('img')).toBeNull()
  })

  it('说明最多 4000 字符；超出截断并提示', () => {
    const long = '甲'.repeat(NOTES_MAX_CHARS + 1)
    show('available', { info: makeInfo({ notes: long }) })
    expect(screen.getByTestId('update-notes').textContent).toHaveLength(
      NOTES_MAX_CHARS,
    )
    expect(screen.getByText('更新说明过长，已截断。')).toBeTruthy()
  })

  it('恰好 4000 字符不截断、不显示截断提示', () => {
    const exact = '乙'.repeat(NOTES_MAX_CHARS)
    show('available', { info: makeInfo({ notes: exact }) })
    expect(screen.getByTestId('update-notes').textContent).toHaveLength(
      NOTES_MAX_CHARS,
    )
    expect(screen.queryByText('更新说明过长，已截断。')).toBeNull()
  })

  it('极大说明先预裁剪再截断，仍只渲染 4000 字符并提示', () => {
    const huge = '丙'.repeat(200_000)
    show('available', { info: makeInfo({ notes: huge }) })
    expect(screen.getByTestId('update-notes').textContent).toHaveLength(
      NOTES_MAX_CHARS,
    )
    expect(screen.getByText('更新说明过长，已截断。')).toBeTruthy()
  })
})

describe('available：动作语义', () => {
  it('稍后关闭对话框并释放未安装资源', () => {
    const info = show('available')
    fireEvent.click(screen.getByRole('button', { name: '稍后' }))
    expect(useUpdateStore.getState().phase).toBe('idle')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(info.close).toHaveBeenCalledTimes(1)
  })

  it('Esc 等同稍后', () => {
    show('available')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(useUpdateStore.getState().phase).toBe('idle')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('跳过此版本：写入持久化并关闭', () => {
    const info = show('available', {
      info: makeInfo({ version: '1.5.0' }),
    })
    fireEvent.click(screen.getByRole('button', { name: '跳过此版本' }))
    expect(storedUpdateSettings()).toEqual({
      autoCheck: true,
      skippedVersion: '1.5.0',
    })
    expect(useUpdateSettings.getState().skippedVersion).toBe('1.5.0')
    expect(useUpdateStore.getState().phase).toBe('idle')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(info.close).toHaveBeenCalledTimes(1)
  })

  it('下载并安装调用插件下载与安装，成功后复位', async () => {
    const info = show('available')
    const download = info.download as ReturnType<typeof vi.fn>
    const install = info.install as ReturnType<typeof vi.fn>
    download.mockImplementation(async (onProgress: (p: unknown) => void) => {
      onProgress({ received: 10, total: 10 })
    })
    install.mockResolvedValue(undefined)

    fireEvent.click(screen.getByRole('button', { name: '下载并安装' }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(download).toHaveBeenCalledTimes(1)
    expect(install).toHaveBeenCalledTimes(1)
    expect(useUpdateStore.getState().phase).toBe('idle')
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('downloading：进度与不可关闭', () => {
  it('显示进度条与已下载/总大小；无取消与次要动作；主按钮禁用', () => {
    show('downloading', {
      progress: { received: 1024, total: 4096 },
    })
    expect(
      screen.getByRole('heading', { level: 2, name: '正在下载 v1.4.0…' }),
    ).toBeTruthy()
    expect(screen.getAllByText('正在下载…').length).toBeGreaterThan(0)
    const bar = screen.getByRole('progressbar')
    expect(bar.getAttribute('aria-valuemin')).toBe('0')
    expect(bar.getAttribute('aria-valuemax')).toBe('4096')
    expect(bar.getAttribute('aria-valuenow')).toBe('1024')
    expect(screen.getByText('已下载 1.0 KB / 4.0 KB')).toBeTruthy()
    const primary = screen.getByRole('button', {
      name: '正在下载…',
    }) as HTMLButtonElement
    expect(primary.disabled).toBe(true)
    expect(screen.queryByRole('button', { name: '稍后' })).toBeNull()
    expect(screen.queryByRole('button', { name: '跳过此版本' })).toBeNull()
    expect(screen.queryByRole('button', { name: '取消' })).toBeNull()
    // 进入下载后原主按钮禁用：焦点收回对话框面板，不落到 body。
    expect(document.activeElement).toBe(screen.getByRole('dialog'))
  })

  it('总大小未知时只显示已下载，无 aria-valuenow', () => {
    show('downloading', {
      progress: { received: 2048, total: null },
    })
    expect(screen.getByText('已下载 2.0 KB')).toBeTruthy()
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBeNull()
  })

  it('Esc 与背板点击均不关闭', () => {
    show('downloading', {
      progress: { received: 1024, total: 4096 },
    })
    fireEvent.keyDown(window, { key: 'Escape' })
    clickBackdrop()
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(useUpdateStore.getState().phase).toBe('downloading')
  })
})

describe('installing：不可关闭', () => {
  it('显示安装提示、无动作按钮；Esc 与背板点击均不关闭', () => {
    show('installing')
    expect(
      screen.getByRole('heading', { level: 2, name: '正在安装 v1.4.0…' }),
    ).toBeTruthy()
    expect(
      screen.getByText('正在安装，应用即将退出…'),
    ).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('dialog'))
    fireEvent.keyDown(window, { key: 'Escape' })
    clickBackdrop()
    expect(screen.getByRole('dialog')).toBeTruthy()
    expect(useUpdateStore.getState().phase).toBe('installing')
  })
})

describe('error：映射文案与重试', () => {
  it.each([
    ['network', '网络不可用或请求超时，请稍后重试。'],
    ['signature', '更新包签名校验失败，已拒绝安装。'],
    ['http', '更新服务返回错误，请稍后重试。'],
    ['io', '写入更新包失败，请检查磁盘空间后重试。'],
    ['unknown', '更新失败，请稍后重试。'],
  ] as const)('%s 映射为固定文案，不渲染原始 message', (code, text) => {
    show('error', {
      error: { code, message: 'backend said: secret detail' },
    })
    expect(
      screen.getByRole('heading', { level: 2, name: '更新 v1.4.0 失败' }),
    ).toBeTruthy()
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toBe(text)
    expect(screen.queryByText(/secret detail/)).toBeNull()
  })

  it('检查失败（无 info）时重试重新手动检查', async () => {
    show('error', {
      info: null,
      error: { code: 'network', message: 'network request failed' },
    })
    expect(
      screen.getByRole('heading', { level: 2, name: '更新失败' }),
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(checkForUpdateMock).toHaveBeenCalledTimes(1)
    expect(useUpdateStore.getState().manual).toBe(true)
  })

  it('下载/安装失败（保留 info）时重试再次下载安装', () => {
    const downloadAndInstall = vi.fn(async () => {})
    show('error', {
      error: { code: 'io', message: 'disk full' },
    })
    act(() => {
      useUpdateStore.setState({ downloadAndInstall })
    })
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(downloadAndInstall).toHaveBeenCalledTimes(1)
  })

  it('稍后关闭错误提示', () => {
    show('error', {
      error: { code: 'network', message: 'offline' },
    })
    fireEvent.click(screen.getByRole('button', { name: '稍后' }))
    expect(useUpdateStore.getState().phase).toBe('idle')
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('CSS 规格', () => {
  it('说明 pre-wrap、直角面板与进度填充使用 accent', () => {
    const styles = readFileSync(
      join(import.meta.dirname, '..', '..', '..', 'styles', 'components.css'),
      'utf-8',
    )
    const source = styles.replace(/\/\*[\s\S]*?\*\//g, '')
    const rule = (selector: string): string => {
      for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const selectors = match[1].split(',').map((entry) => entry.trim())
        if (selectors.includes(selector)) return match[2]
      }
      throw new Error(`CSS rule not found: ${selector}`)
    }
    expect(rule('.update-notes')).toContain('white-space: pre-wrap')
    expect(rule('.update-notes')).toContain('overflow-wrap: anywhere')
    expect(rule('.overlay-panel.update-dialog')).toContain('border-radius: 0')
    expect(rule('.update-version')).toContain('13px/1.4')
    expect(rule('.update-progress-fill')).toContain('background: var(--accent)')
  })
})
