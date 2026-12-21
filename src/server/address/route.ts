import type { FastifyInstance } from 'fastify';
import {
  addressConfirmRequestSchema,
  addressConfirmResponseSchema,
  type AddressConfirmResponse,
  type AddressErrorResponse
} from '../../shared/address.js';
import type { DemoSessionRecord } from '../demo-session/repository.js';
import { hashSessionToken } from '../demo-session/token.js';
import { DEMO_SESSION_COOKIE, readCookie } from '../http/cookies.js';
import type { RateLimiter } from '../http/rate-limit.js';
import { isTrustedSameOrigin } from '../http/same-origin.js';
import { ADDRESS_FLOW_MESSAGES } from './messages.js';
import type { AddressStore } from './store.js';
import type { HandoffStore } from '../handoff/handoff-store.js';
import { handoffPausedResponse, isHandoffBlocked } from '../handoff/handoff-pause.js';

export interface AddressRouteDeps {
  store: AddressStore;
  handoffStore: HandoffStore;
  rateLimiter: RateLimiter;
  /** 按令牌摘要解析演示会话；未过期才有访客归属。 */
  findSession: (tokenHash: string, now: number) => DemoSessionRecord | null;
  now?: () => number;
}

export function registerAddressRoute(app: FastifyInstance, deps: AddressRouteDeps): void {
  const now = deps.now ?? Date.now;

  app.post('/api/address/confirm', async (request, reply) => {
    if (!deps.rateLimiter.consume(request.ip)) {
      const limited: AddressErrorResponse = {
        status: 'rate_limited',
        message: '请求过于频繁，请稍后重试。'
      };
      return reply.code(429).send(limited);
    }
    if (!isTrustedSameOrigin(request)) {
      const forbidden: AddressErrorResponse = {
        status: 'forbidden',
        message: '请求来源不受信任。'
      };
      return reply.code(403).send(forbidden);
    }

    const parsed = addressConfirmRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      const error: AddressErrorResponse = {
        status: 'invalid_request',
        message: parsed.error.issues[0]?.message ?? '确认标识格式不正确。'
      };
      return reply.code(400).send(error);
    }

    const token = readCookie(request.headers.cookie, DEMO_SESSION_COOKIE);
    if (!token) {
      const body: AddressConfirmResponse = {
        status: 'address_application',
        outcome: 'session_required',
        message: ADDRESS_FLOW_MESSAGES.sessionRequired
      };
      return reply.code(200).send(body);
    }
    const tokenHash = hashSessionToken(token);
    const session = deps.findSession(tokenHash, now());
    const visitorId = session?.visitorId;
    if (!visitorId) {
      const body: AddressConfirmResponse = {
        status: 'address_application',
        outcome: 'invalid_confirmation',
        message: ADDRESS_FLOW_MESSAGES.invalidConfirmation
      };
      return reply.code(200).send(body);
    }

    const responseForPause = () => {
      const ticket = deps.handoffStore.active(visitorId) ?? deps.handoffStore.current(visitorId);
      return ticket ? handoffPausedResponse(ticket) : null;
    };
    let result;
    try {
      result = deps.store.confirmChange({
        tokenHash,
        visitorId,
        confirmationId: parsed.data.confirmationId,
        clock: now
      });
    } catch (error) {
      if (isHandoffBlocked(error)) {
        const current = responseForPause();
        if (current) return reply.code(409).send(current);
      }
      return reply.code(503).send({ status: 'unavailable', message: '改地址服务暂时不可用，请稍后重试。' });
    }

    let body: AddressConfirmResponse;
    if (result.outcome === 'submitted') {
      body = { status: 'address_application', outcome: 'submitted', change: result.change };
    } else {
      const messages: Record<Exclude<typeof result.outcome, 'submitted'>, string> = {
        ineligible: ADDRESS_FLOW_MESSAGES.ineligible,
        expired: ADDRESS_FLOW_MESSAGES.expired,
        superseded: ADDRESS_FLOW_MESSAGES.superseded,
        invalid_confirmation: ADDRESS_FLOW_MESSAGES.invalidConfirmation,
        not_found: ADDRESS_FLOW_MESSAGES.notFound
      };
      body = {
        status: 'address_application',
        outcome: result.outcome,
        message: messages[result.outcome]
      };
    }
    const validated = addressConfirmResponseSchema.parse(body);
    return reply.code(200).send(validated);
  });
}
