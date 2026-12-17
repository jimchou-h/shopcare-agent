# 流程记录

## 工程签收

2026-12-17 用户确认工程验收并授权交付和归档。验收候选为 `d2c29b1`，对应代码 `3b2dd8c`。后续只更新交付记录、归档路径和主规格。

- **范围**　#132 至 #136 按修订后的五项工程任务签收。#135 已修正逐问段编码计数和联合问答精排追踪，#136 已移除三条专用评测命令，改用正式 C 入口与固定替身验证等价性。下方历史退回与待签收记录保留备查。
- **补充复验**　在 Windows、Node 24.9.0 的干净候选副本中复用本机依赖，从没有 dist 的状态依次执行类型检查、全量测试和构建。1419 例通过，2 例因未配置 Redis 集成环境跳过。公开开发集 preset 40/40，OpenSpec 全量严格校验 20/20。
- **调用证据**　公开题「退货邮费谁承担？」分别走 JSON 和 SSE。两侧精排前后顺序、实际入模、回答和出处一致。逐次编码发送 22 条文档和 1 个问题，命中预计算后只发送 1 个问题。每侧分类、精排、生成各 1 次。路由候选与生成顺序可能不同，核对实际入模以生成器入参和 `generation.answer` 为准。
- **已知例外**　#132 的极端数值 P2 仍可复现。#134 的真实容器只读挂载、重启与回滚，#136 的真实模型对照、用量和线上追踪留待启用前核验。保留原配置，不据替身结果宣称真实 P95 改善。本次不部署。

### 交付与归档

