import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runProcess } from './support/async-process';
// 类型仍指向源码，运行时一律加载编译产物：部署演练验证的是镜像里实际执行的 dist。
import type { POLICY_INDEX as PolicyIndexValue } from '../src/server/faq/corpus';
import type {
  buildPolicyIndex as BuildPolicyIndex,
  loadCorpusSources as LoadCorpusSources,
  CorpusSources,
  PolicyIndex
} from '../src/server/faq/corpus/build';
import type {
  buildAndPublishPolicyVectors as BuildAndPublish,
  loadRuntimePolicyVectorIndex as LoadRuntimeIndex
} from '../src/server/faq/policy-vectors';
import type {
  DEFAULT_EMBEDDING_DIMENSIONS as Dimensions,
  DEFAULT_EMBEDDING_MODEL as Model,
  EmbeddingClient
} from '../src/server/faq/vector';
import type { RetrievalObservation } from '../src/server/chat/retrieval-route';
import type { ChatResponse } from '../src/shared/chat';
/** 演练只用到 app.inject/close，最小化类型面，避免依赖并行改动中的服务端模块。 */
interface DrillApp {
  inject: (options: {
    method: string;
    url: string;
    headers: Record<string, string>;
    payload: { question: string };
  }) => Promise<{ statusCode: number; json: <T>() => T }>;
  close: () => Promise<void>;
}

/** 只声明演练实际使用的装配参数，回调参数因此保留明确类型。 */
interface DrillBuildOptions {
  config: unknown;
  embeddingClient?: EmbeddingClient;
  policyVectorIndex?: unknown;
  observeRoute?: (observation: RetrievalObservation) => void;
}

const ROOT = resolve(process.cwd());
const DIST_CLI = join(ROOT, 'dist/server/faq/policy-vectors/cli.js');
const JSON_HEADERS = { host: 'deploy.shopcare.test', origin: 'http://deploy.shopcare.test' };

let buildApp: (options: DrillBuildOptions) => DrillApp;
let POLICY_INDEX: typeof PolicyIndexValue;
let buildPolicyIndex: typeof BuildPolicyIndex;
let loadCorpusSources: typeof LoadCorpusSources;
let buildAndPublishPolicyVectors: typeof BuildAndPublish;
let loadRuntimePolicyVectorIndex: typeof LoadRuntimeIndex;
let DEFAULT_EMBEDDING_DIMENSIONS: typeof Dimensions;
let DEFAULT_EMBEDDING_MODEL: typeof Model;

/**
 * 只加载已编译模块；specifier 是运行时拼出的文件 URL，TS 不需要为无声明的 dist 生成类型。
 * 部署演练因此验证的是镜像里实际执行的 dist，而不受并行源码编辑影响。
 */
function loadDist<T>(relativePath: string): Promise<T> {
  return import(/* @vite-ignore */ pathToFileURL(join(ROOT, relativePath)).href) as Promise<T>;
}

/**
 * 干净克隆里 CI 顺序是 typecheck → test → build，跑本文件时 dist 尚不存在。
 * 演练要验证镜像中实际执行的编译产物，因此在缺少产物时按需编译一次服务端，
 * 等价于 pnpm build:server（仅 tsc、不联网、不需要向量密钥），让本文件在
 * “未先 build”的干净环境也能自足通过。仍从 dist 加载，部署契约不被弱化。
 */
async function ensureServerDist(): Promise<void> {
  const required = [join(ROOT, 'dist/server/app.js'), DIST_CLI];
  if (required.every((file) => existsSync(file))) return;

  // 直接调用本地 tsc：跨平台无需依赖 pnpm/npm 可执行文件在 PATH 上的解析。
  const localRequire = createRequire(pathToFileURL(join(ROOT, 'package.json')));
  const tscBin = localRequire.resolve('typescript/bin/tsc');
  const result = await runProcess(process.execPath, [tscBin, '-p', join(ROOT, 'tsconfig.server.json')], {
    cwd: ROOT,
    timeoutMs: 180_000
  });
  if (result.status !== 0) {
    throw new Error(
      `按需编译服务端失败，无法进行部署演练：\n${result.error?.message ?? ''}\n${result.stdout ?? ''}\n${result.stderr ?? ''}`
    );
  }
}

