//! 传输进度/完成事件订阅桥（M2a Task 11）。
//!
//! App 挂载期为 store 中全部后端正 id 非 done 行绑定
//! `transfer://progress/{id}` / `transfer://done/{id}`，事件经
//! `applyProgress/applyDone` 落位；id 集合随 items 增删（reconcile 新建的
//! 行同样覆盖），done 终态到达即注销监听。负 id（restore-pending 本地行）
//! 不订阅——旧进程任务已不存在，事件不会到达。
//!
//! 采用 store 订阅而非组件 selector：10Hz 进度更新不触发 App 整树重渲染。
//! 卸载与 StrictMode 双挂载清理全部监听；异步绑定完成前被清理的记录在
//! resolve 时立即解绑，避免泄漏/重复监听。
//!
//! 注册窗口补偿（F2 Task 4）：`transfer_add` 返回后行已登记，但从
//! `watchTransfer` 发起到监听真正生效存在异步窗口；极快任务在此窗口内
//! 完成时 done 事件丢失，行会停在 running 且历史缺记录（T12 记录、F2
//! Task 3 实机复现）。因此每次新增监听注册完成（或注册失败）后安排一次
//! 短延迟 `reconcile()`：以后端快照收敛终态并归档历史。同一 hook 实例的
//! 多个新监听共用同一计时器（批量入队只对账一次）；已有监听不重复调度；
//! 卸载清理计时器，之后绝不再触发；注册失败不重试，仅补偿对账一次。

import { useEffect, useRef } from 'react'
import type { UnlistenFn } from '@tauri-apps/api/event'
import { watchTransfer } from './transferApi'
import { useTransferStore } from './transferStore'

/** 监听注册完成/失败后触发补偿对账的延迟（ms）：覆盖事件注册生效窗口。 */
const LISTENER_RECONCILE_DELAY_MS = 150

interface WatchedTransfer {
  disposed: boolean
  unlisten?: UnlistenFn
}

function isPositiveId(id: number): boolean {
  return Number.isSafeInteger(id) && id > 0
}

export function useTransferEvents(): void {
  const watchedRef = useRef(new Map<number, WatchedTransfer>())
  const reconcileTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    const watched = watchedRef.current
    const timerRef = reconcileTimerRef
    let disposed = false

    const clearReconcileTimer = (): void => {
      if (timerRef.current === null) return
      clearTimeout(timerRef.current)
      timerRef.current = null
    }

    /**
     * 监听注册落定（成功或失败）后安排一次补偿对账：捕获注册生效前已完成
     * 的快速任务。同一批新增监听复用同一计时器，只对账一次；卸载后不再
     * 触发。`reconcile()` 自身吞掉 `transfer_list` 失败，这里再兜底一次，
     * 确保补偿路径不产生未处理的 rejection。
     */
    const scheduleReconcile = (): void => {
      if (disposed || timerRef.current !== null) return
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        void useTransferStore
          .getState()
          .reconcile()
          .catch(() => {
            // 补偿对账失败不阻断队列：后续事件/显式 reconcile 仍可收敛。
          })
      }, LISTENER_RECONCILE_DELAY_MS)
    }

    /** 按当前 store 行集合增删监听（只处理后端正 id；done 不再订阅）。 */
    const sync = (): void => {
      const live = new Set<number>()
      for (const item of useTransferStore.getState().items) {
        if (!isPositiveId(item.id)) continue
        // done 行不会再有进度/完成事件；立即注销（failed/paused 保留以便
        // 重试/恢复后继续接收事件，评审 M2）。
        if (item.state === 'done') continue
        live.add(item.id)
        if (watched.has(item.id)) continue
        const record: WatchedTransfer = { disposed: false }
        watched.set(item.id, record)
        const id = item.id
        void watchTransfer(id, {
          onProgress: (payload) => useTransferStore.getState().applyProgress(id, payload),
          onDone: (payload) => useTransferStore.getState().applyDone(id, payload),
        })
          .then((unlisten) => {
            if (record.disposed) {
              unlisten()
              return
            }
            record.unlisten = unlisten
            // 注册已生效：短暂延迟后按后端快照对账，捕获注册窗口内完成的
            // 任务（done 事件已丢失）。
            scheduleReconcile()
          })
          .catch(() => {
            // 监听失败不阻断队列：仍安排一次补偿对账尽力收敛已完成任务；
            // 不重试注册（避免无限循环/泄漏）。
            if (!record.disposed) scheduleReconcile()
          })
      }
      // 行被移除（完成/取消/重启恢复替换 id）→ 注销对应监听。
      for (const [id, record] of watched) {
        if (live.has(id)) continue
        record.disposed = true
        record.unlisten?.()
        watched.delete(id)
      }
    }

    sync()
    const unsubscribe = useTransferStore.subscribe((state, previous) => {
      if (state.items !== previous.items) sync()
    })
    return () => {
      disposed = true
      clearReconcileTimer()
      unsubscribe()
      for (const record of watched.values()) {
        record.disposed = true
        record.unlisten?.()
      }
      watched.clear()
    }
  }, [])
}
