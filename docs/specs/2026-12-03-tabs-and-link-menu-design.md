# 会话页签操作丰富度、溢出与链接右键设计

- 日期：2026-12-03
- 范围：会话页签（TabBar）操作与溢出；终端链接右键菜单
- 基线：main（v0.2.3 后）
- 术语：主机（禁“书签”）、页签、分屏；禁止原生菜单/弹窗

## 1. 页签溢出

现状：`.tab-row` 为不换行 flex，页签 `min-width:140px`，数量多时横向溢出被裁剪，无滚动、无列表入口。

设计：

- 结构改为「滚动条带 + 固定溢出按钮」：
  - `.tab-strip`：`flex:1; display:flex; overflow-x:auto; scrollbar-width:none`，`role="tablist"` 保持在滚动容器上；隐藏滚动条但保留滚动能力。
  - 页签宽度：`flex: 0 1 220px; min-width: 120px; max-width: 220px`；标签 ellipsis；状态点与关闭位固定。
  - 滚轮：鼠标垂直滚轮在条带上转为横向滚动（`deltaY` → `scrollLeft`，非 passive，阻断页面滚动）；Shift+滚轮沿用原生横向。
  - 活动页签变化（点击/溢出面板/Ctrl+Tab）时 `scrollIntoView({ block:'nearest', inline:'nearest' })`，保证新活动页签可见；条带左右可滚时显示渐变边缘提示（无新颜色 token）。
- 溢出面板（**不是**普通 ContextMenu，必须承载“多”的情况）：
  - 固定宽度 320px，`max-height: min(60vh, 480px)`，内部列表 `overflow-y:auto`；不随页签数增长撑出视口。
  - 页签数 >8 时顶部显示搜索框（自动聚焦），按标题/主机过滤；无匹配显示空态。
  - 行：状态点 + 标题 + 主机（次要文字）+ 行尾关闭按钮（复用关闭路径）；当前项高亮并标注「当前」；点击行激活并关闭面板；行尾关闭不激活。
  - 键盘：Up/Down/Home/End 移动、Enter 激活、Esc 关闭、输入框 Tab 到列表；关闭回焦溢出按钮；外部点击关闭。
  - 页签数 ≤8 时不显示搜索框，其余一致。
  - 溢出按钮显示页签总数徽标（>99 显示 99+）。
- 键盘：页签保持 Tab/Enter 激活；溢出按钮 Enter/Space 打开面板；Ctrl+Tab / Ctrl+Shift+Tab 循环切换页签（终端聚焦时也生效；不与既有 Ctrl+N/T/W/\ 冲突），切换后活动页签滚入可见。

## 2. 页签右键操作

页签 `onContextMenu`：阻止原生菜单，在光标处打开共享 ContextMenu（条目按状态裁剪）：

| 条目 | 条件 | 动作 |
|---|---|---|
| 重新连接 | 活动 pane `failed`/`disconnected` | 调用 App 统一重连（reconnectPane） |
| 复制名称 | 始终 | 写剪贴板 `pane.title`，不关闭菜单前保留成功状态？——直接关闭 |
| 复制主机地址 | `kind==='ssh'` 且 hostPort 非空 | 写剪贴板 `hostPort`；本地会话不显示 |
| 关闭 | 始终 | 走 App `handleCloseTab` |
| 关闭其他 | 页签数 >1 | 逐页签走 `handleCloseTab`（排除当前） |
| 关闭右侧 | 存在右侧页签 | 逐页签走 `handleCloseTab`（右侧全部） |

- 中键单击页签 = 关闭（`auxclick` button 1，阻止默认）。
- 右键不改变当前活动页签；菜单动作针对被右键页签。
- 关闭其他/关闭右侧必须走 App 的统一关闭路径（会话 close、指纹确认拒绝、传输解绑），不得直接调用 store.closeTab。
- **批量关闭确认**：关闭其他/关闭右侧影响页签数 >1 时，先弹应用内 ConfirmDialog：「将关闭 N 个页签及其终端会话，未保存的终端输出不会保留。」确认后逐个关闭；取消不动。影响 1 个时直接关闭（等同关闭）。
- 不新增「重命名/复制页签」等需扩展会话模型的操作（记录为后续增强）。

## 3. 终端链接右键

- TerminalView 在 WebLinksAddon 的 `hover/leave` 中记录当前悬停 URI（ref），不改变文本渲染。
- 终端 `contextmenu`：
  - 若当前悬停 URI 非空：菜单顶部增加「打开链接」「复制链接地址」，其后保留既有终端项（复制/粘贴/清屏/断开/重连）。
  - 否则保持现有终端菜单不变。
  - 「打开链接」复用 `openExternal(uri)`（http/https 白名单）；「复制链接地址」写剪贴板。
- 菜单关闭（外部点击/Esc/动作执行）清空链接上下文；链接悬停类沿用 `tk-link-hover`。
- 不新增长期链接状态；不把 URI 写入日志。

## 4. i18n / 样式

- 新增键：`tabs.overflow`（全部页签）、`tabs.current`（当前）、`tabs.reconnect`、`tabs.copyName`、`tabs.copyHost`、`tabs.closeOthers`、`tabs.closeRight`、`tabs.close`（若复用 session.close 则不加）、`terminal.ctxOpenLink`、`terminal.ctxCopyLink`。
- 样式复用 ContextMenu 与既有 token；新增 `.tab-strip`、`.tab-overflow-btn`、`.tab-count`；无新颜色 token。

