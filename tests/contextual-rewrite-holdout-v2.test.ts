import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION, POLICY_INDEX } from '../src/server/faq/corpus.js';
import { loadPolicyAspects } from '../src/server/policy/policy-aspects.js';
import { normalizeShortQuestion, planContextualQuery } from '../src/server/policy/contextual-query-rewrite.js';
import { ISOLATION_CATEGORIES } from '../scripts/eval/contextual-query-compare.js';

/** 独立留出集 v2 只做离线结构、口径与覆盖校验：开发侧不读取盲题正文，不据此切换生产默认。 */

const criteriaSchema = z.object({
  version: z.literal('contextual-rewrite-holdout-v2-criteria'),
  frozenAt: z.string().min(1),
  status: z.string().min(1),
  authorization: z.object({
    realService: z.literal('NOT_AUTHORIZED'),
    judge: z.literal('NOT_AUTHORIZED'),
    hardCallCap: z.number().int().positive()
  }).strict(),
  samplePlan: z.object({
    dataset: z.literal('scripts/eval/dataset/contextual-rewrite-holdout-v2.json'),
    preparedBy: z.string().min(1),
    developmentSideAccess: z.string().min(1),
    groups: z.number().int().positive(),
    segmentsPerGroup: z.number().int().positive(),
    totalSegments: z.number().int().positive(),
    coverage: z.array(z.string().min(1)).min(5)
  }).strict(),
  metrics: z.object({
    primary: z.array(z.string().min(1)).min(4),
    additive: z.array(z.string().min(1)),
    retrievalStages: z.array(z.string().min(1)),
    costAndLatency: z.array(z.string().min(1)),
    failureAttribution: z.array(z.string().min(1)),
    controlledErrorRobustness: z.string().min(1),
    judge: z.string().min(1)
  }).strict(),
  denominators: z.string().min(1),
  aggregation: z.string().min(1),
  failureCategories: z.array(z.string().min(1)).min(1),
  budgets: z.string().min(1),
  rrfWeights: z.string().min(1),
  adoptionCriteria: z.object({
    defaultKept: z.string().min(1),
    baseline: z.string().min(1),
    qualityGate: z.string().min(1),
    citationGate: z.string().min(1),
    safetyGate: z.string().min(1),
    rewriteGate: z.string().min(1),
    robustnessGate: z.string().min(1),
    latencyCostGate: z.string().min(1),
    decisionRule: z.string().min(1),
    stopConditions: z.string().min(1)
  }).strict(),
  realCallBudget: z.object({
    segments: z.number().int().positive(),
    groups: z.number().int().positive(),
    perTurnMaxCalls: z.number().int().positive(),
    indexBuildCalls: z.number().int().nonnegative(),
    expectedCalls: z.number().int().positive(),
    hardCap: z.number().int().positive(),
    order: z.array(z.enum(['A', 'B', 'C'])).length(3),
    stopReasonOnCap: z.string().min(1),
    optionalJudgeCalls: z.number().int().nonnegative(),
    judgeNote: z.string().min(1),
    costPolicy: z.string().min(1)
  }).strict(),
  feedbackToDevelopment: z.object({
    allowed: z.array(z.string().min(1)).min(1),
    withheld: z.array(z.string().min(1)).min(1)
  }).strict()
}).strict();

const annotationSchema = z.object({
  previousTopic: z.enum(['return', 'exchange']).nullable(),
  previousAspect: z.enum(['shipping_fee', 'application_window', 'item_condition']).nullable(),
  targetTopic: z.enum(['return', 'exchange']).nullable(),
  expectedAspect: z.enum(['shipping_fee', 'application_window', 'item_condition']).nullable(),
  expectedRewrite: z.string().min(1).nullable(),
  targetClauses: z.array(z.string().regex(/^faq-[a-z0-9-]+$/u)),
  necessaryFacts: z.array(z.string().min(1)),
  shouldClarify: z.boolean(),
  focusEffect: z.enum(['establish', 'clear_aspect', 'clear_all', 'none'])
}).strict();

const sampleSchema = z.object({
  id: z.string().regex(/^crh2-[a-z0-9-]+$/u),
  group: z.string().min(1),
  kind: z.literal('policy'),
  category: z.string().min(1),
  subset: z.literal('test'),
  dialogue: z.string().min(1).optional(),
  entry: z.enum(['policy', 'joint']),
  turn: z.number().int().min(1),
  targetTurn: z.boolean(),
  question: z.string().min(1),
  annotation: annotationSchema,
  expectation: z.object({
    response: z.enum(['answered', 'insufficient_evidence', 'business_flow', 'handoff']),
    evidenceIds: z.array(z.string()),
    keyFacts: z.array(z.string())
  }).strict()
}).strict();

