//! Task 8 集成测试：SessionService 事件管线（不经 Tauri 运行时，直接消费
//! 有界 mpsc 通道）。
//!
//! 覆盖 brief Step 1 四组断言与 closed 事件路径：
//! 1. Local 会话 echo：write `echo tk_ok` → output 含 `tk_ok`；
//! 2. 高吞吐：python 子进程输出 100 MiB，模式串出现次数守恒 + 耗时记录；
//! 3. UTF-8 边界：连续中文字节流按任意 3 字节分块增量解码无损；
//! 4. resize 不报错；
//! 5. 进程退出产生 closed 事件（带原因），session_close 幂等；
//! 6. 输出闸门：attach 前缓冲、attach 后按序冲刷（Task 9 冒烟发现的
//!    ConPTY DSR 竞态回归测试）。
//!
//! ConPTY 握手：ConPTY 启动即发出 DSR 光标查询（`\x1b[6n`）并等待终端应答
//! 后才开始渲染输出。真终端（xterm.js）会自动应答；测试以助手模拟同一
//! 行为——先应答 DSR 再写入输入，避免竞态导致输出停滞。

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tk_core::credentials::CredentialStore;
use tk_core::store::BookmarkStore;
use tktermial_lib::session::{
    AppError, CHANNEL_BLOCKS, FailureCode, OUTPUT_CHUNK_MAX, SessionEvent, SessionFailure,
    SessionKind, SessionService,
};
use tokio::sync::mpsc::Receiver;

/// 单事件等待超时（100 MiB 管线中单块间隔远小于此值）。
const EVENT_TIMEOUT: Duration = Duration::from_secs(60);
/// ConPTY 握手（等待 DSR）超时。
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(30);
/// echo / utf8 用例的单事件超时。
const SHORT_TIMEOUT: Duration = Duration::from_secs(20);

