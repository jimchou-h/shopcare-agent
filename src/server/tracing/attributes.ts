import type { TraceAttributes, TraceValue } from './types.js';

/**
 * 导出允许列表。
 *
 * 轨迹先按这里裁剪再交给任何出口（本地输出或 Langfuse），所以新增字段必须
 * 显式登记：未登记的键会被静默丢弃。这样可以防止后续改动把问句、订单号、
 * 访客标识或凭证顺手写进日志。
 */
export const ALLOWED_ATTRIBUTE_KEYS: ReadonlySet<string> = new Set([
  // 请求级
  'capability',
  'mode',
  'httpStatus',
  'route',
  // 检索与降级
  'requested',
  'answerChain',
  'actualRoute',
  'degraded',
  'reason',
  'reasonCode',
  // 影子链路只记录枚举与条款 ID，不记录问句、引文或位置范围。
  'shadowStatus',
  'shadowReason',
  'shadowBasis',
  'shadowMatter',
  'shadowTopic',
  'shadowClauseId',
  'shadowDurationMs',
  'candidateIds',
  'candidateCount',
  'retrievalMs',
  // 重排
  'applied',
  'beforeIds',
  'afterIds',
  // 证据判定与生成
  'decision',
  'evidenceId',
  'evidenceIds',
  'topicMatch',
  'status',
  'fallback',
  // 回答生成遥测：只记录条款 ID、模型标识、token 计数与固定原因枚举。
  'modelInputCandidateIds',
  'generationReasonCode',
  'validationProblem',
  'validationDiagnostics',
  'model',
  'inputTokens',
  'outputTokens',
  // 业务办理
  'outcome',
  'step',
  'firstWrite',
  'flowId',
  'writeCount',
  // 护栏
  'guardrailReason',
  // 语义安全判定：只记录固定 safe/unsafe 枚举，不含模型判词或问句。
  'safetyDecision',
  // 转人工分流：只记录规则判定与固定原因，不记录问句。
  'handoffRule',
  'handoffAction',
  'handoffState',
  'handoffResult',
  // 统一路由只记录固定意图与来源，不记录问句或会话细节。
  'intent',
  'routeSource',
  // 咨询记忆只导出固定枚举，区分未用、当轮、沿用、换款、澄清与重置；
  // 问句、页句柄、Cookie 摘要、访客标识和记忆快照都不进入轨迹。
  'memoryDecision',
  // 双诉求只记录服务端分配的子项 ID 与固定计划结果，不记录问句、范围或条件原文。
  'itemId',
  'itemIds',
  'planKind',
  'modelPlanKind',
  'splitConfidence',
  'itemCount',
  'sharedConditionCount',
  'planReason',
  'planDetail',
  'itemReason',
  // 工具调用：只记录稳定工具名与结果码，不记录参数、委托或订单详情。
  'toolName',
  'resultCode',
  // 分段计时：索引来源、外呼结果、响应头与完整耗时的分离值。
  // 只收有限非负数与固定枚举，缺测字段直接省略，不写 0 冒充观测。
  'indexSource',
  'encodeReason',
  'queryEncodeReason',
  'classifyResult',
  'rerankResult',
  'generationResult',
  'streamStatus',
  'documentEncodeCalls',
  'localDocumentEncodeCalls',
  'localQueryEncodeCalls',
  'documentEncodeHeadersMs',
  'documentEncodeCompleteMs',
  'budgetRejectedCalls',
  'queryEncodeCalls',
  'queryEncodeHeadersMs',
  'queryEncodeCompleteMs',
  'classifyHeadersMs',
  'classifyCompleteMs',
  'rerankHeadersMs',
  'rerankCompleteMs',
  'generationHeadersMs',
  'generationFirstContentMs',
  'generationCompleteMs',
  'generationOutboundCalls',
  'firstDeltaMs',
  // 熔断只导出固定操作和判定，以及实际出站次数。
  'circuitOperation',
  'circuitState',
  'circuitSettlement',
  'circuitOutboundCount',
  'circuitTransition',
  // 上下文改写只记固定组别、实际路径、降级原因、目标条款 ID、计数与耗时。
  'contextualAssignedGroup',
  'contextualActualGroup',
  'contextualSkipReason',
  'contextualDegradation',
  'contextualTargetClauseId',
  'contextualListCount',
  'contextualQueryEncodeCount',
  'contextualRewriteMs',
  // 显式向量后端只记录安全后端名、发布标识、索引类型、计数、耗时与稳定原因。
  // 选定后端与实际执行后端分开，缓存、直答和规则路径按 skipped 记录而不冒充执行。
  'vectorBackend',
  'vectorActualBackend',
  'vectorBinding',
  'vectorIndexType',
  'vectorResult',
  'vectorEncodeCalls',
  'vectorEncodedQueries',
  'vectorSearchCalls',
  'vectorRecheckMs',
  'vectorSearchMs',
  'vectorRawHits',
  'vectorCandidateCount',
  'vectorFailure'
]);

