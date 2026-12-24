import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION, POLICY_INDEX } from '../src/server/faq/corpus.js';
import { loadPolicyAspects, POLICY_ASPECTS } from '../src/server/policy/policy-aspects.js';

/**
 * 公开上下文改写样例集与冻结基线的外部输入校验。
 *
 * 数据集属于外部文件：从 unknown 经 strict schema 解析，再核对与当前语料、映射、
 * 模板之间的一致性；任何条款 ID 漂移或标注冲突都在测试里直接定位。
 */

const annotationSchema = z
  .object({
    previousTopic: z.enum(['return', 'exchange']).nullable(),
    previousAspect: z.enum(POLICY_ASPECTS).nullable(),
    targetTopic: z.enum(['return', 'exchange']).nullable(),
    expectedAspect: z.enum(POLICY_ASPECTS).nullable(),
    expectedRewrite: z.string().min(1).nullable(),
    targetClauses: z.array(z.string().regex(/^faq-[a-z0-9-]+$/u)),
    necessaryFacts: z.array(z.string().min(1)),
    shouldClarify: z.boolean(),
    focusEffect: z.enum(['establish', 'clear_aspect', 'clear_all', 'none'])
  })
  .strict();

const sampleSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/u),
    group: z.string().min(1),
    kind: z.literal('policy'),
    category: z.string().min(1),
    subset: z.enum(['dev', 'test']),
    dialogue: z.string().min(1).optional(),
    entry: z.enum(['policy', 'joint']),
    turn: z.number().int().min(1),
    targetTurn: z.boolean(),
    question: z.string().min(1),
    annotation: annotationSchema,
    expectation: z
      .object({
        response: z.enum(['answered', 'insufficient_evidence', 'business_flow', 'handoff']),
        evidenceIds: z.array(z.string()),
        keyFacts: z.array(z.string())
      })
      .strict()
  })
  .strict();

const datasetSchema = z
  .object({
    version: z.literal('contextual-rewrite-v1'),
    description: z.string().min(1),
    corpusVersion: z.string().min(1),
    policyAspectVersion: z.string().min(1),
    groups: z
      .array(
        z
          .object({
            id: z.string().min(1),
            purpose: z.string().min(1),
            targetTurnIds: z.array(z.string().min(1)),
            samples: z.array(sampleSchema).length(6)
          })
          .strict()
      )
      .length(5)
  })
  .strict();

const baselineSchema = z
  .object({
    version: z.literal('contextual-rewrite-baseline-v1'),
    recordedAt: z.string().min(1),
    description: z.string().min(1),
    corpusVersion: z.string().min(1),
    corpusFingerprint: z.string().regex(/^[0-9a-f]{16}$/u),
    policyAspectVersion: z.string().min(1),
    fixedDouble: z.string().min(1),
    cacheInitialState: z.string().min(1),
    calls: z.object({
      classify: z.number().int().nonnegative(),
      generate: z.number().int().nonnegative(),
      rerank: z.number().int().nonnegative(),
      queryEmbedding: z.number().int().nonnegative(),
      documentEmbedding: z.number().int().nonnegative()
    }).strict(),
    httpOrigin: z.string().min(1),
    questions: z.array(z.unknown()).length(6)
  })
  .passthrough();

const REWRITE_TEMPLATE: Record<string, (topic: string) => string> = {
  shipping_fee: (topic) => `${topic === 'return' ? '退货' : '换货'}运费由谁承担？`,
  application_window: (topic) => `${topic === 'return' ? '退货' : '换货'}申请期限是多久？`,
  item_condition: (topic) => `${topic === 'return' ? '退货' : '换货'}商品需要满足什么条件？`
};

/** 公开数据禁止混入真实顾客标识：手机号、身份证号、订单号与邮箱。 */
const REAL_CUSTOMER_PATTERN = /1[3-9]\d{9}|\d{17}[\dXx]|SC-\d+|[\w.-]+@[\w.-]+\.\w+/u;

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}

const DATASET_PATH = 'scripts/eval/dataset/contextual-rewrite-v1.json';
const BASELINE_PATH = 'scripts/eval/dataset/contextual-rewrite-baseline-v1.json';

