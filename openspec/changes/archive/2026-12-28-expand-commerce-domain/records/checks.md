# 整合全检

## 2026-12-28 交付增量

本机目录 `reports/commerce-accept-1228/`。Node 24.9.0，pnpm 10.28.2。typecheck、build、结构检查、OpenSpec strict 通过。排除未交付架构笔记后用暂存索引导出副本复核 347 个文件。首轮沙箱受目录联接 EPERM 和 Promptfoo 查询失败影响，停止该轮，改用 r4 的 UTF-8 解包、独立临时目录与独立 Promptfoo 配置，原生 `pnpm test --maxWorkers=3` 通过 240 文件、2537 项，跳过 4 文件、14 项，失败 0（native.log）。源码 lint 退出 1，父版 90 错误、302 警告，当前 90 错误、292 警告，变更行新增错误 0、警告 1（lint-delta-src.json）。测试目录、离线集、迁移与受限容器的既有结果见下方 r4，不把旧镜像当作新页面构建。未调用付费模型。

## 候选与复算

- 工作树父版 `6af737cd16f881153e2a8cb82446b305bda20a39`，Windows Node 24.9.0、pnpm 10.28.2。阶段一冻结了 1053 个路径，SHA-256 为 `5e29f63055730ae9badd9686346b1686dd2b514a7468e3d5ef0b89162324ea76`。
- 本机证据位于 `reports/commerce-integrated-6af737c/`。用 `node reports/commerce-integrated-6af737c/freeze.mjs verify --docker-context` 复算，摘要输入是固定父版和按路径排序的每文件原始字节长度及 SHA-256。同步变化的流程记录、任务勾选与测试创建的短期质量夹具不进入摘要。检查日志和本机模型配置位于忽略范围。
- Docker 使用清单拷贝生成干净上下文，单独记录镜像、两服务健康与冒烟结果。Windows 本机门禁与容器验证使用固定替身、公开题集和合成数据。浏览器证据由独立执行者登记。

## 阶段一

| 门禁 | 结果 | 证据 |
| --- | --- | --- |
| `pnpm typecheck` | 通过 | `typecheck.log`、`typecheck.exit` |
| `pnpm check:structure` | 通过，346 个文件一致 | `structure.log` |
| `pnpm build` | 通过，Vite 与服务端 TypeScript 均完成 | `build.log` |
| `openspec validate expand-commerce-domain --strict` | 通过 | `openspec.log` |
| CI 冻结对象 `8a7040db5c3c64e68f41e79944c633c7d2525b73` | 本地历史对象可解析 | `git cat-file -e '<ref>^{commit}'` |
| 默认离线 `pnpm eval --run-id=ci` | 执行通过，intent 15/15，policy 11/12。固定歧义题 1 条待复核，失败、执行错误和未执行均为 0。质量门槛未配置 | `eval.log` 与 `eval/promptfoo/ci/`，非回环网络守卫已启用 |
| `pnpm lint:src` | 非零，父版 90 错误/302 警告，候选 106/345。变更行上存在 15 项没有匹配父版证据的错误 | `lint-src.log`、`lint-delta.json` |
| `pnpm lint:tests` | 非零，父版 59 错误/668 警告，候选 90/713。变更行上存在 45 项没有匹配父版证据的错误 | `lint-tests.log`、`lint-delta.json` |
| Project Quality audit | 项目安装的 `code-lint-fs@3.0.0`。源码扫描 ESLint 171 文件、Stylelint 2 文件，106 错误/345 警告。测试目录首次扫描超时，降载复验完成，ESLint 257 文件、Markdownlint 3 文件，90 错误/713 警告 | `quality-src.log`、`quality-tests.log`、`quality-tests-retry.log` |
| `pnpm test --maxWorkers 6` | 2505 通过、32 失败、14 跳过，共 2551。文件 228 通过、12 失败、4 跳过，共 244 | `test.log` |
| 干净 Docker 构建、restricted Linux 冒烟 | 本机 Docker Desktop Linux 管道在普通沙盒中拒绝连接，等待主控授权 | 本轮隔离命令 `docker-smoke.ps1` |

### 复验与阻塞

- 情绪 A/B 回归 `emo-39` 与 `emo-40` 的业务对比在多个冻结版本失败。新增商品明细也携带每组会话独立的标识，原比较只归一单号等旧字段。修复应保留订单明细归属、产品、行序和真实业务差异的检查。实际父版同两题在三个版本共 6/6 通过，见 `baseline-emotion.log`。
- 反馈 v14 旧卷回归从现版本生成数据卷再删除 v15 账本，最高版本仍为 16。需用真实旧订单结构复现 v14 状态，并保留旧业务行、启动清理与凭据重放断言。实际父版同用例通过，见 `baseline-feedback.log`。
- Windows 系统 tar 解压冻结快照的 UTF-8 路径失败。独立本机 .NET UTF-8 解包器通过中文路径探针。替换后跑真实安全与三路对照测试，继续触发 `symlinkSync(..., 'junction')` 的 EPERM。相同操作在本机证据目录独立复现，完整复跑需要主控授权的本机原生环境。安全专项的受控超时也依赖冻结 A 快照，隔离 Promptfoo 配置后父版与候选均缺原生观测。
- Promptfoo 改用候选独立的 `PROMPTFOO_CONFIG_DIR` 后，默认目录相关的六个套件通过 43/43，恢复首轮失败中的七个用例。定向复验证据见 `test-promptfoo-recovery.log`。
- Lint 使用实际父版隔离源码与既有目录清单对照，以变更行和相同父版规则/源码证据归属。新增集中在购买动作、退货契约、退货存储，以及相应测试的对象换行、断言类型和三元表达式。项目脚本未改动，故本轮没有 `lint:scripts`。源码 audit 排除了未变的独立目录及过程生成文件，测试扫描用原生命令保留覆盖。

