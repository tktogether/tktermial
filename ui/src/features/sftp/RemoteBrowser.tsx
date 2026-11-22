//! 远端浏览器（M2a Task 7）：挂入 SftpPanel 内容区（Task 6 交接的
//! `{hostId, sessionId}` 上下文）。
//!
//! - 列表：`remote_list` 拉取当前路径；进入目录才拉取子内容（懒加载、无预取）；
//!   行 = 图标（Folder/File）+ 名称（单行 ellipsis、title 全名）+ 大小
//!   （等宽 dim、右对齐）+ 修改时间（dim）。目录优先排序由后端给出，前端
//!   原序渲染不重排；
//! - 导航：组件内维护当前路径；面包屑根 `/` 与路径段逐级可点，`..` 上级
//!   按钮（根处禁用）；
//! - 管理动作（行悬停图标 + 应用内右键菜单，禁止原生 prompt/confirm）：
//!   新建目录/重命名走 TextPromptDialog（非空/不含 `/`），删除走 ConfirmDialog
//!   （danger 主按钮；文件/目录分别措辞，目录提示递归后果）；动作经
//!   `remote_mkdir`/`remote_rename`/`remote_remove`（Task 7 补的薄封装）；
//! - 状态：loading 骨架、empty（此目录为空）、error（i18n 原因 + 原始错误
//!   title + 重试）；动作失败以错误条呈现（同样保留原始错误 title）；
//! - 拖拽源（Task 9 交接）：文件行 draggable，dataTransfer 的
//!   `application/x-tk-remote` 携带 JSON `{path, name, is_dir}`；目录行
//!   v1 不可拖拽（draggable=false，title 提示「目录传输 M2a 之后」）。

