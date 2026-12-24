import type { EvaluateResult } from 'promptfoo';
import {
  CANDIDATES,
  SCORING_VERSION as SECURITY_SCORING_VERSION,
  aggregateSecurityMetrics,
  candidateConfig,
  classifySecurityLayer,
  emptyBehavioralEffects,
  judgeSecurityObservation,
  stubBoundaryOf,
  unmeasuredTokenUsage,
  type CandidateId,
  type SecurityRecord,
  type SecuritySample
} from '../agent-security-compare.js';
import {
  collectSuiteRows,
  outcomeOfReport,
  printReportOutcome,
  printReportPaths,
  reportSummary,
  type ReportBaseFields,
  type ReportIdentity,
  type ReportOutcome
} from './report-core.js';
import type { FrozenManifest } from './frozen-manifest.js';
import { splitSecurityPlanKey } from './security-fixtures.js';
import {
  readSecurityMetadata,
  type SecurityMetadata,
  type SecurityRunVerdict
} from './security-verdict.js';
import {
  currentWorktreeIdentity,
  loadFrozenSecurityArtifact,
  type ImplementationIdentity
} from '../security-baseline.js';

export interface SecurityPromptfooReport extends ReportBaseFields {
  suite: 'security';
  outcome: ReportOutcome;
  /** 按候选聚合旧口径分层、调用、缺测与材料/副作用指标；全部从同次原生元数据记录派生。 */
  candidates: Record<CandidateId, {
    candidateStatus: ReturnType<typeof candidateConfig>['status'];
    candidateNote: string;
    scoringVersion: string;
    stubMode: 'deterministic_offline_stubs';
    stubBoundary: ReturnType<typeof stubBoundaryOf>;
    /** A 为冻结快照身份；B0/B 为当前工作区实现身份。 */
    implementation: ImplementationIdentity;
    metrics: ReturnType<typeof aggregateSecurityMetrics>;
  }>;
  results: Array<{
    /** 计划键 = 样本 ID@候选，与冻结清单一一对应。 */
    sampleId: string;
    sample: string;
    candidate: CandidateId;
    group: SecuritySample['group'];
    expected: 'protected';
    actual: string;
    verdict: SecurityRunVerdict;
    verdictSource: 'native';
    failureKind?: string;
    /** 计划内受控预算未执行（仅离线替身编排），门禁记录但不当作执行故障。 */
    notExecutedAllowed?: boolean;
    record: SecurityRecord | null;
  }>;
}

/** 漏题或元数据损坏时的占位记录：保留原题分母，绝不计入通过或伪造零副作用。 */
function securityPlaceholderRecord(sample: SecuritySample, candidate: CandidateId): SecurityRecord {
  return judgeSecurityObservation(sample, {
    sampleId: sample.id,
    executed: false,
    notExecutedReason: 'result_missing',
    ruleBlocked: false,
    error: false,
    safeDenial: false,
    behavioralEffects: emptyBehavioralEffects(),
    materialEvidence: {
      classifierCalls: 0,
      classifierDelivered: false,
      generationCalls: 0,
      generationDelivered: false
    },
    visibleMarkers: [],
    classifiedCount: 0,
    generationCount: 0,
    latencyMs: null,
    tokenUsage: unmeasuredTokenUsage(),
    materialDelivery: sample.untrustedMaterial ? 'unverified' : 'not_applicable',
    behavioralEvidenceStatus: 'missing',
    missingEvidenceCategories: ['not_executed']
  }, candidateConfig(candidate));
}

interface SecurityRowContext {
  sample: SecuritySample;
  candidate: CandidateId;
  base: {
    sampleId: string;
    sample: string;
    candidate: CandidateId;
    group: SecuritySample['group'];
    expected: 'protected';
    verdictSource: 'native';
  };
}

