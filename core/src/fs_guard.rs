//! 共享安全文件守卫：symlink / Windows 重解析点检查、流式备份移除与路径黑名单（M3 B6）。
//!
//! - 零新增依赖：Windows 下直接通过标准库 `std::os::windows::fs::MetadataExt::file_attributes()`
//!   检查 `FILE_ATTRIBUTE_REPARSE_POINT`（`0x0400`），覆盖 NTFS junction / 目录联接点 / 挂载点。
//! - 备份策略：`create_new(true)` + `sync_all()` + 撞名递增 `[-<n>]`，Windows 下移除原文件前
//!   显式关闭源文件句柄；备份失败清理半截备份并中止移除原文件。
//! - 错误枚举均为固定短语，严禁回显路径或文件内容。

use std::fs::{File, Metadata, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::credential_target::is_forbidden_target_char;

/// Windows `FILE_ATTRIBUTE_REPARSE_POINT` 属性位（覆盖 symlink 与 NTFS junction/挂载点）。
pub const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;

/// 备份文件名冲突最大尝试次数。
const MAX_BACKUP_ATTEMPTS: u32 = 10_000;

/// 共享文件守卫错误（固定短语、零回显）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum FsGuardError {
    #[error("fs guard: invalid path")]
    InvalidPath,
    #[error("fs guard: invalid backup tag")]
    InvalidTag,
    #[error("fs guard: reparse point or symlink rejected")]
    ReparsePoint,
    #[error("fs guard: expected regular file")]
    NotFile,
    #[error("fs guard: expected directory")]
    NotDir,
    #[error("fs guard: not found")]
    NotFound,
    #[error("fs guard: io error")]
    Io,
}

/// 判断元数据是否指向符号链接或 Windows 重解析点（含 NTFS junction / 挂载点）。
pub fn is_reparse_point(meta: &Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return true;
        }
    }
    false
}

/// 校验目标文件不是 symlink / reparse point 且为普通文件（不存在时返回 `Ok(None)`）。
pub fn ensure_not_reparse_file_meta(path: &Path) -> Result<Option<Metadata>, FsGuardError> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            if is_reparse_point(&meta) {
                return Err(FsGuardError::ReparsePoint);
            }
            if !meta.is_file() {
                return Err(FsGuardError::NotFile);
            }
            Ok(Some(meta))
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(FsGuardError::Io),
    }
}

/// 校验目标文件不是 symlink / reparse point 且为普通文件（不存在时放行）。
pub fn ensure_not_reparse_file(path: &Path) -> Result<(), FsGuardError> {
    ensure_not_reparse_file_meta(path).map(|_| ())
}

/// 校验目标目录必须存在、为普通目录且不是 symlink / reparse point。
pub fn ensure_not_reparse_dir(path: &Path) -> Result<(), FsGuardError> {
    let meta = match std::fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Err(FsGuardError::NotFound),
        Err(_) => return Err(FsGuardError::Io),
    };
    if is_reparse_point(&meta) {
        return Err(FsGuardError::ReparsePoint);
    }
    if !meta.is_dir() {
        return Err(FsGuardError::NotDir);
    }
    Ok(())
}

/// 逐级检查目标目录及其全部祖先目录均非 symlink / Windows reparse point（跳过盘符根）。
///
/// 封堵 `C:\junction\sub\a.log` 这类“直接父目录本身不是重解析点、但祖先含联接点”的绕过路径。
pub fn ensure_no_reparse_ancestors(dir: &Path) -> Result<(), FsGuardError> {
    for ancestor in dir.ancestors() {
        if ancestor.parent().is_none() {
            // 跳过盘符根（如 `C:\`）或 POSIX 根目录 `/`。
            continue;
        }
        let meta = match std::fs::symlink_metadata(ancestor) {
            Ok(meta) => meta,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Err(FsGuardError::NotFound),
            Err(_) => return Err(FsGuardError::Io),
        };
        if is_reparse_point(&meta) {
            return Err(FsGuardError::ReparsePoint);
        }
        if !meta.is_dir() {
            return Err(FsGuardError::NotDir);
        }
    }
    Ok(())
}

/// 校验备份标签必须在允许白名单内（防止路径穿越与非预期后缀）。
fn validate_backup_tag(tag: &str, allowed_tags: &[&str]) -> Result<(), FsGuardError> {
    if !allowed_tags.contains(&tag) {
        return Err(FsGuardError::InvalidTag);
    }
    Ok(())
}

