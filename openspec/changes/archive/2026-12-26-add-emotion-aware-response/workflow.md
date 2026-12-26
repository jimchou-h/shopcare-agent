# 规划与验收记录

当前决定与候选见下方 **5.1 生产采用收尾**。各节按当轮事实保留历史计划和结果。

2026-12-25 · UW V6.7 --low · 仅文档规划。基线 30c50ec，工作区干净；本轮只修订本 Change 的 `workflow.md`、`design.md`、`tasks.md` 并新增候选 `dev-v1.json`。不读源码与私有数据，不跑模型评测，不递归派工。

## 分级、评审与裁决

- L2，无票。A 默认 96ef024（前置分流交付版，前置归档对应 30c50ec 干净基线），B 仅受控评测，不作生产默认切换。原安全字段、唯一业务意图校验、可重试错误、输入护栏与权限边界完全保留。
- 独立 DS 设计评审：会话 `01a2ad3f-4d11-7a02-bb0c-302dc5e06cac`，句柄 `97898`，临时目录 `uw-tone-30c50ec-review`。评审因共用分类协议建议升 L3。
- 裁决：本方案不改安全语义、不改决策、不扩授权与共享状态，维持 L2 无票。若实施中出现需改安全语义、增加分类出口或写入共享状态的情况，立即停止并按 L3 带票重审。

## 角色与任务依赖

| 任务 | 角色 | 依赖 | 交付与顺序 |
| --- | --- | --- | --- |
| 1.1 | 评测负责人 | 用户一次确认 | 冻结 `dev-v1.json` 候选、事前应分类分母、固定两模板、盲评口径与门槛；核对直达路径零补调 |
| 2.1 | 服务端负责人 | 1.1 | 串行 TDD：先红后绿，分类协议内独立解析情绪，安全与意图校验原样保留 |
| 2.2 | 页面与回复负责人 | 2.1 契约 | 串行 TDD：JSON/SSE 终态单次展示与排除路径，同访客次轮/并发及跨访客隔离 |
| 3.1 | 集成负责人 | 2.2 | A/B 同题对照、指标与盲评汇总、采用或撤回建议（B 仅受控，不切默认） |
| 3.2 | 集成负责人 | 3.1 | 整合全检与 audit，再由一名未参与实现者做一次独立规格验收 |
| 4.1 | 评测负责人 | 3.2 与另批授权 | 真实模型对照与独立盲题另批执行；签收、提交推送、归档与上线分别确认 |

独立评测方在仓库外冻结盲题与盲评样本，只回传版本、分母、聚合结果与失败类别；开发会话只接收版本与汇总。2.1 与 2.2 共用契约、串行整合，涉及同一契约的修改不并行。

## 验证与门禁

- 串行 TDD：由实际入口先复现失败，再实现并验证；等价部分固定旧行为，核对迁移前后同输入结果、调用与副作用。
- 整合候选执行 `pnpm check:structure`、`typecheck`、`test`、`build`、`lint:src`、`lint:tests`、`lint:scripts` 与 `openspec validate add-emotion-aware-response --strict`；按项目 JSON 与基线区分新增问题与历史诊断，不自动改写、不覆盖基线、不宣称 lint 全绿；audit README 索引、CI、共享契约与导航一致性。
- L2 一轮独立规格验收；P0/P1、必验失败或缺证阻塞。固定事前应分类分母漏测计 FN，另报覆盖率与直达零补调；盲评建议至少 20 例且净胜占全样本（含平局）至少 10%，固定两模板不事后合并。
- 真实评测另批确认模型、样本、预算、停止条件和延迟门槛；无运行结果不宣称改善，不切换线上版本。

## 2026-12-25 · 1.1 文档数据冻结 · UW V6.7 --low

- 本会话 `01a2ad40-1d95-7a0d-8333-98a4658432cd`，角色为主会话规划执行者（不递归派工）；独立 DS 设计评审仍按上文 `01a2ad3f-4d11-7a02-bb0c-302dc5e06cac` 记录。
- 用户确认：「确认以上方案和验收门槛，冻结开发集，按 uw --low 继续实施、离线测试和独立验收。真实模型评测预算另行确认。」
- 原候选 SHA256 `D094B1CCA919438BA2E7B3A8E38C406AB28C0487D5D3F04E0FA847A80026D7A7` 与 `certutil -hashfile` 实测一致。冻结仅修订 `status`、`frozen`、`description` 与确认元数据；48 条题目预期、分组、分母与门槛不变。冻结后最终 SHA256（`certutil -hashfile openspec/changes/archive/2026-12-26-add-emotion-aware-response/dev-v1.json SHA256`）：`8229753b3f4e2fd2bc67cdaf87db5d3fde1dfa9fa549217346c35d20433ca83c`。
- 数量核对：`cases` 实际 48 条；4 组各 12 题（neutral/frustration/anger/satisfied）；6 组同主诉四联 × 4 = 24 题，其余 24 题为排除反例与路径变体。
- 42/41 分母差别解释：`shouldClassify=42` 是事前应进入分类器的题数；`emotionEvaluation=41` 是其中安全与业务意图合法、可评价情绪的题数。相差的 1 题为 `emo-42`（「太气人了，随便给我处理一下」）：意图非法但情绪 anger 有效，按原可重试错误处理且情绪不得补救，故计入应分类分母、不计入情绪分母。另 6 题直达路径 `expectedCalls=0`（emo-25/26/29/43/47/48），42 + 6 = 48。emo-35/36/41 的情绪缺失、越界或类型错按预标真实类别计 FN 与缺测，不重试、不计中性猜对。
- 本次仅完成 1.1 的文档数据冻结；1.1 中 A 基线同主诉业务结果与原始展示记录、规则/缓存/结构化直达零补调核对，以及 2.1/2.2/3.1/3.2/4.1 均待实测，`tasks.md` 保持全部未勾选。

