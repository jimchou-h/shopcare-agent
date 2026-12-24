import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ChatResponse } from '../../shared/chat.js';
import { faqSourceSchema } from '../../shared/faq.js';
import { ANSWER_PROMPT_FINGERPRINT, DEFAULT_MODEL } from '../deepseek/client.js';
import { type FaqEntry } from '../faq/corpus.js';
import { normalizeDirectQuestion } from '../faq/direct-answers.js';
import { POLICY_RERANK_POOL } from '../faq/hybrid.js';
import { isSafeOutboundFields, isSafeOutboundText } from '../guardrails/output-protection.js';
import { redactPolicyText } from '../guardrails/redact.js';
import { containsOrderToken, isExplicitOrderRequest } from '../orders/query.js';
import {
  classifyHandoffByRule,
  hasExplicitBusinessRequest,
  hasSelectedAddressInstruction,
  isAuditedDirectAnswer,
  isAuditedExchangeInstruction,
  type FlowState
} from './handoff.js';

/**
 * 公开政策单问的答案缓存。
 *
 * 缓存只复用已经通过 C 出站校验的 `answered/generated` 答复；问句、键和值都不进入
 * 轨迹。是否启用由服务端配置决定，浏览器提交的字段无法改变这里的任何分支。
 */

/** 服务端缓存配置；`enabled` 要求显式提供 `REDIS_URL`。 */
export interface AnswerCacheConfig {
  enabled: boolean;
  /** 连接地址由装配层持有；缓存逻辑不读取它，测试替身可为空。 */
  url?: string;
  /** 条目存活时间，毫秒；默认 10 分钟。 */
  ttlMs: number;
  /** 单次读写的等待预算，毫秒；超时按未命中或写入失败处理。 */
  timeoutMs: number;
  /** 应用环境命名空间，区分不同部署实例。 */
  namespace: string;
}

/** 缓存存储接口；生产用单一 Redis 连接，测试用内存替身。 */
export interface AnswerCacheStore {
  get: (key: string) => Promise<string | undefined>;
  set: (key: string, value: string, ttlMs: number) => Promise<void>;
  /**
   * 连接是否就绪；缺省视为就绪。
   * 未连接与真正未命中是两回事，追踪必须能区分，避免把缓存故障算进正常未命中。
   */
  isReady?: () => boolean;
}

/** 回答版本指纹的输入：提示词、模型、检索策略、回答链路与缓存结构都纳入。 */
export interface AnswerFingerprintInput {
  strategy?: string;
  answerChain?: string;
  rerankEnabled?: boolean;
  embeddingModel?: string;
  rerankModel?: string;
  /** 发布版本来自部署配置；未配置时为空，不读取进程外的状态。 */
  serviceVersion?: string;
}

/** 出口保护升级后刷新指纹，不符合当前保护条件的旧条目按新键自然失效。 */
const CACHE_SCHEMA_VERSION = 'answer-cache-v2';

/**
 * 计算回答版本指纹。配置或发布版本变化后指纹随之变化，旧条目按新键自然失效。
 */
export function answerFingerprint(input: AnswerFingerprintInput): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        schema: CACHE_SCHEMA_VERSION,
        prompt: ANSWER_PROMPT_FINGERPRINT,
        model: DEFAULT_MODEL,
        strategy: input.strategy ?? 'rule',
        answerChain: input.answerChain ?? 'legacy',
        rerankEnabled: input.rerankEnabled ?? false,
        // 即使未配置发布版本，调整精排池后也不能复用旧证据生成的答复。
        rerankPool: input.answerChain === 'simplified' &&
          (input.strategy === 'rrf-rerank' || (input.strategy === 'rrf' && input.rerankEnabled))
          ? POLICY_RERANK_POOL : undefined,
        embeddingModel: input.embeddingModel ?? '',
        rerankModel: input.rerankModel ?? '',
        serviceVersion: input.serviceVersion ?? ''
      })
    )
    .digest('hex')
    .slice(0, 16);
}

/** 缓存载荷：只保存答复正文、出处与版本，问句只以摘要形式出现在键里。 */
const cachedPayloadSchema = z.object({
  schema: z.literal(1),
  answer: z.string().min(1),
  source: faqSourceSchema,
  sources: z.array(faqSourceSchema).min(2).optional(),
  corpusVersion: z.string().min(1),
  fingerprint: z.string().min(1),
  expiresAt: z.number().int().positive()
});

