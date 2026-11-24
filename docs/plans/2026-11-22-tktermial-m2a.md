# TKtermial M2a 实施计划（SFTP 可见闭环）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 会话同屏可折叠"文件"右栏：远端/本地双栏浏览、拖拽互传、传输队列（并发 3、进度节流、暂停/恢复/取消/重试、冲突三策略、断点续传 .part+offset），队列绑定会话并在重启后"待恢复"。

**Architecture:** core 补齐 SFTP 目录管理与偏移传输原语；src-tauri 新增 TransferService（队列/并发 3/取消信号/进度聚合节流）与 IPC 命令事件；前端新增 SftpPanel（页签级、跟随焦点 pane、可拖宽记忆）、传输队列抽屉、冲突对话框。队列元数据持久化 localStorage `tk-transfers`（前端），重启后由用户打开会话手动恢复。

**Tech Stack:** Tauri 2、tk_core（russh-sftp 3.0.1，`new_with_config` 管线）、tokio、React 18、zustand、vitest。

**Spec:** [docs/specs/2026-11-22-tktermial-m2-design.md](../specs/2026-11-22-tktermial-m2-design.md)（第 6 节评审核定为准）＋ [docs/design/design-spec.md](../design/design-spec.md)（UI 语法）

## Global Constraints

- 术语：连接条目一律"主机"；文案过 spec §10 词表；全字符串走 i18n。
- 显示完整第一：文件名完整/可拖宽；右栏宽 280-520px、`localStorage tk-sftppanel-width` 记忆；快捷键 `Ctrl+Shift+F`。
- 队列：并发上限 **3（全局）**；进度事件 **≤10Hz/任务**（聚合）；任务**绑定发起它的会话**；断线自动暂停保留；重启后"待恢复"、**不自动连主机**。
- 断点续传：上传下载均支持；`.part` 命名含任务 id（`{name}.{transferId}.part`）；恢复凭据=offset+源大小+mtime；只认本任务 .part；**SHA256 完成校验默认关闭**（可开启）。
- 冲突策略：覆盖/跳过/重命名（**必须提示，禁止静默覆盖**）。
- 右栏为页签级、跟随焦点 pane；焦点为本机会话时禁用并提示。
- 面板/队列元素遵守 design-spec（直角、1px、tokens、暗浅双主题）。
- 自动化纪律（M1.1 教训）：验证与用户实例隔离、PID 定向、禁 CDP viewport/emulation 注入。
- 不得破坏 M1/M1.1 既有契约（session_*、vault_*、bookmarks_*、140 前端用例、10 Rust 套件）。

## Review Focus

1. 传输中会话断开 → 任务自动暂停、队列保留、`.part` 不丢、不崩溃。（Task A3/A11 测试）
2. 远端同名文件 → 必须弹冲突对话框（覆盖/跳过/重命名），不得静默覆盖。（Task A10 测试）
3. 续传源文件被改（size/mtime 变）→ 拒绝续传作废重传，不得拼坏文件。（Task A2/A3 测试）
4. 大文件弱链路进度风暴 → 节流后 UI 不冻结、事件 ≤10Hz。（Task A3 测试 + A12 实测）
5. 分屏焦点切换 → 已入队任务仍绑定原 pane 会话，操作不串主机。（Task A3/A6/A9 测试）
6. 中文/空格/特殊字符文件名 → 列表与传输路径编码正确。（Task A1/A2 测试）

---

### Task 1: core SFTP 目录与管理 API

**Files:**
- Modify: `core/src/ssh/sftp.rs`
- Create: `core/tests/sftp_dir.rs`（或并入 `core/tests/sftp.rs`）

**Interfaces:**
- Produces:
```rust
pub struct RemoteEntry { pub name: String, pub path: String, pub is_dir: bool, pub size: u64, pub mtime: Option<u64> }
impl SftpSession {
    pub async fn list_dir(&self, path: &str) -> Result<Vec<RemoteEntry>, SshError>;
    pub async fn mkdir(&self, path: &str) -> Result<(), SshError>;
    pub async fn rename(&self, from: &str, to: &str) -> Result<(), SshError>;
    pub async fn remove_file(&self, remote: &Path) -> Result<(), SshError>;  // 已有
    pub async fn remove_dir_recursive(&self, path: &str) -> Result<(), SshError>;
    pub async fn stat(&self, path: &str) -> Result<Option<RemoteEntry>, SshError>;  // 不存在→None
}
```

