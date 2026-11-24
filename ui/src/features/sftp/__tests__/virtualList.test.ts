//! 虚拟滚动窗口纯函数（F5 Task 2，TDD）：
//!
//! - 固定行高 36px、overscan 8 行；窗口只覆盖视口 + 上下 overscan；
//! - 视口高度缺失/为 0（jsdom、初始未测量）固定回退为 50 行，避免 10k
//!   测试一次性渲染全部行；
//! - scrollTop 超出可滚动范围时 clamp 到末尾（过滤后总高度变小、旧滚动
//!   位置大于新高度）；负值/非有限值按 0 处理；
//! - 总高度恒定 = 行数 × 行高，上占位 + 渲染行 + 下占位 = 总高度（滚动条
//!   与滚动恢复依赖该恒等式）；
//! - 常量与 `components.css` 的 `.sftp-row` 高度一致（防止 CSS/JS 漂移）。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  SFTP_OVERSCAN_ROWS,
  SFTP_ROW_HEIGHT,
  VIRTUAL_FALLBACK_VIEWPORT_ROWS,
  computeVirtualWindow,
} from '../virtualList'

/** 视口高度取固定行数的整倍数，便于断言窗口边界。 */
function viewportRows(rows: number): number {
  return rows * SFTP_ROW_HEIGHT
}

describe('computeVirtualWindow：行高/overscan/总高度', () => {
  it('空列表不渲染任何行，总高度为 0', () => {
    const window = computeVirtualWindow({
      count: 0,
      scrollTop: 0,
      viewportHeight: viewportRows(10),
    })
    expect(window).toEqual({
      start: 0,
      end: 0,
      paddingTop: 0,
      paddingBottom: 0,
      totalHeight: 0,
      rowHeight: SFTP_ROW_HEIGHT,
    })
  })

  it('单行列表：窗口恰好一行，上下占位为 0', () => {
    const window = computeVirtualWindow({
      count: 1,
      scrollTop: 0,
      viewportHeight: viewportRows(10),
    })
    expect(window.start).toBe(0)
    expect(window.end).toBe(1)
    expect(window.totalHeight).toBe(SFTP_ROW_HEIGHT)
    expect(window.paddingTop).toBe(0)
    expect(window.paddingBottom).toBe(0)
  })

  it('10k 行：只渲染视口 + overscan，总高度保持 行数×36', () => {
    const count = 10_000
    const window = computeVirtualWindow({
      count,
      scrollTop: 0,
      viewportHeight: viewportRows(50),
    })
    expect(window.totalHeight).toBe(count * SFTP_ROW_HEIGHT)
    expect(window.totalHeight).toBe(360_000)
    expect(window.start).toBe(0)
    // 视口 50 行 + 底部 overscan 8 行；顶部 overscan 在起点处被夹到 0。
    expect(window.end).toBe(50 + SFTP_OVERSCAN_ROWS)
    expect(window.end - window.start).toBeLessThan(count)
    expect(window.paddingTop).toBe(0)
    expect(window.paddingBottom).toBe((count - window.end) * SFTP_ROW_HEIGHT)
  })

  it('常量：36px 行高、8 行 overscan、50 行回退视口，且与 CSS 一致', () => {
    expect(SFTP_ROW_HEIGHT).toBe(36)
    expect(SFTP_OVERSCAN_ROWS).toBe(8)
    expect(VIRTUAL_FALLBACK_VIEWPORT_ROWS).toBe(50)
    const css = readFileSync(
      join(import.meta.dirname, '..', '..', '..', 'styles', 'components.css'),
      'utf-8',
    )
    expect(css).toMatch(/\.sftp-row\s*\{[^}]*height:\s*36px/)
    // 虚拟窗口本身不得引入横向 padding/最小宽度（窄栏 280px 不横向溢出）。
    expect(css).toMatch(/\.sftp-list-window\s*\{[^}]*min-width:\s*0/)
    expect(css).not.toMatch(/\.sftp-list-window\s*\{[^}]*padding-(left|right)/)
  })
})

