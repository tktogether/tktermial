//! Task 4 命令层测试：传输 IPC 的可测薄封装。
//!
//! 覆盖 brief Step 1：TransferJob→TransferItem 映射、冲突预判（注入
//! stat/存在性探针的 true/false 两路）、local_list_dir（临时目录真实文件）
//! 与事件名常量。命令本体只做参数装配，后端服务由 Task 3 测试覆盖。

use std::collections::HashSet;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use tk_core::ssh::TransferFingerprint;
use tktermial_lib::commands::{
    ensure_overwrite_authorized, finalize_local, item_to_dto, job_to_item,
    part_path_belongs_to_target, part_path_for, remote_rename_mode, resolve_conflict,
    sha256_check_order, validate_resume_request, verify_transfer_complete, ConflictDecision,
    ConflictStrategy, ExistsFuture, RemoteRenameMode, Sha256CheckSource, TargetProbe, TransferJob,
};
use tktermial_lib::local_fs::list_dir;
use tktermial_lib::transfers::{
    done_event_name, progress_event_name, Direction, TransferItem, TransferJob as ServiceTransferJob,
    TransferState,
};

/// 注入存在性探针：按预置路径集合回答 true/false。
struct FakeProbe {
    paths: Arc<Mutex<HashSet<String>>>,
    queries: Arc<Mutex<Vec<String>>>,
}

impl FakeProbe {
    fn new(paths: &[&str]) -> Self {
        Self {
            paths: Arc::new(Mutex::new(paths.iter().map(|s| s.to_string()).collect())),
            queries: Arc::new(Mutex::new(Vec::new())),
        }
    }

    /// 记录一次查询（用于断言候选名按 n 递增探测）。
    fn queried(&self, path: &str) -> bool {
        self.queries
            .lock()
            .expect("fake probe poisoned")
            .iter()
            .any(|query| query == path)
    }
}

impl TargetProbe for FakeProbe {
    fn exists(&self, path: String) -> ExistsFuture {
        self.queries
            .lock()
            .expect("fake probe poisoned")
            .push(path.clone());
        let exists = self.paths.lock().expect("fake probe poisoned").contains(&path);
        Box::pin(async move { Ok(exists) })
    }
}

/// 唯一临时目录（并行用例互不干扰）。
fn temp_dir(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system clock before epoch")
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "tktermial-transfer-cmd-{label}-{}-{nanos}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn upload_job() -> TransferJob {
    TransferJob {
        session_id: 7,
        direction: Direction::Upload,
        local_path: String::from("/local/source.bin"),
        remote_path: String::from("/remote/target.bin"),
        conflict: None,
        part_path: None,
        offset: None,
        source_fingerprint: None,
    }
}

fn download_job() -> TransferJob {
    TransferJob {
        session_id: 9,
        direction: Direction::Download,
        local_path: String::from("/local/target.bin"),
        remote_path: String::from("/remote/source.bin"),
        conflict: None,
        part_path: None,
        offset: None,
        source_fingerprint: None,
    }
}

/// TransferJob→TransferItem：方向决定“解析后的目标路径”落在哪一侧。
#[test]
fn transfer_job_maps_to_item_with_direction_specific_target() {
    let upload = job_to_item(&upload_job(), String::from("/remote/renamed.bin"), 4096);
    assert_eq!(upload.session_id, 7, "session id preserved");
    assert_eq!(upload.direction, Direction::Upload, "direction preserved");
    assert_eq!(upload.local_path, "/local/source.bin", "upload keeps local source");
    assert_eq!(upload.remote_path, "/remote/renamed.bin", "upload target is remote path");
    assert_eq!(upload.size, 4096, "size from source fingerprint/stat");
    assert_eq!(upload.offset, 0, "new item starts at zero offset");
    assert_eq!(upload.state, TransferState::Queued, "new item is queued");
    assert_eq!(upload.error, None, "no error on enqueue");

    let download = job_to_item(&download_job(), String::from("/local/renamed.bin"), 1024);
    assert_eq!(download.session_id, 9, "session id preserved");
    assert_eq!(download.direction, Direction::Download, "direction preserved");
    assert_eq!(download.remote_path, "/remote/source.bin", "download keeps remote source");
    assert_eq!(download.local_path, "/local/renamed.bin", "download target is local path");
    assert_eq!(download.size, 1024, "size from remote stat");
}

