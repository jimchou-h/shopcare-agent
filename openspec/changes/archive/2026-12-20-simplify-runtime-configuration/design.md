# Design

## Context

以 main 的 0a40362 和实施前工作区差异为基线。按产品目标中「部署者配置凭证」和 ADR 0002 保持 HTTP、SSE 的意图、办理、权限和确认语义。现状依据如下。

- scripts/dev.mjs 在读取 .env 前注入 preset 和 local，启动 Vite、Fastify 与订单工具。src/server/index.ts 再加载 .env，src/server/config.ts 的 loadDeploymentConfig 按模式补值，loadConfig 也被测试调用。不能把自动选择下沉到所有调用方。
- docker-compose.yml 的 app 独立注入 simplified 等默认值，orders-mcp 固定 preset。CI 使用显式 preset/legacy/rule。保留宿主机部署、工具独立启动、脚本与历史评测参数。
- 现有 .env.example 混放 35 项。README 与 docs/operations.md 有本地未提交改动，实施时先核对实际交付版本，保留快速启动结构和原有导航。

## Goals / Non-Goals

**Goals:** 无配置即可试用，单 Key 开启真实问答，维护者能解释生效来源，已有部署可原地升级。

**Non-Goals:** 不做配置中心、网页填 Key、在线校验密钥、重写 RAG 或评测框架，不迁移数据库、重置会话或修改订单工具权限。

## Decisions

### 1. 入口决定默认策略，服务端统一验证

只让 pnpm dev 解析开发选择。用 Node 24 的 .env 解析能力分别保留文件值和进程值的来源，在写入默认值前做选择。复用服务端规范化和校验，不在脚本再造一份供应商、限额和权限配置。不要把整个 .env 展开给 Vite、订单工具或子进程命令行。开发端口和工具地址继续由启动脚本协调，部署密钥仍由部署者提供。校验失败清理本次子进程。

| 编号 | 实际输入 | 预期结果 |
| --- | --- | --- |
| A | 无文件或仅空模板 | preset / legacy / rule，重排关，问「换货期限是多久？」返回已有出处 |
| B | 文件仅 DEEPSEEK_API_KEY=测试占位值 | deepseek / simplified / rrf-rerank，缺少 SiliconFlow 时实际使用 BM25，生成用替身验证 |
| C | 旧完整模板与 Key，进程 CHAT_MODE=preset | 低优先级链路、检索与重排设置随本次切换重置，零模型外发 |
| D | 同一层 preset 与 simplified，CHAT_MODE=typo 或显式 deepseek 缺 Key | 三个独立失败样本，分别指出冲突字段、模式或密钥名 |
| E | 进程 Key 为空白，文件只有非空 Key | A；若显式 deepseek 则按 D 拒绝 |
| F | 已有 deepseek、显式 bm25、TRACE_MODE=off | 保留人工指定值，无自动开启追踪 |
| G | 部署缺 Key、受限实例缺独立工具凭证、默认离线评测带宿主凭证 | 前两项拒绝就绪，第三项离线通过 |

先逐字段取进程值，再取文件值，最后补入口默认值。Key 去首尾空白后仅判断存在性。空白模式按非法值处理。开发入口显式切换模式时，若低层有相反模式，其从属默认项不继承。强制 preset 始终屏蔽更低层真实路线，同层冲突报错。显式兼容的历史参数保留，测试与部署不推断开发模式。未选择预计算与明确指定失效索引分开处理，遵守现有混合检索规格。

### 2. 简化示例，保留兼容配置

| 层级 | 内容与启用条件 |
| --- | --- |
| .env.example | 仅 DEEPSEEK_API_KEY、SILICONFLOW_API_KEY、REDIS_URL、LANGFUSE_PUBLIC_KEY、LANGFUSE_SECRET_KEY、LANGFUSE_BASE_URL 六个空值。注释指向追踪启用命令，不能预填真实端点或密钥 |
| .env.production.example | 提供应用、外部来源与代理、访问模式、双工具密钥、预算、持久化、模型、追踪和版本变量。仅占位，按现行受限验收和 HTTPS 部署约束分别说明。明确 Compose 通过 --env-file 读取和非容器运行的注入方式 |
| 运行指南 | 列原 35 项去向、默认值、覆盖入口及冲突样例。缓存 TTL、模型名、超时、端口、预计算索引、快路径等继续可覆盖 |
| 评测 | legacy、rewrite、candidate 和策略对照按既有调用方保留。只从日常示例移除，删除运行支持需另行验证迁移 |

不自动重写存量 .env。Redis 仍按有效 URL 启用。仅填写 Langfuse 凭证不授权外发，须显式 TRACE_MODE=langfuse，沿用现有配置校验。开发默认 local，部署默认 off。仅配置 SiliconFlow 不触发开发真实模式。持有 Key 时强制预置只关闭模型路径，若需完全离线还须禁用外部追踪与缓存。

### 3. 启动摘要只展示已知事实

就绪前先提示模型模式及可能计费，给出 PowerShell 和 POSIX 的 CHAT_MODE=preset 覆盖办法。服务可用后用白名单输出模式、请求的检索策略与已知降级、缓存和追踪配置、订单工具状态及实际本地页面地址。没有探活证据只写「已配置 / 未验证」，禁止猜测 Connected。逐请求真实路线保留在现有 trace。禁止打印 URL 凭证、Key 片段、原始异常、环境对象或完整 Compose 渲染结果。

## Risks / Trade-offs

- 存量 Key 开始用于真实请求。升级说明前置，提供显式预置覆盖。不得启动探测计费，也不得在鉴权失败时掩盖错误。
- 现有工具与网页不需要模型凭证。检测新增传递路径及客户端资源，使用合成哨兵值验证。绝不读取真实 .env 作为测试夹具。
- 回滚时恢复旧启动脚本、模板与配置解析版本，按原部署显式设置模式和对应链路。保留 SQLite、凭证与缓存。无需迁移业务数据。