export type CachedPayload = z.infer<typeof cachedPayloadSchema>;

/** 需要逐条复核的日期表达；阿拉伯数字与中文数字同口径，避免 Policy 问法跨版本误用。 */
const DATE_DEPENDENT =
  /\d{4}[-年/]\d{1,2}|\d{1,2}月\d{1,2}日|\d+\s*[天日周](?:内|后)?|[一二三四五六七八九十〇零两]{1,4}年|[一二三四五六七八九十〇零两]{1,3}月|[一二三四五六七八九十〇零两]{1,3}\s*[天日周](?:内|后)?/u;
/**
 * 强回指依赖会话上下文，出现在句中也要排除：「退货政策和之前说的有什么区别？」。
 * 「这个/那个/它」在句中常是普通指示词（「换货运费这个谁承担？」），只在句首才排除，
 * 避免一揽子误伤正常政策单问。
 */
const STRONG_DEICTIC = /(?:刚才|上面|前面|之前|前述|先前)/u;
const WEAK_DEICTIC_START = /^(?:这个|那个|它|这|那)/u;
/**
 * 独立的个人信息检测，不依赖脱敏是否改动文本。
 * redactPii 的手机号规则对 `+86` 前缀、紧贴字母的前缀与分隔格式不生效，不能拿它当门禁。
 */
const PERSONAL_INFO = /(?:\+86[- ]?)?1[3-9]\d{9}(?!\d)|(?<![0-9])[0-9]{17}[0-9Xx](?![0-9Xx])|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/u;

/** 独立公开政策单问的判定上下文；正向确认加排除信号共同决定能否进入公共缓存。 */
export interface CacheEligibilityContext {
  flowState: FlowState;
  pendingOrderQuery: boolean;
  directAnswerEnabled: boolean;
  now: Date;
  /** 当前语料的登记问法；只有明确登记为公开问法的问句才进入缓存。 */
  corpus: readonly FaqEntry[];
}

/**
 * 语料登记的公开问法集合。
 *
 * 这是可独立核验的正向信号：个案描述、改写句、复合诉求都没有对应登记项，
 * 不能仅凭「排除了已知业务信号」就当作独立公开政策单问。
 */
export function publicPolicyQuestions(corpus: readonly FaqEntry[]): ReadonlySet<string> {
  const registered = new Set<string>();
  for (const entry of corpus) {
    for (const question of entry.questions) {
      registered.add(normalizeDirectQuestion(question));
    }
  }
  return registered;
}

/**
 * 已登记的完整公开政策问法：可独立成立，不依赖上一轮咨询对象。
 *
 * 与 `isCacheEligible` 共用同一套正向登记与排除信号，但不看当前办理状态与直答配置。
 * 咨询焦点只在「本轮不是独立问法」时参与分类提示：能确认独立的问句忽略旧焦点，
 * 仍按直答、缓存、路由审核的原有顺序处理。
 */
export function isStandalonePublicQuestion(
  question: string,
  corpus: readonly FaqEntry[]
): boolean {
  const trimmed = question.trim();
  if (!trimmed) {
    return false;
  }
  // 正向确认：只有语料明确登记为公开问法的完整问句才算独立成立。
  if (!publicPolicyQuestions(corpus).has(normalizeDirectQuestion(trimmed))) {
    return false;
  }
  if (
    DATE_DEPENDENT.test(trimmed) ||
    STRONG_DEICTIC.test(trimmed) ||
    WEAK_DEICTIC_START.test(trimmed)
  ) {
    return false;
  }
  if (classifyHandoffByRule(trimmed) !== 'no_signal' || isExplicitOrderRequest(trimmed) || containsOrderToken(trimmed)) {
    return false;
  }
  if (
    isAuditedExchangeInstruction(trimmed) ||
    hasSelectedAddressInstruction(trimmed) ||
    hasExplicitBusinessRequest(trimmed)
  ) {
    return false;
  }
  return (
    // 去掉空隙后复核分隔格式的手机号（+86 138 1234 5678 之类）。
    !PERSONAL_INFO.test(trimmed) &&
    !PERSONAL_INFO.test(trimmed.replace(/[\s-]/gu, '')) &&
    redactPolicyText(trimmed) === trimmed
  );
}