/// 恢复请求：旧 `part_path` 与 `offset` 原样进入队列条目（实际长度由服务校正）。
#[test]
fn transfer_job_maps_restore_part_path_and_offset() {
    let mut job = upload_job();
    job.part_path = Some(String::from("/remote/target.bin.42.part"));
    job.offset = Some(700);
    let item = job_to_item(&job, String::from("/remote/target.bin"), 1000);
    assert_eq!(
        item.part_path, "/remote/target.bin.42.part",
        "restore reuses the caller-provided part path"
    );
    assert_eq!(item.offset, 700, "stored offset seeds the initial view");
    assert_eq!(item.size, 1000, "size still comes from source stat");
}

/// 普通入队不携带恢复字段：缺失的 part_path/offset/conflict/指纹反序列化为 None。
#[test]
fn transfer_job_missing_restore_fields_deserializes() {
    let json = r#"{"session_id":7,"direction":"upload","local_path":"/local/a","remote_path":"/remote/b"}"#;
    let job: TransferJob = serde_json::from_str(json).expect("normal job deserializes");
    assert!(job.conflict.is_none());
    assert!(job.part_path.is_none());
    assert!(job.offset.is_none());
    assert!(job.source_fingerprint.is_none());
}

/// 跨会话重绑：旧源指纹随 job 进入队列条目，供服务首次尝试复核。
#[test]
fn transfer_job_carries_source_fingerprint_into_item() {
    let mut job = upload_job();
    job.part_path = Some(String::from("/remote/target.bin.42.part"));
    job.offset = Some(700);
    job.source_fingerprint = Some(TransferFingerprint {
        size: 1000,
        mtime_secs: None,
    });
    let item = job_to_item(&job, String::from("/remote/target.bin"), 1000);
    assert_eq!(
        item.fingerprint,
        Some(TransferFingerprint {
            size: 1000,
            mtime_secs: None,
        }),
        "fingerprint preserved for first-attempt validation"
    );

    // 线格式：mtime 缺省/`null` 均反序列化为 None。
    let json = r#"{"session_id":7,"direction":"upload","local_path":"/local/a","remote_path":"/remote/b","source_fingerprint":{"size":10}}"#;
    let job: TransferJob = serde_json::from_str(json).expect("fingerprint job deserializes");
    assert_eq!(
        job.source_fingerprint,
        Some(TransferFingerprint {
            size: 10,
            mtime_secs: None,
        })
    );
}

/// 恢复续传防御：part_path 必须有 source_fingerprint；普通新入队不受影响。
#[test]
fn fingerprintless_part_reuse_is_rejected() {
    let mut job = upload_job();
    job.part_path = Some(String::from("/remote/target.bin.42.part"));
    let error = validate_resume_request(&job).expect_err("fingerprintless resume rejected");
    assert!(
        error.contains("source_fingerprint"),
        "error explains the missing credential: {error}"
    );

    job.source_fingerprint = Some(TransferFingerprint {
        size: 1000,
        mtime_secs: None,
    });
    validate_resume_request(&job).expect("fingerprint carries resume accepted");

    let fresh = upload_job();
    validate_resume_request(&fresh).expect("fresh enqueue has no part to validate");
}

/// 恢复 part 路径必须形如 `{target}.{旧id}.part`，拒绝任意文件复用。
#[test]
fn restore_part_path_must_belong_to_target() {
    assert!(part_path_belongs_to_target(
        "/remote/target.bin",
        "/remote/target.bin.42.part"
    ));
    assert!(part_path_belongs_to_target(
        "C:\\Users\\me\\Downloads\\file.zip",
        "C:\\Users\\me\\Downloads\\file.zip.3.part"
    ));
    for probe in [
        "",
        "/remote/target.bin",
        "/remote/target.bin.part",
        "/remote/target.bin.42.PART",
        "/remote/target.bin.42.part.extra",
        "/remote/target.bin..part",
        "/remote/target.bin.-1.part",
        "/remote/target.bin.1a.part",
        "/remote/target-other.bin.42.part",
        "/remote/target.bin/../evil.42.part",
        "/etc/passwd",
    ] {
        assert!(
            !part_path_belongs_to_target("/remote/target.bin", probe),
            "must reject {probe:?}"
        );
    }
}

