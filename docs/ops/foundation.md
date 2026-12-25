# TKtermial 平台地基清单

- 日期：2026-11-24（2026-11-25 更新 F5 Task 0；2026-11-26/27 Gate G0 与 v0.1.0；2026-12-22 刷新 SEC-1、M2c B2-B1/B2-B2、M2b 与 F5 真实代码现状）
- 适用：Windows（当前交付）、Android（后续首版完整对齐）
- 规范来源：`docs/ops/review-checklist.md` D；技能 `project-lifecycle/references/bootstrap.md` C
- 用途：主流程、平台基础、入口、安全/恢复的逐项现状与阻塞项；地基缺口不得进 backlog。

## 清单

| 项目 | 目标平台事实 | 当前能力 | 缺口 | 验证方法 | 通过判据 | 证据 | 状态 | 对应 Task |
|---|---|---|---|---|---|---|---|---|
| 主流程入口 | Windows：连接主机→终端→文件→传输→运维 | SSH/终端/SFTP/传输/快捷命令/导入导出/端口转发代码与本地自动化均已打通（M2d 按 R-12 延后） | 无（仅剩余物理/外部主机复核项） | 真实主机连接、终端输入、SFTP 上传下载、本地回环 SSH | 主流程可端到端完成 | `docs/plans/m2a-report.md`、F1-F3 报告、`2026-12-21-m2c-import-export-report.md`、`2026-12-22-m2b-report.md` | ✅ | M2a/F1-F3/M2b/M2c |
| 文件系统根/盘符 | Windows 所有固定卷；存在 D/E 时逐一可达 | C/D/E/F 全部枚举并打开；菜单与实际固定卷一致；根上级禁用、当前盘符 aria-current、选择回焦、D 子目录逐级返回通过 | 无（入口：主机会话的大窗口本地栏；侧栏计划改为远端单栏，不显示本地栏；本机 shell 不提供文件栏） | 实际枚举并打开所有固定卷；打开非系统盘 | 每个固定卷可达；权限拒绝有提示 | `.superpowers/sdd/2026-11-24-file-management-f5/task-0-acceptance.md`、`f5-t0-02/03` 截图 | ✅ | F5 Task 0；入口调整见 Task 5b |
| 路径输入 | 可编辑绝对路径、UNC、无效路径错误 | `D:\`/`D:/`、无效/空/相对/盘符相对、权限拒绝、设备命名空间、UNC 归一/子目录均通过；有效 UNC 根 24 项含 `init`；离线 UNC 10.7s 明确超时、IPC 探针 2–4ms 全程可用；280/520 输入 130/189px，无溢出；错误保留当前目录/选择，Esc 恢复 | 无（有效但很慢的共享可能误超时，记录 F5 Task 2 分页/超时策略） | 输入 `D:\dir`、UNC、无效路径；离线 UNC 测 IPC；280/520px | 成功导航；失败保留当前目录；IPC 不冻结；窄栏可输入 | `.superpowers/sdd/2026-11-24-file-management-f5/task-0-acceptance.md` R3 复测、`f5-t0-r3-01..06`、`F5T0-R3` | ✅ | F5 Task 0（63c9fa6） |
| 入口可达 | 文件栏入口在主界面可见 | 本地/远端文件栏、目录树入口可见 | 无 | 从主界面按用户路径进入 | 入口可见且可操作 | F4 验收 A6/D8 截图 | ✅ | F4 |
| 设置页/配置入口 | 文件头设置入口可打开应用内设置 | 入口已启用；外观/终端/下载/历史/关于 + **传输并发 1–5 / 全局带宽限制 / 可选 SHA256** 均已实现并合入 `SettingsDialog.tsx` 与 `transfers.rs`（代码评审 Approved） | **待 Task 6 物理复核**：像素、IME Esc、长路径、焦点、200% 缩放、SHA256/限速实网 | 点击设置；各分区读写；关闭回焦；深浅主题 | 设置入口可用、持久化、无假开关 | `docs/plans/2026-11-24-file-management-f5.md`；`SettingsDialog.tsx`、`transfers.rs` | ⚠️（代码完成，待物理复核） | F5 Task 5 / Task 6 |
| 主窗口布局/最小尺寸 | 主窗可缩放；内容区不得被侧栏/文件栏挤到 0 | 代码已修（fit 控制器 + 80ms debounce + PTY 20×5 守卫；侧栏 280–640 clamp；主窗 1280×720/min 1024×640；≤260px 容器查询）；`1024×680` 窄窗无溢出已在 SEC-1/B2-B2/M2b 自动化截图复核 | **待物理复核**：最大化/还原/全屏往返、280px 视觉、OS 125–200% DPI、80×24 SIGWINCH、popout 720×480 | 主窗 1024/1366/1440/1600，侧栏 280/520/640，最大化/还原/全屏往返 | 内容区不重叠、PTY 不收到退化尺寸 | `resize-diagnosis.md`；`18df61a/02ef8cd/e09a7fc`；2026-12-21/22 `w7-narrow-1024.png` | ⚠️（代码完成，待物理复核） | F5 Task 5a / Task 6 |
| 浅色主题可读性/原生控件 | 浅色下文字/边界/禁用/焦点可辨；不出现原生黑白焦点框/灰块 | 已修复 `tokens.css`（`--line-strong`/`--disabled-text`/`--disabled-surface`/`--focus-ring: #9B491F` ≥4.55/`--note-text`）、`.knownhost-header` UI 字体、`.close-ask-remember input[type='checkbox']` `accent-color: var(--accent)`（2026-12-22）；`.tb-label` 按 R-8 保留 `--font-note` | **待物理逐屏终检**：最终浅/深对比度视觉确认 | 浅/深逐屏截图 + computed contrast | 边界 ≥3、禁用 ≥3.5、焦点 ≥4.5 | `tokens.css`、`components.css:327`、`388a876`、2026-12-21/22 亮暗主题截图 | ⚠️（代码完成，待物理终检） | 全局浅色修复 / Task 6 |
| WebView 原生界面边界 | 桌面应用不出现浏览器权限/自动填充/原生浏览器快捷键 | Tauri 内剪贴板不回退 Web API；`nativeInput.ts`、`browserChrome.ts`、`index.css` autofill 中和已落地 | **待物理复核**：真实 WebView2 终端 `Ctrl+R/P/U/N/T/W/F`、clipboard 插件失败、原生 autofill 外观 | 真实窗口键盘/剪贴板/自动填充 | 无原生权限/自动填充弹层；业务键到达 PTY | `nativeInput.ts`、`browserChrome.ts`、`clipboard.ts` | ⚠️（代码完成，待物理复核） | UI 修复 / Task 6 |
| 文件选择/系统拖拽 | Windows 资源管理器拖入/拖出 | F5 Task 3 已实现主窗 OS 拖入 + 内部 Pointer 拖拽 + `local_probe_entry`/`local_reveal_path`（popout 按设计不支持 OS 拖入；系统拖出以 reveal 替代） | **待物理复核**：真实 Explorer 含空格/逗号路径拖入与自动滚动 | 真实 Explorer 拖入/reveal | 拖入安全入队、链接/特殊文件跳过 | `2026-11-24-file-management-f5.md` Task 3 | ⚠️（代码完成，待物理复核） | F5 Task 3 / Task 6 |
| 键盘/输入法 | Windows 键盘/IME；终端快捷键 | 终端、树、面板键盘路径已验 | Android IME 未验 | F4/F3 键盘用例；Android Phase 4 | 键盘可完成主流程 | F4 D6/D7；F3 | ✅ Windows / ⚠️ Android | Phase 4 |
| 本地链接类 | Windows junction/symlink 不穿透 | F4 Task 2 已识别并跳过；`create_dir_all` 拒绝穿透 | 无（按当前范围） | F4 验收 B/E | 链接不作为目录递归 | F4 报告 | ✅ | F4 Task 2 |
| 本地异步枚举与 partial 提示 | `local_list_dir`/`local_create_dir`/`local_scan_parts`/`local_delete_parts` 不阻塞主线程；部分失败可见 | 全部 4 个命令均为 `async` + `spawn_blocking`（只读 10s 超时）；虚拟滚动已落地；2026-12-22 新增 `LocalDirListingDto { entries, partial, skippedCount }` 与 `LocalBrowser` `role="status"` 非阻塞提示（独立评审 Approved） | 仅剩 10s 慢共享超时权衡与大目录物理滚动体验复核 | 单测 + 1k/10k 滚动 + 离线 UNC | 不冻结主线程；部分失败不伪装完整列表 | `local_fs.rs`、`commands.rs:7044,7070,7974,8003`、`LocalBrowser.tsx` | ✅（代码与单测） | F5 Task 2 |
| 远端 symlink 与权限 | SFTP 元数据含 `mode`/`is_symlink`/`uid`/`gid`；链接不跟随；`remote_chmod` 与删除对账 | `core/src/ssh/sftp.rs:229-235,495,506,537`、`commands.rs:5524,6971,7136`、`RemoteBrowser.tsx`、`LocalBrowser.tsx`（`is_readonly`/`set_readonly`）均已实现 | **待真实 sshd（T2b）复核**：POSIX 权限/chmod 拒绝/链接不跟随/删除对账 | 真实 sshd 创建链接目录/文件并操作 | 不递归跟随；可见链接徽标与失败对账 | `core/src/ssh/sftp.rs`、`RemoteBrowser.tsx`、`LocalBrowser.tsx` | ⚠️（代码完成，待 T2b sshd） | F5 Task 4 / T2b |
| 快捷命令与面板（M2c B2-B1） | 动态变量、命令面板、`Ctrl+Shift+P`、发送 | 代码与 T4 独立评审 Approved（`1fb5a89` + `319b94a`） | **待物理复核**：物理 `Ctrl+Shift+P`、中文 IME、剪贴板插件失败、多行 PTY、读屏 | 真实窗口键盘/IME/发送 | 快捷键唤起、变量解析、严格写入 | `docs/plans/2026-12-04-m2c-report.md` | ⚠️（代码完成，待物理复核） | M2c B2-B1 |
| 主机与分组导入导出（M2c B2-B2） | 零秘密导出/预览/导入、Win32 文件选择器、SEC-1 五项、原子备份 | Task 1–5 + `MIN-1`/`MIN-3` 独立评审 Approved；隔离真机 `IE-W1/W2/W3/W4/W6/W7/W8` **7/8 PASS**（零新增依赖） | **仅余 `IE-W5` 物理目视确认**：锁定态点击「定位备份」确认 Explorer 前台高亮选中 `bookmarks.json.bak-import-*` | 隔离真机 + 人工目视 Explorer | 零秘密、单锁事务、备份可定位、SEC-1 恒等 | `docs/plans/2026-12-21-m2c-import-export-report.md` | ⚠️（自动化 7/8 PASS，仅余 `IE-W5` 目视） | M2c B2-B2 |
| 端口转发 `-L`/`-D`/`-R`（M2b） | 本机回环、SOCKS5 无认证 CONNECT、远程端口 0、7 个 `russh` 回调 fail-closed | Task 1–4 + 独立终审 Approved（8/8 门禁 EXIT=0，隔离真机回环 SSH `PF-W1..PF-W8` **8/8 PASS**，零新增依赖） | **仅余 `PF-EXT-B`**：真实外部 OpenSSH 主机 B（`AllowTcpForwarding yes` / `-R` `connected_address` 规范化）；可选物理 `Ctrl+Shift+U` | 回环 SSH + 外部 OpenSSH 主机 B | 冲突隔离、断开释放、重连重启、未请求拒绝 | `docs/plans/2026-12-22-m2b-report.md` | ⚠️（回环 8/8 PASS，仅余 `PF-EXT-B`） | M2b |
| 2FA / TOTP 登录支持（M3 B3） | Windows：`vault.json` v3（升级前强制 `.bak-totp-*`）、`keyboard-interactive` OTP 自动填充与手动回退、同步 `"totp"` 字段冻结、M2c 导出隔离 | Task 1–5 + 独立终审 Approved（`core` 293/0/12、`tauri lib` 307/0/1、integ 13/0/0、Clippy 0、Vitest 118/2084、build 2.46s、`Cargo.lock` 零新增 `[[package]]`）；隔离真机 loopback 2FA SSH **`TOTP-W1..TOTP-W8` 8/8 PASS**（8/8 PNG OK、0 秘密泄露） | **仅余 `TOTP-EXT`**：真实外部 OpenSSH `pam_google_authenticator` 主机复核（含 `publickey + partial_success`） | 回环 2FA SSH + 外部真实 OpenSSH | 秘密零泄露、升级可回退、取消断连 | `docs/plans/2026-12-22-m3-b3-totp-report.md` | ⚠️（代码与 loopback 8/8 PASS，待 `TOTP-EXT` 复核） | M3 B3 |
| 本地应用锁 / 锁屏（M3 B4） | Windows：PBKDF2 600k 独立锁屏口令、全量 98 IPC 门禁、`EmitGate` 缓冲与停发对账、`SftpPopout` 全根+OS 标题遮蔽、托盘/模态仲裁、损坏 fail closed | Task 1–4 + 独立终审 Approved（Cargo 694/0/13、Clippy 0、oxlint 0/12、tsc 0、Vitest 124/2110、build 0、零新增依赖）；隔离真机 `LOCK-W1/W2/W4/W5/W6/W8` PASS、`LOCK-W3`/`W7` 自动化子项全通；8/8 截图目视 OK、0 秘密泄露 | **仅余物理复核项**：`LOCK-W3`（物理 Windows 睡眠/Modern Standby）、`LOCK-W7`（物理右键托盘与 `MessageBoxW` 键鼠）；另 `app_lock.json.bak-*` 暂仅作人工取证隔离备份（无应用内列表/清理 UI） | 隔离真机 CDP/Win32/loopback SSH + 人工物理复核 | 零秘密泄露、后端拒 88 IPC、副窗 OS 标题静态化、损坏原字节零覆写 | `docs/plans/2026-12-22-m3-b4-app-lock-report.md` | ⚠️（代码与自动化真机 Approved，待 `LOCK-W3`/`W7` 物理复核） | M3 B4 |
| SSH exec 监控面板（M3 B5） | Windows：独立无锁 `SshExecClient` 只读采集 Linux CPU/内存/负载/磁盘/网络、纯内联 SVG 趋势图、串行 `setTimeout` 轮询、`Ctrl+Shift+M`（保 `Ctrl+M`）、纯内存零落盘零同步 | Task 1–4 + 独立终审 Approved（Cargo 725/0/13、Clippy 0、oxlint 0/12、tsc 0、Vitest 129/2139、build 0、零新增依赖）；隔离真机 loopback SSH `MON-W1..MON-W8` **8/8 PASS**（18/18 PNG 目视 OK、`--green-text` 浅 `5.85:1`/深 `6.96:1`、0 秘密泄露） | **仅余 `MON-EXT`**：真实外部 Linux OpenSSH（Debian/Ubuntu/RHEL）、BusyBox Alpine、stale NFS `timeout 2` 与低 `MaxSessions` 实测 | 回环模拟 SSH + 外部真实 Linux 主机 | 零用户输入拼接、通道必关不伤 PTY、`clearEpoch`+三重世代号防锁屏泄漏、零落盘 | `docs/plans/2026-12-22-m3-b5-monitor-report.md` | ⚠️（代码与 loopback 8/8 PASS，待 `MON-EXT` 外部真实 Linux/BusyBox 复核） | M3 B5 |
| Shell 集成 / 命令块 / 会话日志 / 自定义高亮规则（M3 B6） | Windows：被动 `OSC 133` A/B/C/D、`Ctrl+Shift+ArrowUp/Down`、默认关后端旁路流式日志（50 MiB + 跨 chunk `'服'` 剥离）、线性 wildcard 高亮（`schema_version: 1`、12 组 ≥4.5:1、`allowProposedApi: true`）、9 IPC 全门禁（`10/98/108`） | Task 1–4 + Round 2 修复 Bug #1/#2/#3 + 独立终审 Approved（Cargo **757/0/13**、Clippy 0、oxlint 0/12、tsc 0、Vitest **135/2179**、build 3.04s、零新依赖）；隔离真机 **`SH-W1..SH-W8` 8/8 PASS**（14 个真实 `.xterm-decoration` 对齐中文/全角/emoji、7/7 `r2_*.png` 独立目视 OK、Data-Operation PASS、0 秘密泄露） | **仅余物理/外部复核项**：物理 `Ctrl+Shift+ArrowUp/Down` + IME、Explorer 前台聚焦、外部真实 bash/zsh/fish/PowerShell 集成交互、50 MiB/10k 行压测；另记 `exit(0)` 未显式 `stop_all()` 与 Bash 片段幂等优化 | 隔离真机 CDP/loopback SSH + 人工物理/外部 Shell 复核 | 零自动改远端、零 ReDoS、零覆盖、祖先 junction 拦截、永不同步 | `docs/plans/2026-12-25-m3-b6-shell-log-highlight-report.md` | ⚠️（代码与 loopback 8/8 PASS，待物理/外部 Shell 复核） | M3 B6 |
| 会话恢复（M3 B7） | Windows：纯 TS `term.buffer.normal` 序列化（零新依赖）、断线重连纯内存按 `paneId` 恢复（`<StrictMode>` 安全、默认开）、opt-in 本地磁盘快照（默认关、≤512 KiB/2000 行/10 个 FIFO、`session-restore/` 永不同步）、7 IPC 双 `ensure_unlocked()` 门禁（`10/105/115`）、防 `DA1`/`DSR`/`OSC` 反写 PTY | Task 1–3 各轮独立双门禁审查 Approved（修复 `C-1` UTF-8 截断 panic、JSON 转义膨胀收缩、schema 对齐、分屏 `targetPaneId`、右键错误反馈、关窗 `try/finally`）；隔离真机 **`SR-W1..SR-W8` 8/8 PASS**（零生产 Bug、22 张 PNG 目视 OK、PTY 零应答字节、剪贴板未篡改、零控制台错误、真实 `%APPDATA%` SHA-256 零变化、零新依赖） | **仅余物理/外部边界**：Explorer 前台聚焦、真实 `exit_from_tray`/强杀/关机/崩溃确认、真实 NSIS 卸载保留确认、外部 Linux `vim`/`less`/`tmux` 与 512 KiB/2000 行压测 | 隔离真机 CDP/loopback SSH + 人工物理/外部复核 | 零 `DA1`/`DSR` 反写、零重复日志、零假命令块、关闭/损坏态可清、锁屏全清 | `docs/plans/2026-12-25-m3-b7-session-restore-report.md` | ⚠️（代码与 loopback 8/8 PASS，待物理/外部复核） | M3 B7 |
| 权限/错误恢复 | 权限拒绝有提示与重试 | F4 上传/下载失败保留选择、可重试 | 无（按当前范围） | F4 验收 B2/B4 | 失败可恢复 | F4 报告 | ✅ | F4 |
| 安全/恢复 | 指纹/凭证/传输/删除可恢复 | S0-S7、M2a、F1-F4 已验 | Android Keystore/后台未验 | 见各报告；Android Phase 4/5 | 失败有可执行恢复入口 | `docs/ops/operation-chain-resilience-review.md`、各报告 | ✅ Windows / ⚠️ Android | M1/M2a/F |
| 数据操作/凭证生命周期 | 创建/解锁/修改主口令/备份/恢复/重建/迁移/升级/卸载/崩溃恢复 | G1 后端策略/错误/迁移/轮换/唯一 tmp/schema（ff739f5）；G2 备份重建/书签引用清理（43667d0）；G3 解锁与修改主口令 UI（af24be9）；G4 单实例（23ecad6）；G5 真实窗口与 Task 8 安装/升级/卸载保留均 PASS | 无发布阻断；未覆盖项：孤儿凭证手动清理真实窗口、loading/status-error 截图（见验收报告第 4 节） | 资产/操作/写路径/失败矩阵；真实窗口；安装/升级/卸载 | 每个应有操作有入口、原子写、确认、备份、恢复、测试 | `.superpowers/.../audit-unlock-key.md`、`audit-vault-modify-paths.md`、`docs/plans/2026-11-26-release-acceptance.md` | ✅ | G1-G5 / Task 8 |
| host-owned 凭证目标绑定（SEC-1） | Windows：`VaultDocument` v2 加密库内目标快照 + 无截断 Win32 原生确认（`MB_YESNOCANCEL`）+ 诊断/清理/升级/D8 警示 | Task 1–6 代码与终审 Approved；4 项收尾打磨（同 PID 校验、`bak-orphan-*`、注释、i18n）独立复审 Approved；2026-12-21 自动化真机 Round 1–3 已闭环 **W1(`Esc`+`WM_CLOSE`)/W2(D5)/W3(完整 PTY `ok:true`)/W4(真实 `age` v1 夹具+`bak-sec1-*` SHA256+升级 `ok:true`)/W5/W6(后台+并发)/W7(Ed25519 `ok:true`)/W8(长前缀+同形+bidi)** + `bak-orphan-*` 实时备份；**窄声明边界**：SEC-2/SEC-3/F-5/D8 不变 | 仅剩纯物理项待真人复核：**W1 物理点 `×`、W6 主窗销毁竞态**、真实交互 sshd/T2b；`release` 构建默认未注册 `tauri_plugin_log` | 五门禁 + 隔离真机 Round 1–3 CDP/Win32/SSH + 剩余真人复核 | 取消确认零修改；完整目标无截断；`Esc`/`×`=取消；v1 强制 `bak-sec1-*`；恢复旧库阻断 | `D:\dev-env\tmp\tk-accept-20261221\results*.json` + `shots\*.png`、`docs/plans/2026-12-21-sec1-report.md` §4.1 | ⚠️（自动化全项 PASS，仅剩物理 `×`/销毁竞态待真人复核） | SEC-1 Task 1–6 |
| 更新/安装/恢复 | Windows 检查/下载/签名/安装/重启/失败回退 | updater 配置（requireSignedVersion）、更新客户端/UI、启动检查、跳过/恢复、签名拒绝、成功升级、无降级、自动检查开关、离线错误重试均实机 PASS | 无发布阻断；未覆盖：downloading 瞬态截图、任务栏截图（环境）、loading/status-error 截图、物理 Alt+F4、SFTP 文件栏 CSP、200% DPI/窄窗、孤儿凭证手动清理（见验收报告第 4 节） | 设置关于、启动提示、真实安装/升级、签名篡改 | 入口可见；签名失败拒绝；旧版本与数据保留；升级卸载数据保留 | `docs/plans/2026-11-26-release-acceptance.md`；Task 2/3/4/8 | ✅ | Task 2/3/4/8 |
| 网络/重连 | Windows 弱链路/断线 | keepalive、重连、传输暂停恢复已验 | 无 | M2a T14/T16、F3 | 断线可恢复 | `docs/plans/m2a-report.md` | ✅ | M2a |
| Android 平台基础 | Keystore/SAF/后台/局域网/IME | 未开始 | Phase 4 验证前未知 | Tauri Android 限时验证 | 关键项通过或切换 Kotlin/Compose | Phase 4 报告 | ⚠️ 未开始 | Phase 4/5 |

