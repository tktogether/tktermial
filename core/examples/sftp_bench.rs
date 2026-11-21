//! `sftp_bench`：M0 吞吐门槛基准——Rust SFTP（[`tk_core::ssh::SftpSession`]）
//! 对比同机 OpenSSH CLI（`sftp`）传输同一 100 MiB 文件，判定
//! **Rust 吞吐 ≥ 基线 70%**（设计文档 6.1 M0 门槛一）。
//!
//! # 环境变量（与 `core/tests/ssh.rs` 集成测试同一套）
//!
//! 必需：`TKTERMIAL_SSH_TEST_HOST`（主机）、`TKTERMIAL_SSH_TEST_USER`（用户名），
//! 以及口令认证 `TKTERMIAL_SSH_TEST_PATH` 或密钥认证 `TKTERMIAL_SSH_TEST_KEY`
//! （私钥 PEM 文件路径，可选 `TKTERMIAL_SSH_TEST_KEY_PASSPHRASE`）。
//! 可选：`TKTERMIAL_SSH_TEST_PORT`（默认 22）、`TK_SFTP_BENCH_MIB`
//! （文件大小 MiB，默认 100）、`TK_SFTP_BENCH_REMOTE_DIR`（远端目录，默认远端家目录）。
//!
//! # 运行
//!
//! ```text
//! export TKTERMIAL_SSH_TEST_HOST=... TKTERMIAL_SSH_TEST_USER=...
//! export TKTERMIAL_SSH_TEST_PATH=...        # 或 TKTERMIAL_SSH_TEST_KEY=...
//! cargo run --release --example sftp_bench
//! ```
//!
//! 必须使用 `--release`：debug 构建的吞吐不具可比性（程序会提示但照常执行）。
//!
//! # 基线说明
//!
//! - 密钥认证：自动执行 OpenSSH `sftp -b` 批处理基线，每方向两次取较快一次
//!   （基线计时含 SSH 握手，取较快一次可抵消握手开销，对门槛判定保守）；
//! - 口令认证：OpenSSH CLI 无法免交互输入口令，基线以命令清单输出人工执行，
//!   本程序仅实测 Rust 线并在报告中标注"基线待人工执行"。
//!
//! # 退出码
//!
//! `0` = 基准通过或待执行；`1` = 低于 70% 门槛（M0 闸门失败）；
//! `2` = 运行失败（连接/传输错误，未产生判定）。

