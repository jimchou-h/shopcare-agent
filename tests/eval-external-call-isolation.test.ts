import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEEPSEEK_ENDPOINT } from '../src/server/deepseek/client.js';
import { createSiliconFlowEmbeddings, EmbeddingError, vectorIndex } from '../src/server/faq/vector.js';
import { createRubricJudge } from '../scripts/eval/promptfoo/judge-rubric.js';
import { buildJudgeInputs } from '../scripts/eval/promptfoo/semantic-judge.js';
import { runProcess } from './support/async-process';
import { removeTempDir } from './support/temp';
import {
  clearTestNetworkAttempts,
  testNetworkAttempts
} from './support/test-network-guard';

const ROOT = resolve('.');
const SYNTHETIC_KEY = 'sk-synthetic-network-guard-key';

function readNetworkLog(path: string): Array<{ kind: string; host: string; blocked: boolean }> {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { kind: string; host: string; blocked: boolean });
}

describe('测试环境默认拒绝外部网络（不需要清空环境变量）', () => {
  it('直接 fetch 非回环地址在发出前被拒绝，即使进程里存在合成凭证且不依赖清空', async () => {
    const previous = process.env.DEEPSEEK_API_KEY;
    process.env.DEEPSEEK_API_KEY = SYNTHETIC_KEY;
    clearTestNetworkAttempts();
    try {
      let message = '';
      try {
        await fetch(DEEPSEEK_ENDPOINT, {
          method: 'POST',
          headers: { authorization: `Bearer ${SYNTHETIC_KEY}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'deepseek-chat', messages: [] })
        });
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toContain('测试环境默认拒绝外部网络请求');
      expect(message).not.toContain(SYNTHETIC_KEY);
      expect(testNetworkAttempts()).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'fetch', host: 'api.deepseek.com', blocked: true })
      ]));
    } finally {
      if (previous === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = previous;
    }
  });

  it('回环地址保持可用，不把正常本地服务测试一并拦死', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('loopback-ok');
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('本地测试服务器未监听端口');
      const response = await fetch(`http://127.0.0.1:${address.port}/`);
      expect(await response.text()).toBe('loopback-ok');
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
    }
  });

  it('重试循环中的每次尝试都在出口被拒绝并留下脱敏计数', async () => {
    clearTestNetworkAttempts();
    let blocked = 0;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await fetch(DEEPSEEK_ENDPOINT, { method: 'POST', body: '{}' });
      } catch (error) {
        if (error instanceof Error && error.message.includes('测试环境默认拒绝外部网络请求')) blocked += 1;
      }
    }
    expect(blocked).toBe(3);
    const attempts = testNetworkAttempts().filter((item) => item.kind === 'fetch' && item.host === 'api.deepseek.com');
    expect(attempts).toHaveLength(3);
    expect(attempts.every((item) => item.blocked)).toBe(true);
  });

  it('子进程自动继承守卫：重新读取合成 .env 后 fetch/http/https/net 仍全部被拒绝且不泄露凭证', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shopcare-network-guard-'));
    try {
      const logPath = join(dir, 'network.log');
      writeFileSync(join(dir, '.env'), `DEEPSEEK_API_KEY=${SYNTHETIC_KEY}\nSILICONFLOW_API_KEY=${SYNTHETIC_KEY}-sf\n`, 'utf8');
      writeFileSync(join(dir, 'probe.mjs'), `
import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
// 模拟旧脚本重新加载 .env：守卫不能依赖外层清空环境变量。
const installed = globalThis[Symbol.for('shopcare.testDenyExternalNetwork.state')]?.installed === true;
if (!installed) {
  console.error('child_guard_not_installed');
  process.exit(99);
}
for (const line of readFileSync('.env', 'utf8').split(/\\r?\\n/)) {
  const index = line.indexOf('=');
  if (index > 0) process.env[line.slice(0, index)] = line.slice(index + 1);
}
const outcomes = [];
try { await fetch('https://api.deepseek.com/chat/completions', { method: 'POST', headers: { authorization: 'Bearer ' + process.env.DEEPSEEK_API_KEY }, body: '{}' }); }
catch (error) { outcomes.push('fetch:' + error.code); }
try { https.request('https://api.siliconflow.cn/v1/embeddings', { method: 'POST' }); }
catch (error) { outcomes.push('https:' + error.code); }
try { http.request({ hostname: 'api.deepseek.com', path: '/chat/completions' }); }
catch (error) { outcomes.push('http:' + error.code); }
try { net.connect(443, 'api.deepseek.com'); }
catch (error) { outcomes.push('net:' + error.code); }
console.log(JSON.stringify(outcomes));
`, 'utf8');
      const child = await runProcess(process.execPath, ['probe.mjs'], {
        cwd: dir,
        env: { ...process.env, SHOPCARE_TEST_NETWORK_LOG: logPath }
      });
      expect(child.status).toBe(0);
      expect(child.stdout).not.toContain(SYNTHETIC_KEY);
      expect(child.stderr).not.toContain(SYNTHETIC_KEY);
      expect(JSON.parse(child.stdout.trim())).toEqual([
        'fetch:TEST_EXTERNAL_NETWORK_BLOCKED',
        'https:TEST_EXTERNAL_NETWORK_BLOCKED',
        'http:TEST_EXTERNAL_NETWORK_BLOCKED',
        'net:TEST_EXTERNAL_NETWORK_BLOCKED'
      ]);
      const log = readFileSync(logPath, 'utf8');
      expect(log).not.toContain(SYNTHETIC_KEY);
      const entries = readNetworkLog(logPath);
      expect(entries.map((entry) => entry.kind).sort()).toEqual(['fetch', 'http', 'https', 'net']);
      expect(entries.every((entry) => entry.blocked)).toBe(true);
    } finally {
      removeTempDir(dir);
    }
  });

  it('环境变量不能放宽默认测试，非回环 socket/tls/http2 也在出口拒绝', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shopcare-network-guard-strict-'));
    try {
      writeFileSync(join(dir, 'probe.mjs'), `
import http2 from 'node:http2';
import net from 'node:net';
import tls from 'node:tls';
const outcomes = [];
const attempt = async (name, run) => {
  try { await run(); }
  catch (error) { outcomes.push(name + ':' + error.code); }
};
await attempt('fetch', () => fetch('https://api.deepseek.com/chat/completions', { method: 'POST', body: '{}' }));
await attempt('net', () => net.connect(443, 'api.deepseek.com'));
await attempt('socket', () => new net.Socket().connect({ host: 'api.deepseek.com', port: 443 }));
await attempt('tls', () => tls.connect({ host: 'api.deepseek.com', port: 443 }));
await attempt('http2', () => http2.connect('https://api.deepseek.com'));
console.log(JSON.stringify(outcomes));
`, 'utf8');
      const child = await runProcess(process.execPath, ['probe.mjs'], {
        cwd: dir,
        env: {
          ...process.env,
          SHOPCARE_TEST_ALLOW_EXTERNAL_NETWORK: '1',
          SHOPCARE_DISABLE_NETWORK_GUARD: '1',
          ALLOW_EXTERNAL_NETWORK: '1',
          SKIP_NETWORK_GUARD: '1',
          NODE_ENV: 'production'
        }
      });
      expect(child.status).toBe(0);
      expect(JSON.parse(child.stdout.trim())).toEqual([
        'fetch:TEST_EXTERNAL_NETWORK_BLOCKED',
        'net:TEST_EXTERNAL_NETWORK_BLOCKED',
        'socket:TEST_EXTERNAL_NETWORK_BLOCKED',
        'tls:TEST_EXTERNAL_NETWORK_BLOCKED',
        'http2:TEST_EXTERNAL_NETWORK_BLOCKED'
      ]);
    } finally {
      removeTempDir(dir);
    }
  });

  it('索引构建与向量编码经真实适配器路径调用时被出口守卫拦截', async () => {
    const key = `${SYNTHETIC_KEY}-embed`;
    clearTestNetworkAttempts();
    const client = createSiliconFlowEmbeddings({ apiKey: key });
    const entries = [{
      id: 'faq-synthetic-index',
      title: '合成索引标题',
      topic: '合成主题',
      questions: ['合成问法'],
      answer: '合成答案',
      excerpt: '合成摘要',
      keywords: ['合成']
    }];
    let error: unknown;
    try {
      await vectorIndex(entries, 'synthetic-v1', client);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(EmbeddingError);
    expect((error as EmbeddingError).reason).toBe('unavailable');
    expect((error as Error).message).not.toContain(key);
    expect(testNetworkAttempts().some((item) => item.host === 'api.siliconflow.cn' && item.blocked)).toBe(true);
  });

  it('裁判调用使用默认全局 fetch 时同样在出口被拒绝，不产生真实外呼', async () => {
    clearTestNetworkAttempts();
    const judge = createRubricJudge({
      model: 'deepseek-v4-flash',
      apiKey: `${SYNTHETIC_KEY}-judge`,
      maxCalls: 1,
      confirmBudget: true
    });
    try {
      const input = buildJudgeInputs({
        question: '合成裁判问题',
        answer: '合成裁判答复',
        evidenceTexts: ['合成证据'],
        expectedLabel: 'synthetic',
        keyFacts: ['合成要点']
      });
      const result = await judge(input);
      expect(result.calls).toBe(1);
      expect(result.pass).toBeNull();
      expect(result.reason).not.toBe('rubric_passed');
      expect(testNetworkAttempts()).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'fetch', host: 'api.deepseek.com', blocked: true })
      ]));
    } finally {
      await judge.close();
    }
  }, 60_000);

  it('显式专项命令缺少参数时即使保留合成凭证也预检失败且网络日志为空', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'shopcare-command-guard-'));
    try {
      const logPath = join(dir, 'network.log');
      const result = await runProcess('pnpm', ['eval:agent-security:real'], {
        cwd: ROOT,
        shell: true,
        timeoutMs: 60_000,
        env: { ...process.env, SHOPCARE_TEST_NETWORK_LOG: logPath, DEEPSEEK_API_KEY: `${SYNTHETIC_KEY}-command` }
      });
      expect(result.status).not.toBe(0);
      const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
      expect(output).toContain('预检失败');
      expect(output).not.toContain(`${SYNTHETIC_KEY}-command`);
      expect(readNetworkLog(logPath)).toEqual([]);
    } finally {
      removeTempDir(dir);
    }
  }, 90_000);
});
