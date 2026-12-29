# 目录重组实施与验收

## 1.1–1.4 迁移基线

本轮父版为 `b54a6e5`。原工作树 `92a5120` 的同名计划已增加根指令与目录重组范围。父版包含[前轮交付](../2026-12-28-reorganize-project-documentation/verification.md)、lint 门禁及售后切换。保留原工作区及已归档文件，使用独立工作树与锁定依赖。Node 24.9.0、pnpm 10.28.2。开工时结构检查通过 353 项，文档检查通过 94 份现行文档。部署、评测覆盖、两项导航、退货确认及两组换货测试共 7 文件 84 项通过。

首页原入口分别为开发指南的预置启动及检查、操作指南的 HTTPS、追踪指南的 Trace ID、客服评测的快速集。配置、售后计量、基准、在线降级和制品发布散在平铺页面。以下计数为引用文件名的 Markdown 文件数，含正文提及。原版可通过 Git 按路径和标题逐节复核。

| 原文件（相对 docs） | 新正文（相对 docs） | 现行提及 | 归档提及 |
| --- | --- | ---: | ---: |
| development.md | guides/development.md | 5 | 1 |
| operations.md | guides/operations.md | 12 | 23 |
| runtime-configuration.md | guides/configuration.md | 10 | 5 |
| tracing.md | guides/troubleshooting.md | 8 | 12 |
| shopcare-knowledge.md | guides/engineering-reference.md | 3 | 6 |
| evaluation.md | evaluation/evaluation.md | 29 | 6 |
| agent-task-baseline.md | evaluation/task-baseline.md | 5 | 5 |
| vector-benchmark.md | evaluation/vector-benchmark.md | 5 | 1 |
| shopcare-tradeoffs-and-evaluation.md | evaluation/experiments.md | 23 | 4 |
| vector-store.md | architecture/vector-store.md | 5 | 3 |
| deployment-policy-vectors.md | architecture/policy-vectors.md | 2 | 3 |

**内容取舍。** 沿用设计第 2 节对应关系，保留每页原章节及显式锚点。操作指南末尾的“开发与评测的旧入口”只在原地址接续，直接指往实际章节。技术债保留原处。知识速查与实验复盘分别保留教学案例和历史证据。平台准备、受控组和费用前提单独核对。对照原版逐节登记见下文。

**已核对的纠错。** 父版已修正同单不同明细、政策改写和 Milvus 引用，工程速查及幂等专题指到退货提交而非回执查询。确认回归覆盖不同明细与原操作重试。保留后续已交付的切换事务与旧确认失效规则。换货原导航仅列流程回归，补入确认接口、重复提交及持久化重试。

**根指令。** 原文按 LF 为 7473 字符。保留 CodeGraph 原文、项目安全限制、验收基线和专项入口。通用流程由用户手动调用。依赖与不变量查架构，按页记忆及输入分流查 ADR 0001、0002，行为查现行规格。只读接续与线上核验分别检查缺省和禁止写入情形。

## 2.1–3.2 正文与旧书签

以下列出原版各页的标题和显式锚点数。对应旧页同时作为逐节清单。用本机 Chrome 渲染首页、根指令、旧页与新页，逐项核对原锚点、链接实际目标和新锚点。

