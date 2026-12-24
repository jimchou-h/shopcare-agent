import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readIntentDataset } from '../scripts/eval/promptfoo/dataset';
import { runEvalEntry } from '../scripts/eval/promptfoo/entry';
import { loadExpandedIntent, loadExpandedPolicy } from '../scripts/eval/promptfoo/expanded-data';
import { loadSuite } from '../scripts/eval/promptfoo/public-data';
import { buildPromptfooRealPlan, runPromptfooEval } from '../scripts/eval/promptfoo/run';
import { externalPlanDigest } from '../scripts/eval/external-call-guard';
import { removeTempDir } from './support/temp';

vi.mock('../scripts/eval/promptfoo/expanded-data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../scripts/eval/promptfoo/expanded-data')>()),
  loadExpandedIntent: vi.fn(),
  loadExpandedPolicy: vi.fn()
}));

const intentLoader = vi.mocked(loadExpandedIntent);
const policyLoader = vi.mocked(loadExpandedPolicy);
const profile = '--profile=expanded-v1';

afterEach(() => {
  vi.resetAllMocks();
});

describe('公开扩展集执行前检查', () => {
  it('清单保留快速集，只有两套数据均冻结才公开扩展版本', async () => {
    const print = vi.spyOn(console, 'log').mockImplementation(() => {});
    const modern = vi.fn(async () => undefined);
    const actual = await vi.importActual<typeof import('../scripts/eval/promptfoo/expanded-data')>('../scripts/eval/promptfoo/expanded-data');
    intentLoader.mockImplementation(actual.loadExpandedIntent);
    policyLoader.mockImplementation(actual.loadExpandedPolicy);
    policyLoader.mockImplementationOnce(() => {
      throw new Error('manifest.json 尚未冻结');
    });
    await runEvalEntry(['--list'], { modern });
    expect(JSON.parse(print.mock.calls[0]![0] as string).development).toMatchObject({
      'intent-dev-v1': { total: 15 },
      'policy-groups-v1': { total: 12 }
    });
    expect(JSON.parse(print.mock.calls[0]![0] as string).development['expanded-v1']).toBeUndefined();
    await runEvalEntry(['--list'], { modern });
    expect(JSON.parse(print.mock.calls[1]![0] as string).development['expanded-v1']).toEqual({
      intent: { core: 50, near_neighbor: 50, total: 100 },
      policy: { answered: 75, no_evidence: 24, diagnosis: 1, total: 100 }
    });
    expect(modern).not.toHaveBeenCalled();
    print.mockRestore();
  });

  it('混合批次一次定位两处错误并且没有结果目录', async () => {
    intentLoader.mockImplementation(() => {
      throw new Error('intent.json 第3行 id 重复于第1行');
    });
    policyLoader.mockImplementation(() => {
      throw new Error('policy.json 第4行 expectation.evidenceIds');
    });
    const dir = mkdtempSync(join(tmpdir(), 'shopcare-expanded-preflight-'));
    try {
      await expect(runPromptfooEval([profile, '--run-id=mixed', `--out=${dir}`])).rejects.toThrow(
        /intent\.json 第3行 id 重复于第1行.*policy\.json 第4行 expectation\.evidenceIds/
      );
      expect(existsSync(join(dir, 'mixed'))).toBe(false);
    } finally {
      removeTempDir(dir);
    }
  });

  it('按版本冻结的 100 题预检预算，99 次零调用、100 次可交给本地替身', async () => {
    const base = (await readIntentDataset()).samples.find((sample) => sample.expectation.label === 'policy')!;
    intentLoader.mockReturnValue({
      samples: Array.from({ length: 100 }, (_, index) => ({
        ...base,
        id: `intent-budget-${index}`,
        group: index < 50 ? 'core' : 'near_neighbor'
      })),
      fixtures: { version: 'intent-fixtures-expanded-v1', description: '合成预算替身', responses: [] },
      pairs: []
    });
    const dir = mkdtempSync(join(tmpdir(), 'shopcare-expanded-budget-'));
    const fetchImpl: typeof fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: '{"intent":"policy"}' } }]
          }),
          { headers: { 'content-type': 'application/json' } }
        )
    );
    const deps = { fetchImpl, env: { DEEPSEEK_API_KEY: 'test-only-key' } };
    // 摘要必须按 mock 后的 100 条合成样本计算；真实公开集的 15 题会得到不同的数据集摘要。
    const expanded = await import('../scripts/eval/promptfoo/expanded-data');
    const suite = await loadSuite('intent', expanded);
    const planDigest = (maxCalls: number) => externalPlanDigest(buildPromptfooRealPlan(suite, {
      suite: 'intent',
      model: 'deepseek-chat',
      maxCalls,
      confirmBudget: true
    }));
    const argv = [
      profile,
      '--suite=intent',
      '--mode=real',
      '--model=deepseek-chat',
      '--confirm-budget',
      `--out=${dir}`
    ];
    try {
      await expect(runPromptfooEval([
        ...argv, '--max-calls=99', `--confirm-digest=${planDigest(99)}`, '--run-id=too-small'
      ], deps)).rejects.toThrow(
        /预算不足.*100/
      );
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(existsSync(join(dir, 'too-small'))).toBe(false);
      await expect(runPromptfooEval([
        ...argv, '--max-calls=100', `--confirm-digest=${planDigest(100)}`
      ], deps)).resolves.toMatchObject({
        suite: 'intent',
        real: { planned: 100, calls: 100, maxCalls: 100 }
      });
      expect(fetchImpl).toHaveBeenCalledTimes(100);
      expect(policyLoader).not.toHaveBeenCalled();
    } finally {
      removeTempDir(dir);
    }
  }, 60_000);
});
