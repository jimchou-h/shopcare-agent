import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type { DeepSeekGeneration } from '../src/server/deepseek/client';
import type { RetrievalObservation } from '../src/server/chat/retrieval-route';
import type { ChatResponse } from '../src/shared/chat';

const HOST = 'refund.shopcare.test';

/** 替身按候选 faqId 作答，用来验证模型拿到的是哪个阶段的条款。 */
function generatorPick(faqId: string) {
  return {
    generate: vi.fn(async ({ candidates }: { candidates: ReadonlyArray<{ faqId: string; excerpt: string }> }): Promise<DeepSeekGeneration> => {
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
  const refuse = async (): Promise<DeepSeekGeneration> => ({ status: 'insufficient_evidence' });
  interface Input { candidates: ReadonlyArray<{ faqId: string }> }
  type GenerateFixture = (input: Input) => Promise<DeepSeekGeneration>;
  return { generate: vi.fn<GenerateFixture>(refuse) };
}

async function ask(
  question: string,
  generate: ReturnType<typeof generatorPick>,
  observeRoute?: (observation: RetrievalObservation) => void
) {
  const app = buildApp({
    config: {
      chatMode: 'deepseek',
      retrievalStrategy: 'rrf',
      policyAnswerChain: 'candidate',
      databasePath: ':memory:'
    },
    generate,
    ...(observeRoute ? { observeRoute } : {}),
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
    expect(candidateIds[0]).toBe('faq-return-refund');
    expect(candidateIds).toContain('faq-refund-timeline');
    expect(answer).toMatchObject({ status: 'answered', source: { id: 'faq-return-refund' } });
    if (answer.status === 'answered') {
      expect(answer.answer).toContain('3 个工作日');
    }
  });

  it('发起退款后到账引用到账政策，不引用退货退款时限', async () => {
    const generate = generatorPick('faq-refund-timeline');
    const answer = await ask('发起退款后多久能到账？', generate);
    const candidateIds = generate.generate.mock.calls[0]![0].candidates.map((item) => item.faqId);
    expect(candidateIds[0]).toBe('faq-refund-timeline');
    expect(candidateIds).toContain('faq-return-refund');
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
    expect(candidateIds[0]).toBe('faq-return-refund');
    expect(candidateIds).toContain('faq-refund-timeline');
    expect(answer).toMatchObject({ status: 'answered', source: { id: 'faq-return-refund' } });
  });

  it('原诊断问句强制模型拒答时回退到发起条款而不是到账条款', async () => {
    const generate = rejectingGenerator();
    const answer = await ask(
      '退回的东西仓库验收没问题之后，商家要在几个工作日内把退款发起？',
      generate
    );
    const candidateIds = generate.generate.mock.calls[0]![0].candidates.map((item) => item.faqId);
    expect(candidateIds[0]).toBe('faq-return-refund');
    expect(candidateIds).toContain('faq-refund-timeline');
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
    expect(candidateIds[0]).toBe('faq-return-refund');
    expect(answer).toMatchObject({ status: 'answered', source: { id: 'faq-return-refund' } });

    const rejecting = rejectingGenerator();
    const fallback = await ask(question, rejecting);
    const fallbackIds = rejecting.generate.mock.calls[0]![0].candidates.map((item) => item.faqId);
    expect(fallbackIds[0]).toBe('faq-return-refund');
    expect(fallback).toMatchObject({ status: 'answered', source: { id: 'faq-return-refund' } });
  });

  it('到账问法强制拒答时回退到到账条款', async () => {
    const generate = rejectingGenerator();
    const answer = await ask('发起退款后多久能到账？', generate);
    const candidateIds = generate.generate.mock.calls[0]![0].candidates.map((item) => item.faqId);
    expect(candidateIds[0]).toBe('faq-refund-timeline');
    expect(answer).toMatchObject({ status: 'answered', source: { id: 'faq-refund-timeline' } });
  });
});

describe('退款相邻政策：阶段词不得把候选锁到单条 FAQ', () => {
  it('原路退款：重排、入模和引用都指向退款去向条款', async () => {
    const ranked: string[] = [];
    const generate = generatorPick('faq-refund-route');
    const answer = await ask('退款会原路退回吗？', generate, (observation) => {
      ranked.push(...observation.candidates);
    });
    expect(ranked[0]).toBe('faq-refund-route');
    expect(generate.generate.mock.calls[0]![0].candidates.map((item) => item.faqId)).toContain(
      'faq-refund-route'
    );
    expect(answer).toMatchObject({ status: 'answered', source: { id: 'faq-refund-route' } });
  });

  it('原路退款强制拒答仍回退到退款去向条款', async () => {
    const generate = rejectingGenerator();
    const answer = await ask('退款会原路退回吗？', generate);
    expect(generate.generate.mock.calls[0]![0].candidates.map((item) => item.faqId)).toContain(
      'faq-refund-route'
    );
    expect(answer).toMatchObject({ status: 'answered', source: { id: 'faq-refund-route' } });
  });

  it('部分退款金额：重排、入模和引用都指向部分退款条款', async () => {
    const ranked: string[] = [];
    const generate = generatorPick('faq-refund-partial');
    const answer = await ask('只退回一部分商品，退款金额怎么算？', generate, (observation) => {
      ranked.push(...observation.candidates);
    });
    expect(ranked[0]).toBe('faq-refund-partial');
    expect(generate.generate.mock.calls[0]![0].candidates.map((item) => item.faqId)).toContain(
      'faq-refund-partial'
    );
    expect(answer).toMatchObject({ status: 'answered', source: { id: 'faq-refund-partial' } });
  });

  it('部分退款金额强制拒答仍回退到部分退款条款', async () => {
    const generate = rejectingGenerator();
    const answer = await ask('只退回一部分商品，退款金额怎么算？', generate);
    expect(generate.generate.mock.calls[0]![0].candidates.map((item) => item.faqId)).toContain(
      'faq-refund-partial'
    );
    expect(answer).toMatchObject({ status: 'answered', source: { id: 'faq-refund-partial' } });
  });

  it('只有相近条款时，拒答回退不得拿相近政策作答', async () => {
    const noCandidate = rejectingGenerator();
    expect((await ask('退款手续费怎么算？', noCandidate)).status).toBe('insufficient_evidence');
    expect(noCandidate.generate).toHaveBeenCalled();

    // 费用问法没有对应条款：候选仍被保护并交给模型，但不能靠到账条款作答。
    const crossBorderFee = generatorPick('faq-refund-timeline');
    const answer = await ask('跨境退款手续费怎么算？', crossBorderFee);
    expect(crossBorderFee.generate).toHaveBeenCalled();
    expect(answer.status).toBe('insufficient_evidence');

    // 扣钱问法同样不能把到账条款作为回退依据。
    const deduction = rejectingGenerator();
    const deductionAnswer = await ask('退款要扣多少钱？', deduction);
    expect(deduction.generate).toHaveBeenCalled();
    expect(deductionAnswer.status).toBe('insufficient_evidence');
  });

  it('到账背景下的收费问法按收费事项处理，不得回退到到账条款', async () => {
    const generate = generatorPick('faq-refund-timeline');
    const answer = await ask('跨境退款到账会收服务费吗？', generate);
    expect(generate.generate).toHaveBeenCalled();
    expect(answer.status).toBe('insufficient_evidence');
  });

  it('验收背景下的商品状态问法按退货条件处理，不被退款发起时限顶替', async () => {
    const ranked: string[] = [];
    const generate = generatorPick('faq-return-condition');
    const answer = await ask('验收退货商品时，商品和附件需要保持什么状态？', generate, (observation) => {
      ranked.push(...observation.candidates);
    });
    expect(ranked).toContain('faq-return-condition');
    expect(generate.generate.mock.calls[0]![0].candidates.map((item) => item.faqId)).toContain(
      'faq-return-condition'
    );
    expect(answer).toMatchObject({ status: 'answered', source: { id: 'faq-return-condition' } });

    const packaging = generatorPick('faq-return-condition');
    const packagingAnswer = await ask('验收退货商品时，对原包装有什么要求？', packaging);
    expect(packaging.generate.mock.calls[0]![0].candidates.map((item) => item.faqId)).toContain(
      'faq-return-condition'
    );
    expect(packagingAnswer).toMatchObject({
      status: 'answered',
      source: { id: 'faq-return-condition' }
    });
  });

  it('原包装、附件和拆封的同类问法都按退货条件处理', async () => {
    for (const question of [
      '退货时赠品和原包装要齐全吗？',
      '退货商品的附件有什么要求？',
      '拆封过的商品还能办无理由退货吗？'
    ]) {
      const generate = generatorPick('faq-return-condition');
      const answer = await ask(question, generate);
      expect(generate.generate.mock.calls[0]![0].candidates.map((item) => item.faqId)).toContain(
        'faq-return-condition'
      );
      expect(answer).toMatchObject({ status: 'answered', source: { id: 'faq-return-condition' } });
    }
  });

  it('费用问法即使模型引用真实到账条款也不得展示', async () => {
    const citing = {
      generate: vi.fn(
        async ({ candidates }: { candidates: ReadonlyArray<{ faqId: string; excerpt: string }> }): Promise<DeepSeekGeneration> => {
          const entry = candidates.find((candidate) => candidate.faqId === 'faq-refund-timeline');
          if (!entry) {
            return { status: 'insufficient_evidence' };
          }
          return {
            status: 'answered',
            faqId: entry.faqId,
            evidenceQuote: entry.excerpt,
            answer: '退款一般 1–7 个工作日到账，跨境支付最长 15 个工作日。'
          };
        }
      )
    };
    const answer = await ask('退款要扣多少钱？', citing);
    expect(answer.status).toBe('insufficient_evidence');
  });
});
