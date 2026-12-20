# ShopCare Agent

本文件适用于整个仓库。修改子目录前，读取该路径下更具体的 `AGENTS.md`，并查看与当前 Change 相关的规格和架构决策。

ShopCare Agent 是一个可公开部署的电商换货演示。项目采用 Node.js 24、pnpm 10、TypeScript、React/Vite、Fastify、SQLite 和 Docker。公开演示使用合成的顾客、订单和工单数据。

<!-- CODEGRAPH_START -->
## CodeGraph

In repositories indexed by CodeGraph (a `.codegraph/` directory exists at the repo root), reach for it BEFORE grep/find or reading files when you need to understand or locate code:

- **MCP tools** (when available): `codegraph_explore` answers most code questions in one call — the relevant symbols' verbatim source plus the call paths between them. `codegraph_node` returns one symbol's source + callers, or reads a whole file with line numbers. If the tools are listed but deferred, load them by name via tool search.
- **Shell** (always works): `codegraph explore "<symbol names or question>"` and `codegraph node <symbol-or-file>` print the same output.

If there is no `.codegraph/` directory, skip CodeGraph entirely — indexing is the user's decision.
<!-- CODEGRAPH_END -->

## 规格与交付

- 起草、开发或验收 Change 前，先读 [产品目标与验收基线](openspec/product-scope.md)，在提案和验收记录中指明对应的用户效果或设计边界。用户确认调整产品目标时，同步维护该文档和受影响的 Change。
- 进行中的行为规格、技术设计和任务进度以 `openspec/changes/<change-name>/` 为准。归档后的行为规格查阅 `openspec/specs/`。GitHub Issues 是 `tasks.md` 的执行视图。
- 按已确认的 Change 顺序推进。先明确可独立验收的用户路径和验收条件，确认 proposal 与任务粒度后再拆票，实现和验证按票执行。用户确认验收通过后归档。
- 先检查工作区状态，保留其他人的改动。限定 diff 在本票范围内。行为、依赖、API 或数据结构改变时，同步受影响的契约、测试和使用说明。
- 关闭 issue 前核对验收结果、提交和远端交付状态，再更新 `tasks.md`。发布与分诊约定见下方 Agent skills。

## 代码与依赖

- TypeScript 启用 `strict`。外部输入使用 schema 从 `unknown` 解析，包括 HTTP 请求、模型结构化输出和外部文件。对外错误用稳定的错误码，详细上下文放在脱敏日志中。
- React 负责交互和展示，Fastify 负责 HTTP 与会话接入。业务规则、Flow 转移和工具权限由服务端用例处理。通过明确的接口接入模型、检索和持久化，避免业务代码依赖浏览器或数据库对象。
- 优先复用现有模块和测试入口。依赖变动同时更新 pnpm 锁文件。SQLite 结构变更用可跟踪的迁移，兼容已有演示数据。

## 项目目录与依赖方向

```text
src/
  web/       React 页面、交互状态和同源 HTTP 调用
    chat/    提交、取消和重试问答请求
    exchange/ 订单卡片换货入口、预览摘要与确认提交
    handoff/ 模拟坐席、人工消息、历史和工单订阅
    returns/ 对话中的退货选择、资格摘要与提交反馈
  server/    Fastify 启动、路由装配、业务用例和外部服务接入
    chat/    站内问答入口、共用处理、意图选择与咨询记忆
    policy/  政策问答编排、候选收集、检索、生成验证与多事项回放
    handoff/ 人工工单、消息、订阅、历史与暂停接续
    exchange/ 换货资格、确认提交与幂等申请
    returns/ 退货资格、办理进度与幂等提交
    faq/     政策语料、检索与引用证据
  shared/    网页和本站 API 共同使用的请求、响应类型与校验
tests/       通过 HTTP 或界面行为验证业务路径
scripts/eval/tasks/  合成售后任务、供应商计量与 Promptfoo 报告
openspec/    进行中的 Change 和归档后的行为规格
```

- `src/web/` 经同源 HTTP 使用服务端。`src/shared/` 收录双方实际使用的站内契约。供应商协议和凭证配置属于服务端。
- `src/server/index.ts` 负责启动，`src/server/app.ts` 负责应用装配。复杂问答、查单、换货和转人工按业务能力就近组织，路由负责把 HTTP 请求交给对应业务入口。
- 改问答时，从 `src/web/App.tsx` 或 `POST /api/chat` 开始，沿站内契约找到服务端用例，再看 FAQ 或模型接入，最后对照对应测试。改换货时，从 `src/web/exchange/exchange-panel.tsx` 或 `POST /api/exchange/preview` 开始，沿 `src/shared/exchange.ts` 找到 `src/server/exchange/` 的资格与幂等用例，最后对照换货测试。新增业务目录时同步更新这里的实际导航。
- 改退货时，从 `src/web/App.tsx` 的退货入口或 `POST /api/chat` 开始，沿 `src/shared/returns.ts` 找到 `src/server/returns/` 的办理步骤和资格判断。确认由 `POST /api/returns/confirm` 接收，按编号回读走 `GET /api/returns/receipts/:applicationId`，退货工具在 `src/server/orders-mcp/` 注册。用 `tests/return-flow.api.test.ts` 核对办理过程。
- 改人工接待时，从 `src/web/handoff/agent-page.tsx` 或 `GET /api/handoff/conversation` 开始。沿 `src/shared/handoff.ts` 找到 `src/server/handoff/handoff-conversation-route.ts` 和工单存储；通用意图规则仍在 `src/server/chat/handoff.ts`。用 `tests/handoff-chat.api.test.ts` 验证消息和状态，用 `tests/handoff-intent.api.test.ts` 验证原办理接续。

