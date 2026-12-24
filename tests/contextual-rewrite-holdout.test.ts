import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION, POLICY_INDEX } from '../src/server/faq/corpus.js';
import { loadPolicyAspects } from '../src/server/policy/policy-aspects.js';
import { normalizeShortQuestion, planContextualQuery } from '../src/server/policy/contextual-query-rewrite.js';

/** 独立留出集只做离线冻结校验：开发侧不得读取答题正文，也不得据此切换生产默认。 */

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
  id: z.string().regex(/^crh-[a-z0-9-]+$/u),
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
  version: z.literal('contextual-rewrite-holdout-v1'),
  evaluationSet: z.literal('independent_holdout'),
  description: z.string().min(1),
  frozenAt: z.string().min(1),
  corpusVersion: z.string().min(1),
  corpusFingerprint: z.string().regex(/^[0-9a-f]{16}$/u),
  policyAspectVersion: z.string().min(1),
  fixedCriteria: z.object({
    scorer: z.string().min(1),
    denominators: z.string().min(1),
    aggregation: z.string().min(1),
    failureCategories: z.array(z.string().min(1)).min(1),
    budgets: z.string().min(1),
    rrfWeights: z.string().min(1)
  }).strict(),
  authorization: z.object({
    realService: z.literal('NOT_AUTHORIZED'),
    threeGroupTotalBudget: z.literal('NOT_AUTHORIZED'),
    currentRound: z.literal('offline_preparation_only'),
    adoptionDecision: z.string().min(1)
  }).strict(),
  feedbackPolicy: z.object({
    toDevelopmentSide: z.array(z.string().min(1)).min(1),
    withheld: z.array(z.string().min(1)).min(1)
  }).strict(),
  groups: z.array(z.object({
    id: z.string().min(1),
    purpose: z.string().min(1),
    targetTurnIds: z.array(z.string().min(1)),
    samples: z.array(sampleSchema).length(6)
  }).strict()).length(5)
}).strict();

const devSchema = z.object({
  groups: z.array(z.object({
    samples: z.array(z.object({ question: z.string(), targetTurn: z.boolean() }))
  }))
});

const HOLDOUT_PATH = 'scripts/eval/dataset/contextual-rewrite-holdout-v1.json';
const DEV_PATH = 'scripts/eval/dataset/contextual-rewrite-v1.json';
const REAL_CUSTOMER_PATTERN = /1[3-9]\d{9}|\d{17}[\dXx]|SC-\d+|[\w.-]+@[\w.-]+\.\w+/u;

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}

