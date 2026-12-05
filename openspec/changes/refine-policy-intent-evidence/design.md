## Context

候选召回与重排已能把正确证据放在前列。本 Change 建立单诉求意图和条款能力合同，用影子运行验证是否能减少误拒与错误回退。影子结果供评测和排障，对外仍使用当前结果。

## Goals / Non-Goals

**Goals:** 在明确属于退货或退款的单诉求中，区分用户明问、背景、否定及未知，用版本化条款能力解释是否适用。

**Non-Goals:** 多诉求、响应或页面改动、调整发布门槛、默认启用新链路。

## Decisions

### 问句与条款合同

下列类型是设计契约。运行时在服务端用严格 schema 解析，拒绝未知字段和枚举值。

```ts
type Topic = 'return' | 'refund';
type Matter =
  | 'return_condition' | 'refund_initiation' | 'refund_arrival'
  | 'refund_destination' | 'partial_refund' | 'refund_fee';
type PolicyObject =
  | 'item' | 'packaging' | 'accessory' | 'gift'
  | 'refund' | 'payment_account' | 'fee';
type Condition =
  | { key: 'inspection'; value: 'passed' | 'pending' }
  | { key: 'return_extent'; value: 'partial' | 'full' }
  | { key: 'shipment_context'; value: 'domestic' | 'cross_border' };
type SourceSpan = { start: number; end: number; quote: string };
type Grounded<T> = { value: T; source: SourceSpan };
type QuestionIntent = {
  question: SourceSpan;
  conditions: Grounded<Condition>[];
  background: SourceSpan[];
  negatedMatters: Grounded<Matter>[];
} & (
  | {
      state: 'resolved';
      topic: Grounded<Topic>;
      matter: Grounded<Matter>;
      objects: Grounded<PolicyObject>[];
    }
  | {
      state: 'unknown' | 'ambiguous';
      reason: 'no_supported_matter' | 'missing_context' | 'conflicting_matter';
    }
);
type VerifiedIntent = {
  intent: QuestionIntent;
  basis: 'rule_verified' | 'model_proposed';
};
type SinglePolicyPlan = { id: 'q1'; verified: VerifiedIntent };
type Capability = {
  clauseId: string;
  corpusVersion: string;
  topic: Topic;
  matter: Exclude<Matter, 'refund_fee'>;
  objects: PolicyObject[];
  requires: Condition[];
};
```

- `QuestionIntent` 描述语义内容。服务端用 `SinglePolicyPlan` 绑定本轮唯一 ID `q1`，模型不生成 ID。配送、换货、改地址、保修及无法确定属于退货或退款的场景按现有路径完成，并跳过结构化识别和影子模型调用。已进入本轮影子的退货或退款问题，其具体事项仍可标记未知或歧义。
- `SourceSpan` 只以服务端传给影子链路的脱敏文本为坐标，采用 UTF-16 半开区间 `[start,end)`。单项范围是该份有效问句的全文。服务端在请求内核对非空整数区间、文本边界、Unicode 码点边界及 `quote` 和区间逐字一致。掩码可能改变长度，因此不建立原问坐标回映射。范围及原句引文只用于请求内校验，不进入本地或 Langfuse Trace，也不加入 HTTP 响应。追踪只记录允许的事项枚举、条款 ID、状态、原因码和耗时。
- 背景只作上下文，明确条件才参与适用性判断。否定绑定到具体事项，未知与歧义保留原因码。置信来源由服务端标记为 `rule_verified` 或 `model_proposed`，供应商输出不包含置信概率或授权字段。
- 条款能力源文件为 `content/policies/capabilities.v1.json`。外层固定 `schemaVersion: 1`、`corpusVersion`、`entries`，每项使用上述 `Capability`。构建时检查条款 ID 存在、版本一致、枚举合法、`(clauseId, topic, matter)` 唯一及同一条件键无冲突。构建索引按稳定顺序序列化有效能力记录并纳入既有指纹；改动能力声明会改变指纹。引用仍指向原 Markdown 条款，不复制金额、期限和例外。已经存在但缺声明的旧条款不会使索引构建失败，旧链路仍可使用。影子链路若只能依赖该类条款，则返回 `status=insufficient_evidence`、`reason=capability_missing`。
- 无对象要求的问法取事项范围。对明确询问的对象，单条用于直接回答或确定性回退的能力记录必须覆盖其全部对象；空对象列表仅声明事项本身。例如只支持包装的条款不能完整回答「包装和附件」。声明的 `requires` 全部满足才可确定性回答个案。缺条件时，从能定位的政策原文摘录有依据的条件分支，或通过固定模板追问，确定性回退不得使用模型补写的政策或澄清条件。仅有背景词重合、所问事项被明确排除或声明缺失时，条款不能成为确定性回退。退货退款时限条款可声明支持退款发起事项，使用能力记录的主题而非文档所在主题。

### 谁识别、谁验证

- 影子模型提案由受控评测入口的显式开关启用，默认关闭，普通生产路径不读取该开关。开关关闭、缺模型 Key、请求超出退货或退款范围时，影子模型调用次数为零。现有问答链路的调用口径保持。
- 入口路由选定政策问答且符合影子范围后，窄规则可对明确单诉求产出 `rule_verified`。其余受控请求允许模型先产出意图提案，由服务端校验 schema、处理文本引文、位置及分类字段之间的约束。通过的模型提案为 `model_proposed`，用于组织检索和评估。逐字引文只能确认来源，语义归类仍需按政策原文和能力声明核对。
- 保留原问检索，优先为原问重排预算内的有效候选保留入模位置。通过结构校验的模型提案可补充检索或调整排序，不能仅凭事项标签剔除或挤掉原问已召回且适用的条款，也不授予工具权限或确定性回退权限。评测对照原问重排名单和实际送入回答模型的候选名单。结论还须通过引用归属、条款能力、原文引文与事实校验。影子失败时记录原因，现有答复照常返回。
- 影子回退只有在服务端可依据原问独立确认诉求、仅有一条满足事项与条件且原文足以支持关键事实时，才标记为可回退。模型拒答、条款数量为一和排序第一均不能独自满足条件。
- 同版本、同语料和同一判分器对照现有候选与影子结果。意图正确率用有明确意图标注的单诉求题作分母，所有影响适用性的字段与标注一致才通过。证据保留率用重排预算内至少存在一条正确条款的题作分母，入模名单仍有任一正确条款才通过。无答案误答率用无答案题作分母，生成和回退分别归因。P95 统计全部实际执行请求，含超时，并单列计划调用与影子链路总时延。冻结 200 ms 发布门槛；本 Change 不触发默认切换。复评题目与修复会话隔离，向主会话仅回传聚合结果。

## Risks / Trade-offs

- 新事项先加正向能力及针对性回归。语义提案时延必须在影子评测中单列，结果不达预期时保留现有路线和发布决策。
