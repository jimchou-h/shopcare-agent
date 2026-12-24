import { resolve } from 'node:path';
import type { EvaluateSummaryV2, EvaluateSummaryV3, EvaluateTestSuite } from 'promptfoo';
import { createHandoffClassifier } from '../../../src/server/chat/handoff-classifier.js';
import type { IntentFailureKind } from './contracts.js';
import type { PolicyFailureKind } from './policy-provider.js';
import type { FrozenManifest } from './frozen-manifest.js';
import type { LoadedSuite } from './public-data.js';
import type { ReportIdentity } from './report-core.js';
import type { AnyPromptfooReport } from './report-projection.js';
import type { RealModeBudget, RealModeRequest } from './real-mode.js';
import { buildIntentTestSuite } from './intent-suite.js';
import { buildReport } from './intent-report.js';
import { buildPolicyTestSuite } from './policy-suite.js';
import { buildPolicyReport } from './policy-report.js';
import { loadFrozenSecurityArtifactAsync } from '../security-baseline.js';
import { buildSecurityTestSuite } from './security-suite.js';
import { buildSecurityReport, securityCallEntries } from './security-report.js';
import { buildConversationTestSuite } from './conversation-suite.js';
import { buildConversationReport, conversationCallEntries } from './conversation-report.js';
import { buildMultiPolicyTestSuite } from './multi-policy-suite.js';
import { buildMultiPolicyReport, multiPolicyCallEntries } from './multi-policy-report.js';
import { buildTasksTestSuite } from './tasks-suite.js';
import { buildTasksReport, tasksCallEntries } from './tasks-report.js';

/** 真机模式传给各套件构造器的受控调用上下文：已授权预算、传输替身与模型信息。 */
export interface RealSuiteContext {
  request: RealModeRequest;
  budget: RealModeBudget;
  fetch: typeof fetch;
}

export interface SuiteRunEnv {
  data: LoadedSuite;
  manifest: FrozenManifest;
  identity: ReportIdentity;
  suiteDir: string;
  evaluate: (testSuite: EvaluateTestSuite) => Promise<EvaluateSummaryV3 | EvaluateSummaryV2>;
  real?: RealSuiteContext;
  /** 仅公开政策真机复核使用：收集实际答复以便同一运行内落盘复核文件。 */
  onReviewAnswer?: (sampleId: string, text: string) => void;
}

export interface SuiteRunOutput {
  report: AnyPromptfooReport;
  calls: number;
}

type CountRule = 'none' | 'no_duplicate' | 'exactly_once';

/** 真机失败原因只透传传输边界稳定码，超时按套件各自的失败码命名。 */
function realFailureOf(
  budget: RealModeBudget,
  sampleId: string | undefined,
  target: 'intent' | 'policy'
): IntentFailureKind | PolicyFailureKind | undefined {
  // 优先使用本题绑定的原因；并发时不能用最后一条全局事件覆盖其他题。
  const kind = (sampleId ? budget.failuresBySample.get(sampleId) : undefined) ??
    budget.events.filter((item) => item.kind !== 'request' && (!sampleId || item.sampleId === sampleId)).at(-1)?.kind;
  if (!kind) return undefined;
  if (kind === 'generation_timeout') return target === 'intent' ? 'timeout' : 'generation_timeout';
  if (kind === 'invalid_request') return 'invalid_structure';
  if (kind === 'upstream_error') return 'upstream_error';
  if (kind === 'aborted' || kind === 'http_auth' || kind === 'http_rate_limited' ||
      kind === 'http_5xx' || kind === 'budget_exhausted' ||
      kind === 'model_mismatch' || kind === 'blocked_destination') return kind;
  return undefined;
}

/** 每个计划键的 harness 调用次数必须满足套件契约，隐式重跑或漏键都不能产出等价结论。 */
function assertProviderCounts(
  counts: ReadonlyMap<string, number>,
  manifest: FrozenManifest,
  rule: CountRule,
  label: string
): void {
  if (rule === 'none') return;
  for (const entry of manifest.samples) {
    const count = counts.get(entry.sampleId) ?? 0;
    if (count > 1) throw new Error(`${label}计划键被重复执行（已脱敏）`);
    if (rule === 'exactly_once' && count === 0) throw new Error(`${label}计划键未执行（已脱敏）`);
  }
}

async function evaluateAndBuild(input: {
  env: SuiteRunEnv;
  testSuite: EvaluateTestSuite;
  provider: {
    callCounts: () => ReadonlyMap<string, number>;
    close?: () => Promise<void>;
  };
  countRule: CountRule;
  countLabel: string;
  build: (summary: EvaluateSummaryV3 | EvaluateSummaryV2) => AnyPromptfooReport;
  calls: (report: AnyPromptfooReport, counts: ReadonlyMap<string, number>) => number;
}): Promise<SuiteRunOutput> {
  try {
    const summary = await input.env.evaluate(input.testSuite);
    const counts = input.provider.callCounts();
    assertProviderCounts(counts, input.env.manifest, input.countRule, input.countLabel);
    const report = input.build(summary);
    return { report, calls: input.calls(report, counts) };
  } finally {
    await input.provider.close?.();
  }
}

