//! 本地持久化层：书签与分组。
//!
//! 落盘策略（计划固定）：serde_json + 原子写（先写同目录临时文件并刷盘，
//! 再 rename 覆盖目标文件），存储路径由调用方传入。
//!
//! 书签与分组共用同一个 JSON 文档文件 `{"bookmarks": [...], "groups": [...]}`。
//! 原因：删除分组必须同步把其下书签的 `group_id` 置空，该跨集合操作需要
//! 在一次原子写内完成；两个 store 的 `load(path)` 因此接收同一个路径。
//!
//! 各 store 的统一语义：
//! - `load`：文件缺失时得到空存储（首次启动引导）；文件存在但无法解析时
//!   返回 [`StoreError::Corrupt`]。
//! - `upsert` / `delete`：修改内存集合后立即落盘。
//! - `save`：把当前内存集合写盘。写入时本 store 的集合以内存为准，
//!   另一集合以文件现有内容为准，互不覆盖。

mod bookmarks;
mod groups;

pub use bookmarks::BookmarkStore;
pub use groups::GroupStore;

use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};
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

/// 存储文件的 JSON 文档结构；缺失的集合字段按空集合处理。
#[derive(Default, Serialize, Deserialize)]
struct StoreDoc {
    #[serde(default)]
    bookmarks: Vec<Bookmark>,
    #[serde(default)]
    groups: Vec<Group>,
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

/// 以 Uuid 为主键的内存集合：保持插入顺序，附带 id 下标索引。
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
}

/// 路径与内存集合的组合，供两个 store 复用。
struct StoreInner<T: HasId> {
    path: PathBuf,
    items: Collection<T>,
}

impl<T: HasId> StoreInner<T> {
    fn from_vec(path: &Path, vec: Vec<T>) -> Self {
        Self {
            path: path.to_path_buf(),
            items: Collection::new(vec),
        }
    }

    fn list(&self) -> Vec<T> {
        self.items.vec.clone()
    }

    fn upsert(&mut self, item: T) {
        self.items.upsert(item);
    }

    fn delete(&mut self, id: Uuid) {
        self.items.delete(id);
    }
}
