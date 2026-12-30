# 政策向量库（本机隔离 Milvus）

[返回操作指南](../guides/operations.md) · [运行配置对照](../guides/configuration.md)

默认应用只使用进程内 Memory 政策向量，不需要 Docker、Milvus 或额外凭证。显式选择 `POLICY_VECTOR_BACKEND=milvus` 时，应用按 [运行配置](../guides/configuration.md) 校验地址、数据库、Alias、只读身份、超时与索引参数，并在监听前拒绝非法或矛盾配置。未取得已核验版本时，请求按既有 BM25 路线执行并继续核对证据。

## 隔离栈与固定版本

`compose.vector.yaml` 使用独立 Compose 项目 `shopcare-vector`、私有网络与命名卷 `vector-etcd`、`vector-minio`、`vector-milvus`，不与业务 Compose 共用数据卷。镜像固定为：

| 组件 | 固定镜像 |
| --- | --- |
| Milvus Standalone | `milvusdb/milvus:v2.6.28` |
| etcd | `quay.io/coreos/etcd:v3.5.25` |
| MinIO | `milvusdb/minio:RELEASE.2024-12-18T13-15-44Z` |
| Attu（可选） | `zilliz/attu:v3.0.0` |

etcd 与 MinIO 不映射宿主机端口；Milvus 只绑定 `127.0.0.1` 的 `19530`，可选 Attu 只绑定 `127.0.0.1` 的 `18000` 且仅在 `attu` profile 下启动。Compose 启用 Milvus 鉴权，MinIO 与 Milvus 在缺少由离线命令注入的随机凭证时拒绝启动，模板不保存默认口令。Attu 仅用于本机查看，不注入管理身份，默认 `up` 不启动它。

## 本机命令

在仓库根目录或任意目录使用脚本位置解析同一项目根与状态目录：

```bash
pnpm vector:up       # 启动独立栈并等待真实 Milvus 健康响应
pnpm vector:init     # 创建隔离库、只读/管理角色与身份，校验拒绝路径并清除默认 root 口令
pnpm vector:doctor   # 只读核对可达、只读权限、拒绝写入、实际 Alias 与待核实发布状态
pnpm vector:down     # 停止容器并保留三个命名卷，重启后可回读数据
pnpm vector:sync --artifact <已校验制品.json>   # 全量发布并切换 Alias
pnpm vector:status   # 脱敏查看当前发布、实际 Alias 与待核实意图
pnpm vector:rollback <physicalName|publishId>   # 回滚到兼容已验版本，不重新编码
pnpm vector:prune    # 默认只预览保留/可清理理由
pnpm vector:prune --apply <name1,name2>         # 在同一锁内重验后删除精确批准的旧集合
pnpm vector:recover --operation <id> --confirm-stop-write  # 停写核实后解除未决保护
```

等价直接调用：`node --import tsx scripts/vector.ts up|init|doctor|down|sync|status|rollback|prune|recover ...`。需要本机查看界面时显式启用 profile：`node --import tsx scripts/vector.ts up --profile=attu`（等价 `up --attu` 或 `attu`），完成后同样用 `down` 停止；`down` 会同时停止 Attu 并保留三个命名卷。

- `up` 生成并保存 MinIO 随机凭证到 `.shopcare/vector/state.json`（已忽略、权限收紧），并用进程环境传给 Compose；不读取或继承宿主机已有的 `MILVUS_*`、`MINIO_*` 凭证。`doctor` 初始化前会报告栈可达但未初始化，初始化后再报告只读与拒绝写入检查结果，并显示发布记录当前版、待核实原版/目标版与实际 Alias 集合名。
- `init` 只在本地隔离库建立 `MILVUS_DATABASE` 对应的数据库、最小只读角色/用户与独立管理角色/用户；在线应用只读配置不能使用 `root` 或默认口令。初始化成功后轮换 root 口令并保存到同一状态文件，命令输出不含地址、用户名、口令、向量或 SDK 原始异常。若本机首次引导密码不是 Milvus 默认值，可在首次 `init` 前设置 `MILVUS_BOOTSTRAP_PASSWORD`。
- CLI 只允许回环地址，防止误操作其他库；状态目录与锁记录按本地单管理者场景管理。`MILVUS_MINIO_*`、`MILVUS_BOOTSTRAP_PASSWORD` 与 `MILVUS_ATTU_PORT` 只供离线命令使用，不进入应用配置。

## 全量发布、回滚与清理

