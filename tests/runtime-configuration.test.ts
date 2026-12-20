import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { describe, expect, it } from 'vitest';
import { loadDeploymentConfig, validateDemoMcpSecrets } from '../src/server/config.js';

const template = (name: string) => parseEnv(readFileSync(name, 'utf8'));

describe('部署模板', () => {
  it('开发示例仅含六个空值，生产示例不含可用凭证', () => {
    const local = template('.env.example');
    expect(Object.keys(local).sort()).toEqual(['DEEPSEEK_API_KEY', 'LANGFUSE_BASE_URL', 'LANGFUSE_PUBLIC_KEY', 'LANGFUSE_SECRET_KEY', 'REDIS_URL', 'SILICONFLOW_API_KEY'].sort());
    expect(Object.values(local).every((value) => value === '')).toBe(true);
    const prod = template('.env.production.example');
    for (const key of ['DEEPSEEK_API_KEY', 'MCP_INTERNAL_TOKEN', 'MCP_DELEGATION_SECRET']) expect(prod[key]).toBe('');
    expect(() => loadDeploymentConfig(prod)).toThrow(/DEEPSEEK_API_KEY/);
    expect(() => validateDemoMcpSecrets(prod.MCP_INTERNAL_TOKEN, prod.MCP_DELEGATION_SECRET)).toThrow();
  });

  it('合成部署配置保留模式、预算和独立工具凭证', () => {
    const env = { ...template('.env.production.example'), DEEPSEEK_API_KEY: 'synthetic-key', MCP_INTERNAL_TOKEN: 'a'.repeat(32), MCP_DELEGATION_SECRET: 'b'.repeat(32) };
    const config = loadDeploymentConfig(env);
    expect(config).toMatchObject({ chatMode: 'deepseek', policyAnswerChain: 'simplified', retrievalStrategy: 'rrf-rerank', demoAccess: 'restricted', modelBudget: { maxConcurrent: 4, dailyCalls: 300 }, mcpInternalToken: env.MCP_INTERNAL_TOKEN, delegationSecret: env.MCP_DELEGATION_SECRET });
    expect(() => validateDemoMcpSecrets(env.MCP_INTERNAL_TOKEN, env.MCP_DELEGATION_SECRET)).not.toThrow();
  });

});
