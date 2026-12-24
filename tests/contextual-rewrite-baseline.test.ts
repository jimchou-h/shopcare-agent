import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildApp } from '../src/server/app.js';
import { isCacheEligible, isStandalonePublicQuestion } from '../src/server/chat/answer-cache.js';
import { CHAT_CONTEXT_HEADER } from '../src/shared/context.js';
import { answerChatQuestion, collectGenerationCandidates } from '../src/server/policy/answer-question.js';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION, POLICY_INDEX } from '../src/server/faq/corpus.js';

/**
 * 原问基线复跑：用现有入口在 CHAT_MODE=preset 与零生成替身下对照冻结记录。
 *
 * 不调用真实模型、不联网；耗时只验证为有限非负数，冻结毫秒数仅作采集参考。
 * 同一短问在不同上轮维度下仍给出相同的证据不足结论，证明基线可复跑对照。
 */

const observedSchema = z
  .object({
    status: z.string().min(1),
    sourceId: z.string().nullable(),
    durationMs: z.number().finite().nonnegative()
  })
  .strict();

const baselineEntrySchema = z
  .object({
    question: z.string(),
    presetRule: observedSchema,
    presetBm25: observedSchema,
    candidatesBm25: z
      .object({
        actualRoute: z.string(),
        reason: z.string().nullable(),
        candidates: z.array(z.string()),
        modelInputCandidateIds: z.array(z.string()),
        durationMs: z.number().finite().nonnegative()
      })
      .passthrough(),
    httpJson: z.object({
      statusCode: z.number().int(),
      responseStatus: z.enum(['answered', 'insufficient_evidence']),
      sourceId: z.string().nullable(),
      durationMs: z.number().finite().nonnegative()
    }).strict(),
    sseFinal: z.object({
      statusCode: z.number().int(),
      responseStatus: z.enum(['answered', 'insufficient_evidence']),
      sourceId: z.string().nullable(),
      durationMs: z.number().finite().nonnegative()
    }).strict()
  })
  .passthrough();

const baselineSchema = z
  .object({
    corpusVersion: z.string(),
    corpusFingerprint: z.string(),
    questions: z.array(baselineEntrySchema).length(6),
    reproducibility: z.object({
      unregisteredCompleteQuestion: z.object({
        question: z.string(),
        standalonePublicQuestion: z.literal(false),
        cacheEligible: z.literal(false),
        presetBm25Status: z.literal('answered'),
        presetBm25SourceId: z.literal('faq-refund-partial')
      }),
      sameShortQuestionDifferentPreviousTopics: z.object({
        targetQuestion: z.string(),
        shipping: z.object({
          first: z.object({ sourceId: z.literal('faq-return-shipping') }),
          target: z.object({ status: z.literal('insufficient_evidence'), sourceId: z.null() })
        }),
        window: z.object({
          first: z.object({ sourceId: z.literal('faq-return-window') }),
          target: z.object({ status: z.literal('insufficient_evidence'), sourceId: z.null() })
        })
      })
    })
  })
  .passthrough();

const BASELINE_PATH = 'scripts/eval/dataset/contextual-rewrite-baseline-v1.json';
const HOST = 'eval.shopcare.test';
const ORIGIN = `http://${HOST}`;
const SAME_ORIGIN = { host: HOST, origin: ORIGIN };

function loadBaseline() {
  return baselineSchema.parse(JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as unknown);
}

function sourceIdOf(response: { status: string; source?: { id: string }; sources?: Array<{ id: string }> }): string | null {
  return response.sources?.[0]?.id ?? response.source?.id ?? null;
}

function observedOf(response: { status: string; source?: { id: string }; sources?: Array<{ id: string }> }, ms: number) {
  return {
    status: response.status === 'answered' ? 'answered' as const : 'insufficient_evidence' as const,
    sourceId: sourceIdOf(response),
    durationMs: Number(ms.toFixed(3))
  };
}

