# M2d 吸收项、终端兼容矩阵与发布工程

## Goal

完成 M2 吸收项（延迟徽标、最近/常用、拖拽排序、多选批量开标签）、screen/tmux 兼容矩阵、release 构建复测、字体内嵌与 xterm code-split；形成 Windows 端可交付构建。

## Architecture

- **模型扩展**：`Bookmark += sort_order: i64, connect_count: u64, last_latency_ms: Option<u64>`，全部 serde default 兼容旧数据。会话建立时记录握手耗时并回填；失败不阻断连接。
- **虚拟组**：目录树增加“最近”“常用”虚拟组；最近按 `last_connected_at` 排序前 N，常用按 `connect_count`；不写入真实分组，不改变主机归属。
- **拖拽排序**：主机/分组拖拽改变归属或顺序，写 `group_id`/`sort_order`；提供键盘替代（上移/下移/移入分组）；失败回滚并提示。
- **多选批量开标签**：台账多选 checkbox、全选/清空、连接选中；并发上限 5；逐项失败标记；不做批量执行命令。
- **终端矩阵**：测试主机安装 tmux/screen；验证 detach/attach、前缀、copy mode、断线重连；修复终端仿真缺陷，发行版限制登记后置。
- **发布工程**：CSP 定稿、LICENSE 定稿、NSIS 首跑、字体子集化内嵌、xterm code-split、release 内存/延迟复测。
- **安全**：批量开标签不复制凭证、不并发超限；拖拽排序不产生孤儿分组/主机；测试报告不含真实地址/口令。

## Spec

- `docs/specs/2026-11-22-tktermial-m2-design.md` §4.1、§4.3、§6.5。
- `docs/design/design-spec.md` UI 语法与性能门槛。
- 既有 `Bookmark`/`Group` store、`App.tsx` 台账、`session.rs` 握手耗时、`TerminalView`。

## Global Constraints

1. 模型字段 serde default；旧 `bookmarks.json` 可直接加载；写盘失败回滚。
2. 延迟徽标不阻断连接；耗时口径=握手开始到已建立；失败/本地会话显示“—”。
3. 虚拟组只读聚合，不改变主机归属；排序稳定、数量上限固定。
4. 拖拽排序必须有键盘替代与失败回滚；不得跨主机复制凭证。
5. 批量开标签并发 ≤5；逐项结果可见；失败不删除主机；不做批量执行。
6. screen/tmux 为人工矩阵；真实测试主机；缺陷修复后复测；Shell/发行版限制登记后置。
7. Release 构建真实首跑；CSP/字体/code-split 不得破坏终端/主题/文件栏。
8. 未实机不得 PASS；报告不含秘密与真实地址。

## Review Focus

- 模型兼容/回填/失败；延迟口径与显示；虚拟组排序/空态/与真实分组共存。
- 拖拽：分组嵌套、循环、跨组、顺序冲突、键盘替代、写盘失败回滚、焦点。
- 批量：选择/全选/过滤后全选、并发 5、失败行、关闭页签、凭证安全。
- 终端：tmux/screen 前缀、copy mode、detach/attach、断线重连、窗口尺寸。
- 发布：NSIS 安装/卸载/升级、CSP、字体、chunk、内存/延迟、启动。
- UI：窄栏响应、深浅主题、键盘/aria、术语“主机”。

## Task 1: 模型扩展与延迟徽标

**Files:** `core/src/model.rs`、`core/src/store/*`、`session.rs`、`App.tsx`、`LedgerTable`/`TitleBlock`、测试。
- 字段/兼容/回填；握手耗时；失败不阻断；显示。
- Commit `feat(core,ui): latency badge and bookmark metrics`.

## Task 2: 最近/常用虚拟组

**Files:** `BookmarkTree.tsx`、`App.tsx`、i18n/CSS、测试。
- 虚拟组、排序、空态、与真实分组共存、选择/连接。
- Commit `feat(ui): recent and frequent virtual groups`.

## Task 3: 主机/分组拖拽排序

**Files:** `BookmarkTree.tsx`、`App.tsx`、store、i18n/CSS、测试。
- 拖拽归属/顺序；键盘替代；循环防护；失败回滚。
- Commit `feat(ui): drag sorting for hosts and groups`.

## Task 4: 多选批量开标签

**Files:** `LedgerTable.tsx`、`App.tsx`、workspace、i18n/CSS、测试。
- 多选/全选/清空；连接选中；并发 5；逐项失败；凭证预检；不批量执行。
- Commit `feat(ui): multi-select batch open tabs`.

## Task 5: screen/tmux 兼容矩阵

- 测试主机安装 tmux/screen；矩阵执行；缺陷修复；报告。
- Commit 按修复内容拆分（`fix(terminal): ...`）。
- 报告 `docs/plans/2026-11-24-m2d-terminal-matrix.md`。

## Task 6: 发布工程与 release 复测

**Files:** `src-tauri/tauri.conf.json`、CSP、LICENSE、字体资源、Vite 配置、构建脚本。
- CSP/LICENSE/NSIS 首跑/字体内嵌/code-split；release 内存/延迟复测。
- Commit `chore(release): windows packaging and runtime assets`.

## Task 7: 实机验收

- 隔离实例/测试主机；延迟、虚拟组、拖拽、批量、tmux/screen、安装/升级/卸载、release 性能；清理。
- 报告 `docs/plans/2026-11-24-m2d-report.md`。

## 输出与门禁

- 每任务独立实现/评审；拖拽/批量/终端矩阵附韧性 A-E。
- screen/tmux 矩阵全项通过或登记后置；release 构建真实通过。
- M2d PASS 后 Phase 0 收口，进入 M3/M4 决策门。