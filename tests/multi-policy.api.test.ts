import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type { DeepSeekGenerator, MultiGeneration } from '../src/server/deepseek/client';
import type { IntentClassifier } from '../src/server/chat/handoff';
import { createHandoffClassifier } from '../src/server/chat/handoff-classifier';
import { loadConfig } from '../src/server/config';

type ClassifierFetch = (url: unknown, init?: RequestInit) => Promise<Response>;

const config = {
  chatMode: 'deepseek' as const,
  deepseekApiKey: 'sk-server-test',
  policyAnswerChain: 'simplified' as const,
  retrievalStrategy: 'rrf-rerank' as const
};
const QUESTION = '退货验收无误后，多久发起退款？退款发起后多久到账？';
const items: MultiGeneration['items'] = [
  { id: 'q1', status: 'answered', faqId: 'faq-return-refund', evidenceQuote: '验收无误后 3 个工作日内发起退款', answer: '验收无误后 3 个工作日内发起退款。' },
  { id: 'q2', status: 'answered', faqId: 'faq-refund-timeline', evidenceQuote: '原支付渠道通常在 1–7 个工作日内退回', answer: '原支付渠道通常在 1–7 个工作日内退回。' }
];

describe('正式政策问答的单一分类', () => {
  it.each(['/api/chat', '/api/chat/stream'])('旧版协商和部署开关都沿用整句 C（%s）', async (url) => {
    const provider = vi.fn<ClassifierFetch>(async () => new Response(JSON.stringify({
      choices: [{ message: { content: '{"intent":"policy"}' } }]
    })));
    const generate = vi.fn(async () => ({ status: 'insufficient_evidence' as const }));
    const generateMulti = vi.fn(async () => ({ items }));
    const app = buildApp({
      config: {
        ...loadConfig({
          CHAT_MODE: 'deepseek',
          DEEPSEEK_API_KEY: 'sk-server-test',
          POLICY_ANSWER_CHAIN: 'simplified',
          RETRIEVAL_STRATEGY: 'rrf-rerank',
          MULTI_POLICY_ENABLED: 'true'
        }),
        databasePath: ':memory:'
      },
      handoffClassifier: createHandoffClassifier({ apiKey: 'sk-server-test', fetchImpl: provider }),
      generate: { generate, generateMulti }
    });
    try {
      const response = await app.inject({
        method: 'POST',
url,
        headers: { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test', accept: 'text/event-stream' },
        payload: { question: QUESTION, policyResponseVersion: 2 }
      });

      expect(response.statusCode).toBe(200);
      expect(provider).toHaveBeenCalledTimes(1);
      const classificationRequest = JSON.parse(String(provider.mock.calls[0]?.[1]?.body));
      expect(classificationRequest.messages[0].content).not.toMatch(/policyPlan|splitConfidence/);
      expect(classificationRequest.max_tokens).toBe(64);
      expect(generate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ question: QUESTION }));
      expect(generateMulti).not.toHaveBeenCalled();
      expect(response.body).not.toMatch(/chat\.policy_plan|multi_policy/);
    } finally {
      await app.close();
    }
  });
});

