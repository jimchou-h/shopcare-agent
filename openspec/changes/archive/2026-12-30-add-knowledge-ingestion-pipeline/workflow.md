# 开发与验收

2026-12-29，UW --native，L2 无票。候选以远端 `0c39053` 为父版，在同级 `shopcare-knowledge-ingestion` 工作树的 `codex/add-knowledge-ingestion-pipeline` 分支开发。原规划通过 strict 校验，主目录保留原稿。

按[产品验收基线](../../../product-scope.md#按影响选择验证范围)核对“查商品资料”“问政策”及使用版本化证据复现结果。此次操作入口为离线 CLI 和脚本消费契约。1.1 由主控实施，1.2 商品和 1.3 活动指南由不同原生实施者负责；主控串行整合清单、公共契约与项目导航，再做 1.4 和整合检查。验收者从干净临时输出目录独立复测 AC1–5。

本轮授权覆盖本地改动、合成数据、项目检查与本地隔离冒烟。切分基准由后续窗口读取完整快照。真实供应商调用、远端写入、提交推送、归档与上线待授权。

## 候选与长期回归

四项实施完成。v1 包共 14 篇，七类各 2 篇。政策、说明书、操作指南、自由长文的最长篇分别为 2270、2528、2362、2273 码点。跨平台复核发现三篇材料使用 CRLF，统一为 LF 后重新冻结并复验。

- v1 摘要为 `7e8230ff11e94806b0dbd4a5eed97e38e89bb64c6e52363e20f84ebefcc8365b`。快照在本工作树 `reports/knowledge/v1`，版本锁在 [snapshot.sha256](../../../../content/knowledge/v1/snapshot.sha256)。
- 候选文件清单摘要为 `52e66ac91f364ceae73ba1e038917dd0b73a48e5fd94038c6599053870a4e6c6`。该清单覆盖实际改动文件，不计本记录和任务进度；清单与验证日志在本工作树 `reports/knowledge-verification`。
- CLI、区间、商品、时效、摘要验证、失败聚合、并发和恢复回归随 `pnpm test` 执行。定向 6 文件 63 项通过，包含正式政策与商品目录回归。
- 本地 `pnpm lint` 零错误，类型、构建、结构 362 文件、文档 109 份、OpenSpec strict 均通过。文档检查仍报告 103 项历史归档链接问题。
- Windows 首轮全测 2593 通过、15 失败、14 跳过。在相同候选上切换 GNU tar 并单 worker 复测三个既有安全套件，45 项通过；向量 Compose 用 LF 检出条件复测，40 项通过，测试后恢复原工作区字节。首轮全部 15 个失败项均通过复测，未重跑单次全量绿灯。
- 离线默认评测执行 27 项，intent 15/15、policy 11/12 通过，1 项待复核。真实模型与留出集未运行。
- 默认 Dockerfile 的 NPM 依赖下载遇到连接重置。用同锁文件缓存离线安装 Linux 运行依赖，并复制当前应用构建产物，受限模式冒烟 11/11，核实实验目录不进入运行镜像。测试容器、卷、网络、临时镜像及依赖缓存副本均已清理。默认 Dockerfile 的联网依赖安装仍待复验。

## 独立规格验收

本地空白原生会话以 UW 建议的 `gpt-6.1-terra / high` 派发，独立核对两项需求、AC1–5 和 4/4 任务。首次两位实施者使用宿主继承配置，开派时漏做 UW 的显式选模检查。

验收者从空输出目录完成两次构建、逐篇来源与完整区间回读、全部块的起始物理行检查、活动日期边界、商品表头与跨行字段、坏批次聚合、旧版回读和中断恢复。独立回归 5 文件 29 项通过，未发现 P0/P1 或规格偏差。中断使用暂存目录模拟。独立轮未做抓包和普通问答，主控的离线测试守卫与 Linux preset 冒烟分别覆盖执行边界及正式出处。

验收探针的临时目录仍占 316360 字节（29 文件），位置为 `%TEMP%/knowledge-verify-01ba37bf-a774-45f8-a346-6b1594742330`。自动审批在启动前拒绝 PowerShell 递归删除，理由为 `blocked by policy`。目录已停写，仅含合成资料、快照及探针。工具也以 `blocked by policy` 拒绝移除隔离工作树中临时建的 Promptfoo `drizzle` junction。它保留在 `node_modules/promptfoo/drizzle`，指向同一工作树内的已安装迁移文件。

收尾回查确认 Docker 容器、卷和网络均已释放。需人工处理的两项均为本轮生成资源。验收临时目录内有 29 个合成文件、无链接，可将该目录移入回收站。Promptfoo 项为 junction，若后续复跑评测可保留；清理时只移除工作树中的 `node_modules/promptfoo/drizzle` 链接，保留 `node_modules/promptfoo/dist/drizzle`。收尾核销以临时目录和待移除链接实际消失、迁移目标仍存在为准。冻结快照及交付日志保留在工作树的 `reports/`。

## 交接

2026-12-29 用户已人工签收窗口 B 本地候选，要求将本记录、v1 摘要与串行合并清单回传主窗口，由窗口 C 接续切分基准。提交、推送、归档和上线暂缓。清理事项沿本记录单独核销。

窗口 C 可调用 [openSnapshot](../../../../scripts/knowledge/snapshot.ts) 与 `readSpan`。输出根传本工作树的 `reports/knowledge`，摘要使用上文完整 v1 值。消费的是已冻结的 14 篇资料，可在 C 的独立工作区留存快照副本。

合并时串行整合 `package.json`、`README.md`、`AGENTS.md`、`ARCHITECTURE.md`、`openspec/roadmap.md`、`.gitattributes` 和 `.dockerignore`，核对 `docs/guides/development.md` 与 README 职责索引的引用。锁文件沿用父版。已签收候选保留在隔离分支的工作树中。