/**
 * 判断本轮能否读写公共缓存。
 *
 * 先确认是独立公开政策单问，再做排除：查单、办理、转人工与已有直答的问句一律绕过。
 * 个案描述、依赖上下文的追问即使语义相近也不登记，不会进入公共缓存；
 * 正则只用于格式明确的日期与指代，不参与政策证据的取舍。
 */
export function isCacheEligible(question: string, context: CacheEligibilityContext): boolean {
  if (context.flowState !== 'none' || context.pendingOrderQuery) {
    return false;
  }
  if (!isStandalonePublicQuestion(question, context.corpus)) {
    return false;
  }
  return !(context.directAnswerEnabled && isAuditedDirectAnswer(question.trim()));
}

/** 键由环境命名空间与摘要组成；摘要覆盖完整问法、语料与回答版本。 */
export function cacheKey(
  question: string,
  config: AnswerCacheConfig,
  corpusVersion: string,
  fingerprint: string
): string {
  const digest = createHash('sha256')
    .update(
      JSON.stringify({
        question: question.trim(),
        corpusVersion,
        fingerprint
      })
    )
    .digest('hex');
  return `shopcare:answer:${config.namespace}:${digest}`;
}

/** 带预算的等待结果；超时单独标记，便于追踪区分「未命中」与「缓存故障」。 */
interface BudgetResult<T> {
  value: T;
  timedOut: boolean;
}

/** 到点后收敛为兜底值并清掉计时器，避免请求后残留定时器。 */
async function withBudget<T>(work: Promise<T>, budgetMs: number, fallback: T): Promise<BudgetResult<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      work.then((result) => ({ value: result, timedOut: false })),
      new Promise<BudgetResult<T>>((resolve) => {
        timer = setTimeout(() => resolve({ value: fallback, timedOut: true }), budgetMs);
      })
    ]);
    return value;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/** 读取结果区分未命中与故障，让追踪能按原因统计而不暴露载荷。 */
export type CacheReadResult =
  | { status: 'hit'; payload: CachedPayload }
  | { status: 'miss' | 'invalid' | 'error'; reason: string };

/**
 * 读取缓存：超时、反序列化和版本复核失败都按未命中处理。
 * `get` 的原始异常在这里收敛，不把 Redis 地址或问句写进日志。
 */
export async function readCachedAnswer(
  question: string,
  store: AnswerCacheStore,
  config: AnswerCacheConfig,
  corpusVersion: string,
  fingerprint: string,
  corpus: readonly FaqEntry[],
  now: Date,
  protectedSegments: readonly string[] = []
): Promise<CacheReadResult> {
  // 未连接单独记故障，不能用 undefined 冒充未命中。
  if (store.isReady && !store.isReady()) {
    return { status: 'error', reason: 'cache_unavailable' };
  }
  const key = cacheKey(question, config, corpusVersion, fingerprint);
  let result: BudgetResult<string | undefined>;
  try {
    result = await withBudget(store.get(key), config.timeoutMs, undefined);
  } catch {
    return { status: 'error', reason: 'cache_read_failed' };
  }
  if (result.timedOut) {
    return { status: 'error', reason: 'cache_read_timeout' };
  }
  if (result.value === undefined) {
    return { status: 'miss', reason: 'cache_miss' };
  }
  const raw = result.value;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'invalid', reason: 'cache_invalid_payload' };
  }
  const payload = cachedPayloadSchema.safeParse(parsed);
  if (!payload.success) {
    return { status: 'invalid', reason: 'cache_invalid_payload' };
  }
  const value = payload.data;
  if (value.corpusVersion !== corpusVersion || value.fingerprint !== fingerprint) {
    return { status: 'invalid', reason: 'cache_stale' };
  }
  if (value.expiresAt <= now.getTime()) {
    return { status: 'invalid', reason: 'cache_expired' };
  }
  const sources = value.sources ?? [value.source];
  if (sources[0]?.id !== value.source.id || new Set(sources.map(({ id }) => id)).size !== sources.length ||
    redactPolicyText(value.answer) !== value.answer ||
    !isSafeOutboundText(value.answer, protectedSegments) ||
    !isSafeOutboundFields(
      [value.source.id, value.source.title, value.source.excerpt, value.source.version],
      protectedSegments
    )) {
    return { status: 'invalid', reason: 'cache_content_changed' };
  }
  for (const source of [value.source, ...(value.sources ?? [])]) {
    if (!isSafeOutboundFields(
      [source.id, source.title, source.excerpt, source.version],
      protectedSegments
    )) {
      return { status: 'invalid', reason: 'cache_content_changed' };
    }
    const clause = corpus.find((entry) => entry.id === source.id);
    if (!clause || clause.access === 'restricted') return { status: 'invalid', reason: 'cache_clause_unavailable' };
    if (clause.effectiveTo && value.expiresAt > Date.parse(`${clause.effectiveTo}T23:59:59Z`)) {
      return { status: 'invalid', reason: 'cache_clause_expired' };
    }
    if (clause.title !== source.title || clause.excerpt !== source.excerpt || source.version !== corpusVersion) {
      return { status: 'invalid', reason: 'cache_content_changed' };
    }
  }
  return { status: 'hit', payload: value };
}

