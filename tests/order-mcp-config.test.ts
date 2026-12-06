import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app';
import { ConfigError, loadConfig } from '../src/server/config';

describe('订单工具的生产配置守卫', () => {
  it('生产装配缺少 MCP 端点时拒绝启动，不退化为本地直读', () => {
    expect(() => buildApp({ production: true })).toThrow(ConfigError);
  });

  it('配置端点但缺少任一密钥时拒绝启动', () => {
    expect(() =>
      buildApp({
        production: true,
        config: { chatMode: 'preset', orderMcpUrl: 'http://orders-mcp:3100/mcp' }
      })
    ).toThrow(ConfigError);
  });

  it('两把密钥相同时拒绝启动', () => {
    expect(() =>
      buildApp({
        production: true,
        config: {
          chatMode: 'preset',
          orderMcpUrl: 'http://orders-mcp:3100/mcp',
          mcpInternalToken: 'shared-secret',
          delegationSecret: 'shared-secret'
        }
      })
    ).toThrow(ConfigError);
  });

  it('合法配置解析出两把独立密钥', () => {
    const config = loadConfig({
      CHAT_MODE: 'preset',
      ORDER_MCP_URL: 'http://orders-mcp:3100/mcp',
      MCP_INTERNAL_TOKEN: 'service-token',
      MCP_DELEGATION_SECRET: 'delegation-secret'
    });
    expect(config.orderMcpUrl).toBe('http://orders-mcp:3100/mcp');
    expect(config.mcpInternalToken).toBe('service-token');
    expect(config.delegationSecret).toBe('delegation-secret');
  });
});
