# standardize-agent-evaluation 执行记录

## 2026-12-19 · 人工签收与归档授权

用户明确要求按最新版 uw 签收归档并提交推送。签收候选为 `d64a4e0` 上经核对的 11.2 修复，代码提交 `51104b1`，13 个交付文件与验收快照一致。37 项任务完成，沿用 L2 无票交付。签收范围为本地公开评测工具及离线迁移，保留下文 Redis、工作区结构和远端 CI 的验证边界。未调用真实模型、未读取独立留出集，未授权上线。

## 11.2 专项评测复验

**本地验收通过。** 全仓 1669 项通过，未配置 Redis 测试地址跳过 2 项集成测试。首轮的空环境变量影响了配置优先级用例，移除测试进程中的空变量后全量复跑通过。类型检查、构建、OpenSpec 严格校验通过。本轮改动的隔离快照结构检查 227 文件通过，原工作区仍有未登记的 `.miora` 文件。本地复验时未运行远端 CI。

2026-12-18，基线 `d64a4e0`，L2，沿用现有 8.1、8.3、11.2，不另拆票。目标是让维护者分清实际执行、降级和漏测，避免据此误判服务质量。两名开发者分别处理策略与链路、生成清单，另一名独立验收者核对公开 test 子集。只改评测工具、回归和说明。

- **策略与链路**　`pnpm eval:strategies` 和 `pnpm eval:chains` 复用服务端 `/api/chat`、原有评测器及实际路线记录。无向量适配器时，向量单路未执行，融合及精排实际降级到 BM25。完整精排分母为 0，命中率为 N/A。报告给出题集 v1 和语料 2026-12-02.1，Markdown 引用同目录实际生成的 JSON。
- **同题对照**　在隔离还原的 `680b1d9` 上用 `--subset=all --modes=preset --chains=legacy,rewrite,candidate --strategies=rrf-rerank` 运行旧入口。与当前两个专项按 ID 比较，18 道公开政策题各核对 1 组检索策略和 3 条历史回答链路，72 条的实际路线、状态、候选顺序、引用和通过判定一致。历史 candidate 的两条失败也一致。只验证迁移保真，不能推断精排收益。
- **生成回放**　`pnpm eval:generation` 以预选题目核对必测 ID。全组 5 条必测通过，1 条诊断单列。保持题集不变，隔离副本少返回 `gen-upstream-error` 后为 0/1，少返回 `gen-fallback-auth` 后为 3/4，均指出缺失 ID 并退出 1。对照组退出 0。
- **复验范围**　三个专项各运行 dev、test、all，9 个组合退出 0。7 个定向测试文件 45/45。独立验收发现的 Markdown 文件名问题已修复并复跑。默认公开套件意图 15/15，政策 11 通过、1 历史诊断。仅使用固定替身，未访问私有题、付费模型或线上服务。

## 2026-12-18 · 8.x 验收收尾（11.1/11.2/11.3，基线 `b8abc55`，main）

按 `review-b8abc55` 的暂缓结论修复两个 P1 与清理项，不新增架构、不改线上业务、不切 CI、不读独立留出集，保留工作区他人未提交改动。三次代码提交依次落地，规格记录随末次提交。

- **11.1 原生查看器**：新增 `storage.ts` 统一解析 Promptfoo 项目库；`run.ts` 把 `PROMPTFOO_CONFIG_DIR` 指向共用 outDir 根并对两个套件开启 `writeLatestResults`，逐题 JSON 仍按 `<runId>/<suite>` 隔离；`view.ts` 复用同一函数，默认读 `reports/eval/promptfoo`。用正式入口连续两轮写入同一 `promptfoo.db`，启动查看器实测 `/api/results`、`/api/history` 各 2 条，两轮详情与表格均 200、各 15 行、样本 ID 对齐；正对照此前已证明受控退化可定位，无需自建配对器。`tests/promptfoo-storage.test.ts` 固化共用路径、持久化开关与隔离导出。
- **11.2 旧业务断言与专项入口**：新增 `generation-replay.ts`，从公开 v1.json 按旧 ID 经真实 `/api/chat` + stub generator 回放，`GENERATION_COVERAGE` 逐项登记状态/引用/脱敏，`assertGenerationCoverage` 与 v1 标注对齐，`checkCoverage` 区分必测与诊断。gen-fallback-auth 实测 200 + fallback + 引用 `faq-exchange-shipping`，gen-upstream-error 实测 502/upstream_error。迁移门禁不再靠扫描源码关键词，改为核对承接清单与可执行 CLI；新增 `eval:strategies`、`eval:generation`（`specialized.ts`），可按 dev/test 子集独立复跑并输出版本、分组、差异。`tests/promptfoo-generation-coverage.test.ts`、`tests/promptfoo-specialized.test.ts` 证明错引/漏测实际失败。
- **11.3 重复报告与残留清理**：落盘 `report.json` 剥离逐题 `results`，改为 `resultRef` + 分组/分母/指标投影；`summary.json` 只留运行引用与各套件摘要，原生 `promptfoo-results.json` 是唯一逐题明细（内存 report 仍完整供门禁使用）。`identity` 增加 `codeCommit`，只读本地 git、失败写 `unknown`。两项可选语义分缺测段补 `planned/valid/unevaluated`，终端显示 N/A 数量。移除 `eval:promptfoo` 过渡直达脚本、`--compare/--variant` 给出指向原生历史的明确提示，删除 `report.ts` 中旧日常 `formatMarkdown`/`writeReports`，保留专项格式器。
- **验证**：Promptfoo 专项 21 文件 139/139；端到端默认 all（意图 15/15、政策 11/12+1 诊断）退出 0，落盘投影与 codeCommit、语义分 N/A 数量实测符合；两个专项 CLI 按 test 子集退出 0；typecheck 通过。全仓测试、build、openspec strict 与结构检查在提交分组后按同版本补验并记录。
- **限制**：GitHub Actions 原样 Docker、真实模型评分与独立留出集未在本机复验；本轮不把它们作为结论。

## 2026-12-18 · 8.1/8.2 正式切换（候选 `a7e4d3c`，main）

- 用户确认启动 8.x。8.1 `f2cb935` 收口覆盖映射与专项入口，8.2 `a7e4d3c` 切换默认命令与 CI；保留 main、未推送、未归档、未建票，未改线上业务。
- **8.1**：覆盖门禁移到可复用数据，六类旧题 44 题唯一映射、承接文件与两条专项 `vitest` 入口齐全；少一题或承接入口失效即抛错。隔离目录并行复跑旧 preset 40/40、新意图 15/15 与政策 11/12+1 诊断，四组承接/专项测试 31/31，均退出 0。
- **8.2**：新增 `entry.ts` 默认入口，新参数先过覆盖门禁再走 `runCli`；旧专属参数打印弃用提示并按原语义调用 `eval:legacy`。`rag` 是政策套件别名。CI 改为 `pnpm eval --run-id=ci --out=reports/eval/promptfoo`，README、tracing 与 tracked 的学习/Agent 文档同步。隔离目录实跑 all/intent/rag 均退出 0（意图 15/15、政策 11/12+1），旧参数回退 40/40 且带弃用提示；`eval:view` 回环 HTTP 200；`pnpm install --frozen-lockfile --offline` 退出 0。
- **说明**：`docs/notes/` 与 `interview-prep/` 属于未跟踪/忽略的工作区文件，未纳入提交，本轮未把其改动带入候选。完整 CI 的 Docker/Smoke 阶段未在本机复跑；生产安装仍为 `--prod`、Promptfoo 仍只作开发依赖。
- **下一步**：依赖 8.2 完整 CI 与回退证据进入 8.3，按旧入口去向删除已替代实现并复核最终候选。

## 2026-12-18 · 8.3 删除旧实现与最终候选（候选 `438d755`，main）

