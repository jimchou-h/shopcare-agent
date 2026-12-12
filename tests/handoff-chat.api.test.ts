import { describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createAddressStore } from '../src/server/address/store';
import { buildApp } from '../src/server/app';
import { createSqliteDemoRepository } from '../src/server/demo-session/repository';
import { hashSessionToken } from '../src/server/demo-session/token';
import { DEMO_SESSION_COOKIE, readCookie } from '../src/server/http/cookies';
import type { HandoffEvent } from '../src/shared/handoff';

const ORIGIN = 'http://shopcare.test';
const HOST = 'shopcare.test';

async function claim(app: FastifyInstance) {
  const response = await app.inject({
    method: 'POST', url: '/api/demo/session', headers: { host: HOST, origin: ORIGIN }
  });
  expect(response.statusCode).toBe(200);
  const setCookie = response.headers['set-cookie'];
  return (Array.isArray(setCookie) ? setCookie[0] : setCookie)!.split(';', 1)[0]!;
}

async function createTicket(app: FastifyInstance, cookie: string) {
  const response = await app.inject({
    method: 'POST', url: '/api/chat', headers: { host: HOST, origin: ORIGIN, cookie },
    payload: { question: '帮我转人工' }
  });
  expect(response.statusCode).toBe(200);
  return response.json<{ ticket: { ticketId: string; state: string } }>().ticket;
}

function actOnTicket(app: FastifyInstance, cookie: string, ticketId: string, action: 'claim' | 'close' | 'withdraw') {
  return app.inject({
    method: 'POST', url: `/api/handoff/${ticketId}/actions`, headers: { host: HOST, origin: ORIGIN, cookie },
    payload: { action }
  });
}

async function readEvents(address: string, cookie: string, signal: AbortSignal, suffix = '?cursor=0') {
  const response = await fetch(`${address}/api/handoff/events${suffix}`, {
    headers: { cookie, accept: 'text/event-stream' }, signal
  });
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  return async function next(): Promise<{ id?: string; event: HandoffEvent } | null> {
    while (true) {
      const boundary = buffer.indexOf('\n\n');
      if (boundary === -1) {
        const chunk = await reader.read();
        if (chunk.done) return null;
        buffer += decoder.decode(chunk.value, { stream: true });
        continue;
      }
      const frame = buffer.slice(0, boundary).split('\n');
      buffer = buffer.slice(boundary + 2);
      const data = frame.find((line) => line.startsWith('data: '));
      if (data) {
        return {
          id: frame.find((line) => line.startsWith('id: '))?.slice(4),
          event: JSON.parse(data.slice(6)) as HandoffEvent
        };
      }
    }
  };
}

function sendMessage(address: string, cookie: string, ticketId: string, sender: 'customer' | 'agent', payload: unknown, origin = address) {
  const prefix = sender === 'agent' ? '/api/agent/handoff' : '/api/handoff';
  return fetch(`${address}${prefix}/${ticketId}/messages`, {
    method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(6000)
  });
}

