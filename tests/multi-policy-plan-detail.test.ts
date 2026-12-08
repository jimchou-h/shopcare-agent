import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import { createHandoffClassifier } from '../src/server/chat/handoff-classifier';
import type { IntentClassifier } from '../src/server/chat/handoff';
import type { DeepSeekGenerator } from '../src/server/deepseek/client';
import { verifyPolicyPlan } from '../src/server/policy-intent/multi-plan';
import { createRecordingTracer, type TraceRecord } from '../src/server/tracing';

const QUESTION = '退货验收无误后，多久发起退款？退款发起后多久到账？';

function plan(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'multiple',
    items: [
      { fragment: '多久发起退款', topic: 'refund', matter: 'refund_initiation', objects: ['refund'] },
      {
        fragment: '退款发起后多久到账',
        topic: 'refund',
        matter: 'refund_arrival',
        objects: ['refund']
      }
    ],
    sharedConditions: [{ fragment: '验收无误后' }],
    ...overrides
  };
}

describe('verifyPolicyPlan 的简化契约', () => {
  it('合法计划由服务端定位片段并分配 q1/q2', () => {
    const verified = verifyPolicyPlan(plan(), QUESTION);
    expect(verified.kind).toBe('multiple');
    if (verified.kind !== 'multiple') {
      return;
    }
    expect(verified.items.map((item) => item.id)).toEqual(['q1', 'q2']);
    expect(verified.items.map((item) => item.question.quote)).toEqual([
      '多久发起退款',
      '退款发起后多久到账'
    ]);
    expect(verified.sharedConditions).toHaveLength(1);
    expect(verified.sharedConditions[0]!.source.start).toBe(2);
  });

  it('模型列出的先后不影响分配：服务端按原文位置重排', () => {
    const reversed = plan({
      items: [
        { fragment: '退款发起后多久到账', matter: 'refund_arrival' },
        { fragment: '多久发起退款', matter: 'refund_initiation' }
      ]
    });
    const verified = verifyPolicyPlan(reversed, QUESTION);
    expect(verified.kind).toBe('multiple');
    if (verified.kind !== 'multiple') {
      return;
    }
    expect(verified.items[0]!.question.quote).toBe('多久发起退款');
    expect(verified.items[1]!.question.quote).toBe('退款发起后多久到账');
  });

  it('单问只读标记，附带的旧字段不会导致拒绝', () => {
    expect(verifyPolicyPlan({ kind: 'single' }, QUESTION)).toEqual({ kind: 'single' });
    expect(
      verifyPolicyPlan(
        {
          kind: 'single',
          items: [{ id: 'q1', verified: { basis: 'rule_verified', intent: { state: 'unknown' } } }],
          extra: true
        },
        QUESTION
      )
    ).toEqual({ kind: 'single' });
  });

  it('计划结构不符记为 schema，旧归类标签不影响执行', () => {
    expect(
      verifyPolicyPlan({ kind: 'multiple', items: [{ fragment: '多久发起退款' }] }, QUESTION)
    ).toMatchObject({ kind: 'rejected', reason: 'invalid_plan', detail: 'schema' });
    expect(
      verifyPolicyPlan(
        plan({ items: [{ fragment: '多久发起退款' }, { conditions: [] }] }),
        QUESTION
      )
    ).toMatchObject({ detail: 'schema' });
    expect(
      verifyPolicyPlan(
        plan({ items: [{ fragment: 42 }, { fragment: '退款发起后多久到账' }] }),
        QUESTION
      )
    ).toMatchObject({ detail: 'schema' });

    // 旧提示词或真实模型附带的 topic/matter/objects 只被忽略，不能拒绝合法拆分。
    const withLegacyLabels = plan({
      items: [
        { fragment: '多久发起退款', topic: 'warranty', matter: 'unknown', confidence: 0.9 },
        { fragment: '退款发起后多久到账', objects: ['refund'] }
      ]
    });
    expect(verifyPolicyPlan(withLegacyLabels, QUESTION)).toMatchObject({ kind: 'multiple' });
  });

  it('模型自己声明拆不准或超项记为 model_declared', () => {
    expect(verifyPolicyPlan({ kind: 'ambiguous' }, QUESTION)).toMatchObject({
      reason: 'ambiguous_split',
      detail: 'model_declared'
    });
    expect(verifyPolicyPlan({ kind: 'too_many' }, QUESTION)).toMatchObject({
      reason: 'too_many_items',
      detail: 'model_declared'
    });
  });

  it('片段找不到或在句中不唯一分别记录', () => {
    const missing = plan({
      items: [{ fragment: '不存在的问题' }, { fragment: '退款发起后多久到账' }]
    });
    expect(verifyPolicyPlan(missing, QUESTION)).toMatchObject({ detail: 'fragment_missing' });

    // 「退款」在原句出现两次，无法判断模型想取哪一处。
    const ambiguous = plan({
      items: [{ fragment: '多久发起退款' }, { fragment: '退款' }]
    });
    expect(verifyPolicyPlan(ambiguous, QUESTION)).toMatchObject({ detail: 'fragment_ambiguous' });
  });

  it('两个片段嵌套重叠记为 overlap', () => {
    const nested = plan({
      items: [{ fragment: '多久到账' }, { fragment: '退款发起后多久到账' }]
    });
    expect(verifyPolicyPlan(nested, QUESTION)).toMatchObject({ detail: 'overlap' });
  });

  it('无法定位的条件丢弃、归属越界的条件暂缓，不拒绝整轮', () => {
    const missing = plan({
      sharedConditions: [{ fragment: '不存在' }]
    });
    const verifiedMissing = verifyPolicyPlan(missing, QUESTION);
    expect(verifiedMissing).toMatchObject({
      kind: 'multiple',
      sharedConditions: []
    });
    if (verifiedMissing.kind === 'multiple') {
      for (const item of verifiedMissing.items) {
        expect(item.residual).not.toContain('不存在');
      }
    }

    const ambiguous = plan({
      sharedConditions: [{ fragment: '退款' }]
    });
    expect(verifyPolicyPlan(ambiguous, QUESTION)).toMatchObject({
      kind: 'multiple',
      sharedConditions: []
    });

    // 「无误」是原文的一部分，按原样保留，不再猜测它对应哪个枚举取值。
    const raw = plan({
      sharedConditions: [{ fragment: '无误' }]
    });
    expect(verifyPolicyPlan(raw, QUESTION)).toMatchObject({
      kind: 'multiple',
      sharedConditions: [{ source: { quote: '无误' } }]
    });
  });

  it('条件越界时只暂缓该条件，子项仍按原片段继续', () => {
    // 共享条件的片段落在某一子项的原文范围里，不能同时继承给两项。
    const question = '验收无误后多久发起退款，退款发起后多久到账？';
    const sharedInsideItem = {
      kind: 'multiple',
      items: [{ fragment: '验收无误后多久发起退款' }, { fragment: '退款发起后多久到账' }],
      sharedConditions: [{ fragment: '验收无误后' }]
    };
    expect(verifyPolicyPlan(sharedInsideItem, question)).toMatchObject({
      kind: 'multiple',
      sharedConditions: []
    });

    // 局部条件落在另一子项的原文范围里，同样暂缓这一条条件。
    const localQuestion = '部分退货怎么退款？退款多久到账？';
    const localOnOther = {
      kind: 'multiple',
      items: [
        { fragment: '部分退货怎么退款' },
        {
          fragment: '退款多久到账',
          conditions: [{ fragment: '部分退货' }]
        }
      ],
      sharedConditions: []
    };
    const verified = verifyPolicyPlan(localOnOther, localQuestion);
    expect(verified.kind).toBe('multiple');
    if (verified.kind !== 'multiple') {
      return;
    }
    expect(verified.items[1]!.conditions).toHaveLength(0);
  });

  it('两项条件相反时错误的共享声明被暂缓，局部条件留在各自子项', () => {
    const question = '验收通过后多久发起退款？还没验收，退款多久到账？';
    const items = [
      { fragment: '验收通过后多久发起退款', matter: 'refund_initiation' },
      {
        fragment: '退款多久到账',
        matter: 'refund_arrival',
        conditions: [{ fragment: '还没验收' }]
      }
    ];
    // 「验收通过后」已在第一项片段内，再声明为共享就与第一项冲突，服务端暂缓它。
    const wrongShared = verifyPolicyPlan(
      {
        kind: 'multiple',
        items,
        sharedConditions: [{ fragment: '验收通过后' }]
      },
      question
    );
    expect(wrongShared).toMatchObject({ kind: 'multiple', sharedConditions: [] });

    // 去掉错误的共享声明后，计划通过且第二项保留自己的「还没验收」。
    const verified = verifyPolicyPlan({ kind: 'multiple', items, sharedConditions: [] }, question);
    expect(verified.kind).toBe('multiple');
    if (verified.kind !== 'multiple') {
      return;
    }
    expect(verified.items.map((item) => item.id)).toEqual(['q1', 'q2']);
    expect(verified.items[1]!.conditions.map((item) => item.source.quote)).toEqual(['还没验收']);
  });

  it('未认领余文不再词面拒绝，保留给两项交给生成判断', () => {
    const question = '退货条件是什么，退款到账要多久，手续费怎么算';
    const left = {
      kind: 'multiple',
      items: [{ fragment: '退货条件是什么' }, { fragment: '退款到账要多久' }],
      sharedConditions: []
    };
    const verified = verifyPolicyPlan(left, question);
    expect(verified.kind).toBe('multiple');
    if (verified.kind !== 'multiple') {
      return;
    }
    expect(verified.items[0]!.residual).toContain('手续费怎么算');
    expect(verified.items[1]!.residual).toContain('手续费怎么算');
  });

  it('片段外的语气词只作余文保留，不拒绝整轮', () => {
    const question = '验收无误后，多久发起退款呢？退款发起后多久到账？';
    const verified = verifyPolicyPlan(
      {
        kind: 'multiple',
        items: [{ fragment: '多久发起退款' }, { fragment: '退款发起后多久到账' }],
        sharedConditions: [{ fragment: '验收无误后' }]
      },
      question
    );
    expect(verified.kind).toBe('multiple');
    if (verified.kind !== 'multiple') {
      return;
    }
    expect(verified.items[0]!.residual).toContain('呢');
  });

  it('模型附加但原问定位失败的条件被丢弃，不冒充用户原文', () => {
    const question = '海淘订单多久发起退款？退款发起后多久到账？';
    const verified = verifyPolicyPlan(
      {
        kind: 'multiple',
        items: [
          { fragment: '多久发起退款', conditions: [{ fragment: '跨境支付' }] },
          { fragment: '退款发起后多久到账' }
        ],
        sharedConditions: []
      },
      question
    );
    expect(verified.kind).toBe('multiple');
    if (verified.kind !== 'multiple') {
      return;
    }
    expect(verified.items[0]!.conditions).toHaveLength(0);
    // 原问里实际有的「海淘订单」保留；模型附加的「跨境支付」不进入任何一项。
    expect(verified.items[0]!.residual).toContain('海淘订单');
    expect(verified.items[0]!.residual).not.toContain('跨境支付');
    expect(verified.items[1]!.residual).not.toContain('跨境支付');
  });

  it('共享条件也必须来自原问，定位失败不影响两项', () => {
    const question = '海淘订单多久发起退款？退款发起后多久到账？';
    const verified = verifyPolicyPlan(
      {
        kind: 'multiple',
        items: [{ fragment: '多久发起退款' }, { fragment: '退款发起后多久到账' }],
        sharedConditions: [{ fragment: '该订单已通过验收' }]
      },
      question
    );
    expect(verified.kind).toBe('multiple');
    if (verified.kind !== 'multiple') {
      return;
    }
    expect(verified.sharedConditions).toHaveLength(0);
    for (const item of verified.items) {
      expect(item.residual).toContain('海淘订单');
      expect(item.residual).not.toContain('该订单已通过验收');
    }
  });

  it('局部条件保留原文，共享条件按原文继承', () => {
    const question = '验收无误后，多久发起退款？还没验收，退款多久到账？';
    const verified = verifyPolicyPlan(
      {
        kind: 'multiple',
        items: [
          { fragment: '多久发起退款' },
          {
            fragment: '退款多久到账',
            conditions: [{ fragment: '还没验收' }]
          }
        ],
        sharedConditions: [{ fragment: '验收无误后' }]
      },
      question
    );
    expect(verified.kind).toBe('multiple');
    if (verified.kind !== 'multiple') {
      return;
    }
    expect(verified.sharedConditions.map((item) => item.source.quote)).toEqual(['验收无误后']);
    expect(verified.items[1]!.conditions.map((item) => item.source.quote)).toEqual(['还没验收']);
  });
});

