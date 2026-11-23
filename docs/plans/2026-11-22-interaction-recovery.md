# TKtermial 交互自洽与恢复批次（S0-S7）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 修复连接/凭证/主机指纹三条操作链路的不可恢复路径：测试连接不再旁路首连确认；凭证单一真相且可编辑；指纹变更可显式信任并留审计；失败态有稳定错误码与可执行恢复入口。

**Architecture:** core 增 `HostKeyConfirm::observe`、`KnownHosts::{list,forget,replace(CAS)}`、`CredentialStore::update/delete_with_cleanup`；src-tauri 增对应命令与错误结构（`HostKeyChanged{stored,presented}`、`HostKeyRejected/PromptTimeout/WriteFailed`、pane 失败 `{code,summary,detail}`）；前端连接/凭证表单重构为显式凭证区、HostKeyDialog 增 changed 模式与复选框、App 指纹提示队列、图签指纹格可查可清、全局指纹入口。

**Tech Stack:** Tauri 2、tk_core（age/russh）、React 18、vitest。

**Spec:** [docs/specs/2026-11-22-interaction-recovery-ux-review.md](../specs/2026-11-22-interaction-recovery-ux-review.md)（决策 D1/D2/D3 已定；本计划为 §4 切片的执行版）＋ [docs/ops/operation-chain-resilience-review.md](../ops/operation-chain-resilience-review.md)（每个任务的评审必须附 A-E 五部分）

## Global Constraints

- 决策：D1 凭证库单一真相+显式创建/更新；D2 本轮不做"每次询问"（M2 独立 `auth_mode=ask`）；D3 指纹变更=复选框+危险按钮禁用+取消默认焦点。
- 信任边界纪律：信任类硬失败必须"拒绝+显式重新授权"，禁止自动重试/降级 accept-new/静默写入；确认等待不计入 30s 连接超时（独立确认期限 5 分钟）。
- 秘密纪律：秘密只存加密库；书签不内嵌秘密；导入导出不含秘密；口令不回显。
- 术语=主机；文案过 spec §10；全 i18n；显示完整第一。
- UI 任务派发须显式加载 ui-polish（实现模式）；组件复用 ConfirmDialog/TextPromptDialog/overlay-panel，禁止 window.confirm/prompt。
- 兼容：书签/凭证/VaultDoc 结构不变、无迁移；known_hosts 文本格式不变；既有 221 前端用例与全部 Rust 套件不回归。
- 自动化与环境：隔离实例、PID 定向；收尾按本机进程卫生标准清理（该标准本地维护，不入库）。

## Review Focus

1. 指纹信任类失败 → 必须出弹窗/可执行信任入口，取消不改 known_hosts，重试仍按首连/变更处理。（S3/S4 测试）
2. 测试连接 → known_hosts 零写入（未记录主机测试后仍无记录）。（S0 测试）
3. 凭证编辑"留空保留" → 不新增凭证、不丢原秘密、不改变类型；共享凭证默认另存。（S1 测试）
4. 删除被引用凭证 → 先解除引用再删，书签显示"未配置"，不出现悬空连接。（S2 测试）
5. 无凭证/悬空凭证接通 → 预检拦截并可一键打开编辑，不产生失败页签。（S2 测试）
6. 并发指纹提示 / 关闭 pane → 提示撤销且答复拒绝，无悬挂 pending。（S4 测试）
7. 失败文案 → 稳定 code 摘要，pre-session 失败不得显示"连接已断开"。（S6 测试）

---

### Task 1: S0 测试连接 observe（安全旁路修正）

**Files:**
- Modify: `core/src/ssh/hostkeys.rs`、`core/src/ssh/mod.rs`（SshError 变体）
- Modify: `src-tauri/src/commands.rs`（connection_test 结果结构）
- Test: `core/tests/ssh.rs`、`src-tauri/tests/transfer_commands.rs`（或新增 connection_test 测试目标）

**Interfaces:**
- Produces:
```rust
impl HostKeyConfirm { pub fn observe(path: impl Into<PathBuf>) -> Self; } // 无记录→放行且不写；匹配→放行；变更→Err(HostKeyChanged{stored,presented})
pub enum SshError { /* 既有 */ HostKeyChanged { stored: String, presented: String }, /* 既有 */ }
// connection_test 结果：{ ok, elapsed_ms, hostKey: { state: "matched"|"unrecorded"|"changed", stored?: String } , error? }
```

- [ ] **Step 1: 写失败测试** —— 单测：observe 无记录不写文件（临时 known_hosts 前后内容一致）；变更→Err 携带 stored/presented。`#[ignore]` 集成：对未记录主机 connection_test 后 known_hosts 无新增条目。
- [ ] **Step 2:** 运行确认 FAIL。
- [ ] **Step 3: 实现**（observe 分支；SshError 变体改结构体式；connection_test 改用 observe 并在成功结果携带 hostKey.state；既有 auto 保留给自动化/测试）。
- [ ] **Step 4:** 单测 PASS；有主机时 ignored PASS；`cargo test --workspace` 修正既有断言（HostKeyChanged 变为带字段）。
- [ ] **Step 5: Commit** `fix(core,app): hostkey observe for connection test; changed carries stored/presented`

