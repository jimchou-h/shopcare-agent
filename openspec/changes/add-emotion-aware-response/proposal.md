# Proposal

## Why

「退款发起后多久到账」和「等得太烦了，退款发起后多久到账」需要同一份政策依据，后一句还需要顾客感到问题被重视。在[闲聊与投诉分流](../archive/2026-12-25-add-chitchat-and-complaint-routing/proposal.md)稳定后，验证一次分类能否兼顾语气，遵循[产品边界](../../product-scope.md)的单一业务主诉。

## What Changes

- 在已有分类结果旁试验一个可缺省的当轮情绪字段，缺失或异常时保留有效业务分类。
- 仅在指定业务回复中加入一句受控的体谅用语，保持政策正文、引用、工具和权限不变。
- 同题比较识别质量、实际回复体验、业务退化和调用成本。采用前保持原策略。

## Capabilities

### New Capabilities

- `support-response-tone` 当轮情绪信号、受控措辞与独立降级。

### Modified Capabilities

- 无。业务标签、办理状态和人工授权契约保持不变。

## Impact

涉及分类器适配、当前请求内的回复组装、共享响应、聊天展示及 Promptfoo 评测。不增加模型服务、数据库字段或遥测中的情绪标签。
