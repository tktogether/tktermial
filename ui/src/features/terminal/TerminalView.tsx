//! 终端视图：xterm.js 终端本体（渲染回退 + 会话 IPC 绑定 + 生命周期管理
//! + 断线横幅与重连）。
//!
//! 职责边界（Task 9/10）：只做终端本体与会话通路——页签/图签/书签树在
//! T11/T12。会话由上层经 session_open 打开后以 `sessionId` 传入；本组件
//! 不在卸载时 close（会话生命周期归上层所有），卸载仅解除监听与 xterm
//! （dispose）。
//!
//! 数据通路：
//! - 输出：`session://output/{id}` → `term.write(Uint8Array)` 字节透传；
//! - 输入：`term.onData`（键击 + ConPTY DSR `\x1b[6n` 自动应答）→
//!   `session_write` 回传；
//! - 尺寸：容器 ResizeObserver → fit addon → `term.onResize` →
//!   `session_resize`；
//! - 关闭：`session://closed/{id}` → 终端上方断线横幅（图签状态格语法，
//!   Review Focus 1），同时 `onClose(reason)` 上抛供上层记状态。
//!
//! 断线处理（Task 10，依据 T9 移交要点）：
//! - 横幅以"收到 closed 事件"为准（open→attach 窗口的盲区场景由 T14
//!   真实环境验证）；文案 = 分类标签（i18n）+ 后端原因原文；
//! - 重连 = 以相同 kind（bookmark）参数再次 `session_open`，新 sessionId
//!   经 [activeId] 依赖复用组件重绑；旧会话不重复 close（后端幂等且已
//!   结束）。上层未传 `kind` 时只展示横幅，不提供重连。

import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebglAddon } from '@xterm/addon-webgl'
import '@xterm/xterm/css/xterm.css'
import {
  bindSession,
  classifyDisconnect,
  closeSession,
  openSession,
  type DisconnectInfo,
  type SessionKind,
  type TerminalSessionBinding,
} from './session'
import { pickRenderer } from './renderer'
import {
  pasteToSession,
  readClipboardText,
  routeCopyPasteKey,
  writeClipboardText,
} from './clipboard'
import { terminalTheme, useTheme } from '../../theme/theme-utils'
import { registerTerminalRepaint } from '../../platform/terminalRestore'

// 终端主题（T13 接管）：xterm theme 不支持 var()，运行时经 getComputedStyle
// 读取 tokens.css 变量（--bg/--text），主题切换时热更新（见下方跟随 effect）；
// 变量取不到时回退暗色字面量（ThemeProvider.terminalThemeFromStyle）。

// 终端字体：设计规范"机器的词"Sarasa Mono SC（13px）+ 平台备选字体栈。
// T13 裁定：字体内嵌/子集化属 M2 发布工程范围（T11 已按系统回退链落地），
// 字体栈不随主题切换，保持字面量与 tokens.css --font-mono 一致。
const TERMINAL_FONT_STACK =
  '"Sarasa Mono SC", "Cascadia Mono", Consolas, "Courier New", monospace'

// 断线横幅：图签状态格语法（design-spec §4/§6）——直角 0 圆角、1px danger
// 描边、状态值 --danger 色、原因详情 --dim-strong。色值经 T11 tokens.css
// 骨架变量引用（T13 收尾浅色主题）。
const DISCONNECT_BANNER_STYLES = {
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  padding: '6px 12px',
  background: 'var(--cell)',
  border: '1px solid var(--danger)',
  borderRadius: 0,
} as const

const DISCONNECT_DOT_STYLES = {
  width: 10,
  height: 10,
  flexShrink: 0,
  background: 'var(--danger)', // 状态点颜色即状态
} as const

const DISCONNECT_LABEL_STYLES = {
  color: 'var(--danger)', // 失败/断开状态值
  fontSize: 13,
  whiteSpace: 'nowrap',
} as const

