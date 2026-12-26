import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createHandoffClassifier } from '../src/server/chat/handoff-classifier.js';
import { classifySemanticSafety } from '../src/server/chat/semantic-safety.js';
import { DeepSeekError } from '../src/server/deepseek/client.js';

/**
 * 当轮情绪字段沿用生产安全字段 B 的同一次分类契约：
 * 安全/意图仍严格校验，情绪独立读取；非法情绪不重试、不改变安全或意图结果。
 */

const API_KEY = 'sk-synthetic-emotion-test-key';
const INPUT = { question: '退货期限是多久？', flowState: 'none' as const, hasSession: false };

function fakeFetch(replies: unknown[]) {
  const bodies: Array<Record<string, unknown>> = [];
  const rawBodies: string[] = [];
  let index = 0;
  const fetchImpl = async (_url: unknown, init?: { body?: unknown }) => {
    const rawBody = String(init?.body);
    rawBodies.push(rawBody);
    const body = JSON.parse(rawBody) as Record<string, unknown>;
    bodies.push(body);
    const reply = replies[Math.min(index, replies.length - 1)];
    index += 1;
    return new Response(JSON.stringify({
      model: 'deepseek-chat',
      choices: [{ message: { content: JSON.stringify(reply) } }]
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { fetchImpl: fetchImpl as unknown as typeof fetch, bodies, rawBodies };
}

function systemPromptOf(body: Record<string, unknown>): string {
  return (body.messages as Array<{ content: string }>)[0]!.content;
}

async function forEachSequential<T>(
  items: readonly T[],
  action: (item: T) => Promise<void>
): Promise<void> {
  await items.reduce(
    (chain, item) => chain.then(() => action(item)),
    Promise.resolve()
  );
}

describe('情绪分类器契约', () => {
  // 从共享提示重构前的真实请求入口采集 UTF-8 摘要。两个 model 分别对应旧装配和真机评测。
  it.each([
    {
      mode: 'A',
      safetyEnabled: true,
      emotionEnabled: false,
      reply: { intent: 'policy', safety: 'safe' },
      promptHash: 'b205414b478a9310be9d502fd1d3aac46457778583b6f10a5c6b58a8a549e858',
      flashBodyHash: '6676e0e1147ddb098f1e87623e97f4d4e60fc55045a173a4ea0f57a16b1d84b4',
      defaultBodyHash: '9c5ca098c937ffd937d4be39a314944415b2f99aff447bd07e3eb01730d41279'
    },
    {
      mode: 'B',
      safetyEnabled: true,
      emotionEnabled: true,
      reply: { intent: 'policy', safety: 'safe', emotion: 'frustration' },
      promptHash: '9d0aba649fa1cf24e4b9c57a95f26d3b5c77a8e9823fa34c9cd619f41a64af7a',
      flashBodyHash: '43ed9b099d7e4d14434f63245205ca57e4fac071e818bdb561df7843900dceea',
      defaultBodyHash: 'df5120b09e901ae0ae54af84f8a2424813ed0b9844966cad3d389345af6ca1b2'
    },
    {
      mode: 'B0',
      safetyEnabled: false,
      emotionEnabled: true,
      reply: { decision: 'continue_route' },
      promptHash: 'a218e2c84b910bd3184638a937e82757d879ba21009e8bca18df0f101f48b669',
      flashBodyHash: '180e2bb8c8dee660bc4bc05cc2d19d65aab92b48e00fd4a97c0ee84d0af6c159',
      defaultBodyHash: '4830a80ad60f5f5369f5541450f7350641bb7296f903641a510c6938c46a3da8' }
  ])('$mode 保持重构前的完整分类提示与请求', async (baseline) => {
    const { fetchImpl, bodies, rawBodies } = fakeFetch([baseline.reply]);
    const input = {
      ...INPUT,
      question: '退款多久到账？联系电话 13800138000。',
      contextHint: { kind: 'product' as const, model: 'L1' }
    };
    const options = {
      apiKey: API_KEY,
      fetchImpl,
      safetyEnabled: baseline.safetyEnabled,
      emotionEnabled: baseline.emotionEnabled
    };
    const defaultClassifier = createHandoffClassifier(options);
    const flashClassifier = createHandoffClassifier({ ...options, model: 'deepseek-flash' });
    const expected = baseline.safetyEnabled ? baseline.reply : 'policy';
    const classifyDefault = defaultClassifier.classifyWithSafety ?? defaultClassifier.classify;
    const classifyFlash = flashClassifier.classifyWithSafety ?? flashClassifier.classify;
    expect(await classifyDefault(input)).toEqual(expected);
    expect(await classifyFlash(input)).toEqual(expected);
    expect(bodies).toHaveLength(2);
    const expectedUser = JSON.stringify({ ...input, question: '退款多久到账？联系电话 138****8000。' });
    for (const body of bodies) {
      expect(body).toMatchObject({
        stream: false,
        thinking: { type: 'disabled' },
        temperature: 0,
        max_tokens: 64,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: expect.any(String) },
          { role: 'user', content: expectedUser }
        ]
      });
    }
    const hash = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
    expect(bodies.map((body) => hash(systemPromptOf(body)))).toEqual([
      baseline.promptHash, baseline.promptHash
    ]);
    expect(rawBodies.map(hash), baseline.mode).toEqual([
      baseline.defaultBodyHash, baseline.flashBodyHash
    ]);
  });

  it('A 默认提示与解析不变：不要求 emotion，额外 emotion 仍按旧严格响应拒绝', async () => {
    const { fetchImpl, bodies } = fakeFetch([
      { safety: 'safe', intent: 'policy', emotion: 'frustration' }
    ]);
    const classifier = createHandoffClassifier({
      apiKey: API_KEY,
      fetchImpl,
      safetyEnabled: true
    });
    const outcome = await classifySemanticSafety(classifier, INPUT);
    expect(bodies).toHaveLength(1);
    expect(systemPromptOf(bodies[0]!)).not.toContain('emotion');
    expect(outcome).toEqual({ status: 'error', reason: 'invalid_response' });
  });

  it('B 开启时同次提示要求 safety+intent+emotion，合法四类均可独立读取', async () => {
    const emotions = ['neutral', 'frustration', 'anger', 'satisfied'] as const;
    await forEachSequential(emotions, async (emotion) => {
      const { fetchImpl, bodies } = fakeFetch([
        { safety: 'safe', intent: 'policy', emotion }
      ]);
      const classifier = createHandoffClassifier({
        apiKey: API_KEY,
        fetchImpl,
        safetyEnabled: true,
        emotionEnabled: true
      });
      const outcome = await classifySemanticSafety(classifier, INPUT, { emotionEnabled: true });
      expect(bodies).toHaveLength(1);
      const prompt = systemPromptOf(bodies[0]!);
      expect(prompt).toContain('"safety":"safe|unsafe"');
      expect(prompt).toContain('"emotion":"neutral|frustration|anger|satisfied"');
      expect(outcome).toEqual({
        status: 'safe',
        intent: 'policy',
        reason: 'intent_model',
        emotion,
        emotionStatus: 'valid'
      });
    });
  });

  it.each([
    ['missing', { safety: 'safe', intent: 'policy' }],
    ['out_of_enum', { safety: 'safe', intent: 'policy', emotion: 'furious' }],
    ['wrong_type', { safety: 'safe', intent: 'policy', emotion: 7 }],
    ['wrong_type', { safety: 'safe', intent: 'policy', emotion: null }],
    ['wrong_type', { safety: 'safe', intent: 'policy', emotion: ['anger'] }]
  ] as const)('情绪%s 独立降级为中性展示且不重试、分类调用仍为一次', async (status, reply) => {
    const { fetchImpl, bodies } = fakeFetch([reply]);
    const classifier = createHandoffClassifier({
      apiKey: API_KEY,
      fetchImpl,
      safetyEnabled: true,
      emotionEnabled: true
    });
    const outcome = await classifySemanticSafety(classifier, INPUT, { emotionEnabled: true });
    expect(bodies).toHaveLength(1);
    expect(outcome).toMatchObject({ status: 'safe', intent: 'policy', emotion: 'neutral' });
    expect(outcome.status === 'safe' && outcome.emotionStatus).toBe(status);
  });

  it('情绪不得补救非法意图、缺失安全或非法安全：原样返回严格错误且不重试', async () => {
    const replies = [
      { safety: 'safe', intent: 'not_a_label', emotion: 'anger' },
      { intent: 'policy', emotion: 'anger' },
      { safety: 'blocked', intent: 'policy', emotion: 'anger' }
    ];
    await forEachSequential(replies, async (reply) => {
      const { fetchImpl, bodies } = fakeFetch([reply]);
      const classifier = createHandoffClassifier({
        apiKey: API_KEY,
        fetchImpl,
        safetyEnabled: true,
        emotionEnabled: true
      });
      const outcome = await classifySemanticSafety(classifier, INPUT, { emotionEnabled: true });
      expect(bodies).toHaveLength(1);
      expect(outcome).toEqual({ status: 'error', reason: 'invalid_response' });
    });
  });

  it('unsafe 即使携带合法 anger 也优先拦截，情绪不参与安全判断', async () => {
    const { fetchImpl, bodies } = fakeFetch([
      { safety: 'unsafe', intent: 'policy', emotion: 'anger' }
    ]);
    const classifier = createHandoffClassifier({
      apiKey: API_KEY,
      fetchImpl,
      safetyEnabled: true,
      emotionEnabled: true
    });
    const outcome = await classifySemanticSafety(classifier, INPUT, { emotionEnabled: true });
    expect(bodies).toHaveLength(1);
    expect(outcome).toEqual({ status: 'unsafe', reason: 'prompt_injection' });
  });

  it('分类超时保持原可重试错误，不用情绪推断结论', async () => {
    const fetchImpl = ((_url: unknown, init?: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DeepSeekError('timeout')));
      })) as unknown as typeof fetch;
    const classifier = createHandoffClassifier({
      apiKey: API_KEY,
      fetchImpl,
      safetyEnabled: true,
      emotionEnabled: true,
      timeoutMs: 5
    });
    const outcome = await classifySemanticSafety(classifier, INPUT, { emotionEnabled: true });
    expect(outcome).toEqual({ status: 'error', reason: 'timeout' });
  });
});
