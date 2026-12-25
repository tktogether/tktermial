import { describe, expect, it, vi } from 'vitest'
import {
  MAX_CSI_BYTES,
  MAX_RESTORE_BYTES,
  MAX_RESTORE_LINES,
  MAX_STRING_SEQ_BYTES,
  RESTORE_SEPARATOR_LINE,
  sanitizeRestoreAnsi,
  serializeNormalBuffer,
  type BufferCellLike,
  type BufferLike,
  type BufferLineLike,
  type TerminalLikeForSerialize,
} from '../terminalSerializer'

interface MockCellInit {
  chars?: string
  width?: number
  bold?: number
  italic?: number
  dim?: number
  underline?: number
  blink?: number
  inverse?: number
  invisible?: number
  strikethrough?: number
  overline?: number
  fgMode?: 'default' | 'palette' | 'rgb'
  fgColor?: number
  bgMode?: 'default' | 'palette' | 'rgb'
  bgColor?: number
}

function makeCell(init: MockCellInit = {}): BufferCellLike {
  const fgMode = init.fgMode ?? 'default'
  const bgMode = init.bgMode ?? 'default'
  const hasStyle =
    (init.bold ?? 0) !== 0 ||
    (init.italic ?? 0) !== 0 ||
    (init.dim ?? 0) !== 0 ||
    (init.underline ?? 0) !== 0 ||
    (init.blink ?? 0) !== 0 ||
    (init.inverse ?? 0) !== 0 ||
    (init.invisible ?? 0) !== 0 ||
    (init.strikethrough ?? 0) !== 0 ||
    (init.overline ?? 0) !== 0
  const attrDefault = !hasStyle && fgMode === 'default' && bgMode === 'default'
  return {
    getWidth: () => init.width ?? 1,
    getChars: () => init.chars ?? ' ',
    getCode: () => {
      const ch = init.chars ?? ''
      return ch.length > 0 ? (ch.codePointAt(0) ?? 0) : 0
    },
    getFgColorMode: () => (fgMode === 'default' ? 0 : fgMode === 'palette' ? 1 : 2),
    getBgColorMode: () => (bgMode === 'default' ? 0 : bgMode === 'palette' ? 1 : 2),
    getFgColor: () => init.fgColor ?? 0,
    getBgColor: () => init.bgColor ?? 0,
    isBold: () => init.bold ?? 0,
    isItalic: () => init.italic ?? 0,
    isDim: () => init.dim ?? 0,
    isUnderline: () => init.underline ?? 0,
    isBlink: () => init.blink ?? 0,
    isInverse: () => init.inverse ?? 0,
    isInvisible: () => init.invisible ?? 0,
    isStrikethrough: () => init.strikethrough ?? 0,
    isOverline: () => init.overline ?? 0,
    isFgRGB: () => fgMode === 'rgb',
    isBgRGB: () => bgMode === 'rgb',
    isFgPalette: () => fgMode === 'palette',
    isBgPalette: () => bgMode === 'palette',
    isFgDefault: () => fgMode === 'default',
    isBgDefault: () => bgMode === 'default',
    isAttributeDefault: () => attrDefault,
  }
}

function makeLine(cells: MockCellInit[], isWrapped = false): BufferLineLike {
  const built = cells.map((c) => makeCell(c))
  return {
    isWrapped,
    length: built.length,
    getCell: (x) => built[x],
  }
}

function textLine(text: string, isWrapped = false, style: Partial<MockCellInit> = {}): BufferLineLike {
  const cells: MockCellInit[] = []
  for (const ch of text) {
    cells.push({ chars: ch, width: 1, ...style })
  }
  return makeLine(cells, isWrapped)
}

function makeBuffer(
  lines: BufferLineLike[],
  opts: { type?: 'normal' | 'alternate'; baseY?: number; viewportY?: number } = {},
): BufferLike {
  return {
    type: opts.type ?? 'normal',
    length: lines.length,
    baseY: opts.baseY ?? 0,
    viewportY: opts.viewportY ?? 0,
    getLine: (y) => lines[y],
    getNullCell: () => makeCell(),
  }
}

function makeTerm(
  normal: BufferLike,
  opts: { cols?: number; rows?: number; alternate?: BufferLike; active?: 'normal' | 'alternate' } = {},
): TerminalLikeForSerialize {
  const alt = opts.alternate ?? makeBuffer([textLine('ALT_VIM_SCREEN')], { type: 'alternate' })
  return {
    cols: opts.cols ?? 80,
    rows: opts.rows ?? 24,
    buffer: {
      normal,
      alternate: alt,
      active: (opts.active ?? 'normal') === 'alternate' ? alt : normal,
    },
  }
}

