import { describe, expect, it } from 'vitest';
import {
  buildAfterSalesRoutingPlan
} from '../scripts/eval/after-sales-routing';
import {
  buildDirectAnswerPlan,
  parseDirectAnswerArgs
} from '../scripts/eval/direct-answer-compare';
import {
  buildReleaseHoldoutPlan
} from '../scripts/eval/release-holdout';
import {
  buildContextualRealPlan
} from '../scripts/eval/contextual-query-real';
import {
  authorizeExternalPlan,
  externalPlanDigest
} from '../scripts/eval/external-call-guard';
import { runProcess } from './support/async-process';

const directSet = {
  version: 'synthetic-v1',
  corpusVersion: 'corpus-v1',
  entries: [
    { question: '合成问一', sourceId: 'faq-a', answer: '合成答复一' },
    { question: '合成问二', sourceId: 'faq-b', answer: '合成答复二' }
  ]
};

describe('B 2.1 直答对照入口先授权后构造客户端', () => {
  it('缺 max-calls 或未知参数在读取数据和环境前拒绝', () => {
    expect(() => parseDirectAnswerArgs([])).toThrow('必须显式传入 --max-calls=');
    expect(() => parseDirectAnswerArgs(['--max-calls=4', '--model=x'])).toThrow('未知参数');
    expect(parseDirectAnswerArgs(['--max-calls=4'])).toMatchObject({ maxCalls: 4, confirmArgs: { confirmBudget: false } });
  });

  it('最低需求 4 次调用高于上限 3 次、缺确认或预算/摘要变化后沿用旧确认均拒绝', () => {
    const built = buildDirectAnswerPlan(['--max-calls=4', '--confirm-budget'], {}, directSet);
    const digest = externalPlanDigest(built.plan);
    const authorized = authorizeExternalPlan(built.plan, {
      ...built.confirmArgs,
      confirmDigest: digest
    });
    expect(authorized.maxCalls).toBe(4);

    const tooLow = buildDirectAnswerPlan(['--max-calls=3', '--confirm-budget'], {}, directSet);
    expect(() => authorizeExternalPlan(tooLow.plan, { ...tooLow.confirmArgs, confirmDigest: externalPlanDigest(tooLow.plan) }))
      .toThrowError(expect.objectContaining({ code: 'budget_insufficient' }));

    const noConfirm = buildDirectAnswerPlan(['--max-calls=4'], {}, directSet);
    expect(() => authorizeExternalPlan(noConfirm.plan, noConfirm.confirmArgs))
      .toThrowError(expect.objectContaining({ code: 'confirm_budget_required' }));

    const changedBudget = buildDirectAnswerPlan(['--max-calls=8', '--confirm-budget'], {}, directSet);
    expect(() => authorizeExternalPlan(changedBudget.plan, { ...built.confirmArgs, confirmDigest: digest }))
      .toThrowError(expect.objectContaining({ code: 'confirm_digest_mismatch' }));

    const changedDataset = { ...directSet, version: 'synthetic-v2' };
    const next = buildDirectAnswerPlan(['--max-calls=4', '--confirm-budget'], {}, changedDataset);
    expect(externalPlanDigest(next.plan)).not.toBe(digest);
    expect(() => authorizeExternalPlan(next.plan, { ...built.confirmArgs, confirmDigest: digest }))
      .toThrowError(expect.objectContaining({ code: 'confirm_digest_mismatch' }));
  });

  it('无参数启动 pnpm eval:direct-answer-compare 在预检失败且不发外呼', async () => {
    const result = await runProcess('pnpm', ['eval:direct-answer-compare'], {
      cwd: process.cwd(),
      shell: true,
      timeoutMs: 60_000
    });
    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toContain('--max-calls=');
    expect(`${result.stdout}${result.stderr}`).not.toMatch(/DEEPSEEK_API_KEY|sk-[A-Za-z0-9]/);
  }, 60_000);
});

describe('B 2.1 上下文改写真机入口：默认公开计划与自定义题集先授权后读取', () => {
  it('默认题集计划冻结入口、步骤、候选与摘要，缺确认或改变预算/摘要均拒绝', () => {
    const built = buildContextualRealPlan(['--max-calls=600', '--confirm-budget']);
    const digest = externalPlanDigest(built.plan);
    expect(built.plan).toMatchObject({
      entry: 'eval:contextual-compare:real',
      suite: 'conversation',
      candidates: ['A', 'B', 'C'],
      maxCalls: 600
    });
    expect(externalPlanDigest(built.plan)).toBe(digest);
    expect(authorizeExternalPlan(built.plan, {
      ...built.options.confirmArgs,
      confirmDigest: digest
    }).maxCalls).toBe(600);

    const noConfirm = buildContextualRealPlan(['--max-calls=600']);
    expect(() => authorizeExternalPlan(noConfirm.plan, noConfirm.options.confirmArgs))
      .toThrowError(expect.objectContaining({ code: 'confirm_budget_required' }));

    const noDigest = buildContextualRealPlan(['--max-calls=600', '--confirm-budget']);
    expect(() => authorizeExternalPlan(noDigest.plan, noDigest.options.confirmArgs))
      .toThrowError(expect.objectContaining({ code: 'confirm_digest_required' }));

    const otherBudget = buildContextualRealPlan(['--max-calls=601', '--confirm-budget']);
    expect(() => authorizeExternalPlan(otherBudget.plan, {
      ...built.options.confirmArgs,
      confirmDigest: digest
    })).toThrowError(expect.objectContaining({ code: 'confirm_digest_mismatch' }));
  });

  it('自定义题集缺少声明摘要/题量/上限时在读取文件前拒绝，声明值变化产生新摘要', () => {
    expect(() => buildContextualRealPlan([
      '--dataset=does-not-exist-private.json', '--cases=2', '--max-calls=10', '--confirm-budget'
    ])).toThrow('--dataset-digest=<64位sha256>');
    expect(() => buildContextualRealPlan([
      '--dataset=does-not-exist-private.json', '--dataset-digest=' + 'd'.repeat(64),
      '--max-calls=10', '--confirm-budget'
    ])).toThrow('--cases=');
    expect(() => buildContextualRealPlan([
      '--dataset=does-not-exist-private.json', '--dataset-digest=' + 'd'.repeat(64),
      '--cases=2', '--confirm-budget'
    ])).toThrow('--max-calls=');

    const a = buildContextualRealPlan([
      '--dataset=does-not-exist-private.json', '--dataset-digest=' + 'd'.repeat(64),
      '--cases=2', '--max-calls=10', '--confirm-budget'
    ]);
    const b = buildContextualRealPlan([
      '--dataset=does-not-exist-private.json', '--dataset-digest=' + 'e'.repeat(64),
      '--cases=2', '--max-calls=10', '--confirm-budget'
    ]);
    expect(externalPlanDigest(a.plan)).not.toBe(externalPlanDigest(b.plan));
  });
});

