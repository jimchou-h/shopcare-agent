# Tasks

按 [L2 执行记录](workflow.md)跟踪。按[协作顺序](design.md#与结构重构并行)逐项提交。所有功能均为本地评测，不更改生产路径。涉及已有行为时先记录实际父提交和可复跑基线。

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

## Workflow follow-up

- **整合**　最终候选统一运行 `pnpm typecheck`、`pnpm test`、`pnpm build`、`pnpm eval --subset=dev --modes=preset --out=reports/eval/ci`、`pnpm eval:promptfoo` 和 `openspec validate standardize-agent-evaluation --strict`。重构的 `pnpm check:structure` 可用后一起运行。核对生产安装不包含 Promptfoo，复用同候选的冻结安装及 Docker 构建检查。
- **验收**　独立验收者复核上述路径，重点检查同错、缺题、错误拒答、混合模式和数据边界。浏览器仅查看本地工具对照页，拟在桌面 1280×800 筛选退化题、打开一条详情。不操作 ShopCare 顾客或坐席页面。交付目标与判分均可在本地验证，无需私有题和真实模型结论。
