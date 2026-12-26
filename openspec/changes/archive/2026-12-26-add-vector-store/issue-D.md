# 票 D · 观测与严格评测

## 任务与 AC

- **AC-D1（脱敏追踪与实测耗时）**：用一轮公开问题固定输入分别运行 Memory、有效 Milvus、Milvus 错误后在线 BM25 与暖缓存。对照测试 HTTP 结果、Trace 与下游实际调用，展现后端、发布、已使用索引、搜索/复核耗时、失败原因及编码/搜索次数；凭证、地址、向量、SDK 错原文和咨询数据在日志与现有导出中均缺席。用合法空候选、已发出后超时和精排失败做对照。验证 `policy-vector-trace-realtime.test.ts`、`policy-vector-trace-timing.test.ts`、`support-tracing-export.test.ts`，同步 `docs/tracing.md` 的阅读路径与字段。
- **AC-D2（严格评测失败与未执行归属）**：用同一固定样例检查严格评测。成功真实 Milvus、远端不可用、绑定失配、仅 BM25、合法空候选、直答与暖缓存逐组报告。默认离线 `pnpm eval` 不连接真实库；显式选择本地 Milvus 的有证据向量用例只接受已实际使用该后端的结果。故障计失败及其分母，作为未执行的样例单列并说明原因，缓存不可冒充成功。普通模式仍保留原安全回退。用合成报告检验可机读退出码及各组分母，复用现有评测装配并维护操作手册；不改变冻结题、分组或历史报告。

## 依赖

- 票 A 的配置与脱敏字段白名单。
- 票 B、C 的实际发布状态、绑定/降级契约和共享召回入口。
- 实际父版 Trace 与评测装配基线；仅使用合成报告与固定样例，不触碰私有题库和历史冻结报告。

## 验法

- 四类固定输入对照 HTTP 响应、Trace Span、下游调用与导出结果，逐项核对白名单字段与耗时来源。
- 合成故障与合法空候选对照：区分存储故障、精排降级、合法空表与未执行阶段；检查敏感值缺席。
- 严格模式逐组报告成功/失败/未执行分母与退出码，核对默认离线 `pnpm eval` 无真实库流量；更新 `docs/tracing.md` 与操作手册。

## 映射

- Change：`openspec/changes/archive/2026-12-26-add-vector-store`；`tasks.md` §4（4.1、4.2）；`workflow.md` 拟票 D。
- Spec：`specs/support-tracing/spec.md`（观测区分所选后端、实际来源和发布状态；白名单输出）、`specs/hybrid-policy-retrieval/spec.md`（向量后端严格评测可区分失败和未执行）。
- 设计：`design.md#3-有期限的只读绑定`、`design.md#4-本机构件与运行配置`；`openspec/product-scope.md#安全、工具与可观测性`、`#按影响选择验证范围`；`docs/operations.md`、`docs/tracing.md`。
