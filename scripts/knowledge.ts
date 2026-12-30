import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { VERSIONS, day, identifier, type Version } from './knowledge/contract.js';
import { readBounded } from './knowledge/files.js';
import { appliesOn, buildSnapshot, openSnapshot, readSpan } from './knowledge/snapshot.js';

const repo = resolve(import.meta.dirname, '..');

function run(args: string[]): unknown {
  const [command, ...flags] = args;
  if (command === 'build') {
    const { values } = parseArgs({
      args: flags,
      options: {
        version: { type: 'string' },
        out: { type: 'string' }
      }
    });
    const version = VERSIONS.find((item): item is Exclude<Version, 'dev'> => item !== 'dev' && item === values.version);
    if (!version) throw new Error('invalid_version');
    const output = resolve(values.out ?? resolve(repo, 'reports/knowledge'));
    let source = repo;
    for (const segment of ['content', 'knowledge', version]) {
      source = resolve(source, segment);
      const stat = lstatSync(source);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('invalid_source_directory');
    }
    const expectedDigest = version === 'v1'
      ? readBounded(source, 'snapshot.sha256', 65).toString('utf8').trimEnd()
      : undefined;
    return buildSnapshot({ version, source, output, expectedDigest });
  }
  if (command !== 'inspect') throw new Error('invalid_command');
  const { values } = parseArgs({
    args: flags,
    options: {
      snapshot: { type: 'string' },
      doc: { type: 'string' },
      span: { type: 'string' },
      on: { type: 'string' },
      scope: { type: 'string' },
      out: { type: 'string' }
    }
  });
  if (values.on !== undefined && !day.safeParse(values.on).success) throw new Error('invalid_day');
  if (values.scope !== undefined && values.scope !== 'demo') throw new Error('invalid_scope');
  const output = resolve(values.out ?? resolve(repo, 'reports/knowledge'));
  const snapshot = openSnapshot(output, values.snapshot ?? '');
  const documents = snapshot.documents.filter((document) =>
    (!values.on || appliesOn(document, values.on)) && (!values.scope || values.scope === document.scope));
  if (values.doc === undefined) {
    if (values.span !== undefined) throw new Error('document_required');
    return {
      manifest: snapshot.manifest,
      documents: documents.map(({ text: _text, ...metadata }) => metadata)
    };
  }
  if (!identifier.safeParse(values.doc).success) throw new Error('invalid_document_id');
  const document = documents.find(({ docId }) => docId === values.doc);
  if (!document) throw new Error('unknown_document');
  if (values.span === undefined) return { digest: snapshot.manifest.digest, document };
  const match = /^(\d+):(\d+)$/.exec(values.span);
  if (!match) throw new Error('invalid_span');
  const start = Number(match[1]);
  const end = Number(match[2]);
  return {
    digest: snapshot.manifest.digest,
    docId: document.docId,
    path: document.path,
    start,
    end,
    text: readSpan(snapshot, document.docId, start, end),
    blocks: document.blocks.filter((block) => block.start < end && start < block.end)
  };
}

try {
  const result = run(process.argv.slice(2));
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  const reason = error instanceof Error && !('code' in error) ? error.message : 'invalid_arguments_or_io';
  console.error(reason);
  process.exitCode = 1;
}

