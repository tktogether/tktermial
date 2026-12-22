# M2c 快捷命令、命令面板与导入导出

## Goal

提供可维护的快捷命令与动态变量，通过命令面板发送到活动会话；提供主机/分组导入导出，导入导出不包含凭证秘密。

## Architecture

- **模型**：新增 `QuickCommand { id, name, command, description?, sort_order }`；存储为本地 JSON，serde default 兼容；校验名称/命令非空、长度上限、id 唯一。
- **动态变量**：发送时解析 `{{date}}`、`{{time}}`、`{{uuid}}`、`{{clipboard}}`；未知变量拒绝发送并提示；不支持转义语法（v1）。日期/时间使用本地时区，UUID v4，剪贴板读取失败即失败。
- **发送语义**：命令面板只向活动终端会话发送；无活动会话时禁用并说明。单行命令直接发送；多行命令需确认。发送后聚焦终端；不自动重试。
- **命令面板**：`Ctrl+Shift+P` 唤起；搜索名称/命令；键盘上下/Enter/Esc；最近使用可选；焦点陷阱；不改变终端内容。
- **导入导出**：JSON 文档含版本、导出时间、主机、分组；不含凭证秘密、后端令牌、恢复码、同步密钥。主机可选携带 `credential_name` 供导入按名称匹配；不携带 `credential_id`。导入预览冲突（host:port+username）：跳过/覆盖/保留两条；分组按名称/路径映射；全量校验后一次性提交；失败回滚。
- **文件选择**：使用系统文件选择器选择导入/导出路径；应用内确认/错误提示，不使用原生消息框。
- **安全**：导入文件视为不可信输入；限制大小/条数/字段长度；路径与名称校验；导入不执行命令、不连接主机。

## Spec

- `docs/specs/2026-11-22-tktermial-m2-design.md` §4.2、§4.3、§6。
- `docs/specs/2026-11-22-interaction-recovery-ux-review.md` 导入规则。
- 既有 `session_write`、`bookmarks_*`、`groups_*`、`credentials_list`、设置与 i18n。

## Global Constraints

1. 导入导出不含凭证秘密；`credential_name` 仅用于匹配，未命中显示“未配置”，不得阻断导入。
2. 快捷命令只发往活动会话；无会话/本地会话按定义处理，不得后台建立连接。
3. 动态变量失败必须阻止发送并给出原因；不得发送半解析命令。
4. 多行命令必须确认；命令内容不写入日志、不进入传输历史。
5. 导入全量校验后一次性提交；写盘失败回滚；不产生幽灵主机/分组。
6. 无原生消息框；文件选择器仅用于选文件；术语“主机”。
7. 真实会话发送与真实导入导出为最终门禁；未实机不得 PASS。

## Review Focus

- 快捷命令增删改、排序、重名、空命令、超长、特殊字符；面板搜索/键盘/焦点/Esc。
- 变量解析：日期/时间时区、UUID 唯一、剪贴板失败、未知变量、多变量组合、命令注入边界。
- 发送：活动 pane 切换、分屏、SSH/本地会话、多行确认、断线/关闭竞态。
- 导入：版本、坏 JSON、超大文件、条数上限、分组嵌套/缺失父组、同名主机、凭据匹配、回滚。
- 导出：不含秘密、路径选择、覆盖确认、取消、磁盘失败。
- UI：窄栏、深浅主题、i18n、无原生消息框。

## Task 1: 快捷命令模型与存储

**Files:** `core/src/model.rs`（或新模型模块）、`core/src/store/*`、`src-tauri/src/store_commands.rs`、测试。
- `QuickCommand` 模型、校验、JSON 存储、CRUD、排序；旧数据兼容。
- 测试：校验、CRUD、排序、损坏文件、并发写、无秘密。
- Commit `feat(core): quick command model and store`.

## Task 2: 动态变量、IPC 与命令面板

**Files:** `core` 或 `src-tauri` 变量解析、`commands.rs`、`lib.rs`、新命令面板组件、i18n/CSS、测试。
- 变量解析纯函数 + 单元测试；发送命令/剪贴板读取；面板 UI/键盘/焦点；活动会话守卫。
- 测试：变量、未知变量、剪贴板失败、多行确认、无会话、分屏、断线。
- Commit `feat(ui,app): quick command palette with dynamic variables`.

## Task 3: 主机/分组导入导出

**Files:** 新导入导出模块、`commands.rs`、`lib.rs`、UI 对话框、i18n/CSS、测试。
- 导出 schema/版本/无秘密；导入解析、校验、预览、冲突策略、分组映射、一次性提交/回滚。
- 测试：坏文件、版本、超大、分组嵌套、同名、凭据匹配、冲突策略、写盘失败回滚。
- Commit `feat(core,ui): host and group import/export without secrets`.

## Task 4: 实机验收

- 隔离实例/测试主机；面板发送、变量、剪贴板、多行确认、断线；真实导出/导入、冲突、回滚、秘密检查；窄栏/主题；清理。
- 报告 `docs/plans/2026-11-24-m2c-report.md`。

## 输出与门禁

- 每任务独立实现/评审；导入导出与命令发送附韧性 A-E。
- 真实会话发送、真实文件导入导出、秘密不落盘为最终门禁。