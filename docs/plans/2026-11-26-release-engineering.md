# 自动更新与发布工程实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 交付可用的 Windows 自动更新与自动化构建，并发布经签名、可安装、可恢复的 `v0.1.0` GitHub Release。

**Architecture:** Tauri 官方 updater 插件从 GitHub 最新正式 Release 的 `latest.json` 检查更新；前端提供设置内手动检查与启动提示，签名验证失败拒绝安装；GitHub Actions 在标签推送时跑测试门禁、构建 NSIS、签名并创建草稿 Release，验收后发布。

**Tech Stack:** Tauri 2.12、tauri-plugin-updater 2、tauri-plugin-process 2、React 19、zustand、vitest、GitHub Actions（windows-latest）、NSIS。

**Spec:** [docs/specs/2026-11-26-auto-update-and-release-design.md](../specs/2026-11-26-auto-update-and-release-design.md)

## Global Constraints

- 秘密：更新签名私钥与口令只存 `D:\dev-env\secrets\`（仓库外）与 GitHub Actions Secrets；禁止提交、打印、截图、写入报告；私钥丢失等于无法向已安装用户发更新。
- 许可：LICENSE 先定稿为 1.0 并经用户确认；不确认不得发布；仓库与 Release 不得再出现 Draft 0.1。
- 版本：`v0.1.0`；`src-tauri/tauri.conf.json` 的版本为唯一来源，根 `package.json` 与 `src-tauri/Cargo.toml` 必须一致；标签必须为 `v<version>`。
- 平台：本轮只交付 Windows x64；Android 更新不在范围；NSIS 按用户安装，更新不需要管理员提权。
- 更新：只接受 HTTPS + 签名校验；不自动降级；失败、取消、离线不得删除或改写 vault、书签、known_hosts、传输历史；安装前必须提示会话中断。
- UI：所有新建/修改 UI 任务显式加载 `ui-polish`；禁止原生弹窗；术语“主机”；全字符串 i18n；深浅主题逐屏截图。
- 术语与文案：状态“已建立/已接通”区分；更新错误文案不出现口令、私钥、令牌、内部路径。
- 测试：每个任务先写失败测试；Rust `cargo test --workspace`、`cargo clippy --workspace --all-targets -- -D warnings`、`cargo fmt --all -- --check`；UI `pnpm --filter ui test`、`lint`、`build`。
- 构建目录：本地所有 cargo/tauri 构建必须设置 `CARGO_TARGET_DIR=<仓库外构建目录>`；不得在 E 盘生成 target。
- 真实环境：验收使用临时 `APPDATA`，不得写入真实用户目录；不得使用真实主机或真实口令；测试产物与进程按 PID 清理。
- 发布：工作流先跑门禁再构建；Secrets 缺失或版本/标签不一致必须失败；草稿验收后才能 `--draft=false`。

## Foundation

| 项目 | 目标平台事实 | 当前能力 | 缺口 | 验证方法 | 通过判据 | 对应 Task |
|---|---|---|---|---|---|---|
| 主流程入口 | 用户从设置或启动提示完成更新 | 无更新功能 | 无入口 | 设置→关于、启动提示 | 默认浏览态可发现并完成检查/安装 | Task 4 |
| 平台基础 | Windows NSIS 安装/卸载/升级、WebView2 网络/代理/离线 | 无安装包 | 安装/升级未实机 | 安装、卸载、离线、代理、升级 | 均可完成且失败可恢复 | Task 6/8 |
| 安全/恢复 | 更新签名、失败保留旧版、数据不丢 | 无更新签名 | 密钥与恢复 | 签名拒绝、下载中断、安装失败、重装 | 拒绝非法包；旧版可用；数据保留 | Task 2/4/8 |
| 开屏秘钥 | 更新不得绕过或破坏解锁 | 现有解锁门禁 | 审计中 | 更新前后解锁、数据读取 | 更新不影响 vault；无未闭环审计发现 | Gate G0 / Task 8 |
| CI 门禁 | 自动化构建可复现 | 无 CI | 工作流 | 标签构建与失败注入 | 门禁失败不产出 Release | Task 5 |

## Review Focus

1. `latest.json` 缺签名或签名不匹配 → 拒绝安装，旧版本继续可用；不得出现“安装一半”的状态。（Task 3/4/8）
2. 离线、DNS 失败、超时、GitHub 404 → 启动检查静默、不阻塞；手动检查显示可重试错误。（Task 3/4/8）
3. 跳过版本后自动检查不再弹窗；手动检查仍显示；设置可取消跳过。（Task 4）
4. 下载或安装中退出应用 → 不损坏 vault/bookmarks；重启可解锁；无残留半安装状态。（Task 8）
5. 有终端会话时安装 → 确认框明确会话将关闭；“稍后”不安装。（Task 4/8）
6. CSP 生效后终端、WebGL、主题、文件栏、设置、更新对话框均正常。（Task 6/8）
7. 标签与版本不一致、Secrets 缺失、发布说明缺失 → 工作流失败，不产出 Release。（Task 5）
8. 卸载后重装 → vault、主机、known_hosts 保留。（Task 2/8）
9. 更新说明含 HTML、超长文本、空文本 → 纯文本渲染、限长、无注入、无崩溃。（Task 4）
10. 更新检查与解锁并发 → 解锁前不检查；解锁后只检查一次；重复点击不产生并发检查/安装。（Task 4）
11. 忘记主口令/损坏 → 重建前备份 vault 与 bookmarks、清空引用、失败不丢旧库；不得静默删除凭证。（G1/G2/G3）
12. 修改主口令 → 当前口令校验、新口令≥12、原子重加密、失败保留旧库；旧口令立即失效。（G1/G3）
13. M0 空口令库 → 未确认前不改写；迁移后新口令可开。（G1/G3）
14. 多实例 → 第二实例聚焦已有窗口，不产生并发写入。（G4/G5）
15. 解锁不得自动删除孤儿 host-owned 凭证；手动清理需确认。（G1）
16. 空口令输入不得直接解锁 M0 遗留库；必须走显式迁移。（G1）
17. 遗留库判定必须要求 `credentials` 数组；`{}`/任意 JSON 不得误判并覆盖。（G1）
18. 修改主口令必须比对磁盘文档与内存凭证/绑定；同口令外部替换返回冲突，不静默覆盖。（G1）
19. 所有数据文件（vault/bookmarks/known_hosts）临时名唯一并 `create_new`；失败清理 `.tmp`。（G1）
20. bookmarks 损坏时应用仍能启动到恢复入口：原样备份损坏文件、空列表继续、提供 notice；不得启动即退出。（G2）
21. 重建清引用失败后的 vault 恢复失败必须返回 `recovery_incomplete` 与备份名，不得只报通用 io。（G2）

## Gate G0：开屏秘钥审计闭环

- 独立审计报告：`.superpowers/sdd/2026-11-26-release-engineering/audit-unlock-key.md`（FAIL）。
- 补充审计：`.superpowers/sdd/2026-11-26-release-engineering/audit-vault-modify-paths.md`（用户指出前一轮遗漏“修改主口令/修改路径”，补审所有 vault 写路径）。
- 修复设计：`docs/specs/2026-11-26-vault-recovery-and-passphrase-design.md`。
- 处理任务：G1（后端策略/错误/迁移/修改主口令/schema）、G2（备份并重建）、G3（开屏与设置 UI）、G4（单实例）、G5（独立复审与真实窗口）。
- Foundation/Critical 必修并复审；Important 必修或有明确绕过；Minor 可入 backlog。审计结论未闭环前不得进入 Task 7 发布；Task 2-6 可先行。

## Task 1: LICENSE 1.0 定稿与文案同步

**Files:**
- Modify: `LICENSE`
- Modify: `README.md`
- Modify: `ui/src/i18n/zh-CN.json`
- Modify: `ui/src/features/settings/SettingsDialog.tsx`（仅当关于页许可文案硬编码）
- Modify: `package.json`、`src-tauri/Cargo.toml`（如含许可证标识）

**Interfaces:**
- 输出：`LICENSE` 标题为 `TKtermial Source-Available License`，版本行 `Version 1.0 — 2026-11-26`；删除 STATUS NOTICE 草稿段；新增“官方安装包/更新包”定义与“贡献许可”条款；其余授予/限制/免责/终止条款沿用并保持语义。
- 输出：关于页许可值 `TKtermial Source-Available License 1.0`；README 许可段引用 1.0。
- 精确全文由用户确认后写入 Task 1 简报；实现者不得自行改写条款。

**Steps:**
- [ ] Step 1: 写门禁测试/检查：`rg -n "Draft 0\\.1|Draft" LICENSE README.md ui/src/i18n/zh-CN.json` 期望无匹配；`rg -n "License 1.0" LICENSE README.md ui/src/i18n/zh-CN.json` 期望匹配。
- [ ] Step 2: 先跑检查 → FAIL（仍为 Draft）。
- [ ] Step 3: 按简报写入最终 LICENSE 全文；同步 README、i18n、关于页与包元数据。
- [ ] Step 4: 重跑检查 → PASS；`pnpm --filter ui test`（术语/设置用例）PASS。
- [ ] Step 5: Commit `docs(license): finalize source-available license 1.0`

**Gate:** 用户书面确认最终条款；未确认不得提交或发布。

## Task 2: 更新后端与配置

**Files:**
- Modify: `src-tauri/Cargo.toml`
- Modify: `src-tauri/src/lib.rs`
- Create: `src-tauri/capabilities/updater.json`
- Modify: `src-tauri/tauri.conf.json`
- Modify: `ui/package.json`、`pnpm-lock.yaml`

**Interfaces:**
- 依赖：`tauri-plugin-updater = "2"`、`tauri-plugin-process = "2"`；前端 `@tauri-apps/plugin-updater`、`@tauri-apps/plugin-process`。
- `lib.rs`：`#[cfg(desktop)]` 下注册 `tauri_plugin_updater::Builder::new().build()` 与 `tauri_plugin_process::init()`。
- `capabilities/updater.json`：`windows: ["main"]`，权限 `updater:default` 与 process 重启权限（按生成 schema 的实际标识，最小集）。
- `tauri.conf.json`：
  - `bundle.targets = ["nsis"]`
  - `bundle.createUpdaterArtifacts = true`
  - `bundle.windows.nsis.installMode = "currentUser"`
  - `plugins.updater.pubkey = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDhEQUE4OTlDQ0IwNDc3MzEKUldReGR3VExuSW1xamFBOHFlU05WWEdoZ0Eva3VKcTNDMEgvZnNsTUUxbWgyYzZXM0FabE1mVloK"`
  - `plugins.updater.endpoints = ["https://github.com/tktogether/tktermial/releases/latest/download/latest.json"]`
  - `plugins.updater.windows.installMode = "passive"`
  - `plugins.updater.requireSignedVersion = true`
