# 文件管理 F1：当前会话大窗口实施计划

## Goal

在不改变嵌入式文件栏宽度与 50/50 分栏的前提下，为当前会话提供单实例独立系统窗口，支持双栏文件浏览、传输与当前主机队列视图；关闭后主窗口状态不受影响。

## Architecture

- **队列视图过滤（Task 1）**：`TransferQueue` 增加 `hostId`/`sessionId` 作用域参数，只显示当前主机任务（或 hostId 缺失但 sessionId 匹配的过渡行）；全局总览后续复用无过滤模式。
- **系统窗口（Task 2）**：Rust 命令 `sftp_popout_open` 创建/聚焦固定标签 `sftp-popout` 的 Tauri WebviewWindow；URL 携带 `popout=sftp&session=<id>&host=<id>&label=<encoded>`。前端顶层检测 query，渲染独立的 `SftpPopout`，不加载主工作区/Vault 覆盖层。
- **共享文件内容**：从 `SftpPanel` 提取冲突队列与双栏/队列内容，主面板与弹出窗口复用同一实现；主面板保留宽度拖拽/收起，弹出窗口只提供标题栏与关闭/最大化。
- **生命周期**：主窗口关闭时应用退出并关闭弹出窗口；弹出窗口关闭不影响主窗口会话；会话断开时弹出窗口显示断开态并允许关闭，不自动重连；重连后在主窗口重新弹出。
- **数据**：两窗口各有独立前端 transfer store；后端传输服务为权威。两窗口均在队列展开时 reconcile；跨窗口实时同步留待 F3 全局总览，不纳入本切片。

## Tech Stack

Tauri 2.12、Rust 1.90、React 19、zustand、vitest；Windows WebView2 真实窗口验收；`appDirectoriesOverride` 隔离数据目录。

## Spec

- `docs/plans/2026-11-23-file-management-backlog.md` F1/F3 决策（2026-11-24）。
- `docs/design/design-spec.md`：术语“主机”、无原生弹窗、直角/1px/token 视觉语法。
- `docs/ops/operation-chain-resilience-review.md`：窗口/会话生命周期属操作链路，Task 2 评审附韧性 A-E。

## Global Constraints

1. 不改变嵌入式右栏宽度、50/50 分栏、队列抽屉高度。
2. 只允许一个弹出窗口，标签固定；不得每会话多窗口。
3. 弹出窗口不复制或展示凭证；不写入真实用户数据目录。
4. 队列按当前 hostId 过滤；hostId 缺失但 sessionId 匹配的过渡行可显示；未知归属行只在后续全局总览显示。
5. 不自动信任主机指纹、不自动重连、不新增原生弹窗。
6. UI 任务加载 `ui-polish`；视觉评审使用 `ui-polish` 审查模式；不得截图复刻。
7. 真实窗口验收必须使用隔离实例；报告不写真实主机地址、用户名或口令。

## Review Focus

- 队列过滤是否影响汇总计数、动作门控、跨会话重绑、空态和已有 525 UI 用例。
- 弹出窗口 URL/参数解析、非法 sessionId、重复打开、主窗口关闭、会话关闭、窗口焦点。
- 共享内容重构是否改变主面板冲突队列/卸载结算/传输队列行为。
- 双窗口独立 store 的可见偏差是否被如实记录，不影响本次“文件浏览与传输可用”的验收。
- 真实窗口视觉：标题栏、窗口控制、双栏比例、队列、窄/大窗口、深浅主题。

## Task 1: 当前主机传输队列视图

**Files:**
- Modify: `ui/src/features/sftp/TransferQueue.tsx`、`ui/src/features/sftp/SftpPanel.tsx`、`ui/src/i18n/zh-CN.json`
- Test: `ui/src/features/sftp/__tests__/queue.test.tsx`、`ui/src/features/sftp/__tests__/panel.test.tsx`

**Interfaces:**
- `TransferQueueProps` 新增 `hostId?: string | null`、`sessionId?: number | null`；缺省时不过滤（全局总览复用）。
- 过滤规则：`item.hostId === hostId`；或 `item.hostId == null && item.sessionId === sessionId`；当前 hostId 为空时不显示未知行。
- 汇总 `running/queued` 与列表均基于过滤后集合；动作 handler 不变；空列表显示明确空态（i18n）。

