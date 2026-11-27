# 自动更新与发布工程设计

- 日期：2026-11-26
- 状态：待用户确认
- 决策人：用户（仓库可见性、更新策略、版式、机制与 CI 选型已确认）
- 关联：`docs/ops/client-security-checklist.md`、`docs/ops/foundation.md`、`docs/plans/2026-11-24-m2d-absorb-release.md`、`docs/design/design-spec.md`

## 1. 目标

在不牺牲秘密安全与可恢复性的前提下，交付：

1. 可用的自动更新：启动检查、用户确认后下载安装、签名校验、失败保留旧版本。
2. 自动化构建：GitHub Actions 从标签构建 Windows NSIS 安装包、签名、生成 `latest.json` 与校验和，并创建 Release。
3. 首个可用 GitHub Release：`v0.1.0`，公开仓库 `tktogether/tktermial`。

## 2. 已确认决策

| 项 | 决定 |
|---|---|
| 仓库 | 新建公开仓库 `tktogether/tktermial`；源码公开可审计，禁止二次分发以 LICENSE 为准 |
| 更新策略 | 启动后台检查 + 发现新版本提示确认；用户可稍后、跳过此版本；设置内可关闭自动检查并手动检查 |
| 版本 | `v0.1.0` 正式发布，安装包 + 更新签名 + `latest.json` |
| 更新机制 | Tauri 官方 updater + GitHub Releases（方案 A） |
| 构建 | GitHub Actions `windows-latest` + `tauri-action`（方案 A） |
| 代码签名 | 本轮不做 Authenticode；发布说明写明 SmartScreen 提示；后续有证书再接 CI |
| 许可 | 先完成 LICENSE 定稿（1.0）并经用户确认，再发布 v0.1.0；不得以 Draft 0.1 状态发布 |

## 3. 方案与取舍

### 3.1 自动更新

- **采用 A：Tauri updater + GitHub Releases**。官方插件负责检查、下载、签名验证与安装；`latest.json` 由 `tauri-action` 从签名产物生成，托管在最新正式 Release。签名验证不可关闭，失败拒绝安装。
- 不采用 B（自研 GitHub API + 浏览器下载）：无应用内校验与安装闭环，失败不可恢复，容易被伪造。
- 不采用 C（winget/Scoop）：需要额外仓库与审核，与本项目交付方式不符。

### 3.2 自动化构建

- **采用 A：GitHub Actions + `tauri-action`**。标签触发，先跑测试门禁，再构建、签名、创建 Release；公开仓库 Actions 免费。
- 不采用 B（本地脚本 + 手动上传）：不可复现，无法满足“自动化构建”。
- 不采用 C（自托管 runner）：需要常开 Windows 机器与维护成本。

## 4. 自动更新设计

### 4.1 组件与依赖

- Rust：`tauri-plugin-updater`、`tauri-plugin-process`（安装后重启）。
- 前端：`@tauri-apps/plugin-updater`、`@tauri-apps/plugin-process`。
- 权限：capabilities 仅对 `main` 窗口开放 `updater:default` 与 process 插件的最小重启权限；`sftp-popout` 不开放更新权限。
- 更新检查在 Rust 插件内发起 HTTPS 请求，不受 WebView CSP 限制；前端只接收版本信息、进度事件与错误码。

### 4.2 配置

`src-tauri/tauri.conf.json`：

- `bundle.targets = ["nsis"]`：只产出 NSIS，避免 MSI 与 NSIS 双签名造成 `latest.json` 平台条目歧义。
- `bundle.createUpdaterArtifacts = true`：生成 `.nsis.zip` 更新包与 `.sig`。
- `plugins.updater.endpoints = ["https://github.com/tktogether/tktermial/releases/latest/download/latest.json"]`。
- `plugins.updater.pubkey = <生成后填入>`：只提交公钥，禁止占位值进入正式构建。
- `plugins.updater.windows.installMode = "passive"`：应用内已完成确认与下载进度，安装阶段显示系统进度条，不再要求二次交互。
- `plugins.updater.requireSignedVersion = true`：签名 trusted comment 必须绑定应用版本，拒绝“高版本清单 + 旧签名包”的降级/替换；Task 5 构建后检查 `.sig` 含 `0.1.0`。
- `capabilities/updater.json` 声明 `platforms: ["linux","macOS","windows"]`，避免桌面专用插件让 Android/iOS ACL 校验失败。
- `bundle.windows.nsis.installMode = "currentUser"`：按用户安装，更新不需要管理员提权。
- 卸载数据保留：Tauri 2.12 的 NSIS 配置无 `deleteAppDataOnUninstall` 字段；由卸载器“删除应用数据”复选框控制，默认不勾选，验收验证默认卸载保留凭证库、主机与 known_hosts。

