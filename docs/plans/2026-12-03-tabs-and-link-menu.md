# 会话页签与链接右键实施计划（v2，计划评审后修订）

- 日期：2026-12-03（2026-12-04 按计划评审修订）
- 设计：`docs/specs/2026-12-03-tabs-and-link-menu-design.md`（含 2026-12-04 裁定）
- 基线：main（v0.2.3 后，含 3fabf00）
- 工作区：`.superpowers/sdd/2026-12-03-tabs-link-menu/`
- 计划评审：独立代理报告已归档；本版关闭其必改项与 U1–U13

## Goal

页签在 30–50 个真实会话与 100 行列表规模下可发现、可切换、可管理；页签操作覆盖重连/复制/批量关闭；终端链接支持右键打开与复制，且不破坏既有终端菜单与键盘行为。

## Architecture / Tech Stack

- 前端 React 19 + zustand workspace store；共享 ContextMenu/ConfirmDialog；xterm 6 + WebLinksAddon 0.12。
- 组件：`TabBar`（条带 + 页签 + 右键菜单）、新 `TabOverflowPanel`（非模态对话框式列表）、`TerminalView` 链接右键。
- 状态：页签/会话元数据在 workspace store；批量关闭的确认状态与目标快照由 App 持有；复制/打开动作在组件层调用既有 clipboard/openExternal。

## Global Constraints

- 术语“主机/页签/分屏”；禁止原生菜单/弹窗；文案走 i18n。
- 关闭类必须走 App `handleCloseTab`（session close、指纹拒绝、传输解绑、定时器清理）；不得直接 store.closeTab。
- 不新增持久数据；URI/标题不写日志。
- UI 任务加载 `ui-polish`；深浅主题 token 不变。

## Foundation / Interaction Matrix（页签动作 × 状态）

| 状态 \ 动作 | 重新连接 | 复制名称 | 复制主机 | 关闭 | 关闭其他 | 关闭右侧 |
|---|---|---|---|---|---|---|
| established | 隐藏 | 有 | SSH 有/本地无 | 有 | >1 有 | 右侧有 |
| failed/disconnected | 有（activePane） | 有 | SSH 有/本地无 | 有 | >1 有 | 右侧有 |
| negotiating | 隐藏 | 有 | SSH 有/本地无 | 有 | >1 有 | 右侧有 |
| 本地会话 | 隐藏 | 有 | 隐藏 | 有 | >1 有 | 右侧有 |
| 分屏 | 按 activePane 状态 | 有 | 按 activePane | 关闭整页签 | >1 有 | 右侧有 |
| 0 页签 | TabBar 不渲染 | — | — | — | — | — |
| 1 页签 | 按状态 | 有 | 按 kind | 有 | 隐藏 | 隐藏 |

- 不可用条目**隐藏**，不显示 disabled（U9）。
- 右键目标=被右键页签；重连目标=该页签 activePane（U3）。
- 批量关闭按页签计数，>1 确认；分屏页签计 1（U2）。

## 计划评审判定（U1–U13）

| 编号 | 裁定 |
|---|---|
| U1 | App 持有 `batchClose = {kind, anchorTabId, targetIds}` 快照与确认；TabBar 只发意图回调 |
| U2 | 按页签 `>1` 才确认；分屏页签计 1；确认文案含“N 个页签（含分屏）……终端输出与传输将停止” |
| U3 | 先关非活动目标、后关活动目标；右键页签存活则激活它，否则右邻→左邻；0 页签焦点到台账筛选框；确认取消焦点回右键页签 |
| U4 | roving tabindex：活动 0、其余 -1；ArrowLeft/Right/Home/End 移动并激活；关闭按钮 tabIndex=-1；Delete 关闭；Ctrl+Tab 全局循环 |
| U5 | 溢出面板为非模态 `role="dialog"` + 按钮列表，`aria-current`；不用 menu |
| U6 | 终端右键保留自绘菜单，补 role/键盘/回焦；迁移共享组件列为后续 |
| U7 | Ctrl+Tab 在捕获阶段拦截并 preventDefault；终端不得收到 `\t`/`\x1b[Z`；IME/模态/覆盖层让出 |
| U8 | 溢出按钮页签数 ≥1 即显示；徽标总数量精确，>99 显示 99+，aria-label 含精确数 |
| U9 | 不可用菜单项隐藏 |
| U10 | UI 支持 100 行列表；G1 验证 30–50 活跃会话；100 活跃会话另立压力任务，不在本批承诺 |
| U11 | 面板 fixed、z-index 30（低于 overlay 40/vault 50）；alertdialog 打开时关闭面板；宽度 min(320px, 100vw-8px) 并夹紧 |
| U12 | 右键时把 URI 快照进菜单状态；hover ref 保留至 leave/重建/卸载；菜单关闭只清快照 |
| U13 | i18n 键补齐；批量确认 `confirmLabel` = 「关闭」，不用默认「删除」 |

## Task 1：页签溢出与操作

