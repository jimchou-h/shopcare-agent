# Docker 部署与 CI

🟢 已实现 · 核对日期 2026-12-21 · [返回目录](../README.md)

> CI 检查同一份代码能否安装、测试、构建并跑通受限演示。部署还要验证目标机器上的配置、持久化和实际业务路径。

## 解决什么问题

“本地问答正常，为什么换到服务器就查不了订单？”从浏览器能打开首页，只能确认其中一段路径可用。查单还依赖应用到内网工具的连接、服务身份和数据库。先沿请求经过的边界查，比反复重建镜像更有效。

## 基础原理

| 概念 | 在 ShopCare 中具体是什么 | 重建时要注意 |
| --- | --- | --- |
| 镜像 | 一份包含运行环境、编译产物和政策资料的可运行版本 | 改了随镜像发布的语料，要让新版本真正生效 |
| 容器 | 用镜像启动的进程环境 | 相同镜像可用不同启动命令承担不同职责 |
| 数据卷 | 挂载到 /app/data 的 shopcare-data | 重建容器时要确认仍挂载原卷 |
| Compose | 服务、网络、挂载和启动依赖的配置 | 宿主机端口与容器内地址要分清 |
| CI | 对提交自动执行的一组检查 | 通过范围取决于实际运行的配置和用例 |

## 项目当前实现

### 一份镜像为什么能启动两个服务？

[Dockerfile](../../../Dockerfile)分两阶段。构建阶段用 Node 24 和 pnpm 10.26.2 按锁文件安装，执行构建。运行阶段重新安装生产依赖，复制 dist 和 content，准备好 node 用户可写的数据目录，再以非 root 用户运行。构建阶段的完整开发依赖无需进入最终运行环境。

[Compose](../../../docker-compose.yml)复用应用镜像，分别执行应用入口和订单工具入口。以下是默认本机演示的关系。

```mermaid
flowchart LR
    B[浏览器] -->|本机回环端口 默认 3000| A[app 页面与 API]
    A -->|内网 3100| M[orders-mcp]
    A --> V[共享数据卷中的 SQLite]
    M --> V
    A -. 可选 .-> R[answer-cache]
```

- **app** 由 Fastify 同源提供页面和 API。宿主机默认绑定 127.0.0.1，外网访问要另行配置入口。不能从本机能访问推断已公开。
- **orders-mcp** 在内部网络监听 3100。应用通过 `http://orders-mcp:3100/mcp` 找到它。容器里的 127.0.0.1 指向容器自身，不能用它寻找另一个服务。
- **answer-cache** 在 cache profile 下启动。启动 Redis 容器和给应用设置 REDIS_URL 是两件事。当前 Compose 关闭 Redis 持久化，申请和回执仍保存在 SQLite。

订单工具的健康检查通过后，Compose 才按依赖关系启动应用。两边都挂载同一数据卷，所以项目还有[MCP 先启动的迁移测试](../../../tests/return-mcp-migration.api.test.ts)。等待健康状态能解决启动顺序，运行中丢失连接仍需要错误处理。

## 执行流程

### 顺着一次 PR 读 CI

[GitHub Actions](../../../.github/workflows/ci.yml)在 PR 和推送到 main 时执行。按配置顺序看，每一步只回答一个范围明确的问题。

| 步骤 | 看什么 | 通过后仍不能确定什么 |
| --- | --- | --- |
| 固定 Node、pnpm，按锁文件安装 | 依赖能否在干净 Linux 环境安装 | 目标服务器的网络是否正常 |
| 核对 Promptfoo 的 SQLite 迁移目录 | POSIX 下需要的迁移文件能否找到 | 应用业务库是否能从旧版安全升级 |
| typecheck、test、check:structure、build | 类型、测试、README 文件索引和编译产物 | 运行镜像里是否漏了必要文件 |
| docker build 与 Compose 启动等待 | 最终镜像和两个服务能否启动 | 所有业务分支是否可用 |
| pnpm smoke | 访问已启动服务，执行真实 HTTP 操作 | 真实供应商速度与生成质量 |
| 无 Key 的 pnpm eval | 固定题的评测链路与判定是否正常 | 独立留出题和线上流量表现 |

运行命令以[脚本清单](../../../package.json)为准。CI 对 Promptfoo 的目录处理是评测工具的兼容措施，和 [ShopCare 的数据库迁移](../../../src/server/db/migrations.ts)属于不同系统。

### 冒烟到底测了什么？

[冒烟脚本](../../../scripts/smoke.mjs)先访问就绪接口、首页和坐席页，再领取合成订单，验证对话内换货与取消、查单、政策出处、预览、确认、幂等重试和回执恢复。它比只访问健康接口多走了完整业务步骤。因为会产生演示申请，应当在隔离的演示环境运行。

CI 将聊天设为 preset，回答链路为 legacy，检索策略为 rule，演示访问为 restricted。这个组合适合稳定验证容器与接口，不能拿来证明默认简化链的真实模型效果。当前工作流也没有自动发布到服务器的步骤。

## 技术选型与取舍

[构建排除规则](../../../.dockerignore)把本地环境文件和数据目录挡在构建上下文之外。供应商凭证由服务端运行时读取。CI 为本次冒烟临时生成服务身份和委托密钥。生产环境还要检查密钥来源、两端配置一致性及代理信任设置，详见[部署手册](../../guides/operations.md)。

## 踩过的坑

| 现象 | 先查哪里 | 为什么 |
| --- | --- | --- |
| 首页正常，查单失败 | 工具健康状态、服务地址、两端授权配置 | 静态页面不必调用订单工具 |
| 更新后订单都像新的一样 | 实际卷名和数据库路径 | 新卷和丢数据在页面上表现相似 |
| 有 Redis 容器却总在生成 | 应用连接配置和问法资格 | 服务启动不代表业务会使用它 |
| 单元测试通过，镜像构建失败 | 定位失败层和依赖下载日志 | 运行镜像会再次安装依赖 |

[一次历史验收](../../../openspec/changes/archive/2026-12-20-add-llm-semantic-judge/verification.md#L42)记录了容器内 npm 下载连接重置，重试后镜像和冒烟仍未完成。正确结论是那次容器验证缺证，不能把工具代码通过测试等同于镜像已验证。

## 局限与演进方向

单机 Compose 仍有共享卷和单主机故障风险。发布前要核对目标环境、访问入口、旧卷迁移和回执回读。回滚镜像前还要确认旧代码能否读取升级后的数据库。当前材料没有证明跨主机容灾。

## 验证要点

**健康检查返回 200，为什么还要冒烟？** [就绪测试](../../../tests/health.api.test.ts)检查语料有效性等基础条件。只有实际走过领取、查单和重复确认，才能进一步观察权限、服务间通信和写入结果。

在仓库根目录可以先做以下只读检查。第一条核对项目索引，后两条解析 Compose 配置并列出可选服务，不构建镜像、不启动容器。

```sh
pnpm check:structure
docker compose config --quiet
docker compose --profile cache config --services
```

### 本地验证

[compose-env.test.ts](../../../tests/compose-env.test.ts) · [config.test.ts](../../../tests/config.test.ts) · [health.api.test.ts](../../../tests/health.api.test.ts) · [site-filing.test.ts](../../../tests/site-filing.test.ts) · [check-structure.test.ts](../../../tests/check-structure.test.ts)

```sh
pnpm exec vitest run tests/compose-env.test.ts tests/config.test.ts tests/health.api.test.ts tests/site-filing.test.ts tests/check-structure.test.ts
```

[返回专题目录](../README.md#模块目录)
