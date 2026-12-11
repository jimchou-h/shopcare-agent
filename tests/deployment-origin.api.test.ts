import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app';

describe('服务器演示入口', () => {
  it('公开入口仅认可配置的代理，并按它传递的访客 IP 计数', async () => {
    const app = buildApp({
      config: {
        chatMode: 'preset',
        demoAccess: 'public',
        trustedProxyAddress: '192.0.2.10',
        publicOrigin: 'https://shopcare.test',
        databasePath: ':memory:'
      },
      rateLimit: { limit: 1 }
    });
    const claim = (remoteAddress: string, visitor: string) => app.inject({
      method: 'POST',
      url: '/api/demo/session',
      remoteAddress,
      headers: {
        host: 'shopcare.test', origin: 'https://shopcare.test',
        'x-forwarded-proto': 'https', 'x-forwarded-for': visitor
      },
      payload: {}
    });
    try {
      expect((await claim('192.0.2.11', '192.0.2.55')).statusCode).toBe(403);
      const first = await claim('192.0.2.10', '192.0.2.55');
      expect(first.statusCode).toBe(200);
      expect(first.headers['set-cookie']).toContain('Secure');
      expect((await claim('192.0.2.10', '192.0.2.55')).statusCode).toBe(429);
      expect((await claim('192.0.2.10', '192.0.2.56')).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('受限服务器启动拒绝本地默认的 MCP 凭据', () => {
    expect(() => buildApp({
      production: true,
      config: {
        chatMode: 'preset', demoAccess: 'restricted',
        orderMcpUrl: 'http://orders-mcp:3100/mcp',
        mcpInternalToken: 'shopcare-local-dev-token',
        delegationSecret: 'shopcare-local-signing-key'
      }
    })).toThrow('MCP_INTERNAL_TOKEN');
  });
});
