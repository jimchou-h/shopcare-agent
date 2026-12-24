import { z } from 'zod';
import type { EvaluateResult, GradingResult } from 'promptfoo';
import type { CallCounts, QueryGroup, StageKey, TimingRecord, UsageCost } from '../contextual-query-metrics.js';
import { STAGE_KEYS } from '../contextual-query-metrics.js';
import type { ContextualQueryContext } from '../../../src/server/policy/contextual-query-rewrite.js';
import {
  CONVERSATION_CANDIDATES,
  CONVERSATION_SOURCES,
  type ConversationScenario,
  type ConversationSource
} from './conversation-fixtures.js';

/**
 * conversation 套件原生断言契约。
 *
 * Provider 只返回同次运行的逐轮脱敏业务观测；唯一判分在断言内完成：
 * 逐轮通过标记来自既有 decideTurnPass（由 buildTurnRecord 写入），断言核对
 * 轮次齐全、顺序、身份与候选一致，再把完整逐轮证据写入 metadata.shopcare。
 * 报告、阶段聚合与门禁只回读元数据，不重新判分。
 */

export const CONVERSATION_VERSION = 'conversation-suite-v1';
export const CONVERSATION_RUN_VERDICTS = ['passed', 'failed', 'execution_error', 'not_executed'] as const;
export type ConversationRunVerdict = (typeof CONVERSATION_RUN_VERDICTS)[number];

const queryGroupSchema = z.enum(['A', 'B', 'C']);

const callCountsSchema = z.object({
  classify: z.number().int().nonnegative(),
  generate: z.number().int().nonnegative(),
  bm25Lists: z.number().int().nonnegative(),
  vectorRequests: z.number().int().nonnegative(),
  encodedQueries: z.number().int().nonnegative(),
  rerankRequests: z.number().int().nonnegative(),
  rerankCandidates: z.number().int().nonnegative()
}) as z.ZodType<CallCounts>;

const timingsSchema = z.object({
  e2eMs: z.number().nonnegative(),
  retrievalMs: z.number().nullable(),
  rerankMs: z.number().nullable(),
  contextualRewriteMs: z.number().nullable(),
  classifyMs: z.number().nullable(),
  generateMs: z.number().nullable()
}) as z.ZodType<TimingRecord>;

const usageSchema = z.object({
  measured: z.boolean(),
  inputTokens: z.number().nullable(),
  outputTokens: z.number().nullable(),
  verifiableCost: z.number().nullable(),
  reason: z.string().optional()
}) as z.ZodType<UsageCost>;

const stageKeySchema = z.enum(STAGE_KEYS);

const turnSchema = z
  .object({
    sampleId: z.string().min(1),
    groupId: z.string().min(1),
    candidate: queryGroupSchema,
    source: z.enum(CONVERSATION_SOURCES),
    subset: z.enum(['fixed_regression', 'public_dev', 'full_dialogue']),
    category: z.string().min(1),
    entry: z.enum(['policy', 'joint']),
    targetTurn: z.boolean(),
    targetClauseIds: z.array(z.string()),
    expectAnswered: z.boolean(),
    expectedEvidenceIds: z.array(z.string()),
    keyFacts: z.array(z.string()),
    expectClarify: z.boolean(),
    previousTopic: z.string().nullable(),
    expectedRewrite: z.string().nullable(),
    focusEffect: z.string(),
    inheritedClauseIds: z.array(z.string()),
    standalone: z.boolean(),
    noInheritance: z.boolean(),
    assignedGroup: queryGroupSchema,
    actualGroup: z.union([queryGroupSchema, z.literal('route_not_observed')]),
    skipReason: z.string().optional(),
    degradationReason: z.string().optional(),
    targetClauseId: z.string().optional(),
    status: z.string().min(1),
    evidenceIds: z.array(z.string()),
    keyFactsMatched: z.boolean(),
    deliveredCandidateIds: z.array(z.string()),
    stages: z.partialRecord(stageKeySchema, z.array(z.string())) as z.ZodType<
      Partial<Record<StageKey, string[]>>
    >,
    generatorContext: z
      .object({ previousTopic: z.string(), previousAspect: z.string(), targetTopic: z.string() })
      .strict()
      .nullable() as z.ZodType<ContextualQueryContext | null>,
    generatorCandidateIds: z.array(z.string()),
    calls: callCountsSchema,
    usage: usageSchema,
    timings: timingsSchema,
    routeObserved: z.boolean(),
    timeout: z.boolean(),
    degradations: z.array(z.string()),
    executed: z.boolean(),
    passed: z.boolean(),
    failureCategory: z.string().nullable(),
    failureStage: z.string().optional()
  })
  .strict();

