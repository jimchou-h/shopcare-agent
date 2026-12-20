# 政策覆盖记录

对照 `content/policies/` 中六份公开政策核对，范围是政策咨询的有依据答复与证据不足，个案资格和真实模型能力不在本次离线结论内。以下条款均有可问内容；目前没有排除条款。独立复核及修订题的复核结论另行记录。

| 政策 | 条款 ID | 核对的事实或边界 |
| --- | --- | --- |
| 换货 | faq-exchange-window | 签收起七天，含第七天 |
| 换货 | faq-exchange-condition | 完好、配件赠品原包装、二次销售 |
| 换货 | faq-exchange-shipping | 质量问题往返、非质量寄回 |
| 换货 | faq-exchange-process | 审核、寄回、签收后发新货 |
| 换货 | faq-exchange-multiple | 同一售后周期两次 |
| 退货 | faq-return-window | 签收起七天无理由 |
| 退货 | faq-return-shipping | 无理由寄回、质量问题往返 |
| 退货 | faq-return-condition | 完好、附件包装、二次销售 |
| 退货 | faq-return-refund | 签收且验收无误后发起 |
| 退款 | faq-refund-timeline | 发起后支付渠道及跨境时限 |
| 退款 | faq-refund-route | 原支付账户，不可换账户 |
| 退款 | faq-refund-partial | 部分退货和配件缺失 |
| 配送 | faq-shipping-fee | 99 元、8 元、偏远地区 |
| 配送 | faq-shipping-timeline | 现货付款后发货、预售 |
| 配送 | faq-shipping-delay | 72 小时未更新、确认丢失 |
| 配送 | faq-shipping-signature | 代收、破损拒收 |
| 地址 | faq-address-before | 发货前自助修改一次 |
| 地址 | faq-address-after | 发货后承运方改派不保证 |
| 地址 | faq-address-scope | 大陆范围、不换收件人 |
| 保修 | faq-warranty-period | 签收起 12 个月及排除条件 |
| 保修 | faq-warranty-process | 订单号、故障描述、审核 |
| 保修 | faq-warranty-damage | 运输损坏走退换或理赔 |

无依据题已由独立复核人对照整份有效政策逐题确认。检索未命中本身不足以判定无依据。

## 冻结覆盖与评测边界

新增有依据题按公开条款一一映射如下；每个 ID 前缀为 `policy-expanded-`：

| 条款 | 样本编号 |
| --- | --- |
| faq-exchange-window | 001–003 |
| faq-exchange-condition | 004–006 |
| faq-exchange-shipping | 007–009 |
| faq-exchange-process | 010–012 |
| faq-exchange-multiple | 013–015 |
| faq-return-window | 016–018 |
| faq-return-shipping | 019–021 |
| faq-return-condition | 022–024 |
| faq-return-refund | 025–027 |
| faq-refund-timeline | 028–030 |
| faq-refund-route | 031–033 |
| faq-refund-partial | 034–036 |
| faq-shipping-fee | 037–039 |
| faq-shipping-timeline | 040–042 |
| faq-shipping-delay | 043–045 |
| faq-shipping-signature | 046–048 |
| faq-address-before | 049–051 |
| faq-address-after | 052–054 |
| faq-address-scope | 055–057 |
| faq-warranty-period | 058–060 |
| faq-warranty-process | 061–063 |
| faq-warranty-damage | 064–065 |

066–088 为独立复核的无依据题，对照关系见 [policy.json](../../../../scripts/eval/promptfoo/dataset/expanded-v1/policy.json)。扩展后 75 道有依据、24 道无依据，另有 1 道历史诊断不计入日常指标。

退款计算基数和代收权限在原文里有歧义。034–036 收窄为询问条款原文，046 问代收签收后是否视为送达，048 问外包装破损能否拒收。修订后的问题已重新复核，不推断退款金额或代收权限。

冻结前用完整命题标注承担方、时间前提和否定结论。018 的初始固定回答只说明期限，遗漏超期结论。核对退货政策原文后补全该固定回答，保留遗漏结论的失败反例。最终运行记录见 [验证记录](verification.md)。
