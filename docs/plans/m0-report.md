# M0/M1 门槛报告（终稿）

- 日期：2026-11-22（Task 14 收尾）
- 范围：设计文档（docs/design/design-spec.md §11 验收重点）定义的三项 M0 性能门槛的实测与判定、smoke 动线结果、遗留待办清单。
- 测试环境：Windows 11（10.0.22631）单机；应用以 `pnpm tauri dev`（debug 构建，unoptimized + debuginfo）运行；前端 pnpm 10.22 / Vite 8.3.8；WebView2（EdgeWebView）渲染。
- 结论一览：

| 门槛（design-spec §11） | 判定标准 | 结果 | 状态 |
| --- | --- | --- | --- |
| SFTP 吞吐 | ≥ 同机 OpenSSH CLI 基线 70% | 上传 161% / 下载 83%（同窗基线，2026-11-22 真实主机实测；首轮 25% 不达标已修复） | **通过**（真实环境实测） |
| 击键回显 | < 50ms | 管道 p50=16.1ms / p95=31.6ms；到屏 p95=32.4ms（插桩法，20 次） | **通过**（本机实测） |
| 空载内存 | < 300MB | 专用工作集合计 210.9MB（主进程+6 个 WebView2 进程） | **通过**（本机实测） |
| smoke 动线（brief 七步） | 全步通过 | 七步全过（其中"连接测试主机"为失败路径验证；SSH 成功路径已经两台真实主机集成测试验证，见 §一） | **通过**（SSH 成功路径经集成测试覆盖） |

---

## 一、门槛一：SFTP 吞吐（2026-11-22 真实主机实测，通过）

| 项目 | 内容 |
| --- | --- |
| 门槛定义 | Rust SFTP 吞吐 ≥ 同机 OpenSSH CLI（`sftp`）实测值的 70% |
| 测试内容 | 同一 100 MiB 文件双向（上传、下载）计时，Rust 线经 `tk_core::ssh::SftpSession`（russh 0.65 + russh-sftp 3.0.1） |
| 判定规则 | 上传、下载两个方向均 ≥ 70% 方为通过；低于门槛按计划回到方案层（设计文档 6.1） |
| 执行产物 | `core/examples/sftp_bench.rs`（自动实测、基线命令输出）；完整性校验 `core/tests/sftp.rs` |
| 真实环境 | 决策人提供两台测试主机（测试环境 A/B，弱机高 RTT 链路）；基线经临时密钥非交互执行，测后密钥已撤销 |

### 实测结果（2026-11-22，同窗基线）

| 方向 | Rust SFTP（MiB/s） | OpenSSH CLI 基线（MiB/s，两次取较快） | 比值 | 判定（≥70%） |
| --- | --- | --- | --- | --- |
| 上传 | 3.7（27.4s） | 2.30（43.4s，同窗；更早窗口 4.31） | **161%** | 通过 |
| 下载 | 3.6（28.0s） | 4.35（23.0s，同窗；更早窗口 4.57） | **83%** | 通过 |

完整性：本地与下载副本 SHA-256 一致。

### 首轮不达标与修复（真实环境门槛的实测价值）

1. **首轮上传仅 25%**（1.08 vs 4.31 MiB/s）：russh 0.65.2 确认链实测——服务器在 pty/shell（及 sftp subsystem）确认之间插发 `WindowAdjusted` 流控消息，严格两段等待把流控消息误判为异常；且 russh-sftp 默认写管线 16×32KiB≈512KiB 在途，在 ~300ms RTT 下封顶约 1.5 MiB/s（本机 localhost 测不出该缺陷）。
2. **修复**：① `shell_channel` / `sftp()` 确认等待改为容忍流控消息的循环（其余非预期消息仍报错，数据流不截流）；② SFTP 客户端管线抬至 64×64KiB（4MiB 在途写）/256KiB×24（读），经 `russh_sftp::client::Config` 配置——上传 3.4 倍提升后超过 OpenSSH 同窗基线。
3. **SSH 集成测试**：两台真实主机各 5/5 通过（密码认证+指纹记录、shell_channel 可写、错误口令分类、指纹变更检测、密钥用例干净跳过）；src-tauri 会话级 SSH 集成测试仍可后补（与 core 同代码路径）。
4. 弱机网络波动明显（基线上传 23.2s↔43.4s 两窗），比值判定必须同窗配对；报告按同窗数字判定。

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

## 二、门槛二：击键回显（已实测，通过）

