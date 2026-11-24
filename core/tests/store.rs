//! store 集成测试：roundtrip、删组置空、损坏文件报 Corrupt。

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use tk_core::model::{Bookmark, Group};
use tk_core::store::{BookmarkStore, GroupStore, StoreError};
use uuid::Uuid;

/// 在系统临时目录下创建一次性的独立目录，测试之间互不影响。
fn temp_dir(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system clock before epoch")
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "tktermial-store-test-{}-{}-{}",
        label,
        std::process::id(),
        nanos
    ));
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn sample_bookmark(id: Uuid, group_id: Option<Uuid>) -> Bookmark {
    Bookmark {
        id,
        name: String::from("dev-server"),
        group_id,
        host: String::from("10.0.0.8"),
        port: 22,
        username: String::from("root"),
        credential_id: None,
        color: None,
        favorite: false,
        last_connected_at: None,
        tunnels: Vec::new(),
    }
}

#[test]
fn roundtrip_preserves_bookmarks_and_groups() {
    let dir = temp_dir("roundtrip");
    let path = dir.join("store.json");

    let g1 = Group {
        id: Uuid::new_v4(),
        name: String::from("production"),
        parent_id: None,
    };
    let g2 = Group {
        id: Uuid::new_v4(),
        name: String::from("staging"),
        parent_id: Some(g1.id),
    };
    let b1 = sample_bookmark(Uuid::new_v4(), Some(g1.id));
    let b2 = sample_bookmark(Uuid::new_v4(), None);

    let bookmarks = BookmarkStore::load(&path).expect("load on missing file yields empty store");
    bookmarks.upsert(b1.clone()).expect("upsert b1");
    bookmarks.upsert(b2.clone()).expect("upsert b2");
    bookmarks.save().expect("save bookmarks");

    let groups = GroupStore::load(&path).expect("load groups from same file");
    groups.upsert(g1.clone()).expect("upsert g1");
    groups.upsert(g2.clone()).expect("upsert g2");
    groups.save().expect("save groups");

    let reloaded_bookmarks = BookmarkStore::load(&path).expect("reload bookmarks");
    assert_eq!(reloaded_bookmarks.list(), vec![b1, b2]);

    let reloaded_groups = GroupStore::load(&path).expect("reload groups");
    assert_eq!(reloaded_groups.list(), vec![g1, g2]);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn delete_group_nulls_member_bookmarks() {
    let dir = temp_dir("delete-group");
    let path = dir.join("store.json");

    let group = Group {
        id: Uuid::new_v4(),
        name: String::from("to-delete"),
        parent_id: None,
    };
    let member = sample_bookmark(Uuid::new_v4(), Some(group.id));
    let outsider = sample_bookmark(Uuid::new_v4(), None);

    let bookmarks = BookmarkStore::load(&path).expect("load bookmarks");
    bookmarks.upsert(member.clone()).expect("upsert member");
    bookmarks.upsert(outsider.clone()).expect("upsert outsider");

    let groups = GroupStore::load(&path).expect("load groups");
    groups.upsert(group.clone()).expect("upsert group");
    groups.delete(group.id).expect("delete group");

    let reloaded = BookmarkStore::load(&path).expect("reload bookmarks after group delete");
    let listed = reloaded.list();
    assert_eq!(listed.len(), 2, "bookmarks must survive the group delete");
    assert_eq!(listed[0].id, member.id, "order preserved");
    assert_eq!(listed[0].group_id, None, "member bookmark group_id nulled");
    assert_eq!(listed[1].id, outsider.id);
    assert_eq!(listed[1].group_id, None);

    let reloaded_groups = GroupStore::load(&path).expect("reload groups after delete");
    assert!(
        reloaded_groups.list().is_empty(),
        "deleted group must be gone"
    );

    let _ = fs::remove_dir_all(&dir);
}

/// S2 凭证引用完整性：一次文档写入解除全部引用，返回计数；非引用书签不动。
#[test]
fn clear_credential_nulls_references_atomically() {
    let dir = temp_dir("clear-credential");
    let path = dir.join("store.json");
    let target = Uuid::new_v4();
    let other = Uuid::new_v4();

    let mut b1 = sample_bookmark(Uuid::new_v4(), None);
    b1.credential_id = Some(target);
    let mut b2 = sample_bookmark(Uuid::new_v4(), None);
    b2.credential_id = Some(target);
    let mut b3 = sample_bookmark(Uuid::new_v4(), None);
    b3.credential_id = Some(other);

    let store = BookmarkStore::load(&path).expect("load bookmarks");
    for b in [&b1, &b2, &b3] {
        store.upsert(b.clone()).expect("upsert");
    }
    let cleared = store
        .clear_credential(target)
        .expect("clear references");
    assert_eq!(cleared, 2, "two references counted");
    let listed = store.list();
    assert_eq!(
        listed.iter().filter(|b| b.credential_id.is_none()).count(),
        2,
        "both target references nulled"
    );
    assert_eq!(
        listed.iter().find(|b| b.id == b3.id).expect("b3").credential_id,
        Some(other),
        "unrelated reference untouched"
    );

    // 落盘并重读：解除引用已持久化。
    let reloaded = BookmarkStore::load(&path).expect("reload");
    let persisted = reloaded.list();
    assert!(persisted.iter().all(|b| b.credential_id != Some(target)));

    // 再次调用为无操作（幂等，0 计数）。
    assert_eq!(reloaded.clear_credential(target).expect("second clear"), 0);

    let _ = fs::remove_dir_all(&dir);
}

/// 写盘失败：内存回滚到清引用前（错误即“未应用”）；移除阻塞后可重试。
#[test]
fn clear_credential_write_failure_rolls_back_memory() {
    let dir = temp_dir("clear-credential-write-fail");
    let path = dir.join("store.json");
    let target = Uuid::new_v4();
    let mut b1 = sample_bookmark(Uuid::new_v4(), None);
    b1.credential_id = Some(target);
    let store = BookmarkStore::load(&path).expect("load bookmarks");
    store.upsert(b1.clone()).expect("upsert");

    fs::remove_file(&path).expect("remove store file");
    fs::create_dir(&path).expect("block store path with directory");
    let err = store.clear_credential(target).expect_err("write must fail");
    assert!(matches!(err, StoreError::Io(_)), "io error, got {err:?}");
    assert_eq!(
        store.list()[0].credential_id,
        Some(target),
        "failed clear must not leak into memory"
    );

    fs::remove_dir(&path).expect("remove blocking directory");
    assert_eq!(store.clear_credential(target).expect("retry clear"), 1);
    assert_eq!(store.list()[0].credential_id, None);

    let _ = fs::remove_dir_all(&dir);
}

/// S2 R1 C1：会话戳记只更新 `last_connected_at`，不得把已解除的
/// `credential_id` 写回（时间戳更新与引用清理不能互相覆盖）。
#[test]
fn touch_last_connected_never_restores_cleared_credential() {
    let dir = temp_dir("touch-last-connected");
    let path = dir.join("store.json");
    let target = Uuid::new_v4();
    let mut b1 = sample_bookmark(Uuid::new_v4(), None);
    b1.credential_id = Some(target);
    let store = BookmarkStore::load(&path).expect("load bookmarks");
    store.upsert(b1.clone()).expect("upsert");

    assert_eq!(store.clear_credential(target).expect("clear refs"), 1);
    assert!(store.touch_last_connected(b1.id, 42).expect("touch"));

    let after = store.list();
    let bookmark = after.iter().find(|b| b.id == b1.id).expect("bookmark");
    assert_eq!(bookmark.credential_id, None, "cleared reference stays cleared");
    assert_eq!(bookmark.last_connected_at, Some(42), "timestamp updated");

    // 未知 id：不写盘、返回 false。
    assert!(!store.touch_last_connected(Uuid::new_v4(), 1).expect("touch unknown"));

    let reloaded = BookmarkStore::load(&path).expect("reload");
    let persisted = reloaded.list();
    assert_eq!(persisted[0].credential_id, None, "credential_id not restored on disk");
    assert_eq!(persisted[0].last_connected_at, Some(42));

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn corrupt_json_reports_corrupt() {
    let dir = temp_dir("corrupt");
    let path = dir.join("store.json");
    fs::write(&path, "{\"bookmarks\": [ not valid json").expect("write corrupt fixture");

    assert!(
        matches!(BookmarkStore::load(&path), Err(StoreError::Corrupt(_))),
        "BookmarkStore::load on corrupt JSON must return StoreError::Corrupt"
    );
    assert!(
        matches!(GroupStore::load(&path), Err(StoreError::Corrupt(_))),
        "GroupStore::load on corrupt JSON must return StoreError::Corrupt"
    );

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn bookmark_store_save_after_group_delete_keeps_nulled_group_id() {
    let dir = temp_dir("stale-save");
    let path = dir.join("store.json");

    let group = Group {
        id: Uuid::new_v4(),
        name: String::from("doomed"),
        parent_id: None,
    };
    let member = sample_bookmark(Uuid::new_v4(), Some(group.id));

    // 先加载 BookmarkStore 与 GroupStore（同一文档路径）。
    let bookmarks = BookmarkStore::load(&path).expect("load bookmarks");
    bookmarks.upsert(member.clone()).expect("upsert member");
    let groups = GroupStore::load(&path).expect("load groups");
    groups.upsert(group.clone()).expect("upsert group");

    groups.delete(group.id).expect("delete group");

    // 既有 BookmarkStore 实例随后 save，不得把已置空的 group_id 写回。
    bookmarks.save().expect("save from existing bookmark store");

    // 释放全部实例使共享文档条目失效，重新加载必须真实读盘。
    drop(bookmarks);
    drop(groups);
    let reloaded = BookmarkStore::load(&path).expect("reload after instances dropped");
    let listed = reloaded.list();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, member.id);
    assert_eq!(
        listed[0].group_id,
        None,
        "nulled group_id must survive the existing bookmark store's save"
    );

    // 独立于进程内共享文档：直接解析磁盘文件核对落盘内容。
    #[derive(serde::Deserialize)]
    struct DiskBookmark {
        id: Uuid,
        group_id: Option<Uuid>,
    }
    #[derive(serde::Deserialize)]
    struct DiskDoc {
        bookmarks: Vec<DiskBookmark>,
    }
    let on_disk: DiskDoc = serde_json::from_str(
        &fs::read_to_string(&path).expect("read store file"),
    )
    .expect("parse store file");
    assert_eq!(on_disk.bookmarks.len(), 1);
    assert_eq!(on_disk.bookmarks[0].id, member.id);
    assert_eq!(
        on_disk.bookmarks[0].group_id,
        None,
        "disk must keep the nulled group_id after the existing bookmark store's save"
    );

    let _ = fs::remove_dir_all(&dir);
}

/// M1.1 吸收段 + Round 9：favorite / last_connected_at 字段——旧格式
/// （缺字段）向后兼容为默认值；roundtrip 保留。
#[test]
fn bookmark_favorite_field_backward_compatible() {
    let dir = temp_dir("favorite-compat");
    let path = dir.join("bookmarks.json");

    // 1. 旧格式落盘：bookmarks 数组条目不带 favorite 字段。
    let legacy = serde_json::json!({
        "bookmarks": [
            {
                "id": "11111111-2222-3333-4444-555555555555",
                "name": "legacy-host",
                "group_id": null,
                "host": "10.0.0.1",
                "port": 22,
                "username": "root",
                "credential_id": null,
                "color": null
            }
        ],
        "groups": []
    });
    std::fs::write(&path, serde_json::to_vec(&legacy).expect("serialize legacy")).expect("write legacy");

    let store = BookmarkStore::load(&path).expect("load legacy store");
    let bookmarks = store.list();
    assert_eq!(bookmarks.len(), 1, "legacy entry loads");
    assert!(!bookmarks[0].favorite, "missing favorite field defaults to false");
    assert!(
        bookmarks[0].last_connected_at.is_none(),
        "missing last_connected_at defaults to None"
    );
    assert!(
        bookmarks[0].tunnels.is_empty(),
        "missing tunnels defaults to empty (M2b legacy bookmarks.json)"
    );

    // 2. 新格式 roundtrip：favorite=true 落盘再读回保持。
    let mut favorite = store.list()[0].clone();
    favorite.favorite = true;
    favorite.name = String::from("favorite-host");
    favorite.last_connected_at = Some(1_700_000_000);
    store.upsert(favorite).expect("upsert favorite");
    drop(store);

    let reopened = BookmarkStore::load(&path).expect("reload");
    let bookmarks = reopened.list();
    assert_eq!(bookmarks.len(), 1);
    assert!(bookmarks[0].favorite, "favorite survives save/load roundtrip");
    assert_eq!(
        bookmarks[0].last_connected_at,
        Some(1_700_000_000),
        "last_connected_at survives save/load roundtrip"
    );

    let _ = fs::remove_dir_all(&dir);
}

// —— 写盘失败回滚（评审 Important 1：错误=磁盘与内存均未应用） ——

/// 把落盘路径替换为目录，强制原子写 rename 失败（跨平台稳定的注入点）。
fn block_store_path(path: &Path) {
    fs::remove_file(path).expect("remove store file");
    fs::create_dir(path).expect("replace store file with directory");
}

fn unblock_store_path(path: &Path) {
    fs::remove_dir(path).expect("remove blocking directory");
}

#[test]
fn bookmark_upsert_write_failure_rolls_back_memory_and_recovers() {
    let dir = temp_dir("write-fail-upsert");
    let path = dir.join("store.json");
    let bookmarks = BookmarkStore::load(&path).expect("load bookmarks");
    let b1 = sample_bookmark(Uuid::new_v4(), None);
    let b2 = sample_bookmark(Uuid::new_v4(), None);

    bookmarks.upsert(b1.clone()).expect("initial upsert writes file");
    block_store_path(&path);

    let err = bookmarks.upsert(b2.clone()).expect_err("write must fail");
    assert!(matches!(err, StoreError::Io(_)), "got {err:?}");
    assert_eq!(
        bookmarks.list(),
        vec![b1.clone()],
        "upsert failure must roll memory back (no ghost bookmark)"
    );

    // 恢复入口：移除阻塞路径后重试同一 upsert。
    unblock_store_path(&path);
    bookmarks.upsert(b2.clone()).expect("retry after path recovery");
    assert_eq!(bookmarks.list(), vec![b1, b2]);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn bookmark_delete_write_failure_rolls_back_memory_and_recovers() {
    let dir = temp_dir("write-fail-delete");
    let path = dir.join("store.json");
    let bookmarks = BookmarkStore::load(&path).expect("load bookmarks");
    let keep = sample_bookmark(Uuid::new_v4(), None);
    let removed = sample_bookmark(Uuid::new_v4(), None);
    bookmarks.upsert(keep.clone()).expect("upsert keep");
    bookmarks.upsert(removed.clone()).expect("upsert removed");
    block_store_path(&path);

    let err = bookmarks.delete(removed.id).expect_err("write must fail");
    assert!(matches!(err, StoreError::Io(_)), "got {err:?}");
    assert_eq!(
        bookmarks.list(),
        vec![keep.clone(), removed.clone()],
        "delete failure must keep bookmark in memory"
    );

    unblock_store_path(&path);
    bookmarks.delete(removed.id).expect("retry delete after recovery");
    assert_eq!(bookmarks.list(), vec![keep]);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn group_delete_write_failure_restores_group_and_bookmark_membership() {
    let dir = temp_dir("write-fail-group-delete");
    let path = dir.join("store.json");
    let group = Group {
        id: Uuid::new_v4(),
        name: String::from("production"),
        parent_id: None,
    };
    let member = sample_bookmark(Uuid::new_v4(), Some(group.id));
    let bookmarks = BookmarkStore::load(&path).expect("load bookmarks");
    bookmarks.upsert(member.clone()).expect("upsert member");
    let groups = GroupStore::load(&path).expect("load groups");
    groups.upsert(group.clone()).expect("upsert group");
    block_store_path(&path);
    // 分组 upsert 已写盘成功后，阻塞路径；删除必须在落盘失败时整组回滚。
    let err = groups.delete(group.id).expect_err("write must fail");
    assert!(matches!(err, StoreError::Io(_)), "got {err:?}");
    assert_eq!(groups.list(), vec![group.clone()], "group restored in memory");
    assert_eq!(
        bookmarks.list(),
        vec![member.clone()],
        "bookmark membership must be restored together"
    );
    assert_eq!(bookmarks.list()[0].group_id, Some(group.id));

    unblock_store_path(&path);
    groups.delete(group.id).expect("retry group delete after recovery");
    assert!(groups.list().is_empty());
    assert!(bookmarks.list()[0].group_id.is_none());

    let _ = fs::remove_dir_all(&dir);
}
