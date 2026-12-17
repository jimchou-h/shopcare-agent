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

## Workflow follow-up

- **整合**　最终候选统一运行 `pnpm typecheck`、`pnpm test`、`pnpm build`、`pnpm eval --subset=dev --modes=preset --out=reports/eval/ci`、`pnpm eval:promptfoo` 和 `openspec validate standardize-agent-evaluation --strict`。重构的 `pnpm check:structure` 可用后一起运行。核对生产安装不包含 Promptfoo，复用同候选的冻结安装及 Docker 构建检查。
- **验收**　独立验收者复核上述路径，重点检查同错、缺题、错误拒答、混合模式和数据边界。浏览器仅查看本地工具对照页，拟在桌面 1280×800 筛选退化题、打开一条详情。不操作 ShopCare 顾客或坐席页面。交付目标与判分均可在本地验证，无需私有题和真实模型结论。
