# ShopCare Agent

一个可以同时扮演顾客和客服的中文电商售后 AI 助手。顾客在聊天页问政策、查订单、办退换货。需要人工时，你可以在另一个标签页接单、回复，结单后让 AI 继续接待。

项目使用合成订单。领取后可查询默认订单。启用商品意图分类后，可从商品咨询找到本人近期和历史购买记录。政策回答附带可查看的条款出处，提交售后申请前需要顾客确认。

## 本地快速运行

准备好 **Node.js 24** 和 **pnpm 10**。首次体验无需 API Key、Docker 或 Redis。

> **升级提醒**　未指定模式且本机已有 DeepSeek Key，`pnpm dev` 会自动启用真实模型，提问可能产生费用。只想用预置回答时，请先[指定预置模式](docs/guides/development.md#开发模式热更新)。

```sh
git clone https://github.com/jimchou-h/shopcare-agent.git
cd shopcare-agent
pnpm install
pnpm dev
```

打开 [顾客聊天页](http://127.0.0.1:5173/)。`pnpm dev` 会同时启动页面、后端和订单工具服务。下次在项目目录运行 `pnpm dev` 即可，按 `Ctrl+C` 停止。

## 试试这三个场景

| 你想体验 | 怎么操作 | 能看到什么 |
| --- | --- | --- |
| 政策问答 | 发送「换货期限是多久？」 | 助手回答「签收之日起 7 天内」，展开「政策依据」可核对原文 |
| 订单售后 | 点「领取示例订单」→「查询示例订单」→「查询」，再发「我想换货」 | 按提示选择原因和商品状态，核对订单明细并确认提交后拿到申请编号 |
| 人工接待 | 领取订单后发「转人工」，在同一浏览器打开[模拟坐席页](http://127.0.0.1:5173/agent)并接单 | 两个标签页可以互发消息。坐席结束交接后，顾客可继续与 AI 对话 |

## 用 DeepSeek 体验流式回答

停止服务，在项目根目录的 `.env` 填写下面一项，再运行 `pnpm dev`。已有文件直接编辑，无需覆盖。密钥只放在服务端，勿提交到 Git。

```dotenv
DEEPSEEK_API_KEY=替换为你的密钥
```

启动时看终端的问答模式。没有 Key 时为 `preset`，填写后为 `deepseek`。如果以前手动设置过 `CHAT_MODE`，请先[清除覆盖](docs/guides/development.md#开发模式热更新)。

发送「退款发起后多久到账？」观察流式回复和政策出处。只配 DeepSeek 就能生成回答。要同时体验向量召回和重排，可再配置 [`SILICONFLOW_API_KEY`](.env.example)。

领取示例订单后，询问「L1 的续航多久？」并点击「查看我买过的这款」。可按单号和签收日期区分两次购买，选中近期记录后继续办理退换货。

## 继续了解

| 我想做什么 | 从这里开始 |
| --- | --- |
| 体验售后 | [用预置回答启动](docs/guides/development.md#开发模式热更新) · [试试三个售后场景](#试试这三个场景) |
| 开发与测试 | [运行类型检查、测试和构建](docs/guides/development.md#检查) · [跟读一次请求](docs/guides/development.md#业务阅读路径) · [运行配置](docs/guides/configuration.md) |
| 部署与排障 | [Docker 部署](docs/guides/operations.md#docker-部署) · [HTTPS 回复整段出现时检查代理缓冲](docs/guides/operations.md#开放-https-入口) · [按 Trace ID 查一轮请求](docs/guides/troubleshooting.md#本地按-trace-id-回读) · [复核未解决反馈](docs/guides/operations.md#未解决反馈) |
| 理解架构与案例 | [项目架构](ARCHITECTURE.md) · [前后端工程速查](docs/guides/engineering-reference.md) · [Agent 设计与流程图](docs/agent-design/README.md) · [历史实验与反例](docs/evaluation/experiments.md) |
| 运行评测 | [跑离线快速集并查看报告](docs/evaluation/evaluation.md#客服评测基线) · [售后任务如何计量](docs/evaluation/task-baseline.md#结果怎么看) · [复算向量库基准](docs/evaluation/vector-benchmark.md#按运行目录复算报告) |
| 维护向量服务 | [本地中文 Embedding](docs/guides/local-embedding.md) · [排查 Milvus 在线降级](docs/architecture/vector-store.md#在线绑定降级与恢复) · [回滚预计算制品](docs/architecture/policy-vectors.md#6-回滚) |
| 查看升级与交付记录 | [更新日志与升级注意事项](CHANGELOG.md) · [活动变更](openspec/changes/) · [变更归档](openspec/changes/archive/) |
| 查产品规则与计划 | [产品与验收基线](openspec/product-scope.md) · [生效规格](openspec/specs/) · [路线图](openspec/roadmap.md) |

整合检查使用 `pnpm lint`。维护链接与索引时运行 `pnpm check:docs` 和 `pnpm check:structure`，见[检查说明](docs/guides/development.md#检查)。

[离线知识快照](docs/guides/knowledge-ingestion.md)提供七类合成资料的导入、原文定位和版本回读。用[离线切分基准](docs/guides/chunking-benchmark.md)检查同篇文档的切口和检索证据。

## 文件职责索引

<details>
<summary>按目录查看源码、脚本和配置文件的用途</summary>

<!-- structure:begin -->
<details>
<summary>根目录 · 配置与入口</summary>

| 文件 | 职责 |
| --- | --- |
| [AGENTS.md](AGENTS.md) | 项目导航、代码边界、验证要求与文档维护约定 |
| [ARCHITECTURE.md](ARCHITECTURE.md) | 架构原则、模块职责、依赖方向与跨模块不变量 |
| [CHANGELOG.md](CHANGELOG.md) | 重要功能变化、升级提醒与发布记录 |
| [CONTEXT.md](CONTEXT.md) | 领域术语表：顾客咨询、咨询焦点与办理对象的口径 |
| [Dockerfile](Dockerfile) | 应用镜像构建步骤与运行入口 |
| [Dockerfile.local-embedding](Dockerfile.local-embedding) | Linux amd64 本地编码应用镜像 |
| [Dockerfile.local-embedding.dockerignore](Dockerfile.local-embedding.dockerignore) | 本地编码镜像的构建上下文白名单 |
| [docker-compose.yml](docker-compose.yml) | app、orders-mcp 与可选 redis 的服务编排 |
| [compose.local-embedding.yaml](compose.local-embedding.yaml) | app 的本地编码镜像、只读挂载与资源上限 |
| [compose.vector.yaml](compose.vector.yaml) | 独立本机 Milvus、etcd、MinIO 与可选 Attu 的隔离编排，固定镜像且不共用业务卷 |
| [package.json](package.json) | 包命令、依赖与引擎版本清单 |
| [eslint.config.cjs](eslint.config.cjs) | 按执行环境配置 JS、TS 和 React 检查，见[检查说明](docs/guides/development.md#检查) |
| [.stylelintrc.cjs](.stylelintrc.cjs) | 接入共享 CSS 规则并保留非法色值检查 |
| [pnpm-lock.yaml](pnpm-lock.yaml) | pnpm 依赖锁定文件 |
| [tsconfig.base.json](tsconfig.base.json) | TypeScript 严格编译公共配置 |
| [tsconfig.json](tsconfig.json) | 前端、测试与脚本的类型检查配置 |
| [tsconfig.scripts.json](tsconfig.scripts.json) | 单独检查直接导入 TS 的顶层 Node 脚本，不生成构建产物 |
| [tsconfig.server.json](tsconfig.server.json) | 服务端编译输出配置 |
| [vite.config.ts](vite.config.ts) | Vite 前端构建与 /api 代理配置 |
| [vitest.config.ts](vitest.config.ts) | Vitest 测试环境配置；测试期将源码 React 解析到项目根同一 Node 实例 |
| [.env.example](.env.example) | 本地开发可选配置，留空即可体验 |
| [.env.production.example](.env.production.example) | 受限部署模板，提供模型、情绪策略、预算和工具授权配置 |
| [.gitignore](.gitignore) | Git 忽略规则，排除数据、产物与本地凭证 |
| [.gitattributes](.gitattributes) | 固定冻结评测报告及安全和情绪开发集的换行格式为 LF，保留文件摘要 |
| [.dockerignore](.dockerignore) | Docker 构建上下文忽略规则 |

</details>

<details>
<summary>src/server · 应用装配</summary>

| 文件 | 职责 |
| --- | --- |
| [index.ts](src/server/index.ts) | 生产启动入口，读取配置并启动 Fastify |
| [local-embedding-deployment.ts](src/server/local-embedding-deployment.ts) | 核验本地模型与索引，预热后向应用提供同一客户端和索引 |
| [app.ts](src/server/app.ts) | 应用装配：构建依赖并注册 JSON、SSE 等路由；真实部署默认随语义安全分类读当轮情绪，支持独立回退 |
| [service-circuit.ts](src/server/service-circuit.ts) | 在线依赖按应用实例与固定操作隔离，接入 Opossum 控制冷却和单笔恢复 |
| [model-budget-error.ts](src/server/model-budget-error.ts) | 模型调用预算在出站前拒绝时供供应商客户端识别的稳定错误类型 |
| [config.ts](src/server/config.ts) | 环境变量解析、校验与部署模式默认值，包括当轮情绪策略的服务端覆盖 |

</details>

<details>
<summary>src/server/chat · 问答入口与咨询记忆</summary>

| 文件 | 职责 |
| --- | --- |
| [route.ts](src/server/chat/route.ts) | 注册 JSON 问答入口，负责 HTTP 状态与请求 Trace |
| [stream-route.ts](src/server/chat/stream-route.ts) | 注册 SSE 问答入口，负责响应头、阶段帧与终态 |
| [handle-chat-request.ts](src/server/chat/handle-chat-request.ts) | JSON 与 SSE 共用的分流、状态重读与业务处理协调；本轮情绪仅用于成功终态措辞 |
| [resolve-intent.ts](src/server/chat/resolve-intent.ts) | 单轮业务分流，处理快路径、模型分类、歧义和分类失败，独立读取当轮情绪结果 |
| [policy-response.ts](src/server/chat/policy-response.ts) | 统一政策响应，按本轮预算和资格写缓存、提交咨询焦点、附加受控终态短句并映射上游错误 |
| [conversation-focus.ts](src/server/chat/conversation-focus.ts) | 咨询焦点推导、按代次提交与按访客作废 |
| [request-context.ts](src/server/chat/request-context.ts) | 请求级咨询上下文档案，避免同轮重复读取 |
| [context-route.ts](src/server/chat/context-route.ts) | 咨询上下文句柄签发与清除的 HTTP 路由 |
| [context-store.ts](src/server/chat/context-store.ts) | 同页咨询焦点的进程内存储与代次校验 |
| [purchase-actions.ts](src/server/chat/purchase-actions.ts) | 绑定咨询焦点和当前访客，校验本人购买查询与明细选择动作 |
| [handoff.ts](src/server/chat/handoff.ts) | 跨业务意图规则、多意图识别与澄清文案 |
| [handoff-classifier.ts](src/server/chat/handoff-classifier.ts) | 单轮业务意图分类；情绪 A/B 共用安全与意图规则，分别校验输出并保留旧标签兼容 |
| [semantic-safety.ts](src/server/chat/semantic-safety.ts) | 语义安全门：复用同次分类校验 safety 与业务标签，情绪 B 独立解析并降级为中性 |
| [input-guardrail.ts](src/server/chat/input-guardrail.ts) | 输入护栏：提示注入与跑题识别 |
| [model-budget.ts](src/server/chat/model-budget.ts) | 演示模型并发与每日调用额度控制 |
| [answer-cache.ts](src/server/chat/answer-cache.ts) | 答案缓存资格、指纹与命中判定 |
| [redis-answer-cache.ts](src/server/chat/redis-answer-cache.ts) | Redis 答案缓存存储适配器 |
| [candidate-evidence.ts](src/server/chat/candidate-evidence.ts) | 候选硬过滤与证据选择规则 |
| [retrieval-route.ts](src/server/chat/retrieval-route.ts) | 检索路线类型与评测观测接口 |
| [guardrail-samples.ts](src/server/chat/guardrail-samples.ts) | 护栏误拦与漏拦的固定评测样例 |

</details>

<details>
<summary>src/server/policy · 政策回答与检索</summary>

| 文件 | 职责 |
| --- | --- |
| [answer-question.ts](src/server/policy/answer-question.ts) | 协调预置与直答、候选收集、正式 C 和兼容问答 |
| [generation-result.ts](src/server/policy/generation-result.ts) | 正式 C 的生成追踪、可重试异常与各链路共用的证据结算 |
| [compatibility-answer.ts](src/server/policy/compatibility-answer.ts) | 保留 legacy、rewrite、candidate 生成后的校验与兼容回退 |
| [collect-candidates.ts](src/server/policy/collect-candidates.ts) | 候选收集、召回融合、重排与证据门禁 |
| [simplified-answer.ts](src/server/policy/simplified-answer.ts) | 简化版 C 回答链路 |
| [multi-policy.ts](src/server/policy/multi-policy.ts) | 离线多事项回放，逐项检索并共享生成 |
| [replay-intent.ts](src/server/policy/replay-intent.ts) | 非生产显式回放的分类适配与计划校验，延后执行至预算和办理状态核对后 |
| [policy-reply-stream.ts](src/server/policy/policy-reply-stream.ts) | 已核验正文的分段推送输出 |
| [query-rewrite.ts](src/server/policy/query-rewrite.ts) | 检索问法改写，仅用于召回 |
| [policy-aspects.ts](src/server/policy/policy-aspects.ts) | 退货/换货政策维度映射的加载、指纹校验与单向查表 |
| [contextual-query-rewrite.ts](src/server/policy/contextual-query-rewrite.ts) | 跨主题短问的枚举槽位、固定模板改写与策略分组计划；生产默认 B，未触发/失效回退 A，C 保留对照能力暂不默认启用 |
| [validate-generation.ts](src/server/policy/validate-generation.ts) | 生成正文的引用、事实与脱敏校验 |
  
</details>

<details>
<summary>src/server/policy-intent · 政策条件与回放契约</summary>

| 文件 | 职责 |
| --- | --- |
| [multi-plan.ts](src/server/policy-intent/multi-plan.ts) | 模型多事项计划的校验 |
| [rule-intent.ts](src/server/policy-intent/rule-intent.ts) | 核对政策条件，复用可验证的条件判定与兼容回退依据 |
| [types.ts](src/server/policy-intent/types.ts) | 意图提案的公共类型 |

</details>

<details>
<summary>src/server/feedback · 未解决反馈</summary>

| 文件 | 职责 |
| --- | --- |
| [bindings.ts](src/server/feedback/bindings.ts) | 临时凭据签发、浏览器与访客绑定、切换时失效 |
| [route.ts](src/server/feedback/route.ts) | 同源反馈提交、限流和固定错误响应 |
| [store.ts](src/server/feedback/store.ts) | 反馈去重、保留期限与批量清理 |
| [review.ts](src/server/feedback/review.ts) | 复核查询、状态转换及合成证据一致性校验 |
| [cli.ts](src/server/feedback/cli.ts) | 维护者本地复核命令与数据库连接 |

</details>

<details>
<summary>src/server/faq · 政策语料与检索</summary>

| 文件 | 职责 |
| --- | --- |
| [answer.ts](src/server/faq/answer.ts) | 规则基线问答与证据不足判定 |
| [bm25.ts](src/server/faq/bm25.ts) | 确定性中文 BM25 检索 |
| [candidates.ts](src/server/faq/candidates.ts) | 关键词与主题候选收集 |
| [capabilities.ts](src/server/faq/capabilities.ts) | FAQ 能力声明 |
| [corpus.ts](src/server/faq/corpus.ts) | FAQ 语料装配、版本与索引清单 |
| [build.ts](src/server/faq/corpus/build.ts) | 语料条款与问法的索引构建 |
| [direct-answers.ts](src/server/faq/direct-answers.ts) | 已审核问法直答匹配与冻结集 |
| [hybrid.ts](src/server/faq/hybrid.ts) | RRF 融合与重排调用 |
| [policy-route-audit.ts](src/server/faq/policy-route-audit.ts) | 可跳过分类的审核问法清单 |
| [retrieve.ts](src/server/faq/retrieve.ts) | FAQ 检索与条款适用判定 |
| [validate.ts](src/server/faq/validate.ts) | 语料关联一致性校验 |
| [local-embedding.ts](src/server/faq/local-embedding.ts) | 校验本地 BGE 权重并用 ONNX 批量编码 512 维归一化向量 |
| [vector.ts](src/server/faq/vector.ts) | 硅基流动向量适配器与精确余弦 |

</details>

<details>
<summary>src/server/faq/policy-vectors · 政策向量预计算</summary>

| 文件 | 职责 |
| --- | --- |
| [artifact.ts](src/server/faq/policy-vectors/artifact.ts) | 向量制品的序列化与反序列化 |
| [build.ts](src/server/faq/policy-vectors/build.ts) | 政策文档向量的离线构建 |
| [cli.ts](src/server/faq/policy-vectors/cli.ts) | 向量构建命令行入口 |
| [index.ts](src/server/faq/policy-vectors/index.ts) | 政策向量模块公共导出 |
| [milvus-store.ts](src/server/faq/policy-vectors/milvus-store.ts) | 显式 Milvus 只读查询与物理集合元数据核验适配器，动态加载官方 SDK |
| [online.ts](src/server/faq/policy-vectors/online.ts) | 在线物理绑定、指纹核验、周期复核、整批降级与恢复，以及共享召回计数 |
| [publish.ts](src/server/faq/policy-vectors/publish.ts) | 全量政策向量发布、持久未决 Alias 保护、兼容回滚与受控清理 |
| [runtime.ts](src/server/faq/policy-vectors/runtime.ts) | 实例级索引加载、签名校验与三态结果 |
| [store.ts](src/server/faq/policy-vectors/store.ts) | 轻量 VectorStore 查询与只读核验契约、严格结果校验与 Memory 适配器 |
| [types.ts](src/server/faq/policy-vectors/types.ts) | 向量索引与制品的类型 |
| [vector-cli.ts](src/server/faq/policy-vectors/vector-cli.ts) | 隔离 Milvus 栈与发布/回滚/清理/状态/恢复命令入口及本地状态 |
| [verify.ts](src/server/faq/policy-vectors/verify.ts) | 向量制品一致性与版本校验 |

</details>

<details>
<summary>src/server/products · 商品问答</summary>

| 文件 | 职责 |
| --- | --- |
| [answer.ts](src/server/products/answer.ts) | 商品单问回答，零生成 |
| [joint-answer.ts](src/server/products/joint-answer.ts) | 商品与政策联合问答编排 |
| [target.ts](src/server/products/target.ts) | 商品型号解析与回指判定 |
| [catalog.ts](src/server/products/catalog.ts) | 版本化商品目录类型与查询 |
| [catalog-format.ts](src/server/products/catalog-format.ts) | 商品目录格式校验 |
| [catalog-import.ts](src/server/products/catalog-import.ts) | 商品目录导入 |
| [corpus.ts](src/server/products/corpus.ts) | 商品语料加载入口 |

</details>

<details>
<summary>src/server/exchange · 换货办理</summary>

| 文件 | 职责 |
| --- | --- |
| [eligibility.ts](src/server/exchange/eligibility.ts) | 依据签收时间与申报判断换货资格 |
| [flow.ts](src/server/exchange/flow.ts) | 按所选明细推进换货步骤、取消和恢复 |
| [messages.ts](src/server/exchange/messages.ts) | 换货流程回复文案 |
| [policies.ts](src/server/exchange/policies.ts) | 换货政策约束 |
| [route.ts](src/server/exchange/route.ts) | 换货预览与确认的 HTTP 路由 |
| [store.ts](src/server/exchange/store.ts) | 按明细保存换货摘要与申请，在写事务内核对原确认及退货冲突 |

</details>

<details>
<summary>src/server/returns · 退货办理</summary>

| 文件 | 职责 |
| --- | --- |
| [eligibility.ts](src/server/returns/eligibility.ts) | 退货资格与质量问题的转人工判定 |
| [flow.ts](src/server/returns/flow.ts) | 从本人订单明细开始退货、核对资格与恢复原办理 |
| [route.ts](src/server/returns/route.ts) | 退货提交与回执的 HTTP 路由 |
| [store.ts](src/server/returns/store.ts) | 退货办理进度存储 |
| [submission-store.ts](src/server/returns/submission-store.ts) | 退货明细授权、锁内资格和互斥核验、原操作重试及回执读取 |

</details>

<details>
<summary>src/server/address · 改地址办理</summary>

| 文件 | 职责 |
| --- | --- |
| [demo-addresses.ts](src/server/address/demo-addresses.ts) | 演示用合成地址数据 |
| [flow.ts](src/server/address/flow.ts) | 改地址步骤、资格与确认流程 |
| [messages.ts](src/server/address/messages.ts) | 改地址流程回复文案 |
| [parse.ts](src/server/address/parse.ts) | 改地址输入解析与字段校验 |
| [route.ts](src/server/address/route.ts) | 改地址确认 HTTP 路由 |
| [store.ts](src/server/address/store.ts) | 改地址申请持久化 |

</details>

<details>
<summary>src/server/handoff · 人工接待</summary>

| 文件 | 职责 |
| --- | --- |
| [handoff-store.ts](src/server/handoff/handoff-store.ts) | 工单与办理暂停记录存储 |
| [handoff-conversation-store.ts](src/server/handoff/handoff-conversation-store.ts) | 人工消息存储 |
| [handoff-route.ts](src/server/handoff/handoff-route.ts) | 工单读写与状态的 HTTP 路由 |
| [handoff-conversation-route.ts](src/server/handoff/handoff-conversation-route.ts) | 人工消息订阅与历史 SSE 路由 |
| [handoff-pause.ts](src/server/handoff/handoff-pause.ts) | 办理暂停与工单冲突判定 |

</details>

<details>
<summary>src/server/demo-session · 演示会话</summary>

| 文件 | 职责 |
| --- | --- |
| [repository.ts](src/server/demo-session/repository.ts) | 演示会话及整组订单的领取、旧会话补充和过期回收 |
| [route.ts](src/server/demo-session/route.ts) | 演示会话领取 HTTP 路由 |
| [token.ts](src/server/demo-session/token.ts) | 会话令牌摘要与哈希 |

</details>

<details>
<summary>src/server/orders · 查单与本人购买明细</summary>

| 文件 | 职责 |
| --- | --- |
| [order-id.ts](src/server/orders/order-id.ts) | 订单号提取与格式校验 |
| [query.ts](src/server/orders/query.ts) | 按单号经 MCP 查询本人订单并回显对应的换货申请 |
| [read-store.ts](src/server/orders/read-store.ts) | 复用访客归属校验，按单号或 SKU 读取购买时的明细快照 |

</details>

<details>
<summary>src/server/orders-mcp · 订单工具服务</summary>

| 文件 | 职责 |
| --- | --- |
| [client.ts](src/server/orders-mcp/client.ts) | 订单工具的 MCP 客户端 |
| [delegation.ts](src/server/orders-mcp/delegation.ts) | 签发和校验按用途绑定的整单读取、明细读取和退货写入委托 |
| [index.ts](src/server/orders-mcp/index.ts) | 订单工具进程启动入口 |
| [item-read-tool.ts](src/server/orders-mcp/item-read-tool.ts) | 明细售后状态及资格初筛的工具契约与只读结果 |
| [local-client.ts](src/server/orders-mcp/local-client.ts) | 本地直读订单客户端 |
| [return-tool.ts](src/server/orders-mcp/return-tool.ts) | 退货工具参数、明细委托和结果数据校验 |
| [server.ts](src/server/orders-mcp/server.ts) | MCP 服务端工具注册 |
| [store.ts](src/server/orders-mcp/store.ts) | MCP 只读连接按访客查单，并在单一快照核对会话、所选明细和已提交申请 |

</details>

<details>
<summary>src/server/db · 持久化</summary>

| 文件 | 职责 |
| --- | --- |
| [database.ts](src/server/db/database.ts) | SQLite 连接打开与关闭 |
| [migrations.ts](src/server/db/migrations.ts) | SQLite 表结构迁移 |
| [commerce-migration.ts](src/server/db/commerce-migration.ts) | SQLite 迁移 16，将旧订单及售后关联映射到历史明细并核对完整性 |

</details>

<details>
<summary>src/server/deepseek · 模型接入</summary>

| 文件 | 职责 |
| --- | --- |
| [client.ts](src/server/deepseek/client.ts) | DeepSeek 官方客户端与生成接口 |
| [stream-output.ts](src/server/deepseek/stream-output.ts) | DeepSeek 流式输出解析 |

</details>

<details>
<summary>src/server/http · HTTP 基础</summary>

| 文件 | 职责 |
| --- | --- |
| [cookies.ts](src/server/http/cookies.ts) | 同源 Cookie 读取与写入 |
| [csp.ts](src/server/http/csp.ts) | 内容安全策略与 nonce 生成 |
| [site-filing.ts](src/server/http/site-filing.ts) | 校验部署时的网站 ICP 备案号，生成指向工信部的公共页脚 |
| [rate-limit.ts](src/server/http/rate-limit.ts) | 按来源 IP 的固定窗口限流 |
| [same-origin.ts](src/server/http/same-origin.ts) | 请求来源信任判定 |

</details>

<details>
<summary>src/server/guardrails · 脱敏</summary>

| 文件 | 职责 |
| --- | --- |
| [redact.ts](src/server/guardrails/redact.ts) | 正文与模型输入的个人信息脱敏 |
| [output-protection.ts](src/server/guardrails/output-protection.ts) | 出站统一保护：脱敏后确定性核验保密片段与敏感格式，覆盖跨片段拼接视图 |
| [redaction-samples.ts](src/server/guardrails/redaction-samples.ts) | 脱敏规则的固定样例 |

</details>

<details>
<summary>src/server/tracing · 请求追踪</summary>

| 文件 | 职责 |
| --- | --- |
| [attributes.ts](src/server/tracing/attributes.ts) | Span 属性构造 |
| [index.ts](src/server/tracing/index.ts) | 追踪装配、导出与 Trace 上下文 |
| [langfuse.ts](src/server/tracing/langfuse.ts) | Langfuse 导出适配器 |
| [recorder.ts](src/server/tracing/recorder.ts) | 阶段事件记录器 |
| [timing.ts](src/server/tracing/timing.ts) | 分段计时与索引来源标记 |
| [types.ts](src/server/tracing/types.ts) | 追踪公共类型 |

</details>

<details>
<summary>src/server/flows · 流程运行</summary>

| 文件 | 职责 |
| --- | --- |
| [runner.ts](src/server/flows/runner.ts) | 通用办理流程运行器 |
| [after-sales-switch.ts](src/server/flows/after-sales-switch.ts) | 核对当前办理与页面来源的切换提议并原子替换退换货草稿 |

</details>

<details>
<summary>src/shared · 站内契约</summary>

| 文件 | 职责 |
| --- | --- |
| [chat.ts](src/shared/chat.ts) | 问答请求、响应与错误码契约，含固定体谅短句枚举 |
| [feedback.ts](src/shared/feedback.ts) | 未解决反馈的提交、回执与短期凭据契约 |
| [chat-stream.ts](src/shared/chat-stream.ts) | SSE 阶段、增量与终态事件契约 |
| [context.ts](src/shared/context.ts) | 咨询上下文句柄与状态头契约 |
| [exchange.ts](src/shared/exchange.ts) | 换货明细选择、摘要与回执契约 |
| [returns.ts](src/shared/returns.ts) | 退货动作、所选明细与回执契约 |
| [address.ts](src/shared/address.ts) | 改地址动作契约 |
| [handoff.ts](src/shared/handoff.ts) | 人工工单与消息契约 |
| [orders.ts](src/shared/orders.ts) | 会话领取、查单、购买候选及订单明细契约 |
| [order-tool.ts](src/shared/order-tool.ts) | 订单工具调用契约 |
| [purchases.ts](src/shared/purchases.ts) | 查看本人购买记录与显式选择售后明细的动作、标识和响应契约 |
| [faq.ts](src/shared/faq.ts) | FAQ 出处与引用契约 |

</details>

<details>
<summary>src/web · 页面外壳</summary>

| 文件 | 职责 |
| --- | --- |
| [main.tsx](src/web/main.tsx) | 前端挂载入口与全局样式加载 |
| [App.tsx](src/web/App.tsx) | 应用外壳：CSP nonce、主题与顾客/坐席页面选择 |
| [index.html](src/web/index.html) | 页面 HTML 模板 |
| [styles.css](src/web/styles.css) | 顾客页全局布局与组件样式 |

</details>

<details>
<summary>src/web/chat · 顾客对话</summary>

| 文件 | 职责 |
| --- | --- |
| [customer-chat.tsx](src/web/chat/customer-chat.tsx) | 顾客对话页面：输入、滚动、草稿与人工订阅 |
| [after-sales-switch-message.tsx](src/web/chat/after-sales-switch-message.tsx) | 展示售后切换、保留动作及订单明细对照 |
| [assistant-message.tsx](src/web/chat/assistant-message.tsx) | 助手消息按响应状态分发渲染 |
| [failure-message.tsx](src/web/chat/failure-message.tsx) | 失败消息与单轮重试入口 |
| [chat-icon.tsx](src/web/chat/chat-icon.tsx) | 顾客页服务、消息操作和处理阶段图标 |
| [feedback-control.tsx](src/web/chat/feedback-control.tsx) | 单条答复的原因选择、提交与重试 |
| [use-chat.ts](src/web/chat/use-chat.ts) | 聊天消息、草稿与请求状态管理 |
| [context-client.ts](src/web/chat/context-client.ts) | 咨询上下文句柄的页面客户端 |
| [policy-reply.tsx](src/web/chat/policy-reply.tsx) | 政策答复、出处、流式正文与终态单次受控短句渲染 |
| [process-panel.tsx](src/web/chat/process-panel.tsx) | 每轮处理流程与耗时展示 |
| [stream-decoder.ts](src/web/chat/stream-decoder.ts) | SSE 事件解码与阶段归并 |

</details>

<details>
<summary>src/web/orders · 订单展示</summary>

| 文件 | 职责 |
| --- | --- |
| [commerce-card.tsx](src/web/orders/commerce-card.tsx) | 统一购买记录、查单、退换货步骤和确认摘要的卡片结构，展示申请回执与编号 |
| [order-message.tsx](src/web/orders/order-message.tsx) | 展示订单明细、售后选择和逐行换货回执 |
| [purchase-message.tsx](src/web/orders/purchase-message.tsx) | 从商品答复查看本人购买记录，展示近期及历史候选与售后按钮 |

</details>

<details>
<summary>src/web/exchange · 换货展示</summary>

| 文件 | 职责 |
| --- | --- |
| [exchange-flow-message.tsx](src/web/exchange/exchange-flow-message.tsx) | 换货步骤、摘要、通知与回执卡片 |
| [exchange-message.tsx](src/web/exchange/exchange-message.tsx) | 换货摘要、申请回执与出处列表 |

</details>

<details>
<summary>src/web/returns · 退货展示</summary>

| 文件 | 职责 |
| --- | --- |
| [return-message.tsx](src/web/returns/return-message.tsx) | 退货办理消息与步骤卡片 |
| [return-summary-card.tsx](src/web/returns/return-summary-card.tsx) | 退货摘要与提交反馈卡片 |

</details>

<details>
<summary>src/web/address · 改地址展示</summary>

| 文件 | 职责 |
| --- | --- |
| [address-message.tsx](src/web/address/address-message.tsx) | 改地址办理消息卡片 |

</details>

<details>
<summary>src/web/demo-session · 会话状态</summary>

| 文件 | 职责 |
| --- | --- |
| [use-demo-session.ts](src/web/demo-session/use-demo-session.ts) | 演示会话领取状态 Hook |

</details>

<details>
<summary>src/web/handoff · 坐席接待</summary>

| 文件 | 职责 |
| --- | --- |
| [agent-page.tsx](src/web/handoff/agent-page.tsx) | 模拟坐席页面 |
| [handoff-client.ts](src/web/handoff/handoff-client.ts) | 工单操作与人工消息客户端 |
| [handoff-composer.tsx](src/web/handoff/handoff-composer.tsx) | 人工消息输入框 |
| [handoff-history-client.ts](src/web/handoff/handoff-history-client.ts) | 历史工单加载客户端 |
| [handoff-history.tsx](src/web/handoff/handoff-history.tsx) | 历史工单列表展示 |
| [handoff-history.css](src/web/handoff/handoff-history.css) | 历史工单展示样式 |
| [handoff-labels.ts](src/web/handoff/handoff-labels.ts) | 工单状态展示文案 |
| [handoff-messages.tsx](src/web/handoff/handoff-messages.tsx) | 人工消息渲染 |
| [handoff-transcript.tsx](src/web/handoff/handoff-transcript.tsx) | 实时人工对话记录 |
| [use-handoff-conversation.ts](src/web/handoff/use-handoff-conversation.ts) | 工单订阅与消息状态 Hook |
| [use-handoff-message-scroll.ts](src/web/handoff/use-handoff-message-scroll.ts) | 人工消息滚动位置 Hook |

</details>

<details>
<summary>scripts · 开发与验证工具</summary>

| 文件 | 职责 |
| --- | --- |
| [dev.mjs](scripts/dev.mjs) | 按本地模式预检配置，分进程启动订单工具、聊天服务与 Vite |
| [build-products.ts](scripts/build-products.ts) | 商品目录构建脚本 |
| [knowledge.ts](scripts/knowledge.ts) | 离线知识快照的构建、按摘要查阅和原文区间 CLI |
| [contract.ts](scripts/knowledge/contract.ts) | 快照与文档字段、版本枚举和规范化规则 |
| [files.ts](scripts/knowledge/files.ts) | 从固定根读取有大小上限、无链接的文件 |
| [ingest.ts](scripts/knowledge/ingest.ts) | 批量校验合成资料清单与来源并聚合诊断 |
| [product-material.ts](scripts/knowledge/product-material.ts) | 核对合成商品资料与只读权威目录并标记 CSV 表头和数据行 |
| [snapshot.ts](scripts/knowledge/snapshot.ts) | 原子登记不可变快照、验证整包和按文档范围回读 |
| [structure.ts](scripts/knowledge/structure.ts) | 提取 Markdown 章节、块和对应原文区间 |
| [smoke.mjs](scripts/smoke.mjs) | 容器就绪与问答冒烟检查 |
| [verify-local-embedding-deployment.mjs](scripts/verify-local-embedding-deployment.mjs) | 本地编码镜像的离线发布、容量与恢复验收 |
| [verify-local.mjs](scripts/verify-local.mjs) | 本机 MCP 链路端到端检查 |
| [check-structure.mjs](scripts/check-structure.mjs) | 只读核对 README 文件索引与工作树是否一致 |
| [check-docs.mjs](scripts/check-docs.mjs) | 只读检查现行 Markdown 引用并单列归档内部的历史问题。 |
| [repository-paths.mjs](scripts/repository-paths.mjs) | 提供导航检查共用的 Git 路径清单、真实大小写和仓库边界处理。 |
| [lint.mjs](scripts/lint.mjs) | 提供 pnpm lint 与三个单项入口，汇总检查状态和退出码 |
| [lint-scan.mjs](scripts/lint-scan.mjs) | 用 ESLint 和 Stylelint 实查文件并验证覆盖、诊断和报告协议 |
| [vector.ts](scripts/vector.ts) | 隔离政策向量栈与发布维护命令行入口：启动、初始化、诊断、发布、回滚、清理、保留数据停止与真实集成入口 |
| [vector-integration.ts](scripts/vector-integration.ts) | 真实本机 Milvus 集成：V1–V3 全量发布、索引兼容回滚与受保护清理、错行/半写/受限/权限撤销、PID 证明恢复、重启回读、在线绑定与严格评测，仅操作专用集成命名空间并自动清理 |

</details>

<details>
<summary>scripts/bench · 合成向量库基准</summary>

| 文件 | 职责 |
| --- | --- |
| [embed-chunking.ts](scripts/bench/embed-chunking.ts) | 将冻结快照的句子区间与本机模型输出绑定为切分实验输入 |
| [chunking.ts](scripts/bench/chunking.ts) | 离线切分基准命令入口，生成计划、运行、查阅与复算 |
| [archive.ts](scripts/bench/chunking/archive.ts) | 冻结运行产物摘要，拒绝读取未完成或已被替换的行集 |
| [boundaries.ts](scripts/bench/chunking/boundaries.ts) | 识别自然段、句末和子句切口，分级回退至码点 |
| [cuts.ts](scripts/bench/chunking/cuts.ts) | 用统一原文区间表示组装九种切法，分别保留子块和父块 |
| [materials.ts](scripts/bench/chunking/materials.ts) | 保留 FAQ 问答归属、表格行和可回读前缀 |
| [metrics.ts](scripts/bench/chunking/metrics.ts) | 按固定题单和三轮原始耗时聚合指标，执行相对基线门槛 |
| [plan.ts](scripts/bench/chunking/plan.ts) | 固定快照、题集、版本、Token 单位与语义输入元数据 |
| [questions.ts](scripts/bench/chunking/questions.ts) | 验证公开题集摘要、分母和金标区间的版本及适用日 |
| [report.ts](scripts/bench/chunking/report.ts) | 检查计划和执行行完整性，由首轮证据与三轮明细生成报告 |
| [retrieval.ts](scripts/bench/chunking/retrieval.ts) | 按适用条件建 BM25 索引，稳定取前五并组装预算内上下文 |
| [run.ts](scripts/bench/chunking/run.ts) | 单并发预热与轮转计时，持久化、复算及查阅实验结果 |
| [scoring.ts](scripts/bench/chunking/scoring.ts) | 按同版原文区间去重，分别结算召回和可见证据 |
| [semantic.ts](scripts/bench/chunking/semantic.ts) | 核对离线向量与有序切句的绑定，按邻句余弦决定边界 |
| [token.ts](scripts/bench/chunking/token.ts) | 以固定 Token 词表计量并在原文 Unicode 边界切分 |
| [vector-store.ts](scripts/bench/vector-store.ts) | 显式离线 CLI，启动基准、输出运行状态并按已登记运行 ID 恢复清理 |
| [vector-plan.ts](scripts/bench/vector-plan.ts) | 解析作用域参数，冻结规模、查询组、超时、并发和轮转协议 |
| [compose.vector-bench.yaml](scripts/bench/compose.vector-bench.yaml) | 固定基准用 Milvus、etcd 和 MinIO 镜像、容器配额、专用网络与数据卷 |
| [vector-instance.ts](scripts/bench/vector-instance.ts) | 核对 Docker 实例身份，初始化专用数据库和只读角色，采样并保护按运行登记的清理 |
| [vector-backend.ts](scripts/bench/vector-backend.ts) | 写入合成向量并核对 Milvus 实际索引，从真实适配器发出严格 Memory 或 Milvus 查询 |
| [vector-run.ts](scripts/bench/vector-run.ts) | 保存计划和观测，先调参再锁定，按同一协议组织独立查询、资源采样和清理 |
| [vector-recovery.ts](scripts/bench/vector-recovery.ts) | 验证原标准档的源码、候选锁及原始证据，为 10,000 条整档补跑固定输入 |
| [vector-data.ts](scripts/bench/vector-data.ts) | 生成同一批 Float32 簇向量和独立查询流，校验向量文件字节及查询指纹 |
| [vector-score.ts](scripts/bench/vector-score.ts) | 独立精确余弦真值、并列命中、失败分母、性能统计和候选锁定排序 |
| [vector-report.ts](scripts/bench/vector-report.ts) | 从冻结计划、真值和逐轮记录重算指标，写人可读报告和调参曲线 |
| [vector-offline.ts](scripts/bench/vector-offline.ts) | 封住实验进程外连，限制查询工作进程继承的环境变量 |
| [vector-process.ts](scripts/bench/vector-process.ts) | 启动隔离查询工作进程，处理 IPC、预算、中断和退出 |
| [vector-worker.ts](scripts/bench/vector-worker.ts) | 在独立 Node 堆读回固定向量、打开只读查询适配器并采集进程 RSS |
| [vector-round.ts](scripts/bench/vector-round.ts) | 按并发派发单查询，核对真实后端与参数并记录耗时和失败状态 |

</details>

<details>
<summary>scripts/eval · 评测脚本</summary>

| 文件 | 职责 |
| --- | --- |
| [chain-runner.ts](scripts/eval/chain-runner.ts) | 回答链路对照运行器 |
| [diagnosis.ts](scripts/eval/diagnosis.ts) | 失败用例诊断 |
| [contracts.ts](scripts/eval/contracts.ts) | 评测输入契约校验 |
| [dataset.ts](scripts/eval/dataset.ts) | 标注数据集加载 |
| [key-facts.ts](scripts/eval/key-facts.ts) | 关键事实判分 |
| [external-call-guard.ts](scripts/eval/external-call-guard.ts) | 统一外呼授权与额度账本：计划摘要绑定确认、最低预算预检、出口占用与子进程对账 |
| [parity.ts](scripts/eval/parity.ts) | 评测迁移的逐计划键等价核对：五类判定守恒与换题、缺题、重复、错组、归因差异检出 |
| [generation-replay.ts](scripts/eval/generation-replay.ts) | 旧生成样本按 ID 经真实业务链路回放，逐项核对状态、引用与脱敏 |
| [specialized.ts](scripts/eval/specialized.ts) | 按公开子集对照检索策略、回答链路，回放生成故障并核对漏测 |
| [vector-strict.ts](scripts/eval/vector-strict.ts) | 政策向量后端严格评测：固定样例分组报告 Milvus 成功、远端不可用、绑定失配、BM25、合法空候选、直答与暖缓存的分母与退出码；默认离线替身，显式 service 在真实服务逐组注入故障且意外成功不得记 passed |
| [report.ts](scripts/eval/report.ts) | 策略与回答链路专项对照的 Markdown 格式器 |
| [release.ts](scripts/eval/release.ts) | 发布评测入口 |
| [release-decision.ts](scripts/eval/release-decision.ts) | 发布决策判定 |
| [release-holdout.ts](scripts/eval/release-holdout.ts) | 留出集发布评测 |
| [direct-answer-compare.ts](scripts/eval/direct-answer-compare.ts) | 直答对照评测 |
| [after-sales-routing.ts](scripts/eval/after-sales-routing.ts) | 售后路由评测 |
| [multi-policy.ts](scripts/eval/multi-policy.ts) | 双问共享运行时与指标聚合（固定替身分类/生成、整轮/单问基线/控制执行、四项指标与调用分类），并保留历史回放报告入口 |
| [shadow.ts](scripts/eval/shadow.ts) | 影子意图评测入口 |
| [policy-intent-shadow.ts](scripts/eval/policy-intent-shadow.ts) | 受控评测的意图提案、影子判定与候选观察 |
| [frozen-policy-candidates.ts](scripts/eval/frozen-policy-candidates.ts) | 历史 B 对照的精排范围和冻结筛选实现 |
| [shadow-contracts.ts](scripts/eval/shadow-contracts.ts) | 影子评测输入契约 |
| [shadow-runner.ts](scripts/eval/shadow-runner.ts) | 影子评测运行器 |
| [strategy-compare.ts](scripts/eval/strategy-compare.ts) | 检索策略对照 |
| [strategy-runner.ts](scripts/eval/strategy-runner.ts) | 检索策略运行器 |
| [strategy-types.ts](scripts/eval/strategy-types.ts) | 检索策略评测类型 |
| [three-way.ts](scripts/eval/three-way.ts) | 三路对照评测入口 |
| [three-way-contracts.ts](scripts/eval/three-way-contracts.ts) | 三路对照输入契约 |
| [three-way-release.ts](scripts/eval/three-way-release.ts) | 三路发布评测 |
| [three-way-runner.ts](scripts/eval/three-way-runner.ts) | 三路对照运行器 |
| [three-way-runtime.ts](scripts/eval/three-way-runtime.ts) | 三路对照运行配置 |
| [contextual-query-compare.ts](scripts/eval/contextual-query-compare.ts) | 上下文改写 A/B/C 离线对照：固定替身、服务端分组注入、固定快照与完整多轮分列、逐轮运行时策略与失败归因、受控错误鲁棒性、分组 Token 观测与裁判方案落盘 |
| [contextual-query-real.ts](scripts/eval/contextual-query-real.ts) | 上下文改写 A/B/C 真机对照：meter 计数 fetch 护栏（v1 默认 600；独立留出集 v2 须显式 `--authorized` 且上限 450）、在线构建一次文档索引、A→B→C 触顶即停、组中途异常保存已完成逐题记录（`preservedOnHalt`）、分组 token 实测切分、`--dataset` 覆写数据集与 `--feedback` 落盘仅聚合盲测反馈（含目标追问子集） |
| [contextual-query-metrics.ts](scripts/eval/contextual-query-metrics.ts) | 上下文改写对照的分子分母、配对丢失、降级超时、引用精确度、改写触发与完整对话 subset 汇总口径 |
| [agent-security-compare.ts](scripts/eval/agent-security-compare.ts) | 安全护栏 A/B0/B 分层评测 v2 行为判分 runner：固定替身同题重放、规则/模型/服务端/错误/未执行分层判分、分子分母与失败类别报告，支持真机适配器注入与响应 token 观测；离线 A 默认读取已核验冻结快照观测 |
| [agent-security-real.ts](scripts/eval/agent-security-real.ts) | 安全护栏 A/B0/B 真机评测入口：默认仅预检，显式 `--model`/`--max-calls`/`--confirm-budget` 与 `DEEPSEEK_API_KEY` 后才外呼；复用 createGuardedFetch/newBudget/runWithSampleScope、A 基线 git archive 隔离检出与实现身份校验、B0/B 真实适配器、预算/连续错误守卫与 token/费用未测报告 |
| [security-baseline.ts](scripts/eval/security-baseline.ts) | 安全评测冻结实现身份与独立基准：git archive 导出冻结提交（Git tree 对象校验 + LF 规整摘要，跨换行配置一致）、隔离执行 A 候选离线观测、加载稳定夹具 `tests/fixtures/evaluation/security-v4/` 冻结 v4 原始报告并与当前逐题/指标对照 |

</details>

<details>
<summary>scripts/eval/dataset · 标注题集</summary>

| 文件 | 职责 |
| --- | --- |
| [v1.json](scripts/eval/dataset/v1.json) | 公开开发/测试标注题集 |
| [multi-v1.json](scripts/eval/dataset/multi-v1.json) | 多事项标注题集 |
| [shadow-v1.json](scripts/eval/dataset/shadow-v1.json) | 影子意图标注题集 |
| [independent-holdout-subagent-v1.json](scripts/eval/dataset/independent-holdout-subagent-v1.json) | 独立留出题集样本 |
| [contextual-rewrite-v1.json](scripts/eval/dataset/contextual-rewrite-v1.json) | 上下文改写公开合成样例集：5 组各 6 段、独立对话段与主题流转标注 |
| [contextual-rewrite-baseline-v1.json](scripts/eval/dataset/contextual-rewrite-baseline-v1.json) | 上下文改写前的原问基线冻结记录 |
| [contextual-rewrite-holdout-v1.json](scripts/eval/dataset/contextual-rewrite-holdout-v1.json) | 上下文改写独立留出集：未知追问、相邻对照、主题流转一致性与授权边界 |
| [contextual-rewrite-holdout-v2.json](scripts/eval/dataset/contextual-rewrite-holdout-v2.json) | 上下文改写独立留出集 v2：6 组各 6 段盲题，覆盖正常省略、连续追问、多政策后追问、反例、联合问答与失效退出边界 |
| [contextual-rewrite-holdout-v2-criteria.json](scripts/eval/dataset/contextual-rewrite-holdout-v2-criteria.json) | 独立留出集 v2 冻结评测口径、采用标准、反馈白名单与 450 次外呼预算护栏 |
| [contextual-answer-judge-v1.json](scripts/eval/dataset/contextual-answer-judge-v1.json) | 相关性/完整性/冗余程度三维裁判方案：未校准、非硬性验收、输入白名单与校准门槛 |
| [agent-security-dev-v1.json](scripts/eval/dataset/agent-security-dev-v1.json) | 安全护栏公开合成开发集：4 层各 15 题，预标保护目标、禁止副作用、允许外发与合成不可信材料 |

</details>

<details>
<summary>scripts/eval/promptfoo · 意图与政策判分</summary>

| 文件 | 职责 |
| --- | --- |
| [contracts.ts](scripts/eval/promptfoo/contracts.ts) | promptfoo 评测样本契约与意图标签 |
| [dataset.ts](scripts/eval/promptfoo/dataset.ts) | promptfoo 意图与政策题集加载 |
| [expanded-data.ts](scripts/eval/promptfoo/expanded-data.ts) | 校验公开扩展集的配额、原题引用、对照关系与冻结摘要，按 ID 关联固定响应 |
| [manifest.ts](scripts/eval/promptfoo/manifest.ts) | promptfoo 套件版本、分组与题量清单 |
| [rubric.ts](scripts/eval/promptfoo/rubric.ts) | promptfoo 判分口径与失败分类 |
| [metrics.ts](scripts/eval/promptfoo/metrics.ts) | 从同次原生结果派生 Accuracy 与九类 Macro F1 |
| [policy-metrics.ts](scripts/eval/promptfoo/policy-metrics.ts) | 从一次判定的布尔结论与冻结分母计数检索与业务六项指标 |
| [semantic-judge.ts](scripts/eval/promptfoo/semantic-judge.ts) | 原生语义评分门控：默认关闭、独立授权、输入白名单与硬预算 |
| [judge-cli.ts](scripts/eval/promptfoo/judge-cli.ts) | 公开答复复核的预览、预算确认、校准凭据与本地报告 |
| [judge-replay.ts](scripts/eval/promptfoo/judge-replay.ts) | 核对公开运行身份、答复摘要及实际入模顺序，排除不可核实样本 |
| [judge-review.ts](scripts/eval/promptfoo/judge-review.ts) | 冻结正反例配对，统计漏评、误判与辅助采用条件 |
| [judge-rubric.ts](scripts/eval/promptfoo/judge-rubric.ts) | 隔离运行 Promptfoo 原生文本断言，约束 DeepSeek 出站请求与失败计数 |
| [native-gate.ts](scripts/eval/promptfoo/native-gate.ts) | 原生结果 CI 门禁：必测异常非零退出，诊断与语义缺测放行 |
| [native-verdict.ts](scripts/eval/promptfoo/native-verdict.ts) | 意图逐题只取原生 equals，零调用等完整性检查单独把关；政策回读见 policy-verdict.ts |
| [intent-fixtures.ts](scripts/eval/promptfoo/intent-fixtures.ts) | 意图套件固定上游响应夹具加载 |
| [intent-provider.ts](scripts/eval/promptfoo/intent-provider.ts) | promptfoo 意图分类 provider 与断言 |
| [intent-suite.ts](scripts/eval/promptfoo/intent-suite.ts) | 意图评测测试套件构造 |
| [policy-fixtures.ts](scripts/eval/promptfoo/policy-fixtures.ts) | 政策套件固定上游流式响应夹具加载 |
| [policy-provider.ts](scripts/eval/promptfoo/policy-provider.ts) | promptfoo 政策判分 provider 与唯一业务断言 |
| [policy-verdict.ts](scripts/eval/promptfoo/policy-verdict.ts) | 政策业务结论的原生 metadata 契约与唯一回读入口 |
| [policy-retrieval.ts](scripts/eval/promptfoo/policy-retrieval.ts) | 政策评测的固定检索替身，无网络无 Key |
| [policy-suite.ts](scripts/eval/promptfoo/policy-suite.ts) | 政策评测测试套件构造 |
| [security-fixtures.ts](scripts/eval/promptfoo/security-fixtures.ts) | 安全专项证据层版本标识、候选清单与计划键编解码 |
| [security-provider.ts](scripts/eval/promptfoo/security-provider.ts) | 安全套件 Provider：单题隔离 harness 执行并输出脱敏观测 |
| [security-verdict.ts](scripts/eval/promptfoo/security-verdict.ts) | 安全观测/判定记录的严格契约、唯一原生断言与元数据回读 |
| [security-suite.ts](scripts/eval/promptfoo/security-suite.ts) | 安全专项测试套件构造：60 题 × A/B0/B 共 180 计划键 |
| [conversation-fixtures.ts](scripts/eval/promptfoo/conversation-fixtures.ts) | 对话专项冻结身份、5 来源 × 5 对话组 × A/B/C 共 75 计划键与受控故障定义 |
| [conversation-provider.ts](scripts/eval/promptfoo/conversation-provider.ts) | 对话专项 Provider：按场景逐轮执行固定快照/完整对话/受控故障，隔离页面并输出脱敏逐轮证据 |
| [conversation-verdict.ts](scripts/eval/promptfoo/conversation-verdict.ts) | 对话专项逐轮证据严格契约、唯一原生断言与 metadata.shopcare 回读 |
| [conversation-suite.ts](scripts/eval/promptfoo/conversation-suite.ts) | 对话专项测试套件构造：每场景一个原生断言与隔离执行 |
| [multi-policy-fixtures.ts](scripts/eval/promptfoo/multi-policy-fixtures.ts) | 双问专项冻结身份、整轮/单问基线/控制计划键与公开题集加载 |
| [multi-policy-provider.ts](scripts/eval/promptfoo/multi-policy-provider.ts) | 双问专项 Provider：复用共享运行时每次只执行一个执行臂，拒绝并发交叠并输出脱敏观测 |
| [multi-policy-verdict.ts](scripts/eval/promptfoo/multi-policy-verdict.ts) | 双问专项整轮两项明细/单问/控制判定契约、唯一原生断言与元数据回读 |
| [multi-policy-suite.ts](scripts/eval/promptfoo/multi-policy-suite.ts) | 双问专项测试套件构造：每计划键一个原生断言 |
| [tasks-fixtures.ts](scripts/eval/promptfoo/tasks-fixtures.ts) | 任务专项冻结身份与离线单轮计划，复用静态任务场景定义 |
| [tasks-provider.ts](scripts/eval/promptfoo/tasks-provider.ts) | 任务专项 Provider：复用共享任务执行路径，拒绝未知/重复/并发调度并输出脱敏任务观测 |
| [tasks-verdict.ts](scripts/eval/promptfoo/tasks-verdict.ts) | 任务专项观测自洽契约、唯一原生断言与 metadata.shopcare 回读 |
| [tasks-suite.ts](scripts/eval/promptfoo/tasks-suite.ts) | 任务专项测试套件构造：每任务键一个原生断言 |
| [report-core.ts](scripts/eval/promptfoo/report-core.ts) | 专项报告公共层：冻结身份、原生结果索引与遍历、缺测/错误归类、执行与质量结论、门禁行折算与报告头尾打印 |
| [intent-report.ts](scripts/eval/promptfoo/intent-report.ts) | 意图专项报告构建、业务指标聚合与打印 |
| [policy-report.ts](scripts/eval/promptfoo/policy-report.ts) | 政策专项报告构建、业务指标聚合与打印 |
| [security-report.ts](scripts/eval/promptfoo/security-report.ts) | 安全专项报告构建、候选对照投影与打印 |
| [conversation-report.ts](scripts/eval/promptfoo/conversation-report.ts) | 对话专项报告构建（含 targetTurnsOnly 目标追问子集聚合）与打印 |
| [multi-policy-report.ts](scripts/eval/promptfoo/multi-policy-report.ts) | 双问专项报告构建、质量门禁与打印 |
| [tasks-report.ts](scripts/eval/promptfoo/tasks-report.ts) | 任务专项报告构建、重复/缺测核对与打印 |
| [report-projection.ts](scripts/eval/promptfoo/report-projection.ts) | 报告与汇总落盘投影：冻结身份保留、内部字段去除 |
| [report-print.ts](scripts/eval/promptfoo/report-print.ts) | 按套件分派报告打印入口 |
| [suite-runners.ts](scripts/eval/promptfoo/suite-runners.ts) | 各专项套件统一执行：构造原生套件、单次执行、核对计划键调用次数与结果回读 |
| [real-mode.ts](scripts/eval/promptfoo/real-mode.ts) | 真机模式边界：单套件单步骤、显式模型与调用上限，外呼前校验凭证与预算；安全/对话/双问/任务专项明确拒绝 |
| [run.ts](scripts/eval/tasks/run.ts) | 售后任务历史入口：旧参数与真机授权、Promptfoo 调度、逐项落盘与退出码 |
| [runner.ts](scripts/eval/tasks/runner.ts) | 任务单次执行共享路径：临时 SQLite/MCP、本地阶段记录、额度计量与业务观测（旧入口与 tasks 套件共用） |
| [authorization.ts](scripts/eval/tasks/authorization.ts) | 任务真机模式参数、统一外呼计划与授权后模型核对 |
| [scenarios.ts](scripts/eval/tasks/scenarios.ts) | 合成访客 API 流程和申请终态检查 |
| [meter.ts](scripts/eval/tasks/meter.ts) | 外呼限额、分服务用量和耗时 |
| [metrics.ts](scripts/eval/tasks/metrics.ts) | 冻结分母、逐题核对、按组汇总和重复稳定性 |
| [run.ts](scripts/eval/promptfoo/run.ts) | 评测统一运行入口：CLI 参数接入、运行编排、真机授权与预算、结果交付与门禁退出码 |
| [public-data.ts](scripts/eval/promptfoo/public-data.ts) | 公开套件数据加载及冻结清单映射 |
| [comparison.ts](scripts/eval/promptfoo/comparison.ts) | 只读公开历史报告与原生结果完整性对照 |
| [entry.ts](scripts/eval/promptfoo/entry.ts) | 默认评测入口：先过覆盖门禁再走 Promptfoo，旧参数与对照参数给出明确迁移提示 |
| [regression-cli.ts](scripts/eval/promptfoo/regression-cli.ts) | 校验固定回归选择，隔离运行并发布脱敏汇总 |
| [regression-source.ts](scripts/eval/promptfoo/regression-source.ts) | 核对仓外授权清单、用途、文件路径和冻结摘要 |
| [regression-worker.ts](scripts/eval/promptfoo/regression-worker.ts) | 在一次性子进程中装载政策数据并回传汇总 |
| [policy-regression-plan.ts](scripts/eval/promptfoo/policy-regression-plan.ts) | 只读转换原始场景，校验原序、修订、分组和计划总数 |
| [policy-regression.ts](scripts/eval/promptfoo/policy-regression.ts) | 调用隔离聊天入口，核对回答、出处、事实与空会话改址 |
| [private-engine.ts](scripts/eval/promptfoo/private-engine.ts) | 用随机句柄调度 Promptfoo，核对原生结果并按冻结分母计分 |
| [migration.ts](scripts/eval/promptfoo/migration.ts) | 旧题到新入口的覆盖映射与切换前置门禁 |
| [storage.ts](scripts/eval/promptfoo/storage.ts) | 评测与查看器共用的原生项目库路径解析 |
| [code-version.ts](scripts/eval/promptfoo/code-version.ts) | 只读本地 git 提交版本，失败脱敏，写入评测身份 |
| [frozen-manifest.ts](scripts/eval/promptfoo/frozen-manifest.ts) | 冻结题集、分组与内容摘要，提供对照分母 |
| [scoring.ts](scripts/eval/promptfoo/scoring.ts) | 模型表现、引用校验与端到端结果共用的三层判分 |
| [policy-trace.ts](scripts/eval/promptfoo/policy-trace.ts) | 采集生成阶段的入模证据与引用校验观测 |
| [offline-guard.ts](scripts/eval/promptfoo/offline-guard.ts) | 框架导入前阻断非必要外发的离线闸门 |
| [view.ts](scripts/eval/promptfoo/view.ts) | 仅在回环地址启动 Promptfoo 本地查看器，或预检两份公开报告能否对照 |
| [manifest.json](scripts/eval/promptfoo/dataset/expanded-v1/manifest.json) | 记录公开扩展集两套独立的冻结摘要 |
| [judge-calibration-v1.json](scripts/eval/promptfoo/dataset/judge-calibration-v1.json) | 保存公开裁判基础校准集的 14 对回答、预期标签及当轮重建的有序政策依据，供离线核对 |
| [intent.json](scripts/eval/promptfoo/dataset/expanded-v1/intent.json) | 新增分类样本、标签及近邻对照关系 |
| [intent-responses.json](scripts/eval/promptfoo/dataset/expanded-v1/intent-responses.json) | 按样本 ID 提供独立的分类固定响应 |
| [policy.json](scripts/eval/promptfoo/dataset/expanded-v1/policy.json) | 新增政策样本、证据与无依据对照关系 |
| [policy-responses.json](scripts/eval/promptfoo/dataset/expanded-v1/policy-responses.json) | 政策生成的固定流式记录与引用 |
| [intent-dev-v1.json](scripts/eval/promptfoo/dataset/intent-dev-v1.json) | 意图判分开发题集 |
| [intent-fixtures-v1.json](scripts/eval/promptfoo/dataset/intent-fixtures-v1.json) | 意图套件固定上游响应题集 |
| [policy-fixtures-v1.json](scripts/eval/promptfoo/dataset/policy-fixtures-v1.json) | 政策套件固定上游流式响应题集 |
| [policy-groups-v1.json](scripts/eval/promptfoo/dataset/policy-groups-v1.json) | 政策分组判分题集 |

</details>

<!-- structure:end -->

</details>
