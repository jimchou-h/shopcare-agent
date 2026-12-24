import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runProcess } from './support/async-process';
import {
  buildPolicyIndex,
  loadCorpusSources,
  type CorpusSources,
  type FaqEntry,
  type PolicyIndex
} from '../src/server/faq/corpus/build';
import {
  createSiliconFlowEmbeddings,
  DEFAULT_EMBEDDING_DIMENSIONS,
  DEFAULT_EMBEDDING_MODEL,
  EmbeddingError,
  type EmbeddingClient
} from '../src/server/faq/vector';
import {
  buildAndPublishPolicyVectors,
  buildPolicyVectorArtifact,
  checksumOf,
  verifyArtifact,
  verifyPolicyVectorFile,
  type VerifyPolicyVectorFileOptions,
  type VerifyResult
} from '../src/server/faq/policy-vectors';

const ROOT = resolve(process.cwd());
const TSX_CLI = resolve(ROOT, 'node_modules/tsx/dist/cli.mjs');
const CLI = resolve(ROOT, 'src/server/faq/policy-vectors/cli.ts');

const POLICY = `# 政策

## clause-public
标题：公开退货期限
主题：退货
顾客签收后七天内可以申请退货。
结论：签收后七天内可退货。

## clause-secret
标题：内部专用条款
主题：内部
仅供授权坐席查阅的内部规则。
结论：内部规则不外发。
`;

const FAQ = `# 问法

## clause-public
- 退货期限是多久？
- 收到货几天内能退？
关键词：退货, 期限

## clause-secret
- 内部条款怎么执行？
关键词：内部
`;

const DIMENSIONS = 3;

function sources(version = '2026-12-17.1'): CorpusSources {
  return {
    version,
    policies: [{ path: 'policy.md', content: POLICY }],
    faqs: [{ path: 'faq.md', content: FAQ }]
  };
}

/** 语料解析器目前不产出访问级别，测试按 FaqEntry 既有字段注入以覆盖构建期过滤。 */
function indexWithRestricted(version = '2026-12-17.1'): PolicyIndex {
  const index = buildPolicyIndex(sources(version));
  expect(index.problems).toEqual([]);
  return {
    ...index,
    entries: index.entries.map((entry) =>
      (entry.id === 'clause-secret'
        ? { ...entry, access: 'restricted' as const, effectiveFrom: '2026-01-01', effectiveTo: '2026-12-31' }
        : entry))
  };
}

type StubFault =
  | 'missing'
  | 'duplicate'
  | 'out_of_range'
  | 'zero'
  | 'nan'
  | 'wrong_dimension'
  | 'huge_component'
  | 'sum_overflow';

interface StubOptions {
  fault?: StubFault;
  delayMs?: number;
  shuffle?: boolean;
  timeout?: boolean;
}

/** 固定样例替身：只按调用序号生成向量，绝不访问网络。 */
function stubClient(options: StubOptions = {}): EmbeddingClient & { calls: string[][] } {
  const calls: string[][] = [];
  let callIndex = 0;
  return {
    model: 'stub-model',
    dimensions: DIMENSIONS,
    calls,
    embed: async (inputs) => {
      calls.push([...inputs]);
      callIndex += 1;
      if (options.timeout) {
        throw new EmbeddingError('timeout');
      }
      if (
        options.fault === 'missing' ||
        options.fault === 'duplicate' ||
        options.fault === 'out_of_range'
      ) {
        throw new EmbeddingError('invalid_response');
      }
      const rows = inputs.map((_text, index) => {
        if (options.fault === 'zero') return [0, 0, 0];
        if (options.fault === 'nan') return [Number.NaN, 1, 1];
        if (options.fault === 'wrong_dimension') return [1, 2];
        // 单个分量本身有限但平方溢出：1e308² = Infinity。
        if (options.fault === 'huge_component') return [1e308, 1, 0.5];
        // 每个分量平方仍有限，但平方和溢出：3 × 1e308 = Infinity。
        if (options.fault === 'sum_overflow') return [1e154, 1e154, 1e154];
        return [index + 1, callIndex, 0.5];
      });
      return options.shuffle ? rows.reverse() : rows;
    }
  };
}

