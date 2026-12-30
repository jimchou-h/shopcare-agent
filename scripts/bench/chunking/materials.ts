import type { Block } from '../../knowledge/contract.js';
import type { Span } from './cuts.js';
import { cutAtBoundaries } from './boundaries.js';

export interface MaterialPiece {
  spans: Span[];
  reason: string;
  rowKey?: string;
}

interface FaqPair {
  range: Span;
  pieces: MaterialPiece[];
}

const QUESTION = /^[ \t]*(?:\*\*|__)?问[：:]/u;
const ANSWER = /(?:^|\n)[ \t]*(?:\*\*|__)?答[：:]/u;

function faqPieces(range: Span, question: Span, maximum: number): MaterialPiece[] {
  if (range.end - range.start <= maximum) return [{ spans: [range], reason: 'faq-pair' }];
  const first = Math.min(range.end, range.start + maximum);
  const pieces: MaterialPiece[] = [{ spans: [{ start: range.start, end: first }], reason: 'faq-pair-limit' }];
  let answerStart = first;
  let prefix = question;
  let reason = 'faq-repeat-question';
  if (question.end >= first || question.end - question.start + 1 >= maximum) {
    // 问题本身已超过预算时保留完整原文；后续片段引用明确标记的末段。
    for (const { start, end } of cutAtBoundaries({ start: first, end: question.end }, maximum, [], 'end')) {
      pieces.push({ spans: [{ start, end }], reason: 'faq-question-limit' });
    }
    answerStart = question.end;
    prefix = { start: Math.max(question.start, question.end - 128), end: question.end };
    reason = 'faq-repeat-question-tail';
  }
  const budget = maximum - (prefix.end - prefix.start) - 1;
  for (const { start, end } of cutAtBoundaries({ start: answerStart, end: range.end }, budget, [], 'end')) {
    pieces.push({ spans: [prefix, { start, end }], reason });
  }
  return pieces;
}

/** 仅替换有「问：」和「答：」标记的一组正文块。标题、引言和未成对材料仍沿用结构切分。 */
export function faqPairs(
  blocks: readonly Block[], points: readonly string[], maximum: number
): FaqPair[] {
  const text = blocks.map(({ start, end }) => points.slice(start, end).join(''));
  const isQuestion = (index: number) => blocks[index]?.type === 'paragraph' && QUESTION.test(text[index]!);
  const pairs: FaqPair[] = [];
  for (let index = 0; index < blocks.length; index++) {
    if (!isQuestion(index)) continue;
    const question = blocks[index]!;
    let next = index + 1;
    while (next < blocks.length && blocks[next]?.type !== 'heading' && !isQuestion(next)) next++;
    const marker = ANSWER.exec(text[index]!);
    if (!marker && !text.slice(index + 1, next).some((block) => ANSWER.test(block))) continue;
    const range = {
      start: index === 0 ? 0 : question.start,
      end: blocks[next]?.start ?? points.length
    };
    const questionEnd = marker === null
      ? question.end
      : question.start + [...text[index]!.slice(0, marker.index)].length;
    const pieces = faqPieces(range, { start: question.start, end: questionEnd }, maximum);
    pairs.push({ range, pieces });
    index = next - 1;
  }
  return pairs;
}

/** 直接使用快照 CSV 记录边界，引用完整表头，保留带引号的字段内换行。 */
export function tablePieces(
  blocks: readonly Block[], length: number, maximum: number
): MaterialPiece[] {
  const [header, ...rows] = blocks;
  if (header?.type !== 'table_header' || rows.some((row) => row.type !== 'table_row' || row.parentId !== header.blockId)) {
    throw new Error('invalid_table_structure');
  }
  const sourceHeader = { start: 0, end: header.end };
  const firstRow = rows[0]?.start ?? length;
  const bodyBudget = maximum - sourceHeader.end - 1;
  const budgetFor = (start: number) => (start === firstRow ? maximum - firstRow : bodyBudget);
  if (bodyBudget < 1 || firstRow >= maximum) throw new Error('table_header_too_long');
  if (!rows.length) return [{ spans: [{ start: 0, end: length }], reason: 'table-header' }];

  const skuColumn = header.columns?.indexOf('sku_id') ?? -1;
  const keyColumn = header.columns?.findIndex((name) => name === 'spec_key' || name === 'accessory_key') ?? -1;
  const pieces: MaterialPiece[] = [];
  let pack: { range: Span; keys: string[] } | undefined;
  const produce = (body: Span, reason: string, rowKey: string) => {
    // 第一组正文与表头连续，后续组回引表头，避免在表头和正文间插入两个 LF。
    const spans = body.start === firstRow ? [{ start: 0, end: body.end }] : [sourceHeader, body];
    pieces.push({ spans, reason, rowKey });
  };

  for (const [index, row] of rows.entries()) {
    const sku = row.values?.[skuColumn];
    const key = row.values?.[keyColumn];
    if (!sku || !key) throw new Error('invalid_table_row_key');
    const rowKey = `${sku}:${key}`;
    const end = rows[index + 1]?.start ?? length;
    const budget = budgetFor(row.start);
    if (pack && end - pack.range.start > budgetFor(pack.range.start)) {
      produce(pack.range, 'table-packed-rows', pack.keys.join('|'));
      pack = undefined;
    }
    if (end - row.start > budget) {
      for (const part of cutAtBoundaries({ start: row.start, end }, budget, [], 'end')) {
        produce({ start: part.start, end: part.end }, 'table-split-row', rowKey);
      }
    } else if (pack) {
      pack.range.end = end;
      pack.keys.push(rowKey);
    } else {
      pack = { range: { start: row.start, end }, keys: [rowKey] };
    }
  }

  if (pack) produce(pack.range, 'table-packed-rows', pack.keys.join('|'));
  return pieces;
}