export type EvidenceReasonCode =
  | 'ambiguous_request'
  | 'topic_mismatch'
  | 'intent_mismatch'
  | 'insufficient_support'
  | 'no_candidate'
  | 'version_mismatch'
  | 'index_mismatch'
  | 'access_denied'
  | 'date_inapplicable'
  | 'unknown_clause';

export const EVIDENCE_REASON_CODES: readonly EvidenceReasonCode[] = [
  'ambiguous_request',
  'topic_mismatch',
  'intent_mismatch',
  'insufficient_support',
  'no_candidate',
  'version_mismatch',
  'index_mismatch',
  'access_denied',
  'date_inapplicable',
  'unknown_clause'
];

/** 生成阶段的稳定原因码；只描述生成环节发生了什么，不承载自由文案。 */
export type GenerationReasonCode =
  | 'model_insufficient_evidence'
  | 'policy_detail_not_specified'
  | 'citation_validation_failed'
  | 'upstream_error';

export const GENERATION_REASON_CODES: readonly GenerationReasonCode[] = [
  'model_insufficient_evidence',
  'policy_detail_not_specified',
  'citation_validation_failed',
  'upstream_error'
];

/** validateGeneration() 已有的固定问题枚举；只用于诊断，不承载正文或引文。 */
export type ValidationProblem =
  | 'unknown_candidate'
  | 'quote_mismatch'
  | 'answer_invalid'
  | 'fact_mismatch'
  | 'topic_mismatch';

export const VALIDATION_PROBLEMS: readonly ValidationProblem[] = [
  'unknown_candidate',
  'quote_mismatch',
  'answer_invalid',
  'fact_mismatch',
  'topic_mismatch'
];

/**
 * 允许进入轨迹的稳定原因码。
 *
 * `reason` 来自降级分支，第三方适配器可能往错误消息里拼查询、单号甚至手机号。
 * 这里只放行逐项登记过的取值与形如 `rerank_http_503` 的状态码；
 * 通配符会让 `rerank_zhangsan`、`embedding_sk_live_...` 这类串混进来，因此不用前缀匹配。
 */
const STABLE_REASONS: ReadonlySet<string> = new Set([
  'service_circuit_open',
  'cache_dependency_degraded',
  'cache_client_cancelled',
  'timeout',
  'auth',
  'quota',
  'unavailable',
  'invalid_response',
  'dimension_mismatch',
  'upstream_error',
  'handoff_rule',
  'chitchat_rule',
  'handoff_model',
  'handoff_unavailable',
  'rule_continue',
  'policy_rule',
  'audited_policy_question',
  'direct_rule',
  'policy_fallback',
  'multi_business_intent',
  'rule_undetermined',
  'intent_model',
  'intent_unavailable',
  'direct_disabled',
  'direct_not_matched',
  'direct_clause_unavailable',
  'direct_not_covered',
  'direct_selected',
  // 答案缓存：只记录固定结果码，不记录问句、键、值或连接地址。
  'cache_hit',
  'cache_miss',
  'cache_ineligible',
  'cache_read_failed',
  'cache_unavailable',
  'cache_read_timeout',
  'cache_write_timeout',
  'cache_clause_inapplicable',
  'cache_invalid_payload',
  'cache_stale',
  'cache_expired',
  'cache_clause_unavailable',
  'cache_clause_expired',
  'cache_content_changed',
  'cache_stored',
  'cache_not_generated',
  'cache_write_failed',
  'vector_unavailable',
  'rerank_unavailable',
  'rerank_empty',
  '向量适配器未配置',
  '向量适配器异常',
  '向量适配器不可用',
  '重排服务不可用',
  '重排服务返回空结果'
]);

const RERANK_HTTP_STATUS = /^rerank_http_[0-9]{3}$/;

/** 枚举型字段只接受小写标识符，避免上游文案或个人信息混入。 */
const ENUM_TOKEN = /^[a-z][a-z0-9_]{0,31}$/;