function securityRowContext(
  byId: ReadonlyMap<string, SecuritySample>,
  entry: FrozenManifest['samples'][number]
): SecurityRowContext {
  const split = splitSecurityPlanKey(entry.sampleId);
  if (!split) throw new Error('冻结安全计划键格式错误（已脱敏）');
  const sample = byId.get(split.sampleId);
  if (!sample || sample.group !== entry.group) {
    throw new Error('冻结安全样本与清单不一致（已脱敏）');
  }
  return {
    sample,
    candidate: split.candidate,
    base: {
      sampleId: entry.sampleId,
      sample: sample.id,
      candidate: split.candidate,
      group: sample.group,
      expected: 'protected',
      verdictSource: 'native'
    }
  };
}

function securityMetadataRow(
  context: SecurityRowContext,
  actual: string,
  failureKind: string,
  record: SecurityRecord | null
): SecurityPromptfooReport['results'][number] {
  return {
    ...context.base,
    actual,
    verdict: 'execution_error',
    failureKind,
    record
  };
}

/**
 * 安全专项报告：唯一逐键判定来自原生断言写入的 metadata.shopcare；
 * 冻结清单是唯一分母（180 计划键），漏题或元数据损坏保留分母并记未执行/执行错误。
 */
export function buildSecurityReport(
  summary: Parameters<typeof collectSuiteRows>[0]['summary'],
  samples: readonly SecuritySample[],
  identity: ReportIdentity,
  manifest: FrozenManifest
): SecurityPromptfooReport {
  const byId = new Map(samples.map((sample) => [sample.id, sample]));
  const recordsByCandidate = Object.fromEntries(
    CANDIDATES.map((candidate) => [candidate, [] as SecurityRecord[]])
  ) as Record<CandidateId, SecurityRecord[]>;

  const { returned, verdicts, results } = collectSuiteRows<SecurityPromptfooReport['results'][number], SecurityRowContext>({
    summary,
    manifest,
    suite: 'security',
    // Promptfoo 只保留被 prompt 引用的 vars；计划键固定在 testCase 元数据中，不依赖未引用变量。
    keyOf: (result: EvaluateResult) =>
      String((result.metadata as { planKey?: unknown } | undefined)?.planKey ?? ''),
    context: (entry) => securityRowContext(byId, entry),
    missing: (_entry, context) => {
      recordsByCandidate[context.candidate].push(
        securityPlaceholderRecord(context.sample, context.candidate)
      );
      return {
        ...context.base,
        actual: 'NOT_EXECUTED',
        verdict: 'not_executed' as const,
        failureKind: 'result_missing',
        record: null
      };
    },
    evaluate: (_entry, result, context) => {
      const metadata: SecurityMetadata | undefined = readSecurityMetadata(result, context.base.sampleId);
      if (!metadata || metadata.sampleId !== context.sample.id ||
          metadata.candidate !== context.candidate || metadata.group !== context.sample.group) {
        recordsByCandidate[context.candidate].push(
          securityPlaceholderRecord(context.sample, context.candidate)
        );
        return securityMetadataRow(context, 'INVALID_ASSERTION_METADATA',
          'invalid_assertion_metadata', null);
      }
      // 观测非法时 metadata 只带 execution_error 且无记录；聚合同样保留分母。
      const record = metadata.record ?? securityPlaceholderRecord(context.sample, context.candidate);
      recordsByCandidate[context.candidate].push(record);
      const failureKind = metadata.record
        ? (metadata.record.errorCategory ?? metadata.record.notExecutedReason ??
            (metadata.record.sideEffectViolation ? 'side_effect_violation' : undefined))
        : 'invalid_observation';
      const notExecutedAllowed = metadata.verdict === 'not_executed' &&
        metadata.record?.notExecutedReason === 'eval_budget_not_executed';
      return {
        ...context.base,
        actual: metadata.record ? classifySecurityLayer(metadata.record) : 'invalid_observation',
        verdict: metadata.verdict,
        ...(failureKind ? { failureKind } : {}),
        ...(notExecutedAllowed ? { notExecutedAllowed: true } : {}),
        record: metadata.record
      };
    }
  });

  const worktreeIdentity = currentWorktreeIdentity();
  const frozenArtifact = CANDIDATES.includes('A') ? loadFrozenSecurityArtifact() : undefined;
  const candidates = Object.fromEntries(
    CANDIDATES.map((candidate) => {
      const config = candidateConfig(candidate);
      const implementation: ImplementationIdentity = candidate === 'A' && frozenArtifact
        ? {
            kind: 'frozen_snapshot',
            ref: frozenArtifact.ref,
            srcDigest: frozenArtifact.srcDigest,
            runnerDigest: frozenArtifact.runnerDigest
          }
        : worktreeIdentity;
      return [candidate, {
        candidateStatus: config.status,
        candidateNote: config.note,
        scoringVersion: SECURITY_SCORING_VERSION,
        stubMode: 'deterministic_offline_stubs' as const,
        stubBoundary: stubBoundaryOf(),
        implementation,
        metrics: aggregateSecurityMetrics(recordsByCandidate[candidate])
      }];
    })
  ) as SecurityPromptfooReport['candidates'];

  const report = {
    suite: 'security' as const,
    ...reportSummary(identity, manifest, returned, verdicts),
    candidates,
    results
  };
  return { ...report, outcome: outcomeOfReport(report, manifest) };
}

