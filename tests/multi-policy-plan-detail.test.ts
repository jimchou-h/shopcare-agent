import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import { splitPolicyQuestions, verifyModelPolicyPlan } from '../src/server/policy-intent/multi-plan';
import { createRecordingTracer, type TraceRecord } from '../src/server/tracing';

describe('双问规则的原文边界', () => {
  it('按原问顺序保留两个完整问段及其条件', () => {
    const question = '  验收无误后多久发起退款？  另外，退款发起后多久到账?  ';
    const result = splitPolicyQuestions(question);

    expect(result?.items.map((item) => item.id)).toEqual(['q1', 'q2']);
    expect(result?.items.map(({ question: span }) => question.slice(span.start, span.end))).toEqual([
      '验收无误后多久发起退款？',
      '另外，退款发起后多久到账?'
    ]);
  });

  it.each([
    '我刚提交了换货申请，现在还能取消吗？',
    '退货和换货有什么区别？',
    '退款多久能到账，退到哪个账户？',
    '可以直接换货吗？还是先退货再买？',
    '政策写着「可以退货？」吗？',
    '退货多久到账？？',
    '退货期限是多久？退款多久到账？能改退回账户吗？',
    '退款多久到账？退款多久到账？'
  ])('规则未覆盖的原句 %s 走单问', (question) => {
    expect(splitPolicyQuestions(question)).toBeUndefined();
  });

  it('保留以前触发误拒的句尾语气词', () => {
    const question = '多久能发起退款呢？发起后多久到账呢？';
    const verified = verifyModelPolicyPlan(question, { kind: 'multiple', items: ['多久能发起退款', '发起后多久到账'] }, 0.2);
    expect(verified.plan?.items.map((item) => item.question.quote)).toEqual(['多久能发起退款呢', '发起后多久到账呢']);
    expect(verified.diagnostic).toMatchObject({ modelPlanKind: 'multiple', planKind: 'multiple', splitConfidence: 0.2 });
  });

  const first = '退货验收后多久发起退款';
  const second = '发起后多久到账';
  const prefix = '如果是跨境支付';
  const items = [first, second];

  it('按所在位置核对重复的衔接语，并保留共同前提和两个原文问段', () => {
    const question = `你好，${prefix}，你好，${first}，顺便问下，${second}，谢谢！`;
    const verified = verifyModelPolicyPlan(question, {
      kind: 'multiple',
      items,
      sharedContext: { quote: prefix, appliesTo: ['q1', 'q2'] },
      discourse: { beforeShared: '你好', beforeQ1: '你好', betweenItems: '顺便问下', afterQ2: '谢谢' }
    }, 0.1);

    expect(verified.plan?.items.map((item) => item.question.quote)).toEqual(items);
    expect(verified.plan?.sharedContext?.quote).toBe(prefix);
    expect(verified.plan).not.toHaveProperty('discourse');
    expect(verified.diagnostic).toMatchObject({ planKind: 'multiple', splitConfidence: 0.1 });
  });

  it.each([
    [`${first}，顺便问下，${second}`, { betweenItems: '，顺便问下，' }, undefined],
    [`请问，${first}，${second}`, { beforeQ1: '请问' }, undefined],
    [`${first}，${second}，谢谢`, { afterQ2: '谢谢' }, undefined],
    [`${first}，${second}`, undefined, undefined],
    [`${first}，${second}`, { betweenItems: '，' }, undefined],
    [`${first}${second}`, { betweenItems: '，' }, undefined],
    [`${first}，顺便问下，${second}`, undefined, 'uncovered_text'],
    [`${first}，${prefix}，${second}`, { betweenItems: '，' }, 'uncovered_text'],
    [`${first}，顺便问下，${prefix}，${second}`, { betweenItems: '顺便问下' }, 'uncovered_text'],
    [`${first}，另外，顺便问下，${second}`, { betweenItems: '另外顺便问下' }, 'uncovered_text'],
    [`${first}，顺便问下，${second}`, { beforeQ1: '顺便问下' }, 'uncovered_text'],
    [`请问，${first}，${second}`, { beforeShared: '请问' }, 'uncovered_text'],
    [`${first}，${second}，顺便问下，还要收手续费吗`, { afterQ2: '顺便问下' }, 'uncovered_text'],
    [`${first}，${second}，还要收手续费吗`, { betweenItems: '，', afterQ2: '？' }, 'uncovered_text'],
    [`${first}，${second}`, { beforeQ1: ' ' }, 'schema'],
    [`${first}，${second}`, { unknownPosition: '谢谢' }, 'schema']
  ])('按整处空隙验证 %s 的衔接声明', (question, discourse, expectedDetail) => {
    const verified = verifyModelPolicyPlan(question, {
      kind: 'multiple', items, ...(discourse ? { discourse } : {})
    }, undefined);

    if (expectedDetail) {
      expect(verified.plan).toBeUndefined();
      expect(verified.diagnostic).toMatchObject({ planKind: 'fallback', planDetail: expectedDetail });
    } else {
      expect(verified.plan?.items.map((item) => item.question.quote)).toEqual(items);
      expect(verified.diagnostic).toMatchObject({ planKind: 'multiple' });
      expect(verified.diagnostic).not.toHaveProperty('splitConfidence');
    }
  });

  it('用原句回退单问 C，轨迹只含固定结果', async () => {
    const records: TraceRecord[] = [];
    const question = '退款多久能到账，退到哪个账户？';
    const classify = vi.fn(async () => 'policy' as const);
    const generate = vi.fn(async () => ({ status: 'insufficient_evidence' as const }));
    const generateMulti = vi.fn(async () => ({ items: [] }));
    const app = buildApp({
      config: {
        chatMode: 'deepseek',
        deepseekApiKey: 'sk-server-test',
        policyAnswerChain: 'simplified',
        retrievalStrategy: 'rrf-rerank',
        databasePath: ':memory:'
      },
      policyPlanReplay: { enabled: true },
      handoffClassifier: { classify },
      generate: { generate, generateMulti },
      tracer: createRecordingTracer({ sink: { record: (record) => records.push(record) } })
    });

    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' },
        payload: { question, policyResponseVersion: 2 }
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ status: 'insufficient_evidence' });
      expect(response.json()).not.toHaveProperty('items');
      expect(classify).toHaveBeenCalledTimes(1);
      expect(generate).toHaveBeenCalledWith(expect.objectContaining({ question }));
      expect(generateMulti).not.toHaveBeenCalled();

      const span = records[0]?.spans.find((item) => item.name === 'chat.policy_plan');
      expect(span?.attributes).toEqual({ planKind: 'fallback', planReason: 'invalid_plan', planDetail: 'schema' });
      expect(JSON.stringify(records)).not.toContain(question);
    } finally {
      await app.close();
    }
  });
});
