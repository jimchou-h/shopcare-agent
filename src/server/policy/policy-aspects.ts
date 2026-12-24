import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { FAQ_CORPUS, FAQ_CORPUS_VERSION, type FaqEntry } from '../faq/corpus.js';

/**
 * 退货/换货政策维度的版本化元数据。
 *
 * 映射只声明「主题 × 检索维度 → 已登记条款 ID」，不复制条款正文、同义词或答案；
 * 它是外部 JSON 输入，构建期严格校验，运行期不可用时只跳过改写而不抛给业务。
 * 维度对应关系只能来自本表，禁止从标题删词、相似度或回答正文推导。
 */

export const POLICY_ASPECT_TOPICS = ['return', 'exchange'] as const;
export const POLICY_ASPECTS = ['shipping_fee', 'application_window', 'item_condition'] as const;
export type PolicyAspectTopic = (typeof POLICY_ASPECT_TOPICS)[number];
export type PolicyAspect = (typeof POLICY_ASPECTS)[number];

/** 相对仓库根目录的默认映射路径。 */
export const POLICY_ASPECT_FILE_PATH = 'content/policies/policy-aspects.v1.json';

/** 稳定错误码：定位损坏映射或版本不符，不把自由文本传进业务响应。 */
export const POLICY_ASPECT_ERROR_CODES = {
  FILE_MISSING: 'POLICY_ASPECTS_FILE_MISSING',
  JSON_INVALID: 'POLICY_ASPECTS_JSON_INVALID',
  SCHEMA_INVALID: 'POLICY_ASPECTS_SCHEMA_INVALID',
  VERSION_MISMATCH: 'POLICY_ASPECTS_VERSION_MISMATCH',
  CORPUS_VERSION_MISMATCH: 'POLICY_ASPECTS_CORPUS_VERSION_MISMATCH',
  FINGERPRINT_MISMATCH: 'POLICY_ASPECTS_FINGERPRINT_MISMATCH',
  DANGLING_CLAUSE: 'POLICY_ASPECTS_DANGLING_CLAUSE',
  TOPIC_MISMATCH: 'POLICY_ASPECTS_TOPIC_MISMATCH',
  DUPLICATE_CLAUSE: 'POLICY_ASPECTS_DUPLICATE_CLAUSE',
  DUPLICATE_PAIR: 'POLICY_ASPECTS_DUPLICATE_PAIR',
  UNAVAILABLE: 'POLICY_ASPECTS_UNAVAILABLE'
} as const;

export type PolicyAspectErrorCode =
  (typeof POLICY_ASPECT_ERROR_CODES)[keyof typeof POLICY_ASPECT_ERROR_CODES];

/** 维度主题对应语料中的中文主题，核对条款确实属于声明的退货/换货主题。 */
const CORPUS_TOPIC_OF: Record<PolicyAspectTopic, string> = {
  return: '退货',
  exchange: '换货'
};

const uniqueStrings = z.array(z.string().min(1)).min(1).refine(
  (values) => new Set(values).size === values.length,
  { message: '枚举存在重复项' }
);

export const policyAspectEntrySchema = z
  .object({
    topic: z.enum(POLICY_ASPECT_TOPICS),
    aspect: z.enum(POLICY_ASPECTS),
    clauseId: z.string().regex(/^faq-[a-z0-9-]+$/u, '条款 ID 格式不合法')
  })
  .strict();

export const policyAspectsPayloadSchema = z
  .object({
    schemaVersion: z.literal(1),
    version: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/u, '映射版本格式不合法'),
    corpusVersion: z.string().min(1),
    topics: uniqueStrings,
    aspects: uniqueStrings,
    entries: z.array(policyAspectEntrySchema).min(1)
  })
  .strict();

export const policyAspectsFileSchema = policyAspectsPayloadSchema
  .extend({ fingerprint: z.string().regex(/^[0-9a-f]{16}$/u, '映射指纹格式不合法') })
  .strict();

export type PolicyAspectEntry = z.infer<typeof policyAspectEntrySchema>;
export type PolicyAspectsFile = z.infer<typeof policyAspectsFileSchema>;

export interface PolicyAspectsMap {
  readonly version: string;
  readonly corpusVersion: string;
  readonly fingerprint: string;
  /** 组合身份写入页级焦点；版本或内容任一变化都会使旧维度失效。 */
  readonly identity: string;
  readonly entries: readonly PolicyAspectEntry[];
  lookupByClause: (clauseId: string) => PolicyAspectEntry | undefined;
  lookupByTopicAspect: (
    topic: PolicyAspectTopic,
    aspect: PolicyAspect
  ) => PolicyAspectEntry | undefined;
}