`sync` 只消费已校验的离线制品，不调用 Embedding 服务。发布身份覆盖格式/编码版本、完整语料身份（含受限条款变化）、公开输入摘要、供应商/模型/维度、索引参数、完整条款 ID 映射与 Float32 存储口径摘要；物理 Collection 命名为 `<MILVUS_COLLECTION_PREFIX>v_<身份前 16 位>`，只保存 `clause_id`、`publish_id` 与 `vector`。同步逐批写入、同步刷新、建索引、加载并用只读身份试搜，回读核对 Schema、索引参数、全部行 ID/向量/元数据后才持久化未决意图并经单次 `createAlias` 或 `alterAlias` 切换。重复执行同版有效同步会回读核验后复用，不生成新的物理集合；失败保留原 Alias，半成品重试时先清理自身未验证集合。

- 发布记录在 `.shopcare/vector/publish.json`，互斥锁在 `.shopcare/vector/publish.lock`（同一状态目录跨进程共享；使用原子目录创建争抢，拒绝自动回收过期锁，避免双进程竞争时同时持锁，也不因锁释放消除未决意图）。记录区分当前、已验证历史、临时、退休与已清理版本及操作审计。过期锁须在确认旧进程退出后人工清理，未清除期间所有管理写稳定阻断。
- Alias 写入前先原子落盘 `prepared` 意图，再落盘 `issued` 后发出单次 RPC，并显式禁用 SDK 重试（`maxRetries: 0`）；未决意图同时记录发起进程 PID。明确成功才确认当前版并记录上一版退休时间；明确拒绝才清除意图；超时、断线或进程终止保留 `issued` 未决记录，跨 CLI 与重启阻断后续 `sync`/`rollback`/`prune`，即使读到旧 Alias 也不解除。仅 `prepared` 可证明未发出，可在下一次命令安全清理。
- 未决处理：按要求停止全部管理入口、确认原执行进程已退出并用原数据卷重启后，使用 `recover --operation <id> --confirm-stop-write`。恢复必须证明记录中的发起进程 PID 已不再存活；目标版本须处于已验证/已发布状态且与当前语料、编码及索引契约兼容，并由只读身份通过加载、Schema/索引、全量回读与试搜核验；实际 Alias 仍须指向原版或目标版之一。任一证明、兼容或加载核验失败都保留未决保护；成功恢复写入审计记录。
- `rollback` 只接受当前命名空间内已完成发布校验且与当前语料/编码契约及当前索引配置兼容的版本；索引兼容包含类型（FLAT/HNSW）与全部 HNSW 构建/检索参数（`M`、`efConstruction`、`ef`）。先加载并由只读身份核验回读与试搜，再走同一未决保护的单次 Alias 切换，不重新编码。不兼容、未验或不存在版本被拒绝且原 Alias 不变。
- `prune` 默认只预览，不删除任何集合。保护规则包括当前 Alias、默认最近两份兼容已发布版本、临时/未验版本、未决操作，以及从最后一次退出 Alias 起至少覆盖最大绑定寿命、最大在途检索期限与复核偏差的保护窗口（默认及不可下调安全下限 180 秒，范围 180000–86400000 毫秒；`VECTOR_PROTECTION_WINDOW_MS` 或运行时参数低于下限会直接拒绝，测试也不能绕开）。`--apply` 必须在同一锁内重读实际 Alias、集合与保护条件，批准清单必须与当次预览完全一致，且仅删除本命名空间前缀下已登记的确切旧集合；非本命名空间、未登记、受保护、读取失败或清单过期都拒绝删除。`down` 始终保留数据卷。

## 在线绑定、降级与恢复

应用显式选择 Milvus 后，启动及默认每 30 秒在有限预算内只读探测：读取 Alias、候选物理集合的 Schema、索引、加载状态和公开行，按当前语料身份、模型、维度、命名空间与索引参数重算发布指纹；只有物理名与行元数据完整匹配才原子替换不可变绑定，绑定默认最长有效 90 秒。请求开始向量阶段时取一份仍有效的绑定，多问段或 C 双查询共用同一物理名，前一轮已验绑定不会因之后 Alias 切换而串版本。

未取得有效绑定（未就绪、过期、指纹或参数失配、权限不足、超时）时不编码问题也不发起搜索，按既有 BM25 维护证据核验；已开始编码或搜索后失败时按实际动作计数并丢弃整批向量结果，不自动改用 Memory、在线重建、重试或发出管理写入。下一轮合法复核成功后无需重启即可恢复只读搜索；合法空结果继续按空候选处理，精排失败保留融合顺序。仅规则/BM25、直答、暖缓存与纯商品路径不增加向量调用。

