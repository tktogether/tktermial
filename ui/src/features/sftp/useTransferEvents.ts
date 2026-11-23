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

import { useEffect, useRef } from 'react'
import type { UnlistenFn } from '@tauri-apps/api/event'
import { watchTransfer } from './transferApi'
import { useTransferStore } from './transferStore'

interface WatchedTransfer {
  disposed: boolean
  unlisten?: UnlistenFn
}

function isPositiveId(id: number): boolean {
  return Number.isSafeInteger(id) && id > 0
}

export function useTransferEvents(): void {
  const watchedRef = useRef(new Map<number, WatchedTransfer>())

  useEffect(() => {
    const watched = watchedRef.current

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
          })
          .catch(() => {
            // 监听失败不阻断队列：抽屉展开时的 reconcile 仍能收敛状态。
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
      unsubscribe()
      for (const record of watched.values()) {
        record.disposed = true
        record.unlisten?.()
      }
      watched.clear()
    }
  }, [])
}