/// `.part` 命名契约：`{目标路径}.{transferId}.part`（只认本任务自己的 part）。
#[test]
fn part_path_embeds_transfer_id() {
    assert_eq!(part_path_for("/remote/target.bin", 12), "/remote/target.bin.12.part");
    assert_eq!(
        part_path_for("C:\\Users\\me\\Downloads\\file.zip", 3),
        "C:\\Users\\me\\Downloads\\file.zip.3.part"
    );
}

/// 目标不存在：按原路径入队，不报告冲突。
#[tokio::test]
async fn conflict_free_target_queues_original_path() {
    let probe = FakeProbe::new(&[]);
    let decision = resolve_conflict("/remote/free.bin", None, &probe)
        .await
        .expect("probe succeeds");
    assert_eq!(
        decision,
        ConflictDecision::Queue {
            target: String::from("/remote/free.bin"),
            rename_candidate: None,
        }
    );
}

/// 目标已存在且未指定策略：返回 conflict=true 与候选名，不入队。
#[tokio::test]
async fn existing_target_without_strategy_reports_conflict() {
    let probe = FakeProbe::new(&["/remote/dup.txt"]);
    let decision = resolve_conflict("/remote/dup.txt", None, &probe)
        .await
        .expect("probe succeeds");
    assert_eq!(
        decision,
        ConflictDecision::Conflict {
            rename_candidate: String::from("dup (1).txt"),
        }
    );
}

/// Overwrite：目标已存在仍按原路径入队（覆盖由 finalize 落实）。
#[tokio::test]
async fn overwrite_strategy_queues_original_path() {
    let probe = FakeProbe::new(&["/remote/dup.txt"]);
    let decision = resolve_conflict("/remote/dup.txt", Some(ConflictStrategy::Overwrite), &probe)
        .await
        .expect("probe succeeds");
    assert_eq!(
        decision,
        ConflictDecision::Queue {
            target: String::from("/remote/dup.txt"),
            rename_candidate: None,
        }
    );
}

/// Skip：目标已存在时该任务不入队。
#[tokio::test]
async fn skip_strategy_does_not_queue() {
    let probe = FakeProbe::new(&["/remote/dup.txt"]);
    let decision = resolve_conflict("/remote/dup.txt", Some(ConflictStrategy::Skip), &probe)
        .await
        .expect("probe succeeds");
    assert_eq!(decision, ConflictDecision::Skip);
}

/// Rename：目标与 `name (1)` 均占用时使用 `name (2)`，并回传候选名。
#[tokio::test]
async fn rename_strategy_uses_next_free_candidate() {
    let probe = FakeProbe::new(&["/remote/dup.txt", "/remote/dup (1).txt"]);
    let decision = resolve_conflict("/remote/dup.txt", Some(ConflictStrategy::Rename), &probe)
        .await
        .expect("probe succeeds");
    assert_eq!(
        decision,
        ConflictDecision::Queue {
            target: String::from("/remote/dup (2).txt"),
            rename_candidate: Some(String::from("dup (2).txt")),
        }
    );
    assert!(probe.queried("/remote/dup (2).txt"), "candidate itself was probed");
}

/// 无扩展名/点文件：候选名追加在文件名末尾。
#[tokio::test]
async fn rename_candidate_handles_names_without_extension() {
    let probe = FakeProbe::new(&["/remote/README", "/remote/.bashrc"]);
    let readme = resolve_conflict("/remote/README", None, &probe)
        .await
        .expect("probe succeeds");
    assert_eq!(
        readme,
        ConflictDecision::Conflict {
            rename_candidate: String::from("README (1)"),
        }
    );
    let dotfile = resolve_conflict("/remote/.bashrc", None, &probe)
        .await
        .expect("probe succeeds");
    assert_eq!(
        dotfile,
        ConflictDecision::Conflict {
            rename_candidate: String::from(".bashrc (1)"),
        }
    );
}