describe('B 2.1 售后路由与留出集入口同一授权口径', () => {
  it('售后路由默认题集：上限低于 14×2 最低需求即拒绝；自定义题集须先提供摘要与数量且授权后才读', () => {
    expect(() => buildAfterSalesRoutingPlan([])).toThrow('--max-calls=');
    const tooLow = buildAfterSalesRoutingPlan(['--max-calls=27', '--confirm-budget', '--confirm-digest=' + 'a'.repeat(24)]);
    expect(() => authorizeExternalPlan(tooLow.plan, tooLow.confirmArgs))
      .toThrowError(expect.objectContaining({ code: 'budget_insufficient' }));
    const defaultPlan = buildAfterSalesRoutingPlan(['--max-calls=28', '--confirm-budget']);
    const digest = externalPlanDigest(defaultPlan.plan);
    expect(authorizeExternalPlan(defaultPlan.plan, { ...defaultPlan.confirmArgs, confirmDigest: digest }).maxCalls).toBe(28);
    expect(defaultPlan.plan).toMatchObject({
      entry: 'eval:after-sales-routing',
      candidates: ['baseline', 'candidate'],
      minRequiredCalls: 28
    });

    expect(() => buildAfterSalesRoutingPlan(['--dataset=private.json', '--max-calls=10', '--cases=5']))
      .toThrow('--dataset-digest=<sha256>');
    expect(() => buildAfterSalesRoutingPlan(['--dataset=private.json', '--max-calls=10', '--dataset-digest=' + 'b'.repeat(64)]))
      .toThrow('--cases=');
    const customA = buildAfterSalesRoutingPlan([
      '--dataset=private.json', '--cases=5', '--max-calls=10',
      '--dataset-digest=' + 'b'.repeat(64), '--confirm-budget'
    ]);
    const customB = buildAfterSalesRoutingPlan([
      '--dataset=private.json', '--cases=5', '--max-calls=10',
      '--dataset-digest=' + 'c'.repeat(64), '--confirm-budget'
    ]);
    expect(externalPlanDigest(customA.plan)).not.toBe(externalPlanDigest(customB.plan));
  });

  it('留出集入口：无参数、预算不足、缺确认与数据摘要变化均拒绝', () => {
    const dataset = {
      version: 'synthetic-holdout-v1',
      evaluationSet: 'independent_holdout' as const,
      samples: [
        { id: 'h1', question: '合成一', expectation: { response: 'answered' as const, evidenceIds: [], keyFacts: [] } },
        { id: 'h2', question: '合成二', expectation: { response: 'answered' as const, evidenceIds: [], keyFacts: [] } }
      ]
    };
    const holdoutDirectSet = { version: 'direct-v1' };
    expect(() => buildReleaseHoldoutPlan([], dataset, holdoutDirectSet)).toThrow('--max-calls=');
    const built = buildReleaseHoldoutPlan(['--max-calls=2', '--confirm-budget'], dataset, holdoutDirectSet);
    const digest = externalPlanDigest(built.plan);
    expect(authorizeExternalPlan(built.plan, { ...built.confirmArgs, confirmDigest: digest }).maxCalls).toBe(2);
    const tooLow = buildReleaseHoldoutPlan(['--max-calls=1', '--confirm-budget'], dataset, holdoutDirectSet);
    expect(() => authorizeExternalPlan(tooLow.plan, { ...built.confirmArgs, confirmDigest: digest }))
      .toThrowError(expect.objectContaining({ code: 'budget_insufficient' }));
    expect(() => authorizeExternalPlan(built.plan, built.confirmArgs))
      .toThrowError(expect.objectContaining({ code: 'confirm_digest_required' }));
    const changed = { ...dataset, version: 'synthetic-holdout-v2' };
    const next = buildReleaseHoldoutPlan(['--max-calls=2', '--confirm-budget'], changed, directSet);
    expect(() => authorizeExternalPlan(next.plan, { ...built.confirmArgs, confirmDigest: digest }))
      .toThrowError(expect.objectContaining({ code: 'confirm_digest_mismatch' }));
  });
});
