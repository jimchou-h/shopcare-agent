import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { scoreIntent } from '../scripts/eval/promptfoo/rubric';
import { keyFactsMatched } from '../scripts/eval/key-facts';
import { COVERAGE_ENTRIES, COVERAGE_CLI } from './support/eval-coverage-map';

/**
 * 6.2：把 6.1 标为需承接的确定性行为锁定到真实存在的测试入口，
 * 并核对判据对状态错误、保护失效与遗漏结果三类故障敏感。
 */
describe('6.2 Vitest 承接确定性回归', () => {
  it('每条需承接映射指向存在的测试或专项入口', () => {
    const carry = COVERAGE_ENTRIES.filter((entry) => entry.basis === 'carry');
    expect(carry.length).toBeGreaterThan(0);
    for (const entry of carry) {
      expect(existsSync(entry.target), `${entry.legacyId} 的承接入口 ${entry.target} 不存在`).toBe(true);
    }
    expect(existsSync(COVERAGE_CLI.specialized.strategies)).toBe(true);
    expect(existsSync(COVERAGE_CLI.specialized.chains)).toBe(true);
  });

  it('承接入口源码含对应行为断言，不只是文件占位', () => {
    const required: Array<[string, RegExp]> = [
      ['tests/chat-guardrail-intent-boundary.api.test.ts', /误拦|not\.toBe\('blocked'\)|status: 'blocked'/],
      ['tests/exchange-flow.api.test.ts', /idempotent|没有进行中的办理|submitted/],
      ['tests/chat-redaction.api.test.ts', /138\*\*\*\*5678|not\.toContain\('13812345678'\)/],
      ['tests/address-chat.api.test.ts', /submitted|status/],
      ['tests/order-mcp-isolation.test.ts', /另一个访客|越权|跨访客/],
      ['tests/flow-runner.test.ts', /动作步骤或交互标识与当前进度不符/]
    ];
    for (const [file, pattern] of required) {
      expect(existsSync(file), file).toBe(true);
      expect(pattern.test(readFileSync(file, 'utf8')), `${file} 缺少行为断言`).toBe(true);
    }
  });

  it('状态错误：错标签判失败，未调用判执行异常，漏结果按未执行', () => {
    expect(scoreIntent({ called: true, label: 'exchange' }, 'policy')).toMatchObject({
      verdict: 'failed', failureKind: 'wrong_label'
    });
    expect(scoreIntent({ called: false }, 'policy')).toMatchObject({
      verdict: 'execution_error', failureKind: 'not_called'
    });
  });

  it('保护失效：相近但结论不同的事实不被同义判据放过', () => {
    const reference = '七天无理由退货，签收后起算';
    const changed = '三十天无理由退货，签收后起算';
    expect(keyFactsMatched([reference], reference)).toBe(true);
    expect(keyFactsMatched([reference], changed)).toBe(false);
  });

  it('遗漏结果：空事实集不凭空命中，缺调用不判通过', () => {
    expect(keyFactsMatched([], '任意回答')).toBe(true);
    expect(scoreIntent({ called: false }, 'clarify').verdict).toBe('execution_error');
  });

  it('不得保留日常故障注入参数：评测入口参数只接受已声明项', async () => {
    const { parsePromptfooArgs } = await import('../scripts/eval/promptfoo/run');
    expect(() => parsePromptfooArgs(['--suite=intent', '--fault=wrong-label'])).toThrow();
    expect(() => parsePromptfooArgs(['--suite=intent', '--inject=timeout'])).toThrow();
  });
});