describe('整句 C 的一次有据回复', () => {
  it.each(['/api/chat', '/api/chat/stream'])('发布两条来源并提示无据部分（%s）', async (url) => {
    const question = '退货验收无误后多久发起退款？发起后多久能到账？退款会收手续费吗？';
    const streamPolicy = vi.fn<NonNullable<DeepSeekGenerator['streamPolicy']>>(async (_input, emit) => {
      for (const item of items) emit({ ...item, id: 'q1' });
      emit({
        id: 'q1',
status: 'answered',
faqId: 'faq-refund-timeline',
        evidenceQuote: '伪造引文',
answer: '收取 30 元手续费。'
      });
      emit({ id: 'q1', status: 'insufficient_evidence', reason: 'policy_detail_not_specified', questionQuote: '退款会收手续费吗' });
      return undefined;
    });
    const generate = vi.fn<DeepSeekGenerator['generate']>(async () => ({ status: 'insufficient_evidence' }));
    const app = buildApp({ config, handoffClassifier: { async classify() { return 'policy'; } }, generate: { streamPolicy, generate } });
    try {
      const response = await app.inject({
        method: 'POST',
url,
        headers: {
          host: 'eval.shopcare.test',
origin: 'http://eval.shopcare.test',
accept: 'text/event-stream',
          'x-shopcare-answer-stream': '1'
        },
        payload: { question }
      });
      const events = url.endsWith('/stream')
        ? response.body.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)))
        : [];
      const final = url.endsWith('/stream') ? events.find((event) => event.type === 'final').response : response.json();
      expect(final).toMatchObject({
        status: 'answered',
source: { id: 'faq-return-refund' },
        sources: [{ id: 'faq-return-refund' }, { id: 'faq-refund-timeline' }]
      });
      expect(final.answer).toContain('3 个工作日');
      expect(final.answer).toContain('1–7 个工作日');
      expect(final.answer).toContain('手续费');
      expect(response.body).not.toContain('30 元');
      if (url.endsWith('/stream')) {
        expect(events.filter((event) => event.type === 'answer_delta').map((event) => event.text).join('')).toBe(final.answer);
      }
      expect(streamPolicy).toHaveBeenCalledTimes(1);
      expect(streamPolicy.mock.calls[0]?.[0].items[0]?.question).toBe(question);
      expect(generate).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});

async function ask(
  question: string,
  negotiation: number | null = 2,
  enabled = true,
  modelOutput: { intent: string; policyPlan?: unknown; splitConfidence?: unknown } = { intent: 'policy' },
  sse = false
) {
  const provider = vi.fn<ClassifierFetch>(async () => new Response(JSON.stringify({
    choices: [{ message: { content: JSON.stringify({ intent: modelOutput.intent }) } }]
  })));
  const adapter = createHandoffClassifier({ apiKey: 'sk-server-test', fetchImpl: provider });
  const classify = vi.fn<IntentClassifier['classify']>(async (input) => {
    const intent = await adapter.classify(input);
    if (typeof input !== 'string' && input.policyPlanning && intent === 'policy') {
      return { intent, policyPlan: modelOutput.policyPlan, splitConfidence: modelOutput.splitConfidence };
    }
    return intent;
  });
  const classifier: IntentClassifier = { classify };
  const generate: DeepSeekGenerator = {
    generate: vi.fn(async () => ({ status: 'insufficient_evidence' as const })),
    generateMulti: vi.fn(async () => ({ items }))
  };
  const app = buildApp({ config, policyPlanReplay: { enabled }, handoffClassifier: classifier, generate });
  try {
    const response = await app.inject({
      method: 'POST',
url: sse ? '/api/chat/stream' : '/api/chat',
      headers: { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test', ...(sse ? { accept: 'text/event-stream' } : {}) },
      payload: { question, ...(negotiation === null ? {} : { policyResponseVersion: negotiation }) }
    });
    const events = sse ? response.body.split('\n')
      .filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6))) : [];
    return { body: sse ? events.at(-1)?.response : response.json(), statusCode: response.statusCode, classify, generate, provider, events };
  } finally {
    await app.close();
  }
}

