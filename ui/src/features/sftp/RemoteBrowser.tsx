//! 远端浏览器（M2a Task 7）：挂入 SftpPanel 内容区（Task 6 交接的
//! `{hostId, sessionId}` 上下文）。
//!
//! - 列表：`remote_list` 拉取当前路径；进入目录才拉取子内容（懒加载、无预取）；
//!   行 = 图标（Folder/File）+ 名称（单行 ellipsis、title 全名）+ 大小
//!   （等宽 dim、右对齐）+ 修改时间（完整日期，dim）；
//! - 排序（Task 15）：默认名称升序（大小写不敏感自然序，目录与文件混排）；
//!   排序栏可切换名称/修改时间与升降序，状态为组件会话内状态，导航/刷新
//!   保留、卸载重置；mtime 缺失固定末尾，同值以名称升序作次级键；
//! - 导航：组件内维护当前路径；面包屑根 `/` 与路径段逐级可点，`..` 上级
//!   按钮（根处禁用）；工具栏提供可编辑路径入口（权限拒绝等起始路径不可
//!   读取时的恢复路径）；
//! - 管理动作（行悬停图标 + 应用内右键菜单，禁止原生 prompt/confirm）：
//!   新建目录/重命名走 TextPromptDialog（非空/不含 `/`）；重命名先用
//!   `remote_stat_exists` 预检目标，已存在时经 danger ConfirmDialog 二次
//!   确认（显示源/目标完整路径）后才覆盖；删除走 ConfirmDialog（完整路径、
//!   文件/目录分别措辞），目录删除前重新读取父目录复核顶层条目类型，防止
//!   symlink 替换导致递归删除越界；
//! - 状态：loading 骨架、empty（此目录为空）、error（按权限/SFTP 不可用/
//!   其他分类的 i18n 原因 + 原始错误 title + 重试）；工具栏显式刷新用于
//!   动作结果不确定后的对账，刷新不复位动作错误条；
//! - 拖拽源（F5 Task 3 起 Pointer Events）：文件行按下并移动超过阈值后可
//!   拖到本地栏；载荷为 `{path,name,is_dir,size}`。目录行不可拖拽；HTML5
//!   draggable/dataTransfer 已移除（Windows 上 Tauri 系统拖入处理器使其不可用）。
//! - drop 目标（Pointer Events）：接收本地源文件，按 Upload 入队；目标目录
//!   为落点目录行路径，文件行/空白区取当前远端路径；入栏高亮由 DualPane 按
//!   `data-drag-over` 呈现。
//! - 系统资源管理器拖入（F5 Task 3）：DualPane 的窗口级拖放路由把落点在
//!   本栏的 OS 路径交给 `onSystemUploadReady` 登记的处理器；逐项
//!   `local_probe_entry` 复核（不存在/链接类跳过），目录递归复用
//!   collectDirectoryTree，冲突与 applyAll 复用 F4 批量上传语义，空目录建
//!   目录，结果以批次提示条呈现并刷新当前列表。
//! - 在资源管理器中显示（F5 Task 3）：行右键菜单只对“已有本地副本”的远端
//!   文件提供入口（下载历史中最近一条 done 的 localPath）；无副本、`.part`、
//!   非 Windows 均以行内提示说明，不伪造拖出。
//! - 临时文件清理（F2b Task 2）：工具栏“清理临时文件”按钮扫描当前远端
//!   目录中由本应用生成的 `.part`，候选默认全选；确认后只删除勾选项并
//!   刷新列表；会话号无效（未建立/断开）时按钮禁用并以 title 说明原因。
//! - 视图上下文（F3 Task 1）：按 contextKey 恢复/写回 remotePath、
//!   remoteSort 与 `.sftp-list` 滚动位置；有保存路径直接加载，否则 `/`；
//!   读取失败保留该路径供重试；contextKey/sessionId 变化由外层 key 重挂载。
//! - 多选与批量操作（F4 Task 1/2）：选择模式显示逐行复选框（文件与目录
//!   均可勾选）；工具栏全选/清空/已选数量；“下载选中”对文件逐项
//!   enqueueTransferWithConflict（沿用 onConflict），对目录递归收集后先建
//!   本地目录（父先建、空目录建）再按相对结构逐文件入队（整批共用一次性
//!   applyToAll 包装器）；不处理远端 symlink 边界（无元数据，按列表类型
//!   展开，深度/节点超限兜底）；“删除选中”仅文件，应用内 ConfirmDialog
//!   （数量 + 路径）后逐项 remote_remove(isDir=false)，部分失败保留失败项
//!   选中并刷新列表。选择按 contextKey 隔离，路径变化由 store 清空本侧选择。
//! - 直接下载入口（F5 Task 5b R1 / H1 R4）：单栏浏览态（`directDownloadEnabled`）
//!   每个文件/目录行常显一个行内“下载”按钮（不依赖悬停），另有右键“下载”与
//!   文件行双击下载；与批量下载共用 `runDownloadEntries` 主体（收集/递归/冲突/
//!   提示），单条使用 onConflict 且不读写选择集、不切换选择模式；下载目录未
//!   就绪或批量进行中时入口禁用并说明原因；双栏保持默认 false，不新增入口。
//!   行可聚焦（roving）：Enter 目录=导航/文件=直接下载，Shift+F10/ContextMenu
//!   打开行菜单；列表空白区可聚焦并以快捷键打开空白菜单（M2 共享 ContextMenu）。
//! - 名称过滤与隐藏开关（F5 Task 1）：工具栏下方独立一行，按 contextKey
//!   保存 remoteNameFilter/remoteShowHidden（popout 持久化）。过滤为大小写
//!   不敏感子串、不 trim 输入、空串显示全部，在排序前应用（排序只作用于
//!   可见项）；隐藏按名称以 `.` 开头判定（远端无隐藏属性，不为此改 core）。
//!   默认显示隐藏文件。过滤/隐藏变化后从选择集移除不可见路径；全选只选
//!   可见项；批量下载/删除只作用于可见选择。切换目录清空名称过滤（隐藏
//!   开关保留）；空态区分“无匹配结果”与“无可见文件”。目录树只导航，
//!   不应用过滤/隐藏。
//! - 大目录虚拟滚动（F5 Task 2）：固定行高 36px、overscan 8 行，只渲染
//!   视口 + overscan；上下占位保持总高度（行数 × 36px）。视口高度由
//!   `ResizeObserver` 跟踪，不可用（jsdom/未测量）固定回退 50 行。排序/
//!   过滤/选择/全选/批量/右键菜单/拖拽仍基于完整 `sortedEntries`，渲染
//!   切片只影响 DOM；目录切换回到顶部，刷新/重挂载保留滚动位置。
//! - 权限/属主与链接（F5 Task 4）：行内展示 `rwxr-xr-x` 权限串（八进制与
//!   `uid:gid` 在 title/权限对话框，只展示不提供 chown）；权限对话框接受
//!   八进制或 9 位权限串，非法值客户端拒绝、服务器失败保留对话框；链接
//!   条目不提供权限修改（不跟随链接）。目录树与批量下载按 `is_symlink`
//!   跳过链接，不展开/不递归。
//! - 删除对账（F5 Task 4）：目录递归删除失败后刷新当前/父目录，重新列出
//!   目标剩余项并保留错误摘要，提供重试/关闭；重试前重新确认目标仍是目录
//!   （非链接）。`remainingKnown` 与 `typeChanged` 独立：子项读取失败不显示
//!   “已无剩余项”，读取失败也不会被误判为类型变化；目标消失用中性提示；
//!   核对/重试进行中禁用关闭与 Esc，不把部分删除显示为成功。

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import { useTranslation } from 'react-i18next'
import {
  Download,
  Eraser,
  Eye,
  EyeOff,
  File as FileIcon,
  Folder,
  FolderPlus,
  FolderSearch,
  FolderTree,
  KeyRound,
  Pencil,
  RotateCw,
  Search,
  Trash2,
  X,
} from 'lucide-react'
import ConfirmDialog from '../../components/ConfirmDialog'
import ContextMenu, { type ContextMenuEntry } from '../../components/ContextMenu'
import TextPromptDialog from '../../components/TextPromptDialog'
import DeleteReconcileDialog, {
  type DeleteReconcileState,
} from './DeleteReconcileDialog'
import RemotePermissionDialog from './RemotePermissionDialog'
import { formatModeOctal, formatModeString, formatOwner } from './permissions'
import SortControls from './SortControls'
import PartCleanupDialog from './PartCleanupDialog'
import RemoteDirectoryTree from './RemoteDirectoryTree'
import { protectedPartPaths, type PartDeleteFailure } from './partCleanup'
import {
  filterDirectoryEntries,
  isRemoteEntryHidden,
} from './filter'
import { formatBytes, formatRemoteMtime } from './format'
import { sortDirectoryEntries, type SortState } from './sorting'
import {
  getSftpViewContext,
  normalizeContextKey,
  updateSftpViewContext,
  useSftpViewContextStore,
} from './sftpViewContext'
import { useTransferStore, type EnqueueRequest } from './transferStore'
import { useTransferHistoryStore } from './transferHistory'
import {
  dropTargetDirectory,
  isLocalDragPayload,
  isSafeEntryName,
  joinLocalPath,
  joinRemotePath,
  type DropNotice,
  type RemoteDragPayload,
} from './dragDrop'
import { beginInternalDrag, registerInternalDropHandler } from './pointerDrag'
import {
  basenameOfSystemPath,
  classifyProbeError,
  classifyRevealError,
  isPartPath,
  relativeSystemPath,
  revealFailureKey,
} from './systemDrag'
import {
  chmodRemote,
  createBatchConflictHandler,
  createLocalDirectory,
  enqueueTransferWithConflict,
  listLocalDirectory,
  listRemoteDirectory,
  mkdirRemote,
  probeLocalEntry,
  remotePathExists,
  removeRemote,
  renameRemote,
  revealLocalPath,
  type ConflictHandler,
  type LocalProbeEntry,
  type RemoteEntry,
  type TransferAddResult,
  type TransferJob,
} from './transferApi'
import {
  MAX_RECURSION_DEPTH,
  MAX_RECURSION_NODES,
  RECURSIVE_INVALID_LISTING,
  RecursionLimitError,
  collectDirectoryTree,
  resolveLocalTarget,
  resolveRemoteTarget,
} from './directoryTransfer'
import { SFTP_ROW_HEIGHT, useVirtualList } from './virtualList'

export interface RemoteBrowserProps {
  /** 视图上下文键（缺省 default；用于路径/排序/滚动隔离）。 */
  contextKey?: string
  /** 传输 store 的主机身份（入队登记与重启恢复门控用）。 */
  hostId: string | null
  /** 后端 u64 会话号（SftpPanel 已校验为正安全整数）。 */
  sessionId: number
  /** 冲突处理回调（T10 以 ConflictDialog 注入；缺省时提示且不入队）。 */
  onConflict?: ConflictHandler
  /** 对侧（本地）当前路径；缺省表示不可用（批量下载禁用）。 */
  peerPath?: string
  /** 当前路径回传（DualPane 汇总后作为本地栏的 peerPath）。 */
  onPathChange?: (path: string | null) => void
  /** 对侧批量上传完成后的刷新信号（递增触发本栏重新拉取列表）。 */
  refreshSignal?: number
  /** 批量下载完成（DualPane 据此刷新本地栏）。 */
  onBatchDownloaded?: () => void
  /** 系统拖入上传处理器注册（DualPane 窗口级路由调用；卸载时传 null）。 */
  onSystemUploadReady?: (
    handler: ((paths: string[], targetDir: string) => void) | null,
  ) => void
  /** popout 不加载主窗历史：禁用远端 reveal 并提示回主窗（F5 R1 I3）。 */
  disableRemoteReveal?: boolean
  /**
   * 内部 Pointer 拖拽源开关（F5 Task 5b）：侧栏单栏没有本地对侧，
   * false 时行 pointerdown 不登记拖拽、不写 body class/载荷；
   * 系统资源管理器拖入、下载、权限、右键、reveal 不受影响。
   */
  internalDragEnabled?: boolean
  /**
   * peerPath 未就绪时下载按钮的禁用说明（F5 Task 5b：单栏下载目录
   * 不可用）；缺省保持既有的“本地当前路径不可用”文案。
   */
  peerPathUnavailableReason?: string
  /**
   * 浏览态直接下载入口（F5 Task 5b R1）：单栏为 true，文件/目录行提供
   * 行内下载动作、右键“下载”与文件行双击下载；双栏保持默认 false，
   * 不新增入口（继续使用拖拽与选择模式批量路径）。
   */
  directDownloadEnabled?: boolean
}