/// 在 ASCII 路径下建测试专用目录（ConPTY 输入按控制台代码页解释，
/// 避免中文用户名路径引入编码噪声），返回目录路径。
fn test_dir(tag: &str) -> PathBuf {
    let base = std::env::var("CARGO_TARGET_TMPDIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir());
    let dir = base.join(format!("t8-{tag}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("create test dir");
    dir
}

/// 构造独立于其它用例的 SessionService（空书签库 + 新建凭证库）。
fn make_service(dir: &Path) -> SessionService {
    let bookmarks =
        Arc::new(BookmarkStore::load(&dir.join("bookmarks.json")).expect("bookmark store"));
    let credentials = Arc::new(
        CredentialStore::create(&dir.join("vault.json"), "t8-test-master").expect("credential store"),
    );
    SessionService::new(bookmarks, credentials, dir.join("known_hosts"))
}

/// 在 `dir` 下写 python 脚本，返回路径。
fn write_script(dir: &Path, name: &str, body: &str) -> PathBuf {
    let path = dir.join(name);
    std::fs::File::create(&path)
        .expect("create script")
        .write_all(body.as_bytes())
        .expect("write script");
    path
}

/// 打开本地 shell 会话并完成启动握手：若终端侧发来 DSR 光标查询
/// （`\x1b[6n`，ConPTY 启动即问且渲染在应答前停滞；真终端由 xterm.js 自动
/// 应答），测试以真终端身份应答；再等 shell 提示符渲染出现——提示符在场
/// 后 shell 才真正可输入，此后写入命令无竞态。返回 (id, 事件接收端)。
async fn open_shell(service: &SessionService) -> (u64, Receiver<SessionEvent>) {
    // Windows 用 cmd.exe（ConPTY 承载）；其余平台用服务默认 shell（$SHELL）。
    let shell = if cfg!(windows) { Some("cmd.exe".into()) } else { None };
    let (id, mut rx) = service
        .open(SessionKind::Local { shell })
        .await
        .expect("open local shell session");
    // 与前端一致：注册完事件消费（此处为通道接收端）后再放行输出闸门，
    // ConPTY 启动探测（DSR）等首批输出由缓冲按序冲刷。
    service.attach(id);
    let mut replied = false;
    let mut seen: Vec<u8> = Vec::new();
    let deadline = Instant::now();
    loop {
        let ev = tokio::time::timeout(HANDSHAKE_TIMEOUT, rx.recv())
            .await
            .expect("timed out waiting for shell startup output")
            .expect("event channel dropped during shell handshake");
        match ev {
            SessionEvent::Output(data) => {
                assert!(data.len() <= OUTPUT_CHUNK_MAX, "output chunk exceeds 256 KiB cap");
                if !replied && data.windows(4).any(|w| w == b"\x1b[6n") {
                    replied = true;
                    service.write(id, b"\x1b[1;1R".to_vec()).await.expect("reply dsr");
                }
                seen.extend_from_slice(&data);
                // cmd.exe 提示符以 `>` 结尾；bash/zsh 常见 `$`，root 为 `#`。
                let prompt = seen
                    .windows(1)
                    .any(|w| w == b">" || w == b"$" || w == b"#");
                if prompt {
                    break;
                }
            }
            SessionEvent::Closed(reason) => {
                panic!("session closed during shell handshake: {}", reason.detail);
            }
        }
        assert!(
            deadline.elapsed() < HANDSHAKE_TIMEOUT,
            "shell prompt never appeared (replied={replied})"
        );
    }
    (id, rx)
}

/// 收集事件直到输出拼接后包含 `needle`；返回全部已收到的输出块。
/// 期间再遇到 DSR 查询时继续应答（ConPTY 在窗口尺寸变更后可能重复查询）。
async fn collect_until_contains(
    service: &SessionService,
    id: u64,
    rx: &mut Receiver<SessionEvent>,
    needle: &[u8],
) -> Vec<Vec<u8>> {
    let mut chunks: Vec<Vec<u8>> = Vec::new();
    loop {
        let ev = tokio::time::timeout(SHORT_TIMEOUT, rx.recv())
            .await
            .expect("timed out waiting for expected output")
            .expect("event channel closed before expected output");
        match ev {
            SessionEvent::Output(data) => {
                assert!(data.len() <= OUTPUT_CHUNK_MAX, "output chunk exceeds 256 KiB cap");
                if data.windows(4).any(|w| w == b"\x1b[6n") {
                    service.write(id, b"\x1b[1;1R".to_vec()).await.expect("reply dsr");
                }
                let contains = {
                    chunks.push(data);
                    let joined = chunks.concat();
                    joined.windows(needle.len()).any(|w| w == needle)
                };
                if contains {
                    return chunks;
                }
            }
            SessionEvent::Closed(reason) => {
                panic!("session closed unexpectedly before expected output: {}", reason.detail);
            }
        }
    }
}

/// 收集事件直到 closed；返回 (其间的输出块, 关闭原因)。DSR 应答同上。
async fn collect_until_closed(
    service: &SessionService,
    id: u64,
    rx: &mut Receiver<SessionEvent>,
) -> (Vec<Vec<u8>>, SessionFailure) {
    let mut chunks: Vec<Vec<u8>> = Vec::new();
    loop {
        let ev = tokio::time::timeout(EVENT_TIMEOUT, rx.recv())
            .await
            .expect("timed out waiting for closed event")
            .expect("event channel dropped without a closed event");
        match ev {
            SessionEvent::Output(data) => {
                assert!(data.len() <= OUTPUT_CHUNK_MAX, "output chunk exceeds 256 KiB cap");
                if data.windows(4).any(|w| w == b"\x1b[6n") {
                    service.write(id, b"\x1b[1;1R".to_vec()).await.expect("reply dsr");
                }
                chunks.push(data);
            }
            SessionEvent::Closed(reason) => return (chunks, reason),
        }
    }
}

/// std 实现的增量 UTF-8 解码：逐块喂入，跨块的不完整序列保留到下一块；
/// 出现"非法字节"（而非"序列不完整"）即视为字节流损坏。
fn decode_incremental(chunks: &[Vec<u8>]) -> String {
    let mut carry: Vec<u8> = Vec::new();
    let mut out = String::new();
    for chunk in chunks {
        carry.extend_from_slice(chunk);
        match String::from_utf8(carry.clone()) {
            Ok(s) => {
                out.push_str(&s);
                carry.clear();
            }
            Err(e) => {
                let valid = e.utf8_error().valid_up_to();
                assert!(
                    e.utf8_error().error_len().is_none(),
                    "invalid utf-8 bytes received (chunk boundary corruption): {e}"
                );
                out.push_str(&String::from_utf8_lossy(&carry[..valid]));
                carry.drain(..valid);
            }
        }
    }
    // 流结束：残余必须恰为完整序列（否则字节流不完整）。
    out.push_str(
        &String::from_utf8(carry).expect("stream ended with an incomplete utf-8 sequence"),
    );
    out
}

/// 剔除 ConPTY 注入的传输层伪影：`\r`（ONLCR 的 `\n`→`\r\n`）与 ANSI 转义序列
/// （启动 DSR 查询、光标定位等，实测 4 MiB 流仅 7 处）。payload 自身不含
/// `\r` 与 `\x1b`，剔除是无损的；剔除后 payload 区间保持连续。
fn strip_pty_artifacts(stream: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(stream.len());
    let mut i = 0;
    while i < stream.len() {
        let b = stream[i];
        if b == b'\r' {
            i += 1;
        } else if b == 0x1b && i + 1 < stream.len() && stream[i + 1] == b'[' {
            // CSI 序列：参数字节（0x30–0x3F）与中间字节（0x20–0x2F）后跟终止字节（0x40–0x7E）。
            let mut j = i + 2;
            while j < stream.len() && !(0x40..=0x7e).contains(&stream[j]) {
                j += 1;
            }
            i = if j < stream.len() { j + 1 } else { stream.len() };
        } else {
            out.push(b);
            i += 1;
        }
    }
    out
}

// ---------------------------------------------------------------------------
// ① echo：write → output 含 tk_ok；② closed 事件路径；close 幂等
// ---------------------------------------------------------------------------

#[tokio::test]
async fn local_echo_output_and_closed_event_path() {
    let dir = test_dir("echo");
    let service = make_service(&dir);
    let (id, mut rx) = open_shell(&service).await;

    service.write(id, b"echo tk_ok\r".to_vec()).await.expect("write echo command");
    let chunks = collect_until_contains(&service, id, &mut rx, b"tk_ok").await;
    let echoed = chunks.concat();
    assert!(
        echoed.windows(b"tk_ok".len()).any(|w| w == b"tk_ok"),
        "echo output missing `tk_ok`"
    );

    // 触发进程退出 → closed 事件带原因。
    service.write(id, b"exit\r".to_vec()).await.expect("write exit command");
    let (_, reason) = collect_until_closed(&service, id, &mut rx).await;
    assert_eq!(
        reason.code,
        FailureCode::ProcessExited,
        "local session pump must report process_exited"
    );
    assert!(
        reason.detail.contains("exited"),
        "closed reason should mention exit: {} ({:?})",
        reason.detail,
        reason.code
    );

    // close 幂等：会话已退出后 close 仍为 Ok，且重复 close 为无操作。
    service.close(id).await.expect("first close");
    service.close(id).await.expect("second close (idempotent)");

    // 关闭后的写操作报 SessionNotFound。
    let err = service.write(id, b"x".to_vec()).await.expect_err("write after close must fail");
    assert!(matches!(err, AppError::SessionNotFound(_)), "unexpected error: {err:?}");
}

// ---------------------------------------------------------------------------
// ② 高吞吐：100 MiB 字节守恒 + 耗时记录
// ---------------------------------------------------------------------------

/// 15 字节可打印模式 + `\n` = 16 字节行；100 MiB / 16 = 6_553_600 行（整除）。
/// 模式串无自重叠（首 `T` 尾 `8`），出现次数即行数，可作字节守恒判据。
const PATTERN: &[u8] = b"TKTERMIAL-PTY08";
const LINES: usize = 100 * 1024 * 1024 / 16;
/// payload 总字节数 = 100 MiB（行含 `\n`，剔除伪影后）。
const PAYLOAD_BYTES: usize = LINES * 16;

#[tokio::test]
async fn high_throughput_100mib_bytes_conserved() {
    let dir = test_dir("throughput");
    let service = make_service(&dir);
    // 纯 ASCII、行宽 16 远小于 pty 宽度 80：无换行重排干扰；
    // ConPTY 的 ONLCR 只会把 `\n` 变 `\r\n`，统计前剔除即可。
    let script = write_script(
        &dir,
        "t8_100mb.py",
        r#"
import sys
out = sys.stdout.buffer
line = b"TKTERMIAL-PTY08\n"
buf = line * 65536
for _ in range(100):
    out.write(buf)
out.flush()
"#,
    );
    let (id, mut rx) = open_shell(&service).await;

    let started = Instant::now();
    service
        .write(id, format!("python {}\r", script.display()).into_bytes())
        .await
        .expect("write python command");

    // 流式收集：每块剔除 `\r` 后追加进缓冲，只扫描新暴露的位置（O(n)），
    // 累计模式串出现次数，直至守恒（LINES 次）。
    let mut stream: Vec<u8> = Vec::with_capacity(PAYLOAD_BYTES + 4096);
    let mut hits = 0usize;
    let mut received_total = 0usize;
    loop {
        let ev = tokio::time::timeout(EVENT_TIMEOUT, rx.recv())
            .await
            .expect("timed out waiting for throughput output")
            .expect("event channel closed before payload completed");
        match ev {
            SessionEvent::Output(data) => {
                assert!(data.len() <= OUTPUT_CHUNK_MAX, "output chunk exceeds 256 KiB cap");
                if data.windows(4).any(|w| w == b"\x1b[6n") {
                    service.write(id, b"\x1b[1;1R".to_vec()).await.expect("reply dsr");
                }
                received_total += data.len();
                // 增量扫描：上次已扫到 old_len-15，本块从 old_len-14 起补扫新暴露
                // 的全部位置（切片必须包含整个模式串长度，否则每块尾部 14 个
                // 位置会被永久跳过）。
                let scan_from = stream.len().saturating_sub(PATTERN.len() - 1);
                stream.extend(data.iter().copied().filter(|&b| b != b'\r'));
                hits += stream[scan_from..]
                    .windows(PATTERN.len())
                    .filter(|w| w == &PATTERN)
                    .count();
                if hits >= LINES {
                    break;
                }
            }
            SessionEvent::Closed(reason) => {
                panic!("session closed before payload completed: {}", reason.detail);
            }
        }
    }
    // 循环因守恒（hits ≥ LINES）退出：此刻即 payload 接收完成。
    let full = started.elapsed();

    // 结束会话（命令已收完，echo 落在 payload 之后，不干扰统计）。
    service.write(id, b"exit\r".to_vec()).await.expect("write exit command");
    let (tail, reason) = collect_until_closed(&service, id, &mut rx).await;
    stream.extend(tail.into_iter().flatten());
    assert_eq!(
        reason.code,
        FailureCode::ProcessExited,
        "local session pump must report process_exited"
    );
    assert!(
        reason.detail.contains("exited"),
        "closed reason should mention exit: {} ({:?})",
        reason.detail,
        reason.code
    );

    // 字节守恒：剔除 ConPTY 伪影（`\r` 与转义序列）后，模式串必须恰好出现
    // LINES 次，且从首个模式串开始的 payload 区域严格等于逐行重复
    // （无缺字节、无乱序、无重复）。
    let clean = strip_pty_artifacts(&stream);
    let hits_clean = clean.windows(PATTERN.len()).filter(|w| w == &PATTERN).count();
    assert_eq!(hits, LINES, "incremental pattern count must be conserved");
    assert_eq!(hits_clean, LINES, "pattern occurrences must be conserved");
    let first = clean
        .windows(PATTERN.len())
        .position(|w| w == PATTERN)
        .expect("pattern must be present");
    let mut expected = Vec::with_capacity(PAYLOAD_BYTES);
    for _ in 0..LINES {
        expected.extend_from_slice(PATTERN);
        expected.push(b'\n');
    }
    assert_eq!(
        &clean[first..first + PAYLOAD_BYTES],
        &expected[..],
        "payload region must be byte-identical"
    );

    let total = started.elapsed();
    let mib = PAYLOAD_BYTES as f64 / (1024.0 * 1024.0);
    println!(
        "高吞吐 100 MiB：payload 接收耗时 {full:?}（{:.1} MiB/s），会话全程 {total:?}，累计接收 {received_total} 字节（含回显噪声）",
        mib / full.as_secs_f64()
    );
}

// ---------------------------------------------------------------------------
// ③ UTF-8 多字节边界：任意 3 字节分块解码无损
// ---------------------------------------------------------------------------

const CHINESE_UNIT: &str = "终端会话多字节边界"; // 9 字 × 3 字节 = 27 字节
const CHINESE_REPEATS: usize = 10_000; // 90_000 字符 = 270_000 字节，跨多个 256 KiB 分块
const START_TAG: &[u8] = b"<<T8UTF8>>";
const END_TAG: &[u8] = b"<<T8UTF8E>>";

#[tokio::test]
async fn utf8_multibyte_boundaries_survive_arbitrary_chunking() {
    let dir = test_dir("utf8");
    let service = make_service(&dir);
    let expected = CHINESE_UNIT.repeat(CHINESE_REPEATS);
    let expected_bytes_len = expected.len();
    // 中文按 26 字符（78 字节）分行输出：行宽小于 pty 宽度 80，ConPTY 不产生
    // 换行重排与光标重绘伪影；行尾 `\n`（经 ONLCR 变 `\r\n`）在提取后剔除，
    // 还原出的仍是连续中文字节流。
    let script = write_script(
        &dir,
        "t8_utf8.py",
        r#"
import sys
s = "终端会话多字节边界" * 10000
out = sys.stdout.buffer
out.write(b"<<T8UTF8>>")
for i in range(0, len(s), 26):
    out.write(s[i:i+26].encode("utf-8") + b"\n")
out.write(b"<<T8UTF8E>>")
out.flush()
"#,
    );
    let (id, mut rx) = open_shell(&service).await;

    service
        .write(id, format!("python {}\r", script.display()).into_bytes())
        .await
        .expect("write python command");

    // 收集到结束哨兵为止（哨兵为 ASCII，回显/提示符不会误中）。
    let mut chunks: Vec<Vec<u8>> = Vec::new();
    loop {
        let ev = tokio::time::timeout(SHORT_TIMEOUT, rx.recv())
            .await
            .expect("timed out waiting for utf8 payload")
            .expect("event channel closed before utf8 payload completed");
        match ev {
            SessionEvent::Output(data) => {
                assert!(data.len() <= OUTPUT_CHUNK_MAX, "output chunk exceeds 256 KiB cap");
                if data.windows(4).any(|w| w == b"\x1b[6n") {
                    service.write(id, b"\x1b[1;1R".to_vec()).await.expect("reply dsr");
                }
                let done = {
                    chunks.push(data);
                    let joined = chunks.concat();
                    joined.windows(END_TAG.len()).any(|w| w == END_TAG)
                };
                if done {
                    break;
                }
            }
            SessionEvent::Closed(reason) => {
                panic!("session closed before utf8 payload completed: {}", reason.detail);
            }
        }
    }
    // 给 cmd 一点时间回收 python 进程，再发退出命令。
    tokio::time::sleep(Duration::from_millis(500)).await;
    service.write(id, b"exit\r".to_vec()).await.expect("write exit command");
    let (_, reason) = collect_until_closed(&service, id, &mut rx).await;
    assert_eq!(
        reason.code,
        FailureCode::ProcessExited,
        "local session pump must report process_exited"
    );
    assert!(
        reason.detail.contains("exited"),
        "closed reason should mention exit: {} ({:?})",
        reason.detail,
        reason.code
    );

    // 提取哨兵之间的字节流；剔除 ConPTY 伪影（`\r`/`\n`/转义序列均为 ASCII
    // 控制字节，中文 UTF-8 序列字节均 ≥ 0x80，剔除是无损的）。
    let joined = chunks.concat();
    let start = joined
        .windows(START_TAG.len())
        .position(|w| w == START_TAG)
        .expect("start sentinel must be present")
        + START_TAG.len();
    let end = joined[start..]
        .windows(END_TAG.len())
        .position(|w| w == END_TAG)
        .expect("end sentinel must be present")
        + start;
    let run: Vec<u8> = strip_pty_artifacts(&joined[start..end])
        .into_iter()
        .filter(|&b| b != b'\r' && b != b'\n')
        .collect();
    assert_eq!(run.len(), expected_bytes_len, "chinese byte run must be length-conserved");
    let decoded = String::from_utf8(run.clone()).expect("full run must decode as utf-8");
    assert_eq!(decoded, expected, "decoded run must equal the original text");

    // 任意 3 字节分块：以相位 0/1/2 切出 3 字节块，逐块增量解码，
    // 三个相位都必须无损还原原文（多字节字符不被任何边界破坏）。
    for phase in 0..3usize {
        let mut pieces: Vec<Vec<u8>> = Vec::new();
        if phase > 0 {
            pieces.push(run[..phase].to_vec());
        }
        let mut i = phase;
        while i < run.len() {
            let hi = (i + 3).min(run.len());
            pieces.push(run[i..hi].to_vec());
            i = hi;
        }
        assert_eq!(
            decode_incremental(&pieces),
            expected,
            "phase {phase} chunking must decode losslessly"
        );
    }
}

// ---------------------------------------------------------------------------
// ④ resize 不报错
// ---------------------------------------------------------------------------

#[tokio::test]
async fn resize_does_not_error() {
    let dir = test_dir("resize");
    let service = make_service(&dir);
    let (id, rx) = open_shell(&service).await;

    service.resize(id, 100, 30).await.expect("resize to 100x30");
    service.resize(id, 120, 40).await.expect("resize to 120x40");

    // 未知会话的 resize 报 SessionNotFound。
    let err = service
        .resize(999_999, 80, 24)
        .await
        .expect_err("resize unknown id must fail");
    assert!(matches!(err, AppError::SessionNotFound(_)), "unexpected error: {err:?}");

    service.close(id).await.expect("close");
    let _ = rx;
}

// ---------------------------------------------------------------------------
// ⑤ closed 事件路径（专用）：会话被 close 后恰好收到一次 closed
// ---------------------------------------------------------------------------

#[tokio::test]
async fn close_on_live_session_emits_closed_once() {
    let dir = test_dir("closed");
    let service = make_service(&dir);
    let (id, mut rx) = open_shell(&service).await;

    service.close(id).await.expect("close live session");
    let (_, reason) = collect_until_closed(&service, id, &mut rx).await;
    assert_eq!(
        reason.code,
        FailureCode::ProcessExited,
        "closed live local session must report process_exited"
    );
    assert!(!reason.detail.is_empty(), "closed event must carry an original detail");

    // 幂等：重复 close 无操作。
    service.close(id).await.expect("repeat close (idempotent)");

    // closed 之后不再有输出事件（通道收尾允许 recv 返回 None）。
    match tokio::time::timeout(Duration::from_millis(500), rx.recv()).await {
        Err(_) => {}
        Ok(None) => {}
        Ok(Some(ev)) => panic!("event after closed: {ev:?}"),
    }
}

/// 通道容量（brief 固定 64 块）在实现中以常量导出；此处仅校验常量对齐，
/// 容量语义本身由背压实现保证。
#[test]
fn channel_blocks_constant_matches_brief() {
    assert_eq!(CHANNEL_BLOCKS, 64);
}

// ---------------------------------------------------------------------------
// ⑥ 输出闸门（Task 9 冒烟发现的 DSR 竞态）：attach 前缓冲、attach 后按序冲刷
// ---------------------------------------------------------------------------

#[cfg(windows)]
#[tokio::test]
async fn output_buffered_until_attach_then_flushed_in_order() {
    let dir = test_dir("gate");
    let service = make_service(&dir);
    let shell = Some("cmd.exe".into());
    let (id, mut rx) = service
        .open(SessionKind::Local { shell })
        .await
        .expect("open local shell session");

    // attach 前：ConPTY 启动探测（DSR \x1b[6n，open 返回后数毫秒内到达）被
    // 缓冲，接收端收不到任何事件。
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(
        rx.try_recv().is_err(),
        "no output may be delivered before attach"
    );

    // attach 后：缓冲事件按序冲刷——首块即启动探测 DSR。
    service.attach(id);
    let first = tokio::time::timeout(SHORT_TIMEOUT, rx.recv())
        .await
        .expect("timed out waiting for flushed output")
        .expect("event channel dropped after attach");
    match first {
        SessionEvent::Output(data) => {
            assert!(
                data.windows(4).any(|w| w == b"\x1b[6n"),
                "first flushed chunk must be the ConPTY DSR probe, got {data:02x?}"
            );
        }
        other => panic!("expected output event after attach, got {other:?}"),
    }

    service.close(id).await.expect("close");
    let _ = rx;
}

/// 未知会话的 attach 为无操作（幂等，不报错）。
#[tokio::test]
async fn attach_unknown_session_is_noop() {
    let dir = test_dir("gate-noop");
    let service = make_service(&dir);
    service.attach(999_999);
}

// ---------------------------------------------------------------------------
// ⑦ host-owned 所有权最后防线（I3）：跨 owner 引用在拨号前拒绝
// ---------------------------------------------------------------------------

#[tokio::test]
async fn ssh_open_rejects_cross_owner_host_owned_credential_before_connecting() {
    use tk_core::credentials::{Credential, CredentialKind};
    use tk_core::model::Bookmark;
    use tktermial_lib::session::HostKeyReporter;

    let dir = test_dir("cross-owner");
    let bookmarks = Arc::new(
        BookmarkStore::load(&dir.join("bookmarks-cross.json")).expect("bookmark store"),
    );
    let credentials = Arc::new(
        CredentialStore::create(&dir.join("vault-cross.json"), "t8-cross-owner")
            .expect("credential store"),
    );
    let credential_id = uuid::Uuid::new_v4();
    let owner = uuid::Uuid::new_v4();
    let bookmark_id = uuid::Uuid::new_v4();
    credentials
        .add_host_owned(
            Credential {
                id: credential_id,
                name: "owned-by-other".into(),
                kind: CredentialKind::Password {
                    secret: b"cross-owner-secret".to_vec().into(),
                },
                totp: None,
            },
            owner,
            tk_core::credentials::CredentialTarget {
                host: "192.0.2.1".into(),
                port: 22,
                username: "root".into(),
            },
            Some(1),
        )
        .expect("add host-owned");
    bookmarks
        .upsert(Bookmark {
            id: bookmark_id,
            name: "cross-owner-host".into(),
            group_id: None,
            host: "192.0.2.1".into(),
            port: 22,
            username: "root".into(),
            credential_id: Some(credential_id),
            color: None,
            favorite: false,
            last_connected_at: None,
            tunnels: Vec::new(),
        })
        .expect("upsert bookmark");

    let service = SessionService::new(bookmarks, credentials, dir.join("known_hosts"));
    // 提供 reporter 以满足非测试构建的交互门禁；所有权校验应先于任何
    // 网络拨号/指纹确认发生（reporter 不会被调用）。
    let reporter: HostKeyReporter = Arc::new(|_info| Box::pin(async { false }));
    let err = service
        .open_with(SessionKind::Ssh { bookmark_id }, None, Some(reporter))
        .await
        .expect_err("cross-owner host-owned credential must be rejected");
    assert!(matches!(err, AppError::CredentialUse(_)), "got {err}");
    let text = err.to_string();
    assert!(
        text.starts_with("credential_owner_mismatch:"),
        "rejection uses stable prefix: {text}"
    );
    assert!(text.contains("host-owned"), "rejection names the boundary: {text}");
    assert!(text.contains(&owner.to_string()), "rejection names the owner: {text}");
    let _ = std::fs::remove_dir_all(&dir);
}

// ---------------------------------------------------------------------------
// ⑧ 本地会话关闭回收：ConPTY conhost 与 shell 孙进程不得遗留
//    （Windows conhost 孤儿空转 100% CPU 的回归测试）
// ---------------------------------------------------------------------------

#[cfg(windows)]
#[tokio::test]
async fn local_close_reaps_conpty_conhost_and_grandchildren() {
    use tktermial_lib::pty_job::conhost_children_of_self;

    let dir = test_dir("conhost-reap");
    let service = make_service(&dir);
    let (id, _rx) = open_shell(&service).await;

    // 以围栏实际登记的 PID 为准（而不是测试自采快照）：并行测试会同时
    // 创建多个 ConPTY，按快照差分可能把其他会话的 conhost 计入本条。
    let session_conhosts: Vec<u32> = service
        .local_conhost_pids(id)
        .expect("local session exposes job conhost pids");
    assert!(
        !session_conhosts.is_empty(),
        "ConPTY must create a conhost.exe child of the app process \
         and it must be assigned to the session job"
    );

    // 让 shell 拉起一个长期孙进程（ping -t）并占住伪控制台：旧实现只
    // TerminateProcess 直接 shell，ping 存活使 conhost 无法退出。
    service
        .write(id, b"ping -t 127.0.0.1\r\n".to_vec())
        .await
        .expect("write ping");
    tokio::time::sleep(Duration::from_millis(1200)).await;

    service.close(id).await.expect("close local session");

    // Job 围栏回收是异步的：轮询至多 10 秒，新建 conhost 必须全部消失。
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let now = conhost_children_of_self();
        let leftovers: Vec<u32> = session_conhosts
            .iter()
            .filter(|pid| now.contains(pid))
            .copied()
            .collect();
        if leftovers.is_empty() {
            break;
        }
        if Instant::now() >= deadline {
            // 失败也要清场：否则回归测试自身会把 conhost 留在本机。
            for pid in &leftovers {
                std::process::Command::new("taskkill")
                    .args(["/PID", &pid.to_string(), "/F"])
                    .output()
                    .ok();
            }
            panic!("orphan conhost after local close: {leftovers:?}");
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}