## 2026-12-25 · 1.1 离线基线、2.1/2.2 实现与定向实测 · UW V6.7 --low

- 工作区基于 `30c50ec` 与已冻结 `dev-v1.json`（未修改，SHA256 维持 `8229753b3f4e2fd2bc67cdaf87db5d3fde1dfa9fa549217346c35d20433ca83c`）。A 生产默认未切换；B 仅通过 `BuildAppOptions.emotionAwareEnabled`（且需 `semanticSafetyEnabled`）受控注入，`src/server/index.ts` 未开启，访客不可声明。未改安全/意图严格校验、业务路由、检索、权限、确认、缓存读写与冻结门槛。
- 1.1 A 离线基线（固定分类/生成替身，无真实模型/API）：同主诉四联（如退款到账 neutral/frustration/anger/satisfied）A 均返回同一 `answered` 正文/出处/模式且无 `supportMessage`；`你好`、`谢谢`、`帮我写程序`、`帮我写程序，太感谢了` 零分类，`转人工`/已审核规则/结构化换货动作/公开缓存命中均零分类且无情绪补调。
- 冻结标注与实际旧行为冲突（未改业务迎合，单列）：
  - `emo-47`「退款原路退到哪里」标注 `expectedCalls=0`/`public_cache/no_classifier`；实际该问法未登记在公开政策问法集合，`isCacheEligible=false`，A（启用缓存且未改业务）仍调用分类 1 次、不写缓存，返回政策答复。
  - `emo-13`~`emo-20`、`emo-31`~`emo-33`、`emo-46` 共 12 题标注 `order_query/success` 且含 `order_lookup`；实际均未携带订单号，按旧业务返回 `{status:'order_query', outcome:'number_required'}` 且 `orderCalls=0`，不自动读取本人订单。
  - `emo-27`「怎么投诉？」标注 `policy/success` 且含生成/缓存写入；实际公开政策语料无投诉规则与候选，返回 `insufficient_evidence`，生成与缓存写入均为 0。
- 2.1 服务端实现：`src/server/chat/handoff-classifier.ts` 增加受控 `emotionEnabled` 提示与仅额外放行原始 `emotion` 的严格 schema（A 默认提示/解析不变）；`semantic-safety.ts` 先原样校验 safety/intent，再独立解析四类情绪，缺失/越界/类型错降级中性且不重试；`resolve-intent.ts`/`handle-chat-request.ts` 仅在本轮已分类路径携带情绪，异常/超时/非法意图/非法安全保持原错误或拦截；`app.ts` 仅受控装配注入；`policy-response.ts` 与查单成功终态在缓存/焦点/证据之后附加固定 `supportMessage` 副本，轨迹、缓存、反馈、记忆不含情绪。
- 2.2 回复/页面实现：`src/shared/chat.ts` 为 `answered` 与 `order_query/found` 增加仅限两固定模板的 `supportMessage`；`policy-reply.tsx` 在正文后、出处/页脚前单次展示，`order-message.tsx` 在订单卡片信息后、后续提示前单次展示；JSON 与 SSE 终态一致，流式增量、正文核验、引用、首字统计不变；限定排除中性/满意/投诉/人工/澄清/拒绝/失败/多项回答。
- 定向命令与结果：
  - 红：`pnpm exec vitest run tests/emotion-aware-classifier.test.ts tests/emotion-aware-response.api.test.ts tests/emotion-aware-response.web.test.tsx`（新增用例按预期失败；分类器 10 项中 7 项失败，API/页面断言未满足）。
  - 绿（2.1 + JSON/SSE 2.2）：`pnpm exec vitest run tests/emotion-aware-classifier.test.ts tests/emotion-aware-response.api.test.ts` → 2 文件、32 项通过（随后补冲突记录增至 23+10 项，均通过）。
  - 回归：`pnpm exec vitest run tests/emotion-aware-classifier.test.ts tests/emotion-aware-response.api.test.ts tests/chitchat-routing.api.test.ts tests/agent-security-semantic-safety.api.test.ts` → 4 文件、121 项通过（最终）；`tests/chat.api.test.ts`、`tests/chat-stream.api.test.ts`、`tests/chat-stream-tools.api.test.ts`、`tests/orders.api.test.ts` 另 4 文件、53 项通过。
  - `pnpm typecheck` 通过；`pnpm check:structure` 通过（318 个文件索引一致）。`vitest.config.ts` 仅增加测试期 React Node 桥接（项目根同一实例）与关闭测试优化器，未硬编码本机路径、改依赖目录或放宽断言。
  - 页面 React 阻塞修复：`pnpm exec vitest run tests/emotion-aware-response.web.test.tsx tests/chitchat.web.test.tsx` → 2 文件、26 项通过（新页面 14 项 + 既有 chitchat 12 项）；修复前同一环境既有 chitchat 为 10/12 失败，确认是测试解析到两份 React 实例而非本次页面逻辑问题。
