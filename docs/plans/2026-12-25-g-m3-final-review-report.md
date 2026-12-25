# TKtermial G-M3 里程碑终审报告（独立只读验收）

- 终审日期：2026-12-25
- 审查范围：基线 `f710491` → `2a0bc9e`（全部 5 个 M3 子批：B3/B4/B5/B6/B7；`122 files changed, 43914 insertions(+), 511 deletions(-)`）
- 独立验收代理：`8dcd2e9b-84f6-49cc-b571-e6fefe7fa228`（只读，未修改仓库文件、未执行 `git commit`/`push`、未触碰 `%APPDATA%\com.tktermial.app` 或用户进程）
- **最终 Verdict**：**`M3 Code & Loopback Acceptance Approved / Pending Deferred Physical & External Checks — Ready for Phase 1 Planning`**

> [!NOTE]
> 代码与隔离 loopback 真机窗口验收在全部 5 个子批（B3–B7）均已闭环通过，零 Critical/Important/Foundation 阻断缺口，可作为前置基线正式进入 **Phase 1（数据收口 + 同步地基 + 快照）规划**。全部物理桌面/外部真实主机/打包卸载补测项继续如实保留为 `⚠️` / `BLOCKED`，不得提前宣称全量终局 `PASS`。

---

## 1. B3–B7 交付总览与固定门禁演进表

| 批次 | 提交 | 核心范围 | Cargo 测试演进 | UI 测试 / 构建 / Lint | Clippy | 零依赖验证 | Loopback 真机结果 | 遗留 `⚠️` / `BLOCKED` |
|---|---|---|---|---|---|---|---|---|
| **B3（M3a）** | `8bda8e0` | `vault.json` v3 + TOTP + `keyboard-interactive` 2FA + 同步字段冻结 | `core` 293/0/12 + `tauri lib` 307/0/1 + integ 13/0/0（共 613/0/13） | 118 文件 / 2084 用例；build 2.46s；lint 0 err / 12 warn | 0 warn / 0 err | 仅 `core/Cargo.toml` 声明既有 `ring`、`data-encoding`；`Cargo.lock` 零新增 `[[package]]` | `TOTP-W1..W8` **8/8 PASS**（零产品 Bug） | `TOTP-EXT`（外部真实 OpenSSH `pam_google_authenticator`） |
| **B4（M3b-1）** | `116bd97` | 本地应用锁、`app_lock.json` v1（PBKDF2 600k）、`EmitGate`、`SftpPopout` 双遮蔽、托盘联动 | workspace **694/0/13** | 124 文件 / 2110 用例；build 600ms；tsc 0；lint 0 err / 12 warn | 0 warn / 0 err | 零改动依赖清单 | `LOCK-W1/W2/W4/W5/W6/W8` PASS；`LOCK-W3`/`W7` 自动化子项全通 | `LOCK-W3`（物理睡眠/Modern Standby）、`LOCK-W7`（物理托盘点击与 `MessageBoxW` 键鼠） |
| **B5（M3b-2）** | `726b45d` | 独立无锁 `SshExecClient` 监控面板、内联 SVG 趋势图、纯内存零落盘、`Ctrl+Shift+M` | workspace **725/0/13** | 129 文件 / 2139 用例；tsc 0；lint 0 err / 12 warn | 0 warn / 0 err | 零改动依赖清单 | `MON-W1..MON-W8` **8/8 PASS**（18 PNG 目视 OK） | `MON-EXT`（外部真实 Linux OpenSSH / BusyBox Alpine / stale NFS / 低 `MaxSessions`） |
| **B6（M3b-3）** | `f4202b4` | 被动 `OSC 133` 命令块、旁路流式日志（50 MiB）、线性高亮规则（v1）、共享 `fs_guard` | workspace **757/0/13** | 135 文件 / 2179 用例；build 3.04s；tsc 0；lint 0 err / 12 warn | 0 warn / 0 err | 零改动依赖清单 | R1 捕获 Bug #1/#2/#3；R2 复验 **`SH-W1..SH-W8` 8/8 PASS**（7 张 `r2_*.png` 独立目视 OK） | 物理 `Ctrl+Shift+ArrowUp/Down` + IME、Explorer 前台聚焦、外部真实 bash/zsh/fish/PowerShell 集成、50 MiB/10k 行压测 |
| **B7（M3b-4）** | `2a0bc9e` | 纯 TS `buffer.normal` 序列化、断线重连内存恢复、opt-in 磁盘快照（≤512 KiB/2000 行/10 FIFO）、7 IPC 双门禁 | workspace **774/0/13**（B7 终审实跑） | 139 文件 / 2206 用例；build 1.44s；tsc 0；lint 0 err / 12 warn | 0 warn / 0 err | 零改动依赖清单 | **`SR-W1..SR-W8` 8/8 PASS**（22 PNG 目视 OK，PTY 零应答字节，零控制台错误/异常） | 物理 Explorer 聚焦、真实 `exit_from_tray`/强杀/关机/崩溃确认、真实 NSIS 卸载保留、外部 Linux `vim`/`less`/`tmux` 及 512 KiB/2000 行压测 |

