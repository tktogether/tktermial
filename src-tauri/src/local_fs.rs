//! 本地目录读取（M2a Task 4）：`local_list_dir` 命令的数据源；F5 Task 0
//! 增加本地根枚举（`local_list_roots`，Windows 盘符 / 非 Windows `/`）。
//!
//! 只做文件系统枚举与排序，不触碰传输队列；不存在/无权限等错误原样以
//! `std::io::Error` 上抛，由命令层映射为 `AppError::Io`。

use std::io::Write as _;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;

/// 本地目录条目（前端本地浏览器行）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LocalEntryDto {
    /// 条目名（不含父目录）。
    pub name: String,
    /// 条目完整路径。
    pub path: String,
    /// 是否为目录（符号链接目录按链接目标判定，保持浏览行为）。
    pub is_dir: bool,
    /// 是否为普通文件（F5 Task 3 R1）：非目录、非链接类条目必须由
    /// `file_type().is_file()` 确认；FIFO/字符/块设备等特殊文件为 false，
    /// 递归上传/系统拖入一律跳过。
    pub is_file: bool,
    /// 文件大小（字节）；目录为平台元数据值（通常 0 或目录项大小）。
    pub size: u64,
    /// 修改时间（自 Unix 纪元起的秒数）；文件与目录均取元数据值，
    /// 无法读取或早于 Unix 纪元时缺省（前端显示 `—` 并排在末尾）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mtime_secs: Option<u64>,
    /// 是否为链接类条目：普通符号链接；Windows 上还包括 junction /
    /// mount point 等带有 `FILE_ATTRIBUTE_REPARSE_POINT` 的 reparse point。
    /// 递归上传不跟随/不传输任何链接类条目（文件或目录均跳过），避免
    /// 环路与越界读取。
    pub is_symlink: bool,
    /// 是否隐藏条目（F5 Task 1）：名称以 `.` 开头，或 Windows 上带
    /// `FILE_ATTRIBUTE_HIDDEN` / `FILE_ATTRIBUTE_SYSTEM` 属性。前端默认
    /// 显示隐藏文件以保持既有可见性，用户可按列表关闭。
    ///
    /// 本 DTO 只用于 IPC 输出；前端 `LocalEntry.is_hidden` 为可选字段，
    /// 缺失时按非隐藏/点文件兜底，以兼容旧后端载荷与测试夹具。
    pub is_hidden: bool,
    /// 是否只读（F5 Task 4）：Windows 为 `FILE_ATTRIBUTE_READONLY`；
    /// 非 Windows 为底层 `Permissions::readonly()`（无写位）。
    ///
    /// 只读属性切换仅 Windows 支持（命令 `local_set_readonly`）；
    /// 非 Windows 的切换明确报错，不实现 ACL/chown。
    pub is_readonly: bool,
}

/// 本地目录列表结果（F5 Task 2）：保留可读条目，并上报因读取或元数据
/// 失败而未完整读取的条目数量，避免部分失败被静默吞掉。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalDirListingDto {
    /// 成功读取（或保留保守降级属性）的条目，保持目录优先、名称升序。
    pub entries: Vec<LocalEntryDto>,
    /// 是否存在读取或元数据错误（`skipped_count > 0`）。
    pub partial: bool,
    /// 读取迭代错误或元数据不可读的条目计数。
    pub skipped_count: usize,
}

/// 本地根（F5 Task 0）：Windows 盘符或 POSIX 文件系统根。
///
/// `name` 是工具栏展示用的短名（`C:` / `/`），`path` 是可直接导航的根
/// 路径（`C:\` / `/`）。前端以 `path` 发起目录读取，不做二次拼接。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LocalRootDto {
    /// 根短名（Windows `C:`；POSIX `/`）。
    pub name: String,
    /// 根路径（Windows `C:\`；POSIX `/`）。
    pub path: String,
}

/// 系统时间 → Unix 秒；早于纪元（或平台无法表示）时 None。
fn system_time_to_secs(time: SystemTime) -> Option<u64> {
    time.duration_since(UNIX_EPOCH)
        .ok()
        .map(|duration| duration.as_secs())
}

/// 条目元数据 → mtime 秒；读取失败或早于纪元时 None。
fn modified_secs(metadata: &std::fs::Metadata) -> Option<u64> {
    metadata.modified().ok().and_then(system_time_to_secs)
}

/// 链接类条目判定：符号链接；Windows 另含 junction / mount point 等
/// reparse point（`FILE_ATTRIBUTE_REPARSE_POINT`）。
pub(crate) fn is_link_like(metadata: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    metadata.file_type().is_symlink()
}

/// 点文件判定（F5 Task 1）：名称以 `.` 开头即隐藏；跨平台一致。
fn is_dot_name(name: &str) -> bool {
    name.starts_with('.')
}

/// Windows 隐藏属性判定（F5 Task 1）：`FILE_ATTRIBUTE_HIDDEN`（0x2）或
/// `FILE_ATTRIBUTE_SYSTEM`（0x4）。非 Windows 恒为 false（只按点文件判定）。
#[cfg(windows)]
fn has_hidden_attribute(metadata: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
    const FILE_ATTRIBUTE_SYSTEM: u32 = 0x4;
    metadata.file_attributes() & (FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM) != 0
}

#[cfg(not(windows))]
fn has_hidden_attribute(_metadata: &std::fs::Metadata) -> bool {
    false
}

/// 枚举本地根（F5 Task 0）。
///
/// Windows 用 `GetLogicalDrives` 读取当前进程可见的逻辑盘位图，只返回已
/// 分配盘符（含固定盘与已映射网络盘），不逐盘 `exists()` 猜测、不读取任何
/// 盘符内容；返回 0 视为枚举失败并保留系统错误。非 Windows 返回 `/`。
///
/// 这是前端盘符选择的数据源；目录读取仍走 [`list_dir`]，根枚举失败不会
/// 影响当前已打开的目录列表（前端可在盘符菜单内重试）。
pub fn list_roots() -> std::io::Result<Vec<LocalRootDto>> {
    #[cfg(windows)]
    {
        // SAFETY: GetLogicalDrives 无参数、无指针/生命周期约束，只读取当前
        // 进程的驱动器位图；失败返回 0，随后用 last_os_error 取原因。
        let mask = unsafe { windows_sys::Win32::Storage::FileSystem::GetLogicalDrives() };
        if mask == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(roots_from_mask(mask))
    }
    #[cfg(not(windows))]
    {
        Ok(vec![LocalRootDto {
            name: String::from("/"),
            path: String::from("/"),
        }])
    }
}

/// 位图 → 盘符根列表（Windows）：位 0 表示 A，位 25 表示 Z。
///
/// 纯函数，便于在任意测试环境验证“不存在的盘不返回”的边界；调用方只传
/// `GetLogicalDrives` 的返回值，不在此探测盘符是否存在。
#[cfg(windows)]
fn roots_from_mask(mask: u32) -> Vec<LocalRootDto> {
    (0..26u32)
        .filter(|bit| mask & (1u32 << bit) != 0)
        .map(|bit| {
            let letter = char::from(b'A' + bit as u8);
            LocalRootDto {
                name: format!("{letter}:"),
                path: format!("{letter}:\\"),
            }
        })
        .collect()
}

/// 单条目展示属性（逐条容错后供 DTO 使用）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct EntryAttributes {
    is_dir: bool,
    is_file: bool,
    size: u64,
    mtime_secs: Option<u64>,
    is_symlink: bool,
    is_hidden: bool,
    is_readonly: bool,
}

