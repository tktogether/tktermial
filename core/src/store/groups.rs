//! 分组存储。

use std::path::{Path, PathBuf};

use uuid::Uuid;

use super::{shared_doc, write_doc_atomic, SharedDoc, StoreError};
use crate::model::Group;

/// 分组存储：与同路径的其他 store 共享同一份内存文档，变更后立即原子落盘。
///
/// 所有方法只要求 `&self`（共享文档以 `Mutex` 串行化访问），整体 `Send + Sync`。
pub struct GroupStore {
    path: PathBuf,
    doc: SharedDoc,
}

impl GroupStore {
    /// 从 `path` 加载；文件缺失时得到空存储；同进程内同路径重复加载复用同一文档。
    pub fn load(path: &Path) -> Result<Self, StoreError> {
        Ok(Self {
            path: path.to_path_buf(),
            doc: shared_doc(path)?,
        })
    }

    /// 全部分组，保持插入顺序。
    pub fn list(&self) -> Vec<Group> {
        self.doc.lock().expect("store lock poisoned").groups.list()
    }

    /// 新增或按 id 覆盖分组，并立即原子落盘。
    pub fn upsert(&self, g: Group) -> Result<(), StoreError> {
        let mut doc = self.doc.lock().expect("store lock poisoned");
        doc.groups.upsert(g);
        write_doc_atomic(&self.path, &doc)
    }

    /// 按 id 删除分组并立即原子落盘；id 不存在时为无操作，返回 `Ok`。
    /// 删除时把该组书签的 `group_id` 置 `None`：与删除在同一文档锁、
    /// 同一原子写内完成，书签 store 的既有实例不会读到旧的内存副本。
    pub fn delete(&self, id: Uuid) -> Result<(), StoreError> {
        let mut doc = self.doc.lock().expect("store lock poisoned");
        doc.groups.delete(id);
        for b in doc.bookmarks.items_mut() {
            if b.group_id == Some(id) {
                b.group_id = None;
            }
        }
        write_doc_atomic(&self.path, &doc)
    }

    /// 将当前共享内存文档整体原子落盘。
    pub fn save(&self) -> Result<(), StoreError> {
        let doc = self.doc.lock().expect("store lock poisoned");
        write_doc_atomic(&self.path, &doc)
    }
}
