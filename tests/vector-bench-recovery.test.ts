import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildProtocol } from '../scripts/bench/vector-plan';
import { loadBenchRecovery, verifyRecoveredQueries } from '../scripts/bench/vector-recovery';
import { persistJson, runBenchmark } from '../scripts/bench/vector-run';
import { fingerprintBenchIndex } from '../scripts/bench/vector-score';
import { removeTempDir } from './support/temp';

describe('基准记录原子替换', () => {
  it('共享锁短暂挡住替换时保留旧报告并重试', async () => {
    const temporary = await mkdtemp(join(tmpdir(), 'shopcare-bench-persist-'));
    const path = join(temporary, 'run.json');
    await writeFile(path, '{"state":"old"}');
    const replace = vi.fn<typeof rename>().mockRejectedValueOnce(Object.assign(new Error(), { code: 'EPERM' }))
      .mockImplementation(rename);
    try {
      await persistJson(path, { state: 'new' }, replace);
      expect(replace).toHaveBeenCalledTimes(2);
      expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ state: 'new' });
    } finally {
      removeTempDir(temporary);
    }
  });

  it('保留非重试文件错误稳定码，原报告仍可读', async () => {
    const temporary = await mkdtemp(join(tmpdir(), 'shopcare-bench-persist-'));
    const path = join(temporary, 'run.json');
    await writeFile(path, '{"state":"old"}');
    const replace = vi.fn<typeof rename>().mockRejectedValue(Object.assign(new Error('private path'), { code: 'ENOSPC' }));
    try {
      await expect(persistJson(path, { state: 'new' }, replace)).rejects.toThrow('bench_persist_rename_enospc');
      expect(replace).toHaveBeenCalledTimes(1);
      expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ state: 'old' });
    } finally {
      removeTempDir(temporary);
    }
  });
});

it('归档后的基准源码清单包含冻结设计与批准的规格增量', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'shopcare-bench-archive-'));
  const directory = join(temporary, 'run');
  const runId = '0123456789abcdef';
  const archive = 'openspec/changes/archive/2026-12-27-benchmark-vector-store';
  const archivedPaths = [`${archive}/design.md`, `${archive}/specs/vector-store-benchmark/spec.md`];
  try {
    // 已取消的运行发布真实候选清单，然后在启动专用数据库之前停止。
    const signal = AbortSignal.abort();
    const run = await runBenchmark(directory, runId, { kind: 'run', profile: 'smoke' }, signal);
    expect(run.errors).toEqual(['bench_interrupted']);
    expect(run.instance).toBeUndefined();
    const sources = JSON.parse(await readFile(join(directory, 'sources.json'), 'utf8')) as {
      files: Array<{ path: string; sha256: string }>;
    };
    await Promise.all(archivedPaths.map(async (path) => {
      const sha256 = createHash('sha256').update(await readFile(path)).digest('hex');
      expect(sources.files.find((source) => source.path === path)?.sha256, path).toBe(sha256);
    }));
  } finally {
    removeTempDir(temporary);
  }
});

it('补跑使用旧锁与同源计量源码，拒绝锁替换、漏轮和题序变更', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'shopcare-bench-recovery-'));
  const runId = '0123456789abcdef';
  const plan = buildProtocol('standard');
  const fingerprint = 'a'.repeat(64);
  const files = [{ path: 'scripts/bench/vector-data.ts', sha256: fingerprint }];
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  const source = { head: 'fixture', aggregateSha256: hash(JSON.stringify(files)), files };
  const index = { m: 16, efConstruction: 200, ef: 32 };
  const lock = {
    index,
    qualified: true,
    recall: 0.98,
    medianP95Ms: 12,
    indexFingerprint: fingerprintBenchIndex({ size: 100_000, dimension: plan.dimension, fingerprint }, 'hnsw_m16_ec200_ef32'),
    lockedAt: '2026-12-26T12:00:00.000Z',
    tuningPhysicalName: `bench_${runId}_n100000_tuning_hnsw_m16`
  };
  const query = { group: 'holdout' as const, count: 1, fingerprint, queryIds: ['q1'], truthPath: 'inputs/10000/holdout-truth.json' };
  const dataset = { dimensions: plan.dimension, seed: plan.seed, fingerprint, querySets: [query] };
  const rounds = Array.from({ length: plan.repeats }, (_, repeat) => plan.concurrency.flatMap((concurrency) =>
    [{ kind: 'memory' }, { kind: 'flat' }, { kind: 'hnsw', ...index }].map((value) => ({
      repeat: repeat + 1,
      concurrency,
      size: 100_000,
      group: 'holdout',
      status: 'complete',
      index: value,
      problems: [],
      summary: { complete: true, planned: 1_000, succeeded: 1_000, denominator: 5_000 }
    })))).flat();
  const report = { scales: [{ size: 100_000, complete: true, exactBaseline: 'consistent' }], rounds };
  async function write(file: string, value: unknown) {
    await writeFile(join(temporary, file), JSON.stringify(value));
  }

  try {
    await mkdir(join(temporary, 'inputs', '10000'), { recursive: true });
    await write('sources.json', source);
    await write('run.json', {
      runId,
      profile: 'standard',
      status: 'incomplete',
      plan,
      cleanup: { status: 'cleaned' },
      source: { ...source, fileCount: files.length },
      candidateLock: lock,
      datasets: [{ ...dataset, size: 100_000 }, { ...dataset, size: 10_000 }]
    });
    await write('recomputed.json', report);
    await write('candidate-lock.json', lock);
    await write(query.truthPath, []);
    const restored = await loadBenchRecovery(temporary, runId, source);
    expect(restored.candidateLock).toEqual(lock);
    expect(restored.provenance.sourceLockSha256).toBe(hash(JSON.stringify(lock)));
    expect(() => verifyRecoveredQueries(restored, query, Buffer.from('[]'))).not.toThrow();
    expect(() => verifyRecoveredQueries(restored, { ...query, queryIds: ['wrong'] }, Buffer.from('[]')))
      .toThrow('bench_recovery_query_plan_mismatch');
    await expect(loadBenchRecovery(temporary, runId, { ...source, files: [{ ...files[0]!, sha256: 'b'.repeat(64) }] }))
      .rejects.toThrow('bench_recovery_measurement_source_mismatch');
    await write('recomputed.json', { ...report, rounds: rounds.slice(0, -1) });
    await expect(loadBenchRecovery(temporary, runId, source)).rejects.toThrow('bench_recovery_original_100k_incomplete');
    await write('recomputed.json', report);
    await write('candidate-lock.json', { ...lock, index: { ...index, ef: 64 } });
    await expect(loadBenchRecovery(temporary, runId, source)).rejects.toThrow('bench_recovery_original_lock_mismatch');
  } finally {
    removeTempDir(temporary);
  }
});
