import { existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  KINDS, MAX_SOURCE_BYTES, VERSIONS, day, documentRecord, manifestRecord,
  sha256, snapshotDigest, type Document, type Manifest, type Version
} from './contract.js';
import { readBounded } from './files.js';
import { ingestDocuments } from './ingest.js';

const PACKAGE_LIMIT = 64 * 1024 * 1024;
const MANIFEST = 'manifest.json';
const DOCUMENTS = 'documents.jsonl';
const COMPLETE = 'COMPLETE';

export interface Snapshot {
  manifest: Manifest;
  documents: readonly Document[];
}

function encodeDocuments(documents: readonly Document[]): string {
  return documents.map((document) => JSON.stringify(document)).join('\n') + '\n';
}

function makeManifest(version: Version, documents: readonly Document[], payload: string): Manifest {
  const identity = {
    schema: 'knowledge-snapshot-v1',
    version,
    normalization: 'utf8-bom-lf-code-points-v1',
    documentCount: documents.length,
    documents: documents.map(({ docId, revision, path, rawDigest, text, blocks }) => ({
      docId, revision, path, rawDigest, textDigest: sha256(text), structureDigest: sha256(JSON.stringify(blocks))
    })),
    documentsDigest: sha256(payload)
  } as const;
  return { ...identity, digest: sha256(JSON.stringify(identity)) };
}

function assertComplete(version: Version, documents: readonly Document[]): void {
  if (version === 'dev') return;
  for (const kind of KINDS) {
    const group = documents.filter((document) => document.kind === kind);
    if (group.length < 2) throw new Error('incomplete_corpus ' + kind);
    if (['policy', 'manual', 'guide', 'article'].includes(kind)
      && !group.some(({ text }) => [...text].length > 2048)) {
      throw new Error('missing_long_document ' + kind);
    }
  }
}

function readPackage(directory: string, expectedVersion: Version, requireMarker: boolean): Snapshot {
  try {
    const metadata = readBounded(directory, MANIFEST, MAX_SOURCE_BYTES).toString('utf8');
    const manifest = manifestRecord.parse(JSON.parse(metadata) as unknown);
    if (expectedVersion !== manifest.version) throw new Error('invalid_version');
    const bytes = readBounded(directory, DOCUMENTS, PACKAGE_LIMIT);
    if (sha256(bytes) !== manifest.documentsDigest) throw new Error('documents_digest_mismatch');
    if (requireMarker && readBounded(directory, COMPLETE, 65).toString('ascii') !== manifest.digest + '\n') {
      throw new Error('invalid_marker');
    }
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const rows = raw.trimEnd().split('\n');
    if (rows.length !== manifest.documentCount) throw new Error('invalid_document_count');
    const documents = rows.map((line) => documentRecord.parse(JSON.parse(line) as unknown));
    const canonical = encodeDocuments(documents);
    const checked = makeManifest(manifest.version, documents, canonical);
    const uniquePaths = new Set(documents.map(({ path }) => path));
    const ordered = documents.every(({ docId }, index) => index === 0 || documents[index - 1]!.docId < docId);
    if (!ordered || uniquePaths.size !== documents.length || raw !== canonical
      || metadata !== JSON.stringify(checked) + '\n') {
      throw new Error('snapshot_digest_mismatch');
    }
    assertComplete(manifest.version, documents);
    return { manifest: checked, documents };
  } catch {
    throw new Error('invalid_snapshot');
  }
}

/** 验证摘要对应的整个已登记快照并返回只读消费入口。暂存目录没有登记资格。 */
export function openSnapshot(output: string, digest: string): Snapshot {
  if (!snapshotDigest.safeParse(digest).success) throw new Error('invalid_digest');
  // 子目录由版本枚举控制，路径参数不来自清单或摘要。
  for (const version of VERSIONS) {
    let marker: string;
    try {
      marker = readBounded(output, version + '/' + COMPLETE, 65).toString('ascii');
    } catch {
      continue;
    }
    if (marker === digest + '\n') return readPackage(join(output, version), version, true);
  }
  throw new Error('snapshot_unavailable');
}

