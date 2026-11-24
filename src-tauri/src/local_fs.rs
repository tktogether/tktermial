//! 本地目录读取（M2a Task 4）：`local_list_dir` 命令的数据源。
//!
//! 只做文件系统枚举与排序，不触碰传输队列；不存在/无权限等错误原样以
//! `std::io::Error` 上抛，由命令层映射为 `AppError::Io`。

use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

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
    /// 修改时间（自 Unix 纪元起的秒数）；文件与目录均取元数据值，
    /// 无法读取或早于 Unix 纪元时缺省（前端显示 `—` 并排在末尾）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mtime_secs: Option<u64>,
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

/// 列出本地目录内容：目录优先，其后按名称大小写不敏感升序（稳定排序，
/// 与远端 `list_dir` 同一呈现规则）。不会返回 `.` / `..`。
///
/// 此顺序是后端呈现基线；前端浏览器按用户选择的排序键重新排列（Task 15），
/// 不依赖本函数的原始顺序。路径不存在或不可读时返回底层 IO 错误（调用方
/// 不得把失败当成空目录）。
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
            mtime_secs: modified_secs(&metadata),
        });
    }
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(entries)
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
            size: 3,
            mtime_secs: Some(1_700_000_000),
        };
        let value = serde_json::to_value(dto).expect("serialize dto");
        assert_eq!(value["mtime_secs"], 1_700_000_000_u64);
    }
}
