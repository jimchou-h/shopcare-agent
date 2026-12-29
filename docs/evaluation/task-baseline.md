# 售后任务开发基线

[返回评测指南](evaluation.md#客服评测基线) · [结果与计量](#结果怎么看)

在项目根目录用 Node 24 和 pnpm 10 执行 `pnpm eval:tasks`。默认离线，只连接同机临时 MCP 服务。每个任务新建临时 SQLite，退出时清理。与现有 `pnpm eval` 和独立评测分开。

离线任务也可经统一入口 `pnpm eval --suite=tasks` 运行：计划键为 12 个合成场景（10 个常规、2 个受控，各一轮），与旧入口共用 [runner.ts](../../scripts/eval/tasks/runner.ts) 和同一场景定义，逐题明细在 `promptfoo-results.json`，`report.json` 保留冻结分母、分组与执行/质量结论。旧入口保留原参数、真机模式和历史输出格式，真机仍用 `pnpm eval:tasks --real`。

有费用授权时，用开发环境配置 DeepSeek 和硅基流动凭证，选择 deepseek 模式，再执行 `pnpm eval:tasks --real --max-calls=<正整数> --confirm-budget --confirm-digest=<计划摘要>`。`--max-calls` 省略时沿用 240 次上限；缺任一确认、预算低于真实任务最低需求或摘要与当前计划不一致时，在读取 `.env` 和发出请求前退出。每次启动都是新一轮，所有真实任务共享同一额度账本。采用简化链、混合检索与重排，串行执行，无 Promptfoo 缓存。Langfuse 阶段只导到内存。日志和结果不保存原始回答或凭证。

## 结果怎么看

控制台打印 reports/eval/tasks 下的运行目录。manifest.json 冻结清单和脚本摘要，attempts.jsonl 逐项写入，promptfoo-results.json 是原生结果，summary.json 按组汇总。出现失败返回非零，保留失败。没有 summary.json 代表运行不完整。

- 先看 real 的 passed / attempts，10 个场景各 3 次。real 表示接入真实服务，明确指令仍可按规则零调用。offline 为同一流程的本地替身。controlled 仅含交还过期和写后丢包，各一次。开发样本不代表独立泛化。
- 退货政策与邮费咨询后办理，换货改原因与取消后重开，否定退货与流程插问，质量问题转人工，重复确认，取消退货和换货。政策核对来源，业务核对步骤、回执与两张申请表终态。没有逐字语义裁判。失败可能提前停止。
- 按整段成功计分，allPass、flaky、allFail 仅对重复组统计。turns 是业务 HTTP 步数，包含确认与坐席操作。toolCalls 计 MCP tools/call。ms 从启动场景到清理结束，含临时库和服务启动，不是 SSE 首字。P95 用最近秩。
- calls 包含分类、生成、向量和重排，covered 表示有可用计数的次数。input 和 output 只加已知值。缺测时不推算完整单位用量，cost 为空表示未核价。tokensPerSuccess 包括失败尝试的开销，跨模型 Token 只描述工作量。
- 工程检查可运行 `pnpm exec vitest run tests/task-`。[确认边界测试](../../tests/task-confirm-clock.test.ts)在取锁时推进时钟，验证摘要或会话过期后首次提交零写入。已成功的确认只能由有效本人会话回读。