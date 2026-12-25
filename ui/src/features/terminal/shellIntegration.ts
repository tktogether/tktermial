//! M3 B6（M3b-3）被动 Shell 集成（OSC 133）解析器与纯内存命令块环缓冲。
//!
//! 约束：
//! - 默认零侵入：仅通过 xterm 6.0.0 原生 `term.parser.registerOscHandler(133, ...)`
//!   被动识别 `A` / `B` / `C` / `D;<exitCode>`，绝不自动修改远端启动文件；
//! - `alt buffer` 守卫：`term.buffer.active.type !== 'normal'` 时消费序列但不注册 marker；
//! - 回调内超长 payload（`> 4096` 字符）立即丢弃返回 `true`；
//! - 纯内存环缓冲上限 200 块/会话，FIFO 淘汰与清理时必调 `marker.dispose()`；
//! - 绝不保存 `C..D` 输出全文；对密码提示行隐去命令摘要（`summaryRedacted`）；
//! - 永不落盘、永不同步、锁屏/断连/关闭即清。

import { create } from 'zustand'

export const MAX_COMMAND_BLOCKS = 200
export const MAX_OSC_PAYLOAD_CHARS = 4096
export const MAX_SUMMARY_CHARS = 256

export type ShellBlockPhase = 'prompt' | 'editing' | 'running' | 'finished'

export interface OscMarkerLike {
  readonly line: number
  dispose(): void
}

export interface BufferLineLike {
  translateToString(trimRight?: boolean): string
}

export interface TerminalLikeForShell {
  readonly buffer: {
    readonly active: {
      readonly type: string
      readonly baseY: number
      readonly cursorY: number
      getLine(index: number): BufferLineLike | undefined
    }
  }
  readonly parser: {
    registerOscHandler(ident: number, callback: (data: string) => boolean): { dispose(): void }
  }
  registerMarker(cursorYOffset?: number): OscMarkerLike | undefined
}

export interface CommandBlockEntry {
  readonly id: number
  readonly summary: string
  readonly summaryRedacted: boolean
  readonly exitCode: number | null
  readonly startedAt: number | null
  readonly finishedAt: number | null
  readonly durationMs: number | null
  readonly phase: ShellBlockPhase
  readonly promptMarker: OscMarkerLike | null
  readonly outputMarker: OscMarkerLike | null
}

/** 供 UI 渲染的只读快照（不含 marker 句柄泄露，跳转经控制器或 line）。 */
export interface CommandBlockSnapshot {
  readonly id: number
  readonly summary: string
  readonly summaryRedacted: boolean
  readonly exitCode: number | null
  readonly startedAt: number | null
  readonly finishedAt: number | null
  readonly durationMs: number | null
  readonly phase: ShellBlockPhase
  readonly line: number | null
}

export type ShellSnippetKind = 'bash' | 'zsh' | 'fish' | 'powershell'

export interface ShellIntegrationSnippet {
  readonly id: ShellSnippetKind
  readonly label: string
  readonly code: string
}

