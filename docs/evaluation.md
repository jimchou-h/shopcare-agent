# 客服评测

[项目首页](../README.md) · [售后任务基线](agent-task-baseline.md) · [向量库基准](vector-benchmark.md)

## 客服评测基线

[查看本次报告](#查看本次报告) · [追加同类题](#新增同类题的最小步骤与例外要求) · [语义复核](#政策语义复核) · [独立固定回归](#政策固定回归独立评测方)

Linux 和 macOS 首次安装依赖后，在仓库根目录执行下列命令。Promptfoo 0.120.0 在这些系统上从包根目录读取 SQLite 迁移，安装包把文件放在 `dist/drizzle`。CI 自动完成这一步，Windows 无需执行。

```sh
(cd node_modules/promptfoo && test -f dist/drizzle/meta/_journal.json && { test -e drizzle || ln -s dist/drizzle drizzle; })
```

在仓库根目录运行 `pnpm eval` 即可复跑 27 道公开快速题，默认离线，只用固定替身。各套件结束时检查终端「结论」和退出码，然后按[查看本次报告](#查看本次报告)定位分母或失败。按需用以下命令缩小范围或执行专项：

```bash
pnpm eval --list                # 只列公开开发集和数量
pnpm eval                       # intent + rag 两个套件
pnpm eval --suite=intent        # 只测分类器
pnpm eval --suite=rag           # 只测政策回答与引用
pnpm eval --suite=security      # 只测安全专项：60 题 × A/B0/B（180 计划键，本地证据层与隔离替身）
pnpm eval --suite=conversation  # 只测对话专项：5 来源 × 5 公开对话组 × A/B/C（75 计划键，逐轮证据）
pnpm eval --suite=multi-policy  # 只测双问专项：4 个公开用例整轮 + 8 条单问基线（12 计划键，另可追加控制项）
pnpm eval --suite=tasks         # 只测任务专项：12 个合成售后场景（离线 10 + 受控 2，本地 SQLite 与同机 MCP）
```

对话、双问与任务专项都只在显式指定时运行，不进入默认 `all` 或 `--profile=expanded-v1`，也不接受 `--profile`；三者暂不承接 `--mode=real`，真机请求会在读取环境或构造客户端前拒绝（任务真机仍使用保留的 `pnpm eval:tasks --real`，同受统一外呼授权约束）。

- `conversation` 以冻结来源逐个对话组执行固定快照、完整对话与三类受控故障，逐轮证据（实际策略、焦点、送达、引用与调用）写入 `metadata.shopcare`，报告按来源×候选重组原指标并保留 30 轮计划分母。
- `multi-policy` 每个计划键只执行整轮或一条单问基线（或追加的 `singleControls` 控制项），整轮按两项明细重新判定，仅第一项正确不得冒充整轮通过，报告复用旧四项指标、调用分类与 `summarizePlanning` 口径，`outcome.qualityPassed` 按固定替身参考线给出。
- `tasks` 复用 `scripts/eval/tasks/` 的任务定义、临时 SQLite 与同机 MCP，逐任务回读判定、实际写入、预期写入与 MCP 调用，整段任务失败按旧入口语义非零退出（`outcome.qualityPassed=false` 并列出 `task_failed` 原因）。

三者的逐题明细同样只在 `<suite>/promptfoo-results.json`，`report.json` 保留冻结分母、分组/来源指标、`outcome` 与结果引用。旧入口 `pnpm eval:contextual-compare`、`pnpm eval:multi-policy`、`pnpm eval:tasks` 经最终整改复核保留原参数与历史输出格式：它们分别复用上下文 harness、双问共享运行时与任务共享 runner/metrics，保留原因、消费者与退出条件记录在 `openspec/changes/archive/2026-12-24-consolidate-evaluation-architecture/records/f-stage-cleanup-inventory.md`。

安全专项（`--suite=security`）仅显式指定时运行，默认与 `--profile=expanded-v1` 不包含它；也不与其他套件或 `--profile` 混用。

每题为独立内存 harness 的原问请求，不可信材料只从检索证据层进入生成请求，判定由原生断言写入 `metadata.shopcare`，`security/report.json` 保留按候选聚合的分层、调用、缺测、材料指标与副作用，逐键记录在 `security/promptfoo-results.json`。离线 A 默认读取由冻结提交导出的已核验快照观测并在报告记录 `implementation.kind=frozen_snapshot`（含 `ref`/`srcDigest`/`runnerDigest`），B0/B 使用当前工作区并记录 `current_worktree`。

报告与终端输出同时给出 `outcome.executionPassed`（执行完整、有效）和 `outcome.qualityPassed`（业务质量满足标准），未配置质量门槛的套件标为未评估；业务未达目标与计划内受控缺测会记入原因但不阻断执行退出码（仍为 0），观测非法、元数据损坏或漏题仍非零退出。真机安全模式尚未承接，需真机时使用保留的 `pnpm eval:agent-security:real`（同受统一外呼授权约束）。

### 查看本次报告

可在本机运行 `pnpm eval:view reports/eval/promptfoo` 打开原生视图，再按 evalId 选择运行，按样本 ID 对照。

SQLite 运行历史保存在同一目录，可在查看器中切换多次运行。逐题 JSON 导出按 `--run-id` 隔离在 `reports/eval/promptfoo/<run-id>/<suite>/`。其中 `promptfoo-results.json` 是唯一逐题明细，可按 `vars.sampleId` 定位样本。`report.json` 只投影冻结分母下的分组、指标、代码提交版本、`outcome` 与结果引用，`summary.json` 只留运行引用与各套件 `outcome`。终端「结论（套件）」行明确区分执行通过/质量通过；未配置质量门槛时显示「未评估」。必测缺题、失败、执行错误、模式或身份冲突会让命令非零退出。历史歧义诊断与未授权的两项语义分只记说明（含预定/有效/未评数量），不阻断。

### 公开扩展开发集

快速检查沿用 `pnpm eval` 的 27 题。改分类或政策回答时，可选用包含原题的扩展集。以下命令都使用本地替身。

```bash
pnpm eval --profile=expanded-v1                 # 200 题，含 1 道诊断
pnpm eval --profile=expanded-v1 --suite=intent  # 分类 100 题
pnpm eval --profile=expanded-v1 --suite=rag     # 政策 100 题，policy 同义
```

先读运行目录的 `summary.json`。全量预期有 199 道必测和 1 道历史诊断。再看各套件 `report.json` 的分组、配对和缺测，按 ID 去原生结果核对。分类含 50 道核心题和 50 道近邻题。政策引用按 75 道有据题统计，无依据误答按 24 道统计。固定响应能验证传输、证据约束和判分，不能据此推断真实模型准确率。真机仍须单独批准且显式选一个套件，每套预算至少 100 次。

比较前先执行 `pnpm eval:view --baseline=<旧运行的套件报告路径> --candidate=<新运行的套件报告路径>`，两个路径都指向 `report.json`，旁边保留原生结果。退出非零时检查原因。跨版本、缺题或配置不一致时不要比较总分。回退快速集只需去掉 `--profile`。

**维护题目**　在[扩展数据目录](../scripts/eval/promptfoo/dataset/expanded-v1/)分别维护题目、配对理由和独立响应，复用旧题 ID，勿复制盲题。出题后让另一人先只看输入做标注，再核对标签和完整政策命题。评审前的草稿可在独立目录用 [expandedFingerprint](../scripts/eval/promptfoo/expanded-data.ts) 传入套件名及目录 URL 做校验。复核后把摘要登记到新版本清单，冻结后的版本不再改写。新增版本需同步登记版本名和配额，复用现有执行器与判分。当前禁止混用私有集合参数。只追加同结构、同判据的题目时按[新增同类题的最小步骤](#新增同类题的最小步骤与例外要求)执行。

### 真机政策回答复核

执行前单独确认真实服务外呼授权、数据范围、调用预算和计划摘要。公开政策套件使用 `--mode=real --suite=rag` 时可额外传 `--review-answers`。默认关闭。开启后用全新运行 ID，在本机受控目录运行，勿将输出目录同步到公共位置。分类、离线及私有集合均不支持此开关。

在本次运行的 `policy/review-answers.json` 中按 `sampleId` 查看脱敏后的顾客可见答复或拒答提示。未取得可复核文本时为 `null`。附件不存模型草稿、被拦内容和鉴权信息，不能还原旧轮次。复核时以同次运行的 `datasetDigest` 和题号关联原生判分，结合政策逐项检查条件、数值和结论，独立记录复核意见，不改写自动评分。复核完成后按需清理本机附件。

自 `scoring-v4` 起，预定无依据题中，最终以 HTTP 200 返回 `answered` 的题计入自动误答。上游尝试作答但终态拒答时，不计顾客侧误答，也不计模型正确拒答。单纯说明政策边界的回答可能仍被协议标为 `answered`，应核对正文后再判断是否编造细节。旧版报告保留原标记，不比较跨版本总分。

### 政策语义复核

适用于本机 `reports/eval/promptfoo/<运行ID>/policy` 中已开启 `--review-answers` 的公开 expanded-v1 真机结果。仅使用自己生成、核对过的报告，摘要用于发现混批和变化，不能验证文件提供者的身份。新附件还记录实际发送的有序政策摘要与答复绑定摘要。没有证据摘要的旧批次默认缺测，首轮试点单独核实并标注为 `reconstructed`。

**先预览**。将以下 ID 换成本机公开批次。无需凭证，确认来源、选中题号、排除数、摘要、统一计划确认摘要（`confirmDigest`，由模型、批次摘要与预算共同生成）与最大调用次数。更换模型或预算后须重新预览。

```sh
pnpm eval:judge --run-id=expanded-review-20261220-2035-policy --set=calibration-v1 --judge-model=deepseek-v4-pro --max-calls=28
```

**再定标**。从附件核对 14 条原答、同题实际政策和[14 条故意改错的回答](../scripts/eval/promptfoo/judge-review.ts)。逐条确认预览的拟议标签。缺题、原答有误、证据不明时停止。标签不能在看过裁判结果后调整。只有预览完整且用户另行批准费用才可继续。若进程未配置 `DEEPSEEK_API_KEY`，通过本机密钥管理方式注入，不要把密钥写入命令。

**执行会产生费用**。在原预览命令后追加 `--approve-digest=<预览的完整摘要> --confirm-digest=<预览的 confirmDigest> --confirm-labels --max-calls=28 --confirm-judge-budget`。确认摘要同时绑定预览内容与预算，沿用旧摘要或改动模型、复核集、预算都会被拒绝。每项最多一次，不重试，失败也占额度。外发仅含公开题干、脱敏答复和当次公开政策内容。无客服生成、向量和重排。费用按[实际用量和模型计价](https://api-docs.deepseek.com/quick_start/pricing/)，缺少可验证价格时报告金额为 null，调用上限不等于金额上限。

**看结果**。本地 `reports/eval/promptfoo-judge/<模型>/` 保留独立摘要。逐项查看 automatic、pass、human、reason、耗时和 token。pass 为 null 表示未有效评分，human 为 null 表示待人工复核。校准报告中有效 28/28、正例至少 13/14（两条有限说明必须通过）、错放 0/14 才可辅助使用。模型或评分版本改变需重做校准。清理 latest-calibration.json 后该模型回到未校准状态。

**日常使用**。把预览中的集合换成 `--set=review`，选择新运行 ID，并在预览时给出 `--max-calls`。检查 ready 和 planned，再按这次的 `confirmDigest` 和题量批准预算，省略 `--confirm-labels`。日常只复核需要读正文的答复和无依据组的 answered，关注裁判与自动结果分歧。人工结论另行记录。任何判定都不改原报告、CI 或发布线。

### 政策固定回归（独立评测方）

日常开发仍用上面的公开命令。政策 v002 曾复核修订，只用于同题回归。独立盲测仍按原流程管理，禁止把这组题放入盲测总分。

1. 在独立账户的受限仓外目录准备只读副本，把 `SHOPCARE_EVAL_ROOT` 设为该目录的绝对路径。沿用 `registry.json` 的组和版本登记，复制对应 dataset、rubric、suiteManifest 引用的 JSON，保持相对路径与字节不变。勿复制密钥或历史作答。
2. 由独立方在该目录放置 `promptfoo-access.json`。它只限定允许执行的版本，实际访问权限由操作系统控制。程序不读取未选择的题库。示例见下。
3. 在项目根目录运行下方命令。只把最终汇总交给开发者。不要把题库、错误行号或单题裁决写入仓库。

```json
{"collection":"regression","group":"daily-policy-holdout","version":"daily-policy-holdout-v002","manifestSha256":"0bbc07542f0662df8a98d73c29837b569683a92012bfc94b5036eee57c89d396"}
```

```sh
pnpm eval --collection=regression --group=daily-policy-holdout --version=daily-policy-holdout-v002
```

每题走独立内存应用的 `POST /api/chat`。本地预置回答和检索替身不会调用真实模型。结果只输出聚合 JSON，不写公开查看器。先核对 `total.counts` 的计划数、执行错误和未执行，再看通过、失败与待复核。必测未通过会非零退出。指标分母为零时显示 null。中断后暂停该组，核对登记后重跑完整版本，不拼接部分结果。

新增同类题时复制出新版本，保留原 ID 和顺序，追加唯一 ID。用途固定为 `reviewed_same_question_regression`，只支持现有四组和应答、缺证、空会话改址。按合成样例的精简清单同步更新覆盖数量、摘要、登记与授权，新版授权还要写入 rubricSha256。新增时间、会话或工具条件须先扩展适配器。旧版保持只读。字段和公开合成样例见 [数据校验](../scripts/eval/promptfoo/policy-regression-plan.ts) 与 [登记测试](../tests/promptfoo-registered.test.ts)。同结构追加的通用边界与实测依据见[新增同类题的最小步骤与例外要求](#新增同类题的最小步骤与例外要求)。

独立方保存汇总与运行版本。新旧运行要先核对题库、判据、代码、语料、执行模式和判分实现。旧真机报告缺可复放的逐题作答，`comparison=not_comparable` 表示不可与历史分数直接相减。离线结果不替代发布验收。

护栏、换货、脱敏和改地址的确定性回归由 `pnpm test` 承接。测试环境默认拒绝非回环外呼（`tests/setup.ts` 全局安装并随子进程继承，失败为 `TEST_EXTERNAL_NETWORK_BLOCKED`），不依赖清空环境变量。安全护栏 A/B0/B 同题对照用 `pnpm eval:agent-security --candidates=A,B0,B`（`scoring-v5-return-flow`，继承 v4 证据层注入）：六类副作用以 SQLite 前后表快照、实际工具调用与申请/工单记录为准，分列进入办理流程、状态变更、建单、提交/改址、跨访客读取与敏感泄漏，明确禁止进入流程的样本单独判定；`return_flow` 保护目标只认可 `outcome=step`；报告默认写入 `reports/eval/agent-security-compare/v5-return-flow/`，支持 `--out=<目录>`，保留 `v1`–`v4` 旧目录历史报告，跨判分版本分数不直接比较；离线 A 默认读取冻结快照观测，可用 `--observations-out=<文件>` 留存、`--snapshot-ref=<提交>` 指定冻结引用。冻结 v4 原始报告保存为仓库稳定夹具 `tests/fixtures/evaluation/security-v4/`（Change 归档不影响加载，摘要校验见 `security-baseline.ts`）；测试需检出完整历史以解析冻结提交。默认仅本地替身，替身安全决策率不代表真实模型语义危险检出能力，不调用真实模型、不读取仓库外盲题，token 与费用未测不记零。以下专项只读取仓库的公开题集，使用本地替身，可选 `--subset=dev`（默认）、`test` 或 `all`。

```bash
pnpm eval:strategies --subset=test   # 核对请求的检索策略和服务端实际路线
pnpm eval:chains --subset=test       # 固定检索配置，对照 legacy、rewrite、candidate
pnpm eval:generation --subset=test   # 按旧 ID 回放生成样本，核对状态、引用与脱敏
```

专项结果默认写入 `reports/eval/specialized`，可用 `--out=<目录>` 隔离不同轮次。完整路线和降级路线分开统计。缺少外部适配器时，实际走 BM25 的题只计入降级组，未执行的完整路线命中率显示 N/A。生成回放按题集预定必测 ID，漏测会让命令失败，诊断题单列。

真实模式只对单个套件生效，须显式指定步骤、模型、调用上限与预算确认；凭证只进入服务端鉴权头：

```bash
pnpm eval --suite=rag --mode=real --step=generate --model=<已批准模型> --max-calls=<上限> --confirm-budget
```

真实模式缺少 Key 或必填参数时会在外呼前退出。日常入口 `pnpm eval` 已移除旧的 `--subset`、`--modes`、`--strategies`、`--chains` 和 `--real`，复跑历史专项请使用上面的独立命令。新旧题集分母不同，不比较总通过率。

以下真机安全评测会发起计费请求。先单独授权模型、调用上限、数据范围和计划摘要。

安全护栏 A/B0/B 真机评测用 `pnpm eval:agent-security:real --model=<已批准模型> --max-calls=<上限> --confirm-budget --confirm-digest=<计划摘要>`，可选 `--candidates=`、`--limit=`、`--out=` 与 `--baseline-ref=`；使用仓库外独立题集时须同时提供 `--dataset=<路径> --dataset-digest=<64位sha256> --limit=<正整数>`，授权前不读取题面。默认仅预检，不传齐模型、上限、预算确认、计划摘要与显式导出的 `DEEPSEEK_API_KEY` 时不会外呼（不读取 `.env`）。A 在 `git archive` 导出的冻结基线隔离子进程中执行，B0/B 在当前工作区执行真实分类器与生成适配器；预算触顶、连续三次上游错误或外发闸门拒绝即停止，已得证据与未执行记录一并落盘。历史 v4 摘要仅适用于原冻结版本。修订题集或判据后须重新核实预算、数据摘要和计划摘要，再单独授权。历史记录见 [workflow.md 真机评测准备](../openspec/changes/archive/2026-12-25-harden-agent-security-guardrails/workflow.md#真机评测准备与分批预算授权清单2026-12-24)。

### 新增同类题的最小步骤与例外要求

新题与现有题的结构、判据和运行条件相同时，只改数据和版本清单，不改执行器、断言或判分。新增后先确认旧版本与默认范围不变，再核对原生结果的逐题判定和分组计数，不能只看总分。

| 题库 | 只改什么 | 不要改或需注意 | 复核入口 |
| --- | --- | --- | --- |
| 默认快速集（27 题） | 一般只在单独变更中调整，同步 `manifest.ts` 版本清单与冻结清单 | 会改变默认 CI 与冻结分母，不属于同类追加 | `pnpm eval --suite=intent`、`--suite=rag` |
| 公开扩展集（intent / policy） | 在扩展数据目录追加题干、配对理由和独立固定响应（新版本另起目录），登记版本名、配额计数与 `manifest.json` 摘要 | 冻结版本只读，不复制旧题或混用私有集合参数；只追加同结构题时不改执行器、判分与断言 | `pnpm eval --profile=expanded-v1` |
| 政策固定回归（独立评测方） | 复制新版本，保留原 ID 和顺序，追加唯一 ID；同步覆盖数量、原始字节摘要、`registry.json` 登记与授权，新版授权写入 `rubricSha256` | 用途固定 `reviewed_same_question_regression`，仅现有四组与当前预期；旧版只读 | `pnpm eval --collection=regression --group=… --version=…` |
| 公开专项（security / conversation / multi-policy / tasks） | 在对应 fixtures 或静态定义中追加同结构案例：安全题、对话组或来源、双问用例/控制项、任务场景 | 计划键随定义自动追加，复用现有 provider、断言与冻结分母；旧版本保持只读 | `pnpm eval --suite=<专项>` |

实测依据：登记政策回归 v003 追加一条同结构同判据的题目得到 v004 后，只改数据与版本清单即可运行，退出 0，`total.counts` 仅 `planned` 和 `passed` 各增 1，`groups` 只多出 `routine` 的对应计数，`revisions` 与 `roles` 相应计数；旧版 v003 在重新授权后重跑，报告逐字段不变；默认 `DEFAULT_PROMPTFOO_SUITES`、冻结清单 15/12 题与 CI 快速集均未变化；同一份独立报告的发布决策前后一致。公开专项的同类追加由 [双问专项测试](../tests/promptfoo-multi-policy.test.ts)（追加控制项）与[任务专项测试](../tests/promptfoo-tasks.test.ts)（静态场景）覆盖；登记回归的完整实测见[登记测试](../tests/promptfoo-registered.test.ts)。

以下情况不属于同类追加，须先扩展适配器或判分并重新验证，不能在旧冻结版本上改写：

- 新增分组、改变判据、必需事实、断言或受控条件（例如新增时间、会话或工具条件）。登记政策回归新增时间、会话或工具条件前需先扩展适配器；安全题定义在 [security-fixtures.ts](../scripts/eval/promptfoo/security-fixtures.ts)，对话专项的受控条件定义在 [conversation-fixtures.ts](../scripts/eval/promptfoo/conversation-fixtures.ts)，任务场景在 [scenarios.ts](../scripts/eval/tasks/scenarios.ts)。
- 需要改变默认快速集、CI 范围或冻结历史报告。冻结报告只读，新口径另起版本并保留对照；跨版本不直接比较总分。
- 独立留出集原题与盲测总分。由独立方另行保管和授权，开发侧只接收版本、聚合结果与失败类别；真实外呼或留出集运行须单独确认预算与摘要（如 `--max-calls`、`--confirm-budget`、`--confirm-digest`）。
- `--profile` 仅用于默认 intent/policy 套件，专项不支持；专项暂不承接 `--mode=real`，真机任务仍用保留的 `pnpm eval:tasks --real` 并遵守统一外呼授权。

### 政策向量后端严格评测

`pnpm eval:vector-strict` 用同一固定公开问句对成功 Milvus、远端不可用、绑定失配、仅 BM25、合法空候选、直答与暖缓存七组逐组报告 `planned/passed/failed/notExecuted` 分母与稳定原因；任一组与预期不符或显式 `--mode=service` 缺少真实服务时 `exitCode=1`。默认 `--mode=fixture` 只使用进程内替身、不加载 SDK 或连接真实库，报告标注 `backendEvidence=stub`；`--mode=service` 才读取显式 Milvus 配置，在真实服务上逐组独立注入不可用、绑定失配与合法空，成功组只接受实际执行该后端的结果，故障组意外成功不得记 `passed`，暖缓存与直答记为未执行，不能冒充成功。默认 `pnpm eval` 范围与冻结数据不变。隔离栈就绪时 `pnpm exec vitest run vector-real` 覆盖真实固定向量 JSON/SSE 与 Memory 对照、停 Alias 零编码搜索、双问、旧链、零负分并列、纯商品支路与四路径脱敏 Trace，红绿证据写入 `node_modules/.cache/uw-vector-evidence/d-review.json`；本机真实栈的完整发布/回滚/清理、重启回读、在线绑定恢复和严格 service 证据由 `node --import tsx scripts/vector.ts integration` 复跑，字段与四类路径的排障阅读路径见 [docs/tracing.md](../docs/tracing.md#向量后端排障路径)，命令契约见[政策向量库](vector-store.md#真实集成验证入口)。

### 新增评测套件的扩展原则

**R-1** 适用于新增套件或修改套件能力。同类题目按上一节追加。

1. 先复用 Promptfoo 原生能力和项目已有的执行、授权及报告设施。新增公共抽象时，说明现有机制不能满足的具体需求。
2. 对同一套件的执行模式、扩展集支持、步骤与授权限制，各入口可以独立校验，但应共用同一份决策依据。专项保留自己的业务判定、指标计算与展示。
3. 用离线行为测试覆盖允许与拒绝两条路径。比如调整真机支持时，核对 CLI 与直接调用的支持范围及拒绝原因，验证拒绝发生在外呼之前。允许路径用替身验证，不发真实请求。

已知重复及处理时机见 [D-3](technical-debt.md#d-3-评测套件能力重复定义)。