### 4.3 检查时机

- 应用主界面可用且凭证库已解锁后 5 秒，检查一次；同一进程只自动检查一次，不循环、不重试。
- 若上次用户选择“跳过此版本”，自动检查静默抑制该版本的弹窗；手动检查仍显示。
- 设置 → 关于提供“检查更新”按钮；手动检查不受跳过限制。
- 网络失败、离线、代理错误在启动检查中静默，不弹错误、不阻塞使用；设置页显示最近一次检查结果（成功/失败/时间）。

### 4.4 交互与状态

新增应用内更新对话框（复用 `OverlayBackdrop`，禁止原生弹窗），状态：

| 状态 | 界面 | 动作 |
|---|---|---|
| checking | 按钮转“检查中…”；手动检查时显示 | 禁止重复提交 |
| up-to-date | “当前已是最新版本 vX” | 关闭 |
| available | 版本号、发布日期、更新说明（纯文本、限长、保留换行）、当前会话数量提示 | 下载并安装 / 稍后 / 跳过此版本 |
| downloading | 进度条、已下载/总大小；插件不支持中断下载，不提供“取消”，对话框不可关闭 | 只能退出应用中止；旧版本不受影响 |
| installing | “正在安装，应用即将退出” | 不可取消 |
| error | 失败原因摘要（网络/签名/磁盘/安装） | 重试 / 稍后 |

- 安装提醒固定包含：“安装将关闭当前所有终端会话，未保存的终端输出不会保留。”
- 更新说明只按纯文本渲染，不注入 HTML；不显示远端图片或链接。
- 消息类型、按钮与焦点顺序按 `docs/ops/ux-review-checklist.md` 五态规则；Esc 在可关闭状态关闭，下载/安装中不可关闭。
- 设置 → 关于新增：当前版本、自动检查开关（默认开）、检查更新按钮、最近检查状态、当前更新通道仅“正式版”。

### 4.5 设置持久化

新增键 `tk-update-settings`：

```json
{ "autoCheck": true, "skippedVersion": "0.1.1" }
```

- 逐字段校验：`autoCheck` 非布尔回退 `true`；`skippedVersion` 非字符串/空串/非法 SemVer 回退 `null`。
- 坏 JSON 整体回退默认；写盘失败静默但内存生效；不写入 `tk-settings` 大对象。

### 4.6 失败与恢复

| 失败 | 行为 | 恢复入口 |
|---|---|---|
| 网络/DNS/TLS/404 | 不安装，保留当前版本 | 稍后重试；手动检查 |
| `latest.json` 格式错误 | 不安装 | 等待修复清单；手动检查 |
| 签名验证失败 | 拒绝安装并记录错误码 | 重新发布正确签名产物；用户手动下载安装包 |
| 下载中断/磁盘满 | 丢弃临时包，保留旧版本 | 重试；清理磁盘 |
| 安装器失败 | 应用不退出或退出后旧版本仍在 | 重新安装当前版本安装包 |
| 新版本无法启动 | 不提供自动降级 | 从 Releases 下载上一版本安装包覆盖安装；数据保留 |

- 不支持自动降级；不使用 `version_comparator` 放宽比较。
- 更新失败不得删除或改写凭证库、书签、known_hosts、传输历史。
- 错误与日志不包含主口令、私钥、令牌；仅记录版本号、错误类别与阶段。

### 4.7 签名密钥与保管

