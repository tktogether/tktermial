//! 文件栏视图上下文隔离集成测试（F3 Task 1，TDD）：
//!
//! - 主窗 contextKey = `${tabId}:${activePaneId}`：切换页签、同一会话切换
//!   pane 时本地/远端路径、排序与滚动按上下文隔离并在切回时恢复；
//! - popout contextKey = `popout:${sessionId}`：与主窗互不继承，关闭后
//!   换新会话重开使用全新上下文；
//! - popout 真实窗口生命周期（F3 Task 4）：JS 上下文随窗口销毁，路径/
//!   排序/滚动经 localStorage 持久化，同 session 重开恢复；新 session
//!   不继承旧 key；种子 localStorage 可直接恢复；
//! - LocalBrowser/RemoteBrowser：优先恢复保存路径（本地无保存时 homeDir、
//!   远端默认 `/`）；导航/排序写回；目录读取失败/重试保留上下文路径；
//! - `.sftp-list` 滚动位置在当前 contextKey 内保存/恢复，切换上下文不
//!   把旧滚动带入新列表。

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke, type InvokeArgs } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { homeDir } from '@tauri-apps/api/path'
import SftpPanel from '../SftpPanel'
import SftpPopout from '../SftpPopout'
import LocalBrowser from '../LocalBrowser'
import RemoteBrowser from '../RemoteBrowser'
import { useWorkspace, type PaneInit } from '../../../stores/workspace'
import {
  POPOUT_VIEW_STORAGE_KEY,
  getSftpViewContext,
  updateSftpViewContext,
  useSftpViewContextStore,
} from '../sftpViewContext'
import type { LocalEntry, RemoteEntry } from '../transferApi'
import type { SftpPopoutContext } from '../popoutQuery'
import '../../../i18n'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
vi.mock('@tauri-apps/api/path', () => ({
  homeDir: vi.fn(),
  downloadDir: vi.fn().mockResolvedValue('/home/user/Downloads'),
}))

const invokeMock = vi.mocked(invoke)
const listenMock = vi.mocked(listen)
const homeMock = vi.mocked(homeDir)

const HOME = '/home/user'
const SSH_KIND: PaneInit['kind'] = { Ssh: { bookmark_id: 'bm-1' } }

/** 一次性 IPC 失败注入：键 `command:path`，命中即抛出并从表删除。 */
const failures = new Map<string, unknown>()
let localListings: Record<string, LocalEntry[]> = {}
let remoteListings: Record<string, RemoteEntry[]> = {}

function localEntry(
  name: string,
  parent: string,
  isDir = true,
  mtimeSecs?: number,
): LocalEntry {
  return {
    name,
    path: `${parent}/${name}`,
    is_dir: isDir,
    size: isDir ? 0 : 12,
    ...(mtimeSecs === undefined ? {} : { mtime_secs: mtimeSecs }),
  }
}

function remoteEntry(name: string, parent: string, isDir = true, mtime?: number): RemoteEntry {
  return {
    name,
    path: parent === '/' ? `/${name}` : `${parent}/${name}`,
    is_dir: isDir,
    size: isDir ? 0 : 12,
    ...(mtime === undefined ? {} : { mtime }),
  }
}

/** 经统一入口建一个已落位（established）的页签。 */
function openEstablishedTab(
  title: string,
  sessionId: string,
): { tabId: string; paneId: string } {
  const ws = useWorkspace.getState()
  const { tabId, paneId } = ws.openTab({
    title,
    hostPort: '10.0.0.1:22',
    authLabel: '口令',
    bookmarkId: 'bm-1',
    kind: SSH_KIND,
  })
  ws.setPaneSession(tabId, paneId, sessionId)
  return { tabId, paneId }
}

function openPanel(): void {
  fireEvent.keyDown(window, { key: 'F', ctrlKey: true, shiftKey: true })
}

function panel(): HTMLElement {
  return screen.getByTestId('sftp-panel')
}

function localBrowser(scope?: HTMLElement): HTMLElement {
  return scope === undefined
    ? screen.getByTestId('local-browser')
    : within(scope).getByTestId('local-browser')
}

