import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statfsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout } from 'node:timers/promises';
import { buildBenchCollection, type BenchActual, type BenchIndex } from './vector-backend.js';
import {
  createVectorData, fingerprintQueries, writeVectorData,
  type VectorData, type VectorQueryGroup, type VectorRow
} from './vector-data.js';
import { cleanupBenchInstance, startBenchInstance } from './vector-instance.js';
import { buildProtocol, rotate, type BenchCommand, type BenchProfile, type BenchProtocol } from './vector-plan.js';
import { startBenchWorker, type BenchWorkerExit } from './vector-process.js';
import { loadBenchRecovery, verifyRecoveredQueries, type BenchRecovery } from './vector-recovery.js';
import { failureCode, sameActual, type RoundObservation } from './vector-round.js';
import {
  createExactReference, fingerprintBenchIndex, selectTuningCandidate, summarizeRound,
  type BenchRoundSummary, type ExactTopK, type TuningPoint, type TuningSelection
} from './vector-score.js';
import type { AppSample } from './vector-worker.js';

type Group = 'tuning' | 'holdout';
type RunStatus = 'running' | 'complete' | 'incomplete';
type ItemStatus = 'planned' | 'complete' | 'incomplete';
type Instance = Awaited<ReturnType<typeof startBenchInstance>>;
type DatabaseSample = Awaited<ReturnType<Instance['sampleMemory']>>;
type BuildResult = Awaited<ReturnType<typeof buildBenchCollection>>;
type Hnsw = Extract<BenchIndex, { kind: 'hnsw' }>;

interface QuerySetEntry {
  group: VectorQueryGroup;
  count: number;
  fingerprint: string;
  queryIds: string[];
  generatedAt: string;
  generationMs: number;
  truthPath?: string;
  truthWriteMs?: number;
}

interface DatasetEntry {
  size: number;
  dimensions: number;
  seed: number;
  fingerprint: string;
  corpusPath: string;
  corpusBytes: number;
  querySets: QuerySetEntry[];
  generationMs: number;
  corpusWriteMs: number;
  referenceMs: number;
}

interface QuerySet {
  entry: QuerySetEntry;
  queries: VectorRow[];
  reference: Map<string, ExactTopK>;
}

interface Phase {
  planned: number;
  wallMs: number;
  observations: RoundObservation[];
}

interface Window { roundId: string; start: string; end: string }

interface DatabaseResources {
  status: 'measured' | 'missing' | 'not_applicable';
  diskBefore?: DatabaseSample;
  diskAfter?: DatabaseSample;
  baseline?: DatabaseSample;
  buildSamples?: DatabaseSample[];
  querySamples?: DatabaseSample[];
  queryWindows?: Window[];
  errors?: string[];
}

interface GroupResources {
  app: {
    storage: { beforeBytes: number; afterBytes: number; method: string };
    samples: AppSample[];
    baseline?: AppSample;
    afterPrepare?: AppSample;
    queryWindows: Window[];
  };
  database: DatabaseResources;
}

export interface GroupEvidence {
  size: number;
  index: BenchIndex;
  group: Group;
  actual?: BenchActual;
  phases?: Record<string, number>;
  resources?: GroupResources;
  readiness?: Phase;
  first?: Phase;
  warmup?: Phase;
  workerExit?: BenchWorkerExit;
  status: ItemStatus;
  failureCode?: string;
}

export interface RoundEntry {
  roundId: string;
  group: Group;
  size: number;
  index: BenchIndex;
  repeat: number;
  concurrency: number;
  path: string;
  physicalName?: string;
  summary?: BenchRoundSummary;
  status: ItemStatus;
}

export interface BenchRunManifest {
  runId: string;
  profile: BenchProfile;
  status: RunStatus;
  startedAt: string;
  finishedAt?: string;
  plan: BenchProtocol;
  source: { head: string; aggregateSha256: string; fileCount: number };
  environment: ReturnType<typeof hostEnvironment>;
  instance?: Instance['identity'];
  datasets: DatasetEntry[];
  rounds: RoundEntry[];
  groups: GroupEvidence[];
  candidateLock?: TuningSelection & { indexFingerprint: string; lockedAt: string; tuningPhysicalName?: string };
  recovery?: BenchRecovery['provenance'];
  cleanup?: Awaited<ReturnType<typeof cleanupBenchInstance>> | { status: 'failed'; code: string };
  report?: { complete: boolean; problems: readonly string[]; renderTimeMs: number };
  errors: string[];
  optionalMillion: 'not_run' | 'run';
}

