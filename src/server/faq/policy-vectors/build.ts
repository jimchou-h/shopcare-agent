import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { EmbeddingError, entryText, type EmbeddingClient } from '../vector.js';
import type { FaqEntry, PolicyIndex } from '../corpus/build.js';
import { checksumOf, inputDigestOf, publicEntries, sameContent, verifyArtifact } from './artifact.js';
import {
  POLICY_VECTOR_DEFAULT_BATCH_SIZE,
  POLICY_VECTOR_ENCODING_VERSION,
  POLICY_VECTOR_ERROR_CODES,
  POLICY_VECTOR_FORMAT_VERSION,
  POLICY_VECTOR_MAX_BYTES,
  POLICY_VECTOR_PROVIDER,
  PolicyVectorError,
  policyVectorArtifactSchema,
  type PolicyVectorArtifact,
  type PolicyVectorBuildReport,
  type PolicyVectorErrorCode
} from './types.js';

export interface BuildPolicyVectorsOptions {
  /** 已经构建并与当前语料同版的索引；调用方负责从 content/ 加载。 */
  index: PolicyIndex;
  client: EmbeddingClient;
  outputPath: string;
  batchSize?: number;
  maxBytes?: number;
  /** 测试注入固定时间，使制品元数据可复现。 */
  now?: () => Date;
}

function fail(code: PolicyVectorErrorCode, message: string): never {
  throw new PolicyVectorError(code, message);
}

function embeddingFailure(error: unknown): never {
  if (error instanceof EmbeddingError) {
    // 适配器的 reason 已是稳定码，原样透出；不外显上游响应正文或 Key。
    fail(error.reason, `向量服务调用失败：${error.reason}`);
  }
  fail(POLICY_VECTOR_ERROR_CODES.embeddingFailed, '向量服务调用失败');
}

function finiteNonZero(vector: readonly number[]): boolean {
  return vector.every((value) => Number.isFinite(value)) && vector.some((value) => value !== 0);
}

/** 一批响应必须逐条维度正确、有限且非零；错维与零向量都不允许落盘。 */
function validateVectors(vectors: readonly number[][], count: number, dimensions: number): void {
  if (vectors.length !== count) {
    fail(POLICY_VECTOR_ERROR_CODES.invalidResponse, '供应商返回向量条数与批次不一致');
  }
  for (const vector of vectors) {
    if (!Array.isArray(vector) || vector.length !== dimensions) {
      fail(POLICY_VECTOR_ERROR_CODES.dimensionMismatch, '供应商返回向量维度不匹配');
    }
    if (!finiteNonZero(vector)) {
      fail(POLICY_VECTOR_ERROR_CODES.invalidVector, '供应商返回空向量、零向量或非有限分量');
    }
  }
}

/** 构建制品但不写文件；测试可直接检查固定替身下的行与向量绑定。 */
export async function buildPolicyVectorArtifact(
  options: BuildPolicyVectorsOptions
): Promise<PolicyVectorArtifact> {
  const { index, client } = options;
  const batchSize = options.batchSize ?? POLICY_VECTOR_DEFAULT_BATCH_SIZE;
  const maxBytes = options.maxBytes ?? POLICY_VECTOR_MAX_BYTES;
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    fail(POLICY_VECTOR_ERROR_CODES.invalidArguments, '批大小必须是正整数');
  }
  if (index.problems.length > 0) {
    fail(POLICY_VECTOR_ERROR_CODES.corpusInvalid, '当前语料校验存在问题，拒绝构建');
  }

  const entries: FaqEntry[] = publicEntries(index);
  if (entries.length === 0) {
    fail(POLICY_VECTOR_ERROR_CODES.noPublicEntries, '没有可公开编码的政策条款');
  }
  if (new Set(entries.map((entry) => entry.id)).size !== entries.length) {
    fail(POLICY_VECTOR_ERROR_CODES.corpusInvalid, '公开条款 ID 重复');
  }

  const started = performance.now();
  const rows: PolicyVectorArtifact['rows'] = [];
  let embedCalls = 0;
  for (let offset = 0; offset < entries.length; offset += batchSize) {
    const batch = entries.slice(offset, offset + batchSize);
    // 适配器内部执行既有脱敏链；行内只记录条款 ID 和向量，不保存可替代原文的文案。
    const inputs = batch.map(entryText);
    let vectors: number[][];
    try {
      vectors = await client.embed(inputs);
    } catch (error) {
      embeddingFailure(error);
    }
    embedCalls += 1;
    validateVectors(vectors, batch.length, client.dimensions);
    batch.forEach((entry, position) => {
      rows.push({ clauseId: entry.id, vector: [...vectors[position]!] });
    });
  }
  // 按条款 ID 升序落盘；供应商乱序只影响批次内部绑定，不影响最终行顺序。
  rows.sort((left, right) => (left.clauseId < right.clauseId ? -1 : left.clauseId > right.clauseId ? 1 : 0));
  const elapsedMs = Math.max(0, Math.round(performance.now() - started));
  const builtAt = (options.now?.() ?? new Date()).toISOString();
  const batches = Math.ceil(entries.length / batchSize);
  const artifact: PolicyVectorArtifact = {
    formatVersion: POLICY_VECTOR_FORMAT_VERSION,
    encodingVersion: POLICY_VECTOR_ENCODING_VERSION,
    corpusVersion: index.version,
    corpusFingerprint: index.fingerprint,
    inputDigest: inputDigestOf(index),
    provider: POLICY_VECTOR_PROVIDER,
    model: client.model,
    dimensions: client.dimensions,
    builtAt,
    buildMs: elapsedMs,
    count: rows.length,
    rows,
    stats: { entries: rows.length, batches, embedCalls, elapsedMs },
    checksum: ''
  };
  artifact.checksum = checksumOf(artifact);
  const serialized = JSON.stringify(artifact);
  if (Buffer.byteLength(serialized) > maxBytes) {
    fail(POLICY_VECTOR_ERROR_CODES.artifactTooLarge, '制品大小超过首版上限');
  }
  return artifact;
}

