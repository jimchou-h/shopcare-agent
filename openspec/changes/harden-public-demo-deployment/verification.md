# 上线安全加固验收记录

产品基线见[安全、工具与可观测性](../../product-scope.md#安全工具与可观测性)。本 Change 验收使用合成数据、供应商替身或预置模式。

## 交付对照

| 任务 | 执行票 | 证据 |
| --- | --- | --- |
| 1.1 | #66 | 提交 `46633ec`。HTTP 替身覆盖分类、生成、Embedding、重排，出站回归覆盖 JSON、分片 SSE 和旧缓存。95 项定向回归通过。 |
| 1.2 | #67 | 提交 `208e578`。页面提交预置选项与本轮交互标识，HTTP 验证选择、重复确认、跨访客拒绝。临时 SQLite 验证过期回收与旧卷预检。 |
| 2.1 | #68 | 提交 `abc772a`。生产锁文件审计为零已知公告，[Linux CI](https://github.com/jimchou-h/shopcare-agent/actions/runs/48747963613) 的 Docker 构建通过。 |
| 3.1 | #69 | 提交 `73cd644`。代理、Cookie、MCP 凭据、会话与发布配置的 37 项定向回归通过。Compose 渲染确认应用绑定回环，MCP 使用内网。 |
| 3.2 | #70 | 提交 `4cd4195`。用实际 HTTP 和 SSE 入口验证全局并发、日配额、重启与跨日、上游失败和客户端取消后的释放。 |
| 4.1 | #71 | 目标服务器联合验收待部署环境与访问授权确认。HTTPS 与公开链接另按任务清单中的发布验收执行。 |

## 整体交付

候选分支通过[草稿 PR #72](https://github.com/jimchou-h/shopcare-agent/pull/72)交付。[候选提交的 Linux CI](https://github.com/jimchou-h/shopcare-agent/actions/runs/48748963908)通过类型检查、全量测试、构建、Docker 镜像构建、受限 Compose 冒烟和开发集回归。受限冒烟使用临时演示卷、本地专用凭据与预置模式。实际服务器的验收结果单独记录。
Windows 全量并发回归首轮有一道 MCP 恢复测试在领取会话时未拿到 Cookie。本地单独复跑 MCP 恢复和模型预算共 8 项全部通过。首次 Docker Desktop 构建遇到 npm 下载连接重置，Linux CI 已完成同一锁文件的镜像构建与启动验证。