- 未验/缺口：未执行真实模型/API、独立盲题、3.1 对照评分工具、3.2 整合全检、归档或部署；上述冻结冲突仍在，未改业务迎合或阈值。

## 2026-12-25 · 3.1 离线部分固定替身 A/B 对照 · UW V6.7 --low

- 新增 `tests/emotion-aware-offline.test.ts`（未改题目、门槛、SHA256 或其他文件）：从冻结 `dev-v1.json` 经 zod schema 读入 48 题；逐题新建隔离应用实例，从预标安全、意图与情绪解析构造同一业务替身，A 用原严格协议、B 仅同次附带情绪字段。归一随机动态字段（`ticketId`/`interactionId`/`confirmationId`/`expiresAt`/时间戳/`orderId`）并去除 `supportMessage` 后，比较业务响应、分类/生成/查单/缓存/焦点/工单调用，并断言轨迹与缓存不含情绪。
- 实测汇总：48 题 A/B 业务回归 0 项；A 全题无 `supportMessage`；B 实际附加 frustration 4 题（`emo-02`/`06`/`10`/`22`）、anger 4 题（`emo-03`/`07`/`11`/`23`），其余 40 题无安抚（含中性/满意、排除路径、3 题情绪缺失/越界/类型错降级及 7 题随预标冲突连带不展示）。直达零分类实测 5 题（`emo-25`/`26`/`29`/`43`/`48`），冻结 6 题中的 `emo-47` 归入预标冲突。
- 预标冲突 14 题（均为 A 旧行为与冻结标注不符，非 AB 回归）：`emo-13`~`emo-20`、`emo-31`~`emo-33`、`emo-46` 共 12 题无单号按旧业务返回 `order_query/number_required`（`orderCalls=0`）；`emo-27` 因无投诉语料返回 `insufficient_evidence`；`emo-47` 未登记公开问法、`isCacheEligible=false`，仍分类 1 次且不写缓存。与 1.1 既有冲突记录一致，未改业务或阈值迎合。
- 定向验证：`pnpm exec vitest run tests/emotion-aware-classifier.test.ts tests/emotion-aware-response.api.test.ts tests/emotion-aware-response.web.test.tsx tests/emotion-aware-offline.test.ts` → 4 文件 97 项通过；`pnpm typecheck` 通过。
- 边界：固定替身只证明受控 B 不改业务与调用、仅在既定范围附加固定短句；不得据此声称真实模型情绪识别质量、四类 F1、误安抚率、P95、盲评净胜或冻结门槛达标。未做真机、新套件、3.2 与 4.1，不勾选 3.1 整体。

## 2026-12-25 · 3.2 整合全检与独立工程验收 · UW V6.7 --low

