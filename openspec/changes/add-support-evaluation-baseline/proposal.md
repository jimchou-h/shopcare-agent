## Why

现有回归测试验证业务契约。后续替换检索或流程编排时，还需要用同一份独立标注集比较回答质量、护栏误判和办理结果。

## What Changes

- 提供一条可在本地运行的评测命令，输出逐题 JSON 和 Markdown 汇总。
- 用 ShopCare 自身的合成语料和标注集建立现有检索、政策回答、换货及护栏的基线。
- 将预置模式、模型替身和显式启用的真实模型运行分别报告，记录足以复跑的版本与配置。

## Capabilities

### New Capabilities

- `support-evaluation-baseline` 提供客服链路标注、运行和报告。

### Modified Capabilities

## Impact

- 评测复用现有检索和聊天服务，用独立的测试会话与 SQLite 数据运行。报告以合成样本 ID 和安全字段定位失败。
- 后续多路检索和可复用 Flow 沿用这份基线。扩充知识库后，在同一扩充版本上补跑原方法与新方法。
