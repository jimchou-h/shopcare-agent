# 流程记录

## 2026-12-15 · 起草

- 依据用户「帮我按我们的顺序写下下个 change」与[路线图](../../../roadmap.md#交付顺序)第 1 项起草 `add-conversation-memory`，基线 `71294a2`。未变更线上反馈、查询改写等后续事项的顺序。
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

## 2026-12-15 · 交付 1.2（#127）

- 交付：商品目录格式 2 → 3，`products.csv` 增成对列 `family_id,variant`（旧七列表头按两列为空兼容，只填一列整批拒绝）；指纹纳入家族与变体，两列都为空的记录保持原指纹序列；运行期在焦点所属家族内按变体全名与型号边界解析「那 Pro 呢」，唯一命中切换、重名澄清、零命中不回退旧款。数据声明 `l1 → l1/标准版`、`l1-pro → l1/Pro`，版本升至 `2026-12-15.1`，`pnpm build:products` 重建格式 3 快照，新指纹 `feb0db38b3f71048`，行数 3/15/12。
- 证据：`tests/product-catalog.test.ts` 新增格式 3 与家族变体两组（旧表头、两列留空、行级/表头级单列拒绝、变体变更检出、同版改写拒绝、历史保留、幂等、格式 2 降级重建、跨家族同名、家族内重名、无焦点/未知变体/换版）；`tests/conversation-memory.api.test.ts` 新增 JSON 与 SSE 双入口的「L1 → 那 Pro 呢 → 它的配件呢 → 刚才说错了，是 L1」，断言真实 SKU、逐字模板、出处、每轮一次分类、零生成与 `memoryDecision=variant`。
- 检查：`pnpm build:products` 通过且重复执行幂等；`pnpm typecheck` 通过；`pnpm test` 132 个文件 / 1309 例通过（1 个文件、2 个用例跳过）。
- 回滚：旧格式库不能被新运行期读取，按「目录不可用」降级，需同时恢复旧应用与旧快照；政策、查单与办理不受影响。
- `#129` 依赖已满足，按放行记录标 `ready-for-agent`。

## 2026-12-15 · 交付 1.3（#128）

- 交付：`DELETE /api/chat/context` 按「页句柄摘要 + 浏览器 Cookie 摘要 + 当前有效访客」核对归属后作废记录；句柄只从请求头读取，不存在、已过期、已清除、畸形句柄与跨访客请求都返回 204，存储或会话读取故障返回 503。清除只删除该页咨询焦点，不触碰演示会话、订单、草稿、消息或工单。`ChatContextStore.invalidate` 复用同一归属校验，删除后迟到提交因记录不存在而失败，无法重建焦点。
- 顾客页右侧新增「清除咨询记忆」入口与状态提示：点击后先在本地丢弃句柄再通知服务端，服务端确认时提示「已清除本页咨询记忆，历史消息与办理进度已保留」；未确认时只声明「本页已重置…旧记录会在 30 分钟内自然过期」。历史消息与未发送草稿保持原样（见 `src/web/App.tsx`、`src/web/chat/context-client.ts`）。
- 客户端加句柄代次：重置或清除后，更早发起的初始化即使稍后成功也不会写回旧句柄；清除与在途请求并发时，迟到响应只落到消息区。
- 轨迹：句柄不可用时 `memoryDecision=reset`（商品分支同样优先记 reset），仍只含固定枚举。
- 证据：`tests/chat-context-store.test.ts`（7 例）覆盖 29:59/30:00 边界、读取与清除不续期、乱序代次、清除后迟到提交不重建、归属不符不清除、过期不可清除、2000 页 LRU 容量淘汰；`tests/conversation-memory.api.test.ts` 新增 6 例覆盖清除后同源失效与新焦点、幂等 204 与外部来源 403、跨访客清除不改原焦点且业务会话可继续查单、可控时钟 29:59/30:00、服务重启、`memoryDecision=reset` 轨迹不含句柄与 Cookie；`tests/chat-context.web.test.tsx` 新增 3 例覆盖清除成功（保留消息与草稿、换新句柄、凭证只进请求头）、清除失败提示范围、清除与在途请求并发。
- 检查：`pnpm typecheck`、`pnpm build` 通过；`pnpm test` 133 个文件 / 1325 例通过（1 个文件、2 个用例跳过，基线为 132 / 1309）。
- 同步：README 补充清除入口、保留范围与故障提示，并在路由清单加入 `DELETE /api/chat/context`；`docs/tracing.md` 既有 `reset` 枚举说明未变。

## 2026-12-15 · 交付 2.1（#129）

- 交付：`product_policy_qa` 改用与商品单问相同的 `resolveProductTarget` 与同一份焦点，每轮只解析一次；回指「它的充电线丢了还能退吗」按已确认 SKU 取规格与配件，家族内变体简称（如「标准版」）同样在联合轮切换。分类器仍只返回原标签 `product_policy_qa` 与一个业务标签，提示只带已核实类型与公开型号。政策检索与联合生成都只用本轮脱敏原问，最多一次联合生成，保留原精排、引文核验与缺项说明。`products/joint-answer.ts` 返回 `{response, decision, productId?, policyTopic?}`；只有 answered 且带出商品出处时才写 `kind:'joint'` 焦点，主题仅在本轮政策出处映射到唯一公开主题时附带。
- 独立政策切断旧款：`chat/answer-cache.ts` 抽出 `isStandalonePublicQuestion`（登记问法正向确认加既有排除），`isCacheEligible` 复用它；带焦点时只有确认独立的问法才继续走审核直答与公共缓存，依赖焦点的追问从起点同时绕过两者。已登记问法的分类输入不再带商品提示。直答、缓存命中与政策生成成功后焦点换成 `kind:'policy'`（唯一主题才带 `policyTopic` 与语料版本）并清除 SKU；证据不足与故障不提交、不续期。
- 证据：新增 `tests/conversation-memory-joint.api.test.ts`（6 例）覆盖 L1 与 L1 Pro 回指联合问答、实际 SKU 与模板出处、原问检索与单次生成、分类提示、联合焦点被下一轮商品单问复用、政策侧缺证的缺项说明、回指零公共缓存读写且不走直答、登记问法在商品焦点下仍暖命中且提示为空、政策成功后旧型号不再沿用、SSE 终态与 `memoryDecision=reuse` 脱敏轨迹。定向回归 `tests/product-policy-joint.api.test.ts`、`tests/conversation-memory.api.test.ts`、`tests/answer-cache.api.test.ts`、`tests/product-qa.api.test.ts`、`tests/product-alias-conflict.test.ts`、`tests/chat.api.test.ts` 全部通过。
- 检查：`pnpm typecheck`、`pnpm build` 通过；全量 `pnpm test` 为 134 个文件 / 1331 例通过（1 个文件、2 个用例跳过，基线 133 / 1325）；`openspec validate add-conversation-memory --strict` 通过。
- 同步：README 说明联合追问沿用已确认商品、独立政策问法不受焦点影响与政策成功后的焦点切换；`docs/tracing.md` 记录联合问答共用 `memoryDecision` 枚举且独立政策轮不写该字段。
- 未覆盖（属后续票）：办理中插问、清除与转人工后的订单与提交权限（2.2）、冻结多轮组与真实服务评测（3.1）。票未推送，`#129` 保持开放。

## 2026-12-15 · 交付 2.2（#130）

- 交付：进入查单、换货、改地址、退货办理与人工建单时退出本页咨询焦点（`exitChatFocus`），业务绑定、订单与提交权限仍只来自会话与流程记录。办理期间的商品插问可另建焦点，不推进、不重置原办理步骤。
- 人工接管：工单创建成功后除退出本页焦点，还按访客作废该访客其它页面已确认的商品或政策焦点（`ChatContextStore.invalidateVisitor`）；坐席与顾客在接待中的消息不写入咨询记忆，结单后需重新提问才能建立新焦点。匿名记录不受该清理影响。
- 护栏拦截与分类失败都在提交边界之前返回，不写入新焦点、不延长 30 分钟有效期；清除与在途请求的隔离沿用 1.3 的代次与作废结果。
- 证据：新增 `tests/conversation-memory-flow.api.test.ts`（4 例）覆盖查单后回指要求补充型号、退货办理中两次商品插问不改变原交互与步骤且零申请、转人工后同访客两页焦点全部失效且分类提示为空、坐席消息原文不出现在后续答复、护栏与分类失败后原焦点按 30 分钟过期。回归 `tests/return-handoff.api.test.ts`、`tests/return-confirm.api.test.ts`、`tests/handoff-intent.api.test.ts`、`tests/handoff-chat.api.test.ts`、`tests/flow-switch-regression.test.ts`、`tests/address-guardrails.api.test.ts`、`tests/chat-context-store.test.ts` 与两份既有会话记忆用例全部通过。
- 检查：`pnpm typecheck`、`pnpm build` 通过；全量 `pnpm test` 为 135 个文件 / 1335 例通过（1 个文件、2 个用例跳过，基线 134 / 1331）；`openspec validate add-conversation-memory --strict` 通过。
- 同步：README 补充进入办理与人工接管后的焦点退出、访客级失效与结单后重新提问；`docs/tracing.md` 说明这些轮次不写 `memoryDecision`。
- 未覆盖（属后续票）：独立评测方冻结多轮组与真实服务复跑（3.1）。票未推送，`#130` 保持开放。

## 2026-12-15 · 3.1 评测前置记录（待独立评测方执行）

- 候选版本：本地 `main` 提交 `37bb375`（未推送）；商品目录版本 `2026-12-15.1`、指纹 `feb0db38b3f71048`；政策语料版本 `2026-12-02.1`。
- 本地可复现检查：`pnpm typecheck`、`pnpm test`（135 个文件 / 1335 例通过，1 个文件、2 个用例跳过）、`pnpm build`、`openspec validate add-conversation-memory --strict` 均通过。已验证范围：HTTP 与 SSE 的连续追问、家族变体切换、清除与过期、独立政策切换、联合追问与缓存/直答绕过、办理与人工接管退出焦点；仅接口与组件断言，未做真实模型与真实服务的多轮评测。
- 未执行：真实分类器与真实服务复跑、冻结 ≥40 段多轮组与同题对照、对象选择/误继承/调用数与 P95 聚合。原因：当前环境未配置 `DEEPSEEK_API_KEY`，统一留出集按[验收设计](design.md#验收与对照)维护在仓库外，开发侧不可见；该项按设计由独立评测方在候选结果前冻结并运行。
- 因此 3.1 不勾选，`#131` 保持开放；待外部评测或用户确认替代范围后再记录聚合结果与结论。

## 2026-12-15 · 第一轮独立验收与补强

- 规格验收（独立新会话）结论 `PASS_WITH_NOTES`，无阻塞问题；1.1–2.2 的用户可见效果均有实现与测试证据，3.1 如实记录未执行。
- 采纳的非阻塞建议：`buildIntentContextHint` 在读取目录型号前校验 `catalogFingerprint`，目录换版后旧焦点不再生成指向新目录的提示；新增「换货与改地址启动后同样退出商品焦点」用例（`tests/conversation-memory-flow.api.test.ts` 现为 5 例）。其余建议（取消轮次与 DELETE 存储故障的直连用例、问法集合重复构建）记为已知覆盖缺口，不改变本票行为。
- 补强后复跑 `pnpm typecheck` 与三份会话记忆测试文件通过；全量 `pnpm test`、`pnpm build` 在第二轮验收前复跑。

## 2026-12-15 · 第二轮对抗性验收与修复

- 对抗性验收（独立新会话）结论 `FAIL`，两项非阻塞：①SSE 客户端在终态前断开、而生成随后正常完成时，迟到的换款结果仍会提交焦点；②人工建单请求没有可用咨询快照（句柄缺失或过期）时，没有按访客清理其它页的旧焦点。
- 修复 ①：SSE 入口无论是否订阅正文增量都把断开信号交给业务处理（`src/server/chat/stream-route.ts`），路由在提交商品、联合、直答、缓存与政策焦点前检查信号已中止（`src/server/chat/route.ts`）；未订阅增量时 `onText` 为空操作，终态仍由 `final` 帧发布。新增真实连接用例「SSE 取消后，生成完成的迟到换款结果不提交焦点」。
- 修复 ②：人工建单改用会话里的访客身份作废焦点（`invalidateVisitorFocus(deps, session.visitorId)`），不再依赖建单页是否带有效句柄。新增用例「建单页没有可用句柄时，仍按会话访客清理其它页焦点」。
- 其余不变量通过：跨访客/伪造句柄隔离、并发代次不回滚、29:59/30:00 与不续期、选款证据、缓存与直答绕过、联合问答不互借配件、轨迹脱敏、JSON 与 SSE 一致。
- 已知缺口（接受）：DELETE 存储故障分支没有直连用例；浏览器实测与真实模型/真实服务评测仍待外部完成。当前 `conversation-memory-flow` 6 例、`conversation-memory-joint` 7 例。
- 修复后复跑：`pnpm typecheck` 通过；全量 `pnpm test` 为 135 个文件 / 1338 例通过（1 个文件、2 个用例跳过）；`pnpm build` 通过；`openspec validate add-conversation-memory --strict` 通过。

## 2026-12-16 · 按验收退回修复

- 验收退回五项，按确定性实现问题处理，不新增语义正则、不增加模型调用，也不改变公共缓存与直答的限制。
- ① 政策成功即切换话题：`runPolicy` 的焦点提交不再复用「是否登记为独立问法」这一缓存资格条件。只要纯政策答复成功，就按最终出处切换为政策焦点并清除 SKU；联合分支仍由自己的提交边界保留当轮核验的商品。补「未登记的独立政策问法成功后切换焦点」用例（JSON 与 SSE 各一轮），中间轮不读写公共缓存。
- ② 会话 Cookie 只承担归属校验：`POST /api/chat/context` 不再写 `Max-Age`，每页 30 分钟空闲失效完全由服务端记录执行，浏览器不会按签发时刻提前丢弃凭证。补「签发后 40 分钟、距最近一次咨询 20 分钟仍沿用；距最近咨询 31 分钟重置」的可控时钟用例，并更新 Cookie 断言。
- ③ 合法分类澄清清除旧对象：`clarify` 分支在返回澄清文案前按原提交代次与取消检查清除焦点，并记 `memoryDecision=clarify`；`decision.error` 的上游失败分支保持原焦点。补「有效澄清清除、分类故障保留」用例，分类失败用例增加恢复轮断言。
- ④ 缺型号交给商品模块：分类 Prompt 明确「商品事项明确但缺型号时仍输出商品类别，由业务层提示补充型号；缺少上下文提示的同类追问也走商品类别」，`clarify` 只留给主诉不明。未新增正则或第二次模型判断。
- ⑤ 初始化有界重试与失效提示：`chatContextHeaders` 在挂载初始化失败后于本次提交补一次（每次提交最多两次请求）；客户端订阅服务端 `reset`，页面在「咨询记忆」区块说明「本次咨询未续记……请重新说明型号」。补充初始化失败重试与重置提示的组件用例。
- 当前本地检查：四个记忆测试文件 46 例通过；`pnpm typecheck`、`pnpm build`、`openspec validate add-conversation-memory --strict` 通过；全量 `pnpm test` 为 135 个文件 / 1342 例通过（1 个文件、2 个用例跳过）。1.1、1.3、2.1 的勾选状态保持验收方恢复的待办，待复验通过后再更新。

## 2026-12-16 · 修复后复验与独立对照

- 用户要求「你先验收一下 memory change」。沿用两轮独立验收和已确认的顾客页范围，复验本地候选 `c71949d`（运行时代码 `dccd35e`）。[验收记录](verification.md)保存了规格快照、复现步骤、分组指标和未验证范围。
- **未通过**。原两轮的修复项通过回归。另复现政策切换和分类澄清后的旧商品残留、浏览器归属 Cookie 早于最近有效咨询的 30 分钟期限失效、清除后缺少型号提示。1.1、1.3、2.1 退回待办，保留 1.2、2.2 的本地通过证据。
- 3.1 的独立新增组全段通过 8/40 → 34/40，目标轮 10/48 → 43/48，未达 90%。统一存量真机回归受 DeepSeek HTTP 402 阻塞。#126–#131 本次核对时均为开放状态。未发布、未关票、未签收或归档。

## 2026-12-17 · 候选 d72181e 修复复验

- 用户要求「继续验收」。复用既有两轮记录和原验收范围，在 `d72181e` 补验 12 月 16 日退回的五项问题及相邻路径。三份规格未变，详见[复验与分组对照](verification.md)。
- 已核对两种入口的政策切换、澄清与故障区别、跨 30 分钟边界、临近过期的新页面、目录指纹和初始化恢复。真实桌面顾客页确认同款、换款、清除、刷新及新标签页补型号。1.1、1.3、2.1 恢复为本地完成，合计 5/6。类型检查、构建和严格校验通过，全量测试 1,342 项通过、2 项真实 Redis 对照跳过。
- 统一 `v003` 同题复评。对象判断 47/48，完整对话 38/40，跨轮误继承 0/24。独立完整单问两版各 20/20，冷请求 P95 从 1970.783 增至 2663.920 毫秒，增长 35.17%，超过已确认的 20% 预算。3.1 保留待办，未修改门槛。远端 main 为 `2d310d5`，#126–#131 均开放。未推送、未关票、未签收或归档。
- 上轮 HTTP 402 阻塞解除。8 个存量组执行 237/237，另有配对控制 2/2。退货分支新增一次政策误分，已覆盖范围无新增业务越权或意外写入。日常政策的合并分、语义未确认范围和旧执行器限制见验收记录。

## 2026-12-17 · 人工验收通过

- 用户在两轮验收、修复复验与延迟分析后明确确认「可以，memory 先验收通过吧，然后单独开个 change 做文档向量预计算和性能优化，先写文档，不开发」。
- 批准 `add-conversation-memory` 候选 `d72181ed73054185910cd1fff8f797a321fad227` 及 `openspec/changes/add-conversation-memory/specs/` 树 `0090ad6be24920b5c786caf4b9e287dbd844da03`，复验证据见 `5bb1976` 和[验收记录](verification.md)。未提交的路由文件忽略行尾回车后无内容差异。
- 仅本候选接受 P95 +35.17% 超过 +20% 的例外，保留真实结果、存量语义复核限制和 Redis 集成跳过记录。3.1 完成，本地 6/6。性能转交 `precompute-policy-vectors`。本次未推送、未关票，未执行归档。

## 2026-12-17 · 远端交付与归档

用户确认「先把 memory 推送、关票并归档吧，新的 change 先不开发」。已将 [1e42717](https://github.com/jimchou-h/shopcare-agent/commit/1e42717aa23ab1be2b11508ac7aa04630003d865) 快进推送至 `jimchou-h/shopcare-agent` 的 `main`。回读 GitHub 的[任务清单](https://github.com/jimchou-h/shopcare-agent/blob/1e42717aa23ab1be2b11508ac7aa04630003d865/openspec/changes/add-conversation-memory/tasks.md)与本地提交一致，6/6 已勾选。运行代码、商品快照、测试和三份规格与人工验收候选 `d72181e` 一致。

| 任务 | GitHub 票 | 主要提交 | 验收依据 | 回读结果 |
| --- | --- | --- | --- | --- |
| 1.1 | [#126](https://github.com/jimchou-h/shopcare-agent/issues/126) | `96ec31f`、`d72181e` | 同页回指、匿名与多页隔离、澄清后不复用旧商品 | closed / completed |
| 1.2 | [#127](https://github.com/jimchou-h/shopcare-agent/issues/127) | `fa6a252` | 商品家族、切换与纠正、格式 3 目录构建及回读 | closed / completed |
| 1.3 | [#128](https://github.com/jimchou-h/shopcare-agent/issues/128) | `81eedf5`、`d72181e` | 清除、刷新、过期边界及初始化恢复 | closed / completed |
| 2.1 | [#129](https://github.com/jimchou-h/shopcare-agent/issues/129) | `26888c7`、`ffef1c4`、`dccd35e`、`d72181e` | 联合问答出处、公共缓存隔离、政策切换和取消 | closed / completed |
| 2.2 | [#130](https://github.com/jimchou-h/shopcare-agent/issues/130) | `37bb375`、`ffef1c4`、`dccd35e` | 原单接续、跨页人工接管、工具和提交权限 | closed / completed |
| 3.1 | [#131](https://github.com/jimchou-h/shopcare-agent/issues/131) | `5bb1976`、`1e42717` | [独立对照与人工签收](verification.md)，原单问延迟例外保留 | closed / completed |

同步 [会话记忆](../../../specs/conversation-memory/spec.md)、[商品问答](../../../specs/product-knowledge-qa/spec.md)、[意图路由](../../../specs/support-intent-routing/spec.md) 共 7 条新增要求、22 个场景。三份主规格和本 Change 均通过严格校验。交付限于 GitHub 和 OpenSpec，不含生产部署。
