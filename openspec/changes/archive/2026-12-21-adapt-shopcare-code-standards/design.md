# Design

## Context

`c54baa2` 使用 Node 24、pnpm 10、React/Vite 与 Fastify。`pnpm typecheck` 依次检查根项目和服务端项目，`pnpm check:structure` 核对 README 索引。两者在试点时均通过。现有 CI 还运行测试、构建、Docker 冒烟和固定评测。

个人工具试点使用 Node 24.9.0、code-lint-fs 3.0.0 默认规则，以 `scan --json --include <目录>` 分开检查。工作区另有 README 和 .trae 变动，均不在扫描范围。以下汇总可独立阅读。

| 范围 | ESLint 报告文件 | Stylelint 报告文件 | 错误 | 警告 | comma-dangle |
| --- | ---: | ---: | ---: | ---: | ---: |
| src | 157 | 2 | 1786 | 399 | 1433 |
| tests | 197 | 0 | 4549 | 522 | 3467 |
| scripts | 77 | 0 | 1326 | 358 | 755 |

三个目录均退出 1。433 是报告中的文件计数，其中商品构建脚本解析失败。另有 348 条 `no-undef`，原因尚需按环境核对。没有逐条历史归属证据。上述数字仅作问题定位，不能用作固定预算。

## Goals / Non-Goals

**Goals:**

- 新成员冻结安装后能复现，检查结果可定位、可解释、可复核。
- 先证明覆盖，再让项目实际风格与工具一致，留下独立于本机的验证步骤。

**Non-Goals:**

- 不增加自研 lint 引擎、差异数据库、自动基线刷新、全仓格式化或 Git hooks。
- 不扫描根配置、政策语料、个人材料、归档、构建产物或私有评测集。根配置仍走原有类型、构建和导航检查。Markdown、提交规范及新的 CI 阻断策略另议。

## Decisions

### 1. 复用脚手架，保留仓库控制权

在根开发依赖固定 `code-lint-fs@3.0.0`，按实际引用直接声明兼容的 2.x ESLint、Stylelint 规则包、引擎及所需插件，pnpm 锁定解析结果。复用现有 TypeScript 与 React 版本，先核对 peer 冲突。禁止借升级业务栈消除安装提示。仅参考 `typescript/react` 与 `typescript/node` 的预览，手工组合最小配置，避免整套初始化改写 `prepare`、Husky、编辑器或已有脚本。

提供 `pnpm --silent lint:src`、`pnpm --silent lint:tests`、`pnpm --silent lint:scripts`，不串联短路。stdout 保留单个 JSON，提示走 stderr。0 表示无错误，允许警告；1 表示规则错误；2 表示检查故障或零有效文件。逐项收集，遇到 1 继续检查其他目录，不用 `|| true`。缺包或启动失败没有有效报告时按工具故障记录，不伪造 JSON。

实施中修订了入口。独立复验发现 3.0.0 默认 CLI 在文件发现和 Stylelint 加载时都忽略 `lib/`，同样的非法色值仅在 web 路径报告。只提供显式文件仍是 1/2。改由 [lint.mjs](../../../../scripts/lint.mjs) 将指定目录内的源码清单和 `stylelintOptions` 传给公开 Node API，复用其路径校验、引擎、报告和退出码。隔离回归同时断言两个路径。以项目命令为准，个人工具用 report 复核输出，避免默认 CLI 的范围差异。

### 2. 先修范围，再讨论规则

