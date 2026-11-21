//! 终端视图：xterm.js 终端本体（渲染回退 + 会话 IPC 绑定 + 生命周期管理）。
//!
//! 职责边界（Task 9）：只做终端本体——页签/图签/书签树在 T11/T12。
//! 会话由上层经 session_open 打开后以 `sessionId` 传入；本组件不负责开
//! 会话，也不在卸载时 close（会话生命周期归上层所有），卸载仅解除监听
//! 与 xterm（dispose）。
//!
//! 数据通路：
//! - 输出：`session://output/{id}` → `term.write(Uint8Array)` 字节透传；
//! - 输入：`term.onData`（键击 + ConPTY DSR `\x1b[6n` 自动应答）→
//!   `session_write` 回传；
//! - 尺寸：容器 ResizeObserver → fit addon → `term.onResize` →
//!   `session_resize`；
//! - 关闭：`session://closed/{id}` → `onClose(reason)` 由上层决策
//!   （断线横幅/重连在 T10）。

import { useEffect, useRef } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebglAddon } from '@xterm/addon-webgl'
import '@xterm/xterm/css/xterm.css'
import { bindSession, type TerminalSessionBinding } from './session'
import { pickRenderer } from './renderer'

// 终端主题：色值先按设计规范 --bg/--text 写死，待 T13 tokens 接管。
const TERMINAL_THEME = {
  background: '#161C19', // spec --bg
  foreground: '#CBD3CB', // spec --text
  cursor: '#CBD3CB', // spec --text
  cursorAccent: '#161C19', // spec --bg
}

// 终端字体：设计规范"机器的词"Sarasa Mono SC（13px），附平台备选字体栈，待 T13 tokens 接管。
const TERMINAL_FONT_STACK =
  '"Sarasa Mono SC", "Cascadia Mono", Consolas, "Courier New", monospace'

export interface TerminalViewProps {
  /** 会话 id（session_open 返回 u64 的十进制字符串）。 */
  sessionId: string
  /** 会话退出（session://closed）回调；reason 为后端原因文本。 */
  onClose: (reason: string) => void
}

export default function TerminalView({ sessionId, onClose }: TerminalViewProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  // onClose 经 ref 转发：回调身份变化不触发会话重绑。
  const onCloseRef = useRef(onClose)
  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])

  useEffect(() => {
    const host = hostRef.current
    if (!host) return

    const term = new Terminal({
      theme: TERMINAL_THEME,
      fontFamily: TERMINAL_FONT_STACK,
      fontSize: 13,
      cursorBlink: true,
    })
    const fitAddon = new FitAddon()
    term.loadAddon(fitAddon)
    term.open(host)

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

    void bindSession(sessionId, {
      onOutput: (data) => {
        term.write(data)
      },
      onClosed: (reason) => {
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
      term.dispose()
    }
  }, [sessionId])

  return (
    <div
      ref={hostRef}
      style={{ width: '100%', height: '100%', overflow: 'hidden' }}
    />
  )
}
