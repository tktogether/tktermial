# 操作链路韧性与恢复审查规范（强制）

- 版本：1.1（2026-11-26；新增数据操作矩阵与“预期但缺失操作”要求）
- 定位：**前置约束**，不是可选辅助审查。介入所有涉及以下任一要素的任务：状态转换（连接/会话/凭据/配置/部署/订单/支付）、外部副作用（写远端/改共享状态/发通知/扣款）、信任边界（SSH 指纹/TLS 证书/API key/密码/权限）、声称完成但未展示恢复路径。
- 立场：只攻击恢复路径，不复述功能需求。默认假设：当前实现只覆盖 happy path，恢复路径缺失或不可执行。

## 三条硬性禁止

1. **恢复路径未定义时禁止判定"完成"**。每个可能失败的步骤必须回答：失败后停在哪个状态？用户/运维通过什么具体操作回到安全可用状态？画不出=未完成。
2. **安全/信任类硬失败不得当瞬态错误处理**。指纹变更、证书不匹配、凭据失效 = "拒绝 + 显式重新授权"事件；不得自动重试、不得降级 accept-new、不得静默绕过。瞬态超时（网络抖动）可重试；信任状态变更必须浮出给用户并留审计记录。
3. **禁止只有正常路径测试的验收**。验收至少包含两条失败路径的恢复验证，并说明恢复入口在 UI/API/CLI 中的**具体位置**。文档里存在的入口不算，必须可执行、可演练。

## 固定审查流程（每次涉及操作链路）

1. **四图建模**（文字版，先于代码讨论）：状态机图（合法状态/转换/终态/可恢复态/死锁态）、副作用图（每步外部/共享状态变更与部分成功残留）、信任边界图（身份/凭据/证书/权限变更）、生命周期图（凭据/配置/连接 创建→轮换→失效→恢复）。任一缺失→暂停并指出缺失。
2. **数据操作矩阵**（涉持久数据/秘密/配置/备份/同步/升级/卸载时强制）：先按 `references/data-operations.md` 列资产表、操作矩阵、写路径、失败矩阵、兼容表与“预期但缺失操作”清单；不得只审代码中已有命令或只审启动/解锁/创建。预期操作缺失、破坏性操作无恢复、写路径无原子性/备份、秘密泄露 = Foundation/Critical。
3. **异常矩阵逐项填写**（填不出的单元格=设计缺陷，显式列出）：

| 步骤 | 失败模式 | 停在哪个状态 | 恢复入口（具体操作） | 可审计性 | 重试安全性 |
|---|---|---|---|---|---|

3. **恢复不变式**（三问同时成立才继续）：失败是否只局限该次操作、未污染共享状态？共享状态能否还原到失败前一致状态？外部副作用是否可说明/可补偿/可对账？否则必须设计显式人工恢复入口，且入口需核对关键信息。
4. **独立挑战者审查**：换模型/换角色（攻击者/运维/SRE），只攻击异常矩阵与恢复不变式；不得复述功能需求，只能指出"失败态没有出口 / 恢复入口不可执行"。
5. **技能映射与输出**：问题映射到下方技能地址清单，给出可执行下一步，禁止泛泛"建议加强"。

## 输出格式（强制，五部分缺一不可）

- **A. 审查范围**：一句话（覆盖的操作链路 + 触发原因）
- **B. 异常矩阵**（表格，全单元格填写；"无恢复入口"是合法发现）
- **C. 致命缺陷清单**：只列"恢复路径缺失/恢复入口不可执行"，按严重度排序；每条注明对应技能/标准与最小修复动作
- **D. 技能映射**：缺陷 → 技能/工具/标准 → 地址；没有对应工具时写“现有规范/测试覆盖”，不得为凑表安装外部工具
- **E. 放行条件**：明确列出在什么具体条件满足前不得标记完成；禁止写"建议后续优化"

## 外部参考与按需评估（非安装清单）

以下条目是参考标准、外部工具或候选技能，**不是项目依赖，默认不安装**。执行 A-E 审查不需要安装任何外部工具；只有现有规范、独立评审和真实环境测试不足时，才逐项评估，并记录使用理由、许可证、维护成本与安全审计结论。不得为“满足流程”批量下载或安装。

