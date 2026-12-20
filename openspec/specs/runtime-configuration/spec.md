# runtime-configuration Specification

## Purpose

让首次体验、带凭证开发、受限部署和离线评测各自具有可预测的配置来源，操作者可以确认实际选择的模式及降级原因，无需查看敏感配置值。

## Requirements

### Requirement: 开发启动遵循明确优先级
系统 SHALL 按进程环境、项目根 .env、入口默认值逐字段解析。显式模式优先于开发自动选择，错误配置 MUST 在接收请求前失败。

#### Scenario: 已有真实配置临时关闭模型
- **WHEN** .env 使用原模板的 deepseek、simplified、rrf-rerank 和两把供应商 Key，进程指定 CHAT_MODE=preset
- **THEN** 开发入口选用 legacy、rule、关闭重排，政策提问不向任何模型供应商发请求，原文件不变

#### Scenario: 同源矛盾与非法输入
- **WHEN** 同一优先级显式指定 preset 与 simplified，或显式模式为未知值
- **THEN** 启动失败并指出相关变量和修复方式，无残留监听进程、无密钥回显

#### Scenario: 空值遮蔽
- **WHEN** 进程将 DEEPSEEK_API_KEY 设为空白而 .env 有 Key
- **THEN** 不回读低优先级密钥，未指定模式时使用预置，显式 deepseek 时启动失败

### Requirement: 分离部署、开发与评测配置
系统 SHALL 提供独立的最小开发示例和生产配置示例。开发自动选择 MUST 不影响部署、工具服务、固定替身与离线评测。

#### Scenario: 模板复制和增量配置
- **WHEN** 在空目录配置环境中复制本地示例，先留空，再仅填 DeepSeek Key 并重启
- **THEN** 分别进入预置和真实模式，后者缺少 SiliconFlow 时仍能使用 BM25，未配置 Redis 时关闭缓存，未显式启用 Langfuse 时不导出

#### Scenario: 部署边界不变
- **WHEN** 受限 Compose 应用或 pnpm start 缺失必需凭证，或受限部署使用不合规的工具密钥
- **THEN** 拒绝就绪，不继承开发密钥或自动改用预置模式

#### Scenario: 宿主存在凭证
- **WHEN** 在存在本地模型、缓存和追踪配置的环境运行默认离线评测
- **THEN** 仍使用固定样例与替身，对供应商、外部缓存和追踪服务的出站调用为零，结果口径不变

### Requirement: 启动诊断仅显示可证实的状态
系统 SHALL 在启动时提供脱敏摘要，区分配置、实际就绪和运行时降级。MUST 避免主动调用付费服务探测可用性。

#### Scenario: 自动选择真实模式
- **WHEN** 开发脚本将使用已有非空 Key
- **THEN** 接受首个请求前可见真实模式、可能计费和强制 preset 的方式，启动不调用模型

#### Scenario: 依赖尚未探活
- **WHEN** 配置了不可达的缓存或工具端点，或缺少向量索引
- **THEN** 未证实可用的服务不显示已连接，已知降级须标明实际回退或待请求确认，失败日志和摘要均不含凭证、连接串、用户正文或环境对象
