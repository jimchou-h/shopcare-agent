import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app';
import type { EmbeddingClient } from '../src/server/faq/vector';
import type { RerankClient } from '../src/server/faq/hybrid';
import {
  ALLOWED_ATTRIBUTE_KEYS,
  createRecordingTracer,
  sanitizeAttributes,
  type TraceRecord
} from '../src/server/tracing';
import type { ChatResponse } from '../src/shared/chat';

/** 内存出口：测试直接检查传给导出器的记录，不依赖标准输出。 */
function recordingTracer() {
  const records: TraceRecord[] = [];
  const tracer = createRecordingTracer({ sink: { record: (record) => records.push(record) } });
  return { records, tracer };
}

const embedding: EmbeddingClient = {
  model: 'fake',
  dimensions: 4,
  embed: async (inputs) =>
    inputs.map((text) =>
      text.includes('换货') && text.includes('期限') ? [1, 0, 0, 0] : [0, 1, 0, 0]
    )
};

/** 把含「7 天」的期限条款压到后面，其余条款提到前面。 */
const demotingRerank: RerankClient = {
  model: 'demoting',
  rank: async (_query, documents) =>
    documents.map((document, index) => ({
      index,
      relevance: document.includes('7 天') ? 0 : 1
    }))
};

function span(record: TraceRecord, name: string) {
  return record.spans.find((item) => item.name === name);
}

