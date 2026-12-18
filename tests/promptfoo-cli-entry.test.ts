import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { isLegacyInvocation, runEvalEntry } from '../scripts/eval/promptfoo/entry';

/**
 * 8.2：默认入口只在新参数下走 Promptfoo；旧参数保留原语义并提示迁移。
 */
describe('8.2 默认评测入口与兼容回退', () => {
  it('包脚本登记新默认入口、回退入口与本地查看器', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts.eval).toBe('tsx scripts/eval/promptfoo/entry.ts');
    expect(pkg.scripts['eval:legacy']).toBe('tsx scripts/eval/index.ts');
    expect(pkg.scripts['eval:view']).toBe('tsx scripts/eval/promptfoo/view.ts');
    const ci = readFileSync('.github/workflows/ci.yml', 'utf8');
    expect(ci).toContain('pnpm eval --run-id=ci --out=reports/eval/promptfoo');
    expect(ci).not.toContain('pnpm eval --subset=dev --modes=preset');
  });

  it('公开 rag 套件是政策套件的别名，旧 policy 名继续可用', async () => {
    const { parsePromptfooArgs } = await import('../scripts/eval/promptfoo/run');
    expect(parsePromptfooArgs(['--suite=rag']).suite).toBe('policy');
    expect(parsePromptfooArgs(['--suite=policy']).suite).toBe('policy');
    expect(parsePromptfooArgs(['--suite=intent']).suite).toBe('intent');
  });

  it('只把旧专属参数识别为回退，新参数与共用参数不误判', () => {
    expect(isLegacyInvocation(['--subset=dev', '--modes=preset'])).toBe(true);
    expect(isLegacyInvocation(['--strategies=all'])).toBe(true);
    expect(isLegacyInvocation(['--real'])).toBe(true);
    expect(isLegacyInvocation(['--suite=intent'])).toBe(false);
    expect(isLegacyInvocation(['--out=reports/eval/promptfoo', '--run-id=ci'])).toBe(false);
  });

  it('旧参数按原语义调用并发出弃用提示，不启动新套件', async () => {
    const legacy = vi.fn(async () => undefined);
    const modern = vi.fn(async () => undefined);
    const warn = vi.fn();
    await runEvalEntry(['--subset=dev', '--modes=preset'], { legacy, modern, warn });
    expect(legacy).toHaveBeenCalledTimes(1);
    expect(modern).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/弃用|eval:legacy/));
  });

  it('新参数经覆盖门禁后走 Promptfoo，不发弃用提示', async () => {
    const legacy = vi.fn(async () => undefined);
    const modern = vi.fn(async () => undefined);
    const warn = vi.fn();
    await runEvalEntry(['--suite=intent', '--run-id=probe'], { legacy, modern, warn });
    expect(modern).toHaveBeenCalledWith(['--suite=intent', '--run-id=probe']);
    expect(legacy).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});