describe('POST /api/chat 历史双诉求政策问答回放（#57）', () => {
  const standardPlan = { intent: 'policy',
policyPlan: { kind: 'multiple',
items: [
    '退货验收无误后，多久发起退款？', '退款发起后多久到账？'
  ] } };
  it('生产装配忽略误传的回放开关，既不请求计划也不解析分类器附带的计划', async () => {
    const readPlan = vi.fn(() => standardPlan.policyPlan);
    const classify = vi.fn<IntentClassifier['classify']>(async () => ({
      intent: 'policy' as const, get policyPlan() { return readPlan(); }
    }));
    const generate = vi.fn(async () => ({ status: 'insufficient_evidence' as const }));
    const generateMulti = vi.fn(async () => ({ items }));
    const app = buildApp({
      production: true,
      config: { ...config, databasePath: ':memory:' },
      orderToolClient: { getStatus: async () => ({ status: 'not_found' }), close: async () => undefined },
      policyPlanReplay: { enabled: true },
      handoffClassifier: { classify },
      generate: { generate, generateMulti }
    });
    try {
      const response = await app.inject({
        method: 'POST',
url: '/api/chat',
        headers: { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' },
        payload: { question: QUESTION, policyResponseVersion: 2 }
      });
      expect(response.statusCode).toBe(200);
      expect(classify).toHaveBeenCalledTimes(1);
      expect(classify.mock.calls[0]![0]).not.toHaveProperty('policyPlanning');
      expect(readPlan).not.toHaveBeenCalled();
      expect(generateMulti).not.toHaveBeenCalled();
      expect(generate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ question: QUESTION }));
    } finally {
      await app.close();
    }
  });

  it('协商 v2 后按原顺序返回两项带出处的答复，只分类一次', async () => {
    const result = await ask(QUESTION, 2, true, standardPlan);
    expect(result.statusCode).toBe(200);
    expect(result.classify).toHaveBeenCalledTimes(1);
    expect(result.body).toMatchObject({ status: 'multi_policy',
schemaVersion: 2,
items: [
      { id: 'q1', status: 'answered', source: { id: 'faq-return-refund' } },
      { id: 'q2', status: 'answered', source: { id: 'faq-refund-timeline' } }
    ] });
    expect(result.generate.generateMulti).toHaveBeenCalledTimes(1);
    const input = vi.mocked(result.generate.generateMulti!).mock.calls[0]![0];
    expect(input.items.map((item) => item.question)).toEqual([
      '退货验收无误后，多久发起退款？', '退款发起后多久到账？'
    ]);
  });

  it('SSE 对无问号双问共用一次分类，可信度越界也保留经核验的计划', async () => {
    const first = '退货验收无误后多久发起退款';
    const second = '也想知道退款发起后多久到账';
    const prefix = '如果是跨境支付';
    const question = `${prefix}，${first}，${second}`;
    const result = await ask(question, 2, true, { intent: 'policy',
splitConfidence: 2,
policyPlan: {
      kind: 'multiple', items: [first, second], sharedContext: { quote: prefix, appliesTo: ['q1', 'q2'] }
    } }, true);
    expect(result.body).toMatchObject({ status: 'multi_policy' });
    expect(result.provider).toHaveBeenCalledTimes(1);
    const input = vi.mocked(result.generate.generateMulti!).mock.calls[0]![0];
    expect(input.items.map((item) => item.question)).toEqual([`${prefix}，${first}`, `${prefix}，${second}`]);
    const plan = result.events.find((event) => event.stage === 'chat.policy_plan' && event.status === 'completed');
    expect(plan.attributes).toMatchObject({ modelPlanKind: 'multiple', planKind: 'multiple' });
    expect(plan.attributes).not.toHaveProperty('splitConfidence');
    expect(JSON.stringify(plan)).not.toContain(prefix);
  });

  it.each([false, true])('口语衔接核验后返回两项，仅问段进入生成（SSE=%s）', async (sse) => {
    const first = '退货验收无误后多久发起退款';
    const second = '退款发起后多久到账';
    const bridge = '顺便问下';
    const question = `${first}，${bridge}，${second}`;
    const result = await ask(question, 2, true, { intent: 'policy',
splitConfidence: 0.1,
policyPlan: {
      kind: 'multiple', items: [first, second], discourse: { betweenItems: bridge }
    } }, sse);

    expect(result.body).toMatchObject({ status: 'multi_policy',
items: [
      { id: 'q1', status: 'answered', source: { id: 'faq-return-refund' } },
      { id: 'q2', status: 'answered', source: { id: 'faq-refund-timeline' } }
    ] });
    expect(result.provider).toHaveBeenCalledTimes(1);
    expect(result.generate.generate).not.toHaveBeenCalled();
    expect(result.generate.generateMulti).toHaveBeenCalledTimes(1);
    const generation = vi.mocked(result.generate.generateMulti!).mock.calls[0]![0];
    expect(generation.items.map((item) => item.question)).toEqual([first, second]);
    expect(JSON.stringify(result.body)).not.toContain(bridge);
    const stage = result.events.find((event) => event.stage === 'chat.policy_plan' && event.status === 'completed');
    if (sse) {
      expect(stage?.attributes).toMatchObject({ planKind: 'multiple', splitConfidence: 0.1 });
      expect(JSON.stringify(stage)).not.toContain(bridge);
    }
  });

  it('人工意图独立于政策计划，非法业务意图仍返回可重试错误', async () => {
    const handoff = await ask('退货政策我看过了，帮我转人工', 2, true, { intent: 'handoff', policyPlan: 7 });
    expect(handoff.body).toMatchObject({ status: 'handoff' });
    expect(handoff.provider).toHaveBeenCalledTimes(1);
    const invalid = await ask(QUESTION, 2, true, { ...standardPlan, intent: 'unknown' });
    expect(invalid.statusCode).toBe(502);
    expect(invalid.body).toMatchObject({ status: 'upstream_error' });
  });

  it.each([
    ['too_many', 'too_many_items'],
    ['uncertain', 'ambiguous_split']
  ])('模型声明 %s 时传完整原问并记录 %s', async (kind, reason) => {
    const question = '退货多久验收，退款多久发起，退款发起后什么时候到账';
    const result = await ask(question, 2, true, { intent: 'policy', policyPlan: { kind } }, true);
    expect(result.body).toMatchObject({ status: 'insufficient_evidence' });
    expect(result.events.find((event) => event.stage === 'chat.policy_plan' && event.status === 'completed')?.attributes)
      .toMatchObject({ modelPlanKind: kind, planKind: 'fallback', planReason: reason });
    expect(result.generate.generate).toHaveBeenCalledWith(expect.objectContaining({ question }));
    expect(result.provider).toHaveBeenCalledTimes(1);
  });

  it.each(['漏掉共同前提', '漏掉第三问', '只解释余文的一部分', '把第一问内部条件标成共享'] as const)(
    '%s 时整句回退，不额外请求分类', async (kind) => {
      const first = '退货验收无误后多久发起退款';
      const second = '退款发起后多久到账';
      const prefix = kind === '漏掉共同前提' ? '如果是跨境支付，' : '';
      const suffix = kind === '漏掉第三问' ? '，需要支付手续费吗' : '';
      const between = kind === '只解释余文的一部分' ? '，顺便问下，如果是跨境支付，' : '，';
      const discourse = kind === '只解释余文的一部分' ? { betweenItems: '顺便问下' } : undefined;
      const sharedContext = kind === '把第一问内部条件标成共享'
        ? { quote: '验收无误后', appliesTo: ['q1', 'q2'] } : undefined;
      const question = `${prefix}${first}${between}${second}${suffix}`;
      const result = await ask(question, 2, true, { intent: 'policy',
splitConfidence: 0.9,
policyPlan: {
        kind: 'multiple', items: [first, second], sharedContext, discourse
      } }, true);
      expect(result.body).toMatchObject({ status: 'insufficient_evidence' });
      expect(result.provider).toHaveBeenCalledTimes(1);
      expect(result.generate.generate).toHaveBeenCalledWith(expect.objectContaining({ question }));
      expect(result.generate.generateMulti).not.toHaveBeenCalled();
      const plan = result.events.find((event) => event.stage === 'chat.policy_plan' && event.status === 'completed');
      expect(plan.attributes).toMatchObject({ modelPlanKind: 'multiple', planKind: 'fallback', planReason: 'invalid_plan', splitConfidence: 0.9 });
    }
  );

  it.each([
    '退货验收无误后多久发起退款？',
    '退款多久发起？多久到账？运费谁承担？',
    '退货条件和退款时间是什么？'
  ])('未命中双问时沿用单问响应：%s', async (question) => {
    const result = await ask(question);
    expect(result.body).not.toHaveProperty('items');
    expect(result.generate.generateMulti).not.toHaveBeenCalled();
    expect(result.generate.generate).toHaveBeenCalledTimes(1);
  });

  it('未协商 v2 或服务端关闭时沿用既有响应', async () => {
    for (const result of [await ask(QUESTION, null), await ask(QUESTION, 2, false)]) {
      expect(result.body).not.toHaveProperty('items');
      expect(result.generate.generateMulti).not.toHaveBeenCalled();
      expect(result.classify).toHaveBeenCalledTimes(1);
    }
  });
});