## 当前阻塞

1. **物理桌面复核包（约 10–15 分钟，可一次性集中执行）**：
   - **SEC-1**：W1 物理点击 `×`、弹窗打开期主窗销毁竞态（自动化 W1–W8 与真实 `age` v1 升级/完整 PTY 均已 PASS）。
   - **M2c B2-B2**：`IE-W5` 锁定态点击「定位备份」目视确认 Windows Explorer 前台高亮选中 `bookmarks.json.bak-import-*`（自动化 7/8 PASS）。
   - **M2c B2-B1**：物理 `Ctrl+Shift+P`、中文 IME、剪贴板插件失败、多行 PTY、读屏。
   - **M3 B6**：物理 `Ctrl+Shift+ArrowUp/Down` + 中文 IME、Explorer 前台聚焦（日志/配置/备份目录）、外部真实 bash/zsh/fish/PowerShell 集成交互、50 MiB / 10k 行高速输出体感。
   - **M3 B7**：物理 Explorer 前台聚焦（`session-restore/`）、真实 `exit_from_tray`/强杀/关机/崩溃退出边界确认、真实 NSIS 卸载保留目录确认、外部 Linux `vim`/`less`/`tmux` 与 512 KiB / 2000 行满额滚动体感压测。
   - **F5 Task 5/5a/6 / 全局浅色 / WebView2 边界**：OS 125–200% DPI、最大化/还原/全屏往返、280px/popout 720×480、物理 `Ctrl+R/P/U/N/T/W/F`、Explorer 拖入（空格/逗号路径）、浅/深逐屏终检、1k/10k/50k 滚动与离线 UNC 超时。
