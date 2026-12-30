import {
  cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { loadPolicyIndex } from '../src/server/faq/corpus/build.js';
import { runProcess } from './support/async-process.js';
import { buildSnapshot, openSnapshot } from '../scripts/knowledge/snapshot.js';

const fixture = resolve('content/knowledge/v1');
const temporary: string[] = [];

function workspace() {
  const base = mkdtempSync(join(tmpdir(), 'knowledge-snapshot-'));
  temporary.push(base);
  const source = join(base, 'source');
  cpSync(fixture, source, { recursive: true });
  return { source, output: join(base, 'snapshots') };
}

function register(source: string): string[] {
  return readFileSync(join(source, 'sources.jsonl'), 'utf8').trimEnd().split('\n');
}

afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

it('从真实命令导入七类材料，按摘要回读并对账生产资料', async () => {
  const { output } = workspace();
  const policyBefore = loadPolicyIndex().fingerprint;
  const authority = ['content/version.json', 'content/products/product-catalog.db',
    'content/products/product_specs.csv', 'content/products/product_accessories.csv'];
  const before = authority.map((path) => readFileSync(path));
  const run = (args: string[]) => runProcess(process.execPath, [
    '--import', 'tsx', 'scripts/knowledge.ts', ...args, '--out', output
  ], { timeoutMs: 15000 });
  const built = await run(['build', '--version', 'v1']);
  expect(built.status, built.stderr).toBe(0);
  const manifest = JSON.parse(built.stdout);
  expect(manifest.schema).toBe('knowledge-snapshot-v1');
  const repeated = await run(['build', '--version', 'v1']);
  expect(repeated.status, repeated.stderr).toBe(0);
  expect(JSON.parse(repeated.stdout)).toEqual(manifest);
  const snapshot = openSnapshot(output, manifest.digest);
  expect(snapshot.documents.length).toBe(register(fixture).length);
  expect(snapshot.documents.length).toBeGreaterThanOrEqual(14);
  for (const kind of ['faq', 'policy', 'manual', 'table', 'promotion', 'guide', 'article']) {
    const group = snapshot.documents.filter((document) => document.kind === kind);
    expect(group.length).toBeGreaterThanOrEqual(2);
    if (['policy', 'manual', 'guide', 'article'].includes(kind)) {
      expect(Math.max(...group.map(({ text }) => [...text].length))).toBeGreaterThan(2048);
    }
  }
  const persisted = await run(['inspect', '--snapshot', manifest.digest, '--doc', 'demo-policy-return', '--span', '0:12']);
  expect(persisted.status, persisted.stderr).toBe(0);
  expect(JSON.parse(persisted.stdout)).toMatchObject({ docId: 'demo-policy-return', text: '# 退货条款阅读样本\n\n' });
  const invalid = await run(['inspect', '--snapshot', manifest.digest, '--doc', 'demo-policy-return', '--span', '3:1']);
  expect(invalid.status).not.toBe(0);
  expect(invalid.stderr).toContain('invalid_span');
  for (const document of snapshot.documents) {
    const original = new TextDecoder().decode(readFileSync(join(fixture, document.path))).replace(/\r\n?/g, '\n');
    expect(document.text).toBe(original);
    expect(document.blocks.length).toBeGreaterThan(0);
  }
  expect(loadPolicyIndex().fingerprint).toBe(policyBefore);
  expect(authority.map((path) => readFileSync(path))).toEqual(before);
}, 40000);

it('聚合重复、未知 SKU 和越界错误，保留旧版，修复后只登记新版本', () => {
  const { source, output } = workspace();
  const previous = buildSnapshot({ source, output, version: 'v1' });
  const rows = register(source);
  const table = rows.map((line) => JSON.parse(line)).find((row) => row.kind === 'table');
  expect(table).toBeDefined();
  const tablePath = join(source, table.path);
  const validTable = readFileSync(tablePath, 'utf8');
  const tableLines = validTable.split('\n');
  tableLines[3] = 'unknown-sku,' + tableLines[3]!.split(',').slice(1).join(',');
  writeFileSync(tablePath, tableLines.join('\n'));
  const regular = JSON.parse(rows[0]!);
  const badBatch = [rows[0], rows[1], rows[0], JSON.stringify(table),
    JSON.stringify({ ...regular, docId: 'outside', path: '../secret.md' })];
  writeFileSync(join(source, 'sources.jsonl'), badBatch.join('\n') + '\n');
  expect(() => buildSnapshot({ source, output, version: 'v2' })).toThrow(
    /sources\.jsonl:3 .*duplicate_source[\s\S]*\.csv:4 unknown_sku[\s\S]*sources\.jsonl:5 outside invalid_path/
  );
  expect(existsSync(join(output, 'v2'))).toBe(false);
  expect(openSnapshot(output, previous.digest).manifest).toEqual(previous);

  writeFileSync(tablePath, validTable);
  writeFileSync(join(source, 'sources.jsonl'), rows.join('\n') + '\n');
  const changed = join(source, regular.path);
  writeFileSync(changed, readFileSync(changed, 'utf8') + '\n补充一条例子。\n');
  expect(() => buildSnapshot({ source, output, version: 'v1', expectedDigest: previous.digest })).toThrow('frozen_digest_mismatch');
  expect(() => buildSnapshot({ source, output, version: 'v1' })).toThrow('version_conflict');
  expect(() => buildSnapshot({ source, output, version: 'v2' })).toThrow('revision_conflict');
  rows[0] = JSON.stringify({ ...regular, revision: 'r2' });
  writeFileSync(join(source, 'sources.jsonl'), rows.join('\n') + '\n');
  const current = buildSnapshot({ source, output, version: 'v2' });
  expect(current.digest).not.toBe(previous.digest);
  expect(openSnapshot(output, previous.digest).manifest).toEqual(previous);
  expect(openSnapshot(output, current.digest).manifest).toEqual(current);
});

it('并发构建只登记一份完整快照，失败者可幂等重跑', async () => {
  const { output } = workspace();
  const runBuild = () => runProcess(process.execPath, [
    '--import', 'tsx', 'scripts/knowledge.ts', 'build', '--version', 'v1', '--out', output
  ], { timeoutMs: 15000 });
  const builds = await Promise.all([runBuild(), runBuild()]);
  const passed = builds.filter(({ status }) => status === 0);
  expect(passed.length).toBeGreaterThan(0);
  for (const failed of builds.filter(({ status }) => status !== 0)) {
    expect(failed.stderr).toContain('snapshot_writer_busy');
  }
  const { digest } = JSON.parse(passed[0]!.stdout);
  for (const build of passed) expect(JSON.parse(build.stdout).digest).toBe(digest);
  expect(openSnapshot(output, digest).documents.length).toBe(register(fixture).length);
  const repeat = await runBuild();
  expect(repeat.status, repeat.stderr).toBe(0);
  expect(JSON.parse(repeat.stdout).digest).toBe(digest);
}, 40000);

it('拒绝未发布或篡改产物，重启可恢复完整快照', () => {
  const { source, output } = workspace();
  const first = buildSnapshot({ source, output, version: 'v1' });
  renameSync(join(output, 'v1'), join(output, '.staging-interrupted'));
  expect(() => openSnapshot(output, first.digest)).toThrow('snapshot_unavailable');
  expect(buildSnapshot({ source, output, version: 'v1' })).toEqual(first);
  expect(readdirSync(output)).toContain('.staging-interrupted');
  const documentPath = join(output, 'v1', 'documents.jsonl');
  const documents = readFileSync(documentPath, 'utf8');
  writeFileSync(documentPath, documents.replace('"firstLine":1', '"firstLine":9'));
  expect(() => openSnapshot(output, first.digest)).toThrow('invalid_snapshot');
  expect(() => buildSnapshot({ source, output, version: 'v1' })).toThrow('invalid_snapshot');
  writeFileSync(documentPath, documents);
  expect(openSnapshot(output, first.digest).manifest).toEqual(first);
});
