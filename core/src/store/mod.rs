//! 本地持久化层：书签、分组与快捷命令。
//!
//! 落盘策略（计划固定）：serde_json + 原子写（先写同目录临时文件并刷盘，
//! 再 rename 覆盖目标文件），存储路径由调用方传入。
//!
//! 书签与分组共用同一个 JSON 文档文件 `{"bookmarks": [...], "groups": [...]}`，
//! 且同进程内加载到同一路径的所有 store 实例共享同一份内存文档
//! （路径注册表 + `Arc<Mutex<StoreDoc>>`）。由此保证跨 store 内存一致：
//! 删除分组置空书签 `group_id` 后，书签 store 的后续 `save`/`upsert` 不会
//! 用旧内存副本把已置空的引用写回；两个 store 的全部变更与落盘都在同一
//! 文档锁内完成，并发写盘不会互相覆盖（同时免去 save 的重复读盘）。
//!
//! 快捷命令使用独立文件 `quick_commands.json` 与独立文档/写锁，见
//! [`quick_commands`]。进程异常终止可能遗留同目录 `.tmp`；后续写入使用新的
//! 唯一临时名，不复用、不自动清理。应用为单实例桌面程序，本层不实现跨进程锁。
//!
//! 各 store 的统一语义：
//! - `load`：文件缺失时得到空存储（首次启动引导）；文件存在但无法解析时
//!   返回 [`StoreError::Corrupt`]；同进程内同路径重复加载复用已加载文档。
//! - `upsert` / `delete`：修改共享文档后立即原子落盘。
//! - `save`：把当前共享内存文档整体原子落盘。
//! - 外部进程对存储文件的修改不感知（M0 单实例桌面应用前提）。

mod bookmarks;
mod groups;
mod quick_commands;

pub use bookmarks::BookmarkStore;
pub use groups::GroupStore;
pub use quick_commands::{
    MAX_QUICK_COMMAND_CHARS, MAX_QUICK_COMMAND_DESCRIPTION_CHARS, MAX_QUICK_COMMAND_NAME_CHARS,
    MAX_QUICK_COMMANDS, QUICK_COMMANDS_SCHEMA_VERSION, QuickCommandStore, QuickCommandStoreError,
    QuickCommandValidationError, QuickCommandsCorruptionNotice, QuickCommandsStatus,
    validate_quick_command, validate_quick_commands,
};

use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use uuid::Uuid;

use crate::fs_guard::{self, FsGuardError};
use crate::model::{Bookmark, Group};

/// 当前书签/分组文档格式版本。
pub const STORE_SCHEMA_VERSION: u32 = 2;

/// schema 升级前备份标签。
pub(crate) const STORE_BACKUP_TAG_SCHEMA: &str = "schema";
const STORE_ALLOWED_BACKUP_TAGS: &[&str] = &[STORE_BACKUP_TAG_SCHEMA];

/// 供 `store` 与三份新规范存储共享的 `serde_json::Value` 顶层对象版本探测结果。
pub(crate) enum SchemaProbe {
    /// 顶层对象缺失 `"schema_version"` 键。
    Missing,
    /// `"schema_version"` 为精确无符号整数且命中允许列表。
    Supported(u32),
    /// `"schema_version"` 存在但非法或不在允许列表内（保留脱敏 JSON 值）。
    Unsupported(serde_json::Value),
}

/// 解析 JSON 字节并探测顶层对象的 `"schema_version"` 字段。
///
/// - 非法 JSON 或非顶层对象 → `Err(serde_json::Error)`（视为 `Corrupt`）；
/// - `"schema_version"` 为精确无符号整数且命中 `allowed` → `Ok(SchemaProbe::Supported(v))`；
/// - 缺键 → `Ok(SchemaProbe::Missing)`；
/// - 其他任何值（`0`、未来版本、字符串 `"3"`、浮点 `3.0`、布尔 `true`、`null`、负数、溢出）
///   → `Ok(SchemaProbe::Unsupported(val))`。
pub(crate) fn probe_schema_version_object(
    bytes: &[u8],
    allowed: &[u64],
) -> Result<SchemaProbe, serde_json::Error> {
    let value: serde_json::Value = serde_json::from_slice(bytes)?;
    let Some(obj) = value.as_object() else {
        return Err(serde::de::Error::custom("expected top-level json object"));
    };
    match obj.get("schema_version") {
        None => Ok(SchemaProbe::Missing),
        Some(v) => match v.as_u64() {
            Some(n) if allowed.contains(&n) => Ok(SchemaProbe::Supported(n as u32)),
            _ => Ok(SchemaProbe::Unsupported(v.clone())),
        },
    }
}

