# Phase 0 桌面与地基收口（B2-A 子集）实施计划 v2

- 日期：2026-12-04（计划评审后修订）
- 依据：`.superpowers/sdd/b2-phase0-closure/inventory-2026-11-28.md`、`docs/plans/2026-11-24-phase-0-desktop-closure.md`、`docs/plans/2026-11-24-sync-and-android-roadmap.md`、`docs/ops/foundation.md`、F5 计划/ledger/checklist
- 基线：G1 Approved（f595593 真机复测 PASS）后的 main
- 定位：**B2-A 子集**，不宣称 Phase 0 关闭；M2b/M2c/M2d 与剩余实机项登记到 B2-B/残留清单

## 计划评审裁定（R-B2-A-1…12）

| 编号 | 裁定 |
|---|---|
| R-1 | 标题/Goal 改为“Phase 0 桌面与地基收口（B2-A 子集）”；新增 Phase 0 残留登记与收口报告任务；不宣称 Phase 0 关闭 |
| R-2 | T2 拆为 T2a（本机可完成）与 T2b（需 SSH 主机/管理员）；T2b 环境不具备时 BLOCKED，foundation 对应行保持 ⚠️，不得改 ✅ |
| R-3 | 远程语义优先用 WSL2 Ubuntu sshd（非 22 端口，用户态配置）；Windows OpenSSH 仅补 Windows 路径行为；两者不可用则 T2b BLOCKED |
| R-4 | sshd 安全前置：仅 `ListenAddress 127.0.0.1`、专用测试账户/密钥、测试后停止并清理配置/主机密钥/known_hosts/账户；不得改真实用户 authorized_keys；不暴露 0.0.0.0 |
| R-5 | 隔离统一用 `appDirectoriesOverride`（`D:/dev-env/tmp/tk-m2a-t12/tauri-isolated.json` 先例），不备份/还原真实数据；记录真实 APPDATA/LOCALAPPDATA mtime 未变 |
| R-6 | 证据合同：真实 WebView2 截图、数值/哈希、HEAD commit、清理退出码；禁止 jsdom 替代；旧截图仅调试不计入；T2 报告由 fresh 只读代理复核后才能更新 foundation |
| R-7 | 焦点环改 token（不得改判据）：浅色 `--focus-ring` 调至对 bg/panel/cell/sel 四底色 ≥4.5，测试下限同步 4.5；不得保留 4.4 下限 |
| R-8 | `.knownhost-header` 改 `--font-ui` 作为 B2-T1 裁定记录（不称审计要求）；`.tb-label` 保留 `--font-note`；字体断言精确到类 |
| R-9 | 主窗/侧栏矩阵按实际 clamp：主侧栏 280/320/520 与 640 的夹取；≤260 降级属 popout 双栏；补 popout 720×480/最大化/还原 |
| R-10 | DPI/缩放明确为 OS 缩放 100/125/150/200%；“32%”改为 32px 基准；200% 在 1920×1080 可能超出工作区，记录限制/BLOCKED；区分用户 resize 与 SetWindowPos |
| R-11 | T0 对象为 a711a35、6632abc、542df5f+415b0a1（H2b 含 R3），在当前 HEAD 复核；门禁固定 CI 五条命令 |
| R-12 | M2b/M2c 纳入 B2-B；M2d 单列延后并记录理由；同步修订上游 Phase 0/路线图 |

## Task 0：历史复审补记与门禁

- 派 fresh 只读代理，以 a711a35（H1 R4）、6632abc（全局 R3）、542df5f+415b0a1（H2b R2+R3）为对象，按原 brief/checklist 复核键盘/焦点/token/凭证 owner 关键点；可做定向 mutation。
- 固定门禁：`pnpm --filter ui lint`、`pnpm --filter ui test`、`pnpm --filter ui build`、`cargo clippy --workspace --all-targets -- -D warnings`、`cargo test --workspace`（CARGO_TARGET_DIR 指向仓库外）。
- 记录 HEAD、`git status`、三份 verdict（reviewer/commit/证据）；T0 Important 先修再 T1。
- 若历史复审无法复现/证据缺失，foundation 对应行保持 ⚠️，不得 ✅。

## Task 1：焦点环与字体口径

**Files**：`ui/src/styles/tokens.css`、`ui/src/theme/__tests__/tokens.test.ts`、`ui/src/styles/components.css`（仅 knownhost 字体）
- 浅色 `--focus-ring` 调整（候选 #9B491F；实测对 bg/panel/cell/sel ≥4.5），四底色断言 ≥4.5；不得改判据或降低阈值。
- `.knownhost-header` 改 `var(--font-ui)`；`.tb-label` 保留 `--font-note`；测试精确断言。
- `pnpm --filter ui test/lint/build`；提交 `fix(ui): close light focus contrast and font note gap`。

