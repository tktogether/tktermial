//! M2b TunnelPanel 与 SftpPanel 集成测试：
//! 4 种状态、IPv6 `[::1]:port`、remote port 0 服务器分配端口、`effectiveHost`、
//! 活跃连接数、脱敏错误、重启/停止 IPC 与在途禁用、空态/本机/断开态、
//! 折叠态无可见“文件”文本且保留 `展开文件栏`/`收起文件栏`、`Ctrl+Shift+U` 与 Esc。

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import TunnelPanel from '../TunnelPanel'
import SftpPanel from '../../sftp/SftpPanel'
import { useTunnelStore } from '../store'
import type { TunnelStatusSnapshot } from '../types'
import { useWorkspace, type PaneInit } from '../../../stores/workspace'
import { failureForCode } from '../../terminal/session'
import '../../../i18n'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))
vi.mock('@tauri-apps/api/path', () => ({
  homeDir: vi.fn().mockResolvedValue('/home/user'),
  downloadDir: vi.fn().mockResolvedValue('/home/user/Downloads'),
}))

const invokeMock = vi.mocked(invoke)

const SSH_KIND: PaneInit['kind'] = { Ssh: { bookmark_id: 'bm-1' } }
const LOCAL_KIND: PaneInit['kind'] = { Local: { shell: 'powershell' } }

function snap(overrides: Partial<TunnelStatusSnapshot> = {}): TunnelStatusSnapshot {
  return {
    sessionId: 101,
    revision: 1,
    ruleId: 'r-1',
    kind: 'local',
    state: 'listening',
    bindHost: '127.0.0.1',
    bindPort: 8080,
    effectiveHost: '127.0.0.1',
    effectivePort: 8080,
    targetHost: '10.0.0.2',
    targetPort: 80,
    enabled: true,
    activeConnections: 2,
    errorCode: null,
    errorMessage: null,
    ...overrides,
  }
}