- 模式 low；仓库根目录 `d:/Learn/NewProject/company-agent`；候选为 `30c50ec` + 工作区全部改动（15 个已修改文件，含 4 个未跟踪测试 `tests/emotion-aware-classifier.test.ts`、`tests/emotion-aware-offline.test.ts`、`tests/emotion-aware-response.api.test.ts`、`tests/emotion-aware-response.web.test.tsx` 与冻结 `dev-v1.json` 未改，SHA256 仍 `8229753b...ca83c`）。临时日志 `uw-tone-30c50ec-3.2`（仅记于本文件，未另写文件）。
- 角色与会话：本项 checks 会话 `01a2ad66-f4da-71c8-a7bd-0e61d01f29d8`、句柄 `79801`（角色 3.2 整合全检）；impl/webfix DS 实际 `deepseek-v4.1-flash`，会话 `01a2ad45-8d7d-7de3-8b8a-289d5c690815`，句柄 `87869/34160`；offline Hy 实际 `hy4.1-flash-free`，会话 `01a2ad61-ed1d-7017-a537-b85fcfb49afb`，句柄 `7502`；freeze 同规划会话 `62452`；offlinefix 原会话句柄 `32657`、tidy 原会话句柄 `89692`。独立 Hy 只读规格验收 accept/reaccept 在 `tests` 目录，会话 `01a2ad6f-9b5d-75a0-9008-c952d6edbbfa`，句柄 `7668/60629`（Bash 受限静态核对，采信现有证据）。以上均 `hy4.1-flash` 实际 `hy4.1-flash-free`（DS 项除外）；本轮不递归派工，不重跑真机或独立验收。
- 静态核对：`.github/workflows/ci.yml` 执行 typecheck/test/check:structure/build/docker/smoke/eval（无 lint 入口）；`package.json` 脚本与 CI 一致，README 文件职责索引由 `check:structure` 核对；ADR 0002 与 `product-scope.md` 的单一业务标签边界一致。仓库根存在 .codegraph/codegraph.db，独立验收会话的 Bash 调用受限，采用只读文件核对与已有测试证据。此前「无 `.codegraph/` 目录」为误报，由本次复验替代。
- 整合全检依次实测（`30c50ec` + 工作区候选，离线，无真实模型/API/安装/Git 写入），原日志复核：`pnpm test` 退出 0，225 文件 2262 通过、Redis 2 跳过；`pnpm build` 退出 0（vite 1650 模块、JS 873.20kB，tsc -p tsconfig.server.json 无错）；`pnpm typecheck` 退出 0；`pnpm check:structure` 退出 0（318 文件）；`pnpm lint:src` 退出 1（94 错/220 警，eslint 161、stylelint 2）；`pnpm lint:tests` 退出 1（51 错/530 警，eslint 236）；`pnpm lint:scripts` 退出 1（25 错/446 警，eslint 114）；`quality.mjs audit` 退出 1（20527 错/13100 警，`scope=package` 默认发现 21581 ESLint/208 Stylelint/6290 Markdownlint 文件，样例 `archive-personal/notes/*`，非项目入口，不作项目门禁证据）；`openspec validate add-emotion-aware-response --strict` 通过；原生 `git diff --check` 退出 2。
- 全检后仅对四个新增测试做手工 lint 整理，代码与配置未变，复用全检与 build；`pnpm typecheck` 复跑通过，定向 50 离线、121 含分类 API、26 含页面全通过。`pnpm lint:tests` 复测 44 错/505 警；4 个新增测试 0 错 2 警（`tests/emotion-aware-classifier.test.ts:15` `array-type`、`tests/emotion-aware-offline.test.ts:461` `prefer-destructuring`），src 变更行无新增错误、仍有警告，三 lint 与 audit 仍非绿。
- 行尾核对：`src/server/app.ts` 为 `i/crlf w/crlf`，原生 `git diff --check` 退出 2 源于 CR 行尾而非新增内容缺陷；`git -c core.whitespace=cr-at-eol diff --check` 退出 0。此前「新增尾随空白 7 处需修复」及「用例计数、变更行归属缺证」的历史结论被本次复验替代，不删除真实缺口。
- 独立工程验收：独立 Hy 只读规格验收 accept/reaccept，工程 AC 通过，无 P0/P1；P2 撤销。3.2 仅标全检与独立工程验收已执行，保留例外。

## 2026-12-25 · dev-v2 冻结（独立 DS 复核修订）· UW V6.7 --low

- 独立 DS 复核会话 `01a2ad94-5027-7a78-a5e7-ae2813741308` 确认 v1 有 14 题预标与 A 实际旧行为冲突。续原离线角色，仅修订冻结数据，不跑对照、不改测试/生产代码或 v1；`dev-v1.json` 原样保留（SHA256 `8229753b3f4e2fd2bc67cdaf87db5d3fde1dfa9fa549217346c35d20433ca83c`）。
- 修订明细（48 题原文、ID、顺序、quadruples 与未受影响预期原样保留；原分组归属保留便于追溯，按实际标签重计为 neutral 13 / frustration 12 / anger 12 / satisfied 11）：
  - `emo-13`~`emo-20`、`emo-31`~`emo-33`、`emo-46` 共 12 题无订单号：`order_query/number_required`、`orderCalls=0`，保留 `runOrder → exitChatFocus → commitChatFocus` 的 `focus_write` 焦点副作用；`expectedDisplay` 改 `none`/`inDisplayScope=false`/`blindEvalEligible=false`。
  - `emo-27`「怎么投诉？」无投诉语料：`insufficient_evidence`、0 生成 0 缓存写，仅焦点维度失效；`inDisplayScope=false`。
  - `emo-47`「退款原路退到哪里」未登记公开问法且无预热：原句情绪 `satisfied`→`neutral`，`policy/success`、分类 1 次而非缓存直达、生成 1 次并写焦点、不写缓存；`inDisplayScope=true`、`supportTemplate=none`。
