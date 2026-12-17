/**
 * 公开演示的合成政策与 FAQ 语料入口。
 *
 * 语料正文维护在仓库 `content/` 下的独立 Markdown，由 `./corpus/build.js` 解析、校验并生成索引。
 * 这里继续导出旧的 `FaqEntry` / `FAQ_CORPUS` / `FAQ_CORPUS_VERSION`，
 * 让问答、换货流程和评测脚本无需感知来源变化；版本提升时各处出处自动指向新语料。
 *
 * 这些条款不是任何真实商家的政策，只用于演示"回答必须能指回同一段依据"。
 */
import {
  loadPolicyIndex,
  type FaqEntry as BuiltFaqEntry,
  type PolicyIndex
} from './corpus/build.js';
import type { Capability } from '../policy-intent/types.js';

export type FaqEntry = BuiltFaqEntry;

const INDEX: PolicyIndex = loadPolicyIndex();

/** 当前语料版本，出处与评测报告据此核对依据。 */
export const FAQ_CORPUS_VERSION = INDEX.version;

/** 按条款 ID 去重后的政策条目，供规则检索与语义候选复用。 */
export const FAQ_CORPUS: readonly FaqEntry[] = INDEX.entries;

/** 完整语料索引（含版本、指纹与校验问题）；实例级预计算向量加载据此核验制品。 */
export const POLICY_INDEX: PolicyIndex = INDEX;

/** 构建期产生的关联问题；为空表示 Markdown 与能力声明之间的引用一致。 */
export const FAQ_CORPUS_PROBLEMS: readonly string[] = INDEX.problems;

/** 与语料同版的能力声明；缺声明的条款不在此列。 */
export const POLICY_CAPABILITIES: readonly Capability[] = INDEX.capabilities;

/** 条款到语料文件的映射，便于诊断和出处追溯。 */
export const FAQ_CORPUS_SOURCES = INDEX.sources;

export { FAQ_CORPUS_VERSION as POLICY_CORPUS_VERSION };
