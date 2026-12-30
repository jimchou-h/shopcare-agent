import { fromMarkdown } from 'mdast-util-from-markdown';
import type { Block } from './contract.js';

/** 从解析器的 UTF-16 偏移换算到规范原文的 Unicode 码点偏移。 */
function codePointOffsets(text: string): Uint32Array {
  const offsets = new Uint32Array(text.length + 1);
  let offset = 0;
  let position = 0;
  for (const point of text) {
    offsets[offset] = position;
    offset += point.length;
    position += 1;
  }
  offsets[offset] = position;
  return offsets;
}

export function markdownBlocks(text: string): Block[] {
  const offsets = codePointOffsets(text);
  const headings: { depth: number; label: string; id: string }[] = [];
  return fromMarkdown(text).children.map((node, index) => {
    const blockId = 'b' + (index + 1);
    const parentId = headings.at(-1)?.id ?? null;
    const position = node.position;
    if (position?.start.offset === undefined || position.end.offset === undefined) {
      throw new Error('missing_source_position');
    }
    let type: Block['type'] = 'other';
    let parent = parentId;
    switch (node.type) {
      case 'heading':
        while (headings.length && headings.at(-1)!.depth >= node.depth) headings.pop();
        parent = headings.at(-1)?.id ?? null;
        headings.push({
          depth: node.depth,
          label: text.slice(position.start.offset, position.end.offset)
            .split('\n')[0]!.replace(/^ {0,3}#{1,6}(?:\s+|$)/, '').replace(/\s+#+\s*$/, '').trim(),
          id: blockId
        });
        type = 'heading';
        break;
      case 'paragraph':
      case 'list':
      case 'blockquote':
      case 'code':
        type = node.type;
        break;
      default:
        break;
    }
    return {
      blockId,
      type,
      headingPath: headings.map(({ label }) => label),
      parentId: parent,
      start: offsets[position.start.offset]!,
      end: offsets[position.end.offset]!,
      firstLine: position.start.line,
      lastLine: position.end.line
    };
  });
}