function remoteBrowser(scope?: HTMLElement): HTMLElement {
  return scope === undefined
    ? screen.getByTestId('remote-browser')
    : within(scope).getByTestId('remote-browser')
}

async function expectLocalPath(scope: HTMLElement, path: string): Promise<void> {
  await waitFor(() => {
    expect(localBrowser(scope).getAttribute('data-path')).toBe(path)
  })
}

async function expectRemotePath(scope: HTMLElement, path: string): Promise<void> {
  await waitFor(() => {
    expect(remoteBrowser(scope).getAttribute('data-path')).toBe(path)
  })
}

beforeEach(() => {
  window.localStorage.clear()
  failures.clear()
  useWorkspace.setState({ tabs: [], activeTabId: null })
  useSftpViewContextStore.getState().reset()

  // 本地：homeDir 下 docs/other 两个目录；远端：/ 下 home，/home 下 user。
  localListings = {
    [HOME]: [
      localEntry('docs', HOME, true, 30),
      localEntry('other', HOME, true, 20),
      localEntry('readme.txt', HOME, false, 10),
    ],
    [`${HOME}/docs`]: [localEntry('notes.txt', `${HOME}/docs`, false, 2)],
    [`${HOME}/other`]: [localEntry('x.txt', `${HOME}/other`, false, 1)],
    '/gone': [localEntry('recovered.txt', '/gone', false, 3)],
  }
  remoteListings = {
    '/': [
      remoteEntry('home', '/', true, 30),
      remoteEntry('restricted', '/', true, 25),
      remoteEntry('root.txt', '/', false, 10),
    ],
    '/home': [remoteEntry('user', '/home', true, 20)],
    '/home/user': [remoteEntry('remote.txt', '/home/user', false, 1)],
    '/restricted': [remoteEntry('home', '/restricted', true, 2)],
  }

  homeMock.mockReset()
  homeMock.mockResolvedValue(HOME)
  listenMock.mockReset()
  listenMock.mockResolvedValue(() => {})
  invokeMock.mockReset()
  invokeMock.mockImplementation(
    async (command: string, args?: InvokeArgs): Promise<unknown> => {
      const record = (args ?? {}) as Record<string, unknown>
      if (command === 'local_list_dir') {
        const path = String(record.path ?? '')
        const failureKey = `${command}:${path}`
        if (failures.has(failureKey)) {
          const reason = failures.get(failureKey)
          failures.delete(failureKey)
          throw reason
        }
        return {
          entries: localListings[path] ?? [],
          partial: false,
          skippedCount: 0,
        }
      }
      if (command === 'remote_list') {
        const path = String(record.path ?? '')
        const failureKey = `${command}:${path}`
        if (failures.has(failureKey)) {
          const reason = failures.get(failureKey)
          failures.delete(failureKey)
          throw reason
        }
        return remoteListings[path] ?? []
      }
      if (command === 'transfer_list') return []
      return undefined
    },
  )
})

afterEach(() => {
  cleanup()
})

