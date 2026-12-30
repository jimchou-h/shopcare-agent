# 本机中文 Embedding

实现和验收范围见[本地 Embedding 交付记录](../../openspec/changes/archive/2026-12-30-add-local-embedding/workflow.md)。

在 Node.js 24 宿主机上用 CPU 运行 `Xenova/bge-small-zh-v1.5`。参考项目的本地 ONNX 方案使用 FP32、CLS 池化与 L2 归一化。模型最多处理 512 个 Token，超长输入由分词器截断。输出 512 维，不能复用默认云端的 1024 维政策文件或 Milvus 集合。

## 准备运行库与权重

从仓库根目录运行一次 `pnpm --dir tools/local-embedding install --frozen-lockfile --ignore-scripts`。该目录独立锁定 Transformers.js 3.8.1 及其原生依赖，常规构建和默认 Alpine 镜像不携带本地运行库。

[工具包](../../tools/local-embedding/package.json)只对 Transformers.js 的 `sharp` 和 ONNX Runtime 的 `tar` 固定修复版本。升级上游包时复核这两个覆盖及生产依赖审计，并用 Linux 专用镜像离线重跑真实模型和制品验证。安装继续禁用钩子，避免额外下载原生库。

将参考项目缓存 `.cache/transformers/Xenova/bge-small-zh-v1.5` 整个目录复制为 `reports/models/Xenova/bge-small-zh-v1.5`，或将 [LOCAL_EMBEDDING_CACHE_DIR](configuration.md) 指向现有缓存的 `.cache/transformers`。模型目录包含 `config.json`、`tokenizer_config.json`、`tokenizer.json` 与 `onnx/model.onnx`。[适配器](../../src/server/faq/local-embedding.ts) 首次加载前核对四个文件摘要，缺失或内容不符时不下载、不外呼。权重与向量制品保留在本机。

## 用本地模型查政策

在 PowerShell 的同一终端运行。构建和启动会读取项目的本地环境文件，校验只看进程变量。用预置回答验证检索时不需要 DeepSeek 或硅基流动 Key。

```powershell
$env:CHAT_MODE = "preset"
$env:EMBEDDING_PROVIDER = "local"
$env:EMBEDDING_MODEL = ""
$env:POLICY_VECTOR_BACKEND = "memory"
$env:RETRIEVAL_STRATEGY = "vector"
$env:POLICY_VECTOR_INDEX_PATH = "reports/local-embedding/policy.json"
pnpm build:policy-vectors --output $env:POLICY_VECTOR_INDEX_PATH
pnpm build:policy-vectors --verify $env:POLICY_VECTOR_INDEX_PATH
pnpm dev
```

提问「换货期限是多久？」核对引用。预计算命中时只编码问题。省略索引路径时，服务会在请求内编码政策文档。显式路径损坏、提供方或维度不符时，查询沿用 BM25 降级。模型装载或编码失败同样降级，构建失败则返回非零状态。要回退，撤销本地提供方、索引路径及相关检索覆盖并重启。生成与 Rerank 独立配置，切换 Embedding 不会让它们在本机推理。

## 生成语义输入

```sh
pnpm knowledge:build --version v1
pnpm bench:chunking:embed --out reports/local-embedding/v1.json
pnpm bench:chunking run --vectors reports/local-embedding/v1.json --out reports/chunking/local-v1
pnpm bench:chunking report --run reports/chunking/local-v1
```

生成命令只用本机模型，读取进程的缓存目录设置。可加 `--snapshot-root` 与 `--snapshot-digest`。重复运行请换新文件和新目录。句向量只决定分界，检索排序与判分见[切分基准](chunking-benchmark.md)。不传向量仍保留缺测。

## 在容器中使用本地编码

可选镜像使用 Linux amd64、Node 24 Bookworm slim、CPU 和 Memory 向量后端。后置叠加 [Compose 本地覆盖](../../compose.local-embedding.yaml) 后，仅 app 使用本地镜像、严格启动与两项只读挂载。资源上限为 2 vCPU、1 GiB。生成、精排和缓存沿用环境文件中的选择。

### 准备并核验制品

