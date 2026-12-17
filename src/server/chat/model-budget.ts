import { AsyncLocalStorage } from 'node:async_hooks';
import type { DatabaseSync } from 'node:sqlite';
import { markBudgetDenied } from '../tracing/timing.js';

export interface ModelBudgetLimits {
  maxConcurrent: number;
  dailyCalls: number;
}

export const DEFAULT_MODEL_BUDGET: Readonly<ModelBudgetLimits> = { maxConcurrent: 4, dailyCalls: 300 };

interface PaidRound {
  acquired: boolean;
  denied: boolean;
}

/** 在实际供应商请求处扣减次数，并将并发占用绑定到完整问答轮。 */
export function createModelBudget(db: DatabaseSync, limits: ModelBudgetLimits, now = Date.now) {
  const rounds = new AsyncLocalStorage<PaidRound>();
  let active = 0;
  const consume = db.prepare(`
    INSERT INTO model_daily_usage (day, calls) VALUES (?, 1)
    ON CONFLICT(day) DO UPDATE SET calls = calls + 1 WHERE calls < ?
    RETURNING calls
  `);

  return {
    run<T>(task: () => Promise<T>): Promise<T> {
      const round = { acquired: false, denied: false };
      return rounds.run(round, async () => {
        try {
          return await task();
        } finally {
          if (round.acquired) active -= 1;
        }
      });
    },

    denied(): boolean {
      return rounds.getStore()?.denied === true;
    },

    wrapFetch(upstream: typeof fetch): typeof fetch {
      return async (input, init) => {
        const round = rounds.getStore();
        if (!round) return upstream(input, init);
        const day = new Date(now()).toISOString().slice(0, 10);
        if (round.denied || (!round.acquired && active >= limits.maxConcurrent) ||
            !consume.get(day, limits.dailyCalls)) {
          round.denied = true;
          // 预算拦截不是一次真实外呼：只打请求级标记供追踪把这次尝试记为
          // budget_rejected，不计响应头/完整耗时，也不算进"已发出的调用"。
          markBudgetDenied();
          throw new Error('model_budget_exhausted');
        }
        if (!round.acquired) {
          round.acquired = true;
          active += 1;
        }
        return upstream(input, init);
      };
    }
  };
}

export type ModelBudget = ReturnType<typeof createModelBudget>;
