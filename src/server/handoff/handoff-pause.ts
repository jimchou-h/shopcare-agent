import type { FastifyRequest } from 'fastify';
import type { DemoRepository } from '../demo-session/repository.js';
import { hashSessionToken } from '../demo-session/token.js';
import { DEMO_SESSION_COOKIE, readCookie } from '../http/cookies.js';
import type { HandoffStore } from './handoff-store.js';
import type { HandoffTicket } from '../../shared/handoff.js';

export function handoffPausedResponse(ticket: HandoffTicket) {
  return { status: 'handoff' as const, outcome: 'ticket' as const, message: ticket.state === 'closed' ? '模拟人工交接已结束，请继续使用助手。' : '模拟人工交接进行中，请查看工单状态或撤回交接。', ticket };
}

/** 仅在来源及输入校验后调用；写事务仍由数据库守卫保证原子性。 */
export function currentHandoff(request: FastifyRequest, repository: DemoRepository, store: HandoffStore, now: number, includeClosed = false) {
  const token = readCookie(request.headers.cookie, DEMO_SESSION_COOKIE);
  const session = token ? repository.findSession(hashSessionToken(token), now) : null;
  const ticket = session ? store.active(session.visitorId) ?? (includeClosed ? store.current(session.visitorId) : null) : null;
  return ticket ? handoffPausedResponse(ticket) : null;
}

export function isHandoffBlocked(error: unknown): boolean {
  return error instanceof Error && error.message.includes('handoff_active');
}