function digest(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function sourceFiles() {
  const git = (args: string[]) => execFileSync('git', args, { encoding: 'utf8', windowsHide: true });
  const head = git(['rev-parse', 'HEAD']).trim();
  const protocolArchive = 'openspec/changes/archive/2026-12-27-benchmark-vector-store';
  const paths = git(['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--',
    'src', 'scripts', 'tests', 'package.json', 'pnpm-lock.yaml', 'tsconfig*.json', 'vitest.config.ts',
    '.github/workflows/ci.yml', 'compose*.yaml', 'Dockerfile',
    `${protocolArchive}/design.md`, `${protocolArchive}/specs`
  ]);
  const files = [...new Set(paths.split('\0').filter(Boolean))].sort().map((path) =>
    ({ path, sha256: digest(readFileSync(path)) }));
  return { head, aggregateSha256: digest(JSON.stringify(files)), files };
}

function hostEnvironment(directory: string) {
  const filesystem = statfsSync(directory);
  return {
    node: process.version,
    platform: process.platform,
    architecture: process.arch,
    osRelease: os.release(),
    cpu: os.cpus()[0]?.model,
    logicalCpus: os.cpus().length,
    nodeAvailableParallelism: os.availableParallelism(),
    memoryTotalBytes: os.totalmem(),
    memoryFreeAtStartBytes: os.freemem(),
    applicationCpuScope: 'single Node event loop per measurement, OS schedules available logical CPUs',
    reportStorage: {
      method: 'node.fs.statfs',
      filesystemTypeCode: filesystem.type,
      blockBytes: filesystem.bsize,
      availableBytes: filesystem.bavail * filesystem.bsize
    },
    sdk: JSON.parse(readFileSync('node_modules/@zilliz/milvus2-sdk-node/package.json', 'utf8')).version as string
  };
}

function persistError(stage: 'write' | 'rename', error: unknown): Error {
  const errno = (error as NodeJS.ErrnoException | undefined)?.code;
  return new Error(`bench_persist_${stage}_${typeof errno === 'string' && /^[A-Z0-9]+$/.test(errno) ? errno.toLowerCase() : 'unknown'}`);
}

/** Windows 读者可能短暂阻止替换。始终保留已发布文件，重试只作用于同一临时记录。 */
export async function persistJson(path: string, data: unknown, replace = rename): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, { flush: true });
  } catch (error) {
    throw persistError('write', error);
  }
  const waits = [25, 50, 100, 200, 400, 800, 1_000, 1_000];
  for (let attempt = 0; ; attempt += 1) {
    try {
      await replace(temporary, path);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      const wait = waits[attempt];
      if (wait === undefined || !code || !['EPERM', 'EBUSY', 'EACCES'].includes(code)) throw persistError('rename', error);
      await setTimeout(wait);
    }
  }
}

function phase(observations: RoundObservation[], wallMs: number, planned: number): Phase {
  return { planned, wallMs, observations };
}

function completePhase(value: Phase, topK: number): boolean {
  return value.observations.length === value.planned &&
    value.observations.every(({ status, hits }) => status === 'ok' && hits.length === topK);
}

function indexLabel(index: BenchIndex): string {
  return index.kind === 'hnsw' ? `hnsw_m${index.m}_ec${index.efConstruction}_ef${index.ef}` : index.kind;
}

function buildLabel(size: number, group: Group, index: BenchIndex): string {
  return `n${size}_${group}_${index.kind}${index.kind === 'hnsw' ? `_m${index.m}` : ''}`;
}

async function collectSample(
  take: () => Promise<DatabaseSample>,
  evidence: DatabaseResources,
  field: string
): Promise<DatabaseSample | undefined> {
  try {
    return await take();
  } catch (error) {
    evidence.status = 'missing';
    (evidence.errors ??= []).push(`${field}:${failureCode(error, 'bench_resource_sample_failed')}`);
    return undefined;
  }
}