/** 把缓存载荷还原成现有响应结构；出处必须指向当前语料。 */
export function cachedResponse(payload: CachedPayload): ChatResponse {
  return {
    status: 'answered',
    answer: payload.answer,
    source: payload.source,
    ...(payload.sources ? { sources: payload.sources } : {}),
    mode: 'generated'
  };
}

/** 写入结果用于追踪；写失败不影响已经生成的答复。 */
export interface CacheWriteResult { status: 'stored' | 'skipped' | 'error'; reason: string }

/**
 * 只写入通过出站校验的 `answered/generated` 答复。
 *
 * 写入前按当前条款复核公开权限与有效期；条款更早失效时缩短 TTL。写入超时或
 * 失败不抛出，调用方仍返回本轮答复。
 */
export async function writeCachedAnswer(
  question: string,
  response: ChatResponse,
  store: AnswerCacheStore,
  config: AnswerCacheConfig,
  corpusVersion: string,
  fingerprint: string,
  corpus: readonly FaqEntry[],
  now: Date,
  protectedSegments: readonly string[] = []
): Promise<CacheWriteResult> {
  if (response.status !== 'answered' || response.mode !== 'generated') {
    return { status: 'skipped', reason: 'cache_not_generated' };
  }
  if (redactPolicyText(response.answer) !== response.answer ||
      !isSafeOutboundText(response.answer, protectedSegments)) {
    return { status: 'skipped', reason: 'cache_content_changed' };
  }
  for (const source of [response.source, ...(response.sources ?? [])]) {
    if (!isSafeOutboundFields(
      [source.id, source.title, source.excerpt, source.version],
      protectedSegments
    )) {
      return { status: 'skipped', reason: 'cache_content_changed' };
    }
  }
  let { ttlMs } = config;
  const day = now.toISOString().slice(0, 10);
  for (const source of response.sources ?? [response.source]) {
    const clause = corpus.find((entry) => entry.id === source.id);
    if (!clause || clause.access === 'restricted') return { status: 'skipped', reason: 'cache_clause_unavailable' };
    if (clause.effectiveFrom && day < clause.effectiveFrom) return { status: 'skipped', reason: 'cache_clause_inapplicable' };
    if (clause.effectiveTo && day > clause.effectiveTo) return { status: 'skipped', reason: 'cache_clause_expired' };
    // 任一份出处较早到期，都应缩短整条答复的缓存有效期。
    if (clause.effectiveTo) {
      const clauseEnd = Date.parse(`${clause.effectiveTo}T23:59:59Z`);
      if (Number.isFinite(clauseEnd)) ttlMs = Math.min(ttlMs, Math.max(1, clauseEnd - now.getTime()));
    }
  }
  const payload: CachedPayload = {
    schema: 1,
    answer: response.answer,
    source: response.source,
    ...(response.sources ? { sources: response.sources } : {}),
    corpusVersion,
    fingerprint,
    expiresAt: now.getTime() + ttlMs
  };
  const key = cacheKey(question, config, corpusVersion, fingerprint);
  try {
    const wrote = await withBudget(
      store.set(key, JSON.stringify(payload), ttlMs).then(() => true),
      config.timeoutMs,
      false
    );
    if (wrote.value && !wrote.timedOut) {
      return { status: 'stored', reason: 'cache_stored' };
    }
    return {
      status: 'error',
      // 超时后底层 SET 可能最终成功；这里只记实际等待预算内的结果，不谎报成功。
      reason: wrote.timedOut ? 'cache_write_timeout' : 'cache_write_failed'
    };
  } catch {
    return { status: 'error', reason: 'cache_write_failed' };
  }
}
