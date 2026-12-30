import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { FaqEntry, PolicyIndex } from '../corpus/build.js';
import { redactPolicyText } from '../../guardrails/redact.js';
import { entryText } from '../vector.js';
import {
  POLICY_VECTOR_ERROR_CODES,
  POLICY_VECTOR_MAX_BYTES,
  policyVectorArtifactSchema,
  type PolicyVectorArtifact,
  type PolicyVectorPayload,
  type VerifyResult
} from './types.js';

/**
 * 宽松信封：只要能取出完整字段和 checksum 字符串，就能先比对内容摘要。
 * 字段取值是否合法留给后续严格 schema 判断，避免把“校验和不符”误报成“结构损坏”。
 */
const checksumEnvelopeSchema = z
  .object({
    formatVersion: z.unknown(),
    encodingVersion: z.unknown(),
    corpusVersion: z.unknown(),
    corpusFingerprint: z.unknown(),
    inputDigest: z.unknown(),
    provider: z.unknown(),
    model: z.unknown(),
    dimensions: z.unknown(),
    builtAt: z.unknown(),
    buildMs: z.unknown(),
    count: z.unknown(),
    rows: z.array(z.object({ clauseId: z.unknown(), vector: z.array(z.unknown()) })),
    stats: z.object({
      entries: z.unknown(),
      batches: z.unknown(),
      embedCalls: z.unknown(),
      elapsedMs: z.unknown()
    }),
    checksum: z.string()
  })
  .strict();

type ChecksumEnvelope = z.infer<typeof checksumEnvelopeSchema>;

/** 用与构建端相同的字段顺序生成规范化内容，供 checksum 优先比对。 */
function canonicalFromEnvelope(envelope: ChecksumEnvelope): string {
  return JSON.stringify({
    formatVersion: envelope.formatVersion,
    encodingVersion: envelope.encodingVersion,
    corpusVersion: envelope.corpusVersion,
    corpusFingerprint: envelope.corpusFingerprint,
    inputDigest: envelope.inputDigest,
    provider: envelope.provider,
    model: envelope.model,
    dimensions: envelope.dimensions,
    builtAt: envelope.builtAt,
    buildMs: envelope.buildMs,
    count: envelope.count,
    rows: envelope.rows.map((row) => ({ clauseId: row.clauseId, vector: row.vector })),
    stats: {
      entries: envelope.stats.entries,
      batches: envelope.stats.batches,
      embedCalls: envelope.stats.embedCalls,
      elapsedMs: envelope.stats.elapsedMs
    }
  });
}

/** 只编码公开条款；受限条款既不送出，也不写入制品。 */
export function publicEntries(index: PolicyIndex): FaqEntry[] {
  return index.entries.filter((entry) => entry.access !== 'restricted');
}

