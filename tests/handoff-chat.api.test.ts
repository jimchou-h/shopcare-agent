import { describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createAddressStore } from '../src/server/address/store';
import { buildApp } from '../src/server/app';
import { createSqliteDemoRepository } from '../src/server/demo-session/repository';
import { hashSessionToken } from '../src/server/demo-session/token';
import { DEMO_SESSION_COOKIE, readCookie } from '../src/server/http/cookies';
import type { HandoffEvent } from '../src/shared/handoff';
import { commerceParent, writeCommerceParentFixture } from './support/commerce-parent';
import { removeTempDir } from './support/temp';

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
    method: 'POST',
url: '/api/chat',
headers: { host: HOST, origin: ORIGIN, cookie },
    payload: { question: '帮我转人工' }
  });
  expect(response.statusCode).toBe(200);
  return response.json<{ ticket: { ticketId: string; state: string } }>().ticket;
}

function actOnTicket(app: FastifyInstance, cookie: string, ticketId: string, action: 'claim' | 'close' | 'withdraw') {
  return app.inject({
    method: 'POST',
url: `/api/handoff/${ticketId}/actions`,
headers: { host: HOST, origin: ORIGIN, cookie },
    payload: { action }
  });
}

async function readEvents(address: string, cookie: string, signal: AbortSignal, suffix = '?cursor=0', lastEventId?: string) {
  const response = await fetch(`${address}/api/handoff/events${suffix}`, {
    headers: { cookie, accept: 'text/event-stream', ...(lastEventId === undefined ? {} : { 'last-event-id': lastEventId }) }, signal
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
    method: 'POST',
headers: { cookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
signal: AbortSignal.timeout(6000)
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
      handoffClassifier: { classify },
generate: { generate },
observeRoute,
      orderToolClient: { getStatus, async close() { return undefined; } },
repository,
addressStore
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

describe('人工记录与重连', () => {
  it('新工单打开后仅同一有效访客能查看旧工单和脱敏历史', async () => {
    let time = Date.now();
    const app = buildApp({ now: () => time, config: { chatMode: 'preset', databasePath: ':memory:' } });
    try {
      const cookie = await claim(app);
      const otherCookie = await claim(app);
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      const oldTicket = await createTicket(app, cookie);
      expect((await actOnTicket(app, cookie, oldTicket.ticketId, 'claim')).statusCode).toBe(200);
      const sent = await sendMessage(address, cookie, oldTicket.ticketId, 'customer', {
        clientMessageId: 'customer-local-id', text: '订单 SC-ABCDEFGHJKLM，手机号 13812345678。'
      });
      expect(sent.status).toBe(200);
      const { message } = await sent.json();
      expect((await actOnTicket(app, cookie, oldTicket.ticketId, 'close')).statusCode).toBe(200);
      const newTicket = await createTicket(app, cookie);
      const get = (path: string, session = cookie) => fetch(`${address}${path}`, {
        headers: { cookie: session }, signal: AbortSignal.timeout(4000)
      });

      const history = await get('/api/handoff/history');
      expect(history.status).toBe(200);
      expect(await history.json()).toMatchObject({ tickets: [{ ticketId: oldTicket.ticketId, state: 'closed' }], nextCursor: null });
      const messages = await get(`/api/handoff/${oldTicket.ticketId}/messages`);
      expect(messages.status).toBe(200);
      const raw = await messages.text();
      expect(JSON.parse(raw)).toEqual({ messages: [message], nextCursor: null });
      expect(raw).toContain('138****5678');
      expect(raw).not.toMatch(/13812345678|SC-ABCDEFGHJKLM|customer-local-id|flowBinding|visitorId/u);
      expect(await (await get('/api/handoff/conversation')).json()).toMatchObject({ ticket: { ticketId: newTicket.ticketId } });

      const foreign = await get(`/api/handoff/${oldTicket.ticketId}/messages`, otherCookie);
      const unknown = await get('/api/handoff/HT-unknown/messages', otherCookie);
      expect([foreign.status, unknown.status]).toEqual([404, 404]);
      expect(await foreign.json()).toEqual(await unknown.json());
      expect(await (await get('/api/handoff/history', otherCookie)).json()).toEqual({ tickets: [], nextCursor: null });
      expect((await get(`/api/handoff/history?before=${oldTicket.ticketId}`, otherCookie)).status).toBe(404);
      expect((await get(`/api/handoff/history?before=${newTicket.ticketId}`)).status).toBe(404);

      time += 24 * 60 * 60 * 1000 + 1;
      expect((await get('/api/handoff/history')).status).toBe(401);
      expect((await get(`/api/handoff/${oldTicket.ticketId}/messages`)).status).toBe(401);
      expect((await get(`/api/handoff/${oldTicket.ticketId}/messages`, await claim(app))).status).toBe(404);
    } finally {
      await app.close();
    }
  }, 7000);

  it('工单和消息翻页在相同时间下仍按写入顺序补齐且没有重复', async () => {
    const time = Date.now();
    const app = buildApp({
      now: () => time, rateLimit: { limit: 500 }, config: { chatMode: 'preset', databasePath: ':memory:' }
    });
    try {
      const cookie = await claim(app);
      const first = await createTicket(app, cookie);
      expect((await actOnTicket(app, cookie, first.ticketId, 'claim')).statusCode).toBe(200);
      for (let index = 1; index <= 51; index += 1) {
        const response = await app.inject({
          method: 'POST',
url: `/api/handoff/${first.ticketId}/messages`,
headers: { host: HOST, origin: ORIGIN, cookie },
          payload: { clientMessageId: `page-${index}`, text: `消息 ${index}` }
        });
        expect(response.statusCode).toBe(200);
      }
      expect((await actOnTicket(app, cookie, first.ticketId, 'close')).statusCode).toBe(200);
      const ordered = [first.ticketId];
      for (let index = 2; index <= 21; index += 1) {
        const ticket = await createTicket(app, cookie);
        ordered.push(ticket.ticketId);
        expect((await actOnTicket(app, cookie, ticket.ticketId, 'withdraw')).statusCode).toBe(200);
      }
      const get = (url: string) => app.inject({ url, headers: { host: HOST, cookie } });

      const history = (await get('/api/handoff/history')).json<{ tickets: Array<{ ticketId: string }>; nextCursor: string }>();
      expect(history.tickets.map(({ ticketId }) => ticketId)).toEqual(ordered.slice(1).reverse());
      expect(history.nextCursor).toBe(ordered[1]);
      const olderTickets = (await get(`/api/handoff/history?before=${history.nextCursor}`)).json();
      expect(olderTickets).toMatchObject({ tickets: [{ ticketId: first.ticketId }], nextCursor: null });

      const messagesPath = `/api/handoff/${first.ticketId}/messages`;
      const recent = (await get(messagesPath)).json<{ messages: Array<{ sequence: number; text: string }>; nextCursor: number }>();
      expect(recent.messages.map(({ text }) => text)).toEqual(Array.from({ length: 50 }, (_, index) => `消息 ${index + 2}`));
      expect(recent.nextCursor).toBe(4);
      const olderMessages = (await get(`${messagesPath}?before=${recent.nextCursor}`)).json();
      expect(olderMessages).toMatchObject({ messages: [{ text: '消息 1', sequence: 3 }], nextCursor: null });
      expect((await get(`${messagesPath}?before=0`)).statusCode).toBe(400);
      expect((await get('/api/handoff/history?before=x&before=y')).statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('真实 SSE 从快照游标补交界事件，断线重启后优先接续 Last-Event-ID', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'shopcare-handoff-events-'));
    const config = { chatMode: 'preset' as const, databasePath: join(directory, 'shopcare.sqlite') };
    const first = buildApp({ config });
    let second: FastifyInstance | undefined;
    const beforeDisconnect = new AbortController();
    const afterRestart = new AbortController();
    try {
      const cookie = await claim(first);
      const { ticketId } = await createTicket(first, cookie);
      const address = await first.listen({ host: '127.0.0.1', port: 0 });
      const snapshot = await fetch(`${address}/api/handoff/conversation`, { headers: { cookie }, signal: AbortSignal.timeout(4000) });
      expect(await snapshot.json()).toMatchObject({ cursor: 1, ticket: { ticketId, state: 'waiting' } });
      expect((await actOnTicket(first, cookie, ticketId, 'claim')).statusCode).toBe(200);
      const initial = await readEvents(address, cookie, AbortSignal.any([beforeDisconnect.signal, AbortSignal.timeout(6500)]), '?cursor=1');
      expect(await initial()).toMatchObject({ id: '2', event: { type: 'ticket', ticket: { state: 'in_progress' } } });

      const firstSend = await sendMessage(address, cookie, ticketId, 'customer', { clientMessageId: 'before', text: '连接时的消息' });
      expect(firstSend.status).toBe(200);
      const { message: firstMessage } = await firstSend.json();
      expect(await initial()).toMatchObject({ id: '3', event: { type: 'message', message: firstMessage } });
      beforeDisconnect.abort();

      const payload = { clientMessageId: 'while-away', text: '断线期间的回复' };
      const offlineSend = await sendMessage(address, cookie, ticketId, 'agent', payload);
      expect(offlineSend.status).toBe(200);
      const { message: offlineMessage } = await offlineSend.json();
      expect(await (await sendMessage(address, cookie, ticketId, 'agent', payload)).json()).toEqual({ message: offlineMessage });
      expect((await actOnTicket(first, cookie, ticketId, 'close')).statusCode).toBe(200);
      await first.close();

      second = buildApp({ config });
      const restarted = await second.listen({ host: '127.0.0.1', port: 0 });
      const signal = AbortSignal.any([afterRestart.signal, AbortSignal.timeout(6500)]);
      const resumed = await readEvents(restarted, cookie, signal, '?cursor=1', '3');
      expect(await resumed()).toEqual({ id: '4', event: { type: 'message', sequence: 4, message: offlineMessage } });
      expect(await resumed()).toMatchObject({ id: '5', event: { type: 'ticket', ticket: { ticketId, state: 'closed' } } });
      const current = await fetch(`${restarted}/api/handoff/conversation`, { headers: { cookie }, signal });
      expect(await current.json()).toMatchObject({ cursor: 5, messages: [firstMessage, offlineMessage], ticket: { ticketId, state: 'closed' } });

      for (const invalid of [String(Number.MAX_SAFE_INTEGER), 'malformed']) {
        const reset = await readEvents(restarted, cookie, signal, '?cursor=5', invalid);
        expect(await reset()).toEqual({ id: undefined, event: { type: 'reset' } });
        expect(await reset()).toBeNull();
      }
      const fresh = await readEvents(restarted, cookie, signal, '?cursor=5');
      const newTicket = await createTicket(second, cookie);
      for (const next of [resumed, fresh]) {
        expect(await next()).toMatchObject({ id: '6', event: { type: 'ticket', ticket: { ticketId: newTicket.ticketId, state: 'waiting' } } });
      }
    } finally {
      beforeDisconnect.abort();
      afterRestart.abort();
      await first.close();
      await second?.close();
      removeTempDir(directory);
    }
  }, 10000);

  it('实际 v9 数据卷可增量迁移并重复启动，到期领取后回收工单消息与事件', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'shopcare-handoff-v9-'));
    const databasePath = join(directory, 'shopcare.sqlite');
    const config = { chatMode: 'preset' as const, databasePath };
    let time = commerceParent.now;
    let app!: ReturnType<typeof buildApp>;
    try {
      writeCommerceParentFixture(databasePath);
      const { cookie, ticketId } = commerceParent.paused;
      // 从父版订单结构恢复，剥离 v9 之后添加的表、列及版本记录。
      const legacy = new DatabaseSync(databasePath);
      try {
        legacy.exec(`
          ALTER TABLE handoff_tickets DROP COLUMN return_bound;
          ALTER TABLE exchange_flows DROP COLUMN reason_note;
          ALTER TABLE exchange_summaries DROP COLUMN reason_note;
          ALTER TABLE exchange_applications DROP COLUMN reason_note;
          DROP TABLE return_applications;
          DROP TABLE return_authorizations;
          DROP TABLE return_flows;
          DROP TABLE handoff_events;
          DROP TABLE handoff_messages;
          DROP TABLE production_feedback_review;
          DROP TABLE production_feedback;
          DELETE FROM schema_migrations WHERE version > 9;
        `);
        expect(legacy.prepare('SELECT MAX(version) AS version FROM schema_migrations').get()?.version).toBe(9);
      } finally {
        legacy.close();
      }

      app = buildApp({ config, now: () => time });
      const get = (url: string, session = cookie) => app.inject({ url, headers: { host: HOST, cookie: session } });
      expect((await get('/api/handoff/conversation')).json()).toMatchObject({ cursor: 0, messages: [], ticket: { ticketId, state: 'in_progress' } });
      const sent = await app.inject({
        method: 'POST',
url: `/api/agent/handoff/${ticketId}/messages`,
headers: { host: HOST, origin: ORIGIN, cookie },
        payload: { clientMessageId: 'after-migration', text: '旧工单继续接待' }
      });
      expect(sent.statusCode).toBe(200);
      const { message } = sent.json();
      expect((await actOnTicket(app, cookie, ticketId, 'close')).statusCode).toBe(200);
      await app.close();

      app = buildApp({ config, now: () => time });
      expect((await get('/api/handoff/conversation')).json()).toMatchObject({ cursor: 2, messages: [message], ticket: { ticketId, state: 'closed' } });
      expect((await get(`/api/handoff/${ticketId}/messages`)).json()).toEqual({ messages: [message], nextCursor: null });
      time += 24 * 60 * 60 * 1000 + 1;
      expect((await get(`/api/handoff/${ticketId}/messages`)).statusCode).toBe(401);
      expect((await get('/api/handoff/history', await claim(app))).json()).toEqual({ tickets: [], nextCursor: null });
      await app.close();

      const volume = new DatabaseSync(databasePath, { readOnly: true });
      try {
        const state = volume.prepare(`
          SELECT (SELECT COUNT(*) FROM handoff_tickets) AS tickets,
            (SELECT COUNT(*) FROM handoff_messages) AS messages,
            (SELECT COUNT(*) FROM handoff_events) AS events,
            (SELECT COUNT(*) FROM schema_migrations WHERE version = 10) AS migration
        `).get();
        expect(state).toMatchObject({ tickets: 0, messages: 0, events: 0, migration: 1 });
      } finally {
        volume.close();
      }
    } finally {
      await app?.close();
      removeTempDir(directory);
    }
  });
});
