//! 应用壳（Task 11 接管 T9 冒烟挂载）：凭证口令覆盖层 → 主布局
//! （文件头 / 编号目录 / 台账表 / 会话页签 / 图签栏）。
//!
//! - 两态规则（design-spec §3）：未连接 = 台账表为唯一主角，图签=选中行填充，
//!   状态格"未校验"，动作位 [接通↵]；已连接 = 页签行出现、主区=终端，
//!   图签=活动会话字段，状态格"已建立 + 时间"。
//! - 页签：本任务先用"当前会话"占位单页签（分屏/多页签归 T12）。
//! - 连接流：目录/台账选中 → 接通（Enter 同效）→ session_open(Ssh) →
//!   TerminalView 渲染 + 图签状态推进（协商中 → 已建立 / 失败 → 断开）。
//!   断线横幅展示原因；重连经图签动作位（App 层统一簿记会话 id），
//!   故 TerminalView 不传 kind（横幅不内置重连，避免上层会话 id 失同步）。
//! - 竞态守卫（T10 minor③）：App 层以自增代际丢弃在途 open 的晚到 resolve
//!   ——会话目标变更/被新连接取代时，晚到的 sessionId 立即 close 回收。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Plus, Trash2, X } from 'lucide-react'
import BookmarkTree from './features/connections/BookmarkTree'
import ConnectionForm, { type BookmarkFormInput } from './features/connections/ConnectionForm'
import CredentialForm from './features/connections/CredentialForm'
import type { CredentialFormInput } from './features/connections/ConnectionForm'
import LedgerTable, { type LedgerStatus } from './features/connections/LedgerTable'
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
import TerminalView from './features/terminal/TerminalView'
import { closeSession, openSession, type SessionKind } from './features/terminal/session'
import VaultOverlay from './features/vault/VaultOverlay'
import { createVault, fetchVaultStatus, unlockVault, type VaultStatus } from './features/vault/vault'

/** 覆盖层路由。 */
type Overlay =
  | { type: 'newBookmark'; groupId: string | null }
  | { type: 'editBookmark'; bookmark: Bookmark }
  | { type: 'newGroup'; parentId: string | null }
  | { type: 'credentials' }
  | { type: 'newCredential' }

/** 当前会话（占位单页签；id 为 null 表示协商中/失败，尚未拿到会话）。 */
interface ActiveSession {
  id: string | null
  kind: SessionKind
  /** 关联书签（本地会话为 null）。 */
  bookmarkId: string | null
  name: string
  hostPort: string
  authLabel: string
  startedAt: Date | null
  phase: 'negotiating' | 'established' | 'failed' | 'disconnected'
  reason: string | null
}