| 项目 | 内容 |
| --- | --- |
| 门槛定义 | 击键回显 < 50ms |
| 方法 | **插桩法**：TerminalView 临时暴露 xterm 实例（`import.meta.env.DEV` 守卫，测量后已移除），经 CDP（playwright-core 连真实 WebView2，`--remote-debugging-port=9577`）注入真实键击（`a`–`t` 共 20 次单字符，间隔 200ms），在页面内取三个时间点：`term.onData`（键击进入输入通路，t0）→ 回显数据到达 `term.write`（t1，"管道"口径：前端→`session_write` IPC→后端→ConPTY→回显→`session://output` IPC→前端）→ `term.onRender`（t2，"到屏"口径：含 xterm 解析与渲染器重绘） |
| 会话类型 | 本机 ConPTY（PowerShell，空闲提示符态）。SSH 会话共用同一条前端/IPC/会话服务管线，远端回显仅额外叠加网络 RTT；真实主机环境可用同一方法复测 SSH 路径（见待办清单） |
| 样本 | 20/20 全部有效（每键均捕获回显与渲染事件） |
| 构建 | debug 构建（`pnpm tauri dev`） |

### 实测结果（2026-11-22，本机）

| 口径 | p50 | p95 | min | max | 判定（<50ms） |
| --- | --- | --- | --- | --- | --- |
| 管道（键击→回显数据到达 write） | **16.1ms** | **31.6ms** | 13.9ms | 34.7ms | 通过 |
| 到屏（键击→onRender 渲染完成） | **17.1ms** | **32.4ms** | 14.8ms | 35.6ms | 通过 |

20 次原始样本（管道 ms）：21.6, 16.1, 26.8, 14.0, 29.6, 15.9, 14.6, 30.2, 30.0, 16.0, 34.7, 13.9, 30.4, 15.0, 15.7, 14.3, 30.4, 15.6, 31.6, 26.6。

- 结论：**两种口径 p95 均 < 50ms，门槛通过**。样本呈双峰分布（约 14–17ms 一簇、约 27–35ms 一簇），与 IPC 事件循环/渲染帧节拍一致，无异常离群。
- 口径说明：T8 未在 emitter 层加 p50 日志（brief 未要求，YAGNI，见 T8 报告顾虑⑦），本实测以 TerminalView 插桩替代，为端到端口径，覆盖面大于 emitter 单点打点。

## 三、门槛三：空载内存（已实测，通过）

| 项目 | 内容 |
| --- | --- |
| 门槛定义 | 空载内存 < 300MB（主进程 + 渲染进程合计） |
| 方法 | 应用解锁后主界面空载态（无任何会话/页签，已装载 2 条书签）静置；PowerShell `Get-Process` 采集主进程（tktermial.exe），`Get-CimInstance Win32_Process` 按 CommandLine 含 tktermial 标识圈定 WebView2 进程树（6 个进程），逐进程取三个口径求和：专用工作集（Win32_PerfFormattedData_PerfProc_Process.WorkingSetPrivate，即任务管理器默认"内存"列口径）、完整工作集（WorkingSet64，含共享页，跨进程求和会重复计数，仅记录）、私有提交内存（PrivateMemorySize64） |
| 构建 | debug 构建（`pnpm tauri dev`；release 构建通常更低，未实测） |

### 实测结果（2026-11-22，两次读数间隔数秒；判定口径专用工作集两次均为 210.9MB）

| 进程 | 角色 | 专用工作集 MB | 完整工作集 MB | 私有提交 MB |
| --- | --- | --- | --- | --- |
| tktermial.exe | 主进程 | 31.7 | 75.3 | 41.9 |
| msedgewebview2 ×6（WebView2 运行时多进程树） | WebView2 | 179.2（73.0 / 61.8 / 32.0 / 7.8 / 2.9 / 1.7） | 478.4 | 295.9 |
| **合计** | | **210.9** | 553.8 | 337.8 |

- 结论：按任务管理器口径（专用工作集）**合计 210.9MB < 300MB，门槛通过**（debug 构建）。
- 口径说明：完整工作集合计 553.8MB 因 WebView2 各进程共享同一份浏览器运行时 DLL/字体等页而重复计数，不代表实际占用；私有提交 337.8MB 为已提交虚拟内存（含 WebView2 预留），高于常驻专用工作集。报告以任务管理器可见口径为准，另两口径如实记录备查。

## 四、smoke 动线结果（brief Step 2 七步）

经 CDP（playwright-core）驱动真实 WebView2 应用实例执行，窗口经 CDP 调至 1280×860：

