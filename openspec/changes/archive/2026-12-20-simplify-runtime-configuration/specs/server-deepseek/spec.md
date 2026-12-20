# Spec Delta

## MODIFIED Requirements

### Requirement: 部署者控制模型模式及凭证

系统 SHALL 默认使用服务端配置凭证的简化版 C。真实模式缺少 Key 时 MUST 在启动期报错，不得静默退回无 Key 预置模式。部署入口的预置模式 MUST 由部署者显式指定，仅用于本地排障或隔离验证。仅本地 pnpm dev 在未指定模式时 SHALL 按有效来源合并后的非空 Key 选择真实模式，缺失或空白时选择预置模式。部署者 Key MUST 仅用于服务端直达 DeepSeek 官方 HTTPS API 的鉴权，浏览器、对外响应、日志和构建产物 MUST 排除该 Key。

#### Scenario: 公开演示默认使用简化版 C

- **WHEN** 实例以默认配置启动且服务端已配置 Key，访客打开页面问「我收到货14天后还能退货嘛？」
- **THEN** 页面经同源问答接口显示校验通过的政策正文和出处
- **AND** 本轮标明生成或已审核问法直答，服务端不接收访客提供的 Key

#### Scenario: 默认部署缺少服务端 Key

- **WHEN** 实例以默认配置启动但 Key 缺失或只包含空白
- **THEN** 服务端报告 `DEEPSEEK_API_KEY` 并停止启动
- **AND** 访客打开页面时不会看到静默的预置答复

#### Scenario: 迁移后浏览器清理旧 Key

- **WHEN** 曾使用旧版的浏览器加载新版页面，且同源存储仍有旧版 DeepSeek Key
- **THEN** 页面删除旧存储项，并通过一个同源问答接口提交问题
- **AND** 页面没有 Key 输入、保存或启用凭证入口

#### Scenario: 开发入口无密钥体验
- **WHEN** 本地 pnpm dev 未指定模式且没有非空 Key
- **THEN** 允许预置体验，部署入口在相同条件下仍报告缺少 DEEPSEEK_API_KEY 并退出

#### Scenario: 开发入口只填写一个密钥
- **WHEN** 本地 .env 只有非空 DEEPSEEK_API_KEY 且进程未覆盖
- **THEN** 开发入口启用简化版 C，鉴权失败时向依赖模型的请求返回可重试失败，不切换预置回答
