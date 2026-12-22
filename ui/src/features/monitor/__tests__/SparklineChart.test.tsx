import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import SparklineChart from '../SparklineChart'

describe('SparklineChart', () => {
  afterEach(() => {
    cleanup()
  })

  it('空数据渲染空提示且无 NaN path', () => {
    render(
      <SparklineChart
        testId="chart-empty"
        title="CPU"
        ariaLabel="CPU 趋势"
        maxValue={100}
        emptyText="暂无采样数据"
        series={[{ id: 'cpu', label: 'CPU', values: [], valueText: '—', stroke: 'var(--accent)' }]}
      />,
    )
    const chart = screen.getByTestId('chart-empty')
    expect(chart.querySelector('path')).toBeNull()
    expect(screen.getByTestId('chart-empty-empty').textContent).toBe('暂无采样数据')
    expect(chart.innerHTML).not.toContain('NaN')
  })

  it('单点数据仅渲染圆点而不生成无效 path', () => {
    render(
      <SparklineChart
        testId="chart-single"
        title="内存"
        ariaLabel="内存趋势"
        maxValue={100}
        series={[{ id: 'mem', label: '内存', values: [42], valueText: '42.0%', stroke: 'var(--green)' }]}
      />,
    )
    const chart = screen.getByTestId('chart-single')
    expect(chart.querySelector('path')).toBeNull()
    const dot = screen.getByTestId('chart-single-mem-dot')
    expect(Number.isFinite(Number(dot.getAttribute('cx')))).toBe(true)
    expect(Number.isFinite(Number(dot.getAttribute('cy')))).toBe(true)
  })

  it('多点动态缩放与非有限值安全断线，无 NaN/Infinity', () => {
    render(
      <SparklineChart
        testId="chart-net"
        title="网络"
        ariaLabel="网络趋势"
        minMaxValue={1024}
        series={[
          {
            id: 'rx',
            label: '下行',
            values: [512, null, 4096, Number.NaN, 2048, Number.POSITIVE_INFINITY, 8192],
            valueText: '8.00 KiB/s',
            stroke: 'var(--green-text)',
          },
          {
            id: 'tx',
            label: '上行',
            values: [128, 256, 512, 1024, 2048, 4096, 4096],
            valueText: '4.00 KiB/s',
            stroke: 'var(--accent)',
          },
        ]}
      />,
    )
    const paths = screen.getByTestId('chart-net').querySelectorAll('path')
    expect(paths.length).toBe(2)
    for (const p of paths) {
      const d = p.getAttribute('d') ?? ''
      expect(d.length).toBeGreaterThan(0)
      expect(d).not.toContain('NaN')
      expect(d).not.toContain('Infinity')
    }
    expect(screen.getByTestId('chart-net').innerHTML).not.toContain('NaN')
  })
})
