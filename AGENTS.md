# ShopCare Agent

本文件适用于整个仓库。修改前读取目标路径下更具体的 `AGENTS.md`。

ShopCare 是可公开部署的电商售后助手，使用合成的顾客、订单和工单数据。
技术栈为 Node.js 24、pnpm 10、TypeScript、React/Vite、Fastify、SQLite 和 Docker。

<!-- CODEGRAPH_START -->
## CodeGraph

In repositories indexed by CodeGraph (a `.codegraph/` directory exists at the repo root), reach for it BEFORE grep/find or reading files when you need to understand or locate code:

- **MCP tools** (when available): `codegraph_explore` answers most code questions in one call — the relevant symbols' verbatim source plus the call paths between them. `codegraph_node` returns one symbol's source + callers, or reads a whole file with line numbers. If the tools are listed but deferred, load them by name via tool search.
- **Shell** (always works): `codegraph explore "<symbol names or question>"` and `codegraph node <symbol-or-file>` print the same output.

If there is no `.codegraph/` directory, skip CodeGraph entirely — indexing is the user's decision.
<!-- CODEGRAPH_END -->

## 开始工作前

- 检查工作区状态，保留已有改动，限定修改范围。
- 新会话先读本地 `.memory/MEMORY.md` 索引，按需读取相关主题。缺少索引时从[路线图](openspec/roadmap.md)和[活动变更](openspec/changes/)接续。
- 已启用本地记忆时，长期偏好、用户纠正、已确认决定或暂停事项有变化，使用 `project-memory` 更新。技能不可用时沿用索引分类。私人内容只留本机，共享规范写入仓库文档。只读任务不写入，记忆不授予执行权限。
- 起草、开发或验收 Change 前，先读[产品目标与验收基线](openspec/product-scope.md)，核对相关规格和架构决策。提案和验收记录须对应具体用户效果或设计边界。
- 进行中的规格、设计和任务以 `openspec/changes/<change-name>/` 为准，归档后查阅[生效规格](openspec/specs/)。用户确认调整产品目标时，同步更新相关文档和 Change。

## 项目导航

| 目录 | 职责 |
| --- | --- |
| `src/web/` | React 页面、交互状态与同源 HTTP 请求 |
| `src/server/` | Fastify 接入、业务用例与外部服务 |
| `src/shared/` | 前后端共用的站内契约与校验 |
| `scripts/eval/` | 客服评测、回归与报告 |
| `scripts/bench/` | 离线基准与隔离实验 |
| `scripts/bench/chunking/` | 合成知识文档切分、词法检索与来源区间复算 |
| `tools/local-embedding/` | 宿主机可选 ONNX 推理依赖和独立锁文件 |
| `scripts/knowledge/` | 离线合成资料导入、原文定位与快照回读 |
| `tests/` | 业务行为与工程回归 |
| `openspec/` | 产品目标、变更与行为规格 |