/// 链接元数据 → 展示属性：链接类条目优先读取目标元数据（保持既有目录
/// 浏览行为），目标不可读时退回链接自身元数据。隐藏属性取自链接自身，
/// 不跟随目标（目标隐藏不改变链接自身可见性）。
fn attributes_from_metadata(path: &Path, link_metadata: std::fs::Metadata) -> EntryAttributes {
    let is_symlink = is_link_like(&link_metadata);
    let is_hidden = has_hidden_attribute(&link_metadata);
    // F5 Task 4：只读属性取自链接自身（不跟随目标）；Windows 为 readonly
    // 文件属性，Unix 为无写位。
    let is_readonly = link_metadata.permissions().readonly();
    let metadata = if is_symlink {
        std::fs::metadata(path).unwrap_or(link_metadata)
    } else {
        link_metadata
    };
    EntryAttributes {
        is_dir: metadata.is_dir(),
        is_file: metadata.is_file(),
        size: metadata.len(),
        mtime_secs: modified_secs(&metadata),
        is_symlink,
        is_hidden,
        is_readonly,
    }
}

/// 单条目元数据解析（F5 Task 0 R3）：任一步失败都不得中止整个目录。
///
/// Windows WSL/SMB 共享根可能出现个别条目 `symlink_metadata` 拒绝访问
/// （例如 `\\wsl.localhost\...\init`）。此时依次回退：
/// 1. `DirEntry::metadata()`（枚举时缓存的元数据，不跟随链接）；
/// 2. `DirEntry::file_type()`（仍不跟随链接）：目录按链接类保守标记，
///    防止元数据缺失时递归上传穿透未知 reparse point；
/// 3. 全部失败：保留条目为“未知非目录 + 链接类”，只展示名称，不参与递归。
///
/// 返回 `(attributes, metadata_failed)`：仅当主 `symlink_metadata` 与
/// `DirEntry::metadata()` 均失败时 `metadata_failed` 为 `true`（即确实存在
/// 元数据读取错误）；Windows WSL/SMB 经 `DirEntry::metadata()` 成功取到
/// 缓存属性时不计为部分失败。
fn describe_entry<F, G>(
    path: &Path,
    link_metadata: std::io::Result<std::fs::Metadata>,
    fallback_metadata: F,
    fallback_file_type: G,
) -> (EntryAttributes, bool)
where
    F: FnOnce() -> std::io::Result<std::fs::Metadata>,
    G: FnOnce() -> std::io::Result<std::fs::FileType>,
{
    match link_metadata {
        Ok(metadata) => (attributes_from_metadata(path, metadata), false),
        Err(primary_error) => {
            log::warn!(
                "local entry metadata unavailable path={} error={primary_error}",
                path.display()
            );
            match fallback_metadata() {
                Ok(metadata) => (attributes_from_metadata(path, metadata), false),
                Err(metadata_error) => {
                    log::warn!(
                        "local entry fallback metadata unavailable path={} error={metadata_error}",
                        path.display()
                    );
                    match fallback_file_type() {
                        Ok(file_type) => {
                            let is_dir = file_type.is_dir();
                            (
                                EntryAttributes {
                                    is_dir,
                                    is_file: file_type.is_file(),
                                    size: 0,
                                    mtime_secs: None,
                                    // 无法排除 reparse point：目录按链接类处理，
                                    // 避免递归跟随未知链接。
                                    is_symlink: file_type.is_symlink() || is_dir,
                                    // 属性不可读：隐藏标记缺失，名称规则仍生效。
                                    is_hidden: false,
                                    // 属性不可读：只读标记缺失，按可写展示。
                                    is_readonly: false,
                                },
                                true,
                            )
                        }
                        Err(type_error) => {
                            log::warn!(
                                "local entry file type unavailable path={} error={type_error}",
                                path.display()
                            );
                            (
                                EntryAttributes {
                                    is_dir: false,
                                    is_file: false,
                                    size: 0,
                                    mtime_secs: None,
                                    is_symlink: true,
                                    is_hidden: false,
                                    is_readonly: false,
                                },
                                true,
                            )
                        }
                    }
                }
            }
        }
    }
}

/// 聚合目录迭代结果并统计部分失败：纯函数，便于在不创建不可删除 ACL
/// 目录的前提下覆盖 `read_dir` 迭代错误与元数据错误分支。
fn collect_dir_listing<T, I, F>(
    path: &Path,
    iter: I,
    mut build: F,
) -> LocalDirListingDto
where
    I: IntoIterator<Item = std::io::Result<T>>,
    F: FnMut(T) -> (LocalEntryDto, bool),
{
    let mut entries = Vec::new();
    let mut skipped_count = 0usize;
    for item in iter {
        let item = match item {
            Ok(item) => item,
            Err(error) => {
                log::warn!(
                    "local directory entry unavailable path={} error={error}",
                    path.display()
                );
                skipped_count += 1;
                continue;
            }
        };
        let (entry, metadata_failed) = build(item);
        if metadata_failed {
            skipped_count += 1;
        }
        entries.push(entry);
    }
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    LocalDirListingDto {
        entries,
        partial: skipped_count > 0,
        skipped_count,
    }
}

/// 列出本地目录内容（含部分失败标记与跳过计数）。
///
/// 目录优先，其后按名称大小写不敏感升序（稳定排序，与远端 `list_dir` 同一
/// 呈现规则）。不会返回 `.` / `..`。路径不存在或不可读时返回底层 IO 错误
/// （调用方不得把失败当成空目录）。
///
/// 单个目录项的迭代错误或元数据读取失败（主 `symlink_metadata` 与
/// `DirEntry::metadata()` 均失败）会计入 `skipped_count` 并置 `partial = true`，
/// 其余可读条目仍正常返回。
pub fn list_dir_with_partial(path: impl AsRef<Path>) -> std::io::Result<LocalDirListingDto> {
    let path = path.as_ref();
    let listing = collect_dir_listing(path, std::fs::read_dir(path)?, |entry| {
        let entry_path = entry.path();
        let (attributes, metadata_failed) = describe_entry(
            &entry_path,
            std::fs::symlink_metadata(&entry_path),
            || entry.metadata(),
            || entry.file_type(),
        );
        let name = entry.file_name().to_string_lossy().into_owned();
        // 隐藏 = 名称以 `.` 开头，或（Windows）HIDDEN/SYSTEM 属性。
        let is_hidden = attributes.is_hidden || is_dot_name(&name);
        (
            LocalEntryDto {
                name,
                path: entry_path.to_string_lossy().into_owned(),
                is_dir: attributes.is_dir,
                is_file: attributes.is_file,
                size: attributes.size,
                mtime_secs: attributes.mtime_secs,
                is_symlink: attributes.is_symlink,
                is_hidden,
                is_readonly: attributes.is_readonly,
            },
            metadata_failed,
        )
    });
    Ok(listing)
}

/// 列出本地目录内容：目录优先，其后按名称大小写不敏感升序（稳定排序，
/// 与远端 `list_dir` 同一呈现规则）。不会返回 `.` / `..`。
///
/// 每条记录带 `is_hidden`（F5 Task 1）：名称以 `.` 开头，或 Windows 上
/// 带 HIDDEN/SYSTEM 属性。该标记只描述可见性，不改变列表内容与顺序；
/// 过滤与隐藏开关由前端按 contextKey 维护。
///
/// 此顺序是后端呈现基线；前端浏览器按用户选择的排序键重新排列（Task 15），
/// 不依赖本函数的原始顺序。路径不存在或不可读时返回底层 IO 错误（调用方
/// 不得把失败当成空目录）。
pub fn list_dir(path: impl AsRef<Path>) -> std::io::Result<Vec<LocalEntryDto>> {
    list_dir_with_partial(path).map(|listing| listing.entries)
}