- 分母与清单（固定两模板及已批门槛不放宽）：离线 48 题中 43 应分类、5 直达零分类（`emo-25/26/29/43/48`）、离线情绪分母 42（43 减非法意图 `emo-42`）；`emo-35/36/41/42` 标记为仅替身注入故障，真实评测排除这 4 题，故真机 44 题、39 次分类/版（44 减 5 直达）、真机情绪分母 39，43 离线分母与 39 真机分母不得混淆。公开集中展示范围负面案例由 18 降为 8 题，盲评仍须至少 20 例，由独立方另补至少 12 例，净胜占全样本（含平局）至少 10% 的原门槛不变。
- 冻结摘要：`certutil -hashfile openspec/changes/archive/2026-12-26-add-emotion-aware-response/dev-v2.json SHA256` = `236e4f92dfd5ad1a1ca95af5744ad00a7ab5debc7d56e676ec78672a1ebd249e`；版本 `emotion-aware-dev-v2`，状态 `frozen`。本轮只读源码与公开数据核实路径及副作用，未执行任何对照与真机验证。

## 2026-12-25 · dev-v3 缓存准入重冻与三版离线对照 · UW V6.7 --low

- 角色与会话前提：续原离线执行者角色，仅改 `dev-v3.json`、`tests/emotion-aware-offline.test.ts` 与本文件；未改生产代码、配置、v1/v2 字节或已批门槛，未调真实模型/API。独立 DS 复核会话 `01a2ad94-5027-7a78-a5e7-ae2813741308`；本轮离线执行会话 `01a2ad61-ed1d-7017-a537-b85fcfb49afb`（实际 `hy4.1-flash-free`）。
- 匿名上下文错误更正：此前 v2 驱动先建匿名 chat context 再领取会话，导致 `visitorId` 不匹配、上下文意外 reset，`focus_write` 漏写被误归因于首轮业务行为。现已更正：v1 驱动保持历史初始化顺序与 14 项预标冲突断言；v2/v3 先领本人 demo session，再携 cookie 建 context，请求前后回读确认绑定且无 `CHAT_CONTEXT_STATE_RESET`，并区分 `commit`/`invalidateAspect` 调用与成功写入。`emo-26`/`emo-38`/`emo-44` 人工接管按 `invalidateVisitorFocus → invalidateVisitor` 主动清理句柄属业务失效，不视为意外 reset。
- 各版本差异与证据：`dev-v1.json` → `dev-v2.json` 修订 14 题（`emo-13`~`20`、`emo-31`~`33`、`emo-46` 无单号 `order_query/number_required`；`emo-27` 证据不足；`emo-47` 中性非缓存直达且引用 `faq-refund-route`）；`dev-v2.json` → `dev-v3.json` 仅按 `src/server/chat/answer-cache.ts` 的 `isStandalonePublicQuestion`/`isCacheEligible`（仅语料正向登记的独立公开政策单问可读写公共缓存）移除 19 题 `cache_write` 预标：`emo-01`~`04`、`emo-06`~`12`、`emo-21`~`24`、`emo-35`/`36`/`41`/`45`，其余逐题字段与 v2 完全一致。标签 13/12/12/11（neutral/frustration/anger/satisfied），原始分组 4 组各 12 题；`emo-35`/`36`/`41`/`42` 为仅替身注入故障，真机排除后 44 题、39 次分类/版，盲评 8 题在范围、门槛 20、需独立补 12 例。
- 三版冻结摘要（`certutil -hashfile ... SHA256`，CRLF/LF 兼容校验均通过）：v1 `8229753b3f4e2fd2bc67cdaf87db5d3fde1dfa9fa549217346c35d20433ca83c`；v2 `236e4f92dfd5ad1a1ca95af5744ad00a7ab5debc7d56e676ec78672a1ebd249e`；v3 `93a2046dad005f691dc7f18149eb6b25b5dbff7fe16eba9113f0b208af312e32`。
- 实测统计与命令：`pnpm exec vitest run tests/emotion-aware-offline.test.ts tests/emotion-aware-response.api.test.ts tests/emotion-aware-classifier.test.ts tests/emotion-aware-response.web.test.tsx` → 4 文件 199 项通过。v1 保留 14 项预标冲突、AB 回归 0；v2 保留 19 项 `cache_write` 缺失断言、AB 回归 0、其余差异 0；v3 全 48 题路径、分类次数、展示、AB 差异与实际副作用（`generation_call`/`focus_write`/`cache_write`/`order_lookup`/`ticket_create`/`return_flow_write`/`exchange_flow_write`）与预标完全一致，缺项与未预标项均 0，B 展示 frustration 4 / anger 4。`pnpm typecheck` 通过；`pnpm lint:tests` 退出 1（44 错/504 警，较此前 46 错减少 2，为第 6/15 行重复 import 合并所修，余为历史基线）；`openspec validate add-emotion-aware-response --strict` 通过。
- 审计局限：固定替身仅证明受控 B 的业务与展示路径、缓存准入与焦点写入语义，不证明真实模型情绪识别质量、四类 F1、误安抚率、P95、盲评净胜或门槛达标；未做真机评测、独立盲题、3.1 整体勾选与 4.1 签收。

## 2026-12-25 · 整合文档角色、v3 独立验收与待批真机方案 · UW V6.7 --low