阶段一未满足全检。源文件修复后的候选须另冻，再关联对应命令和结果。

## 修复和复验候选

- 情绪 A/B 比较从当前访客实际持有的订单构建明细等价键，先断言明细归属和响应单号正确，再比较跨会话标识。冻结题集和模型快照沿用原版本。v14 反馈测试由真实 v15 订单夹具还原旧状态，保留反馈凭据与旧订单整行数据的断言，并验证启动时补齐 15、16 两次迁移。
- 修复阶段的定向测试通过 229/229，覆盖情绪 A/B、旧卷反馈、订单迁移、换货资格、提交持久化、会话接续和等待锁。换货组件另有 1/1 通过，核对所选明细出现在办理、确认和回执中。命令与完整输出见 `reports/commerce-integrated-6af737c/corrective-final.log`、`corrective-component.log`。
- r2 摘要为 `087f36a8f6cd537e71cd94c63b316e7f063d84162821c449d0fa3eb20ec92d11`。复验前 `src/server/returns/submission-store.ts` 和 `src/web/chat/customer-chat.tsx` 收到两处 lint 换行整理，重新冻结 r3。
- r3 父版为 `6af737cd16f881153e2a8cb82446b305bda20a39`，共 1053 个路径，SHA-256 为 `e23f72e2cd85d83ef085d02ead9210b6f5d4eae988916a3e1dc8a942cef5cc4f`。用 `node reports/commerce-integrated-6af737c-r3/freeze.mjs verify --docker-context` 复算工作树和容器上下文，r3 证据均在 `reports/commerce-integrated-6af737c-r3/`。

### r3 门禁

| 门禁 | 结果 | 证据 |
| --- | --- | --- |
| `pnpm typecheck` | 通过，应用、服务端、脚本三个 TypeScript 配置 | `typecheck.log`、`typecheck.exit` |
| `pnpm check:structure` | 通过，346 个文件一致 | `structure.log`、`structure.exit` |
| `pnpm build` | Vite 与服务端 TypeScript 构建通过。Vite 提示已有的分包大小警告 | `build.log`、`build.exit` |
| `openspec validate expand-commerce-domain --strict` | 通过 | `openspec.log`、`openspec.exit` |
| Git 检查 | 冻结安全对象可解析，`git diff --check` 通过 | `frozen-security-ref.exit`、`diff-check.exit` |
| `pnpm eval --run-id=ci` | 启用非回环网络守卫后执行通过。公开固定题 intent 15/15、policy 11/12，歧义题 1 条待复核，零失败、执行错误或遗漏 | `eval.log`、`eval/promptfoo/ci/` |
| `pnpm lint:src` | 父版 90 错误/302 警告，候选 91/292。唯一新增错误为 `src/web/chat/customer-chat.tsx:425` 的 `no-void`。同源文本的重复诊断按次数匹配，未改行优先消耗父版诊断 | `lint-src.log`、`lint-delta-src.json` |
| `pnpm lint:tests` | 父版 59 错误/668 警告，候选 45/661。唯一新增错误为 `tests/return-chat.web.test.tsx:68` 的 `@typescript-eslint/no-unused-vars` | `lint-tests.log`、`lint-delta.json` |
| Project Quality audit，`src` | CLI 成功完成分析，项目 `code-lint-fs@3.0.0` 报 91 错误/292 警告，ESLint 171 文件、Stylelint 2 文件 | `quality-src.log`、`quality-src.exit` |
| Project Quality audit，`tests` | 包装器 120 秒超时，重跑相同 CLI 入口 `scan --json --include tests` 后由技能校验 JSON。分析完成，45 错误/661 警告，ESLint 257 文件、Markdownlint 3 文件 | `quality-tests.log`、`quality-tests-native.json`、`quality-tests-native-report.log` |
| Windows 原生 `pnpm test --maxWorkers 2` | 2536 通过、1 失败、14 跳过，共 2551。文件 239 通过、1 失败、4 跳过，共 244。冻结快照、Promptfoo 受控安全、情绪 A/B 与反馈 v14 回归测试均通过 | `test-native.log`、`test-native.exit` |
| 无缓存 Docker 构建 | 退出 1。两个阶段均在下载固定版本的 pnpm 时遇到 npm Registry TLS 建连前重置 | `docker.log`、`docker.exit` |
| 复用依赖缓存的干净 Docker 上下文与 restricted Linux 冒烟 | 通过。按 CI 使用标准 Docker 构建，在相同清单和 Dockerfile 下重新编译候选，新 Linux amd64 镜像 `sha256:7d6dc07ad9c0c6af33a86cf635d1ed8313316e205c35c84d4137a064d6dd9a8d`。App 与 MCP 均健康，`pnpm smoke` 11/11，隔离容器、网络和数据卷清理完成 | `docker-cache.log`、`docker-cache.exit` |