/** 四套只读可复制的被动 OSC 133 集成片段（绝不自动写入远端文件）。 */
export const SHELL_INTEGRATION_SNIPPETS: readonly ShellIntegrationSnippet[] = [
  {
    id: 'bash',
    label: 'Bash',
    code: [
      '# TKtermial Shell Integration (OSC 133) — 手动添加到 ~/.bashrc',
      '__tk_osc133_preexec() {',
      '  if [ -n "$__tk_osc133_in_cmd" ]; then return; fi',
      '  __tk_osc133_in_cmd=1',
      '  printf "\\033]133;C\\007"',
      '}',
      '__tk_osc133_precmd() {',
      '  local ec=$?',
      '  if [ -n "$__tk_osc133_started" ]; then',
      '    printf "\\033]133;D;%s\\007" "$ec"',
      '  fi',
      '  __tk_osc133_started=1',
      '  unset __tk_osc133_in_cmd',
      '  printf "\\033]133;A\\007"',
      '  PS1="\\${PS1}\\[\\033]133;B\\007\\]"',
      '}',
      'trap "__tk_osc133_preexec" DEBUG',
      'PROMPT_COMMAND="__tk_osc133_precmd${PROMPT_COMMAND:+;$PROMPT_COMMAND}"',
    ].join('\n'),
  },
  {
    id: 'zsh',
    label: 'Zsh',
    code: [
      '# TKtermial Shell Integration (OSC 133) — 手动添加到 ~/.zshrc',
      '__tk_osc133_precmd() {',
      '  local ec=$?',
      '  if [[ -n "$__tk_osc133_started" ]]; then',
      '    printf "\\033]133;D;%s\\007" "$ec"',
      '  fi',
      '  __tk_osc133_started=1',
      '  printf "\\033]133;A\\007"',
      '}',
      '__tk_osc133_preexec() {',
      '  printf "\\033]133;C\\007"',
      '}',
      'autoload -Uz add-zsh-hook',
      'add-zsh-hook precmd __tk_osc133_precmd',
      'add-zsh-hook preexec __tk_osc133_preexec',
      'PS1="${PS1}%{\\033]133;B\\007%}"',
    ].join('\n'),
  },
  {
    id: 'fish',
    label: 'Fish',
    code: [
      '# TKtermial Shell Integration (OSC 133) — 手动添加到 ~/.config/fish/config.fish',
      'function __tk_osc133_prompt --on-event fish_prompt',
      '  set -l ec $status',
      '  if set -q __tk_osc133_started',
      '    printf "\\033]133;D;%s\\007" "$ec"',
      '  end',
      '  set -g __tk_osc133_started 1',
      '  printf "\\033]133;A\\007"',
      'end',
      'function __tk_osc133_preexec --on-event fish_preexec',
      '  printf "\\033]133;C\\007"',
      'end',
      'function __tk_osc133_postexec --on-event fish_postexec',
      '  printf "\\033]133;B\\007"',
      'end',
    ].join('\n'),
  },
  {
    id: 'powershell',
    label: 'PowerShell',
    code: [
      '# TKtermial Shell Integration (OSC 133) — 手动添加到 $PROFILE',
      '$global:__tkOsc133Started = $false',
      'function prompt {',
      '  $ec = if ($?) { 0 } elseif ($LASTEXITCODE -is [int]) { $LASTEXITCODE } else { 1 }',
      '  $esc = [char]27',
      '  $bel = [char]7',
      '  if ($global:__tkOsc133Started) {',
      '    Write-Host -NoNewline "$esc]133;D;$ec$bel"',
      '  }',
      '  $global:__tkOsc133Started = $true',
      '  Write-Host -NoNewline "$esc]133;A$bel"',
      '  $p = "PS $($executionContext.SessionState.Path.CurrentLocation)> "',
      '  return "$p$esc]133;B$bel"',
      '}',
    ].join('\n'),
  },
]

export type ParsedOsc133 =
  | { readonly kind: 'A' }
  | { readonly kind: 'B' }
  | { readonly kind: 'C' }
  | { readonly kind: 'D'; readonly exitCode: number | null }

/** 是否为禁止出现在摘要中的控制符 / Bidi 覆写 / 零宽字符。 */
function isForbiddenSummaryCodePoint(cp: number): boolean {
  if (cp <= 0x1f || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f)) return true
  if (
    cp === 0x200b ||
    cp === 0x200c ||
    cp === 0x200d ||
    cp === 0x200e ||
    cp === 0x200f ||
    cp === 0xfeff ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2066 && cp <= 0x2069)
  ) {
    return true
  }
  return false
}

const PASSWORD_PROMPT_RE = /(password|passphrase|密码|口令)[^\r\n:：]{0,32}[:：]/i

/** 检测命令行是否疑似包含密码/口令提示（命中则脱敏置空）。 */
export function isPasswordPromptLine(raw: string): boolean {
  return PASSWORD_PROMPT_RE.test(raw)
}

/** 清洗命令摘要并按 Unicode codepoint 截断至 `MAX_SUMMARY_CHARS`。 */
export function sanitizeCommandSummary(raw: string): {
  summary: string
  summaryRedacted: boolean
} {
  if (raw.length === 0) return { summary: '', summaryRedacted: false }
  if (isPasswordPromptLine(raw)) {
    return { summary: '', summaryRedacted: true }
  }
  let cleaned = ''
  for (const ch of raw) {
    const cp = ch.codePointAt(0)
    if (cp === undefined || isForbiddenSummaryCodePoint(cp)) continue
    cleaned += ch
  }
  const collapsed = cleaned.replace(/\s+/g, ' ').trim()
  if (collapsed.length === 0) return { summary: '', summaryRedacted: false }
  const cps = Array.from(collapsed)
  if (cps.length > MAX_SUMMARY_CHARS) {
    return {
      summary: cps.slice(0, MAX_SUMMARY_CHARS).join(''),
      summaryRedacted: false,
    }
  }
  return { summary: collapsed, summaryRedacted: false }
}

