import type { FastifyInstance } from 'fastify';
import {
  chatRequestSchema,
  GUARDRAIL_BLOCKED_MESSAGE,
  type ChatBlockedResponse,
  type ChatErrorResponse
} from '../../shared/chat.js';
import type { DeploymentMode } from '../config.js';
import type { DeepSeekGenerator } from '../deepseek/client.js';
import type { DemoRepository } from '../demo-session/repository.js';
import { hashSessionToken } from '../demo-session/token.js';
import { DEMO_SESSION_COOKIE, readCookie } from '../http/cookies.js';
import type { RateLimiter } from '../http/rate-limit.js';
import { isTrustedSameOrigin } from '../http/same-origin.js';
import { handleAddressFlow } from '../address/flow.js';
import type { AddressStore } from '../address/store.js';
import { handleExchangeFlow } from '../exchange/flow.js';
import { handleOrderQuestion } from '../orders/query.js';
import { ChatUpstreamError, answerChatQuestion } from './answer-question.js';
import { classifyInputGuardrail } from './input-guardrail.js';

export interface ChatRouteDeps {
  mode: DeploymentMode;
  generate?: DeepSeekGenerator;
  repository: DemoRepository;
  rateLimiter: RateLimiter;
  /** 改地址持久化；未提供时不启用改地址流程。 */
  addressStore?: AddressStore;
  now?: () => number;
}

export function registerChatRoute(app: FastifyInstance, deps: ChatRouteDeps): void {
  const now = deps.now ?? Date.now;

  app.post('/api/chat', async (request, reply) => {
    if (!deps.rateLimiter.consume(request.ip)) {
      const limited: ChatErrorResponse = {
        status: 'rate_limited',
        message: '请求过于频繁，请稍后重试。'
      };
      return reply.code(429).send(limited);
    }

    if (!isTrustedSameOrigin(request)) {
      const forbidden: ChatErrorResponse = {
        status: 'forbidden',
        message: '请求来源不受信任。'
      };
      return reply.code(403).send(forbidden);
    }

    const parsed = chatRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      const error: ChatErrorResponse = {
        status: 'invalid_request',
        message: parsed.error.issues[0]?.message ?? '请求格式不正确，请提供 question 字段。'
      };
      return reply.code(400).send(error);
    }

    if (parsed.data.question) {
      const reason = classifyInputGuardrail(parsed.data.question);
      if (reason) {
        const blocked: ChatBlockedResponse = {
          status: 'blocked',
          reason,
          message: GUARDRAIL_BLOCKED_MESSAGE
        };
        return reply.code(200).send(blocked);
      }
    }

    const token = readCookie(request.headers.cookie, DEMO_SESSION_COOKIE);
    const tokenHash = token ? hashSessionToken(token) : undefined;
    const currentTime = now();

    const exchangeResult = handleExchangeFlow(
      { question: parsed.data.question, action: parsed.data.action },
      {
        repository: deps.repository,
        tokenHash,
        now: currentTime
      }
    );
    if (exchangeResult) {
      return exchangeResult;
    }

    // 改地址：与换货并列的第二条流程，共用运行器；全程不调用模型。
    // 只有配置了地址存储且本轮有会话或地址命令时才可能认领，否则继续分发。
    if (deps.addressStore) {
      const session = tokenHash ? deps.repository.findSession(tokenHash, currentTime) : null;
      const addressResult = handleAddressFlow(
        { question: parsed.data.question, action: parsed.data.action },
        {
          store: deps.addressStore,
          visitorId: session?.visitorId,
          tokenHash,
          now: currentTime
        }
      );
      if (addressResult) {
        return addressResult;
      }
    }

    // 动作校验：结构化动作由办理流程处理；到这里仍没有文本时不再进入问答。
    if (!parsed.data.question) {
      const error: ChatErrorResponse = {
        status: 'invalid_request',
        message: '请求格式不正确，请提供 question 字段。'
      };
      return reply.code(400).send(error);
    }

    const orderResult = handleOrderQuestion(parsed.data.question, {
      repository: deps.repository,
      tokenHash,
      now: currentTime
    });
    if (orderResult) {
      return orderResult;
    }

    if (tokenHash) {
      deps.repository.setPending(tokenHash, false, currentTime);
    }

    try {
      return await answerChatQuestion(parsed.data.question, deps);
    } catch (error) {
      if (error instanceof ChatUpstreamError) {
        const body: ChatErrorResponse = {
          status: 'upstream_error',
          message: '生成服务暂时不可用，请稍后重试。'
        };
        return reply.code(502).send(body);
      }
      throw error;
    }
  });
}
