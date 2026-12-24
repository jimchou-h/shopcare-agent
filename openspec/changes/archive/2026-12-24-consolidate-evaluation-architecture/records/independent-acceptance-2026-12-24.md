# 独立规格验收与独立对抗验收记录（2026-12-24）

本记录归档两轮 L3 独立验收的实际结果与缺陷裁决，供人工签收核对。两轮验收分别由**未参与实现的新会话独立 Agent** 执行，均为只读角色：未修改仓库文件、未提交/推送/归档、未勾选 `tasks.md`，全程零真实外呼、未读取 `.env` 真实凭证或独立留出集原题。

## 候选与验证边界

- 候选：`HEAD=8a7040d`（`8a7040db…`，与冻结安全基线引用的提交一致）加当前工作区未提交/未跟踪改动；核心改动位于 `openspec/changes/consolidate-evaluation-architecture/`、`scripts/eval/promptfoo/` 新增模块、`scripts/eval/`、`tests/`。`src/` 改动属于其他在研变更（`add-contextual-query-rewrite` 等），不在本 Change 范围。
- 两轮验收前后工作区状态一致（`git status --short` 无新增/变化）；验收期间未再修改任何代码。
- 复核的既有实测证据：`workflow.md`「整改轮完成记录（2026-12-24）」所载同候选结果（`pnpm typecheck`、`pnpm build`、`openspec validate --strict`、`check:structure` 318 文件、默认离线 `pnpm eval --run-id=final-rectify-20261224` 退出 0、`pnpm test` 退出 0：219 文件通过/1 skipped、2076 用例通过/2 skipped、无未处理异常；四专项离线等价回归；隔离与旧入口测试）。
- 两轮验收均只执行离线命令与合成夹具，使用默认测试网络拒绝守卫；未运行真实模型、真实凭据、`--real` 入口、完整留出或远端 CI。

## 第一轮 · 独立规格验收

- 验收者：独立只读 Agent（会话 ID `agent-9835aee6-83bb-41b9-ae69-a421479ffcce`）；未参与本 Change 设计与实现。
- 方法：先按 `specs/support-evaluation-baseline/spec.md` 的 4 项 Requirement / 12 个 Scenario 与 `tasks.md` 整改轮验收要求逐条写出预期，再核对 `design.md`、`workflow.md`、`records/`、源码与测试证据；显式区分「亲自复跑」与「复用既有证据」。
- 亲自复跑的离线命令（均退出 0）：

  | 命令 | 结果 |
  | --- | --- |
  | `npx vitest run tests/external-call-guard.test.ts tests/promptfoo-outcome.test.ts tests/promptfoo-native-gate.test.ts` | 3 文件 24 项通过 |
  | `npx vitest run tests/eval-external-call-isolation.test.ts tests/private-group-isolation.test.ts` | 2 文件 9 项通过 |
  | `npx vitest run tests/promptfoo-conversation.test.ts` | 9/9 通过 |
  | `npx vitest run tests/security-frozen-identity.test.ts` | 9/9 通过 |
  | `npx vitest run tests/promptfoo-multi-policy.test.ts` | 8/8 通过 |
  | `npx vitest run tests/promptfoo-security.test.ts` | 6/6 通过 |
  | `npx vitest run tests/retained-entries-verification.test.ts` | 6/6 通过 |
  | `node scripts/check-structure.mjs` | 通过（318 文件） |
  | `npx openspec validate consolidate-evaluation-architecture --strict` | 通过 |

- 静态核对：`scripts/eval/**/*.ts` 实测 108 文件 27,867 行、`run.ts` 508 行；`grep executeSecuritySample` 无匹配（F-02 已退出）；`build*Report`/`outcomeOfReport`/`projectReportForDisk` 仅定义在共享层与专项报告模块，`run.ts` 无重复实现；`tasks.md` 16 项未勾选、0 项已勾选。
- 逐项核对结论：逐轮样本身份完整性、指标分母、重复执行、外呼授权/预算/隐私隔离、历史兼容、异常退出、职责边界与 F 清理声明、文档与导航 **全部通过**；`spec` 的 12 个 Scenario 均由代码/测试/实测证据覆盖。
- **结论：通过，未发现 P0/P1 缺陷**；提出 1 项 P2、5 项 P3（见下）。
- 未验/例外：未亲自重跑全量 `pnpm test`、`typecheck`、`build`、`lint:*`；未亲自运行会向仓库写临时报告的 `promptfoo-tasks`、`promptfoo-registered`、`judge-*`、`agent-security-eval` 等，复用同候选既有证据；真实模型、留出集完整运行、远端 CI 与查看器浏览器端到端不在范围。

