//! 本地浏览器（M2a Task 8）：双栏左列，浏览本机文件系统。
//!
//! - 起始路径：`@tauri-apps/api/path` 的 `homeDir()`；失败时显示可重试
//!   错误（不静默降级为空列表）；
//! - 列表：`local_list_dir` 拉取当前路径；目录优先排序由后端给出，前端
//!   原序渲染不重排；行 = 图标（Folder/File）+ 名称（单行 ellipsis、title
//!   全名）+ 大小（等宽 dim、右对齐；目录为占位符）；
//! - 导航：点击目录进入；工具栏 `..` 返回上级（根路径禁用）；面包屑根与
//!   路径段逐级可点（Windows 盘符根 `C:\` 单列，POSIX 根 `/`）；
//! - 拖拽源（Task 9 交接）：文件与目录行都可 draggable，dataTransfer 的
//!   `application/x-tk-local` 携带 JSON `{path,name,isDir,size}`；本任务
//!   不实现 drop 入队。

import { useEffect, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { homeDir } from '@tauri-apps/api/path'
import { File as FileIcon, Folder } from 'lucide-react'
import { formatBytes } from './format'
import { listLocalDirectory, type LocalEntry } from './transferApi'

/** 拖拽源 MIME（Task 9 契约）。 */
export const LOCAL_DRAG_MIME = 'application/x-tk-local'

/** 拖拽源载荷（Task 9 消费；字段名为跨栏契约，保持 camelCase）。 */
export interface LocalDragPayload {
  path: string
  name: string
  isDir: boolean
  size: number
}

/** 路径是否根（POSIX `/`、Windows 盘符根 `C:\` / `C:/`）。 */
function isLocalRoot(path: string): boolean {
  return path === '/' || path === '\\' || /^[A-Za-z]:[\\/]$/.test(path)
}

/** 去掉末尾重复分隔符；根保持原样。 */
function trimTrailingSeparators(path: string): string {
  if (isLocalRoot(path)) return path
  return path.replace(/[\\/]+$/, '')
}

/** 路径归一化：统一裁剪末尾分隔符（根保持原样），用于路径状态与请求。 */
function normalizeLocalPath(path: string): string {
  return trimTrailingSeparators(path)
}

/** 父目录；根返回 null（上级按钮禁用）。 */
function parentLocalPath(path: string): string | null {
  const trimmed = trimTrailingSeparators(path)
  if (isLocalRoot(trimmed)) return null
  const index = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (index < 0) return null
  const separator = trimmed[index]
  const parent = trimmed.slice(0, index)
  if (parent === '') return separator
  // Windows 盘符根：`C:` → `C:\` / `C:/`。
  if (/^[A-Za-z]:$/.test(parent)) return `${parent}${separator}`
  return parent
}

/** 路径 → 根 + 逐级段（每段携带累计路径，供面包屑点击）。 */
function localPathCrumbs(path: string): {
  root: string
  separator: string
  crumbs: Array<{ name: string; path: string }>
} {
  const trimmed = trimTrailingSeparators(path)
  const drive = /^([A-Za-z]:[\\/])/.exec(trimmed)
  if (drive !== null) {
    const root = drive[1]
    // 盘符根形如 `C:\` / `C:/`，第 3 个字符才是路径分隔符。
    const separator = root[2]
    let prefix = root
    const crumbs = trimmed
      .slice(root.length)
      .split(/[\\/]+/)
      .filter((name) => name !== '')
      .map((name) => {
        prefix = prefix.endsWith('\\') || prefix.endsWith('/')
          ? `${prefix}${name}`
          : `${prefix}${separator}${name}`
        return { name, path: prefix }
      })
    return { root, separator, crumbs }
  }
  if (trimmed === '/' || trimmed === '\\') {
    return { root: trimmed, separator: trimmed, crumbs: [] }
  }
  let prefix = ''
  const crumbs = trimmed
    .split('/')
    .filter((name) => name !== '')
    .map((name) => {
      prefix = `${prefix}/${name}`
      return { name, path: prefix }
    })
  return { root: '/', separator: '/', crumbs }
}

/** IPC 错误 → 文本（Tauri 拒绝值为字符串，前端 Error 取 message）。 */
function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

export default function LocalBrowser() {
  const { t } = useTranslation()
  const [path, setPath] = useState<string | null>(null)
  const [entries, setEntries] = useState<LocalEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [homeError, setHomeError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [reloadToken, setReloadToken] = useState(0)

  // 起始路径与列表：path 为 null 时先解析 homeDir；失败落到可重试错误。
  // 卸载或切换时丢弃晚到的结果（防止旧目录响应覆盖新目录）。
  useEffect(() => {
    let active = true
    if (path === null) {
      homeDir().then(
        (home) => {
          if (!active) return
          setHomeError(null)
          // 尾分隔符归一化：后续面包屑/aria-current 与目录请求使用同一形态。
          setPath(normalizeLocalPath(home))
        },
        (reason: unknown) => {
          if (!active) return
          setHomeError(errorText(reason))
          setLoading(false)
        },
      )
      return () => {
        active = false
      }
    }
    listLocalDirectory(path).then(
      (list) => {
        if (!active) return
        // 线格式异常不把英文内部串暴露给用户（i18n 文案 + title 同文）。
        if (!Array.isArray(list)) {
          setEntries([])
          setError(t('sftp.invalidResponse'))
          setLoading(false)
          return
        }
        setEntries(list)
        setError(null)
        setLoading(false)
      },
      (reason: unknown) => {
        if (!active) return
        setEntries([])
        setError(errorText(reason))
        setLoading(false)
      },
    )
    return () => {
      active = false
    }
  }, [path, reloadToken, t])

  /** 切换目录（清空旧列表与错误；同路径点击不重复拉取）。 */
  const navigate = (next: string): void => {
    const target = normalizeLocalPath(next)
    if (target === path) return
    setLoading(true)
    setError(null)
    setHomeError(null)
    setEntries([])
    setPath(target)
  }

  /** 错误重试：homeDir 失败重试起始路径；目录读取失败重拉当前路径。 */
  const retry = (): void => {
    setLoading(true)
    setError(null)
    setHomeError(null)
    setReloadToken((token) => token + 1)
  }

  const renderRow = (entry: LocalEntry): ReactNode => {
    const isDir = entry.is_dir
    return (
      <div
        key={entry.path}
        className={`sftp-row${isDir ? ' dir' : ''}`}
        data-testid={`local-entry-${entry.name}`}
        data-name={entry.name}
        data-path={entry.path}
        data-is-dir={isDir ? '1' : '0'}
        // 文件与目录行都为拖拽源（目录是否可入队由 Task 9 决定）。
        draggable
        onClick={isDir ? () => navigate(entry.path) : undefined}
        onDragStart={(event) => {
          const payload: LocalDragPayload = {
            path: entry.path,
            name: entry.name,
            isDir,
            size: entry.size,
          }
          const dataTransfer = event.dataTransfer
          if (dataTransfer !== null) {
            // 拖拽源声明 copy；drop 端（Task 9）只决定 dropEffect。
            dataTransfer.effectAllowed = 'copy'
            dataTransfer.setData(LOCAL_DRAG_MIME, JSON.stringify(payload))
          }
        }}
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
      </div>
    )
  }

  const skeletonRows = Array.from({ length: 5 }, (_, index) => (
    <div key={index} className="sftp-row skeleton" aria-hidden="true">
      <span className="sftp-skel-icon" />
      <span className="sftp-skel-name" />
      <span className="sftp-skel-meta short" />
    </div>
  ))

  // 面包屑：(path 未就绪时为空)。根按钮可导航；crumbs 逐级累计路径。
  const breadcrumb = path === null ? null : localPathCrumbs(path)
  const parent = path === null ? null : parentLocalPath(path)
  const failure = homeError ?? error

  return (
    <div
      className="local-browser"
      data-testid="local-browser"
      data-path={path ?? ''}
      aria-busy={loading}
    >
      <div className="sftp-toolbar">
        <nav className="sftp-breadcrumb" aria-label={t('sftp.localPath')}>
          <button
            type="button"
            className="sftp-crumb sftp-parent"
            aria-label={t('sftp.parent')}
            title={t('sftp.parent')}
            disabled={parent === null}
            onClick={() => {
              if (parent !== null) navigate(parent)
            }}
          >
            ..
          </button>
          {breadcrumb !== null && (
            <>
              <button
                type="button"
                className={`sftp-crumb${path === breadcrumb.root ? ' current' : ''}`}
                aria-label={breadcrumb.root}
                title={breadcrumb.root}
                aria-current={path === breadcrumb.root ? 'page' : undefined}
                onClick={() => navigate(breadcrumb.root)}
              >
                {breadcrumb.root}
              </button>
              {breadcrumb.crumbs.map((segment, index) => (
                <span key={segment.path} className="sftp-crumb-group">
                  {/* 根字符串已含尾分隔符：仅段间渲染分隔符（同 RemoteBrowser）。 */}
                  {index > 0 && (
                    <span className="sftp-crumb-sep" aria-hidden="true">
                      {breadcrumb.separator}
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
            </>
          )}
        </nav>
      </div>

      {loading ? (
        <div className="sftp-loading" data-testid="local-loading" aria-label={t('sftp.loading')}>
          {skeletonRows}
        </div>
      ) : failure !== null ? (
        <div className="sftp-list-state" data-testid="local-error">
          <span className="sftp-error-text" title={failure}>
            {homeError !== null
              ? t('sftp.localHomeError', { reason: failure })
              : t('sftp.localLoadError', { reason: failure })}
          </span>
          <button type="button" className="btn sftp-retry" onClick={retry}>
            {t('sftp.retry')}
          </button>
        </div>
      ) : entries.length === 0 ? (
        <div className="sftp-list-state" data-testid="local-empty">
          {t('sftp.empty')}
        </div>
      ) : (
        <div className="sftp-list" data-testid="local-list">
          {entries.map(renderRow)}
        </div>
      )}
    </div>
  )
}
