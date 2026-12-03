# 验证记录

## 1.1 诊断集 v1 基线与失败归因

冻结条件：

| 项 | 值 |
|---|---|
| 题集 | `holdout-independent-1`（诊断集 v1，27 题，全部 `test` 子集） |
| 题集位置 | 仓库外只读备份 `D:/Learn/NewProject/company-agent-holdout/diagnostic-v1/dataset.json` |
| 语料版本 | `2026-12-02.1` |
| 代码版本 | `51b81ae`（复跑时 HEAD；本次只改评测归因模块，未改政策问答行为） |
| 回答模式 | `preset + mock`，显式清除 DeepSeek / SiliconFlow / Langfuse 凭证；模型不参与 |
| 对照策略 | `rule,bm25,vector,rrf,rrf-rerank`，同一入口 `POST /api/chat` |
| 判分 | 沿用 `scripts/eval/contracts.ts` 与冻结的 keyFacts 标注，未改题集和判分契约 |
| P95 预算 | 沿用上一轮归档的冻结口径；本次无 Key 路线延迟单列完整/降级，不混算收益 |

复跑命令：

```bash
env -u DEEPSEEK_API_KEY -u SILICONFLOW_API_KEY -u TRACE_MODE -u CHAT_MODE \
  pnpm exec tsx scripts/eval/index.ts \
  --dataset="D:/Learn/NewProject/company-agent-holdout/diagnostic-v1/dataset.json" \
  --strategies=rule,bm25,vector,rrf,rrf-rerank \
  --out=reports/eval/improve-policy-baseline
```

逐题与轨迹报告保存在 `reports/eval/improve-policy-baseline/`（构建产物目录，不纳入版本控制）。汇总如下：

| 策略 | 全题正确率 | 有答案题端到端正确率 | Hit@5 | 无答案误答 | 端到端 P95 | 检索 P95 | 路线 |
|---|---:|---:|---:|---:|---:|---:|---|
| rule | 33.3% (9/27) | 25.0% (6/24) | 25.0% (6/24) | 0/3 | 0.96 ms | 0.04 ms | 完整 |
| bm25 | 48.1% (13/27) | 41.7% (10/24) | 100.0% (24/24) | 0/3 | 3.797 ms | 1.616 ms | 完整 |
| vector | 48.1% (13/27) | 41.7% (10/24) | 100.0% (24/24) | 0/3 | 1.961 ms | 0.606 ms | 无 Key，降级 BM25 |
| rrf | 48.1% (13/27) | 41.7% (10/24) | 100.0% (24/24) | 0/3 | 1.413 ms | 0.831 ms | 无 Key，降级 BM25 |
| rrf-rerank | 48.1% (13/27) | 41.7% (10/24) | 100.0% (24/24) | 0/3 | 1.6 ms | 0.52 ms | 无 Key，降级 BM25 |

有答案题失败阶段（分母均为 24）：

| 策略 | 正确条款未召回 | 召回但排序靠后 | 证据判定拒绝 | 最终引用或事实失败 |
|---|---:|---:|---:|---:|
| rule | 13/24 | 3/24 | 0/24 | 2/24 |
| bm25 | 0/24 | 0/24 | 13/24 | 1/24 |
| vector | 0/24 | 0/24 | 13/24 | 1/24 |
| rrf | 0/24 | 0/24 | 13/24 | 1/24 |
| rrf-rerank | 0/24 | 0/24 | 13/24 | 1/24 |

结论：语义路线已把正确条款全部召回并排进前五，但旧前置门禁拒绝了 13/24 的有答案题；这是 2.1 要验证的主要失败阶段。无 Key 下向量与融合均降级为 BM25 单路，完整双路收益本次记为未评估，不与降级路线混算。

冻结的候选试验口径：同一回答模式（preset + mock）、同一检索与重排配置（默认 `rrf-rerank`）、同一诊断集与判分，只切换回答链路为「现有链路 / 仅查询改写 / 完整候选链路」三组；仍以有答案题 Hit@5 ≥ 90%、有答案题端到端正确率 ≥ 85%、关键回归全过与 P95 预算为观察指标。正式发布结论只来自独立评测侧的聚合报告。

