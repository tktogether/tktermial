# 文件管理 F2：传输历史与活动队列分层实施计划

## Goal

将活动队列与传输历史分离：活动队列只显示 queued/running/paused/restore-pending；已完成任务进入可持久化、可筛选、可清理的历史；失败任务保留可执行的重试/取消入口；历史默认保留 30 天/200 条并允许用户调整。

## Architecture

- **历史模型**：新增独立 zustand store `transferHistory`，持久化键 `tk-transfer-history`；仅归档已完成（done）记录，字段含 id/sessionId/hostId/方向/源/目标/大小/完成时间/结果。失败任务继续保存在既有 `tk-transfers` 的 `items` 中（保持重试/恢复语义），在历史视图以“可重试失败”分组展示，不进入自动清理。
- **时间戳**：`TransferItemView` 增加可选 `createdAt`/`finishedAt`（ms）；`applyDone`/reconcile 的终态写入 `finishedAt`，失败的 `finishedAt` 随 `tk-transfers` 持久化；旧记录缺失时显示 `—`。
- **归档触发**：`applyDone(ok=true)` 与 reconcile 发现 done 行时 upsert 历史记录（同 id 覆盖，重试同 id 成功后更新）；历史记录写入前按设置裁剪。
- **保留策略**：`tk-transfer-history-settings` 存 `{retentionDays:30, retentionCount:200}`，均可在历史面板调整；裁剪只作用于已完成历史，不删除 `tk-transfers` 中可重试失败/暂停/待恢复行。
- **UI**：TransferQueue 展开后分为“活动”“历史”两个视图；历史支持 done/failed、上传/下载筛选，单条删除（done）与清空已完成（确认），失败项提供重试/取消并沿用现有门禁；保留设置入口在历史头部。
- **主机作用域**：活动与历史均按当前 hostId 过滤；同一主机多页签共享；全局总览留 F3。
- **弹出窗口**：沿用 F1 单写者；popout 的历史 store 不写 localStorage，历史管理/设置入口在 popout 内隐藏或只读，避免与主窗口争用 `tk-transfer-history`。
- **`.part` 清理**：单独 F2b 切片（需本地/远端扫描与显式删除入口），本计划不实现；失败/暂停 `.part` 保持既有保留语义。

## Tech Stack

React 19、zustand、vitest、Tauri 2.12；不新增后端命令；历史为前端元数据（不含凭证/内容）。

## Spec

- `docs/plans/2026-11-23-file-management-backlog.md` F2/F3 决策（2026-11-24）。
- `docs/design/design-spec.md`：术语“主机”，无原生弹窗，i18n。
- 既有传输语义：`ui/src/features/sftp/transferStore.ts`、`TransferQueue.tsx`、`SftpContent.tsx`。

## Global Constraints

1. 不改变传输服务/后端 API；不改变 retry/resume/restore 门控与 `.part` 语义。
2. 活动队列严格只显示 queued/running/paused/restore-pending；done/failed 不得出现在活动视图。
3. 失败任务不得被历史保留策略自动删除；只有用户重试/取消或显式操作才改变其存在。
4. 历史不得包含凭证、口令、指纹等秘密；只存路径/大小/结果/时间等元数据。
5. popout 不写历史持久化；主窗口为唯一历史写者。
6. UI 加载 `ui-polish`；视觉评审使用只读审查；禁止截图复刻与原生弹窗。
7. 既有 UI/恢复用例不得回归；真实数据不得写入测试报告。

## Review Focus

- 历史 upsert/去重/同 id 重试、完成事件早于行登记、reconcile 终态、跨重启加载、裁剪边界（30 天/200 条、时间/计数同时满足）。
- 活动过滤是否影响失败/暂停动作、恢复门控、队列汇总、空态、主/popup 共享 store。
- 历史筛选、删除/清空、设置输入校验与 localStorage 失败降级；失败项在历史中的动作与活动队列无重复。
- popout 单写者与历史只读是否真正不写 `tk-transfer-history`。
- UI 信息密度、时间格式、长路径、深浅主题、窄栏；已确认术语/i18n。

## Task 1: 历史数据模型、时间戳与归档