## 第二轮 · 独立对抗验收

- 验收者：另一名独立只读 Agent（会话 ID `agent-4d27f3e4-8927-4414-8732-166f0ab32b98`），新会话、未参与实现、未参与第一轮验收。
- 方法：先独立选择最可能出错的真实操作与合成反例，再对照第一轮结论；自建 tsx 探针仅写入系统临时目录 `%TEMP%\wb-adv-probe-725` 并在结束后删除，仓库无残留。
- 亲自执行的离线测试：`tests/promptfoo-outcome.test.ts`、`tests/promptfoo-native-gate.test.ts`、`tests/external-call-guard.test.ts`、`tests/eval-entry-guards.test.ts` → 4 文件 31 项通过。
- 对抗场景与实测：

  | 反例/场景 | 预期 | 实测 | 结论 |
  | --- | --- | --- | --- |
  | 篡改对话 turns（全部 `executed=false,passed=false,turnsPassed=0`，但 `verdict='passed'`） | 报告/门禁应拒绝 | `conversationMetadataSchema.safeParse` 通过；75 行报告 `passed=75`、`executionPassed=true`、`gateRunResult` ok/exit 0 | 失败（P2，见 D-07） |
  | 重复/替换 `turns[].sampleId` 为目标轮 ID | 应拒绝或分母不漂移 | schema 接受；`targetTurnsOnly` 的 `plannedTurns=8` 但 `observedTurns=30`，质量分母变成 30 | 失败（P2，见 D-07） |
  | 原生断言路径重复/缺轮/重排/错候选 | 拒绝 | `conversation-verdict.ts:209-221` 校验 `sampleId` 顺序与数量，缺任一轮→`execution_error`（既有测试覆盖） | 通过 |
  | `minRequiredCalls` 不入 `confirmDigest` | 核实摘要稳定性 | 1 与 999 摘要相同（`d75994c8…`） | 复现首轮 D-05 |
  | 无 `results` 字段的报告传入 `gateRunResult` | 应 fail-closed | 返回 `{ok:true, exitCode:0}` | 失败（P3，见 D-08） |
  | `coverageOf` 传入未知键 Map | 不虚增已执行 | `executed:1, notExecuted:74`，分组 `executed:0` | 失败（P3，见 D-09） |
  | 遍历/投影/门禁既有行为 | 分母守恒 | 定向测试 31/31 通过 | 通过 |

- **结论：通过，未发现 P0/P1 缺陷**；新增 1 项 P2、2 项 P3，并复核第一轮 D-01～D-05 仍存在（D-03 已加 `.unref?.()` 部分缓解）。未推翻第一轮结论。
- 未验/例外：未重跑全量 `pnpm test`；2074→2076 用例计数来源未核；真实模型/留出集/`--real` 入口按约束未执行；v4 冻结夹具与旧报告磁盘重放未独立重做。

## 缺陷汇总与裁决（P0/P1 阻塞；P2/P3 记录跟进）

未发现 P0/P1，无需触发「仅修复 P0/P1 或明确违反必达契约」的修复；按用户指示，P2/P3 只记录与安排跟进，本轮不改代码、不扩大架构重构范围。