- 使用 Tauri `signer generate` 生成 minisign 密钥对；私钥带口令。
- 公钥提交到 `tauri.conf.json`；私钥与口令只存：
  1. GitHub Actions Secrets：`TAURI_SIGNING_PRIVATE_KEY`、`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`；
  2. 仓库外离线备份（本机加密目录与用户自持的密码管理器/离线介质，路径不纳入版本库）。
- 私钥丢失后无法向已安装用户发布更新，只能让用户手动重装；密钥轮换需要新版本内置新公钥，旧客户端无法自动迁移。发布运行手册必须写明。
- 构建日志不得打印私钥内容；CI 步骤只检查 Secrets 是否存在。

## 5. 自动化构建与发布设计

### 5.1 工作流

新增 `.github/workflows/ci.yml`：

- 触发：`push` 到 `main`、`pull_request`。
- 步骤：checkout → pnpm 10 + Node 24 → Rust stable + rust-cache → `pnpm install --frozen-lockfile` → `pnpm --filter ui lint` → `pnpm --filter ui test` → `pnpm --filter ui build` → `cargo fmt --all -- --check` → `cargo clippy --workspace --all-targets -- -D warnings` → `cargo test --workspace`。
- 并发取消旧运行；不使用 Secrets。

新增 `.github/workflows/release.yml`：

- 触发：`push` 标签 `v*`；`workflow_dispatch` 指定已有标签。
- 权限：`contents: write`；`TAURI_SIGNING_PRIVATE_KEY` / `_PASSWORD` 来自 Secrets。
- 门禁：版本一致性检查（`tauri.conf.json`、根 `package.json`、`src-tauri/Cargo.toml` 与应用版本一致，标签为 `v<version>`）；`docs/releases/<tag>.md` 必须存在；Secrets 必须存在。
- 构建：`tauri-apps/tauri-action@v1`，`releaseDraft: true`，`updaterJsonPreferNsis: true`；上传 NSIS 安装包、`.nsis.zip`、`.sig`、`latest.json`。
- 后处理：生成 `SHA256SUMS` 并上传；用 `docs/releases/<tag>.md` 更新 Release 说明。
- 发布：验收通过后由维护者将草稿发布；`releases/latest` 只指向正式发布版本。

### 5.2 版本与标签规则

- 版本单一来源：`src-tauri/tauri.conf.json` 的 `version`；根 `package.json` 与 `src-tauri/Cargo.toml` 必须一致，不一致 CI 失败。
- 标签固定 `v<version>`；标签与版本不一致直接失败，不构建。
- 补丁版本递增用于修复；预发布版本本轮不启用，避免 `latest` 语义混淆。

### 5.3 Release 内容

- `tktermial_<version>_x64-setup.exe`：NSIS 安装包（用户下载）。
- `tktermial_<version>_x64-setup.nsis.zip` 与 `.sig`：更新器使用。
- `latest.json`：更新清单。
- `SHA256SUMS`：安装包与更新包校验和。
- Release 说明：中文，含变更、已知限制（未做 Authenticode、首次安装可能出现 SmartScreen 提示）、许可摘要、校验和。
- LICENSE 先定稿为 1.0 并经用户确认后提交；发布说明引用最终许可，不得再出现 Draft 0.1。

### 5.4 发布加固

- CSP 定稿：`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src ipc: http://ipc.localhost; object-src 'none'; base-uri 'self'; form-action 'self'`；开发模式用 `devCsp` 放行 Vite HMR。终端、WebGL、主题、文件栏、设置逐屏回归。
- Release profile `strip = true`；日志插件仅 debug 初始化（现状保持）。
- 不开放 devtools、不启用 `withGlobalTauri`。
- 安装/卸载不删除应用数据；升级后首次启动必须能解锁凭证库并读取既有主机。

### 5.5 维护流程