describe('上下文改写公开样例集：结构、标注与语料一致性', () => {
  const parsed = datasetSchema.parse(readJson(DATASET_PATH));
  const knownIds = new Set(FAQ_CORPUS.map((entry) => entry.id));
  const aspects = loadPolicyAspects();
  const allSamples = parsed.groups.flatMap((group) => group.samples);

  it('冻结 5 组各 6 段共 30 段，ID 与预标目标轮唯一且自洽', () => {
    expect(parsed.groups).toHaveLength(5);
    expect(allSamples).toHaveLength(30);
    expect(new Set(allSamples.map((sample) => sample.id)).size).toBe(30);
    for (const group of parsed.groups) {
      expect(group.samples.every((sample) => sample.group === group.id)).toBe(true);
      expect(group.samples.every((sample) => sample.turn >= 1)).toBe(true);
      const targets = group.samples.filter((sample) => sample.targetTurn).map((sample) => sample.id);
      expect(new Set(group.targetTurnIds)).toEqual(new Set(targets));
      expect(group.targetTurnIds.length).toBeGreaterThan(0);
    }
    // 同一短问在三个不同已核验维度下应对应不同目标条款。
    const shortFollowups = allSamples.filter(
      (sample) => sample.question === '那换货呢？' && sample.annotation.expectedRewrite
    );
    expect(new Set(shortFollowups.map((sample) => sample.annotation.targetClauses[0])).size).toBeGreaterThanOrEqual(2);
  });

  it('入口、预期维度、目标条款、必要事实与应澄清标注齐全且自洽', () => {
    expect(parsed.corpusVersion).toBe(FAQ_CORPUS_VERSION);
    expect(aspects.ok).toBe(true);
    if (!aspects.ok) return;

    for (const sample of allSamples) {
      const { annotation, expectation } = sample;
      expect(sample.entry).toMatch(/^(policy|joint)$/u);
      for (const id of annotation.targetClauses) {
        expect(knownIds.has(id), `${sample.id}: 条款 ${id} 不在语料中`).toBe(true);
      }
      for (const id of expectation.evidenceIds) {
        expect(annotation.targetClauses).toContain(id);
      }
      expect(annotation.shouldClarify).toBe(expectation.response === 'insufficient_evidence');
      if (expectation.response === 'answered') {
        expect(annotation.necessaryFacts.length).toBeGreaterThan(0);
      }
      expect(sample.question).not.toMatch(REAL_CUSTOMER_PATTERN);
      expect(annotation.necessaryFacts.join(' ')).not.toMatch(REAL_CUSTOMER_PATTERN);

      const rewrite = annotation.expectedRewrite;
      if (rewrite) {
        expect(annotation.expectedAspect).not.toBeNull();
        expect(annotation.targetTopic).not.toBeNull();
        expect(annotation.previousTopic).not.toBeNull();
        expect(annotation.previousTopic).not.toBe(annotation.targetTopic);
        expect(annotation.previousAspect).toBe(annotation.expectedAspect);
        expect(annotation.targetClauses).toHaveLength(1);
        const mapped = aspects.map.lookupByTopicAspect(
          annotation.targetTopic!,
          annotation.expectedAspect!
        );
        expect(mapped?.clauseId, `${sample.id}: 目标维度映射缺失`).toBe(annotation.targetClauses[0]);
        expect(rewrite).toBe(REWRITE_TEMPLATE[annotation.expectedAspect!]!(annotation.targetTopic!));
      }
    }
  });

  it('映射版本与语料指纹与冻结基线一致', () => {
    const baseline = baselineSchema.parse(readJson(BASELINE_PATH));
    expect(parsed.policyAspectVersion).toBe(baseline.policyAspectVersion);
    expect(baseline.corpusVersion).toBe(FAQ_CORPUS_VERSION);
    expect(baseline.corpusFingerprint).toBe(POLICY_INDEX.fingerprint);
    expect(aspects.ok ? aspects.map.identity : undefined).toBe(parsed.policyAspectVersion);
  });

  it('目标轮标注的上一轮主题等于同对话上一轮 answered 后的实际主题', () => {
    expect(aspects.ok).toBe(true);
    if (!aspects.ok) return;
    const isolationCategories = new Set(['cross_page_or_visitor', 'expired_cleared_or_version_changed']);
    for (const group of parsed.groups) {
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
        if (mapped && previous!.annotation.focusEffect === 'establish') {
          expect(sample.annotation.previousAspect, `${sample.id}: 上一轮维度流转不一致`).toBe(mapped.aspect);
        }
      }
    }
    // 同义变体各自从自己的 setup 轮开始；连续同主题追问单独标注不改写。
    const variants = allSamples.filter((sample) => sample.category === 'elliptical_variant');
    expect(variants.map((sample) => sample.id)).toContain('cr-g2-02');
    expect(variants.map((sample) => sample.id)).toContain('cr-g2-03');
    const sameTopicBoundary = allSamples.find((sample) => sample.id === 'cr-g2-05');
    expect(sameTopicBoundary?.annotation.previousTopic).toBe('exchange');
    expect(sameTopicBoundary?.annotation.expectedRewrite).toBeNull();
  });
});
