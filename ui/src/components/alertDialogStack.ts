//! alertdialog 顶层仲裁（最终评审 R2）：
//! ConfirmDialog / HostKeyDialog 同时存在时，后打开（登记）者是唯一顶层。
//! 只有顶层处理初始焦点、Esc 与键盘动作；下层不抢焦点、不响应 Esc。
//! 层级按登记栈位置映射到 z-index（基准与 .overlay-backdrop 对齐），后开者
//! 始终覆盖先开者，不再依赖兄弟节点的渲染顺序。

import { useLayoutEffect, useState } from 'react'

/** 与 .overlay-backdrop 的基准 z-index 对齐。 */
const BASE_Z_INDEX = 40
let nextLayerId = 0
const openLayers: number[] = []
const listeners = new Set<() => void>()

function notify(): void {
  for (const listener of listeners) listener()
}

export interface AlertDialogLayer {
  /** 当前是否为最顶层：只有顶层响应 Esc/初始焦点/键盘动作。 */
  isTop: boolean
  /** 覆盖层背板 z-index：按登记顺序递增。 */
  zIndex: number
}

function layerState(layerId: number): AlertDialogLayer {
  const index = openLayers.indexOf(layerId)
  return {
    isTop: index >= 0 && index === openLayers.length - 1,
    zIndex: BASE_Z_INDEX + (index >= 0 ? index : 0),
  }
}

/** 打开期间登记一个 alertdialog 层；返回实时层级状态。 */
export function useAlertDialogLayer(open: boolean): AlertDialogLayer {
  const [layerId] = useState(() => {
    nextLayerId += 1
    return nextLayerId
  })
  const [layer, setLayer] = useState<AlertDialogLayer>(() => layerState(layerId))

  useLayoutEffect(() => {
    if (!open) return
    const update = (): void => setLayer(layerState(layerId))
    // 先订阅再登记：登记触发的第一次 notify 也会把自身状态刷成顶层。
    listeners.add(update)
    openLayers.push(layerId)
    notify()
    return () => {
      const index = openLayers.indexOf(layerId)
      if (index >= 0) openLayers.splice(index, 1)
      listeners.delete(update)
      notify()
    }
  }, [open, layerId])

  return layer
}
