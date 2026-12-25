//! 书签存储。

use std::path::{Path, PathBuf};

use uuid::Uuid;

use super::{
    ensure_schema_upgrade_backup_locked, shared_doc, write_doc_atomic, SharedDoc, StoreError,
    StoreStatusSnapshot,
};
use crate::model::{Bookmark, Group};

/// 多文件快照事务 Phase A 预处理结果（不改内存、不写盘）。
pub struct PreparedSnapshotDoc {
    pub prev_bookmarks: Vec<Bookmark>,
    pub prev_groups: Vec<Group>,
    pub next_bookmarks: Vec<Bookmark>,
    pub next_groups: Vec<Group>,
    pub encoded_bytes: Vec<u8>,
}

/// 书签存储：与同路径的其他 store 共享同一份内存文档，变更后立即原子落盘。
///
/// 所有方法只要求 `&self`（共享文档以 `Mutex` 串行化访问），整体 `Send + Sync`。
pub struct BookmarkStore {
    path: PathBuf,
    pub(super) doc: SharedDoc,
}

impl BookmarkStore {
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

    /// 返回当前共享存储状态快照（版本号、只读保护态、备份文件名）。
    pub fn store_status_snapshot(&self) -> StoreStatusSnapshot {
        self.doc.lock().expect("store lock poisoned").status_snapshot()
    }

    /// 显式执行一次 v1 → v2 升级前备份（若需要）；供导入提交在写 `.bak-import-*` 前调用。
    pub fn ensure_schema_upgrade_backup(&self) -> Result<Option<String>, StoreError> {
        let mut state = self.doc.lock().expect("store lock poisoned");
        ensure_schema_upgrade_backup_locked(&self.path, &mut state)?;
        Ok(state.upgrade_backup_file.clone())
    }

    /// 全部书签，保持插入顺序。
    pub fn list(&self) -> Vec<Bookmark> {
        self.doc
            .lock()
            .expect("store lock poisoned")
            .doc
            .bookmarks
            .list()
    }

    /// 新增或按 id 覆盖书签，并立即原子落盘。
    ///
    /// 写盘失败时恢复调用前的内存集合：返回 `Err` 即“磁盘与内存均未应用该
    /// 变更”，调用方不得把错误当成“可能已保存”（防幽灵书签）。
    pub fn upsert(&self, b: Bookmark) -> Result<(), StoreError> {
        let mut state = self.doc.lock().expect("store lock poisoned");
        if state.read_only {
            return Err(StoreError::ReadOnlyUnsupportedVersion);
        }
        let previous = state.doc.bookmarks.clone();
        state.doc.bookmarks.upsert(b);
        if let Err(e) = write_doc_atomic(&self.path, &mut state) {
            state.doc.bookmarks = previous;
            return Err(e);
        }
        Ok(())
    }

