import { describe, expect, it } from 'vitest';
import { parseThreeWayArgs } from '../scripts/eval/three-way-contracts';
import { resolveThreeWayRuntime } from '../scripts/eval/three-way-runtime';

describe('三路真实模型执行入口', () => {
  it('默认仍是替身，不接受伪造的生成模式', () => {
    expect(parseThreeWayArgs(['--out=reports/eval/three-way'])).toMatchObject({
      generationMode: 'stub'
    });
    expect(parseThreeWayArgs(['--generation-mode=real'])).toMatchObject({
      generationMode: 'real'
    });
    expect(() => parseThreeWayArgs(['--generation-mode=magic'])).toThrow();
  });

  it('真实模式读取环境变量但不把 Key 放进报告配置', () => {
    const runtime = resolveThreeWayRuntime(
      { generationMode: 'real' },
      {
        DEEPSEEK_API_KEY: '  sk-deepseek-secret  ',
        SILICONFLOW_API_KEY: '  sf-secret  ',
        DEEPSEEK_MODEL: 'deepseek-chat',
        EMBEDDING_MODEL: 'BAAI/bge-large-zh-v1.5',
        RERANK_MODEL: 'BAAI/bge-reranker-v2-m3'
      }
    );

    expect(runtime.config.chatMode).toBe('deepseek');
    expect(runtime.config.deepseekApiKey).toBe('sk-deepseek-secret');
    expect(runtime.config.siliconFlowApiKey).toBe('sf-secret');
    expect(runtime.config.rerankEnabled).toBe(true);
    expect(runtime.model).toBe('deepseek-chat');
    expect(runtime.reportConfig.generationMode).toBe('real');
    expect(runtime.reportConfig.model).toBe('deepseek-chat');
    expect(JSON.stringify(runtime.reportConfig)).not.toContain('sk-deepseek-secret');
    expect(JSON.stringify(runtime.reportConfig)).not.toContain('sf-secret');
  });

  it('真实模式缺凭证时只报告变量名', () => {
    expect(() => resolveThreeWayRuntime({ generationMode: 'real' }, {})).toThrow(
      /DEEPSEEK_API_KEY/
    );
    expect(() =>
      resolveThreeWayRuntime(
        { generationMode: 'real' },
        { DEEPSEEK_API_KEY: 'sk-deepseek-secret' }
      )
    ).toThrow(/SILICONFLOW_API_KEY/);
  });
});