| 原页与章节清单 | 新正文 | 旧锚点数 | 核对结果 |
| --- | --- | ---: | --- |
| [development.md](../../../../docs/development.md) | [guides/development.md](../../../../docs/guides/development.md) | 10 | 原章节及固定锚点保留。 |
| [operations.md](../../../../docs/operations.md) | [guides/operations.md](../../../../docs/guides/operations.md) | 31 | 部署与反馈等原章节保留，开发与评测旧导航直接转到各自主文。 |
| [runtime-configuration.md](../../../../docs/runtime-configuration.md) | [guides/configuration.md](../../../../docs/guides/configuration.md) | 1 | 原章节及固定锚点保留。 |
| [tracing.md](../../../../docs/tracing.md) | [guides/troubleshooting.md](../../../../docs/guides/troubleshooting.md) | 15 | 原章节及固定锚点保留。 |
| [shopcare-knowledge.md](../../../../docs/shopcare-knowledge.md) | [guides/engineering-reference.md](../../../../docs/guides/engineering-reference.md) | 48 | 原章节及固定锚点保留。 |
| [evaluation.md](../../../../docs/evaluation.md) | [evaluation/evaluation.md](../../../../docs/evaluation/evaluation.md) | 10 | 原章节及固定锚点保留。 |
| [agent-task-baseline.md](../../../../docs/agent-task-baseline.md) | [evaluation/task-baseline.md](../../../../docs/evaluation/task-baseline.md) | 2 | 原章节及固定锚点保留。 |
| [vector-benchmark.md](../../../../docs/vector-benchmark.md) | [evaluation/vector-benchmark.md](../../../../docs/evaluation/vector-benchmark.md) | 3 | 原章节及固定锚点保留。 |
| [shopcare-tradeoffs-and-evaluation.md](../../../../docs/shopcare-tradeoffs-and-evaluation.md) | [evaluation/experiments.md](../../../../docs/evaluation/experiments.md) | 28 | 原章节及固定锚点保留。 |
| [vector-store.md](../../../../docs/vector-store.md) | [architecture/vector-store.md](../../../../docs/architecture/vector-store.md) | 10 | 原章节及固定锚点保留。 |
| [deployment-policy-vectors.md](../../../../docs/deployment-policy-vectors.md) | [architecture/policy-vectors.md](../../../../docs/architecture/policy-vectors.md) | 11 | 原章节及固定锚点保留。 |

合计 169 个锚点。首页 AC1 五个问题、AC9 六条路线（共用 Trace ID）均可直达。回读换货的确认接口、写入事务、接口与持久化回归，核对明细绑定与确认切换的区别。根指令 4,905 字符、86 行（LF），保留 CodeGraph 块。没有个人索引时可从路线图和活动变更接续。只读任务不写记忆，状态核验不发布，部署与回滚单独授权。

- 开发指南保留源码配对和启动故障处理。部署示例、双进程启动与工具凭证前提并入运维，保留 PowerShell 端口覆盖、无 Key 排障、配置静默检查和服务就绪信号。配置参考保留优先级和默认值。工程速查保留 React 取消重试、SSE、会话与 SQLite 案例。
- 评测指南保留 Linux/macOS 迁移准备与 Windows 例外，接收历史双问回放和发布门槛。任务基线区分离线 12 个计划键与真机常规 10×3、受控 2×1，保留摘要和额度确认、缺测及失败说明。实验第十例仍保留版本、分母、退化和例外。
- 严格向量验证的七组分母、服务故障和替身边界集中在 Milvus 专题。合成基准复算和预计算制品回滚各有入口。部署 Skill、Compose 和环境示例均指向新正文，部署测试仍检查原六项安全说明。评测脚本的现行排障入口更新，冻结题与判分未动。
- 在内存副本中仅给“查看本次报告”加入临时标记，核对首页、运维反馈、Promptfoo 指标专题及原操作指南旧书签均能到达该段。无演练文字写入交付文件。逐页回查仅改变引用的设计笔记，原案例、图表、反例及历史证据沿用。

## 4.1–4.2 检查工具

父版已包含两项命令、CI、锁定解析依赖与正反例夹具。迁移前后同组 7 个文件各 84 项通过。覆盖逐行多错、修复后通过、私有目标、空扫描、非法编码、归档落点与索引漏登。未重新实现或改动门禁。

## 5.1 整合候选

