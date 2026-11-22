//! 本地目录读取（M2a Task 4）：`local_list_dir` 命令的数据源。
//!
//! 只做文件系统枚举与排序，不触碰传输队列；不存在/无权限等错误原样以
//! `std::io::Error` 上抛，由命令层映射为 `AppError::Io`。

use std::path::Path;

use serde::Serialize;

/// 本地目录条目（前端本地浏览器行）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LocalEntryDto {
    /// 条目名（不含父目录）。
    pub name: String,
    /// 条目完整路径。
    pub path: String,
    /// 是否为目录。
    pub is_dir: bool,
    /// 文件大小（字节）；目录为平台元数据值（通常 0 或目录项大小）。
    pub size: u64,
}

/// 列出本地目录内容：目录优先，其后按名称大小写不敏感升序（稳定排序，
/// 与远端 `list_dir` 同一呈现规则）。不会返回 `.` / `..`。
///
/// 路径不存在或不可读时返回底层 IO 错误（调用方不得把失败当成空目录）。
pub fn list_dir(path: impl AsRef<Path>) -> std::io::Result<Vec<LocalEntryDto>> {
    let path = path.as_ref();
    let mut entries = Vec::new();
    for entry in std::fs::read_dir(path)? {
        let entry = entry?;
        let metadata = entry.metadata()?;
        entries.push(LocalEntryDto {
            name: entry.file_name().to_string_lossy().into_owned(),
            path: entry.path().to_string_lossy().into_owned(),
            is_dir: metadata.is_dir(),
            size: metadata.len(),
        });
    }
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(entries)
}
