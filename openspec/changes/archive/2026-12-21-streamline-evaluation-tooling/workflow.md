# 交付记录

## 授权与范围

2026-12-21，用户确认开始本地开发，基于 main 的 `3dd9001`。本次不含提交、推送、归档或部署。

- L2，可逆的工具等价重构。沿用[现行规格](../../../specs/support-evaluation-baseline/spec.md)和[按影响选择验证范围](../../../product-scope.md#按影响选择验证范围)，无增量规格。无关联工单，进度只在[任务清单](tasks.md)维护。
- 建议按[设计](design.md)保留独立冻结校验及专项入口。若发现需要更改判据、版本、外部命令或历史格式，先单列影响再确认。授权、隐私或外呼边界变化须重新判级。
- 主会话负责范围和取舍。执行者先做 1.1 和 1.2，可并行盘点调用方与采集基线。完成两项后串行推进 2.1 → 2.2 → 2.3 → 2.4 → 3.1，避免同时改同一入口。未参与实现者负责 3.2，主会话核对证据与交付状态。

## 实施后的验证

- 依据设计第 4 节，记录旧版和候选版本、固定输入摘要、运行条件、每项命令和结果。必达条件为所有业务差异可核对且无语义变化、无额外外呼、无越界字段。报告缺失或分母漂移不能签作通过。
- 使用离线公开夹具和临时合成私有目录。无需新业务盲题，不访问真实留出集，不调用付费模型或裁判。保留独立代码验收。
- 同一候选集中核对 `pnpm typecheck`、`pnpm test`、`pnpm check:structure`、`pnpm build`、`pnpm eval --run-id=ci --out=reports/eval/promptfoo` 和[CI](../../../../.github/workflows/ci.yml) 的 Docker 构建、Compose 与 smoke，另跑 OpenSpec 严格校验。复用同版本同条件有效证据。
- P0/P1 或必验缺证阻塞，P2/P3 默认记录跟进。签收、归档、推送与部署分别核实，本次仅授权开发和验证。

## 本地执行记录

- 1.1　package.json 的 eval 经 entry.ts 分派列表、登记评测与公开单套或 all。eval:view 依赖历史对照，读取 report.json 和同目录 promptfoo-results.json，必须保留。删除范围限于公开路径重复的清单映射、结果索引与写入模板。[专项入口](design.md#3-专项入口处置)和独立裁判仍有脚本及测试消费者，原样保留。
- 环境为 Windows、Node 24.9.0、pnpm 10.28.2。旧实现先跑 tests/promptfoo-denominator.test.ts，8/8 通过，含两套扩展样本乱序、少一条、重复与未知 ID。
- Docker 29.10.1 本地构建通过。隔离 Compose 项目 shopcare-streamline-bb30cdfe 使用 restricted、preset、legacy、rule 与临时密钥，端口 23896。两个服务就绪，pnpm smoke 12/12 通过，临时容器和卷已清理。此项仅覆盖 Dockerfile 实际复制的生产输入，整合时核对这些输入没有变化。

### 1.2 旧版快照

旧版脚本与 3dd9001 一致。初次临时目录未能留存，最终只采信重跑前后核对脚本无差异的 baseline-final。运行 pnpm eval --mode=fixture --suite=<intent|policy|all> --out=<隔离目录> --run-id=<版本>-<套件>，扩展另加 --profile=expanded-v1。六组退出码均为 0，本地忽略目录 reports/eval/streamline-local/baseline-final 保存了日志、退出码、8 份原生结果和对应投影。

| 版本 | 意图通过 / 计划 | 政策通过 / 计划 | 替身调用（意图、政策） |
| --- | --- | --- | --- |
| 默认 | 15/15 | 11/12 | 15、12 |
| expanded-v1 | 100/100 | 99/100 | 100、100 |

两套政策的 policy-ambiguous-01 均为 needs_review，保留在计划分母中。上述比例只反映固定夹具，不代表线上模型质量。

### 2.1 至 2.4 实施与核证

- 2.1　[公开读取](../../../../scripts/eval/promptfoo/public-data.ts) 共用套件清单映射，列表按需验证扩展集，版本计划量仍取独立配额。原预检替身只返回空值，改为使用真实公开夹具并单独注入摘要损坏。expanded-run-preflight 与 promptfoo-denominator 定向 12/12 通过。
- 2.2　[执行入口](../../../../scripts/eval/promptfoo/run.ts) 用 indexNativeResults 检查结果 ID，reportSummary 共用覆盖和摘要；两套业务判断及缺行内容独立保留。加入缺诊断样本与错误哨兵断言。早期定向批次出现 SQLite 临时路径错误，正常系统临时目录下全量日志确认 intent 5/5、policy 8/8、denominator 9/9 通过。
- 2.3　统一执行和写入，保持意图 4、政策 1 并发，禁用缓存。eval:view 直接读取[历史比较](../../../../scripts/eval/promptfoo/comparison.ts)。实测旧版默认政策单跑与 all 同套报告均执行 12 条，可比较，退出 0；默认和扩展跨版拒比，返回版本、数据、响应及分组不一致，退出 1。
- 2.4　保留仍有调用方的比较导出和专项回放入口，README 新增两条职责索引。项目检查覆盖 258 个文件。Dockerfile 输入与基准一致。

### 3.1 本地整合验证

候选为 3dd9001 加本地修改。对 README.md、scripts/eval/promptfoo 下 entry、run、view、comparison、public-data 五个 TS 文件和 tests 下 expanded-run-preflight、promptfoo-denominator 两个测试文件，按相对路径升序依次拼接路径、NUL 和 LF 正文计算 SHA256，得到 `77d9512510b3d5e767213a4275acd666b61c13fe8cdecf1778fe5927fcc9a852`。五份脚本的文件哈希均与候选运行记录一致。

- 新版重复 1.2 的六条命令，退出码均为 0。两版各执行 454 条次（单套合计 227，all 重复 227）。逐条比对 8 份原生结果及 8 份业务投影，排除运行标识、生成记录 ID、时间与路径后无差异。两份 all 汇总逐字节一致，两版单跑与组合运行的对应套件均一致。调用数和待复核项同表。
- 补充缺诊断样本后，从基准抽取的旧实现和候选运行同一套 denominator 测试均 9/9 通过。旧副本抽取时中文文档路径有警告，评测源码、数据及测试可用。
- pnpm typecheck、pnpm check:structure、pnpm build、pnpm eval --run-id=ci（隔离输出）、OpenSpec 严格校验均通过。pnpm test 退出 0，185 个文件共 1789 项通过，未提供 ANSWER_CACHE_TEST_URL，按约定跳过真实 Redis 集成文件的 2 项。Docker 与 smoke 结果见前文。
- 本地证据位于 reports/eval/streamline-local 下的 candidate、candidate-diff.json、candidate-single-all.json、candidate-evidence.json、vitest.log 和各检查日志。仅本地核证，未触发远端 CI，未使用付费服务或真实留出题。

### 3.2 独立规格验收

独立验收者核对上述同一候选，另跑 6 个文件 30 项，全部通过。抽验扩展政策仅返回 99 条时保留 100 计划、99 执行、1 未执行，缺诊断、乱序、重复和未知 ID 的处理符合原契约。未发现阻塞或需跟进的缺陷。技术验收通过，待人工签收，未提交、推送或归档。

## 2026-12-21 签收与归档

用户明确签收上述候选并授权归档、提交和推送。实施提交为 `918275c`。归档前复核候选摘要一致，交付只排除 README 原有空白差异并删除两个新模块的多余末尾空行，沿用本轮全部行为证据与 Redis 未验说明。8/8 任务已完成，无关联票，无规格增量。远端交付以 Git 历史为准，本次未部署。
