import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type { ChatResponse } from '../src/shared/chat';

const HEADERS = {
  host: 'eval.shopcare.test',
  origin: 'http://eval.shopcare.test'
};

function productApp(classify = vi.fn(async () => 'product_qa' as const)) {
  const app = buildApp({
    config: {
      chatMode: 'deepseek',
      deepseekApiKey: 'sk-server-test',
      policyAnswerChain: 'simplified',
      retrievalStrategy: 'rrf-rerank'
    },
    handoffClassifier: { classify }
  });
  return { app, classify };
}

async function ask(app: Awaited<ReturnType<typeof buildApp>>, question: string): Promise<ChatResponse> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/chat',
    headers: HEADERS,
    payload: { question }
  });
  expect(response.statusCode).toBe(200);
  return response.json<ChatResponse>();
}

describe('POST /api/chat 商品资料问答', () => {
  it('明确型号返回该型号资料片段与商品出处，L1 与 L1 Pro 配件互不串', async () => {
    const { app } = productApp();
    try {
      const l1 = await ask(app, 'L1 的原装配件有哪些？');
      expect(l1.status).toBe('answered');
      if (l1.status !== 'answered') return;
      expect(l1.answer).toContain('USB-C 充电线');
      expect(l1.answer).not.toContain('磁吸充电线');
      expect(l1.source).toMatchObject({
        kind: 'product',
        id: 'product:l1:accessories',
        model: 'L1',
        productId: 'l1'
      });

      const pro = await ask(app, 'L1 Pro 的原装配件有哪些？');
      expect(pro.status).toBe('answered');
      if (pro.status !== 'answered') return;
      expect(pro.answer).toContain('磁吸充电线');
      expect(pro.answer).not.toContain('USB-C 充电线');
      expect(pro.source.id).toBe('product:l1-pro:accessories');
    } finally {
      await app.close();
    }
  });

  it('普通政策问法仍返回政策出处，不因商品资料改变响应字段', async () => {
    const app = buildApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: HEADERS,
        payload: { question: '签收后几天内可以退货？' }
      });
      expect(response.statusCode).toBe(200);
      const body = response.json<ChatResponse>();
      expect(body.status).toBe('answered');
      if (body.status !== 'answered') return;
      expect(body.source.id).toMatch(/^faq-/u);
      expect(body.source.kind ?? 'faq').toBe('faq');
    } finally {
      await app.close();
    }
  });

  it('SSE 终态与 JSON 使用同一答复与商品出处', async () => {
    const { app } = productApp();
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat/stream',
        headers: { ...HEADERS, accept: 'text/event-stream', 'x-shopcare-answer-stream': '1' },
        payload: { question: 'L1 的续航多久？' }
      });
      expect(response.statusCode).toBe(200);
      const events = response.body
        .split('\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => JSON.parse(line.slice(6)));
      const final = events.find((event) => event.type === 'final');
      expect(final).toBeDefined();
      expect(final.response.status).toBe('answered');
      expect(final.response.answer).toContain('6 小时');
      expect(final.response.source).toMatchObject({ kind: 'product', id: 'product:l1:spec' });
    } finally {
      await app.close();
    }
  });
});