/** 解析 OSC 133 payload；超长 `>4096` 或未知子指令返回 `null`。 */
export function parseOsc133Payload(raw: string): ParsedOsc133 | null {
  if (raw.length === 0 || raw.length > MAX_OSC_PAYLOAD_CHARS) return null
  const parts = raw.split(';')
  const cmd = parts[0]
  if (cmd === 'A') return { kind: 'A' }
  if (cmd === 'B') return { kind: 'B' }
  if (cmd === 'C') return { kind: 'C' }
  if (cmd === 'D') {
    const rawCode = parts[1]
    if (rawCode === undefined || rawCode.length === 0) {
      return { kind: 'D', exitCode: null }
    }
    if (!/^-?\d+$/.test(rawCode)) {
      return { kind: 'D', exitCode: null }
    }
    const parsed = Number(rawCode)
    if (!Number.isSafeInteger(parsed)) {
      return { kind: 'D', exitCode: null }
    }
    if ((parsed >= -128 && parsed <= 255) || (parsed >= 0 && parsed <= 65535)) {
      return { kind: 'D', exitCode: parsed }
    }
    return { kind: 'D', exitCode: null }
  }
  return null
}

function disposeMarker(marker: OscMarkerLike | null): void {
  if (marker === null) return
  try {
    marker.dispose()
  } catch {
    // xterm 已销毁或桩实现异常时安全忽略。
  }
}

function disposeBlockMarkers(block: CommandBlockEntry): void {
  disposeMarker(block.promptMarker)
  if (block.outputMarker !== block.promptMarker) {
    disposeMarker(block.outputMarker)
  }
}

function toSnapshot(block: CommandBlockEntry): CommandBlockSnapshot {
  const line = block.promptMarker?.line ?? block.outputMarker?.line ?? null
  return {
    id: block.id,
    summary: block.summary,
    summaryRedacted: block.summaryRedacted,
    exitCode: block.exitCode,
    startedAt: block.startedAt,
    finishedAt: block.finishedAt,
    durationMs: block.durationMs,
    phase: block.phase,
    line: line !== null && line >= 0 ? line : null,
  }
}

export interface ShellIntegrationOptions {
  readonly now?: () => number
  readonly onChange?: (blocks: readonly CommandBlockSnapshot[]) => void
}

/**
 * 绑定单个 xterm 实例的被动 `OSC 133` 控制器。
 * 所有命令块均仅驻留内存，绝不保存 `C..D` 输出全文。
 */
export class ShellIntegrationController {
  private readonly term: TerminalLikeForShell
  private readonly now: () => number
  private readonly onChange?: (blocks: readonly CommandBlockSnapshot[]) => void
  private readonly oscSub: { dispose(): void }
  private blocks: CommandBlockEntry[] = []
  private activeBlock: CommandBlockEntry | null = null
  private promptEndLine: number | null = null
  private nextId = 1
  private disposed = false
  private replaying = false

  constructor(term: TerminalLikeForShell, options: ShellIntegrationOptions = {}) {
    this.term = term
    this.now = options.now ?? (() => Date.now())
    this.onChange = options.onChange
    this.oscSub = term.parser.registerOscHandler(133, (data) => this.handleOsc133(data))
  }

  getBlocks(): readonly CommandBlockSnapshot[] {
    return this.blocks.map(toSnapshot)
  }

  getLatestExitCode(): number | null {
    for (let i = this.blocks.length - 1; i >= 0; i--) {
      if (this.blocks[i].exitCode !== null) {
        return this.blocks[i].exitCode
      }
    }
    return null
  }

  getBlockLine(id: number): number | null {
    const found = this.blocks.find((b) => b.id === id)
    if (!found) return null
    const line = found.promptMarker?.line ?? found.outputMarker?.line ?? null
    return line !== null && line >= 0 ? line : null
  }