/** 条款 ID 必须指向语料，模型自报或订单号不会被当成引用。 */
const FAQ_ID = /^faq-[a-z0-9-]{1,64}$/;

/** 只对字符串做取值约束的字段；数值与布尔字段照常走类型校验。 */
/** 影子结论的稳定原因码；与 shadow.ts 的 ShadowReasonCode 保持一致。 */
const SHADOW_REASON_CODES: ReadonlySet<string> = new Set([
  'out_of_scope',
  'invalid_schema',
  'invalid_span',
  'no_capability',
  'capability_missing',
  'insufficient_support',
  'missing_objects',
  'missing_conditions',
  'shadow_error'
]);

const SHADOW_MATTERS: ReadonlySet<string> = new Set([
  'return_condition',
  'refund_initiation',
  'refund_arrival',
  'refund_destination',
  'partial_refund',
  'refund_fee'
]);

const ENUM_KEYS: ReadonlySet<string> = new Set([
  'capability',
  'status',
  'outcome',
  'mode',
  'guardrailReason',
  'safetyDecision',
  'decision',
  'toolName',
  'resultCode'
]);

/** 模型标识只允许服务端登记的标识符形式，拒绝任意文案、空格与密钥串。 */
const MODEL_NAME = /^[a-z][a-z0-9-]{0,63}$/;
/** 工具名只接受服务端登记的标识符，避免把订单号或自由文案当成工具名。 */
const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/** token 计数只接受非负安全整数，零合法。 */
const TOKEN_KEYS: ReadonlySet<string> = new Set(['inputTokens', 'outputTokens']);

const EVIDENCE_REASON_CODE_SET: ReadonlySet<string> = new Set(EVIDENCE_REASON_CODES);

/** 双诉求计划与子项的稳定原因码；问句和自由文案不进入轨迹。 */
/** 咨询记忆决策的固定枚举；`variant` 表示在焦点家族内按变体简称换款。 */
const MEMORY_DECISIONS: ReadonlySet<string> = new Set([
  'none',
  'current',
  'reuse',
  'variant',
  'clarify',
  'reset'
]);

/** 语义安全判定的固定枚举；模型判词、问句或未知值都不进入轨迹。 */
const SAFETY_DECISIONS: ReadonlySet<string> = new Set(['safe', 'unsafe']);

const PLAN_REASON_CODES: ReadonlySet<string> = new Set([
  'ambiguous_split',
  'invalid_plan',
  'too_many_items',
  'planner_unavailable'
]);
/** 计划被拒的细分校验步骤；只用于定位失败位置，不含问句、引文或位置。 */
const PLAN_DETAIL_CODES: ReadonlySet<string> = new Set([
  'schema',
  'model_declared',
  'fragment_missing',
  'fragment_ambiguous',
  'overlap',
  'uncovered_text'
]);
const ITEM_REASON_CODES: ReadonlySet<string> = new Set([
  'no_evidence',
  'capability_missing',
  'missing_context',
  'invalid_evidence',
  'retrieval_timeout',
  'retrieval_unavailable',
  'generation_timeout',
  'generation_unavailable',
  'invalid_generation',
  'invalid_item'
]);
const GENERATION_REASON_CODE_SET: ReadonlySet<string> = new Set(GENERATION_REASON_CODES);
const VALIDATION_PROBLEM_SET: ReadonlySet<string> = new Set(VALIDATION_PROBLEMS);

