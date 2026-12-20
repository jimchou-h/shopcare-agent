import { expect, it, vi } from 'vitest';
import { createMeter } from '../scripts/eval/tasks/meter.js';

const env = { CHAT_MODE: 'deepseek', DEEPSEEK_API_KEY: 'fake-secret', SILICONFLOW_API_KEY: 'fake-secret' };
it('并发调用按实际发送计数，保留失败并拒绝超额尝试', async () => {
  const upstream = vi.fn(async () => Response.json({ usage: { prompt_tokens: 8, total_tokens: 8 } }));
  const meter = createMeter(1, env, upstream);
  const { embeddingClient: embed } = meter.options();
  await Promise.allSettled([embed!.embed(['a']), embed!.embed(['b'])]);
  expect(upstream).toHaveBeenCalledOnce();
  expect(upstream).toHaveBeenCalledWith(
    'https://api.siliconflow.cn/v1/embeddings',
    expect.objectContaining({ redirect: 'error' })
  );
  expect(meter.snapshot()).toMatchObject({ calls: 1, covered: 1, input: 8, output: 0, denied: 1 });
});
it('分类、重排和生成分开记录，异常用量缺测，不保存请求正文和密钥', async () => {
  const fake: typeof fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ usage: { prompt_tokens: 10, completion_tokens: 3 } }))
    .mockResolvedValueOnce(Response.json({ usage: { prompt_tokens: -2 } }, { status: 429 }))
    .mockRejectedValueOnce(new Error('fake-secret'));
  const meter = createMeter(3, env, fake);
  const opts = meter.options();
  await Promise.allSettled([
    opts.handoffClassifier!.classify('fake-secret'),
    opts.rerankClient!.rank('hello', ['a']),
    opts.generate!.generate({ question: 'fake-secret', candidates: [] })
  ]);
  const summary = meter.snapshot();
  expect(summary).toMatchObject({
    calls: 3,
    covered: 1,
    input: 10,
    output: 3,
    requests: [
      { kind: 'classification', status: 200 },
      { kind: 'rerank', status: 429 },
      { kind: 'generation', status: 0 }
    ]
  });
  expect(JSON.stringify(summary)).not.toContain('fake-secret');
  expect(opts.config?.traceMode).toBeUndefined();
});
it('拒绝负数额度与无凭据降级', () => {
  expect(() => createMeter(-1)).toThrow();
  expect(() => createMeter(3, {}).options()).toThrow();
});
it('凭证被错填进模型名时阻止调用与记录', () => {
  expect(() => createMeter(1, { ...env, EMBEDDING_MODEL: 'BAAI/fake-secret' }).options()).toThrow(
    'invalid_retrieval_model'
  );
});
it('真实的零用量与缺失字段分开统计', async () => {
  const upstream = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ usage: { prompt_tokens: 0, completion_tokens: 0 } }))
    .mockResolvedValueOnce(Response.json({ usage: { prompt_tokens: 9 } }));
  const meter = createMeter(2, env, upstream);
  const options = meter.options();
  await Promise.allSettled([
    options.handoffClassifier!.classify('a'),
    options.handoffClassifier!.classify('b')
  ]);
  expect(meter.snapshot()).toMatchObject({ calls: 2, covered: 1, input: 0, output: 0 });
});
