# 流程记录

## 2026-12-15 · 起草

- 依据用户「帮我按我们的顺序写下下个 change」与[路线图](../../roadmap.md#交付顺序)第 1 项起草 `add-conversation-memory`，基线 `71294a2`。未变更线上反馈、查询改写等后续事项的顺序。
- [提案](proposal.md)、[设计与验收建议](design.md)、[任务粒度](tasks.md)、[会话记忆](specs/conversation-memory/spec.md)、[商品](specs/product-knowledge-qa/spec.md)和[路由](specs/support-intent-routing/spec.md)已起草。无代码交付。
- 待确认范围、六项任务粒度、当前页生命周期和建议评测线。浏览器范围见任务末尾，拟仅验顾客页流程，尚未批准或执行。
- GitHub 票未发布，未放行开发，未开展正式验收。确认后在这里记录对应版本及原话。

## 2026-12-15 · 更新商品追问设计

- 用户在讨论轻量分类和商品实体解析方案后确认「可以，先这样吧」，随后要求「change 更新一下，我让其它模型开发」。据此更新 `add-conversation-memory` 的提案、设计、三份规格与任务。此前草案中的额外回指分类不再使用。
- 已确定的方向为沿用现有分类输出、服务端按目录解析同款与家族内变体、无额外模型调用。复杂政策省略句留给后续改写对照。任务仍为六项，1.1 验同款回指，1.2 包含目录升级与换款，2.1 复用同一商品解析契约。
- 本次仅为文档交接。GitHub 按 Change 名核对无关联执行票。任务粒度、浏览器实测范围和建议评测线留待发布前确认，未拆票、未开工、未验收。

## 2026-12-15 · 范围、粒度与验收边界确认

- 用户在会话中确认「按流程开发 add-conversation-memory」，并以选择项明确授权三项内容。
- **范围与粒度**：确认现 proposal、三份 delta spec、design 与 `tasks.md` 的六项任务，一项一票，按 1.1 → 1.2 → 1.3 → 2.1 → 2.2 → 3.1 依赖推进。原话选项为「确认，按六项任务授权开发」。
- **最小浏览器实测**：仅顾客页 `/`，桌面流程模式。覆盖匿名连续追问、另开标签页不沿用、清除后再问、刷新后再问。坐席页与移动视口不新增界面验收，两轮与修复后复验共用此决定。
- **评测与建议线**：接受 [设计与验收建议](design.md#验收与对照)中的建议线并按真实服务跑多轮对照，由 3.1 记录对象选择、误继承、调用数与 P95。
- 严格校验结果：`openspec validate add-conversation-memory --strict` 通过（2026-12-15）。
- 下一步：按确认内容发布 GitHub 票并展示票单，等待 triage 放行后开工。

## 2026-12-15 · 发布 Execution 票与 triage 放行

- 已在 `jimchou-h/shopcare-agent` 发布六张票，均以 `needs-triage` 创建：`1.1` #126、`1.2` #127、`1.3` #128、`2.1` #129、`2.2` #130、`3.1` #131。票面复制已确认目标、AC、依赖与验证命令。
- 用户选择「按依赖链放行」：`#126` 立即标 `ready-for-agent`；`#127`、`#128` 待 #126 交付后放行；`#129` 待 #127；`#130` 待 #128 与 #129；`#131` 待 #130。放行不改变已确认范围与粒度。
- 六张票均可由 Agent 独立执行，无人接手项。

## 2026-12-15 · 交付 1.1（#126）

- 基线：本地 `b9f90c0`，改动前 `pnpm test` 为 130 个文件 / 1281 用例通过（1 个文件、2 个用例跳过）。
- 交付：`POST /api/chat/context` 同源页句柄（独立 HttpOnly Cookie + 服务端有界内存，30 分钟、2000 页、LRU），两个聊天入口共用可选请求头与 `x-shopcare-context-state: reset`；商品单问在未命中本轮型号时仅凭已审核回指锚点与同指纹焦点复用，歧义、未收录与目录不可用清除可沿用焦点；分类器仅加 `contextHint`；轨迹新增 `memoryDecision` 枚举；顾客页挂载初始化并在重置后重建句柄。共享契约见 `src/shared/context.ts`，存储与解析见 `src/server/chat/context-store.ts`、`request-context.ts`、`src/server/products/target.ts`。
- 证据：`tests/conversation-memory.api.test.ts`（12 例）覆盖两轮回指、无句柄、歧义清除、X9、伪造句柄、跨访客、同浏览器两页、无家族背包、SSE 与分类提示、分类失败；`tests/chat-context.web.test.tsx`（3 例）覆盖初始化、失败与重置重建。`pnpm typecheck` 通过；定向回归 8 个文件 / 92 例通过；全量 `pnpm test` 为 132 个文件 / 1296 例通过（1 个文件、2 个用例跳过）。
- 同步：`tests/chat.api.test.ts` 原「`/api/chat/context` 已退役为 404」断言按新契约改为 201；四个页面测试的 fetch 替身显式拦截初始化请求。README 补充页级咨询焦点边界与路由清单，`docs/tracing.md` 登记 `memoryDecision`。
- 未覆盖（属后续票）：家族变体切换（1.2）、`DELETE /api/chat/context`、29:59/30:00 与容量淘汰用例（1.3）、联合问答与独立政策切断旧型号（2.1）。
- `#127`、`#128` 依赖已满足，按放行记录标 `ready-for-agent`。
