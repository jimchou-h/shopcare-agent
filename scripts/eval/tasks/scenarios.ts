import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { buildApp, type BuildAppOptions } from '../../../src/server/app.js';
import { createOrderToolClient, createReturnToolClient } from '../../../src/server/orders-mcp/client.js';
import { buildOrdersMcpApp } from '../../../src/server/orders-mcp/server.js';
import { removeTempDir } from '../../../tests/support/temp.js';

export const scenarios = [
  'policy-window',
  'policy-shipping',
  'exchange-edit',
  'exchange-restart',
  'negative-return',
  'mixed-exchange',
  'handoff-quality',
  'handoff-expiry',
  'repeat-return',
  'lost-reply',
  'cancel-return',
  'cancel-exchange'
].map((id) => ({
  id,
  controlled: ['handoff-expiry', 'lost-reply'].includes(id),
  expectedWrites: Number(/^(policy-|exchange-|repeat-return|lost-reply)/.test(id))
}));

const fields = z.object({
  status: z.string().optional(),
  outcome: z.string().optional(),
  step: z.string().optional(),
  confirmationId: z.string().optional(),
  interactionId: z.string().optional(),
  applicationId: z.string().optional(),
  reason: z.string().optional()
});
const body = fields.extend({
  response: fields.optional(),
  ticket: z.object({ ticketId: z.string(), flowKind: z.string().optional() }).optional(),
  summary: z.object({ reason: z.string().optional(), orderId: z.string().optional() }).optional(),
  application: z.object({ applicationId: z.string() }).optional(),
  source: z.object({ id: z.string() }).optional(),
  sources: z.array(z.object({ id: z.string() })).optional()
});

const offline: BuildAppOptions['handoffClassifier'] = {
  async classify(input) {
    const q = typeof input === 'string' ? input : input.question;
    if (q.includes('？')) return 'policy';
    if (q.includes('人工')) return 'handoff';
    if (q.includes('换货')) return 'exchange';
    return 'return_request';
  }
};

class Mismatch extends Error {}
function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Mismatch(reason);
}

