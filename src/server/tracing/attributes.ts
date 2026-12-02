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
  'actualRoute',
  'degraded',
  'reason',
  'reasonCode',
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
  'topicMatch',
  'status',
  'fallback',
  // 业务办理
  'outcome',
  'step',
  'firstWrite',
  'flowId',
  'writeCount',
  // 护栏
  'guardrailReason'
]);

/**
 * 允许进入轨迹的稳定原因码。
 *
 * `reason` 来自降级分支，第三方适配器可能往错误消息里拼查询、单号甚至手机号。
 * 只放行本服务自己产生的固定取值与形如 `rerank_http_503` 的状态码，
 * 其它一律折叠为 `upstream_error`，避免把异常正文当诊断字段导出。
 */
const STABLE_REASON_PATTERN =
  /^(?:timeout|quota|auth|unavailable|invalid_response|upstream_error|vector_unavailable|rerank_unavailable|rerank_empty|rerank_http_[0-9]{3}|embedding_[a-z_]+|rerank_[a-z_]+|向量适配器未配置|向量适配器异常|重排服务不可用|重排服务返回空结果)$/u;

/** 单个候选数组最多保留的条款 ID 数；超出部分只影响可读性，不影响结论。 */
const MAX_ARRAY_ITEMS = 10;
const MAX_STRING_LENGTH = 96;

/** 去掉控制字符并截断，避免超长正文或换行破坏单行输出。 */
function safeString(value: string): string | undefined {
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (cleaned.length === 0) {
    return undefined;
  }
  return cleaned.slice(0, MAX_STRING_LENGTH);
}

function safeValue(value: unknown): TraceValue | undefined {
  if (typeof value === 'string') {
    return safeString(value);
  }
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    // NaN/Infinity 无法序列化为合法 JSON，直接丢弃而不是写成 null 误导排障。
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
    // 降级原因单独收口：即使上游异常正文被传进来，也只保留稳定码。
    if (key === 'reason' && typeof value === 'string') {
      output[key] = STABLE_REASON_PATTERN.test(value) ? value : 'upstream_error';
      continue;
    }
    const safe = safeValue(value);
    if (safe !== undefined) {
      output[key] = safe;
    }
  }
  return output;
}

/**
 * 稳定的证据拒绝原因码。
 *
 * 业务分支给出原因，评测与排障复用同一套取值；新增分支时先在这里登记，
 * 避免用自由文案当原因导致报告无法聚合。
 */
export type EvidenceReasonCode =
  | 'ambiguous_request'
  | 'topic_mismatch'
  | 'intent_mismatch'
  | 'insufficient_support'
  | 'no_candidate';

export const EVIDENCE_REASON_CODES: readonly EvidenceReasonCode[] = [
  'ambiguous_request',
  'topic_mismatch',
  'intent_mismatch',
  'insufficient_support',
  'no_candidate'
];
