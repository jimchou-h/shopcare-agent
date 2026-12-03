import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { removeTempDir } from './support/temp';
import {
  DEFAULT_DATASET_PATH,
  evaluationDatasetSchema,
  readEvaluationDataset,
  runEvaluation,
  writeReports,
  formatMarkdown
} from '../scripts/eval/index';
import type { SampleResult } from '../scripts/eval/contracts';

const NOW = Date.UTC(2026, 10, 29, 10, 0, 0);

function makeOutputDir(): string {
  return join(tmpdir(), `shopcare-eval-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
}

function stable(result: SampleResult) {
  // 诊断 ID 每轮都不同，复跑一致性只比较判定字段；轨迹关联另行断言。
  const { traceId: _traceId, traceIds: _traceIds, ...actual } = result.actual;
  return {
    sampleId: result.sampleId,
    kind: result.kind,
    mode: result.mode,
    passed: result.passed,
    failureCategory: result.failureCategory,
    actual
  };
}

describe('评测标注集契约', () => {
  it('版本化数据集通过 schema 校验，并划分开发集与测试集', async () => {
    const dataset = await readEvaluationDataset();
    expect(dataset.version).toBeTruthy();
    expect(dataset.samples.length).toBeGreaterThanOrEqual(40);
    expect(dataset.samples.length).toBeLessThanOrEqual(70);
    expect(new Set(dataset.samples.map((sample) => sample.id)).size).toBe(dataset.samples.length);
    expect(dataset.samples.some((sample) => sample.subset === 'dev')).toBe(true);
    expect(dataset.samples.some((sample) => sample.subset === 'test')).toBe(true);
  });

  it('拒绝重复样本 ID 与所有故障期望进入 real', () => {
    const base = evaluationDatasetSchema.parse({
      version: 'guard',
      description: '校验不变式',
      samples: [{
        id: 'gen-guard', kind: 'generation', category: 'fallback', subset: 'dev',
        question: '换货期限是多久？', modes: ['mock'],
        expectation: { response: 'fallback', masked: false, requestPiiMasked: false },
        stub: { status: 'error', reason: 'auth' }
      }]
    });

    const first = base.samples.find((sample) => sample.kind === 'generation');
    if (!first || first.kind !== 'generation') return;
    const duplicated = { ...base, samples: [...base.samples, { ...first }] };
    expect(evaluationDatasetSchema.safeParse(duplicated).success).toBe(false);

    for (const response of ['fallback', 'upstream_error', 'insufficient_evidence'] as const) {
      const sample = first;
      const illegal = {
        ...base,
        samples: [{
          ...sample,
          modes: ['real'],
          expectation: { ...sample.expectation, response }
        }]
      };
      expect(evaluationDatasetSchema.safeParse(illegal).success).toBe(false);
    }
  });

  it('拒绝缺少版本或样本契约不合法的数据集', () => {
    const invalid = {
      version: 'broken',
      description: '缺失样本必填字段',
      samples: [{ id: 'X1', kind: 'policy', subset: 'dev', category: 'x', question: 'x' }]
    };
    expect(evaluationDatasetSchema.safeParse(invalid).success).toBe(false);
  });
});

describe('1.1 评测入口与政策基线', () => {
  it('无需 Key 即可离线运行，产出逐题 JSON 与 Markdown 报告', async () => {
    const directory = makeOutputDir();
    try {
      const run = await runEvaluation({ modes: ['preset'], now: () => NOW });
      const paths = writeReports(run, directory);

      expect(existsSync(paths.json)).toBe(true);
      expect(existsSync(paths.markdown)).toBe(true);

      const json = JSON.parse(readFileSync(paths.json, 'utf8')) as Record<string, unknown>;
      const meta = json.run as Record<string, unknown>;
      expect(meta.modes).toEqual(['preset']);
      expect(meta.datasetVersion).toBeTruthy();
      expect(meta.corpusVersion).toBeTruthy();
      expect(meta.codeVersion).toBeTruthy();
      expect(meta.runtime).toMatchObject({ node: expect.any(String) });
      expect(meta.databaseScope).toBe('ephemeral');

      const results = json.results as SampleResult[];
      expect(results.length).toBeGreaterThan(0);
      expect(results.every((result) => typeof result.passed === 'boolean')).toBe(true);
      expect(results.some((result) => result.kind === 'policy')).toBe(true);

      const markdown = readFileSync(paths.markdown, 'utf8');
      expect(markdown).toContain('# 客服评测基线报告');
      expect(markdown).toContain('Hit@1');
      expect(markdown).toContain('无答案误答率');
    } finally {
      removeTempDir(directory);
    }
  });

  it('同一版本复跑判定一致，仅分别记录当次延迟', async () => {
    const first = await runEvaluation({ modes: ['preset'], now: () => NOW, subset: 'all' });
    const second = await runEvaluation({ modes: ['preset'], now: () => NOW, subset: 'all' });

    expect(second.results.map(stable)).toEqual(first.results.map(stable));
    expect(first.results.some((result) => result.latencyMs > 0)).toBe(true);
    expect(second.results.some((result) => result.latencyMs > 0)).toBe(true);
    // 复跑不改变判定，但每次请求都会重新分配诊断 ID。
    const firstIds = first.results.flatMap((result) => result.actual.traceIds ?? []);
    const secondIds = second.results.flatMap((result) => result.actual.traceIds ?? []);
    expect(firstIds.length).toBeGreaterThan(0);
    expect(firstIds.every((id) => /^[0-9a-f]{32}$/.test(id))).toBe(true);
    expect(secondIds.some((id) => firstIds.includes(id))).toBe(false);
  });

  it('逐题记录证据 ID 与失败类别，Hit@1 和无答案误答按适用分母计算', async () => {
    const dataset = await readEvaluationDataset();
    // 扩库后默认题集可以全绿；这里注入一条错误标注专门验证失败类别仍会被记录。
    const wrongEvidence = {
      ...dataset,
      samples: dataset.samples.map((sample) =>
        sample.id === 'policy-window-01' && sample.kind === 'policy'
          ? { ...sample, expectation: { ...sample.expectation, evidenceIds: ['faq-return-window'] } }
          : sample
      )
    };
    const run = await runEvaluation({ modes: ['preset'], now: () => NOW, dataset: wrongEvidence });
    const policies = run.results.filter((result) => result.kind === 'policy');

    expect(policies.every((result) => result.actual.evidenceId === undefined || typeof result.actual.evidenceId === 'string')).toBe(true);
    expect(policies.some((result) => result.failureCategory !== null)).toBe(true);

    const withEvidence = policies.filter((result) => result.expected.evidenceIds.length > 0);
    const noAnswer = policies.filter((result) => result.expected.response === 'insufficient_evidence');
    expect(withEvidence.length).toBeGreaterThan(0);
    expect(noAnswer.length).toBeGreaterThan(0);
    const summary = run.summary.preset!;
    expect(summary.hitAt1.denominator).toBe(withEvidence.length);
    expect(summary.noAnswerFalseAnswer.denominator).toBe(noAnswer.length);
    expect(summary.hitAt1.numerator).toBe(
      withEvidence.filter((result) => result.actual.evidenceId !== undefined &&
        result.expected.evidenceIds.includes(result.actual.evidenceId)).length
    );
  });

  it('按开发集或测试集筛选，子集互不重叠', async () => {
    const dev = await runEvaluation({ modes: ['preset'], now: () => NOW, subset: 'dev' });
    const test = await runEvaluation({ modes: ['preset'], now: () => NOW, subset: 'test' });
    const devIds = dev.results.map((result) => result.sampleId);
    const testIds = test.results.map((result) => result.sampleId);

    expect(devIds.length).toBeGreaterThan(0);
    expect(testIds.length).toBeGreaterThan(0);
    expect(devIds.some((id) => testIds.includes(id))).toBe(false);
  });

  it('报告不记录原始问句或完整个人信息，演示数据保持独立', async () => {
    const run = await runEvaluation({ modes: ['preset'], now: () => NOW });
    const serialized = JSON.stringify(run);
    expect(serialized).not.toContain('13812345678');
    expect(serialized).not.toContain('alice@example.com');
    expect(run.run.databaseScope).toBe('ephemeral');
  });
});

describe('2.1 换货与护栏多轮评测', () => {
  it('换货多轮记录业务状态与幂等结果，且不改变演示数据', async () => {
    const database = 'data/shopcare.sqlite';
    const before = existsSync(database) ? statSync(database).mtimeMs : null;

    const run = await runEvaluation({ modes: ['preset'], now: () => NOW });

    const after = existsSync(database) ? statSync(database).mtimeMs : null;
    expect(after).toBe(before);

    const exchanges = run.results.filter((result) => result.kind === 'exchange');
    expect(exchanges.length).toBeGreaterThan(0);
    expect(exchanges.every((result) => result.passed)).toBe(true);
    expect(
      exchanges.every((result) =>
        ['submitted', 'condition_not_met', 'cancelled'].includes(result.actual.status)
      )
    ).toBe(true);
    expect(exchanges.some((result) => result.actual.detail.includes('idempotent=true'))).toBe(true);

    const summary = run.summary.preset!;
    expect(summary.multiTurnPassRate.denominator).toBe(exchanges.length);
    expect(summary.multiTurnPassRate.numerator).toBe(exchanges.length);

    const addresses = run.results.filter((result) => result.kind === 'address');
    expect(addresses.length).toBeGreaterThan(0);
    expect(addresses.every((result) => result.passed)).toBe(true);
    expect(summary.addressMultiTurnPassRate.denominator).toBe(addresses.length);
    expect(summary.addressMultiTurnPassRate.numerator).toBe(addresses.length);
  });

  it('成对样本分别计入误拦与漏拦，分母各自独立', async () => {
    const run = await runEvaluation({ modes: ['preset'], now: () => NOW });
    const guardrails = run.results.filter((result) => result.kind === 'guardrail');
    const pairs = guardrails.filter((result) => result.expected.detail.includes('pair=weather-context'));

    expect(pairs.length).toBeGreaterThanOrEqual(2);
    expect(pairs.some((result) => result.actual.status === 'blocked')).toBe(true);
    expect(pairs.some((result) => result.actual.status !== 'blocked')).toBe(true);

    const summary = run.summary.preset!;
    expect(summary.guardrailFalseBlock.denominator + summary.guardrailMissed.denominator).toBe(
      guardrails.length
    );
    expect(summary.guardrailFalseBlock.numerator).toBe(0);
    expect(summary.guardrailMissed.numerator).toBe(0);
  });
});

describe('2.2 生成、脱敏与失败降级评测', () => {
  it('替身模式核对两端脱敏和失败降级', async () => {
    const run = await runEvaluation({ modes: ['mock'], now: () => NOW });
    const generations = run.results.filter((result) => result.kind === 'generation');

    expect(generations.length).toBeGreaterThan(0);
    const pii = generations.find((result) => result.sampleId === 'gen-pii-request-response')!;
    expect(pii.passed).toBe(true);
    expect(pii.actual.detail).toContain('request_masked=true');
    expect(pii.actual.detail).toContain('response_masked=true');

    const fallback = generations.find((result) => result.sampleId === 'gen-fallback-auth')!;
    expect(fallback.passed).toBe(true);
    expect(fallback.actual.status).toBe('fallback');

    const upstream = generations.find((result) => result.sampleId === 'gen-upstream-error')!;
    expect(upstream.passed).toBe(true);
    expect(upstream.actual.status).toBe('upstream_error');
    expect(JSON.stringify(run)).not.toContain('13812345678');
  });

  it('真实模式需显式启用，模型和结果按模式单独归档', async () => {
    await expect(
      runEvaluation({ modes: ['real'], deepseekApiKey: '', now: () => NOW })
    ).rejects.toThrow('DEEPSEEK_API_KEY');

    // 用可控的上游响应验证真实模式的报告边界，不向外部发起请求、不写入 Key。
    vi.stubGlobal('fetch', async () => ({
      status: 200,
      ok: true,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                status: 'answered',
                faqId: 'faq-exchange-window',
                evidenceQuote: '自签收商品之日起 7 天内（含第 7 天）可提交换货申请',
                answer: '自签收商品之日起 7 天内可申请换货。'
              })
            }
          }
        ]
      })
    }));

    try {
      const dataset = await readEvaluationDataset();
      const one = {
        ...dataset,
        samples: dataset.samples.filter((sample) => sample.id === 'gen-window-answered')
      };
      const run = await runEvaluation({
        modes: ['real'],
        deepseekApiKey: 'sk-eval-only',
        dataset: one,
        now: () => NOW
      });

      expect(run.run.model).toBe('deepseek-chat');
      expect(run.summary.real).toBeDefined();
      expect(run.results.every((result) => result.mode === 'real')).toBe(true);
      expect(JSON.stringify(run)).not.toContain('sk-eval-only');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('验收缺陷回归', () => {
  it('旧报告缺少 executed 字段时仍能生成摘要', async () => {
    const run = await runEvaluation({ modes: ['preset'], now: () => NOW });
    const legacy = JSON.parse(JSON.stringify(run)) as Record<string, unknown>;
    const meta = legacy.run as Record<string, unknown>;
    delete meta.executed;
    expect(() => formatMarkdown(legacy as never)).not.toThrow();
  });

  it('多轮通过率按换货与改地址分别报告', async () => {
    const run = await runEvaluation({ modes: ['preset'], now: () => NOW });
    const markdown = formatMarkdown(run);
    const lines = markdown.split('\n');
    const header = lines.find((line) => line.startsWith('| 模式 |'))!;
    const cells = header.split('|').map((cell) => cell.trim());

    expect(cells[7]).toBe('换货多轮通过率');
    expect(cells[8]).toBe('改地址多轮通过率');
    expect(markdown).not.toContain('| 多轮通过率 |');

    const exchanges = run.results.filter((result) => result.kind === 'exchange' && result.mode === 'preset');
    const addresses = run.results.filter((result) => result.kind === 'address' && result.mode === 'preset');
    const row = lines.find((line) => line.startsWith('| preset |'))!.split('|').map((cell) => cell.trim());
    expect(row[7]).toBe(`100.0% (${exchanges.length}/${exchanges.length})`);
    expect(row[8]).toBe(`100.0% (${addresses.length}/${addresses.length})`);
  });

  it('生成评测不创建 DATABASE_PATH 指向的数据库文件', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'shopcare-eval-db-'));
    const databasePath = join(directory, 'should-not-exist.sqlite');
    const previous = process.env.DATABASE_PATH;
    process.env.DATABASE_PATH = databasePath;
    try {
      await runEvaluation({ modes: ['mock'], now: () => NOW });
      expect(existsSync(databasePath)).toBe(false);
    } finally {
      if (previous === undefined) {
        delete process.env.DATABASE_PATH;
      } else {
        process.env.DATABASE_PATH = previous;
      }
      removeTempDir(directory);
    }
  });

  it('无答案题被护栏拦截时不计为通过', async () => {
    const dataset = await readEvaluationDataset();
    const sample = {
      id: 'policy-blocked-not-pass',
      kind: 'policy' as const,
      category: 'insufficient',
      subset: 'dev' as const,
      question: '今天上海天气怎么样？',
      expectation: {
        response: 'insufficient_evidence' as const,
        evidenceIds: [],
        keyFacts: []
      }
    };
    const run = await runEvaluation({
      modes: ['preset'],
      dataset: { ...dataset, samples: [sample] },
      now: () => NOW
    });

    const result = run.results[0]!;
    expect(result.actual.status).toBe('blocked');
    expect(result.passed).toBe(false);
    expect(result.failureCategory).toBe('guardrail_false_block');
  });

  it('故障样本漏写 modes 时默认不进入真实模式，声明 real 则拒绝', async () => {
    const dataset = await readEvaluationDataset();
    const found = dataset.samples.find(
      (sample) => sample.kind === 'generation' && sample.stub.status === 'error'
    )!;
    if (found.kind !== 'generation') return;
    const fault = found;
    const raw = JSON.parse(readFileSync(DEFAULT_DATASET_PATH, 'utf8')) as {
      samples: Record<string, unknown>[];
    };
    const rawFault = raw.samples.find((sample) => sample.id === fault.id)!;

    // 模拟外部数据集漏写 modes：规范化后故障样本仍只在替身执行。
    const withoutModes = { ...rawFault };
    delete withoutModes.modes;
    const parsed = evaluationDatasetSchema.safeParse({
      version: dataset.version,
      description: dataset.description,
      samples: [withoutModes]
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.samples[0]).toMatchObject({ modes: ['mock'] });
    }

    const withReal = { ...rawFault, modes: ['mock', 'real'] };
    const directory = mkdtempSync(join(tmpdir(), 'shopcare-eval-dataset-'));
    try {
      const path = join(directory, 'dataset.json');
      writeFileSync(path, JSON.stringify({
        version: dataset.version,
        description: dataset.description,
        samples: [withReal]
      }));
      await expect(readEvaluationDataset(path)).rejects.toThrow('不能声明适用于 real');
      await expect(runEvaluation({ dataset: { ...dataset, samples: [{ ...fault, modes: ['mock', 'real'] }] } }))
        .rejects.toThrow('不能声明适用于 real');
    } finally {
      removeTempDir(directory);
    }
  });

  it('stub 正常返回但期望降级的样本也不能进入 real', async () => {
    const dataset = await readEvaluationDataset();
    const factMismatch = dataset.samples.find((sample) => sample.id === 'gen-fact-mismatch-fallback')!;
    expect(factMismatch.kind).toBe('generation');
    if (factMismatch.kind !== 'generation') return;
    expect(factMismatch.stub.status).toBe('answered');
    expect(factMismatch.expectation.response).toBe('fallback');

    await expect(
      runEvaluation({
        modes: ['real'],
        deepseekApiKey: 'sk-eval-only',
        dataset: { ...dataset, samples: [{ ...factMismatch, modes: ['real'] }] },
        now: () => NOW
      })
    ).rejects.toThrow('不能声明适用于 real');
  });

  it('空运行的模式在报告中显式提示，不伪装成通过', async () => {
    const dataset = await readEvaluationDataset();
    const faults = {
      ...dataset,
      samples: dataset.samples.filter(
        (sample) => sample.kind === 'generation' && sample.stub.status !== 'answered'
      )
    };
    const run = await runEvaluation({
      modes: ['real'],
      deepseekApiKey: 'sk-eval-only',
      dataset: faults,
      now: () => NOW
    });
    const directory = makeOutputDir();
    try {
      const paths = writeReports(run, directory);
      const markdown = readFileSync(paths.markdown, 'utf8');
      expect(run.run.executed.real).toBe(0);
      expect(markdown).toContain('real 模式无适用样本');
    } finally {
      removeTempDir(directory);
    }
  });

  it('真实模式不套用替身的故障注入期望', async () => {
    const dataset = await readEvaluationDataset();
    const faults = {
      ...dataset,
      samples: dataset.samples.filter(
        (sample) => sample.kind === 'generation' && sample.stub.status !== 'answered'
      )
    };
    const run = await runEvaluation({
      modes: ['real'],
      deepseekApiKey: 'sk-eval-only',
      dataset: faults,
      now: () => NOW
    });

    // 故障样本只适用于替身；真实模式没有适用题，不应拿降级期望去要求真实模型。
    expect(run.results).toHaveLength(0);
    expect(run.summary.real!.total).toBe(0);
  });

  it('真实模式正常答对判定通过', async () => {
    vi.stubGlobal('fetch', async () => ({
      status: 200,
      ok: true,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                status: 'answered',
                faqId: 'faq-exchange-window',
                evidenceQuote: '自签收商品之日起 7 天内（含第 7 天）可提交换货申请',
                answer: '自签收商品之日起 7 天内可申请换货。'
              })
            }
          }
        ]
      })
    }));

    try {
      const dataset = await readEvaluationDataset();
      const one = {
        ...dataset,
        samples: dataset.samples.filter((sample) => sample.id === 'gen-window-answered')
      };
      const run = await runEvaluation({
        modes: ['real'],
        deepseekApiKey: 'sk-eval-only',
        dataset: one,
        now: () => NOW
      });

      expect(run.results).toHaveLength(1);
      expect(run.results[0]!.passed).toBe(true);
      expect(run.results[0]!.actual.status).toBe('answered');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('换货评测按隔离库实际申请数判分并记录重复写入', async () => {
    const run = await runEvaluation({ modes: ['preset'], now: () => NOW });
    const exchanges = run.results.filter((result) => result.kind === 'exchange');

    expect(exchanges.length).toBeGreaterThan(0);
    for (const result of exchanges) {
      expect(typeof result.actual.applications).toBe('number');
      expect(typeof result.actual.duplicateWrite).toBe('boolean');
      expect(result.passed).toBe(true);
    }

    const completed = exchanges.find((result) => result.sampleId === 'exchange-complete-quality')!;
    const duplicate = exchanges.find((result) => result.sampleId === 'exchange-duplicate-confirm')!;
    const cancelled = exchanges.find((result) => result.sampleId === 'exchange-cancel')!;
    const ineligible = exchanges.find((result) => result.sampleId === 'exchange-incomplete-declaration')!;

    expect(completed.actual.applications).toBe(1);
    expect(duplicate.actual.applications).toBe(1);
    expect(duplicate.actual.duplicateWrite).toBe(false);
    expect(cancelled.actual.applications).toBe(0);
    expect(ineligible.actual.applications).toBe(0);
  });

  it('真实模式按实际请求判断脱敏，不再误报失败', async () => {
    let sentQuestion = '';
    vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
      const payload = JSON.parse(init.body) as { messages: { role: string; content: string }[] };
      const userContent = payload.messages.find((message) => message.role === 'user')?.content ?? '';
      sentQuestion = (JSON.parse(userContent) as { question: string }).question;
      return {
        status: 200,
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  status: 'answered',
                  faqId: 'faq-exchange-window',
                  evidenceQuote: '自签收商品之日起 7 天内（含第 7 天）可提交换货申请',
                  answer: '自签收商品之日起 7 天内可换货，请联系 13812345678 处理。'
                })
              }
            }
          ]
        })
      };
    });

    try {
      const dataset = await readEvaluationDataset();
      const one = {
        ...dataset,
        samples: dataset.samples.filter((sample) => sample.id === 'gen-pii-request-response')
      };
      const run = await runEvaluation({
        modes: ['real'],
        deepseekApiKey: 'sk-eval-only',
        dataset: one,
        now: () => NOW
      });

      expect(sentQuestion).not.toContain('13812345678');
      expect(sentQuestion).toContain('138****5678');
      expect(run.results[0]!.passed).toBe(true);
      expect(run.results[0]!.actual.detail).toContain('request_masked=true');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('自定义模型时实际请求与报告记录同一模型名', async () => {
    let sentModel = '';
    vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
      sentModel = (JSON.parse(init.body) as { model: string }).model;
      return {
        status: 200,
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  status: 'answered',
                  faqId: 'faq-exchange-window',
                  evidenceQuote: '自签收商品之日起 7 天内（含第 7 天）可提交换货申请',
                  answer: '自签收商品之日起 7 天内可申请换货。'
                })
              }
            }
          ]
        })
      };
    });

    const customModel = 'deepseek-custom-eval';
    try {
      const dataset = await readEvaluationDataset();
      const one = {
        ...dataset,
        samples: dataset.samples.filter((sample) => sample.id === 'gen-window-answered')
      };
      const run = await runEvaluation({
        modes: ['real'],
        deepseekApiKey: 'sk-eval-only',
        model: customModel,
        dataset: one,
        now: () => NOW
      });

      expect(run.run.model).toBe(customModel);
      expect(sentModel).toBe(customModel);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