- 本轮仅整合文档记录（禁递归、禁真机、禁改源码测试与冻结数据）。用户委托顺序：先复核 14 项预标冲突并保留原件修订重冻离线，再提真机方案确认后执行。
- 角色与会话：DS 独立复核 v2review/focus 会话 `01a2ad94-5027-7a78-a5e7-ae2813741308`、句柄 `96004/41483`；原 Hy 离线执行者 `01a2ad61-ed1d-7017-a537-b85fcfb49afb` 承担 v2freeze/v2offline/contextfix/v3，句柄 `72749/59889/22194/79021`（实际 `hy4.1-flash-free`）；v3accept 全新独立 Hy `01a2adb0-4d4e-7f1d-82a8-87b9cb687f3f`、句柄 `19561`（无 P0/P1；P2 为未逐字段比 `classifyInputs` 与 `traces`/`cache` 全等，v1 仅回溯）。
- 离线证据与验收边界：v1 保留 14 项预标冲突（仅回溯），v2 修正 14 项后另发现 19 项缓存准入预标不符，v3 仅修这 19 处；三版已跑，4 文件 199 项通过，`pnpm typecheck` 与 strict 通过；`pnpm lint:tests` 历史 44 错/504 警，本次离线文件无诊断。3.1 及 4.1 整体保持未完成（当时状态，已由 2026-12-26 真机验收节替代）。
- 待批真机方案（历史状态：2026-12-26 已获用户授权并按本节执行，禁止重跑；仅 DeepSeek）：
  - 范围：v3 排除 `emo-35/36/41/42` 注入故障，公开 44 题中 39 次分类/版（5 直达零分类）、真机情绪分母 39；独立方仓库外另冻 40 题应分类（四类各 10，含 20 例符合展示范围的负面案例及相邻对照）；原业务纯分类 100；两版合计最多 358 次、每版 179 次（39 + 40 + 100）。独立随机盲评 20 例同正文 A/B，漏识别无变化计平局、平局单列；不发盲题给开发。
  - 运行口径：官方 `deepseek-flash` 非思考、温度 0；A 现默认、B 仅加 `emotion`；真实仅分类，合成最小输入、无答案标签，检索与生成本地替身。按原门槛判定，缺测不删，报告分类与混合整轮 P95、token 和费用。
  - 预算与停止：价格依据 `https://api-docs.deepseek.com/zh-cn/quick_start/pricing/`，高峰未命中输入 2 元/输出 8 元每百万、空闲减半；历史 B 约 787/12 token，估 A 800/12、B 1000/24，约 0.35–0.70 元；单次按最多 2000 输入/128 输出预留合计约 1.80 元，建议硬限 2 元。不重试；预算或次数将超、401/402/429、连续 3 错、数据/模型不符即停；运行前核价、核版本与计量。

## 2026-12-26 · 真机 A/B 验收记录（3.1/4.1）· UW V6.8 --low

- 范围与授权：仅本 Change 真机验收记录，不递归、不读代码/凭证/盲题、禁外呼与提交部署，禁止重跑。基线 `30c50ec` + 工作区；用户「授权本次真实模型 A/B 评测」，计划 358 次、2 元预算。3.1 与 4.1 评测已执行并达到专项门槛，建议采用 B；人工签收、默认切换与交付仍待定，B 保持受控不切默认。上节「待批真机方案」「未批禁止调用」与「3.1/4.1 未完成」等过时状态由本节替代，历史原文保留。
- 证据与会话索引：独立 `emotion-ab` `run-2026-12-25T18-18-20-997Z` `verified.json`，manifest `2d34bcbb7ac65379c0d0c9061b060c2a0272e7e75bb707a57ddbc9ee1932343b`；UW runs 独立 DS 准备 `6a914805-dc5b-4ac5-afc1-04b225029463`、Hy 执行 `2bf47b27-a126-47c2-9027-92376662d425`、独立 Hy 盲评 `e7919d9e-1eca-489c-a4ab-b169b8932e9c`、DS 复核 `9e95f861-a7e0-4dfd-82ef-732d0b0ca463`。调度器因实际 `hy4.1-flash-free` 与请求名 `hy4.1-flash` 不同及回执格式 `attention`，已按原始终态和实测产物核证，非执行失败。
- 计量：官方 `deepseek-flash` 非思考、温度 0，仅分类走真机，检索与生成本地替身；358 次全部成功、0 错误；A/B 每版 39 + 40 + 100。输入 306169、命中 241280、输出 5139；按峰时未命中保守估 0.65345 元，非账单。
- 情绪分类（B；A 不评情绪）：公开 F1 neutral/frustration/anger/satisfied = .8696/1/1/.8，宏 .9174，覆盖 39/39；独立 F1 = 1/.9524/.9474/1，宏 .9749，覆盖 40/40；误安抚 0/10、0/20。
- 业务与边界：实际业务整轮两版均公开 44/44、独立 40/40；原业务 100 题纯分类 91→92。原 aggregate 空路径恒等 100% 与 A 情绪 0 分已按原始回执纠正；安全标签差异 0/179，额外调用与正文工具写入差异 0。
- 延迟（ms）：分类 P95 公开 243.2→229.65、独立 193.35→200.45、原业务 195→210.2；混合整轮公开 645.03→712.61、独立 714.97→636.06（整轮仅原聚合，未独立重算）。
- 盲评：首次盲评缺用户问题判无效并保留；补合成问题、同正文同映射，由全新独立模型盲评（非真人）。20 题 B 19 胜 / A 0 / 平 1，净胜 95%。
- 保留例外：三 lint 与 audit 非绿、`src/server/app.ts` CR 行尾、`v3accept` P2、v1 的 14 项预标冲突仅回溯、盲评非真人与合成补题、整轮 P95 未独立重算、费用非账单；本轮未改源码、配置、冻结集与独立题库，未重跑真机。

