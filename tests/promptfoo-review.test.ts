import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { parsePromptfooArgs, buildPromptfooRealPlan, runPromptfooEval } from '../scripts/eval/promptfoo/run';
import { loadSuite } from '../scripts/eval/promptfoo/public-data';
import { externalPlanDigest } from '../scripts/eval/external-call-guard';
import { createPolicyTransport, readPolicyFixtures } from '../scripts/eval/promptfoo/policy-fixtures';
import { removeTempDir } from './support/temp';
import { redactReviewAnswer } from '../scripts/eval/promptfoo/policy-provider';

it('复核附件遮盖个人信息、订单标识和凭证并保留政策数值', () => {
  const text = redactReviewAnswer(
    '13812345678 SC-123456789012 user@example.org fake-key Bearer abcde sk-test123 7 天',
    'fake-key'
  );
  expect(text).not.toMatch(/13812345678|123456789012|user@|fake-key|abcde|test123/);
  expect(text).toContain('7 天');
});

it('复核开关只接受显式公开真机政策套件', () => {
  for (const args of [[], ['--suite=rag'], ['--suite=intent', '--mode=real'], ['--mode=real']]) {
    expect(() => parsePromptfooArgs([...args, '--review-answers'])).toThrow();
  }
  expect(parsePromptfooArgs(['--mode=real', '--suite=rag']).reviewAnswers).toBeFalsy();
  expect(parsePromptfooArgs(['--mode=real', '--suite=rag', '--review-answers']).reviewAnswers).toBe(true);
});

it('公开政策复核只单独保存脱敏终态，原生记录和报告不含答复', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'review-answers-'));
  const key = 'local-synthetic-review-key';
  const fixtures = await readPolicyFixtures();
  const record = fixtures.responses[0]!.records[0]!;
  if (record.status !== 'answered') throw new Error('fixture changed');
  record.answer = '复核哨兵，签收后 7 天内可以申请换货。';
  const { fetchImpl } = createPolicyTransport(fixtures, { apiKey: key });
  const deps = { env: { DEEPSEEK_API_KEY: key }, fetchImpl };
  const policySuite = await loadSuite('policy');
  const digest = externalPlanDigest(buildPromptfooRealPlan(policySuite, {
    suite: 'policy',
    model: 'deepseek-chat',
    maxCalls: 12,
    confirmBudget: true
  }));
  const args = [
    '--suite=rag',
    '--mode=real',
    '--max-calls=12',
    '--confirm-budget',
    `--confirm-digest=${digest}`,
    '--model=deepseek-chat',
    `--out=${dir}`
  ];
  try {
    await runPromptfooEval([...args, '--run-id=off'], deps);
    expect(existsSync(join(dir, 'off/policy/review-answers.json'))).toBe(false);
    await runPromptfooEval([...args, '--run-id=on', '--review-answers'], deps);
    const file = (name: string) => readFileSync(join(dir, 'on', 'policy', name), 'utf8');
    const review = file('review-answers.json');
    const first = JSON.parse(review).rows[0];
    expect(first.evidenceDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(first.rowDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(review).toContain('复核哨兵');
    expect(review).not.toContain(key);
    expect(review).not.toContain('evidenceQuote');
    for (const name of ['promptfoo-results.json', 'report.json']) expect(file(name)).not.toContain('复核哨兵');
  } finally {
    removeTempDir(dir);
  }
}, 60000);
