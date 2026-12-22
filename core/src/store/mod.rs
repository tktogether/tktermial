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

use crate::model::{Bookmark, Group};

/// 存储层错误。
#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    /// 存储文件读写失败。
    #[error("store io error: {0}")]
    Io(#[from] std::io::Error),
    /// 存储文件内容无法解析（损坏）。
    #[error("store file is corrupt: {0}")]
    Corrupt(#[from] serde_json::Error),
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

/// 存储文件的内存文档；同路径的所有 store 实例共享同一份。
#[derive(Default, Serialize, Deserialize)]
struct StoreDoc {
    #[serde(default)]
    bookmarks: Collection<Bookmark>,
    #[serde(default)]
    groups: Collection<Group>,
}

type SharedDoc = Arc<Mutex<StoreDoc>>;

/// 路径 → 共享文档注册表（Weak 引用：全部实例释放后条目自动消失）。
/// 键为调用方传入的路径原样；访问同一文件的不同路径拼写视为不同文档，
/// 调用方应始终以同一路径表达式加载同一存储文件。
static SHARED_DOCS: OnceLock<Mutex<HashMap<PathBuf, Weak<Mutex<StoreDoc>>>>> = OnceLock::new();

/// 取得（或首次创建）`path` 对应的共享内存文档；首次创建时从磁盘读取。
fn shared_doc(path: &Path) -> Result<SharedDoc, StoreError> {
    let registry = SHARED_DOCS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut registry = registry.lock().expect("doc registry poisoned");
    if let Some(weak) = registry.get(path)
        && let Some(doc) = weak.upgrade()
    {
        return Ok(doc);
    }
    let doc: SharedDoc = Arc::new(Mutex::new(read_doc(path)?));
    registry.insert(path.to_path_buf(), Arc::downgrade(&doc));
    Ok(doc)
}

/// 读取存储文档；文件缺失视为空文档。
fn read_doc(path: &Path) -> Result<StoreDoc, StoreError> {
    match std::fs::read(path) {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(StoreDoc::default()),
        Err(e) => Err(e.into()),
    }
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

/// 原子写入存储文档：先序列化（序列化失败不创建临时文件），再原子写。
/// 调用方需持有文档锁，保证序列化快照与写盘顺序一致。
fn write_doc_atomic(path: &Path, doc: &StoreDoc) -> Result<(), StoreError> {
    let json = serde_json::to_string_pretty(doc)?;
    write_bytes_atomic(path, json.as_bytes())?;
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
        let doc = StoreDoc::default();
        write_doc_atomic(&path, &doc).expect("initial write");
        let restored = read_doc(&path).expect("read back");
        assert!(restored.bookmarks.list().is_empty());
        assert!(restored.groups.list().is_empty());

        // 二次覆盖写：既有目标被原子替换，不报错、无残留。
        write_doc_atomic(&path, &doc).expect("overwrite existing file");
        assert!(tmp_entries(&dir).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