- 用受版本控制的文件清单加本次新增文件核对分母，按扩展名区分 JS/TS 系列、CSS 与其他文件。对照引擎状态和计数。用代表文件插入探针验证实际命中，不能从诊断文件列表反推全量覆盖。数量变动要逐项解释，尤其是解析失败、显式忽略和文件移动。
- 根 `tsconfig.json` 当前只收录 `scripts/eval`，且 `allowImportingTsExtensions` 为 false。`scripts/build-products.ts` 在注册 tsx 后动态导入 `.ts`。优先验证仅在根 noEmit 检查中纳入脚本并允许 TS 扩展名，核对是否意外放宽其他模块。若作用域扩大，改用脚本专属检查项目，明确接入 ESLint 和类型检查。不得修改 `tsconfig.server.json` 的发射范围、关闭 strict、将整个 scripts 目录排除或用默认项目吞掉解析失败。验证不执行商品导入。
- ESLint flat config 按 `src/web`、`src/server`、`src/shared`、`scripts`、`tests` 叠加。测试按实际 Node 或 DOM 环境处理，共享代码不给两套全局变量的并集。Node ESM 的 `process` 合法不代表 `require` 也合法。JS 保留未定义检查。TS 仅在证明类型检查覆盖后处理重复诊断。保留 .js 导入映射，先核对解析器再处理 `import/no-unresolved`。

### 3. 依据样例处理格式和风险

| 分类 | 核查方式 | 本轮决策 |
| --- | --- | --- |
| 格式 | 按目录抽取多行导入、对象、函数参数、TSX，并核查有效规则来源 | 优先适配尾逗号。例见 `src/server/address/flow.ts` 的多行导入。确有混用可对对应语法允许两种写法，保留其他规则 |
| 环境 | 对照 Node 全局、浏览器全局、TS 解析、模块解析的正反例 | 只修改已证实的环境差异。`no-undef` 不一律视为误报 |
| 人工复核 | 从实际命中中抽查异步写入、React Hooks、未解析导入，记录路径、规则、影响与判断 | 真实风险保留诊断并另列跟进。不得自动改写状态机、异步顺序、护栏或 Hook 依赖 |

首轮固定混合夹具放在隔离副本，其他违规不影响逐条断言。每段首行为第 1 行。

```text
src/shared/example.ts
1  export const example = {
2    enabled: true
3  };
4  debugger;

src/web/example.css
1  .example { color: #zzzzzz; }

scripts/example.mjs
1  const cwd = process.cwd();
2  proces.cwd();
```

期望对象末项不产生尾逗号错误，第 4 行命中 `no-debugger`，CSS 第 1 行命中 `color-no-invalid-hex`，脚本只在第 2 行命中 `no-undef`。两个目录都返回 1。另以匹配项目配置的干净、空目录、故障样例验证 0/2/2。损坏 Stylelint 配置且 JS 仍违规时以运行失败为准。

### 4. 同一份代码做两种验证

1. **配置效果**。在同一代码树、工具版本、依赖解析及范围下，对照默认、修正覆盖、应用风格覆盖三个阶段。每阶段按目录记录分母、引擎状态、错误与警告、规则差异、样例及未解释项。无法保持条件时并列展示差异，不宣称改善比例。至少证明商品脚本可检查且合法尾逗号样例不再误报。
2. **后续回归**。以最终配置新建基线。比较实际开发改动时，用同一规则重放基准和候选，结合 Git 改动、文件、规则和上下文定位。仅凭总量或行号不得归因。无需开发自动差异引擎。新配置导致原快照不可比时另存，禁止覆盖原结果。

团队在操作指南保留汇总、版本、命令和例外，个人报告留仓库外。原始 JSON 仅在隔离临时位置处理，不提交正文、绝对路径或环境信息。`project-quality` 可消费已有报告，已有同条件证据不重复全扫。

## Risks / Trade-offs

- 新依赖可能影响 pnpm 冻结安装及 Docker 构建层。核查依赖仅用于开发，不进入应用入口，复用仓库既有 CI。
- 首轮暂不强制零错误，仍需人工判断新增风险。已有必验项和 P0/P1 不因历史基线而豁免。后续若要新增阻断，先独立评估误报与执行时间。
- 回退时仅撤销本次引入的依赖、锁文件差异、检查配置、入口及对应文档，保留既有改动与旧基线。
