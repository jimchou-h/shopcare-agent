import type { EmbeddingClient } from '../../../src/server/faq/vector.js';
import type { RerankClient } from '../../../src/server/faq/hybrid.js';

/**
 * 固定检索替身：只读公开语料与当前公开输入，不按期望条款 ID 加分。
 * 编码用文本字符的稳定摘要，精排用公开原文的词面重叠；无网络、无 Key。
 */
export function createPolicyEmbedding(dimensions = 12): EmbeddingClient & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    model: 'promptfoo-local-embedding',
    dimensions,
    calls,
    async embed(inputs) {
      calls.push([...inputs]);
      return inputs.map((text) => {
        const vector = Array.from({ length: dimensions }, () => 0);
        [...text].forEach((character) => {
          const index = character.codePointAt(0)! % dimensions;
          vector[index] = (vector[index] ?? 0) + 1;
        });
        const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0)) || 1;
        return vector.map((value) => value / norm);
      });
    }
  };
}

function bigrams(text: string): string[] {
  const normalized = text.replace(/\s+/gu, '');
  return Array.from({ length: Math.max(0, normalized.length - 1) }, (_, index) => normalized.slice(index, index + 2));
}

export function createPolicyRerank(): RerankClient & {
  calls: Array<{ question: string; documents: string[] }>;
} {
  const calls: Array<{ question: string; documents: string[] }> = [];
  return {
    model: 'promptfoo-local-rerank',
    calls,
    async rank(question, documents) {
      calls.push({ question, documents: [...documents] });
      const queryTerms = new Set(bigrams(question));
      const scored = documents.map((document, index) => {
        const terms = bigrams(document);
        const overlap = terms.reduce((sum, term) => sum + (queryTerms.has(term) ? 1 : 0), 0);
        const relevance = overlap / Math.sqrt(Math.max(1, terms.length));
        return { index, relevance };
      });
      return scored.sort((left, right) =>
        right.relevance - left.relevance || left.index - right.index
      );
    }
  };
}
