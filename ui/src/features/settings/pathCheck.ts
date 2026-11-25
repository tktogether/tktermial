//! 下载目录绝对路径前端检查（F5 Task 5-1b）。
//!
//! 只判形态，不判存在性/目录/可写性——后者由后端 `local_check_writable_dir`
//! 探测并返回稳定错误码。平台判定：Windows 用户代理接受盘符（`D:\` / `D:/`）
//! 与 UNC（`\\服务器\共享`）；非 Windows 接受 `/` 开头。设备路径（`\\?\`、
//! `\\.\`）与盘符相对路径（`D:dir`）不是普通目录，一律拒绝。

/** 路径形态平台：Windows 与非 Windows。 */
export type PathPlatform = 'windows' | 'posix'

/** 按用户代理判定平台（Windows 大小写不敏感）。 */
export function detectPathPlatform(userAgent: string): PathPlatform {
  return /Windows/i.test(userAgent) ? 'windows' : 'posix'
}

/** 是否为可交给后端探测的绝对目录路径（仅形态判断）。 */
export function isAbsoluteDirectoryPath(
  path: string,
  platform: PathPlatform,
): boolean {
  if (path.trim() === '') return false
  if (platform === 'windows') {
    // 设备命名空间不是普通目录，后端也会拒绝；前端先拦。
    if (/^\\\\[?.]\\/.test(path)) return false
    // 盘符绝对路径（要求分隔符，拒绝 D:dir 盘符相对路径）。
    if (/^[A-Za-z]:[\\/]/.test(path)) return true
    // UNC：\\服务器\共享（至少服务器与共享名）。
    return /^\\\\[^\\/]+[\\/][^\\/]+/.test(path)
  }
  return path.startsWith('/')
}