/** 按文档的规范原文回读 Unicode 码点区间，起点包含、终点不包含。 */
export function readSpan(snapshot: Snapshot, docId: string, start: number, end: number): string {
  const document = snapshot.documents.find((entry) => entry.docId === docId);
  if (!document) throw new Error('unknown_document');
  const points = [...document.text];
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= end || end > points.length) {
    throw new Error('invalid_span');
  }
  return points.slice(start, end).join('');
}

/** 用明确的 UTC 日过滤，保留明确无期限的资料并排除未核实日期。 */
export function appliesOn(document: Document, on: string): boolean {
  if (!day.safeParse(on).success) throw new Error('invalid_day');
  const { applicability } = document;
  if (applicability.type === 'timeless') return true;
  return applicability.type === 'dated' && applicability.from <= on && on <= applicability.through;
}

function publish(output: string, manifest: Manifest, documents: readonly Document[], payload: string): Manifest {
  const outputStat = lstatSync(output);
  if (!outputStat.isDirectory() || outputStat.isSymbolicLink()) throw new Error('invalid_output');
  const lockFile = join(output, 'writer.sqlite');
  if (existsSync(lockFile)) readBounded(output, 'writer.sqlite', MAX_SOURCE_BYTES);
  const lock = new DatabaseSync(lockFile);
  try {
    // 文件锁随进程退出而释放。发布后中断仍能按摘要回读，重跑只验证已有版本。
    try {
      lock.exec('BEGIN IMMEDIATE');
    } catch {
      throw new Error('snapshot_writer_busy');
    }
    const revisions = new Map(documents.map((document) => [
      document.docId + ':' + document.revision, JSON.stringify(document)
    ]));
    const version = manifest.version;
    for (const existingVersion of VERSIONS) {
      const directory = join(output, existingVersion);
      if (!existsSync(directory)) continue;
      const existing = readPackage(directory, existingVersion, true);
      if (existingVersion === version) {
        if (existing.manifest.digest !== manifest.digest) throw new Error('version_conflict');
        return existing.manifest;
      }
      for (const document of existing.documents) {
        const registered = revisions.get(document.docId + ':' + document.revision);
        if (registered !== undefined && registered !== JSON.stringify(document)) {
          throw new Error('revision_conflict ' + document.docId);
        }
      }
    }

    const staging = mkdtempSync(join(output, '.staging-'));
    let published = false;
    try {
      writeFileSync(join(staging, MANIFEST), JSON.stringify(manifest) + '\n', { flag: 'wx' });
      writeFileSync(join(staging, DOCUMENTS), payload, { flag: 'wx' });
      readPackage(staging, version, false);
      writeFileSync(join(staging, COMPLETE), manifest.digest + '\n', { flag: 'wx' });
      renameSync(staging, join(output, version));
      published = true;
      return manifest;
    } finally {
      if (!published) rmSync(staging, { recursive: true, force: true });
    }
  } finally {
    lock.close();
  }
}

/** 导入一份受控合成登记，验证所有材料后才登记快照。dev 是测试专用子集。 */
export function buildSnapshot(options: {
  source: string;
  output: string;
  version: Version;
  expectedDigest?: string;
}): Manifest {
  const { source, output, version, expectedDigest } = options;
  if (!VERSIONS.includes(version)) throw new Error('invalid_version');
  const documents = ingestDocuments(source);
  assertComplete(version, documents);
  const payload = encodeDocuments(documents);
  if (Buffer.byteLength(payload) > PACKAGE_LIMIT) throw new Error('snapshot_too_large');
  const manifest = makeManifest(version, documents, payload);
  if (expectedDigest !== undefined && manifest.digest !== expectedDigest) {
    throw new Error('frozen_digest_mismatch');
  }
  mkdirSync(output, { recursive: true });
  return publish(output, manifest, documents, payload);
}