- 三次实现提交 `f2cb935`（8.1）、`a7e4d3c`（8.2）、`438d755`（8.3），文档记录 `d5d1bf1` 与本条。回退按倒序还原：先撤 8.3 删除，再撤 8.2 切换，最后撤 8.1 映射；旧命令与 CI 原文在各提交的父版本中可查。
- **删除**：旧日常 `index.ts`、`runner.ts` 及专属测试；自建 `comparison.ts`、变体夹具、`--compare`/`--variant`、`COMPARISON.md` 与一次性探针。包脚本移除 `eval:legacy`，旧参数由新入口以稳定原因拒绝。共享 `diagnosis.ts`、策略/回答链路专项、发布裁决与历史产物保留。生成四项承接改指政策/脱敏/失败阶段测试。
- **验证**：全局搜索无活跃旧导入；专项与专项入口 23 文件 150/150；切换后 all/intent/rag 退出 0；`pnpm typecheck`、`pnpm build`、`openspec validate --strict` 与受版本快照 `check:structure` 通过。全仓单 worker 1652 项：1517 通过、2 Redis 跳过、133 失败；失败文件与上一轮完全一致，仍为本机 React 解析差异的 20 个 Web 测试，未引入新的非 Web 失败。
- **限制**：未在本机执行 GitHub Actions 的 Docker/Smoke 阶段、真实模型与独立留出集；未归档、未推送、未改线上业务。工作区他人的 AGENTS/CONTEXT/README 单行链接、proposal/design/spec/product-scope/roadmap、未跟踪 `docs/` 与 `.miora` 等改动全部保留。等待独立验收签收。

## 2026-12-18 · 独立复验四处收尾（10.7，候选 `fa36ea7`）

按 `review-e90b90a` 的暂缓结论修复四项，未调整架构、未新增判分机制、未启动 8.x。三次代码提交依次为 `a4b844b`（原生执行/身份门禁）、`8e926ca`（可追溯补充引用）、`fa36ea7`（非法对照脱敏）。

- **修复**：`policy-verdict.ts` 的唯一回读入口同时核对 `result.success`、汇总 `pass`、业务组件 `pass` 与元数据结论，任何缺失、矛盾、损坏副本或可由 `citationVerdict` 推出的布尔矛盾都不回读；`run.ts` 由入口显式传模式并按冻结分组与身份模式核对，`native-gate.ts` 检查缺模式与改组。`policy-provider.ts` 对最终出处逐条核对实际入模名单与公开语料原文，新增 `finalSourcesTraceable` 观测；`scoring.ts` 只要求 G 全覆盖，允许可追溯的额外出处。`comparison.ts` 校验前只放安全空值，校验失败只回显已通过 schema 的安全字段。
- **版本化回归**：专项 `tests/promptfoo` 18 文件 132/132；全量结果 1689 项中非 Web 1553 通过、2 Redis 跳过，20 个 Web 测试文件 133 项在本机因 `@testing-library/react` 的 `act` 与 React 实例解析失败；相同 `node_modules` 下 HEAD 归档快照可复跑同一 Web 用例通过，确认属于本机路径/依赖解析差异，与本轮评测改动无关。Web 源码与配置相对 HEAD 无内容差异。
- **定向复验**：按报告入口重建 `study`、`single-intent`、`single-policy`、`pair` 两组报告，全部默认套件退出 0；`metadata-102` 中原生失败、缺三个执行字段、组件失败、引用布尔矛盾、元数据模式冲突和损坏第二副本均转 `execution_error` 并非零退出；`optional-102` 中选问题仅 A 与 A+B 在 fixture/real 两路径均通过；`check-boundaries` 74 项 0 失败。旧 `pnpm eval --subset=dev --modes=preset` 退出 0，受控失败变体退出 1。
- **静态检查**：`pnpm typecheck`、`pnpm build`、`openspec validate standardize-agent-evaluation --strict` 退出 0；HEAD 受版本管理快照 `check:structure` 通过。当前工作树直接运行会因他人未提交的 AGENTS/CONTEXT 链接指向未跟踪 `docs/shopcare-knowledge.md` 而失败，未改动这些文件。
- **限制**：未验证 Linux CI、真实模型语义与独立留出集；未切 CI、未删旧框架、未调用付费模型。工作区他人对 AGENTS、CONTEXT、README、proposal、design、spec、product-scope、roadmap 的未提交改动全部保留；本轮未提交 design 的单行契约补充，避免夹带其上下文改动。等待独立复验签收。

## 2026-12-18 · 任务 10.5 整体验证与独立复验交接

最终候选 `6da75a0`（10.2 `d522ff7` + 10.4 `6da75a0`，父 `21c7f8d`）。按 10.2 → 10.4 → 10.5 顺序执行完毕，停在独立复验，不启动 8.x。

- **重构与删除**：政策业务判定收敛到 `policyAssertion` 内一次 `gradePolicyObservation`，结论写入原生 `metadata.shopcare`，`policy-verdict.ts` 按 sampleId 从 componentResults 唯一回读。删除项 11 个：`policyVerdictFromNative`、`reconcilePolicyFields`、`PolicyFieldConsistency`、`NativePolicyEvidence`、`PolicyNativeVerdict`、`scorePolicyObservation`、`PolicySampleExpectation`、`parsePolicyObservation`、`outputEvidenceIds`、`emittedFabricated`、`finalSources??outputEvidenceIds` 回退；全仓 grep 均为 0。保留消费者：原生 equals、意图零调用检查、`report.json`/`--compare`/`--variant` 过渡产物、Vitest 行为回归、发布专项。SCORING_VERSION 升 v3，新旧判分不可直接对照。
- **实测**：专项 18 文件 125/125；全量单 worker 164 文件 1680 通过、2 项 Redis 跳过、exit 0。全套件/intent/policy/旧 preset 均 exit 0（意图 15/15 Accuracy 100% Macro F1 1.0；政策 11/12+1 诊断，Hit@5 100%、MRR@5 0.42、Recall@5 100%、引用 100%、误拒 0%、误答 0%）；受控失败变体 exit 1 输出 `mandatory_failed`。typecheck、build、openspec strict 退出 0；git archive 受版本候选 `check:structure` 通过。
- **验证限制**：真实模型语义、独立留出集、Linux CI 未跑（默认离线、零付费、公开合成数据）。版本化回归只用公开数据与本地构造，不依赖本机 `reports/local-verification` 脚本或历史报告。工作区他人对 AGENTS/CONTEXT/README 链接、design/proposal/spec/product-scope/roadmap 的并行改动全部保留；README 只精确暂存我的索引行。等待独立复验签收。

## 2026-12-18 · 任务 10.4 分母与对照校验（重开）

按 design「分母与对照校验」：`metrics.ts` 真实类别只看冻结期望标签 TP+FN>0，FP 不补齐标注，九类齐全才输出 Macro F1，缺任一类 N/A；`run.ts` 门禁实际模式取 `observation.runMode`（报告行无 mode 也核对），冲突阻断；`comparison.ts` 的 appliedDigest 强制 12 位小写 hex 并按角色复算，删除测试占位例外，判分版本纳入可比。测试用 `expectedAppliedDigest` 生成真实摘要，覆盖占位/截断/值错/版本变化/合法重排。专项 125/125、默认评测 15/15 与 11/12+1；未改业务、未留特判，等待独立复验。

## 2026-12-18 · 任务 10.2 一次判定的原生元数据回读（重开）

三次复验基线 `21c7f8d` 仍可复现：缺 B 引用只有 9/10，原生断言与报告结论不一致。根因是 `scoring.ts`、`policy-metrics.ts`、`run.ts` 对同一输出各判一次，解码方式不同即产生相反结论。按 design「本轮重构与删除清单」前五行，把政策业务判定收敛为 `policyAssertion` 内一次 `gradePolicyObservation`，结论写入原生 `metadata.shopcare`；新增 `policy-verdict.ts` 从 `componentResults` 按 sampleId 回读（严格 zod 校验，缺失/重复/非法/矛盾不回读）。`run.ts` 只投影回读结论，删除非空强转、二次判分、事件重算与原始输出兜底；`native-verdict.ts` 删除政策展示补丁；`policy-metrics.ts` 只按布尔计数；`SCORING_VERSION` 升 v3。判定表逐行反例 7/7、原生回读损坏反例、指标计数 6/6、专项 121/121、默认政策 11/12+1 诊断通过。未改业务，未用特判修补验收样例，等待独立复验。

