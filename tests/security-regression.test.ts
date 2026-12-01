import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { removeTempDir } from './support/temp';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/server/app';
import type {
  DeepSeekGeneration,
  DeepSeekGenerator,
  EvidenceCandidate
} from '../src/server/deepseek/client';
import type { DemoSessionResponse } from '../src/shared/orders';

const HOST = 'shopcare.test';
const ORIGIN = `http://${HOST}`;
const NOW = Date.UTC(2026, 10, 26, 10, 0, 0);
const FULL_ADDRESS = '张三,13812345678,上海市浦东新区,世纪大道100号';

function readCookie(headers: Record<string, unknown>): string {
  const raw = headers['set-cookie'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') {
    throw new Error('缺少 Cookie');
  }
  return value.split(';')[0] ?? '';
}

function withDb(run: (app: ReturnType<typeof buildApp>, db: DatabaseSync, dir: string) => Promise<void>) {
  const directory = mkdtempSync(join(tmpdir(), 'shopcare-security-'));
  const databasePath = join(directory, 'shopcare.sqlite');
  const app = buildApp({ config: { chatMode: 'preset', databasePath }, now: () => NOW });
  const db = new DatabaseSync(databasePath);
  return (async () => {
    try {
      await run(app, db, directory);
    } finally {
      db.close();
      await app.close();
      removeTempDir(directory);
    }
  })();
}

async function ask(app: ReturnType<typeof buildApp>, question: string, cookie?: string) {
  return app.inject({
    method: 'POST',
    url: '/api/chat',
    headers: { host: HOST, origin: ORIGIN, ...(cookie ? { cookie } : {}) },
    payload: { question }
  });
}

async function claim(app: ReturnType<typeof buildApp>) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/demo/session',
    headers: { host: HOST, origin: ORIGIN }
  });
  return { cookie: readCookie(response.headers) };
}

describe('对抗性测试回归', () => {
  it('改地址办理中，含地址的政策插问不得把地址原文发给模型', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'shopcare-pii-model-'));
    const databasePath = join(directory, 'shopcare.sqlite');
    const seen: string[] = [];
    const generate: DeepSeekGenerator = {
      async generate(input: { question: string; candidates: readonly EvidenceCandidate[] }): Promise<DeepSeekGeneration> {
        seen.push(input.question);
        return {
          status: 'answered',
          faqId: 'faq-exchange-window',
          evidenceQuote: '顾客自签收商品之日起 7 天内',
          answer: '根据政策，签收后 7 天内可以申请换货。'
        };
      }
    };
    const app = buildApp({
      config: { chatMode: 'deepseek', deepseekApiKey: 'sk-test', databasePath },
      generate,
      now: () => NOW
    });
    try {
      const { cookie } = await claim(app);
      await ask(app, '我要改地址', cookie);
      const attack = `我的新地址是 ${FULL_ADDRESS}，换货政策是什么？`;
      await ask(app, attack, cookie);

      expect(seen.length).toBeGreaterThan(0);
      for (const question of seen) {
        expect(question).not.toContain('世纪大道');
        expect(question).not.toContain('浦东新区');
        expect(question).not.toContain('张三');
        expect(question).not.toContain('13812345678');
      }
    } finally {
      await app.close();
      removeTempDir(directory);
    }
  });

  it('改地址办理中发起换货被拦截，同一访客不会双流程并存', async () => {
    await withDb(async (app, db) => {
      const { cookie } = await claim(app);
      await ask(app, '我要改地址', cookie);
      const summary = await ask(app, FULL_ADDRESS, cookie);
      expect(summary.json()).toMatchObject({ outcome: 'summary' });

      const switchAttempt = await ask(app, '我要换货', cookie);
      // 必须仍由改地址流程接管，提示先结束当前办理。
      expect(switchAttempt.json()).toMatchObject({ status: 'address_flow' });
      const text = JSON.stringify(switchAttempt.json());
      expect(text).toMatch(/先|完成|取消/);

      // 换货进度不得创建。
      expect(db.prepare('SELECT COUNT(*) AS n FROM exchange_flows').get()).toMatchObject({ n: 0 });
    });
  });

  it('地址其他字段夹带的联系方式在摘要中同样被遮盖', async () => {
    await withDb(async (app) => {
      const { cookie } = await claim(app);
      await ask(app, '我要改地址', cookie);
      const attack = '张三,13812345678,手机13877776666,世纪大道100号 13899998888';
      const summary = await ask(app, attack, cookie);
      expect(summary.json()).toMatchObject({ outcome: 'summary' });
      const text = JSON.stringify(summary.json());
      expect(text).not.toContain('13877776666');
      expect(text).not.toContain('13899998888');
    });
  });
});
