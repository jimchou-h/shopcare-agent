# 实施与验收记录

## 开工基线

- 2026-12-28，UW V7.5.0 --native，L2 无票。主工作区与文档分支起点为 92a512069baab846edfbe987c9d2a98e6456044b。隔离分支为 codex/reorganize-project-documentation。
- 从开工时主工作区复制 README、AGENTS、ARCHITECTURE、Agent 设计索引、Milvus 入门、产品目标、路线图和本 Change 制品。架构和 Milvus 入门两份未跟踪文件纳入本候选。其他三个并行 Change 留在原工作区。
- Node 24.9.0、pnpm 10.28.2。复制后旧版 pnpm check:structure 通过 348 项。

| 首页问题 | 开工路径 |
| --- | --- |
| 本地预置启动 | 快速运行 → 操作指南「开发模式（热更新）」 |
| 项目测试 | 继续了解 → 测试与构建 → 操作指南「检查」 |
| HTTPS 流式代理 | 继续了解 → Docker 部署 → 页内寻找「开放 HTTPS 入口」 |
| Trace ID | 继续了解 → 按 Trace ID 定位 → 追踪指南 |
| 离线快速评测 | 继续了解 → Promptfoo 快速回归 → 操作指南「客服评测基线」 |

## 旧书签和入链

位置为开工时快照。迁移后以原标题回放。

- 项目结构与导航
- 业务阅读路径
- Docker 部署
- 订单明细迁移与版本边界
- 服务器受限验收
- 开放 HTTPS 入口
- 本机构建后运行
- 开发模式（热更新）
- 模型与回答链路配置（默认简化版 C）
- 生产构建
- 政策语料维护
- 检查
- 编码规范检查
- 请求追踪（排障）
- 未解决反馈
- 在服务器查看
- 复核与同题验证
- 保留与回滚
- 客服评测基线
- 公开扩展开发集
- 真机政策回答复核
- 政策语义复核
- 政策固定回归（独立评测方）
- 新增同类题的最小步骤与例外要求
- 政策向量后端严格评测
- 离线向量库基准
- 离线向量基准证据维护规则
- 新增评测套件的扩展原则

- AGENTS.md:26 → docs/operations.md
- AGENTS.md:74 → docs/operations.md#订单明细迁移与版本边界
- AGENTS.md:79 → docs/operations.md#离线向量库基准
- AGENTS.md:106 → docs/operations.md#编码规范检查
- AGENTS.md:109 → docs/operations.md#客服评测基线
- AGENTS.md:109 → docs/operations.md#新增同类题的最小步骤与例外要求
- AGENTS.md:110 → docs/operations.md#新增评测套件的扩展原则
- ARCHITECTURE.md:14 → docs/operations.md#新增评测套件的扩展原则
- ARCHITECTURE.md:28 → docs/operations.md#未解决反馈
- ARCHITECTURE.md:29 → docs/operations.md#新增评测套件的扩展原则
- ARCHITECTURE.md:35 → docs/operations.md#订单明细迁移与版本边界
- README.md:11 → docs/operations.md#开发模式热更新
- README.md:38 → docs/operations.md#开发模式热更新
- README.md:48 → docs/operations.md#项目结构与导航
- README.md:50 → docs/operations.md#开发模式热更新
- README.md:50 → docs/operations.md#docker-部署
- README.md:50 → docs/operations.md#订单明细迁移与版本边界
- README.md:51 → docs/operations.md#未解决反馈
- README.md:52 → docs/operations.md#检查
- README.md:53 → docs/operations.md#客服评测基线
- README.md:53 → docs/operations.md#公开扩展开发集
- README.md:53 → docs/operations.md#新增同类题的最小步骤与例外要求
- README.md:53 → docs/operations.md#政策语义复核
- README.md:54 → docs/operations.md#离线向量库基准
- README.md:75 → docs/operations.md#检查
- docs/agent-design/07-可观测性与评测/Promptfoo与评测指标.md:58 → ../../operations.md#公开扩展开发集
- docs/agent-design/07-可观测性与评测/Promptfoo与评测指标.md:66 → ../../operations.md#新增同类题的最小步骤与例外要求
- docs/agent-design/07-可观测性与评测/评测集设计与数据治理.md:21 → ../../operations.md#新增同类题的最小步骤与例外要求
- docs/agent-design/08-工程与部署/Docker部署与CI.md:69 → ../../operations.md
- docs/agent-design/README.md:3 → ../operations.md
- docs/shopcare-knowledge.md:3 → operations.md#项目结构与导航
- docs/shopcare-tradeoffs-and-evaluation.md:180 → operations.md#公开扩展开发集
- docs/technical-debt.md:9 → operations.md#新增评测套件的扩展原则
- docs/technical-debt.md:21 → operations.md#离线向量基准证据维护规则
- docs/tracing.md:50 → operations.md#未解决反馈
- docs/tracing.md:106 → operations.md#客服评测基线
- docs/vector-store.md:3 → operations.md