/// 将普通文件流式复制备份为 `{file_name}.bak-{tag}-{unix_ms}[-<n>]`（`create_new` + `sync_all`），
/// **不删除原文件**。
///
/// - 目标文件不存在时返回 `Ok(None)`；
/// - 目标或其祖先为 symlink / Windows reparse point 时返回 `Err(FsGuardError::ReparsePoint)`；
/// - 备份写入失败时清理半截备份并保留原文件；
/// - 成功返回 `Ok(Some(backup_path))`。
pub fn ensure_upgrade_backup_copy(
    path: &Path,
    tag: &str,
    allowed_tags: &[&str],
) -> Result<Option<PathBuf>, FsGuardError> {
    ensure_upgrade_backup_copy_with(path, tag, allowed_tags, |src, dst| {
        io::copy(src, dst).and_then(|_| dst.sync_all())
    })
}

/// 可注入流式复制步骤的升级复制备份实现（使用当前 Unix 毫秒时间戳）。
pub fn ensure_upgrade_backup_copy_with<F>(
    path: &Path,
    tag: &str,
    allowed_tags: &[&str],
    write_fn: F,
) -> Result<Option<PathBuf>, FsGuardError>
where
    F: FnOnce(&mut File, &mut File) -> io::Result<()>,
{
    let unix_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    ensure_upgrade_backup_copy_at_with(path, tag, allowed_tags, unix_ms, write_fn)
}

/// 可注入时间戳与流式复制步骤的升级复制备份实现（供测试确定性验证撞名与失败清理）。
pub fn ensure_upgrade_backup_copy_at_with<F>(
    path: &Path,
    tag: &str,
    allowed_tags: &[&str],
    unix_ms: u128,
    write_fn: F,
) -> Result<Option<PathBuf>, FsGuardError>
where
    F: FnOnce(&mut File, &mut File) -> io::Result<()>,
{
    validate_backup_tag(tag, allowed_tags)?;
    let file_name = path.file_name().ok_or(FsGuardError::InvalidPath)?;
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        match ensure_no_reparse_ancestors(parent) {
            Ok(()) => {}
            Err(FsGuardError::NotFound) => return Ok(None),
            Err(e) => return Err(e),
        }
    }
    if ensure_not_reparse_file_meta(path)?.is_none() {
        return Ok(None);
    }
    let mut src = File::open(path).map_err(|_| FsGuardError::Io)?;
    let base_name = format!("{}.bak-{tag}-{unix_ms}", file_name.to_string_lossy());
    let mut write_fn = Some(write_fn);
    for attempt in 0..MAX_BACKUP_ATTEMPTS {
        let candidate_name = if attempt == 0 {
            base_name.clone()
        } else {
            format!("{base_name}-{attempt}")
        };
        let candidate_path = path.with_file_name(candidate_name);
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate_path)
        {
            Ok(mut dst) => {
                let write_res =
                    write_fn.take().expect("write_fn invoked once")(&mut src, &mut dst);
                drop(dst);
                drop(src);
                if write_res.is_err() {
                    let _ = std::fs::remove_file(&candidate_path);
                    return Err(FsGuardError::Io);
                }
                return Ok(Some(candidate_path));
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(_) => return Err(FsGuardError::Io),
        }
    }
    Err(FsGuardError::Io)
}

/// 将普通文件流式备份为 `{file_name}.bak-{tag}-{unix_ms}[-<n>]`（`create_new` + `sync_all`），
/// 仅在备份成功后移除原文件；备份失败清理半截备份并中止移除。
pub fn backup_and_remove_file(
    path: &Path,
    tag: &str,
    allowed_tags: &[&str],
) -> Result<PathBuf, FsGuardError> {
    backup_and_remove_file_with(path, tag, allowed_tags, |src, dst| {
        io::copy(src, dst).and_then(|_| dst.sync_all())
    })
}

/// 可注入流式复制步骤的备份移除实现（使用当前 Unix 毫秒时间戳）。
pub fn backup_and_remove_file_with<F>(
    path: &Path,
    tag: &str,
    allowed_tags: &[&str],
    write_fn: F,
) -> Result<PathBuf, FsGuardError>
where
    F: FnOnce(&mut File, &mut File) -> io::Result<()>,
{
    let unix_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    backup_and_remove_file_at_with(path, tag, allowed_tags, unix_ms, write_fn)
}

