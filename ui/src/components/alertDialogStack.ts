//! alertdialog 顶层仲裁（最终评审 R2）：ConfirmDialog / HostKeyDialog 同时
//! 存在时，后打开（登记）者是唯一顶层。只有顶层处理初始焦点、Esc 与键盘
//! 动作；下层不抢焦点、不响应 Esc。
//! 层级按登记栈位置映射到 z-index（基准高于 40 系覆盖层，见 BASE_Z_INDEX
//! 裁定），后开者始终覆盖先开者，不再依赖兄弟节点的渲染顺序。

import { useLayoutEffect, useState } from 'react'

/** 与 .overlay-backdrop 的基准 z-index 对齐后上移（N-05 层级矩阵）。
 *
 * 固定层级：内容 < 设置/总览 40 < alertdialog 45 < vault 50 < 更新提示 55
 * < CloseAsk/右键菜单 60。alertdialog 基准取 45（+栈序），高于 40 系覆盖层、
 * 低于 vault/更新提示；更新提示打开时由 UpdateDialog 接管焦点/Esc（下层
 * alertdialog 通过 `isUpdatePromptOpen` 让出）。 */
const BASE_Z_INDEX = 45
let nextLayerId = 0
const openLayers: number[] = []
const listeners = new Set<() => void>()

/**
 * alertdialog 打开事件（N-06）：任何 alertdialog 登记时在 window 派发，
 * 用于关闭更高固定层（CloseAsk=60、右键菜单=60），避免它们覆盖后开的
 * alertdialog。`detail.kind` 供监听方识别自身（CloseAsk 传 'closeAsk'
 * 以避免登记时关闭自己）。
 */
export const ALERT_DIALOG_OPEN_EVENT = 'tk-alert-dialog-open'

export interface AlertDialogOpenEventDetail {
  kind: string | null
}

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

/** 打开期间登记一个 alertdialog 层；返回实时层级状态。
 *
 * `kind` 为可选的调用方标识（如 CloseAsk 传 'closeAsk'），随打开事件派发，
 * 供固定 60 层监听方忽略自身登记（N-06）。
 */
export function useAlertDialogLayer(
  open: boolean,
  kind?: string,
): AlertDialogLayer {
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
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent<AlertDialogOpenEventDetail>(ALERT_DIALOG_OPEN_EVENT, {
          detail: { kind: kind ?? null },
        }),
      )
    }
    return () => {
      const index = openLayers.indexOf(layerId)
      if (index >= 0) openLayers.splice(index, 1)
      listeners.delete(update)
      notify()
    }
  }, [open, layerId, kind])

  return layer
}