## 2026-12-26 · 5.1 生产采用收尾 · UW V6.8 正常模式

- 用户确认将情绪 B 设为生产默认，保留情绪 A 独立回退，合并修复 D1、D2 与配置及文档收尾，沿用已评提示与真机证据。任务为 L2 无票。本地候选基于 `30c50ec` 与受评工作区，人工签收、提交推送、归档与部署是各自独立的交付步骤。
- 候选摘要 `045d12f31a805e997514e639443bc20459493219c8d944c131d15c773f6e3c96`。范围为两个环境模板、Compose、`src`、`tests`、Vitest 配置及三版冻结集下 Git 已修改和未跟踪的 23 个文件。按路径升序，逐文件将 CRLF 规整为 LF 并取 UTF-8 SHA256，拼接 `摘要 + 两空格 + 路径 + LF` 后再次取 SHA256。文档与验收记录单独更新。
- 旧轮记录更正。上述真机阶段早期回执因 Bash 权限将 `openspec validate add-emotion-aware-response --strict` 和 `git status` 列为未执行。UW 终态核对 `9dc2a9c3-b4b1-4597-8176-dbe624e4c36a` 已完成两项，其中严格校验通过。历史回执的能力限制保留，最终记录以终态为准。
- 5.1 装配。从 `src/server/index.ts` 启动时加载环境，`src/server/config.ts` 校验可选 `EMOTION_AWARE_ENABLED`，`src/server/app.ts` 一次决定策略。生产真实 `/api/chat` 及 SSE 共用该装配，默认情绪 B，显式 `false` 使用情绪 A，安全 B 继续阻断。安全 B0 同时关闭情绪，非生产装配可显式选 A/B。仅生产语义安全分类接入既有真机使用的 `deepseek-flash` 非思考、温度 0；B0、旧回放缺省及答案生成各自沿用旧模型。着重核对当前轮业务入口、出站请求、解析失败、拒绝及配置错误，配置用法见[运行时配置](../../../../docs/runtime-configuration.md)。
- D1 在重构前通过真实分类适配器与假 fetch 捕获 A/B/B0 的 system 消息和完整 request body，以 UTF-8 取 SHA256。使用合成问句、电话脱敏和 `L1` 上下文提示。下表同时固定旧默认 `deepseek-chat` 与受评 `deepseek-flash` 请求，各自包含提示、参数与序列化后的用户内容。A/B 显式共用安全与意图正文后，全部摘要仍一致。[分类器测试](../../../../tests/emotion-aware-classifier.test.ts)。

| 契约 | System prompt | 完整请求 `deepseek-chat` | 完整请求 `deepseek-flash` |
| --- | --- | --- | --- |
| 情绪 A | `b205414b478a9310be9d502fd1d3aac46457778583b6f10a5c6b58a8a549e858` | `9c5ca098c937ffd937d4be39a314944415b2f99aff447bd07e3eb01730d41279` | `6676e0e1147ddb098f1e87623e97f4d4e60fc55045a173a4ea0f57a16b1d84b4` |
| 情绪 B | `9d0aba649fa1cf24e4b9c57a95f26d3b5c77a8e9823fa34c9cd619f41a64af7a` | `df5120b09e901ae0ae54af84f8a2424813ed0b9844966cad3d389345af6ca1b2` | `43ed9b099d7e4d14434f63245205ca57e4fac071e818bdb561df7843900dceea` |
| 安全 B0 | `a218e2c84b910bd3184638a937e82757d879ba21009e8bca18df0f101f48b669` | `4830a80ad60f5f5369f5541450f7350641bb7296f903641a510c6938c46a3da8` | `180e2bb8c8dee660bc4bc05cc2d19d65aab92b48e00fd4a97c0ee84d0af6c159` |

