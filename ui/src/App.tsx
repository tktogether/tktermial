//! 应用壳（Task 11 接管 + Task 12 页签化）：凭证口令覆盖层 → 主布局
//! （文件头 / 编号目录 / 会话页签 / 主区（台账或分屏终端）/ 图签栏）。
//!
//! - 两态规则（design-spec §3）：无页签 = 台账表为唯一主角，图签=选中行填充，
//!   状态格"未校验"，动作位 [接通↵]；有页签 = 页签行出现、主区=终端
//!   （SplitPane 常驻挂载全部页签），图签=活动 pane 字段。
//! - 台账键盘动线（§7.1/§11）：筛选框 ↑/↓ 在筛选结果中移动选中行（图签
//!   随选中填充）、Enter 接通选中行、Esc 清除筛选。
//! - 图签失败态落位（§7.4）：状态格只放短词，完整原因写备注格（与断线态
//!   同构）。
//! - 连接流：目录/台账选中 → 接通（Enter 同效）→ workspace.openTab +
//!   session_open → setPaneSession 落位；新开 = 同书签另开页签；重连/重试 =
//!   原 pane 原位换绑。断线横幅展示原因；TerminalView 不传 kind（横幅不内置
//!   重连，避免上层会话 id 失同步），重连经图签动作位。
//! - 竞态守卫（T10 minor③/T11 模式）：App 层按 pane 自增代际丢弃在途 open
//!   的晚到 resolve——pane 已关闭/被取代时，晚到的 sessionId 立即 close 回收。
//! - 快捷键（T12）：Ctrl/Cmd+T 新建页签（本机 shell）、Ctrl+W 关闭页签、
//!   Ctrl/Cmd+\ 分屏（主区纵向二分）；输入框聚焦时仍生效，覆盖层打开时
//!   不接管（表单优先）。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { KeyRound, Moon, Plus, Settings, Sun, Trash2 } from 'lucide-react'
import BookmarkTree from './features/connections/BookmarkTree'
import ConnectionForm, { type BookmarkFormInput } from './features/connections/ConnectionForm'
import CredentialForm from './features/connections/CredentialForm'
import type { CredentialFormInput } from './features/connections/ConnectionForm'
import LedgerTable, { type LedgerStatus } from './features/connections/LedgerTable'
import ConfirmDialog from './components/ConfirmDialog'
import OverlayBackdrop from './components/OverlayBackdrop'
import {
  addCredential,
  computeNumbers,
  deleteBookmark as apiDeleteBookmark,
  deleteCredential,
  deleteGroup as apiDeleteGroup,
  listBookmarks,
  listCredentials,
  listGroups,
  reparentChildrenOnDelete,
  upsertBookmark,
  upsertGroup,
  type Bookmark,
  type CredentialSummary,
  type Group,
} from './features/connections/store'
import TitleBlock, { type TitlePhase } from './features/titleblock/TitleBlock'
import TabBar from './features/tabs/TabBar'
import SplitPane from './features/tabs/SplitPane'
import { closeSession, openSession, type SessionKind } from './features/terminal/session'
import { useWorkspace, type PaneInit } from './stores/workspace'
import VaultOverlay from './features/vault/VaultOverlay'
import { createVault, fetchVaultStatus, unlockVault, type VaultStatus } from './features/vault/vault'
import { ThemeProvider } from './theme/ThemeProvider'
import { useTheme } from './theme/theme-utils'

/** 覆盖层路由。 */
type Overlay =
  | { type: 'newBookmark'; groupId: string | null }
  | { type: 'editBookmark'; bookmark: Bookmark }
  | { type: 'newGroup'; parentId: string | null }
  | { type: 'credentials' }
  | { type: 'newCredential' }

/** Tauri 命令错误规整为文案（AppError 序列化字符串 / Error / 其他）。 */
function describeError(error: unknown): string {
  return typeof error === 'string' ? error : error instanceof Error ? error.message : String(error)
}

function App() {
  // 主题 Provider 包裹全应用（含解锁前的 vault 覆盖层）：暗色默认，
  // 状态持久化（tk-theme），切换零动效（design-spec §4/§8）。
  return (
    <ThemeProvider>
      <AppShell />
    </ThemeProvider>
  )
}

