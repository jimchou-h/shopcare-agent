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
import { applyFilingFooter, renderFilingFooter } from './http/site-filing.js';
import { prepareLocalEmbeddingDeployment } from './local-embedding-deployment.js';

// 构建产物由 Vite 输出到 dist/web，生产环境由 Fastify 同源提供，
// 避免前后端跨域并确保页面和 API 使用同一个访问地址。
const webRoot = fileURLToPath(new URL('../web', import.meta.url));
const indexHtmlPath = join(webRoot, 'index.html');

async function main(): Promise<void> {
  const envPath = fileURLToPath(new URL('../../.env', import.meta.url));
  const managedDev = import.meta.url.endsWith('/index.ts') && process.argv.includes('--managed-dev');
  const checkLocalDeployment = process.argv.includes('--check-local-embedding-deployment');
  const strictLocalDeployment = checkLocalDeployment || process.argv.includes('--local-embedding-deployment');
  if (!managedDev && !strictLocalDeployment) loadLocalEnv(envPath);
  const env = managedDev ? resolveDevelopmentEnvironment(envPath) : process.env;
  const config = loadDeploymentConfig(env);
  const prepared = strictLocalDeployment ? await prepareLocalEmbeddingDeployment(config, env) : {};
  if (checkLocalDeployment) {
    console.log('local_embedding_deployment_ready');
    return;
  }
  const footer = renderFilingFooter(env.ICP_FILING_NUMBER);
  if (managedDev) config.databasePath = env.DATABASE_PATH?.trim() || undefined;
  const port = Number(env.PORT ?? 3000);
  const host = env.HOST ?? '0.0.0.0';

  // 生产默认启用语义安全 B。情绪 A/B 由应用装配读取部署配置；安全 B0 同时关闭情绪。
  const app = buildApp({
    config,
    ...prepared,
    production: true,
    logStartup: true,
    semanticSafetyEnabled: true
  });
  await app.register(fastifyStatic, {
    root: webRoot,
    // 页面由下面的路由按请求注入 CSP nonce，静态插件只负责其余资源。
    index: false
  });

  // 页脚在 React 挂载点之外，首屏 HTML 即可查到。每次请求仍独立注入 CSP nonce。
  async function sendIndexHtml(request: FastifyRequest, reply: FastifyReply) {
    const html = await readFile(indexHtmlPath, 'utf8');
    const page = applyFilingFooter(html, footer);
    return reply.type('text/html; charset=utf-8').send(injectCspNonce(page, request.cspNonce));
  }

  app.get('/', sendIndexHtml);
  app.get('/index.html', sendIndexHtml);
  app.get('/agent', sendIndexHtml);

  await app.listen({ port, host });
  if (managedDev) console.log('本地 API 就绪');

  // onClose 刷新追踪队列并释放数据库连接。处理函数在循环外声明，避免闭包捕获循环期的可变状态。
  let closing = false;
  const handleSignal = () => {
    if (closing) return;
    closing = true;
    app.close().finally(() => process.exit(0));
  };
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, handleSignal);
  }
}

main().catch((error: unknown) => {
  const message = error instanceof ConfigError ? error.message : '请检查 PORT、监听地址和本地数据库。';
  console.error(`服务启动失败：${message}`);
  process.exit(1);
});
