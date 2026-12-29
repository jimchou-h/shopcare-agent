# 向量库性能基准

[项目首页](../../README.md) · [Milvus 集成验证](../architecture/vector-store.md#真实集成验证入口) · [历史基准报告](../../openspec/changes/archive/2026-12-27-benchmark-vector-store/records/benchmark-results.md)

## 离线向量库基准

`pnpm bench:vector-store` 使用本机 Docker Compose、已安装的固定镜像和合成 Float32 向量，比较 Memory、Milvus FLAT 与 HNSW。使用 Node.js 24 和项目所需的 pnpm。运行前核对本机 CPU、内存和磁盘预算，停用会干扰本次量测的重负载。维护者无需项目 `.env` 或模型 Key。业务问答、引用、真实 Embedding 及端到端 Promptfoo 的验证入口属于各自专项。

| 命令 | 计划 |
| --- | --- |
| `pnpm bench:vector-store --profile=smoke` | 1,000 条、64 个评分查询、单并发，核对三个后端和清理 |
| `pnpm bench:vector-store` | 10,000 和 100,000 条，每档 100 个预热键、1,000 个独立评分键，分别测并发 1 和 8，各重复三轮 |
| `pnpm bench:vector-store --profile=million` | 显式运行 1,000,000 条预算档，结果单列 |

标准档先用另行冻结的 1,000 个调参键，在 100,000 条上测 `M=16`、`efConstruction=200` 以及 `ef=32/64/128/256`。只有完整的第一轮扫描无合格点才追加 `M=32`。先保存候选锁和索引指纹，再生成独立评分查询。两个标准规模沿用这组已锁参数。三后端使用同一批向量字节和查询顺序，轮转测量时只保留对应数据库集合驻留，并按计划再次预热。发布就绪试搜、试搜后的首个查询、预热与稳态各有独立分母和计时。

每次运行使用自己的 `shopcare-bench-<运行 ID>` Compose 项目、专用卷和回环端口。默认自动分配端口。可显式指定 `--run-id=<16 位小写十六进制>`、匹配的 `--project=shopcare-bench-<运行 ID>` 与 `--endpoint=127.0.0.1:<端口>`。Windows 连接本机 Docker Desktop Linux 引擎，Linux 使用本机默认引擎。容器配额和固定镜像见 [Compose 配置](../../scripts/bench/compose.vector-bench.yaml)。命名空间和卷归属在建库前核验。建库管理与只读查询凭证分别使用，查询失败按严格模式结算。已有同名、目标不符或身份无法核对时终止，不能把其他实例、更改回退路径或缩小分母作为同条件重试。

运行 ID 和阶段进度会打印到终端。运行结束后查看 `reports/vector-store-benchmark/<运行 ID>/` 内的以下文件，避免 Windows 上读取活动 JSON 与替换写盘争用。

- `plan.json`、`sources.json` 固定实验协议、环境和源码摘要。`run.json` 记录完整/部分状态、输入摘要、索引回读、清理回执及资源原始采样。应用记录进程 RSS，数据库通过本地 Docker 引擎分别采集 Milvus、etcd、MinIO 内存。磁盘由无网络的临时容器读取本次专用卷的已分配块，保持被测容器的挂载边界。
- `inputs/<规模>/corpus.f32le` 是连续的 Float32 小端行向量，行号决定 `vec-` 开头的稳定 ID。`inputs/<规模>/<组>-truth.json` 记录独立余弦顺序、必命中集及第五名并列集。`candidate-lock.json` 记录标准档锁点，`rounds/` 保留每轮计划、返回 ID、耗时和失败状态。
- `summary.md` 和 `tuning.svg` 展示逐轮性能、阶段、成本和调参观测。`recomputed.json` 保留可机读分子、分母、百分位、吞吐与缺证状态。Memory 和 FLAT 的有效查询须达到 100% Recall@5。HNSW 的 95% 判据受实验完整性约束，指标和运维成本均可支持保留 Memory 默认的结论。

### 按运行目录复算报告

复算前保留运行目录。该入口读取冻结计划、真值和原始观测并重新输出报告文件。

```bash
pnpm exec tsx scripts/bench/vector-report.ts reports/vector-store-benchmark/<运行 ID>
```

标准档已保留完整的 100,000 条调参和独立对照、候选锁，而 10,000 条发生中断时，可在同一报告根目录按原锁补跑整个 10,000 条档。补跑从原计划、候选锁、真值和原始逐轮记录复核来源，使用新运行 ID 产生独立观测。保留原始失败报告及两个目录之间的相对位置，便于复算来源。

```bash
pnpm bench:vector-store --recover-10k=<原标准运行 ID>
```

固定数据可重复生成。以下命令使用默认种子的冒烟档打印摘要，与 `run.json` 的 `datasets[].fingerprint` 比对。`pnpm exec vitest run vector-benchmark-data vector-benchmark-report` 核对实际字节、独立分组、并列手算、全负短表及缺测的复算产物。

```bash
node --import tsx --input-type=module -e "import { createVectorData } from './scripts/bench/vector-data.ts'; console.log(createVectorData({ size: 1000, dimension: 1024, seed: 20261226 }).fingerprint)"
```

取消后待当前运行停止，查阅 `instance-ownership.json` 中已登记的项目、资源以及 `run.json` 的清理状态。需要补偿清理时传入本次运行 ID。未完成清理的临时访问凭证保留在本机忽略目录内的 `instance-access.json`，用于恢复时核对数据库归属，清理完成后自动移除。

```bash
pnpm bench:vector-store --cleanup=<运行 ID>
```

恢复入口重新核对实例与本次资源归属后逐项清理，`cleanup-recovery.json` 保存回执。归属证据不足的资源保留，失败时保留报告并返回非零。

### 离线向量基准证据维护规则

**R-2** 适用于新增或调整离线基准计划、选参、报告复算、补跑准入或相关证据格式。

1. 继续使用冻结 v1 时，让执行、复算与恢复共用协议取值和调参证据判定。两个持久化计划和标准档、补跑的实体锁应能互相核验。要修改实际计量、分母、门槛和选参时，冻结新协议版本并单列报告，保存原版本资料。
2. 扫描的每个索引参数、并发和重复轮次都要有唯一且完整的观测。锁前核对查询、实际身份、阶段和资源窗口。缺轮或失败停在锁前。完整 M=16 无合格点时才扩展 M=32，两批完整仍无合格点时可按诊断锁进行对照。补跑复用来源的完整 100k 证据以及原 10k 的计划和锁，从原始记录取证，不依赖 `recomputed.json` 的缓存结论。v1 复算采用已保存的独立真值，核对集合格式、查询指纹和观测身份。重新计算真值可另按原始语料执行。
3. 用离线替身和历史复制件核对允许与拒绝路径。至少覆盖完整扫描、丢失非胜选 `ef=256` 轮、重复补位、错组合、实际身份或资源缺证、冻结门槛漂移和旧 10k 按锁恢复。执行拒绝时检查无锁文件和无独立查询。验证真实计划、副本锁和固定分母的可回读证据。
