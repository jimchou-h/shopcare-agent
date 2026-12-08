import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type { IntentClassifier } from '../src/server/chat/handoff';
import type { DeepSeekGenerator } from '../src/server/deepseek/client';
import type { EmbeddingClient } from '../src/server/faq/vector';
import type { RerankClient } from '../src/server/faq/hybrid';
import { createRecordingTracer, type TraceRecord } from '../src/server/tracing';

const QUESTION = '退货验收无误后，多久发起退款？退款发起后多久到账？';
const VECTOR_DELAY_MS = 80;
const RERANK_DELAY_MS = 40;

const PLAN = {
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
  sharedConditions: [{ fragment: '验收无误后' }]
};

function answered(id: 'q1' | 'q2') {
  return id === 'q1'
    ? {
        id,
        status: 'answered' as const,
        faqId: 'faq-return-refund',
        evidenceQuote: '验收无误后 3 个工作日内发起退款',
        answer: '商家签收并验收无误后 3 个工作日内发起退款。'
      }
    : {
        id,
        status: 'answered' as const,
        faqId: 'faq-refund-timeline',
        evidenceQuote: '原支付渠道通常在 1–7 个工作日内退回',
        answer: '退款发起后，原支付渠道通常在 1–7 个工作日内退回。'
      };
}

/** 向量替身固定延迟：子项阶段耗时若仍写死为 0，这里会直接暴露。 */
const slowEmbedding: EmbeddingClient = {
  model: 'slow',
  dimensions: 4,
  embed: async (inputs) => {
    await new Promise((resolve) => setTimeout(resolve, VECTOR_DELAY_MS));
    return inputs.map(() => [1, 0, 0, 0] as number[]);
  }
};

function build(
  records: TraceRecord[],
  options: { rerankClient?: RerankClient; timeoutMs?: number } = {}
) {
  const classifier: IntentClassifier = {
    classify: vi.fn(async () => 'policy' as const),
    classifyAndPlan: vi.fn(async () => ({ intent: 'policy', policyPlan: PLAN }))
  };
  const generate: DeepSeekGenerator = {
    generate: vi.fn(async () => ({ status: 'insufficient_evidence' as const })),
    generateMulti: vi.fn(async () => ({ items: [answered('q1'), answered('q2')] }))
  };
  return buildApp({
    config: {
      chatMode: 'deepseek',
      deepseekApiKey: 'sk-server-test',
      policyAnswerChain: 'simplified',
      retrievalStrategy: 'rrf-rerank',
      rerankEnabled: Boolean(options.rerankClient),
      multiPolicy: {
        enabled: true,
        ...(options.timeoutMs ? { retrievalTimeoutMs: options.timeoutMs } : {})
      },
      databasePath: ':memory:'
    },
    handoffClassifier: classifier,
    generate,
    embeddingClient: slowEmbedding,
    ...(options.rerankClient ? { rerankClient: options.rerankClient } : {}),
    tracer: createRecordingTracer({ sink: { record: (record) => records.push(record) } })
  });
}

function parseSse(body: string) {
  return body
    .split('\n\n')
    .map((block) =>
      block
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n')
        .trim()
    )
    .filter(Boolean)
    .map((data) => JSON.parse(data));
}

function stageEvents(body: string, stage: string) {
  return parseSse(body).filter((event) => event.type === 'stage' && event.stage === stage);
}

/** 终态必须落回同一子项自己的开始序号；串号时这里直接失败。 */
function expectTerminalsOnOwnStart(events: ReturnType<typeof stageEvents>) {
  const starts = new Map(
    events
      .filter((event) => event.status === 'running')
      .map((event) => [event.sequence, event.attributes.itemId])
  );
  const terminals = events.filter((event) => event.status !== 'running');
  for (const terminal of terminals) {
    expect(starts.get(terminal.sequence)).toBe(terminal.attributes.itemId);
  }
  return terminals;
}