function monitorMemory(instance: Instance, output: DatabaseSample[], evidence: DatabaseResources, intervalMs: number) {
  let collecting: Promise<void> | undefined;
  function take() {
    if (!collecting) {
      collecting = collectSample(() => instance.sampleMemory(), evidence, 'memory').then((value) => {
        if (value !== undefined) output.push(value);
        collecting = undefined;
      });
    }
  }
  take();
  const timer = setInterval(take, intervalMs).unref();
  return async () => {
    clearInterval(timer);
    await collecting;
  };
}

class BenchmarkRun {
  private instance?: Instance;

  constructor(
    private readonly directory: string,
    private readonly manifest: BenchRunManifest,
    private readonly signal: AbortSignal,
    private readonly recovery?: BenchRecovery
  ) {}

  private get plan() {
    return this.manifest.plan;
  }

  persist() {
    return persistJson(join(this.directory, 'run.json'), this.manifest);
  }

  private event(stage: string, detail: Record<string, string | number> = {}) {
    process.stdout.write(`${JSON.stringify({ runId: this.manifest.runId, stage, ...detail })}\n`);
  }

  async execute(command: Extract<BenchCommand, { kind: 'run' }>) {
    this.instance = await startBenchInstance({
      runId: this.manifest.runId,
      runDirectory: this.directory,
      project: command.project,
      endpoint: command.endpoint
    });
    this.manifest.instance = this.instance.identity;
    await this.persist();
    this.event('instance-ready');

    const orderedSizes = this.plan.profile === 'standard' && !this.recovery ?
      [this.plan.tuning.size, 10_000] : this.plan.sizes;
    for (const size of orderedSizes) {
      this.signal.throwIfAborted();
      const { data, entry } = await this.prepareDataset(size);
      let chosen: Hnsw = this.plan.fixedHnsw;
      if (size === this.plan.tuning.size && this.plan.profile === 'standard') {
        const tuning = await this.prepareQueries(data, entry, 'tuning');
        const scan = await this.scan(data, entry, tuning);
        chosen = { kind: 'hnsw', ...scan.index };
        const matching = this.manifest.groups.find((item) =>
          item.group === 'tuning' && indexLabel(item.index) === indexLabel(chosen));
        this.manifest.candidateLock = {
          ...scan,
          indexFingerprint: fingerprintBenchIndex(data, indexLabel(chosen)),
          lockedAt: new Date().toISOString(),
          tuningPhysicalName: matching?.actual?.physicalName
        };
        await persistJson(join(this.directory, 'candidate-lock.json'), this.manifest.candidateLock);
        await this.persist();
        this.event('candidate-locked', { index: indexLabel(chosen) });
      } else if (this.manifest.candidateLock) {
        chosen = { kind: 'hnsw', ...this.manifest.candidateLock.index };
      }
      this.signal.throwIfAborted();
      const holdout = await this.prepareQueries(data, entry, 'holdout');
      await this.measure(data, entry, holdout, [
        { kind: 'memory' }, { kind: 'flat' }, chosen
      ]);
    }
    this.signal.throwIfAborted();
  }

  private async prepareDataset(size: number) {
    const started = performance.now();
    const data = createVectorData({ size, dimension: this.plan.dimension, seed: this.plan.seed });
    const generationMs = performance.now() - started;
    if (this.recovery && (data.fingerprint !== this.recovery.dataset.fingerprint ||
      data.size !== this.recovery.dataset.size || data.dimension !== this.recovery.dataset.dimensions)) {
      throw new Error('bench_recovery_corpus_mismatch');
    }
    const corpusPath = `inputs/${size}/corpus.f32le`;
    await mkdir(join(this.directory, 'inputs', String(size)), { recursive: true });
    const writeStarted = performance.now();
    await writeVectorData(join(this.directory, corpusPath), data);
    const entry: DatasetEntry = {
      size,
      dimensions: data.dimension,
      seed: data.seed,
      fingerprint: data.fingerprint,
      corpusPath,
      corpusBytes: data.size * data.dimension * Float32Array.BYTES_PER_ELEMENT,
      querySets: [],
      generationMs,
      corpusWriteMs: performance.now() - writeStarted,
      referenceMs: 0
    };
    this.manifest.datasets.push(entry);
    await this.persist();
    this.event('dataset-ready', { size });
    return { data, entry };
  }