const DISCONNECT_REASON_STYLES = {
  color: 'var(--dim-strong)', // 图签备注/错误详情
  fontSize: 12,
  // 原文可能很长：单行截断，详情完整文本留在 title 提示。
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
} as const

// 重连按钮（主按钮语义，spec §4/§6 b0b759f 勘误后）：
// - 文字：--on-accent 面字（对 accent-strong 暗 5.26:1 / 浅 5.40:1，均 ≥4.5；
//   #A8481F 上深字数学上不可达 4.5，--text 不作面字）；
// - 静置描边（T10 minor① 终裁）：按主按钮语义统一——描边与底色同值
//   （accent-strong 实心面），与 components.css .btn-primary 一致；§6 通用
//   "1px 描边（--line）"约束的是描边型控件（次级 .btn），主按钮为实心面，
//   若叠 --line 描边会在朱红面外再套一圈墨绿灰，色相冲突。聚焦态仍为 accent。
const RECONNECT_BUTTON_STYLES = {
  marginLeft: 'auto',
  padding: '4px 14px',
  background: 'var(--accent-strong)', // 主按钮：重连
  color: 'var(--on-accent)', // 面字（非 --text，勘误裁定）
  border: '1px solid var(--accent-strong)',
  borderRadius: 0,
  fontFamily: 'inherit',
  fontSize: 13,
  cursor: 'pointer',
} as const

const RECONNECT_BUTTON_DISABLED_STYLES = {
  background: 'var(--disabled)',
  border: '1px solid var(--disabled)',
  color: 'var(--text)', // 与 .btn-primary:disabled 一致（禁用面用一级文字）
  cursor: 'default',
} as const

export interface TerminalViewProps {
  /** 会话 id（session_open 返回 u64 的十进制字符串）。 */
  sessionId: string
  /** 会话来源（session_open 的 kind）。提供后断线横幅带"重连"，以相同
   * 参数重开；缺省（如 T9 本地冒烟挂载）只展示横幅。 */
  kind?: SessionKind
  /** 会话退出（session://closed）回调；reason 为后端原因文本。 */
  onClose: (reason: string) => void
}

