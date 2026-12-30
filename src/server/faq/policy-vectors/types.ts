import { z } from 'zod';

/** 首版制品格式：拼接、脱敏或字段含义变化时提升版本并重建全部向量。 */
export const POLICY_VECTOR_FORMAT_VERSION = 1;
export const POLICY_VECTOR_ENCODING_VERSION = 1;
/** 历史制品与 Milvus 仍使用硅基流动。显式本地制品只允许由本地空间消费。 */
export const POLICY_VECTOR_PROVIDER = 'siliconflow';
/** 与在线配置同用的首版文件大小上限（16 MiB）；超限在解析前拒绝。 */
export const POLICY_VECTOR_MAX_BYTES = 16 * 1024 * 1024;
/** 供应商一批最多送入的条款数；构建期分批便于核对序号和调用数。 */
export const POLICY_VECTOR_DEFAULT_BATCH_SIZE = 16;

/** 对外稳定错误码：不包含原文、向量、凭证或上游响应正文。 */
export const POLICY_VECTOR_ERROR_CODES = {
  invalidArguments: 'policy_vector_invalid_arguments',
  missingApiKey: 'policy_vector_missing_api_key',
  corpusInvalid: 'policy_vector_corpus_invalid',
  noPublicEntries: 'policy_vector_no_public_entries',
  embeddingFailed: 'policy_vector_embedding_failed',
  // 供应商适配器的稳定原因码直接透出，便于维护者区分超时、鉴权与格式异常。
  timeout: 'timeout',
  auth: 'auth',
  quota: 'quota',
  unavailable: 'unavailable',
  invalidResponse: 'invalid_response',
  embeddingDimensionMismatch: 'dimension_mismatch',
  dimensionMismatch: 'policy_vector_dimension_mismatch',
  invalidVector: 'policy_vector_invalid_vector',
  artifactMalformed: 'policy_vector_artifact_malformed',
  artifactMismatch: 'policy_vector_artifact_mismatch',
  checksumMismatch: 'policy_vector_checksum_mismatch',
  fileDigestMismatch: 'policy_vector_file_digest_mismatch',
  artifactTooLarge: 'policy_vector_artifact_too_large',
  outputConflict: 'policy_vector_output_conflict',
  verificationFailed: 'policy_vector_verification_failed',
  backendUnavailable: 'policy_vector_backend_unavailable',
  ioFailed: 'policy_vector_io_failed'
} as const;

export type PolicyVectorErrorCode =
  (typeof POLICY_VECTOR_ERROR_CODES)[keyof typeof POLICY_VECTOR_ERROR_CODES];

/** 构建和校验失败只用稳定码标识原因，详细上下文另行脱敏记录。 */
export class PolicyVectorError extends Error {
  constructor(
    readonly code: PolicyVectorErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'PolicyVectorError';
  }
}

const HEX_256 = /^[a-f0-9]{64}$/u;
const HEX_128 = /^[a-f0-9]{16}$/u;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

export const policyVectorRowSchema = z
  .object({
    clauseId: z.string().min(1),
    vector: z.array(z.number().finite()).min(1)
  })
  .strict();

/** 校验入口先把外部文件解析为 unknown，再按首版契约逐项核对。 */
export const policyVectorArtifactSchema = z
  .object({
    formatVersion: z.literal(POLICY_VECTOR_FORMAT_VERSION),
    encodingVersion: z.literal(POLICY_VECTOR_ENCODING_VERSION),
    corpusVersion: z.string().min(1),
    corpusFingerprint: z.string().regex(HEX_128),
    inputDigest: z.string().regex(HEX_256),
    provider: z.enum([POLICY_VECTOR_PROVIDER, 'local']),
    model: z.string().min(1),
    dimensions: z.number().int().positive(),
    builtAt: z.string().regex(ISO_DATE),
    buildMs: z.number().int().nonnegative(),
    count: z.number().int().nonnegative(),
    rows: z.array(policyVectorRowSchema),
    stats: z
      .object({
        entries: z.number().int().nonnegative(),
        batches: z.number().int().nonnegative(),
        embedCalls: z.number().int().nonnegative(),
        elapsedMs: z.number().int().nonnegative()
      })
      .strict(),
    checksum: z.string().regex(HEX_256)
  })
  .strict();

export type PolicyVectorArtifact = z.infer<typeof policyVectorArtifactSchema>;
export type PolicyVectorRow = z.infer<typeof policyVectorRowSchema>;

/** checksum 覆盖除自身以外的全部内容；规范化顺序固定，避免键顺序影响摘要。 */
export type PolicyVectorPayload = Omit<PolicyVectorArtifact, 'checksum'>;

export interface PolicyVectorStats {
  entries: number;
  batches: number;
  embedCalls: number;
  elapsedMs: number;
}

/** 发布报告不含正文、向量或凭证，只给维护者核对版本、规模与成本。 */
export interface PolicyVectorBuildReport {
  code: 'published' | 'reused';
  formatVersion: number;
  encodingVersion: number;
  corpusVersion: string;
  corpusFingerprint: string;
  inputDigest: string;
  provider: string;
  model: string;
  dimensions: number;
  count: number;
  batches: number;
  embedCalls: number;
  buildMs: number;
  elapsedMs: number;
  bytes: number;
  output: string;
}

export type VerifyResult =
  | { ok: true; artifact: PolicyVectorArtifact; reasons: [] }
  | { ok: false; code: PolicyVectorErrorCode; reasons: string[] };
