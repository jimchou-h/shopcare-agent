import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempDir } from './support/temp';
import { describe, expect, it } from 'vitest';
import {
  ConfigError,
  loadConfig,
  loadDeploymentConfig,
  loadLocalEnv
} from '../src/server/config';

describe('loadConfig', () => {
  it('默认使用无 Key 的预置模式', () => {
    expect(loadConfig({})).toEqual({ chatMode: 'preset' });
  });

  it('真实模式读取并修剪部署 Key', () => {
    expect(loadConfig({ CHAT_MODE: ' deepseek ', DEEPSEEK_API_KEY: '  sk-server-test  ' })).toEqual({
      chatMode: 'deepseek',
      deepseekApiKey: 'sk-server-test'
    });
  });

  it.each([
    { label: '缺少变量', env: { CHAT_MODE: 'deepseek' } },
    { label: '只有空白', env: { CHAT_MODE: 'deepseek', DEEPSEEK_API_KEY: '   ' } }
  ])('$label 时报告缺少 DEEPSEEK_API_KEY', ({ env }) => {
    expect(() => loadConfig(env)).toThrowError(ConfigError);
    expect(() => loadConfig(env)).toThrowError(/DEEPSEEK_API_KEY/);
  });

  it('错误信息不包含任何 Key 值', () => {
    const secret = 'sk-should-not-leak';
    let message = '';
    try {
      loadConfig({ CHAT_MODE: 'deepseek', DEEPSEEK_API_KEY: secret, EXTRA: secret });
      // 真实模式有 Key 时不应报错；这里改用非法模式触发错误。
      loadConfig({ CHAT_MODE: 'unknown', DEEPSEEK_API_KEY: secret });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).toContain('CHAT_MODE');
    expect(message).not.toContain(secret);
  });

  it('拒绝无法识别的模式', () => {
    expect(() => loadConfig({ CHAT_MODE: 'generated' })).toThrowError(/CHAT_MODE/);
  });

  it('开启追踪时解析发布版本与部署环境', () => {
    expect(
      loadConfig({
        TRACE_MODE: 'local',
        DEPLOYMENT_ENVIRONMENT: 'staging',
        SERVICE_VERSION: '2026.12.3+abc1234'
      })
    ).toMatchObject({
      traceMode: 'local',
      deploymentEnvironment: 'staging',
      serviceVersion: '2026.12.3+abc1234'
    });
  });

  it('版本与环境缺省时回退到包版本和 local', () => {
    const config = loadConfig({ TRACE_MODE: 'local' });
    expect(config.deploymentEnvironment).toBe('local');
    // 回退值来自 package.json，避免导出里出现空版本。
    expect(config.serviceVersion).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('版本优先取 SERVICE_VERSION，其次 GIT_SHA', () => {
    expect(loadConfig({ TRACE_MODE: 'local', GIT_SHA: 'abc1234' }).serviceVersion).toBe('abc1234');
    expect(
      loadConfig({ TRACE_MODE: 'local', GIT_SHA: 'abc1234', SERVICE_VERSION: 'v1.2.3' }).serviceVersion
    ).toBe('v1.2.3');
  });

  it('拒绝可疑的版本与环境取值，错误只提变量名', () => {
    expect(() =>
      loadConfig({ TRACE_MODE: 'local', SERVICE_VERSION: 'v 1 with space' })
    ).toThrowError(/SERVICE_VERSION/);
    expect(() =>
      loadConfig({ TRACE_MODE: 'local', DEPLOYMENT_ENVIRONMENT: 'Prod Env' })
    ).toThrowError(/DEPLOYMENT_ENVIRONMENT/);
    // 非 ASCII 环境名同样拒绝，避免把展示文案带进导出维度。
    expect(() =>
      loadConfig({ TRACE_MODE: 'local', DEPLOYMENT_ENVIRONMENT: '生产' })
    ).toThrowError(/DEPLOYMENT_ENVIRONMENT/);
  });

  it('未开启追踪时不解析部署标识，旧配置行为不变', () => {
    expect(loadConfig({})).toEqual({ chatMode: 'preset' });
    // 未开追踪时，无关变量拼错也不影响启动。
    expect(loadConfig({ SERVICE_VERSION: 'bad value' })).toEqual({ chatMode: 'preset' });
  });
});

describe('loadDeploymentConfig', () => {
  it('缺省部署启用简化版 C，缺 Key 时启动失败且不回退预置', () => {
    expect(() => loadDeploymentConfig({})).toThrowError(/DEEPSEEK_API_KEY/);
  });

  it('配置 Key 后默认就是 deepseek + simplified + rrf-rerank', () => {
    expect(loadDeploymentConfig({ DEEPSEEK_API_KEY: 'sk-test' })).toMatchObject({
      chatMode: 'deepseek',
      deepseekApiKey: 'sk-test',
      policyAnswerChain: 'simplified',
      retrievalStrategy: 'rrf-rerank',
      rerankEnabled: true,
      policyPreclassificationEnabled: true
    });
  });

  it('历史回答链缺省沿用原分流', () => {
    const config = loadDeploymentConfig({
      DEEPSEEK_API_KEY: 'sk-test',
      POLICY_ANSWER_CHAIN: 'legacy'
    });
    expect(config.policyPreclassificationEnabled).toBeUndefined();
  });

  it('显式无 Key 排障仍可回到 preset + legacy + rule', () => {
    expect(loadDeploymentConfig({ CHAT_MODE: 'preset' })).toEqual({
      chatMode: 'preset',
      policyAnswerChain: 'legacy',
      retrievalStrategy: 'rule'
    });
  });
});

describe('loadLocalEnv', () => {
  it('文件不存在时静默跳过', () => {
    const missing = join(tmpdir(), `shopcare-missing-${Date.now()}.env`);
    expect(loadLocalEnv(missing)).toBe(false);
  });

  it('从 .env 读取配置，且已有环境变量优先', () => {
    const dir = mkdtempSync(join(tmpdir(), 'shopcare-env-'));
    const file = join(dir, '.env');
    writeFileSync(
      file,
      [
        'CHAT_MODE=deepseek',
        'DEEPSEEK_API_KEY=sk-file-placeholder',
        'SHOPCARE_ENV_PRECEDENCE=from-file'
      ].join('\n')
    );

    const previous = {
      CHAT_MODE: process.env.CHAT_MODE,
      DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
      SHOPCARE_ENV_PRECEDENCE: process.env.SHOPCARE_ENV_PRECEDENCE
    };

    try {
      process.env.SHOPCARE_ENV_PRECEDENCE = 'from-shell';
      expect(loadLocalEnv(file)).toBe(true);
      expect(process.env.CHAT_MODE).toBe('deepseek');
      expect(process.env.DEEPSEEK_API_KEY).toBe('sk-file-placeholder');
      expect(process.env.SHOPCARE_ENV_PRECEDENCE).toBe('from-shell');
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
      removeTempDir(dir);
    }
  });

  it('已审核问法直答默认关闭，不改变生成路径', () => {
    const config = loadConfig({ CHAT_MODE: 'deepseek', DEEPSEEK_API_KEY: 'sk-test' });
    expect(config.directAnswer).toBeUndefined();
  });

  it('直答只由服务端开关提供，不再读取精排分数门槛', () => {
    const config = loadConfig({
      CHAT_MODE: 'deepseek',
      DEEPSEEK_API_KEY: 'sk-test',
      DIRECT_ANSWER_ENABLED: 'true',
      DIRECT_ANSWER_MULTI_TOP1_MIN: '0.97',
      DIRECT_ANSWER_SINGLE_MIN: '1.2'
    });
    expect(config.directAnswer).toEqual({ enabled: true });
  });

  it('预置演示模式不接受直答开关', () => {
    const config = loadConfig({
      CHAT_MODE: 'preset',
      DIRECT_ANSWER_ENABLED: 'true'
    });
    expect(config.directAnswer).toBeUndefined();
  });

  it('答案缓存默认关闭，未提供 REDIS_URL 时不改变配置', () => {
    const config = loadConfig({ CHAT_MODE: 'deepseek', DEEPSEEK_API_KEY: 'sk-test' });
    expect(config.answerCache).toBeUndefined();
  });

  it('显式 REDIS_URL 启用缓存并给出默认预算与命名空间', () => {
    const config = loadConfig({
      CHAT_MODE: 'deepseek',
      DEEPSEEK_API_KEY: 'sk-test',
      REDIS_URL: '  redis://cache.local:6379/0  '
    });
    expect(config.answerCache).toEqual({
      enabled: true,
      url: 'redis://cache.local:6379/0',
      ttlMs: 600_000,
      timeoutMs: 50,
      namespace: 'local',
      serviceVersion: expect.any(String)
    });
  });

  it('追踪关闭时发布版本仍进入缓存指纹', () => {
    const first = loadConfig({
      CHAT_MODE: 'deepseek',
      DEEPSEEK_API_KEY: 'sk-test',
      REDIS_URL: 'redis://localhost:6379',
      SERVICE_VERSION: 'v1.0.0'
    });
    const second = loadConfig({
      CHAT_MODE: 'deepseek',
      DEEPSEEK_API_KEY: 'sk-test',
      REDIS_URL: 'redis://localhost:6379',
      SERVICE_VERSION: 'v2.0.0'
    });
    expect(first.answerCache?.serviceVersion).toBe('v1.0.0');
    expect(second.answerCache?.serviceVersion).toBe('v2.0.0');
    expect(first.serviceVersion).toBeUndefined();
    expect(second.serviceVersion).toBeUndefined();
  });

  it.each([
    { label: '非 Redis 协议', env: { REDIS_URL: 'https://cache.local' }, message: /REDIS_URL/ },
    { label: '非法地址', env: { REDIS_URL: 'not-a-url' }, message: /REDIS_URL/ },
    {
      label: '超范围 TTL',
      env: { REDIS_URL: 'redis://localhost:6379', ANSWER_CACHE_TTL_MS: '12' },
      message: /ANSWER_CACHE_TTL_MS/
    },
    {
      label: '超范围超时',
      env: { REDIS_URL: 'redis://localhost:6379', ANSWER_CACHE_TIMEOUT_MS: '9000' },
      message: /ANSWER_CACHE_TIMEOUT_MS/
    },
    {
      label: '非法命名空间',
      env: { REDIS_URL: 'redis://localhost:6379', ANSWER_CACHE_NAMESPACE: 'Bad Name' },
      message: /ANSWER_CACHE_NAMESPACE/
    }
  ])('$label 时只报告变量名：$label', ({ env, message }) => {
    expect(() =>
      loadConfig({ CHAT_MODE: 'deepseek', DEEPSEEK_API_KEY: 'sk-test', ...env })
    ).toThrowError(message);
  });

  it('错误信息不回显连接地址', () => {
    const secret = 'redis://user:secret@cache.local:6379';
    try {
      loadConfig({ CHAT_MODE: 'deepseek', DEEPSEEK_API_KEY: 'sk-test', REDIS_URL: secret, ANSWER_CACHE_TTL_MS: '1' });
      throw new Error('应当抛出配置错误');
    } catch (error) {
      expect((error as Error).message).not.toContain('secret');
      expect((error as Error).message).not.toContain('cache.local');
    }
  });

  it('预置演示模式不接受缓存开关', () => {
    expect(loadConfig({ CHAT_MODE: 'preset', REDIS_URL: 'redis://localhost:6379' }).answerCache).toBeUndefined();
  });
});