function AppShell() {
  const { t } = useTranslation()
  const { theme, setTheme } = useTheme()
  const [vaultStatus, setVaultStatus] = useState<'loading' | VaultStatus>('loading')
  const [groups, setGroups] = useState<Group[]>([])
  const [bookmarks, setBookmarks] = useState<Bookmark[]>([])
  const [credentials, setCredentials] = useState<CredentialSummary[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [overlay, setOverlay] = useState<Overlay | null>(null)
  // 待确认删除的凭证（polish #3，UI 层状态）：确认后执行 removeCredential。
  const [pendingCredential, setPendingCredential] = useState<CredentialSummary | null>(null)
  // workspace 页签状态（store 记账，App 簿记会话生命周期）。
  const tabs = useWorkspace((s) => s.tabs)
  const activeTabId = useWorkspace((s) => s.activeTabId)
  // 在途 open 的代际守卫（按 pane 计）：pane 已关闭/被取代时晚到 resolve 回收。
  const openGenRef = useRef(new Map<string, number>())
  const [headerDate] = useState(() => new Date().toLocaleDateString('zh-CN'))

  // —— 数据装载（解锁后） ——

  const refresh = useCallback(async (): Promise<void> => {
    const [nextBookmarks, nextGroups, nextCredentials] = await Promise.all([
      listBookmarks(),
      listGroups(),
      listCredentials(),
    ])
    setBookmarks(nextBookmarks)
    setGroups(nextGroups)
    setCredentials(nextCredentials)
  }, [])

  useEffect(() => {
    void fetchVaultStatus()
      .then(setVaultStatus)
      .catch(() => setVaultStatus('locked'))
  }, [])

  useEffect(() => {
    if (vaultStatus === 'unlocked') void refresh().catch(() => {})
  }, [vaultStatus, refresh])

  // —— 会话流（App 层统一簿记会话 id；workspace store 只记账状态） ——

  const paneExists = useCallback((paneId: string): boolean => {
    return useWorkspace
      .getState()
      .tabs.some((tab) => tab.panes.some((p) => p.id === paneId))
  }, [])

  /** 为 pane 发起 session_open：代际守卫丢弃晚到 resolve（T10 minor③/T11
   * 模式）——pane 已被关闭时晚到的 sessionId 立即 close 回收。 */
  const beginOpen = useCallback(
    (tabId: string, paneId: string, kind: SessionKind): void => {
      const gen = (openGenRef.current.get(paneId) ?? 0) + 1
      openGenRef.current.set(paneId, gen)
      void openSession(kind)
        .then((id) => {
          if (openGenRef.current.get(paneId) !== gen || !paneExists(paneId)) {
            void closeSession(id).catch(() => {})
            return
          }
          useWorkspace.getState().setPaneSession(tabId, paneId, id)
        })
        .catch((error: unknown) => {
          if (openGenRef.current.get(paneId) !== gen || !paneExists(paneId)) return
          useWorkspace.getState().setPaneFailed(tabId, paneId, describeError(error))
        })
    },
    [paneExists],
  )

  /** 接通/新开统一入口：新建页签（协商中）→ session_open → 落位。 */
  const openConnection = useCallback(
    (target: PaneInit): void => {
      const { tabId, paneId } = useWorkspace.getState().openTab(target)
      beginOpen(tabId, paneId, target.kind)
    },
    [beginOpen],
  )

  /** 本地终端入口：目录附录区"本机"（§3）与 Ctrl+T 新建页签。 */
  const openLocal = useCallback((): void => {
    const isWindows = navigator.userAgent.includes('Windows')
    const shell = isWindows ? 'powershell' : null
    openConnection({
      kind: { Local: { shell } },
      bookmarkId: null,
      title: t('tree.local'),
      hostPort: shell ?? t('session.localHost'),
      authLabel: t('ledger.authNone'),
    })
  }, [openConnection, t])

  const connectBookmark = useCallback(
    (bookmark: Bookmark): void => {
      const kindLabel =
        bookmark.credential_id !== null
          ? credentials.find((c) => c.id === bookmark.credential_id)?.kind
          : undefined
      openConnection({
        kind: { Ssh: { bookmark_id: bookmark.id } },
        bookmarkId: bookmark.id,
        title: bookmark.name,
        hostPort: `${bookmark.host}:${bookmark.port}`,
        authLabel:
          kindLabel === 'password'
            ? t('ledger.authPassword')
            : kindLabel === 'key'
              ? t('ledger.authKey')
              : t('ledger.authNone'),
      })
    },
    [credentials, openConnection, t],
  )

  /** 重连/重试：原 pane 原位换绑（页签保留，TerminalView 以新 sessionId 重绑）。 */
  const reconnectPane = useCallback(
    (tabId: string, paneId: string): void => {
      const pane = useWorkspace
        .getState()
        .tabs.find((tab) => tab.id === tabId)
        ?.panes.find((p) => p.id === paneId)
      if (pane === undefined) return
      useWorkspace.getState().setPaneNegotiating(tabId, paneId)
      beginOpen(tabId, paneId, pane.kind)
    },
    [beginOpen],
  )

  /** 分屏（§3 主区纵向二分）：新 pane 继承活动 pane 元数据并独立开会话。 */
  const splitActive = useCallback((): void => {
    const state = useWorkspace.getState()
    const tab = state.tabs.find((t) => t.id === state.activeTabId)
    if (tab === undefined) return
    const source = tab.panes.find((p) => p.id === tab.activePaneId)
    if (source === undefined) return
    const paneId = state.split(tab.id, 'vertical')
    if (paneId !== null) beginOpen(tab.id, paneId, source.kind)
  }, [beginOpen])

  // 卸载：终止在途连接并关闭全部存活会话（StrictMode 双挂载下首挂载无会话）。
  useEffect(
    () => () => {
      // 清空代际表：在途 open 的晚到 resolve 一律走回收分支。
      openGenRef.current.clear()
      for (const tab of useWorkspace.getState().tabs) {
        for (const pane of tab.panes) {
          if (pane.sessionId !== null) void closeSession(pane.sessionId).catch(() => {})
        }
      }
    },
    [],
  )

  /** 关闭页签（页签 X / Ctrl+W）：store 出账 sessionId，App 统一 closeSession。 */
  const handleCloseTab = useCallback((tabId: string): void => {
    const tab = useWorkspace.getState().tabs.find((t) => t.id === tabId)
    const sessionIds = useWorkspace.getState().closeTab(tabId)
    if (tab !== undefined) {
      for (const pane of tab.panes) openGenRef.current.delete(pane.id)
    }
    for (const id of sessionIds) void closeSession(id).catch(() => {})
  }, [])

  /** 关闭分屏 pane：另一 pane 的会话不受影响。 */
  const handleClosePane = useCallback((tabId: string, paneId: string): void => {
    const sessionId = useWorkspace.getState().closePane(tabId, paneId)
    openGenRef.current.delete(paneId)
    if (sessionId !== null) void closeSession(sessionId).catch(() => {})
  }, [])

  /** pane 会话退出（session://closed）：established → 断开（页签状态点熄灭）；
   * 其余状态忽略（重连窗口期旧会话的 closed 不回退新流程）。 */
  const handleSessionClosed = useCallback((tabId: string, paneId: string, reason: string): void => {
    const pane = useWorkspace
      .getState()
      .tabs.find((tab) => tab.id === tabId)
      ?.panes.find((p) => p.id === paneId)
    if (pane !== undefined && pane.status === 'established') {
      useWorkspace.getState().setPaneDisconnected(tabId, paneId, reason)
    }
  }, [])

  // —— 图签两态推导（§3：无页签=选中行；有页签=活动 pane） ——

  const selected = useMemo(
    () => bookmarks.find((b) => b.id === selectedId) ?? null,
    [bookmarks, selectedId],
  )

  // 目录/台账共用编号推导；台账认证列 = 凭证类别名（不含秘密）。
  const numbers = useMemo(() => computeNumbers(groups, bookmarks), [groups, bookmarks])
  const authLabels = useMemo(() => {
    const map = new Map<string, string>()
    for (const c of credentials) {
      map.set(c.id, c.kind === 'password' ? t('ledger.authPassword') : t('ledger.authKey'))
    }
    return map
  }, [credentials, t])

  const authLabelOf = useCallback(
    (bookmark: Bookmark): string => {
      if (bookmark.credential_id === null) return t('ledger.authNone')
      const kind = credentials.find((c) => c.id === bookmark.credential_id)?.kind
      if (kind === 'password') return t('ledger.authPassword')
      if (kind === 'key') return t('ledger.authKey')
      return t('ledger.authNone')
    },
    [credentials, t],
  )

  const activeTab = useMemo(
    () => tabs.find((tab) => tab.id === activeTabId) ?? null,
    [activeTabId, tabs],
  )
  const activePane = useMemo(
    () => activeTab?.panes.find((p) => p.id === activeTab.activePaneId) ?? null,
    [activeTab],
  )

  // 图签字段填充（§3 两态；fix wave B3）：失败态与断线态同构——状态格只放
  // 短词（"失败"/"断开"），完整原因写备注格（验收截图 03 旧形态"失败 · 长
  // 原因"挤在状态格截断，对齐 05 屏的正确落位）。
  const titleFields =
    activePane !== null
      ? {
          name: activePane.title,
          hostPort: activePane.hostPort,
          authLabel: activePane.authLabel,
          fingerprint: '—',
          lastSession:
            activePane.startedAt !== null
              ? new Date(activePane.startedAt).toLocaleTimeString('zh-CN', { hour12: false })
              : '—',
          note:
            activePane.status === 'failed' || activePane.status === 'disconnected'
              ? (activePane.reason ?? '—')
              : '—',
        }
      : selected !== null
        ? {
            name: selected.name,
            hostPort: `${selected.host}:${selected.port}`,
            authLabel: authLabelOf(selected),
            fingerprint: '—',
            lastSession: '—',
            note: '—',
          }
        : {
            name: '—',
            hostPort: '—',
            authLabel: '—',
            fingerprint: '—',
            lastSession: '—',
            note: '—',
          }

  const titlePhase: TitlePhase = activePane !== null ? activePane.status : 'unverified'
  const titleStatusText =
    activePane !== null && activePane.status === 'established' && activePane.startedAt !== null
      ? `${t('titleblock.statusEstablished')} + ${new Date(activePane.startedAt).toLocaleTimeString('zh-CN', { hour12: false })}`
      : undefined

  /** 图签动作位（§7.3）与 Enter 同效的唯一实现：
   * 未连接=[接通选中行] 协商中=禁用 已建立=[新开] 失败/断开=[重连/重试原 pane]。 */
  const runTitleAction = useCallback((): void => {
    if (activePane !== null && activeTab !== null) {
      if (activePane.status === 'established') {
        // 新开：同书签另开会话（新页签）；本地会话无书签，动作位禁用。
        const bookmark =
          activePane.bookmarkId !== null
            ? bookmarks.find((b) => b.id === activePane.bookmarkId)
            : undefined
        if (bookmark !== undefined) connectBookmark(bookmark)
        return
      }
      if (activePane.status === 'disconnected' || activePane.status === 'failed') {
        reconnectPane(activeTab.id, activePane.id)
        return
      }
      return // 协商中：禁用
    }
    if (selected !== null) connectBookmark(selected) // 未连接：接通选中行
  }, [activePane, activeTab, bookmarks, connectBookmark, reconnectPane, selected])

  // 台账状态列：页签接管后台账仅在无任何会话（无页签）时可见，此时无在线
  // 状态可标——保留 prop 以维持台账组件契约。
  const statusByBookmark = useMemo(() => new Map<string, LedgerStatus>(), [])

  // —— 书签/分组/凭证操作 ——

  const saveBookmark = useCallback(
    async (input: BookmarkFormInput): Promise<void> => {
      let credentialId: string | null = null
      if (input.auth.type === 'existing') {
        credentialId = input.auth.credentialId
      } else if (input.auth.type === 'password') {
        credentialId = await addCredential({
          name: `${input.name} ${t('credentials.autoSuffix')}`,
          kind: { Password: { secret: input.auth.secret } },
        })
      } else if (input.auth.type === 'key') {
        credentialId = await addCredential({
          name: `${input.name} ${t('credentials.autoSuffix')}`,
          kind: {
            Key: {
              pem: input.auth.pem,
              ...(input.auth.passphrase !== undefined ? { passphrase: input.auth.passphrase } : {}),
            },
          },
        })
      }
      await upsertBookmark({
        id: input.id,
        name: input.name,
        group_id: input.groupId,
        host: input.host,
        port: input.port,
        username: input.username,
        credential_id: credentialId,
        color: null,
      })
      setOverlay(null)
      await refresh()
    },
    [refresh, t],
  )

  const saveGroup = useCallback(
    async (name: string, parentId: string | null): Promise<void> => {
      await upsertGroup({ id: crypto.randomUUID(), name, parent_id: parentId })
      setOverlay(null)
      await refresh()
    },
    [refresh],
  )

  const removeBookmark = useCallback(
    async (bookmark: Bookmark): Promise<void> => {
      await apiDeleteBookmark(bookmark.id)
      setSelectedId((prev) => (prev === bookmark.id ? null : prev))
      await refresh()
    },
    [refresh],
  )

  const removeGroup = useCallback(
    async (group: Group): Promise<void> => {
      // 评审修复 #1：core 只置空本组书签 group_id，不处理子分组 parent_id——
      // 删除前先把直接子分组升级为根分组并逐个回写，保证整棵子树保持可达。
      const promoted = reparentChildrenOnDelete(groups, group.id)
      for (const child of promoted) {
        await upsertGroup(child)
      }
      await apiDeleteGroup(group.id)
      await refresh()
    },
    [groups, refresh],
  )

  const removeCredential = useCallback(
    async (credential: CredentialSummary): Promise<void> => {
      await deleteCredential(credential.id)
      await refresh()
    },
    [refresh],
  )

  const saveCredential = useCallback(
    async (input: CredentialFormInput): Promise<void> => {
      await addCredential(input)
      setOverlay({ type: 'credentials' })
      await refresh()
    },
    [refresh],
  )

  // —— 全局键位：Ctrl+N 新建书签；页签快捷键（T12）；Enter = 图签动作位 ——

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (vaultStatus !== 'unlocked') return
      // 确认对话框打开时不接管全局键位（对话框内 Enter/Esc 归对话框；
      // 焦点意外落在层外时本守卫兜底）。焦点在对话框内时对话框已阻断
      // 冒泡，本守卫主要覆盖焦点逃逸的边缘情况。
      if (document.querySelector('[role="alertdialog"]') !== null) return
      const ctrl = e.ctrlKey || e.metaKey
      if (ctrl && e.key.toLowerCase() === 'n') {
        // 覆盖层打开时不接管 Ctrl+N（避免冲掉在编辑的表单）。
        if (overlay !== null) return
        e.preventDefault()
        setOverlay({ type: 'newBookmark', groupId: null })
        return
      }
      // 页签快捷键（T12）：输入框聚焦时仍生效（与 Enter 不同）；覆盖层打开时
      // 不接管（表单优先）。
      if (overlay !== null) return
      if (ctrl && e.key.toLowerCase() === 't') {
        e.preventDefault()
        openLocal() // 新建页签 = 本机 shell（终端惯例的默认 profile）
        return
      }
      if (ctrl && e.key.toLowerCase() === 'w') {
        e.preventDefault()
        if (activeTabId !== null) handleCloseTab(activeTabId)
        return
      }
      if (ctrl && e.key === '\\') {
        e.preventDefault()
        splitActive() // §3 主区纵向二分
        return
      }
      if (e.key !== 'Enter' || e.ctrlKey || e.metaKey || e.altKey) return
      const el = document.activeElement
      const tag = el?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
      runTitleAction()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    activeTabId,
    handleCloseTab,
    openLocal,
    overlay,
    runTitleAction,
    splitActive,
    vaultStatus,
  ])

  // —— 渲染 ——

  if (vaultStatus === 'loading') {
    return <div className="session-placeholder" style={{ height: '100vh' }} />
  }

  if (vaultStatus !== 'unlocked') {
    return (
      <VaultOverlay
        mode={vaultStatus === 'missing' ? 'create' : 'unlock'}
        onSubmit={async (password) => {
          if (vaultStatus === 'missing') {
            await createVault(password)
          } else {
            await unlockVault(password)
          }
          setVaultStatus('unlocked')
        }}
      />
    )
  }

  return (
    <div className="app-root">
      <header className="app-header">
        <span className="product">{t('app.product')}</span>
        <span className="meta">{t('app.workspace')}</span>
        <span className="meta">{headerDate}</span>
        {/* 文件头右端图标按钮（polish #5，§3 降级规则）：凭证库=KeyRound、
         * 主题=Sun/Moon 按当前主题、设置=Settings（M1 未开放，禁用态）。
         * 44px 触控目标，aria-label + title 承载动作文案——"主题 · 浅"类
         * 文字按钮废除。 */}
        <div className="header-actions">
          <button
            type="button"
            className="icon-btn"
            aria-label={t('app.credentials')}
            title={t('app.credentials')}
            onClick={() => setOverlay({ type: 'credentials' })}
          >
            <KeyRound size={16} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label={theme === 'dark' ? t('app.themeToLight') : t('app.themeToDark')}
            title={theme === 'dark' ? t('app.themeToLight') : t('app.themeToDark')}
            onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
          >
            {theme === 'dark' ? <Moon size={16} strokeWidth={1.5} /> : <Sun size={16} strokeWidth={1.5} />}
          </button>
          <button type="button" className="icon-btn" aria-label={t('app.settings')} title={t('app.settings')} disabled>
            <Settings size={16} strokeWidth={1.5} />
          </button>
        </div>
      </header>
      <div className="app-main">
        <BookmarkTree
          groups={groups}
          bookmarks={bookmarks}
          selectedId={selectedId}
          onSelectBookmark={(bookmark) => setSelectedId(bookmark.id)}
          onOpenLocal={openLocal}
          onOpenCredentials={() => setOverlay({ type: 'credentials' })}
          onNewBookmark={(groupId) => setOverlay({ type: 'newBookmark', groupId })}
          onNewGroup={(parentId) => setOverlay({ type: 'newGroup', parentId })}
          onEditBookmark={(bookmark) => setOverlay({ type: 'editBookmark', bookmark })}
          onDeleteBookmark={(bookmark) => void removeBookmark(bookmark)}
          onDeleteGroup={(group) => void removeGroup(group)}
        />
        <section className="content-area">
          {tabs.length > 0 && (
            <TabBar
              tabs={tabs}
              activeTabId={activeTabId}
              onSelect={(tabId) => useWorkspace.getState().activateTab(tabId)}
              onClose={handleCloseTab}
            />
          )}
          {tabs.length > 0 ? (
            <SplitPane
              tabs={tabs}
              activeTabId={activeTabId}
              onActivatePane={(tabId, paneId) => useWorkspace.getState().activatePane(tabId, paneId)}
              onClosePane={handleClosePane}
              onSessionClosed={handleSessionClosed}
              onRatioChange={(tabId, ratio) => useWorkspace.getState().setSplitRatio(tabId, ratio)}
            />
          ) : (
            <LedgerTable
              bookmarks={bookmarks}
              groups={groups}
              numbers={numbers}
              authLabels={authLabels}
              selectedId={selectedId}
              statusByBookmark={statusByBookmark}
              onSelect={(bookmark) => setSelectedId(bookmark.id)}
              onConnect={connectBookmark}
              onEdit={(bookmark) => setOverlay({ type: 'editBookmark', bookmark })}
              onDelete={(bookmark) => void removeBookmark(bookmark)}
            />
          )}
        </section>
      </div>
      <TitleBlock
        fields={titleFields}
        phase={titlePhase}
        statusText={titleStatusText}
        onAction={runTitleAction}
        actionDisabled={
          activePane !== null
            ? activePane.status === 'negotiating' ||
              (activePane.status === 'established' && activePane.bookmarkId === null)
            : selected === null
        }
      />

      {overlay?.type === 'newBookmark' && (
        <ConnectionForm
          bookmark={null}
          groups={groups}
          credentials={credentials}
          initialGroupId={overlay.groupId}
          onSave={(input) => void saveBookmark(input)}
          onCancel={() => setOverlay(null)}
        />
      )}
      {overlay?.type === 'editBookmark' && (
        <ConnectionForm
          bookmark={overlay.bookmark}
          groups={groups}
          credentials={credentials}
          onSave={(input) => void saveBookmark(input)}
          onCancel={() => setOverlay(null)}
        />
      )}
      {overlay?.type === 'newGroup' && (
        <GroupForm groups={groups} onSave={(name) => void saveGroup(name, overlay.parentId)} onCancel={() => setOverlay(null)} />
      )}
      {overlay?.type === 'credentials' && (
        <OverlayBackdrop onCancel={() => setOverlay(null)}>
          <div className="overlay-panel" style={{ minWidth: 480 }}>
            <h2 className="overlay-title">{t('credentials.title')}</h2>
            <div className="cred-list">
              {credentials.length === 0 && <div className="cred-empty">{t('credentials.empty')}</div>}
              {credentials.map((c) => (
                <div key={c.id} className="cred-row">
                  <span>{c.name}</span>
                  <span className="cred-kind">{c.kind === 'password' ? t('credentials.kindPassword') : t('credentials.kindKey')}</span>
                  <span className="row-actions">
                    <button
                      type="button"
                      className="row-btn"
                      aria-label={t('credentials.delete')}
                      onClick={() => setPendingCredential(c)}
                    >
                      <Trash2 size={14} strokeWidth={1.5} />
                    </button>
                  </span>
                </div>
              ))}
            </div>
            <div className="overlay-actions">
              <button type="button" className="btn" onClick={() => setOverlay(null)}>
                {t('credentials.cancel')}
              </button>
              <button type="button" className="btn btn-primary" onClick={() => setOverlay({ type: 'newCredential' })}>
                <Plus size={14} strokeWidth={1.5} />
                {t('credentials.add')}
              </button>
            </div>
          </div>
        </OverlayBackdrop>
      )}
      {overlay?.type === 'newCredential' && (
        <CredentialForm onSave={(input) => void saveCredential(input)} onCancel={() => setOverlay({ type: 'credentials' })} />
      )}
      {/* 凭证删除确认（polish #3）：ConfirmDialog 替代 window.confirm，
       * 确认后执行原 removeCredential（回调语义不变）。 */}
      <ConfirmDialog
        open={pendingCredential !== null}
        title={t('confirm.deleteTitle')}
        message={pendingCredential !== null ? t('credentials.confirmDelete', { name: pendingCredential.name }) : ''}
        danger
        onConfirm={() => {
          const target = pendingCredential
          setPendingCredential(null)
          if (target !== null) void removeCredential(target)
        }}
        onCancel={() => setPendingCredential(null)}
      />
    </div>
  )
}

