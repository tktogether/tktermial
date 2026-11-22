//! 覆盖层背板（polish #6 防误关）：mousedown 与 mouseup 均落在背板本身
//! 才触发 onCancel——框内全选/文本选择拖拽划出面板外不再误关。
//! 关闭路径 = 点击背板（按下+释放都在层外）/ 取消按钮 / Esc（各表单自带）。

import { useRef, type ReactNode } from 'react'

export interface OverlayBackdropProps {
  onCancel: () => void
  children: ReactNode
}

export default function OverlayBackdrop({ onCancel, children }: OverlayBackdropProps) {
  // 按下时目标是否为背板本身（面板内部 mousedown 不记账）。
  const downOnBackdrop = useRef(false)

  return (
    <div
      className="overlay-backdrop"
      onMouseDown={(e) => {
        downOnBackdrop.current = e.target === e.currentTarget
      }}
      onMouseUp={(e) => {
        if (downOnBackdrop.current && e.target === e.currentTarget) onCancel()
      }}
    >
      {children}
    </div>
  )
}
