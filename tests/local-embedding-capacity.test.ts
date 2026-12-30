import { describe, expect, it } from 'vitest';

// 实测脚本由 Node 直接运行。测试从同一入口加载 JS 实现。
const scriptUrl = new URL('../scripts/verify-local-embedding-deployment.mjs', import.meta.url).href;
const { capacityResult } = (await import(/* @vite-ignore */ scriptUrl)) as {
  capacityResult: (
    samples: unknown[],
    traces: unknown[],
    count: number,
    source: 'snapshot'
  ) => { passed: boolean };
};

const traceId = 'a'.repeat(32);
const sample = { status: 200, answered: true, source: 'faq-exchange-window', traceId, ms: 20 };
const trace = {
  traceId,
  attributes: { indexSource: 'snapshot', localDocumentEncodeCalls: 0, localQueryEncodeCalls: 1 },
  spans: [{ name: 'retrieval.candidates', attributes: { actualRoute: 'vector', degraded: false } }]
};

describe('本地容量逐请求核证', () => {
  it('完整轨迹可复算有效分母与最近秩 P95', () => {
    expect(capacityResult([sample], [trace], 1, 'snapshot')).toMatchObject({
      passed: true,
      valid: 1,
      planned: 1,
      missing: 0,
      p50: 20,
      p95: 20
    });
  });

  it.each([
    ['缓存绕行', [sample], [{ ...trace, attributes: { indexSource: 'unused' }, spans: [] }], 1],
    ['限流', [{ ...sample, status: 429 }], [trace], 1],
    ['轨迹缺行', [sample], [], 1],
    ['观测计数缺失', [sample], [{ ...trace, attributes: { indexSource: 'snapshot' } }], 1],
    ['请求缺行', [sample], [trace], 2],
    ['请求 ID 重复', [sample, sample], [trace], 2],
    ['导出 ID 重复', [sample], [trace, trace], 1],
    ['请求超限', [{ ...sample, ms: 30_001 }], [trace], 1],
    [
      '运行降级',
      [sample],
      [
        {
          ...trace,
          spans: [
            {
              ...trace.spans[0],
              attributes: { actualRoute: 'vector-fallback-bm25', degraded: true }
            }
          ]
        }
      ],
      1
    ]
  ])('%s 时不能通过', (_label, samples, traces, count) => {
    expect(capacityResult(samples, traces, count, 'snapshot').passed).toBe(false);
  });
});
