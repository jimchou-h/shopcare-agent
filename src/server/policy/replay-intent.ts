import type { MultiPolicyResponse } from '../../shared/chat.js';
import type { IntentClassification } from '../chat/handoff.js';
import { resolveIntent, type IntentResolution } from '../chat/resolve-intent.js';
import { verifyModelPolicyPlan } from '../policy-intent/multi-plan.js';
import type { AnswerChatDeps } from './collect-candidates.js';
import { runMultiPolicy, type MultiPolicyRuntime } from './multi-policy.js';

/**
 * 仅供显式装配的离线回放使用。每次请求单独捕获同一次分类的附加数据，
 * 不能把上一轮计划带给并发请求，也不能在办理状态重读和预算检查前生成。
 */
export async function resolveReplayIntent(
  runtime: MultiPolicyRuntime,
  ...[question, deps, trace, context]: Parameters<typeof resolveIntent>
): Promise<IntentResolution & { replay?: (input: AnswerChatDeps) => Promise<MultiPolicyResponse> }> {
  const classifier = deps.handoffClassifier;
  if (!classifier) return resolveIntent(question, deps, trace, context);

  let classification: IntentClassification | undefined;
  const decision = await resolveIntent(question, {
    ...deps,
    handoffClassifier: {
      async classify(input) {
        classification = await classifier.classify(typeof input === 'string'
          ? input
          : { ...input, policyPlanning: true });
        return classification;
      }
    }
  }, trace, context);
  if (decision.intent !== 'policy') return decision;

  const proposal = typeof classification === 'object' ? classification : undefined;
  const started = performance.now();
  trace.startSpan('chat.policy_plan', {});
  const { diagnostic, plan } = verifyModelPolicyPlan(
    context.policyText, proposal?.policyPlan, proposal?.splitConfidence
  );
  trace.addSpan('chat.policy_plan', diagnostic, performance.now() - started);
  return plan ? { ...decision, replay: (input) => runMultiPolicy(plan, input, trace, runtime) } : decision;
}

export type ReplayResolver = (...args: Parameters<typeof resolveIntent>) => ReturnType<typeof resolveReplayIntent>;
