//! SFTP 内容区冲突队列（F1 Task 2 从 SftpPanel 提取）：
//! 主文件栏与弹出窗口共用同一实现，禁止复制冲突逻辑。
//!
//! - 并发多个冲突按到达顺序逐条弹窗（队首展示、resolve 后推进到下一条）；
//! - Promise 在内容卸载时按 skip 收尾，避免悬挂入队请求；
//! - 卸载后到达的冲突（如延迟的恢复探测）立即按 skip 结算；
//! - `onConflictHandlerReady` 为测试/集成诊断缝（生产不传）。

import { useEffect, useRef, useState } from 'react'
import type {
  ConflictDecision,
  ConflictHandler,
  ConflictStrategy,
  TransferJob,
} from './transferApi'

/** 待处理冲突请求（Promise 由 ConflictDialog 选择后 resolve）。 */
export interface PendingConflict {
  /** 内容区自增请求号（对话框 key：连续冲突逐条重挂载、初始焦点复位）。 */
  id: number
  job: TransferJob
  renameCandidate?: string
  /** 批量请求：对话框展示“本批剩余冲突同策略”复选框。 */
  allowApplyToAll: boolean
  resolve: (decision: ConflictStrategy | ConflictDecision) => void
  settled: boolean
}

export interface SftpConflictQueue {
  /** 队首冲突（null = 无待处理对话框）。 */
  conflictCurrent: PendingConflict | null
  /** DualPane/恢复动作共用的冲突回调。 */
  handleConflict: ConflictHandler
  /** 用户选择（含 Esc/背板 → skip）：resolve 当前请求并推进队首。 */
  settleConflict: (
    request: PendingConflict,
    strategy: ConflictStrategy,
    applyToAll?: boolean,
  ) => void
}

export function useSftpConflictQueue(
  onConflictHandlerReady?: (handler: ConflictHandler) => void,
): SftpConflictQueue {
  const [conflictCurrent, setConflictCurrent] = useState<PendingConflict | null>(null)
  const conflictQueueRef = useRef<PendingConflict[]>([])
  const conflictIdRef = useRef(0)
  // 卸载守卫：卸载后到达的冲突没有可展示的对话框——必须立即按 skip
  // 结算，否则调用方 await 永久悬挂。
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    const queue = conflictQueueRef
    return () => {
      mountedRef.current = false
      for (const request of queue.current) {
        if (request.settled) continue
        request.settled = true
        // 内容区关闭/卸载时按安全默认跳过，不静默覆盖目标。
        request.resolve('skip')
      }
      queue.current = []
    }
  }, [])

  const handleConflict: ConflictHandler = (job, renameCandidate, options) => {
    if (!mountedRef.current) return Promise.resolve('skip')
    return new Promise<ConflictStrategy | ConflictDecision>((resolve) => {
      conflictIdRef.current += 1
      const request: PendingConflict = {
        id: conflictIdRef.current,
        job,
        renameCandidate,
        allowApplyToAll: options?.allowApplyToAll === true,
        resolve,
        settled: false,
      }
      conflictQueueRef.current.push(request)
      // 已有展示中的冲突时不抢占（队首保持）。
      setConflictCurrent((current) => current ?? request)
    })
  }

  const settleConflict = (
    request: PendingConflict,
    strategy: ConflictStrategy,
    applyToAll = false,
  ): void => {
    if (request.settled) return
    request.settled = true
    const index = conflictQueueRef.current.indexOf(request)
    if (index >= 0) conflictQueueRef.current.splice(index, 1)
    request.resolve(applyToAll ? { strategy, applyToAll: true } : strategy)
    setConflictCurrent(conflictQueueRef.current[0] ?? null)
  }

  // 诊断缝：发布当前处理器（每次渲染刷新引用；生产不传则无操作）。
  useEffect(() => {
    onConflictHandlerReady?.(handleConflict)
  })

  return { conflictCurrent, handleConflict, settleConflict }
}