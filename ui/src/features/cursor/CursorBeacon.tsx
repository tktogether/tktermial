//! 鼠标晃动高亮信标（F4）。
//!
//! 全局单例浮层（App 主窗分支挂载，覆盖层之外——vault 覆盖层/设置页/终端
//! 任何界面均生效）：fixed 定位天然独立于文档流，不创建层叠上下文问题。
//! z-index 30 的层级决策：高于终端/布局内容（布局层 z≤2）与应用内弹出层，
//! 低于全部对话框栈——`.overlay-backdrop`=40、vault 覆盖层=50、关闭询问
//! 对话框=60+。信标是纯视觉提示（`pointer-events:none`、`aria-hidden`、
//! 不拦截任何输入），必须让位于一切模态交互，故压在所有覆盖层之下。
//!
//! 晃动判定（design F4 参数，常量导出供测试）：
//! - 500ms 窗口内水平方向反转 ≥3 次；
//! - 存在单段位移速度 >0.8px/ms 且幅度 >15px 的段；
//! - 样本按固定 20ms 时间片重采样（同片保留最新，缓冲 ≤40 个≈800ms），
//!   60–240Hz 刷新率下等效约 50Hz 采样，判定不受帧率影响。
//! `detectShake` 为模块内纯函数，便于单测；反转按水平轴（dx 符号）统计，
//! 与「快速左右晃动鼠标」的交互语义一致（上下拖动不误触发）。
//!
//! 生命周期：`window.pointermove` 在捕获阶段监听（passive，不阻止默认
//! 行为）→ rAF 节流（最多每帧处理一次）。捕获阶段监听保证终端区也能收到
//! 指针移动：xterm.js 在终端元素上处理鼠标事件时可能 `stopPropagation()`，
//! 冒泡阶段监听会被阻断，捕获阶段不受影响。触发后激活态保持——继续晃动
//! 刷新 1200ms 计时，
//! 停止晃动 1200ms 后经 200ms CSS opacity 过渡淡出（元素常驻 DOM，仅切
//! 类，不做 display 切换，避免布局抖动）。组件卸载移除监听与 rAF、清空
//! 定时器。
//!
//! 开关（`tk-cursor-highlight`，见 cursorHighlightSettings.ts）：关闭时
//! 不挂监听——effect 以 `enabled` 为依赖，关闭即移除监听/取消在途 rAF/
//! 立即隐藏信标与提示，开启时重新挂载（选择"移除"而非"监听内短路"：
//! 关闭期间零事件处理开销，语义同样即时）。
//!
//! 首次提示：首次触发时显示跟随信标的小浮层「连续晃动鼠标可高亮指针位置」
//! （信标下方偏移，浅/深主题随 token），自动 4s 消失；
//! `localStorage["tk-cursor-hint-v1"]` 保证只显示一次，提示同样受开关控制。
//! 不使用原生 alert（design-spec 术语纪律）。

import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  markCursorHintSeen,
  readCursorHintSeen,
  useCursorHighlightSettings,
} from './cursorHighlightSettings'

/** 晃动判定窗口（ms，design F4）：反转计数与单段速度只在窗口内累计。 */
export const SHAKE_WINDOW_MS = 500

/** 窗口内水平方向反转次数下限（≥3 判定晃动，design F4）。 */
export const SHAKE_MIN_REVERSALS = 3

/** 单段位移速度下限（px/ms；严格大于才计入，design F4）。 */
export const SHAKE_MIN_SPEED_PX_PER_MS = 0.8

/** 单段位移幅度下限（px；严格大于才计入，design F4）。 */
export const SHAKE_MIN_AMPLITUDE_PX = 15

/** 样本重采样时间片（ms，design F4）：同一片只保留最新样本，帧率无关。 */
export const SHAKE_SAMPLE_MIN_INTERVAL_MS = 20

/** 样本缓冲上限（design F4：≤40 个；20ms 时间片下约 800ms，超出丢弃最旧）。 */
export const SHAKE_SAMPLE_BUFFER_MAX = 40

/** 信标圆环直径（px，design F4）。 */
export const BEACON_SIZE_PX = 44

/** 信标中心对齐光标的偏移（直径一半，translate3d(x-22, y-22, 0)）。 */
export const BEACON_CENTER_OFFSET_PX = BEACON_SIZE_PX / 2

/** 触发后停止晃动到淡出的等待（ms，design F4：1.2s）。 */
export const BEACON_HIDE_DELAY_MS = 1_200

/** 首次提示自动消失延时（ms，design F4：4s）。 */
export const HINT_VISIBLE_MS = 4_000

/** 提示浮层宽度（px）：信标下方水平居中（transform 用一半宽度偏移）。 */
export const HINT_WIDTH_PX = 220

