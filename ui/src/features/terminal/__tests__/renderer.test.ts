import { afterEach, describe, expect, it, vi } from 'vitest'
import { pickRenderer } from '../renderer'

describe('pickRenderer', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("canvas.getContext('webgl2') 返回 null 时回退 'dom'（Review Focus 4）", () => {
    const getContext = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue(null)

    const host = document.createElement('div')
    expect(pickRenderer(host)).toBe('dom')
    // 仅探测 WebGL2，不尝试其他后端类型。
    expect(getContext).toHaveBeenCalledWith('webgl2')
  })

  it("webgl2 上下文可用时返回 'webgl'", () => {
    const loseContext = vi.fn()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(((type: string) =>
      type === 'webgl2'
        ? {
            getExtension: (name: string) =>
              name === 'WEBGL_lose_context' ? { loseContext } : null,
          }
        : null) as unknown as typeof HTMLCanvasElement.prototype.getContext)

    const host = document.createElement('div')
    expect(pickRenderer(host)).toBe('webgl')
    // 探测用的 WebGL 上下文随即释放，不长期占用 GPU 资源。
    expect(loseContext).toHaveBeenCalled()
  })

  it('非 webgl2 的上下文类型不作为 WebGL 判定依据', () => {
    const getContext = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockImplementation(((type: string) =>
        type === 'webgl' ? {} : null) as unknown as typeof HTMLCanvasElement.prototype.getContext)

    expect(pickRenderer(document.createElement('div'))).toBe('dom')
    expect(getContext).toHaveBeenCalledWith('webgl2')
  })
})