describe('人工接待消息', () => {
  it('空工单快照与建单后的快照均绑定有效演示会话', async () => {
    const app = buildApp({ config: { chatMode: 'preset', databasePath: ':memory:' } });
    try {
      const snapshot = (cookie?: string) => app.inject({
        url: '/api/handoff/conversation', headers: { host: HOST, ...(cookie ? { cookie } : {}) }
      });
      const cookie = await claim(app);
      expect((await snapshot()).statusCode).toBe(401);
      const empty = await snapshot(cookie);
      expect(empty.statusCode).toBe(200);
      expect(empty.json()).toEqual({ ticket: null, messages: [], cursor: 0 });

      const ticket = await createTicket(app, cookie);
      expect((await snapshot(cookie)).json()).toEqual({ ticket, messages: [], cursor: 1 });
      expect((await snapshot(await claim(app))).json()).toEqual({ ticket: null, messages: [], cursor: 0 });
    } finally {
      await app.close();
    }
  });

  it('坐席空页先订阅后收到新工单，顾客和坐席实时看到同一工单的状态顺序', async () => {
    const app = buildApp({ config: { chatMode: 'preset', databasePath: ':memory:' } });
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(6500)]);
    try {
      const cookie = await claim(app);
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      const customer = await readEvents(address, cookie, signal);
      const agent = await readEvents(address, cookie, signal);
      const { ticketId } = await createTicket(app, cookie);
      for (const next of [customer, agent]) {
        expect(await next()).toMatchObject({ id: '1', event: { type: 'ticket', sequence: 1, ticket: { ticketId, state: 'waiting' } } });
      }

      expect((await actOnTicket(app, cookie, ticketId, 'claim')).statusCode).toBe(200);
      expect((await actOnTicket(app, cookie, ticketId, 'claim')).statusCode).toBe(200);
      expect((await actOnTicket(app, cookie, ticketId, 'close')).statusCode).toBe(200);
      for (const next of [customer, agent]) {
        expect(await next()).toMatchObject({ id: '2', event: { type: 'ticket', sequence: 2, ticket: { ticketId, state: 'in_progress' } } });
        expect(await next()).toMatchObject({ id: '3', event: { type: 'ticket', sequence: 3, ticket: { ticketId, state: 'closed', closeReason: 'demo_completed' } } });
      }
    } finally {
      controller.abort();
      await app.close();
    }
  }, 8000);

  it('两端只在接单后发送，并实时看到相同脱敏消息且可以安全重发', async () => {
    const unavailable = async () => { throw new Error('上游不可用'); };
    const classify = vi.fn(unavailable);
    const generate = vi.fn(unavailable);
    const getStatus = vi.fn(unavailable);
    const observeRoute = vi.fn();
    const repository = createSqliteDemoRepository({ databasePath: ':memory:' });
    const addressStore = createAddressStore(repository.database!);
    const app = buildApp({
      config: { chatMode: 'deepseek', deepseekApiKey: 'test-key', databasePath: ':memory:' },
      handoffClassifier: { classify }, generate: { generate }, observeRoute,
      orderToolClient: { getStatus, async close() {} }, repository, addressStore
    });
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(6500)]);
    try {
      const cookie = await claim(app);
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      const { ticketId } = await createTicket(app, cookie);
      const payload = { clientMessageId: 'arbitrary-client-id', text: '<b>请勿公开手机号 13812345678，示例路88号。</b>' };
      for (const sender of ['customer', 'agent'] as const) {
        const waiting = await sendMessage(address, cookie, ticketId, sender, payload);
        expect(waiting.status).toBe(409);
        expect(await waiting.json()).toMatchObject({ status: 'conflict', reason: 'ticket_not_in_progress' });
      }
      expect((await actOnTicket(app, cookie, ticketId, 'claim')).statusCode).toBe(200);
      const customer = await readEvents(address, cookie, signal, '?cursor=2');
      const agent = await readEvents(address, cookie, signal, '?cursor=2');

      const sentByCustomer = await sendMessage(address, cookie, ticketId, 'customer', payload);
      expect(sentByCustomer.status).toBe(200);
      const customerMessage = (await sentByCustomer.json()).message;
      expect(customerMessage).toMatchObject({ ticketId, sender: 'customer', text: '<b>请勿公开手机号 138****5678，[地址]。</b>', sequence: 3 });

      const sentByAgent = await sendMessage(address, cookie, ticketId, 'agent', {
        ...payload, text: '已收到，请问需要什么帮助？'
      });
      expect(sentByAgent.status).toBe(200);
      const agentMessage = (await sentByAgent.json()).message;
      expect(agentMessage).toMatchObject({ ticketId, sender: 'agent', text: '已收到，请问需要什么帮助？', sequence: 4 });
      for (const next of [customer, agent]) {
        expect(await next()).toEqual({ id: '3', event: { type: 'message', sequence: 3, message: customerMessage } });
        expect(await next()).toEqual({ id: '4', event: { type: 'message', sequence: 4, message: agentMessage } });
      }

      expect((await actOnTicket(app, cookie, ticketId, 'close')).statusCode).toBe(200);
      const retry = await sendMessage(address, cookie, ticketId, 'customer', {
        ...payload, text: payload.text.replace('13812345678', '13800005678')
      });
      expect(retry.status).toBe(200);
      expect(await retry.json()).toEqual({ message: customerMessage });
      const conflict = await sendMessage(address, cookie, ticketId, 'customer', { ...payload, text: '不同的正文' });
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toMatchObject({ status: 'conflict', reason: 'client_message_conflict' });
      const snapshot = await fetch(`${address}/api/handoff/conversation`, { headers: { cookie }, signal });
      expect(await snapshot.json()).toMatchObject({ ticket: { ticketId, state: 'closed' }, messages: [customerMessage, agentMessage], cursor: 5 });
      expect(classify).not.toHaveBeenCalled();
      expect(generate).not.toHaveBeenCalled();
      expect(observeRoute).not.toHaveBeenCalled();
      expect(getStatus).not.toHaveBeenCalled();
      const session = repository.findSession(hashSessionToken(readCookie(cookie, DEMO_SESSION_COOKIE)!), Date.now())!;
      expect(repository.countApplications(session.orderId)).toBe(0);
      expect(addressStore.findChangeByVisitor(session.visitorId)).toBeNull();
    } finally {
      controller.abort();
      await app.close();
      repository.close();
    }
  }, 8000);

  it('消息路由禁止冒用角色、跨来源发送和访问其他访客，事件只进入所属会话', async () => {
    const app = buildApp({ config: { chatMode: 'preset', databasePath: ':memory:' } });
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(6500)]);
    try {
      const cookie = await claim(app);
      const independent = await claim(app);
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      const nextIndependent = await readEvents(address, independent, signal);
      const { ticketId } = await createTicket(app, cookie);
      expect((await actOnTicket(app, cookie, ticketId, 'claim')).statusCode).toBe(200);
      const payload = { clientMessageId: 'test-owner', text: '需要帮助' };

      for (const sender of ['customer', 'agent'] as const) {
        const crossing = await sendMessage(address, independent, ticketId, sender, payload);
        const unknown = await sendMessage(address, independent, 'HT-unknown', sender, payload);
        expect([crossing.status, unknown.status]).toEqual([404, 404]);
        expect(await crossing.json()).toEqual(await unknown.json());
        expect((await sendMessage(address, cookie, ticketId, sender, payload, 'https://another.test')).status).toBe(403);
        expect((await sendMessage(address, cookie, ticketId, sender, { ...payload, sender })).status).toBe(400);
        expect((await sendMessage(address, cookie, ticketId, sender, { ...payload, text: '𠮷'.repeat(501) })).status).toBe(400);
      }

      expect((await fetch(`${address}/api/handoff/events`, { headers: { cookie, origin: 'https://another.test' }, signal })).status).toBe(403);
      expect((await fetch(`${address}/api/handoff/events`, { signal })).status).toBe(401);
      const sent = await sendMessage(address, cookie, ticketId, 'customer', payload);
      expect(sent.status).toBe(200);
      const independentTicket = await createTicket(app, independent);
      expect(await nextIndependent()).toMatchObject({
        id: '1', event: { type: 'ticket', sequence: 1, ticket: { ticketId: independentTicket.ticketId, state: 'waiting' } }
      });
    } finally {
      controller.abort();
      await app.close();
    }
  }, 8000);

  it('会话到期结束已打开的事件流，服务退出也会关闭仍有效的空连接', async () => {
    const repository = createSqliteDemoRepository({ databasePath: ':memory:', ttlMs: 200 });
    let time = Date.now();
    const app = buildApp({ repository, now: () => time, config: { chatMode: 'preset', databasePath: ':memory:' } });
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]);
    try {
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      const cookie = await claim(app);
      const expired = await readEvents(address, cookie, signal);
      time += 201;
      expect(await expired()).toEqual({ id: undefined, event: { type: 'terminal', reason: 'session_required' } });
      expect(await expired()).toBeNull();
      expect((await fetch(`${address}/api/handoff/events`, { headers: { cookie }, signal })).status).toBe(401);

      const live = await readEvents(address, await claim(app), signal);
      const closing = app.close();
      expect(await live()).toBeNull();
      await closing;
    } finally {
      controller.abort();
      await app.close();
      repository.close();
    }
  }, 6000);
});
