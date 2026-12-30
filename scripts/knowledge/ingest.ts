import { resolve } from 'node:path';
import { loadPolicyIndex, type PolicyIndex } from '../../src/server/faq/corpus/build.js';
import {
  MAX_DOCUMENTS, MAX_SOURCE_BYTES, documentRecord, identifier, normalizeText, sha256,
  sourceRecord, type Document
} from './contract.js';
import { readBounded } from './files.js';
import { buildProductBlocks, ProductMaterialError, validateProductReference } from './product-material.js';
import { markdownBlocks } from './structure.js';

const POLICY_ROOT = resolve(import.meta.dirname, '../../content');

export function ingestDocuments(source: string): Document[] {
  const register = 'sources.jsonl';
  let entries: string[];
  try {
    entries = normalizeText(readBounded(source, register, MAX_SOURCE_BYTES)).split('\n');
    if (entries.at(-1) === '') entries.pop();
    if (!entries.length || entries.length > MAX_DOCUMENTS) throw new Error('invalid_document_count');
  } catch {
    throw new Error('sources.jsonl: invalid_register');
  }

  const documents: Document[] = [];
  const problems: string[] = [];
  const ids = new Set<string>();
  const paths = new Set<string>();
  let policy: PolicyIndex | undefined;
  for (const [index, entry] of entries.entries()) {
    let input: unknown;
    try {
      input = JSON.parse(entry);
    } catch {
      problems.push(register + ':' + (index + 1) + ' invalid_record');
      continue;
    }
    const identity = input && typeof input === 'object' && 'docId' in input
      ? identifier.safeParse(input.docId).data : undefined;
    const place = register + ':' + (index + 1) + (identity ? ' ' + identity : '');
    const parsed = sourceRecord.safeParse(input);
    if (!parsed.success) {
      const firstField = parsed.error.issues[0]?.path[0];
      let reason = 'invalid_record';
      if (firstField === 'path') reason = 'invalid_path';
      if (firstField === 'applicability') reason = 'invalid_applicability';
      problems.push(place + ' ' + reason);
      continue;
    }
    const record = parsed.data;
    if (ids.has(record.docId) || paths.has(record.path)) {
      problems.push(place + ' ' + record.path + ' duplicate_source');
      continue;
    }
    ids.add(record.docId);
    paths.add(record.path);
    if ((record.kind === 'table') !== record.path.endsWith('.csv')) {
      problems.push(place + ' ' + record.path + ' invalid_document_type');
      continue;
    }

    if (record.clauseIds.length || record.policyVersion) {
      try {
        policy ??= loadPolicyIndex(POLICY_ROOT);
        const publicClauses = new Set(policy.entries.filter(({ access }) => access !== 'restricted').map(({ id }) => id));
        if (policy.problems.length || record.policyVersion !== policy.version
          || new Set(record.clauseIds).size !== record.clauseIds.length
          || record.clauseIds.some((id) => !publicClauses.has(id))) {
          throw new Error('invalid_policy_reference');
        }
      } catch {
        problems.push(place + ' ' + record.path + ' invalid_policy_reference');
        continue;
      }
    }

    try {
      const bytes = readBounded(source, record.path, MAX_SOURCE_BYTES);
      const text = normalizeText(bytes);
      if (record.kind !== 'table') validateProductReference(record);
      const blocks = record.kind === 'table' ? buildProductBlocks(record, text) : markdownBlocks(text);
      documents.push(documentRecord.parse({ ...record, rawDigest: sha256(bytes), text, blocks }));
    } catch (error) {
      const documentLocation = place + ' ' + record.path;
      if (error instanceof ProductMaterialError) {
        const location = record.kind === 'table' ? documentLocation + ':' + error.line : documentLocation;
        problems.push(location + ' ' + error.reason);
      } else {
        problems.push(documentLocation + ' invalid_document');
      }
    }
  }
  if (problems.length) throw new Error(problems.join('\n'));

  return documents.sort((left, right) => (left.docId < right.docId ? -1 : 1));
}
