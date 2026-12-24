import { describe, expect, it } from 'vitest';
import {
  authorizeExternalPlan,
  externalPlanDigest
} from '../scripts/eval/external-call-guard.js';
import {
  buildTasksRealPlan,
  parseTasksArgs,
  TASKS_DEFAULT_MAX_CALLS
} from '../scripts/eval/tasks/authorization.js';
import { runProcess } from './support/async-process';

const suiteHash = 'a'.repeat(64);

describe('B 2.1 任务真机入口：静态任务计划先授权后读取环境', () => {
  it('默认离线且拒绝真机旗标；--real 需要统一确认参数', () => {
    expect(parseTasksArgs([])).toEqual({ real: false });
    expect(() => parseTasksArgs(['--max-calls=10'])).toThrow('请显式使用 --real');
    expect(() => parseTasksArgs(['--real', '--unknown'])).toThrow('仅支持无参数、--real');
    expect(() => parseTasksArgs(['--real', '--max-calls=0'])).toThrow('--max-calls 需要正整数');
    expect(
      parseTasksArgs([
        '--real',
        '--max-calls=10',
        '--confirm-budget',
        `--confirm-digest=${'b'.repeat(24)}`
      ])
    ).toMatchObject({
      real: true,
      maxCalls: 10,
      confirmArgs: { confirmBudget: true, confirmDigest: 'b'.repeat(24) }
    });
  });

  it('默认沿用 240 上限与真实任务最低需求；缺确认、预算不足或摘要变化均拒绝', () => {
    expect(() => buildTasksRealPlan(parseTasksArgs([]), suiteHash)).toThrow('只有 --real');
    expect(() => buildTasksRealPlan(parseTasksArgs(['--real', '--confirm-budget']), 'not-a-digest'))
      .toThrow('摘要格式无效');

    const built = buildTasksRealPlan(
      parseTasksArgs(['--real', '--confirm-budget']),
      suiteHash,
      { EMBEDDING_MODEL: 'BAAI/bge-large-zh-v1.5', RERANK_MODEL: 'BAAI/bge-reranker-v2-m3' }
    );
    expect(built.maxCalls).toBe(TASKS_DEFAULT_MAX_CALLS);
    expect(built.plan).toMatchObject({
      entry: 'eval:tasks',
      suite: 'shopcare-tasks-v1',
      steps: ['classify', 'embedding', 'rerank', 'generate'],
      candidates: ['current'],
      providers: ['deepseek', 'siliconflow'],
      datasetDigest: suiteHash,
      maxCalls: 240,
      minRequiredCalls: 30
    });
    const digest = externalPlanDigest(built.plan);
    expect(authorizeExternalPlan(built.plan, { ...built.confirmArgs, confirmDigest: digest }).maxCalls).toBe(240);

    expect(() => authorizeExternalPlan(built.plan, built.confirmArgs))
      .toThrowError(expect.objectContaining({ code: 'confirm_digest_required' }));

    const tooLow = buildTasksRealPlan(
      parseTasksArgs(['--real', '--max-calls=29', '--confirm-budget']),
      suiteHash
    );
    expect(() => authorizeExternalPlan(tooLow.plan, {
      ...tooLow.confirmArgs,
      confirmDigest: externalPlanDigest(tooLow.plan)
    })).toThrowError(expect.objectContaining({ code: 'budget_insufficient' }));

    const otherBudget = buildTasksRealPlan(
      parseTasksArgs(['--real', '--max-calls=241', '--confirm-budget']),
      suiteHash
    );
    expect(() => authorizeExternalPlan(otherBudget.plan, {
      ...built.confirmArgs,
      confirmDigest: digest
    })).toThrowError(expect.objectContaining({ code: 'confirm_digest_mismatch' }));

    const otherSuite = buildTasksRealPlan(
      parseTasksArgs(['--real', '--confirm-budget']),
      'c'.repeat(64)
    );
    expect(externalPlanDigest(otherSuite.plan)).not.toBe(digest);
  });

  it('无参数确认运行 pnpm eval:tasks --real 在预检失败且不输出凭证', async () => {
    const result = await runProcess('pnpm', ['eval:tasks', '--real'], {
      cwd: process.cwd(),
      shell: true,
      timeoutMs: 60_000
    });
    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toContain('--confirm-budget');
    expect(`${result.stdout}${result.stderr}`).not.toMatch(/DEEPSEEK_API_KEY|sk-[A-Za-z0-9]/);
  }, 60_000);
});
