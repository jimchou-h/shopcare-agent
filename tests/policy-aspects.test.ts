import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION } from '../src/server/faq/corpus.js';
import {
  computePolicyAspectsFingerprint,
  loadPolicyAspects,
  parsePolicyAspects,
  POLICY_ASPECT_ERROR_CODES,
  PolicyAspectsError,
  policyAspectsFileSchema,
  type PolicyAspectsFile
} from '../src/server/policy/policy-aspects.js';

/**
 * 政策维度映射的加载、双向查表与损坏定位。
 *
 * 映射是外部 JSON：非法枚举、悬空 ID、重复条款、重复主题维度对、语料/指纹换版
 * 都必须返回稳定错误码并定位记录；运行期加载失败只返回错误结果，不抛给业务。
 */

const MAPPING_PATH = 'content/policies/policy-aspects.v1.json';

function validMapping(): PolicyAspectsFile {
  const raw = JSON.parse(readFileSync(MAPPING_PATH, 'utf8')) as unknown;
  return policyAspectsFileSchema.parse(raw);
}

function withFingerprint(file: PolicyAspectsFile): PolicyAspectsFile {
  const { fingerprint: _fingerprint, ...payload } = file;
  return { ...payload, fingerprint: computePolicyAspectsFingerprint(payload) };
}

function errorOf(raw: unknown, options?: { corpusVersion?: string; expectedVersion?: string }) {
  try {
    parsePolicyAspects(raw, options);
    return undefined;
  } catch (error) {
    expect(error).toBeInstanceOf(PolicyAspectsError);
    return error as PolicyAspectsError;
  }
}

describe('政策维度映射：有效加载与双向查询', () => {
  it('仓库映射通过校验，三对条款双向唯一且只含元数据', () => {
    const loaded = loadPolicyAspects({ expectedVersion: 'policy-aspects.v1' });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    const { map } = loaded;
    expect(map.version).toBe('policy-aspects.v1');
    expect(map.corpusVersion).toBe(FAQ_CORPUS_VERSION);
    expect(map.entries).toHaveLength(6);
    expect(map.identity).toBe(`policy-aspects.v1@${validMapping().fingerprint}`);

    const expected = [
      ['return', 'shipping_fee', 'faq-return-shipping'],
      ['exchange', 'shipping_fee', 'faq-exchange-shipping'],
      ['return', 'application_window', 'faq-return-window'],
      ['exchange', 'application_window', 'faq-exchange-window'],
      ['return', 'item_condition', 'faq-return-condition'],
      ['exchange', 'item_condition', 'faq-exchange-condition']
    ] as const;
    for (const [topic, aspect, clauseId] of expected) {
      expect(map.lookupByClause(clauseId)).toEqual({ topic, aspect, clauseId });
      expect(map.lookupByTopicAspect(topic, aspect)?.clauseId).toBe(clauseId);
    }
    // 未登记条款合法，查表返回 undefined 而不推导对应关系。
    expect(map.lookupByClause('faq-refund-partial')).toBeUndefined();
    expect(map.lookupByClause('faq-exchange-process')).toBeUndefined();
    const serialized = JSON.stringify(validMapping());
    expect(serialized).not.toContain('运费由商家承担');
    expect(serialized).not.toContain('签收商品之日起');
  });
});

describe('政策维度映射：损坏与换版定位', () => {
  it('悬空条款 ID 与主题错配定位到具体记录', () => {
    const dangling = validMapping();
    dangling.entries[0] = { ...dangling.entries[0]!, clauseId: 'faq-not-registered' };
    expect(errorOf(withFingerprint(dangling))).toMatchObject({
      code: POLICY_ASPECT_ERROR_CODES.DANGLING_CLAUSE,
      recordPath: 'entries[0]'
    });

    const mismatched = validMapping();
    mismatched.entries[0] = { ...mismatched.entries[0]!, topic: 'exchange' };
    expect(errorOf(withFingerprint(mismatched))).toMatchObject({
      code: POLICY_ASPECT_ERROR_CODES.TOPIC_MISMATCH,
      recordPath: 'entries[0]'
    });
  });

  it('同一条款多维度与同一主题维度多目标分别报稳定错误码', () => {
    const duplicateClause = validMapping();
    duplicateClause.entries.push({ ...duplicateClause.entries[0]!, aspect: 'item_condition' });
    expect(errorOf(withFingerprint(duplicateClause))).toMatchObject({
      code: POLICY_ASPECT_ERROR_CODES.DUPLICATE_CLAUSE,
      recordPath: 'entries[6]'
    });

    const duplicatePair = validMapping();
    duplicatePair.entries.push({
      topic: 'exchange', aspect: 'shipping_fee', clauseId: 'faq-exchange-process'
    });
    expect(errorOf(withFingerprint(duplicatePair))).toMatchObject({
      code: POLICY_ASPECT_ERROR_CODES.DUPLICATE_PAIR,
      recordPath: 'entries[6]'
    });
  });

  it('非法枚举、语料换版、映射换版与指纹不符均被拒绝', () => {
    const illegal = validMapping() as unknown as Record<string, unknown>;
    illegal.entries = [{ topic: 'refund', aspect: 'shipping_fee', clauseId: 'faq-return-shipping' }];
    expect(errorOf(illegal)).toMatchObject({
      code: POLICY_ASPECT_ERROR_CODES.SCHEMA_INVALID,
      recordPath: 'entries.0.topic'
    });

    expect(errorOf(validMapping(), { corpusVersion: '2027-01-01.1' })).toMatchObject({
      code: POLICY_ASPECT_ERROR_CODES.CORPUS_VERSION_MISMATCH,
      recordPath: 'corpusVersion'
    });
    expect(errorOf(validMapping(), { expectedVersion: 'policy-aspects.v2' })).toMatchObject({
      code: POLICY_ASPECT_ERROR_CODES.VERSION_MISMATCH,
      recordPath: 'version'
    });
    const corrupted = validMapping();
    corrupted.fingerprint = '0000000000000000';
    expect(errorOf(corrupted)).toMatchObject({
      code: POLICY_ASPECT_ERROR_CODES.FINGERPRINT_MISMATCH,
      recordPath: 'fingerprint'
    });
  });

  it('运行期加载失败不抛异常，返回可诊断的稳定错误码', () => {
    const missing = loadPolicyAspects({ path: 'content/policies/not-exists.v1.json' });
    expect(missing).toMatchObject({
      ok: false,
      code: POLICY_ASPECT_ERROR_CODES.FILE_MISSING
    });
    const unknownIds = loadPolicyAspects({ knownEntries: FAQ_CORPUS.filter((entry) => entry.id !== 'faq-return-shipping') });
    expect(unknownIds).toMatchObject({
      ok: false,
      code: POLICY_ASPECT_ERROR_CODES.DANGLING_CLAUSE,
      recordPath: 'entries[0]'
    });
  });
});
