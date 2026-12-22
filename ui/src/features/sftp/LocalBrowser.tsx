//! 本地浏览器（M2a Task 8）：双栏左列，浏览本机文件系统。
//!
//! - 起始路径：`@tauri-apps/api/path` 的 `homeDir()`；失败时显示可重试
//!   错误（不静默降级为空列表）；
//! - 列表：`local_list_dir` 拉取当前路径；行 = 图标（Folder/File）+ 名称
//!   （单行 ellipsis、title 全名）+ 大小（等宽 dim、右对齐；目录为占位符）
//!   + 修改时间（缺失 `—`，与远端同列样式）；
//! - 排序（Task 15）：默认名称升序（大小写不敏感自然序，目录与文件混排）；
//!   排序栏可切换名称/修改时间与升降序，状态为组件会话内状态，导航/刷新
//!   保留、卸载重置；mtime 缺失固定末尾，同值以名称升序作次级键；
//! - 导航：点击目录进入；工具栏 `..` 返回上级（根路径禁用）；面包屑根与
//!   路径段逐级可点（Windows 盘符根 `C:\` 单列，POSIX 根 `/`）；
//! - 拖拽源（F5 Task 3 起 Pointer Events）：文件行按下并移动超过阈值后
//!   可拖到远端栏；载荷为 `{path,name,isDir:false,size}`。目录行拖拽越过
//!   阈值时提示“目录拖拽暂不支持”并取消。HTML5 draggable/dataTransfer 已
//!   移除（Windows 上 Tauri 系统拖入处理器使其不可用）。
//! - drop 目标（Pointer Events）：接收远端源文件，按 Download 入队；目标
//!   目录为落点目录行路径，文件行/空白区取当前本地路径；入栏高亮由
//!   DualPane 按 `data-drag-over` 呈现。
//! - 在资源管理器中显示（F5 Task 3）：行右键菜单调用 `local_reveal_path`
//!   （Windows `explorer /select,`）；`.part` 临时文件禁用，非 Windows 由
//!   后端返回 unsupported-platform 并以行内提示说明。
//! - 临时文件清理（F2b Task 2）：工具栏“清理临时文件”按钮扫描当前目录
//!   中由本应用生成的 `.part`，候选默认全选；确认后只删除勾选项并刷新
//!   列表（保护项由传输 store 快照 + 后端复核排除）。
//! - 视图上下文（F3 Task 1）：按 contextKey 恢复/写回 localPath、localSort
//!   与 `.sftp-list` 滚动位置；有保存路径直接加载，否则 homeDir；读取
//!   失败保留该路径供重试；contextKey 变化由外层 key 重挂载，不串用。
//! - 盘符与路径输入（F5 Task 0）：盘符入口（“此电脑”）打开时拉取
//!   `local_list_roots`，选择盘符/“刷新”不阻塞当前列表；路径输入支持
//!   `D:\dir`、`D:/dir`、UNC `\\server\share` 与 POSIX 绝对路径，Enter 先
//!   列出成功再导航（失败保留当前目录/列表/选择并显示行内错误），Esc
//!   恢复当前路径。盘符相对路径 `D:foo` 明确拒绝；UNC 共享根视为根
//!   （上级禁用、面包屑根即共享根）。
//! - 多选与批量上传（F4 Task 1/2）：选择模式显示逐行复选框（文件与目录
//!   均可勾选）；工具栏全选/清空/已选数量；“上传选中”对文件逐项
//!   enqueueTransferWithConflict（沿用 onConflict），对目录递归收集后先建
//!   远端目录（父先建、空目录建）再按相对结构逐文件入队（整批共用一次性
//!   applyToAll 包装器）；不跟随链接类条目（符号链接/Windows junction）；
//!   深度/节点超限中止该目录并汇总。
//!   完成后清空本侧选择并通知远端栏刷新。选择按 contextKey 隔离，路径
//!   变化由 store 清空本侧选择。
//! - 名称过滤与隐藏开关（F5 Task 1）：工具栏下方独立一行，按当前
//!   contextKey 保存 localNameFilter/localShowHidden（popout 持久化）。
//!   过滤为大小写不敏感子串、不 trim 输入、空串显示全部，在排序前应用
//!   （排序只作用于可见项）；隐藏按后端 `is_hidden`（点文件/Windows
//!   HIDDEN/SYSTEM）判定，旧载荷缺失时按点文件兜底。默认显示隐藏文件。
//!   过滤/隐藏变化后从选择集移除不可见路径；全选只选可见项；批量上传
//!   只作用于可见选择。切换目录清空名称过滤（隐藏开关保留）；空态区分
//!   “无匹配结果”（清除过滤）与“无可见文件”（显示隐藏文件）。
//! - 大目录虚拟滚动（F5 Task 2）：固定行高 36px、overscan 8 行，只渲染
//!   视口 + overscan；上下占位保持总高度（行数 × 36px）。视口高度由
//!   `ResizeObserver` 跟踪，不可用（jsdom/未测量）固定回退 50 行。排序/
//!   过滤/选择/全选/批量/拖拽仍基于完整 `sortedEntries`，渲染切片只影响
//!   DOM；目录切换回到顶部，刷新/重挂载保留滚动位置。已知限制：行内复选
//!   框随行滚出窗口时会被卸载（无 roving tabindex），选择集不受影响。
//! - 只读属性（F5 Task 4）：行内只读徽标（可点击取消）+ 右键菜单切换；
//!   切换为乐观更新，失败恢复原状态并显示原因；链接条目不提供（不跟随
//!   目标）。只读属性来自后端 `is_readonly`（Windows 文件属性），非
//!   Windows 的切换由后端明确报错，不实现 ACL/chown。

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import { useTranslation } from 'react-i18next'
import { homeDir } from '@tauri-apps/api/path'
import {
  Check,
  ChevronDown,
  Eraser,
  Eye,
  EyeOff,
  File as FileIcon,
  Folder,
  HardDrive,
  Search,
  X,
} from 'lucide-react'
import SortControls from './SortControls'
import PartCleanupDialog from './PartCleanupDialog'
import { protectedPartPaths, type PartDeleteFailure } from './partCleanup'
import {
  filterDirectoryEntries,
  isLocalEntryHidden,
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
import {
  dropTargetDirectory,
  isRemoteDragPayload,
  isSafeEntryName,
  joinLocalPath,
  joinRemotePath,
  type DropNotice,
  type LocalDragPayload,
} from './dragDrop'
import { beginInternalDrag, registerInternalDropHandler } from './pointerDrag'
import {
  classifyRevealError,
  isPartPath,
  revealFailureKey,
} from './systemDrag'
import {
  createBatchConflictHandler,
  enqueueTransferWithConflict,
  listLocalDirectory,
  listLocalDirectoryWithPartial,
  listLocalRoots,
  mkdirRemote,
  remotePathExists,
  revealLocalPath,
  setLocalReadonly,
  type ConflictHandler,
  type LocalDirListing,
  type LocalEntry,
  type LocalRoot,
  type TransferAddResult,
  type TransferJob,
} from './transferApi'
import {
  MAX_RECURSION_DEPTH,
  MAX_RECURSION_NODES,
  RECURSIVE_INVALID_LISTING,
  RecursionLimitError,
  collectDirectoryTree,
  resolveRemoteTarget,
} from './directoryTransfer'
import { SFTP_ROW_HEIGHT, useVirtualList } from './virtualList'
import { isUpdatePromptOpen } from '../update/updateStore'
import { ALERT_DIALOG_OPEN_EVENT } from '../../components/alertDialogStack'
import { APP_LOCK_UI_CLOSE_EVENT } from '../appLock/api'
import { UPDATE_PROMPT_OPEN_EVENT } from '../../components/updatePromptGuard'
import { QUICK_COMMAND_PALETTE_OPEN_EVENT } from '../../components/quickCommandPaletteGuard'

export interface LocalBrowserProps {
  /** 视图上下文键（缺省 default；用于路径/排序/滚动隔离）。 */
  contextKey?: string
  /** 传输 store 的主机身份（DualPane 传入；入队登记与恢复门控用）。 */
  hostId?: string | null
  /** 后端 u64 会话号（下载入队用；与远端栏同一会话）。 */
  sessionId: number
  /** 冲突处理回调（T10 以 ConflictDialog 注入；缺省时提示且不入队）。 */
  onConflict?: ConflictHandler
  /** 对侧（远端）当前路径；缺省表示不可用（批量上传禁用）。 */
  peerPath?: string
  /** 当前路径回传（DualPane 汇总后作为远端栏的 peerPath）。 */
  onPathChange?: (path: string | null) => void
  /** 对侧批量下载完成后的刷新信号（递增触发本栏重新拉取列表）。 */
  refreshSignal?: number
  /** 批量上传完成（DualPane 据此刷新远端栏）。 */
  onBatchUploaded?: () => void
}

/** 批量操作结果提示：成功/部分失败（含原始错误 title）。 */
interface BatchNotice {
  kind: 'success' | 'partial'
  message: string
  detail?: string
}

/**
 * UNC 共享根（`\\server\share`）匹配；不匹配返回 null。
 * 只识别两个前导反斜杠 + 服务器 + 共享名，不读取任何网络内容。
 */
function uncShareRoot(path: string): string | null {
  const match = /^\\\\[^\\/]+[\\/][^\\/]+/.exec(path)
  return match === null ? null : match[0]
}

/** 路径是否 UNC 共享根本身（允许尾分隔符）。 */
function isUncShareRoot(path: string): boolean {
  const root = uncShareRoot(path)
  if (root === null) return false
  const rest = path.slice(root.length)
  return rest === '' || /^[\\/]+$/.test(rest)
}

/** 路径是否根（POSIX `/`、Windows 盘符根 `C:\` / `C:/`、UNC 共享根）。 */
function isLocalRoot(path: string): boolean {
  return (
    path === '/' ||
    path === '\\' ||
    /^[A-Za-z]:[\\/]$/.test(path) ||
    isUncShareRoot(path)
  )
}

/** 去掉末尾重复分隔符；根保持原样（UNC 共享根去掉尾分隔符）。 */
function trimTrailingSeparators(path: string): string {
  if (isUncShareRoot(path)) return uncShareRoot(path) ?? path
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
  const uncRoot = uncShareRoot(trimmed)
  if (uncRoot !== null) {
    // 分隔符取共享根后的实际字符（`\\server\share/dir` 保留 `/`）。
    const separator = trimmed[uncRoot.length] === '/' ? '/' : '\\'
    let prefix = uncRoot
    const crumbs = trimmed
      .slice(uncRoot.length)
      .split(/[\\/]+/)
      .filter((name) => name !== '')
      .map((name) => {
        prefix = `${prefix}${separator}${name}`
        return { name, path: prefix }
      })
    return { root: uncRoot, separator, crumbs }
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

/**
 * 路径输入的语法校验（F5 Task 0）：只判断“是否绝对/是否可交给后端”，
 * 不访问文件系统。可读性由提交时的目录预检决定（失败保留当前目录）。
 *
 * - `D:\dir` / `D:/dir`：Windows 绝对路径；
 * - `\\server\share...`：UNC 共享路径（必须包含服务器与共享名）；
 * - `/...`：POSIX 绝对路径（Windows 下也交给系统按当前盘根解释）；
 * - `D:foo` / `D:`：盘符相对路径明确拒绝，不按当前盘目录猜测；
 * - 其余相对路径拒绝。
 */
type LocalPathValidation =
  | { ok: true; path: string }
  | { ok: false; reason: 'empty' | 'absolute' | 'driveRelative' | 'uncInvalid' }

const PATH_ERROR_KEYS = {
  empty: 'sftp.localPathEmpty',
  absolute: 'sftp.localPathAbsolute',
  driveRelative: 'sftp.localPathDriveRelative',
  uncInvalid: 'sftp.localPathUncInvalid',
} as const

function validateLocalPathInput(raw: string): LocalPathValidation {
  const value = raw.trim()
  if (value === '') return { ok: false, reason: 'empty' }
  if (/^[A-Za-z]:[\\/]/.test(value)) {
    return { ok: true, path: normalizeLocalPath(value) }
  }
  // `D:foo` 与裸 `D:` 均为盘符相对路径（Windows 语义依赖每盘当前目录）。
  if (/^[A-Za-z]:/.test(value)) return { ok: false, reason: 'driveRelative' }
  if (value.startsWith('\\\\')) {
    // 设备命名空间 `\\?\` / `\\.\` 不是用户可浏览的共享路径。
    if (/^\\\\[?.][\\/]/.test(value)) return { ok: false, reason: 'uncInvalid' }
    if (uncShareRoot(value) === null) return { ok: false, reason: 'uncInvalid' }
    return { ok: true, path: normalizeLocalPath(value) }
  }
  // Windows 也接受 `//server/share` 形式的 UNC：统一归一为 `\\server\share`，
  // 保证后续面包屑/上级/请求字符串与盘符菜单一致（POSIX 双斜杠路径的
  // 差异属已知限制，Linux 非本任务交付目标）。
  if (value.startsWith('//')) {
    const normalized = value.replace(/\//g, '\\')
    // 归一后必须重新做设备命名空间检查：`//?/C:/...` → `\\?\C:\...`、
    // `//./PhysicalDrive0` → `\\.\PhysicalDrive0` 均不是可浏览目录。
    if (/^\\\\[?.][\\/]/.test(normalized)) {
      return { ok: false, reason: 'uncInvalid' }
    }
    if (uncShareRoot(normalized) === null) {
      return { ok: false, reason: 'uncInvalid' }
    }
    return { ok: true, path: normalizeLocalPath(normalized) }
  }
  if (value.startsWith('/')) {
    return { ok: true, path: normalizeLocalPath(value) }
  }
  return { ok: false, reason: 'absolute' }
}

/** 根标识（盘符统一大写；UNC 共享根大小写不敏感；POSIX 统一 `/`）。 */
function localRootKey(path: string | null): string | null {
  if (path === null) return null
  const drive = /^([A-Za-z]):[\\/]/.exec(path)
  if (drive !== null) return `${drive[1].toUpperCase()}:`
  const unc = uncShareRoot(path)
  if (unc !== null) return unc.toLowerCase()
  return '/'
}

/** 根短名（盘符 `C:`、UNC 共享根、POSIX `/`）；路径未就绪返回 null。 */
function localRootLabel(path: string | null): string | null {
  if (path === null) return null
  const drive = /^([A-Za-z]):[\\/]/.exec(path)
  if (drive !== null) return `${drive[1].toUpperCase()}:`
  const unc = uncShareRoot(path)
  if (unc !== null) return unc
  return '/'
}

/** `local_list_roots` 行守卫：名称与路径均为非空字符串。 */
function isLocalRootEntry(value: unknown): value is LocalRoot {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.name === 'string' &&
    record.name !== '' &&
    typeof record.path === 'string' &&
    record.path !== ''
  )
}

/** IPC 错误 → 文本（Tauri 拒绝值为字符串，前端 Error 取 message）。 */
function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

function isValidLocalDirListing(value: unknown): value is LocalDirListing {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (
    Array.isArray(record.entries) &&
    typeof record.partial === 'boolean' &&
    typeof record.skippedCount === 'number' &&
    Number.isInteger(record.skippedCount) &&
    record.skippedCount >= 0
  )
}

function normalizeSkippedCount(listing: LocalDirListing): number {
  return listing.partial && listing.skippedCount > 0 ? listing.skippedCount : 0
}

type LocalBrowserViewProps = LocalBrowserProps & { contextKey: string }

function LocalBrowserView({
  contextKey,
  hostId = null,
  sessionId,
  onConflict,
  peerPath,
  onPathChange,
  refreshSignal,
  onBatchUploaded,
}: LocalBrowserViewProps) {
  const { t } = useTranslation()
  // 当前 contextKey 的初始视图：有保存路径直接以该路径加载，否则走 homeDir。
  const initialView = getSftpViewContext(contextKey)
  const [path, setPath] = useState<string | null>(() => {
    const savedPath = initialView.localPath
    return savedPath === undefined || savedPath === '' ? null : savedPath
  })
  const [entries, setEntries] = useState<LocalEntry[]>([])
  const [partialSkippedCount, setPartialSkippedCount] = useState(0)
  const [loading, setLoading] = useState(true)
  const [homeError, setHomeError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [reloadToken, setReloadToken] = useState(0)
  const [dropNotice, setDropNotice] = useState<DropNotice | null>(null)
  // 右键菜单与“在资源管理器中显示”失败提示（F5 Task 3）。
  const [menu, setMenu] = useState<{ x: number; y: number; entry: LocalEntry } | null>(null)
  // 右键菜单来源行：关闭（alertdialog / 更新提示 / Esc）后回焦该行，
  // 与共享 ContextMenu 的 returnFocusRef 契约一致（N-10）。
  const menuTriggerRef = useRef<HTMLElement | null>(null)
  const [revealNotice, setRevealNotice] = useState<DropNotice | null>(null)
  // 只读属性（F5 Task 4）：进行中的路径与失败提示。切换为乐观更新，
  // 失败时恢复原状态并显示后端原因（非 Windows 明确不支持）。
  const [readonlyBusy, setReadonlyBusy] = useState<string | null>(null)
  const [readonlyError, setReadonlyError] = useState<string | null>(null)
  const [sort, setSort] = useState<SortState>(initialView.localSort)
  // 名称过滤与隐藏开关（F5 Task 1）：按 contextKey 恢复/写回，默认显示
  // 隐藏文件以保持既有可见性。
  const [nameFilter, setNameFilter] = useState(initialView.localNameFilter)
  const [showHidden, setShowHidden] = useState(initialView.localShowHidden)
  const filterInputRef = useRef<HTMLInputElement | null>(null)
  const showHiddenButtonRef = useRef<HTMLButtonElement | null>(null)
  // 挂载时读取当前 contextKey 的滚动位置；列表加载成功后恢复一次。
  const scrollRestoreRef = useRef<number | null>(
    initialView.localScrollTop > 0 ? initialView.localScrollTop : null,
  )
  // 清理对话框：打开时快照当前目录与传输保护路径，关闭后清空。
  const [cleanup, setCleanup] = useState<{
    dir: string
    protectedPaths: string[]
  } | null>(null)
  const [cleanupNotice, setCleanupNotice] = useState<{
    deleted: number
    failed: number
  } | null>(null)
  // 多选（F4 Task 1）：选择模式 + 批量上传进行态/结果提示。
  const [selecting, setSelecting] = useState(
    () => initialView.localSelectedPaths.length > 0,
  )
  const [batchBusy, setBatchBusy] = useState(false)
  const [batchNotice, setBatchNotice] = useState<BatchNotice | null>(null)
  // —— 盘符与路径输入（F5 Task 0）——
  // 输入框草稿与当前 path 分离：聚焦编辑期间不被异步 homeDir/导航覆盖；
  // 提交失败只写 pathError，不动 path/entries/选择。
  const [pathDraft, setPathDraft] = useState(path ?? '')
  // 聚焦期间不从异步路径解析覆盖草稿（用 ref 读取最新值，避免额外渲染）。
  const pathFocusedRef = useRef(false)
  const [pathError, setPathError] = useState<string | null>(null)
  const [pathBusy, setPathBusy] = useState(false)
  // 同步镜像：同一事件循环内的重复 Enter 不能穿过 state 更新时序。
  const pathBusyRef = useRef(false)
  // 进行中预检的目标路径：同一目标重复 Enter 忽略；新目标（如盘符选择）
  // 取消旧请求并重新读取。
  const pathInflightTargetRef = useRef<string | null>(null)
  const [rootsOpen, setRootsOpen] = useState(false)
  const [roots, setRoots] = useState<LocalRoot[]>([])
  const [rootsLoading, setRootsLoading] = useState(false)
  const [rootsError, setRootsError] = useState<string | null>(null)
  const mountedRef = useRef(true)
  // 路径提交序号：任何导航/新提交都会使旧预检结果失效（不覆盖新目录）。
  const pathSubmitSeqRef = useRef(0)
  // 盘符读取序号：关闭菜单/重新打开/刷新后丢弃晚到结果。
  const rootsSeqRef = useRef(0)
  // 路径输入预检成功后的目录列表：navigate 直接消费，避免重复拉取。
  const prefetchedRef = useRef<{
    target: string
    entries: LocalEntry[]
    skippedCount: number
  } | null>(null)
  const rootButtonRef = useRef<HTMLButtonElement | null>(null)
  const rootMenuRef = useRef<HTMLDivElement | null>(null)
  const rootMenuListRef = useRef<HTMLDivElement | null>(null)
  const pathInputRef = useRef<HTMLInputElement | null>(null)
  // 菜单关闭后的焦点目标（Esc/选择→触发按钮；Tab→相邻控件；外点→无）；
  // 在提交移除菜单后再聚焦，避免被移除的聚焦节点把 activeElement 落回 body。
  const rootsRestoreFocusRef = useRef<'trigger' | 'input' | null>(null)
  // 选择只存路径；订阅当前 contextKey 的选择数组（滚动/列表更新不换引用）。
  const selectedPaths = useSftpViewContextStore(
    (state) =>
      state.contexts[contextKey]?.localSelectedPaths ??
      initialView.localSelectedPaths,
  )
  // 当前路径回传（ref 避免 DualPane 内联回调导致 effect 反复执行）。
  const onPathChangeRef = useRef(onPathChange)
  useEffect(() => {
    onPathChangeRef.current = onPathChange
  }, [onPathChange])
  useEffect(() => {
    onPathChangeRef.current?.(path)
  }, [path])
  // 对侧批量下载完成：递增信号触发当前目录重新拉取（保留路径/排序/选择）。
  const refreshSignalRef = useRef(refreshSignal ?? 0)
  useEffect(() => {
    const signal = refreshSignal ?? 0
    if (signal === refreshSignalRef.current) return
    refreshSignalRef.current = signal
    setLoading(true)
    setError(null)
    setHomeError(null)
    setReloadToken((token) => token + 1)
  }, [refreshSignal])
  // 批量异步完成时用于判断目录是否已切换（M3：不覆盖新目录的选择）。
  const pathRef = useRef(path)
  useEffect(() => {
    pathRef.current = path
  }, [path])
  // 卸载后不再写状态（路径预检/盘符读取可能在组件销毁后才返回）。
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  // 盘符菜单打开期间：外部点击取消焦点回填，Esc 关闭并把焦点交还触发按钮。
  useEffect(() => {
    if (!rootsOpen) return
    const close = (focusTarget: 'trigger' | 'input' | null): void => {
      rootsSeqRef.current += 1
      rootsRestoreFocusRef.current = focusTarget
      setRootsOpen(false)
      setRootsLoading(false)
    }
    const onPointerDown = (event: MouseEvent): void => {
      if (isUpdatePromptOpen()) return
      const target = event.target
      if (!(target instanceof Node)) return
      if (rootMenuRef.current?.contains(target) === true) return
      if (rootButtonRef.current?.contains(target) === true) return
      close(null)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      if (isUpdatePromptOpen()) return
      close('trigger')
    }
    // M2c Task 3 复审：命令面板打开时关闭盘符菜单并回焦触发按钮（与 Esc
    // 同一关闭语义），避免 60 层菜单位于面板之上残留。
    const onQuickCommandPaletteOpen = (): void => close('trigger')
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener(
      QUICK_COMMAND_PALETTE_OPEN_EVENT,
      onQuickCommandPaletteOpen,
    )
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener(
        QUICK_COMMAND_PALETTE_OPEN_EVENT,
        onQuickCommandPaletteOpen,
      )
    }
  }, [rootsOpen])
  // 右键菜单打开期间：点击任意处 / Esc / 窗口尺寸变化关闭（同远端的行菜单）。
  // N-09/N-10：更新提示或 alertdialog 打开时关闭并回焦来源行（记录触发元素），
  // 避免 60 层菜单与更新提示/后开对话框并存造成焦点分裂。
  useEffect(() => {
    if (menu === null) return
    const close = (restoreFocus: boolean): void => {
      setMenu(null)
      if (!restoreFocus) return
      const trigger = menuTriggerRef.current
      if (trigger !== null && trigger.isConnected) {
        trigger.focus({ preventScroll: true })
      }
    }
    // 更新提示已打开时菜单不打开（打开即关闭），焦点回来源行。
    if (isUpdatePromptOpen()) {
      close(true)
      return
    }
    const onClick = (): void => {
      // 系统级更新提示打开时，点击提示层不关闭下层菜单。
      if (isUpdatePromptOpen()) return
      close(false)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      if (isUpdatePromptOpen()) return
      close(true)
    }
    // N-06：alertdialog 打开时关闭菜单（60 层不得覆盖后开层）并回焦来源。
    const onAlertDialogOpen = (): void => close(true)
    // N-09：更新提示打开时关闭并回焦来源。
    const onUpdatePromptOpen = (): void => close(true)
    // M2c Task 3 F1：命令面板（40）打开时关闭本地文件菜单并回焦来源行，
    // 避免 60 层菜单覆盖面板或截获 Esc。
    const onQuickCommandPaletteOpen = (): void => close(true)
    const onAppLockUiClose = (): void => close(false)
    const onResize = (): void => close(false)
    window.addEventListener('click', onClick)
    window.addEventListener('resize', onResize)
    window.addEventListener('keydown', onKey)
    window.addEventListener(ALERT_DIALOG_OPEN_EVENT, onAlertDialogOpen)
    window.addEventListener(UPDATE_PROMPT_OPEN_EVENT, onUpdatePromptOpen)
    window.addEventListener(
      QUICK_COMMAND_PALETTE_OPEN_EVENT,
      onQuickCommandPaletteOpen,
    )
    window.addEventListener(APP_LOCK_UI_CLOSE_EVENT, onAppLockUiClose)
    return () => {
      window.removeEventListener('click', onClick)
      window.removeEventListener('resize', onResize)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener(ALERT_DIALOG_OPEN_EVENT, onAlertDialogOpen)
      window.removeEventListener(UPDATE_PROMPT_OPEN_EVENT, onUpdatePromptOpen)
      window.removeEventListener(
        QUICK_COMMAND_PALETTE_OPEN_EVENT,
        onQuickCommandPaletteOpen,
      )
      window.removeEventListener(APP_LOCK_UI_CLOSE_EVENT, onAppLockUiClose)
    }
  }, [menu])

  // 菜单关闭后按目标回焦（提交卸载完成后再聚焦）。
  useEffect(() => {
    if (rootsOpen) return
    const target = rootsRestoreFocusRef.current
    if (target === null) return
    rootsRestoreFocusRef.current = null
    if (target === 'trigger') rootButtonRef.current?.focus()
    else pathInputRef.current?.focus()
  }, [rootsOpen])
  // 菜单打开后把焦点放到首个可用菜单项；加载中先聚焦菜单容器，列表到达
  // 后再落到首项。用户已把焦点移入菜单（如刷新/方向键）时不抢占。
  useEffect(() => {
    if (!rootsOpen) return
    const menu = rootMenuRef.current
    if (menu === null) return
    const active = document.activeElement
    // 焦点已在具体菜单项（方向键/刷新）时不抢占；仍停在菜单容器/列表容器
    // 时说明是加载中的临时焦点，列表到达后应落到首项。
    if (
      active instanceof HTMLElement &&
      active !== menu &&
      active !== rootMenuListRef.current &&
      menu.contains(active)
    ) {
      return
    }
    const first = menu.querySelector<HTMLElement>(
      '[role="menuitem"]:not([disabled]):not([aria-disabled="true"])',
    )
    if (first !== null) first.focus()
    else rootMenuListRef.current?.focus()
  }, [rootsOpen, rootsLoading, rootsError, roots])
  const batchHintId = useId()
  const rootMenuId = useId()
  const sessionValid = Number.isSafeInteger(sessionId) && sessionId > 0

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
          const resolved = normalizeLocalPath(home)
          // 解析结果写回当前上下文：重挂载/切回时无需再次解析 homeDir。
          updateSftpViewContext(contextKey, { localPath: resolved })
          // 用户已开始编辑路径时不覆盖草稿；否则输入框跟随当前路径。
          if (!pathFocusedRef.current) setPathDraft(resolved)
          setPath(resolved)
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
    // 路径输入已预检成功：直接采用同一份列表，避免重复读取目录。
    const prefetched = prefetchedRef.current
    if (prefetched !== null && prefetched.target === path) {
      prefetchedRef.current = null
      setEntries(prefetched.entries)
      setPartialSkippedCount(prefetched.skippedCount)
      setError(null)
      setLoading(false)
      return () => {
        active = false
      }
    }
    listLocalDirectoryWithPartial(path).then(
      (listing) => {
        if (!active) return
        // 线格式异常不把英文内部串暴露给用户（i18n 文案 + title 同文）。
        if (!isValidLocalDirListing(listing)) {
          setEntries([])
          setPartialSkippedCount(0)
          setError(t('sftp.invalidResponse'))
          setLoading(false)
          return
        }
        setEntries(listing.entries)
        setPartialSkippedCount(normalizeSkippedCount(listing))
        setError(null)
        setLoading(false)
      },
      (reason: unknown) => {
        if (!active) return
        setEntries([])
        setPartialSkippedCount(0)
        setError(errorText(reason))
        setLoading(false)
      },
    )
    return () => {
      active = false
    }
  }, [path, reloadToken, t, contextKey])

  // 名称过滤先于排序（F5 Task 1）：过滤/隐藏只改变呈现，不修改 entries；
  // 排序只作用于可见项。导航/刷新改变 entries 后自动重新应用。
  const visibleEntries = useMemo(
    () =>
      filterDirectoryEntries(
        entries,
        { filter: nameFilter, showHidden },
        isLocalEntryHidden,
      ),
    [entries, nameFilter, showHidden],
  )
  // 排序只作用于当前目录视图：复制后排序，不修改 IPC 返回数组的顺序。
  // 导航/刷新改变 entries 后自动重新应用；卸载即随组件状态重置。
  const sortedEntries = useMemo(
    () => sortDirectoryEntries(visibleEntries, sort, (entry) => entry.mtime_secs),
    [visibleEntries, sort],
  )

  // —— 大目录虚拟滚动（F5 Task 2）——
  // 窗口以完整 `sortedEntries` 行数计算，只决定 DOM 渲染切片；排序/过滤/
  // 选择/全选/批量/拖拽仍读取完整列表。滚动位置按 contextKey 写回（节流
  // 落盘由 sftpViewContext 负责）。
  const handleScrollTop = useCallback(
    (next: number): void => {
      updateSftpViewContext(contextKey, { localScrollTop: next })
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
    if (loading || homeError !== null || error !== null) return
    const target = scrollRestoreRef.current
    if (target === null) return
    scrollRestoreRef.current = null
    scrollToVirtual(target)
  }, [loading, homeError, error, entries.length, scrollToVirtual])

  // —— 多选与目录递归（F4 Task 1/2）——
  const selectedSet = useMemo(() => new Set(selectedPaths), [selectedPaths])
  // 批量动作只作用于当前目录中确实存在的已选项；陈旧路径不参与动作。
  // F4 Task 2：目录与文件同样可勾选（目录按递归展开）。
  const selectedEntries = useMemo(
    () => sortedEntries.filter((entry) => selectedSet.has(entry.path)),
    [sortedEntries, selectedSet],
  )
  const selectedCount = selectedEntries.length

  /** 写入本侧选择（路径数组；不存条目对象）。 */
  const writeSelection = (paths: readonly string[]): void => {
    updateSftpViewContext(contextKey, { localSelectedPaths: paths })
  }

  /** 读取最新选择快照：同一事件循环内连续过滤变化时不以陈旧闭包为准。 */
  const readSelection = (): readonly string[] =>
    useSftpViewContextStore.getState().contexts[contextKey]
      ?.localSelectedPaths ?? initialView.localSelectedPaths

  /**
   * 过滤/隐藏变化后移除不可见路径（F5 Task 1）：不可见条目不得留在选择集
   * 中参与批量动作。列表尚未加载时不清理（避免加载期误清空恢复的选择）。
   */
  const pruneSelection = (
    nextFilter: string,
    nextShowHidden: boolean,
  ): void => {
    if (loading || homeError !== null || error !== null) return
    const selected = readSelection()
    if (selected.length === 0) return
    const visible = new Set(
      filterDirectoryEntries(
        entries,
        { filter: nextFilter, showHidden: nextShowHidden },
        isLocalEntryHidden,
      ).map((entry) => entry.path),
    )
    const kept = selected.filter((entryPath) => visible.has(entryPath))
    if (kept.length !== selected.length) writeSelection(kept)
  }

  /** 名称过滤变化：写回当前上下文 + 清理不可见选择。 */
  const applyNameFilter = (next: string): void => {
    if (next === nameFilter) return
    setNameFilter(next)
    updateSftpViewContext(contextKey, { localNameFilter: next })
    pruneSelection(next, showHidden)
  }

  /** 隐藏开关变化：写回当前上下文 + 清理不可见选择。 */
  const applyShowHidden = (next: boolean): void => {
    if (next === showHidden) return
    setShowHidden(next)
    updateSftpViewContext(contextKey, { localShowHidden: next })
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
    if (batchBusy || loading || homeError !== null || error !== null) return
    if (nameFilter === '' && showHidden) return
    const selected =
      useSftpViewContextStore.getState().contexts[contextKey]
        ?.localSelectedPaths ?? []
    if (selected.length === 0) return
    const visible = new Set(
      filterDirectoryEntries(
        entries,
        { filter: nameFilter, showHidden },
        isLocalEntryHidden,
      ).map((entry) => entry.path),
    )
    const kept = selected.filter((entryPath) => visible.has(entryPath))
    if (kept.length !== selected.length) {
      updateSftpViewContext(contextKey, { localSelectedPaths: kept })
    }
  }, [
    batchBusy,
    loading,
    homeError,
    error,
    entries,
    nameFilter,
    showHidden,
    contextKey,
  ])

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

  /** 全选：文件与目录都进入选择（目录由批量上传递归展开）。 */
  const selectAllEntries = (): void => {
    setSelecting(true)
    writeSelection(sortedEntries.map((entry) => entry.path))
  }

  /** 批量上传（F4 Task 2）：文件直接入队，目录递归展开为目录 + 文件。
   * 目录按父先建（远端已存在则合并），文件逐项冲突解析；整批共用一次性
   * applyToAll 包装器（每批独立）。目标为远端当前路径。 */
  const runBatchUpload = async (): Promise<void> => {
    if (
      batchBusy ||
      !sessionValid ||
      peerPath === undefined ||
      selectedEntries.length === 0
    ) {
      return
    }
    // M3：记录起始目录；批量期间导航后不得清空/覆盖新目录选择与结果条。
    const startPath = pathRef.current
    setBatchBusy(true)
    setBatchNotice(null)
    setDropNotice(null)
    const requests: EnqueueRequest[] = []
    const results: TransferAddResult[] = []
    // M4：失败/未处理项保留选中；成功入队与用户跳过项从选择中移除。
    const failedPaths = new Set<string>()
    // 未注入冲突入口时保持原语义：冲突返回 conflict-unhandled（不静默覆盖）。
    const batchOnConflict =
      onConflict === undefined ? undefined : createBatchConflictHandler(onConflict)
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
    const noteFailure = (path: string, error: string): void => {
      if (details.length < 20) details.push(`${path}: ${error}`)
    }

    /** 单项文件入队；返回是否已完成（入队或用户跳过）。 */
    const enqueueUploadFile = async (
      localPath: string,
      name: string,
      size: number,
      remoteDir: string,
    ): Promise<boolean> => {
      const job: TransferJob = {
        session_id: sessionId,
        direction: 'upload',
        local_path: localPath,
        remote_path: joinRemotePath(remoteDir, name),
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
        noteFailure(job.remote_path, errorText(reason))
        return false
      }
    }

    for (const entry of selectedEntries) {
      // C1：本地名称同样做防御性校验，拒绝分隔符/`.`/`..`/空名。
      if (!isSafeEntryName(entry.name)) {
        unsafe += 1
        failedPaths.add(entry.path)
        noteFailure(entry.path, t('sftp.unsafeEntryName'))
        continue
      }
      // 链接类条目（符号链接/Windows junction，文件或目录）一律不跟随、不传输；
      // 作为已处理项移出选择。
      if (entry.is_symlink === true) {
        symlinks += 1
        continue
      }
      // F5 R2：特殊文件（FIFO/字符/块设备等 is_file=false）不调用入队。
      if (!entry.is_dir && entry.is_file === false) {
        special += 1
        noteFailure(entry.name, t('sftp.unsupportedFileType'))
        continue
      }
      if (!entry.is_dir) {
        files += 1
        if (!(await enqueueUploadFile(entry.path, entry.name, entry.size, peerPath))) {
          failedPaths.add(entry.path)
        }
        continue
      }

      // 目录：先完整收集（超限不产生部分计划），再建目录、逐文件入队。
      let tree
      try {
        tree = await collectDirectoryTree(
          { path: entry.path, name: entry.name },
          listLocalDirectory,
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
      special += tree.special
      unsafe += tree.unsafe
      // 该选中目录内的部分失败时保留选择，便于缩小范围后重试。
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

      const rootTarget = joinRemotePath(peerPath, entry.name)
      const failedRelative = new Set<string>()
      const hasFailedAncestor = (relative: string): boolean => {
        if (failedRelative.has('')) return true
        const parts = relative.split('/')
        for (let index = 1; index <= parts.length; index += 1) {
          if (failedRelative.has(parts.slice(0, index).join('/'))) return true
        }
        return false
      }

      // 父目录先建：BFS 计划保证顺序；远端已存在则合并（只补不删）。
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
        const parent = resolveRemoteTarget(rootTarget, file.relative)
        if (!(await enqueueUploadFile(file.sourcePath, file.name, file.size, parent))) {
          entryFailed = true
        }
      }
      if (entryFailed) failedPaths.add(entry.path)
    }

    if (requests.length > 0) {
      // 队列视图按每文件后端结果登记（rename 目标由 trackEnqueued 落位）。
      await useTransferStore.getState().trackEnqueued(requests, results)
    }
    const queued = requests.length
    const remainingSelection = selectedEntries
      .filter((entry) => failedPaths.has(entry.path))
      .map((entry) => entry.path)
    setBatchBusy(false)
    if (pathRef.current === startPath) {
      // M1（评审轮次 1）：主行只保留入队/目录/文件/失败；跳过、符号链接、
      // 冲突未处理、不安全、结果异常、超限等细节放 title。danger 仅由真正
      // 失败类指标（failed/unhandled/invalid/unsafe/limited）驱动，跳过与
      // 符号链接不计入失败色。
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
      writeSelection(remainingSelection)
    }
    onBatchUploaded?.()
  }

  /** 切换目录（清空旧列表与错误；同路径点击不重复拉取）。
   * `preloaded` 为路径输入预检成功的列表（复用结果，避免二次读取）。
   * 任何导航都会使进行中的路径预检失效，防止晚到结果覆盖新目录。 */
  const navigate = (
    next: string,
    preloaded?: { entries: LocalEntry[]; skippedCount: number },
  ): void => {
    pathSubmitSeqRef.current += 1
    pathBusyRef.current = false
    pathInflightTargetRef.current = null
    setPathBusy(false)
    const target = normalizeLocalPath(next)
    if (target === path) {
      setPathError(null)
      setPathDraft(target)
      return
    }
    prefetchedRef.current =
      preloaded === undefined
        ? null
        : { target, entries: preloaded.entries, skippedCount: preloaded.skippedCount }
    // 路径写回当前上下文；新目录从顶部开始，旧滚动不再恢复。
    // 名称过滤随目录切换清空（新目录沿用旧过滤会只剩空态）；隐藏开关是
    // 显示偏好，跨目录保留。
    const clearingFilter = nameFilter !== ''
    updateSftpViewContext(contextKey, {
      localPath: target,
      localScrollTop: 0,
      ...(clearingFilter ? { localNameFilter: '' } : {}),
    })
    if (clearingFilter) setNameFilter('')
    // 新目录从顶部开始：清空虚拟滚动内存位置（旧列表节点随后卸载）。
    resetVirtualScroll()
    scrollRestoreRef.current = null
    setLoading(true)
    setError(null)
    setHomeError(null)
    setPathError(null)
    setPathDraft(target)
    if (rootsOpen) {
      // 导航覆盖打开的盘符菜单：作废盘符读取并明确回焦触发按钮。
      rootsSeqRef.current += 1
      rootsRestoreFocusRef.current = 'trigger'
    }
    setRootsOpen(false)
    setDropNotice(null)
    setReadonlyError(null)
    setCleanupNotice(null)
    setBatchNotice(null)
    setPartialSkippedCount(0)
    setEntries([])
    setPath(target)
  }

  /** 路径输入提交：先语法校验，再以目录读取预检可读性。
   * 只有预检成功才切换路径（列表直接复用）；空/非法/不可读均在行内提示，
   * 保留当前目录、列表与选择。Esc 由输入框处理（恢复当前路径）。 */
  const submitPathInput = async (raw: string): Promise<void> => {
    const validation = validateLocalPathInput(raw)
    if (!validation.ok) {
      setPathError(t(PATH_ERROR_KEYS[validation.reason]))
      return
    }
    const target = validation.path
    // 预检进行中：同一目标重复 Enter 忽略；新目标（例如盘符菜单选择）先
    // 取消旧请求，避免慢预检结果覆盖新导航。
    if (pathBusyRef.current) {
      if (pathInflightTargetRef.current === target) return
      pathSubmitSeqRef.current += 1
      pathBusyRef.current = false
      pathInflightTargetRef.current = null
      setPathBusy(false)
    }
    setPathError(null)
    if (target === path) {
      setPathDraft(target)
      return
    }
    const seq = pathSubmitSeqRef.current + 1
    pathSubmitSeqRef.current = seq
    pathBusyRef.current = true
    pathInflightTargetRef.current = target
    setPathBusy(true)
    try {
      const listing = await listLocalDirectoryWithPartial(target)
      if (!mountedRef.current || seq !== pathSubmitSeqRef.current) return
      // 线格式异常同样不切换目录；沿用目录列表的 i18n 文案。
      if (!isValidLocalDirListing(listing)) {
        setPathError(t('sftp.invalidResponse'))
        return
      }
      pathBusyRef.current = false
      pathInflightTargetRef.current = null
      setPathBusy(false)
      setPathDraft(target)
      navigate(target, {
        entries: listing.entries,
        skippedCount: normalizeSkippedCount(listing),
      })
    } catch (reason) {
      if (!mountedRef.current || seq !== pathSubmitSeqRef.current) return
      setPathError(
        t('sftp.localPathUnreadable', { reason: errorText(reason) }),
      )
    } finally {
      if (mountedRef.current && seq === pathSubmitSeqRef.current) {
        pathBusyRef.current = false
        pathInflightTargetRef.current = null
        setPathBusy(false)
      }
    }
  }

  /** 取消进行中的路径预检（Esc/草稿变化/打开盘符菜单）：晚到结果不得
   * 导航或回写草稿。 */
  const cancelPathSubmit = (): void => {
    pathSubmitSeqRef.current += 1
    pathBusyRef.current = false
    pathInflightTargetRef.current = null
    setPathBusy(false)
  }

  /** 盘符菜单读取/刷新：失败只写菜单错误，保留上次成功列表并标记过期；
   * 不阻塞当前目录列表。根枚举线格式错误使用专用文案。 */
  const refreshRoots = async (): Promise<void> => {
    const seq = rootsSeqRef.current + 1
    rootsSeqRef.current = seq
    setRootsLoading(true)
    setRootsError(null)
    try {
      const list = await listLocalRoots()
      if (!mountedRef.current || seq !== rootsSeqRef.current) return
      if (!Array.isArray(list) || !list.every(isLocalRootEntry)) {
        // 保留 roots：刷新失败不得丢弃上次成功列表。
        setRootsError(t('sftp.localRootsInvalid'))
        return
      }
      setRoots(list)
    } catch (reason) {
      if (!mountedRef.current || seq !== rootsSeqRef.current) return
      setRootsError(errorText(reason))
    } finally {
      if (mountedRef.current && seq === rootsSeqRef.current) {
        setRootsLoading(false)
      }
    }
  }

  /** 关闭盘符菜单：作废进行中的读取，避免晚到结果写回已关闭菜单。
   * `focusTarget` 为关闭后的焦点目标：Esc/选择/再次点击触发按钮→trigger；
   * Tab→input；外部点击→null（不抢焦点）。 */
  const closeRoots = (focusTarget: 'trigger' | 'input' | null = null): void => {
    rootsSeqRef.current += 1
    rootsRestoreFocusRef.current = focusTarget
    setRootsOpen(false)
    setRootsLoading(false)
  }

  /** 盘符入口：每次打开都刷新（盘符可插拔/映射变化），关闭不写任何设置。 */
  const toggleRoots = (): void => {
    if (rootsOpen) {
      closeRoots('trigger')
      return
    }
    // 打开菜单即取消 in-flight 路径预检：慢预检不得在菜单打开期间改写
    // 当前目录，之后的选择/刷新均以新目标重新读取。
    cancelPathSubmit()
    rootsRestoreFocusRef.current = null
    setRootsOpen(true)
    void refreshRoots()
  }

  /** 菜单内方向键/Home/End 跳转（只认可用 menuitem，含刷新项）。 */
  const handleRootMenuKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
  ): void => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeRoots('trigger')
      return
    }
    if (event.key === 'Tab') {
      // 菜单关闭后把焦点交给相邻控件（Tab→路径输入，Shift+Tab→触发按钮）。
      event.preventDefault()
      closeRoots(event.shiftKey ? 'trigger' : 'input')
      return
    }
    const menu = rootMenuRef.current
    if (menu === null) return
    const items = Array.from(
      menu.querySelectorAll<HTMLElement>(
        '[role="menuitem"]:not([disabled]):not([aria-disabled="true"])',
      ),
    )
    if (items.length === 0) return
    const active = document.activeElement
    const index = items.findIndex((item) => item === active)
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      items[index < 0 ? 0 : (index + 1) % items.length].focus()
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      const nextIndex =
        index < 0 ? items.length - 1 : (index - 1 + items.length) % items.length
      items[nextIndex].focus()
    } else if (event.key === 'Home') {
      event.preventDefault()
      items[0].focus()
    } else if (event.key === 'End') {
      event.preventDefault()
      items[items.length - 1].focus()
    }
  }

  /** 排序变化：组件状态 + 当前上下文写回（两侧独立）。 */
  const changeSort = (next: SortState): void => {
    setSort(next)
    updateSftpViewContext(contextKey, { localSort: next })
  }

  /** 错误重试：homeDir 失败重试起始路径；目录读取失败重拉当前路径。 */
  const retry = (): void => {
    setLoading(true)
    setError(null)
    setHomeError(null)
    setPartialSkippedCount(0)
    setReloadToken((token) => token + 1)
  }

  /** 打开清理对话框：快照当前目录与传输 store 的非 done partPath。 */
  const openCleanup = (): void => {
    if (path === null) return
    setCleanup({ dir: path, protectedPaths: protectedPartPaths() })
    setCleanupNotice(null)
  }

  /** 删除请求完成：刷新当前目录并展示删除/失败数量（部分失败详情在对话框）。 */
  const handlePartsDeleted = (
    deleted: number,
    failed: PartDeleteFailure[],
  ): void => {
    setCleanupNotice({ deleted, failed: failed.length })
    retry()
  }

  // —— 本地侧 drop 目标（远端 → 本地 = Download）——
  // F5 Task 3 起内部拖拽走 Pointer Events：落点元素由 pointerDrag 传入，
  // 与既有目录行/空白区目标解析共用 dropTargetDirectory。

  const handleInternalDrop = (payload: unknown, element: Element | null): void => {
    if (!isRemoteDragPayload(payload)) {
      setDropNotice({ message: t('sftp.invalidDragPayload') })
      return
    }
    if (payload.is_dir) {
      setDropNotice({ message: t('sftp.directoryDragUnsupported') })
      return
    }
    // 起始路径尚未解析（homeDir 失败/加载中）：没有可用目标目录。
    if (path === null) {
      setDropNotice({ message: t('sftp.dropTargetUnavailable') })
      return
    }

    const targetDir = dropTargetDirectory(element, path)
    setDropNotice(null)
    const job: TransferJob = {
      session_id: sessionId,
      direction: 'download',
      local_path: joinLocalPath(targetDir, payload.name),
      remote_path: payload.path,
    }
    // 入队登记的 UI 已知元数据（size 来自远端拖拽载荷；旧载荷缺省 0）。
    const request: EnqueueRequest = {
      hostId,
      sessionId,
      direction: 'download',
      localPath: job.local_path,
      remotePath: job.remote_path,
      size:
        typeof payload.size === 'number' &&
        Number.isFinite(payload.size) &&
        payload.size > 0
          ? payload.size
          : 0,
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

  // 落点处理器随渲染刷新：闭包读取当前 path/sessionId 与最新回调。
  useEffect(() => registerInternalDropHandler('local', handleInternalDrop))

  /** 行按下：文件行登记为内部拖拽源；目录/特殊文件/链接越过阈值时提示并取消。 */
  const startInternalDrag = (
    entry: LocalEntry,
    event: ReactPointerEvent<HTMLDivElement>,
  ): void => {
    setDropNotice(null)
    setRevealNotice(null)
    // F5 R2：特殊文件（FIFO/设备）与链接类条目不作为拖拽源，避免打开设备
    // 或把链接目标当普通文件入队；载荷仍带标记供远端守卫二次校验。
    // 目录的 is_file 也为 false，必须先按 is_dir 区分，避免误报特殊文件。
    const special =
      entry.is_symlink === true || (!entry.is_dir && entry.is_file === false)
    const payload: LocalDragPayload = {
      path: entry.path,
      name: entry.name,
      isDir: entry.is_dir,
      size: entry.size,
      isFile: entry.is_file !== false,
      isSymlink: entry.is_symlink === true,
    }
    beginInternalDrag(
      {
        side: 'local',
        payload,
        rejected: entry.is_dir || special,
        onRejected: () =>
          setDropNotice({
            message: t(
              special
                ? 'sftp.specialDragUnsupported'
                : 'sftp.directoryDragUnsupported',
            ),
          }),
      },
      event,
    )
  }

  /** 右键菜单：文件/目录均提供“在资源管理器中显示”（.part 禁用）与只读切换。 */
  const rowMenu = (entry: LocalEntry, event: ReactMouseEvent): void => {
    event.preventDefault()
    event.stopPropagation()
    // N-10：记录菜单来源行，关闭（alertdialog/更新提示/Esc）后回焦该行。
    menuTriggerRef.current =
      event.currentTarget instanceof HTMLElement ? event.currentTarget : null
    // 菜单宽约 160px、高约 120px（两项）：窄栏/靠右靠下时夹到窗口内。
    setMenu({
      x: Math.min(event.clientX, Math.max(0, window.innerWidth - 160)),
      y: Math.min(event.clientY, Math.max(0, window.innerHeight - 120)),
      entry,
    })
  }

  /**
   * 切换本地只读属性（F5 Task 4）：先乐观更新行状态，命令失败恢复原值并
   * 显示原因；链接类条目不提供（后端拒绝，不跟随目标）。
   */
  const toggleReadonly = (entry: LocalEntry): void => {
    if (readonlyBusy !== null || entry.is_symlink === true) return
    const next = entry.is_readonly !== true
    const previous = entry.is_readonly === true
    setReadonlyError(null)
    setReadonlyBusy(entry.path)
    setEntries((current) =>
      current.map((candidate) =>
        candidate.path === entry.path
          ? { ...candidate, is_readonly: next }
          : candidate,
      ),
    )
    void setLocalReadonly(entry.path, next).then(
      () => setReadonlyBusy(null),
      (reason: unknown) => {
        setEntries((current) =>
          current.map((candidate) =>
            candidate.path === entry.path
              ? { ...candidate, is_readonly: previous }
              : candidate,
          ),
        )
        setReadonlyBusy(null)
        setReadonlyError(errorText(reason))
      },
    )
  }

  /** 在资源管理器中显示：后端校验存在性/平台；.part 与受保护临时文件拒绝。 */
  const revealEntry = (entry: LocalEntry): void => {
    if (isPartPath(entry.name)) {
      setRevealNotice({ message: t('sftp.revealPartFile') })
      return
    }
    setRevealNotice(null)
    void revealLocalPath(entry.path).then(
      () => setRevealNotice(null),
      (reason: unknown) => {
        const detail = errorText(reason)
        const kind = classifyRevealError(reason)
        setRevealNotice({
          // 本地条目不存在与“尚未下载副本”区分文案（F5 R1 Minor 7）。
          message: t(
            kind === 'missing' ? 'sftp.revealLocalMissing' : revealFailureKey(kind),
            { reason: detail },
          ),
          detail,
        })
      },
    )
  }

  const renderRow = (entry: LocalEntry, index: number): ReactNode => {
    const isDir = entry.is_dir
    const isLink = entry.is_symlink === true
    const isReadonly = entry.is_readonly === true
    const readonlyHint = t(
      isReadonly ? 'sftp.readonlyClearHint' : 'sftp.readonlySetHint',
    )
    const selected = selectedSet.has(entry.path)
    const linkHint = t(
      isDir ? 'sftp.symlinkDirHint' : 'sftp.symlinkHint',
      { name: entry.name },
    )
    return (
      <div
        key={entry.path}
        className={`sftp-row${isDir ? ' dir' : ''}${selecting ? ' selecting' : ''}${
          selected ? ' selected' : ''
        }`}
        // 行高由 JS 常量驱动（与虚拟滚动计算同源）；CSS 36px 为兜底。
        style={{ height: SFTP_ROW_HEIGHT }}
        data-testid={`local-entry-${entry.name}`}
        data-name={entry.name}
        data-path={entry.path}
        data-index={index}
        data-is-dir={isDir ? '1' : '0'}
        data-is-symlink={entry.is_symlink === true ? '1' : '0'}
        data-readonly={isReadonly ? '1' : '0'}
        data-selected={selected ? '1' : '0'}
        // N-10：行可编程聚焦（不进入 Tab 顺序），右键菜单关闭后回焦来源行。
        tabIndex={-1}
        // 内部拖拽源（Pointer Events）：文件行可拖到远端；目录行越过阈值
        // 提示不支持并取消。交互控件（复选框等）上的按下由 pointerDrag 忽略。
        onPointerDown={(event) => startInternalDrag(entry, event)}
        onContextMenu={(event) => rowMenu(entry, event)}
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
              {t(isDir ? 'sftp.symlinkDirBadge' : 'sftp.symlinkBadge')}
            </span>
          )}
          {isReadonly && (
            <button
              type="button"
              className="sftp-readonly-badge"
              data-testid={`local-readonly-badge-${entry.name}`}
              aria-label={readonlyHint}
              title={readonlyHint}
              disabled={readonlyBusy !== null || isLink}
              onClick={(event) => {
                event.stopPropagation()
                toggleReadonly(entry)
              }}
            >
              {t('sftp.readonlyBadge')}
            </button>
          )}
        </span>
        <span className="sftp-size">{isDir ? t('sftp.noSize') : formatBytes(entry.size)}</span>
        <span className="sftp-mtime">{formatRemoteMtime(entry.mtime_secs)}</span>
      </div>
    )
  }

  const skeletonRows = Array.from({ length: 5 }, (_, index) => (
    <div key={index} className="sftp-row skeleton" aria-hidden="true">
      <span className="sftp-skel-icon" />
      <span className="sftp-skel-name" />
      <span className="sftp-skel-meta short" />
      <span className="sftp-skel-meta short" />
    </div>
  ))

  // 面包屑：(path 未就绪时为空)。根按钮可导航；crumbs 逐级累计路径。
  const breadcrumb = path === null ? null : localPathCrumbs(path)
  const parent = path === null ? null : parentLocalPath(path)
  const failure = homeError ?? error
  const currentRootKey = localRootKey(path)
  const currentRootLabel =
    localRootLabel(path) ?? t('sftp.localThisComputer')
  // 上传选中门控：会话有效 → 对侧路径可用 → 有选中文件 → 非批量进行中。
  const uploadDisabledReason = !sessionValid
    ? t('sftp.batchSessionUploadUnavailable')
    : peerPath === undefined
      ? t('sftp.batchPeerUnavailableUpload')
      : selectedCount === 0
        ? t('sftp.batchNoSelection')
        : batchBusy
          ? t('sftp.batchBusy')
          : undefined

  return (
    <div
      className="local-browser"
      data-testid="local-browser"
      data-context-key={contextKey}
      data-path={path ?? ''}
      data-peer-path={peerPath ?? ''}
      data-name-filter={nameFilter}
      data-show-hidden={showHidden ? '1' : '0'}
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
                  {/* 根字符串通常已含尾分隔符（`/`、`C:\`）：仅段间渲染
                   * 分隔符；UNC 共享根不带尾分隔符，首段前需补一个。 */}
                  {(index > 0 ||
                    !breadcrumb.root.endsWith(breadcrumb.separator)) && (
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
        <button
          type="button"
          className="row-btn sftp-cleanup"
          aria-label={t('sftp.partCleanup')}
          title={
            path === null ? t('sftp.partCleanupUnavailable') : t('sftp.partCleanup')
          }
          disabled={path === null}
          onClick={openCleanup}
        >
          <Eraser size={14} strokeWidth={1.5} />
        </button>
      </div>

      {/* 盘符/“此电脑”入口 + 可编辑路径（F5 Task 0）：独立一行，与面包屑
       * 同密度；盘符菜单浮在路径栏下方，不挤压列表；错误行独立展示。 */}
      <div className="sftp-pathbar">
        <div className="sftp-root-select">
          <button
            ref={rootButtonRef}
            type="button"
            className="sftp-root-btn"
            aria-label={t('sftp.localRootsLabel')}
            title={t('sftp.localRootsLabel')}
            aria-haspopup="menu"
            aria-expanded={rootsOpen}
            aria-controls={rootsOpen ? rootMenuId : undefined}
            onClick={toggleRoots}
          >
            <HardDrive size={13} strokeWidth={1.5} aria-hidden="true" />
            <span className="sftp-root-label">{currentRootLabel}</span>
            <ChevronDown size={12} strokeWidth={1.5} aria-hidden="true" />
          </button>
          {rootsOpen && (
            <div
              ref={rootMenuRef}
              className="sftp-root-menu"
              data-testid="local-root-menu"
              onClick={(event) => event.stopPropagation()}
              onKeyDown={handleRootMenuKeyDown}
            >
              <div className="sftp-root-menu-title" role="presentation">
                {t('sftp.localThisComputer')}
              </div>
              {/* 状态/错误放在 menu 外壳（role=menu 只包 menuitem），
               * 避免 status/alert 作为 menu 直接子项破坏 ARIA 结构。 */}
              {rootsLoading && (
                <div
                  className="sftp-root-menu-state"
                  data-testid="local-roots-loading"
                  role="status"
                >
                  {t('sftp.localRootsLoading')}
                </div>
              )}
              {rootsError !== null && (
                <div
                  className="sftp-root-menu-state error"
                  data-testid="local-roots-error"
                  role="alert"
                  title={rootsError}
                >
                  {t('sftp.localRootsError', { reason: rootsError })}
                  {roots.length > 0 && (
                    <span
                      className="sftp-root-menu-stale"
                      data-testid="local-roots-stale"
                    >
                      {t('sftp.localRootsStale')}
                    </span>
                  )}
                </div>
              )}
              {!rootsLoading &&
                rootsError === null &&
                roots.length === 0 && (
                  <div
                    className="sftp-root-menu-state"
                    data-testid="local-roots-empty"
                    role="status"
                  >
                    {t('sftp.localRootsEmpty')}
                  </div>
                )}
              <div
                ref={rootMenuListRef}
                id={rootMenuId}
                className="sftp-root-menu-list"
                role="menu"
                aria-label={t('sftp.localRootsLabel')}
                tabIndex={-1}
              >
                {roots.map((root) => {
                  const isCurrent =
                    localRootKey(root.path) === currentRootKey
                  return (
                    <button
                      key={root.path}
                      type="button"
                      role="menuitem"
                      className="sftp-root-item"
                      data-testid={`local-root-item-${root.name}`}
                      aria-current={isCurrent ? 'true' : undefined}
                      title={root.path}
                      onClick={() => {
                        closeRoots('trigger')
                        void submitPathInput(root.path)
                      }}
                    >
                      <HardDrive
                        size={12}
                        strokeWidth={1.5}
                        aria-hidden="true"
                      />
                      <span className="sftp-root-item-name">{root.name}</span>
                      <span className="sftp-root-item-path">{root.path}</span>
                      {isCurrent && (
                        <Check
                          size={12}
                          strokeWidth={1.5}
                          aria-hidden="true"
                        />
                      )}
                    </button>
                  )
                })}
                <div className="sftp-root-menu-actions" role="presentation">
                  <button
                    type="button"
                    role="menuitem"
                    className="sftp-select-btn"
                    data-testid="local-roots-refresh"
                    aria-disabled={rootsLoading ? 'true' : undefined}
                    onClick={() => {
                      // aria-disabled 保留焦点；处理函数拦截重复刷新。
                      if (rootsLoading) return
                      void refreshRoots()
                    }}
                  >
                    {t('sftp.localRootsRefresh')}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
        <input
          ref={pathInputRef}
          type="text"
          className={`sftp-path-input${pathError !== null ? ' invalid' : ''}`}
          data-testid="local-path-input"
          aria-label={t('sftp.localPathInput')}
          aria-invalid={pathError !== null}
          aria-busy={pathBusy}
          spellCheck={false}
          autoComplete="off"
          value={pathDraft}
          onChange={(event) => {
            // 草稿变化使进行中的预检失效：晚到成功不得导航或回写草稿。
            cancelPathSubmit()
            setPathDraft(event.target.value)
            if (pathError !== null) setPathError(null)
          }}
          onFocus={() => {
            pathFocusedRef.current = true
          }}
          onBlur={() => {
            pathFocusedRef.current = false
            // 未提交的编辑在失焦后回落当前路径；行内错误存在时保留输入，
            // 便于按原值修正后再次 Enter。
            if (pathError === null) setPathDraft(path ?? '')
          }}
          onKeyDown={(event) => {
            // 输入法组合期间的 Enter/Esc 交给输入法（同 TextPromptDialog /
            // useFormKeyboard 约定）。
            if (event.nativeEvent.isComposing) return
            if (event.key === 'Enter') {
              event.preventDefault()
              void submitPathInput(event.currentTarget.value)
            } else if (event.key === 'Escape') {
              // Esc 取消编辑与进行中的预检：恢复当前路径并清除错误。
              event.preventDefault()
              event.stopPropagation()
              cancelPathSubmit()
              setPathError(null)
              setPathDraft(path ?? '')
            }
          }}
        />
      </div>

      {pathError !== null && (
        <div
          className="sftp-path-error"
          data-testid="local-path-error"
          role="alert"
          title={pathError}
        >
          {pathError}
        </div>
      )}

      {/* 名称过滤与隐藏开关（F5 Task 1）：独立一行；窄栏（约 280–520px）
       * 整体换行，输入占满一行后开关移到下一行，不溢出、不横向滚动。 */}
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
            data-testid="local-filter-input"
            aria-label={t('sftp.nameFilter')}
            placeholder={t('sftp.nameFilterPlaceholder')}
            spellCheck={false}
            autoComplete="off"
            value={nameFilter}
            disabled={batchBusy}
            title={batchBusy ? t('sftp.batchBusy') : undefined}
            onChange={(event) => applyNameFilter(event.target.value)}
            onKeyDown={(event) => {
              // 输入法组合期间的 Esc 交给输入法（同路径输入约定）。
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
              data-testid="local-filter-clear"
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
          data-testid="local-show-hidden"
          aria-pressed={showHidden}
          aria-label={t('sftp.showHiddenFiles')}
          title={
            batchBusy ? t('sftp.batchBusy') : t('sftp.localShowHiddenHint')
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

      <SortControls sort={sort} onChange={changeSort} testIdPrefix="local" />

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
            data-testid="local-selection-count"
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
            disabled={uploadDisabledReason !== undefined}
            title={uploadDisabledReason ?? t('sftp.uploadSelected')}
            aria-describedby={
              uploadDisabledReason === undefined
                ? undefined
                : `${batchHintId}-upload`
            }
            onClick={() => {
              void runBatchUpload()
            }}
          >
            {t('sftp.uploadSelected')}
          </button>
          {uploadDisabledReason !== undefined && (
            <span
              id={`${batchHintId}-upload`}
              className="visually-hidden"
            >
              {uploadDisabledReason}
            </span>
          )}
        </div>
      </div>

      {batchNotice !== null && (
        <div
          className={`sftp-batch-notice ${batchNotice.kind}`}
          data-testid="local-batch-notice"
          role={batchNotice.kind === 'partial' ? 'alert' : 'status'}
          title={batchNotice.detail ?? batchNotice.message}
        >
          {batchNotice.message}
        </div>
      )}

      {dropNotice !== null && (
        <div
          className="sftp-action-error"
          data-testid="local-drop-notice"
          title={dropNotice.detail ?? dropNotice.message}
        >
          {dropNotice.message}
        </div>
      )}

      {cleanupNotice !== null && cleanupNotice.deleted + cleanupNotice.failed > 0 && (
        <div
          className={`sftp-cleanup-notice${cleanupNotice.failed > 0 ? ' partial' : ' success'}`}
          data-testid="local-cleanup-notice"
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

      {!loading && failure === null && partialSkippedCount > 0 && (
        <div
          className="sftp-partial-notice"
          data-testid="local-partial-notice"
          role="status"
          aria-live="polite"
        >
          {t('sftp.localPartialNotice', { count: partialSkippedCount })}
        </div>
      )}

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
      ) : sortedEntries.length === 0 ? (
        // 目录本身非空，但当前呈现为空：区分“过滤无匹配”与“仅隐藏而无
        // 可见项”；不得显示成目录读取错误。
        nameFilter !== '' ? (
          <div className="sftp-list-state" data-testid="local-filter-empty">
            <span>{t('sftp.filterNoMatch')}</span>
            <button
              type="button"
              className="btn sftp-retry"
              data-testid="local-filter-clear-empty"
              onClick={clearNameFilter}
            >
              {t('sftp.clearNameFilter')}
            </button>
          </div>
        ) : (
          <div className="sftp-list-state" data-testid="local-hidden-empty">
            <span>{t('sftp.hiddenAllFiltered')}</span>
            <button
              type="button"
              className="btn sftp-retry"
              data-testid="local-show-hidden-empty"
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
          data-testid="local-list"
          ref={virtualListRef}
          onScroll={handleVirtualScroll}
        >
          <div
            className="sftp-list-window"
            data-testid="local-list-window"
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

      {cleanup !== null && (
        <PartCleanupDialog
          open
          side="local"
          dir={cleanup.dir}
          protectedPaths={cleanup.protectedPaths}
          onClose={() => setCleanup(null)}
          onDeleted={handlePartsDeleted}
        />
      )}

      {revealNotice !== null && (
        <div
          className="sftp-action-error"
          data-testid="local-reveal-notice"
          title={revealNotice.detail ?? revealNotice.message}
        >
          {revealNotice.message}
        </div>
      )}

      {readonlyError !== null && (
        <div
          className="sftp-action-error"
          data-testid="local-readonly-error"
          title={readonlyError}
        >
          {t('sftp.readonlyFailed', { reason: readonlyError })}
        </div>
      )}

      {menu !== null && (
        <div
          className="ctx-menu"
          style={{ left: menu.x, top: menu.y }}
          onClick={(event) => event.stopPropagation()}
          onContextMenu={(event) => event.preventDefault()}
        >
          <button
            type="button"
            className="ctx-item"
            data-testid="local-reveal-item"
            disabled={isPartPath(menu.entry.name)}
            title={
              isPartPath(menu.entry.name)
                ? t('sftp.revealPartFile')
                : t('sftp.revealInExplorer')
            }
            onClick={() => {
              const entry = menu.entry
              setMenu(null)
              revealEntry(entry)
            }}
          >
            {t('sftp.revealInExplorer')}
          </button>
          <button
            type="button"
            className="ctx-item"
            data-testid="local-readonly-item"
            disabled={menu.entry.is_symlink === true || readonlyBusy !== null}
            title={
              menu.entry.is_symlink === true
                ? t('sftp.readonlySymlinkUnsupported')
                : menu.entry.is_readonly === true
                  ? t('sftp.readonlyClearHint')
                  : t('sftp.readonlySetHint')
            }
            onClick={() => {
              const entry = menu.entry
              setMenu(null)
              toggleReadonly(entry)
            }}
          >
            {menu.entry.is_readonly === true
              ? t('sftp.readonlyClear')
              : t('sftp.readonlySet')}
          </button>
        </div>
      )}
    </div>
  )
}

/**
 * 对外入口：contextKey 变化即重挂载内部视图，保证路径/排序/滚动状态
 * 严格按上下文隔离（同一组件实例切换上下文也不复用旧状态）。
 */
export default function LocalBrowser(props: LocalBrowserProps) {
  const contextKey = normalizeContextKey(props.contextKey)
  return <LocalBrowserView key={contextKey} {...props} contextKey={contextKey} />
}
