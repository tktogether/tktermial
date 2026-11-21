//! 分组存储。

use std::path::Path;
use std::sync::Mutex;

use uuid::Uuid;

use super::{read_doc, write_doc_atomic, StoreError, StoreInner};
use crate::model::Group;

/// 分组存储：内存集合 + 原子落盘。
///
/// 所有方法只要求 `&self`，内部以 `Mutex` 串行化访问，整体 `Send + Sync`。
pub struct GroupStore {
    inner: Mutex<StoreInner<Group>>,
}

impl GroupStore {
    /// 从 `path` 加载；文件缺失时得到空存储。
    pub fn load(path: &Path) -> Result<Self, StoreError> {
        let doc = read_doc(path)?;
        Ok(Self {
            inner: Mutex::new(StoreInner::from_vec(path, doc.groups)),
        })
    }

    /// 全部分组，保持插入顺序。
    pub fn list(&self) -> Vec<Group> {
        self.inner.lock().expect("store lock poisoned").list()
    }

    /// 新增或按 id 覆盖分组，并立即原子落盘。
    pub fn upsert(&self, g: Group) -> Result<(), StoreError> {
        self.inner.lock().expect("store lock poisoned").upsert(g);
        self.save()
    }

    /// 按 id 删除分组并立即原子落盘；id 不存在时为无操作，返回 `Ok`。
    /// 删除时把该组书签的 `group_id` 置 `None`，与删除在同一原子写内完成。
    pub fn delete(&self, id: Uuid) -> Result<(), StoreError> {
        self.inner.lock().expect("store lock poisoned").delete(id);
        let inner = self.inner.lock().expect("store lock poisoned");
        let mut doc = read_doc(&inner.path)?;
        doc.groups = inner.list();
        for b in &mut doc.bookmarks {
            if b.group_id == Some(id) {
                b.group_id = None;
            }
        }
        write_doc_atomic(&inner.path, &doc)
    }

    /// 将当前内存分组集合落盘；文件中的书签集合原样保留。
    pub fn save(&self) -> Result<(), StoreError> {
        let inner = self.inner.lock().expect("store lock poisoned");
        let groups = inner.list();
        let mut doc = read_doc(&inner.path)?;
        doc.groups = groups;
        write_doc_atomic(&inner.path, &doc)
    }
}
