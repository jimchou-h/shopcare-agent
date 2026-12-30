# ShopCare Agent 成品路线图

更新于 2026-12-30。接续工作先看[近期专项规划](#近期专项规划)，复盘时按候选版本核对证据。下列里程碑、开发顺序和指标为建议，具体范围以各 Change 为准。完整产品边界见[产品目标与验收基线](product-scope.md)。

## 成品要能演示什么

### V1.0 可部署的完整售后演示

从同一段咨询开始。顾客问「L1 耳机续航多久」，接着问「那 Pro 呢」「它的充电线丢了还能退吗」。助手选中 L1 Pro，结合本款配件和退货条款解释条件。顾客再问「帮我看看我那笔能不能退」，系统在当前访客有权查询的订单中查找对应商品。

| 演示分支 | 可观察的结果 |
| --- | --- |
| 只有双肩包订单 | 说明未找到对应耳机订单，允许查看本人其他订单，不代选双肩包 |
| 两笔订单都含 L1 Pro | 列出可区分的本人订单，请顾客选择，绑定到具体明细。插问 L1 不改变办理对象 |
| 顾客在办理中确认缺少原装配件 | 按演示无理由退货规则说明不满足的条件，提供人工协助，不展示可提交摘要。咨询时的假设不能替代本次申报 |
| 另一笔订单在期限内且顾客确认商品符合要求 | 核对资格、显示摘要。中途可交给模拟坐席，接回后重新核验。明确确认后提交，响应丢失重试仍只产生一笔申请 |
| 顾客标记「没有解决」 | 维护者能关联脱敏 Trace，归类问题，构造可复现的回归题并对照候选结果。证据不足以还原现场时标明未知 |

V1.0 的完成依据是这些分支能在同一部署版本上演示，附有独立评测、调用成本、延迟、权限隔离及回滚证据。顾客页和坐席页承担演示，维护者先用现有追踪和评测报告。公开入口按实际部署验收。

### V2.0 知识运营和质量改进

运营人员可发布或回滚一版政策，核对索引、引用和反馈变化。维护者能区分理解、召回、精排、入模、生成和工具执行问题，按同题结果比较质量、延迟和成本。重复出现的维护操作再集中到运营页面。独立向量库先完成工程落地并独立评测；知识图谱和编排框架仍须用具体场景证明收益。

## 当前基线

| 能力 | 现有实现与证据 | 仍需区分的边界 |
| --- | --- | --- |
| 问答与知识 | [政策混合检索](specs/hybrid-policy-retrieval/spec.md)、[多诉求问答](specs/multi-intent-policy-qa/spec.md)、[商品资料与联合问答](specs/product-knowledge-qa/spec.md) | 整句问答为主。商品走 CSV 导入与 SQLite 查询，政策向量默认在进程内检索，本机可选 [Milvus](specs/policy-vector-store/spec.md) |
| 对话与人工 | [意图路由](specs/support-intent-routing/spec.md)、[多轮流程](specs/reusable-support-flows/spec.md)、[人工接待](specs/support-handoff/spec.md)、[SSE](specs/support-chat-streaming/spec.md) | 已支持办理进度和人工交接。[会话记忆](changes/archive/2026-12-17-add-conversation-memory/verification.md)已验收归档，单问 P95 超预算按本次例外记录。复杂政策条件继承另行验证 |
| 订单与写入 | [查单](specs/visitor-order-query/spec.md)、[换货](specs/visitor-exchange-request/spec.md)、[退货](specs/visitor-return-request/spec.md) | MCP 支持订单查询和已确认的退货提交。[示例会话](../src/server/demo-session/repository.ts)可领取近期双明细单和历史单。从耳机咨询可查看本人购买并选定明细。多商品已签收归档，实际部署版本按环境核对 |
| 工程保障 | [护栏](specs/conversation-guardrails/spec.md)、[评测](specs/support-evaluation-baseline/spec.md)、[追踪](specs/support-tracing/spec.md)、[缓存](changes/archive/2026-12-08-add-policy-answer-cache/proposal.md) | 固定样例、真实服务评测和线上表现分别记录。部署验收按实际镜像与环境核对 |

**最近一次策略决定**（本地提交 `ab59452`）。简化链路普通政策精排上限由 5 提至 10，回答模型仍最多接收 5 条。24 道独立多政策题中，答全且引全从 20/24 到 22/24，3 道改善、1 道退步。精排 P95 从 161 ms 到 341 ms。日常组仍为 22/24。商品联合组仍为 10/12，保留精排 5 条、成功时入模最多 3 条政策。以上为真实服务离线对照，样本有限。服务器版本单独核对。

**2026-12-23 · 上下文改写采用 B**。现状及后续复评见[交付顺序](#交付顺序)，采用边界见[产品决定](product-scope.md#决策记录)，数据与统计例外见[留出集 v2 复盘](../docs/evaluation/experiments.md#case10)。

## 近期工程计划

先明确生产链路的边界，再整理评测工具，最后把线上反馈转成可复跑的回归题。完成第 4 项后接续下方业务计划。每项单独确认，计划顺序不代表已获开发或发布授权。

| 顺序 | Change | 目标与交付依据 |
| --- | --- | --- |
| 1 | [consolidate-project-documentation](changes/archive/2026-12-21-consolidate-project-documentation/workflow.md) | 已归档。统一文档职责，清理重复与过期描述，个人材料留在本机。 |
| 2 | [simplify-production-agent-pipeline](changes/archive/2026-12-21-simplify-production-agent-pipeline/workflow.md) | 已归档。隔离历史影子实验和拆问回放，拆分核心编排职责。用相同输入证明生产 C、兼容入口与离线对照各自行为保持。 |
| 3 | [streamline-evaluation-tooling](changes/archive/2026-12-21-streamline-evaluation-tooling/workflow.md) | 已归档。统一公开题集读取、原生结果核对与报告写入，保留独立冻结分母、专用回放和私有隔离。 |
| 4 | [add-production-feedback-loop](changes/archive/2026-12-21-add-production-feedback-loop/workflow.md) | 已归档。顾客评价关联脱敏 Trace，人工复核失败原因，构造合成回归题并对照发布。明确采集范围和保留期限，已用于修复的题退出盲测。沿用原线上反馈目标，不重复立项。 |

## 交付顺序

业务第 1 项会话记忆已交付并归档。接续的检索性能专项已通过工程验收并归档。真实服务对照与隔离容器演练尚未执行，预计算暂不启用。按[项目交付约定](../AGENTS.md#验证与评测)分级，并依据[产品验收基线](product-scope.md#按影响选择验证范围)选择验证范围，在方案中一并列明范围、验证、必要的预算和工单安排。向量库工程及合成基准已归档，电商领域扩展也已签收归档；后续实施另行授权。

| 顺序 | 拟议 Change | 用户效果与实现范围 | 验收重点 |
| --- | --- | --- | --- |
| 1 | [add-conversation-memory](specs/conversation-memory/spec.md) | 同页记住最近确认的 SKU 和有依据的话题，按家族换款、纠正、清空与过期 | 维持原业务标签，不新增模型调用。验证误继承、跨页隔离和公共缓存绕过，不跨轮认定个案条件 |
| 1 后专项 | [precompute-policy-vectors](changes/archive/2026-12-17-precompute-policy-vectors/proposal.md) | 发布前计算公开政策向量，启用后每次向量检索只编码顾客问题 | 对照实际调用、精排前召回、首段和整轮耗时。验证引用与答案质量、故障降级和同版回滚 |
| 2 | [add-contextual-query-rewrite](changes/archive/2026-12-24-add-contextual-query-rewrite/proposal.md) | 已归档，默认采用 B。C 双查询等待模型改写或更大独立样本再复评。 | 非评测请求默认 B，核对原问保留、答全与引用、误继承、回退、隔离、缓存与调用预算；采用依据和小样本例外按 Change 记录，保留历史评测不改分 |
| 2 后专项 | [harden-agent-security-guardrails](changes/archive/2026-12-25-harden-agent-security-guardrails/proposal.md) | 已归档。默认在同次分类中执行安全判断，保留 B0 回滚，补强材料隔离与输出保护 | 分开核对模型检出、服务端阻断、敏感内容泄漏、正常误拒和延迟 |
| 2a | [add-chitchat-and-complaint-routing](changes/archive/2026-12-25-add-chitchat-and-complaint-routing/proposal.md) | 安全专项确定分类契约后，支持寒暄、能力介绍与投诉引导。混合表达优先解决业务 | 对照业务误分、投诉误建单、办理接续与模型调用 |
| 2b | [add-emotion-aware-response](changes/archive/2026-12-26-add-emotion-aware-response/proposal.md) | 已归档。同次分类的当轮情绪 B 为生产默认，仅调整回复措辞，情绪 A 可独立回退 | 复用真机 A/B 与盲评，验收生产装配、回退、业务等价与当轮隔离 |
| 2c | [add-vector-store](changes/archive/2026-12-26-add-vector-store/proposal.md) | 已归档。政策向量默认 Memory，本机可选 Milvus，支持 FLAT 与 HNSW | 已验证只读权限、版本发布、回滚、在途保护、故障降级与严格评测。规模收益另行评估 |
| 2d | [benchmark-vector-store](changes/archive/2026-12-27-benchmark-vector-store/proposal.md) | 已归档。用 1 万和 10 万条合成向量比较 Memory、FLAT 与 HNSW | [实测报告](changes/archive/2026-12-27-benchmark-vector-store/records/benchmark-results.md)记录召回、性能与资源取舍，生产默认继续使用 Memory |
| 3 | [expand-commerce-domain](changes/archive/2026-12-28-expand-commerce-domain/proposal.md) | 让访客拥有多笔合成订单，明细关联 SKU 和售后记录，可从咨询找到本人购买的商品 | 无匹配、一笔、多笔、历史订单、跨访客隔离。换咨询型号不换办理对象 |
| 3 后专项 | [eliminate-lint-errors-and-enforce-gate](changes/archive/2026-12-28-eliminate-lint-errors-and-enforce-gate/workflow.md#交付与归档) | 已交付归档。统一 `pnpm lint` 检查源码、测试和脚本，作为本地与 CI 门禁 | 三组零错误，检查故障阻断，保留历史警告及覆盖证据 |
| 文档专项 | [reorganize-project-documentation](changes/archive/2026-12-29-reorganize-project-documentation/verification.md#8-交付与归档) · [前轮归档](changes/archive/2026-12-28-reorganize-project-documentation/verification.md#交付与归档) | 已签收归档。首页按任务引路，文档按用途分组，根指令精简，保留旧书签 | AC1–AC14 覆盖导航、内容保全、只读引用检查和[更新日志](../CHANGELOG.md)的升级与发布归属 |
| 3a | [switch-active-after-sales-flow](changes/archive/2026-12-29-switch-active-after-sales-flow/workflow.md#交付与归档) | 已签收归档。同一明细可在退货和换货间切换，同类办理可另选本人明细，顾客确认后生效 | 已核对原进度保留、旧确认失效、跨访客拒绝、重复与并发、未决授权和人工暂停保护 |
| 4 | [expand-order-mcp-tools](changes/archive/2026-12-29-expand-order-mcp-tools/workflow.md#交付与归档) | 已交付归档。可信服务可读取获授权明细的售后状态并初筛退换货资格 | 核验归属、时限与只读快照。超时或无权限时不推断资格，提交由原流程独立复核 |
| 5 | `add-agent-tool-planning` | 为「看一下上周买的耳机还能不能退」组合只读查询 | 先有可复现的固定步骤基线，再比较工具选择、参数、调用数和任务完成率。限制步数与耗时，写操作保留明确确认 |
| 6 | `refine-business-execution` | 选定明细后继续原办理，支持插问、转人工、恢复与重试 | 核对摘要、订单明细、资格变化、重复确认与回执。复用现有 Flow，仅补实测缺口 |

每项新增能力都补充相应的多轮、工具或回归场景，执行时[按影响选择验证范围](product-scope.md#按影响选择验证范围)。多商品对比在用户有明确比较需求时单独规划。首版遇到多款指代不清先澄清。

### 近期专项规划

**第一阶段四项与本地 Embedding 部署适配均已上线并归档。** 上线版本和启用范围见[更新日志](../CHANGELOG.md#2026-12-30--本地政策检索与服务可靠性)。上表第 3 后专项至第 4 项的归档以共同父版 `0c39053` 的 `openspec/changes/archive/` 为准。

#### 第一阶段 · 核对签收与整合

| 候选 | 本地进度与证据标识 | 复盘结论 |
| --- | --- | --- |
| A · [服务熔断](changes/archive/2026-12-30-add-service-circuit-breaker/proposal.md) | 已人工签收修订版 `d58a97a6`，规格与对抗复验通过，已本地整合 | 复用 Opossum。统一连接故障归因，预算拒绝按零出站计量，冷却后只放一次探测，保留订单幂等与权限校验 |
| B · [知识入库](changes/archive/2026-12-30-add-knowledge-ingestion-pipeline/proposal.md) | 4/4 项完成，已签收并本地整合，快照 v1 摘要前缀 `7e8230ff` | 七类共 14 篇合成资料，可从命中位置回读原文。C、D 共用这份输入 |
| C · [切分对照](changes/archive/2026-12-30-benchmark-chunking-strategies/proposal.md) | 5/5 项完成，已签收并本地整合，候选清单 `c1205eeb` | 九类切法、15 个正式变体，70 题含 56 道有据题与 14 道无据或过期题。原运行保留真实语义缺测 |
| D · [本地 Embedding](changes/archive/2026-12-30-add-local-embedding/workflow.md) | 3/3 项完成，`90bfbc3f` 独立验收通过，已签收并本地整合 | 复用 BGE 中文小模型与 512 维向量，补测语义切分。[结果](changes/archive/2026-12-30-add-local-embedding/results.md)支持保留现有切法，部署容量另验 |

**切分实验怎么读。** 同一词法检索、2048 码点预算下，固定 1024 和 Token 1024 各完整覆盖 53/56，结构基线 41/56，语义切分 39/56。四组均在 14/14 道无据或过期题上返回干扰资料。覆盖率只能说明证据能否放进上下文，还需单测回答、引用和拒答。

**整合顺序。** 知识链按 B → C → D 合入共享依赖、配置、文档索引和路线图，随后整合部署适配和 A。各项签收证据见对应 Change 的流程记录。

#### 第二阶段 · 本地 Embedding 部署适配

| Change | 交付范围 | 已验证范围 |
| --- | --- | --- |
| P0 · [add-local-embedding-deployment](changes/archive/2026-12-30-add-local-embedding-deployment/proposal.md) · [5/5](changes/archive/2026-12-30-add-local-embedding-deployment/tasks.md) | 本地编码放进可选 Linux 应用镜像，挂载只读模型、校验预计算索引，保留默认镜像和订单服务 | 本地隔离验收通过 240 条向量请求和两次回滚。[目标机隔离冒烟及线上健康检查](changes/archive/2026-12-30-add-local-embedding-deployment/target-host-checklist.md#上线记录)已通过，正式质量对照待验 |

#### 第三阶段 · 看实测缺口再立项

优先复查下表的重排取舍与政策漏答。若真实任务仍卡在跨工具查找或办理接续，再回到业务第 5、6 项，先验证固定只读步骤与现有 Flow。四项均为候选。

### 由实际问题触发的后续工作

| 触发条件 | 备选工作 | 决定是否采用的证据 |
| --- | --- | --- |
| 已校准裁判与人工复核持续分歧 | 复核 [现有语义裁判](changes/archive/2026-12-20-add-llm-semantic-judge/verification.md) | 冻结评分准则并复核分歧。权限、引用 ID 和写入结果仍用确定性断言 |
| 运营需要频繁更新政策或说明书 | 在离线入库基础上另议知识管理页面与线上发布 | 核对增删改、重复导入、索引一致性、失败回滚和原文定位。商品主数据保留 CSV |
| 复杂问题反复漏掉同类条款 | `add-adaptive-policy-retrieval` | 最多补检一次，对照答全率、无依据误答、触发比例、P95 和成本 |
| 现有流程难以处理多步分支与中断 | 在工具编排试验中对照 LangGraph | 比较恢复正确性、额外调用、维护成本与现有 Flow 兼容性 |
| 需要独立监控向量服务运行状态 | `add-vector-store-observability`（Prometheus + Grafana） | 单独规划指标、仪表盘及运维边界，不阻塞向量库和基准 |
| 本地编码容量已实测，需判断重排收益和资源余量 | `benchmark-rerank-strategies` | 固定召回候选，比较云端重排、本地重排和关闭重排的引用、答全、P95、峰值内存和成本 |
| 配件兼容性或保修关系需要多跳查询 | `add-knowledge-graph-retrieval`，对照 Neo4j | 先验证关联数据和 SQL 基线，再比较关系覆盖、出处和维护成本 |
| 真实调用显示延迟、成本或可用性问题 | `optimize-model-serving` | 每次只改变一个变量，分组对照质量、首段正文与整轮 P95、每次成功任务成本和故障恢复 |
| 多政策引用的高召回回答使下一轮追问缺少唯一锚点（真机 2/8 目标轮 `invalid_anchor` 回退原问） | `add-primary-aspect-anchor`（从多政策引用中提取主咨询维度作为页级锚点） | 对照追问继承率、误继承与生成提示差异；保持单锚点保守降级作为基线。单独立项与独立留出验证，不在 `add-contextual-query-rewrite` 实现 |
| 后续引入 LLM Query Rewrite 或更大样本复评跨主题省略追问 | 复评 `add-contextual-query-rewrite` 保留的 C 双查询与原问证据保护能力 | 在冻结题集对照改写质量、原问证据保留、误继承、向量编码、延迟与成本；当前 B 为默认，A 为回退，不预先启用 C |

### 第四阶段 · 按需学习与验证

误分集中在相邻意图时，先用混淆矩阵选择语义路由、分层分类或动态召回意图做对照。条件提取反复出错且已有足够标注时，再研究实体识别、槽位填充、合成样本蒸馏和小模型微调（SFT、LoRA）。图检索与 LangGraph 沿用上表触发条件。这些方向暂不排期。

### 下一步先验收哪些对话

| 连续输入 | 期望行为 |
| --- | --- |
| 「L1 续航多久」→「那 Pro 呢」→「它的配件有哪些」 | 后两轮指向 L1 Pro，出处与型号一致 |
| 「刚才说错了，是 L1」→「它的线丢了还能退吗」 | 使用更正后的型号，区分商品事实、通用政策与个案资格 |
| 「对比 L1 和 L1 Pro」→「它能退吗」 | 若答案依赖具体型号且无法唯一指代，先确认型号 |
| 会话过期或更换访客后问「它呢」 | 不复用前一会话内容，不从公共缓存拿到其他人的上下文 |
| 办理中插问其他商品，之后继续办理 | 聊天话题可切换，已绑定的订单和确认对象不随之变更 |

首版只保留有界的会话信息。长对话摘要需先验证截断导致的信息损失；跨会话长期偏好另行明确用户授权与删除机制。开票、更多人工渠道和多 Agent 协作待业务需求确认。

## 成品验收证据

复盘时在对应 Change 的验收记录中留存日期、候选版本、基线与题集、通过数和分母、退步与缺测、采用或回退理由。路线图只回填结论和证据入口。独立验收、人工签收、整合、归档、上线分别记录。

以下数字是拟议的项目目标，尚未作为统一发布门槛。每次试验开始前冻结题集、分组、分母、评分方式和延迟预算，单独注明服务版本、预热、并发、缓存及降级情况。

| 维度 | 目标及口径 |
| --- | --- |
| 数据覆盖 | 独立题库逐步积累 300–500 个案例。按单问、多问、无依据、上下文、办理、安全分别报告样本量和通过数 |
| 问答与检索 | 有依据单问正确率 ≥95%，多政策整题答全且引全 ≥90%。Recall@5 按各题前五覆盖的目标条款占比取均值，目标 ≥95% |
| 引用与拒答 | 经核实支持对应结论的引用占比 ≥95%，无依据题中给出无根据结论的比例 ≤2%。缺失引用单独统计 |
| 多轮与办理 | 上下文理解正确率 ≥90%，业务流程达到预期终态的比例 ≥95%。冻结用例中越权写入与重复建单均为 0 |
| 延迟 | 普通政策冷请求首段正文 P95 ≤2 秒、整轮 P95 ≤4 秒。缓存命中整轮 P95 ≤200 ms。阶段事件不算正文，超时单列且计入整轮统计 |
| 运行与回滚 | 核心路径可凭 Trace ID 回查且无敏感原文。用 Docker 复现部署、回归与回滚。按[部署验收记录](changes/archive/2026-12-19-harden-public-demo-deployment/verification.md)跟进 HTTPS 入口和实际镜像核对 |

每轮报告保留语料版本、提交、模型、配置、对照结果和失败归因。公开开发题可用于修复，独立评测方保管盲题并按[维护规则](product-scope.md#如何验收成品)追加与退役。回归未通过或收益不足时记录保留原方案的理由。
