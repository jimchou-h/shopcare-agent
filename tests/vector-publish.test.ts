import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { FAQ_CORPUS, POLICY_INDEX } from '../src/server/faq/corpus';
import type { PolicyIndex } from '../src/server/faq/corpus/build';
import type { MilvusVectorConfig } from '../src/server/config';
import {
  createMilvusVectorStore,
  createOnlinePolicyVectorRuntime,
  searchOnlinePolicyVectors
} from '../src/server/faq/policy-vectors';
import { buildPolicyVectorArtifact } from '../src/server/faq/policy-vectors/build';
import type { EmbeddingClient } from '../src/server/faq/vector';
import {
  MILVUS_BINDING_TTL_MS,
  MILVUS_MAX_SEARCH_TIMEOUT_MS,
  MILVUS_RECHECK_INTERVAL_MS,
  VECTOR_PROTECTION_WINDOW_MS,
  VECTOR_PUBLISH_RECORD_VERSION
} from '../src/server/faq/policy-vectors/publish';
import { runVectorCli, type VectorCliRuntime } from '../src/server/faq/policy-vectors/vector-cli';
import { setupVectorProject, type VectorProjectFixture } from './support/fake-vector-milvus';

interface CliResult {
  ok: boolean;
  payload: Record<string, unknown>;
  errorCode?: string;
}