## Task 2a：本机实机验收（无 SSH）

- 隔离 `appDirectoriesOverride`；真实 WebView2 + CDP/Win32；证据 `f5-t6-shots`（本轮）、`f5-t6-evidence.json`（HEAD/时间/命令/数值）。
- 覆盖 checklist §1-§4 本机项：设置页真实像素/IME Esc/长路径/alertdialog 叠放/关闭回焦；主窗 1024/1280/1366/1440/1600 × 侧栏 280/320/520/640（夹取）与 popout 720×480/最大化；≤260 popout 降级；OS 100/125/150/200%；终端 Ctrl+R/P/U/N/T/W/F、剪贴板、autofill/权限弹层、字号/光标/历史持久化；本地 1k/10k 虚拟滚动、UNC 慢路径、read_dir partial；浅/深逐屏与焦点/对比度；CSP 0 error；清理。
- 发现项按 Foundation/Important 修复并复审；不能覆盖项标 BLOCKED 并保持 foundation ⚠️。

## Task 2b：远程实机验收（SSH）

- 预检：WSL2 Ubuntu 可用则以非 root 用户态 sshd（非 22 端口、ListenAddress 127.0.0.1、密钥认证）；不可用则评估 Windows OpenSSH（需管理员：复制 sshd_config_default、ssh-keygen -A、专用账户、loopback、测试后清理）；仍不可用 → BLOCKED。
- 覆盖：远端权限 mode/uid/gid、chmod 成功/非法/服务器拒绝、symlink 不递归、删除失败对账重试；远端 1k/10k 过滤/隐藏；SHA256 成功/mismatch/.part、带宽/并发吞吐；内部 Pointer 拖拽/跨栏上传下载、Explorer 拖入；H1/H2 凭证 owner、整理/清理真实链路（如适用）。
- 证据/清理/安全前置按 R-4/R-6。

## Task 3：文档与 verdict 收口

- 刷新 foundation 全部受影响行（含 26/27、18/19/20/23/37、更新/托盘/页签/链接），以项目名而非行号定位；⚠️→✅ 附独立证据与 reviewer；重写“当前阻塞”段。
- 写 `docs/plans/2026-11-24-f5-report.md`（PASS/FAIL/BLOCKED + HEAD + 证据）；Phase 0 残留登记（M2b/M2c/M2d、未覆盖实机项）与 B2-B 链接；上游 Phase 0/路线图同步。
- T2a/T2b 修复后重跑五条门禁；T3 由 fresh 只读代理复核；提交 `docs(ops): close phase 0 foundation and f5 evidence`（不宣称 Phase 0 关闭）。

## 顺序/门禁

T0 → T1 → T2a → T2b → T3；T2 发现 Important/Foundation 先修；计划评审已闭环；不并行实现。

## 2026-12-04 安全复审裁定（H2b-1 / F1）

- R-B2-A-13：H2b-1 原始范围（`connection_test` 单次调用 owner/目标一致性、校验先于秘密使用、脱敏）已关闭。复审发现的 F1-R1/R2（`bookmarks_upsert` 可改写 owner 书签 host/port/username，进而让 `connection_test`/`session_open` 把 host-owned 凭证用于攻击者主机；被攻陷 WebView 的多步绕过）不在 B2-A 内闭环，登记为 **SEC-1（Foundation，阻塞 M3 完成）**：设计并实现“host-owned 目标绑定持久化 + 目标变更需原生确认/重新输入秘密”，覆盖 `connection_test` 与 `session_open`，补 `bookmarks_upsert` 改写回归；在完成前不得宣称 host-owned 凭证可抵御被攻陷 WebView。
- F1-R3（目标校验未要求 `bookmark.credential_id == Some(id)`）并入 SEC-1。
- F2 测试顺序用例（目标不匹配 + 索引缺失）并入 SEC-1；F3 既有 `tcp_keepalive` 挂起登记测试稳定任务。
- T1 可在 SEC-1 设计前执行；T2b 远程验收不得把 host-owned 凭证目标绑定列为 PASS，保持 ⚠️。
- **2026-12-21 SEC-1 进度更新**：D1–D8 已获用户批准；Task 1–5 代码与双门禁评审均已通过；Task 6 终审检出的 `save.ts` 取消目标确认前先覆写旧秘密缺陷（Important #1）及 5 份收口文档（Important #2）均已修复并经 scoped 独立复审 Approved，五条无窗口固定门禁全绿（544 Rust passed / 2009 UI passed / 0 lint error / 0 clippy warn；证据见 `docs/plans/2026-12-21-sec1-report.md`）。仅剩 **W1–W8 真实窗口验收为 `BLOCKED`**，故 R-B2-A-13 与 Phase 0 仍保持 `⚠️`，不宣称完成。