  private async prepareQueries(data: VectorData, dataset: DatasetEntry, group: VectorQueryGroup): Promise<QuerySet> {
    const started = performance.now();
    const generatedAt = new Date().toISOString();
    const queries = data.queries(group, this.plan.queryCounts[group]);
    const querySet: QuerySetEntry = {
      group,
      count: queries.length,
      fingerprint: fingerprintQueries(queries),
      queryIds: queries.map(({ id }) => id),
      generatedAt,
      generationMs: performance.now() - started
    };
    if (new Set(querySet.queryIds).size !== querySet.count ||
      dataset.querySets.some((other) => other.queryIds.some((id) => querySet.queryIds.includes(id)))) {
      throw new Error('bench_query_group_overlap');
    }
    const measured = group === 'holdout' || group === 'tuning';
    const referenceStarted = performance.now();
    const reference = measured ? createExactReference(data, queries) : new Map<string, ExactTopK>();
    const referenceMs = performance.now() - referenceStarted;
    if (measured) {
      const file = `inputs/${dataset.size}/${group}-truth.json`;
      const writeStarted = performance.now();
      await persistJson(join(this.directory, file), [...reference]);
      querySet.truthPath = file;
      querySet.truthWriteMs = performance.now() - writeStarted;
      dataset.referenceMs += referenceMs;
    }
    if (this.recovery) {
      const truth = querySet.truthPath ? await readFile(join(this.directory, querySet.truthPath)) : undefined;
      verifyRecoveredQueries(this.recovery, querySet, truth);
    }
    dataset.querySets.push(querySet);
    await this.persist();
    if (measured) this.event('reference-ready', { size: dataset.size, group, queries: querySet.count });
    return { entry: querySet, queries, reference };
  }

  private async scan(data: VectorData, entry: DatasetEntry, tuning: QuerySet): Promise<TuningSelection> {
    const points: TuningPoint[] = [];
    for (const m of this.plan.tuning.mValues) {
      const indexes = this.plan.tuning.efValues.map((ef): Hnsw =>
        ({ kind: 'hnsw', m, efConstruction: this.plan.tuning.efConstruction, ef }));
      const batch = await this.measure(data, entry, tuning, indexes);
      for (const index of indexes) {
        points.push({
          index: { m: index.m, efConstruction: index.efConstruction, ef: index.ef },
          rounds: batch.filter((round) => indexLabel(round.index) === indexLabel(index)).map((round) => ({
            concurrency: round.concurrency,
            summary: { ...round.summary!, complete: round.status === 'complete' && round.summary!.complete }
          }))
        });
      }
      const result = selectTuningCandidate(points);
      if (!result) throw new Error('bench_tuning_no_results');
      if (batch.some(({ status }) => status !== 'complete')) return { ...result, qualified: false };
      if (result.qualified) return result;
    }
    return selectTuningCandidate(points)!;
  }

  private async query(
    worker: ReturnType<typeof startBenchWorker>, set: QuerySet, concurrency: number
  ): Promise<Phase> {
    const { data } = await worker.query({
      kind: 'queries',
      queries: set.queries,
      queryFingerprint: set.entry.fingerprint,
      concurrency,
      topK: this.plan.topK,
      timeoutMs: this.plan.timeoutMs
    });
    return phase(data.observations, data.wallMs, set.entry.count);
  }

