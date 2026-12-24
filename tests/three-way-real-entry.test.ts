import { describe, expect, it } from 'vitest';
import { parseThreeWayArgs } from '../scripts/eval/three-way-contracts';
import { buildThreeWayRealPlan } from '../scripts/eval/three-way';
import { resolveThreeWayRuntime } from '../scripts/eval/three-way-runtime';
import { authorizeExternalPlan, externalPlanDigest } from '../scripts/eval/external-call-guard';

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

  it('真机参数只允许配合显式 real；离线混用、非法摘要与未知参数均拒绝', () => {
    expect(() => parseThreeWayArgs(['--max-calls=10'])).toThrow('请显式使用 --generation-mode=real');
    expect(() => parseThreeWayArgs(['--generation-mode=real', '--max-calls=0'])).toThrow();
    expect(() => parseThreeWayArgs(['--generation-mode=real', '--confirm-digest=bad'])).toThrow(
      '格式无效'
    );
    expect(
      parseThreeWayArgs([
        '--generation-mode=real',
        '--max-calls=10',
        '--confirm-budget',
        `--confirm-digest=${'a'.repeat(24)}`
      ])
    ).toMatchObject({
      generationMode: 'real',
      maxCalls: 10,
      confirmArgs: { confirmBudget: true, confirmDigest: 'a'.repeat(24) }
    });
  });

  it('默认题集计划绑定入口/步骤/模型/摘要；缺确认、预算不足、预算或数据变化均拒绝', () => {
    const base = parseThreeWayArgs([
      '--generation-mode=real',
      '--max-calls=100',
      '--confirm-budget'
    ]);
    const built = buildThreeWayRealPlan(base, {
      DEEPSEEK_MODEL: 'deepseek-chat',
      EMBEDDING_MODEL: 'BAAI/bge-large-zh-v1.5',
      RERANK_MODEL: 'BAAI/bge-reranker-v2-m3'
    });
    expect(built.plan).toMatchObject({
      entry: 'eval:three-way',
      suite: 'three-way',
      steps: ['embedding', 'rerank', 'generate'],
      candidates: ['A', 'B', 'C'],
      providers: ['deepseek', 'siliconflow'],
      models: ['deepseek-chat', 'BAAI/bge-large-zh-v1.5', 'BAAI/bge-reranker-v2-m3'],
      maxCalls: 100
    });
    const digest = externalPlanDigest(built.plan);
    expect(authorizeExternalPlan(built.plan, { ...built.confirmArgs, confirmDigest: digest }).maxCalls)
      .toBe(100);
    expect(() => authorizeExternalPlan(built.plan, built.confirmArgs))
      .toThrowError(expect.objectContaining({ code: 'confirm_digest_required' }));

    expect(() => buildThreeWayRealPlan(parseThreeWayArgs(['--generation-mode=real']), {}))
      .toThrow('--max-calls=<正整数>');

    const lowBudget = parseThreeWayArgs([
      '--generation-mode=real',
      '--max-calls=1',
      '--confirm-budget'
    ]);
    const low = buildThreeWayRealPlan(lowBudget, {});
    expect(() => authorizeExternalPlan(low.plan, {
      ...low.confirmArgs,
      confirmDigest: externalPlanDigest(low.plan)
    })).toThrowError(expect.objectContaining({ code: 'budget_insufficient' }));

    const otherBudget = buildThreeWayRealPlan(
      parseThreeWayArgs(['--generation-mode=real', '--max-calls=101', '--confirm-budget']),
      {}
    );
    expect(() => authorizeExternalPlan(otherBudget.plan, {
      ...built.confirmArgs,
      confirmDigest: digest
    })).toThrowError(expect.objectContaining({ code: 'confirm_digest_mismatch' }));
  });

  it('自定义题集缺少声明摘要或题量时在读取题面前拒绝，声明值变化生成新计划摘要', () => {
    expect(() => buildThreeWayRealPlan(parseThreeWayArgs([
      '--generation-mode=real',
      '--dataset=does-not-exist-private.json',
      '--max-calls=10',
      '--confirm-budget'
    ]), {})).toThrow('--dataset-digest=<64位sha256>');
    expect(() => buildThreeWayRealPlan(parseThreeWayArgs([
      '--generation-mode=real',
      '--dataset=does-not-exist-private.json',
      '--dataset-digest=' + 'd'.repeat(64),
      '--max-calls=10',
      '--confirm-budget'
    ]), {})).toThrow('--cases=<正整数>');

    const a = buildThreeWayRealPlan(parseThreeWayArgs([
      '--generation-mode=real',
      '--dataset=does-not-exist-private.json',
      '--dataset-digest=' + 'd'.repeat(64),
      '--cases=7',
      '--max-calls=10',
      '--confirm-budget'
    ]), {});
    const b = buildThreeWayRealPlan(parseThreeWayArgs([
      '--generation-mode=real',
      '--dataset=does-not-exist-private.json',
      '--dataset-digest=' + 'e'.repeat(64),
      '--cases=7',
      '--max-calls=10',
      '--confirm-budget'
    ]), {});
    expect(a.plan).toMatchObject({ minRequiredCalls: 7, maxCalls: 10 });
    expect(externalPlanDigest(a.plan)).not.toBe(externalPlanDigest(b.plan));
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
      )).toThrow(/SILICONFLOW_API_KEY/);
  });
});