- `capabilities/updater.json` 增加 `platforms: ["linux","macOS","windows"]`（桌面专用，避免移动端 ACL 失败）
- 不引入运行时端点覆盖；不开放 `allowDowngrades`。

**Steps:**
- [ ] Step 1: 写失败检查：`cargo check --workspace` 前先断言 `src-tauri/capabilities/updater.json` 不存在、`tauri.conf.json` 无 `plugins.updater`、Cargo 无 updater 依赖。
- [ ] Step 2: 运行断言 → FAIL。
- [ ] Step 3: 加依赖、注册插件、写 capability、写配置；`pnpm install` 更新锁文件。
- [ ] Step 4: 验证：
  - `CARGO_TARGET_DIR=<仓库外构建目录> cargo check --workspace` PASS
  - `pnpm --filter ui build` PASS
  - `CARGO_TARGET_DIR=<仓库外构建目录> pnpm tauri build --debug --no-bundle` PASS（验证配置 schema；如因 createUpdaterArtifacts 需要签名密钥，按简报设 `TAURI_SIGNING_PRIVATE_KEY_PATH`/`_PASSWORD` 只读环境变量，不打印值）
  - `rg -n "dangerousInsecureTransportProtocol|allowDowngrades" src-tauri/tauri.conf.json` 无匹配