describe('computeVirtualWindow：滚动位置与边界', () => {
  it('滚动到中部：start 为视口首行减 overscan，end 为末行加 overscan', () => {
    // 10 行视口、100 行列表、滚动到第 40 行（0 基）。
    const window = computeVirtualWindow({
      count: 100,
      scrollTop: 40 * SFTP_ROW_HEIGHT,
      viewportHeight: viewportRows(10),
    })
    expect(window.start).toBe(40 - SFTP_OVERSCAN_ROWS)
    expect(window.end).toBe(40 + 10 + SFTP_OVERSCAN_ROWS)
    expect(window.paddingTop).toBe((40 - SFTP_OVERSCAN_ROWS) * SFTP_ROW_HEIGHT)
    expect(window.totalHeight).toBe(100 * SFTP_ROW_HEIGHT)
    expect(
      window.paddingTop +
        (window.end - window.start) * SFTP_ROW_HEIGHT +
        window.paddingBottom,
    ).toBe(window.totalHeight)
  })

  it('滚到末尾：end 夹到行数，start 保留 overscan，末行可见', () => {
    const count = 1000
    const viewportHeight = viewportRows(50)
    const maxScrollTop = count * SFTP_ROW_HEIGHT - viewportHeight
    const window = computeVirtualWindow({
      count,
      scrollTop: maxScrollTop,
      viewportHeight,
    })
    expect(window.end).toBe(count)
    expect(window.start).toBe(count - 50 - SFTP_OVERSCAN_ROWS)
    expect(window.paddingBottom).toBe(0)
    expect(window.end - window.start).toBe(50 + SFTP_OVERSCAN_ROWS)
  })

  it('scrollTop 超过可滚动范围：clamp 到末尾（过滤后总高度变小）', () => {
    const window = computeVirtualWindow({
      count: 3,
      scrollTop: 5000,
      viewportHeight: viewportRows(10),
    })
    expect(window.start).toBe(0)
    expect(window.end).toBe(3)
    expect(window.paddingTop).toBe(0)
    expect(window.paddingBottom).toBe(0)
  })

  it('clamp 生效时按末尾首行计算 start/paddingTop（无 clamp 会多出 9 行占位）', () => {
    // count=100、视口 10 行、总高 3600、可滚动上限 3240。
    // clamp → scrollTop=3240 → 首行 90 → start=82、paddingTop=2952；
    // 若移除 clamp，scrollTop=5000 → 首行被 Math.min(count-1) 夹到 99 →
    // start=91、paddingTop=3276（该用例将失败）。end 两种情况下都为 100，
    // 因此必须断言 start/paddingTop，不能只看 end。
    const window = computeVirtualWindow({
      count: 100,
      scrollTop: 5000,
      viewportHeight: viewportRows(10),
    })
    expect(window.totalHeight).toBe(100 * SFTP_ROW_HEIGHT)
    expect(window.start).toBe(82)
    expect(window.paddingTop).toBe(82 * SFTP_ROW_HEIGHT)
    expect(window.paddingTop).toBe(2952)
    expect(window.paddingBottom).toBe(0)
    expect(window.end).toBe(100)
  })

  it('负值/NaN/Infinity scrollTop 按 0 处理；非法视口高度回退 50 行', () => {
    for (const scrollTop of [-10, Number.NaN, Number.POSITIVE_INFINITY]) {
      const window = computeVirtualWindow({
        count: 100,
        scrollTop,
        viewportHeight: viewportRows(10),
      })
      expect(window.start).toBe(0)
      expect(window.end).toBe(10 + SFTP_OVERSCAN_ROWS)
    }
    for (const viewportHeight of [0, -1, Number.NaN]) {
      const window = computeVirtualWindow({ count: 1000, scrollTop: 0, viewportHeight })
      expect(window.end).toBe(VIRTUAL_FALLBACK_VIEWPORT_ROWS + SFTP_OVERSCAN_ROWS)
    }
  })

  it('行数与视口高度非整数/非法时归一为安全值', () => {
    const window = computeVirtualWindow({
      count: Number.NaN,
      scrollTop: 0,
      viewportHeight: 360,
    })
    expect(window.start).toBe(0)
    expect(window.end).toBe(0)
    expect(window.totalHeight).toBe(0)
  })

  it('overscan 可配置：0 时只渲染视口行', () => {
    const window = computeVirtualWindow({
      count: 100,
      scrollTop: 0,
      viewportHeight: viewportRows(10),
      overscan: 0,
    })
    expect(window.start).toBe(0)
    expect(window.end).toBe(10)
  })
})