**Files:**
- Add: `ui/src/features/sftp/transferHistory.ts`
- Modify: `ui/src/features/sftp/transferStore.ts`、`ui/src/features/sftp/useTransferEvents.ts`（仅在必要时）、`ui/src/features/sftp/SftpPopout.tsx`（历史持久化开关）
- Test: `ui/src/features/sftp/__tests__/transferHistory.test.ts`、`transferStore.test.ts`（终态归档/时间戳）、`sftpPopout.test.tsx`（不写历史）

**Interfaces:**
- `TransferHistoryRecord` 字段：id、sessionId、hostId、direction、localPath、remotePath、size、result（done）、finishedAt（ms）。
- `useTransferHistoryStore`：`records`、`settings`、`recordDone(item, finishedAt)`、`remove(id)`、`clear()`、`setSettings(partial)`、`load()`；持久化格式严格校验，损坏记录丢弃。
- `TransferItemView.createdAt/finishedAt?`；`PersistedTransferItem` 同步可选 `finishedAt`（失败行保留完成时间）。
- `applyDone` done 时归档；reconcile 新/已知行 done 时归档；同 id upsert；不归档 failed。
- 加载时裁剪 done：先按 retentionDays，再按 retentionCount；settings 变更立即裁剪。
- popout 设置 history 持久化关闭，主窗口恢复默认；测试证明 popout 不写 `tk-transfer-history`。

- [ ] **Step 1: 写失败测试** —— done 归档/去重、failed 不归档、时间戳、跨重启加载、30 天/200 条裁剪、坏 JSON、popout 不写。
- [ ] **Step 2:** FAIL → **Step 3: 实现** → **Step 4:** PASS（定向 + 全量 UI/cargo/build/lint/clippy）。
- [ ] **Step 5: Commit** `feat(ui): persist completed transfer history`

## Task 2: 活动/历史视图、筛选、清理与设置

**Files:**
- Modify: `ui/src/features/sftp/TransferQueue.tsx`、`SftpContent.tsx`、`SftpPopout.tsx`（只读历史）、`ui/src/i18n/zh-CN.json`、`ui/src/styles/components.css`
- Test: `ui/src/features/sftp/__tests__/queue.test.tsx`、`resume.test.tsx`（受影响处）、`panel.test.tsx`/`sftpPopout.test.tsx`（只读）

**Interfaces:**
- 展开抽屉增加“活动/历史”切换（可用 tab/segmented control），活动视图只渲染 active states；历史视图包含已完成记录与当前 failed 行（可重试/取消）。
- 历史筛选：结果（全部/已完成/失败）、方向（全部/上传/下载）；当前 hostId 作用域固定。
- 已完成记录：单条删除；清空已完成（ConfirmDialog，应用内）；失败行不能被“清空已完成”删除，动作门禁沿用 `canRetry/canCancel`。
- 设置：保留天数/条数输入，校验正整数与合理上限；保存到 history store settings；设置变化即裁剪。
- popout 内历史只读：不显示删除/清空/设置（或禁用并说明），不得写历史键。
- 活动汇总计数、空态、错误条、键盘/aria、窄栏布局；历史时间格式与路径 ellipsis/title。

- [ ] **Step 1: 写失败测试** —— 活动排除 done/failed、历史 done+failed、筛选、删除/清空、设置校验、popout 只读、既有动作回归。
- [ ] **Step 2:** FAIL → **Step 3: 实现**（UI 加载 ui-polish）→ **Step 4:** PASS（全量 UI/cargo/build/lint/clippy）。
- [ ] **Step 5: Commit** `feat(ui): transfer history view and retention settings`

## Task 3: 实机验收

- 隔离实例；真实主机上传/下载/冲突/失败注入；活动视图不含 done/failed；历史记录跨重启保留；30/200 设置裁剪；删除/清空不影响失败/恢复行；popout 历史只读且不写历史键；深浅主题/窄栏截图。
- 报告 `docs/plans/2026-11-24-f2-report.md`；清理测试数据/进程；未完成写 BLOCKED。
- `.part` 清理（本地/远端扫描与显式删除）列为 F2b，另行计划。

## 输出与门禁

- 每 Task 独立实现/评审；Task 1 通过后派发 Task 2。
- 真实窗口验收未完成则 F2 状态 BLOCKED；jsdom 不作为历史持久化/真实 UI 门禁的替代。
- 不修改传输服务或后端 API；失败任务与恢复语义必须保持。