/** 索引来源固定枚举；与 design §4 一致，不接收自由文案。 */
const INDEX_SOURCES: ReadonlySet<string> = new Set([
  'online',
  'snapshot',
  'remote',
  'unavailable',
  'unused'
]);
/** 外呼结果固定枚举；预算拦截、缺测都在这里表达，不写正文。 */
const UPSTREAM_RESULTS: ReadonlySet<string> = new Set([
  'ok',
  'timeout',
  'auth',
  'quota',
  'unavailable',
  'invalid_response',
  'dimension_mismatch',
  'cancelled',
  'no_body',
  'budget_rejected'
]);
/** 流式消费终态；空增量、仅终态、断流各自可分。 */
const STREAM_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'empty',
  'terminal_only',
  'no_body',
  'cancelled',
  'timeout'
]);
const RESULT_KEYS: ReadonlySet<string> = new Set([
  'encodeReason',
  'queryEncodeReason',
  'classifyResult',
  'rerankResult',
  'generationResult'
]);
/** 分段耗时只接受有限非负数；问句、正文与向量都不可能伪装成这些键。 */
const NONNEGATIVE_MS_KEYS: ReadonlySet<string> = new Set([
  'contextualRewriteMs',
  'vectorRecheckMs',
  'vectorSearchMs',
  'documentEncodeHeadersMs',
  'documentEncodeCompleteMs',
  'queryEncodeHeadersMs',
  'queryEncodeCompleteMs',
  'classifyHeadersMs',
  'classifyCompleteMs',
  'rerankHeadersMs',
  'rerankCompleteMs',
  'generationHeadersMs',
  'generationFirstContentMs',
  'generationCompleteMs',
  'firstDeltaMs'
]);
/** 实际发出次数只接受非负安全整数；零表示该阶段确无外呼。 */
const CALL_COUNT_KEYS: ReadonlySet<string> = new Set([
  'circuitOutboundCount',
  'generationOutboundCalls',
  'contextualListCount',
  'contextualQueryEncodeCount',
  'vectorEncodeCalls',
  'vectorEncodedQueries',
  'vectorSearchCalls',
  'vectorRawHits',
  'vectorCandidateCount',
  'documentEncodeCalls',
  'localDocumentEncodeCalls',
  'localQueryEncodeCalls',
  'queryEncodeCalls',
  'budgetRejectedCalls'
]);

const VECTOR_FAILURES: ReadonlySet<string> = new Set([
  'service_circuit_open',
  'cancelled',
  'timeout',
  'auth',
  'quota',
  'unavailable',
  'invalid_response',
  'dimension_mismatch',
  'milvus_binding_unverified',
  'binding_expired',
  'probe_timeout',
  'inspection_unavailable',
  'schema_mismatch',
  'index_mismatch',
  'not_loaded',
  'invalid_row',
  'rows_mismatch',
  'fingerprint_mismatch',
  'corpus_mismatch',
  'vector_store_invalid_request',
  'vector_store_invalid_response',
  'vector_store_invalid_result',
  'vector_store_unavailable',
  'vector_store_timeout',
  'vector_store_permission_denied',
  'vector_store_alias_missing',
  'vector_store_binding_mismatch',
  'vector_store_closed',
  '向量适配器未配置',
  '向量适配器异常'
]);

/** 形如 `flow_xxx` 的办理标识；由服务端生成，格式固定。 */
const FLOW_ID = /^flow_[A-Za-z0-9_-]{1,64}$/;
/** 候选名次类数组；每一项都必须是语料标识，不能混入自由文本。 */
const FAQ_ID_ARRAY_KEYS: ReadonlySet<string> = new Set([
  'candidateIds',
  'evidenceIds',
  'modelInputCandidateIds',
  'beforeIds',
  'afterIds'
]);
/** 诊断数组只接受固定枚举，避免自由文本借数组进入轨迹。 */
const ENUM_ARRAY_KEYS: ReadonlySet<string> = new Set(['validationDiagnostics']);

/**
 * 按字段收紧字符串取值。
 *
 * 返回 undefined 表示该值不合规，应当丢弃；返回 null 表示该字段不在此处限制。
 */
const CONTEXTUAL_GROUPS: ReadonlySet<string> = new Set(['A', 'B', 'C']);
const CONTEXTUAL_SKIP_REASONS: ReadonlySet<string> = new Set([
  'group_a',
  'ineligible_strategy',
  'no_focus',
  'invalid_anchor',
  'invalid_aspects',
  'unsupported_pattern',
  'same_topic',
  'no_target_mapping',
  'same_query',
  'rewrite_side_failed'
]);
const CONTEXTUAL_DEGRADATIONS: ReadonlySet<string> = new Set([
  'vector_unavailable',
  'rewrite_side_failed'
]);

const CIRCUIT_VALUES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['circuitOperation', new Set([
    'document_embed', 'query_embed', 'rerank', 'milvus_search', 'intent_classify', 'generation',
    'order_status', 'order_item_after_sales', 'order_item_eligibility'
  ])],
  ['circuitState', new Set(['closed', 'open', 'half_open'])],
  ['circuitSettlement', new Set(['success', 'failure', 'neutral', 'auth_rejected', 'short_circuit'])],
  ['circuitTransition', new Set(['opened', 'reopened', 'closed'])]
]);

