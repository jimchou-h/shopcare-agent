import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEEPSEEK_ENDPOINT } from '../src/server/deepseek/client.js';
import {
  buildDirectAnswerPlan,
  runDirectAnswerCompare
} from '../scripts/eval/direct-answer-compare.js';
import {
  buildAfterSalesRoutingPlan,
  runAfterSalesRouting
} from '../scripts/eval/after-sales-routing.js';
import { externalPlanDigest } from '../scripts/eval/external-call-guard.js';
import { runProcess } from './support/async-process';

const tempDirs: string[] = [];
afterEach(() => {
  for (const directory of tempDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

interface RecordedRequest {
  url: string;
  model: unknown;
  system: string;
  user: string;
}

function recordRequest(
  requests: RecordedRequest[],
  input: string | URL | Request,
  init?: RequestInit
): void {
  let url: string;
  if (typeof input === 'string') {
    url = input;
  } else if (input instanceof URL) {
    url = input.href;
  } else {
    url = input.url;
  }
  expect(url).toBe(DEEPSEEK_ENDPOINT);
  expect(init?.method).toBe('POST');
  const body = JSON.parse(String(init?.body ?? '{}')) as {
    model?: unknown;
    messages?: Array<{ role?: string; content?: unknown }>;
  };
  expect(body.model).toBe('deepseek-chat');
  const system = String(body.messages?.[0]?.content ?? '');
  const user = String(body.messages?.[1]?.content ?? '');
  requests.push({ url, model: body.model, system, user });
}

function directSetFixture() {
  return JSON.parse(readFileSync('content/direct-answers.json', 'utf8')) as {
    version: string;
    corpusVersion: string;
    entries: Array<{ question: string; sourceId: string; answer: string }>;
  };
}

function directAnswerFetch(requests: RecordedRequest[]): typeof fetch {
  return async (input, init) => {
    recordRequest(requests, input, init);
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      messages: Array<{ content: string }>;
    };
    const system = body.messages[0]!.content;
    const user = body.messages[1]!.content;
    if (system.includes('意图分类器')) {
      const intent = 'policy';
      return Response.json({ choices: [{ message: { content: JSON.stringify({ intent }) } }] });
    }
    const prompt = JSON.parse(user) as {
      question: string;
      candidates: Array<{ faqId: string; excerpt: string }>;
    };
    const wanted = prompt.question.includes('邮费') ? 'faq-return-shipping' : 'faq-return-window';
    const pick = prompt.candidates.find((item) => item.faqId === wanted) ?? prompt.candidates[0];
    const content = pick
      ? JSON.stringify({
          status: 'answered',
          faqId: pick.faqId,
          evidenceQuote: pick.excerpt,
          answer: pick.excerpt
        })
      : JSON.stringify({ status: 'insufficient_evidence', reason: 'policy_detail_not_specified' });
    return Response.json({ choices: [{ message: { content } }] });
  };
}

function expectedIntent(question: string): string {
  if (question.includes('人工客服') || question.includes('转人工')) return 'handoff';
  if (question.includes('到哪里') || question.includes('送到哪') || question === '查订单') {
    return 'order_query';
  }
  if (question === '我要换货') return 'exchange';
  if (question.includes('改地址')) return 'address';
  return 'policy';
}

function pickByQuestion(
  question: string,
  candidates: Array<{ faqId: string; excerpt: string }>
): { status: string; faqId?: string; evidenceQuote?: string; answer?: string } {
  let wanted = 'faq-return-window';
  if (question.includes('换货')) {
    wanted = 'faq-exchange-window';
  } else if (question.includes('邮费')) {
    wanted = 'faq-return-shipping';
  }
  const pick = candidates.find((item) => item.faqId === wanted) ?? candidates[0];
  return pick
    ? {
        status: 'answered',
        faqId: pick.faqId,
        evidenceQuote: pick.excerpt,
        answer: pick.excerpt
      }
    : { status: 'insufficient_evidence' };
}

function afterSalesFetch(requests: RecordedRequest[]): typeof fetch {
  return async (input, init) => {
    recordRequest(requests, input, init);
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      messages: Array<{ content: string }>;
    };
    const system = body.messages[0]!.content;
    const user = body.messages[1]!.content;
    if (system.includes('意图分类器')) {
      const parsed = JSON.parse(user) as { question: string };
      const intent = expectedIntent(parsed.question);
      return Response.json({ choices: [{ message: { content: JSON.stringify({ intent }) } }] });
    }
    const prompt = JSON.parse(user) as {
      question?: string;
      items?: Array<{
        id: string;
        question: string;
        candidates: Array<{ faqId: string; excerpt: string }>;
      }>;
      candidates?: Array<{ faqId: string; excerpt: string }>;
    };
    if (prompt.items) {
      const items = prompt.items.map((item) => ({
        id: item.id,
        ...pickByQuestion(item.question, item.candidates)
      }));
      return Response.json({ choices: [{ message: { content: JSON.stringify({ items }) } }] });
    }
    const content = JSON.stringify(pickByQuestion(prompt.question ?? '', prompt.candidates ?? []));
    return Response.json({ choices: [{ message: { content } }] });
  };
}

describe('2.4 直答开关与售后路由按原参数受控传输重放', () => {
  it('直答对照保留冻结问法 on/off 路线、调用计数、报告文件与入口退出码', async () => {
    const env = {
      CHAT_MODE: 'deepseek',
      DEEPSEEK_API_KEY: 'fixture-only-key',
      DEEPSEEK_MODEL: 'deepseek-chat',
      EMBEDDING_MODEL: 'BAAI/bge-large-zh-v1.5',
      RERANK_MODEL: 'BAAI/bge-reranker-v2-m3'
    };
    const directSet = directSetFixture();
    const maxCalls = 10;
    const baselineArgs = [`--max-calls=${maxCalls}`, '--confirm-budget'];
    const digest = externalPlanDigest(buildDirectAnswerPlan(baselineArgs, env, directSet).plan);
    const args = [...baselineArgs, `--confirm-digest=${digest}`];
    const requests: RecordedRequest[] = [];
    const outDir = mkdtempSync(join(tmpdir(), 'shopcare-direct-replay-'));
    tempDirs.push(outDir);
    const printed: string[] = [];
    const result = await runDirectAnswerCompare(args, {
      env,
      fetchImpl: directAnswerFetch(requests),
      outDir,
      stdout: (text) => printed.push(text)
    });
    expect(result.report).toMatchObject({
      schemaVersion: '1.0',
      run: {
        directAnswersVersion: directSet.version,
        model: 'deepseek-chat',
        answerChain: 'simplified',
        retrievalStrategy: 'rrf-rerank'
      },
      metrics: {
        off: {
          questions: 2,
          directHits: 0,
          generationCalls: 2,
          classificationCalls: 2,
          sameSource: 2
        },
        on: {
          questions: 2,
          directHits: 2,
          generationCalls: 0,
          classificationCalls: 0,
          frozenAnswers: 2,
          sameSource: 2
        }
      }
    });
    expect(requests).toHaveLength(4);
    expect(requests.every((request) => request.model === 'deepseek-chat')).toBe(true);
    expect(requests.some((request) => request.system.includes('意图分类器'))).toBe(true);
    expect(requests.some((request) => !request.system.includes('意图分类器'))).toBe(true);
    expect(readFileSync(join(outDir, 'aggregate.json'), 'utf8')).toContain('"off"');
    expect(readFileSync(join(outDir, 'aggregate.md'), 'utf8')).toContain('直答关闭');
    const output = printed.join('');
    expect(output).toContain('直答关闭');
    expect(output).not.toContain('退货期限是多久');
    expect(output).not.toContain(directSet.entries[0]!.answer);
    expect(output).not.toContain('fixture-only-key');

    const noArgs = await runProcess('pnpm', ['eval:direct-answer-compare'], {
      cwd: process.cwd(),
      shell: true,
      timeoutMs: 60_000
    });
    expect(noArgs.status).toBe(1);
    expect(`${noArgs.stdout}${noArgs.stderr}`).toContain('--max-calls=');
    expect(`${noArgs.stdout}${noArgs.stderr}`).not.toContain('fixture-only-key');
  }, 90_000);

  it('售后路由两侧保留实际处理路径、模型调用、组别、聚合输出与入口退出码', async () => {
    const env = {
      CHAT_MODE: 'deepseek',
      DEEPSEEK_API_KEY: 'fixture-only-key'
    };
    const maxCalls = 200;
    const baselineArgs = [`--max-calls=${maxCalls}`, '--confirm-budget'];
    const digest = externalPlanDigest(buildAfterSalesRoutingPlan(baselineArgs).plan);
    const args = [...baselineArgs, `--confirm-digest=${digest}`];
    const requests: RecordedRequest[] = [];
    const printed: string[] = [];
    const report = await runAfterSalesRouting(args, {
      env,
      fetchImpl: afterSalesFetch(requests),
      stdout: (text) => printed.push(text)
    });
    expect(report.dataset).toBe('after-sales-routing-v1');
    expect(report.model).toBe('deepseek-chat');
    expect(report.strategy).toBe('bm25');
    expect(report.baseline.rounds).toBe(14);
    expect(report.candidate.rounds).toBe(14);
    expect(report.rows.baseline).toHaveLength(14);
    expect(report.rows.candidate).toHaveLength(14);
    expect(report.baseline.misroutes).toBe(0);
    expect(report.candidate.misroutes).toBe(0);
    // 候选开启预分类后减少分类调用，但生成与路线仍实际执行，不退化为仅判标签。
    expect(report.baseline.classificationCalls).toBeGreaterThan(report.candidate.classificationCalls);
    expect(report.baseline.generationCalls).toBeGreaterThan(0);
    expect(report.candidate.generationCalls).toBeGreaterThan(0);
    expect(report.rows.candidate.some((row: { path: string }) => row.path === 'skip-classification'))
      .toBe(true);
    expect(report.rows.baseline.some((row: { path: string }) => row.path === 'standard')).toBe(true);
    expect(report.rows.baseline.some((row: { path: string }) => row.path === 'skip-classification'))
      .toBe(false);
    expect(requests.length).toBeGreaterThanOrEqual(
      report.baseline.classificationCalls + report.baseline.generationCalls
      + report.candidate.classificationCalls + report.candidate.generationCalls
    );
    expect(requests.some((request) => request.system.includes('意图分类器'))).toBe(true);
    expect(requests.some((request) => !request.system.includes('意图分类器'))).toBe(true);
    const output = printed.join('');
    expect(JSON.parse(output)).toMatchObject({
      dataset: 'after-sales-routing-v1',
      baseline: { rounds: 14, misroutes: 0 },
      candidate: { rounds: 14, misroutes: 0 }
    });
    expect(output).not.toContain('退货期限是多久');
    expect(output).not.toContain('人工客服');
    expect(output).not.toContain('fixture-only-key');

    const noArgs = await runProcess('pnpm', ['eval:after-sales-routing'], {
      cwd: process.cwd(),
      shell: true,
      timeoutMs: 60_000
    });
    expect(noArgs.status).toBe(1);
    expect(`${noArgs.stdout}${noArgs.stderr}`).toContain('--max-calls=');
    expect(`${noArgs.stdout}${noArgs.stderr}`).not.toContain('fixture-only-key');
  }, 120_000);
});
