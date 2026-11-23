//! SFTP 目录管理 API 集成测试。
//!
//! 全部用例 `#[ignore]`：依赖真实 SSH 主机（本机无 sshd），环境变量与
//! `tests/sftp.rs` / `tests/ssh.rs` 一致——`TKTERMIAL_SSH_TEST_HOST`（主机）、
//! `TKTERMIAL_SSH_TEST_USER`（用户名）、`TKTERMIAL_SSH_TEST_PORT`（可选，默认 22）、
//! 口令认证 `TKTERMIAL_SSH_TEST_PATH` 或密钥认证 `TKTERMIAL_SSH_TEST_KEY`
//! （私钥 PEM 文件路径）+ 可选 `TKTERMIAL_SSH_TEST_KEY_PASSPHRASE`（私钥口令）、
//! 可选 `TKTERMIAL_SSH_TEST_REMOTE_DIR`（远端测试目录，默认远端家目录）。
//! 环境变量齐备时以 `cargo test -p core --test sftp_dir -- --ignored` 运行。

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use zeroize::Zeroizing;

use tk_core::ssh::{HostKeyConfirm, RemoteEntry, SshAuth, SshConfig, SshSession};

/// 上传到远端、随后参与列表/重命名/递归删除断言的测试内容。
const PAYLOAD: &[u8] = b"tktermial sftp dir lifecycle payload\n";

// ---------------------------------------------------------------------------
// 集成测试辅助（与 tests/sftp.rs 同一套环境变量约定）
// ---------------------------------------------------------------------------

/// 在系统临时目录下创建一次性的独立目录，测试之间互不影响。
fn temp_dir(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system clock before epoch")
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "tktermial-sftp-dir-test-{}-{}-{}",
        label,
        std::process::id(),
        nanos
    ));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

/// 集成测试基础配置：HOST（必需）+ USER（必需）+ PORT（可选，默认 22）。
fn base_env() -> Option<(String, u16, String)> {
    let host = std::env::var("TKTERMIAL_SSH_TEST_HOST").ok()?;
    let user = std::env::var("TKTERMIAL_SSH_TEST_USER").ok()?;
    let port = std::env::var("TKTERMIAL_SSH_TEST_PORT")
        .ok()
        .map(|p| p.parse().expect("TKTERMIAL_SSH_TEST_PORT must be a u16"))
        .unwrap_or(22);
    Some((host, port, user))
}

/// 口令与密钥任一可用即可，与 tests/sftp.rs 的取材顺序一致。
fn auth_from_env() -> Option<SshAuth> {
    if let Ok(password) = std::env::var("TKTERMIAL_SSH_TEST_PATH") {
        return Some(SshAuth::Password(Zeroizing::new(password)));
    }
    let key_path = std::env::var("TKTERMIAL_SSH_TEST_KEY").ok()?;
    let pem = std::fs::read_to_string(Path::new(&key_path)).expect("read private key file");
    Some(SshAuth::Key {
        pem: Zeroizing::new(pem.into_bytes()),
        passphrase: std::env::var("TKTERMIAL_SSH_TEST_KEY_PASSPHRASE")
            .ok()
            .map(Zeroizing::new),
    })
}

/// known_hosts 写入一次性临时文件（TOFU 自动确认）。
fn host_key_confirm() -> HostKeyConfirm {
    HostKeyConfirm::auto(temp_dir("known-hosts").join("known_hosts"))
}

/// 集成测试建立会话（主机 + 认证材料任一缺失时打印说明并跳过）。
async fn connect_session() -> Option<SshSession> {
    let Some((host, port, user)) = base_env() else {
        eprintln!("TKTERMIAL_SSH_TEST_HOST/USER 未设置，跳过");
        return None;
    };
    let Some(auth) = auth_from_env() else {
        eprintln!("TKTERMIAL_SSH_TEST_PATH/KEY 均未设置，跳过");
        return None;
    };
    let cfg = SshConfig {
        host,
        port,
        username: user,
        auth,
    };
    // 30 秒超时包裹，避免不可达主机让测试长时间挂起。
    let session = tokio::time::timeout(
        Duration::from_secs(30),
        SshSession::connect(cfg, host_key_confirm()),
    )
    .await
    .unwrap_or_else(|_| panic!("ssh connect exceeded 30s"))
    .expect("connect");
    Some(session)
}

/// 远端测试根目录：可选目录前缀，缺省为远端家目录（`.`）。
fn remote_root() -> String {
    match std::env::var("TKTERMIAL_SSH_TEST_REMOTE_DIR") {
        Ok(dir) if !dir.is_empty() => dir,
        _ => ".".to_owned(),
    }
}

/// SFTP 使用 POSIX 路径：按 `/` 拼接，避免本地平台路径规则介入。
fn join_remote(base: &str, name: &str) -> String {
    if base.ends_with('/') {
        format!("{base}{name}")
    } else {
        format!("{base}/{name}")
    }
}