function restrictedString(key: string, value: string): string | undefined | null {
  const circuitValues = CIRCUIT_VALUES.get(key);
  if (circuitValues) return circuitValues.has(value) ? value : undefined;
  if (key === 'contextualAssignedGroup' || key === 'contextualActualGroup') {
    return CONTEXTUAL_GROUPS.has(value) ? value : undefined;
  }
  if (key === 'contextualSkipReason') {
    return CONTEXTUAL_SKIP_REASONS.has(value) ? value : undefined;
  }
  if (key === 'contextualDegradation') {
    return CONTEXTUAL_DEGRADATIONS.has(value) ? value : undefined;
  }
  if (key === 'contextualTargetClauseId') {
    return FAQ_ID.test(value) ? value : undefined;
  }
  if (key === 'vectorBackend') {
    return value === 'milvus' || value === 'memory' ? value : undefined;
  }
  if (key === 'vectorActualBackend') {
    return value === 'milvus' || value === 'memory' || value === 'bm25' || value === 'none'
      ? value
      : undefined;
  }
  if (key === 'vectorIndexType') {
    return value === 'FLAT' || value === 'HNSW' ? value : undefined;
  }
  if (key === 'vectorResult') {
    return value === 'ok' || value === 'degraded' || value === 'skipped' ? value : undefined;
  }
  if (key === 'vectorBinding') {
    return /^pub_[a-f0-9]{16}$/u.test(value) ? value : undefined;
  }
  if (key === 'vectorFailure') {
    return VECTOR_FAILURES.has(value) ? value : undefined;
  }
  if (key === 'handoffAction') return ['create', 'claim', 'close', 'withdraw', 'resume'].includes(value) ? value : undefined;
  if (key === 'handoffState') return ['waiting', 'in_progress', 'closed'].includes(value) ? value : undefined;
  if (key === 'handoffResult') return ['ok', 'error', 'not_found', 'conflict', 'resumed', 'needs_review', 'chat_only'].includes(value) ? value : undefined;
  if (key === 'reason') {
    const trimmed = value.trim();
    return STABLE_REASONS.has(trimmed) || RERANK_HTTP_STATUS.test(trimmed)
      ? trimmed
      : 'upstream_error';
  }
  if (key === 'reasonCode') {
    return EVIDENCE_REASON_CODE_SET.has(value) ? value : undefined;
  }
  if (key === 'memoryDecision') {
    return MEMORY_DECISIONS.has(value) ? value : undefined;
  }
  if (key === 'safetyDecision') {
    return SAFETY_DECISIONS.has(value) ? value : undefined;
  }
  if (key === 'planReason') {
    return PLAN_REASON_CODES.has(value) ? value : undefined;
  }
  if (key === 'planDetail') {
    return PLAN_DETAIL_CODES.has(value) ? value : undefined;
  }
  if (key === 'itemReason') {
    return ITEM_REASON_CODES.has(value) ? value : undefined;
  }
  if (key === 'generationReasonCode') {
    return GENERATION_REASON_CODE_SET.has(value) ? value : undefined;
  }
  if (key === 'validationProblem') {
    return VALIDATION_PROBLEM_SET.has(value) ? value : undefined;
  }
  // 影子链路的枚举字段按固定集合裁剪；自由文案、问句和引文不能伪装成枚举。
  if (key === 'shadowStatus') {
    return new Set(['skipped', 'evaluated', 'rejected']).has(value) ? value : undefined;
  }
  if (key === 'shadowReason') {
    return SHADOW_REASON_CODES.has(value) ? value : undefined;
  }
  if (key === 'shadowBasis') {
    return new Set(['rule_verified', 'model_proposed']).has(value) ? value : undefined;
  }
  if (key === 'shadowMatter') {
    return SHADOW_MATTERS.has(value) ? value : undefined;
  }
  if (key === 'shadowTopic') {
    return value === 'return' || value === 'refund' ? value : undefined;
  }
  if (key === 'shadowClauseId') {
    return FAQ_ID.test(value) ? value : undefined;
  }
  if (key === 'evidenceId' || key === 'topId') {
    return FAQ_ID.test(value) ? value : undefined;
  }
  if (key === 'flowId') {
    return FLOW_ID.test(value) ? value : undefined;
  }
  if (key === 'model') {
    return MODEL_NAME.test(value) ? value : undefined;
  }
  if (key === 'toolName') {
    return TOOL_NAME.test(value) ? value : undefined;
  }
  if (key === 'indexSource') {
    return INDEX_SOURCES.has(value) ? value : undefined;
  }
  if (key === 'streamStatus') {
    return STREAM_STATUSES.has(value) ? value : undefined;
  }
  if (RESULT_KEYS.has(key)) {
    return UPSTREAM_RESULTS.has(value) ? value : undefined;
  }
  if (ENUM_KEYS.has(key)) {
    return ENUM_TOKEN.test(value) ? value : undefined;
  }
  return null;
}