/** 提示浮层相对信标中心的纵向偏移（px：信标半径 + 间距）。 */
export const HINT_OFFSET_Y_PX = 30

/** 指针样本（相对时钟一致即可，检测只用相对时间差）。 */
export interface ShakeSample {
  t: number
  x: number
  y: number
}

/**
 * pointermove 监听选项（design F4）：passive 不阻止默认行为；capture 保证
 * 终端元素 stopPropagation 时仍能收到。注册与移除共用同一对象；passive
 * 不参与 removeEventListener 的匹配，capture 必须一致。
 */
const POINTER_MOVE_LISTENER_OPTIONS: AddEventListenerOptions = {
  passive: true,
  capture: true,
}

/**
 * 追加样本并维持缓冲 ≤40 个（超出丢弃最旧）；按固定 20ms 时间片重采样。
 *
 * rAF 每帧最多一个样本，刷新率越高单帧位移越小（120/144Hz 下可能低于
 * 15px 幅度阈值）、缓冲覆盖时间越短。重采样把样本归入 `Math.floor(t/20)`
 * 时间桶：同一桶保留最新位置与时间（替换桶内最后一条，缓冲长度不增），
 * 跨桶才追加。这样 60–240Hz 均等效约 50Hz 采样，40×20ms=800ms 完整覆盖
 * 500ms 窗口。纯函数便于单测。
 *
 * 注：桶归属按样本时间戳的固定网格计算，而不是与上一条样本的滑动时间差
 * 比较——后者在替换后时间戳前移，会连续命中“间隔 <20ms”而把缓冲压缩成
 * 一条样本。
 */
export function pushShakeSample(
  buffer: readonly ShakeSample[],
  sample: ShakeSample,
): ShakeSample[] {
  const last = buffer[buffer.length - 1]
  if (
    last !== undefined &&
    Math.floor(last.t / SHAKE_SAMPLE_MIN_INTERVAL_MS) ===
      Math.floor(sample.t / SHAKE_SAMPLE_MIN_INTERVAL_MS)
  ) {
    return [...buffer.slice(0, -1), sample]
  }
  const next = [...buffer, sample]
  return next.length > SHAKE_SAMPLE_BUFFER_MAX
    ? next.slice(next.length - SHAKE_SAMPLE_BUFFER_MAX)
    : next
}

/**
 * 晃动判定（design F4；纯函数）。
 *
 * - 仅统计最新样本之前 500ms 窗口内的段（含窗口边界：样本 t 等于
 *   `最新.t - 500` 仍计入）；
 * - 反转 = 相邻位移段水平方向（dx 符号）变化次数，dx=0 的段不改变方向
 *   记忆；≥3 次为满足；
 * - 速度段 = 单段 `dist/dt > 0.8px/ms` 且 `dist > 15px`（dt≤0 的段跳过
 *   速度判定，避免除零/时钟回退误判）；
 * - 两个条件同时满足才判定晃动。
 */
export function detectShake(samples: readonly ShakeSample[]): boolean {
  if (samples.length < 2) return false
  const newest = samples[samples.length - 1]
  if (newest === undefined) return false
  const windowStart = newest.t - SHAKE_WINDOW_MS
  let start = 0
  while (start < samples.length && samples[start].t < windowStart) start += 1
  // 窗口内至少 2 个样本才有位移段。
  if (samples.length - start < 2) return false

  let reversals = 0
  let lastDirection = 0
  let hasFastSegment = false
  for (let index = start + 1; index < samples.length; index += 1) {
    const previous = samples[index - 1]
    const current = samples[index]
    if (previous === undefined || current === undefined) continue
    const dx = current.x - previous.x
    const dy = current.y - previous.y
    const dist = Math.hypot(dx, dy)
    const dt = current.t - previous.t
    if (dt > 0 && dist > SHAKE_MIN_AMPLITUDE_PX && dist / dt > SHAKE_MIN_SPEED_PX_PER_MS) {
      hasFastSegment = true
    }
    const direction = dx > 0 ? 1 : dx < 0 ? -1 : 0
    if (direction !== 0) {
      if (lastDirection !== 0 && direction !== lastDirection) reversals += 1
      lastDirection = direction
    }
  }
  return reversals >= SHAKE_MIN_REVERSALS && hasFastSegment
}

/** 从指针事件读取样本时间：优先事件时间戳，异常时回退单调时钟。 */
function sampleTimeOf(event: PointerEvent): number {
  const stamp = event.timeStamp
  return typeof stamp === 'number' && Number.isFinite(stamp) && stamp > 0
    ? stamp
    : performance.now()
}

