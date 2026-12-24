import { z } from 'zod';
import type { ApiProvider, ProviderResponse } from 'promptfoo';
import {
  createMultiEvaluationRuntime,
  type MultiDataset,
  type MultiEvaluationRuntime
} from '../multi-policy.js';
import type { MultiPolicyPlan } from './multi-policy-fixtures.js';

const providerVarsSchema = z.object({ planKey: z.string().min(1) }).strict();

export interface MultiPolicyProviderOptions {
  dataset: MultiDataset;
  plans: readonly MultiPolicyPlan[];
}

export interface MultiPolicyProvider extends ApiProvider {
  callCounts: () => ReadonlyMap<string, number>;
  /** 释放底层本地应用与内存数据库句柄；重复调用安全。 */
  close: () => Promise<void>;
}

/**
 * multi-policy Provider：一次调用只执行一个计划键，返回旧执行器的脱敏观测 JSON。
 *
 * 复用 createMultiEvaluationRuntime 的同一份分类/生成替身与单问基线；
 * 判定不在 Provider 内进行，由原生断言消费观测并写入 metadata.shopcare。
 * 运行时持有逐次切换的 currentCase/currentSingle，因此并发调用会被拒绝而不是串场景。
 */
export function createMultiPolicyProvider(options: MultiPolicyProviderOptions): MultiPolicyProvider {
  const planByKey = new Map(options.plans.map((plan) => [plan.key, plan]));
  const casesById = new Map(options.dataset.cases.map((testCase) => [testCase.id, testCase]));
  const controlsById = new Map((options.dataset.singleControls ?? []).map((control) => [control.id, control]));
  const calls = new Map<string, number>();
  let runtime: MultiEvaluationRuntime | undefined;
  let inFlight = false;

  const provider: MultiPolicyProvider = {
    id: () => 'shopcare-multi-policy-harness',
    async callApi(_prompt: string, context): Promise<ProviderResponse> {
      const parsed = providerVarsSchema.safeParse(context?.vars ?? {});
      if (!parsed.success) return { output: 'ERROR:invalid_structure' };
      const key = parsed.data.planKey;
      const plan = planByKey.get(key);
      if (!plan) return { output: 'ERROR:unknown_scenario' };
      calls.set(key, (calls.get(key) ?? 0) + 1);
      if (inFlight) return { output: 'ERROR:concurrent_execution' };
      inFlight = true;
      try {
        runtime ??= createMultiEvaluationRuntime();
        if (plan.arm === 'multi') {
          const testCase = casesById.get(plan.caseId ?? '');
          if (!testCase) return { output: 'ERROR:unknown_scenario' };
          const { round, plan: observation } = await runtime.runCase(testCase);
          return {
            output: JSON.stringify({
              schemaVersion: 1,
              planKey: key,
              arm: 'multi',
              caseId: testCase.id,
              round,
              plan: observation
            })
          };
        }
        if (plan.arm === 'baseline') {
          const testCase = casesById.get(plan.caseId ?? '');
          if (!testCase || plan.itemIndex === undefined) return { output: 'ERROR:unknown_scenario' };
          const baseline = await runtime.runBaseline(testCase, plan.itemIndex);
          return {
            output: JSON.stringify({
              schemaVersion: 1,
              planKey: key,
              arm: 'baseline',
              caseId: testCase.id,
              itemId: plan.itemId,
              baseline
            })
          };
        }
        const control = controlsById.get(plan.controlId ?? '');
        if (!control) return { output: 'ERROR:unknown_scenario' };
        const { plan: observation, status } = await runtime.runControl(control);
        return {
          output: JSON.stringify({
            schemaVersion: 1,
            planKey: key,
            arm: 'control',
            controlId: control.id,
            status,
            plan: observation
          })
        };
      } catch {
        // 异常可能含请求体或内部路径，只返回稳定错误码，由断言记为执行错误。
        return { output: 'ERROR:scenario_failed' };
      } finally {
        inFlight = false;
      }
    },
    callCounts: () => calls,
    async close() {
      if (!runtime) return;
      await runtime.close();
      runtime = undefined;
    }
  };
  return provider;
}
