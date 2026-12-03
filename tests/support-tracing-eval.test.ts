import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  formatMarkdown,
  runEvaluation,
  writeReports
} from '../scripts/eval/index';
import { evaluationDatasetSchema } from '../scripts/eval/contracts';

const NOW = Date.UTC(2026, 11, 2, 10, 0, 0);

/** 一个带失败样本的数据集：政策题引用错误、脱敏题不通过（不会发出请求）。 */
function dataset() {
  return evaluationDatasetSchema.parse({
    version: 'trace-dev',
    description: '追踪联动验收',
    samples: [
      {
        id: 'policy-wrong-evidence',
        kind: 'policy',
        category: 'policy',
        subset: 'dev',
        question: '换货期限是多久？',
        expectation: {
          response: 'answered',
          evidenceIds: ['faq-exchange-shipping'],
          keyFacts: []
        }
      },
      {
        id: 'redaction-broken',
        kind: 'redaction',
        category: 'guardrail',
        subset: 'dev',
        boundary: 'model_request',
        piiType: 'phone',
        original: '13812345678',
        expected: '13800005678'
      }
    ]
  });
}

describe('评测与追踪联动', () => {
  it('逐题结果带 Trace ID，报告可按 ID 找到证据判定', async () => {
    const outputDir = mkdtempSync(join(tmpdir(), 'shopcare-trace-eval-'));
    const run = await runEvaluation({
      dataset: dataset(),
      modes: ['preset'],
      now: () => NOW
    });

    const policy = run.results.find((result) => result.sampleId === 'policy-wrong-evidence')!;
    // 该题引用错误必然失败，但仍应采集到轨迹，方便回查为什么选错。
    expect(policy.passed).toBe(false);
    expect(policy.actual.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(policy.actual.traceIds).toEqual([policy.actual.traceId]);

    const record = run.traces?.find((trace) => trace.traceId === policy.actual.traceId);
    expect(record).toBeDefined();
    expect(record!.route).toBe('chat');
    const retrieval = record!.spans.find((span) => span.name === 'retrieval.candidates');
    expect(retrieval?.attributes.actualRoute).toBe('rule');
    const evidence = record!.spans.find((span) => span.name === 'evidence.decision');
    expect(evidence?.attributes.decision).toBe('accepted');
    expect(evidence?.attributes.evidenceId).toBe('faq-exchange-window');

    // 只做本地规则校验、没有发出请求的样本没有 Trace ID，报告明确写「未采集」。
    const redaction = run.results.find((result) => result.sampleId === 'redaction-broken')!;
    expect(redaction.actual.traceId).toBeUndefined();
    const markdown = formatMarkdown(run);
    expect(markdown).toContain(policy.actual.traceId!);
    expect(markdown).toContain('未采集');
    // 尾部说明不能宣称每条结果都有 Trace ID，否则与未发请求的样本矛盾。
    expect(markdown).toContain('发出过请求的样本');

    const paths = writeReports(run, outputDir);
    expect(paths.traces).toBeTruthy();
    expect(existsSync(paths.traces!)).toBe(true);
    const traces = JSON.parse(readFileSync(paths.traces!, 'utf8')) as Array<{ traceId: string }>;
    expect(traces.some((trace) => trace.traceId === policy.actual.traceId)).toBe(true);
    // 轨迹里不出现问句原文与证件/手机号等个人信息。
    const raw = readFileSync(paths.traces!, 'utf8');
    expect(raw).not.toContain('换货期限是多久');
    expect(raw).not.toContain('13812345678');
  });
});