describe('主窗：页签切换按 tab+pane 隔离并恢复（远端单栏）', () => {
  it('远端路径/排序与滚动在切回页签时恢复；新页签不继承旧上下文；无本地栏', async () => {
    const tabA = openEstablishedTab('A', '101')
    const tabB = openEstablishedTab('B', '202')
    const view = render(<SftpPanel tabId={tabA.tabId} activePaneId={tabA.paneId} />)
    openPanel()

    // A：新上下文 → 远端 `/` 起步，contextKey 透传；侧栏无本地栏。
    await within(panel()).findByTestId('remote-entry-home')
    expect(remoteBrowser().getAttribute('data-context-key')).toBe(
      `${tabA.tabId}:${tabA.paneId}`,
    )
    expect(screen.getByTestId('remote-only-pane')).toBeTruthy()
    expect(screen.queryByTestId('local-browser')).toBeNull()
    await expectRemotePath(panel(), '/')

    // A 导航：远端进入 /home；mtime 降序；列表滚动 90。
    fireEvent.click(within(panel()).getByTestId('remote-entry-home'))
    await within(panel()).findByTestId('remote-entry-user')
    await expectRemotePath(panel(), '/home')
    fireEvent.click(within(panel()).getByTestId('remote-sort-mtime'))
    fireEvent.click(within(panel()).getByTestId('remote-sort-mtime'))
    expect(getSftpViewContext(`${tabA.tabId}:${tabA.paneId}`).remoteSort).toEqual({
      key: 'mtime',
      direction: 'desc',
    })
    const listA = within(panel()).getByTestId('remote-list')
    listA.scrollTop = 90
    fireEvent.scroll(listA)
    expect(getSftpViewContext(`${tabA.tabId}:${tabA.paneId}`).remoteScrollTop).toBe(90)

    // 切到 B：B 是独立上下文，远端回到 `/`、排序默认、滚动 0。
    view.rerender(<SftpPanel tabId={tabB.tabId} activePaneId={tabB.paneId} />)
    await within(panel()).findByTestId('remote-entry-restricted')
    await expectRemotePath(panel(), '/')
    expect(remoteBrowser().getAttribute('data-context-key')).toBe(
      `${tabB.tabId}:${tabB.paneId}`,
    )
    await waitFor(() => {
      expect(within(panel()).getByTestId('remote-list').scrollTop).toBe(0)
    })

    // B 导航到 restricted（与 A 的 /home 不同）。
    fireEvent.click(within(panel()).getByTestId('remote-entry-restricted'))
    await within(panel()).findByTestId('remote-entry-home')
    await expectRemotePath(panel(), '/restricted')

    // 切回 A：远端路径、排序与滚动位置恢复。
    view.rerender(<SftpPanel tabId={tabA.tabId} activePaneId={tabA.paneId} />)
    await within(panel()).findByTestId('remote-entry-user')
    await expectRemotePath(panel(), '/home')
    expect(within(panel()).getByTestId('remote-sort-mtime').getAttribute('aria-pressed')).toBe(
      'true',
    )
    await waitFor(() => {
      expect(within(panel()).getByTestId('remote-list').scrollTop).toBe(90)
    })
    // 单栏不挂载本地浏览器，也不发起本地目录读取。
    expect(screen.queryByTestId('local-browser')).toBeNull()
    expect(invokeMock).not.toHaveBeenCalledWith('local_list_dir', expect.anything())

    // 再切回 B：B 的 restricted 路径保持。
    view.rerender(<SftpPanel tabId={tabB.tabId} activePaneId={tabB.paneId} />)
    await within(panel()).findByTestId('remote-entry-home')
    await expectRemotePath(panel(), '/restricted')
  })
})

describe('主窗：同一 pane 会话号变化重挂载后恢复上下文', () => {
  it('重连落位新 sessionId：远端路径与排序从同一 contextKey 恢复', async () => {
    const tab = openEstablishedTab('reconnect', '101')
    render(<SftpPanel tabId={tab.tabId} activePaneId={tab.paneId} />)
    openPanel()

    await within(panel()).findByTestId('remote-entry-home')
    fireEvent.click(within(panel()).getByTestId('remote-entry-home'))
    await within(panel()).findByTestId('remote-entry-user')
    await expectRemotePath(panel(), '/home')

    // 远端排序改为修改时间降序（写回同一 contextKey）。
    fireEvent.click(within(panel()).getByTestId('remote-sort-mtime'))
    fireEvent.click(within(panel()).getByTestId('remote-sort-mtime'))
    expect(getSftpViewContext(`${tab.tabId}:${tab.paneId}`).remoteSort).toEqual({
      key: 'mtime',
      direction: 'desc',
    })

    // 会话替换：单栏以组合 key 重挂载，远端浏览器恢复保存的路径/排序。
    act(() => {
      useWorkspace.getState().setPaneSession(tab.tabId, tab.paneId, '202')
    })
    await waitFor(() => {
      expect(remoteBrowser().getAttribute('data-session-id')).toBe('202')
    })
    await within(panel()).findByTestId('remote-entry-user')
    await expectRemotePath(panel(), '/home')
    expect(within(panel()).getByTestId('remote-sort-mtime').getAttribute('aria-pressed')).toBe(
      'true',
    )
    expect(within(panel()).getByTestId('remote-sort-mtime').getAttribute('aria-label')).toContain(
      '降序',
    )
    expect(invokeMock).toHaveBeenCalledWith('remote_list', { sessionId: 202, path: '/home' })
    expect(screen.queryByTestId('local-browser')).toBeNull()
  })
})

