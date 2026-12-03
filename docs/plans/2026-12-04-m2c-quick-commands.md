# M2c 快捷命令、命令面板与导入导出（B2-B1）实施计划

- 日期：2026-12-04
- 原计划/规格：`docs/plans/2026-11-24-m2c-quick-commands.md`、`docs/specs/2026-11-22-tktermial-m2-design.md` §4.2/4.3/6
- 定位：B2-B1；M2b 端口转发延后 B2-C，M2d 另行计划（控制器裁定）
- 基线：B2-A 完成后 main；本阶段可先做代码/测试，真实窗口验收在用户空闲后
- 计划评审：按 2026-12-03 规则，fresh 独立评审后开工

## Goal

提供可维护的快捷命令（含动态变量）、命令面板发送、主机/分组导入导出；导入导出不含任何秘密；数据格式有版本、原子写与冲突处理。

## Architecture / Tech Stack

- core：`QuickCommand` 模型 + `quick_commands.json` store（仿 BookmarkStore，schema version、serde default、原子写）。
- src-tauri：commands CRUD/reorder、变量解析、导入导出校验/提交、文件选择器（tauri-plugin-dialog）。
- UI：设置/命令面板（Ctrl+Shift+P）、快捷命令管理、导入导出对话框、预览冲突。
- 变量解析纯函数（core）：`{{date}}`/`{{time}}`/`{{uuid}}`/`{{clipboard}}`；未知变量拒绝发送。

## 数据操作矩阵（D0-D5）

**资产**

| 资产 | 形态 | 位置 | 加密 | 写入者 | 版本/备份 |
|---|---|---|---|---|---|
| quick_commands.json | JSON 文档 `{schema_version, commands[]}` | app data dir | 无秘密 | store save（CRUD/reorder） | schema_version=1；原子写；无自动备份 |
| 导入/导出 JSON | 文档 `{schema_version, exported_at, bookmarks[], groups[], quick_commands?}` | 用户选择路径 | 无凭证秘密 | 导入 apply / 导出 write | 版本拒绝未来值；导入前全量校验；失败回滚 |

**操作**：create/read/update/delete/reorder/import/export/migrate（schema 缺省）/backup（N/A，可由用户复制文件）/restore（通过导入）/cleanup（N/A）/crash（原子写）/uninstall（保留数据）。

**写路径**：quick_commands.json 单写者 store（同步锁）+ 唯一 tmp+create_new+rename；导入为一次性全量校验后提交 bookmarks/groups/quick commands，失败逐项回滚（既有 store 原子写）；不得半写。

**失败矩阵**：非法/超长/重复 id → 拒绝且不写；IO/权限 → 保留旧文件；文件损坏 → 启动隔离并提示（仿 bookmarks）；导入冲突 → 预览选择跳过/覆盖/保留两条；部分提交失败 → 回滚到导入前快照。

**秘密**：快捷命令/导入导出不含凭证秘密、令牌、恢复码；命令内容不写日志/传输历史；`{{clipboard}}` 仅内存读取，失败阻止发送；URI/命令不落报告。

**兼容**：quick_commands schema 1；缺字段默认空；导入导出版本 1；不接受未来版本；卸载保留。

## 控制器裁定

- R-B2-B-1：M2b 端口转发延后 B2-C；本计划只做 M2c；M2d 延后。
- R-B2-B-2：文件选择器采用 `tauri-plugin-dialog`（capabilities 仅 main 窗口 open/save；依赖与安全评审通过后使用）；若评审否决则回退路径输入。
- R-B2-B-3：快捷命令上限 200 条；名称 ≤100 字符、命令 ≤8000 字符、描述 ≤500；导入文件 ≤5MB、主机 ≤2000、分组 ≤500。
- R-B2-B-4：变量白名单固定四个；未知变量拒绝发送并提示；不支持转义语法（v1）。
- R-B2-B-5：多行命令必须确认；无活动会话禁用并说明；命令只发往活动会话，不后台连接。
- R-B2-B-6：导入不携带 `credential_id`；`credential_name` 仅用于匹配；未命中显示“未配置”不阻断；不导入秘密。

## Task 1：QuickCommand 模型与存储（core+commands）

- Files：`core/src/model.rs`、新 `core/src/store/quick_commands.rs`、`core/src/store/mod.rs`、`src-tauri/src/commands.rs`/`store_commands.rs`、`lib.rs`、测试。
- 接口：`QuickCommand {id,name,command,description,sort_order}`；store load/save/list/upsert/delete/reorder；schema_version=1；校验名称/命令非空、长度、id 唯一、sort_order 连续化。
- 命令：`quick_commands_list/upsert/delete/reorder`；错误结构化。
- 测试：CRUD/重排/校验/损坏隔离/原子写/并发保存；schema 未来版本拒绝。
- 提交 `feat(core): quick command store and commands`。

## Task 2：变量解析与命令面板

- Files：`core/src/quick_command.rs`（或 src-tauri 纯函数）、`ui/src/features/quick-commands/*`、App/hotkey、i18n/CSS、测试。
- 变量：date/time/uuid/clipboard；未知变量/空命令拒绝；多行确认；发送到活动会话（session_write），无会话禁用；发送后聚焦终端。
- 面板：Ctrl+Shift+P；搜索名称/命令；上下/Enter/Esc；焦点陷阱；最近使用可选（内存）。
- 测试：变量矩阵、剪贴板失败、无会话、多行确认、键盘/焦点、发送参数。
- 提交 `feat(ui): quick command panel with variables`。

## Task 3：导入导出

- Files：`src-tauri/src/commands.rs`（import/export/preview）、`ui/src/features/import-export/*`、capabilities、Cargo.toml（dialog）、i18n、测试。
- 格式：版本 1；主机/分组/快捷命令；不含 credential_id/秘密/令牌/恢复码；`credential_name` 匹配。
- 预览冲突（host:port+username）：跳过/覆盖/保留两条；分组按名称/路径映射；全量校验后一次提交，失败回滚；文件大小/条数限制。
- 文件选择器：dialog open/save；路径输入回退（若插件否决）。
- 测试：往返、版本拒绝、无秘密断言、冲突三策略、部分失败回滚、超限、损坏文件。
- 提交 `feat(ui): bookmarks and quick commands import export`。

## Task 4：验收

- 真实窗口验收延后到用户环境空闲；覆盖导入导出、命令面板、变量、多行确认、冲突、无会话、快捷键冲突、窄窗/主题；证据与清理。
- 不在本批：M2b 端口转发、M2d；远端同步。

## 顺序/门禁

T1 → T2 → T3 → T4；计划评审未闭环不得开工；实现与评审独立；数据操作门禁块附评审 prompt。
