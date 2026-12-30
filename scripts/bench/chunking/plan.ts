import { readFileSync, readdirSync } from 'node:fs';
import { basename } from 'node:path';
import { z } from 'zod';
import { sha256, snapshotDigest } from '../../knowledge/contract.js';
import { openSnapshot } from '../../knowledge/snapshot.js';
import { makeSemanticFixture, semanticInput, strategyIds } from './cuts.js';
import { loadQuestions } from './questions.js';
import { isTokenizerAvailable, tokenMetadata } from './token.js';

export const scorerVersion = 'source-evidence-v1';
export const roundCount = 3;
export const timeoutMs = 2000;
const repository = new URL('../../../', import.meta.url);
export const defaultSnapshotDigest = readFileSync(new URL('content/knowledge/v1/snapshot.sha256', repository), 'utf8').trim();

const semanticProvenance = z.strictObject({
  schema: z.literal('chunking-semantic-v1'),
  source: z.enum(['fixture', 'embedding']),
  snapshotDigest,
  model: z.string().min(1),
  dimension: z.number().int().positive(),
  sentenceDigest: snapshotDigest,
  sentences: z.array(z.unknown())
});

function sourceIdentity() {
  const locations = ['scripts/bench/chunking/', 'scripts/knowledge/'];
  const files = ['scripts/bench/chunking.ts', 'src/server/faq/bm25.ts', 'pnpm-lock.yaml'];
  for (const location of locations) {
    files.push(...readdirSync(new URL(location, repository))
      .filter((name) => name.endsWith('.ts')).map((name) => location + name));
  }
  return digestFiles(files);
}

function digestFiles(files: string[]) {
  const inputs = files.sort().map((file) => [file, sha256(
    readFileSync(new URL(file, repository), 'utf8').replace(/\r\n/g, '\n')
  )]);
  return sha256(JSON.stringify(inputs));
}

export function readScorerDigest(): string {
  return digestFiles(['scoring', 'metrics', 'report', 'retrieval'].map((name) => `scripts/bench/chunking/${name}.ts`));
}

export function loadExperiment(snapshotRoot: string, digest: string, vectorsPath?: string) {
  const snapshot = openSnapshot(snapshotRoot, digest);
  const questions = loadQuestions(snapshot);
  const bytes = vectorsPath ? readFileSync(vectorsPath) : undefined;
  const vectors = semanticProvenance.parse(bytes
    ? JSON.parse(bytes.toString('utf8')) : makeSemanticFixture(snapshot.documents, digest));
  if (vectors.snapshotDigest !== digest || vectors.sentenceDigest !== semanticInput(snapshot.documents).sentenceDigest) {
    throw new Error('semantic_snapshot_mismatch');
  }
  const plan = {
    schema: 'chunking-plan-v1',
    snapshotVersion: snapshot.manifest.version,
    snapshotDigest: digest,
    questionDigest: questions.digest,
    scorerVersion,
    scorerDigest: readScorerDigest(),
    tokenizer: { ...tokenMetadata, available: isTokenizerAvailable() },
    sourceDigest: sourceIdentity(),
    strategies: [...strategyIds],
    ranking: { method: 'BM25', k1: 1.5, b: 0.75, topK: 5, contextCodePoints: 2048 },
    questionCount: questions.data.questions.length,
    scoredCount: questions.data.questions.filter((row) => row.requiredEvidenceIds.length > 0).length,
    rounds: roundCount,
    warmups: 1,
    seed: null,
    timeoutMs,
    schedule: 'fixed-question-order-rotating-strategies',
    latencyScope: 'query-through-context',
    semantic: {
      model: vectors.model,
      dimension: vectors.dimension,
      sentenceDigest: vectors.sentenceDigest,
      vectorDigest: sha256(bytes ?? JSON.stringify(vectors)),
      kind: vectors.source,
      realStatus: vectors.source === 'fixture' ? 'missing' : 'provided',
      ...(vectorsPath ? { file: basename(vectorsPath) } : {})
    }
  };
  return { snapshot, questions: questions.data, plan, vectors };
}

export type Experiment = ReturnType<typeof loadExperiment>;
export type Plan = Experiment['plan'];
