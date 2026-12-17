# 流程记录

## 2026-12-17 · 起草

- 用户要求「memory 先验收通过吧，然后单独开个 change 做文档向量预计算和性能优化，先写文档，不开发」。本项承接[会话记忆验收](../archive/2026-12-17-add-conversation-memory/verification.md)，独立评估性能收益。原始技术基线为 `d72181e`，复验记录为 `5bb1976`。
- 已起草[提案](proposal.md)、[设计](design.md)、[五项任务](tasks.md)与三份规格增量，覆盖[混合检索](specs/hybrid-policy-retrieval/spec.md)、[追踪](specs/support-tracing/spec.md)和[评测](specs/support-evaluation-baseline/spec.md)。不改变语料内容、回答策略、商品数据库或页面。
- 提议先做离线生成与核验，再接入在线检索。部署演练和阶段计时可以并行，最后独立对照。拟采用只读文件和一个可选路径，保留现部署兼容方式。验证范围为接口、流式接收端和隔离容器。
- **待确认**　范围、任务粒度、验证范围和性能门槛。建议主测 100 对，另用原 20 道独立单问保护既有体验。真机预算须在开跑前估算并确认。未创建执行票，未放行开发，未运行评测，未变更部署。

## 2026-12-17 · 范围确认与拆票

- 用户确认四项关卡：**范围与任务粒度**按 proposal/design/tasks/specs 原样通过；**验证范围**免浏览器实测，用 HTTP、SSE 接收端及隔离容器覆盖；**性能门槛**按 design §5 冻结（主测 100 对 + Memory 20 道独立单问保护组）；**真机预算**先替身后真机——开发期只用替身回归，真机评测运行前单独估算并等确认。
- `openspec validate precompute-policy-vectors --strict` 通过；`openspec status` 返回 `isPlanningComplete: true`。确认对象为当前草案 proposal、design、三份 spec delta、tasks.md 的原文。
- 工作区存在他人改动（`M src/server/chat/route.ts`，未跟踪 `docs/`、`lessons/` 等）。后续交付保留并限定 diff 在本票范围。
- 核对 tracker：`jimchou-h/shopcare-agent` 无本 change 旧票、无开放 issue。已按依赖顺序发布五票，均带 `needs-triage`：
  - **#132** ← task 1.1（无依赖）发布前生成并离线校验公开政策向量
  - **#133** ← task 1.2（依赖 #132）顾客复用同一版向量与失配降级
  - **#134** ← task 1.3（依赖 #133）隔离环境发布、重启与回滚
  - **#135** ← task 2.1（依赖 #133，可与 #134 并行）分段计时与脱敏追踪
  - **#136** ← task 2.2（依赖 #134、#135）配对评测与采用结论
- **分诊放行**　用户已同意拟议映射。已将 #132/#133/#134/#135 标为 `ready-for-agent`，#136 标为 `ready-for-human`（tracker 原缺 `ready-for-human` 标签，按分诊约定补建）。进入按票开发：先做无依赖的 #132。

## 2026-12-17 · #132 交付（task 1.1）

- 开发者按逐行为 TDD 完成：新增 `src/server/faq/policy-vectors/{types,artifact,build,verify,cli,index}.ts`，调整 `src/server/faq/vector.ts`（导出默认模型/维度、供应商响应用 zod 从 unknown 解析并核对序号），`package.json` 增加 `build:policy-vectors`。`tasks.md` 勾选 1.1。
- 关键实现：每条公开条款一行、问法不重复建行；`inputDigest` 覆盖 access/有效期且校验和先比；乱序批次按序号绑定、按 ID 升序落盘；错序/错维/零向量/非有限值/超时/语料失败均拒绝且不覆盖已发布文件；同内容复用、不同内容拒覆盖；原子写（同目录临时文件→回读校验→rename，失败回滚）；16 MiB 上限；CLI 仅输出脱敏摘要，校验路径不加载凭证。产物 JSON 字段：`formatVersion/encodingVersion/corpusVersion/corpusFingerprint/inputDigest/provider/model/dimensions/builtAt/buildMs/count/rows[{clauseId,vector}]/stats/checksum`。
- 验证证据：定向 `npx vitest run tests/policy-vector-build.test.ts tests/policy-corpus.test.ts tests/vector-adapter.test.ts` 31/31 通过；全量 `pnpm test` 136 文件 / 1364 例通过（1 文件 2 例跳过，需 `ANSWER_CACHE_TEST_URL`）；`pnpm typecheck`、`pnpm build`、`openspec validate precompute-policy-vectors --strict` 通过。编译后 CLI 离线校验退出 0、缺 Key 构建退出 1。全程替身，零真实付费请求。
- 交付状态：本地提交（pending_push）；按仓库近期实践，票待整 change 验收后统一推送并关闭，#132 暂保持 open。1.2 可直接读产物：`verifyPolicyVectorFile(path,index,options)` / `verifyArtifact(raw,index,options)`，行按 ID 升序。
- 遗留：语料 Markdown 仍不解析 `access`/有效期，测试按 `FaqEntry` 注入；不影响 1.1 契约。

## 2026-12-17 · #133 交付（task 1.2）

- 开发者按逐行为 TDD 完成：新增 `src/server/faq/policy-vectors/runtime.ts`（实例级只读索引加载与语料签名），调整 `config.ts`（`POLICY_VECTOR_INDEX_PATH`，空串按未设置）、`app.ts`（启动只读加载一次并注入）、`chat/answer-question.ts`（四处向量点改为复用共享文档索引、仅编码问题）、`faq/corpus.ts`（导出 `POLICY_INDEX`）、`policy-vectors/index.ts`；新增 `tests/policy-vector-runtime.test.ts`。`tasks.md` 勾选 1.2。
- 关键实现：`loadRuntimePolicyVectorIndex` 三态 `unset/ready/unavailable`，启动时校验不发外呼；本轮以 `corpusVersion + corpusSignatureOf`（覆盖含受限条款的全量语料、access、有效期）判定能否复用，注入语料/不同权限集合不匹配即不可用；`unavailable` 时不编码问题、不重建、走 BM25 并记录稳定原因；有效索引每问段只编码一次问题、文档编码为 0；临时失败、无客户端、精排失败、预算拒绝各走原路线。未设置路径保留逐次在线构建旧行为。
- 验证证据：定向 `policy-vector-build/runtime/vector-retrieve` 38/38；相关 8 文件（JSON/SSE/联合/多问/缓存/预算/降级）75/75；全量 `pnpm test` 137 文件、1380 例通过（1 文件 2 例跳过，需 `ANSWER_CACHE_TEST_URL`）；`pnpm typecheck`、`openspec validate precompute-policy-vectors --strict` 通过。全程替身，零付费外呼。
- 交付状态：本地提交（pending_push），票待整 change 验收后统一推送关闭。给 1.3 入口：配置 `POLICY_VECTOR_INDEX_PATH`；`loadRuntimePolicyVectorIndex({path,index:POLICY_INDEX,expected})`，失败态 `{status:'unavailable',code,reason}`。
- 并发改动：`AGENTS.md`、`README.md` 及新增 `docs/shopcare-knowledge.md` 属他人并行工作，未纳入本票。
