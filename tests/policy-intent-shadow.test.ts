import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import {
  createShadowIntentObserver,
  type IntentProposer,
  type ShadowVerdict
} from '../scripts/eval/policy-intent-shadow';
import type { TraceRecord } from '../src/server/tracing/index';

const HOST = 'shadow.shopcare.test';

interface AskOptions {
  question: string;
  enabled?: boolean;
  propose?: IntentProposer;
  onShadow?: (verdict: ShadowVerdict) => void;
  sink?: TraceRecord[];
}

async function ask(options: AskOptions) {
  const traces = options.sink ?? [];
  const app = buildApp({
    config: { chatMode: 'preset', databasePath: ':memory:', traceMode: 'local' },
    tracer: undefined,
    observePolicyCandidates: options.enabled
      ? createShadowIntentObserver({
          enabled: true,
          ...(options.propose ? { propose: options.propose } : {}),
          observe: options.onShadow
        })
      : undefined,
    rateLimit: { limit: 100_000, windowMs: 60_000 }
  });
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: { host: HOST, origin: `http://${HOST}` },
      payload: { question: options.question }
    });
    return { body: response.json<{ status: string }>(), statusCode: response.statusCode };
  } finally {
    await app.close();
  }
}

function validProposal(question: string, overrides: Record<string, unknown> = {}): unknown {
  const full = { start: 0, end: question.length, quote: question };
  return {
    state: 'resolved',
    topic: { value: 'refund', source: { start: 0, end: 2, quote: '退款' } },
    matter: { value: 'refund_arrival', source: { start: 0, end: 2, quote: '退款' } },
    objects: [{ value: 'refund', source: { start: 0, end: 2, quote: '退款' } }],
    conditions: [],
    background: [],
    negatedMatters: [],
    question: full,
    ...overrides
  };
}

describe('单诉求影子链路', () => {
  it('默认不启用影子时零模型提案调用，HTTP 答复照常', async () => {
    const propose = { propose: vi.fn(async () => validProposal('退款原路退到哪里？')) };
    const result = await ask({ question: '退货需要什么条件？', propose });
    expect(propose.propose).not.toHaveBeenCalled();
    expect(result.statusCode).toBe(200);
    expect(result.body.status).toBe('answered');
  });

  it('主题不属于退货或退款且主题未知时影子模型调用为零', async () => {
    const propose = { propose: vi.fn(async () => validProposal('退款原路退到哪里？')) };
    for (const question of [
      '运费怎么算？',
      '换货商品要保持什么状态？',
      '改地址的运费是多少？',
      '保修期限是多久？'
    ]) {
      const verdicts: ShadowVerdict[] = [];
      const result = await ask({
        question,
        enabled: true,
        propose,
        onShadow: (verdict) => verdicts.push(verdict)
      });
      expect(result.statusCode).toBe(200);
      expect(verdicts[0]?.status).toBe('skipped');
      expect(verdicts[0]?.reasonCode).toBe('out_of_scope');
    }
    expect(propose.propose).not.toHaveBeenCalled();
  });

  it('明确单诉求由规则产出 q1 与可核对的引文范围', async () => {
    const verdicts: ShadowVerdict[] = [];
    const result = await ask({
      question: '验收退货商品时，对原包装有什么要求？',
      enabled: true,
      onShadow: (verdict) => verdicts.push(verdict)
    });
    expect(result.body.status).toBe('answered');
    const verdict = verdicts[0]!;
    expect(verdict.status).toBe('evaluated');
    const plan = verdict.plan!;
    expect(plan.id).toBe('q1');
    expect(plan.verified.basis).toBe('rule_verified');
    expect(plan.verified.intent.state).toBe('resolved');
    if (plan.verified.intent.state !== 'resolved') {
      return;
    }
    expect(plan.verified.intent.topic.value).toBe('return');
    expect(plan.verified.intent.matter.value).toBe('return_condition');
    expect(plan.verified.intent.objects.map((item) => item.value)).toContain('packaging');
    expect(plan.verified.intent.question.quote.length).toBeGreaterThan(0);
  });

  it('结构合法但事项错误的模型提案不能挤掉原问入模候选，也不授予回退权限', async () => {
    const verdicts: ShadowVerdict[] = [];
    const propose = { propose: vi.fn(async () => validProposal('退款原路退到哪里？')) };
    await ask({
      question: '退款原路退到哪里？',
      enabled: true,
      propose,
      onShadow: (verdict) => verdicts.push(verdict)
    });
    expect(propose.propose).toHaveBeenCalledTimes(1);
    const verdict = verdicts[0]!;
    expect(verdict.status).toBe('evaluated');
    expect(verdict.plan?.verified.basis).toBe('model_proposed');
    expect(verdict.retainedCandidateIds).toContain('faq-refund-route');
    expect(verdict.fallbackEligible).toBe(false);
  });

  it('引文范围与脱敏文本不符的提案被拒，HTTP 答复不受影响', async () => {
    const verdicts: ShadowVerdict[] = [];
    const propose = { propose: vi.fn(async () =>
      validProposal('退款原路退到哪里？', {
        matter: {
          value: 'refund_arrival',
          source: { start: 0, end: 2, quote: '不存在的引文' }
        }
      })) };
    const result = await ask({
      question: '退款多久到账？',
      enabled: true,
      propose,
      onShadow: (verdict) => verdicts.push(verdict)
    });
    expect(result.statusCode).toBe(200);
    expect(verdicts[0]?.status).toBe('rejected');
    expect(verdicts[0]?.reasonCode).toBe('invalid_span');
    expect(verdicts[0]?.fallbackEligible).toBe(false);
  });

  it('影子结果只记录枚举与条款 ID，问句、引文与位置不入 Trace', async () => {
    const spans: Array<{ name: string; attributes: Record<string, unknown> }> = [];
    const records: TraceRecord[] = [];
    const app = buildApp({
      config: { chatMode: 'preset', databasePath: ':memory:', traceMode: 'local' },
      tracer: {
        mode: 'local' as const,
        start: () => ({
          enabled: true,
          traceId: 'shadow-trace',
          setAttribute: () => undefined,
          addSpan: (name: string, attributes: Record<string, unknown>) => {
            spans.push({ name, attributes });
          },
          startSpan: () => undefined,
          end: () => undefined
        }),
        shutdown: async () => undefined
      },
      observePolicyCandidates: createShadowIntentObserver({
        enabled: true,
        propose: { propose: vi.fn(async () => validProposal('退款原路退到哪里？')) }
      }),
      rateLimit: { limit: 100_000, windowMs: 60_000 }
    });
    try {
      await app.inject({
        method: 'POST',
        url: '/api/chat',
        headers: { host: HOST, origin: `http://${HOST}` },
        payload: { question: '原包装有什么要求？' }
      });
    } finally {
      await app.close();
    }
    const shadow = spans.find((span) => span.name === 'shadow.decision');
    expect(shadow).toBeDefined();
    const serialized = JSON.stringify(shadow?.attributes ?? {});
    expect(serialized).not.toContain('原包装');
    expect(serialized).not.toContain('start');
    expect(serialized).not.toContain('quote');
    expect(Object.keys(shadow!.attributes).every((key) => key.startsWith('shadow'))).toBe(true);
    expect(records).toEqual([]);
  });
});