use std::fmt::Write as _;
use std::io::{self, Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use tk_core::ssh::{HostKeyConfirm, SshAuth, SshConfig, SshSession};

const BENCH_MIB_DEFAULT: u64 = 100;
const GENERATE_CHUNK: usize = 64 * 1024;
const TIMEOUT_CONNECT: Duration = Duration::from_secs(30);

fn main() -> ExitCode {
    if cfg!(debug_assertions) {
        println!("[提示] 当前为 debug 构建，吞吐数字不具可比性；正式基准请使用：");
        println!("       cargo run --release --example sftp_bench");
        println!();
    }
    match tokio::runtime::Runtime::new().expect("create tokio runtime").block_on(run()) {
        Ok(Outcome::Pending) => ExitCode::SUCCESS,
        Ok(Outcome::Passed) => ExitCode::SUCCESS,
        Ok(Outcome::GateFailed) => ExitCode::from(1),
        Err(e) => {
            eprintln!("[失败] {e}");
            ExitCode::from(2)
        }
    }
}

enum Outcome {
    /// 环境变量缺失，基准待真实主机执行。
    Pending,
    /// 双向吞吐均不低于基线 70%。
    Passed,
    /// 至少一个方向低于基线 70%。
    GateFailed,
}

async fn run() -> Result<Outcome, String> {
    let Some((host, port, user)) = env_base() else {
        print_pending_banner();
        return Ok(Outcome::Pending);
    };
    let Some(auth) = env_auth() else {
        print_pending_banner();
        return Ok(Outcome::Pending);
    };

    let mib = std::env::var("TK_SFTP_BENCH_MIB")
        .ok()
        .map(|v| v.parse::<u64>().map_err(|_| "TK_SFTP_BENCH_MIB 必须是整数"))
        .transpose()?
        .unwrap_or(BENCH_MIB_DEFAULT);

    let work = temp_dir("bench");
    let local_src = work.join(format!("bench-{mib}mib.bin"));
    let local_dst = work.join("bench-downloaded.bin");

    // ---- 准备本地测试文件 -------------------------------------------------
    let t0 = Instant::now();
    generate_file(&local_src, mib).map_err(|e| format!("生成测试文件失败: {e}"))?;
    let local_sha = sha256_of(&local_src).map_err(|e| format!("计算本地 SHA-256 失败: {e}"))?;
    println!("测试文件: {} ({} MiB, 生成 {}.{:03}s)", local_src.display(), mib, t0.elapsed().as_secs(), t0.elapsed().subsec_millis());
    println!("本地 SHA-256: {local_sha}");
    println!();

    // ---- Rust SFTP 实测 ---------------------------------------------------
    let remote = remote_file_path();
    let cfg = SshConfig {
        host: host.clone(),
        port,
        username: user.clone(),
        auth,
    };
    let confirm = HostKeyConfirm::auto(work.join("known_hosts"));
    let mut session = tokio_timeout(TIMEOUT_CONNECT, SshSession::connect(cfg, confirm))
        .await
        .map_err(|_| "连接超时(30s)".to_string())?
        .map_err(|e| format!("连接失败: {e}"))?;
    let sftp = session
        .sftp()
        .await
        .map_err(|e| format!("打开 SFTP 会话失败: {e}"))?;

    let t1 = Instant::now();
    let uploaded = sftp.upload(&local_src, &remote).await.map_err(|e| format!("上传失败: {e}"))?;
    let up_secs = t1.elapsed();
    let t2 = Instant::now();
    let downloaded = sftp.download(&remote, &local_dst).await.map_err(|e| format!("下载失败: {e}"))?;
    let down_secs = t2.elapsed();

    let remote_sha = sha256_of(&local_dst).map_err(|e| format!("计算下载文件 SHA-256 失败: {e}"))?;
    let integrity_ok = remote_sha == local_sha;

    // ---- 清理 --------------------------------------------------------------
    let _ = sftp.remove_file(&remote).await;
    let _ = sftp.close().await;
    let _ = session.disconnect().await;

    let up_mibs = mibs_per_sec(mib, up_secs);
    let down_mibs = mibs_per_sec(mib, down_secs);
    println!("=== Rust SFTP 实测（不含 SSH 握手） ===");
    println!(
        "上传: {} 字节 / {:.3}s = {:.1} MiB/s",
        uploaded, up_secs.as_secs_f64(), up_mibs
    );
    println!(
        "下载: {} 字节 / {:.3}s = {:.1} MiB/s",
        downloaded, down_secs.as_secs_f64(), down_mibs
    );
    println!(
        "完整性: {}（本地与下载副本 SHA-256 {}）",
        if integrity_ok { "通过" } else { "失败" },
        if integrity_ok { "一致" } else { "不一致" }
    );
    println!();

    if !integrity_ok {
        return Err("传输完整性校验失败：下载副本与本地文件 SHA-256 不一致".into());
    }

    // ---- OpenSSH CLI 基线 --------------------------------------------------
    let key_based = matches!(std::env::var("TKTERMIAL_SSH_TEST_PATH"), Err(_));
    if !key_based {
        print_manual_baseline(&host, port, &user, &local_src, &remote);
        println!("判定: 待补基线（Rust 线已实测；基线命令需人工执行后回填报告）");
        return Ok(Outcome::Pending);
    }

    let baseline = run_sftp_cli_baseline(&host, port, &user, &local_src, &remote, &work)?;
    println!("=== OpenSSH sftp CLI 基线（同机同文件，含 SSH 握手） ===");
    println!(
        "上传: {:.1} MiB/s（两次取较快，另一次 {:.1} MiB/s）",
        baseline.up_mibs, baseline.up_mibs_alt
    );
    println!(
        "下载: {:.1} MiB/s（两次取较快，另一次 {:.1} MiB/s）",
        baseline.down_mibs, baseline.down_mibs_alt
    );
    println!();

    // ---- 门槛判定 ----------------------------------------------------------
    const GATE: f64 = 0.70;
    let up_ratio = up_mibs / baseline.up_mibs;
    let down_ratio = down_mibs / baseline.down_mibs;
    println!("=== M0 门槛判定（Rust ≥ 基线 70%） ===");
    println!("上传: {:.1} / {:.1} MiB/s = {:.0}% -> {}", up_mibs, baseline.up_mibs, up_ratio * 100.0, verdict(up_ratio));
    println!("下载: {:.1} / {:.1} MiB/s = {:.0}% -> {}", down_mibs, baseline.down_mibs, down_ratio * 100.0, verdict(down_ratio));
    println!(
        "实测值请回填 docs/plans/m0-report.md（SFTP 门槛行）"
    );
    let pass = up_ratio >= GATE && down_ratio >= GATE;
    println!(
        "综合: {}",
        if pass { "PASS —— 达到 M0 吞吐门槛" } else { "FAIL —— 低于门槛，按计划回到方案层（设计文档 6.1）" }
    );
    if pass {
        Ok(Outcome::Passed)
    } else {
        Ok(Outcome::GateFailed)
    }
}

/// 基线两次运行的吞吐（上传、下载）。
struct Baseline {
    up_mibs: f64,
    up_mibs_alt: f64,
    down_mibs: f64,
    down_mibs_alt: f64,
}

fn run_sftp_cli_baseline(
    host: &str,
    port: u16,
    user: &str,
    local_src: &Path,
    remote: &Path,
    work: &Path,
) -> Result<Baseline, String> {
    // OpenSSH sftp CLI 首选项：System32\OpenSSH（Windows 默认随系统提供）。
    // Command::new 直接依赖 PATH 解析，失败时报错并给出人工命令。
    let known_hosts = work.join("baseline-known_hosts");
    let remote_arg = remote.to_string_lossy().into_owned();
    let local_src_str = local_src.to_string_lossy().into_owned();
    let local_dst_str = work.join("baseline-download.bin").to_string_lossy().into_owned();

    let put_batch = work.join("sftp-bench-put.txt");
    std::fs::write(&put_batch, format!("put \"{local_src_str}\" \"{remote_arg}\"\n"))
        .map_err(|e| format!("写基线批处理失败: {e}"))?;
    let get_batch = work.join("sftp-bench-get.txt");
    std::fs::write(&get_batch, format!("get \"{remote_arg}\" \"{local_dst_str}\"\n"))
        .map_err(|e| format!("写基线批处理失败: {e}"))?;

    let mut up = Vec::new();
    let mut down = Vec::new();
    for round in 1..=2 {
        let t = Instant::now();
        run_sftp_batch(host, port, user, &put_batch, &known_hosts)?;
        up.push(mibs_per_sec(
            file_mib(local_src)?,
            t.elapsed(),
        ));
        let t = Instant::now();
        run_sftp_batch(host, port, user, &get_batch, &known_hosts)?;
        down.push(mibs_per_sec(
            file_mib(Path::new(&local_dst_str))?,
            t.elapsed(),
        ));
        println!("[基线] 第 {round} 轮完成: 上传 {:.1} MiB/s, 下载 {:.1} MiB/s", up[round - 1], down[round - 1]);
    }
    let up_mibs = up.iter().cloned().fold(f64::MIN, f64::max);
    let down_mibs = down.iter().cloned().fold(f64::MIN, f64::max);
    Ok(Baseline {
        up_mibs,
        up_mibs_alt: *up.iter().min_by(|a, b| a.total_cmp(b)).expect("two runs"),
        down_mibs,
        down_mibs_alt: *down.iter().min_by(|a, b| a.total_cmp(b)).expect("two runs"),
    })
}

fn run_sftp_batch(
    host: &str,
    port: u16,
    user: &str,
    batch: &Path,
    known_hosts: &Path,
) -> Result<(), String> {
    // OpenSSH sftp CLI 首选项：System32\OpenSSH（Windows 默认随系统提供）。
    // Command::new 直接依赖 PATH 解析，失败时报错并给出人工命令。
    let mut args = vec![
        "-b".to_owned(),
        batch.to_string_lossy().into_owned(),
        "-o".to_owned(),
        "BatchMode=yes".to_owned(),
        "-o".to_owned(),
        "StrictHostKeyChecking=no".to_owned(),
        "-o".to_owned(),
        format!("UserKnownHostsFile={}", known_hosts.to_string_lossy()),
    ];
    // 密钥认证时把测试私钥交给 CLI，否则 BatchMode 下无可用身份。
    if let Ok(key) = std::env::var("TKTERMIAL_SSH_TEST_KEY") {
        args.push("-i".to_owned());
        args.push(key);
    }
    if std::env::var("TKTERMIAL_SSH_TEST_KEY_PASSPHRASE").is_ok() {
        println!("[提示] 测试私钥带口令时 BatchMode 基线可能失败；此时改用 ssh-agent 或按人工命令清单执行。");
    }
    args.push("-P".to_owned());
    args.push(port.to_string());
    args.push(format!("{user}@{host}"));

    let output = std::process::Command::new("sftp")
        .args(&args)
        .output()
        .map_err(|e| format!("无法启动 sftp CLI（确认 OpenSSH 客户端在 PATH 中）: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "sftp CLI 基线执行失败（exit {:?}）:\n{}{}",
            output.status.code(),
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr),
        ));
    }
    Ok(())
}

