import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { sha256, snapshotDigest } from '../../knowledge/contract.js';

const artifactNames = ['plan.json', 'builds.json', 'rounds.jsonl', 'quality.jsonl', 'report.json'] as const;
const runLock = z.strictObject({
  schema: z.literal('chunking-run-v1'),
  files: z.strictObject({
    'plan.json': snapshotDigest,
    'builds.json': snapshotDigest,
    'rounds.jsonl': snapshotDigest,
    'quality.jsonl': snapshotDigest,
    'report.json': snapshotDigest
  })
});

export type ArtifactName = typeof artifactNames[number];

export function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function jsonLines(values: readonly unknown[]): string {
  return values.map((value) => `${JSON.stringify(value)}\n`).join('');
}

/** 只有全部产物写完才发布运行锁；没有运行锁的目录保留为中断证据。 */
export function sealRun(directory: string): void {
  const files = Object.fromEntries(artifactNames.map((name) => [
    name, sha256(readFileSync(join(directory, name)))
  ]));
  writeFileSync(join(directory, 'run-lock.json'), json({ schema: 'chunking-run-v1', files }), { flag: 'wx' });
}

/** 读同一批已核验字节，报告和查阅入口均不写回原运行。 */
export function openRun(directory: string): Record<ArtifactName, string> {
  const lockPath = join(directory, 'run-lock.json');
  let raw: string;
  try {
    raw = readFileSync(lockPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    throw new Error('incomplete_run');
  }
  const lock = runLock.parse(JSON.parse(raw));
  return Object.fromEntries(artifactNames.map((name) => {
    const bytes = readFileSync(join(directory, name));
    if (sha256(bytes) !== lock.files[name]) throw new Error(`run_artifact_mismatch: ${name}`);
    return [name, bytes.toString('utf8')];
  })) as Record<ArtifactName, string>;
}

export function readRows(text: string): unknown[] {
  if (!text.endsWith('\n')) throw new Error('incomplete_rows');
  return text.slice(0, -1).split('\n').map((line) => JSON.parse(line) as unknown);
}