  getAdjacentBlockId(currentBlockId: number | null, direction: 'prev' | 'next'): number | null {
    if (this.blocks.length === 0) return null
    if (currentBlockId === null) {
      return direction === 'prev'
        ? this.blocks[this.blocks.length - 1].id
        : this.blocks[0].id
    }
    const idx = this.blocks.findIndex((b) => b.id === currentBlockId)
    if (idx === -1) {
      return direction === 'prev'
        ? this.blocks[this.blocks.length - 1].id
        : this.blocks[0].id
    }
    const target =
      direction === 'prev'
        ? Math.max(0, idx - 1)
        : Math.min(this.blocks.length - 1, idx + 1)
    return this.blocks[target].id
  }

  /** 回放历史期间置 true，忽略全部 OSC 133，绝不产生假命令块。 */
  setReplaying(flag: boolean): void {
    this.replaying = flag
  }

  /** 清空全部命令块并释放所有 marker。 */
  clear(): void {
    if (this.activeBlock !== null) {
      disposeBlockMarkers(this.activeBlock)
      this.activeBlock = null
    }
    for (const block of this.blocks) {
      disposeBlockMarkers(block)
    }
    this.blocks = []
    this.promptEndLine = null
    this.emitChange()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.clear()
    try {
      this.oscSub.dispose()
    } catch {
      // 安全忽略已销毁实例的异常。
    }
  }

  private safeRegisterMarker(): OscMarkerLike | null {
    if (this.term.buffer.active.type !== 'normal') return null
    try {
      return this.term.registerMarker(0) ?? null
    } catch {
      return null
    }
  }

  private pushFinishedBlock(block: CommandBlockEntry): void {
    this.blocks.push(block)
    while (this.blocks.length > MAX_COMMAND_BLOCKS) {
      const evicted = this.blocks.shift()
      if (evicted !== undefined) {
        disposeBlockMarkers(evicted)
      }
    }
  }

  private readCommandLine(startLine: number | null, endLine: number): string {
    const active = this.term.buffer.active
    const from = startLine !== null && startLine >= 0 ? Math.min(startLine, endLine) : endLine
    const lineCount = Math.min(4, endLine - from + 1)
    const chunks: string[] = []
    for (let i = 0; i < lineCount; i++) {
      const line = active.getLine(from + i)
      if (line !== undefined) {
        const text = line.translateToString(true)
        if (text.length > 0) chunks.push(text)
      }
    }
    return chunks.join(' ')
  }

  private emitChange(): void {
    this.onChange?.(this.getBlocks())
  }

