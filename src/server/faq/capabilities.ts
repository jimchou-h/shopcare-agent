import { capabilityFileSchema, type Capability } from '../policy-intent/types.js';

/**
 * 条款能力声明的解析与校验。
 *
 * 能力文件是外部输入：严格 schema 之外的字段、未知枚举或版本不符都必须给出
 * 可读原因。缺声明的条款只影响影子链路，不阻塞语料索引和既有问答。
 */
export interface CapabilityParseResult {
  entries: readonly Capability[];
  problems: string[];
}

/** 按条款 ID 查能力；索引里保留声明顺序，重复声明在构建期已报告。 */
export function findCapability(
  capabilities: readonly Capability[],
  clauseId: string
): Capability | undefined {
  return capabilities.find((entry) => entry.clauseId === clauseId);
}

/** 从 JSON 文本解析能力文件；解析失败时返回原因而不抛异常。 */
export function parseCapabilities(
  raw: string | undefined,
  version: string,
  knownClauseIds: ReadonlySet<string>
): CapabilityParseResult {
  if (!raw) {
    return { entries: [], problems: [] };
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return { entries: [], problems: ['能力声明不是合法 JSON'] };
  }
  const parsed = capabilityFileSchema.safeParse(decoded);
  if (!parsed.success) {
    return {
      entries: [],
      problems: [`能力声明格式不合法：${parsed.error.issues[0]?.message ?? '未知错误'}`]
    };
  }

  const problems: string[] = [];
  const seen = new Set<string>();
  const entries: Capability[] = [];
  for (const entry of parsed.data.entries) {
    if (!knownClauseIds.has(entry.clauseId)) {
      problems.push(`${entry.clauseId}: 能力声明引用未知条款`);
      continue;
    }
    if (entry.corpusVersion !== version) {
      problems.push(`${entry.clauseId}: 能力声明版本与语料不一致`);
      continue;
    }
    const key = `${entry.clauseId}|${entry.topic}|${entry.matter}`;
    if (seen.has(key)) {
      problems.push(`${key}: 重复能力声明`);
      continue;
    }
    const conditionKeys = new Set<string>();
    const conflicting = entry.requires.some((condition) => {
      if (conditionKeys.has(condition.key)) {
        return true;
      }
      conditionKeys.add(condition.key);
      return false;
    });
    if (conflicting) {
      problems.push(`${key}: 同一条件键出现冲突`);
      continue;
    }
    seen.add(key);
    entries.push(entry);
  }
  return { entries, problems };
}
