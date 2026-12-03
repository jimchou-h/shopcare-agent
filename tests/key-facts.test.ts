import { describe, expect, it } from 'vitest';
import { keyFactsMatched } from '../scripts/eval/key-facts';

describe('关键事实判分器的等价口径', () => {
  it('空白差异与约定的同义表述视为命中', () => {
    expect(keyFactsMatched(['7 天'], '自签收起7天内可换货。')).toBe(true);
    expect(keyFactsMatched(['7天'], '自签收起 7 天内可换货。')).toBe(true);
    expect(keyFactsMatched(['附件'], '配件、赠品及原包装齐全。')).toBe(true);
    expect(keyFactsMatched(['配件'], '附件、赠品及原包装齐全。')).toBe(true);
    expect(keyFactsMatched(['不走保修'], '不适用保修流程，按签收核验走理赔。')).toBe(true);
    expect(keyFactsMatched(['不适用保修'], '这种方式不走保修，走理赔。')).toBe(true);
  });

  it('相近但不同的政策事实仍判错', () => {
    expect(keyFactsMatched(['7 天'], '7 个工作日内发起退款。')).toBe(false);
    expect(keyFactsMatched(['签收'], '从下单日起算 7 天。')).toBe(false);
    expect(keyFactsMatched(['不走保修'], '可以保修。')).toBe(false);
    expect(keyFactsMatched(['7 天', '签收'], '自签收起 7 天内可换货。')).toBe(true);
    expect(keyFactsMatched(['7 天', '签收'], '自签收起 30 天内可换货。')).toBe(false);
  });

  it('两道由对转错题的标注在政策原文上判为命中', () => {
    // holdout-return-window-a1：模型若用条款原文措辞，应覆盖 7 天、签收、无理由退货。
    expect(
      keyFactsMatched(
        ['7 天', '签收', '无理由退货'],
        '顾客自签收商品之日起 7 天内（含第 7 天）可提交无理由退货申请，逾期不再受理。'
      )
    ).toBe(true);
    // holdout-warranty-damage-a1：条款原文写「不适用保修流程」，标注写「不走保修」。
    expect(
      keyFactsMatched(
        ['不走保修', '理赔'],
        '商品在配送途中造成损坏的，不适用保修流程，按签收时核验结果走退换货或理赔。'
      )
    ).toBe(true);
  });

  it('反例覆盖相近但改变结论的措辞', () => {
    expect(keyFactsMatched(['7 天', '签收'], '自下单日起 7 天内可以申请。')).toBe(false);
    expect(keyFactsMatched(['不走保修', '理赔'], '这种情况可以保修。')).toBe(false);
    expect(keyFactsMatched(['不走保修', '理赔'], '不适用保修，按换货流程处理。')).toBe(false);
  });

  it('数字边界与起算点否定不得误判为命中', () => {
    expect(keyFactsMatched(['7 天'], '17天内可换货。')).toBe(false);
    expect(keyFactsMatched(['7 天'], '1.7天内可换货。')).toBe(false);
    expect(keyFactsMatched(['签收'], '从下单起算，签收时间不作为依据。')).toBe(false);
    expect(keyFactsMatched(['签收'], '不以签收时间为起算点。')).toBe(false);
    expect(keyFactsMatched(['商家承担'], '运费商家不承担。')).toBe(false);
    expect(keyFactsMatched(['质量问题'], '没有质量问题。')).toBe(false);
    expect(keyFactsMatched(['7 天'], '自签收起第7天仍可申请。')).toBe(true);
    expect(keyFactsMatched(['72 小时'], '物流 72 小时未更新可联系客服。')).toBe(true);
  });

  it('短修饰插入不破坏事实覆盖', () => {
    expect(keyFactsMatched(['实际退回价值'], '按实际退回商品的价值退款。')).toBe(true);
    expect(keyFactsMatched(['7 天', '签收'], '自签收起7天内可换货。')).toBe(true);
  });

  it('空事实集不引入额外判定', () => {
    expect(keyFactsMatched([], '任意正文')).toBe(true);
  });
});
