# Proposal

## Why

现有政策向量由应用进程持有。维护者已能预计算与核验向量文件，仍缺少在外部向量库中发布、验证、回滚索引版本的可复现路径。本 Change 先交付工程能力，对应[路线图的 `add-vector-store`](../../../roadmap.md#交付顺序)和[产品的证据与验收边界](../../../product-scope.md#按影响选择验证范围)。

## What Changes

- 增加可选的政策向量存储 Milvus。Memory 为默认，按现有配置运行，无需 Milvus、etcd、MinIO 或 Attu。显式选择 Milvus 时，共享政策向量召回复用同一适配器。现有仅规则或 BM25 的路径、商品自身语义、Embedding、BM25、RRF、Rerank 与证据校验保持各自契约。
- 本地独立 Compose 提供 Milvus Standalone、etcd、MinIO 和可选的本机 Attu。维护者用统一配置和离线命令初始化、检查、同步、查看、回滚及预览清理；线上处理请求只持最小只读权限。
- `sync` 消费已校验的政策向量制品，为每次版本构建独立物理 Collection，核验、加载并试搜后才切换 Alias。支持兼容版本回滚、再次同步和受保护的清理。默认使用 COSINE FLAT，可显式选择并配置 HNSW；索引只保存公开条款向量及定位和完整性所需元数据，回答仍使用应用本地权威原文。
- 向量库故障或版本不匹配时，正常请求在有限预算内降为 BM25 并维持证据核验，后台定期复核后恢复。指定后端的严格评测明确失败或记未执行，不能把降级或暖缓存作为 Milvus 成功样本。
- 本地验收使用真实 Milvus 和固定向量，覆盖权限、配置、切换回滚、降级恢复、证据归属及默认入口回归。`benchmark-vector-store` 后续独立 L2 验证 1 万和 10 万规模的 Memory、Milvus FLAT、Milvus HNSW，以冻结口径比较召回、时延和资源。HNSW Recall@5 暂定至少 95%，由独立评审在该 Change 复核。真实 Embedding 另批。商品语义、Grafana、生产启用、性能采用决定另案。

## Capabilities

### New Capabilities

- `policy-vector-store` 定义公开政策向量的版本发布、绑定、降级恢复、权限分离、回滚和受控清理。

### Modified Capabilities

- `hybrid-policy-retrieval` 预计算向量可由 Memory 或显式的 Milvus 提供，保持原检索和证据边界，并核对各自实际执行结果。
- `runtime-configuration` 明确后端配置、默认行为、启动校验及严格评测隔离。
- `support-tracing` 增加向量后端、绑定版本、耗时与降级的脱敏观察。

## Impact

- 影响政策检索编排、离线政策向量制品、运行配置、检索观测、命令和本地 Compose。首期职责限于政策向量召回、版本发布与查验，业务会话和交易数据保持原流程。
- 外部依赖鉴权及发布、回滚和清理是 L3 风险。先本地以真实存储验证，独立核对规格和对抗路径。正式上线继续执行产品发布回归要求。