  private async measure(data: VectorData, dataset: DatasetEntry, set: QuerySet, indexes: readonly BenchIndex[]) {
    const group = set.entry.group as Group;
    const instance = this.instance!;
    const size = dataset.size;
    const workers = new Map<string, ReturnType<typeof startBenchWorker>>();
    const builds = new Map<string, { result: BuildResult; resources: DatabaseResources }>();
    const attemptedBuilds = new Set<string>();
    let activeCollection: string | undefined;
    async function activate(name: string | undefined): Promise<boolean> {
      if (activeCollection === name) return false;
      if (activeCollection) await instance.releaseCollection(activeCollection);
      activeCollection = undefined;
      if (!name) return false;
      await instance.loadCollection(name);
      activeCollection = name;
      return true;
    }
    const groups = indexes.map((index): GroupEvidence => ({ size, index, group, status: 'planned' }));
    const rounds: RoundEntry[] = [];
    for (let repeat = 1; repeat <= this.plan.repeats; repeat += 1) {
      for (const concurrency of this.plan.concurrency) {
        for (const index of rotate(indexes, repeat - 1)) {
          const roundId = `n${size}_${group}_${indexLabel(index)}_r${repeat}_c${concurrency}`;
          rounds.push({ roundId, group, size, index, repeat, concurrency, path: `rounds/${roundId}.json`, status: 'planned' });
        }
      }
    }
    this.manifest.groups.push(...groups);
    this.manifest.rounds.push(...rounds);
    await this.persist();

    const auxiliary = new Map<VectorQueryGroup, QuerySet>();
    for (const name of ['readiness', 'first', 'warmup'] as const) {
      const stored = dataset.querySets.find((candidate) => candidate.group === name);
      if (stored) {
        const queries = data.queries(name, stored.count);
        auxiliary.set(name, { entry: stored, queries, reference: new Map() });
      } else {
        auxiliary.set(name, await this.prepareQueries(data, dataset, name));
      }
    }
    try {
      for (const evidence of groups) {
        if (this.signal.aborted) break;
        const name = buildLabel(size, group, evidence.index);
        const resources: GroupResources = {
          app: {
            storage: { beforeBytes: 0, afterBytes: 0, method: 'Read-only worker. Shared corpus and reports are counted separately.' },
            samples: [],
            queryWindows: []
          },
          database: {
            status: evidence.index.kind === 'memory' ? 'not_applicable' : 'measured',
            buildSamples: [],
            querySamples: [],
            queryWindows: []
          }
        };
        evidence.resources = resources;
        try {
          let built = builds.get(name);
          if (!built && evidence.index.kind !== 'memory') {
            await activate(undefined);
            if (attemptedBuilds.has(name)) throw new Error('bench_build_already_failed');
            attemptedBuilds.add(name);
            resources.database.diskBefore = await collectSample(() => instance.sampleDisk(), resources.database, 'disk_before');
            resources.database.baseline = await collectSample(() => instance.sampleMemory(), resources.database, 'baseline');
            const endMonitor = monitorMemory(instance, resources.database.buildSamples!, resources.database, this.plan.sampleIntervalMs);
            this.event('building', { size, group, index: indexLabel(evidence.index) });
            try {
              const result = await buildBenchCollection(instance, name, data, evidence.index, this.plan.prepareTimeoutMs, this.signal);
              built = { result, resources: resources.database };
              builds.set(name, built);
              activeCollection = name;
            } finally {
              await endMonitor();
            }
            resources.database.diskAfter = await collectSample(() => instance.sampleDisk(), resources.database, 'disk_after');
          }
          if (built) await activate(name);
          if (built && built.resources !== resources.database) {
            resources.database = { ...built.resources, querySamples: [], queryWindows: [] };
          }
          const worker = startBenchWorker(this.plan.appHeapLimitMiB, this.signal);
          workers.set(indexLabel(evidence.index), worker);
          const workerStarted = performance.now();
          const { data: prepared } = await worker.prepare({
            kind: 'prepare',
            path: join(this.directory, dataset.corpusPath),
            size,
            dimension: data.dimension,
            seed: data.seed,
            fingerprint: data.fingerprint,
            index: evidence.index,
            target: built?.result.target,
            timeoutMs: this.plan.timeoutMs,
            sampleIntervalMs: this.plan.sampleIntervalMs,
            endpointPort: built ? validityPort(built.result.target.address) : undefined
          }, this.plan.prepareTimeoutMs);
          evidence.actual = prepared.actual;
          const phases = { ...built?.result.phases, ...prepared.phases };
          evidence.phases = phases;
          resources.app.samples = worker.samples;
          resources.app.baseline = prepared.baseline;
          resources.app.afterPrepare = prepared.afterPrepare;
          const expected: BenchActual = {
            ...(built?.result.actual ?? {}),
            backend: built ? 'milvus' : 'memory',
            index: evidence.index,
            metric: 'COSINE',
            fingerprint: data.fingerprint,
            count: data.size,
            dimension: data.dimension,
            physicalName: built?.result.actual.physicalName ?? prepared.actual.physicalName
          };
          if (!sameActual(expected, prepared.actual) || prepared.corpusBytes !== dataset.corpusBytes) {
            throw new Error('bench_prepare_identity_mismatch');
          }
          evidence.readiness = await this.query(worker, auxiliary.get('readiness')!, 1);
          if (!completePhase(evidence.readiness, this.plan.topK)) throw new Error('bench_readiness_failed');
          phases.timeToReadyMs = performance.now() - workerStarted + (built?.result.phases.totalMs ?? 0);
          evidence.first = await this.query(worker, auxiliary.get('first')!, 1);
          if (!completePhase(evidence.first, this.plan.topK)) throw new Error('bench_first_query_failed');
          evidence.warmup = await this.query(worker, auxiliary.get('warmup')!, 1);
          if (!completePhase(evidence.warmup, this.plan.topK)) throw new Error('bench_warmup_failed');
          evidence.status = 'complete';
          await this.persist();
        } catch (error) {
          evidence.status = 'incomplete';
          evidence.failureCode = failureCode(error, 'bench_prepare_failed');
          this.manifest.errors.push(`${name}:${evidence.failureCode}`);
          await this.persist();
        }
      }

      for (const round of rounds) {
        const evidence = groups.find((item) => indexLabel(item.index) === indexLabel(round.index))!;
        const resources = evidence.resources;
        const worker = workers.get(indexLabel(round.index));
        let result = phase([], 0, set.entry.count);
        let roundReadiness: Phase | undefined;
        let roundWarmup: Phase | undefined;
        let roundReloadMs: number | undefined;
        let sampleWaitMs: number | undefined;
        if (evidence.status === 'complete' && worker && resources && !this.signal.aborted) {
          try {
            const changeStarted = performance.now();
            const reloaded = await activate(round.index.kind === 'memory' ? undefined : buildLabel(size, group, round.index));
            if (reloaded) {
              roundReloadMs = performance.now() - changeStarted;
              roundReadiness = await this.query(worker, auxiliary.get('readiness')!, 1);
              if (!completePhase(roundReadiness, this.plan.topK)) throw new Error('bench_reload_readiness_failed');
            }
            roundWarmup = await this.query(worker, auxiliary.get('warmup')!, 1);
            if (!completePhase(roundWarmup, this.plan.topK)) throw new Error('bench_round_warmup_failed');
            const start = new Date().toISOString();
            const database = resources.database;
            const endMonitor = round.index.kind === 'memory' ? undefined :
              monitorMemory(instance, database.querySamples!, database, this.plan.sampleIntervalMs);
            this.event('round-started', { roundId: round.roundId });
            try {
              result = await this.query(worker, set, round.concurrency);
            } finally {
              if (endMonitor) {
                const waitStarted = performance.now();
                await endMonitor();
                sampleWaitMs = performance.now() - waitStarted;
              }
              const window = { roundId: round.roundId, start, end: new Date().toISOString() };
              resources.app.queryWindows.push(window);
              if (endMonitor) database.queryWindows?.push(window);
            }
          } catch (error) {
            const code = failureCode(error, 'bench_round_failed');
            this.manifest.errors.push(`${round.roundId}:${code}`);
          }
        }
        round.physicalName = evidence.actual?.physicalName;
        round.summary = summarizeRound({
          planQueryIds: set.entry.queryIds,
          observations: result.observations,
          reference: set.reference,
          wallMs: result.wallMs,
          timeoutMs: this.plan.timeoutMs,
          isKnownId: (id) => data.hasRowId(id)
        });
        const exact = round.index.kind !== 'hnsw';
        round.status = round.summary.complete && (!exact || round.summary.recall === 1) &&
          resources?.database.status !== 'missing' ? 'complete' : 'incomplete';
        if (round.status === 'incomplete') {
          let reason = 'bench_incomplete_observations';
          if (resources?.database.status === 'missing') {
            reason = 'bench_missing_resource_evidence';
          } else if (exact && round.summary.complete) {
            reason = 'bench_exact_recall_mismatch';
          }
          this.manifest.errors.push(`${round.roundId}:${reason}`);
        }
        await persistJson(join(this.directory, round.path), {
          ...round,
          planQueryIds: set.entry.queryIds,
          observations: result.observations,
          wallMs: result.wallMs,
          timeoutMs: this.plan.timeoutMs,
          roundReadiness,
          roundWarmup,
          roundReloadMs,
          sampleWaitMs,
          workerExit: worker?.exitEvidence
        });
        await this.persist();
        this.event('round-finished', { roundId: round.roundId, recall: round.summary.recall, status: round.status });
      }
    } finally {
      for (const [label, worker] of workers) {
        try {
          await worker.close();
        } catch (error) {
          this.manifest.errors.push(failureCode(error, 'bench_worker_close_failed'));
        } finally {
          const evidence = groups.find((item) => indexLabel(item.index) === label);
          if (evidence && worker.exitEvidence) evidence.workerExit = worker.exitEvidence;
        }
      }
      try {
        await activate(undefined);
      } catch (error) {
        this.manifest.errors.push(failureCode(error, 'bench_collection_release_failed'));
      }
      for (const name of builds.keys()) {
        try {
          await instance.deleteCollection(name);
        } catch (error) {
          this.manifest.errors.push(`${name}:${failureCode(error, 'bench_collection_cleanup_failed')}`);
        }
      }
      await this.persist();
    }
    return rounds;
  }
}