/** 批量操作结果提示：成功/部分失败（含原始错误 title）。 */
interface BatchNotice {
  kind: 'success' | 'partial' | 'info'
  message: string
  detail?: string
}

/** 批量删除失败项：路径 + 原始错误（汇总展示/title）。 */
interface BatchDeleteFailure {
  path: string
  error: string
}

/** 打开的右键菜单：屏幕坐标 + 可访问名称 + 共享 ContextMenu 条目快照。 */
interface CtxMenu {
  x: number
  y: number
  label: string
  entries: ContextMenuEntry[]
}

/** 输入对话框上下文（新建目录/跳转路径无条目；重命名携带目标行）。 */
type PromptState =
  | { kind: 'mkdir' }
  | { kind: 'rename'; entry: RemoteEntry }
  | { kind: 'goto' }

/** 重命名覆盖确认上下文：源条目 + 已存在的目标完整路径。 */
interface PendingRename {
  source: RemoteEntry
  target: string
}

/** 列表错误分类：权限拒绝 / SFTP 不可用 / 其他（决定错误文案，避免只有重试）。 */
type LoadFailureKind = 'permission' | 'unavailable' | 'generic'

/** 删除对账时单次展示的剩余项上限（超出以计数提示，避免对话框卡顿）。 */
const DELETE_RECONCILE_LIST_LIMIT = 200

