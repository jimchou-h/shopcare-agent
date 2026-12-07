import { describe, expect, it } from 'vitest';
import {
  decodeStreamEvents,
  formatDuration,
  mergeTurnProcess,
  type TurnProcess
} from '../src/web/chat/stream-decoder';

const traceId = 'a'.repeat(32);

function eventLine(event: unknown): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

describe('SSE 事件解码', () => {
  it('解析合法事件并丢弃不合契约的事件', () => {
    const chunk =
      eventLine({
        type: 'stage',
        sequence: 0,
        stage: 'chat.guardrail',
        status: 'completed',
        traceId,
        durationMs: 1.2,
        attributes: { decision: 'allow' }
      }) +
      eventLine({ type: 'unknown', hello: 'world' });
    const events = decodeStreamEvents(chunk);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'stage', stage: 'chat.guardrail', durationMs: 1.2 });
  });

  it('迟到事件按序号去重，不覆盖已完成阶段', () => {
    const first = decodeStreamEvents(
      eventLine({
        type: 'stage',
        sequence: 0,
        stage: 'retrieval.candidates',
        status: 'completed',
        traceId,
        durationMs: 5,
        attributes: {}
      })
    );
    let process: TurnProcess | undefined;
    process = mergeTurnProcess(process, first, traceId);
    process = mergeTurnProcess(process, first, traceId);
    expect(process.stages).toHaveLength(1);
    expect(process.stages[0]?.durationMs).toBe(5);
    expect(process.stages[0]?.label).toBe('政策召回');
  });

  it('running 先到、completed 后到时更新同一阶段', () => {
    const running = decodeStreamEvents(
      eventLine({
        type: 'stage',
        sequence: 1,
        stage: 'generation.answer',
        status: 'running',
        traceId,
        attributes: {}
      })
    );
    const completed = decodeStreamEvents(
      eventLine({
        type: 'stage',
        sequence: 1,
        stage: 'generation.answer',
        status: 'completed',
        traceId,
        durationMs: 42,
        attributes: { mode: 'generated' }
      })
    );
    let process: TurnProcess | undefined;
    process = mergeTurnProcess(process, running, traceId);
    expect(process.stages[0]?.status).toBe('running');
    process = mergeTurnProcess(process, completed, traceId);
    expect(process.stages).toHaveLength(1);
    expect(process.stages[0]).toMatchObject({ status: 'completed', durationMs: 42 });
  });

  it('回退标记进入时间线', () => {
    const events = decodeStreamEvents(
      eventLine({
        type: 'stage',
        sequence: 3,
        stage: 'generation.answer',
        status: 'failed',
        traceId,
        durationMs: 9,
        attributes: { fallback: true }
      })
    );
    const process = mergeTurnProcess(undefined, events, traceId);
    expect(process.stages[0]).toMatchObject({ status: 'failed', fallback: true });
  });

  it('无耗时时不显示猜测值', () => {
    expect(formatDuration(undefined)).toBe('');
    expect(formatDuration(12.6)).toBe('13 ms');
    expect(formatDuration(1500)).toBe('1.50 s');
  });
});