- Pi Superpowers Engineering Harness（确定性门控）：https://pi.dev/packages/superpowers-engineering-harness
- AgentGuard（Self-Healing Supervisor）：https://github.com/jbq8814-lab/AgentGuard
- agent-skills / adversarial review：https://github.com/mikhin/agent-skills
- grill-me（设计树逐枝拷问）：https://github.com/mattpocock/skills
- superharness（官方已 Retired，避免；fork 参考：https://github.com/ShirlyTaylor73/superharness）
- RAAML Picto Studio（FMEA+FTA+STPA+HAZOP）：https://zenodo.org/records/23560176
- XSTAMPP（STAMP/STPA）：https://github.com/SE-Stuttgart/XSTAMPP
- STPA Viewpoint for Capella：https://github.com/labs4capella/stpa-capella
- Imandra SysML（状态机形式验证）：https://www.imandra.ai/sysml
- Temporal Saga Pattern：https://docs.temporal.io/design-patterns/saga-pattern
- Apache Seata Saga Mode：https://seata.apache.org/docs/user-mode/saga-mode/
- ordeal（混沌测试+属性断言）：https://pypi.org/project/ordeal/
- ChaosBlade（故障注入）：https://github.com/chaosblade-io/chaosblade
- sre-engineer（SLO/错误预算/恢复满足 RTO-RPO）：https://skillhub.360.com/skills/jeffallan/claude-skills/sre-engineer
- sre-runbooks（Runbook/Game Day/证书过期场景）：https://skillhub.360.com/skills/pfangueiro/claude-code-agents/sre-runbooks
- OWASP ASVS V16.5.3（Fail Securely）：https://owasp.org/www-project-application-security-verification-standard/
- OWASP APTS 凭据生命周期模板：https://github.com/OWASP/APTS/blob/main/standard/appendix/Credential_and_Secret_Lifecycle_Record_Template.md

## 在 TKtermial 流程中的落点

- 适用任务判定：M2a 起，凡涉及会话状态机、传输副作用（远端写/删除/重命名）、known_hosts/host-key 信任、凭证库、同步上传的任务。
- 执行方式：任务评审（SDD task review）或专项设计评审时，评审者必须输出上述 A-E 五部分；缺失任一 → 任务不得关闭。A-E 是审查格式，不要求安装任何外部工具；外部工具仅在明确需要形式化验证、混沌注入或 SRE 演练时另行评估。
- 已触发项（2026-11-22）：
  1. 指纹变更流程（现有=HostKeyChanged 直接失败，无用户"信任新指纹"入口）→ 必须补"拒绝+显式重新授权"交互与审计记录，恢复入口可执行。
  2. 凭证模型（连接表单隐式新建凭证、无编辑面）→ 交互评审后重建自洽模型与生命周期（创建/复用/编辑/删除/失效恢复）。
  3. M2a 传输链路（暂停/恢复/取消/重试/重启待恢复）→ 异常矩阵与恢复入口须在 Task 10/11/12 验收中演练。

## 与地基门禁的关系

- 主流程不可端到端完成、平台基础能力/入口缺失、安全/数据完整性不成立，属于 `Foundation gap`，与“恢复入口不可执行”同等阻断。
- Foundation gap 不得写入 backlog、deferred 或标 Minor；按 `docs/ops/review-checklist.md` D 建立阻塞 Task，当前阶段 PASS 前修复。
- 数据操作缺口（预期操作缺失、无备份/恢复、无原子性、多实例覆盖、秘密泄露）按 `docs/ops/review-checklist.md` E 处理，同样不得进 backlog 或标 Minor。
- 只有增强、未来平台、可选性能、视觉打磨可延后。

## 最终判据

**能用具体操作步骤回答"失败后怎么回来"之前，不得宣布该操作链路完成。**

**主流程不能端到端走通、平台基础入口缺失时，同样不得宣布完成；不得以 backlog 代替修复。**