async function replayAll() {
  const baseline = loadBaseline();
  expect(baseline.corpusVersion).toBe(FAQ_CORPUS_VERSION);
  expect(baseline.corpusFingerprint).toBe(POLICY_INDEX.fingerprint);

  const app = buildApp({ config: { chatMode: 'preset', retrievalStrategy: 'bm25' } });
  try {
    for (const expected of baseline.questions) {
      const question = expected.question;
      const ruleStart = performance.now();
      const rule = await answerChatQuestion(question, {
        mode: 'preset', strategy: 'rule', corpus: FAQ_CORPUS
      });
      expect(observedOf(rule, performance.now() - ruleStart)).toMatchObject({
        status: expected.presetRule.status,
        sourceId: expected.presetRule.sourceId
      });

      const bm25Start = performance.now();
      const bm25 = await answerChatQuestion(question, {
        mode: 'preset', strategy: 'bm25', corpus: FAQ_CORPUS
      });
      expect(observedOf(bm25, performance.now() - bm25Start)).toMatchObject({
        status: expected.presetBm25.status,
        sourceId: expected.presetBm25.sourceId
      });

      const candidateStart = performance.now();
      const candidates = await collectGenerationCandidates(
        question, FAQ_CORPUS, { mode: 'deepseek', strategy: 'bm25' },
        { retrievalMs: 0, retrievalEndedAt: 0, gateMs: 0 }
      );
      const candidateMs = performance.now() - candidateStart;
      expect(candidates.route.actualRoute).toBe(expected.candidatesBm25.actualRoute);
      expect(candidates.reason ?? null).toBe(expected.candidatesBm25.reason);
      expect(candidates.modelInputCandidateIds ?? candidates.allowedEntryIds).toEqual(
        expected.candidatesBm25.modelInputCandidateIds
      );
      expect(candidateMs).toBeGreaterThanOrEqual(0);

      const jsonStart = performance.now();
      const json = await app.inject({
        method: 'POST', url: '/api/chat', headers: SAME_ORIGIN, payload: { question }
      });
      expect(json.statusCode).toBe(200);
      expect(observedOf(json.json(), performance.now() - jsonStart)).toMatchObject({
        status: expected.httpJson.responseStatus,
        sourceId: expected.httpJson.sourceId
      });

      const sseStart = performance.now();
      const sse = await app.inject({
        method: 'POST',
        url: '/api/chat/stream',
        headers: { ...SAME_ORIGIN, accept: 'text/event-stream' },
        payload: { question }
      });
      expect(sse.statusCode).toBe(200);
      const final = sse.body
        .split('\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => JSON.parse(line.slice(6)) as { type: string; response?: { status: string } })
        .find((event) => event.type === 'final')?.response;
      expect(final).toBeDefined();
      expect(observedOf(final!, performance.now() - sseStart)).toMatchObject({
        status: expected.sseFinal.responseStatus,
        sourceId: expected.sseFinal.sourceId
      });
    }
  } finally {
    await app.close();
  }
  return baseline;
}

describe('上下文改写原问基线：preset 与固定替身复跑', () => {
  it('三条短问在规则与 BM25 下证据不足，三条完整问法可命中', async () => {
    const baseline = await replayAll();
    const byQuestion = new Map(baseline.questions.map((entry) => [entry.question, entry]));
    for (const q of ['那换货呢', '那退货呢', '那退款呢']) {
      expect(byQuestion.get(q)?.presetRule.status).toBe('insufficient_evidence');
      expect(byQuestion.get(q)?.presetBm25.status).toBe('insufficient_evidence');
      expect(byQuestion.get(q)?.candidatesBm25.modelInputCandidateIds).toEqual([]);
    }
    expect(byQuestion.get('换货期限是多久？')?.presetBm25.sourceId).toBe('faq-exchange-window');
    expect(byQuestion.get('退款金额怎么算？')?.presetBm25.sourceId).toBe('faq-refund-partial');
    expect(byQuestion.get('拆封了还能换货吗')?.presetBm25.sourceId).toBe('faq-exchange-condition');
  });

  it('未登记完整问法与两个不同上文的相同短问证明基线可复跑', async () => {
    const baseline = await replayAll();
    const unregistered = baseline.reproducibility.unregisteredCompleteQuestion;
    expect(isStandalonePublicQuestion(unregistered.question, FAQ_CORPUS)).toBe(false);
    expect(isCacheEligible(unregistered.question, {
      corpus: FAQ_CORPUS,
      flowState: 'none',
      pendingOrderQuery: false,
      directAnswerEnabled: false,
      now: new Date(0)
    })).toBe(false);

    const app = buildApp({ config: { chatMode: 'preset', retrievalStrategy: 'bm25' } });
    try {
      type ShortQuestionResult = {
        first: { status: string; sourceId: string | null };
        target: { status: string; sourceId: string | null };
      };
      const results: Record<'shipping' | 'window', ShortQuestionResult> = {
        shipping: { first: { status: '', sourceId: null }, target: { status: '', sourceId: null } },
        window: { first: { status: '', sourceId: null }, target: { status: '', sourceId: null } }
      };
      for (const [key, firstQuestion] of [
        ['shipping', '退货运费由谁承担？'],
        ['window', '退货期限是多久？']
      ] as const) {
        const issued = await app.inject({
          method: 'POST', url: '/api/chat/context', headers: SAME_ORIGIN, payload: {}
        });
        const handle = issued.json<{ contextId: string }>().contextId;
        const setCookie = issued.headers['set-cookie'];
        const cookie = String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(';')[0];
        const headers = { ...SAME_ORIGIN, cookie, [CHAT_CONTEXT_HEADER]: handle };
        const first = await app.inject({
          method: 'POST', url: '/api/chat', headers, payload: { question: firstQuestion }
        });
        const targetQuestion =
          baseline.reproducibility.sameShortQuestionDifferentPreviousTopics.targetQuestion;
        const target = await app.inject({
          method: 'POST',
          url: '/api/chat',
          headers,
          payload: { question: targetQuestion }
        });
        const firstBody = first.json<{ status: string; source?: { id: string } }>();
        const targetBody = target.json<{ status: string; source?: { id: string } }>();
        results[key] = {
          first: { status: firstBody.status, sourceId: firstBody.source?.id ?? null },
          target: { status: targetBody.status, sourceId: targetBody.source?.id ?? null }
        };
      }
      expect(results.shipping).toEqual({
        first: { status: 'answered', sourceId: 'faq-return-shipping' },
        target: { status: 'insufficient_evidence', sourceId: null }
      });
      expect(results.window).toEqual({
        first: { status: 'answered', sourceId: 'faq-return-window' },
        target: { status: 'insufficient_evidence', sourceId: null }
      });
      expect(results.shipping.target).toEqual(results.window.target);
      expect(baseline.reproducibility.sameShortQuestionDifferentPreviousTopics.shipping.first.sourceId)
        .not.toBe(baseline.reproducibility.sameShortQuestionDifferentPreviousTopics.window.first.sourceId);
    } finally {
      await app.close();
    }
  });
});