async function runCli(
  fixture: VectorProjectFixture,
  argv: readonly string[],
  overrides: Partial<VectorCliRuntime> = {}
): Promise<CliResult> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    stdout.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
  const previousExit = process.exitCode;
  process.exitCode = undefined;
  try {
    await runVectorCli(argv, {
      ...fixture.runtime,
      ...overrides,
      projectRoot: fixture.projectRoot
    });
    const failed = process.exitCode === 1;
    const raw = (failed ? stderr.join('') : stdout.join('')).trim() || '{}';
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const errorCode = typeof parsed.code === 'string' ? parsed.code : undefined;
    return { ok: !failed, payload: parsed, ...(errorCode ? { errorCode } : {}) };
  } catch {
    const parsed = JSON.parse(stderr.join('').trim() || '{}') as Record<string, unknown>;
    const errorCode = typeof parsed.code === 'string' ? parsed.code : undefined;
    return { ok: false, payload: parsed, ...(errorCode ? { errorCode } : {}) };
  } finally {
    process.exitCode = previousExit;
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

function stubEmbedding(seed: number, model = 'stub-embedding', dimensions = 4): EmbeddingClient {
  return {
    model,
    dimensions,
    embed: async (inputs) =>
      inputs.map((text) => {
        const hash = [...text].reduce((sum, char) => sum + char.charCodeAt(0), seed * 31);
        return Array.from({ length: dimensions }, (_value, index) => {
          const value = (hash * (index + 3) + seed * 5 - index) % 17;
          return value / 10 + 0.1;
        });
      })
  };
}

async function writeArtifact(
  fixture: VectorProjectFixture,
  name: string,
  index: PolicyIndex,
  seed: number,
  model = 'stub-embedding',
  dimensions = 4
): Promise<string> {
  const path = join(fixture.projectRoot, `${name}.json`);
  const artifact = await buildPolicyVectorArtifact({
    index,
    client: stubEmbedding(seed, model, dimensions),
    outputPath: path,
    now: () => new Date('2026-12-26T00:00:00.000Z')
  });
  writeFileSync(path, JSON.stringify(artifact));
  return path;
}

function readRecord(fixture: VectorProjectFixture): Record<string, unknown> {
  return JSON.parse(
    readFileSync(join(fixture.projectRoot, '.shopcare', 'vector', 'publish.json'), 'utf8')
  ) as Record<string, unknown>;
}

function deadIssuerPid(): number {
  const result = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  if (typeof result.pid !== 'number' || result.pid <= 0) {
    throw new Error('无法获取已退出子进程 PID');
  }
  return result.pid;
}

function markPendingIssuerExited(fixture: VectorProjectFixture): void {
  const record = readRecord(fixture);
  const pending = record.pending as Record<string, unknown>;
  writeRecord(fixture, {
    ...record,
    pending: { ...pending, issuerPid: deadIssuerPid() }
  });
}

function writeRecord(fixture: VectorProjectFixture, record: unknown): void {
  writeFileSync(
    join(fixture.projectRoot, '.shopcare', 'vector', 'publish.json'),
    JSON.stringify(record, null, 2)
  );
}

function alternateEntry(entry: (typeof POLICY_INDEX.entries)[number], index: number) {
  return index === 0
    ? { ...entry, excerpt: `${entry.excerpt}（测试补充）`, answer: `${entry.answer}（测试补充）` }
    : entry;
}

function markStaging(release: Record<string, unknown>, target: string): Record<string, unknown> {
  return release.physicalName === target ? { ...release, status: 'staging' } : release;
}

function makeRestrictedEntry(entry: (typeof POLICY_INDEX.entries)[number], index: number) {
  return index === 0 ? { ...entry, access: 'restricted' as const } : entry;
}

function markRestrictedAnswer(entry: (typeof POLICY_INDEX.entries)[number], index: number) {
  return index === 0 ? { ...entry, answer: `${entry.answer}（受限条款变更）` } : entry;
}

function alternateCorpus(): PolicyIndex {
  return {
    ...POLICY_INDEX,
    version: 'v-test-incompatible',
    fingerprint: 'b'.repeat(16),
    entries: POLICY_INDEX.entries.map(alternateEntry)
  };
}

describe('政策向量发布记录与 CLI 契约', () => {
  it('记录首版格式且保护窗口覆盖绑定、在途与复核偏差', () => {
    expect(VECTOR_PUBLISH_RECORD_VERSION).toBe(1);
    expect(VECTOR_PROTECTION_WINDOW_MS).toBeGreaterThanOrEqual(
      MILVUS_BINDING_TTL_MS + MILVUS_MAX_SEARCH_TIMEOUT_MS + MILVUS_RECHECK_INTERVAL_MS
    );
  });

  it('AC-B1：从空库发布 V1、V2，读回全量 Float32 与元数据，重复发布复用且无真实编码', async () => {
    const fixture = setupVectorProject();
    try {
      const artifact1 = await writeArtifact(fixture, 'a1', POLICY_INDEX, 1);
      const artifact2 = await writeArtifact(fixture, 'a2', POLICY_INDEX, 2);
      const first = await runCli(fixture, ['sync', artifact1]);
      expect(first.ok, JSON.stringify(first.payload)).toBe(true);
      expect(first.payload).toMatchObject({
        ok: true,
        command: 'sync',
        published: true,
        reused: false,
        embeddingCalls: 0,
        indexType: 'FLAT'
      });
      const v1 = String(first.payload.physicalName);
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(v1);
      expect(fixture.fake.state.aliasCalls).toHaveLength(1);
      expect(fixture.fake.state.aliasCalls[0]?.method).toBe('createAlias');

      const collectionAfterV1 = fixture.fake.state.collections.get(v1);
      expect(collectionAfterV1?.fields.map((field) => field.name)).toEqual([
        'clause_id',
        'publish_id',
        'vector'
      ]);
      expect(collectionAfterV1?.rows.length).toBe(
        POLICY_INDEX.entries.filter((entry) => entry.access !== 'restricted').length
      );
      expect(collectionAfterV1?.index).toMatchObject({ index_type: 'FLAT', metric_type: 'COSINE' });
      const recordAfterV1 = readRecord(fixture);
      const releasesV1 = recordAfterV1.releases as Array<Record<string, unknown>>;
      const fingerprint1 = String(releasesV1[0]?.fingerprint);
      expect(fingerprint1).toMatch(/^[a-f0-9]{64}$/u);
      for (const row of collectionAfterV1?.rows ?? []) {
        expect(row.publish_id).toBe(fingerprint1);
        expect(row.vector.every((value) => Math.fround(value) === value)).toBe(true);
      }
      const serializedRemote = JSON.stringify([...fixture.fake.state.collections.values()]);
      for (const entry of POLICY_INDEX.entries) {
        expect(serializedRemote).not.toContain(entry.answer);
        expect(serializedRemote).not.toContain(entry.excerpt);
      }

      const second = await runCli(fixture, ['sync', artifact2]);
      expect(second.ok).toBe(true);
      expect(second.payload).toMatchObject({ published: true, reused: false, embeddingCalls: 0 });
      const v2 = String(second.payload.physicalName);
      expect(v2).not.toBe(v1);
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(v2);
      expect(fixture.fake.state.aliasCalls.map((call) => call.method)).toEqual([
        'createAlias',
        'alterAlias'
      ]);
      expect(fixture.fake.state.collections.size).toBe(2);

      const repeat = await runCli(fixture, ['sync', artifact2]);
      expect(repeat.ok).toBe(true);
      expect(repeat.payload).toMatchObject({
        published: false,
        reused: true,
        physicalName: v2,
        current: v2
      });
      expect(fixture.fake.state.aliasCalls).toHaveLength(2);
      expect(fixture.fake.state.collections.size).toBe(2);
      expect(fixture.fake.state.clientConfigs.length).toBeGreaterThan(0);
      expect(fixture.fake.state.clientConfigs.every((config) => config.maxRetries === 0)).toBe(true);

      const status = await runCli(fixture, ['status']);
      expect(status.ok).toBe(true);
      expect(status.payload).toMatchObject({
        ok: true,
        command: 'status',
        initialized: true,
        current: v2,
        actualAlias: v2,
        remoteOk: true,
        pending: null,
        pendingUnresolved: false
      });
      const statusText = JSON.stringify(status.payload);
      expect(statusText).not.toContain('reader-secret-123456');
      expect(statusText).not.toContain('manager-secret-123456');
      expect(statusText).not.toContain('127.0.0.1');
      expect(statusText).not.toContain(POLICY_INDEX.entries[0]!.answer);

      const recorded = readRecord(fixture);
      const releases = recorded.releases as Array<Record<string, unknown>>;
      expect(releases.map((release) => release.status)).toEqual(['published', 'published']);
      expect(releases[0]?.retiredAt).toBeTruthy();
      expect(releases[1]?.retiredAt).toBeUndefined();
    } finally {
      fixture.cleanup();
    }
  }, 30_000);

  it('AC-B1：显式 HNSW 配置写入并读回真实索引参数', async () => {
    const fixture = setupVectorProject({ indexType: 'HNSW' });
    try {
      const artifact = await writeArtifact(fixture, 'h1', POLICY_INDEX, 3);
      const result = await runCli(fixture, ['sync', artifact]);
      expect(result.ok).toBe(true);
      expect(result.payload).toMatchObject({ indexType: 'HNSW', embeddingCalls: 0 });
      const collection = [...fixture.fake.state.collections.values()][0];
      expect(collection?.index).toMatchObject({
        field_name: 'vector',
        index_type: 'HNSW',
        metric_type: 'COSINE',
        params: { M: 16, efConstruction: 200 }
      });
    } finally {
      fixture.cleanup();
    }
  }, 30_000);

  it('AC-B1：损坏制品、编码不符和未知集合冲突均拒绝且原 Alias 保持不变', async () => {
    const fixture = setupVectorProject();
    try {
      const artifact1 = await writeArtifact(fixture, 'bad-a1', POLICY_INDEX, 4);
      const first = await runCli(fixture, ['sync', artifact1]);
      expect(first.ok, JSON.stringify(first.payload)).toBe(true);
      const v1 = String(first.payload.physicalName);

      const broken = await writeArtifact(fixture, 'broken', POLICY_INDEX, 5);
      const brokenRaw = JSON.parse(readFileSync(broken, 'utf8')) as { checksum: string };
      brokenRaw.checksum = '0'.repeat(64);
      writeFileSync(broken, JSON.stringify(brokenRaw));
      const brokenResult = await runCli(fixture, ['sync', broken]);
      expect(brokenResult.ok).toBe(false);
      expect(brokenResult.errorCode).toBe('vector_publish_artifact_invalid');
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(v1);

      const dimsMismatch = await runCli(fixture, ['sync', artifact1], {
        embeddingDimensions: 8
      });
      expect(dimsMismatch.ok).toBe(false);
      expect(dimsMismatch.errorCode).toBe('vector_publish_artifact_invalid');
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(v1);

      const collectionV1 = fixture.fake.state.collections.get(v1)!;
      const originalFirstId = collectionV1.rows[0]!.clause_id;
      collectionV1.rows[0]!.clause_id = `${originalFirstId}-swapped`;
      const equalCountWrongId = await runCli(fixture, ['sync', artifact1]);
      expect(equalCountWrongId.ok).toBe(false);
      expect(equalCountWrongId.errorCode).toBe('vector_publish_verification_failed');
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(v1);
      collectionV1.rows[0]!.clause_id = originalFirstId;

      const originalIndex = { ...collectionV1.index! };
      collectionV1.index = { ...originalIndex, index_type: 'HNSW' };
      const indexMismatch = await runCli(fixture, ['sync', artifact1]);
      expect(indexMismatch.ok).toBe(false);
      expect(indexMismatch.errorCode).toBe('vector_publish_index_mismatch');
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(v1);
      collectionV1.index = originalIndex;

      const artifact2 = await writeArtifact(fixture, 'orphan-a2', POLICY_INDEX, 6);
      const second = await runCli(fixture, ['sync', artifact2]);
      expect(second.ok).toBe(true);
      const v2 = String(second.payload.physicalName);
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(v2);

      // 发布记录丢失时拒绝覆盖已存在的同身份集合。
      rmSync(join(fixture.projectRoot, '.shopcare', 'vector', 'publish.json'));
      const orphan = await runCli(fixture, ['sync', artifact2]);
      expect(orphan.ok).toBe(false);
      expect(orphan.errorCode).toBe('vector_publish_collection_conflict');
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(v2);
      expect(fixture.fake.state.collections.has(v2)).toBe(true);
    } finally {
      fixture.cleanup();
    }
  }, 30_000);

  it('AC-B1：试搜失败保留原 Alias，重试丢弃未验证半成品后成功发布', async () => {
    const fixture = setupVectorProject();
    try {
      const artifact1 = await writeArtifact(fixture, 'fail-a1', POLICY_INDEX, 7);
      const artifact2 = await writeArtifact(fixture, 'fail-a2', POLICY_INDEX, 8);
      const first = await runCli(fixture, ['sync', artifact1]);
      expect(first.ok, JSON.stringify(first.payload)).toBe(true);
      const v1 = String(first.payload.physicalName);

      fixture.fake.state.failNext('search', () => {
        throw new Error('trial search failure');
      });
      const failed = await runCli(fixture, ['sync', artifact2]);
      expect(failed.ok).toBe(false);
      expect(failed.errorCode).toBe('vector_publish_trial_failed');
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(v1);
      expect(fixture.fake.state.collections.size).toBe(2);
      const recordAfterFailure = readRecord(fixture);
      const staging = (recordAfterFailure.releases as Array<Record<string, unknown>>).find(
        (release) => release.status === 'staging'
      );
      expect(staging).toBeTruthy();
      const stagingName = String(staging?.physicalName);
      expect(fixture.fake.state.aliasCalls).toHaveLength(1);

      const retry = await runCli(fixture, ['sync', artifact2]);
      expect(retry.ok).toBe(true);
      expect(retry.payload).toMatchObject({ physicalName: stagingName, published: true });
      expect(fixture.fake.state.dropCalls).toContain(stagingName);
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(stagingName);
      expect(fixture.fake.state.aliasCalls.map((call) => call.method)).toEqual([
        'createAlias',
        'alterAlias'
      ]);
    } finally {
      fixture.cleanup();
    }
  }, 30_000);
});

describe('AC-B2：Alias 未决意图与迟到写保护', () => {
  it('超时后持久未决并跨 CLI 阻断 sync/rollback/prune，迟到提交后人工核实恢复', async () => {
    const fixture = setupVectorProject({ timeoutMs: 150 });
    try {
      const artifact1 = await writeArtifact(fixture, 'b2-a1', POLICY_INDEX, 11);
      const artifact2 = await writeArtifact(fixture, 'b2-a2', POLICY_INDEX, 12);
      const first = await runCli(fixture, ['sync', artifact1]);
      expect(first.ok, JSON.stringify(first.payload)).toBe(true);
      const v1 = String(first.payload.physicalName);

      let releaseLate: (() => void) | undefined;
      let enteredResolve: (() => void) | undefined;
      const entered = new Promise<void>((resolvePromise) => {
        enteredResolve = resolvePromise;
      });
      fixture.fake.state.failNext('alterAlias', async (_data, { commit }) => {
        enteredResolve?.();
        await new Promise<void>((resolvePromise) => {
          releaseLate = resolvePromise;
        });
        commit();
        return { status: { error_code: 0, reason: '' } };
      });
      let timedOut: CliResult;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const pending = runCli(fixture, ['sync', artifact2]);
        await entered;
        await vi.advanceTimersByTimeAsync(150);
        timedOut = await pending;
      } finally {
        vi.useRealTimers();
      }
      expect(timedOut.ok).toBe(false);
      expect(timedOut.errorCode).toBe('vector_publish_alias_unresolved');
      expect(typeof releaseLate).toBe('function');
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(v1);
      expect(fixture.fake.state.aliasCalls).toHaveLength(2);

      const recordPending = readRecord(fixture);
      const pending = recordPending.pending as Record<string, unknown>;
      expect(pending).toMatchObject({
        kind: 'alterAlias',
        from: v1,
        state: 'issued'
      });
      const operationId = String(pending.operationId);
      const targetName = String(pending.to);
      expect(fixture.fake.state.collections.has(targetName)).toBe(true);

      const statusPending = await runCli(fixture, ['status']);
      expect(statusPending.ok).toBe(true);
      expect(statusPending.payload).toMatchObject({
        pendingUnresolved: true,
        actualAlias: v1
      });

      const blockedSync = await runCli(fixture, ['sync', artifact2]);
      expect(blockedSync.errorCode).toBe('vector_publish_pending_unresolved');
      const blockedRollback = await runCli(fixture, ['rollback', v1]);
      expect(blockedRollback.errorCode).toBe('vector_publish_pending_unresolved');
      const blockedPrunePreview = await runCli(fixture, ['prune']);
      expect(blockedPrunePreview.errorCode).toBe('vector_publish_pending_unresolved');
      const blockedPruneApply = await runCli(fixture, ['prune', '--apply', v1]);
      expect(blockedPruneApply.errorCode).toBe('vector_publish_pending_unresolved');
      expect(fixture.fake.state.aliasCalls).toHaveLength(2);
      expect(fixture.fake.state.dropCalls).toHaveLength(0);
      expect(fixture.fake.state.collections.has(v1)).toBe(true);
      expect(fixture.fake.state.collections.has(targetName)).toBe(true);

      // 放行迟到写：Alias 变为目标版，旧作业之后不再有后续更新 RPC。
      releaseLate!();
      await Promise.resolve();
      await Promise.resolve();
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(targetName);
      expect(fixture.fake.state.aliasCalls).toHaveLength(2);

      const stillBlocked = await runCli(fixture, ['sync', artifact2]);
      expect(stillBlocked.errorCode).toBe('vector_publish_pending_unresolved');
      const deniedRecover = await runCli(fixture, ['recover', `--operation=${operationId}`]);
      expect(deniedRecover.errorCode).toBe('vector_recover_denied');

      markPendingIssuerExited(fixture);
      const recovered = await runCli(fixture, [
        'recover',
        `--operation=${operationId}`,
        '--confirm-stop-write'
      ]);
      expect(recovered.ok).toBe(true);
      expect(recovered.payload).toMatchObject({
        ok: true,
        command: 'recover',
        current: targetName,
        actualAlias: targetName,
        pending: null
      });
      const afterRecover = readRecord(fixture);
      expect(afterRecover.pending).toBeNull();
      expect(afterRecover.current).toBe(targetName);
      const recoveredReleases = afterRecover.releases as Array<Record<string, unknown>>;
      expect(recoveredReleases.find((release) => release.physicalName === targetName)).toMatchObject({
        status: 'published'
      });
      expect(recoveredReleases.find((release) => release.physicalName === v1)?.retiredAt).toBeTruthy();

      const reuseAfter = await runCli(fixture, ['sync', artifact2]);
      expect(reuseAfter.ok).toBe(true);
      expect(reuseAfter.payload).toMatchObject({ reused: true, published: false, current: targetName });
      expect(fixture.fake.state.aliasCalls).toHaveLength(2);
    } finally {
      fixture.cleanup();
    }
  }, 30_000);

  it('提交后响应丢失保持未决；明确失败清除未决；prepared 未发出可安全解锁', async () => {
    const fixture = setupVectorProject({ timeoutMs: 150 });
    try {
      const artifact1 = await writeArtifact(fixture, 'loss-a1', POLICY_INDEX, 21);
      const artifact2 = await writeArtifact(fixture, 'loss-a2', POLICY_INDEX, 22);
      const artifact3 = await writeArtifact(fixture, 'loss-a3', POLICY_INDEX, 23);
      const first = await runCli(fixture, ['sync', artifact1]);
      expect(first.ok, JSON.stringify(first.payload)).toBe(true);

      // 提交后响应丢失。
      let lostEnteredResolve: (() => void) | undefined;
      const lostEntered = new Promise<void>((resolvePromise) => {
        lostEnteredResolve = resolvePromise;
      });
      fixture.fake.state.failNext('alterAlias', (_data, { commit }) => {
        lostEnteredResolve?.();
        commit();
        return new Promise(() => undefined);
      });
      let lost: CliResult;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const pending = runCli(fixture, ['sync', artifact2]);
        await lostEntered;
        await vi.advanceTimersByTimeAsync(150);
        lost = await pending;
      } finally {
        vi.useRealTimers();
      }
      expect(lost.ok).toBe(false);
      expect(lost.errorCode).toBe('vector_publish_alias_unresolved');
      const recordAfterLost = readRecord(fixture);
      const pending = recordAfterLost.pending as Record<string, unknown>;
      expect(pending.state).toBe('issued');
      const lostTarget = String(pending.to);
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(lostTarget);
      const blocked = await runCli(fixture, ['sync', artifact2]);
      expect(blocked.errorCode).toBe('vector_publish_pending_unresolved');
      markPendingIssuerExited(fixture);
      const recovered = await runCli(fixture, [
        'recover',
        `--operation=${String(pending.operationId)}`,
        '--confirm-stop-write'
      ]);
      expect(recovered.ok).toBe(true);
      expect(recovered.payload.current).toBe(lostTarget);

      // 明确失败：清除未决，原 Alias 保持，可再次发布。
      fixture.fake.state.failNext('alterAlias', () => ({
        status: { error_code: 1, reason: 'denied' }
      }));
      const failed = await runCli(fixture, ['sync', artifact3]);
      expect(failed.ok).toBe(false);
      expect(failed.errorCode).toBe('vector_publish_alias_failed');
      expect(readRecord(fixture).pending).toBeNull();
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(lostTarget);
      const resumeAfterLost = await runCli(fixture, ['sync', artifact3]);
      expect(resumeAfterLost.ok).toBe(true);
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(
        String(resumeAfterLost.payload.physicalName)
      );

      // 可证明未发出的 prepared 意图：下一次命令安全清理后再继续。
      const beforePrepared = readRecord(fixture);
      const currentName = String(beforePrepared.current);
      const artifact4 = await writeArtifact(fixture, 'loss-a4', POLICY_INDEX, 24);
      writeRecord(fixture, {
        ...beforePrepared,
        pending: {
          operationId: 'prepared-not-issued',
          kind: 'alterAlias',
          alias: 'shopcare_policy_vectors',
          from: currentName,
          to: 'shopcare_policy_unused_target',
          issuedAt: '2026-12-26T00:00:00.000Z',
          state: 'prepared'
        }
      });
      const aliasCallsBefore = fixture.fake.state.aliasCalls.length;
      const resumed = await runCli(fixture, ['sync', artifact4]);
      expect(resumed.ok).toBe(true);
      expect(fixture.fake.state.aliasCalls.length).toBe(aliasCallsBefore + 1);
      const afterResumed = readRecord(fixture);
      expect(afterResumed.pending).toBeNull();
      expect((afterResumed.audit as Array<Record<string, unknown>>).some(
        (item) => item.action === 'pending_clear' && item.operationId === 'prepared-not-issued'
      )).toBe(true);
    } finally {
      fixture.cleanup();
    }
  }, 30_000);

  it('停写确认后，超时未提交且 Alias 仍为原版时人工恢复并允许后续发布', async () => {
    const fixture = setupVectorProject({ timeoutMs: 150 });
    try {
      const artifact1 = await writeArtifact(fixture, 'old-a1', POLICY_INDEX, 61);
      const artifact2 = await writeArtifact(fixture, 'old-a2', POLICY_INDEX, 62);
      const first = await runCli(fixture, ['sync', artifact1]);
      expect(first.ok, JSON.stringify(first.payload)).toBe(true);
      const v1 = String(first.payload.physicalName);

      let releaseNever: (() => void) | undefined;
      let timedOutEnteredResolve: (() => void) | undefined;
      const timedOutEntered = new Promise<void>((resolvePromise) => {
        timedOutEnteredResolve = resolvePromise;
      });
      fixture.fake.state.failNext('alterAlias', async (_data, { commit }) => {
        timedOutEnteredResolve?.();
        await new Promise<void>((resolvePromise) => {
          releaseNever = resolvePromise;
        });
        commit();
        return { status: { error_code: 0, reason: '' } };
      });
      let timedOut: CliResult;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const pending = runCli(fixture, ['sync', artifact2]);
        await timedOutEntered;
        await vi.advanceTimersByTimeAsync(150);
        timedOut = await pending;
      } finally {
        vi.useRealTimers();
      }
      expect(timedOut.ok).toBe(false);
      expect(timedOut.errorCode).toBe('vector_publish_alias_unresolved');
      expect(typeof releaseNever).toBe('function');
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(v1);
      const pending = readRecord(fixture).pending as Record<string, unknown>;
      expect(pending).toMatchObject({ state: 'issued', from: v1 });

      for (const argv of [
        ['sync', artifact2],
        ['rollback', v1],
        ['prune']
      ] as const) {
        const blocked = await runCli(fixture, argv);
        expect(blocked.errorCode).toBe('vector_publish_pending_unresolved');
      }
      expect(fixture.fake.state.aliasCalls).toHaveLength(2);

      markPendingIssuerExited(fixture);
      const recovered = await runCli(fixture, [
        'recover',
        `--operation=${String(pending.operationId)}`,
        '--confirm-stop-write'
      ]);
      expect(recovered.ok).toBe(true);
      expect(recovered.payload).toMatchObject({
        ok: true,
        command: 'recover',
        current: v1,
        actualAlias: v1,
        pending: null
      });
      const afterRecover = readRecord(fixture);
      expect(afterRecover.pending).toBeNull();
      expect(afterRecover.current).toBe(v1);
      const retried = await runCli(fixture, ['sync', artifact2]);
      expect(retried.ok).toBe(true);
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(
        String(retried.payload.physicalName)
      );
    } finally {
      fixture.cleanup();
    }
  }, 30_000);

  it('损坏发布记录与占用锁均阻断，且不发起 Alias 写入', async () => {
    const fixture = setupVectorProject();
    try {
      const artifact = await writeArtifact(fixture, 'lock-a1', POLICY_INDEX, 31);
      writeFileSync(join(fixture.projectRoot, '.shopcare', 'vector', 'publish.json'), '{broken');
      const corrupt = await runCli(fixture, ['sync', artifact]);
      expect(corrupt.ok).toBe(false);
      expect(corrupt.errorCode).toBe('vector_state_invalid');
      expect(fixture.fake.state.aliasCalls).toHaveLength(0);

      writeFileSync(
        join(fixture.projectRoot, '.shopcare', 'vector', 'publish.json'),
        JSON.stringify({
          version: 1,
          project: 'shopcare-vector',
          namespace: {
            database: 'shopcare_policy',
            alias: 'shopcare_policy_vectors',
            collectionPrefix: 'shopcare_policy_'
          },
          current: null,
          releases: [],
          pending: null,
          audit: [],
          updatedAt: '2026-12-26T00:00:00.000Z'
        })
      );
      const lockPath = join(fixture.projectRoot, '.shopcare', 'vector', 'publish.lock');
      mkdirSync(lockPath, { recursive: true });
      writeFileSync(
        join(lockPath, 'owner.json'),
        JSON.stringify({ pid: process.pid, token: 'held', createdAt: '2026-12-26T00:00:00.000Z' })
      );
      const locked = await runCli(fixture, ['sync', artifact]);
      expect(locked.ok).toBe(false);
      expect(locked.errorCode).toBe('vector_publish_locked');
      expect(fixture.fake.state.aliasCalls).toHaveLength(0);
    } finally {
      fixture.cleanup();
    }
  }, 30_000);
});

