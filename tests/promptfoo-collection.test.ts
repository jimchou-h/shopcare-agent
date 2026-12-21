import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { fork, type ChildProcess } from 'node:child_process';
import { runEvalEntry } from '../scripts/eval/promptfoo/entry';

vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(), fork: vi.fn()
}));

const selector = [
  '--collection=regression',
  '--group=daily-policy-holdout',
  '--version=daily-policy-holdout-v002'
];
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('评测集入口', () => {
  it('已启动后子进程中断，保留完整计划分母，不发布部分成绩', async () => {
    vi.stubEnv('SHOPCARE_EVAL_ROOT','synthetic');
    const log = vi.spyOn(console,'log').mockImplementation(() => {});
    const child = new EventEmitter() as ChildProcess;
    child.send = () => {
      child.emit('message',{ planned: 24 });
      child.emit('close',1);
      return true;
    };
    vi.mocked(fork).mockReturnValueOnce(child);
    await expect(runEvalEntry(selector)).rejects.toThrow(/interrupted.*"planned":24,"unverified":24/);
    expect(log).not.toHaveBeenCalled();
  });
  it('公开列表不触发执行，列出原有两个集合', async () => {
    const modern = vi.fn();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await runEvalEntry(['--list'], { modern });
    expect(modern).not.toHaveBeenCalled();
    expect(log.mock.calls.flat().join(' ')).toContain('intent-dev-v1');
    expect(log.mock.calls.flat().join(' ')).toContain('policy-groups-v1');
  });

  it('缺少授权时不能用组名读取私有题', async () => {
    vi.stubEnv('SHOPCARE_EVAL_ROOT', undefined);
    const modern = vi.fn();
    await expect(runEvalEntry(selector, { modern })).rejects.toThrow(/授权/);
    expect(modern).not.toHaveBeenCalled();
  });

  it.each(
    [
      [...selector, '--suite=all'],
      [...selector, '--mode=real'],
      [...selector, '--out=secret-sentinel'],
      [selector[0]!, selector[1]!],
      [...selector, '--version=daily-policy-holdout-v003'],
      ['--collection=holdout', ...selector.slice(1)],
      ['--version=secret-sentinel'],
      ['--list', '--real']
    ].map((args) => ({ args }))
  )('拒绝冲突或不完整的选择 $args', async ({ args }) => {
    const modern = vi.fn();
    await expect(runEvalEntry(args, { modern })).rejects.toThrow(/^(?!.*secret-sentinel)/);
    expect(modern).not.toHaveBeenCalled();
  });
});