describe('主窗：同一会话不同 pane 使用不同 contextKey', () => {
  it('两 pane 同 sessionId：远端路径互不串用，切回各自 pane 恢复', async () => {
    const first = openEstablishedTab('split', '42')
    const ws = useWorkspace.getState()
    const second = ws.split(first.tabId, 'vertical') as string
    ws.setPaneSession(first.tabId, second, '42')
    ws.activatePane(first.tabId, first.paneId)

    const view = render(<SftpPanel tabId={first.tabId} activePaneId={first.paneId} />)
    openPanel()

    await within(panel()).findByTestId('remote-entry-home')
    fireEvent.click(within(panel()).getByTestId('remote-entry-home'))
    await within(panel()).findByTestId('remote-entry-user')
    await expectRemotePath(panel(), '/home')

    // 同 sessionId 切到另一 pane：上下文键不同，必须回到各自默认起点。
    view.rerender(<SftpPanel tabId={first.tabId} activePaneId={second} />)
    await within(panel()).findByTestId('remote-entry-restricted')
    await expectRemotePath(panel(), '/')
    expect(remoteBrowser().getAttribute('data-context-key')).toBe(
      `${first.tabId}:${second}`,
    )
    expect(remoteBrowser().getAttribute('data-session-id')).toBe('42')

    fireEvent.click(within(panel()).getByTestId('remote-entry-restricted'))
    await within(panel()).findByTestId('remote-entry-home')
    await expectRemotePath(panel(), '/restricted')

    // 切回首个 pane：恢复 /home；再切回第二 pane：恢复 /restricted。
    view.rerender(<SftpPanel tabId={first.tabId} activePaneId={first.paneId} />)
    await within(panel()).findByTestId('remote-entry-user')
    await expectRemotePath(panel(), '/home')

    view.rerender(<SftpPanel tabId={first.tabId} activePaneId={second} />)
    await within(panel()).findByTestId('remote-entry-home')
    await expectRemotePath(panel(), '/restricted')
    expect(screen.queryByTestId('local-browser')).toBeNull()
  })
})

describe('popout：独立 contextKey，不继承主窗', () => {
  it('主窗单栏与 popout 双栏同 sessionId 路径互不继承；新会话重开使用全新上下文', async () => {
    const mainTab = openEstablishedTab('main', '42')
    const context: SftpPopoutContext = { sessionId: 42, hostId: 'bm-1', label: 'web-01' }
    let showPopout = true
    const view = render(
      <>
        <SftpPanel tabId={mainTab.tabId} activePaneId={mainTab.paneId} />
        {showPopout ? <SftpPopout context={context} /> : null}
      </>,
    )
    openPanel()

    const popout = (): HTMLElement => screen.getByTestId('sftp-popout')
    await within(panel()).findByTestId('remote-entry-home')
    await within(popout()).findByTestId('local-entry-docs')
    // 主窗只有远端单栏；popout 保留双栏本地浏览器。
    expect(within(panel()).queryByTestId('local-browser')).toBeNull()
    expect(localBrowser(popout()).getAttribute('data-context-key')).toBe('popout:42')

    // 主窗远端进入 /home；popout 本地仍停在 homeDir。
    fireEvent.click(within(panel()).getByTestId('remote-entry-home'))
    await within(panel()).findByTestId('remote-entry-user')
    await expectRemotePath(panel(), '/home')
    await expectLocalPath(popout(), HOME)

    // popout 本地进入 other；主窗远端不受影响。
    fireEvent.click(within(popout()).getByTestId('local-entry-other'))
    await within(popout()).findByTestId('local-entry-x.txt')
    await expectLocalPath(popout(), `${HOME}/other`)
    await expectRemotePath(panel(), '/home')

    // 关闭 popout 后以新会话（43）重开：全新 key，不继承 42 的 path。
    showPopout = false
    view.rerender(
      <>
        <SftpPanel tabId={mainTab.tabId} activePaneId={mainTab.paneId} />
        {showPopout ? <SftpPopout context={context} /> : null}
      </>,
    )
    expect(screen.queryByTestId('sftp-popout')).toBeNull()

    showPopout = true
    view.rerender(
      <>
        <SftpPanel tabId={mainTab.tabId} activePaneId={mainTab.paneId} />
        <SftpPopout context={{ ...context, sessionId: 43 }} />
      </>,
    )
    await within(popout()).findByTestId('local-entry-docs')
    expect(localBrowser(popout()).getAttribute('data-context-key')).toBe('popout:43')
    await expectLocalPath(popout(), HOME)
    await expectRemotePath(popout(), '/')
    // 主窗上下文仍保持 /home。
    await expectRemotePath(panel(), '/home')
  })
})

