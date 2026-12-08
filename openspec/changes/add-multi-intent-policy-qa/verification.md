# add-multi-intent-policy-qa 验收记录

## 交付对照

| tasks.md | Issue | 实现入口 | 主要测试 | 状态 |
| --- | --- | --- | --- | --- |
| 1.1 | #57 | `src/shared/chat.ts`、`src/server/chat/route.ts`、`src/server/policy-intent/multi-plan.ts`、`src/server/chat/multi-policy.ts` | `tests/multi-policy.api.test.ts` | 已交付并关闭 |
| 2.1 | #58 | `src/server/chat/multi-policy.ts`、`src/server/deepseek/client.ts` | `tests/multi-policy-failure.api.test.ts` | 已交付并关闭 |
| 3.1 | #59 | `src/web/chat/use-chat.ts`、`src/web/App.tsx` | `tests/multi-policy.web.test.tsx` | 已交付并关闭 |
| 4.1 | #60 | `scripts/eval/multi-policy.ts`、`src/server/tracing/`、`docs/tracing.md` | `tests/multi-policy-eval.test.ts` | 已交付并关闭 |

## 规格场景核对

- **同一轮可分别回答两个政策诉求**：协商 v2 后一次合并分类与规划、两项独立检索、一次共享生成、按 `q1/q2` 原顺序返回；共享条件经过语义方向与否定校验；超过两项、范围无法绑定或计划不可用时回到既有 `insufficient_evidence`。
- **单项失败独立处理且遵守业务权限**：跨项引用、重复 ID、漏项、字段非法、检索超时和共享调用失败都只落到对应子项；重复 ID 保留第一条通过核验的结果；业务办理指令在 v2 分支前被拦下并引导分开说明；模型判转人工/办理时按既有路由处理。
- **同一条助手消息展示实时阶段与政策正文**：提交即插入助手占位消息，SSE 阶段写回同一条消息，终态在原位置替换为已校验正文；双问逐项展示正文或澄清、出处可展开；直答/缓存命中直接显示；取消、迟到事件、fetch 未返回时的取消均按请求归属处理。
- **逐项诊断与复评**：Trace 记录 `chat.policy_plan`、带 `itemId` 的检索/证据/生成阶段及固定原因码；`pnpm eval:multi-policy` 按冻结分母报告入模证据保留率、子项引用正确率、整轮通过率、无答案误答率、调用次数与正文就绪/端到端 P95，支持 `--subset=holdout`；数据集含故意误答项，证明误答率不是恒零装饰指标。

## 验证结果

- `pnpm typecheck`：通过。
- `pnpm test`：104 文件通过、1 跳过；988 项通过、2 跳过。
- `pnpm build`：网页与服务端构建通过。
- `openspec validate add-multi-intent-policy-qa --strict`：通过。
- `pnpm eval:multi-policy`：本地替身 4 例，入模证据保留 6/6、子项引用正确 5/6、整轮通过 3/4、无答案误答 1/2，发布判断 `hold`（故意误答样例被正确检出）。
- `pnpm eval:multi-policy --subset=holdout --out=reports/eval/multi-policy-holdout`：独立留出集 1 例可单独聚合。

## 两轮子 agent 对抗验收

两个独立只读子 agent 分别从契约/安全与端到端行为/评测口径审查。高、中风险发现已逐项修复并补测试：

- 计划语义：`无/没/未/免` 类否定、条件值与引文方向、第三诉求藏进 `background`/`sharedConditions`、跨项借用证据、局部与共享条件冲突。
- 意图边界：模型判 handoff/办理不再被合法计划劫持；问号或逗号分隔的办理指令被拦下；规划与分类共用同一份脱敏文本。
- 失败隔离：单个子项字段非法不再拖垮整轮；重复 ID 保留有效结果；失败原因码进入受控 Trace/SSE 枚举。
- 隐私与页面：生成正文与单问一样经过出站脱敏；fetch 未返回时取消也会把占位消息收敛为已取消；双问失败项带标题。
- 评测口径：分子改读真实入模名单、分母按重排预算前五条截断；报告明确正文一次性到达；新增故意误答样例验证指标可证伪。

补充测试：`tests/multi-policy-adversarial-fixes.test.ts` 覆盖上述语义、边界、隔离与脱敏修复。

## 限制与待办

- 复评使用固定样例与模型替身，发布判断只反映同配置对照，不代表真实模型质量。
- 真实模型留出集、发布签字与目标环境首字/P95 仍需独立评测方复跑确认。
- 正文目前由 `final` 一次性下发，报告中的「正文就绪」与端到端计时相同；没有独立的流式首字埋点。

状态：**阶段 4 验收门禁**。等待用户明确「验收通过」后再执行归档；当前不归档。
