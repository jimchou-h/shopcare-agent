import type { FastifyReply } from 'fastify';
import type { ChatErrorResponse, SupportMessage } from '../../shared/chat.js';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION } from '../faq/corpus.js';
import { answerChatQuestion, ChatUpstreamError, type AnswerChatDeps } from '../policy/answer-question.js';
import type { RequestTrace } from '../tracing/index.js';
import { writeCachedAnswer } from './answer-cache.js';
import { commitChatFocus, invalidateAspectChatFocus, policyFocusOf } from './conversation-focus.js';
import type { ChatRouteDeps } from './handle-chat-request.js';
import type { ResolvedChatContext } from './request-context.js';
import { currentServiceRequestSignal } from '../service-circuit.js';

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
  /** 仅情绪 B 的本轮已分类成功政策答复附带；在生成、缓存与焦点处理后组装。 */
  supportMessage?: SupportMessage;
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
    trace, policyReply, reply, onResult, sendModelLimit, supportMessage } = turn;
  const cacheRuntime = deps.answerCache;
  const caller = currentServiceRequestSignal();
  const guardCacheWrite = Boolean(deps.serviceCircuits && cacheRuntime && cacheQuestion);
  let degraded = false;
  try {
    const answer = await answerChatQuestion(policyText, {
      ...deps.policy,
      trace,
      policyReply,
      ...(guardCacheWrite ? {
        observeRoute: (route) => {
          degraded ||= route.degraded;
          deps.policy.observeRoute?.(route);
        }
      } : {}),
      ...(chatContext.snapshot?.focus ? { focus: chatContext.snapshot.focus } : {}),
      ...(deps.policyPreclassificationEnabled
        ? { candidateEvidenceContext: { corpusVersion: FAQ_CORPUS_VERSION, now: cacheNow } }
        : {})
    });
    if (deps.modelBudget?.denied()) return sendModelLimit();
    // 只有本轮通过了缓存资格、且答复是 C 校验通过的生成结果时才写入。
    // 写失败不改变已生成的答复，原因由缓存阶段单独记录。
    if (cacheRuntime && cacheQuestion) {
      const writeStarted = performance.now();
      const written = guardCacheWrite && (caller?.aborted || degraded)
        ? { status: 'skipped', reason: caller?.aborted ? 'cache_client_cancelled' : 'cache_dependency_degraded' }
        : await writeCachedAnswer(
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
    // 是否读写公共资源，不决定记忆是否更新。商品联合分支由自己的提交边界保留 SKU。
    // 已发布的证据不足仅失效维度、不续期；上游故障与取消不写、不续期。
    if (!policyReply?.signal.aborted && !caller?.aborted) {
      const decision = policyFocusOf(answer, PUBLIC_POLICY_CORPUS);
      if (decision.commit) commitChatFocus(deps, chatContext, decision.focus, now());
      else if (decision.invalidateAspect) invalidateAspectChatFocus(deps, chatContext, now());
    }
    // 受控措辞在缓存写入、焦点提交和证据核验之后附加到终态副本；原答复不被改写。
    const response = supportMessage && answer.status === 'answered'
      ? { ...answer, supportMessage }
      : answer;
    onResult?.(reply.statusCode, response);
    return response;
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