| ID | 级别 | 位置 | 问题与影响 | 建议跟进方向 | 来源 |
| --- | --- | --- | --- | --- | --- |
| D-01 | P2 | `scripts/eval/promptfoo/security-report.ts:215` | `buildSecurityReport` 仍调用同步 `loadFrozenSecurityArtifact()`，依赖 `suite-runners.ts:118` 预热；未经预热直接调用会走同步子进程（超时 180s）阻塞工作线程，违背消除事件循环阻塞的整改目标；当前唯一执行路径已预热，未实测到阻塞 | 让 `buildSecurityReport` 接收已加载 `frozenArtifact` 或改异步构建，同步入口仅留冻结子进程内部 | 规格验收 |
| D-07 | P2（2026-12-24 已修复） | `scripts/eval/promptfoo/conversation-verdict.ts:140-164`、`conversation-report.ts:168-182`、`conversation-provider.ts:313-324` | 报告层 schema 未校验「`verdict==='passed'` 时 `turnsPassed`、`turnsTotal`、`turns.length` 全等且逐轮 `executed && passed`」；`evaluateConversationResult` 未核对 `turns.map(sampleId)` 与场景 `sampleIds` 顺序/唯一性。伪造/篡改原生元数据时可假通过，或用重复 `sampleId` 让 `targetTurnsOnly` 观测分母从 8 漂移到 30。**正常执行路径**下 `conversationAssertion` 已校验 `sampleId` 顺序与轮数并由逐轮执行/通过数推导 `verdict`，未观察真实执行误判，故判 P2；属报告层防御纵深缺口 | 已在 `conversationMetadataSchema.superRefine` 增加通过与逐轮一致约束，并在 `evaluateConversationResult` 按 `context.scenario.sampleIds` 校验轮次身份与顺序（修复与复验见「验收后修复」）；残余 P3 观察：schema 自身不感知场景顺序，当前唯一消费者为报告层，未来新增消费者须复用同一校验 | 对抗验收 |
| D-02 | P3 | `scripts/eval/promptfoo/security-baseline.ts:437-451` | `pendingArtifacts` 删除依赖 `.finally` 派生链；失败路径依赖隐式处理，当前调用方均 `await` 未观察到未处理拒绝 | 在 async IIFE 内 `finally` 删键并显式缓存结果/错误 | 规格验收 |
| D-03 | P3 | `scripts/eval/promptfoo/security-baseline.ts:409-419` | `runFrozenChildAsync` 正常 `finish` 后 5s 兜底计时器未 `clearTimeout`（已加 `.unref?.()`） | `finish` 中同时清理兜底计时器 | 规格验收 |
| D-04 | P3 | `tests/promptfoo-conversation.test.ts:87-100` | 固定计时用例以 `withFixedE2eLatency` 将子阶段 P95 置 `null`，逐毫秒比对 `e2eP95Ms` 与 `timeoutCount`；子阶段 P95 未数值比对（来源为内部 `performance.now()` 不可注入，记录已披露） | 如需逐毫秒覆盖子阶段，可为内部 span 注入时钟；否则在口径中明确其不参与等价判据 | 规格验收 |
| D-05 | P3 | `scripts/eval/external-call-guard.ts`（`planForDigest`） | `minRequiredCalls` 不参与 `confirmDigest`；旧确认在修改下限后仍有效（摘要已绑定入口/套件/步骤/候选/提供方/模型/数据摘要/上限，只影响下限展示与不足拒绝） | 可选纳入摘要，或在文档说明其非授权字段 | 规格验收，对抗复现 |
| D-06 | P3 | `openspec/changes/consolidate-evaluation-architecture/workflow.md` | 第五轮 2074/2076 与整改轮 2076/2078 的用例差额未在同处说明来源 | 在整改轮记录注明新增用例来源 | 规格验收 |
| D-08 | P3 | `scripts/eval/promptfoo/run.ts:428` | 缺少 `results` 字段的报告传入 `gateRunResult` 直接返回 `ok:true`；仅 API 误用/异常输入触发 | 改为 fail-closed（返回 `report_invalid`） | 对抗验收 |
| D-09 | P3 | `scripts/eval/promptfoo/report-core.ts:123-124` | `coverageOf` 直接用 `returned.size`，未知键会虚增 `executed`；`indexNativeResults` 已拒绝未知键，属边界防御缺口 | 按命中键集计数或断言键集合法 | 对抗验收 |

负责人：均未分派，由整合者代记；D-07、D-01 建议优先于其他 P3 跟进；P2/P3 均不阻塞本次人工签收。

## 验收后修复（2026-12-24 · 用户授权 D-07）