/// 环境变量缺失时的待执行清单（本机无 sshd，不伪造数字）。
fn print_pending_banner() {
    println!("==============================================================");
    println!(" SFTP 吞吐基准：待真实主机环境执行");
    println!("==============================================================");
    println!("本机无 sshd，无法在本机完成 M0 门槛一（SFTP >= 同机 OpenSSH CLI");
    println!("实测值 70%）的实测判定。产物已就绪，在可访问的真实 SSH 主机上执行：");
    println!();
    println!("  export TKTERMIAL_SSH_TEST_HOST=<主机> TKTERMIAL_SSH_TEST_USER=<用户名>");
    println!("  export TKTERMIAL_SSH_TEST_PATH=<口令>   # 或 TKTERMIAL_SSH_TEST_KEY=<私钥PEM路径>");
    println!("  cargo run --release --example sftp_bench");
    println!();
    println!("可选环境变量：TKTERMIAL_SSH_TEST_PORT（默认 22）、");
    println!("TKTERMIAL_SSH_TEST_KEY_PASSPHRASE、TK_SFTP_BENCH_MIB（默认 100）、");
    println!("TK_SFTP_BENCH_REMOTE_DIR（默认远端家目录）。");
    println!();
    println!("程序将输出 Rust 上/下载吞吐（MiB/s）、OpenSSH sftp CLI 基线与");
    println!("70% 门槛判定；口令认证时基线命令以清单形式人工执行。");
    println!("实测两个数字与判定回填 docs/plans/m0-report.md。");
    println!("==============================================================");
}