describe('terminalSerializer.serializeNormalBuffer', () => {
  it('恒只读 buffer.normal（即使 active === alternate）', () => {
    const normal = makeBuffer([textLine('shell-history')])
    const alternate = makeBuffer([textLine('vim-tui-screen')], { type: 'alternate' })
    const getAltLineSpy = vi.spyOn(alternate, 'getLine')
    const term = makeTerm(normal, { alternate, active: 'alternate' })

    const res = serializeNormalBuffer(term)
    expect(res).not.toBeNull()
    expect(res?.contentAnsi).toContain('shell-history')
    expect(res?.contentAnsi).not.toContain('vim-tui-screen')
    expect(getAltLineSpy).not.toHaveBeenCalled()
    expect(RESTORE_SEPARATOR_LINE).toBe('── 会话已重新连接，以下为新输出 ──')
  })

  it('9 个样式方法返回 number (0/1) 时按 !== 0 转换并保留 default/256/RGB 颜色且末尾闭合 ESC[0m', () => {
    const styleLine = makeLine([
      {
        chars: 'A',
        bold: 1,
        dim: 1,
        italic: 1,
        underline: 1,
        blink: 1,
        inverse: 1,
        invisible: 1,
        strikethrough: 1,
        overline: 1,
        fgMode: 'rgb',
        fgColor: 0xff8040,
        bgMode: 'palette',
        bgColor: 208,
      },
      { chars: 'B', fgMode: 'palette', fgColor: 1, bgMode: 'palette', bgColor: 4 },
      { chars: 'C', fgMode: 'palette', fgColor: 9, bgMode: 'palette', bgColor: 12 },
      { chars: 'D', fgMode: 'default', bgMode: 'default' },
      { chars: 'E', fgMode: 'palette', fgColor: 200, bgMode: 'rgb', bgColor: 0x010203 },
    ])
    const res = serializeNormalBuffer(makeTerm(makeBuffer([styleLine])))
    expect(res).not.toBeNull()
    const out = res!.contentAnsi
    expect(out).toContain('\x1b[1;2;3;4;5;7;8;9;53;38;2;255;128;64;48;5;208mA')
    expect(out).toContain('31;44mB')
    expect(out).toContain('91;104mC')
    expect(out).toContain('\x1b[0mD')
    expect(out).toContain('38;5;200;48;2;1;2;3mE\x1b[0m')
  })

  it('CJK 全角跳过 width === 0 占位尾列，isWrapped 软折行不插入多余 \\r\\n', () => {
    const line1 = makeLine([
      { chars: '服', width: 2 },
      { chars: '', width: 0 },
      { chars: '务', width: 2 },
      { chars: '', width: 0 },
    ])
    const line2 = makeLine(
      [
        { chars: '器', width: 2 },
        { chars: '', width: 0 },
        { chars: ' ', width: 1 },
        { chars: ' ', width: 1 },
      ],
      true,
    )
    const line3 = textLine('第二行', false)
    const res = serializeNormalBuffer(makeTerm(makeBuffer([line1, line2, line3])))
    expect(res).not.toBeNull()
    expect(res!.contentAnsi).toBe('服务器\r\n第二行')
    expect(res!.lineCount).toBe(2)
  })

  it('全空白 buffer 返回 null，尾部纯空白行裁剪，正确计算 scrollOffsetFromBottom', () => {
    const blank = makeBuffer([textLine('   '), textLine('')])
    expect(serializeNormalBuffer(makeTerm(blank))).toBeNull()

    const withTrailingBlank = makeBuffer(
      [textLine('keep-me'), textLine('   '), textLine('')],
      { baseY: 120, viewportY: 85 },
    )
    const res = serializeNormalBuffer(makeTerm(withTrailingBlank, { cols: 100, rows: 30 }))
    expect(res).not.toBeNull()
    expect(res!.contentAnsi).toBe('keep-me')
    expect(res!.lineCount).toBe(1)
    expect(res!.cols).toBe(100)
    expect(res!.rows).toBe(30)
    expect(res!.scrollOffsetFromBottom).toBe(35)
    expect(res!.truncated).toBe(false)
  })

  it('超过 2000 行或 512 KiB 时从头部按完整逻辑行裁剪并置 truncated: true', () => {
    const manyLines: BufferLineLike[] = []
    for (let i = 0; i < MAX_RESTORE_LINES + 50; i++) {
      manyLines.push(textLine(`L${i}`))
    }
    const resLines = serializeNormalBuffer(makeTerm(makeBuffer(manyLines), { cols: 120, rows: 30 }))
    expect(resLines).not.toBeNull()
    expect(resLines!.truncated).toBe(true)
    expect(resLines!.lineCount).toBe(MAX_RESTORE_LINES)
    expect(resLines!.contentAnsi.startsWith('L50\r\n')).toBe(true)
    expect(resLines!.contentAnsi.endsWith(`L${MAX_RESTORE_LINES + 49}`)).toBe(true)

    // 5500 行 * 100 字节 UTF-8 ≈ 550 KiB > 512 KiB
    const bigLines: BufferLineLike[] = []
    const chunk = '服'.repeat(33) // 99 bytes UTF-8
    for (let i = 0; i < 5500; i++) {
      const cells: MockCellInit[] = []
      for (const ch of chunk) {
        cells.push({ chars: ch, width: 2 }, { chars: '', width: 0 })
      }
      bigLines.push(makeLine(cells))
    }
    const resBytes = serializeNormalBuffer(makeTerm(makeBuffer(bigLines), { cols: 120, rows: 30 }))
    expect(resBytes).not.toBeNull()
    expect(resBytes!.truncated).toBe(true)
    expect(new TextEncoder().encode(resBytes!.contentAnsi).byteLength).toBeLessThanOrEqual(
      MAX_RESTORE_BYTES,
    )
    expect(resBytes!.contentAnsi.includes('\uFFFD')).toBe(false)
  })

  it('单超长含 SGR 的逻辑行超过 512 KiB 时不切断转义序列与 UTF-8 字符', () => {
    const cells: MockCellInit[] = []
    for (let i = 0; i < 180_000; i++) {
      cells.push({
        chars: '服',
        width: 2,
        fgMode: 'palette',
        fgColor: i % 2 === 0 ? 1 : 2,
      })
    }
    const res = serializeNormalBuffer(makeTerm(makeBuffer([makeLine(cells)]), { cols: 200_000, rows: 24 }))
    expect(res).not.toBeNull()
    expect(res!.truncated).toBe(true)
    expect(new TextEncoder().encode(res!.contentAnsi).byteLength).toBeLessThanOrEqual(
      MAX_RESTORE_BYTES,
    )
    expect(res!.contentAnsi.includes('\uFFFD')).toBe(false)
    // 不应以残缺的 ";2m" 或孤立 ESC 结尾/开头
    expect(res!.contentAnsi.startsWith(';')).toBe(false)
  })

  it('M-2: 过滤孤立 UTF-16 代理项（0xD800..=0xDFFF），保留合法 emoji 代理对', () => {
    const line = makeLine([
      { chars: 'A', width: 1 },
      { chars: '\uD800', width: 1 },
      { chars: 'B', width: 1 },
      { chars: '\uDFFF', width: 1 },
      { chars: '😀', width: 2 },
      { chars: '', width: 0 },
      { chars: 'C', width: 1 },
    ])
    const res = serializeNormalBuffer(makeTerm(makeBuffer([line])))
    expect(res).not.toBeNull()
    expect(res!.contentAnsi).toBe('AB😀C')
  })
})