- [ ] **Step 1: 写失败测试** —— 单测：`RemoteEntry` 排序规则（目录优先、名称自然序）；路径编码（中文/空格）复用既有 encoder。`#[ignore]` 集成（环境变量同 M1）：list 根目录非空、mkdir→list 可见、rename、remove_dir_recursive 后 stat None、stat 不存在→None。
- [ ] **Step 2:** `cargo test -p core --test sftp_dir` → FAIL（方法未定义）。
- [ ] **Step 3: 实现**（russh-sftp read_dir/mkdir/rename/remove_dir_recursive；stat 用 metadata 映射 NotFound→None）。
- [ ] **Step 4:** 单测 PASS；有测试主机时 `-- --ignored` PASS。
- [ ] **Step 5: Commit** `feat(core): sftp directory management api (list/mkdir/rename/recursive-delete/stat)`

### Task 2: core 偏移传输原语与续传凭据

**Files:**
- Modify: `core/src/ssh/sftp.rs`

**Interfaces:**
- Produces:
```rust
pub struct TransferFingerprint { pub size: u64, pub mtime_secs: Option<u64> }  // 源文件指纹
pub enum TransferProgress { Bytes(u64) }  // 回调载荷（u64 已传字节增量）
impl SftpSession {
    /// 上传：从本地 offset 起读，远端 {remote}.part 从 offset 续写（无 append 语义，定位写入）；
    pub async fn upload_offset(&self, local: &Path, remote: &str, offset: u64,
        on_progress: impl Fn(u64) + Send + Sync) -> Result<u64, SshError>;
    /// 下载：远端从 offset 起按块读，本地 {local}.part 从 offset 续写；
    pub async fn download_offset(&self, remote: &str, local: &Path, offset: u64,
        on_progress: impl Fn(u64) + Send + Sync) -> Result<u64, SshError>;
}
pub fn source_fingerprint(path: &Path) -> std::io::Result<TransferFingerprint>;  // 本地文件
```
- 完成语义：core 不提供 finalize helper——收尾由 TransferService 调 `SftpSession::rename`（A1，part→目标名）完成，成功后才把任务置 Done。

- [ ] **Step 1: 写失败测试** —— 单测：`source_fingerprint` 返回 size+mtime；offset 分块边界（0/文件尾/越界报错）。`#[ignore]` 集成：1MiB 上传中途截断（写 offset=600KB 后继续）→ 最终大小与 SHA256 一致（开启校验路径）；下载同构。
- [ ] **Step 2:** FAIL。
- [ ] **Step 3: 实现**（复用既有 CHUNK_SIZE 与管线配置；远端 File seek/open 从 offset 定位；进度按块回调）。
- [ ] **Step 4:** 单测 PASS；集成（有主机）PASS。
- [ ] **Step 5: Commit** `feat(core): offset transfer primitives with resume fingerprint`

### Task 3: TransferService（队列/并发/暂停/进度节流）

**Files:**
- Create: `src-tauri/src/transfers.rs`（可测服务，不依赖 Tauri 运行时）
- Test: `src-tauri/tests/transfers.rs`

**Interfaces:**
- Produces:
```rust
pub struct TransferItem { pub id: u64, pub session_id: u64, pub direction: Direction, // Upload|Download
  pub local_path: String, pub remote_path: String, pub part_path: String,
  pub size: u64, pub offset: u64, pub state: TransferState, pub error: Option<String> }
pub enum TransferState { Queued, Running, Paused, Done, Failed }
pub struct TransferService;  // 持有队列 + 事件发送器 + 并发信号量(3，全局)
impl TransferService {
    pub fn add(&self, item: TransferItem) -> u64;
    pub fn pause(&self, id: u64) -> Result<(), AppError>;   // 置取消信号，保留 .part 与 offset
    pub fn resume(&self, id: u64) -> Result<(), AppError>;  // 要求会话存活且指纹未变，重新入队
    pub fn cancel(&self, id: u64) -> Result<(), AppError>;  // 终止并删除本任务 .part
    pub fn retry(&self, id: u64) -> Result<(), AppError>;
    pub fn list(&self) -> Vec<TransferItem>;
    pub fn on_session_closed(&self, session_id: u64);       // 该会话 running 任务→Paused
}
```
- 收尾：传输完成后调用注入的 finalize 回调（生产实现=`SftpSession::rename(part→目标)`）成功才置 Done；失败置 Failed 并保留 .part。
- 事件（经注入的发送器，Tauri 层转发）：`transfer://progress/{id}` payload `{bytes_done, size, speed_bps}` **每任务 ≤10Hz（合并窗口 100ms，余下末次必发）**；`transfer://done/{id}` `{ok, error?}`。

