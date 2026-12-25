# M3 B7（M3b-4）：会话恢复（Session Restore）细化设计文档

- 日期：2026-12-25（**Rev.2**：已闭环独立双门禁评审全部 **3 项 Critical `C-1..C-3`、8 项 Important `I-1..I-8`、4 项 Minor `M-1..M-4`** 及卸载/残余 `.tmp` 策略）
- 状态：Rev.2 已闭环评审意见，待 scoped re-review 核验后进入严格 TDD 实施
- 批次定位：M3 **B7（M3b-4：会话恢复）** — 见 [2026-11-28-m3-roadmap.md](file:///e:/Projects/TKtermial/docs/plans/2026-11-28-m3-roadmap.md)、[2026-11-24-m3-m4-scope-review.md](file:///e:/Projects/TKtermial/docs/plans/2026-11-24-m3-m4-scope-review.md)
- 实施计划：[2026-12-25-m3-b7-session-restore.md](file:///e:/Projects/TKtermial/docs/plans/2026-12-25-m3-b7-session-restore.md)
- 同步边界依据：[2026-11-24-sync-and-android-design.md](file:///e:/Projects/TKtermial/docs/specs/2026-11-24-sync-and-android-design.md)（§2、§4.2：终端输出 / `scrollback` / 会话状态 **永久排除同步**；Task 4 明文增补 `session-restore/`）
- 约束声明：本文档仅做设计与计划冻结，不修改任何 `core/`、`src-tauri/`、`ui/` 源码，不执行 git 提交/暂存；**零新增第三方依赖**（`core/Cargo.toml`、`src-tauri/Cargo.toml`、`Cargo.lock`、`ui/package.json` 零修改）。

---

## 0. 关键架构决策（`D-SR-1..D-SR-6`）

| 编号 | 决策主题 | 最终方案 | 核心理由 |
|---|---|---|---|
| **D-SR-1** | 依赖策略（`@xterm/addon-serialize` 实查与零依赖裁定） | **不安装 `@xterm/addon-serialize`**，零新增第三方依赖。基于 `@xterm/xterm@6.0.0` 官方公开 `term.buffer.normal`（`IBuffer` / `IBufferLine` / `IBufferCell`）编写轻量、有界、白名单输出的纯 TS [`terminalSerializer.ts`](file:///e:/Projects/TKtermial/ui/src/features/terminal/terminalSerializer.ts)。 | 实查 [ui/package.json](file:///e:/Projects/TKtermial/ui/package.json) 与 `ui/node_modules/@xterm/` 均无 `addon-serialize`，npm 本地缓存亦无该包。自研纯 TS 方案零 manifest 改动、仅输出安全视觉 SGR、天然防 `DA1`/`DSR`/`OSC` 注入与超限 OOM（详细对比见 §1.3）。 |
| **D-SR-2** | 恢复作用域与隐私边界（场景 A + 场景 B 裁定） | 采用 **「双层受控恢复」**：<br>• **场景 A（默认开启、纯内存）**：断线/重连后保留旧终端 `normal buffer` 快照并按 `paneId` 索引；重连建立新 `session_id` 时提供清晰的「恢复历史 / 清空重来」入口及分隔线 `── 会话已重新连接，以下为新输出 ──`。<br>• **场景 B（默认关闭、用户显式 opt-in 本地快照）**：支持在 `<app_data_dir>/session-restore/` 保存有界本地磁盘快照（手动「保存恢复快照」+ `ask`/`exit` 关窗尽力 flush，**严禁高频后台定时落盘**），仅供重启后手动恢复。 | 终端历史可能含用户刚看到的密码/Token/生产日志，**默认落盘绝对不可接受**；采用“默认仅内存 + opt-in 明文磁盘快照 + 诚实隐私提示 + 永不同步 + 一键清除 + `exit_from_tray`/强杀诚实边界”兼顾路线图期待与安全底线。 |
| **D-SR-3** | 快照键控与 StrictMode 幂等消费（`C-1`、`C-2`） | 内存快照必须以 **`paneId`** 存入独立纯内存 Zustand store（`sessionRestoreStore.ts`）；挂载时用 **`peekPending(paneId)`** 读取并回放，**仅在 `term.write` 回调完成（或 `2000ms` 超时兜底）且 `!disposed && !locked` 时才调 `consumePending(paneId)`**。`SplitPane.tsx:148-180` 透传 `paneId={pane.id}` 与 `bookmarkId={pane.bookmarkId}`。 | ① [App.tsx:1609](file:///e:/Projects/TKtermial/ui/src/App.tsx#L1609) `startPaneReconnect` 调 [workspace.ts:299](file:///e:/Projects/TKtermial/ui/src/stores/workspace.ts#L299) `setPaneNegotiating` 会将 `pane.sessionId` 置 `null` 并**卸载 `<TerminalView>`**，存在 `useRef` 必丢；② `<StrictMode>` 双挂载若挂载即消费，第 2 次挂载会丢失快照！ |
| **D-SR-4** | 防控制序列反写远端 PTY（双层白名单防火墙，`I-3`、`M-4`） | **序列化端 + 回放端 + Rust 磁盘加载端**三处均执行严格白名单清洗（仅允许可读文本 + 安全视觉 SGR `ESC[...m`，参数 `<= 64` 字节且分号参数 `<= 16` 个 + `\r\n`）；回放严格置于 **`bound.attachInput(term)` 与 `bound.attach()` 之前**，且等待 `term.write(payload, cb)` 完成后才开放 PTY 输入与实时输出！ | `term.write` 若写入未清洗的 `ESC[6n`（DSR）、`ESC[c`/`ESC[>c`（DA1/DA2）、`OSC 10/11/12;?` 或 `OSC 52`，xterm 会自动经 `onData` 向远端 SSH PTY 回发响应字节或篡改剪贴板；64B/16 参数上限确保 37 字节合法组合 RGB+修饰 SGR 零误杀。 |
| **D-SR-5** | 三零隔离边界（远端 PTY / 日志 / Shell 集成） | 恢复内容：**① 绝不发往 SSH 远端 PTY**（仅本地 `term.write`）；**② 绝不写入 `SessionLogService`**（日志旁路在后端 `spawn_emitter`，前端本地回放天然零污染）；**③ 绝不喂给 `ShellIntegrationController`**（回放期间启用 `setReplaying(true)` 且已剥离全部 `OSC 133`）。 | 杜绝重连后产生假命令块、重复/脏会话日志与远端异常回显。 |
| **D-SR-6** | 应用锁门禁与损坏恢复（`C-3`、`I-5`、`I-7`） | 场景 B 全部 **7 个新增 IPC**（含 `session_restore_reset_config`）全量加入 `APP_LOCK_GATED_COMMANDS`（**`10 / 98 / 108` → `10 / 105 / 115`**）且全部**入口 + 异步 I/O 返回前双 `ensure_unlocked()?`**；损坏配置禁静默覆写，须经 `reset_config` 备份 `.bak-corrupt-*`；`delete` 与 `clear_all` 在关闭/损坏态**仍放行**以保障隐私退出权。 | 与 M3 B4（`app_lock`）/ M3 B6（`session_log` + `fs_guard`）安全基线 100% 对齐。 |

---

## 1. 目标、非目标与已核验代码/依赖基线

### 1.1 目标
1. **零新增依赖纯 TS 序列化与安全回放**：精准读取 `term.buffer.normal`，保留前/背景色（默认、ANSI 256 调色板、TrueColor RGB）、9 个 SGR 标志（`xterm.d.ts` 返回 `number`，用 `!== 0` 转换，`M-1`）、CJK 全角 2 列与 `isWrapped` 软折行、相对滚动位置 `viewportY`；彻底剔除 `alt buffer` 与所有非 SGR 控制/查询序列。
2. **断线/重连无感历史恢复（场景 A，默认开启）**：兼容 `App.tsx` 真实重连（卸载/重挂载 `<TerminalView>`）、`<StrictMode>` 双挂载与独立挂载 `activeId` 换绑，提供分隔线与「恢复历史 / 清空重来」入口。
3. **可选本地持久化快照（场景 B，默认关闭）**：严格 opt-in、诚实明文与退出边界提示、仅存后端校验后的 `bookmark_id`/`kind`/`label` 占位元数据（零地址/口令/密钥/Cookie）、有界配额（≤512 KiB / ≤2000 行 / ≤10 个快照，全序 FIFO）、`fs_guard` + `write_atomic`、损坏备份重置与目录定位按钮、隐私退出放行清除。
4. **严格隔离与 M3 B4 门禁闭环**：100% 防 `DA1`/`DSR`/`OSC` 反写 PTY、零污染 `SessionLogService` 与 `ShellIntegrationController`、零 `localStorage` 存终端输出、全部 7 个新增 IPC 接入静态与运行期双 `ensure_unlocked()` 断言（`10 / 105 / 115`）。

### 1.2 非目标（Expected-but-Missing 明确排除）
- **不做** 默认开启的后台自动磁盘持久化或周期性定时抓快照。
- **不做** `exit_from_tray`、强制结束进程、系统关机与崩溃路径下的自动退出 flush（诚实标注于 §3.3.1 与 UI 提示，`I-2`）。
- **不做** 终端输出、`scrollback`、恢复快照的跨端同步或 M2c 导入导出（永久排除）。
- **不做** `localStorage` / `sessionStorage` 存储任何终端滚动文本或快照元数据。
- **不做** `term.buffer.alternate`（vim/tmux/less/htop 等全屏替代缓冲区）序列化或状态恢复。
- **不做** 恢复远端 shell 环境变量、当前工作目录、`ssh` 会话上下文或运行中命令。
- **不做** `@xterm/addon-serialize` 引入、不做 `core/Cargo.toml` / `src-tauri/Cargo.toml` / `Cargo.lock` / `ui/package.json` 改动。
- **不做** 新的设置侧栏分区：统一复用 B6 既有的「终端增强」（[`TerminalEnhanceSection.tsx`](file:///e:/Projects/TKtermial/ui/src/features/settings/TerminalEnhanceSection.tsx)）。

### 1.3 `@xterm/addon-serialize` 实查结果与方案对比

实查仓库与本机环境：
- [ui/package.json](file:///e:/Projects/TKtermial/ui/package.json)：`@xterm/xterm: 6.0.0`、`@xterm/addon-fit: 0.11.0`、`@xterm/addon-web-links: 0.12.0`、`@xterm/addon-webgl: 0.19.0`；**未声明 `@xterm/addon-serialize`**。
- `ui/node_modules/@xterm/`：仅存在 `addon-fit`、`addon-web-links`、`addon-webgl`、`xterm` 4 个目录；**不存在 `addon-serialize`**。
- npm 本地缓存（`E:\Program Files\nodejs\node_cache`）：**无 `@xterm/addon-serialize` 缓存**。

| 维度 | `@xterm/addon-serialize`（不采用） | 自研纯 TS `terminalSerializer.ts`（**推荐采用**） |
|---|---|---|
| 依赖策略 | 需新增第三方依赖，改动 `ui/package.json` 与 lockfile | **零新增依赖**，完全复用 `@xterm/xterm@6.0.0` 公开 `IBuffer` API |
| 包体增量 | 需引入完整 addon（含 VT/modes/alt/OSC 处理） | 极轻量纯函数模块（~250–350 行 TS），tree-shakable |
| 安全可控性（防 `DA1`/`DSR`/`OSC` 反写） | 序列化结果需额外二次清洗（防 OSC 8/modes/私有序列误回放） | **天生白名单输出**：只构造纯文本 + 受限 SGR `ESC[...m` + `\r\n`，零查询/零模式/零 OSC |
| `alt buffer` 隔离 | 需显式传参并留意 alternate 切换逻辑 | 强制只读 `term.buffer.normal`，永不触碰 `alternate` |
| CJK 全角与 `isWrapped` | 官方支持 | 公开 API 直接可用：`cell.getWidth() === 0` 跳过尾列、`!nextLine.isWrapped` 输出 `\r\n`、`buf.getNullCell()` 复用零 GC |
| 行数 / 字节上限截断 | 需事后截断（可能切断转义序列或 UTF-8/SGR 状态） | 序列化过程中**按完整逻辑行倒序采集**至 `2000` 行 / `512 KiB` 上限，绝不截断转义或字符 |
| 可测试性 | 依赖真实 xterm 实例或重型 stub | 纯函数输入 `IBuffer` 接口，jsdom 下 100% 边界单测覆盖 |

**裁定**：采用自研纯 TS `terminalSerializer.ts`（`D-SR-1`）。

### 1.4 已核验源码锚点

| 核查点 | 真实文件与行号 | 对本设计的约束 |
|---|---|---|
| xterm 构造与 `scrollback` | [TerminalView.tsx:412-419](file:///e:/Projects/TKtermial/ui/src/features/terminal/TerminalView.tsx#L412-L419) | 已启 `allowProposedApi: true`；**未显式设置 `scrollback`**（xterm 6.0.0 默认 `1000` 行）。上限设 `2000` 行 / `512 KiB`，兼容默认与未来扩展。 |
| `xterm.d.ts` `IBuffer` / `IBufferCell` | `ui/node_modules/@xterm/xterm/typings/xterm.d.ts` L1503-1735 | 9 个样式方法（`isBold`/`isItalic`/`isDim`/`isUnderline`/`isBlink`/`isInverse`/`isInvisible`/`isStrikethrough`/`isOverline`）**返回值类型均为 `number`**，实现时必须使用 `!== 0` 转换（`M-1`）。 |
| 真实重连卸载路径 | [App.tsx:1609-1628](file:///e:/Projects/TKtermial/ui/src/App.tsx#L1609-L1628) → [workspace.ts:299-313](file:///e:/Projects/TKtermial/ui/src/stores/workspace.ts#L299-L313) → [SplitPane.tsx:148-180](file:///e:/Projects/TKtermial/ui/src/features/tabs/SplitPane.tsx#L148-L180) | `setPaneNegotiating` 将 `pane.sessionId = null`，**会卸载 `<TerminalView>`**。内存快照必须按 `paneId` 存组件外 store，并从 `SplitPane.tsx` 透传 `paneId={pane.id}` 与 `bookmarkId={pane.bookmarkId}`（`C-2`）。 |
| 独立重连路径 | [TerminalView.tsx:903-927](file:///e:/Projects/TKtermial/ui/src/features/terminal/TerminalView.tsx#L903-L927) | 无 `onReconnect` 时直接 `setActiveId(newId)` 触发 `useEffect(..., [activeId])` 重建 `Terminal` 实例。 |
| 输出绑定与 `attachInput` 时序 | [TerminalView.tsx:701-741](file:///e:/Projects/TKtermial/ui/src/features/terminal/TerminalView.tsx#L701-L741) & [session.ts:552-555](file:///e:/Projects/TKtermial/ui/src/features/terminal/session.ts#L552-L555) | 历史回放必须在 `bound.attachInput(term)` 与 `bound.attach()` **之前**完成 `term.write(payload, cb)`。 |
| `ShellIntegrationController` | [shellIntegration.ts:295-372](file:///e:/Projects/TKtermial/ui/src/features/terminal/shellIntegration.ts#L295-L372) | 最小增补 `setReplaying(flag: boolean)` 并在 `handleOsc133` 入口守卫 `if (this.replaying) return true`。 |
| 关窗与托盘退出路径（`I-2`） | [App.tsx:402-415](file:///e:/Projects/TKtermial/ui/src/App.tsx#L402-L415)、[App.tsx:460-471](file:///e:/Projects/TKtermial/ui/src/App.tsx#L460-L471)、[tray.rs:126](file:///e:/Projects/TKtermial/src-tauri/src/tray.rs#L126) | `onCloseRequested` 处理 `closeMode === 'exit'` / `'ask'`（可 `preventDefault()` 尽力 flush 后 `destroyWindow()`）；托盘菜单直接走 `tray.rs:126` `exit_from_tray`，不触发前端退出回调。 |
| 锁屏清理分工（`M-2`） | 后端 [commands.rs:908-935](file:///e:/Projects/TKtermial/src-tauri/src/commands.rs#L908-L935) & 前端 [App.tsx:3159-3170](file:///e:/Projects/TKtermial/ui/src/App.tsx#L3159-L3170) | 后端 `lock_vault_and_teardown` 负责在 `lock_vault_on_lock == true` 时停日志/停隧道/关会话/暂停传输/锁回凭证库；前端 `App.tsx:3159-3170` 响应 `appLocked && !wasLocked` 清理内存 store（`monitor`/`commandBlocks`/`sessionLog`/`highlight`）并需同步调 `useSessionRestoreStore.getState().clearOnLock()`。 |
| `CommandBlocksBar` 可见性（`M-3`） | [CommandBlocksBar.tsx:83](file:///e:/Projects/TKtermial/ui/src/features/terminal/CommandBlocksBar.tsx#L83) | 现行 `const visible = blocks.length > 0 || showLogSection`，需改为 `blocks.length > 0 || showLogSection || restoredNotice !== null`。 |
| IPC 门禁基线（`C-3`） | [app_lock.rs:47-170,1066](file:///e:/Projects/TKtermial/src-tauri/src/app_lock.rs#L47-L170) & [commands.rs:19045-19090](file:///e:/Projects/TKtermial/src-tauri/src/commands.rs#L19045-L19090) & [lib.rs:214-222](file:///e:/Projects/TKtermial/src-tauri/src/lib.rs#L214-L222) | 现行 **`10 / 98 / 108`**（`static_handler_classification_covers_all_108_commands`）。新增 **7 项**后为 **`10 / 105 / 115`**。 |
| 共享安全文件守卫与原子写 | [fs_guard.rs:1-250](file:///e:/Projects/TKtermial/core/src/fs_guard.rs#L1-L250) & [credentials.rs:707](file:///e:/Projects/TKtermial/core/src/credentials.rs#L707) | 复用 `ensure_not_reparse_file`、`ensure_not_reparse_dir`、`ensure_no_reparse_ancestors`、`backup_and_remove_file_with`、`has_forbidden_path_chars` 及 `pub(crate) fn write_atomic`。 |

---

## 2. 方案对比与作用域裁定（`D-SR-2`）

| 方案 | 断线重连恢复 | 跨应用重启恢复 | 新增 IPC / 门禁 | 隐私与风险 | 结论 |
|---|---|---|---|---|---|
| 方案 1：仅纯内存（场景 A） | 支持 | 不支持 | `0`（维持 `10/98/108`） | 零磁盘明文风险 | 可作最小阶段；路线图跨重启可用性不足 |
| **方案 2：场景 A（默认开，纯内存）+ 场景 B（默认关，opt-in 本地快照）** | **支持** | **支持（用户显式开启并手动保存/`ask`/`exit` 关窗尽力保存）** | **`+7`（升为 `10/105/115`）** | 默认零落盘；开启后诚实明文与退出边界告警 + 有界配额 + `fs_guard` + 损坏备份重置 + 锁屏全清 + 永不同步 | **推荐采用** |
| 方案 3：默认开启自动落盘 | 支持 | 支持 | `+7` | **高危**：静默明文保存密码/Token/生产日志，违反安全基线 | **明确拒绝** |

---

## 3. 核心架构与数据流

### 3.1 `terminalSerializer.ts` 纯 TS 序列化与白名单清洗

输出数据结构（纯内存与 IPC 载荷同构）：

```ts
export const MAX_RESTORE_LINES = 2000
export const MAX_RESTORE_BYTES = 512 * 1024 // 512 KiB（UTF-8 字节上限）

export interface TerminalRestoreSnapshot {
  version: 1
  contentAnsi: string
  cols: number
  rows: number
  scrollOffsetFromBottom: number
  lineCount: number
  truncated: boolean
  capturedAtUnixMs: number
}
```

#### 3.1.1 序列化算法要点
1. **缓冲区锁定**：始终读取 `const buf = term.buffer.normal`（严禁读取 `term.buffer.active` 或 `term.buffer.alternate`）。
2. **空白判定与尾空行裁剪（`I-8`）**：从 `buf.length - 1` 向上裁剪纯空白且默认属性的空行；**若裁剪后全部为空或仅含空白字符，返回 `null`（不抓取空快照！）**。
3. **倒序采集逻辑行 + 严格上限**：
   - 使用 `buf.getNullCell()` 复用单个 `IBufferCell` 遍历；
   - 按完整逻辑行（连续 `isWrapped === true` 视作一组）倒序采集，最多 `2000` 行 / `512 KiB`（UTF-8 字节）；超限停止更早行并置 `truncated = true`。
4. **CJK 全角与 `isWrapped` 软折行**：
   - `cell === undefined || cell.getWidth() === 0`（宽字符占位尾列）→ 跳过；
   - `cell.getChars()` 逐字符剔除全部 C0（`0x00..=0x1F`）、`0x7F`、C1（`0x80..=0x9F`）及 Bidi 覆写/隔离符（`\u{202A}..\u{202E}`、`\u{2066}..\u{2069}`、`\u{200E}`、`\u{200F}`）；
   - 仅在 `!nextLine.isWrapped` 时关闭样式并输出 `\r\n`；
   - 行尾无背景色/反显/下划线/删除线/上划线的普通空格允许 right-trim。
5. **最小差异 SGR 编码（`M-1`）**：
   - `xterm.d.ts` 中 `isBold` / `isDim` / `isItalic` / `isUnderline` / `isBlink` / `isInverse` / `isInvisible` / `isStrikethrough` / `isOverline` 均返回 `number`，**必须以 `!== 0` 转换为 `boolean`**；
   - 颜色模式：`default` (`39`/`49`)、`palette 0..7` (`30..37`/`40..47`)、`8..15` (`90..97`/`100..107`)、`16..255` (`38;5;N`/`48;5;N`)、`RGB` (`38;2;R;G;B`/`48;2;R;G;B`)；
   - 结尾非默认样式必补 `ESC[0m`。

#### 3.1.2 独立双端白名单清洗器 `sanitizeRestoreAnsi` / `sanitize_restore_ansi`（`I-3`、`M-4`）

在 **TS（`terminalSerializer.ts`）** 与 **Rust（`core/src/session_restore.rs`）** 实现 100% 同构的状态机白名单过滤，并**共用同一组对抗测试向量**（`M-4`）：

- **允许**：
  - 可读 Unicode 字符（完整保留 UTF-8 汉字如 `'服'` `[0xE6, 0x9C, 0x8D]`，严禁将孤立 `0x9C` 续字节误判为 C1 ST）；
  - `\r\n`（单独 `\n` 归一化为 `\r\n`，单独 `\r` 丢弃）；
  - 合法视觉 SGR `ESC [ <params> m`：**`<params>` 仅含 `[0-9;]`，字节长度 `<= 64` 且分号分隔参数个数 `<= 16`（`I-3`）**，确保合法 37 字节组合 `1;3;4;38;2;255;255;255;48;2;255;255;255` 零误杀；每个 SGR 子指令属于安全视觉集合（`0, 1..=5, 7..=9, 21..=25, 27..=29, 30..=37, 39, 40..=47, 49, 53, 55, 90..=97, 100..=107, 38;5;0..=255, 48;5;0..=255, 38;2;0..=255;0..=255;0..=255, 48;2;0..=255;0..=255;0..=255`）。
- **强制剥离（绝不透传给 `term.write`）**：
  - `ESC[6n`、`ESC[5n`（DSR）、`ESC[c`、`ESC[>c`、`ESC[=c`（DA1/DA2/DA3）、`ESC Z`（DECID）、`ESC[?u`（kitty 键盘查询）；
  - `ESC[2J`、`ESC[H`、`ESC[?1049h`（清屏/定位/alt buffer）；
  - 全部 `OSC`（`OSC 133`/`52`/`10`/`11`/`12`/`8`，`BEL` / `ESC \` / `U+009C` 终结，上限 `4096B`）；
  - 全部 `DCS` / `APC` / `PM` / `SOS`（`ESC \` / `U+009C` 终结，上限 `4096B`，`BEL` 不提前闭合）；
  - 单字符 `ESC`、`Charset`、`BEL`、其余 C0/C1 与 Bidi 覆写/隔离符；
  - 未闭合 `OSC`/`DCS`/`APC`/`PM`/`SOS`（`4096B`）或 `CSI`（`64B`）自动复位 `Normal`，不吞噬后续正文。

### 3.2 场景 A：断线/重连恢复流程（默认开启、纯内存，`C-1`、`I-1`、`I-8`）

```mermaid
sequenceDiagram
  participant User as 用户 / 自动重连
  participant App as App.tsx / workspace
  participant Store as sessionRestoreStore (纯内存)
  participant TV as TerminalView (旧/新实例)
  participant XTerm as xterm.js (local)
  participant SSH as 后端 SessionService / PTY

  SSH-->>TV: session://closed (断线)
  TV->>Store: savePending(paneId, serializeNormalBuffer(term)) (守卫 !locked && !clearedByUser)
  User->>App: 点击「重连」或自动重连
  App->>App: startPaneReconnect -> setPaneNegotiating (卸载旧 TerminalView)
  App->>SSH: session_open (新 session_id)
  SSH-->>App: 返回新 session_id
  App->>TV: setPaneSession (挂载新 TerminalView, 传入 paneId + bookmarkId)
  TV->>Store: peekPending(paneId) -> 读取但不立即删除 (防 StrictMode 双挂载丢历史!)
  Note over TV,XTerm: 【严格顺序防反写 PTY】
  TV->>TV: shellCtrl.setReplaying(true)
  TV->>XTerm: term.write(sanitize(snapshot) + separator, callback)
  XTerm-->>TV: callback() 完成 (含 2000ms 超时兜底)
  alt !disposed && !locked
    TV->>Store: consumePending(paneId) (此刻才删除!)
    TV->>XTerm: 恢复 viewportY (baseY - scrollOffsetFromBottom)
    TV->>TV: shellCtrl.setReplaying(false)
    TV->>SSH: bound.attachInput(term) (此刻才绑定 onData -> session_write!)
    TV->>SSH: bound.attach() (此刻才放行远端实时输出!)
    TV->>TV: 显示顶部「已恢复历史 · 清空」提示条
  else StrictMode 首次卸载 / 锁屏
    Note over TV,Store: 保留 pending 供 StrictMode 第二次挂载消费; 若因锁屏则 clearOnLock() 已清空
  end
```

#### 关键防护规则
1. **StrictMode 双挂载安全（`C-1`）**：`TerminalView` 挂载期只调 `peekPending(paneId)`，**仅在 `term.write` 回调（或 `2000ms` 超时）且 `!disposed && !useAppLockStore.getState().status?.locked` 时调 `consumePending(paneId)`**。
2. **用户清空守卫（`I-8`）**：`TerminalView` 维护 `clearedByUserRef`；用户点击断线横幅「清空输出」或恢复栏「清空」时置位为 `true` 并调 `term.clear()` + `clearPane(paneId)`，后续 `onClosed`/cleanup 一律跳过 `savePending`。
3. **锁屏防异步写回（`I-1`）**：`sessionRestoreStore.savePending` 入口与 `TerminalView` 捕获两处**双重检查** `if (useAppLockStore.getState().status?.locked === true) return`；cleanup 中严守：`先校验 !locked && !clearedByUserRef.current && 非空内容 → capture → 最后 term.dispose()`。
4. **内存总量护栏**：`sessionRestoreStore` 纯内存最多同时保留 **`MAX_MEMORY_PANES = 20`** 个 `paneId` 快照（LRU/最旧淘汰）。
5. **新会话交互**：
   - 断线重连分隔线：`── 会话已重新连接，以下为新输出 ──`（若 `truncated`，附 `（已保留最近 2000 行 / 512 KiB）`）。
   - 断线横幅（`disconnect !== null`）：保留「重连」，右侧新增「清空输出」。
   - 重启快照（场景 B）：**绝不自动灌入新会话**，仅用户手动点击右键菜单/设置页「恢复」后安全回放。

### 3.3 场景 B：可选本地磁盘快照（默认关闭、严格 opt-in）

#### 3.3.1 存储布局、校验契约与卸载/残余 `.tmp` 策略
- 目录：`<app_data_dir>/session-restore/` 及子目录 `snapshots/`。
- **绝不写入**：`bookmarks.json`、`vault.json`、`highlight_rules.json`、`localStorage`、`sessionStorage`、诊断包或同步空间。
- 配置文件 `<app_data_dir>/session-restore/config.json`（`schema_version: 1`、`#[serde(deny_unknown_fields)]`、≤4 KiB）：
  ```json
  { "schema_version": 1, "persist_enabled": false }
  ```
  - 缺失 → `(ConfigLoadState::Missing, false)`。
  - 损坏 / 未知版本 / symlink / reparse / >4 KiB → **fail closed**（对应错误态 + `false`），**原文件不动**；`session_restore_set_enabled` 拒绝并返回 `config_corrupt`（`C-3`），必须经 `session_restore_reset_config` 备份为 `config.json.bak-corrupt-<unix_ms>[-<n>]` 后写回默认 `false`。
- 单快照文件 `<app_data_dir>/session-restore/snapshots/<uuid>.json`（`#[serde(deny_unknown_fields)]`、≤`576 KiB`）：
  ```json
  {
    "schema_version": 1,
    "id": "550e8400-e29b-41d4-a716-446655440000",
    "kind": "ssh",
    "bookmark_id": "11111111-2222-3333-4444-555555555555",
    "label": "生产跳板机",
    "cols": 120,
    "rows": 36,
    "scroll_offset_from_bottom": 0,
    "line_count": 412,
    "truncated": false,
    "saved_at_unix_ms": 1766660000000,
    "content_ansi": "..."
  }
  ```
  - **后端强制身份与元数据校验（`C-2`、`I-4`）**：
    - `id`（UUID v4）与 `saved_at_unix_ms` **一律由后端生成**（忽略前端传入）；
    - `kind == "local"` 时 **`bookmark_id` 必为 `None`**（传入 `Some` 拒 `InvalidPayload`）；`kind == "ssh"` 时若为 `Some` 必为合法 UUID；
    - `label` 剥离全部 C0/C1/Bidi/零宽字符并按 codepoint 截断至 `≤ 48`。
  - **精确超限与裁截契约（`I-4`）**：
    - 输入原始 `content_ansi > 576 KiB` → 直接拒绝 `PayloadTooLarge`（防内存放大）；
    - 经 `sanitize_restore_ansi` 清洗后若超 **`512 KiB`（UTF-8 字节）** 或 **`2000` 行** → **从头部按完整逻辑行裁剪最旧内容**（单行本身超 `512 KiB` 时使用**手写 MSRV 1.90 兼容 UTF-8 字符边界回退**，不依赖 unstable `floor_char_boundary`），并置 **`truncated = true`**。
  - **全序 FIFO 淘汰与损坏计数（`I-4`）**：
    - 总数上限 **`MAX_RESTORE_SNAPSHOTS = 10`**；淘汰严格按 **`(saved_at_unix_ms, id)` 升序全序**删除最旧合法 `<uuid>.json` 普通文件；
    - `list_snapshot_metas` 返回 `(Vec<SessionRestoreMeta>, skipped_corrupt_count: u32)`（跳过损坏/reparse 文件并透传给前端提示）。
  - **隐私退出保障（`I-5`）**：
    - `session_restore_delete` 与 `session_restore_clear_all` 在 **`persist_enabled == false` 及 `config_corrupt` 状态下均必须放行**（仍强制校验已解锁与 UUID / `fs_guard`）。
  - **保存触发时机与诚实退出边界（`I-2`）**：
    - 仅 `persist_enabled === true` 且未锁屏时生效（后端强拒 `persist_enabled === false` 的 `session_restore_save`）；
    - 手动触发：终端右键菜单「保存恢复快照」；
    - 关窗尽力 flush：`App.tsx:402`（`onCloseRequested`）当 `closeMode === 'exit'` 时，经防重入标志 `exitFlushingRef` 先 `event.preventDefault()` → 尽力并发 flush（`1500ms` 超时）→ `destroyWindow()`；`handleCloseAskExit`（`App.tsx:460`）同样在 `destroyWindow()` 前尽力 flush（`1500ms` 超时）；
    - **诚实边界声明**：**`tray.rs:126` `exit_from_tray`、强制结束进程、系统关机与崩溃路径不支持自动退出 flush**（设计文档与 UI 文案均明确告知用户重要输出请使用手动「保存恢复快照」）。
  - **卸载保留与残余 `.tmp` 策略**：
    - Tauri 默认在卸载时保留 `<app_data_dir>`（含 `session-restore/`）；UI 提示卸载前如需彻底擦除请点击「清除全部恢复快照」。
    - 若进程异常终止遗留 `*.tmp` 临时文件，启动时不读取、不误判为快照，下次保存使用新唯一临时文件名（`write_atomic` 失败自动清理 `.tmp`）。

### 3.4 Data-Operation 矩阵

| 资产 | 操作 | 写路径 / 存储位置 | 原子性与安全守卫 | 失败处理（零崩溃） | 同步 / 导入导出 |
|---|---|---|---|---|---|
| 内存恢复快照 | 捕获/peek/消费/清空 | 纯内存 `sessionRestoreStore`（按 `paneId`，≤20） | 白名单 SGR + 仅 `normal buffer` + `!locked` 双守卫 | `clearedByUserRef` 跳过；锁屏/关 pane 即清 | **永不同步**、零 `localStorage` |
| `session-restore/config.json` | 读/写开关 | `<app_data_dir>/session-restore/config.json` | `fs_guard` + 写串行 `Mutex` + `write_atomic` | 损坏/未知版本 fail closed（`set_enabled` 拒写 `config_corrupt`） | **永不同步**、零导出 |
| `session-restore/config.json` | 重置损坏配置 | 同上 + `.bak-corrupt-<unix_ms>[-<n>]` | `fs_guard::backup_and_remove_file_with` + `write_atomic` | `Missing` 直接写默认（`backupPath: null`）；备份失败不改原文件 | **永不同步** |
| `session-restore/snapshots/<uuid>.json` | 手动/`ask`/`exit` 尽力保存 | `<app_data_dir>/session-restore/snapshots/<uuid>.json` | 后端生成 UUID/时间戳 + `sanitize_restore_ansi` + 头部裁剪（≤512 KiB/2000 行）+ `write_atomic` + `(ts, id)` FIFO ≤10 | `persist_enabled == false` 拒写；超 `576 KiB` 拒 `payload_too_large` | **永不同步**、零导出、诚实明文提示 |
| `session-restore/snapshots/<uuid>.json` | 加载单快照 | 同上（只读） | `fs_guard` + `576 KiB` 上限 + **后端二次 `sanitize_restore_ansi`** | 损坏/缺失返回 `corrupt`/`not_found` | **永不同步** |
| `session-restore/snapshots/<uuid>.json` | 删除/全部清除 | 同上 | **`persist_enabled == false` 与 `config_corrupt` 均放行（`I-5`）**；UUID + `fs_guard`；全部清除经 `ConfirmDialog` | 跳过或上报 `io`，不越界删除 | — |

---

## 4. IPC 接口契约与 M3 B4 应用锁门禁总表（`C-3`、`I-5`、`I-7`）

全部 **7 个新增 IPC 命令**注册进 `APP_LOCK_GATED_COMMANDS`（**`98 → 105`**；白名单维持 **`10`**；`generate_handler!` **`108 → 115`**）。**全部 7 个命令入口均先调 `state.ensure_unlocked()?`，凡涉及异步/文件 IO 者返回前均二次调 `state.ensure_unlocked()?`**：

| IPC 命令名 | 参数 | 返回值 | 特殊契约与双重解锁校验 |
|---|---|---|---|
| `session_restore_get_config` | 无 | `Result<SessionRestoreConfigDto, SessionRestoreError>`（含 `persistEnabled`、`configState`、`snapshots`、`skippedCorruptCount: u32`、`dirPath: String`，**不含 `contentAnsi`**） | 入口 + 读盘后返回前 |
| `session_restore_set_enabled` | `enabled: bool` | `Result<SessionRestoreConfigDto, SessionRestoreError>` | 损坏/未知版本拒 `config_corrupt`；入口 + 写盘后返回前 |
| `session_restore_reset_config` | 无 | `Result<SessionRestoreResetResultDto, SessionRestoreError>`（含 `backupPath: Option<String>`、`config`） | 损坏则留 `.bak-corrupt-*` 再写默认 `false`；`Missing` 返回 `backupPath: null`；入口 + 备份重置后返回前 |
| `session_restore_save` | `input: SaveSessionRestoreInput` | `Result<SessionRestoreMetaDto, SessionRestoreError>` | 校验 `kind`/`bookmark_id`、拒 >576 KiB、后端生成 UUID/时间戳、清洗裁剪；入口 + 写盘淘汰后返回前 |
| `session_restore_load` | `id: String`（严格 UUID） | `Result<SessionRestoreSnapshotDto, SessionRestoreError>`（二次 `sanitize_restore_ansi`） | 入口 + 读盘后返回前 |
| `session_restore_delete` | `id: String`（严格 UUID） | `Result<(), SessionRestoreError>` | **`persist_enabled == false` 与 `config_corrupt` 均放行**；入口 + 删除后返回前 |
| `session_restore_clear_all` | 无 | `Result<u32, SessionRestoreError>` | **`persist_enabled == false` 与 `config_corrupt` 均放行**；入口 + 清理后返回前 |

- 错误枚举 `SessionRestoreErrorCode`（`#[serde(rename_all = "snake_case")]`，固定短语零路径回显）：
  `app_locked` | `disabled` | `invalid_id` | `invalid_payload` | `payload_too_large` | `config_corrupt` | `not_found` | `corrupt` | `reparse_point` | `io`
- **静态审计同步**：
  - [src-tauri/src/app_lock.rs](file:///e:/Projects/TKtermial/src-tauri/src/app_lock.rs)：`APP_LOCK_GATED_COMMANDS` 由 `98` 增至 **`105`**，更新注释；测试重命名为 **`static_handler_classification_covers_all_115_commands`**（`10 / 105 / 115`）；
  - [src-tauri/src/commands.rs](file:///e:/Projects/TKtermial/src-tauri/src/commands.rs)：`static_source_audit_for_gates_upgrades_and_emit_suppression` 断言 `len() == 105`，扫描范围纳入 `session_restore.rs`，**并针对 7 个 `session_restore_*` 函数体做完整函数体级双 `ensure_unlocked()` 断言（不依赖旧 600 字符截断，`I-7`）**。
- **零新增后台事件**：无锁屏期间后台事件泄露面。

---

## 5. UI 入口、术语与样式契约

1. **复用既有组件与样式**：仅使用 `tokens.css` 与 `components.css`（零硬编码色值）；全部文案入 `ui/src/i18n/zh-CN.json`（`sessionRestore.*`，术语严格**「主机」**）。
2. **可发现的恢复入口**：
   - **断线横幅（场景 A）**：既有「重连」旁新增「清空输出」（置位 `clearedByUserRef` + `term.clear()` + `clearPane(paneId)`）。
   - **重连后顶部轻量提示条（`M-3`）**：`CommandBlocksBar.tsx:83` `visible` 守卫加入 `restoredNotice !== null`，展示「已恢复上次滚动内容（可能已截断）」+「清空」+ 关闭 `×`。
   - **终端右键菜单**：存在对应 `bookmarkId` 或最近快照（`persistEnabled === true`）时展示「恢复上次快照」；`persistEnabled === true` 时展示「保存恢复快照」。
   - **设置页「终端增强」（[`TerminalEnhanceSection.tsx`](file:///e:/Projects/TKtermial/ui/src/features/settings/TerminalEnhanceSection.tsx)）**：追加第 4 块「会话恢复」：
     - **诚实隐私与退出边界提示**：「默认仅在内存中保留断线重连历史。开启本地磁盘快照后，将在本机明文保存最近会话滚动内容（最多 10 个，每个 ≤512 KiB / 2000 行），可能包含敏感输出；永不同步，也不会进入导出。仅在手动保存或常规关窗（退出/询问退出）时尽力写入，托盘退出、强杀、系统关机或崩溃不会自动保存。卸载应用默认保留本地数据目录，如需彻底清除请在卸载前点击『清除全部恢复快照』。」
     - 开关：「允许在本地磁盘保存会话恢复快照」（默认关闭）；
     - **常驻「在资源管理器中显示目录」按钮（`C-3`）**：复用 `local_reveal_path`（点击前由后端确保目录存在）+ 恢复指引文案；
     - 配置文件损坏 fail-closed 横幅 + 「备份并重置配置」按钮（`ConfirmDialog` 二次确认，成功后展示 `backupPath` 文件名）；
     - `skippedCorruptCount > 0` 轻提示（「已跳过 N 个损坏的快照文件」）；
     - 已保存快照列表（仅显示 `label`、类型「主机」/「本地」、行数、保存时间、「恢复」/「删除」；零正文预览）；
     - 「清除全部恢复快照」危险按钮（`ConfirmDialog` 二次确认；关闭/损坏态同样可用，`I-5`）。

---

## 6. 风险清单与缓解措施

| 风险 | 影响 | 缓解措施 |
|---|---|---|
| **回放未清洗的 `ESC[6n` / `ESC[c` / `OSC 10;?` / `OSC 52`** | xterm 自动经 `onData` 回发应答给远端 SSH PTY 或覆写剪贴板 | 序列化端白名单 + TS/Rust 同构 `sanitizeRestoreAnsi`（64B/16 参数，共用对抗向量 `M-4`）+ 回放严格在 `attachInput`/`attach` **之前**完成。 |
| **`<StrictMode>` 双挂载或 `App.tsx` 重连卸载丢快照** | 真实重连或 dev 模式下历史为空 | `paneId` 键控外部纯内存 store + `peekPending` 仅在回调完成且 `!disposed && !locked` 后 `consumePending`（`C-1`、`C-2`）。 |
| **锁屏异步 teardown 写回快照** | 锁屏期间内存残留敏感输出 | `savePending` 与捕获处双重检查 `!locked`（`I-1`）；`clearOnLock()` 清空全部内存数据。 |
| **用户清空后被 unmount cleanup 重新写回** | 刚清空的历史下次重连又冒出来 | `clearedByUserRef` 守卫 + 非空白内容校验（`I-8`）。 |
| **损坏 `config.json` 被静默覆写或无法清除旧快照** | 原文件证据丢失或用户无法删除敏感历史 | `set_enabled` 拒 `config_corrupt`、`reset_config` 先留 `.bak-corrupt-*`（`C-3`）；`delete`/`clear_all` 关闭及损坏态放行（`I-5`）。 |
| **退出 flush 误导预期** | 托盘退出/强杀/崩溃丢快照 | `ask`/`exit` 关窗经 `preventDefault()` + `1500ms` 超时尽力 flush；诚实告知 `exit_from_tray`/强杀/关机/崩溃不自动保存（`I-2`）。 |
| **alt buffer（vim/tmux/less）残影或 `OSC 133` 污染** | 画面错乱或假命令块 | 恒只读 `term.buffer.normal`；回放期 `shellCtrl.setReplaying(true)` 且剥离 `OSC 133`。 |
| **崩溃遗留 `*.tmp` 与卸载保留** | 磁盘残留临时文件 | 启动忽略 `*.tmp`，下次保存使用新唯一 tmp 名；卸载说明清晰提示可先一键清除。 |
