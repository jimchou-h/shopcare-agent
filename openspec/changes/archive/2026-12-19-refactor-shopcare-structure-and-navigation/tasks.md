# Tasks

按[设计](design.md)分六阶段、九项任务交付。按[流程记录](workflow.md#本次执行方式)走 L2 无票路径，用本清单跟踪进度。以下路径是拆分前的检索入口，已迁移时按新路径接续。

按任务记录父版本和可复跑的行为基线，优先复用现有测试。新增行为先写失败用例，保留行为在迁移前后跑同一断言。随迁移更新内部引用、README 对应阅读路径和文件说明，新增业务目录同步 AGENTS.md。涉及知识手册时同步例子、源码链接、页首摘要和对应小节日期。每项跑定向检查，交付记录按任务附入口、结果和限制。

## 1. 同一轮对话从普通和流式入口进入

- [x] 1.1 顾客使用 JSON 或 SSE 发送问题，只处理一次并收到对应结果。无前置依赖。服务端从 `src/server/app.ts`、`chat/route.ts` 与 `chat/stream-route.ts` 分离注册和共用处理。用 `tests/chat-stream.api.test.ts`、`tests/chat-stream-tools.api.test.ts`、`tests/support-tracing.api.test.ts` 验证。
  - **AC · 入口**　应用各注册一次，路由不互相运行时导入。相同有效输入与相同初始状态下，JSON 业务结果与 SSE 终态一致，阶段先于终态，Trace 归属、重置头、错误码映射和模型预算同各自基线。无效输入、跨来源与限流不产生业务写入。核对请求数、工具调用次数及实现导入方向。
  - **AC · 索引**　共用依赖显式声明 `policyVectorIndex`。从 `buildApp` 经 JSON 和 SSE 运行并按需扩展 `tests/policy-vector-runtime.test.ts`，用替身统计并发首问的实际调用。有效索引下文档编码 0 次，每个实际向量问段只编码问题 1 次。配置失配时两类编码均为 0，不重建，RRF 按原原因降级到 BM25。未配置时保留原有在线编码路径。
  - **AC · 并发**　拆分前用 `tests/conversation-memory.api.test.ts` 固定[同页并发与拒绝请求的基线](design.md#同页并发与拒绝请求的基线)。对照正常切换、慢请求期间插入 JSON 或 SSE 空白问题后的追问型号，另核对过期句柄下两入口的错误和重置头。每种场景分别比较迁移前后结果，已有差异单列。
- [x] 1.2 顾客问完 L1 后切换 Pro、插问政策或进入办理，原有记忆与进度边界保持有效。依赖 1.1。将共用处理中的主诉选择与咨询焦点处理分别提取，沿 `chat/request-context.ts`、`chat/context-store.ts` 核对。运行 `tests/intent-routing-release.test.ts`、`tests/conversation-memory.api.test.ts`、`tests/conversation-memory-joint.api.test.ts` 和 `tests/conversation-memory-flow.api.test.ts`。
  - **AC**　明确指令与自由文本分类次数不变，分类故障仍可重试。L1 →「那 Pro 呢」→「它的配件呢」沿用正确型号，独立政策成功后不回到旧款。清除、跨页转人工和 SSE 取消后的迟到结果不覆盖现态。咨询对象不改变办理绑定。单列 JSON 取消和待补单号旧差异，禁止混入行为修订。
  - **AC · 职责**　复跑 1.1 的并发对照。分别沿商品追问与政策问答核对[共用入口的职责边界](design.md#共用入口的职责边界)，在交付记录列出调用顺序、判断所在模块和对应测试。入口保留分流顺序与状态重读，意图选择和焦点推导有独立实现且不反向依赖入口。只搬迁原函数或在入口重复实现业务判断均不通过。

## 2. 顾客页面与消息展示

- [x] 2.1 顾客在流式回复时编辑下一句、取消或重试，页面与草稿保持连续。依赖 1.2 后整合。前端拆分 `src/web/App.tsx` 中的顾客页面、助手与失败消息、输入区和共用样式，沿 `chat/use-chat.ts` 的状态归属验证。运行 `tests/app.web.test.tsx`、`tests/chat-layout.web.test.tsx`、`tests/chat-context.web.test.tsx`、`tests/stream-decoder.test.ts`，对照下方实测 A。
  - **AC**　顾客与坐席页面选择正确。首段、终态及来源仍在同一条回复，展开流程属于对应轮次。新草稿、输入焦点、滚动及重试对象不丢失，迟到消息不改写后续轮次。没有新增订阅、请求或可见布局变化。
- [x] 2.2 顾客领取订单、查单、选择换货原因并核对摘要。依赖 2.1。把原 `AssistantMessage` 中订单展示和 `ExchangeFlowMessage` 归位至订单与换货目录，复用 `web/exchange/exchange-message.tsx`。运行 `tests/exchange-chat.web.test.tsx`、`tests/return-chat.web.test.tsx`、`tests/address-demo.web.test.tsx` 和 `tests/app.web.test.tsx`，对照实测 B。
  - **AC**　未领取时仍可领取，查单展示本人订单。步骤动作的类型、值、交互标识与摘要确认请求不变，未确认不创建申请。旧按钮不推进新步骤，已提交显示原回执。退货提交锁与改地址卡片仍有效。开工前复核换货表单 Change 的实际落地状态。

## 3. 政策回答与可复跑评测

- [x] 3.1 维护者对照普通政策单问与商品联合追问，能复现原取证结果。依赖 1.2，排在 2.2 后。服务端从 `chat/answer-question.ts` 提取候选收集与证据筛选，核对 `products/joint-answer.ts`、`chat/multi-policy.ts`、`faq/policy-vectors/`。运行 `tests/candidate-protection.test.ts`、`tests/generation-trace-candidates.test.ts`、`tests/product-policy-joint.api.test.ts`、`tests/policy-vector-runtime.test.ts`。
  - **AC**　同语料、同替身下比较「退款原路退到哪里」和商品配件联合问答的候选顺序、实际入模 ID、出处与回答状态。普通与联合预算分别保持。复跑 1.1 两入口的三种索引配置，核对检索来源、降级原因与实际外呼次数。未改变向量候选的发布状态。
- [x] 3.2 顾客得到经核验的政策回答或原有澄清、重试提示，维护者仍能运行历史对照。依赖 3.1。将问答编排、直答、降级、生成验证、已核验正文流和多事项回放归入 `server/policy/`。核对 `scripts/eval/chain-runner.ts`、`scripts/eval/shadow.ts` 和调用路径。运行 `tests/policy-answer-chain.test.ts`、`tests/simplified-chain.api.test.ts`、`tests/direct-answer.api.test.ts`、`tests/answer-cache-isolation.api.test.ts`、`tests/validate-generation.test.ts`、`tests/multi-policy.api.test.ts`。
  - **AC**　直答、缓存命中、未命中、证据不足、引用无效与上游异常各自保持原状态、来源和调用数。未核验正文不展示。四条回答链路的固定样例仍可运行，正式默认配置不变。复跑 CI 的无凭证开发集，对照逐题判定和汇总分母。

## 4. 人工接待与办理接续

- [x] 4.1 顾客办理中转人工，坐席接单、双向回复并交还会话。依赖 1.2，排在 3.2 后。迁移 `chat/handoff-route.ts`、工单和会话存储、订阅与暂停逻辑，核对 `demo-session/repository.ts`、退换货和改地址入口，保留通用分类职责。运行 `tests/handoff-chat.api.test.ts`、`tests/handoff-intent.api.test.ts`、`tests/return-handoff.api.test.ts`、`tests/handoff-chat.web.test.tsx`、`tests/handoff-exit.web.test.tsx`，对照实测 B。
  - **AC**　当前访客可接单与收发消息，另一访客无法读写。接管时暂停原办理，结单与发送并发保持原结果，交还后只接续有效进度。回到 AI 后不重复订阅或发送。原通用分类与无关业务不依赖工单实现。

## 5. 项目首页可查到完整代码路径

- [x] 5.1 维护者从 README 找到业务入口、实现、契约与回归测试。依赖 1–4 阶段。按[导航规格](specs/project-navigation/spec.md)补全目录总览、业务路径与未移动文件的折叠职责表。用实际 Git 文件清单逐路径核对，走查 Markdown 展示及相对链接。
  - **AC**　`src/`、`scripts/` 全量文件和设计列出的根文件各有一个主条目，含可点击路径与准确中文用途。测试、语料、文档和规格按目录导航。按业务问题走通规格中全部路径，尤其区分退货与换货的同名文件。原启动、配置、部署和评测步骤仍可直接找到，不将未落地建议写成现状。

## 6. 后续变更自动发现过时导航

- [x] 6.1 贡献者移动文件后能在本地和 CI 看到相同的修正提示。依赖 5.1。新增只读检查脚本、`package.json` 命令与 `.github/workflows/ci.yml` 步骤，并同步 README 和 AGENTS.md。先用临时仓库夹具覆盖正反例，再在本仓库运行 `pnpm check:structure`。
  - **AC**　正常清单返回零。未暂存新增、移动、删除、重复登记、空职责、错误大小写和失效路径均返回非零，并指出路径与原因。重复阅读链接、不同目录同名文件、测试新增及忽略产物不误报。检查器自身已登记，无模型调用，不改写工作区。

## Workflow follow-up

- **拟确认的浏览器实测**　对 2.1、2.2、4.1 在本地使用合成订单和可控替身，改前与候选各走同样操作。A 为顾客页桌面 1280×800 与窄屏 390×844，流式回复时编辑新草稿、滚动、取消、重试，比较焦点、输入区遮挡和消息布局。B 为桌面同一访客打开顾客页和 `/agent`，查单 → 换货原因 → 转人工收发 → 结单 → 恢复至有效摘要，核对卡片与滚动，不真实提交。其余路径由接口、组件和命令验证。修复后只补受影响的实测。
- **整合**　在最终候选集中核对 `pnpm typecheck`、`pnpm test`、`pnpm build`、`pnpm check:structure`、`pnpm eval --subset=dev --modes=preset --out=reports/eval/ci` 与当前 CI，执行 `openspec validate refactor-shopcare-structure-and-navigation --strict`。复用同候选同条件的通过记录，按[等价重构基线](../../../product-scope.md#按影响选择验证范围)对照公开开发集和固定替身。保留所有任务的原验收条件。
