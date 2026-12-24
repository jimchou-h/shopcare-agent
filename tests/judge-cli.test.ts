import { it, expect, vi } from 'vitest';
import { buildJudgeExternalPlan, runJudge } from '../scripts/eval/promptfoo/judge-cli.js';
import { planReview } from '../scripts/eval/promptfoo/judge-review.js';
import { RUBRIC_VERSION } from '../scripts/eval/promptfoo/judge-rubric.js';
import { externalPlanDigest } from '../scripts/eval/external-call-guard.js';
import { mkdtempSync , readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempDir } from './support/temp.js';

const args = ['--run-id=sample','--set=calibration-v1','--judge-model=deepseek-chat'];
const execute = ['--confirm-judge-budget','--confirm-labels','--max-calls=28'];
const rows = ['003','007','008','009','012','020','021','044','049','053','059','064','078','079'].map((id) => ({
  sampleId: `policy-expanded-${id}`,
automatic: 'needs_review',
  input: { question: '示例',answer: '脱敏正文',context: ['政策'] }
}));
const replay = { rows, excluded: [], total: 14, generationModel: 'deepseek-chat', evidenceSource: 'verified-evidence-digest', digest: 'example' };
const unifiedDigest = (input: { set?: 'review' | 'calibration-v1'; model?: string; maxCalls: number }) => {
  const set = input.set ?? 'calibration-v1';
  const model = input.model ?? 'deepseek-chat';
  const plan = planReview(replay as unknown as Parameters<typeof planReview>[0], set, model, RUBRIC_VERSION);
  return externalPlanDigest(buildJudgeExternalPlan({ runId: 'sample', set, model, plan, maxCalls: input.maxCalls }));
};
it('无授权、标签未确认、换批、预算不足或未通过校准均不外呼', async () => {
  const fetchImpl = vi.fn();
  const deps = { load: () => replay, apiKey: 'fake', fetchImpl };
  const preview = await runJudge(args,deps);
  expect(preview).toMatchObject({ planned: 28, calls: 0, estimatedUsd: null, confirmDigest: null });
  expect((await runJudge([...args,'--max-calls=28'],deps)).confirmDigest).toBe(unifiedDigest({ maxCalls: 28 }));
  expect(await runJudge([...args.slice(0,2),'--judge-model=deepseek-v4-pro'],deps))
    .toMatchObject({ calls: 0,estimatedUsd: 0.077616,cost: null });
  expect(JSON.stringify(preview)).not.toContain('脱敏正文');
  const approve = `--approve-digest=${preview.digest}`;
  const unified = `--confirm-digest=${unifiedDigest({ maxCalls: 28 })}`;
  for (const flags of [
    [...execute],
    [...execute, approve],
    [...execute, approve, `--confirm-digest=${'0'.repeat(24)}`],
    [...execute.slice(0,2), `--confirm-digest=${unifiedDigest({ maxCalls: 27 })}`, '--max-calls=27'],
    [...execute, approve, unified, '--max-calls=27'],
    [execute[0]!, execute[2]!, approve, unified]
  ]) {
    await expect(runJudge([...args,...flags],deps)).rejects.toThrow();
  }
  const review = args.map((a) => (a === '--set=calibration-v1' ? '--set=review' : a));
  const root = mkdtempSync(join(tmpdir(),'judge-cli-'));
  try {
    const { digest: reviewDigest } = await runJudge(review, { ...deps,root });
    await expect(runJudge([
      ...review,
      `--approve-digest=${reviewDigest}`,
      `--confirm-digest=${unifiedDigest({ set: 'review', maxCalls: 14 })}`,
      '--confirm-judge-budget',
      '--max-calls=14'
    ],{ ...deps,root })).rejects.toThrow('not_calibrated');
  } finally {
    removeTempDir(root);
  }
  expect(fetchImpl).not.toHaveBeenCalled();
});

it('使用原生断言完成校准和复核，模型切换失效，报告不含原文', async () => {
  const root = mkdtempSync(join(tmpdir(),'judge-native-'));
  let calls = 0;
  const fetchImpl = vi.fn<typeof fetch>(async () => {
    const pass = calls++ % 2 === 0;
    const content = JSON.stringify({ pass,score: Number(pass),reason: '原始评语' });
    return Response.json({ choices: [{ message: { content },finish_reason: 'stop' }] });
  });
  const deps = { load: () => replay,root,apiKey: 'fixture-only-key',fetchImpl };
  try {
    const { digest } = await runJudge(args,deps);
    const result = await runJudge([
      ...args,
      ...execute,
      `--approve-digest=${digest}`,
      `--confirm-digest=${unifiedDigest({ maxCalls: 28 })}`
    ],deps);
    expect(result).toMatchObject({ calls: 28,calibration: { adopt: true } });
    if (!('file' in result)) throw new Error('missing_report');
    expect(readFileSync(result.file,'utf8')).not.toMatch(/脱敏正文|原始评语|fixture-only-key/);
    const review = ['--run-id=sample','--set=review','--judge-model=deepseek-chat'];
    const allowed = await runJudge(review,deps);
    expect(allowed).toMatchObject({ ready: true });
    expect(await runJudge([
      ...review,
      `--approve-digest=${allowed.digest}`,
      `--confirm-digest=${unifiedDigest({ set: 'review', maxCalls: 14 })}`,
      '--confirm-judge-budget',
      '--max-calls=14'
    ],deps)).toMatchObject({ calls: 14,valid: 14,calibration: null });
    expect(await runJudge([...review.slice(0,2),'--judge-model=deepseek-v4-pro'],deps))
      .toMatchObject({ ready: false });
    expect(calls).toBe(42);
  } finally {
    removeTempDir(root);
  }
}, 90_000);
