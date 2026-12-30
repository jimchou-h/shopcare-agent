import { createHash } from 'node:crypto';
import { z } from 'zod';

export const VERSIONS = ['dev', 'v1', 'v2'] as const;
export const KINDS = ['faq', 'policy', 'manual', 'table', 'promotion', 'guide', 'article'] as const;
export const MAX_SOURCE_BYTES = 1024 * 1024;
export const MAX_DOCUMENTS = 100;
export const snapshotDigest = z.string().regex(/^[a-f0-9]{64}$/);
export const identifier = z.string().max(100).regex(/^[a-z0-9][a-z0-9_-]*$/);
export const sourcePath = z.string().max(220)
  .regex(/^(?:[a-z0-9][a-z0-9_-]*\/){0,5}[a-z0-9][a-z0-9_-]*\.(?:md|csv)$/);
export const day = z.iso.date();

const applicability = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('timeless') }),
  z.strictObject({ type: z.literal('unknown') }),
  z.strictObject({ type: z.literal('dated'), from: day, through: day })
]).refine((value) => value.type !== 'dated' || value.from <= value.through, 'invalid_date_order');

export const sourceRecord = z.strictObject({
  docId: identifier,
  revision: identifier,
  kind: z.enum(KINDS),
  scope: z.literal('demo'),
  applicability,
  path: sourcePath,
  clauseIds: z.array(identifier).max(22),
  skuId: identifier.optional(),
  policyVersion: z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}[.][0-9]+$/).optional(),
  catalogVersion: z.string().regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}[.][0-9]+$/).optional()
});

const blockId = z.string().regex(/^b[1-9][0-9]*$/);
const spanOffset = z.number().int().nonnegative();
const lineNumber = z.number().int().positive();
const block = z.strictObject({
  blockId,
  type: z.enum(['heading', 'paragraph', 'list', 'blockquote', 'code', 'other', 'table_header', 'table_row']),
  headingPath: z.array(z.string()).max(6),
  parentId: blockId.nullable(),
  start: spanOffset,
  end: spanOffset,
  firstLine: lineNumber,
  lastLine: lineNumber,
  columns: z.array(z.string()).optional(),
  values: z.array(z.string()).optional()
});
export const documentRecord = sourceRecord.extend({
  rawDigest: snapshotDigest,
  text: z.string().min(1).max(MAX_SOURCE_BYTES),
  blocks: z.array(block).nonempty()
});

export type SourceRecord = z.infer<typeof sourceRecord>;
export type Document = z.infer<typeof documentRecord>;
export type Block = z.infer<typeof block>;
export type Version = typeof VERSIONS[number];

export function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

/** 严格解码并统一换行。原始摘要另以文件字节结算。 */
export function normalizeText(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/\r\n?/g, '\n');
}

export const manifestRecord = z.strictObject({
  schema: z.literal('knowledge-snapshot-v1'),
  version: z.enum(VERSIONS),
  normalization: z.literal('utf8-bom-lf-code-points-v1'),
  documentCount: z.number().int().min(1).max(MAX_DOCUMENTS),
  documents: z.array(z.strictObject({
    docId: identifier,
    revision: identifier,
    path: sourcePath,
    rawDigest: snapshotDigest,
    textDigest: snapshotDigest,
    structureDigest: snapshotDigest
  })).max(MAX_DOCUMENTS),
  documentsDigest: snapshotDigest,
  digest: snapshotDigest
});
export type Manifest = z.infer<typeof manifestRecord>;