  private handleOsc133(data: string): boolean {
    if (this.disposed || this.replaying) return true
    if (data.length > MAX_OSC_PAYLOAD_CHARS) return true
    // C-5：alt buffer（vim/tmux/less 等）守卫，消费序列但不注册 marker 或记录块。
    if (this.term.buffer.active.type !== 'normal') return true

    const parsed = parseOsc133Payload(data)
    if (parsed === null) return true

    const currentAbsLine = this.term.buffer.active.baseY + this.term.buffer.active.cursorY

    if (parsed.kind === 'A') {
      // 若上一块仍在运行中，先收尾（exitCode: null）。
      if (this.activeBlock !== null && this.activeBlock.phase === 'running') {
        const finishedAt = this.now()
        const durationMs =
          this.activeBlock.startedAt !== null
            ? Math.max(0, finishedAt - this.activeBlock.startedAt)
            : null
        this.pushFinishedBlock({
          ...this.activeBlock,
          phase: 'finished',
          exitCode: null,
          finishedAt,
          durationMs,
        })
        // F-4：无 D 中断收尾的运行块立即通知订阅方。
        this.emitChange()
      } else if (this.activeBlock !== null) {
        disposeBlockMarkers(this.activeBlock)
      }
      this.activeBlock = {
        id: this.nextId++,
        summary: '',
        summaryRedacted: false,
        exitCode: null,
        startedAt: null,
        finishedAt: null,
        durationMs: null,
        phase: 'prompt',
        promptMarker: this.safeRegisterMarker(),
        outputMarker: null,
      }
      this.promptEndLine = null
      return true
    }

    if (parsed.kind === 'B') {
      if (this.activeBlock === null) {
        this.activeBlock = {
          id: this.nextId++,
          summary: '',
          summaryRedacted: false,
          exitCode: null,
          startedAt: null,
          finishedAt: null,
          durationMs: null,
          phase: 'editing',
          promptMarker: this.safeRegisterMarker(),
          outputMarker: null,
        }
      } else {
        this.activeBlock = {
          ...this.activeBlock,
          phase: 'editing',
        }
      }
      this.promptEndLine = currentAbsLine
      return true
    }

    if (parsed.kind === 'C') {
      const rawCmd = this.readCommandLine(this.promptEndLine, currentAbsLine)
      const { summary, summaryRedacted } = sanitizeCommandSummary(rawCmd)
      const startedAt = this.now()
      const outputMarker = this.safeRegisterMarker()
      if (this.activeBlock === null) {
        this.activeBlock = {
          id: this.nextId++,
          summary,
          summaryRedacted,
          exitCode: null,
          startedAt,
          finishedAt: null,
          durationMs: null,
          phase: 'running',
          promptMarker: outputMarker,
          outputMarker,
        }
      } else {
        if (
          this.activeBlock.outputMarker !== null &&
          this.activeBlock.outputMarker !== this.activeBlock.promptMarker
        ) {
          disposeMarker(this.activeBlock.outputMarker)
        }
        this.activeBlock = {
          ...this.activeBlock,
          summary,
          summaryRedacted,
          startedAt,
          phase: 'running',
          outputMarker,
        }
      }
      this.promptEndLine = null
      return true
    }

    // D 或 D;<exitCode>
    if (this.activeBlock === null) {
      // 无 A 直接来 D：安全记录一次仅含退出码的块，绝不崩溃。
      const finishedAt = this.now()
      this.pushFinishedBlock({
        id: this.nextId++,
        summary: '',
        summaryRedacted: false,
        exitCode: parsed.exitCode,
        startedAt: null,
        finishedAt,
        durationMs: null,
        phase: 'finished',
        promptMarker: null,
        outputMarker: null,
      })
      this.emitChange()
      return true
    }

    const finishedAt = this.now()
    const durationMs =
      this.activeBlock.startedAt !== null
        ? Math.max(0, finishedAt - this.activeBlock.startedAt)
        : null
    const finished: CommandBlockEntry = {
      ...this.activeBlock,
      exitCode: parsed.exitCode,
      finishedAt,
      durationMs,
      phase: 'finished',
    }
    this.activeBlock = null
    this.promptEndLine = null
    this.pushFinishedBlock(finished)
    this.emitChange()
    return true
  }
}

export interface CommandBlocksStoreState {
  /** 按会话 id（字符串）保存纯内存命令块快照。 */
  readonly blocksBySession: Record<string, readonly CommandBlockSnapshot[]>
  /** 注册控制器清理回调（锁屏瞬间可立即释放全部 xterm marker）。 */
  readonly clearCallbacks: Record<string, () => void>
  setBlocks: (sessionId: string, blocks: readonly CommandBlockSnapshot[]) => void
  registerClearCallback: (sessionId: string, cb: () => void) => () => void
  clearSession: (sessionId: string) => void
  clearAll: () => void
}

/** 纯内存命令块 zustand store（零持久化、锁屏/断连/关闭即清）。 */
export const useCommandBlocksStore = create<CommandBlocksStoreState>((set, get) => ({
  blocksBySession: {},
  clearCallbacks: {},

  setBlocks: (sessionId, blocks) => {
    set((state) => ({
      blocksBySession: {
        ...state.blocksBySession,
        [sessionId]: blocks,
      },
    }))
  },

  registerClearCallback: (sessionId, cb) => {
    set((state) => ({
      clearCallbacks: {
        ...state.clearCallbacks,
        [sessionId]: cb,
      },
    }))
    return () => {
      set((state) => {
        if (state.clearCallbacks[sessionId] !== cb) return state
        const next = { ...state.clearCallbacks }
        delete next[sessionId]
        return { clearCallbacks: next }
      })
    }
  },

  clearSession: (sessionId) => {
    const cb = get().clearCallbacks[sessionId]
    if (cb !== undefined) {
      cb()
    }
    set((state) => {
      if (!(sessionId in state.blocksBySession)) return state
      const next = { ...state.blocksBySession }
      delete next[sessionId]
      return { blocksBySession: next }
    })
  },

  clearAll: () => {
    const callbacks = Object.values(get().clearCallbacks)
    for (const cb of callbacks) {
      cb()
    }
    set({ blocksBySession: {} })
  },
}))