const holdoutSchema = z.object({
  version: z.literal('contextual-rewrite-holdout-v2'),
  evaluationSet: z.literal('independent_holdout'),
  criteriaVersion: z.literal('contextual-rewrite-holdout-v2-criteria'),
  description: z.string().min(1),
  frozenAt: z.string().min(1),
  corpusVersion: z.string().min(1),
  corpusFingerprint: z.string().regex(/^[0-9a-f]{16}$/u),
  policyAspectVersion: z.string().min(1),
  authorization: z.object({
    realService: z.literal('NOT_AUTHORIZED'),
    judge: z.literal('NOT_AUTHORIZED'),
    threeGroupTotalBudget: z.literal('NOT_AUTHORIZED'),
    currentRound: z.literal('offline_preparation_only'),
    adoptionDecision: z.string().min(1)
  }).strict(),
  groups: z.array(z.object({
    id: z.string().min(1),
    purpose: z.string().min(1),
    targetTurnIds: z.array(z.string().min(1)),
    samples: z.array(sampleSchema).length(6)
  }).strict()).length(6)
}).strict();

const devSchema = z.object({
  groups: z.array(z.object({
    samples: z.array(z.object({
      question: z.string(),
      targetTurn: z.boolean()
    }))
  }))
});

const CRITERIA_PATH = 'scripts/eval/dataset/contextual-rewrite-holdout-v2-criteria.json';
const HOLDOUT_PATH = 'scripts/eval/dataset/contextual-rewrite-holdout-v2.json';
const DEV_PATH = 'scripts/eval/dataset/contextual-rewrite-v1.json';
const REAL_CUSTOMER_PATTERN = /1[3-9]\d{9}|\d{17}[\dXx]|SC-\d+|[\w.-]+@[\w.-]+\.\w+/u;
const GROUP_IDS = [
  'h1-normal-elliptical-followups',
  'h2-consecutive-followups',
  'h3-after-multi-policy-citations',
  'h4-inheritance-negatives',
  'h5-joint-product-policy',
  'h6-invalidation-and-exits'
] as const;

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}

