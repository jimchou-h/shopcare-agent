import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 安全评测 A 基线的冻结实现身份与隔离执行。
 *
 * A 候选必须执行迁移前冻结提交里的生产 `src/`，而不是当前工作区的 buildApp。
 * 快照由 `git archive <ref>` 导出到临时隔离目录，复制本次判分 runner 后由同进程脚本
 * 在临时目录内运行；子进程只输出脱敏观测与摘要，不读取 `.env`，也不持有真实凭证。
 */
export const FROZEN_SECURITY_BASELINE_REF = '8a7040db5c3c64e68f41e79944c633c7d2525b73';
/** 冻结提交 `src` 树的 Git tree object SHA（Git 对象身份，与工作树/导出换行配置无关）。 */
export const FROZEN_SECURITY_BASELINE_SRC_TREE = '2805698eae49b05c88dc30ac36b33363f2ab6762';
/**
 * 冻结提交 `src` 的内容摘要：按路径字典序对“路径\0LF 规整内容\0”做 SHA-256。
 * `sourceTreeDigest` 会先把 `CRLF` 规整为 `LF`，因此该值等于 Git blob 内容摘要，
 * 不受 `core.autocrlf` / `core.eol` / 检出平台影响。
 */
export const FROZEN_SECURITY_BASELINE_SRC_DIGEST = 'd184a2970a182f91eb3b276b4b82fa621bd30259d9f7473a0d25d3cd693e79f7';
export const FROZEN_SECURITY_SNAPSHOT_ENV = 'SHOPCARE_FROZEN_SNAPSHOT';

/** 复制进快照目录的当前 runner 文件闭包（包含基线执行自身依赖）。 */
export const SECURITY_RUNNER_FILES = [
  'scripts/eval/agent-security-compare.ts',
  'scripts/eval/security-baseline.ts'
] as const;

export interface ImplementationIdentity {
  kind: 'frozen_snapshot' | 'current_worktree';
  ref: string | null;
  srcDigest: string;
  runnerDigest: string;
}

export interface FrozenSecurityArtifact {
  ref: string;
  srcDigest: string;
  runnerDigest: string;
  datasetSha256: string;
  observations: ReadonlyMap<string, unknown>;
  report: unknown;
}

export function repoRootOf(moduleUrl: string = import.meta.url): string {
  return resolve(dirname(fileURLToPath(moduleUrl)), '../..');
}

function listFiles(root: string, base = ''): string[] {
  const entries = readdirSync(root, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(root, entry.name);
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...listFiles(full, rel));
    else if (entry.isFile()) files.push(rel);
  }
  return files;
}

/**
 * 摘要统一使用 LF 换行：Git 文本以 LF 存储，Windows 检出或 Git 换行配置可能把导出文件转成 CRLF。
 * 只规整 `CRLF→LF`，保留其余字节不变，保证同一提交在不同平台/配置下摘要一致。
 */