/// 进程号 + 纳秒时间戳的独占后缀，避免并行/重复运行互相踩踏。
fn unique_suffix() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system clock before epoch")
        .as_nanos();
    format!("{}-{}", std::process::id(), nanos)
}

/// 列表排序契约：目录优先，其后按名称大小写不敏感升序（稳定排序）。
fn assert_sorted(entries: &[RemoteEntry]) {
    for pair in entries.windows(2) {
        let (a, b) = (&pair[0], &pair[1]);
        match (a.is_dir, b.is_dir) {
            (true, false) => {}
            (false, true) => panic!(
                "directory must sort before file: {} before {}",
                a.name, b.name
            ),
            _ => assert!(
                a.name.to_lowercase() <= b.name.to_lowercase(),
                "names must sort case-insensitively ascending: {} before {}",
                a.name,
                b.name
            ),
        }
    }
}

// ---------------------------------------------------------------------------
// 集成测试（#[ignore]）：需要真实 SSH 主机
// ---------------------------------------------------------------------------

/// 单连接覆盖全部目录管理断言。
///
/// 共享主机对短时间内的连续 SSH 连接有节流（实测同一进程的第三条连接
/// 在打开 sftp 子系统时被服务器断开），故本文件只建立一条会话，按
/// “根目录列表 → stat 缺失 → mkdir/list → rename → 递归删除”顺序执行。
#[tokio::test]
#[ignore = "需要真实 SSH 主机：设置 TKTERMIAL_SSH_TEST_HOST/USER/PATH 或 /KEY 后以 --ignored 运行"]
async fn sftp_directory_api_closed_loop() {
    let Some(mut session) = connect_session().await else {
        return;
    };
    let sftp = session.sftp().await.expect("open sftp session");

    let root = remote_root();
    let local_dir = temp_dir("closed-loop");

    // 根目录列表非空，且排序契约（目录优先、名称大小写不敏感升序）成立。
    let root_entries = sftp.list_dir(&root).await.expect("list remote root");
    assert!(
        !root_entries.is_empty(),
        "remote test root {root} listing must not be empty"
    );
    assert_sorted(&root_entries);

    // stat 不存在的路径 → None（而非错误）。
    let absent = join_remote(&root, &format!("tktermial-sftp-absent-{}", unique_suffix()));
    assert!(
        sftp.stat(&absent)
            .await
            .expect("stat absent path")
            .is_none(),
        "stat of a missing path must yield None (not an error)"
    );

    let dir_name = format!("tktermial-sftp-dir-test-{}", unique_suffix());
    let dir = join_remote(&root, &dir_name);
    let subdir_name = "子目录 含空格";
    let subdir = join_remote(&dir, subdir_name);
    let renamed_subdir_name = "改名 子目录";
    let renamed_subdir = join_remote(&dir, renamed_subdir_name);
    let file_name = "文件 1.txt";
    let file = join_remote(&dir, file_name);
    let renamed_file_name = "改名 后.txt";
    let renamed_file = join_remote(&dir, renamed_file_name);

    sftp.mkdir(&dir).await.expect("mkdir test dir");
    sftp.mkdir(&subdir).await.expect("mkdir nested dir");

    // mkdir → stat/list 可见，stat 名称取路径最后一段。
    let dir_stat = sftp
        .stat(&dir)
        .await
        .expect("stat test dir")
        .expect("test dir exists");
    assert!(dir_stat.is_dir, "mkdir must create a directory");
    assert_eq!(dir_stat.name, dir_name, "stat name is the path basename");

    let local_file = local_dir.join("payload.txt");
    std::fs::write(&local_file, PAYLOAD).expect("write local payload");
    let uploaded = sftp
        .upload(&local_file, Path::new(&file))
        .await
        .expect("upload payload with non-ascii/space name");
    assert_eq!(uploaded, PAYLOAD.len() as u64);

    let listed = sftp.list_dir(&dir).await.expect("list test dir");
    assert_eq!(listed.len(), 2, "test dir must contain exactly two entries");
    assert_sorted(&listed);
    assert!(listed[0].is_dir, "directories sort before files");
    assert_eq!(listed[0].name, subdir_name);
    assert_eq!(listed[0].path, subdir);
    assert!(!listed[1].is_dir);
    assert_eq!(listed[1].name, file_name);
    assert_eq!(listed[1].path, file);
    assert_eq!(listed[1].size, PAYLOAD.len() as u64);

    let file_stat = sftp
        .stat(&file)
        .await
        .expect("stat payload")
        .expect("payload exists");
    assert!(!file_stat.is_dir);
    assert_eq!(file_stat.size, PAYLOAD.len() as u64);
    assert_eq!(file_stat.name, file_name);

    // rename：旧路径消失、新路径存在、列表同步更新。
    sftp.rename(&file, &renamed_file)
        .await
        .expect("rename payload");
    assert!(
        sftp.stat(&file).await.expect("stat old name").is_none(),
        "renamed source must disappear from its old path"
    );
    assert!(
        sftp.stat(&renamed_file)
            .await
            .expect("stat new name")
            .is_some(),
        "renamed target must exist"
    );
    let listed = sftp.list_dir(&dir).await.expect("list after rename");
    assert_sorted(&listed);
    assert!(
        listed.iter().any(|entry| entry.name == renamed_file_name),
        "renamed payload must be visible in the listing"
    );
    assert!(
        !listed.iter().any(|entry| entry.name == file_name),
        "old payload name must be gone from the listing"
    );

    sftp.rename(&subdir, &renamed_subdir)
        .await
        .expect("rename nested dir");
    let renamed_dir_stat = sftp
        .stat(&renamed_subdir)
        .await
        .expect("stat renamed dir")
        .expect("renamed dir exists");
    assert!(
        renamed_dir_stat.is_dir,
        "renamed entry keeps directory type"
    );

    // 安全覆盖重命名：目标文件存在 → 替换成功、源消失、目标为源内容，
    // 临时/备份文件不残留。
    let overwrite_source = join_remote(&dir, "overwrite-source.txt");
    let overwrite_target = join_remote(&dir, "overwrite-target.txt");
    let source_payload = b"new overwrite payload\n";
    let target_payload = b"old target payload\n";
    let local_source = local_dir.join("overwrite-source.txt");
    let local_target = local_dir.join("overwrite-target.txt");
    std::fs::write(&local_source, source_payload).expect("write overwrite source");
    std::fs::write(&local_target, target_payload).expect("write overwrite target");
    sftp.upload(&local_source, Path::new(&overwrite_source))
        .await
        .expect("upload overwrite source");
    sftp.upload(&local_target, Path::new(&overwrite_target))
        .await
        .expect("upload overwrite target");
    sftp.rename_overwrite(&overwrite_source, &overwrite_target)
        .await
        .expect("file target is safely replaced");
    assert!(
        sftp.stat(&overwrite_source)
            .await
            .expect("stat overwrite source")
            .is_none(),
        "overwrite source must disappear after replacement"
    );
    let replaced = sftp
        .stat(&overwrite_target)
        .await
        .expect("stat overwrite target")
        .expect("overwrite target exists");
    assert_eq!(
        replaced.size,
        source_payload.len() as u64,
        "target holds the replacement payload"
    );
    let downloaded = local_dir.join("overwrite-downloaded.txt");
    sftp.download(Path::new(&overwrite_target), &downloaded)
        .await
        .expect("download replaced target");
    assert_eq!(
        std::fs::read(&downloaded).expect("read downloaded target"),
        source_payload,
        "replacement content matches the source"
    );
    let overwrite_listing = sftp.list_dir(&dir).await.expect("list after overwrite");
    assert!(
        !overwrite_listing
            .iter()
            .any(|entry| entry.name.contains(".tktermial-")),
        "temp/backup rename artifacts must not remain: {overwrite_listing:?}"
    );

    // 目标为目录：明确拒绝且不递归删除、不移动源。
    let overwrite_dir = join_remote(&dir, "overwrite-dir");
    sftp.mkdir(&overwrite_dir).await.expect("mkdir overwrite dir target");
    let dir_source = join_remote(&dir, "dir-source.txt");
    let local_dir_source = local_dir.join("dir-source.txt");
    std::fs::write(&local_dir_source, b"directory target source\n")
        .expect("write directory target source");
    sftp.upload(&local_dir_source, Path::new(&dir_source))
        .await
        .expect("upload directory target source");
    let error = sftp
        .rename_overwrite(&dir_source, &overwrite_dir)
        .await
        .expect_err("directory target must be rejected");
    assert!(
        error.to_string().contains("directory"),
        "directory rejection must be explicit: {error}"
    );
    assert!(
        sftp.stat(&dir_source)
            .await
            .expect("stat dir source")
            .is_some(),
        "source must remain after directory rejection"
    );
    assert!(
        sftp.stat(&overwrite_dir)
            .await
            .expect("stat dir target")
            .expect("directory target exists")
            .is_dir,
        "directory target must remain a directory"
    );

    // 递归删除：目录与嵌套目录/文件全部消失。
    sftp.remove_dir_recursive(&dir)
        .await
        .expect("recursive remove test dir");
    assert!(
        sftp.stat(&dir).await.expect("stat removed dir").is_none(),
        "remove_dir_recursive must delete the root directory"
    );
    assert!(
        sftp.stat(&renamed_subdir)
            .await
            .expect("stat removed nested dir")
            .is_none(),
        "remove_dir_recursive must delete nested directories"
    );
    let parent = sftp.list_dir(&root).await.expect("list parent dir");
    assert!(
        !parent.iter().any(|entry| entry.name == dir_name),
        "removed test dir must be gone from the parent listing"
    );

    sftp.close().await.expect("close sftp session");
    session.disconnect().await.expect("disconnect");
    let _ = std::fs::remove_dir_all(&local_dir);
}
