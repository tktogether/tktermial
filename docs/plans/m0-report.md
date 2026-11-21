# M0 门槛报告（初稿）

- 日期：2026-11-21
- 范围：设计文档（docs/design/design-spec.md）验收清单第 118 行定义的三项 M0 性能门槛的记录与判定。
- 状态：**本机无 sshd，SFTP 吞吐门槛待真实主机环境执行**；本文件先建立记录框架与执行命令清单，实测数字产生后回填并给出判定。

## 门槛一：SFTP 吞吐（本任务）

| 项目 | 内容 |
| --- | --- |
| 门槛定义 | Rust SFTP 吞吐 ≥ 同机 OpenSSH CLI（`sftp`）实测值的 70% |
| 测试内容 | 同一 100 MiB 文件双向（上传、下载）计时，Rust 线经 `tk_core::ssh::SftpSession`（russh 0.65 + russh-sftp 3.0.1，顺序分块读写） |
| 判定规则 | 上传、下载两个方向均 ≥ 70% 方为通过；低于门槛按计划回到方案层（设计文档 6.1） |
| 执行产物 | `core/examples/sftp_bench.rs`（自动实测、自动基线、自动判定）；完整性校验 `core/tests/sftp.rs` |
| 当前状态 | **待真实主机环境执行** |

### 实测结果（待回填）

| 方向 | Rust SFTP（MiB/s） | OpenSSH CLI 基线（MiB/s） | 比值 | 判定（≥70%） |
| --- | --- | --- | --- | --- |
| 上传 | 待实测 | 待实测 | 待计算 | 待判定 |
| 下载 | 待实测 | 待实测 | 待计算 | 待判定 |

### 执行命令清单

1. 在能访问真实 SSH 主机（有 sshd）的环境，设置环境变量（与 `core/tests/ssh.rs` 集成测试同一套）：
   - `TKTERMIAL_SSH_TEST_HOST`（主机）、`TKTERMIAL_SSH_TEST_USER`（用户名）；
   - 认证材料二选一：`TKTERMIAL_SSH_TEST_PATH`（口令）或 `TKTERMIAL_SSH_TEST_KEY`（私钥 PEM 文件路径，可选 `TKTERMIAL_SSH_TEST_KEY_PASSPHRASE`）；
   - 可选：`TKTERMIAL_SSH_TEST_PORT`（默认 22）、`TK_SFTP_BENCH_MIB`（文件大小 MiB，默认 100）、`TK_SFTP_BENCH_REMOTE_DIR`（远端目录，默认远端家目录）。
2. 运行基准（必须 `--release`；debug 构建的数字不具可比性，程序会提示）：

   ```bash
   cargo run --release --example sftp_bench
   ```

3. 程序行为：
   - 自动生成 100 MiB 伪随机文件并计算 SHA-256，上传、下载各计时一次，校验下载副本 SHA-256 与本地一致；
   - 密钥认证时自动执行 OpenSSH `sftp -b` 批处理基线（每方向两次取较快一次，抵消基线计时中包含的 SSH 握手开销），并直接给出 70% 判定（退出码 0=通过/待执行，1=低于门槛，2=运行失败）；
   - 口令认证时 OpenSSH CLI 无法免交互输入口令，基线命令以清单形式输出人工执行（`sftp -b` 批处理 + `Measure-Command`/`time` 计时，另附 `scp` 对照命令），实测后人工回填基线数字。
4. 将程序输出的 Rust 上/下载吞吐（MiB/s）、基线吞吐、比值与判定填入上表；口令认证场景同时注明基线为人工执行。
5. （可选）完整性验证一并执行：

   ```bash
   cargo test -p core --test sftp -- --ignored
   ```

   该命令执行 1 MiB 随机文件上传→下载→SHA-256 相等的集成测试与缺失文件错误分类测试，依赖同一套环境变量。

## 门槛二：击键回显（待后续任务）

- 门槛定义：击键回显 < 50ms（同机真实主机环境）。
- 当前状态：未开始（由终端相关任务产出与执行）。

## 门槛三：空载内存（待后续任务）

- 门槛定义：空载内存 < 300MB。
- 当前状态：未开始（由应用装配相关任务产出与执行）。

## 说明

- 本机（Windows 11，无 sshd）无法完成门槛一的实测判定，不做任何数字替代；实测仅在真实主机环境执行后回填。
- 基线判定方法学与产物行为详见 `core/examples/sftp_bench.rs` 文件头注释。