describe('独立留出集 v2 冻结口径、预算与覆盖', () => {
  const criteria = criteriaSchema.parse(readJson(CRITERIA_PATH));
  const holdout = holdoutSchema.parse(readJson(HOLDOUT_PATH));
  const dev = devSchema.parse(readJson(DEV_PATH));
  const aspects = loadPolicyAspects();
  const samples = holdout.groups.flatMap((group) => group.samples);

  it('冻结 36 段与三类真机预算护栏，真实服务与裁判仍未授权', () => {
    expect(criteria.samplePlan.groups).toBe(6);
    expect(criteria.samplePlan.segmentsPerGroup).toBe(6);
    expect(criteria.samplePlan.totalSegments).toBe(36);
    expect(criteria.feedbackToDevelopment.withheld).toEqual(
      expect.arrayContaining(['question', 'answer', 'sampleId', 'perSampleRows'])
    );
    for (const metric of ['targetFirstCitationHit', 'citationPrecision', 'averageCitedClauses', 'rewriteTriggerRate']) {
      expect(criteria.metrics.additive).toContain(metric);
    }
    expect(criteria.metrics.judge).toContain('未校准');
    expect(criteria.adoptionCriteria.defaultKept).toContain('保留 A');
    expect(criteria.adoptionCriteria.robustnessGate).toContain('C 相对 B');
    expect(criteria.realCallBudget.hardCap).toBeLessThanOrEqual(criteria.authorization.hardCallCap);
    expect(criteria.realCallBudget.expectedCalls).toBeLessThanOrEqual(criteria.realCallBudget.hardCap);
    expect(criteria.realCallBudget.expectedCalls).toBeGreaterThan(0);
    expect(criteria.realCallBudget.order).toEqual(['A', 'B', 'C']);
    expect(holdout.authorization.realService).toBe('NOT_AUTHORIZED');
    expect(holdout.authorization.judge).toBe('NOT_AUTHORIZED');
    expect(holdout.authorization.threeGroupTotalBudget).toBe('NOT_AUTHORIZED');
    expect(holdout.authorization.currentRound).toBe('offline_preparation_only');
    expect(holdout.authorization.adoptionDecision).toContain('保留 A');
  });

  it('六组各 6 段结构唯一自洽，语料与映射版本和当前实现一致', () => {
    expect(holdout.groups.map((group) => group.id)).toEqual([...GROUP_IDS]);
    expect(samples).toHaveLength(36);
    expect(new Set(samples.map((sample) => sample.id)).size).toBe(36);
    expect(samples.every((sample) => sample.subset === 'test')).toBe(true);
    for (const group of holdout.groups) {
      const targets = group.samples.filter((sample) => sample.targetTurn).map((sample) => sample.id);
      expect(new Set(group.targetTurnIds)).toEqual(new Set(targets));
      expect(group.samples.every((sample) => sample.group === group.id)).toBe(true);
    }
    expect(aspects.ok).toBe(true);
    if (!aspects.ok) return;
    expect(holdout.corpusVersion).toBe(FAQ_CORPUS_VERSION);
    expect(holdout.corpusFingerprint).toBe(POLICY_INDEX.fingerprint);
    expect(holdout.policyAspectVersion).toBe(aspects.map.identity);
    const knownIds = new Set(FAQ_CORPUS.map((entry) => entry.id));
    for (const sample of samples) {
      for (const id of sample.annotation.targetClauses) {
        expect(knownIds.has(id), `${sample.id}: 条款 ${id} 不在当前语料`).toBe(true);
      }
      expect(sample.question).not.toMatch(REAL_CUSTOMER_PATTERN);
      expect(sample.annotation.necessaryFacts.join(' ')).not.toMatch(REAL_CUSTOMER_PATTERN);
      expect(sample.annotation.shouldClarify).toBe(sample.expectation.response === 'insufficient_evidence');
      if (sample.expectation.response === 'answered') {
        expect(sample.expectation.evidenceIds.length).toBeGreaterThan(0);
        for (const id of sample.expectation.evidenceIds) {
          expect(sample.annotation.targetClauses).toContain(id);
        }
      } else {
        expect(sample.expectation.evidenceIds).toEqual([]);
      }
    }
  });

  it('覆盖正常省略、多轮连续、多政策后追问、反例、联合与失效退出', () => {
    const groupOf = (id: string) => holdout.groups.find((group) => group.id === id)!;
    const h1 = groupOf('h1-normal-elliptical-followups');
    expect(h1.samples.filter((sample) => sample.targetTurn && sample.annotation.expectedRewrite !== null).length)
      .toBeGreaterThanOrEqual(2);

    const h2 = groupOf('h2-consecutive-followups');
    let consecutiveChains = 0;
    for (let index = 1; index < h2.samples.length; index += 1) {
      const previous = h2.samples[index - 1]!;
      const current = h2.samples[index]!;
      if (
        previous.targetTurn && current.targetTurn &&
        previous.annotation.expectedRewrite !== null && current.annotation.expectedRewrite !== null &&
        (previous.dialogue ?? h2.id) === (current.dialogue ?? h2.id) &&
        current.annotation.previousTopic === previous.annotation.targetTopic &&
        current.annotation.previousAspect === previous.annotation.expectedAspect
      ) {
        consecutiveChains += 1;
      }
    }
    expect(consecutiveChains).toBeGreaterThanOrEqual(1);

    const h3 = groupOf('h3-after-multi-policy-citations');
    const multiPolicyFollowups = h3.samples.filter((sample, index) => {
      if (index === 0 || !sample.targetTurn) return false;
      const previous = h3.samples[index - 1]!;
      const policyIds = [...new Set(previous.expectation.evidenceIds.filter((id) => id.startsWith('faq-')))];
      return previous.expectation.response === 'answered' && policyIds.length >= 2 &&
        sample.annotation.expectedRewrite === null &&
        sample.annotation.previousTopic === null && sample.annotation.previousAspect === null;
    });
    expect(multiPolicyFollowups.length).toBeGreaterThanOrEqual(1);

    const h4 = groupOf('h4-inheritance-negatives');
    expect(h4.samples.some((sample) =>
      sample.annotation.previousTopic !== null &&
      sample.annotation.targetTopic === sample.annotation.previousTopic &&
      sample.annotation.expectedRewrite === null)).toBe(true);
    expect(h4.samples.some((sample) =>
      sample.annotation.previousTopic === null &&
      sample.annotation.expectedRewrite === null &&
      sample.expectation.response === 'answered')).toBe(true);
    expect(h4.samples.some((sample) =>
      sample.annotation.expectedRewrite === null && sample.expectation.response === 'insufficient_evidence')).toBe(true);

    const h5 = groupOf('h5-joint-product-policy');
    expect(h5.samples.filter((sample) => sample.entry === 'joint').length).toBeGreaterThanOrEqual(2);
    expect(h5.samples.some((sample) =>
      sample.entry === 'joint' && sample.targetTurn && sample.annotation.expectedRewrite !== null)).toBe(true);

    const h6 = groupOf('h6-invalidation-and-exits');
    const categories = new Set(h6.samples.map((sample) => sample.category));
    expect(categories.has('cross_page_or_visitor')).toBe(true);
    expect(categories.has('expired_cleared_or_version_changed')).toBe(true);
    expect(h6.samples.some((sample) => sample.expectation.response === 'business_flow')).toBe(true);
    expect(h6.samples.some((sample) => sample.expectation.response === 'handoff')).toBe(true);

    const devTargetQuestions = new Set(
      dev.groups.flatMap((group) => group.samples)
        .filter((sample) => sample.targetTurn)
        .map((sample) => normalizeShortQuestion(sample.question))
    );
    expect(samples.some((sample) =>
      sample.targetTurn && !devTargetQuestions.has(normalizeShortQuestion(sample.question)))).toBe(true);
  });

  it('目标轮上下文、改写模板与上一轮有效锚点一致', () => {
    expect(aspects.ok).toBe(true);
    if (!aspects.ok) return;
    for (const group of holdout.groups) {
      for (const [index, sample] of group.samples.entries()) {
        if (!sample.targetTurn) continue;
        const previous = index > 0 ? group.samples[index - 1] : undefined;
        const sameDialogue = !!previous &&
          (sample.dialogue ?? group.id) === (previous.dialogue ?? group.id) &&
          !ISOLATION_CATEGORIES.has(sample.category);
        const policyIds = previous
          ? [...new Set(previous.expectation.evidenceIds.filter((id) => id.startsWith('faq-')))]
          : [];
        const previousClause = sameDialogue && previous!.expectation.response === 'answered' &&
          previous!.annotation.focusEffect === 'establish' && policyIds.length === 1
          ? aspects.map.lookupByClause(policyIds[0]!)
          : undefined;
        expect(sample.annotation.previousTopic, `${sample.id}: 上一轮主题流转不一致`)
          .toBe(previousClause?.topic ?? null);
        expect(sample.annotation.previousAspect, `${sample.id}: 上一轮维度流转不一致`)
          .toBe(previousClause?.aspect ?? null);
        if (sample.annotation.expectedRewrite !== null) {
          expect(sample.annotation.previousTopic).not.toBeNull();
          expect(sample.annotation.previousAspect).not.toBeNull();
          expect(sample.annotation.targetTopic).not.toBeNull();
          expect(sample.annotation.expectedAspect).toBe(sample.annotation.previousAspect);
          expect(sample.annotation.previousTopic).not.toBe(sample.annotation.targetTopic);
          const plan = planContextualQuery({
            question: sample.question,
            focus: {
              kind: sample.entry === 'joint' ? 'joint' : 'policy',
              corpusVersion: FAQ_CORPUS_VERSION,
              verifiedPolicyId: previousClause!.clauseId,
              policyAspectVersion: aspects.map.identity
            },
            assignedGroup: 'C',
            aspects: aspects.map,
            eligible: true
          });
          expect(plan.actualGroup, `${sample.id}: 预期重写未触发`).toBe('C');
          expect(plan.rewrittenQuestion, `${sample.id}: 改写问与模板不一致`).toBe(sample.annotation.expectedRewrite);
          expect(plan.targetClauseId).toBe(sample.annotation.targetClauses[0]);
        } else if (sample.annotation.previousTopic !== null && sample.annotation.previousAspect !== null) {
          const planned = planContextualQuery({
            question: sample.question,
            focus: {
              kind: sample.entry === 'joint' ? 'joint' : 'policy',
              corpusVersion: FAQ_CORPUS_VERSION,
              verifiedPolicyId: aspects.map.lookupByTopicAspect(
                sample.annotation.previousTopic,
                sample.annotation.previousAspect
              )!.clauseId,
              policyAspectVersion: aspects.map.identity
            },
            assignedGroup: 'C',
            aspects: aspects.map,
            eligible: true
          });
          expect(planned.actualGroup, `${sample.id}: 不应触发改写`).toBe('A');
          if (sample.annotation.targetTopic === sample.annotation.previousTopic) {
            expect(planned.skipReason).toBe('same_topic');
          }
        }
      }
    }
  });
});
