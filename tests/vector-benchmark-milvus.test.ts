import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildBenchCollection, openBenchBackend } from '../scripts/bench/vector-backend.js';
import { createVectorData, vectorBytes } from '../scripts/bench/vector-data.js';
import { cleanupBenchInstance, startBenchInstance } from '../scripts/bench/vector-instance.js';
import { classifyMilvusError, milvusStatusOk, milvusStatusOf } from '../src/server/faq/policy-vectors/milvus-store.js';

function runFixture() {
  const runId = randomBytes(8).toString('hex');
  const runDirectory = resolve('reports', 'vector-store-benchmark', runId);
  return { runId, runDirectory };
}

async function newRun() {
  const { runId, runDirectory } = runFixture();
  await mkdir(runDirectory, { recursive: true });
  return { runId, runDirectory };
}

function allNegativeCorpus() {
  const rows = [[1, 0, 0, 0], [1, 1, 0, 0], [1, 2, 0, 0]].map((values) => new Float32Array(values));
  const digest = createHash('sha256');
  rows.forEach((row) => digest.update(vectorBytes(row)));
  return {
    size: rows.length,
    dimension: 4,
    fingerprint: digest.digest('hex'),
    rowId: (index: number) => `vec-${String(index).padStart(7, '0')}`,
    rowVector: (index: number) => rows[index]!
  };
}

describe('向量基准目标限制', () => {
  it('拒绝远程端点和业务 Compose 项目名', async () => {
    const run = runFixture();
    await expect(startBenchInstance({ ...run, endpoint: '192.0.2.40:19530' })).rejects.toThrow(/endpoint|scope/u);
    await expect(startBenchInstance({ ...run, project: 'shopcare-vector' })).rejects.toThrow(/project|scope/u);
  });

  it('原始 Memory 路径保留全部三个负分结果', async () => {
    const data = allNegativeCorpus();
    const backend = await openBenchBackend(data, { kind: 'memory' }, undefined, 2_000);
    try {
      const raw = await backend.search(new Float32Array([-1, 0, 0, 0]), 5, 2_000);
      expect(raw.hits.map((hit) => hit.id)).toEqual([data.rowId(2), data.rowId(1), data.rowId(0)]);
      expect(raw.hits.every((hit) => hit.score < 0)).toBe(true);
    } finally {
      await backend.close();
    }
  });
});

async function expectPermissionDenied(call: () => Promise<unknown>): Promise<void> {
  const code = await call().then(
    (response) => (milvusStatusOk(response) ? 'unexpected_success' : classifyMilvusError(milvusStatusOf(response)).code),
    (error: unknown) => classifyMilvusError(error).code
  );
  expect(code).toBe('vector_store_permission_denied');
}

