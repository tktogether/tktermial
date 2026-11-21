//! 书签存储。

use std::path::Path;
use std::sync::Mutex;

use uuid::Uuid;

use super::{read_doc, write_doc_atomic, StoreError, StoreInner};
use crate::model::Bookmark;

/// 书签存储：内存集合 + 原子落盘。
///
/// 所有方法只要求 `&self`，内部以 `Mutex` 串行化访问，整体 `Send + Sync`。
pub struct BookmarkStore {
    inner: Mutex<StoreInner<Bookmark>>,
}

impl BookmarkStore {
    /// 从 `path` 加载；文件缺失时得到空存储。
    pub fn load(path: &Path) -> Result<Self, StoreError> {
        let doc = read_doc(path)?;
        Ok(Self {
            inner: Mutex::new(StoreInner::from_vec(path, doc.bookmarks)),
        })
    }

    /// 全部书签，保持插入顺序。
    pub fn list(&self) -> Vec<Bookmark> {
        self.inner.lock().expect("store lock poisoned").list()
    }

    /// 新增或按 id 覆盖书签，并立即原子落盘。
    pub fn upsert(&self, b: Bookmark) -> Result<(), StoreError> {
        self.inner.lock().expect("store lock poisoned").upsert(b);
        self.save()
    }

    /// 按 id 删除书签并立即原子落盘；id 不存在时为无操作，返回 `Ok`。
    pub fn delete(&self, id: Uuid) -> Result<(), StoreError> {
        self.inner.lock().expect("store lock poisoned").delete(id);
        self.save()
    }

    /// 将当前内存书签集合落盘；文件中的分组集合原样保留。
    pub fn save(&self) -> Result<(), StoreError> {
        let inner = self.inner.lock().expect("store lock poisoned");
        let bookmarks = inner.list();
        let mut doc = read_doc(&inner.path)?;
        doc.bookmarks = bookmarks;
        write_doc_atomic(&inner.path, &doc)
    }
}
