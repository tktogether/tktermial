# 文件管理 F4：多选、目录递归与目录树

## Goal

本地/远端文件栏支持按会话隔离的多选与批量上传/下载/删除；目录递归传输按文件展开为任务；目录冲突逐文件询问并提供“本次批量应用”一次性选项；远端目录树懒加载可用。

## Architecture

- **选择状态**：`sftpViewContext` 增加 localSelectedPaths/remoteSelectedPaths（按 contextKey 隔离；popout 持久化时可包含，重挂载恢复；路径变化清空选择）。
- **面板间路径**：DualPane 维护本地/远端当前路径（通过浏览器 onPathChange 回传），把 peerPath 传给对侧；批量上传目标=远端当前路径，批量下载目标=本地当前路径。
- **批量文件操作**：浏览器工具栏“选择/全选/清空”与“上传选中/下载选中/删除选中”；文件批量入队复用 enqueueTransferWithConflict；远端批量删除应用内确认，逐项结果汇总，目录递归删除仅 Task2 后开放。
- **目录递归**：本地目录上传递归遍历本地目录（local_list_dir），远端逐级 mkdir，再按文件入队；远端目录下载递归 remote_list，本地逐级 mkdir（新增 local_create_dir），再按文件入队；目录本身不直接入队，任务粒度为文件；UI 汇总选中目录/文件数与入队结果。
- **冲突一次性选项**：ConflictDialog 增加“对本次批量剩余冲突应用同一策略”复选框；ConflictHandler 决策可携带 applyToAll；批量操作本地包装器缓存策略并对后续冲突自动应用；单文件流程不变。
- **目录树**：远端右栏增加可折叠懒加载树（当前路径展开、点击节点导航），与列表共享当前路径与会话；树只导航，不改变列表排序/选择/批量；大树不预取全部。
- **安全**：批量/递归不绕过覆盖确认、删除确认、路径安全与主机作用域；不自动跟随 symlink 目录；不可恢复操作显式确认。
- **F5 不在本计划**：搜索/性能/系统拖拽/权限等另行计划。

## Spec

- `docs/plans/2026-11-23-file-management-backlog.md` F4。
- 既有 LocalBrowser/RemoteBrowser/DualPane/TransferQueue/ConflictDialog/useSftpConflictQueue/transferApi。
- 术语“主机”，无原生弹窗；UI 使用 ui-polish。

## Global Constraints

1. 批量/递归必须复用既有传输服务、冲突三策略、单行闸门与 host 作用域；不新建后台上传实现。
2. 选择按 contextKey 隔离；路径/会话变化清空或恢复需明确；批量动作只在当前上下文。
3. 目录递归只为文件建任务；空目录 mkdir；不跟随 symlink 目录；失败项可重试/记录。
4. 冲突默认逐文件；勾选“本次批量应用”后本批剩余冲突自动使用该策略；不得静默覆盖。
5. 删除目录必须确认；批量删除逐项失败汇总；不跨主机。
6. 实机验收前 F4 不得 PASS；真实目录/多选/冲突/树需验证。

## Review Focus

- 选择状态/全选/路径变化/重挂载/popout/会话切换；peerPath 同步与空路径。
- 批量上传/下载目标路径、冲突、空选择、部分失败、刷新、排队上限。
- 递归遍历循环/深目录/中文空格/空目录/symlink/权限失败/路径安全；任务数量与性能；目录聚合反馈。
- applyAll 决策类型兼容既有 handler/测试；批量策略只影响本批；重名候选。
- 树懒加载/导航/排序/选择一致性；键盘/aria；窄栏/主题。
- 无原生弹窗；错误/取消/卸载结算；真实环境门禁。

## Task 1: 多选、peerPath 与批量文件操作

**Files:** `sftpViewContext.ts`、`DualPane.tsx`、`LocalBrowser.tsx`、`RemoteBrowser.tsx`、`transferApi.ts`（如需类型）、i18n/CSS、测试。
- 选择 store/复选框/全选/清空；onPathChange/peerPath；批量上传文件/下载文件/远端删除文件（确认、逐项结果）；选择随 context 隔离、路径变化清空；目录项在 Task2 前禁用或提示。
- 测试：选择隔离/全选/清空、peerPath、批量上传/下载/删除、空选择、部分失败、错误、既有回归。
- Commit `feat(ui): file multi-select and batch operations`.

## Task 2: 目录递归与冲突一次性批量选项

**Files:** `LocalBrowser.tsx`、`RemoteBrowser.tsx`、DualPane、ConflictDialog/useSftpConflictQueue/transferApi、`src-tauri/src/commands.rs`（local_create_dir）、lib.rs、i18n/CSS、测试。
- 递归遍历/建目录/文件入队；目录拖拽/批量；汇总入队/失败；symlink 不跟随；空目录。
- ConflictHandler 支持 applyToAll 决策；ConflictDialog 复选框；批量包装器；单文件/既有测试兼容。
- 测试：递归上传/下载、空目录、中文/空格、深目录、失败、applyAll、删除目录、既有冲突回归。
- Commit `feat(ui,app): recursive directory transfer and batch conflict choice`.

## Task 3: 远端目录树

**Files:** `RemoteBrowser.tsx`、新增树组件、i18n/CSS、测试。
- 懒加载树、当前路径展开、点击导航、排序/选择一致；不预取全部；键盘/窄栏。
- Commit `feat(ui): lazy remote directory tree`.

## Task 4: 实机验收

- 隔离实例/测试主机 B；多选批量上传/下载/删除、递归目录（含空/中文/深目录/symlink）、冲突 applyAll、树导航、失败/重试、窄栏/主题；清理；报告 `docs/plans/2026-11-24-f4-report.md`。

## 输出与门禁

- 每任务独立实现/评审；真实目录/多选/冲突/树为最终门禁；未实机不得 PASS。
- 破坏性操作确认、路径安全、symlink/递归边界必须附韧性 A-E。
- **地基门禁**：F4 PASS 仅代表多选/递归/目录树范围；本地文件栏盘符/路径导航缺口已提升为 F5 Task 0，属文件管理地基缺口，不得留作 backlog；F5 Task 0 未通过不得进入 M2。