describe('popout：真实窗口生命周期持久化（F3 Task 4）', () => {
  const POPOUT_CONTEXT: SftpPopoutContext = {
    sessionId: 42,
    hostId: 'bm-1',
    label: 'web-01',
  }
  const popout = (): HTMLElement => screen.getByTestId('sftp-popout')

  /** 在 popout 中设置本地/远端路径、排序与滚动（构成可恢复的完整视图）。 */
  async function navigatePopoutToSavedView(): Promise<void> {
    await within(popout()).findByTestId('local-entry-docs')
    fireEvent.click(within(popout()).getByTestId('local-entry-docs'))
    await within(popout()).findByTestId('local-entry-notes.txt')
    fireEvent.click(within(popout()).getByTestId('remote-entry-home'))
    await within(popout()).findByTestId('remote-entry-user')

    // 本地 mtime 降序（点两次：切键 asc → 再点 desc）；远端名称降序。
    fireEvent.click(within(popout()).getByTestId('local-sort-mtime'))
    fireEvent.click(within(popout()).getByTestId('local-sort-mtime'))
    fireEvent.click(within(popout()).getByTestId('remote-sort-name'))

    const localList = within(popout()).getByTestId('local-list')
    localList.scrollTop = 160
    fireEvent.scroll(localList)
    // 100ms 窗口内第二次滚动进入 trailing 待写：验证关闭前 flush 保留末值。
    localList.scrollTop = 200
    fireEvent.scroll(localList)
    const remoteList = within(popout()).getByTestId('remote-list')
    remoteList.scrollTop = 340
    fireEvent.scroll(remoteList)
    remoteList.scrollTop = 380
    fireEvent.scroll(remoteList)
  }

  it('关闭窗口（卸载 + 新 store）后同 session 重开：路径/排序/滚动恢复', async () => {
    const first = render(<SftpPopout context={POPOUT_CONTEXT} />)
    await navigatePopoutToSavedView()

    // 真实窗口关闭会销毁整个 JS 上下文：卸载触发待写滚动 flush，再重置内存
    // store（等效新 WebView）。滚动末值必须由卸载前 flush 保留。
    first.unmount()
    const persisted = JSON.parse(
      window.localStorage.getItem(POPOUT_VIEW_STORAGE_KEY) ?? '{}',
    ) as Record<string, unknown>
    expect(persisted['popout:42']).toMatchObject({
      localPath: `${HOME}/docs`,
      localSort: { key: 'mtime', direction: 'desc' },
      localScrollTop: 200,
      remotePath: '/home',
      remoteSort: { key: 'name', direction: 'desc' },
      remoteScrollTop: 380,
    })
    useSftpViewContextStore.getState().reset()

    // 同 session 重开（新 WebView 重建 store）：从 localStorage 恢复。
    render(<SftpPopout context={POPOUT_CONTEXT} />)
    await within(popout()).findByTestId('local-entry-notes.txt')
    await expectLocalPath(popout(), `${HOME}/docs`)
    await expectRemotePath(popout(), '/home')
    expect(
      within(popout()).getByTestId('local-sort-mtime').getAttribute('aria-pressed'),
    ).toBe('true')
    expect(
      within(popout()).getByTestId('local-sort-mtime').getAttribute('aria-label'),
    ).toContain('降序')
    expect(
      within(popout()).getByTestId('remote-sort-name').getAttribute('aria-pressed'),
    ).toBe('true')
    expect(
      within(popout()).getByTestId('remote-sort-name').getAttribute('aria-label'),
    ).toContain('降序')
    await waitFor(() => {
      expect(within(popout()).getByTestId('local-list').scrollTop).toBe(200)
    })
    await waitFor(() => {
      expect(within(popout()).getByTestId('remote-list').scrollTop).toBe(380)
    })
  })

  it('种子 localStorage：新 store 挂载即恢复路径/排序/滚动，不重新解析 homeDir', async () => {
    window.localStorage.setItem(
      POPOUT_VIEW_STORAGE_KEY,
      JSON.stringify({
        'popout:42': {
          localPath: `${HOME}/docs`,
          localSort: { key: 'mtime', direction: 'desc' },
          localScrollTop: 120,
          remotePath: '/home',
          remoteSort: { key: 'mtime', direction: 'asc' },
          remoteScrollTop: 80,
        },
      }),
    )

    render(<SftpPopout context={POPOUT_CONTEXT} />)
    await within(popout()).findByTestId('local-entry-notes.txt')
    await within(popout()).findByTestId('remote-entry-user')
    expect(homeMock).not.toHaveBeenCalled()
    expect(localBrowser(popout()).getAttribute('data-path')).toBe(`${HOME}/docs`)
    expect(remoteBrowser(popout()).getAttribute('data-path')).toBe('/home')
    expect(
      within(popout()).getByTestId('local-sort-mtime').getAttribute('aria-label'),
    ).toContain('降序')
    expect(
      within(popout()).getByTestId('remote-sort-mtime').getAttribute('aria-label'),
    ).toContain('升序')
    await waitFor(() => {
      expect(within(popout()).getByTestId('local-list').scrollTop).toBe(120)
    })
    await waitFor(() => {
      expect(within(popout()).getByTestId('remote-list').scrollTop).toBe(80)
    })
  })

  it('新 session 使用新 key：不继承旧 session 已持久化的上下文', async () => {
    window.localStorage.setItem(
      POPOUT_VIEW_STORAGE_KEY,
      JSON.stringify({
        'popout:42': {
          localPath: `${HOME}/other`,
          localSort: { key: 'mtime', direction: 'desc' },
          localScrollTop: 200,
          remotePath: '/home',
          remoteSort: { key: 'mtime', direction: 'desc' },
          remoteScrollTop: 300,
        },
      }),
    )

    render(<SftpPopout context={{ ...POPOUT_CONTEXT, sessionId: 43 }} />)
    await within(popout()).findByTestId('local-entry-docs')
    await expectLocalPath(popout(), HOME)
    await expectRemotePath(popout(), '/')
    expect(localBrowser(popout()).getAttribute('data-context-key')).toBe('popout:43')
    expect(
      within(popout()).getByTestId('local-sort-name').getAttribute('aria-pressed'),
    ).toBe('true')
    expect(
      within(popout()).getByTestId('remote-sort-name').getAttribute('aria-pressed'),
    ).toBe('true')
    expect(within(popout()).getByTestId('local-list').scrollTop).toBe(0)
    expect(within(popout()).getByTestId('remote-list').scrollTop).toBe(0)
    // 旧 key 的持久化记录保持原值，未被新 session 读取或覆盖。
    const persisted = JSON.parse(
      window.localStorage.getItem(POPOUT_VIEW_STORAGE_KEY) ?? '{}',
    ) as Record<string, { localPath?: string }>
    expect(persisted['popout:42']?.localPath).toBe(`${HOME}/other`)
  })
})