以下为 Linux 隔离构建示例。`MODEL_ROOT` 是仓库外 `Xenova` 目录的父目录，`STAGING` 是仓库外的新版本目录。让容器 `node` 用户能读取模型并写入新目录。构建与核验不挂业务卷。

```sh
TAG=shopcare-agent-local-embedding:release-1
docker build --platform linux/amd64 -t "$TAG" -f Dockerfile.local-embedding .
docker run --rm --network none -e EMBEDDING_PROVIDER=local \
  -e LOCAL_EMBEDDING_CACHE_DIR=/opt/shopcare/models \
  --mount "type=bind,src=$MODEL_ROOT,dst=/opt/shopcare/models,readonly" \
  --mount "type=bind,src=$STAGING,dst=/release" "$TAG" \
  node dist/server/faq/policy-vectors/cli.js --output /release/policy.json
docker run --rm --network none -e EMBEDDING_PROVIDER=local \
  --mount "type=bind,src=$STAGING/policy.json,dst=/release/policy.json,readonly" "$TAG" \
  node dist/server/faq/policy-vectors/cli.js --verify /release/policy.json
```

登记核验通过的制品 SHA-256、镜像 ID、模型四文件摘要、语料版本与指纹、编码版本、提供方、模型、维度及公开条款数。发布记录保存在挂载目录之外。部署时从该记录取得期望摘要，保留旧版制品和记录供恢复。

### 预检与恢复

在候选环境文件填写 `LOCAL_EMBEDDING_IMAGE_VERSION`（例 `release-1`）、`LOCAL_EMBEDDING_MODEL_ROOT`、`LOCAL_EMBEDDING_INDEX_FILE` 和 `POLICY_VECTOR_INDEX_SHA256`。移除候选环境中旧的 `POLICY_VECTOR_INDEX_PATH`，另存旧环境供恢复。`RETRIEVAL_STRATEGY` 使用向量路线。本地选项配合 `local`、`memory` 和固定 BGE 模型。隔离核验可显式选 `preset`、`legacy`、`vector`，关闭直答、缓存和重排。

先使用同一项目名、环境文件和 Compose 文件顺序运行 `config --quiet`。对照解析结果与发布记录核实 app 的镜像 ID、严格启动参数、只读挂载和摘要。避免输出完整环境。执行下面的预检并核对退出码为 0 和 `local_embedding_deployment_ready`。预检和每次启动都在监听前执行同一校验与预热。

```sh
docker compose -p "$PROJECT" --env-file "$CANDIDATE_ENV" \
  -f docker-compose.yml -f compose.local-embedding.yaml \
  run --rm --no-deps --pull never app node dist/server/index.js --check-local-embedding-deployment
```

用候选配置执行 `up -d --no-deps --no-build --pull never --wait app` 后，核运行镜像、健康、带出处问答和逐请求轨迹。正常预计算查询的 `indexSource=snapshot`、`localQueryEncodeCalls=1`、`localDocumentEncodeCalls=0`。预检失败时保留旧 app。替换后失败时使用原项目名、旧镜像、旧环境文件和旧 Compose 命令，仅重建 app。回读合成订单和回执，核对健康、出处和原检索路线。线上授权及恢复细节见[部署技能](../../.agents/skills/shopcare-deploy/SKILL.md)。

## 验证

常规 `pnpm exec vitest run tests/local-embedding.test.ts` 使用替身。设置 `$env:SHOPCARE_TEST_LOCAL_EMBEDDING = "1"` 后运行同一命令会额外实测本机模型、政策文件、HTTP 问答与切分输入。

`pnpm verify:local-embedding-deployment <模型根绝对路径> <依赖复审记录 JSON>` 执行双镜像构建和隔离验收，报告写入 `reports/local-embedding-deployment/`。依赖记录包含两份原始锁文件的 SHA-256（`locks.root` 和 `locks.local`）、`unresolvedHighOrCriticalInProduction` 和 `dispositions`。运行需有可用的 Redis 7 Alpine、本地权重和 cgroup v2。容量报告保留三次冷启动、两组并发与逐请求轨迹。目标主机验收另行记录。
