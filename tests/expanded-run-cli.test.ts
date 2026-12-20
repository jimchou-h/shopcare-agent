import { describe, expect, it, vi } from 'vitest';
import { runEvalEntry } from '../scripts/eval/promptfoo/entry';
import { parsePromptfooArgs } from '../scripts/eval/promptfoo/run';

describe('公开扩展评测入口', () => {
  it('选择扩展版本时，缺省套件等于 all，rag 与 policy 共用套件', () => {
    expect(parsePromptfooArgs(['--profile=expanded-v1'])).toMatchObject({
      profile: 'expanded-v1',
      suite: 'all',
      suiteExplicit: false
    });
    expect(parsePromptfooArgs(['--profile=expanded-v1', '--suite=all'])).toMatchObject({
      profile: 'expanded-v1',
      suite: 'all',
      suiteExplicit: true
    });
    expect(parsePromptfooArgs(['--profile=expanded-v1', '--suite=rag'])).toEqual(
      parsePromptfooArgs(['--profile=expanded-v1', '--suite=policy'])
    );
  });

  it.each([
    { argv: ['--profile=unknown'], reason: /未知.*版本/ },
    { argv: ['--profile=expanded-v1', '--profile=expanded-v1'], reason: /重复.*版本/ },
    { argv: ['--profile=expanded-v1', '--list'], reason: /不能混用/ },
    {
      argv: [
        '--profile=expanded-v1',
        '--collection=regression',
        '--group=daily-policy-holdout',
        '--version=daily-policy-holdout-v002'
      ],
      reason: /不能混用/
    },
    { argv: ['--profile=expanded-v1', '--dataset=old.json'], reason: /旧评测参数已移除/ }
  ])('执行前拒绝错误选择 $argv', async ({ argv, reason }) => {
    const modern = vi.fn(async () => undefined);
    await expect(runEvalEntry(argv, { modern })).rejects.toThrow(reason);
    expect(modern).not.toHaveBeenCalled();
  });
});