export default function CursorBeacon() {
  const { t } = useTranslation()
  const enabled = useCursorHighlightSettings((state) => state.enabled)

  const ringRef = useRef<HTMLDivElement | null>(null)
  const hintRef = useRef<HTMLDivElement | null>(null)
  const [active, setActive] = useState(false)
  const [hintVisible, setHintVisible] = useState(false)

  // 处理状态置于 ref：监听器/rAF/定时器闭包读写，不随渲染重建。
  const samplesRef = useRef<ShakeSample[]>([])
  const pendingRef = useRef<ShakeSample | null>(null)
  const rafIdRef = useRef(0)
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // 开关即时生效：关闭即移除监听、取消在途 rAF、清空缓冲并立即隐藏信标
  // 与提示；开启时重新挂载。监听在 effect 闭包内创建，不随渲染刷新。
  useEffect(() => {
    if (!enabled) {
      samplesRef.current = []
      pendingRef.current = null
      if (rafIdRef.current !== 0) {
        window.cancelAnimationFrame(rafIdRef.current)
        rafIdRef.current = 0
      }
      if (hideTimerRef.current !== null) {
        clearTimeout(hideTimerRef.current)
        hideTimerRef.current = null
      }
      if (hintTimerRef.current !== null) {
        clearTimeout(hintTimerRef.current)
        hintTimerRef.current = null
      }
      setActive(false)
      setHintVisible(false)
      return
    }

    /** rAF 回调（每帧至多一次）：跟随光标 + 晃动判定 + 计时刷新。 */
    const processFrame = (): void => {
      rafIdRef.current = 0
      const pending = pendingRef.current
      if (pending === null) return
      pendingRef.current = null
      // 跟随光标（design F4：translate3d(x-22, y-22, 0)；提示在信标下方
      // 水平居中）。直接写 transform，绕过 React 渲染路径。
      const ring = ringRef.current
      if (ring !== null) {
        ring.style.transform = `translate3d(${pending.x - BEACON_CENTER_OFFSET_PX}px, ${pending.y - BEACON_CENTER_OFFSET_PX}px, 0)`
      }
      const hint = hintRef.current
      if (hint !== null) {
        hint.style.transform = `translate3d(${pending.x - HINT_WIDTH_PX / 2}px, ${pending.y + HINT_OFFSET_Y_PX}px, 0)`
      }
      samplesRef.current = pushShakeSample(samplesRef.current, pending)
      if (!detectShake(samplesRef.current)) return
      // 触发：激活态保持，持续晃动刷新 1200ms 计时。
      setActive(true)
      if (hideTimerRef.current !== null) clearTimeout(hideTimerRef.current)
      hideTimerRef.current = setTimeout(() => {
        hideTimerRef.current = null
        setActive(false)
      }, BEACON_HIDE_DELAY_MS)
      // 首次触发轻提示（只显示一次；提示同样受开关控制）。
      if (!readCursorHintSeen()) {
        markCursorHintSeen()
        setHintVisible(true)
        if (hintTimerRef.current !== null) clearTimeout(hintTimerRef.current)
        hintTimerRef.current = setTimeout(() => {
          hintTimerRef.current = null
          setHintVisible(false)
        }, HINT_VISIBLE_MS)
      }
    }

    const onPointerMove = (event: PointerEvent): void => {
      pendingRef.current = {
        t: sampleTimeOf(event),
        x: event.clientX,
        y: event.clientY,
      }
      if (rafIdRef.current === 0) {
        rafIdRef.current = window.requestAnimationFrame(processFrame)
      }
    }

    window.addEventListener('pointermove', onPointerMove, POINTER_MOVE_LISTENER_OPTIONS)
    return () => {
      // 与注册共用同一选项对象（capture 参与匹配，passive 不参与）。
      window.removeEventListener('pointermove', onPointerMove, POINTER_MOVE_LISTENER_OPTIONS)
      if (rafIdRef.current !== 0) {
        window.cancelAnimationFrame(rafIdRef.current)
        rafIdRef.current = 0
      }
      pendingRef.current = null
    }
  }, [enabled])

  // 卸载清理：淡出/提示定时器不随 effect 重挂，卸载时统一清空。
  useEffect(
    () => () => {
      if (hideTimerRef.current !== null) clearTimeout(hideTimerRef.current)
      if (hintTimerRef.current !== null) clearTimeout(hintTimerRef.current)
    },
    [],
  )

  return (
    // 纯视觉浮层：不承载任何交互语义，对辅助技术完全隐藏（design F4）。
    <div className="cursor-beacon-layer" aria-hidden="true" data-testid="cursor-beacon">
      <div
        ref={ringRef}
        className={`cursor-beacon-ring${active ? ' is-active' : ''}`}
        data-testid="cursor-beacon-ring"
      />
      <div
        ref={hintRef}
        className={`cursor-beacon-hint${hintVisible ? ' is-visible' : ''}`}
        data-testid="cursor-beacon-hint"
      >
        {t('cursorBeacon.hint')}
      </div>
    </div>
  )
}
