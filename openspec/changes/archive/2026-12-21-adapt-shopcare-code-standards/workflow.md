# 交付与验收记录

## 规划（开工前）

- 级别 L2。开发依赖和工程入口跨目录变化，可回退，不改变业务、权限或 AI 语义。按[任务](tasks.md)跟踪，无 GitHub 票，一轮独立规格验收。
- 已确认范围为“先写文档，不开发”。建议开发范围为三个目录、只读检查、最小规则覆盖、诊断分组与重建基线。未决决策是是否批准这一范围及后续安装项目开发依赖，影响 1.1 起的全部实施。新增 CI 阻断和批量修复不在此次确认范围。
- 旧候选 `c54baa2` 的数字和缺口见[设计](design.md)。实施前核实真实父版本和工作区，保留既有 README 与 .trae 改动，不依赖个人文件交付。
- 1.1 → 2.1 → 2.2 → 3.1 → 3.2。共享包清单、配置和导航入口串行整合。配置确定后可并行复核三个目录的夹具与诊断，指定一人汇总，不重复全检。角色和 AC 见各任务。

## 计划验证

1. 开发期按任务跑隔离样例与定向检查。最终候选使用 Node 24、pnpm 10，执行 `pnpm install --frozen-lockfile`，逐项执行三个检查入口。按 L2 做一次项目质量审查，复用同范围报告，个人工具缺失不影响仓库独立使用。保留退出 1 的具体诊断，工具失败、漏扫未解释或必验缺证不能判为通过。
2. 整合时执行 `pnpm typecheck`、`pnpm test`、`pnpm check:structure`、`pnpm build` 和本变更 OpenSpec 严格校验。核对[现有 CI](../../../../.github/workflows/ci.yml)同候选的 Docker 构建、受限模式冒烟及无 Key 固定评测。未执行项单列，不以旧版结果抵扣。无需浏览器、线上环境、真实模型、付费服务或独立 AI 留出集。
3. 未参与开发的验收者按[规格](specs/project-code-quality/spec.md)核对正反例、存量保护与脚本覆盖。P0/P1、必验失败或缺证阻塞，其他项按影响记录。独立复验只补受影响路径。

## 实际进度

2026-12-21 用户确认“按最新的 unified-dev-workflow 开始开发”。执行本地任务、开发依赖安装和验证。未授权开票、提交、推送、发布或归档，待人工签收。

### 候选与复现

基于 `c54baa203fe769ec47c5619e73b68de5363780c8`，工作区增量见当前仓库。运行候选指纹 `76e3bc7024bc579a48014b2a585c28f5a657462def206aa118c51e544c803732`，依次拼接 package.json、pnpm-lock.yaml、eslint.config.cjs、.stylelintrc.cjs、tsconfig.scripts.json、scripts/lint.mjs、tests/quality-cli.test.ts 的路径、NUL、去 CR 的文件内容、NUL 后计算 SHA-256。说明文件单独校验。规格为本目录 [project-code-quality](specs/project-code-quality/spec.md)。

未将原有 README 空白差异、.trae/ 和验证中出现的 docs.rar 纳入候选。原工作树的根目录压缩包触发导航漏登，保留文件不加豁免，以 HEAD 导出叠加本次差异复核交付范围。

### 1.1 至 2.2 实测

- 原项目缺少 `lint:src` 命令。新增本地依赖和三个只读入口。首次实际加载 React Hooks 7.1.1 时，依赖树复用的 zod-validation-error 3.5.4 不导出 /v4。仅将该插件的子依赖固定到兼容的 4.0.2。冻结安装通过，隔离副本禁用安装脚本也能检查。ESLint 9 的弃用提示及既有 Promptfoo 传递依赖 peer 警告保留，未升级应用栈。
- 旧配置下 `scripts/build-products.ts` 第 0 行报项目归属错误，单独按不允许 TS 扩展名的配置编译在第 16 行复现 TS5097。专用 noEmit 项目通过，未放宽应用配置。用 lintText 在商品脚本副本首行注入 debugger，准确命中第 1 行，无数据库写入。
- 环境反例中浏览器可用 document，误用 process 报错；共享模块中 document、process 均被识别；Node ESM 可用 process，拼错的 proces 和未导入的 require 仍被识别。`NodeJS` 仅在 Node 的 TS 范围显式识别，`tests/setup.ts` 保留 window 守卫。
- [回归测试](../../../../tests/quality-cli.test.ts)检查干净、错误、空范围、样式引擎失败优先、检查前后快照及相同错误总数下的文件替换。混合样例中多行对象无尾逗号诊断，TS 第 4 行、CSS 第 1 行和 MJS 第 2 行的错误保留。
- 独立验收首次复现 `src/lib/probe.css` 漏扫。显式清单和样式选项结合后，两处 CSS 都能定位。入口调整依据见[设计](design.md)。同一轮针对该问题补验。

### 3.1 取证与复核

