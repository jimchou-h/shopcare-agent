import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import {
  executePolicyRegressionCase,
  parsePolicyRegressionPlan,
  type PolicyRegressionCase
} from '../scripts/eval/promptfoo/policy-regression.js';

const metadata = {
  version: 'synthetic-v1',
  rubricVersion: 'synthetic-rubric-v1'
};

const answeredPolicy = {
  id: 'public-policy-example',
ordinal: 1,
line: 1,
group: 'demo',
revision: 'unchanged',
role: 'required',
  adapter: 'policy',
question: '换货期限是多久？',
  expectation: {
    status: 'answered',
evidenceIds: ['faq-exchange-window'],
    factAlternatives: [['签收'], ['7天', '七天']],
citationScope: 'visible'
  }
} as const satisfies PolicyRegressionCase;

const publicModelResponse = {
  intent: 'policy',
  generation: {
    id: 'q1',
status: 'answered',
faqId: 'faq-exchange-window',
    evidenceQuote: '顾客自签收商品之日起 7 天内（含第 7 天）可提交换货申请，逾期不再受理。',
    answer: '顾客自签收商品之日起 7 天内可以申请换货。'
  }
} as const;

test('the local policy path reports actual rank and input hits independently of the fact rubric', async () => {
  const result = await executePolicyRegressionCase(answeredPolicy, publicModelResponse);
  expect(result).toMatchObject({
    status: 'passed',
mode: 'offline-fixture',
metrics: {
      generationCalls: 1,
rankingObserved: true,
hitAt5: true,
modelInputObserved: true,
modelInputHit: true,
      citationCorrect: true,
keyFactsMatched: true
    }
  });
  const unclear = await executePolicyRegressionCase({
    ...answeredPolicy,
    expectation: { ...answeredPolicy.expectation, factAlternatives: [['无法核实的合成判据']] }
  }, publicModelResponse);
  expect(unclear).toMatchObject({
    status: 'review',
reason: 'facts_unconfirmed',
metrics: {
      generationCalls: 1, modelInputHit: true, citationCorrect: true, keyFactsMatched: false
    }
  });
  expect(JSON.stringify(unclear)).not.toMatch(/无法核实的合成判据|faq-exchange-window|顾客自签收商品之日起/u);
});

test('the default local preset uses the live app without inferring a model call', async () => {
  const preset = await executePolicyRegressionCase(answeredPolicy);
  expect(preset).toMatchObject({
    status: 'passed', mode: 'offline-preset', metrics: { modelCalls: 0, rankingObserved: true, modelInputObserved: false }
  });
  expect(preset.metrics.modelInputHit).toBeUndefined();

  const refused = await executePolicyRegressionCase({ ...answeredPolicy, expectation: { status: 'insufficient_evidence' } }, {
    intent: 'policy', generation: { id: 'q1', status: 'insufficient_evidence' }
  });
  expect(refused).toMatchObject({ status: 'passed', metrics: { modelCorrectRefusal: true, noEvidenceFalseAnswer: false } });
});

test('old primary-source rubrics and visible-source rubrics grade the same two-source chat reply differently', async () => {
  const row = {
    ...answeredPolicy,
    question: '换货期限是多久，商品的原包装和配件也必须齐全吗？',
    expectation: { ...answeredPolicy.expectation, evidenceIds: ['faq-exchange-condition'] }
  };
  const modelOutput = {
    intent: 'policy',
    generation: [publicModelResponse.generation, {
      id: 'q1',
status: 'answered',
faqId: 'faq-exchange-condition',
      evidenceQuote: '申请换货的商品应保持完好，配件、赠品及原包装齐全；已影响二次销售的商品不支持换货。',
      answer: '申请换货的商品需要保持完好，配件、赠品和原包装齐全。'
    }]
  };
  const visible = await executePolicyRegressionCase(row, modelOutput);
  expect(visible).toMatchObject({ status: 'passed', metrics: { generationCalls: 1, citationCorrect: true } });

  const primary = await executePolicyRegressionCase({
    ...row, expectation: { ...row.expectation, citationScope: 'primary' }
  }, modelOutput);
  expect(primary).toMatchObject({ status: 'failed', reason: 'citation_mismatch', metrics: { citationCorrect: false } });
});