/// Windows：拒绝任何已存在的链接类路径分量（符号链接/junction/mount point），
/// 防止递归下载经 reparse point 静默写入其他位置。非 Windows 不改变
/// `create_dir_all` 的常规语义（跟随符号链接由系统决定）。
#[cfg(windows)]
fn reject_link_traversal(path: &Path) -> std::io::Result<()> {
    let mut current = std::path::PathBuf::new();
    for component in path.components() {
        current.push(component);
        // Prefix/RootDir 不是可 stat 的完整路径；只检查 Normal 分量。
        if !matches!(component, std::path::Component::Normal(_)) {
            continue;
        }
        match std::fs::symlink_metadata(&current) {
            Ok(metadata) => {
                if is_link_like(&metadata) {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        "path traverses a symbolic link, junction or reparse point",
                    ));
                }
            }
            // 首个不存在的分量之后均不存在，可安全停止。
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => break,
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

#[cfg(not(windows))]
fn reject_link_traversal(_path: &Path) -> std::io::Result<()> {
    Ok(())
}

/// 创建本地目录（含所有父目录；已存在视为成功）。
///
/// 空路径与“路径已存在但不是目录”显式映射为清晰的 IO 错误；其余错误
/// 原样上抛，由命令层映射为 `AppError::Io`（前端保留原始原因）。
/// Windows 上拒绝沿链接类分量（符号链接/junction/mount point）创建或写入。
pub fn create_dir_all(path: impl AsRef<Path>) -> std::io::Result<()> {
    let path = path.as_ref();
    if path.as_os_str().is_empty() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "directory path is empty",
        ));
    }
    reject_link_traversal(path)?;
    if path.exists() && !path.is_dir() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::NotADirectory,
            "path exists and is not a directory",
        ));
    }
    std::fs::create_dir_all(path)?;
    if !path.is_dir() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::NotADirectory,
            "path exists and is not a directory",
        ));
    }
    Ok(())
}

/// 切换本地条目只读属性（F5 Task 4）。
///
/// - Windows：读取条目自身属性（`symlink_metadata`）后设置或清除
///   `FILE_ATTRIBUTE_READONLY`（`Permissions::set_readonly` + `set_permissions`）；
/// - 非 Windows：明确返回 `Unsupported`（只读属性切换不在支持范围），
///   不静默成功，也不修改 Unix 权限位；
/// - 链接类条目（符号链接/junction/reparse point）一律拒绝（不跟随目标，
///   避免把只读属性写到链接目标）；
/// - 空路径 `InvalidInput`；不存在/无权限原样上抛。
///
/// 已是目标状态时幂等成功；不实现 ACL/chown。
pub fn set_readonly(path: impl AsRef<Path>, readonly: bool) -> std::io::Result<()> {
    let path = path.as_ref();
    if path.as_os_str().is_empty() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "path is empty",
        ));
    }
    // 不跟随链接：属性写入目标必须是条目自身。
    let metadata = std::fs::symlink_metadata(path)?;
    if is_link_like(&metadata) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "refusing to change the read-only attribute of a symbolic link, junction or reparse point",
        ));
    }
    #[cfg(windows)]
    {
        let mut permissions = metadata.permissions();
        if permissions.readonly() == readonly {
            return Ok(());
        }
        permissions.set_readonly(readonly);
        std::fs::set_permissions(path, permissions)
    }
    #[cfg(not(windows))]
    {
        let _ = (path, metadata, readonly);
        Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "read-only attribute toggling is only supported on Windows",
        ))
    }
}

/// 系统拖入的本地条目（F5 Task 3）：只描述落下的真实路径，不跟随链接。
///
/// `is_symlink=true` 的条目（符号链接；Windows 另含 junction / reparse
/// point）由调用方跳过，不进入递归、不入队，避免越界读取与环路。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LocalProbeDto {
    /// 条目名（不含父目录）。
    pub name: String,
    /// 条目完整路径（命令入参原样回传，不做路径拼接）。
    pub path: String,
    /// 是否为目录（链接类条目恒为 false：不跟随）。
    pub is_dir: bool,
    /// 是否为普通文件（非目录/非链接必须由 `file_type().is_file()` 确认；
    /// FIFO/字符/块设备等特殊文件不会以 Ok 返回，见 [`probe_entry`]）。
    pub is_file: bool,
    /// 文件大小（字节）；目录为 0。
    pub size: u64,
    /// 是否为链接类条目（符号链接/junction/reparse point）。
    pub is_symlink: bool,
}

/// 校验系统传入的本地绝对路径（拖入探测与资源管理器显示共用）。
///
/// 拒绝：空串、NUL、相对路径、`.`/`..` 分量、Windows 设备命名空间
/// （`\\?\` / `\\.\`）以及没有文件名的根路径。只做语法校验，不访问
/// 文件系统；存在性与类型由 [`probe_entry`] / [`validate_reveal_target`]
/// 读取元数据决定。
pub fn validate_absolute_path(path: &str) -> std::io::Result<PathBuf> {
    if path.is_empty() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "path is empty",
        ));
    }
    if path.contains('\0') {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "path contains NUL",
        ));
    }
    let candidate = PathBuf::from(path);
    if !candidate.is_absolute() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "path must be absolute",
        ));
    }
    for component in candidate.components() {
        match component {
            Component::ParentDir | Component::CurDir => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "path contains relative components",
                ));
            }
            Component::Prefix(prefix) => {
                #[cfg(windows)]
                {
                    use std::path::Prefix;
                    if matches!(
                        prefix.kind(),
                        Prefix::Verbatim(_)
                            | Prefix::VerbatimUNC(_, _)
                            | Prefix::VerbatimDisk(_)
                            | Prefix::DeviceNS(_)
                    ) {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::InvalidInput,
                            "device paths are not supported",
                        ));
                    }
                }
                #[cfg(not(windows))]
                {
                    let _ = prefix;
                }
            }
            Component::RootDir | Component::Normal(_) => {}
        }
    }
    if candidate.file_name().is_none() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "path has no file name",
        ));
    }
    Ok(candidate)
}

/// 校验“目录”意图的本地绝对路径（F5 Task 5-1a 下载目录）。
///
/// 与 [`validate_absolute_path`] 的唯一差别是允许没有文件名的根路径：
/// `D:\`、`/`、UNC 根 `\\server\share` 都是合法下载目录。拒绝规则相同：
/// 空串、NUL、相对路径、`.`/`..` 分量、Windows 设备命名空间（`\\?\` /
/// `\\.\`）。只做语法校验，不访问文件系统；存在性/类型/可写性由
/// [`check_writable_dir`] 读取元数据与写入探测决定。
pub fn validate_absolute_directory(path: &str) -> std::io::Result<PathBuf> {
    if path.is_empty() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "path is empty",
        ));
    }
    if path.contains('\0') {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "path contains NUL",
        ));
    }
    let candidate = PathBuf::from(path);
    if !candidate.is_absolute() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "path must be absolute",
        ));
    }
    for component in candidate.components() {
        match component {
            Component::ParentDir | Component::CurDir => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "path contains relative components",
                ));
            }
            Component::Prefix(prefix) => {
                #[cfg(windows)]
                {
                    use std::path::Prefix;
                    if matches!(
                        prefix.kind(),
                        Prefix::Verbatim(_)
                            | Prefix::VerbatimUNC(_, _)
                            | Prefix::VerbatimDisk(_)
                            | Prefix::DeviceNS(_)
                    ) {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::InvalidInput,
                            "device paths are not supported",
                        ));
                    }
                }
                #[cfg(not(windows))]
                {
                    let _ = prefix;
                }
            }
            Component::RootDir | Component::Normal(_) => {}
        }
    }
    Ok(candidate)
}

/// 可写探测失败类别（命令层据此映射稳定错误码；不含路径）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WriteProbeFailure {
    /// 路径语法非法（空/相对/`.`/`..`/设备命名空间）。
    InvalidPath,
    /// 目标不存在。
    NotFound,
    /// 目标存在但不是目录。
    NotDirectory,
    /// 无法读取目标元数据（权限/磁盘不可访问）。
    AccessDenied,
    /// 目标目录内无法创建/写入/同步临时文件（不可写）。
    NotWritable,
    /// 其他探测失败（原因见 [`WriteProbeError::detail`]）。
    ProbeFailed,
}

/// 可写探测失败：类别 + 可选原因（原因不包含调用方路径）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WriteProbeError {
    failure: WriteProbeFailure,
    detail: Option<String>,
}

impl WriteProbeError {
    /// 构造探测失败；`detail` 用于 `probe-failed: <原因>`，必须不含路径。
    pub fn new(failure: WriteProbeFailure, detail: Option<String>) -> Self {
        Self { failure, detail }
    }

    /// 失败类别（稳定错误码的来源）。
    pub fn failure(&self) -> WriteProbeFailure {
        self.failure
    }