- [ ] **Step 1: 写失败测试**（注入假传输函数）：并发上限=同时 Running ≤3；pause 后状态 Paused 且 offset 保留；resume 从 offset 续；cancel 删除 .part 记录；on_session_closed → Running→Paused；进度聚合：注入 1ms/次的 200 次进度 → 事件数 ≤ 21（10Hz×2s 窗口）；fingerprint 变化 → resume 拒绝。
- [ ] **Step 2:** `cargo test -p tktermial --test transfers` → FAIL。
- [ ] **Step 3: 实现**（tokio 信号量 3、CancellationToken、100ms 聚合器、会话关闭回调挂接 SessionService）。
- [ ] **Step 4:** PASS。
- [ ] **Step 5: Commit** `feat(app): transfer service with global concurrency, pause/resume, throttled progress`

### Task 4: IPC 命令与事件接线

**Files:**
- Modify: `src-tauri/src/commands.rs`、`src-tauri/src/lib.rs`
- Create: `src-tauri/src/local_fs.rs`（本地目录读取）

**Interfaces:**
- Produces（Tauri 命令，前端唯一入口）：
```rust
transfer_add(jobs: Vec<TransferJob>) -> Result<Vec<TransferAddResult>>;  // TransferJob { session_id, direction, local_path, remote_path, conflict: Option<ConflictStrategy> }；ConflictStrategy = Overwrite|Skip|Rename。返回每项 { id?: u64, conflict?: bool, rename_candidate?: String }
remote_list(session_id: u64, path: String) -> Result<Vec<RemoteEntryDto>>;
transfer_pause/resume/cancel/retry(id: u64) -> Result<()>;
transfer_list() -> Vec<TransferItemDto>;
local_list_dir(path: String) -> Result<Vec<LocalEntryDto>>;  // name/path/is_dir/size
remote_stat_exists(session_id: u64, remote_path: String) -> Result<bool>;
```
- 事件名与载荷同 A3。冲突预判：`transfer_add` 对 Upload 先 `remote_stat_exists`；存在且 job.conflict=None → 返回该项 conflict=true（不入队）；前端弹 ConflictDialog 后带 conflict 策略重新提交；Rename 时后端生成 `{name} ({n})` 候选名（rename_candidate 回传）。Download 冲突在本地层预判（本地目标存在同理）。

- [ ] **Step 1: 写失败测试** —— 命令层薄封装可测部分：TransferJob→TransferItem 映射、冲突预判（mock stat true/false）、local_list_dir（临时目录真实文件）；事件名常量断言。
- [ ] **Step 2:** FAIL。
- [ ] **Step 3: 实现**（注册命令；AppState 增加 TransferService；SessionService closed 事件→on_session_closed）。
- [ ] **Step 4:** PASS；`cargo test --workspace` 不回归。
- [ ] **Step 5: Commit** `feat(app): transfer ipc commands/events and local fs listing`

### Task 5: 前端传输 store 与 IPC 封装

**Files:**
- Create: `ui/src/features/sftp/transferStore.ts`（zustand + localStorage `tk-transfers` 持久化）
- Create: `ui/src/features/sftp/transferApi.ts`
- Test: `ui/src/features/sftp/__tests__/transferStore.test.ts`

**Interfaces:**
- Consumes: A4 命令与事件。
- Produces:
```ts
type TransferItemView = { id: number; sessionId: number; direction: 'upload'|'download';
  localPath: string; remotePath: string; state: 'queued'|'running'|'paused'|'done'|'failed'|'restore-pending';
  bytesDone: number; size: number; speedBps: number; error?: string }
// store: items[], applyProgress(id,payload), applyDone(id,payload), pause/resume/cancel/retry actions,
// restoreFromStorage()（重启后置 restore-pending；仅当对应 session 打开时恢复按钮可用）
```

- [ ] **Step 1: 写失败测试** —— 进度事件更新 bytes/speed；done 置态；restoreFromStorage 生成 restore-pending；本地持久化 roundtrip；恢复需要匹配 sessionId。
- [ ] **Step 2:** `pnpm vitest run` FAIL。
- [ ] **Step 3: 实现**。
- [ ] **Step 4:** PASS。
- [ ] **Step 5: Commit** `feat(ui): transfer store with persistence and restore-pending semantics`

### Task 6: SftpPanel 外壳（页签级/焦点跟随/收起/拖宽）

**Files:**
- Create: `ui/src/features/sftp/SftpPanel.tsx`
- Modify: `ui/src/features/tabs/SplitPane.tsx`（右栏挂载）、`ui/src/stores/workspace.ts`（activePaneId 已有）
- Test: `ui/src/features/sftp/__tests__/panel.test.tsx`