/** CLI 校验使用线上默认模型与维度；替身只生成固定向量，不访问网络。 */
function cliCompatibleClient(): EmbeddingClient {
  return {
    model: DEFAULT_EMBEDDING_MODEL,
    dimensions: DEFAULT_EMBEDDING_DIMENSIONS,
    embed: async (inputs) =>
      inputs.map((_text, index) => Array.from({ length: DEFAULT_EMBEDDING_DIMENSIONS }, (_value, column) => (column === 0 ? index + 1 : 0.01 * (column + 1))))
  };
}

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(resolve(tmpdir(), 'policy-vectors-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function verify(
  path: string,
  index: PolicyIndex,
  options?: VerifyPolicyVectorFileOptions
): VerifyResult {
  return verifyPolicyVectorFile(path, index, options);
}

describe('公开政策向量离线构建', () => {
  it('一条政策多个问法只占一行，报告含版本、指纹、规模与外呼数', async () => {
    const dir = tempDir();
    const output = resolve(dir, 'published.json');
    const client = stubClient();
    const report = await buildAndPublishPolicyVectors({
      index: indexWithRestricted(),
      client,
      outputPath: output,
      batchSize: 2
    });

    expect(report.code).toBe('published');
    expect(report.corpusVersion).toBe('2026-12-17.1');
    expect(report.corpusFingerprint).toMatch(/^[a-f0-9]{16}$/);
    expect(report.count).toBe(1);
    expect(report.batches).toBe(1);
    expect(report.embedCalls).toBe(1);
    expect(report.bytes).toBeGreaterThan(0);
    expect(report.dimensions).toBe(DIMENSIONS);
    expect(report.model).toBe('stub-model');
    expect(report.buildMs).toBeGreaterThanOrEqual(0);

    const raw = readFileSync(output, 'utf8');
    const artifact = JSON.parse(raw) as { rows: Array<{ clauseId: string }>; inputDigest: string };
    expect(artifact.rows.map((row) => row.clauseId)).toEqual(['clause-public']);
    expect(client.calls.flat()).toHaveLength(1);
    expect(client.calls.flat().join(' ')).not.toContain('内部专用条款');
    expect(raw).not.toContain('内部专用条款');
    expect(raw).not.toContain('sk-');
    expect(verify(output, indexWithRestricted()).ok).toBe(true);
  });

  it('供应商乱序返回但序号完整时仍按条款 ID 绑定向量', async () => {
    const dir = tempDir();
    const output = resolve(dir, 'shuffled.json');
    const fetchImpl = async (_url: string, init: { body: string }) => {
      const request = JSON.parse(init.body) as { input: unknown[] };
      const data = request.input
        .map((_text, index) => ({ index, embedding: [index + 1, 2, 3] }))
        .reverse();
      const response = { ok: true, json: async () => ({ data }) };
      return response as never;
    };
    const client = createSiliconFlowEmbeddings({
      apiKey: 'sk-test',
      dimensions: 3,
      fetchImpl: fetchImpl as never
    });
    await buildAndPublishPolicyVectors({ index: buildPolicyIndex(sources()), client, outputPath: output });
    const artifact = JSON.parse(readFileSync(output, 'utf8')) as {
      rows: Array<{ clauseId: string; vector: number[] }>;
    };
    expect(artifact.rows[0]?.vector).toEqual([1, 2, 3]);
    expect(artifact.rows[1]?.vector).toEqual([2, 2, 3]);
  });

  it.each([
    ['序号缺失', { fault: 'missing' as const }, 'invalid_response'],
    ['序号重复', { fault: 'duplicate' as const }, 'invalid_response'],
    ['序号越界', { fault: 'out_of_range' as const }, 'invalid_response'],
    ['零向量', { fault: 'zero' as const }, 'policy_vector_invalid_vector'],
    ['非有限向量', { fault: 'nan' as const }, 'policy_vector_invalid_vector'],
    ['单个分量平方溢出', { fault: 'huge_component' as const }, 'policy_vector_invalid_vector'],
    ['平方和溢出', { fault: 'sum_overflow' as const }, 'policy_vector_invalid_vector'],
    ['维度错误', { fault: 'wrong_dimension' as const }, 'policy_vector_dimension_mismatch'],
    ['超时', { timeout: true }, 'timeout']
  ])('%s 时构建失败且上一版文件字节不变', async (_label, options, code) => {
    const dir = tempDir();
    const output = resolve(dir, 'published.json');
    const sentinel = '{"previous":"version"}\n';
    writeFileSync(output, sentinel);

    await expect(
      buildAndPublishPolicyVectors({
        index: indexWithRestricted(),
        client: stubClient(options),
        outputPath: output
      })
    ).rejects.toMatchObject({ code });
    expect(readFileSync(output, 'utf8')).toBe(sentinel);
    expect(readdirSync(dir)).toEqual(['published.json']);
  });

  it('语料存在问题或没有公开条款时构建失败', async () => {
    const dir = tempDir();
    const broken = buildPolicyIndex(sources());
    broken.problems.push('clause-public: 政策正文缺少主题、原文或结论');
    await expect(
      buildAndPublishPolicyVectors({
        index: broken,
        client: stubClient(),
        outputPath: resolve(dir, 'broken.json')
      })
    ).rejects.toMatchObject({ code: 'policy_vector_corpus_invalid' });

    const onlyRestricted: PolicyIndex = {
      ...indexWithRestricted(),
      entries: indexWithRestricted().entries.map((entry) => ({ ...entry, access: 'restricted' as const }))
    };
    await expect(
      buildAndPublishPolicyVectors({
        index: onlyRestricted,
        client: stubClient(),
        outputPath: resolve(dir, 'empty.json')
      })
    ).rejects.toMatchObject({ code: 'policy_vector_no_public_entries' });
    expect(readdirSync(dir)).toEqual([]);
  });

  it('超过首版大小上限时拒绝写入', async () => {
    const dir = tempDir();
    const output = resolve(dir, 'too-large.json');
    await expect(
      buildAndPublishPolicyVectors({
        index: indexWithRestricted(),
        client: stubClient(),
        outputPath: output,
        maxBytes: 32
      })
    ).rejects.toMatchObject({ code: 'policy_vector_artifact_too_large' });
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe('政策向量文件离线核验', () => {
  it('替身构建两版后旧版仍可核验；新版语料不能借用旧向量', async () => {
    const dir = tempDir();
    const oldIndex = indexWithRestricted('2026-12-01.1');
    const newIndex = indexWithRestricted('2026-12-17.1');
    const oldPath = resolve(dir, 'old.json');
    const newPath = resolve(dir, 'new.json');
    await buildAndPublishPolicyVectors({ index: oldIndex, client: stubClient(), outputPath: oldPath });
    await buildAndPublishPolicyVectors({ index: newIndex, client: stubClient(), outputPath: newPath });

    expect(verify(oldPath, oldIndex).ok).toBe(true);
    expect(verify(newPath, newIndex).ok).toBe(true);
    expect(verify(oldPath, newIndex)).toMatchObject({ ok: false, code: 'policy_vector_artifact_mismatch' });
    expect(verify(newPath, oldIndex)).toMatchObject({ ok: false, code: 'policy_vector_artifact_mismatch' });
  });

  it('同版本只改访问级别或有效期也会因 inputDigest 失配被拒绝', async () => {
    const dir = tempDir();
    const index = indexWithRestricted();
    const path = resolve(dir, 'public.json');
    await buildAndPublishPolicyVectors({ index, client: stubClient(), outputPath: path });

    const changedAccess: PolicyIndex = {
      ...index,
      entries: index.entries.map((entry) =>
        (entry.id === 'clause-public' ? { ...entry, access: 'restricted' as const } : entry))
    };
    const changedDates: PolicyIndex = {
      ...index,
      entries: index.entries.map((entry) =>
        (entry.id === 'clause-public' ? { ...entry, effectiveTo: '2027-01-01' } : entry))
    };
    for (const drifted of [changedAccess, changedDates]) {
      expect(drifted.fingerprint).toBe(index.fingerprint);
      const result = verify(path, drifted);
      expect(result).toMatchObject({ ok: false, code: 'policy_vector_artifact_mismatch' });
      if (!result.ok) {
        expect(result.reasons.some((reason) => reason.includes('inputDigest'))).toBe(true);
      }
    }
  });

  it('正文变化、条款集合变化、损坏文件与超限文件均给出可诊断原因', async () => {
    const dir = tempDir();
    const index = indexWithRestricted();
    const path = resolve(dir, 'good.json');
    await buildAndPublishPolicyVectors({ index, client: stubClient(), outputPath: path });

    const changedText: PolicyIndex = {
      ...index,
      entries: index.entries.map((entry) =>
        (entry.id === 'clause-public' ? { ...entry, answer: '签收后十天内可退货' } : entry))
    };
    expect(verify(path, changedText)).toMatchObject({ ok: false, code: 'policy_vector_artifact_mismatch' });

    const fewerEntries: PolicyIndex = {
      ...index,
      entries: index.entries.filter((entry: FaqEntry) => entry.id !== 'clause-public')
    };
    expect(verify(path, fewerEntries)).toMatchObject({ ok: false, code: 'policy_vector_artifact_mismatch' });

    const raw = readFileSync(path, 'utf8');
    const tampered = raw.replace('"checksum":"', '"checksum":"0');
    const tamperedPath = resolve(dir, 'tampered.json');
    writeFileSync(tamperedPath, tampered);
    expect(verify(tamperedPath, index)).toMatchObject({ ok: false, code: 'policy_vector_checksum_mismatch' });

    const brokenPath = resolve(dir, 'broken.json');
    writeFileSync(brokenPath, '{not json');
    expect(verify(brokenPath, index)).toMatchObject({ ok: false, code: 'policy_vector_artifact_malformed' });

    const paddedPath = resolve(dir, 'padded.json');
    writeFileSync(paddedPath, `${raw}${' '.repeat(64)}`);
    expect(verify(paddedPath, index, { maxBytes: raw.length })).toMatchObject({
      ok: false,
      code: 'policy_vector_artifact_too_large'
    });
  });

  it('极端数值向量即使校验和正确也必须在核验时被拒绝', async () => {
    const dir = tempDir();
    const index = indexWithRestricted();
    const artifact = await buildPolicyVectorArtifact({
      index,
      client: stubClient(),
      outputPath: resolve(dir, 'unused.json')
    });
    // 基线：正常向量可核验；随后只替换向量并重算校验和，确保拒绝来自数值校验而非摘要失配。
    expect(verifyArtifact(artifact, index).ok).toBe(true);

    const extremeVectors = [
      [1e308, 1, 0.5], // 单个分量平方溢出
      [1e154, 1e154, 1e154] // 每个平方有限但平方和溢出
    ];
    for (const vector of extremeVectors) {
      const tampered = {
        ...artifact,
        rows: artifact.rows.map((row) => ({ clauseId: row.clauseId, vector: [...vector] })),
        checksum: ''
      };
      tampered.checksum = checksumOf(tampered);
      const result = verifyArtifact(tampered, index);
      expect(result.ok, `向量 ${vector.join(',')} 应被拒绝`).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe('policy_vector_artifact_mismatch');
        expect(result.reasons.some((reason) => reason.includes('溢出'))).toBe(true);
      }
    }

    // 有限且范数不溢出的大向量仍应通过，避免修复引入过度拒绝。
    const largeButFinite = {
      ...artifact,
      rows: artifact.rows.map((row) => ({ clauseId: row.clauseId, vector: [1e150, 1e150, 1e150] })),
      checksum: ''
    };
    largeButFinite.checksum = checksumOf(largeButFinite);
    expect(verifyArtifact(largeButFinite, index).ok).toBe(true);
  });

  it('重复发布同一版本原样复用；有效旧文件不会被不同内容覆盖', async () => {
    const dir = tempDir();
    const path = resolve(dir, 'published.json');
    const first = await buildAndPublishPolicyVectors({
      index: indexWithRestricted(),
      client: stubClient(),
      outputPath: path
    });
    const bytes = readFileSync(path);
    const second = await buildAndPublishPolicyVectors({
      index: indexWithRestricted(),
      client: stubClient(),
      outputPath: path
    });
    expect(second.code).toBe('reused');
    expect(second.corpusVersion).toBe(first.corpusVersion);
    expect(second.inputDigest).toBe(first.inputDigest);
    expect(readFileSync(path)).toEqual(bytes);

    const otherIndex = indexWithRestricted('2026-12-18.1');
    await expect(
      buildAndPublishPolicyVectors({
        index: otherIndex,
        client: stubClient(),
        outputPath: path
      })
    ).rejects.toMatchObject({ code: 'policy_vector_output_conflict' });
    expect(readFileSync(path)).toEqual(bytes);
  });
});

describe('命令行入口', () => {
  function runCli(args: string[], extraEnv: Record<string, string> = {}) {
    return runProcess(process.execPath, [TSX_CLI, CLI, ...args], {
      cwd: ROOT,
      env: { ...process.env, SILICONFLOW_API_KEY: '', EMBEDDING_MODEL: '', ...extraEnv },
      timeoutMs: 120_000
    });
  }

  it('离线校验无需密钥，校验失败与参数错误返回非零退出码', async () => {
    const dir = tempDir();
    const path = resolve(dir, 'cli.json');
    const index = buildPolicyIndex(resolveCorpusSourcesForCli());
    await buildAndPublishPolicyVectors({ index, client: cliCompatibleClient(), outputPath: path });

    const ok = await runCli(['--verify', path]);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain(index.version);

    const brokenPath = resolve(dir, 'cli-broken.json');
    writeFileSync(brokenPath, readFileSync(path, 'utf8').replace('"checksum":"', '"checksum":"f'));
    const broken = await runCli(['--verify', brokenPath]);
    expect(broken.status).not.toBe(0);
    expect(`${broken.stdout}${broken.stderr}`).toContain('checksum_mismatch');

    expect((await runCli(['--verify', path, '--output', path])).status).not.toBe(0);
    expect((await runCli([])).status).not.toBe(0);
  }, 90_000);

  it('缺少服务端密钥时构建不发起请求也不改动已有文件', async () => {
    const dir = tempDir();
    const path = resolve(dir, 'existing.json');
    writeFileSync(path, 'previous');
    const result = await runCli(['--output', path]);
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain('policy_vector_missing_api_key');
    expect(readFileSync(path, 'utf8')).toBe('previous');
    expect(readdirSync(dir)).toEqual(['existing.json']);
  }, 60_000);
});

/** CLI 按当前工作目录读取 content/；这里复用仓库真实语料以验证同版一致性。 */
function resolveCorpusSourcesForCli(): CorpusSources {
  return loadCorpusSources(resolve(ROOT, 'content'));
}