在线观测沿用脱敏白名单：`retrieval.candidates` 阶段记录 `indexSource=remote`、`vectorBackend`（选定后端）、`vectorActualBackend`（实际执行后端）、`vectorBinding`（安全发布标识）、`vectorIndexType`、`vectorEncodeCalls`、`vectorEncodedQueries`、`vectorSearchCalls`、`vectorRecheckMs`、`vectorSearchMs`、`vectorRawHits`、`vectorCandidateCount`、`vectorResult` 与稳定 `vectorFailure` 原因，不包含地址、凭证、向量或正文。Memory 路径同样记录选定/实际后端、查询编码与搜索次数及耗时；直答、暖缓存、规则与仅 BM25 记 `vectorResult=skipped`、`vectorActualBackend=none` 与零调用。字段与四类路径的阅读路径见[排障指南](../guides/troubleshooting.md#向量后端排障路径)。

## 严格评测

`pnpm eval:vector-strict`（等价 `node --import tsx scripts/eval/vector-strict.ts`）复用应用装配、固定嵌入与固定生成替身，对同一固定样例逐组报告。默认 `--mode=fixture` 只使用进程内合成 Milvus 协议替身，不加载 SDK、不连接远端；`--mode=service` 仅在显式配置本地 Milvus 时连接真实服务，缺配置或远端不可用时对应组判失败并非零退出。报告固定标出 `backendEvidence=stub|service`，替身结果不冒充真实服务证据。

分组固定为七类：成功 Milvus、远端不可用、绑定失配、仅 BM25、合法空候选、直答与暖缓存。`--mode=service` 在真实服务上逐组独立注入：成功组保持真实 Milvus 执行，远端不可用与绑定失配组分别注入不可用和行指纹失配，合法空组经真实只读搜索后返回空结果；报告附 `injection` 标识。只有真实执行并成功的 Milvus（含合法空候选）计 `passed`；不可用、失配或实际走了 Memory/BM25/缓存计 `failed` 并保留稳定原因和分母；故障组意外成功或未执行组意外执行向量均不得记 `passed`，会记为失败并保留不匹配；BM25、直答与暖缓存计 `not_executed` 单列。每组给出 `planned/passed/failed/notExecuted` 与原因，报告附 `mismatches` 与机读 `exitCode`（任一组结果与预期不符为 1）。真实集成硬断言健康服务 `validExitCode=0`、`mismatches=0`、正例/空候选通过且故障组失败，真实不可用时退出码非零。默认离线 `pnpm eval` 不连接真实库、不改变冻结题集、分组或历史报告。

## 真实 C1/D1 固定向量验证

隔离栈已启动并初始化后显式运行（默认 `pnpm test` 仍跳过，不连接真实服务）：

```bash
pnpm exec vitest run vector-real
```

固定向量制品与生成替身分别经 JSON 问「退货邮费谁承担？」、SSE 问「换货期限是多久？」，与 Memory 对照分路候选、RRF、实际入模 ID 和最终引用，合计问题编码 2 次、文档编码 0 次；删除 Alias 后下一轮零编码零搜索。另覆盖真实双问、旧政策链、零分/负分/截断并列（保留原始分数且业务仅采用正分，并列按同分等价报告引用影响）与纯商品支路（零编码零搜索）。四路径 Trace（Memory、有效 Milvus、停 Alias 降级、暖缓存）保留脱敏原始记录与敏感值缺席断言。见[归档实测记录中的票 D](../../openspec/changes/archive/2026-12-26-add-vector-store/workflow.md#本次实施授权与待核事项)。当时的本机文件 `node_modules/.cache/uw-vector-evidence/d-review.json` 含集成测试修复前后的原始 JSON 和 `d1Trace`，未随仓库交付。该轮未连接真实模型，未改冻结题或历史报告。

离线泄漏与恢复验证使用注入的合成 Milvus 替身与故障屏障：

```bash
pnpm exec vitest run vector-online
```

该命令包含共享 JSON/SSE、旧政策链、双问、商品联合问答、固定向量对照、Alias 切换屏障、指纹失配、超时/权限拒绝、候选污染、C 单分路失败、过期绑定与恢复用例；真实 Milvus 上的绑定、停止/恢复和只读权限验证见 `tests/vector-online-milvus.test.ts`，未启动隔离栈时跳过，不计作实测。

## 真实固定向量验证

栈已启动并初始化后运行：

```bash
pnpm exec vitest run vector-store-milvus
```

用例使用状态目录中的独立身份，连接真实 Milvus，覆盖 Node 24 官方 SDK（`@zilliz/milvus2-sdk-node@2.6.17`）gRPC 连接、固定向量集合写入/索引/加载/搜索、只读 Alias 描述与状态读取，以及写入、加载/释放、切换/删除 Alias、删除集合、授权与跨库读取成对拒绝；固定集合在 `vector:down` 后重新 `vector:up` 仍可回读相同结果。默认 `pnpm test` 不连接真实服务，即使本机残留 `.shopcare/vector` 状态也跳过真实套件；仅在显式运行该套件或 `vector-online-milvus`，或设置 `SHOPCARE_VECTOR_REAL_TESTS=1` 且栈已初始化时运行（`=0` 强制跳过）。未启动或未初始化栈时该套件跳过（不计为通过）；离线权限烟测见 `tests/vector-store.test.ts`，不能替代真实集成。

离线发布、未决保护、回滚与清理用例使用注入的合成 SDK 替身和故障屏障，可独立运行：

```bash
pnpm exec vitest run vector-publish
```

这些用例证明本地协议、持久记录、单次 Alias 写入与保护规则；包含保护窗口安全下限拒绝、索引类型/HNSW 参数兼容、旧进程 PID 退出证明与目标版本加载核验、拒绝自动回收过期锁及双进程竞争；测试环境默认拒绝非回环外呼且忽略环境变量放宽，真实 Milvus 入口仅在显式生成并初始化 `.shopcare/vector` 状态后连接本机回环隔离栈。真实 Milvus 上的固定向量同步、真实屏障迟到写、跨 CLI 重启阻断、停写恢复与两实例在途清理由 `node --import tsx scripts/vector.ts integration` 实测，不能以替身结果冒充。

## 排障边界

`vector:up/doctor` 失败时只输出稳定错误码和固定说明，不打印 Docker 原始输出、地址、凭证或 SDK 异常。常见原因是 Docker 无法访问镜像仓库（检查本机 Docker 代理/网络设置）或端口被占用；如 `init` 中途失败，保留 `.shopcare/vector` 与数据卷后重试，不要删除或覆盖其他项目的卷。`down` 保留数据；仅维护者明确决定放弃隔离数据时才自行移除 `shopcare-vector` 项下的命名卷。

## 真实集成验证入口

隔离栈已启动并初始化后，可重复运行完整真实集成：

```bash
node --import tsx scripts/vector.ts integration   # 或 pnpm vector:integration
```

该命令只使用数据库内 `shopcare_int_flat_*`、`shopcare_int_hnsw_*`、`shopcare_int_b2_*`、`shopcare_int_b2s_*`、`shopcare_int_b2r_*`、`shopcare_int_guard_*`、`shopcare_int_restricted_*`、`shopcare_int_perm_*`、`shopcare_int_b3_*` 专用合成命名空间与独立发布记录，结束后自动清理这些前缀集合和别名，不触碰默认业务命名空间。流程覆盖：真实 Milvus 上三轮 V1/V2/V3 全量发布与 Float32/全量 ID 回读、1 秒旧绑定仍有效时 `prune --apply` 因不可下调安全下限拒绝、保护窗口过期后精确批准只删 V1、真实错行（等量替换条款 ID）回滚校验拒绝且 Alias 不变；实际 `down`/`up` 后保留卷的数据回读；FLAT V1 与 HNSW V2/V3 混存时 HNSW 目标回滚 FLAT 拒绝且 Alias 不变、同型 HNSW 回滚成功；显式 HNSW 发布与试搜、真实 `/api/chat` 请求在已绑定物理名上搜索并按 30 秒复核协议重绑定、Alias 失效零编码降级与无重启恢复，严格评测 `service` 模式的真实成功和缺失 Alias 失败计数；封装真实 SDK 的可控屏障迟到 Alias 写入（超时持久未决、独立 CLI 进程重启阻断 `sync`/`rollback`/`prune` 与 `status`、放行晚到真实 Alias 后继续阻断），真实子进程超时退出后的 PID 证明恢复与存活进程拒绝、目标版本加载回读核验、提交丢失与未提交两种恢复；半写（建索引失败保留 staging、原 Alias 不变、重试清理后重建）与受限条款排除/受限变化生成新版本/旧版回滚拒绝、临时只读角色撤销 Search 后真实搜索被拒；停写后中止未发写入并保留数据卷重启再恢复发布、双在线实例错峰旧绑定与在途搜索期间预览零删除和过期清单拒绝、绑定过期零编码零搜索与保护窗口后仅删旧 V1。输出仅为脱敏布尔值、计数和分组分母，不含地址、凭证、正文或向量。
