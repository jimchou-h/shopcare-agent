## Context

冻结提交 `5827e44` 已实现单问意图、条款能力与影子评测。下一轮用同一语料和候选预算验证更简化的链路，优先解决正确引用被意图标签拒绝，以及回退实际发出的文案遗漏关键事实。影子结果只用于评测，对外继续使用既有答复。

## Goals / Non-Goals

**Goals:** 在退货和退款单问中保留有效的原问候选，让回答依据原问和政策原文，核对最终答复、真实引用与关键事实。用有效对照确定简化版能否成为多诉求的受控基线。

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

- `QuestionIntent` 描述诊断和排序所需的语义信息。服务端用 `SinglePolicyPlan` 绑定本轮唯一 ID `q1`。是否进入实验以既有政策入口和受控范围为准。明确不属于退货退款的主题跳过影子。已进入退货退款范围后，事项未知、歧义或规则未命中时仍可使用原问候选，由回答调用作答或澄清。
- `SourceSpan` 只以服务端传给影子链路的脱敏文本为坐标，采用 UTF-16 半开区间 `[start,end)`。单项范围是该份有效问句的全文。服务端在请求内核对非空整数区间、文本边界、Unicode 码点边界及 `quote` 和区间逐字一致。掩码可能改变长度，因此不建立原问坐标回映射。范围及原句引文只用于请求内校验，不进入本地或 Langfuse Trace，也不加入 HTTP 响应。追踪只记录允许的事项枚举、条款 ID、状态、原因码和耗时。
- 背景提供上下文，明确条件才可用于判断个案是否适用。否定绑定到具体事项，未知与歧义保留原因码。`rule_verified` 与 `model_proposed` 标明解析来源，字段和逐字范围合法只证明提案可以追溯。排序信号可用，授权仍由服务端独立核验。
- 条款能力源文件为 `content/policies/capabilities.v1.json`。外层固定 `schemaVersion: 1`、`corpusVersion`、`entries`，每项使用上述 `Capability`。构建时检查条款 ID 存在、版本一致、枚举合法、`(clauseId, topic, matter)` 唯一及同一条件键无冲突。构建索引按稳定顺序序列化能力记录并纳入指纹。引用指向原 Markdown 条款。有效条款缺能力声明时仍可入模。只有该条款可供回退时，缺声明禁止确定性回退，并在评测中记录 `capability_missing`。已有可核对原文支持的生成答复仍走正常校验。

### 从精排到最终答复

1. **范围和硬过滤。** 影子开关默认关闭。普通请求、无 Key 演示和范围外请求的额外模型调用为零。可硬过滤的条件包括条款归属或访问权限、索引及语料版本、已知适用日期。历史问题使用已确认的适用日期。依赖异常时记录实际降级，避免混用语料。
2. **保留候选。** 从原问重排结果取经硬过滤的前五条作为保护名单。正则、同义词和意图提案可调整名单内的顺序。若名单有空位，可用经同等硬过滤的补充候选填入上限。缺少关键词、分差不足、标签冲突、提案无效或条款缺能力声明，都不能单独删除或挤出保护名单中的候选。用于验收的是回答生成器实际收到的 ID，另记录未调用的原因。
3. **一次回答调用。** 简化影子版将脱敏原问和候选原文交给同一次回答生成，使用结构化结果表达有据作答、需澄清或证据不足。提案可由测试夹具注入，简化版常规路径无需单独调用远程意图分类器。模型提案无效时丢弃该提示，仍按原问和保留的证据继续处理。
4. **引用和事实校验。** 服务端核对响应结构、候选归属、语料版本、原文引文、独立可确定的适用条件和出站脱敏。回答调用要判断原问能否由候选原文支持，相近条款证据不足时输出澄清或证据不足。服务端按可验证的数据核对明确条件或结构化事实，发现直接矛盾时拒绝。意图标签、关键词不匹配以及无法用规则通判的自由措辞不能单独作为拒绝依据。引用校验只证明出处真实可查，生成正文是否覆盖原问由最终答复评测检验。本轮不新增自由文本正则语义门禁或额外远程审判调用。
5. **确定性回退。** 模型拒答、超时或生成校验失败时，只有原问或可信上下文已独立确认事项、所问对象和必要条件，且唯一适用条款的已核验文案覆盖关键事实，才可回退。高精度固定入口或用户明确选择可作为独立依据。一个未核实的提案、正则词共现或排序第一均不足以授权回退。先检查实际要发送的结论。结论遗漏原包装、赠品等对象时，可用包含全部所问对象的原文摘录。没有足够的完整摘录时，用能定位的原文说明条件分支、以固定模板追问缺少的条件，或返回证据不足。生成超时即使成功回退，也单列上游故障，并保留最终答复的正确性判分。

### 三路对照与验收结论

- **A 现有问答对照**使用关闭影子的现有 `candidate` 评测链路。**B 旧影子对照**冻结 `5827e44` 的策略与行为，复用同一判分器。**C 简化影子**使用本次修订。三路固定题集、语料和索引、检索参数与候选预算、模型和供应商配置、预热和机器条件。记录实际执行路线和降级。策略间的未预期配置差异需单列，受影响的结果不得直接用于发布判断。公开开发集与独立留出集分开报告，模型替身与真实服务分开报告。
- **主指标**为有答案题端到端通过率，以有答案题为分母，答复状态、正确引用和关键事实全部符合标注才通过。另独立统计无答案题误答，区分生成与回退。有证据题 Hit@5 和实际入模证据保留属于独立指标。保留率的分母为原问硬过滤后的重排前五至少有一条正确证据的题，分子为回答调用实际收到正确证据的题。明确列出未调用和调用但缺证据。范围外对照题单列，不能充当范围内收益。意图正确率只用于辅助诊断。
- **延迟按策略实际端到端测量。** 从请求进入该被评估策略到拿到最终答复，包含检索、重排、该策略实际执行的模型调用、校验及回退。若评测框架同时计算外部 HTTP 对照，单列其开销，避免把对照动作混入策略耗时。超时仍以实际等待时长进入 P95，生成失败保留上游结果和最终答复两条记录。发布判断使用真实环境下 C 的端到端 P95，预算沿用 ≤ 200 ms。替身和单阶段计时只作诊断。
- **评测次序与结论。** 公共回归先通过错误提案仍可引用、包装和赠品完整回退、缺条件、无答案、版本过滤和超时路径，再由独立方在冻结配置下用真实 DeepSeek 提交聚合结果。独立集上，C 的有答案题正确率须高于 A、且不低于 B，同时达到已有质量线 Hit@5 ≥ 90%、有答案题正确率 ≥ 85%，关键回归全过，无答案题误答和新增关键错误均为零，且端到端 P95 达标，才能作为多诉求受控基线。缺少可比真机报告时记未评估，任一条件未达时记录失败原因并保留 `rule`。本 Change 不执行默认策略切换，正式切换仍按已归档的同版 `rule` 对照门槛执行。

## Risks / Trade-offs

- 去掉重复的语义判断会改变误答与误拒的分布。用同主题相邻事项、否定、条件缺失和无答案题成组对照。独立评测方保管题目、标注和逐题答复，开发侧只接收聚合指标和失败类别。