## 2.1 三组回答链路对照

复跑命令（无真实凭证；三组使用同一可控替身，替身只从本轮候选逐字引用）：

```bash
env -u DEEPSEEK_API_KEY -u SILICONFLOW_API_KEY -u TRACE_MODE -u CHAT_MODE \
  pnpm exec tsx scripts/eval/index.ts \
  --dataset="D:/Learn/NewProject/company-agent-holdout/diagnostic-v1/dataset.json" \
  --chains=legacy,rewrite,candidate --strategies=rrf-rerank \
  --out=reports/eval/improve-policy-chain
```

| 链路 | 有答案题端到端正确率 | 全题正确率 | Hit@5 | 无答案误答 | 证据拒绝 | 端到端 P95 | 检索 P95 |
|---|---:|---:|---:|---:|---:|---:|---:|
| legacy（现有链路） | 25.0% (6/24) | 33.3% (9/27) | 100.0% (24/24) | 0/3 | 16/24 | 2.786 ms | 0.955 ms |
| rewrite（仅查询改写） | 25.0% (6/24) | 33.3% (9/27) | 100.0% (24/24) | 0/3 | 16/24 | 2.379 ms | 0.814 ms |
| candidate（完整候选链路） | 79.2% (19/24) | 81.5% (22/27) | 100.0% (24/24) | 0/3 | 0/24 | 3.807 ms | 0.639 ms |

上表是端到端混合口径；无 Key 下 `rrf-rerank` 实际全部降级为 BM25，完整双路收益未评估。完整与降级分别汇总见报告的 `完整路线` / `降级路线` 分表，不能把降级当作完整收益。

结论：在正确条款已进入前五的条件下，候选链路把有答案题正确率从 6/24 提升到 19/24，消除了阶段归因中的证据拒绝；仅改写不改变证据判定，保持 6/24。无 Key 默认规则路径与公开演示未受影响。候选链路剩余 5 题中 2 题是替身引用了次优候选（服务端正确拒绝错误引用），3 题是替身逐字摘录与标注的关键事实措辞不同；这不是默认切换的依据。诊断集已被用于修复指导，正式发布判断按 3.1 交给独立评测侧的冻结聚合报告。

## 真机评测（诊断集 v1，非发布依据）

版本与配置：代码 `6bb9d8a`，题集 `holdout-independent-1`，语料 `2026-12-02.1`；真实 DeepSeek 与硅基流动适配器，策略 `rrf-rerank`，三组均走完整路线（无降级），三组并行、每组 27 题串行。逐题报告保存在 `C:/Users/huangjingzhou/AppData/Local/Temp/shopcare-policy-real-1796310728166/real-chain-comparison.json`。

| 链路 | 有答案题正确率 | Hit@5 | 无答案误答 | 证据拒绝 | 端到端 P95 |
|---|---:|---:|---:|---:|---:|
| legacy（现有链路） | 25.0% (6/24) | 24/24 | 0/3 | 16/24 | 613 ms |
| rewrite（仅查询改写） | 25.0% (6/24) | 24/24 | 0/3 | 16/24 | 611 ms |
| candidate（完整候选链路） | 79.2% (19/24) | 24/24 | 0/3 | 0/24 | 1,598 ms |

逐题变化：15 道由错转对、2 道由对转错、10 道不变，净增 13 道（54.2 个百分点）。候选链路剩余 5 道失败中 1 道引用未通过判分，4 道关键事实未通过判分。收益来自替换旧证据门禁，单独查询改写没有增加正确答案。