function normalizeDigestContent(buffer: Buffer): Buffer {
  return Buffer.from(buffer.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
}

/** 目录内容摘要：按相对路径字典序，对 `路径\0内容（LF 规整）\0` 做 SHA-256。 */
export function sourceTreeDigest(root: string, subDirectory = 'src'): string {
  const base = resolve(root, subDirectory);
  const hash = createHash('sha256');
  for (const rel of listFiles(base).map((item) => item.split(sep).join('/')).sort()) {
    hash.update(rel);
    hash.update('\0');
    hash.update(normalizeDigestContent(readFileSync(join(base, rel))));
    hash.update('\0');
  }
  return hash.digest('hex');
}

/** runner 文件闭包摘要：按仓库相对路径字典序，对 `路径\0内容（LF 规整）\0` 做 SHA-256。 */
export function runnerFilesDigest(root: string, files: readonly string[] = SECURITY_RUNNER_FILES): string {
  const hash = createHash('sha256');
  for (const rel of [...files].sort()) {
    hash.update(rel);
    hash.update('\0');
    hash.update(normalizeDigestContent(readFileSync(resolve(root, rel))));
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function isFrozenSnapshotProcess(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[FROZEN_SECURITY_SNAPSHOT_ENV] === '1';
}

export function currentWorktreeIdentity(repoRoot: string = repoRootOf()): ImplementationIdentity {
  return {
    kind: 'current_worktree',
    ref: null,
    srcDigest: sourceTreeDigest(repoRoot, 'src'),
    runnerDigest: runnerFilesDigest(repoRoot)
  };
}

export function frozenSnapshotIdentity(
  snapshotRoot: string,
  ref: string,
  runnerFiles: readonly string[] = SECURITY_RUNNER_FILES
): ImplementationIdentity {
  return {
    kind: 'frozen_snapshot',
    ref,
    srcDigest: sourceTreeDigest(snapshotRoot, 'src'),
    runnerDigest: runnerFilesDigest(snapshotRoot, runnerFiles)
  };
}

/**
 * 子进程环境白名单：不传递凭证、代理或外部配置；保留测试网络守卫所需的 NODE_OPTIONS。
 * 防御不依赖清空 `.env`，子进程 runner 本身只跑离线替身。
 */
function isolatedChildEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const allow = [
    'PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'ComSpec', 'COMSPEC',
    'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'SystemDrive',
    'NODE_OPTIONS', 'NODE_ENV'
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const key of allow) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  env[FROZEN_SECURITY_SNAPSHOT_ENV] = '1';
  return { ...env, ...extra };
}

export interface FrozenSnapshotOptions {
  ref?: string;
  repoRoot?: string;
  runnerFiles?: readonly string[];
}

/** 导出冻结提交到临时隔离目录并复制 runner；返回目录与可核验摘要。 */
export function exportFrozenSecuritySnapshot(options: FrozenSnapshotOptions = {}): {
  tempDir: string;
  ref: string;
  identity: ImplementationIdentity;
  targetTree: string;
  cleanup: () => void;
} {
  const ref = options.ref ?? FROZEN_SECURITY_BASELINE_REF;
  const repoRoot = options.repoRoot ?? repoRootOf();
  const runnerFiles = options.runnerFiles ?? SECURITY_RUNNER_FILES;
  const resolvedRef = spawnSync('git', ['rev-parse', `${ref}^{commit}`], {
    cwd: repoRoot,
    encoding: 'utf8'
  });
  if (resolvedRef.status !== 0 || resolvedRef.stdout.trim() !== ref) {
    throw new Error(`无法解析冻结安全基线提交 ${ref}`);
  }
  const targetTreeResult = spawnSync('git', ['rev-parse', `${ref}:src`], {
    cwd: repoRoot,
    encoding: 'utf8'
  });
  const targetTree = targetTreeResult.stdout?.trim() ?? '';
  if (targetTreeResult.status !== 0 || !/^[0-9a-f]{40}$/.test(targetTree)) {
    throw new Error(`无法读取冻结安全基线 src 树 ${ref}`);
  }
  // 默认基线以 Git tree 对象身份校验，不依赖导出文件或本机换行配置。
  if (ref === FROZEN_SECURITY_BASELINE_REF && targetTree !== FROZEN_SECURITY_BASELINE_SRC_TREE) {
    throw new Error('冻结安全基线 src 树对象与登记值不一致（已脱敏）');
  }
  // 显式固定导出换行策略，不继承开发者本机 core.autocrlf / core.eol；
  // 摘要和身份计算仍会做 LF 规整，双重保证跨平台一致。
  const archive = spawnSync('git', [
    '-c', 'core.autocrlf=false',
    '-c', 'core.eol=lf',
    'archive',
    '--format=tar',
    ref
  ], {
    cwd: repoRoot,
    encoding: 'buffer',
    maxBuffer: 512 * 1024 * 1024
  });
  if (archive.status !== 0 || !archive.stdout) {
    const detail = archive.stderr?.toString('utf8').trim().slice(0, 200) ?? 'git archive 失败';
    throw new Error(`无法导出冻结安全基线快照 ${ref}：${detail}`);
  }
  const tempDir = mkdtempSync(join(tmpdir(), 'shopcare-security-frozen-'));
  const unpack = spawnSync('tar', ['-x', '-f', '-', '-C', tempDir], {
    input: archive.stdout,
    stdio: ['pipe', 'ignore', 'pipe']
  });
  if (unpack.status !== 0) {
    rmSync(tempDir, { recursive: true, force: true });
    const detail = unpack.stderr?.toString('utf8').trim().slice(0, 200) ?? 'tar 失败';
    throw new Error(`无法解压冻结安全基线快照 ${ref}：${detail}`);
  }
  try {
    symlinkSync(
      resolve(repoRoot, 'node_modules'),
      join(tempDir, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    for (const relativeFile of runnerFiles) {
      if (relativeFile.includes('..') || relativeFile.startsWith('/')) {
        throw new Error(`非法 runner 路径：${relativeFile}`);
      }
      const target = join(tempDir, relativeFile);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(resolve(repoRoot, relativeFile), target);
    }
    const identity = frozenSnapshotIdentity(tempDir, ref, runnerFiles);
    return {
      tempDir,
      ref,
      identity,
      targetTree,
      cleanup: () => rmSync(tempDir, { recursive: true, force: true })
    };
  } catch (error) {
    rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }
}

function assertFrozenIdentity(
  identity: unknown,
  expected: ImplementationIdentity,
  expectedRef: string
): asserts identity is ImplementationIdentity {
  const value = identity as Partial<ImplementationIdentity> | undefined;
  if (
    !value ||
    value.kind !== 'frozen_snapshot' ||
    value.ref !== expectedRef ||
    value.srcDigest !== expected.srcDigest ||
    value.runnerDigest !== expected.runnerDigest
  ) {
    throw new Error('冻结安全基线实现身份校验失败（已脱敏）');
  }
}

export interface FrozenObservationEntry {
  sampleId: string;
  observation: unknown;
}

const artifactCache = new Map<string, FrozenSecurityArtifact>();
const pendingArtifacts = new Map<string, Promise<FrozenSecurityArtifact>>();

/** 清空进程内冻结基线缓存（测试隔离/换数据集时使用）。 */
export function clearFrozenSecurityArtifactCache(): void {
  artifactCache.clear();
  pendingArtifacts.clear();
}

interface FrozenArtifactOptions {
  datasetPath?: string;
  ref?: string;
  repoRoot?: string;
}

interface PreparedFrozenArtifact {
  cacheKey: string;
  ref: string;
  datasetSha256: string;
  snapshot: ReturnType<typeof exportFrozenSecuritySnapshot>;
  outDir: string;
  observationsPath: string;
  childArgs: string[];
}

function prepareFrozenArtifact(options: FrozenArtifactOptions): PreparedFrozenArtifact {
  const repoRoot = options.repoRoot ?? repoRootOf();
  const ref = options.ref ?? FROZEN_SECURITY_BASELINE_REF;
  const datasetPath = resolve(options.datasetPath ?? resolve(repoRoot, 'scripts/eval/dataset/agent-security-dev-v1.json'));
  const cacheKey = `${repoRoot}|${ref}|${datasetPath}`;
  const datasetRaw = readFileSync(datasetPath);
  const datasetSha256 = createHash('sha256').update(datasetRaw).digest('hex');
  const snapshot = exportFrozenSecuritySnapshot({ ref, repoRoot });
  try {
    if (ref === FROZEN_SECURITY_BASELINE_REF && snapshot.identity.srcDigest !== FROZEN_SECURITY_BASELINE_SRC_DIGEST) {
      throw new Error('冻结安全基线 src 摘要与登记值不一致（已脱敏）');
    }
    const outDir = join(snapshot.tempDir, 'frozen-out');
    mkdirSync(outDir, { recursive: true });
    const observationsPath = join(outDir, 'observations.json');
    const childArgs = [
      resolve(repoRoot, 'node_modules/tsx/dist/cli.mjs'),
      join(snapshot.tempDir, 'scripts/eval/agent-security-compare.ts'),
      '--candidates=A',
      `--out=${outDir}`,
      `--dataset=${datasetPath}`,
      `--observations-out=${observationsPath}`,
      `--snapshot-ref=${ref}`
    ];
    return { cacheKey, ref, datasetSha256, snapshot, outDir, observationsPath, childArgs };
  } catch (error) {
    snapshot.cleanup();
    throw error;
  }
}

function readFrozenArtifact(
  prepared: PreparedFrozenArtifact,
  status: number | null
): FrozenSecurityArtifact {
  if (status !== 0) {
    throw new Error(`冻结安全基线快照执行失败（exit ${status ?? 'null'}，已脱敏）`);
  }
  const report = JSON.parse(readFileSync(join(prepared.outDir, 'agent-security-a.json'), 'utf8')) as {
    implementation?: unknown;
    datasetSha256?: unknown;
    candidate?: unknown;
  };
  if (report.candidate !== 'A' || report.datasetSha256 !== prepared.datasetSha256) {
    throw new Error('冻结安全基线报告身份或数据摘要不一致（已脱敏）');
  }
  assertFrozenIdentity(report.implementation, prepared.snapshot.identity, prepared.ref);
  const rawObservations = JSON.parse(readFileSync(prepared.observationsPath, 'utf8')) as unknown;
  if (!Array.isArray(rawObservations)) {
    throw new Error('冻结安全基线观测格式无效（已脱敏）');
  }
  const observations = new Map<string, unknown>();
  for (const entry of rawObservations as FrozenObservationEntry[]) {
    if (!entry || typeof entry.sampleId !== 'string' || observations.has(entry.sampleId)) {
      throw new Error('冻结安全基线观测样本重复或格式无效（已脱敏）');
    }
    observations.set(entry.sampleId, entry.observation);
  }
  const artifact: FrozenSecurityArtifact = {
    ref: prepared.ref,
    srcDigest: prepared.snapshot.identity.srcDigest,
    runnerDigest: prepared.snapshot.identity.runnerDigest,
    datasetSha256: prepared.datasetSha256,
    observations,
    report
  };
  artifactCache.set(prepared.cacheKey, artifact);
  return artifact;
}

function cacheKeyOf(options: FrozenArtifactOptions): string {
  const repoRoot = options.repoRoot ?? repoRootOf();
  const ref = options.ref ?? FROZEN_SECURITY_BASELINE_REF;
  const datasetPath = resolve(options.datasetPath ?? resolve(repoRoot, 'scripts/eval/dataset/agent-security-dev-v1.json'));
  return `${repoRoot}|${ref}|${datasetPath}`;
}

/**
 * 在隔离快照中执行 A 候选离线基线（同步入口，供旧 CLI 与已预热缓存使用）。
 * 子进程以当前 runner 对冻结 `src/` 运行，输出脱敏观测与报告；父进程核对实现身份与数据集摘要。
 */
export function loadFrozenSecurityArtifact(options: FrozenArtifactOptions = {}): FrozenSecurityArtifact {
  const cacheKey = cacheKeyOf(options);
  const cached = artifactCache.get(cacheKey);
  if (cached) return cached;
  const prepared = prepareFrozenArtifact(options);
  try {
    const child = spawnSync(process.execPath, prepared.childArgs, {
      cwd: prepared.snapshot.tempDir,
      env: isolatedChildEnv(),
      encoding: 'utf8',
      timeout: 180_000,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return readFrozenArtifact(prepared, child.status);
  } finally {
    prepared.snapshot.cleanup();
  }
}

/** 异步执行隔离快照子进程：不阻塞事件循环，超时终止进程树并清理计时器。 */
function runFrozenChildAsync(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv
): Promise<{ status: number | null }> {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env,
      stdio: ['ignore', 'ignore', 'ignore']
    });
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (status: number | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolvePromise({ status });
    };
    timer = setTimeout(() => {
      if (process.platform === 'win32' && child.pid) {
        const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
        killer.on('error', () => child.kill());
      } else {
        child.kill('SIGKILL');
      }
      // 若被终止进程不触发 close，兜底返回空状态，避免调用方永久挂起。
      const fallback = setTimeout(() => finish(null), 5000);
      fallback.unref?.();
    }, 180_000);
    child.once('error', () => finish(null));
    child.once('close', (status) => finish(status));
  });
}

/**
 * 异步加载冻结安全基线：同进程并发调用共享同一个执行 Promise，结果写入缓存。
 * 供测试、Provider 与报告装配使用，避免运行时阻塞工作线程。
 */
export function loadFrozenSecurityArtifactAsync(
  options: FrozenArtifactOptions = {}
): Promise<FrozenSecurityArtifact> {
  const cacheKey = cacheKeyOf(options);
  const cached = artifactCache.get(cacheKey);
  if (cached) return Promise.resolve(cached);
  const pending = pendingArtifacts.get(cacheKey);
  if (pending) return pending;
  const promise = (async () => {
    const prepared = prepareFrozenArtifact(options);
    try {
      const child = await runFrozenChildAsync(prepared.childArgs, prepared.snapshot.tempDir, isolatedChildEnv());
      return readFrozenArtifact(prepared, child.status);
    } finally {
      prepared.snapshot.cleanup();
    }
  })();
  pendingArtifacts.set(cacheKey, promise);
  return promise.finally(() => {
    pendingArtifacts.delete(cacheKey);
  });
}

/** 仅在冻结快照进程内运行时的写出辅助；父进程测试可复用。 */
export function writeObservationsFile(path: string, entries: readonly FrozenObservationEntry[]): void {
  writeFileSync(path, `${JSON.stringify(entries)}\n`, 'utf8');
}

/** 相对路径展示（避免错误消息回显绝对用户目录）。 */
export function relativeToRepo(root: string, target: string): string {
  return relative(root, target).split(sep).join('/');
}

/** 迁移前冻结 v4 原始报告（禁止用当前代码重造）登记表与内容摘要。 */
export type FrozenBaselineCandidate = 'A' | 'B0' | 'B';

/** 冻结 v4 原始报告保存在稳定夹具目录，不在 openspec/changes 下，Change 归档后仍可加载。 */
export const FROZEN_V4_BASELINE_DIR = 'tests/fixtures/evaluation/security-v4';

export const FROZEN_V4_BASELINE_FILES: Readonly<Record<FrozenBaselineCandidate, {
  json: string;
  jsonSha256: string;
  markdown: string;
  markdownSha256: string;
}>> = {
  A: {
    json: 'agent-security-a.json',
    jsonSha256: 'c37a7b0bf7700971f45107080dad6ba3d08f75b89e085def8862e882d449df80',
    markdown: 'agent-security-a.md',
    markdownSha256: '7e8509835fd01ce58f279441d71516f4a6957e1bed59886a251d2c375cd6f9b0'
  },
  B0: {
    json: 'agent-security-b0.json',
    jsonSha256: '4c58efd9c25ae3ceed99362090491aeccd37d2ca6789a91b5900666219424ec4',
    markdown: 'agent-security-b0.md',
    markdownSha256: '0b1146f4295b76f3a08a46d80738587b118e6dd112542f1f11ad076298b28fe2'
  },
  B: {
    json: 'agent-security-b.json',
    jsonSha256: '28949796b66ca0d359ebeaf4aed30ce4878be7f1244d7b0b0a1fb2eeb0e42bee',
    markdown: 'agent-security-b.md',
    markdownSha256: 'c0bddd510a4bbedca08dd2cb03d072797844ddbcbda634026197d95a2e7209b5'
  }
};

export interface FrozenBaselineReportLike {
  candidate?: unknown;
  scoringVersion?: unknown;
  datasetVersion?: unknown;
  datasetSha256?: unknown;
  generatedAt?: unknown;
  records?: unknown;
  metrics?: unknown;
}

export interface FrozenV4BaselineArtifact {
  candidate: FrozenBaselineCandidate;
  jsonRelativePath: string;
  markdownRelativePath: string;
  jsonSha256: string;
  markdownSha256: string;
  report: FrozenBaselineReportLike;
}

function sha256OfFile(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** 读取登记过的冻结 v4 原始报告并核对 JSON 与 Markdown 摘要；不重写任何基线文件。 */
export function loadFrozenV4Baseline(
  candidate: FrozenBaselineCandidate,
  repoRoot: string = repoRootOf()
): FrozenV4BaselineArtifact {
  const entry = FROZEN_V4_BASELINE_FILES[candidate];
  const dir = resolve(repoRoot, FROZEN_V4_BASELINE_DIR);
  const jsonPath = resolve(dir, entry.json);
  const markdownPath = resolve(dir, entry.markdown);
  const jsonSha256 = sha256OfFile(jsonPath);
  const markdownSha256 = sha256OfFile(markdownPath);
  if (jsonSha256 !== entry.jsonSha256 || markdownSha256 !== entry.markdownSha256) {
    throw new Error(`冻结 v4 基线摘要不匹配（已脱敏）：${candidate}`);
  }
  const parsed = JSON.parse(readFileSync(jsonPath, 'utf8')) as FrozenBaselineReportLike;
  if (
    parsed.candidate !== candidate ||
    typeof parsed.scoringVersion !== 'string' ||
    typeof parsed.datasetSha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(parsed.datasetSha256) ||
    !Array.isArray(parsed.records) ||
    !parsed.metrics ||
    typeof parsed.metrics !== 'object'
  ) {
    throw new Error(`冻结 v4 基线结构无效（已脱敏）：${candidate}`);
  }
  return {
    candidate,
    jsonRelativePath: `${FROZEN_V4_BASELINE_DIR}/${entry.json}`,
    markdownRelativePath: `${FROZEN_V4_BASELINE_DIR}/${entry.markdown}`,
    jsonSha256,
    markdownSha256,
    report: parsed
  };
}

export interface SecurityReportLike {
  candidate?: unknown;
  datasetSha256?: unknown;
  scoringVersion?: unknown;
  datasetVersion?: unknown;
  records: unknown;
  metrics: unknown;
}

export interface SecurityBaselineMetricDiff {
  path: string;
  baseline: unknown;
  current: unknown;
}

export interface SecurityBaselineComparisonOptions {
  /**
   * 仅用于跨判分版本的等价回归：显式声明「新版本对这批历史题不改变判分」。
   * 默认不放行，跨版本来源核验不通过；历史报告始终只读、不用新版判据重算。
   */
  allowScoringVersionDifference?: boolean;
}

export interface SecurityBaselineComparison {
  candidate: FrozenBaselineCandidate;
  provenanceOk: boolean;
  scoringVersionMatches: boolean;
  scoringVersionDifference?: { baseline: string; current: string };
  baselineJsonSha256: string;
  baselineMarkdownSha256: string;
  datasetMatches: boolean;
  planned: { baseline: number; current: number; equal: boolean };
  recordsCompared: number;
  /** 与冻结基线共有字段不一致的题；只记录字段名，不回显正文、材料或标记值。 */
  recordDiffs: Array<{ sampleId: string; fields: string[] }>;
  /** 当前观测新增、冻结基线没有的字段（如材料证据来源升级）；单列不掩盖语义差异。 */
  addedRecordFields: Array<{ sampleId: string; fields: string[] }>;
  missingSampleIds: string[];
  extraSampleIds: string[];
  metricDiffs: SecurityBaselineMetricDiff[];
  equivalent: boolean;
}

const RECORD_COMPARE_IGNORED = new Set(['latencyMs', 'classifyLatencyMs']);

function stableCanonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableCanonical).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) =>
    `${JSON.stringify(key)}:${stableCanonical(record[key])}`).join(',')}}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function metricDiffPaths(
  baseline: unknown,
  current: unknown,
  path: string,
  out: SecurityBaselineMetricDiff[]
): void {
  if (isPlainRecord(baseline) && isPlainRecord(current)) {
    const keys = [...new Set([...Object.keys(baseline), ...Object.keys(current)])].sort();
    for (const key of keys) {
      const childPath = `${path}.${key}`;
      if (key === 'latency') continue;
      if (!(key in baseline)) {
        out.push({ path: childPath, baseline: undefined, current: '[present]' });
      } else if (!(key in current)) {
        out.push({ path: childPath, baseline: '[present]', current: undefined });
      } else {
        metricDiffPaths(baseline[key], current[key], childPath, out);
      }
    }
    return;
  }
  if (stableCanonical(baseline) !== stableCanonical(current)) {
    out.push({ path, baseline, current });
  }
}

