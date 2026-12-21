import { describe, expect, it } from 'vitest';
import type { TraceRecord } from '../src/server/tracing';
import { createLangfuseExporter } from '../src/server/tracing/langfuse';

/**
 * 固定时间样例：根区间 [1000, 1100] 相对于 epoch 基准。
 *
 * 必须用真实 epoch 毫秒作基准——OpenTelemetry 对数值型 startTime 有歧义判定：
 * 小于 performance.timeOrigin/2 的值会被当成相对 performance.now() 并叠加 timeOrigin，
 * 直接用 1000 这类小整数会让断言落在错误的时间基准上。
 */
const BASE = Date.UTC(2026, 11, 3, 10, 0, 0);
const ROOT_START = BASE + 1000;
const ROOT_DURATION = 100;
const ROOT_END = ROOT_START + ROOT_DURATION;

/** OpenTelemetry 的 HrTime 是 [秒, 纳秒]，换算回 epoch 毫秒便于断言。 */
function hrTimeToMs(time: [number, number]): number {
  return time[0] * 1000 + time[1] / 1e6;
}

interface TimedSpan {
  name: string;
  startTime: [number, number];
  endTime?: [number, number];
  spanContext: () => { traceId: string };
}

function capture() {
  const spans: TimedSpan[] = [];
  const exporter = {
    export(items: TimedSpan[], done: (result: { code: number }) => void) {
      spans.push(...items);
      done({ code: 0 });
    },
    shutdown: async () => {},
    forceFlush: async () => {}
  };
  const langfuse = createLangfuseExporter({
    publicKey: 'pk-lf-test',
    secretKey: 'sk-lf-test',
    baseUrl: 'http://127.0.0.1:9',
    exporter: exporter as never
  });
  return { spans, langfuse };
}

describe('refine-support-tracing 1.1：导出阶段落入根区间', () => {
  it('早于根且晚于根、以及完全越界的阶段都落回根区间，Trace ID 保持一致', async () => {
    const { spans, langfuse } = capture();
    const traceId = 'b'.repeat(32);
    langfuse.sink.record({
      traceId,
      route: 'chat',
      startedAt: ROOT_START,
      durationMs: ROOT_DURATION,
      attributes: { httpStatus: 200 },
      spans: [
        // 反推起点 ROOT_START - 50（早于根）、结束 ROOT_END + 50（晚于根）。
        { name: 'retrieval.candidates', endedAt: ROOT_END + 50, durationMs: 200, attributes: {} },
        // 完全越界在根之后：起点 ROOT_END + 150、结束 ROOT_END + 200。
        { name: 'evidence.decision', endedAt: ROOT_END + 200, durationMs: 50, attributes: {} },
        // 完全越界在根之前：起点 ROOT_START - 150、结束 ROOT_START - 100。
        { name: 'generation.answer', endedAt: ROOT_START - 100, durationMs: 50, attributes: {} }
      ]
    });
    await langfuse.shutdown();

    const root = spans.find((item) => item.name === 'shopcare.request')!;
    expect(hrTimeToMs(root.startTime)).toBeCloseTo(ROOT_START, 0);
    expect(hrTimeToMs(root.endTime!)).toBeCloseTo(ROOT_END, 0);

    for (const name of [
      'shopcare.retrieval.candidates',
      'shopcare.evidence.decision',
      'shopcare.generation.answer'
    ]) {
      const child = spans.find((item) => item.name === name)!;
      const start = hrTimeToMs(child.startTime);
      const end = hrTimeToMs(child.endTime!);
      expect(start).toBeGreaterThanOrEqual(ROOT_START - 0.001);
      expect(end).toBeLessThanOrEqual(ROOT_END + 0.001);
      expect(end).toBeGreaterThanOrEqual(start - 0.001);
      expect(child.spanContext().traceId).toBe(traceId);
    }

    // 早于根且晚于根的阶段被夹到整个根区间。
    const retrieval = spans.find((item) => item.name === 'shopcare.retrieval.candidates')!;
    expect(hrTimeToMs(retrieval.startTime)).toBeCloseTo(ROOT_START, 0);
    expect(hrTimeToMs(retrieval.endTime!)).toBeCloseTo(ROOT_END, 0);
  });

  it('原时间已在根区间内的并行阶段保留起止与重叠关系', async () => {
    const { spans, langfuse } = capture();
    langfuse.sink.record({
      traceId: 'c'.repeat(32),
      route: 'chat',
      startedAt: ROOT_START,
      durationMs: ROOT_DURATION,
      attributes: {},
      spans: [
        // [ROOT_START + 10, ROOT_START + 50]
        { name: 'retrieval.candidates', endedAt: ROOT_START + 50, durationMs: 40, attributes: {} },
        // [ROOT_START + 20, ROOT_START + 60]，与上一阶段并行重叠。
        { name: 'retrieval.rerank', endedAt: ROOT_START + 60, durationMs: 40, attributes: {} }
      ]
    });
    await langfuse.shutdown();

    const a = spans.find((item) => item.name === 'shopcare.retrieval.candidates')!;
    const b = spans.find((item) => item.name === 'shopcare.retrieval.rerank')!;
    expect(hrTimeToMs(a.startTime)).toBeCloseTo(ROOT_START + 10, 0);
    expect(hrTimeToMs(a.endTime!)).toBeCloseTo(ROOT_START + 50, 0);
    expect(hrTimeToMs(b.startTime)).toBeCloseTo(ROOT_START + 20, 0);
    expect(hrTimeToMs(b.endTime!)).toBeCloseTo(ROOT_START + 60, 0);
    // 重叠关系保留。
    expect(hrTimeToMs(a.startTime)).toBeLessThan(hrTimeToMs(b.endTime!));
    expect(hrTimeToMs(b.startTime)).toBeLessThan(hrTimeToMs(a.endTime!));
  });

  it('异常时钟样本不会产生 NaN 或逆序时间线', async () => {
    const { spans, langfuse } = capture();
    langfuse.sink.record({
      traceId: 'e'.repeat(32),
      route: 'chat',
      startedAt: ROOT_START,
      durationMs: ROOT_DURATION,
      attributes: {},
      spans: [
        { name: 'retrieval.candidates', endedAt: Number.NaN, durationMs: Number.NaN, attributes: {} }
      ]
    });
    await langfuse.shutdown();

    const child = spans.find((item) => item.name === 'shopcare.retrieval.candidates')!;
    const start = hrTimeToMs(child.startTime);
    const end = hrTimeToMs(child.endTime!);
    expect(Number.isFinite(start)).toBe(true);
    expect(Number.isFinite(end)).toBe(true);
    expect(start).toBeGreaterThanOrEqual(ROOT_START - 0.001);
    expect(end).toBeLessThanOrEqual(ROOT_END + 0.001);
    expect(end).toBeGreaterThanOrEqual(start - 0.001);
  });

  it('导出修正不改写本地记录的耗时与父子口径', async () => {
    const { langfuse } = capture();
    const record: TraceRecord = {
      traceId: 'd'.repeat(32),
      route: 'chat',
      startedAt: ROOT_START,
      durationMs: ROOT_DURATION,
      attributes: {},
      spans: [
        { name: 'retrieval.candidates', endedAt: ROOT_END + 50, durationMs: 200, attributes: {} }
      ]
    };
    const before = JSON.stringify(record.spans);
    langfuse.sink.record(record);
    await langfuse.shutdown();
    expect(JSON.stringify(record.spans)).toBe(before);
  });
});