describe('拒绝分支进入轨迹', () => {
  it('chat.policy_plan 同时记录稳定原因码与细分分支', async () => {
    const records: TraceRecord[] = [];
    const classifier: IntentClassifier = {
      classify: vi.fn(async () => 'policy' as const),
      classifyAndPlan: vi.fn(async () => ({
        intent: 'policy',
        policyPlan: { kind: 'multiple', items: plan().items, sharedConditions: [], extra: true }
      }))
    };
    const generate: DeepSeekGenerator = {
      generate: vi.fn(async () => ({ status: 'insufficient_evidence' as const }))
    };
    const app = buildApp({
      config: {
        chatMode: 'deepseek',
        deepseekApiKey: 'sk-server-test',
        policyAnswerChain: 'simplified',
        retrievalStrategy: 'rrf-rerank',
        multiPolicy: { enabled: true },
        databasePath: ':memory:'
      },
      handoffClassifier: classifier,
      generate,
      tracer: createRecordingTracer({ sink: { record: (record) => records.push(record) } })
    });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' },
        payload: { question: QUESTION, policyResponseVersion: 2 }
      });
      expect(response.json()).toMatchObject({ status: 'insufficient_evidence' });
    } finally {
      await app.close();
    }

    const span = records[0]!.spans.find((item) => item.name === 'chat.policy_plan');
    expect(span?.attributes).toMatchObject({
      planKind: 'rejected',
      planReason: 'invalid_plan',
      planDetail: 'schema'
    });
  });

  it('模型判政策但没给计划时按 schema 拒绝，而不是记成规划调用失败', async () => {
    const records: TraceRecord[] = [];
    // 走真实的外层信封：模型只回意图，计划缺失。
    const classifier = createHandoffClassifier({
      apiKey: 'sk-test',
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({ choices: [{ message: { content: '{"intent":"policy"}' } }] }),
          { status: 200 }
        )) as typeof fetch
    });
    const generate: DeepSeekGenerator = {
      generate: vi.fn(async () => ({ status: 'insufficient_evidence' as const }))
    };
    const app = buildApp({
      config: {
        chatMode: 'deepseek',
        deepseekApiKey: 'sk-server-test',
        policyAnswerChain: 'simplified',
        retrievalStrategy: 'rrf-rerank',
        multiPolicy: { enabled: true },
        databasePath: ':memory:'
      },
      handoffClassifier: classifier,
      generate,
      tracer: createRecordingTracer({ sink: { record: (record) => records.push(record) } })
    });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' },
        payload: { question: QUESTION, policyResponseVersion: 2 }
      });
      expect(response.json()).toMatchObject({ status: 'insufficient_evidence' });
    } finally {
      await app.close();
    }

    const span = records[0]!.spans.find((item) => item.name === 'chat.policy_plan');
    expect(span?.attributes).toMatchObject({
      planKind: 'rejected',
      planReason: 'invalid_plan',
      planDetail: 'schema'
    });
    expect(generate.generate).not.toHaveBeenCalled();
  });
});
