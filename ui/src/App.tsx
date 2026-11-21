//! M0 冒烟挂载：打开本地 PowerShell 会话并铺满窗口渲染终端本体。
//! 仅用于 Task 9 手动验证；台账/页签/图签等应用壳由 T11/T12 接管后替换。

import { useEffect, useState } from 'react'
import TerminalView from './features/terminal/TerminalView'
import { closeSession, openSession } from './features/terminal/session'

function App() {
  const [sessionId, setSessionId] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    let opened: string | null = null
    void openSession({ Local: { shell: 'powershell' } }).then((id) => {
      if (!active) {
        // StrictMode 双挂载：先到的会话立即关闭（session_close 幂等）。
        void closeSession(id).catch(() => {})
        return
      }
      opened = id
      setSessionId(id)
    })
    return () => {
      active = false
      if (opened !== null) void closeSession(opened).catch(() => {})
    }
  }, [])

  if (sessionId === null) {
    return <div style={{ padding: 16, color: '#8A948B' }}>正在打开本地终端…</div>
  }

  return (
    <div style={{ position: 'fixed', inset: 0, background: '#161C19' }}>
      <TerminalView sessionId={sessionId} onClose={() => setSessionId(null)} />
    </div>
  )
}

export default App
