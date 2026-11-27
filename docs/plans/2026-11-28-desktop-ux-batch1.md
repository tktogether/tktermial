# 桌面体验批次 1 实施计划

- 日期：2026-11-28
- 设计：`docs/specs/2026-11-28-desktop-ux-batch1-design.md`（用户 2026-11-28 批准三项决策）
- 基线：main `72e4ceb`（v0.1.0 后）
- 工作区：`.superpowers/sdd/2026-11-28-desktop-ux-batch1/`
- Foundation 清单：`docs/ops/foundation.md`；本轮新增行：免主口令、托盘常驻、鼠标高亮、链接打开
- 门禁：涉数据任务（T2/T3/T4/T6）评审附数据操作门禁块 + 地基门禁块；全部评审附地基门禁块
- 版本：本轮不发布、不打标签；发布另起发布计划（发布说明需声明机器加密库不支持降级使用）

## Task 顺序与依赖

T1 → T2 → T3 → T4 → T5 → T6 → G1（串行派发；不并行）

## Task 1：双击连接选中文字修复（F1）

**Files**：`ui/src/styles/components.css`、`ui/src/features/connections/BookmarkTree.tsx`、`ui/src/features/connections/LedgerTable.tsx`（如需类名）、`ui/src/i18n/zh-CN.json`（无新增则不动）

**Interfaces**：双击连接目标（主机树条目、台账行）`user-select: none`；右键“复制”路径不受影响；不改动连接逻辑。

**Steps**：
1. 定位双击目标样式类，增加 `user-select: none`（含子节点文字元素）。
2. 全局审计同类双击交互（如表格行、卡片），一并覆盖；只读区（指纹、错误文案）保持可选。
3. UI 测试：双击类/行为断言（jsdom 层验证 class 存在与 onDoubleClick 保留）。

**验证**：`pnpm --filter ui test`、`lint`、`build`；提交 `fix(ui): suppress text selection on double-click connect targets`。

## Task 2：凭证库机器加密后端（F2 core+commands）

**Files**：`core/src/credentials.rs`（信封/嗅探/DPAPI/转换/错误）、`core/Cargo.toml`（windows-sys 特性 `Win32_Security_Cryptography`；如需 `base64` 已有依赖则复用）、`src-tauri/src/commands.rs`、`core/tests/credentials.rs`

**Interfaces**（core）：
- `create_machine(path)`；`open(path, master)` 嗅探信封（首字节 `{`）→ 机器库忽略 master；`open_machine(path)`。
- `set_master(new)`（机器→口令，≥12 校验）；`remove_master(current)`（口令→机器，验证当前口令）。
- `CredError::MachineKeyUnavailable`；既有 `Corrupt/Io/BadPassword` 语义不变。
- 信封字段与格式嗅探按设计文档；内部 VaultDoc 与 schema_version 不变；DPAPI 用固定应用熵 + CurrentUser，非 Windows 返回明确错误。

**Interfaces**（commands）：
- `vault_create(password: Option<String>)`：None → 机器库（空口令仍拒绝走口令分支）。
- `vault_status` 返回 `key_source: "none"|"passphrase"|"machine"`（命名可按现状最小调整）。
- `vault_unlock_machine()`：机器库解锁（无秘密参数）；失败映射 `machine_key_unavailable`。
- `vault_set_master(new_password)`、`vault_remove_master(current_password)`；状态门禁（Locked/Unlocked）与既有 `vault_change_master` 一致；机器库解锁失败不适用口令限速但记录日志。
- 原子写/唯一 tmp/锁序沿用既有；转换=先解密成功再覆盖。

**Steps**：信封与 DPAPI 封装（cfg(windows)）→ 嗅探与 open 分派 → 创建/解锁/两个转换命令 → 错误映射 → 单测（往返、嗅探、版本拒绝、转换失败保留旧库、错误码）→ clippy/test PASS。

**验证**：`cargo test --workspace`、`cargo clippy --workspace --all-targets -- -D warnings`（CARGO_TARGET_DIR 指向仓库外构建目录）；提交 `feat(core): machine-bound vault encryption without master passphrase`。

**评审**：独立评审附数据操作门禁块 + 地基门禁块；输出 D0–D7 核对与预期缺失清单。

## Task 3：免主口令 UI（F2 前端）

**Files**：`ui/src/features/vault/{vault.ts,VaultOverlay.tsx}`、`ui/src/features/settings/SettingsDialog.tsx`、`ui/src/App.tsx`（解锁/加载流）、`ui/src/i18n/zh-CN.json`、相关测试