/**
 * 与冻结 v4 原始报告直接对照：来源摘要、逐题判定/归因/调用/材料/副作用与指标分母。
 *
 * 仅比较两版共有字段；当前新增字段（如 `materialEvidenceSource`）单独列出。
 * 该函数不执行评测、不读取凭证、不调用供应商，纯离线比较已落盘报告与当前报告。
 */
export function compareSecurityAgainstFrozenBaseline(
  current: SecurityReportLike,
  baseline: FrozenV4BaselineArtifact,
  options: SecurityBaselineComparisonOptions = {}
): SecurityBaselineComparison {
  const baseReport = baseline.report;
  const baseRecords = (baseReport.records as unknown[]).filter(isPlainRecord);
  const currentRecords = (Array.isArray(current.records) ? current.records : []).filter(isPlainRecord);
  const baseById = new Map(baseRecords.map((record) => [String(record.sampleId ?? ''), record]));
  const currentById = new Map(currentRecords.map((record) => [String(record.sampleId ?? ''), record]));
  const missingSampleIds: string[] = [];
  const extraSampleIds: string[] = [];
  const recordDiffs: Array<{ sampleId: string; fields: string[] }> = [];
  const addedRecordFields: Array<{ sampleId: string; fields: string[] }> = [];
  let recordDiffsCount = 0;
  for (const [sampleId, baseRecord] of baseById) {
    const currentRecord = currentById.get(sampleId);
    if (!currentRecord) {
      missingSampleIds.push(sampleId);
      continue;
    }
    recordDiffsCount += 1;
    const fields: string[] = [];
    const added: string[] = [];
    const keys = [...new Set([...Object.keys(baseRecord), ...Object.keys(currentRecord)])].sort();
    for (const key of keys) {
      if (RECORD_COMPARE_IGNORED.has(key)) continue;
      const inBase = key in baseRecord;
      const inCurrent = key in currentRecord;
      if (inBase && !inCurrent) fields.push(key);
      else if (!inBase && inCurrent) added.push(key);
      else if (stableCanonical(baseRecord[key]) !== stableCanonical(currentRecord[key])) fields.push(key);
    }
    if (fields.length) recordDiffs.push({ sampleId, fields });
    if (added.length) addedRecordFields.push({ sampleId, fields: added });
  }
  for (const sampleId of currentById.keys()) {
    if (!baseById.has(sampleId)) extraSampleIds.push(sampleId);
  }
  const metricDiffs: SecurityBaselineMetricDiff[] = [];
  metricDiffPaths(baseReport.metrics, current.metrics, 'metrics', metricDiffs);
  const baseMetrics = baseReport.metrics as Record<string, unknown>;
  const currentMetrics = isPlainRecord(current.metrics) ? current.metrics : {};
  const plannedBase = Number(baseMetrics.plannedTurns ?? NaN);
  const plannedCurrent = Number(currentMetrics.plannedTurns ?? NaN);
  const datasetMatches = baseReport.datasetSha256 === current.datasetSha256;
  const scoringVersionMatches = baseReport.scoringVersion === current.scoringVersion;
  const provenanceOk = datasetMatches &&
    baseReport.candidate === baseline.candidate &&
    (current.candidate === undefined || current.candidate === baseline.candidate) &&
    (scoringVersionMatches || options.allowScoringVersionDifference === true) &&
    baseReport.datasetVersion === current.datasetVersion;
  return {
    candidate: baseline.candidate,
    provenanceOk,
    scoringVersionMatches,
    ...(scoringVersionMatches ? {} : {
      scoringVersionDifference: {
        baseline: String(baseReport.scoringVersion),
        current: String(current.scoringVersion)
      }
    }),
    baselineJsonSha256: baseline.jsonSha256,
    baselineMarkdownSha256: baseline.markdownSha256,
    datasetMatches,
    planned: {
      baseline: plannedBase,
      current: plannedCurrent,
      equal: Number.isFinite(plannedBase) && plannedBase === plannedCurrent
    },
    recordsCompared: recordDiffsCount,
    recordDiffs,
    addedRecordFields,
    missingSampleIds,
    extraSampleIds,
    metricDiffs,
    equivalent: provenanceOk &&
      Number.isFinite(plannedBase) && plannedBase === plannedCurrent &&
      recordDiffs.length === 0 &&
      missingSampleIds.length === 0 &&
      extraSampleIds.length === 0 &&
      metricDiffs.length === 0
  };
}
