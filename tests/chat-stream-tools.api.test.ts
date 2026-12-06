import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app';
import { chatStreamEventSchema, type ChatStreamEvent } from '../src/shared/chat-stream';
import type { DemoSessionResponse } from '../src/shared/orders';

const claimed: DemoSessionResponse = {
  status: 'claimed',
  order: {
    orderId: 'SC-AB12CD34EF56',
    productName: '轻量通勤双肩包',
    status: '已签收'
  }
};

function parseEvents(body: string): ChatStreamEvent[] {
  return body
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter(Boolean)
    .map((line) => {
      const parsed = chatStreamEventSchema.safeParse(JSON.parse(line));
      if (!parsed.success) {
        throw new Error(`事件不符合契约：${line}`);
      }
      return parsed.data;
    });
}

describe('SSE 查单路径', () => {
  it('查单与政策问答分别展示实际阶段，且 Trace ID 一致', async () => {
    const app = buildApp({
      config: { chatMode: 'preset', traceMode: 'local' }
    });
    try {
      const claim = await app.inject({
        method: 'POST',
        url: '/api/demo/session',
        payload: {}
      });
      expect(claim.statusCode).toBe(200);
      expect(claim.json()).toMatchObject({ status: 'claimed' });

      const responses: Array<{ body: string; traceId: string }> = [];
      for (const question of ['换货期限是多久？', `查订单 ${claimed.order.orderId}`]) {
        const response = await app.inject({
          method: 'POST',
          url: '/api/chat/stream',
          payload: { question }
        });
        expect(response.statusCode).toBe(200);
        responses.push({
          body: response.body,
          traceId: String(response.headers['x-shopcare-trace-id'])
        });
      }

      const events = responses.map((item) => parseEvents(item.body));
      const policyStages = events[0]
        ?.filter((event) => event.type === 'stage')
        .map((event) => (event.type === 'stage' ? event.stage : ''));
      const orderStages = events[1]
        ?.filter((event) => event.type === 'stage')
        .map((event) => (event.type === 'stage' ? event.stage : ''));

      expect(policyStages).toContain('evidence.decision');
      expect(orderStages).toContain('business.order_query');
      expect(orderStages).not.toContain('generation.answer');
      expect(events[1]?.every((event) => event.traceId === responses[1]?.traceId)).toBe(true);
    } finally {
      await app.close();
    }
  });
});

describe('SSE 换货路径', () => {
  it('换货办理步骤展示真实阶段，等待确认不计入服务端阶段耗时', async () => {
    const app = buildApp({ config: { chatMode: 'preset', traceMode: 'local' } });
    try {
      const claim = await app.inject({
        method: 'POST',
        url: '/api/demo/session',
        payload: {}
      });
      const cookie = String(claim.headers['set-cookie'] ?? '').split(';')[0];
      expect(cookie).toContain('shopcare');

      const responses: Array<{ body: string; traceId: string }> = [];
      for (const question of ['我想换货', '质量问题', '齐全']) {
        const response = await app.inject({
          method: 'POST',
          url: '/api/chat/stream',
          headers: { cookie },
          payload: { question }
        });
        expect(response.statusCode).toBe(200);
        responses.push({
          body: response.body,
          traceId: String(response.headers['x-shopcare-trace-id'])
        });
      }

      const events = responses.map((item) => parseEvents(item.body));
      const routeStages = events.map((list) =>
        list
          .filter((event) => event.type === 'stage' && event.stage === 'chat.route')
          .flatMap((event) => (event.type === 'stage' ? [event.attributes.outcome] : []))
      );
      expect(routeStages[0]).toContain('step');
      expect(routeStages[2]).toContain('summary');

      // 每一步的阶段耗时都是服务端实测，等待用户输入的间隔不进入任何阶段。
      for (const list of events) {
        for (const event of list) {
          if (event.type === 'stage' && event.durationMs !== undefined) {
            expect(event.durationMs).toBeLessThan(1000);
          }
        }
      }
      expect(events[2]?.every((event) => event.traceId === responses[2]?.traceId)).toBe(true);
    } finally {
      await app.close();
    }
  });
});

describe('SSE 其它业务出口', () => {
  it('改地址路径在事件流里有终态，不会以断连结束', async () => {
    const app = buildApp({ config: { chatMode: 'preset', traceMode: 'local' } });
    try {
      const claim = await app.inject({ method: 'POST', url: '/api/demo/session', payload: {} });
      const cookie = String(claim.headers['set-cookie'] ?? '').split(';')[0];

      const response = await app.inject({
        method: 'POST',
        url: '/api/chat/stream',
        headers: { cookie },
        payload: { question: '改地址' }
      });
      expect(response.statusCode).toBe(200);
      const events = parseEvents(response.body);
      const last = events.at(-1);
      expect(last?.type).toBe('final');
      if (last?.type === 'final') {
        expect(last.response).toHaveProperty('status');
      }
    } finally {
      await app.close();
    }
  });

  it('限流失败时 SSE 仍返回错误事件而非空阶段流', async () => {
    const app = buildApp({
      config: { chatMode: 'preset', traceMode: 'local' },
      rateLimit: { limit: 1, windowMs: 60_000 }
    });
    try {
      const first = await app.inject({
        method: 'POST',
        url: '/api/chat/stream',
        payload: { question: '你好' }
      });
      expect(first.statusCode).toBe(200);

      const second = await app.inject({
        method: 'POST',
        url: '/api/chat/stream',
        payload: { question: '你好' }
      });
      const events = parseEvents(second.body);
      expect(events.some((event) => event.type === 'error')).toBe(true);
      expect(events.at(-1)?.type).toBe('error');
    } finally {
      await app.close();
    }
  });
});
