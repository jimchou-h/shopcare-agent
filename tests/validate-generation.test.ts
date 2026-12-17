import { describe, expect, it } from 'vitest';
import { FAQ_CORPUS } from '../src/server/faq/corpus';
import { validateGeneration } from '../src/server/policy/validate-generation';
import type { DeepSeekGeneration } from '../src/server/deepseek/client';

const window = FAQ_CORPUS.find((entry) => entry.id === 'faq-exchange-window')!;
const process = FAQ_CORPUS.find((entry) => entry.id === 'faq-exchange-process')!;
const generation: DeepSeekGeneration = {
  status: 'answered',
  faqId: window.id,
  evidenceQuote: '7 天内',
  answer: '顾客自签收商品之日起 7 天内可以申请换货。'
};

describe('生成校验的诉求白名单', () => {
  it('所选条款在白名单内且引文事实自洽时通过', () => {
    const result = validateGeneration(generation, [window, process], [window.id]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.source.id).toBe(window.id);
    }
  });

  it('规则意图冲突只作诊断，不再否决引用合法的答复', () => {
    const wrong: DeepSeekGeneration = {
      ...generation,
      faqId: process.id,
      evidenceQuote: '换货单',
      answer: '请提交换货单并寄回商品。'
    };
    const result = validateGeneration(wrong, [window, process], [window.id]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.diagnostics).toContain('topic_mismatch');
    }
  });

  it('自由文本数字不一致只作诊断，不再否决答复', () => {
    const numeric: DeepSeekGeneration = {
      ...generation,
      answer: '顾客自签收商品之日起 14 天内可以申请换货。'
    };
    const result = validateGeneration(numeric, [window, process], [window.id]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.diagnostics).toContain('fact_mismatch');
    }
  });

  it('未提供白名单时退化为候选范围校验', () => {
    const result = validateGeneration(generation, [window, process]);
    expect(result.ok).toBe(true);
  });

  it('只有标点的引文规范化后为空，不能匹配任意摘录', () => {
    for (const evidenceQuote of ['？', ' ，。 ', '!!!']) {
      expect(validateGeneration({ ...generation, evidenceQuote }, [window])).toEqual({
        ok: false,
        problem: 'quote_mismatch'
      });
    }
  });
});
