import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { buildApp } from './app.js';
import { ConfigError, loadDeploymentConfig, loadLocalEnv, type ServerConfig } from './config.js';
import { injectCspNonce } from './http/csp.js';

// 本地启动优先读取仓库根目录的 .env；容器或显式环境变量仍然优先。
loadLocalEnv(fileURLToPath(new URL('../../.env', import.meta.url)));

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '0.0.0.0';
// 构建产物由 Vite 输出到 dist/web，生产环境由 Fastify 同源提供，
// 避免前后端跨域并确保页面和 API 使用同一个访问地址。
const webRoot = fileURLToPath(new URL('../web', import.meta.url));
const indexHtmlPath = join(webRoot, 'index.html');

let config: ServerConfig;
try {
  // 公开部署缺省就是简化版 C；缺 Key 时直接报错，不退回预置答复。
  config = loadDeploymentConfig();
  // 生产入口必须显式指向工具服务并提供两把独立密钥，禁止静默退化成本地直读。
  if (
    !config.orderMcpUrl ||
    !config.mcpInternalToken ||
    !config.delegationSecret ||
    config.mcpInternalToken === config.delegationSecret
  ) {
    throw new ConfigError(
      '缺少 ORDER_MCP_URL、MCP_INTERNAL_TOKEN 或 MCP_DELEGATION_SECRET，或两把密钥相同。'
    );
  }
} catch (error) {
  // 启动期只报告缺失的变量名，不打印 Key 或完整环境变量。
  console.error(error instanceof ConfigError ? error.message : '服务配置错误。');
  process.exit(1);
}

// 把配置交给 buildApp 组装完整应用：装中间件、限流和会话/问答/换货路由。
let app: ReturnType<typeof buildApp>;
try {
  app = buildApp({ config, production: true });
} catch (error) {
  console.error(error instanceof ConfigError ? error.message : '服务启动检查失败。');
  process.exit(1);
}

await app.register(fastifyStatic, {
  root: webRoot,
  // 页面由下面的路由按请求注入 CSP nonce，静态插件只负责其余资源。
  index: false
});

// 直接访问 /index.html 时也注入 nonce，避免绕过页面路由导致样式被 CSP 拦截。
async function sendIndexHtml(request: FastifyRequest, reply: FastifyReply) {
  const html = await readFile(indexHtmlPath, 'utf8');
  // injectCspNonce 把本次请求的 nonce 写进页面 head，让 antd 运行时样式通过 CSP。
  return reply.type('text/html; charset=utf-8').send(injectCspNonce(html, request.cspNonce));
}

app.get('/', sendIndexHtml);
app.get('/index.html', sendIndexHtml);
app.get('/agent', sendIndexHtml);

try {
  await app.listen({ port, host });
} catch (error) {
  app.log.error(error);
  process.exit(1);
}

// 收到终止信号时正常关闭：onClose 会刷新追踪导出队列并释放数据库连接，
// 避免容器重建时丢掉最后一批轨迹。
let closing = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    if (closing) {
      return;
    }
    closing = true;
    void app.close().finally(() => process.exit(0));
  });
}