/**
 * 各套件执行适配：构造原生套件、执行一次、核对计划键调用次数、回读报告并统计被测调用。
 * 新增专项只需在报告模块实现构建/展示，并在此登记一个分支，核心入口不重复报告或门禁逻辑。
 */
export async function executeLoadedSuite(env: SuiteRunEnv): Promise<SuiteRunOutput> {
  const { data, identity, manifest, suiteDir, real } = env;
  const outputPath = resolve(suiteDir, 'promptfoo-results.json');

  switch (data.suite) {
    case 'security': {
      // 先异步执行冻结 A 基线并写入进程缓存，后续 provider/报告只读缓存，避免阻塞事件循环。
      await loadFrozenSecurityArtifactAsync();
      const { testSuite, provider } = buildSecurityTestSuite(data.samples, {
        outputPath,
        // 11.1：写入共用原生库供查看器回读；JSON 导出仍按 runId 隔离。
        writeLatestResults: true
      });
      return evaluateAndBuild({
        env,
        testSuite,
        provider,
        // 每个计划键只允许一次 harness 执行；重复执行说明存在隐式重跑，不能产出等价结论。
        countRule: 'no_duplicate',
        countLabel: '安全',
        build: (summary) => buildSecurityReport(summary, data.samples, identity, manifest),
        calls: (report) => securityCallEntries(report as Parameters<typeof securityCallEntries>[0])
      });
    }

    case 'conversation': {
      const { testSuite, provider } = buildConversationTestSuite(data.runtime, {
        outputPath,
        writeLatestResults: true
      });
      return evaluateAndBuild({
        env,
        testSuite,
        provider,
        countRule: 'exactly_once',
        countLabel: '对话专项',
        build: (summary) => buildConversationReport(summary, data.runtime.scenarios, identity, manifest),
        calls: (report) => conversationCallEntries(report as Parameters<typeof conversationCallEntries>[0])
      });
    }

    case 'multi-policy': {
      const { testSuite, provider } = buildMultiPolicyTestSuite(data.dataset, data.plans, {
        outputPath,
        writeLatestResults: true
      });
      return evaluateAndBuild({
        env,
        testSuite,
        provider,
        countRule: 'exactly_once',
        countLabel: '双问专项',
        build: (summary) => buildMultiPolicyReport(summary, data.plans, identity, manifest),
        calls: (report) => multiPolicyCallEntries(report as Parameters<typeof multiPolicyCallEntries>[0])
      });
    }

    case 'tasks': {
      const { testSuite, provider } = buildTasksTestSuite(data.plan, {
        outputPath,
        writeLatestResults: true
      });
      return evaluateAndBuild({
        env,
        testSuite,
        provider,
        countRule: 'exactly_once',
        countLabel: '任务专项',
        build: (summary) => buildTasksReport(summary, data.plan, identity, manifest),
        calls: (report) => tasksCallEntries(report as Parameters<typeof tasksCallEntries>[0])
      });
    }

    case 'intent': {
      const { testSuite, provider } = buildIntentTestSuite(data, data.fixtures, {
        outputPath,
        writeLatestResults: true,
        ...(real
          ? {
              mode: 'real' as const,
              model: real.request.model,
              apiKey: real.request.apiKey,
              fetchImpl: real.fetch,
              upstreamCallCount: (sampleId?: string) => real.budget.callsBySample.get(sampleId ?? '') ?? 0,
              upstreamFailure: (sampleId?: string) =>
                realFailureOf(real.budget, sampleId, 'intent') as IntentFailureKind | undefined,
              classifierFactory: ({ fetchImpl, apiKey, timeoutMs, model, endpoint }) =>
                createHandoffClassifier({ fetchImpl, apiKey, timeoutMs, model, endpoint })
            }
          : {})
      });
      return evaluateAndBuild({
        env,
        testSuite,
        provider,
        countRule: 'none',
        countLabel: '意图',
        build: (summary) => buildReport(summary, data.samples, identity, manifest),
        calls: (_report, counts) => [...counts.values()].reduce((sum, value) => sum + value, 0)
      });
    }

    case 'policy': {
      const { testSuite, provider } = buildPolicyTestSuite(data.samples, data.fixtures, {
        ...(env.onReviewAnswer
          ? { onReviewAnswer: (sampleId: string, text: string) => env.onReviewAnswer?.(sampleId, text) }
          : {}),
        outputPath,
        writeLatestResults: true,
        // 离线与真机都由入口显式声明模式，Provider 与断言据此写入实际观测。
        mode: identity.mode,
        ...(real
          ? {
              model: real.request.model,
              apiKey: real.request.apiKey,
              fetchImpl: real.fetch,
              upstreamCallCount: (sampleId?: string) => real.budget.callsBySample.get(sampleId ?? '') ?? 0,
              upstreamFailure: (sampleId?: string) =>
                realFailureOf(real.budget, sampleId, 'policy') as PolicyFailureKind | undefined
            }
          : {})
      });
      return evaluateAndBuild({
        env,
        testSuite,
        provider,
        countRule: 'none',
        countLabel: '政策',
        build: (summary) => buildPolicyReport(summary, data.samples, identity, manifest),
        calls: (_report, counts) => [...counts.values()].reduce((sum, value) => sum + value, 0)
      });
    }
  }
}
