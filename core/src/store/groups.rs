//! 分组存储。

use std::path::{Path, PathBuf};

use uuid::Uuid;

use super::{shared_doc, write_doc_atomic, SharedDoc, StoreError, StoreStatusSnapshot};
use crate::model::Group;

/// 分组存储：与同路径的其他 store 共享同一份内存文档，变更后立即原子落盘。
///
/// 所有方法只要求 `&self`（共享文档以 `Mutex` 串行化访问），整体 `Send + Sync`。
pub struct GroupStore {
    path: PathBuf,
    doc: SharedDoc,
}

impl GroupStore {
    pub(super) fn from_shared(path: PathBuf, doc: SharedDoc) -> Self {
        Self { path, doc }
    }

    /// 从 `path` 加载；文件缺失时得到空存储；同进程内同路径重复加载复用同一文档。
    pub fn load(path: &Path) -> Result<Self, StoreError> {
        Ok(Self {
            path: path.to_path_buf(),
            doc: shared_doc(path)?,
        })
    }

    /// 返回当前共享存储状态快照。
    pub fn store_status_snapshot(&self) -> StoreStatusSnapshot {
        self.doc.lock().expect("store lock poisoned").status_snapshot()
    }

    /// 全部分组，保持插入顺序。
    pub fn list(&self) -> Vec<Group> {
        self.doc
            .lock()
            .expect("store lock poisoned")
            .doc
            .groups
            .list()
    }

    /// 新增或按 id 覆盖分组，并立即原子落盘。
    /// 写盘失败时恢复调用前的内存集合（错误语义：返回 `Err` 即未应用）。
    pub fn upsert(&self, g: Group) -> Result<(), StoreError> {
        let mut state = self.doc.lock().expect("store lock poisoned");
        if state.read_only {
            return Err(StoreError::ReadOnlyUnsupportedVersion);
        }
        let previous = state.doc.groups.clone();
        state.doc.groups.upsert(g);
        if let Err(e) = write_doc_atomic(&self.path, &mut state) {
            state.doc.groups = previous;
            return Err(e);
        }
        Ok(())
    }

    /// 按 id 删除分组并立即原子落盘；id 不存在时为无操作，返回 `Ok`。
    /// 删除时把该组书签的 `group_id` 置 `None`：与删除在同一文档锁、
    /// 同一原子写内完成，书签 store 的既有实例不会读到旧的内存副本。
    /// 写盘失败时分组与书签均恢复到删除前状态。
    pub fn delete(&self, id: Uuid) -> Result<(), StoreError> {
        let mut state = self.doc.lock().expect("store lock poisoned");
        if state.read_only {
            return Err(StoreError::ReadOnlyUnsupportedVersion);
        }
        let previous_groups = state.doc.groups.clone();
        let previous_bookmarks = state.doc.bookmarks.clone();
        state.doc.groups.delete(id);
        for b in state.doc.bookmarks.items_mut() {
            if b.group_id == Some(id) {
                b.group_id = None;
            }
        }
        if let Err(e) = write_doc_atomic(&self.path, &mut state) {
            state.doc.groups = previous_groups;
            state.doc.bookmarks = previous_bookmarks;
            return Err(e);
        }
        Ok(())
    }

    /// 将当前共享内存文档整体原子落盘。
    pub fn save(&self) -> Result<(), StoreError> {
        let mut state = self.doc.lock().expect("store lock poisoned");
        write_doc_atomic(&self.path, &mut state)
    }
}
