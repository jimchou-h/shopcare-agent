import { expect, it } from 'vitest';
import { loadExpandedPolicy } from '../scripts/eval/promptfoo/expanded-data';
import { questionDigest } from '../scripts/eval/promptfoo/policy-fixtures';
import { createPolicyProvider, policyAssertion, readObservation } from '../scripts/eval/promptfoo/policy-provider';
import { FAQ_CORPUS } from '../src/server/faq/corpus';

// 同一公开样例只换受控生成结果，保持问题、检索与判据不变；不向冻结集追加生产数据。
it('反馈复核：发起退款的真实条款不能替代原支付渠道的到账时长', async () => {
  const { samples, fixtures } = loadExpandedPolicy();
  const sample = samples.find((row) => row.sampleId === 'policy-expanded-028')!;
  const { sampleId, question } = sample;
  const grade = policyAssertion(sample, 'fixture');
  const initiation = FAQ_CORPUS.find((row) => row.id === 'faq-return-refund')!;

  for (const variant of ['initiation', 'arrival'] as const) {
    const data = structuredClone(fixtures);
    const entry = data.responses.find((row) => row.match.questionDigest === questionDigest(question))!;
    if (variant === 'initiation') {
      entry.records = [{
        id: 'q1',
status: 'answered',
faqId: initiation.id,
        evidenceQuote: initiation.excerpt,
answer: initiation.answer
      }];
    }
    const provider = createPolicyProvider({ samples: [sample], fixtures: data, mode: 'fixture' });
    const context = { vars: { sampleId, question } };
    const result = await provider.callApi(question, context as never);
    const output = String(result.output);
    const observed = readObservation(output)!;
    expect(observed.generationCalls).toBe(1);
    expect(observed.outputEvents).toContainEqual({
      status: 'answered', faqId: variant === 'arrival' ? 'faq-refund-timeline' : initiation.id
    });
    const gradeContext = {};
    const verdict = await grade(output, gradeContext as never);
    expect(verdict).toMatchObject({ pass: variant === 'arrival' });
    if (variant === 'arrival') {
      expect(observed.finalSources).toContain('faq-refund-timeline');
      expect(observed.keyFactsMatched).toBe(true);
    }
  }
});
