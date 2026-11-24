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
//! - 拖拽源：文件行 draggable，dataTransfer 的 `application/x-tk-local`
//!   携带 JSON `{path,name,isDir,size}`；目录行 v1 不支持拖拽，dragstart
//!   直接阻止并以提示条说明原因；
//! - drop 目标（Task 9）：接受远端源的 `application/x-tk-remote`，按
//!   Download 入队；目标目录为 drop 所在目录行路径，文件行/空白区取
//!   当前本地路径；入栏高亮经 `data-drag-over` 由 DualPane 呈现。
//! - 临时文件清理（F2b Task 2）：工具栏“清理临时文件”按钮扫描当前目录
//!   中由本应用生成的 `.part`，候选默认全选；确认后只删除勾选项并刷新
//!   列表（保护项由传输 store 快照 + 后端复核排除）。
//! - 视图上下文（F3 Task 1）：按 contextKey 恢复/写回 localPath、localSort
//!   与 `.sftp-list` 滚动位置；有保存路径直接加载，否则 homeDir；读取
//!   失败保留该路径供重试；contextKey 变化由外层 key 重挂载，不串用。
//! - 多选与批量上传（F4 Task 1/2）：选择模式显示逐行复选框（文件与目录
//!   均可勾选）；工具栏全选/清空/已选数量；“上传选中”对文件逐项
//!   enqueueTransferWithConflict（沿用 onConflict），对目录递归收集后先建
//!   远端目录（父先建、空目录建）再按相对结构逐文件入队（整批共用一次性
//!   applyToAll 包装器）；不跟随链接类条目（符号链接/Windows junction）；
//!   深度/节点超限中止该目录并汇总。
//!   完成后清空本侧选择并通知远端栏刷新。选择按 contextKey 隔离，路径
//!   变化由 store 清空本侧选择。