- [ ] Step 5: Commit `feat(app): wire updater and process plugins`

## Task 3: 更新设置与客户端封装

**Files:**
- Create: `ui/src/features/update/updateSettings.ts`
- Create: `ui/src/features/update/updateClient.ts`
- Create: `ui/src/features/update/updateStore.ts`
- Create: `ui/src/features/update/__tests__/updateSettings.test.ts`
- Create: `ui/src/features/update/__tests__/updateClient.test.ts`
- Create: `ui/src/features/update/__tests__/updateStore.test.ts`

**Interfaces:**
```ts
// updateSettings.ts
export const UPDATE_SETTINGS_STORAGE_KEY = 'tk-update-settings'
export interface UpdateSettings { autoCheck: boolean; skippedVersion: string | null }
export const DEFAULT_UPDATE_SETTINGS: UpdateSettings // { autoCheck: true, skippedVersion: null }
export function isValidSkippedVersion(value: unknown): value is string // /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/
export function parseUpdateSettings(value: unknown): UpdateSettings
export function readUpdateSettings(): UpdateSettings
export const useUpdateSettings: UseBoundStore<...> // autoCheck, skippedVersion, setAutoCheck(v), skipVersion(v), clearSkippedVersion()

// updateClient.ts
export interface UpdateInfo { version: string; notes: string | null; date: string | null }
export interface UpdateProgress { received: number; total: number | null }
export type UpdateErrorCode = 'network' | 'signature' | 'http' | 'io' | 'unknown'
export class UpdateClientError extends Error { readonly code: UpdateErrorCode }
export function classifyUpdateError(error: unknown): UpdateErrorCode
export interface PendingUpdate extends UpdateInfo {
  download(onProgress: (progress: UpdateProgress) => void): Promise<void>
  install(): Promise<void>
  close(): Promise<void>
}
export function checkForUpdate(): Promise<PendingUpdate | null>
export function relaunchApp(): Promise<void>

// updateStore.ts
export type UpdatePhase = 'idle' | 'checking' | 'available' | 'downloading' | 'installing' | 'up-to-date' | 'error'
export interface UpdateStoreState {
  phase: UpdatePhase
  info: PendingUpdate | null
  progress: UpdateProgress | null
  error: { code: UpdateErrorCode; message: string } | null
  lastCheckedAt: string | null
  manual: boolean
  promptOpen: boolean
  check(manual: boolean): Promise<void>
  downloadAndInstall(): Promise<void>
  dismiss(): void
  skip(): void
}
export const useUpdateStore: UseBoundStore<...>
```
- `check(false)`：若 `readUpdateSettings().skippedVersion === info.version` 则不打开提示（`promptOpen=false`），仍保留 `phase='available'` 供设置页显示。
- `check(true)`：忽略跳过，`promptOpen=true`。
- 自动检查失败：`promptOpen=false`；手动失败 `promptOpen=true`。
- `downloadAndInstall()`：先 `download` 累积进度，再 `install()`；安装阶段不可关闭；错误落 `phase='error'` 并保留 `info` 供重试。
- `install()` 选项按 `node_modules/@tauri-apps/plugin-updater` 类型确定：有 `restart` 选项时传 `true`；无则安装后调用 `relaunchApp()`。不得传 `allowDowngrades`。
- 退出/关闭时对未安装的 `PendingUpdate` 调用 `close()`，避免资源泄漏。

**Steps:**
- [ ] Step 1: 写失败测试（更新设置逐字段回退、坏 JSON、跳过版本；client 空结果/映射/进度累计/错误分类/close/install 选项；store 自动 vs 手动、跳过、错误静默、并发 check no-op、下载→安装顺序）。
- [ ] Step 2: `pnpm --filter ui test -- update` → FAIL。
- [ ] Step 3: 实现三个模块；所有 Tauri 插件调用集中在 updateClient，store 不直接 import 插件。
- [ ] Step 4: 测试 PASS；`pnpm --filter ui lint`、`build` PASS。
- [ ] Step 5: Commit `feat(ui): updater client and update settings`

## Task 4: 更新对话框、设置关于与启动检查

