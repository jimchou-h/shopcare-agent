import { expect, it } from 'vitest';
import { buildChunks, makeSemanticFixture } from '../scripts/bench/chunking/cuts.js';
import { countTokens } from '../scripts/bench/chunking/token.js';
import type { Document } from '../scripts/knowledge/contract.js';
import { markdownBlocks } from '../scripts/knowledge/structure.js';
import { parseCsvRecords } from '../src/server/products/catalog-import.js';

function markdown(text: string, kind: Document['kind'] = 'article'): Document {
  return {
    docId: 'demo-chunking',
    revision: 'r1',
    kind,
    scope: 'demo',
    path: 'demo.md',
    applicability: { type: 'timeless' },
    clauseIds: [],
    rawDigest: 'a'.repeat(64),
    text,
    blocks: markdownBlocks(text)
  };
}

it('按码点保留固定切口和重叠窗口，表情跨 UTF-16 边界仍可回读', () => {
  const source = `# 标题\n\n${'甲'.repeat(505)}须😀才可办理。\n\n\n`;
  const documents = [markdown(source)];
  const fixed = buildChunks(documents, 'fixed-512').chunks;
  const window = buildChunks(documents, 'window-64').chunks;
  expect(fixed.map(({ spans }) => spans)).toEqual([
    [{ start: 0, end: 512 }], [{ start: 512, end: 521 }]
  ]);
  expect(fixed[0]?.text).toMatch(/须$/);
  expect(fixed[1]?.text).toBe('😀才可办理。\n\n\n');
  expect(window[1]?.spans).toEqual([{ start: 448, end: 521 }]);
  expect(window[1]?.text.startsWith(`${'甲'.repeat(63)}须😀`)).toBe(true);
  expect(fixed.map(({ text }) => text).join('')).toBe(source);
  expect(buildChunks(documents, 'fixed-512').chunks).toEqual(fixed);
});

it('结构切分将标题与正文分离，超长正文先按句回退为硬切并保留空段', () => {
  const firstSentence = `${'甲'.repeat(100)}。`;
  const body = `${firstSentence}${'乙'.repeat(520)}。\n\n`;
  const source = `\n# 标题\n\n\n${body}## 下一节\n\n末尾。\n`;
  const { chunks } = buildChunks([markdown(source)], 'structure');
  expect(chunks.map(({ text }) => text)).toEqual([
    '\n# 标题\n\n\n', firstSentence, '乙'.repeat(512), `${'乙'.repeat(8)}。\n\n`,
    '## 下一节\n\n', '末尾。\n'
  ]);
  expect(chunks.map(({ reason }) => reason)).toEqual([
    'structure-heading', 'structure-sentence', 'structure-hard-limit', 'structure-paragraph',
    'structure-heading', 'structure-paragraph'
  ]);
  expect(chunks.at(-1)?.headingPath).toEqual(['标题', '下一节']);
});

it('递归切分逐级选用段落、句末、子句和码点边界', () => {
  const title = '前言\n \n';
  const sentence = `${'甲'.repeat(120)}。`;
  const clause = `${'乙'.repeat(400)}，`;
  const tail = '丙'.repeat(800);
  const { chunks } = buildChunks([markdown(title + sentence + clause + tail)], 'recursive');
  expect(chunks.map(({ text, reason }) => [text, reason])).toEqual([
    [title, 'recursive-paragraph'],
    [sentence, 'recursive-sentence'],
    [clause, 'recursive-clause'],
    ['丙'.repeat(512), 'recursive-hard-limit'],
    ['丙'.repeat(288), 'recursive-end']
  ]);
});