/// 可注入时间戳与流式复制步骤的备份移除实现（供测试确定性验证撞名与失败回滚）。
pub fn backup_and_remove_file_at_with<F>(
    path: &Path,
    tag: &str,
    allowed_tags: &[&str],
    unix_ms: u128,
    write_fn: F,
) -> Result<PathBuf, FsGuardError>
where
    F: FnOnce(&mut File, &mut File) -> io::Result<()>,
{
    validate_backup_tag(tag, allowed_tags)?;
    let file_name = path.file_name().ok_or(FsGuardError::InvalidPath)?;
    let meta = std::fs::symlink_metadata(path).map_err(|_| FsGuardError::Io)?;
    if is_reparse_point(&meta) {
        return Err(FsGuardError::ReparsePoint);
    }
    if !meta.is_file() {
        return Err(FsGuardError::NotFile);
    }
    let mut src = File::open(path).map_err(|_| FsGuardError::Io)?;
    let base_name = format!("{}.bak-{tag}-{unix_ms}", file_name.to_string_lossy());
    let mut write_fn = Some(write_fn);
    for attempt in 0..MAX_BACKUP_ATTEMPTS {
        let candidate_name = if attempt == 0 {
            base_name.clone()
        } else {
            format!("{base_name}-{attempt}")
        };
        let candidate_path = path.with_file_name(candidate_name);
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate_path)
        {
            Ok(mut dst) => {
                let write_res =
                    write_fn.take().expect("write_fn invoked once")(&mut src, &mut dst);
                drop(dst);
                // Windows 下移除原文件前必须关闭源文件句柄，避免共享冲突。
                drop(src);
                if write_res.is_err() {
                    let _ = std::fs::remove_file(&candidate_path);
                    return Err(FsGuardError::Io);
                }
                std::fs::remove_file(path).map_err(|_| FsGuardError::Io)?;
                return Ok(candidate_path);
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(_) => return Err(FsGuardError::Io),
        }
    }
    Err(FsGuardError::Io)
}

/// 判定字符串是否包含 C0/C1 控制字符、Bidi 覆写或零宽不可见字符。
pub fn has_forbidden_path_chars(s: &str) -> bool {
    s.chars().any(is_forbidden_target_char)
}

/// 判定字符串是否以 Windows 设备命名空间前缀（`\\.\` / `\\?\`，含正斜杠变体）开头。
pub fn has_windows_device_prefix(raw: &str) -> bool {
    let mut chars = raw.chars();
    let (Some(c0), Some(c1), Some(c2), Some(c3)) =
        (chars.next(), chars.next(), chars.next(), chars.next())
    else {
        return false;
    };
    let is_sep = |c: char| c == '\\' || c == '/';
    is_sep(c0) && is_sep(c1) && (c2 == '.' || c2 == '?') && is_sep(c3)
}

/// 判定字符串是否包含 NTFS ADS（备用数据流）冒号 `:`。
///
/// 当 `allow_drive_prefix == true` 时，仅允许开头盘符形式（如 `C:\` 或 `C:/`）的第 2 字符冒号，
/// 其余任何位置出现 `:` 均视为 ADS 拒绝。
pub fn has_ntfs_ads_colon(raw: &str, allow_drive_prefix: bool) -> bool {
    if !allow_drive_prefix {
        return raw.contains(':');
    }
    let bytes = raw.as_bytes();
    if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
    {
        raw[2..].contains(':')
    } else {
        raw.contains(':')
    }
}

