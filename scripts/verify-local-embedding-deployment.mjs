import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { freemem, tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const modelPath = '/opt/shopcare/models';
const indexPath = '/opt/shopcare/vectors/policy.json';
const strict = ['node', 'dist/server/index.js', '--local-embedding-deployment'];
const check = [...strict.slice(0, 2), '--check-local-embedding-deployment'];
const model = 'Xenova/bge-small-zh-v1.5';
const modelFiles = ['config.json', 'tokenizer_config.json', 'tokenizer.json', 'onnx/model.onnx'];
const questions = [
  '换货期限是多久？',
  '退货期限是多久？',
  '退货运费谁出？',
  '签收后多少天内可以换货？',
  '商品拆封以后还能换货吗？'
];

function docker(args, { env = process.env, input, timeout = 120_000, allowFailure = false } = {}) {
  return new Promise((accept, reject) => {
    const child = spawn('docker', args, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout,
      windowsHide: true
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (data) => {
      stdout += data;
    });
    child.stderr.setEncoding('utf8').on('data', (data) => {
      stderr += data;
    });
    child.once('error', reject);
    child.stdin.on('error', reject);
    child.stdin.end(input);
    child.once('close', (code) => {
      if (code !== 0 && !allowFailure) {
        reject(new Error(`docker ${args[0]} failed (${code})\n${stderr.slice(-2400)}`));
      } else accept({ code, stdout, stderr });
    });
  });
}

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const hashFile = async (path) => digest(await readFile(path));
const jsonLines = (output) =>
  output.split(/\r?\n/u).flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
const guid = () => randomBytes(8).toString('hex');
const envArgs = (values) =>
  Object.entries(values).flatMap(([key, value]) => ['-e', `${key}=${value}`]);
const bind = (source, target, readOnly = true) => [
  '--mount',
  `type=bind,source=${source},target=${target}${readOnly ? ',readonly' : ''}`
];

/** 每个请求必须有一条独有轨迹，并真的使用指定向量路线。返回原始样本供复算。 */
export function capacityResult(samples, traces, count, indexSource) {
  const records = new Map();
  for (const trace of traces) {
    const matches = records.get(trace.traceId) ?? [];
    matches.push(trace);
    records.set(trace.traceId, matches);
  }
  const seen = new Set();
  const rows = samples.map((sample, sequence) => {
    const matches = records.get(sample.traceId);
    const trace = matches?.length === 1 ? matches[0] : undefined;
    const retrieval = trace?.spans?.filter(
      ({ name, attributes }) =>
        name === 'retrieval.candidates' &&
        attributes.actualRoute === 'vector' &&
        attributes.degraded === false
    );
    const attributes = trace?.attributes;
    const docs = attributes?.localDocumentEncodeCalls;
    const unique = /^[a-f0-9]{32}$/u.test(sample.traceId ?? '') && !seen.has(sample.traceId);
    seen.add(sample.traceId);
    const valid =
      unique &&
      sample.status === 200 &&
      sample.answered &&
      Boolean(sample.source) &&
      Number.isFinite(sample.ms) &&
      sample.ms >= 0 &&
      sample.ms <= 30_000 &&
      retrieval?.length === 1 &&
      attributes?.indexSource === indexSource &&
      attributes?.localQueryEncodeCalls === 1 &&
      Number.isSafeInteger(docs) &&
      (indexSource === 'snapshot' ? docs === 0 : docs > 0);
    return {
      ...sample,
      sequence,
      valid,
      actualRoute: retrieval?.[0]?.attributes.actualRoute,
      indexSource: attributes?.indexSource,
      queryCalls: attributes?.localQueryEncodeCalls,
      documentCalls: docs
    };
  });
  const latencies = rows
    .map(({ ms }) => ms)
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  const percentile = (fraction) => latencies[Math.ceil(latencies.length * fraction) - 1] ?? null;
  return {
    planned: count,
    valid: rows.filter((row) => row.valid).length,
    missing: Math.max(0, count - rows.length),
    passed: rows.length === count && rows.every((row) => row.valid),
    p50: percentile(0.5),
    p95: percentile(0.95),
    rows
  };
}

// 在 app 自己的回环地址使用正常 HTTP 接口。容器无外网，测试进程没有业务库的写访问。
async function httpProbe({ questions: inputs, parallel, stream = false }) {
  const origin = 'http://127.0.0.1:3000';
  const headers = { origin, 'content-type': 'application/json' };
  const sessions = [];
  while (sessions.length < inputs.length) {
    try {
      const response = await fetch(`${origin}/api/demo/session`, {
        method: 'POST',
        headers,
        body: '{}',
        signal: AbortSignal.timeout(5000)
      });
      await response.text();
      const cookie = response.headers.getSetCookie()[0]?.split(';')[0];
      sessions.push({ status: response.status, cookie: response.ok ? cookie : undefined });
    } catch (error) {
      sessions.push({ status: null, error: error.name });
    }
  }
  async function ask(question, index) {
    const { cookie, status, error: sessionError } = sessions[index];
    if (!cookie) return { status, error: sessionError, phase: 'session' };
    const start = performance.now();
    try {
      const response = await fetch(`${origin}/api/chat${stream ? '/stream' : ''}`, {
        method: 'POST',
        headers: { ...headers, cookie },
        body: JSON.stringify({ question }),
        signal: AbortSignal.timeout(30_000)
      });
      const text = await response.text();
      const ms = performance.now() - start;
      const body = stream
        ? text
          .split('\n')
          .filter((line) => line.startsWith('data: '))
          .map((line) => JSON.parse(line.slice(6)))
          .find((frame) => frame.type === 'final')?.response
        : JSON.parse(text);
      return {
        status: response.status,
        traceId: response.headers.get('x-shopcare-trace-id'),
        ms,
        answered: body?.status === 'answered',
        source: body?.source?.id
      };
    } catch (error) {
      return { status: null, ms: performance.now() - start, error: error.name };
    }
  }
  const rows = [];
  for (let start = 0; start < inputs.length; start += parallel) {
    rows.push(
      ...(await Promise.all(inputs.slice(start, start + parallel).map((q, i) => ask(q, start + i))))
    );
  }
  return rows;
}

async function probe(container, options) {
  const input = `console.log(JSON.stringify(await (${httpProbe})(${JSON.stringify(options)})))`;
  const { stdout } = await docker(['exec', '-i', container, 'node', '--input-type=module'], {
    input,
    timeout: 180_000
  });
  return JSON.parse(stdout);
}

async function tracesOf(container) {
  const { stdout, stderr } = await docker(['logs', container]);
  return jsonLines(`${stdout}\n${stderr}`).filter(
    (record) => record?.traceId && Array.isArray(record.spans)
  );
}

async function health(container) {
  const result = await docker(
    [
      'exec',
      container,
      'node',
      '-e',
      "fetch('http://127.0.0.1:3000/healthz',{signal:AbortSignal.timeout(1000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
    ],
    { timeout: 3000, allowFailure: true }
  );
  return result.code === 0;
}

async function waitForHealth(container, milliseconds) {
  const start = performance.now();
  do {
    if (await health(container)) return performance.now() - start;
    await delay(250);
  } while (performance.now() - start < milliseconds);
  throw new Error('app health timeout');
}

async function cgroup(container) {
  const { stdout } = await docker([
    'exec',
    container,
    'node',
    '-e',
    `
    const fs = require('node:fs');
    const keys = ['cpu.max', 'cpu.stat', 'memory.max', 'memory.peak', 'memory.events', 'memory.swap.max', 'memory.swap.peak'];
    const stats = Object.fromEntries(keys.map(k => [k, fs.readFileSync('/sys/fs/cgroup/' + k, 'utf8').trim()]));
    const meminfo = fs.readFileSync('/proc/meminfo', 'utf8');
    stats.daemonAvailableBytes = Number(/^MemAvailable:\\s+(\\d+) kB/m.exec(meminfo)?.[1]) * 1024;
    console.log(JSON.stringify(stats));`
  ]);
  const stats = JSON.parse(stdout);
  const extract = (key, line) => Number(new RegExp(`^${line} (\\d+)$`, 'm').exec(stats[key])?.[1]);
  return {
    ...stats,
    cpuUsec: extract('cpu.stat', 'usage_usec'),
    oom: extract('memory.events', 'oom'),
    oomKill: extract('memory.events', 'oom_kill'),
    verifierHostFreeBytes: freemem(),
    restartCount: Number(
      (await docker(['inspect', '--format', '{{.RestartCount}}', container])).stdout.trim()
    )
  };
}

function assertResources(stats, strictMode) {
  assert.equal(stats['memory.max'], String(1024 ** 3));
  assert.equal(stats['cpu.max'], '200000 100000');
  assert.equal(stats.oom + stats.oomKill + stats.restartCount, 0);
  assert(Number.isFinite(stats.cpuUsec) && stats.daemonAvailableBytes > 0);
  const peak = Number(stats['memory.peak']);
  assert(Number.isFinite(peak) && peak > 0);
  if (strictMode) assert(peak <= 768 * 1_048_576);
}

async function measure(container, count, parallel, indexSource) {
  const rows = [];
  const start = await cgroup(container);
  for (let offset = 0; offset < count; offset += 20) {
    if (offset) await delay(61_000);
    const segment = Array.from(
      { length: 20 },
      (_, i) => questions[(offset + i) % questions.length]
    );
    rows.push(...(await probe(container, { questions: segment, parallel })));
  }
  return {
    parallel,
    start,
    end: await cgroup(container),
    ...capacityResult(rows, await tracesOf(container), count, indexSource)
  };
}

async function imageInfo(tag) {
  const [image] = JSON.parse((await docker(['image', 'inspect', tag])).stdout);
  assert.equal(image.Architecture, 'amd64');
  assert.equal(image.Os, 'linux');
  assert.equal(image.Config.User, 'node');
  assert.equal(
    (
      await docker([
        'run',
        '--rm',
        '--pull=never',
        '--network=none',
        tag,
        'node',
        '-p',
        'process.versions.node'
      ])
    ).stdout.split('.')[0],
    '24'
  );
  return image.Id;
}

async function inspectBuildContexts(dir) {
  const source = join(dir, 'context-sentinels');
  const required = ['package.json', 'pnpm-lock.yaml', 'src/web/index.html', 'content/faq/proof.md',
    'content/policies/capabilities.v1.json', 'content/policies/policy-aspects.v1.json',
    'content/products/product-catalog.db'];
  const optional = ['tools/local-embedding/package.json', 'tools/local-embedding/pnpm-lock.yaml'];
  const privatePaths = ['.env', 'reports/models/proof.onnx', 'reports/policy.json',
    'node_modules/proof.js', 'data/proof.sqlite', 'tools/local-embedding/node_modules/proof.js',
    'content/chunking/proof.json', 'content/knowledge/proof.md', 'src/server/.env',
    'content/products/model.onnx', 'content/policies/local.key', 'content/policies/policy.json'];
  await mkdir(source);
  for (const path of [...required, ...optional, ...privatePaths]) {
    const file = join(source, path);
    await mkdir(resolve(file, '..'), { recursive: true });
    await writeFile(file, 'shopcare-context-sentinel');
  }
  const files = [
    ['Dockerfile', '.dockerignore'],
    ['Dockerfile.local-embedding', 'Dockerfile.local-embedding.dockerignore']
  ];
  for (const [index, [dockerfile, ignore]] of files.entries()) {
    const output = join(dir, `context-output-${index}`);
    await writeFile(join(source, dockerfile), 'FROM scratch\nCOPY . /context\n');
    await writeFile(join(source, ignore), await readFile(ignore));
    await docker(['build', '--network=none', '-f', join(source, dockerfile),
      '--output', `type=local,dest=${output}`, source]);
    const exported = (path) => stat(join(output, 'context', path));
    for (const path of [...required, ...(index ? optional : [])]) assert((await exported(path)).isFile());
    for (const path of [...privatePaths, ...(index ? [] : optional)]) {
      await assert.rejects(exported(path), { code: 'ENOENT' });
    }
  }
  return { required: required.length, private: privatePaths.length, optional: optional.length };
}

function tarOutput(args, input) {
  return new Promise((accept, reject) => {
    const child = spawn('tar', args, {
      stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
    });
    child.once('error', reject);
    child.stderr.resume();
    child.once('close', (code) =>
      (code === 0 ? accept(stdout) : reject(new Error(`tar exit ${code}`))));
    if (input) input.pipe(child.stdin);
  });
}

/** 检查导出层，避免只核对最终文件系统而漏掉后来删除的构建输入。 */
async function inspectLayers(tag, dir, local) {
  const archive = join(dir, `${local ? 'local' : 'default'}.tar`);
  try {
    await docker(['image', 'save', '-o', archive, tag]);
    const [entry] = JSON.parse(await tarOutput(['-xOf', archive, 'manifest.json']));
    assert(entry.Layers.length > 0);
    let localRuntime = false;
    for (const layer of entry.Layers) {
      const extractor = spawn('tar', ['-xOf', archive, layer], {
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true
      });
      const extracted = new Promise((accept, reject) => {
        extractor.once('error', reject);
        extractor.once('close', (code) =>
          (code === 0 ? accept() : reject(new Error(`layer tar exit ${code}`))));
      });
      const [listing] = await Promise.all([tarOutput(['-tf', '-'], extractor.stdout), extracted]);
      const appPaths = listing
        .split(/\r?\n/u)
        .map((path) => path.replace(/^\.\//u, ''))
        .filter((path) => path.startsWith('app/') && !path.includes('/node_modules/'));
      assert(
        !appPaths.some((path) =>
          /(?:^|\/)(?:\.env(?:\.|$)|reports\/|\.git\/|\.memory\/|.*\.onnx$|.*\.safetensors$|.*\.pem$|.*\.key$)/u.test(
            path
          )),
        '镜像层含本地配置、报告、权重或凭证文件'
      );
      assert(
        !appPaths.some(
          (path) =>
            path.startsWith('app/content/knowledge/') || path.startsWith('app/content/chunking/')
        )
      );
      assert(!appPaths.some((path) => path.startsWith('app/data/') && path !== 'app/data/'));
      localRuntime ||= listing.includes('node_modules/onnxruntime-node/');
    }
    assert.equal(localRuntime, local);
    return { layers: entry.Layers.length, localRuntime };
  } finally {
    await rm(archive, { force: true });
  }
}

async function receiptProbe(saved) {
  const origin = 'http://127.0.0.1:3000';
  const verify = (await import('node:assert/strict')).default;
  const post = async (path, body, cookie = '') => {
    const response = await fetch(origin + path, {
      method: 'POST',
      headers: {
        origin,
        cookie,
        'content-type': 'application/json'
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000)
    });
    return {
      status: response.status,
      payload: await response.json(),
      cookie: response.headers.getSetCookie()[0]?.split(';')[0]
    };
  };
  const session = async () => {
    const result = await post('/api/demo/session', {});
    verify.equal(result.payload.status, 'claimed');
    return { cookie: result.cookie, orderId: result.payload.order.orderId };
  };
  if (!saved) {
    const owner = await session();
    const preview = await post(
      '/api/exchange/preview',
      {
        orderId: owner.orderId,
        reason: 'quality',
        declaration: {
          itemIntact: true,
          accessoriesComplete: true,
          originalPackaging: true,
          giftComplete: false
        }
      },
      owner.cookie
    );
    verify.equal(preview.payload.outcome, 'eligible');
    const outsider = await session();
    const refused = await post('/api/exchange/confirm',
      { confirmationId: preview.payload.confirmationId }, outsider.cookie);
    verify.notEqual(refused.payload.outcome, 'submitted');
    const confirm = await post(
      '/api/exchange/confirm',
      { confirmationId: preview.payload.confirmationId },
      owner.cookie
    );
    verify.equal(confirm.payload.outcome, 'submitted');
    return {
      ...owner,
      applicationId: confirm.payload.application.applicationId,
      outsider: outsider.cookie
    };
  }
  const question = `查订单 ${saved.orderId}`;
  const owner = await post('/api/chat', { question }, saved.cookie);
  verify.equal(owner.payload.outcome, 'found');
  verify.equal(owner.payload.order.orderId, saved.orderId);
  verify.equal(owner.payload.exchange.applicationId, saved.applicationId);
  const outsider = await post('/api/chat', { question }, saved.outsider);
  verify.notEqual(outsider.payload.outcome, 'found');
  verify(!JSON.stringify(outsider.payload).includes(saved.applicationId));
  return true;
}

/** 外部提供方替身只在演练容器的进程内使用，网络本身也隔离。 */
function cloudFixture() {
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.protocol === 'http:' && ['orders-mcp', '127.0.0.1'].includes(url.hostname)) return original(input, init);
    if (url.href !== 'https://api.siliconflow.cn/v1/embeddings') throw new Error('unexpected provider');
    const vector = (text) => {
      // 只把探针问句和对应条款映射到同一向量，避免流程条款的相似措辞造成并列。
      const position = text === '换货期限是多久？' || text.startsWith('换货申请期限 ') ? 0 : 1;
      return Array.from({ length: 1024 }, (_, index) => (index === position ? 1 : 0));
    };
    return Response.json({
      data: JSON.parse(init.body).input.map((text, index) => ({ index, embedding: vector(text) }))
    });
  };
}

async function rollbackDrill({
  id,
  dir,
  defaultTag,
  localTag,
  modelRoot,
  indexFile,
  release,
  env: fixture,
  report
}) {
  const overlay = resolve('compose.local-embedding.yaml');
  const base = resolve('docker-compose.yml');
  const infrastructure = join(dir, 'infrastructure.yaml');
  const previous = join(dir, 'previous.json');
  const fault = join(dir, 'fault.json');
  const stub = join(dir, 'provider.mjs');
  const envFile = join(dir, 'compose.env');
  await writeFile(stub, `(${cloudFixture})()`);
  await writeFile(envFile, '');
  // 只覆盖演练项目的端口、镜像标签与网络。业务卷、工具和 cache profile 走默认配置。
  await writeFile(
    infrastructure,
    `services:
  orders-mcp:
    image: ${defaultTag}
  app:
    image: ${defaultTag}
    ports: !reset []
networks:
  default:
    internal: true
`
  );
  const env = { ...process.env };
  for (const file of [base, overlay]) {
    const source = await readFile(file, 'utf8');
    for (const [, key] of source.matchAll(/\$\{([A-Z_][A-Z_0-9]*)/gu)) delete env[key];
  }
  Object.assign(env, fixture, {
    LOCAL_EMBEDDING_CACHE_DIR: modelPath,
    LOCAL_EMBEDDING_IMAGE_VERSION: localTag.split(':')[1],
    LOCAL_EMBEDDING_MODEL_ROOT: modelRoot,
    LOCAL_EMBEDDING_INDEX_FILE: indexFile,
    POLICY_VECTOR_INDEX_SHA256: release.sha256
  });
  const compose = (files, args, options) =>
    docker(
      [
        'compose',
        '--env-file',
        envFile,
        '-p',
        `${id}-rollback`,
        '-f',
        base,
        '-f',
        infrastructure,
        ...files.flatMap((file) => ['-f', file]),
        '--profile',
        'cache',
        ...args
      ],
      { env, ...options }
    );
  const container = async (service) => (await compose([], ['ps', '-aq', service])).stdout.trim();
  const up = (files, timeout = '35', allowFailure = false) =>
    compose(
      files,
      [
        'up',
        '-d',
        '--no-deps',
        '--force-recreate',
        '--no-build',
        '--pull',
        'never',
        '--wait',
        '--wait-timeout',
        timeout,
        'app'
      ],
      { allowFailure }
    );
  const mount = (source, target) => ({
    type: 'bind',
    source,
    target,
    read_only: true,
    bind: { create_host_path: false }
  });
  const oldIndex = join(dir, 'release', 'previous.json');
  const oldKey = 'fixture-embedding-only';
  function oldConfig(indexed) {
    return {
      services: {
        app: {
          command: ['node', '--import', '/proof/provider.mjs', 'dist/server/index.js'],
          environment: {
            SILICONFLOW_API_KEY: oldKey,
            ...(indexed ? { POLICY_VECTOR_INDEX_PATH: indexPath } : {})
          },
          volumes: [
            mount(stub, '/proof/provider.mjs'),
            ...(indexed ? [mount(oldIndex, indexPath)] : [])
          ]
        }
      }
    };
  }
  const verifyReceipt = async (app, saved) =>
    JSON.parse(
      (
        await docker(['exec', '-i', app, 'node', '--input-type=module'], {
          input: `console.log(JSON.stringify(await (${receiptProbe})(${JSON.stringify(saved)})))`
        })
      ).stdout
    );
  const verifyRoute = async (app, source, route) => {
    const [row] = await probe(app, { questions: [questions[0]], parallel: 1 });
    assert.equal(row.status, 200);
    assert.equal(row.source, 'faq-exchange-window');
    const hits = (await tracesOf(app)).filter((entry) => entry.traceId === row.traceId);
    assert.equal(hits.length, 1);
    const [trace] = hits;
    assert.equal(trace.attributes.indexSource, source);
    assert(
      trace.spans.some(
        ({ name, attributes }) =>
          name === 'retrieval.candidates' && attributes.actualRoute === route
      )
    );
    assert.equal(
      trace.attributes.localQueryEncodeCalls,
      source === 'snapshot' &&
        route === 'vector' &&
        (await docker(['inspect', '--format', '{{.Config.Image}}', app])).stdout.trim() === localTag
        ? 1
        : 0
    );
  };
  try {
    const merged = JSON.parse((await compose([overlay], ['config', '--format', 'json'])).stdout);
    assert.equal(merged.services.app.image, localTag);
    assert.deepEqual(merged.services.app.command, strict);
    assert.equal(merged.services.app.environment.EMBEDDING_PROVIDER, 'local');
    assert.equal(merged.services.app.environment.POLICY_VECTOR_INDEX_SHA256, release.sha256);
    for (const [target, source] of [
      [modelPath, modelRoot],
      [indexPath, indexFile]
    ]) {
      const found = merged.services.app.volumes.find((entry) => entry.target === target);
      assert.deepEqual(found, mount(source, target));
    }
    assert.equal(merged.services['orders-mcp'].image, defaultTag);
    assert.equal(merged.services['orders-mcp'].volumes.length, 1);
    assert(!('EMBEDDING_PROVIDER' in merged.services['orders-mcp'].environment));
    await docker([
      'run',
      '--rm',
      '--pull=never',
      '--network=none',
      ...bind(stub, '/proof/provider.mjs'),
      ...bind(join(dir, 'release'), '/release', false),
      '-e',
      `SILICONFLOW_API_KEY=${oldKey}`,
      defaultTag,
      'node',
      '--import',
      '/proof/provider.mjs',
      'dist/server/faq/policy-vectors/cli.js',
      '--output',
      '/release/previous.json'
    ]);
    const oldHash = await hashFile(oldIndex);
    await compose(
      [],
      ['up', '-d', '--no-build', '--pull', 'never', '--wait', 'orders-mcp', 'answer-cache']
    );
    const orders = await container('orders-mcp');
    const cache = await container('answer-cache');
    const volume = (
      await docker(['inspect', '--format', '{{range .Mounts}}{{.Name}}{{end}}', orders])
    ).stdout.trim();
    assert(volume);
    await docker(['exec', cache, 'redis-cli', 'SET', 'deployment-proof', id]);
    for (const indexed of [false, true]) {
      await writeFile(previous, JSON.stringify(oldConfig(indexed)));
      await up([previous]);
      const oldApp = await container('app');
      const receipts = await verifyReceipt(oldApp);
      const source = indexed ? 'snapshot' : 'online';
      await verifyRoute(oldApp, source, 'vector');
      const invalid = await compose(
        [overlay],
        [
          'run',
          '--no-deps',
          '--rm',
          '--pull',
          'never',
          '-e',
          `POLICY_VECTOR_INDEX_SHA256=${'0'.repeat(64)}`,
          'app',
          ...check
        ],
        { allowFailure: true }
      );
      assert.equal(invalid.code, 1);
      assert(invalid.stderr.includes('policy_vector_file_digest_mismatch'));
      assert.equal(await container('app'), oldApp);
      await up([overlay]);
      const candidate = await container('app');
      assert.notEqual(candidate, oldApp);
      await verifyRoute(candidate, 'snapshot', 'vector');
      await verifyReceipt(candidate, receipts);

      const command = indexed ? strict.slice(0, 2) : ['node', '-e', 'setInterval(() => {}, 1000)'];
      const environment = indexed ? { POLICY_VECTOR_INDEX_PATH: '/unused/missing.json' } : {};
      await writeFile(fault, JSON.stringify({ services: { app: { command, environment } } }));
      const failed = await up([overlay, fault], indexed ? '35' : '3', true);
      const broken = await container('app');
      assert.notEqual(broken, candidate);
      if (indexed) {
        assert.equal(failed.code, 0);
        await verifyRoute(broken, 'unavailable', 'vector-fallback-bm25');
      } else {
        assert.notEqual(failed.code, 0);
        assert(!(await health(broken)));
      }
      await up([previous]);
      const restored = await container('app');
      assert.notEqual(restored, broken);
      assert.equal(
        (await docker(['inspect', '--format', '{{.Config.Image}}', restored])).stdout.trim(),
        defaultTag
      );
      const mounts = JSON.parse(
        (await docker(['inspect', '--format', '{{json .Mounts}}', restored])).stdout
      );
      assert(mounts.some((entry) => entry.Name === volume && entry.Destination === '/app/data'));
      assert.equal(
        mounts.some((entry) => entry.Destination === indexPath),
        indexed
      );
      assert.equal(await container('orders-mcp'), orders);
      assert.equal(await container('answer-cache'), cache);
      assert.equal(
        (await docker(['exec', cache, 'redis-cli', 'GET', 'deployment-proof'])).stdout.trim(),
        id
      );
      assert.equal(await hashFile(oldIndex), oldHash);
      await verifyRoute(restored, source, 'vector');
      await verifyReceipt(restored, receipts);
      report.push({
        indexed,
        source,
        oldApp,
        candidate,
        broken,
        restored,
        orders,
        cache,
        failure: indexed ? 'healthy_degraded' : 'startup_timeout',
        receiptRestored: true
      });
    }
  } finally {
    await compose([], ['down', '--volumes', '--remove-orphans']);
  }
}

async function main() {
  const [modelInput, reviewPath] = process.argv.slice(2);
  assert(
    modelInput && isAbsolute(modelInput),
    '用法 pnpm verify:local-embedding-deployment <仓库外模型根目录绝对路径> [依赖复审记录 JSON]'
  );
  const modelRoot = await realpath(modelInput);
  const fromRepo = relative(await realpath('.'), modelRoot);
  assert(
    fromRepo === '..' || fromRepo.startsWith(`..${sep}`) || isAbsolute(fromRepo),
    '模型目录必须在 Docker 构建上下文之外'
  );
  assert(!modelRoot.includes(','), 'Docker bind 路径不能包含逗号');
  const id = `shopcare-embedding-${guid()}`;
  const tags = [`${id}:default`, `shopcare-agent-local-embedding:${id}`];
  const [defaultTag, localTag] = tags;
  const dir = await mkdtemp(join(tmpdir(), `${id}-`));
  const reportDir = resolve('reports/local-embedding-deployment', id);
  const containers = new Set();
  const report = { id, status: 'failed', phases: {}, questions, targetHost: 'unverified' };
  const fixtureEnv = {
    CHAT_MODE: 'preset',
    POLICY_ANSWER_CHAIN: 'legacy',
    RETRIEVAL_STRATEGY: 'vector',
    TRACE_MODE: 'local',
    RERANK_ENABLED: 'false',
    DIRECT_ANSWER_ENABLED: 'false',
    DEMO_ACCESS_MODE: 'restricted',
    MCP_INTERNAL_TOKEN: randomBytes(24).toString('hex'),
    MCP_DELEGATION_SECRET: randomBytes(24).toString('hex'),
    ORDER_MCP_URL: 'http://127.0.0.1:3100/mcp',
    DATABASE_PATH: '/app/data/shopcare.sqlite',
    EMBEDDING_PROVIDER: 'local',
    LOCAL_EMBEDDING_CACHE_DIR: modelPath
  };
  const releaseDir = join(dir, 'release');
  const indexFile = join(releaseDir, 'policy.json');
  const modelBind = bind(modelRoot, modelPath);
  const cli = ['node', 'dist/server/faq/policy-vectors/cli.js'];
  const isolated = ['run', '--rm', '--pull=never', '--network=none'];
  async function start(name, indexed) {
    const container = `${id}-${name}`;
    containers.add(container);
    const env = {
      ...fixtureEnv,
      ...(indexed
        ? {
          POLICY_VECTOR_INDEX_PATH: indexPath,
          POLICY_VECTOR_INDEX_SHA256: report.phases.release.sha256
        }
        : {})
    };
    const started = performance.now();
    await docker([
      'run',
      '-d',
      '--name',
      container,
      '--pull=never',
      '--network=none',
      '--cpus=2',
      '--memory=1g',
      '--memory-swap=1g',
      '--tmpfs=/app/data:uid=1000,gid=1000,mode=0700',
      ...envArgs(env),
      ...modelBind,
      ...(indexed ? bind(indexFile, indexPath) : []),
      localTag,
      ...(indexed ? strict : strict.slice(0, 2))
    ]);
    await waitForHealth(container, 30_000);
    return { container, startupMs: performance.now() - started };
  }
  async function stop(container) {
    await docker(['rm', '-fv', container]);
    containers.delete(container);
  }
  try {
    await mkdir(reportDir, { recursive: true });
    await mkdir(releaseDir);
    // 宿主父目录仅当前用户可遍历，容器只挂载允许 node 用户写入的子目录。
    await chmod(releaseDir, 0o777);
    report.phases.builds = {};
    report.phases.buildContexts = await inspectBuildContexts(dir);
    for (const [tag, file] of [
      [defaultTag, 'Dockerfile'],
      [localTag, 'Dockerfile.local-embedding']
    ]) {
      const result = await docker(['build', '--platform=linux/amd64', '-f', file, '-t', tag, '.'], {
        timeout: 900_000,
        allowFailure: true
      });
      report.phases.builds[file] = { exit: result.code };
      if (result.code) console.error(result.stderr.slice(-1800));
      else report.phases.builds[file].image = await imageInfo(tag);
    }
    assert(
      Object.values(report.phases.builds).every(({ exit }) => exit === 0),
      '双镜像构建未通过'
    );
    report.phases.locks = {
      root: await hashFile('pnpm-lock.yaml'),
      local: await hashFile('tools/local-embedding/pnpm-lock.yaml')
    };
    report.phases.layers = {
      default: await inspectLayers(defaultTag, dir, false),
      local: await inspectLayers(localTag, dir, true)
    };
    const release = {
      model,
      image: report.phases.builds['Dockerfile.local-embedding'].image,
      modelFiles: Object.fromEntries(
        await Promise.all(
          modelFiles.map(async (name) => [name, await hashFile(join(modelRoot, model, name))])
        )
      )
    };
    const build = () =>
      docker([
        ...isolated,
        ...modelBind,
        ...bind(releaseDir, '/release', false),
        ...envArgs({ EMBEDDING_PROVIDER: 'local', LOCAL_EMBEDDING_CACHE_DIR: modelPath }),
        localTag,
        ...cli,
        '--output',
        '/release/policy.json'
      ]);
    const published = JSON.parse((await build()).stdout);
    assert.equal(published.code, 'published');
    release.sha256 = await hashFile(indexFile);
    assert.equal(JSON.parse((await build()).stdout).code, 'reused');
    assert.equal(await hashFile(indexFile), release.sha256);
    const verification = await docker([
      ...isolated,
      ...bind(indexFile, indexPath),
      ...envArgs({ EMBEDDING_PROVIDER: 'local', POLICY_VECTOR_INDEX_SHA256: release.sha256 }),
      localTag,
      ...cli,
      '--verify',
      indexPath
    ]);
    const verified = JSON.parse(verification.stdout);
    assert.equal(verified.ok, true);
    assert.equal(verified.model, model);
    assert.equal(verified.provider, 'local');
    assert.equal(verified.dimensions, 512);
    assert.equal(verified.count, published.count);
    report.phases.release = { ...verified, ...release };
    await docker([
      ...isolated,
      ...modelBind,
      ...bind(indexFile, indexPath),
      localTag,
      'node',
      '-e',
      `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      assert.notEqual(process.getuid(), 0);
      for (const path of ['${indexPath}', '${modelPath}/${model}/config.json']) {
        assert.throws(() => fs.closeSync(fs.openSync(path, 'r+')), { code: 'EROFS' });
      }`
    ]);
    await writeFile(
      join(reportDir, 'release.json'),
      JSON.stringify(report.phases.release, null, 2)
    );
    const preflight = (sha256, tag = localTag) =>
      docker(
        [
          ...isolated,
          ...modelBind,
          ...bind(indexFile, indexPath),
          ...envArgs({
            ...fixtureEnv,
            POLICY_VECTOR_INDEX_PATH: indexPath,
            POLICY_VECTOR_INDEX_SHA256: sha256
          }),
          tag,
          ...check
        ],
        { allowFailure: true }
      );
    assert.equal(
      (await preflight(release.sha256)).stdout.trim(),
      'local_embedding_deployment_ready'
    );
    for (const [sha, code] of [
      ['', 'local_embedding_invalid_index_digest'],
      ['invalid', 'local_embedding_invalid_index_digest'],
      ['0'.repeat(64), 'policy_vector_file_digest_mismatch']
    ]) {
      const failure = await preflight(sha);
      assert.equal(failure.code, 1);
      assert(failure.stderr.includes(code));
    }
    assert.equal((await preflight(release.sha256, defaultTag)).code, 1);
    await docker([
      ...isolated,
      ...bind(releaseDir, '/release', false),
      localTag,
      'node',
      '--input-type=module',
      '-e',
      `
      import { readFileSync, writeFileSync } from 'node:fs';
      import { checksumOf } from './dist/server/faq/policy-vectors/artifact.js';
      const data = JSON.parse(readFileSync('/release/policy.json', 'utf8'));
      data.rows[0].vector = data.rows[0].vector.map(value => -value);
      data.checksum = checksumOf(data);
      writeFileSync('/release/replacement.json', JSON.stringify(data), { flag: 'wx' });`
    ]);
    const replacementPath = join(releaseDir, 'replacement.json');
    await docker([
      ...isolated,
      ...bind(replacementPath, indexPath),
      '-e',
      'EMBEDDING_PROVIDER=local',
      localTag,
      ...cli,
      '--verify',
      indexPath
    ]);
    const replacedContainer = `${id}-replaced`;
    containers.add(replacedContainer);
    const firstRejection = await docker(
      [
        'run',
        '--name',
        replacedContainer,
        '--pull=never',
        '--network=none',
        ...modelBind,
        ...bind(replacementPath, indexPath),
        ...envArgs({
          ...fixtureEnv,
          POLICY_VECTOR_INDEX_PATH: indexPath,
          POLICY_VECTOR_INDEX_SHA256: release.sha256
        }),
        localTag,
        ...strict
      ],
      { allowFailure: true, timeout: 45_000 }
    );
    const secondRejection = await docker(['start', '-a', replacedContainer], {
      allowFailure: true,
      timeout: 45_000
    });
    for (const attempt of [firstRejection, secondRejection]) {
      assert.equal(attempt.code, 1);
      assert(attempt.stderr.includes('policy_vector_file_digest_mismatch'));
    }
    assert.equal(await hashFile(indexFile), release.sha256);
    await stop(replacedContainer);
    report.phases.cold = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      const { container, startupMs } = await start(`cold-${attempt}`, true);
      const rows = await probe(container, { questions: [questions[0]], parallel: 1 });
      const first = capacityResult(rows, await tracesOf(container), 1, 'snapshot');
      const resources = await cgroup(container);
      report.phases.cold.push({ startupMs, first, cgroup: resources });
      assertResources(resources, true);
      assert(first.passed && first.rows[0].source === 'faq-exchange-window' && startupMs <= 30_000);
      await stop(container);
    }
    const { container: snapshot } = await start('snapshot', true);
    const sse = capacityResult(
      await probe(snapshot, { questions: [questions[0]], parallel: 1, stream: true }),
      await tracesOf(snapshot),
      1,
      'snapshot'
    );
    report.phases.sse = sse;
    assert(sse.passed && sse.rows[0].source === 'faq-exchange-window');
    report.phases.capacity = [];
    const { container: online } = await start('online', false);
    for (const [container, source, count] of [
      [snapshot, 'snapshot', 100],
      [online, 'online', 20]
    ]) {
      const warm = capacityResult(
        await probe(container, { questions, parallel: 1 }),
        await tracesOf(container),
        questions.length,
        source
      );
      report.phases.capacity.push({ source, warm, groups: [] });
      assert(warm.passed, '题单必须先通过实际向量路线预检');
      for (const parallel of [1, 4]) {
        await delay(61_000);
        const group = await measure(container, count, parallel, source);
        report.phases.capacity.at(-1).groups.push(group);
        assert(group.passed);
        assertResources(group.end, source === 'snapshot');
        if (source === 'snapshot' && parallel === 4) assert(group.p95 <= 250);
      }
      await stop(container);
    }
    report.phases.rollback = [];
    await rollbackDrill({
      id,
      dir,
      defaultTag,
      localTag,
      modelRoot,
      indexFile,
      release,
      env: fixtureEnv,
      report: report.phases.rollback
    });
    report.status = 'partial';
    assert(reviewPath, '缺少两份锁的生产依赖复审记录');
    const reviewBytes = await readFile(reviewPath);
    const review = JSON.parse(reviewBytes.toString('utf8'));
    assert.deepEqual(review.locks, report.phases.locks);
    assert.equal(review.unresolvedHighOrCriticalInProduction, 0);
    assert(Array.isArray(review.dispositions));
    report.phases.dependencyReviewSha256 = digest(reviewBytes);
    report.status = 'passed';
  } finally {
    report.cleanup = [];
    for (const container of containers) {
      const result = await docker(['rm', '-fv', container], { allowFailure: true });
      report.cleanup.push({ container, exit: result.code });
    }
    for (const [file, build] of Object.entries(report.phases.builds ?? {})) {
      if (build.exit !== 0) continue;
      const tag = file === 'Dockerfile' ? defaultTag : localTag;
      const result = await docker(['image', 'rm', tag], { allowFailure: true });
      report.cleanup.push({ tag, exit: result.code });
    }
    await rm(dir, { recursive: true, force: true });
    await writeFile(join(reportDir, 'verification.json'), JSON.stringify(report, null, 2));
    console.log(relative(process.cwd(), reportDir));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