    /// 可选原因（`probe-failed: <原因>` 的来源）。
    pub fn detail(&self) -> Option<&str> {
        self.detail.as_deref()
    }

    /// 转为 `io::Error`（保留下层载荷，供 [`check_writable_dir`] 的调用方
    /// 按 `ErrorKind` 判断；精确分类用 [`Self::failure`]）。
    fn into_io_error(self) -> std::io::Error {
        let kind = match self.failure {
            WriteProbeFailure::InvalidPath => std::io::ErrorKind::InvalidInput,
            WriteProbeFailure::NotFound => std::io::ErrorKind::NotFound,
            WriteProbeFailure::NotDirectory => std::io::ErrorKind::NotADirectory,
            WriteProbeFailure::AccessDenied | WriteProbeFailure::NotWritable => {
                std::io::ErrorKind::PermissionDenied
            }
            WriteProbeFailure::ProbeFailed => std::io::ErrorKind::Other,
        };
        std::io::Error::new(kind, self)
    }
}

impl std::fmt::Display for WriteProbeError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self.detail.as_deref() {
            Some(detail) => formatter.write_str(detail),
            None => write!(formatter, "{:?}", self.failure),
        }
    }
}

impl std::error::Error for WriteProbeError {}

/// 探测文件序号：同进程并发或同纳秒调用仍生成唯一文件名。
static WRITE_PROBE_SEQUENCE: AtomicU64 = AtomicU64::new(0);

/// 目标目录内的唯一探测文件名（无路径分量：只在目标目录内创建）。
fn write_probe_file_name() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or(0);
    let sequence = WRITE_PROBE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    format!(
        ".tktermial-write-probe-{}-{nanos}-{sequence}",
        std::process::id()
    )
}

/// 元数据读取失败的阶段分类（不把路径写进错误）。
fn classify_metadata_error(error: std::io::Error) -> WriteProbeError {
    match error.kind() {
        std::io::ErrorKind::NotFound => WriteProbeError::new(WriteProbeFailure::NotFound, None),
        std::io::ErrorKind::NotADirectory => {
            WriteProbeError::new(WriteProbeFailure::NotDirectory, None)
        }
        std::io::ErrorKind::PermissionDenied => {
            WriteProbeError::new(WriteProbeFailure::AccessDenied, None)
        }
        _ => WriteProbeError::new(WriteProbeFailure::ProbeFailed, Some(error.to_string())),
    }
}

/// 探测文件创建/写入/同步失败的阶段分类。
fn classify_probe_write_error(error: std::io::Error) -> WriteProbeError {
    match error.kind() {
        std::io::ErrorKind::PermissionDenied
        | std::io::ErrorKind::ReadOnlyFilesystem
        | std::io::ErrorKind::StorageFull => {
            WriteProbeError::new(WriteProbeFailure::NotWritable, None)
        }
        std::io::ErrorKind::NotFound => WriteProbeError::new(WriteProbeFailure::NotFound, None),
        _ => WriteProbeError::new(WriteProbeFailure::ProbeFailed, Some(error.to_string())),
    }
}

/// 校验目录存在且可写（F5 Task 5-1a 下载目录探测）。
///
/// 顺序：语法校验（[`validate_absolute_directory`]）→ 读取元数据（不存在
/// `NotFound`、非目录 `NotADirectory`）→ 在目标目录内创建唯一临时文件、
/// 写入少量字节并 `sync_all`，随后删除（失败清理尽力而为）。
///
/// 探测文件只用随机文件名拼接到目标目录下，不跟随设备命名空间、不写到
/// 目标目录之外。错误以 `io::Error` 返回（分类见 [`check_writable_dir_detailed`]）。
pub fn check_writable_dir(path: &str) -> std::io::Result<()> {
    check_writable_dir_detailed(path).map_err(WriteProbeError::into_io_error)
}

/// [`check_writable_dir`] 的分类版本：命令层据此映射稳定错误码。
pub fn check_writable_dir_detailed(path: &str) -> Result<(), WriteProbeError> {
    let target = validate_absolute_directory(path)
        .map_err(|_| WriteProbeError::new(WriteProbeFailure::InvalidPath, None))?;
    let metadata = std::fs::metadata(&target).map_err(classify_metadata_error)?;
    if !metadata.is_dir() {
        return Err(WriteProbeError::new(WriteProbeFailure::NotDirectory, None));
    }
    let probe_path = target.join(write_probe_file_name());
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe_path)
        .map_err(classify_probe_write_error)?;
    let write_result = file
        .write_all(b"tktermial-write-probe")
        .and_then(|()| file.sync_all());
    drop(file);
    // 清理尽力而为：写入失败时也删除探测文件；删除结果在写入成功后才参与
    // 判定（避免覆盖真正的写入错误）。
    let cleanup_result = std::fs::remove_file(&probe_path);
    if let Err(error) = write_result {
        return Err(classify_probe_write_error(error));
    }
    if let Err(error) = cleanup_result {
        return Err(WriteProbeError::new(
            WriteProbeFailure::ProbeFailed,
            Some(format!("probe cleanup failed: {error}")),
        ));
    }
    Ok(())
}

/// 读取系统拖入条目的元数据（不跟随链接；不存在/不可读原样返回 IO 错误）。
///
/// 名称来自路径末段，供远端目标拼接前的单层名校验；路径不做规范化，
/// 避免改变用户实际拖入的对象。非目录、非链接类条目必须是普通文件
/// （`file_type().is_file()`）；FIFO/字符/块设备等特殊文件返回
/// `ErrorKind::Unsupported`，由命令层映射为稳定错误码 `unsupported-file-type`，
/// 前端跳过且不入队。
pub fn probe_entry(path: &str) -> std::io::Result<LocalProbeDto> {
    let candidate = validate_absolute_path(path)?;
    let metadata = std::fs::symlink_metadata(&candidate)?;
    let name = candidate
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let is_symlink = is_link_like(&metadata);
    let file_type = metadata.file_type();
    let (is_dir, is_file) = if is_symlink {
        // 链接类条目由调用方跳过；不读取目标、不跟随。
        (false, false)
    } else if file_type.is_dir() {
        (true, false)
    } else if file_type.is_file() {
        (false, true)
    } else {
        return Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "unsupported file type",
        ));
    };
    Ok(LocalProbeDto {
        name,
        path: candidate.to_string_lossy().into_owned(),
        is_dir,
        is_file,
        size: if is_dir { 0 } else { metadata.len() },
        is_symlink,
    })
}

/// 校验“在资源管理器中显示”的目标：绝对路径、存在、且不是 `.part` 临时
/// 文件（大小写不敏感，覆盖 Windows 文件名大小写不敏感语义）。
///
/// 返回稳定错误码（不含路径）：`invalid-path` / `not-found` / `part-file`；
/// 其他 IO 失败为 `reveal-failed: {原因}`。
pub fn validate_reveal_target(path: &str) -> Result<PathBuf, String> {
    let target = validate_absolute_path(path).map_err(|_| String::from("invalid-path"))?;
    let name = target
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    if name.to_ascii_lowercase().ends_with(".part") {
        return Err(String::from("part-file"));
    }
    std::fs::symlink_metadata(&target).map_err(|error| match error.kind() {
        std::io::ErrorKind::NotFound => String::from("not-found"),
        _ => format!("reveal-failed: {error}"),
    })?;
    Ok(target)
}

/// Windows `explorer.exe /select,` 参数：统一反斜杠，路径整体作为单个参数
/// 传递（不经 shell）。含逗号的路径受 Explorer 自身解析限制，属已知边界。
#[cfg(windows)]
fn select_argument(path: &Path) -> String {
    format!("/select,{}", path.to_string_lossy().replace('/', "\\"))
}

