import type { DevDataset, FaultInjection } from '../contextual-query-compare.js';
import type { QueryGroup } from '../contextual-query-metrics.js';

/**
 * 上下文改写（conversation）套件的冻结身份与计划键。
 *
 * 一次 Provider 调用处理一个「场景 × 候选」：场景是公开开发集的一组对话段
 * （或固定快照 / 受控故障下的同组样本），候选是被测服务端注入的 A/B/C 分组。
 * 计划键固定为 `<source>:<dialogueGroup>@<candidate>`，逐轮证据由同次原生运行
 * 写入元数据，不由报告重建。
 */
export const CONVERSATION_CANDIDATES: readonly QueryGroup[] = ['A', 'B', 'C'];
export const CONVERSATION_FIXTURE_VERSION = 'contextual-rewrite-evidence-v1';

/** 报告身份用的固定替身与冻结编排描述；真正逐题内容在 manifest.datasetDigest。 */
export interface ConversationFixtureSet {
  version: string;
  execution: 'deterministic_offline_stubs';
  faultInjection: true;
  isolationEvents: true;
}

export const CONVERSATION_FIXTURES: ConversationFixtureSet = {
  version: CONVERSATION_FIXTURE_VERSION,
  execution: 'deterministic_offline_stubs',
  faultInjection: true,
  isolationEvents: true
};

export const CONVERSATION_SOURCES = [
  'snapshot',
  'dialogue',
  'fault_vector_unavailable',
  'fault_rerank_failed',
  'fault_classifier_timeout'
] as const;
export type ConversationSource = (typeof CONVERSATION_SOURCES)[number];

export const CONVERSATION_FAULTS: Partial<Record<ConversationSource, FaultInjection>> = {
  fault_vector_unavailable: { vector: true },
  fault_rerank_failed: { rerank: true },
  fault_classifier_timeout: { timeoutMs: 60 }
};

export interface ConversationScenario {
  key: string;
  source: ConversationSource;
  /** 原公开开发集的对话组 ID。 */
  dialogueGroup: string;
  candidate: QueryGroup;
  sampleIds: readonly string[];
  /** 预先标注的目标追问样本 ID（来自公开数据集 targetTurn 标注，不随执行结果变化）。 */
  targetSampleIds: readonly string[];
  fault?: FaultInjection;
}

export function conversationPlanKey(
  source: ConversationSource,
  dialogueGroup: string,
  candidate: QueryGroup
): string {
  return `${source}:${dialogueGroup}@${candidate}`;
}

/** 由计划键还原来源、对话组与候选；格式非法时返回 undefined，由调用方拒绝而不猜测。 */
export function splitConversationPlanKey(
  key: string
): { source: ConversationSource; dialogueGroup: string; candidate: QueryGroup } | undefined {
  const at = key.lastIndexOf('@');
  if (at <= 0) return undefined;
  const candidate = key.slice(at + 1);
  const left = key.slice(0, at);
  const colon = left.indexOf(':');
  if (colon <= 0) return undefined;
  const source = left.slice(0, colon);
  const dialogueGroup = left.slice(colon + 1);
  if (!dialogueGroup) return undefined;
  if (!(CONVERSATION_SOURCES as readonly string[]).includes(source)) return undefined;
  if (!(CONVERSATION_CANDIDATES as readonly string[]).includes(candidate)) return undefined;
  return {
    source: source as ConversationSource,
    dialogueGroup,
    candidate: candidate as QueryGroup
  };
}

/**
 * 从公开开发集构造冻结场景清单。顺序固定为来源→对话组→候选，
 * 与原生返回顺序无关；新增同类题只需追加公开数据与版本清单。
 */
export function conversationScenarios(dev: DevDataset): ConversationScenario[] {
  return CONVERSATION_SOURCES.flatMap((source) => dev.groups.flatMap((group) =>
    CONVERSATION_CANDIDATES.map((candidate) => ({
      key: conversationPlanKey(source, group.id, candidate),
      source,
      dialogueGroup: group.id,
      candidate,
      sampleIds: group.samples.map((sample) => sample.id),
      targetSampleIds: group.samples.filter((sample) => sample.targetTurn).map((sample) => sample.id),
      ...(CONVERSATION_FAULTS[source] ? { fault: CONVERSATION_FAULTS[source]! } : {})
    }))));
}
