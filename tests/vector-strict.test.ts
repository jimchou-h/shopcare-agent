import { describe, expect, it } from 'vitest';
import {
  classifyVectorStrictCase,
  parseVectorStrictArgs,
  runVectorStrictEvaluation,
  VECTOR_STRICT_GROUPS,
  type VectorStrictObservation
} from '../scripts/eval/vector-strict';
import type { OnlineVectorMeta } from '../src/server/faq/policy-vectors/online';

const baseObservation = {
  httpStatus: 200,
  status: 'answered',
  cacheHit: false,
  directAnswer: false
} satisfies Omit<VectorStrictObservation, 'vector'>;

describe('add-vector-store D · 严格向量评测', () => {
  it('fixture 模式对七组同一固定样例逐组报告分母，且真实 Milvus 未执行不冒充成功', async () => {
    const report = await runVectorStrictEvaluation();
    expect(report.version).toBe('vector-strict-v1');
    expect(report.mode).toBe('fixture');
    // 替身只证明编排与判据；报告必须显式标明 stub，不能当作真实服务证据。
    expect(report.backendEvidence).toBe('stub');
    expect(report.selectedBackend).toBe('milvus');
    expect(report.totals.planned).toBe(VECTOR_STRICT_GROUPS.length);
    expect(report.totals.passed + report.totals.failed + report.totals.notExecuted).toBe(
      report.totals.planned
    );
    for (const spec of VECTOR_STRICT_GROUPS) {
      const summary = report.groups[spec.group];
      expect(summary.planned, spec.group).toBe(1);
      expect(summary.passed + summary.failed + summary.notExecuted, spec.group).toBe(1);
    }

    expect(report.groups.milvus_success).toMatchObject({ passed: 1, failed: 0, notExecuted: 0 });
    expect(report.groups.empty_candidates).toMatchObject({ passed: 1, failed: 0, notExecuted: 0 });
    expect(report.groups.milvus_unavailable).toMatchObject({ passed: 0, failed: 1, notExecuted: 0 });
    expect(report.groups.milvus_binding_mismatch).toMatchObject({
      passed: 0,
      failed: 1,
      notExecuted: 0
    });
    expect(report.groups.bm25_only).toMatchObject({ passed: 0, failed: 0, notExecuted: 1 });
    expect(report.groups.direct_answer).toMatchObject({ passed: 0, failed: 0, notExecuted: 1 });
    expect(report.groups.warm_cache).toMatchObject({ passed: 0, failed: 0, notExecuted: 1 });
    expect(report.groups.warm_cache.reasons).toContain('cache_hit');
    expect(report.groups.milvus_binding_mismatch.reasons).toContain('fingerprint_mismatch');
    expect(report.groups.milvus_unavailable.reasons.join(' ')).toBeTruthy();
    expect(report.mismatches).toEqual([]);
    expect(report.exitCode).toBe(0);

    const byGroup = new Map(report.cases.map((entry) => [entry.group, entry]));
    expect(byGroup.get('milvus_success')).toMatchObject({
      result: 'passed',
      actualBackend: 'milvus',
      executed: true,
      encodeCalls: 1,
      searchCalls: 1
    });
    expect(byGroup.get('empty_candidates')).toMatchObject({
      result: 'passed',
      actualBackend: 'milvus',
      executed: true,
      searchCalls: 1
    });
    // 故障组保留失败分母与稳定原因，不能把降级或缓存计作成功。
    expect(byGroup.get('milvus_unavailable')).toMatchObject({
      result: 'failed',
      actualBackend: 'bm25',
      executed: false,
      encodeCalls: 0,
      searchCalls: 0
    });
    expect(byGroup.get('milvus_binding_mismatch')).toMatchObject({
      result: 'failed',
      actualBackend: 'bm25',
      executed: false
    });
    expect(byGroup.get('bm25_only')).toMatchObject({
      result: 'not_executed',
      actualBackend: 'none',
      encodeCalls: 0,
      searchCalls: 0
    });
    expect(byGroup.get('direct_answer')).toMatchObject({
      result: 'not_executed',
      actualBackend: 'none',
      encodeCalls: 0,
      searchCalls: 0
    });
    expect(byGroup.get('warm_cache')).toMatchObject({
      result: 'not_executed',
      actualBackend: 'none',
      encodeCalls: 0,
      searchCalls: 0
    });
  }, 60_000);

  it('显式 service 模式缺少真实 Milvus 时严格判失败并非零退出，不用 Memory 顶替', async () => {
    const report = await runVectorStrictEvaluation({ mode: 'service', env: { CHAT_MODE: 'deepseek' } });
    expect(report.mode).toBe('service');
    expect(report.backendEvidence).toBe('service');
    expect(report.exitCode).toBe(1);
    expect(report.mismatches).toContain('milvus_success-1');
    expect(report.mismatches).toContain('empty_candidates-1');
    expect(report.groups.milvus_success).toMatchObject({ passed: 0, failed: 1 });
    expect(report.groups.milvus_success.reasons.join(' ')).not.toContain('ok');
    const success = report.cases.find((entry) => entry.group === 'milvus_success')!;
    expect(success.result).toBe('failed');
    expect(success.actualBackend).not.toBe('milvus');
    expect(success.matched).toBe(false);
  }, 60_000);

  it('合成报告判据：真实 Milvus 成功与合法空候选通过，降级、缓存、直答和错后端不可冒充', () => {
    const milvusOk: OnlineVectorMeta = {
      backend: 'milvus',
      actualBackend: 'milvus',
      bindingId: 'pub_0123456789abcdef',
      indexType: 'FLAT',
      encodeCalls: 1,
      searchCalls: 1,
      result: 'ok'
    };
    expect(
      classifyVectorStrictCase('milvus_success', { ...baseObservation, vector: milvusOk })
    ).toMatchObject({ result: 'passed', matched: true, executed: true });
    expect(
      classifyVectorStrictCase('empty_candidates', {
        ...baseObservation,
        status: 'insufficient_evidence',
        vector: { ...milvusOk, candidateCount: 0, rawHitCount: 0 }
      })
    ).toMatchObject({ result: 'passed', matched: true });
    expect(
      classifyVectorStrictCase('empty_candidates', {
        ...baseObservation,
        vector: { ...milvusOk, candidateCount: 2 }
      })
    ).toMatchObject({ result: 'failed', matched: false, reason: 'expected_empty_candidates' });
    // 缺少 candidateCount 表示没有观察到候选结算，不能视作合法空结果。
    expect(
      classifyVectorStrictCase('empty_candidates', {
        ...baseObservation,
        vector: { ...milvusOk, rawHitCount: 0 }
      })
    ).toMatchObject({ result: 'failed', matched: false, reason: 'candidate_count_missing' });

    const bm25Fallback: OnlineVectorMeta = {
      backend: 'milvus',
      actualBackend: 'bm25',
      encodeCalls: 1,
      searchCalls: 0,
      result: 'degraded',
      failure: 'vector_store_unavailable'
    };
    expect(
      classifyVectorStrictCase('milvus_success', { ...baseObservation, vector: bm25Fallback })
    ).toMatchObject({ result: 'failed', matched: false, reason: 'vector_store_unavailable' });
    const memoryBackend: OnlineVectorMeta = {
      backend: 'memory',
      actualBackend: 'memory',
      encodeCalls: 1,
      searchCalls: 1,
      result: 'ok'
    };
    expect(
      classifyVectorStrictCase('milvus_unavailable', { ...baseObservation, vector: bm25Fallback })
    ).toMatchObject({ result: 'failed', matched: true, reason: 'vector_store_unavailable' });
    // 故障组若真实执行成功，不得记 passed，且必须暴露为与预期不匹配。
    expect(
      classifyVectorStrictCase('milvus_unavailable', { ...baseObservation, vector: milvusOk })
    ).toMatchObject({ result: 'failed', matched: false, reason: 'unexpected_vector_success' });
    expect(
      classifyVectorStrictCase('milvus_binding_mismatch', {
        ...baseObservation,
        vector: milvusOk
      })
    ).toMatchObject({ result: 'failed', matched: false, reason: 'unexpected_vector_success' });
    expect(
      classifyVectorStrictCase('milvus_unavailable', {
        ...baseObservation,
        vector: memoryBackend
      })
    ).toMatchObject({ result: 'failed', matched: false, reason: 'unexpected_vector_success' });
    expect(
      classifyVectorStrictCase('milvus_success', { ...baseObservation, vector: memoryBackend })
    ).toMatchObject({ result: 'failed', matched: false });

    // 故障组缺少向量观测，或被缓存/直答跳过，均无真实故障证据，不能记匹配。
    expect(classifyVectorStrictCase('milvus_unavailable', baseObservation)).toMatchObject({
      result: 'failed',
      matched: false,
      reason: 'vector_not_reached'
    });
    expect(
      classifyVectorStrictCase('milvus_unavailable', {
        ...baseObservation,
        vector: bm25Fallback,
        cacheHit: true
      })
    ).toMatchObject({ result: 'failed', matched: false, reason: 'cache_not_fault' });
    expect(
      classifyVectorStrictCase('milvus_binding_mismatch', {
        ...baseObservation,
        vector: bm25Fallback,
        directAnswer: true
      })
    ).toMatchObject({ result: 'failed', matched: false, reason: 'direct_not_fault' });
    expect(
      classifyVectorStrictCase('milvus_binding_mismatch', {
        ...baseObservation,
        vector: bm25Fallback
      })
    ).toMatchObject({ result: 'failed', matched: false, reason: 'vector_store_unavailable' });
    expect(
      classifyVectorStrictCase('milvus_binding_mismatch', {
        ...baseObservation,
        vector: { ...bm25Fallback, failure: 'fingerprint_mismatch' }
      })
    ).toMatchObject({ result: 'failed', matched: true, reason: 'fingerprint_mismatch' });

    const skipped: OnlineVectorMeta = {
      backend: 'milvus',
      actualBackend: 'none',
      encodeCalls: 0,
      searchCalls: 0,
      result: 'skipped'
    };
    expect(
      classifyVectorStrictCase('warm_cache', {
        ...baseObservation,
        vector: skipped,
        cacheHit: true
      })
    ).toMatchObject({ result: 'not_executed', matched: true, reason: 'cache_hit' });
    expect(
      classifyVectorStrictCase('warm_cache', { ...baseObservation, vector: skipped })
    ).toMatchObject({ result: 'failed', matched: false, reason: 'cache_not_hit' });
    expect(
      classifyVectorStrictCase('direct_answer', {
        ...baseObservation,
        vector: skipped,
        directAnswer: true
      })
    ).toMatchObject({ result: 'not_executed', matched: true, reason: 'direct_answer' });
    expect(
      classifyVectorStrictCase('bm25_only', {
        ...baseObservation,
        vector: skipped,
        route: 'bm25'
      })
    ).toMatchObject({ result: 'not_executed', matched: true, reason: 'bm25_only' });
    expect(
      classifyVectorStrictCase('bm25_only', {
        ...baseObservation,
        vector: skipped,
        route: 'vector'
      })
    ).toMatchObject({ result: 'failed', matched: false, reason: 'bm25_not_observed' });
    expect(
      classifyVectorStrictCase('bm25_only', { ...baseObservation, vector: milvusOk, route: 'bm25' })
    ).toMatchObject({ result: 'failed', matched: false, reason: 'unexpected_vector_execution' });
    expect(
      classifyVectorStrictCase('milvus_success', {
        ...baseObservation,
        vector: milvusOk,
        cacheHit: true
      })
    ).toMatchObject({ result: 'failed', matched: false, reason: 'cache_not_vector' });
  });

  it('参数解析默认离线 fixture，拒绝未知模式与未知参数', () => {
    expect(parseVectorStrictArgs([])).toEqual({ mode: 'fixture' });
    expect(parseVectorStrictArgs(['--mode=service', '--out=reports/x.json'])).toEqual({
      mode: 'service',
      out: 'reports/x.json'
    });
    expect(() => parseVectorStrictArgs(['--mode=real'])).toThrow(/mode/);
    expect(() => parseVectorStrictArgs(['--profile=expanded-v1'])).toThrow(/未知参数/);
  });
});