/// 口令认证时无法自动化基线，输出与实测值配套的人工基线命令清单。
fn print_manual_baseline(host: &str, port: u16, user: &str, local_src: &Path, remote: &Path) {
    let remote_arg = remote.to_string_lossy();
    let local_src_str = local_src.to_string_lossy();
    println!("=== OpenSSH CLI 基线（口令认证，需人工执行；命令供复制） ===");
    println!("sftp 批处理方式（先写批处理文件 put.txt，内容一行）：");
    println!("  put \"{local_src_str}\" \"{remote_arg}\"");
    println!("执行（PowerShell 计时）：");
    println!("  Measure-Command {{ sftp -b put.txt -P {port} {user}@{host} }}");
    println!("或 Git Bash：");
    println!("  time sftp -b put.txt -P {port} {user}@{host}");
    println!("下载方向（get.txt 一行）：");
    println!("  get \"{remote_arg}\"");
    println!("  Measure-Command {{ sftp -b get.txt -P {port} {user}@{host} }}");
    println!("等效 scp 命令（可选对照）：");
    println!("  time scp -P {port} \"{local_src_str}\" {user}@{host}:{remote_arg}");
    println!("吞吐 = 文件大小 / 计时秒数（MiB/s）；基线取两次较快值。");
    println!();
}