function reportOf(
  artifact: PolicyVectorArtifact,
  code: 'published' | 'reused',
  bytes: number,
  outputPath: string
): PolicyVectorBuildReport {
  return {
    code,
    formatVersion: artifact.formatVersion,
    encodingVersion: artifact.encodingVersion,
    corpusVersion: artifact.corpusVersion,
    corpusFingerprint: artifact.corpusFingerprint,
    inputDigest: artifact.inputDigest,
    provider: artifact.provider,
    model: artifact.model,
    dimensions: artifact.dimensions,
    count: artifact.count,
    batches: artifact.stats.batches,
    embedCalls: artifact.stats.embedCalls,
    buildMs: artifact.buildMs,
    elapsedMs: artifact.stats.elapsedMs,
    bytes,
    output: outputPath
  };
}

function parseRaw(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // 损坏文件交给校验器给出稳定原因，不回显解析异常正文。
    return text;
  }
}

/**
 * 判断目标文件是否是一份自洽的已发布制品。
 *
 * 这里只查 schema 与 checksum，不拿当前语料比对：即使语料已换版，也不能覆盖旧发布。
 */
function publishedArtifact(raw: unknown): PolicyVectorArtifact | undefined {
  const parsed = policyVectorArtifactSchema.safeParse(raw);
  if (!parsed.success) {
    return undefined;
  }
  return checksumOf(parsed.data) === parsed.data.checksum ? parsed.data : undefined;
}

/**
 * 构建、回读核验并原子发布到指定路径。
 *
 * 写同目录临时文件，回读完整校验通过后才 rename；已发布且内容不同的目标不会被覆盖。
 * 任何失败都保留上一版目标文件字节不变，并清理临时文件。
 */
export async function buildAndPublishPolicyVectors(
  options: BuildPolicyVectorsOptions
): Promise<PolicyVectorBuildReport> {
  const artifact = await buildPolicyVectorArtifact(options);
  const maxBytes = options.maxBytes ?? POLICY_VECTOR_MAX_BYTES;
  const serialized = JSON.stringify(artifact);
  const outputPath = options.outputPath;
  const directory = dirname(outputPath);
  mkdirSync(directory, { recursive: true });

  if (existsSync(outputPath)) {
    const existingBytes = readFileSync(outputPath);
    const existing = publishedArtifact(parseRaw(existingBytes.toString('utf8')));
    if (existing) {
      if (sameContent(existing, artifact)) {
        return reportOf(artifact, 'reused', existingBytes.length, outputPath);
      }
      fail(POLICY_VECTOR_ERROR_CODES.outputConflict, '目标路径已有不同内容的已发布制品，请改用新路径');
    }
  }

  const tempPath = join(directory, `.${basename(outputPath)}.${process.pid}.${randomUUID()}.tmp`);
  let backupPath: string | undefined;
  try {
    writeFileSync(tempPath, serialized, { encoding: 'utf8', flag: 'wx' });
    const readBack = readFileSync(tempPath);
    const checked = verifyArtifact(parseRaw(readBack.toString('utf8')), options.index, {
      bytes: readBack.length,
      maxBytes
    });
    if (!checked.ok) {
      fail(POLICY_VECTOR_ERROR_CODES.verificationFailed, `回读校验失败：${checked.code}`);
    }
    if (existsSync(outputPath)) {
      // 构建期间的并发发布：只在目标仍无效时替换，不破坏任何已发布版本。
      const concurrent = publishedArtifact(parseRaw(readFileSync(outputPath, 'utf8')));
      if (concurrent) {
        if (sameContent(concurrent, artifact)) {
          return reportOf(artifact, 'reused', Buffer.byteLength(serialized), outputPath);
        }
        fail(POLICY_VECTOR_ERROR_CODES.outputConflict, '目标路径已被其它发布占用');
      }
      backupPath = `${outputPath}.invalid-${randomUUID()}.bak`;
      renameSync(outputPath, backupPath);
    }
    renameSync(tempPath, outputPath);
    if (backupPath) {
      rmSync(backupPath, { force: true });
      backupPath = undefined;
    }
    return reportOf(artifact, 'published', Buffer.byteLength(serialized), outputPath);
  } catch (error) {
    if (backupPath && existsSync(backupPath) && !existsSync(outputPath)) {
      renameSync(backupPath, outputPath);
    }
    throw error;
  } finally {
    if (existsSync(tempPath)) {
      rmSync(tempPath, { force: true });
    }
  }
}
