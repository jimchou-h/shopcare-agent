import { z } from 'zod';
import { identifier, sha256, snapshotDigest as digestSchema, type Document } from '../../knowledge/contract.js';
import { sentenceEnds, type LocatedSpan } from './boundaries.js';

const THRESHOLD = 0.65;
const FIXTURE_MODEL = 'fixed-cosine-fixture-v1';

const vectorInput = z.strictObject({
  schema: z.literal('chunking-semantic-v1'),
  source: z.enum(['fixture', 'embedding']),
  snapshotDigest: digestSchema,
  model: z.string().min(1),
  dimension: z.number().int().positive(),
  sentenceDigest: digestSchema,
  sentences: z.array(z.strictObject({
    docId: identifier,
    revision: identifier,
    start: z.number().int().nonnegative(),
    end: z.number().int().positive(),
    vector: z.array(z.number())
  }))
});

type SemanticVectors = z.infer<typeof vectorInput>;
type Sentence = Omit<SemanticVectors['sentences'][number], 'vector'> & { text: string };
type SentenceVector = Omit<Sentence, 'text'> & { vector: number[] };
type SemanticSpan = LocatedSpan & { cosine?: number };

/**
 * 生成按输入文档顺序排列的原文切句。离线向量逐行绑定这些句子的身份、半开范围和摘要，
 * 上游调用方另以已核验的清单核对该文件的快照摘要。
 */
export function semanticInput(documents: readonly Document[]): {
  sentenceDigest: string;
  sentences: Sentence[];
} {
  const sentences = documents.flatMap(({ docId, revision, text }) => {
    const points = [...text];
    const ends = [...sentenceEnds(points), points.length];
    const result: Sentence[] = [];
    let start = 0;
    for (let end of ends) {
      if (end <= start) continue;
      while (end < points.length && /^\s$/u.test(points[end]!)) end++;
      result.push({ docId, revision, start, end, text: points.slice(start, end).join('') });
      start = end;
    }
    return result;
  });
  return { sentenceDigest: sha256(JSON.stringify(sentences)), sentences };
}

/** 显式生成三维计算夹具。每三句的相邻余弦为 0.8、0.4，供教学复算。 */
export function makeSemanticFixture(
  documents: readonly Document[], digest: string
): SemanticVectors {
  const { sentenceDigest, sentences } = semanticInput(documents);
  const fixture = [[1, 0, 0], [0.8, 0.6, 0], [0.5, 0, Math.sqrt(0.75)]];
  let ordinal = 0;
  let lastDocument: string | undefined;
  const vectors = sentences.map(({ docId, revision, start, end }) => {
    const document = `${docId}:${revision}`;
    if (document !== lastDocument) ordinal = 0;
    lastDocument = document;
    return { docId, revision, start, end, vector: [...fixture[ordinal++ % fixture.length]!] };
  });
  return {
    schema: 'chunking-semantic-v1',
    source: 'fixture',
    snapshotDigest: digest,
    model: FIXTURE_MODEL,
    dimension: 3,
    sentenceDigest,
    sentences: vectors
  };
}

function normalized(vector: readonly number[]): number[] {
  const scale = vector.reduce((maximum, value) => Math.max(maximum, Math.abs(value)), 0);
  if (scale === 0) throw new Error('invalid_semantic_vectors zero_vector');
  // 先缩放再计算范数，有限但很大的向量也不会在平方时溢出。
  const scaled = vector.map((value) => value / scale);
  const magnitude = Math.sqrt(scaled.reduce((sum, value) => sum + value * value, 0));
  return scaled.map((value) => value / magnitude);
}

function cosineBetween(left: readonly number[], right: readonly number[]): number {
  const dot = left.reduce((sum, value, index) => sum + value * right[index]!, 0);
  return Math.max(-1, Math.min(1, dot));
}

function cutSentences(sentences: readonly SentenceVector[], maximum: number): SemanticSpan[] {
  const cuts: SemanticSpan[] = [];
  let start = 0;
  let end = 0;
  let previous: number[] | undefined;
  for (const sentence of sentences) {
    if (previous && end > start) {
      const cosine = cosineBetween(previous, sentence.vector);
      // 归一化与乘加可能令理论上的同分低一两个浮点最小间隔。
      if (cosine < THRESHOLD - 4 * Number.EPSILON) {
        cuts.push({ start, end, reason: 'semantic-low-cosine', cosine });
        start = end;
      } else if (sentence.end - start > maximum) {
        cuts.push({ start, end, reason: 'semantic-length-limit' });
        start = end;
      }
    }
    while (sentence.end - start > maximum) {
      cuts.push({ start, end: start + maximum, reason: 'semantic-hard-limit' });
      start += maximum;
    }
    end = sentence.end;
    previous = sentence.vector;
  }
  if (end > start) cuts.push({ start, end, reason: 'semantic-document-end' });
  return cuts;
}

/** 缺测和失配均报错。按原文范围生成语义块及可与真实、夹具报告区分的来源元数据。 */
export function semanticCuts(documents: readonly Document[], input: unknown, maximum: number): {
  byDocument: Map<string, SemanticSpan[]>;
  metadata: Record<string, unknown>;
} {
  if (input === undefined) throw new Error('semantic_vectors_missing');
  const parsed = vectorInput.safeParse(input);
  if (!parsed.success) throw new Error('invalid_semantic_vectors schema');
  const vectors = parsed.data;
  const { sentences, sentenceDigest } = semanticInput(documents);
  if (vectors.sentenceDigest !== sentenceDigest || vectors.sentences.length !== sentences.length) {
    throw new Error('invalid_semantic_vectors coverage');
  }
  if (vectors.model.trim() !== vectors.model || (vectors.model === FIXTURE_MODEL && vectors.source !== 'fixture')) {
    throw new Error('invalid_semantic_vectors model');
  }
  const grouped = new Map<string, SentenceVector[]>();
  for (const [index, sentence] of sentences.entries()) {
    const vector = vectors.sentences[index]!;
    if (vector.docId !== sentence.docId || vector.revision !== sentence.revision
      || vector.start !== sentence.start || vector.end !== sentence.end
      || vector.vector.length !== vectors.dimension) {
      throw new Error(`invalid_semantic_vectors sentence ${index}`);
    }
    const key = `${sentence.docId}:${sentence.revision}`;
    const rows = grouped.get(key) ?? [];
    rows.push({ ...vector, vector: normalized(vector.vector) });
    grouped.set(key, rows);
  }
  const byDocument = new Map([...grouped].map(([key, rows]) => [key, cutSentences(rows, maximum)]));
  const { source, model, dimension, snapshotDigest } = vectors;
  return {
    byDocument,
    metadata: {
      source,
      model,
      dimension,
      snapshotDigest,
      sentenceDigest,
      sentenceCount: sentences.length,
      threshold: THRESHOLD
    }
  };
}