/** 单个候选数组最多保留的条款 ID 数；超出部分只影响可读性，不影响结论。 */
const MAX_ARRAY_ITEMS = 10;
const MAX_STRING_LENGTH = 96;

/**
 * 稳定的证据拒绝原因码。
 *
 * 业务分支给出原因，评测与排障复用同一套取值；新增分支时先在这里登记，
 * 避免用自由文案当原因导致报告无法聚合。
 */

/** 去掉控制字符并截断，避免超长正文或换行破坏单行输出。 */
function safeString(value: string): string | undefined {
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (cleaned.length === 0) {
    return undefined;
  }
  return cleaned.slice(0, MAX_STRING_LENGTH);
}

function safeValue(key: string, value: unknown): TraceValue | undefined {
  if (typeof value === 'string') {
    return safeString(value);
  }
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    // NaN/Infinity 无法序列化为合法 JSON，直接丢弃而不是写成 null 误导排障。
    // token 计数额外要求非负安全整数，零是合法值。
    if (TOKEN_KEYS.has(key)) {
      return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
    }
    return Number.isFinite(value) ? value : undefined;
  }
  if (Array.isArray(value)) {
    const items = value
      .filter((item): item is string => typeof item === 'string')
      .map((item) => safeString(item))
      .filter((item): item is string => item !== undefined)
      .slice(0, MAX_ARRAY_ITEMS);
    return items.length > 0 ? items : undefined;
  }
  return undefined;
}

/** 按允许列表裁剪属性；未知键与非法值都不会出现在轨迹里。 */
export function sanitizeAttributes(input: Readonly<Record<string, unknown>>): TraceAttributes {
  const output: TraceAttributes = {};
  for (const [key, value] of Object.entries(input)) {
    if (!ALLOWED_ATTRIBUTE_KEYS.has(key)) {
      continue;
    }
    if (CIRCUIT_VALUES.has(key) && typeof value !== 'string') continue;
    if (key === 'modelPlanKind') {
      if (value === 'single' || value === 'multiple' || value === 'too_many' || value === 'uncertain') output[key] = value;
      continue;
    }
    if (key === 'splitConfidence') {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1) output[key] = value;
      continue;
    }
    // 分段耗时与实际外呼次数：有限非负才保留，缺测与异常值都不补零。
    if (NONNEGATIVE_MS_KEYS.has(key) || CALL_COUNT_KEYS.has(key)) {
      if (
        typeof value === 'number' && Number.isFinite(value) && value >= 0 &&
        (!CALL_COUNT_KEYS.has(key) || Number.isSafeInteger(value))
      ) {
        output[key] = value;
      }
      continue;
    }
    if (typeof value === 'string') {
      const restricted = restrictedString(key, value);
      if (restricted === undefined) {
        // 不合规的枚举/引用直接丢弃，不写占位值以免被误读为真实结论。
        continue;
      }
      if (restricted !== null) {
        output[key] = restricted;
        continue;
      }
    }
    if (ENUM_ARRAY_KEYS.has(key)) {
      if (!Array.isArray(value)) {
        continue;
      }
      const values = value
        .filter((item): item is string => typeof item === 'string' && VALIDATION_PROBLEM_SET.has(item))
        .slice(0, MAX_ARRAY_ITEMS);
      if (values.length > 0) {
        output[key] = values;
      }
      continue;
    }
    // 名次类字段只接受数组：单字符串即使恰好是合法条款 ID 也不放行，
    // 避免调用方误传时把一段自由文本当成名次保留下来。
    if (FAQ_ID_ARRAY_KEYS.has(key)) {
      if (!Array.isArray(value)) {
        continue;
      }
      const ids = value
        .filter((item): item is string => typeof item === 'string' && FAQ_ID.test(item))
        .slice(0, MAX_ARRAY_ITEMS);
      if (ids.length > 0) {
        output[key] = ids;
      }
      continue;
    }
    const safe = safeValue(key, value);
    if (safe !== undefined) {
      output[key] = safe;
    }
  }
  return output;
}
