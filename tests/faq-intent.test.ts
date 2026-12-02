import { describe, expect, it } from 'vitest';
import { FAQ_CORPUS } from '../src/server/faq/corpus';
import { entryAnswersQuestion } from '../src/server/faq/retrieve';

function entry(id: string) {
  return FAQ_CORPUS.find((candidate) => candidate.id === id)!;
}

describe('条款是否回答用户具体诉求', () => {
  it('期限问题只由期限条款回答，流程与条件条款不算', () => {
    const question = '换货期限是多久？';
    expect(entryAnswersQuestion(entry('faq-exchange-window'), question)).toBe(true);
    expect(entryAnswersQuestion(entry('faq-exchange-process'), question)).toBe(false);
    expect(entryAnswersQuestion(entry('faq-exchange-condition'), question)).toBe(false);
  });

  it('流程问题只由流程条款回答，期限条款不算', () => {
    const question = '换货流程是什么？';
    expect(entryAnswersQuestion(entry('faq-exchange-process'), question)).toBe(true);
    expect(entryAnswersQuestion(entry('faq-exchange-window'), question)).toBe(false);
  });

  it('条件问题只由条件条款回答，运费条款不算', () => {
    const question = '换货需要什么条件？';
    expect(entryAnswersQuestion(entry('faq-exchange-condition'), question)).toBe(true);
    expect(entryAnswersQuestion(entry('faq-exchange-shipping'), question)).toBe(false);
  });

  it('无诉求或跨主题拼接不算命中', () => {
    expect(entryAnswersQuestion(entry('faq-exchange-window'), '你们支持分期付款吗？')).toBe(false);
    expect(entryAnswersQuestion(entry('faq-exchange-window'), '我不想换货，期限多久')).toBe(false);
  });
});
