//! 远端目录树（F4 Task 3）：由远端浏览器工具栏“目录树”入口打开的应用内
//! 弹出层，绝对定位覆盖列表区，不永久占用窄栏宽度。
//!
//! - 懒加载：根目录与“当前路径链条”在面板打开/路径变化时按需拉取
//!   （`remote_list` 经 `listRemoteDirectory`），其余目录仅在用户展开时请求；
//!   只显示目录（`is_dir` 且非链接），文件不进入树；已加载节点折叠再展开
//!   不重复请求；
//! - 当前路径：按路径段逐级展开祖先并展开当前目录本身（`aria-selected`
//!   标记当前节点）；点击节点经 `onNavigate` 导航远端浏览器当前路径，
//!   与面包屑/列表共存；
//! - 节点状态：path/name/children/loading/error；空目录显示空态；读取失败
//!   显示分类外文案 + 原始错误 title + 重试按钮；
//! - 防护：仅接受安全名称；忽略自身/祖先/重复路径；路径深度、单节点子项
//!   与总节点数有上限，超出时显示提示；sessionId/context 变化由外层重挂载
//!   （或 key）重置整棵树；
//! - 交互：Esc/点外关闭、关闭按钮；关闭后焦点返回工具栏入口（由父组件
//!   执行）；role=tree/treeitem、aria-expanded/selected；键盘方向键移动/
//!   展开折叠、Home/End、Enter/Space 导航（roving tabindex）。

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronRight, Folder, X } from 'lucide-react'
import { isSafeEntryName, joinRemotePath } from './dragDrop'
import { sortDirectoryEntries } from './sorting'
import { listRemoteDirectory } from './transferApi'
import { isUpdatePromptOpen } from '../update/updateStore'
import { isQuickCommandPaletteOpen } from '../../components/quickCommandPaletteGuard'

/** 远端根路径（树的固定根节点）。 */
const ROOT_PATH = '/'

/** 树深度上限（按路径段计数；防御服务器返回循环/异常路径）。 */
export const MAX_TREE_DEPTH = 64
/** 单节点子目录上限。 */
export const MAX_TREE_CHILDREN = 1000
/** 整棵树创建节点上限（含未展开节点）。 */
export const MAX_TREE_NODES = 2000

interface TreeNode {
  path: string
  name: string
  expanded: boolean
  loading: boolean
  loaded: boolean
  error: string | null
  children: string[]
  /** 服务器原始条目数（含文件/链接/被过滤名称）：区分空目录与仅含文件目录。 */
  rawEntryCount: number
  limitReached: boolean
}

export interface RemoteDirectoryTreeProps {
  /** 面板元素 id（工具栏 aria-controls 引用）。 */
  id?: string
  /** 后端会话号；变化时由父组件以 key 重挂载本组件。 */
  sessionId: number
  /** 远端浏览器当前路径（自动展开并标记选中）。 */
  currentPath: string
  /** 点击节点/Enter/Space：导航远端浏览器当前路径。 */
  onNavigate: (path: string) => void
  /** Esc/点外/关闭按钮：关闭面板（父组件负责焦点返回入口）。 */
  onClose: () => void
}

function createNode(path: string, name: string): TreeNode {
  return {
    path,
    name,
    expanded: false,
    loading: false,
    loaded: false,
    error: null,
    children: [],
    rawEntryCount: 0,
    limitReached: false,
  }
}

/** 路径段数（`/` 为 0）。 */
function pathDepth(path: string): number {
  return path.split('/').filter((segment) => segment !== '').length
}

/** 路径末段名称（根返回 `/`）。 */
function pathName(path: string): string {
  if (path === ROOT_PATH) return ROOT_PATH
  const index = path.lastIndexOf('/')
  return index < 0 ? path : path.slice(index + 1)
}

/** 父路径（根保持 `/`）。 */
function parentPath(path: string): string {
  if (path === ROOT_PATH) return ROOT_PATH
  const index = path.lastIndexOf('/')
  return index <= 0 ? ROOT_PATH : path.slice(0, index)
}

/** `candidate` 是否为 `path` 自身或祖先（循环路径防护）。 */
function isPathAncestor(candidate: string, path: string): boolean {
  if (candidate === ROOT_PATH) return path !== ROOT_PATH
  return path === candidate || path.startsWith(`${candidate}/`)
}

/** IPC 错误 → 文本（Tauri 拒绝值为字符串，前端 Error 取 message）。 */
function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