describe('LocalBrowser：路径/排序/滚动读写与目录错误重试', () => {
  it('优先恢复保存路径与排序/滚动；滚动与排序变化写回；换 contextKey 不带入旧值', async () => {
    updateSftpViewContext('scroll-a', {
      localPath: `${HOME}/docs`,
      localSort: { key: 'mtime', direction: 'desc' },
      localScrollTop: 120,
    })

    const first = render(<LocalBrowser sessionId={7} contextKey="scroll-a" />)
    await screen.findByTestId('local-entry-notes.txt')
    expect(homeMock).not.toHaveBeenCalled()
    expect(localBrowser().getAttribute('data-path')).toBe(`${HOME}/docs`)
    expect(screen.getByTestId('local-sort-mtime').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('local-sort-mtime').getAttribute('aria-label')).toContain('降序')
    const list = screen.getByTestId('local-list')
    await waitFor(() => expect(list.scrollTop).toBe(120))

    // 滚动与排序变化立即写回当前 contextKey。
    list.scrollTop = 55
    fireEvent.scroll(list)
    expect(getSftpViewContext('scroll-a').localScrollTop).toBe(55)
    fireEvent.click(screen.getByTestId('local-sort-mtime'))
    expect(getSftpViewContext('scroll-a').localSort).toEqual({
      key: 'mtime',
      direction: 'asc',
    })
    first.unmount()

    // 同 contextKey 重挂载：路径、排序、滚动恢复。
    const second = render(<LocalBrowser sessionId={7} contextKey="scroll-a" />)
    await screen.findByTestId('local-entry-notes.txt')
    expect(localBrowser().getAttribute('data-path')).toBe(`${HOME}/docs`)
    expect(screen.getByTestId('local-sort-mtime').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('local-sort-mtime').getAttribute('aria-label')).toContain('升序')
    await waitFor(() => expect(screen.getByTestId('local-list').scrollTop).toBe(55))
    second.unmount()

    // 新 contextKey：回落到 homeDir、名称升序、滚动 0。
    render(<LocalBrowser sessionId={8} contextKey="scroll-b" />)
    await screen.findByTestId('local-entry-docs')
    expect(localBrowser().getAttribute('data-path')).toBe(HOME)
    expect(screen.getByTestId('local-sort-name').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('local-sort-name').getAttribute('aria-label')).toContain('升序')
    expect(screen.getByTestId('local-list').scrollTop).toBe(0)
    expect(homeMock).toHaveBeenCalledTimes(1)
    // 旧上下文保持原值。
    expect(getSftpViewContext('scroll-a')).toMatchObject({
      localPath: `${HOME}/docs`,
      localScrollTop: 55,
      localSort: { key: 'mtime', direction: 'asc' },
    })
  })

  it('保存路径读取失败：保留上下文路径与错误态，重试成功后仍在该路径', async () => {
    updateSftpViewContext('err-local', { localPath: '/gone' })
    failures.set('local_list_dir:/gone', 'access denied')

    render(<LocalBrowser sessionId={7} contextKey="err-local" />)
    const errorBox = await screen.findByTestId('local-error')
    expect(localBrowser().getAttribute('data-path')).toBe('/gone')
    expect(errorBox.textContent).toContain('access denied')
    expect(homeMock).not.toHaveBeenCalled()
    expect(getSftpViewContext('err-local').localPath).toBe('/gone')

    fireEvent.click(within(errorBox).getByRole('button', { name: '重试' }))
    await screen.findByTestId('local-entry-recovered.txt')
    expect(localBrowser().getAttribute('data-path')).toBe('/gone')
    expect(getSftpViewContext('err-local').localPath).toBe('/gone')
    expect(invokeMock.mock.calls.filter(([command, args]) =>
      command === 'local_list_dir' && (args as { path?: string }).path === '/gone',
    )).toHaveLength(2)
  })
})