/** 跳转路径归一化：去掉重复/末尾 `/`，保留绝对路径语义。 */
function normalizeRemotePath(value: string): string {
  const parts = value.split('/').filter((part) => part !== '')
  return `/${parts.join('/')}`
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

/** 列表错误分类（后端 SshError Display 原文匹配；大小写不敏感）。 */
function classifyLoadFailure(reason: string): LoadFailureKind {
  const lower = reason.toLowerCase()
  if (lower.includes('permission denied') || lower.includes('access denied')) return 'permission'
  if (lower.includes('sftp')) return 'unavailable'
  return 'generic'
}

type RemoteBrowserViewProps = RemoteBrowserProps & { contextKey: string }

function RemoteBrowserView({
  contextKey,
  hostId,
  sessionId,
  onConflict,
  peerPath,
  onPathChange,
  refreshSignal,
  onBatchDownloaded,
  onSystemUploadReady,
  disableRemoteReveal = false,
  internalDragEnabled = true,
  peerPathUnavailableReason,
  directDownloadEnabled = false,
}: RemoteBrowserViewProps) {
  const { t } = useTranslation()
  // 当前 contextKey 的初始视图：有保存路径直接加载，否则远端根 `/`。
  const initialView = getSftpViewContext(contextKey)
  const [path, setPath] = useState(() => {
    const savedPath = initialView.remotePath
    return savedPath === undefined || savedPath === '' ? '/' : savedPath
  })
  const [entries, setEntries] = useState<RemoteEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [dropNotice, setDropNotice] = useState<DropNotice | null>(null)
  const [reloadToken, setReloadToken] = useState(0)
  const [sort, setSort] = useState<SortState>(initialView.remoteSort)
  // 名称过滤与隐藏开关（F5 Task 1）：按 contextKey 恢复/写回，默认显示
  // 隐藏文件以保持既有可见性。
  const [nameFilter, setNameFilter] = useState(initialView.remoteNameFilter)
  const [showHidden, setShowHidden] = useState(initialView.remoteShowHidden)
  const filterInputRef = useRef<HTMLInputElement | null>(null)
  const showHiddenButtonRef = useRef<HTMLButtonElement | null>(null)
  // 挂载时读取当前 contextKey 的滚动位置；列表加载成功后恢复一次。
  const scrollRestoreRef = useRef<number | null>(
    initialView.remoteScrollTop > 0 ? initialView.remoteScrollTop : null,
  )
  const [prompt, setPrompt] = useState<PromptState | null>(null)
  // “在资源管理器中显示”失败/无本地副本提示（F5 Task 3，行内展示）。
  const [revealNotice, setRevealNotice] = useState<DropNotice | null>(null)
  // 目录树弹出层（F4 Task 3）：不占栏宽，Esc/点外/关闭按钮关闭后焦点回入口。
  const [treeOpen, setTreeOpen] = useState(false)
  const treeButtonRef = useRef<HTMLButtonElement | null>(null)
  const treePanelId = useId()
  const [pendingDelete, setPendingDelete] = useState<RemoteEntry | null>(null)
  const [pendingRename, setPendingRename] = useState<PendingRename | null>(null)
  // 行/空白右键菜单（M2：迁移到共享 ContextMenu；关闭回焦来源行/列表）。
  const [menu, setMenu] = useState<CtxMenu | null>(null)
  const menuReturnRef = useRef<HTMLElement | null>(null)
  // roving 焦点行（I3c）：默认首行可 Tab；焦点进入行后随焦点移动。
  const [focusIndex, setFocusIndex] = useState(0)
  // 行元素引用（roving 焦点/虚拟窗口外聚焦）与待聚焦路径。
  const rowRefs = useRef(new Map<string, HTMLDivElement>())
  const pendingFocusPathRef = useRef<string | null>(null)
  // 权限修改（F5 Task 4）：目标行 + 进行态/服务器错误。失败保留对话框。
  const [permissionTarget, setPermissionTarget] = useState<RemoteEntry | null>(
    null,
  )
  const [permissionBusy, setPermissionBusy] = useState(false)
  const [permissionError, setPermissionError] = useState<string | null>(null)
  // 递归删除失败对账（F5 Task 4）：保留错误与剩余项；重试/关闭由对话框驱动。
  const [deleteReconcile, setDeleteReconcile] =
    useState<DeleteReconcileState | null>(null)
  // 对账/重试代次：关闭对话框或发起新一轮后，晚到的读取结果不得回写。
  const deleteReconcileSeqRef = useRef(0)
  // 对话框关闭后的焦点归还目标（打开动作的触发元素；行可能已删除时回退刷新）。
  const permissionReturnFocusRef = useRef<HTMLElement | null>(null)
  const deleteReturnFocusRef = useRef<HTMLElement | null>(null)
  const refreshButtonRef = useRef<HTMLButtonElement | null>(null)
  // 清理对话框：打开时快照当前目录与传输保护路径，关闭后清空。
  const [cleanup, setCleanup] = useState<{
    dir: string
    protectedPaths: string[]
  } | null>(null)
  const [cleanupNotice, setCleanupNotice] = useState<{
    deleted: number
    failed: number
  } | null>(null)
  // 多选与批量操作（F4 Task 1）：选择模式、进行态、结果提示与待删除快照。
  const [selecting, setSelecting] = useState(
    () => initialView.remoteSelectedPaths.length > 0,
  )
  const [batchBusy, setBatchBusy] = useState(false)
  const [batchNotice, setBatchNotice] = useState<BatchNotice | null>(null)
  const [pendingBatchDelete, setPendingBatchDelete] = useState<
    RemoteEntry[] | null
  >(null)
  // 选择只存路径；订阅当前 contextKey 的选择数组（滚动/列表更新不换引用）。
  const selectedPaths = useSftpViewContextStore(
    (state) =>
      state.contexts[contextKey]?.remoteSelectedPaths ??
      initialView.remoteSelectedPaths,
  )
  // 当前路径回传（ref 避免 DualPane 内联回调导致 effect 反复执行）。
  const onPathChangeRef = useRef(onPathChange)
  useEffect(() => {
    onPathChangeRef.current = onPathChange
  }, [onPathChange])
  useEffect(() => {
    onPathChangeRef.current?.(path)
  }, [path])
  // 对侧批量上传完成：递增信号触发当前目录重新拉取（保留路径/排序/选择）。
  const refreshSignalRef = useRef(refreshSignal ?? 0)
  useEffect(() => {
    const signal = refreshSignal ?? 0
    if (signal === refreshSignalRef.current) return
    refreshSignalRef.current = signal
    setLoading(true)
    setError(null)
    setReloadToken((token) => token + 1)
  }, [refreshSignal])
  // 批量异步完成时用于判断目录是否已切换（M3：不覆盖新目录的选择）。
  const pathRef = useRef(path)
  useEffect(() => {
    pathRef.current = path
  }, [path])
  const batchHintId = useId()
  /** 行内直接下载禁用原因（visually-hidden）的 id 前缀：行按钮与右键项共用。 */
  const downloadReasonIdPrefix = useId()

  /** 重新拉取当前路径（动作成功后 / error 重试 / 工具栏刷新）：回到 loading
   * 态；不重置动作错误条（显式刷新用于动作结果不确定后的对账）。 */
  const reload = (): void => {
    setLoading(true)
    setError(null)
    setReloadToken((token) => token + 1)
  }

  /** 切换目录（清空动作错误与旧列表；同路径点击不重复拉取）。 */
  const navigate = (next: string): void => {
    if (next === path) return
    // 路径写回当前上下文；新目录从顶部开始，旧滚动不再恢复。
    // 名称过滤随目录切换清空（新目录沿用旧过滤会只剩空态）；隐藏开关是
    // 显示偏好，跨目录保留。
    const clearingFilter = nameFilter !== ''
    updateSftpViewContext(contextKey, {
      remotePath: next,
      remoteScrollTop: 0,
      ...(clearingFilter ? { remoteNameFilter: '' } : {}),
    })
    if (clearingFilter) setNameFilter('')
    // 新目录从顶部开始：清空虚拟滚动内存位置（旧列表节点随后卸载）。
    resetVirtualScroll()
    scrollRestoreRef.current = null
    setLoading(true)
    setError(null)
    setActionError(null)
    setDropNotice(null)
    setCleanupNotice(null)
    setBatchNotice(null)
    setEntries([])
    setPath(next)
  }

  /** 关闭目录树：焦点返回工具栏入口（Esc/点外/关闭按钮统一路径）。
   * 下一拍聚焦：点外 mousedown 的浏览器默认聚焦发生在事件分发后，会覆盖
   * 同步 focus（F4 实机验收 D-FAIL-2），必须等默认行为完成后再聚焦。 */
  const closeTree = (): void => {
    setTreeOpen(false)
    window.setTimeout(() => {
      treeButtonRef.current?.focus()
    }, 0)
  }

  const toggleTree = (): void => {
    if (treeOpen) closeTree()
    else setTreeOpen(true)
  }

  /** 排序变化：组件状态 + 当前上下文写回（远端侧独立）。 */
  const changeSort = (next: SortState): void => {
    setSort(next)
    updateSftpViewContext(contextKey, { remoteSort: next })
  }

  // 当前路径列表：sessionId / path / 重试代次变化即拉取；卸载或切换时丢弃
  // 晚到的结果（防止旧目录响应覆盖新目录）。loading/error 的清理由触发方
  // （navigate/reload）在事件内完成，effect 只负责异步结果落位。
  useEffect(() => {
    let active = true
    listRemoteDirectory(sessionId, path)
      .then((list) => {
        if (!active) return
        // 线格式异常不把英文内部串暴露给用户（i18n 文案 + title 同文）。
        if (!Array.isArray(list)) {
          setEntries([])
          setError(t('sftp.invalidResponse'))
          setLoading(false)
          return
        }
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
  }, [sessionId, path, reloadToken, t])

  // 名称过滤先于排序（F5 Task 1）：过滤/隐藏只改变呈现，不修改 entries；
  // 排序只作用于可见项。导航/刷新改变 entries 后自动重新应用。
  const visibleEntries = useMemo(
    () =>
      filterDirectoryEntries(
        entries,
        { filter: nameFilter, showHidden },
        isRemoteEntryHidden,
      ),
    [entries, nameFilter, showHidden],
  )
  // 排序只作用于当前目录视图：复制后排序，不修改 IPC 返回数组的顺序。
  // 导航/刷新改变 entries 后自动重新应用；卸载即随组件状态重置。
  const sortedEntries = useMemo(
    () => sortDirectoryEntries(visibleEntries, sort, (entry) => entry.mtime),
    [visibleEntries, sort],
  )

  // —— 大目录虚拟滚动（F5 Task 2）——
  // 窗口以完整 `sortedEntries` 行数计算，只决定 DOM 渲染切片；排序/过滤/
  // 选择/全选/批量/右键菜单/拖拽仍读取完整列表。滚动位置按 contextKey 写回。
  const handleScrollTop = useCallback(
    (next: number): void => {
      updateSftpViewContext(contextKey, { remoteScrollTop: next })
    },
    [contextKey],
  )
  const {
    listRef: virtualListRef,
    range: virtualRange,
    handleScroll: handleVirtualScroll,
    scrollTo: scrollToVirtual,
    resetScroll: resetVirtualScroll,
  } = useVirtualList({
    count: sortedEntries.length,
    onScrollTopChange: handleScrollTop,
  })

  // 列表加载完成后恢复当前 contextKey 的滚动位置；读取失败保留待恢复值，
  // 重试成功后再应用。contextKey 变化由外层 key 重挂载，旧滚动不会带入。
  useLayoutEffect(() => {
    if (loading || error !== null) return
    const target = scrollRestoreRef.current
    if (target === null) return
    scrollRestoreRef.current = null
    scrollToVirtual(target)
  }, [loading, error, entries.length, scrollToVirtual])

  // roving 焦点跨虚拟窗口：目标行被渲染后聚焦（scrollToVirtual 已先滚入窗口）。
  useLayoutEffect(() => {
    const targetPath = pendingFocusPathRef.current
    if (targetPath === null) return
    const element = rowRefs.current.get(targetPath)
    if (element === undefined) return
    pendingFocusPathRef.current = null
    element.focus({ preventScroll: true })
  }, [virtualRange.start, virtualRange.end])

  // 右键菜单关闭/焦点/方向键/滚动关闭由共享 ContextMenu 承载（M2）：
  // 不再维护自绘菜单的 window 监听。

  const segments = remotePathSegments(path)
  const atRoot = path === '/'
  // 清理入口门控：会话号必须是正安全整数（断开/未建立时禁用并说明原因）。
  const sessionValid = Number.isSafeInteger(sessionId) && sessionId > 0
  const loadFailure: LoadFailureKind | null = error === null ? null : classifyLoadFailure(error)

  // —— 多选与目录递归（F4 Task 1/2）——
  const selectedSet = useMemo(() => new Set(selectedPaths), [selectedPaths])
  // 批量动作只作用于当前目录中确实存在的已选项；陈旧路径不参与动作。
  // F4 Task 2：目录与文件同样可勾选（目录按递归展开为文件任务）。
  const selectedEntries = useMemo(
    () => sortedEntries.filter((entry) => selectedSet.has(entry.path)),
    [sortedEntries, selectedSet],
  )
  const selectedCount = selectedEntries.length
  /** 批量删除仍仅支持文件（目录递归删除不在 Task 2 范围）。 */
  const selectedFileCount = selectedEntries.filter((entry) => !entry.is_dir).length
  // 下载/删除门控原因（M5：aria-describedby 提供读屏可读说明）。
  const downloadDisabledReason = !sessionValid
    ? t('sftp.batchSessionDownloadUnavailable')
    : peerPath === undefined
      ? (peerPathUnavailableReason ?? t('sftp.batchPeerUnavailableDownload'))
      : selectedCount === 0
        ? t('sftp.batchNoSelection')
        : batchBusy
          ? t('sftp.batchBusy')
          : undefined
  const deleteDisabledReason = !sessionValid
    ? t('sftp.batchSessionDeleteUnavailable')
    : selectedFileCount === 0
      ? t('sftp.batchNoFileSelection')
      : batchBusy
        ? t('sftp.batchBusy')
        : undefined

  /** 写入本侧选择（路径数组；不存条目对象）。 */
  const writeSelection = (paths: readonly string[]): void => {
    updateSftpViewContext(contextKey, { remoteSelectedPaths: paths })
  }

  /** 读取最新选择快照：同一事件循环内连续过滤变化时不以陈旧闭包为准。 */
  const readSelection = (): readonly string[] =>
    useSftpViewContextStore.getState().contexts[contextKey]
      ?.remoteSelectedPaths ?? initialView.remoteSelectedPaths

  /**
   * 过滤/隐藏变化后移除不可见路径（F5 Task 1）：不可见条目不得留在选择集
   * 中参与批量动作。列表尚未加载时不清理（避免加载期误清空恢复的选择）。
   */
  const pruneSelection = (
    nextFilter: string,
    nextShowHidden: boolean,
  ): void => {
    if (loading || error !== null) return
    const selected = readSelection()
    if (selected.length === 0) return
    const visible = new Set(
      filterDirectoryEntries(
        entries,
        { filter: nextFilter, showHidden: nextShowHidden },
        isRemoteEntryHidden,
      ).map((entry) => entry.path),
    )
    const kept = selected.filter((entryPath) => visible.has(entryPath))
    if (kept.length !== selected.length) writeSelection(kept)
  }

  /** 名称过滤变化：写回当前上下文 + 清理不可见选择。 */
  const applyNameFilter = (next: string): void => {
    if (next === nameFilter) return
    setNameFilter(next)
    updateSftpViewContext(contextKey, { remoteNameFilter: next })
    pruneSelection(next, showHidden)
  }

  /** 隐藏开关变化：写回当前上下文 + 清理不可见选择。 */
  const applyShowHidden = (next: boolean): void => {
    if (next === showHidden) return
    setShowHidden(next)
    updateSftpViewContext(contextKey, { remoteShowHidden: next })
    pruneSelection(nameFilter, next)
  }

  /** 清除名称过滤（清空按钮/Esc/空态动作）：保留隐藏开关与选择。 */
  const clearNameFilter = (): void => {
    applyNameFilter('')
    filterInputRef.current?.focus()
  }

  /**
   * F5 Task 1 R1：列表落位后按当前过滤/隐藏补裁剪一次。
   * 刷新/重试期间改变过滤或隐藏时，加载中的 `pruneSelection` 不改写选择；
   * entries 落位后在此按最新列表裁剪（同时覆盖 popout 恢复的过滤+选择）。
   * 批量进行中跳过，批量收尾（batchBusy=false）后再执行，避免中途改写选择。
   */
  useEffect(() => {
    if (batchBusy || loading || error !== null) return
    if (nameFilter === '' && showHidden) return
    const selected =
      useSftpViewContextStore.getState().contexts[contextKey]
        ?.remoteSelectedPaths ?? []
    if (selected.length === 0) return
    const visible = new Set(
      filterDirectoryEntries(
        entries,
        { filter: nameFilter, showHidden },
        isRemoteEntryHidden,
      ).map((entry) => entry.path),
    )
    const kept = selected.filter((entryPath) => visible.has(entryPath))
    if (kept.length !== selected.length) {
      updateSftpViewContext(contextKey, { remoteSelectedPaths: kept })
    }
  }, [batchBusy, loading, error, entries, nameFilter, showHidden, contextKey])

  /** 选择模式开关：退出时清空选择，避免隐藏选择继续参与批量动作。 */
  const toggleSelecting = (): void => {
    if (selecting) writeSelection([])
    setSelecting((current) => !current)
  }

  const togglePath = (entryPath: string): void => {
    writeSelection(
      selectedSet.has(entryPath)
        ? selectedPaths.filter((current) => current !== entryPath)
        : [...selectedPaths, entryPath],
    )
  }

  /** 全选：文件与目录都进入选择（目录由批量下载递归展开）。 */
  const selectAllEntries = (): void => {
    setSelecting(true)
    writeSelection(sortedEntries.map((entry) => entry.path))
  }

  /** 下载主体（F5 Task 5b R1）：批量与浏览态直接下载共用。
   *
   * 文件直接入队，目录递归展开为本地目录 + 文件；目录按父先建（本地已
   * 存在则合并），文件逐项冲突解析；整批共用一次性 applyToAll 包装器
   * （每批独立）。目标为本地当前路径（单栏为已探测的下载目录）。
   *
   * - `updateSelection=true`：选择模式批量下载——使用 applyToAll 包装器，
   *   收尾按失败项写回选择；
   * - `updateSelection=false`：浏览态直接下载——单条（或单个目录）逐项
   *   使用注入的 onConflict，不读写选择集、不切换选择模式。
   */
  const runDownloadEntries = async (
    targetEntries: RemoteEntry[],
    options: { updateSelection: boolean },
  ): Promise<void> => {
    if (
      batchBusy ||
      !sessionValid ||
      peerPath === undefined ||
      targetEntries.length === 0
    ) {
      return
    }
    const { updateSelection } = options
    // M3：记录起始目录；批量期间导航后不得清空/覆盖新目录选择与结果条。
    const startPath = pathRef.current
    setBatchBusy(true)
    setBatchNotice(null)
    setDropNotice(null)
    setActionError(null)
    const requests: EnqueueRequest[] = []
    const results: TransferAddResult[] = []
    // M4：失败/未处理项保留选中；成功入队与用户跳过项从选择中移除。
    const failedPaths = new Set<string>()
    // 未注入冲突入口时保持原语义：冲突返回 conflict-unhandled（不静默覆盖）。
    // 批量下载允许 applyToAll；浏览态直接下载只处理单条，逐项询问。
    const batchOnConflict =
      onConflict === undefined
        ? undefined
        : updateSelection
          ? createBatchConflictHandler(onConflict)
          : onConflict
    const details: string[] = []
    let directories = 0
    let files = 0
    let skipped = 0
    let symlinks = 0
    let limited = 0
    let unhandled = 0
    let unsafe = 0
    let invalid = 0
    let failed = 0
    const noteFailure = (path: string, error: string): void => {
      if (details.length < 20) details.push(`${path}: ${error}`)
    }

    /** 单项文件入队；返回是否已完成（入队或用户跳过）。 */
    const enqueueDownloadFile = async (
      remotePath: string,
      name: string,
      size: number,
      localDir: string,
    ): Promise<boolean> => {
      const job: TransferJob = {
        session_id: sessionId,
        direction: 'download',
        local_path: joinLocalPath(localDir, name),
        remote_path: remotePath,
      }
      try {
        const resolution = await enqueueTransferWithConflict(job, batchOnConflict)
        if (resolution.outcome === 'queued' && resolution.results !== undefined) {
          requests.push({
            hostId,
            sessionId,
            direction: 'download',
            localPath: job.local_path,
            remotePath: job.remote_path,
            size: Number.isFinite(size) && size > 0 ? size : 0,
          })
          results.push(...resolution.results)
          return true
        }
        if (resolution.outcome === 'skipped') {
          skipped += 1
          return true
        }
        if (resolution.outcome === 'conflict-unhandled') {
          unhandled += 1
          return false
        }
        invalid += 1
        return false
      } catch (reason) {
        failed += 1
        noteFailure(job.local_path, errorText(reason))
        return false
      }
    }

    for (const entry of targetEntries) {
      // C1：远端名称可控；不安全的名称不得拼接本地目标路径或发起入队。
      if (!isSafeEntryName(entry.name)) {
        unsafe += 1
        failedPaths.add(entry.path)
        noteFailure(entry.path, t('sftp.unsafeEntryName'))
        continue
      }
      // 远端链接一律不跟随（后端 lstat 标记 is_symlink，链接目录 is_dir=false）：
// 直接跳过并计数，不拼接本地目标、不进入递归。
      if (entry.is_symlink === true) {
        symlinks += 1
        continue
      }
      if (!entry.is_dir) {
        files += 1
        if (!(await enqueueDownloadFile(entry.path, entry.name, entry.size, peerPath))) {
          failedPaths.add(entry.path)
        }
        continue
      }

      let tree
      try {
        tree = await collectDirectoryTree(
          { path: entry.path, name: entry.name },
          (path) => listRemoteDirectory(sessionId, path),
        )
      } catch (reason) {
        if (reason instanceof RecursionLimitError) {
          limited += 1
          failedPaths.add(entry.path)
          noteFailure(
            entry.path,
            t(
              reason.kind === 'depth'
                ? 'sftp.recursionDepthExceeded'
                : 'sftp.recursionNodesExceeded',
              {
                max:
                  reason.kind === 'depth'
                    ? MAX_RECURSION_DEPTH
                    : MAX_RECURSION_NODES,
              },
            ),
          )
        } else {
          failed += 1
          failedPaths.add(entry.path)
          noteFailure(entry.path, errorText(reason))
        }
        continue
      }
      directories += tree.directories.length
      files += tree.files.length
      symlinks += tree.symlinks
      unsafe += tree.unsafe
      let entryFailed = tree.failures.length > 0 || tree.unsafe > 0
      for (const failure of tree.failures) {
        failed += 1
        noteFailure(
          failure.path,
          failure.error === RECURSIVE_INVALID_LISTING
            ? t('sftp.invalidResponse')
            : failure.error,
        )
      }

      // 本地目标：父目录先建（create_dir_all 幂等，已存在合并）。
      const rootTarget = joinLocalPath(peerPath, entry.name)
      const failedRelative = new Set<string>()
      const hasFailedAncestor = (relative: string): boolean => {
        if (failedRelative.has('')) return true
        const parts = relative.split('/')
        for (let index = 1; index <= parts.length; index += 1) {
          if (failedRelative.has(parts.slice(0, index).join('/'))) return true
        }
        return false
      }
      for (const directory of tree.directories) {
        if (hasFailedAncestor(directory.relative)) {
          failedRelative.add(directory.relative)
          continue
        }
        const target = resolveLocalTarget(rootTarget, directory.relative)
        try {
          await createLocalDirectory(target)
        } catch (reason) {
          failedRelative.add(directory.relative)
          entryFailed = true
          failed += 1
          noteFailure(target, errorText(reason))
        }
      }
      for (const file of tree.files) {
        if (hasFailedAncestor(file.relative)) {
          entryFailed = true
          failed += 1
          continue
        }
        const parent = resolveLocalTarget(rootTarget, file.relative)
        if (!(await enqueueDownloadFile(file.sourcePath, file.name, file.size, parent))) {
          entryFailed = true
        }
      }
      if (entryFailed) failedPaths.add(entry.path)
    }

    if (requests.length > 0) {
      await useTransferStore.getState().trackEnqueued(requests, results)
    }
    const queued = requests.length
    const remainingSelection = targetEntries
      .filter((entry) => failedPaths.has(entry.path))
      .map((entry) => entry.path)
    setBatchBusy(false)
    if (pathRef.current === startPath) {
      // M1（评审轮次 1）：主行只保留入队/目录/文件/失败；细节放 title；
      // danger 仅由 failed/unhandled/invalid/unsafe/limited 驱动。
      const problems = failed + unhandled + unsafe + invalid + limited
      setBatchNotice({
        kind: problems > 0 ? 'partial' : 'success',
        message: t('sftp.batchDownloadSummary', {
          queued,
          directories,
          files,
          problems,
        }),
        detail: [
          t('sftp.batchTransferDetail', {
            skipped,
            symlinks,
            limited,
            unhandled,
            unsafe,
            invalid,
            failed,
          }),
          ...details,
        ].join('\n'),
      })
      // 直接下载不改写选择集（选择模式与已选路径保持不变）。
      if (updateSelection) writeSelection(remainingSelection)
    }
    onBatchDownloaded?.()
  }

  /** 选择模式批量下载：目标为全部已选条目，收尾写回失败选择。 */
  const runBatchDownload = async (): Promise<void> => {
    if (
      batchBusy ||
      !sessionValid ||
      peerPath === undefined ||
      selectedEntries.length === 0
    ) {
      return
    }
    await runDownloadEntries(selectedEntries, { updateSelection: true })
  }

  /** 浏览态直接下载的禁用原因（仅单栏启用；不要求进入选择模式）。 */
  const directDownloadDisabledReason: string | undefined =
    !directDownloadEnabled
      ? undefined
      : !sessionValid
        ? t('sftp.batchSessionDownloadUnavailable')
        : peerPath === undefined
          ? (peerPathUnavailableReason ?? t('sftp.downloadEntryUnavailable'))
          : batchBusy
            ? t('sftp.batchBusy')
            : undefined

  /** 单条目下载入口状态：链接条目跳过（与批量递归的链接语义一致）。 */
  const entryDownloadDisabledReason = (
    entry: RemoteEntry,
  ): string | undefined =>
    directDownloadDisabledReason ??
    (entry.is_symlink === true
      ? t('sftp.symlinkHint', { name: entry.name })
      : undefined)

  /** 浏览态直接下载：单条入队，不改变选择集、不切换选择模式。 */
  const startDirectDownload = (entry: RemoteEntry): void => {
    if (!directDownloadEnabled) return
    if (entryDownloadDisabledReason(entry) !== undefined) return
    void runDownloadEntries([entry], { updateSelection: false })
  }

  /** 打开批量删除确认：快照当前已选文件（只包含文件条目）。 */
  const requestBatchDelete = (): void => {
    const selectedFiles = selectedEntries.filter((entry) => !entry.is_dir)
    if (batchBusy || !sessionValid || selectedFiles.length === 0) return
    setActionError(null)
    setBatchNotice(null)
    setPendingBatchDelete([...selectedFiles])
  }

  /** 确认批量删除：逐项 remote_remove(file)；部分失败保留失败项选择并刷新。 */
  const confirmBatchDelete = async (): Promise<void> => {
    const targets = pendingBatchDelete
    setPendingBatchDelete(null)
    if (targets === null || targets.length === 0) return
    // 目录选择不参与删除，完成后保留（不被“仅失败项”结果覆盖）。
    const preservedSelection = selectedEntries
      .filter((entry) => entry.is_dir)
      .map((entry) => entry.path)
    // M3：批量期间导航后不写回旧目录的失败选择/结果条。
    const startPath = pathRef.current
    setBatchBusy(true)
    setBatchNotice(null)
    setActionError(null)
    const failures: BatchDeleteFailure[] = []
    let deleted = 0
    for (const entry of targets) {
      try {
        await removeRemote(sessionId, entry.path, false)
        deleted += 1
      } catch (reason) {
        failures.push({ path: entry.path, error: errorText(reason) })
      }
    }
    setBatchBusy(false)
    if (pathRef.current === startPath) {
      // 失败项保持选中（路径），成功项从选择中移除；目录选择保留；随后刷新列表。
      writeSelection([
        ...preservedSelection,
        ...failures.map((failure) => failure.path),
      ])
      setBatchNotice({
        kind: failures.length > 0 ? 'partial' : 'success',
        message: t('sftp.batchDeleteSummary', {
          deleted,
          failed: failures.length,
        }),
        ...(failures.length === 0
          ? {}
          : {
              detail: failures
                .map((failure) => `${failure.path}: ${failure.error}`)
                .join('\n'),
            }),
      })
    }
    reload()
  }

  /** 打开清理对话框：快照当前远端目录与传输 store 的非 done partPath。 */
  const openCleanup = (): void => {
    if (!sessionValid) return
    setCleanup({ dir: path, protectedPaths: protectedPartPaths() })
    setCleanupNotice(null)
  }

  /** 删除请求完成：刷新当前目录并展示删除/失败数量（部分失败详情在对话框）。 */
  const handlePartsDeleted = (
    deleted: number,
    failed: PartDeleteFailure[],
  ): void => {
    setCleanupNotice({ deleted, failed: failed.length })
    reload()
  }

  /** 名称校验：非空（trim 后）/ 不含 `/`；文案由 i18n 提供。 */
  const validateName = (value: string): string | null => {
    if (value.trim() === '') return t('sftp.nameRequired')
    if (value.includes('/')) return t('sftp.nameNoSlash')
    return null
  }

  /** 跳转路径校验：非空且为绝对路径（`/` 开头）。 */
  const validateGoto = (value: string): string | null => {
    const next = value.trim()
    if (next === '') return t('sftp.pathRequired')
    if (!next.startsWith('/')) return t('sftp.pathAbsolute')
    return null
  }

  const openMkdir = (): void => {
    setMenu(null)
    setActionError(null)
    setPrompt({ kind: 'mkdir' })
  }

  const openGoto = (): void => {
    setMenu(null)
    setActionError(null)
    setPrompt({ kind: 'goto' })
  }

  const openRename = (entry: RemoteEntry): void => {
    setMenu(null)
    setActionError(null)
    setPrompt({ kind: 'rename', entry })
  }

  /** 关闭对话框后归还焦点（目标已卸载时回退刷新按钮；下一拍避开卸载提交）。 */
  const restoreFocus = (target: HTMLElement | null, fallback?: HTMLElement | null): void => {
    window.setTimeout(() => {
      if (target?.isConnected) target.focus()
      else fallback?.focus()
    }, 0)
  }

  /** 打开权限对话框：链接条目拒绝（不跟随链接修改目标权限）。 */
  const openPermission = (entry: RemoteEntry): void => {
    setMenu(null)
    setActionError(null)
    if (entry.is_symlink === true) {
      setActionError(t('sftp.permissionSymlinkUnsupported'))
      return
    }
    permissionReturnFocusRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null
    setPermissionError(null)
    setPermissionBusy(false)
    setPermissionTarget(entry)
  }

  /** 关闭权限对话框并归还焦点（成功/取消共用）。 */
  const closePermission = (): void => {
    const target = permissionReturnFocusRef.current
    permissionReturnFocusRef.current = null
    setPermissionTarget(null)
    setPermissionError(null)
    restoreFocus(target, refreshButtonRef.current)
  }

  /** 提交权限修改：成功关闭并刷新；失败保留对话框与原始错误。 */
  const submitPermission = (mode: number): void => {
    const target = permissionTarget
    if (target === null || permissionBusy) return
    setPermissionBusy(true)
    setPermissionError(null)
    void chmodRemote(sessionId, target.path, mode).then(
      () => {
        setPermissionBusy(false)
        setPermissionTarget(null)
        // 成功保存会刷新列表（行可能重挂载）：焦点回退到稳定的刷新按钮。
        permissionReturnFocusRef.current = null
        restoreFocus(null, refreshButtonRef.current)
        setBatchNotice({
          kind: 'success',
          message: t('sftp.permissionSaved', {
            path: target.path,
            mode: formatModeString(mode) ?? '',
            octal: formatModeOctal(mode) ?? '',
          }),
        })
        reload()
      },
      (reason: unknown) => {
        setPermissionBusy(false)
        setPermissionError(errorText(reason))
      },
    )
  }

  const requestDelete = (entry: RemoteEntry): void => {
    setMenu(null)
    setActionError(null)
    deleteReturnFocusRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null
    setPendingDelete(entry)
  }

  /** 输入对话框提交：跳转/新建/重命名共用；动作起点清空上一次错误条。 */
  const submitPrompt = (value: string): void => {
    if (prompt === null) return
    const name = value.trim()
    setPrompt(null)
    setActionError(null)
    if (prompt.kind === 'goto') {
      const next = normalizeRemotePath(value)
      // 同一路径跳转视为显式重试（例如根路径读取失败后再次进入）。
      if (next === path) reload()
      else navigate(next)
      return
    }
    if (prompt.kind === 'mkdir') {
      void mkdirRemote(sessionId, joinRemotePath(path, name)).then(reload, (reason: unknown) => {
        setActionError(errorText(reason))
      })
      return
    }
    // 名称未变化：不发起无意义的重命名。
    if (name === prompt.entry.name) return
    const source = prompt.entry
    const target = joinRemotePath(parentRemotePath(source.path), name)
    // 覆盖防护：先预检目标是否存在；存在则交二次确认，预检失败不发起动作。
    void remotePathExists(sessionId, target)
      .then((exists) => {
        if (exists) {
          setPendingRename({ source, target })
          return
        }
        void renameRemote(sessionId, source.path, target, false).then(reload, (
          reason: unknown,
        ) => {
          setActionError(errorText(reason))
        })
      })
      .catch((reason: unknown) => {
        setActionError(errorText(reason))
      })
  }

  /** 覆盖确认：用户显式确认后才以源/目标路径与 overwrite=true 调用重命名。 */
  const confirmRenameOverwrite = (): void => {
    const pending = pendingRename
    setPendingRename(null)
    if (pending === null) return
    void renameRemote(sessionId, pending.source.path, pending.target, true).then(
      reload,
      (reason: unknown) => {
        setActionError(errorText(reason))
      },
    )
  }

  /** 删除确认：目录先重新读取父目录复核顶层条目类型，防止 symlink 替换后
   * 递归删除越界；类型不一致即拒绝并提示（文件删除无递归风险，直接执行）。
   *
   * 目录递归删除失败时不显示“删除成功”：转入对账对话框（刷新当前目录、
   * 重新列出目标父目录与目标剩余项，提供重试/关闭）。 */
  const confirmDelete = (): void => {
    const target = pendingDelete
    setPendingDelete(null)
    if (target === null) return
    setActionError(null)
    const fail = (reason: unknown): void => {
      setActionError(errorText(reason))
    }
    if (!target.is_dir) {
      void removeRemote(sessionId, target.path, false).then(reload, fail)
      return
    }
    void listRemoteDirectory(sessionId, parentRemotePath(target.path))
      .then((list) => {
        const current = Array.isArray(list)
          ? list.find((entry) => entry.path === target.path)
          : undefined
        if (current === undefined || !current.is_dir || current.is_symlink === true) {
          setActionError(t('sftp.deleteTypeChanged', { path: target.path }))
          return
        }
        void removeRemote(sessionId, current.path, true).then(reload, (reason: unknown) => {
          // 递归删除可能已删除部分内容：刷新并列出剩余项，不谎报成功。
          reconcileDelete(current.path, errorText(reason))
        })
      })
      .catch(fail)
  }

  /**
   * 读取删除目标的对账信息：目标父目录中的当前条目 + （仍为目录时）目标
   * 直接子项。任何读取失败都记入 listingError，不当作“已无剩余项”。
   */
  const inspectDeleteTarget = async (
    targetPath: string,
  ): Promise<{
    targetExists: boolean | null
    typeChanged: boolean
    retryable: boolean
    remainingKnown: boolean
    remaining: string[]
    truncated: boolean
    listingError: string | null
  }> => {
    let parentEntries: RemoteEntry[]
    try {
      const response = await listRemoteDirectory(
        sessionId,
        parentRemotePath(targetPath),
      )
      if (!Array.isArray(response)) {
        return {
          targetExists: null,
          typeChanged: false,
          retryable: false,
          remainingKnown: false,
          remaining: [],
          truncated: false,
          listingError: t('sftp.invalidResponse'),
        }
      }
      parentEntries = response
    } catch (reason) {
      return {
        targetExists: null,
        typeChanged: false,
        retryable: false,
        remainingKnown: false,
        remaining: [],
        truncated: false,
        listingError: errorText(reason),
      }
    }
    const current = parentEntries.find((entry) => entry.path === targetPath)
    if (current === undefined) {
      return {
        targetExists: false,
        typeChanged: false,
        retryable: false,
        remainingKnown: false,
        remaining: [],
        truncated: false,
        listingError: null,
      }
    }
    // 只有仍是目录且不是链接才允许递归重试（不跟随链接）。
    const retryable = current.is_dir && current.is_symlink !== true
    if (!retryable) {
      // 父目录读取成功且目标确为非目录/链接：明确“类型已变化”。
      return {
        targetExists: true,
        typeChanged: true,
        retryable: false,
        remainingKnown: false,
        remaining: [],
        truncated: false,
        listingError: null,
      }
    }
    try {
      const children = await listRemoteDirectory(sessionId, targetPath)
      if (!Array.isArray(children)) {
        return {
          targetExists: true,
          typeChanged: false,
          retryable: true,
          remainingKnown: false,
          remaining: [],
          truncated: false,
          listingError: t('sftp.invalidResponse'),
        }
      }
      return {
        targetExists: true,
        typeChanged: false,
        retryable: true,
        remainingKnown: true,
        remaining: children
          .slice(0, DELETE_RECONCILE_LIST_LIMIT)
          .map((entry) => entry.path),
        truncated: children.length > DELETE_RECONCILE_LIST_LIMIT,
        listingError: null,
      }
    } catch (reason) {
      return {
        targetExists: true,
        typeChanged: false,
        retryable: true,
        remainingKnown: false,
        remaining: [],
        truncated: false,
        listingError: errorText(reason),
      }
    }
  }

  /** 删除失败对账入口：先刷新当前列表，再核对目标剩余项。 */
  const reconcileDelete = (targetPath: string, error: string): void => {
    const seq = deleteReconcileSeqRef.current + 1
    deleteReconcileSeqRef.current = seq
    setDeleteReconcile({
      path: targetPath,
      error,
      phase: 'reconciling',
      targetExists: null,
      typeChanged: false,
      retryable: false,
      remainingKnown: false,
      remaining: [],
      truncated: false,
      listingError: null,
    })
    // 刷新当前/父目录（删除目标来自当前目录；父目录列表由 inspect 复核）。
    reload()
    void inspectDeleteTarget(targetPath).then((result) => {
      if (deleteReconcileSeqRef.current !== seq) return
      setDeleteReconcile((current) =>
        current === null || current.path !== targetPath
          ? current
          : { ...current, phase: 'ready', ...result },
      )
    })
  }

  /** 对账对话框关闭/目标消失/重试成功后的焦点归还（行已删除则回退刷新）。 */
  const restoreDeleteFocus = (preferRefresh = false): void => {
    const target = preferRefresh ? null : deleteReturnFocusRef.current
    deleteReturnFocusRef.current = null
    restoreFocus(target, refreshButtonRef.current)
  }

  /** 重试删除：重新确认目标仍是目录（非链接）再递归删除，失败继续对账。 */
  const retryDelete = (): void => {
    const current = deleteReconcile
    if (current === null || current.phase !== 'ready') return
    const seq = deleteReconcileSeqRef.current + 1
    deleteReconcileSeqRef.current = seq
    setDeleteReconcile({ ...current, phase: 'retrying' })
    void inspectDeleteTarget(current.path).then((inspection) => {
      if (deleteReconcileSeqRef.current !== seq) return
      // 读取失败（父目录或目标子项）不得判为类型变化：保留明确读取错误，
      // 清空旧剩余项/旧类型结论，重试按钮仍可再次核对。
      if (inspection.listingError !== null) {
        setDeleteReconcile((state) =>
          state === null || state.path !== current.path
            ? state
            : { ...state, phase: 'ready', ...inspection },
        )
        return
      }
      if (inspection.targetExists === false) {
        // 目标已不存在：不得声称本次重试成功删除，只说明目标已不在。
        setDeleteReconcile(null)
        setBatchNotice({
          kind: 'info',
          message: t('sftp.deleteTargetAbsent'),
        })
        restoreDeleteFocus(true)
        reload()
        return
      }
      if (inspection.typeChanged) {
        setDeleteReconcile((state) =>
          state === null || state.path !== current.path
            ? state
            : { ...state, phase: 'ready', ...inspection },
        )
        return
      }
      if (!inspection.retryable) {
        // 防御：无 listingError 但不可重试（理论上仅 typeChanged/不存在）。
        setDeleteReconcile((state) =>
          state === null || state.path !== current.path
            ? state
            : { ...state, phase: 'ready', ...inspection },
        )
        return
      }
      void removeRemote(sessionId, current.path, true).then(
        () => {
          if (deleteReconcileSeqRef.current !== seq) return
          setDeleteReconcile(null)
          setBatchNotice({
            kind: 'success',
            message: t('sftp.deleteRetrySucceeded', { path: current.path }),
          })
          restoreDeleteFocus(true)
          reload()
        },
        (reason: unknown) => {
          if (deleteReconcileSeqRef.current !== seq) return
          reconcileDelete(current.path, errorText(reason))
        },
      )
    })
  }

  /** 关闭对账对话框：仅重试进行中拒绝（reconciling 可关闭并作废晚到结果）。 */
  const closeDeleteReconcile = (): void => {
    if (deleteReconcile?.phase === 'retrying') return
    deleteReconcileSeqRef.current += 1
    setDeleteReconcile(null)
    restoreDeleteFocus()
    reload()
  }

  // —— 远端侧 drop 目标（本地 → 远端 = Upload，Pointer Events）——
  // 落点元素由 pointerDrag 传入；目录行/空白区目标解析与批量上传一致。

  const handleInternalDrop = (payload: unknown, element: Element | null): void => {
    if (!isLocalDragPayload(payload)) {
      setDropNotice({ message: t('sftp.invalidDragPayload') })
      return
    }
    if (payload.isDir) {
      setDropNotice({ message: t('sftp.directoryDragUnsupported') })
      return
    }

    const targetDir = dropTargetDirectory(element, path)
    setDropNotice(null)
    const job: TransferJob = {
      session_id: sessionId,
      direction: 'upload',
      local_path: payload.path,
      remote_path: joinRemotePath(targetDir, payload.name),
    }
    // 入队登记的 UI 已知元数据（hostId 供重启恢复门控；size 仅展示用）。
    const request: EnqueueRequest = {
      hostId,
      sessionId,
      direction: 'upload',
      localPath: job.local_path,
      remotePath: job.remote_path,
      size:
        Number.isFinite(payload.size) && payload.size > 0 ? payload.size : 0,
    }
    void enqueueTransferWithConflict(job, onConflict).then(
      (resolution) => {
        if (resolution.outcome === 'queued' && resolution.results !== undefined) {
          // 成功入队登记 store（rename 由 trackEnqueued 按后端候选名落位）。
          void useTransferStore.getState().trackEnqueued([request], resolution.results)
        } else if (resolution.outcome === 'conflict-unhandled') {
          setDropNotice({ message: t('sftp.dropConflictUnavailable') })
        } else if (resolution.outcome === 'invalid-result') {
          setDropNotice({ message: t('sftp.dropEnqueueInvalid') })
        }
      },
      (reason: unknown) => {
        const detail = errorText(reason)
        setDropNotice({ message: t('sftp.dropFailed', { reason: detail }), detail })
      },
    )
  }

  // 落点处理器随渲染刷新（闭包读取当前 path/sessionId）。
  useEffect(() => registerInternalDropHandler('remote', handleInternalDrop))

  /** 文件行按下登记为内部拖拽源（目录不可拖拽；链接类文件源侧拒绝）。 */
  const startInternalDrag = (
    entry: RemoteEntry,
    event: ReactPointerEvent<HTMLDivElement>,
  ): void => {
    // 侧栏单栏没有本地对侧：不登记拖拽源，不写 body class/载荷。
    if (!internalDragEnabled) return
    if (entry.is_dir) return
    setDropNotice(null)
    setRevealNotice(null)
    const isSymlink = entry.is_symlink === true
    const payload: RemoteDragPayload = {
      path: entry.path,
      name: entry.name,
      is_dir: false,
      size: entry.size,
      is_symlink: isSymlink,
    }
    beginInternalDrag(
      {
        side: 'remote',
        payload,
        rejected: isSymlink,
        onRejected: () =>
          setDropNotice({ message: t('sftp.specialDragUnsupported') }),
      },
      event,
    )
  }

  /**
   * 系统资源管理器拖入（F5 Task 3）：逐项复核元数据，文件入队、目录递归
   * （父目录先建、空目录建、链接类/特殊文件跳过），冲突/applyAll 复用 F4
   * 批量语义。目标目录由 DualPane 固定为当前远端路径（R1 I1；不按目录行）。
   */
  const handleSystemUpload = async (
    rawPaths: string[],
    targetDir: string,
  ): Promise<void> => {
    if (rawPaths.length === 0) {
      setDropNotice({ message: t('sftp.systemDropEmptyPaths') })
      return
    }
    if (!sessionValid) {
      setDropNotice({ message: t('sftp.systemDropInvalidSession') })
      return
    }
    if (batchBusy) {
      setDropNotice({ message: t('sftp.systemDropBusy') })
      return
    }
    // 记录起始目录：批量期间导航后不覆盖新目录的结果条。
    const startPath = pathRef.current
    const requests: EnqueueRequest[] = []
    const results: TransferAddResult[] = []
    const details: string[] = []
    let directories = 0
    let files = 0
    let skipped = 0
    let symlinks = 0
    let special = 0
    let limited = 0
    let unhandled = 0
    let unsafe = 0
    let invalid = 0
    let failed = 0
    const noteFailure = (label: string, error: string): void => {
      if (details.length < 20) details.push(`${label}: ${error}`)
    }
    const batchOnConflict =
      onConflict === undefined ? undefined : createBatchConflictHandler(onConflict)

    /** 单个文件入队（冲突解析与 F4 批量上传一致）。 */
    const enqueueFile = async (
      probe: LocalProbeEntry,
      remoteDir: string,
    ): Promise<boolean> => {
      const job: TransferJob = {
        session_id: sessionId,
        direction: 'upload',
        local_path: probe.path,
        remote_path: joinRemotePath(remoteDir, probe.name),
      }
      try {
        const resolution = await enqueueTransferWithConflict(job, batchOnConflict)
        if (resolution.outcome === 'queued' && resolution.results !== undefined) {
          requests.push({
            hostId,
            sessionId,
            direction: 'upload',
            localPath: job.local_path,
            remotePath: job.remote_path,
            size: Number.isFinite(probe.size) && probe.size > 0 ? probe.size : 0,
          })
          results.push(...resolution.results)
          return true
        }
        if (resolution.outcome === 'skipped') {
          skipped += 1
          return true
        }
        if (resolution.outcome === 'conflict-unhandled') {
          unhandled += 1
          return false
        }
        invalid += 1
        return false
      } catch (reason) {
        failed += 1
        noteFailure(probe.name, errorText(reason))
        return false
      }
    }

    // 已登记标记：成功登记后 catch 不重复登记；未登记时 catch 尽力补登记。
    let tracked = false
    try {
      setBatchBusy(true)
      setBatchNotice(null)
      setDropNotice(null)
      setActionError(null)
      setRevealNotice(null)
      for (const rawPath of rawPaths) {
        let probe: LocalProbeEntry
        try {
          probe = await probeLocalEntry(rawPath)
        } catch (reason) {
          // 路径不写入提示详情：只展示条目名/相对名与后端原因。
          if (classifyProbeError(reason) === 'unsupported') {
            special += 1
            noteFailure(
              basenameOfSystemPath(rawPath),
              t('sftp.unsupportedFileType'),
            )
          } else {
            failed += 1
            noteFailure(t('sftp.systemDropOneItem'), errorText(reason))
          }
          continue
        }
        if (probe.is_symlink) {
          symlinks += 1
          continue
        }
        // 防御：旧后端/异常载荷返回非目录且显式 is_file=false 时跳过（R1 I4）；
        // 缺省/undefined 按普通文件处理，兼容旧载荷。
        if (!probe.is_dir && probe.is_file === false) {
          special += 1
          noteFailure(probe.name, t('sftp.unsupportedFileType'))
          continue
        }
        if (!isSafeEntryName(probe.name)) {
          unsafe += 1
          noteFailure(probe.name, t('sftp.unsafeEntryName'))
          continue
        }
        if (!probe.is_dir) {
          files += 1
          await enqueueFile(probe, targetDir)
          continue
        }

        let tree
        try {
          tree = await collectDirectoryTree(
            { path: probe.path, name: probe.name },
            listLocalDirectory,
          )
        } catch (reason) {
          if (reason instanceof RecursionLimitError) {
            limited += 1
            noteFailure(
              probe.name,
              t(
                reason.kind === 'depth'
                  ? 'sftp.recursionDepthExceeded'
                  : 'sftp.recursionNodesExceeded',
                {
                  max:
                    reason.kind === 'depth'
                      ? MAX_RECURSION_DEPTH
                      : MAX_RECURSION_NODES,
                },
              ),
            )
          } else {
            failed += 1
            noteFailure(probe.name, errorText(reason))
          }
          continue
        }
        directories += tree.directories.length
        files += tree.files.length
        symlinks += tree.symlinks
        special += tree.special
        unsafe += tree.unsafe
        for (const failure of tree.failures) {
          failed += 1
          noteFailure(
            relativeSystemPath(probe.path, failure.path),
            failure.error === RECURSIVE_INVALID_LISTING
              ? t('sftp.invalidResponse')
              : failure.error,
          )
        }

        const rootTarget = joinRemotePath(targetDir, probe.name)
        const failedRelative = new Set<string>()
        const hasFailedAncestor = (relative: string): boolean => {
          if (failedRelative.has('')) return true
          const parts = relative.split('/')
          for (let index = 1; index <= parts.length; index += 1) {
            if (failedRelative.has(parts.slice(0, index).join('/'))) return true
          }
          return false
        }
        for (const directory of tree.directories) {
          if (hasFailedAncestor(directory.relative)) {
            failedRelative.add(directory.relative)
            continue
          }
          const target = resolveRemoteTarget(rootTarget, directory.relative)
          try {
            const exists = await remotePathExists(sessionId, target)
            if (!exists) await mkdirRemote(sessionId, target)
          } catch (reason) {
            failedRelative.add(directory.relative)
            failed += 1
            noteFailure(target, errorText(reason))
          }
        }
        for (const file of tree.files) {
          if (hasFailedAncestor(file.relative)) {
            failed += 1
            continue
          }
          const parent = resolveRemoteTarget(rootTarget, file.relative)
          await enqueueFile(
            {
              name: file.name,
              path: file.sourcePath,
              is_dir: false,
              is_file: true,
              size: file.size,
              is_symlink: false,
            },
            parent,
          )
        }
      }

      if (requests.length > 0) {
        await useTransferStore.getState().trackEnqueued(requests, results)
        tracked = true
      }
      const queued = requests.length
      if (pathRef.current === startPath) {
        const problems = failed + unhandled + unsafe + invalid + limited
        setBatchNotice({
          kind: problems > 0 ? 'partial' : 'success',
          message: t('sftp.batchUploadSummary', {
            queued,
            directories,
            files,
            problems,
          }),
          detail: [
            t('sftp.batchTransferDetail', {
              skipped,
              symlinks,
              limited,
              unhandled,
              unsafe,
              invalid,
              failed,
            }),
            ...(special > 0
              ? [t('sftp.skippedSpecialCount', { count: special })]
              : []),
            ...details,
          ].join('\n'),
        })
      }
    } catch (reason) {
      // 未预期错误：尽量登记已收集的入队请求，复位 busy（finally）；提示
      // 仍按起始目录守卫，不覆盖批量期间导航后的新目录结果条。
      if (!tracked && requests.length > 0) {
        try {
          await useTransferStore.getState().trackEnqueued(requests, results)
          tracked = true
        } catch {
          // 登记失败不覆盖原始错误提示；队列仍可由后端 reconcile 对账。
        }
      }
      if (pathRef.current === startPath) {
        setBatchNotice({
          kind: 'partial',
          message: t('sftp.systemDropFailed'),
          detail: errorText(reason),
        })
      }
    } finally {
      setBatchBusy(false)
    }
    reload()
  }

  // 系统拖入处理器：DualPane 注册；闭包每次渲染更新，注册只建立稳定转发。
  const systemUploadRef = useRef(handleSystemUpload)
  useEffect(() => {
    systemUploadRef.current = handleSystemUpload
  })
  useEffect(() => {
    if (onSystemUploadReady === undefined) return
    onSystemUploadReady((paths, targetDir) => {
      void systemUploadRef.current(paths, targetDir)
    })
    return () => onSystemUploadReady(null)
  }, [onSystemUploadReady])

  /**
   * 远端文件的本地副本（下载历史最近一条 done 的 local_path）。
   * 必须匹配当前主机作用域（`hostId` 相同；null 同样限定），避免跨主机
   * 同路径 reveal；目录不提供该入口；没有完成记录即视为“尚无本地副本”。
   */
  const localCopyFor = (entry: RemoteEntry): string | null => {
    if (entry.is_dir) return null
    const records = useTransferHistoryStore.getState().records
    const record = records.find(
      (candidate) =>
        candidate.direction === 'download' &&
        candidate.remotePath === entry.path &&
        candidate.result === 'done' &&
        candidate.hostId === hostId,
    )
    return record?.localPath ?? null
  }

  /** 在资源管理器中显示本地副本：无副本/`.part`/平台不支持均行内提示。 */
  const revealRemoteEntry = (entry: RemoteEntry): void => {
    // popout 不加载主窗历史：明确提示回主窗操作，避免假阴性/跨窗口误判。
    if (disableRemoteReveal) {
      setRevealNotice({ message: t('sftp.revealPopoutDisabled') })
      return
    }
    if (entry.is_dir) {
      setRevealNotice({ message: t('sftp.revealRemoteDir') })
      return
    }
    if (isPartPath(entry.name)) {
      setRevealNotice({ message: t('sftp.revealPartFile') })
      return
    }
    const localPath = localCopyFor(entry)
    if (localPath === null || isPartPath(localPath)) {
      setRevealNotice({ message: t(localPath === null ? 'sftp.revealMissing' : 'sftp.revealPartFile') })
      return
    }
    setRevealNotice(null)
    void revealLocalPath(localPath).then(
      () => setRevealNotice(null),
      (reason: unknown) => {
        const detail = errorText(reason)
        setRevealNotice({
          message: t(revealFailureKey(classifyRevealError(reason)), { reason: detail }),
          detail,
        })
      },
    )
  }

  /** 行菜单条目：下载（仅单栏）/在资源管理器中显示/权限/重命名/删除。
   * 禁用原因同时以 aria-describedby 关联（title 仅补充提示）。 */
  const rowMenuEntries = (entry: RemoteEntry, index: number): ContextMenuEntry[] => {
    const isLink = entry.is_symlink === true
    const downloadReason = entryDownloadDisabledReason(entry)
    const downloadReasonId =
      downloadReason === undefined
        ? undefined
        : `${downloadReasonIdPrefix}-${index}`
    return [
      ...(directDownloadEnabled
        ? [
            {
              label: t('sftp.download'),
              disabled: downloadReason !== undefined,
              title: downloadReason,
              descriptionId: downloadReasonId,
              action: () => startDirectDownload(entry),
            },
          ]
        : []),
      {
        label: t('sftp.revealInExplorer'),
        action: () => revealRemoteEntry(entry),
      },
      {
        label: t('sftp.permissions'),
        disabled: isLink,
        title: isLink ? t('sftp.permissionSymlinkUnsupported') : undefined,
        action: () => openPermission(entry),
      },
      { label: t('sftp.rename'), action: () => openRename(entry) },
      { label: t('sftp.delete'), danger: true, action: () => requestDelete(entry) },
    ]
  }

  /** 打开行菜单：记录/聚焦来源（关闭回焦），锚点交给共享 ContextMenu 翻转。 */
  const openRowMenuAt = (
    entry: RemoteEntry,
    trigger: HTMLElement,
    x: number,
    y: number,
    index: number,
  ): void => {
    menuReturnRef.current = trigger
    trigger.focus({ preventScroll: true })
    setMenu({
      x,
      y,
      label: t('sftp.menuRow'),
      entries: rowMenuEntries(entry, index),
    })
  }

  /** 行右键（鼠标）：坐标取指针位置。 */
  const rowMenu = (entry: RemoteEntry, event: MouseEvent<HTMLDivElement>, index: number): void => {
    event.preventDefault()
    event.stopPropagation()
    openRowMenuAt(entry, event.currentTarget, event.clientX, event.clientY, index)
  }

  /** 列表空白菜单（鼠标/键盘共用）：新建目录（在当前路径）。 */
  const openBlankMenuAt = (trigger: HTMLElement, x: number, y: number): void => {
    menuReturnRef.current = trigger
    trigger.focus({ preventScroll: true })
    setMenu({
      x,
      y,
      label: t('sftp.menuBlank'),
      entries: [{ label: t('sftp.newFolder'), action: openMkdir }],
    })
  }

  const blankMenu = (event: MouseEvent<HTMLDivElement>): void => {
    event.preventDefault()
    openBlankMenuAt(event.currentTarget, event.clientX, event.clientY)
  }

  /** 键盘菜单锚点：行/列表矩形左上 + 8px。 */
  const keyboardAnchor = (element: HTMLElement): { x: number; y: number } => {
    const rect = element.getBoundingClientRect()
    return { x: rect.left + 8, y: rect.top + Math.min(rect.height, SFTP_ROW_HEIGHT) }
  }

  /** roving 行焦点：已渲染即聚焦；窗口外先滚到目标附近，渲染后由 layout
   * effect 聚焦（虚拟列表只渲染窗口 + overscan）。 */
  const focusRowAtIndex = (index: number): void => {
    if (sortedEntries.length === 0) return
    const target = Math.max(0, Math.min(sortedEntries.length - 1, index))
    setFocusIndex(target)
    const entry = sortedEntries[target]
    const element = rowRefs.current.get(entry.path)
    if (element !== undefined) {
      element.focus({ preventScroll: true })
      return
    }
    pendingFocusPathRef.current = entry.path
    scrollToVirtual(Math.max(0, (target - 3) * SFTP_ROW_HEIGHT))
  }

  /** 行键盘入口（I3c）：Enter 目录=导航 / 文件=直接下载（受现有禁用原因
   * 约束）；Shift+F10 / ContextMenu 打开行菜单；ArrowUp/Down 移动 roving
   * 焦点。仅行本身聚焦时接管（行内按钮/复选框保留原生语义）。 */
  const onRowKeyDown = (
    entry: RemoteEntry,
    index: number,
    event: React.KeyboardEvent<HTMLDivElement>,
  ): void => {
    if (event.target !== event.currentTarget) return
    if (event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      if (entry.is_dir) {
        navigate(entry.path)
        return
      }
      // 选择模式中 Enter 不下载（与双击语义一致，避免与勾选冲突）。
      if (directDownloadEnabled && !selecting) startDirectDownload(entry)
      return
    }
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault()
      event.stopPropagation()
      const anchor = keyboardAnchor(event.currentTarget)
      openRowMenuAt(entry, event.currentTarget, anchor.x, anchor.y, index)
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      event.stopPropagation()
      focusRowAtIndex(index + (event.key === 'ArrowDown' ? 1 : -1))
    }
  }

  /** 列表容器按键：空白区 Shift+F10/ContextMenu 打开空白菜单；ArrowDown
   * 进入首行（行内按键由行自身处理）。 */
  const onListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.target !== event.currentTarget) return
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault()
      event.stopPropagation()
      const anchor = keyboardAnchor(event.currentTarget)
      openBlankMenuAt(event.currentTarget, anchor.x, anchor.y)
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      focusRowAtIndex(0)
    }
  }

  /** 文件行双击直接下载（仅单栏浏览态；不劫持复选框/动作按钮）。 */
  const handleRowDoubleClick = (
    entry: RemoteEntry,
    event: MouseEvent<HTMLDivElement>,
  ): void => {
    if (!directDownloadEnabled || entry.is_dir || selecting) return
    // 双击落在复选框/动作按钮上时不触发下载（点击已由对应控件处理）。
    const target = event.target
    if (target instanceof Element && target.closest('button, input, a')) return
    if (entryDownloadDisabledReason(entry) !== undefined) return
    event.preventDefault()
    event.stopPropagation()
    startDirectDownload(entry)
  }

  const renderRow = (entry: RemoteEntry, index: number): ReactNode => {
    const isDir = entry.is_dir
    const isLink = entry.is_symlink === true
    const selected = selectedSet.has(entry.path)
    const downloadReason = entryDownloadDisabledReason(entry)
    const downloadReasonId =
      downloadReason === undefined
        ? undefined
        : `${downloadReasonIdPrefix}-${index}`
    // roving：仅一个行是 Tab 停靠（默认首行；焦点行变化后跟随）。
    const activeFocusIndex =
      sortedEntries.length === 0 ? -1 : Math.min(focusIndex, sortedEntries.length - 1)
    // 远端链接一律不跟随：后端 lstat 已把链接目录置 is_dir=false，因此
    // 统一使用“链接”徽标/提示（不存在“链接目录”分支）。
    const linkHint = t('sftp.symlinkHint', { name: entry.name })
    // 权限/属主只展示：模式串 + 八进制 + uid:gid 集中在权限徽标 title，
    // 权限对话框展示完整信息；链接条目不提供权限修改（不跟随链接）。
    const modeText = formatModeString(entry.mode)
    const octalText = formatModeOctal(entry.mode)
    const ownerText = formatOwner(entry.uid, entry.gid)
    const permissionHint =
      modeText === null
        ? null
        : t('sftp.permissionHint', {
            mode: modeText,
            octal: octalText ?? '',
            owner: ownerText ?? t('sftp.permissionOwnerUnknown'),
          })
    return (
      <div
        key={entry.path}
        ref={(element) => {
          if (element === null) rowRefs.current.delete(entry.path)
          else rowRefs.current.set(entry.path, element)
        }}
        className={`sftp-row${isDir ? ' dir' : ''}${selecting ? ' selecting' : ''}${
          selected ? ' selected' : ''
        }`}
        // 行高由 JS 常量驱动（与虚拟滚动计算同源）；CSS 36px 为兜底。
        style={{ height: SFTP_ROW_HEIGHT }}
        data-testid={`remote-entry-${entry.name}`}
        data-name={entry.name}
        data-path={entry.path}
        data-index={index}
        data-is-dir={isDir ? '1' : '0'}
        data-is-symlink={isLink ? '1' : '0'}
        data-mode={entry.mode === undefined ? undefined : String(entry.mode)}
        data-uid={entry.uid === undefined ? undefined : String(entry.uid)}
        data-gid={entry.gid === undefined ? undefined : String(entry.gid)}
        data-selected={selected ? '1' : '0'}
        // roving tabindex（I3c）：行可聚焦；Shift+F10/ContextMenu 开行菜单，
        // Enter 目录导航/文件直接下载。
        tabIndex={index === activeFocusIndex ? 0 : -1}
        onFocus={() => setFocusIndex(index)}
        onKeyDown={(event) => onRowKeyDown(entry, index, event)}
        // 目录行不可拖拽（目录传输经选择后批量执行）；title 提示原因。
        title={
          isLink
            ? linkHint
            : isDir
              ? t('sftp.dragDirHint')
              : undefined
        }
        // 内部拖拽源（Pointer Events）：仅文件行；目录行不登记。
        onPointerDown={
          isDir
            ? undefined
            : (event) => startInternalDrag(entry, event)
        }
        // 批量进行中冻结选择（复选框/全选/清空/选择模式/行勾选），避免收尾覆盖
        // 用户中途改选；导航仍可经面包屑/上级进行，导航保护同 Task 1。
        onClick={
          selecting
            ? batchBusy
              ? undefined
              : () => togglePath(entry.path)
            : isDir
              ? () => navigate(entry.path)
              : undefined
        }
        onDoubleClick={
          directDownloadEnabled && !isDir
            ? (event) => handleRowDoubleClick(entry, event)
            : undefined
        }
        onContextMenu={(event) => rowMenu(entry, event, index)}
      >
        {selecting && (
          <span className="sftp-row-check">
            <input
              type="checkbox"
              checked={selected}
              disabled={batchBusy}
              title={batchBusy ? t('sftp.batchBusy') : undefined}
              aria-label={
                isDir
                  ? t('sftp.selectDirectory', { name: entry.name })
                  : t('sftp.selectFile', { name: entry.name })
              }
              onChange={() => togglePath(entry.path)}
              onClick={(event) => event.stopPropagation()}
            />
          </span>
        )}
        {isDir ? (
          <Folder size={14} strokeWidth={1.5} aria-hidden="true" className="sftp-icon" />
        ) : (
          <FileIcon size={14} strokeWidth={1.5} aria-hidden="true" className="sftp-icon" />
        )}
        <span
          className={`sftp-name${isLink ? ' linked' : ''}`}
          title={isLink ? linkHint : entry.name}
        >
          <span className="sftp-name-text">{entry.name}</span>
          {isLink && (
            <span className="sftp-link-badge" title={linkHint}>
              {t('sftp.symlinkBadge')}
            </span>
          )}
          {modeText !== null && (
            <span
              className="sftp-perms"
              data-testid={`remote-mode-${entry.name}`}
              data-mode={entry.mode}
              title={permissionHint ?? undefined}
              aria-label={permissionHint ?? undefined}
            >
              {modeText}
            </span>
          )}
        </span>
        <span className="sftp-size">{isDir ? t('sftp.noSize') : formatBytes(entry.size)}</span>
        <span className="sftp-mtime">{formatRemoteMtime(entry.mtime)}</span>
        {/* 直接下载入口（I3c）：浏览态常显的行内第五列，不依赖悬停；
         * 动作区（权限/重命名/删除）在右侧预留该列，不遮挡名称。 */}
        {directDownloadEnabled && (
          <button
            type="button"
            className="row-btn sftp-download-entry"
            data-testid={`remote-download-${entry.name}`}
            aria-label={t('sftp.downloadEntry', { name: entry.name })}
            aria-describedby={downloadReasonId}
            title={downloadReason ?? t('sftp.downloadEntry', { name: entry.name })}
            disabled={downloadReason !== undefined}
            onClick={(e) => {
              e.stopPropagation()
              startDirectDownload(entry)
            }}
          >
            <Download size={14} strokeWidth={1.5} />
          </button>
        )}
        {downloadReasonId !== undefined && (
          <span id={downloadReasonId} className="visually-hidden">
            {downloadReason}
          </span>
        )}
        <span className="row-actions sftp-row-actions" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            className="row-btn"
            aria-label={t('sftp.permissions')}
            title={
              isLink
                ? t('sftp.permissionSymlinkUnsupported')
                : t('sftp.permissions')
            }
            disabled={isLink}
            onClick={(e) => {
              e.stopPropagation()
              openPermission(entry)
            }}
          >
            <KeyRound size={14} strokeWidth={1.5} />
          </button>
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
      className={`remote-browser${directDownloadEnabled ? ' direct-download' : ''}`}
      data-testid="remote-browser"
      data-context-key={contextKey}
      data-host-id={hostId ?? ''}
      data-session-id={String(sessionId)}
      data-path={path}
      data-peer-path={peerPath ?? ''}
      data-name-filter={nameFilter}
      data-show-hidden={showHidden ? '1' : '0'}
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
          className="row-btn sftp-cleanup"
          aria-label={t('sftp.partCleanup')}
          title={
            sessionValid
              ? t('sftp.partCleanup')
              : t('sftp.partCleanupRemoteUnavailable')
          }
          disabled={!sessionValid}
          onClick={openCleanup}
        >
          <Eraser size={14} strokeWidth={1.5} />
        </button>
        <button
          type="button"
          className="row-btn"
          aria-label={t('sftp.goto')}
          title={t('sftp.goto')}
          onClick={openGoto}
        >
          <FolderSearch size={14} strokeWidth={1.5} />
        </button>
        <button
          ref={treeButtonRef}
          type="button"
          className="row-btn sftp-tree-open"
          data-sftp-tree-trigger=""
          aria-label={t('sftp.tree')}
          title={sessionValid ? t('sftp.tree') : t('sftp.treeUnavailable')}
          aria-haspopup="dialog"
          aria-expanded={treeOpen}
          aria-controls={treeOpen ? treePanelId : undefined}
          disabled={!sessionValid}
          onClick={toggleTree}
        >
          <FolderTree size={14} strokeWidth={1.5} />
        </button>
        <button
          ref={refreshButtonRef}
          type="button"
          className="row-btn"
          aria-label={t('sftp.refresh')}
          title={t('sftp.refresh')}
          onClick={reload}
        >
          <RotateCw size={14} strokeWidth={1.5} />
        </button>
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

      {treeOpen && sessionValid && (
        <RemoteDirectoryTree
          key={sessionId}
          id={treePanelId}
          sessionId={sessionId}
          currentPath={path}
          onNavigate={navigate}
          onClose={closeTree}
        />
      )}

      {/* 名称过滤与隐藏开关（F5 Task 1）：独立一行；窄栏（约 280–520px）
       * 整体换行，输入占满一行后开关移到下一行，不溢出、不横向滚动。
       * 目录树只导航，不应用过滤/隐藏。 */}
      <div
        className="sftp-filterbar"
        role="group"
        aria-label={t('sftp.listFilter')}
      >
        <div className="sftp-filter-field">
          <Search
            size={12}
            strokeWidth={1.5}
            aria-hidden="true"
            className="sftp-filter-icon"
          />
          <input
            ref={filterInputRef}
            type="text"
            className="sftp-filter-input"
            data-testid="remote-filter-input"
            aria-label={t('sftp.nameFilter')}
            placeholder={t('sftp.nameFilterPlaceholder')}
            spellCheck={false}
            autoComplete="off"
            value={nameFilter}
            disabled={batchBusy}
            title={batchBusy ? t('sftp.batchBusy') : undefined}
            onChange={(event) => applyNameFilter(event.target.value)}
            onKeyDown={(event) => {
              // 输入法组合期间的 Esc 交给输入法（同本地栏约定）。
              if (event.nativeEvent.isComposing) return
              if (event.key === 'Escape' && nameFilter !== '') {
                event.preventDefault()
                event.stopPropagation()
                clearNameFilter()
              }
            }}
          />
          {nameFilter !== '' && (
            <button
              type="button"
              className="sftp-filter-clear"
              data-testid="remote-filter-clear"
              aria-label={t('sftp.clearNameFilter')}
              title={t('sftp.clearNameFilter')}
              disabled={batchBusy}
              onClick={clearNameFilter}
            >
              <X size={12} strokeWidth={1.5} aria-hidden="true" />
            </button>
          )}
        </div>
        <button
          ref={showHiddenButtonRef}
          type="button"
          className="sftp-select-btn sftp-filter-toggle"
          data-testid="remote-show-hidden"
          aria-pressed={showHidden}
          aria-label={t('sftp.showHiddenFiles')}
          title={
            batchBusy ? t('sftp.batchBusy') : t('sftp.remoteShowHiddenHint')
          }
          disabled={batchBusy}
          onClick={() => applyShowHidden(!showHidden)}
        >
          {showHidden ? (
            <Eye size={13} strokeWidth={1.5} aria-hidden="true" />
          ) : (
            <EyeOff size={13} strokeWidth={1.5} aria-hidden="true" />
          )}
          <span className="sftp-filter-toggle-label">
            {t('sftp.showHiddenFiles')}
          </span>
        </button>
      </div>

      <SortControls sort={sort} onChange={changeSort} testIdPrefix="remote" />

      <div
        className="sftp-selectbar"
        role="toolbar"
        aria-label={t('sftp.selectionToolbar')}
      >
        {/* I2：选择控件与动作分组；窄栏整体换行到多行，动作始终可见可点。 */}
        <div className="sftp-select-group">
          <button
            type="button"
            className="sftp-select-btn"
            aria-pressed={selecting}
            disabled={batchBusy}
            title={batchBusy ? t('sftp.batchBusy') : t('sftp.selectMode')}
            onClick={toggleSelecting}
          >
            {t('sftp.selectMode')}
          </button>
          <button
            type="button"
            className="sftp-select-btn"
            disabled={batchBusy || sortedEntries.length === 0}
            title={batchBusy ? t('sftp.batchBusy') : t('sftp.selectAll')}
            onClick={selectAllEntries}
          >
            {t('sftp.selectAll')}
          </button>
          <button
            type="button"
            className="sftp-select-btn"
            disabled={batchBusy || selectedPaths.length === 0}
            title={batchBusy ? t('sftp.batchBusy') : t('sftp.clearSelection')}
            onClick={() => writeSelection([])}
          >
            {t('sftp.clearSelection')}
          </button>
          <span
            className="sftp-selection-count"
            data-testid="remote-selection-count"
            role="status"
            aria-live="polite"
          >
            {t('sftp.selectedCount', { count: selectedCount })}
          </span>
        </div>
        <div className="sftp-select-actions">
          <button
            type="button"
            className="sftp-select-btn"
            disabled={downloadDisabledReason !== undefined}
            title={downloadDisabledReason ?? t('sftp.downloadSelected')}
            aria-describedby={
              downloadDisabledReason === undefined
                ? undefined
                : `${batchHintId}-download`
            }
            onClick={() => {
              void runBatchDownload()
            }}
          >
            {t('sftp.downloadSelected')}
          </button>
          {downloadDisabledReason !== undefined && (
            <span
              id={`${batchHintId}-download`}
              className="visually-hidden"
            >
              {downloadDisabledReason}
            </span>
          )}
          <button
            type="button"
            className="sftp-select-btn danger"
            disabled={deleteDisabledReason !== undefined}
            title={deleteDisabledReason ?? t('sftp.deleteSelected')}
            aria-describedby={
              deleteDisabledReason === undefined
                ? undefined
                : `${batchHintId}-delete`
            }
            onClick={requestBatchDelete}
          >
            {t('sftp.deleteSelected')}
          </button>
          {deleteDisabledReason !== undefined && (
            <span
              id={`${batchHintId}-delete`}
              className="visually-hidden"
            >
              {deleteDisabledReason}
            </span>
          )}
        </div>
      </div>

      {batchNotice !== null && (
        <div
          className={`sftp-batch-notice ${batchNotice.kind}`}
          data-testid="remote-batch-notice"
          role={batchNotice.kind === 'partial' ? 'alert' : 'status'}
          title={batchNotice.detail ?? batchNotice.message}
        >
          {batchNotice.message}
        </div>
      )}

      {dropNotice !== null && (
        <div
          className="sftp-action-error"
          data-testid="remote-drop-notice"
          title={dropNotice.detail ?? dropNotice.message}
        >
          {dropNotice.message}
        </div>
      )}

      {actionError !== null && (
        <div className="sftp-action-error" data-testid="remote-action-error" title={actionError}>
          {t('sftp.actionFailed', { reason: actionError })}
        </div>
      )}

      {revealNotice !== null && (
        <div
          className="sftp-action-error"
          data-testid="remote-reveal-notice"
          title={revealNotice.detail ?? revealNotice.message}
        >
          {revealNotice.message}
        </div>
      )}

      {cleanupNotice !== null && cleanupNotice.deleted + cleanupNotice.failed > 0 && (
        <div
          className={`sftp-cleanup-notice${cleanupNotice.failed > 0 ? ' partial' : ' success'}`}
          data-testid="remote-cleanup-notice"
          role={cleanupNotice.failed > 0 ? 'alert' : 'status'}
        >
          {cleanupNotice.failed === 0
            ? t('sftp.partCleanupDone', { count: cleanupNotice.deleted })
            : cleanupNotice.deleted === 0
              ? t('sftp.partCleanupFailedNotice', { failed: cleanupNotice.failed })
              : t('sftp.partCleanupPartialNotice', {
                  deleted: cleanupNotice.deleted,
                  failed: cleanupNotice.failed,
                })}
        </div>
      )}

      {loading ? (
        <div className="sftp-loading" data-testid="remote-loading" aria-label={t('sftp.loading')}>
          {skeletonRows}
        </div>
      ) : error !== null ? (
        <div className="sftp-list-state" data-testid="remote-error">
          <span className="sftp-error-text" title={error}>
            {loadFailure === 'permission'
              ? t('sftp.loadPermission', { reason: error })
              : loadFailure === 'unavailable'
                ? t('sftp.loadUnavailable', { reason: error })
                : t('sftp.loadError', { reason: error })}
          </span>
          <button type="button" className="btn sftp-retry" onClick={reload}>
            {t('sftp.retry')}
          </button>
        </div>
      ) : entries.length === 0 ? (
        <div className="sftp-list-state" data-testid="remote-empty">
          {t('sftp.empty')}
        </div>
      ) : sortedEntries.length === 0 ? (
        // 目录本身非空，但当前呈现为空：区分“过滤无匹配”与“仅隐藏而无
        // 可见项”；不得显示成目录读取错误。
        nameFilter !== '' ? (
          <div className="sftp-list-state" data-testid="remote-filter-empty">
            <span>{t('sftp.filterNoMatch')}</span>
            <button
              type="button"
              className="btn sftp-retry"
              data-testid="remote-filter-clear-empty"
              onClick={clearNameFilter}
            >
              {t('sftp.clearNameFilter')}
            </button>
          </div>
        ) : (
          <div className="sftp-list-state" data-testid="remote-hidden-empty">
            <span>{t('sftp.hiddenAllFiltered')}</span>
            <button
              type="button"
              className="btn sftp-retry"
              data-testid="remote-show-hidden-empty"
              onClick={() => {
                applyShowHidden(true)
                showHiddenButtonRef.current?.focus()
              }}
            >
              {t('sftp.showHiddenFiles')}
            </button>
          </div>
        )
      ) : (
        <div
          className="sftp-list"
          data-testid="remote-list"
          ref={virtualListRef}
          // 空白区是明确的 Tab 停靠：Shift+F10/ContextMenu 打开空白菜单，
          // ArrowDown 进入首行；同时是空白右键菜单落点与关闭回焦目标。
          tabIndex={0}
          onScroll={handleVirtualScroll}
          onContextMenu={blankMenu}
          onKeyDown={onListKeyDown}
        >
          <div
            className="sftp-list-window"
            data-testid="remote-list-window"
            data-total-count={sortedEntries.length}
            data-virtual-start={virtualRange.start}
            data-virtual-end={virtualRange.end}
            data-total-height={virtualRange.totalHeight}
            style={{
              paddingTop: virtualRange.paddingTop,
              paddingBottom: virtualRange.paddingBottom,
            }}
          >
            {sortedEntries
              .slice(virtualRange.start, virtualRange.end)
              .map((entry, offset) =>
                renderRow(entry, virtualRange.start + offset),
              )}
          </div>
        </div>
      )}

      <TextPromptDialog
        open={prompt !== null}
        title={
          prompt?.kind === 'goto'
            ? t('sftp.gotoTitle')
            : prompt?.kind === 'rename'
              ? t('sftp.renameTitle')
              : t('sftp.newFolderTitle')
        }
        label={prompt?.kind === 'goto' ? t('sftp.pathLabel') : t('sftp.nameLabel')}
        initialValue={
          prompt?.kind === 'goto'
            ? path
            : prompt?.kind === 'rename'
              ? prompt.entry.name
              : ''
        }
        validate={prompt?.kind === 'goto' ? validateGoto : validateName}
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
              ? t('sftp.confirmDeleteDir', { path: pendingDelete.path })
              : t('sftp.confirmDeleteFile', { path: pendingDelete.path })
        }
        onConfirm={confirmDelete}
        onCancel={() => setPendingDelete(null)}
      />

      <ConfirmDialog
        open={pendingBatchDelete !== null}
        title={t('confirm.deleteTitle')}
        message={
          pendingBatchDelete === null
            ? ''
            : t('sftp.confirmDeleteSelected', {
                count: pendingBatchDelete.length,
                paths: pendingBatchDelete.map((entry) => entry.path).join('\n'),
              })
        }
        onConfirm={() => {
          void confirmBatchDelete()
        }}
        onCancel={() => setPendingBatchDelete(null)}
      />

      <ConfirmDialog
        open={pendingRename !== null}
        title={t('sftp.renameOverwriteTitle')}
        message={
          pendingRename === null
            ? ''
            : t('sftp.renameOverwriteMessage', {
                source: pendingRename.source.path,
                target: pendingRename.target,
              })
        }
        confirmLabel={t('sftp.overwrite')}
        danger
        onConfirm={confirmRenameOverwrite}
        onCancel={() => setPendingRename(null)}
      />

      {cleanup !== null && (
        <PartCleanupDialog
          open
          side="remote"
          dir={cleanup.dir}
          sessionId={sessionId}
          protectedPaths={cleanup.protectedPaths}
          onClose={() => setCleanup(null)}
          onDeleted={handlePartsDeleted}
        />
      )}

      <RemotePermissionDialog
        open={permissionTarget !== null}
        entry={permissionTarget}
        busy={permissionBusy}
        error={permissionError}
        onSave={submitPermission}
        onCancel={() => {
          if (permissionBusy) return
          closePermission()
        }}
      />

      <DeleteReconcileDialog
        state={deleteReconcile}
        onRetry={retryDelete}
        onClose={closeDeleteReconcile}
      />

      {/* 行/空白右键菜单（M2）：共享 ContextMenu（方向键/Esc/外部点击/
       * 滚动关闭、关闭回焦、窗沿翻转）；条目禁用原因经 aria-describedby
       * 关联 visually-hidden 文本。 */}
      <ContextMenu
        open={menu !== null}
        x={menu?.x ?? 0}
        y={menu?.y ?? 0}
        label={menu?.label}
        entries={menu?.entries ?? []}
        onClose={() => setMenu(null)}
        returnFocusRef={menuReturnRef}
        testId="sftp-context-menu"
      />
    </div>
  )
}

/**
 * 对外入口：contextKey 变化即重挂载内部视图，保证路径/排序/滚动状态
 * 严格按上下文隔离（同一组件实例切换上下文也不复用旧状态）。
 */
export default function RemoteBrowser(props: RemoteBrowserProps) {
  const contextKey = normalizeContextKey(props.contextKey)
  return <RemoteBrowserView key={contextKey} {...props} contextKey={contextKey} />
}
