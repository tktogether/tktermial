//! 远端 POSIX 权限展示与解析（F5 Task 4）。
//!
//! - 展示：`rwxr-xr-x` 形态的 9 位权限串（含 setuid/setgid/sticky 的
//!   `s`/`S`/`t`/`T`）与 4 位八进制 `0755`；`mode` 可含类型位，展示时只取
//!   低 12 位（权限位），类型由 `is_dir`/`is_symlink` 另行展示；
//! - 输入：接受八进制（1–4 位，可带前导 0）或 9 位权限串（可带 `-`/`d`/
//!   `l` 等类型前缀），解析为 0..=0o7777；空值/非法字符/超范围分别返回
//!   明确原因，由调用方映射 i18n 文案，不静默降级；
//! - 属主：只有 `uid:gid` 数值（SFTP 不提供名称映射），缺失时返回 null，
//!   由 UI 显示“属主未知”；不提供 chown。

/** chmod 可提交的权限位上限（含 setuid/setgid/sticky）。 */
export const MAX_PERMISSION_MODE = 0o7777

/** 权限位掩码（类型位不参与展示/输入）。 */
const PERMISSION_MASK = 0o7777

/** 八进制输入：1–4 位，允许一个可选前导零（`04755`/`07777`）。 */
const OCTAL_INPUT = /^0?[0-7]{1,4}$/
/** 全部为八进制数字但超出允许长度：明确“超范围”，而非“格式非法”。 */
const OCTAL_TOO_LONG = /^[0-7]+$/
/** 9 位权限串（可带一个类型前缀 `-`/`d`/`l` 等）。 */
const SYMBOLIC_INPUT = /^[-bcdlps]?[r-][w-][xsS-][r-][w-][xsS-][r-][w-][xtT-]$/

export type PermissionInputResult =
  | { ok: true; mode: number }
  | { ok: false; reason: 'empty' | 'invalid' | 'out-of-range' }

/** 取低 12 位权限位；非整数/负数按 0 处理（展示层兜底，不用于提交）。 */
function permissionBits(mode: number): number {
  if (!Number.isInteger(mode) || mode < 0) return 0
  return mode & PERMISSION_MASK
}

/**
 * 权限位 → `rwxr-xr-x` 形态（9 位）。
 *
 * setuid/setgid/sticky 按 POSIX 约定并入执行位：有执行位为 `s`/`t`，
 * 无执行位为大写 `S`/`T`。`mode` 的类型位被忽略。
 */
export function formatModeString(mode: number | null | undefined): string | null {
  if (mode === null || mode === undefined) return null
  if (!Number.isFinite(mode)) return null
  const bits = permissionBits(mode)
  const group = (shift: number, specialBit: number, exec: string, fallback: string): string => {
    const value = (bits >> shift) & 0o7
    const read = value & 0o4 ? 'r' : '-'
    const write = value & 0o2 ? 'w' : '-'
    let execute: string
    if (specialBit !== 0) {
      execute = value & 0o1 ? exec : fallback
    } else {
      execute = value & 0o1 ? 'x' : '-'
    }
    return `${read}${write}${execute}`
  }
  return (
    group(6, bits & 0o4000, 's', 'S') +
    group(3, bits & 0o2000, 's', 'S') +
    group(0, bits & 0o1000, 't', 'T')
  )
}

/** 权限位 → 4 位八进制（`0755`、`4755`；mode 为 0 时 `0000`）。 */
export function formatModeOctal(mode: number | null | undefined): string | null {
  if (mode === null || mode === undefined) return null
  if (!Number.isFinite(mode)) return null
  return permissionBits(mode).toString(8).padStart(4, '0')
}

/** 属主展示：`uid:gid`；两者都缺失返回 null，仅一侧缺失以 `?` 占位。 */
export function formatOwner(
  uid: number | null | undefined,
  gid: number | null | undefined,
): string | null {
  if (uid === null || uid === undefined) {
    if (gid === null || gid === undefined) return null
    return `?:${gid}`
  }
  if (gid === null || gid === undefined) return `${uid}:?`
  return `${uid}:${gid}`
}

/** 权限串 → 权限位（非法形态返回 null；不做部分解析）。 */
function parseSymbolicMode(value: string): number | null {
  if (!SYMBOLIC_INPUT.test(value)) return null
  // 去掉可选类型前缀，只解析 9 位权限。
  const bits = value.length === 10 ? value.slice(1) : value
  let mode = 0
  const applyGroup = (
    group: string,
    readBit: number,
    writeBit: number,
    execBit: number,
    specialBit: number,
  ): void => {
    if (group[0] === 'r') mode |= readBit
    if (group[1] === 'w') mode |= writeBit
    // 执行位：x/s/t 表示有执行，S/T 表示无执行但置特殊位。
    if (group[2] === 'x' || group[2] === 's' || group[2] === 't') mode |= execBit
    if (group[2] === 's' || group[2] === 'S' || group[2] === 't' || group[2] === 'T') {
      mode |= specialBit
    }
  }
  applyGroup(bits.slice(0, 3), 0o400, 0o200, 0o100, 0o4000)
  applyGroup(bits.slice(3, 6), 0o040, 0o020, 0o010, 0o2000)
  applyGroup(bits.slice(6, 9), 0o004, 0o002, 0o001, 0o1000)
  return mode
}

/**
 * 权限输入解析（八进制或权限串）。
 *
 * 只接受 0..=0o7777；拒绝空值、非八进制/非权限串字符与超范围值。调用方
 * 必须在提交前处理失败原因（不得静默替换为默认权限）。
 */
export function parsePermissionInput(input: string): PermissionInputResult {
  const value = input.trim()
  if (value === '') return { ok: false, reason: 'empty' }
  if (OCTAL_INPUT.test(value)) {
    const mode = Number.parseInt(value, 8)
    if (mode > MAX_PERMISSION_MODE) return { ok: false, reason: 'out-of-range' }
    return { ok: true, mode }
  }
  if (OCTAL_TOO_LONG.test(value)) return { ok: false, reason: 'out-of-range' }
  const symbolic = parseSymbolicMode(value)
  if (symbolic === null) return { ok: false, reason: 'invalid' }
  if (symbolic > MAX_PERMISSION_MODE) return { ok: false, reason: 'out-of-range' }
  return { ok: true, mode: symbolic }
}