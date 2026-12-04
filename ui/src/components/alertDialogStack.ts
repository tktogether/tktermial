//! alertdialog 顶层仲裁（最终评审 R2）：ConfirmDialog / HostKeyDialog 同时
//! 存在时，后打开（登记）者是唯一顶层。只有顶层处理初始焦点、Esc 与键盘
//! 动作；下层不抢焦点、不响应 Esc。
//! 层级按登记栈位置映射到 z-index（基准高于 40 系覆盖层，见 BASE_Z_INDEX
//! 裁定），后开者始终覆盖先开者，不再依赖兄弟节点的渲染顺序。

import { useLayoutEffect, useState } from 'react'

/** 与 .overlay-backdrop 的基准 z-index 对齐后上移（N-01 裁定）。
 *
 * 层级裁定：**顶层 alertdialog 优先于更新提示**（沿用 UpdateDialog 对
 * alertdialog 让出 Esc/焦点的既有语义）。更新提示与设置/总览同属 40 系；
 * alertdialog 基准取 45（+栈序），保证无论 DOM 渲染顺序如何都压在更新
 * 提示之上，同时仍低于 vault 覆盖层(50)与关闭询问(60+偏移)。 */
const BASE_Z_INDEX = 45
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