在隔离副本里，用上述父版本的三个目录、相同 Node 24.9.0、pnpm 10.28.2、锁定依赖和范围，先按默认 CLI、再按执行环境、最后仅调整多行尾逗号。单元格为错误数 / 警告数。

| 范围 | ESLint / Stylelint | 默认 | 按环境 | 多行风格 |
| --- | --- | --- | --- | --- |
| src | 157 / 2 | 1786 / 399 | 1728 / 399 | 295 / 399 |
| tests | 197 / 0 | 4549 / 522 | 4466 / 527 | 999 / 527 |
| scripts | 77 / 0 | 1326 / 358 | 1147 / 365 | 391 / 365 |

各阶段非零引擎为 completed，零文件引擎为 empty，Markdown 均无输入。默认的一个商品脚本未完成解析，修正后额外暴露一处尾逗号。运行时环境和解析覆盖同时变化的诊断未逐条归因。最终再处理 TS 命名空间与测试 setup，新增脚本和测试各一个，以三个项目 JSON 入口重建独立基线。各目录数字见[操作指南](../../../../docs/operations.md#编码规范检查)。每份输出都由 project-quality report 复核结构、状态和计数。旧基线未覆盖，新基线为本地忽略目录 `reports/quality-adapt-3/baseline-76e3bc70/` 的三份汇总，团队可按操作指南复跑，无需该目录。

| 路径与规则 | 复核判断与跟进 |
| --- | --- |
| `src/server/policy/collect-candidates.ts:449` · require-atomic-updates | 等待重排后以 outcome 回写 routeState。尚无并发覆盖的复现，保留告警，后续追踪状态对象是否在并发分支共享 |
| `src/web/handoff/handoff-composer.tsx:70` · react-hooks/refs | 关单界面渲染时读取 lastAttempt.current 以显示核对按钮。需以待发送、断联、关单组合验证视图一致性，单列跟进 |
| `src/server/orders-mcp/client.ts:1` · import/no-unresolved | 本机 require.resolve 能找到 SDK 入口，类型检查及订单冒烟成功，倾向解析器差异。保留告警，后续单独比对 ESM 与解析器条件 |
| `src/server/tracing/attributes.ts:486` · 无规则编号 | 复查为已失效的 no-control-regex 禁用注释，非解析错误。保留到对应源码维护时处理 |

### 3.2 整合检查

- 实测入口为 `pnpm install --frozen-lockfile`、`pnpm typecheck`、`pnpm test --maxWorkers=3 --minWorkers=1`、`pnpm check:structure`、`pnpm build`、`pnpm eval --run-id=quality-c54baa2 --out=reports/eval/promptfoo` 及设计中的三个 JSON 命令。安装利用本机离线存储。CLI 改为显式清单后重新验证冻结安装、类型、构建、三个目录扫描和受影响的 `tests/quality-cli.test.ts`，复用未受影响的业务测试。两份新增代码均无规则诊断。

- 冻结安装、三项 TypeScript 项目检查、构建通过。第一轮受限环境无法建立临时 Git 仓库或改名，改在本机全检。全量 1,821 通过、2 失败、2 跳过。两个失败分别是空环境变量覆盖测试配置和临时 SQLite 文件占用。移除空变量并串行复核相关文件及规范夹具，56/56 通过。跳过的两项为未提供专用 Redis 地址的可选集成测试。入口调整后另测规范夹具及类型检查。
- 固定评测 intent 15/15，policy 11/12 通过，0 失败，1 待复核。`policy-ambiguous-01` 期望证据不足、实际引用换货期限。与旧版同题集 `ce1fb56d5464` 的待复核位置一致。未调用真实模型。
- Docker 直接下载遇到连接重置。使用临时代理和较低下载并发的构建输入，保持锁文件及应用编译、运行步骤不变，隔离容器在回环端口 18973 的受限预置模式冒烟 12/12 通过，已清理该测试项目。镜像构建开始后更换了三个 lint 脚本的调用方式，未改变依赖、构建命令、应用源码和运行命令。此证据限于应用镜像行为，不等同于最终 GitHub CI 已运行。

### 技术结论

独立验收者以原夹具复验，ESLint 和 Stylelint 各检查两个文件。lib 与 web 下的 JS 和 CSS 均在第 1 行命中对应规则，退出 1 且运行错误为空。文档取证缺口已补齐。最终交付副本 `pnpm check:structure` 通过，270 个文件与索引对应。OpenSpec 严格校验通过。

本地技术验收通过，包含上述定向复验和环境例外。技术验收时原工作区另有未登记的压缩包，未纳入交付。未执行线上验证、真实服务评测或远端 CI。

## 人工签收与归档（2026-12-21）

用户在技术验收后确认提交、推送和归档，按当前候选签收。复核七个文件指纹与验收版本一致，当前工作区结构检查通过（270 个文件）。已同步[主规格](../../../specs/project-code-quality/spec.md)，按任务交付，无关联工单。远端交付以 Git 记录为准，未部署。
