import { describe, expect, it } from 'vitest';
import { FAQ_CORPUS } from '../src/server/faq/corpus';
import { hasUniqueKeywordFocus } from '../src/server/policy/answer-question';

describe('语义门禁的关键词唯一聚焦判定', () => {
  it('无主题词但关键词唯一指向条款时放行', () => {
    expect(
      hasUniqueKeywordFocus(
        '外包装盒子我已经扔了，赠品也拆开用过，这种情况下还能申请换一件新的吗？',
        FAQ_CORPUS,
        'faq-exchange-condition'
      )
    ).toBe(true);
  });

  it('关键词命中数严格最多时放行，即使附带提到其它主题', () => {
    expect(
      hasUniqueKeywordFocus(
        '我购物车金额差一点点到包邮线，这种情况运费要收多少钱？',
        FAQ_CORPUS,
        'faq-shipping-fee'
      )
    ).toBe(true);
    expect(
      hasUniqueKeywordFocus(
        '保修期从哪天开始起算、总共保多久？我自己拆开修过之后还享受保修吗？',
        FAQ_CORPUS,
        'faq-warranty-period'
      )
    ).toBe(true);
  });

  it('无政策关键词时不放行（无依据题）', () => {
    expect(
      hasUniqueKeywordFocus('你们支持分期付款吗？会员积分怎么算？', FAQ_CORPUS, 'faq-exchange-window')
    ).toBe(false);
  });

  it('关键词并列命中多个条款时不放行（诉求分散）', () => {
    expect(
      hasUniqueKeywordFocus('换货的期限和条件分别是什么？', FAQ_CORPUS, 'faq-exchange-window')
    ).toBe(false);
  });
});