- 查实现和测试，按[业务阅读路径](docs/guides/development.md#业务阅读路径)进入。逐文件职责查 [README 索引](README.md#文件职责索引)，业务术语查 [CONTEXT](CONTEXT.md)。
- 设计或修改前按任务查阅[项目架构](ARCHITECTURE.md)与相关 [ADR](docs/adr/)。设计新能力、引入抽象或依赖、调整边界或重构时读[设计原则](ARCHITECTURE.md#设计原则)。新增模块、功能、接口或扩展点，跨模块调用、调整依赖、共享决策或重构时读[职责与依赖](ARCHITECTURE.md#职责与依赖)。
- 改规则、数据流、状态、配置或权限时，即使只改一处也读[架构不变量](ARCHITECTURE.md#架构不变量)。影响不明时一并读职责与依赖。多项合并查阅，同范围可复用。仅改静态文案、注释、格式或局部样式且行为不变时可跳过。
- 涉及对话记忆、意图分流或办理接续时，重点查阅[会话记忆决策](docs/adr/0001-page-scoped-conversation-memory.md)和[输入分流决策](docs/adr/0002-intent-routing-and-flow-control.md)。

## 编码约定

- TypeScript 启用 `strict`。HTTP 请求、模型结构化输出和外部文件从 `unknown` 经 schema 解析。对外使用稳定错误码，详细上下文仅进入脱敏日志。
- 优先复用现有模块和测试入口。依赖变更同步更新 pnpm 锁文件。SQLite 结构变更使用可跟踪的迁移，兼容已有演示数据。
- 变量、函数和类型名准确表达行为。业务注释优先用中文，解释设计原因、关键约束和失败处理。非显然的公共入口和跨模块接口用 TSDoc 说明前提、返回值、副作用和失败条件。
- 行为、依赖、API 或数据结构变化时，同步受影响的注释、契约、测试和使用说明。

## Agent 与公开演示约束

- 自由文本默认由模型判断意图。业务快路径仅限审核通过的高频肯定整句短指令。句中有标点分隔、否定或问号时交给模型判断整轮。反复误触发时先收窄规则。
- 政策检索硬过滤只依据可独立核验的字段。正则未命中、意图冲突或未经核实的模型提案均不得单独阻止候选入模或否决引用。新增规则须验证高频场景并用开发集核对收益和误触发。
- 政策回答须有可追溯的语料依据。证据不足时说明限制并给出下一步。模型输出、检索内容和访客输入均作为数据处理。
- 同一业务判定复用负责用例的规则，跨模块走公开契约。工具和写入端在生效时独立复核权限、时效与写入条件。
- 服务端校验会话、订单和工单的访客归属，独立决定业务资格、工具授权和状态迁移。模拟坐席仅能访问当前访客的演示空间。状态变更 API 校验请求来源和当前会话。
- 退换货按会话、订单和明细绑定。咨询切换、查看候选或人工接续不改绑原明细。确认切换与提交新申请分别授权。提交时复核资格和对本次摘要的明确确认，SQLite 写事务内检查同一明细互斥并保存幂等记录，成功重试回读原结果。
- DeepSeek Key 仅由服务端运行时使用，限发往官方 HTTPS 端点的鉴权头。客户端、响应、日志、遥测、快照、构建产物和仓库不得包含真实凭证。
- 保留内容转义、请求大小限制、超时和限流。轨迹仅记录排障必需的脱敏信息。生产反馈仅限授权复核，公开回归禁止复制反馈记录和生产诊断 ID。
- 公开演示与正式部署共用简化版 C，正式请求路径独立于评测侧的影子策略和冻结选择。

## 验证与评测

- 新行为和缺陷修复先从实际入口复现失败。等价重构前后使用相同输入和断言。涉及权限、状态和写入时，覆盖相关拒绝、取消、重试及并发路径。
- 开发期间按任务定向验证，聚焦本次变更及直接引入的问题。整合与 CI 运行 `pnpm lint`、类型检查、全量测试、构建及其他[项目必检](docs/guides/development.md#检查)。规范检查错误和工具故障均阻断，新增警告按同口径复核。规格变更运行 `openspec validate <change-name> --strict`。
- 日常测试使用固定样例和可控模型替身。真实模型评测单独记录数据集、模型、运行配置和结果，含引用命中、实际写入与失败轨迹。
- 默认 `pnpm eval` 仅运行公开快速集，专项通过 `--suite` 显式触发。加题与扩展见[客服评测](docs/evaluation/evaluation.md)，合成向量基准见[运行与复算](docs/evaluation/vector-benchmark.md)。
- 按[验收基线](openspec/product-scope.md#按影响选择验证范围)选择验证范围。冻结版本和历史报告只读。盲题由独立评测方保管，开发会话只接收版本、聚合结果和失败类别。独立代码验收与留出评测分别取证。
- 交付时说明主要代码入口、对应测试、实测结果和未验范围。

## 文档维护

同一行为的完整说明只维护一处，其他入口使用简短示例和相对链接。仅更新受影响的小节和核对日期。

- 重要 Change 签收并归档时，将新能力、行为或兼容性变化、关键修复与升级提醒写入[更新日志](CHANGELOG.md)的“待发布”，详情链接原文。纯文档调整、等价重构和常规测试跳过。正式发布后只移动本次覆盖的条目，注明发布日期、里程碑和实际交付 SHA。
- 职责、依赖方向或架构不变量变化时同步更新 `ARCHITECTURE.md` 和相关入口。稳定的领域术语写入 `CONTEXT.md`，需要长期追踪的架构取舍记录为 ADR。见[领域文档约定](docs/agents/domain.md)。
- [开发](docs/guides/development.md)、[运维](docs/guides/operations.md)、[配置](docs/guides/configuration.md)、[排障](docs/guides/troubleshooting.md)和[工程速查](docs/guides/engineering-reference.md)各自维护。专项架构说明放在 `docs/architecture/`。
- 修改[Agent 设计笔记](docs/agent-design/README.md)涉及的关键行为时，同步例子、取舍、源码和验证入口。新增主题同步索引与导图。[历史实验](docs/evaluation/experiments.md)保留版本、样本分母、退化和归档依据。
- `src/`、`scripts/` 和根目录文件（README 自身除外）在 README 职责索引中有且仅有一个主条目。增删、移动或重命名时在同一提交更新索引和相关阅读路径，运行 `pnpm check:structure` 并人工核对职责。仅目录职责或项目规则变化时更新本文件。
- 合并或删除文档前迁移独有信息、入链、图表引用和维护指令。使用拟交付文件运行 `pnpm check:docs`，另行核对链接语义、旧书签、图片和非 Markdown 引用。
- 个人求职、面试及练习资料仅存放在本机忽略目录，不进入 Git 或 Docker 构建上下文。核对忽略规则和已跟踪清单。

## 部署与协作

- 部署 ShopCare、核验线上状态或回滚时，使用项目内的 [shopcare-deploy](.agents/skills/shopcare-deploy/SKILL.md)。状态查询只读，部署与回滚须有相应授权，提交或推送不自动发布。
- 工单使用 GitHub Issues，遵循[跟踪约定](docs/agents/issue-tracker.md)和[分诊标签](docs/agents/triage-labels.md)。