- [ ] **Step 1: 写失败测试** —— 当前主机显示、其他主机隐藏、hostId=null/sessionId 匹配、汇总计数、动作仍可用。
- [ ] **Step 2:** FAIL → **Step 3: 实现** → **Step 4:** PASS（定向 + 全量 UI/cargo/build/lint/clippy）。
- [ ] **Step 5: Commit** `feat(ui): scope transfer queue to current host`

## Task 2: 当前会话弹出系统窗口

**Files:**
- Modify: `src-tauri/src/lib.rs`、`src-tauri/src/commands.rs`、`src-tauri/capabilities/default.json`、`ui/src/App.tsx`、`ui/src/features/sftp/SftpPanel.tsx`、`ui/src/features/sftp/TransferQueue.tsx`、`ui/src/i18n/zh-CN.json`、`ui/src/styles/components.css`
- Add: `ui/src/features/sftp/SftpPopout.tsx`、`ui/src/features/sftp/popoutQuery.ts`（或等价纯函数）、必要测试
- Test: `ui/src/features/sftp/__tests__/sftpPopout.test.tsx`、`ui/src/features/sftp/__tests__/popoutQuery.test.ts`、`ui/src/features/sftp/__tests__/remoteBrowser.test.tsx`（弹出按钮）

**Interfaces:**
- Rust 命令 `sftp_popout_open(session_id: u64, host_id: Option<String>, label: String)`：校验 session_id > 0；固定标签 `sftp-popout`；已存在同会话窗口则 focus；不同会话则关闭旧的再建；窗口 1200×800、最小 720×480、无边框、`dragDropEnabled(false)`；URL 参数编码安全；失败返回可展示错误。
- 主窗口关闭（`WindowEvent::Destroyed` 或等价）时退出应用并关闭弹出窗口。
- capability `windows` 包含 `"main"` 与 `"sftp-popout"`；保留窗口控制/拖拽权限；如从 Rust 建窗则不为 create 增加多余前端权限。
- 前端 query 解析：仅接受 `popout=sftp`、正安全整数 session、受限长度 host/label；非法显示错误和关闭按钮，不发起文件命令。
- `SftpPopout`：独立标题栏（拖拽区、标题、主机名、最小化/最大化/关闭），内容复用双栏/冲突/队列；挂载时 `useTransferEvents`、`registerHostSession`（hostId 非空）、`reconcile`；监听 `session://closed/{id}` 显示断开态，不自动重连。
- 主 `SftpPanel` 头部新增“弹出大窗口”按钮，仅远端已建立会话可用；调用命令失败显示 action-error；样式与现有 icon 按钮一致。
- 弹出/关闭焦点、键盘可达、i18n；弹出窗口状态独立，关闭不回写主窗口（F3a 再处理继承）。

- [ ] **Step 1: 写失败测试** —— query 解析/非法值、弹出按钮调用参数、SftpPopout 挂载/断开态/关闭、队列 host 过滤复用、主面板回归。
- [ ] **Step 2:** FAIL → **Step 3: 实现**（UI 先加载 ui-polish）→ **Step 4:** PASS（全量 UI/cargo/build/lint/clippy，Rust 命令编译）。
- [ ] **Step 5: Commit** `feat(app,ui): current-session sftp popout window`

## Task 3: 真实窗口验收（独立代理）

- 隔离实例（appDirectoriesOverride）、真实测试主机（报告匿名化）。
- 打开嵌入文件栏 → 点击弹出 → 独立窗口出现并可最大化/缩放；双栏浏览、上传/下载各一次、冲突覆盖、队列按当前主机过滤。
- 关闭弹出窗口后主窗口会话/文件栏正常；重开；会话断开时弹出窗口断开态与关闭入口；主窗口关闭后应用与弹出窗口均退出。
- 双窗口同时打开时队列展开 reconcile 行为记录；跨窗口实时同步缺失列为已知限制。
- 深浅主题、1200×800 与最小尺寸、窄栏；截图存 `.oil-ui/f1/`；报告 `docs/plans/2026-11-24-f1-report.md`；清理测试数据/进程。

## 输出与门禁

- 每 Task 有失败测试、实现提交、独立评审；Task 2 评审附韧性 A-E。
- 队列过滤在 Task 1 完成并通过后才能派发 Task 2。
- 真实窗口验收未完成则 F1 状态 BLOCKED；不得以 jsdom 替代系统窗口验证。