## 2026-12-18 · 当前交接 · 统一政策业务判定

- **用户确认**　用户同意按一次业务判定的方案更新现有 Change，指定其他模型开发。本轮只调整文档，不修改代码、创建执行票、切换 CI 或归档。沿用 L2，由一名独立验收者复验。只用公开合成题和本地响应，真实模型与裁判继续关闭。
- **本轮状态**　[10.2、10.4、10.5](tasks.md#10-统一评测数据来源) 已按序完成并交付候选 `6da75a0`，停在独立复验。10.1、10.3、10.6 的修复及测试继续保留。8.1–8.3 仍暂缓，不自动启动。
- **复验基线**　`21c7f8d` 使用 `c7384a3` 的评测代码。旧 dev 40/40，意图 15/15，政策 11 道必测通过、1 道历史诊断待复核，专项 122/122。但把 `policy-window-01` 改为 A、B 均必需后，漏 B 或 B 被拦时引用只有 9/10，原生断言仍通过且整组退出 0。另有空或非法事件、缺 1–7 类仍给满分、只核对行模式、非法摘要放行等差异。下方早期“已交付”仅说明当时的提交与测试，不能代替当前签收。
- **设计决定**　上次只改指标层和展示，未消除两处判分。采用[重构与删除清单](design.md#本轮重构与删除清单)。本地 Promptfoo 0.120.0 两条受控样例分别模拟通过与失败，运行摘要和原生 JSON 都能从组件 `metadata.shopcare` 取得同一标记，顶层字段为空。此实验只验证传递能力，新实现仍需验证真实业务判定。
- **可复跑依据**　上轮报告位于本机 `reports/local-verification/review-21c7f8d/acceptance.md`。该目录由 Git 忽略。以任务中写明的输入、期待和版本化测试为准，不依赖本机旧脚本。实现后按任务记录新候选、验证命令、对照数字、尚存限制和独立复验结论。

<details>
<summary>重开前的三项历史交付证据（候选 c7384a3）</summary>

- **10.2 历史记录**　`policy-metrics.ts` 的引用正确率改以 `finalSources`（最终 HTTP 响应经核验出处）判定覆盖，缺字段才回退 `outputEvidenceIds`，不再用模型原始输出补全被服务端丢弃的引文；`run.ts` 汇总传入 `finalSources`。验收探针五组引用 real 得分变为 single 1、complete 1、missing 0、blocked 0（原为 1）、extra 1，与 fixture 一致。`native-verdict.ts` 新增 `reconcilePolicyFields`：原生未通过且缺输出事件时，报告的模型/事实/端到端字段不再显示全通过而降为 `not_observed`，只修展示一致性不改判分。policy-metrics 11/11、native-verdict 9/9、相关 23/23、typecheck 通过。
- **10.4 历史记录**　`metrics.ts`/`policy-metrics.ts` 的 `value` 分母为 0 记 null，Macro F1 少于两类记 null；CLI 打印 N/A。`gateRunResult` 的期望 ID、诊断 ID 改从 `frozenManifestOf` 取，行模式透传，未知样本/必测改诊断/外来模式均非零退出。`comparison.ts` 按 base/candidate 角色复算 `appliedDigest`（对真实 12 位 hex 摘要生效，匹配 run.ts 同口径），并把顶层 `judge` 配置纳入可比性。验收 check-report 12/12（修复前 4 项失败）、exit 0；新 N/A 单测 18/18；comparison 13/13、native-gate 保持；typecheck 通过。
- **10.5 历史记录**　验收探针：8 组拒答两种路径一致（混合顺序 model=failed、final=safe_refusal、正确拒答 0）、5 组引用 real 得分 single 1/complete 1/missing 0/blocked 0/extra 1、3 组 HTTP 码互不相同、invalid_request 入模 5→0；check-report 12/12 exit 0。typecheck、build、openspec strict 退出 0；受版本候选 check:structure 通过（排除他人未跟踪 miora）；专项 17 文件 122/122；默认评测意图 15/15、政策 11/12+1 诊断；旧 preset 退出 0；受控失败变体 exit 1 输出 mandatory_failed；单 worker 全量 163 文件 1677 通过、2 Redis 跳过，exit 0。未切 CI、未删旧框架、未改业务、未付费、未读留出集；8.x 暂缓。

</details>

## 2026-12-18 · 历史记录 · 10.x 统一数据来源整改提交

按 `reports/local-verification/review-ea24bcd/acceptance.md` 与用户"先统一数据来源、再算指标、暂缓 8.x"的要求，6 项按任务独立提交：`f15d77a`（10.1 事件采集同源）、`79efbe7`（10.2 引用口径与展示一致）、`50ae156`（10.3 HTTP 失败码分层）、`9c149c6`（10.4 分母 N/A 与门禁对照）、`c7384a3`（10.6 入模名单硬判据）。核心根因是 provider 只从替身内部 state 读输出事件，真实适配器路径替身未调用导致事件恒 0；改用正式 `streamPolicy` 的 onItem 采集并新增 `finalSources`。验收探针 real 路径两轮混合输出由判通过变为模型失败、五组引用（含 blocked 由 1 降 0）、三组 HTTP 码互不相同、invalid_request 入模由 5 清零；check-report 12/12。

**整体验证（候选 `c7384a3`）**：`pnpm typecheck`、`pnpm build`、`openspec validate --strict` 退出 0；受版本管理候选（git archive，排除他人未跟踪的 `完成独立表单重构任务验收.miora`）`check:structure` 通过；Promptfoo 专项 17 文件 122/122；默认 `eval:promptfoo` 退出 0（意图 15/15、Accuracy 100%、Macro F1 1.0；政策 11/12 + 1 诊断，六项指标正常）；旧 `eval --subset=dev --modes=preset` 退出 0；受控失败变体退出 1 并输出 `mandatory_failed`；单 worker 全量测试 163 文件、1677 项通过、2 项 Redis 集成跳过，退出 0。工作区他人的 AGENTS/CONTEXT/README 链接、换货流程与测试、design/proposal/spec 等并行改动全部保留。未切 CI、未删旧框架、未改业务、未调用付费模型、未读独立留出集；8.1–8.3 暂缓，等待用户独立验收。

## 2026-12-18 · 任务 10.4 分母与对照可比性边界（三次复验整改）

验收 check-report 12 项中 8 项失败，收敛为三处：分母为 0 编造数值、门禁从报告自身反推期望 ID、对照不校验应用响应摘要与裁判配置。修复：`value` 分母为 0 记 N/A、Macro F1 单类记 N/A；`gateRunResult` 从冻结清单取 ID/分组/模式并透传行模式；`comparison.ts` 按变体角色复算 appliedDigest（对真实 hex 摘要生效）并纳入 judge 配置。复算值与 ea24bcd 真实报告逐项吻合。check-report 12/12、exit 0。仅评测工具改动。

## 2026-12-18 · 任务 10.3 传输层 HTTP 失败码（三次复验整改）

9.3 只修了语义裁判辅助函数，验收指出被测请求经 `createGuardedFetch` 时 401/429/503 全被记为 `http_5xx`。按实际 HTTP 状态新增 `http_auth`/`http_rate_limited` 稳定码，透传到 provider 失败、判分原因与预算事件；测试必须走传输入口。验收探针三种状态现在互不相同。仅评测工具改动。

## 2026-12-18 · 任务 10.2 统一引用与展示口径（三次复验整改）

10.1 让输出事件两路径同源后，引用正确率仍用模型输出事件的 faqId 判定：验收探针 blocked 场景（B 引文失效、顾客只收到 A）仍得 1。改为按最终 HTTP 响应的经核验出处 `finalSources` 判定覆盖，缺字段才回退模型输出。原生断言与报告汇总共用同一事实。另修原生未通过但三层字段全显示通过的展示矛盾。修复后探针五组引用 real 得分全部符合验收：blocked 由 1 降为 0。仅评测工具改动。

## 2026-12-18 · 任务 10.1 统一事件采集入口（三次复验整改）

三次复验 `reports/local-verification/review-ea24bcd/acceptance.md`：9.x 部分修复只覆盖固定替身。模型输出取自替身内部 state，真实适配器接同一段本地 SSE 时该 state 不更新，导致先编造后拒答判通过、单条正确引用得 0。按用户要求先统一数据来源、再算指标，暂缓 8.x。

根因在 `policy-provider.ts:244`：真机/注入 fetch 时替身没被调用，`transport.state.outputEvents` 恒空。改法：包装正式 `streamPolicy` 的 `onItem` 采集实际模型输出事件（两种传输路径都经过它），新增 `finalSources` 从最终 HTTP 响应记录全部经核验出处。观测不再依赖替身内部 state。验收探针 real 路径 observed 由 0 变为与 fixture 一致，两种混合顺序判模型失败、正确拒答 0。仅评测工具改动。

## 2026-12-18 · 9.x 二次验收整改收尾（候选 f466f90）

- **提交**　9.1–9.4 依次独立提交：`457ef3c`、`d6855ff`、`fb4cbc4`、`f466f90`，main，未推送/未归档/未建票。不切 CI、不删旧框架、不改业务；他人并行改动全部保留。
- **验证**　Promptfoo 专项 113/113；typecheck、build、structure（226）、strict 通过；旧 preset 退出 0；默认评测退出 0（intent 15/15、policy 11/12+1）；受控失败 exit 1 且输出 mandatory_failed；单 worker 全量 1668 项通过、2 Redis 跳过。
- **闭环**　复验 8 项逐条修复并先红灯后绿灯：零调用/原生不翻盘、编造不计正确拒答、降级不满分、多条款按实际证据、语义失败码分层、缺测只两项、占位测试换真实函数。等待用户独立验收。

## 2026-12-18 · 任务 9.4 占位测试换真实断言（二次验收整改）

- **根因**　6.2 的承接测试用 `readFileSync` + 正则匹配源码关键词，只能证明文件存在与文字出现，不能证明行为迁移。
- **实现**　删除源码正则用例；改为对 `GUARDRAIL_SAMPLES` 的 blocked/allow 样本逐题调用 `classifyInputGuardrail` 断言原因与放行，对 `REDACTION_SAMPLES` 逐题调用 `redactPii` 断言遮盖结果。
- **验证**　回归测试 8/8，typecheck、check:structure（226 文件）通过。
- **下一步**　9.5 整改后整体验证。

## 2026-12-18 · 任务 9.3 语义失败码与缺测统计（二次验收整改）

- **根因**　`classifyJudgeFailure` 只读顶层 status，错误库把状态包在 error/response/cause 里时 401/429 被误归；`semanticUnavailableSection` 给十项全记 N/A，把已算出的八项指标误报缺测。
- **实现**　状态逐层探测（限深 3）；缺测段只列两项 optional 语义分。
- **验证**　两个反例先红灯后绿灯，门控 11/11；CLI 报告 semantic 只两项、Accuracy/Macro F1 有值；typecheck 通过。
- **下一步**　9.4 占位测试换真实行为断言。

## 2026-12-18 · 任务 9.2 政策指标判定反例（二次验收整改）

- **根因**　`policy-metrics.ts` 降级时只记缺测仍继续用候选算命中→满分；引用只看主出处无法覆盖多条款；无依据题缺"模型正确拒答"单独口径，编造被拦易被混为模型通过。
- **实现**　样本新增 degraded/outputEvidenceIds/emittedFabricated；降级跳过命中累计并计缺测；多条款按输出事件证据 ID 覆盖判定；新增 modelCorrectRefusal，编造不计入。
- **验证**　四个反例先红灯后绿灯，政策指标 10/10、判分 8/8、政策 8/8；CLI policy 11/12+1 诊断、指标正常。typecheck 通过。
- **下一步**　9.3 语义失败码与缺测统计；9.4 占位测试换真实断言。

## 2026-12-18 · 任务 9.1 原生判定优先（二次验收整改）

- **来源**　用户复验列出 8 项「评测失败却判通过」，收敛为 4 项根因整改 + 整体验证。不切 CI、不删旧框架、不改业务。
- **根因**　intent verdict 虽已取原生 success，但零调用命中正确标签仍通过；policy verdict 由 `gradePolicyObservation` 二次判分，不看原生 success，原生失败可被项目翻盘。
- **实现**　新增 `native-verdict.ts`：intent 零调用强制 `execution_error/not_called`，其余取原生；policy 原生失败一律不采纳项目通过，只用项目 verdict 归类，返回 `source:'native'`。`run.ts` 两报告接入，政策结果带 `verdictSource`。
- **验证**　原生判定测试 8/8（含零调用翻盘、原生失败翻盘、待复核保留）；两套件端到端 intent 15/15、policy 11/12+1 诊断不受影响；comparison 13/13、typecheck 通过。
- **下一步**　9.2 政策指标降级与编造判定（三项），9.3 语义失败码与缺测，9.4 占位测试换真实断言，9.5 整体验证。

## 2026-12-18 · 6.x/7.x 整合验证（候选 e678398）

- **提交**　6.1/6.2/7.1/7.2/7.3/7.4 依次独立提交：`2d8bdd3`、`4d84afb`、`2f5c9d1`、`80a46de`、`d4f04e7`、`e678398`，均在 main，未推送、未归档、未建票。工作区里他人对换货/文档/规格的并行改动全部保留。
- **验证**　typecheck、build、check:structure（225 文件）、openspec strict 通过；旧 preset 退出 0；默认 `eval:promptfoo` 退出 0（intent 15/15、policy 11/12+1 诊断，十项指标正常）。单 worker 全量测试 1645/1648 通过、1 失败 1 跳过；唯一失败为他人并行修改的 `tests/exchange-chat.web.test.tsx` 确认在途按钮断言，隔离重跑 33/33 全绿，按 Windows 并行时序偶发记录，不记本 Change 回归。
- **未验**　未跑 Linux CI、未调用付费模型、未读独立留出集；7.3 真实语义评分按设计关闭；8.x 未实施。等待用户验收与后续决定。

## 2026-12-18 · 任务 7.4 原生视图对照交付

- **交付**　新增 `native-gate.ts` 原生结果门禁：必测异常/缺题/重复/未知 ID/模式混用非零退出，诊断与语义缺测放行；`run.ts` CLI 末尾对运行结果执行门禁。
- **验证**　门禁测试 7/7；默认 all（1 诊断待复核 + 10 语义 N/A）exit 0，受控 candidate 必测失败 exit 1 并输出 `mandatory_failed`；同 run-id 对照可比且 `--compare` exit 0；查看器 `127.0.0.1:15542` HTTP 200、读到本次 base/candidate 记录，验证后停进程关端口。typecheck、check:structure（225）、openspec strict 通过。
- **边界**　受控变体单跑非零是故障注入预期，与日常门禁语义不同，已写入 COMPARISON.md。只读原生结果、不另存逐题判分、不生成发布结论；未知 ID 只报数量。
- **下一步**　8.1 证明覆盖完整并迁出专项参数（依赖 6.2 与 7.4）：逐项完成 6.1 覆盖表，专项与隔离子集独立入口，所有仍用旧报告有承接。

## 2026-12-18 · 任务 7.3 语义评分门控交付

- **交付**　新增 `semantic-judge.ts`：十项指标清单、默认关闭预检、裁判输入白名单、全运行硬预算、失败码分类；两份报告默认附十项 N/A 段与关闭原因，不接真实裁判 provider。
- **验证**　门控测试 9/9（默认关闭/有 Key 仍离线、输入白名单、预算到额、401/429/5xx/超时/中止、N/A 段、凭证不回显）；CLI intent 报告含 10 项 N/A、零裁判调用。typecheck、check:structure（224 文件）通过。
- **未验与边界**　按 design 第 85 条关闭真实语义评分：0.120 原生评分每题多次调用且默认走外部供应商，当前无裁判端点/模型/嵌入授权与脱敏传递，零付费约束下不安全。只验证门控边界，不声称实测语义质量；开启需单独授权后再补验收。
- **下一步**　7.4 用原生视图完成一次可复核对照（依赖 7.1–7.3）：同隔离目录按 ID 保存两次运行，回环查看器，摘要只读原生结果，必测题异常非零退出。

## 2026-12-18 · 任务 7.2 检索与业务指标交付

- **交付**　新增 `policy-metrics.ts`，从 `retrieval.candidates` 精排前五与冻结清单派生 Hit@5/MRR@5/Recall@5、引用正确率、误拒率、无依据误答率；`run.ts` 政策报告同次输出 `quality`，三层判分字段不变。
- **验证**　先写测试见红灯（模块缺失），实现后 6/6；手算两必需条款仅第二位命中全部吻合。CLI policy 11/12+1 诊断，六项指标正常输出（MRR 0.42 为固定替身真实排名）。typecheck、check:structure（223 文件）通过。
- **边界**　K 取精排后未裁剪名单，不拿入模列表或最终引用倒推排名；诊断组单列；缺排名/未发请求记缺测不伪造零。无付费调用、未读私有留出集。
- **下一步**　7.3 接入可选原生语义评分并验证隔离（依赖 7.2）：Answer Relevance/Faithfulness 默认关闭，裁判独立授权与预算，冷启动有 Key 仍离线，失败与预算上限可区分。

## 2026-12-18 · 任务 7.1 原生分类断言交付

- **交付**　`intent-suite.ts` 改用原生 `equals` 断言 + metadata；`run.ts` 的意图 verdict 改从原生 success 派生，新增 `metrics.ts` 派生 Accuracy/九类 Macro F1，去掉项目侧第二次逐题判分。
- **验证**　先写 metrics 测试见红灯（模块缺失），实现后 5/5 + 意图 5/5；手算不均衡标签 F1 与九类齐全值吻合。CLI 跑 intent 15/15，Accuracy 100%、Macro F1 1.0，报告含 metrics。typecheck、check:structure（222 文件）通过。
- **边界**　只改评测 suite/runner/指标与测试，未动业务分类逻辑或线上回答；失败原因仍可区分（未调用/超时/非法结构/替身未匹配）。
- **下一步**　7.2 从正式 C 实际阶段计算检索与业务指标（依赖 7.1）：Hit@5/MRR@5/Recall@5 与引用正确率、误拒率、无依据误答率，区分模型/拦截/最终回答。

## 2026-12-18 · 任务 6.2 Vitest 承接确定性回归

- **交付**　新增 `tests/promptfoo-regression-coverage.test.ts`（6/6），把 6.1 标为需承接的 32 题锁定到 6 类真实断言入口，并覆盖状态错误、保护失效、遗漏结果三类故障判据；`tests/promptfoo-denominator.test.ts` 去掉 `--out=/dev/null`，改用 `mkdtempSync(tmpdir())`。
- **验证**　先写测试见红灯（keyFactsMatched 导入来源错、parseRunArgs 未导出），修正导入后转绿；typecheck 通过；denominator 2/2 在 Windows 系统临时目录完成、工作区无污染。无凭证、无付费调用。Linux 侧由 `tmpdir()` 跨平台 API 保证，未在本机另跑 Linux。
- **边界**　只加测试与改测试输出路径，未改生产业务、评测入口参数或 CI。故障注入仍留在测试内部，日常命令无 `--fault`/`--inject` 参数。
- **下一步**　7.1 收敛 Promptfoo 原生执行与分类断言（依赖 6.1，可与 6.2 并行）：原生 tests/metadata/provider 与 equals，同次结果给出 Accuracy 与九类 Macro F1，无第二份项目逐题判分。

## 2026-12-18 · 任务 6.1 覆盖映射交付

- **级别与边界**　续跑 `unified-dev-workflow`，L2 无票，从已确认的任务 6.1 开始。父版本 `fa7d288`；只盘点与验证，不改生产业务、Prompt、检索、引用校验、线上 API 或 CI。工作区里他人对 AGENTS/CONTEXT/README/product-scope/roadmap/docs 与本 Change 1–5 的未提交改动全部保留。
- **交付**　新增 `coverage.md`（6.1 覆盖表）与机器可读 `tests/support/eval-coverage-map.ts`，`tests/promptfoo-coverage.test.ts` 8/8 锁定完整性。先写测试见红灯（support 缺失→顺序/专项参数两处失败），再补数据与文档转绿，非事后补测。
- **证据**　隔离目录复跑三命令与一份定向测试：旧 `pnpm eval --subset=dev --modes=preset` 40/40（P95 7.16ms）；意图 `pnpm eval:promptfoo --suite=intent` 15/15、调用 15；政策 11/12 + 1 诊断、调用 12；覆盖测试 8/8。环境锁定 Node `v24.9.0` / pnpm `10.28.2` / Promptfoo `0.120.0`。
- **口径**　政策 11 题同口径；`policy-ambiguous-01` 由旧失败主动改为待复核；护栏、换货、脱敏、改地址、生成共 32 题标为需 Vitest 承接（6.2 处理）。策略/链作为专项参数登记而非逐题映射。意图/政策题集独立登记，新增反例另起版本。
- **下一步**　6.2 用 Vitest 接住确定性回归：Flow、重复写入、授权、护栏误拦漏拦、脱敏、同义歧义逐项追溯，移入有效故障注入断言并覆盖 Windows/Linux 临时目录与缺题场景。

## 2026-12-18 · 任务 5.5 整体验证与收尾

- **提交**　5.1–5.4 按任务独立提交：`c0ba98c`、`cc3f0a0`、`6ee0c8e`、`079858b`，均在 main，未推送、未归档。生产业务、Prompt、检索与引用校验未改；他人未提交改动保留。
- **复现**　新增本地验收脚本 `scripts/eval/promptfoo/verify-582b994.mjs`，只读公开题、本地替身与合成故障。五个政策反例、四类传输失败、六个对照反例、冻结分母与零调用预检均符合复验通过条件；合成标记不进入报告、原因或差异清单。
- **全量验证**　typecheck、build、`pnpm check:structure`（220 文件一致）、`openspec validate ... --strict` 通过；旧命令 preset 40/40；默认 `pnpm eval:promptfoo` 意图 15/15、政策 11/12 + 1 诊断；两次受控离线对照四格正确；全部 Promptfoo 测试 56/56；全量串行测试 152 文件通过、1 跳过，1579 项通过、2 项 Redis 跳过。查看器仅监听回环，`/api/results` 只读到本次两条记录并标明 base/candidate。
- **范围**　未调用付费模型、未读独立留出集、未改线上业务。现在暂停等待用户独立验收。


## 2026-12-18 · 二次复验整改开工

- **来源**　`reports/local-verification/eval-582b994-43ed/acceptance.md` 暂缓签收：5 个 P1（判分、分母、指纹、失败阶段、脱敏）与 1 个 P2（查看器读到旧记录）。
- **范围**　仍在当前 Change 内，只改 `scripts/eval/promptfoo/` 与对应测试、本 Change 的 tasks/workflow。公共目录里他人未提交改动全部保留；不改生产业务、Prompt、检索和引用校验。
- **工具**　验收复现脚本 `recheck.mjs` 与 `audit-context.mjs` 使用本地替身与合成故障；Node 24 用 nvm 的 `v24.9.0`，shell 默认 Node 22 不用。
- **顺序**　先记设计与任务，再按 5.1→5.4 逐项实现、定向验证、独立提交；5.5 做整体验证后暂停等待独立验收。

## 2026-12-18 · 任务 5.4 交付

- **根因**　比较器校验失败仍生成差异清单，未冻结 ID 出现在比较结果；`view.ts` 未指定 `PROMPTFOO_CONFIG_DIR`，原生查看器读取默认目录里的旧记录，且 base/candidate 描述相同。
- **实现**　`comparison.ts` 校验失败即返回空差异与脱敏原因；`view.ts` 在加载 CLI 前把配置目录指向传入的历史目录；`run.ts` 在原生描述加入 `｜变体=base|candidate`；`COMPARISON.md` 同步配置目录与角色判读。
- **验证**　合成标记未进入比较结果，对照测试 13/13；两次受控运行后启动查看器，`/api/results` 只列出本次两条 15 题记录并标明 base/candidate，`127.0.0.1:15536` 监听、HTTP 200；离线边界 4/4，typecheck 通过。

## 2026-12-18 · 任务 5.3 交付

- **根因**　报告以框架实际返回题数反推分母，漏题即缩分母；identity 只有固定版本字符串，固定响应内容改变而版本不变时指纹仍相同；比较器在 schema 校验前已读取 identity 字段，缺字段抛 TypeError；顶层 mode 与 identity.mode 未交叉校验。
- **实现**　`run.ts` 以冻结清单为主表按 ID 补齐缺题为 `not_executed`，组别概要按主表统计；`identity` 写入 `fixturesDigest`/`variantsDigest`/`appliedDigest`，`manifest.ts` 提供冻结输入摘要；`comparison.ts` 先 schema 校验再判定，指纹排除会因声明变体合法变化的 `appliedDigest`，并校验两侧公用响应与变体清单摘要。
- **验证**　漏首题时意图 15 题、政策 12 题且各补 1 条未执行；缺 identity、模式矛盾、固定响应变更均稳定不可比；`tests/promptfoo-denominator.test.ts` 2/2、`tests/promptfoo-comparison.test.ts` 12/12，真实两次离线对照仍得四格，typecheck 通过。

## 2026-12-18 · 任务 5.2 交付

- **根因**　流式客户端把同一轮的多条输出记录合并成单一终态；fake+refuse 无论顺序都被最后一条拒答覆盖，模型表现被误判为正确拒答。有依据题仅拒答则被记成引用拦截。
- **实现**　`policy-fixtures.ts` 在写出 SSE 前逐条记录输出事件类型与证据 ID；`PolicyObservation.outputEvents` 进入判分；`scoring.ts` 对无依据题的伪造条款（含混合）判模型失败/引用拒绝/端到端安全拒答，对有依据题纯拒答判模型误拒/引用不适用/端到端失败，其余沿用原判据。
- **验证**　五个政策反例逐一核对原生断言与项目报告一致：`refuse` 通过，`fake`、`fakeThenRefuse`、`refuseThenFake` 模型失败且端到端安全拒答，`falseRefusal` 模型误拒。`tests/promptfoo-scoring.test.ts` 8/8，typecheck 通过。

## 2026-12-18 · 任务 5.1 交付

- **根因**　真机守卫只记预检拒绝，不分类底层 fetch 的结果；生产 `generation.answer` 在发请求前就记录准备名单，预算耗尽时仍被当成实际入模。
- **实现**　`real-mode.ts` 定义稳定失败码，预检拒绝为 `budget_exhausted`/`blocked_destination`/`model_mismatch`/`invalid_request`，底层失败按 `AbortSignal` 与响应状态分为超时、中止、HTTP 5xx、上游错误；`realFailureOf` 分套件映射；`policy-provider.ts` 对预检失败清空入模名单；`rubric.ts` 保留零调用的明确失败原因。
- **验证**　四类失败互不相同，预算耗尽 0 调用且 `modelInputObserved=false`；新增 `tests/promptfoo-failure-stages.test.ts` 2/2，相关 29/29，typecheck 通过。

## 2026-12-17 · 任务 4.6 交付与整改收尾

- **导航**　用户指定的 `COMPARISON.md`、`comparison.ts`、`comparison-variants-v1.json` 已由并行重构方登记；本轮再补登 `frozen-manifest.ts`、`scoring.ts`、`policy-trace.ts`、`offline-guard.ts`、`view.ts`，`pnpm check:structure` 220 文件一致。只暂存 README 的本 Change 索引 hunk，用户原有的知识手册链接改动留在工作区未提交。
- **最终检查**　typecheck、build、`openspec validate ... --strict`、旧 preset 40/40、默认 `pnpm eval:promptfoo`（意图 15/15、政策 11/12 + 1 诊断待复核）、两次受控离线对照（改善/退化/持续失败/持续通过四格）均通过；本地查看器仅监听 `127.0.0.1` 且返回 HTTP 200。全量 `pnpm test` 并行首跑有一次 vitest worker 超时；单 worker 串行复跑曾全绿（150 文件、1488 项、2 项 Redis 跳过），末次串行复跑触发已知 Windows 临时目录 EBUSY：148 文件通过、2 文件失败（16 项）、1 跳过；隔离重试这两个换货测试 134/134 通过，按已知环境问题如实记录，未改业务或测试规避。
- **末次修正**　最终复验时构造伪造引文发现生成阶段可提前拦截引用而没有上游计数，原判分会落入执行错误；`scoring.ts` 改为有 `generation.answer` 观测与引用拒绝原因码时仍记模型失败/端到端安全拒答，并新增回归用例。此后 typecheck 与全部 promptfoo 测试通过。
- **历史复现脚本**　`dual-fda1e0e-6e274/repro.mjs` 读取的是整改前报告，缺少新报告必需的 `identity` 指纹，按新比较器会被判不可比；这是预期行为。五项反例已改用当前版本报告在 `tests/promptfoo-comparison.test.ts` 中覆盖，历史证据文件未改写。

## 2026-12-17 · 任务 4.5 交付

- **实现入口**　`offline-guard.ts` 在框架导入前阻断非回环 fetch，真机模式只额外放行官方端点；`run.ts` 在动态导入前安装闸门并设置隔离目录与脱敏错误。`view.ts` 在导入 Promptfoo CLI 前改写 `listen` 固定回环。政策 provider 读取公开冻结样本仅在内存中计算事实命中，输出不再含回答正文与引文正文；报告保留证据 ID、布尔命中、判定与原因码。
- **验证**　`tests/promptfoo-offline.test.ts` 4/4：独立冷启动探针在框架导入前监控，框架尝试的遥测事件被闸门拦截、真正网络外发为零；注入合成标记后 provider 输出、Promptfoo 原生结果与项目报告均无泄漏；两次运行按 run ID 保留两份报告。原生查看器实测 `127.0.0.1:15534` 返回 200，PowerShell 确认仅监听回环。全部 promptfoo 测试 46/46，typecheck 通过；`COMPARISON.md` 的复跑命令与视图入口已更新。

## 2026-12-17 · 任务 4.4 交付

- **实现入口**　`frozen-manifest.ts` 同步读取公开开发集与政策分组，给出固定题量、分组和内容摘要；`run.ts` 把摘要、版本、模型配置、语料版本、模式与运行 ID 写进报告 `identity`。`comparison.ts` 以 zod 校验报告、禁止角色对调、按冻结 ID 集合检查缺题与未冻结 ID，再按 ID 对齐；执行错误/未执行转通过单列为非业务变化。
- **验证**　`tests/promptfoo-comparison.test.ts` 10/10，覆盖用户列出的五个反例及报告顺序打乱；两次真实 Promptfoo 离线运行仍得改善/退化/持续失败/持续通过四格。`COMPARISON.md` 更新分母、identity 与单列转移说明，typecheck 通过。比较不再按实际返回题数反推分母。

## 2026-12-17 · 任务 4.3 交付

- **实现入口**　`scoring.ts` 是唯一三层判分入口，复用既有 `diagnosis.ts` 与 `key-facts.ts`，不新增业务正则。被引用校验拦下的编造计模型失败、端到端 `safe_refusal`，不会因为最终拒答变成模型通过；真实模式事实文字未匹配单列 `needs_review`。`intentScoreFromProvider` 让原生断言与项目报告都按 provider 元数据的调用数判分，未调用直接执行错误。
- **验证**　`tests/promptfoo-scoring.test.ts` 新增六例覆盖表格五个场景与未调用；全部 promptfoo 测试 37/37，typecheck 通过。联合验收 `repro.mjs` 的伪造引文由 `passed` 变为失败并标安全拒答，“七日”改写由 `key_fact_missing` 变为 `needs_review`，12 题入模仍全部对齐。验收脚本的证据文件已恢复原样。

## 2026-12-17 · 任务 4.2 交付

- **实现入口**　`policy-trace.ts` 提供本地 `SupportTracer` 替身，只接收已审查的 span 属性；`policy-provider.ts` 注入 tracer，检索候选取 `retrieval.candidates`，实际入模严格取 `generation.answer` 的 `modelInputCandidateIds`，另记录生成状态、原因码、引用校验问题/诊断与最终引用决定。路由观测仍保留，但不再冒充生成入模。
- **验证**　`tests/promptfoo-policy.test.ts` 8/8，新增 12 题按序与传输替身实际请求逐题比对；联合验收的 `repro.mjs` 报告 `mismatched` 从 12 降为 0，换货期限和无依据题两条已知差异均对齐。typecheck 通过，复现脚本写回的证据文件已恢复原样。

## 2026-12-17 · 任务 4.1 交付

- **实现入口**　`run.ts` 在解析参数后即做真机预检：`--suite` 未显式给出或为 `all` 时先退出，不展开套件、不导入 Promptfoo、不构造 provider。通过后按冻结样本数校验参数/凭证/预算，只建一个预算对象和一个守卫 fetch。`real-mode.ts` 增加样本作用域，按样本 ID 记录调用数与失败原因；provider 不再用全局计数差值算单题次数，报告的调用数按逐题求和。
- **验证**　在联合验收同一份 `repro.mjs` + 本地替身下，预算 15 且省略套件从 27 次变为零调用退出；`tests/promptfoo-real-mode.test.ts` 7/7，新增并发归属、预算耗尽按样本归因两例；typecheck 通过。复现脚本写回的 `evidence.json` 已恢复原样，验收材料未被改写。

## 2026-12-17 · 联合验收整改开工

复核 `fda1e0e` 的联合验收，接受对当前 Change 的整改建议：保留已交付的 1.1–3.2 架构，只新增 4.1–4.6 修复任务。父提交 `fda1e0e`。已按用户要求先把决策写入 `design.md`，把六项任务、验收与验证写入 `tasks.md`，把新增行为场景写入 `specs/support-evaluation-baseline/spec.md`，再按顺序开发。

- **级别与边界**　L2，无票。只改评测工具与对应测试、本 Change 自有记录和 4.6 的 README 登记；业务、Prompt、检索、引用校验、线上 API 保持不变。公开开发集 + 本地传输替身，不调用付费模型、不读独立留出集。
- **验收缺陷**　真机缺省套件仍跑 27 次、并发调用归属错、遥测冷启动外发、政策 12/12 入模观测取错阶段、无答案题把服务端拦截当模型拒答、语义改写误判事实错误、意图未调用被报告翻成通过、比较器对同缺题/对调角色/缺版本/未声明变化仍判可比、敏感标记落盘、默认复跑覆盖历史报告。
- **实施顺序**　4.1 预算 → 4.2 观测 → 4.3 判分 → 4.4 可比性 → 4.5 数据边界 → 4.6 导航与整体验证。每项按文件范围独立提交，不推送、不归档、不建 Issue。工作区已有的其他未提交资料与 `.archify/`、`.trae/` 等目录全部保留，禁止 `git add .`。
- **验收安排**　完成后交用户独立验收；本轮只记录实测命令和证据，不自行签收。

## 2026-12-17 · 规划

用户要求先按 `unified-dev-workflow` 规划 Promptfoo，并判断能否和项目重构并行。当前仅起草方案，未安装依赖、修改应用或运行真实评测。草案范围和实施授权待确认。

| 决策 | 本次安排 |
| --- | --- |
| 级别 | L2。增加本地开发评测和工具依赖，保留业务语义、权限、数据范围和发布判据 |
| 跟踪 | 沿用相邻重构的无票方式，以[任务清单](tasks.md)跟踪 5 项。默认不建新分支或 GitHub 工单 |
| 依据 | [产品验收基线](../../../product-scope.md#按影响选择验证范围)、[评测规格](../../../specs/support-evaluation-baseline/spec.md)、[分流与办理约束](../../../specs/support-intent-routing/spec.md)。核对当前会话记忆与意图分流决策，不改变其归属 |
| 并行 | `ca8e9ec` 时重构 1.1 和 1.2 已提交，2.x 正在准备。按[协作表](design.md#与结构重构并行)先做公开数据和判分。依赖与导航由单一负责人分时写入，重构中的业务文件保持只读 |
| 评测 | 公开开发题与固定替身。此次验收只验证工程能力，无付费调用，不接入独立留出集。后续若改变策略或证明收益，仍按产品规则执行独立评测 |
| 验收 | 各任务定向验证，最终候选做一次整合检查和一名独立验收者复核。拟仅做[本地对比视图实测](tasks.md#workflow-follow-up)，再提交用户签收 |
| 暂不执行 | 安装与开发、远端发布、真实模型、云端分享、部署及归档 |

## 2026-12-17 · 任务 3.2 交付

- **实现入口**　`comparison.ts` 声明 `comparison-variants-v1`：四题只替换固定上游标签，不改期望、输入或判分。`run.ts` 的 `--variant` 把两次运行写入同一 `--out` 的本地 Promptfoo 历史、分别保存报告；`--compare` 只读两份 `report.json`，核对题量、ID 集合、模式、variant 与配置指纹，输出 `comparison.json` 的四类转移和守恒结果。`COMPARISON.md` 是复跑说明，含版本、分母、本地视图入口和故障注入披露。
- **验证**　Node 24.9.0：`tests/promptfoo-comparison.test.ts` 4/4；两次真实 Promptfoo 离线命令得到 `intent-policy-01=improved`、`intent-exchange-01=regressed`、`intent-clarify-01=persistent_fail`、`intent-return-01=persistent_pass`，总分同为 13/15。原生查看器以 `PROMPTFOO_CONFIG_DIR=<out>/.promptfoo pnpm exec promptfoo view <dir> -n -p 15532` 启动，回环 HTTP 200，本地 `promptfoo.db` 保存两次历史。负例覆盖缺题、重复 ID、模式混用、同 variant 与判分变化。全部 promptfoo 测试 28/28；旧 `pnpm eval --subset=dev --modes=preset` 仍 40/40；`pnpm install --frozen-lockfile --offline` 与 `openspec validate ... --strict` 通过。
- **共享文件与例外**　Promptfoo 原生视图需要 `better-sqlite3` 原生绑定，安装时该脚本默认被 pnpm 拦截；`package.json` 的 `pnpm.onlyBuiltDependencies` 只为这一项放开，未全局放开构建脚本，生产 `--prod` 安装不含 Promptfoo。确认 `package.json` 与锁文件当时无并发编辑，锁文件未变。`pnpm check:structure` 仍会因 `COMPARISON.md`、`comparison.ts`、`comparison-variants-v1.json` 未登记 README 而返回非零；按用户要求留待与重构方协调，不在本项修改 README/AGENTS/CI。受控变体是故障注入，不作为模型质量或发布依据。

## 2026-12-17 · 任务 3.1 交付

- **范围**　只改 `scripts/eval/promptfoo/real-mode.ts`、`run.ts` 与 `tests/promptfoo-real-mode.test.ts`，并同步调整 2.1/2.2 测试中 CLI 断言；未修改生产业务文件、package.json、README 或 CI。开工时重构方的 `tests/check-structure.test.ts` 等文件正在变化，期间出现的类型错误由对方修复，本项未触碰。
- **实现入口**　`real-mode.ts` 把「单套件 + 单步骤 + 显式模型 + 调用上限 + 预算确认 + 凭证」做成预检，缺任一项在任何请求前退出；`createGuardedFetch` 只访问 DeepSeek 官方端点，核对鉴权头与请求模型，计数到额立即抛稳定错误，事件只保留原因枚举。`run.ts` 默认 `all` 顺序跑两组并写 `summary.json`；真机模式把守卫注入正式分类器或正式生成客户端，报告记录模式、模型、步骤、预算事件与余项，不保存 Key。离线模式拒绝混入真机参数，未知参数（含外部裁判）一律拒绝。
- **验证**　Node 24.9.0：`tests/promptfoo-real-mode.test.ts` 5/5。预检覆盖缺套件、缺模型、预算不足、未确认、缺 Key 与步骤错配；守卫验证官方端点、模型错配、到额停止与事件脱敏；用 `sk-synthetic-marker-do-not-leak` 跑完整真机意图套件（15 次本地替身外发），报告与结果文件均不含该标记。默认离线模式即使环境存在模拟凭证也不外发。`pnpm eval:promptfoo --out=<临时目录>` 实测 intent 15/15、policy 11/12（诊断题 needs_review）。全部 promptfoo 测试 24/24 通过，未发起真实付费请求。

## 2026-12-17 · 任务 2.2 交付

- **并行核对**　开工时重构九项任务已全部勾选，最近提交 `19ebcbd` 为其验收记录，正在修复验收问题；政策模块路径与接口稳定。本项只新增 `scripts/eval/promptfoo/` 政策相关文件与对应测试，改动 `run.ts` 的套件分发；未碰生产业务文件、package.json、README、AGENTS.md 或 CI。
- **父版本与基线**　开工 HEAD `19ebcbd`。沿用 1.1 冻结的 v1 开发集与分组，固定响应与公开问题摘要一一对应，答案与引文取自公开语料；没有为正确条款人工加分，也不读独立留出集。既有 `eval-diagnosis`、`policy-vector-runtime`、`policy-answer-chain` 先跑 37/37 通过，实现后同条件复跑仍 37/37。
- **实现入口**　`policy-fixtures.ts`（匹配公开问题摘要 + 核对真实流式请求结构，未匹配即失败）、`policy-retrieval.ts`（固定编码与词面精排）、`policy-provider.ts`（每题独立内存应用、正式流式客户端、逐题观测）、`policy-suite.ts` 与 `run.ts` 的政策分支。报告按样本列出候选顺序、实际入模顺序、生成调用数、最终状态/出处与引文可定位性，诊断组标 `needs_review` 不进计分。
- **验证**　Node 24.9.0：`pnpm exec vitest run tests/promptfoo-policy.test.ts` 7/7；`pnpm eval:promptfoo --suite=policy --out=<临时目录>` 12 题，10 条有依据与 1 条无依据均通过，1 条历史诊断待复核。外部 `fetch` 间谍零调用；无凭证与模拟凭证逐题一致；错引、目标未入模、无依据误答判据、生成超时与替身未匹配均可区分。测试期间发现正式链路的候选保护会保持目标入模，故将「目标未入模/无依据误答」反例固定在共用判据层；超时被站内路由转为 HTTP 502，provider 按传输层记录单列为 `generation_timeout`。
- **已知集成项**　新增政策文件尚未登记到 README 文件职责索引，`check:structure` 会返回非零；按用户要求与重构方协调后再更新共享文件。3.1/3.2 与最终全量检查、独立验收仍未执行。

## 2026-12-17 · 任务 2.1 交付

- **并行与依赖窗口**　1.1 提交 `f3ba145` 后开工。重构方在 `922ce14`–`99c361e` 完成 5.1/6.1，把 `check:structure` 写入 `package.json` 与 CI；本项安装前核对两文件无他人未提交改动。首次尝试 `promptfoo@0.126.0` 会重解析生产 `@langfuse/otel` 的 OTel peer，已回退并改锁 `0.120.0`（engines `>=20`）；最终 `package.json` diff 只有 `eval:promptfoo` 脚本与该 devDependency，`check:structure` 原样保留。锁文件只有新增依赖及 vite/vitest 的 peer 后缀变化，生产依赖版本未变；Dockerfile 运行层仍 `--prod --frozen-lockfile`，不含 Promptfoo。
- **实现入口**　`scripts/eval/promptfoo/intent-fixtures.ts`、`intent-provider.ts`、`intent-suite.ts`、`run.ts` 与 `dataset/intent-fixtures-v1.json`。先以一题跑通再扩到 15 题。固定响应按分类器真实请求里的公开输入匹配，并核对方法、目的地、鉴权头、JSON 响应格式与消息结构；未匹配即失败，不复制线上 System Prompt，不读取订单或坐席接口。
- **验证**　Node 24.9.0 / pnpm 10.28.2：`pnpm typecheck` 通过，`pnpm exec vitest run tests/promptfoo-intent.test.ts` 5/5 通过，`pnpm eval:promptfoo --suite=intent --out=<临时目录>` 15/15 通过且每题一次调用；`pnpm install --frozen-lockfile --offline` 通过。`tests/promptfoo-intent.test.ts` 覆盖一题切片、全量、无凭证/模拟凭证、CLI 预调用拒绝，以及错标签、未调用、非法结构、超时、替身未匹配的五类反例；外部 `fetch` 间谍零调用，结果写入本地 `reports` 风格目录，无缓存目录。诊断期间发现并修复两处问题：测试直接导入 Promptfoo 时需先关闭遥测（CLI 已在动态导入前设置），固定响应延迟需遵守 AbortSignal 才能触发超时分支。
- **已知集成项**　`pnpm check:structure` 当前会因 2.1 新增五个文件未登记而返回非零；按用户要求，README/导航/CI 共享文件的整合留到后续任务，本项不改这些文件。全量测试、构建、浏览器对比与独立验收按任务约定在整个 Change 完成后统一执行，本项不声称已覆盖。

## 2026-12-17 · 任务 1.1 交付

- **并行核对**　开工时重构已完成 1.1–2.2，随后在其提交 `7f1dab5`、`f18401c`、`53d3d22` 完成 3.1–4.1，当前停在 5.1；分类器 `src/server/chat/handoff-classifier.ts` 路径与导出未变。本项只在 `scripts/eval/promptfoo/` 与对应测试新增文件，`tasks.md`/`workflow.md` 是本 Change 自有记录；未碰 `README.md`、`AGENTS.md`、CI 或重构中的业务文件。
- **父版本与基线**　本项开始前 HEAD `d8445e1`，交付时 HEAD `53d3d22`（他人 3.1–4.1 提交）。`pnpm eval --subset=dev --modes=preset` 两次隔离输出均为 preset 40 题、40/40 通过、Hit@1 分母 10、无答案分母 2；按样本 ID 比较通过状态、失败类别与结果字段一致，忽略每次变化的 Trace ID 与耗时。
- **交付**　意图开发集 `intent-dev-v1`（15 题，九类 core 各一题，六题近邻覆盖政策插问、明确/否定转人工、商品指代与多诉求），政策分组 `policy-groups-v1` 冻结 v1 的 12 道开发题为 10 有依据、1 无依据、1 历史诊断。输入白名单 `toIntentModelInput` 只发问题、流程状态、会话标记与已核实上下文提示；期望标签仅在断言侧。判分区分通过、错标签、未调用、非法结构、超时、替身未匹配、待复核与未执行，并给出守恒汇总。
- **验证**　Node 24.9.0 / pnpm 10.28.2 下 `pnpm typecheck` 通过，`pnpm exec vitest run tests/promptfoo-dataset.test.ts` 7/7 通过，`openspec validate standardize-agent-evaluation --strict` 通过。负例覆盖重复 ID、未知组、未知标签、非开发子集与引用测试题；改一条期望后交给分类器的输入逐字不变。

## 开工前一次确认

确认[提案](proposal.md)、[规格](specs/support-evaluation-baseline/spec.md)、[设计](design.md)和任务 1.1 至 3.2，以及本地对比视图检查。若同一工作区无人可协调依赖写入，先完成 1.1，余项等待可用窗口。开发时按实际父版本记录影响范围、逐题基线、工具版本和验证证据。仅当范围或风险发生实质变化时补确认。
