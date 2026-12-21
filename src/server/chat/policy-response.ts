import type { FastifyReply } from 'fastify';
import type { ChatErrorResponse } from '../../shared/chat.js';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION } from '../faq/corpus.js';
import { answerChatQuestion, ChatUpstreamError, type AnswerChatDeps } from '../policy/answer-question.js';
import type { RequestTrace } from '../tracing/index.js';
import { writeCachedAnswer } from './answer-cache.js';
import { commitChatFocus, policyFocusOf } from './conversation-focus.js';
import type { ChatRouteDeps } from './handle-chat-request.js';
import type { ResolvedChatContext } from './request-context.js';

export const PUBLIC_POLICY_CORPUS = FAQ_CORPUS.filter((entry) => entry.access !== 'restricted');

interface PolicyTurn {
  text: string;
  cacheQuestion?: string;
  now: () => number;
  cacheNow: Date;
  chatContext: ResolvedChatContext;
  trace: RequestTrace;
  policyReply?: AnswerChatDeps['policyReply'];
  reply: FastifyReply;
  onResult?: (status: number, body: unknown) => void;
  sendModelLimit: () => unknown;
}

/**
 * 复用本轮已经核对的咨询句柄、缓存资格和时钟，统一处理直达与分类后的政策答复。
 * 保留先检查预算、再写缓存、最后提交记忆的顺序。SSE 断开后不再更新焦点。
 */
export async function respondToPolicy(
  deps: ChatRouteDeps,
  turn: PolicyTurn
): Promise<unknown> {
  const { text: policyText, cacheQuestion, now, cacheNow, chatContext,
    trace, policyReply, reply, onResult, sendModelLimit } = turn;
  const cacheRuntime = deps.answerCache;
  try {
    const answer = await answerChatQuestion(policyText, {
      ...deps.policy,
      trace,
      policyReply,
      ...(deps.policyPreclassificationEnabled
        ? { candidateEvidenceContext: { corpusVersion: FAQ_CORPUS_VERSION, now: cacheNow } }
        : {})
    });
    if (deps.modelBudget?.denied()) return sendModelLimit();
    // 只有本轮通过了缓存资格、且答复是 C 校验通过的生成结果时才写入。
    // 写失败不改变已生成的答复，原因由缓存阶段单独记录。
    if (cacheRuntime && cacheQuestion) {
      const writeStarted = performance.now();
      const written = await writeCachedAnswer(
        cacheQuestion,
        answer,
        cacheRuntime.store,
        cacheRuntime.config,
        cacheRuntime.corpusVersion,
        cacheRuntime.fingerprint,
        cacheRuntime.corpus,
        cacheNow
      );
      trace.addSpan(
        'cache.lookup',
        { decision: written.status === 'stored' ? 'write' : 'skip', reason: written.reason },
        performance.now() - writeStarted
      );
    }
    // 已确认成功的纯政策答复一律切换话题并清除 SKU：缓存与直答的资格限制只决定
    // 是否读写公共资源，不决定记忆是否更新。商品联合分支由自己的提交边界保留 SKU；
    // 证据不足与上游故障不提交、也不续期。
    if (!policyReply?.signal.aborted) {
      const focus = policyFocusOf(answer, PUBLIC_POLICY_CORPUS);
      if (focus.commit) commitChatFocus(deps, chatContext, focus.focus, now());
    }
    onResult?.(reply.statusCode, answer);
    return answer;
  } catch (error) {
    if (deps.modelBudget?.denied()) return sendModelLimit();
    if (error instanceof ChatUpstreamError) {
      const body: ChatErrorResponse = {
        status: 'upstream_error',
        message: '生成服务暂时不可用，请稍后重试。'
      };
      onResult?.(502, body);
      return reply.code(502).send(body);
    }
    throw error;
  }
}
