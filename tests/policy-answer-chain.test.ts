import { describe, expect, it, vi } from 'vitest';
import { answerChatQuestion } from '../src/server/chat/answer-question';
import { rewritePolicyQuery } from '../src/server/chat/query-rewrite';
import { ConfigError, loadConfig, parsePolicyAnswerChain } from '../src/server/config';
import type { EmbeddingClient } from '../src/server/faq/vector';
import type { DeepSeekGeneration } from '../src/server/deepseek/client';
import { runChainComparison } from '../scripts/eval/chain-runner';
import { formatChainComparison } from '../scripts/eval/report';
import type { EvalQuestion } from '../scripts/eval/strategy-runner';

const synonymQuestion = '因为商品本身有瑕疵才换的货，来回两趟寄件花的钱应该由谁来承担？';

function stubGenerator(preferredId = 'faq-exchange-shipping') {
  return {
    generate: vi.fn(async ({ candidates }: { candidates: readonly { faqId: string; excerpt: string }[] }): Promise<DeepSeekGeneration> => {
      const entry = candidates.find((candidate) => candidate.faqId === preferredId) ?? candidates[0];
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

describe('检索用的同义扩展', () => {
  it('补充语料说法但保留原句，不碰否定与时限', () => {
    const rewritten = rewritePolicyQuery(synonymQuestion);
    expect(rewritten.startsWith(synonymQuestion)).toBe(true);
    expect(rewritten).toContain('质量问题');
    expect(rewritePolicyQuery('换货期限是多久？')).toBe('换货期限是多久？');
    expect(rewritePolicyQuery('没有质量问题，签收后七天能退货吗？')).toBe('没有质量问题，签收后七天能退货吗？');
    expect(rewritePolicyQuery('商品没有瑕疵，还需要付运费吗？')).toBe('商品没有瑕疵，还需要付运费吗？');
    expect(rewritePolicyQuery('东西没坏掉能退吗')).toBe('东西没坏掉能退吗');
    expect(rewritePolicyQuery('签收后 7 天内换货吗？')).toContain('7 天');
  });

  it('仅在语境明确时扩展相近业务动作', () => {
    expect(rewritePolicyQuery('不想要了，退货要多久？')).toContain('无理由退货');
    expect(rewritePolicyQuery('不想要了，换货要多久？')).not.toContain('无理由退货');
    expect(rewritePolicyQuery('改地址能改到香港吗？')).toContain('跨境');
  });
});

describe('候选链路从现有聊天入口作答', () => {
  it('正确条款已召回时，候选链路不被旧前置门禁拒绝', async () => {
    const generate = stubGenerator();
    const legacy = await answerChatQuestion(synonymQuestion, {
      mode: 'deepseek',
      strategy: 'rrf',
      answerChain: 'legacy',
      generate
    });
    expect(generate.generate).not.toHaveBeenCalled();
    expect(legacy.status).toBe('insufficient_evidence');

    const candidate = await answerChatQuestion(synonymQuestion, {
      mode: 'deepseek',
      strategy: 'rrf',
      answerChain: 'candidate',
      generate
    });
    expect(generate.generate).toHaveBeenCalledTimes(1);
    expect(candidate).toMatchObject({
      status: 'answered',
      source: { id: 'faq-exchange-shipping' }
    });
  });

  it('仅改写组把同义词用于检索，证据判定仍用原问', async () => {
    const queried: string[] = [];
    const embedding: EmbeddingClient = {
      model: 'fake',
      dimensions: 4,
      embed: async (inputs) => {
        queried.push(inputs[inputs.length - 1] ?? '');
        return inputs.map(() => [0, 1, 0, 0]);
      }
    };
    await answerChatQuestion(synonymQuestion, {
      mode: 'deepseek',
      strategy: 'vector',
      answerChain: 'legacy',
      embeddingClient: embedding,
      generate: stubGenerator()
    });
    const legacyQuery = queried.at(-1);
    queried.length = 0;
    await answerChatQuestion(synonymQuestion, {
      mode: 'deepseek',
      strategy: 'vector',
      answerChain: 'rewrite',
      embeddingClient: embedding,
      generate: stubGenerator()
    });
    expect(queried.at(-1)).toContain('质量问题');
    expect(legacyQuery).not.toContain('质量问题');
  });

  it('候选外引用与错误事实不得展示，回退只用本轮证据；无依据问题仍澄清', async () => {
    const outsideCandidate = {
      generate: vi.fn(async (): Promise<DeepSeekGeneration> => ({
        status: 'answered',
        faqId: 'faq-exchange-window',
        evidenceQuote: '7 天内',
        answer: '自签收起 7 天内可申请换货。'
      }))
    };
    const external = await answerChatQuestion(synonymQuestion, {
      mode: 'deepseek',
      strategy: 'rrf',
      answerChain: 'candidate',
      generate: outsideCandidate
    });
    // 错误引用被校验拒绝后，只能复用本轮唯一证据的确定性结论，不能展示模型正文。
    expect(external).toMatchObject({
      status: 'answered',
      mode: 'fallback',
      source: { id: 'faq-exchange-shipping' }
    });
    expect(external.status === 'answered' && external.answer).not.toContain('7 天内可申请换货');

    const wrongFact = {
      generate: vi.fn(async ({ candidates }: { candidates: readonly { faqId: string; excerpt: string }[] }): Promise<DeepSeekGeneration> => {
        const entry = candidates.find((candidate) => candidate.faqId === 'faq-exchange-shipping');
        if (!entry) {
          return { status: 'insufficient_evidence' };
        }
        return {
          status: 'answered',
          faqId: entry.faqId,
          evidenceQuote: entry.excerpt,
          answer: '30 天内由商家承担运费。'
        };
      })
    };
    const rejected = await answerChatQuestion(synonymQuestion, {
      mode: 'deepseek',
      strategy: 'rrf',
      answerChain: 'candidate',
      generate: wrongFact
    });
    expect(rejected).toMatchObject({
      status: 'answered',
      mode: 'fallback',
      source: { id: 'faq-exchange-shipping' }
    });
    expect(rejected.status === 'answered' && rejected.answer).not.toContain('30 天');

    const noBasis = stubGenerator();
    const clarify = await answerChatQuestion('会员积分怎么算？', {
      mode: 'deepseek',
      strategy: 'rrf',
      answerChain: 'candidate',
      generate: noBasis
    });
    expect(noBasis.generate).not.toHaveBeenCalled();
    expect(clarify.status).toBe('insufficient_evidence');
  });

  it('相近政策缺区分条件时不把互斥条款同时交给模型', async () => {
    const generate = stubGenerator();
    const answer = await answerChatQuestion('运费谁承担？', {
      mode: 'deepseek',
      strategy: 'rrf',
      answerChain: 'candidate',
      generate
    });
    expect(generate.generate).not.toHaveBeenCalled();
    expect(answer.status).toBe('insufficient_evidence');
  });

  it('多个政策诉求混在一轮时仍按原问澄清', async () => {
    const generate = stubGenerator();
    const answer = await answerChatQuestion('换货期限和退货期限分别是多久？', {
      mode: 'deepseek',
      strategy: 'rrf',
      answerChain: 'candidate',
      generate
    });
    expect(generate.generate).not.toHaveBeenCalled();
    expect(answer.status).toBe('insufficient_evidence');
  });
});

describe('显式配置与三组对照', () => {
  it('默认仍是旧链路，拼错的值直接报错', () => {
    expect(parsePolicyAnswerChain(undefined)).toBeUndefined();
    expect(parsePolicyAnswerChain(' candidate ')).toBe('candidate');
    expect(() => parsePolicyAnswerChain('rewrite-all')).toThrow(ConfigError);
    expect(loadConfig({ CHAT_MODE: 'preset' }).policyAnswerChain).toBeUndefined();
    expect(() => loadConfig({ CHAT_MODE: 'preset', POLICY_ANSWER_CHAIN: 'candidate' })).toThrow(ConfigError);
    expect(() => parsePolicyAnswerChain(123 as never)).toThrow(ConfigError);
    // 候选链路只在生成模式生效，真实部署配置不能把它丢掉。
    expect(
      loadConfig({
        CHAT_MODE: 'deepseek',
        DEEPSEEK_API_KEY: 'stub',
        POLICY_ANSWER_CHAIN: 'candidate'
      }).policyAnswerChain
    ).toBe('candidate');
  });

  it('三组对照共享题集与判分，只切换回答链路', async () => {
    const questions: EvalQuestion[] = [
      {
        sampleId: 'synonym',
        category: '换货',
        question: synonymQuestion,
        expectAnswered: true,
        evidenceIds: ['faq-exchange-shipping'],
        keyFacts: []
      }
    ];
    const comparison = await runChainComparison(questions, {
      strategies: ['rrf'],
      answer: async (_question, strategy, chain) => {
        const enabled = chain === 'candidate';
        const response = enabled
          ? ({
              status: 'answered',
              answer: '由商家承担。',
              source: {
                id: 'faq-exchange-shipping',
                title: '运费',
                excerpt: '原文',
                version: 'v1'
              },
              mode: 'generated'
            } as const)
          : ({ status: 'insufficient_evidence', message: '请补充信息' } as const);
        return {
          response,
          observation: {
            requested: strategy,
            answerChain: chain,
            route: 'rrf-fallback-bm25',
            degraded: true,
            candidates: enabled ? ['faq-exchange-shipping'] : [],
            retrievalMs: 0
          },
          latencyMs: 1
        };
      }
    });
    expect(comparison.chains).toEqual(['legacy', 'rewrite', 'candidate']);
    expect(comparison.samples).toBe(1);
    expect(comparison.evaluations.legacy?.summary.rrf?.endToend.answeredAccuracy).toEqual({
      numerator: 0,
      denominator: 1
    });
    expect(comparison.evaluations.candidate?.summary.rrf?.endToend.answeredAccuracy).toEqual({
      numerator: 1,
      denominator: 1
    });
    const markdown = formatChainComparison(comparison);
    for (const chain of ['legacy', 'rewrite', 'candidate']) {
      expect(markdown).toContain(`| ${chain} |`);
    }
    expect(markdown).toContain('有答案题正确率');
    expect(markdown).toContain('完整路线（未降级');
    expect(markdown).toContain('降级路线（不计入完整收益）');
  });
});