describe('上下文改写独立留出集：版本、授权与冻结判据', () => {
  const holdout = holdoutSchema.parse(readJson(HOLDOUT_PATH));
  const dev = devSchema.parse(readJson(DEV_PATH));
  const samples = holdout.groups.flatMap((group) => group.samples);

  it('冻结 5 组各 6 段共 30 段，ID、分组与目标轮唯一且自洽', () => {
    expect(holdout.groups).toHaveLength(5);
    expect(samples).toHaveLength(30);
    expect(new Set(samples.map((sample) => sample.id)).size).toBe(30);
    expect(samples.every((sample) => sample.subset === 'test')).toBe(true);
    for (const group of holdout.groups) {
      const targets = group.samples.filter((sample) => sample.targetTurn).map((sample) => sample.id);
      expect(new Set(group.targetTurnIds)).toEqual(new Set(targets));
      expect(group.samples.every((sample) => sample.group === group.id)).toBe(true);
    }
  });

  it('语料、映射指纹与版本与当前实现一致，答案不含真实顾客标识', () => {
    const aspects = loadPolicyAspects();
    expect(aspects.ok).toBe(true);
    expect(holdout.corpusVersion).toBe(FAQ_CORPUS_VERSION);
    expect(holdout.corpusFingerprint).toBe(POLICY_INDEX.fingerprint);
    expect(holdout.policyAspectVersion).toBe(aspects.ok ? aspects.map.identity : '');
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

  it('未知追问问法与公开开发集目标轮不重合，改写由生产槽位模板唯一决定', () => {
    const aspects = loadPolicyAspects();
    expect(aspects.ok).toBe(true);
    if (!aspects.ok) return;
    const devTargetQuestions = new Set(
      dev.groups.flatMap((group) => group.samples)
        .filter((sample) => sample.targetTurn)
        .map((sample) => normalizeShortQuestion(sample.question))
    );
    for (const sample of samples.filter((item) => item.targetTurn)) {
      expect(devTargetQuestions.has(normalizeShortQuestion(sample.question)), `${sample.id}: 目标问法与开发集重合`).toBe(false);
      const { previousTopic, previousAspect, targetTopic, expectedAspect, expectedRewrite } = sample.annotation;
      expect(previousTopic).not.toBeNull();
      expect(previousAspect).not.toBeNull();
      expect(targetTopic).not.toBeNull();
      expect(expectedAspect).not.toBeNull();
      expect(previousTopic).not.toBe(targetTopic);
      const previousClause = aspects.map.lookupByTopicAspect(previousTopic!, previousAspect!);
      const targetClause = aspects.map.lookupByTopicAspect(targetTopic!, expectedAspect!);
      expect(previousClause).toBeDefined();
      expect(targetClause?.clauseId).toBe(sample.annotation.targetClauses[0]);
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
      expect(plan.actualGroup, `${sample.id}: 未触发改写`).toBe('C');
      expect(plan.rewrittenQuestion, `${sample.id}: 改写问不一致`).toBe(expectedRewrite);
      expect(plan.targetClauseId).toBe(targetClause!.clauseId);
    }
  });

  it('目标轮上一轮主题与所在对话中上一轮 answered 后的实际主题一致', () => {
    const aspects = loadPolicyAspects();
    expect(aspects.ok).toBe(true);
    if (!aspects.ok) return;
    const isolationCategories = new Set(['cross_page_or_visitor', 'expired_cleared_or_version_changed']);
    for (const group of holdout.groups) {
      for (const [index, sample] of group.samples.entries()) {
        if (!sample.targetTurn) continue;
        const previous = group.samples[index - 1];
        const sameDialogue = !!previous &&
          (sample.dialogue ?? group.id) === (previous.dialogue ?? group.id) &&
          !isolationCategories.has(previous.category);
        const clauseId = sameDialogue && previous!.expectation.response === 'answered'
          ? previous!.expectation.evidenceIds[0]
          : undefined;
        const mapped = clauseId ? aspects.map.lookupByClause(clauseId) : undefined;
        const actualTopic = mapped && previous!.annotation.focusEffect === 'establish' ? mapped.topic : null;
        expect(sample.annotation.previousTopic, `${sample.id}: 上一轮主题流转不一致`).toBe(actualTopic);
      }
    }
  });

  it('真实服务与三组预算未授权，开发侧只接收版本、分母、聚合与失败类别', () => {
    expect(holdout.authorization.realService).toBe('NOT_AUTHORIZED');
    expect(holdout.authorization.threeGroupTotalBudget).toBe('NOT_AUTHORIZED');
    expect(holdout.authorization.currentRound).toBe('offline_preparation_only');
    expect(holdout.authorization.adoptionDecision).toContain('保留 A');
    expect(new Set(holdout.feedbackPolicy.toDevelopmentSide)).toEqual(
      new Set(['version', 'denominators', 'aggregation', 'failureCategories'])
    );
    expect(holdout.feedbackPolicy.withheld).toContain('question');
    expect(holdout.feedbackPolicy.withheld).toContain('answer');
    expect(holdout.fixedCriteria.failureCategories).toContain('recall_miss');
    expect(holdout.fixedCriteria.failureCategories).toContain('upstream_error');
  });
});