## 任务 1–4 自测

| 范围 | 实测结果 |
| --- | --- |
| AC1 首页路径 | 5 条入口均找到对应步骤。预置模式可核对启动摘要；测试可定向复跑；HTTPS 缓冲可检查事件与 Trace 时序；Trace ID 可回查请求；评测可从终端结论定位本次报告。 |
| AC2 旧书签 | 基于父版重新提取 28 个章节锚点，逐一回放。19 个迁出章节各转向一次，9 个保留正文。开工时记录的 37 次现行入链已用候选复核。 |
| AC3 退货与引用 | 工程速查和幂等专题均可到现行退货规格、提交存储的 `submit` 和同单 N1、N2 回归。17 项退货确认回归通过。N1、N2 各产生独立编号，重试 N1 保持原回执，总写入仍为两笔。同一明细的退换货仍互斥。HTTPS 引用落在代理设置，改写和 Milvus 引用落在归档依据。 |
| AC4 单处维护 | 临时干净副本只修改客服评测的「查看本次报告」。从首页快速集、操作指南顶部、Promptfoo 设计笔记、操作指南旧评测书签四处读到同一更新。已恢复副本，复核候选无演练文字。改写机制、用户决定与历史量测分别可在设计笔记、产品目标和复盘中核对。 |
| AC5、AC6 CLI | 导航定向回归 19 项通过。混合错误逐行定位，修复后为零，文件内容和 Git Index 一致。空扫描、非 Git 目录、不可解析文本、仓库外引用和失效归档落点都会失败。干净副本注入仅本机目标，文件缺失和被忽略但存在时均返回 1。原结构检查继续检出漏登、重复、空职责及大小写问题。 |

- `pnpm check:structure` 通过 350 项。工作树与干净副本的 `check:docs` 均通过，扫描 95 份现行 Markdown，103 处归档内部问题单列。完整输出留在候选旁的 `check-docs-prelint.log` 与 `check-docs-clean.log`。
- 本地 Markdown 渲染核对 7 页的表格、折叠索引、列表和代码块，确认 Mermaid 围栏保留。GitHub 实际页面和 Mermaid 图形留给整合验收。
- `pnpm eval --run-id=docs-prelint --out=reports/eval/docs-prelint` 退出 0。回读 `reports/eval/docs-prelint/docs-prelint/summary.json` 及两套报告。离线夹具执行 27/27，意图 15/15，政策 11 项通过、1 项历史歧义诊断待复核，26 道必测均通过。两套件执行通过，均未配置质量门槛。报告保存在 Git 忽略目录。
- `openspec validate reorganize-project-documentation --strict` 通过。新增及修改的导航脚本和新增测试通过定向 ESLint，零错误、零警告。Git 跟踪清单中无本地面试、个人归档或记忆材料，Git 和 Docker 忽略规则覆盖对应目录。
- 依赖恢复期间默认 pnpm 缓存的 tinyexec 内容与模块导出不一致，初次 Vitest 未能启动。镜像连接失败后从 npm 官方包源将锁定依赖恢复到独立 pnpm 存储，定向测试和离线快评正常完成。

