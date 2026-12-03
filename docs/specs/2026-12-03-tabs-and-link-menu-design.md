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
  - 溢出按钮：条带右侧固定 32px 方形按钮（ChevronDown + 页签数徽标），始终在页签存在时显示；点击打开应用内菜单（共享 ContextMenu）列出全部页签（当前项标注「当前 · 」），选择即激活。菜单锚定按钮下方，近底翻转由 ContextMenu 处理。
- 键盘：页签保持 Tab/Enter 激活；溢出按钮可用 Enter/Space 打开菜单；菜单关闭回焦溢出按钮。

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

1. 打开 10+ 个页签：页签收缩至 120px 后横向滚动；滚轮横向滚动；溢出按钮显示数量，菜单列出全部页签并可切换（含当前标注）。
2. 页签右键：失败/断开页签可重新连接；复制名称/主机地址进剪贴板；关闭/关闭其他/关闭右侧只关闭目标，会话与传输正确解绑；右键不改变活动页签；中键关闭。
3. 终端链接：悬停 http(s) 链接右键出现「打开链接/复制链接地址」；打开走系统浏览器；复制内容正确；非链接右键保持原菜单；Esc/外部点击关闭。
4. 键盘/焦点：Tab 到页签、Enter 激活、Shift+F10 或菜单键打开页签菜单（若实现，见计划）；溢出菜单键盘可操作、关闭回焦。
5. 深浅主题、窄窗（1024）与 200% 缩放无溢出破版；CSP 控制台无新错误。