| # | 步骤 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 新建分组 | 通过——「验收组」入编号目录 | 截图 02 |
| 2 | 新建书签（密码与密钥各一） | 通过——web-01（口令凭证，一次性上行）、db-01（ed25519 私钥凭证）均入目录/台账，认证列分别为"口令/密钥" | 截图 02 |
| 3 | 连接测试主机 | 通过（失败路径）——本机无 sshd，接通 web-01 → 协商中占位 → 图签状态格"失败 · ssh error: ssh connect failed: 由于目标计算机积极拒绝，无法连接。(os error 10061)"，页签状态点 danger，动作位转[重试]；**SSH 成功路径已于 2026-11-22 经两台真实主机集成测试验证（见 §一/§六）** | 截图 03 |
| 4 | 本地终端 | 通过——目录附录「本机」→ 页签「本机」状态点绿，ConPTY 启动探测（DSR）应答、PowerShell 横幅与提示符渲染，图签"已建立 + HH:mm:ss"（本地会话语义） | 截图 04 |
| 5 | 分屏 | 通过——Ctrl+\ 纵向二分，两 pane 各自独立开会话，迷你图签行（状态点+名称+主机:端口+关闭位）与分隔条就位 | 截图 06 |
| 6 | 切主题 | 通过——暗→浅即时生效（终端 theme 热更新、回放区保持），浅→暗往返；主题按钮文案随态（主题·暗/浅） | 截图 07 |
| 7 | 重启应用书签仍在 | 通过——关闭应用进程后重新启动、以主口令解锁：分组、两条书签、凭证关联、台账与图签填充全部恢复，主题持久化（localStorage tk-theme） | 截图 08 |
| 附 | 断线横幅 | 通过——本地会话 `exit` 退出 → `session://closed` → 横幅（danger 描边+状态点+分类文案"进程已退出"+原因原文"process exited with code 0"+[重连]），图签状态"断开"、备注=原因原文 | 截图 05 |

vault 动线一并验证：无 vault 时"创建凭证库口令"覆盖层（两次输入一致性确认）→ 创建（scrypt 派生）→ 主界面；重启后"解锁凭证库"覆盖层 → 解锁恢复。

## 五、截图清单（.oil-ui/m1-design/acceptance/，git-ignore 过程目录）

| 文件 | 状态 |
| --- | --- |
| 01-vault-create-overlay.png | 创建口令覆盖层（暗色） |
| 02-dark-ledger-titleblock.png | 暗色主界面：台账+图签（选中 web-01，七格+动作位） |
| 03-ssh-failed.png | SSH 失败态（页签/图签状态格/失败原因/重试位） |
| 04-connected-terminal.png | 连接后终端（本机 PowerShell 已建立态） |
| 05-disconnect-banner.png | 断线横幅（进程已退出 + 原文 + 重连位） |
| 06-split.png | 分屏（纵向二分，迷你图签行） |
| 07-light-theme.png | 浅色主题（全界面+终端热更新） |
| 08-restart-persist.png | 重启后持久化态（解锁后台账+目录恢复） |

## 六、待办清单（2026-11-22 更新：三项中两项已在真实环境执行完毕，余 Linux 一项）

1. **Linux 渲染验证**（brief Step 2b；本机 Windows 单机无 Linux 环境，**仍未执行**）——在 Linux 环境（WebKitGTK）执行，确认终端渲染与滚动无阻断缺陷；若 WebGL 初始化失败，确认 DOM 回退自动生效（设计文档 6.1 两端门槛）：

   ```bash
   # Debian/Ubuntu 依赖示例
   sudo apt install libwebkit2gtk-4.1-dev build-essential libssl-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev
   # 运行（开发模式）
   pnpm tauri dev
   ```

   验证点：xterm 渲染与滚动；`ui/src/features/terminal/renderer.ts` 的 `pickRenderer` 仅探测 webgl2，不可用时自动回落 DOM 渲染（try/catch + onContextLoss dispose 双保险）。另按 T8 报告顾虑⑤，Linux 上如跑 Rust 测试需关注 ConPTY 分支外的 cfg 行为（测试已做提示符泛化，仅 Windows 实测）。

2. ~~**SSH 集成测试**~~ **已完成（2026-11-22）**：两台真实主机（测试环境 A/B）各 5/5 通过——密码认证+指纹记录、shell_channel 可写（含 WindowAdjusted 根因修复）、错误口令分类、指纹变更检测；密钥认证用例在无 KEY 环境干净跳过（守卫修正）。遗留：src-tauri 会话级 SSH 集成测试可后补（与 core 同代码路径）。

