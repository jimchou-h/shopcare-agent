import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type { DeepSeekGeneration } from '../src/server/deepseek/client';
import type { ChatResponse } from '../src/shared/chat';

const HOST = 'refund.shopcare.test';

/** 替身按候选 faqId 作答，用来验证模型拿到的是哪个阶段的条款。 */
function generatorPick(faqId: string) {
  return {
    generate: vi.fn(async ({ candidates }: { candidates: readonly { faqId: string; excerpt: string }[] }): Promise<DeepSeekGeneration> => {
      const entry = candidates.find((candidate) => candidate.faqId === faqId);
      if (!entry) {
        return { status: 'insufficient_evidence' };
      }
      return {
        status: 'answered',
        faqId: entry.faqId,
        evidenceQuote: entry.excerpt,
        answer: entry.excerpt
      };
    })
  };
}

function rejectingGenerator() {
  return {
    generate: vi.fn(
      async (_input: { candidates: readonly { faqId: string }[] }): Promise<DeepSeekGeneration> => ({
        status: 'insufficient_evidence'
      })
    )
  };
}

async function ask(question: string, generate: ReturnType<typeof generatorPick>) {
  const app = buildApp({
    config: {
      chatMode: 'deepseek',
      retrievalStrategy: 'rrf',
      policyAnswerChain: 'candidate',
      databasePath: ':memory:'
    },
    generate,
    rateLimit: { limit: 100_000, windowMs: 60_000 }
  });
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/chat',
      headers: { host: HOST, origin: `http://${HOST}` },
      payload: { question }
    });
    return response.json<ChatResponse>();
  } finally {
    await app.close();
  }
}

describe('退款阶段政策：发起时限与到账时间必须分开', () => {
  it('验收后发起退款引用退货退款时限，回答 3 个工作日内发起', async () => {
    const generate = generatorPick('faq-return-refund');
    const answer = await ask('验收后几天内发起退款？', generate);
    expect(generate.generate).toHaveBeenCalled();
    const candidateIds = generate.generate.mock.calls[0]![0].candidates.map((item) => item.faqId);
    expect(candidateIds).toContain('faq-return-refund');
    expect(candidateIds).not.toContain('faq-refund-timeline');
    expect(answer).toMatchObject({ status: 'answered', source: { id: 'faq-return-refund' } });
    if (answer.status === 'answered') {
      expect(answer.answer).toContain('3 个工作日');
    }
  });

  it('发起退款后到账引用到账政策，不引用退货退款时限', async () => {
    const generate = generatorPick('faq-refund-timeline');
    const answer = await ask('发起退款后多久能到账？', generate);
    const candidateIds = generate.generate.mock.calls[0]![0].candidates.map((item) => item.faqId);
    expect(candidateIds).toContain('faq-refund-timeline');
    expect(candidateIds).not.toContain('faq-return-refund');
    expect(answer).toMatchObject({ status: 'answered', source: { id: 'faq-refund-timeline' } });
  });

  it('模型拒答时回退不得用另一阶段的条款作答', async () => {
    const generate = rejectingGenerator();
    const answer = await ask('验收后几天内发起退款？', generate);
    if (answer.status === 'answered') {
      expect(answer.source.id).toBe('faq-return-refund');
      expect(answer.answer).toContain('3 个工作日');
    } else {
      expect(answer.status).toBe('insufficient_evidence');
    }
  });

  it('原句带仓库验收与工作日的真实问法也走正确条款', async () => {
    const generate = generatorPick('faq-return-refund');
    const answer = await ask('退回的东西仓库验收没问题之后，商家要在几个工作日内把退款发起？', generate);
    const candidateIds = generate.generate.mock.calls[0]![0].candidates.map((item) => item.faqId);
    expect(candidateIds).toContain('faq-return-refund');
    expect(candidateIds).not.toContain('faq-refund-timeline');
    expect(answer).toMatchObject({ status: 'answered', source: { id: 'faq-return-refund' } });
  });

  it('原诊断问句强制模型拒答时回退到发起条款而不是到账条款', async () => {
    const generate = rejectingGenerator();
    const answer = await ask(
      '退回的东西仓库验收没问题之后，商家要在几个工作日内把退款发起？',
      generate
    );
    const candidateIds = generate.generate.mock.calls[0]![0].candidates.map((item) => item.faqId);
    expect(candidateIds).toEqual(['faq-return-refund']);
    expect(answer).toMatchObject({ status: 'answered', source: { id: 'faq-return-refund' } });
    if (answer.status === 'answered') {
      expect(answer.answer).toContain('3 个工作日');
    }
  });

  it('否定到账的发起问法不被句中的到账抢占', async () => {
    const question = '我不是问到账，我问验收后几天发起？';
    const generate = generatorPick('faq-return-refund');
    const answer = await ask(question, generate);
    const candidateIds = generate.generate.mock.calls[0]![0].candidates.map((item) => item.faqId);
    expect(candidateIds).toEqual(['faq-return-refund']);
    expect(answer).toMatchObject({ status: 'answered', source: { id: 'faq-return-refund' } });

    const rejecting = rejectingGenerator();
    const fallback = await ask(question, rejecting);
    expect(rejecting.generate.mock.calls[0]![0].candidates.map((item) => item.faqId)).toEqual([
      'faq-return-refund'
    ]);
    expect(fallback).toMatchObject({ status: 'answered', source: { id: 'faq-return-refund' } });
  });

  it('到账问法强制拒答时回退到到账条款', async () => {
    const generate = rejectingGenerator();
    const answer = await ask('发起退款后多久能到账？', generate);
    expect(generate.generate.mock.calls[0]![0].candidates.map((item) => item.faqId)).toEqual([
      'faq-refund-timeline'
    ]);
    expect(answer).toMatchObject({ status: 'answered', source: { id: 'faq-refund-timeline' } });
  });
});