**Files:**
- Create: `ui/src/features/update/UpdateDialog.tsx`
- Create: `ui/src/features/update/UpdateAutoCheck.tsx`
- Modify: `ui/src/App.tsx`（解锁后的主界面挂载）
- Modify: `ui/src/features/settings/SettingsDialog.tsx`（关于分区）
- Modify: `ui/src/i18n/zh-CN.json`
- Modify: `ui/src/styles/components.css`
- Test: `ui/src/features/update/__tests__/updateDialog.test.tsx`
- Test: `ui/src/features/settings/__tests__/settingsDialog.test.tsx`
- Test: `ui/src/features/update/__tests__/updateAutoCheck.test.tsx`

**Interfaces:**
- `UpdateDialog`：从 `useUpdateStore` 取 `phase/info/progress/error/promptOpen`；`promptOpen=false` 或 `phase` 为 idle/checking/up-to-date 时不渲染。
- 可用态按钮：`下载并安装`、`稍后`、`跳过此版本`；下载中不显示取消且对话框不可关闭（Esc 无效）；安装中不可关闭；错误态 `重试`、`稍后`。
- 会话提示：统计 `useWorkspace.getState().tabs` 中 `status` 为 `negotiating|established` 的 pane 数，显示“当前有 N 个终端会话，安装将全部关闭”。
- 更新说明纯文本：`white-space: pre-wrap`，最多 4000 字符，超出截断并提示；不解析 HTML/Markdown。
- 关于分区新增：版本行（现状）、`启动时自动检查更新` 开关、`检查更新` 按钮、状态行（未检查/检查中/已是最新 vX/发现 vX/已跳过 vX/失败原因）、`恢复跳过提示`（当 `skippedVersion` 非空）。
- `UpdateAutoCheck`：仅在解锁后的主界面挂载；5 秒后若 `readUpdateSettings().autoCheck` 为真，调用 `useUpdateStore.getState().check(false)`；只调度一次；卸载清定时器。
- 焦点与键盘：打开聚焦首个按钮；Esc 同“稍后”；`role="dialog"` `aria-modal="true"`；按钮禁用态；无原生弹窗。

**Steps:**
- [ ] Step 1: 写失败测试（对话框各态、说明转义/截断、会话计数、跳过/稍后、安装不可关闭、关于页开关与手动检查、启动 5 秒与关闭自动检查、解锁前不检查）。
- [ ] Step 2: `pnpm --filter ui test -- update settingsDialog` → FAIL。
- [ ] Step 3: 加载 `ui-polish` 实现；沿用 overlay/按钮/开关现有语法与 tokens；补 i18n 与 CSS。
- [ ] Step 4: 测试 PASS；`lint`、`build` PASS；真实窗口深浅主题截图（`.superpowers/sdd/2026-11-26-release-engineering/task-4-shots/`）。
- [ ] Step 5: Commit `feat(ui): update prompt and about-page controls`

## Task L1: 图签印章 Logo 与品牌资产

**Files:**
- Create: `src-tauri/icons/app-icon.svg`（1024 母版）
- Generated: `src-tauri/icons/*`（`tauri icon` 输出，ICO/ICNS/PNG/Store 图标）
- Create: `docs/brand/logo.svg`（README/Release 用）
- Modify: `ui/public/favicon.svg`
- Create: `ui/src/assets/brand-mark.svg`
- Modify: `ui/src/App.tsx`（文件头品牌位）
- Modify: `ui/src/features/vault/VaultOverlay.tsx`（开屏品牌区）
- Modify: `ui/src/features/settings/SettingsDialog.tsx`（关于应用行）
- Modify: `ui/src/styles/components.css`
- Modify: `README.md`

**Interfaces / 母版几何（1024 画布，SVG 路径，无字体依赖）：**
- 背景 `#161C19` 全幅；内框矩形 x=64,y=64,w=896,h=896，stroke `#35413A` width=28。
- 四角 tick：`#C75B2E`，尺寸 72×72，线宽 24，位于内框四角内侧（左上/右上/左下/右下 L 形）。
- `TK`：`#CBD3CB`；T 顶横 x=230..470,y=300..384（厚 84），竖 x=328..412,y=300..720；K 竖 x=540..624,y=300..720，上臂 (600,510)→(780,300)、下臂 (600,510)→(780,720)，臂宽 84。所有元素直角，无圆角；16px 降采样时 TK 笔画约 1.3px，不得更细。
- 右下朱红方点：x=820,y=820,w=120,h=120，`#C75B2E`（16px 约 1.9px）。
- 16px 版允许内框/tick 视觉简化，但 TK 与方点必须可辨；不得使用 `<text>`/系统字体。
- 生成命令：`pnpm tauri icon src-tauri/icons/app-icon.svg`；不得手改生成图标。
- favicon 使用同一母版的 64 画布简化版；`ui/src/assets/brand-mark.svg` 用于应用内 18/24px。
- README 顶部 `<img src="docs/brand/logo.svg" width="72" alt="TKtermial">`，不替代标题文字；Release 说明使用仓库内 logo 链接（Task 5 写入）。
- 应用内品牌位：文件头 `TKTERMINAL` 左侧 18px、关于“应用”行 24px、开屏 `VaultOverlay` 品牌区 28px；`aria-hidden="true"`，不改变标题语义；不新增点击动作。