export default function RemoteDirectoryTree({
  id,
  sessionId,
  currentPath,
  onNavigate,
  onClose,
}: RemoteDirectoryTreeProps) {
  const { t } = useTranslation()
  const panelRef = useRef<HTMLDivElement | null>(null)
  // 关闭回调经 ref 供全局 Esc/点外监听读取，避免重新注册监听。
  const onCloseRef = useRef(onClose)
  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])

  const [nodes, setNodes] = useState<Record<string, TreeNode>>(() => ({
    [ROOT_PATH]: createNode(ROOT_PATH, ROOT_PATH),
  }))
  // roving tabindex：仅一个 treeitem 可 Tab 进入；打开时焦点落在根节点。
  const [focusedPath, setFocusedPath] = useState(ROOT_PATH)
  // 重试成功后触发当前路径链条重新展开（祖先失败时恢复）。
  const [revealNonce, setRevealNonce] = useState(0)
  // 已成功加载的节点 → 子目录路径（折叠再展开不重复请求）。
  const loadedRef = useRef(new Map<string, string[]>())
  // 进行中的请求（展开/当前路径展开并发时共享同一 Promise）。
  const inflightRef = useRef(new Map<string, Promise<string[] | null>>())
  // 已计入上限的节点路径（保守计数：删除后不回收）。
  const countedPathsRef = useRef(new Set<string>([ROOT_PATH]))
  // 当前路径链展开的代际：路径变化/关闭/卸载后旧异步循环在下一个 await
  // 处停止，不再继续请求旧祖先。
  const revealGenerationRef = useRef(0)
  // 每次 revealPath 完成递增，供提交后的副作用把选中节点滚入视口。
  const [revealDone, setRevealDone] = useState(0)

  /** 拉取目录：缓存命中直接返回；失败写 error 并返回 null（可重试）。 */
  const loadNode = useCallback(
    (path: string, force = false): Promise<string[] | null> => {
      if (!force) {
        const cached = loadedRef.current.get(path)
        if (cached !== undefined) return Promise.resolve(cached)
        const pending = inflightRef.current.get(path)
        if (pending !== undefined) return pending
      }
      if (force) loadedRef.current.delete(path)
      setNodes((prev) => {
        const current = prev[path]
        if (current === undefined) return prev
        return { ...prev, [path]: { ...current, loading: true, error: null } }
      })

      const promise = (async (): Promise<string[] | null> => {
        try {
          const list = await listRemoteDirectory(sessionId, path)
          if (!Array.isArray(list)) throw new Error(t('sftp.invalidResponse'))
          // 只保留目录：文件、链接类条目与不安全名称不进入树（避免跟随
          // 链接形成循环）。
          const directories = list.filter(
            (entry) =>
              entry.is_dir &&
              entry.is_symlink !== true &&
              isSafeEntryName(entry.name),
          )
          const sorted = sortDirectoryEntries(
            directories,
            { key: 'name', direction: 'asc' },
            () => undefined,
          )
          const children: string[] = []
          const seen = new Set<string>()
          let limitReached = false
          for (const entry of sorted) {
            const childPath = joinRemotePath(path, entry.name)
            // 自身/祖先/重复路径不进入树（服务器路径循环防护）。
            if (
              childPath === path ||
              seen.has(childPath) ||
              isPathAncestor(childPath, path)
            ) {
              continue
            }
            if (
              pathDepth(childPath) > MAX_TREE_DEPTH ||
              children.length >= MAX_TREE_CHILDREN
            ) {
              limitReached = true
              continue
            }
            if (!countedPathsRef.current.has(childPath)) {
              if (countedPathsRef.current.size >= MAX_TREE_NODES) {
                limitReached = true
                break
              }
              countedPathsRef.current.add(childPath)
            }
            seen.add(childPath)
            children.push(childPath)
          }
          loadedRef.current.set(path, children)
          setNodes((prev) => {
            const next: Record<string, TreeNode> = { ...prev }
            for (const childPath of children) {
              const existing = next[childPath]
              next[childPath] =
                existing === undefined
                  ? createNode(childPath, pathName(childPath))
                  : { ...existing, name: pathName(childPath) }
            }
            const current = next[path] ?? createNode(path, pathName(path))
            next[path] = {
              ...current,
              loading: false,
              loaded: true,
              error: null,
              children,
              rawEntryCount: list.length,
              limitReached,
            }
            return next
          })
          return children
        } catch (reason) {
          setNodes((prev) => {
            const current = prev[path]
            if (current === undefined) return prev
            return {
              ...prev,
              [path]: {
                ...current,
                loading: false,
                loaded: false,
                error: errorText(reason),
              },
            }
          })
          return null
        } finally {
          inflightRef.current.delete(path)
        }
      })()

      inflightRef.current.set(path, promise)
      return promise
    },
    [sessionId, t],
  )

  /** 展开节点并（首次）拉取子目录；失败节点等待显式重试。 */
  const expandNode = useCallback(
    (node: TreeNode): void => {
      setNodes((prev) => {
        const current = prev[node.path]
        if (current === undefined || current.expanded) return prev
        return { ...prev, [node.path]: { ...current, expanded: true } }
      })
      if (
        !loadedRef.current.has(node.path) &&
        node.error === null &&
        !node.loading
      ) {
        void loadNode(node.path)
      }
    },
    [loadNode],
  )

  const collapseNode = useCallback((path: string): void => {
    setNodes((prev) => {
      const current = prev[path]
      if (current === undefined || !current.expanded) return prev
      return { ...prev, [path]: { ...current, expanded: false } }
    })
  }, [])

  // 当前路径链条：根与逐级祖先/当前目录自动展开并加载；兄弟分支不请求。
  // `generation` 在路径变化/关闭/卸载后失效，旧循环不得继续请求更深祖先。
  const revealPath = useCallback(
    async (generation: number): Promise<void> => {
      const isCurrent = (): boolean =>
        revealGenerationRef.current === generation
      setNodes((prev) => {
        const root = prev[ROOT_PATH]
        if (root === undefined || root.expanded) return prev
        return { ...prev, [ROOT_PATH]: { ...root, expanded: true } }
      })
      let children = await loadNode(ROOT_PATH)
      if (!isCurrent()) return
      let prefix = ''
      for (const segment of currentPath.split('/')) {
        if (segment === '') continue
        prefix = `${prefix}/${segment}`
        // 捕获本轮路径：异步 updater 不得读取后续迭代会改写的 prefix。
        const nodePath = prefix
        if (
          children === null ||
          !isCurrent() ||
          !children.includes(nodePath)
        ) {
          return
        }
        setNodes((prev) => {
          const node = prev[nodePath]
          if (node === undefined || node.expanded) return prev
          return { ...prev, [nodePath]: { ...node, expanded: true } }
        })
        children = await loadNode(nodePath)
        if (!isCurrent()) return
      }
      setRevealDone((done) => done + 1)
    },
    [currentPath, loadNode],
  )

  useEffect(() => {
    const generation = revealGenerationRef.current + 1
    revealGenerationRef.current = generation
    // oxlint-disable-next-line react/set-state-in-effect -- 展开当前路径链需先落展开/loading 态再异步拉取
    void revealPath(generation)
    return () => {
      // 新一轮展开或卸载：旧循环在下一个 await 后停止。
      revealGenerationRef.current += 1
    }
  }, [revealPath, revealNonce])

  // revealPath 完成（DOM 已提交）后把选中节点滚入视口；jsdom 测试环境需 mock。
  useEffect(() => {
    if (revealDone === 0) return
    const selected = Array.from(
      panelRef.current?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? [],
    ).find((item) => item.getAttribute('data-tree-path') === currentPath)
    selected?.scrollIntoView({ block: 'nearest' })
  }, [revealDone, currentPath])

  /** 重试失败节点；成功后再展开当前路径链条（祖先恢复场景）。 */
  const retryNode = (path: string): void => {
    void loadNode(path, true).then((children) => {
      if (children !== null) setRevealNonce((nonce) => nonce + 1)
    })
  }

  // 打开面板时焦点进入树（根节点为初始 tabindex=0）。
  useEffect(() => {
    const item = panelRef.current?.querySelector<HTMLElement>(
      '[role="treeitem"][tabindex="0"]',
    )
    item?.focus()
  }, [])

  // Esc / 点外关闭；焦点返回入口按钮由父组件 onClose 统一执行。
  // M2c Task 3 复审：命令面板/覆盖层打开期间让出——Esc 归面板（只关面板），
  // 树保持打开（面板关闭后回到原树）；点外也不关闭树，避免面板内交互
  // 误关背景树。
  useEffect(() => {
    const handleMouseDown = (event: MouseEvent): void => {
      if (isUpdatePromptOpen()) return
      if (isQuickCommandPaletteOpen()) return
      const target = event.target
      if (!(target instanceof Element)) return
      if (panelRef.current?.contains(target) === true) return
      // 入口按钮自身的点击由工具栏 toggle 处理，避免先关后开。
      if (target.closest('[data-sftp-tree-trigger]') !== null) return
      onCloseRef.current()
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      // 系统级更新提示优先：不关闭树、不拦截事件。
      if (isUpdatePromptOpen()) return
      // 命令面板/alertdialog/覆盖层打开时让出 Esc（事件时 DOM 判断）。
      if (isQuickCommandPaletteOpen()) return
      if (document.querySelector('[role="alertdialog"]') !== null) return
      if (document.querySelector('.overlay-backdrop') !== null) return
      event.stopPropagation()
      onCloseRef.current()
    }
    window.addEventListener('mousedown', handleMouseDown)
    window.addEventListener('keydown', handleKeyDown, true)
    return () => {
      window.removeEventListener('mousedown', handleMouseDown)
      window.removeEventListener('keydown', handleKeyDown, true)
    }
  }, [])

  /** 当前可见 treeitem（文档顺序；用于方向键/Home/End 移动）。 */
  const visibleItems = (): HTMLElement[] =>
    Array.from(
      panelRef.current?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? [],
    )

  const focusItem = (path: string | undefined): void => {
    if (path === undefined) return
    const item = visibleItems().find(
      (candidate) => candidate.getAttribute('data-tree-path') === path,
    )
    item?.focus()
  }

  const handleNodeKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
    path: string,
  ): void => {
    if (event.target !== event.currentTarget) return
    const node = nodes[path]
    if (node === undefined) return
    const items = visibleItems()
    const index = items.findIndex(
      (item) => item.getAttribute('data-tree-path') === path,
    )
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault()
        focusItem(
          items[Math.min(index + 1, items.length - 1)]?.getAttribute(
            'data-tree-path',
          ) ?? undefined,
        )
        break
      case 'ArrowUp':
        event.preventDefault()
        focusItem(
          items[Math.max(index - 1, 0)]?.getAttribute('data-tree-path') ??
            undefined,
        )
        break
      case 'Home':
        event.preventDefault()
        focusItem(items[0]?.getAttribute('data-tree-path') ?? undefined)
        break
      case 'End':
        event.preventDefault()
        focusItem(
          items[items.length - 1]?.getAttribute('data-tree-path') ?? undefined,
        )
        break
      case 'ArrowRight':
        event.preventDefault()
        if (!node.expanded) {
          expandNode(node)
        } else {
          const next = items[index + 1]
          if (next !== undefined && next.getAttribute('data-tree-parent') === path) {
            next.focus()
          }
        }
        break
      case 'ArrowLeft':
        event.preventDefault()
        if (node.expanded) {
          collapseNode(path)
        } else if (path !== ROOT_PATH) {
          focusItem(parentPath(path))
        }
        break
      case 'Enter':
      case ' ':
        event.preventDefault()
        // Enter/Space 归树导航，不再冒泡到 App 全局键位（D-FAIL-1：
        // 已建立态全局 Enter 会触发“新开”并新建/接通第二个会话）。
        event.stopPropagation()
        onNavigate(path)
        break
      default:
        break
    }
  }

  /** 行点击：仅当前 treeitem 自身响应（子节点/状态行的冒泡不导航）。 */
  const handleNodeClick = (
    event: ReactMouseEvent<HTMLDivElement>,
    path: string,
  ): void => {
    if (event.target !== event.currentTarget) {
      const item = (event.target as Element).closest('[role="treeitem"]')
      if (item !== event.currentTarget) return
    }
    onNavigate(path)
  }

  const renderStatus = (path: string, depth: number): ReactNode => {
    const node = nodes[path]
    if (node === undefined) return null
    const indent = 4 + (depth + 1) * 14
    if (node.loading) {
      return (
        <div
          className="sftp-tree-status"
          data-testid="remote-tree-loading"
          role="status"
          aria-live="polite"
          style={{ paddingLeft: indent }}
        >
          {t('sftp.loading')}
        </div>
      )
    }
    if (node.error !== null) {
      return (
        <div
          className="sftp-tree-status error"
          data-testid="remote-tree-error"
          role="status"
          aria-live="polite"
          title={node.error}
          style={{ paddingLeft: indent }}
          onClick={(event) => event.stopPropagation()}
        >
          <span>{t('sftp.loadError', { reason: node.error })}</span>
          <button
            type="button"
            className="sftp-tree-retry"
            onClick={() => retryNode(path)}
          >
            {t('sftp.retry')}
          </button>
        </div>
      )
    }
    // 原始列表为空才是“空目录”；仅有文件/被过滤条目时是“无子目录”。
    if (node.loaded && node.rawEntryCount === 0) {
      return (
        <div
          className="sftp-tree-status"
          data-testid="remote-tree-empty"
          role="status"
          aria-live="polite"
          style={{ paddingLeft: indent }}
        >
          {t('sftp.treeEmpty')}
        </div>
      )
    }
    if (
      node.loaded &&
      node.children.length === 0 &&
      !node.limitReached &&
      node.rawEntryCount > 0
    ) {
      return (
        <div
          className="sftp-tree-status"
          data-testid="remote-tree-no-subdirs"
          role="status"
          aria-live="polite"
          style={{ paddingLeft: indent }}
        >
          {t('sftp.treeNoSubdirs')}
        </div>
      )
    }
    return null
  }

  const renderNode = (path: string, depth: number): ReactNode => {
    const node = nodes[path]
    if (node === undefined) return null
    const selected = path === currentPath
    const toggleTitle = node.expanded
      ? t('sftp.treeCollapse', { name: node.name })
      : t('sftp.treeExpand', { name: node.name })
    return (
      <div
        key={path}
        className="sftp-tree-node"
        role="treeitem"
        aria-label={node.name}
        aria-level={depth + 1}
        aria-expanded={node.expanded}
        aria-selected={selected}
        aria-busy={node.loading}
        tabIndex={focusedPath === path ? 0 : -1}
        data-tree-path={path}
        data-tree-parent={path === ROOT_PATH ? undefined : parentPath(path)}
        onFocus={(event) => {
          // focus 冒泡：仅被聚焦的 treeitem 自己更新 roving 焦点，避免
          // 祖先节点依次覆盖 focusedPath（最终总是根节点）。
          if (event.target !== event.currentTarget) return
          setFocusedPath(path)
        }}
        onClick={(event) => handleNodeClick(event, path)}
        onKeyDown={(event) => handleNodeKeyDown(event, path)}
      >
        <div
          className="sftp-tree-row"
          style={{ paddingLeft: 4 + depth * 14 }}
        >
          <span
            className="sftp-tree-toggle"
            data-expanded={node.expanded ? 'true' : 'false'}
            title={toggleTitle}
            aria-hidden="true"
            onClick={(event) => {
              event.stopPropagation()
              if (node.expanded) collapseNode(path)
              else expandNode(node)
            }}
          >
            <ChevronRight size={12} strokeWidth={1.5} />
          </span>
          <Folder
            size={14}
            strokeWidth={1.5}
            aria-hidden="true"
            className="sftp-tree-icon"
          />
          <span className="sftp-tree-name" title={path}>
            {node.name}
          </span>
        </div>
        {node.expanded && (
          <div className="sftp-tree-group" role="group">
            {renderStatus(path, depth)}
            {node.loaded &&
              node.error === null &&
              node.children.map((childPath) => renderNode(childPath, depth + 1))}
            {node.limitReached && node.loaded && node.error === null && (
              <div
                className="sftp-tree-status"
                data-testid="remote-tree-limit"
                style={{ paddingLeft: 4 + (depth + 1) * 14 }}
              >
                {t('sftp.treeLimit')}
              </div>
            )}
          </div>
        )}
      </div>
    )
  }

  return (
    <div
      id={id}
      ref={panelRef}
      className="sftp-tree-panel"
      data-testid="remote-tree-panel"
      role="dialog"
      aria-modal="false"
      aria-label={t('sftp.treePanelLabel')}
    >
      <div className="sftp-tree-header">
        <span className="sftp-tree-title">{t('sftp.treeTitle')}</span>
        <button
          type="button"
          className="row-btn sftp-tree-close"
          aria-label={t('sftp.treeClose')}
          title={t('sftp.treeClose')}
          onClick={() => onClose()}
        >
          <X size={14} strokeWidth={1.5} />
        </button>
      </div>
      <div className="sftp-tree-scroll">
        <div role="tree" aria-label={t('sftp.treePanelLabel')}>
          {renderNode(ROOT_PATH, 0)}
        </div>
      </div>
    </div>
  )
}