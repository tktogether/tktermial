//! 系统资源管理器拖入（F5 Task 3）：Tauri 窗口拖放事件 → CSS 坐标 → 落点
//! 路由与路径安全过滤。
//!
//! 平台前提（spike 结论）：Windows 上 Tauri 的原生拖放处理器（窗口配置
//! `dragDropEnabled: true`）替换 WebView2 的 IDropTarget，只有它能提供
//! 被拖入文件的真实绝对路径；同时它会使页内 HTML5 拖拽在 dragstart 后不再
//! 派发 dragover/drop。因此内部跨栏拖拽已改为 Pointer Events 自实现
//! （见 `pointerDrag.ts`），系统拖入与内部拖拽不再争用 HTML5 DnD。
//!
//! 安全边界：
//! - 只接受真实绝对路径（盘符/UNC/POSIX 根起）；空串、NUL、相对路径丢弃，
//!   路径去重后交给后端 `local_probe_entry` 复核存在性与类型；
//! - 本模块只做路由与过滤，不拼接远端目标、不入队、不写日志；
//! - 拖出在 Tauri 核心无文件拖出 API（`window.startDragging()` 只是窗口
//!   拖动），因此不伪造拖拽源；改为“在资源管理器中显示”（`local_reveal_path`）。

/** 物理像素点（Tauri DragDropEvent.position）。 */
export interface DragPoint {
  x: number
  y: number
}

/** 落点侧：两端栏或栏外空白。 */
export type SystemDropSide = 'local' | 'remote' | null

/** 系统拖入事件处理器（测试可注入同一形状的假事件源）。 */
export interface SystemDragHandlers {
  onEnter: (paths: string[], position: DragPoint) => void
  onOver: (position: DragPoint) => void
  onDrop: (paths: string[], position: DragPoint) => void
  onLeave: () => void
}

/**
 * 物理像素 → CSS 像素。`devicePixelRatio` 非有限/非正时按 1 处理；
 * 高 DPI 缩放下 `elementFromPoint` 只接受 CSS 像素。
 */
export function toCssPoint(position: DragPoint, devicePixelRatio: number): DragPoint {
  const ratio =
    Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1
  return { x: position.x / ratio, y: position.y / ratio }
}

/**
 * 是否为可交给后端的本地绝对路径（语法判断，不访问文件系统）：
 * POSIX `/...`、Windows 盘符 `C:\...` / `C:/...`、UNC `\\server\share...`。
 * 拒绝空串、NUL、相对路径与 Windows 设备命名空间（`\\?\` / `\\.\`）。
 */
export function isAbsoluteSystemPath(path: string): boolean {
  if (path === '' || path.includes('\0')) return false
  if (path.startsWith('/')) return true
  if (/^[A-Za-z]:[\\/]/.test(path)) return true
  if (/^\\\\[?.][\\/]/.test(path)) return false
  return /^\\\\[^\\/]+[\\/][^\\/]+/.test(path)
}

/**
 * 过滤系统拖入路径：只保留绝对路径、去重、保持原顺序。
 * 不做规范化（不改变用户实际拖入的对象）；存在性与类型由后端复核。
 * Windows 盘符/UNC 路径按大小写不敏感去重（Windows 文件系统语义），
 * POSIX 路径保持大小写敏感。
 */
export function sanitizeSystemPaths(paths: readonly unknown[]): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  for (const value of paths) {
    if (typeof value !== 'string' || !isAbsoluteSystemPath(value)) continue
    const key = systemPathKey(value)
    if (seen.has(key)) continue
    seen.add(key)
    result.push(value)
  }
  return result
}

