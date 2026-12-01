import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app';
import type { ChatResponse } from '../src/shared/chat';

async function ask(question: string, strategy?: string): Promise<ChatResponse> {
  const app = buildApp(
    strategy ? { config: { chatMode: 'preset', retrievalStrategy: strategy as 'rule' | 'bm25' } } : {}
  );
  const response = await app.inject({
    method: 'POST',
    url: '/api/chat',
    payload: { question }
  });
  expect(response.statusCode).toBe(200);
  return response.json<ChatResponse>();
}

describe('BM25 策略问答入口', () => {
  it('规则仍是默认策略，现有问法不受影响', async () => {
    const response = await ask('换货期限是多久？');
    expect(response.status).toBe('answered');
    if (response.status !== 'answered') return;
    expect(response.source?.id).toBe('faq-exchange-window');
    expect(response.mode).toBe('preset');
  });

  it('显式选择 BM25 时从同义词获得带原文出处的答复', async () => {
    const response = await ask('收到货几天内可以换货', 'bm25');
    expect(response.status).toBe('answered');
    if (response.status !== 'answered') return;
    expect(response.source?.id).toBe('faq-exchange-window');
    expect(response.source?.excerpt).toContain('7 天内');
    expect(response.source?.version).toBeTruthy();
  });

  it('BM25 无相关证据时澄清，不返回出处', async () => {
    const response = await ask('会员积分兑换规则', 'bm25');
    expect(response.status).toBe('insufficient_evidence');
    expect(response).not.toHaveProperty('source');
  });

  it('非法策略名被配置拒绝，不静默当成默认', async () => {
    expect(() =>
      buildApp({ config: { chatMode: 'preset', retrievalStrategy: 'magic' as 'rule' } })
    ).toThrow(/retrievalStrategy|检索策略/);
  });
});