beforeAll(async () => {
  // 先保证编译产物就位，再加载 dist；整段只编译一次，放宽钩子超时避免误判。
  await ensureServerDist();
  const appModule = await loadDist<{ buildApp: (options: DrillBuildOptions) => DrillApp }>(
    'dist/server/app.js');
  const corpusModule = await loadDist<{ POLICY_INDEX: typeof PolicyIndexValue }>(
    'dist/server/faq/corpus.js'
  );
  const buildModule = await loadDist<{
    buildPolicyIndex: typeof BuildPolicyIndex;
    loadCorpusSources: typeof LoadCorpusSources;
  }>('dist/server/faq/corpus/build.js');
  const policyVectorsModule = await loadDist<{
    buildAndPublishPolicyVectors: typeof BuildAndPublish;
    loadRuntimePolicyVectorIndex: typeof LoadRuntimeIndex;
  }>('dist/server/faq/policy-vectors/index.js');
  const embeddingModule = await loadDist<{
    DEFAULT_EMBEDDING_DIMENSIONS: typeof Dimensions;
    DEFAULT_EMBEDDING_MODEL: typeof Model;
  }>('dist/server/faq/vector.js');
  buildApp = appModule.buildApp;
  POLICY_INDEX = corpusModule.POLICY_INDEX;
  buildPolicyIndex = buildModule.buildPolicyIndex;
  loadCorpusSources = buildModule.loadCorpusSources;
  buildAndPublishPolicyVectors = policyVectorsModule.buildAndPublishPolicyVectors;
  loadRuntimePolicyVectorIndex = policyVectorsModule.loadRuntimePolicyVectorIndex;
  DEFAULT_EMBEDDING_DIMENSIONS = embeddingModule.DEFAULT_EMBEDDING_DIMENSIONS;
  DEFAULT_EMBEDDING_MODEL = embeddingModule.DEFAULT_EMBEDDING_MODEL;
  // 冷环境需先 tsc 编译一次，且全量并行时模块加载变慢，放宽钩子超时避免误判。
}, 180_000);

function read(relativePath: string): string {
  return readFileSync(join(ROOT, relativePath), 'utf8');
}

/** 按两空格服务名切出 Compose 服务块，避免误读其它服务的同名配置。 */
function serviceBlock(text: string, name: string): string {
  const lines = text.replace(/\r\n/gu, '\n').split('\n');
  const start = lines.findIndex((line) => line === `  ${name}:`);
  if (start < 0) return '';
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^ {2}[A-Za-z][\w-]*:\s*$/u.test(lines[index]!) || /^volumes:\s*$/u.test(lines[index]!)) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

const tempDirs: string[] = [];
function isolatedDir(): string {
  // 演练产物只落在系统临时目录：不进仓库、Web 目录、订单卷或镜像上下文。
  const dir = mkdtempSync(join(tmpdir(), 'shopcare-policy-deploy-'));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 离线构建替身：固定向量、记录实际送入的输入，绝不访问网络。 */
function deployClient(model = 'deploy-stub', dimensions = 4): EmbeddingClient & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    model,
    dimensions,
    calls,
    embed: async (inputs) => {
      calls.push([...inputs]);
      return inputs.map((text) => {
        if (text.includes('期限') || text.includes('几天')) return [1, 0, 0, 0];
        if (text.includes('邮费') || text.includes('运费')) return [0, 1, 0, 0];
        if (text.includes('退货')) return [0, 0, 1, 0];
        return [0, 0, 0, 1];
      });
    }
  };
}

/** CLI 校验固定使用线上默认模型与维度，替身按同一空间生成向量。 */
function cliCompatibleClient(): EmbeddingClient {
  return {
    model: DEFAULT_EMBEDDING_MODEL,
    dimensions: DEFAULT_EMBEDDING_DIMENSIONS,
    embed: async (inputs) =>
      inputs.map((_text, index) =>
        Array.from({ length: DEFAULT_EMBEDDING_DIMENSIONS }, (_value, column) =>
          (column === 0 ? index + 1 : 0.01 * (column + 1))))
  };
}

