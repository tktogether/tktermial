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