- [工程交付 d08b68c](https://github.com/jimchou-h/shopcare-agent/commit/d08b68c1e2d980f2f46f3c04fbcaf0a49f466b50) 已推送至 `main`，远端任务清单与签收版本一致。2026-12-17 已回读 GitHub，#132、#133、#134、#135、#136 均为 CLOSED。关票范围以修订后的[工程任务](tasks.md)为准。容器实测和真实对照仍是启用前置条件。
- 主规格已同步[混合检索](../../../specs/hybrid-policy-retrieval/spec.md)、[追踪](../../../specs/support-tracing/spec.md)与[评测](../../../specs/support-evaluation-baseline/spec.md)共 6 条要求、19 个场景。本次直接在 `main` 开发，无对应开发分支。

## 修复前的复验范围

以下为签收前的复验计划，记录旧候选 `6fa0700` 的问题及修复条件。最终处置见上方工程签收。

| 归属 | 核对结果 | 处理及退出条件 |
| --- | --- | --- |
| #135 · 阻塞 | 直接注入编码客户端时，[补记逻辑](../../../../src/server/tracing/timing.ts)把文档计为问题。双问总共 4 次没错，但每问的 1/1 被记成 0/2。另查到[商品联合路径](../../../../src/server/products/joint-answer.ts)未像普通问答一样记录精排结束和降级原因 | 按[追踪规格](specs/support-tracing/spec.md)复验两种客户端逐问段计数及联合精排成功、降级。复用现有 HTTP、SSE 和追踪测试 |
| #136 · 阻塞 | 试验入口走 `preset`，用生成回调推断回答，未验证正式 C。公开替身中出现接口已带出处回答、报告却标为无引用。已有运行时对照也未排除两侧同时降级 | 用实际 C 入口和固定替身断言两组各自正确，再比一致性。按[任务 2.2](tasks.md#2-核对调用与答复)移除专用链路，维持通用评测可用 |
| #136 · 同一项处理 | 合成对照中 100 对有 6 对慢请求缺首段，旧工具删掉这 6 对，把 B 的召回 P95 从应有的 230 ms 算成 160 ms，可能误报采用。旧报告还可回显形似凭证的合成评测者标签 | 旧报告不得用于发布。停用命令及可直跑脚本，独立方按指标各算分母，交付脱敏聚合。合成数字不代表真实速度，未发现真实凭证泄露 |
| #132 · P2 记录 | 构建与余弦计算使用不同的范数计算方式。边界值 `[x,x,x]`（`x = sqrt(Number.MAX_VALUE / 3)`）与 `[1e-200,0,0]` 仍可能溢出或下溢 | 建议对齐校验和计算并保留两个数值反例。按 L2 记录风险，签收时列明处置，不把边界值写成已验证通过 |

**执行顺序**　2.1 先核对计时，再用 2.2 的接口测试交叉核对，最后撤下旧工具。互不干扰的用例可并行。只在最终候选做一次全量检查和一名独立验收者复核。#133 复用原结果，#134 已有干净目录测试，不重复跑未变的实机前置检查。复验达标后仅可建议工程签收。

**启用前单独核对**　保留原定隔离镜像、只读挂载、重启与回滚演练。获批预算后按[冻结判据](design.md#真实服务对照)核对同题同组、足量样本、独立分母、失败和无首段、Memory 安全与业务保护、成本及真实追踪。缺证、错配或任一保护项未通过均保留原配置。Langfuse 用于定位线上慢请求，实际到达客户的首段由接收端计时。暂缓真机不等于通过发布验收。

### 2026-12-17 · 简化方案实施（#135 / #136）

- 按上述范围逐票修复，沿用 #132–#136，未拆新票。先修 2.1 计时，再补 2.2 正式 C 行为证据，最后撤专用工具；全程替身、零付费，未触碰票面。
- **#135 编码类型**：`src/server/tracing/timing.ts` 补记改为按调用点真实 `operation`（去掉 document→query 改写）。`tests/policy-vector-trace-realtime.test.ts` 逐项核对类型：直接注入客户端与正式适配器接本地响应 × 逐次/预计算四组合，逐问段 q1/q2 为 1/1 文档+1/1 问题、0/1、1/1、0/1，实际外呼 4/2/4/2；自上报不重复、不串计。红例曾 `expected 0 to be 1`（1/1 记成 0/2），修后该测 4/4。
- **#135 联合精排**：`src/server/products/joint-answer.ts` 导出 `route.reason` 并按普通问答补 `retrieval.rerank` addSpan（applied/reason/beforeIds/afterIds/耗时；未进精排不伪造）。联合问答测试覆盖精排成功（池内名次反转、入模 3 条政策）与超时（applied=false、reason=timeout、名次不变）两路线。目标 33/33。`docs/deployment-policy-vectors.md` 观测字段状态已同步更正。
- **#136 正式 C 行为证据**：加强 `tests/policy-vector-runtime.test.ts`——用公开题、独立实例、固定分类/编码/精排/生成替身走 `deepseek + simplified + rrf-rerank`，关缓存直答，精排实际改序、引文可定位原文。两个反例（两侧同降级拒答 / 同错条款却 HTTP 200 且结果相同）被严格验证器判失败；正例逐侧断言 answered、未降级、出处正确，再比候选/入模/答案；调用账本 A 文档 1/问题 1、B 0/1，分类精排生成不增；JSON 与 SSE 终态一致。旧口径假通过 3 例→收紧后 21/21。
- **#136 撤专用工具**：移除 `eval:policy-vector-paired`/`eval:policy-vector`/`eval:policy-vector-decision` 三条命令，删除五个脚本、两份替身数据、两份专用测试；grep 确认 package.json/scripts/tests/src 无残留入口或自动采用报告输出。保留 `build:policy-vectors`、通用 `pnpm eval`、CI、构建部署、计时测试。通用 `pnpm eval --subset=dev --modes=preset` 实跑 10 题零失败、零密钥、产出脱敏 results/summary/traces。
- **开发自测**：`pnpm typecheck`、`pnpm build`、`openspec validate precompute-policy-vectors --strict` 通过；全量 `pnpm test` 141 文件、1419 例通过（1 文件 2 例 `ANSWER_CACHE_TEST_URL` 基线跳过）。tasks.md 2.1/2.2 勾选。
- **待办**：一次独立验收者复核两项及受影响原条件；披露 #132 极端数值 P2（[x,x,x] 边界 x=sqrt(MAX/3) 与 [1e-200,0,0] 仍可能溢出/下溢，校验与余弦范数口径不同，按 L2 记录不写成已验证通过）。真机对照、隔离镜像演练与启用仍按原门槛单独授权，未宣称提速。票未推送、未关闭、未上线。

### 2026-12-17 · 独立复核（工程签收前）

- 一名独立验收者在 `git archive 3b2dd8c` 纯净归档上只读复核，全程替身、零付费。**总评 PASS_WITH_NOTES**，未引入新问题。
- 六点逐条结论：① #135 编码类型 4/4（四组合逐问段 1/1、0/1，实呼 4/2/4/2，自报不重复）；② #135 联合精排 29/29（成功/超时均记 `retrieval.rerank`，未精排不伪造）；③ #135 计时回归 51/51（响应头/完整/首段/取消/缺测/关闭/导出失败）；④ #136 正式 C 21/21（两反例判失败、正例逐侧 answered 与正确出处、账本 A1/1 B0/1、JSON=SSE）；⑤ #136 工具移除无残留、通用 eval 40 样本零失败零密钥且脱敏；⑥ 全量 `pnpm typecheck`/`pnpm test`（1419 过 2 跳）/`pnpm build`/`openspec validate --strict` 全绿。
- 已知例外按 L2 如实披露：#132 极端数值 P2 未验通过（workflow 顶部表与本文件已记录）；真机对照、隔离镜像、真机 trace/用量与 P95 提速均暂缓、未宣称。验收环境 Node22（CI 为 Node24）记为 note。
- **阶段**：工程实现与复核完成，可提交人工工程签收。签收/归档、真机评测、生产切换仍需用户分别授权；票未关闭、未推送、未上线。

---

以下为历史记录，验收范围以上方更新为准。

## 修复后复验安排

2026-12-17 用户确认迁移到分级工作流。本项按 L2 处理，可撤销索引配置，不改变业务授权。保留既有 #132–#136、分诊和全部历史记录。原两轮通过结论已被后续反例推翻，修复提交 `6fa0700` 的开发自测作为复验输入。

- **独立复验**　由一名未参与开发的验收者核对最终候选的五个已知缺陷和受影响的原验收条件。并行核对互不干扰的编码、Trace、部署与评测证据。保留极端向量、双问计数、干净环境 CI、判据反例、报告串联和脱敏验证。检查同版容器演练证据，缺项单列。其余有效记录按版本和覆盖范围复用。
- **签收边界**　五项勾选不代表工单已关闭、独立复验已通过或获准上线。沿用暂缓真机的决定，保留主测 100 对、Memory 20 对、统一留出集及故障组、质量和延迟门槛。未取得真机证据时只能报告已验证的调用变化，不能宣称整轮提速。例外及最终候选须明确签收。

## 2026-12-17 · 起草

- 用户要求「memory 先验收通过吧，然后单独开个 change 做文档向量预计算和性能优化，先写文档，不开发」。本项承接[会话记忆验收](../2026-12-17-add-conversation-memory/verification.md)，独立评估性能收益。原始技术基线为 `d72181e`，复验记录为 `5bb1976`。
- 已起草[提案](proposal.md)、[设计](design.md)、[五项任务](tasks.md)与三份规格增量，覆盖[混合检索](specs/hybrid-policy-retrieval/spec.md)、[追踪](specs/support-tracing/spec.md)和[评测](specs/support-evaluation-baseline/spec.md)。不改变语料内容、回答策略、商品数据库或页面。
- 提议先做离线生成与核验，再接入在线检索。部署演练和阶段计时可以并行，最后独立对照。拟采用只读文件和一个可选路径，保留现部署兼容方式。验证范围为接口、流式接收端和隔离容器。
- **待确认**　范围、任务粒度、验证范围和性能门槛。建议主测 100 对，另用原 20 道独立单问保护既有体验。真机预算须在开跑前估算并确认。未创建执行票，未放行开发，未运行评测，未变更部署。

## 2026-12-17 · 范围确认与拆票

- 用户确认四项关卡：**范围与任务粒度**按 proposal/design/tasks/specs 原样通过；**验证范围**免浏览器实测，用 HTTP、SSE 接收端及隔离容器覆盖；**性能门槛**按 design §5 冻结（主测 100 对 + Memory 20 道独立单问保护组）；**真机预算**先替身后真机——开发期只用替身回归，真机评测运行前单独估算并等确认。
- `openspec validate precompute-policy-vectors --strict` 通过；`openspec status` 返回 `isPlanningComplete: true`。确认对象为当前草案 proposal、design、三份 spec delta、tasks.md 的原文。
- 工作区存在他人改动（`M src/server/chat/route.ts`，未跟踪 `docs/`、`lessons/` 等）。后续交付保留并限定 diff 在本票范围。
- 核对 tracker：`jimchou-h/shopcare-agent` 无本 change 旧票、无开放 issue。已按依赖顺序发布五票，均带 `needs-triage`：
  - **#132** ← task 1.1（无依赖）发布前生成并离线校验公开政策向量
  - **#133** ← task 1.2（依赖 #132）顾客复用同一版向量与失配降级
  - **#134** ← task 1.3（依赖 #133）隔离环境发布、重启与回滚
  - **#135** ← task 2.1（依赖 #133，可与 #134 并行）分段计时与脱敏追踪
  - **#136** ← task 2.2（依赖 #134、#135）配对评测与采用结论
- **分诊放行**　用户已同意拟议映射。已将 #132/#133/#134/#135 标为 `ready-for-agent`，#136 标为 `ready-for-human`（tracker 原缺 `ready-for-human` 标签，按分诊约定补建）。进入按票开发：先做无依赖的 #132。

## 2026-12-17 · #132 交付（task 1.1）

- 开发者按逐行为 TDD 完成：新增 `src/server/faq/policy-vectors/{types,artifact,build,verify,cli,index}.ts`，调整 `src/server/faq/vector.ts`（导出默认模型/维度、供应商响应用 zod 从 unknown 解析并核对序号），`package.json` 增加 `build:policy-vectors`。`tasks.md` 勾选 1.1。
- 关键实现：每条公开条款一行、问法不重复建行；`inputDigest` 覆盖 access/有效期且校验和先比；乱序批次按序号绑定、按 ID 升序落盘；错序/错维/零向量/非有限值/超时/语料失败均拒绝且不覆盖已发布文件；同内容复用、不同内容拒覆盖；原子写（同目录临时文件→回读校验→rename，失败回滚）；16 MiB 上限；CLI 仅输出脱敏摘要，校验路径不加载凭证。产物 JSON 字段：`formatVersion/encodingVersion/corpusVersion/corpusFingerprint/inputDigest/provider/model/dimensions/builtAt/buildMs/count/rows[{clauseId,vector}]/stats/checksum`。
- 验证证据：定向 `npx vitest run tests/policy-vector-build.test.ts tests/policy-corpus.test.ts tests/vector-adapter.test.ts` 31/31 通过；全量 `pnpm test` 136 文件 / 1364 例通过（1 文件 2 例跳过，需 `ANSWER_CACHE_TEST_URL`）；`pnpm typecheck`、`pnpm build`、`openspec validate precompute-policy-vectors --strict` 通过。编译后 CLI 离线校验退出 0、缺 Key 构建退出 1。全程替身，零真实付费请求。
- 交付状态：本地提交（pending_push）；按仓库近期实践，票待整 change 验收后统一推送并关闭，#132 暂保持 open。1.2 可直接读产物：`verifyPolicyVectorFile(path,index,options)` / `verifyArtifact(raw,index,options)`，行按 ID 升序。
- 遗留：语料 Markdown 仍不解析 `access`/有效期，测试按 `FaqEntry` 注入；不影响 1.1 契约。

## 2026-12-17 · #133 交付（task 1.2）

- 开发者按逐行为 TDD 完成：新增 `src/server/faq/policy-vectors/runtime.ts`（实例级只读索引加载与语料签名），调整 `config.ts`（`POLICY_VECTOR_INDEX_PATH`，空串按未设置）、`app.ts`（启动只读加载一次并注入）、`chat/answer-question.ts`（四处向量点改为复用共享文档索引、仅编码问题）、`faq/corpus.ts`（导出 `POLICY_INDEX`）、`policy-vectors/index.ts`；新增 `tests/policy-vector-runtime.test.ts`。`tasks.md` 勾选 1.2。
- 关键实现：`loadRuntimePolicyVectorIndex` 三态 `unset/ready/unavailable`，启动时校验不发外呼；本轮以 `corpusVersion + corpusSignatureOf`（覆盖含受限条款的全量语料、access、有效期）判定能否复用，注入语料/不同权限集合不匹配即不可用；`unavailable` 时不编码问题、不重建、走 BM25 并记录稳定原因；有效索引每问段只编码一次问题、文档编码为 0；临时失败、无客户端、精排失败、预算拒绝各走原路线。未设置路径保留逐次在线构建旧行为。
- 验证证据：定向 `policy-vector-build/runtime/vector-retrieve` 38/38；相关 8 文件（JSON/SSE/联合/多问/缓存/预算/降级）75/75；全量 `pnpm test` 137 文件、1380 例通过（1 文件 2 例跳过，需 `ANSWER_CACHE_TEST_URL`）；`pnpm typecheck`、`openspec validate precompute-policy-vectors --strict` 通过。全程替身，零付费外呼。
- 交付状态：本地提交（pending_push），票待整 change 验收后统一推送关闭。给 1.3 入口：配置 `POLICY_VECTOR_INDEX_PATH`；`loadRuntimePolicyVectorIndex({path,index:POLICY_INDEX,expected})`，失败态 `{status:'unavailable',code,reason}`。
- 并发改动：`AGENTS.md`、`README.md` 及新增 `docs/shopcare-knowledge.md` 属他人并行工作，未纳入本票。

## 2026-12-17 · #134 / #135 交付（task 1.3 / 2.1，并行）

- 两票依赖均为 #133，彼此独立，并行开发后由主会话整合核对。
- **#134 部署**：`docker-compose.yml` 增 `POLICY_VECTOR_INDEX_PATH` 环境变量与只读挂载注释模板；`.env.example` 增配置说明；新增 `docs/deployment-policy-vectors.md`（构建→离线校验→只读挂载→重启核验→换版/撤销回滚）与 `tests/policy-vector-deploy.test.ts`。`tasks.md` 勾选 1.3。证据：定向 4/4；`pnpm typecheck`（含修复测试对 dist 的动态加载与类型收窄后）退出 0；无 Key `pnpm build` 退出 0。替身确认仅 app 注入路径、订单卷与 Redis 不变、加载零外呼、首问仅编码 1 问、错版/丢文件降级、空路径回原路线。
- **#135 追踪**：新增 `src/server/tracing/timing.ts`（请求级 ALS 分段计时与 span 聚合），采集点覆盖 `faq/vector.ts`、`faq/hybrid.ts`、`chat/handoff-classifier.ts`、`deepseek/client.ts`、`deepseek/stream-output.ts`、`chat/stream-route.ts`；`tracing/attributes.ts` 白名单登记新枚举与非负耗时；新增 `tests/upstream-timing.test.ts`、`tests/policy-vector-trace-timing.test.ts`。`tasks.md` 勾选 2.1。口径：单调时钟，`headersMs`=调用前→响应头，`completeMs`=调用前→正文读完/解析，首段与首增量分离，缺测留空不补零，预算拦截单列不计入已发出。
- 整合验证：`pnpm typecheck` 干净；`pnpm build` 通过（仅 Vite 大块提示）；`openspec validate precompute-policy-vectors --strict` 通过；全量 `pnpm test` 140 文件、1402 例通过（1 文件 2 例跳过，需 `ANSWER_CACHE_TEST_URL`）。全程替身，零付费外呼。
- 未验证边界：真实 docker 只读挂载与镜像内 CLI、真机 trace 与用量（文档已如实注明）；追踪关闭无轨迹、429 短路不进适配器（设计如此）。`AGENTS.md`/`README.md`/`docs/shopcare-knowledge.md` 等他人并行改动未纳入。
- 交付状态：本地提交（pending_push），票待整 change 验收后统一推送关闭。剩 #136（task 2.2，ready-for-human，真机评测需预算确认）。

## 2026-12-17 · #136 替身入口交付（task 2.2 部分）

- 完成替身可验证部分：新增 `scripts/eval/policy-vector-eval-{contracts,runner,decision}.ts`、`policy-vector-eval.ts`、`dataset/policy-vector-stub-v1.json` 与 `tests/policy-vector-eval.test.ts`；`package.json` 增 `eval:policy-vector`、`eval:policy-vector-decision`。
- 验证证据：`npx vitest run tests/policy-vector-eval.test.ts` 6/6；`pnpm typecheck`、`openspec validate precompute-policy-vectors --strict` 通过；`pnpm test` 141 文件 / 1408 例通过（1 文件 2 例基线跳过）。替身确认：分母含错误/超时/跳过、最近秩 `ceil(p×n)`、配对差值、四类路径归因、缓存/降级/绕过/缺首段不计入提速、判据达标/未达标、报告脱敏与 schema 拒绝夹带正文/凭证。
- 入口：`pnpm eval:policy-vector -- --dataset=<路径> --out=<目录>`（替身固定数据、零外呼）；`pnpm eval:policy-vector-decision -- --report=<报告>`。冻结模板见 contracts.ts `FREEZE_TEMPLATE`，真机前填写候选/语料/代码版本、ABBA 顺序、成本上限与判据阈值。
- **task 2.2 保持未勾选**：真机配对对照、独立评测方执行与采用结论未运行。按用户「先替身后真机」关卡，真机评测运行前需单独估算调用与费用并获用户确认；未获预算前不发起付费请求。全程替身、零付费外呼。

## 2026-12-17 · 两轮验收与制品核查

- 候选 HEAD `8e780d9`（本地提交 5855acf / b940b43 / 0c7dfac / 8e780d9）。两轮均由独立于开发的验收 Agent 在纯净导出副本上执行，忽略工作区他人并行改动；全程替身、零付费。
- **第一轮规格验收**：`PASS_WITH_NOTES`，零缺陷。逐 task 逐 AC 核对可观察行为全部通过（`vitest` 141 文件通过/1 跳过、1408 例通过/2 跳过；typecheck、strict validate 通过）。Notes：① task 2.2 真机部分未验（按预算关卡）；② 真实 docker 挂载/真机 trace 未验；③ 语料 Markdown 解析器不产出 access/有效期，真实语料日期改写防护未单独实测（契约层与注入用例已覆盖）。
- **第二轮对抗性验收**：`PASS`，零缺陷。独立选取并实测四个反例：跨请求追踪 ALS 串味、同进程故障恢复、评测「变快但走缓存」分母陷阱、注入语料借用全库向量——均无产品问题；两处初判 FAIL 为测试脚手架假象，改正后通过。与第一轮结论一致。
- **`openspec-verify-change` 制品核查**：`openspec instructions apply` 报 4/5 task 完成；唯一未完成为 task 2.2（真机评测，按预算关卡待办，非实现缺失）。三份 spec delta 的要求与场景均在代码与测试中有对应证据；design 决策已遵循；无 CRITICAL 问题。
- **整合验证**：全量 `pnpm test` 141 文件 / 1408 例通过（1 文件 2 例基线跳过）；`pnpm typecheck`、`pnpm build`、`openspec validate precompute-policy-vectors --strict` 全部通过。
- **人工决定（2026-12-17）**：① task 2.2 真机配对评测——用户选择**暂不跑真机**，替身验证作为已交付部分，真机对照与采用结论作为**已知例外**保留待办；不发起任何付费请求。② 最终候选签收——用户选择**暂不确认**，保留候选 `32beda0` 等待复查证据后再签收；**未签收、未归档**。
- **当前阶段**：候选冻结于 `32beda0`，等待人工复查与签收。生产切换另行决定。若要签收与归档，需用户明确「验收通过」并给归档授权；若要补真机评测，需先确认预算与冻结题集/判据。

## 2026-12-17 · 独立验收推翻候选，重开受影响票

- 用户转述独立子 Agent 验收结论：**暂不通过**，4 项 P1、1 项 P2。此前两轮验收（PASS_WITH_NOTES / PASS）漏掉了这些反例，结论作废。用户要求**在当前 change 内修复，不另开 change**；真机评测继续暂缓，暂不宣称 P95 已实际改善。
- 缺陷清单与归属：
  - **P1 / #136 评测判据**：样本不足（要求 100 对仅给 2 对）、AB 两组题目完全不同、双方各缺一次检索耗时，仍判定「建议采用」；首段 P95 分别统计两组、未取双方都有首段的同题交集，导致同题首段 100→500ms 也判采用；Memory 保护组一次跨访客违规未导致拒绝采用。代码见 `scripts/eval/policy-vector-eval-runner.ts:397`、`policy-vector-eval-decision.ts:83`。
  - **P1 / #135 Trace**：双问并行检索实际调用 2 次 Embedding，Trace 合计记录 3 次——问段外呼计数重复累计。
  - **P1 / #134 部署测试**：`tests/policy-vector-deploy.test.ts` 依赖预先生成的 `dist`，干净环境按现有 CI 顺序执行会失败。
  - **P1 / #136 评测工具**：未实现正式 C 配对运行入口，生成的 JSON 无法被判定命令读取，报告字段脱敏存在缺口。
  - **P2 / #132 向量校验**：极端数值向量可通过校验，后续余弦计算可能产生 `NaN`。
- 验证结果：typecheck/build/全量测试(1408 通过 2 跳过)/openspec strict 均通过；**干净环境 CI 失败**；Docker 隔离部署因 npm 网络重置未完成；真机评测按决定暂缓。
- 处置（按工作流「复验推翻 AC → 重开原票、恢复 task 待办、先复现再修」）：`tasks.md` 将 1.1/1.3/2.1/2.2 恢复为待办，1.2 无发现保持完成；#132/#134/#135/#136 保持 open 并追加缺陷评论（不另建行）。先在缺陷版本写合成反例回归，再逐项修到绿。所有票仍未推送。

## 2026-12-17 · 缺陷修复与复验

- **P1 / #136 评测判据**：`policy-vector-eval-contracts/decision/runner.ts` 增加配对完整性（pairedCount/question_set_mismatch/检索缺测门槛）、Memory 组 criticalIssue（跨访客）硬拒绝、首段 P95 改为双方有首段的同题交集。五个反例全部改判：`tests/policy-vector-eval-decision.test.ts` 8 红→8 绿（2 对→not_evaluated、异题→question_set_mismatch、缺检索耗时→retrieval_evidence_missing、Memory 违规→keep_baseline、同题首段 100→500→keep_baseline）。阈值来自 design §5，未降门槛；替身数据仍为 not_evaluated。
- **P1 / #136 工具链**：新增 `policy-vector-paired-run.ts`（正式 C 入口 + 注入替身，ABBA/BAAB，零付费），`eval:policy-vector-paired` → observations → `eval:policy-vector` → `policy-vector-adoption.json` → `eval:policy-vector-decision` 端到端可串；新增配对题集 fixture `policy-vector-paired-stub-v1.json` 并修正 CLI 默认值（此前误指观测数据集，实测报 `Unrecognized key: observations`），加默认数据集回归。报告脱敏：哨兵问句/正文/凭证/路径在所有输出 grep 均无，strict schema 拒绝夹带。
- **P1 / #135 Trace**：`tracing/timing.ts` 的 `of()` 改为标签精确归属；`withUpstreamCall` 在官方适配器自采集与替身补记间去重；`chat/multi-policy.ts` 在并发双问各自 `withTimingLabel(item.id,...)`。关键复现：`tests/policy-vector-trace-realtime.test.ts`（真实 `/api/chat` 双问 + 计数 Embedding）曾实际 4 次/追踪 0 次，修后 q1=2、q2=2 合计 4，连续 5 次稳定。`upstream-timing` 19/19、`multi-policy-trace-timing` 6/6 通过。
- **P1 / #134 干净环境 CI**：`tests/policy-vector-deploy.test.ts` 新增 `ensureServerDist()` 在缺 dist 时按需本地 tsc 编译一次（无密钥/网络），移走 dist 后 4/4 通过，构建后亦 4/4。
- **P2 / #132 数值校验**：`policy-vectors/artifact.ts` 导出共用 `isValidPolicyVector`（逐分量有限、按最大绝对分量归一后平方和有限且>0），build 复用同函数；1e308、1e154×3 溢出向量被拒，1e150×3 有限向量仍放行。构建与校验 20/20。
- **复验**：`pnpm typecheck`、`pnpm build`、`openspec validate precompute-policy-vectors --strict` 通过；全量 `pnpm test` 143 文件、1423 例通过（1 文件 2 例 `ANSWER_CACHE_TEST_URL` 基线跳过）。端到端工具链实跑产出 not_evaluated（stub 正确行为）。tasks.md 五项恢复勾选。真机配对评测仍按用户决定暂缓，不宣称 P95 已实际改善。
- **待人工**：修复后候选需再做一次独立最终验收；真机评测与最终签收/归档仍需用户授权。所有票仍未推送。

## 2026-12-17 · 修复后独立复验（L2）

- 按本文件「修复后复验安排」，由一名未参与开发的验收者在 `git archive 6fa0700` 导出的纯净副本上独立复验（排除工作区并行改动），全程替身、零付费。
- **总评：PASS**。五条已知缺陷逐条实跑确认真修复（非仅改测试）：判据五反例 9/9 改判且阈值未降；真实双问 Trace 实际 4 次/记录 4 次（q1=2、q2=2）且不串味；无预生成 dist 时 deploy 测试 4/4；工具链四段端到端实跑通过且输出脱敏；极端向量被拒、有限大向量放行且构建校验同口径。受影响原 AC 覆盖 12 文件 / 99 例全通过。未引入新问题。
- 全量：`pnpm test` 143 文件 / 1423 例通过（1 文件 2 例 `ANSWER_CACHE_TEST_URL` 基线跳过）；`pnpm typecheck`、`pnpm build`、`openspec validate precompute-policy-vectors --strict` 通过。曾有一次全量测试遇 Windows 临时 SQLite 清理 EBUSY 偶发锁竞态，单独与全量重跑均干净，与本 change 无关。
- **仍按用户决定暂缓**：真机配对评测（替身结论仅 `not_evaluated`，不宣称 P95 已实际改善）、真实 docker 只读挂载与镜像内 CLI、真机 trace 与用量。最终候选 `6fa0700` 的签收与归档仍需用户明确授权；票未关闭、未推送、未上线。
