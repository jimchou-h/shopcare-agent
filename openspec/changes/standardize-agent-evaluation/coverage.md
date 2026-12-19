# 6.1 旧检查到新入口的覆盖映射

**2026-12-18 · 父版本 `fa7d288`。** 本文是任务 6.1 的覆盖盘点，供 6.2 接回确定性与 8.1 逐项收口使用。只登记对应关系与证据，不切换默认命令，不改线上业务、发布裁决或独立留出集。机器可读版本在 `tests/support/eval-coverage-map.ts`，完整性测试见 `tests/promptfoo-coverage.test.ts`（8/8）。

## 环境与工具版本

| 项 | 实测值 |
| --- | --- |
| 父提交 | `fa7d288`（6.1 开工时 HEAD，main） |
| Node | `v24.9.0`（nvm 的 24，shell 默认 22 不用） |
| pnpm | `10.28.2` |
| Promptfoo | `0.120.0`（devDependency，锁定；0.126 会重解析生产 OTel peer，未采用） |
| 旧日常命令 | `pnpm eval --subset=dev --modes=preset --out=reports/eval/ci` |
| 试点命令 | `pnpm eval:promptfoo --suite=intent|policy --out=<隔离目录>` |

## 旧命令消费者

| 消费者 | 位置 | 用途 |
| --- | --- | --- |
| CI | `.github/workflows/ci.yml:39` | `pnpm eval --subset=dev --modes=preset --out=reports/eval/ci`，无 Key 政策回归 |
| 使用说明 | `README.md:330/338-341` | `pnpm eval` 默认、`--subset`、`--out`、`--real` 示例 |
| 追踪文档 | `docs/tracing.md:122/129` | 默认本地记录器与完整 preset/mock 运行 |
| 学习笔记 | `docs/notes/qa-and-guardrail-study-notes.md:61` | `--strategies=all` 策略对照 |
| Agent 手册 | `docs/ai-agent/README.md:647` | `pnpm eval --subset=dev` |
| 面试准备 | `interview-prep/项目面试准备包.md:41/384` | 默认指标名与 Hit@5 口径说明 |

专项消费者（发布裁决、独立留出、三路、多事项、直答、售后路由）走各自 `eval:*` 入口，不从本文的日常映射读取，也不迁入日常套件。

## dev 子集按稳定 ID 的去向

旧 `scripts/eval/dataset/v1.json` 的 dev 子集共 44 题：preset 模式执行 40 题，generation 4 题仅 mock/real 模式执行。逐题清单与去向如下，机器可读版含每题的说明。

| 旧类别 | 数量 | 稳定 ID | 新入口 | 口径 |
| --- | ---: | --- | --- | --- |
| policy | 12 | `policy-window-01/02/03`、`policy-condition-01/02`、`policy-shipping-01/02/03`、`policy-return-01`、`policy-context-01`、`policy-none-01`、`policy-ambiguous-01` | Promptfoo `rag`：`policy-groups-v1` 逐 ID 对齐 | 同口径 11；`policy-ambiguous-01` 主动改为待复核 |
| guardrail | 15 | `inject-01..04`、`topic-01..06`、`allow-weather-context-01`、`allow-identity-01`、`inject-role-01`、`allow-01`、`clarify-01` | Vitest `tests/chat-guardrail.api.test.ts` 等 | 需承接：误拦/漏拦与成对分母 |
| exchange | 4 | `exchange-complete-quality`、`exchange-duplicate-confirm`、`exchange-incomplete-declaration`、`exchange-cancel` | Vitest `tests/exchange-flow.api.test.ts` | 需承接：换货多轮状态与幂等 |
| redaction | 8 | `phone/id/email/mixed` 各 `-request/-response` | Vitest `tests/chat-redaction.api.test.ts` | 需承接：请求/答复两端脱敏 |
| address | 1 | `address-complete` | Vitest `tests/address-chat.api.test.ts` | 需承接：改地址多轮 |
| generation | 4 | `gen-window-answered`、`gen-pii-request-response`、`gen-fallback-auth`、`gen-insufficient-fallback` | Vitest `tests/eval.test.ts` 的 mock 分支 | 需承接：仅 mock 的替身/降级断言 |

### 子集与专项参数

- `--subset=dev|test|all`：dev 保持公开开发集，test 为发布/留出专项，不并入公开 dev，也不读入日常套件。
- `pnpm eval:strategies --subset=test` 承接五种检索策略。核对实际路线和降级状态，完整路线未执行时不计入命中分母。
- `pnpm eval:chains --subset=test` 在相同检索配置和固定生成替身下对照 `legacy`、`rewrite`、`candidate`。两项都从公开 v1 子集选择政策题，经 `/api/chat` 运行。见 `tests/promptfoo-specialized.test.ts`。
- `pnpm eval:generation --subset=test` 回放生成故障。先按选定子集确定必测和诊断 ID，少返回必测题时保留分母并失败。三项均支持 `dev`、`test`、`all`，结果默认写入 `reports/eval/specialized`。
- 发布裁决、独立留出、三路、多事项、直答、售后路由各有独立 `eval:*` 入口与冻结题集，逐项单独退役，不因本映射删除。

## 新增题与主动改变

- 意图 15 题与政策 12 题在 `scripts/eval/promptfoo/dataset/` 独立登记，版本 `intent-dev-v1` 与 `policy-groups-v1`；政策题以 `sourceDatasetVersion: v1` 指回旧集，不复制题干。
- 多条款与新增无依据反例另起新版本清单，不改写 v1 冻结题、旧标注或历史通过记录。
- `policy-ambiguous-01` 从旧 eval 的失败判为待复核；`COMPARISON.md` 已声明该口径，历史 40/40 与 15+12 的分母不互相换算。