export interface PolicyAspectsValidationOptions {
  /** 已登记条款集合；缺省为当前公开政策语料。 */
  knownEntries?: readonly FaqEntry[];
  /** 期望的语料版本；缺省为 FAQ_CORPUS_VERSION。 */
  corpusVersion?: string;
  /** 期望的映射版本；用于构建期或测试核对换版。 */
  expectedVersion?: string;
}

export interface PolicyAspectsLoadOptions extends PolicyAspectsValidationOptions {
  /** 可选自定义路径；缺省读取仓库 content/policies/policy-aspects.v1.json。 */
  path?: string;
}

export type PolicyAspectsLoadResult =
  | { ok: true; map: PolicyAspectsMap }
  | { ok: false; code: PolicyAspectErrorCode; recordPath: string; message: string };

/** 带稳定错误码与记录定位的映射校验失败。 */
export class PolicyAspectsError extends Error {
  readonly code: PolicyAspectErrorCode;
  readonly recordPath: string;

  constructor(code: PolicyAspectErrorCode, recordPath: string, message: string) {
    super(`${code}@${recordPath}: ${message}`);
    this.name = 'PolicyAspectsError';
    this.code = code;
    this.recordPath = recordPath;
  }
}

/** 稳定序列化：键按字典序排列，映射内容顺序调整不产生指纹漂移。 */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, inner]) => `${JSON.stringify(key)}:${stableStringify(inner)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

/** 由映射内容计算 16 位十六进制内容指纹；不包含指纹字段本身。 */
export function computePolicyAspectsFingerprint(
  content: z.infer<typeof policyAspectsPayloadSchema>
): string {
  const keyOf = (entry: PolicyAspectEntry): string =>
    `${entry.topic}|${entry.aspect}|${entry.clauseId}`;
  const canonical = {
    ...content,
    topics: [...content.topics].sort(),
    aspects: [...content.aspects].sort(),
    entries: [...content.entries].sort((left, right) => keyOf(left).localeCompare(keyOf(right)))
  };
  return createHash('sha256').update(stableStringify(canonical)).digest('hex').slice(0, 16);
}

function issuePath(issue: { path: readonly PropertyKey[] }): string {
  return issue.path.length > 0 ? issue.path.map(String).join('.') : '(root)';
}

/**
 * 从 unknown 解析并校验映射；冲突、非法枚举、悬空 ID 或版本不符抛稳定错误码并定位记录。
 *
 * 每条记录依次核对：条款存在、主题一致、条款唯一、主题与维度组合唯一。
 * 未登记在映射中的条款合法，不影响其它维度；调用方据此跳过改写。
 */
export function parsePolicyAspects(
  raw: unknown,
  options: PolicyAspectsValidationOptions = {}
): PolicyAspectsMap {
  const parsed = policyAspectsFileSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new PolicyAspectsError(
      POLICY_ASPECT_ERROR_CODES.SCHEMA_INVALID,
      first ? issuePath(first) : '(root)',
      first?.message ?? '映射格式不合法'
    );
  }
  const file = parsed.data;
  const corpusVersion = options.corpusVersion ?? FAQ_CORPUS_VERSION;
  const knownEntries = options.knownEntries ?? FAQ_CORPUS;

  if (options.expectedVersion && file.version !== options.expectedVersion) {
    throw new PolicyAspectsError(
      POLICY_ASPECT_ERROR_CODES.VERSION_MISMATCH,
      'version',
      `映射版本 ${file.version} 与期望 ${options.expectedVersion} 不一致`
    );
  }
  if (file.corpusVersion !== corpusVersion) {
    throw new PolicyAspectsError(
      POLICY_ASPECT_ERROR_CODES.CORPUS_VERSION_MISMATCH,
      'corpusVersion',
      `映射语料版本 ${file.corpusVersion} 与当前 ${corpusVersion} 不一致`
    );
  }
  // 指纹只覆盖映射内容本身，排除声明的 fingerprint 字段以免自指。
  const { fingerprint: _declaredFingerprint, ...payload } = file;
  const computed = computePolicyAspectsFingerprint(payload);
  if (file.fingerprint !== computed) {
    throw new PolicyAspectsError(
      POLICY_ASPECT_ERROR_CODES.FINGERPRINT_MISMATCH,
      'fingerprint',
      `映射指纹 ${file.fingerprint} 与内容指纹 ${computed} 不一致`
    );
  }
  if (file.topics.some((topic) => !(POLICY_ASPECT_TOPICS as readonly string[]).includes(topic))) {
    throw new PolicyAspectsError(
      POLICY_ASPECT_ERROR_CODES.SCHEMA_INVALID,
      'topics',
      '主题枚举不合法'
    );
  }
  if (file.aspects.some((aspect) => !(POLICY_ASPECTS as readonly string[]).includes(aspect))) {
    throw new PolicyAspectsError(
      POLICY_ASPECT_ERROR_CODES.SCHEMA_INVALID,
      'aspects',
      '维度枚举不合法'
    );
  }

  const knownById = new Map(knownEntries.map((entry) => [entry.id, entry]));
  const byClause = new Map<string, PolicyAspectEntry>();
  const byPair = new Map<string, PolicyAspectEntry>();

  for (const [index, entry] of file.entries.entries()) {
    const recordPath = `entries[${index}]`;
    const known = knownById.get(entry.clauseId);
    if (!known) {
      throw new PolicyAspectsError(
        POLICY_ASPECT_ERROR_CODES.DANGLING_CLAUSE,
        recordPath,
        `${entry.clauseId}: 引用未登记条款`
      );
    }
    if (known.topic !== CORPUS_TOPIC_OF[entry.topic as PolicyAspectTopic]) {
      throw new PolicyAspectsError(
        POLICY_ASPECT_ERROR_CODES.TOPIC_MISMATCH,
        recordPath,
        `${entry.clauseId}: 主题 ${entry.topic} 与语料主题 ${known.topic} 不一致`
      );
    }
    if (byClause.has(entry.clauseId)) {
      throw new PolicyAspectsError(
        POLICY_ASPECT_ERROR_CODES.DUPLICATE_CLAUSE,
        recordPath,
        `${entry.clauseId}: 同一条款对应多个维度`
      );
    }
    const pair = `${entry.topic}|${entry.aspect}`;
    if (byPair.has(pair)) {
      throw new PolicyAspectsError(
        POLICY_ASPECT_ERROR_CODES.DUPLICATE_PAIR,
        recordPath,
        `${pair}: 同一主题与维度存在多个目标`
      );
    }
    byClause.set(entry.clauseId, entry);
    byPair.set(pair, entry);
  }

  return {
    version: file.version,
    corpusVersion: file.corpusVersion,
    fingerprint: file.fingerprint,
    identity: `${file.version}@${file.fingerprint}`,
    entries: file.entries,
    lookupByClause: (clauseId) => byClause.get(clauseId),
    lookupByTopicAspect: (topic, aspect) => byPair.get(`${topic}|${aspect}`)
  };
}

/**
 * 读取并校验映射文件；任何失败都返回稳定错误码而不抛给业务。
 *
 * 运行期映射损坏或缺失时，业务按原问继续，不从此猜测条款关系。
 */
export function loadPolicyAspects(options: PolicyAspectsLoadOptions = {}): PolicyAspectsLoadResult {
  const path = resolve(process.cwd(), options.path ?? POLICY_ASPECT_FILE_PATH);
  let raw: unknown;
  try {
    if (!existsSync(path)) {
      return {
        ok: false,
        code: POLICY_ASPECT_ERROR_CODES.FILE_MISSING,
        recordPath: options.path ?? POLICY_ASPECT_FILE_PATH,
        message: '政策维度映射文件不存在'
      };
    }
    raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch {
    return {
      ok: false,
      code: POLICY_ASPECT_ERROR_CODES.JSON_INVALID,
      recordPath: options.path ?? POLICY_ASPECT_FILE_PATH,
      message: '政策维度映射不是合法 JSON'
    };
  }
  try {
    return { ok: true, map: parsePolicyAspects(raw, options) };
  } catch (error) {
    if (error instanceof PolicyAspectsError) {
      return { ok: false, code: error.code, recordPath: error.recordPath, message: error.message };
    }
    return {
      ok: false,
      code: POLICY_ASPECT_ERROR_CODES.UNAVAILABLE,
      recordPath: options.path ?? POLICY_ASPECT_FILE_PATH,
      message: '政策维度映射加载失败'
    };
  }
}

let cachedAspects: PolicyAspectsMap | undefined;
let cacheChecked = false;

/** 运行期读取当前映射；不可用时返回 undefined，不阻断问答。 */
export function currentPolicyAspects(): PolicyAspectsMap | undefined {
  if (!cacheChecked) {
    cacheChecked = true;
    const result = loadPolicyAspects();
    if (result.ok) cachedAspects = result.map;
  }
  return cachedAspects;
}