## 文件导航维护

- README 的「文件职责索引」是逐文件职责与路径的来源，`src/`、`scripts/` 和根配置每个文件都要有且仅有一个主条目。新增、移动、重命名或删除这些文件时，在同一提交内同步更新对应条目、业务阅读路径链接与本文件的实际目录导航，职责写明当前实现而非机械套用文件名。
- 本地与 CI 以同一条 `pnpm check:structure` 核对索引与工作树：只读、无需凭证，正常返回零，漏登、失效路径、重复、空职责或大小写错误返回非零并指出路径。检查只证明覆盖与路径合法，职责准确性仍需人工走查；测试、语料、文档与规格按目录导航即可，不逐文件登记。

## 注释与代码回读

- 业务注释优先用中文，简明说明这段逻辑为什么存在、依赖哪些约束或在保护什么。变量、函数和类型用准确的名称表达代码行为，注释补充单凭代码难以推断的背景。
- 对有非显然契约的公共入口和跨模块接口，使用 TSDoc 说明调用前提、返回结果的含义、写入等副作用及有意义的失败条件。复杂算法可加一组简短的输入与预期结果，方便对照测试。
- 在需要解释的关键分支附近写注释，例如检索证据不足为何要求补充信息、Flow 为何允许某次状态转移、换货提交如何绑定用户确认与幂等记录，以及服务端模型凭证与问答数据的边界。
- 行为改变时同步更新相关注释。每票交付时附上主要代码入口和对应测试，需要时按请求、业务处理、结果的顺序给出阅读路径。

## Agent 与公开演示边界

- 政策问答中的正则只用于明确高频意图、格式校验或有限的排序信号。候选硬过滤依据可独立核验的字段。正则未命中、意图标签冲突或未经独立核实的模型提案，均不得单独拒绝候选入模或否决引用。新增规则应对应可验证的高频场景，并对照开发集检验收益和误触发。
- 自由文本的意图识别默认由模型判断。业务意图规则仅用于减少模型分类调用，限高频、审核通过的肯定整句短指令。句中有标点分隔、否定或问号时，交给模型判断整轮。复杂话术的规则漏覆盖属于正常路径，验收检查模型消歧与办理进度。同类误触发反复出现时，先收窄规则触发范围。新增快路径只来自可确认语义的高频完整指令。
- 政策回答携带可追溯的语料标识。证据不足时说明限制并给出下一步。把模型输出、检索内容和访客输入作为数据处理，业务资格与状态迁移以服务端规则为准。
- 所有会话、订单、工单的读写按服务端识别的访客身份校验归属。模拟坐席权限只覆盖当前访客的演示空间。涉及状态变更的 API 在服务端校验请求来源和当前会话。
- 换货提交校验当前资格和与本次操作绑定的明确确认。写入和幂等记录放在同一事务。重复提交返回原结果，失败时可安全恢复或转人工。
- 部署者在服务端运行时配置 DeepSeek Key，Key 仅进入服务端发往 DeepSeek 官方 HTTPS 端点的鉴权头。客户端资源、对外响应、日志、遥测、测试快照、构建产物和仓库均排除真实凭证。公开演示与正式部署共用 C，日常测试和离线评测可使用替身或固定样例。
- 渲染模型和访客内容时保留转义。公开 API 设定请求大小、执行超时和限流。轨迹仅记录排障所需的引用标识、状态转移、工具结果与耗时，保留脱敏和最小化原则。

## 验证

- 每票默认先写对外行为测试，再实现并重构。测试优先走实际入口。涉及权限、状态和写操作时，覆盖越界读取、拒绝、取消、重试或并发等与该变更相关的失败路径。
- 日常验证使用固定样例和可控的模型替身。真实模型评测另行记录数据集、模型和运行配置，报告任务结果、引用命中、写操作结果和失败轨迹。
- 每次新功能验收由独立评测方运行统一的冻结留出集，并按功能追加覆盖。开发会话使用版本、聚合结果和失败类别。 [统一留出集维护规则](openspec/product-scope.md#如何验收成品)
- 按当前 `package.json`、README 和 CI 配置运行受影响的类型检查、测试与构建。规格变更运行 `openspec validate <change-name> --strict`。交付时说明实际运行的检查、结果和验证限制。

## Agent skills

### 腾讯云部署

部署 ShopCare、核验线上状态或回滚时，使用项目内的 [shopcare-deploy](.agents/skills/shopcare-deploy/SKILL.md)。查询状态只做只读检查，提交或推送代码不自动发布。

### Issue tracker

使用 GitHub Issues。见 [Issue 跟踪约定](docs/agents/issue-tracker.md)。

### Triage labels

使用默认的五个分诊标签。见 [分诊标签](docs/agents/triage-labels.md)。

### Domain docs

使用根目录 `CONTEXT.md` 和 `docs/adr/`。见 [领域文档约定](docs/agents/domain.md)。