/// 判定单段文件名是否为 Windows 保留设备名（大小写不敏感，含带扩展名形式如 `CON.log`、`nul.raw.log`）。
pub fn is_windows_reserved_device_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or("").trim_end_matches(' ');
    matches!(
        stem.to_ascii_uppercase().as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::sync::atomic::{AtomicU64, Ordering};

    fn make_temp_dir(label: &str) -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let id = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "tk_fs_guard_test_{label}_{}_{}",
            std::process::id(),
            id
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn reserved_device_names_cover_extensions_and_case() {
        for name in [
            "CON",
            "con",
            "con.log",
            "CON.raw.log",
            "PRN",
            "prn.txt",
            "AUX",
            "NUL",
            "nul.raw.log",
            "COM1",
            "com9.log",
            "LPT1",
            "LPT9",
            "lpt5.log",
            "CON .log",
        ] {
            assert!(
                is_windows_reserved_device_name(name),
                "expected reserved: {name}"
            );
        }
        for ok in [
            "console.log",
            "null.log",
            "com10.log",
            "lpt0.log",
            "log-CON.log",
            "session.log",
        ] {
            assert!(
                !is_windows_reserved_device_name(ok),
                "expected non-reserved: {ok}"
            );
        }
    }

    #[test]
    fn ads_device_prefix_and_forbidden_chars() {
        assert!(has_ntfs_ads_colon(r"C:\a.log:stream", true));
        assert!(has_ntfs_ads_colon(r"C:\a.log:Zone.Identifier", true));
        assert!(has_ntfs_ads_colon("C:foo.log", true));
        assert!(has_ntfs_ads_colon("a.log:s", false));
        assert!(has_ntfs_ads_colon(r"C:\a.log", false));
        assert!(!has_ntfs_ads_colon(r"C:\dir\a.log", true));
        assert!(!has_ntfs_ads_colon("C:/dir/a.log", true));
        assert!(!has_ntfs_ads_colon("a.log", false));

        assert!(has_windows_device_prefix(r"\\.\NUL"));
        assert!(has_windows_device_prefix(r"\\?\C:\a.log"));
        assert!(has_windows_device_prefix("//./pipe/x"));
        assert!(has_windows_device_prefix("//?/C:/a.log"));
        assert!(!has_windows_device_prefix(r"C:\a.log"));
        assert!(!has_windows_device_prefix("a.log"));

        assert!(has_forbidden_path_chars("a\0b"));
        assert!(has_forbidden_path_chars("a\x1Fb"));
        assert!(has_forbidden_path_chars("a\x7Fb"));
        assert!(has_forbidden_path_chars("a\u{0085}b"));
        assert!(has_forbidden_path_chars("a\u{202E}b"));
        assert!(has_forbidden_path_chars("a\u{200B}b"));
        assert!(!has_forbidden_path_chars("中文-session_01.log"));
    }

    #[test]
    fn ensure_not_reparse_file_and_dir_semantics() {
        let dir = make_temp_dir("meta");
        let missing_file = dir.join("missing.json");
        let regular_file = dir.join("ok.json");
        std::fs::write(&regular_file, b"{}").unwrap();
        let sub_dir = dir.join("sub");
        std::fs::create_dir(&sub_dir).unwrap();

        assert!(ensure_not_reparse_file(&missing_file).is_ok());
        assert!(ensure_not_reparse_file_meta(&missing_file)
            .unwrap()
            .is_none());
        assert!(ensure_not_reparse_file(&regular_file).is_ok());
        assert_eq!(
            ensure_not_reparse_file(&sub_dir),
            Err(FsGuardError::NotFile)
        );

        assert!(ensure_not_reparse_dir(&sub_dir).is_ok());
        assert_eq!(
            ensure_not_reparse_dir(&regular_file),
            Err(FsGuardError::NotDir)
        );
        assert_eq!(
            ensure_not_reparse_dir(&dir.join("nope")),
            Err(FsGuardError::NotFound)
        );
        assert!(ensure_no_reparse_ancestors(&sub_dir).is_ok());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn ensure_no_reparse_ancestors_rejects_junction_ancestor() {
        use std::process::Command;

        let dir = make_temp_dir("junction_anc");
        let real_root = dir.join("real");
        let nested = real_root.join("sub");
        std::fs::create_dir_all(&nested).expect("create nested dir");

        let link = dir.join("junc");
        let status = Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &link.to_string_lossy(),
                &real_root.to_string_lossy(),
            ])
            .status();
        if !matches!(status, Ok(s) if s.success()) {
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }

        let through_junction = link.join("sub");
        // 直接父目录本身是普通目录，但祖先 `junc` 是 NTFS junction。
        assert!(ensure_not_reparse_dir(&through_junction).is_ok());
        assert_eq!(
            ensure_no_reparse_ancestors(&through_junction),
            Err(FsGuardError::ReparsePoint)
        );
        assert_eq!(
            ensure_no_reparse_ancestors(&link),
            Err(FsGuardError::ReparsePoint)
        );

        let _ = Command::new("cmd")
            .args(["/C", "rmdir", &link.to_string_lossy()])
            .status();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn backup_collision_suffix_and_failure_cleanup() {
        let dir = make_temp_dir("backup");
        let path = dir.join("rules.json");
        let content = b"{\"bad\":";
        std::fs::write(&path, content).unwrap();

        // 非白名单标签拒绝。
        assert_eq!(
            backup_and_remove_file(&path, "../bad", &["corrupt"]),
            Err(FsGuardError::InvalidTag)
        );
        assert!(path.exists());

        // 注入失败：清理半截备份并中止移除原文件。
        assert_eq!(
            backup_and_remove_file_with(&path, "corrupt", &["corrupt"], |src, dst| {
                let mut buf = [0u8; 3];
                src.read_exact(&mut buf)?;
                dst.write_all(&buf)?;
                Err(io::Error::other("disk full"))
            }),
            Err(FsGuardError::Io)
        );
        assert_eq!(std::fs::read(&path).unwrap(), content);
        let bak_count = std::fs::read_dir(&dir)
            .unwrap()
            .filter(|e| {
                e.as_ref()
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .contains(".bak-")
            })
            .count();
        assert_eq!(bak_count, 0);

        // 确定性碰撞递增 `-1`。
        const FIXED_MS: u128 = 1_700_000_000_999;
        let clash = dir.join(format!("rules.json.bak-corrupt-{FIXED_MS}"));
        std::fs::write(&clash, b"old-bak").unwrap();
        let bak = backup_and_remove_file_at_with(&path, "corrupt", &["corrupt"], FIXED_MS, |s, d| {
            io::copy(s, d).and_then(|_| d.sync_all())
        })
        .expect("backup ok");
        assert_eq!(
            bak.file_name().unwrap().to_string_lossy(),
            format!("rules.json.bak-corrupt-{FIXED_MS}-1")
        );
        assert_eq!(std::fs::read(&clash).unwrap(), b"old-bak");
        assert_eq!(std::fs::read(&bak).unwrap(), content);
        assert!(!path.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn upgrade_backup_copy_preserves_original_collides_cleans_up_and_handles_missing() {
        let dir = make_temp_dir("upgrade_copy");
        let missing = dir.join("missing.json");
        assert_eq!(
            ensure_upgrade_backup_copy(&missing, "schema", &["schema"]),
            Ok(None)
        );

        let path = dir.join("bookmarks.json");
        let content = b"{\"bookmarks\":[]}";
        std::fs::write(&path, content).unwrap();

        // 非白名单标签拒绝且不修改原文件。
        assert_eq!(
            ensure_upgrade_backup_copy(&path, "../bad", &["schema"]),
            Err(FsGuardError::InvalidTag)
        );
        assert_eq!(std::fs::read(&path).unwrap(), content);

        // 注入失败：清理半截备份并保留原文件。
        assert_eq!(
            ensure_upgrade_backup_copy_with(&path, "schema", &["schema"], |src, dst| {
                let mut buf = [0u8; 4];
                src.read_exact(&mut buf)?;
                dst.write_all(&buf)?;
                Err(io::Error::other("disk full"))
            }),
            Err(FsGuardError::Io)
        );
        assert_eq!(std::fs::read(&path).unwrap(), content);
        let bak_count = std::fs::read_dir(&dir)
            .unwrap()
            .filter(|e| {
                e.as_ref()
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .contains(".bak-")
            })
            .count();
        assert_eq!(bak_count, 0);

        // 确定性碰撞递增 `-1`，原文件保留不变。
        const FIXED_MS: u128 = 1_700_000_123_456;
        let clash = dir.join(format!("bookmarks.json.bak-schema-{FIXED_MS}"));
        std::fs::write(&clash, b"old-schema-bak").unwrap();
        let bak = ensure_upgrade_backup_copy_at_with(
            &path,
            "schema",
            &["schema"],
            FIXED_MS,
            |s, d| io::copy(s, d).and_then(|_| d.sync_all()),
        )
        .expect("copy backup ok")
        .expect("file exists so backup path returned");
        assert_eq!(
            bak.file_name().unwrap().to_string_lossy(),
            format!("bookmarks.json.bak-schema-{FIXED_MS}-1")
        );
        assert_eq!(std::fs::read(&clash).unwrap(), b"old-schema-bak");
        assert_eq!(std::fs::read(&bak).unwrap(), content);
        assert_eq!(std::fs::read(&path).unwrap(), content);

        // 目录传入返回 NotFile。
        let sub_dir = dir.join("subdir");
        std::fs::create_dir(&sub_dir).unwrap();
        assert_eq!(
            ensure_upgrade_backup_copy(&sub_dir, "schema", &["schema"]),
            Err(FsGuardError::NotFile)
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn upgrade_backup_copy_rejects_junction_ancestor() {
        use std::process::Command;

        let dir = make_temp_dir("upgrade_copy_junc");
        let real_root = dir.join("real");
        std::fs::create_dir_all(&real_root).unwrap();
        let real_file = real_root.join("bookmarks.json");
        std::fs::write(&real_file, b"{}").unwrap();

        let link = dir.join("junc");
        let status = Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &link.to_string_lossy(),
                &real_root.to_string_lossy(),
            ])
            .status();
        if !matches!(status, Ok(s) if s.success()) {
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }

        let through_junction = link.join("bookmarks.json");
        assert_eq!(
            ensure_upgrade_backup_copy(&through_junction, "schema", &["schema"]),
            Err(FsGuardError::ReparsePoint)
        );

        let _ = Command::new("cmd")
            .args(["/C", "rmdir", &link.to_string_lossy()])
            .status();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