/** 错版制品用最小测试语料：不改写真实语料版本，避免触发能力声明版本校验。 */
function olderSources(): CorpusSources {
  return {
    version: '2000-01-01.1',
    policies: [
      {
        path: 'policy.md',
        content: `# 政策

## faq-exchange-window
标题：旧版换货期限
主题：换货
顾客签收后三十天内可以申请换货。
结论：旧版签收后三十天内可换货。
`
      }
    ],
    faqs: [
      {
        path: 'faq.md',
        content: `# 问法

## faq-exchange-window
- 换货期限是多久？
关键词：换货, 期限
`
      }
    ]
  };
}

function runCli(args: string[]) {
  return runProcess(process.execPath, [DIST_CLI, ...args], {
    cwd: ROOT,
    // 校验路径明确不读凭证；即使本地有 .env 也保持空值。
    env: { ...process.env, SILICONFLOW_API_KEY: '', EMBEDDING_MODEL: '' },
    timeoutMs: 120_000
  });
}

async function ask(app: DrillApp, question: string): Promise<ChatResponse> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/chat',
    headers: JSON_HEADERS,
    payload: { question }
  });
  expect(response.statusCode).toBe(200);
  return response.json<ChatResponse>();
}

/** 每次演练使用独立 SQLite 文件，绝不打开订单库，也不配置 Redis。 */
function drillConfig(dir: string) {
  return {
    chatMode: 'preset' as const,
    retrievalStrategy: 'vector' as const,
    databasePath: join(dir, 'deploy-drill.sqlite')
  };
}

describe('隔离发布的构建与镜像契约', () => {
  it('独立发布摘要拦截同元数据且自校验通过的文件替换', async () => {
    const dir = isolatedDir();
    const path = join(dir, 'policy.json');
    const client = cliCompatibleClient();
    await buildAndPublishPolicyVectors({ index: POLICY_INDEX, client, outputPath: path });
    const expectedSha256 = createHash('sha256').update(readFileSync(path)).digest('hex');
    const options = { path, index: POLICY_INDEX, expectedSha256 };
    expect(loadRuntimePolicyVectorIndex(options).status).toBe('ready');

    const replacement = join(dir, 'replacement.json');
    await buildAndPublishPolicyVectors({
      index: POLICY_INDEX,
      outputPath: replacement,
      client: {
        ...client,
        embed: async (inputs) => (await client.embed(inputs)).map((row) => row.map((value) => -value))
      }
    });
    writeFileSync(path, readFileSync(replacement));
    expect(loadRuntimePolicyVectorIndex({ path, index: POLICY_INDEX }).status).toBe('ready');
    expect(loadRuntimePolicyVectorIndex(options)).toMatchObject({
      status: 'unavailable',
      code: 'policy_vector_file_digest_mismatch'
    });
  });

  it('普通构建不调用向量构建命令，编译产物包含可直接调用的 CLI', () => {
    // dist 由 beforeAll 按需编译就位；这里只校验产物与构建契约本身。
    // 普通构建的无密钥证据由 package.json/Dockerfile 契约与独立 pnpm build 验证。
    expect(existsSync(DIST_CLI)).toBe(true);

    const packageJson = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
    expect(packageJson.scripts.build).not.toContain('policy-vectors');
    const dockerfile = read('Dockerfile');
    expect(dockerfile).toContain('RUN pnpm build');
    expect(dockerfile).toContain('COPY --from=build /app/dist ./dist');
    expect(dockerfile).toContain('COPY content ./content');
    expect(dockerfile).toContain('USER node');
    expect(dockerfile).not.toMatch(/ENV\s+SILICONFLOW_API_KEY/u);
  });

  it('编译后的 CLI 离线校验有效文件，错版、篡改与缺文件均失败', async () => {
    const dir = isolatedDir();
    const good = join(dir, 'good.json');
    const older = join(dir, 'older.json');
    const currentIndex: PolicyIndex = buildPolicyIndex(loadCorpusSources(resolve(ROOT, 'content')));
    const oldIndex: PolicyIndex = buildPolicyIndex(olderSources());
    expect(currentIndex.problems).toEqual([]);
    expect(oldIndex.problems).toEqual([]);
    await buildAndPublishPolicyVectors({
      index: currentIndex,
      client: cliCompatibleClient(),
      outputPath: good
    });
    await buildAndPublishPolicyVectors({
      index: oldIndex,
      client: cliCompatibleClient(),
      outputPath: older
    });

    const ok = await runCli(['--verify', good]);
    expect(ok.status).toBe(0);
    expect(JSON.parse(ok.stdout)).toMatchObject({ ok: true, corpusVersion: currentIndex.version });

    const mismatched = await runCli(['--verify', older]);
    expect(mismatched.status).not.toBe(0);
    expect(`${mismatched.stdout}${mismatched.stderr}`).toContain('policy_vector_artifact_mismatch');

    const tampered = join(dir, 'tampered.json');
    writeFileSync(tampered, readFileSync(good, 'utf8').replace('"checksum":"', '"checksum":"0'));
    const broken = await runCli(['--verify', tampered]);
    expect(broken.status).not.toBe(0);
    expect(`${broken.stdout}${broken.stderr}`).toContain('checksum_mismatch');

    const missing = await runCli(['--verify', join(dir, 'missing.json')]);
    expect(missing.status).not.toBe(0);
    expect(`${missing.stdout}${missing.stderr}`).toContain('policy_vector_io_failed');
  }, 90_000);
});