### Task 2: S1 凭证更新面与表单显式保存

**Files:**
- Modify: `core/src/credentials.rs`、`src-tauri/src/store_commands.rs`/`commands.rs`、`ui/src/App.tsx`（saveBookmark 流程）
- Modify: `ui/src/features/connections/ConnectionForm.tsx`、`CredentialForm.tsx`
- Test: `core/tests/credentials.rs`、`ui/src/features/connections/__tests__/form.test.tsx`

**Interfaces:**
- Produces:
```rust
impl CredentialStore { pub fn update(&self, id: Uuid, name: String, kind: Option<CredentialKind>, clear_key_passphrase: bool) -> Result<(), CredError>; }
// 命令：credentials_update(id, name, kind?: CredentialKindDto, clearKeyPassphrase?: bool)
// CredentialSummary += has_passphrase: Option<bool>（计算字段，不落盘）
```
- 表单：认证区四选（暂不配置 / 选择已有 / 口令认证（保存到凭证库） / 密钥认证（保存到凭证库））；凭证名称默认 `<主机名> 凭证` 可改；编辑态"留空则保留"；保存防重入；凭证创建成功后 upsert 书签，失败回滚删凭证。
- [ ] **Step 1: 写失败测试** —— core update（改名称/换秘密/留空保留/类型切换需新材料/clear passphrase）；前端：新建生成一条具名凭证、编辑改口令不新增、留空保留、双击保存只触发一次、upsert 失败回滚调用删除。
- [ ] **Step 2:** FAIL → **Step 3: 实现** → **Step 4:** PASS（cargo+vitest 不回归）。
- [ ] **Step 5: Commit** `feat(core,ui): credential update surface and explicit save in connection form`

### Task 3: S2 凭证引用完整性

**Files:**
- Modify: `core/src/credentials.rs`（delete_with_cleanup 或参数）、`src-tauri/src/commands.rs`、`ui/src/App.tsx`（凭证库抽屉/删除确认/预检）、`ui/src/features/connections/ConnectionForm.tsx`（悬空处理）
- Test: `ui/src/.../__tests__/vault.test.tsx`、`src-tauri/tests/transfer_commands.rs`（或新目标）

**Interfaces:**
- Produces: `credentials_delete_with_cleanup(id) -> {removed: bool, cleared_bookmarks: usize}`；凭证摘要带 `host_count`（前端由书签计算即可，不新增后端字段）；接通预检函数 `assertConnectable(bookmark) -> Ok|MissingCredential|DanglingCredential`（前端）。
- [ ] **Step 1: 写失败测试** —— 删除被引用凭证：先清引用后删、返回计数、书签认证列变"未配置"；悬空凭证编辑禁止按旧 id 保存；接通前预检弹出"编辑主机"且不建页签。
- [ ] **Step 2:** FAIL → **Step 3: 实现**（App 删除流程改顺序；凭证库行显示 N 台/未使用；预检接入 connectBookmark 与批量入口）。
- [ ] **Step 4:** PASS。
- [ ] **Step 5: Commit** `feat(ui,app): credential reference integrity (cleanup on delete, dangling guard, connect precheck)`

### Task 4: S3 指纹变更确认流程

**Files:**
- Modify: `core/src/ssh/hostkeys.rs`（replace/forget/list + 读写串行化）、`src-tauri/src/lib.rs`（命令）、`src-tauri/src/commands.rs`（hostkey 事件载荷/答复）、`ui/src/features/terminal/HostKeyDialog.tsx`（changed 模式）、`ui/src/App.tsx`（事件消费）
- Test: `core/tests/ssh.rs`、`ui/src/features/terminal/__tests__/hostkey.test.tsx`

**Interfaces:**
- Produces:
```rust
pub struct HostKeyPromptInfo { pub host: String, pub port: u16, pub stored: Option<String>, pub presented: String }
pub enum ReplaceOutcome { Replaced, Conflict }
impl KnownHosts { pub fn replace(&self, host:&str, port:u16, expected_old:&str, new:&str) -> io::Result<ReplaceOutcome>; pub fn forget(...) -> io::Result<bool>; pub fn list() -> io::Result<Vec<KnownHostEntry>>; }
// 事件 session://hostkey/{id} 增 kind: "first"|"changed", stored_fingerprint?；命令 session_hostkey_respond(token, accept)（changed+accept→replace CAS）
```
- 弹窗 changed：双指纹、风险文本、复选框、danger 按钮未勾选禁用、取消初始焦点；接受→CAS 更新→继续；取消/超时/写失败/冲突→失败码（S6 消费）。
- [ ] **Step 1: 写失败测试** —— core replace CAS（旧值匹配成功/冲突不改文件）、forget 保留其他条目；UI changed 弹窗（双指纹渲染、复选框 gate、取消→respond false、勾选→respond true、Esc 取消）。
- [ ] **Step 2:** FAIL → **Step 3: 实现** → **Step 4:** PASS。
- [ ] **Step 5: Commit** `feat(core,app,ui): hostkey changed confirmation with CAS replace`

