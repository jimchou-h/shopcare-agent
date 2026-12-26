import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { POLICY_INDEX } from '../src/server/faq/corpus';
import type { PolicyIndex } from '../src/server/faq/corpus/build';
import { buildPolicyVectorArtifact } from '../src/server/faq/policy-vectors/build';
import {
  MILVUS_BINDING_TTL_MS,
  MILVUS_MAX_SEARCH_TIMEOUT_MS,
  MILVUS_RECHECK_INTERVAL_MS,
  VECTOR_PROTECTION_WINDOW_MS
} from '../src/server/faq/policy-vectors/publish';
import type { EmbeddingClient } from '../src/server/faq/vector';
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

function stubEmbedding(seed: number, dimensions = 4): EmbeddingClient {
  return {
    model: 'stub-embedding',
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
  seed: number,
  index: PolicyIndex = POLICY_INDEX
): Promise<string> {
  const path = join(fixture.projectRoot, `${name}.json`);
  const artifact = await buildPolicyVectorArtifact({
    index,
    client: stubEmbedding(seed),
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

function writeRecord(fixture: VectorProjectFixture, record: unknown): void {
  writeFileSync(
    join(fixture.projectRoot, '.shopcare', 'vector', 'publish.json'),
    JSON.stringify(record, null, 2)
  );
}

function deadPid(): number {
  const result = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  if (typeof result.pid !== 'number' || result.pid <= 0) {
    throw new Error('无法获取已退出子进程的 PID。');
  }
  return result.pid;
}

async function createIssuedPending(
  fixture: VectorProjectFixture,
  mode: 'commit' | 'hang'
): Promise<{ pending: Record<string, unknown>; from: string; to: string; artifact: string }> {
  const artifact1 = await writeArtifact(fixture, 'pending-v1', 101);
  const artifact2 = await writeArtifact(fixture, 'pending-v2', 102);
  const first = await runCli(fixture, ['sync', artifact1]);
  expect(first.ok, JSON.stringify(first.payload)).toBe(true);
  const from = String(first.payload.physicalName);
  fixture.fake.state.failNext('alterAlias', (_data, { commit }) => {
    if (mode === 'commit') commit();
    return new Promise(() => undefined);
  });
  const timedOut = await runCli(fixture, ['sync', artifact2]);
  expect(timedOut.ok).toBe(false);
  expect(timedOut.errorCode).toBe('vector_publish_alias_unresolved');
  const record = readRecord(fixture);
  const pending = record.pending as Record<string, unknown>;
  expect(pending).toMatchObject({ state: 'issued', kind: 'alterAlias', from });
  return { pending, from, to: String(pending.to), artifact: artifact2 };
}

describe('票 B 独立对抗验收修复', () => {
  it('保护窗口拒绝低于安全下限的运行时与环境覆盖，且真实窗口内不得清理 V1', async () => {
    expect(VECTOR_PROTECTION_WINDOW_MS).toBeGreaterThanOrEqual(
      MILVUS_BINDING_TTL_MS + MILVUS_MAX_SEARCH_TIMEOUT_MS + MILVUS_RECHECK_INTERVAL_MS
    );
    const fixture = setupVectorProject();
    try {
      const base = Date.parse('2026-12-26T00:00:00.000Z');
      let nowMs = base;
      const runtime = { now: () => nowMs };
      const artifact1 = await writeArtifact(fixture, 'window-v1', 201);
      const artifact2 = await writeArtifact(fixture, 'window-v2', 202);
      const artifact3 = await writeArtifact(fixture, 'window-v3', 203);
      const first = await runCli(fixture, ['sync', artifact1], runtime);
      const v1 = String(first.payload.physicalName);
      nowMs = base + 1000;
      await runCli(fixture, ['sync', artifact2], runtime);
      nowMs = base + 2000;
      const third = await runCli(fixture, ['sync', artifact3], runtime);
      const v2 = readRecord(fixture).releases as Array<Record<string, unknown>>;
      const v2Name = String(v2.find((item) => item.physicalName !== v1 && item.status === 'published' && item.physicalName !== third.payload.physicalName)?.physicalName);
      const v3 = String(third.payload.physicalName);

      nowMs = base + 3000;
      const deniedRuntime = await runCli(fixture, ['prune'], {
        now: () => nowMs,
        protectionWindowMs: 1000
      });
      expect(deniedRuntime.ok).toBe(false);
      expect(deniedRuntime.errorCode).toBe('vector_publish_invalid_command');
      const deniedEnv = await runCli(fixture, ['prune'], {
        now: () => nowMs,
        env: { VECTOR_PROTECTION_WINDOW_MS: '1000' }
      });
      expect(deniedEnv.ok).toBe(false);
      expect(deniedEnv.errorCode).toBe('vector_publish_invalid_command');
      const earlyApply = await runCli(fixture, ['prune', '--apply', v1], runtime);
      expect(earlyApply.ok).toBe(false);
      expect(earlyApply.errorCode).toBe('vector_prune_list_stale');
      expect(fixture.fake.state.collections.has(v1)).toBe(true);
      expect(fixture.fake.state.dropCalls).toHaveLength(0);

      const retiredAt = Date.parse(String(
        (readRecord(fixture).releases as Array<Record<string, unknown>>).find(
          (item) => item.physicalName === v1
        )?.retiredAt
      ));
      nowMs = retiredAt + VECTOR_PROTECTION_WINDOW_MS - 1;
      const edgePreview = await runCli(fixture, ['prune'], runtime);
      expect(edgePreview.ok).toBe(true);
      expect(edgePreview.payload.candidates).toEqual([]);
      const edgeApply = await runCli(fixture, ['prune', '--apply', v1], runtime);
      expect(edgeApply.errorCode).toBe('vector_prune_list_stale');
      expect(fixture.fake.state.dropCalls).toHaveLength(0);

      nowMs = retiredAt + VECTOR_PROTECTION_WINDOW_MS + 1;
      const preview = await runCli(fixture, ['prune'], runtime);
      expect(preview.ok).toBe(true);
      expect(preview.payload.candidates).toEqual([v1]);
      const applied = await runCli(fixture, ['prune', '--apply', v1], runtime);
      expect(applied.ok).toBe(true);
      expect(applied.payload).toMatchObject({ applied: true, dropped: [v1], current: v3 });
      expect(fixture.fake.state.dropCalls).toEqual([v1]);
      expect(fixture.fake.state.collections.has(v1)).toBe(false);
      expect(fixture.fake.state.collections.has(v2Name)).toBe(true);
      expect(fixture.fake.state.collections.has(v3)).toBe(true);
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(v3);
    } finally {
      fixture.cleanup();
    }
  }, 30_000);

  it('回滚兼容校验包含索引类型与 HNSW 参数：FLAT V1 在 HNSW 下拒绝且 Alias 不变，同型通过', async () => {
    const fixture = setupVectorProject();
    try {
      const artifact1 = await writeArtifact(fixture, 'compat-v1', 301);
      const artifact2 = await writeArtifact(fixture, 'compat-v2', 302);
      const artifact3 = await writeArtifact(fixture, 'compat-v3', 303);
      const hnsw16 = {
        MILVUS_INDEX_TYPE: 'HNSW',
        MILVUS_HNSW_M: '16',
        MILVUS_HNSW_EF_CONSTRUCTION: '200',
        MILVUS_HNSW_EF: '64'
      };
      const hnsw32 = {
        MILVUS_INDEX_TYPE: 'HNSW',
        MILVUS_HNSW_M: '32',
        MILVUS_HNSW_EF_CONSTRUCTION: '400',
        MILVUS_HNSW_EF: '128'
      };
      const first = await runCli(fixture, ['sync', artifact1]);
      expect(first.ok, JSON.stringify(first.payload)).toBe(true);
      const v1 = String(first.payload.physicalName);
      const second = await runCli(fixture, ['sync', artifact2], { env: hnsw16 });
      expect(second.ok, JSON.stringify(second.payload)).toBe(true);
      const v2 = String(second.payload.physicalName);
      const third = await runCli(fixture, ['sync', artifact3], { env: hnsw32 });
      expect(third.ok, JSON.stringify(third.payload)).toBe(true);
      const v3 = String(third.payload.physicalName);
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(v3);
      const callsBefore = fixture.fake.state.aliasCalls.length;

      const flatUnderHnsw = await runCli(fixture, ['rollback', v1], { env: hnsw32 });
      expect(flatUnderHnsw.ok).toBe(false);
      expect(flatUnderHnsw.errorCode).toBe('vector_rollback_incompatible');
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(v3);
      const paramMismatch = await runCli(fixture, ['rollback', v2], { env: hnsw32 });
      expect(paramMismatch.ok).toBe(false);
      expect(paramMismatch.errorCode).toBe('vector_rollback_incompatible');
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(v3);
      expect(fixture.fake.state.aliasCalls).toHaveLength(callsBefore);

      const sameHnsw = await runCli(fixture, ['rollback', v2], { env: hnsw16 });
      expect(sameHnsw.ok, JSON.stringify(sameHnsw.payload)).toBe(true);
      expect(sameHnsw.payload).toMatchObject({
        target: v2,
        current: v2,
        embeddingCalls: 0
      });
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(v2);

      const sameFlat = await runCli(fixture, ['rollback', v1]);
      expect(sameFlat.ok, JSON.stringify(sameFlat.payload)).toBe(true);
      expect(sameFlat.payload).toMatchObject({ target: v1, current: v1, embeddingCalls: 0 });
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(v1);
    } finally {
      fixture.cleanup();
    }
  }, 30_000);

  it('recover 必须证明旧进程退出并核验目标版本已验兼容且可加载，否则保留未决阻断', async () => {
    const fixture = setupVectorProject({ timeoutMs: 150 });
    try {
      const { pending, to, artifact } = await createIssuedPending(fixture, 'commit');
      const operationId = String(pending.operationId);
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(to);

      const live = await runCli(fixture, [
        'recover',
        `--operation=${operationId}`,
        '--confirm-stop-write'
      ]);
      expect(live.ok).toBe(false);
      expect(live.errorCode).toBe('vector_recover_denied');
      expect(readRecord(fixture).pending).not.toBeNull();

      const record = readRecord(fixture);
      const noPid: Record<string, unknown> = { ...record, pending: { ...pending } };
      delete (noPid.pending as Record<string, unknown>).issuerPid;
      writeRecord(fixture, noPid);
      const missingProof = await runCli(fixture, [
        'recover',
        `--operation=${operationId}`,
        '--confirm-stop-write'
      ]);
      expect(missingProof.errorCode).toBe('vector_recover_denied');
      expect(readRecord(fixture).pending).not.toBeNull();

      const dead = deadPid();
      const proof: Record<string, unknown> = { ...record, pending: { ...pending, issuerPid: dead } };
      const releases = proof.releases as Array<Record<string, unknown>>;
      const targetIndex = releases.findIndex((item) => item.physicalName === to);
      const targetRelease = releases[targetIndex]!;
      const stagingRecord = {
        ...proof,
        releases: releases.map((item, index) => {
          if (index === targetIndex) return { ...item, status: 'staging' };
          return item;
        })
      };
      writeRecord(fixture, stagingRecord);
      const unverified = await runCli(fixture, [
        'recover',
        `--operation=${operationId}`,
        '--confirm-stop-write'
      ]);
      expect(unverified.ok).toBe(false);
      expect(unverified.errorCode).toBe('vector_recover_denied');
      expect(readRecord(fixture).pending).not.toBeNull();

      const wrongIndexRecord = {
        ...proof,
        releases: releases.map((item, index) => {
          if (index === targetIndex) {
            return {
              ...item,
              index: { type: 'HNSW', metricType: 'COSINE', m: 16, efConstruction: 200, ef: 64 }
            };
          }
          return item;
        })
      };
      writeRecord(fixture, wrongIndexRecord);
      const incompatible = await runCli(fixture, [
        'recover',
        `--operation=${operationId}`,
        '--confirm-stop-write'
      ]);
      expect(incompatible.ok).toBe(false);
      expect(incompatible.errorCode).toBe('vector_recover_denied');
      expect(readRecord(fixture).pending).not.toBeNull();

      writeRecord(fixture, proof);
      fixture.fake.state.failNext('loadCollection', () => ({
        status: { error_code: 1, reason: 'load denied' }
      }));
      const loadDenied = await runCli(fixture, [
        'recover',
        `--operation=${operationId}`,
        '--confirm-stop-write'
      ]);
      expect(loadDenied.ok).toBe(false);
      expect(loadDenied.errorCode).toBe('vector_publish_verification_failed');
      expect(readRecord(fixture).pending).not.toBeNull();

      const recovered = await runCli(fixture, [
        'recover',
        `--operation=${operationId}`,
        '--confirm-stop-write'
      ]);
      expect(recovered.ok, JSON.stringify(recovered.payload)).toBe(true);
      expect(recovered.payload).toMatchObject({
        ok: true,
        command: 'recover',
        current: to,
        actualAlias: to,
        pending: null
      });
      const after = readRecord(fixture);
      expect(after.pending).toBeNull();
      expect(after.current).toBe(to);
      const afterReleases = after.releases as Array<Record<string, unknown>>;
      expect(afterReleases.find((item) => item.physicalName === to)).toMatchObject({
        status: 'published'
      });
      expect((targetRelease as Record<string, unknown>).verifiedAt).toBeTruthy();

      const reused = await runCli(fixture, ['sync', artifact]);
      expect(reused.ok, JSON.stringify(reused.payload)).toBe(true);
      expect(reused.payload).toMatchObject({ reused: true, published: false, current: to });
    } finally {
      fixture.cleanup();
    }
  }, 30_000);

  it('recover 在旧 Alias 保持原版时核验目标版本后清除未决，不改变当前 Alias', async () => {
    const fixture = setupVectorProject({ timeoutMs: 150 });
    try {
      const { pending, from, to, artifact } = await createIssuedPending(fixture, 'hang');
      const record = readRecord(fixture);
      writeRecord(fixture, {
        ...record,
        pending: { ...pending, issuerPid: deadPid() }
      });
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(from);
      const recovered = await runCli(fixture, [
        'recover',
        `--operation=${String(pending.operationId)}`,
        '--confirm-stop-write'
      ]);
      expect(recovered.ok, JSON.stringify(recovered.payload)).toBe(true);
      expect(recovered.payload).toMatchObject({
        current: from,
        actualAlias: from,
        pending: null
      });
      const after = readRecord(fixture);
      expect(after.current).toBe(from);
      expect(after.pending).toBeNull();
      expect(
        (after.releases as Array<Record<string, unknown>>).find((item) => item.physicalName === to)
          ?.status
      ).toBe('verified');
      const synced = await runCli(fixture, ['sync', artifact]);
      expect(synced.ok, JSON.stringify(synced.payload)).toBe(true);
      expect(synced.payload.current).toBe(to);
    } finally {
      fixture.cleanup();
    }
  }, 30_000);

  it('过期锁不自动抢占；双进程同时争抢时仅一个进入管理写，其余稳定阻断', async () => {
    const fixture = setupVectorProject();
    try {
      const artifact = await writeArtifact(fixture, 'lock-stale', 401);
      const lockPath = join(fixture.projectRoot, '.shopcare', 'vector', 'publish.lock');
      mkdirSync(lockPath, { recursive: true });
      writeFileSync(
        join(lockPath, 'owner.json'),
        JSON.stringify({ pid: deadPid(), token: 'expired', createdAt: '2026-12-26T00:00:00.000Z' })
      );
      const stale = await runCli(fixture, ['sync', artifact]);
      expect(stale.ok).toBe(false);
      expect(stale.errorCode).toBe('vector_publish_locked');
      expect(existsSync(lockPath)).toBe(true);
      expect(fixture.fake.state.aliasCalls).toHaveLength(0);
      rmSync(lockPath, { recursive: true, force: true });

      const childScript = `
        import { existsSync, readFileSync, writeFileSync } from 'node:fs';
        import { runVectorCli } from './src/server/faq/policy-vectors/vector-cli.ts';
        import { createFakeMilvus } from './tests/support/fake-vector-milvus.ts';
        const state = JSON.parse(readFileSync(process.env.UW_STATE_FILE, 'utf8'));
        const fake = createFakeMilvus();
        for (const [username, password] of [
          [state.credentials.managerUsername, state.credentials.managerPassword],
          [state.credentials.readerUsername, state.credentials.readerPassword]
        ]) {
          fake.state.users.set(username, password);
          fake.state.permissions.set(username, '*');
        }
        const ready = process.env.UW_READY_FILE;
        const gate = process.env.UW_GATE_FILE;
        if (ready && gate) {
          fake.state.failNext('createCollection', async () => {
            writeFileSync(ready, '1');
            while (!existsSync(gate)) {
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
            return undefined;
          });
        }
        await runVectorCli(JSON.parse(process.env.UW_ARGS), {
          projectRoot: process.env.UW_PROJECT_ROOT,
          env: {},
          loadSdk: async () => fake.sdk,
          embeddingModel: 'stub-embedding',
          embeddingDimensions: 4
        });
      `;
      const spawnChild = (name: string, env: Record<string, string>) =>
        new Promise<{ status: number | null; stdout: string; stderr: string }>((resolvePromise, rejectPromise) => {
          const child = spawn(
            process.execPath,
            ['--import', 'tsx', '--input-type=module', '-e', childScript],
            {
              cwd: process.cwd(),
              env: {
                ...process.env,
                ...env,
                UW_STATE_FILE: fixture.stateFile,
                UW_PROJECT_ROOT: fixture.projectRoot,
                UW_ARGS: JSON.stringify(['sync', artifact])
              },
              stdio: ['ignore', 'pipe', 'pipe']
            }
          );
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (chunk) => {
            stdout += String(chunk);
          });
          child.stderr.on('data', (chunk) => {
            stderr += String(chunk);
          });
          child.once('error', () => rejectPromise(new Error(`无法启动锁竞争子进程 ${name}`)));
          child.once('close', (status) => resolvePromise({ status, stdout, stderr }));
        });

      const readyFile = join(fixture.projectRoot, 'lock-ready');
      const gateFile = join(fixture.projectRoot, 'lock-gate');
      const firstPromise = spawnChild('holder', {
        UW_READY_FILE: readyFile,
        UW_GATE_FILE: gateFile
      });
      const deadline = Date.now() + 15_000;
      while (!existsSync(readyFile) && Date.now() < deadline) {
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
      }
      expect(existsSync(readyFile)).toBe(true);
      const contender = await spawnChild('contender', {});
      expect(contender.status).toBe(1);
      expect(JSON.parse(contender.stderr.trim().split(/\r?\n/u).at(-1) ?? '{}')).toMatchObject({
        ok: false,
        code: 'vector_publish_locked'
      });
      writeFileSync(gateFile, '1');
      const holder = await firstPromise;
      expect(holder.status, `${holder.stdout}${holder.stderr}`).toBe(0);
      const holderOut = JSON.parse(holder.stdout.trim()) as Record<string, unknown>;
      expect(holderOut.ok).toBe(true);
      expect(existsSync(lockPath)).toBe(false);

      // 持锁竞争证明：无第二个写者成功。
      mkdirSync(lockPath, { recursive: true });
      writeFileSync(
        join(lockPath, 'owner.json'),
        JSON.stringify({ pid: deadPid(), token: 'expired-2', createdAt: '2026-12-26T00:00:00.000Z' })
      );
      const [a, b] = await Promise.all([
        spawnChild('stale-a', {}),
        spawnChild('stale-b', {})
      ]);
      for (const result of [a, b]) {
        expect(result.status).toBe(1);
        expect(JSON.parse(result.stderr.trim().split(/\r?\n/u).at(-1) ?? '{}')).toMatchObject({
          ok: false,
          code: 'vector_publish_locked'
        });
      }
      expect(existsSync(lockPath)).toBe(true);
      rmSync(lockPath, { recursive: true, force: true });
    } finally {
      fixture.cleanup();
    }
  }, 30_000);

  it('权限撤销后同步拒绝写入且原 Alias 保持，恢复权限后可重试成功', async () => {
    const fixture = setupVectorProject();
    try {
      const artifact1 = await writeArtifact(fixture, 'revoke-v1', 501);
      const artifact2 = await writeArtifact(fixture, 'revoke-v2', 502);
      const first = await runCli(fixture, ['sync', artifact1]);
      const v1 = String(first.payload.physicalName);
      expect(first.ok).toBe(true);
      const readerPermissions = fixture.fake.state.permissions.get('shopcare_vector_reader');
      fixture.fake.state.permissions.set('shopcare_vector_reader', new Set());
      const denied = await runCli(fixture, ['sync', artifact2]);
      expect(denied.ok).toBe(false);
      expect(fixture.fake.state.aliases.get('shopcare_policy_vectors')).toBe(v1);
      expect(fixture.fake.state.aliasCalls).toHaveLength(1);
      if (readerPermissions === '*') {
        fixture.fake.state.permissions.set('shopcare_vector_reader', '*');
      } else {
        fixture.fake.state.permissions.set(
          'shopcare_vector_reader',
          readerPermissions ?? new Set()
        );
      }
      const retried = await runCli(fixture, ['sync', artifact2]);
      expect(retried.ok, JSON.stringify(retried.payload)).toBe(true);
      expect(retried.payload).toMatchObject({ published: true, current: retried.payload.physicalName });
    } finally {
      fixture.cleanup();
    }
  }, 30_000);
});
