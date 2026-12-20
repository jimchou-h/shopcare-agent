import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { buildApp } from './app.js';
import {
  ConfigError,
  loadDeploymentConfig,
  loadLocalEnv,
  resolveDevelopmentEnvironment
} from './config.js';
import { injectCspNonce } from './http/csp.js';

// 构建产物由 Vite 输出到 dist/web，生产环境由 Fastify 同源提供，
// 避免前后端跨域并确保页面和 API 使用同一个访问地址。
const webRoot = fileURLToPath(new URL('../web', import.meta.url));
const indexHtmlPath = join(webRoot, 'index.html');

// 直接访问 /index.html 时也注入 nonce，避免绕过页面路由导致样式被 CSP 拦截。
async function sendIndexHtml(request: FastifyRequest, reply: FastifyReply) {
  const html = await readFile(indexHtmlPath, 'utf8');
  // injectCspNonce 把本次请求的 nonce 写进页面 head，让 antd 运行时样式通过 CSP。
  return reply.type('text/html; charset=utf-8').send(injectCspNonce(html, request.cspNonce));
}

async function main(): Promise<void> {
  const envPath = fileURLToPath(new URL('../../.env', import.meta.url));
  const managedDev = import.meta.url.endsWith('/index.ts') && process.argv.includes('--managed-dev');
  if (!managedDev) loadLocalEnv(envPath);
  const env = managedDev ? resolveDevelopmentEnvironment(envPath) : process.env;
  const config = loadDeploymentConfig(env);
  if (managedDev) config.databasePath = env.DATABASE_PATH?.trim() || undefined;
  const port = Number(env.PORT ?? 3000);
  const host = env.HOST ?? '0.0.0.0';

  const app = buildApp({ config, production: true, logStartup: true });
  await app.register(fastifyStatic, {
    root: webRoot,
    // 页面由下面的路由按请求注入 CSP nonce，静态插件只负责其余资源。
    index: false
  });

  app.get('/', sendIndexHtml);
  app.get('/index.html', sendIndexHtml);
  app.get('/agent', sendIndexHtml);

  await app.listen({ port, host });
  if (managedDev) console.log('本地 API 就绪');

  // onClose 刷新追踪队列并释放数据库连接。
  let closing = false;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      if (closing) return;
      closing = true;
      void app.close().finally(() => process.exit(0));
    });
  }
}

void main().catch((error: unknown) => {
  const message = error instanceof ConfigError ? error.message : '请检查 PORT、监听地址和本地数据库。';
  console.error(`服务启动失败：${message}`);
  process.exit(1);
});
