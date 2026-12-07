import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type {
  DeepSeekGeneration,
  DeepSeekGenerator,
  EvidenceCandidate
} from '../src/server/deepseek/client';
import { FAQ_CORPUS } from '../src/server/faq/corpus';
import type { ChatErrorResponse, ChatResponse } from '../src/shared/chat';

const config = {
  chatMode: 'deepseek' as const,
  deepseekApiKey: 'sk-server-test',
  retrievalStrategy: 'rrf-rerank' as const,
  policyAnswerChain: 'simplified' as const
};

const windowEntry = FAQ_CORPUS.find((entry) => entry.id === 'faq-exchange-window');
if (!windowEntry) {
  throw new Error('测试语料缺少换货期限条目');
}

function generatorReturning(generation: DeepSeekGeneration | Error): DeepSeekGenerator {
  return {
    generate: vi.fn(async (_input: { question: string; candidates: readonly EvidenceCandidate[] }) => {
      if (generation instanceof Error) {
        throw generation;
      }
      return generation;
    })
  };
}

async function askWith(
  question: string,
  generate: DeepSeekGenerator,
  overrides: Record<string, unknown> = {}
): Promise<{ statusCode: number; body: ChatResponse | ChatErrorResponse }> {
  const app = buildApp({ config: { ...config, ...overrides }, generate });
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/chat',
      payload: { question }
    });
    return { statusCode: response.statusCode, body: response.json() };
  } finally {
    await app.close();
  }
}

describe('正式单问链路 C', () => {
  it('有据单问由生成链路返回带出处的答复，且只调用一次模型', async () => {
    const generate = generatorReturning({
      status: 'answered',
      faqId: windowEntry.id,
      evidenceQuote: '顾客自签收商品之日起 7 天内（含第 7 天）可提交换货申请',
      answer: '签收后 7 天内（含第 7 天）可申请换货。'
    });

    const { statusCode, body } = await askWith('换货期限是多久？', generate);

    expect(statusCode).toBe(200);
    expect(body).toMatchObject({
      status: 'answered',
      mode: 'generated',
      source: { id: windowEntry.id }
    });
    expect(generate.generate).toHaveBeenCalledTimes(1);
  });

  it('字面主题词未命中但仍有有效候选时照常生成', async () => {
    const generate = generatorReturning({
      status: 'answered',
      faqId: windowEntry.id,
      evidenceQuote: '顾客自签收商品之日起 7 天内（含第 7 天）可提交换货申请',
      answer: '自签收起 7 天内可提交换货申请。'
    });

    const { body } = await askWith('收到以后最晚什么时候能换？', generate);

    expect(body).toMatchObject({ status: 'answered', mode: 'generated' });
    expect(generate.generate).toHaveBeenCalledTimes(1);
  });

  it('没有政策依据时返回证据不足，不调用模型', async () => {
    const generate = generatorReturning({
      status: 'answered',
      faqId: windowEntry.id,
      evidenceQuote: windowEntry.excerpt,
      answer: '不应展示'
    });

    const { body } = await askWith('会员积分怎么兑换？', generate);

    expect(body.status).toBe('insufficient_evidence');
    expect(generate.generate).not.toHaveBeenCalled();
  });

  it('生成上游故障返回可重试错误，不再回退或二次分流', async () => {
    const generate = generatorReturning(new Error('upstream down'));

    const { statusCode, body } = await askWith('换货期限是多久？', generate);

    expect(statusCode).toBe(502);
    expect(body).toMatchObject({ status: 'upstream_error' });
    expect(generate.generate).toHaveBeenCalledTimes(1);
  });

  it('无 Key 预置模式仍能回答，且不发起模型请求', async () => {
    const generate = generatorReturning({
      status: 'answered',
      faqId: windowEntry.id,
      evidenceQuote: windowEntry.excerpt,
      answer: '不应展示'
    });

    const app = buildApp({ config: { chatMode: 'preset' }, generate });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/chat',
        payload: { question: '换货期限是多久？' }
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ status: 'answered', mode: 'preset' });
      expect(generate.generate).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});