describe('RemoteBrowser：路径/排序/滚动读写与目录错误重试', () => {
  it('优先恢复保存远端路径与排序/滚动；变化写回；换 contextKey 不带入旧值', async () => {
    updateSftpViewContext('remote-a', {
      remotePath: '/home',
      remoteSort: { key: 'mtime', direction: 'desc' },
      remoteScrollTop: 80,
    })

    const first = render(<RemoteBrowser hostId="bm-1" sessionId={7} contextKey="remote-a" />)
    await screen.findByTestId('remote-entry-user')
    expect(remoteBrowser().getAttribute('data-path')).toBe('/home')
    expect(screen.getByTestId('remote-sort-mtime').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('remote-sort-mtime').getAttribute('aria-label')).toContain('降序')
    const list = screen.getByTestId('remote-list')
    await waitFor(() => expect(list.scrollTop).toBe(80))

    list.scrollTop = 42
    fireEvent.scroll(list)
    expect(getSftpViewContext('remote-a').remoteScrollTop).toBe(42)
    fireEvent.click(screen.getByTestId('remote-sort-mtime'))
    expect(getSftpViewContext('remote-a').remoteSort).toEqual({
      key: 'mtime',
      direction: 'asc',
    })
    first.unmount()

    // 同 contextKey 重挂载：路径、排序、滚动恢复。
    const second = render(<RemoteBrowser hostId="bm-1" sessionId={7} contextKey="remote-a" />)
    await screen.findByTestId('remote-entry-user')
    expect(remoteBrowser().getAttribute('data-path')).toBe('/home')
    expect(screen.getByTestId('remote-sort-mtime').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('remote-sort-mtime').getAttribute('aria-label')).toContain('升序')
    await waitFor(() => expect(screen.getByTestId('remote-list').scrollTop).toBe(42))
    second.unmount()

    // 新 contextKey：回落到 `/`、名称升序、滚动 0。
    render(<RemoteBrowser hostId="bm-1" sessionId={7} contextKey="remote-b" />)
    await screen.findByTestId('remote-entry-home')
    expect(remoteBrowser().getAttribute('data-path')).toBe('/')
    expect(screen.getByTestId('remote-sort-name').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('remote-sort-name').getAttribute('aria-label')).toContain('升序')
    expect(screen.getByTestId('remote-list').scrollTop).toBe(0)
    expect(getSftpViewContext('remote-a')).toMatchObject({
      remotePath: '/home',
      remoteScrollTop: 42,
      remoteSort: { key: 'mtime', direction: 'asc' },
    })
  })

  it('保存远端路径读取失败：保留上下文路径与错误态，重试成功后仍在该路径', async () => {
    updateSftpViewContext('err-remote', { remotePath: '/restricted' })
    failures.set('remote_list:/restricted', 'Permission denied')

    render(<RemoteBrowser hostId="bm-1" sessionId={7} contextKey="err-remote" />)
    const errorBox = await screen.findByTestId('remote-error')
    expect(remoteBrowser().getAttribute('data-path')).toBe('/restricted')
    expect(errorBox.textContent).toContain('无权读取此目录')
    expect(getSftpViewContext('err-remote').remotePath).toBe('/restricted')

    fireEvent.click(within(errorBox).getByRole('button', { name: '重试' }))
    await screen.findByTestId('remote-entry-home')
    expect(remoteBrowser().getAttribute('data-path')).toBe('/restricted')
    expect(getSftpViewContext('err-remote').remotePath).toBe('/restricted')
    expect(invokeMock.mock.calls.filter(([command, args]) =>
      command === 'remote_list' && (args as { path?: string }).path === '/restricted',
    )).toHaveLength(2)
  })
})

describe('导航写回', () => {
  it('本地/远端点击目录后立即写回当前 contextKey 的路径', async () => {
    render(
      <div>
        <LocalBrowser sessionId={7} contextKey="nav-write" />
        <RemoteBrowser hostId="bm-1" sessionId={7} contextKey="nav-write" />
      </div>,
    )
    await screen.findByTestId('local-entry-docs')
    await screen.findByTestId('remote-entry-home')

    fireEvent.click(screen.getByTestId('local-entry-docs'))
    fireEvent.click(screen.getByTestId('remote-entry-home'))
    await waitFor(() => {
      expect(getSftpViewContext('nav-write')).toMatchObject({
        localPath: `${HOME}/docs`,
        remotePath: '/home',
        localScrollTop: 0,
        remoteScrollTop: 0,
      })
    })
    // 导航后列表实际加载到新目录。
    await screen.findByTestId('local-entry-notes.txt')
    await screen.findByTestId('remote-entry-user')
  })
})
