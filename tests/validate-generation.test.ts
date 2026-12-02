import { describe, expect, it } from 'vitest';
import { FAQ_CORPUS } from '../src/server/faq/corpus';
import { validateGeneration } from '../src/server/chat/validate-generation';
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

  it('所选条款不在诉求白名单内时返回 topic_mismatch，即使同主题', () => {
    const wrong: DeepSeekGeneration = {
      ...generation,
      faqId: process.id,
      evidenceQuote: '换货单',
      answer: '请提交换货单并寄回商品。'
    };
    const result = validateGeneration(wrong, [window, process], [window.id]);
    expect(result).toEqual({ ok: false, problem: 'topic_mismatch' });
  });

  it('未提供白名单时退化为候选范围校验', () => {
    const result = validateGeneration(generation, [window, process]);
    expect(result.ok).toBe(true);
  });
});