describe('双诉求子项阶段耗时取实测值', () => {
  it('两个子项的召回阶段都记录向量替身的实际延迟', async () => {
    const records: TraceRecord[] = [];
    const app = build(records);
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' },
        payload: { question: QUESTION, policyResponseVersion: 2 }
      });
      expect(response.json()).toMatchObject({ status: 'multi_policy' });
    } finally {
      await app.close();
    }

    const spans = records[0]!.spans.filter(
      (item) => item.name === 'retrieval.candidates' && item.attributes.itemId !== undefined
    );
    expect(spans.map((item) => item.attributes.itemId).sort()).toEqual(['q1', 'q2']);
    for (const item of spans) {
      expect(item.durationMs).toBeGreaterThanOrEqual(VECTOR_DELAY_MS / 2);
    }
  });

  it('SSE 页面进度里的子项召回耗时同样是实测值', async () => {
    const records: TraceRecord[] = [];
    const app = build(records);
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat/stream',
        headers: {
          accept: 'text/event-stream',
          host: 'eval.shopcare.test',
          origin: 'http://eval.shopcare.test'
        },
        payload: { question: QUESTION, policyResponseVersion: 2 }
      });
      const events = parseSse(response.body);
      const stages = events.filter(
        (event) =>
          event.type === 'stage' &&
          event.stage === 'retrieval.candidates' &&
          event.status === 'completed'
      );
      expect(stages.map((event) => event.attributes.itemId).sort()).toEqual(['q1', 'q2']);
      for (const event of stages) {
        expect(event.durationMs).toBeGreaterThanOrEqual(VECTOR_DELAY_MS / 2);
      }
    } finally {
      await app.close();
    }
  });

  it('两个子项的重排都有终态与实测耗时，页面不再停在进行中', async () => {
    const rerankClient: RerankClient = {
      model: 'slow-rerank',
      rank: async (_query, documents) => {
        await new Promise((resolve) => setTimeout(resolve, RERANK_DELAY_MS));
        return documents.map((_doc, index) => ({ index, relevance: documents.length - index }));
      }
    };
    const records: TraceRecord[] = [];
    const app = build(records, { rerankClient });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat/stream',
        headers: {
          accept: 'text/event-stream',
          host: 'eval.shopcare.test',
          origin: 'http://eval.shopcare.test'
        },
        payload: { question: QUESTION, policyResponseVersion: 2 }
      });
      const events = parseSse(response.body);
      const stages = events.filter(
        (event) => event.type === 'stage' && event.stage === 'retrieval.rerank'
      );
      // 开始事件两条、终态事件两条；终态按序列号回到各自的开始事件上。
      expect(stages.filter((event) => event.status === 'running')).toHaveLength(2);
      const completed = stages.filter((event) => event.status === 'completed');
      expect(completed).toHaveLength(2);
      expect(completed.map((event) => event.attributes.itemId).sort()).toEqual(['q1', 'q2']);
      for (const event of completed) {
        expect(event.durationMs).toBeGreaterThanOrEqual(RERANK_DELAY_MS / 2);
      }
    } finally {
      await app.close();
    }

    const spans = records[0]!.spans.filter((item) => item.name === 'retrieval.rerank');
    expect(spans.map((item) => item.attributes.itemId).sort()).toEqual(['q1', 'q2']);
    for (const item of spans) {
      expect(item.durationMs).toBeGreaterThanOrEqual(RERANK_DELAY_MS / 2);
      expect(item.attributes.applied).toBe(true);
    }
  });

  it('重排期间超时也补终态，失败原因进入轨迹', async () => {
    const hanging: RerankClient = {
      model: 'hanging-test',
      rank: async () => new Promise<never>(() => {})
    };
    const records: TraceRecord[] = [];
    const app = build(records, { rerankClient: hanging, timeoutMs: 500 });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: { host: 'eval.shopcare.test', origin: 'http://eval.shopcare.test' },
        payload: { question: QUESTION, policyResponseVersion: 2 }
      });
      expect(response.json()).toMatchObject({
        status: 'multi_policy',
        items: [
          { status: 'unavailable', reason: 'retrieval_timeout' },
          { status: 'unavailable', reason: 'retrieval_timeout' }
        ]
      });
    } finally {
      await app.close();
    }

    const spans = records[0]!.spans.filter((item) => item.name === 'retrieval.rerank');
    expect(spans.map((item) => item.attributes.itemId).sort()).toEqual(['q1', 'q2']);
    for (const item of spans) {
      expect(item.attributes.reason).toBe('timeout');
    }
  });

  it('第二项先完成时，终态回到自己的开始序号', async () => {
    const skewed: RerankClient = {
      model: 'skewed-rerank',
      rank: async (query, documents) => {
        // 完成顺序与开始顺序相反：先完成的子项不能领走另一项的开始序号。
        await new Promise((resolve) =>
          setTimeout(resolve, query.includes('到账') ? 20 : 200)
        );
        return documents.map((_doc, index) => ({ index, relevance: documents.length - index }));
      }
    };
    const records: TraceRecord[] = [];
    const app = build(records, { rerankClient: skewed });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat/stream',
        headers: {
          accept: 'text/event-stream',
          host: 'eval.shopcare.test',
          origin: 'http://eval.shopcare.test'
        },
        payload: { question: QUESTION, policyResponseVersion: 2 }
      });
      const terminals = expectTerminalsOnOwnStart(stageEvents(response.body, 'retrieval.rerank'));
      // 序号配对之外，耗时也要跟着各自的子项走。
      expect(terminals.map((event) => event.attributes.itemId)).toEqual(['q2', 'q1']);
      expect(terminals[0]!.durationMs).toBeLessThan(terminals[1]!.durationMs);
      expectTerminalsOnOwnStart(stageEvents(response.body, 'retrieval.candidates'));
    } finally {
      await app.close();
    }
  });

  it('第一项超时后，另一项的终态仍配回自己的开始序号', async () => {
    const partiallyHanging: RerankClient = {
      model: 'partially-hanging',
      rank: async (query, documents) =>
        query.includes('到账')
          ? documents.map((_doc, index) => ({ index, relevance: documents.length - index }))
          : new Promise<never>(() => {})
    };
    const records: TraceRecord[] = [];
    const app = build(records, { rerankClient: partiallyHanging, timeoutMs: 500 });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat/stream',
        headers: {
          accept: 'text/event-stream',
          host: 'eval.shopcare.test',
          origin: 'http://eval.shopcare.test'
        },
        payload: { question: QUESTION, policyResponseVersion: 2 }
      });
      const terminals = expectTerminalsOnOwnStart(stageEvents(response.body, 'retrieval.rerank'));
      const q1 = terminals.find((event) => event.attributes.itemId === 'q1');
      expect(q1).toMatchObject({ status: 'failed', attributes: { reason: 'timeout' } });
      expectTerminalsOnOwnStart(stageEvents(response.body, 'retrieval.candidates'));
    } finally {
      await app.close();
    }
  });
});