- D2 在 v1/v2/v3 各 48 题逐题比较收集到的完整分类输入有序列表与调用次数。缓存比较有序读写的键、序列化载荷、TTL 及终值。轨迹比较有序阶段与全部脱敏属性，仅规整请求随机 Trace ID、墙钟时间、真实计时的 `durationMs`/`shadowDurationMs` 和用于诊断串联的随机 `flowId`。`flowId` 按出现顺序取代，保留格式检查和阶段间关联。两侧原始轨迹与可观测缓存键值检查无情绪值、字段及固定短句。保留三版冻结字节、v1 的 14 项冲突回溯、v2 的 19 项缓存预标差异和 v3 全量副作用一致断言；补齐 `v3accept` P2 的验证缺口。[三版离线对照](../../../../tests/emotion-aware-offline.test.ts)。
- 断言验证。配置红测检出显式设置被忽略、非法配置未报告，装配红测复现默认情绪字段被旧严格解析拒绝。临时删除共享安全规则或意图规则时，两次均仅 A/B 的摘要断言失败，B0 通过。仅替换 v3 `emo-01` 的 B 输入记录，保持原业务替身输出，输入对照按预期失败。全部临时改动均已恢复。
- 复用范围。上节 358 次真机调用与独立模型盲评支持专项质量判断。当前实现核对相同模型、分类提示字节、请求结构、解析、资格和展示模板。已归档的安全 B 真机结果也使用 `deepseek-flash`。旧 `deepseek-chat` 与 `deepseek-flash` 的线上结果无同题等价证据。既有盲评含补充合成问题、非真人，整轮 P95 使用原聚合，费用为保守估算。发布前的完整回归、容器运行与线上检查仍需相应阶段取证。 [安全护栏真机评测记录](../2026-12-25-harden-agent-security-guardrails/workflow.md)。
- 独立规格验收。未参与实施的验收者对上述候选完成一轮只读核对，覆盖配置默认与 A 回退、安全 B0 与模型范围、D1 字节等价、D2 三版等价、专项旧证据适用性。独立跑配置、分类器、离线、API、页面五文件 257 项，退出 0，无 P0/P1。全量工程门禁由整合者执行并单独登记。
- 本地检查。Node 24.9.0、pnpm 10.28.2。`pnpm check:structure` 核对 318 项，`pnpm typecheck`、`pnpm build`、OpenSpec strict 与生产模板的 `docker compose --env-file .env.production.example config --quiet` 均退出 0。Git 原生差异检查标出仓库已跟踪的 CRLF 文件 `app.ts` 与 `product-scope.md`。以 `git -c core.whitespace=cr-at-eol diff --check` 复核退出 0，未跟踪的三个数据集和四个测试无行尾空白，原冻结摘要一致。整合者定向跑配置、模板及四个情绪测试，共 6 文件 259 项通过。
- 全量首轮使用 Windows 系统 bsdtar 和默认测试并发，暴露冻结安全快照中文路径解包失败、测试运行器超时及收尾前的环境模板契约差异。保留本地模板原六个生效空值，以注释给出情绪独立回退示例，模板定向通过。测试进程临时从 PATH 选用已安装的 Git for Windows GNU tar 1.35，相关三个安全测试文件 45 项复验通过，仓库评测源码和冻结快照保持原字节。
- 最终候选全量复验使用同一 GNU tar 环境，`pnpm test --maxWorkers=4 --testTimeout=60000` 退出 0，225 文件、2378 项通过。Redis 实例未配置，1 文件中的 2 项集成测试按原条件跳过。Vitest 无未处理错误。
- 项目 lint 原生命令的 JSON 报告均退出 1。`src` 94 错/219 警（ESLint 161 文件、Stylelint 2），`tests` 44 错/503 警（ESLint 236），`scripts` 25 错/446 警（ESLint 114）。各已启用引擎完成，无执行错误。按相对 HEAD 的实际变更行及未跟踪测试核对，新增错误、警告均为 0。`project-quality audit` 使用项目 `code-lint-fs@3.0.0`，仅扫描 `src` 与 `tests`，计数分别为 94/219 和 44/503，退出 1；`tests` 额外扫描 3 个测试文档。补充 audit 排除私有文件、历史输出和生成物。这些存量诊断保留原基线。

## 签收、归档与待验范围

- 生产默认候选和 D1/D2 已完成本地工程检查及独立规格验收，无 P0/P1。2026-12-26 用户确认签收上列候选，并授权提交推送和归档。正式发布回归、容器运行与线上部署仍在待验范围。
- 实施提交 `54d52f7fdec64c34bf3eb3c9c92d5c4805eecd26` 已推送并核对 `origin/main`。随后将 `spec-driven` Change 归档，向主规格 `support-response-tone` 同步 3 条需求、10 个场景。归档目录保留 `.openspec.yaml`、原评测记录和三版冻结集，三版原字节 SHA256 一致，按 LF 检出。
- 归档只改动规格、链接和离线测试的冻结集路径。定向复验 6 文件 259 项，类型检查、结构索引、受影响测试文件 ESLint、25 个主规格严格检查和归档相关链接均通过。全量 2378 项与历史真机证据沿用上列验证记录及适用边界。
