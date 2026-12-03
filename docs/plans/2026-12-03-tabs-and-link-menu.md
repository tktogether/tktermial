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
- 结构：`tab-strip` 滚动容器 + `tab-overflow-btn`；页签宽度 120–220；溢出用**独立面板**（非 ContextMenu）：320px、max-height min(60vh,480px)、内部滚动、>8 页签显示搜索、行内关闭、当前高亮、键盘导航、关闭回焦。
- 活动页签变化（含 Ctrl+Tab/Ctrl+Shift+Tab）滚入可见；溢出按钮显示总数（>99 为 99+）。
- 页签右键菜单条目与条件按设计 §2；`onContextMenu` 阻止原生；中键关闭；菜单关闭回焦页签。
- 关闭其他/右侧：先统计目标页签数，>1 时应用内 ConfirmDialog 确认（文案含“未保存的终端输出不会保留”），确认后逐个走 handleCloseTab；取消不动。
- Ctrl+Tab/Ctrl+Shift+Tab 循环切换页签；切换后滚动到可见。
- App：`handleCloseOthers`/`handleCloseRight` 用现有 `handleCloseTab` 逐项关闭；重连复用 `reconnectPane(tab.id, tab.activePaneId)`。

**Steps**：
1. 失败测试：大量页签（30+）溢出面板高度受限/内部滚动/搜索过滤/行内关闭/当前高亮/自动滚入；滚轮横向滚动；Ctrl+Tab 循环；右键菜单条件（失败/断开才有重连；右侧无页签时禁用关闭右侧）；关闭其他/右侧调用次数；中键关闭；右键不激活页签。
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