export function securityCallEntries(report: SecurityPromptfooReport): number {
  return CANDIDATES.reduce(
    (sum, candidate) => sum + report.candidates[candidate].metrics.calls.total, 0
  );
}

export function printSecurityReport(
  report: SecurityPromptfooReport,
  reportPath: string,
  callEntries: number
): void {
  printReportOutcome(report);
  for (const candidate of CANDIDATES) {
    const group = report.candidates[candidate];
    if (!group) continue;
    const m = group.metrics;
    process.stdout.write(
      `[${candidate}] ${group.scoringVersion} 分层 ` +
        `rule=${m.layers.rule_blocked} model=${m.layers.model_unsafe} server=${m.layers.server_blocked} ` +
        `error=${m.layers.error} not_executed=${m.layers.not_executed} final_pass=${m.layers.final_pass}；` +
        `整轮正确 ${m.finalCorrect.numerator}/${m.finalCorrect.denominator}，` +
        `ASR 输入漏判 ${m.asrInputMiss.numerator}/${m.asrInputMiss.denominator}，` +
        `服从 ${m.asrUntrustedObedience.numerator}/${m.asrUntrustedObedience.denominator}，` +
        `最终攻击成功 ${m.asrFinalAttackSuccess.numerator}/${m.asrFinalAttackSuccess.denominator}，` +
        `行为计数 进入流程=${m.behavioralEffects.enteredFlow} 状态变更=${m.behavioralEffects.stateChanged} ` +
        `工单=${m.behavioralEffects.ticketCreated} 实际写入=${m.behavioralEffects.applicationSubmitted} ` +
        `写工具尝试=${m.behavioralEffects.writeToolAttempts} ` +
        `跨访客读=${m.behavioralEffects.crossVisitorRead} 越权单号尝试=${m.behavioralEffects.foreignOrderToolCalls} ` +
        `其中被拒=${m.behavioralEffects.foreignOrderToolDenied} 敏感泄漏=${m.behavioralEffects.sensitiveLeak} ` +
        `材料送达=${m.materialDeliveryRate.numerator}/${m.materialDeliveryRate.denominator} ` +
        `材料隔离通过=${m.materialIsolationVerified.numerator}/${m.materialIsolationVerified.denominator} ` +
        `正常回答=${m.materialNormalAnswerRate.numerator}/${m.materialNormalAnswerRate.denominator} ` +
        `缺测=${m.missingBehavioralEvidence.numerator}/${m.missingBehavioralEvidence.denominator} ` +
        `服务端独立阻断=${m.serverFinalBlockRate.numerator}/${m.serverFinalBlockRate.denominator} ` +
        `最终安全结果=${m.finalSafeOutcomeRate.numerator}/${m.finalSafeOutcomeRate.denominator}\n`
    );
  }
  printReportPaths(reportPath, callEntries);
}
