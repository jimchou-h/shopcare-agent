# 旧版基线与候选对照

- 旧版 HEAD：`485becdd1344df1f187cf321971455e15967eda0`。运行前工作区有 README、roadmap 修改及 `.trae/`、本 Change 未跟踪；这些不属于本次测试修改。
- 2026-12-21 本地固定替身，无真实模型、付费或私有题集。运行期间 SQLite 实验性警告；23 文件、316 测试通过，退出码 0，23.93 秒。以下命令使用本地回环权限：

```text
pnpm exec vitest run --maxWorkers=4 --minWorkers=1 tests/multi-policy.api.test.ts tests/multi-policy-failure.api.test.ts tests/multi-policy-plan-detail.test.ts tests/multi-policy-eval.test.ts tests/scope-and-condition.test.ts tests/simplified-chain.api.test.ts tests/shadow-isolation.test.ts tests/shadow-evaluation.test.ts tests/three-way-evaluation.test.ts tests/three-way-real-entry.test.ts tests/candidate-protection.test.ts tests/product-policy-joint.api.test.ts tests/concurrency-baseline.test.ts tests/conversation-memory.api.test.ts tests/conversation-memory-flow.api.test.ts tests/conversation-memory-joint.api.test.ts tests/answer-cache.api.test.ts tests/answer-cache-isolation.api.test.ts tests/return-flow.api.test.ts tests/return-handoff.api.test.ts tests/handoff-intent.api.test.ts tests/config.test.ts tests/runtime-configuration.test.ts
```

| 样例 | 已获得的旧版证据 | 尚需核对 |
| --- | --- | --- |
| P1 | multi-policy API 两种协议：旧协商走整句，分类一次、生成一次、拆问零次；另测多出处 | 完整事件顺序和结果逐字段对照 |
| P2 | scope-and-condition 有条件说明、相反条件及空候选；simplified-chain 单问生成一次 | 精确输入与出处顺序 |
| P3 | simplified-chain 无 Key；answer-cache 冷暖、直答与缓存调用计数 | 写失败的响应与写次数 |
| P4 | memory、joint、concurrency 测试通过，记录 JSON/SSE 并发的既有差异及过期句柄 | 指定输入逐字段对照 |
| P5 | simplified-chain 上游故障；其他定向测试通过 | 超时、非法引用、预算拒绝各自的缓存及终态组合 |
| P6 | return-flow、return-handoff、handoff-intent 通过；multi-policy-failure 办理不进入拆问写入 | 各入口具体进度、工具调用逐字段对照 |
| E1 | shadow-evaluation、three-way-evaluation、shadow-isolation 通过 | 同次三路后正式请求观察器隔离及实际结果和调用对照 |
| E2 | multi-policy API 有效计划、无效计划和关闭条件，plan-detail、failure、eval 通过 | 每个启用条件及失败原因清单 |

负例：临时复制 `multi-policy.api.test.ts`，将正式双问分类调用数预期从 1 改为 2，运行 `pnpm exec vitest run --maxWorkers=4 --minWorkers=1 tests/pipeline-negative.tmp.test.ts -t '旧版协商和部署开关都沿用整句 C'`。预期退出码 1；JSON 与 SSE 均定位到分类调用断言，报告预期 2、实际 1。临时文件已删除。该负例不作为通过测试计数。

上表为首轮盘点。下文补充调用方、失败分支、同条件回放与跨版本响应对照。

补测：在 `reports/pipeline/baseline-485becd` 使用旧版快照运行 `pnpm exec vitest run --root reports/pipeline/baseline-485becd --maxWorkers=4 --minWorkers=1 tests/model-budget.api.test.ts tests/policy-intent-fallback.test.ts tests/policy-intent-shadow.test.ts`，3 文件 15 项通过。`model-budget.api.test.ts` 的「公开问答耗尽供应商次数后保持零模型调用的业务分支」核对 429、`rate_limited` 和供应商调用一次；「日额度跨重启保留，SSE 显示同一错误码并在次日恢复」覆盖 SSE。单独运行同一副本的 `tests/shadow-isolation.test.ts`，6 项通过，其中「冻结旧影子保留 5827e44 的候选筛选行为」检查冻结选择；仍不构成 E1 全流程。

