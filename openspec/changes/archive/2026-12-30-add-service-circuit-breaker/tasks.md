# Tasks

## 1. 故障隔离和恢复

- [x] 1.1 检索连续故障时迅速返回可核实答复，恢复时只放一笔探测（前置无）
  - 开发从真实候选库的契约测试开始。先试 Cockatiel，不满足时以同一组测试对照 Opossum。先验证 AC1、AC2、AC2b，再复用胜出适配器。探测未完成时其余九笔必须已返回，取消后下一笔仍只有一个探测名额，旧回包不能污染新代。补测成功清零和墙钟回拨。记录选型依据与反例，保留所选库的回归测试，只将最终需要的依赖纳入清单和锁文件。
  - AC1–3。以 POST /api/chat 的 JSON 和 SSE 贯通注入时钟、真实客户端及本地故障上游。新增 tests/service-circuit.api.test.ts，逐槽对比关闭时第四笔仍外呼与开启时三次后零新增。保留 hybrid-chat、vector-online、hybrid-rerank-status 旧路径断言。
- [x] 1.2 模型故障时保留原问题并能安全重试（前置 1.1 的许可与结算契约）
  - AC1、2、4。扩充 chat-stream.api、agent-security-semantic-safety.api 及页面重试回归，覆盖中断后无第二段生成、原草稿和安全边界。检查模型替身收到的候选和调用次数。
- [x] 1.3 订单只读故障时保持办理和权限边界（前置 1.1 的许可与结算契约）
  - AC1、2、2b、5。完整单号走聊天，两个明细读取经现有可信 TypeScript 客户端和本地 /mcp。新增 tests/order-read-circuit.test.ts，复用 tests/order-item-mcp.api.test.ts 与 tests/order-mcp-isolation.test.ts。观察握手、工具请求数，回读 SQLite 草稿、申请和回执。复跑 return-recovery-fault、after-sales-switch-race 与 return-handoff。
- [x] 1.4 维护者能区分短路、降级、真实调用和恢复（前置 1.1、1.2、1.3 的操作接线）
  - AC6。扩充 support-tracing-export、answer-cache-isolation，逐项对照合成上游计数与导出白名单，补配置、架构和排障入口。

## Workflow

2026-12-29 规划记录。L3 独立设计评审通过。初审两项 P1 涉及业务否定的结算、半开时本地无法预知的远端归属。已明确合法否定证明服务健康、委托拒绝中立，并以 AC2b 覆盖异访客先探测、本人短路与主动恢复。原评审者定向复核两项均关闭。

后续授权：用户指定优先复用成熟库，交新会话 Supervisor 以 UW --native 开发本 Change。原独立评审者已对成熟库优先的设计增量复核，维持 Ready，无新增 P0/P1，具体库兼容性待 1.1 实测。开工先核最新父版和任务对应关系。未授权远端写入、真实业务外呼及上线。

UW --native，L3 基线 0c39053。上述四项本地实施、全量项目检查及独立 A、B 验收均完成。候选、测试、工单映射及验收详情见[开发与验收记录](workflow.md)。勾选表示本地完成，人工签收及远端交付状态另行记录。