// 全量测试不依赖 Docker。显式运行时仅创建本测试登记的合成实例。
describe.runIf(process.env.SHOPCARE_VECTOR_BENCH_REAL_TESTS === '1')('真实隔离向量基准', () => {
  it('拒绝被另一本地服务占用的端口且从未连接该服务', async () => {
    const run = await newRun();
    let attempts = 0;
    const localService = createServer((socket) => {
      attempts += 1;
      socket.destroy();
    });
    await new Promise<void>((accept, reject) => {
      localService.once('error', reject);
      localService.listen(0, '127.0.0.1', accept);
    });
    try {
      const address = localService.address();
      if (!address || typeof address === 'string') throw new Error('test_loopback_fixture_unavailable');
      await expect(startBenchInstance({ ...run, endpoint: `127.0.0.1:${address.port}` })).rejects.toThrow();
      expect(attempts).toBe(0);
    } finally {
      await new Promise<void>((accept, reject) => {
        localService.close((error) => {
          if (error) reject(error);
          else accept();
        });
      });
    }
  }, 120_000);

  it('拒绝同名运行与另一实例的端点，故障清理保留报告与其他运行的哨兵', async () => {
    const run = await newRun();
    const otherRun = await newRun();
    const reportFile = resolve(run.runDirectory, 'retained-evidence.json');
    const reportContent = '{"check":"retained"}\n';
    await writeFile(reportFile, reportContent, { flag: 'wx' });
    const data = createVectorData({ size: 1_000, dimension: 16, seed: 2 });
    const query = data.queries('readiness', 1)[0]!;
    const flat = { kind: 'flat' } as const;
    let scoped: Awaited<ReturnType<typeof openBenchBackend>> | undefined;
    let sentinel: Awaited<ReturnType<typeof openBenchBackend>> | undefined;
    let activeInstance: Awaited<ReturnType<typeof startBenchInstance>> | undefined;
    let runNeedsCleanup = false;
    const foreignCollections = new Set<string>();
    const unregisteredName = `sentinel_${run.runId}`;
    const sentinelGroup = 'n1000_holdout_flat';
    const negativeGroup = 'n3_holdout_flat';
    const activeGroup = 'n1000_holdout_flat';
    const interruptedGroup = 'n1000_tuning_flat';
    try {
      const other = await startBenchInstance(otherRun);
      const sentinelCollection = await buildBenchCollection(other, sentinelGroup, data, flat);
      sentinel = await openBenchBackend(data, flat, sentinelCollection.target, 2_000);
      const sentinelBefore = await sentinel.search(query.vector, 5, 2_000);
      expect(sentinelBefore.hits).toHaveLength(5);

      // 端口属于另一独立合成配置。错误申请不得连接、复用或清除该实例。
      await expect(startBenchInstance({ ...run, endpoint: sentinelCollection.target.address }))
        .rejects.toThrow('bench_endpoint_already_in_use');
      await expect(cleanupBenchInstance({ ...run, runDirectory: otherRun.runDirectory }))
        .rejects.toThrow('bench_cleanup_manifest_identity_mismatch');
      expect(await sentinel.search(query.vector, 5, 2_000)).toEqual(sentinelBefore);
      runNeedsCleanup = true;
      const instance = await startBenchInstance(run);
      activeInstance = instance;
      await expect(startBenchInstance(run)).rejects.toThrow('bench_project_preexisting');

      const negativeData = allNegativeCorpus();
      const negativeCollection = await buildBenchCollection(
        instance, negativeGroup, negativeData, flat
      );
      const negativeBackend = await openBenchBackend(negativeData, flat, negativeCollection.target);
      try {
        const negative = await negativeBackend.search(new Float32Array([-1, 0, 0, 0]), 5, 2_000);
        expect(negative.hits.map((hit) => hit.id)).toEqual([
          negativeData.rowId(2), negativeData.rowId(1), negativeData.rowId(0)
        ]);
        expect(negative.hits.every((hit) => hit.score < 0)).toBe(true);
      } finally {
        await negativeBackend.close();
      }
      await instance.deleteCollection(negativeGroup);

      const collection = await buildBenchCollection(instance, activeGroup, data, flat);
      await expect(openBenchBackend({ ...data, fingerprint: '0'.repeat(64) }, flat, collection.target))
        .rejects.toThrow(/fingerprint|mismatch|scope|binding/u);
      scoped = await openBenchBackend(data, flat, collection.target, 2_000);
      const baseline = await scoped.search(query.vector, 5, 2_000);
      expect(baseline.hits).toHaveLength(5);

      const sdk = await import('@zilliz/milvus2-sdk-node');
      const reader = new sdk.MilvusClient({
        ...collection.target, timeout: 2_000, maxRetries: 0, logLevel: 'silent'
      });
      try {
        const collection_name = collection.target.physicalName;
        await expectPermissionDenied(() => reader.insert({
          collection_name,
          data: [{ clause_id: 'denied-write', publish_id: data.fingerprint, vector: [...query.vector] }]
        }));
        await expectPermissionDenied(() => reader.releaseCollection({ collection_name }));
        await expectPermissionDenied(() => reader.dropCollection({ collection_name }));
        expect(await scoped.search(query.vector, 5, 2_000)).toEqual(baseline);
      } finally {
        await reader.closeConnection();
      }

      const abort = new AbortController();
      const interruptedData = {
        ...data,
        rowVector(position: number) {
          if (position === 0) abort.abort(new Error('test_bench_build_interrupted'));
          return data.rowVector(position);
        }
      };
      const interrupted = buildBenchCollection(
        instance, interruptedGroup, interruptedData, flat, 60_000, abort.signal
      );
      await expect(interrupted).rejects.toThrow('test_bench_build_interrupted');
      const partialName = instance.readonlyTarget(interruptedGroup).physicalName;
      const partial = await instance.withAdmin((client) => client.hasCollection({
        collection_name: partialName
      }));
      expect(partial.value).toBe(true);

      // 即使未登记集合位于这次实验的容器中，清理也必须保留它并返回失败。
      const createSentinel = async (collectionName: string) => {
        const created = await instance.withAdmin((client) => client.createCollection({
          collection_name: collectionName,
          description: 'synthetic test sentinel',
          fields: [
            { name: 'clause_id', data_type: 'VarChar', is_primary_key: true, max_length: 128 },
            { name: 'vector', data_type: 'FloatVector', dim: 16 }
          ]
        }));
        expect(milvusStatusOk(created)).toBe(true);
        foreignCollections.add(collectionName);
      };
      const removeSentinel = async (collectionName: string) => {
        const preserved = await instance.withAdmin((client) => client.hasCollection({
          collection_name: collectionName
        }));
        expect(preserved.value).toBe(true);
        const removedSentinel = await instance.withAdmin((client) => client.dropCollection({
          collection_name: collectionName
        }));
        expect(milvusStatusOk(removedSentinel)).toBe(true);
        foreignCollections.delete(collectionName);
      };
      await createSentinel(unregisteredName);
      await expect(cleanupBenchInstance(run)).rejects.toThrow('bench_cleanup_unregistered_collection');
      await removeSentinel(unregisteredName);

      const lookalike = negativeCollection.target.physicalName;
      await createSentinel(lookalike);
      await expect(instance.deleteCollection(negativeGroup)).rejects.toThrow(/owner|identity/u);
      await expect(cleanupBenchInstance(run)).rejects.toThrow(/owner|identity/u);
      await removeSentinel(lookalike);

      // 模拟建库后查询阶段未完成的恢复，只清除登记的运行实例。
      const receipt = await cleanupBenchInstance(run);
      if (receipt.status === 'absent') throw new Error('test_bench_cleanup_receipt_absent');
      expect(receipt).toMatchObject({
        status: 'cleaned',
        remaining: { container: [], volume: [], network: [] },
        network: instance.identity.networkId
      });
      const plannedContainers = instance.identity.resources.map(({ containerId }) => containerId);
      const plannedVolumes = instance.identity.resources.map(({ volume }) => volume);
      expect(receipt.containers.sort()).toEqual(plannedContainers.sort());
      expect(receipt.volumes.sort()).toEqual(plannedVolumes.sort());
      expect(await readFile(reportFile, 'utf8')).toBe(reportContent);
      await expect(scoped.search(query.vector, 5, 2_000)).rejects.toThrow();
      expect(await sentinel.search(query.vector, 5, 2_000)).toEqual(sentinelBefore);
      expect(await cleanupBenchInstance(run)).toMatchObject({ status: 'already_cleaned' });
      runNeedsCleanup = false;
    } finally {
      await scoped?.close();
      await sentinel?.close();
      await Promise.all([...foreignCollections].map((name) => activeInstance?.withAdmin((client) =>
        client.dropCollection({ collection_name: name }))));
      await Promise.all([
        runNeedsCleanup ? cleanupBenchInstance(run) : undefined,
        cleanupBenchInstance(otherRun)
      ]);
    }
  }, 360_000);
});
