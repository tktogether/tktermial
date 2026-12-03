# M2c 快捷命令与命令面板（B2-B1）实施计划 v2

- 日期：2026-12-04（计划评审后修订）
- 依据：原计划 `docs/plans/2026-11-24-m2c-quick-commands.md`、M2 设计 §4.2/4.3/6、`docs/ops/review-checklist.md` E、数据操作技能
- 范围裁定：**B2-B1 只做快捷命令（模型/管理/变量/面板/发送）**；导入导出拆到 B2-B2（另行计划，需批量 store API/导入冲突/备份回滚）；M2b 端口转发 B2-C；M2d 延后
- 基线：T1 388a876 后 main；实现可先无窗口进行，真实窗口验收待用户空闲

## 计划评审裁定（闭合 F-01…F-30 的关键项）

| 项 | 裁定 |
|---|---|
| 范围 | 导入导出移出本批（U1）；`tunnels` 等 M2b 字段不在本批；最近使用不实现（U11） |
| 管理入口 | 设置页新增「快捷命令」分区 + 文件头可见图标按钮（U2）；面板空态 CTA 指向管理 |
| 存储 | 独立 `QuickCommandsDoc {schema_version, commands}` + 独立 store，不复用 StoreDoc；唯一 tmp+create_new+rename；损坏隔离；未来版本只读提示、不隔离不覆写（F-03/F-09/U6） |
| 发送 | 存储去除末尾 CRLF；发送统一追加 `\r`；只发 established 活动 pane；发送前快照 sessionId；失败可见可重试，不吞错（F-13/U3/U4） |
| 变量 | 前端解析 date/time/uuid/clipboard（本地时区）；语法固定四个；未知/空/超长拒绝；展开后检查多行；确认摘要不显示剪贴板内容（F-14/F-15/U7） |
| 快捷键 | Ctrl+Shift+P 捕获阶段拦截并 preventDefault/stopPropagation；终端 handler 返回 false；IME/覆盖层/alertdialog/updatePrompt/总览/SFTP 面板守卫；面板打开时背景 Ctrl+N/T/W/Enter 不穿透（F-12） |
| 管理 UI | 列表/新建/编辑/删除确认/重排/空态/错误态；名称 ≤100、命令 ≤8000、描述 ≤500、200 条；重名校验、reorder id 集合完全一致、Unicode 字符计数（F-01/F-27） |
| 术语/i18n | 主机/快捷命令；全部文案 i18n；错误码映射；aria/role/焦点/IME；不显示后端原始路径/命令（F-28） |
| 验收 | 每任务失败测试先行、精确断言、命令与 DoD；真实窗口验收在用户空闲后，未实机 B2-B1 标 BLOCKED，不 PASS（F-21/U10） |

## 数据操作（quick_commands.json）

**D0 资产**：`quick_commands.json`，JSON `{schema_version:1, commands:[{id,name,command,description?,sort_order}]}`，app data dir，无秘密，store 单写者，无自动备份（可由用户复制），版本 1。

**D1 操作**：create/read/update/delete/reorder/migrate(缺版本按1)/crash(原子写)/uninstall(保留)/backup(用户复制)/restore(用户复制)/cleanup(N/A)；无导入导出/同步。

**D2 写路径**：唯一 store 锁 + 同目录唯一 tmp + create_new + flush + rename；删除/重排一次写；失败旧文件保留；不得半写。

**D3 失败**：非法名称/命令/长度/重复 id/重排集合不符 → 拒绝不写；IO/权限 → 旧文件保留；损坏 → 隔离 `.bak` 并空列表 + 通知；未来版本 → 只读提示，不隔离不写回。

**D4 秘密**：命令内容不写日志/历史/报告；`{{clipboard}}` 只读一次、失败阻止发送；展开内容不显示在确认摘要；终端发送是唯一副作用。

**D5 兼容**：schema 1；缺字段默认；未来版本拒绝写入；卸载保留；不做导入导出直到 B2-B2。

## Task 1：QuickCommand 模型与独立 store

**Files**：`core/src/model.rs`、新 `core/src/store/quick_commands.rs`、`core/src/store/mod.rs`、`src-tauri/src/commands.rs`/`store_commands.rs`、`lib.rs`、测试
- `QuickCommand {id,name,command,description?,sort_order}`；`QuickCommandsDoc` 独立；`QuickCommandStore` load/save/list/upsert/delete/reorder；校验；`reorder` 必须 id 集合完全一致；损坏隔离/通知；未来版本只读错误。
- 命令：`quick_commands_list/upsert/delete/reorder`（名称固定，更新 spec）；错误结构化。
- 测试：CRUD/重排集合不符/校验边界/原子写/损坏隔离/未来版本/并发保存；`cargo test/clippy`。
- 提交 `feat(core): quick command store and commands`。

## Task 2：管理 UI（无窗口实现）

**Files**：`ui/src/features/quick-commands/QuickCommandManager.tsx`、SettingsDialog/文件头入口、i18n/CSS、测试
- 设置页「快捷命令」分区 + 文件头图标按钮（默认浏览态可见）；列表/空态/加载/错误；新建/编辑/删除确认；重排（上/下或拖拽，键盘可操作）；校验与错误；200 条上限；重名策略（拒绝重名，提示）。
- 测试：入口可见语义、CRUD、删除确认、重排集合、空/错误态、键盘/焦点/aria、1024/主题（CSS 断言）。
- 提交 `feat(ui): quick command manager`。

## Task 3：变量、命令面板与发送

**Files**：`ui/src/features/quick-commands/{variables.ts,QuickCommandPanel.tsx}`、App/TerminalView 捕获快捷键、i18n/CSS、测试
- 变量：date `YYYY-MM-DD`、time `HH:mm:ss`、uuid v4、clipboard；固定语法（`{{date}}` 等，大小写敏感，`{{ date }}` 不支持，未知变量拒绝）；剪贴板只读一次；空/失败/超长拒绝；展开后检查多行；确认摘要只显示行数/目标，不显示展开内容。
- 面板：Ctrl+Shift+P 捕获拦截（终端 handler 返回 false、IME/覆盖层/alertdialog/updatePrompt/overview/SFTP 面板守卫）；搜索名称/命令；上下/Enter/Esc；焦点陷阱；无会话/非 established 打开但禁用并说明；本地会话允许；分屏发送活动 pane 快照；发送失败保留面板并显示原因；发送成功聚焦终端。
- 测试：变量矩阵（未知/空格/字面大括号/emoji/剪贴板失败/含换行/超长）、多行展开后确认、session_write payload 以 `\r` 结尾、无会话/断线/切 pane、快捷键零注入/背景快捷键不穿透、焦点/IME/aria。
- 提交 `feat(ui): quick command panel with variables`。

## Task 4：无窗口集成与验收准备

- 全量 UI/Rust 门禁；QuickCommand store 与 UI 集成测试；记录真实窗口项待用户空闲（BLOCKED）：入口、面板、变量、多行确认、分屏/断线、窄窗/主题。
- 输出报告/ledger；未实机不得 PASS。

## 顺序/门禁

T1 → T2 → T3 → T4；计划评审已闭环；实现/评审独立；数据操作门禁块附评审 prompt；导入导出 B2-B2 另行计划。