### Task 5: S4 指纹提示生命周期

**Files:**
- Modify: `ui/src/App.tsx`（单槽→队列）、`src-tauri/src/commands.rs`/`session.rs`（pending 清理与独立期限）
- Test: `ui/src/.../__tests__/hostkeyQueue.test.tsx`、`src-tauri/tests/session.rs`

**Interfaces:**
- Produces: App `hostkeyQueue: HostKeyPromptInfo&{token,tabId,paneId}[]`，一次显示一条；关闭 pane/tab→移除其提示并逐条答复拒绝；确认期限 5 分钟独立计时，超时→后端 `HostKeyPromptTimeout` 且 pending 清理；30s 拨号超时不吞提示。
- [ ] **Step 1: 写失败测试** —— 两提示并发逐条；关闭 pane 撤销其提示并答复拒绝；确认期超时（用可注入时钟）→ timeout 错误且 pending 清空。
- [ ] **Step 2:** FAIL → **Step 3: 实现** → **Step 4:** PASS。
- [ ] **Step 5: Commit** `feat(app,ui): hostkey prompt queue and lifecycle (pane close, timeout, pending cleanup)`

### Task 6: S5 指纹展示与清除

**Files:**
- Modify: `src-tauri/src/lib.rs`（known_hosts_list/forget 命令）、`ui/src/App.tsx`（缓存加载/图签指纹格/全局入口）、`ui/src/features/titleblock/TitleBlock.tsx`（可聚焦指纹格+详情）
- Test: `ui/src/features/titleblock/__tests__/fingerprint.test.tsx`

**Interfaces:**
- Produces: 启动解锁后加载 `known_hosts_list -> {host,port,fingerprint}[]` 为缓存；图签指纹格：已建立=会话指纹；未连接=按 host:port 查缓存（无=未记录、读取失败=读取失败）；点击打开详情覆盖层（复制/清除）；目录附录"主机指纹"入口打开记录列表；清除走 danger ConfirmDialog。
- [ ] **Step 1: 写失败测试** —— 未连接主机显示记录/未记录/读取失败三态；详情清除确认调用 forget 参数；全局列表空态与读取错误。
- [ ] **Step 2:** FAIL → **Step 3: 实现** → **Step 4:** PASS。
- [ ] **Step 5: Commit** `feat(app,ui): known-hosts visibility and forget entrypoints`

### Task 7: S6 错误码与文案收口

**Files:**
- Modify: `src-tauri/src/session.rs`（pane 失败信息结构）、`src-tauri/src/commands.rs`（closed 事件载荷）、`ui/src/features/terminal/session.ts`（code 映射）、`ui/src/features/titleblock/TitleBlock.tsx`、`ui/src/i18n/zh-CN.json`、`docs/design/design-spec.md`（§7.4）
- Test: `ui/src/features/terminal/__tests__/errors.test.tsx`

**Interfaces:**
- Produces: `SessionFailure { code: FailureCode, summary: String, detail: String }`；`FailureCode` 至少含 spec §2.9 八项；图签状态格短词"失败"，备注格=summary，title=detail；pre-session 失败不得显示"连接已断开"。
- [ ] **Step 1: 写失败测试** —— 各 code→摘要与动作位；hostkey changed canceled→"未信任，记录未更新"；credential_missing→"未配置认证凭证"（且预检已拦截的路径直通编辑）。
- [ ] **Step 2:** FAIL → **Step 3: 实现** → **Step 4:** PASS；design-spec §7.4 修订。
- [ ] **Step 5: Commit** `feat(app,ui): stable failure codes and localized recovery copy`

### Task 8: S7 表单键盘与焦点

**Files:**
- Modify: `ui/src/features/connections/ConnectionForm.tsx`、`CredentialForm.tsx`、`App.tsx`（全局键盘守卫）
- Test: `ui/src/features/connections/__tests__/formKeyboard.test.tsx`

**Interfaces:** 打开聚焦首字段（autoFocus）；Esc 关闭（保存中不关闭）；输入框 Enter 提交、文本域 Enter 换行；保存中禁用提交与全局快捷键不穿透。
- [ ] **Step 1: 写失败测试** —— focus/Esc/Enter/保存中 Esc 不关闭/全局 Ctrl+N 不穿透。
- [ ] **Step 2:** FAIL → **Step 3: 实现** → **Step 4:** PASS。
- [ ] **Step 5: Commit** `feat(ui): form keyboard and focus behavior`
