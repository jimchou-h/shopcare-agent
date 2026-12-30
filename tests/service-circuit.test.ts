import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createServiceCircuits,
  ServiceCircuitOpenError,
  type ServiceCircuitOperation,
  type ServiceCircuitSettlement
} from '../src/server/service-circuit.js';

type Registry = ReturnType<typeof createServiceCircuits>;

function pending() {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => { resolve = complete; });
  return { promise, resolve };
}

describe('服务熔断执行契约', () => {
  let elapsed: number;
  let registry: Registry;
  let anotherInstance: Registry;
  let outbound: number;

  beforeEach(() => {
    vi.useFakeTimers();
    elapsed = 0;
    outbound = 0;
    registry = createServiceCircuits({ now: () => elapsed });
    anotherInstance = createServiceCircuits({ now: () => elapsed });
  });

  afterEach(() => {
    registry.close();
    anotherInstance.close();
    vi.useRealTimers();
  });

  async function advance(ms: number) {
    elapsed += ms;
    await vi.advanceTimersByTimeAsync(ms);
  }

  function send(
    settlement: ServiceCircuitSettlement,
    options: {
      target?: Registry;
      operation?: ServiceCircuitOperation;
      held?: Promise<unknown>;
      dispatched?: boolean;
      body?: string;
    } = {}
  ): Promise<string> {
    return (options.target ?? registry).execute(options.operation ?? 'query_embed', async (attempt) => {
      const count = options.dispatched === false ? 0 : 1;
      outbound += count;
      await options.held;
      attempt.settle(settlement, count);
      return options.body ?? settlement;
    });
  }

  it('AC1 连续三次在完成时生效，取消中立，其他操作和实例可独立执行', async () => {
    await send('failure');
    await advance(1_000);
    await send('failure');
    await advance(500);
    await send('neutral', { dispatched: false });
    await advance(500);
    await send('failure');
    await advance(1_000);
    await expect(send('success')).rejects.toBeInstanceOf(ServiceCircuitOpenError);
    expect(outbound).toBe(3);
    await expect(send('success', { operation: 'generation' })).resolves.toBe('success');
    await expect(send('success', { target: anotherInstance })).resolves.toBe('success');
    expect(outbound).toBe(5);
  });

  it('AC1 忽略窗口左端点、清除成功前的失败且不受墙钟修正影响', async () => {
    await send('failure');
    await advance(1_000);
    await send('failure');
    vi.setSystemTime(new Date(1999, 0, 1));
    await advance(29_000);
    await send('failure');
    await send('success');
    await send('failure');
    for (let i = 0; i < 4; i += 1) {
      await send('neutral', { dispatched: false });
      await send('auth_rejected');
    }
    await send('failure');
    await expect(send('success')).resolves.toBe('success');
  });

  it('AC2 九笔请求立即完成，旧代结果不改变探测与后继冷却，取消后释放许可', async () => {
    const early = pending();
    const late = pending();
    const oldSuccess = send('success', { held: early.promise });
    const oldFailure = send('failure', { held: late.promise });
    for (const seconds of [0, 1, 1]) {
      await advance(seconds * 1_000);
      await send('failure');
    }
    await advance(29_999);
    await expect(send('success')).rejects.toBeInstanceOf(ServiceCircuitOpenError);
    vi.setSystemTime(new Date(2000, 0, 1));
    await advance(1);
    expect(outbound).toBe(5);

    const held = pending();
    const probe = send('failure', { held: held.promise });
    const others = Array.from({ length: 9 }, () =>
      expect(send('success')).rejects.toBeInstanceOf(ServiceCircuitOpenError));
    early.resolve();
    await oldSuccess;
    await Promise.all(others);
    expect(outbound).toBe(6);
    await advance(1_000);
    held.resolve();
    await probe;

    await advance(10_000);
    late.resolve();
    await oldFailure;
    await advance(19_999);
    await expect(send('success')).rejects.toBeInstanceOf(ServiceCircuitOpenError);
    await advance(1);
    await send('neutral');
    const recovered = pending();
    const winner = send('success', { held: recovered.promise });
    await expect(send('success')).rejects.toBeInstanceOf(ServiceCircuitOpenError);
    expect(outbound).toBe(8);
    recovered.resolve();
    await winner;
    await expect(send('success')).resolves.toBe('success');
    expect(outbound).toBe(9);
  });

  it('AC2b 合法业务否定可以恢复，拒绝错误委托释放探测名额', async () => {
    for (let i = 0; i < 3; i += 1) await send('failure', { operation: 'order_item_eligibility' });
    await advance(30_000);
    await send('auth_rejected', { operation: 'order_item_eligibility' });
    const held = pending();
    const accepted = send('success', {
      operation: 'order_item_eligibility', held: held.promise, body: 'blocked'
    });
    await expect(send('success', { operation: 'order_item_eligibility' }))
      .rejects.toBeInstanceOf(ServiceCircuitOpenError);
    held.resolve();
    await expect(accepted).resolves.toBe('blocked');
    await expect(send('success', { operation: 'order_item_eligibility' })).resolves.toBe('success');
    expect(outbound).toBe(6);
  });

  it('探测超时和迟到回包只结算一次，计时器随实例关闭清理', async () => {
    const initialTimers = vi.getTimerCount();
    for (let i = 0; i < 3; i += 1) await send('failure');
    await advance(30_000);
    const late = pending();
    const probe = registry.execute('query_embed', async (attempt) => {
      const lateSuccess = late.promise.then(() => attempt.settle('success', 1));
      const timeout = new Promise<void>((resolve) => setTimeout(resolve, 10));
      const first = await Promise.race([lateSuccess.then(() => 'success' as const), timeout.then(() => 'failure' as const)]);
      attempt.settle(first, 1);
      return first;
    });
    await advance(10);
    await expect(probe).resolves.toBe('failure');
    late.resolve();
    await advance(100);
    await expect(send('success')).rejects.toBeInstanceOf(ServiceCircuitOpenError);
    expect(vi.getTimerCount()).toBeGreaterThan(initialTimers);
    registry.close();
    expect(vi.getTimerCount()).toBe(initialTimers);
    await expect(send('success', { target: anotherInstance })).resolves.toBe('success');
  });

  it('存储观察失败不会吞掉业务结果，也不会占住下一个探测名额', async () => {
    const target = createServiceCircuits({ now: () => elapsed, onEvent: () => { throw new Error('sink unavailable'); } });
    try {
      for (let i = 0; i < 3; i += 1) await send('failure', { target });
      await expect(send('success', { target })).rejects.toBeInstanceOf(ServiceCircuitOpenError);
      await advance(30_000);
      await expect(send('neutral', { target })).resolves.toBe('neutral');
      await expect(send('success', { target })).resolves.toBe('success');
      await expect(send('success', { target })).resolves.toBe('success');
    } finally {
      target.close();
    }
  });
});
