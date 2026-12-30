import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { buildSnapshot, openSnapshot, readSpan } from '../scripts/knowledge/snapshot.js';

it('按规范码点回读同名章节及跨段例外，保留原始物理行号', () => {
  const root = mkdtempSync(join(tmpdir(), 'shopcare-knowledge-'));
  try {
    const source = join(root, 'source');
    const output = join(root, 'output');
    mkdirSync(source);
    writeFileSync(join(source, 'sources.jsonl'), JSON.stringify({
      docId: 'demo-policy',
      revision: 'r1',
      kind: 'policy',
      scope: 'demo',
      applicability: { type: 'timeless' },
      path: 'policy.md',
      clauseIds: []
    }) + '\n');
    writeFileSync(join(source, 'policy.md'), '\ufeff# 条件\r\n\r\n😀可申请。\r\n\r\n# 条件\r\n\r\n例外另核。\r\n');
    const { digest } = buildSnapshot({ source, output, version: 'dev' });
    const snapshot = openSnapshot(output, digest);
    const [document] = snapshot.documents;
    expect(document?.text).toBe('# 条件\n\n😀可申请。\n\n# 条件\n\n例外另核。\n');
    expect(document?.blocks.map(({ type, firstLine, headingPath }) => ({ type, firstLine, headingPath }))).toEqual([
      { type: 'heading', firstLine: 1, headingPath: ['条件'] },
      { type: 'paragraph', firstLine: 3, headingPath: ['条件'] },
      { type: 'heading', firstLine: 5, headingPath: ['条件'] },
      { type: 'paragraph', firstLine: 7, headingPath: ['条件'] }
    ]);
    expect(document?.blocks[1]?.parentId).not.toBe(document?.blocks[3]?.parentId);
    expect(readSpan(snapshot, 'demo-policy', 6, 11)).toBe('😀可申请。');
    expect(readSpan(snapshot, 'demo-policy', 9, 24)).toBe('请。\n\n# 条件\n\n例外另核。');
    expect(() => readSpan(snapshot, 'another-doc', 6, 11)).toThrow('unknown_document');
    expect(() => readSpan(snapshot, 'demo-policy', 11, 6)).toThrow('invalid_span');
    expect(() => readSpan(snapshot, 'demo-policy', 0, 100)).toThrow('invalid_span');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
