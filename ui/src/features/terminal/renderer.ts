//! 渲染后端探测（Review Focus 4）：WebGL2 上下文可用 → `'webgl'`
//! （挂 @xterm/addon-webgl），否则回退 `'dom'`（xterm 默认 DOM 渲染器）。
//! 对应设计风险项：Linux WebKitGTK WebGL 初始化失败时终端保持可用。

/** 渲染后端：WebGL 加速或 DOM 兜底。 */
export type RendererKind = 'webgl' | 'dom'

/**
 * 探测元素所属文档能否创建 WebGL2 上下文。
 * 探测产生的上下文随即经 WEBGL_lose_context 释放，不长期占用 GPU 资源。
 */
export function pickRenderer(el: HTMLElement): RendererKind {
  const canvas = el.ownerDocument.createElement('canvas')
  const gl = canvas.getContext('webgl2')
  if (!gl) return 'dom'
  const loseContext = gl.getExtension('WEBGL_lose_context')
  loseContext?.loseContext()
  return 'webgl'
}