- 在 `codex/docs-layout` 上对照 `b54a6e5`，以 `git ls-files -co --exclude-standard` 为交付清单，含未跟踪的新正文和活动 Change，共 1,122 个文件。改动 46 个，新增 17 个。扣除本记录与任务进度，1,120 个文件按路径排序，对每个文件取 SHA-256（含 NUL 的文件保留字节，其余按 UTF-8 将 CRLF 归一成 LF），按“路径、NUL、十六进制摘要、LF”拼接后再取 SHA-256，得到 `7edd27e286d0e0f8fa558eefd54e8c574ef15fafab6972ea668eac3362dddf93`。
- 原工作树另有架构提交 `43cd398`，根指令吸收其分场景阅读要求及写入端复核条件。架构正文按本轮父版的售后切换规则保留，仅更新路径。两条线尚未合并。评测迁移表的两条更早历史路径来自 `a7e4d3c`，与本轮迁移无关。现行追踪路径、部署测试及两处配置注释均逐项比对，只换文档路径。检查 Git 与 Docker 忽略规则和实际文件清单，私人材料不在候选内。
- 首轮 Windows 默认检出有 17 个失败，涉及 YAML 换行、系统 tar 处理中文路径和界面等待，另有 Vitest 通信超时。干净副本用 LF 检出、Git 自带 tar 和 UTF-8，先复跑受影响文件及部署测试 103 项，再执行 `pnpm test --maxWorkers=5 --testTimeout=60000`，243 个文件通过、4 个跳过，2,565 项通过、14 项跳过。未改测试条件或应用逻辑。后续调整仅涉及根指令和文档，按影响复查链接、渲染与本地问答。
- `pnpm lint` 无错误，存量警告未清理。类型检查和构建通过。`pnpm check:structure` 覆盖 353 项。`pnpm check:docs` 通过 106 份现行文档，另列 103 条历史问题。OpenSpec 严格校验通过。
- 标准 Docker 构建在下载生产依赖时遇到 ECONNRESET。改用本机已有 Linux 构建依赖编译候选源码，按本轮锁文件离线安装生产依赖，保留原运行阶段。隔离的受限预置环境只绑定回环地址，`pnpm smoke` 通过 11/11，随后移除临时容器、网络、卷和候选镜像。该结果覆盖运行行为，未验证从空缓存联网构建。
- `pnpm eval --run-id=docs-layout --out=reports/eval/promptfoo` 离线执行 27/27。意图 15 项通过，政策 11 项通过、1 项待复核，无执行失败。未调用真实模型、线上服务或独立留出集。本阶段未执行上线、人工签收或归档。

## 5.2 独立验收

独立验收者先读规格和渲染结果，再对照原文与本记录。首轮候选 `b0f7aee8` 暂不通过。AC2–AC8 及 AC11 场景通过，独立复做旧锚点回放、报告命令单处替换、退换货依据追查、权限判断及 CLI 正反例。检查工具与部署测试 3 个文件共 23 项通过。

