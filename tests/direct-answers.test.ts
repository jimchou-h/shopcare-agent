import { describe, expect, it } from 'vitest';
import {
  DIRECT_ANSWER_SET,
  directAnswerSetSchema,
  matchDirectAnswer,
  normalizeDirectQuestion
} from '../src/server/faq/direct-answers';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION, type FaqEntry } from '../src/server/faq/corpus';

describe('已审核问法冻结集', () => {
  it('冻结文件的问法、答复与条款绑定自洽', () => {
    expect(directAnswerSetSchema.safeParse(DIRECT_ANSWER_SET).success).toBe(true);
    expect(DIRECT_ANSWER_SET.corpusVersion).toBe(FAQ_CORPUS_VERSION);
    for (const entry of DIRECT_ANSWER_SET.entries) {
      const clause = FAQ_CORPUS.find((item) => item.id === entry.sourceId);
      expect(clause?.answer).toBe(entry.answer);
    }
  });

  it('归一化只消除书写差异，不改写数字、否定与条件', () => {
    expect(normalizeDirectQuestion(' 退货期限是多久？ ')).toBe(
      normalizeDirectQuestion('退货期限是多久.')
    );
    expect(normalizeDirectQuestion('退货期限是多久？')).not.toBe(
      normalizeDirectQuestion('退货期限是 7 天吗？')
    );
  });

  it('受限条款没有授权时不直答', () => {
    const clause: FaqEntry = {
      ...FAQ_CORPUS.find((item) => item.id === 'faq-return-window')!,
      access: 'restricted'
    };
    const match = matchDirectAnswer('退货期限是多久？', [clause], DIRECT_ANSWER_SET, {
      corpusVersion: FAQ_CORPUS_VERSION
    });
    expect(match).toMatchObject({ matched: false, reason: 'direct_clause_unavailable' });
  });

  it('条款有效期外不直答', () => {
    const clause: FaqEntry = {
      ...FAQ_CORPUS.find((item) => item.id === 'faq-return-window')!,
      effectiveTo: '2020-01-01'
    };
    const match = matchDirectAnswer('退货期限是多久？', [clause], DIRECT_ANSWER_SET, {
      corpusVersion: FAQ_CORPUS_VERSION,
      now: new Date('2026-12-07T00:00:00.000Z')
    });
    expect(match).toMatchObject({ matched: false, reason: 'direct_clause_unavailable' });
  });
});