**Interfaces:**
- Produces: `<SftpPanel tabId paneSessionId={(id)=>...} />`：页签级单实例；跟随焦点 pane 取 `paneSessionId`；本机 pane → 禁用提示；`Ctrl+Shift+F` 开关（全局监听）；宽度拖拽 280-520px + localStorage；折叠态仅显示右侧窄条按钮。
- [ ] **Step 1: 写失败测试** —— 焦点切换 pane→面板远端会话切换；本机 pane→禁用提示；开关持久化；宽度上限夹取。
- [ ] **Step 2:** FAIL → **Step 3: 实现** → **Step 4:** PASS。
- [ ] **Step 5: Commit** `feat(ui): sftp panel shell (tab-level, focus-following, resizable, persisted)`

### Task 7: 远端浏览器

**Files:**
- Create: `ui/src/features/sftp/RemoteBrowser.tsx`
- Test: `ui/src/features/sftp/__tests__/remoteBrowser.test.tsx`

**Interfaces:**
- Consumes: A1 经 A4 暴露（`remote_list` 命令——A4 需加 `remote_list(session_id, path)`；此命令在 A4 一并产出）。
- Produces: 目录列表（懒加载、面包屑、上级）、行内动作（新建目录/重命名/删除，删除走 ConfirmDialog）、loading/empty/error 状态；行可拖拽源（dataTransfer 携带 remote 路径）。
- [ ] **Step 1: 写失败测试** —— 列表渲染与排序、面包屑导航、新建/重命名/删除调用参数、error 态。
- [ ] **Step 2:** FAIL → **Step 3: 实现** → **Step 4:** PASS。
- [ ] **Step 5: Commit** `feat(ui): remote file browser with management actions`

### Task 8: 本地浏览器与双栏布局

**Files:**
- Create: `ui/src/features/sftp/LocalBrowser.tsx`、`ui/src/features/sftp/DualPane.tsx`
- Test: `ui/src/features/sftp/__tests__/localBrowser.test.tsx`

**Interfaces:** 本地列表（local_list_dir）、导航、行拖拽源；DualPane 左右布局（左本地右远端，分隔可调? 固定 50/50 v1）与拖拽高亮。
- [ ] **Step 1: 写失败测试** —— 本地列表渲染、拖拽源 payload、DualPane 结构断言。
- [ ] **Step 2:** FAIL → **Step 3: 实现** → **Step 4:** PASS。
- [ ] **Step 5: Commit** `feat(ui): local browser and dual-pane layout`

### Task 9: 拖拽互传与入队

**Files:**
- Modify: 两浏览器 drag/drop 处理器；`ui/src/features/sftp/transferApi.ts`（enqueue 封装）
- Test: `ui/src/features/sftp/__tests__/dragdrop.test.tsx`

**Interfaces:** 本地→远端 drop = Upload（含 conflict 流程回调）；远端→本地 = Download；目录拖拽 v1 不支持（UI 阻止并提示）。
- [ ] **Step 1: 写失败测试** —— drop 生成正确 job（方向/路径）、冲突回调触发对话框、目标为目录时路径拼接正确。
- [ ] **Step 2:** FAIL → **Step 3: 实现** → **Step 4:** PASS。
- [ ] **Step 5: Commit** `feat(ui): cross-pane drag-and-drop transfers with conflict callback`

### Task 10: 传输队列抽屉与冲突对话框

**Files:**
- Create: `ui/src/features/sftp/TransferQueue.tsx`、`ui/src/features/sftp/ConflictDialog.tsx`
- Test: `ui/src/features/sftp/__tests__/queue.test.tsx`

**Interfaces:** 队列抽屉（底部、展开/收起、聚合头"传输中 n / 排队 m"）；行=方向图标+文件名(ellipsis+title)+进度条+速度+操作（暂停/恢复/取消/重试/恢复[待恢复态]）；ConflictDialog：覆盖/跳过/重命名（改名候选由后端生成）。
- [ ] **Step 1: 写失败测试** —— 行渲染与操作回调参数、restore-pending 行的恢复按钮仅在会话打开可用、冲突对话框三分支返回值。
- [ ] **Step 2:** FAIL → **Step 3: 实现** → **Step 4:** PASS。
- [ ] **Step 5: Commit** `feat(ui): transfer queue drawer and conflict dialog`

### Task 11: 会话断开暂停与重启待恢复

**Files:**
- Modify: `ui/src/features/sftp/transferStore.ts`（closed 事件消费者）、`ui/src/App.tsx`（事件订阅挂接）
- Test: `ui/src/features/sftp/__tests__/resume.test.tsx`

