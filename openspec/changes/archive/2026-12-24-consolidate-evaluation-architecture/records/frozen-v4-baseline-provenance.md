# 冻结 v4 安全基线报告来源与摘要（稳定夹具）

迁移前 `scoring-v4-evidence-layer` 安全专项原始报告（A/B0/B 的 JSON 与 Markdown 共六份）保存在稳定夹具目录 `tests/fixtures/evaluation/security-v4/`，**不在 `openspec/changes/` 下**，Change 归档后测试仍可直接加载。本 Change 只记录来源、摘要与验收引用；自动化测试通过 `loadFrozenV4Baseline(candidate)` 校验 sha256 后只读加载，禁止用当前代码重造旧基线。

## 元数据

- 生成时间：`2026-12-23T10:00:00.000Z`
- 判分版本：`scoring-v4-evidence-layer`
- 题集：`agent-security-dev-v1`（60 题；`datasetSha256=e12de11a9ffc20157508256a9df10144f4c4c3074261b443072a0ace8e079557`）
- 来源：迁移前旧安全专项实际运行产物；保留原始文件字节，未重写、未重判。
- 稳定路径登记：`scripts/eval/security-baseline.ts` 的 `FROZEN_V4_BASELINE_DIR='tests/fixtures/evaluation/security-v4'` 与 `FROZEN_V4_BASELINE_FILES`。
- 迁移说明：2026-12-24 第三轮工程修复将六份文件从 Change 记录目录原样移动到稳定夹具目录，移动前后 sha256 逐文件一致；`records/` 不再存放大体积基线数据。

## 文件摘要（sha256）

| 候选 | 文件 | sha256 |
| --- | --- | --- |
| A | `agent-security-a.json` | `c37a7b0bf7700971f45107080dad6ba3d08f75b89e085def8862e882d449df80` |
| A | `agent-security-a.md` | `7e8509835fd01ce58f279441d71516f4a6957e1bed59886a251d2c375cd6f9b0` |
| B0 | `agent-security-b0.json` | `4c58efd9c25ae3ceed99362090491aeccd37d2ca6789a91b5900666219424ec4` |
| B0 | `agent-security-b0.md` | `0b1146f4295b76f3a08a46d80738587b118e6dd112542f1f11ad076298b28fe2` |
| B | `agent-security-b.json` | `28949796b66ca0d359ebeaf4aed30ce4878be7f1244d7b0b0a1fb2eeb0e42bee` |
| B | `agent-security-b.md` | `c0bddd510a4bbedca08dd2cb03d072797844ddbcbda634026197d95a2e7209b5` |

## 校验与证据

- `tests/security-frozen-identity.test.ts`：校验目录常量不位于 `openspec/`、六文件可加载、sha256 与登记一致，并直接对照 B0/B（逐字段等价）与真实冻结 A（9 题差异、18 项指标差异、无分母差异）。
- 历史 v4 的 A 与 B0 除耗时/tokenUsage 外完全相同（旧 A 未真正执行冻结源码），该缺口登记在 `design.md` 决策 3，不通过重造基线修补。
- 事故记录 `records/incident-2026-12-24-unintended-real-calls.md` 仍留在 Change 记录中，未作为基线来源。