describe('Compose 与部署说明的发布契约', () => {
  it('只给 app 注入路径，只读挂载是可选模板，订单卷与 Redis 配置不变', () => {
    const compose = read('docker-compose.yml');
    const app = serviceBlock(compose, 'app');
    const orders = serviceBlock(compose, 'orders-mcp');

    expect(app).toContain('POLICY_VECTOR_INDEX_PATH: "${POLICY_VECTOR_INDEX_PATH:-}"');
    expect(orders).not.toContain('POLICY_VECTOR_INDEX_PATH');
    // 模板保持注释：默认 compose up 不产生额外挂载；发布时按文档取消注释。
    expect(app).toMatch(/#\s*-\s*"\.\.\/shopcare-policy-vectors:\/app\/policy-vectors:ro"/u);
    expect(app).not.toMatch(/^\s*-\s*"\.\.\/shopcare-policy-vectors:/mu);
    expect(app).toContain('- shopcare-data:/app/data');
    expect(orders).toContain('- shopcare-data:/app/data');
    expect(compose).not.toMatch(/shopcare-data[^\n]*:ro/u);
    expect(compose).toContain('profiles: ["cache"]');

    // 索引挂载属于部署配置，开发模板复制后必须仍可直接运行。
    expect(read('.env.example')).not.toContain('POLICY_VECTOR_INDEX_PATH');
    const example = read('.env.production.example');
    expect(example).toContain('POLICY_VECTOR_INDEX_PATH');
    expect(example).toMatch(/#\s*POLICY_VECTOR_INDEX_PATH=/u);
    expect(example).not.toMatch(/^POLICY_VECTOR_INDEX_PATH=/mu);

    const doc = read('docs/architecture/policy-vectors.md');
    for (const keyword of ['离线校验', '只读', '回滚', '撤销', '不操作线上', '不进镜像']) {
      expect(doc).toContain(keyword);
    }
  });
});

describe('隔离目录中的发布、降级与回滚演练', () => {
  it('有效文件首问只编码一次；挂错版本与丢文件仅降级；撤销路径回原路线', async () => {
    const dir = isolatedDir();
    expect(dir.startsWith(resolve(ROOT))).toBe(false);

    const buildClient = deployClient();
    const good = join(dir, 'policy-vectors.json');
    await buildAndPublishPolicyVectors({ index: POLICY_INDEX, client: buildClient, outputPath: good });

    const olderIndex = buildPolicyIndex(olderSources());
    expect(olderIndex.problems).toEqual([]);
    const older = join(dir, 'older-version.json');
    await buildAndPublishPolicyVectors({ index: olderIndex, client: buildClient, outputPath: older });
    const callsAfterBuild = buildClient.calls.length;

    const expected = { model: buildClient.model, dimensions: buildClient.dimensions };
    const ready = loadRuntimePolicyVectorIndex({
      path: good,
      index: POLICY_INDEX,
      expected
    });
    expect(ready.status).toBe('ready');

    const mismatched = loadRuntimePolicyVectorIndex({ path: older, index: POLICY_INDEX, expected });
    expect(mismatched).toMatchObject({
      status: 'unavailable',
      code: 'policy_vector_artifact_mismatch'
    });
    // 换回与旧制品匹配的应用/语料版本时，同一文件仍可正常加载。
    const olderReady = loadRuntimePolicyVectorIndex({ path: older, index: olderIndex, expected });
    expect(olderReady.status).toBe('ready');

    const missing = loadRuntimePolicyVectorIndex({
      path: join(dir, 'removed.json'),
      index: POLICY_INDEX,
      expected
    });
    expect(missing).toMatchObject({ status: 'unavailable', code: 'policy_vector_io_failed' });
    const revoked = loadRuntimePolicyVectorIndex({ path: '', index: POLICY_INDEX, expected });
    expect(revoked.status).toBe('unset');
    // 加载与校验只碰本地文件，没有产生任何编码外呼。
    expect(buildClient.calls.length).toBe(callsAfterBuild);

    const question = '换货期限是多久？';
    const readyClient = deployClient();
    const readyRoutes: RetrievalObservation[] = [];
    const readyApp = buildApp({
      config: drillConfig(dir),
      embeddingClient: readyClient,
      policyVectorIndex: ready,
      observeRoute: (event) => readyRoutes.push(event)
    });
    try {
      const response = await ask(readyApp, question);
      // 先按 status 收窄联合类型，再读取 answered 分支才有的引用字段。
      if (response.status !== 'answered') {
        throw new Error(`期望 answered，实际 ${response.status}`);
      }
      expect(response.source.id).toBe('faq-exchange-window');
      expect(readyClient.calls).toHaveLength(1);
      expect(readyClient.calls[0]).toHaveLength(1);
      expect(readyRoutes[0]).toMatchObject({ route: 'vector', degraded: false });
    } finally {
      await readyApp.close();
    }

    const badClient = deployClient();
    const badRoutes: RetrievalObservation[] = [];
    const badApp = buildApp({
      config: drillConfig(dir),
      embeddingClient: badClient,
      policyVectorIndex: mismatched,
      observeRoute: (event) => badRoutes.push(event)
    });
    try {
      const response = await ask(badApp, question);
      expect(response.status).toBe('answered');
      expect(badClient.calls).toHaveLength(0);
      expect(badRoutes[0]?.route).toBe('vector-fallback-bm25');
      expect(badRoutes[0]?.reason).toContain('policy_vector_artifact_mismatch');
    } finally {
      await badApp.close();
    }

    const missingClient = deployClient();
    const missingRoutes: RetrievalObservation[] = [];
    const missingApp = buildApp({
      config: drillConfig(dir),
      embeddingClient: missingClient,
      policyVectorIndex: missing,
      observeRoute: (event) => missingRoutes.push(event)
    });
    try {
      const response = await ask(missingApp, question);
      expect(response.status).toBe('answered');
      expect(missingClient.calls).toHaveLength(0);
      expect(missingRoutes[0]?.route).toBe('vector-fallback-bm25');
      expect(missingRoutes[0]?.reason).toContain('policy_vector_io_failed');
    } finally {
      await missingApp.close();
    }

    const revokedClient = deployClient();
    const revokedRoutes: RetrievalObservation[] = [];
    const revokedApp = buildApp({
      config: drillConfig(dir),
      embeddingClient: revokedClient,
      policyVectorIndex: revoked,
      observeRoute: (event) => revokedRoutes.push(event)
    });
    try {
      const response = await ask(revokedApp, question);
      expect(response.status).toBe('answered');
      // 撤销路径回到逐次在线构建整库文档的原路线。
      expect(revokedClient.calls[0]).toHaveLength(POLICY_INDEX.entries.length);
      expect(revokedRoutes[0]).toMatchObject({ route: 'vector', degraded: false });
    } finally {
      await revokedApp.close();
    }
  });
});