**Steps:**
- [ ] Step 1: 写失败检查：`test -f src-tauri/icons/app-icon.svg`、`grep -n "brand-mark" ui/src/App.tsx`、`grep -n "docs/brand/logo.svg" README.md` 当前 FAIL。
- [ ] Step 2: 运行 → FAIL。
- [ ] Step 3: 创建母版/logo/favicon/brand-mark；运行 `pnpm tauri icon`；改 App/Settings/CSS/README。
- [ ] Step 4: 验证 `pnpm --filter ui test`、`lint`、`build` PASS；`file src-tauri/icons/icon.ico`/`icon.icns`/`icon.png` 存在；16/32px 截图可辨；深浅主题关于页与文件头截图。
- [ ] Step 5: Commit `feat(brand): stamp logo, app icons and in-app mark`

## Task 5: CI 与发布工作流、版本门禁、发布文档

**Files:**
- Create: `.github/workflows/ci.yml`
- Create: `.github/workflows/release.yml`
- Create: `scripts/check-release-version.mjs`
- Create: `docs/releases/v0.1.0.md`
- Create: `docs/ops/release-runbook.md`
- Modify: `README.md`

**Interfaces:**
- `scripts/check-release-version.mjs <tag>`：读取 `src-tauri/tauri.conf.json`、`package.json`、`src-tauri/Cargo.toml`；全部等于 `tag` 去掉前导 `v` 时退出 0，否则打印差异并退出 1。
- `ci.yml`：`push` main 与 `pull_request`；windows-latest；pnpm 10.22 + Node 24 + Rust stable（rustfmt/clippy）；`pnpm install --frozen-lockfile`；UI lint/test/build；`cargo fmt --all -- --check`；`cargo clippy --workspace --all-targets -- -D warnings`；`cargo test --workspace`。
- `release.yml`：`push` 标签 `v*` 与 `workflow_dispatch`（输入 `tag`、`dry_run`）；`permissions: contents: write`；先版本/说明/Secrets 门禁与测试，再 `tauri-apps/tauri-action@v1`（`releaseDraft: true`、`updaterJsonPreferNsis: true`）；生成 `SHA256SUMS` 上传；用 `docs/releases/<tag>.md` 更新草稿说明。`dry_run` 只构建并上传 workflow artifact，不创建 Release。
- `docs/releases/v0.1.0.md`：中文；变更摘要、安装、已知限制（未做 Authenticode/SmartScreen、许可证、更新会关闭会话）、校验和位置；不得含秘密。
- `docs/ops/release-runbook.md`：密钥生成/备份/Secrets、标签发布、草稿验收、回滚（删除 Release/标签、重发）、私钥丢失处置；不含私钥与口令。

**Steps:**
- [ ] Step 1: 写版本脚本与失败用例：`node scripts/check-release-version.mjs v0.1.0` PASS；`v0.1.1` FAIL；`v0.1.0-rc.1` FAIL（版本不一致）。
- [ ] Step 2: 先运行 → FAIL（脚本不存在）。
- [ ] Step 3: 实现脚本、两个工作流与三份文档；README 增加安装/更新/构建入口。
- [ ] Step 4: 脚本用例 PASS；YAML 由 GitHub 校验（首次 push 后 `gh run list` 证据）；`cargo fmt/clippy/test` 本地 PASS。
- [ ] Step 5: Commit `ci(release): add windows ci and signed release workflow`

## Task 6: CSP 与发布加固

**Files:**
- Modify: `src-tauri/tauri.conf.json`
- Modify: `Cargo.toml`（`[profile.release] strip = true`）
- Modify: `src-tauri/src/lib.rs`（仅在需要按 CSP 调整初始化时）

**Interfaces:**
- `app.security.csp`：`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src ipc: http://ipc.localhost; object-src 'none'; base-uri 'self'; form-action 'self'`
- `app.security.devCsp`：同上并放行 `http://localhost:5173 ws://localhost:5173`。
- 不启用 `dangerousDisableAssetCspModification`；不开放 devtools；不启用 `withGlobalTauri`。
- 不修改权限白名单之外的能力。

**Steps:**
- [ ] Step 1: 记录基线：无 CSP 时 `pnpm --filter ui build` PASS；记录终端/文件栏/设置截图。
- [ ] Step 2: 写 CSP 后构建；若 CSP 阻断资源，只允许增加 `style-src 'unsafe-inline'`、`img-src data:`、`font-src data:` 这类必要项，禁止 `unsafe-eval` 与远端脚本。
- [ ] Step 3: 实现代理只跑 `CARGO_TARGET_DIR=<仓库外构建目录> cargo check --workspace` 与 `pnpm --filter ui build`；带签名的调试 NSIS 由控制器在提交后构建（密钥不进入实现代理环境）。
- [ ] Step 4: 控制器用临时 `APPDATA` 启动安装后的应用，逐屏验证终端输入/输出、WebGL 渲染、主题切换、文件栏、设置、更新对话框；截图证据；控制台无 CSP 阻断错误。
- [ ] Step 5: Commit `chore(release): csp and release profile hardening`

## Task G1: 凭证库安全后端与修改主口令

**前置：** G4（单实例 + 唯一临时名）先完成，避免多进程同名 `.tmp` 与并发写；G1 仍负责 `write_atomic` 唯一临时名与 `create_new`。

**Files:**
- Modify: `core/src/credentials.rs`
- Modify: `src-tauri/src/commands.rs`
- Modify: `src-tauri/src/lib.rs`（注册新命令）
- Test: `core/tests/credentials.rs`、`src-tauri/src/commands.rs` 的 vault 测试模块