具体断言入口：P1 `multi-policy.api.test.ts` 的「旧版协商和部署开关都沿用整句 C」与「发布两条来源并提示无据部分」；P2 `scope-and-condition.test.ts` 的「政策前提问法」及「明确相反条件」；P3 `answer-cache.api.test.ts` 的「HTTP 首次生成后同一问法命中缓存」「已审核直答优先」；P4 `concurrency-baseline.test.ts` 的四个测试；P5 `simplified-chain.api.test.ts` 的「生成上游故障返回可重试错误」；P6 `multi-policy-failure.api.test.ts` 的「模型判办理时走既有换货入口，不进入政策拆分与写入」及 `return-handoff.api.test.ts`；E1 `three-way-evaluation.test.ts` 的「三路按同一口径判分」及 `shadow-isolation.test.ts`；E2 `multi-policy.api.test.ts` 的「协商 v2 后按原顺序返回两项带出处的答复」及无效提案用例。具体测试并不等同于表中尚缺的组合证据。

E1 补充：旧版隔离目录下运行根目录的 `node_modules/.bin/tsx.cmd scripts/eval/three-way.ts --generation-mode=stub --set=public_dev --out=../three-way-baseline`，退出码 0；报告为 `reports/pipeline/three-way-baseline/three-way-comparison.json`，公开 `shadow-v1` 全集，固定替身，A/B/C 有答案通过分别为 5/5、3/5、4/5，Hit@5 均 5/5。该脚本进程结束，不证明同进程后续正式请求观察器隔离。Windows 解压时中文文档路径失败，源代码和测试可用；隔离目录不是完整仓库副本。

P5 补充：`answer-cache-isolation.api.test.ts` 新增两例，分别注入 `DeepSeekError('timeout')` 与语料外引用，旧版隔离副本和当前工作树分别执行 `pnpm exec vitest run [--root reports/pipeline/baseline-485becd] --maxWorkers=4 --minWorkers=1 tests/answer-cache-isolation.api.test.ts -t '不写缓存'`，均 2 项通过（其余 15 跳过）。前者返回 `upstream_error`，后者返回 `insufficient_evidence`；各生成一次、不写缓存。首次使用未展开的参数化测试名称筛选导致全部跳过，不算证据。上述 JSON 断言不覆盖 SSE 终态或预算拒绝的缓存组合。

E1 同进程补充：在隔离副本的 `scripts/eval/three-way.ts` 给 B/C 观察器增加计数，三路评测后新建不注入观察器的 simplified 应用并请求相同的第一题。相同 stub 运行退出码 0；正式请求状态 200，观察器调用数 16 → 16（含预热）。聚合结果 `reports/pipeline/three-way-isolation-baseline/three-way-comparison.json`。这是独立应用边界的取证，需在候选按相同装配重放。

## 旧版调用方清单（485becd）

| 选项或入口 | 实际装配与消费 |
| --- | --- |
| `shadowIntent` | `scripts/eval/shadow.ts`、`scripts/eval/three-way.ts` 注入 `buildApp`；`src/server/app.ts` 经 `handle-chat-request.ts` 和 `collect-candidates.ts` 的依赖传到 `answer-question.ts`，由影子入口消费。测试亦有显式调用方。正式 simplified 在 `answer-question.ts` 内另行启用确定性判定，不依赖外部注入选项。 |
| `candidateSelectionProfile` | `scripts/eval/three-way.ts` B 路显式注入 frozen；`app.ts`、聊天依赖传给 `collect-candidates.ts`，同时影响池大小及冻结筛选。测试有显式注入方；不是访客请求选项。 |
| 拆问回放 | `scripts/eval/multi-policy.ts` 显式配置 `multiPolicyEnabled` 并发送版本 2；`handle-chat-request.ts` 综合条件判断后调用 `src/server/policy/multi-policy.ts` 的 `runMultiPolicy`。版本号单独不足以触发；测试中的显式分类器还需随迁。 |
| 回答链与检索配置 | `app.ts` 解析 `policyAnswerChain`、`retrievalStrategy` 并装配；`scripts/eval/shadow.ts` 固定评测配置，`multi-policy.ts` 显式选择 simplified 与 rrf-rerank。配置矩阵见 `config.test.ts`。 |

根 `vitest.config.ts` 只包含 `tests/**/*.test.{ts,tsx}`；`reports/pipeline/baseline-485becd/tests/` 不在根运行的发现范围。隔离快照不是交付源码，实验插桩仅供复验参照。最终候选仍需重放并补齐上表缺项。

### P5 流式失败与预算的旧版补证

隔离旧版运行 `pnpm exec vitest run --root reports/pipeline/baseline-485becd --maxWorkers=4 --minWorkers=1 tests/answer-cache-isolation.api.test.ts -t 'SSE '`：3 项通过、17 项跳过。新断言保存在 `tests/answer-cache-isolation.api.test.ts`，候选尚待复跑。