/// 在系统资源管理器中选中该本地路径（F5 Task 3 的拖出替代入口）。
///
/// Windows 调用 `explorer.exe /select,<path>`；非 Windows 明确返回
/// `unsupported-platform`，不伪造其他平台行为。调用方必须先通过
/// [`validate_reveal_target`]（存在性、`.part` 拒绝）；本函数不读取文件
/// 内容、不修改目标。
pub fn reveal_in_file_manager(path: &str) -> Result<(), String> {
    let target = validate_reveal_target(path)?;
    #[cfg(windows)]
    {
        let mut command = std::process::Command::new("explorer.exe");
        command.arg(select_argument(&target));
        command
            .spawn()
            .map_err(|error| format!("reveal-failed: {error}"))?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = target;
        Err(String::from("unsupported-platform"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    fn temp_dir(label: &str) -> std::path::PathBuf {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "tktermial-local-fs-{label}-{}-{unique}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    /// 尝试建立符号链接；Windows 未启用开发者模式时可能失败（跳过链接断言）。
    fn try_symlink(original: &Path, link: &Path, is_dir: bool) -> bool {
        #[cfg(windows)]
        {
            if is_dir {
                std::os::windows::fs::symlink_dir(original, link).is_ok()
            } else {
                std::os::windows::fs::symlink_file(original, link).is_ok()
            }
        }
        #[cfg(unix)]
        {
            let _ = is_dir;
            std::os::unix::fs::symlink(original, link).is_ok()
        }
        #[cfg(not(any(windows, unix)))]
        {
            let _ = (original, link, is_dir);
            false
        }
    }

    /// 尝试以 `mklink /J` 建立 junction；权限/环境不支持时返回 false。
    #[cfg(windows)]
    fn try_junction(target: &Path, link: &Path) -> bool {
        std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .map(|output| output.status.success())
            .unwrap_or(false)
    }

    #[test]
    fn list_dir_reports_file_and_directory_mtime() {
        let dir = temp_dir("mtime");
        std::fs::create_dir(dir.join("docs")).expect("create subdir");
        std::fs::write(dir.join("a.txt"), b"x").expect("write file");

        let entries = list_dir(&dir).expect("list dir");
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_secs();
        for name in ["docs", "a.txt"] {
            let entry = entries
                .iter()
                .find(|entry| entry.name == name)
                .unwrap_or_else(|| panic!("entry {name} present"));
            let mtime = entry
                .mtime_secs
                .unwrap_or_else(|| panic!("entry {name} has mtime"));
            assert!(mtime <= now, "mtime {mtime} not in the future");
            assert!(now - mtime < 300, "mtime {mtime} recent");
        }
        // F5 Task 3 R1：普通文件/目录的 is_file 标记（特殊文件由 probe 拒绝）。
        let file = entries
            .iter()
            .find(|entry| entry.name == "a.txt")
            .expect("file present");
        assert!(file.is_file, "regular file marked is_file");
        assert!(!file.is_dir);
        let directory = entries
            .iter()
            .find(|entry| entry.name == "docs")
            .expect("directory present");
        assert!(!directory.is_file, "directory is not is_file");
        assert!(directory.is_dir);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn system_time_to_secs_rejects_pre_epoch() {
        assert_eq!(system_time_to_secs(UNIX_EPOCH), Some(0));
        assert_eq!(
            system_time_to_secs(UNIX_EPOCH + Duration::from_secs(7)),
            Some(7)
        );
        assert_eq!(
            system_time_to_secs(UNIX_EPOCH - Duration::from_secs(1)),
            None
        );
    }

    #[test]
    fn dto_serializes_mtime_secs() {
        let dto = LocalEntryDto {
            name: String::from("a.txt"),
            path: String::from("/a.txt"),
            is_dir: false,
            is_file: true,
            size: 3,
            mtime_secs: Some(1_700_000_000),
            is_symlink: false,
            is_hidden: false,
            is_readonly: false,
        };
        let value = serde_json::to_value(dto).expect("serialize dto");
        assert_eq!(value["mtime_secs"], 1_700_000_000_u64);
        assert_eq!(value["is_symlink"], false);
        assert_eq!(value["is_file"], true);
        assert_eq!(value["is_readonly"], false);
    }

    // —— F5 Task 1：隐藏标记（点文件 / Windows 属性） ——

    #[test]
    fn list_dir_marks_dot_files_hidden() {
        let dir = temp_dir("hidden-dot");
        std::fs::write(dir.join(".hidden.txt"), b"x").expect("write dot file");
        std::fs::create_dir(dir.join(".hidden-dir")).expect("create dot dir");
        std::fs::write(dir.join("visible.txt"), b"x").expect("write visible file");

        let entries = list_dir(&dir).expect("list dir");
        let dot_file = entries
            .iter()
            .find(|entry| entry.name == ".hidden.txt")
            .expect("dot file present");
        assert!(dot_file.is_hidden, "dot file marked hidden");
        assert!(!dot_file.is_dir);
        let dot_dir = entries
            .iter()
            .find(|entry| entry.name == ".hidden-dir")
            .expect("dot dir present");
        assert!(dot_dir.is_hidden, "dot directory marked hidden");
        assert!(dot_dir.is_dir);
        let visible = entries
            .iter()
            .find(|entry| entry.name == "visible.txt")
            .expect("visible file present");
        assert!(!visible.is_hidden, "plain name not hidden");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn is_dot_name_only_matches_leading_dot() {
        assert!(is_dot_name(".gitignore"));
        assert!(is_dot_name("."));
        assert!(!is_dot_name("a.txt"));
        assert!(!is_dot_name("mid.dle"));
        assert!(!is_dot_name(""));
    }

    #[cfg(windows)]
    #[test]
    fn list_dir_marks_windows_hidden_and_system_attributes() {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::SetFileAttributesW;

        fn set_attributes(path: &Path, attributes: u32) -> bool {
            let wide: Vec<u16> = path
                .as_os_str()
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            // SAFETY: path 以 NUL 结尾，缓冲区在调用期间有效。
            unsafe { SetFileAttributesW(wide.as_ptr(), attributes) != 0 }
        }

        const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
        const FILE_ATTRIBUTE_SYSTEM: u32 = 0x4;

        let dir = temp_dir("hidden-attrs");
        let hidden = dir.join("hidden.txt");
        let system = dir.join("system.txt");
        let plain = dir.join("plain.txt");
        for path in [&hidden, &system, &plain] {
            std::fs::write(path, b"x").expect("write file");
        }
        if !set_attributes(&hidden, FILE_ATTRIBUTE_HIDDEN)
            || !set_attributes(&system, FILE_ATTRIBUTE_SYSTEM)
        {
            // 文件系统/权限不支持属性写入：条件跳过（点文件规则已单独覆盖）。
            eprintln!("skip windows hidden attribute test: SetFileAttributesW unavailable");
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }

        let entries = list_dir(&dir).expect("list dir");
        let hidden_entry = entries
            .iter()
            .find(|entry| entry.name == "hidden.txt")
            .expect("hidden file present");
        assert!(hidden_entry.is_hidden, "HIDDEN attribute marked");
        let system_entry = entries
            .iter()
            .find(|entry| entry.name == "system.txt")
            .expect("system file present");
        assert!(system_entry.is_hidden, "SYSTEM attribute marked");
        let plain_entry = entries
            .iter()
            .find(|entry| entry.name == "plain.txt")
            .expect("plain file present");
        assert!(!plain_entry.is_hidden, "plain file not hidden");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn local_entry_dto_serializes_hidden_flag() {
        let dto = LocalEntryDto {
            name: String::from(".env"),
            path: String::from("/.env"),
            is_dir: false,
            is_file: true,
            size: 1,
            mtime_secs: None,
            is_symlink: false,
            is_hidden: true,
            is_readonly: false,
        };
        let value = serde_json::to_value(dto).expect("serialize dto");
        assert_eq!(value["is_hidden"], true);
    }

    // —— F5 Task 4：本地只读属性（展示 + Windows 切换） ——

    /// 列表透传只读标记：只读文件 true，普通文件 false；还原后可再次切换。
    #[test]
    #[allow(clippy::permissions_set_readonly_false)] // 仅用于 Windows 清理临时只读文件
    fn list_dir_reports_readonly_attribute() {
        let dir = temp_dir("readonly-list");
        let readonly = dir.join("readonly.txt");
        let writable = dir.join("writable.txt");
        std::fs::write(&readonly, b"x").expect("write readonly file");
        std::fs::write(&writable, b"x").expect("write writable file");
        let mut permissions = std::fs::metadata(&readonly)
            .expect("readonly metadata")
            .permissions();
        permissions.set_readonly(true);
        std::fs::set_permissions(&readonly, permissions).expect("mark readonly");

        let entries = list_dir(&dir).expect("list dir");
        let readonly_entry = entries
            .iter()
            .find(|entry| entry.name == "readonly.txt")
            .expect("readonly entry present");
        assert!(readonly_entry.is_readonly, "read-only entry flagged");
        let writable_entry = entries
            .iter()
            .find(|entry| entry.name == "writable.txt")
            .expect("writable entry present");
        assert!(!writable_entry.is_readonly, "writable entry not flagged");

        // Windows 上删除只读文件前需清除属性（Unix 需要父目录写权限）。
        let mut permissions = std::fs::metadata(&readonly)
            .expect("readonly metadata")
            .permissions();
        permissions.set_readonly(false);
        let _ = std::fs::set_permissions(&readonly, permissions);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn set_readonly_rejects_empty_missing_and_links() {
        let error = set_readonly("", true).expect_err("empty path rejected");
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput);

        let dir = temp_dir("readonly-missing");
        let missing = dir.join("missing.txt");
        let error = set_readonly(&missing, true).expect_err("missing path rejected");
        assert_eq!(error.kind(), std::io::ErrorKind::NotFound);

        // 链接类条目不跟随：属性写入必须落在条目自身。
        let target = dir.join("target.txt");
        std::fs::write(&target, b"x").expect("write target");
        let link = dir.join("link.txt");
        if try_symlink(&target, &link, false) {
            let error = set_readonly(&link, true).expect_err("link rejected");
            assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied);
            assert!(
                error.to_string().contains("symbolic link"),
                "error must state the link rejection: {error}"
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn set_readonly_toggles_windows_attribute_and_is_idempotent() {
        let dir = temp_dir("readonly-toggle");
        let file = dir.join("a.txt");
        std::fs::write(&file, b"x").expect("write file");

        set_readonly(&file, true).expect("set read-only");
        assert!(
            std::fs::metadata(&file)
                .expect("metadata")
                .permissions()
                .readonly(),
            "read-only attribute set"
        );
        // 幂等：已是只读再次设置成功。
        set_readonly(&file, true).expect("read-only is idempotent");

        set_readonly(&file, false).expect("clear read-only");
        assert!(
            !std::fs::metadata(&file)
                .expect("metadata")
                .permissions()
                .readonly(),
            "read-only attribute cleared"
        );
        set_readonly(&file, false).expect("writable is idempotent");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(not(windows))]
    #[test]
    fn set_readonly_is_unsupported_on_non_windows() {
        let dir = temp_dir("readonly-unsupported");
        let file = dir.join("a.txt");
        std::fs::write(&file, b"x").expect("write file");
        let error = set_readonly(&file, true).expect_err("non-windows rejects");
        assert_eq!(error.kind(), std::io::ErrorKind::Unsupported);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn list_dir_marks_file_and_directory_symlinks() {
        let dir = temp_dir("symlink");
        std::fs::write(dir.join("a.txt"), b"payload").expect("write file");
        std::fs::create_dir(dir.join("real-dir")).expect("create dir");
        let file_link = dir.join("link.txt");
        let dir_link = dir.join("link-dir");
        let file_ok = try_symlink(&dir.join("a.txt"), &file_link, false);
        let dir_ok = try_symlink(&dir.join("real-dir"), &dir_link, true);
        if !file_ok || !dir_ok {
            // Windows 未启用开发者模式：无法创建符号链接，行为由纯规则测试覆盖。
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }

        let entries = list_dir(&dir).expect("list dir");
        let link = entries
            .iter()
            .find(|entry| entry.name == "link.txt")
            .expect("file symlink present");
        assert!(link.is_symlink, "file symlink flagged");
        assert!(!link.is_dir, "file symlink is not a directory");
        // 展示元数据来自链接目标（保持既有浏览语义）。
        assert_eq!(link.size, 7);

        let link_dir = entries
            .iter()
            .find(|entry| entry.name == "link-dir")
            .expect("directory symlink present");
        assert!(link_dir.is_symlink, "directory symlink flagged");
        assert!(link_dir.is_dir, "directory symlink browsable as directory");

        let plain = entries
            .iter()
            .find(|entry| entry.name == "a.txt")
            .expect("plain file present");
        assert!(!plain.is_symlink, "plain file not flagged");

        // 断链：不使整目录失败，仍标记为符号链接。
        let broken = dir.join("broken-link");
        if try_symlink(&dir.join("missing-target"), &broken, false) {
            let entries = list_dir(&dir).expect("list dir with broken link");
            let broken = entries
                .iter()
                .find(|entry| entry.name == "broken-link")
                .expect("broken link present");
            assert!(broken.is_symlink, "broken symlink flagged");
            assert!(!broken.is_dir, "broken symlink not a directory");
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn windows_junction_is_marked_and_create_dir_refuses_link_traversal() {
        let dir = temp_dir("junction");
        let target = dir.join("real-target");
        std::fs::create_dir(&target).expect("create junction target");
        let junction = dir.join("junction");
        if !try_junction(&target, &junction) {
            // 无权限/文件系统不支持 junction：条件跳过（测试仍通过但未覆盖）。
            eprintln!("skip windows junction test: mklink /J unavailable");
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }

        let entries = list_dir(&dir).expect("list dir with junction");
        let entry = entries
            .iter()
            .find(|entry| entry.name == "junction")
            .expect("junction entry present");
        assert!(entry.is_symlink, "junction/reparse point marked");
        assert!(entry.is_dir, "junction target is a browsable directory");

        // create_dir_all 拒绝在 junction 自身及任何后代上创建（不得穿透写）。
        let error = create_dir_all(&junction).expect_err("junction target refused");
        assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied);
        let nested = junction.join("child");
        let error = create_dir_all(&nested).expect_err("junction descendant refused");
        assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied);
        assert!(
            !target.join("child").exists(),
            "must not create through junction"
        );

        let _ = std::fs::remove_dir(&junction);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn create_dir_all_builds_nested_directories_and_is_idempotent() {
        let dir = temp_dir("create");
        let nested = dir.join("中文 目录").join("deep").join("empty");
        create_dir_all(&nested).expect("create nested dirs");
        assert!(nested.is_dir(), "nested directory exists");

        // 已存在目录视为成功（递归下载/上传合并语义）。
        create_dir_all(&nested).expect("existing dir is accepted");

        let file = dir.join("occupied.txt");
        std::fs::write(&file, b"x").expect("write file");
        let error = create_dir_all(&file).expect_err("file target rejected");
        assert_eq!(error.kind(), std::io::ErrorKind::NotADirectory);

        let error = create_dir_all("").expect_err("empty path rejected");
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput);

        let _ = std::fs::remove_dir_all(&dir);
    }

    // —— F5 Task 0：本地根（盘符）枚举 ——

    #[cfg(windows)]
    #[test]
    fn roots_from_mask_maps_only_present_drives() {
        // 位 0/2/3/25 = A/C/D/Z：未置位的 B、E 等盘不得出现。
        let mask = 1 | (1 << 2) | (1 << 3) | (1 << 25);
        let roots = roots_from_mask(mask);
        let paths: Vec<&str> = roots.iter().map(|root| root.path.as_str()).collect();
        assert_eq!(paths, vec!["A:\\", "C:\\", "D:\\", "Z:\\"]);
        let names: Vec<&str> = roots.iter().map(|root| root.name.as_str()).collect();
        assert_eq!(names, vec!["A:", "C:", "D:", "Z:"]);
        assert!(
            !roots.iter().any(|root| root.path.starts_with('B')),
            "absent drives are not returned"
        );
    }

    #[cfg(windows)]
    #[test]
    fn roots_from_mask_omits_absent_drives() {
        // 只有 C 盘可用时不得为其他盘符生成条目（不按 A-Z exists 猜测）。
        let roots = roots_from_mask(1 << 2);
        assert_eq!(roots.len(), 1);
        assert_eq!(roots[0].path, "C:\\");
        assert_eq!(roots[0].name, "C:");
    }

    #[cfg(windows)]
    #[test]
    fn list_roots_reports_available_windows_drives() {
        let roots = list_roots().expect("enumerate logical drives");
        // 运行中的 Windows 至少有一个系统盘。
        assert!(!roots.is_empty(), "at least one logical drive is available");
        for root in &roots {
            assert_eq!(root.path.len(), 3, "path is drive-root form: {root:?}");
            let bytes = root.path.as_bytes();
            assert!(bytes[0].is_ascii_uppercase(), "drive letter A-Z: {root:?}");
            assert_eq!(bytes[1], b':', "colon after drive letter: {root:?}");
            assert_eq!(bytes[2], b'\\', "trailing backslash: {root:?}");
            assert_eq!(
                root.name,
                root.path[..2].to_string(),
                "name matches drive letter: {root:?}"
            );
        }
    }

    #[cfg(not(windows))]
    #[test]
    fn list_roots_returns_posix_root() {
        let roots = list_roots().expect("posix root");
        assert_eq!(roots.len(), 1);
        assert_eq!(roots[0].name, "/");
        assert_eq!(roots[0].path, "/");
    }

    #[test]
    fn local_root_dto_serializes_name_and_path() {
        let root = LocalRootDto {
            name: String::from("C:"),
            path: String::from("C:\\"),
        };
        let value = serde_json::to_value(root).expect("serialize root");
        assert_eq!(value["name"], "C:");
        assert_eq!(value["path"], "C:\\");
    }

    // —— F5 Task 0 R3：单条目元数据失败不得中止整个目录 ——

    fn denied() -> std::io::Error {
        std::io::Error::new(std::io::ErrorKind::PermissionDenied, "denied")
    }

    #[test]
    fn describe_entry_falls_back_to_dir_entry_metadata() {
        let dir = temp_dir("entry-meta-fallback");
        let file = dir.join("a.txt");
        std::fs::write(&file, b"abc").expect("write file");

        let (attributes, metadata_failed) = describe_entry(
            &file,
            Err(denied()),
            || std::fs::metadata(&file),
            || Err(std::io::Error::other("file type fallback must not run")),
        );
        assert!(!metadata_failed, "cached metadata fallback succeeded");
        assert!(!attributes.is_dir, "regular file not a directory");
        assert_eq!(attributes.size, 3);
        assert!(!attributes.is_symlink);
        assert!(attributes.mtime_secs.is_some(), "cached metadata has mtime");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn describe_entry_falls_back_to_file_type_conservatively() {
        let dir = temp_dir("entry-type-fallback");
        let file = dir.join("a.txt");
        let sub = dir.join("sub");
        std::fs::write(&file, b"x").expect("write file");
        std::fs::create_dir(&sub).expect("create subdir");

        let file_type =
            |path: &Path| std::fs::symlink_metadata(path).map(|metadata| metadata.file_type());
        let (file_attributes, file_meta_failed) = describe_entry(
            &file,
            Err(denied()),
            || Err(std::io::Error::other("no cached metadata")),
            || file_type(&file),
        );
        assert!(file_meta_failed, "metadata errors must flag partial");
        assert!(!file_attributes.is_dir);
        assert!(file_attributes.is_file, "regular file type kept");
        assert!(!file_attributes.is_symlink);
        assert_eq!(file_attributes.size, 0);
        assert_eq!(file_attributes.mtime_secs, None);

        let (dir_attributes, dir_meta_failed) = describe_entry(
            &sub,
            Err(denied()),
            || Err(std::io::Error::other("no cached metadata")),
            || file_type(&sub),
        );
        assert!(dir_meta_failed, "metadata errors must flag partial");
        assert!(dir_attributes.is_dir);
        assert!(!dir_attributes.is_file, "directory is not is_file");
        // 无法读取属性时目录按链接类保守处理，递归上传不得穿透未知链接。
        assert!(dir_attributes.is_symlink);
        assert_eq!(dir_attributes.size, 0);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn describe_entry_keeps_unknown_entry_as_non_directory_link() {
        let (attributes, metadata_failed) = describe_entry(
            Path::new("unknown-entry"),
            Err(denied()),
            || Err(denied()),
            || Err(denied()),
        );
        assert!(metadata_failed, "all metadata paths failed");
        assert!(!attributes.is_dir);
        assert!(attributes.is_symlink);
        assert_eq!(attributes.size, 0);
        assert_eq!(attributes.mtime_secs, None);
    }

    #[test]
    fn collect_dir_listing_counts_iter_and_metadata_errors_and_serializes_camel_case() {
        let make_entry = |name: &str, is_dir: bool| LocalEntryDto {
            name: name.to_string(),
            path: format!("C:\\test\\{name}"),
            is_dir,
            is_file: !is_dir,
            size: 0,
            mtime_secs: None,
            is_symlink: false,
            is_hidden: false,
            is_readonly: false,
        };

        let items = vec![
            Ok((make_entry("z.txt", false), false)),
            Err(denied()),
            Ok((make_entry("docs", true), false)),
            Ok((make_entry("a-degraded.txt", false), true)),
        ];
        let listing = collect_dir_listing(Path::new("C:\\test"), items, |entry| entry);
        assert!(listing.partial);
        assert_eq!(listing.skipped_count, 2);
        let names: Vec<&str> = listing.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["docs", "a-degraded.txt", "z.txt"]);

        let json = serde_json::to_value(&listing).expect("serialize listing");
        assert_eq!(json["partial"], serde_json::json!(true));
        assert_eq!(json["skippedCount"], serde_json::json!(2));
        assert!(json["entries"].is_array());
        assert!(json.get("skipped_count").is_none());

        let clean = collect_dir_listing(
            Path::new("C:\\test"),
            vec![Ok((make_entry("ok.txt", false), false))],
            |entry| entry,
        );
        assert!(!clean.partial);
        assert_eq!(clean.skipped_count, 0);
        assert_eq!(clean.entries.len(), 1);
    }

    // —— F5 Task 3：系统拖入探测与“在资源管理器中显示”校验 ——

    #[test]
    fn validate_absolute_path_rejects_empty_relative_and_traversal() {
        for invalid in ["", "relative.txt", "../escape.txt", "./local.txt"] {
            let error = validate_absolute_path(invalid).expect_err("invalid path rejected");
            assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput);
        }
        let nul = format!("/tmp/a{}b", '\0');
        let error = validate_absolute_path(&nul).expect_err("NUL rejected");
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput);
    }

    #[test]
    fn validate_absolute_path_rejects_roots_without_file_name() {
        #[cfg(windows)]
        let roots = ["C:\\", "C:/", "\\\\server\\share"];
        #[cfg(not(windows))]
        let roots = ["/"];
        for root in roots {
            let error = validate_absolute_path(root).expect_err("root rejected");
            assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput);
        }
    }

    #[cfg(windows)]
    #[test]
    fn validate_absolute_path_rejects_windows_device_paths_and_drive_relative() {
        for invalid in [r"\\?\C:\temp\a.txt", r"\\.\PhysicalDrive0", "C:a.txt"] {
            let error = validate_absolute_path(invalid).expect_err("device/drive-relative rejected");
            assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput);
        }
        let accepted = validate_absolute_path(r"C:\temp\a.txt").expect("drive path accepted");
        assert!(accepted.is_absolute());
    }

    #[test]
    fn probe_entry_reports_file_and_directory_without_following_links() {
        let dir = temp_dir("probe");
        let file = dir.join("a.txt");
        std::fs::write(&file, b"hello").expect("write file");
        let sub = dir.join("sub");
        std::fs::create_dir(&sub).expect("create subdir");

        let file_probe = probe_entry(&file.to_string_lossy()).expect("probe file");
        assert_eq!(file_probe.name, "a.txt");
        assert!(!file_probe.is_dir);
        assert!(file_probe.is_file, "regular file marked is_file");
        assert!(!file_probe.is_symlink);
        assert_eq!(file_probe.size, 5);
        assert_eq!(file_probe.path, file.to_string_lossy());

        let dir_probe = probe_entry(&sub.to_string_lossy()).expect("probe dir");
        assert_eq!(dir_probe.name, "sub");
        assert!(dir_probe.is_dir);
        assert!(!dir_probe.is_file, "directory is not is_file");
        assert!(!dir_probe.is_symlink);
        assert_eq!(dir_probe.size, 0);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn probe_entry_rejects_special_file_types() {
        let dir = temp_dir("probe-fifo");
        let fifo = dir.join("pipe");
        let created = std::process::Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .map(|status| status.success())
            .unwrap_or(false);
        if !created {
            eprintln!("skip fifo test: mkfifo unavailable");
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }
        let error = probe_entry(&fifo.to_string_lossy()).expect_err("fifo rejected");
        assert_eq!(error.kind(), std::io::ErrorKind::Unsupported);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn probe_entry_reports_missing_path_as_not_found() {
        let dir = temp_dir("probe-missing");
        let missing = dir.join("missing.txt");
        let error = probe_entry(&missing.to_string_lossy()).expect_err("missing rejected");
        assert_eq!(error.kind(), std::io::ErrorKind::NotFound);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn probe_entry_flags_links_as_symlink() {
        let dir = temp_dir("probe-link");
        let target = dir.join("a.txt");
        std::fs::write(&target, b"x").expect("write file");
        let link = dir.join("link.txt");
        if !try_symlink(&target, &link, false) {
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }
        let probe = probe_entry(&link.to_string_lossy()).expect("probe link");
        assert!(probe.is_symlink, "symlink flagged");
        assert!(!probe.is_dir, "link not treated as directory");
        assert!(!probe.is_file, "link not treated as regular file");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn validate_reveal_target_rejects_part_files_and_missing_targets() {
        let dir = temp_dir("reveal");
        let part = dir.join("a.7.part");
        std::fs::write(&part, b"x").expect("write part");
        assert_eq!(
            validate_reveal_target(&part.to_string_lossy()).expect_err("part rejected"),
            "part-file"
        );
        let upper = dir.join("A.PART");
        std::fs::write(&upper, b"x").expect("write upper part");
        assert_eq!(
            validate_reveal_target(&upper.to_string_lossy()).expect_err("part rejected"),
            "part-file"
        );

        let missing = dir.join("missing.txt");
        assert_eq!(
            validate_reveal_target(&missing.to_string_lossy()).expect_err("missing rejected"),
            "not-found"
        );
        assert_eq!(
            validate_reveal_target("relative.txt").expect_err("relative rejected"),
            "invalid-path"
        );
        assert_eq!(
            validate_reveal_target("").expect_err("empty rejected"),
            "invalid-path"
        );

        let file = dir.join("ok.txt");
        std::fs::write(&file, b"x").expect("write file");
        assert_eq!(
            validate_reveal_target(&file.to_string_lossy()).expect("valid target"),
            file
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn select_argument_uses_backslashes_and_single_argument() {
        let argument = select_argument(Path::new("C:/Users/a b/file.txt"));
        assert_eq!(argument, r"/select,C:\Users\a b\file.txt");
    }

    // —— F5 Task 5-1a：下载目录可写探测 ——

    #[test]
    fn validate_absolute_directory_accepts_roots_and_absolute_dirs() {
        #[cfg(windows)]
        let accepted = [r"C:\", "C:/", r"\\server\share", r"\\server\share\sub"];
        #[cfg(not(windows))]
        let accepted = ["/", "/tmp/downloads"];
        for path in accepted {
            let target = validate_absolute_directory(path).expect("absolute directory accepted");
            assert!(target.is_absolute(), "path stays absolute: {path}");
        }
    }

    #[test]
    fn validate_absolute_directory_rejects_empty_relative_and_traversal() {
        for invalid in ["", "relative", "../escape", "./local", "a/b"] {
            let error =
                validate_absolute_directory(invalid).expect_err("invalid directory rejected");
            assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput);
        }
        let nul = format!("/tmp/a{}b", '\0');
        let error = validate_absolute_directory(&nul).expect_err("NUL rejected");
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidInput);
    }

    #[cfg(windows)]
    #[test]
    fn validate_absolute_directory_rejects_device_namespaces_and_drive_relative() {
        for invalid in [
            r"\\?\C:\temp",
            r"\\?\UNC\server\share",
            r"\\.\PhysicalDrive0",
            "C:",
            "C:temp",
        ] {
            let error =
                validate_absolute_directory(invalid).expect_err("device/drive-relative rejected");
            assert_eq!(
                error.kind(),
                std::io::ErrorKind::InvalidInput,
                "path: {invalid}"
            );
        }
    }

    #[test]
    fn check_writable_dir_succeeds_and_leaves_no_residue() {
        let dir = temp_dir("writable-ok");
        check_writable_dir(&dir.to_string_lossy()).expect("temp dir is writable");
        // 探测文件必须落在目标目录内并被删除：目录保持为空。
        let entries: Vec<_> = std::fs::read_dir(&dir)
            .expect("read probe dir")
            .map(|entry| entry.expect("entry").file_name())
            .collect();
        assert!(entries.is_empty(), "no probe residue: {entries:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn check_writable_dir_rejects_missing_file_and_relative_paths() {
        let dir = temp_dir("writable-errors");
        let missing = dir.join("missing");
        let missing_error =
            check_writable_dir(&missing.to_string_lossy()).expect_err("missing rejected");
        assert_eq!(missing_error.kind(), std::io::ErrorKind::NotFound);

        let file = dir.join("a.txt");
        std::fs::write(&file, b"x").expect("write file");
        let file_error = check_writable_dir(&file.to_string_lossy()).expect_err("file rejected");
        assert_eq!(file_error.kind(), std::io::ErrorKind::NotADirectory);

        for invalid in ["", "relative", "../escape"] {
            let error = check_writable_dir(invalid).expect_err("relative rejected");
            assert_eq!(
                error.kind(),
                std::io::ErrorKind::InvalidInput,
                "path: {invalid}"
            );
        }

        #[cfg(windows)]
        {
            let device = check_writable_dir(r"\\?\C:\temp").expect_err("device rejected");
            assert_eq!(device.kind(), std::io::ErrorKind::InvalidInput);
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn check_writable_dir_detailed_reports_stable_phases_without_paths() {
        let dir = temp_dir("writable-detailed");
        let missing = dir.join("missing");
        let missing_error =
            check_writable_dir_detailed(&missing.to_string_lossy()).expect_err("missing rejected");
        assert_eq!(missing_error.failure(), WriteProbeFailure::NotFound);

        let file = dir.join("a.txt");
        std::fs::write(&file, b"x").expect("write file");
        let file_error =
            check_writable_dir_detailed(&file.to_string_lossy()).expect_err("file rejected");
        assert_eq!(file_error.failure(), WriteProbeFailure::NotDirectory);

        let relative_error =
            check_writable_dir_detailed("relative").expect_err("relative rejected");
        assert_eq!(relative_error.failure(), WriteProbeFailure::InvalidPath);
        // 错误文案不携带调用方路径（稳定错误码由命令层生成）。
        assert!(!relative_error.to_string().contains("relative"));

        check_writable_dir_detailed(&dir.to_string_lossy()).expect("temp dir writable");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn check_writable_dir_reports_read_only_directory_when_enforced() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_dir("writable-denied");
        let readonly = std::fs::Permissions::from_mode(0o555);
        std::fs::set_permissions(&dir, readonly).expect("set read-only permissions");
        let result = check_writable_dir(&dir.to_string_lossy());
        let restore = std::fs::Permissions::from_mode(0o755);
        std::fs::set_permissions(&dir, restore).expect("restore permissions");
        match result {
            Ok(()) => eprintln!("skip read-only assertion: process can still write (root?)"),
            Err(error) => assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied),
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
