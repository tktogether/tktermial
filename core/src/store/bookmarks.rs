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
    ///
    /// 写盘失败时恢复调用前的内存集合：返回 `Err` 即“磁盘与内存均未应用该
    /// 变更”，调用方不得把错误当成“可能已保存”（防幽灵书签）。
    pub fn upsert(&self, b: Bookmark) -> Result<(), StoreError> {
        let mut doc = self.doc.lock().expect("store lock poisoned");
        let previous = doc.bookmarks.clone();
        doc.bookmarks.upsert(b);
        if let Err(e) = write_doc_atomic(&self.path, &doc) {
            doc.bookmarks = previous;
            return Err(e);
        }
        Ok(())
    }

    /// 按 id 删除书签并立即原子落盘；id 不存在时为无操作，返回 `Ok`。
    /// 写盘失败时恢复删除前的内存集合（错误语义同 `upsert`）。
    pub fn delete(&self, id: Uuid) -> Result<(), StoreError> {
        let mut doc = self.doc.lock().expect("store lock poisoned");
        let previous = doc.bookmarks.clone();
        doc.bookmarks.delete(id);
        if let Err(e) = write_doc_atomic(&self.path, &doc) {
            doc.bookmarks = previous;
            return Err(e);
        }
        Ok(())
    }

    /// 解除某凭证的全部书签引用（`credential_id` → `None`），返回被解除的
    /// 书签数。S2 删除凭证的第一步：一次文档写入原子完成，避免逐条 upsert
    /// 产生“部分解除”的中间态。
    ///
    /// 语义同 `upsert`：写盘失败时恢复调用前的内存集合并返回 `Err`——
    /// 错误即“引用未被解除”，调用方不得继续删除凭证。无引用时不写盘。
    pub fn clear_credential(&self, credential_id: Uuid) -> Result<usize, StoreError> {
        let mut doc = self.doc.lock().expect("store lock poisoned");
        let previous = doc.bookmarks.clone();
        let mut cleared = 0;
        for bookmark in doc.bookmarks.items_mut() {
            if bookmark.credential_id == Some(credential_id) {
                bookmark.credential_id = None;
                cleared += 1;
            }
        }
        if cleared > 0
            && let Err(e) = write_doc_atomic(&self.path, &doc)
        {
            doc.bookmarks = previous;
            return Err(e);
        }
        Ok(cleared)
    }

    /// 仅更新指定书签的 `last_connected_at`，返回书签是否存在（不存在不写盘）。
    ///
    /// 与 `upsert` 相比只改时间戳字段：读取/写入在同一文档锁内完成，
    /// 不会把别处已解除的 `credential_id`（或已变更的分组/名称）写回。
    /// 写盘失败时恢复调用前内存并返回 `Err`。
    pub fn touch_last_connected(&self, id: Uuid, at: u64) -> Result<bool, StoreError> {
        let mut doc = self.doc.lock().expect("store lock poisoned");
        let Some(position) = doc.bookmarks.items_mut().iter().position(|b| b.id == id) else {
            return Ok(false);
        };
        let previous = doc.bookmarks.clone();
        doc.bookmarks.items_mut()[position].last_connected_at = Some(at);
        if let Err(e) = write_doc_atomic(&self.path, &doc) {
            doc.bookmarks = previous;
            return Err(e);
        }
        Ok(true)
    }

    /// 将当前共享内存文档整体原子落盘。
    pub fn save(&self) -> Result<(), StoreError> {
        let doc = self.doc.lock().expect("store lock poisoned");
        write_doc_atomic(&self.path, &doc)
    }
}
