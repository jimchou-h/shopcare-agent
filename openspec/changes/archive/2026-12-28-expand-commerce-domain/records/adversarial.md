# 第二轮独立对抗验收

## 验前反例

候选 `r3 e23f72e2cd85`，父版 `6af737c`。以下反例于读取第一轮结论前依据产品目标、设计和 AC 选定。

- 两访客分别领取，A 的单号、购买候选、明细、摘要与回执对 A 正常可用。用 B 或其他页面复用同一输入，与查无记录比对响应及行数。
- A 同页切换 SKU 后点击旧商品或候选动作，再用 A 另一页面与当前页面各自的有效动作验证边界。错行同时覆盖 A 同单的另一 SKU、同 SKU 的另一历史单以及同 SKU 重复行，选定后插问、跨页和回到原页仍只指向初选明细。
- 对比旧确认在取消、升级和已成功三种状态下的处理。关闭重开真实 SQLite，成功旧确认和申请编号应回读原行，未提交的确认与委托应无法首次写入，再用有效新摘要作正例。
- 区分写前故障和写后丢响应，按原确认重试，核对编号、申请行及授权记录。另开 SQLite 写连接，锁前有效、取得锁时已过期的首写不得落行，对照同一入口的未过期正例。
- 在共享 SQLite 与真实内网 MCP 装配上分别覆盖退先换后、换先退后、同一明细并发和同单不同行成功。检查实际锁后行数、失败方状态及原结果稳定性。覆盖同单同 SKU 的行身份，排除按 SKU 或单号误去重。

## r3 实测

候选完整摘要 `e23f72e2cd85d83ef085d02ead9210b6f5d4eae988916a3e1dc8a942cef5cc4f`，`node reports/commerce-integrated-6af737c-r3/freeze.mjs verify --docker-context` 前后复算一致，父版 `6af737cd16f881153e2a8cb82446b305bda20a39`。验前列项后回读[第一轮规格验收](spec-review.md)。使用 Node 24.9.0、合成数据、固定业务时钟与分类替身。写入和竞争用真实 SQLite 文件，退货和单号查询经真实回环 MCP。测试通过项目网络守卫拒绝非回环请求。

独立重跑以下 11 文件，134/134 通过。

```powershell
pnpm exec vitest run tests/order-mcp.api.test.ts tests/order-persistence.api.test.ts tests/conversation-memory.api.test.ts tests/conversation-memory-flow.api.test.ts tests/exchange.api.test.ts tests/exchange-persistence.api.test.ts tests/return-flow.api.test.ts tests/return-confirm.api.test.ts tests/return-mcp-migration.api.test.ts tests/return-recovery-fault.api.test.ts tests/return-handoff.api.test.ts --maxWorkers 1
```

| 反例和正常对照 | r3 实测 |
| --- | --- |
| 两访客，订单和会话，AC-A1、B2 | A 重复领取、重建读回 P/N/H，B 持原单号与查无此单响应一致。领取中断及碰撞回滚；会话过期后整组及其从属记录清理，B 保持可用。单号真实 MCP 与候选的路径分界有断言。 |
| 同访客跨页、不同焦点代次与串行，AC-B1、B2 | 针对 JSON/SSE 逐项核对真实 A 动作、另一页、错 SKU/错单/错行、清除、过期、目录换版与并发。未授权和失效返回通用提示，原待补、草稿和申请行无变化。正例仍得到独立页面各自的候选，同一 SKU 重复行分别出现，选择历史行给逾期提示。购买动作零新增模型调用，脱敏轨迹不含订单、明细或凭证。 |
| 办理绑定、取消及人工，AC-C1、C2、D1 | 换款、跨页、刷新及人工暂停恢复仍绑定原行。同源有效操作成功。其他访客、跨来源、错行、文本确认、取消后旧摘要及人工暂停首写拒绝；N1 取消后 N2 可办理，N2 并发及重复确认是同一回执，仅一条换货记录。 |
| 升级前原成功与未写，AC-A2、C2、D2 | 真实 v15 父版卷的双申请、旧会话、原指纹和原编号保留，重开且重复启动不会重迁。错归属、悬空、重建中断回滚。成功旧确认及退货原委托可回读固定历史行；另一个尚在原时限内的未写确认和委托拒绝首次写入，新确认在原历史行仅写一笔。B 凭旧确认和原申请号均不可读。 |
| 写前、写后故障及到期，AC-D1、D2 | 写前超时可复用原确认并核对资格，过期拒绝；N2 待核对未被 N1 旧回执覆盖。真实工具写后丢响应，第 8 天和重启后仍回原编号，DB 一行。真实 MCP 委托等待另一 SQLite 写连接期间过期，拿锁后 `invalid_delegation`、零新增，本人新确认成功。 |
| 同明细跨服务竞争，同单分行，AC-D3 | 双写连接合法授权后经屏障实测实际等待超过 50ms。退先时退 1/换 0，败方 `return_exists`；换先时换 1/退 0，败方 `exchange_exists`。同单同 SKU 两行各自写一笔，独立路由对 N1/N2 也各写一笔；按原确认重试命中原回执，最终表行与授权绑定可核对。 |