export type ConversationTurnEvidence = z.infer<typeof turnSchema>;

export const conversationOutputSchema = z
  .object({
    schemaVersion: z.literal(1),
    planKey: z.string().min(1),
    source: z.enum(CONVERSATION_SOURCES),
    dialogueGroup: z.string().min(1),
    candidate: queryGroupSchema,
    turns: z.array(turnSchema)
  })
  .strict();

export type ConversationOutput = z.infer<typeof conversationOutputSchema>;

export const conversationMetadataSchema = z
  .object({
    schemaVersion: z.literal(1),
    scoringVersion: z.literal(CONVERSATION_VERSION),
    planKey: z.string().min(1),
    source: z.enum(CONVERSATION_SOURCES),
    dialogueGroup: z.string().min(1),
    candidate: queryGroupSchema,
    runMode: z.enum(['fixture', 'real']),
    verdict: z.enum(CONVERSATION_RUN_VERDICTS),
    passed: z.boolean(),
    turnsPassed: z.number().int().nonnegative(),
    turnsTotal: z.number().int().nonnegative(),
    /** 观测非法时为空；正常、业务失败或未执行都保留完整逐轮证据。 */
    turns: z.array(turnSchema).nullable()
  })
  .strict()
  .superRefine((metadata, context) => {
    if (metadata.passed !== (metadata.verdict === 'passed')) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: '会话通过与结论不一致' });
    }
    if (metadata.turns === null) {
      if (metadata.verdict !== 'execution_error' || metadata.passed || metadata.turnsTotal !== 0) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: '仅观测非法时允许无逐轮证据' });
      }
      return;
    }
    if (metadata.turns.length !== metadata.turnsTotal) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: '逐轮证据数与分母不一致' });
    }
    if (metadata.turns.length === 0) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: '逐轮证据不得为空' });
    }
    const executed = metadata.turns.filter((turn) => turn.executed).length;
    const passed = metadata.turns.filter((turn) => turn.executed && turn.passed).length;
    if (passed !== metadata.turnsPassed) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: '逐轮通过与汇总不一致' });
    }
    if (metadata.turns.some((turn) => turn.passed && !turn.executed)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: '未执行轮不得记为通过' });
    }
    // 结论必须由逐轮证据推导，禁止只改 verdict/passed 伪造通过，或把执行故障标成业务失败。
    if (metadata.verdict === 'passed' && (executed !== metadata.turnsTotal || passed !== metadata.turnsTotal)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: '通过结论要求全部轮次执行且通过' });
    }
    if (metadata.verdict === 'failed' && (executed !== metadata.turnsTotal || passed === metadata.turnsTotal)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: '失败结论要求全部执行且存在未通过轮' });
    }
    if (metadata.verdict === 'execution_error' && executed === metadata.turnsTotal) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: '执行错误结论与逐轮执行数不一致' });
    }
    const identityMismatch = metadata.turns.some((turn) =>
      turn.candidate !== metadata.candidate ||
      turn.groupId !== metadata.dialogueGroup ||
      turn.source !== metadata.source);
    if (identityMismatch) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: '逐轮身份与计划不一致' });
    }
  });

export type ConversationMetadata = z.infer<typeof conversationMetadataSchema>;

