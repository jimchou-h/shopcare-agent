# Proposal

## Why

维护者想知道同一段退款条件为何会被切掉、商品表格为何混淆单次与总续航。只看几个漂亮片段无法决定采用哪种方法。对应[产品目标](../../../product-scope.md)中的知识出处、可复跑评测和失败归因。让学习者从原文看到切口、检索命中和实际可供回答的上下文，并复算差异。

## What Changes

- 用同一份合成快照对照九种方法，提供逐题阅读入口、失败样例和按文档类型的建议。明确区分边界算法、重叠、计量单位和父文回填。
- 默认本地词法检索与固定向量夹具，断网可验证工程。语义效果用经批准的冻结向量另证；不给未跑方法编成绩。
- 不改现有 Promptfoo 判据、在线语料、模型及默认检索。Late Chunking 需要 token 级上下文向量，现有整段向量接口不能等价替代，留待后续。无小语言模型依赖。

## Capabilities

### New Capabilities

- `chunking-benchmark` 按原文证据而非块编号比较切分与上下文还原。

### Modified Capabilities

无。

## Impact

依赖 add-knowledge-ingestion-pipeline 的 knowledge-snapshot-v1。拟复用 scripts/bench 的隔离、锁定、复算做法与现有 BM25、评测指标定义。L2 无票，新增实验判据须设计评审。
