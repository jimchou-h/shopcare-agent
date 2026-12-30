# 运行时配置对照

[本地预置模式与端口](development.md#开发模式热更新) · [HTTPS 代理设置](operations.md#开放-https-入口)

本地将 `.env.example` 复制为 `.env`；空模板使用预置答复，仅填写 DeepSeek Key 会启用真实模型，可能产生费用。进程环境优先于文件；显式 `CHAT_MODE=preset` 可切回预置。已有 `.env` 不会被改写。硅基流动 Key 单独存在不会启用真实模式；Redis 按 URL 启用。追踪凭证本身不会启用导出，需显式设置 `TRACE_MODE=langfuse`。如需完全离线，也要关闭外部缓存和追踪。

部署时复制 `.env.production.example` 到仓库外的受保护位置，填入服务端 Key 和两个不同的、各至少 32 字符的随机工具凭证。模板不会自动注入进程。Compose 固定容器端口、数据库路径和内网工具地址，只传入编排声明的变量。两个进程须共用数据库和工具凭证。

[容器部署](operations.md#docker-部署) · [非容器双进程启动](operations.md#本机构建后运行) · [受限验收隧道](operations.md#服务器受限验收) · [公开 HTTPS 与代理](operations.md#开放-https-入口)

**网站备案号**　部署时在受保护的环境文件里设置 `ICP_FILING_NUMBER`，填写核发的网站备案号全文（含网站序号，不填网址）。首次升级需构建新版镜像。之后仅改号码时执行 `docker compose --env-file <受保护文件> up -d --no-deps --force-recreate app`，无需重建前端。非容器部署重启应用即可。打开首页与 `/agent`，核对底部居中显示的编号，点击应在新标签页打开[工信部备案系统](https://beian.miit.gov.cn/)。本地 Vite 和部署配置留空时显示本站默认备案号 `粤ICP备2026210735号-1`。部署到其他网站时请设置该网站自己的备案号。Fastify 会替换默认页脚，配置格式错误会阻止启动。展示要求见[《非经营性互联网信息服务备案管理办法》第十三条](https://www.miit.gov.cn/gyhxxhb/jgsj/cyzcyfgs/bmgz/xxtxl/art/2024/art_84a0cfa0ebd049bbbe751dca9a008e56.html)。

默认值区分开发入口和部署入口。直接调用 `loadConfig` 的测试和历史评测沿用各自的模式与装配。生产模板列出常用项，其他变量见各自消费者。

| 原变量 | 默认值及消费者 / 去向 |
| --- | --- |
| CHAT_MODE | dev 按 Key 选择；部署 deepseek。服务端模式，显式 preset 可回到预置 |
| DEEPSEEK_API_KEY | 空；服务端真实模型必填，开发模板与部署模板 |
| DEEPSEEK_MODEL | 历史对照评测使用，默认 deepseek-chat。日常问答不读取此变量 |
| EMOTION_AWARE_ENABLED | 真实部署默认 true，在同次语义安全分类中读取情绪 B；false 回退情绪 A，安全 B 继续启用。两个模板与 Compose 均可设置 |
| RETRIEVAL_STRATEGY | dev 随模式 rule 或 rrf-rerank；部署 rrf-rerank；检索服务，部署模板 |
| POLICY_ANSWER_CHAIN | dev 随模式 legacy 或 simplified；部署 simplified；问答服务，部署模板 |
| POLICY_PRECLASSIFICATION_ENABLED | simplified 默认开启；问答服务，Compose 可覆盖 |
| RERANK_ENABLED | dev 随模式关闭或开启；部署开启；检索服务，部署模板 |
| SILICONFLOW_API_KEY | 空。云端向量与重排各自需要该凭证，本地编码无需凭证 |
| EMBEDDING_PROVIDER | 默认 siliconflow。宿主机 Node 与[可选本地应用镜像](local-embedding.md#在容器中使用本地编码)可选 local，仅配合 memory，失败时不切云端 |
| EMBEDDING_MODEL | 云端默认 BAAI/bge-large-zh-v1.5，Compose 可覆盖。本地留空或填写 Xenova/bge-small-zh-v1.5 |
| LOCAL_EMBEDDING_CACHE_DIR | 默认 reports/models。仅本地提供方读取，指向 Xenova 的父目录 |
| RERANK_MODEL | BAAI/bge-reranker-v2-m3；重排服务，Compose 可覆盖 |
| POLICY_VECTOR_INDEX_PATH | 空，在线编码；检索服务，Compose 可覆盖 |
| POLICY_VECTOR_INDEX_SHA256 | 普通启动不读取。可选镜像严格启动必填，CLI 校验可选。使用独立发布记录中的整文件 SHA-256 |
| LOCAL_EMBEDDING_IMAGE_VERSION | 本地覆盖必填。app 专用镜像的版本标签 |
| LOCAL_EMBEDDING_MODEL_ROOT / LOCAL_EMBEDDING_INDEX_FILE | 本地覆盖必填。宿主只读模型根目录与单个已发布索引文件，独立于业务卷 |
| POLICY_VECTOR_BACKEND | 空等同 memory；政策向量后端，显式 milvus 才加载 SDK，见[政策向量库](../architecture/vector-store.md) |
| MILVUS_ADDRESS | 空；显式 milvus 必填，仅接受 http(s) 地址，不回显取值 |
| MILVUS_DATABASE / MILVUS_ALIAS | 空；显式 milvus 必填的隔离库与 Alias 标识，应用只读配置与离线命令一致 |
| MILVUS_USERNAME / MILVUS_PASSWORD | 空；显式 milvus 必填的最小只读身份，拒绝 root 与默认/过短口令；管理凭证仅离线命令使用 |
| MILVUS_TIMEOUT_MS | 3000；单次查询/校验预算，接受 100–60000 整数毫秒 |
| MILVUS_INDEX_TYPE | FLAT；支持 FLAT 或 HNSW，COSINE 固定；显式 HNSW 可配 `MILVUS_HNSW_M`、`MILVUS_HNSW_EF_CONSTRUCTION`、`MILVUS_HNSW_EF`，与 FLAT 同时设置会拒绝启动 |
| MILVUS_COLLECTION_PREFIX | shopcare_policy_；离线命令与发布命名空间的固定前缀，小写字母开头 |
| VECTOR_PROTECTION_WINDOW_MS | 180000；仅离线 `vector:prune` 读取的清理保护窗口，不可低于 180000（绑定寿命 + 在途检索 + 复核偏差）安全下限，接受 180000–86400000 整数毫秒 |
| PORT | 3000；应用监听，Compose 固定 3000 |
| HOST | 开发固定 127.0.0.1，部署服务默认 0.0.0.0 |
| DATABASE_PATH | data/shopcare.sqlite；应用与工具持久化，Compose 固定共享卷路径 |
| REDIS_URL | 空，缓存关闭；服务端，两个模板 |
| ANSWER_CACHE_TTL_MS | 600000；缓存服务，Compose 可覆盖 |
| ANSWER_CACHE_TIMEOUT_MS | 50；缓存服务，Compose 可覆盖 |
| ANSWER_CACHE_NAMESPACE | local；缓存服务，Compose 可覆盖 |
| TRACE_MODE | dev local；部署 off；追踪服务，部署模板 |
| LANGFUSE_PUBLIC_KEY | 空；追踪导出，两个模板 |
| LANGFUSE_SECRET_KEY | 空；追踪导出，两个模板 |
| LANGFUSE_BASE_URL | 空，使用默认云端；追踪导出，两个模板 |
| SERVICE_VERSION | GIT_SHA 或包版本；追踪与缓存，部署模板 |
| DEPLOYMENT_ENVIRONMENT | local；追踪资源标识，部署模板 |
| DEMO_ACCESS_MODE | local；服务端与工具权限，部署模板 |
| MODEL_CONCURRENT_ROUNDS | 4；受限或公开模式并发预算，部署模板 |
| MODEL_DAILY_CALL_LIMIT | 300；受限或公开模式每日预算，部署模板 |
| PUBLIC_ORIGIN | 空；公开源地址校验，部署模板 |
| TRUSTED_PROXY_ADDRESS | 空；最后一跳代理 IP，部署模板 |
| ORDER_MCP_URL | 开发自动指向本机 MCP，Compose 固定内网地址，pnpm start 必填 |
| MCP_INTERNAL_TOKEN | 本机开发默认值；应用及工具服务间身份，部署模板 |
| MCP_DELEGATION_SECRET | 本机开发默认值；应用及工具委托密钥，部署模板 |
| MCP_PORT | 3100；工具监听，Compose 固定 3100 |
| ORDER_TOOL_TIMEOUT_MS | 5000 毫秒。应用工具客户端，直接注入。两种明细读取对握手、初始化通知及工具调用共用一次预算。 |
| APP_PORT | 3000；Compose 宿主机回环映射，部署模板 |

显式选择 Milvus 时，应用启动后独立只读复核并在默认 30 秒周期内刷新绑定，单份绑定默认有效期 90 秒；失效、失配或故障期间只按既有 BM25 继续服务且不编码、不搜索、不写库，复核成功后自动恢复。该周期与寿命不新增环境变量；测试装配可注入更短值。

**在线依赖熔断**　当前候选通过服务端构造参数 `buildApp({ serviceCircuit: {} })` 启用，用 `serviceCircuit: false` 或省略该项对照原调用。测试可注入 `now` 单调时钟。阈值与冷却为固定参数，应用重建后重新计数。部署模板和环境变量暂无启用项。状态与出站记录见[熔断排障](troubleshooting.md#在线服务熔断)。

同层 `CHAT_MODE=preset` 与 `POLICY_ANSWER_CHAIN=simplified` 冲突并拒绝启动；显式 deepseek 缺 Key 也拒绝。切换到 preset 时较低优先级的真实模式从属默认项不继承。历史 rewrite、candidate 和策略对照仍由评测入口支持。预计算路径留空表示在线编码，显式失效路径的处理见向量部署说明。

**无 Key 的受限冒烟**　`CHAT_MODE=preset` 使用预置政策答复，默认搭配 `legacy` 回答链和 `rule` 检索。在生产启动入口仍启用公共护栏与语义安全 B。已登记的公开问法、已审核的整句指令与查单补号，以及经服务端校验的办理按钮，可在无分类器时按各自的入口处理。需要语义分类的文本会收到可重试的 `upstream_error`，JSON 返回 HTTP 502，原办理进度仍可通过原步骤按钮继续。CI 在运行 `pnpm smoke` 的进程环境显式设置 `CHAT_MODE=preset`，用「质量问题」聊天文本核对这条失败路径，再用当前原因按钮走完取消。正式部署默认 `deepseek`，语义安全判断仍与业务意图在同一次分类中完成。

**当轮情绪**　`EMOTION_AWARE_ENABLED` 接受 `true` 或 `false`，忽略大小写和首尾空白，留空按默认值处理。其他值会阻止启动。`pnpm start` 与一键开发的应用进程均在启动时读取。直接运行时重启应用，Compose 修改环境文件后重新执行 `docker compose --env-file <受保护文件> up -d --no-deps app`。真实模式的情绪 A/B 均使用 `deepseek-flash` 非思考分类。`preset` 使用本地预置。应用以安全 B0 装配时始终关闭情绪。受控 A/B 回放可独立注入策略。详见[当轮情绪 Change](../../openspec/changes/archive/2026-12-26-add-emotion-aware-response/design.md#4-生产采用与独立回退)。