/// 将不支持的版本 JSON 值格式化为有界字符串（仅用于 UI 只读提示）。
pub(crate) fn format_unsupported_version(value: &serde_json::Value) -> String {
    let raw = match value {
        serde_json::Value::String(s) => s.clone(),
        other => other.to_string(),
    };
    const MAX_CHARS: usize = 64;
    if raw.chars().count() <= MAX_CHARS {
        raw
    } else {
        raw.chars().take(MAX_CHARS).collect()
    }
}

/// 存储状态快照（供 `bookmarks_store_status` IPC 与设置页展示）。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoreStatusSnapshot {
    pub schema_version: u32,
    pub read_only: bool,
    pub unsupported_version: Option<String>,
    pub upgrade_backup_file: Option<String>,
}

/// 存储层错误。
#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    /// 存储文件读写失败。
    #[error("store io error: {0}")]
    Io(#[from] std::io::Error),
    /// 存储文件内容无法解析（损坏）。
    #[error("store file is corrupt: {0}")]
    Corrupt(#[from] serde_json::Error),
    /// 存储文档版本不支持或非法（只读保护，绝不隔离/覆写原文件）。
    #[error("store schema version unsupported")]
    UnsupportedVersion,
    /// 当前因加载到不支持的版本而处于只读保护态，拒绝一切写入。
    #[error("store is read-only due to unsupported schema version")]
    ReadOnlyUnsupportedVersion,
    /// 目标路径或其祖先为符号链接 / Windows 重解析点。
    #[error("store path is a reparse point or symlink")]
    ReparsePoint,
}

/// 以 Uuid 为主键的内存集合：保持插入顺序，附带 id 下标索引。
/// `Clone` 供写盘失败时回滚内存快照（元素均为不含秘密的可克隆值）。
#[derive(Clone)]
struct Collection<T: HasId> {
    vec: Vec<T>,
    index: HashMap<Uuid, usize>,
}

/// 集合元素的主键访问；存储元素均为可克隆的值类型。
trait HasId: Clone {
    fn id(&self) -> Uuid;
}

impl HasId for Bookmark {
    fn id(&self) -> Uuid {
        self.id
    }
}

impl HasId for Group {
    fn id(&self) -> Uuid {
        self.id
    }
}

impl<T: HasId> Collection<T> {
    fn new(vec: Vec<T>) -> Self {
        let index = vec.iter().enumerate().map(|(i, item)| (item.id(), i)).collect();
        Self { vec, index }
    }

    /// 全部元素（插入顺序的克隆）。
    fn list(&self) -> Vec<T> {
        self.vec.clone()
    }

    /// 新增或按 id 原位覆盖。
    fn upsert(&mut self, item: T) {
        match self.index.get(&item.id()) {
            Some(&i) => self.vec[i] = item,
            None => {
                self.index.insert(item.id(), self.vec.len());
                self.vec.push(item);
            }
        }
    }

    /// 按 id 删除；id 不存在时为无操作。删除后重建下标索引。
    fn delete(&mut self, id: Uuid) {
        if let Some(i) = self.index.remove(&id) {
            self.vec.remove(i);
            self.index = self
                .vec
                .iter()
                .enumerate()
                .map(|(j, item)| (item.id(), j))
                .collect();
        }
    }

    /// 全部元素的可变切片（保持原顺序；索引键为 id，元素字段的修改不影响索引）。
    fn items_mut(&mut self) -> &mut [T] {
        &mut self.vec
    }
}

impl<T: HasId> Default for Collection<T> {
    fn default() -> Self {
        Self::new(Vec::new())
    }
}

// 落盘序列化仅写有序 Vec，反序列化时重建 id 索引。
impl<T: HasId + Serialize> Serialize for Collection<T> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.vec.serialize(serializer)
    }
}

impl<'de, T: HasId + Deserialize<'de>> Deserialize<'de> for Collection<T> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Ok(Self::new(Vec::<T>::deserialize(deserializer)?))
    }
}

fn default_store_schema_version() -> u32 {
    1
}

/// 存储文件的内存文档；同路径的所有 store 实例共享同一份。
#[derive(Serialize, Deserialize)]
struct StoreDoc {
    #[serde(default = "default_store_schema_version")]
    schema_version: u32,
    #[serde(default)]
    bookmarks: Collection<Bookmark>,
    #[serde(default)]
    groups: Collection<Group>,
    /// 顶层未知字段保真（避免未来小版本新增顶层字段被静默丢弃）。
    #[serde(default, flatten)]
    extra: serde_json::Map<String, serde_json::Value>,
}

