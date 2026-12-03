//! 快捷命令独立存储与命令模型的集成测试。
//!
//! 覆盖：CRUD、重排集合校验、重名、Unicode 长度边界、200 条上限、原子写、
//! 损坏隔离、未来版本只读、并发保存与同路径共享状态。

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Barrier};
use std::time::{SystemTime, UNIX_EPOCH};

use tk_core::model::QuickCommand;
use tk_core::store::{
    MAX_QUICK_COMMAND_CHARS, MAX_QUICK_COMMAND_DESCRIPTION_CHARS, MAX_QUICK_COMMAND_NAME_CHARS,
    MAX_QUICK_COMMANDS, QUICK_COMMANDS_SCHEMA_VERSION, QuickCommandStore, QuickCommandStoreError,
    QuickCommandValidationError, validate_quick_commands,
};
use uuid::Uuid;

fn temp_dir(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system clock before epoch")
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "tktermial-quick-commands-it-{label}-{}-{nanos}",
        std::process::id()
    ));
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn quick_command(name: &str) -> QuickCommand {
    QuickCommand {
        id: Uuid::new_v4(),
        name: String::from(name),
        command: format!("echo {name}"),
        description: None,
        sort_order: 0,
    }
}

fn read_json(path: &Path) -> serde_json::Value {
    let bytes = fs::read(path).expect("read quick commands file");
    serde_json::from_slice(&bytes).expect("parse quick commands file")
}

fn persisted_names(path: &Path) -> Vec<String> {
    read_json(path)["commands"]
        .as_array()
        .expect("commands array")
        .iter()
        .map(|command| command["name"].as_str().expect("command name").to_owned())
        .collect()
}

fn persisted_sort_orders(path: &Path) -> Vec<u32> {
    read_json(path)["commands"]
        .as_array()
        .expect("commands array")
        .iter()
        .map(|command| command["sort_order"].as_u64().expect("sort order") as u32)
        .collect()
}

