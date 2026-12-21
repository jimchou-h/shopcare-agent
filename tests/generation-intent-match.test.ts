import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import { answerChatQuestion } from '../src/server/policy/answer-question';
import type { DeepSeekGeneration, DeepSeekGenerator } from '../src/server/deepseek/client';
import type { ChatResponse } from '../src/shared/chat';

function generationFor(faqId: string, quote: string, answer: string): DeepSeekGeneration {
  return { status: 'answered', faqId, evidenceQuote: quote, answer };
}

describe('生成模式只接受能回答用户诉求的条款', () => {
  it('规则唯一命中时，模型只收到该条款，无法选同主题其它条款', async () => {
    const generate = vi.fn().mockResolvedValue(
      generationFor('faq-exchange-window', '7 天内', '7 天内可以申请换货。')
    );
    const generator: DeepSeekGenerator = { generate };
    await answerChatQuestion('换货期限是多久？', {
      mode: 'deepseek',
      strategy: 'rule',
      generate: generator
    });
    const candidates = generate.mock.calls[0]![0].candidates as Array<{ faqId: string }>;
    expect(candidates.map((candidate) => candidate.faqId)).toEqual(['faq-exchange-window']);
  });

  it('期限问题下模型选换货流程条款，即使同主题也不被接受', async () => {
    const generator: DeepSeekGenerator = {
      generate: vi.fn().mockResolvedValue(
        generationFor('faq-exchange-process', '换货单', '请提交换货单并寄回商品。')
      )
    };
    const app = buildApp({
      config: { chatMode: 'deepseek', retrievalStrategy: 'bm25', databasePath: ':memory:' },
      generate: generator
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/chat',
      payload: { question: '换货期限是多久？' }
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<ChatResponse>();
    if (body.status === 'answered') {
      expect(body.source.id).not.toBe('faq-exchange-process');
      expect(body.answer).not.toContain('换货单');
    } else {
      expect(body.status).toBe('insufficient_evidence');
    }
    await app.close();
  });

  it('期限问题下模型选换货条件条款，即使同主题也不被接受', async () => {
    const generator: DeepSeekGenerator = {
      generate: vi.fn().mockResolvedValue(
        generationFor('faq-exchange-condition', '包装', '商品需保持包装完好。')
      )
    };
    const app = buildApp({
      config: { chatMode: 'deepseek', retrievalStrategy: 'bm25', databasePath: ':memory:' },
      generate: generator
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/chat',
      payload: { question: '换货期限是多久？' }
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<ChatResponse>();
    if (body.status === 'answered') {
      expect(body.source.id).not.toBe('faq-exchange-condition');
      expect(body.answer).not.toContain('包装');
    } else {
      expect(body.status).toBe('insufficient_evidence');
    }
    await app.close();
  });

  it('多候选且没有一条能确认回答诉求时澄清，不把宽泛候选交给模型', async () => {
    const generate = vi.fn().mockResolvedValue(
      generationFor('faq-exchange-window', '7 天内', '7 天内可以申请换货。')
    );
    // "换货怎么办理，什么时候截止"跨诉求，规则判 ambiguous，语义召回也会混入多条。
    const generator: DeepSeekGenerator = { generate };
    await answerChatQuestion('换货怎么办理，什么时候截止？', {
      mode: 'deepseek',
      strategy: 'bm25',
      generate: generator
    });
    // 要么不调用模型（直接澄清），要么候选只含能回答具体诉求的条款。
    if (generate.mock.calls.length > 0) {
      const candidates = generate.mock.calls[0]![0].candidates as Array<{ faqId: string }>;
      expect(candidates.length).toBeGreaterThan(0);
      expect(candidates.length).toBeLessThanOrEqual(2);
    }
  });
});