impl Default for StoreDoc {
    fn default() -> Self {
        Self {
            schema_version: STORE_SCHEMA_VERSION,
            bookmarks: Collection::default(),
            groups: Collection::default(),
            extra: serde_json::Map::new(),
        }
    }
}

/// 共享文档运行态（含只读保护与升级前备份状态）。
struct StoreDocState {
    doc: StoreDoc,
    read_only: bool,
    unsupported_version: Option<serde_json::Value>,
    loaded_schema_version: Option<u32>,
    upgrade_backup_done: bool,
    upgrade_backup_file: Option<String>,
}

impl StoreDocState {
    fn status_snapshot(&self) -> StoreStatusSnapshot {
        StoreStatusSnapshot {
            schema_version: self.doc.schema_version,
            read_only: self.read_only,
            unsupported_version: self
                .unsupported_version
                .as_ref()
                .map(format_unsupported_version),
            upgrade_backup_file: self.upgrade_backup_file.clone(),
        }
    }
}

type SharedDoc = Arc<Mutex<StoreDocState>>;

/// 路径 → 共享文档注册表（Weak 引用：全部实例释放后条目自动消失）。
/// 键为调用方传入的路径原样；访问同一文件的不同路径拼写视为不同文档，
/// 调用方应始终以同一路径表达式加载同一存储文件。
static SHARED_DOCS: OnceLock<Mutex<HashMap<PathBuf, Weak<Mutex<StoreDocState>>>>> = OnceLock::new();

fn map_fs_guard_error(err: FsGuardError) -> StoreError {
    match err {
        FsGuardError::ReparsePoint => StoreError::ReparsePoint,
        other => StoreError::Io(std::io::Error::other(other.to_string())),
    }
}

fn ensure_path_safe(path: &Path) -> Result<(), StoreError> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        match fs_guard::ensure_no_reparse_ancestors(parent) {
            Ok(()) | Err(FsGuardError::NotFound) => {}
            Err(e) => return Err(map_fs_guard_error(e)),
        }
    }
    fs_guard::ensure_not_reparse_file(path).map_err(map_fs_guard_error)
}

enum LoadedDocOutcome {
    State(Box<StoreDocState>),
    Unsupported(serde_json::Value),
}

/// 读取存储文档并探测顶层 `schema_version`；文件缺失视为空 v2 文档。
fn load_doc_outcome(path: &Path) -> Result<LoadedDocOutcome, StoreError> {
    ensure_path_safe(path)?;
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(LoadedDocOutcome::State(Box::new(StoreDocState {
                doc: StoreDoc::default(),
                read_only: false,
                unsupported_version: None,
                loaded_schema_version: None,
                upgrade_backup_done: true,
                upgrade_backup_file: None,
            })));
        }
        Err(e) => return Err(e.into()),
    };

    let loaded_version = match probe_schema_version_object(&bytes, &[1, 2])? {
        SchemaProbe::Missing => 1,
        SchemaProbe::Supported(v) => v,
        SchemaProbe::Unsupported(raw) => return Ok(LoadedDocOutcome::Unsupported(raw)),
    };

    let mut doc: StoreDoc = serde_json::from_slice(&bytes)?;
    doc.schema_version = loaded_version;
    Ok(LoadedDocOutcome::State(Box::new(StoreDocState {
        doc,
        read_only: false,
        unsupported_version: None,
        loaded_schema_version: Some(loaded_version),
        upgrade_backup_done: loaded_version >= STORE_SCHEMA_VERSION,
        upgrade_backup_file: None,
    })))
}

/// 单一工厂函数：仅读盘一次并让 `BookmarkStore` 与 `GroupStore` 共享同一个 `StoreDocState`。
///
/// 当遇到非法/未来 `schema_version` 时，**不报错阻塞启动**，而是构建 `read_only = true`
/// 的共享 `StoreDocState`（内存空集合、保留原文件字节不动），两个 store 均持同一 `Arc`。
pub fn load_shared_stores(path: &Path) -> Result<(BookmarkStore, GroupStore), StoreError> {
    let registry = SHARED_DOCS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut registry = registry.lock().expect("doc registry poisoned");
    let shared = if let Some(weak) = registry.get(path)
        && let Some(doc) = weak.upgrade()
    {
        doc
    } else {
        let state = match load_doc_outcome(path)? {
            LoadedDocOutcome::State(s) => *s,
            LoadedDocOutcome::Unsupported(raw) => StoreDocState {
                doc: StoreDoc::default(),
                read_only: true,
                unsupported_version: Some(raw),
                loaded_schema_version: None,
                upgrade_backup_done: true,
                upgrade_backup_file: None,
            },
        };
        let doc: SharedDoc = Arc::new(Mutex::new(state));
        registry.insert(path.to_path_buf(), Arc::downgrade(&doc));
        doc
    };
    Ok((
        BookmarkStore::from_shared(path.to_path_buf(), Arc::clone(&shared)),
        GroupStore::from_shared(path.to_path_buf(), shared),
    ))
}

