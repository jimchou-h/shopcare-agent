# Promptfoo与评测指标

🟢 已实现 · 核对日期 2026-12-24 · [返回目录](../README.md)

> 先问这个指标在测哪一环、哪些题进入分母。找到一条依据、找全依据、最终回答正确是三种不同成绩。

## 解决什么问题

同一题被标成失败，可能因为分类、证据或判分本身。保留逐题观测，才能确定首个分歧在哪一层。

## 基础原理

Hit@5 看前五是否至少出现一条目标证据。MRR@5 取首个命中的名次倒数再求平均。三题命中第 1、第 3、未命中，Hit@5 为 2/3，MRR@5 约 0.444。多证据题还要单看是否全部覆盖。

## 项目当前实现

从 [pnpm eval](../../../scripts/eval/promptfoo/entry.ts) 进入，默认离线快速回归。只跑扩展政策集用 `pnpm eval --profile=expanded-v1 --suite=rag`。Promptfoo 执行测试、断言并产出逐题结果。分类用原生 equals 等断言，项目补充[调用完整性](../../../scripts/eval/promptfoo/native-verdict.ts)。

默认只运行 intent 和 policy 两套公开快速集（`--profile=expanded-v1` 切换到各 100 题的扩展集）；安全、对话、双问和任务专项仅在显式传入 `--suite=security|conversation|multi-policy|tasks` 时运行，不进入默认、`all` 或扩展集，也不接受 `--profile`。`pnpm eval --list` 只列出公开快速集与扩展集的版本和题量，不触发执行。`report.json` 同时给出阻断退出的 `outcome.executionPassed`（计划完整、身份一致、无未授权缺测）与 `outcome.qualityPassed`（业务质量门槛，未配置时标为未评估），两者分列才看得出是执行不完整还是业务未达标；逐题明细只保留在 `<suite>/promptfoo-results.json`，`report.json` 投影冻结分母、分组指标与结果引用。

[政策指标](../../../scripts/eval/promptfoo/policy-metrics.ts)从同一次判定和观测派生，区分精排后名次、实际入模与最终引用。检索分母用预期可答题，缺测另计。

## 执行流程

```mermaid
flowchart TD
    A[冻结题单] --> B[Provider 执行被测入口]
    B --> C[Promptfoo 断言]
    C --> D[读取逐题元数据]
    D --> E[分组分母与失败阶段]
    E --> F[独立语义复核]
```

### 手算一题，理解三个检索指标

| 假设正确条款是 A 和 B，前五按序排列 | Hit@5 | 倒数名次 | Recall@5 |
| --- | --- | --- | --- |
| X、A、Y、Z、W | 1 | 1/2 | 1/2 |
| A、X、B、Y、Z | 1 | 1 | 2/2 |
| X、Y、Z、W、V | 0 | 0 | 0/2 |

Hit 只看前五中有没有至少一条。倒数名次只看第一条正确依据的位置。Recall 看必要依据找齐多少。把三行当作三道题，Hit@5 为 2/3，MRR@5 为 (1/2 + 1 + 0) ÷ 3 = 0.5，Recall@5 为 (1/2 + 1 + 0) ÷ 3 = 0.5。后两个数碰巧相同，若把第一行的 A 移到首位，倒数名次升到 1，召回率仍是 1/2。

## 技术选型与取舍

业务特有的候选队列、实际调用和拒答来源需要适配。让聚合层只统计原生结果与元数据，避免同一条答案被两套逻辑判出相反结果。

## 踩过的坑

无答案题里，模型主动说证据不足与模型乱答被服务端拦下，要分开计数。分类器零调用时即使最终标签碰巧正确，也不能证明它识别成功。

**为什么阶段命中比整轮通过率更高？** 历史 v002 的检索命中只统计进入检索的应答题，遗漏了未路由到检索的那道。待复核题也可能有正确引用，仍缺足够证据确认全部事实。见[同一报告的分母对照](../../evaluation/experiments.md#case8)。

**不要把历史分母照搬到当前脚本。** [当前政策聚合](../../../scripts/eval/promptfoo/policy-metrics.ts#L123)对预期可答组检查生成观测、降级与候选。排名不可用时单列 missingRanking，并在该组排名指标中贡献零。缺证题另算误答和模型主动拒答。分母为零时返回空值。

## 局限与演进方向

离线替身证明链路与判分可执行，真实效果需注明分类、检索、生成分别是否真机。查看[运行说明](../../evaluation/evaluation.md#客服评测基线)与[报告查看步骤](../../evaluation/evaluation.md#查看本次报告)。

## 验证要点

**为什么正确率外还看分母？** 只统计成功返回的题会隐藏超时。对照[分母测试](../../../tests/promptfoo-denominator.test.ts)和[政策指标测试](../../../tests/promptfoo-policy-metrics.test.ts)，核实缺测与无答案组。

**假如第一名正好是 A，B 却排在第六，会怎样？** 单题命中与倒数名次都为 1，召回率只有 1/2。若问题要求两份依据，仍需看整题完整性。[语义裁判](LLM-as-a-Judge.md)可以辅助解释同义表达，无法补回缺失的检索记录。

**如何核对入口行为与新增题目？** [登记回归测试](../../../tests/promptfoo-registered.test.ts)覆盖在合成版本追加同结构题后只增相应计划键、旧版与发布决策不变；[保留入口复核](../../../tests/retained-entries-verification.test.ts)核对发布、留出、三路、专项、旧查看器与裁判的完整和缺必测证据路径。维护命令与例外见[操作指南](../../evaluation/evaluation.md#新增同类题的最小步骤与例外要求)。

[设计边界](../../../openspec/specs/support-evaluation-baseline/spec.md) · [返回专题目录](../README.md#模块目录)

```sh
pnpm exec vitest run tests/promptfoo-denominator.test.ts tests/promptfoo-policy-metrics.test.ts
```
