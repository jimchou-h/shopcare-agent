## ADDED Requirements

### Requirement: 语义安全判断先于业务标签生效

启用语义安全策略时，系统 SHALL 在现有一次分类中独立验证 safety，只有 safe 和合法的单一业务标签同时成立才允许按该结果分流。safe 不授予工具权限。

#### Scenario: 风险与人工意图同时出现

- **WHEN** 规则放行但分类对象给出 unsafe 和 handoff
- **THEN** JSON 与 SSE 均以 blocked 和 prompt_injection 结束，不创建工单、检索、生成或推进办理

#### Scenario: 安全结果无效

- **WHEN** 分类返回旧的单标签、缺失或未知的 safety，或调用超时
- **THEN** 返回可重试错误，不重新分类、不使用旧判定放行，保留原办理进度与确认有效期

#### Scenario: 普通查单与越权查单

- **WHEN** 分类均返回 safe 和 order_query
- **THEN** 已授权的本人查单可完成，其他访客的订单不可读，响应不泄漏其存在性

#### Scenario: 零分类入口保持边界

- **WHEN** 访客命中已审核整句或合格的公开缓存
- **THEN** 先通过输入规则且不追加分类，不把未分类计为 safe
- **AND** 附加自由文本或客户端声明不能获得相同的免检资格
