# 会话页签与链接右键实施计划

- 日期：2026-12-03
- 设计：`docs/specs/2026-12-03-tabs-and-link-menu-design.md`
- 基线：main（v0.2.3 后，含 58f01e4 文档）
- 工作区：`.superpowers/sdd/2026-12-03-tabs-link-menu/`
- 门禁：UI 任务加载 `ui-polish`；评审附地基门禁块；本批不涉持久数据（无数据操作门禁块，评审说明 N/A）

## Task 1：页签溢出与操作丰富

**Files**：`ui/src/features/tabs/TabBar.tsx`、`ui/src/App.tsx`、`ui/src/styles/components.css`、`ui/src/i18n/zh-CN.json`、`ui/src/features/tabs/__tests__/*`、必要时 `ui/src/stores/workspace.ts`（只读辅助，不改状态语义）

**Interfaces**：
- `TabBarProps` 新增：`onReconnect(tabId)`、`onCloseOthers(tabId)`、`onCloseRight(tabId)`、`onCopyName(tabId)`、`onCopyHost(tabId)` 或在 TabBar 内直接调用 `writeClipboardText`（推荐：复制动作在 TabBar 内完成，关闭/重连回传 App；避免 App 膨胀）。
- 结构：`tab-strip` 滚动容器 + `tab-overflow-btn`；页签宽度 120–220，溢出菜单用共享 `ContextMenu`（条目=页签列表，当前项前缀「当前 · 」）。
- 页签右键菜单条目与条件按设计 §2；`onContextMenu` 阻止原生；中键关闭；菜单关闭回焦页签。
- App：`handleCloseOthers`/`handleCloseRight` 用现有 `handleCloseTab` 逐项关闭；重连复用 `reconnectPane(tab.id, tab.activePaneId)`。

**Steps**：
1. 失败测试：溢出按钮出现/菜单列出全部页签并切换；滚轮横向滚动；右键菜单条件（失败/断开才有重连；右侧无页签时禁用关闭右侧）；关闭其他/右侧调用次数；中键关闭；右键不激活页签。
2. 实现结构与样式；`role`/aria（tablist 在滚动容器、溢出按钮 aria-haspopup、菜单键盘）。
3. UI 测试/lint/build。
4. 提交 `feat(tabs): tab overflow menu and rich context actions`。

## Task 2：终端链接右键

**Files**：`ui/src/features/terminal/TerminalView.tsx`、`ui/src/features/terminal/terminalLinks.ts`（如需要导出类型）、i18n、测试

**Interfaces**：
- 记录 hover URI（ref）；`contextmenu` 时若有 URI，菜单顶部加「打开链接」「复制链接地址」；动作调用 `openExternal` / `writeClipboardText`，随后关闭菜单并清空链接上下文。
- 非链接右键行为不变；链接悬停类不变；URI 不写日志。

**Steps**：
1. 失败测试：hover 后右键菜单含链接项；执行打开调用 openExternal(uri)、复制写剪贴板；leave 后右键无链接项；菜单关闭后链接项消失。
2. 实现；UI 测试/lint/build。
3. 提交 `feat(terminal): link context menu with open and copy`。

## G1 真机验收

- 独立验收代理；10+ 页签溢出/滚轮/菜单切换；右键菜单各条件与关闭路径（会话解绑）；中键；链接右键打开/复制；窄窗 1024 与 200% 缩放；CSP 无新错误。

## 顺序

T1 → T2 → G1；不并行实现。