### 独立复核命令结果（G-M3）
- `git log f710491..HEAD --oneline` → `2a0bc9e`, `f4202b4`, `726b45d`, `116bd97`, `8bda8e0`（精确 5 个提交）。
- `git diff f710491..HEAD --stat -- Cargo.lock ui/package.json src-tauri/tauri.conf.json` → 仅 `Cargo.lock | 2 ++`（`tk_core` 声明既有 `data-encoding`、`ring`）；`ui/package.json` 与 `src-tauri/tauri.conf.json` 零改动；**全 M3 `Cargo.lock` 零新增 `[[package]]`**。
- `git diff f710491..HEAD --check` → 退出码 `0`。
- `$env:CARGO_TARGET_DIR='D:/dev-env/tmp/tk-dev-target'; cargo test -p tktermial --lib static_ -- --nocapture` → 退出码 `0`（**2 passed; 0 failed; 0 ignored; 349 filtered out**）：
  - `app_lock::tests::static_handler_classification_covers_all_115_commands ... ok`
  - `commands::m3_b4_app_lock_integration_tests::static_source_audit_for_gates_upgrades_and_emit_suppression ... ok`

---

## 2. 跨批次安全与韧性审计

1. **`10 / 105 / 115` IPC 分类门禁完整性**：`APP_LOCK_ALLOWLIST`（10 项最小无秘密白名单）、`APP_LOCK_GATED_COMMANDS`（105 项全量门禁，含 B3–B7 全部新增 IPC）与 `generate_handler!`（115 项）100% 精确覆盖，零遗漏。
2. **跨批次锁序与死锁排查**：主锁序 `verify_in_flight → app_lock_transition → emit_gate → app_lock.runtime` 无环无死锁；B6 `session_log.try_enqueue_output` 与 `stop_session` 均在 `emit_gate` 锁外；B7 `session_restore_lock` 独立无嵌套，7 个命令入口/持锁/I/O 后均调 `ensure_unlocked()`；托盘 `MENU_LOCK_ID` 锁外调 `muda`。
3. **`ui/src/App.tsx` 锁屏全清链路**：`appLocked && !wasLocked` 完整清理 B4 敏感剪贴板与弹窗、B5 监控面板、B6 命令块/日志瞬态状态/高亮瞬态状态（注：保留 `rules` 与 `statusBySession`，见 Minor M-4）、B7 内存恢复快照；解锁后自动重载高亮规则与会话恢复配置缓存，并执行传输/隧道对账。
4. **崩溃 / 强退边界**：`WindowEvent::Destroyed` 与 `exit_from_tray` 直接 `exit(0)`（未显式 `session_log.stop_all().await`，依赖 500ms/64 KiB 周期 flush）；B7 常规主窗 `closeMode === 'exit'` 走 `flushActiveSnapshotsForExit`，强杀/托盘退出/关机/崩溃诚实声明不自动保存。
5. **同步排除与字段冻结一致性**：`docs/specs/2026-11-24-sync-and-android-design.md` §2/§4.2/§5.3 已完整固化（终端输出、scrollback、命令块、会话日志、临时文件、`session-restore/` 永不同步；`highlight_rules.json` v1 纯本地；TOTP `"totp"` 载荷及禁自动合并规则已冻结）。

---

## 3. 真实 `%APPDATA%` 基线、隔离清理与全 M3 秘密扫描

| 文件 | 字节数 | SHA-256 | 基线比对 |
|---|---:|---|---|
| `bookmarks.json` | `10365` | `4EBB0B6071D137290FCE5B249B14F008997F5836AE86371206AFC45E241483F5` | **100% 一致** |
| `known_hosts` | `1769` | `0908ECDF7AD7B542D5B642A98F82A4679DD5B9BD66F1A7F04E2BF53CCE261F7B` | **100% 一致** |
| `vault.json` | `4630` | `31B5EB411F08F9B3296383AC15A19641587B948B8155CF36FDC24394F6F6564F` | **100% 一致** |

