# 熔断库选择实测

基线 `0c3905373c4f07a7026f64895d4430f05068d3f1`，Windows Node 24.9.0、pnpm 10.28.2。两库均使用 npm 发布包，各自通过原生 ESM `import` 装载，测试内替换时钟与可控传输。供应商请求均为合成数据。

## 发布包反例

Cockatiel 4.0.0，MIT，Node ≥22，无运行时依赖。原样使用 `circuitBreaker(handleType(UpstreamFailure), { breaker: new ConsecutiveBreaker(3), halfOpenAfter: 30_000 })`。`UpstreamFailure` 与中立的 `Neutral` 都是不同的 `Error` 子类。

| 顺序 | 观察 |
| --- | --- |
| 0、1、30 秒执行失败 | 第三次后 `Open`，预期 `Closed` |
| 2 秒打开，32 秒提交一笔未完成探测，再提交九笔 | 一次出站，`setImmediate` 时九笔中 0 笔已返回。释放成功探测后其余请求继续执行 |
| 半开执行抛出未被处理的 `Neutral` | 拒绝原错误后库状态 `Closed`，预期保持 `HalfOpen` |
| 保持一个旧关闭态请求，成功恢复后完成两笔失败，再让旧请求失败 | 库重新打开，旧请求不应算新代第三笔 |
| 2 秒打开，等同经过 30 秒后将墙钟调回到更早 | 接下来的自然请求触发 `BrokenCircuitError`，冷却被墙钟校时延长 |

公开自定义 `IBreaker` 能判断连续窗口，并发也可在库外立即拒绝。其 `halfOpenAfter` 仍由库使用 `Date.now()` 与打开时刻比较，公开接口没有单调时间源或半开中立结算，未采用该方案。

Opossum 10.0.0，Apache-2.0，支持 Node 22/24/26，无运行时依赖，CommonJS 默认导出可由 Node 24 ESM 使用。原样使用 `new CircuitBreaker(run => run(), { timeout: false, resetTimeout: 30_000, volumeThreshold: 3, errorThresholdPercentage: 50, errorFilter: error => error instanceof Neutral, cache: false, coalesce: false })`。

| 顺序 | 观察 |
| --- | --- |
| 两笔失败、一笔成功、再一笔失败 | 按错误比例打开，未清除连续历史 |
| 半开、保持探测在途，再提交九笔 | 九笔均立即拒绝，出站 1 笔 |
| 半开探测抛出被 `errorFilter` 忽略的 `Neutral` | 触发库成功事件并关闭，预期保持半开 |
| 保持一笔原关闭态调用，公开 `open()` 后经过冷却，旧调用完成 | 库把旧成功视为当代恢复并关闭 |
| 假计时器经过 30 秒，再调回 `Date` | 下一笔可以进行，库的定时器控制恢复 |

## 采用的公开适配

适配层按单调时间与代次判断关闭态连续窗口，达到阈值调用公开 `open()`。库使用自身计时器转入半开。适配层调用一次 `fire()` 保留逻辑探测，同期只有一笔真实出站许可。中立时释放实际许可，保留逻辑探测；下一笔有效成功或失败结算该探测，由库关闭或重新打开。中立、过期代次和物理请求迟到均不提交给库。关闭应用实例调用 `shutdown()` 并释放挂起探测。未覆盖库私有字段，也没有适配层冷却计时器。类型定义锁定 `@types/opossum` 8.1.9，适配只用类型与真实发布包均确认的公开接口。

- `pnpm test tests/service-circuit.test.ts` 初版四个时序场景通过。AC1 覆盖左端点、清零、墙钟修正和实例隔离；AC2 覆盖九笔在探测未完时已返回、旧成功和旧失败、中立后下一笔单探测；AC2b 覆盖合法 `blocked` 与委托拒绝的结算差异。
- `pnpm test tests/service-circuit.api.test.ts tests/service-circuit.test.ts tests/vector-online.test.ts tests/hybrid-rerank-status.test.ts tests/hybrid-chat.api.test.ts` 共 5 文件 34 例通过。JSON/SSE 共用文档编码状态，关闭对照第 4 笔外呼，开启时三次后停止。查询编码、重排和显式 Milvus 分别观测实际入链的上游及结果。Milvus 保留无绑定优先；复核绑定成功时，若搜索开路仍跳过编码，随后 SSE 可恢复。`pnpm typecheck` 同阶段通过。
- `pnpm test tests/service-circuit.api.test.ts tests/service-circuit.test.ts tests/support-tracing-export.test.ts tests/answer-cache-isolation.api.test.ts` 后续共 4 文件 40 例通过。新增本机回环 HTTP 上游、与显式 BM25 的入模名单对照及越界引用拒绝、迟到结算与释放定时器、本地和模拟 Langfuse 导出、缓存写入与命中证据。真实 Milvus SDK 默认的 gRPC 重试沿用 2.6.17 发布包配置，应用观测和 SDK 替身测试按实际 SDK 搜索发起次数计；未验证真实 gRPC 内部请求数。
- 真实授权和写入语义另由订单回归覆盖。线上失败率、阈值适用性和供应商成本未使用本机替身推断。