/** 去重键：Windows 盘符/反斜杠 UNC 统一 `/`→`\` 后小写；POSIX 保持原样。 */
export function systemPathKey(path: string): string {
  if (/^[A-Za-z]:[\\/]/.test(path) || /^\\\\/.test(path)) {
    return path.replace(/\//g, '\\').toLowerCase()
  }
  return path
}

/** 路径末段（用于提示详情，避免写本地绝对路径）。 */
export function basenameOfSystemPath(path: string): string {
  const normalized = path.replace(/[\\/]+$/, '')
  const index = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'))
  return index < 0 ? normalized : normalized.slice(index + 1)
}

/**
 * 失败项展示标签：能按拖入根目录前缀归一为相对路径时用相对路径，
 * 否则退回条目名（不把本地绝对路径写入提示详情）。
 */
export function relativeSystemPath(root: string, path: string): string {
  const rootSeparator = root.includes('\\') ? '\\' : '/'
  const prefix = root.endsWith('/') || root.endsWith('\\') ? root : `${root}${rootSeparator}`
  const caseInsensitive = /^[A-Za-z]:[\\/]/.test(root) || root.startsWith('\\\\')
  const normalizedPath = caseInsensitive ? path.toLowerCase() : path
  const normalizedPrefix = caseInsensitive ? prefix.toLowerCase() : prefix
  if (normalizedPath.startsWith(normalizedPrefix)) {
    return path.slice(prefix.length)
  }
  return basenameOfSystemPath(path)
}

/** 系统拖入决策：notice 返回 i18n key；upload 固定使用当前远端路径。 */
export type SystemDropDecision =
  | { kind: 'notice'; key: string }
  | { kind: 'upload'; paths: string[]; targetDir: string }

/**
 * 系统拖入落点决策（纯函数，DualPane 消费）：
 * - 路径为空/全部非法 → 空路径提示；
 * - 本地栏/栏外 → 明确提示，不自动传输；
 * - 会话无效/远端目标未就绪/上传处理器未登记 → 对应提示；
 * - 远端栏 → 上传到**当前远端路径**（不看目录行；内部 Pointer 拖拽仍按
 *   Task 9 的目录行目标语义）。
 */
export function decideSystemDrop(input: {
  paths: readonly unknown[]
  side: 'local' | 'remote' | null
  remotePath: string | null
  sessionId: number
  hasUploadHandler: boolean
}): SystemDropDecision {
  const paths = sanitizeSystemPaths(input.paths)
  if (paths.length === 0) {
    return { kind: 'notice', key: 'sftp.systemDropEmptyPaths' }
  }
  if (input.side === 'local') {
    return { kind: 'notice', key: 'sftp.systemDropLocalTarget' }
  }
  if (input.side !== 'remote') {
    return { kind: 'notice', key: 'sftp.systemDropOutside' }
  }
  if (!Number.isSafeInteger(input.sessionId) || input.sessionId <= 0) {
    return { kind: 'notice', key: 'sftp.systemDropInvalidSession' }
  }
  if (input.remotePath === null) {
    return { kind: 'notice', key: 'sftp.systemDropTargetUnavailable' }
  }
  if (!input.hasUploadHandler) {
    return { kind: 'notice', key: 'sftp.systemDropUnavailable' }
  }
  return { kind: 'upload', paths, targetDir: input.remotePath }
}

/** 元素所属栏（最近 `[data-side]` 祖先）；栏外/无效返回 null。 */
export function dropSideOf(element: Element | null): 'local' | 'remote' | null {
  if (element === null) return null
  const section = element.closest('[data-side="local"], [data-side="remote"]')
  const side = section?.getAttribute('data-side')
  return side === 'local' || side === 'remote' ? side : null
}

/**
 * 系统拖放落点解析：物理坐标 → CSS 坐标 → `elementFromPoint` → 所属栏。
 * 元素只用于判定落点侧；R1 I1 起系统拖入固定上传到当前远端路径，
 * 不再复用 `dropTargetDirectory` 按目录行改目标（内部 Pointer 拖拽仍用）。
 */
export function resolveSystemDropTarget(
  position: DragPoint,
  devicePixelRatio: number,
  doc: Document = document,
): { side: 'local' | 'remote' | null; element: Element | null; point: DragPoint } {
  const point = toCssPoint(position, devicePixelRatio)
  let element: Element | null = null
  if (typeof doc.elementFromPoint === 'function') {
    element = doc.elementFromPoint(point.x, point.y)
  }
  return { side: dropSideOf(element), element, point }
}

/**
 * 绑定当前 webview 的系统拖放事件。非 Tauri 运行时（纯浏览器/测试未注入
 * internals）返回 null，不抛出；调用方无需区分环境。
 */
export async function subscribeSystemDragDrop(
  handlers: SystemDragHandlers,
): Promise<(() => void) | null> {
  try {
    const { getCurrentWebview } = await import('@tauri-apps/api/webview')
    const unlisten = await getCurrentWebview().onDragDropEvent((event) => {
      const payload = event.payload
      if (payload.type === 'enter') {
        handlers.onEnter(payload.paths, payload.position)
      } else if (payload.type === 'over') {
        handlers.onOver(payload.position)
      } else if (payload.type === 'drop') {
        handlers.onDrop(payload.paths, payload.position)
      } else {
        handlers.onLeave()
      }
    })
    return unlisten
  } catch {
    // 非 Tauri 环境或事件注册失败：系统拖入不可用，不影响内部拖拽。
    return null
  }
}

/** 是否为应用传输临时文件（`.part`，大小写不敏感）：禁止 reveal。 */
export function isPartPath(path: string): boolean {
  return path.toLowerCase().endsWith('.part')
}

/** 后端错误文本（Tauri 拒绝值为字符串；Error 取 message）。 */
function errorCodeText(reason: unknown): string {
  return (reason instanceof Error ? reason.message : String(reason)).trim()
}

/** 稳定错误码匹配：精确等于，或 `code: ...` 前缀；不做任意子串匹配。 */
function matchesCode(text: string, code: string): boolean {
  return text === code || text.startsWith(`${code}:`)
}

/** 后端 reveal 错误 → 提示类别（稳定错误码精确/前缀匹配）。 */
export type RevealFailureKind = 'unsupported' | 'missing' | 'part' | 'invalid' | 'failed'

export function classifyRevealError(reason: unknown): RevealFailureKind {
  const text = errorCodeText(reason)
  if (matchesCode(text, 'unsupported-platform')) return 'unsupported'
  if (matchesCode(text, 'not-found')) return 'missing'
  if (matchesCode(text, 'part-file')) return 'part'
  if (matchesCode(text, 'invalid-path')) return 'invalid'
  return 'failed'
}

/** 后端 probe 错误 → 处理类别（特殊文件单独计数并跳过）。 */
export type ProbeFailureKind = 'unsupported' | 'missing' | 'invalid' | 'failed'

export function classifyProbeError(reason: unknown): ProbeFailureKind {
  const text = errorCodeText(reason)
  if (matchesCode(text, 'unsupported-file-type')) return 'unsupported'
  if (matchesCode(text, 'not-found')) return 'missing'
  if (matchesCode(text, 'invalid-path')) return 'invalid'
  return 'failed'
}

/** reveal 失败类别 → i18n key（`failed` 需要 `{reason}` 插值）。 */
export function revealFailureKey(kind: RevealFailureKind): string {
  switch (kind) {
    case 'unsupported':
      return 'sftp.revealUnsupported'
    case 'missing':
      return 'sftp.revealMissing'
    case 'part':
      return 'sftp.revealPartFile'
    case 'invalid':
      return 'sftp.revealInvalidPath'
    default:
      return 'sftp.revealFailed'
  }
}