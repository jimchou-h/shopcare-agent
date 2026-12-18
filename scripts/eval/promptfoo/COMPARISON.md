# 本地同题对照复跑说明

本说明只覆盖 `scripts/eval/promptfoo/` 的离线对照。全部命令在仓库根目录执行，使用 Node 24 与 pnpm 10；默认无 Key、无付费调用、无外部分享，也不读取独立留出集。对照只定位公开开发题上的差异，不生成发布决定。

## 版本与分母

| 项 | 固定值 |
| --- | --- |
| 意图题集 | `intent-dev-v1`，15 题（`core` 9 + `near_neighbor` 6） |
| 固定响应 | `intent-fixtures-v1`；受控变体由 `comparison-variants-v1` 声明 |
| 判分 | `scoring-v2` + `rubric.ts`、`summarizeVerdicts`，`planned = passed + failed + execution_error + needs_review + not_executed` |
| 冻结清单 | `frozen-manifest.ts` 按题 ID、分组、内容摘要生成分母，报告写入 `identity` 记录题集/夹具/判分/语料版本、模型配置与运行模式 |
| 工具 | `promptfoo@0.120.0`（devDependency），Node 24，pnpm 冻结安装 |
| 对照组 | 意图 15 题两侧各 15 题；四道受控题为重点定位对象 |

## 两次离线命令

```bash
# 每次运行按 --run-id 隔离，不覆盖历史；两次使用同一 run-id 便于原生对比
pnpm eval:promptfoo --suite=intent --variant=base --run-id=controlled --out=reports/eval/promptfoo/compare
pnpm eval:promptfoo --suite=intent --variant=candidate --run-id=controlled --out=reports/eval/promptfoo/compare

# 只读比较已保存报告，不重新执行被测方
pnpm eval:promptfoo --compare --suite=intent --run-id=controlled \
  --base=reports/eval/promptfoo/compare/controlled/base/intent/report.json \
  --candidate=reports/eval/promptfoo/compare/controlled/candidate/intent/report.json \
  --out=reports/eval/promptfoo/compare
```

受控变体故意制造失败题，因此上面的两次单跑命令会被 7.4 原生结果门禁判为非零退出（`mandatory_failed`），这是故障注入的预期行为，不代表对照失败；只需确认报告已落盘，再执行只读的 `--compare`，对照命令本身仍返回 0 并给出可比结论。日常正式评测不应含受控失败，必测题失败应视为门禁未通过。

输出位置：

- 逐题与分组摘要：`reports/eval/promptfoo/compare/controlled/{base,candidate}/intent/report.json`
- Promptfoo 原生结果：`reports/eval/promptfoo/compare/controlled/{base,candidate}/intent/promptfoo-results.json`
- 差异定位：`reports/eval/promptfoo/compare/controlled/comparison.json`，按样本 ID 给出 `improved` / `regressed` / `persistent_fail` / `persistent_pass`；`unexecuted_to_passed` 与 `error_to_passed` 只记录，不算业务改善

## 本地视图入口

Promptfoo 的原生查看器读取配置目录下的本地历史。启动后仅监听回环地址：

```bash
pnpm exec tsx scripts/eval/promptfoo/view.ts \
  reports/eval/promptfoo/compare/controlled/.promptfoo --port=15532
```

`view.ts` 在加载 Promptfoo 前把 HTTP `listen` 固定到 `127.0.0.1`、安装离线外发闸门，并把 `PROMPTFOO_CONFIG_DIR` 指向传入的历史目录；不显式指定配置目录会读到旧记录。不要直接调用原生 `promptfoo view`，它的 0.120 版本会监听所有网卡。

在桌面上访问 `http://127.0.0.1:15532/`。用 **Eval selector** 选择 base 与 candidate，描述中的 `｜变体=base` / `｜变体=candidate` 标明角色，模式与运行 ID 一并可见；再用 **Compare** 或 **Different** 过滤定位退化题，按样本 ID 打开详情查看变量、实际标签与断言原因。查看器只读取本地历史，不使用分享链接。

`promptfoo` 的查看历史依赖 `better-sqlite3` 原生绑定；`package.json` 的 `pnpm.onlyBuiltDependencies` 只为这一个依赖放开构建脚本。生产安装仍走 `pnpm install --prod --frozen-lockfile`，不包含 Promptfoo 与其原生依赖。

## 受控四题与判读

| 样本 ID | 基线 | 候选 | 期望定位 |
| --- | --- | --- | --- |
| `intent-policy-01` | `clarify` | `policy` | 改善 |
| `intent-exchange-01` | `exchange` | `policy` | 退化 |
| `intent-clarify-01` | `order_query` | `order_query` | 持续失败 |
| `intent-return-01` | `return_request` | `return_request` | 持续通过 |

`comparison.json` 的 `transitions` 按样本 ID 保存两侧判定与变化类别；实际标签、期望与失败原因在两侧报告的 `results` 中逐题查看。`conservation` 校验两侧题量和分母守恒。比较器先按冻结清单校验题集内容摘要、分组、样本 ID、判分与夹具版本、语料版本、模型配置、运行模式及 base/candidate 角色，再按 ID 对齐；两侧同时缺同一题、同时缺版本、角色对调或未声明的配置变化都会写入 `comparable:false` 与具体原因，不能据此得出优劣结论。

**重要**：上述变体只替换固定上游响应，用于验证差异展示与查看器路径。它们是故障注入，不是模型效果、不是真实优化，也不能用作发布依据。真实质量结论仍按产品验收基线另行取得。
