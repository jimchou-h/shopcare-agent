import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ChatResponse } from '../../shared/chat.js';
import { faqSourceSchema } from '../../shared/faq.js';
import { ANSWER_PROMPT_FINGERPRINT, DEFAULT_MODEL } from '../deepseek/client.js';
import { type FaqEntry } from '../faq/corpus.js';
import { redactAddressInfo, redactPii } from '../guardrails/redact.js';
import { isExplicitOrderRequest } from '../orders/query.js';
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
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string, ttlMs: number): Promise<void>;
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

const CACHE_SCHEMA_VERSION = 'answer-cache-v1';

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
  corpusVersion: z.string().min(1),
  fingerprint: z.string().min(1),
  expiresAt: z.number().int().positive()
});

export type CachedPayload = z.infer<typeof cachedPayloadSchema>;

/** 需要逐条复核的日期表达；带明确日期的问题不走缓存，避免跨版本政策误用。 */
const DATE_DEPENDENT = /\d{4}[-年/]\d{1,2}|\d{1,2}月\d{1,2}日|\d+\s*天(?:内|后)?/u;
/** 指向上一轮的指代问法依赖会话上下文，不复用公共答复。 */
const DEICTIC_START = /^(?:它|他|她|刚才|上面|前面|之前|这个|那个|这|那)/u;

/** 独立公开政策单问的排除信号；任一项命中就沿用原路由，不读写公共缓存。 */
export interface CacheEligibilityContext {
  flowState: FlowState;
  pendingOrderQuery: boolean;
  directAnswerEnabled: boolean;
  now: Date;
}

/**
 * 判断本轮能否读写公共缓存。
 *
 * 这里只做排除：查单、办理、转人工、个人信息、会话依赖、明确日期或已有直答的问句
 * 一律绕过；正则只用于格式明确的日期与指代，不参与政策证据的取舍。
 */
export function isCacheEligible(question: string, context: CacheEligibilityContext): boolean {
  const trimmed = question.trim();
  if (!trimmed || DATE_DEPENDENT.test(trimmed) || DEICTIC_START.test(trimmed)) {
    return false;
  }
  if (context.flowState !== 'none' || context.pendingOrderQuery) {
    return false;
  }
  if (classifyHandoffByRule(trimmed) !== 'no_signal' || isExplicitOrderRequest(trimmed)) {
    return false;
  }
  if (
    isAuditedExchangeInstruction(trimmed) ||
    hasSelectedAddressInstruction(trimmed) ||
    hasExplicitBusinessRequest(trimmed)
  ) {
    return false;
  }
  if (context.directAnswerEnabled && isAuditedDirectAnswer(trimmed)) {
    return false;
  }
  return redactPii(trimmed) === trimmed && redactAddressInfo(trimmed) === trimmed;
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

/** 带预算的等待；到点后收敛为兜底值并清掉计时器，避免请求后残留定时器。 */
async function withBudget<T>(work: Promise<T>, budgetMs: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), budgetMs);
      })
    ]);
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
  now: Date
): Promise<CacheReadResult> {
  const key = cacheKey(question, config, corpusVersion, fingerprint);
  let raw: string | undefined;
  try {
    raw = await withBudget(store.get(key), config.timeoutMs, undefined);
  } catch {
    return { status: 'error', reason: 'cache_read_failed' };
  }
  if (raw === undefined) {
    return { status: 'miss', reason: 'cache_miss' };
  }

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
  const clause = corpus.find((entry) => entry.id === value.source.id);
  if (!clause || clause.access === 'restricted') {
    return { status: 'invalid', reason: 'cache_clause_unavailable' };
  }
  if (clause.effectiveTo && value.expiresAt > Date.parse(`${clause.effectiveTo}T23:59:59Z`)) {
    return { status: 'invalid', reason: 'cache_clause_expired' };
  }
  if (
    clause.title !== value.source.title ||
    clause.excerpt !== value.source.excerpt ||
    value.source.version !== corpusVersion ||
    redactPii(value.answer) !== value.answer
  ) {
    return { status: 'invalid', reason: 'cache_content_changed' };
  }
  return { status: 'hit', payload: value };
}

/** 把缓存载荷还原成现有响应结构；出处必须指向当前语料。 */
export function cachedResponse(payload: CachedPayload): ChatResponse {
  return {
    status: 'answered',
    answer: payload.answer,
    source: payload.source,
    mode: 'generated'
  };
}

/** 写入结果用于追踪；写失败不影响已经生成的答复。 */
export type CacheWriteResult = { status: 'stored' | 'skipped' | 'error'; reason: string };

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
  now: Date
): Promise<CacheWriteResult> {
  if (response.status !== 'answered' || response.mode !== 'generated') {
    return { status: 'skipped', reason: 'cache_not_generated' };
  }
  const clause = corpus.find((entry) => entry.id === response.source.id);
  if (!clause || clause.access === 'restricted') {
    return { status: 'skipped', reason: 'cache_clause_unavailable' };
  }
  if (clause.effectiveFrom && now.toISOString().slice(0, 10) < clause.effectiveFrom) {
    return { status: 'skipped', reason: 'cache_clause_inapplicable' };
  }
  if (clause.effectiveTo && now.toISOString().slice(0, 10) > clause.effectiveTo) {
    return { status: 'skipped', reason: 'cache_clause_expired' };
  }
  let ttlMs = config.ttlMs;
  // 条款已知更早失效时把条目 TTL 收到失效当天，避免缓存比政策活得更久。
  if (clause.effectiveTo) {
    const clauseEnd = Date.parse(`${clause.effectiveTo}T23:59:59Z`);
    if (Number.isFinite(clauseEnd)) {
      ttlMs = Math.min(ttlMs, Math.max(1, clauseEnd - now.getTime()));
    }
  }
  const payload: CachedPayload = {
    schema: 1,
    answer: response.answer,
    source: response.source,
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
    return wrote ? { status: 'stored', reason: 'cache_stored' } : { status: 'error', reason: 'cache_write_failed' };
  } catch {
    return { status: 'error', reason: 'cache_write_failed' };
  }
}