function compareIds(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * 现有语料指纹未覆盖访问级别与有效期，制品另存一份输入摘要。
 * 摘要按条款 ID 排序，覆盖条款身份、实际送编码的脱敏文本、访问级别和生效起止。
 */
export function inputDigestOf(index: PolicyIndex): string {
  const rows = publicEntries(index)
    .map((entry) => ({
      clauseId: entry.id,
      text: redactPolicyText(entryText(entry)),
      access: entry.access ?? 'public',
      effectiveFrom: entry.effectiveFrom ?? null,
      effectiveTo: entry.effectiveTo ?? null
    }))
    .sort((left, right) => compareIds(left.clauseId, right.clauseId));
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

/** 校验和不包含自身；字段顺序固定，键顺序变化不会造成假失配。 */
export function canonicalPayload(payload: PolicyVectorPayload): string {
  return JSON.stringify({
    formatVersion: payload.formatVersion,
    encodingVersion: payload.encodingVersion,
    corpusVersion: payload.corpusVersion,
    corpusFingerprint: payload.corpusFingerprint,
    inputDigest: payload.inputDigest,
    provider: payload.provider,
    model: payload.model,
    dimensions: payload.dimensions,
    builtAt: payload.builtAt,
    buildMs: payload.buildMs,
    count: payload.count,
    rows: payload.rows.map((row) => ({ clauseId: row.clauseId, vector: row.vector })),
    stats: {
      entries: payload.stats.entries,
      batches: payload.stats.batches,
      embedCalls: payload.stats.embedCalls,
      elapsedMs: payload.stats.elapsedMs
    }
  });
}

export function checksumOf(payload: PolicyVectorPayload): string {
  return createHash('sha256').update(canonicalPayload(payload)).digest('hex');
}

function payloadOf(artifact: PolicyVectorArtifact): PolicyVectorPayload {
  const { checksum: _checksum, ...payload } = artifact;
  return payload;
}

/**
 * 构建端与离线校验共用的向量数值校验：分量有限、向量非零，且平方和不能溢出。
 *
 * 余弦检索直接累加分量平方，极端分量会让平方和变成 Infinity，
 * 随后 Infinity / Infinity 得到 NaN。先用最大绝对分量归一化再求和，
 * 使校验本身不溢出；再按 sqrt(Number.MAX_VALUE / 归一化平方和) 判断
 * 真实平方和是否仍在有限范围内，避免构建与校验两端口径漂移。
 */
export function isValidPolicyVector(vector: readonly number[]): boolean {
  if (vector.length === 0) {
    return false;
  }
  let maxAbs = 0;
  for (const value of vector) {
    if (!Number.isFinite(value)) {
      return false;
    }
    const abs = Math.abs(value);
    if (abs > maxAbs) {
      maxAbs = abs;
    }
  }
  if (maxAbs === 0) {
    return false;
  }
  // 归一化后每个比值落在 [-1, 1]，平方和至多为维度数，不会溢出。
  let scaledSumSq = 0;
  for (const value of vector) {
    const ratio = value / maxAbs;
    scaledSumSq += ratio * ratio;
  }
  if (!Number.isFinite(scaledSumSq) || scaledSumSq <= 0) {
    return false;
  }
  // 真实平方和为 scaledSumSq × maxAbs²；超过上限会在余弦里溢出为 Infinity。
  return maxAbs <= Math.sqrt(Number.MAX_VALUE / scaledSumSq);
}

function sameContent(left: PolicyVectorArtifact, right: PolicyVectorArtifact): boolean {
  const key = (artifact: PolicyVectorArtifact) =>
    JSON.stringify({
      formatVersion: artifact.formatVersion,
      encodingVersion: artifact.encodingVersion,
      corpusVersion: artifact.corpusVersion,
      corpusFingerprint: artifact.corpusFingerprint,
      inputDigest: artifact.inputDigest,
      provider: artifact.provider,
      model: artifact.model,
      dimensions: artifact.dimensions,
      count: artifact.count,
      rows: artifact.rows,
      stats: {
        entries: artifact.stats.entries,
        batches: artifact.stats.batches,
        embedCalls: artifact.stats.embedCalls
      }
    });
  return key(left) === key(right);
}

export interface VerifyArtifactOptions {
  /** 已知字节数时可在 JSON 解析前拒绝超限文件。 */
  bytes?: number;
  maxBytes?: number;
  /** 服务端实际模型与维度；离线校验无需密钥即可从环境变量读取。 */
  expected?: { provider?: PolicyVectorArtifact['provider']; model?: string; dimensions?: number };
}

/** 对已解析的制品和当前语料做完整核对，返回全部可诊断原因。 */
export function verifyArtifact(
  raw: unknown,
  index: PolicyIndex,
  options: VerifyArtifactOptions = {}
): VerifyResult {
  const reasons: string[] = [];
  const maxBytes = options.maxBytes ?? POLICY_VECTOR_MAX_BYTES;
  if (options.bytes !== undefined && options.bytes > maxBytes) {
    reasons.push(`文件大小 ${options.bytes} 字节超过上限 ${maxBytes} 字节`);
    return {
      ok: false,
      code: POLICY_VECTOR_ERROR_CODES.artifactTooLarge,
      reasons
    };
  }

  const envelope = checksumEnvelopeSchema.safeParse(raw);
  if (!envelope.success) {
    return {
      ok: false,
      code: POLICY_VECTOR_ERROR_CODES.artifactMalformed,
      reasons: ['制品结构不符合首版契约']
    };
  }
  // 先比对内容摘要：字段值不合法但内容被改动的文件，应报告校验和失配而非结构损坏。
  const expectedChecksum = createHash('sha256')
    .update(canonicalFromEnvelope(envelope.data))
    .digest('hex');
  if (expectedChecksum !== envelope.data.checksum) {
    return {
      ok: false,
      code: POLICY_VECTOR_ERROR_CODES.checksumMismatch,
      reasons: ['checksum 与制品内容不一致']
    };
  }

  const parsed = policyVectorArtifactSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      code: POLICY_VECTOR_ERROR_CODES.artifactMalformed,
      reasons: ['制品结构不符合首版契约']
    };
  }
  const artifact = parsed.data;
  if (index.problems.length > 0) {
    reasons.push('当前语料校验存在问题，不能作为比对基准');
  }
  if (artifact.corpusVersion !== index.version) {
    reasons.push('corpusVersion 与当前语料版本不一致');
  }
  if (artifact.corpusFingerprint !== index.fingerprint) {
    reasons.push('corpusFingerprint 与当前语料指纹不一致');
  }
  if (artifact.inputDigest !== inputDigestOf(index)) {
    reasons.push('inputDigest 与当前公开语料、访问范围或有效期不一致');
  }
  if (options.expected?.provider && artifact.provider !== options.expected.provider) {
    reasons.push('provider 与当前服务端提供方不一致');
  }
  if (options.expected?.model && artifact.model !== options.expected.model) {
    reasons.push('model 与当前服务端模型配置不一致');
  }
  if (options.expected?.dimensions && artifact.dimensions !== options.expected.dimensions) {
    reasons.push('dimensions 与当前服务端向量维度不一致');
  }

  // 条款按 ID 升序恢复，和 inputDigest 的规范化顺序一致，避免同分候选顺序漂移。
  const expectedIds = publicEntries(index)
    .map((entry) => entry.id)
    .sort(compareIds);
  if (artifact.count !== artifact.rows.length || artifact.stats.entries !== artifact.rows.length) {
    reasons.push('count、stats.entries 与实际行数不一致');
  }
  if (
    artifact.rows.length !== expectedIds.length ||
    artifact.rows.some((row, position) => row.clauseId !== expectedIds[position])
  ) {
    reasons.push('条款集合或顺序与当前公开语料不一致');
  }
  if (artifact.rows.some((row) => row.vector.length !== artifact.dimensions)) {
    reasons.push('存在维度与 dimensions 不一致的向量');
  }
  if (artifact.rows.some((row) => !isValidPolicyVector(row.vector))) {
    reasons.push('存在空向量、零向量、非有限分量或平方和溢出的向量');
  }
  const ids = new Set(artifact.rows.map((row) => row.clauseId));
  if (ids.size !== artifact.rows.length) {
    reasons.push('条款 ID 重复');
  }

  const checksum = checksumOf(payloadOf(artifact));
  if (checksum !== artifact.checksum) {
    reasons.push('checksum 与制品内容不一致');
  }

  if (reasons.length === 0) {
    return { ok: true, artifact, reasons: [] };
  }
  const checksumOnly = reasons.length === 1 && reasons[0]!.includes('checksum');
  return {
    ok: false,
    code: checksumOnly
      ? POLICY_VECTOR_ERROR_CODES.checksumMismatch
      : POLICY_VECTOR_ERROR_CODES.artifactMismatch,
    reasons
  };
}

export { sameContent };
