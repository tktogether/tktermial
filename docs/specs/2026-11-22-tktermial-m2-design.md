# TKtermial M2 设计文档（文件与运维）

- 日期：2026-11-22
- 状态：待评审
- 前置：M1（v0.1.0-m1）+ M1.1 收口已完成；M1 设计说明见 docs/design/design-spec.md
- 决策人已定：建设切法 **A（分 4 批，沿用 M1 的"子代理实现+独立评审"流水线）**；SFTP 面板 **形态一（同屏可折叠右栏，可拖宽并记忆，快捷键开关）**

## 1. 背景与意图

M1 交付了连接管理 + 终端 + 主题的完整闭环，M1.1 补齐了首连确认、指纹、错误本地化等收口项。M2 的目标是"文件与运维"：把 SSH 会话从"能连能敲"扩展为"能传文件、能开隧道、能存常用命令"，同时吸收低成本提效项（延迟、最近/常用、拖拽、批量）。M2 完成后，产品即具备日常运维的完整动线：连 → 敲 → 传 → 通道 → 复用。

## 2. 目标 / 非目标 / 反目标

**目标**
1. 图形化 SFTP：会话同屏右栏（双栏浏览/拖拽/传输队列：并发、进度、取消、失败重试、冲突策略、断点续传 v1）。
2. 端口转发：本地/远程/动态（SOCKS5），规则 CRUD + 运行时状态 + 自动重连。
3. 快捷命令 + 动态变量；导入导出（主机/分组；凭证不导出）。
4. 吸收项：延迟徽标（握手耗时落库展示）、最近/常用虚拟组、行拖拽排序、多选+批量开标签。
5. screen/tmux 完整兼容矩阵验证（前缀键已修，矩阵=窗口操作/copy mode/断线重连配合实测）。
6. 发布工程：release 构建复测（内存/延迟）、字体子集化内嵌、xterm code-split。

**非目标**
- RDP/VNC/Telnet（M5）；AI 补全（M4）；同步/多端（M6）；笔记/MCP（M6/M7）。
- 批量执行命令（属 M5 批量运维；本批多选只做批量开标签）。
- 传输加密之外的额外进程隔离。

**反目标（出现即失败）**
- 传输队列阻塞 UI / 进度事件淹没 IPC（无节流）。
- 覆盖远端文件无冲突提示；断点续传静默损坏文件（偏移错乱无校验）。
- 端口转发规则保存成功但运行时静默失效（无状态展示）。

## 3. 约束

- 技术栈不变：Tauri 2 + tk_core（russh/russh-sftp/age）+ React；只用现有开源组件（拖拽库如需新增限 dnd-kit 或原生）。
- 性能：传输进度事件节流（≤10Hz/任务，聚合发送）；>2GB 单文件不得一次性读入内存（流式分块既有实现沿用）。
- 显示完整第一原则（spec §6）：双栏文件名完整/可调宽度；术语=主机；暗浅双主题；直角语法。
- 自动化纪律（M1.1 教训）：子代理验证与用户活动实例隔离、PID 定向、禁 viewport/emulation 注入。
- 凭证安全：导入导出不含秘密；传输队列持久化不含秘密。

## 4. 架构与契约扩展

### 4.1 core 扩展
- `SftpSession` 复用；新增：`open_target`（返回远端目录列表，含递归友好结构）、断点续传支持（记录 `{local_path, remote_path, offset}`；策略：远端同路径临时文件 `name.part` + 按 offset 续写，完成后 rename；SFTP 无 append，采用 **offset 定位写入** 续传，完成前校验大小+SHA256 可选）。
- 端口转发：`forwardOut`（-L）、`forwardIn`（-R）接线；SOCKS5 动态转发=进程内自实现最小 SOCKS5 server（仅 localhost 监听，RFC1928 无认证），~200 行，不新增第三方依赖。
- 模型扩展（serde default 向后兼容）：`Bookmark += sort_order: i64, connect_count: u64, last_latency_ms: Option<u64>`（`last_connected_at` 已有）。

### 4.2 IPC 扩展（src-tauri）
- `transfer_add(jobs: Vec<TransferJob>) -> Vec<TransferId>`；`transfer_pause/resume/cancel/retry(id)`；`transfer_list() -> Vec<TransferItem>`；事件：`transfer://progress/{id}`（{bytes, total, speed}，≤10Hz 聚合）、`transfer://done/{id}`（{ok, error?}）。
- `tunnel_create/delete/list/restart`；事件 `tunnel://status/{id}`（{state: listening|connecting|failed, reason?}）。
- `quickcmd_list/upsert/delete`（存本地 JSON）；导入导出：`config_export(path)` / `config_import(path, merge: bool)`（不含凭证）。

### 4.3 UI（形态一）
- 会话页签右侧"文件"栏：默认收起；`Ctrl+Shift+F` 开关；宽度拖拽 280-520px 记忆（localStorage tk-sftppanel-width）；内含远端目录树 + 文件列表（双栏：左本地右远端，拖拽互传）+ 底部传输队列抽屉（展开/收起、任务行=文件名/进度条/速度/操作）。
- 端口转发：连接表单内规则区（静态规则）+ 运行时会话状态区（图签扩展格或右栏第二页"隧道"）。
- 快捷命令：命令面板（`Ctrl+Shift+P` 唤起，发送到活动会话）；动态变量 `{{date}}/{{time}}/{{uuid}}/{{clipboard}}`。
- 批量：台账多选 checkbox + "连接选中"批量开标签（并发上限 5，失败行标记）。
- 最近/常用：目录虚拟组（最近=按 last_connected_at 排序前 N；常用=按 connect_count）。
- 延迟徽标：台账/图签显示 `last_latency_ms`（首次连接后回填）。
- 拖拽排序：主机/分组拖拽改变归属或顺序（写 sort_order/group_id）。

## 5. 批次计划（每批 = 设计细化 + 实施计划 + SDD 执行 + 独立复审）

| 批 | 内容 |
|---|---|
| M2a | SFTP 可见闭环：右栏双栏浏览/拖拽/队列 v1（并发 3、进度、取消、失败重试、冲突策略三选：覆盖/跳过/重命名）+ 断点续传 v1（.part+offset+完成校验） |
| M2b | 端口转发：规则 CRUD + 运行时状态 + 自动重连 + SOCKS5 本地服务 |
| M2c | 快捷命令/动态变量 + 命令面板 + 导入导出（不含凭证） |
| M2d | 吸收项（延迟徽标/最近常用/拖拽排序/多选批量）+ screen/tmux 矩阵 + release 复测 + 字体内嵌 + code-split |

## 6. 留给实施者

- 队列持久化位置（localStorage vs 独立 JSON）；进度节流具体参数；双栏虚拟滚动方案；拖拽实现（原生 DnD vs dnd-kit）；批量并发数；导入合并策略细节；SFTP 目录列表懒加载排序与过滤规则；SOCKS5 边界（仅 127.0.0.1、无认证、端口范围校验）。

## 7. 风险

- 断点续传无 append 语义，偏移续写需严格校验（大小+可选哈希），失败保留 .part 供重试。
- 弱链路大文件（10GB 级）队列恢复耗时长——进度持久化仅在暂停/失败点。
- SOCKS5 自实现安全：仅本机监听、拒绝外部绑定、连接数上限。
- 发布工程（字体/打包）在 M2d 收口，若 NSIS 首跑暴露配置问题需预留缓冲。