function App() {
  const { t } = useTranslation()
  const [vaultStatus, setVaultStatus] = useState<'loading' | VaultStatus>('loading')
  const [groups, setGroups] = useState<Group[]>([])
  const [bookmarks, setBookmarks] = useState<Bookmark[]>([])
  const [credentials, setCredentials] = useState<CredentialSummary[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [overlay, setOverlay] = useState<Overlay | null>(null)
  const [session, setSession] = useState<ActiveSession | null>(null)
  // 会话经 ref 同步：异步回调（晚到 resolve/卸载清理）读取最新值。
  const sessionRef = useRef<ActiveSession | null>(null)
  const openGenRef = useRef(0)
  const [headerDate] = useState(() => new Date().toLocaleDateString('zh-CN'))

  const applySession = useCallback((next: ActiveSession | null): void => {
    sessionRef.current = next
    setSession(next)
  }, [])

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

  // —— 会话流 ——

  /** 接通/新开/重试/重连统一入口：代际守卫丢弃晚到 resolve（T10 minor③）。 */
  const connect = useCallback(
    (target: { kind: SessionKind; bookmarkId: string | null; name: string; hostPort: string; authLabel: string }): void => {
      const gen = ++openGenRef.current
      const prev = sessionRef.current
      applySession({
        id: null,
        kind: target.kind,
        bookmarkId: target.bookmarkId,
        name: target.name,
        hostPort: target.hostPort,
        authLabel: target.authLabel,
        startedAt: null,
        phase: 'negotiating',
        reason: null,
      })
      void openSession(target.kind)
        .then((id) => {
          if (gen !== openGenRef.current) {
            // 晚到 resolve：目标已变更/被新连接取代 → 丢弃并回收该会话。
            void closeSession(id).catch(() => {})
            return
          }
          if (prev !== null && prev.id !== null && prev.id !== id) {
            // 新开成功后回收旧会话（后端幂等）。
            void closeSession(prev.id).catch(() => {})
          }
          applySession({ ...target, id, startedAt: new Date(), phase: 'established', reason: null })
        })
        .catch((error: unknown) => {
          if (gen !== openGenRef.current) return
          const reason =
            typeof error === 'string' ? error : error instanceof Error ? error.message : String(error)
          if (prev !== null && prev.id !== null && prev.phase === 'established') {
            // 新开失败：既有会话仍在，回到已建立态。
            applySession(prev)
          } else {
            applySession({ ...target, id: null, startedAt: null, phase: 'failed', reason })
          }
        })
    },
    [applySession],
  )

  /** 本地终端入口：目录附录区"本机"（§3）。 */
  const openLocal = useCallback((): void => {
    const isWindows = navigator.userAgent.includes('Windows')
    const shell = isWindows ? 'powershell' : null
    connect({
      kind: { Local: { shell } },
      bookmarkId: null,
      name: t('tree.local'),
      hostPort: shell ?? t('session.localHost'),
      authLabel: t('ledger.authNone'),
    })
  }, [connect, t])

  const connectBookmark = useCallback(
    (bookmark: Bookmark): void => {
      const kindLabel =
        bookmark.credential_id !== null
          ? credentials.find((c) => c.id === bookmark.credential_id)?.kind
          : undefined
      connect({
        kind: { Ssh: { bookmark_id: bookmark.id } },
        bookmarkId: bookmark.id,
        name: bookmark.name,
        hostPort: `${bookmark.host}:${bookmark.port}`,
        authLabel:
          kindLabel === 'password'
            ? t('ledger.authPassword')
            : kindLabel === 'key'
              ? t('ledger.authKey')
              : t('ledger.authNone'),
      })
    },
    [connect, credentials, t],
  )

  // 卸载：终止在途连接并关闭存活会话（StrictMode 双挂载下首挂载无会话）。
  useEffect(
    () => () => {
      openGenRef.current++
      const id = sessionRef.current?.id
      if (id !== null && id !== undefined) void closeSession(id).catch(() => {})
    },
    [],
  )

  const closeActiveTab = useCallback((): void => {
    const current = sessionRef.current
    openGenRef.current++ // 作废在途 open
    applySession(null)
    if (current?.id !== null && current?.id !== undefined) {
      void closeSession(current.id).catch(() => {})
    }
  }, [applySession])

  const handleTerminalClosed = useCallback(
    (reason: string): void => {
      const current = sessionRef.current
      if (current !== null && current.phase === 'established') {
        applySession({ ...current, phase: 'disconnected', reason })
      }
    },
    [applySession],
  )

  // —— 图签两态推导（§3：未连接=选中行；已连接=活动会话） ——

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

  const liveSession = session !== null && session.phase !== 'failed' ? session : null
  const failedSession = session?.phase === 'failed' ? session : null
  // 失败态跟随选中行展示（选中另一行即离开失败态）。
  const failureForSelection =
    failedSession !== null && selected !== null && failedSession.bookmarkId === selected.id
      ? failedSession
      : null

  const titleFields =
    liveSession !== null
      ? {
          name: liveSession.name,
          hostPort: liveSession.hostPort,
          authLabel: liveSession.authLabel,
          fingerprint: '—',
          lastSession: liveSession.startedAt?.toLocaleTimeString('zh-CN', { hour12: false }) ?? '—',
          note: liveSession.phase === 'disconnected' ? (liveSession.reason ?? '—') : '—',
        }
      : selected !== null
        ? {
            name: selected.name,
            hostPort: `${selected.host}:${selected.port}`,
            authLabel: authLabelOf(selected),
            fingerprint: '—',
            lastSession: '—',
            note: failureForSelection?.reason ?? '—',
          }
        : {
            name: '—',
            hostPort: '—',
            authLabel: '—',
            fingerprint: '—',
            lastSession: '—',
            note: '—',
          }

  const titlePhase: TitlePhase =
    liveSession?.phase ?? (failureForSelection !== null ? 'failed' : 'unverified')
  const titleStatusText =
    titlePhase === 'established' && liveSession?.startedAt !== undefined && liveSession.startedAt !== null
      ? `${t('titleblock.statusEstablished')} + ${liveSession.startedAt.toLocaleTimeString('zh-CN', { hour12: false })}`
      : titlePhase === 'failed' && failureForSelection !== null
        ? `${t('titleblock.statusFailed')} · ${failureForSelection.reason}`
        : undefined

  const titleAction = useCallback((): void => {
    if (liveSession !== null) {
      if (liveSession.phase === 'established' && liveSession.bookmarkId !== null) {
        const bookmark = bookmarks.find((b) => b.id === liveSession.bookmarkId)
        if (bookmark !== undefined) connectBookmark(bookmark) // 新开（T12 起为独立页签）
        return
      }
      if (liveSession.phase === 'disconnected') {
        if (liveSession.bookmarkId !== null) {
          const bookmark = bookmarks.find((b) => b.id === liveSession.bookmarkId)
          if (bookmark !== undefined) connectBookmark(bookmark) // 重连
          return
        }
        openLocal() // 本地会话断开：重开本地终端
        return
      }
    }
    if (failureForSelection !== null && selected !== null) {
      connectBookmark(selected) // 重试
      return
    }
    if (selected !== null) connectBookmark(selected) // 接通
  }, [bookmarks, connectBookmark, failureForSelection, liveSession, openLocal, selected])

  // 台账状态列与页签状态点：与图签状态格同源。
  const statusByBookmark = useMemo(() => {
    const map = new Map<string, LedgerStatus>()
    if (liveSession !== null && liveSession.bookmarkId !== null) {
      map.set(liveSession.bookmarkId, liveSession.phase)
    } else if (failureForSelection !== null && failureForSelection.bookmarkId !== null) {
      map.set(failureForSelection.bookmarkId, 'failed')
    }
    return map
  }, [liveSession, failureForSelection])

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

  // —— 全局键位：Ctrl+N 新建书签；Enter 接通/新开（§7.1 键盘动线） ——

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (vaultStatus !== 'unlocked') return
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') {
        // 覆盖层打开时不接管 Ctrl+N（避免冲掉在编辑的表单）。
        if (overlay !== null) return
        e.preventDefault()
        setOverlay({ type: 'newBookmark', groupId: null })
        return
      }
      if (e.key !== 'Enter' || e.ctrlKey || e.metaKey || e.altKey) return
      const el = document.activeElement
      const tag = el?.tagName
      if (overlay !== null || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
      if (liveSession?.phase === 'established') {
        const bookmark =
          liveSession.bookmarkId !== null ? bookmarks.find((b) => b.id === liveSession.bookmarkId) : undefined
        if (bookmark !== undefined) connectBookmark(bookmark)
        return
      }
      if (session === null || session.phase === 'failed') {
        if (selected !== null) connectBookmark(selected)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [bookmarks, connectBookmark, liveSession, overlay, selected, session, vaultStatus])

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

  const showTerminal = liveSession !== null && liveSession.id !== null

  return (
    <div className="app-root">
      <header className="app-header">
        <span className="product">{t('app.product')}</span>
        <span className="meta">{t('app.workspace')}</span>
        <span className="meta">{headerDate}</span>
        <button type="button" className="btn" style={{ marginLeft: 'auto', minHeight: 32 }} onClick={() => setOverlay({ type: 'credentials' })}>
          {t('app.credentials')}
        </button>
      </header>
      <div className="app-main">
        <BookmarkTree
          groups={groups}
          bookmarks={bookmarks}
          selectedId={selectedId}
          onSelectBookmark={(bookmark) => {
            setSelectedId(bookmark.id)
            if (sessionRef.current?.phase === 'failed') applySession(null)
          }}
          onOpenLocal={openLocal}
          onOpenCredentials={() => setOverlay({ type: 'credentials' })}
          onNewBookmark={(groupId) => setOverlay({ type: 'newBookmark', groupId })}
          onNewGroup={(parentId) => setOverlay({ type: 'newGroup', parentId })}
          onEditBookmark={(bookmark) => setOverlay({ type: 'editBookmark', bookmark })}
          onDeleteBookmark={(bookmark) => void removeBookmark(bookmark)}
          onDeleteGroup={(group) => void removeGroup(group)}
        />
        <section className="content-area">
          {session !== null && session.phase !== 'failed' && (
            <div className="tab-row">
              <div className="session-tab">
                <span
                  className={`ledger-status-dot ${
                    session.phase === 'established'
                      ? 'status-green'
                      : session.phase === 'negotiating'
                        ? 'status-warn'
                        : session.phase === 'disconnected'
                          ? 'status-line' /* §7.5：断开 → 页签状态点熄灭 */
                          : 'status-danger'
                  }`}
                  aria-hidden="true"
                />
                <span>{t('session.tabCurrent')}</span>
                {session.id !== null && (
                  <button type="button" className="tab-close" aria-label={t('session.close')} onClick={closeActiveTab}>
                    <X size={14} strokeWidth={1.5} />
                  </button>
                )}
              </div>
            </div>
          )}
          {showTerminal && liveSession !== null && liveSession.id !== null ? (
            <div className="session-terminal">
              <TerminalView sessionId={liveSession.id} onClose={handleTerminalClosed} />
            </div>
          ) : session !== null && session.phase === 'negotiating' ? (
            <div className="session-placeholder">{t('session.negotiating')}</div>
          ) : (
            <LedgerTable
              bookmarks={bookmarks}
              groups={groups}
              numbers={numbers}
              authLabels={authLabels}
              selectedId={selectedId}
              statusByBookmark={statusByBookmark}
              onSelect={(bookmark) => {
                setSelectedId(bookmark.id)
                if (sessionRef.current?.phase === 'failed') applySession(null)
              }}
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
        onAction={titleAction}
        actionDisabled={
          (selected === null && liveSession === null) ||
          (liveSession !== null && liveSession.phase === 'established' && liveSession.bookmarkId === null)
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
        <div className="overlay-backdrop" onClick={() => setOverlay(null)}>
          <div className="overlay-panel" style={{ minWidth: 480 }} onClick={(e) => e.stopPropagation()}>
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
                      onClick={() => {
                        if (window.confirm(t('credentials.confirmDelete', { name: c.name }))) {
                          void removeCredential(c)
                        }
                      }}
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
        </div>
      )}
      {overlay?.type === 'newCredential' && (
        <CredentialForm onSave={(input) => void saveCredential(input)} onCancel={() => setOverlay({ type: 'credentials' })} />
      )}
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
    <div className="overlay-backdrop" onClick={props.onCancel}>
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
        onClick={(e) => e.stopPropagation()}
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
    </div>
  )
}

export default App
