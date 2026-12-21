import type {
  RequestTrace,
  SpanName,
  SupportTracer,
  TraceAttributes,
  TraceValue
} from '../../../src/server/tracing/types.js';

/**
 * 政策评测专用轨迹采集：复用业务已有的 `generation.answer` 阶段观测点。
 * 只接收允许列表内的标量/ID 数组，不接收问句、回答正文或凭证。
 */
export interface PolicyGenerationObservation {
  status?: string;
  mode?: string;
  evidenceId?: string;
  modelInputCandidateIds?: string[];
  reasonCode?: string;
  validationProblem?: string;
  validationDiagnostics: string[];
  fallback: boolean;
}

export interface PolicyTraceObservation {
  retrievalCandidateIds?: string[];
  generation?: PolicyGenerationObservation;
  evidenceDecision?: {
    decision: string;
    evidenceId?: string;
    status?: string;
    reasonCode?: string;
  };
}

export interface PolicyTraceCapture {
  snapshot: () => PolicyTraceObservation;
}

function text(value: TraceValue | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function texts(value: TraceValue | undefined): string[] | undefined {
  return Array.isArray(value) ? value.map((item) => String(item)) : undefined;
}

/** 只从已审查的 span 属性取值；其他属性不进入评测报告。 */
export function createPolicyTracer(): { tracer: SupportTracer; capture: PolicyTraceCapture } {
  let retrievalCandidateIds: string[] | undefined;
  let generation: PolicyGenerationObservation | undefined;
  let evidenceDecision: PolicyTraceObservation['evidenceDecision'];

  const tracer: SupportTracer = {
    mode: 'local',
    start(): RequestTrace {
      // 每题新建应用与 tracer；状态在题与题之间不共享。
      return {
        traceId: 'shopcare-eval-policy',
        enabled: true,
        addSpan(name: SpanName, attributes: TraceAttributes): void {
          if (name === 'retrieval.candidates') {
            const ids = texts(attributes.candidateIds);
            if (ids) retrievalCandidateIds = ids;
          }
          if (name === 'generation.answer') {
            const ids = texts(attributes.modelInputCandidateIds);
            generation = {
              ...(text(attributes.status) ? { status: text(attributes.status) } : {}),
              ...(text(attributes.mode) ? { mode: text(attributes.mode) } : {}),
              ...(text(attributes.evidenceId) ? { evidenceId: text(attributes.evidenceId) } : {}),
              ...(ids ? { modelInputCandidateIds: ids } : {}),
              ...(text(attributes.generationReasonCode) ? { reasonCode: text(attributes.generationReasonCode) } : {}),
              ...(text(attributes.validationProblem) ? { validationProblem: text(attributes.validationProblem) } : {}),
              validationDiagnostics: texts(attributes.validationDiagnostics) ?? [],
              fallback: attributes.fallback === true
            };
          }
          if (name === 'evidence.decision') {
            const decision = text(attributes.decision);
            if (decision) {
              evidenceDecision = {
                decision,
                ...(text(attributes.evidenceId) ? { evidenceId: text(attributes.evidenceId) } : {}),
                ...(text(attributes.status) ? { status: text(attributes.status) } : {}),
                ...(text(attributes.reasonCode) ? { reasonCode: text(attributes.reasonCode) } : {})
              };
            }
          }
        },
        startSpan(): void {},
        setAttribute(): void {},
        end(): void {}
      };
    },
    shutdown: async () => {}
  };

  return {
    tracer,
    capture: {
      snapshot: () => ({
        ...(retrievalCandidateIds ? { retrievalCandidateIds: [...retrievalCandidateIds] } : {}),
        ...(generation
          ? {
              generation: {
                ...generation,
                ...(generation.modelInputCandidateIds
                  ? { modelInputCandidateIds: [...generation.modelInputCandidateIds] }
                  : {}),
                validationDiagnostics: [...generation.validationDiagnostics]
              }
            }
          : {}),
        ...(evidenceDecision ? { evidenceDecision: { ...evidenceDecision } } : {})
      })
    }
  };
}