**Interfaces:** `session://closed/{id}` → 该 session 的 running 任务本地置 paused（后端已暂停）；重启恢复流：restore-pending → 用户打开该主机会话 → 恢复按钮启用 → resume 调后端（后端校验指纹/offset）。
- [ ] **Step 1: 写失败测试** —— closed 事件→paused；restore-pending 不可恢复直到对应 sessionId 活跃；resume 参数（id, offset 由后端返回）。
- [ ] **Step 2:** FAIL → **Step 3: 实现** → **Step 4:** PASS。
- [ ] **Step 5: Commit** `feat(ui): pause on disconnect and restore-pending resume flow`

### Task 12: M2a 验收（真实主机 + 弱链路）

**Files:** 报告 `docs/plans/m2a-report.md`（入库）

- [ ] **Step 1: 全量门禁** —— `cargo test --workspace`（含新套件）、vitest 全量、build/lint/clippy；ig1ored 集成在有测试主机环境跑一次。
- [ ] **Step 2: 真实主机 CDP 冒烟**（隔离实例+用户数据备份）：连接 → 右栏开 → 目录浏览 → 上传/下载各一次（含中文/空格文件名）→ 拖拽互传 → 队列进度 → 暂停/恢复/取消/重试 → 冲突三策略各一次 → 传输中 kill 会话 → 自动暂停 → 重启应用 → 待恢复 → 重连 → 恢复完成（大小/哈希校验）→ 截图存 `.oil-ui/m2a/`。
  - 恢复路径专项（Task 7 评审登记）：①重命名目标已存在 → 覆盖确认；②递归删除中途失败 → 工具栏刷新对账 → 修复权限 → 重试成功；③会话断开 → 文件栏断开态 → 终端重连 → 文件栏自动重绑并重拉。
  - 目录删除安全专项（Task 7 评审登记）：目录被替换为指向目录的 symlink → 确认删除时前端复核类型拒绝递归删除（证明不删除链接目标）。
- [ ] **Step 3: 性能观测** —— 100MB 上传期间事件频率采样 ≤10Hz、UI 输入延迟无冻结（CDP 探活）。
- [ ] **Step 4: m2a-report.md**（实测数字、截图清单、遗留）+ 提交。

### Task 15: 本地/远端文件列表排序（名称/修改时间，含文件夹）

**背景（用户 2026-11-23 追加）**：双栏浏览需要按文件名或修改时间升降序排列；文件夹与文件一同参与排序，不得只排文件。

**Files:**
- Modify: `src-tauri/src/local_fs.rs`（`LocalEntryDto` 增加 `mtime_secs`）、`ui/src/features/sftp/transferApi.ts`（`LocalEntry` 类型）、`ui/src/features/sftp/LocalBrowser.tsx`、`RemoteBrowser.tsx`（排序控件/表头）、`ui/src/i18n/zh-CN.json`
- Test: `ui/src/features/sftp/__tests__/localBrowser.test.tsx`、`remoteBrowser.test.tsx`；`src-tauri/src/local_fs.rs` 单测

**Interfaces:**
- 排序键 `name | mtime`，方向 `asc | desc`；本地与远端两侧都支持，但各自维护排序状态（默认均为名称升序，不要求跨栏联动）；文件夹与文件一起比较（名称使用大小写不敏感自然序，mtime 缺失排末尾/固定规则），同值以名称升序作稳定次级键。
- UI 使用列头/排序按钮切换键与方向（可访问、可见当前排序状态）；默认名称升序；状态为浏览器会话内状态（本任务不要求持久化，若实现成本低可 localStorage）。
- 本地 DTO 提供目录 mtime；远端 mtime 继续使用既有 `mtime`（缺失显示 `—` 且排序规则明确）。

- [ ] **Step 1: 写失败测试** —— 名称/修改时间升降序、文件夹参与、mtime 缺失、稳定次级键、两侧 UI 切换状态与调用。
- [ ] **Step 2:** FAIL → **Step 3: 实现**（UI 操作先加载 ui-polish）→ **Step 4:** PASS（cargo/UI/build/lint，既有用例不回归）。
- [ ] **Step 5: Commit** `feat(ui,app): file browser sorting by name and mtime`

> 后续文件管理需求（窗口自由度、传输历史/清理、跨会话小窗隔离与总列表汇总、目录递归/多选/树/搜索/系统拖拽）见 `docs/plans/2026-11-23-file-management-backlog.md`（已确认纳入规划，不在 M2a 验收范围）。