2. **外部真实 OpenSSH 主机依赖（`PF-EXT-B` & `T2b`）**：
   - **M2b `PF-EXT-B`**：需可达真实外部 OpenSSH 主机 B（`AllowTcpForwarding yes`），实测 `-L`/`-D`/`-R` 与 `connected_address` 规范化（回环 SSH `PF-W1..W8` 已 8/8 PASS）。
   - **F5 Task 4 / B2-A `T2b`**：需真实 sshd 验证 POSIX 权限/chmod 拒绝/链接不跟随/删除对账/SHA256 mismatch/带宽吞吐（代码与单测已全部完成）。
3. **跨阶段架构提示（非 Phase 0 阻塞）**：
   - `StoreDoc`（`bookmarks.json`）无顶层 `schema_version` / 未知字段保留（降级回 v0.1.0 前版本重存会丢 `tunnels`）；计划随 **Phase 1（同步地基）** 统一引入 schema 版本化。
   - `release` 构建默认未注册 `tauri_plugin_log`（SEC-1 审计日志无落盘）。
   - **M2d** 按 `2026-12-04-phase0-closeout.md` R-12 延后。
4. **Android 平台基础**：Phase 4 前未知；不得以 Windows 结论替代。

已关闭：Gate G0 开屏秘钥数据操作缺口（2026-11-27）。G1-G5 后端/UI/单实例/真实窗口与 Task 8 安装、更新、签名拒绝、卸载重装数据保留均 PASS，证据见 `docs/plans/2026-11-26-release-acceptance.md`。v0.1.0 已发布。

## 平台红队

- 平台阶段验收前由 fresh 只读代理以首次使用者身份走主流程；主动尝试所有固定卷（含 D/E 时）、可编辑路径、UNC/网络盘、权限拒绝、隐藏文件、键盘/IME、文件选择器、后台/断网。
- 红队只输出可完成路径与 Foundation gap（复现步骤、期望/实际、证据）；不得以 brief 范围/backlog 拒绝。
- F4 的本地盘符缺口即为缺少平台红队的实例；后续 F5/Android 阶段必须执行。

## 更新规则

- 每次地基能力变化更新本表，并将 `Foundation gate: 本文件路径 + 逐项 verdict + 证据` 写入对应 SDD ledger。
- 状态只用 ✅ / ❌ / ⚠️；⚠️ 必须附复查命令、执行输出、证据、独立复查人与结论；未闭环不得 PASS。
- 只有增强、未来平台、可选性能、视觉打磨可进 backlog；本表 ❌/⚠️ 不得移入 backlog。
- 术语与范围遵循 `docs/design/design-spec.md` 与用户确认。