/// 取得（或首次创建）`path` 对应的共享内存文档；首次创建时从磁盘读取。
///
/// 若该路径已由 [`load_shared_stores`] 登记（含只读保护态），直接复用同一共享实例；
/// 否则若首次读盘遇非法/未来 `schema_version`，返回 [`StoreError::UnsupportedVersion`]。
fn shared_doc(path: &Path) -> Result<SharedDoc, StoreError> {
    let registry = SHARED_DOCS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut registry = registry.lock().expect("doc registry poisoned");
    if let Some(weak) = registry.get(path)
        && let Some(doc) = weak.upgrade()
    {
        return Ok(doc);
    }
    let state = match load_doc_outcome(path)? {
        LoadedDocOutcome::State(s) => *s,
        LoadedDocOutcome::Unsupported(_) => return Err(StoreError::UnsupportedVersion),
    };
    let doc: SharedDoc = Arc::new(Mutex::new(state));
    registry.insert(path.to_path_buf(), Arc::downgrade(&doc));
    Ok(doc)
}

fn ensure_schema_upgrade_backup_locked_with<F>(
    path: &Path,
    state: &mut StoreDocState,
    backup_fn: F,
) -> Result<(), StoreError>
where
    F: FnOnce(&Path) -> Result<Option<PathBuf>, FsGuardError>,
{
    if state.read_only {
        return Err(StoreError::ReadOnlyUnsupportedVersion);
    }
    if state.loaded_schema_version != Some(1) || state.upgrade_backup_done {
        return Ok(());
    }
    match backup_fn(path).map_err(map_fs_guard_error)? {
        Some(backup_path) => {
            state.upgrade_backup_done = true;
            state.upgrade_backup_file = backup_path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned());
        }
        None => {
            state.upgrade_backup_done = true;
        }
    }
    Ok(())
}

/// 若原盘文件存在且加载版本为 v1（缺省按 1 读）且尚未备份，则先生成 `.bak-schema-<unix_ms>[-<n>]`。
/// 调用方需持有 `StoreDocState` 锁。
fn ensure_schema_upgrade_backup_locked(
    path: &Path,
    state: &mut StoreDocState,
) -> Result<(), StoreError> {
    ensure_schema_upgrade_backup_locked_with(path, state, |p| {
        fs_guard::ensure_upgrade_backup_copy(p, STORE_BACKUP_TAG_SCHEMA, STORE_ALLOWED_BACKUP_TAGS)
    })
}

/// 进程内自增序号，保证同一次调用使用独占的临时文件名。
static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// 同目录唯一临时路径：文件名 + 进程 id + 进程内序号（并发写不互撞）。
fn unique_tmp_path(path: &Path) -> std::io::Result<PathBuf> {
    let file_name = path.file_name().ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "store path has no file name")
    })?;
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    Ok(path.with_file_name(format!(
        "{}.{}.{}.tmp",
        file_name.to_string_lossy(),
        std::process::id(),
        seq
    )))
}

/// 原子写入：`create_new` 写同目录唯一临时文件并刷盘，再 rename 覆盖目标文件
/// （同目录保证同一卷，rename 在 Windows 上亦可覆盖既有文件）。任一失败都
/// 尽力删除本次创建的 `.tmp`，磁盘不留残留。
pub fn write_bytes_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = unique_tmp_path(path)?;
    write_bytes_to_tmp(path, &tmp, bytes)
}

/// 以指定临时文件完成原子写（测试可固定临时名验证 `create_new` 不覆盖）。
fn write_bytes_to_tmp(path: &Path, tmp: &Path, bytes: &[u8]) -> std::io::Result<()> {
    // 临时名已被占用时直接失败（不覆盖他人文件，也无需清理）。
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(tmp)?;
    let mut result = file.write_all(bytes).and_then(|()| file.sync_all());
    drop(file);
    if result.is_ok() {
        result = std::fs::rename(tmp, path);
    }
    if result.is_err() {
        let _ = std::fs::remove_file(tmp);
    }
    result
}