**Interfaces**：创建页「不设置主口令」勾选（文案照设计）；机器库启动自动调 `vault_unlock_machine`；`machine_key_unavailable` 错误态（重试 + 既有重建入口）；设置-安全显示加密方式 + 「设置主口令」/「移除主口令」（确认对话框复用 ConfirmDialog，文案照设计）；重建确认新增加密方式选择；备份列表文案注明机器库备份仅本机本账户可恢复。文案严禁“书签”等禁用词。

**验证**：`pnpm --filter ui test`/`lint`/`build`；提交 `feat(ui): passphraseless vault create, unlock and settings`。UI 实现加载 `ui-polish`（实现模式）。

## Task 4：托盘常驻与关闭询问（F3）

**Files**：`src-tauri/Cargo.toml`（tauri features 加 `tray-icon`）、`src-tauri/src/lib.rs`、`src-tauri/src/commands.rs`（`tray_set_enabled`）、`ui/src/App.tsx`（onCloseRequested + 关闭询问 overlay）、新组件 `ui/src/features/window/CloseAskDialog.tsx`、`ui/src/features/window/closeSettings.ts`、`ui/src/features/settings/SettingsDialog.tsx`、`ui/src/i18n/zh-CN.json`

**Interfaces**：设置键与三态、询问对话框（两按钮 + 记住复选框 + Esc 取消）、tray 图标/菜单/左键还原、`tray_set_enabled`；与更新模态仲裁（`isUpdatePromptOpen`）协同——更新提示打开时关闭询问延后；更新下载中允许最小化到托盘；窗口隐藏时会话保持；单实例还原显示。

**Steps**：Rust 托盘（图标 32px、菜单、事件）→ 前端关闭拦截三态 → 询问 overlay（Esc/焦点/aria）→ 设置项 → 测试（store 三态、对话框、仲裁）。

**验证**：ui test/lint/build + cargo clippy/test；提交 `feat(app): close-to-tray with first-time ask`。

## Task 5：终端链接识别与 Ctrl+点击打开（F5）

**Files**：`ui/package.json`（`@xterm/addon-web-links` 兼容版本）、`ui/src/features/terminal/TerminalView.tsx`、`src-tauri/src/commands.rs`（`open_external`）、`src-tauri/Cargo.toml`（windows-sys `Win32_UI_Shell`）、测试

**Interfaces**：主窗/弹窗终端挂 WebLinksAddon；activator=Ctrl+左键；handler→`invoke('open_external')`；hover/leave 切容器 pointer 类；`open_external` 校验（http/https、≤2048、无控制字符）后 ShellExecuteW，失败返回结构化错误；URL 不进日志。

**验证**：ui test（activator/handler/类切换）+ cargo test（校验矩阵：非法 scheme/长度/控制字符/合法 URL）；提交 `feat(terminal): ctrl+click open links via validated shell open`。

## Task 6：鼠标晃动高亮（F4）

**Files**：`ui/src/features/cursor/CursorBeacon.tsx`、`ui/src/App.tsx` 挂载、`ui/src/features/settings/SettingsDialog.tsx`（外观开关）、`ui/src/styles/components.css`、`ui/src/i18n/zh-CN.json`、测试

**Interfaces**：按设计的晃动判定参数与信标样式（token 化）；首次提示只显示一次；设置开关 `tk-cursor-highlight`；pointer-events:none、aria-hidden、rAF 节流；与既有 overlay 层级无冲突。

**验证**：ui test（判定参数边界、提示一次、开关）+ lint/build；提交 `feat(ui): shake-to-highlight mouse beacon`。UI 实现加载 `ui-polish`（实现模式）。

## G1 真实窗口验收

- 独立验收代理；隔离实例；覆盖设计「验收标准」1–6 与 Foundation 五项；升级安装 v0.1.0→新构建验证库兼容；证据入 `.superpowers/sdd/2026-11-28-desktop-ux-batch1/acceptance/`。

## 输出与门禁

- 每任务独立实现代理 + 独立评审 + 修复轮；评审/验收 prompt 附地基门禁块，涉数据任务附数据操作门禁块。
- UI 任务加载 `ui-polish`；术语/禁用词、无原生弹窗、深浅主题逐屏检查。
- 任一 Foundation/Critical 未闭环不得进入下一任务（T3 依赖 T2、G1 收口）。
