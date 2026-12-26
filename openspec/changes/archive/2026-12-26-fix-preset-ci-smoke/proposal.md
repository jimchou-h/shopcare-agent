# Proposal

## Why

受限 Linux 部署的 CI 使用无 DeepSeek Key 的 `preset` 模式。冒烟把换货原因作为聊天文字发送，需要语义安全分类，分类器不可用时返回可重试错误，随后与同一访客共用状态的查单、资格预览和确认也受到影响。

## What Changes

- 记录生产装配下 `preset` 可用的已审核文本和绑定动作，以及需要语义分类的请求如何返回可重试错误。
- 通过生产装配回归覆盖 `preset` 下的拒绝和后续办理，并以确定性替身验证 DeepSeek 的语义安全判断。
- 为取消换货、查单补号、换货提交分别领取示例订单。取消场景使用页面实际发送的绑定原因，并核验取消后的进度。提交场景用同一访客验证资格、确认、幂等和回执。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

无。运行时行为已由[意图路由规格](../../../specs/support-intent-routing/spec.md)和[输入分流与办理决策](../../../../docs/adr/0002-intent-routing-and-flow-control.md)定义。本次修复 CI 对这些契约的验证方式。

## Impact

影响 `scripts/smoke.mjs`、生产装配回归测试和运行配置文档。按[产品验收基线](../../../product-scope.md#按影响选择验证范围)核验确定性配置与业务结果。公开部署保留 DeepSeek 默认、确定性护栏、语义安全 B 及服务端权限与确认。无需调用真实模型或部署。
