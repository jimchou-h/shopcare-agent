import { createRequire } from 'node:module';
import type { Tiktoken } from 'js-tiktoken/lite';
import type ranks from 'js-tiktoken/ranks/cl100k_base';
import { sha256 } from '../../knowledge/contract.js';
import type { Span } from './cuts.js';

const require = createRequire(import.meta.url);
const LITE = 'js-tiktoken/lite';
const RANKS = 'js-tiktoken/ranks/cl100k_base';
let encoder: Tiktoken | null | undefined;

export const tokenMetadata = {
  tokenizer: 'js-tiktoken',
  tokenizerVersion: '1.0.21',
  encoding: 'cl100k_base',
  vocabularyDigest: '3d687fd92cd8fa61f6e26453365e1678e1c35674dd3fcb3d686235c46d16e118'
} as const;

function loadEncoder(): Tiktoken | null {
  try {
    const { Tiktoken: Constructor } = require(LITE) as typeof import('js-tiktoken/lite');
    const vocabulary = require(RANKS) as typeof ranks;
    if (sha256(vocabulary.bpe_ranks) !== tokenMetadata.vocabularyDigest) {
      throw new Error('tokenizer_vocabulary_mismatch');
    }
    return new Constructor(vocabulary);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'MODULE_NOT_FOUND') {
      const missing = /^Cannot find module '([^']+)'/u.exec(error.message)?.[1]?.replace(/\\/g, '/');
      if (missing === LITE || missing === RANKS || missing?.endsWith('/js-tiktoken/dist/lite.cjs')
        || missing?.endsWith('/js-tiktoken/dist/ranks/cl100k_base.cjs')) {
        return null;
      }
    }
    throw error;
  }
}

function tokenizer(): Tiktoken | null {
  if (encoder === undefined) encoder = loadEncoder();
  return encoder;
}

/** 只将明确缺包或缺离线词表记为缺测；摘要失配等环境错误向上传递。 */
export function isTokenizerAvailable(): boolean {
  return tokenizer() !== null;
}

/** 用固定实验分词器计数。源文中的特殊标记字面量仍是普通正文。 */
export function countTokens(text: string): number {
  const tokenizerInstance = tokenizer();
  if (!tokenizerInstance) throw new Error('tokenizer_unavailable');
  return tokenizerInstance.encode(text, [], []).length;
}

interface TokenSpan extends Span {
  tokenCount: number;
}

/** 从码点边界选择前缀并按片段实际重新编码，保证无需补字节或截断表情。 */
export function tokenSpans(points: readonly string[], limit: number): TokenSpan[] {
  const spans: TokenSpan[] = [];
  for (let start = 0; start < points.length;) {
    const countTo = (end: number) => countTokens(points.slice(start, end).join(''));
    let accepted = { end: start, tokenCount: 0 };
    let rejected = points.length + 1;
    for (let size = limit; accepted.end < points.length; size *= 2) {
      const end = Math.min(start + size, points.length);
      const tokenCount = countTo(end);
      if (tokenCount > limit) {
        rejected = end;
        break;
      }
      accepted = { end, tokenCount };
    }
    // 相邻前缀的 BPE 数量未必单调，每个接纳的切口都使用独立实测值。
    while (rejected - accepted.end > 1) {
      const end = Math.floor((accepted.end + rejected) / 2);
      const tokenCount = countTo(end);
      if (tokenCount <= limit) accepted = { end, tokenCount };
      else rejected = end;
    }
    if (accepted.end === start) throw new Error('token_boundary_unavailable');
    spans.push({ start, ...accepted });
    start = accepted.end;
  }
  return spans;
}