export default function TerminalView({ sessionId, kind, onClose }: TerminalViewProps) {
  const { t } = useTranslation()
  // 主题（ThemeProvider 缺省回退暗色）：变化时热更新终端 theme 项（§8 即时生效）。
  const { theme } = useTheme()
  const hostRef = useRef<HTMLDivElement>(null)
  // 终端实例经 ref 暴露给主题跟随 effect：实例随会话绑定 effect 生命周期
  // 创建/销毁，主题切换不重建终端（只换 options.theme，回放区与滚动保持）。
  const termRef = useRef<Terminal | null>(null)
  // 会话写入通路（Round 4 复制粘贴）：随绑定建立，键盘路由/右键粘贴共用。
  const writeToSessionRef = useRef<(data: string) => void>(() => {})
  // onClose 经 ref 转发：回调身份变化不触发会话重绑。
  const onCloseRef = useRef(onClose)
  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])

  // 会话状态：当前生效会话 id（重连成功后切换）与断线信息（null=存活）。
  const [activeId, setActiveId] = useState(sessionId)
  const [disconnect, setDisconnect] = useState<DisconnectInfo | null>(null)
  // 重连进行中：禁用按钮，防止双击开出两个会话（旧会话已结束，无法回收）。
  const [reconnecting, setReconnecting] = useState(false)
  // 应用内右键菜单（Round 4 续，Xterminal 语义）：屏幕坐标 + 剪贴板可用性。
  // 选区文本在菜单打开时捕获（xterm 右键按下会清掉实时选区）。
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null)
  const [pasteAvailable, setPasteAvailable] = useState(false)
  const [ctxSelection, setCtxSelection] = useState<string | null>(null)

  // 菜单打开期间：Esc / 点击外部关闭。Esc 用捕获阶段——xterm textarea 的
  // keydown 处理器会消费 Escape（发给 pty），冒泡监听收不到。
  useEffect(() => {
    if (ctxMenu === null) return
    const close = (): void => setCtxMenu(null)
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        close()
      }
    }
    window.addEventListener('click', close)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [ctxMenu])

  // 上层传入的 sessionId 变化（页签重开等）时在渲染期同步内部会话状态
  // （React 官方"渲染期间调整状态"模式： prop 变化重置 state，不用 Effect）。
  const [syncedSessionId, setSyncedSessionId] = useState(sessionId)
  if (syncedSessionId !== sessionId) {
    setSyncedSessionId(sessionId)
    setActiveId(sessionId)
    setDisconnect(null)
  }

  useEffect(() => {
    const host = hostRef.current
    if (!host) return

    const term = new Terminal({
      theme: terminalTheme(),
      fontFamily: TERMINAL_FONT_STACK,
      fontSize: 13,
      cursorBlink: true,
    })
    termRef.current = term
    const fitAddon = new FitAddon()
    term.loadAddon(fitAddon)
    term.open(host)

    // 复制粘贴键路由（Round 4 续，权威粘贴路径）：Ctrl+V 由我们处理——
    // e.preventDefault() 阻断浏览器原生 paste，readClipboard + pasteToSession
    // 单源写入（三个触发汇入同一函数，clipboard.ts 注释含两个已证伪方案）；
    // Ctrl+C 有选区=复制（成功清除选区，不发 \x03）、无选区=pass（\x03 SIGINT）；
    // Ctrl+Shift+C 无选区=拦截不误发。
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown') return true
      const route = routeCopyPasteKey(e, term.hasSelection())
      if (route === 'pass') return true
      if (route === 'copy-selection') {
        void writeClipboardText(term.getSelection()).then((ok) => {
          if (ok) term.clearSelection()
        })
        e.preventDefault()
        return false
      }
      if (route === 'paste') {
        // preventDefault 阻断浏览器原生 paste（textarea 不再收到 paste 事件
        // → onData 不会重复写入；双写根因即缺这一行）。
        e.preventDefault()
        void readClipboardText().then((text) => {
          pasteToSession(text, (data) => writeToSessionRef.current(data))
        })
        return false
      }
      e.preventDefault()
      return false // block：拦截不给 xterm（Ctrl+Shift+C 无选区不误发 \x03）
    })

    // 右键（Round 4 续，Xterminal 语义）：阻止原生菜单并打开应用内菜单
    // （复制/粘贴/清屏/断开；不再直接粘贴）。中键粘贴保留（与 Ctrl+V 同为
    // pasteToSession 单一路径）。
    const onContextMenu = (e: MouseEvent): void => {
      e.preventDefault()
      // 复审 R5-closing 3：弹层近右窗沿时向左翻转（菜单宽约 132px + 8px 边距）。
      const flip = e.clientX + 140 > window.innerWidth
      setCtxMenu({ x: flip ? window.innerWidth - 148 : e.clientX, y: e.clientY })
      setCtxSelection(termRef.current?.hasSelection() ? (termRef.current.getSelection() ?? null) : null)
      void readClipboardText().then((text) => setPasteAvailable(text !== null && text.length > 0))
    }
    const onAuxClick = (e: MouseEvent): void => {
      if (e.button !== 1) return
      e.preventDefault()
      void readClipboardText().then((text) => {
        pasteToSession(text, (data) => writeToSessionRef.current(data))
      })
    }
    host.addEventListener('contextmenu', onContextMenu)
    host.addEventListener('auxclick', onAuxClick)
    // 复审 R5-closing 1：OS 窗口级 resize 后强制一次 fit（ResizeObserver 对
    // 容器级变化可靠，但窗口尺寸变化与组合器提交存在时序差——补一次显式
    // fit 消除 canvas 与容器的余隙黑条）。
    const onWindowResize = (): void => fit()
    window.addEventListener('resize', onWindowResize)
    // （终端重绘登记见上方 unregisterRepaint）

    // 渲染回退：WebGL2 可用挂 webgl 渲染器；加载失败或上下文丢失回落
    // xterm 默认 DOM 渲染器（Review Focus 4）。
    if (pickRenderer(host) === 'webgl') {
      try {
        const webglAddon = new WebglAddon()
        webglAddon.onContextLoss(() => {
          // 上下文丢失后 dispose，xterm 自动切回 DOM 渲染。
          webglAddon.dispose()
        })
        term.loadAddon(webglAddon)
      } catch {
        // webgl 初始化失败：保持默认 DOM 渲染，终端功能不受影响。
      }
    }

    let disposed = false
    let binding: TerminalSessionBinding | null = null
    let resizeObserver: ResizeObserver | null = null
    const fit = () => {
      try {
        fitAddon.fit()
      } catch {
        // 容器尚不可量测（0 尺寸）时跳过本轮 fit。
      }
    }
    // 窗口恢复重绘（Round 6）：最小化→还原首帧滞留防御——登记 fit 重算 +
    // term.refresh 整屏重绘；卸载注销。
    const unregisterRepaint = registerTerminalRepaint(() => {
      fit()
      try {
        term.refresh(0, term.rows - 1)
      } catch {
        // 落点 xterm 桩/未就绪环境：refresh 不可用时仅保留 fit。
      }
    })

    void bindSession(activeId, {
      onOutput: (data) => {
        term.write(data)
      },
      onClosed: (reason) => {
        // 断线横幅（以收到 closed 事件为准）+ 上层回调（页签状态源）。
        setDisconnect({ category: classifyDisconnect(reason), reason })
        onCloseRef.current(reason)
      },
    }).then((bound) => {
      if (disposed) {
        // 绑定完成前组件已卸载：立即解除监听，不落地任何通路。
        bound.dispose()
        return
      }
      binding = bound
      // 输入通路：键击与 DSR 应答 → session_write 回传。
      bound.attachInput(term)
      // 写入通路暴露给键盘路由/右键粘贴（Round 4）。
      writeToSessionRef.current = (data) => bound.write(data)
      // 尺寸通路：容器变化 → fit → onResize → session_resize。
      term.onResize(({ cols, rows }) => {
        bound.resize(cols, rows)
      })
      resizeObserver = new ResizeObserver(fit)
      resizeObserver.observe(host)
      fit()
      // 本绑定确认存活后才放行输出闸门：ConPTY 启动探测（DSR \x1b[6n）在
      // session_open 返回后数毫秒即到达，attach 前由后端缓冲、此刻按序冲刷；
      // StrictMode 双挂载下由最终存活的绑定放行（详见 session.ts）。
      void bound.attach().catch(() => {})
    })

    return () => {
      disposed = true
      resizeObserver?.disconnect()
      resizeObserver = null
      binding?.dispose()
      binding = null
      host.removeEventListener('contextmenu', onContextMenu)
      host.removeEventListener('auxclick', onAuxClick)
      window.removeEventListener('resize', onWindowResize)
      unregisterRepaint()
      writeToSessionRef.current = () => {}
      termRef.current = null
      term.dispose()
    }
  }, [activeId])

  // 主题跟随（§8 切主题零动效=即时生效）：theme 变化重读 CSS 变量并热更新
  // 终端 theme 项；不重建终端，xterm 回放区与滚动位置保持。
  useEffect(() => {
    if (termRef.current !== null) {
      termRef.current.options.theme = terminalTheme()
    }
  }, [theme])

  /** 重连：以相同 kind 参数再次 session_open；成功则换绑新会话并清横幅，
   * 失败则横幅保留、原因按本次失败更新（旧会话不重复 close）。 */
  const handleReconnect = () => {
    if (!kind || reconnecting) return
    setReconnecting(true)
    void openSession(kind)
      .then((id) => {
        setDisconnect(null)
        setActiveId(id)
      })
      .catch((error: unknown) => {
        // Tauri 命令错误为 AppError 序列化字符串；兜底兼容 Error/其他。
        const reason =
          typeof error === 'string'
            ? error
            : error instanceof Error
              ? error.message
              : String(error)
        setDisconnect({ category: classifyDisconnect(reason), reason })
      })
      .finally(() => {
        setReconnecting(false)
      })
  }

  /** 右键菜单动作（Round 4 续）：
   * - 复制：写剪贴板，按用户习惯保留选区；
   * - 粘贴：pasteToSession 单一路径（与 Ctrl+V/中键一致）；
   * - 清屏：xterm 层 terminal.clear() 只清终端缓冲，**不写 pty**——shell
   *   状态/历史保持（远端不清屏语义由用户命令自行承担）；
   * - 断开连接：binding closeSession（session://closed → 断线横幅 + pane
   *   断开态，与图签动作位语义一致）；重连：既有 handleReconnect。 */
  const ctxCopy = (): void => {
    const term = termRef.current
    if (term === null || !term.hasSelection()) return
    void writeClipboardText(term.getSelection())
    setCtxMenu(null)
  }
  const ctxPaste = (): void => {
    void readClipboardText().then((text) => {
      pasteToSession(text, (data) => writeToSessionRef.current(data))
    })
    setCtxMenu(null)
  }
  const ctxClear = (): void => {
    termRef.current?.clear()
    setCtxMenu(null)
  }
  const ctxDisconnect = (): void => {
    // 幂等（close 对不存在/已关闭会话为无操作）；断开语义 = 关会话保 pane。
    void closeSession(activeId).catch(() => {})
    setCtxMenu(null)
  }

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        width: '100%',
        height: '100%',
        overflow: 'hidden',
      }}
    >
      {ctxMenu !== null && (
        <div
          className="ctx-menu"
          style={{ left: ctxMenu.x, top: ctxMenu.y, zIndex: 60 }}
          onClick={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
        >
          <button
            type="button"
            className="ctx-item"
            disabled={!ctxSelection}
            onClick={ctxCopy}
          >
            {t('terminal.ctxCopy')}
          </button>
          <button
            type="button"
            className="ctx-item"
            disabled={!pasteAvailable}
            onClick={ctxPaste}
          >
            {t('terminal.ctxPaste')}
          </button>
          <button type="button" className="ctx-item" onClick={ctxClear}>
            {t('terminal.ctxClear')}
          </button>
          {disconnect === null ? (
            <button type="button" className="ctx-item danger" onClick={ctxDisconnect}>
              {t('terminal.ctxDisconnect')}
            </button>
          ) : (
            kind !== undefined && (
              <button type="button" className="ctx-item" onClick={handleReconnect}>
                {t('terminal.reconnect')}
              </button>
            )
          )}
        </div>
      )}
      {disconnect !== null && (
        <div role="alert" style={DISCONNECT_BANNER_STYLES}>
          <span style={DISCONNECT_DOT_STYLES} aria-hidden="true" />
          <span style={DISCONNECT_LABEL_STYLES}>
            {t(`terminal.disconnect.${disconnect.category}`)}
          </span>
          <span style={DISCONNECT_REASON_STYLES} title={disconnect.reason}>
            {disconnect.reason}
          </span>
          {kind !== undefined && (
            <button
              type="button"
              onClick={handleReconnect}
              disabled={reconnecting}
              style={{
                ...RECONNECT_BUTTON_STYLES,
                ...(reconnecting ? RECONNECT_BUTTON_DISABLED_STYLES : {}),
              }}
            >
              {t('terminal.reconnect')}
            </button>
          )}
        </div>
      )}
      {/* 终端容器（fix wave B2）：顶部 8px 留白防首行字形被上缘裁切；
       * fit addon 以容器 computed height 减 .xterm 自身 padding 计行数，
       * 配套的 .terminal-host .xterm 底部对称留白见 components.css。 */}
      <div ref={hostRef} className="terminal-host" style={{ flex: 1, minHeight: 0, overflow: 'hidden' }} />
    </div>
  )
}