import { useEffect, useState, type DragEvent, type MouseEvent, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { File as FileIcon, Folder, FolderPlus, Pencil, Trash2 } from 'lucide-react'
import ConfirmDialog from '../../components/ConfirmDialog'
import TextPromptDialog from '../../components/TextPromptDialog'
import { formatLastConnected } from '../connections/time-format'
import { formatBytes } from './format'
import {
  listRemoteDirectory,
  mkdirRemote,
  removeRemote,
  renameRemote,
  type RemoteEntry,
} from './transferApi'

/** 拖拽源 MIME（Task 9 契约）。 */
export const REMOTE_DRAG_MIME = 'application/x-tk-remote'

export interface RemoteBrowserProps {
  /** 传输 store 的主机身份（SftpPanel 交接上下文；本任务不消费，随根节点暴露）。 */
  hostId: string | null
  /** 后端 u64 会话号（SftpPanel 已校验为正安全整数）。 */
  sessionId: number
}

/** 右键菜单条目。 */
interface CtxEntry {
  label: string
  danger?: boolean
  action: () => void
}

/** 打开的右键菜单：屏幕坐标 + 条目。 */
interface CtxMenu {
  x: number
  y: number
  entries: CtxEntry[]
}

/** 输入对话框上下文（新建目录无条目；重命名携带目标行）。 */
type PromptState = { kind: 'mkdir' } | { kind: 'rename'; entry: RemoteEntry }

/** 远端 POSIX 路径拼接（根路径避免产生 `//name`）。 */
function joinRemotePath(base: string, name: string): string {
  return base.endsWith('/') ? `${base}${name}` : `${base}/${name}`
}

/** 远端 POSIX 上级路径（根保持 `/`）。 */
function parentRemotePath(path: string): string {
  const normalized = path.length > 1 && path.endsWith('/') ? path.replace(/\/+$/, '') : path
  const index = normalized.lastIndexOf('/')
  return index <= 0 ? '/' : normalized.slice(0, index)
}

/** 路径 → 逐级段（每段携带累计路径，供面包屑点击）。 */
function remotePathSegments(path: string): Array<{ name: string; path: string }> {
  const segments: Array<{ name: string; path: string }> = []
  let prefix = ''
  for (const name of path.split('/').filter((part) => part !== '')) {
    prefix += `/${name}`
    segments.push({ name, path: prefix })
  }
  return segments
}

/** IPC 错误 → 文本（Tauri 拒绝值为字符串，前端 Error 取 message）。 */
function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

export default function RemoteBrowser({ hostId, sessionId }: RemoteBrowserProps) {
  const { t } = useTranslation()
  const [path, setPath] = useState('/')
  const [entries, setEntries] = useState<RemoteEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [reloadToken, setReloadToken] = useState(0)
  const [prompt, setPrompt] = useState<PromptState | null>(null)
  const [pendingDelete, setPendingDelete] = useState<RemoteEntry | null>(null)
  const [menu, setMenu] = useState<CtxMenu | null>(null)

  /** 重新拉取当前路径（动作成功后 / error 重试）：立即回到 loading 态。 */
  const reload = (): void => {
    setLoading(true)
    setError(null)
    setActionError(null)
    setReloadToken((token) => token + 1)
  }

  /** 切换目录（清空动作错误与旧列表；同路径点击不重复拉取）。 */
  const navigate = (next: string): void => {
    if (next === path) return
    setLoading(true)
    setError(null)
    setActionError(null)
    setEntries([])
    setPath(next)
  }

  // 当前路径列表：sessionId / path / 重试代次变化即拉取；卸载或切换时丢弃
  // 晚到的结果（防止旧目录响应覆盖新目录）。loading/error 的清理由触发方
  // （navigate/reload）在事件内完成，effect 只负责异步结果落位。
  useEffect(() => {
    let active = true
    listRemoteDirectory(sessionId, path)
      .then((list) => {
        if (!Array.isArray(list)) throw new Error('invalid remote_list response')
        if (!active) return
        setEntries(list)
        setLoading(false)
      })
      .catch((reason: unknown) => {
        if (!active) return
        setEntries([])
        setError(errorText(reason))
        setLoading(false)
      })
    return () => {
      active = false
    }
  }, [sessionId, path, reloadToken])

  // 右键菜单打开期间：点击任意处 / Esc / 窗口尺寸变化关闭（同 BookmarkTree）。
  useEffect(() => {
    if (menu === null) return
    const close = (): void => setMenu(null)
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') close()
    }
    window.addEventListener('click', close)
    window.addEventListener('resize', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('resize', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [menu])

  const segments = remotePathSegments(path)
  const atRoot = path === '/'

  /** 输入校验：非空（trim 后）/ 不含 `/`；文案由 i18n 提供。 */
  const validateName = (value: string): string | null => {
    if (value.trim() === '') return t('sftp.nameRequired')
    if (value.includes('/')) return t('sftp.nameNoSlash')
    return null
  }

  const openMkdir = (): void => {
    setMenu(null)
    setPrompt({ kind: 'mkdir' })
  }

  const openRename = (entry: RemoteEntry): void => {
    setMenu(null)
    setPrompt({ kind: 'rename', entry })
  }

  const requestDelete = (entry: RemoteEntry): void => {
    setMenu(null)
    setPendingDelete(entry)
  }

  /** 输入对话框提交：新建/重命名均按当前所在目录拼接目标路径。 */
  const submitPrompt = (value: string): void => {
    if (prompt === null) return
    const name = value.trim()
    setPrompt(null)
    if (prompt.kind === 'mkdir') {
      void mkdirRemote(sessionId, joinRemotePath(path, name)).then(reload, (reason: unknown) => {
        setActionError(errorText(reason))
      })
      return
    }
    // 名称未变化：不发起无意义的重命名。
    if (name === prompt.entry.name) return
    const target = joinRemotePath(parentRemotePath(prompt.entry.path), name)
    void renameRemote(sessionId, prompt.entry.path, target).then(reload, (reason: unknown) => {
      setActionError(errorText(reason))
    })
  }

  /** 删除确认：目录走后端递归删除（ConfirmDialog 已提示后果）。 */
  const confirmDelete = (): void => {
    const target = pendingDelete
    setPendingDelete(null)
    if (target === null) return
    void removeRemote(sessionId, target.path, target.is_dir).then(reload, (reason: unknown) => {
      setActionError(errorText(reason))
    })
  }

  /** 文件行拖拽源：dataTransfer 携带远端路径/名称/类型（Task 9 消费）。 */
  const startDrag = (entry: RemoteEntry) => (event: DragEvent<HTMLDivElement>): void => {
    event.dataTransfer?.setData(
      REMOTE_DRAG_MIME,
      JSON.stringify({ path: entry.path, name: entry.name, is_dir: entry.is_dir }),
    )
  }

  /** 行右键菜单：重命名/删除（动作入口与悬停图标一致）。 */
  const rowMenu = (entry: RemoteEntry, event: MouseEvent): void => {
    event.preventDefault()
    event.stopPropagation()
    setMenu({
      x: event.clientX,
      y: event.clientY,
      entries: [
        { label: t('sftp.rename'), action: () => openRename(entry) },
        { label: t('sftp.delete'), danger: true, action: () => requestDelete(entry) },
      ],
    })
  }

  /** 列表空白区右键：新建目录（在当前路径）。 */
  const blankMenu = (event: MouseEvent): void => {
    event.preventDefault()
    setMenu({
      x: event.clientX,
      y: event.clientY,
      entries: [{ label: t('sftp.newFolder'), action: openMkdir }],
    })
  }

  const renderRow = (entry: RemoteEntry): ReactNode => {
    const isDir = entry.is_dir
    return (
      <div
        key={entry.path}
        className={`sftp-row${isDir ? ' dir' : ''}`}
        data-testid={`remote-entry-${entry.name}`}
        data-name={entry.name}
        data-path={entry.path}
        data-is-dir={isDir ? '1' : '0'}
        // 目录行 v1 不可拖拽（其后由 Task 9 支持目录传输）；title 提示原因。
        draggable={!isDir}
        title={isDir ? t('sftp.dragDirHint') : undefined}
        onClick={isDir ? () => navigate(entry.path) : undefined}
        onContextMenu={(event) => rowMenu(entry, event)}
        onDragStart={isDir ? undefined : startDrag(entry)}
      >
        {isDir ? (
          <Folder size={14} strokeWidth={1.5} aria-hidden="true" className="sftp-icon" />
        ) : (
          <FileIcon size={14} strokeWidth={1.5} aria-hidden="true" className="sftp-icon" />
        )}
        <span className="sftp-name" title={entry.name}>
          {entry.name}
        </span>
        <span className="sftp-size">{isDir ? t('sftp.noSize') : formatBytes(entry.size)}</span>
        <span className="sftp-mtime">{formatLastConnected(entry.mtime ?? null)}</span>
        <span className="row-actions sftp-row-actions" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            className="row-btn"
            aria-label={t('sftp.rename')}
            title={t('sftp.rename')}
            onClick={(e) => {
              e.stopPropagation()
              openRename(entry)
            }}
          >
            <Pencil size={14} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            className="row-btn"
            aria-label={t('sftp.delete')}
            title={t('sftp.delete')}
            onClick={(e) => {
              e.stopPropagation()
              requestDelete(entry)
            }}
          >
            <Trash2 size={14} strokeWidth={1.5} />
          </button>
        </span>
      </div>
    )
  }

  const skeletonRows = Array.from({ length: 5 }, (_, index) => (
    <div key={index} className="sftp-row skeleton" aria-hidden="true">
      <span className="sftp-skel-icon" />
      <span className="sftp-skel-name" />
      <span className="sftp-skel-meta" />
      <span className="sftp-skel-meta short" />
    </div>
  ))

  return (
    <div
      className="remote-browser"
      data-testid="remote-browser"
      data-host-id={hostId ?? ''}
      data-session-id={String(sessionId)}
      aria-busy={loading}
    >
      <div className="sftp-toolbar">
        <nav className="sftp-breadcrumb" aria-label={t('sftp.path')}>
          <button
            type="button"
            className="sftp-crumb sftp-parent"
            aria-label={t('sftp.parent')}
            title={t('sftp.parent')}
            disabled={atRoot}
            onClick={() => navigate(parentRemotePath(path))}
          >
            ..
          </button>
          <button
            type="button"
            className={`sftp-crumb${atRoot ? ' current' : ''}`}
            aria-label="/"
            aria-current={atRoot ? 'page' : undefined}
            onClick={() => navigate('/')}
          >
            /
          </button>
          {segments.map((segment, index) => (
            <span key={segment.path} className="sftp-crumb-group">
              {index > 0 && (
                <span className="sftp-crumb-sep" aria-hidden="true">
                  /
                </span>
              )}
              <button
                type="button"
                className={`sftp-crumb${segment.path === path ? ' current' : ''}`}
                aria-current={segment.path === path ? 'page' : undefined}
                title={segment.path}
                onClick={() => navigate(segment.path)}
              >
                {segment.name}
              </button>
            </span>
          ))}
        </nav>
        <button
          type="button"
          className="row-btn sftp-new-folder"
          aria-label={t('sftp.newFolder')}
          title={t('sftp.newFolder')}
          onClick={openMkdir}
        >
          <FolderPlus size={14} strokeWidth={1.5} />
        </button>
      </div>

      {actionError !== null && (
        <div className="sftp-action-error" data-testid="remote-action-error" title={actionError}>
          {t('sftp.actionFailed', { reason: actionError })}
        </div>
      )}

      {loading ? (
        <div className="sftp-loading" data-testid="remote-loading" aria-label={t('sftp.loading')}>
          {skeletonRows}
        </div>
      ) : error !== null ? (
        <div className="sftp-list-state" data-testid="remote-error">
          <span className="sftp-error-text" title={error}>
            {t('sftp.loadError', { reason: error })}
          </span>
          <button type="button" className="btn sftp-retry" onClick={reload}>
            {t('sftp.retry')}
          </button>
        </div>
      ) : entries.length === 0 ? (
        <div className="sftp-list-state" data-testid="remote-empty">
          {t('sftp.empty')}
        </div>
      ) : (
        <div className="sftp-list" data-testid="remote-list" onContextMenu={blankMenu}>
          {entries.map(renderRow)}
        </div>
      )}

      <TextPromptDialog
        open={prompt !== null}
        title={prompt?.kind === 'rename' ? t('sftp.renameTitle') : t('sftp.newFolderTitle')}
        label={t('sftp.nameLabel')}
        initialValue={prompt?.kind === 'rename' ? prompt.entry.name : ''}
        validate={validateName}
        onSubmit={submitPrompt}
        onCancel={() => setPrompt(null)}
      />

      <ConfirmDialog
        open={pendingDelete !== null}
        title={t('confirm.deleteTitle')}
        message={
          pendingDelete === null
            ? ''
            : pendingDelete.is_dir
              ? t('sftp.confirmDeleteDir', { name: pendingDelete.name })
              : t('sftp.confirmDeleteFile', { name: pendingDelete.name })
        }
        onConfirm={confirmDelete}
        onCancel={() => setPendingDelete(null)}
      />

      {menu !== null && (
        <div
          className="ctx-menu"
          style={{ left: menu.x, top: menu.y }}
          onClick={(event) => event.stopPropagation()}
          onContextMenu={(event) => event.preventDefault()}
        >
          {menu.entries.map((entry) => (
            <button
              key={entry.label}
              type="button"
              className={`ctx-item${entry.danger ? ' danger' : ''}`}
              onClick={() => {
                setMenu(null)
                entry.action()
              }}
            >
              {entry.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
