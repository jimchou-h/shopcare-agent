# 浏览器对照与实测

2026-12-27，Windows、Node 24.9.0、Playwright 1.66.0、headless Chrome，桌面 1280×800、窄屏 390×844。父版 `6af737cd16f881153e2a8cb82446b305bda20a39`，候选为主控冻结的 r4 `594b0815b9b1`；候选隔离快照与当时工作树的 `src/`、`scripts/`、`content/` 逐文件 SHA-256 相同。两版各用新建合成 SQLite、回环服务。候选固定分类替身只把商品咨询判为 `product_qa`，生成替身不调用模型；查单和退货通过真实回环 MCP。非回环 Node 网络守卫启用，追踪、Redis 和 Milvus 显式关闭，不使用真实模型密钥。浏览器为设备视口模拟，不是真机。

- 父版两视口：领取示例订单，窄屏先展开服务台导航；点查询示例订单，将预填内容发送。均显示本人双肩包及已签收。日志 `reports/commerce-parent-browser.log`，截图 `reports/commerce-parent-1280.png`、`reports/commerce-parent-390.png`。
- 候选两视口：同样领取、查询默认订单；询问 L1 规格，点击「查看我买过的这款」，显示近期和 14 天前两条记录。选历史行退货，显示超过 7 天期限；选近期行，选择无理由、商品完好，摘要显示对应订单和 L1 第 1 项，明确点击确认后得到同一明细的退货回执。两个独立浏览器上下文中，第二访客查询第一访客订单显示未找到，读取其回执返回 404。退货进行中询问 L1 Pro，旧购买卡按钮在两个视口均禁用；点击页面「继续退货」仍显示原近期 L1 明细和原因步骤。确认后刷新页面，再点击「继续退货」，页面显示与提交时相同编号及明细的回执；同时用浏览器同源请求按申请编号回读，返回 200 且明细一致。证据 `reports/commerce-candidate-r4-browser.log` 与 `reports/commerce-candidate-{1280,390}-{purchases,historical,switch-resume,summary,receipt,resume-after-refresh}.png`；这些忽略目录中的本机文件只含合成数据。
- 人工查看窄屏购买卡和桌面摘要截图，按钮及两条记录可辨。完整横向溢出、伪造旧动作的服务端拒绝、同页并发等仍依对应组件、接口与独立验收验证；本记录不替代两轮独立验收。

运行入口为 [browser-check.cjs](browser-check.cjs) 与 [固定分类装配](browser-stub.ts)，父版启动准备见 [browser-server.ps1](browser-server.ps1)。候选快照放在忽略的 `reports/commerce-browser-candidate-snapshot`，须在候选稳定时从工作树复制 `src`、`scripts`、`content` 和根配置并逐文件核对，再运行 `node openspec/changes/archive/2026-12-28-expand-commerce-domain/records/browser-check.cjs candidate`；父版用参数 `parent`。脚本使用新临时数据库并结束自己的进程；截图与 r4 日志为同一次运行。固定替身仅验证业务交互，不能证明真实模型识别效果。

## 启动过程例外

最初候选 dev 启动读取到本机配置中的 Langfuse 与 Milvus 设置，Langfuse 连通性检查失败、Milvus 回环连接被拒；Node 非回环网络守卫当时已启用，立即停止该进程。之后明确覆盖相关配置并以隔离快照和上述替身取证。早先 CUA 窗口控制调用中断及候选 watch 重启期间的观察均未计入结果。

## 本机无付费人工体验

人工体验时发现原装配把「我收到货以后几天内还能申请换货？」分到商品咨询，要求补充型号。已将该问加入两视口回归。修订后的离线替身复用项目 FAQ 检索与商品目录，只有唯一匹配且入选本轮候选的公开条款才能生成政策答复。无法判定时请求澄清。此调整仅覆盖体验脚本，不改变正式分类与检索，也不代表真实模型效果。启动器关闭追踪、Redis 和外部向量库，启用 Node 非回环网络守卫。订单工具走本机 MCP，默认新建临时合成 SQLite。

在仓库根目录、Node 24 和现有依赖就绪时执行：

```powershell
node openspec/changes/archive/2026-12-28-expand-commerce-domain/records/browser-experience.cjs
```

启动器先逐文件核对忽略目录 `reports/commerce-browser-candidate-snapshot` 与工作树 `src/`、`scripts/`、`content/` 相同，不同或缺失时停止；r4 的隔离副本已在本机准备。若需要重建，在仓库根目录选择不存在的新目录，按上述三目录及 `package.json`、`pnpm-lock.yaml`、`tsconfig.base.json`、`tsconfig.json`、`tsconfig.server.json`、`tsconfig.scripts.json`、`vite.config.ts` 复制到该目录，核对后将其放到启动器指定的快照路径。启动器不会覆盖已有快照。等待 `本地订单工具就绪`、`synthetic stub API ready` 和 Vite 提示，再访问 <http://127.0.0.1:43103/>。实际启动测试三项均已就绪，Ctrl+C 可停止本次启动的进程。

页面选择「领取示例订单」；窄屏先打开左上角服务台导航。输入「L1 蓝牙耳机的规格是什么？」并发送，在商品回复点击「查看我买过的这款」。对历史行点「办理退货」可见超期，对近期行办理退货、选无理由及商品完好后核对摘要并确认，可见合成回执；刷新后点「继续退货」可回读。过程中可咨询 L1 Pro 再继续原办理，核对旧卡已禁用且原明细未更换。结束后在启动终端按 Ctrl+C。

## 2026-12-28 卡片复验

本机 `reports/commerce-accept-1228/browser.log` 与同目录截图，Chrome 1280×800、390×844。快照与工作树 src、scripts、content 的 352 个文件一致。查单和购买卡共用列表样式，复验按购买行元数据定位两条记录。两个视口均完成通用换货期限问答、购买查询、历史超期、近期办理、切换咨询后旧卡禁用、恢复原明细、核对并提交、刷新回读原编号。本人回执 200，另一个访客查单未找到、回执 404。分类与生成使用隔离替身，只证明页面和确定性流程。旧确认重放、同单第二行沿用接口及组件测试。