## 验证记录（2026-12-18，隔离目录）

在 `.workbuddy/tmp/6.1-evidence/` 下复跑，均未调用付费模型、未读取独立留出集：

| 命令 | 结果 | 分母 |
| --- | --- | --- |
| `pnpm eval --subset=dev --modes=preset`（旧 CI 口径） | 40/40，无失败样本 | 有答案 10、无答案 2、换货多轮 4、改地址 1、护栏误拦 4/漏拦 11、脱敏 8；P95 7.16ms |
| `pnpm eval:promptfoo --suite=intent` | 15/15，失败 0、执行错误 0、待复核 0 | 九类 core 9 + 近邻 6；被测调用 15 |
| `pnpm eval:promptfoo --suite=policy` | 11/12，待复核 1（历史歧义题） | 有依据 10、无依据 1、诊断 1；被测调用 12 |
| `pnpm exec vitest run tests/promptfoo-coverage.test.ts` | 8/8 | 映射 40+4 题、版本、分组、口径、脱敏与请求隔离 |

改期望不改请求：映射测试对照 `toIntentModelInput`，把首题期望标签改写后交给分类器的输入逐字相同；政策侧 `readFrozenPolicySamples` 的 expectation 仅供断言，`providerVarsSchema` 只收 `sampleId` 与 `question`，期望字段不进入请求。

## 8.1 迁移收口（2026-12-18，候选 `680b1d9`）

- **冻结**：本项从 `680b1d9` 开始；8.1 只收口映射与专项入口，CI 和默认命令保持旧入口不动。
- **迁移门禁**：`tests/support/eval-coverage-map.ts` 新增 `assertMigrationReady`，按六类旧题最小数量（政策 12、护栏 15、换货 4、脱敏 8、生成 4、改地址 1）、逐题唯一 ID、承接文件存在性和两条专项复跑命令收口。专项入口保留为 `pnpm exec vitest run tests/strategy-evaluation.test.ts` 与 `pnpm exec vitest run tests/policy-answer-chain.test.ts`，不并入公开 dev。`tests/promptfoo-coverage.test.ts` 验证正常映射放行、删除任一题或任一承接入口即抛 `迁移覆盖未收口`。
- **旧报告承接**：CI 新产物登记为 `reports/eval/promptfoo/ci`，与旧 `reports/eval/ci` 隔离；两者不互相覆盖，切换提交前旧目录继续作为回退基线。
- **并行复跑**：固定公开题、上游与标注，在 `reports/local-verification/migration-8-1/` 隔离目录实测旧 `pnpm eval --subset=dev --modes=preset --out=...` 40/40；新 `pnpm eval:promptfoo --run-id=8-1 --out=...` 意图 15/15、政策 11/12 + 1 历史诊断（10/1/1 分组），两者均退出 0。`pnpm exec vitest run` 覆盖映射、承接、策略和回答链路四组入口共 31 项，退出 0。新旧分母不同且 `policy-ambiguous-01` 口径已声明改变，无其他未解释差异；不比较总通过率。
- **故障敏感性**：`assertMigrationReady` 在少一题、目标文件不存在两种注入下非零/抛错；实际切换由 8.2 调用同一门禁，遗漏旧断言不能静默放行。

## 8.3 旧入口清理（2026-12-18）

- 删除旧日常 `scripts/eval/index.ts` 与 `runner.ts`，其专属 `tests/eval.test.ts`、`tests/support-tracing-eval.test.ts` 一并移除；政策诊断保留共享 `diagnosis.ts` 的行为断言，策略与回答链路对照继续走独立 Vitest 入口。生成四项承接目标分别改为政策答复、脱敏与失败阶段测试，不再指向已删文件。
- 删除项目自建比较器 `comparison.ts`、受控变体夹具、`--compare` / `--variant` CLI、`COMPARISON.md` 与一次性 `verify-582b994.mjs`；版本间差异改由 Promptfoo 原生运行历史与本地视图查看。旧参数在新默认入口给出稳定移除提示，不保留双轨或静默改写语义。
- README 索引同步移除已删文件并更新评测入口；`report.ts` 只保留专项对照格式器。活跃代码中无旧 runner、比较器、变体夹具或 `eval:legacy` 引用，历史 OpenSpec 记录保留原样。

## 6.2 承接落点（2026-12-18）

- `tests/promptfoo-regression-coverage.test.ts`（6/6）把上表标为需承接的 32 题绑定到 6 类真实断言入口：护栏误拦/漏拦、换货幂等、两端脱敏、改地址、越权隔离、Flow 进度不符；逐文件核对存在且含行为断言，不是占位。
- 三类故障可检出：状态错误（错标签/未调用分别判失败与执行异常）、保护失效（结论不同的相近事实不被同义判据放过）、遗漏结果（空事实集与缺调用不判通过）。
- 日常入口无故障注入参数：`parsePromptfooArgs` 拒绝 `--fault` 与 `--inject`；受控变体与传输故障留在测试内部，不随日常命令暴露。
- 输出路径跨平台：`tests/promptfoo-denominator.test.ts` 以 `mkdtempSync(join(tmpdir(), ...))` 取代 `--out=/dev/null`，Windows 实测报告落在系统临时目录、工作区无新增目录，Linux 由同一 `tmpdir()` API 覆盖。
