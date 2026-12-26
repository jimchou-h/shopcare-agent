# 票 B · 离线全量发布、回滚和受控清理

## 任务与 AC

- **AC-B1（vector:sync/status）**：实现同一命名和权限契约的 `vector:sync/status`。以两个已验固定向量制品从空库发布 V1 再发布 V2，读回全量 ID、Float32 存储口径、Schema、发布身份、实际索引与读侧搜索，验证 FLAT 与显式 HNSW 功能，重复发布不生成不必要的新版本。对半写、等量错 ID、异版或同版正文/访问/有效期/映射（含仅受限变化）、编码/维度/参数不符、试搜失败逐一断言拒绝或降级且原 Alias 不变。检查对外存储实际字段无受限条款、原文、私人数据，固定制品同步的真实 Embedding 调用为零。验证 `policy-vector-build.test.ts`、`policy-vector-deploy.test.ts` 与真实固定向量集成，维护操作指南。
- **AC-B2（Alias 未决意图与迟到写保护）**：用实服务和可控屏障分别让旧 `alterAlias` 未发送、发送后超时未提交、提交后响应丢失和超时后才提交。未发出可证明时安全解锁；已发出而终态未知时跨 CLI 重启查看待核实状态，即使读到旧 Alias 也必须拒绝随后 `sync/rollback/prune`。阻断后放行迟到更新，核对没有后续更新 RPC、没有删原版和待切目标、旧作业无法抢写。验证确定成功可结算，以及无法确定时经停写、旧服务进程确实退出、保留数据卷重启、核实实际 Alias 后人工恢复。按操作 ID 与证据记录实际 Alias、读写 RPC 次数、集合状态与持久意图；管理状态破坏、无法证明终态或存在第二管理写入时保持保护与阻断。
- **AC-B3（vector:rollback/prune）**：实现 `vector:rollback/prune`。V1、V2 与另一个不兼容/未验版本并存时，兼容 V1 完成加载与只读核验后可回退且无需编码；不兼容或未验物理集合无法回滚。启用两个应用实例错峰旧绑定、在途查询与 Alias 来回切换，默认 `prune` 预览零删除；显式应用过时清单、存在未决、仍在保护窗口、非本项目命名空间或读取失败时拒删。窗口结束后只删已批准的确切旧集合，实际读回当前、两个兼容保留版本、已保护历史和对照集合；同步验证普通 `down` 保留数据。回滚与危险命令观察入口为实际本地 CLI。

## 依赖

- 票 A 的独立本机 Compose、命名/版本契约、在线只读身份与配置解析。
- 实际父版旧行为基线与固定已校验离线向量制品（至少两版同语料可切换、一版不同语料含访问/有效期/映射变化、等量错 ID 候选与未发布半成品）。
- 本机持久锁与发布记录目录、本地管理身份；不承担生产写入或真实 Embedding 调用。

## 验法

- 定向测试：`policy-vector-build.test.ts`、`policy-vector-deploy.test.ts`；真实固定向量集成与 CLI 实跑。
- 故障屏障与跨进程/重启复核：未决持久意图、迟到 Alias 写入、读写 RPC 计数、集合与 Alias 最终状态回读。
- 两实例错峰探测与在途窗口的清理保护用例，逐项关联 AC-B1 至 AC-B3 证据。

## 映射

- Change：`openspec/changes/archive/2026-12-26-add-vector-store`；`tasks.md` §2（2.1、2.2、2.3）；`workflow.md` 拟票 B。
- Spec：`specs/policy-vector-store/spec.md`（全量校验通过后发布独立政策向量版本；维护操作可安全重试回滚并明确批准清理）。
- 设计：`design.md#2-严格版本身份与全量离线发布`、`design.md#3-有期限的只读绑定`。
- 产品边界：`openspec/product-scope.md#按影响选择验证范围`；`docs/operations.md`；`docs/agents/issue-tracker.md`。