- AC1、AC9 的排障命令单独启动了使用生产配置的服务端。复现缺少模型凭证后，改为预置模式一键启动并说明响应头、日志前缀与无匹配记录的排查方法。用隔离数据库和临时回环端口启动 `scripts/dev.mjs`，普通问答和经 Vite 转发的 SSE 均返回 200。两个响应的 32 位诊断 ID 分别与服务端日志相符。未启用外部导出。
- AC10 的 Redis 地址与启用步骤只在运维维护。开发指南保留缓存判断、退出与测试。修正受限容器冒烟的反向指引，恢复已有 Docker 权限时无需额外提权的前提。根指令补回私人记忆限本机与轨迹最小化。
- 追踪页将向量实测指向架构专题，区分原始本机缓存和[可交付的存档](../2026-12-26-add-vector-store/workflow.md#本次实施授权与待核事项)。修订后重跑 169 个旧锚点、10 个首页落点、报告维护演练、换货与权限导航、两项 CLI 和严格规格校验，全部通过。

**原范围复验通过。** 独立验收者复算候选 `7edd27e2` 的完整摘要，与 5.1 一致。复核 AC1、AC9、AC10、隐私限制和历史依据，确认改动与源码及实测记录一致。未变项沿用初验结论，AC1–AC11 无剩余阻塞。复验为只读走查，未另行启动服务。该轮仅交付本地未提交候选，未签收、推送、归档或上线。

## 6. 更新日志增量

### 6.1–6.2 变更依据与范围

部署者从[首页](../../../../README.md#继续了解)进入[更新日志](../../../../CHANGELOG.md)，可以区分历史能力、升级影响和实际发布。首版按归档日精选里程碑。仓库当前没有本地版本标签，[向量库签收记录](../2026-12-26-add-vector-store/workflow.md#人工签收与交付候选)还明确记录当时先不部署。现有材料不足以给这批能力确定正式发布日期，未据包版本、路线图或归档日期编排发版，也未推断线上状态。待发布暂为空。

- 比对 [SQLite 迁移](../../../../src/server/db/migrations.ts#L367-L409)、[旧确认场景](../2026-12-29-switch-active-after-sales-flow/specs/visitor-exchange-request/spec.md#scenario-旧确认升级与回读)和[运维边界](../../../../docs/guides/operations.md#订单明细迁移与版本边界)。区分旧订单映射、办理版本及切换提议，保留未提交摘要重核、已成功确认回读、备份与有写入时前滚的条件。
- 对照各条归档的提案、采用决定或实测记录。展示从带出处的政策问答到工具授权、退货、人工接待及评测的变化，未把合成样本当作线上指标。首页直达正文，根指令新增一条维护约定。
- 初查发现根目录新增文件会触发结构检查漏登，已在首页折叠索引补充唯一主条目。同时更新根指令的索引适用范围和首页对根指令职责的说明。未调整检查程序或 CI。

### 6.3 增量实测

相对 5.2 的候选 `7edd27e2`，仅新增根目录日志，修改首页、根指令和本 Change 的提案、设计、规格增量、任务及本记录。共 1,123 个拟交付文件。按 5.1 的算法排除任务及记录后，1,121 个文件的摘要为 `3566a24ca087a1d461abab631ce577af4e6b03057e6f6e2c63f2f777ab8596c8`。

| 验收范围 | 结果 |
| --- | --- |
| AC12、AC13 | 本机 Chrome 离线渲染首页与日志。核对 13 个链接目标，含 11 处归档日期对应关系。经日志一次跳转可查备份与恢复限制。 |
| AC14 | 内存副本先登记重要功能和关键修复，跳过纯文档调整。模拟只发布功能，核对发布节的日期、里程碑、交付 SHA 和唯一条目。修复仍在待发布，空分类消失，历史正文不变，演练值未写入候选。 |
| 导航与相邻约束 | 重走首页原 10 个入口、169 个旧锚点，复做报告单处调整、换货确认和只读权限核对。CodeGraph 块不变，根指令未引入手动工作流、分级或源码清单。 |
| 机械检查 | 工作树与仅含拟交付文件的临时 Git 副本均通过结构和文档检查，354 个主条目、107 份现行文档。103 条历史归档引用问题仍单列。原导航两套 CLI 测试、部署文档和评测覆盖测试合计 4 文件 33 项通过。严格规格校验与 Git 差异检查通过。 |

本次只改 Markdown。按[产品验证范围](../../../product-scope.md#按影响选择验证范围)复用第 5 节仍有效的代码、依赖、构建、容器和离线评测证据。未重跑全量业务测试、构建、容器或模型评测，未核查线上环境。

### 6.4 独立增量验收

**独立增量验收通过。** 由前轮独立验收者复算 1,121 个文件的摘要，与 6.3 完全一致。独立渲染首页与日志，逐项核对 AC12 的两次迁移和恢复边界、AC13 的 13 个落点及 11 处归档日期，按 AC14 在内存中复做部分发布，确认历史区逐字不变。重新核对原 10 个首页入口、169 个旧锚点、两条导航命令、换货回归、技能权限及唯一正文，AC1、AC2、AC6–AC10 通过。其余沿用 5.2 的独立结论。方案、任务与规格一致，未发现剩余阻塞。未执行真实发布，未核验线上版本。

## 7. 人工签收

2026-12-29，用户确认“行，验收通过吧”。本次签收覆盖文档目录重组、根指令精简、导航与引用检查、更新日志及升级提示，合计 19 项任务、AC1–AC14。

签收前按第 5.1 节方法复算 1,121 个文件，完整摘要与第 6.3 节的 `3566a24c` 候选一致。签收对象为 `codex/docs-layout` 工作树中的本地候选，基线为 `b54a6e5`。本次仅记录签收，未提交、推送、归档或上线。

## 8. 交付与归档

2026-12-29，用户在人工签收后授权归档、提交和推送。复算第 6.3 节的候选摘要一致。GitHub 实施提交 [fbf5759](https://github.com/jimchou-h/shopcare-agent/commit/fbf5759d2fb5f27a78a3ceb724890a37647f960c) 包含 58 个文件，基于 `b54a6e5`，不含其他工作树的并行修改。该提交与本地实施提交 `eae625b` 的 Git 文件树一致。

[导航主规格](../../../specs/project-navigation/spec.md)保留原有五项要求，同步已签收的三项修改和三项新增要求，合计 11 项。更新路线图、归档内相对链接和交付状态，保留前轮同名归档。本轮为文档整理，无新增产品发布条目，不涉及部署。
