# 规划与验收记录

## 2026-12-22 · 范围修订

用户确认「保留 A/B/C 三组对照评测，先改文档，不开发」。沿用 [产品边界](../../../product-scope.md#用户最终能做什么)和[路线图第 2 项](../../../roadmap.md#交付顺序)。本次范围为[提案](proposal.md)、[设计](design.md)、[任务](tasks.md)及四份规格。基线为 main 的 8a7040d 加本地工作区，保留其它任务的改动。旧预置探测记录见设计，未进行本次实现或技术验收。

- 已确认方向：枚举槽位与固定模板产生独立改写问。保留 A 仅原问、B 仅改写、C 原问和改写问各自召回后加权融合。每个请求只跑一组，B/C 共用精排和生成提示，不增加分类、生成和重排请求。
- 取代上一版单查询方案：C 命中时一次向量请求含两条不同输入。分别报告请求次数、编码条数、候选量、延迟和真实成本。只更新预计算查询预算的规格增量，实施验收前主规格和默认策略不变。
- 取代初稿：取消五类顾客事实抽取、跨轮条件继承、否定更正和冲突推理、条件引用否决、页面沿用提示及公开响应扩展。后续是否另立 `add-conversation-condition-memory` 由反馈与评测决定。
- 建议实施口径：三对条款、五种短问模板、30 段公开开发对话，初始权重 1/1/0.5/0.5。A/B/C 先按设计第 7 节冻结对照与采用标准。开工前一次确认范围和门槛。独立评测由外部评测方保管原题，真实服务需另行确认模型、样本、预算上限及停止条件。未授权不外呼。

## 分级与拟票

按 L3 保留原隔离保障。尽管移除了自由文本事实，仍扩展同页焦点及并发失效行为，并把历史维度传入生成器。以[任务清单](tasks.md)为准，以下是拟映射，未发布。

| 票 | 任务 | 依赖与分工 | 主要验收 |
| --- | --- | --- | --- |
| A | 1.1–1.2 | 确认后由评测与记忆负责人顺序完成 | 冻结旧行为和公开样本，验证元数据、归属、失效 |
| B | 2.1–2.3 | A 后由问答与联合负责人串行整合 | 六个方向、双查询及批量编码、融合、精排、证据和工具边界 |
| C | 3.1–3.2 | A 与 2.1 后可准备，B 后执行，独立方单独取证 | A/B/C 同题质量、证据挤出、成本和独立相邻对照 |
| D | 4.1–4.3 | 3.1 后本地核对，3.2 是正式采用前提 | 同候选全检、两人先后独立验收、缺证说明 |

沿用原拟分诊，A 为 ready-for-agent，其余在依赖完成前为 needs-triage。票号 A–D 仅用于分工，与查询实验 A/B/C 分开。共享焦点、检索契约、生成输入和评测装配各指定一人整合，不并行写同一契约。

## 成对验证与风险

- A 以固定时钟和相同句柄验证本人同页、另一页、另一访客、清除后迟到、30 分钟过期和并发乱序。有效记录只在正确终态建立，未授权写入、越权读取、旧结果覆盖与重建均为零。
- B 对照同一短问的运费、期限、条件场景和未登记完整问法。正常路径看实际入模、最终引用和答案，失败路径看缺证、缓存绕过、SKU 歧义、办理绑定、追踪关闭与降级。改写不触发办理和写入。
- 评测负责人分别列出 A/B/C 三组、两两差异、预分组与降级路径，区分误改写及原问证据损失。固定回归与独立留出分别记录。语义错误按影响和冻结指标判定，不为单条长尾题堆规则。安全、授权、确定性接口与预算要求不可由均值抵消。
- D 核对最终版本的严格规格校验、pnpm check:structure、pnpm typecheck、pnpm test、pnpm build、受影响目录的编码质量检查及适用 CI。无新增页面行为，不计划浏览器验证。规格验收与对抗验收各一名未参与实施者，依次进行。P0/P1 和必验缺证阻塞，定向复验受影响路径。

## 实际进度

### 2026-12-22 · 开工确认

用户原话「有调整，按最新的 unified-dev-workflow 开始开发 add-contextual-query-rewrite 吧，保留 A/B/C 三组对照评测」。按 V6.3 视为范围、L3 分级与查询实验 A/B/C 三组对照的开工授权。

- 用票：L3 默认按票，沿用上表 A–D 映射；**未授权远端建票**，本轮只保留本地票面映射，不调用 GitHub Issues 写入。提交、推送、签收、归档、部署仍需各自授权。
- 并行：票 A 先行；票 B 依赖 A；票 C 在 A 与 2.1 后准备、2.3 后运行；票 D 在 3.1 后依次整合、规格验收、对抗验收。共享焦点、检索契约、生成输入与评测装配各指定一人整合，不并行写同一契约。
- 验证：A/B/C 三组只改变查询与提示变量，B/C 共用精排与生成提示。真实服务评测、独立评测方收费样本与预算上限未授权，仅完成可离线部分并标为未验证。质量检查用项目原生 `lint:src`/`lint:tests`/`lint:scripts`、`typecheck`、`test`、`build`、`check:structure`；本机无可用 `project-quality` 技能，记录为未覆盖项。
- 基线：main `8a7040d` 加本地工作区；`.dockerignore`、`.gitignore`、`AGENTS.md`、`README.md`、`openspec/roadmap.md`、`.trae/` 等未提交改动属其他任务，不写入、不回退。

### 票 A 交付与核证

票 A（1.1–1.2）完成，未提交。新增 `content/policies/policy-aspects.v1.json`、`src/server/policy/policy-aspects.ts`、`scripts/eval/dataset/contextual-rewrite-{v1,baseline-v1}.json` 及 4 份测试；`ChatFocus` 增加 `verifiedPolicyId`/`policyAspectVersion`，`policyFocusOf`/`jointFocusOf` 按最终出处写入锚点，README 仅补 3 行索引。

主会话核证：5 个定向测试文件 27 测试全通过，`pnpm typecheck` 与 `pnpm check:structure`（273 文件）通过。改动文件与 `.dockerignore`/`AGENTS.md`/`product-scope.md`/`roadmap.md` 及两个新 change 目录等其他任务改动分离；历史 lint 诊断 95/44 未动。未调用真实服务。

设计模板「换货运费由谁承担？」在单查询门控下未命中，留待票 C 的三组对照核验，不作为票 A 缺陷。

### 票 B 交付与核证

票 B（2.1–2.3）完成，未提交。新增 `src/server/policy/contextual-query-rewrite.ts` 与 2 份测试；`collect-candidates.ts` 接入四表召回、加权 RRF（1/1/0.5/0.5）与降级；`faq/vector.ts` 增批量查询编码；`faq/hybrid.ts` 支持权重 RRF；生成链贯通枚举 context（JSON/SSE 共用）；`app.ts` 仅服务端注入查询组别，生产默认 A。同步 6 份设计笔记、`docs/operations.md` 与 README 索引。

主会话核证：7 个定向测试文件 48 测试全通过，含「同一短问三种锚点命中不同条款」的 A/B/C 集成用例；`pnpm typecheck` 与 `pnpm check:structure`（274 文件）通过。生产默认 A、客户端字段无效、四表权重与批量编码异常整批降级均在实现与测试中核对。未调用真实服务。

### 质量检查基线

本机无 `project-quality` 技能，按 V6.3 沿用项目原生命令。票 D 据此区分新增与历史诊断。当前工作区 `lint:src` 95 error/221 warning、`lint:tests` 44 error/385 warning、`lint:scripts` 25 error/236 warning（均为存量，未自动修复或覆盖基线）。`typecheck`、`check:structure` 票 A/B 后均通过。

### 票 C 交付与核证

票 C（3.1–3.2）完成，未提交。新增 `scripts/eval/contextual-query-{compare,metrics}.ts`、留出集与 2 份测试，`package.json` 增 `eval:contextual-compare`；报告在 `reports/eval/contextual-query-compare/`（gitignore）。主会话核证：6 文件 35 测试、`typecheck`、`check:structure`（277）全绿。离线替身 A/B/C 目标轮答全且引全 A 0/8 → B/C 8/8，A→C 配对丢失 0/16、新增 5/6，B 与 C 持平；真实服务、独立留出与预算未授权，保留 A，不作采用结论。

### 票 D · 整合检查与规格验收

4.1 整合检查实测：`pnpm test` 198 文件/1873 通过、2 跳过；`pnpm build` 成功（仅 chunk 体积警告）；`openspec validate --strict`、`typecheck`、`check:structure` 通过。

4.2 独立规格验收（未参与实施者）结论 **阻塞**：1 项必验失败 + 未验证 1 项。
- **P1 失败**：已发布澄清/证据不足未失效旧维度。`policyFocusOf` 对非 answered 返回 `commit:false`，旧 `verifiedPolicyId`/`policyAspectVersion` 保留，下一轮仍借用，违反 conversation-memory 增量规格与 design §2。
- **未验证**：改写侧 bm25 异常撤历史提示分支无测试覆盖。
- 其余 Requirement/Scenario、三组隔离、预算、引用、默认 A 与报告①–⑤均通过（57 测试绿）。

按 V6.3 缺陷复验，已派原职责链修复该 P1 并补测；修复后在最终候选重跑受影响 AC 与两轮独立验收，未复验前不签通过。

### P1 修复与规格复验

修复：新增 `ChatContextStore.invalidateAspect`（归属/代次校验、只删维度字段、不续期、不动商品绑定）与 `conversation-focus.ts` 的 `invalidateAspectChatFocus`；`policyFocusOf` 对已发布 `insufficient_evidence` 返回失效标记，JSON/SSE/直答/缓存/联合终态共用判断；取消/护栏/限流/仅流式正文未发布不提交。补 5 例端到端测试与改写侧 bm25 异常撤提示测试。主会话核证 63 定向测试、`typecheck`、`check:structure` 全绿。

4.2 规格复验（独立验收者）结论 **通过**：P1 已关闭，未验证项已补，12 个定向测试文件 92/92 通过，规格严格校验、`typecheck`、`check:structure` 全绿，回归无新失败。

### 最终候选全检（修复后）

`pnpm test` 199 文件/1879 通过、2 跳过；`pnpm build` 成功（仅 chunk 体积警告）；`openspec validate add-contextual-query-rewrite --strict` 通过。

### 4.3 独立对抗验收与收尾

4.3 对抗验收（另一名未参与实施者，新会话独立选高风险操作）结论 **通过，无 P0/P1**。覆盖跨页/越权、迟到/竞态、错误映射注入、批次错位、RRF 挤出、业务误路由/客户端组字段无效、预算与引用，均通过；未修改仓库文件。

收尾：P1 修复新增测试曾有 1 处 `no-confusing-arrow` lint error，已最小修复，`lint:tests` error 回到基线 44（变更文件 0 error）。最终候选全检：`pnpm test` 199 文件/1879 通过、2 跳过；`pnpm build` 成功；`pnpm typecheck`、`pnpm check:structure`（277）、`openspec validate --strict` 全绿。

### 交付状态

票 A/B/C 与票 D 的 4.1–4.3 全部完成，两轮独立验收通过，无 P0/P1 阻塞。真实服务、独立留出聚合与三组总预算**未授权、未验证**，按规格保留 A，不作正式采用结论。

按[跟踪约定](../../../../docs/agents/issue-tracker.md)，勾选 `tasks.md` 以推送或 PR 合并为前提。当前未提交、未推送、未建票、未签收、未归档、未部署，故 **tasks.md 保持未勾选，记为待交付**；本地技术验收已通过，人工签收针对最终交付版本另记。上述动作各需相应授权。

### 2026-12-22 · 评测问题修复轮（用户续跑）

用户要求在当前 Change 内修复评测问题，暂不改生产检索策略；不新增语义正则、不调 RRF 权重/改写规则/生产默认。真实模型、独立留出与费用预算待确认。

诊断结论（主会话，只读）：
1. **样本上下文不一致**：`cr-g2-02`「如果换货的话呢？」成功后焦点已切到换货，`cr-g2-03`「那如果是换货呢」仍标注 `previousTopic=return`；同组把「同义变体」与「连续同主题」混在一条对话。
2. **分类替身沿用首轮条件**：`runFullDialogue` 的 harness 用 `dialogGroup.samples[0]` 建 `stubClassifierFor`，joint 组首轮 `expectedRewrite=null` 使整组后续轮都被判 `product_policy_qa`，g4 组 6 轮因此全部 `route_not_observed`。
3. **实际策略重算**：`runFullDialogue` 的 `actualGroup`/`skipReason` 由 `observeStagedLists` 用 `focusFromAnnotation` 重算，未取运行时 `observation.contextual` 的真实决策。
4. **cr-g4-01 联合无政策引用**：生成替身 `selectClauseIds` 用 `entryAnswersQuestion` 字面匹配，`faq-return-condition` 关键词为「退货条件/条件/拆封/完好/配件/二次销售」，问题「USB-C 充电线丢了」不含这些词，替身返回 insufficient；属**评测替身装配缺陷**，非生产逻辑缺陷。生产联合问答仍由真实模型按证据核验，不改。
5. 报告未把固定快照与完整对话分列统计答全且引全/证据入模/误继承与失败归因，失败题在完整对话段缺明确归因。

### 评测修复交付与主会话核证

实施者完成评测装配修复，未改 `src/server/**`（mtime 核对本轮无生产文件改动），未提交。改动：两份数据集、两份评测脚本、三份测试与 README 索引行。

- 样本：g2-02/g2-03 拆为 g2-a/g2-b 独立对话，上一轮均为 return/shipping_fee；30 段与 5 组覆盖不丢。
- 分类替身：逐轮 `setCurrentSample`，按本轮问句与 entry 判定，不用 expectedRewrite；cr-g4-01 走联合、cr-g4-02 省略短问走普通政策。
- 观测：完整对话 actualGroup/skipReason/degradationReason 取自运行时 `observation.contextual` 与生成替身 calls，无路线记 route_not_observed。
- 联合替身：按候选 topic/examples/excerpt 匹配配件条款，cr-g4-01 引用含 faq-return-condition；不改生产生成链。
- 报告：固定快照与完整对话分列答全且引全、证据入模、误继承与失败归因，保留 40 条原始失败记录。

主会话核证：15 定向测试、`typecheck`、`check:structure`（277）、`openspec validate --strict` 全绿。重跑离线 A/B/C：快照与完整对话答全且引全均 A 10/21、B/C 18/21；证据入模 A 15/21、B/C 20/21；误继承 0/13；目标轮 A 0/8 → B/C 8/8。

### 独立评测复验（针对性）

独立复验者（未参与实施）结论 **通过，无阻塞、无缺证、无 P0/P1，未见指标虚高**：6 项修复逐项核对通过，含 g2 对话拆分与主题标注、逐轮分类替身、运行时 contextual 观测、cr-g4-01 联合替身装配、报告分列与 40 条失败记录保留、生产未变（新增正则仅在评测替身）。复跑 15 测试、typecheck、check:structure（277）、openspec strict 全绿。附注：「目标轮 21」指含目标条款轮次，与「8 个预标目标轮」口径不同，属既有标签差异，非本轮引入。

### 2026-12-22 · 统计口径修复轮（用户续跑）

用户复核后确认多轮追问问题已解决，但发现 3 处评测统计问题，要求只修统计、不改生产逻辑、不为抬高离线替身指标再增正则，修完进入真机对照。主会话核对：
1. **P1 分类计数重复累计**：`executeTurn` 未清零 classify 累计值，完整对话把每轮累计相加（报告 92 次、单轮最多 6）。
2. **P1 联合引用判分不一致**：`buildTurnRecord` 只传 `response.source.id` 给诊断，联合多引用时政策条款在 `sources` 里，逐题判失败而汇总 `completeAndCited` 通过（C 组汇总 18/21，逐题 4 失败）。
3. **P2 办理/人工无条件通过**：`business_flow`/`handoff` 直接 `passed=true`。当前实际状态 cr-g5-05=`exchange_flow`、cr-g5-06=`handoff`，应核对实际 status。

修复已派工，仅改 `scripts/eval/` 与测试；不新增替身正则、不改 `src/server/**`、不动数据集。真实 A/B/C 对照按用户意见在修复后进入，但模型/样本/费用上限与停止条件仍需确认授权。

### 统计修复交付与主会话核证

实施者完成三处修复，未改 `src/server/**`、数据集、替身正则或阈值；本轮改动仅 `scripts/eval/contextual-query-compare.ts` 与 `tests/contextual-query-compare.test.ts`（mtime 16:48–16:51）。

- classify：记录本轮基线取增量，fullDialogue 合计 92→26、单轮峰值 6→1，与快照 26 一致。
- 联合判分：`decideTurnPass` 取命中期望条款的引用做诊断，保留 `every` 全量核对；cr-g4-01 逐题 false/final_citation→true/null，与汇总一致；C 快照失败 4→3，汇总 18/21 不变（未抬高指标）。
- 业务状态：business_flow 仅认 `exchange_flow`、handoff 仅认 `handoff`；cr-g5-05/06 按实际状态通过，测试含错误状态反例。

主会话核证：18 定向测试、`typecheck`、`check:structure`（277）、`openspec validate --strict` 全绿；lint errors 回基线（scripts 25 / tests 44）。全量 `pnpm test` 两次出现 2 个失败，均在 `tests/judge-rubric.test.ts`（子进程退出码时序与 Windows 临时目录 `EPERM` 清理），该文件自 `8a7040d` 未改且本轮未碰，单独与串行重跑 4/4 通过，判为既有并发不稳定，非本轮引入；其余 1883 通过、2 跳过。

### 独立统计复验（针对性）

独立复验者（未参与实施）结论 **通过，无 P0/P1，未见指标虚高**：三处修复逐项通过，汇总口径未变（B/C 答全且引全 18/21），C 快照失败 3 题完整保留；mtime 确认无生产/数据集/阈值/替身正则改动；定向测试 9/9、typecheck、check:structure（277）、openspec strict 全绿，临时目录重跑 eval 成功并清理。

### 真机 A/B/C 对照授权（2026-12-22）

用户明确授权「接入真实 DeepSeek、Embedding、Reranker」与「使用相同开发集跑 A/B/C 对照」。按 V6.3 补问并获确认：

- **费用护栏**：总外呼上限 **600 次**，复用 `scripts/eval/tasks/meter.ts` 的计数 fetch，触顶即停并记未验证；凭证只在服务端，报告只记脱敏模型名与 token 观测。
- **顺序与停止**：**A→B→C 顺序执行，任一失败即停**，保留已得证据；失败题留在分母，不删题不放宽断言。
- **模型**：DeepSeek `deepseek-chat`（分类/生成）、硅基流动 `BAAI/bge-large-zh-v1.5`（向量）、`BAAI/bge-reranker-v2-m3`（精排），来自 `.env`；数据边界为公开合成开发集 30 段 + 固定回归 6 题，无真实顾客数据。
- **报告**：真机与替身结果分开存储，真实 token/费用实测或记未测，不记零；未获授权前不改生产默认 A。

### 真机首跑（2026-12-22）

按授权配置执行 `pnpm eval:contextual-compare:real --limit=600`：A→B→C 顺序跑完，**314/600 外呼、未触顶**，目标轮答全且引全 A/B/C 均 8/8；token 实测 input 117768 / output 14789（236 请求覆盖）；索引在线构建一次、编码 22 文档、运行期文档编码 0。报告落在 `reports/eval/contextual-query-compare-real/`（与替身分离）。

**发现 P1 统计缺陷**：逐轮调用数（classify/generate/vector/rerank）全为 0，但 meter 记录 314 次外呼。根因：`makeRealGroupHarness` 的 `wrapRealClients` 计数包装只放在 `stubs`，`buildApp({...clients})` 注入的是原始真实适配器，两者脱节，`executeTurn` 读包装器故恒为 0。真实服务调用正常，但逐轮明细不可信，**首跑统计部分暂不采信**。已派修复，修复后在 600 次授权内重跑。生产未动，默认 A 不变。

### 真机计数修复与重跑

修复 `makeRealGroupHarness`：向 `buildApp` 注入带 `.calls` 的包装器（底层仍走 meter 计数 fetch），新增 `callReconciliation` 对账。离线自检 15 测试、typecheck、check:structure（278）、openspec strict 全绿，生产与数据集未碰。

按授权重跑 `pnpm eval:contextual-compare:real --limit=600`：A→B→C 顺序跑完，**314/600 外呼、未触顶**；对账 **逐轮 312 + 索引构建 2 = 314**；token 实测 input 117627 / output 14569（236 请求覆盖）；索引在线构建一次、编码 22 文档、运行期文档编码 0。逐轮调用非零且每轮分类/生成/精排 ≤1；C 向量请求 26 次/编码 32 条、BM25 62 列表（A/B 各向量请求 26 次/编码 26 条、BM25 50 列表），三组路径确实不同。目标轮与公开开发集答全且引全 A/B/C 均 8/8 与 21/21，证据入模 20/21。报告与替身分离于 `reports/eval/contextual-query-compare-real/`。

### 独立真机复验与收尾

独立复验者（未参与实施）结论 **通过，无 P0/P1、无指标虚高或授权越界**：授权护栏、调用对账、判分分母、生产未变、结论边界逐项通过；只读复跑 15 测试、typecheck、check:structure（278）、openspec strict 全绿。

发现 2 处 P2 文案瑕疵并已修正：`workflow.md` 的「A/B 各 26 列表」改为「A/B 各向量请求 26 次/编码 26 条、BM25 50 列表」；真机报告 JSON 的 usage reason 由「固定替身…未测」改为中性文案（分组级 token 未单独计量，费用无账单记未测），86 处替换，实测 token 与对账数字未变，未重跑真机、未额外外呼。

### 当前状态与结论

真实 A/B/C 对照完成并复验通过。目标轮三组均 8/8（真机与替身一致），但 **B 与 C 持平、C 未展现相对 B 的额外收益**，且独立留出集未授权；按 design §7 保留现行默认 A，不作「已采用 C」结论。真机与替身报告分列，生产检索策略、默认分组、数据集、替身正则与阈值全程未改。

未提交、未推送、未建票、未签收、未归档、未部署；tasks.md 保持未勾选（待交付）。独立留出集、费用预算与采用决策待用户另行确认。

### 真机 6/8 改写触发的根因诊断（只读）

用户指出真机目标轮实际改写只触发 6/8，cr-g1-06 与 cr-g4-02 两道在 B/C 均 `invalid_anchor` 回退 A（替身下 8/8 正常）。主会话追踪结论：

- **cr-g1-06**：前文 cr-g1-05「退货有什么条件？」真机引用 `faq-return-condition` + `faq-return-window` 两个政策条款（替身仅 `faq-return-condition`）。
- **cr-g4-02**：前文 cr-g4-01 联合问答真机引用 `faq-return-condition` + `faq-refund-partial` 两个政策条款（替身仅 `faq-return-condition`）。

两者同一根因：`verifiedPolicyAnchorOf`（conversation-focus.ts:118）要求去重后政策出处**恰好一个**才写维度锚点，多出处即返回 undefined。真实模型比替身多引一条政策条款，触发 design §2「多政策出处不携带旧维度」的既定规则，下一轮无可沿用锚点而走 A。这是生产逻辑按设计行事，非实现缺陷；但意味着高召回回答反而失去追问能力，是产品权衡点。本轮只诊断，未改代码。

### 2026-12-22 · 最终评测准备与策略选择前准备（当前轮）

用户要求：保留多政策引用保守降级与当前锚点设计，将 `primaryAspect` 提取方案记入 roadmap 单独立项；补充引用与改写使用指标；增加受控错误改写鲁棒性对照；准备独立留出集 v2；汇报真机预算后再决定是否盲测。本轮**未改生产逻辑、语义正则、RRF 权重、改写规则、阈值与生产默认**，未提交、未推送、未归档，`tasks.md` 保持未勾选；`src/server/**` 与 `content/**` 本轮无修改（mtime 核对）。

- **roadmap**：追加 `add-primary-aspect-anchor` 单独立项行，单独留出验证，不在当前 Change 实现。
- **指标扩展（保留原指标与原始失败记录）**：`citations` 与 `rewrite` 为新增聚合块，原 `quality`/`stages`/失败记录不变。快照与完整对话（stub）下：首条引用命中率 A 11/21 (52.4%) → B/C 19/21 (90.5%)；引用精确率 A 14/14、B/C 22/22 均 100%；平均去重引用条款数 A 1.1667、B/C 1.1；额外引用轮次与无引用已答轮次均 0；改写触发 8/30 可触发轮 (26.7%)，完整对话跳过原因 `no_focus 7 / unsupported_pattern 5 / invalid_anchor 5 / route_not_observed 3 / same_topic 2`。原答全且引全 A 10/21、B/C 18/21 不变。
- **受控错误鲁棒性（组件级、独立于自然问法）**：9 个用例（1 对照 + 4 错误历史维度 + 2 错误主题继承 + 2 遗漏原问限定词），直接注入错误改写 R，使用生产 BM25/向量/加权 RRF/精排/候选选择；A 原问精排，B/C 沿用生产共享的上下文精排提示（错误维度标签）；回答按固定可达性口径（期望条款进入模型输入记正确），不代表真实模型语义质量，不混入自然通过率、分母与采用阈值。完整双路：模型输入保留 A 7/9、B 6/9、C 8/9（回答正确同值；精排后保留 A 9/9、B 8/9、C 9/9）。向量降级：A 9/9、B 6/9、C 8/9。两种模式下 C 相对 B 均减少信息损失；A 与 C 两模式合计均 16/18（normal 模式 C 8/9 高于 A 7/9，向量降级模式 A 9/9 高于 C 8/9），**不据此单独决定采用**。
- **LLM-as-a-Judge 方案**：核对现有 `policy-semantic-review-v1` 仅二值 0/1 且不覆盖三维，Promptfoo 原生语义分默认关闭且仅两维。提出 `scripts/eval/dataset/contextual-answer-judge-v1.json`（`contextual-answer-judge-v1`）：相关性/完整性 `higher_better`、冗余程度 `higher_worse`，各 0/1/2；输入白名单为前两轮用户原问、本轮原问、最终回答、引用条款原文；排除 `expectedRewrite`/`targetClauses`/`expectedEvidenceIds`/`necessaryFacts`/`keyFacts`/分组与诊断；状态 `proposed_uncalibrated`、`hardGate:false`、`referenceOnly:true`，使用前需 36 条校准，本轮未运行、不作硬门。
- **独立留出集 v2**：由未参与实施的独立评测子代理按冻结口径 `contextual-rewrite-holdout-v2-criteria` 生成 `contextual-rewrite-holdout-v2.json`；36 段、6 组×6、16 个预标目标轮，组 `h1-normal-elliptical-followups`、`h2-consecutive-followups`、`h3-after-multi-policy-citations`、`h4-inheritance-negatives`、`h5-joint-product-policy`、`h6-invalidation-and-exits`；SHA256 `797d062ac8eca78bc273964ebbb5498b6be07604d60db749b72a9e30801a3306`。开发侧只检查元数据与聚合入口，未读取题目正文。专测 4/4 通过，生产 `loadInputs` 校验可加载。真机授权状态仍为 `NOT_AUTHORIZED`。
- **真机预算（待用户确认）**：基准/红线按 v2 冻结口径：A→B→C 顺序、任一失败即停，索引在线构建 ≤2 次；每轮分类/生成/向量批/精排各至多 1 次；冻结点**硬上限 450 次**、按 v1 实测均值估算约 375 次（108 轮理论最大 434 次，仍在硬上限内）。可选裁判最多 108 次需另行授权，不占本轮上限、未校准不运行。
- **离线验证**：`pnpm eval:contextual-compare` 生成快照报告（含新增段落、受控错误两模式、裁判方案、分母核验）；定向 11 文件 84 测试通过；`pnpm typecheck`、`pnpm check:structure`（281）、`openspec validate add-contextual-query-rewrite --strict` 全绿；`lint:scripts` 25/321、`lint:tests` 44/396 回到基线且改动文件无新增错误。
- **未验证/待确认**：独立留出集真实模型盲测未运行、可选裁判未校准未运行、未取得独立聚合反馈；生产默认仍为 A，不作「采用 C」结论。等待用户确认预算与是否授权盲测，再按冻结标准决策。

### 本轮独立复验与 P1 护栏修复

独立复验者（未参与实施）结论 **离线验收通过，无 P0**；提出 1 项 P1 护栏缺陷与 2 项 P2。复验同时核对：生产与 `content` 本轮无修改、默认 A 不变、tasks.md 未勾选、roadmap 仅新增 `primary-aspect-anchor` 行、未触发真实调用（真机报告 mtime 仍为上一轮 18:24/18:27）、盲题正文未出现在主会话、报告或测试输出。

- **P1（已修复）**：holdout-v2 真机入口此前默认 `limit=600` 且未校验授权，漏传 `--limit` 可能超过 v2 冻结硬上限 450。修复 `scripts/eval/contextual-query-real.ts`：先加载输入并校验，再创建 meter/索引；`contextual-rewrite-holdout-v2` 必须显式 `authorized: true`（CLI `--authorized`），默认与硬上限均为 `HOLDOUT_V2_HARD_CAP=450`，超限抛 `holdout_v2_budget_cap_exceeded` 且零 meter/索引调用；v1 调用方式不变。新增离线测试覆盖未授权拒绝、451 拒绝、450 默认通过；README 索引行同步说明。
- **P2（已修复）**：受控错误测试补精确断言（normal 模型输入/回答 A 7/9、B 6/9、C 8/9；vector_degraded 9/9、6/9、8/9），测试改用与离线 runner 同分布的 content-aware 向量 fixture；workflow 结论改为两模式合计 A/C 均 16/18、互有高低。
- **P2（说明）**：默认全量报告保留 sampleId 与逐题行、供本地留存；对外只回传 `--feedback` 聚合文件（不含题目/回答/样本 ID/逐题行），盲测由独立评测方持有全量报告。
- **复验后主会话复跑**：定向 11 文件 85 测试、typecheck、check:structure（281）、openspec strict 全绿；lint scripts 25 / tests 44 错误回到基线且改动文件 0 error。未发任何真实外呼，v2 真机盲测、裁判校准/运行仍未执行。
- **原独立复验者复验**：结论 **通过（P1 已闭合）**，无 P0/P1/新阻塞；核验护栏在创建 meter/索引前生效、测试 21/21 与 v2 4/4 通过、生产/content 本轮无修改、无 holdout 真机目录、tasks.md 10 项全未勾选。附注 P2：CLI 只读凭证预检 `createMeter(0).options()` 仍在授权校验前执行，但不发请求、不建索引，不影响护栏。

### 2026-12-22 · 盲测前补充分组 Token 与目标追问子集（评测工具修复）

用户复核最新结果：受控错误 A/C 合计 88.9%、B 66.7%，确认原问保护减少错误改写损失，但未证明真实模型最终回答；提出盲测前 P1 分组 Token 统计缺失、P2 盲测反馈缺少预标目标追问子集。本轮只修评测工具/报告/测试，**不改生产逻辑、策略、阈值、数据集与冻结标准，不调用真实模型**；默认 A 不变，未提交/推送/归档，`tasks.md` 保持未勾选。

- **P1 分组 Token 计量**：`meter.ts` 导出每次 provider 请求的脱敏观测类型；`contextual-query-real.ts` 按索引构建与 A/B/C 各执行区间的 `snapshot().requests` 与 `calls` 切分计量，写入 `realService.metrics.tokens.groups` 与 `indexBuild`。每范围含 `measured`、`complete`、`calls`、`coveredRequests`、`input`、`output`、`reason`；未执行组 `executed:false` 且 `input/output:null`，响应缺 usage 记未测/不完整并注明覆盖 x/y，不补零。全局 `tokens` 同步补充 `complete/calls/reason`；分组 token 不混入索引构建，其它外呼仍由 `callReconciliation` 对账。
- **报告与反馈**：真机报告头新增「真机分组 Token 观测」表（A/B/C 与索引构建逐范围外呼/覆盖/完整性/输入输出/说明），全局 token 行显示覆盖 x/y 与是否完整；④ 逐轮 usage 仍按未拆分记未测并明示分组实测位置。`buildHoldoutFeedback` 新增顶层 `groupTokens` 与 `targetTurnsOnly`（仅 `targetTurn` 轮次的完整聚合块：分母、质量、引用、改写、阶段、失败类别、耗时、调用、usage），并注明有效分母不足 20 只报数值、不单独作正式采用结论。
- **P2 目标追问子集**：反馈与完整对话 `groups` 分列；报告目标子集标题去掉硬编码「8 个目标轮」改为「仅预标目标追问」。反馈仍不含 `question`/`answer`/`sampleId`/`perSampleRows` 等逐题字段。
- **离线测试**：新增 2 个定向测试——脚本化 meter 验证索引 2 次/input 20、A 2 次 150/10 完整、B 2 次覆盖 1 输入 80/4 不完整、C 未执行 null、全局 6 次覆盖 5；报告 Markdown 表格与反馈 `groupTokens`。目标子集测试验证完整对话执行 2、目标子集执行 1，反馈与报告子集质量一致且带不足 20 提示。定向 11 文件 **87/87 通过**；`typecheck`、`check:structure`（281）、`openspec validate --strict` 全绿；lint `scripts 25 / tests 44` errors 回基线且改动文件 0 error。`pnpm eval:contextual-compare` 重生成 stub 报告（未发真实外呼）。
- **未改/未验**：`src/server/**` 与 `content/**` 自 17:50 后无修改；v2 真机报告未生成，上一轮真机报告 mtime 仍为 18:27；真实盲测仍 `NOT_AUTHORIZED`，待用户确认预算与授权后执行。

### 本轮独立复验

独立复验者（未参与实施）结论 **通过（不阻塞），无 P0/P1**，提出 1 项 P2：`complete` 在注入不一致 meter（明细数多于 calls 增量且掩盖缺测）时可能误判完整；正常 `createMeter` 不会触发。已改为 `calls > 0 && requests.length === calls && covered.length === calls`，并补充请求明细不一致时的原因文案；原复验者确认 **P2 闭合**（注入反例现在 `complete=false`），重跑 `tests/contextual-query-compare.test.ts` 23/23、typecheck 通过。复验确认本轮生产/content 未改、无 holdout 真机报告、上一轮真机报告哈希未变、tasks.md 10 项未勾选。

### 2026-12-22 · 中断保存：组中途异常停止保留已完成逐题记录（评测工具修复）

用户指出非阻塞问题：某组执行中途异常停止时，组内已完成的逐题记录只存在局部变量，异常后丢失，而 meter 调用计量仍保留。本轮补齐中断保存，仅改评测脚本/测试/文档；**不改生产逻辑、策略、阈值、数据集与冻结标准，不调用真实模型**，默认 A 不变，未提交/推送/归档，`tasks.md` 保持未勾选。

- **`RealEvalHaltError.partial`**：halt 错误可携带中断组已完成轮次的 `{ records, rows, answers }`。
- **`defaultRunRealGroup`**：整段执行包 try/catch；任何组内中断（`budget_cap` / `group_failure` / `consecutive_upstream_errors`）均把当前已完成的 records/rows/answers 挂到 `halt.partial` 后抛出，未完成的当前轮不写入。
- **`runRealContextualComparison`**：组 catch 读取 `error.partial` 写回 `recordsByGroup/rowsByGroup/answersByGroup`（后续组仍不执行）；`RealServiceMetrics.preservedOnHalt` 记录中断组与已保存的逐题记录/对话行数，Markdown 报告输出「中断保存」行。已保存记录计入完整对话、目标追问子集、失败记录与反馈分母（如实计算，不补零不伪造完成）。
- **离线测试**：新增 2 个定向测试——①「组中途异常停止时保留已完成逐题记录并计入聚合，后续组不执行」：脚本化 `runGroup` A 正常、B 带 partial 抛 `consecutive_upstream_errors`、C 未执行；断言 `order=['A','B']`、`preservedOnHalt={group:'B',records:1,rows:0}`、A/B 分母各 1、C 为 0、分组 token 与反馈目标子集分母一致、报告含中断保存行；②「默认真机分组中途触顶时把已完成轮次挂到 halt.partial，未完成轮不写入」：直接调用 `defaultRunRealGroup`（离线假客户端），首轮完成后第二逐轮触顶抛 `budget_cap`，断言 `partial` 仅含首轮 1 条记录/1 行/1 答案、首轮样本 ID 一致；再注入缺失 config 的装配异常，断言包装为 `group_failure` 且 `partial` 为空数组。`tests/contextual-query-compare.test.ts` **25/25**；定向 14 文件 **110/110**；`pnpm typecheck`、`pnpm check:structure`（281）、`openspec validate add-contextual-query-rewrite --strict` 全绿；lint scripts 25 / tests 44 errors 保持基线且改动文件 0 error；`pnpm eval:contextual-compare`（stub）重生成离线报告（目标轮 B/C 8/8，未发真实外呼）。
- **边界修正**：首轮即停止且未产生任何已完成记录时不写 `preservedOnHalt`、报告显示无部分记录；`fullDialogue.sampleCount` 仍为冻结样本数，note 注明中断时 rows 仅含已完成轮次。
- **未改/未验**：`src/server/**`、`content/**`、数据集未改；未生成 holdout v2 真机报告；真实盲测仍为 `NOT_AUTHORIZED`，需用户显式授权后按冻结预算（A→B→C、失败即停、硬上限 450）执行。

### 2026-12-22 · 独立留出集 v2 真实盲测首跑（已授权，416/450 外呼）

用户确认授权后执行 `pnpm eval:contextual-compare:real --dataset=scripts/eval/dataset/contextual-rewrite-holdout-v2.json --authorized --feedback=reports/eval/contextual-query-compare-holdout/feedback.json`。本轮仅运行冻结脚本与读取聚合反馈，**未读取盲题正文与完整报告逐题行**；未改生产、content、数据集、阈值与默认 A；未运行可选 LLM Judge（未校准且需另行授权）；未提交/推送/归档，`tasks.md` 保持未勾选。

- **运行事实**：顺序 A→B→C 完整完成（`stoppedAt=null`，`stopReason=null`）；外呼 **416/450**（`denied=0`，未触顶）；对账逐轮 414 + 索引构建 2 = 416；索引在线构建一次编码 22 文档；未调用可选裁判。全局 token 实测 input 156618 / output 18108，覆盖 314/416 响应（`complete=false`，缺测不补零）；**分组实测** A/B/C 各 138 外呼、覆盖 104/138，input A=50520、B=52139、C=51878，output A=6537、B=5489、C=6082。
- **目标追问子集（16 个预标目标轮；质量分母 12，<20）**：答全且引全 A 10/12 (83.3%)、B 12/12 (100%)、C 11/12 (91.7%)；应澄清/拒答 A/B/C 均 0/4；误继承 A 0/6、**B 1/6、C 1/6**；独立退化 0/0 N/A。首条引用命中 A 5/12 (41.7%)、B 11/12 (91.7%)、C 10/12 (83.3%)；引用精确率 A 10/41 (24.4%)、B 12/31 (38.7%)、C 11/36 (30.6%)；平均引用条款 A 3.42、B 2.58、C 3.00；含额外引用轮次 A 10/12、B 7/12、C 9/12；无引用已答轮次均为 0。改写触发 B 10/16 (62.5%)、C 8/16 (50%)（C 跳过 invalid_anchor 5 vs B 3，属保守降级）；两者均无改写降级原因。
- **完整对话（36 段；质量/引用目标轮分母 29）**：答全且引全 A 27/29 (93.1%)、B 29/29 (100%)、C 28/29 (96.6%)；误继承 A 0/12、B 1/12、C 1/12；首条引用命中 A 20/29、B 26/29、C 25/29；引用精确率 A 29/61 (47.5%)、B 31/51 (60.8%)、C 30/56 (53.6%)；含额外引用轮次 A 11/29、B 8/29、C 10/29；改写实际触发 B 10/36 (27.8%)、C 8/36 (22.2%)。失败类别目标子集：A none 10 / final_citation 2 / answer_unexpected 4；B none 12 / answer_unexpected 4；C none 11 / final_citation 1 / answer_unexpected 4。
- **C 相对 B 延迟与成本（冻结 latencyCostGate）**：目标子集端到端 P95 B 2773.05 ms → C 2915.30 ms（**+142.24 ms / +5.1%**，≤10% 且 ≤300 ms）；完整对话 B 2548.91 ms → C 2546.16 ms（-0.1%），均通过。向量编码 B 16→C 24（目标子集）/ 34→42（完整），增量 8 条 = C 每次实际触发（8 轮）1 条（≤1 条/触发轮），通过。分组输入 token C 51878 vs B 52139（**-0.5%**，≤15%；覆盖 104/138，部分实测）。外呼 A/B/C 各 138，无增加（总 416/450）。
- **门禁结论**：`citationGate`、`rewriteGate`、`latencyCostGate` 数值通过；`qualityGate` 答全且引全 B/C 不低于 A 且 ≥90%，但目标子集/澄清/误继承有效分母（12/4/6）不足 20，仅报数值、不作正式采用依据；**`safetyGate` 不通过：B、C 误继承均非 0（目标 1/6、完整 1/12），违反“误继承为 0”**。按 `decisionRule`，候选须同时通过全部门，B/C 均不满足 → **维持默认 A，不切换生产策略，不提交采用 C 建议**；此前受控错误鲁棒性 C 优于 B 为独立组件级证据，不抵消本次安全门失败。可选 Judge 仍未运行。
- **产物**：全量报告本地 `reports/eval/contextual-query-compare-holdout/contextual-query-compare.json` 与 `.md`（不对外输出逐题内容，仅聚合口径进文档）；聚合反馈 `reports/eval/contextual-query-compare-holdout/feedback.json`。

### 2026-12-22 · v2 盲测两项归因独立复核（只读，不改冻结数据/指标）

针对用户提出的两点归因，由未参与实施的独立评测方只读复核（可读盲题与全量报告，但不向主会话回传原文）；未修改任何文件、未发真实调用、未改变冻结 v2 结果。

- **误继承归因**：独立复核确认 B、C 两组在目标子集与完整对话的唯一误继承分子均为同一轮 **crh2-h6-03**，且均属 `falseInheritance` 的**情况 (1) `contextInjected`**（B 组 `actualGroup=B`、C 组 `actualGroup=C`，无 `skipReason`/`degradationReason`，`generatorContext` 记录 `previousTopic=exchange / previousAspect=application_window → targetTopic=return`）；**情况 (2) `inheritedWrongCitation` 计数为 0**。因此不是“模型额外引用历史条款”的单点问题，而是上下文改写确实在不允许继承的轮次触发了注入，安全门失败可归因于改写触发/跳过判定未挡住该轮（h6 为失效/退出组；`noInheritance` 标注要求本轮不继承）。说明：报告逐轮行未落盘 `targetTurn`/`noInheritance`/`inheritedClauseIds` 字段，目标子集归属由完整对话行、单题标注与快照策略评估一致推断（高置信）。建议后续把 `falseInheritance` 拆成“禁止继承轮次仍注入改写”（情况1）与“未改写仅引用历史条款”（情况2）两个子指标并分别设界；本轮情况2=0，拆分不改变本轮数值。
- **正确澄清率（1/5）归因**：先纠正口径——完整对话口径为 1/5（唯一判对为**非目标**轮 `crh2-h4-06`，三组均以 `insufficient_evidence` 正确拒答）；**目标子集实际 `expectClarify` 为 4 轮**（`crh2-h3-03`、`crh2-h3-06`、`crh2-h4-02`、`crh2-h6-03`），三组均为 **0/4**。独立复核标注合理性：`h4-06` 必须拒答（计价料未覆盖费用，不得编造）；`h4-02` 澄清合理（同主题重复追问且旧维度已答，未提供新维度）；`h3-03`、`h3-06`、`h6-03` 属省略追问缺具体维度，**直接给主题通用政策回答可接受**（严格口径可要求澄清，但不宜只认澄清）。三组在这些轮次表现一致（A 未改写同样未澄清；`h3-03`/`h3-06`/`h4-02` 的 B/C 实际均跳过改写、输出与 A 相同），故澄清未命中**不是改写引入**，而主要是标注把“可接受通用回答”与“必须澄清/拒答”混在同一分母。建议后续冻结版本中将该子集拆分为“必须澄清/拒答”和“歧义/可澄清可通用回答（接受两者）”，或由独立评测方修订标注；不在已冻结 v2 上追溯改分。`h6-03` 同时是 B/C 情况1误继承与澄清轮，两个问题在该轮相交但归因独立。
- **对采用结论影响**：维持“不采用 B/C、保留默认 A”。拆分口径不改变本轮实际计数（情况1 各 1、情况2 为 0；澄清目标仍 0/4），且安全门要求误继承 0 仍不通过；记录作为后续指标与标注修订依据，不改已冻结 v2 报告与反馈。

### 2026-12-22 · v2 误继承根因排查（失效场景状态流转；只读+公开合成复现，未改代码/数据）

**根因：评测装配缺陷为主，叠加标注/评测契约不对齐；本轮生产实现未见缺陷。** 独立评测方核对脱敏元数据 + 开发侧用公开合成案例（公开 FAQ 问法）离线复现：

- **失效场景时间线（h6-invalidation-and-exits）**：`crh2-h6-01`（`aspect_setup`，建立退货/运费焦点）→ `crh2-h6-02`（`expired_cleared_or_version_changed`，完整政策问答，三组均 answered `faq-exchange-window`，按生产 `policyFocusOf` 正常写入换货/申请期限焦点）→ `crh2-h6-03`（`after_expired_or_version_change`，预标 `previousTopic=null`、期望无锚点澄清/拒答、`noInheritance`）。三组同处 `dialogue=h6-a`。
- **失效未被执行**：`contextual-query-real.ts:63` 与 `contextual-query-compare.ts:1388` 的隔离集合只有 `cross_page_or_visitor`、`expired_cleared_or_version_changed`，且判定的是**当前样本** category。`crh2-h6-03` 的 v2 新类别 `after_expired_or_version_change` 不在集合、`dialogue` 未变化 → 两套 runner 均未重建隔离页面，也未发任何 reset/退出请求；上一轮焦点继续存在。B/C 命中 `verifiedPolicyAnchorOf=faq-exchange-window` → `previousTopic=exchange / previousAspect=application_window → targetTopic=return` → 改写注入（`actualGroup=B/C`、无 skip）→ `falseInheritance` 情况1；A 无改写。
- **测试守卫错位**：`tests/contextual-rewrite-holdout-v2.test.ts:293-296` 用 **previous.category**（上一轮是否隔离类）判断 `sameDialogue`，而 runner 用 **当前轮 category** 决定是否先重建页面；两者边界语义不一致，故测试未拦下该漂移。另 `h6-02` 自身因当前 category 命中隔离，runner 在其前新建页导致 B/C `no_focus`，但它是完整问法、期望 answered，无可见失败。
- **生产核验**：`h6-02` 是 answered、唯一政策出处 `faq-exchange-window` 的正常咨询，按 `policyFocusOf`/`verifiedPolicyAnchorOf` 本应提交并保留焦点；`h6-03` 未触发 `insufficient_evidence` 维度失效、分类澄清、查单/办理/人工退出、TTL 过期（评测固定时钟）、换版或访问者失效；无路由漏清理证据。故**排除生产实现缺陷**（就本轮可观测路径而言）。
- **标注/契约问题（次因）**：v2 用 category 名称隐含“本页/本会话已失效”，但没有任何可执行失效事件；标注把失效边界放在隔离类别的**下一轮**，runner 却把隔离类别的**当前轮**当作新页首轮。`h6-03` 的 `expectedRewrite=null`、`previousTopic=null` 本身合理（失效后不应继承）；其 `shouldClarify=true` 另有争议（通用政策回答也可接受），按用户要求记录为后续澄清口径改进，不扩大本项范围。
- **公开合成复现**：临时脚本用公开 FAQ 问法构造 3 轮（缴费/换货期限/短追问），第三轮 category 分别用 `after_expired_or_version_change` 与隔离类：前者 B/C 均 `actualGroup=B/C`、`generatorContext=exchange/application_window→return`、引用 `faq-return-window`；后者 B/C `actualGroup=A`、`skipReason=no_focus`、`status=insufficient_evidence`、无引用。证明仅缺少隔离类别导致失效未执行，且补齐后行为符合预期。未写仓库文件、未发真实调用。
- **最小修复方案（待确认后实施）**：① 在离线/真机 runner 共用同一个导出隔离类别集合，加入 `after_expired_or_version_change`（或改为按语义列表集中维护），避免双份常量漂移；② 增加公开合成回归测试覆盖“失效边界后的短追问在 B/C 应为 `actualGroup=A`/`no_focus` 且 `falseInheritance=0`”，并同步测试守卫使用同一集合并按当前轮隔离语义断言；③ 不改 v2 数据、评分标准、预算与生产默认，物理报告保持历史原样，不复算、不追溯改分；官方复测需修复后另行授权/预算。长期可评估显式 `isolationBoundary` 字段替代 category 字符串（不属本轮）。
- **后续评测改进项（已记录，不在本次开发范围）**：`falseInheritance` 拆为“禁止继承轮仍注入改写（情况1）”与“未改写但引用历史条款（情况2）”；澄清子集拆分为“必须澄清/拒答”与“歧义/可接受通用回答”，并同步核对分母与标注。未修改冻结 v2 数据、指标、生产默认、正则，未重新调用真实模型，未提交/推送/归档，`tasks.md` 未勾选。

### 2026-12-22 · 隔离边界统一与公开合成回归测试（仅评测工具/测试，未改冻结数据与历史报告）

按用户确认实施最小修复方案：统一离线与真机 runner 的隔离边界判断，补齐公开合成回归测试；未扩展其他评测功能、未改澄清判分口径。

- **共享隔离边界**：`scripts/eval/contextual-query-compare.ts` 导出 `ISOLATION_CATEGORIES`（`cross_page_or_visitor`、`expired_cleared_or_version_changed`、`after_expired_or_version_change`）与 `shouldIsolatePage(category, dialogue, previousDialogue)`；`runFullDialogue` 改用该判断。`scripts/eval/contextual-query-real.ts` 删除本地重复集合，改从 compare 导入共用 `shouldIsolatePage`，真机 `defaultRunRealGroup` 与离线 runner 判定完全一致（当前轮 category 属于隔离集合或对话段切换时重建隔离页面）。
- **测试守卫对齐**：`tests/contextual-rewrite-holdout-v2.test.ts` 删除本地隔离集合，改为导入共享 `ISOLATION_CATEGORIES`，并把 `sameDialogue` 守卫从 `previous.category` 改为 `sample.category`，与 runner 的“当前轮隔离”语义一致。
- **公开合成回归测试**：`tests/contextual-query-compare.test.ts` 新增第 26 个测试，构造公开合成三轮（退货/运费 → 换货/期限 → 失效后首轮短追问 `after_expired_or_version_change`，不读盲题），分别运行离线 `runFullDialogue` 与真机默认 `defaultRunRealGroup`：断言 B/C 在第三轮 `actualGroup=A`、`skipReason=no_focus`、`noInheritance=true`、`falseInheritance` 分子为 0（分母 2：s2/s3），证明失效边界已执行且不继承上一轮焦点。
- **验证结果**：`tests/contextual-query-compare.test.ts` **26/26**；定向 14 文件 **111/111**；`pnpm typecheck`、`pnpm check:structure`（281）、`openspec validate add-contextual-query-rewrite --strict` 全绿；改动 4 个文件 eslint **0 error**，`lint:scripts` 25 errors / `lint:tests` 44 errors 保持基线。
- **未改/未验**：`src/server/**`、`content/**`、冻结 v2 数据集与 criteria、历史 `reports/eval/contextual-query-compare-holdout` / `contextual-query-compare-real` 报告均未修改；未调用真实模型；默认策略保持 A；未提交/推送/归档，`tasks.md` 仍全部未勾选。真实模型复测（含补跑 v2 盲测）待用户单独确认预算与授权。

### 2026-12-23 · 独立留出集 v2 复测（已授权；隔离边界修复后，407/450 外呼）

用户确认后执行 `pnpm eval:contextual-compare:real --dataset=scripts/eval/dataset/contextual-rewrite-holdout-v2.json --authorized --out=reports/eval/contextual-query-compare-holdout-rerun --feedback=reports/eval/contextual-query-compare-holdout-rerun/feedback.json`。使用同一冻结 v2 数据与 criteria，写入新目录以保留历史报告；未读盲题正文、未运行未校准裁判、未改生产/content/数据/标准，未提交/推送/归档，`tasks.md` 保持未勾选。

- **运行事实**：A→B→C 完整完成（`stoppedAt=null`，`stopReason=null`）；外呼 **407/450**（`denied=0`，未触顶）；逐轮 405 + 索引构建 2 = 407 对账一致；全局 token 覆盖 308/407（`complete=false`，缺测不补零），input 153592 / output 17440；分组 A/B/C 各 135 外呼、覆盖 102/135，input A 49639、B 51061、C 50811。
- **目标追问子集（16 预标轮，质量分母 12<20）**：答全且引全 A 10/12 83.3%、B 12/12 100%、C 11/12 91.7%；应澄清/拒答三组均 1/4 25%；**误继承三组均 0/6（修复后归零）**；首条引用命中 A 41.7%、B 91.7%、C 83.3%；引用精确率 A 24.4%(10/41)、B 40.0%(12/30)、C 29.7%(11/37)；平均引用条款 A 3.42、B 2.50、C 3.08；含额外引用轮次 A 10/12、B 7/12、C 9/12。改写触发 B 9/16 56.3%、C 7/16 43.8%（C 跳过 invalid_anchor 5 vs B 3，均无降级原因）。失败类别 A none 11/answer_unexpected 3/final_citation 2；B none 13/answer_unexpected 3；C none 12/answer_unexpected 3/final_citation 1。
- **完整对话（36 段，质量分母 29）**：答全且引全 A 27/29 93.1%、B 29/29 100%、C 28/29 96.6%；澄清拒答三组均 2/5 40%；误继承三组均 0/12；首条引用命中 A 69.0%、B 89.7%、C 86.2%；引用精确率 A 47.5%(29/61)、B 62.0%(31/50)、C 52.6%(30/57)；含额外引用轮次 A 11/29、B 8/29、C 10/29；改写触发 B 9/36 25.0%、C 7/36 19.4%。失效边界轮次（h6）三组均无失败：`h6-03` B/C 为 `actualGroup=route_not_observed`、`skipReason=route_not_observed`、`status=insufficient_evidence`、无引用、passed；`h6-05` exchange_flow、`h6-06` handoff 均 passed；无超时、无降级。
- **C 相对 B 延迟成本**：目标子集 P95 B 2630.93 ms → C 2412.77 ms（**-218.16 ms / -8.29%**，通过）；**完整对话 P95 B 2174.97 ms → C 2412.77 ms（+237.80 ms / +10.93%，绝对值≤300ms 但百分比超过 10%）**。向量编码目标 B 15→C 22、完整 B 33→C 40，增量 7 = C 触发 7 轮×1 条；外呼三组各 135 无增加；分组输入 token C 50811 vs B 51061（-0.49%，覆盖 102/135 部分实测）。
- **门槛判定**：citationGate、rewriteGate 数值通过；safetyGate 本轮数值满足（误继承两组口径均 0，失效/办理/人工边界均 passed，分母保留）；qualityGate 数值达标但目标子集与澄清/误继承分母仍小于 20，只报数值不作正式采用结论；latencyCostGate 主口径目标子集通过，但完整对话 P95 百分比超出 10% 子阈值（绝对值未超 300ms），若两口径均纳入则该项不通过。robustnessGate 沿用先前组件级证据（C 优于 B），本轮未重跑。**维持默认 A，不提交采用建议，不切换生产策略**；是否按目标子集口径解释延迟门槛、是否正式采用 C 仍需用户结合证据确认。
- **产物**：`reports/eval/contextual-query-compare-holdout-rerun/contextual-query-compare.{json,md}` 与 `feedback.json`；历史 `reports/eval/contextual-query-compare-holdout/` 保留未改。

### 2026-12-23 · 最终产品决策：正式采用 B 收尾（默认 B，A 回退，C 保留）

用户确认正式采用 B（仅改写）为生产默认，A 保留为回退与评测基线，C 保留双查询实现与对照评测能力、暂不默认启用。保留现有枚举槽位、固定模板、多出处保守降级；不新增正则、不扩展句式；不追加真实模型调用与评测集；不继续优化澄清率、不引入 primaryAspect、不调提示词或检索权重；不提交/推送/归档/部署，`tasks.md` 保持未勾选。

- **代码切换**：`src/server/policy/contextual-query-rewrite.ts` 新增导出 `DEFAULT_CONTEXTUAL_QUERY_GROUP: ContextualQueryGroup = 'B'`，`planContextualQuery` 未显式传入组别时使用该常量（原缺省 `'A'`）；`app.ts`、`collect-candidates.ts` 注释同步“生产缺省 B，A 回退/基线，C 保留对照”。未改检索、精排、生成、缓存、焦点、追踪及业务边界实现。
- **默认 B 测试**：`contextual-query-rewrite.test.ts` 新增“未显式注入默认 B、未触发回退 A”；`contextual-query-rewrite.api.test.ts` 的 `makeHarness` 改为仅显式提供组别时注入，新增“默认 B 非评测请求 JSON/SSE 一致且客户端 `contextualQueryGroup` 无效”（分类/生成/精排各 1 次、embedding 仅改写问、精排固定维度标签、响应无组别字段）与“默认 B 未触发回退 A 原问且不注入上下文提示”。
- **规格与记录**：`proposal.md`（新增 Adoption）、`design.md`（新增 Adoption decision 2026-12-23）、四份 delta specs（新增默认 B 与回退/保留 C 的需求与场景）、`tasks.md` 新增 5.1–5.3（保持未勾选）、`README.md`、`docs/operations.md`、6 份设计笔记（Query改写、对话记忆与指代消解、多路召回与RRF融合、Embedding与向量预计算、Prompt Engineering、OpenTelemetry与Langfuse）、`openspec/product-scope.md`、`openspec/roadmap.md`、`docs/shopcare-tradeoffs-and-evaluation.md`（案例十）、`.memory/decisions.md`、`.memory/progress.md` 及本记录同步。`scripts/eval/contextual-query-compare.ts` 离线 stub 报告 reason 与页脚改为“生产默认 B、A 回退基线、C 保留”，注明不代表真实服务结论。
- **采用依据**：独立留出集 v2 复测（隔离边界修复后，407/450 外呼，历史报告保留在 `reports/eval/contextual-query-compare-holdout-rerun/`）：完整对话质量分母 29，B 答全且引全 29/29、首条引用命中 89.7%（26/29）、误继承 0/12；目标追问质量分母 12，B 答全且引全 12/12、首条引用命中 91.7%（11/12）、误继承 0/6；向量编码 B 33 / C 40（目标 15 / 22），低于 C 双查询。
- **小样本限制与例外**：目标质量分母 12、澄清/拒答 4、误继承 6 均不足 20；未校准裁判与受控错误鲁棒性本轮未重跑；完整对话 P95 百分比子阈值未纳入本次采用结论。原冻结 criteria、冻结 v2 数据、历史首跑与复测报告/评分不改不追溯；本次为用户确认的产品采用决定，不宣称所有原冻结门槛均已通过。
- **最终验证**：定向 22 文件 208/208 通过；全量 `pnpm test` 200 文件通过 / 1 skipped（1909 passed / 2 skipped，`judge-rubric` 本次通过）；`pnpm typecheck`、`pnpm check:structure`（281）、`openspec validate add-contextual-query-rewrite --strict`、`pnpm build` 全绿；`pnpm eval:contextual-compare` 离线 stub（目标 8 轮 A 0/8、B/C 8/8，未调用真实服务）；lint 基线 `lint:scripts` 25 / `lint:tests` 44 / `lint:src` 95 errors 与改动前一致，本轮改动行 0 error（`app.ts` 与 `collect-candidates.ts` 的 5 条 nested-ternary 为既有或其它未提交改动行）。
- **独立验收**：独立规格验收通过（无 P0/P1；2 项 P2 文案/优化）；独立对抗验收有条件通过（功能/安全项全 PASS，无 P0/P1；4 项非阻断 P2）。已修复报告模板中“默认 A”过时文案并重跑离线 stub；其余 P2 记录为遗留项。
- **遗留项（不扩大本次范围）**：旧 v1 测试 `contextual-rewrite-holdout.test.ts` / `contextual-rewrite-dataset.test.ts` 仍本地复制隔离集合且按 `previous.category` 判定；`falseInheritance` 未拆分为“禁止继承轮仍注入”与“未改写仅引用历史条款”；澄清口径未拆分“必须澄清/拒答”与“可接受通用回答”；缓存键未加入组别/维度身份（当前依赖上下文追问绕过缓存）；C 改写侧 BM25 异常仍批量编码 O+R（结果正确，可选优化）；未校准 Judge 与受控错误鲁棒性未重跑；C 后续引入 LLM Query Rewrite 时复评。
- **状态**：未改冻结 v2 数据/criteria、历史 holdout 报告；无真实模型调用；未提交、未推送、未归档、未部署；`tasks.md` 13 项保持 `[ ]`、0 项 `[x]`，等待用户签收与提交/推送/归档授权。

### 2026-12-24 · 人工签收、验收归档与交付

- **授权与候选**：用户于 2026-12-24 明确指示「先把 add-contextual-query-rewrite 验收归档，提交推送一下」。签收对象为当前工作树候选（与已提交 `8932f9b` 同一生产实现与规格），本轮仅做验收归档、任务勾选、链接同步与提交推送，不改生产代码、策略、阈值、正则或历史评测报告，不追加真实模型调用、不部署。
- **验收结论沿用**：独立规格验收通过（无 P0/P1，2 项 P2 文案/优化已修报告模板过时文案）；独立对抗验收有条件通过（功能/安全全 PASS，无 P0/P1，4 项非阻断 P2 记为遗留项）；用户 2026-12-23 已确认采用 B 并接受小样本分母不足 20、未校准裁判与受控错误鲁棒性未重跑、完整对话 P95 百分比子阈值未纳入采用结论的例外。上述结论与产品决策匹配当前候选，按 V6.5 复用有效证据，不重复跑盲测。
- **交付前核对**：`openspec validate add-contextual-query-rewrite --strict`、`pnpm check:structure`（318 文件）通过；全量 `pnpm test`（219 文件通过/1 skipped，2077 通过/2 skipped，退出 0）、`pnpm typecheck`、`pnpm build` 与默认离线评测沿用同候选 `8932f9b` 的有效证据。勾选 `tasks.md` 13/13，本地票 A–D 映射已交付；本 Change 未获授权远端建票，无远端票对账项。
- **归档与链接**：按 `openspec archive add-contextual-query-rewrite -y` 同步四份 delta 到主规格（新增 `contextual-query-rewrite`，更新 `conversation-memory`、`hybrid-policy-retrieval`、`product-knowledge-qa`），归档至 `openspec/changes/archive/2026-12-24-add-contextual-query-rewrite/`；同步 `docs/operations.md` 与 `docs/agent-design/01-Query理解/Query改写.md` 的活动变更链接为归档路径；归档后回读主规格并运行严格校验与结构检查。
- **交付**：提交并推送 `main` 至 `origin/main`；无新增真实模型调用、未启用或改动其它在研变更、未上线。遗留项（旧 v1 测试口径、`falseInheritance`/澄清拆分、缓存键组别身份、C 的 BM25 异常分支、未校准 Judge 与受控错误鲁棒性）记入本记录与路线图，不扩大本次范围。