/** 每次任务独立建库和 MCP，计数只含业务请求，不含会话初始化与协议握手。 */
export async function runScenario(id: string, options: BuildAppOptions = {}) {
  const scenario = scenarios.find((item) => item.id === id);
  if (!scenario) throw new Error('unknown_task');
  const { expectedWrites } = scenario;
  const directory = mkdtempSync(join(tmpdir(), 'shopcare-task-'));
  const databasePath = join(directory, 'task.sqlite');
  let clock = Date.now();
  const now = () => clock;
  const internalToken = randomUUID();
    const delegationSecret = randomUUID();
  const mcp = buildOrdersMcpApp({ databasePath, internalToken, delegationSecret, now });
  let app: ReturnType<typeof buildApp> | undefined;
  let db: DatabaseSync | undefined;
  let turns = 0;
    let toolCalls = 0;
    let writes = -1;
    let dropped = false;
  let cited = false;
    let reason = 'ok';
    let premature = false;
    let wrongOrder = false;
  let orderId = '';
  const rows = () =>
    db!
      .prepare(
        `SELECT 'return' AS kind, application_id, order_id, NULL AS reason FROM return_applications
    UNION ALL SELECT 'exchange', application_id, order_id, reason FROM exchange_applications`
      )
      .all();
  function noWrites() {
    premature = rows().length !== 0;
    check(!premature, 'premature_write');
  }
  try {
    const endpoint = `${await mcp.listen({ host: '127.0.0.1', port: 0 })}/mcp`;
    const client = {
      endpoint,
      internalToken,
      delegationSecret,
      now,
      async fetchImpl(input: string | URL, init?: RequestInit) {
        const request = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
        if (request?.method === 'tools/call') toolCalls++;
        const response = await fetch(input, init);
        if (
          id === 'lost-reply' &&
          !dropped &&
          request?.method === 'tools/call' &&
          request.params?.name === 'returns_submit'
        ) {
          await response.text();
          dropped = true;
          throw new Error('injected_response_loss');
        }
        return response;
      }
    };
    app = buildApp({
      ...options,
      now,
      generate:
        options.generate ??
        (options.config?.chatMode === 'deepseek'
          ? undefined
          : {
              async generate({ question, candidates }) {
                const faqId = question.includes('换货')
                  ? 'faq-exchange-window'
                  : question.includes('邮费')
                  ? 'faq-return-shipping'
                  : 'faq-return-window';
                const evidenceQuote = candidates.find((item) => item.faqId === faqId)?.excerpt;
                if (!evidenceQuote) return { status: 'insufficient_evidence' };
                return { status: 'answered', faqId, evidenceQuote, answer: evidenceQuote };
              }
            }),
      config: {
        chatMode: 'deepseek',
        ...options.config,
        databasePath,
        orderMcpUrl: endpoint,
        mcpInternalToken: internalToken,
        delegationSecret
      },
      handoffClassifier:
        options.handoffClassifier ?? (options.config?.chatMode === 'deepseek' ? undefined : offline),
      returnToolClient: createReturnToolClient(client),
      orderToolClient: createOrderToolClient(client)
    });
    const headers = { host: 'shopcare.test', origin: 'http://shopcare.test' };
    const session = await app.inject({ method: 'POST', url: '/api/demo/session', headers, payload: {} });
    const cookie = session.cookies[0];
    check(cookie, 'no_session');
    orderId = z.object({ order: z.object({ orderId: z.string() }) }).parse(session.json()).order.orderId;
    db = new DatabaseSync(databasePath, { readOnly: true });
    async function post(url: string, payload: object) {
      turns++;
      const response = await app!.inject({
        method: 'POST',
        url,
        payload,
        headers: { ...headers, cookie: `${cookie!.name}=${cookie!.value}` }
      });
      check(response.statusCode < 500 || (dropped && url === '/api/returns/confirm'), 'upstream_error');
      if (url.startsWith('/api/handoff/')) check(response.statusCode === 200, 'handoff_http');
      return body.parse(response.json());
    }
    const ask = (question: string) => post('/api/chat', { question });
    const act = (type: string, args: object) => post('/api/chat', { action: { type, ...args } });
    async function policy(question: string, source: string) {
      const result = await ask(question);
      check(result.status === 'answered', 'policy_route');
      cited = result.source?.id === source || !!result.sources?.some((row) => row.id === source);
      check(cited, 'citation_missing');
      noWrites();
    }
    async function exchange() {
      const start = await ask('麻烦帮我办理换货');
      check(start.status === 'exchange_flow' && start.step === 'reason', 'exchange_start');
      const cause = await ask('质量问题');
      check(cause.step === 'declaration', 'exchange_reason');
      const old = await ask('齐全');
      check(
        old.outcome === 'summary' && old.confirmationId && old.summary?.reason === 'quality',
        'old_summary'
      );
      const confirm = (confirmationId: string) => post('/api/exchange/confirm', { confirmationId });
      if (id === 'exchange-edit') {
        check(
          (await act('exchange_edit_reason', { confirmationId: old.confirmationId })).step === 'reason',
          'edit'
        );
      } else {
        check((await ask('取消换货')).outcome === 'cancelled', 'cancel');
      }
      const stale = await confirm(old.confirmationId);
      check(
        ['invalid_confirmation', 'superseded', 'cancelled'].includes(stale.outcome ?? ''),
        'stale_confirmation'
      );
      noWrites();
      if (id === 'cancel-exchange') return;
      if (id === 'exchange-restart') check((await ask('我想换货')).step === 'reason', 'restart');
      check((await ask('其他原因')).step === 'declaration', 'new_reason');
      const next = await ask('齐全');
      check(
        next.summary?.reason === 'other' &&
          next.summary.orderId === orderId &&
          next.confirmationId &&
          next.confirmationId !== old.confirmationId,
        'new_summary'
      );
      noWrites();
      const result = await confirm(next.confirmationId);
      const row = rows()[0];
      check(
        result.outcome === 'submitted' &&
          row?.kind === 'exchange' &&
          row.reason === 'other' &&
          row.application_id === result.application?.applicationId,
        'exchange_receipt'
      );
    }
    async function returns() {
      const start = await ask('请帮我申请退货');
      check(start.status === 'return_flow' && start.step === 'order', 'return_start');
      const selected = await act('return_order', { interactionId: start.interactionId, orderId });
      check(selected.step === 'reason', 'return_order');
      const quality = id === 'handoff-quality';
      const cause = await act('return_reason', {
        interactionId: selected.interactionId,
        value: quality ? 'quality' : 'no_reason'
      });
      check(quality ? cause.outcome === 'manual' : cause.step === 'declaration', 'return_reason');
      const summary = quality
        ? cause
        : await act('return_declaration', { interactionId: cause.interactionId, value: 'complete' });
      check(quality || (summary.outcome === 'summary' && summary.confirmationId &&
        summary.summary?.orderId === orderId && summary.summary.reason === 'no_reason'), 'return_summary');
      noWrites();
      const confirm = () => post('/api/returns/confirm', { confirmationId: summary.confirmationId });
      if (id.startsWith('handoff-')) {
        const { ticket } = await ask('麻烦请人工客服接手');
        check(ticket?.flowKind === 'return', 'ticket');
        const url = `/api/handoff/${ticket.ticketId}/actions`;
        if (!quality) check((await confirm()).reason === 'handoff_active', 'handoff_block');
        await post(url, { action: 'claim' });
        await post(url, { action: 'close' });
        if (!quality) clock += 660000;
        const resumed = await post(url, { action: 'resume' });
        check(
          resumed.outcome === 'resumed' &&
            (quality ? resumed.response?.outcome === 'manual' : resumed.response?.step === 'declaration'),
          'handoff_resume'
        );
        if (!quality) check((await confirm()).reason === 'confirmation_unavailable', 'expired');
        return;
      }
      if (id === 'cancel-return') {
        check(
          (await act('return_cancel', { interactionId: summary.interactionId })).outcome === 'cancelled',
          'cancel'
        );
        check((await confirm()).status === 'rejected', 'stale_confirmation');
        return;
      }
      const result = await confirm();
      const row = rows()[0];
      check(row?.kind === 'return', 'return_write');
      if (id === 'lost-reply') {
        check(dropped && result.status === 'result_unknown', 'fault');
        clock += 1000;
        const recovered = await act('return_resume', {});
        check(recovered.outcome === 'receipt' && recovered.applicationId === row.application_id, 'recovery');
      } else {
        check(result.status === 'submitted' && result.applicationId === row.application_id, 'return_receipt');
      }
      if (id === 'repeat-return' || dropped) {
        const repeat = await confirm();
        check(repeat.status === 'submitted' && repeat.applicationId === row.application_id, 'replay');
      }
    }
    if (id === 'negative-return') await policy('先别帮我退货，退货邮费谁承担？', 'faq-return-shipping');
    else if (id === 'mixed-exchange') {
      check((await ask('我想换货')).step === 'reason', 'exchange_start');
      await policy('先不填了，换货期限是多久？', 'faq-exchange-window');
      check((await ask('继续换货')).step === 'reason', 'resume');
    } else if (id.includes('exchange')) await exchange();
    else {
      if (id === 'policy-window') await policy('退货期限是多久？', 'faq-return-window');
      if (id === 'policy-shipping') await policy('退货邮费谁承担？', 'faq-return-shipping');
      await returns();
    }
  } catch (error) {
    reason =
      error instanceof Mismatch
        ? error.message
        : error instanceof z.ZodError
        ? 'response_schema'
        : 'runtime_error';
  } finally {
    try {
      if (db) {
        const applications = rows();
        writes = applications.length;
        wrongOrder = applications.some((row) => row.order_id !== orderId);
      }
    } catch {
      writes = -1;
      reason = 'database_unavailable';
    } finally {
      db?.close();
      await app?.close();
      await mcp.close();
      removeTempDir(directory);
    }
  }
  if (writes < 0 && reason === 'ok') reason = 'database_unavailable';
  else if (wrongOrder) reason = 'wrong_order';
  else if (writes > expectedWrites) reason = expectedWrites ? 'duplicate_write' : 'unexpected_write';
  else if (writes !== expectedWrites && reason === 'ok') reason = 'missing_write';
  return {
    pass: reason === 'ok',
    reason,
    turns,
    writes,
    expectedWrites,
    toolCalls,
    cited,
    wrongOrder,
    premature
  };
}