- 隔离残留：`%APPDATA%\com.tktermial.app*` 零 `accept*` 残留；无残留 `tktermial` 进程。
- 全 M3 秘密扫描（`f710491..HEAD`）：仅命中 3 处单元测试合成测试密钥/截断假头（`core/tests/{credentials,ssh_exec,ssh_two_factor}.rs`）；**`REAL_SECRET_HITS = 0`**。

---

## 4. Foundation Verdict 与全 M3 数据操作审查摘要

| 审查项 | Verdict | 说明 |
|---|---|---|
| 1. 主流程 | **✅** | B3–B7 全部主流程均经隔离 loopback 真机端到端验证通过 |
| 2. 平台基础 | **⚠️** | Windows 自动化基础就绪；物理硬件/桌面/外部真实主机/打包卸载待人工补测 |
| 3. 入口可达 | **✅** | 全部新增能力均有可见 UI 入口 |
| 4. 安全 / 恢复 | **✅** | `10/105/115` 门禁、fail-closed + `.bak-*` 恢复、`fs_guard`、防 `DA1`/`DSR`/`OSC` 反写 PTY、零秘密泄露 |
| 5. 缺口处置 | **✅** | 全 M3 零未闭环 Critical/Foundation 代码缺口；物理/外部项全部诚实登记于 [2026-12-22-deferred-physical-acceptance.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-22-deferred-physical-acceptance.md) |

- 完整资产（`vault.json` v3、`app_lock.json` v1、纯内存监控、会话日志、`highlight_rules.json` v1、`session-restore/config.json` v1 与 `snapshots/*.json` v1）均符合原子写、单写者、fail-closed、版本声明与备份/恢复原则；`StoreDoc`（`bookmarks.json`）无顶层 `schema_version` 按既定计划排入 **Phase 1**。
- **G-M3 收口同步已修复的文档 Minor（M-5/M-6/M-8）**：已为 `foundation.md` 补齐 B3（TOTP）行、为 `m3-roadmap.md` 补齐 B7 提交哈希 `2a0bc9e` 与 G-M3 状态、在 `deferred-physical-acceptance.md` 补明 B6 `50 MiB` 并将 B7 3 项本地桌面/打包项归入 §一、在 B7 报告补录 `2a0bc9e` 全量门禁计数。

---

## 5. 留存的非阻塞 Minor 清单（可于 Phase 1 或维护窗口顺手收口）

1. `shellIntegration.ts:98`：只读 Bash 片段幂等性优化与 PowerShell 片段补 `OSC 133;C`（建议外部 Shell 补测前调整）。
2. `lib.rs:80` / `tray.rs:125`：`exit(0)` 未显式等待 `session_log.stop_all().await`（依赖 500ms/64 KiB flush）；`app_lock.json.bak-*` 暂无应用内列表/清理 UI。
3. `bookmarks.json`（`StoreDoc`）无顶层 `schema_version` / 未知字段保真（按路线图排入 **Phase 1**）。
4. `highlightStore.ts` `clearTransientOnLock()` 未清内存 `rules`；`sessionLogStore.ts` 保留 `statusBySession` 追踪后台静默续记。
5. UI 体验细节：B6/B7 重置配置后滚回顶部「外观」、B6 `记录中 · 0 B` 未实时刷新字节数、B5 窄栏 KPI 省略、B6 emoji 轻度重叠、`1024×680` 底栏长主机名换行。
6. `release` 构建默认未注册 `tauri_plugin_log`（SEC-1 审计无落盘）。

---

## 6. 最终结论与统一待复核清单

- **Verdict**：**`M3 Code & Loopback Acceptance Approved / Pending Deferred Physical & External Checks — Ready for Phase 1 Planning`**
- **统一待人工集中复核清单**（详见 [2026-12-22-deferred-physical-acceptance.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-22-deferred-physical-acceptance.md)）：
  - **物理 Windows 桌面 / 打包**：SEC-1（物理 `×`/销毁竞态）、`IE-W5` Explorer 高亮、物理 `Ctrl+Shift+P`/`U`/`ArrowUp`/`ArrowDown`+IME、DPI 125–200%/主题终检、B4 `LOCK-W3`/`W7`、B6 Explorer/50 MiB/10k 行、B7 Explorer/`exit_from_tray`/强杀/关机/崩溃/NSIS 卸载保留。
  - **外部真实主机**：M2b `PF-EXT-B`、F5 `T2b`（真实 sshd）、B3 `TOTP-EXT`、B5 `MON-EXT`、B6 外部 bash/zsh/fish/PowerShell、B7 外部 Linux `vim`/`less`/`tmux` 及 512 KiB/2000 行压测。