    /// 按 id 删除书签并立即原子落盘；id 不存在时为无操作，返回 `Ok`。
    /// 写盘失败时恢复删除前的内存集合（错误语义同 `upsert`）。
    pub fn delete(&self, id: Uuid) -> Result<(), StoreError> {
        let mut state = self.doc.lock().expect("store lock poisoned");
        if state.read_only {
            return Err(StoreError::ReadOnlyUnsupportedVersion);
        }
        let previous = state.doc.bookmarks.clone();
        state.doc.bookmarks.delete(id);
        if let Err(e) = write_doc_atomic(&self.path, &mut state) {
            state.doc.bookmarks = previous;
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
        let mut state = self.doc.lock().expect("store lock poisoned");
        if state.read_only {
            return Err(StoreError::ReadOnlyUnsupportedVersion);
        }
        let previous = state.doc.bookmarks.clone();
        let mut cleared = 0;
        for bookmark in state.doc.bookmarks.items_mut() {
            if bookmark.credential_id == Some(credential_id) {
                bookmark.credential_id = None;
                cleared += 1;
            }
        }
        if cleared > 0
            && let Err(e) = write_doc_atomic(&self.path, &mut state)
        {
            state.doc.bookmarks = previous;
            return Err(e);
        }
        Ok(cleared)
    }

    /// 解除全部书签的凭证引用（`credential_id` → `None`），返回被解除的
    /// 书签数。G2 重建凭证库前的引用清理：一次文档锁内修改并在有变更时
    /// 一次性原子落盘，避免逐条 upsert 产生“部分解除”的中间态。
    ///
    /// 语义同 `upsert`/`clear_credential`：无引用时不写盘；写盘失败恢复调用
    /// 前的内存集合并返回 `Err`——错误即“引用未被解除”，调用方不得继续
    /// 视为清理成功。
    pub fn clear_all_credential_references(&self) -> Result<usize, StoreError> {
        let mut state = self.doc.lock().expect("store lock poisoned");
        if state.read_only {
            return Err(StoreError::ReadOnlyUnsupportedVersion);
        }
        let previous = state.doc.bookmarks.clone();
        let mut cleared = 0;
        for bookmark in state.doc.bookmarks.items_mut() {
            if bookmark.credential_id.is_some() {
                bookmark.credential_id = None;
                cleared += 1;
            }
        }
        if cleared > 0
            && let Err(e) = write_doc_atomic(&self.path, &mut state)
        {
            state.doc.bookmarks = previous;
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
        let mut state = self.doc.lock().expect("store lock poisoned");
        if state.read_only {
            return Err(StoreError::ReadOnlyUnsupportedVersion);
        }
        let Some(position) = state
            .doc
            .bookmarks
            .items_mut()
            .iter()
            .position(|b| b.id == id)
        else {
            return Ok(false);
        };
        let previous = state.doc.bookmarks.clone();
        state.doc.bookmarks.items_mut()[position].last_connected_at = Some(at);
        if let Err(e) = write_doc_atomic(&self.path, &mut state) {
            state.doc.bookmarks = previous;
            return Err(e);
        }
        Ok(true)
    }

    /// 在单次 StoreDoc 锁内完成复核、写前备份回调与原子批量提交（M2c 导入）。
    ///
    /// 闭包 `plan` 在持有文档锁期间接收当前 `(groups, bookmarks)` 只读切片，
    /// 可安全执行 `preview_token` TOCTOU 复核与写前备份；返回待写入集合后，
    /// 本方法快照双集合、应用全部变更并执行一次 `write_doc_atomic`。
    /// 闭包返回 `Err` 或写盘失败均保证内存与磁盘零半导入状态；空变更集不写盘。
    pub fn transact_import<E, F>(&self, plan: F) -> Result<(), E>
    where
        F: FnOnce(&[Group], &[Bookmark]) -> Result<(Vec<Group>, Vec<Bookmark>), E>,
        E: From<StoreError>,
    {
        self.transact_import_with_backup(plan, || Ok(()))
    }

    /// 与 [`Self::transact_import`] 相同，但在非空导入确认后严格按顺序执行：
    /// 1. `ensure_schema_upgrade_backup_locked`（`.bak-schema-*`）；
    /// 2. `before_write_import_backup`（`.bak-import-*`）；
    /// 3. 应用双集合变更并 `write_doc_atomic`。
    ///
    /// 任一步失败均中止写入且保持内存与磁盘一致。
    pub fn transact_import_with_backup<E, P, B>(
        &self,
        plan: P,
        before_write_import_backup: B,
    ) -> Result<(), E>
    where
        P: FnOnce(&[Group], &[Bookmark]) -> Result<(Vec<Group>, Vec<Bookmark>), E>,
        B: FnOnce() -> Result<(), E>,
        E: From<StoreError>,
    {
        let mut state = self.doc.lock().expect("store lock poisoned");
        if state.read_only {
            return Err(StoreError::ReadOnlyUnsupportedVersion.into());
        }
        let (groups_to_upsert, bookmarks_to_upsert) =
            plan(&state.doc.groups.vec, &state.doc.bookmarks.vec)?;
        if groups_to_upsert.is_empty() && bookmarks_to_upsert.is_empty() {
            return Ok(());
        }
        ensure_schema_upgrade_backup_locked(&self.path, &mut state)?;
        before_write_import_backup()?;
        let previous_groups = state.doc.groups.clone();
        let previous_bookmarks = state.doc.bookmarks.clone();
        for group in groups_to_upsert {
            state.doc.groups.upsert(group);
        }
        for bookmark in bookmarks_to_upsert {
            state.doc.bookmarks.upsert(bookmark);
        }
        if let Err(e) = write_doc_atomic(&self.path, &mut state) {
            state.doc.groups = previous_groups;
            state.doc.bookmarks = previous_bookmarks;
            return Err(e.into());
        }
        Ok(())
    }

    /// 将当前共享内存文档整体原子落盘。
    pub fn save(&self) -> Result<(), StoreError> {
        let mut state = self.doc.lock().expect("store lock poisoned");
        write_doc_atomic(&self.path, &mut state)
    }

    /// 多文件快照事务 Phase A：返回当前 `(bookmarks, groups)` 快照及按规划修改后序列化好的 v2 JSON 字节（不写盘）。
    ///
    /// 若共享文档处于 `UnsupportedVersion` 只读保护态，返回 [`StoreError::ReadOnlyUnsupportedVersion`]。
    pub fn prepare_snapshot_doc<F>(&self, apply_fn: F) -> Result<PreparedSnapshotDoc, StoreError>
    where
        F: FnOnce(&mut Vec<Bookmark>, &mut Vec<Group>),
    {
        let mut state = self.doc.lock().expect("store lock poisoned");
        if state.read_only {
            return Err(StoreError::ReadOnlyUnsupportedVersion);
        }
        let prev_bookmarks = state.doc.bookmarks.list();
        let prev_groups = state.doc.groups.list();

        let mut next_bookmarks_vec = prev_bookmarks.clone();
        let mut next_groups_vec = prev_groups.clone();
        apply_fn(&mut next_bookmarks_vec, &mut next_groups_vec);

        let prev_col_bm = std::mem::replace(
            &mut state.doc.bookmarks,
            super::Collection::new(next_bookmarks_vec.clone()),
        );
        let prev_col_grp = std::mem::replace(
            &mut state.doc.groups,
            super::Collection::new(next_groups_vec.clone()),
        );
        let prev_version = state.doc.schema_version;
        state.doc.schema_version = super::STORE_SCHEMA_VERSION;
        let encoded = serde_json::to_vec_pretty(&state.doc);
        // Phase A 不改内存也不改盘：立即还原！
        state.doc.schema_version = prev_version;
        state.doc.bookmarks = prev_col_bm;
        state.doc.groups = prev_col_grp;

        let encoded_bytes = encoded?;
        Ok(PreparedSnapshotDoc {
            prev_bookmarks,
            prev_groups,
            next_bookmarks: next_bookmarks_vec,
            next_groups: next_groups_vec,
            encoded_bytes,
        })
    }

    /// 多文件快照事务 Phase C 提交或回滚：替换共享文档内存中的 `(bookmarks, groups)` 并同步版本状态（不写盘）。
    pub fn replace_collections_in_memory(
        &self,
        bookmarks: Vec<Bookmark>,
        groups: Vec<Group>,
        mark_current_schema: bool,
    ) {
        let mut state = self.doc.lock().expect("store lock poisoned");
        state.doc.bookmarks = super::Collection::new(bookmarks);
        state.doc.groups = super::Collection::new(groups);
        if mark_current_schema {
            state.doc.schema_version = super::STORE_SCHEMA_VERSION;
            state.loaded_schema_version = Some(super::STORE_SCHEMA_VERSION);
            state.upgrade_backup_done = true;
        }
    }
}

#[cfg(test)]
mod clear_all_credential_references_tests {
    use super::*;
    use crate::model::Bookmark;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock before epoch")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "tktermial-bookmarks-store-test-{label}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn bookmark(credential_id: Option<Uuid>, name: &str) -> Bookmark {
        Bookmark {
            id: Uuid::new_v4(),
            name: String::from(name),
            group_id: None,
            host: String::from("10.0.0.8"),
            port: 22,
            username: String::from("root"),
            credential_id,
            color: None,
            favorite: false,
            last_connected_at: None,
            tunnels: Vec::new(),
        }
    }

    fn persisted_credential_ids(path: &Path) -> Vec<Option<Uuid>> {
        let bytes = std::fs::read(path).expect("read bookmarks file");
        let value: serde_json::Value = serde_json::from_slice(&bytes).expect("parse bookmarks");
        value["bookmarks"]
            .as_array()
            .expect("bookmarks array")
            .iter()
            .map(|b| {
                b.get("credential_id")
                    .and_then(|id| {
                        if id.is_null() {
                            None
                        } else {
                            Some(serde_json::from_value(id.clone()).expect("credential id"))
                        }
                    })
            })
            .collect()
    }

    /// 一次调用解除全部引用并原子落盘；不相关字段（名称/主机/分组）保持。
    #[test]
    fn clear_all_credential_references_clears_every_reference() {
        let dir = temp_dir("clear-all");
        let path = dir.join("bookmarks.json");
        let store = BookmarkStore::load(&path).expect("load store");
        let first = Uuid::new_v4();
        let second = Uuid::new_v4();
        let b1 = bookmark(Some(first), "one");
        let b2 = bookmark(Some(second), "two");
        let b3 = bookmark(None, "three");
        for b in [&b1, &b2, &b3] {
            store.upsert(b.clone()).expect("seed bookmark");
        }

        let cleared = store
            .clear_all_credential_references()
            .expect("clear all references");
        assert_eq!(cleared, 2, "只统计原本带引用的书签");
        let listed = store.list();
        assert_eq!(listed.len(), 3, "书签数量不变");
        assert!(
            listed.iter().all(|b| b.credential_id.is_none()),
            "内存中全部 credential_id 已置空: {listed:?}"
        );
        assert_eq!(listed[0].name, "one", "其他字段保持");
        assert_eq!(listed[0].host, "10.0.0.8");

        let ids = persisted_credential_ids(&path);
        assert_eq!(ids, vec![None, None, None], "磁盘同样已置空");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 无引用返回 0 且不改变文档（再次加载仍为同一集合）。
    #[test]
    fn clear_all_credential_references_without_references_is_noop() {
        let dir = temp_dir("clear-none");
        let path = dir.join("bookmarks.json");
        let store = BookmarkStore::load(&path).expect("load store");
        let b = bookmark(None, "bare");
        store.upsert(b).expect("seed bookmark");
        let before = std::fs::read(&path).expect("read before");

        // 目标设为只读：若实现尝试写盘会失败；随后返回 Ok(0) 即证明无引用时
        // 完全不发起写盘（而非“写了但内容相同”）。
        #[cfg(windows)]
        let original_permissions = {
            let original = std::fs::metadata(&path)
                .expect("metadata")
                .permissions();
            let mut readonly = original.clone();
            readonly.set_readonly(true);
            std::fs::set_permissions(&path, readonly).expect("make bookmarks read-only");
            original
        };

        assert_eq!(
            store
                .clear_all_credential_references()
                .expect("noop succeeds without writing"),
            0
        );
        assert_eq!(store.list().len(), 1);
        assert_eq!(
            std::fs::read(&path).expect("read after"),
            before,
            "无引用不触发写盘"
        );
        #[cfg(windows)]
        std::fs::set_permissions(&path, original_permissions).expect("restore permissions");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 写盘失败：返回 Err 且内存回到调用前（引用未解除），磁盘保持原状。
    #[cfg(windows)]
    #[test]
    fn clear_all_credential_references_write_failure_rolls_back_memory() {
        let dir = temp_dir("clear-fail");
        let path = dir.join("bookmarks.json");
        let store = BookmarkStore::load(&path).expect("load store");
        let credential = Uuid::new_v4();
        let b1 = bookmark(Some(credential), "one");
        let b2 = bookmark(Some(credential), "two");
        for b in [&b1, &b2] {
            store.upsert(b.clone()).expect("seed bookmark");
        }
        let before = std::fs::read(&path).expect("read before");
        let original_permissions = std::fs::metadata(&path)
            .expect("metadata")
            .permissions();
        let mut readonly = original_permissions.clone();
        readonly.set_readonly(true);
        std::fs::set_permissions(&path, readonly).expect("make bookmarks read-only");

        let err = store
            .clear_all_credential_references()
            .expect_err("read-only target fails the atomic write");
        assert!(
            matches!(err, StoreError::Io(_)),
            "write failure surfaces as io: {err}"
        );
        assert!(
            store
                .list()
                .iter()
                .all(|b| b.credential_id == Some(credential)),
            "内存引用已回滚"
        );
        assert_eq!(
            std::fs::read(&path).expect("read after"),
            before,
            "磁盘未被改写"
        );

        std::fs::set_permissions(&path, original_permissions).expect("restore permissions");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
