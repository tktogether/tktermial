//! 页签 App 级测试共用桩（文件名不含 .test，不单独执行）：
//! 真实 App + 隔离 IPC；页签经 workspace store 种子化（已建立 SSH 会话）。

import { render, screen } from '@testing-library/react'
import type { Mock } from 'vitest'
import App from '../../../App'
import { useWorkspace } from '../../../stores/workspace'

export interface SeededTab {
  tabId: string
  paneId: string
}

export function installBackend(invokeMock: Mock): void {
  invokeMock.mockImplementation(async (command: string) => {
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
      case 'session_open':
        return 7
      default:
        return undefined
    }
  })
}

/** 种子化已建立会话的 SSH 页签，并激活第一个。sessionId = 101+。 */
export function seedTabs(titles: string[]): SeededTab[] {
  useWorkspace.setState({ tabs: [], activeTabId: null })
  const created = titles.map((title, index) => {
    const { tabId, paneId } = useWorkspace.getState().openTab({
      title,
      hostPort: '10.0.0.1:22',
      authLabel: '口令',
      bookmarkId: null,
      kind: { Ssh: { bookmark_id: 'bm-1' } },
    })
    useWorkspace.getState().setPaneSession(tabId, paneId, String(101 + index))
    return { tabId, paneId }
  })
  useWorkspace.getState().activateTab(created[0].tabId)
  return created
}

export function tabIds(): string[] {
  return useWorkspace.getState().tabs.map((tab) => tab.id)
}

/** 等待 App 解锁并渲染页签行。 */
export async function renderApp(): Promise<void> {
  render(<App />)
  await screen.findAllByRole('tab')
}

/** 0 页签场景：等待 App 解锁并渲染台账筛选框。 */
export async function renderAppEmpty(): Promise<void> {
  render(<App />)
  await screen.findByLabelText('键入以筛选（名称/主机）· Esc 清除')
}