**Interfaces:**
- `core::credentials`：master 改为内部可变容器（`Mutex<SecretString>`），`save()` 与 `change_master` 串行；`CredentialStore::change_master(&self, new: &str) -> Result<(), CredError>` 设置新 master 后 `save()`，失败恢复旧 master。**当前口令验证在命令层**：用 current 对磁盘 `vault.json` 做 age 解密（真实 KDF），不得只比较内存字符串；不得要求 `&mut self`（store 被 `Arc` 共享）。
- `VaultDoc` 与命令层 `VaultFileDoc` 增加 `schema_version: u32`（serde default 1）；保存写 1；读到 >1 → `CredError::Corrupt`（message 含 `unsupported vault version`）；旧文档缺字段兼容。
- `AppState` 新增/修改：
  - `fn validate_new_master(password: &str) -> Result<(), AppError>`：`chars().count()` 12–1024，空/短/超长 → `AppError::Store("weak passphrase")`（错误码映射 `weak_passphrase`）。
  - `vault_create`：创建前校验策略；"already exists" 错误不含路径。
  - `vault_unlock`：删除自动 `cleanup_orphan_host_bindings` 调用；不再自动删除任何凭证。
  - `vault_migrate_legacy(new_password)`：仅空口令可解且载荷为本库文档时，校验策略后重加密并原子写；未确认前不修改磁盘；迁移后用已解密文档直接构造 store，避免“写成功但重开失败”的部分成功状态。
  - `vault_change_master(current_password, new_password)`：槽位必须 Unlocked；校验策略、新≠旧；用 current 对磁盘 `vault.json` 做 age 解密验证（不得只比内存）；连续 5 次失败后 60 秒拒绝；成功后更新内存 master并写审计日志。
- 命令层 `VaultError { code, message }`（serde camelCase）与 `VaultErrorCode`（snake_case）：`bad_passphrase`/`weak_passphrase`/`corrupt`/`io`/`already_exists`/`legacy_migration_required`/`invalid_state`/`internal`；`vault_unlock/create/migrate_legacy/change_master` 返回 `Result<(), VaultError>`，`vault_status` 不变。
- `write_atomic`（core 与 commands 两份）使用含进程/随机标识的唯一临时名 + `create_new`；失败清理 `.tmp`；错误文案不含完整路径（MP-02 多实例同名 tmp 必须消除）。
- `vault_update` 保存失败改为完整文档快照恢复（含空白 PEM/密钥口令），恢复失败 fail closed，不得忽略二次错误。
- 修改主口令记录结构化日志（成功/当前口令错误/策略拒绝/IO），不含口令/路径。

**Steps:**
- [ ] Step 1: 失败测试：`vault_create("")`/短串/1025 字符 → 弱口令；直接 `AppState::vault_create("")` 拒绝；`vault_change_master` 当前口令错误/新口令弱/新=旧/成功（旧口令失效、新口令可开）；`vault_unlock` 后孤儿 host-owned 仍在；旧库 unlock 返回 `legacy_migration_required` 且文件字节不变；迁移弱口令拒绝、成功后新口令可开；schema_version 缺失=1、写 1、读 2 拒绝。
- [ ] Step 2: 运行定向测试 → FAIL（新命令/字段未定义）。
- [ ] Step 3: 实现上述接口与错误映射；保持既有凭证增删改、host-owned、引用清理语义不变。
- [ ] Step 4: `CARGO_TARGET_DIR=<仓库外构建目录> cargo test -p tktermial --lib`、`cargo test -p core --test credentials`、`cargo clippy --workspace --all-targets -- -D warnings` PASS。
- [ ] Step 5: Commit `feat(core,app): vault passphrase policy, explicit migration and master rotation`

## Task G2: 备份并重建凭证库

**Files:**
- Modify: `src-tauri/src/commands.rs`
- Modify: `src-tauri/src/lib.rs`
- Test: `src-tauri/src/commands.rs` vault 测试模块

**Interfaces:**
- `pub struct VaultRebuildResult { pub backup_vault_file: Option<String>, pub backup_bookmarks_file: Option<String>, pub cleared_bookmarks: usize }`（只返回文件名，不返回完整路径）。
- `AppState::vault_rebuild(new_password) -> Result<VaultRebuildResult, AppError>`：
  1. 校验策略；槽位必须 Locked（已解锁/缺失 → `invalid_state`）；
  2. 读取并校验 `bookmarks.json`；缺失则跳过引用清理；损坏则中止且不写任何文件；
  3. 复制 `vault.json` → `vault.json.bak-<YYYYMMDD-HHMMSS>`；失败中止且文件不变；
  4. 复制 `bookmarks.json` → `bookmarks.json.bak-<timestamp>`（存在时）；
  5. 用新口令写空凭证库（原子写）；失败则旧库仍在并中止；
  6. 一次原子写清空全部书签 `credential_id`（`BookmarkStore` 新增 `clear_all_credential_references`，失败恢复内存）；失败则从 vault 备份恢复旧库并中止；
  7. 成功后槽位 Unlocked、装配服务、返回备份文件名/路径与解除引用数；UI 提供“在资源管理器中显示备份”和“删除备份（二次确认）”；备份不得自动清理。
- 命令 `vault_rebuild` 返回 `Result<VaultRebuildResult, VaultError>`；新增 `vault_list_backups`（只列匹配前缀的普通文件，mtime 降序）与 `vault_delete_backup(name)`（拒绝穿越/子目录/链接，删除需 UI 确认）。
- 不删除主机/分组/known_hosts/传输历史；不自动清理旧备份。