it('父子对照共用结构父块和相同的 128 码点子块', () => {
  const documents = [markdown(`# 一节\n\n${'甲'.repeat(132)}例外。\n`)];
  const structure = buildChunks(documents, 'structure');
  const children = buildChunks(documents, 'parent-child');
  const fill = buildChunks(documents, 'parent-fill');
  expect(fill).toEqual(children);
  expect(children.parents).toEqual(structure.chunks);
  const body = children.parents[1]!;
  const fromBody = children.chunks.filter(({ parentId }) => parentId === body.id);
  expect(fromBody.map(({ text }) => text)).toEqual(['甲'.repeat(128), '甲甲甲甲例外。\n']);
  expect(fromBody.map(({ text }) => text).join('')).toBe(body.text);
});

it('语义切分只接受精确绑定句序和范围的向量，在 0.4 相邻余弦处记录切口', () => {
  const documents = [markdown('甲。乙。丙。')];
  const semantic = makeSemanticFixture(documents, 'a'.repeat(64));
  const output = buildChunks(documents, 'semantic', semantic);
  expect(output.chunks.map(({ text }) => text)).toEqual(['甲。乙。', '丙。']);
  expect(output.chunks[0]).toMatchObject({ reason: 'semantic-low-cosine', spans: [{ start: 0, end: 4 }] });
  expect(output.chunks[0]?.cosine).toBeCloseTo(0.4);
  expect(output.metadata).toMatchObject({ source: 'fixture', dimension: 3, threshold: 0.65, sentenceCount: 3 });
  expect(() => buildChunks(documents, 'semantic')).toThrow('semantic_vectors_missing');

  const zeroVector = { ...semantic.sentences[0], vector: [0, 0, 0] };
  for (const invalid of [
    { ...semantic, sentenceDigest: 'b'.repeat(64) },
    { ...semantic, sentences: [...semantic.sentences].reverse() },
    { ...semantic, sentences: semantic.sentences.slice(1) },
    { ...semantic, dimension: 2 },
    { ...semantic, sentences: [zeroVector, ...semantic.sentences.slice(1)] }
  ]) {
    expect(() => buildChunks(documents, 'semantic', invalid)).toThrow('invalid_semantic_vectors');
  }
});

it('语义相似度等于阈值时不断开，超长句仍按 512 码点硬切', () => {
  const source = `甲。${'乙'.repeat(519)}。`;
  const documents = [markdown(source)];
  const semantic = makeSemanticFixture(documents, 'a'.repeat(64));
  const equalThreshold = [0.65, Math.sqrt(1 - 0.65 * 0.65), 0];
  semantic.sentences[1]!.vector = equalThreshold;
  const { chunks } = buildChunks(documents, 'semantic', semantic);
  expect(chunks.map(({ reason }) => reason)).toEqual([
    'semantic-length-limit', 'semantic-hard-limit', 'semantic-document-end'
  ]);
  expect(chunks[1]?.spans).toEqual([{ start: 2, end: 514 }]);
  expect(chunks.map(({ text }) => text).join('')).toBe(source);
});

it('Token 切分在 Unicode 边界上重新计数并锁定离线词表', () => {
  const source = '惊喜😀 shopcare <|endoftext|> 14天。\n'.repeat(100);
  const documents = [markdown(source)];
  expect(countTokens('hello world')).toBe(2);
  for (const limit of [256, 512, 1024]) {
    const { chunks, metadata } = buildChunks(documents, `token-${limit}`);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.map(({ text }) => text).join('')).toBe(source);
    for (const chunk of chunks) {
      expect(chunk.tokenCount).toBe(countTokens(chunk.text));
      expect(chunk.tokenCount).toBeGreaterThan(0);
      expect(chunk.tokenCount).toBeLessThanOrEqual(limit);
      expect(chunk.text).not.toContain('�');
    }
    expect(metadata).toMatchObject({
      tokenizer: 'js-tiktoken',
      tokenizerVersion: '1.0.21',
      encoding: 'cl100k_base',
      vocabularyDigest: expect.stringMatching(/^[0-9a-f]{64}$/u),
      tokenLimit: limit
    });
  }
});

