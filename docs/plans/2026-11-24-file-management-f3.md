# 文件管理 F3：会话状态隔离与全局传输总览

## Goal

文件栏的本地/远端路径、排序与滚动位置按 `tabId + paneId` 独立保存，切换页签/分屏/会话不串用；新增全局传输总览，聚合所有主机的活动任务与历史，显示主机归属并支持逐项操作。

## Architecture

- **视图上下文**：新增前端 store `sftpViewContext`，键 `contextKey`（主窗口 `${tabId}:${paneId}`，popout `popout:${sessionId}`），值含 localPath/localSort/localScrollTop/remotePath/remoteSort/remoteScrollTop。SftpPanel 将 contextKey 传入 SftpContent/DualPane/Browser；DualPane 以 contextKey 重挂载；浏览器初始化读取上下文、变化写回、列表滚动位置恢复。面板宽度/分屏比例沿用现有策略（宽度全局、split ratio 已在 tab 状态）。
- **总览**：`TransferQueue` 增加 overview 模式：不显示抽屉开关、始终展开，复用活动/历史 tab、筛选、历史管理；新增可选 `hostLabel` 与 `hostFilter`，行展示主机；全局清空只在 overview 提供并明确“所有主机”。总览通过 App 头部按钮打开应用内模态，使用共享冲突队列处理 retry/resume/restore 冲突；逐项操作，不做跨主机批量操作（待后续确认）。
- **数据源**：总览使用既有全局 transfer store/history store，不复制任务；主机标签由 App 的 bookmarks 映射 hostId→名称，未知主机显示会话号。
- **隔离**：popout 使用独立 contextKey，不继承主窗口路径/排序；关闭/重开新会话使用新 key（sessionId 变化）。

## Spec

- `docs/plans/2026-11-23-file-management-backlog.md` F3a/F3b。
- 既有 `SftpPanel`/`SftpContent`/`DualPane`/`LocalBrowser`/`RemoteBrowser`/`TransferQueue`/history store。
- 术语“主机”，无原生弹窗；UI 使用 ui-polish。

## Global Constraints

1. 不改变嵌入式面板宽度/分屏策略；只隔离路径/排序/滚动（选择状态待 F4 多选后再纳入）。
2. 总览为只读聚合 + 逐项操作；不得复制任务/绕过门控；不实现跨主机批量操作。
3. 总览清空仅 done 历史，确认文案明确所有主机；失败/暂停/待恢复不受影响；popout 无总览入口。
4. 既有 F1/F2 队列过滤、历史持久化、恢复门控、冲突队列不回归。
5. 实机验收前 F3 不得 PASS；路径/排序/滚动隔离需真实页签切换验证。

## Review Focus

- contextKey 生命周期：页签/分屏切换、会话替换、popout、关闭重开、同 session 多 pane；滚动恢复时序与目录加载失败。
- 浏览器路径初始化/错误重试/导航与存储一致；sort 状态独立；不写全局 localStorage 造成串用。
- 总览：所有主机聚合、hostId=null 归属、筛选、行标签、活动/历史、全局清空、逐项动作、冲突、空态/错误。
- UI：模态焦点/Esc、键盘、窄栏、深浅主题；无原生弹窗；总览入口不挤压标题栏。
- 性能：全量 items 10Hz 进度下总览重渲染、历史 200 条；无重复订阅/reconcile。

## Task 1: 文件栏视图上下文隔离

**Files:** 新增 `ui/src/features/sftp/sftpViewContext.ts`；修改 `SftpPanel.tsx`、`SftpContent.tsx`、`DualPane.tsx`、`LocalBrowser.tsx`、`RemoteBrowser.tsx`、`SftpPopout.tsx`、相关测试。
- contextKey 传递/重挂载；local/remote path、sort、scroll 读写；popout key；默认 homeDir/远端根保持现状；错误/重试不丢上下文。
- 测试：store、tab/pane 切换、同 session 不同 pane、popout 隔离、滚动恢复、排序保持、路径错误。
- Commit `feat(ui): isolate sftp view context per pane`.

## Task 2: 全局传输总览

**Files:** `TransferQueue.tsx`（overview/host label/global clear）、新增 `TransferOverview.tsx`、`App.tsx`（入口/主机映射）、i18n/CSS、测试。
- 模态打开/关闭、主机筛选、所有主机活动/历史、行主机标签、逐项动作、冲突对话框、全局清空、空态/键盘/焦点；popout 不显示入口。
- 测试：聚合/筛选/标签/动作/全局清空/冲突/键盘/既有队列回归。
- Commit `feat(ui): global transfer overview`.

## Task 3: 实机验收

- 隔离实例、多主机/多页签/分屏；路径/排序/滚动切换不串用；popout 独立；总览跨主机聚合/筛选/操作/清空；端口/进程清理；报告 `docs/plans/2026-11-24-f3-report.md`。

## 输出与门禁

- Task 1 通过后 Task 2；每任务独立评审；真实页签/分屏切换与总览实机为最终门禁。
- 未实机验证不得 PASS；失败写 BLOCKED。