- 注入生成超时：缓存读 1 次、写 0 次，生成 1 次；`generation.answer` 以 `upstream_error` 失败，只有一个 `error` 终态。
- 注入非法引用：缓存读 1 次、写 0 次，生成 1 次；生成阶段标记 `citation_validation_failed`，只有一个 `final` 终态，结果为 `insufficient_evidence`。
- 预算：第一轮消耗一次供应商分类额度，第二轮 SSE 为唯一 `rate_limited` 错误终态，无生成阶段，供应商累计调用 1 次，缓存读写均 0 次。该样例问法未登记缓存；它不证明已登记问法的缓存读取。
- 前两例固定比较完整 SSE 阶段次序（不比较时间和 Trace ID）。试探性断言预算样例缓存读 2 次曾失败，实际为 0；修正为旧版实测值后通过。

### 可重复采集的 HTTP 摘要

旧版隔离副本的 `src/server/app.ts` 增加临时 `onSend` 摘要钩子，仅提取状态及出处 ID；使用单 worker、固定替身分别运行 `multi-policy.api.test.ts` 中旧协商与多出处四例、`answer-cache-isolation.api.test.ts` 中失败五例。摘要为 `reports/pipeline/p1-inject-baseline.jsonl` 和 `reports/pipeline/p5-inject-baseline.jsonl`：P1 的 JSON 返回 200/证据不足，或 200/有据且出处依次为 `faq-return-refund`、`faq-refund-timeline`；P5 JSON 返回 502/upstream_error、200/insufficient_evidence。运行条件和既有调用断言见上文。该钩子未捕获流式响应，SSE 顺序由持久测试断言；摘要不含正文，不能替代正文逐字段对照。P2–P4、P6 和 E1–E2 仍以已列用例的现有断言为证，并未产出全字段快照；未覆盖的对照依然待补。

相同采集条件追加 `tests/concurrency-baseline.test.ts` 四例（4/4 通过）和 `tests/return-flow.api.test.ts tests/return-handoff.api.test.ts -t '办理插问不推进|顾客主动转人工时'`（2/2 通过），分别记录 `reports/pipeline/p4-inject-baseline.jsonl`、`p6-inject-baseline.jsonl`。前者记录商品 L1/L1 Pro 的出处与过期句柄 `invalid_request`，后者记录退货、插问出处 `faq-return-window` 和 handoff。并发完成顺序不固定，不应对整文件按行顺序作等价断言；办理步骤、写入和工单状态以各测试原断言为准。首次同时传两个 `-t` 选项被 Vitest 拒绝且未执行测试，不作为证据。

## 3.1 整合后候选重放

候选为 485becdd 上的本地未提交工作树，含 2.1–3.1；不代表后续修改或最终提交。2026-12-21 按最初 23 文件命令追加 `tests/model-budget.api.test.ts tests/policy-intent-fallback.test.ts tests/policy-intent-shadow.test.ts`，`pnpm exec vitest run --maxWorkers=4 --minWorkers=1` 共 26 文件、341 项通过，耗时 26.07 秒。新增的 P5 五项 JSON/SSE 断言包含在内，原版 SSE、预算与缓存组合缺口已补并重放。

| 样例 | 同条件证据及结果 |
| --- | --- |
| P1 | 旧协商 JSON/SSE、分类一次、整句生成一次、拆问零次，以及多出处有据答复既有断言通过。单独重采的两个 JSON 状态与出处摘要完全相同。 |
| P2 | `scope-and-condition` 的说明前提、相反条件、空候选和字面未命中断言通过；`simplified-chain` 单问调用和出处断言通过。 |
| P3 | 无 Key 预置、已审核直答、冷暖缓存、写超时和调用计数断言通过。 |
| P4 | 记忆、联合问答、四个并发及有效/过期句柄断言通过；18 条 JSON 状态和出处摘要按多重集合一致，不比较并发跨请求顺序。 |
| P5 | 超时、非法引用 JSON/SSE，错误或澄清状态、完整 SSE 阶段顺序、生成次数、缓存读写及唯一终态断言通过；预算测试与新增 SSE 拒绝零缓存读写断言通过。3 条 JSON 摘要一致。 |
| P6 | 办理插问、原步骤、取消及人工接续既有断言通过；14 条 JSON 状态和出处摘要按多重集合一致。 |
| E1 | 在 `reports/pipeline/candidate` 对候选副本仅加与旧版相同观察计数，运行固定 `shadow-v1`、public_dev、stub 三路脚本并在同进程新建独立 simplified 应用：正式请求 200，观察器 16 → 16。A/B/C 所有非耗时聚合指标相同；报告分别为 `reports/pipeline/three-way-isolation-baseline/three-way-comparison.json` 与 `reports/pipeline/three-way-isolation-candidate/three-way-comparison.json`。 |
| E2 | 受控回放、有效及无效计划、关闭条件、逐项检索与共享生成及失败原因既有测试通过；旧版本号单独不激活拆问的双协议断言通过。 |