describe('TunnelPanel', () => {
  beforeEach(() => {
    invokeMock.mockReset()
    useTunnelStore.getState().resetAll()
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'tunnel_list') return []
      return undefined
    })
  })

  afterEach(() => {
    cleanup()
  })

  it('渲染全部 4 种状态、IPv6 方括号、remote port 0 服务器分配端口、连接数与脱敏错误且无“书签”', async () => {
    const snapshots: TunnelStatusSnapshot[] = [
      snap({
        ruleId: 'r-local-v6',
        kind: 'local',
        state: 'listening',
        bindHost: 'localhost',
        bindPort: 8080,
        effectiveHost: '::1',
        effectivePort: 8080,
        targetHost: '10.0.0.2',
        targetPort: 80,
        activeConnections: 3,
      }),
      snap({
        ruleId: 'r-remote-0',
        kind: 'remote',
        state: 'connecting',
        bindHost: '127.0.0.1',
        bindPort: 0,
        effectiveHost: '127.0.0.1',
        effectivePort: 45123,
        targetHost: '127.0.0.1',
        targetPort: 3000,
        activeConnections: 0,
      }),
      snap({
        ruleId: 'r-dyn-fail',
        kind: 'dynamic',
        state: 'failed',
        bindHost: '127.0.0.1',
        bindPort: 1080,
        effectiveHost: null,
        effectivePort: null,
        targetHost: '',
        targetPort: 0,
        activeConnections: 0,
        errorCode: 'address_in_use',
        errorMessage: '绑定地址与端口已被占用',
      }),
      snap({
        ruleId: 'r-stopped',
        kind: 'local',
        state: 'stopped',
        bindHost: '127.0.0.1',
        bindPort: 9090,
        effectiveHost: null,
        effectivePort: null,
        targetHost: '10.0.0.3',
        targetPort: 5432,
        activeConnections: 0,
      }),
    ]
    useTunnelStore.getState().applyList(101, snapshots)
    invokeMock.mockResolvedValueOnce(snapshots)

    const { container } = render(<TunnelPanel sessionId={101} phase="ready" />)
    expect(screen.getByText('修改规则请编辑主机，下次重连生效')).toBeTruthy()
    expect(screen.getByRole('list', { name: '端口转发规则列表' })).toBeTruthy()

    const localItem = screen.getByTestId('tunnel-item-r-local-v6')
    expect(within(localItem).getByText('本地')).toBeTruthy()
    expect(within(localItem).getByText('监听中')).toBeTruthy()
    expect(within(localItem).getByText('[::1]:8080')).toBeTruthy()
    expect(within(localItem).getByText('→ 10.0.0.2:80')).toBeTruthy()
    expect(within(localItem).getByText('连接 3')).toBeTruthy()

    const remoteItem = screen.getByTestId('tunnel-item-r-remote-0')
    expect(within(remoteItem).getByText('远程')).toBeTruthy()
    expect(within(remoteItem).getByText('连接中')).toBeTruthy()
    expect(within(remoteItem).getByText('127.0.0.1:45123')).toBeTruthy()
    expect(within(remoteItem).getByText('服务器分配')).toBeTruthy()

    const failItem = screen.getByTestId('tunnel-item-r-dyn-fail')
    expect(within(failItem).getByText('动态 SOCKS5')).toBeTruthy()
    expect(within(failItem).getByText('失败')).toBeTruthy()
    expect(within(failItem).getByText('SOCKS5 无认证 CONNECT')).toBeTruthy()
    expect(within(failItem).getByText('绑定地址与端口已被占用')).toBeTruthy()

    const stoppedItem = screen.getByTestId('tunnel-item-r-stopped')
    expect(within(stoppedItem).getByText('已停止')).toBeTruthy()
    expect(within(stoppedItem).getByRole('button', { name: '停止' }).hasAttribute('disabled')).toBe(
      true,
    )

    expect(container.textContent).not.toContain('书签')
  })

  it('重启/停止按钮调用 IPC，在途禁用防重入，失败显示 role=alert', async () => {
    useTunnelStore.getState().applySnapshot(snap({ ruleId: 'r-1', state: 'listening' }))
    let resolveRestart: (() => void) | undefined
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'tunnel_list') return [snap({ ruleId: 'r-1', state: 'listening' })]
      if (cmd === 'tunnel_restart') {
        return new Promise<void>((resolve) => {
          resolveRestart = resolve
        })
      }
      if (cmd === 'tunnel_stop') {
        throw new Error('stop failed')
      }
      return undefined
    })

    render(<TunnelPanel sessionId={101} phase="ready" />)
    const item = screen.getByTestId('tunnel-item-r-1')
    const restartBtn = within(item).getByRole('button', { name: '重启' })
    const stopBtn = within(item).getByRole('button', { name: '停止' })

    fireEvent.click(restartBtn)
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('tunnel_restart', {
        sessionId: 101,
        ruleId: 'r-1',
      }),
    )
    expect(restartBtn.getAttribute('aria-busy')).toBe('true')
    expect(stopBtn.hasAttribute('disabled')).toBe(true)

    await act(async () => {
      resolveRestart?.()
    })
    await waitFor(() => expect(restartBtn.hasAttribute('disabled')).toBe(false))

    fireEvent.click(stopBtn)
    expect(await screen.findByTestId('tunnel-action-error')).toBeTruthy()
    expect(invokeMock).toHaveBeenCalledWith('tunnel_stop', { sessionId: 101, ruleId: 'r-1' })
  })

  it('空态 / 本机态 / 断开态提示清晰且不展示陈旧监听规则', async () => {
    const { rerender } = render(<TunnelPanel sessionId={101} phase="ready" />)
    expect(await screen.findByTestId('tunnel-panel-empty')).toBeTruthy()

    rerender(<TunnelPanel sessionId={101} phase="local" />)
    expect(screen.getByTestId('tunnel-panel-disabled')).toBeTruthy()

    useTunnelStore.getState().applySnapshot(snap({ sessionId: 101, state: 'listening' }))
    const onClosePane = vi.fn()
    rerender(<TunnelPanel sessionId={101} phase="disconnected" onClosePane={onClosePane} />)
    expect(screen.getByTestId('tunnel-panel-disconnected')).toBeTruthy()
    expect(screen.queryByText('监听中')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '关闭分屏' }))
    expect(onClosePane).toHaveBeenCalledTimes(1)
  })

  it('Important #2：loadError 存在时不渲染矛盾的空态文案', async () => {
    invokeMock.mockRejectedValueOnce(new Error('network boom'))
    render(<TunnelPanel sessionId={101} phase="ready" />)
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(screen.getByText(/network boom/)).toBeTruthy()
    expect(screen.queryByTestId('tunnel-panel-empty')).toBeNull()
  })

  it('Important #4：A 的 restart 在途时切到 B，A 返回/失败不污染 B 的错误、提示或 busy 状态', async () => {
    useTunnelStore.getState().applySnapshot(snap({ sessionId: 101, ruleId: 'r-a', state: 'listening' }))
    useTunnelStore.getState().applySnapshot(snap({ sessionId: 202, ruleId: 'r-b', state: 'listening' }))

    let rejectRestartA: ((err: Error) => void) | undefined
    invokeMock.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === 'tunnel_list') {
        const sid = (args as { sessionId: number }).sessionId
        return [
          snap({
            sessionId: sid,
            ruleId: sid === 101 ? 'r-a' : 'r-b',
            state: 'listening',
          }),
        ]
      }
      if (cmd === 'tunnel_restart') {
        return new Promise<void>((_resolve, reject) => {
          rejectRestartA = reject
        })
      }
      return undefined
    })

    const { rerender } = render(<TunnelPanel sessionId={101} phase="ready" />)
    const btnA = within(screen.getByTestId('tunnel-item-r-a')).getByRole('button', { name: '重启' })
    fireEvent.click(btnA)
    await waitFor(() => expect(btnA.getAttribute('aria-busy')).toBe('true'))

    // 切换到会话 202
    rerender(<TunnelPanel sessionId={202} phase="ready" />)
    const btnB = within(screen.getByTestId('tunnel-item-r-b')).getByRole('button', { name: '重启' })
    expect(btnB.hasAttribute('disabled')).toBe(false)

    // 会话 A 的 restart 此时失败，不得污染 B 的 UI
    await act(async () => {
      rejectRestartA?.(new Error('late A failure'))
    })
    expect(screen.queryByTestId('tunnel-action-error')).toBeNull()
    expect(btnB.hasAttribute('disabled')).toBe(false)
  })

  it('Minor #2：远程 bindPort=0 且 effectivePort=null 显示“待服务器分配”而非 :0', async () => {
    const pendingRemote = snap({
      ruleId: 'r-rem-pending',
      kind: 'remote',
      state: 'connecting',
      bindHost: '::1',
      bindPort: 0,
      effectiveHost: null,
      effectivePort: null,
      targetHost: '127.0.0.1',
      targetPort: 3000,
    })
    useTunnelStore.getState().applySnapshot(pendingRemote)
    invokeMock.mockResolvedValueOnce([pendingRemote])

    render(<TunnelPanel sessionId={101} phase="ready" />)
    const item = screen.getByTestId('tunnel-item-r-rem-pending')
    expect(within(item).getByText('[::1]')).toBeTruthy()
    expect(within(item).getByText('待服务器分配')).toBeTruthy()
    expect(within(item).queryByText('[::1]:0')).toBeNull()
  })
})

