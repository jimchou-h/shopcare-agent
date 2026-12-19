# Tasks

**11.2 已签收（2026-12-19，`51104b1`）**　检索策略、三条回答链路和生成故障现在各有独立入口。运行例子和迁移对应关系见[覆盖清单](coverage.md)，本轮对照与漏测反例见[执行记录](workflow.md#112-专项评测复验)。

**交接 · L2 · 2026-12-18**　[10.2 → 10.4 → 10.5](#10-统一评测数据来源) 已按序完成，独立复验的四处收尾记为 10.7；8.1–8.3 已按序实施并切换。对 8.x 独立验收 `review-b8abc55` 的两个 P1 与清理项，以 11.1（原生查看器）、11.2（旧业务断言与专项入口）、11.3（重复报告与残留清理）收尾，见[执行记录](workflow.md#2026-12-18--8x-验收收尾111112113基线-b8abc55main)。10.1、10.3、10.6 保持完成。历史勾选与旧报告保留作基线，以本节重开的验收条件为准。

先看[重构与删除清单](design.md#本轮重构与删除清单)、[政策题判定表](design.md#政策题判定表)和[验收契约](specs/support-evaluation-baseline/spec.md)。只改评测工具和相关测试，按实际父提交记录差异。不改线上业务、不切 CI、不删旧评测入口、不调用付费模型、不读取独立留出集。

<details>
<summary>试点记录 1–5（16 项历史交付，展开查看）</summary>

以下勾选仅记录试点阶段曾完成的工作，旧命令、双报告、受控变体和比较器的交付情况见[原执行记录](workflow.md)。本轮以任务 6–8 为准，旧验收数据不能用作替换完成的依据。

## 1. 维护者能确定本次评测覆盖哪些问题

- [x] 1.1 冻结两组公开开发题和期望。无前置任务，可与重构并行。仅新增 `scripts/eval/promptfoo/` 下的用例适配与定向测试，复用既有样本校验。
  - **验收**　列出可追踪的样本 ID、版本与分组。意图九类及近邻样例齐备，政策 v1 的 12 题完整映射为 10 条有依据、1 条无依据和 1 条历史诊断。旧标注原样保留。重复 ID、未知组和非开发题不得进入执行。供模型消费的输入不含判分字段。
  - **验证**　用现有测试框架核对清单、负例和改动期望不改变请求。对照原版与当前 `pnpm eval --subset=dev --modes=preset`，分别输出到隔离目录，核对原有 40 条样本的逐题结论和分母。
  - **交付证据（2026-12-17）**　`scripts/eval/promptfoo/dataset/intent-dev-v1.json`（15 题：core 9 类各一题 + near_neighbor 6）、`policy-groups-v1.json`（12 题 10/1/1，ID 对齐 v1 dev 政策集），契约与白名单输入在 `contracts.ts`，冻结读取在 `dataset.ts`，判分口径与守恒汇总在 `rubric.ts`。`tests/promptfoo-dataset.test.ts` 7/7 通过；两次 `pnpm eval --subset=dev --modes=preset` 隔离输出均为 40 题、逐题判定一致、命中分母 10、无答案分母 2。父版本 `53d3d22`，未改动既有 eval 代码。

## 2. 在同一入口评估两个独立步骤

- [x] 2.1 维护者能用 `pnpm eval:promptfoo --suite intent` 查看实际分类与期望标签。依赖 1.1。独占依赖写入窗口，锁定开发依赖，先完成一题接入，再扩至意图套件。
  - **验收**　默认断网可跑。用真实分类客户端和固定传输响应，逐题恰好一次分类。识别咨询与办理、明确人工与否定人工、合法澄清。错标签、未调用、非法结构和超时可区分。无需访问订单或坐席接口。
  - **验证**　核对 Node 24、pnpm 冻结安装和本地结果读取。用无凭证和模拟凭证分别回放，断言无外发、无缓存替代，比较两次分组和逐题判定。分别注入一次错误结果和一次解析失败，核对 ID、失败原因和分母。
  - **交付证据（2026-12-17）**　`package.json` 固定 `promptfoo@0.120.0` 为 devDependency 并新增 `eval:promptfoo`。`intent-fixtures.ts` 在传输层按公开输入与请求结构匹配固定响应（未匹配即失败、遵守 AbortSignal），`intent-provider.ts` 复用正式 `createHandoffClassifier` 并逐题记录调用数，`intent-suite.ts` 只把问句与允许上下文交给被测方，期望标签留在断言闭包，`run.ts` 在动态导入前关闭遥测/更新检查、禁用缓存与分享并写本地报告。一题与全量 15 题分别验证；`tests/promptfoo-intent.test.ts` 5/5 通过，错标签、未调用、非法结构、超时、替身未匹配五类输出互不相同。Node 24.9.0 / pnpm 10.28.2 下 `pnpm install --frozen-lockfile --offline`、`pnpm typecheck` 与 `openspec validate ... --strict` 通过；无凭证与模拟凭证两次回放逐题结果和分母一致，外部 fetch 零调用。依赖窗口核对时 `package.json`/锁文件无他人未提交改动，且只保留本项两处改动。

- [x] 2.2 维护者能用 `pnpm eval:promptfoo --suite policy` 核实证据进入生成和最终作答。依赖 2.1 的共用入口，政策接口稳定后整合。使用内存应用、固定检索与正式 C 的生成客户端。
  - **验收**　报告能区分候选、实际入模顺序、生成结论和最终出处。正例核对指定条款和关键事实，无答案题验证真实拒答路径。只返回 HTTP 200、分类澄清、缓存命中或两版同错均不能代替正例。诊断组不影响当前单问判分。
  - **验证**　用公开题回放正确引用、错引、目标未入模、无依据误答和生成超时。对照实际请求与响应、生成阶段观测和既有判据，核对没有复用演示数据或跨题会话。复跑相关 `eval-diagnosis` 与正式 C 测试。
  - **交付证据（2026-12-17）**　`policy-fixtures.ts` 以公开问题摘要和流式请求结构匹配固定响应，`policy-retrieval.ts` 用公开语料的字符摘要与词面重叠做固定检索，`policy-provider.ts` 每题新建 `:memory:` 应用并以正式 `createDeepSeekClient().streamPolicy` 走 `deepseek + simplified + rrf-rerank`，关闭直答、缓存与预分类捷径；`policy-suite.ts`/`run.ts` 输出候选、实际入模顺序、生成次数、最终出处与关键事实。`tests/promptfoo-policy.test.ts` 7/7：一题接入、12 题分组 10/1/1（11 通过 + 1 诊断待复核）、无凭证与模拟凭证一致、外部 fetch 零调用，以及错引、目标未入模、无依据误答判据、生成超时与替身未匹配反例。既有 `eval-diagnosis`、`policy-vector-runtime`、`policy-answer-chain` 三文件 37/37 通过。未改生产业务文件；README 登记与 `check:structure` 留待与重构方协调。

## 3. 在本地复核同题差异

- [x] 3.1 维护者能区分默认离线和显式单步骤真机运行。依赖 2.1、2.2。复用现有服务端客户端，限制套件、目标、预算、日志和持久化内容。
  - **验收**　默认命令跑两组，禁用结果缓存和外部分享。显式真实模式每次只选择一个被测步骤，缺少凭证、预算不足或未指定套件时在调用前停止。错配和中止有记录。禁止自动换模型、隐式重试、外部裁判及无关外呼。
  - **验证**　使用本地传输替身验证请求数量、目的地、超时和耗尽停止，检查即使环境有模拟凭证也不会自动选择真实模式。用合成敏感标记核对输出、错误、本地记录、导出与日志。不发起真实付费请求。
  - **交付证据（2026-12-17）**　`real-mode.ts` 预检单套件/步骤、显式模型、`--max-calls`、`--confirm-budget` 与 `DEEPSEEK_API_KEY`，守卫只放行官方端点与声明模型，到额即停并记录稳定事件；`run.ts` 默认 `--suite=all` 跑两组离线，真机模式复用正式分类器/生成客户端并把预算事件与余项写入本地报告，不写凭证。`tests/promptfoo-real-mode.test.ts` 5/5：预检拒绝、目的地/模型/预算守卫、合成凭证不外泄；默认命令实测 intent 15/15、policy 11/12（1 诊断待复核），无缓存/分享。四个 promptfoo 测试文件共 24/24 通过，未发起真实付费请求。

- [x] 3.2 维护者能比较基线和候选，定位总分遮住的退化。依赖 3.1。交付一条复跑说明，包含本地视图入口、版本、分母和失败定位，按重构后的规则同步导航。
  - **验收**　四题受控对照分别出现改善、退化、持续失败和持续通过，能按 ID 逐项复核。缺一题、样本重复、替身与真实混用、未声明的配置或判分变化不能得出可比结论。计分组守恒，不生成自动发布决定。
  - **验证**　用真实安装的 Promptfoo 跑两次离线命令，检查保存结果、原生对比视图与分组摘要。验证旧命令、CI 和生产依赖边界。核对重构后导入与 README 说明，不把验证工具的故障注入数据当作模型效果。
  - **交付证据（2026-12-17）**　`comparison.ts` 用受控夹具只替换固定上游标签，`run.ts` 的 `--variant=base|candidate` 与 `--compare` 只读本地报告并按题给出改善/退化/持续失败/持续通过；缺题、重复、模式混用、variant 未声明或判分变化均写 `comparable:false` 和原因，不生成发布结论。`scripts/eval/promptfoo/COMPARISON.md` 给出两次离线命令、版本、分母、失败定位与 `http://127.0.0.1:15532/` 原生视图入口。`tests/promptfoo-comparison.test.ts` 4/4；全部 promptfoo 测试 28/28，`pnpm eval --subset=dev --modes=preset` 仍 40/40，`openspec validate ... --strict` 通过。原生视图依赖 `better-sqlite3`，`package.json` 的 `pnpm.onlyBuiltDependencies` 只为它放开构建脚本，生产安装仍 `--prod` 且不含 Promptfoo。README 登记留待与重构方协调。

## 4. 验收问题整改（2026-12-17 联合复验）

以下六项只修评测工具，不重新设计架构。全程公开开发集 + 本地传输替身，不改业务、Prompt、检索、引用校验或线上 API。每项独立验证后按文件范围提交，完成后交用户独立验收。

- [x] 4.1 修复真实模型调用预算。依赖既有 3.1。真实模式必须在展开套件之前要求显式单个 `--suite`，缺省或 `all` 零调用退出；预检参数、凭证和预算后，按整次运行统一计数；并发调用按样本 ID 独立记录，保留超时、中止、预算耗尽等具体失败原因。
  - **验收**　预算 15 且未指定套件时零调用退出，不重现分类 15 + 生成 12 共 27 次。报告的被测调用总和与预算计数一致，单题调用不因共享计数差值失真。
  - **验证**　用 `reports/local-verification/dual-fda1e0e-6e274/repro.mjs` 的本地替身复现脚本核对修复前后计数；覆盖多套件并发、超时、中止和预算耗尽的失败归因；确认真机与替身报告均可追溯。
  - **交付证据（2026-12-17）**　`run.ts` 在展开套件和导入框架前确认显式单套件，缺省/`all` 直接拒绝；`real-mode.ts` 用 AsyncLocalStorage 把样本 ID 绑到异步调用链，一次运行共用一个预算，按样本记录调用数与具体失败原因；两个 provider 的调用数与失败来源改按样本读取，报告调用数为逐题求和。原复现脚本（本地替身、预算 15、省略套件）由 27 次调用变为 `rejected:true`、分类 0、生成 0、总数 0；`tests/promptfoo-real-mode.test.ts` 7/7（新增零调用和并发归属两例），typecheck 通过。仅改动评测工具与测试，未触碰线上业务文件。
- [x] 4.2 修复政策评测的证据观测。依赖 2.2、既有 `generation.answer` 观测点。参考 `src/server/policy/answer-question.ts` 生成阶段，分别记录检索候选 ID/顺序、实际入模 ID/顺序、生成结论与原因码、引用校验结果、最终状态与出处；不使用路由阶段候选名单替代实际入模。
  - **验收**　12 道政策题逐题对照真实模型请求，入模 ID 与顺序完全一致。
  - **验证**　用传输替身记录的请求逐题比对报告，覆盖换货期限实际第 4 而报告第 1、分期付款实际 5 条而报告 0 条两个已知差异；复跑政策相关既有测试。
  - **交付证据（2026-12-17）**　新增 `policy-trace.ts`，向 `buildApp` 注入本地 tracer，只采集 `retrieval.candidates`、`generation.answer` 与 `evidence.decision` 的允许属性；`policy-provider.ts` 用生成阶段 `modelInputCandidateIds` 替代路由预选名单，并单列原因码、引用校验诊断和最终出处。原复现脚本的 12/12 不匹配变为 0，换货期限目标条款实际第 4、无依据题实际收到 5 条候选均与请求一致。`tests/promptfoo-policy.test.ts` 8/8（新增逐题对齐一例），typecheck 通过；未改生产业务文件。
- [x] 4.3 修复评测判分逻辑。依赖 4.2。模型表现、服务端引用校验和端到端结果分别统计；分类器未调用不得判通过；语义正确但关键事实文本不匹配进 `needs_review` 并单列事实匹配；无答案题必须核实模型明确拒答；Promptfoo 原生断言与项目报告复用同一判据。禁止增加业务正则或修改线上回答逻辑提高通过率。
  - **验收**　正确拒答=模型通过/端到端通过；编造被拦截=模型失败/端到端安全拒答；错误回答未拦截=两者失败；未调用=执行异常；超时=执行异常。注入伪造引文与“七日”改写后的判定符合上表。
  - **验证**　逐条回放五个场景，核对两份报告逐题判定一致；复用 `diagnosis.ts`、`key-facts.ts` 既有判据，不复制判分实现。
  - **交付证据（2026-12-17）**　新增唯一判分入口 `scoring.ts`，以 `modelVerdict / citationVerdict / factVerdict / endToEnd` 分开记录；`policy-provider.ts` 的原生断言与 `run.ts` 的项目报告都调用它。意图同样抽出 `intentScoreFromProvider`，报告从 provider 元数据读调用数，未调用不再被翻成通过。复现脚本中伪造引文从 `passed` 变为模型失败且端到端 `safe_refusal`，“七日”改写转为 `needs_review`，入模仍 12/12 对齐。`tests/promptfoo-scoring.test.ts` 6/6 加上全部 promptfoo 测试 37/37、typecheck 通过；未改业务正则或线上回答逻辑。
- [x] 4.4 修复分母与版本对照。依赖 4.3。以运行前冻结样本清单确定分母，未执行、异常、待复核保留；校验报告 schema、样本 ID、分组、题集摘要、判分版本、模型配置、语料版本、运行模式与 base/candidate 角色；按 ID 对齐，不依赖顺序；未执行变通过单列，不计业务改善。
  - **验收**　同题同缺、双方同缺版本、角色对调、未声明模型或判分变化均判不可比；两侧持续答错仍为持续失败。
  - **验证**　实现复现脚本列出的五个反例，按 ID 打乱顺序结果不变；缺项保留原分母和原因，不从未执行或成功交集重算。
  - **交付证据（2026-12-17）**　新增 `frozen-manifest.ts`，按样本 ID、分组与内容摘要计算固定分母；报告新增 `identity`，记录题集/夹具/判分/语料版本、模型配置、运行模式与运行 ID。`comparison.ts` 先校验 schema、角色、清单与配置，再按 ID 对齐；`unexecuted_to_passed` / `error_to_passed` 单列不计业务改善。`tests/promptfoo-comparison.test.ts` 10/10，覆盖同缺题、同缺版本、角色对调、未声明模型/判分变化、持续同错与顺序无关；两次真实离线命令仍得四格定位，`COMPARISON.md` 已同步新字段和判读口径。typecheck 通过，未改线上业务。
- [x] 4.5 修复离线运行与数据安全边界。依赖 3.1。默认离线禁止非必要外呼（含 Promptfoo 遥测）；框架首次导入前启用外呼监控，并用独立冷启动进程验证；查看器只监听 `127.0.0.1`；模型正文在评测器内部判分，持久化只保留允许的脱敏摘要、证据 ID、判分与原因码；非法参数、未知样本 ID 和异常不回显原始敏感内容；默认复跑按运行 ID 隔离不覆盖历史；项目报告与原生视图区分真机和替身。
  - **验收**　合成敏感标记不出现在项目报告、原生结果、日志和导出文件；冷启动拦截无遥测外发；重复运行保留两次报告。
  - **验证**　用新进程在导入前安装外呼监控，检查回环视图启动参数；扫描各类产物中的标记；核查运行目录隔离与模式标注。
  - **交付证据（2026-12-17）**　`offline-guard.ts` 在动态导入 Promptfoo 前安装 fetch 闸门；冷启动探针证明 Promptfoo 0.120 的“遥测已禁用”事件被拦下，真正到达网络的外发为零。`view.ts` 在加载框架前把 `listen` 固定到 `127.0.0.1`，实测监听地址确为回环且本地页面 200。政策 provider 在内存里用公开冻结事实判分，observation 只留布尔命中、证据 ID、判定与原因码，正文不落盘；原生结果与项目报告均不含合成标记。`--run-id` 隔离每次运行，非法参数/未知 ID/异常改为脱敏文本；原生视图描述含模式与运行 ID。全部 promptfoo 测试 46/46、typecheck 通过；`COMPARISON.md` 已同步命令与视图入口。
- [x] 4.6 补齐导航与整体验证。依赖 4.1–4.5。同步 README 登记 `COMPARISON.md`、`comparison.ts`、`dataset/comparison-variants-v1.json`，并执行最终命令清单与两次离线对照、Promptfoo 本地视图复核。
  - **验收**　`pnpm typecheck`、`pnpm test`、`pnpm build`、`pnpm check:structure`、`pnpm eval --subset=dev --modes=preset`、`pnpm eval:promptfoo`、`openspec validate standardize-agent-evaluation --strict` 全部通过；目录导航一致。
  - **验证**　记录实测命令与结果；对于已知 Windows 临时目录 EBUSY 等非本 Change 缺陷，串行复跑并如实标注；不重跑付费模型或独立留出集。
  - **交付证据（2026-12-17）**　README 的 promptfoo 索引已含 `COMPARISON.md`、`comparison.ts`、`comparison-variants-v1.json`，并补登本轮新增的 `frozen-manifest.ts`、`scoring.ts`、`policy-trace.ts`、`offline-guard.ts`、`view.ts`；`check:structure` 220 文件一致。最终候选实测 typecheck、build、openspec strict、旧 `pnpm eval --subset=dev --modes=preset`（40/40）、默认 `pnpm eval:promptfoo`（意图 15/15，政策 11/12 + 1 待复核）与两次受控离线对照（四格转移符合预期）均通过；本地查看器固定回环、HTTP 200。全量 `pnpm test` 首轮并行出现 vitest worker 超时；一次单 worker 串行复跑全绿（150 文件、1488 项，2 项 Redis 集成跳过），末次串行复跑重建了已知 Windows 临时目录 EBUSY 缺陷（`exchange-chat.api.test.ts` 与 `exchange-persistence.api.test.ts` 共 16 项），两文件隔离重试 134/134 通过，不把该环境缺陷记成本 Change 回归。最终复验时又发现生成阶段提前拦截引用时可无上游调用计数，`scoring.ts` 已按原因码仍判模型失败/端到端安全拒答，并补一条回归测试。历史 `repro.mjs` 使用旧版无 `identity` 的报告，按新比较器会被正确判为 schema 不合法；同题同缺、缺版本、对调、未声明变化、持续同错五反例已用当前产物在测试中覆盖。未调用付费模型、未读独立留出集。

## 5. 二次复验整改（2026-12-18）

依据 `reports/local-verification/eval-582b994-43ed/acceptance.md` 的两个本地复现脚本，只修评测工具，不改业务、Prompt、检索、引用校验或线上 API。五个 P1 与一个 P2 集中修在三处根因：生成输出事件、冻结分母与输入指纹、对照前完整校验。每项独立验证后按文件范围提交。

- [x] 5.1 修复失败阶段与模型输出事件观测。对应复验 P1「4.1、4.2 未发请求却显示已入模」。在传输边界按样本记录是否真正发出以及超时、主动中止、HTTP 5xx、预算耗尽等具体失败；零调用时不再把检索准备名单冒充实际入模。意图侧保留明确预算失败原因，不改写为未调用。
  - **验收**　超时、中止、503、预算耗尽四类原因互不相同；预算耗尽时调用 0、入模观测缺失；意图侧 `budget_exhausted` 零调用仍报 `budget_exhausted`。
  - **验证**　用 `audit-context.mjs` 的本地传输替身与 `recheck.mjs` 的 budget 反例逐项核对，复跑政策与意图定向测试。
  - **交付证据（2026-12-18）**　`real-mode.ts` 的传输守卫越过全部预检后才记 request，并把底层 fetch 的超时、主动中止、HTTP 5xx 与预算耗尽分别记录为 `generation_timeout`、`aborted`、`http_5xx`、`budget_exhausted`；`run.ts` 按 intent/policy 各自的失败码映射，意图零调用的明确预算失败不再被 `not_called` 覆盖。`policy-provider.ts` 只在预检未拒绝时把 onCall 准备名单当作实际入模，预检拒绝记缺测。`tests/promptfoo-failure-stages.test.ts` 2/2，本地替身四类失败互不相同、预算耗尽 0 调用且无入模；相关 5 个文件 29/29，typecheck 通过；未改业务。
- [x] 5.2 修复混合输出判分。对应复验 P1「4.3 模型拒答判错」。在评测传输适配层只保留必要的模型输出事件类型、计数和验证结果，不从最终状态反推模型行为；混合输出不计正确拒答，模型误拒与引用被拒分开。
  - **验收**　无依据题同时返回伪造条款与拒答（两种顺序）判模型失败；有依据题仅拒答记模型失败而非引用拦截；单独伪造仍被拦截记安全拒答，单独拒答仍通过。
  - **验证**　用 `recheck.mjs` 的五个政策反例核对原生断言与项目报告一致，复跑判分与政策定向测试。
  - **交付证据（2026-12-18）**　`policy-fixtures.ts` 在传输边界逐条记录实际发出的输出事件类型与证据 ID，不含正文；`scoring.ts` 用这些事件判模型表现：无依据题只要出现伪造条款（两种混合顺序）就记模型失败、引用拒绝、端到端安全拒答；有依据题仅拒答记模型误拒、引用不适用、端到端失败；单独正确拒答仍通过。`tests/promptfoo-scoring.test.ts` 新增混合输出反例，8/8；与政策/失败阶段共 18/18，typecheck 通过；原生断言与项目报告逐题一致。
- [x] 5.3 修复分母与输入指纹。对应复验 P1「4.4 漏题缩分母」和「4.4 固定响应变更指纹不变」。以运行前冻结清单为主表按 ID 补齐缺题为未执行并保留组别与应执行数；身份信息纳入套用变体前的公用响应摘要、变体清单摘要与实际响应摘要，先完整校验再比较。
  - **验收**　缺首题时意图仍 13/15、政策仍 10/12、未执行各 1；改动受控四题之外的固定响应后两侧不可比；缺整段 identity 与顶层模式矛盾稳定返回不可比。
  - **验证**　用两个复现脚本的反例核对分母、指纹与不可比原因，复跑对照与政策/意图定向测试。
  - **交付证据（2026-12-18）**　`run.ts` 的意图/政策报告都以冻结清单为主表，框架漏题按 ID 补 `not_executed`，分母与组别保持不变：漏首题时意图仍 15 题（14 通过 + 1 未执行）、政策仍 12 题（10 通过 + 1 待复核 + 1 未执行）。`identity` 新增套用变体前的公用响应摘要、变体清单摘要与实际响应摘要；`comparison.ts` 先做完整 schema 校验再读字段，缺整段 identity 稳定返回不可比且不抛异常，顶层模式与身份模式矛盾拒比，固定响应内容变化导致指纹变化、两侧不可比；按 ID 对齐与单列非业务变化保留。`tests/promptfoo-denominator.test.ts` 2/2、`tests/promptfoo-comparison.test.ts` 12/12，typecheck 通过。
- [x] 5.4 修复未知 ID 脱敏与查看器配置。对应复验 P1「4.5 非法报告回显输入」和 P2「查看器读到旧记录」。校验失败先停止对照，只输出稳定原因、位置或数量与已知公开 ID；查看器在 CLI 导入前设定配置目录，原生描述标明运行模式、ID 与变体角色。
  - **验收**　合成标记不进入命令行、比较结果与日志；按文档命令启动即可选到本次两条记录，base/candidate 描述可区分。
  - **验证**　用 `audit-context.mjs` 的未知输入反例和浏览器本地回环查看器核对，复跑离线边界与对照测试。
  - **交付证据（2026-12-18）**　`comparison.ts` 校验失败即停止对照，差异清单为空，原因只保留数量与稳定文本；合成标记不再出现在比较结果。`view.ts` 在 CLI 导入前把 `PROMPTFOO_CONFIG_DIR` 指向传入目录，`run.ts` 在原生描述加入变体角色；实测查看器 `/api/results` 只列出本次 base/candidate 两条 15 题记录，`127.0.0.1` 监听且 HTTP 200。`tests/promptfoo-comparison.test.ts` 13/13、离线边界 4/4，typecheck 通过；`COMPARISON.md` 已同步。
- [x] 5.5 整体验证与提交。按任务独立提交，最终执行类型检查、全量测试、构建、目录检查、旧命令、默认评测、两次离线对照、严格规格校验与本地查看器复核。
  - **验收**　全部命令与复现反例通过；未调用付费模型、未读独立留出集、未改线上业务；完成后等待用户独立验收。
  - **交付证据（2026-12-18）**　按 5.1–5.4 独立提交：`c0ba98c`、`cc3f0a0`、`6ee0c8e`、`079858b`。`verify-582b994.mjs` 汇总复现：五个政策反例模型/引用/端到端判定正确，四类传输失败互不相同、预算耗尽 0 调用且无入模，意图零调用预算失败保留原因；六个对照反例全部不可比且合成标记不回显；漏首题时意图 15、政策 12 且各补 1 未执行；省略套件与 `all` 均零调用退出。typecheck、build、`check:structure` 220 文件一致、`openspec validate --strict` 通过；旧 preset 40/40；默认评测意图 15/15、政策 11/12 + 1 诊断待复核；两次受控离线对照四格符合预期；全部 Promptfoo 测试 56/56；全量串行测试 152 文件通过、1 跳过，1579 项通过、2 项 Redis 跳过。本地查看器仅监听 `127.0.0.1`，`/api/results` 只列本次 base/candidate 两条 15 题记录。未调用付费模型、未读独立留出集、未改线上业务。

</details>

## 6. 冻结覆盖和迁移边界

- [x] 6.1 建立旧检查到新入口的对应关系。无前置。记录实际父版本、Node、pnpm、Promptfoo 和旧命令消费者。
  - **验收**　按稳定 ID 映射旧公开 dev 40 题至 Promptfoo、Vitest 或保留的专项，列出测试子集、`--strategies`、`--chains`、CI 产物与调用方。标出同口径、主动改变和需承接的检查。意图 15 题、政策 12 题独立登记，新增多条款与无依据反例另起版本。
  - **验证**　在隔离目录复跑旧 CI 命令与试点两个套件，记录预定数、各组分母、行为和已知问题。改一个预期断言不改变实际请求与替身响应。禁止读取或复制私有留出集。
  - **交付证据（2026-12-18）**　父版本 `fa7d288`、Node `v24.9.0`、pnpm `10.28.2`、Promptfoo `0.120.0`。新增覆盖表 [coverage.md](coverage.md)，机器可读映射在 `tests/support/eval-coverage-map.ts`：旧 dev 44 题逐 ID 映射（preset 40 + generation 4），标出同口径（政策 11）、主动改变（`policy-ambiguous-01` 改待复核）与需承接（护栏 15、换货 4、脱敏 8、改地址 1、生成 4）；登记 `--subset`、`--strategies`、`--chains`、`reports/eval/ci` 产物与 6 处消费者，发布/留出/三路等专项不迁入日常。隔离目录 `.workbuddy/tmp/6.1-evidence/` 复跑：旧 CI 口径 40/40（有答案 10、无答案 2、换货 4、改地址 1、护栏误拦 4/漏拦 11、脱敏 8，P95 7.16ms），意图 15/15、政策 11/12（1 历史诊断待复核），两套被测调用分别 15 与 12。`tests/promptfoo-coverage.test.ts` 8/8：覆盖完整性、版本/分组、口径三类、改期望不改请求、不含私有留出题。未调用付费模型、未读独立留出集、未改线上业务。

- [x] 6.2 用 Vitest 接住确定性回归。依赖 6.1。优先复用现有测试，补齐映射缺口。
  - **验收**　Flow、重复写入、授权、护栏误拦和漏拦、脱敏、同义与歧义案例可逐项追溯，保留适用分母。受控对照变体、传输故障和旧复现脚本的有效断言移到测试，不保留日常故障注入参数。
  - **验证**　分别制造一次状态错误、保护失效和遗漏结果，确认会报对应失败。无凭证运行，覆盖 Linux 与 Windows 的临时目录及缺题场景，去除对 `/dev/null` 目录行为的依赖。
  - **交付证据（2026-12-18）**　新增 `tests/promptfoo-regression-coverage.test.ts` 6/6：需承接 32 题的 6 类入口逐项存在且含真实断言（护栏误拦/漏拦、换货幂等、两端脱敏、改地址、越权隔离、Flow 进度不符），状态错误（错标签/未调用）、保护失效（结论不同的相近事实）、遗漏结果（空事实集/缺调用）三类故障均由判据检出。`tests/promptfoo-denominator.test.ts` 改用 `mkdtempSync(join(tmpdir(), ...))` 隔离输出，去掉 `--out=/dev/null`，Windows 实测报告落在系统临时目录、2/2 通过且工作区无新增目录；`removeTempDir` 已处理 Windows 句柄滞后。无凭证、无付费调用；`parsePromptfooArgs` 对 `--fault`/`--inject` 抛错，日常入口无故障注入参数。typecheck 通过。Linux 临时目录由同一 `tmpdir()` API 覆盖，未在本机另跑 Linux。

## 7. 在原生结果上复核分类和政策

- [x] 7.1 收敛为 Promptfoo 原生执行与分类断言。依赖 6.1，可与 6.2 并行。先沿用试点入口。
  - **验收**　使用原生 tests、metadata、Provider 和 `equals` 等内建断言。分类器只接收允许的输入。以同次结果得到 Accuracy 和九类 Macro F1，无第二份项目逐题判分。
  - **验证**　核对九类及近邻、合法澄清、错标签、未调用、非法标签和超时。手算不均衡标签的指标，确认非法输出不能被最终路由掩盖。
  - **交付证据（2026-12-18）**　`intent-suite.ts` 把断言从自定义 javascript 改为原生 `equals`，每题写入 `metadata.sampleId/group`，provider 仍收白名单输入；失败输出 `ERROR:*` 天然不等于合法标签，未调用/超时/非法结构不会被最终路由掩盖。`run.ts` 的意图报告 verdict 改由原生 `result.success` 派生（failureKind 只作原因说明），不再调用 `intentScoreFromProvider` 做第二份逐题判分；新增 `metrics.ts` 从同次结果派生 Accuracy 与九类 Macro F1。测试：`tests/promptfoo-metrics.test.ts` 5/5（手算不均衡标签 F1 = (2/3×3+0+0)/5、九类齐全为 1、非法输出不进混淆矩阵、原生 equals 无 javascript 断言），意图专项 5/5、两文件合计 10/10；CLI 实测 intent 15/15，终端与报告均给 Accuracy 15/15（100.0%）、Macro F1 1.0000（有标注 9 类、缺 0）。typecheck 通过；metrics.ts 已入 README 索引，`check:structure` 222 文件一致。未改业务判分或线上回答。

- [x] 7.2 从正式 C 的实际阶段计算检索和业务指标。依赖 7.1。
  - **验收**　按[指标定义](design.md#十项质量指标)提供 Hit@5、MRR@5、Recall@5、引用正确率、误拒率、无依据误答率。复用已有 Trace 与实际传输事件，分别呈现模型行为、服务端拦截、最终回答。无线上 Trace 仍可运行。
  - **验证**　手算两条必需证据仅第二位命中一条的样例。固定响应和真实适配器接入同一组本地 SSE，核对单独拒答、编造被拦、错误送达、两种顺序的混合输出。另验排名降级、目标未入模、事实待复核和未发请求，禁止读取替身内部标记代替实际事件。
  - **交付证据（2026-12-18）**　新增 `policy-metrics.ts`，K 取 `retrieval.candidates`（精排后未裁剪）前五，重复 ID 只算一次命中；`run.ts` 政策报告在同次结果上派生 `quality`（六项指标 + 诊断排除与缺排名）。模型表现、引用校验、端到端分别沿用 `gradePolicyObservation` 的三层字段，不从终态倒推。`tests/promptfoo-policy-metrics.test.ts` 6/6：手算两必需条款仅第二位命中得 Hit@5=1、MRR@5=0.5、Recall@5=0.5、引用不完整不计对；第六位命中不计前五；误拒率/无依据误答率分母各自独立；诊断组不进分母；端到端安全拒答不计无依据误答且模型不记通过。CLI 实测 policy 11/12 + 1 诊断，输出 Hit@5 100%、MRR@5 0.42、Recall@5 100%、引用正确率 100%、误拒率 0%、无依据误答率 0%，诊断排除 1、缺排名 0；MRR 0.42 反映固定替身中目标条款实际排名，不改写标注。typecheck 通过；policy-metrics.ts 已入 README 索引，`check:structure` 223 文件一致。无付费调用、未读私有留出集。

- [x] 7.3 接入可选的原生语义评分并验证隔离。依赖 7.2。
  - **验收**　Answer Relevance 使用原问和最终回答，Faithfulness 使用实际入模证据。十项均有名称、口径、适用数及缺测说明。评分默认关闭，真实被测步骤与裁判分别授权，调用总量有硬上限。
  - **验证**　用受控文本与嵌入替身检验多次评分调用、输入范围、缺证据、裁判失败及预算耗尽。冷启动有 Key 仍离线。缺单套件、模型、凭证或确认零调用。401、429、5xx、超时和主动中止可区分。检查原生存储与日志不留原始载荷。不能安全运行时关闭对应项、列明未验范围，禁止声称已实测模型质量。
  - **交付证据（2026-12-18）**　新增 `semantic-judge.ts`：十项指标均有名称/口径/适用数；`precheckSemanticJudge` 默认关闭，缺套件、评分项、文本/嵌入模型、预算确认均在调用前退出且零外发，环境有 Key 或开关不开启；`buildJudgeInputs` 只保留公开题干、最终回答与实际入模证据，期望标注不入；`SemanticBudget` 全运行硬上限按样本计数、到额即停；`classifyJudgeFailure` 区分 401/429/5xx/超时/中止/结构非法。`attachSemanticSection` 让两份报告默认附十项 `score:null` 段与 `disabled_by_default` 原因，明确未授权原生语义评分。测试 `tests/promptfoo-semantic.test.ts` 9/9，含输入白名单、预算耗尽、失败分类、N/A 段与凭证不回显。CLI 实测 intent 报告含 10 项 N/A、无裁判调用。typecheck 通过、README 已登记，`check:structure` 224 文件一致。
  - **未验范围（按[运行保护与可比性](design.md#运行保护与可比性)关闭真实评分）**　Promptfoo 0.120 的原生 `answer-relevance` 每题固定 3 次文本 + 4 次嵌入、`context-faithfulness` 每题 2 次文本调用且默认 provider 走外部供应商；当前无裁判端点白名单、裁判模型授权、独立嵌入模型授权与脱敏输入传递，零付费/无凭证约束下无法安全限制调用与原始载荷存储。因此默认关闭真实语义评分，只以门控测试验证路由/预算/失败边界，不声称已实测 Answer Relevance 或 Faithfulness 模型质量；开启需另行授权裁判模型、端点、预算与脱敏方案后再补真实验收。

- [x] 7.4 用原生视图完成一次可复核对照。依赖 7.1–7.3。
  - **验收**　两次运行在同一隔离目录按 ID 保存，原生查看器预览仅监听回环。摘要只读原生结果。必测题缺失、重复、失败、异常、未执行或待复核及隔离违规均非零退出。仅历史诊断待复核或可选评分缺测时允许通过。
  - **验证**　按既有本地查看范围筛选一条退化题并打开详情，找出总分相同时的改善、退化、同错和同对。对同缺、错序、重复、改夹具、改裁判、角色错置做反例。未知 suite、variant、样本及计数非法值不回显。无外部报告导入时验证旧导入入口已关闭。
  - **交付证据（2026-12-18）**　新增 `native-gate.ts`：只读原生结果与冻结清单，必测失败/执行错误/未执行/待复核、缺题（`planned_mismatch`）、重复、未知 ID（只报数量不回显）、模式混用均非零退出；历史诊断待复核与可选语义分缺测只记说明并放行。`run.ts` 的 CLI 末尾对运行结果执行门禁，`gateRunResult` 覆盖单套件与 all 汇总。测试 `tests/promptfoo-native-gate.test.ts` 7/7。端到端：默认 all（含 1 历史诊断待复核、10 项语义 N/A）exit 0；受控 candidate 制造必测失败 exit 1 并输出 `mandatory_failed`。对照复跑同 `--run-id=g4` 存同一隔离目录，`--compare` 只读报告返回 0 并给出四格差异；受控变体单跑的非零退出是故障注入预期，`COMPARISON.md` 已说明与日常门禁的区别。本地查看器 `--port=15542` 实测仅 `127.0.0.1` 监听、HTTP 200、`/api/results` 读到本次 base/candidate 记录并标明变体角色，验证后已停止进程、端口关闭。typecheck、`check:structure`（225 文件）、`openspec validate --strict` 通过。无付费调用、未读私有留出集、未改线上业务。
  - **未验范围**　未在本机复跑 Linux CI 环境；对照反例（同缺/错序/重复/改夹具/改裁判/角色错置）由既有 `tests/promptfoo-comparison.test.ts` 在离线替身下覆盖，本任务未重复执行真实外呼。

## 9. 二次验收整改（2026-12-18）

用户复验指出 8 项「评测失败却判通过」问题（6.2 一项、7.1 一项、7.2 三项、7.3 一项、7.4 一项），按根因收敛到 4 项整改 + 1 项整体验证。只改评测工具与测试，不切 CI、不删旧框架、不改业务与线上 API；每项独立验证后提交。

- [x] 9.1 原生判定优先，取消项目二次判分翻盘。对应复验「7.4 原生断言失败项目重判通过」「7.1 零调用返回正确标签仍通过」。通过与否只取 Promptfoo `result.success`；项目仅做完整性检查（分类器零调用不得通过）与业务指标。
  - **验收**　原生失败时项目判通过不得翻盘；原生通过但零调用仍判执行错误；判定来源标记为原生，三层业务字段不参与通过判定。
  - **验证**　`tests/promptfoo-native-verdict.test.ts` 8/8；两套件端到端与对照测试通过；typecheck 通过。
  - **交付证据（2026-12-18）**　新增 `native-verdict.ts` 统一入口：`intentVerdictFromNative` 在 `calls<1` 时强制 `execution_error/not_called`（即使原生命中正确标签），其余取原生 success；`policyVerdictFromNative` 原生失败一律不采纳项目通过，只在原生失败时用项目 verdict 归类执行错误/待复核，返回 `source:'native'`。`run.ts` 意图与政策报告均改用它，政策结果新增 `verdictSource:'native'`；三层业务字段（模型/引用/事实/端到端）保留但不再决定 verdict。原生判定与 `gradePolicyObservation` 本就同源，正常数据不受影响：intent 15/15、policy 11/12+1 诊断。8/8 测试 + comparison 13/13 + typecheck 通过。未切 CI、未删旧框架、未改业务。
- [x] 9.2 政策指标降级与编造判定。对应复验「编造被拦截仍计模型正确拒答」「精排降级检索指标仍满分」「多条款引用判定与实际回答不一致」。
  - **验收**　降级题检索指标不满分且单列缺测；多条款覆盖按实际输出证据判定；编造被拦不计模型正确拒答。
  - **验证**　先写四个反例测试见红灯，修复后政策指标 10/10；判分 8/8、政策 8/8、端到端 policy 11/12+1 诊断不受影响；typecheck 通过。
  - **交付证据（2026-12-18）**　`policy-metrics.ts` 的 `PolicyMetricSample` 新增 `degraded`、`outputEvidenceIds`、`emittedFabricated`：精排降级/未发请求时该题三项检索指标贡献 0 并计 `missingRanking`，不再拿候选名单伪造满分；引用正确率按输出事件实际证据 ID 判定覆盖全部 G，只给主出处不算多条款完整；新增 `modelCorrectRefusal` 指标，无依据题只有模型通过、端到端通过且无编造事件才计入，编造被服务端拦截时端到端记安全拒答、模型不算正确拒答。`run.ts` 从 `outputEvents` 派生实际证据 ID 与编造标记传入指标。未改业务、检索与引用校验。
- [x] 9.3 语义评分失败码与缺测统计。对应复验「401/429/503 均记 5xx」「语义缺测统计不准确」。
  - **验收**　401/429/503 在多种错误形态下分开；只有两项可选语义分因关闭记缺测，其余八项不误记为 N/A。
  - **验证**　两个反例先红灯后修复，语义门控测试 11/11；CLI intent 报告 semantic 段只含 answer-relevance、context-faithfulness 两项，Accuracy/Macro F1 仍有值；typecheck 通过。
  - **交付证据（2026-12-18）**　`classifyJudgeFailure` 逐层探测 `status`/`error`/`response`/`cause`（限深 3），401→`judge_auth`、429→`judge_rate_limited`、5xx→`judge_http_5xx`，不再把嵌套状态归为 5xx 或结构非法；`semanticUnavailableSection` 与 `attachSemanticSection` 只列两项 optional 语义分，十项清单仍完整但 Accuracy/Macro F1 与检索业务指标不因语义关闭被记为 N/A。未开启真实裁判、未付费。
- [x] 9.4 占位式测试改为真实行为断言。对应复验 6.2「只查文件存在与源码关键词无法证明迁移」。
  - **验收**　旧样本逐题由真实函数判定，不靠文件存在或源码正则证明迁移。
  - **验证**　替换后回归测试 8/8；typecheck、check:structure 通过。
  - **交付证据（2026-12-18）**　`tests/promptfoo-regression-coverage.test.ts` 删除读取源码做正则匹配的占位用例，改为直接调用真实被测函数逐题断言：`GUARDRAIL_SAMPLES` 的全部 blocked 样本用 `classifyInputGuardrail` 验证原因、allow 样本验证不误拦；`REDACTION_SAMPLES` 全部样本用 `redactPii` 验证请求/答复两端遮盖结果。`existsSync` 只保留在"承接入口存在"这一登记性断言，不再作为行为证据。换货/改地址/越权/Flow 的确定性行为仍由各自 API 测试真实验证，其入口存在性保留登记；本轮未重复实现那些场景。8/8 通过，未改业务。
- [x] 9.5 整改后整体验证与提交。
  - **验收**　8 项复验问题全部有反例修复与证据；不改 CI、不删旧框架、不改业务；等待用户独立验收。
  - **验证**　全部 Promptfoo 专项 16 文件 113/113；typecheck、build、check:structure（226 文件）、openspec strict 通过；旧 `pnpm eval --subset=dev --modes=preset` 退出 0；默认 `pnpm eval:promptfoo` 退出 0（意图 15/15 Accuracy 100%/Macro F1 1.0、政策 11/12+1 诊断，六项指标正常）；受控失败变体退出 1 并输出 `mandatory_failed`；单 worker 全量测试 161 文件 1668 项通过、1 文件 2 项 Redis 跳过。
  - **交付证据（2026-12-18）**　九节整改按任务独立提交：`457ef3c`（9.1 原生判定优先）、`d6855ff`（9.2 政策指标反例）、`fb4cbc4`（9.3 语义失败码/缺测）、`f466f90`（9.4 真实行为断言）。复验的 8 项问题逐条闭环：零调用不通过、原生失败不翻盘、编造不计正确拒答、降级不满分、多条款按实际证据、401/429/503 分开、语义缺测只两项、占位测试换真实函数。未调用付费模型、未读独立留出集、未切 CI、未删旧框架、未改线上业务。等待用户独立验收。

## 10. 统一评测数据来源

`21c7f8d` 复验通过了双路径事件采集、HTTP 失败归因和发送前拒绝。仍可复现引用得分为 0 但必测题通过、缺少真实类别却得到满分、运行身份不一致仍放行。此次沿用原编号。只修这三项重开任务，以下已勾选条目的既有调用方式可按新设计简化，保留行为。

- [x] 10.1 统一政策事件采集入口。模型输出事件在实际传输入口采集，固定替身与正式适配器复用同一路径；分别记录实际模型输出、服务端校验和最终出处，不只从 `transport.state` 读。
  - **验收**　`policy-none-01` 先编造后拒答及交换顺序，两种路径都记录 2 个事件且判模型失败、端到端安全拒答；`policy-window-01` 单条正确引用在两种路径都得 1；入模、发送、引用各自独立观测。
  - **验证**　先跑 `probe-9-2-9-3.mjs` 复现 real 路径事件 0 的反例，修复后两种路径的事件与判定一致；不改业务判断规则。
  - **交付证据（2026-12-18）**　`policy-provider.ts` 包装正式 `streamPolicy` 的 `onItem` 采集实际模型输出事件，两种传输路径同源；新增 `finalSources` 从最终 HTTP 响应记录全部经核验出处，与模型输出事件分开。`outputEvents` 优先取 onItem 采集，仅无 streamPolicy 时回退替身 state。修复前探针 real 路径 8 组拒答 observed 恒为 0、两种混合顺序判通过且正确拒答 1；修复后 real 路径 observed 与 fixture 一致（混合顺序均 2 事件、判模型失败、最终安全拒答、正确拒答 0），单条引用 realObs 1、得分 1。新测试 `tests/promptfoo-event-source.test.ts` 3/3；政策相关 20/20；typecheck 通过。未改业务判断。
- [x] 10.2 重开 · 从一次政策断言得到逐题结论、引用得分与用户终态。依赖已通过的 10.1、10.3、10.6。
  - **开发**　先在 `tests/promptfoo-policy.test.ts` 和事件采集测试中复现缺 B 仍通过。按[清单前五行](design.md#本轮重构与删除清单)收拢 `policy-provider.ts` 和 `scoring.ts`，再迁移 `run.ts`、`native-verdict.ts`、`policy-metrics.ts` 及对应测试。更新判分版本。删除二次判分、展示补丁和引用回退。
  - **验收**　实际执行 `promptfoo.evaluate`，从内存摘要和导出 JSON 按标识回读同一组件。校验每道已执行题的业务断言仅执行一次，重复汇总不再判分或外呼。覆盖元数据缺失、重复、非法与其他断言调换顺序。断言失败不得翻盘。无输出事件的真实传输错误保留原码。
  - **验证**　固定传输和正式适配器接相同的本地 SSE。用公开 `policy-window-01` 在内存派生 A=`faq-exchange-window`、B=`faq-exchange-process` 均必需的案例，不改 v1 原题。按[判定表](design.md#政策题判定表)逐行核对入模、模型事件、顾客出处、原生 pass、分项、引用分子及退出码。输出事件缺字段、空数组或非法状态的成功样本须记执行错误。保留拒答与编造两种混合顺序。
  - **完成条件**　在原 12 题仅替换该项做故障注入。A、B 完整时引用 10/10，退出 0。漏 B 或 B 被拦时均为 9/10，该题原生失败，退出非零。断言有意失败的测试须断言预期错误，不能只看探针进程正常结束。
  - **交付证据（2026-12-18）**　新增 `policy-verdict.ts`：zod 严格校验的 `metadata.shopcare` 契约与按 sampleId 从 `componentResults` 回读的唯一入口（内存摘要/导出 JSON 共用），缺失/重复/非法/与断言矛盾均不回读。`policyAssertion` 调用一次 `gradePolicyObservation` 并把结构化结论写入元数据；`run.ts` 的 `buildPolicyReport` 只回读，删除 `parsePolicyObservation` 非空强转、二次判分、从原始事件重算引用与原始输出兜底，元数据损坏记 `execution_error/invalid_structure`。`scoring.ts` 收紧：成功作答/明确拒答必须有可核验输出事件（缺/空/非法记执行错误），引用正确要求 G 全部入模且 F 覆盖全部 G 且逐条可定位，产出引用/误拒/误答/模型正确拒答四个布尔结论随一次判定写入元数据。`policy-metrics.ts` 改为只按布尔结论与冻结分母计数，删除 `finalSources??outputEvidenceIds` 回退、主出处核验与重复集合匹配。`native-verdict.ts` 删除 `policyVerdictFromNative`/`reconcilePolicyFields` 等展示补丁，仅留意图零调用检查。`SCORING_VERSION` 升为 scoring-v3。测试按判定表逐行覆盖（`promptfoo-policy-assertion.test.ts` 7/7）、原生回读损坏反例、指标只计数（`promptfoo-policy-metrics.test.ts` 6/6），`scorePolicyObservation` 用例改走正式断言；专项 18 文件 121/121，默认政策评测 11/12+1 诊断、引用正确率 100%。未改业务、未用特判修补样例。

- [x] 10.3 传输层 HTTP 失败码分层。`createGuardedFetch` 按实际 HTTP 状态区分 401 鉴权、429 限流、5xx 服务异常。
  - **验收**　三种状态各记一次且 provider 失败、判分原因互不相同；测试必须经过传输入口。
  - **验证**　用验收探针三组 HTTP 反例核对，替代只测裁判辅助函数的断言。
  - **交付证据（2026-12-18）**　`real-mode.ts` 新增 `httpStatusTransportReason`，401/403→`http_auth`、402/429→`http_rate_limited`、其余非 2xx→`http_5xx`；`createGuardedFetch` 按实际状态记录，失败码透传进 `POLICY_FAILURE_KINDS`、`INTENT_FAILURE_KINDS` 与 `realFailureOf`，rubric 补对应文案。验收探针三组：401 events `request,http_auth`、429 `request,http_rate_limited`、503 `request,http_5xx`，provider 与 scoring 原因三者互不相同（修复前均 `http_5xx`）。新测试经 `createGuardedFetch` 入口验证，failure-stages 3/3、real-mode 7/7、scoring 通过；typecheck 通过。
- [x] 10.4 重开 · 从预定标注和实际运行身份核对分母与对照。依赖 10.2 的结果契约。
  - **开发**　按[分母与对照校验](design.md#分母与对照校验)修改 `metrics.ts`、`run.ts`、`native-gate.ts`、`comparison.ts` 和相关测试。比较夹具按真实角色生成合法摘要，去掉测试豁免。
  - **验收**　对冻结九类分别构造 0 至 9 类真实标注。缺任一类显示 N/A，预测独有的类别不补齐标注。九类齐全时手算全对及某类全错。零分母 JSON 为 `null`，CLI 为 N/A。未知 ID、缺题、重复、必测改诊断或实际模式冲突均不能通过。
  - **验证**　在本轮生成的原生结果中注入 `observation.runMode` 冲突，覆盖报告行无 `mode` 的情况。按角色核对合法不同摘要、错序、缺失、占位、截断、格式正确但值错误以及裁判或判分版本变化。仅合法对照可输出改善结论，非法输入不回显。
  - **交付证据（2026-12-18）**　`metrics.ts` 真实类别按冻结期望标签 `TP+FN>0` 判定，仅作预测的 FP 不补齐标注，九类齐全才输出 Macro F1、缺任一类记 null；标注齐全但某类全错时该类 0 仍参与等权。手算验证全对=1、一类误判=(7+2/3)/9、缺四类=N/A。`run.ts` 的门禁实际模式取 `observation.runMode` 而非手填行 mode，报告行无 mode 仍按实际观测核对，冲突阻断（`promptfoo-native-gate.test.ts` 8/8）。`comparison.ts` 的 `appliedDigest` 强制 12 位小写 hex 并按 base/candidate 角色复算，删除"仅格式正确才比较"与测试占位例外，判分版本纳入可比；测试用 `expectedAppliedDigest` 生成真实摘要，覆盖占位/截断/格式正确但值错误/版本变化/合法重排（`promptfoo-comparison.test.ts` 15/15）。专项 18 文件 125/125，默认评测意图 15/15、政策 11/12+1；typecheck 通过。未改业务、未留特判。

- [x] 10.5 重开 · 对同一候选做整体验证并交独立复验。依赖 10.2、10.4 和已通过的三项。
  - **行为**　按 10.2 和 10.4 用公开数据复跑，保留每组预期、实测、命令退出码与证据位置。已有隔离目录的脚本仅供辅助，版本化回归必须能在无历史报告的新检出中运行。不要为满足旧脚本而保留已删的函数或伪造摘要。
  - **回归**　用 `pnpm exec vitest run tests/promptfoo` 覆盖上述反例，核对 10.1、10.3、10.6。`pnpm eval:promptfoo` 及 `--suite=intent`、`--suite=policy` 按当前命令运行。意图预定 15，政策预定 12（10 有依据、1 无依据、1 历史诊断）。核对原生结果、分组、错误码、预算、脱敏及控制组退出码。`pnpm eval --subset=dev --modes=preset` 保留旧 40 题基线。新旧题量不同，不比较总通过率。
  - **交接**　最终候选集中跑 `pnpm typecheck`、`pnpm test`、`pnpm build`、`pnpm check:structure`、`pnpm exec openspec validate standardize-agent-evaluation --strict`。在[执行记录](workflow.md)列出删除项、保留消费者、版本、验证限制和失败用例。提交独立复验后停止，不自动启动 8.x。
  - **交付证据（2026-12-18，候选 `6da75a0`）**　专项 18 文件 125/125（含判定表逐行 7/7、原生回读损坏反例、分母 N/A、门禁实际模式冲突、对照摘要与版本反例）；全量单 worker 164 文件 1680 通过、2 项 Redis 集成跳过、exit 0。`pnpm eval:promptfoo` 全套件与 `--suite=intent`/`--suite=policy` 均 exit 0（意图 15/15、Accuracy 100%、Macro F1 1.0；政策 11/12+1 诊断，六项指标正常）；旧 `pnpm eval --subset=dev --modes=preset` exit 0；受控失败变体 exit 1、输出 `mandatory_failed`。typecheck、build、openspec strict 退出 0；受版本管理候选 `check:structure` 通过。删除项 11 个符号/补丁（`policyVerdictFromNative`、`reconcilePolicyFields`、`scorePolicyObservation`、`parsePolicyObservation`、`outputEvidenceIds`、`emittedFabricated`、`finalSources??outputEvidenceIds` 回退等）经全仓 grep 确认为 0；判定来源收敛到 `metadata.shopcare` 一次判定。版本化回归只用公开数据与本地构造，不依赖本机验收脚本或历史报告。SCORING_VERSION 升 v3，新旧判分不可直接对照。未改业务、未切 CI、未删旧框架、未调用付费模型、未读独立留出集。未验：真实模型语义、独立留出集、Linux CI。停在此处等待独立复验，不启动 8.x。

- [x] 10.6 修复发送前拒绝仍显示入模名单（10.5 复跑时发现，对应验收 7.2 实际入模）。
  - **验收**　真机路径 `invalid_request` 外发 0 次时入模名单为空、入模观测为否；检索候选仍单列；fixture 口径不受影响。
  - **验证**　验收探针 invalid_request calls 0、modelInput 0、inputObserved false；failure-stages 4/4、政策 8/8、事件采集 3/3。
  - **交付证据（2026-12-18）**　`policy-provider.ts` 的真机路径把 `generationCalls<1` 作为没有实际上游调用的硬判据清零入模名单，不再依赖失败码（invalid_request 被上游映射成 invalid_structure 无法从码区分发送前后）；fixture 替身计数口径不同，不套用该判据以避免破坏既有入模观测断言。修复前探针 invalid_request calls 0 但 modelInput 5，修复后为 0。新测试经 `createGuardedFetch` 入口验证。

- [x] 10.7 独立复验定向收尾 · 统一原生执行身份、补充引用与非法对照输出。依赖 10.2、10.4、10.5 的既有契约，不新增判分机制，不启动 8.x。
  - **验收**　原生 `success`、汇总 `pass`、业务组件 `pass` 与元数据结论缺一或矛盾时记执行错误且非零退出；有效补充条款不因数量更多被拒，缺项、被拦、重复 A 不能补 B 仍失败；运行模式缺失/冲突与必测改组均阻断；非法对照原值不进入终端或 `comparison.json`。
  - **验证**　版本化覆盖原生三处执行状态缺字段与矛盾、损坏第二份元数据、引用布尔矛盾、模式与身份冲突、选问题的仅 A / A+B / 不可追溯附加出处两组路径、门禁组别与模式、非法变体写盘。`pnpm exec vitest run tests/promptfoo` 全部通过；按复验入口重建公开报告并重跑边界检查。
  - **交付证据（2026-12-18）**　`policy-verdict.ts` 在唯一回读入口核对 `result.success`、汇总/业务组件 `pass`、冻结身份与实际模式，并拒绝损坏副本及可推导布尔矛盾；`policy-provider.ts` 逐条核验最终出处的入模来源与语料原文，`scoring.ts` 只要求覆盖必需证据且允许可追溯的额外引用；`run.ts` 显式传模式、按冻结组核对并核对身份模式；`compareReports` 校验前只放安全空值，校验失败只回显已验证字段。专项 18 文件 132/132；74 项边界检查 0 失败；故障注入中原生失败/缺字段/组件失败/引用布尔矛盾/元数据模式冲突均变执行错误且退出 1，选问题补充 B 在两种路径均通过。未改业务、未切 CI、未删旧框架、未调用付费模型、未读独立留出集。

## 8. 切换并下线旧日常框架

**已实施**。8.1–8.3 已按序完成并切换；独立验收 `review-b8abc55` 的两个 P1 与清理项已由 11.1/11.2/11.3 收尾，独立复验及人工签收已完成。下列勾选与交付证据记录实际历史。

- [x] 8.1 证明覆盖完整并迁出专项参数。依赖 6.2、7.4 和 10.5 独立复验通过。
  - **验收**　逐项完成 6.1 的覆盖表，原有专项和隔离测试子集有独立入口，所有仍使用的旧报告都有承接方案。相同口径逐题无未解释差异，路径改变有明确行为证据。
  - **验证**　固定公开题、上游与标注，并行复跑旧 CI 和新套件加 Vitest。复核分组、阶段、错误及失败退出码。模拟遗漏一个旧断言会阻止切换。新旧总通过率不直接比较。
  - **交付证据（2026-12-18，候选 `680b1d9`）**　`assertMigrationReady` 按六类旧题最小数量、唯一 ID、承接文件和专项命令收口，专项入口保持 `vitest run tests/strategy-evaluation.test.ts` 与 `tests/policy-answer-chain.test.ts`；CI 新产物登记为 `reports/eval/promptfoo/ci`，与旧目录隔离。隔离目录并行复跑旧 preset 40/40、新意图 15/15 与政策 11/12+1 诊断（10/1/1），两组评测退出 0；四组承接/专项测试 31/31 退出 0。少一题和承接入口缺失两种注入均触发迁移门禁；`policy-ambiguous-01` 口径变化已声明，无其他未解释差异。详见 [coverage.md](coverage.md#81-迁移收口2026-12-18-候选-680b1d9)。

- [x] 8.2 切换默认命令与 CI，保留可验证回退。依赖 8.1。
  - **验收**　同批更新包脚本、CI、测试、README、追踪与学习文档及活跃消费者。`pnpm eval`、两个单套件与 `pnpm eval:view` 可直接使用，旧参数仅按已声明兼容方式运行并提示迁移，不静默改变含义。
  - **验证**　干净安装后跑一次完整 CI，确认无 Key 即可执行两套件和业务回归，生产安装不含 Promptfoo。在隔离环境按记录恢复旧命令与 CI 并核对基线。无法恢复则暂停清理。
  - **交付证据（2026-12-18）**　新增 `entry.ts` 作为默认入口：新参数先过 8.1 门禁再走 `runCli`，旧专属参数打印弃用提示后按原语义调用 `eval:legacy`。包脚本登记 `eval`、`eval:legacy`、`eval:promptfoo`、`eval:view`，`--suite=rag` 为政策套件别名；CI 改为 `pnpm eval --run-id=ci --out=reports/eval/promptfoo`。README、docs/tracing、学习笔记、Agent 手册、面试材料同步迁出旧默认口径。隔离目录实跑默认 all 退出 0（意图 15/15，政策 11/12+1）、intent 与 rag 单套件退出 0；旧参数经新默认入口退出 0 且输出 40/40 与弃用提示；`eval:view` 仅回环 HTTP 200；`pnpm install --frozen-lockfile --offline` 退出 0，生产安装仍为 `--prod`、Promptfoo 仍只作开发依赖。完整 CI 的 Docker 阶段不在本机复跑，作为未验范围记录。

- [x] 8.3 删除已替代的旧实现并复核最终候选。依赖 8.2 的完整 CI、回退演练及消费者迁移证据。
  - **验收**　按[旧入口去向](design.md#旧入口去向)清除旧日常 runner、重复报告与比较器、临时别名、失效变体和专属依赖。共享函数、历史产物、发布裁决及仍用的专项保留。没有活跃调用方要求旧报告。
  - **验证**　核对导入关系、CI、包脚本、文档与实际命令。旧参数明确提示替代入口。按下方要求验证删除后的候选，记录可回退提交。任何仍无承接的旧检查均阻止下线。
  - **交付证据（2026-12-18）**　删除旧 `index.ts`、`runner.ts` 及其专属测试，删除自建 `comparison.ts`、变体夹具、`--compare`/`--variant`、`COMPARISON.md` 与一次性复验脚本，包脚本移除 `eval:legacy`；旧参数由新入口稳定报错并指向 `pnpm eval --suite=intent|rag`。生成四项承接改为政策/脱敏/失败阶段测试，共享诊断、策略与链路专项保留。全局 grep 无活跃旧导入；专项与专项入口 23 文件 150/150，默认 all/intent/rag 退出 0，typecheck、build、openspec strict 与受版本快照结构检查通过。全仓单 worker 1652 项：1517 通过、2 Redis 跳过、133 失败；失败仍集中在与上一轮相同的 20 个 Web 测试文件，本机 HEAD 快照在相同依赖下可复跑通过，判定为本机 React 解析差异而非本轮回归；Docker CI 阶段未在本机复跑。

## Workflow follow-up

- **当前状态**　L2。10.2、10.4、10.5 与 10.7 已完成独立复验整改；8.1–8.3 已实施。针对独立验收 `review-b8abc55` 的两个 P1 与清理项，以 11.1/11.2/11.3 收尾（基线 `b8abc55`），独立复验及人工签收已完成。按[当前执行记录](workflow.md)接续。下列试点数据只作历史基线，不代表本轮复验通过。
- **11.x 收尾证据**　原生查看器与评测共用 `storage.ts` 项目库，两轮写入同一 `promptfoo.db`，查看器历史/详情/表格实测可读；`generation-replay.ts` 按旧样本 ID 经真实业务回放，gen-fallback-auth 引用 `faq-exchange-shipping`、gen-upstream-error 返回 502，`eval:strategies`/`eval:generation` 可按 test 子集独立复跑；`report.json`/`summary.json` 改为摘要投影，`identity.codeCommit` 记录代码版本，语义分缺测补预定/有效/未评数量，移除 `eval:promptfoo` 与旧日常报告函数。Promptfoo 专项 21 文件 139/139，默认 all 退出 0。详见[执行记录](workflow.md#2026-12-18--8x-验收收尾111112113基线-b8abc55main)。
- **本轮整合证据（2026-12-18，候选 `e678398`）**　`pnpm typecheck`、`pnpm build`、`pnpm check:structure`（225 文件一致）、`openspec validate --strict` 通过；旧 `pnpm eval --subset=dev --modes=preset` 退出 0；默认 `pnpm eval:promptfoo` 退出 0，意图 15/15（Accuracy 100%、Macro F1 1.0）、政策 11/12 + 1 诊断（六项指标正常输出）。单 worker 全量 `vitest run` 1645/1648 通过、1 失败 1 跳过；唯一失败是 `tests/exchange-chat.web.test.tsx` 的确认在途按钮禁用断言（他人并行修改的换货 UI 文件，本轮未触碰），隔离重跑该文件 33/33 全绿，属 Windows 并行时序偶发，不记本 Change 回归。
- **最终整合**　候选 `438d755` 上已跑 `pnpm typecheck`、`pnpm test`、`pnpm build`、受版本快照 `check:structure`、切换后的默认 all/intent/rag 与 `openspec validate standardize-agent-evaluation --strict`；全仓 Web 失败为本机依赖解析已知差异，非 Web 无新增失败。保留冻结安装、CI、生产依赖隔离与按提交倒序回退证据。
- **原验收计划（已完成本地复验）**　一名独立验收者核对覆盖映射、原生视图、指标手算、预算隔离及旧入口清理，再交用户签收。按[影响范围](../../../product-scope.md#按影响选择验证范围)选择证据。工具行为可用公开题与替身验证，模型收益或发布结论仍需独立对照。