export function parseConversationOutput(output: string): ConversationOutput | undefined {
  try {
    const parsed = conversationOutputSchema.safeParse(JSON.parse(output) as unknown);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 原生断言：核对轮次齐全、顺序与候选身份；缺任一轮或顺序错乱整段记执行错误，
 * 不允许「第一轮通过」或「只剩部分轮次」冒充整段通过。
 */
export function conversationAssertion(
  scenario: ConversationScenario,
  runMode: 'fixture' | 'real' = 'fixture'
): (output: string) => GradingResult {
  const invalid = (): GradingResult => {
    const metadata: ConversationMetadata = {
      schemaVersion: 1,
      scoringVersion: CONVERSATION_VERSION,
      planKey: scenario.key,
      source: scenario.source as ConversationSource,
      dialogueGroup: scenario.dialogueGroup,
      candidate: scenario.candidate,
      runMode,
      verdict: 'execution_error',
      passed: false,
      turnsPassed: 0,
      turnsTotal: 0,
      turns: null
    };
    return { pass: false, score: 0, reason: 'invalid_observation', metadata: { shopcare: metadata } };
  };
  return (output: string): GradingResult => {
    const parsed = parseConversationOutput(output);
    if (!parsed ||
      parsed.planKey !== scenario.key ||
      parsed.source !== scenario.source ||
      parsed.dialogueGroup !== scenario.dialogueGroup ||
      parsed.candidate !== scenario.candidate ||
      parsed.turns.length !== scenario.sampleIds.length ||
      parsed.turns.some((turn, index) => turn.sampleId !== scenario.sampleIds[index])) {
      return invalid();
    }
    const executedTurns = parsed.turns.filter((turn) => turn.executed).length;
    const turnsPassed = parsed.turns.filter((turn) => turn.executed && turn.passed).length;
    let verdict: ConversationRunVerdict = 'failed';
    if (executedTurns !== parsed.turns.length) {
      verdict = 'execution_error';
    } else if (turnsPassed === parsed.turns.length) {
      verdict = 'passed';
    }
    const passed = verdict === 'passed';
    const metadata: ConversationMetadata = {
      schemaVersion: 1,
      scoringVersion: CONVERSATION_VERSION,
      planKey: scenario.key,
      source: scenario.source,
      dialogueGroup: scenario.dialogueGroup,
      candidate: scenario.candidate,
      runMode,
      verdict,
      passed,
      turnsPassed,
      turnsTotal: parsed.turns.length,
      turns: parsed.turns
    };
    if (!conversationMetadataSchema.safeParse(metadata).success) return invalid();
    return {
      pass: passed,
      score: passed ? 1 : 0,
      reason: passed
        ? `会话判定通过 ${turnsPassed}/${parsed.turns.length}`
        : `会话判定 ${verdict} ${turnsPassed}/${parsed.turns.length}`,
      metadata: { shopcare: metadata }
    };
  };
}

export function readConversationMetadata(
  result: Pick<EvaluateResult, 'success' | 'gradingResult'>,
  planKey: string
): ConversationMetadata | undefined {
  const grading = result?.gradingResult;
  const components = grading?.componentResults;
  if (!Array.isArray(components)) return undefined;
  const matches: Array<{ metadata: ConversationMetadata; pass: unknown }> = [];
  for (const component of components) {
    const candidate = component as { pass?: unknown; metadata?: { shopcare?: unknown } } | undefined;
    const value = candidate?.metadata?.shopcare;
    if (value === undefined) continue;
    const parsed = conversationMetadataSchema.safeParse(value);
    if (!parsed.success) return undefined;
    matches.push({ metadata: parsed.data, pass: candidate?.pass });
  }
  if (matches.length !== 1) return undefined;
  const { metadata, pass } = matches[0]!;
  if (metadata.planKey !== planKey) return undefined;
  const expectedPass = metadata.verdict === 'passed';
  if (result?.success !== expectedPass || grading?.pass !== expectedPass || pass !== expectedPass) return undefined;
  return metadata;
}

/** 候选身份核对：只接受 A/B/C 三组。 */
export function isConversationCandidate(value: unknown): value is QueryGroup {
  return typeof value === 'string' && (CONVERSATION_CANDIDATES as readonly string[]).includes(value);
}