test('a frozen no-session address scenario uses the actual chat reply and checks its outcome', async () => {
  const row = {
    id: 'public-address-example',
ordinal: 1,
line: 1,
group: 'demo',
revision: 'unchanged',
role: 'required',
    adapter: 'address_without_session',
question: '我要改地址',
    expectation: {
      status: 'address_without_session', acceptableOutcomes: ['notice'], requiredMessageConcept: '领取示例订单'
    }
  } as const;
  const result = await executePolicyRegressionCase(row);
  expect(result).toMatchObject({ status: 'passed', metrics: { modelCalls: 0 } });
  expect(JSON.stringify(result)).not.toContain(row.question);

  const wrongRoute = await executePolicyRegressionCase({ ...row, question: '帮我换货' });
  expect(wrongRoute).toMatchObject({ status: 'failed', reason: 'unexpected_outcome' });
});

test('a malformed import returns all invalid row ordinals and provides no partial plan', () => {
  const row = {
    id: 'public-policy-example',
question: '退款多久能到账？',
group: 'demo',
risk: 'test',
    expectation: { response: 'insufficient_evidence' }
  };
  const raw = JSON.stringify({
    version: metadata.version,
evaluationSet: 'reviewed_same_question_regression',
    samples: [
      { ...row, id: 'answered', expectation: { response: 'answered', evidenceIds: ['faq-exchange-window'], factAlternatives: [['7 天']] } },
      { ...row, id: 'address', expectation: { response: 'address_flow', acceptableOutcomes: ['notice'],fixture: 'empty_session',requiredMessageConcept: '示例订单' } },
      row, row, { ...row, id: 'unknown', adapter: 'external' }, {
      ...row, id: 'incomplete', expectation: { response: 'address_flow' }
    }, { ...row, id: 'invalid-role', role: 'ungraded' }, { ...row,
id: 'invalid-fixture',
expectation: {
      response: 'address_flow', fixture: 'external.js', acceptableOutcomes: ['notice'], requiredMessageConcept: '领取示例订单'
    } }, { ...row,
id: 'invalid-citation',
citationScope: 'any',
expectation: {
      response: 'answered', evidenceIds: ['faq-exchange-window'], factAlternatives: [['7天']]
    } }]
  });
  const sourceSha256 = createHash('sha256').update(raw).digest('hex');
  expect(parsePolicyRegressionPlan(raw, { ...metadata, sourceSha256 })).toEqual({ success: false,
issues: [
    { line: 4, code: 'duplicate_id' },
    { line: 5, code: 'unknown_adapter' },
    { line: 6, code: 'invalid_row' },
    { line: 7, code: 'invalid_row' },
    { line: 8, code: 'invalid_row' },
    { line: 9, code: 'invalid_row' }
  ] });
});

test('the raw source digest, version, applicability, group counts and revision must agree before execution', () => {
  const raw = Buffer.from(JSON.stringify({
    version: metadata.version,
evaluationSet: 'reviewed_same_question_regression',
    samples: [{ id: 'pub1',
question: answeredPolicy.question,
group: 'demo',
risk: 'test',
reviewed: true,
      citationScope: 'visible',
expectation: { response: 'answered', evidenceIds: ['faq-exchange-window'], factAlternatives: [['7天']] } },
    { id: 'pub2',
group: 'demo',
question: '我要改地址',
risk: 'test',
expectation: {
      response: 'address_flow', fixture: 'empty_session', acceptableOutcomes: ['notice'], requiredMessageConcept: '领取示例订单'
    } }]
  }));
  const sourceSha256 = createHash('sha256').update(raw).digest('hex');
  const registered = { ...metadata,
sourceSha256,
coverage: {
    total: 2,
groups: { demo: 2 },
revisions: { revised: 1, unchanged: 1 },
    outcomes: { answered: 1, insufficient_evidence: 0, address_without_session: 1 }
  } };
  expect(parsePolicyRegressionPlan(raw, registered)).toMatchObject({ success: true,
plan: { sourceSha256,
rows: [
    { line: 1, ordinal: 1, revision: 'revised', role: 'required', expectation: { status: 'answered', citationScope: 'visible' } },
    { line: 2, ordinal: 2, revision: 'unchanged', role: 'required', expectation: { status: 'address_without_session' } }
  ] } });
  expect(parsePolicyRegressionPlan(Buffer.concat([raw, Buffer.from(' ')]), registered)).toEqual({
    success: false, issues: [{ line: 0, code: 'invalid_digest' }]
  });
  expect(parsePolicyRegressionPlan(raw, { ...registered, coverage: { ...registered.coverage, total: 3 } })).toEqual({
    success: false, issues: [{ line: 0, code: 'coverage_mismatch' }]
  });
});