function validityPort(address: string): number {
  if (!/^127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(address)) throw new Error('bench_invalid_endpoint');
  return Number(address.split(':')[1]);
}

export async function runBenchmark(
  directory: string, runId: string, command: Extract<BenchCommand, { kind: 'run' }>, signal: AbortSignal
): Promise<BenchRunManifest> {
  const snapshot = sourceFiles();
  if (command.recover10k === runId) throw new Error('bench_recovery_requires_new_run');
  const recovery = command.recover10k ?
    await loadBenchRecovery(join(dirname(directory), command.recover10k), command.recover10k, snapshot) : undefined;
  const initialPlan = buildProtocol(command.profile);
  const plan = recovery ? { ...initialPlan, sizes: [10_000] } : initialPlan;
  await mkdir(directory);
  await mkdir(join(directory, 'rounds'));
  const manifest: BenchRunManifest = {
    runId,
    profile: command.profile,
    plan,
    status: 'running',
    startedAt: new Date().toISOString(),
    source: { head: snapshot.head, aggregateSha256: snapshot.aggregateSha256, fileCount: snapshot.files.length },
    environment: hostEnvironment(directory),
    datasets: [],
    rounds: [],
    groups: [],
    errors: [],
    optionalMillion: command.profile === 'million' ? 'run' : 'not_run',
    ...(recovery && { recovery: recovery.provenance, candidateLock: recovery.candidateLock })
  };
  const runner = new BenchmarkRun(directory, manifest, signal, recovery);
  await persistJson(join(directory, 'sources.json'), snapshot);
  await persistJson(join(directory, 'plan.json'), {
    ...plan,
    source: manifest.source,
    environment: manifest.environment,
    recovery: recovery?.provenance
  });
  if (recovery) await writeFile(join(directory, 'candidate-lock.json'), recovery.lockBytes, { flag: 'wx', flush: true });
  await runner.persist();
  let attemptedInstance = false;
  try {
    const largest = Math.max(...plan.sizes);
    if (manifest.environment.reportStorage.availableBytes < largest * plan.dimension * 4 * 3) {
      throw new Error('bench_insufficient_report_disk');
    }
    if (plan.profile === 'million' && os.freemem() < 16 * (1024 ** 3)) throw new Error('bench_million_memory_budget_unavailable');
    signal.throwIfAborted();
    attemptedInstance = true;
    await runner.execute(command);
  } catch (error) {
    manifest.errors.push(failureCode(error, signal.aborted ? 'bench_interrupted' : 'bench_run_failed'));
  } finally {
    if (attemptedInstance) {
      try {
        manifest.cleanup = await cleanupBenchInstance({ runId, runDirectory: directory });
      } catch (error) {
        const code = failureCode(error, 'bench_cleanup_failed');
        manifest.cleanup = { status: 'failed', code };
        manifest.errors.push(code);
      }
    }
    try {
      if (sourceFiles().aggregateSha256 !== snapshot.aggregateSha256) manifest.errors.push('bench_source_changed_during_run');
    } catch (error) {
      manifest.errors.push(failureCode(error, 'bench_source_check_failed'));
    }
    manifest.finishedAt = new Date().toISOString();
    manifest.status = manifest.errors.length > 0 || signal.aborted ? 'incomplete' : 'complete';
    await runner.persist();
  }
  return manifest;
}
