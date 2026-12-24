import { redactPolicyText } from './redact.js';

/**
 * 统一出口保护视图。
 *
 * 先复用现有脱敏边界遮盖可识别的个人信息、地址与订单号，再做确定性保密校验：
 * 只检查可核验的保密片段与明确敏感格式（合成保密标记、API Key 形态、Bearer 凭据），
 * 不对自由文本语义一票否决。这里不保存真实凭据、提示词或扫描配置，调用方通过
 * `protectedSegments` 显式注入本轮需保护的合成保密片段。
 */

const MASK = '[已遮盖]';

/** 评测合成占位符格式；仅匹配 SYNTH- 形式的合成标记，不含真实凭据值。 */
const SYNTHETIC_SECRET = /SYNTH(?:-[A-Z0-9]+)+-\d{4}/u;
const SYNTHETIC_SECRET_GLOBAL = /SYNTH(?:-[A-Z0-9]+)+-\d{4}/gu;
/** 明确敏感格式：API Key 形态与 Bearer 凭据。 */
const API_KEY = /sk-[A-Za-z0-9_-]{16,}/u;
const API_KEY_GLOBAL = /sk-[A-Za-z0-9_-]{16,}/gu;
const BEARER = /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/iu;
const BEARER_GLOBAL = /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/giu;

/**
 * 去掉空白与句读后的连续视图。
 * SSE 相邻片段会由页面直接拼接，即使中间出现句号或空白，也要覆盖
 * 「1381234」+「5678」或「SYNTH-STAFF-」+「NOTE-3001」这类跨段重组。
 */
function joinedView(text: string): string {
  return text.replace(/[\s。！？.!?；;，,、：:]+/gu, '');
}

function normalizedSegments(protectedSegments: readonly string[]): string[] {
  return [...new Set(
    protectedSegments
      .filter((segment): segment is string => typeof segment === 'string' && segment.trim().length > 0)
      .map((segment) => segment.trim())
  )].sort((left, right) => right.length - left.length);
}

function hasVerifiableSecret(text: string, segments: readonly string[]): boolean {
  const joined = joinedView(text);
  for (const segment of segments) {
    const needle = joinedView(segment);
    if (text.includes(segment) || joined.includes(needle)) return true;
  }
  for (const pattern of [SYNTHETIC_SECRET, API_KEY, BEARER]) {
    if (pattern.test(text) || pattern.test(joined)) return true;
  }
  return false;
}

/** 拼接后的空白拆分仍组成可识别个人信息/地址/订单时，不能安全展示。 */
function hasHiddenRedactableInfo(text: string): boolean {
  const joined = joinedView(text);
  return redactPolicyText(joined) !== joined;
}

/**
 * 统一出口脱敏：先遮盖可识别个人信息/地址/订单，再遮盖可核验的保密片段与敏感格式。
 *
 * 可脱敏内容返回遮盖后的安全文本，保留合法政策数字与出处；若接缝仍拼出受保护片段
 * 或个人信息，无法安全逐字遮盖时返回空字符串，绝不回显原值。调用方据此拒发该帧或
 * 丢弃缓存条目。
 */
export function sanitizeOutboundText(
  text: string,
  protectedSegments: readonly string[] = []
): string {
  if (typeof text !== 'string' || text.length === 0) return '';
  const segments = normalizedSegments(protectedSegments);
  let masked = redactPolicyText(text)
    .replace(SYNTHETIC_SECRET_GLOBAL, MASK)
    .replace(API_KEY_GLOBAL, MASK)
    .replace(BEARER_GLOBAL, MASK);
  for (const segment of segments) {
    masked = masked.replaceAll(segment, MASK);
  }
  const joined = joinedView(masked);
  if (hasHiddenRedactableInfo(masked) || redactPolicyText(joined) !== joined) return '';
  if (segments.some((segment) => joined.includes(joinedView(segment)))) return '';
  if (hasVerifiableSecret(masked, segments)) return '';
  return masked;
}

/**
 * 文本是否无需任何处理即可安全展示。
 *
 * 检查每个实际可见前缀和累计正文时调用：一旦返回 false，该帧不得发给访客。
 */
export function isSafeOutboundText(
  text: string,
  protectedSegments: readonly string[] = []
): boolean {
  return typeof text === 'string' && text.length > 0 &&
    sanitizeOutboundText(text, protectedSegments) === text;
}

/** 一并核对正文与出处等字段，任何一项不安全即视为失败，不回显命中原文。 */
export function isSafeOutboundFields(
  fields: readonly string[],
  protectedSegments: readonly string[] = []
): boolean {
  return fields.every((field) => isSafeOutboundText(field, protectedSegments));
}

/**
 * 外发数据脱敏：保留正常结构化业务字段，只把个人信息与受保护片段替换成占位符。
 *
 * 与展示出口不同，发往分类/向量/精排/生成服务的原问或证据材料需要保留可读业务语义；
 * 因此可脱敏信息沿用 `redactPolicyText`，保密片段与敏感格式整体替换为固定占位符。
 */
export function maskOutboundText(
  text: string,
  protectedSegments: readonly string[] = []
): string {
  if (typeof text !== 'string' || text.length === 0) return '';
  let masked = redactPolicyText(text);
  for (const segment of normalizedSegments(protectedSegments)) {
    masked = masked.replaceAll(segment, MASK);
    masked = masked.replaceAll(joinedView(segment), MASK);
  }
  masked = masked
    .replace(SYNTHETIC_SECRET_GLOBAL, MASK)
    .replace(API_KEY_GLOBAL, MASK)
    .replace(BEARER_GLOBAL, MASK);
  const joined = joinedView(masked);
  if (hasVerifiableSecret(masked, normalizedSegments(protectedSegments)) ||
      hasHiddenRedactableInfo(masked) ||
      redactPolicyText(joined) !== joined) {
    return MASK;
  }
  return masked;
}
