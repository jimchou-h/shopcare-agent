# 离线文档切分基准

在仓库根目录用 [Node.js 和 pnpm](development.md) 运行。每次使用新的运行目录。以下命令用七类合成资料及冻结的 70 道开发题。

```sh
pnpm knowledge:build --version v1
pnpm bench:chunking plan
pnpm bench:chunking run --out reports/chunking/lesson-v1
pnpm bench:chunking inspect --run reports/chunking/lesson-v1 --strategy window-64 --doc demo-policy-return
pnpm bench:chunking inspect --run reports/chunking/lesson-v1 --strategy structure --query faq-01
pnpm bench:chunking report --run reports/chunking/lesson-v1
```

知识快照存放在其他目录时，以上基准命令加 `--snapshot-root <目录>`。计划与运行默认打开冻结的 v1 摘要。复算从运行计划取摘要，并重新核实题集与判分器版本。旧运行的锁定制品可直接查阅。详见[知识快照指南](knowledge-ingestion.md)。

## 从原文查到排名和分数

- 用 `--doc` 查原文、文档版本、块 ID、零基码点区间和切口原因。重叠、重复表头和问题前缀在 `spans` 中有对应来源。用 `--query` 查首轮原始排名、每名补全的证据以及 2048 码点预算内实际可见的文本。
- `plan.json` 固定快照、题集、策略序列、计时器、候选代码与参数。`builds.json` 记录块、父段和建库开销。`rounds.jsonl` 按每策略 210 行保留三轮结果，`quality.jsonl` 按每策略 70 行记录首次质量判定。 `report.json` 汇总，`run-lock.json` 校验上述产物。
- 四项排序指标等权汇总 56 道有据题。14 道无据或过期题单独统计空检和干扰返回。召回以同版原文区间计分，父文只在回填阶段计入预算。切口导致证据不完整时可从召回和上下文分别定位。
- 检索先按日期和资料范围过滤。建库后预热全题一次，单并发交错三轮。计时涵盖查询、排序和上下文组装。统一 Token 计量按实际文本另行结算。超过 2 秒的同步查询在返回后记为超时，质量计零，耗时保留。失败、超时、跳过、缺行和不稳定都会阻止比较胜出。

## 语义输入与 Token

已有本地 BGE 权重时，按[生成语义输入](local-embedding.md#生成语义输入)运行并保存到新目录。这组向量只决定在哪里切分，排名仍用同一个词法检索器。

默认从冻结资料生成确定性向量夹具，正式语义组标记缺测，夹具在报告中单列。已获准并准备好真实离线向量时，向计划与运行传入 `--vectors <本地 JSON>`。用 [semanticInput](../../scripts/bench/chunking/semantic.ts) 得到指定快照的有序切句、原文区间和摘要。文件声明 `schema` 为 `chunking-semantic-v1`，`source` 为 `embedding`，并提供 `snapshotDigest`、`sentenceDigest`、`model`、`dimension` 及原序的 `sentences`（每句的 `docId`、`revision`、`start`、`end` 和 `vector`）。切句次序、覆盖和向量形状须完整匹配。CLI 仅读本地文件。

Token 用开发依赖 `js-tiktoken@1.0.21`（MIT）随包提供的 `cl100k_base` 词表。记录词表摘要与实际编码数，编码数是本实验单位。九法切口、得失和复跑命令见[实验记录](../../openspec/changes/archive/2026-12-30-benchmark-chunking-strategies/results.md)。
