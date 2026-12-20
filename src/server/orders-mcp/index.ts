import { resolve } from 'node:path';
import {
  DEFAULT_DATABASE_PATH,
  ConfigError,
  loadConfig,
  validateDemoMcpSecrets,
  loadLocalEnv
} from '../config.js';
import { createTracing } from '../tracing/index.js';
import { buildOrdersMcpApp } from './server.js';

/**
 * 独立订单工具进程入口。
 *
 * 容器内只读查单所需的 SQLite 与聊天服务指向同一路径；这里完成库初始化、
 * 追踪装配和内网监听，Web 会话与 Cookie 始终留在聊天服务。
 */
async function main(): Promise<void> {
  // 一键开发入口只传订单工具需要的配置，工具不能再读取 API 的凭证文件。
  const managedDev = import.meta.url.endsWith('/index.ts') && process.argv.includes('--managed-dev');
  if (!managedDev) loadLocalEnv(resolve(process.cwd(), '.env'));
  const config = loadConfig(process.env);
  const internalToken = process.env.MCP_INTERNAL_TOKEN?.trim();
  const delegationSecret = process.env.MCP_DELEGATION_SECRET?.trim();
  if (!internalToken || !delegationSecret || internalToken === delegationSecret) {
    throw new ConfigError(
      '订单工具服务缺少 MCP_INTERNAL_TOKEN 或 MCP_DELEGATION_SECRET，或两把密钥相同。'
    );
  }

  if (config.demoAccess === 'restricted' || config.demoAccess === 'public') {
    validateDemoMcpSecrets(internalToken, delegationSecret);
  }

  const tracing = createTracing({
    mode: config.traceMode ?? 'off',
    ...(config.serviceVersion ? { serviceVersion: config.serviceVersion } : {}),
    ...(config.deploymentEnvironment
      ? { deploymentEnvironment: config.deploymentEnvironment }
      : {}),
    ...(config.traceMode === 'langfuse'
      ? {
          langfuse: {
            publicKey: config.langfusePublicKey,
            secretKey: config.langfuseSecretKey,
            ...(config.langfuseBaseUrl ? { baseUrl: config.langfuseBaseUrl } : {})
          }
        }
      : {})
  });

  const app = buildOrdersMcpApp({
    databasePath: config.databasePath ?? process.env.DATABASE_PATH ?? DEFAULT_DATABASE_PATH,
    internalToken,
    delegationSecret,
    tracer: tracing.tracer
  });
  const host = process.env.HOST?.trim() || '127.0.0.1';
  const rawPort = Number(process.env.MCP_PORT?.trim() || 3100);
  if (!Number.isSafeInteger(rawPort) || rawPort < 1 || rawPort > 65535) {
    throw new ConfigError('MCP_PORT 只接受 1 到 65535 之间的整数。');
  }

  const shutdown = async () => {
    await tracing.shutdown();
    await app.close();
    process.exit(0);
  };
  process.once('SIGTERM', () => void shutdown());
  process.once('SIGINT', () => void shutdown());

  await app.listen({ host, port: rawPort });
  if (managedDev) console.log('本地订单工具就绪');
}

void main().catch((error: unknown) => {
  const message = error instanceof ConfigError ? error.message : '请检查 MCP_PORT、监听地址和本地数据库。';
  process.stderr.write(`订单工具服务启动失败：${message}\n`);
  process.exit(1);
});