/** 新建分组表单（名称 + 上级分组；轻量内联覆盖层）。 */
function GroupForm(props: {
  groups: Group[]
  onSave: (name: string) => void
  onCancel: () => void
}) {
  const { t } = useTranslation()
  const [name, setName] = useState('')
  const [parentId, setParentId] = useState('')
  const [error, setError] = useState<string | null>(null)

  return (
    <OverlayBackdrop onCancel={props.onCancel}>
      <form
        className="overlay-panel"
        role="form"
        aria-label={t('group.newTitle')}
        style={{ minWidth: 360 }}
        onSubmit={(e) => {
          e.preventDefault()
          if (name.trim().length === 0) {
            setError(t('group.nameRequired'))
            return
          }
          props.onSave(name.trim())
        }}
      >
        <h2 className="overlay-title">{t('group.newTitle')}</h2>
        <div className="field">
          <label className="field-label" htmlFor="group-name">
            {t('group.name')}
          </label>
          <input id="group-name" className="input" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
          {error !== null && <span className="field-error">{error}</span>}
        </div>
        <div className="field">
          <label className="field-label" htmlFor="group-parent">
            {t('group.parent')}
          </label>
          <select id="group-parent" className="input" value={parentId} onChange={(e) => setParentId(e.target.value)}>
            <option value="">{t('group.parentNone')}</option>
            {props.groups.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
          </select>
        </div>
        <div className="overlay-actions">
          <button type="button" className="btn" onClick={props.onCancel}>
            {t('group.cancel')}
          </button>
          <button type="submit" className="btn btn-primary">
            {t('group.save')}
          </button>
        </div>
      </form>
    </OverlayBackdrop>
  )
}

export default App
