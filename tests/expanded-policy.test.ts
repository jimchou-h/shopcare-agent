import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installOfflineFetchGuard } from '../scripts/eval/promptfoo/offline-guard.js';
import { loadExpandedPolicy } from '../scripts/eval/promptfoo/expanded-data';
import { keyFactsMatched } from '../scripts/eval/key-facts';
import { questionDigest } from '../scripts/eval/promptfoo/policy-fixtures';
import { buildPolicyTestSuite } from '../scripts/eval/promptfoo/policy-suite';

process.env.PROMPTFOO_DISABLE_TELEMETRY = '1';
process.env.PROMPTFOO_DISABLE_UPDATE = '1';

describe('扩展政策集冻结边界', () => {
  it('100 题及固定响应完整且组别守恒', () => {
    const { samples, fixtures } = loadExpandedPolicy();
    expect(samples).toHaveLength(100);
    expect(new Set(samples.map((sample) => sample.sampleId)).size).toBe(100);
    expect(samples.filter((sample) => sample.group === 'answered')).toHaveLength(75);
    expect(samples.filter((sample) => sample.group === 'no_evidence')).toHaveLength(24);
    expect(samples.filter((sample) => sample.group === 'diagnosis')).toHaveLength(1);
    expect(fixtures.responses).toHaveLength(100);
  });
});

it('遗漏期限起点或颠倒退货运费承担方不能满足对应事实', () => {
  const { samples } = loadExpandedPolicy();
  const window = samples.find((row) => row.sampleId === 'policy-expanded-002')!;
  const shipping = samples.find((row) => row.sampleId === 'policy-expanded-020')!;
  expect(keyFactsMatched(window.expectation.keyFacts, '换货期限是 7 天。')).toBe(false);
  expect(keyFactsMatched(shipping.expectation.keyFacts, '质量问题退货的往返运费由顾客承担。')).toBe(false);
});

it('拒绝条件反转或漏掉前提不满足对应的完整事实', () => {
  const { samples } = loadExpandedPolicy();
  const cases = [
    ['policy-expanded-005', '影响二次销售支持换货。', '商品不支持换货。'],
    ['policy-expanded-023', '影响二次销售支持无理由退货。', '商品不支持无理由退货。'],
    ['policy-expanded-060', '私自拆修和自然损耗在保修范围。', '自然损耗不在保修范围。'],
    ['policy-expanded-064', '运输损坏适用保修。', '商品不适用保修。']
  ];
  for (const [id, reversed, missing] of cases) {
    const row = samples.find((sample) => sample.sampleId === id)!;
    expect(keyFactsMatched(row.expectation.keyFacts, reversed!)).toBe(false);
    expect(keyFactsMatched(row.expectation.keyFacts, missing!)).toBe(false);
  }
});

it('运费承担方、步骤、时间前提和否定关系不能颠倒或遗漏', () => {
  const { samples } = loadExpandedPolicy();
  const cases: Array<[string, string]> = [
    ['007', '质量问题往返运费由顾客承担。'],
    ['008', '非质量原因寄回运费由商家承担。'],
    ['009', '质量问题往返运费由顾客承担，非质量原因寄回运费由商家承担。'],
    ['019', '无理由退货寄回运费由商家承担。'],
    ['020', '质量问题往返运费由顾客承担。'],
    ['021', '无理由退货寄回运费由商家承担，质量问题往返运费由顾客承担。'],
    ['012', '审核通过后按换货单寄回。'],
    ['018', '无理由退货申请期为 7 天。'],
    ['032', '支持更换账户或提现到银行卡。'],
    ['033', '支持更换账户或提现到银行卡。'],
    ['044', '物流延误后补发或全额退款。'],
    ['049', '发货前可以申请修改。'],
    ['053', '联系承运方改派一定成功。'],
    ['056', '支持更换收件人姓名。']
  ];
  for (const [id, incorrect] of cases) {
    const row = samples.find((sample) => sample.sampleId === `policy-expanded-${id}`)!;
    expect(keyFactsMatched(row.expectation.keyFacts, incorrect), id).toBe(false);
  }
});

it('真实离线链路拦截无法定位的引文并保留失败归因', async ({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), 'expanded-policy-'));
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });
  installOfflineFetchGuard('fixture');
  vi.stubEnv('PROMPTFOO_CONFIG_DIR', root);
  const { samples, fixtures } = loadExpandedPolicy();
  const sample = samples.find((row) => row.sampleId === 'policy-expanded-001')!;
  const altered = structuredClone(fixtures);
  const entry = altered.responses.find(
    (row) => row.match.questionDigest === questionDigest(sample.question)
  )!;
  entry.records = [
    {
      id: 'q1',
      status: 'answered',
      faqId: 'faq-exchange-window',
      evidenceQuote: '不存在于公开政策中的引文',
      answer: '签收后 7 天内可以申请换货。'
    }
  ];
  const { testSuite } = buildPolicyTestSuite([sample], altered);
  const { default: promptfoo } = await import('promptfoo');
  const run = await promptfoo.evaluate(testSuite, { cache: false, maxConcurrency: 1 });
  const result = (await run.toEvaluateSummary()).results[0]!;
  expect(result.success).toBe(false);
  const observation = JSON.parse(String(result.response?.output));
  expect(observation.outputEvents).toContainEqual({ status: 'answered', faqId: 'faq-exchange-window' });
  expect(observation.generationReasonCode).toBe('citation_validation_failed');
}, 60_000);

it('错误引用被判失败，诊断题不计入指标分母', async () => {
  const { policyAssertion } = await import('../scripts/eval/promptfoo/policy-provider');
  const { policyQualityMetrics } = await import('../scripts/eval/promptfoo/policy-metrics');
  const { samples } = loadExpandedPolicy();
  const sample = samples.find((row) => row.group === 'answered')!;
  const wrong = 'faq-synthetic-unknown';
  const observed = {
    runMode: 'fixture',
    status: 'answered',
    httpStatus: 200,
    sourceId: wrong,
    finalSources: [wrong],
    finalSourcesTraceable: false,
    mode: 'generated',
    keyFactsMatched: true,
    quoteLocatable: false,
    generationCalls: 1,
    candidates: [wrong],
    modelInputCandidates: [wrong],
    outputEvents: [{ status: 'answered', faqId: wrong }],
    generationObserved: true,
    modelInputObserved: true,
    validationDiagnostics: [],
    route: 'rrf-rerank',
    degraded: false
  };
  const context = {};
  const result = await policyAssertion(sample, 'fixture')(JSON.stringify(observed), context as never);
  expect((result as { pass: boolean }).pass).toBe(false);
  const metrics = policyQualityMetrics(
    samples.map((row) => ({
      group: row.group,
      expected: row.expectation,
      candidates: [],
      modelInputCandidates: [],
      degraded: true,
      generationObserved: false,
      modelInputObserved: false,
      citationCorrect: false,
      modelCorrectRefusal: false,
      falseRefusal: false,
      noEvidenceFalseAnswer: false
    }))
  );
  expect(metrics.diagnosisExcluded).toBe(1);
  expect(metrics.citationCorrectness.denominator).toBe(75);
  expect(metrics.noEvidenceFalseAnswer.denominator).toBe(24);
});