describe('SftpPanel 隧道集成（兼容既有折叠断言 + Ctrl+Shift+U + Esc）', () => {
  beforeEach(() => {
    invokeMock.mockReset()
    useTunnelStore.getState().resetAll()
    useWorkspace.setState({ tabs: [], activeTabId: null })
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'tunnel_list') return []
      if (cmd === 'remote_list') return []
      return undefined
    })
  })

  afterEach(() => {
    cleanup()
  })

  it('折叠态无可见“文件”文本且保留展开文件栏；显示失败徽标；Ctrl+Shift+U 切换并支持 Esc 折叠', () => {
    const { tabId, paneId } = useWorkspace.getState().openTab({
      title: 'web-01',
      hostPort: '10.0.0.1:22',
      authLabel: '密码',
      kind: SSH_KIND,
      bookmarkId: 'bm-1',
    })
    useWorkspace.getState().setPaneSession(tabId, paneId, '101')
    useTunnelStore.getState().applySnapshot(snap({ sessionId: 101, state: 'failed', errorCode: 'bind_failed' }))

    render(<SftpPanel tabId={tabId} activePaneId={paneId} />)

    expect(screen.queryByText('文件')).toBeNull()
    expect(screen.getByRole('button', { name: '展开文件栏' })).toBeTruthy()
    expect(screen.getByTestId('tunnel-rail-badge').textContent).toBe('1')

    // Alt 组合键不接管
    fireEvent.keyDown(window, { key: 'u', ctrlKey: true, shiftKey: true, altKey: true })
    expect(screen.getByTestId('sftp-panel').getAttribute('data-open')).toBe('0')

    // Ctrl+Shift+U 直接展开到隧道视图
    fireEvent.keyDown(window, { key: 'u', ctrlKey: true, shiftKey: true })
    expect(screen.getByTestId('sftp-panel').getAttribute('data-open')).toBe('1')
    expect(screen.getByRole('tab', { name: /隧道/ }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByTestId('tunnel-panel')).toBeTruthy()

    // Esc（焦点在隧道面板内）折叠面板
    const collapseBtn = screen.getByRole('button', { name: '收起隧道栏' })
    collapseBtn.focus()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.getByTestId('sftp-panel').getAttribute('data-open')).toBe('0')

    // 切到本地会话时隐藏隧道窄条入口与选项卡
    const local = useWorkspace.getState().openTab({
      title: '本机',
      hostPort: 'powershell',
      authLabel: '—',
      kind: LOCAL_KIND,
      bookmarkId: null,
    })
    cleanup()
    render(<SftpPanel tabId={local.tabId} activePaneId={local.paneId} />)
    expect(screen.queryByTestId('tunnel-panel-rail-btn')).toBeNull()
    fireEvent.keyDown(window, { key: 'u', ctrlKey: true, shiftKey: true })
    expect(screen.getByTestId('sftp-panel').getAttribute('data-open')).toBe('0')
  })

  it('SSH 断开态下折叠徽标清零，展开隧道视图显示断开态', () => {
    const { tabId, paneId } = useWorkspace.getState().openTab({
      title: 'web-01',
      hostPort: '10.0.0.1:22',
      authLabel: '密码',
      kind: SSH_KIND,
      bookmarkId: 'bm-1',
    })
    useWorkspace.getState().setPaneSession(tabId, paneId, '101')
    useTunnelStore.getState().applySnapshot(snap({ sessionId: 101, state: 'failed', errorCode: 'bind_failed' }))
    useWorkspace
      .getState()
      .setPaneDisconnected(tabId, paneId, failureForCode('remote_channel_closed', 'closed'))

    render(<SftpPanel tabId={tabId} activePaneId={paneId} />)
    expect(screen.queryByTestId('tunnel-rail-badge')).toBeNull()
    fireEvent.click(screen.getByTestId('tunnel-panel-rail-btn'))
    expect(screen.getByTestId('tunnel-panel-disconnected')).toBeTruthy()
  })

  it('Important #6：文件/隧道 tablist 支持 ArrowLeft/ArrowRight/Home/End 焦点移动与 aria-controls/tabpanel 关联', () => {
    const { tabId, paneId } = useWorkspace.getState().openTab({
      title: 'web-01',
      hostPort: '10.0.0.1:22',
      authLabel: '密码',
      kind: SSH_KIND,
      bookmarkId: 'bm-1',
    })
    useWorkspace.getState().setPaneSession(tabId, paneId, '101')

    render(<SftpPanel tabId={tabId} activePaneId={paneId} />)
    fireEvent.click(screen.getByRole('button', { name: '展开文件栏' }))

    const tablist = screen.getByRole('tablist', { name: '右侧栏视图' })
    const filesTab = screen.getByRole('tab', { name: '文件' })
    const tunnelsTab = screen.getByRole('tab', { name: '隧道' })
    const monitorTab = screen.getByRole('tab', { name: '监控' })

    expect(filesTab.getAttribute('aria-selected')).toBe('true')
    const filesPanelId = filesTab.getAttribute('aria-controls')
    expect(filesPanelId).toBeTruthy()
    const filesPanel = screen.getByRole('tabpanel')
    expect(filesPanel.id).toBe(filesPanelId)
    expect(filesPanel.getAttribute('aria-labelledby')).toBe(filesTab.id)

    filesTab.focus()
    fireEvent.keyDown(tablist, { key: 'ArrowRight' })
    expect(tunnelsTab.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(tunnelsTab)
    const tunnelsPanelId = tunnelsTab.getAttribute('aria-controls')
    expect(tunnelsPanelId).toBeTruthy()
    const tunnelsPanel = screen.getByRole('tabpanel')
    expect(tunnelsPanel.id).toBe(tunnelsPanelId)
    expect(tunnelsPanel.getAttribute('aria-labelledby')).toBe(tunnelsTab.id)

    fireEvent.keyDown(tablist, { key: 'ArrowRight' })
    expect(monitorTab.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(monitorTab)

    fireEvent.keyDown(tablist, { key: 'ArrowLeft' })
    expect(tunnelsTab.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(tunnelsTab)

    fireEvent.keyDown(tablist, { key: 'ArrowLeft' })
    expect(filesTab.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(filesTab)

    fireEvent.keyDown(tablist, { key: 'End' })
    expect(monitorTab.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(monitorTab)

    fireEvent.keyDown(tablist, { key: 'Home' })
    expect(filesTab.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(filesTab)
  })
})