describe('POST /api/chat 追踪', () => {
  it('交接动作仅记录固定动作、结果、状态与耗时，不泄露标识和凭证', async () => {
    const { records, tracer } = recordingTracer();
    const app = buildApp({ config: { chatMode: 'preset', databasePath: ':memory:' }, tracer });
    try {
      const claim = await app.inject({ method: 'POST', url: '/api/demo/session' });
      const raw = claim.headers['set-cookie'];
      const cookie = (Array.isArray(raw) ? raw[0] : raw)!.split(';')[0]!;
      const chat = await app.inject({ method: 'POST', url: '/api/chat', headers: { cookie }, payload: { question: '转人工' } });
      const ticketId = chat.json().ticket.ticketId as string;
      for (const action of ['claim', 'close', 'resume']) {
        await app.inject({ method: 'POST', url: `/api/handoff/${ticketId}/actions`, headers: { cookie }, payload: { action } });
      }
      const spans = records.flatMap((record) => record.spans).filter((item) => item.name === 'handoff.action');
      expect(spans.map((item) => item.attributes.handoffAction)).toEqual(['create', 'claim', 'close', 'resume']);
      expect(spans.every((item) => item.durationMs >= 0 && typeof item.attributes.handoffResult === 'string')).toBe(true);
      const serialized = JSON.stringify(records);
      expect(serialized).not.toContain(ticketId);
      expect(serialized).not.toContain(cookie);
      expect(serialized).not.toContain('confirmationId');
      expect(serialized).not.toContain('orderId');
      expect(sanitizeAttributes({ handoffAction: '13812345678', handoffState: 'HT-private', handoffResult: 'private_data' })).toEqual({});
    } finally { await app.close(); }
  });
  it('启用追踪时返回诊断 ID，并在同一 Trace 内给出检索、证据与路由阶段', async () => {
    const { records, tracer } = recordingTracer();
    const app = buildApp({
      config: { chatMode: 'preset', databasePath: ':memory:' },
      tracer
    });

    const response = await app.inject({
      method: 'POST',
      url: '/api/chat',
      payload: { question: '换货期限是多久？' }
    });
    await app.close();

    expect(response.statusCode).toBe(200);
    // 诊断 ID 只在响应头出现，响应体保持既有契约。
    const traceId = response.headers['x-shopcare-trace-id'];
    expect(traceId).toMatch(/^[0-9a-f]{32}$/);
    const body = response.json<ChatResponse>();
    expect(body.status).toBe('answered');
    if (body.status !== 'answered') {
      return;
    }
    expect(body.source.id).toBe('faq-exchange-window');
    expect(Object.keys(body).sort()).toEqual(['answer', 'mode', 'source', 'status']);

    expect(records).toHaveLength(1);
    const record = records[0]!;
    expect(record.traceId).toBe(traceId);
    expect(record.route).toBe('chat');
    expect(record.attributes.capability).toBe('policy');
    expect(record.attributes.httpStatus).toBe(200);

    // 护栏、路由、召回与证据判定都能在同一轨迹里对上。
    expect(span(record, 'chat.guardrail')?.attributes.decision).toBe('allow');
    expect(span(record, 'chat.route')?.attributes.capability).toBe('policy');
    const retrieval = span(record, 'retrieval.candidates');
    expect(retrieval?.attributes.requested).toBe('rule');
    expect(retrieval?.attributes.actualRoute).toBe('rule');
    expect(retrieval?.attributes.candidateIds).toEqual(['faq-exchange-window']);
    const evidence = span(record, 'evidence.decision');
    expect(evidence?.attributes.decision).toBe('accepted');
    expect(evidence?.attributes.evidenceId).toBe('faq-exchange-window');
    // 每个阶段都有耗时，排障时能看出慢在哪一段。
    expect(retrieval!.durationMs).toBeGreaterThanOrEqual(0);
    expect(evidence!.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('追踪关闭时没有诊断响应头，也不产生任何轨迹', async () => {
    // 显式关闭：未注入 tracer，配置默认关闭，不创建任何出口。
    const app = buildApp({
      config: { chatMode: 'preset', databasePath: ':memory:', traceMode: 'off' }
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/chat',
      payload: { question: '换货期限是多久？' }
    });
    await app.close();

    expect(response.headers['x-shopcare-trace-id']).toBeUndefined();
    expect(response.json<ChatResponse>().status).toBe('answered');
  });

  it('重排把期限条款从第一位挤下去时，轨迹保留前后名次且最终仍引用期限条款', async () => {
    const { records, tracer } = recordingTracer();
    const app = buildApp({
      config: {
        chatMode: 'preset',
        retrievalStrategy: 'rrf-rerank',
        databasePath: ':memory:'
      },
      embeddingClient: embedding,
      rerankClient: demotingRerank,
      tracer
    });

    const response = await app.inject({
      method: 'POST',
      url: '/api/chat',
      payload: { question: '换货期限是多久？' }
    });
    await app.close();

    const body = response.json<ChatResponse>();
    expect(body.status).toBe('answered');
    if (body.status !== 'answered') {
      return;
    }
    // 重排可改变名次，但不能改变唯一适用的条款。
    expect(body.source.id).toBe('faq-exchange-window');

    const record = records[0]!;
    const rerank = span(record, 'retrieval.rerank');
    expect(rerank?.attributes.applied).toBe(true);
    const before = rerank?.attributes.beforeIds as string[];
    const after = rerank?.attributes.afterIds as string[];
    expect(before[0]).toBe('faq-exchange-window');
    expect(after[0]).not.toBe('faq-exchange-window');
    expect(after.indexOf('faq-exchange-window')).toBeGreaterThan(0);
    // 召回在重排之前结束，时间线不应看起来像「先重排、后召回」。
    expect(span(record, 'retrieval.candidates')!.endedAt).toBeLessThanOrEqual(
      span(record, 'retrieval.rerank')!.endedAt
    );
    // 最终引用仍是期限条款，说明重排掉位没有让证据判定跟着改变。
    expect(span(record, 'evidence.decision')?.attributes.evidenceId).toBe('faq-exchange-window');
  });

  it('证据被判歧义时记录稳定原因码，而不是只有一段文案', async () => {
    const { records, tracer } = recordingTracer();
    const app = buildApp({
      config: { chatMode: 'preset', databasePath: ':memory:' },
      tracer
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/chat',
      payload: { question: '换货的期限和条件是什么？' }
    });
    await app.close();

    expect(response.json<ChatResponse>().status).toBe('insufficient_evidence');
    const evidence = span(records[0]!, 'evidence.decision');
    expect(evidence?.attributes.decision).toBe('clarify');
    expect(evidence?.attributes.reasonCode).toBe('ambiguous_request');

    // 无候选是另一条稳定原因，便于评测按原因聚合。
    const second = recordingTracer();
    const app2 = buildApp({
      config: { chatMode: 'preset', databasePath: ':memory:' },
      tracer: second.tracer
    });
    await app2.inject({
      method: 'POST',
      url: '/api/chat',
      payload: { question: '会员积分怎么兑换？' }
    });
    await app2.close();
    expect(span(second.records[0]!, 'evidence.decision')?.attributes.reasonCode).toBe(
      'no_candidate'
    );
  });

  it('轨迹只保留允许列表字段，问句、订单号与凭证都不会进入导出', () => {
    const sanitized = sanitizeAttributes({
      candidateIds: ['faq-exchange-window', 'faq-exchange-condition'],
      evidenceId: 'faq-exchange-window',
      question: '我的手机号 13812345678 能换货吗',
      answer: '内部回答正文',
      orderId: 'SC-ABCDEFGHJKLM',
      visitorId: 'visitor_abc',
      cookie: 'shopcare_demo=token',
      authorization: 'Bearer sk-live',
      traceId: 'should-not-be-an-attribute'
    });

    expect(Object.keys(sanitized).sort()).toEqual(['candidateIds', 'evidenceId']);
    for (const key of Object.keys(sanitized)) {
      expect(ALLOWED_ATTRIBUTE_KEYS.has(key)).toBe(true);
    }
    // 候选列表做上限截断，避免异常长度撑爆单条轨迹。
    const many = sanitizeAttributes({
      candidateIds: Array.from({ length: 30 }, (_value, index) => `faq-${index}`)
    });
    expect(many.candidateIds).toHaveLength(10);
  });
});