## 5. 验收

1. **大量页签（如 30–50 个）**：页签收缩至 120px 后横向滚动；滚轮横滚；溢出按钮徽标显示总数（>99 为 99+）；溢出面板高度受限、内部可滚动、搜索可过滤、行内可关闭、当前项高亮；切换后活动页签自动滚入可见；面板不超出视口。
2. 页签右键：失败/断开页签可重新连接；复制名称/主机地址进剪贴板；关闭/关闭其他/关闭右侧只关闭目标，会话与传输正确解绑；右键不改变活动页签；中键关闭。
3. 终端链接：悬停 http(s) 链接右键出现「打开链接/复制链接地址」；打开走系统浏览器；复制内容正确；非链接右键保持原菜单；Esc/外部点击关闭。
4. 键盘/焦点：Tab 到页签、Enter 激活、Shift+F10 或菜单键打开页签菜单（若实现，见计划）；溢出菜单键盘可操作、关闭回焦。
5. 深浅主题、窄窗（1024）与 200% 缩放无溢出破版；CSP 控制台无新错误。

## 6. 计划评审判定（2026-12-04）

- **Ctrl+Tab**：捕获阶段拦截并 `preventDefault`，终端不得收到 Tab/Shift+Tab；IME 组合、alertdialog、更新提示、设置/总览等覆盖层打开时让出；Ctrl+Tab/Shift 首尾循环，切换后活动页签滚入可见。
- **批量关闭归属**：App 持有 `batchClose={kind, anchorTabId, targetIds}` 快照与 ConfirmDialog；TabBar 只发意图。>1 页签确认，分屏页签计 1；正文「将关闭 N 个页签（含分屏）及其终端会话，终端输出与传输将停止。」；确认按钮「关闭」。
- **关闭顺序/焦点**：先关非活动目标、后关活动目标；右键页签仍存活则激活它，否则右邻→左邻；0 页签焦点到台账筛选框；取消回焦右键页签。
- **页签键盘**：roving tabindex（活动 0、其余 -1）；ArrowLeft/Right/Home/End 移动并激活；关闭按钮 `tabIndex=-1`，页签聚焦时 Delete 关闭；Shift+F10/菜单键打开右键菜单并锚定页签；中键关闭需阻止自动滚动。
- **溢出面板**：非模态 `role="dialog"` + 按钮列表，当前项 `aria-current`；`position:fixed`、z-index 30（低于 overlay 40/vault 50）；alertdialog 或其他任何模态/覆盖层（`.overlay-backdrop`、`role="alertdialog"`、`aria-modal!=false` 的 `role="dialog"`）出现时关闭面板，焦点在面板内则回焦溢出按钮；面板打开时外部模态的 Esc 不被面板拦截；宽度 `min(320px, calc(100vw - 8px))` 并夹紧；活动页签变化滚入可见；面板打开时列表实时更新；行内关闭按钮可访问名称含标题；搜索框内 Home/End 保持光标，仅 ArrowDown/Enter/Tab 进入列表；组合态不处理；纯 `deltaY` 转横滚并 preventDefault，`deltaX`/Shift 交原生；无结果 `aria-live` 常驻可访问树（视觉隐藏）。
- **菜单条件**：不可用条目隐藏（非 disabled）；重连目标=被右键页签的 activePane；右键菜单打开期间页签集合/活动页签变化则关闭菜单。
- **标题与徽标**：页签/面板行 `title` + ellipsis；空标题回退 `hostPort`，再无则 i18n `tabs.untitled`；徽标总数量精确，>99 显示 99+，aria-label 含精确数。
- **i18n 补齐**：`tabs.overflow`、`tabs.current`、`tabs.reconnect`、`tabs.copyName`、`tabs.copyHost`、`tabs.closeOthers`、`tabs.closeRight`、`tabs.untitled`、`tabs.searchPlaceholder`、`tabs.searchEmpty`、`tabs.count`、`tabs.panelLabel`、`tabs.closeTabLabel`、`tabs.batchCloseTitle`、`tabs.batchCloseMessage`、`tabs.batchCloseConfirm`；终端 `terminal.ctxOpenLink`、`terminal.ctxCopyLink`。
- **终端右键菜单**：保留自绘 `.ctx-menu`，补 `role="menu"/menuitem`、打开聚焦首项、Up/Down/Home/End/Enter/Esc、关闭回焦终端；迁移共享 ContextMenu 列为后续。
- **链接上下文**：右键时 `ctxLinkUri` 快照进菜单状态；`hoveredUriRef` 保留至 leave/重建/卸载；菜单关闭只清快照，hover 仍可再次右键；`activeId` 变化/重连/卸载清 ref 并关闭菜单。
- **规模边界**：UI 支持 100 行列表；本轮 G1 验证 30–50 活跃页签；100 活跃会话（100 个 xterm/PTY/WebGL）另立压力任务，不在本批承诺；若后续要求 100 活跃会话为产品承诺，需用户确认并先做懒挂载/终端回收。