it('FAQ 归并本题问答，长答用原文问题前缀续接，下一问独立', () => {
  const question = '**问：能退款吗？**';
  const answer = `答：${'甲'.repeat(1000)}。\n\n`;
  const second = '**问：能换货吗？**\n\n答：另看换货政策。\n';
  const source = `# 两个问题\n\n${question}\n\n${answer}${second}`;
  const documents = [markdown(source, 'faq')];
  const { chunks } = buildChunks(documents, 'faq');
  expect(chunks[0]?.text).toBe('# 两个问题\n\n');
  expect(chunks[1]?.text.startsWith(`${question}\n\n答：`)).toBe(true);
  expect(chunks[2]?.text.startsWith(`${question}\n甲`)).toBe(true);
  expect(chunks[2]?.spans[0]).toEqual({ start: 8, end: 19 });
  expect(chunks.at(-1)?.text).toBe(second);
  expect(chunks.slice(0, -1).some(({ text }) => text.includes('能换货吗'))).toBe(false);
  const originals = chunks.flatMap(({ spans, reason }) => (
    reason === 'faq-repeat-question' ? spans.slice(1) : spans
  ));
  expect(originals.map(({ start, end }) => [...source].slice(start, end).join('')).join('')).toBe(source);
});

function csv(text: string): Document {
  const records = parseCsvRecords(text);
  return {
    ...markdown(text, 'table'),
    path: 'demo.csv',
    blocks: records.map(({ values, line, lastLine, start, end }, index) => ({
      blockId: `b${index + 1}`,
      type: index === 0 ? 'table_header' : 'table_row',
      headingPath: [],
      parentId: index === 0 ? null : 'b1',
      start: [...text.slice(0, start)].length,
      end: [...text.slice(0, end)].length,
      firstLine: line,
      lastLine,
      columns: records[0]!.values,
      values
    }))
  };
}

it('表格对跨行记录保留表头和行键，只拆超过预算的行并拒绝过长表头', () => {
  const header = 'sku_id,model,spec_key,label,value,unit,notes';
  const longNotes = `${'甲'.repeat(505)}\n跨行😀。${'甲'.repeat(350)}`;
  const row1 = `l1,L1,battery-life,单次续航,6,小时,"${longNotes}"\n`;
  const row2 = 'l1-pro,L1 Pro,battery-life,单次续航,8,小时,"说明一\n说明二"\n';
  const row3 = 'l1-pro,L1 Pro,total,总续航,32,小时,总计\n';
  const source = `${header}\n${row1}${row2}${row3}`;
  const { chunks } = buildChunks([csv(source)], 'table');
  expect(chunks.map(({ rowKey }) => rowKey)).toEqual([
    'l1:battery-life', 'l1:battery-life', 'l1-pro:battery-life|l1-pro:total'
  ]);
  expect(chunks.map(({ reason }) => reason)).toEqual(['table-split-row', 'table-split-row', 'table-packed-rows']);
  expect(chunks.at(-1)?.text).toBe(`${header}\n${row2}${row3}`);
  for (const chunk of chunks) {
    expect(chunk.text.startsWith(`${header}\n`)).toBe(true);
    expect([...chunk.text].length).toBeLessThanOrEqual(512);
  }
  expect(chunks.flatMap(({ spans }, index) => (index ? spans.slice(1) : spans))
    .map(({ start, end }) => [...source].slice(start, end).join('')).join('')).toBe(source);
  expect(() => buildChunks([csv(`${header}${'x'.repeat(510)}\n${row2}`)], 'table'))
    .toThrow('table_header_too_long');
});

it('父子切分将孤立的换行尾部与前面的正文保留在同一个子块', () => {
  const source = `${'甲'.repeat(128)}\n`;
  const { chunks } = buildChunks([markdown(source)], 'parent-child');
  expect(chunks.map(({ text }) => text)).toEqual(['甲'.repeat(127), '甲\n']);
  expect(chunks.map(({ text }) => text).join('')).toBe(source);
});