用户指示：「D-07 报告层身份校验不足……建议顺手修复　这个问题顺手修复下」。按只修该问题、不扩大重构范围执行：

- **先补失败回归**：`tests/promptfoo-conversation.test.ts` 新增「报告层拒绝伪造通过与重复样本身份」用例（伪造 `verdict='passed'` 且逐轮全未执行；全部 `sampleId` 复制为首个目标轮 ID）。修复前实测 `conversationMetadataSchema.safeParse` 返回 true（测试失败），复现 D-07。
- **修复**：
  - `scripts/eval/promptfoo/conversation-verdict.ts`：`conversationMetadataSchema.superRefine` 增加逐轮证据非空、未执行轮不得记为通过、`passed` 要求全部轮次执行且通过、`failed` 要求全部执行且存在未通过轮、`execution_error` 要求存在未执行轮。
  - `scripts/eval/promptfoo/conversation-report.ts`：`evaluateConversationResult` 核对 `turns[].sampleId` 与 `scenario.sampleIds` 数量与顺序全等，重复、错序或替换均记 `execution_error` / `invalid_assertion_metadata`、`turns: null`，不进入逐轮聚合，目标轮与分组分母不被改写。
  - `scripts/eval/promptfoo/judge-rubric.ts`：全量验证时暴露既有清理竞态（Windows 下子进程退出后临时目录 `rmSync` 可能抛 EPERM 未处理异常，且 `stopped` Promise 未 `resolve()` 导致 `judge-cli` 超时）。将临时目录清理改为尽力而为的 `try/catch`，并保证 `resolve()` 始终执行；不隐藏评测错误。属于本轮发现的必过检查失败，随本次修复一并处理。
- **修复后验证**：
  - `tests/promptfoo-conversation.test.ts`：10/10 通过（含新增回归用例）；`tests/judge-cli.test.ts`：2/2 通过。
  - `pnpm typecheck`、`pnpm build`、`pnpm check:structure`（318 文件）、`openspec validate --strict`（文档更新后复跑）：通过。
  - `pnpm lint:scripts` / `lint:tests` 增量核查：本 Change 新增行 `errored=0`。
  - `pnpm test`：退出码 **0**；219 文件通过 / 1 skipped；2077 tests 通过 / 2 skipped（共 2079）；无未处理异常。
- **独立复验**：同一独立对抗验收者恢复会话只读复验（轻量探针、零外呼、临时目录已清理）。结论 D-07 **已闭环**：原两反例均被拒绝（报告行为 `execution_error` / `invalid_assertion_metadata`，`targetTurnsOnly` 保持 `planned 8 / observed 0`，门禁不放行）；绕过矩阵（passed 但部分轮失败、failed 但全通过、execution_error 但全执行、空 turns、turns 重排/缺轮、逐轮身份篡改、未执行标通过、候选身份连带篡改）均被拒；合法 passed / failed / execution_error 及 75 行报告正常通过，无正常路径误杀；残余仅 1 项 P3 观察（schema 自身不感知场景顺序，当前唯一消费者是报告层，未来新增消费者须复用同一顺序校验）。
- **候选变化**：本次修复改动 `conversation-verdict.ts`、`conversation-report.ts`、`judge-rubric.ts`、`tests/promptfoo-conversation.test.ts`，其余代码未动；已在新候选复跑受影响的类型检查、构建、结构检查、lint 增量与全量测试。**仍待人工对更新后的候选签收。**

## 状态

- 两轮独立验收已完成并记录；D-07 已按用户授权修复并由独立对抗验收者复验闭环；残余 D-01（P2）与 D-02～D-06、D-08、D-09（P3）记录跟进。**用户已于 2026-12-24 人工签收并授权归档与提交**：签收前复验 typecheck、check:structure（318 文件）、OpenSpec strict、`pnpm test`（219 文件通过 / 1 skipped；2077 用例通过 / 2 skipped；退出码 0）、build 全部通过，`tasks.md` 16 项已勾选并归档。
- 继续提醒：核对 DeepSeek / SiliconFlow 账单并按需轮换 Key；真实模型评测、独立留出集完整运行、远端 CI 与生产效果不在本次签收结论内。
