# 预计算政策向量：隔离环境发布、重启与回滚演练

本页演示如何发布和撤销预计算制品。对应归档变更的任务 1.3，业务检索逻辑保持不变。演练在隔离目录、测试语料与替身供应商下完成，**不操作线上实例、不发真实付费请求**。生产切换需另行授权。

按[归档设计的迁移计划](../../openspec/changes/archive/2026-12-17-precompute-policy-vectors/design.md#migration-plan)，发布前用同版镜像离线构建并校验向量，以只读方式挂载到 `app`，设置 `POLICY_VECTOR_INDEX_PATH` 后重启。失败时换回匹配旧版或撤销路径重启。健康检查只说明语料可用，**无法证明预计算已生效**。

本次已完成工程验收。实际启用前仍须在隔离环境完成下方演练和[真实服务对照](../../openspec/changes/archive/2026-12-17-precompute-policy-vectors/design.md#真实服务对照)。在此之前保持路径未设置。

## 0. 边界与产物位置

- 密钥与向量制品 **不进镜像、不进 Web 静态目录、不进 Git**。`.env` 只放服务端运行凭证且已被 `.gitignore` 忽略；本演练用替身供应商，不写任何真实 Key。
- 独立输出目录放在仓库外，例如仓库根的下级相对路径 `../shopcare-policy-vectors/`。不要写入 `content/`、`dist/`、`docs/`、`data/`（订单共享卷）或网页目录。
- 订单库（SQLite/`shopcare-data` 卷）、Redis 与 `orders-mcp` 服务配置保持原样；演练用临时 SQLite 文件，不打开真实订单库，也不配置 `REDIS_URL`。
- 全程使用同一个应用镜像标签（如 `shopcare-agent:local`）。发布步骤只重启容器，不执行 `docker build` 或带 `--build` 的 compose 命令。

以下命令对应默认云端提供方。宿主机离线使用[本地 BGE](../guides/local-embedding.md)时，构建和校验须同时指定本地提供方，512 维文件独立保存。

可选本地应用镜像使用[独立的发布与恢复流程](../guides/local-embedding.md#在容器中使用本地编码)。严格启动从发布记录接收 `POLICY_VECTOR_INDEX_SHA256`，对随后解析的同一份字节核验整文件摘要。核验与预热都通过后才监听。

## 1. 普通构建不需要向量密钥

在干净终端执行（Git Bash 语法；即使 `.env` 里留有 Key，普通构建也不会加载它发外呼）：

```bash
env -u SILICONFLOW_API_KEY -u EMBEDDING_MODEL pnpm build
```

`package.json` 的 `build` 只跑 `build:web` 与 `build:server`。`Dockerfile` 的构建阶段同样只执行 `pnpm build`，运行阶段仅 `COPY dist`、`COPY content` 并以 `USER node` 运行 `node dist/server/index.js`。运行镜像用生产依赖即可执行编译后的命令：

```bash
node dist/server/faq/policy-vectors/cli.js --verify <文件>
```

演练测试只断言编译后的 CLI 存在且可离线运行，避免与并行开发中的其它服务端文件相互干扰；普通构建的无密钥属性由 `package.json`/`Dockerfile` 契约和独立的 `pnpm build` 验证。可复跑命令：

```bash
npx vitest run tests/policy-vector-deploy.test.ts
```

## 2. 发布前离线构建（一次性进程注入 Key）

真实发布才执行本步，且必须使用发布专用的一次性凭证；演练阶段跳过，改由测试替身生成同契约制品。

```bash
mkdir -p ../shopcare-policy-vectors/2026-12-02.1
SILICONFLOW_API_KEY="<一次性发布专用 Key>" \
EMBEDDING_MODEL="BAAI/bge-large-zh-v1.5" \
  node dist/server/faq/policy-vectors/cli.js \
  --output ../shopcare-policy-vectors/2026-12-02.1/policy-vectors-2026-12-02.1.json
```

- 只有 `--output` 会读取凭证并发编码请求；输出为脱敏 JSON 报告（版本、指纹、规模、耗时、外呼数），不含 Key、原文或向量。
- 保留上一版制品文件。同内容重复发布复用，不同内容不会覆盖已发布文件。
- 演练替身版本见 `tests/policy-vector-deploy.test.ts`：用固定向量供应商在临时目录生成有效版与错版，全程零网络。

## 3. 离线校验（无需密钥）

用目标运行镜像或本机编译产物校验；**校验路径不加载凭证**：

```bash
env -u SILICONFLOW_API_KEY -u EMBEDDING_MODEL \
  node dist/server/faq/policy-vectors/cli.js \
  --verify ../shopcare-policy-vectors/2026-12-02.1/policy-vectors-2026-12-02.1.json
```

成功时退出码 0，输出 `{"ok":true,...}`。错版（语料/模型/维度/访问范围/有效期变化）、篡改、损坏或缺失都会返回非零退出码和稳定原因码，例如 `policy_vector_artifact_mismatch`、`policy_vector_checksum_mismatch`、`policy_vector_io_failed`。失败时不要发布该文件。

## 4. 只读挂载、启用与重启

1. 在 `docker-compose.yml` 的 `app.volumes` 中取消下一行注释（模板已给出，默认保持注释以免普通启动产生额外挂载）：

   ```yaml
   # - "../shopcare-policy-vectors:/app/policy-vectors:ro"
   ```

   宿主机相对路径 `../shopcare-policy-vectors` 位于仓库外，容器目标固定为 `/app/policy-vectors`，`:ro` 保证应用只读。不要把它挂到 `/app/data` 或网页目录。

2. 在未被 Git 跟踪的 `.env` 中设置容器内路径（**不要提交 `.env`**）：

   ```text
   POLICY_VECTOR_INDEX_PATH=/app/policy-vectors/2026-12-02.1/policy-vectors-2026-12-02.1.json
   ```

3. 用独立 compose 项目名重启 `app`，不加 `--build`：

   ```bash
   docker compose -p shopcare-pv-drill up -d --force-recreate app
   ```

   启动时只读加载一次；加载与校验不外呼，不重建索引。`orders-mcp`、`answer-cache`、订单卷与外部服务均不改动。

## 5. 核验清单

- **加载状态**：先以 CLI `--verify` 确认文件有效；启动后用同一固定问句对照启用前后响应。当前没有单独的索引状态接口，`/healthz` 只表示语料可用，不能证明预计算生效。
- **首问来源**：演练中用 `tests/policy-vector-deploy.test.ts` 注入的路线观测器断言 `route: 'vector'`、`degraded: false`，且首个政策问的引用为 `faq-exchange-window`。真机可开启 `TRACE_MODE=local`，在 `retrieval.candidates` Span 查看 `actualRoute`、`degraded`、`reason`、`candidateIds`；2.1 已在同一 Span 导出逐请求的 `indexSource`（`online`/`snapshot`/`unavailable`/`unused`）和按问段 `itemId` 区分的 `documentEncodeCalls`/`queryEncodeCalls`，不再只是待落地字段。
- **编码调用数**：演练替身断言有效索引下首问只有 1 次输入长度为 1 的编码，文档编码为 0；重启/换问不触发整库编码。脱敏轨迹按调用点真实类型计数：逐次编码每问段文档 1、问题 1，预计算命中为文档 0、问题 1；官方适配器已自上报时不重复计数。真机以供应商用量和上述轨迹交叉核对，演练不发起任何真实外呼。
- **商品联合精排**：联合问答沿用普通政策问答的 `retrieval.rerank` Span，记录 `applied`、`reason`、`beforeIds`、`afterIds` 与实测耗时；超时沿用融合顺序时 `applied=false` 且名次不变，未进入精排则不写该 Span。实际发给回答模型的政策条款 ID 与顺序以 `generation.answer.modelInputCandidateIds` 为准；与 `evidence.selection.candidateIds` 分别查看，详见[追踪排障](../guides/troubleshooting.md)。
- **引用与答案**：固定问句（如「换货期限是多久？」）逐题比对候选顺序、入模、引用 ID 与答复，出处仍指向当前政策原文。
- **降级**：把路径指向错版文件、损坏文件或已删除文件后重启，响应仍可answered，但路线变为 `vector-fallback-bm25`，`reason` 带 `policy_vector_artifact_mismatch` / `policy_vector_io_failed` 等稳定码；此时不编码问题、不用旧向量、不重建。CLI 也可离线复现同一原因码。
- **边界检查**：确认 `git status --short` 没有向量制品或密钥文件；镜像、Web 目录和仓库内均搜不到 `sk-` 或向量 JSON。演练脚本只读临时目录与独立 SQLite，不触碰订单库与 Redis。

## 6. 回滚

### 6.1 换回匹配的上一版

保留的旧版制品必须与当前语料、模型和维度一致。改 `.env` 的路径指向旧文件，再次 `docker compose -p shopcare-pv-drill up -d --force-recreate app`，按第 3、5 节复核；无需迁移订单库或清空 Redis。应用镜像版本保持不变。

### 6.2 撤销配置回原路线

把 `.env` 中的 `POLICY_VECTOR_INDEX_PATH` 设为注释或空串并重启。服务端把空串按未设置处理，回到逐次在线编码整库文档的原路线；演练中对应 `loadRuntimePolicyVectorIndex(..., { path: '' })` 返回 `unset`，且首个向量问会重新编码整批文档。若同时把路径恢复到某一具体文件，则仍走该文件的启用路线；**只删除挂载文件不算回滚，只会触发降级**。

## 7. 演练命令与已知边界

```bash
npx vitest run tests/policy-vector-deploy.test.ts tests/policy-vector-build.test.ts tests/policy-vector-runtime.test.ts
pnpm typecheck
pnpm build
openspec validate --specs --strict
```

已由可复跑测试覆盖：无密钥编译、编译 CLI 离线校验、Compose 环境变量与只读挂载模板、错版/损坏/缺失降级、撤销路径回原路线、临时目录与独立 SQLite 隔离。

需真实环境才能验证、本演练未执行的边界：实际 `docker compose` 容器的 bind mount 权限与 `:ro` 生效、`node:24-alpine` 镜像内运行编译 CLI、真实供应商的构建请求与用量、真机 `TRACE_MODE=local` 轨迹、生产切换与线上服务。这些步骤需在隔离环境获授权后按上述命令执行，演练报告不得冒充已验证。
