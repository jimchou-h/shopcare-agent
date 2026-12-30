import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { day, identifier, KINDS, sha256, snapshotDigest } from '../../knowledge/contract.js';
import { appliesOn, readSpan, type Snapshot } from '../../knowledge/snapshot.js';

export const questionsPath = new URL('../../../content/chunking/v1.json', import.meta.url);
const questionLock = new URL('../../../content/chunking/v1.sha256', import.meta.url);
const span = z.strictObject({
  start: z.number().int().nonnegative(),
  end: z.number().int().positive()
}).refine(({ start, end }) => start < end);

const question = z.strictObject({
  queryId: identifier,
  group: z.enum(KINDS),
  query: z.string().trim().min(1).max(500),
  on: day,
  scope: z.literal('demo'),
  tags: z.array(identifier),
  requiredEvidenceIds: z.array(identifier)
});

const questionSet = z.strictObject({
  schema: z.literal('chunking-questions-v1'),
  snapshotDigest,
  questions: z.array(question).length(70),
  evidence: z.array(z.strictObject({
    evidenceId: identifier,
    alternatives: z.array(z.strictObject({
      docId: identifier,
      revision: identifier,
      spans: z.array(span).nonempty()
    })).nonempty()
  }))
});

export type Question = z.infer<typeof question>;
export type QuestionSet = z.infer<typeof questionSet>;

/** 载入公开开发集并核对每个金标在指定版本、日期与范围可回读。 */
export function loadQuestions(snapshot: Snapshot): { data: QuestionSet; digest: string } {
  const bytes = readFileSync(questionsPath);
  const digest = sha256(bytes);
  if (readFileSync(questionLock, 'utf8').trim() !== digest) throw new Error('question_digest_mismatch');
  const data = questionSet.parse(JSON.parse(bytes.toString('utf8')));
  if (data.snapshotDigest !== snapshot.manifest.digest) throw new Error('question_snapshot_mismatch');
  const documents = new Map(snapshot.documents.map((document) => [document.docId, document]));
  const evidence = new Map(data.evidence.map((entry) => [entry.evidenceId, entry]));
  if (evidence.size !== data.evidence.length) throw new Error('duplicate_evidence');

  const usedEvidence = new Set<string>();
  const queryIds = new Set<string>();
  for (const entry of data.questions) {
    if (queryIds.has(entry.queryId)) throw new Error('duplicate_question');
    queryIds.add(entry.queryId);
    if (new Set(entry.requiredEvidenceIds).size !== entry.requiredEvidenceIds.length) {
      throw new Error('duplicate_question_evidence');
    }
    for (const id of entry.requiredEvidenceIds) {
      const requirement = evidence.get(id);
      if (!requirement) throw new Error('unknown_evidence');
      usedEvidence.add(id);
      for (const alternative of requirement.alternatives) {
        const document = documents.get(alternative.docId);
        if (!document || document.revision !== alternative.revision || document.scope !== entry.scope
          || !appliesOn(document, entry.on)) throw new Error('inapplicable_evidence');
        for (const range of alternative.spans) {
          if (!readSpan(snapshot, alternative.docId, range.start, range.end).trim()) {
            throw new Error('empty_evidence');
          }
        }
      }
    }
  }
  if (usedEvidence.size !== evidence.size) throw new Error('unused_evidence');
  for (const kind of KINDS) {
    const group = data.questions.filter((entry) => entry.group === kind);
    if (group.length !== 10 || group.filter((entry) => entry.requiredEvidenceIds.length > 0).length !== 8
      || group.filter((entry) => entry.requiredEvidenceIds.length > 1).length < 2) {
      throw new Error('invalid_group_denominator');
    }
  }
  return { data, digest };
}