## 暂停与恢复

- 当前 main、本地 origin/main 引用与 Lint 专项 worktree 的 HEAD 仍为 `92a5120`。文档候选停在任务 4.2 完成之后，保存在专用 worktree 中。目录旁的 `shopcare-docs-prelint-candidate` 仅包含拟交付路径，文件内容清单为 `shopcare-docs-prelint.sha256`。
- 恢复条件为可读取并核实 Lint 实际交付版本。按共同父版逐文件整合 README、AGENTS、操作指南、package.json、锁文件、结构检查与 CI。将新版编码门禁的使用说明接到开发指南，保留旧锚点和两项导航门禁，重查受影响的源码、图表和文档落点。
- 5.1 在整合后的干净候选执行，包含届时的 lint 门禁、类型检查、全量测试、构建、受限容器冒烟、离线快速评测和路径回读。5.2 由无历史的独立原生会话按 AC1–AC6 取证。人工签收待这两步完成。

## 整合候选

- 恢复依据为 Lint 实施提交 `df2759b` 与归档交付版 `7eb942b`。按本机 UW V7.5.5 `--native` 接续。核对 `92a5120` 文档暂停候选的文件摘要后，在以 `7eb942b` 为 HEAD 的隔离 worktree 落入文档差异。
- CI 继续在冻结安装后执行 `pnpm lint`，在原结构检查处增设 `pnpm check:docs`。保留 Lint CLI、扫描器及规则，合并 README 职责条目、AGENTS 指引与 package 命令。锁文件承接文档检查所需开发依赖，Lint 交付版与共同父版的锁文件相同。新版编码规范说明放在开发指南，原操作指南锚点保留。路线图引用实际交付归档。
- 复核 Lint 影响的 7 处现行源码行号引用。校正向量检索、退款阶段、脱敏和退货超时链接；启动与订阅代码位置仍对应。主工作区、Lint worktree 及其他并行 Change 的文件保持原样。
- 当前候选 1093 路径，40 项变更。可复核清单 `shopcare-docs-integrated.sha256` 包含 1091 个内容路径，任务进度和本记录另计。清单 SHA-256 为 `14030e6b5f9497f9b23521b447fdc73718e0521880dbd9028bbe013730518619`。干净文件副本、变更清单和完整验证输出位于 worktree 同级目录。

### 整合验证

| 检查 | 结果 |
| --- | --- |
| 本地依赖 | Node 24.9.0、pnpm 10.28.2，独立存储离线冻结安装通过 |
| Lint | 统一入口退出 0，src、tests、scripts 三组均零错误。现有警告分别为 280、653、782；新增导航脚本和测试没有诊断 |
| 导航与规格 | 干净副本 `check:structure` 351 项、`check:docs` 95 页通过，归档历史引用问题单列 103 项，OpenSpec strict 通过 |
| 阅读路径 | Chrome 本地 Markdown 预览，1440×900 和 390×844。复走五条首页路径、28 个旧章节锚点、19 处一步转向，实点折叠索引并渲染两张 Mermaid SVG。四入口单处更新演练通过，副本已恢复。GitHub 托管渲染未执行。 |
| 类型检查和构建 | Windows 类型检查和生产构建通过。Linux 利用已交付镜像的锁定依赖离线重编译候选，通过。Vite 保留入口包体积提示。 |
| 受限容器 | Compose 项目 `shopcare-docs-7eb942b-8a65bb75` 使用随机回环端口、合成配置及本次新卷，回读应用与 MCP 镜像均为本次构建。冒烟 11/11，容器、网络和卷已清理。 |
| 离线快评 | 默认 fixture 模式，26 道必测全通过，1 道历史诊断待复核。两套件执行通过，均未配置质量门槛。回读位于本地忽略目录的汇总及两份报告。 |
| 交付边界 | 对照 Git 文件清单、Git 忽略和 Docker 构建忽略规则，个人目录、评测报告及本地数据库排除。现有 Lint 门禁、正式业务代码和冻结数据沿用交付版。 |