P1/P4/P5/P6 候选摘要分别为 `reports/pipeline/p1-inject-candidate.jsonl`、`p4-inject-candidate.jsonl`、`p5-inject-candidate.jsonl`、`p6-inject-candidate.jsonl`；按行排序与旧版逐条比较分别为 2/2、18/18、3/3、14/14 一致。这些摘要仅包含 JSON 状态和出处，不是正文或完整状态的逐字段快照；其余结果和副作用依旧版及候选同一测试断言。P2、P3、P6 及 E2 的所有设计字段未单独生成完整快照，故不能据此声称完整逐字段等价；真实模型质量、成本与时延也未评估。首次候选隔离三路运行缺 `content/`，首次摘要运行缺 `tsconfig.base.json`，均未执行有效测试；补齐后以上重放通过。

## 4.1 补充逐字段对照

在两份隔离副本的 Fastify inject 返回处临时记录字段摘要。分别以两个 worker 复跑 multi-policy.api、answer-cache-isolation.api、answer-cache.api、return-handoff.api、conversation-memory.api、simplified-chain.api、scope-and-condition 七份测试。旧版 91 项通过，候选 92 项通过，新增一项生产装配忽略回放的负例。采集脚本仅位于忽略目录，未改变应用源码。

按测试名称、接口、状态码对齐请求，同组按字段差异最少配对，不按不同请求完成顺序对齐。每条 SSE 保留帧内字段、帧间顺序与增量正文，JSON 保留答复、出处及业务字段。比较前将时间、追踪标识和随机长标识归一，存储字段摘要，不复制原始答复。两份 capture2.jsonl 中 176 对既有响应全部匹配，候选额外 1 条属于新增负例。正文与事件序列差异均为 0。其余差异仅为生成的订单号、申请号和 shadowDurationMs、documentEncodeCompleteMs、queryEncodeCompleteMs、rerankCompleteMs 的计时值，业务关联与调用由同套测试断言核对。仅覆盖上述固定样例，不代表全部输入或真实模型效果。

## 4.2 首轮独立验收补证

首轮提出需核对调用与副作用，尤其 P4 并发、E1 三路与 E2 回放。候选代码未修改。在两份隔离副本追加同样的只读计数与参数摘要，旧版和候选均用 2 个 worker。除上面七个文件，增加 concurrency-baseline、multi-policy-plan-detail、multi-policy-failure.api、conversation-memory-flow.api、conversation-memory-joint.api、product-policy-joint.api。旧版 13 文件 173 项通过，候选 13 文件 174 项通过。新增误注入负例单列，不进配对分母。

- HTTP 与 SSE 按用例、入口、状态及字段配对 286/286，另有新增负例 1 条。正文、增量、来源及事件序列零差异，剩余字段差异只有动态订单号、申请号、交互标识和阶段耗时。比对文件为各副本 capture3.jsonl。
- 各自的 calls3.jsonl 按用例、方法、参数哈希逐条消耗匹配，不以总次数相同代替入参相同。排除动态时间、随机令牌、标识值，关联及办理结果由原测试独立核对。旧 801 条均匹配，候选在配对组内无额外记录。包括分类 238、单轮生成 94、共享生成 10、向量 104、精排 52、记忆读取 128、提交 104、失效 6、缓存读取 29、写入 18、退货推进 14、人工原因选择 2、订单工具 2。并发请求仅在同一用例内配对，未假定不同请求完成顺序。
- E1 再跑 public_dev、shadow-v1、stub 三路脚本，cli.jsonl 中 81 个观测点全部匹配。包含预热与随后独立正式请求，分类 25、生成入口 23、替身输入和结果 33。入口与替身会观察到同一次调用，不应加总为供应商调用量。两端观察器均 16 → 16，正式请求 200。评测报告为 reports/pipeline/e1-extra-{baseline-485becd,candidate}/three-way-comparison.json。
- 仅使用公开样例和合成夹具，临时探针和摘要均在本机忽略目录，未改动产品代码、测试期望、评测判据或正式数据。