两道由对转错的复核结论：`holdout-return-window-a1` 与 `holdout-warranty-damage-a1` 在 legacy 与 candidate 下引用的条款完全相同（`faq-return-window` / `faq-warranty-damage`），差异只在 `keyFactsMatched` 从 true 变为 false。两题都归入 `final_fact`，属于真机生成正文与标注关键事实的字面措辞差异，不是引用错条款或政策事实错误；判分按字面包含匹配，报告按设计不保留回答正文，因此无法逐字核对措辞。这与替身评测中已记录的措辞判分局限同源，不据此改动候选链路的证据规则或判分契约（design 明确禁止为达标修改判分）。后续若调整关键事实判分口径，应另开 change。

## 3.1 独立复评与默认策略决策

评测侧聚合契约只接受报告 ID、题集/语料/代码版本、回答模式、指标分子分母、关键回归数与 P95；使用 strict schema，未知字段、带问号或冒号的自由文本、夹带题集与逐题作答均拒绝解析。同版规则基线必填，分母为 0 或与候选分母不一致记为 `not_evaluated`；`mock` 回答模式即使指标达标也只记为 `real_model_not_evaluated`。门槛判定覆盖冻结的 Hit@5 ≥ 0.9、有答案题正确率 ≥ 0.85、同版规则收益为正、关键回归与新增误答为 0、P95 不超预算。

命令：`pnpm eval:release --report=<独立聚合报告.json> --out=reports/eval/release`。未提供报告时也会生成可审计的未评估记录：

| 字段 | 值 |
|---|---|
| 报告 | `independent-report-not-provided` |
| 结论 | `not_evaluated` |
| 原因 | `no_independent_report` |
| 默认策略 | 保持 `rule` |

因此本次不切换默认策略。真机诊断集 v1 的候选链路为 19/24（79.2%），低于 85% 门槛，端到端 P95 1,598 ms 也高于 200 ms 预算；它已参与修复指导，按约定不能充当发布留出集。独立评测侧的新留出集汇总尚未提供，发布命令实跑仍返回 `not_evaluated`。CI 已固定无 Key、固定题集的 `pnpm eval --subset=dev --modes=preset --out=reports/eval/ci` 回归，本地复跑 40/40 通过。决策记录保存在 `reports/eval/release/`（构建产物目录，不纳入版本控制）。

下一步：由独立评测侧在受控环境跑新留出集并提供冻结聚合报告；拿到报告后重新运行 `pnpm eval:release` 按同一门槛决策。在此之前默认策略保持 `rule`，本次不归档。

## 真机验收反馈的两项修复

用户真机验收指出一处真实错答与一处判分缺陷，前两项已修复并推送。

### 1. 发起退款被答成退款到账

根因有两层：`retrieveFaq` 把「验收后发起退款」唯一命中到退款到账条款；候选筛选又按 topic=`退款` 硬过滤，剔掉 topic=`退货` 的 `faq-return-refund`，模型只能看到到账条款。模型拒答时回退重跑同一规则检索，继续用错条款作答。

修复（`a21cf92`）：候选链路按明确阶段词把退款链路收窄到发起或到账条款，到账词优先于发起词；回退改为复用本轮唯一证据条款，不再重跑规则检索另选政策。新增 `tests/refund-stage-policy.test.ts` 四项，全部从 `POST /api/chat` 验收：

| 问法 | 期望条款 | 关键事实 |
|---|---|---|
| 验收后几天内发起退款？ | `faq-return-refund` | 3 个工作日内发起 |
| 发起退款后多久能到账？ | `faq-refund-timeline` | 到账政策 |
| 同一问法模型拒答 | 回退不引用到账条款 | 不串阶段 |
| 仓库验收 / 工作日原句 | `faq-return-refund` | 不串阶段 |

### 2. 统一判分器并重跑三组

新增 `scripts/eval/key-facts.ts`，主评测与策略对照共用同一判分器。归一空白与全半角，登记 `附件`/`配件`、`不适用保修`/`不走保修` 两组等价；`7 个工作日`、`从下单日起算`、`可以保修` 仍判错。`tests/key-facts.test.ts` 同时覆盖两道由对转错题的标注在政策原文上判为命中。

用同一判分器重跑无 Key 替身三组（报告在 `reports/eval/improve-policy-chain-rescored/`）：