原生全测在本机运行，使用合成数据、UTF-8 解包和独立测试目录，启动前实测目录联接可用。候选摘要在测试前后相同。唯一失败的 `.env` 优先级断言来自验证脚本：PowerShell 调用 `SetEnvironmentVariable(..., $null, 'Process')` 留下空字符串，遮挡了测试写入的合成值。用 `Remove-Item Env:` 移除变量后，以 r3 原文件定向复验 `tests/config.test.ts` 49/49 通过。脚本已在本机忽略目录修正，全量结果仍保留原始退出码。见 `test-config-clean-env.log`。

## r4 交付候选

- 父版 `6af737cd16f881153e2a8cb82446b305bda20a39`，1053 个路径，SHA-256 为 `594b0815b9b115766f5c3e37ed6697d113696e0f496ac36575f9d177d5c000e3`。证据在 `reports/commerce-integrated-6af737c-r4/`。用 `node reports/commerce-integrated-6af737c-r4/freeze.mjs verify --docker-context` 复算。
- r3 已完成两轮独立业务验收，见[规格验收](spec-review.md)及[对抗验收](adversarial.md)。r3 到 r4 只涉及 `src/web/chat/customer-chat.tsx` 调用表达式及 `tests/return-chat.web.test.tsx`、`tests/production-feedback.api.test.ts`、`tests/return-handoff.api.test.ts` 的 mock 签名和解构。四条代码路径保持原业务断言。原生全量脚本另行验证 PowerShell 语法和变量移除，脚本位于本机忽略目录。

| 门禁 | r4 结果 | 证据 |
| --- | --- | --- |
| `pnpm typecheck` | 通过，应用、服务端与脚本的 TypeScript 配置 | `typecheck.log`、`typecheck.exit` |
| `pnpm check:structure` | 通过，346 个文件一致 | `structure.log`、`structure.exit` |
| `pnpm build` | Vite 与服务端构建通过。Vite 提示分包大小警告 | `build.log`、`build.exit` |
| `openspec validate expand-commerce-domain --strict` | 通过 | `openspec.log`、`openspec.exit` |
| Git 检查 | 冻结安全对象可解析，`git diff --check` 通过 | `frozen-security-ref.exit`、`diff-check.exit` |
| `pnpm eval --run-id=ci` | 离线执行通过，intent 15/15、policy 11/12。固定歧义题 1 条待复核，失败、执行错误和未执行均为 0 | `eval.log`、`eval/promptfoo/ci/` |
| `pnpm lint:src` | 项目命令因历史错误退出 1。候选 90 错误/292 警告，父版 90/302。新增错误 0，新增警告 1 | `lint-src.log`、`lint-delta.json` |
| `pnpm lint:tests` | 项目命令因历史错误退出 1。候选 44 错误/659 警告，父版 59/668。新增错误 0，新增警告 5 | `lint-tests.log`、`lint-delta.json` |
| Project Quality audit | 项目 `code-lint-fs@3.0.0` 完成分析。源码 ESLint 171 文件、Stylelint 2 文件，测试 ESLint 257 文件、Markdownlint 3 文件。两目录的错误与警告计数与项目 lint 相符 | `quality-src.log`、`quality-tests-native.json`、`quality-tests-native-report.log` |
| 配置及反馈定向复验 | 正确移除占位环境变量后，配置 49/49、反馈与旧数据卷 10/10 通过 | `env-and-feedback.log`、`env-and-feedback.exit` |
| Windows 原生 `pnpm test --maxWorkers 2` | 退出 0，2537 通过、14 跳过、0 失败，共 2551。文件 240 通过、4 跳过，共 244。14 个默认跳过的用例属于 Redis 和向量集成组 | `test-native.log`、`test-native.exit` |
| 干净 Docker 上下文与 restricted Linux 冒烟 | 通过。复用依赖缓存后重新编译候选，新 Linux amd64 镜像 `sha256:2508ad05b378e8c338851026c587b8229e9dae0ee2f449d81801e19db6e7a6c6`。App 和 MCP 均健康，`pnpm smoke` 11/11，隔离容器、网络和数据卷已清理 | `docker-cache.log`、`docker-cache.exit` |

项目脚本和 lint 配置在 r3 到 r4 的工作区差异中均无变更。源码与测试的全量扫描分别覆盖受影响目录，未把两个引擎的计数合并成唯一文件数。与父版相比无新增 lint 错误，现有命令退出码和 6 项增量警告保留在原始记录中。

r4 工程全检完成。全测前后候选摘要一致，容器上下文复算通过。离线评测使用公开固定集，浏览器使用合成数据和固定替身，桌面与窄屏结果见[浏览器对照与实测](browser-baseline.md)。