fn tmp_entries(dir: &Path) -> Vec<String> {
    fs::read_dir(dir)
        .expect("read temp dir")
        .map(|entry| {
            entry
                .expect("dir entry")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .filter(|name| name.ends_with(".tmp"))
        .collect()
}

fn backup_entries(dir: &Path) -> Vec<String> {
    fs::read_dir(dir)
        .expect("read temp dir")
        .map(|entry| {
            entry
                .expect("dir entry")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .filter(|name| name.starts_with("quick_commands.json.bak-"))
        .collect()
}

fn assert_validation(error: QuickCommandStoreError, expected: QuickCommandValidationError) {
    match error {
        QuickCommandStoreError::Invalid(actual) => assert_eq!(actual, expected),
        other => panic!("expected validation error {expected:?}, got {other:?}"),
    }
}

/// 模型缺省字段：description → None，sort_order → 0；serde 往返保持。
#[test]
fn quick_command_serde_defaults_optional_fields() {
    let id = Uuid::new_v4();
    let json = serde_json::json!({
        "id": id.to_string(),
        "name": "list",
        "command": "ls -la"
    });
    let command: QuickCommand = serde_json::from_value(json).expect("deserialize command");
    assert_eq!(command.id, id);
    assert!(command.description.is_none());
    assert_eq!(command.sort_order, 0);

    let roundtrip = serde_json::to_value(&command).expect("serialize command");
    assert_eq!(roundtrip["description"], serde_json::Value::Null);
    assert_eq!(roundtrip["sort_order"], 0);
}

/// 文件缺失：空列表、schema 1、可写；首次 upsert 建立文档。
#[test]
fn missing_file_loads_empty_and_first_write_creates_schema_one() {
    let dir = temp_dir("missing");
    let path = dir.join("quick_commands.json");
    let store = QuickCommandStore::load(&path).expect("load missing file");
    assert!(store.list().is_empty());
    assert_eq!(store.schema_version(), QUICK_COMMANDS_SCHEMA_VERSION);
    assert!(!store.is_read_only());
    assert!(store.recovery_notice().is_none());
    assert!(!path.exists(), "加载不得创建文件");

    let command = quick_command("one");
    store.upsert(command.clone()).expect("first upsert");
    let listed = store.list();
    assert_eq!(listed, vec![command]);
    assert_eq!(listed[0].sort_order, 0);

    let value = read_json(&path);
    assert_eq!(value["schema_version"], QUICK_COMMANDS_SCHEMA_VERSION);
    assert_eq!(value["commands"][0]["name"], "one");
    assert_eq!(value["commands"][0]["command"], "echo one");
    assert_eq!(value["commands"][0]["sort_order"], 0);
    assert!(value["commands"][0]["description"].is_null());
    assert!(tmp_entries(&dir).is_empty(), "成功后不得遗留 .tmp");
    let _ = fs::remove_dir_all(&dir);
}

/// 增删改查：更新保留位置、删除连续化、重新加载内容一致。
#[test]
fn crud_roundtrip_preserves_fields_order_and_persistence() {
    let dir = temp_dir("crud");
    let path = dir.join("quick_commands.json");
    let first = quick_command("first");
    let second = quick_command("second");
    let third = quick_command("third");
    {
        let store = QuickCommandStore::load(&path).expect("load store");
        for command in [&first, &second, &third] {
            store.upsert(command.clone()).expect("seed command");
        }
        assert_eq!(
            store
                .list()
                .iter()
                .map(|command| command.name.as_str())
                .collect::<Vec<_>>(),
            vec!["first", "second", "third"]
        );
        assert_eq!(persisted_sort_orders(&path), vec![0, 1, 2]);

        let mut updated = second.clone();
        updated.name = String::from("second-updated");
        updated.command = String::from("printf '%s\\n' updated");
        updated.description = Some(String::from("updated description"));
        updated.sort_order = 99; // 存储忽略调用方排序，保留原位置
        store.upsert(updated.clone()).expect("update command");
        let listed = store.list();
        assert_eq!(listed.len(), 3);
        let mut expected = updated;
        expected.sort_order = 1;
        assert_eq!(listed[1], expected);
        assert_eq!(listed[1].sort_order, 1);

        store.delete(first.id).expect("delete command");
        let listed = store.list();
        assert_eq!(
            listed
                .iter()
                .map(|command| command.name.as_str())
                .collect::<Vec<_>>(),
            vec!["second-updated", "third"]
        );
        assert_eq!(
            listed
                .iter()
                .map(|command| command.sort_order)
                .collect::<Vec<_>>(),
            vec![0, 1]
        );
        assert_eq!(persisted_names(&path), vec!["second-updated", "third"]);
        assert_eq!(persisted_sort_orders(&path), vec![0, 1]);
        assert!(tmp_entries(&dir).is_empty());
    }

    let reopened = QuickCommandStore::load(&path).expect("reload store");
    let listed = reopened.list();
    assert_eq!(listed.len(), 2);
    assert_eq!(listed[0].name, "second-updated");
    assert_eq!(
        listed[0].description.as_deref(),
        Some("updated description")
    );
    assert_eq!(listed[1].name, "third");
    let _ = fs::remove_dir_all(&dir);
}

/// 删除不存在的 id：Ok 且不发起写盘（目标只读也不失败）。
#[cfg(windows)]
#[test]
fn delete_missing_id_is_noop_without_writing() {
    let dir = temp_dir("delete-missing");
    let path = dir.join("quick_commands.json");
    let store = QuickCommandStore::load(&path).expect("load store");
    store.upsert(quick_command("one")).expect("seed command");
    let before = fs::read(&path).expect("read before");
    let original_permissions = fs::metadata(&path).expect("metadata").permissions();
    let mut readonly = original_permissions.clone();
    readonly.set_readonly(true);
    fs::set_permissions(&path, readonly).expect("make file read-only");

    store
        .delete(Uuid::new_v4())
        .expect("deleting a missing id is a no-op");
    assert_eq!(store.list().len(), 1);
    assert_eq!(
        fs::read(&path).expect("read after"),
        before,
        "无操作不得改写文件"
    );

    fs::set_permissions(&path, original_permissions).expect("restore permissions");
    let _ = fs::remove_dir_all(&dir);
}

/// 重名（trim 后相同）拒绝；同 id 更新允许。
#[test]
fn duplicate_name_is_rejected_but_same_id_update_is_allowed() {
    let dir = temp_dir("duplicate-name");
    let path = dir.join("quick_commands.json");
    let store = QuickCommandStore::load(&path).expect("load store");
    let first = quick_command("build");
    store.upsert(first.clone()).expect("seed first");
    let before = fs::read(&path).expect("read before");

    let mut duplicate = quick_command("  build  ");
    duplicate.id = Uuid::new_v4();
    let error = store
        .upsert(duplicate)
        .expect_err("duplicate name rejected");
    assert_validation(
        error,
        QuickCommandValidationError::DuplicateName {
            name: String::from("build"),
        },
    );
    assert_eq!(store.list(), vec![first.clone()], "内存未应用");
    assert_eq!(fs::read(&path).expect("read after"), before, "磁盘未改写");

    let mut renamed = first.clone();
    renamed.name = String::from("build-renamed");
    store.upsert(renamed).expect("same id update");
    assert_eq!(store.list()[0].name, "build-renamed");
    let _ = fs::remove_dir_all(&dir);
}

/// 名称/命令 trim 后为空拒绝；错误码稳定。
#[test]
fn empty_name_and_command_are_rejected() {
    let dir = temp_dir("empty");
    let path = dir.join("quick_commands.json");
    let store = QuickCommandStore::load(&path).expect("load store");

    let mut blank_name = quick_command("x");
    blank_name.name = String::from("   ");
    let error = store.upsert(blank_name).expect_err("blank name rejected");
    assert_validation(error, QuickCommandValidationError::EmptyName);

    let mut blank_command = quick_command("x");
    blank_command.command = String::from(" \t\r\n ");
    let error = store
        .upsert(blank_command)
        .expect_err("blank command rejected");
    assert_validation(error, QuickCommandValidationError::EmptyCommand);
    assert_eq!(
        QuickCommandValidationError::EmptyCommand.code(),
        "empty_command"
    );
    assert!(store.list().is_empty());
    assert!(!path.exists(), "校验失败不得创建文件");
    let _ = fs::remove_dir_all(&dir);
}

/// 长度边界按 Unicode chars（不是字节）：100/8000/500 通过，+1 拒绝。
#[test]
fn length_boundaries_use_unicode_chars() {
    let dir = temp_dir("length");
    let path = dir.join("quick_commands.json");
    let store = QuickCommandStore::load(&path).expect("load store");

    let mut max_name = quick_command("x");
    max_name.name = "汉".repeat(MAX_QUICK_COMMAND_NAME_CHARS);
    store.upsert(max_name).expect("name at limit accepted");

    let mut long_name = quick_command("y");
    long_name.name = "汉".repeat(MAX_QUICK_COMMAND_NAME_CHARS + 1);
    let error = store.upsert(long_name).expect_err("name over limit");
    assert_validation(
        error,
        QuickCommandValidationError::NameTooLong {
            actual: MAX_QUICK_COMMAND_NAME_CHARS + 1,
            max: MAX_QUICK_COMMAND_NAME_CHARS,
        },
    );

    let mut max_command = quick_command("max-command");
    max_command.command = "汉".repeat(MAX_QUICK_COMMAND_CHARS);
    store
        .upsert(max_command)
        .expect("command at limit accepted");

    let mut long_command = quick_command("long-command");
    long_command.command = "汉".repeat(MAX_QUICK_COMMAND_CHARS + 1);
    let error = store.upsert(long_command).expect_err("command over limit");
    assert_validation(
        error,
        QuickCommandValidationError::CommandTooLong {
            actual: MAX_QUICK_COMMAND_CHARS + 1,
            max: MAX_QUICK_COMMAND_CHARS,
        },
    );

    let mut max_description = quick_command("max-description");
    max_description.description = Some("😀".repeat(MAX_QUICK_COMMAND_DESCRIPTION_CHARS));
    store
        .upsert(max_description)
        .expect("description at limit accepted");

    let mut long_description = quick_command("long-description");
    long_description.description = Some("😀".repeat(MAX_QUICK_COMMAND_DESCRIPTION_CHARS + 1));
    let error = store
        .upsert(long_description)
        .expect_err("description over limit");
    assert_validation(
        error,
        QuickCommandValidationError::DescriptionTooLong {
            actual: MAX_QUICK_COMMAND_DESCRIPTION_CHARS + 1,
            max: MAX_QUICK_COMMAND_DESCRIPTION_CHARS,
        },
    );

    // 字节数远超上限但字符数合规：不得按字节拒绝。
    assert_eq!("汉".repeat(100).chars().count(), 100);
    assert!("汉".repeat(100).len() > 100);
    let _ = fs::remove_dir_all(&dir);
}

/// 200 条上限：200 条可加载/更新，追加第 201 条被拒绝且不写盘。
#[test]
fn command_count_limit_is_200() {
    let dir = temp_dir("count-limit");
    let path = dir.join("quick_commands.json");
    let commands: Vec<serde_json::Value> = (0..MAX_QUICK_COMMANDS)
        .map(|index| {
            serde_json::json!({
                "id": Uuid::new_v4().to_string(),
                "name": format!("command-{index}"),
                "command": format!("echo {index}"),
                "sort_order": index as u32
            })
        })
        .collect();
    let doc = serde_json::json!({
        "schema_version": QUICK_COMMANDS_SCHEMA_VERSION,
        "commands": commands
    });
    fs::write(
        &path,
        serde_json::to_vec_pretty(&doc).expect("serialize seed doc"),
    )
    .expect("write seed doc");

    let store = QuickCommandStore::load(&path).expect("load 200 commands");
    assert_eq!(store.list().len(), MAX_QUICK_COMMANDS);
    let before = fs::read(&path).expect("read before");

    let error = store
        .upsert(quick_command("overflow"))
        .expect_err("201st command rejected");
    assert_validation(
        error,
        QuickCommandValidationError::TooManyCommands {
            actual: MAX_QUICK_COMMANDS + 1,
            max: MAX_QUICK_COMMANDS,
        },
    );
    assert_eq!(store.list().len(), MAX_QUICK_COMMANDS);
    assert_eq!(fs::read(&path).expect("read after"), before);

    // 200 条时更新既有条目仍允许。
    let mut update = store.list()[0].clone();
    update.command = String::from("echo updated");
    store.upsert(update).expect("update at limit");
    assert_eq!(store.list().len(), MAX_QUICK_COMMANDS);
    let _ = fs::remove_dir_all(&dir);
}

/// 重排必须 id 集合完全一致：缺失/未知/重复/长度不符均拒绝且不写盘。
#[test]
fn reorder_requires_exact_id_set() {
    let dir = temp_dir("reorder-mismatch");
    let path = dir.join("quick_commands.json");
    let store = QuickCommandStore::load(&path).expect("load store");
    let first = quick_command("first");
    let second = quick_command("second");
    let third = quick_command("third");
    for command in [&first, &second, &third] {
        store.upsert(command.clone()).expect("seed command");
    }
    let before = fs::read(&path).expect("read before");
    let unknown = Uuid::new_v4();

    let error = store
        .reorder(&[first.id, second.id])
        .expect_err("missing id rejected");
    assert_validation(
        error,
        QuickCommandValidationError::ReorderMismatch {
            expected: 3,
            actual: 2,
            missing: 1,
            unknown: 0,
            duplicate: 0,
        },
    );

    let error = store
        .reorder(&[first.id, second.id, unknown])
        .expect_err("unknown id rejected");
    assert_validation(
        error,
        QuickCommandValidationError::ReorderMismatch {
            expected: 3,
            actual: 3,
            missing: 1,
            unknown: 1,
            duplicate: 0,
        },
    );

    let error = store
        .reorder(&[first.id, first.id, third.id])
        .expect_err("duplicate id rejected");
    assert_validation(
        error,
        QuickCommandValidationError::ReorderMismatch {
            expected: 3,
            actual: 3,
            missing: 1,
            unknown: 0,
            duplicate: 1,
        },
    );

    let error = store
        .reorder(&[first.id, second.id, third.id, unknown])
        .expect_err("extra id rejected");
    assert_validation(
        error,
        QuickCommandValidationError::ReorderMismatch {
            expected: 3,
            actual: 4,
            missing: 0,
            unknown: 1,
            duplicate: 0,
        },
    );

    assert_eq!(
        fs::read(&path).expect("read after"),
        before,
        "所有失败重排均不得写盘"
    );
    assert_eq!(
        store
            .list()
            .iter()
            .map(|command| command.name.as_str())
            .collect::<Vec<_>>(),
        vec!["first", "second", "third"]
    );
    let _ = fs::remove_dir_all(&dir);
}

/// 合法重排：顺序与 sort_order 连续化并落盘；空集合重排成功。
#[test]
fn reorder_applies_order_and_normalizes_sort_order() {
    let dir = temp_dir("reorder-ok");
    let path = dir.join("quick_commands.json");
    let store = QuickCommandStore::load(&path).expect("load store");
    let first = quick_command("first");
    let second = quick_command("second");
    let third = quick_command("third");
    for command in [&first, &second, &third] {
        store.upsert(command.clone()).expect("seed command");
    }

    store
        .reorder(&[third.id, first.id, second.id])
        .expect("valid reorder");
    let listed = store.list();
    assert_eq!(
        listed
            .iter()
            .map(|command| command.name.as_str())
            .collect::<Vec<_>>(),
        vec!["third", "first", "second"]
    );
    assert_eq!(
        listed
            .iter()
            .map(|command| command.sort_order)
            .collect::<Vec<_>>(),
        vec![0, 1, 2]
    );
    assert_eq!(persisted_names(&path), vec!["third", "first", "second"]);
    assert_eq!(persisted_sort_orders(&path), vec![0, 1, 2]);

    let empty_dir = temp_dir("reorder-empty");
    let empty_path = empty_dir.join("quick_commands.json");
    let empty = QuickCommandStore::load(&empty_path).expect("load empty store");
    empty.reorder(&[]).expect("empty reorder");
    let _ = fs::remove_dir_all(&empty_dir);
    let _ = fs::remove_dir_all(&dir);
}

/// 原子写失败：内存回滚、旧文件原样、无 .tmp 残留。
#[cfg(windows)]
#[test]
fn write_failure_rolls_back_and_keeps_old_file() {
    let dir = temp_dir("write-failure");
    let path = dir.join("quick_commands.json");
    let store = QuickCommandStore::load(&path).expect("load store");
    let first = quick_command("first");
    store.upsert(first.clone()).expect("seed command");
    let before = fs::read(&path).expect("read before");
    let original_permissions = fs::metadata(&path).expect("metadata").permissions();
    let mut readonly = original_permissions.clone();
    readonly.set_readonly(true);
    fs::set_permissions(&path, readonly).expect("make file read-only");

    let error = store
        .upsert(quick_command("second"))
        .expect_err("read-only target fails the atomic write");
    assert!(
        matches!(error, QuickCommandStoreError::Io(_)),
        "write failure surfaces as io: {error}"
    );
    assert_eq!(store.list(), vec![first], "内存已回滚");
    assert_eq!(fs::read(&path).expect("read after"), before, "磁盘未被改写");
    assert!(tmp_entries(&dir).is_empty(), "失败后不得遗留 .tmp");

    fs::set_permissions(&path, original_permissions).expect("restore permissions");
    let _ = fs::remove_dir_all(&dir);
}

/// 损坏文件：原样隔离为 `.bak-<ms>`、空列表、恢复通知；随后写入恢复。
#[test]
fn corrupt_file_is_isolated_with_backup_and_notice() {
    let dir = temp_dir("corrupt");
    let path = dir.join("quick_commands.json");
    let corrupt = b"{ this is not json".to_vec();
    fs::write(&path, &corrupt).expect("write corrupt file");

    let store = QuickCommandStore::load(&path).expect("load corrupt file");
    assert!(store.list().is_empty(), "损坏后以空列表继续");
    assert_eq!(store.schema_version(), QUICK_COMMANDS_SCHEMA_VERSION);
    assert!(!store.is_read_only());
    assert!(!path.exists(), "原文件已被移走");
    assert!(tmp_entries(&dir).is_empty());

    let notice = store.recovery_notice().expect("recovery notice");
    assert!(
        notice.backup_file.starts_with("quick_commands.json.bak-"),
        "backup name: {}",
        notice.backup_file
    );
    assert_eq!(
        fs::read(&notice.backup_path).expect("read backup"),
        corrupt,
        "备份必须原样保留损坏内容"
    );
    assert_eq!(backup_entries(&dir), vec![notice.backup_file.clone()]);

    store
        .upsert(quick_command("recovered"))
        .expect("write after quarantine");
    assert_eq!(persisted_names(&path), vec!["recovered"]);
    assert_eq!(
        fs::read(&notice.backup_path).expect("backup still intact"),
        corrupt
    );
    let _ = fs::remove_dir_all(&dir);
}

/// 版本 1 但内容不合法（重名）同样按损坏隔离，避免带病数据被写回。
#[test]
fn semantically_invalid_version_one_file_is_isolated() {
    let dir = temp_dir("invalid-semantic");
    let path = dir.join("quick_commands.json");
    let duplicate_names = serde_json::json!({
        "schema_version": 1,
        "commands": [
            {"id": Uuid::new_v4().to_string(), "name": "same", "command": "echo 1", "sort_order": 0},
            {"id": Uuid::new_v4().to_string(), "name": "same", "command": "echo 2", "sort_order": 1}
        ]
    });
    fs::write(
        &path,
        serde_json::to_vec_pretty(&duplicate_names).expect("serialize"),
    )
    .expect("write invalid file");

    let store = QuickCommandStore::load(&path).expect("load invalid file");
    assert!(store.list().is_empty());
    let notice = store.recovery_notice().expect("recovery notice");
    assert!(notice.backup_file.starts_with("quick_commands.json.bak-"));
    assert!(!path.exists());
    let _ = fs::remove_dir_all(&dir);
}

/// 未来版本：只读加载，不隔离、不覆写；所有写操作返回只读错误。
#[test]
fn future_schema_version_is_read_only_and_never_overwritten() {
    let dir = temp_dir("future");
    let path = dir.join("quick_commands.json");
    // commands 形态故意与版本 1 不同：只探测版本，不得据此误隔离。
    let future = br#"{
        "schema_version": 2,
        "commands": {"next": "format"},
        "new_field": true
    }"#
    .to_vec();
    fs::write(&path, &future).expect("write future file");

    let store = QuickCommandStore::load(&path).expect("load future file");
    assert!(store.is_read_only());
    assert_eq!(store.schema_version(), 2);
    assert!(store.list().is_empty());
    assert!(store.recovery_notice().is_none(), "未来版本不得隔离");
    assert!(backup_entries(&dir).is_empty(), "不得产生 .bak");

    assert!(matches!(
        store.upsert(quick_command("x")),
        Err(QuickCommandStoreError::ReadOnly {
            found: 2,
            supported: QUICK_COMMANDS_SCHEMA_VERSION,
        })
    ));
    assert!(matches!(
        store.delete(Uuid::new_v4()),
        Err(QuickCommandStoreError::ReadOnly {
            found: 2,
            supported: QUICK_COMMANDS_SCHEMA_VERSION,
        })
    ));
    assert!(matches!(
        store.reorder(&[]),
        Err(QuickCommandStoreError::ReadOnly {
            found: 2,
            supported: QUICK_COMMANDS_SCHEMA_VERSION,
        })
    ));
    assert!(matches!(
        store.save(),
        Err(QuickCommandStoreError::ReadOnly {
            found: 2,
            supported: QUICK_COMMANDS_SCHEMA_VERSION,
        })
    ));
    assert_eq!(
        fs::read(&path).expect("read future file"),
        future,
        "未来版本文件保持原样"
    );
    assert!(tmp_entries(&dir).is_empty());
    let _ = fs::remove_dir_all(&dir);
}

/// 缺少 schema_version 按 1 处理；缺 sort_order/description 使用默认值。
#[test]
fn missing_schema_version_defaults_to_one() {
    let dir = temp_dir("missing-version");
    let path = dir.join("quick_commands.json");
    let id = Uuid::new_v4();
    let doc = serde_json::json!({
        "commands": [
            {"id": id.to_string(), "name": "legacy", "command": "echo legacy"}
        ]
    });
    fs::write(&path, serde_json::to_vec_pretty(&doc).expect("serialize"))
        .expect("write legacy file");

    let store = QuickCommandStore::load(&path).expect("load legacy file");
    assert_eq!(store.schema_version(), QUICK_COMMANDS_SCHEMA_VERSION);
    let listed = store.list();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, id);
    assert_eq!(listed[0].sort_order, 0);
    assert!(listed[0].description.is_none());

    store.upsert(quick_command("next")).expect("append command");
    let value = read_json(&path);
    assert_eq!(value["schema_version"], QUICK_COMMANDS_SCHEMA_VERSION);
    assert_eq!(persisted_names(&path), vec!["legacy", "next"]);
    assert_eq!(persisted_sort_orders(&path), vec![0, 1]);
    let _ = fs::remove_dir_all(&dir);
}

/// 加载时按 sort_order 稳定排序并连续化；加载本身不写盘。
#[test]
fn load_sorts_by_sort_order_and_normalizes_without_writing() {
    let dir = temp_dir("normalize-load");
    let path = dir.join("quick_commands.json");
    let commands = serde_json::json!([
        {"id": Uuid::new_v4().to_string(), "name": "last", "command": "echo 3", "sort_order": 9},
        {"id": Uuid::new_v4().to_string(), "name": "first", "command": "echo 1", "sort_order": 2},
        {"id": Uuid::new_v4().to_string(), "name": "second", "command": "echo 2", "sort_order": 2}
    ]);
    let doc = serde_json::json!({"schema_version": 1, "commands": commands});
    fs::write(&path, serde_json::to_vec_pretty(&doc).expect("serialize")).expect("write file");
    let before = fs::read(&path).expect("read before");

    let store = QuickCommandStore::load(&path).expect("load store");
    let listed = store.list();
    assert_eq!(
        listed
            .iter()
            .map(|command| command.name.as_str())
            .collect::<Vec<_>>(),
        vec!["first", "second", "last"],
        "按 sort_order 稳定排序（并列保持文件顺序）"
    );
    assert_eq!(
        listed
            .iter()
            .map(|command| command.sort_order)
            .collect::<Vec<_>>(),
        vec![0, 1, 2]
    );
    assert_eq!(
        fs::read(&path).expect("read after"),
        before,
        "加载不得改写文件"
    );
    let _ = fs::remove_dir_all(&dir);
}

/// 并发 upsert：全部保留、sort_order 唯一连续、无 .tmp 残留。
#[test]
fn concurrent_upserts_are_serialized() {
    let dir = temp_dir("concurrent");
    let path = dir.join("quick_commands.json");
    let store = Arc::new(QuickCommandStore::load(&path).expect("load store"));
    let thread_count = 8usize;
    let barrier = Arc::new(Barrier::new(thread_count));
    let mut handles = Vec::new();
    for index in 0..thread_count {
        let store = Arc::clone(&store);
        let barrier = Arc::clone(&barrier);
        handles.push(std::thread::spawn(move || {
            let mut command = quick_command(&format!("concurrent-{index}"));
            command.command = format!("echo {index}");
            barrier.wait();
            store.upsert(command)
        }));
    }
    for handle in handles {
        handle
            .join()
            .expect("writer thread")
            .expect("concurrent upsert");
    }

    let listed = store.list();
    assert_eq!(listed.len(), thread_count);
    let names: HashSet<String> = listed.iter().map(|command| command.name.clone()).collect();
    for index in 0..thread_count {
        assert!(
            names.contains(&format!("concurrent-{index}")),
            "missing concurrent-{index}"
        );
    }
    let sort_orders: HashSet<u32> = listed.iter().map(|command| command.sort_order).collect();
    assert_eq!(
        sort_orders,
        (0..thread_count as u32).collect::<HashSet<_>>(),
        "sort_order 连续且唯一"
    );
    assert!(tmp_entries(&dir).is_empty(), "并发写后不得遗留 .tmp");

    let value = read_json(&path);
    assert_eq!(
        value["commands"].as_array().expect("commands").len(),
        thread_count,
        "磁盘内容为最后一次完整写入"
    );
    let _ = fs::remove_dir_all(&dir);
}

/// 同路径重复加载共享同一份内存状态与写锁（单写者）。
#[test]
fn same_path_loads_share_state() {
    let dir = temp_dir("shared-state");
    let path = dir.join("quick_commands.json");
    let first = QuickCommandStore::load(&path).expect("first load");
    let second = QuickCommandStore::load(&path).expect("second load");
    first
        .upsert(quick_command("from-first"))
        .expect("first upsert");
    assert_eq!(second.list().len(), 1, "共享内存状态");
    second
        .upsert(quick_command("from-second"))
        .expect("second upsert");
    assert_eq!(first.list().len(), 2, "两个实例看到同一集合");
    assert_eq!(persisted_names(&path), vec!["from-first", "from-second"]);
    let _ = fs::remove_dir_all(&dir);
}

/// 集合级校验：重复 id、重复名称、超限均返回结构化错误。
#[test]
fn collection_validation_reports_structured_variants() {
    let first = quick_command("same");
    let mut second = quick_command("same");
    second.id = first.id;
    assert_eq!(
        validate_quick_commands(&[first.clone(), second]),
        Err(QuickCommandValidationError::DuplicateId { id: first.id })
    );

    let mut same_name = quick_command("  same  ");
    same_name.id = Uuid::new_v4();
    assert_eq!(
        validate_quick_commands(&[first.clone(), same_name]),
        Err(QuickCommandValidationError::DuplicateName {
            name: String::from("same"),
        })
    );

    let commands: Vec<QuickCommand> = (0..=MAX_QUICK_COMMANDS)
        .map(|index| {
            let mut command = quick_command(&format!("name-{index}"));
            command.id = Uuid::new_v4();
            command
        })
        .collect();
    assert_eq!(
        validate_quick_commands(&commands),
        Err(QuickCommandValidationError::TooManyCommands {
            actual: MAX_QUICK_COMMANDS + 1,
            max: MAX_QUICK_COMMANDS,
        })
    );
}
