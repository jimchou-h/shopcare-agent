import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { isRemovedInvocation, runEvalEntry } from '../scripts/eval/promptfoo/entry';

/**
 * 8.3：默认入口只接受新参数；旧参数明确报错，不再保留双轨命令。
 */
describe('8.2/8.3 默认评测入口', () => {
  it('包脚本登记新默认入口与本地查看器，不再保留旧别名', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts.eval).toBe('tsx scripts/eval/promptfoo/entry.ts');
    expect(pkg.scripts['eval:legacy']).toBeUndefined();
    // 11.3：过渡直达入口已移除，只保留带迁移门禁的默认入口。
    expect(pkg.scripts['eval:promptfoo']).toBeUndefined();
    expect(pkg.scripts['eval:view']).toBe('tsx scripts/eval/promptfoo/view.ts');
    expect(pkg.scripts['eval:strategies']).toContain('--kind=strategies');
    expect(pkg.scripts['eval:chains']).toBe('tsx scripts/eval/specialized.ts --kind=chains');
    expect(pkg.scripts['eval:generation']).toContain('--kind=generation');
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

  it('旧专属参数被识别为已移除，共用参数不误判', () => {
    expect(isRemovedInvocation(['--subset=dev', '--modes=preset'])).toBe(true);
    expect(isRemovedInvocation(['--strategies=all'])).toBe(true);
    expect(isRemovedInvocation(['--real'])).toBe(true);
    expect(isRemovedInvocation(['--compare'])).toBe(true);
    expect(isRemovedInvocation(['--variant=base'])).toBe(true);
    expect(isRemovedInvocation(['--suite=intent'])).toBe(false);
    expect(isRemovedInvocation(['--out=reports/eval/promptfoo', '--run-id=ci'])).toBe(false);
  });

  it('对照类参数给出指向原生历史的迁移提示', async () => {
    const modern = vi.fn(async () => undefined);
    await expect(runEvalEntry(['--compare', '--base=a', '--candidate=b'], { modern })).rejects.toThrow(/eval:view/);
    await expect(runEvalEntry(['--variant=base'], { modern })).rejects.toThrow(/原生运行历史/);
    expect(modern).not.toHaveBeenCalled();
  });

  it('旧参数以稳定原因拒绝，不执行任何评测入口', async () => {
    const modern = vi.fn(async () => undefined);
    await expect(runEvalEntry(['--chains=legacy,rewrite,candidate', '--strategies=rrf-rerank'], { modern }))
      .rejects.toThrow('pnpm eval:chains');
    await expect(runEvalEntry(['--strategies=all'], { modern })).rejects.toThrow('pnpm eval:strategies');
    await expect(runEvalEntry(['--subset=dev', '--modes=preset'], { modern })).rejects.toThrow(/旧评测参数已移除/);
    expect(modern).not.toHaveBeenCalled();
  });

  it('新参数经覆盖门禁后走 Promptfoo', async () => {
    const modern = vi.fn(async () => undefined);
    await runEvalEntry(['--suite=intent', '--run-id=probe'], { modern });
    expect(modern).toHaveBeenCalledWith(['--suite=intent', '--run-id=probe']);
  });
});
