import { createHash } from 'node:crypto';
import type { FaqEntry, PolicyIndex } from '../corpus/build.js';
import { redactPolicyText } from '../../guardrails/redact.js';
import { entryText, type VectorIndex } from '../vector.js';
import { publicEntries } from './artifact.js';
import { verifyPolicyVectorFile, type VerifyPolicyVectorFileOptions } from './verify.js';
import {
  POLICY_VECTOR_ERROR_CODES,
  type PolicyVectorArtifact,
  type PolicyVectorErrorCode
} from './types.js';

/**
 * 实例级只读文档向量索引及其语料身份。
 *
 * 启动时校验通过后构建一次，跨请求共享且运行期不可变；只提供文档向量，
 * 不授予访问权、不携带可替代原文的答案副本。
 */
export interface ReadyPolicyVectorIndex {
  readonly index: VectorIndex;
  /** 制品绑定的语料版本，供请求期核对本轮语料是否同一版。 */
  readonly corpusVersion: string;
  /** 全量语料（含受限条款）的脱敏签名，拒绝把全库向量借给注入语料或不同权限集合。 */
  readonly corpusSignature: string;
  readonly model: string;
  readonly dimensions: number;
}

/**
 * 预计算索引的启动加载结果：
 * - `unset` 未配置路径，沿用逐次在线构建（A 组与显式回滚）；
 * - `ready` 已校验，可按只读方式复用；
 * - `unavailable` 已启用但文件缺失、损坏或失配，禁止在线重建与查询编码。
 */
export type PolicyVectorIndexLoad =
  | { readonly status: 'unset' }
  | { readonly status: 'ready'; readonly value: ReadyPolicyVectorIndex }
  | { readonly status: 'unavailable'; readonly code: PolicyVectorErrorCode; readonly reason: string };

/** 稳定降级原因只含错误码，不回显文件路径、语料正文或上游响应。 */
function unavailable(code: PolicyVectorErrorCode): PolicyVectorIndexLoad {
  return { status: 'unavailable', code, reason: `policy_vector_index_unavailable:${code}` };
}

/**
 * 语料全文签名：覆盖全部条款（含受限）的脱敏编码文本、访问级别与有效期，按 ID 排序。
 *
 * 与 `inputDigest` 的公开口径不同，这里刻意纳入受限条款，确保不同权限集合
 * 或注入的测试子集无法借用实例级全库向量。
 */
export function corpusSignatureOf(entries: readonly FaqEntry[]): string {
  const rows = entries
    .map((entry) => ({
      id: entry.id,
      text: redactPolicyText(entryText(entry)),
      access: entry.access ?? 'public',
      effectiveFrom: entry.effectiveFrom ?? null,
      effectiveTo: entry.effectiveTo ?? null
    }))
    .sort((left, right) => {
      if (left.id < right.id) return -1;
      return left.id > right.id ? 1 : 0;
    });
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

/**
 * 从已校验制品恢复运行时只读索引。
 *
 * 行按条款 ID 升序落盘，这里按当前运行时语料顺序重新关联，避免同分候选顺序漂移；
 * 制品本就只含公开条款，受限条款不会因此获得向量。
 */
export function readyPolicyVectorIndex(
  artifact: PolicyVectorArtifact,
  index: PolicyIndex
): ReadyPolicyVectorIndex {
  const vectorsById = new Map(artifact.rows.map((row) => [row.clauseId, row.vector]));
  const entries = publicEntries(index).filter((entry) => vectorsById.has(entry.id));
  const vectors = entries.map((entry) => vectorsById.get(entry.id)!);
  return {
    index: {
      version: artifact.corpusVersion,
      model: artifact.model,
      dimensions: artifact.dimensions,
      entries,
      vectors
    },
    corpusVersion: artifact.corpusVersion,
    corpusSignature: corpusSignatureOf(index.entries),
    model: artifact.model,
    dimensions: artifact.dimensions
  };
}

export interface LoadRuntimePolicyVectorIndexOptions {
  /** 部署者显式选择的本地只读路径；未设置或空串表示不启用。 */
  path: string | undefined;
  /** 当前公开语料索引；校验只比对元数据，不把语料原文写入索引。 */
  index: PolicyIndex;
  /** 服务端实际编码配置；不匹配即视作不可用，禁止按长度混用向量。 */
  expected?: VerifyPolicyVectorFileOptions['expected'];
  /** 来自独立发布记录；严格入口必填。 */
  expectedSha256?: string;
}

/**
 * 启动时一次性读取、校验并恢复只读索引。
 *
 * 只读本地文件与当前语料，不发任何网络请求、不在访客请求内重建；
 * 任何失败都返回带稳定原因码的 `unavailable`，由问答层按既有 BM25 路线降级。
 */
export function loadRuntimePolicyVectorIndex(
  options: LoadRuntimePolicyVectorIndexOptions
): PolicyVectorIndexLoad {
  if (!options.path) {
    return { status: 'unset' };
  }
  const result = verifyPolicyVectorFile(options.path, options.index, {
    expected: options.expected,
    expectedSha256: options.expectedSha256
  });
  if (!result.ok) {
    return unavailable(result.code);
  }
  return { status: 'ready', value: readyPolicyVectorIndex(result.artifact, options.index) };
}

/**
 * 显式选择 Milvus 但尚无已核验物理绑定时使用的结果。
 *
 * 请求按既有规则整批走 BM25，不编码查询、不加载 SDK、不误报远端就绪；
 * 实际只读绑定、周期复核、降级与恢复由 `online.ts` 的在线运行时接管。
 */
export function milvusUnverifiedPolicyVectorIndex(): PolicyVectorIndexLoad {
  return {
    status: 'unavailable',
    code: POLICY_VECTOR_ERROR_CODES.backendUnavailable,
    reason: 'policy_vector_backend_unavailable:milvus_binding_unverified'
  };
}
