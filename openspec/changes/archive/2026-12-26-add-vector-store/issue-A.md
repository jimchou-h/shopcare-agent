# 票 A · 独立本机环境、配置和只读接口

## 任务与 AC

- **AC-A1（可选后端装配与轻量 VectorStore）**：在实际父版留证后实现可选后端装配和轻量 `VectorStore`；候选用对应输入核对 Memory 未配置制品、有效制品、损坏或失配制品、仅 BM25/规则、直答和暖缓存路径的候选、实际编码次数与最终引用。无 Milvus 环境及宿主存在管理凭证两种条件下，开发、受限部署、默认离线评测均不动态加载 SDK、不连接或继承管理身份。显式非法后端、地址、缺字段、非法 HNSW/超时、与 Memory 文件并存的配置在监听前失败；合法配置连不上远端走 BM25。验证 `config.test.ts`、`runtime-configuration.test.ts`、`policy-vector-runtime.test.ts`、`policy-vector-deploy.test.ts` 和隔离应用启动。
- **AC-A2（本机 Compose、Node 24 SDK 与真实权限拒绝）**：依 `design.md#5-官方版本证据与规划候选` 核对 Release 附件、固定映像与锁文件；Node 24 导入 SDK，隔离 Compose 固定向量写入、建索引、搜索，结束重启后回读同结果；确认组件隔离、无默认口令、环回端口、卷及可选 Attu profile。真实 Milvus 下用有权限的应用身份做 Alias 描述、状态读取与搜索，成对尝试写入、Load/Release、切 Alias、删集合、授权与跨库读，核对真实拒绝及库/集合/角色最终状态。验收 `pnpm vector:up/down/init/doctor` 与 Node 24 gRPC 连接，同步运行配置、Compose 与命令文档；默认不启用 Attu 的栈须独立通过，启用时核对本机可达、只读或同库查询与默认不启动。

## 依赖

- 方案确认与实际父版 `2c40861` 旧行为基线留证（路线、语料、替身、配置）。
- 隔离本地验证许可与本机 Compose/镜像拉取授权；仅本机环回，不涉及生产与付费服务。
- 共享命名、版本契约和安全发布标识先于 B/C/D 固定。

## 验法

- 定向测试与启动验证：`config.test.ts`、`runtime-configuration.test.ts`、`policy-vector-runtime.test.ts`、`policy-vector-deploy.test.ts`、隔离应用启动；无 Milvus 与宿主存在管理凭证分别对照。
- 真实本机集成：Node 24 加载 SDK、固定映像烟测、重启回读、RBAC 正反成对断言、CLI `vector:up/down/init/doctor` 与文档同步核对。
- 证据记录实际调用数、候选、入模、引用、权限拒绝与最终状态。

## 映射

- Change：`openspec/changes/archive/2026-12-26-add-vector-store`；`tasks.md` §1（1.1、1.2）；`workflow.md` 拟票 A。
- Spec：`specs/runtime-configuration/spec.md`（默认无外部依赖、显式配置先校验）、`specs/policy-vector-store/spec.md`（只读与管理分离、本机服务可查并保留数据、在线身份不能改变 Milvus 状态）。
- 设计：`design.md#3-有期限的只读绑定`、`design.md#4-本机构件与运行配置`、`design.md#5-官方版本证据与规划候选`。
- 产品边界：`openspec/product-scope.md#按影响选择验证范围`；ADR 0001、0002；`docs/agents/issue-tracker.md`、`docs/agents/triage-labels.md`。