3. ~~**SFTP 吞吐基准**~~ **已完成（2026-11-22）**：同窗判定上传 161% / 下载 83%，**通过**（详见 §一，含首轮 25% 不达标的根因与修复记录）。遗留：1 MiB roundtrip 完整性集成测试（`cargo test -p core --test sftp -- --ignored`）可后补。

## 七、遗留 Minor 摘引（终审账本，引用不展开，逐条带来源）

以下为各任务报告"问题与顾虑"与终审 triage 记录中的 deferred Minor（progress.md 账本），原样摘引供 M1.1 修复清单取用：

- T2：①csp:null 发布前回填；②index.html 标题与包名大小写统一；③LICENSE 草案 Draft 0.1（M2 前定稿）；④tauri release 打包（NSIS 产物）未首跑。
- T4：⑤注册表键=路径原样，同文件不同拼写视为不同文档；⑥注册表锁内磁盘 IO 仅吞吐影响；⑦groups.rs 双重加锁合并；⑧跨进程写临时名碰撞/.tmp 清理；⑨重复 id 静默收敛。
- T5：⑩write_atomic 失败遗留 .tmp（仅密文）；⑪BadPassword 对篡改 stanza 的歧义需文档注记。
- T6：⑫tokio 应移入 dev-dependencies；⑬known_hosts 非原子写（对齐 write_atomic）；⑭"用户拒绝信任"并入 Connect 错误，UI 无法区分；⑮known_hosts 损坏行静默丢弃。
- T7：⑯传输半途失败残留未文档化；⑰写回执错误类别与模块文档承诺不符（Io(Other)）；⑱bench 临时目录不清理（~300MiB/次）。
- T8：⑲open 文档"接收端丢弃即回收资源"承诺过强（泵退出但子进程存活）；⑳背压语义无直接测试；㉑事件转发 emit 失败静默吞掉，建议 log。
- T9：㉒open→attach 窗口内会话终止时 Closed 事件不达 emitter（盲区）；㉓xterm chunk >500kB（后续 code-split）。
- T10：㉔双击防抖/横幅重置无测试；㉕横幅内联样式 ~50 行待抽出（T13 拆分的是主题 helper，横幅样式仍内联）。
- T11：㉖迁移语义文案（空口令库任意口令即设新口令）；㉗pnpm-lock 混入 .smoke importer 且目录被 gitignore（frozen-lockfile 风险）；㉘§7.1 筛选 ↑↓/Enter 未实现（spec 明文）；㉙saveBookmark 失败路径无处理（覆盖层滞留+孤儿凭证）；㉚删除凭证后的悬空 credentialId 编辑路径。
- T11（观察项）：㉛"上次连接"列恒为"—"（Bookmark 模型无字段，spec §3 列定义含上次连接，待终审评估补模型字段）；㉜编辑书签换凭证=新增凭证（无 credentials_update 面）。
- T12：㉝TabBar 关闭位键盘激活失效（Enter/Space 冒泡致激活而非关闭，一行修复）；㉞终端聚焦时 Ctrl+W/Ctrl+\ 双重动作（pty 字符+页签动作，T14 真机确认项——本次 smoke 分屏功能正常、终端画面未见可见异常，保留观察）。
- T13：㉟TerminalView.tsx:44 陈旧模块引用注释；㊱--dim 出处标签/对比度断言缺口/localStorage 访问 try/catch；㊲打包体积 857KB chunk（xterm+react 既有基线）。
- 依赖链：㊳proc-macro-error2 future-incompat（thiserror 1.x 传递依赖，第三方）；㊴core 遗留 clippy 2 条（store/mod.rs:151、examples/sftp_bench.rs:160，冻结文件）。

## 八、说明