**Steps:**
- [ ] Step 1: 失败测试：成功重建后旧备份存在、新口令可开、旧口令不可开、全部书签 credential_id=None、bookmarks 备份存在；已解锁/缺失/弱口令拒绝；书签损坏中止且 vault/bookmarks 字节不变；写新库失败回滚（用测试注入或只读路径复现）。
- [ ] Step 2: 运行 → FAIL。
- [ ] Step 3: 实现备份/清理/回滚；固定锁序 gate → vault；日志只记文件名与数量，不记口令/路径。
- [ ] Step 4: 定向测试 + `cargo clippy` PASS。
- [ ] Step 5: Commit `feat(app): backup-and-rebuild vault recovery`

## Task G3: 解锁页恢复、修改主口令 UI 与可访问性

**Files:**
- Modify: `ui/src/features/vault/VaultOverlay.tsx`
- Modify: `ui/src/features/vault/vault.ts`
- Modify: `ui/src/App.tsx`（loading/探测失败重试、覆盖层入口）
- Modify: `ui/src/features/settings/SettingsDialog.tsx`（安全/凭证库分区与修改主口令入口）
- Modify: `ui/src/i18n/zh-CN.json`
- Modify: `ui/src/styles/components.css`
- Test: `ui/src/features/vault/__tests__/vaultOverlay.test.tsx`（新增）、`vault.test.tsx`、`settingsDialog.test.tsx`、App 级测试

**Interfaces:**
- `vault.ts` 新增 `VaultErrorCode`、`parseVaultError`、`migrateLegacyVault`、`rebuildVault`、`changeMasterPassphrase`；错误对象解析兼容旧字符串。
- `VaultOverlay` 视图：create / unlock / migrate / rebuild / change-master（change-master 也可独立对话框）；错误按 code 本地化；除 bad_passphrase 外保留输入；IME 组合态 Enter 不提交；密码/确认字段 aria-invalid/describedby；busy 文案与 aria-busy；覆盖层提供最小化/关闭与拖动区。
- 创建页固定提示“至少 12 个字符；口令丢失无法找回，只能备份并重建”；重建页必选确认复选框；迁移页说明旧库与新口令。
- 设置页“安全”分区：修改主口令入口（可见按钮）；对话框字段当前/新/确认，成功后提示“主口令已修改，下次请使用新口令”。
- App：`vault_status` 失败显示错误与“重新检查”，不再静默当作 locked；loading 显示“正在读取凭证库…”；覆盖层仅在 missing/locked 渲染。
- 文案术语：凭证库、主口令；禁用“秘钥/密码/书签”。

**Steps:**
- [ ] Step 1: 失败测试：创建弱口令/不一致、错误口令重试、corrupt/io 分类与重建入口、legacy 迁移确认、重建复选框必选、修改主口令失败/成功、IME 组合态、退出按钮存在、loading/状态探测失败重试。
- [ ] Step 2: 运行 `pnpm --filter ui test -- vault settingsDialog` → FAIL。
- [ ] Step 3: 加载 `ui-polish` 实现；沿用 overlay/ConfirmDialog/开关语法与 tokens；无原生弹窗；深浅主题截图。
- [ ] Step 4: UI 测试、lint、build PASS；真实窗口验证退出/拖动/IME/焦点（或由 G5 验收）。
- [ ] Step 5: Commit `feat(ui): vault recovery, master rotation and unlock accessibility`

## Task G4: 单实例插件

**Files:**
- Modify: `src-tauri/Cargo.toml`（桌面条件依赖）
- Modify: `src-tauri/src/lib.rs`
- Modify: `Cargo.lock`

**Interfaces:**
- `tauri-plugin-single-instance = "2"` 仅桌面依赖；在 builder 注册为**第一个**插件；回调中显示并聚焦 `main` 窗口；其余插件顺序不变。
- 不新增前端权限。

**Steps:**
- [ ] Step 1: 失败检查：`rg -n "single-instance" src-tauri/Cargo.toml src-tauri/src/lib.rs` 无匹配。
- [ ] Step 2: 运行 → FAIL。
- [ ] Step 3: 添加依赖与注册；`Cargo.lock` 提交。
- [ ] Step 4: `cargo check --workspace`、`pnpm tauri build --debug --no-bundle` PASS；G5 真实第二实例验证。
- [ ] Step 5: Commit `feat(app): enforce single instance`

## Task G5: Gate G0 独立复审与真实窗口闭环

**Files:**
- 证据：`.superpowers/sdd/2026-11-26-release-engineering/g0-review/`（截图、命令输出）
- 更新：`docs/ops/foundation.md`（本轮 row）、ledger

**Steps:**
- [ ] Step 1: 派发 fresh 独立复审代理（非原审计代理、非控制器），附地基门禁块；覆盖 UK-01..UK-12、补充审计 MP 项、空/短口令、迁移、重建、修改主口令、解锁不删孤儿、schema_version、单实例。
- [ ] Step 2: 真实窗口（临时 APPDATA）：创建/解锁/错误口令/损坏文件/迁移/重建/修改主口令/第二实例聚焦/Alt+F4/IME/退出按钮/拖动；深浅主题截图。
- [ ] Step 3: 运行 `cargo test --workspace`、`cargo clippy --workspace --all-targets -- -D warnings`、UI 全量测试；证据写入 G0 review。
- [ ] Step 4: 复审结论 PASS 后才允许 Task 7；FAIL/BLOCKED 则回到对应 Task 修复。