另行复跑 `pnpm exec vitest run tests/task-confirm-clock.test.ts tests/chat-context.web.test.tsx tests/exchange-chat.web.test.tsx tests/return-chat.web.test.tsx --maxWorkers 1`，4 文件 74/74 通过。其中换货 L1 Pro 摘要在等真实 SQLite 写锁期间到期，等待超过 50ms，获锁后返回 `expired`、摘要未消费、申请零行；同一行的新摘要确认写入一条。三个组件文件包含失效历史卡、退换货显式选行和刷新读回。

### 浏览器补证

在与 r3 `src/`、`scripts/`、`content/` 逐文件摘要一致的隔离快照，使用 Playwright/headless Chrome、真实回环 MCP 与独立 SQLite 文件。桌面 `1280×800` 于真实页面领取、咨询 L1，选出两条候选。另一页及另一访客复用 A 的动作均获相同 400，A 当前页动作仍可返回候选。重载后及切换 L1 Pro 后重放旧动作再次收到 400，切款前的购买卡禁用。选择 L1 Pro 第 2 项退货，插问 L1 并尝试选择另一明细，页面提示先完成或取消当前办理；刷新后从「继续退货」恢复，申报、摘要、确认及数据库都指向 L1 Pro 第 2 项，实际仅一条申请。再次刷新从页面点击「继续退货」，显示相同原回执，B 直接回读获 404。浏览器取证保存在忽略目录 `reports/commerce-adversarial/receipt-1280.png`，可用同目录 `browser.cjs` 重走。

窄屏 `390×844` 打开服务台导航领取，点击「查询示例订单」收起抽屉后走相同路径，全部通过，截图 `reports/commerce-adversarial/receipt-390.png`。第一次窄屏脚本在导航抽屉仍开启时尝试发送，未产生请求。补上页面关闭动作后完整重跑。模型判别使用本地固定分类，视口均为模拟。记录的 400、404 和 DB 行由真实本机服务产生。

## 裁决

r3 第二轮独立对抗条件通过，15 文件 208/208，桌面与窄屏补证通过。未发现本轮独立验证范围内的 P0/P1。第一轮记录的整合 lint 与完整发布门槛由各自检查证据裁决，本轮结论用于 r3 的所测行为。若候选变化，先核对差异再决定复用与补验。

## r4 差异核证

通过 `node reports/commerce-integrated-6af737c-r4/freeze.mjs verify --docker-context` 独立核对工作树及容器上下文，摘要 `594b0815b9b115766f5c3e37ed6697d113696e0f496ac36575f9d177d5c000e3`。逐文件核对 r3→r4，`customer-chat.tsx` 的领取后页句柄重建仍在同一位置非等待执行，改动仅去掉调用表达式前的 `void`；三个测试文件调整了变量解构和 mock 类型，均保留原断言。服务端、SQLite 迁移、MCP、授权、会话和写事务实现及相关反例夹具与 r3 摘要一致，沿用 r3 对应证据。浏览器证据见[整合页面记录](browser-baseline.md)。

独立补跑 `pnpm exec vitest run tests/chat-context.web.test.tsx tests/production-feedback.api.test.ts tests/return-chat.web.test.tsx tests/return-handoff.api.test.ts --maxWorkers 1`，4 文件 37/37 通过。覆盖失效旧卡、页句柄失败及重置、第二行退货、人工暂停与接续、v14 升级后的反馈清理与旧凭据重放。OpenSpec strict 通过，测试后重算仍与 r4 一致。r4 第二轮独立对抗的本地验收通过，无 P0/P1。独立测试使用合成 SQLite 和回环 MCP，正式发布验证和人工签收另行记录。