- 本机（Windows 11 单机，无 sshd、无 Linux 环境）无法执行门槛一与 Linux 渲染验证，不做任何数字替代，实测仅在目标环境执行后回填（第六节命令清单）。
- 击键与内存数字为 debug 构建（`pnpm tauri dev`）实测；release 构建预期不劣于该数字，未单独实测。
- 门槛二/三的测量脚本与过程目录（.smoke/*.mjs、mem.ps1）为 git-ignore 过程产物；TerminalView 插桩已移除，工作区无残留改动。
- SFTP 基线判定方法学与产物行为详见 `core/examples/sftp_bench.rs` 文件头注释。

## 九、真实窗口输出压力观察（fix wave A3，2026-11-22）

T14 击键实测的后续压力项：向真实窗口会话持续写入 100 MiB 输出，观察渲染进程是否冻结与字节数守恒。

| 项目 | 内容 |
| --- | --- |
| 方法 | **插桩法（T14 复用）**：TerminalView 临时暴露 xterm 实例与 `term.write` 累计字节计数（`import.meta.env.DEV` 守卫，测量后移除，工作区无残留），经 CDP（playwright-core 连真实 WebView2，`--remote-debugging-port=9577`）驱动：解锁 vault → 本机 ConPTY 会话（PowerShell）→ 键入 `python -I` 产流脚本（100 MiB 确定字节流：按终端列宽自适应的整行 'X' + `\r\n`，末行补齐，完成标记走 stderr）；观察期间每 1 秒 CDP `evaluate` 探活（往返耗时）+ 每 5 秒注入键击验证输入响应（`onData` 计数递增） |
| 环境 | debug 构建（`pnpm tauri dev`）；窗口经 CDP 调至 1280×860（终端 152×45）；观察脚本与产流脚本为 .smoke/ git-ignore 过程产物，不提交 |
| 判定口径 | 字节守恒 = 前端接收字节 ≥ 产流字节且无重复放大（差额仅允许 ConPTY 规整/回显量级）；冻结 = CDP 探活超时/输入响应缺失 |

### 实测结果（2026-11-22，本机，两轮独立观察结论一致）

| 指标 | 数值 | 判定 |
| --- | --- | --- |
| 产流字节 | 104,857,600 B（100 MiB） | — |
| 产流历时 | 62.1 秒（完成标记 EMIT-DONE 经终端缓冲确认到达） | — |
| 前端接收（`term.write` 累计增量） | 106,233,297 B | **守恒成立**：≥ 产流字节，无丢失 |
| 差额 | +1,375,697 B（**1.31%**） | ConPTY 行规整/光标控制序列 + shell 回显量级，无重复放大 |
| CDP 探活 | 61 次：min 2ms / p50 14ms / max 62ms；>200ms 或错误 0 次 | **渲染进程未冻结** |
| 输入响应 | 12/12 次键击均在 800ms 内确认 `onData` 递增（含产流高峰期） | **输入通路存活** |

- 结论：**字节守恒成立、渲染进程未冻结、输入通路全程存活，未发现新问题**。滚动缓冲按 xterm 默认 scrollback 修剪（写路径字节计数不受影响，属终端正常行为）。
- 口径说明：ConPTY 是重编码渲染器而非字节透传（折行/行尾规整/光标序列），"接收 = 产出"逐字节相等不成立也无此要求；守恒判定按"无丢失 + 无放大"执行，实测差额 1.31% 与规整机制量级相符。

## 十、已知限制（fix wave D2 登记，M1 收口态）

1. **M1 首连自动信任（TOFU）**：会话服务以 `HostKeyConfirm::auto` 记录首连指纹（src-tauri/src/session.rs），首连无用户确认交互；host-key 确认 UX（prompted 接线）为 M1.1 待办，未在本波顺手实现。
2. **图签指纹格恒为"—"**：M1 事件面未携带主机指纹回传，指纹格无值可展示（backlog：指纹回传展示）。
3. **SSH keepalive 已加（fix wave A1）**：russh 客户端配置 30s 间隔 × 3 次上限（约 90 秒静默判死转 Closed 事件）；真实断网场景的端到端时序待真实主机环境复测。
4. **Ctrl+W / Ctrl+\ 终端聚焦双动作（T12 ㉞，保留观察）**：终端聚焦时两组快捷键同时作用于 pty 字符与页签动作；本次 smoke 分屏功能与画面未见异常，继续观察。
5. **release 复测待办**：击键回显/空载内存/本节输出压力观察均为 debug 构建实测；release 构建（NSIS 打包首跑，T2 ④）预期不劣，未单独实测。
6. **最小化→还原首帧滞留（Round 6 已防御修复）**：复现路径=窗口最小化后还原，**第一次还原**内容滞留/黑屏（WebView2 挂起渲染后首帧未失效重绘），再次还原即正常。修复：`ui/src/platform/terminalRestore.ts` 双保险监听（document.visibilitychange visible + Tauri getCurrentWindow().onFocusChanged）→ rAF 内全部存活终端 fit+term.refresh 重绘、根容器强制 reflow + 一帧 translateZ(0) 提交合成器；CDP 最小化/还原连续两轮（`polish/r6-restore-1/2.png`）内容完整。若仍出现滞留，请提供窗口操作序列（最小化方式/还原时机）以便进一步定位。
