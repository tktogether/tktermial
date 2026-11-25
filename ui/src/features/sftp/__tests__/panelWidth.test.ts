//! 文件栏宽度夹取单元测试（F5 Task 5a，TDD）。
//!
//! 规则（brief 固定）：
//! - 期望宽度夹到 280-640，非法值回默认 320；
//! - 可用宽度 → 上限 = max(280, min(640, floor(available - 480)))，
//!   为终端预留至少 480px；
//! - 可用宽度不可测（0/NaN）时保持 640 上限，不把首帧/测试缩到 280；
//! - resolvePanelWidth 只夹取渲染宽度，不修改用户期望值。

import { describe, expect, it } from 'vitest'
import {
  PANEL_WIDTH_DEFAULT,
  PANEL_WIDTH_MAX,
  PANEL_WIDTH_MIN,
  TERMINAL_MIN_WIDTH,
  clampPanelWidth,
  maxPanelWidth,
  resolvePanelWidth,
} from '../panelWidth'

describe('clampPanelWidth 期望宽度', () => {
  it('常量符合 brief：280 / 640 / 320 / 480', () => {
    expect(PANEL_WIDTH_MIN).toBe(280)
    expect(PANEL_WIDTH_MAX).toBe(640)
    expect(PANEL_WIDTH_DEFAULT).toBe(320)
    expect(TERMINAL_MIN_WIDTH).toBe(480)
  })

  it('默认/非法值 → 320', () => {
    expect(clampPanelWidth(Number.NaN)).toBe(320)
    expect(clampPanelWidth(Number.POSITIVE_INFINITY)).toBe(320)
  })

  it('279→280、641→640、非整数取整', () => {
    expect(clampPanelWidth(279)).toBe(280)
    expect(clampPanelWidth(641)).toBe(640)
    expect(clampPanelWidth(320.4)).toBe(320)
    expect(clampPanelWidth(320.6)).toBe(321)
  })
})

describe('maxPanelWidth 按可用宽度夹取', () => {
  it('1162 → 640（终端至少剩 522）', () => {
    expect(maxPanelWidth(1162)).toBe(640)
  })

  it('820 → 340', () => {
    expect(maxPanelWidth(820)).toBe(340)
  })

  it('696 → 280（下限保护）', () => {
    expect(maxPanelWidth(696)).toBe(280)
  })

  it('0/NaN → 640（父容器尚不可测）', () => {
    expect(maxPanelWidth(0)).toBe(640)
    expect(maxPanelWidth(Number.NaN)).toBe(640)
    expect(maxPanelWidth(-100)).toBe(640)
  })
})

describe('resolvePanelWidth 渲染宽度', () => {
  it('期望 640 在 820 可用宽度下解析为 340，期望值本身不变', () => {
    const desired = 640
    expect(resolvePanelWidth(desired, 820)).toBe(340)
    expect(desired).toBe(640)
  })

  it('可用宽度充足时返回期望宽度', () => {
    expect(resolvePanelWidth(480, 1162)).toBe(480)
    expect(resolvePanelWidth(280, 1440)).toBe(280)
  })

  it('非法期望值仍回默认后再夹取', () => {
    expect(resolvePanelWidth(Number.NaN, 1440)).toBe(320)
    expect(resolvePanelWidth(Number.NaN, 700)).toBe(280)
  })
})