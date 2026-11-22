//! 本地持久化层：书签与分组。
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
//! 各 store 的统一语义：
//! - `load`：文件缺失时得到空存储（首次启动引导）；文件存在但无法解析时
//!   返回 [`StoreError::Corrupt`]；同进程内同路径重复加载复用已加载文档。
//! - `upsert` / `delete`：修改共享文档后立即原子落盘。
//! - `save`：把当前共享内存文档整体原子落盘。
//! - 外部进程对存储文件的修改不感知（M0 单实例桌面应用前提）。

mod bookmarks;
mod groups;

pub use bookmarks::BookmarkStore;
pub use groups::GroupStore;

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

/// 原子写入：先写同目录临时文件并刷盘，再 rename 覆盖目标文件
/// （同目录保证同一卷，rename 在 Windows 上亦可覆盖既有文件）。
/// 调用方需持有文档锁，保证序列化快照与写盘顺序一致。
fn write_doc_atomic(path: &Path, doc: &StoreDoc) -> Result<(), StoreError> {
    let file_name = path.file_name().ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "store path has no file name")
    })?;
    let tmp = path.with_file_name(format!(
        "{}.{}.tmp",
        file_name.to_string_lossy(),
        TMP_SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    let json = serde_json::to_string_pretty(doc)?;
    {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(json.as_bytes())?;
        f.sync_all()?;
    }
    std::fs::rename(&tmp, path)?;
    Ok(())
}
