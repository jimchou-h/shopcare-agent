import type { Span } from './cuts.js';

interface Boundary {
  kind: string;
  ends: readonly number[];
}

export interface LocatedSpan extends Span {
  reason: string;
}

const TERMINAL = /^[。！？!?]$/u;
const CLOSER = /^[”’」』）》】"']$/u;

/** 固定简单标点规则使离线语义切句在同一快照上可以逐条重建。 */
export function sentenceEnds(points: readonly string[]): number[] {
  const ends: number[] = [];
  for (let index = 0; index < points.length; index++) {
    const point = points[index]!;
    const period = point === '.' && !/^[a-z0-9]$/iu.test(points[index + 1] ?? '');
    if (!TERMINAL.test(point) && !period) continue;
    while (index + 1 < points.length && (
      TERMINAL.test(points[index + 1]!) || CLOSER.test(points[index + 1]!) || points[index + 1] === '.'
    )) {
      index++;
    }
    ends.push(index + 1);
  }
  return ends;
}

function latestAtMost(ends: readonly number[], limit: number): number | undefined {
  let low = 0;
  let high = ends.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (ends[middle]! <= limit) low = middle + 1;
    else high = middle;
  }
  return ends[low - 1];
}

/** 仅在超过上限时按给定的优先级找自然边界，最后仍须留出前进空间。 */
export function cutAtBoundaries(
  span: Span, maximum: number, priorities: readonly Boundary[], tailReason: string
): LocatedSpan[] {
  const pieces: LocatedSpan[] = [];
  let { start } = span;
  while (span.end - start > maximum) {
    const limit = start + maximum;
    let end = limit;
    let reason = 'hard-limit';
    for (const boundary of priorities) {
      const candidate = latestAtMost(boundary.ends, limit);
      if (candidate !== undefined && candidate > start) {
        end = candidate;
        reason = boundary.kind;
        break;
      }
    }
    pieces.push({ start, end, reason });
    start = end;
  }
  if (start < span.end) pieces.push({ start, end: span.end, reason: tailReason });
  return pieces;
}

/** 递归按空行、句末、子句切分。保留作为边界依据的原文分隔符。 */
export function recursiveBoundaries(points: readonly string[]): Boundary[] {
  const paragraphs: number[] = [];
  const clauses: number[] = [];
  let previousLine = -1;
  for (const [index, point] of points.entries()) {
    if (/^[，、；：,;:]$/u.test(point)) clauses.push(index + 1);
    if (point !== '\n') continue;
    if (previousLine >= 0 && points.slice(previousLine + 1, index).every((part) => /^[ \t]$/u.test(part))) {
      paragraphs.push(index + 1);
    }
    previousLine = index;
  }
  return [
    { kind: 'paragraph', ends: paragraphs },
    { kind: 'sentence', ends: sentenceEnds(points) },
    { kind: 'clause', ends: clauses }
  ];
}