/// 原子写入存储文档（全部 10 个真实写入口的唯一落盘收口）：
/// 1. 持锁最先检查 `state.read_only` → 拒绝 `ReadOnlyUnsupportedVersion`；
/// 2. 校验路径及其祖先非重解析点；
/// 3. 若从 v1 首次升级写入，先生成 `.bak-schema-<unix_ms>[-<n>]`（失败中止且不写盘）；
/// 4. 写入 `schema_version = 2`（失败恢复内存 `schema_version`）。
fn write_doc_atomic(path: &Path, state: &mut StoreDocState) -> Result<(), StoreError> {
    if state.read_only {
        return Err(StoreError::ReadOnlyUnsupportedVersion);
    }
    ensure_path_safe(path)?;
    ensure_schema_upgrade_backup_locked(path, state)?;

    let previous_version = state.doc.schema_version;
    state.doc.schema_version = STORE_SCHEMA_VERSION;
    let json = match serde_json::to_string_pretty(&state.doc) {
        Ok(j) => j,
        Err(e) => {
            state.doc.schema_version = previous_version;
            return Err(e.into());
        }
    };
    if let Err(e) = write_bytes_atomic(path, json.as_bytes()) {
        state.doc.schema_version = previous_version;
        return Err(e.into());
    }
    state.loaded_schema_version = Some(STORE_SCHEMA_VERSION);
    state.upgrade_backup_done = true;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;
    use std::path::PathBuf;
    use std::sync::{Arc, Barrier};
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock before epoch")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "tktermial-store-g1-{label}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn tmp_entries(dir: &Path) -> Vec<String> {
        std::fs::read_dir(dir)
            .expect("read temp dir")
            .map(|entry| {
                entry
                    .expect("dir entry")
                    .file_name()
                    .to_string_lossy()
                    .into_owned()
            })
            .filter(|name| name.ends_with(".tmp"))
            .collect()
    }

    /// 临时名含进程 id 且进程内序号保证唯一（并发写不互撞）。
    #[test]
    fn temp_names_are_unique_and_include_pid() {
        let dir = temp_dir("tmp-names");
        let target = dir.join("bookmarks.json");
        let pid = std::process::id().to_string();
        let mut seen = HashSet::new();
        for _ in 0..64 {
            let tmp = unique_tmp_path(&target).expect("unique temp path");
            let name = tmp.file_name().expect("temp file name").to_string_lossy().into_owned();
            assert!(name.contains(&pid), "临时名必须含进程 id: {name}");
            assert!(seen.insert(name.clone()), "临时名不得重复: {name}");
        }
        assert!(tmp_entries(&dir).is_empty(), "仅命名不得创建文件");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `create_new`：预留的临时名已存在时拒绝写入，不覆盖既有文件、不删它。
    #[test]
    fn create_new_never_overwrites_reserved_tmp() {
        let dir = temp_dir("tmp-reserved");
        let target = dir.join("bookmarks.json");
        let reserved = dir.join("bookmarks.json.reserved.tmp");
        std::fs::write(&reserved, b"keep").expect("reserve temp path");

        let err = write_bytes_to_tmp(&target, &reserved, b"payload")
            .expect_err("create_new must refuse an existing temp file");
        assert_eq!(err.kind(), std::io::ErrorKind::AlreadyExists);
        assert_eq!(
            std::fs::read(&reserved).expect("read reserved"),
            b"keep",
            "不得覆盖既有临时文件"
        );
        assert!(!target.exists(), "目标不得被替换");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 原子写失败（目标被目录占用）清理本次 `.tmp`，不留残留。
    #[test]
    fn write_failure_leaves_no_tmp_files() {
        let dir = temp_dir("tmp-failure");
        let target = dir.join("bookmarks.json");
        std::fs::create_dir(&target).expect("block target with directory");

        assert!(write_bytes_atomic(&target, b"payload").is_err());
        assert!(tmp_entries(&dir).is_empty(), "失败后不得遗留 .tmp");

        std::fs::remove_dir(&target).expect("unblock target");
        write_bytes_atomic(&target, b"payload").expect("write recovers");
        assert!(tmp_entries(&dir).is_empty(), "成功后不得遗留 .tmp");
        assert_eq!(std::fs::read(&target).expect("read target"), b"payload");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 并发原子写：全部成功、最终内容为某一次完整写入、无 `.tmp` 残留。
    #[test]
    fn concurrent_writes_use_unique_temps_and_leave_one_document() {
        let dir = temp_dir("tmp-concurrent");
        let target = dir.join("bookmarks.json");
        let payloads: Vec<Vec<u8>> = (0..4).map(|i| format!("payload-{i}-{}", "x".repeat(512)).into_bytes()).collect();
        let barrier = Arc::new(Barrier::new(payloads.len()));

        let mut handles = Vec::new();
        for payload in payloads.clone() {
            let target = target.clone();
            let barrier = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                barrier.wait();
                write_bytes_atomic(&target, &payload)
            }));
        }
        for handle in handles {
            handle.join().expect("writer thread").expect("atomic write");
        }

        let content = std::fs::read(&target).expect("read final document");
        assert!(
            payloads.contains(&content),
            "最终文件必须是某一次完整写入（不得交错）"
        );
        assert!(tmp_entries(&dir).is_empty(), "并发写后不得遗留 .tmp");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 既有语义不变：文档原子写可读回，且可覆盖既有文件。
    #[test]
    fn write_doc_atomic_roundtrips_and_overwrites() {
        let dir = temp_dir("doc-roundtrip");
        let path = dir.join("bookmarks.json");
        let mut state = StoreDocState {
            doc: StoreDoc::default(),
            read_only: false,
            unsupported_version: None,
            loaded_schema_version: None,
            upgrade_backup_done: true,
            upgrade_backup_file: None,
        };
        write_doc_atomic(&path, &mut state).expect("initial write");
        let restored = match load_doc_outcome(&path).expect("read back") {
            LoadedDocOutcome::State(s) => s,
            LoadedDocOutcome::Unsupported(_) => panic!("expected v2 state"),
        };
        assert_eq!(restored.doc.schema_version, STORE_SCHEMA_VERSION);
        assert!(restored.doc.bookmarks.list().is_empty());
        assert!(restored.doc.groups.list().is_empty());

        // 二次覆盖写：既有目标被原子替换，不报错、无残留。
        write_doc_atomic(&path, &mut state).expect("overwrite existing file");
        assert!(tmp_entries(&dir).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn make_bookmark(name: &str) -> Bookmark {
        Bookmark {
            id: Uuid::new_v4(),
            name: String::from(name),
            group_id: None,
            host: String::from("127.0.0.1"),
            port: 22,
            username: String::from("ops"),
            credential_id: None,
            color: None,
            favorite: false,
            last_connected_at: None,
            tunnels: Vec::new(),
        }
    }

    fn make_group(name: &str) -> Group {
        Group {
            id: Uuid::new_v4(),
            name: String::from(name),
            parent_id: None,
        }
    }

    fn schema_backups(dir: &Path) -> Vec<String> {
        std::fs::read_dir(dir)
            .unwrap()
            .filter_map(|e| {
                let name = e.ok()?.file_name().to_string_lossy().into_owned();
                if name.starts_with("bookmarks.json.bak-schema-") {
                    Some(name)
                } else {
                    None
                }
            })
            .collect()
    }

    #[test]
    fn v1_upgrade_creates_single_backup_and_preserves_top_level_extra() {
        let dir = temp_dir("v1-upgrade");
        let path = dir.join("bookmarks.json");
        let v1_json = serde_json::json!({
            "bookmarks": [],
            "groups": [],
            "future_meta": { "a": 1, "note": "keep-me" }
        });
        let raw_v1 = serde_json::to_vec_pretty(&v1_json).unwrap();
        std::fs::write(&path, &raw_v1).unwrap();

        let (bm, grp) = load_shared_stores(&path).expect("load v1");
        assert_eq!(bm.store_status_snapshot().schema_version, 1);
        assert!(!bm.store_status_snapshot().read_only);
        assert!(schema_backups(&dir).is_empty(), "读盘不得触发升级备份");

        // 并发 upsert 仅产生 1 份 .bak-schema-* 备份。
        let bm_arc = Arc::new(bm);
        let barrier = Arc::new(Barrier::new(4));
        let mut handles = Vec::new();
        for i in 0..4 {
            let b = Arc::clone(&bm_arc);
            let bar = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                bar.wait();
                b.upsert(make_bookmark(&format!("h-{i}"))).unwrap();
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        let baks = schema_backups(&dir);
        assert_eq!(baks.len(), 1, "并发写入仅生成 1 份升级备份: {baks:?}");
        assert_eq!(std::fs::read(dir.join(&baks[0])).unwrap(), raw_v1);
        assert_eq!(bm_arc.store_status_snapshot().schema_version, 2);
        assert_eq!(
            bm_arc.store_status_snapshot().upgrade_backup_file.as_deref(),
            Some(baks[0].as_str())
        );

        // 再次写入与删除分组不重复备份，且顶层未知字段与已知字段边界正确。
        grp.upsert(make_group("prod")).unwrap();
        assert_eq!(schema_backups(&dir).len(), 1);
        let persisted: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(persisted["schema_version"], 2);
        assert_eq!(persisted["future_meta"], serde_json::json!({ "a": 1, "note": "keep-me" }));

        let locked = bm_arc.doc.lock().unwrap();
        assert!(!locked.doc.extra.contains_key("schema_version"));
        assert!(!locked.doc.extra.contains_key("bookmarks"));
        assert!(!locked.doc.extra.contains_key("groups"));
        assert!(locked.doc.extra.contains_key("future_meta"));
        drop(locked);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn schema_version_probe_matrix_protects_all_ten_write_entries() {
        let cases = [
            serde_json::json!({ "schema_version": 0, "bookmarks": [], "groups": [] }),
            serde_json::json!({ "schema_version": 3, "bookmarks": [], "groups": [] }),
            serde_json::json!({ "schema_version": 99, "bookmarks": [], "groups": [] }),
            serde_json::json!({ "schema_version": "3", "bookmarks": [], "groups": [] }),
            serde_json::json!({ "schema_version": 3.0, "bookmarks": [], "groups": [] }),
            serde_json::json!({ "schema_version": true, "bookmarks": [], "groups": [] }),
            serde_json::json!({ "schema_version": null, "bookmarks": [], "groups": [] }),
            serde_json::json!({ "schema_version": u64::MAX, "bookmarks": [], "groups": [] }),
        ];

        for (idx, raw) in cases.iter().enumerate() {
            let dir = temp_dir(&format!("unsupported-{idx}"));
            let path = dir.join("bookmarks.json");
            let bytes = serde_json::to_vec(raw).unwrap();
            std::fs::write(&path, &bytes).unwrap();

            let (bm, grp) = load_shared_stores(&path).expect("shared load stays read-only");
            let status = bm.store_status_snapshot();
            assert!(status.read_only, "case must be read-only: {raw}");
            assert!(status.unsupported_version.is_some());
            assert_eq!(grp.store_status_snapshot(), status);

            // 全部 10 个真实写入口均必须返回 ReadOnlyUnsupportedVersion。
            let id = Uuid::new_v4();
            assert!(matches!(
                bm.upsert(make_bookmark("x")),
                Err(StoreError::ReadOnlyUnsupportedVersion)
            ));
            assert!(matches!(
                bm.delete(id),
                Err(StoreError::ReadOnlyUnsupportedVersion)
            ));
            assert!(matches!(
                bm.clear_credential(id),
                Err(StoreError::ReadOnlyUnsupportedVersion)
            ));
            assert!(matches!(
                bm.clear_all_credential_references(),
                Err(StoreError::ReadOnlyUnsupportedVersion)
            ));
            assert!(matches!(
                bm.touch_last_connected(id, 42),
                Err(StoreError::ReadOnlyUnsupportedVersion)
            ));
            assert!(matches!(
                bm.transact_import::<StoreError, _>(|_, _| Ok((vec![], vec![]))),
                Err(StoreError::ReadOnlyUnsupportedVersion)
            ));
            assert!(matches!(
                bm.save(),
                Err(StoreError::ReadOnlyUnsupportedVersion)
            ));
            assert!(matches!(
                grp.upsert(make_group("g")),
                Err(StoreError::ReadOnlyUnsupportedVersion)
            ));
            assert!(matches!(
                grp.delete(id),
                Err(StoreError::ReadOnlyUnsupportedVersion)
            ));
            assert!(matches!(
                grp.save(),
                Err(StoreError::ReadOnlyUnsupportedVersion)
            ));

            assert_eq!(std::fs::read(&path).unwrap(), bytes, "原字节不得被改写");
            assert!(schema_backups(&dir).is_empty(), "不得产生 .bak-schema-*");
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn transact_import_runs_schema_backup_before_import_backup_and_rolls_back_on_error() {
        let dir = temp_dir("import-order");
        let path = dir.join("bookmarks.json");
        let v1_bytes = serde_json::to_vec(&serde_json::json!({
            "bookmarks": [],
            "groups": []
        }))
        .unwrap();
        std::fs::write(&path, &v1_bytes).unwrap();

        let (bm, _grp) = load_shared_stores(&path).unwrap();

        // 空导入集合：不产生任何备份、不写盘。
        bm.transact_import_with_backup::<StoreError, _, _>(
            |_, _| Ok((vec![], vec![])),
            || panic!("import backup must not run for empty import"),
        )
        .unwrap();
        assert!(schema_backups(&dir).is_empty());

        // 非空导入：模拟 .bak-import-* 失败 -> .bak-schema-* 已先执行，业务内存回滚且磁盘仍为 v1。
        let mut events = Vec::new();
        let err = bm.transact_import_with_backup::<StoreError, _, _>(
            |_, _| Ok((vec![make_group("g1")], vec![make_bookmark("b1")])),
            || {
                events.push("import_backup");
                assert_eq!(
                    schema_backups(&dir).len(),
                    1,
                    ".bak-schema-* 必须在 .bak-import-* 之前生成"
                );
                Err(StoreError::Io(std::io::Error::other("import backup failed")))
            },
        );
        assert!(err.is_err());
        assert_eq!(events, vec!["import_backup"]);
        assert!(bm.list().is_empty(), "备份失败时内存必须保持空");
        assert_eq!(std::fs::read(&path).unwrap(), v1_bytes, "磁盘仍保持原 v1");

        // 第二次非空导入成功：写入 v2。
        bm.transact_import_with_backup::<StoreError, _, _>(
            |_, _| Ok((vec![make_group("g1")], vec![make_bookmark("b1")])),
            || Ok(()),
        )
        .unwrap();
        assert_eq!(bm.list().len(), 1);
        let persisted: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(persisted["schema_version"], 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_and_non_object_json_return_corrupt_not_unsupported() {
        let dir = temp_dir("corrupt");
        let path = dir.join("bookmarks.json");
        for bad in [b"{broken".as_slice(), b"[]".as_slice(), b"\"str\"".as_slice()] {
            std::fs::write(&path, bad).unwrap();
            assert!(matches!(load_shared_stores(&path), Err(StoreError::Corrupt(_))));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn v1_upgrade_backup_failure_aborts_and_preserves_original() {
        let dir = temp_dir("backup-fail");
        let path = dir.join("bookmarks.json");
        let raw_v1 = br#"{"bookmarks":[],"groups":[]}"#;
        std::fs::write(&path, raw_v1).unwrap();

        let (bm, _grp) = load_shared_stores(&path).unwrap();
        let mut state = bm.doc.lock().unwrap();
        let err = ensure_schema_upgrade_backup_locked_with(&path, &mut state, |p| {
            fs_guard::ensure_upgrade_backup_copy_with(
                p,
                STORE_BACKUP_TAG_SCHEMA,
                STORE_ALLOWED_BACKUP_TAGS,
                |_src, _dst| Err(std::io::Error::other("injected disk full")),
            )
        });
        assert!(matches!(err, Err(StoreError::Io(_))));
        assert!(!state.upgrade_backup_done);
        assert!(state.upgrade_backup_file.is_none());
        assert_eq!(state.doc.schema_version, 1);
        drop(state);

        assert!(schema_backups(&dir).is_empty(), "半截备份已清理");
        assert_eq!(std::fs::read(&path).unwrap(), raw_v1, "原 v1 字节不变");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn shared_readonly_unsupported_reused_while_alive_and_isolated_per_path() {
        let dir_unsupported = temp_dir("shared-ro-a");
        let path_unsupported = dir_unsupported.join("bookmarks.json");
        std::fs::write(
            &path_unsupported,
            br#"{"schema_version":99,"bookmarks":[],"groups":[]}"#,
        )
        .unwrap();

        let dir_other = temp_dir("shared-ro-b");
        let path_other = dir_other.join("bookmarks.json");
        std::fs::write(
            &path_other,
            br#"{"schema_version":2,"bookmarks":[],"groups":[]}"#,
        )
        .unwrap();

        // load_shared_stores 返回值存活期间，BookmarkStore::load / GroupStore::load 复用只读实例。
        {
            let (bm, grp) = load_shared_stores(&path_unsupported).expect("shared ro ok");
            let bm2 = BookmarkStore::load(&path_unsupported).expect("reuse ro bookmark store");
            let grp2 = GroupStore::load(&path_unsupported).expect("reuse ro group store");
            assert!(bm.store_status_snapshot().read_only);
            assert!(bm2.store_status_snapshot().read_only);
            assert!(grp.store_status_snapshot().read_only);
            assert!(grp2.store_status_snapshot().read_only);
            assert!(matches!(
                bm2.upsert(make_bookmark("blocked")),
                Err(StoreError::ReadOnlyUnsupportedVersion)
            ));
            assert!(matches!(
                grp2.upsert(make_group("blocked")),
                Err(StoreError::ReadOnlyUnsupportedVersion)
            ));

            // 跨不同路径不污染：另一合法 v2 文件仍正常可读写。
            let (other_bm, _other_grp) = load_shared_stores(&path_other).expect("other v2 ok");
            assert!(!other_bm.store_status_snapshot().read_only);
            other_bm.upsert(make_bookmark("ok")).expect("other path writable");
        }

        // 全部实例 drop 后 Weak 释放，重新直接调 BookmarkStore::load / GroupStore::load 返回 UnsupportedVersion。
        assert!(matches!(
            BookmarkStore::load(&path_unsupported),
            Err(StoreError::UnsupportedVersion)
        ));
        assert!(matches!(
            GroupStore::load(&path_unsupported),
            Err(StoreError::UnsupportedVersion)
        ));

        let _ = std::fs::remove_dir_all(&dir_unsupported);
        let _ = std::fs::remove_dir_all(&dir_other);
    }
}