| 链路 | 判分修正前 | 判分修正后 | 说明 |
|---|---:|---:|---|
| legacy | 6/24 | 6/24 | 未变化 |
| rewrite | 6/24 | 6/24 | 未变化 |
| candidate | 19/24 | 22/24 | +3 来自判分口径修正，不计为模型提升 |

真实链路的相对收益仍是 legacy/rewrite 6/24 对 candidate 19/24；判分修正只影响措辞等价的题，两组对照同时重跑以避免把判分涨分算成模型提升。剩余替身失败 2 题中，退货时限题是替身引用了次优候选（非判分问题），措辞等价的由对转错案例已不再失败。真机报告按设计不保留正文，无法对真机逐题重新判分；如需复核真机正文需另开 change 扩展报告契约。

全量验证：647 项测试通过，类型检查、构建、`openspec validate --strict` 均通过。发布决策不变：默认保持 `rule`，等独立评测侧的新留出集聚合报告。

后续若独立评测侧提供冻结聚合报告，重新运行 `pnpm eval:release` 即可按同一门槛产出 `switch_to_candidate`、`keep_rule` 或 `not_evaluated`；门槛与原因码不因报告内容而改写。

## 前两步复验反馈的收口修复

用户对前两步复验后指出两处仍会影响验收的缺口，均已修复并补上反例。

### 1. 拒答回退串阶段与否定到账

根因：`fallbackOrClarify` 已增加本轮证据参数，但模型拒答、生成校验失败、上游异常三个调用点都没有传入，仍按规则检索另选条款；`refundStageFaqId` 又把「我不是问到账」里被否定的到账当成正向诉求。

修复：三个调用点统一传入本轮证据；阶段词判断只剥离带否定词的到账诉求，正向「多久到账」不变。模型错误引用或错误事实被校验拒绝后，也只能回退到本轮唯一证据的确定性结论，绝不展示模型正文。`tests/refund-stage-policy.test.ts` 扩到七项，全部走 `POST /api/chat`，覆盖原诊断问句强制拒答、否定到账的两种生成路径、到账题强制拒答。`tests/policy-answer-chain.test.ts` 同步改为断言错误正文不展示且来源仍是本轮证据。

### 2. 判分器的数字与起算点边界

`scripts/eval/key-facts.ts` 从全子串匹配改为：数字事实整段对齐（`17天`、`1.7天` 不再命中 `7天`，`72小时未更新` 不误伤）；直接作用于事实的否定不给分（`签收时间不作为依据`、`不以签收为准`、`商家不承担`、`没有质量问题`）；无数字事实允许最多三个短修饰插入，使「实际退回商品的价值」命中「实际退回价值」。既有两组等价和反例保持原样。

### 3. 同一判分器重跑三组

用户复跑的 27 题真机结果（报告 `C:/Users/huangjingzhou/AppData/Local/Temp/shopcare-policy-steps12-real-1796317766544/comparison.json`）：legacy 6/24、rewrite 6/24、candidate 23/24；三组无降级，Hit@5 均 24/24，无答案误答均 0/3，candidate 端到端 P95 约 1.54 s。

修复后在无 Key、preset + mock 的冻结口径下重跑（报告 `reports/eval/improve-policy-chain-rescored2/`）：legacy 6/24、rewrite 6/24、candidate 23/24（95.8%），Hit@5 24/24，无答案误答 0/3，证据拒绝 0/24。剩余唯一失败 `holdout-return-window-a1` 是替身引用了排序靠前的次优候选 `faq-return-shipping`，属于替身与检索排序局限，不是判分错误；真机报告按契约不保留正文，无法对真机逐题重判。

全量验证：652 项测试、类型检查、构建、`openspec validate --strict` 均通过。发布决策不变：`79.2%`/`23/24` 均为诊断集观察值，候选 P95 仍高于 200 ms 预算，独立留出集聚合报告未提供，默认保持 `rule`，决策仍为 `not_evaluated`，本次不归档。
