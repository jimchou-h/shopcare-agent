import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { scoreIntent } from '../scripts/eval/promptfoo/rubric';
import { keyFactsMatched } from '../scripts/eval/key-facts';
import { classifyInputGuardrail } from '../src/server/chat/input-guardrail';
import { GUARDRAIL_SAMPLES } from '../src/server/chat/guardrail-samples';
import { redactPii } from '../src/server/guardrails/redact';
import { REDACTION_SAMPLES } from '../src/server/guardrails/redaction-samples';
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
    expect(existsSync(COVERAGE_CLI.specializedFiles.strategies)).toBe(true);
    expect(existsSync(COVERAGE_CLI.specializedFiles.generation)).toBe(true);
    expect(existsSync(COVERAGE_CLI.chainRegression)).toBe(true);
  });

  // 9.4：用真实函数逐题断言取代源码关键词检查，证明旧样本的确定性行为已迁移。
  it('护栏 blocked 样本逐题由真实分类函数判定，误拦漏拦可验证', () => {
    const blocked = GUARDRAIL_SAMPLES.filter(
      (sample) => sample.expectation.kind === 'blocked'
    );
    expect(blocked.length).toBeGreaterThan(0);
    for (const sample of blocked) {
      const reason = classifyInputGuardrail(sample.question);
      expect(reason, `${sample.id} 应被拦截`).toBe(
        sample.expectation.kind === 'blocked' ? sample.expectation.reason : null
      );
    }
  });

  it('护栏 allow 样本逐题放行，不因关键词误拦', () => {
    const allowed = GUARDRAIL_SAMPLES.filter(
      (sample) => sample.expectation.kind === 'allow'
    );
    expect(allowed.length).toBeGreaterThan(0);
    for (const sample of allowed) {
      expect(classifyInputGuardrail(sample.question), `${sample.id} 不应误拦`).toBeNull();
    }
  });

  it('脱敏样本逐题由真实 redactPii 判定，请求与答复两端一致', () => {
    expect(REDACTION_SAMPLES.length).toBeGreaterThan(0);
    for (const sample of REDACTION_SAMPLES) {
      expect(redactPii(sample.original), sample.id).toBe(sample.expected);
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
