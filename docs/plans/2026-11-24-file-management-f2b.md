# 文件管理 F2b：临时文件（.part）清理实施计划

## Goal

在本地与远端文件栏提供显式“清理临时文件”入口：扫描当前目录中由本应用创建的 `.part` 文件，展示路径与数量，排除仍在使用的传输临时文件后，由用户确认删除。

## Architecture

- **命名契约**：传输临时文件为 `{目标路径}.{transferId}.part`；仅识别“末段 `.part`、前一段为正整数 id”的文件名。未知 `.part`（如用户自有 `notes.part`）不进入候选。
- **后端扫描/删除**：新增命令按当前目录扫描直接子项，过滤目录/symlink 与非本应用模式；删除只接受当前目录下的候选 basename，重新校验模式/类型，并排除传输服务当前 `part_path` 与前端传入的保护列表。本地/远端各一组命令。
- **前端保护**：`useTransferStore.items` 中非 done 行的 `partPath` 全部视为使用中（active/paused/failed/restore-pending），不展示为候选；后端删除前再次用 `transfer_list` 保护。
- **UI**：LocalBrowser/RemoteBrowser 工具栏新增“清理临时文件”入口；点击扫描当前目录，弹出应用内对话框展示候选路径/大小、全选/逐项选择、数量与警告；确认后删除选中项并刷新；失败显示错误，不自动重试。
- **安全**：只操作当前目录直接子项；不递归；不删除目录/链接；不删除未知模式文件；popout 与主文件栏共用组件逻辑；无原生 prompt/confirm。

## Spec

- `docs/plans/2026-11-23-file-management-backlog.md` F2 `.part` 清理要求（2026-11-24 已确认）。
- 传输 `.part` 命名：`src-tauri/src/commands.rs:1473-1499`。
- 术语“主机”、无原生弹窗、i18n。

## Global Constraints

1. 不自动删除任何 `.part`；必须由用户在当前 UI 明确确认。
2. 只处理当前目录直接子项；不递归、不跟随 symlink、不删除目录。
3. 仅识别 `{name}.{正整数id}.part`；未知 `.part` 永不进入候选/删除集。
4. 正在使用（含 paused/failed/restore-pending）的 `.part` 必须保护；后端删除前再次核对 transfers 列表。
5. 不改变传输服务、状态机、历史语义；不改 `.part` 生成/续传逻辑。
6. 真实环境验收前不得宣称完成；jsdom 仅组件/命令契约测试。

## Review Focus

- 文件名模式/整数 id/多段点/中文/空格/大小写；本地 Windows 路径规范化与远端 POSIX；候选仅当前目录。
- 保护列表：active/paused/failed/restore-pending 不被删；扫描后新入队任务的竞态由后端 transfer_list 复核兜底。
- 删除批量部分失败/单项失败的错误汇总；删除后刷新；无残留/无递归。
- UI：候选为空、数量/路径展示、全选/部分选择、取消、错误、键盘/aria、窄栏、深浅主题；无原生弹窗。
- 测试：本地临时目录真实文件/symlink/目录；远端 SFTP 集成（有环境时）；命令参数校验；既有 UI/传输不回归。

## Task 1: 后端扫描与受保护删除

**Files:**
- Modify: `src-tauri/src/commands.rs`、`src-tauri/src/lib.rs`
- Test: `src-tauri/src/commands.rs` 单测；`src-tauri/tests/` 远端集成（ignored，可选）

**Interfaces:**
- `PartFileDto { name, path, size }`。
- `local_scan_parts(dir: String) -> Result<Vec<PartFileDto>, AppError>`；`remote_scan_parts(session_id, dir)`。
- `local_delete_parts(dir: String, names: Vec<String>, protected_paths: Vec<String>)`；`remote_delete_parts(...)`。
- 仅直接子项、普通文件、名称模式 `{...}.{digits}.part`；目录/链接/未知模式跳过；保护列表 + 当前 `transfers.list()` 的 part_path 排除；删除前重验。
- 参数上限（数量/长度）、错误汇总、部分成功语义明确。

- [ ] Step 1 失败测试 → Step 2 FAIL → Step 3 实现 → Step 4 PASS（cargo/clippy）→ Step 5 Commit `feat(app): scan and delete orphan transfer parts`。

## Task 2: 本地/远端清理对话框

**Files:**
- Add: `ui/src/features/sftp/PartCleanupDialog.tsx`、`ui/src/features/sftp/partCleanup.ts`（纯函数/API）
- Modify: `LocalBrowser.tsx`、`RemoteBrowser.tsx`、`ui/src/i18n/zh-CN.json`、`components.css`
- Test: `localBrowser.test.tsx`、`remoteBrowser.test.tsx`、`partCleanup.test.ts(x)`

**Interfaces:**
- 工具栏按钮“清理临时文件”（图标 + aria/title），仅当前目录可读/会话活跃时可用。
- 扫描 → 对话框列表（路径/大小/复选框，默认全选）；确认删除选中；删除后刷新；错误行内展示；空态“无临时文件”。
- 保护列表取 transfer store 非 done 的 partPath；只作 UI 过滤，后端仍复核。
- popout 复用；无原生弹窗；窄栏与长路径；i18n。

- [ ] Step 1 失败测试 → Step 2 FAIL → Step 3 实现（ui-polish）→ Step 4 PASS（全量 UI/cargo/build/lint/clippy）→ Step 5 Commit `feat(ui): part cleanup dialog and toolbar actions`。

## Task 3: 实机验收

- 隔离实例、真实主机 B；本地/远端创建：仅本应用模式的 orphan `.part`、未知 `.part`、目录、symlink、active/paused/failed 的 `.part`；执行清理，验证仅 orphan 删除、保护项保留、未知项保留、无递归；错误/空态/窄栏/主题；清理测试数据/进程；报告 `docs/plans/2026-11-24-f2b-report.md`。

## 输出与门禁

- Task 1 通过后派发 Task 2；Task 2 评审后进入实机验收。
- 未实机验证不得写 PASS；真实 `.part` 文件操作必须有删除前后清单与哈希/数量证据。
- 失败写 BLOCKED；不得以自动删除或递归删除替代用户确认。