import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type ReactNode,
  type UIEvent,
} from 'react'
import { useTranslation } from 'react-i18next'
import { homeDir } from '@tauri-apps/api/path'
import { Eraser, File as FileIcon, Folder } from 'lucide-react'
import SortControls from './SortControls'
import PartCleanupDialog from './PartCleanupDialog'
import { protectedPartPaths, type PartDeleteFailure } from './partCleanup'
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
  LOCAL_DRAG_MIME,
  REMOTE_DRAG_MIME,
  dropTargetDirectory,
  hasDragMime,
  isSafeEntryName,
  joinLocalPath,
  joinRemotePath,
  readDragPayload,
  useDragOverSignal,
  type DropNotice,
  type LocalDragPayload,
  type RemoteDragPayload,
} from './dragDrop'
import {
  createBatchConflictHandler,
  enqueueTransferWithConflict,
  listLocalDirectory,
  mkdirRemote,
  remotePathExists,
  type ConflictHandler,
  type LocalEntry,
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

/** 拖拽源 MIME（Task 9 契约；定义在 dragDrop，保留此导出供既有引用）。 */
export { LOCAL_DRAG_MIME } from './dragDrop'

export interface LocalBrowserProps {
  /** 视图上下文键（缺省 default；用于路径/排序/滚动隔离）。 */
  contextKey?: string
  /** 传输 store 的主机身份（DualPane 传入；入队登记与恢复门控用）。 */
  hostId?: string | null
  /** 后端 u64 会话号（下载入队用；与远端栏同一会话）。 */
  sessionId: number
  /** 冲突处理回调（T10 以 ConflictDialog 注入；缺省时提示且不入队）。 */
  onConflict?: ConflictHandler
  /** 跨栏拖拽入栏状态（DualPane 消费）。 */
  onDragOverChange?: (over: boolean) => void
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

/** 远端源载荷守卫：字段缺失/类型不符/名称不安全均拒绝（下载侧防护）。 */
function isRemoteDragPayload(value: unknown): value is RemoteDragPayload {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.path === 'string' &&
    typeof record.name === 'string' &&
    isSafeEntryName(record.name) &&
    typeof record.is_dir === 'boolean' &&
    (record.size === undefined ||
      (typeof record.size === 'number' &&
        Number.isFinite(record.size) &&
        record.size >= 0))
  )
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

type LocalBrowserViewProps = LocalBrowserProps & { contextKey: string }

function LocalBrowserView({
  contextKey,
  hostId = null,
  sessionId,
  onConflict,
  onDragOverChange,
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
  const [loading, setLoading] = useState(true)
  const [homeError, setHomeError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [reloadToken, setReloadToken] = useState(0)
  const [dropNotice, setDropNotice] = useState<DropNotice | null>(null)
  const [sort, setSort] = useState<SortState>(initialView.localSort)
  const listRef = useRef<HTMLDivElement | null>(null)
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
  // 选择只存路径；订阅当前 contextKey 的选择数组（滚动/列表更新不换引用）。
  const selectedPaths = useSftpViewContextStore(
    (state) =>
      state.contexts[contextKey]?.localSelectedPaths ??
      initialView.localSelectedPaths,
  )
  const dragOver = useDragOverSignal(onDragOverChange)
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
  const batchHintId = useId()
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
  }, [path, reloadToken, t, contextKey])

  // 列表加载完成后恢复当前 contextKey 的滚动位置；读取失败保留待恢复值，
  // 重试成功后再应用。contextKey 变化由外层 key 重挂载，旧滚动不会带入。
  useLayoutEffect(() => {
    if (loading || homeError !== null || error !== null) return
    const target = scrollRestoreRef.current
    if (target === null) return
    scrollRestoreRef.current = null
    const list = listRef.current
    if (list !== null) list.scrollTop = target
  }, [loading, homeError, error, entries.length])

  // 排序只作用于当前目录视图：复制后排序，不修改 IPC 返回数组的顺序。
  // 导航/刷新改变 entries 后自动重新应用；卸载即随组件状态重置。
  const sortedEntries = useMemo(
    () => sortDirectoryEntries(entries, sort, (entry) => entry.mtime_secs),
    [entries, sort],
  )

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
          ...details,
        ].join('\n'),
      })
      writeSelection(remainingSelection)
    }
    onBatchUploaded?.()
  }

  /** 切换目录（清空旧列表与错误；同路径点击不重复拉取）。 */
  const navigate = (next: string): void => {
    const target = normalizeLocalPath(next)
    if (target === path) return
    // 路径写回当前上下文；新目录从顶部开始，旧滚动不再恢复。
    updateSftpViewContext(contextKey, { localPath: target, localScrollTop: 0 })
    scrollRestoreRef.current = null
    setLoading(true)
    setError(null)
    setHomeError(null)
    setDropNotice(null)
    setCleanupNotice(null)
    setBatchNotice(null)
    setEntries([])
    setPath(target)
  }

  /** 排序变化：组件状态 + 当前上下文写回（两侧独立）。 */
  const changeSort = (next: SortState): void => {
    setSort(next)
    updateSftpViewContext(contextKey, { localSort: next })
  }

  /** 列表滚动：按当前 contextKey 记录位置（不触发组件重渲染）。 */
  const handleScroll = (event: UIEvent<HTMLDivElement>): void => {
    updateSftpViewContext(contextKey, { localScrollTop: event.currentTarget.scrollTop })
  }

  /** 错误重试：homeDir 失败重试起始路径；目录读取失败重拉当前路径。 */
  const retry = (): void => {
    setLoading(true)
    setError(null)
    setHomeError(null)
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
  // 只接受远端源 MIME；enter/leave 计数驱动 DualPane 入栏高亮。

  const handleDragEnter = (event: DragEvent<HTMLDivElement>): void => {
    dragOver.enter(hasDragMime(event.dataTransfer, REMOTE_DRAG_MIME))
  }

  const handleDragOver = (event: DragEvent<HTMLDivElement>): void => {
    if (!hasDragMime(event.dataTransfer, REMOTE_DRAG_MIME)) return
    event.preventDefault()
    if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'copy'
    dragOver.over(true)
  }

  // leave 无条件递减：enter 已按 MIME 过滤，不兼容拖拽的深度恒为 0；避免
  // 个别浏览器在 dragleave 阶段不再暴露 types 时高亮卡住。
  const handleDragLeave = (): void => {
    dragOver.leave(true)
  }

  const handleDrop = (event: DragEvent<HTMLDivElement>): void => {
    const dataTransfer = event.dataTransfer
    if (!hasDragMime(dataTransfer, REMOTE_DRAG_MIME)) return
    event.preventDefault()
    dragOver.reset()

    const payload = readDragPayload<unknown>(dataTransfer, REMOTE_DRAG_MIME)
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

    const targetDir = dropTargetDirectory(event.target, path)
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

  /** 行拖拽源：文件行写本地载荷；目录行 v1 阻止并提示。 */
  const startDrag = (entry: LocalEntry) => (event: DragEvent<HTMLDivElement>): void => {
    setDropNotice(null)
    if (entry.is_dir) {
      event.preventDefault()
      setDropNotice({ message: t('sftp.directoryDragUnsupported') })
      return
    }
    const payload: LocalDragPayload = {
      path: entry.path,
      name: entry.name,
      isDir: false,
      size: entry.size,
    }
    const dataTransfer = event.dataTransfer
    if (dataTransfer !== null) {
      // 拖拽源声明 copy；drop 端只决定 dropEffect。
      dataTransfer.effectAllowed = 'copy'
      dataTransfer.setData(LOCAL_DRAG_MIME, JSON.stringify(payload))
    }
  }

  const renderRow = (entry: LocalEntry): ReactNode => {
    const isDir = entry.is_dir
    const isLink = entry.is_symlink === true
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
        data-testid={`local-entry-${entry.name}`}
        data-name={entry.name}
        data-path={entry.path}
        data-is-dir={isDir ? '1' : '0'}
        data-is-symlink={entry.is_symlink === true ? '1' : '0'}
        data-selected={selected ? '1' : '0'}
        // 文件行为拖拽源；目录行保持可尝试但 dragstart 被阻止并提示。
        draggable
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
        onDragStart={startDrag(entry)}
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
          {isLink ? (
            <>
              <span className="sftp-name-text">{entry.name}</span>
              <span className="sftp-link-badge" title={linkHint}>
                {t(isDir ? 'sftp.symlinkDirBadge' : 'sftp.symlinkBadge')}
              </span>
            </>
          ) : (
            entry.name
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
      aria-busy={loading}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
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
        <div
          className="sftp-list"
          data-testid="local-list"
          ref={listRef}
          onScroll={handleScroll}
        >
          {sortedEntries.map(renderRow)}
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