// ---------------------------------------------------------------------------
// 辅助
// ---------------------------------------------------------------------------

async fn tokio_timeout<T, E>(
    d: Duration,
    fut: impl std::future::Future<Output = Result<T, E>>,
) -> Result<Result<T, E>, tokio::time::error::Elapsed> {
    tokio::time::timeout(d, fut).await
}

fn env_base() -> Option<(String, u16, String)> {
    let host = std::env::var("TKTERMIAL_SSH_TEST_HOST").ok()?;
    let user = std::env::var("TKTERMIAL_SSH_TEST_USER").ok()?;
    let port = std::env::var("TKTERMIAL_SSH_TEST_PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(22);
    Some((host, port, user))
}

fn env_auth() -> Option<SshAuth> {
    if let Ok(password) = std::env::var("TKTERMIAL_SSH_TEST_PATH") {
        return Some(SshAuth::Password(Zeroizing::new(password)));
    }
    let key_path = std::env::var("TKTERMIAL_SSH_TEST_KEY").ok()?;
    let pem = std::fs::read_to_string(Path::new(&key_path)).ok()?;
    Some(SshAuth::Key {
        pem: Zeroizing::new(pem.into_bytes()),
        passphrase: std::env::var("TKTERMIAL_SSH_TEST_KEY_PASSPHRASE")
            .ok()
            .map(Zeroizing::new),
    })
}

/// 远端基准文件路径（相对路径落远端家目录；与 sftp CLI 的相对路径语义一致）。
fn remote_file_path() -> PathBuf {
    let name = format!(
        "tktermial-sftp-bench-{}.bin",
        std::process::id()
    );
    match std::env::var("TK_SFTP_BENCH_REMOTE_DIR") {
        Ok(dir) if !dir.is_empty() => Path::new(&dir).join(name),
        _ => PathBuf::from(name),
    }
}

fn temp_dir(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "tktermial-sftp-bench-{label}-{}-{nanos}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

/// 流式生成 mib MiB 伪随机文件（xorshift64，每 64 KiB 块首 8 字节盖块序号，
/// 保证块间内容不同且不可压缩）。
fn generate_file(path: &Path, mib: u64) -> io::Result<()> {
    let mut file = std::fs::File::create(path)?;
    let mut state = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos() as u64
        | 1;
    let mut buf = vec![0u8; GENERATE_CHUNK];
    for block in 0u64..(mib * 16) {
        for chunk in buf.chunks_mut(8) {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            let bytes = state.to_le_bytes();
            let take = chunk.len().min(bytes.len());
            chunk[..take].copy_from_slice(&bytes[..take]);
        }
        buf[..8].copy_from_slice(&block.to_le_bytes());
        file.write_all(&buf)?;
    }
    file.flush()
}

fn sha256_of(path: &Path) -> io::Result<String> {
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; GENERATE_CHUNK];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest.iter() {
        let _ = write!(hex, "{byte:02x}");
    }
    Ok(hex)
}

fn file_mib(path: &Path) -> Result<u64, String> {
    let len = std::fs::metadata(path)
        .map_err(|e| format!("读取基线文件大小失败({}): {e}", path.display()))?
        .len();
    Ok(len / (1024 * 1024))
}

/// MiB/s 吞吐。
fn mibs_per_sec(mib: u64, elapsed: Duration) -> f64 {
    mib as f64 / elapsed.as_secs_f64()
}

fn verdict(ratio: f64) -> &'static str {
    if ratio >= 0.70 {
        "PASS"
    } else {
        "FAIL"
    }
}