1. 更新版本号与 `docs/releases/<tag>.md`，提交。
2. 推送标签 `v<version>`，等待 Release 工作流完成。
3. 下载草稿产物，在本机安装并验证基础安装/解锁；同时用临时 v0.1.1 测试版本完成自动提示、跳过、签名拒绝与升级演练。v0.1.0 在演练期间保持草稿，避免提前公开。
4. 删除临时 Release/标签，版本改回 0.1.0；重新安装 v0.1.0 后，将 v0.1.0 草稿发布为最新正式版，验证手动检查“已是最新”与离线分支。
5. 任一验收失败：删除 Release 与标签，修复后重发；已发布版本不得静默替换用户安装。

## 6. 验收判据

- CI 与 Release 工作流全绿；门禁失败时不得产出 Release。
- Release 含安装包、更新包、`.sig`、`latest.json`、`SHA256SUMS`；`latest.json` 的 URL 与签名可被安装版校验。
- 安装、启动、解锁、主机连接、文件管理主流程可用；卸载后重装数据保留。
- 设置 → 关于显示正确版本；手动检查在最新版本时显示“已是最新”；离线时显示可重试错误。
- 启动检查在有新版本时弹出提示；跳过版本后不再自动提示，手动检查仍提示。
- 签名验证失败场景拒绝安装并保留旧版本（本地端点 + 错误签名验证）。
- 更新安装会先提示会话中断；安装后版本号变化，凭证库与主机数据完整。
- 更新失败、取消、磁盘不足均有可执行恢复路径。
- Foundation gate 逐项 verdict；开屏秘钥审计无未闭环 Critical/Foundation。
- 报告不含秘密、真实主机与密钥内容。

## 7. 非目标

- Android 自动更新与发布（Phase 4/5 另立）。
- 预发布/Beta 通道、差分更新、静默强制更新、自动降级。
- Authenticode 代码签名、公证、企业分发。
- 自建更新服务器、私有仓库鉴权分发。
- LICENSE 正文定稿与商业条款变更。

## 8. 风险与限制

1. 更新签名私钥是单点：丢失即无法向旧客户端发更新；必须离线备份，发布手册写明。
2. 未做 Authenticode：首次安装有 SmartScreen 提示；发布说明如实说明。
3. GitHub 可用性与网络环境决定更新检查成功率；失败不阻塞使用。
4. 首个版本没有更旧版本可升级；真实升级验收需发布临时 v0.1.1 测试版本（同一签名密钥），验收后删除该 Release 与标签并把版本改回 0.1.0，正式交付仍为 v0.1.0。
5. 更新安装会退出应用并终止终端会话，属于产品限制，必须在确认框明示。
6. updater 前端 API 不提供下载中断；下载阶段只能通过退出应用中止，UI 不显示无效的“取消”。

## 9. 任务切片（供计划阶段）

| 切片 | 内容 | 门禁 |
|---|---|---|
| R0 | 开屏秘钥审计闭环（独立审计发现） | 无未闭环 Critical/Foundation |
| R0.5 | LICENSE 1.0 定稿（用户确认条款）与版本/README/关于页同步 | 用户书面确认；无 Draft 引用 |
| R1 | 更新后端：插件、配置、公钥、capabilities | Rust 测试、clippy |
| R2 | 更新 UI：设置关于、对话框、启动检查、持久化、i18n、测试 | ui-polish；五态/键盘/主题 |
| R3 | CI 与 Release 工作流、版本门禁、发布说明模板、运行手册 | 工作流在真实标签运行成功 |
| R4 | CSP 与发布加固、README/许可说明 | 真实窗口逐屏回归 |
| R5 | 建仓、推送、密钥与 Secrets、发布 v0.1.0 | 仓库与 Release 证据 |
| R6 | 实机验收：安装、解锁、离线、签名拒绝、测试升级、卸载保留数据 | 验收报告 PASS/BLOCKED |

## 10. 决策记录

- 2026-11-26：用户确认公开仓库、启动检查+提示确认、v0.1.0、方案 A/A；Authenticode 本轮不做（待证书后补）。
- 2026-11-26：用户确认 LICENSE 1.0 按 `docs/specs/2026-11-26-license-1.0-draft.md` 定稿；发布前替换仓库 LICENSE 并同步关于页/README/Cargo 元数据，不得再出现 Draft 0.1。