describe('AC-B3：回滚、保护窗口与受控清理', () => {
  it('兼容版本回滚无需编码，不兼容或未验版本拒绝', async () => {
    const fixture = setupVectorProject();
    try {
      const artifact1 = await writeArtifact(fixture, 'rb-a1', POLICY_INDEX, 41);
      const artifact2 = await writeArtifact(fixture, 'rb-a2', POLICY_INDEX, 42);
      const corpusB = alternateCorpus();
      const artifactB = await writeArtifact(fixture, 'rb-b1', corpusB, 43);

      const first = await runCli(fixture, ['sync', artifact1]);
      const v1 = String(first.payload.physicalName);
      const second = await runCli(fixture, ['sync', artifact2]);
      expect(second.ok).toBe(true);
      const v2 = String(second.payload.physicalName);

      const rolled = await runCli(fixture, ['rollback', v1]);
      expect(rolled.ok).toBe(true);
      expect(rolled.payload).toMatchObject({
        ok: true,
        command: 'rollback',
        target: v1,
        previous: v2,
        current: v1,
        embeddingCalls: 0
      });
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(v1);
      const afterRollback = readRecord(fixture);
      const rbReleases = afterRollback.releases as Array<Record<string, unknown>>;
      expect(rbReleases.find((release) => release.physicalName === v1)?.retiredAt).toBeUndefined();
      expect(rbReleases.find((release) => release.physicalName === v2)?.retiredAt).toBeTruthy();

      const already = await runCli(fixture, ['rollback', v1]);
      expect(already.ok).toBe(true);
      expect(already.payload).toMatchObject({ alreadyCurrent: true, embeddingCalls: 0 });

      const syncedB = await runCli(fixture, ['sync', artifactB], { index: corpusB });
      expect(syncedB.ok).toBe(true);
      const vB = String(syncedB.payload.physicalName);
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(vB);

      const incompatible = await runCli(fixture, ['rollback', vB], { index: POLICY_INDEX });
      expect(incompatible.ok).toBe(false);
      expect(incompatible.errorCode).toBe('vector_rollback_incompatible');
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(vB);

      const backToCompatible = await runCli(fixture, ['rollback', v1], { index: POLICY_INDEX });
      expect(backToCompatible.ok).toBe(true);
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(v1);

      const missing = await runCli(fixture, ['rollback', 'shopcare_policy_missing']);
      expect(missing.errorCode).toBe('vector_rollback_target_missing');

      const unverifiedRecord = readRecord(fixture);
      const releases = unverifiedRecord.releases as Array<Record<string, unknown>>;
      const target = releases.find((release) => release.physicalName === v2)!;
      writeRecord(fixture, {
        ...unverifiedRecord,
        releases: releases.map((release) => markStaging(release, v2))
      });
      const unverified = await runCli(fixture, ['rollback', String(target.physicalName)]);
      expect(unverified.errorCode).toBe('vector_rollback_target_unverified');
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(v1);
    } finally {
      fixture.cleanup();
    }
  }, 30_000);

  it('受限条款变化改变全量发布身份且旧版本不兼容回滚', async () => {
    const fixture = setupVectorProject();
    try {
      const baseEntries = POLICY_INDEX.entries.map(makeRestrictedEntry);
      const baseIndex: PolicyIndex = { ...POLICY_INDEX, entries: baseEntries };
      const restrictedChanged: PolicyIndex = {
        ...POLICY_INDEX,
        entries: baseEntries.map(markRestrictedAnswer)
      };
      const artifact = await writeArtifact(fixture, 'restricted-a1', baseIndex, 71);
      const first = await runCli(fixture, ['sync', artifact], { index: baseIndex });
      expect(first.ok, JSON.stringify(first.payload)).toBe(true);
      const v1 = String(first.payload.physicalName);

      const second = await runCli(fixture, ['sync', artifact], { index: restrictedChanged });
      expect(second.ok, JSON.stringify(second.payload)).toBe(true);
      const v2 = String(second.payload.physicalName);
      expect(v2).not.toBe(v1);
      expect(second.payload.published).toBe(true);
      const record = readRecord(fixture);
      const releases = record.releases as Array<Record<string, unknown>>;
      expect(releases[0]?.corpusSignature).not.toBe(releases[1]?.corpusSignature);

      const rejected = await runCli(fixture, ['rollback', v1], { index: restrictedChanged });
      expect(rejected.ok).toBe(false);
      expect(rejected.errorCode).toBe('vector_rollback_incompatible');
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(v2);
    } finally {
      fixture.cleanup();
    }
  }, 30_000);

  it('清理默认预览零删除，保护窗口与保留版本生效，显式清单过期或越界拒绝', async () => {
    const fixture = setupVectorProject();
    try {
      let nowMs = Date.parse('2026-12-26T00:00:00.000Z');
      const clock = { now: () => nowMs };
      const runtime = { now: clock.now };
      const artifact1 = await writeArtifact(fixture, 'pr-a1', POLICY_INDEX, 51);
      const artifact2 = await writeArtifact(fixture, 'pr-a2', POLICY_INDEX, 52);
      const artifact3 = await writeArtifact(fixture, 'pr-a3', POLICY_INDEX, 53);

      const first = await runCli(fixture, ['sync', artifact1], runtime);
      const v1 = String(first.payload.physicalName);
      nowMs += 1000;
      const second = await runCli(fixture, ['sync', artifact2], runtime);
      const v2 = String(second.payload.physicalName);
      nowMs += 1000;
      const third = await runCli(fixture, ['sync', artifact3], runtime);
      const v3 = String(third.payload.physicalName);

      // V1 在 t=1000 退出 Alias；当前 t=2000 仍在保护窗口。
      const earlyPreview = await runCli(fixture, ['prune'], runtime);
      expect(earlyPreview.ok).toBe(true);
      expect(earlyPreview.payload).toMatchObject({
        applied: false,
        current: v3,
        candidates: []
      });
      const earlyProtected = earlyPreview.payload.protected as Array<Record<string, unknown>>;
      expect(earlyProtected.find((item) => item.physicalName === v1)?.reason).toBe('protection_window');
      const earlyApply = await runCli(fixture, ['prune', '--apply', v1], runtime);
      expect(earlyApply.errorCode).toBe('vector_prune_list_stale');
      expect(fixture.fake.state.dropCalls).toHaveLength(0);

      // 注入非本项目集合与未登记前缀集合，确认不进入候选且不能误删。
      fixture.fake.state.collections.set('shopcare_policy_foreign', {
        fields: [],
        rows: [],
        loaded: false
      });
      fixture.fake.state.collections.set('other_app_data', { fields: [], rows: [], loaded: false });

      nowMs += VECTOR_PROTECTION_WINDOW_MS + 8000;
      const preview = await runCli(fixture, ['prune'], runtime);
      expect(preview.ok).toBe(true);
      expect(preview.payload).toMatchObject({
        applied: false,
        current: v3,
        candidates: [v1]
      });
      const protectedList = preview.payload.protected as Array<Record<string, unknown>>;
      expect(protectedList.find((item) => item.physicalName === v3)?.reason).toBe('current_alias');
      expect(protectedList.find((item) => item.physicalName === v2)?.reason).toBe('retention_recent');
      expect(preview.payload.unmanaged).toEqual(['shopcare_policy_foreign']);
      expect(fixture.fake.state.dropCalls).toHaveLength(0);

      const staleRetained = await runCli(fixture, ['prune', '--apply', v2], runtime);
      expect(staleRetained.errorCode).toBe('vector_prune_list_stale');
      const staleForeign = await runCli(fixture, ['prune', '--apply', 'shopcare_policy_foreign'], runtime);
      expect(staleForeign.errorCode).toBe('vector_prune_list_stale');
      const scopeDenied = await runCli(fixture, ['prune', '--apply', 'other_app_data'], runtime);
      expect(scopeDenied.errorCode).toBe('vector_prune_scope_denied');
      const staleUnknown = await runCli(fixture, ['prune', '--apply', 'shopcare_policy_unknown'], runtime);
      expect(staleUnknown.errorCode).toBe('vector_prune_list_stale');
      expect(fixture.fake.state.dropCalls).toHaveLength(0);

      // 远端读取失败时拒绝删除。
      fixture.fake.state.failNext('showCollections', () => ({
        status: { error_code: 5, reason: 'denied' }
      }));
      const readFailed = await runCli(fixture, ['prune', '--apply', v1], runtime);
      expect(readFailed.ok).toBe(false);
      expect(fixture.fake.state.dropCalls).toHaveLength(0);

      const applied = await runCli(fixture, ['prune', '--apply', v1], runtime);
      expect(applied.ok).toBe(true);
      expect(applied.payload).toMatchObject({
        applied: true,
        current: v3,
        dropped: [v1]
      });
      expect(fixture.fake.state.dropCalls).toEqual([v1]);
      expect(fixture.fake.state.collections.has(v1)).toBe(false);
      expect(fixture.fake.state.collections.has(v2)).toBe(true);
      expect(fixture.fake.state.collections.has(v3)).toBe(true);
      expect(fixture.fake.state.collections.has('shopcare_policy_foreign')).toBe(true);
      expect(fixture.fake.state.collections.has('other_app_data')).toBe(true);
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(v3);

      const afterApply = await runCli(fixture, ['prune'], runtime);
      expect(afterApply.payload.candidates).toEqual([]);
      const recordAfter = readRecord(fixture);
      const removed = (recordAfter.releases as Array<Record<string, unknown>>).find(
        (release) => release.physicalName === v1
      );
      expect(removed?.status).toBe('removed');
      expect(removed?.droppedAt).toBeTruthy();
    } finally {
      fixture.cleanup();
    }
  }, 30_000);

  it('AC-B3：双实例错峰旧绑定与在途搜索受保护，过期绑定拒绝且窗口后仅删旧版', async () => {
    const fixture = setupVectorProject();
    try {
      const base = Date.parse('2026-12-26T00:00:00.000Z');
      let clockMs = base;
      const now = () => clockMs;
      const artifact1 = await writeArtifact(fixture, 'dual-a1', POLICY_INDEX, 81);
      const artifact2 = await writeArtifact(fixture, 'dual-a2', POLICY_INDEX, 82);
      const artifact3 = await writeArtifact(fixture, 'dual-a3', POLICY_INDEX, 83);
      const first = await runCli(fixture, ['sync', artifact1], { now });
      expect(first.ok, JSON.stringify(first.payload)).toBe(true);
      const v1 = String(first.payload.physicalName);

      const state = JSON.parse(readFileSync(fixture.stateFile, 'utf8')) as {
        target: Omit<MilvusVectorConfig, 'username' | 'password'>;
        credentials: { readerUsername: string; readerPassword: string };
      };
      const target = state.target;
      const readerConfig: MilvusVectorConfig = {
        ...target,
        username: state.credentials.readerUsername,
        password: state.credentials.readerPassword
      };

      let holdSearch = false;
      let releaseSearch: (() => void) | undefined;
      let enteredResolve: (() => void) | undefined;
      const entered = new Promise<void>((resolvePromise) => {
        enteredResolve = resolvePromise;
      });
      const searchesA: string[] = [];
      const baseStoreA = createMilvusVectorStore({
        config: readerConfig,
        loadSdk: async () => fixture.fake.sdk
      });
      const runtimeA = createOnlinePolicyVectorRuntime({
        store: {
          backend: 'milvus',
          resolveBinding: () => baseStoreA.resolveBinding(),
          inspectBinding: (binding) => {
            if (!baseStoreA.inspectBinding) throw new Error('测试替身缺少只读核验');
            return baseStoreA.inspectBinding(binding);
          },
          search: async (binding, request) => {
            searchesA.push(binding.physicalName);
            if (holdSearch) {
              holdSearch = false;
              enteredResolve?.();
              await new Promise<void>((resolvePromise) => {
                releaseSearch = resolvePromise;
              });
            }
            return baseStoreA.search(binding, request);
          },
          close: () => baseStoreA.close()
        },
        target,
        index: POLICY_INDEX,
        model: 'stub-embedding',
        dimensions: 4,
        now,
        bindingTtlMs: 90_000,
        recheckIntervalMs: 3_600_000
      });
      let runtimeB: ReturnType<typeof createOnlinePolicyVectorRuntime> | undefined;
      try {
        expect((await runtimeA.checkNow()).ok).toBe(true);
        expect(runtimeA.status().binding?.physicalName).toBe(v1);

        clockMs = base + 1000;
        const second = await runCli(fixture, ['sync', artifact2], { now });
        expect(second.ok).toBe(true);
        const v2 = String(second.payload.physicalName);
        clockMs = base + 2000;
        const third = await runCli(fixture, ['sync', artifact3], { now });
        expect(third.ok).toBe(true);
        const v3 = String(third.payload.physicalName);

        const baseStoreB = createMilvusVectorStore({
          config: readerConfig,
          loadSdk: async () => fixture.fake.sdk
        });
        runtimeB = createOnlinePolicyVectorRuntime({
          store: {
            backend: 'milvus',
            resolveBinding: () => baseStoreB.resolveBinding(),
            inspectBinding: (binding) => {
              if (!baseStoreB.inspectBinding) throw new Error('测试替身缺少只读核验');
              return baseStoreB.inspectBinding(binding);
            },
            search: (binding, request) => baseStoreB.search(binding, request),
            close: () => baseStoreB.close()
          },
          target,
          index: POLICY_INDEX,
          model: 'stub-embedding',
          dimensions: 4,
          now,
          bindingTtlMs: 90_000,
          recheckIntervalMs: 3_600_000
        });
        expect((await runtimeB.checkNow()).ok).toBe(true);
        expect(runtimeB.status().binding?.physicalName).toBe(v3);

        clockMs = base + 3000;
        holdSearch = true;
        const baseQuery = stubEmbedding(1);
        const encodeCalls: string[][] = [];
        const queryEmbedding: EmbeddingClient = {
          model: baseQuery.model,
          dimensions: baseQuery.dimensions,
          embed: async (inputs) => {
            encodeCalls.push([...inputs]);
            return baseQuery.embed(inputs);
          }
        };
        const inFlight = searchOnlinePolicyVectors({
          runtime: runtimeA,
          embeddingClient: queryEmbedding,
          corpus: FAQ_CORPUS,
          corpusVersion: POLICY_INDEX.version,
          queries: ['换货期限是多久？'],
          budget: 10
        });
        await entered;
        expect(searchesA).toEqual([v1]);

        const preview = await runCli(fixture, ['prune'], { now });
        expect(preview.payload).toMatchObject({ applied: false, candidates: [] });
        const protectedList = preview.payload.protected as Array<Record<string, unknown>>;
        expect(protectedList.find((item) => item.physicalName === v1)?.reason).toBe(
          'protection_window'
        );
        expect(protectedList.find((item) => item.physicalName === v2)?.reason).toBe(
          'retention_recent'
        );
        expect(protectedList.find((item) => item.physicalName === v3)?.reason).toBe(
          'current_alias'
        );
        const stale = await runCli(fixture, ['prune', '--apply', v1], { now });
        expect(stale.errorCode).toBe('vector_prune_list_stale');
        expect(fixture.fake.state.dropCalls).toHaveLength(0);
        expect(fixture.fake.state.collections.has(v1)).toBe(true);
        expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(v3);

        releaseSearch?.();
        const completed = await inFlight;
        expect(completed.used).toBe(true);
        expect(searchesA).toEqual([v1]);
        expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(v3);

        clockMs = base + 90_001;
        encodeCalls.length = 0;
        const searchCountBefore = searchesA.length;
        const expired = await searchOnlinePolicyVectors({
          runtime: runtimeA,
          embeddingClient: queryEmbedding,
          corpus: FAQ_CORPUS,
          corpusVersion: POLICY_INDEX.version,
          queries: ['换货期限是多久？'],
          budget: 10
        });
        expect(expired.used).toBe(false);
        expect(expired.reason).toContain('binding_expired');
        expect(encodeCalls).toHaveLength(0);
        expect(searchesA).toHaveLength(searchCountBefore);

        clockMs = base + 200_000;
        const afterWindow = await runCli(fixture, ['prune'], { now });
        expect(afterWindow.payload.candidates).toEqual([v1]);
        const applied = await runCli(fixture, ['prune', '--apply', v1], { now });
        expect(applied.ok).toBe(true);
        expect(applied.payload).toMatchObject({ applied: true, dropped: [v1], current: v3 });
        expect(fixture.fake.state.collections.has(v1)).toBe(false);
        expect(fixture.fake.state.collections.has(v2)).toBe(true);
        expect(fixture.fake.state.collections.has(v3)).toBe(true);
        const repeat = await runCli(fixture, ['prune', '--apply', v1], { now });
        expect(repeat.errorCode).toBe('vector_prune_list_stale');
      } finally {
        runtimeA.stop();
        await runtimeA.close();
        runtimeB?.stop();
        await runtimeB?.close();
      }
    } finally {
      fixture.cleanup();
    }
  }, 30_000);
});