/// local_list_dir：真实文件系统读取，目录优先 + 名称大小写不敏感升序。
#[test]
fn local_list_dir_returns_real_entries() {
    let dir = temp_dir("list");
    std::fs::create_dir(dir.join("zdirectory")).expect("create subdir");
    std::fs::write(dir.join("b.txt"), b"hello").expect("write b");
    std::fs::write(dir.join("A.TXT"), b"abc").expect("write A");

    let entries = list_dir(&dir).expect("list local dir");
    assert_eq!(entries.len(), 3, "all entries listed");
    let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
    assert_eq!(names, ["zdirectory", "A.TXT", "b.txt"], "directories first, then case-insensitive names");
    assert!(entries[0].is_dir, "subdirectory flagged");
    assert!(!entries[1].is_dir, "file not flagged as directory");
    assert_eq!(entries[1].size, 3, "A.TXT size");
    assert_eq!(entries[2].size, 5, "b.txt size");
    assert_eq!(
        Path::new(&entries[2].path),
        dir.join("b.txt"),
        "entry path is the joined absolute path"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

/// local_list_dir：路径不存在时返回 NotFound（不静默返回空列表）。
#[test]
fn local_list_dir_missing_path_errors() {
    let dir = temp_dir("missing");
    let missing = dir.join("does-not-exist");
    let err = list_dir(&missing).expect_err("missing dir must error");
    assert_eq!(err.kind(), ErrorKind::NotFound, "missing path is NotFound");
    let _ = std::fs::remove_dir_all(&dir);
}

/// 队列 DTO：offset 呈现为 bytes_done，状态/方向为小写线格式。
#[test]
fn transfer_item_to_dto_maps_offset_and_state() {
    let item = TransferItem {
        id: 5,
        session_id: 2,
        direction: Direction::Download,
        local_path: String::from("/local/out.bin"),
        remote_path: String::from("/remote/in.bin"),
        part_path: String::from("/local/out.bin.5.part"),
        size: 2048,
        offset: 512,
        state: TransferState::Paused,
        error: Some(String::from("paused")),
        fingerprint: Some(TransferFingerprint {
            size: 2048,
            mtime_secs: Some(1_700_000_000),
        }),
        overwrite_authorized: false,
    };
    let dto = item_to_dto(&item);
    assert_eq!(dto.id, 5, "id mapped");
    assert_eq!(dto.session_id, 2, "session id mapped");
    assert_eq!(dto.direction, Direction::Download, "direction mapped");
    assert_eq!(dto.bytes_done, 512, "offset exposed as bytes_done");
    assert_eq!(dto.size, 2048, "size mapped");
    assert_eq!(dto.state, TransferState::Paused, "state mapped");
    assert_eq!(
        dto.fingerprint,
        item.fingerprint,
        "fingerprint exposed for persistence/rebind"
    );
    assert_eq!(
        dto.part_path, "/local/out.bin.5.part",
        "part path exposed for restart restore persistence"
    );
    assert_eq!(dto.error.as_deref(), Some("paused"), "error mapped");
}

/// IPC 枚举线格式：方向/状态/冲突策略均为小写字符串（前端 TS 联合类型）。
#[test]
fn ipc_enums_use_lowercase_wire_names() {
    assert_eq!(serde_json::to_string(&Direction::Upload).unwrap(), "\"upload\"");
    assert_eq!(serde_json::to_string(&Direction::Download).unwrap(), "\"download\"");
    assert_eq!(serde_json::to_string(&TransferState::Running).unwrap(), "\"running\"");
    assert_eq!(
        serde_json::to_string(&ConflictStrategy::Overwrite).unwrap(),
        "\"overwrite\""
    );
    assert_eq!(
        serde_json::to_string(&ConflictStrategy::Rename).unwrap(),
        "\"rename\""
    );
}

/// 完成大小校验：本次复制字节数必须恰好补齐 offset→size（短/超长都拒绝）。
#[test]
fn verify_transfer_complete_requires_exact_size() {
    let job = ServiceTransferJob {
        id: 1,
        session_id: 1,
        direction: Direction::Upload,
        local_path: String::from("/local/src.bin"),
        remote_path: String::from("/remote/dst.bin"),
        part_path: String::from("/remote/dst.bin.1.part"),
        offset: 0,
        size: 100,
        verify_sha256: false,
    };
    assert!(verify_transfer_complete(&job, 100).is_ok(), "exact size accepted");
    for copied in [0u64, 40, 99, 101] {
        assert!(
            verify_transfer_complete(&job, copied).is_err(),
            "copied {copied} must be rejected for expected size 100"
        );
    }

    let resumed = ServiceTransferJob { offset: 60, ..job };
    assert!(verify_transfer_complete(&resumed, 40).is_ok(), "resume completes remaining bytes");
    assert!(verify_transfer_complete(&resumed, 39).is_err(), "short resume rejected");
}

/// 完成校验读取顺序：Upload 本地源→远端 part；Download 远端源→本地 part。
#[test]
fn sha256_check_order_maps_direction_to_source_and_target() {
    assert_eq!(
        sha256_check_order(Direction::Upload),
        (Sha256CheckSource::Local, Sha256CheckSource::Remote),
        "upload compares local source with the remote .part"
    );
    assert_eq!(
        sha256_check_order(Direction::Download),
        (Sha256CheckSource::Remote, Sha256CheckSource::Local),
        "download compares the remote source with the local .part"
    );
}

/// 收尾覆盖授权：未授权且目标已存在 → 拒绝、原目标与 `.part` 均保留；
/// 授权后才替换目标（I2 越权删除的覆盖测试）。
#[tokio::test]
async fn finalize_local_requires_authorization_before_replacing_target() {
    let dir = temp_dir("finalize-auth");
    let part = dir.join("new.bin.1.part");
    let target = dir.join("new.bin");
    std::fs::write(&part, b"new-content").expect("write part");
    std::fs::write(&target, b"old-content").expect("write target");

    let err = finalize_local(&part, &target, false)
        .await
        .expect_err("unauthorized overwrite must fail");
    assert!(err.contains("not authorized"), "reason: {err}");
    assert_eq!(
        std::fs::read(&target).expect("read target"),
        b"old-content",
        "existing target preserved"
    );
    assert_eq!(
        std::fs::read(&part).expect("read part"),
        b"new-content",
        ".part preserved for retry/inspection"
    );

    finalize_local(&part, &target, true)
        .await
        .expect("authorized overwrite replaces target");
    assert_eq!(
        std::fs::read(&target).expect("read replaced target"),
        b"new-content",
        "authorized overwrite applied"
    );
    assert!(!part.exists(), ".part renamed away");

    // 目标不存在时无需覆盖授权即可收尾。
    let free_part = dir.join("free.bin.2.part");
    let free_target = dir.join("free.bin");
    std::fs::write(&free_part, b"free-content").expect("write free part");
    finalize_local(&free_part, &free_target, false)
        .await
        .expect("new target needs no authorization");
    assert!(free_target.exists(), "free target produced");

    let _ = std::fs::remove_dir_all(&dir);
}

/// 队列条目携带覆盖授权：仅 Overwrite 策略为 true（Rename/无策略默认拒绝替换）。
#[test]
fn job_to_item_carries_overwrite_authorization_only_for_overwrite() {
    for (conflict, expected) in [
        (None, false),
        (Some(ConflictStrategy::Skip), false),
        (Some(ConflictStrategy::Rename), false),
        (Some(ConflictStrategy::Overwrite), true),
    ] {
        let mut job = upload_job();
        job.conflict = conflict;
        let item = job_to_item(&job, String::from("/remote/target.bin"), 1);
        assert_eq!(
            item.overwrite_authorized, expected,
            "conflict {conflict:?} authorization"
        );
    }
    assert!(
        ensure_overwrite_authorized("/remote/target.bin", false, false).is_ok(),
        "absent target needs no authorization"
    );
    assert!(
        ensure_overwrite_authorized("/remote/target.bin", true, false).is_err(),
        "existing target without authorization rejected"
    );
}

/// 事件名契约：`transfer://progress/{id}` / `transfer://done/{id}`。
#[test]
fn transfer_event_names_are_stable() {
    assert_eq!(progress_event_name(1), "transfer://progress/1");
    assert_eq!(progress_event_name(42), "transfer://progress/42");
    assert_eq!(done_event_name(1), "transfer://done/1");
    assert_eq!(done_event_name(42), "transfer://done/42");
}

/// `remote_rename` 的 overwrite 裁定：仅显式 true 走安全覆盖；
/// 缺省/false 保持严格 rename（目标出现即失败，不静默覆盖）。
#[test]
fn remote_rename_overwrite_flag_selects_mode() {
    assert_eq!(
        remote_rename_mode(None),
        RemoteRenameMode::Strict,
        "missing overwrite defaults to strict rename"
    );
    assert_eq!(
        remote_rename_mode(Some(false)),
        RemoteRenameMode::Strict,
        "explicit false stays strict"
    );
    assert_eq!(
        remote_rename_mode(Some(true)),
        RemoteRenameMode::Overwrite,
        "confirmed overwrite uses safe replacement"
    );
}
