## Context

本 Change 在 C 单问与 SSE 本地验收基线上交付，排在 Redis 单问缓存之后。首版只有服务端启用且客户端显式协商时才返回双诉求结构。子项绑定原问范围与证据，采用正式 C 的引用校验和脱敏边界。

## Goals / Non-Goals

**Goals** 一条消息最多两个经验证的政策子问题，分别取证。单问、双问通过同一条助手消息展示处理中状态与最后的政策答复。

**Non-Goals:** 重新定义单诉求合同、跨轮续办子问题、一个请求中执行多个业务命令、切换默认策略或修改发布预算。

## Decisions

### 计划先于检索

```ts
// 复用不含请求 ID 的意图内容，由本 Change 分配子项 ID。
type PlannedItem<Id extends 'q1' | 'q2'> = { id: Id; verified: VerifiedIntent };
type PolicyQuestionPlan =
  | { kind: 'single'; items: [PlannedItem<'q1'>] }
  | { kind: 'multiple'; items: [PlannedItem<'q1'>, PlannedItem<'q2'>];
      sharedConditions: Grounded<Condition>[] }
  | { kind: 'ambiguous'; reason: 'ambiguous_split' | 'invalid_plan' | 'planner_unavailable' }
  | { kind: 'too_many'; reason: 'too_many_items' };
```

- 协商且启用时，默认意图分类与政策拆分共用一次模型调用。只有政策分支使用 `single | multiple | ambiguous | too_many` 计划和各子项原文范围。服务端校验顺序、引文及范围，用核验后的原文和条件生成检索查询。已审核的整句业务快路径沿用单轮路由契约。
- 双诉求的 `q1` 与 `q2` 按原文顺序分配。所问范围不重叠。明确同时修饰两项、能在原文定位的条件可放入请求级 `sharedConditions`，逐项继承。局部否定、例外和冲突条件不得继承；冲突时以明示的局部条件为准，无法确定作用域时整轮澄清。未被保留的有效问句内容不能靠模型自行省略，计划必须覆盖原问的政策诉求和作用条件，标点及声明的并列连接词可位于范围外。
- 明确超过两项、拆分不确定、计划超时或结构无法验证时，返回既有 `insufficient_evidence` 文案并请用户分问，内部记录 `too_many_items | ambiguous_split | planner_unavailable | invalid_plan`。明确单诉求走既有单问响应。政策分析只在现有路由进入政策分支后启用，原有办理入口处理业务指令和确认。

### 每项检索与共享生成

- 计划通过后，各子项用自己的原问和已验证条件并行检索，采用相同的候选数上限和单项时延预算。一次回答调用处理仍有证据的子项，输出以服务端 ID 标记的结果。每轮最多一次分类与规划调用、一次共享回答调用。
- 检索超时或没有适用证据时，其它子项可以继续。共享回答的顶层结果有效时，按子项单独校验，答错引用、重复 ID、漏项或无效字段只影响对应子项。共享调用整体异常时，因为本轮只有这一次生成调用，所有依赖它的子项都给出可重试反馈；此前已通过独立检索与逐项校验的结果不回滚。检索和生成均受整轮请求预算约束。
- 每个子项沿用 C 的出站校验，核对 schema、本项候选、可定位的引文和脱敏结果。词面事实冲突作为诊断记录，实际答复质量由逐项评测衡量。

### HTTP 与页面兼容

```ts
// 仅文本请求可协商，省略字段即沿用现有响应契约
type ChatRequestExtension = { policyResponseVersion?: 2 };
type PolicyItemId = 'q1' | 'q2';
type PolicyItem = { id: PolicyItemId; label: string } & (
  | { status: 'answered'; answer: string; source: FaqSource; mode: 'generated' }
  | { status: 'insufficient_evidence'; message: string;
      reason: 'no_evidence' | 'capability_missing' | 'missing_context' | 'invalid_evidence' }
  | { status: 'unavailable'; message: string;
      reason: 'retrieval_timeout' | 'retrieval_unavailable' |
              'generation_timeout' | 'generation_unavailable' | 'invalid_generation' | 'invalid_item' }
);
type MultiPolicyResponse = {
  status: 'multi_policy';
  schemaVersion: 2;
  items: [PolicyItem & { id: 'q1' }, PolicyItem & { id: 'q2' }];
};
```

- `FaqSource` 沿用 `id/title/excerpt/version`。标签由服务端使用脱敏文本的已验证子项范围产生，模型不生成页面标签。HTTP 200 仅当开关已启用、客户端显式协商且双子项计划有效才使用 `multi_policy`，包括双项都失败的情形。单问始终返回原有结构且不出现 `items`。旧客户端或关闭开关的服务端继续使用既有响应契约。路由护栏、限流与请求错误沿用现有 HTTP 状态。组合声明不得由结构化业务动作请求触发。
- JSON 与 SSE 共用分流、响应校验和 v2 协商。页面通过 `POST /api/chat/stream` 发送协商字段，SSE `final` 可携带 `multi_policy`。请求级和子项级追踪使用现有 Trace ID 和固定子项标识，导出只包含已允许的状态、原因码、证据 ID 与耗时。

### 政策回复的对话呈现

- 从提交起为这轮助手回复保留一个位置。收到实际 SSE 阶段时就在这条消息里更新当前状态，例如「正在查找政策」或「正在组织答复」。终态到达后，同一位置显示通过校验的正文。单问是一段对话正文，双问在同一条消息内按序展示两个小节。
- 正文下方以轻量入口展示出处标题，展开可查看摘录和版本。双问各自绑定自己的出处、澄清或失败提示。详细处理流程继续按需展开，保留本轮 Trace ID。
- 已审核直答和 Redis 命中结果就绪即显示。等待提示取自真实阶段，正文首字取可显示正文的到达时间。取消、失败、重试和迟到事件按请求 ID 隔离。订单信息和办理确认继续由业务卡片提供操作入口。

### 指标与发布

- 入模前证据保留率使用「重排预算内至少有一个标注正确条款」的子项作分母，其中实际入模名单仍包含任一正确条款的子项作分子。无适用分母时写 `N/A`。
- 子项引用正确率使用有答案标注的子项作分母，最终引用属于该项标注的子项作分子；未回答、超时及无效引用计失败。整轮通过率用全部有双诉求标注的请求作分母，两项均正确处理才计入分子。有答案子项须通过引用与关键事实判分，无答案子项须明确澄清或说明证据不足。无答案误答率使用无答案子项为分母，其中给出政策结论的子项计为误答。
- 固定题集、模型、并发、判分与版本，以本地验收的 C 为对照。分别报告单问与双问的分类与规划调用数、生成调用数、失败、正文首字和端到端 P95，超时计入。冻结统一发布的评测条件后，再由独立评测侧复跑留出集。

## Risks / Trade-offs

- 双诉求可独立检索，规划加共享生成增加远程等待。通过调用次数和阶段时延判断开销，数据不足或不达标时将新能力保留在受控配置。
- 原句引文校验保障可追溯性。语义归类仍可能有误，不能凭一个模型标签决定回退或授权写入。
