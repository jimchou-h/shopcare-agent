import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { createLocalEmbeddings } from '../../src/server/faq/local-embedding.js';
import { openSnapshot } from '../knowledge/snapshot.js';
import { defaultSnapshotDigest } from './chunking/plan.js';
import { semanticCuts, semanticInput } from './chunking/semantic.js';

async function main() {
  const { values } = parseArgs({
    options: {
      'snapshot-root': { type: 'string', default: 'reports/knowledge' },
      'snapshot-digest': { type: 'string', default: defaultSnapshotDigest },
      out: { type: 'string' }
    }
  });
  if (!values.out) throw new Error('missing_output');
  const snapshot = openSnapshot(values['snapshot-root'], values['snapshot-digest']);
  const { sentences, sentenceDigest } = semanticInput(snapshot.documents);
  const client = createLocalEmbeddings(process.env.LOCAL_EMBEDDING_CACHE_DIR?.trim() || undefined);
  const vectors = await client.embed(sentences.map((row) => row.text));
  const metadata = {
    schema: 'chunking-semantic-v1',
    source: 'embedding',
    snapshotDigest: snapshot.manifest.digest,
    sentenceDigest,
    model: client.model,
    dimension: client.dimensions
  };
  const result = {
    ...metadata,
    sentences: sentences.map(({ docId, revision, start, end }, i) => ({
      docId, revision, start, end, vector: vectors[i]
    }))
  };
  // 写入前经过原有的语义组校验，原始文档正文不进入向量制品。
  semanticCuts(snapshot.documents, result, 512);
  mkdirSync(dirname(values.out), { recursive: true });
  writeFileSync(values.out, JSON.stringify(result) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ ...metadata, count: sentences.length }));
}

main().catch((error: unknown) => {
  const exists = error instanceof Error && 'code' in error && error.code === 'EEXIST';
  console.error(exists ? 'output_exists' : 'local_embedding_failed');
  process.exitCode = 1;
});