**Files**：`ui/src/features/tabs/TabBar.tsx`、新 `ui/src/features/tabs/TabOverflowPanel.tsx`、`ui/src/App.tsx`、`ui/src/features/tabs/SplitPane.tsx`（仅在需要 tabpanel id 时）、`ui/src/styles/components.css`、`ui/src/i18n/zh-CN.json`、`ui/src/features/tabs/__tests__/*`

**Interfaces**：
- `TabBarProps`：`onReconnect(tabId)`、`onClose(tabId)`、`onCloseOthers(tabId)`、`onCloseRight(tabId)`；复制动作在 TabBar 内用 `writeClipboardText`。
- 新 `TabOverflowPanel` props：`open, anchorRect, tabs, activeTabId, onSelect, onCloseTab, onClose`；内部搜索/键盘/滚动。
- App：`handleCloseOthers/Right` 计算目标并设置 `batchClose`；`ConfirmDialog` 确认后逐个 `handleCloseTab`；重连 `reconnectPane`。
- Ctrl+Tab 处理复用 App 现有全局 keydown 守卫链（vault/updatePrompt/alertdialog/overview/IME）；捕获阶段。

**Steps**：
1. 失败测试（先红）：
   - `tabOverflow.test.tsx`：30 个页签面板高度受 max-height、内部滚动、搜索 >8 出现并按标题/主机过滤、无结果空态、行内关闭不激活、当前高亮/aria-current、打开时当前项滚入可见、徽标 99+、按钮 aria-expanded；面板打开时页签被关闭列表更新；外部点击/Esc 关闭并回焦。
   - `tabKeyboard.test.tsx`：roving tabindex、ArrowLeft/Right/Home/End、Delete 关闭、Shift+F10/菜单键打开右键菜单；Ctrl+Tab/Shift 捕获切换且 `session_write` 零调用；0/1 页签边界；对话框打开时不切换；IME 组合不处理。
   - `tabContextMenu.test.tsx`：条目按矩阵隐藏（非 disabled）；重连目标 activePane；复制名称/主机写到剪贴板；关闭其他/右侧目标集合正确；>1 弹确认（文案/确认标签“关闭”/取消不关）；确认后非活动先关、活动后关；0 页签焦点落台账筛选框；右键不激活；中键关闭且无自动滚动。
   - `tabsStyles`：CSS 断言 tab-strip/overflow 面板 max-height/z-index/width 夹紧；标题 title/ellipsis。
2. 实现 TabOverflowPanel 与 TabBar 改造；aria/title/回退标题（空标题用 hostPort 或 `tabs.untitled`）。
3. App 批量关闭/确认/焦点/Ctrl+Tab。
4. `pnpm --filter ui test`、`lint`、`build` PASS。
5. Commit `feat(tabs): tab overflow menu and rich context actions`。

**Acceptance**：矩阵逐行；30 页签面板不超视口；批量关闭清理断言（session close/指纹拒绝/传输解绑/定时器）；Ctrl+Tab 不写终端。

## Task 2：终端链接右键

**Files**：`ui/src/features/terminal/TerminalView.tsx`、`ui/src/features/terminal/terminalLinks.ts`（如导出 URI 类型）、i18n、测试

**Interfaces**：
- `hoveredUriRef` 由 hover/leave 维护；右键时 `ctxLinkUri` 快照进菜单状态；`leave`/`activeId` 变化/重连重建/卸载清 ref 并关闭菜单；菜单关闭只清快照。
- 菜单顶部（快照非空）：「打开链接」→ openExternal(uri)；「复制链接地址」→ writeClipboardText(uri)；保留既有复制/粘贴/清屏/断开/重连。
- 自绘菜单补 `role="menu"/menuitem"`、打开聚焦首项、Up/Down/Home/End/Enter/Esc、关闭回焦终端。

**Steps**：
1. 失败测试：hover 后右键含链接项；openExternal/剪贴板参数；leave 后无链接项；菜单关闭后快照清空但 hover 保留可再次右键；重连/卸载清空；非链接菜单逐项不变；两个 TerminalView 实例隔离；非 http/https 不显示/不打开；剪贴板失败静默；菜单翻转。
2. 实现；`pnpm --filter ui test`/lint/build。
3. Commit `feat(terminal): link context menu with open and copy`。

## G1 真机验收

- 30–50 个真实页签（可含分屏）与 100 行合成列表；1024 窄窗与 200% 系统缩放分别截图；浅/深主题。
- 页签：条带滚轮、活动滚入、溢出面板高度/内滚/搜索/行关闭/焦点、徽标 99+、Ctrl+Tab、Shift+F10、批量关闭确认与取消、0 页签焦点、中键无自动滚动。
- 链接：鼠标报告模式（vim/tmux）、选区、分屏两终端隔离、页签切换/重连后菜单状态；打开/复制；非链接菜单回归。
- 记录打开面板/搜索/切换耗时与内存（任务管理器/CDP），30/50 页签对比；100 活跃会话不在本批承诺，另立压力任务。
- CSP 0 error；证据 `.superpowers/sdd/2026-12-03-tabs-link-menu/acceptance/`。

## 顺序与门禁

T1 → T2 → G1；实现者不评审自己的计划；本计划已由 fresh 代理评审并修订；开工前 T1 按本版对齐。
