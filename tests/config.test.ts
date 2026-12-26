import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempDir } from './support/temp';
import { describe, expect, it } from 'vitest';
import {
  ConfigError,
  loadConfig,
  loadDeploymentConfig,
  loadLocalEnv,
  resolveDevelopmentEnvironment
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
      loadConfig({ TRACE_MODE: 'local', SERVICE_VERSION: 'v 1 with space' })).toThrowError(/SERVICE_VERSION/);
    expect(() =>
      loadConfig({ TRACE_MODE: 'local', DEPLOYMENT_ENVIRONMENT: 'Prod Env' })).toThrowError(/DEPLOYMENT_ENVIRONMENT/);
    // 非 ASCII 环境名同样拒绝，避免把展示文案带进导出维度。
    expect(() =>
      loadConfig({ TRACE_MODE: 'local', DEPLOYMENT_ENVIRONMENT: '生产' })).toThrowError(/DEPLOYMENT_ENVIRONMENT/);
  });

  it('未开启追踪时不解析部署标识，旧配置行为不变', () => {
    expect(loadConfig({})).toEqual({ chatMode: 'preset' });
    // 未开追踪时，无关变量拼错也不影响启动。
    expect(loadConfig({ SERVICE_VERSION: 'bad value' })).toEqual({ chatMode: 'preset' });
  });
});

describe('loadDeploymentConfig', () => {
  it.each([
    { setting: undefined, expected: undefined },
    { setting: '', expected: undefined },
    { setting: ' False ', expected: false },
    { setting: ' TRUE ', expected: true }
  ])('解析部署情绪设置 $setting，缺省由生产装配选择', ({ setting, expected }) => {
    const config = loadDeploymentConfig({ DEEPSEEK_API_KEY: 'sk-test', EMOTION_AWARE_ENABLED: setting });
    expect(config).toHaveProperty('chatMode', 'deepseek');
    expect(config.emotionAwareEnabled).toBe(expected);
  });

  it('拒绝非法情绪设置，启动错误只给出变量名和允许值', () => {
    expect(() => loadDeploymentConfig({
      DEEPSEEK_API_KEY: 'sk-test',
      EMOTION_AWARE_ENABLED: 'invalid-emotion-setting'
    })).toThrowError(/^EMOTION_AWARE_ENABLED 只支持 true 或 false。$/u);
    const toolConfig = loadConfig({ EMOTION_AWARE_ENABLED: 'invalid-emotion-setting' });
    expect(toolConfig).toEqual({ chatMode: 'preset' });
  });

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
    expect(loadDeploymentConfig({ CHAT_MODE: 'preset', EMOTION_AWARE_ENABLED: 'true' })).toEqual({
      chatMode: 'preset',
      policyAnswerChain: 'legacy',
      retrievalStrategy: 'rule'
    });
  });
});

