//! store 集成测试：roundtrip、删组置空、损坏文件报 Corrupt。

use std::fs;
use std::path::PathBuf;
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