describe('terminalSerializer.sanitizeRestoreAnsi（与 Rust 共用对抗向量）', () => {
  it('保留 39B 合法组合 RGB SGR，丢弃 >64B 或 >16 参数与非法子指令 SGR', () => {
    const valid = '\x1b[1;3;4;38;2;255;255;255;48;2;255;255;255mHello\x1b[0m'
    expect('1;3;4;38;2;255;255;255;48;2;255;255;255'.length).toBe(39)
    expect(sanitizeRestoreAnsi(valid)).toBe(valid)

    const over64 = `\x1b[${'1;'.repeat(33)}1mOK`
    expect(sanitizeRestoreAnsi(over64)).toBe('OK')

    const over16 = '\x1b[1;1;1;1;1;1;1;1;1;1;1;1;1;1;1;1;1mOK'
    expect(sanitizeRestoreAnsi(over16)).toBe('OK')

    expect(sanitizeRestoreAnsi('\x1b[38;2;999;0;0mA\x1b[6mB\x1b[58;5;1mC')).toBe('ABC')
    expect(sanitizeRestoreAnsi('\x1b[38;5;208mhi\x1b[m')).toBe('\x1b[38;5;208mhi\x1b[m')
  })

  it('剥离全部对抗转义向量并完整保留 UTF-8 中文 "服"（0xE6 0x9C 0x8D）', () => {
    const vectors: Array<[string, string, string]> = [
      ['dsr_6n', 'a\x1b[6nb', 'ab'],
      ['dsr_5n', 'a\x1b[5nb', 'ab'],
      ['da1', 'a\x1b[cb', 'ab'],
      ['da2', 'a\x1b[>cb', 'ab'],
      ['da3', 'a\x1b[=cb', 'ab'],
      ['kitty_u', 'a\x1b[?ub', 'ab'],
      ['decid', 'a\x1bZb', 'ab'],
      ['ed_2j', 'a\x1b[2Jb', 'ab'],
      ['cup_h', 'a\x1b[Hb', 'ab'],
      ['alt_1049h', 'a\x1b[?1049hb', 'ab'],
      ['osc_133_bel', 'a\x1b]133;A\x07b', 'ab'],
      ['osc_52_bel', 'a\x1b]52;c;YQ==\x07b', 'ab'],
      ['osc_10_st', 'a\x1b]10;?\x1b\\b', 'ab'],
      ['osc_11_c1st', 'a\x1b]11;?\u009Cb', 'ab'],
      ['osc_12_bel', 'a\x1b]12;?\x07b', 'ab'],
      ['osc_8_bel', 'a\x1b]8;;https://evil\x07link\x1b]8;;\x07b', 'alinkb'],
      ['dcs_st', 'a\x1bP$q\x1b\\b', 'ab'],
      ['dcs_ignores_bel', 'a\x1bPabc\x07def\x1b\\b', 'ab'],
      ['apc_st', 'a\x1b_payload\x1b\\b', 'ab'],
      ['pm_st', 'a\x1b^payload\x1b\\b', 'ab'],
      ['sos_st', 'a\x1bXpayload\x1b\\b', 'ab'],
      ['c1_csi', 'a\u009B31mb', 'ab'],
      ['c1_osc', 'a\u009D0;t\u009Cb', 'ab'],
      ['fu_plain', '服务器正常', '服务器正常'],
      ['fu_inside_osc', 'a\x1b]0;服务器\x07b', 'ab'],
      ['fu_inside_dcs', 'a\x1bP服务器\x1b\\b', 'ab'],
      ['bidi_and_c0_and_cr', 'a\u202Eb\x00\x07\x7Fc\rd\ne\r\nf\r', 'abcd\r\ne\r\nf'],
      ['charset', 'a\x1b(B\x1b)0b', 'ab'],
    ]
    for (const [name, input, expected] of vectors) {
      expect(sanitizeRestoreAnsi(input), `vector ${name}`).toBe(expected)
    }

    const fuBytes = Array.from(new TextEncoder().encode('服'))
    expect(fuBytes).toEqual([0xe6, 0x9c, 0x8d])

    const unclosedOsc = `\x1b]0;${'x'.repeat(MAX_STRING_SEQ_BYTES - 2)}尾行中文`
    expect(sanitizeRestoreAnsi(unclosedOsc)).toBe('尾行中文')

    const unclosedCsiCn = `\x1b[${'1'.repeat(MAX_CSI_BYTES)}恢复输出`
    expect(sanitizeRestoreAnsi(unclosedCsiCn)).toBe('恢复输出')

    const unclosedCsiAscii = `\x1b[${'1'.repeat(MAX_CSI_BYTES)}OK`
    expect(sanitizeRestoreAnsi(unclosedCsiAscii)).toBe('OK')
  })

  it('4096B 边界跨多字节字符 "服" 与 saw_esc + allow_bel 与 Rust 同构', () => {
    const prefixes: Array<[string, string]> = [
      ['osc', '\x1b]0;'],
      ['dcs', '\x1bP0;'],
      ['apc', '\x1b_0;'],
      ['pm', '\x1b^0;'],
      ['sos', '\x1bX0;'],
    ]
    for (const [name, prefix] of prefixes) {
      for (const pad of [
        MAX_STRING_SEQ_BYTES - 3,
        MAX_STRING_SEQ_BYTES - 4,
        MAX_STRING_SEQ_BYTES - 2,
      ]) {
        const s = `${prefix}${'x'.repeat(pad)}服TAIL`
        const out = sanitizeRestoreAnsi(s)
        expect(out.includes('\x1b') || out.includes('\x07'), `${name} pad=${pad}`).toBe(false)
        expect(out.endsWith('TAIL'), `${name} pad=${pad}`).toBe(true)
      }
      const sEscFu = `${prefix}${'x'.repeat(MAX_STRING_SEQ_BYTES - 3)}\x1b服TAIL`
      const outEsc = sanitizeRestoreAnsi(sEscFu)
      expect(outEsc.includes('\x1b'), `${name} saw_esc`).toBe(false)
      expect(outEsc.endsWith('TAIL'), `${name} saw_esc`).toBe(true)
    }

    // OSC 中 ESC 后紧跟 BEL 终止；DCS 中 ESC 后紧跟 BEL 不终止。
    expect(sanitizeRestoreAnsi('a\x1b]0;x\x1b\x07OK')).toBe('aOK')
    expect(sanitizeRestoreAnsi('a\x1bP0;x\x1b\x07mid\x1b\\OK')).toBe('aOK')
  })
})