describe('一键开发的项目配置', () => {
  function developmentConfig(contents?: string, env: NodeJS.ProcessEnv = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'shopcare-dev-env-'));
    const file = join(dir, '.env');
    if (contents !== undefined) writeFileSync(file, contents);
    try {
      return loadDeploymentConfig(resolveDevelopmentEnvironment(file, env));
    } finally {
      try {
        if (contents !== undefined) expect(readFileSync(file, 'utf8')).toBe(contents);
      } finally {
        removeTempDir(dir);
      }
    }
  }

  it.each([undefined, 'DEEPSEEK_API_KEY=\nLANGFUSE_SECRET_KEY=', 'SILICONFLOW_API_KEY=synthetic'])(
    '没有 DeepSeek Key 时使用预置问答（%s）',
    (file) => {
      expect(developmentConfig(file)).toMatchObject({
        chatMode: 'preset', policyAnswerChain: 'legacy', retrievalStrategy: 'rule', traceMode: 'local'
      });
    }
  );

  it('只在 .env 写模型 Key 即启用正式简化链和默认检索', () => {
    expect(developmentConfig('DEEPSEEK_API_KEY="  synthetic  "')).toMatchObject({
      chatMode: 'deepseek',
deepseekApiKey: 'synthetic',
policyAnswerChain: 'simplified',
      retrievalStrategy: 'rrf-rerank',
rerankEnabled: true,
traceMode: 'local'
    });
  });

  it('切换到预置时忽略旧模板的模型路线并保留同层显式设置', () => {
    const old =
      'CHAT_MODE=deepseek\nDEEPSEEK_API_KEY=synthetic\nPOLICY_ANSWER_CHAIN=simplified\n' +
      'RETRIEVAL_STRATEGY=rrf-rerank\nRERANK_ENABLED=true\nSILICONFLOW_API_KEY=synthetic';
    const config = developmentConfig(old, { CHAT_MODE: 'preset', TRACE_MODE: 'off' });
    expect(config).toEqual({ chatMode: 'preset', policyAnswerChain: 'legacy', retrievalStrategy: 'rule' });
    expect(developmentConfig(old, { CHAT_MODE: 'preset', RETRIEVAL_STRATEGY: 'bm25' }).retrievalStrategy).toBe('bm25');
  });

  it('进程强制预置时不沿用文件层配置的外部检索', () => {
    const file = 'CHAT_MODE=preset\nRETRIEVAL_STRATEGY=vector\nSILICONFLOW_API_KEY=synthetic\nRERANK_ENABLED=true';
    expect(developmentConfig(file, { CHAT_MODE: 'preset', TRACE_MODE: 'off' })).toEqual({
      chatMode: 'preset', policyAnswerChain: 'legacy', retrievalStrategy: 'rule'
    });
    expect(developmentConfig('CHAT_MODE=preset\nRETRIEVAL_STRATEGY=bm25', { CHAT_MODE: 'preset' })
      .retrievalStrategy).toBe('bm25');
  });

  it('预置开发保留同层策略，但不配置外部模型适配器', () => {
    const config = developmentConfig(undefined, {
      CHAT_MODE: 'preset',
RETRIEVAL_STRATEGY: 'vector',
SILICONFLOW_API_KEY: 'synthetic',
      DEEPSEEK_API_KEY: 'synthetic'
    });
    expect(config.retrievalStrategy).toBe('vector');
    expect(config.siliconFlowApiKey).toBeUndefined();
    expect(config.deepseekApiKey).toBeUndefined();
  });

  it.each([
    { file: 'CHAT_MODE=preset\nPOLICY_ANSWER_CHAIN=simplified', env: {}, message: /CHAT_MODE.*POLICY_ANSWER_CHAIN/ },
    { file: 'CHAT_MODE=typo', env: {}, message: /CHAT_MODE/ },
    { file: 'CHAT_MODE=" "', env: {}, message: /CHAT_MODE/ },
    { file: 'CHAT_MODE=deepseek', env: {}, message: /DEEPSEEK_API_KEY/ },
    { file: '', env: { CHAT_MODE: 'preset', POLICY_ANSWER_CHAIN: 'simplified' }, message: /POLICY_ANSWER_CHAIN/ },
    { file: 'DEEPSEEK_API_KEY=synthetic', env: { CHAT_MODE: 'deepseek', DEEPSEEK_API_KEY: ' ' }, message: /DEEPSEEK_API_KEY/ }
  ])('无效配置在启动前报告对应变量（$message）', ({ file, env, message }) => {
    expect(() => developmentConfig(file, env)).toThrowError(message);
  });

  it('进程空 Key 遮蔽文件 Key，显式检索与关闭追踪继续生效', () => {
    const file = 'DEEPSEEK_API_KEY=synthetic\nRETRIEVAL_STRATEGY=bm25\nTRACE_MODE=off';
    expect(developmentConfig('DEEPSEEK_API_KEY=synthetic', { DEEPSEEK_API_KEY: ' ' }).chatMode).toBe('preset');
    const config = developmentConfig(file);
    expect(config).toMatchObject({ chatMode: 'deepseek', retrievalStrategy: 'bm25' });
    expect(config.traceMode).toBeUndefined();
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
      loadConfig({ CHAT_MODE: 'deepseek', DEEPSEEK_API_KEY: 'sk-test', ...env })).toThrowError(message);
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
