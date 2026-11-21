//! 书签存储。

use std::path::{Path, PathBuf};

use uuid::Uuid;

use super::{shared_doc, write_doc_atomic, SharedDoc, StoreError};
use crate::model::Bookmark;

/// 书签存储：与同路径的其他 store 共享同一份内存文档，变更后立即原子落盘。
///
/// 所有方法只要求 `&self`（共享文档以 `Mutex` 串行化访问），整体 `Send + Sync`。
pub struct BookmarkStore {
    path: PathBuf,
    doc: SharedDoc,
}

impl BookmarkStore {
    /// 从 `path` 加载；文件缺失时得到空存储；同进程内同路径重复加载复用同一文档。
    pub fn load(path: &Path) -> Result<Self, StoreError> {
        Ok(Self {
            path: path.to_path_buf(),
            doc: shared_doc(path)?,
        })
    }

    /// 全部书签，保持插入顺序。
    pub fn list(&self) -> Vec<Bookmark> {
        self.doc.lock().expect("store lock poisoned").bookmarks.list()
    }

    /// 新增或按 id 覆盖书签，并立即原子落盘。
    pub fn upsert(&self, b: Bookmark) -> Result<(), StoreError> {
        let mut doc = self.doc.lock().expect("store lock poisoned");
        doc.bookmarks.upsert(b);
        write_doc_atomic(&self.path, &doc)
    }

    /// 按 id 删除书签并立即原子落盘；id 不存在时为无操作，返回 `Ok`。
    pub fn delete(&self, id: Uuid) -> Result<(), StoreError> {
        let mut doc = self.doc.lock().expect("store lock poisoned");
        doc.bookmarks.delete(id);
        write_doc_atomic(&self.path, &doc)
    }

    /// 将当前共享内存文档整体原子落盘。
    pub fn save(&self) -> Result<(), StoreError> {
        let doc = self.doc.lock().expect("store lock poisoned");
        write_doc_atomic(&self.path, &doc)
    }
}