初次 Windows 全测遇到系统 tar 无法解包中文路径、CRLF 使 Compose 文本断言失败和 Promptfoo 默认配置目录不可写。按 CI 的 LF 文件内容、Git 自带 GNU tar、单独的 Promptfoo 状态目录与两 worker 重跑。Git 内容差异范围一致，测试断言沿用。

最终 Windows 全测 `pnpm test --maxWorkers=2` 退出 0，241 个测试文件通过、4 个跳过，2541 项通过、14 项跳过。环境专项沿用默认跳过条件。日志为 `docs-integrated-test-retry.log`。回读候选内容逐文件与清单一致，5.1 完成。

## 独立规格验收

UW V7.5.5 的原生角色表默认使用 `gpt-6.1-terra`、`high`。首轮会话继承了主会话配置，已停止并排除其结果。采用指定角色配置新建无历史会话 `spec_acceptance_terra`。初判前只提供需求、AC、候选、必要工具与环境。

| 验收项 | 独立实测 |
| --- | --- |
| AC1 | 在本地 Chrome 从首页点入预置启动、项目测试、HTTPS 流式代理、Trace ID 和离线评测。五个入口均到达对应步骤，能区分检查的成功信号、失败去向和真实服务条件。 |
| AC2 | Chrome 实测开发模式、客服评测、追加题目、离线向量基准和编码规范的旧书签，原锚点可达，各有一步直达新正文的相对链接。 |
| AC3 | 从工程速查和 Agent 设计笔记打开现行退货规格、提交事务的 `submit` 与同单双明细回归。核对先回读原操作、首次按明细查互斥，以及 N1/N2 两个编号、重放 N1 与总数二的断言。独立轮核对落点及内容，行为回归由 5.1 全测实跑。 |
| AC4 | 在独立临时副本仅改报告查看章节，Chrome 从首页、操作指南、Promptfoo 设计笔记与旧书签四处均读到同一标记。判分说明和历史依据仍能单独查阅。 |
| AC5 | 自建七行混合夹具一次报告第 2–7 行的六项错误，修复后返回 0。中文、同页和显式锚点、空格路径及代码示例通过。Git 暂存状态和文件摘要一致。 |
| AC6 | 有效归档落点通过，历史内部失效单列，现行引用缺失归档目标时失败。结构检查反例同时检出漏登、重复和空职责。外链夹具在拦截 fetch、HTTP(S)、TCP/TLS 和 DNS 的护栏下退出 0，未记录网络调用。显式 fetch 正控触发护栏。 |

独立会话复算工作树和干净副本的 1091 项内容摘要，与同一清单一致。原始证据为候选旁的 `terra-browser-evidence.txt`、`terra-cli-evidence.txt`、`terra-rehearsal.mjs`、`terra-net-guard.mjs` 和 `terra-hash.mjs`。主控复核 Git 清单和变更范围，无额外交付文件。独立结论通过，未发现阻塞缺陷，任务 5.2 完成。

独立验收完毕时待人工签收。GitHub 托管渲染、真实模型与线上环境专项未执行。区分本候选与正式交付，主工作区原有改动及两个专项各自的 worktree 均保留。

## 人工签收

- 2026-12-28，用户确认验收通过，授权在隔离 worktree 提交、推送并归档，暂不部署。对照签收候选清单复算 1091 个路径内容一致，核对计划的 40 项修改和空暂存区。

## 交付与归档

- 实施提交通过远端 GitHub 接口快进交付至 main，已回读 [`ba56312`](https://github.com/jimchou-h/shopcare-agent/commit/ba5631223cfd1446f91db9935b887b1765adba8d)。文件树 SHA 为 `1097f3031d58aa363809bec6415cf90da30e110b`，与已签收的本地实现提交 `fe82764` 一致。
- 主规格 `project-navigation` 保留原有五项要求，新增三项要求和 AC1–AC6。归档沿用原任务、设计、规格与验收记录。暂不部署。
