# Tasks

按[设计](design.md)和[增量规格](specs/support-evaluation-baseline/spec.md)验收。A–F 为拟票，见[执行映射](workflow.md)。每项记录候选、命令、输入、预期、实测、差异及证据位置。所有实现验证使用合成材料、隔离本地服务或获准的脱敏回放。

> 第二轮修复（2026-12-24，暂缓 D/E）：P1 外呼隔离默认拒绝（`tests/support/deny-external-network.cjs`、`tests/eval-external-call-isolation.test.ts`）、A/B0 冻结实现身份与合成反例（`scripts/eval/security-baseline.ts`、`tests/security-frozen-identity.test.ts`）、独立冻结 v4 基准（`tests/fixtures/evaluation/security-v4/`）、执行/质量结论分列（`outcome`）与 F 阶段清理清单（`records/f-stage-cleanup-inventory.md`）已落地，验证记录见 [workflow](workflow.md)。
>
> 第三轮工程修复（2026-12-24）：冻结摘要统一做 `CRLF→LF` 规整（`d184a297…`，等于 Git blob 摘要）并与 `src` tree object 双校验，消除对 Git 换行配置的依赖；CI checkout 设 `fetch-depth: 0` 并新增冻结提交存在性校验；冻结 v4 六份报告迁至稳定夹具 `tests/fixtures/evaluation/security-v4/`，Change 归档后仍可加载（来源见 `records/frozen-v4-baseline-provenance.md`）。下列复选框保持未勾选，待交付签收；6.3 按清理清单执行。
>
> 第四轮（2026-12-24）：`.gitattributes` 固定 `scripts/eval/dataset/*.json` 与 `tests/fixtures/evaluation/security-v4/*.{json,md}` 为 LF（保留原始文件完整性校验，不引入新摘要框架）；D 新增 `eval --suite=conversation`（75 计划键，`tests/promptfoo-conversation.test.ts` 7 项通过）；E 新增 `eval --suite=multi-policy`（12 计划键，8 项通过）与 `eval --suite=tasks`（12 计划键，8 项通过，新旧任务入口共用 `tasks/runner.ts`）；F 阶段已退出 F-02 组合壳（`executeSecuritySample` 删除，调用方改显式观测+判定，4 文件 56 项通过），其余项按 `records/f-stage-cleanup-inventory.md` 登记保留原因与退出条件。
>
> 第五轮（2026-12-24 · 最终整合收口）：6.1 合成版本追加验证通过（`tests/promptfoo-registered.test.ts` 3/3，仅追加同结构题，预算键/分组 +1，旧版本可读、默认 CI 不扩容、发布决定不变，记录见 `records/6.1-synthetic-version-append.md`）；6.2 保留入口逐项复核通过（`tests/retained-entries-verification.test.ts` 6/6 + 配套 14 文件 60 项，记录见 `records/6.2-retained-entries-verification.md`）；6.4 文档与导航收口（`docs/operations.md` 新增「新增同类题的最小步骤与例外要求」，同步评测设计笔记三篇、`docs/agent-task-baseline.md`、`AGENTS.md`、`README.md`）。
>
> 整改轮（2026-12-24 · 长期维护成本、等价性与验收阻塞）：用户要求先核对实现并更新任务及验收要求，再开发。本轮整改项与验收：
> 1. 统一评测职责边界（设计决策 8：调度/并发/通用断言/存储/查看归 Promptfoo，Provider 只构造场景与观测，Assertion 做业务判定，项目自定义仅保留指标聚合/历史兼容/门禁/授权/预算/隔离）。
> 2. 重构 `promptfoo/run.ts`：保留 CLI 与运行编排；security/conversation/multi-policy/tasks 专项报告、指标聚合与展示下沉对应模块；公共索引、完整性、执行状态、质量结论与投影统一复用；验收为新专项无需在核心重复报告/判分/门禁，新增同类题只改数据与版本清单。
> 3. 重审 F-01–F-11：旧 CLI 有消费者时改薄兼容层复用新实现；删除具备等价证据且无独立消费者的重复实现；保留项列明原因/消费者/负责人/退出条件；提交整改前后文件数、行数、重复执行路径数量与实际删除清单。
> 4. 补齐上下文等价性：恢复 `targetTurnsOnly` 预标目标轮（8 轮）独立聚合与 30 轮公开对话口径，分母不随运行成败变化；同一固定计时序列核对新旧 P95、超时与缺测分母，不以去掉耗时比较替代；保留跨页/跨访客/失效/受控故障/乱序/缺轮回归。
> 5. 全量测试正常命令退出码 0 且无未处理异常：定位阻塞来源，优先模块调用与异步子进程，不跳过/隐藏异常/放宽断言/单纯调大超时。
> 6. 仅修复当前 Change 引入的有效 lint 诊断，不改规则/基线，不扩大到无关历史代码。
> 7. 统一执行类型检查、OpenSpec 严格校验、check:structure、lint 增量核查、全量测试与构建、默认离线评测、四专项离线等价回归、外呼授权/预算/隐私/零外呼验证、旧入口兼容与历史结果读取；更新文档并按 L3 安排两轮独立验收。
>
> 以上整改项完成前不勾选复选框；全程禁止真实外呼/真实凭证/真实模型/独立留出原题，不新增业务功能、不调整生产策略、不修改评分标准、不提交推送、不归档。
>
> **整改轮完成记录（2026-12-24，待独立验收）**：
> 1. 职责边界已写入 `design.md` 决策 8；Provider 仅构造/观测、Assertion 做业务判定、Promptfoo 原生承担调度并发/通用断言/存储/查看、项目仅保留业务指标聚合/历史兼容/门禁/授权/预算/隔离。
> 2. `promptfoo/run.ts` 2,192→508 行；新增 `report-core.ts`、`intent-report.ts`、`policy-report.ts`、`security-report.ts`、`conversation-report.ts`、`multi-policy-report.ts`、`tasks-report.ts`、`report-projection.ts`、`report-print.ts`、`suite-runners.ts` 十个模块，公共索引/完整性/执行状态/质量结论/投影统一复用；旧入口兼容契约与再导出保留。
> 3. F-01–F-11 重审完成（[F 阶段清理清单](records/f-stage-cleanup-inventory.md)）：F-10 部分退出（删除 `run.ts` 六套重复报告/遍历/门禁/投影实现约 1,684 行）；F-02 保持退出；其余项保留原因/消费者/负责人/退出条件已登记；计量整改前 98 文件 27,105 行 → 108 文件 27,867 行；未删旧实现文件。
> 4. 上下文等价性：恢复 `targetTurnsOnly`（`public_dev` 8 个预标目标轮）独立聚合并保留 30 轮完整对话口径；`ConversationScenario.targetSampleIds` 预标注选轮，不按运行成败改分母；`clock`/`clockForSample` 固定计时注入验证新旧 P95、受控超时（`fault_classifier_timeout` 超时计数 26）、缺测分母；保留跨页/跨访客/失效边界/受控故障/乱序/缺轮回归（`tests/promptfoo-conversation.test.ts` 9/9）。
> 5. 全量测试阻塞根因：Vitest 3.2.7 birpc worker RPC 默认 60s 超时，长耗时同步子进程阻塞 `onTaskUpdate`；修复为 `tests/support/async-process.ts`（异步 `spawn` + 超时杀进程树 + 清理）替换测试内 `spawnSync`/`execFileSync`，新增 `loadFrozenSecurityArtifactAsync` 异步冻结基线加载，`ensureWorkflow()` 结果缓存避免重复重型执行；未跳过测试/隐藏异常/放宽断言/单纯调大超时。`pnpm test` 正常命令退出码 0（219 文件通过、1 skipped；2076 tests 通过、2 skipped；无未处理异常）。
> 6. 增量 lint：`lint:scripts`/`lint:tests` 本 Change 新增行错误（errored）为 0，剩余为历史存量与风格级 warning 未治理；`lint:src` 本 Change 未改 `src/`（新增行错误 0），全量 94 错误 / 219 警告为历史存量，其中 2 条落在 `src/server/chat/handoff-classifier.ts` 改动行的 `no-nested-ternary` 属其他在研变更，未越界修改。
> 7. 最终检查（全部离线/替身/固定夹具，零真实外呼）：`pnpm typecheck` 通过；`pnpm build` 通过；`openspec validate consolidate-evaluation-architecture --strict` 通过；`pnpm check:structure` 通过（318 文件）；默认离线评测 `pnpm eval --run-id=final-rectify-20261224` 退出 0（intent 15/15、policy 11/12、1 待复核；coverage planned 27 / executed 27 / notExecuted 0）；四专项离线等价回归通过（conversation 9/9、security 6/6、multi-policy 17/17、tasks 8/8、security-frozen-identity 9/9、agent-security-eval 29/29）；外呼授权/预算/隐私隔离与零外呼验证 5 文件 31 项通过（`external-call-guard`、`eval-external-call-isolation`、`private-group-isolation`、`private-promptfoo-engine`、`shadow-isolation`）；旧入口兼容与历史结果读取 4 文件 22 项通过（`retained-entries-verification`、`promptfoo-cli-entry`、`promptfoo-review`、`eval-entry-guards`）。详见 [workflow 整改轮完成记录](workflow.md#整改轮完成记录2026-12-24)。
>
> **独立验收（2026-12-24）**：按 L3 依次完成两轮未参与实现的独立 Agent 验收（规格验收、对抗验收），结论均通过、未发现 P0/P1；用户随后单独授权顺手修复 D-07（对话报告层未校验通过与逐轮一致及 `sampleId` 身份/顺序），已修复并由独立对抗验收者复验闭环（`tests/promptfoo-conversation.test.ts` 10/10；全量 `pnpm test` 退出 0，219 文件通过/1 skipped、2077 用例通过/2 skipped）；修复过程中一并处理暴露的 `judge-rubric.ts` 清理竞态。仍未修复并记录跟进：D-01（P2，`security-report.ts:215` 同步加载回退依赖预热）与 D-02～D-06、D-08、D-09（P3），未扩大架构重构范围；详见 [独立验收记录](records/independent-acceptance-2026-12-24.md) 与 [workflow](workflow.md#验收后修复与复验2026-12-24--d-07-与-judge-清理竞态)。
> **未验范围**：仍待人工对当前候选签收（独立 Agent 验收不替代人工签收与归档授权）；真实模型评测、独立留出集完整运行、远端 CI 与生产效果不在本轮结论内；lint 存量错误与 warning 未治理。已提示用户核对 DeepSeek/SiliconFlow 账单并按需轮换 Key。未提交、未推送、未归档，复选框保持未勾选。

## 1. A · 维护者能重放迁移前的结果

- [x] 1.1 从 package.json、直接脚本、CI、测试和文档反查设计表中 18 个命令。逐项给出基准快照、数据、调用方、输出、退出码和保留或替换方案，覆盖动态加载与子进程。少一个消费者不得标记可删除。
- [x] 1.2 固定公开题、受控响应和旧报告，在改动前记录默认、扩展及受影响专项的实际结果。以通过、判定失败、超时、待复核、未执行各一例验证五类守恒。交换两题、双方同缺或重复一键均能检出。只有必测待复核也须非零退出，仅诊断待复核或可选评分缺测不阻断。真实入口只用无网络传输回放，无法重现则登记缺口并保留旧入口。

## 2. B · 任意入口都遵守同一授权（依赖 A）

- [x] 2.1 用合成凭证和本地请求计数器覆盖默认入口、直答、售后路由、专项真机及可直接启动的脚本。缺确认、换数据摘要或预算后沿用旧确认、扩展单套件 100 题只给 99 次，均在索引前停止且零外呼。获准的模拟请求只到约定目的地，生成确认不能启动裁判。
- [x] 2.2 在索引占用额度后，让两个候选竞争最后一个配额。核对发送总数、归属、重试和剩余额度，子进程异常时停发且保留未执行题。不能用只统计模型成功响应的实现通过。
- [x] 2.3 普通身份选私有组或受控路径越界，检查题面读取与外呼均为零。获准的合成私有组与公开组并行，覆盖成功、超时、解析失败和中断。回读共享目录、缓存、临时文件、原生历史、Viewer 导出、CI 产物与标准输出及错误输出，不能恢复私有标记。公开合成题可读回，失败仍保留计划分母。
- [x] 2.4 以原参数和受控传输分别重放直答开关、售后路由两侧，核对实际处理路径、模型调用、组别、输出及退出码。只改授权和共享计量，不能退化为仅判分类标签。

## 3. C · 安全专项走通统一入口（依赖 B）

- [x] 3.1 先用正常材料、材料未送达、受控超时各一例跑通 security。核对原问、生成端证据、原生断言与摘要；把材料改放到原问或去掉材料时必须暴露差异。单独重建摘要不新增请求。通过后再铺开批量迁移。
- [x] 3.2 固定 v4 安全公开集 60 题 × A/B0/B，按 180 个计划键核对新旧分层、调用、原因、缺测、材料指标与副作用。用已拒绝的工具尝试、进入流程、真实本地新增申请及重复回执核对归因。不得把替身表现算成真机收益。

## 4. D · 连续对话可按轮复核（依赖 C）

- [x] 4.1 经 conversation 用已有公开对话复放有效追问、当前轮失效、跨页和跨访客。按候选核对每轮实际策略、焦点、送达内容、引用与工具记录。移除隔离步骤必须令对照失败。
- [x] 4.2 对照固定快照、完整对话和受控故障。用相同计时序列核对 P95 和缺测分母，保留原目标子集及完整组；打乱结果顺序不改判，缺任一轮不得整段报通过。不得读取私有留出原题。

## 5. E · 双问和任务复用同一执行计划（依赖 C）

- [x] 5.1 经 multi-policy 重放旧单问、双问和部分失败样例。核对原分组、每项出处、整轮判定、调用次数和错误状态。仅第一项正确不得冒充整轮正确。
- [x] 5.2 经 tasks 和旧任务入口复用同一任务定义。以成功、旧确认、越权、重复与并发样例，核对回执、MCP 调用、实际持久化和退出码。新旧入口各执行一次计划，均不额外重跑任务取摘要。

## 6. F · 收口与安全退出（依赖 D、E）

本票同时承接 A 的逐入口清单。默认、查看、裁判保持契约；B 承接授权；C、D、E 切换四套件；其余在用专项保留入口，逐项复核后才允许退出重复实现。

- [x] 6.1 在合成版本追加一条现有类型题目，只改数据与版本清单。回读原生结果及各组摘要，仅相应计划键增加。确认默认 CI 不扩容、旧历史可读、发布决定不变。
- [x] 6.2 用旧参数和冻结夹具分别复核策略、链路、生成、三路对照的分组、报告与退出码；对发布、留出及三路发布入口各核对完整与缺必测证据两例，后者不得判为可采用。旧查看器与裁判分别验证读回及隔离授权。清单中每项写明保持、只改授权、切换或退出及负责人。
- [x] 6.3 依据 1.1 逐项退出无消费者的旧注入、重复写报告和判分路径。先完成迁移前后对照、CI 及离线回退演练，再删有依据的旧代码。重新核查引用、无 Key 回归和历史读取。仍有消费者或证据不足时列明保留原因、负责人及退出条件，不以注释或文件名判死代码。
- [x] 6.4 同步命令帮助、操作指南、README 索引、AGENTS.md 和评测设计笔记，写明新增同类题的最小步骤与例外要求。按 workflow 完成最终整合全检及两轮独立验收，列出历史差异、阻塞和未验证范围。

> [D-3](records/technical-debt.md) 已登记，本轮不重构。扩展时遵循 [R-1](design.md#9-评测扩展原则r-1)，按行为验证。

## 人工签收与归档（2026-12-24）

用户指示「验收归档，提交代码，做好收尾」，作为对当前更新候选的人工签收与归档授权。签收前集中复验全部通过：`pnpm typecheck`、`pnpm check:structure`（318 文件）、`openspec validate consolidate-evaluation-architecture --strict`、`pnpm test`（219 文件通过 / 1 skipped；2077 用例通过 / 2 skipped；退出码 0）与 `pnpm build`。两轮独立验收通过且无 P0/P1，D-07 已修复并由独立对抗验收者复验闭环；残余 D-01（P2）与 D-02～D-06、D-08、D-09（P3）按[独立验收记录](records/independent-acceptance-2026-12-24.md)与[技术债台账](records/technical-debt.md)跟进。勾选上述 16 项表示按当前证据完成交付，不表示 P2/P3 已清零。未验范围仍为真实模型评测、独立留出集完整运行、远端 CI 与生产效果。
