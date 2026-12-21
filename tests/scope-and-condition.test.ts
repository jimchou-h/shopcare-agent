import { describe, expect, it, vi } from 'vitest';
import { confirmedConditionsAllow } from '../src/server/chat/candidate-evidence';
import { FAQ_CORPUS } from '../src/server/faq/corpus';
import { runShadowIntent, type ShadowVerdict } from '../scripts/eval/policy-intent-shadow';
import { inferRuleIntent } from '../src/server/policy-intent/rule-intent';
import { runShadowSideAnswer } from '../scripts/eval/shadow';
import { selectCSourceCandidates } from '../scripts/eval/three-way';
import type { RetrievalObservation } from '../src/server/chat/retrieval-route';

const refundEntry = FAQ_CORPUS.find((entry) => entry.id === 'faq-return-refund')!;
const conditionEntry = FAQ_CORPUS.find((entry) => entry.id === 'faq-return-condition')!;

function answeringGenerator() {
  return {
    generate: vi.fn(async () => ({
      status: 'answered' as const,
      faqId: 'faq-return-refund',
      evidenceQuote: refundEntry.excerpt,
      answer: refundEntry.excerpt
    }))
  };
}

describe('规则未命中与政策前提问法', () => {
  it('简化影子：主题词未命中但有证据时仍进入生成', async () => {
    const question = '验收没问题之后几天把钱发起？'; // 无字面退货/退款主题词
    const verdict = await runShadowIntent({
      question,
      candidates: ['faq-return-refund'],
      corpus: FAQ_CORPUS,
      options: { enabled: true, profile: 'simplified' }
    });
    expect(verdict?.status).toBe('evaluated');
    expect(verdict?.reasonCode).not.toBe('out_of_scope');

    const generate = answeringGenerator();
    const result = await runShadowSideAnswer({
      question,
      verdict,
      profile: 'simplified',
      protectedCandidateIds: ['faq-return-refund'],
      baselineResponse: { status: 'insufficient_evidence', message: '证据不足' },
      generate
    });
    expect(generate.generate).toHaveBeenCalledTimes(1);
    expect(result.modelInputCandidateIds).toEqual(['faq-return-refund']);
    expect(result.response.status).toBe('answered');
  });

  it('简化影子：规则主题与意图都未命中时仍交给模型结合原问与证据判断', async () => {
    const question = '东西退回仓库验好后多久给钱？';
    const verdict = await runShadowIntent({
      question,
      candidates: ['faq-return-refund'],
      corpus: FAQ_CORPUS,
      options: { enabled: true, profile: 'simplified' }
    });
    expect(verdict?.status).toBe('evaluated');
    expect(verdict?.reasonCode).not.toBe('out_of_scope');

    const generate = answeringGenerator();
    const result = await runShadowSideAnswer({
      question,
      verdict,
      profile: 'simplified',
      protectedCandidateIds: ['faq-return-refund'],
      baselineResponse: { status: 'insufficient_evidence', message: '证据不足' },
      generate
    });
    expect(generate.generate).toHaveBeenCalledTimes(1);
    expect(result.response.status).toBe('answered');
  });

  it('冻结影子仍按字面主题范围跳过生成', async () => {
    const question = '验收没问题之后几天把钱发起？';
    const verdict = await runShadowIntent({
      question,
      candidates: ['faq-return-refund'],
      corpus: FAQ_CORPUS,
      options: { enabled: true, profile: 'frozen' }
    });
    expect(verdict?.status).toBe('skipped');
    expect(verdict?.reasonCode).toBe('out_of_scope');

    const generate = answeringGenerator();
    const result = await runShadowSideAnswer({
      question,
      verdict,
      protectedCandidateIds: ['faq-return-refund'],
      baselineResponse: { status: 'insufficient_evidence', message: '证据不足' },
      generate
    });
    expect(generate.generate).not.toHaveBeenCalled();
    expect(result.response.status).toBe('insufficient_evidence');
  });

  it('政策前提问法：个案条件未确认不否决说明条件的正确引用', async () => {
    const question = '退货后多久发起退款？';
    const intent = inferRuleIntent(question);
    expect(intent?.state).toBe('resolved');
    expect(intent && intent.state === 'resolved' && intent.conditions).toHaveLength(0);
    // 政策规定验收后如何计算，答复复述条件分支，不等于声称顾客个案已经验收。
    expect(
      confirmedConditionsAllow(refundEntry, intent ? { intent, basis: 'rule_verified' } : undefined)
    ).toBe(true);

    const verdict = await runShadowIntent({
      question,
      candidates: ['faq-return-refund'],
      corpus: FAQ_CORPUS,
      options: { enabled: true, profile: 'simplified' }
    });
    const generate = answeringGenerator();
    const result = await runShadowSideAnswer({
      question,
      verdict,
      profile: 'simplified',
      protectedCandidateIds: ['faq-return-refund'],
      baselineResponse: { status: 'insufficient_evidence', message: '证据不足' },
      generate
    });
    expect(generate.generate).toHaveBeenCalledTimes(1);
    expect(result.response.status).toBe('answered');
    expect(result.response.status === 'answered' && result.response.source.id).toBe(
      'faq-return-refund'
    );
  });

  it('明确相反条件仍然存在矛盾时仍可否决引用', () => {
    const intent = inferRuleIntent('验收无误后几天发起退款？');
    expect(intent?.state).toBe('resolved');
    if (!intent || intent.state !== 'resolved') {
      throw new Error('测试夹具缺少已解析意图');
    }
    const contradictory = {
      ...intent,
      conditions: [
        {
          value: { key: 'inspection' as const, value: 'pending' as const },
          source: { start: 0, end: 4, quote: '验收未过' }
        }
      ]
    };
    expect(
      confirmedConditionsAllow(refundEntry, { intent: contradictory, basis: 'rule_verified' })
    ).toBe(false);
  });

  it('事项在语料无能力声明时仍是可核验的结构事实', () => {
    const intent = inferRuleIntent('跨境退款手续费怎么算？');
    expect(intent?.state).toBe('resolved');
    expect(
      confirmedConditionsAllow(refundEntry, intent ? { intent, basis: 'rule_verified' } : undefined)
    ).toBe(false);
  });

  it('C 证据来源：规则未命中时仍消费硬过滤名单，让模型结合证据判断', () => {
    const hardFiltered = ['faq-return-refund', 'faq-refund-timeline', 'faq-return-window'];
    const observation: RetrievalObservation = {
      requested: 'rrf-rerank',
      route: 'rrf-rerank',
      degraded: false,
      candidates: hardFiltered,
      protectedCandidateIds: [],
      hardFilteredCandidateIds: hardFiltered,
      retrievalMs: 1
    };
    expect(selectCSourceCandidates('东西退回仓库验好后多久给钱？', observation)).toEqual(hardFiltered);
  });

  it('C 证据来源：硬过滤名单非空时不受保护名单或软信号改写', () => {
    const observation: RetrievalObservation = {
      requested: 'rrf-rerank',
      route: 'rrf-rerank',
      degraded: false,
      candidates: ['faq-other', 'faq-return-refund'],
      protectedCandidateIds: [],
      hardFilteredCandidateIds: ['faq-return-refund'],
      retrievalMs: 1
    };
    expect(selectCSourceCandidates('退款后多久发起？', observation)).toEqual(['faq-return-refund']);
  });

  it('C 证据来源：硬过滤后为空则保持空，不从重排候选兜底', () => {
    const observation: RetrievalObservation = {
      requested: 'rrf-rerank',
      route: 'rrf-rerank',
      degraded: false,
      candidates: ['faq-shipping-fee', 'faq-return-shipping'],
      protectedCandidateIds: [],
      hardFilteredCandidateIds: [],
      retrievalMs: 1
    };
    expect(selectCSourceCandidates('会员积分怎么算？', observation)).toEqual([]);
  });

  it('简化影子无候选时不强行调用生成器', async () => {
    const verdict: ShadowVerdict = {
      status: 'skipped',
      reasonCode: 'out_of_scope',
      durationMs: 0,
      retainedCandidateIds: [],
      fallbackEligible: false
    };
    const generate = answeringGenerator();
    const result = await runShadowSideAnswer({
      question: '今天天气怎么样？',
      verdict,
      profile: 'simplified',
      baselineResponse: { status: 'insufficient_evidence', message: '证据不足' },
      generate
    });
    expect(generate.generate).not.toHaveBeenCalled();
    expect(result.response.status).toBe('insufficient_evidence');
  });
});