## Task 7: 仓库、密钥、Secrets 与首个 Release（控制器执行）

**Files:**
- 仓库设置（非文件）：`tktogether/tktermial` 公开仓库、描述、topics。
- Secrets：`TAURI_SIGNING_PRIVATE_KEY`、`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。
- 标签：`v0.1.0`。

**Interfaces:**
- 前置：Gate G0 闭环、Task 1 用户确认、Task 2-6 完成并通过评审、CI（main）绿。
- 推送顺序：提交全部文档与代码 → 建仓并 push main → 设置 Secrets（从 `D:\dev-env\secrets\` 读取，不打印）→ 推送 `v0.1.0` 标签 → 等待草稿 Release。
- Release 证据：工作流 run id、Release URL、资产列表（setup.exe、nsis.zip、sig、latest.json、SHA256SUMS）、`latest.json` 内容摘要（版本/平台/签名存在）。
- 不将草稿直接发布；发布由 Task 8 验收后执行。

**Steps:**
- [ ] Step 1: 提交工作树与计划/设计/许可；`git status` 干净。
- [ ] Step 2: `gh repo create tktogether/tktermial --public --source=. --remote=origin --push`；确认默认分支 main。
- [ ] Step 3: `gh secret set` 两条（值从文件读取，不 echo）；`gh secret list` 只显示名称。
- [ ] Step 4: `git tag v0.1.0 && git push origin v0.1.0`；`gh run watch`；失败则修复重跑，不得手改产物。
- [ ] Step 5: 校验草稿资产与 `latest.json`；记录到 ledger；等待 Task 8。

## Task 8: 实机验收与更新演练

**Files:**
- Create: `docs/plans/2026-11-26-release-acceptance.md`
- 证据：`.superpowers/sdd/2026-11-26-release-engineering/acceptance/`（截图、命令输出；不含秘密）

**Interfaces:**
- 独立验收代理（fresh、只读代码评审 + 可执行安装）；使用临时 `APPDATA`；测试 vault 口令为一次性测试值，不写入报告。
- 用例：
  1. 安装 v0.1.0 草稿产物 → 启动 → 创建测试 vault → 主界面可用；版本显示 0.1.0。
  2. 临时 v0.1.1：仅版本号变更 → CI 草稿 → 发布为最新正式版（v0.1.0 保持草稿，避免提前公开）。
  3. 启动检查/跳过：自动检查提示 0.1.1；跳过此版本后重启不再自动提示，手动检查仍显示；恢复跳过后再次提示。
  4. 签名拒绝：把临时 v0.1.1 的 `latest.json` 签名改为错误值 → 下载后拒绝安装，版本仍 0.1.0，数据完整。
  5. 成功更新：恢复正确签名 → 安装 → 版本 0.1.1，vault 可解锁，主机/known_hosts 保留；安装前出现会话中断提示。
  6. 删除临时 v0.1.1 Release 与标签；版本改回 0.1.0；重装 v0.1.0。
  7. 发布 v0.1.0 草稿为最新正式版；手动检查 → 已是最新；自动检查开关关闭/打开行为正确。
  8. 断网/错误代理 → 手动检查错误可重试，应用不崩溃；启动检查静默。
  9. 卸载（不勾选“删除应用数据”）→ 重装 0.1.0 → 数据保留。
- 报告含 Foundation gate 五项 verdict、失败分支证据、清理记录；不得用“大部分通过”。

**Steps:**
- [ ] Step 1: 派发独立验收代理（附地基门禁块原文）。
- [ ] Step 2: 执行 1-5（安装、临时 v0.1.1、跳过/自动检查、签名拒绝、成功更新）。
- [ ] Step 3: 执行 6-7（删除临时版本、恢复 0.1.0、发布 v0.1.0、手动检查已是最新）。
- [ ] Step 4: 执行 8-9（离线/自动开关、卸载重装保留数据）。
- [ ] Step 5: 报告 PASS/FAIL/BLOCKED；清理临时 APPDATA、安装目录、进程；提交报告。

## Task 9: 终审与收尾

**Files:**
- Modify: `docs/ops/foundation.md`
- Modify: `.superpowers/sdd/2026-11-26-release-engineering/progress.md`（本地）
- Modify: `README.md`（如发布信息需更新）

**Steps:**
- [ ] Step 1: 全分支终审代理（独立）检查跨任务缝隙、安全、密钥未入库、Release 状态。
- [ ] Step 2: `git grep -n` 检查私钥/口令/真实主机/会话 ID 未入库；`git log` 无敏感信息。
- [ ] Step 3: 更新 foundation 表（安装/更新/恢复 verdict）、ledger、记忆与 todo。
- [ ] Step 4: 清理测试安装目录、临时 APPDATA、构建进程；记录 release URL 与 run id。
- [ ] Step 5: 提交收尾文档；报告最终状态。

## 输出与门禁

- 每个实现任务：独立实现代理 + 独立评审 + 修复轮；UI 任务加载 `ui-polish`；评审附地基门禁块。
- Task 7 前：Gate G0 无未闭环 Foundation/Critical；Task 1 经用户确认；CI main 绿。
- Task 8 前：草稿 Release 资产齐全且 `latest.json` 签名可校验。
- 发布前：验收 PASS、无 open Critical/Foundation、报告与 ledger 一致、秘密未入库。
- 任一项不满足 → BLOCKED/FAIL，不发布。
